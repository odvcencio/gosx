import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");
const ts = require(path.join(ROOT, "client/runtime/node_modules/typescript"));

function transpile(relPath: string) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

interface MockTexture {
  id: number; desc: Partial<GPUTextureDescriptor>; destroyed: boolean;
  createView(v?: GPUTextureViewDescriptor): object; destroy(): void;
}
interface RecordedComputePass {
  label?: string; dispatches: [x: number, y?: number, z?: number][]; indirectDispatches: { buf: object; offset: number }[]; ended: boolean;
}
interface RecordedRenderPass {
  label?: string; draws: (number | undefined)[][]; indirectDraws: { buf: object; off: number }[]; ended: boolean;
}
interface MockState {
  shaderModules: { code: string }[]; computePipelines: object[]; renderPipelines: object[]; bindGroups: object[];
  buffers: { destroyed: boolean }[]; textures: MockTexture[];
  computePasses: RecordedComputePass[]; renderPasses: RecordedRenderPass[]; submits: object[][];
}

function makeMockWebGPU() {
  let seq = 0;
  const state: MockState = {
    shaderModules: [],
    computePipelines: [],
    renderPipelines: [],
    buffers: [],
    textures: [],
    bindGroups: [],
    computePasses: [],
    renderPasses: [],
    submits: [],
  };

  const device = checkGPUBindings({
    features: new Set(),
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 2048 },
    queue: {
      writeBuffer() {},
      submit(cbs: object[]) { state.submits.push(cbs); },
    },
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      const m = { id: ++seq, desc, code: desc.code };
      state.shaderModules.push(m);
      return m;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const p = { id: ++seq, desc, getBindGroupLayout(i: number) { return { pipelineId: p.id, group: i }; } };
      state.computePipelines.push(p);
      return p;
    },
    async createComputePipelineAsync(desc: GPUComputePipelineDescriptor) {
      return device.createComputePipeline(desc);
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor) {
      const p = { id: ++seq, desc, getBindGroupLayout(i: number) { return { pipelineId: p.id, group: i }; } };
      state.renderPipelines.push(p);
      return p;
    },
    async createRenderPipelineAsync(desc: GPURenderPipelineDescriptor) {
      return device.createRenderPipeline(desc);
    },
    createBuffer(desc: GPUBufferDescriptor) {
      const b = { id: ++seq, size: desc.size, usage: desc.usage, desc, destroyed: false, destroy() { this.destroyed = true; } };
      state.buffers.push(b);
      return b;
    },
    createTexture(desc: Partial<GPUTextureDescriptor>) {
      const t = {
        id: ++seq,
        desc,
        destroyed: false,
        createView(v?: GPUTextureViewDescriptor) { return { textureId: t.id, viewDesc: v || {} }; },
        destroy() { this.destroyed = true; },
      };
      state.textures.push(t);
      return t;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      const bg = { id: ++seq, desc };
      state.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      return {
        id: ++seq,
        desc,
        beginComputePass(passDesc: { label?: string } = {}) {
          const rec: RecordedComputePass = { label: passDesc.label, dispatches: [], indirectDispatches: [], ended: false };
          state.computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x: number, y?: number, z?: number) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: object, offset: number) { rec.indirectDispatches.push({ buf, offset }); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(passDesc: { label?: string } = {}) {
          const rec: RecordedRenderPass = { label: passDesc.label, draws: [], indirectDraws: [], ended: false };
          state.renderPasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            draw(vc: number, ic?: number, fv?: number, fi?: number) { rec.draws.push([vc, ic, fv, fi]); },
            drawIndirect(buf: object, off: number) { rec.indirectDraws.push({ buf, off }); },
            end() { rec.ended = true; },
          };
        },
        copyTextureToTexture() {},
        finish() { return { ok: true }; },
      };
    },
  });
  return { device, state };
}

function makeSandbox(extra: Context = {}) {
  const sandbox: Context = {
    console, Math, Number, Object, Array, String, Boolean, BigInt, Map, Set, WeakMap, WeakSet, JSON, Error, Promise, Date,
    ArrayBuffer, DataView, Uint8Array, Uint32Array, Int32Array, Float32Array, Float64Array, TextDecoder, TextEncoder,
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    crypto: globalThis.crypto,
    ...extra,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return vm.createContext(sandbox);
}

test("Live Elio VFX: stepAndRenderVFX drives compute spawn/sim/compaction, 3D fluid advection, XPBD cloth, and billboard+ribbon rendering", () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/elio-vfx.ts"), ctx, { filename: "elio-vfx.ts" });
  const api = ctx.window.__gosx_scene3d_elio_vfx_api;
  assert.equal(typeof api.stepAndRenderVFX, "function");

  const { device, state } = makeMockWebGPU();
  const owner = {};

  // Disabled / unconfigured scene returns inactive without GPU work
  const idle = api.stepAndRenderVFX({ device, encoder: device.createCommandEncoder(), owner });
  assert.equal(idle.active, false);
  assert.equal(state.computePasses.length, 0);

  // Active VFX scene runs compute + fluid advection + XPBD cloth + billboard & ribbon render
  const encoder = device.createCommandEncoder({ label: "frame" });
  const colorView = { id: "hdr-color" };
  const res = api.stepAndRenderVFX({
    device,
    encoder,
    owner,
    colorView,
    environment: { elioVFX: { maxParticles: 512, ribbonSegments: 64, clothVertices: 32, clothConstraints: 64, clothSubsteps: 2, emitCount: 48 } },
    camera: { x: 1, y: 3, z: 8 },
    dt: 1 / 60,
    time: 0.5,
  });

  assert.equal(res.active, true);
  assert.equal(res.stepped, true);
  assert.equal(res.rendered, true);
  assert.equal(res.fluidAdvected, true);
  assert.equal(res.clothSimulated, true);
  assert.equal(res.ribbonRendered, true);
  assert.equal(res.indirectDraws, 2);
  assert.ok(state.computePasses.some((p) => p.label!.includes("fluid-advect")));
  assert.ok(state.computePasses.some((p) => p.label!.includes("cloth-solve-0")));
  assert.equal(state.renderPasses.length, 1);
  assert.equal(state.renderPasses[0].indirectDraws.length, 2, "billboards + camera-facing ribbons rendered via drawIndirect");
  assert.match(state.shaderModules.map((m) => m.code).join("\n"), /cross\(toCam, tangent\)/);

  api.stepAndRenderVFX({ device, owner, dispose: true });
  assert.ok(state.buffers.every((b) => b.destroyed));
  assert.ok(state.textures.every((t) => t.destroyed));
});

interface SynthMaterial {
  elioRecipe: object;
  _elioSynthTextures?: { mipLevelCount: number; albedo: MockTexture; normal: MockTexture; orm: MockTexture };
}

test("Live Elio Synth: ensureSynthesizedMaterials generates mipmapped albedo/normal/ORM textures, caches by content hash, and evicts/disposes cleanly", () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/elio-synth.ts"), ctx, { filename: "elio-synth.ts" });
  const api = ctx.window.__gosx_scene3d_elio_synth_api;
  assert.equal(typeof api.ensureSynthesizedMaterials, "function");

  const { device, state } = makeMockWebGPU();
  const makeRecipe = (name: string, seed: number) => ({
    name,
    resolution: [64, 64],
    seed,
    tileable: true,
    nodes: [
      { id: "h", op: "fbm", scale: 4, octaves: 4 },
      { id: "c", op: "color_ramp", inputs: ["h"], stops: [{ pos: 0, color: [0.1, 0.1, 0.1, 1] }, { pos: 1, color: [0.8, 0.7, 0.6, 1] }] },
    ],
    outputs: { heightNode: "h", albedoNode: "c", normalStrength: 2.0 },
  });

  const matA: SynthMaterial = { elioRecipe: makeRecipe("basalt", 11) };
  const matB: SynthMaterial = { elioRecipe: makeRecipe("sandstone", 22) };
  const owner = {};

  const first = api.ensureSynthesizedMaterials({
    device,
    owner,
    materials: [matA, matB],
    maxCacheEntries: 2,
  });
  assert.equal(first.active, true);
  assert.equal(first.synthesized, 2);
  assert.equal(first.cacheHits, 0);
  assert.ok(matA._elioSynthTextures);
  assert.equal(matA._elioSynthTextures.mipLevelCount, 7, "64x64 texture builds 7 mip levels");
  assert.equal(matA._elioSynthTextures.albedo.desc.mipLevelCount, 7);
  assert.equal(matA._elioSynthTextures.normal.desc.mipLevelCount, 7);
  assert.equal(matA._elioSynthTextures.orm.desc.mipLevelCount, 7);

  // Repeat call hits GPU texture cache without dispatching extra compute passes
  const passCountAfterFirst = state.computePasses.length;
  const second = api.ensureSynthesizedMaterials({ device, owner, materials: [matA] });
  assert.equal(second.cacheHits, 1);
  assert.equal(second.synthesized, 0);
  assert.equal(state.computePasses.length, passCountAfterFirst);

  // Adding a 3rd recipe with maxCacheEntries=2 evicts LRU entry ("sandstone") and destroys its textures
  const matC: SynthMaterial = { elioRecipe: makeRecipe("copper", 33) };
  const third = api.ensureSynthesizedMaterials({ device, owner, materials: [matC], maxCacheEntries: 2 });
  assert.equal(third.stats.evictions, 1);
  assert.equal(third.stats.cacheEntries, 2);
  assert.equal(matB._elioSynthTextures!.albedo.destroyed, true);
  assert.equal(matA._elioSynthTextures.albedo.destroyed, false);

  api.ensureSynthesizedMaterials({ device, owner, dispose: true });
  assert.ok(state.textures.every((t) => t.destroyed));
  assert.ok(state.buffers.every((b) => b.destroyed));
});

test("Live 16km Floating Origin & World Stream: rebaseFrame shifts origin with hysteresis, stabilizes 16km shadow cascades, selects HLOD/impostors, and evicts far cells", async () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/floating-origin.ts"), ctx, { filename: "floating-origin.ts" });
  vm.runInContext(transpile("client/runtime/scene3d/world-stream.ts"), ctx, { filename: "world-stream.ts" });

  const foApi = ctx.window.__gosx_scene3d_floating_origin_api;
  const wsApi = ctx.window.__gosx_scene3d_world_stream_api;
  assert.equal(typeof foApi.rebaseFrame, "function");
  assert.equal(typeof wsApi.rebaseFrame, "function");

  const manifest = {
    schemaVersion: 1,
    cellSize: 512,
    loadRadius: 1200,
    unloadRadius: 1500,
    hlodDistance: 350,
    impostorDistance: 800,
    worldMin: [0, 0, 0],
    worldMax: [20000, 100, 20000],
    totalObjects: 2,
    totalTriangles: 1000,
    totalBytes: 2048,
    digestHex: "abcd",
    cells: [
      {
        key: "0,0,0",
        coord: { x: 0, y: 0, z: 0 },
        origin: [0, 0, 0],
        center: [256, 0, 256],
        boundsMin: [0, 0, 0],
        boundsMax: [512, 20, 512],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 1024,
        priority: 1,
        objects: [],
      },
      {
        key: "31,0,31",
        coord: { x: 31, y: 0, z: 31 },
        origin: [15872, 0, 15872],
        center: [16128, 0, 16128],
        boundsMin: [15872, 0, 15872],
        boundsMax: [16384, 20, 16384],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 1024,
        priority: 1,
        objects: [],
      },
      {
        key: "32,0,31",
        coord: { x: 32, y: 0, z: 31 },
        origin: [16384, 0, 15872],
        center: [16640, 0, 16128],
        boundsMin: [16384, 0, 15872],
        boundsMax: [16896, 20, 16384],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 1024,
        priority: 1,
        objects: [],
      },
      {
        key: "33,0,31",
        coord: { x: 33, y: 0, z: 31 },
        origin: [16896, 0, 15872],
        center: [17152, 0, 16128],
        boundsMin: [16896, 0, 15872],
        boundsMax: [17408, 20, 16384],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 1024,
        priority: 1,
        objects: [],
      },
    ],
  };

  const grid = wsApi.createOctahedralGrid({ mode: "hemisphere", gridSize: 8, atlasSize: 1024 });
  const owner = {};

  // Frame 1 near 0,0,0 loads cell 0,0,0
  const r1 = foApi.rebaseFrame({
    owner,
    originConfig: { cellSize: 512, shiftThreshold: 512, hysteresis: 64, snapToCell: true },
    cameraPosition: [100, 10, 100],
    manifest,
    impostorGrid: grid,
  });
  await r1.worldStream.streamPromise;
  assert.equal(r1.worldStream.controller.getCellState("0,0,0").state, "resident");

  // Frame 2 jumps to 16km: shifts origin, rebases objects/instances with sub-mm accuracy, stabilizes shadow cascade, evicts 0,0,0, and selects impostor LOD for 33,0,31
  const r2 = foApi.rebaseFrame({
    owner,
    cameraPosition: [16005.125, 12.5, 16010.25],
    cameraRotation: [-0.2, 0.3, 0],
    objects: [{ id: "ship", worldPosition: [16010.125, 12.5, 16015.25] }],
    instances: [{ id: "buoy", cellRelative: { cell: [31, 0, 31], offset: [138.125, 0, 143.25] } }],
    cellOffsetRecords: [{ position: [16010.125, 12.5, 16015.25], flags: 7, radius: 3 }],
    shadowCascades: [{ lightDir: [0.3, -0.9, 0.3], cascadeNear: 0.1, cascadeFar: 64, shadowSize: 1024 }],
    impostorGrid: grid,
    impostorObjects: [{ id: "far-island", worldPosition: [17152, 0, 16128] }],
  });

  assert.equal(r2.shifted, true);
  assert.ok(Math.abs(r2.rebasedObjects[0].cameraRelativePosition[0] - 5.0) < 1e-4);
  assert.ok(Math.abs(r2.rebasedInstances[0].cameraRelativePosition[0] - 5.0) < 1e-4);
  assert.equal(r2.packedCellOffsets.byteLength, 32);
  assert.equal(r2.shadowMatrices.length, 1);
  assert.ok(r2.worldStream.evicted.includes("0,0,0"), "far cell evicted synchronously");
  assert.ok(r2.worldStream.hlodCells.includes("32,0,31"));
  assert.ok(r2.worldStream.impostorCells.includes("33,0,31"));
  assert.ok(r2.worldStream.impostorSelections.some((s: { id: string }) => s.id === "far-island"));
  assert.ok(r2.worldStream.impostorSelections.some((s: { id: string }) => s.id === "33,0,31"));
  await r2.worldStream.streamPromise;

  foApi.rebaseFrame({ owner, dispose: true });
});

test("Live Pipeline IDB Cache: recordPipelines and warmFromCache persist/restore manifests in IDB and fall back to memory when IDB is absent", async () => {
  // 1. Absent IDB -> graceful in-memory fallback without throwing
  const noopCtx = makeSandbox({ indexedDB: undefined });
  vm.runInContext(transpile("client/runtime/scene3d/pipeline-idb-cache.ts"), noopCtx, { filename: "pipeline-idb-cache.ts" });
  const noopApi = noopCtx.window.__gosx_scene3d_pipeline_idb_cache_api;
  const noopRec = await noopApi.recordPipelines("boot", [{ label: "tri", wgsl: "fn main() {}" }]);
  assert.equal(noopRec.backend, "memory");
  assert.equal(noopRec.persisted, true);
  const { device: noopDev } = makeMockWebGPU();
  const noopWarm = await noopApi.warmFromCache(noopDev, "boot");
  assert.equal(noopWarm.backend, "memory");
  assert.equal(noopWarm.found, true);
  assert.equal(noopWarm.warmed, 1);

  // 2. With IndexedDB -> persists warmup manifest and restores shader modules + render/compute pipelines across cache instances
  const dbStore = new Map();
  type FakeHandler = ((event: { target: object }) => void) | null;
  interface FakeRequest {
    result: unknown; error?: unknown; onsuccess: FakeHandler; onerror: FakeHandler; onupgradeneeded?: FakeHandler; onblocked?: FakeHandler;
  }
  const fakeIDB = {
    open(name: string, version = 1) {
      const req: FakeRequest = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        let dbState = dbStore.get(name);
        const oldVer = dbState ? dbState.version : 0;
        if (!dbState) { dbState = { version, stores: new Map() }; dbStore.set(name, dbState); }
        const handle = {
          objectStoreNames: { contains: (s: string) => dbState.stores.has(s) },
          createObjectStore(s: string, o: { keyPath?: string }) {
            const st = { keyPath: o.keyPath || "key", rows: new Map() };
            dbState.stores.set(s, st);
            return { createIndex() {} };
          },
          deleteObjectStore(s: string) { dbState.stores.delete(s); },
          transaction(s: string) {
            const tx: { oncomplete: FakeHandler; onerror: FakeHandler; onabort: FakeHandler; objectStore(n: string): object } = {
              oncomplete: null, onerror: null, onabort: null,
              objectStore(n: string) {
                const st = dbState.stores.get(n || s);
                return {
                  get(k: IDBValidKey) { const r: FakeRequest = { result: undefined, onsuccess: null, onerror: null }; queueMicrotask(() => { r.result = st.rows.get(k); r.onsuccess?.({ target: r }); }); return r; },
                  getAll() { const r: FakeRequest = { result: undefined, onsuccess: null, onerror: null }; queueMicrotask(() => { r.result = Array.from(st.rows.values()); r.onsuccess?.({ target: r }); }); return r; },
                  put(v: Record<string, IDBValidKey>) { const r: FakeRequest = { result: undefined, onsuccess: null, onerror: null }; st.rows.set(v[st.keyPath], structuredClone(v)); queueMicrotask(() => { r.result = v[st.keyPath]; r.onsuccess?.({ target: r }); }); return r; },
                  delete(k: IDBValidKey) { const r: FakeRequest = { result: undefined, onsuccess: null, onerror: null }; st.rows.delete(k); queueMicrotask(() => r.onsuccess?.({ target: r })); return r; },
                  clear() { const r: FakeRequest = { result: undefined, onsuccess: null, onerror: null }; st.rows.clear(); queueMicrotask(() => r.onsuccess?.({ target: r })); return r; },
                };
              },
            };
            setTimeout(() => tx.oncomplete?.({ target: tx }), 0);
            return tx;
          },
          close() {},
        };
        if (version > oldVer) { dbState.version = version; req.result = handle; req.onupgradeneeded?.({ target: req }); }
        req.result = handle;
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  const idbCtx = makeSandbox({ indexedDB: fakeIDB });
  vm.runInContext(transpile("client/runtime/scene3d/pipeline-idb-cache.ts"), idbCtx, { filename: "pipeline-idb-cache.ts" });
  const idbApi = idbCtx.window.__gosx_scene3d_pipeline_idb_cache_api;

  const recRes = await idbApi.recordPipelines("lazy-main", [
    {
      kind: "render-pipeline",
      label: "pbr-mesh",
      wgslSources: {
        vertex: "@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0.0); }",
        fragment: "@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }",
      },
      descriptor: { label: "pbr-mesh", primitive: { topology: "triangle-list" } },
    },
    {
      kind: "compute-pipeline",
      label: "cull-cs",
      wgslSources: { compute: "@compute @workgroup_size(64) fn main() {}" },
      descriptor: { label: "cull-cs" },
    },
  ]);
  assert.equal(recRes.backend, "indexeddb");
  assert.equal(recRes.recorded, 2);
  assert.equal(recRes.persisted, true);

  // Fresh cache instance on a fresh WebGPU device restores pipelines from IDB manifest
  const freshCache = idbApi.createCache({ indexedDBFactory: fakeIDB });
  const { device: dev2, state: devState2 } = makeMockWebGPU();
  const warmRes = await idbApi.warmFromCache(dev2, "lazy-main", { cache: freshCache });
  assert.equal(warmRes.found, true);
  assert.equal(warmRes.cacheHit, true);
  assert.equal(warmRes.pipelines.length, 2);
  assert.equal(devState2.renderPipelines.length, 1);
  assert.equal(devState2.computePipelines.length, 1);
  assert.equal(devState2.shaderModules.length, 3);
  freshCache.close();
});

test("Live Elio VFX: unset switches stay off, and a changed capacity makes a new system", () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/elio-vfx.ts"), ctx, { filename: "elio-vfx.ts" });
  const api = ctx.window.__gosx_scene3d_elio_vfx_api;
  const { device, state } = makeMockWebGPU();
  const owner = {};
  const step = (config: object) => api.stepAndRenderVFX({ device, owner, colorView: { id: "c" }, dt: 1 / 60, environment: { elioVFX: config } });

  const plain = step({ enabled: true });
  assert.equal(plain.ribbonRendered, false);
  assert.equal(plain.clothSimulated, false);
  assert.equal(plain.indirectDraws, 1);
  assert.equal(plain.stats.maxParticles, 4096);
  assert.equal(step({ enabled: true }).system, plain.system);

  const bigger = step({ enabled: true, maxParticles: 8192 });
  assert.notEqual(bigger.system, plain.system);
  assert.equal(bigger.stats.maxParticles, 8192);
  assert.equal(plain.system.stats().disposed, true);

  const full = step({ enabled: true, ribbonTrails: true, xpbdCloth: true, cloth: { columns: 4, rows: 3 } });
  assert.equal(full.ribbonRendered, true);
  assert.equal(full.stats.clothVertices, 12);
  assert.ok(state.computePasses.some((p) => p.label!.includes("cloth-solve-7")));

  // The birth rate is per second, so half the frame time gives half as many.
  const born: number[] = [];
  device.queue.writeBuffer = (...args: [buffer?: object, offset?: number, data?: ArrayBuffer]) => { if (args[2]?.byteLength === 320) born.push(new Float32Array(args[2])[2]!); };
  for (const [rate, dt] of [[undefined, 1 / 60], [undefined, 1 / 120], [120, 1 / 30]] as const) {
    api.stepAndRenderVFX({ device, owner: {}, colorView: { id: "c" }, dt, environment: { elioVFX: { enabled: true, rate } } });
  }
  assert.deepEqual(born, [64, 32, 4]);

  // A floor quad, wound upward: cells above are outside, cells below inside.
  const field = api.meshDistanceField({
    meshObjects: [{ vertexOffset: 0, vertexCount: 6 }],
    worldMeshPositions: new Float32Array([-1, 0, -1, -1, 0, 1, 1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0, -1]),
  }, 16);
  const distanceAt = (y: number) => {
    const cell = [0, y, 0].map((v: number, axis: number) => Math.floor((v - field.min[axis]) * field.scale[axis] * 16));
    return field.data[((cell[2] * 16 + cell[1]) * 16 + cell[0]) * 4 + 3];
  };
  assert.ok(distanceAt(0.2) > 0, "above " + distanceAt(0.2));
  assert.ok(distanceAt(-0.2) < 0, "below " + distanceAt(-0.2));
});

test("Live Elio Synth: a recipe's records get the asked format and mip levels", () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/elio-synth.ts"), ctx, { filename: "elio-synth.ts" });
  const api = ctx.window.__gosx_scene3d_elio_synth_api;
  const recipe = { version: 1, name: "cells", nodes: [{ id: "h", op: "voronoi", scale: 4 }], outputs: { heightNode: "h", albedoNode: "h" } };
  for (const [config, format, levels] of [
    [{ generateMips: true }, "rgba8unorm-srgb", 7],
    [{ generateMips: false, format: "rgba16float" }, "rgba16float", 1],
  ] as const) {
    const { device, state } = makeMockWebGPU();
    const record: { src: string; descriptor: object; loaded?: boolean } = { src: "elio-synth://cells", descriptor: { role: "base-color" } };
    api.fillTextures(device, new Map([["cells", record]]), { enabled: true, resolution: 64, recipes: [recipe], ...config });
    const made = state.textures.find((texture) => texture.desc.label === "gosx-elio-synth-material");
    assert.deepEqual([record.loaded, made?.desc.format, made?.desc.mipLevelCount], [true, format, levels]);
  }
});

test("Live Elio VFX: the distance volume is built over several frames, also for a mesh that keeps moving", () => {
  let clock = 0;
  const ctx = makeSandbox({ performance: { now: () => clock++ } }); // each look at the clock is one millisecond
  vm.runInContext(transpile("client/runtime/scene3d/elio-vfx.ts"), ctx, { filename: "elio-vfx.ts" });
  const api = ctx.window.__gosx_scene3d_elio_vfx_api;
  const { device } = makeMockWebGPU();
  const uploads: { frame: number; data: Int8Array }[] = [];
  let frame = 0;
  Object.assign(device.queue, { writeTexture: (_to: object, data: Int8Array) => { uploads.push({ frame, data: data.slice() }); } });

  // Forty triangles, each slanted across the whole volume.
  const corners: number[] = [];
  for (let i = 0; i < 40; i++) corners.push(0, 0, i / 40, 4, 1, i / 40 + 1, 1, 4, i / 40 + 2);
  const bundle = { meshObjects: [{ vertexOffset: 0, vertexCount: 120 }], worldMeshPositions: new Float32Array(corners) };
  const first = api.meshDistanceField(bundle, 64);

  const owner = {};
  for (; frame < 4000 && uploads.length < 2; frame++) {
    api.stepAndRenderVFX({ device, owner, colorView: { id: "c" }, dt: 1 / 60, time: frame / 60, bundle, environment: { elioVFX: { enabled: true, sdfCollision: true } } });
    for (let i = 0; i < bundle.worldMeshPositions.length; i += 3) bundle.worldMeshPositions[i]! += 0.001;
  }
  assert.equal(uploads.length, 2, "a moving mesh still gets volumes");
  assert.ok(uploads[0]!.frame > 4, "the first volume took one frame");
  assert.ok(Buffer.from(uploads[0]!.data.buffer).equals(Buffer.from(first.data.buffer)), "the volume shows the mesh as it was when the build began");
});

test("Live Elio Synth: a recipe edited live keeps only the textures its materials show", async () => {
  const ctx = makeSandbox();
  vm.runInContext(transpile("client/runtime/scene3d/elio-synth.ts"), ctx, { filename: "elio-synth.ts" });
  const api = ctx.window.__gosx_scene3d_elio_synth_api;
  const { device, state } = makeMockWebGPU();
  const recipe = { version: 1, name: "cells", nodes: [{ id: "h", op: "voronoi", scale: 4 }], outputs: { heightNode: "h", albedoNode: "h" } };
  const records = ["base-color", "normal", "roughness"].map((role) => ({ src: "elio-synth://cells", descriptor: { role }, texture: device.createTexture({ label: "placeholder" }) }));
  const cache = new Map(records.map((record) => [record.descriptor.role, record]));
  const owner = { device };

  for (let seed = 1; seed <= 8; seed++) {
    const config = { enabled: true, resolution: 64, generateMips: true, recipes: [{ ...recipe, seed }] };
    api.ensureSynthesizedMaterials({ owner, device, environment: { elioSynth: config }, config, textureCache: cache });
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(state.textures.filter((t) => !t.destroyed), records.map((record) => record.texture), "live textures after change " + seed);
    assert.equal(state.buffers.filter((b) => !b.destroyed).length, 0, "live buffers after change " + seed);
  }
  // Each change builds the recipe once.
  assert.equal(state.textures.filter((t) => t.desc.label!.endsWith("-height")).length, 8);
});
