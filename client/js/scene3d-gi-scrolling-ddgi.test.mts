import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function transpileTS(source: string, fileName: string): string {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  }).outputText;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scene3dDir = path.resolve(__dirname, "../runtime/scene3d");

type RecordedDispatch = { x: number; y: number; z: number; pipeline: string };
type RecordedWrite = {
  buffer: any;
  offset: number;
  data: Uint8Array;
  byteLength: number;
};

function createMockWebGPUDevice() {
  const createdBuffers: any[] = [];
  const createdTextures: any[] = [];
  const createdShaders: { label: string; code: string }[] = [];
  const recordedPasses: {
    label: string;
    dispatches: RecordedDispatch[];
    ended: boolean;
  }[] = [];
  const writes: RecordedWrite[] = [];

  const makeView = (tex: any) => ({ tex });
  const device: any = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 16,
      maxTextureDimension2D: 8192,
    },
    queue: {
      writeBuffer(buffer: any, offset: number, data: ArrayBufferLike | ArrayBufferView, dataOffset?: number, size?: number) {
        let slice: Uint8Array;
        if (ArrayBuffer.isView(data)) {
          const byteOff = data.byteOffset + (dataOffset ?? 0);
          const len = size ?? (data.byteLength - (dataOffset ?? 0));
          slice = new Uint8Array(data.buffer.slice(byteOff, byteOff + len));
        } else {
          const byteOff = dataOffset ?? 0;
          const len = size ?? (data.byteLength - byteOff);
          slice = new Uint8Array(data.slice(byteOff, byteOff + len));
        }
        writes.push({ buffer, offset: offset || 0, data: slice, byteLength: slice.byteLength });
      },
      submit() {},
    },
    createBuffer(desc: any) {
      const buf = {
        label: desc?.label || "",
        size: desc?.size || 0,
        usage: desc?.usage || 0,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc: any) {
      const tex = {
        label: desc?.label || "",
        width: desc?.size?.[0] || 1,
        height: desc?.size?.[1] || 1,
        format: desc?.format || "rgba16float",
        destroyed: false,
        createView() { return makeView(tex); },
        destroy() { this.destroyed = true; },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc: any) { return { label: desc?.label || "" }; },
    createShaderModule(desc: any) {
      createdShaders.push({ label: desc?.label || "", code: desc?.code || "" });
      return { label: desc?.label || "", code: desc?.code || "" };
    },
    createBindGroupLayout(desc: any) { return { label: desc?.label || "", entries: desc?.entries || [] }; },
    createPipelineLayout(desc: any) { return { label: desc?.label || "", bindGroupLayouts: desc?.bindGroupLayouts || [] }; },
    createBindGroup(desc: any) { return { layout: desc?.layout, entries: desc?.entries || [] }; },
    createComputePipeline(desc: any) {
      return {
        label: desc?.label || "",
        getBindGroupLayout(index: number) { return { pipeline: desc?.label || "", index }; },
      };
    },
    createCommandEncoder(desc: any) {
      return {
        label: desc?.label || "",
        beginComputePass(passDesc: any) {
          let currentPipe = "";
          const pass = {
            label: passDesc?.label || "",
            dispatches: [] as RecordedDispatch[],
            ended: false,
            setPipeline(pipe: any) { currentPipe = pipe?.label || ""; },
            setBindGroup() {},
            dispatchWorkgroups(x: number, y = 1, z = 1) {
              pass.dispatches.push({ x, y, z, pipeline: currentPipe });
            },
            end() { pass.ended = true; },
          };
          recordedPasses.push(pass);
          return pass;
        },
        finish() { return {}; },
      };
    },
  });

  return { device, createdBuffers, createdTextures, createdShaders, recordedPasses, writes };
}

function loadGIAPI(): any {
  const windowObj: any = {};
  const ctx: any = {
    window: windowObj,
    globalThis: windowObj,
    Float32Array,
    Uint32Array,
    Int32Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    WeakMap,
    Math,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    GPUBufferUsage: { UNIFORM: 0x40, STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 },
    GPUTextureUsage: { TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, COPY_DST: 0x02, RENDER_ATTACHMENT: 0x10 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  };
  vm.createContext(ctx);
  for (const file of ["gpu-bvh-wgpu.ts", "gi-wgpu.ts"]) {
    const src = fs.readFileSync(path.join(scene3dDir, file), "utf8");
    vm.runInContext(transpileTS(src, file), ctx, { filename: file });
  }
  return windowObj;
}

function readLastWrite(writes: RecordedWrite[], suffix: string): RecordedWrite | undefined {
  for (let i = writes.length - 1; i >= 0; i--) {
    if (writes[i]!.buffer.label.endsWith(suffix)) return writes[i];
  }
  return undefined;
}

function readUint32Slice(write: RecordedWrite): Uint32Array {
  const copy = write.data.slice();
  return new Uint32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

function readInt32Slice(write: RecordedWrite): Int32Array {
  const copy = write.data.slice();
  return new Int32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

function readFloat32Slice(write: RecordedWrite): Float32Array {
  const copy = write.data.slice();
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

function makeBVH(win: any, device: any) {
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  return bvhApi.upload(device, bvhApi.buildFromTriangles([
    { v0: [-5, 0, -5], v1: [5, 0, -5], v2: [0, 0, 5] },
  ]));
}

test("scrolling DDGI ring wrap math preserves stationary world probe slots across positive and negative shifts", () => {
  const win = loadGIAPI();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;

  // Negative & multi-period wrapping
  assert.equal(giApi.ddgiWrapCoord(0, 8), 0);
  assert.equal(giApi.ddgiWrapCoord(7, 8), 7);
  assert.equal(giApi.ddgiWrapCoord(8, 8), 0);
  assert.equal(giApi.ddgiWrapCoord(-1, 8), 7);
  assert.equal(giApi.ddgiWrapCoord(-8, 8), 0);
  assert.equal(giApi.ddgiWrapCoord(-9, 8), 7);
  assert.equal(giApi.ddgiWrapCoord(-17, 8), 7);

  // Round-trip inverse across positive and negative scroll offsets
  const grid: [number, number, number] = [8, 4, 6];
  const scrolls: [number, number, number][] = [
    [0, 0, 0],
    [1, 0, 0],
    [-1, 2, -3],
    [19, -11, 25],
    [-25, 0, -6],
  ];
  for (const scroll of scrolls) {
    for (let z = 0; z < grid[2]; z++) {
      for (let y = 0; y < grid[1]; y++) {
        for (let x = 0; x < grid[0]; x++) {
          const ring = giApi.ddgiLogicalToRingCoord(x, y, z, scroll, grid);
          assert.ok(ring[0] >= 0 && ring[0] < grid[0]);
          assert.ok(ring[1] >= 0 && ring[1] < grid[1]);
          assert.ok(ring[2] >= 0 && ring[2] < grid[2]);
          const back = Array.from(giApi.ddgiRingToLogicalCoord(ring[0], ring[1], ring[2], scroll, grid));
          assert.deepEqual(back, [x, y, z]);
        }
      }
    }
  }

  // Zero-copy invariant: a stationary world probe keeps its exact physical ring slot after scroll
  const worldCell: [number, number, number] = [5, 2, -3];
  const scrollA: [number, number, number] = [2, 0, -4];
  const scrollB: [number, number, number] = [3, 1, -6];
  const logA: [number, number, number] = [worldCell[0] - scrollA[0], worldCell[1] - scrollA[1], worldCell[2] - scrollA[2]];
  const logB: [number, number, number] = [worldCell[0] - scrollB[0], worldCell[1] - scrollB[1], worldCell[2] - scrollB[2]];
  assert.deepEqual(
    Array.from(giApi.ddgiLogicalToRingCoord(logA[0], logA[1], logA[2], scrollA, grid)),
    Array.from(giApi.ddgiLogicalToRingCoord(logB[0], logB[1], logB[2], scrollB, grid)),
  );

  // Snapped origin stays locked inside a cell and jumps by exactly one spacing unit at cell boundary
  const spacing: [number, number, number] = [3, 2, 3];
  const s0 = giApi.ddgiSnapOrigin([0.1, 0.2, 0.3], [8, 4, 8], spacing);
  const s1 = giApi.ddgiSnapOrigin([2.9, 1.9, 2.9], [8, 4, 8], spacing);
  assert.deepEqual(Array.from(s0.scroll), Array.from(s1.scroll));
  assert.deepEqual(Array.from(s0.origin), Array.from(s1.origin));
  const s2 = giApi.ddgiSnapOrigin([3.0, 0.2, 0.3], [8, 4, 8], spacing);
  assert.equal(s2.scroll[0], s0.scroll[0] + 1);
  assert.equal(s2.origin[0], s0.origin[0] + spacing[0]);
  const sNeg = giApi.ddgiSnapOrigin([-0.1, 0.2, 0.3], [8, 4, 8], spacing);
  assert.equal(sNeg.scroll[0], s0.scroll[0] - 1);
  assert.equal(sNeg.origin[0], s0.origin[0] - spacing[0]);
});

test("scrolling DDGI invalidates only entering slices on scroll and all probes on geometry change", () => {
  const win = loadGIAPI();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;
  const mock = createMockWebGPUDevice();
  const bvh = makeBVH(win, mock.device);

  // 4x2x4 = 32 probes, divisor 2 -> 16 probes/frame budget
  const gi = giApi.createController(mock.device, {
    bvh,
    config: {
      mode: "ddgi",
      width: 64,
      height: 64,
      ddgi: {
        gridDims: [4, 2, 4],
        probeSpacing: [2, 2, 2],
        raysPerProbe: 64,
        scrolling: true,
        scrollUpdateDivisor: 2,
      },
    },
  });

  // Initial drain: 32 dirty probes across 2 budgeted frames (16 + 16)
  mock.writes.length = 0;
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [0, 0, 0], geometryHash: "g1" });
  let stats = gi.getStats();
  assert.equal(stats.ddgiScrolling, true);
  assert.equal(stats.ddgiUpdatedProbes, 16);
  assert.equal(stats.ddgiDirtyProbes, 16);
  assert.equal(stats.ddgiInvalidationCount, 32);
  assert.deepEqual(Array.from(stats.ddgiOrigin), [-4, -2, -4]);

  gi.update(mock.device.createCommandEncoder(), { cameraPos: [0.5, 0.5, 0.5], geometryHash: "g1" });
  stats = gi.getStats();
  assert.equal(stats.ddgiDirtyProbes, 0);
  assert.equal(stats.ddgiInvalidationCount, 32, "sub-cell movement must not invalidate probes");

  // Single +X cell scroll: entering slice has ny * nz = 2 * 4 = 8 probes
  mock.writes.length = 0;
  const invBeforeScroll = stats.ddgiInvalidationCount;
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [2.1, 0.5, 0.5], geometryHash: "g1" });
  stats = gi.getStats();
  assert.deepEqual(Array.from(stats.ddgiOrigin), [-2, -2, -4]);
  assert.deepEqual(Array.from(stats.ddgiScrollOffset), [-1, -1, -2]);
  assert.equal(stats.ddgiInvalidationCount - invBeforeScroll, 8);
  assert.equal(stats.ddgiDirtyProbes, 0, "all 8 newly entered probes fit inside the 16-probe budget");

  // Verify the 8 dirty ring slots were prioritized at the head of ddgi-update-list with MSB flag
  const listWrite = readLastWrite(mock.writes, "ddgi-update-list");
  assert.ok(listWrite);
  const updateList = readUint32Slice(listWrite!);
  assert.equal(updateList.length, 16);
  const dirtyEntries = Array.from(updateList).filter((v) => (v & 0x80000000) !== 0);
  assert.equal(dirtyEntries.length, 8);
  for (let i = 0; i < 8; i++) {
    assert.ok((updateList[i]! & 0x80000000) !== 0, "dirty probes must be scheduled ahead of clean probes");
  }
  // Verify exact ring coordinates of entering logical slice lx = 3
  const expectedRing = new Set<number>();
  const scroll: [number, number, number] = stats.ddgiScrollOffset;
  const grid: [number, number, number] = [4, 2, 4];
  for (let lz = 0; lz < 4; lz++) {
    for (let ly = 0; ly < 2; ly++) {
      const [rx, ry, rz] = giApi.ddgiLogicalToRingCoord(3, ly, lz, scroll, grid);
      expectedRing.add(rx + 4 * (ry + 2 * rz));
    }
  }
  const actualDirtyRing = new Set(dirtyEntries.map((v) => v & 0x7fffffff));
  assert.deepEqual(actualDirtyRing, expectedRing);

  // Verify scroll flags buffer: 8 dirty (2), 8 active clean (1), 16 idle copy-through (0)
  const flagsWrite = readLastWrite(mock.writes, "ddgi-scroll-flags");
  assert.ok(flagsWrite);
  const flags = Array.from(readUint32Slice(flagsWrite!));
  assert.equal(flags.filter((f) => f === 2).length, 8);
  assert.equal(flags.filter((f) => f === 1).length, 8);
  assert.equal(flags.filter((f) => f === 0).length, 16);

  // Verify scroll state uniform carries signed scroll offset and enabled=1
  const stateWrite = readLastWrite(mock.writes, "ddgi-scroll-state");
  assert.ok(stateWrite);
  const stateI32 = readInt32Slice(stateWrite!);
  assert.deepEqual([stateI32[0], stateI32[1], stateI32[2], stateI32[3]], [-1, -1, -2, 1]);

  // Verify diagonal scroll (-1 X, +1 Z) deduplicates overlapping edge (8 + 8 - 2 = 14 unique probes)
  const invBeforeDiag = stats.ddgiInvalidationCount;
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [0.2, 0.5, 2.2], geometryHash: "g1" });
  stats = gi.getStats();
  assert.equal(stats.ddgiInvalidationCount - invBeforeDiag, 14);

  // Verify large teleport (>= grid dim) invalidates all 32 probes
  const invBeforeTeleport = stats.ddgiInvalidationCount;
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [100, 0, 0], geometryHash: "g1" });
  stats = gi.getStats();
  assert.equal(stats.ddgiInvalidationCount - invBeforeTeleport, 32);
  assert.equal(stats.ddgiDirtyProbes, 16);

  // Drain remaining dirty probes
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [100, 0, 0], geometryHash: "g1" });
  assert.equal(gi.getStats().ddgiDirtyProbes, 0);

  // Geometry hash change invalidates all 32 probes
  const invBeforeGeo = gi.getStats().ddgiInvalidationCount;
  gi.update(mock.device.createCommandEncoder(), { cameraPos: [100, 0, 0], geometryHash: "g2" });
  stats = gi.getStats();
  assert.equal(stats.ddgiInvalidationCount - invBeforeGeo, 32);
  assert.equal(stats.ddgiDirtyProbes, 16);

  // Explicit invalidateDDGI() marks all probes dirty again
  const invBeforeExplicit = stats.ddgiInvalidationCount;
  gi.invalidateDDGI();
  assert.equal(gi.getStats().ddgiDirtyProbes, 32);
  assert.equal(gi.getStats().ddgiInvalidationCount - invBeforeExplicit, 32);

  // Uniform sizes remain 224 bytes (GIParams) and 288 bytes (GISSRParams)
  mock.writes.length = 0;
  gi.renderFrame(mock.device.createCommandEncoder(), { cameraPos: [100, 0, 0], geometryHash: "g2" });
  assert.equal(mock.writes.filter((w) => w.byteLength === 224).length, 1);
  assert.equal(mock.writes.filter((w) => w.byteLength === 288).length, 1);

  gi.dispose();
  assert.ok(mock.createdBuffers.find((b) => b.label.endsWith("ddgi-scroll-state"))?.destroyed);
  assert.ok(mock.createdBuffers.find((b) => b.label.endsWith("ddgi-update-list"))?.destroyed);
  assert.ok(mock.createdBuffers.find((b) => b.label.endsWith("ddgi-scroll-flags"))?.destroyed);
  bvh.dispose();
});

test("scrolling DDGI ray budget achieves 2-4x fewer rays/frame and covers every probe round-robin", () => {
  const win = loadGIAPI();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;
  const mock = createMockWebGPUDevice();
  const bvh = makeBVH(win, mock.device);

  // Default scrolling divisor = 3 (8x4x8 = 256 probes, 64 rays/probe -> 16384 full rays)
  const giDefault = giApi.createController(mock.device, {
    bvh,
    config: {
      mode: "ddgi",
      width: 64,
      height: 64,
      ddgi: { gridDims: [8, 4, 8], raysPerProbe: 64, scrolling: true },
    },
  });
  assert.equal(giDefault.getConfig().ddgi.scrollUpdateDivisor, 3);
  mock.recordedPasses.length = 0;
  giDefault.update(mock.device.createCommandEncoder(), { cameraPos: [0, 0, 0] });
  const defStats = giDefault.getStats();
  const defRatio = defStats.ddgiFullFrameRays / defStats.ddgiDispatchedRays;
  assert.ok(defRatio >= 2.0 && defRatio <= 4.0, `default ray reduction ratio ${defRatio} should be in [2, 4]`);
  const defTracePass = mock.recordedPasses.find((p) => p.label.endsWith("ddgi-trace"));
  assert.ok(defTracePass);
  assert.equal(defTracePass!.dispatches[0]!.y, defStats.ddgiUpdatedProbes);
  assert.equal(defTracePass!.dispatches[1]!.x, Math.ceil(defStats.ddgiUpdatedProbes / 64));
  giDefault.dispose();

  // Explicit divisor = 4 -> exactly 4x fewer rays/frame and full coverage over 4 frames
  const giDiv4 = giApi.createController(mock.device, {
    bvh,
    config: {
      mode: "ddgi",
      width: 64,
      height: 64,
      ddgi: { gridDims: [8, 4, 8], raysPerProbe: 64, scrolling: true, scrollUpdateDivisor: 4 },
    },
  });
  const seen = new Set<number>();
  for (let f = 0; f < 4; f++) {
    mock.writes.length = 0;
    mock.recordedPasses.length = 0;
    giDiv4.update(mock.device.createCommandEncoder(), { cameraPos: [0, 0, 0] });
    const st = giDiv4.getStats();
    assert.equal(st.ddgiFullFrameRays / st.ddgiDispatchedRays, 4.0);
    const tracePass = mock.recordedPasses.find((p) => p.label.endsWith("ddgi-trace"));
    assert.equal(tracePass!.dispatches[0]!.y, 64);
    const listWrite = readLastWrite(mock.writes, "ddgi-update-list");
    for (const packed of readUint32Slice(listWrite!)) {
      seen.add(packed & 0x7fffffff);
    }
  }
  assert.equal(seen.size, 256, "4 budgeted frames at divisor=4 must update every probe");
  giDiv4.dispose();

  // Explicit rayBudget caps dispatched rays strictly <= rayBudget
  const giCap = giApi.createController(mock.device, {
    bvh,
    config: {
      mode: "ddgi",
      width: 64,
      height: 64,
      ddgi: { gridDims: [8, 4, 8], raysPerProbe: 64, scrolling: true, rayBudget: 5000 },
    },
  });
  giCap.update(mock.device.createCommandEncoder(), { cameraPos: [0, 0, 0] });
  const capStats = giCap.getStats();
  assert.ok(capStats.ddgiDispatchedRays <= 5000);
  assert.ok(capStats.ddgiFullFrameRays / capStats.ddgiDispatchedRays >= 2.0);
  assert.ok(capStats.ddgiFullFrameRays / capStats.ddgiDispatchedRays <= 4.0);
  giCap.dispose();
  bvh.dispose();
});

test("static DDGI fallback preserves existing behavior when scrolling is disabled", () => {
  const win = loadGIAPI();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;
  const mock = createMockWebGPUDevice();
  const bvh = makeBVH(win, mock.device);

  const defCfg = giApi.buildDDGIConfig();
  assert.equal(defCfg.scrolling, false);
  assert.equal(defCfg.scrollUpdateDivisor, 1);
  assert.equal(defCfg.rayBudget, 0);

  const gi = giApi.createController(mock.device, {
    bvh,
    config: {
      mode: "ddgi",
      width: 64,
      height: 64,
      ddgi: { gridDims: [4, 2, 4], origin: [-7, -1, -7], probeSpacing: [2, 2, 2], raysPerProbe: 64 },
    },
  });

  // Moving camera far away and changing geometryHash must NOT scroll or invalidate static probes
  for (const [cam, hash] of [
    [[0, 0, 0], "h0"],
    [[50, 12, -30], "h1"],
    [[-100, 0, 80], "h2"],
  ] as [[number, number, number], string][]) {
    mock.recordedPasses.length = 0;
    mock.writes.length = 0;
    gi.update(mock.device.createCommandEncoder(), { cameraPos: cam, geometryHash: hash });
    const stats = gi.getStats();
    assert.equal(stats.ddgiScrolling, false);
    assert.deepEqual(Array.from(stats.ddgiOrigin), [-7, -1, -7]);
    assert.deepEqual(Array.from(stats.ddgiScrollOffset), [0, 0, 0]);
    assert.equal(stats.ddgiDirtyProbes, 0);
    assert.equal(stats.ddgiInvalidationCount, 0);
    assert.equal(stats.ddgiUpdatedProbes, 32);
    assert.equal(stats.ddgiDispatchedRays, 32 * 64);

    // Static mode dispatches all probes and skips scroll buffer writes
    const tracePass = mock.recordedPasses.find((p) => p.label.endsWith("ddgi-trace"));
    assert.ok(tracePass);
    assert.equal(tracePass!.dispatches[0]!.y, 32);
    assert.equal(tracePass!.dispatches[1]!.x, Math.ceil(32 / 64));
    assert.equal(readLastWrite(mock.writes, "ddgi-scroll-state"), undefined);
    assert.equal(readLastWrite(mock.writes, "ddgi-update-list"), undefined);
    assert.equal(readLastWrite(mock.writes, "ddgi-scroll-flags"), undefined);

    // Uniform GIParams still carries fixed static origin
    const paramWrite = readLastWrite(mock.writes, "params");
    assert.ok(paramWrite);
    assert.equal(paramWrite!.byteLength, 224);
    const f32 = readFloat32Slice(paramWrite!);
    assert.deepEqual([f32[36], f32[37], f32[38]], [-7, -1, -7]);
  }

  // Calling invalidateDDGI() in static mode is a safe no-op
  gi.invalidateDDGI();
  assert.equal(gi.getStats().ddgiDirtyProbes, 0);
  assert.equal(gi.getStats().ddgiInvalidationCount, 0);

  gi.dispose();
  bvh.dispose();
});

test("scrolling DDGI WGSL shaders preserve contract and pass naga validation when installed", () => {
  const win = loadGIAPI();
  const giApi = win.__gosx_scene3d_gi_wgpu_api;

  const shaders: Record<string, string> = {
    "ddgi-trace": giApi.buildDDGITraceWGSL(),
    "ddgi-classify": giApi.WGSL_DDGI_CLASSIFY,
    "ddgi-irr": giApi.buildDDGIUpdateIrradianceWGSL(),
    "ddgi-dist": giApi.buildDDGIUpdateDistanceWGSL(),
    "gi-combine": giApi.WGSL_GI_COMBINE,
    "gi-ssr-trace": giApi.WGSL_GI_SSR_TRACE,
  };

  assert.match(shaders["ddgi-trace"]!, /ddgiRingToLogical\(/);
  assert.match(shaders["ddgi-trace"]!, /ddgiUpdateList/);
  assert.match(shaders["ddgi-classify"]!, /ddgiUpdateList/);
  assert.match(shaders["ddgi-irr"]!, /ddgiScrollFlags/);
  assert.match(shaders["ddgi-irr"]!, /textureStore\(outIrrAtlas, vec2i\(gid\.xy\), textureLoad\(prevIrrAtlas/);
  assert.match(shaders["ddgi-dist"]!, /ddgiScrollFlags/);
  assert.match(shaders["ddgi-dist"]!, /textureStore\(outDistAtlas, vec2i\(gid\.xy\), textureLoad\(prevDistAtlas/);
  assert.match(shaders["gi-combine"]!, /ddgiScroll\.scroll\.xyz/);
  assert.match(shaders["gi-ssr-trace"]!, /ddgiScroll\.scroll\.xyz/);

  let hasNaga = false;
  try {
    execFileSync("naga", ["--version"], { stdio: "ignore" });
    hasNaga = true;
  } catch {
    hasNaga = false;
  }
  if (!hasNaga) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-gi-naga-"));
  try {
    for (const [name, code] of Object.entries(shaders)) {
      const filePath = path.join(tmpDir, `${name}.wgsl`);
      fs.writeFileSync(filePath, code, "utf8");
      execFileSync("naga", [filePath], { stdio: "pipe" });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
