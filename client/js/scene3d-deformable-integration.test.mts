import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const MOUNT_TS = path.join(REPO_ROOT, "client/runtime/scene3d/mount.ts");
const MOUNT_BACKEND_TS = path.join(REPO_ROOT, "client/runtime/scene3d/mount-backend.ts");
const DEFORMABLE_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-wgpu.ts");
const HOST_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-host-wgpu.ts");
const { rendererBackendSources } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");

function resolveNagaBinary() {
  try {
    const p = execFileSync("which", ["naga"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return p || "";
  } catch {
    return "";
  }
}

const GPU_BUFFER_USAGE = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
};

const GPU_SHADER_STAGE = {
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
};

type Descriptor = {
  label?: string;
  code?: string;
  timestampWrites?: unknown;
  compute?: { entryPoint: string };
  vertex?: { entryPoint: string };
  fragment?: { entryPoint: string; targets: { format: string }[] };
  entries?: { binding: number; resource?: { buffer?: MockBuffer } }[];
  [key: string]: unknown;
};
type BufferDescriptor = Descriptor & { size: number; usage: number };
type MockObject = { id: number; desc: Descriptor };
type MockBuffer = MockObject & { label?: string; size: number; usage: number; destroyed: boolean };
type MockComputePipeline = MockObject & { entryPoint?: string };
type MockRenderPipeline = MockObject & { vertexEntry?: string; fragmentEntry?: string };
type BufferCopy = { src: MockBuffer; srcOff: number; dst: MockBuffer; dstOff: number; size: number };
type BufferWrite = { buf: MockBuffer; offset: number; byteLength: number; bytes: Uint8Array };
type GPUCommandBuffer = { encoderId: number };
type Dispatch = [number, number, number];

type ComputeRecord = { label?: string; dispatches: Dispatch[]; pipelines: MockComputePipeline[]; bindGroups: {i: number; bg: MockObject}[]; ended?: boolean };
type RenderRecord = { label?: string; desc: Descriptor; pipelines: MockRenderPipeline[]; bindGroups: {i: number; bg: MockObject; dyn?: number[]}[]; vertexBuffers: {slot: number; buf: MockBuffer; off?: number; size?: number}[]; indexBuffers: {buf: MockBuffer; fmt: string}[]; draws: ({type: "draw"; v: number; inst: number; fv: number; fi: number} | {type: "drawIndexed"; ic: number; inst: number})[]; ended?: boolean };

function makeMockWebGPUDevice() {
  const state = {
    shaderModules: [] as MockObject[],
    computePipelines: [] as MockComputePipeline[],
    renderPipelines: [] as MockRenderPipeline[],
    bindGroupLayouts: [] as MockObject[],
    pipelineLayouts: [] as MockObject[],
    buffers: [] as MockBuffer[],
    samplers: [] as MockObject[],
    bindGroups: [] as MockObject[],
    computePasses: [] as ComputeRecord[],
    renderPasses: [] as RenderRecord[],
    copies: [] as BufferCopy[],
    submits: [] as GPUCommandBuffer[][],
    writeBufferCalls: [] as BufferWrite[],
    destroyed: [] as MockBuffer[],
    mapAsyncCalls: 0,
  };
  let nextId = 1;

  const device = {
    features: new Set(),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxStorageBuffersPerShaderStage: 8,
    },
    queue: {
      writeBuffer(buf: MockBuffer, offset: number, data: ArrayBuffer | ArrayBufferView) {
        let bytes;
        if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data.slice(0));
        } else {
          bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        }
        state.writeBufferCalls.push({ buf, offset, byteLength: bytes.byteLength, bytes });
      },
      submit(cbs: GPUCommandBuffer[]) {
        state.submits.push(cbs);
      },
    },
    createShaderModule(desc: Descriptor) {
      const m = { id: nextId++, desc };
      state.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc: Descriptor) {
      const l = { id: nextId++, desc };
      state.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc: Descriptor) {
      const l = { id: nextId++, desc };
      state.pipelineLayouts.push(l);
      return l;
    },
    createComputePipeline(desc: Descriptor) {
      const p = {
        id: nextId++,
        desc,
        entryPoint: desc.compute?.entryPoint,
        getBindGroupLayout(idx: number) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.computePipelines.push(p);
      return p;
    },
    createRenderPipeline(desc: Descriptor) {
      const p = {
        id: nextId++,
        desc,
        vertexEntry: desc.vertex?.entryPoint,
        fragmentEntry: desc.fragment?.entryPoint,
        getBindGroupLayout(idx: number) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.renderPipelines.push(p);
      return p;
    },
    createBuffer(desc: BufferDescriptor) {
      const b = {
        id: nextId++,
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        desc,
        destroyed: false,
        mapAsync() {
          state.mapAsyncCalls++;
          throw new Error("zero CPU readback violated");
        },
        destroy() {
          this.destroyed = true;
          state.destroyed.push(this);
        },
      };
      state.buffers.push(b);
      return b;
    },
    createBindGroup(desc: Descriptor) {
      const bg = { id: nextId++, desc };
      state.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder(desc: Descriptor = {}) {
      const enc = {
        id: nextId++,
        desc,
        beginComputePass(passDesc: Descriptor = {}) {
          const rec: ComputeRecord = { label: passDesc?.label, dispatches: [], pipelines: [], bindGroups: [] };
          state.computePasses.push(rec);
          return {
            setPipeline(p: MockComputePipeline) { rec.pipelines.push(p); },
            setBindGroup(i: number, bg: MockObject) { rec.bindGroups.push({ i, bg }); },
            dispatchWorkgroups(x: number, y = 1, z = 1) { rec.dispatches.push([x, y || 1, z || 1]); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(passDesc: Descriptor = {}) {
          const rec: RenderRecord = {
            label: passDesc?.label,
            desc: passDesc,
            pipelines: [],
            bindGroups: [],
            vertexBuffers: [],
            indexBuffers: [],
            draws: [],
          };
          state.renderPasses.push(rec);
          return {
            setPipeline(p: MockRenderPipeline) { rec.pipelines.push(p); },
            setBindGroup(i: number, bg: MockObject, dyn?: number[]) { rec.bindGroups.push({ i, bg, dyn }); },
            setVertexBuffer(slot: number, buf: MockBuffer, off?: number, size?: number) { rec.vertexBuffers.push({ slot, buf, off, size }); },
            setIndexBuffer(buf: MockBuffer, fmt: string) { rec.indexBuffers.push({ buf, fmt }); },
            draw(v: number, inst = 1, fv = 0, fi = 0) { rec.draws.push({ type: "draw", v, inst, fv, fi }); },
            drawIndexed(ic: number, inst = 1) { rec.draws.push({ type: "drawIndexed", ic, inst }); },
            end() { rec.ended = true; },
          };
        },
        copyBufferToBuffer(src: MockBuffer, srcOff: number, dst: MockBuffer, dstOff: number, size: number) {
          state.copies.push({ src, srcOff, dst, dstOff, size });
        },
        finish() {
          return { encoderId: enc.id };
        },
      };
      return enc;
    },
  };
  return { device, state };
}

type ModelFetch = (url: string, opts?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

function loadDeformableHostSandbox({ fetchMock, consoleWarn, nowMock }: { fetchMock?: ModelFetch; consoleWarn?: (...args: unknown[]) => void; nowMock?: () => number } = {}) {
  const defCode = ts.transpileModule(fs.readFileSync(DEFORMABLE_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const hostCode = ts.transpileModule(fs.readFileSync(HOST_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const sandbox: Record<string, unknown> = {
    window: {},
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    Promise,
    AbortController,
    Error,
    Float32Array,
    Uint32Array,
    Int32Array,
    Uint16Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    JSON,
    console: {
      warn: consoleWarn || (() => {}),
      error: () => {},
      log: () => {},
    },
    fetch: fetchMock,
    performance: { now: nowMock || (() => 0) },
    GPUBufferUsage: GPU_BUFFER_USAGE,
    GPUShaderStage: GPU_SHADER_STAGE,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(defCode, ctx, { filename: DEFORMABLE_TS });
  vm.runInContext(hostCode, ctx, { filename: HOST_TS });
  return ctx;
}

type MockDevice = ReturnType<typeof makeMockWebGPUDevice>["device"];
type RendererState = ReturnType<typeof makeRendererState>["s"];
type PipelineState = { ready: boolean; pipelineValidation: boolean; pipeline: MockObject };

function makeRendererState(device: MockDevice) {
  const shadowBGL = device.createBindGroupLayout({ label: "shadow-bgl", entries: [{ binding: 0 }] });
  const shadowSlot0 = {
    size: 1024,
    layerViews: [{ id: "shadow-2d-layer0" }],
    cascades: [{ lightMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) }],
  };
  const mountNode: any = {
    attrs: new Map<string, string>(),
    attrWrites: 0,
    setAttribute(k: string, v: string) { this.attrWrites++; this.attrs.set(k, v); },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    removeAttribute(k: string) { this.attrs.delete(k); },
  };
  return {
    mountNode,
    s: {
      device,
      canvas: { parentNode: mountNode },
      drawState: {
        deformableSkipIds: null as Set<string> | null,
        shadowSlots: [shadowSlot0, null],
        pipeState: { shadowBindGroupLayout: shadowBGL },
      },
      gpuRes: { dummyShadowView: { id: "dummy-shadow" }, comparisonSampler: { id: "cmp-sampler" } },
      timingState: {},
      telemetryState: { executedPasses: [], frameStats: { meshDrawCalls: 0 } },
      uniformState: {
        scratchSelenaViewProjection: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
    },
    shadowSlot0,
  };
}

function createHost(ctx: { __gosx_scene3d_deformable_api: { createDeformableHost(options: object): any } }, s: RendererState, recordedPasses: string[] = []) {
  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    createValidatedPipeline(device: MockDevice, kind: string, desc: Descriptor) {
      return kind === "render" ? device.createRenderPipeline(desc) : device.createComputePipeline(desc);
    },
    requirePipeline(p: MockObject) {
      return p;
    },
    shadowInfo() {
      return {
        slot0: s.drawState.shadowSlots[0],
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
        cmpSampler: s.gpuRes.comparisonSampler,
        dummyView: s.gpuRes.dummyShadowView,
      };
    },
    onTelemetry(name: string, meshDrawDelta: number) {
      recordedPasses.push(name);
      if (meshDrawDelta && s.telemetryState && s.telemetryState.frameStats) {
        s.telemetryState.frameStats.meshDrawCalls = (s.telemetryState.frameStats.meshDrawCalls || 0) + meshDrawDelta;
      }
    },
    destroyGPUResource(r: { destroy?(): void } | null) {
      if (r && typeof r.destroy === "function") r.destroy();
    },
    number(v: unknown, d: number) {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    },
  });
  Object.assign(s.drawState, { deformableHost: host });
  return host;
}

test("mount, backend selector, and WebGPU renderer source-set wire lazy deformable hooks", () => {
  const mountSrc = fs.readFileSync(MOUNT_TS, "utf8");
  const backendSrc = fs.readFileSync(MOUNT_BACKEND_TS, "utf8");
  const webgpuSources = rendererBackendSources("webgpu");
  const combinedWebgpuSrc = webgpuSources.map((rel: string) => fs.readFileSync(path.join(__dirname, rel), "utf8")).join("\n");

  assert.match(mountSrc, /"deformable",\s*"gosxScene3dDeformableUrl"/);
  assert.match(mountSrc, /reason:\s*"deformable"/);
  assert.match(mountSrc, /latestBundle\.deformables\s*=/);
  assert.match(mountSrc, /effectiveBundle\.deformables\s*=/);
  assert.match(mountSrc, /setDeformableTimeScale\(/);
  assert.match(mountSrc, /setDeformableWind\(/);
  assert.match(backendSrc, /function scenePrefersWebGPU\([\s\S]*?deformables/);

  assert.match(combinedWebgpuSrc, /deformableHost\?\.getDrawRecord\?\.\(obj\.id\)/);
  assert.match(combinedWebgpuSrc, /defRec\.bind\(/);
  assert.match(combinedWebgpuSrc, /defRec\.draw\(/);
  assert.match(combinedWebgpuSrc, /deformableSkipIds\?\.has\(obj\.id\)/);
  assert.match(combinedWebgpuSrc, /deformableHost\.drawShadows\(pass,\s*lightMatrix,\s*drawState,\s*device\)/);
  assert.match(combinedWebgpuSrc, /__gosx_scene3d_deformable_api\?\.createDeformableHost/);
  assert.match(combinedWebgpuSrc, /syncAndStep\(encoder,\s*bundle/);
  assert.match(combinedWebgpuSrc, /s\.deformableHost\?\.hasActive\(\)/);
  assert.match(combinedWebgpuSrc, /s\.deformableHost\?\.dispose\(\)/);
  assert.doesNotMatch(combinedWebgpuSrc, /deformableHost\.prepareDraw/);
  assert.doesNotMatch(combinedWebgpuSrc, /deformableHost\.drawMain/);
  assert.doesNotMatch(combinedWebgpuSrc, /WGSL_DEFORMABLE_CLOTH_SURFACE/);
});

test("naga validates all NeDO v4 and deformable WGSL shaders with <= 8 storage buffers each", (t: { skip(reason: string): void }) => {
  const nagaBin = resolveNagaBinary();
  if (!nagaBin) {
    t.skip("naga binary not found on PATH");
    return;
  }
  const ctx = loadDeformableHostSandbox();
  const api = ctx.__gosx_scene3d_deformable_api;
  const shaders: Record<string, string> = {
    ...api.WGSL_NEDO_V4_SHADERS,
    WGSL_STRAIN_WRINKLE: api.WGSL_STRAIN_WRINKLE,
    WGSL_GRAD_INERTIAL_EXTERNAL: api.WGSL_GRAD_INERTIAL_EXTERNAL,
    WGSL_GRAD_TET_INTERNAL_CONTACT: api.WGSL_GRAD_TET_INTERNAL_CONTACT,
    WGSL_DEFORMABLE_VELOCITY_RENDER: api.WGSL_DEFORMABLE_VELOCITY_RENDER,
    WGSL_DIAG_H_CLOTH: api.WGSL_DIAG_H_CLOTH,
    WGSL_DIAG_H_TET: api.WGSL_DIAG_H_TET,
    shadowVertex: api.WGSL_DEFORMABLE_SHADOW_VERTEX,
  };
  assert.ok(api.WGSL_NEDO_V2_SHADERS === undefined);
  assert.ok(api.WGSL_NEDO_EOS_V234_SHADERS === undefined);
  assert.ok(api.WGSL_NEDO_V4_SHADERS && Object.keys(api.WGSL_NEDO_V4_SHADERS).length >= 15);
  assert.ok(typeof api.WGSL_NEDO_V4_SHADERS.WGSL_NEDO_V4_CSR_AGG_FFN === "string");
  assert.ok(typeof api.WGSL_DIAG_H_CLOTH === "string");
  assert.ok(typeof api.WGSL_DIAG_H_TET === "string");
  assert.equal(api.WGSL_DEFORMABLE_CLOTH_SURFACE, undefined);
  assert.equal(typeof api.WGSL_DEFORMABLE_SHADOW_VERTEX, "string");

  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, ".tmp-naga-v4-"));
  try {
    for (const [name, wgsl] of Object.entries(shaders)) {
      const storageMatches = wgsl.match(/var<storage\b/g) || [];
      assert.ok(storageMatches.length <= 8, `${name} declares ${storageMatches.length} storage buffers (max 8)`);
      const filePath = path.join(tmpDir, `${name}.wgsl`);
      fs.writeFileSync(filePath, wgsl, "utf8");
      execFileSync(nagaBin, [filePath], { stdio: "pipe" });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("deformableHost is inert and zero-overhead when bundle has no deformables", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const encoder = device.createCommandEncoder({ label: "empty-frame" });

  assert.equal(host.syncAndStep(encoder, { objects: [], meshObjects: [] }, 1 / 60, {}), 0);
  assert.equal(host.hasActive(), false);
  assert.equal(host.activeCount(), 0);
  assert.equal(s.drawState.deformableSkipIds, null);
  assert.equal(state.buffers.length, 0);
  assert.equal(state.computePasses.length, 0);
  assert.equal(host.drawShadows({}, null, s.drawState, device), 0);
  assert.equal(host.getDrawRecord("banner"), null);
  host.dispose();
});

test("opt-in usePhysicsColliders defaults to false and spatial sorting packs planes first then nearest up to 64", () => {
  const ctx = loadDeformableHostSandbox();
  const pack = ctx.__gosx_scene3d_deformable_api._packDeformableColliders;
  const { device } = makeMockWebGPUDevice();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);

  const out = new Float32Array(64 * 12);
  const activeTargets = new Set(["banner"]);
  const objs = [
    { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
    { id: "hidden-sphere", visible: false, kind: "sphere", bounds: { minX: -0.5, minY: 0, minZ: -0.5, maxX: 0.5, maxY: 1, maxZ: 0.5 } },
    { id: "non-collidable", collidable: false, kind: "sphere", bounds: { minX: -0.5, minY: 0, minZ: -0.5, maxX: 0.5, maxY: 1, maxZ: 0.5 } },
    { id: "far-box", kind: "box", bounds: { minX: 49, minY: 0, minZ: -0.5, maxX: 51, maxY: 1, maxZ: 0.5 } },
    { id: "near-sphere", kind: "sphere", bounds: { minX: 1.5, minY: 0.5, minZ: -0.5, maxX: 2.5, maxY: 1.5, maxZ: 0.5 } },
    { id: "floor-plane", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
  ];
  const ids: string[] = [];
  const count = pack({ meshObjects: objs }, activeTargets, out, ids, 64, 0.35, 0.015, [0, 1, 0]);
  assert.deepEqual(ids, ["floor-plane", "near-sphere", "far-box"]);
  assert.equal(count, 3, "hidden and collidable:false objects must be skipped");
  assert.equal(out[3], 0, "planes must be packed first (kind=0)");
  assert.equal(out[12 + 3], 1, "nearest sphere (dist2=4) must precede far box (kind=1)");
  assert.equal(out[24 + 3], 3, "farther box must be sorted after nearer sphere (kind=3)");

  // Capped at 64 colliders even when more exist
  const manyObjs = [];
  for (let i = 0; i < 80; i++) {
    manyObjs.push({ id: "s" + i, kind: "sphere", bounds: { minX: i, minY: 0, minZ: 0, maxX: i + 1, maxY: 1, maxZ: 1 } });
  }
  assert.equal(pack({ meshObjects: manyObjs }, activeTargets, out, ids, 64, 0.35, 0.015, [0, 0, 0]), 64);

  // Host integration: omitted usePhysicsColliders packs 0 colliders; true packs colliders
  const encoder = device.createCommandEncoder();
  const baseBundle = {
    meshObjects: [
      { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", pinnedVertices: [0, 20] }],
  };
  host.syncAndStep(encoder, baseBundle, 1 / 60, {});

  host.dispose();
});

test("usePhysicsColliders=false vs true controls collider packing inside deformableHost", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();

  const mkBundle = (usePhysicsColliders?: boolean) => ({
    meshObjects: [
      { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", usePhysicsColliders, pinnedVertices: [0, 20] }],
  });

  // Omitted (undefined) -> 0 colliders -> 0 writes to colliders buffer
  host.syncAndStep(enc, mkBundle(undefined), 1 / 60, {});
  const colliderWritesDefault = state.writeBufferCalls.filter((w) => String(w.buf.label).includes("colliders"));
  assert.equal(colliderWritesDefault.length, 0, "omitted usePhysicsColliders must pack 0 colliders");

  // Opt-in true -> packs ground plane collider (48 bytes)
  host.syncAndStep(enc, mkBundle(true), 1 / 60, {});
  const colliderWritesOptIn = state.writeBufferCalls.filter((w) => String(w.buf.label).includes("colliders"));
  assert.equal(colliderWritesOptIn.length, 1, "usePhysicsColliders: true must upload packed collider records");
  assert.equal(colliderWritesOptIn[0].byteLength, 48);

  host.dispose();
});

test("getDrawRecord exposes live GPU buffers, Selena identity owner, and tangents without cloth draw bypass", async () => {
  const fetchCalls: string[] = [];
  const warned = [];
  const fetchMock = (url: string) => {
    fetchCalls.push(url);
    return Promise.resolve({ ok: false, status: 404, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
  };
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...args) => warned.push(args.join(" ")) });
  const { s, shadowSlot0 } = makeRendererState(device);
  const recordedPasses: string[] = [];
  const host = createHost(ctx, s, recordedPasses);

  const bundle = {
    materials: [{ color: "#b8222a", roughness: 0.78, sheen: 0.35, sheenRoughness: 0.45 }],
    lights: [{ kind: "directional", directionX: -0.4, directionY: -0.8, directionZ: -0.3, intensity: 3.0, color: "#fff8ee" }],
    environment: { skyColor: "#7898c8", groundColor: "#302820", ambientIntensity: 0.5, exposure: 2.25 },
    meshObjects: [
      { id: "banner", kind: "plane", materialIndex: 0, castShadow: true, receiveShadow: true, bounds: { minX: -1, minY: 0.5, minZ: 0, maxX: 1, maxY: 2.5, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [
      {
        id: "banner-cloth",
        targetObjectId: "banner",
        kind: "cloth",
        usePhysicsColliders: true,
        windCoupling: 0.75,
        pinnedVertices: [0, 20],
        solver: { optimizerModel: "/models/missing-nedo.mll", iterations: 2, substeps: 1, collisionMode: "dat" },
        material: { density: 220, mu: 500, lambda: 900, bendingStiffness: 0.08, friction: 0.4 },
      },
    ],
  };

  const encoder = device.createCommandEncoder({ label: "frame-1" });
  const activeCount = host.syncAndStep(encoder, bundle, 1 / 60, { qualityActiveTier: "high" });
  assert.equal(activeCount, 1);
  assert.equal(host.hasActive(), true);
  assert.equal(s.drawState.deformableSkipIds?.has("banner"), true);
  assert.ok(recordedPasses.includes("deformable-sim"));
  assert.equal(state.mapAsyncCalls, 0);

  // Let rejected weight promise settle and verify warned once per URL
  await new Promise((r) => setTimeout(r, 10));
  host.syncAndStep(encoder, bundle, 1 / 60, { qualityActiveTier: "high" });
  assert.deepEqual(fetchCalls, ["/models/missing-nedo.mll"]);
  assert.equal(warned.length, 1, "failed weight fetch should log one console.warn per URL");

  const rec = host.getDrawRecord("banner");
  assert.ok(rec, "getDrawRecord must return active record for target object");
  assert.ok(rec.positions && rec.normals && rec.uvs && rec.tangents && rec.strainAO && rec.indices);
  assert.equal(rec.doubleSided, true);
  assert.equal(rec.owner.id, "banner");
  assert.equal(rec.owner.directVertices, false);
  assert.equal(rec.owner.doubleSided, true);
  assert.ok(rec.indexCount > 0 && rec.numVerts > 0);
  assert.equal(host.getDrawRecord("unknown-id"), null);

  // bind binds builtin and custom strainAO slots cleanly and rejects unknown custom names
  const attrPass = encoder.beginRenderPass({ label: "selena-attr-check" });
  assert.equal(rec.bind(attrPass, { source: "positions", components: 3, slot: 0 }), true);
  assert.equal(rec.bind(attrPass, { source: "normals", components: 3, slot: 1 }), true);
  assert.equal(rec.bind(attrPass, { source: "uvs", components: 2, slot: 2 }), true);
  assert.equal(rec.bind(attrPass, { source: "tangents", components: 4, slot: 3 }), true);
  assert.equal(rec.bind(attrPass, { source: "custom", name: "strainAO", components: 4, slot: 4 }), true);
  assert.equal(rec.bind(attrPass, { source: "custom", name: "otherAttr", components: 4, slot: 5 }), false);
  rec.draw(attrPass, false);
  rec.draw(attrPass, true);
  attrPass.end();

  const tangentWrites = state.writeBufferCalls.filter((w) => String(w.buf.label).includes("gosx-deformable-banner-cloth-tangents"));
  assert.equal(tangentWrites.length, 1);
  assert.equal(tangentWrites[0].byteLength, rec.numVerts * 16);
  const tangF32 = new Float32Array(tangentWrites[0].bytes.buffer);
  assert.deepEqual([tangF32[0], tangF32[1], tangF32[2], tangF32[3]], [1, 0, 0, 1]);

  const clothUniformBuffers = state.buffers.filter((b) => String(b.label).includes("gosx-deformable-cloth-u-"));
  assert.equal(clothUniformBuffers.length, 0, "bespoke cloth uniform buffers must not be allocated");

  const shadowPass = encoder.beginRenderPass({ label: "shadow-pass" });
  assert.equal(host.drawShadows(shadowPass, shadowSlot0.cascades[0].lightMatrix, s.drawState, device), 1);
  shadowPass.end();

  const stats = ctx.__gosx_scene3d_deformable_api.stats;
  assert.ok(stats && stats.systemsCreated >= 1, "stats.systemsCreated must increment");
  assert.ok(stats.steps >= 2, "stats.steps must track simulated frames");
  assert.equal(stats.draws, 2, "stats.draws must increment via draw calls");
  assert.equal(stats.shadowDraws, 1, "stats.shadowDraws must track shadow draws");
  assert.equal(stats.weightsFailed, 1, "stats.weightsFailed must record failed weight fetch once");
  assert.equal(stats.activeCount, 1, "stats.activeCount must reflect active deformables");
  assert.equal(typeof stats.lastModelArch, "string");
  assert.ok(stats.lastLatentDim > 0);
  assert.ok(stats.lastPassesEncoded >= 0);

  host.dispose();
  assert.equal(host.hasActive(), false);
  assert.equal(host.getDrawRecord("banner"), null);
  assert.equal(s.drawState.deformableSkipIds, null);
  assert.ok(state.destroyed.includes(rec.uvs));
  assert.ok(state.destroyed.includes(rec.tangents));
});

test("repeated frames retain GPU buffers for unchanged mutable descriptor references and rebuild only on structural changes", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const pinnedVertices = [0, 20];
  const material = { density: 220, friction: 0.35 };
  const deformable = { id: "b1", targetObjectId: "banner", kind: "cloth", windCoupling: 0.5, pinnedVertices, material };
  const bundle = {
    meshObjects: [{ id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    environment: { wind: { speed: 2.0, directionX: 1, directionY: 0, directionZ: 0 } },
    deformables: [deformable],
  };

  host.syncAndStep(enc, bundle, 1 / 60, {});
  const destroyedAfterFrame1 = state.destroyed.length;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(state.destroyed.length, destroyedAfterFrame1, "repeated unchanged bundle must keep GPU buffers live");

  pinnedVertices[1] = 10;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.ok(state.destroyed.length > destroyedAfterFrame1, "changing pinnedVertices in place must rebuild buffers");
  const destroyedAfterPinChange = state.destroyed.length;

  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(state.destroyed.length, destroyedAfterPinChange, "repeated frame after pin change must remain stable");

  material.density = 230;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.ok(state.destroyed.length > destroyedAfterPinChange, "changing material density in place must rebuild buffers");
  const destroyedAfterDensityChange = state.destroyed.length;

  deformable.windCoupling = 1.0;
  material.friction = 0.6;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(state.destroyed.length, destroyedAfterDensityChange, "live-updating windCoupling/friction must not rebuild buffers");

  host.dispose();
});

test("structural configKey rebuilds on pin/material change while live-updating windCoupling/friction, and reads s.canvas.parentNode timeScale/wind", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();

  const mkBundle = ({ pinnedVertices = [0, 20], density = 220, windCoupling = 0.5, friction = 0.35 } = {}) => ({
    meshObjects: [{ id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    environment: { wind: { speed: 2.0, directionX: 1, directionY: 0, directionZ: 0 } },
    deformables: [{
      id: "b1",
      targetObjectId: "banner",
      kind: "cloth",
      windCoupling,
      pinnedVertices,
      material: { density, friction },
    }],
  });

  host.syncAndStep(enc, mkBundle(), 1 / 60, {});
  const destroyedAfterFrame1 = state.destroyed.length;

  // Live update: windCoupling + friction must NOT destroy/rebuild entry
  host.syncAndStep(enc, mkBundle({ windCoupling: 1.0, friction: 0.6 }), 1 / 60, {});
  assert.equal(state.destroyed.length, destroyedAfterFrame1, "live-updating windCoupling/friction must not rebuild GPU buffers");

  // Structural update: changing pinnedVertices MUST destroy old system and rebuild
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.ok(state.destroyed.length > destroyedAfterFrame1, "changing pinnedVertices must rebuild system");

  // Canvas parentNode supplies timeScale (0 freezes stepping) and additive wind
  const passesBeforeFreeze = state.computePasses.length;
  mountNode.__gosxScene3DDeformableTimeScale = 0;
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.equal(state.computePasses.length, passesBeforeFreeze, "timeScale=0 on canvas.parentNode must freeze compute stepping");

  mountNode.__gosxScene3DDeformableTimeScale = 1;
  mountNode.__gosxScene3DDeformableWind = [5, 0, 0];
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.ok(state.computePasses.length > passesBeforeFreeze, "timeScale=1 on canvas.parentNode must resume stepping");

  host.dispose();
});

test("async createValidatedPipeline placeholders resolve via requirePipeline without exposing pipelineValidation", () => {
  const { device } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s, shadowSlot0 } = makeRendererState(device);
  const validation = new WeakMap<object, PipelineState>();
  const records: PipelineState[] = [];

  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    createValidatedPipeline(dev: MockDevice, kind: string, desc: Descriptor) {
      const real = kind === "render" ? dev.createRenderPipeline(desc) : dev.createComputePipeline(desc);
      const handle = {};
      const state = { ready: false, pipelineValidation: true, pipeline: real };
      validation.set(handle, state);
      records.push(state);
      return handle;
    },
    requirePipeline(handle: object) {
      const st = handle && validation.get(handle);
      if (st && !st.ready) throw st;
      return st ? st.pipeline : handle;
    },
    shadowInfo() {
      return {
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
      };
    },
  });

  const enc = device.createCommandEncoder({ label: "async-frame" });
  const bundle = {
    meshObjects: [{ id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", pinnedVertices: [0, 20] }],
  };

  // Frame 1: pipelines still compiling; syncAndStep must not throw on placeholder handles.
  assert.equal(host.syncAndStep(enc, bundle, 1 / 60, {}), 1);
  assert.equal(host.stats.steps, 0, "steps must stay 0 while pipelines are compiling");

  // Complete async pipeline compilation.
  for (const r of records) r.ready = true;

  // Step 2: compute pipelines resolve and step succeeds; shadow pipeline still compiling must return 0 safely without throwing out of an open pass.
  assert.equal(host.syncAndStep(enc, bundle, 1 / 60, {}), 1);
  assert.equal(host.stats.steps, 1, "steps must increment once async pipelines become ready");

  const drawRecReady = host.getDrawRecord("banner");
  assert.ok(drawRecReady, "getDrawRecord exposes live buffers immediately once system steps");

  const shadowPending = enc.beginRenderPass({ label: "shadow-pass-pending" });
  assert.equal(host.drawShadows(shadowPending, shadowSlot0.cascades[0].lightMatrix, s.drawState, device), 0, "drawShadows must return 0 cleanly while shadow pipeline compiles");
  shadowPending.end();
  assert.equal(host.stats.shadowDraws, 0);

  // Complete async shadow pipeline compilation and retry.
  for (const r of records) r.ready = true;
  const shadowReady = enc.beginRenderPass({ label: "shadow-pass-ready" });
  assert.equal(host.drawShadows(shadowReady, shadowSlot0.cascades[0].lightMatrix, s.drawState, device), 1);
  shadowReady.end();
  assert.equal(host.stats.shadowDraws, 1, "shadowDraws must increment once shadow pipeline resolves");

  host.dispose();
});

test("shared compute pass, zero steady-state geometry rebuilds, and cached parsed weights", async () => {
  const cfgObj = {
    arch: "nedo_v4",
    latent_dim: 16,
    k_his: 4,
    input_dim: 31,
    activation: "gelu_tanh",
    layer_norm_eps: 1e-5,
    scale_init: 0.25,
    rms_eps: 1e-8,
    max_log_scale_delta: 0.5,
    scale_min: 1e-4,
    scale_max: 2.0,
    num_agg_layers: 4,
    laplacian_agg: true,
    global_context: true,
    local_scale: true,
    local_scale_max: 2.0,
    curvature_precond: true,
    edge_weight_agg: true,
    residual_skip: true,
  };
  const H = 16;
  const F = 31;
  const H4 = 64;
  const aggIn = 48;
  const dirOut = 5;
  const tensorDefs: [name: string, shape: number[]][] = [
    ["enc.w1", [H, F]],
    ["enc.b1", [H]],
    ["enc.w2", [H, H]],
    ["enc.b2", [H]],
    ["agg.ln.weight", [aggIn]],
    ["agg.ln.bias", [aggIn]],
    ["agg.w1", [H4, aggIn]],
    ["agg.b1", [H4]],
    ["agg.w2", [H, H4]],
    ["agg.b2", [H]],
    ["agg.1.ln.weight", [aggIn]],
    ["agg.1.ln.bias", [aggIn]],
    ["agg.1.w1", [H4, aggIn]],
    ["agg.1.b1", [H4]],
    ["agg.1.w2", [H, H4]],
    ["agg.1.b2", [H]],
    ["agg.2.ln.weight", [aggIn]],
    ["agg.2.ln.bias", [aggIn]],
    ["agg.2.w1", [H4, aggIn]],
    ["agg.2.b1", [H4]],
    ["agg.2.w2", [H, H4]],
    ["agg.2.b2", [H]],
    ["agg.3.ln.weight", [aggIn]],
    ["agg.3.ln.bias", [aggIn]],
    ["agg.3.w1", [H4, aggIn]],
    ["agg.3.b1", [H4]],
    ["agg.3.w2", [H, H4]],
    ["agg.3.b2", [H]],
    ["dir.ln.weight", [H]],
    ["dir.ln.bias", [H]],
    ["dir.w1", [H, H]],
    ["dir.b1", [H]],
    ["dir.w2", [dirOut, H]],
    ["dir.b2", [dirOut]],
    ["scale.ln.weight", [H]],
    ["scale.ln.bias", [H]],
    ["scale.w1", [H, H]],
    ["scale.b1", [H]],
    ["scale.w2", [1, H]],
    ["scale.b2", [1]],
  ];
  const headerObj: Record<string, object> = { __metadata__: { format: "pt", nedo_config: JSON.stringify(cfgObj) } };
  let totalFloats = 0;
  for (const [name, shape] of tensorDefs) {
    const count = shape.reduce((a, b) => a * b, 1);
    headerObj[name] = { dtype: "F32", shape, data_offsets: [totalFloats * 4, (totalFloats + count) * 4] };
    totalFloats += count;
  }
  const hdrJson = Buffer.from(JSON.stringify(headerObj), "utf8");
  const hdrPad = (8 - (hdrJson.length % 8)) % 8;
  const paddedHdr = Buffer.concat([hdrJson, Buffer.alloc(hdrPad, 0x20)]);
  const stBuf = Buffer.alloc(8 + paddedHdr.length + totalFloats * 4);
  stBuf.writeBigUInt64LE(BigInt(paddedHdr.length), 0);
  paddedHdr.copy(stBuf, 8);
  const weightBytes = stBuf.buffer.slice(stBuf.byteOffset, stBuf.byteOffset + stBuf.byteLength);

  let fetchCount = 0;
  const fetchMock = async () => {
    fetchCount++;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => weightBytes,
    };
  };
  const ctx = loadDeformableHostSandbox({ fetchMock });
  const api = ctx.__gosx_scene3d_deformable_api;
  const origBuildClothMeshData = api.buildClothMeshData;
  const origParseNeDOMLL = api.parseNeDOMLL;
  let meshBuilds = 0;
  let parseCalls = 0;
  api.buildClothMeshData = (...args: unknown[]) => {
    meshBuilds++;
    return origBuildClothMeshData(...args);
  };
  api.parseNeDOMLL = (...args: unknown[]) => {
    parseCalls++;
    return origParseNeDOMLL(...args);
  };

  const { device, state } = makeMockWebGPUDevice();
  const { s } = makeRendererState(device);
  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    shadowInfo() {
      return {
        slot0: s.drawState.shadowSlots[0],
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
        cmpSampler: s.gpuRes.comparisonSampler,
        dummyView: s.gpuRes.dummyShadowView,
      };
    },
  });
  const bundle = {
    environment: { exposure: 1.0, ambientIntensity: 0.2 },
    lights: [
      { kind: "directional", directionX: -0.5, directionY: -1, directionZ: -0.4, intensity: 2.5, color: "#fff4e0" },
      { kind: "directional", directionX: 0.65, directionY: -0.4, directionZ: 0.7, intensity: 0.85, color: "#8ec5ff" },
      { kind: "hemisphere", skyColor: "#d9e6ff", groundColor: "#302a24", intensity: 0.72 },
    ],
    materials: [
      { color: "#9e1928", roughness: 0.82, sheen: 0.45 },
      { color: "#d9a944", roughness: 0.24, metalness: 0.92 },
    ],
    meshObjects: [
      { id: "banner-a", kind: "plane", materialIndex: 0, bounds: { minX: -2, minY: 0, minZ: 0, maxX: -0.5, maxY: 2, maxZ: 0.01 } },
      { id: "shell-b", kind: "plane", materialIndex: 1, bounds: { minX: 0.5, minY: 0, minZ: 0, maxX: 2, maxY: 2, maxZ: 0.01 } },
    ],
    deformables: [
      { id: "d1", targetObjectId: "banner-a", kind: "cloth", pinnedVertices: [0, 20], solver: { optimizerModel: "/models/shared.safetensors", iterations: 2, substeps: 2 } },
      { id: "d2", targetObjectId: "shell-b", kind: "shell", pinnedVertices: [0, 20], solver: { optimizerModel: "/models/shared.safetensors", iterations: 2, substeps: 2 } },
    ],
  };

  const enc1 = device.createCommandEncoder({ label: "shared-f1" });
  host.syncAndStep(enc1, bundle, 1 / 60, {});
  assert.equal(meshBuilds, 2, "must build geometry once per deformable on initial sync");
  assert.equal(state.computePasses.length, 1, "two active deformables must share ONE compute pass");
  assert.equal(host.stats.lastPassesEncoded, 1);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1, "shared MLL/safetensors URL must be fetched only once");
  assert.equal(parseCalls, 1, "shared weight payload must be parsed only once for both systems");

  const enc2 = device.createCommandEncoder({ label: "shared-f2" });
  host.syncAndStep(enc2, bundle, 1 / 60, {});
  assert.equal(meshBuilds, 2, "steady frame must perform 0 redundant buildClothMeshData calls");
  assert.ok(host.stats.pipelineCacheHits > 0, "second deformable must hit device compute pipeline cache");

  // The fixture checkpoint contains zeros. Clearing its URL must restore the exact
  // deterministic fallback pack on this system without rebuilding its geometry.
  const weightWrites = () => state.writeBufferCalls.filter(w => w.buf.label === "gosx-deformable-d1-nedo-weights");
  const initialWeights = weightWrites()[0]!.bytes;
  assert.equal(Buffer.from(weightWrites().at(-1)!.bytes).equals(initialWeights), false);
  bundle.deformables[0]!.solver.optimizerModel = "";
  host.syncAndStep(device.createCommandEncoder({ label: "clear-weights" }), bundle, 1 / 60, {});
  assert.ok(Buffer.from(weightWrites().at(-1)!.bytes).equals(initialWeights));
  assert.equal(meshBuilds, 2);

  const rec1 = host.getDrawRecord("banner-a");
  const rec2 = host.getDrawRecord("shell-b");
  assert.ok(rec1 && rec2);
  assert.equal(rec1.doubleSided, true);
  assert.equal(rec2.doubleSided, true);

  host.dispose();
});

// Bone-pin (skinnedBodyId/bonePins) fixtures: skin.jointMatrices is column-major
// with inverse bind included; host applies it, then the live modelMatrix.
function bonePinSetup(opts: any = {}) {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  // Rz(90deg) + translation (2,3,4), column-major.
  const joint = new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1]);
  const skinOwner: any = { id: "hero/body", kind: "buffer" };
  if (opts.hydrated !== false) skinOwner.skin = { jointMatrices: joint };
  // Rz(90deg) + translation (10,20,30), column-major.
  skinOwner.modelMatrix = new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]);
  const bundle: any = {
    meshObjects: [
      { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      skinOwner,
    ],
    deformables: [{
      id: "b1",
      targetObjectId: "banner",
      kind: "cloth",
      skinnedBodyId: opts.skinnedBodyId ?? "hero",
      pinnedVertices: [0],
      bonePins: opts.bonePins ?? [
        { vertex: 1, joint: 0, bind: [1, 0, 0] },
        { vertex: 2, joint: 0, bind: [0, 1, 0] },
      ],
      solver: { iterations: 1, substeps: 1 },
    }],
  };
  return { device, state, host, joint, skinOwner, bundle, enc: device.createCommandEncoder() };
}
function boneTargetWrites(state: any) {
  return state.writeBufferCalls.filter((w: any) => String(w.buf.label).endsWith("-target-pos"));
}
function required<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}
function boneFloats(w: any) {
  return w ? new Float32Array(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength / 4) : null;
}
function boneLastTarget(state: any) {
  return boneFloats(boneTargetWrites(state).at(-1));
}
function boneRestPositions(state: any) {
  const w = state.writeBufferCalls.find((x: any) => String(x.buf.label).endsWith("-positions"));
  return boneFloats(w);
}
function boneInvMassWrites(state: any) {
  return state.writeBufferCalls.filter((w: any) => String(w.buf.label).endsWith("-inv-mass"));
}
function boneLastInvMass(state: any) {
  return boneFloats(boneInvMassWrites(state).at(-1));
}
function boneVertex(vals: any, v: number) {
  return [vals[v * 3], vals[v * 3 + 1], vals[v * 3 + 2]];
}
function boneHasTargets(state: any) {
  const ws = state.writeBufferCalls.filter((w: any) => {
    const label = String(w.buf.label);
    return label.endsWith("-u-inertial") || label === "u-inertial";
  });
  if (!ws.length) return null;
  const w = ws.at(-1);
  return new DataView(w.bytes.buffer, w.bytes.byteOffset).getUint32(12, true);
}

// Bone-capsule colliders: local (skinned) capsules packed into the same 12-float
// collider record stream as ambient colliders, ahead of them. Record layout:
// [a.xyz, kind=2, b.xyz, radius, ...pad] — kind at float 3, as for ambient records.
function capsuleWrites(state: any) {
  // Exact primary collider buffer label; deliberately does NOT match any
  // previous-motion / velocity-snapshot upload buffers.
  return state.writeBufferCalls.filter((w: any) => w.buf.label === "gosx-deformable-b1-colliders");
}
function capsuleRecords(state: any) {
  const ws = capsuleWrites(state);
  if (!ws.length) return null;
  const f = required(boneFloats(ws.at(-1)), "capsule collider write must contain packed floats");
  const out: any[] = [];
  for (let i = 0; i + 12 <= f.length; i += 12) {
    out.push({
      a: [f[i], f[i + 1], f[i + 2]],
      kind: f[i + 3],
      b: [f[i + 4], f[i + 5], f[i + 6]],
      radius: f[i + 7],
    });
  }
  return out;
}
function capsuleSetup(opts: any = {}) {
  const fx: any = bonePinSetup(opts);
  // Capsules stand alone unless a scenario asks to coexist with bone pins.
  if (!opts.withBonePins) fx.bundle.deformables[0].bonePins = [];
  fx.bundle.deformables[0].boneCapsules = opts.boneCapsules ?? [
    { joint: 0, a: [1, 0, 0], b: [0, 1, 0], radius: 0.125 },
  ];
  return fx;
}

test("boneCapsules: transformed endpoints, radius and kind=2 packed with no bonePins and no ambient colliders", () => {
  const fx = capsuleSetup();
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 + 1 / 60 });
  const recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.ok(recs, "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.equal(recs.length, 1);
  // a(1,0,0) -> joint -> (2,4,4) -> model -> (6,22,34); b(0,1,0) -> (1,3,4) -> (7,21,34).
  assert.deepEqual(recs[0].a, [6, 22, 34]);
  assert.deepEqual(recs[0].b, [7, 21, 34]);
  assert.equal(recs[0].kind, 2, "capsule records must use kind=2");
  assert.equal(recs[0].radius, 0.125);
  assert.equal(capsuleWrites(fx.state).at(-1).byteLength, 48, "one capsule = one 12-float record");
  fx.host.dispose();
});

test("boneCapsules: late hydration, live joint motion, and model nonuniform scale propagates to radius via largest basis", () => {
  const fx = capsuleSetup({ hydrated: false });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 + 1 / 60 });
  assert.equal(capsuleWrites(fx.state).length, 0, "unhydrated skin must not emit capsule records");

  // Late hydration; a no-tick frame at the same sceneTime emits nothing new.
  fx.skinOwner.skin = { jointMatrices: fx.joint };
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 + 1 / 60 });
  assert.equal(capsuleWrites(fx.state).length, 0, "no-tick frame must not upload capsules");
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 + 2 / 60 });
  let recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.deepEqual(recs[0].a, [6, 22, 34]);
  assert.deepEqual(recs[0].b, [7, 21, 34]);
  assert.equal(recs[0].radius, 0.125);

  // Live joint translation + nonuniform model scale diag(2,5,1)+(10,20,30):
  // a joint-space (5,4,4)->(20,40,34); b (4,3,4)->(18,35,34);
  // radius scales by the largest model basis (5), not by 1 or an average.
  fx.joint[12] = 5; fx.joint[13] = 3; fx.joint[14] = 4;
  fx.skinOwner.modelMatrix = new Float32Array([2, 0, 0, 0, 0, 5, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]);
  const buffersBefore = fx.state.buffers.length;
  const destroyedBefore = fx.state.destroyed.length;
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 10 + 3 / 60 });
  assert.equal(fx.state.buffers.length, buffersBefore, "live capsule motion/scale must not allocate new buffers");
  assert.equal(fx.state.destroyed.length, destroyedBefore, "live capsule motion/scale must not rebuild the solver");
  recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.deepEqual(recs[0].a, [20, 40, 34]);
  assert.deepEqual(recs[0].b, [18, 35, 34]);
  assert.equal(recs[0].radius, 0.125 * 5, "radius must propagate through the largest model basis");
  fx.host.dispose();
});

test("boneCapsules: wrong-prefix skinnedBodyId emits nothing; exact mesh ID resolves", () => {
  const wrong = capsuleSetup({ skinnedBodyId: "her" });
  wrong.host.syncAndStep(wrong.enc, wrong.bundle, { sceneTime: 20 });
  wrong.host.syncAndStep(wrong.enc, wrong.bundle, { sceneTime: 20 + 1 / 60 });
  assert.equal(capsuleWrites(wrong.state).length, 0, "unresolved skinnedBodyId must not emit capsule records");
  wrong.host.dispose();

  const exact = capsuleSetup({ skinnedBodyId: "hero/body" });
  exact.host.syncAndStep(exact.enc, exact.bundle, { sceneTime: 20 });
  exact.host.syncAndStep(exact.enc, exact.bundle, { sceneTime: 20 + 1 / 60 });
  assert.equal(required(capsuleRecords(exact.state), "exact skinnedBodyId must resolve the skin palette")[0].kind, 2, "exact skinnedBodyId must resolve the skin palette");
  assert.deepEqual(required(capsuleRecords(exact.state), "exact skinnedBodyId must resolve the skin palette")[0].a, [6, 22, 34]);
  exact.host.dispose();
});

test("boneCapsules: invalid joint/radius/bind/matrix entries skipped, valid records retained in declaration order", () => {
  const joints = new Float32Array(32);
  joints.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 0); // joint 0: identity
  joints.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1], 16); // joint 1: +(100,0,0)
  const fx = capsuleSetup({
    skinnedBodyId: "hero/body",
    boneCapsules: [
      { joint: 99, a: [0, 0, 0], b: [1, 0, 0], radius: 0.5 }, // out-of-range joint
      { joint: 1, a: [1, 0, 0], b: [2, 0, 0], radius: 0.25 }, // valid #1
      { joint: -1, a: [0, 0, 0], b: [1, 0, 0], radius: 0.5 }, // negative joint
      { joint: 1, a: [0, 0, 0], b: [1, 0, 0], radius: 0 }, // nonpositive radius
      { joint: 1, a: [0, 0, 0], b: [1, 0, 0], radius: -0.5 }, // negative radius
      { joint: 1, a: [NaN, 0, 0], b: [1, 0, 0], radius: 0.5 }, // NaN endpoint
      { joint: 1, a: [0, 0], b: [1, 0, 0], radius: 0.5 }, // malformed bind (length 2)
      { joint: 1, a: [0, 0, 0], b: null, radius: 0.5 }, // malformed bind (null)
      { joint: 0, a: [3, 0, 0], b: [4, 0, 0], radius: 0.75 }, // valid #2
    ],
  });
  fx.skinOwner.skin = { jointMatrices: joints };
  fx.skinOwner.modelMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 + 1 / 60 });
  let recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.ok(recs, "valid capsules must still upload alongside invalid siblings");
  assert.equal(recs.length, 2, "every invalid capsule must be skipped");
  assert.deepEqual(recs[0], { a: [101, 0, 0], kind: 2, b: [102, 0, 0], radius: 0.25 });
  assert.deepEqual(recs[1], { a: [3, 0, 0], kind: 2, b: [4, 0, 0], radius: 0.75 });

  // Malformed (NaN) joint matrix: capsules on that joint are skipped, others kept.
  joints[0] = NaN;
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 + 2 / 60 });
  recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.equal(recs.length, 1, "capsule on a NaN joint matrix must be skipped");
  assert.deepEqual(recs[0].a, [101, 0, 0]);
  for (const r of recs) {
    for (const v of [...r.a, ...r.b, r.radius]) assert.ok(Number.isFinite(v), "capsule records must never contain non-finite values");
  }

  // A present modelMatrix shorter than 16 entries is invalid: no capsule writes.
  // A missing optional modelMatrix remains identity, so valid capsules resume.
  const writesBeforeShortMatrix = capsuleWrites(fx.state).length;
  fx.skinOwner.modelMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 + 3 / 60 });
  assert.equal(capsuleWrites(fx.state).length, writesBeforeShortMatrix, "present modelMatrix shorter than 16 entries must not emit capsule records");
  fx.skinOwner.modelMatrix = undefined;
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 + 4 / 60 });
  assert.equal(capsuleWrites(fx.state).length, writesBeforeShortMatrix + 1, "missing modelMatrix must fall back to identity and emit capsule records");
  recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.equal(recs.length, 1);
  assert.deepEqual(recs[0], { a: [101, 0, 0], kind: 2, b: [102, 0, 0], radius: 0.25 });
  fx.host.dispose();
});

test("boneCapsules: coexist with bonePins and precede usePhysicsColliders ambient ground plane", () => {
  const fx = capsuleSetup({ withBonePins: true });
  fx.bundle.meshObjects.push({ id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } });
  fx.bundle.deformables[0].usePhysicsColliders = true;
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 40 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 40 + 1 / 60 });
  const recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.ok(recs);
  assert.equal(recs.length, 2, "local capsule plus one ambient ground plane");
  assert.equal(recs[0].kind, 2, "local capsules must precede ambient colliders");
  assert.deepEqual(recs[0].a, [6, 22, 34]);
  assert.equal(recs[1].kind, 0, "ambient ground plane (kind=0) must follow local capsules");
  // Bone pins keep working alongside capsules.
  assert.equal(boneHasTargets(fx.state), 1);
  assert.deepEqual(boneVertex(boneLastTarget(fx.state), 1), [6, 22, 34]);
  fx.host.dispose();
});

test("boneCapsules: capped at 64 records in declaration order", () => {
  const caps: any[] = [];
  for (let i = 0; i < 70; i++) caps.push({ joint: 0, a: [i, 0, 0], b: [i + 1, 0, 0], radius: 0.125 });
  const fx = capsuleSetup({ boneCapsules: caps });
  fx.joint.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  fx.skinOwner.modelMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 50 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 50 + 1 / 60 });
  const recs = required(capsuleRecords(fx.state), "capsule colliders must be uploaded to the gosx-deformable-b1-colliders buffer");
  assert.ok(recs);
  assert.equal(recs.length, 64, "capsule records must be capped at 64");
  assert.equal(capsuleWrites(fx.state).at(-1).byteLength, 64 * 48);
  assert.deepEqual(recs[0].a, [0, 0, 0]);
  assert.deepEqual(recs[63].a, [63, 0, 0]);
  assert.deepEqual(recs[63].b, [64, 0, 0]);
  assert.ok(recs.every((r: any) => r.kind === 2 && r.radius === 0.125));
  fx.host.dispose();
});

test("bonePins: attachment slot 0 scales tiny indexed quad DAT cap, unattached tiny and 1m attached quads retain 0.25 cap", () => {
  const readDatCap = (side: number, attachment: boolean): number => {
    const fx = bonePinSetup();
    const { state, host, bundle, enc } = fx;
    const L = side;
    const quad: any = {
      id: "banner",
      kind: "buffer",
      vertices: {
        positions: new Float32Array([0, 0, 0, L, 0, 0, 0, L, 0, L, L, 0]),
        indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
      },
      resourceOwner: attachment ? { _attachmentJoint: 0 } : {},
    };
    bundle.meshObjects[0] = quad;
    try {
      host.syncAndStep(enc, bundle, { sceneTime: 10 });
      host.syncAndStep(enc, bundle, { sceneTime: 10 + 1 / 60 });
      const write = state.writeBufferCalls.filter((w: any) => String(w.buf.label).endsWith("-u-dat")).at(-1);
      return required(boneFloats(write), "missing DAT")[12]!;
    } finally {
      host.dispose();
    }
  };

  const tinyAttached = readDatCap(0.02, true);
  assert.ok(
    Math.abs(tinyAttached - 0.02 / Math.sqrt(3)) < 1e-5,
    `tiny attached quad DAT cap ${tinyAttached} should be within 1e-5 of ${0.02 / Math.sqrt(3)}`,
  );
  const tinyUnattached = readDatCap(0.02, false);
  assert.ok(Math.abs(tinyUnattached - 0.25) < 1e-5, `tiny unattached quad DAT cap ${tinyUnattached} should retain 0.25`);
  const largeAttached = readDatCap(1, true);
  assert.ok(Math.abs(largeAttached - 0.25) < 1e-5, `1m attached quad DAT cap ${largeAttached} should be capped at 0.25`);
});
test("bonePins: falsy attachment slot 0 on explicit indexed quad, small modelMatrix move without rebuild, large teleport rebuilds", () => {
  const fx = bonePinSetup();
  const { state, host, skinOwner, bundle, enc } = fx;
  const quad: any = {
    id: "banner",
    kind: "buffer",
    vertices: {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
      indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
    },
    resourceOwner: { _attachmentJoint: 0 },
  };
  bundle.meshObjects[0] = quad;
  host.syncAndStep(enc, bundle, { sceneTime: 10 });
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 1 / 60 });
  // Rz90*(Rz90*(1,1,0)+(2,3,4))+(10,20,30) = (6,21,34) for free vertex 3.
  assert.deepEqual(required(boneVertex(boneRestPositions(state), 3), "missing initial vertex 3"), [6, 21, 34]);
  assert.ok(host.getDrawRecord("banner"), "draw record must be present for attachment slot 0");

  const buffersBeforeSmallMove = state.buffers.length;
  const destroyedBeforeSmallMove = state.destroyed.length;
  skinOwner.modelMatrix[12] += 0.04;
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 2 / 60 });
  assert.equal(state.buffers.length, buffersBeforeSmallMove, "small modelMatrix move must not allocate new GPU buffers");
  assert.equal(state.destroyed.length, destroyedBeforeSmallMove, "small modelMatrix move must not rebuild the solver");
  assert.ok(host.getDrawRecord("banner"), "draw record must remain present after small modelMatrix move");

  const destroyedBeforeTeleport = state.destroyed.length;
  skinOwner.modelMatrix[12] += 50;
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 3 / 60 });
  assert.ok(state.destroyed.length > destroyedBeforeTeleport, "large modelMatrix teleport must dispose old GPU resources");
  const positionWrites = state.writeBufferCalls.filter((w: any) => String(w.buf.label).endsWith("-positions"));
  const teleportedVertex = required(boneVertex(boneFloats(positionWrites.at(-1)), 3), "missing teleported vertex 3");
  const expectedTeleported = [56.04, 21, 34];
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(required(teleportedVertex[i], `missing teleported component ${i}`) - required(expectedTeleported[i], `missing expected component ${i}`)) < 0.05, `teleported vertex 3 component ${i} must be approximately ${expectedTeleported[i]}`);
  }
  assert.ok(host.getDrawRecord("banner"), "draw record must remain present after teleport rebuild");
});

test("bonePins: falsy attachment slot 0 stays inactive until hydrated, removal disposes, re-add revives, NaN palette inactive", () => {
  const fx = bonePinSetup({ hydrated: false });
  const { state, host, joint, skinOwner, bundle, enc } = fx;
  const quad: any = {
    id: "banner",
    kind: "buffer",
    vertices: {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
      indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
    },
    resourceOwner: { _attachmentJoint: 0 },
  };
  bundle.meshObjects[0] = quad;
  const buffersBeforeHydration = state.buffers.length;
  host.syncAndStep(enc, bundle, { sceneTime: 10 });
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 1 / 60 });
  assert.ok(!host.getDrawRecord("banner"), "unhydrated skin must not produce an active draw record for attachment slot 0");
  assert.equal(state.buffers.length, buffersBeforeHydration, "unhydrated skin must not allocate simulation resources");

  skinOwner.skin = { jointMatrices: joint };
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 2 / 60 });
  assert.ok(host.getDrawRecord("banner"), "hydrated skin must produce a live draw record for attachment slot 0");

  const destroyedBeforeRemoval = state.destroyed.length;
  const removed = bundle.meshObjects.splice(0, 1);
  assert.equal(removed[0], quad);
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 3 / 60 });
  assert.ok(!host.getDrawRecord("banner"), "removing the attachment target must remove its draw record");
  assert.ok(state.destroyed.length > destroyedBeforeRemoval, "removing the attachment target must dispose its GPU resources");

  bundle.meshObjects.unshift(quad);
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 4 / 60 });
  assert.ok(host.getDrawRecord("banner"), "re-adding the attachment target must restore its draw record");

  joint[0] = Number.NaN;
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 5 / 60 });
  assert.ok(!host.getDrawRecord("banner"), "a NaN joint palette must never be active");
});

test("bonePins: late skin hydration, joint*modelMatrix targets, no-tick/catch-up upload counts, in-place palette update without rebuild", () => {
  const fx = bonePinSetup({ hydrated: false });
  const { state, host, bundle, enc } = fx;
  // Unhydrated: baseline ticks must not throw; rest positions are the fallback.
  host.syncAndStep(enc, bundle, { sceneTime: 10 });
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 1 / 60 });
  const rest = boneLastTarget(state) ?? boneRestPositions(state);
  assert.ok(rest, "rest positions must be observable for static/free vertex comparison");
  assert.ok(Array.from(required(rest, "rest positions must be observable for static/free vertex comparison")).every((v: number) => Number.isFinite(v)));

  // Late-arriving skin at the same palette array; a no-tick frame writes no targets.
  fx.skinOwner.skin = { jointMatrices: fx.joint };
  const writesBeforeNoTick = boneTargetWrites(state).length;
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 1 / 60 });
  assert.equal(boneTargetWrites(state).length, writesBeforeNoTick, "paused/no-tick frame must not upload bone targets");

  // One tick: joint*(bind) then modelMatrix. bind(1,0,0)->(2,4,4)->(6,22,34);
  // bind(0,1,0)->(1,3,4)->(7,21,34). v1 and v2 are bone-pinned and move;
  // static pin v0 and free v3 stay at rest.
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 2 / 60 });
  const writesAfterTick = boneTargetWrites(state);
  assert.equal(writesAfterTick.length, writesBeforeNoTick + 1, "one stepped tick must upload targets exactly once");
  assert.equal(boneHasTargets(state), 1, "valid bone pins must set hasTargets (u32 word 3)");
  let vals = boneLastTarget(state);
  assert.deepEqual(boneVertex(vals, 1), [6, 22, 34]);
  assert.deepEqual(boneVertex(vals, 2), [7, 21, 34]);
  assert.deepEqual(boneVertex(vals, 0), boneVertex(rest, 0), "static pinned vertex must remain at rest (full xyz)");
  assert.deepEqual(boneVertex(vals, 3), boneVertex(rest, 3), "free vertex must remain at rest in target buffer");

  // In-place palette translation change + next modelMatrix: live read, no rebuild.
  const buffersBefore = state.buffers.length;
  const destroyedBefore = state.destroyed.length;
  fx.joint[12] = 5; fx.joint[13] = 3; fx.joint[14] = 4;
  fx.skinOwner.modelMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]);
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 3 / 60 });
  assert.equal(state.buffers.length, buffersBefore, "palette/modelMatrix change must not allocate new GPU buffers");
  assert.equal(state.destroyed.length, destroyedBefore, "palette/modelMatrix change must not rebuild the solver");
  vals = boneLastTarget(state);
  assert.deepEqual(boneVertex(vals, 1), [105, 4, 4]);
  assert.deepEqual(boneVertex(vals, 2), [104, 3, 4]);

  // Two catch-up ticks in one frame upload targets only once.
  const writesBeforeCatchUp = boneTargetWrites(state).length;
  host.syncAndStep(enc, bundle, { sceneTime: 10 + 3 / 60 + 1 / 30 });
  assert.equal(boneTargetWrites(state).length, writesBeforeCatchUp + 1, "multiple catch-up ticks must upload targets only once");
  host.dispose();
});

test("bonePins: same-prefix wrong skinnedBodyId is rejected; exact mesh ID matches", () => {
  // "her" is a naive string prefix of "hero/body" but not exact, nor "her/".
  const wrong = bonePinSetup({ skinnedBodyId: "her" });
  wrong.host.syncAndStep(wrong.enc, wrong.bundle, { sceneTime: 20 });
  wrong.host.syncAndStep(wrong.enc, wrong.bundle, { sceneTime: 20 + 1 / 60 });
  assert.equal(boneHasTargets(wrong.state), 0, "unresolved skinnedBodyId must leave hasTargets clear");
  const rest = boneRestPositions(wrong.state);
  const vals = boneLastTarget(wrong.state) ?? rest;
  assert.ok(vals);
  if (rest) assert.deepEqual(boneVertex(vals, 1), boneVertex(rest, 1), "wrong-prefix skin must not move bone-pinned vertices");
  wrong.host.dispose();

  const exact = bonePinSetup({ skinnedBodyId: "hero/body" });
  exact.host.syncAndStep(exact.enc, exact.bundle, { sceneTime: 20 });
  exact.host.syncAndStep(exact.enc, exact.bundle, { sceneTime: 20 + 1 / 60 });
  assert.equal(boneHasTargets(exact.state), 1, "exact skinnedBodyId must resolve the skin palette");
  assert.deepEqual(boneVertex(boneLastTarget(exact.state), 1), [6, 22, 34]);
  exact.host.dispose();
});

test("bonePins: invalid vertex/joint indices and malformed/non-finite binds are safely ignored", () => {
  const fx = bonePinSetup({
    skinnedBodyId: "hero/body",
    bonePins: [
      { vertex: 1, joint: 0, bind: [1, 0, 0] },
      { vertex: 9999, joint: 0, bind: [0, 0, 0] },
      { vertex: -1, joint: 0, bind: [0, 0, 0] },
      { vertex: 2, joint: 99, bind: [0, 1, 0] },
      { vertex: 3, joint: 0, bind: [Infinity, 1, 0] },
      { vertex: 4, joint: 0, bind: [1, 2] },
      { vertex: 5, joint: 0, bind: null },
    ],
  });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 });
  fx.host.syncAndStep(fx.enc, fx.bundle, { sceneTime: 30 + 1 / 60 });
  const vals = boneLastTarget(fx.state);
  assert.ok(vals, "valid bone pin must still produce a target upload");
  assert.ok(Array.from(required(vals, "valid bone pin must still produce a target upload")).every((v: number) => Number.isFinite(v)), "invalid pins must never write non-finite targets");
  assert.deepEqual(boneVertex(vals, 1), [6, 22, 34], "valid pin must be unaffected by invalid siblings");
  assert.equal(boneHasTargets(fx.state), 1);
  fx.host.dispose();
});

test("fixed-step sceneTime accumulator advances identically at 30/60/120 Hz, holds when paused, and draws velocity into open pass", () => {
  const ctx = loadDeformableHostSandbox();
  const { device, state } = makeMockWebGPUDevice();
  const { mountNode, s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const bundle = {
    environment: { exposure: 1.0, wind: { directionX: 1, directionY: 0, directionZ: 0.25, speed: 3.0 } },
    meshObjects: [
      { id: "cloth-p", kind: "plane", materialIndex: 0, bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
    ],
    deformables: [
      { id: "cloth-sim", targetObjectId: "cloth-p", kind: "cloth", windCoupling: 0.8, pinnedVertices: [0, 20], solver: { iterations: 2, substeps: 1 } },
    ],
  };

  // Initial sync settles baseline sceneTime without catch-up burst.
  const enc0 = device.createCommandEncoder({ label: "f0" });
  host.syncAndStep(enc0, bundle, { sceneTime: 1.0 });
  assert.equal(host.stats.steps, 0);

  // Repeated render at same sceneTime consumes 0 ticks; 120 Hz steps (2 x 1/120) accumulate to 1 tick.
  const encSame = device.createCommandEncoder({ label: "fsame" });
  host.syncAndStep(encSame, bundle, { sceneTime: 1.0 });
  assert.equal(host.stats.steps, 0);

  const encHalf = device.createCommandEncoder({ label: "f120a" });
  host.syncAndStep(encHalf, bundle, { sceneTime: 1.0 + 1 / 120 });
  assert.equal(host.stats.steps, 0);

  const enc1 = device.createCommandEncoder({ label: "f120b" });
  host.syncAndStep(enc1, bundle, { sceneTime: 1.0 + 1 / 60 });
  assert.equal(host.stats.steps, 1);

  // 30 Hz step (+1/30) consumes 2 ticks cleanly in one rendered frame.
  const passesBeforeCatchUp = state.computePasses.length;
  const enc30 = device.createCommandEncoder({ label: "f30" });
  host.syncAndStep(enc30, bundle, { sceneTime: 1.0 + 1 / 60 + 1 / 30 });
  assert.equal(host.stats.steps, 2);

  // At submission each dispatch sees the last queue write to its bound buffer.
  const phases = state.computePasses.slice(passesBeforeCatchUp).map(pass => {
    const gradient = pass.bindGroups.find(({ bg }) =>
      bg.desc.entries?.[0]?.resource?.buffer?.label?.includes("u-grad-inertial"));
    const buffer = gradient?.bg.desc.entries?.[0]?.resource?.buffer;
    if (!buffer) throw new Error("missing gradient uniform binding");
    const write = state.writeBufferCalls.filter(w => w.buf === buffer).at(-1);
    if (!write) throw new Error("missing gradient uniform upload");
    return new DataView(write.bytes.buffer, write.bytes.byteOffset).getFloat32(8, true);
  });
  assert.deepEqual(phases, [Math.fround(2 / 60), Math.fround(3 / 60)]);

  // Paused (timeScale = 0) advances 0 ticks and copies prevPositions.
  mountNode.__gosxScene3DDeformableTimeScale = 0;
  const encPaused = device.createCommandEncoder({ label: "fpaused" });
  const copiesBefore = state.copies.length;
  host.syncAndStep(encPaused, bundle, { sceneTime: 1.0 + 1 / 60 + 1 / 30 + 1 / 60 });
  assert.equal(host.stats.steps, 2);
  assert.ok(state.copies.length > copiesBefore, "paused frame must snapshot prevPositions for zero motion velocity");

  // Active velocity draw into an open TAA velocity pass.
  const velEnc = device.createCommandEncoder({ label: "vel" });
  const velPass = velEnc.beginRenderPass({ label: "gosx-taa-velocity" });
  const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.equal(host.drawVelocity(velPass, vp, vp, [0.001, -0.001], [0, 0]), 1);
  assert.equal(state.renderPasses[0].draws.length, 1);
  velPass.end();

  host.dispose();
});

test("bonePins: noncontiguous last-vertex pin on explicit indexed quad, inverse mass, pose-only vs joint-index rebuild", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  // Joint 0: identity + translation (10,0,0). Joint 1: Rz(90deg) + (2,3,4), column-major each.
  const joints = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1,
    0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1,
  ]);
  const skinOwner: any = { id: "hero/body", kind: "buffer", skin: { jointMatrices: joints }, modelMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
  const indices = [0, 1, 2, 1, 3, 2];
  const worldMeshPositions = new Float32Array(indices.flatMap(i => [positions[3 * i], positions[3 * i + 1] + 2, positions[3 * i + 2]]));
  const bundle: any = {
    worldMeshPositions,
    meshObjects: [
      { id: "quad", kind: "buffer", vertices: { positions, indices }, _worldBakedBounds: true, vertexOffset: 0, vertexCount: indices.length, _worldBakedMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1]), bounds: { minX: 0, minY: 2, minZ: 0, maxX: 1, maxY: 3, maxZ: 0.01 } },
      skinOwner,
    ],
    deformables: [{
      id: "quad-skin",
      targetObjectId: "quad",
      kind: "cloth",
      skinnedBodyId: "hero",
      pinnedVertices: [],
      bonePins: [{ vertex: 3, joint: 1, bind: [1, 1, 0] }],
      solver: { iterations: 1, substeps: 1 },
    }],
  };
  const enc = device.createCommandEncoder();
  host.syncAndStep(enc, bundle, { sceneTime: 40 });
  host.syncAndStep(enc, bundle, { sceneTime: 40 + 1 / 60 });

  // Last vertex (3) is bone-pinned (noncontiguous with any static pin): invMass 0 there, positive elsewhere.
  const invMass = required(boneLastInvMass(state), "target-pos/inv-mass writes must be recorded by the mock device");
  assert.ok(invMass, "target-pos/inv-mass writes must be recorded by the mock device");
  assert.equal(required(boneLastTarget(state), "missing quad positions").length, 4 * 3, "explicit indexed quad must produce exactly 4 vertices");
  assert.equal(invMass.length, 4 * 3, "four inverse masses, four roots and four reaches");
  assert.deepEqual(Array.from(invMass.slice(4, 8)), [3,3,3,0]);
  assert.equal(invMass[11],0);
  assert.ok(Math.abs(invMass[8] - (2 * 1.035 + 0.00001)) < 0.00001);
  assert.ok(Math.abs(invMass[9] - (1 * 1.035 + 0.00001)) < 0.00001);
  assert.ok(Math.abs(invMass[10] - (1 * 1.035 + 0.00001)) < 0.00001);
  assert.equal(invMass[3], 0, "bone-pinned last vertex must have inverse mass 0");
  for (const v of [0, 1, 2]) assert.ok(invMass[v] > 0, `free vertex ${v} must have positive inverse mass`);

  // bind(1,1,0) through joint1 Rz90+(2,3,4), then identity modelMatrix -> (1,4,4).
  assert.equal(boneHasTargets(state), 1, "u-inertial hasTargets must be set for the valid bone pin");
  assert.deepEqual(boneVertex(boneLastTarget(state), 3), [1, 4, 4]);

  // Pose-only edit (in-place joint translation): live target update, no rebuild.
  joints[16 + 12] = 5;
  const buffersBeforePose = state.buffers.length;
  const destroyedBeforePose = state.destroyed.length;
  host.syncAndStep(enc, bundle, { sceneTime: 40 + 2 / 60 });
  assert.equal(state.buffers.length, buffersBeforePose, "pose-only joint edit must not allocate new GPU buffers");
  assert.equal(state.destroyed.length, destroyedBeforePose, "pose-only joint edit must not rebuild the solver");
  assert.deepEqual(boneVertex(boneLastTarget(state), 3), [4, 4, 4]);

  // Joint-index change (1 -> 0): structural rebuild, then the last vertex follows joint 0.
  bundle.deformables[0].bonePins[0].joint = 0;
  const buffersBeforeRebind = state.buffers.length;
  const destroyedBeforeRebind = state.destroyed.length;
  host.syncAndStep(enc, bundle, { sceneTime: 40 + 3 / 60 });
  host.syncAndStep(enc, bundle, { sceneTime: 40 + 4 / 60 });
  assert.ok(state.destroyed.length > destroyedBeforeRebind, "changing bonePin joint index must rebuild the solver");
  assert.ok(state.buffers.length > buffersBeforeRebind, "changing bonePin joint index must allocate replacement GPU buffers");
  const rebuiltInvMass = required(boneLastInvMass(state), "rebound inv-mass write must be recorded by the mock device");
  assert.equal(rebuiltInvMass[3], 0, "rebound last vertex must remain pinned (inverse mass 0)");
  for (const v of [0, 1, 2]) assert.ok(rebuiltInvMass[v] > 0, `free vertex ${v} must keep positive inverse mass after rebind`);
  // bind(1,1,0) through joint0 identity+(10,0,0), then identity modelMatrix -> (11,1,0).
  assert.deepEqual(boneVertex(boneLastTarget(state), 3), [11, 1, 0]);
  host.dispose();
});

test("world-baked indexed shells start at their rendered height and retain pin order", () => {
  const ctx = loadDeformableHostSandbox();
  const api = ctx.__gosx_scene3d_deformable_api;
  const build = api.buildClothMeshData;
  let initial: number[] = [];
  api.buildClothMeshData = (...args: unknown[]) => {
    initial = Array.from(args[0] as Float32Array);
    return build(...args);
  };
  const { device } = makeMockWebGPUDevice();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const positions = new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0,1]);
  const indices = [0,1,2, 1,3,2, 3,0,2, 0,3,1];
  const worldMeshPositions = new Float32Array(indices.flatMap(i => [positions[3*i], positions[3*i+1] + 2, positions[3*i+2]]));
  host.syncAndStep(device.createCommandEncoder(), {
    worldMeshPositions,
    meshObjects: [{ id: "arch", kind: "buffer", vertices: { positions, indices },
      _worldBakedBounds: true, vertexOffset: 0, vertexCount: indices.length,
      _worldBakedMatrix: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,2,0,1]),
      bounds: { minX: 0, minY: 2, minZ: 0, maxX: 1, maxY: 3, maxZ: 1 } }],
    deformables: [{ id: "shell", targetObjectId: "arch", kind: "shell", pinnedVertices: [0, 3] }],
  }, 1 / 60, {});
  host.dispose();
  assert.deepEqual(initial, [0,2,0, 1,2,0, 0,3,0, 0,2,1]);
});
function stubHostSystems(ctx: any) {
  const systems: any[] = [];
  ctx.__gosx_scene3d_deformable_api.createDeformableSystem = () => {
    const sys: any = {
      frames: [] as any[], copies: 0, loaded: [] as any[],
      step(_enc: any, frame: any) { sys.frames.push(frame); return true; },
      stats() { return { lastPassesEncoded: 2, lastDispatchesEncoded: 5 }; },
      copyPrevPositions() { sys.copies++; },
      setColliders() {}, loadWeights(p: any) { sys.loaded.push(p); }, resetWeights() {},
      dispose() {}, buffers() { return null; },
    };
    systems.push(sys);
    return sys;
  };
  return systems;
}
function stubBundle(modelA = "/models/a.mll", modelB = "/models/b.mll") {
  const mk = (id: string, tgt: string, m: string) => ({ id, targetObjectId: tgt, kind: "cloth", pinnedVertices: [0], solver: { optimizerModel: m, iterations: 1, substeps: 1 } });
  return {
    meshObjects: [
      { id: "a", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      { id: "b", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
    ],
    deformables: [mk("d1", "a", modelA), mk("d2", "b", modelB)],
  };
}

test("catchup stats sum all ticks, shared pass counts once per tick, finalTick flags, paused zero", () => {
  const { device } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const systems = stubHostSystems(ctx);
  const { s, mountNode } = makeRendererState(device);
  const runningSlot = { deformableTicks: 0 };
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  host.syncAndStep(enc, stubBundle(), 3 / 60, {}, runningSlot);
  assert.equal(systems.length, 2);
  for (const sys of systems) {
    assert.deepEqual(sys.frames.map((f: any) => f.tickIndex), [0, 1, 2]);
    assert.deepEqual(sys.frames.map((f: any) => f.finalTick), [false, false, true]);
    assert.equal(sys.copies, 1, "velocity snapshot once per frame");
  }
  assert.equal(host.stats.lastDispatchesEncoded, 30); // 2 systems * 5 * 3 ticks
  assert.equal(host.stats.lastPassesEncoded, 3); // shared pass once per tick * 3
  assert.equal(runningSlot.deformableTicks, 3); // once per tick across both systems
  // Paused: time scale 0 -> zero ticks, both counters cleared
  const pausedSlot = { deformableTicks: 0 };
  mountNode.__gosxScene3DDeformableTimeScale = 0;
  host.syncAndStep(enc, stubBundle(), 1 / 60, {}, pausedSlot);
  assert.equal(host.stats.lastDispatchesEncoded, 0);
  assert.equal(host.stats.lastPassesEncoded, 0);
  assert.equal(pausedSlot.deformableTicks, 0);
  assert.equal(runningSlot.deformableTicks, 3);
  host.dispose();
});

test("60 Hz displayDeltaMS follows sceneTime without creating time", () => {
  const { device } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const systems = stubHostSystems(ctx);
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const slot: any = { deformableTicks: 0, sceneTime: 10 };
  const bundle = stubBundle();

  host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS: 0 }, undefined, slot);
  assert.equal(slot.deformableTicks, 0);
  assert.deepEqual(systems.map((sys) => sys.frames.length), [0, 0]);

  const deltas = [16.6, 16.7, 16.7];
  for (let i = 0; i < 60; i++) {
    const beforeTicks = slot.deformableTicks;
    const beforeFrames = systems.map((sys) => sys.frames.length);
    const displayDeltaMS = deltas[i % deltas.length];
    slot.sceneTime += displayDeltaMS / 1000;
    host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS }, undefined, slot);
    assert.equal(slot.deformableTicks - beforeTicks, 1, `render ${i} ticks once`);
    assert.deepEqual(systems.map((sys, j) => sys.frames.length - beforeFrames[j]), [1, 1]);
  }
  assert.equal(slot.deformableTicks, 60);

  for (let i = 0; i < 10; i++) {
    const beforeTicks = slot.deformableTicks;
    const beforeFrames = systems.map((sys) => sys.frames.length);
    slot.sceneTime += 16.5 / 1000;
    host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS: 16.5 }, undefined, slot);
    assert.deepEqual(systems.map((sys, j) => sys.frames.length - beforeFrames[j]), [
      slot.deformableTicks - beforeTicks,
      slot.deformableTicks - beforeTicks,
    ]);
  }
  assert.equal(slot.deformableTicks, 69);
  const beforeTenTickFrames = systems.map((sys) => sys.frames.length);
  slot.sceneTime += 1.666666667 / 1000;
  host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS: 1.666666667 }, undefined, slot);
  assert.equal(slot.deformableTicks, 70);
  assert.deepEqual(systems.map((sys, j) => sys.frames.length - beforeTenTickFrames[j]), [1, 1]);

  const beforeFrozen = slot.deformableTicks;
  const frozenFrames = systems.map((sys) => sys.frames.length);
  host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS: 0 }, undefined, slot);
  assert.equal(slot.deformableTicks, beforeFrozen);
  assert.deepEqual(systems.map((sys, j) => sys.frames.length - frozenFrames[j]), [0, 0]);

  const beforeThirtyHz = slot.deformableTicks;
  const thirtyHzFrames = systems.map((sys) => sys.frames.length);
  slot.sceneTime += 1 / 30;
  host.syncAndStep(enc, bundle, { sceneTime: slot.sceneTime, displayDeltaMS: 1000 / 30 }, undefined, slot);
  assert.equal(slot.deformableTicks - beforeThirtyHz, 2);
  assert.deepEqual(systems.map((sys, j) => sys.frames.length - thirtyHzFrames[j]), [2, 2]);
  host.dispose();
});

test("deferred weights fetch: dedup, A->B->A, abort on dispose with no late warn/load", async () => {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const warned: unknown[][] = [];
  let rejectFetch: ((e: any) => void) | null = null;
  const fetchMock: ModelFetch = (url, opts) => {
    calls.push(url);
    if (opts?.signal) signals.push(opts.signal);
    return new Promise((_res, rej) => { rejectFetch = rej; });
  };
  const { device } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...a: unknown[]) => warned.push(a) });
  const systems = stubHostSystems(ctx);
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const bA = stubBundle("/models/a.mll", "/models/a.mll");
  host.syncAndStep(enc, bA, 1 / 60, {});
  host.syncAndStep(enc, bA, 1 / 60, {});
  assert.deepEqual(calls, ["/models/a.mll"], "dedup same URL");
  const bB = stubBundle("/models/b.mll", "/models/b.mll");
  host.syncAndStep(enc, bB, 1 / 60, {});
  host.syncAndStep(enc, bA, 1 / 60, {});
  assert.deepEqual(calls, ["/models/a.mll", "/models/b.mll"], "A->B->A reuses cached A, no refetch");
  assert.ok(signals.length >= 2 && signals.every((sg) => sg instanceof AbortSignal));
  host.dispose();
  assert.ok(signals.every((sg) => sg.aborted), "dispose aborts in-flight fetches");
  if (rejectFetch) (rejectFetch as any)(new Error("AbortError"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(warned.length, 0, "no late warning after dispose");
  assert.ok(systems.every((sys: any) => sys.loaded.length === 0), "no late loadWeights after dispose");
});

const ATTR = "data-gosx-deformable-optimizer";
function optBundle(waitA: boolean, waitB: boolean, urlA = "/models/opt-a.mll", urlB = "/models/opt-b.mll") {
  const b: any = stubBundle(urlA, urlB);
  b.deformables[0].solver.waitForOptimizer = waitA;
  b.deformables[1].solver.waitForOptimizer = waitB;
  return b;
}

test("waitForOptimizer deferred success: no fallback step while loading, trained after hot-swap, no repeated attr writes", async () => {
  let resolveFetch: ((v: any) => void) | null = null;
  const fetchMock: ModelFetch = (_url) => new Promise((res) => { resolveFetch = res; });
  const clock = { t: 1000 };
  const ctx = loadDeformableHostSandbox({ fetchMock, nowMock: () => clock.t });
  ctx.__gosx_scene3d_deformable_api.parseNeDOMLL = () => ({ parsed: 1 });
  const systems = stubHostSystems(ctx);
  const { device } = makeMockWebGPUDevice();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const bundle = optBundle(true, true, "/models/opt.mll", "/models/opt.mll");
  host.syncAndStep(enc, bundle, 1 / 60, {});
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(mountNode.getAttribute(ATTR), "loading");
  assert.equal(mountNode.attrWrites, 1, "no repeated attribute writes while status unchanged");
  assert.ok(systems.every((sys: any) => sys.frames.length === 0), "waiting systems must not step (no fallback sim)");
  assert.equal(host.stats.steps, 0);
  assert.equal(host.stats.lastDispatchesEncoded, 0);
  resolveFetch!({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(systems.every((sys: any) => sys.loaded.length === 1), "late success hot-swaps weights");
  assert.equal(mountNode.getAttribute(ATTR), "trained");
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.ok(systems.every((sys: any) => sys.frames.length === 1), "trained systems step with no catch-up burst");
  assert.equal(host.stats.steps, 1);
  host.dispose();
  assert.equal(mountNode.getAttribute(ATTR), null, "dispose clears stale attribute");
});

test("waitForOptimizer fetch failure: fallback steps resume, warn once, no-opt-in stays attribute-free", async () => {
  const warned: unknown[][] = [];
  const fetchMock: ModelFetch = () => Promise.reject(new Error("boom"));
  const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...a: unknown[]) => warned.push(a), nowMock: () => 0 });
  const systems = stubHostSystems(ctx);
  const { device, state } = makeMockWebGPUDevice();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  host.syncAndStep(enc, optBundle(true, false, "/models/opt-a.mll", ""), 1 / 60, {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mountNode.getAttribute(ATTR), "fallback");
  host.syncAndStep(enc, optBundle(true, false, "/models/opt-a.mll", ""), 1 / 60, {});
  host.syncAndStep(enc, optBundle(true, false, "/models/opt-a.mll", ""), 1 / 60, {});
  assert.ok(systems[0].frames.length >= 1, "failed fetch releases waiting system to fallback stepping");
  assert.equal(warned.length, 1, "failure warned exactly once");
  assert.equal(state.mapAsyncCalls, 0);
  host.dispose();
  assert.equal(mountNode.getAttribute(ATTR), null);
  // No opt-ins at all: ordinary default behavior, attribute never written.
  const ctx2 = loadDeformableHostSandbox({ fetchMock, nowMock: () => 0 });
  stubHostSystems(ctx2);
  const m2 = makeRendererState(device);
  const host2 = createHost(ctx2, m2.s);
  host2.syncAndStep(enc, stubBundle(), 1 / 60, {});
  assert.equal(m2.mountNode.getAttribute(ATTR), null);
  assert.equal(m2.mountNode.attrWrites, 0);
  host2.dispose();
});

test("waitForOptimizer multi-entry isolation and 8s cap: opted-in waits, other steps, timeout falls back warn-once", async () => {
  const warned: unknown[][] = [];
  const clock = { t: 0 };
  const fetchMock: ModelFetch = () => new Promise(() => {});
  const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...a: unknown[]) => warned.push(a), nowMock: () => clock.t });
  const systems = stubHostSystems(ctx);
  const { device, state } = makeMockWebGPUDevice();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const bundle = optBundle(true, false, "/models/opt-a.mll", "");
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(mountNode.getAttribute(ATTR), "loading");
  assert.equal(systems[0].frames.length, 0, "waiting entry isolated in stepQueue");
  assert.ok(systems[1].frames.length >= 1, "non-opted entry keeps stepping");
  const framesB = systems[1].frames.length;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(systems[0].frames.length, 0);
  assert.ok(systems[1].frames.length > framesB);
  assert.equal(mountNode.attrWrites, 1);
  clock.t = 8001;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(mountNode.getAttribute(ATTR), "fallback", "8s cap releases to fallback");
  assert.ok(systems[0].frames.length >= 1, "timed-out entry steps fallback same frame");
  assert.equal(warned.length, 1, "timeout warned once");
  const writes = mountNode.attrWrites;
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.equal(warned.length, 1);
  assert.equal(mountNode.attrWrites, writes, "no repeated writes after fallback");
  assert.equal(state.mapAsyncCalls, 0);
  host.dispose();
  assert.equal(mountNode.getAttribute(ATTR), null);
});

test("explicit gd mode never waits or requests model: new entries and updates ignore waitForOptimizer", async () => {
  const calls: string[] = [];
  const fetchMock: ModelFetch = (url: string) => { calls.push(url); return new Promise(() => {}); };
  const ctx = loadDeformableHostSandbox({ fetchMock, nowMock: () => 0 });
  const systems = stubHostSystems(ctx);
  const { device } = makeMockWebGPUDevice();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();
  const bundle: any = optBundle(true, true, "/models/gd-a.mll", "/models/gd-b.mll");
  bundle.deformables[0].solver.mode = "gd";
  bundle.deformables[1].solver.solverMode = "gd";
  host.syncAndStep(enc, bundle, 1 / 60, {});
  host.syncAndStep(enc, bundle, 1 / 60, {});
  assert.deepEqual(calls, [], "gd entries must not request optimizer model");
  assert.equal(mountNode.getAttribute(ATTR), null, "gd entries must not wait (loading attr)");
  assert.equal(mountNode.attrWrites, 0);
  assert.ok(systems.every((sys: any) => sys.frames.length >= 1), "gd entries step immediately despite waitForOptimizer");
  assert.ok(systems.every((sys: any) => sys.loaded.length === 0), "gd entries never load weights");
  // Update path: change model URLs (same structural key) with wait still true.
  const framesBefore = systems.map((sys: any) => sys.frames.length);
  const updated: any = optBundle(true, true, "/models/gd-a2.mll", "/models/gd-b2.mll");
  updated.deformables[0].solver.mode = "gd";
  updated.deformables[1].solver.solverMode = "gd";
  // entry keys derive from def ids/targets; keep ids from stubBundle (d1/d2, a/b)
  host.syncAndStep(enc, updated, 1 / 60, {});
  assert.deepEqual(calls, [], "gd updates must not request optimizer model");
  assert.equal(mountNode.getAttribute(ATTR), null, "gd updates must not wait");
  assert.ok(systems.every((sys: any, i: number) => sys.frames.length > framesBefore[i]), "gd updates keep stepping");
  assert.ok(systems.every((sys: any) => sys.loaded.length === 0));
  host.dispose();
});

test("host loads real Eos v4 q8 checkpoints cleanly, reports modelArch/latentDim, and infers latent dim from model URL", async () => {
  const modelsDir = path.join(REPO_ROOT, "examples/gosx-docs/public/models");
  const cases = [
    { file: "eos-nedo-v4-96-q8.mll", url: "/models/eos-nedo-v4-96-q8.mll", modelArch: "nedo_v4", latentDim: 96 },
    { file: "eos-nedo-v4-32-q8.mll", url: "/models/eos-nedo-v4-32-q8.mll", modelArch: "nedo_v4", latentDim: 32 },
  ];
  const readCheckpoint = (file: string) => {
    const bytes = fs.readFileSync(path.join(modelsDir, file));
    assert.ok(bytes.byteLength > 0, `${file} must exist and be non-empty`);
    return bytes;
  };

  // The sealed parser alone must identify each real checkpoint's arch/width.
  {
    const ctx = loadDeformableHostSandbox();
    const api = ctx.__gosx_scene3d_deformable_api;
    for (const c of cases) {
      const bytes = readCheckpoint(c.file);
      const parsed = api.parseNeDOMLL(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      assert.equal(parsed.config.arch, c.modelArch, `${c.file} arch`);
      assert.equal(parsed.config.latent_dim, c.latentDim, `${c.file} latent_dim`);
    }
  }

  const mkBundle = (url: string) => ({
    materials: [{ color: "#b8222a", roughness: 0.78, sheen: 0.35, sheenRoughness: 0.45 }],
    meshObjects: [
      { id: "banner", kind: "plane", materialIndex: 0, castShadow: true, receiveShadow: true, bounds: { minX: -1, minY: 0.5, minZ: 0, maxX: 1, maxY: 2.5, maxZ: 0.01 } },
    ],
    deformables: [
      {
        id: "banner-cloth",
        targetObjectId: "banner",
        kind: "cloth",
        pinnedVertices: [0, 20],
        solver: { optimizerModel: url, iterations: 2, substeps: 1, collisionMode: "dat" },
        material: { density: 220, mu: 500, lambda: 900, bendingStiffness: 0.08, friction: 0.4 },
      },
    ],
  });

  for (const c of cases) {
    const bytes = readCheckpoint(c.file);
    const fetchCalls: string[] = [];
    const warned: string[] = [];
    const fetchMock: ModelFetch = (url: string) => {
      fetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      });
    };
    const { device, state } = makeMockWebGPUDevice();
    const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...args: unknown[]) => warned.push(args.join(" ")) });
    const { s } = makeRendererState(device);
    const host = createHost(ctx, s);
    const encoder = device.createCommandEncoder({ label: "eos-checkpoint-frame" });
    const bundle = mkBundle(c.url);

    let active = host.syncAndStep(encoder, bundle, 1 / 60, {});
    // Fetch/parse/load settle asynchronously; keep stepping until the loaded
    // weights have been applied and reported by a post-load step.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (host.stats.weightsLoaded >= 1 && host.stats.lastModelArch === c.modelArch) break;
      await new Promise((r) => setTimeout(r, 10));
      active = host.syncAndStep(encoder, bundle, 1 / 60, {});
    }

    assert.deepEqual(fetchCalls, [c.url], `${c.file} must be fetched once`);
    assert.deepEqual(warned, [], `${c.file} must load without warnings`);
    assert.equal(host.stats.weightsFailed, 0, `${c.file} must not record a weight failure`);
    assert.ok(host.stats.weightsLoaded >= 1, `${c.file} must be applied via loadWeights`);
    assert.equal(host.stats.lastModelArch, c.modelArch, `${c.file} modelArch`);
    assert.equal(host.stats.lastLatentDim, c.latentDim, `${c.file} latentDim`);
    assert.equal(active, 1);
    assert.equal(host.hasActive(), true);
    assert.equal(state.mapAsyncCalls, 0);
    host.dispose();
  }

  // URL-based latent dim inference: explicit 32/128 tokens in the model URL
  // win, otherwise the 96 default applies. Captured from the create options
  // the host hands to createDeformableSystem (stub system, fetch left pending).
  const urlCases = [
    { url: "/models/eos-nedo-v4-32-q8.mll", latentDim: 32 },
    { url: "/models/eos-nedo-v4-96-q8.mll", latentDim: 96 },
    { url: "/models/eos-nedo-v4-128-q8.mll", latentDim: 128 },
  ];
  for (const c of urlCases) {
    const fetchMock: ModelFetch = () => new Promise(() => {});
    const ctx = loadDeformableHostSandbox({ fetchMock });
    const createdOpts: any[] = [];
    const api: any = ctx.__gosx_scene3d_deformable_api;
    api.createDeformableSystem = (_device: unknown, _meshData: unknown, opts: any) => {
      createdOpts.push(opts);
      const sys: any = {
        frames: [] as any[], copies: 0, loaded: [] as any[],
        step(_enc: any, frame: any) { sys.frames.push(frame); return true; },
        stats() { return { lastPassesEncoded: 2, lastDispatchesEncoded: 5 }; },
        copyPrevPositions() { sys.copies++; },
        setColliders() {}, loadWeights(p: any) { sys.loaded.push(p); }, resetWeights() {},
        dispose() {}, buffers() { return null; },
      };
      return sys;
    };
    const { device } = makeMockWebGPUDevice();
    const { s } = makeRendererState(device);
    const host = createHost(ctx, s);
    const encoder = device.createCommandEncoder();
    host.syncAndStep(encoder, mkBundle(c.url), 1 / 60, {});
    assert.equal(createdOpts.length, 1, `${c.url} must create exactly one system`);
    assert.equal(createdOpts[0].latentDim, c.latentDim, `${c.url} must infer latentDim ${c.latentDim}`);
    host.dispose();
  }
});
