import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");
const scene3dDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "runtime", "scene3d");

const PT_UNIFORM_STRIDE = 512;
const PT_DYN_FULL_RESET = 1;
const PT_DYN_ATTENUATE = 2;
const PT_DYN_PER_INSTANCE = 4;

interface MockWrite {
  buffer: MockBuffer;
  offset: number;
  bytes: Uint8Array;
}

interface MockBuffer {
  _id: number;
  label: string;
  size: number;
  usage: number;
  destroyed: boolean;
  destroy(): void;
}

interface MockPass {
  label: string;
  pipeline: unknown;
  bindGroups: unknown[];
  dispatches: number[][];
  indirectDispatches: Array<{ buf: unknown; off: number }>;
  ended: boolean;
}

interface MockDevice {
  limits: Record<string, number>;
  queue: {
    writeBuffer(buffer: MockBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset?: number, size?: number): void;
    submit(commands: unknown[]): void;
  };
  createBuffer(desc: { label?: string; size: number; usage: number }): MockBuffer;
  createTexture(desc: { label?: string; size: number[] | { width: number; height: number; depthOrArrayLayers?: number }; format: string; usage: number }): unknown;
  createSampler(desc?: { label?: string }): unknown;
  createShaderModule(desc: { label?: string; code?: string }): unknown;
  createBindGroupLayout(desc: { label?: string; entries?: unknown[] }): unknown;
  createPipelineLayout(desc: { label?: string; bindGroupLayouts?: unknown[] }): unknown;
  createBindGroup(desc: { label?: string; layout: unknown; entries?: unknown[] }): unknown;
  createComputePipeline(desc: { label?: string; layout?: { bindGroupLayouts?: unknown[] }; compute?: unknown }): unknown;
  createCommandEncoder(desc?: { label?: string }): { label: string; beginComputePass(passDesc?: { label?: string }): unknown; finish(): unknown };
}

function createMockWebGPUDevice() {
  const createdBuffers: MockBuffer[] = [];
  const recordedPasses: MockPass[] = [];
  const writes: MockWrite[] = [];
  let idSeq = 1;

  const device: MockDevice = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxComputeInvocationsPerWorkgroup: 256,
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size) {
        const view = data instanceof ArrayBuffer
          ? new Uint8Array(data, dataOffset, size ?? (data.byteLength - dataOffset))
          : new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? (data.byteLength - dataOffset));
        writes.push({ buffer, offset, bytes: view.slice() });
      },
      submit() {},
    },
    createBuffer(desc) {
      const buf: MockBuffer = {
        _id: idSeq++,
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      const sizeArr = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height, desc.size.depthOrArrayLayers ?? 1];
      const tex = {
        _id: idSeq++,
        label: desc.label ?? "",
        width: sizeArr[0] ?? 1,
        height: sizeArr[1] ?? 1,
        depthOrArrayLayers: sizeArr[2] ?? 1,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView(viewDesc?: unknown) {
          return { _texId: tex._id, label: tex.label, viewDesc: viewDesc ?? null };
        },
        destroy() { this.destroyed = true; },
      };
      return tex;
    },
    createSampler(desc) {
      return { _id: idSeq++, label: desc?.label ?? "" };
    },
    createShaderModule(desc) {
      return { _id: idSeq++, label: desc.label ?? "", code: desc.code ?? "" };
    },
    createBindGroupLayout(desc) {
      return { _id: idSeq++, label: desc.label ?? "", entries: desc.entries ?? [] };
    },
    createPipelineLayout(desc) {
      let buffers = 0;
      for (const group of (desc.bindGroupLayouts ?? []) as Array<{ entries: Array<{ buffer?: { type?: string } }> }>) {
        for (const e of group.entries) if (e.buffer?.type?.endsWith("storage")) buffers++;
      }
      assert.ok(buffers <= (device.limits.maxStorageBuffersPerShaderStage ?? 8), `${desc.label} exceeds storage buffer limit (${buffers})`);
      return { _id: idSeq++, label: desc.label ?? "", bindGroupLayouts: desc.bindGroupLayouts ?? [] };
    },
    createBindGroup(desc) {
      return { _id: idSeq++, label: desc.label ?? "", layout: desc.layout, entries: desc.entries ?? [] };
    },
    createComputePipeline(desc) {
      const pipe = {
        _id: idSeq++,
        label: desc.label ?? "",
        compute: desc.compute,
        getBindGroupLayout(groupIdx: number) {
          if (desc.layout?.bindGroupLayouts) return desc.layout.bindGroupLayouts[groupIdx];
          return { _pipeId: pipe._id, groupIdx };
        },
      };
      return pipe;
    },
    createCommandEncoder(desc) {
      return {
        label: desc?.label ?? "",
        beginComputePass(passDesc) {
          const rec: MockPass = {
            label: passDesc?.label ?? "",
            pipeline: null,
            bindGroups: [],
            dispatches: [],
            indirectDispatches: [],
            ended: false,
          };
          recordedPasses.push(rec);
          return {
            setPipeline(p: unknown) { rec.pipeline = p; },
            setBindGroup(idx: number, bg: unknown) { rec.bindGroups[idx] = bg; },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: unknown, off: number) { rec.indirectDispatches.push({ buf, off }); },
            end() { rec.ended = true; },
          };
        },
        finish() { return { _encoder: true }; },
      };
    },
  });

  return { device, createdBuffers, recordedPasses, writes };
}

interface DynamicTestAPI {
  __gosx_scene3d_bvh_wgpu_api: {
    buildFromTriangles(tris: Array<{ v0: number[]; v1: number[]; v2: number[]; materialIndex?: number; objectIndex?: number }>, mats?: object[]): {
      triangles: Float32Array;
      digestHex: string;
      triCount: number;
      [key: string]: unknown;
    };
    upload(device: MockDevice, pack: unknown, opts?: { labelPrefix?: string }): BVHHandleLike;
    createSceneSync(device: MockDevice, opts?: { labelPrefix?: string }): BVHSceneSyncLike;
  };
  __gosx_scene3d_pathtracer_wgpu_api: {
    WGSL_PT_TYPES: string;
    WGSL_PT_RAYGEN_PRIMARY: string;
    WGSL_PT_RESTIR_DI_TEMPORAL: string;
    WGSL_PT_WAVEFRONT_EXTEND: string;
    WGSL_PT_RESTIR_GI_TEMPORAL: string;
    WGSL_PT_RESTIR_GI_SPATIAL: string;
    WGSL_PT_SVGF_TEMPORAL: string;
    createController(device: MockDevice, opts?: Record<string, unknown>): PathTracerControllerLike;
    renderPathTracerFrame(ctx: Record<string, unknown>): Record<string, unknown>;
    disposePathTracerResources(owner?: unknown): void;
  };
}

interface DirtyEpochs {
  topologyEpoch: number;
  instanceEpoch: number;
  dirtyEpoch: number;
  dirtyInstanceMask: number;
  fullReset: boolean;
}

interface BVHHandleLike {
  update(pack: unknown, meta?: Record<string, unknown>): void;
  getPack(): { triangles: Float32Array; digestHex: string; triCount: number };
  refitDirty(ids: readonly number[] | Uint32Array): number;
  getTopologyEpoch(): number;
  getInstanceEpoch(): number;
  getDirtyEpoch(): number;
  getDirtyEpochs(): DirtyEpochs;
  stats(): { topologyEpoch: number; instanceEpoch: number; dirtyEpoch: number; [key: string]: unknown };
  dispose(): void;
  isDisposed(): boolean;
}

interface BVHSceneSyncLike {
  sync(scene: Record<string, unknown>): {
    updated: boolean;
    dirty: boolean;
    dirtyInstances: number;
    dirtyInstanceMask: number;
    topologyEpoch: number;
    instanceEpoch: number;
    dirtyEpoch: number;
    fullReset: boolean;
    blasRebuilt: number;
    handle: BVHHandleLike;
  };
  getTopologyEpoch(): number;
  getInstanceEpoch(): number;
  getDirtyEpoch(): number;
  getDirtyEpochs(): DirtyEpochs;
  stats(): { topologyEpoch: number; instanceEpoch: number; dirtyEpoch: number; [key: string]: unknown };
  dispose(): void;
}

interface PathTracerStatsLike {
  sampleCount: number;
  resets: number;
  resetReason: string;
  bvhTopologyEpoch: number;
  bvhInstanceEpoch: number;
  bvhDirtyEpoch: number;
  bvhDirtyInstanceMask: number;
  historyAttenuation: number;
  historyInvalidations: number;
  converged: boolean;
}

interface PathTracerControllerLike {
  setBVH(bvh: BVHHandleLike): void;
  render(encoder: unknown, frame?: Record<string, unknown>): boolean;
  getStats(): PathTracerStatsLike;
  dispose(): void;
}

function loadDynamicContext(): DynamicTestAPI {
  const sandbox: Record<string, unknown> = {
    console, Math, JSON, Number, Object, Array, String, Boolean, BigInt,
    Float32Array, Float64Array, Uint32Array, Uint8Array, Int32Array, ArrayBuffer, DataView,
    Promise, Error, RangeError, TypeError, Map, Set, TextDecoder, AbortController,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, VERTEX: 8, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x1, TEXTURE_BINDING: 0x4, COPY_DST: 0x2, STORAGE_BINDING: 0x8 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const file of ["bvh-refit.ts", "gpu-bvh-wgpu.ts", "pathtracer-wgpu.ts"]) {
    const src = fs.readFileSync(path.join(scene3dDir, file), "utf8");
    const js = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    vm.runInContext(js, ctx, { filename: file });
  }
  return sandbox as unknown as DynamicTestAPI;
}

function makeTriangles(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    v0: [i * 2, 0, -2],
    v1: [i * 2 + 1, 0, -2],
    v2: [i * 2, 1, -2],
    materialIndex: 0,
    objectIndex: i,
  }));
}

function makeMesh(id: string, xOffset = 0) {
  return {
    id,
    geometryHash: `hash-${id}`,
    positions: new Float32Array([xOffset, 0, 0, xOffset + 1, 0, 0, xOffset, 1, 0]),
    indices: new Uint32Array([0, 1, 2]),
  };
}

function translateMat4(tx: number, ty = 0, tz = 0): Float32Array {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1,
  ]);
}

function readDynamicUniform(writes: MockWrite[], slot = 0) {
  const paramWrites = writes.filter((w) => w.buffer.label.endsWith("params-full"));
  const last = paramWrites[paramWrites.length - 1];
  assert.ok(last, "expected params-full uniform write");
  const base = slot * PT_UNIFORM_STRIDE;
  const view = new DataView(last.bytes.buffer, last.bytes.byteOffset + base, PT_UNIFORM_STRIDE);
  return {
    cameraPosW: view.getFloat32(51 * 4, true),
    retention: view.getFloat32(84 * 4, true),
    dirtyMask: view.getUint32(85 * 4, true),
    dynFlags: view.getUint32(86 * 4, true),
    epoch: view.getFloat32(87 * 4, true),
  };
}

test("GPUBVHResourceHandle exposes monotonic topology/instance dirty epochs and bitmask", () => {
  const api = loadDynamicContext().__gosx_scene3d_bvh_wgpu_api;
  const mock = createMockWebGPUDevice();
  const handle = api.upload(mock.device, api.buildFromTriangles(makeTriangles(8)));

  assert.equal(handle.getTopologyEpoch(), 1);
  assert.equal(handle.getInstanceEpoch(), 0);
  assert.equal(handle.getDirtyEpoch(), 1);
  assert.deepEqual({ ...handle.getDirtyEpochs() }, {
    topologyEpoch: 1,
    instanceEpoch: 0,
    dirtyEpoch: 1,
    dirtyInstanceMask: 0,
    fullReset: false,
  });

  // Empty refit is a no-op
  assert.equal(handle.refitDirty([]), 0);
  assert.equal(handle.getInstanceEpoch(), 0);
  assert.equal(handle.getDirtyEpoch(), 1);

  // Refitting triangles for objectIndex 2 and 5 bumps instance/dirty epoch only
  const pack = handle.getPack();
  pack.triangles[2 * 12] = (pack.triangles[2 * 12] ?? 0) + 1.0;
  pack.triangles[5 * 12] = (pack.triangles[5 * 12] ?? 0) - 2.0;
  assert.ok(handle.refitDirty([2, 5]) > 0);
  assert.equal(handle.getTopologyEpoch(), 1);
  assert.equal(handle.getInstanceEpoch(), 1);
  assert.equal(handle.getDirtyEpoch(), 2);
  assert.equal(handle.getDirtyEpochs().dirtyInstanceMask, ((1 << 2) | (1 << 5)) >>> 0);
  assert.equal(handle.getDirtyEpochs().fullReset, false);

  // Full update bumps topology/dirty epoch with fullReset=true and full mask
  handle.update(api.buildFromTriangles(makeTriangles(10)));
  assert.equal(handle.getTopologyEpoch(), 2);
  assert.equal(handle.getInstanceEpoch(), 1);
  assert.equal(handle.getDirtyEpoch(), 3);
  assert.equal(handle.getDirtyEpochs().dirtyInstanceMask, 0xffffffff);
  assert.equal(handle.getDirtyEpochs().fullReset, true);
  assert.equal(handle.stats().topologyEpoch, 2);
  assert.equal(handle.stats().instanceEpoch, 1);
  assert.equal(handle.stats().dirtyEpoch, 3);

  // Disposed handle never advances epochs
  handle.dispose();
  handle.update(api.buildFromTriangles(makeTriangles(4)));
  assert.equal(handle.refitDirty([0]), 0);
  assert.equal(handle.getTopologyEpoch(), 2);
  assert.equal(handle.getInstanceEpoch(), 1);
  assert.equal(handle.getDirtyEpoch(), 3);
});

test("GPUBVHSceneSync distinguishes static, instance-only, material, and topology epoch changes", () => {
  const api = loadDynamicContext().__gosx_scene3d_bvh_wgpu_api;
  const mock = createMockWebGPUDevice();
  const sync = api.createSceneSync(mock.device);

  const meshA = makeMesh("a");
  const meshB = makeMesh("b", 4);
  const scene1 = {
    meshes: [meshA, meshB],
    instances: [
      { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
      { id: "ib", meshId: "b", objectIndex: 4, modelMatrix: translateMat4(3) },
    ],
    materials: [{ baseColor: [0.8, 0.8, 0.8] }],
  };

  // First sync: topology bump
  const r1 = sync.sync(scene1);
  assert.equal(r1.dirty, true);
  assert.equal(r1.fullReset, true);
  assert.equal(r1.topologyEpoch, 2);
  assert.equal(r1.dirtyEpoch, 2);
  assert.equal(r1.dirtyInstanceMask, 0xffffffff);

  // Identical sync: no epoch advance
  const r2 = sync.sync(scene1);
  assert.equal(r2.dirty, false);
  assert.equal(r2.updated, false);
  assert.equal(r2.topologyEpoch, r1.topologyEpoch);
  assert.equal(r2.instanceEpoch, r1.instanceEpoch);
  assert.equal(r2.dirtyEpoch, r1.dirtyEpoch);
  assert.equal(r2.dirtyInstanceMask, 0);

  // Move single instance (objectIndex 4): instanceEpoch only, targeted mask
  const r3 = sync.sync({
    ...scene1,
    instances: [
      { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
      { id: "ib", meshId: "b", objectIndex: 4, modelMatrix: translateMat4(9) },
    ],
  });
  assert.equal(r3.dirty, true);
  assert.equal(r3.fullReset, false);
  assert.equal(r3.topologyEpoch, r2.topologyEpoch);
  assert.equal(r3.instanceEpoch, r2.instanceEpoch + 1);
  assert.equal(r3.dirtyEpoch, r2.dirtyEpoch + 1);
  assert.equal(r3.dirtyInstanceMask, (1 << 4) >>> 0);

  // Global material change: full reset
  const r4 = sync.sync({
    ...scene1,
    instances: [
      { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
      { id: "ib", meshId: "b", objectIndex: 4, modelMatrix: translateMat4(9) },
    ],
    materials: [{ baseColor: [0.2, 0.9, 0.3] }],
  });
  assert.equal(r4.dirty, true);
  assert.equal(r4.fullReset, true);
  assert.equal(r4.instanceEpoch, r3.instanceEpoch + 1);
  assert.equal(r4.dirtyEpoch, r3.dirtyEpoch + 1);
  assert.equal(r4.dirtyInstanceMask, 0xffffffff);

  // Add an instance (membership change): topology bump
  const r5 = sync.sync({
    ...scene1,
    instances: [
      { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
      { id: "ib", meshId: "b", objectIndex: 4, modelMatrix: translateMat4(9) },
      { id: "ic", meshId: "a", objectIndex: 7, modelMatrix: translateMat4(12) },
    ],
    materials: [{ baseColor: [0.2, 0.9, 0.3] }],
  });
  assert.equal(r5.dirty, true);
  assert.equal(r5.fullReset, true);
  assert.equal(r5.topologyEpoch, r4.topologyEpoch + 1);
  assert.equal(r5.dirtyEpoch, r4.dirtyEpoch + 1);
  assert.equal(r5.dirtyInstanceMask, 0xffffffff);

  // forceRebuild bumps topologyEpoch monotonically
  const r6 = sync.sync({
    ...scene1,
    instances: [
      { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
      { id: "ib", meshId: "b", objectIndex: 4, modelMatrix: translateMat4(9) },
      { id: "ic", meshId: "a", objectIndex: 7, modelMatrix: translateMat4(12) },
    ],
    materials: [{ baseColor: [0.2, 0.9, 0.3] }],
    forceRebuild: true,
  });
  assert.equal(r6.topologyEpoch, r5.topologyEpoch + 1);
  assert.equal(r6.dirtyEpoch, r5.dirtyEpoch + 1);
  assert.equal(sync.getDirtyEpoch(), r6.dirtyEpoch);
  assert.equal(sync.stats().dirtyEpoch, r6.dirtyEpoch);

  sync.dispose();
});

test("PathTracer preserves static accumulation, attenuates on instance refit, and skips lazy digestHex", () => {
  const win = loadDynamicContext();
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  const ptApi = win.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = createMockWebGPUDevice();

  const bvh = bvhApi.upload(mock.device, bvhApi.buildFromTriangles(makeTriangles(8)));
  const pt = ptApi.createController(mock.device, {
    bvh,
    config: {
      enabled: true,
      width: 64,
      height: 64,
      maxBounces: 3,
      svgfIterations: 3,
      samplesPerPixel: 2,
      maxFrames: 64,
      progressive: true,
      dynamicHistoryRetention: 0.25,
    },
  });

  // Static frames accumulate cleanly with zero dynamic flags
  assert.equal(pt.render(mock.device.createCommandEncoder()), true);
  assert.equal(pt.render(mock.device.createCommandEncoder()), true);
  assert.equal(pt.getStats().sampleCount, 4);
  assert.equal(pt.getStats().resets, 0);
  assert.equal(pt.getStats().historyInvalidations, 0);
  assert.equal(pt.getStats().historyAttenuation, 1.0);
  const staticUni = readDynamicUniform(mock.writes, 0);
  assert.equal(staticUni.retention, 1.0);
  assert.equal(staticUni.dirtyMask, 0);
  assert.equal(staticUni.dynFlags, 0);

  // Refit instance objectIndex 5 and verify digestHex getter is never forced
  const pack = bvh.getPack();
  pack.triangles[5 * 12] = (pack.triangles[5 * 12] ?? 0) + 3.0;
  assert.ok(bvh.refitDirty([5]) > 0);
  const desc = Object.getOwnPropertyDescriptor(pack, "digestHex");
  let digestReads = 0;
  Object.defineProperty(pack, "digestHex", {
    configurable: true,
    enumerable: true,
    get() {
      digestReads++;
      return desc?.get ? desc.get.call(pack) : "";
    },
  });

  mock.writes.length = 0;
  assert.equal(pt.render(mock.device.createCommandEncoder()), true);
  assert.equal(digestReads, 0, "epoch-aware PathTracer must not materialize lazy digestHex after refitDirty");

  const statsAfterRefit = pt.getStats();
  // sampleCount was 4 -> attenuated to floor(4 * 0.25) = 1 -> +2 subsamples = 3
  assert.equal(statsAfterRefit.sampleCount, 3);
  assert.equal(statsAfterRefit.resets, 0);
  assert.equal(statsAfterRefit.resetReason, "bvh-attenuate");
  assert.equal(statsAfterRefit.historyAttenuation, 0.25);
  assert.equal(statsAfterRefit.historyInvalidations, 1);
  assert.equal(statsAfterRefit.bvhDirtyInstanceMask, (1 << 5) >>> 0);

  // First subsample carries attenuation + per-instance mask with valid history (cameraPos.w > 0)
  const attenUni0 = readDynamicUniform(mock.writes, 0);
  assert.ok(attenUni0.cameraPosW > 0, "attenuation must keep cameraPos.w positive so temporal passes blend");
  assert.equal(attenUni0.retention, 0.25);
  assert.equal(attenUni0.dirtyMask, (1 << 5) >>> 0);
  assert.equal(attenUni0.dynFlags, PT_DYN_ATTENUATE | PT_DYN_PER_INSTANCE);

  // Second subsample in same frame resets dynamicMeta so attenuation only applies once per frame
  const attenUni1 = readDynamicUniform(mock.writes, 1);
  assert.equal(attenUni1.retention, 1.0);
  assert.equal(attenUni1.dirtyMask, 0);
  assert.equal(attenUni1.dynFlags, 0);

  // Next static frame clears dynamicMeta and resumes accumulation
  mock.writes.length = 0;
  assert.equal(pt.render(mock.device.createCommandEncoder()), true);
  assert.equal(pt.getStats().sampleCount, 5);
  assert.equal(pt.getStats().historyAttenuation, 1.0);
  assert.equal(pt.getStats().bvhDirtyInstanceMask, 0);
  const resumeUni = readDynamicUniform(mock.writes, 0);
  assert.equal(resumeUni.retention, 1.0);
  assert.equal(resumeUni.dirtyMask, 0);
  assert.equal(resumeUni.dynFlags, 0);

  pt.dispose();
  bvh.dispose();
});

test("PathTracer performs full reset on topology epoch bump, zero retention, and BVH swap", () => {
  const win = loadDynamicContext();
  const bvhApi = win.__gosx_scene3d_bvh_wgpu_api;
  const ptApi = win.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = createMockWebGPUDevice();

  const bvh = bvhApi.upload(mock.device, bvhApi.buildFromTriangles(makeTriangles(6)));
  const pt = ptApi.createController(mock.device, {
    bvh,
    config: {
      enabled: true,
      width: 64,
      height: 64,
      maxBounces: 3,
      svgfIterations: 3,
      samplesPerPixel: 1,
      progressive: true,
      dynamicHistoryRetention: 0.25,
    },
  });

  // Verify default frame still executes exact 17 passes (no extra compute passes)
  pt.render(mock.device.createCommandEncoder());
  assert.equal(mock.recordedPasses.length, 17);
  pt.render(mock.device.createCommandEncoder());
  assert.equal(pt.getStats().sampleCount, 2);

  // 1. Topology bump via handle.update triggers full reset
  bvh.update(bvhApi.buildFromTriangles(makeTriangles(9)));
  mock.writes.length = 0;
  pt.render(mock.device.createCommandEncoder());
  const topoStats = pt.getStats();
  assert.equal(topoStats.sampleCount, 1);
  assert.equal(topoStats.resets, 1);
  assert.equal(topoStats.resetReason, "bvh-topology");
  assert.equal(topoStats.historyAttenuation, 0);
  assert.equal(topoStats.bvhDirtyInstanceMask, 0xffffffff);
  const topoUni = readDynamicUniform(mock.writes, 0);
  assert.ok(topoUni.cameraPosW < 0, "full reset must reject stale history via negative cameraPos.w");
  assert.equal(topoUni.retention, 0);
  assert.equal(topoUni.dirtyMask, 0xffffffff);
  assert.equal(topoUni.dynFlags, PT_DYN_FULL_RESET);

  // 2. Instance-only refit with per-frame dynamicHistoryRetention=0 triggers targeted full reset
  pt.render(mock.device.createCommandEncoder());
  assert.equal(pt.getStats().sampleCount, 2);
  const pack = bvh.getPack();
  pack.triangles[3 * 12] = (pack.triangles[3 * 12] ?? 0) + 5.0;
  bvh.refitDirty([3]);
  mock.writes.length = 0;
  pt.render(mock.device.createCommandEncoder(), { dynamicHistoryRetention: 0 });
  const instResetStats = pt.getStats();
  assert.equal(instResetStats.sampleCount, 1);
  assert.equal(instResetStats.resets, 2);
  assert.equal(instResetStats.resetReason, "bvh-instance");
  assert.equal(instResetStats.bvhDirtyInstanceMask, (1 << 3) >>> 0);
  const instUni = readDynamicUniform(mock.writes, 0);
  assert.ok(instUni.cameraPosW < 0);
  assert.equal(instUni.retention, 0);
  assert.equal(instUni.dirtyMask, (1 << 3) >>> 0);
  assert.equal(instUni.dynFlags, PT_DYN_FULL_RESET | PT_DYN_PER_INSTANCE);

  // 3. Swapping BVH handle via setBVH triggers full reset
  const otherBvh = bvhApi.upload(mock.device, bvhApi.buildFromTriangles(makeTriangles(4)));
  pt.render(mock.device.createCommandEncoder());
  assert.equal(pt.getStats().sampleCount, 2);
  pt.setBVH(otherBvh);
  mock.writes.length = 0;
  pt.render(mock.device.createCommandEncoder());
  assert.equal(pt.getStats().sampleCount, 1);
  assert.equal(pt.getStats().resetReason, "bvh");
  const swapUni = readDynamicUniform(mock.writes, 0);
  assert.equal(swapUni.dynFlags, PT_DYN_FULL_RESET);
  assert.equal(swapUni.dirtyMask, 0xffffffff);

  pt.dispose();
  bvh.dispose();
  otherBvh.dispose();
});

test("renderPathTracerFrame uses BVH epochs for instance attenuation vs topology reset", () => {
  const win = loadDynamicContext();
  const ptApi = win.__gosx_scene3d_pathtracer_wgpu_api;
  const mock = createMockWebGPUDevice();
  const owner = {};
  const meshA = makeMesh("a");
  const meshB = makeMesh("b", 4);

  const renderScene = (instances: Array<Record<string, unknown>>) => ptApi.renderPathTracerFrame({
    device: mock.device,
    owner,
    width: 64,
    height: 64,
    config: { enabled: true, progressive: true, maxFrames: 16, samplesPerPixel: 1, dynamicHistoryRetention: 0.5 },
    meshes: [meshA, meshB],
    instances,
  });

  const baseInstances = [
    { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
    { id: "ib", meshId: "b", objectIndex: 3, modelMatrix: translateMat4(2) },
  ];

  assert.equal(renderScene(baseInstances).sampleCount, 1);
  assert.equal(renderScene(baseInstances).sampleCount, 2);
  assert.equal(renderScene(baseInstances).sampleCount, 3);
  assert.equal(renderScene(baseInstances).sampleCount, 4);

  // Move single instance (objectIndex 3): attenuates instead of full hash reset
  const moved = renderScene([
    { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
    { id: "ib", meshId: "b", objectIndex: 3, modelMatrix: translateMat4(6) },
  ]);
  assert.equal(moved.resetTriggered, false);
  assert.equal(moved.resetReason, "bvh-attenuate");
  // floor(4 * 0.5) = 2 -> +1 = 3
  assert.equal(moved.sampleCount, 3);
  const movedStats = moved.stats as PathTracerStatsLike;
  assert.equal(movedStats.bvhDirtyInstanceMask, (1 << 3) >>> 0);

  // Add new instance: topology bump -> full reset
  const added = renderScene([
    { id: "ia", meshId: "a", objectIndex: 1, modelMatrix: translateMat4(0) },
    { id: "ib", meshId: "b", objectIndex: 3, modelMatrix: translateMat4(6) },
    { id: "ic", meshId: "a", objectIndex: 6, modelMatrix: translateMat4(10) },
  ]);
  assert.equal(added.resetTriggered, true);
  assert.equal(added.resetReason, "bvh-topology");
  assert.equal(added.sampleCount, 1);

  ptApi.disposePathTracerResources(owner);
});

test("no path tracer pass declares more storage buffers than the default WebGPU limit", () => {
  const ptApi = loadDynamicContext().__gosx_scene3d_pathtracer_wgpu_api;
  const passes = Object.entries(ptApi).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && entry[1].includes("@compute"));
  assert.ok(passes.length >= 12, `found only ${passes.length} passes`);
  for (const [name, code] of passes) {
    const declared = code.match(/var<storage\b/g)?.length ?? 0;
    assert.ok(declared <= 8, `${name} declares ${declared} storage buffers`);
  }
});

test("WGSL shaders wire dynamicMeta attenuation, full reset, and per-instance GI masking", () => {
  const ptApi = loadDynamicContext().__gosx_scene3d_pathtracer_wgpu_api;
  assert.match(ptApi.WGSL_PT_TYPES, /dynamicMeta:\s*vec4f/);
  assert.match(ptApi.WGSL_PT_RAYGEN_PRIMARY, /bitcast<f32>\(hit\.objectIndex\)/);
  assert.match(ptApi.WGSL_PT_WAVEFRONT_EXTEND, /curHitRes\.weightMeta\.w/);
  assert.match(ptApi.WGSL_PT_WAVEFRONT_EXTEND, /curSkyRes\.weightMeta\.w/);
  assert.match(ptApi.WGSL_PT_RESTIR_DI_TEMPORAL, /ptParams\.dynamicMeta/);
  assert.match(ptApi.WGSL_PT_RESTIR_DI_TEMPORAL, /dynRetention/);
  assert.match(ptApi.WGSL_PT_RESTIR_GI_TEMPORAL, /ptParams\.dynamicMeta/);
  assert.match(ptApi.WGSL_PT_RESTIR_GI_TEMPORAL, /cur\.weightMeta\.w/);
  assert.match(ptApi.WGSL_PT_RESTIR_GI_TEMPORAL, /objMaskDirty/);
  assert.match(ptApi.WGSL_PT_RESTIR_GI_SPATIAL, /inGI\[pxIdx\]\.weightMeta\.w/);
  assert.match(ptApi.WGSL_PT_SVGF_TEMPORAL, /ptParams\.dynamicMeta/);
  assert.match(ptApi.WGSL_PT_SVGF_TEMPORAL, /prevHist\.a \* select\(1\.0, dynRetention/);
});
