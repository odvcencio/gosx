import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scene3dDir = path.join(__dirname, "..", "runtime", "scene3d");

type MockLayoutEntry = { binding: number; [key: string]: unknown };
type MockResource = { label?: string; _tex?: { label: string }; buffer?: unknown; [key: string]: unknown };
type MockBindGroupEntry = { binding: number; resource: MockResource; [key: string]: unknown };
type MockBindGroupLayout = { _id: number; label: string; entries: MockLayoutEntry[] };
type MockPipelineLayout = { _id: number; label: string; bindGroupLayouts: MockBindGroupLayout[] };
type MockBindGroupLayoutLike = { _id?: number; label?: string; entries?: MockLayoutEntry[]; _auto?: boolean; groupIdx?: number; bindGroupLayouts?: MockBindGroupLayoutLike[] };
type MockPipelineDesc = { label?: string; layout?: MockBindGroupLayoutLike | string; bindGroupLayouts?: MockBindGroupLayoutLike[]; entries?: MockLayoutEntry[]; compute?: unknown; [key: string]: unknown };
type MockBuffer = { _id: number; label: string; size: number; usage: number; destroyed: boolean; destroy(): void };
type MockTextureDesc = { label?: string; size: number[] | { width: number; height: number; depthOrArrayLayers?: number }; format?: string; usage?: number; [key: string]: unknown };
type MockTextureView = { _texId: number; _tex: MockTexture; label: string; viewDesc: unknown };
type MockTexture = {
  _id: number; label: string; width: number; height: number; depthOrArrayLayers: number; format: string | undefined; usage: number | undefined;
  desc: MockTextureDesc; destroyed: boolean; createView(viewDesc?: unknown): MockTextureView; destroy(): void;
};
type MockBindGroup = { _id: number; label: string; layout: unknown; entries: MockBindGroupEntry[] };
type MockPipeline = {
  _id: number; label: string; desc: MockPipelineDesc; layout?: unknown; compute?: unknown;
  getBindGroupLayout(groupIdx: number): MockBindGroupLayoutLike;
};
type MockPassDesc = { label?: string; [key: string]: unknown };
type MockPassRecord = {
  kind: string; label: string; desc: MockPassDesc; pipeline: MockPipeline | null;
  bindGroups: Record<string, MockBindGroup>; dispatches: Array<[number, number, number]>;
  indirectDispatches: Array<{ buf: unknown; off: number | undefined }>; draws: number[]; indexedDraws: number[];
  ended: boolean;
};
type MockWrite = { buffer: MockBuffer; offset: number; data: Float32Array; byteLength: number; dataOffset: number | undefined; size: number | undefined };
type MockCommandEncoder = {
  label: string;
  beginComputePass(passDesc?: MockPassDesc): {
    setPipeline(pipeline: MockPipeline): void; setBindGroup(index: number, bg: MockBindGroup): void;
    dispatchWorkgroups(x: number, y?: number, z?: number): void; dispatchWorkgroupsIndirect(buf: unknown, off?: number): void; end(): void;
  };
  beginRenderPass(passDesc?: MockPassDesc): {
    setPipeline(pipeline: MockPipeline): void; setBindGroup(index: number, bg: MockBindGroup): void;
    setVertexBuffer(): void; setIndexBuffer(): void; setViewport(): void; setScissorRect(): void;
    draw(count: number): void; drawIndexed(count: number): void; end(): void;
  };
  finish(): { _encoder: boolean };
};
type MockDevice = {
  limits: Record<string, number>;
  queue: { writeBuffer(buffer: MockBuffer, offset: number, data: Float32Array, dataOffset?: number, size?: number): void; writeTexture(): void; submit(): void };
  createBuffer(desc: { label?: string; size: number; usage: number }): MockBuffer;
  createTexture(desc: MockTextureDesc): MockTexture;
  createSampler(desc?: { label?: string }): { _id: number; label: string };
  createShaderModule(desc: { label?: string; code?: string }): { _id: number; label: string; code: string };
  createBindGroupLayout(desc: { label?: string; entries?: MockLayoutEntry[] }): MockBindGroupLayout;
  createPipelineLayout(desc: { label?: string; bindGroupLayouts?: MockBindGroupLayout[] }): MockPipelineLayout;
  createBindGroup(desc: { label?: string; layout?: unknown; entries?: MockBindGroupEntry[] }): MockBindGroup;
  _bindGroups: MockBindGroup[];
  createComputePipeline(desc: MockPipelineDesc): MockPipeline;
  createRenderPipeline(desc: MockPipelineDesc): MockPipeline;
  createCommandEncoder(desc?: { label?: string }): MockCommandEncoder;
};
type MockResult = { device: MockDevice; createdBuffers: MockBuffer[]; createdTextures: MockTexture[]; createdComputePipelines: MockPipeline[]; createdRenderPipelines: MockPipeline[]; recordedPasses: MockPassRecord[]; writes: MockWrite[] };

function readScene3dFile(name: string): string {
  return fs.readFileSync(path.join(scene3dDir, name), "utf8");
}

function createMockWebGPUDevice(limitsOverride: Record<string, number> = {}): MockResult {
  const createdBuffers: MockBuffer[] = [];
  const createdTextures: MockTexture[] = [];
  const createdComputePipelines: MockPipeline[] = [];
  const createdRenderPipelines: MockPipeline[] = [];
  const recordedPasses: MockPassRecord[] = [];
  const writes: MockWrite[] = [];
  let idSeq = 1;

  const device: MockDevice = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 16,
      maxComputeInvocationsPerWorkgroup: 256,
      maxTextureDimension2D: 8192,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
      ...limitsOverride,
    },
    queue: {
      writeBuffer(buffer: MockBuffer, offset: number, data: Float32Array, dataOffset?: number, size?: number) {
        writes.push({ buffer, offset: offset || 0, data, byteLength: data?.byteLength ?? 0, dataOffset, size });
      },
      writeTexture() {},
      submit() {},
    },
    createBuffer(desc: { label?: string; size: number; usage: number }) {
      const buf: MockBuffer = {
        _id: idSeq++,
        label: desc.label || "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc: MockTextureDesc) {
      const sizeArr = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height, desc.size.depthOrArrayLayers || 1];
      const tex: MockTexture = {
        _id: idSeq++,
        label: desc.label || "",
        width: sizeArr[0],
        height: sizeArr[1],
        depthOrArrayLayers: sizeArr[2] || 1,
        format: desc.format,
        usage: desc.usage,
        desc,
        destroyed: false,
        createView(viewDesc?: unknown) { return { _texId: tex._id, _tex: tex, label: tex.label, viewDesc: viewDesc || null }; },
        destroy() { this.destroyed = true; },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc?: { label?: string }) { return { _id: idSeq++, label: desc?.label || "" }; },
    createShaderModule(desc: { label?: string; code?: string }) { return { _id: idSeq++, label: desc.label || "", code: desc.code || "" }; },
    createBindGroupLayout(desc: { label?: string; entries?: MockLayoutEntry[] }) { return { _id: idSeq++, label: desc.label || "", entries: desc.entries || [] }; },
    createPipelineLayout(desc: { label?: string; bindGroupLayouts?: MockBindGroupLayout[] }) { return { _id: idSeq++, label: desc.label || "", bindGroupLayouts: desc.bindGroupLayouts || [] }; },
    createBindGroup(desc: { label?: string; layout?: unknown; entries?: MockBindGroupEntry[] }) {
      const bg: MockBindGroup = { _id: idSeq++, label: desc.label || "", layout: desc.layout, entries: desc.entries || [] };
      device._bindGroups.push(bg);
      return bg;
    },
    _bindGroups: [],
    createComputePipeline(desc: MockPipelineDesc) {
      const pipe: MockPipeline = {
        _id: idSeq++,
        label: desc.label || "",
        desc,
        layout: desc.layout,
        compute: desc.compute,
        getBindGroupLayout(groupIdx: number) {
          if (desc.layout && typeof desc.layout === "object" && desc.layout.bindGroupLayouts) return desc.layout.bindGroupLayouts[groupIdx];
          return { _auto: true, groupIdx, entries: undefined };
        },
      };
      createdComputePipelines.push(pipe);
      return pipe;
    },
    createRenderPipeline(desc: MockPipelineDesc) {
      const pipe: MockPipeline = {
        _id: idSeq++,
        label: desc.label || "",
        desc,
        getBindGroupLayout(groupIdx: number) {
          if (desc.layout && typeof desc.layout === "object" && desc.layout.bindGroupLayouts) return desc.layout.bindGroupLayouts[groupIdx];
          return { _auto: true, groupIdx, entries: undefined };
        },
      };
      createdRenderPipelines.push(pipe);
      return pipe;
    },
    createCommandEncoder(desc?: { label?: string }) {
      return {
        label: desc?.label || "",
        beginComputePass(passDesc?: MockPassDesc) {
          const rec: MockPassRecord = { kind: "compute", label: passDesc?.label || "", desc: passDesc || {}, pipeline: null, bindGroups: {}, dispatches: [], indirectDispatches: [], draws: [], indexedDraws: [], ended: false };
          recordedPasses.push(rec);
          return {
            setPipeline(p: MockPipeline) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: MockBindGroup) { rec.bindGroups[idx] = bg; },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: unknown, off?: number) { rec.indirectDispatches.push({ buf, off }); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(passDesc?: MockPassDesc) {
          const rec: MockPassRecord = { kind: "render", label: passDesc?.label || "", desc: passDesc || {}, pipeline: null, bindGroups: {}, dispatches: [], indirectDispatches: [], draws: [], indexedDraws: [], ended: false };
          recordedPasses.push(rec);
          return {
            setPipeline(p: MockPipeline) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: MockBindGroup) { rec.bindGroups[idx] = bg; },
            setVertexBuffer() {},
            setIndexBuffer() {},
            setViewport() {},
            setScissorRect() {},
            draw(n: number) { rec.draws.push(n); },
            drawIndexed(n: number) { rec.indexedDraws.push(n); },
            end() { rec.ended = true; },
          };
        },
        finish() { return { _encoder: true }; },
      };
    },
  });

  return { device, createdBuffers, createdTextures, createdComputePipelines, createdRenderPipelines, recordedPasses, writes };
}

type BvhSceneInput = {
  meshes: Array<{ id: string; positions: number[]; normals: number[]; indices: number[]; materialIndex: number }>;
  instances: Array<{ id: string; meshId: string; materialIndex: number; modelMatrix: number[] }>;
  materials: Array<{ baseColor: number[]; roughness: number }>;
};
type BvhSyncResult = { updated?: boolean; blasRebuilt?: number; blasCount?: number; handle: { getPack(): { shading: number[] } } };
type BvhApi = {
  buildFromTriangles(triangles: Array<{ v0: number[]; v1: number[]; v2: number[]; n0: number[]; n1: number[]; n2: number[]; materialIndex: number; objectIndex: number }>, materials: Array<{ baseColor: number[]; roughness: number }>): unknown;
  upload(device: MockDevice, pack: unknown, opts: { labelPrefix: string }): unknown;
  createSceneSync(device: MockDevice, opts: { labelPrefix: string }): { sync(scene: BvhSceneInput): BvhSyncResult; stats(): { blasCount: number }; dispose(): void };
};
type PtApi = {
  createController(device: MockDevice, opts: { config: Record<string, unknown>; bvh: unknown }): { render(encoder: unknown, frame: unknown): boolean };
  isSupported(device: { limits: { maxStorageBuffersPerShaderStage: number; maxComputeInvocationsPerWorkgroup: number; maxStorageBufferBindingSize: number; maxBufferSize: number }; createComputePipeline(): Record<string, never>; createBuffer(): Record<string, never> }): boolean;
  WGSL_PT_PROMOTE_QUEUE: string; WGSL_PT_WAVEFRONT_EXTEND: string; WGSL_PT_RAYGEN_PRIMARY: string;
};
type RendergraphSpec = {
  targets: Array<{ name: string; format: string; scale?: number; width?: number; height?: number; usage?: string[] }>;
  passes: Array<{ name: string; kind: string; edges: Array<{ target: string; access: string }> }>;
  outputs: string[];
};
type RendergraphApi = {
  compile(spec: RendergraphSpec, width: number, height: number): unknown;
  createExecutor(device: MockDevice, plan: unknown): { resize(width: number, height: number): void; dispose(): void; execute(encoder: unknown, arg: { handlers: Record<string, unknown> }): { executedPasses: Iterable<string> } };
};
type GpuSceneApi = { packGPUVertexPool(position: number[], normal: number[], uv: number[], tangent: number[]): { buffer: ArrayBuffer; byteOffset: number } };
type HairApi = {
  createHairSSSController(getDevice: () => { device: MockDevice }): {
    renderHair(encoder: unknown, frame: { viewProj: number[]; eyePos: number[]; strands: Array<{ points: number[][] }>; colorView: unknown; depthView: unknown }): boolean;
    dispose(): void;
  };
};
type TestContext = {
  __gosx_scene3d_bvh_wgpu_api: BvhApi;
  __gosx_scene3d_pathtracer_wgpu_api: PtApi;
  __gosx_scene3d_rendergraph_wgpu_api: RendergraphApi;
  __gosx_scene3d_gpu_scene_wgpu_api: GpuSceneApi;
  __gosx_scene3d_hair_sss_wgpu_api: HairApi;
  __gosx_scene3d_gi_wgpu_api: { WGSL_GI_HIZ_MIP: string };
};

let sharedCtx: TestContext | null = null;
function loadContext(): TestContext {
  if (sharedCtx) return sharedCtx;
  const sandbox = {
    console, Math, JSON, Number, Object, Array, String, Boolean, BigInt,
    Float32Array, Float64Array, Uint32Array, Uint8Array, Int32Array, ArrayBuffer, DataView,
    Promise, Error, Map, Set, WeakMap, WeakSet,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, VERTEX: 8, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x1, TEXTURE_BINDING: 0x4, COPY_DST: 0x2, STORAGE_BINDING: 0x8 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  };
  (sandbox as { window?: unknown }).window = sandbox;
  (sandbox as { globalThis?: unknown }).globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const files = [
    "gpu-bvh-wgpu.ts", "gi-wgpu.ts", "pathtracer-wgpu.ts", "gpu-scene-wgpu.ts",
    "visbuffer-wgpu.ts", "rendergraph-wgpu.ts", "hair-sss-wgpu.ts", "gtao-wgpu.ts", "ssr-wgpu.ts",
  ];
  for (const file of files) {
    const js = ts.transpileModule(readScene3dFile(file), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    vm.runInContext(js, ctx, { filename: file });
  }
  sharedCtx = ctx as unknown as TestContext;
  return sharedCtx;
}

function makeBVHHandle(ctx: TestContext, device: MockDevice): unknown {
  const bvh = ctx.__gosx_scene3d_bvh_wgpu_api;
  const pack = bvh.buildFromTriangles([{
    v0: [-1, 0, -1], v1: [1, 0, -1], v2: [0, 0, 1],
    n0: [0, 1, 0], n1: [0, 1, 0], n2: [0, 1, 0],
    materialIndex: 0, objectIndex: 0,
  }], [{ baseColor: [0.8, 0.8, 0.8], roughness: 0.6 }]);
  return bvh.upload(device, pack, { labelPrefix: "test-bvh-" });
}

function renderPathTracerOnce(configOverrides: Record<string, unknown> = {}) {
  const ctx = loadContext();
  const pt = ctx.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = createMockWebGPUDevice();
  const handle = makeBVHHandle(ctx, mock.device);
  const controller = pt.createController(mock.device, {
    config: { enabled: true, width: 4, height: 4, maxBounces: 2, ...configOverrides },
    bvh: handle,
  });
  const encoder = mock.device.createCommandEncoder({ label: "test-pt" });
  const ok = controller.render(encoder, {});
  assert.equal(ok, true, "path tracer render succeeded on mock device");
  return { ctx, pt, mock, controller, handle };
}

test("F1 pathtracer pipelines use explicit layouts matching supplied bind groups", () => {
  const { mock } = renderPathTracerOnce();
  assert.ok(mock.createdComputePipelines.length > 0);
  for (const pipe of mock.createdComputePipelines) {
    assert.notEqual(pipe.desc.layout, "auto", `pipeline ${pipe.label} must not use auto layout`);
    assert.ok(pipe.desc.layout && Array.isArray((pipe.desc.layout as MockBindGroupLayoutLike).bindGroupLayouts), `pipeline ${pipe.label} has explicit pipeline layout`);
  }
  // Every bind group set on a pass must have exactly the entries of that group's layout.
  for (const pass of mock.recordedPasses) {
    if (!pass.pipeline) continue;
    for (const [idxStr, bg] of Object.entries(pass.bindGroups)) {
      const idx = Number(idxStr);
      const layout = pass.pipeline.getBindGroupLayout(idx);
      assert.ok(layout && Array.isArray(layout.entries), `pass ${pass.label} group ${idx} layout has entries`);
      const layoutBindings = layout.entries!.map((e) => e.binding).sort((a, b) => a - b);
      const groupBindings = bg.entries.map((e) => e.binding).sort((a, b) => a - b);
      assert.deepEqual(groupBindings, layoutBindings, `pass ${pass.label} group ${idx} bind group entries match layout`);
    }
  }
});

test("F2 pathtracer fits eight storage buffers per stage", () => {
  const ctx = loadContext();
  const pt = ctx.__gosx_scene3d_pathtracer_wgpu_api;
  const mkDevice = (n: number) => ({
    limits: { maxStorageBuffersPerShaderStage: n, maxComputeInvocationsPerWorkgroup: 256, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
    createComputePipeline() { return {}; },
    createBuffer() { return {}; },
  });
  assert.equal(pt.isSupported(mkDevice(7)), false);
  assert.equal(pt.isSupported(mkDevice(8)), true, "baseline adapters can run the complete wavefront pipeline");
  assert.equal(pt.isSupported(mkDevice(9)), true);
  assert.equal(pt.isSupported(mkDevice(10)), true);
});

test("F3 pathtracer combines direct and indirect when SVGF is disabled", () => {
  const { mock } = renderPathTracerOnce({ svgf: false, restirDI: false, restirGI: false });
  const labels = mock.recordedPasses.map((p) => p.label);
  const combineIdx = labels.findIndex((l) => l.includes("combine"));
  const accumIdx = labels.findIndex((l) => l.includes("accumulate"));
  assert.ok(combineIdx >= 0, "a direct+indirect combine pass runs when SVGF is off");
  assert.ok(accumIdx > combineIdx, "accumulate runs after combine");
  const accumPass = mock.recordedPasses[accumIdx];
  const srcBinding = accumPass.bindGroups[0].entries.find((e) => e.binding === 1)!;
  const srcLabel = srcBinding.resource.label || srcBinding.resource._tex?.label || "";
  assert.ok(!srcLabel.includes("indirect"), `accumulate source is combined frame, got ${srcLabel}`);
  // Combine pass must bind both direct and indirect textures.
  const combinePass = mock.recordedPasses[combineIdx];
  const texLabels = combinePass.bindGroups[0].entries.map((e) => e.resource.label || e.resource._tex?.label || "");
  assert.ok(texLabels.some((l) => l.includes("direct")), "combine reads directTex");
  assert.ok(texLabels.some((l) => l.includes("indirect")), "combine reads indirectTex");
});

test("F4 pathtracer swaps the count and queue together without a promotion dispatch", () => {
  const { pt, mock } = renderPathTracerOnce({ maxBounces: 3 });
  assert.match(pt.WGSL_PT_WAVEFRONT_EXTEND, /atomicAdd\(&pathQueueOut.count/);
  const preps = mock.recordedPasses.filter(p => p.label.includes("prep-ind-"));
  assert.equal(preps.length, 3);
  assert.equal(mock.recordedPasses.some(p => p.label.includes("promote")), false);
  const header = (bounce: number, binding: number) => preps[bounce]!.bindGroups[0].entries.find(e => e.binding === binding)!.resource;
  assert.equal(header(0, 0).size, 16);
  assert.notEqual(header(0, 0).buffer, header(0, 2).buffer);
  assert.equal(header(0, 2).buffer, header(1, 0).buffer);
  assert.equal(header(0, 0).buffer, header(2, 0).buffer);
});

test("F13 pathtracer samplesPerPixel dispatches multiple primary samples", () => {
  const { mock } = renderPathTracerOnce({ samplesPerPixel: 2 });
  const raygens = mock.recordedPasses.filter((p) => p.label.includes("raygen"));
  assert.equal(raygens.length, 2, "two primary-ray samples generated in first frame");
  const accums = mock.recordedPasses.filter((p) => p.label.includes("accumulate"));
  assert.equal(accums.length, 2, "each sample accumulated with running average weight");
});

test("F5 pathtracer path state carries hit normal/material and later radiance accumulates", () => {
  const { pt, mock } = renderPathTracerOnce({ maxBounces: 3 });
  const extend = pt.WGSL_PT_WAVEFRONT_EXTEND;
  assert.match(extend, /hitNormalMat/, "extend reads carried hit normal/material from path state");
  assert.match(pt.WGSL_PT_RAYGEN_PRIMARY, /hitNormalMat/, "raygen seeds path state with primary hit normal/material");
  assert.match(extend, /curHitRes\.radianceW\.rgb/, "later bounces reuse accumulated radiance");
  assert.doesNotMatch(extend, /prevIndirectTex/);
  assert.ok(!/if \(bounce == 0u\) \{\s*let lum/.test(extend), "surface-hit radiance is not restricted to bounce 0");
  // Queue buffers use the widened 20-float (80 byte) path-state stride.
  const queueBufs = mock.createdBuffers.filter((b) => b.label.includes("paths-"));
  assert.ok(queueBufs.length >= 2);
  assert.equal(queueBufs[0].size, 16 + 4 * 4 * 20 * 4, "count header plus 20 floats per path");
});

test("F6 rendergraph prebuilt resize rebuilds transient slot dimensions", () => {
  const ctx = loadContext();
  const rg = ctx.__gosx_scene3d_rendergraph_wgpu_api;
  const mock = createMockWebGPUDevice();
  const plan = rg.compile({
    targets: [
      { name: "scaled", format: "rgba16float", scale: 1, usage: ["storage-binding", "texture-binding"] },
      { name: "fixed", format: "rgba16float", width: 32, height: 32, scale: 0, usage: ["storage-binding", "texture-binding"] },
    ],
    passes: [
      { name: "p-scaled", kind: "compute", edges: [{ target: "scaled", access: "write" }] },
      { name: "p-fixed", kind: "compute", edges: [{ target: "fixed", access: "write" }] },
    ],
    outputs: ["scaled", "fixed"],
  }, 32, 32);
  const prebuilt = JSON.parse(JSON.stringify(plan));
  delete prebuilt.rawSpec;
  const loaded = rg.compile(prebuilt, 32, 32);
  const exec = rg.createExecutor(mock.device, loaded);
  const before = mock.createdTextures.length;
  exec.resize(64, 64);
  const afterResize = mock.createdTextures.slice(before);
  const sizes = afterResize.map((t) => `${t.width}x${t.height}`).sort();
  assert.ok(sizes.includes("64x64"), `scale-1 transient resized to 64x64, got ${sizes.join(",")}`);
  assert.ok(sizes.includes("32x32"), `fixed transient stays 32x32, got ${sizes.join(",")}`);
  exec.dispose();
});

test("F16 rendergraph accepts Object.prototype names and rejects real duplicates", () => {
  const ctx = loadContext();
  const rg = ctx.__gosx_scene3d_rendergraph_wgpu_api;
  const plan = rg.compile({
    targets: [{ name: "toString", format: "rgba16float", scale: 1, usage: ["storage-binding", "texture-binding"] }],
    passes: [{ name: "constructor", kind: "compute", edges: [{ target: "toString", access: "write" }] }],
    outputs: ["toString"],
  }, 32, 32);
  const mock = createMockWebGPUDevice();
  const exec = rg.createExecutor(mock.device, plan);
  const encoder = mock.device.createCommandEncoder({ label: "test-rg" });
  const report = exec.execute(encoder, { handlers: {} });
  assert.deepEqual(Array.from(report.executedPasses), ["constructor"]);
  exec.dispose();
  assert.throws(() => rg.compile({
    targets: [{ name: "toString", format: "rgba16float", scale: 1, usage: ["storage-binding", "texture-binding"] }],
    passes: [
      { name: "constructor", kind: "compute", edges: [{ target: "toString", access: "write" }] },
      { name: "constructor", kind: "compute", edges: [{ target: "toString", access: "write" }] },
    ],
    outputs: ["toString"],
  }, 32, 32), /duplicate pass constructor/);
});

test("F7 vertex packing preserves zero normal/tangent components", () => {
  const ctx = loadContext();
  const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const packed = gs.packGPUVertexPool([0, 0, 0], [1, 0, 0], [0, 0], [0, 1, 0, 1]);
  const dv = new DataView(packed.buffer, packed.byteOffset);
  // Octahedral [1,0,0] -> ix=32767, iy=0 (before fix this was 0x40004000).
  assert.equal(dv.getUint32(12, true), 0x00007fff, "normal [1,0,0] stays axis-aligned");
  // snorm8 tangent [0,1,0,1] -> bytes 00 7f 00 7f (before fix 0x7f007f7f).
  assert.equal(dv.getUint32(20, true), 0x7f007f00, "tangent [0,1,0,1] keeps zero x/z");
});

test("F15 floatToHalfBits carries mantissa overflow into exponent", () => {
  const ctx = loadContext();
  const gs = ctx.__gosx_scene3d_gpu_scene_wgpu_api;
  const uvBits = (u: number, v: number) => {
    const packed = gs.packGPUVertexPool([0, 0, 0], [0, 1, 0], [u, v], [1, 0, 0, 1]);
    return new DataView(packed.buffer, packed.byteOffset).getUint32(16, true);
  };
  assert.equal(uvBits(1.9999, 0) & 0xffff, 0x4000, "1.9999 rounds to half 2.0");
  assert.equal(uvBits(-1.9999, 0) & 0xffff, 0xc000, "-1.9999 rounds to half -2.0");
  assert.equal(uvBits(1.999, 0) & 0xffff, 0x3fff, "1.999 stays below the 2.0 rounding boundary");
});

test("F8 visbuffer sun extraction preserves zero direction/color components", () => {
  const ctx = loadContext();
  const extractSun = vm.runInContext("visBufferExtractSun", ctx);
  const fromArray = extractSun({ lights: [{ kind: "directional", direction: [1, 0, 0], color: [1, 0, 0], intensity: 1 }] });
  assert.deepEqual(Array.from(fromArray.sunDir, (v: number) => v + 0), [-1, 0, 0]);
  assert.deepEqual(Array.from(fromArray.sunColor), [1, 0, 0]);
  const fromScalars = extractSun({ lights: [{ kind: "directional", directionX: 1, directionY: 0, directionZ: 0, color: [1, 0, 0], intensity: 1 }] });
  assert.deepEqual(Array.from(fromScalars.sunDir, (v: number) => v + 0), [-1, 0, 0]);
  assert.deepEqual(Array.from(fromScalars.sunColor), [1, 0, 0]);
});

function bvhScene(normals: number[], meshId = "mesh-a"): BvhSceneInput {
  return {
    meshes: [{
      id: meshId,
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      normals,
      indices: [0, 1, 2],
      materialIndex: 0,
    }],
    instances: [{ id: "inst-a", meshId, materialIndex: 0, modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
    materials: [{ baseColor: [0.8, 0.8, 0.8], roughness: 0.6 }],
  };
}

test("F9 BVH sync rebuilds when only shading normals change", () => {
  const ctx = loadContext();
  const bvh = ctx.__gosx_scene3d_bvh_wgpu_api;
  const mock = createMockWebGPUDevice();
  const syncer = bvh.createSceneSync(mock.device, { labelPrefix: "test-f9-" });
  const r0 = syncer.sync(bvhScene([0, 1, 0, 0, 1, 0, 0, 1, 0]));
  assert.equal(r0.updated, true);
  const shading0 = Array.from(r0.handle.getPack().shading);
  const r1 = syncer.sync(bvhScene([1, 0, 0, 1, 0, 0, 1, 0, 0]));
  assert.equal(r1.blasRebuilt, 1, "normal-only change rebuilds BLAS");
  const shading1 = Array.from(r1.handle.getPack().shading);
  assert.notDeepEqual(shading1, shading0, "uploaded shading bytes change with normals");
  const r2 = syncer.sync(bvhScene([1, 0, 0, 1, 0, 0, 1, 0, 0]));
  assert.equal(r2.blasRebuilt, 0, "identical third sync is skipped");
  syncer.dispose();
});

test("F14 BVH cache evicts removed meshes", () => {
  const ctx = loadContext();
  const bvh = ctx.__gosx_scene3d_bvh_wgpu_api;
  const mock = createMockWebGPUDevice();
  const syncer = bvh.createSceneSync(mock.device, { labelPrefix: "test-f14-" });
  let last: BvhSyncResult | null = null;
  for (let i = 0; i < 5; i++) {
    last = syncer.sync(bvhScene([0, 1, 0, 0, 1, 0, 0, 1, 0], `mesh-${i}`));
    assert.equal(last.blasCount, 1, `blasCount stays 1 after replacement ${i}`);
    assert.equal(syncer.stats().blasCount, 1);
  }
  assert.ok(last);
  syncer.dispose();
});

test("F10 hair renderHair re-uploads when a strand tip moves", () => {
  const ctx = loadContext();
  const hair = ctx.__gosx_scene3d_hair_sss_wgpu_api;
  const mock = createMockWebGPUDevice();
  const controller = hair.createHairSSSController(() => ({ device: mock.device }));
  const colorTex = mock.device.createTexture({ label: "hair-color", size: [16, 16, 1], format: "rgba16float", usage: 0x1c });
  const depthTex = mock.device.createTexture({ label: "hair-depth", size: [16, 16, 1], format: "depth32float", usage: 0x4 });
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const render = (tip: number[]) => controller.renderHair(mock.device.createCommandEncoder({ label: "hair" }), {
    viewProj: identity,
    eyePos: [0, 1.5, 4],
    strands: [{ points: [[0, 0, 0], tip] }],
    colorView: colorTex.createView(),
    depthView: depthTex.createView(),
  });
  assert.equal(render([0, 1, 0]), true);
  const posWritesAfter1 = mock.writes.filter((w) => w.buffer.label?.includes("hair-pos"));
  assert.ok(posWritesAfter1.length >= 1);
  assert.equal(render([1, 1, 0]), true);
  const posWrites = mock.writes.filter((w) => w.buffer.label?.includes("hair-pos"));
  assert.ok(posWrites.length > posWritesAfter1.length, "moved tip triggers a new position upload");
  const lastPos = new Float32Array(posWrites[posWrites.length - 1].data.buffer, posWrites[posWrites.length - 1].data.byteOffset || 0, posWrites[posWrites.length - 1].data.length);
  assert.ok(Array.from(lastPos).includes(1), "new upload contains moved tip x=1");
  const countBefore = posWrites.length;
  assert.equal(render([1, 1, 0]), true);
  assert.equal(mock.writes.filter((w) => w.buffer.label?.includes("hair-pos")).length, countBefore, "identical frame reuses buffers");
  controller.dispose();
});

test("F11 GTAO/SSR vertical neighbors pair each depth with its own pixel row", () => {
  const ctx = loadContext();
  const gtaoFrag = vm.runInContext("WGSL_POST_GTAO_FRAGMENT", ctx);
  assert.match(gtaoFrag, /let pt = gtaoViewPos\(uv - vec2f\(0\.0, t\.y\), gtaoDepthAt\(px \+ vec2i\(0, -1\)/, "GTAO top neighbor uses uv.y - texelY");
  assert.match(gtaoFrag, /let pb = gtaoViewPos\(uv \+ vec2f\(0\.0, t\.y\), gtaoDepthAt\(px \+ vec2i\(0, 1\)/, "GTAO bottom neighbor uses uv.y + texelY");
  const ssrTrace = vm.runInContext("WGSL_SSR_TRACE_FRAGMENT", ctx);
  assert.match(ssrTrace, /let pb = ssrViewPos\(uv \+ vec2f\(0\.0, t\.y\), textureLoad\(depthTex, clamp\(px \+ vec2i\(0, 1\)/, "SSR bottom neighbor uses uv.y + texelY");
  assert.match(ssrTrace, /let pt = ssrViewPos\(uv - vec2f\(0\.0, t\.y\), textureLoad\(depthTex, clamp\(px \+ vec2i\(0, -1\)/, "SSR top neighbor uses uv.y - texelY");
});

test("F12 HiZ mip kernels reduce the full source footprint for odd dimensions", () => {
  const ctx = loadContext();
  const gi = ctx.__gosx_scene3d_gi_wgpu_api;
  const ssrMip = vm.runInContext("WGSL_SSR_HIZ_MIP_COMPUTE", ctx);
  for (const [name, code] of [["gi", gi.WGSL_GI_HIZ_MIP], ["ssr", ssrMip]]) {
    assert.match(code, /srcDims/, `${name} mip kernel derives footprint from source dims`);
    assert.match(code, /dstDims/, `${name} mip kernel derives footprint from destination dims`);
    // A loop (not a fixed 2x2 block) must cover the footprint, e.g. 3x2 -> 1x1.
    assert.match(code, /for \(var s[xy]/, `${name} mip kernel loops over covered source texels`);
    assert.ok(!/let d11 = textureLoad/.test(code), `${name} mip kernel is not a fixed 2x2 reduction`);
  }
});
