import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LIT2D_MVP_WGSL,
  LIT2D_UI_COMPOSITE_WGSL,
  Lit2DWebGPURenderer,
  type Lit2DCanvasLike,
  type LitGPUCanvas,
  type LitGPUDevice,
} from "./renderer-wgpu.mts";
import { Lit2DFrame } from "./wire.mts";

const frameBytes = new Uint8Array(readFileSync(new URL("../../../render/lit2d/testdata/frame-v1.bin", import.meta.url)));

test("mount submits lit sprites and lights through the shared WebGPU renderer", () => {
  const gpu = readFileSync(new URL("./gpu.ts", import.meta.url), "utf8");
  const mount = readFileSync(new URL("./mount.ts", import.meta.url), "utf8");
  const types = readFileSync(new URL("./types.ts", import.meta.url), "utf8");

  assert.doesNotMatch(gpu, /import\("\.\/renderer-wgpu\.mts"\)/);
  assert.match(gpu, /__gosxLit2DRendererWGPU\?\.Lit2DWebGPURenderer/);
  assert.match(gpu, /new Ctor\(\{ width: canvas\.width, height: canvas\.height, canvas, gpu: g, device: d, format, clearColor \}\)/);
  assert.match(gpu, /submitLitFrame\(bytes\)[\s\S]*?renderer\.renderFrame\(bytes\)/);
  assert.match(gpu, /liveRenderer\?\.dispose\(\)/);
  assert.match(types, /submitLitFrame\?\(bytes: Uint8Array\): Promise<void>/);
  assert.match(mount, /const liveSubmit = driver\.submitLitFrame/);
  assert.match(mount, /\(frame\.spriteCount > 0 \|\| frame\.lightCount > 0\)[\s\S]*?await drawLiveFrame\(\)/);
  assert.ok(mount.indexOf("await drawLiveFrame();") < mount.indexOf("await litUnlitSubmit(unlitContext(), unlit, frame);"));
});

test("plain, point, spark, and glow lights all use positional radius attenuation", () => {
  const frame = new Lit2DFrame(frameBytes);
  assert.deepEqual([0, 1, 2, 3].map((index) => frame.light(index).kind), [0, 1, 2, 3]);
  assert.doesNotMatch(LIT2D_MVP_WGSL, /kindGiFlags\.x\s*>=\s*2\.0/);
  assert.match(LIT2D_MVP_WGSL, /let ray = offset;/);
  assert.match(LIT2D_MVP_WGSL, /pow\(max\(0\.0, 1\.0 - distance \/ light\.posRadInt\.z\), 2\.0\)/);
  assert.doesNotMatch(LIT2D_MVP_WGSL, /directional/);
});

interface TracePass {
  descriptor: Record<string, unknown>;
  pipeline?: object;
  groups: object[];
  draws: number[];
}

function fakeGPU(): {
  canvas: Lit2DCanvasLike;
  device: LitGPUDevice;
  passes: TracePass[];
  pipelineCalls: Array<{ descriptor: Record<string, unknown>; pipeline: object }>;
  bindGroups: Array<{ descriptor: Record<string, unknown>; group: object }>;
  textureWrites: Array<{ destination: Record<string, unknown>; data: Uint8Array }>;
  deviceDestroyCount: { value: number };
  unconfigureCount: { value: number };
} {
  const passes: TracePass[] = [];
  const pipelineCalls: Array<{ descriptor: Record<string, unknown>; pipeline: object }> = [];
  const bindGroups: Array<{ descriptor: Record<string, unknown>; group: object }> = [];
  const textureWrites: Array<{ destination: Record<string, unknown>; data: Uint8Array }> = [];
  const deviceDestroyCount = { value: 0 };
  const unconfigureCount = { value: 0 };
  const makeTexture = () => ({ createView() { return { texture: this }; }, destroy() {} });
  const context = {
    configure() {},
    unconfigure() { unconfigureCount.value++; },
    getCurrentTexture: makeTexture,
  } as unknown as LitGPUCanvas;
  const device = {
    features: new Set<string>(),
    limits: { maxTextureDimension2D: 64, maxSampledTexturesPerShaderStage: 16 },
    lost: new Promise<{ message: string }>(() => {}),
    queue: {
      writeTexture(destination: object, data: Uint8Array) {
        textureWrites.push({ destination: destination as Record<string, unknown>, data: data.slice() });
      },
      writeBuffer() {},
      submit() {},
    },
    createTexture() { return makeTexture(); },
    createBuffer() { return { mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(0), unmap() {}, destroy() {} }; },
    createSampler() { return {}; },
    createShaderModule(descriptor: object) { return descriptor; },
    async createRenderPipelineAsync(descriptor: object) {
      const pipeline = { getBindGroupLayout() { return {}; } };
      pipelineCalls.push({ descriptor: descriptor as Record<string, unknown>, pipeline });
      return pipeline;
    },
    createBindGroupLayout() { return {}; },
    createPipelineLayout() { return {}; },
    createBindGroup(descriptor: object) {
      const group = {};
      bindGroups.push({ descriptor: descriptor as Record<string, unknown>, group });
      return group;
    },
    createCommandEncoder() {
      return {
        beginRenderPass(descriptor: object) {
          const pass: TracePass = { descriptor: descriptor as Record<string, unknown>, groups: [], draws: [] };
          passes.push(pass);
          return {
            setPipeline(pipeline: object) { pass.pipeline = pipeline; },
            setBindGroup(_index: number, group: object) { pass.groups.push(group); },
            draw(count: number) { pass.draws.push(count); },
            end() {},
          };
        },
        copyTextureToBuffer() {},
        finish() { return {}; },
      };
    },
    destroy() { deviceDestroyCount.value++; },
  } as unknown as LitGPUDevice;
  const canvas = { width: 8, height: 8, getContext: () => context } as Lit2DCanvasLike;
  return { canvas, device, passes, pipelineCalls, bindGroups, textureWrites, deviceDestroyCount, unconfigureCount };
}

test("uploaded UI texture is bound and alpha-composited over the lit scene", async () => {
  const gpu = fakeGPU();
  const renderer = new Lit2DWebGPURenderer({ width: 8, height: 8, canvas: gpu.canvas, device: gpu.device, format: "rgba8unorm" });
  try {
    assert.equal((await renderer.init()).status, "ready");
    const result = renderer.renderFrame(frameBytes);
    assert.equal(result.rendered, true);
    assert.equal(gpu.passes.length, 2, "lit rendering is followed by a UI overlay pass");

    const uploadedUI = gpu.textureWrites.find(({ destination }) => "origin" in destination);
    assert.ok(uploadedUI, "dirty UI bytes are uploaded");
    assert.deepEqual(uploadedUI!.destination.origin, { x: 2, y: 3 });
    const overlay = gpu.passes[1]!;
    const attachment = (overlay.descriptor.colorAttachments as Array<Record<string, unknown>>)[0]!;
    assert.equal(attachment.loadOp, "load", "UI preserves the completed lit scene underneath");
    assert.equal(overlay.pipeline, gpu.pipelineCalls[1]!.pipeline);
    assert.equal(overlay.groups.length, 1, "the UI texture is bound for composition");
    assert.deepEqual(overlay.draws, [3], "a full-surface triangle composites the UI");

    assert.match(LIT2D_UI_COMPOSITE_WGSL, /textureSample\(uiTexture, uiSampler, in\.uv\)/);
    const fragment = gpu.pipelineCalls[1]!.descriptor.fragment as Record<string, unknown>;
    const target = (fragment.targets as Array<Record<string, unknown>>)[0]!;
    const blend = target.blend as Record<string, Record<string, unknown>>;
    assert.equal(blend.color!.srcFactor, "src-alpha");
    assert.equal(blend.color!.dstFactor, "one-minus-src-alpha");
    assert.equal(blend.alpha!.srcFactor, "one");
    assert.equal(blend.alpha!.dstFactor, "one-minus-src-alpha");
  } finally {
    renderer.dispose();
  }
  assert.equal(gpu.deviceDestroyCount.value, 0, "disposing the renderer never destroys its shared device");
  assert.ok(gpu.unconfigureCount.value > 0, "renderer resources are released from the shared canvas context");
});

