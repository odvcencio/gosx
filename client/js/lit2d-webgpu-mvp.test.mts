import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LIT2D_HEADER_BYTES,
  LIT2D_WIRE_MAGIC,
  LIT2D_WIRE_VERSION,
  decodeLit2DFrame,
  validateLit2DFrame,
} from "../runtime/lit2d/wire-decode.mts";
import {
  DEFAULT_MAX_SPRITES_PER_BATCH,
  Lit2DWebGPURenderer,
  planDrawBatches,
  type LitGPUBuffer,
} from "../runtime/lit2d/renderer-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const fixtureBytes = readFileSync(new URL("../../render/lit2d/testdata/frame-v1.bin", import.meta.url));
const emptyBytes = readFileSync(new URL("../../render/lit2d/testdata/empty-v1.bin", import.meta.url));

interface SpriteInput {
  x?: number;
  y?: number;
  atlas?: number;
  material?: number;
  z?: number;
  width?: number;
  height?: number;
}

interface FxInput {
  kind?: 0 | 1 | 2;
  additive?: boolean;
  x?: number;
  y?: number;
  a?: number;
  b?: number;
  size?: number;
}

function buildPacket(opts: {
  index?: number;
  sprites?: readonly SpriteInput[];
  lights?: number;
  layers?: readonly { id: number; classIndex?: number; originX?: number; originY?: number }[];
  effects?: readonly FxInput[];
  ui?: { x: number; y: number; width: number; height: number; fill?: readonly [number, number, number, number] };
} = {}): Uint8Array {
  const sprites = opts.sprites ?? [];
  const lightCount = opts.lights ?? 0;
  const layers = opts.layers ?? [];
  const effects = opts.effects ?? [];
  const uiWidth = opts.ui?.width ?? 0;
  const uiHeight = opts.ui?.height ?? 0;
  const uiBytes = uiWidth * uiHeight * 4;
  const total =
    128 +
    192 +
    sprites.length * 32 +
    lightCount * 48 +
    layers.length * 32 +
    effects.length * 32 +
    uiBytes;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, LIT2D_WIRE_MAGIC, true);
  view.setUint16(4, LIT2D_WIRE_VERSION, true);
  view.setUint16(6, LIT2D_HEADER_BYTES, true);
  view.setUint32(8, total, true);
  view.setUint32(12, opts.index ?? 1, true);
  view.setFloat64(16, 1.5, true);
  view.setFloat64(24, 10, true);
  view.setFloat64(32, -5, true);
  view.setUint32(40, 2, true);
  view.setUint8(52, 1); // quality high
  view.setUint8(53, 1); // classCount = 1
  view.setUint8(54, 0); // skyClass = 0
  view.setUint32(60, sprites.length, true);
  view.setUint32(64, lightCount, true);
  view.setUint32(68, layers.length, true);
  view.setUint32(72, 0, true);
  view.setUint32(76, 0, true);
  view.setUint32(80, effects.length, true);
  view.setUint32(84, uiBytes, true);
  if (uiBytes > 0 && opts.ui) {
    view.setInt32(88, opts.ui.x, true);
    view.setInt32(92, opts.ui.y, true);
    view.setInt32(96, opts.ui.width, true);
    view.setInt32(100, opts.ui.height, true);
  }
  // Class 0: world
  view.setInt32(128, 0, true);
  view.setInt32(132, 0, true);
  view.setUint8(138, 0);
  view.setFloat32(148, 0.5, true);

  let offset = 128 + 192;
  for (const sp of sprites) {
    view.setInt32(offset, sp.x ?? 0, true);
    view.setInt32(offset + 4, sp.y ?? 0, true);
    view.setUint16(offset + 8, 0, true);
    view.setUint16(offset + 10, 0, true);
    view.setUint16(offset + 12, sp.width ?? 8, true);
    view.setUint16(offset + 14, sp.height ?? 8, true);
    view.setUint32(offset + 16, sp.atlas ?? 1, true);
    view.setUint8(offset + 20, sp.z ?? 10);
    view.setUint8(offset + 21, 0);
    view.setUint8(offset + 22, sp.material ?? 0);
    view.setUint8(offset + 23, 0);
    view.setUint8(offset + 24, 0);
    view.setUint8(offset + 25, 0);
    bytes.set([255, 255, 255, 255], offset + 28);
    offset += 32;
  }
  for (let i = 0; i < lightCount; i++) {
    view.setFloat32(offset, i * 4, true);
    view.setFloat32(offset + 4, 0, true);
    view.setFloat32(offset + 8, 16, true);
    view.setFloat32(offset + 12, 1, true);
    view.setFloat32(offset + 16, 1, true);
    view.setFloat32(offset + 20, 0.5, true);
    view.setFloat32(offset + 24, 0.25, true);
    view.setFloat32(offset + 28, 1, true);
    view.setFloat32(offset + 32, 0, true);
    view.setFloat32(offset + 36, 0, true);
    view.setFloat32(offset + 40, 0, true);
    view.setFloat32(offset + 44, 0, true);
    offset += 48;
  }
  for (const layer of layers) {
    view.setUint32(offset, layer.id, true);
    view.setUint8(offset + 4, layer.classIndex ?? 0);
    view.setInt32(offset + 8, layer.originX ?? 0, true);
    view.setInt32(offset + 12, layer.originY ?? 0, true);
    offset += 32;
  }
  for (const fx of effects) {
    const kind = fx.kind ?? 0;
    view.setUint8(offset, kind);
    view.setUint8(offset + 1, fx.additive ? 1 : 0);
    view.setFloat32(offset + 4, fx.x ?? 0, true);
    view.setFloat32(offset + 8, fx.y ?? 0, true);
    view.setFloat32(offset + 12, fx.a ?? (kind === 2 ? 4 : 6), true);
    view.setFloat32(offset + 16, fx.b ?? (kind === 0 ? 6 : kind === 2 ? 4 : 0), true);
    view.setFloat32(offset + 20, fx.size ?? (kind === 2 ? 2 : 0), true);
    bytes.set([100, 150, 200, 255], offset + 24);
    offset += 32;
  }
  if (uiBytes > 0 && opts.ui?.fill) {
    for (let i = 0; i < uiBytes; i += 4) bytes.set(opts.ui.fill, offset + i);
  }
  return bytes;
}

interface MockBufferRecord {
  label?: string;
  size: number;
  usage: number;
  writes: number;
  destroyed: boolean;
}

function createMockWebGPU(opts: { maxTextureDimension2D?: number; format?: string } = {}) {
  const buffers: MockBufferRecord[] = [];
  const bufferRecords = new WeakMap<LitGPUBuffer, MockBufferRecord>();
  const textures: { label?: string; destroyed: boolean }[] = [];
  const draws: { vertexCount: number; bindGroupIndex: number }[] = [];
  const writeTextures: { origin?: { x?: number; y?: number }; bytes: number }[] = [];
  const writeTexturePixels: number[][] = [];
  const writeBuffers: { buffer: MockBufferRecord; offset: number; byteLength: number }[] = [];
  const bindGroups: { entries: number }[] = [];
  let submits = 0;
  let unconfigured = 0;
  let configured = 0;
  let deviceDestroyed = 0;
  let passStarted = 0;
  let passEnded = 0;
  let pipelineSet = 0;
  let clearValue: unknown = null;
  let resolveLost!: (info: { message: string }) => void;
  const lost = new Promise<{ message: string }>((resolve) => { resolveLost = resolve; });

  const device = checkGPUBindings({
    features: new Set<string>(["rg11b10ufloat-renderable"]),
    limits: {
      maxTextureDimension2D: opts.maxTextureDimension2D ?? 4096,
      maxSampledTexturesPerShaderStage: 16,
    },
    lost,
    queue: {
      writeTexture(destination: { origin?: { x?: number; y?: number } }, data: Uint8Array) {
        writeTextures.push({ origin: destination.origin, bytes: data.byteLength });
        writeTexturePixels.push(Array.from(data));
      },
      writeBuffer(buffer: LitGPUBuffer, offset: number, data: ArrayBuffer) {
        const rec = bufferRecords.get(buffer);
        if (!rec) throw new Error("unexpected buffer passed to writeBuffer");
        rec.writes++;
        writeBuffers.push({ buffer: rec, offset, byteLength: data.byteLength });
      },
      submit(commands: object[]) {
        submits += commands.length;
      },
    },
    createTexture(descriptor: { label?: string }) {
      const rec = { label: descriptor.label, destroyed: false };
      textures.push(rec);
      return {
        createView() { return { label: descriptor.label }; },
        destroy() { rec.destroyed = true; },
      };
    },
    createBuffer(descriptor: { label?: string; size: number; usage: number }) {
      const rec: MockBufferRecord = {
        label: descriptor.label,
        size: descriptor.size,
        usage: descriptor.usage,
        writes: 0,
        destroyed: false,
      };
      buffers.push(rec);
      const buf: LitGPUBuffer & MockBufferRecord = Object.assign(rec, {
        async mapAsync() {},
        getMappedRange() { return new ArrayBuffer(rec.size); },
        unmap() {},
        destroy() { rec.destroyed = true; },
      });
      bufferRecords.set(buf, rec);
      return buf;
    },
    createSampler() { return {}; },
    createShaderModule() { return {}; },
    async createRenderPipelineAsync() {
      return { getBindGroupLayout() { return {}; } };
    },
    createBindGroupLayout() { return {}; },
    createPipelineLayout() { return {}; },
    createBindGroup(descriptor: { entries: unknown[] }) {
      const bg = { id: bindGroups.length, entries: descriptor.entries.length };
      bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder() {
      return {
        beginRenderPass(descriptor: { colorAttachments: { clearValue: unknown }[] }) {
          passStarted++;
          if (descriptor.colorAttachments[0]?.clearValue !== undefined) {
            clearValue = descriptor.colorAttachments[0].clearValue;
          }
          let activeGroup = -1;
          return {
            setPipeline() { pipelineSet++; },
            setBindGroup(index: number, group: { id?: number }) { activeGroup = group.id ?? index; },
            draw(count: number) { draws.push({ vertexCount: count, bindGroupIndex: activeGroup }); },
            end() { passEnded++; },
          };
        },
        copyTextureToBuffer() {},
        finish() { return { kind: "cmd" }; },
      };
    },
    destroy() { deviceDestroyed++; },
  });

  const canvas = {
    width: 320,
    height: 180,
    getContext(id: "webgpu") {
      if (id !== "webgpu") return null;
      return {
        configure() { configured++; },
        unconfigure() { unconfigured++; },
        getCurrentTexture() {
          return {
            createView() { return { kind: "swapchain" }; },
            destroy() {},
          };
        },
      };
    },
  };

  const gpu = {
    async requestAdapter() {
      return { async requestDevice() { return device; } };
    },
    getPreferredCanvasFormat() {
      return opts.format ?? "rgba8unorm";
    },
  };

  return {
    gpu,
    device,
    canvas,
    buffers,
    textures,
    draws,
    writeTextures,
    writeTexturePixels,
    writeBuffers,
    bindGroups,
    get submits() { return submits; },
    get configured() { return configured; },
    get unconfigured() { return unconfigured; },
    get deviceDestroyed() { return deviceDestroyed; },
    get passStarted() { return passStarted; },
    get passEnded() { return passEnded; },
    get pipelineSet() { return pipelineSet; },
    get clearValue() { return clearValue; },
    loseDevice(message: string) { resolveLost({ message }); },
  };
}

test("wire-decode decodes Go frame-v1 and empty-v1 fixtures and handles unaligned views", () => {
  const decoded = decodeLit2DFrame(fixtureBytes);
  assert.equal(decoded.byteLength, 1128);
  assert.equal(decoded.header.index, 0x89abcdef);
  assert.equal(decoded.scrollClasses.length, 3);
  assert.equal(decoded.sprites.length, 2);
  assert.equal(decoded.lights.length, 4);
  assert.equal(decoded.layers.length, 3);
  assert.equal(decoded.casters.length, 2);
  assert.equal(decoded.envDeltas.length, 13);
  assert.equal(decoded.effects.length, 3);
  assert.equal(decoded.ui.byteLength, 16);
  assert.deepEqual(decoded.header.uiRect, { x: 2, y: 3, width: 2, height: 2 });

  const shifted = new Uint8Array(fixtureBytes.length + 5);
  shifted.set(fixtureBytes, 5);
  const sub = new DataView(shifted.buffer, 5, fixtureBytes.length);
  const fromView = decodeLit2DFrame(sub);
  assert.deepEqual(fromView.header, decoded.header);
  assert.deepEqual(fromView.sprites, decoded.sprites);

  const empty = decodeLit2DFrame(emptyBytes);
  assert.equal(empty.byteLength, 320);
  assert.equal(empty.sprites.length, 0);
  assert.equal(empty.lights.length, 0);
  assert.equal(empty.effects.length, 0);
  assert.equal(empty.ui.byteLength, 0);
});

test("wire-decode rejects invalid, truncated, trailing, and over-limit packets", () => {
  for (const len of [0, 4, 64, 127, 128, 319, fixtureBytes.length - 1]) {
    assert.throws(() => validateLit2DFrame(fixtureBytes.subarray(0, len)), RangeError, `len=${len}`);
  }
  const trailing = new Uint8Array(fixtureBytes.length + 4);
  trailing.set(fixtureBytes);
  assert.throws(() => decodeLit2DFrame(trailing), RangeError);

  const badMagic = new Uint8Array(fixtureBytes);
  badMagic[0] = 0;
  assert.throws(() => decodeLit2DFrame(badMagic), RangeError);

  const badVersion = new Uint8Array(fixtureBytes);
  new DataView(badVersion.buffer).setUint16(4, 2, true);
  assert.throws(() => decodeLit2DFrame(badVersion), RangeError);

  assert.throws(() => decodeLit2DFrame(fixtureBytes, { maxSprites: 1 }), RangeError);
  assert.throws(() => decodeLit2DFrame(fixtureBytes, { maxSurfaceWidth: 3 }), RangeError);
  assert.throws(() => decodeLit2DFrame(fixtureBytes, { maxSurfaceHeight: 4 }), RangeError);
  assert.throws(() => decodeLit2DFrame(fixtureBytes, { maxLayers: 2 }), RangeError);
  assert.throws(() => decodeLit2DFrame(fixtureBytes, { maxFX: 2 }), RangeError);
  assert.doesNotThrow(() => decodeLit2DFrame(fixtureBytes, { maxSurfaceWidth: 4, maxSurfaceHeight: 5 }));
  assert.throws(() => validateLit2DFrame("not-bytes" as unknown as Uint8Array), RangeError);
});

test("planDrawBatches coalesces contiguous runs and enforces batch bounds", () => {
  assert.equal(DEFAULT_MAX_SPRITES_PER_BATCH, 64);
  const packet = buildPacket({
    index: 7,
    layers: [{ id: 10 }, { id: 11 }],
    sprites: [
      { atlas: 1, material: 0, z: 10 },
      { atlas: 1, material: 0, z: 20 },
      { atlas: 1, material: 0, z: 15 },
      { atlas: 1, material: 0, z: 25 },
      { atlas: 1, material: 0, z: 30 }, // splits due to maxSpritesPerBatch=4
      { atlas: 2, material: 0, z: 40 }, // splits due to atlas change
      { atlas: 2, material: 3, z: 50 }, // splits due to material change
    ],
    effects: [
      { kind: 0, additive: false },
      { kind: 0, additive: false },
      { kind: 0, additive: false }, // splits due to maxEffectsPerBatch=2
      { kind: 0, additive: true },
      { kind: 1, additive: true },
    ],
    ui: { x: 1, y: 2, width: 2, height: 1 },
  });
  const frame = validateLit2DFrame(packet);
  const plan = planDrawBatches(frame, { maxSpritesPerBatch: 4, maxEffectsPerBatch: 2 });
  assert.equal(plan.frameIndex, 7);
  assert.equal(plan.layerCount, 2);
  assert.equal(plan.spriteBatchCount, 4);
  assert.equal(plan.fxBatchCount, 4);
  assert.equal(plan.batches.length, 10);
  assert.equal(plan.hasUI, true);
  assert.equal(plan.totalVertices, (2 + 7 + 5) * 6);

  const spriteBatches = plan.batches.filter((b) => b.kind === "sprite");
  assert.deepEqual(
    spriteBatches.map((b) => [b.atlas, b.material, b.firstSprite, b.count, b.byteOffset, b.byteLength, b.minZ, b.maxZ]),
    [
      [1, 0, 0, 4, 0, 128, 10, 25],
      [1, 0, 4, 1, 128, 32, 30, 30],
      [2, 0, 5, 1, 160, 32, 40, 40],
      [2, 3, 6, 1, 192, 32, 50, 50],
    ],
  );

  const fxBatches = plan.batches.filter((b) => b.kind === "fx");
  assert.deepEqual(
    fxBatches.map((b) => [b.fxKind, b.additive, b.firstEffect, b.count]),
    [
      [0, false, 0, 2],
      [0, false, 2, 1],
      [0, true, 3, 1],
      [1, true, 4, 1],
    ],
  );

  assert.throws(() => planDrawBatches(frame, { maxSpritesPerBatch: 4, maxEffectsPerBatch: 2, maxBatches: 5 }), RangeError);
  assert.throws(() => planDrawBatches(frame, { maxSpritesPerBatch: 0 }), RangeError);
});

test("renderer encodes WebGPU commands, grows storage buffers, and uploads UI rects", async () => {
  const mock = createMockWebGPU();
  const renderer = new Lit2DWebGPURenderer({
    width: 64,
    height: 32,
    canvas: mock.canvas,
    gpu: mock.gpu,
    clearColor: [0.1, 0.2, 0.3, 1],
    batchLimits: { maxSpritesPerBatch: 4, maxEffectsPerBatch: 4 },
  });
  const initState = await renderer.init();
  assert.equal(initState.status, "ready");
  assert.equal(initState.backend, "webgpu");
  assert.equal(initState.ownedDevice, true);
  assert.equal(mock.configured, 1);

  const packet1 = buildPacket({
    index: 1,
    layers: [{ id: 1 }],
    sprites: Array.from({ length: 10 }, (_, i) => ({ atlas: 1, material: 0, z: i + 1 })), // 320 bytes > initial 256
    lights: 2,
    effects: [{ kind: 0, additive: false }, { kind: 0, additive: false }],
    ui: { x: 4, y: 2, width: 3, height: 2, fill: [255, 0, 0, 255] },
  });
  const res1 = renderer.renderFrame(packet1);
  assert.equal(res1.rendered, true);
  assert.equal(res1.fallback, false);
  assert.equal(res1.drawCalls, 5); // 1 layer + 3 sprite batches (4,4,2) + 1 fx batch (2)
  assert.equal(res1.vertexCount, (1 + 10 + 2) * 6);
  assert.equal(mock.submits, 1);
  assert.equal(mock.passStarted, 2);
  assert.equal(mock.passEnded, 2);
  assert.equal(mock.pipelineSet, 2);
  assert.deepEqual(mock.clearValue, { r: 0.1, g: 0.2, b: 0.3, a: 1 });
  assert.deepEqual(mock.draws.map((d) => d.vertexCount), [6, 24, 24, 12, 12, 3]);
  assert.equal(mock.writeTextures.length, 2);
  assert.equal(mock.writeTextures[0].bytes, 4, "fallback atlas upload is one RGBA texel");
  assert.deepEqual(mock.writeTexturePixels[0], [255, 255, 255, 255], "fallback atlas texel is white");
  assert.deepEqual(mock.writeTextures[1], { origin: { x: 4, y: 2 }, bytes: 24 });
  assert.ok(mock.buffers.some((b) => b.label === "lit2d/sprites" && b.destroyed), "initial sprite buffer destroyed on growth");

  // The fallback texture is uploaded up front; its bind group is created lazily on use.
  const bindGroupsBefore = mock.bindGroups.length;
  const res2 = renderer.renderFrame(buildPacket({ index: 2, sprites: [{ atlas: 1 }] }));
  assert.equal(res2.rendered, true);
  assert.equal(res2.drawCalls, 1);
  assert.equal(mock.submits, 2);
  assert.equal(mock.bindGroups.length, bindGroupsBefore + 1, "creates the cached fallback-atlas bind group");

  // Empty frame still encodes clear pass and submits.
  const res3 = renderer.renderFrame(emptyBytes);
  assert.equal(res3.rendered, true);
  assert.equal(res3.drawCalls, 0);
  assert.equal(res3.vertexCount, 0);
  assert.equal(mock.submits, 3);

  renderer.dispose();
  assert.equal(renderer.getState().status, "disposed");
  assert.equal(mock.unconfigured, 1);
  assert.equal(mock.deviceDestroyed, 1);
  assert.ok(mock.buffers.every((b) => b.destroyed));
  assert.ok(mock.textures.every((t) => t.destroyed));

  // Idempotent dispose and post-dispose rejection.
  renderer.dispose();
  assert.equal(mock.deviceDestroyed, 1);
  assert.throws(() => renderer.renderFrame(emptyBytes), /disposed/);
});

test("renderer enters clear fallback state when WebGPU is unavailable or fails", async () => {
  const noGpu = new Lit2DWebGPURenderer({ width: 32, height: 32, gpu: null });
  const s1 = await noGpu.init();
  assert.equal(s1.status, "fallback");
  assert.equal(s1.backend, "none");
  assert.equal(s1.fallbackReason, "webgpu-unavailable");
  const r1 = noGpu.renderFrame(emptyBytes);
  assert.equal(r1.rendered, false);
  assert.equal(r1.fallback, true);
  assert.equal(r1.fallbackReason, "webgpu-unavailable");
  assert.throws(() => noGpu.renderFrame(fixtureBytes.subarray(0, 10)), RangeError);
  noGpu.dispose();

  const noAdapter = new Lit2DWebGPURenderer({
    width: 32,
    height: 32,
    gpu: { async requestAdapter() { return null; }, getPreferredCanvasFormat() { return "rgba8unorm"; } },
  });
  const s2 = await noAdapter.init();
  assert.equal(s2.status, "fallback");
  assert.equal(s2.fallbackReason, "adapter-unavailable");
  noAdapter.dispose();

  const mock = createMockWebGPU();
  const noCanvas = new Lit2DWebGPURenderer({ width: 32, height: 32, gpu: mock.gpu });
  const s3 = await noCanvas.init();
  assert.equal(s3.status, "fallback");
  assert.equal(s3.fallbackReason, "canvas-context-unavailable");
  assert.equal(mock.deviceDestroyed, 1, "owned device must be destroyed when canvas context is unavailable");
  noCanvas.dispose();
});

test("renderer does not destroy injected device and reacts to device loss", async () => {
  const mock = createMockWebGPU();
  const renderer = new Lit2DWebGPURenderer({
    width: 32,
    height: 32,
    canvas: mock.canvas,
    device: mock.device,
    format: "rgba8unorm",
  });
  const initState = await renderer.init();
  assert.equal(initState.status, "ready");
  assert.equal(initState.ownedDevice, false);

  mock.loseDevice("simulated GPU reset");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const lostState = renderer.getState();
  assert.equal(lostState.status, "fallback");
  assert.equal(lostState.fallbackReason, "device-failed");
  assert.equal(lostState.message, "simulated GPU reset");

  renderer.dispose();
  assert.equal(mock.deviceDestroyed, 0, "injected device belongs to caller");
  assert.ok(mock.buffers.every((b) => b.destroyed));
});
