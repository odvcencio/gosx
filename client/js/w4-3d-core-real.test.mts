import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBuilt } from "./built-runtime.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");
const ts = fs.existsSync(path.join(ROOT, "client/runtime/node_modules/typescript"))
  ? require(path.join(ROOT, "client/runtime/node_modules/typescript"))
  : require("typescript");

function transpile(relPath: string) {
  return ts.transpileModule(fs.readFileSync(path.join(ROOT, relPath), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

interface MockCalls {
  createBindGroup: number;
  renderPasses: { label?: string; pd: GPURenderPassDescriptor; draws: number }[];
  computePasses: { label?: string; bgs: object[]; dispatches: number }[];
  bufferWrites: { buf: unknown; data: Float32Array }[];
  destroyed: object[];
}
interface MockTexture { id: string; createView(desc?: GPUTextureViewDescriptor): object; destroy(): void }

function makeMockDevice() {
  const calls: MockCalls = { createBindGroup: 0, renderPasses: [], computePasses: [], bufferWrites: [], destroyed: [] };
  let id = 1;
  const device = checkGPUBindings({
    features: new Set<string>(),
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 2048, maxStorageBuffersPerShaderStage: 0, maxStorageBuffersInVertexStage: 0 },
    queue: {
      writeBuffer(buf: unknown, _off: number, data: ArrayBuffer | ArrayBufferView) {
        const n = Math.floor(Math.min(496, data.byteLength) / 4);
        const words = ArrayBuffer.isView(data)
          ? new Float32Array(data.buffer, data.byteOffset, n) : new Float32Array(data, 0, n);
        calls.bufferWrites.push({ buf, data: words.slice() });
      },
      writeTexture() {},
    },
    createShaderModule(d: GPUShaderModuleDescriptor) { return { label: d && d.label, code: d && d.code }; },
    createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { return { id: "bgl-" + id++, label: d && d.label, entries: (d && d.entries) || [] }; },
    createPipelineLayout(d: GPUPipelineLayoutDescriptor) { return { id: "pl-" + id++, bgls: d && d.bindGroupLayouts }; },
    createRenderPipeline(d: GPURenderPipelineDescriptor) { return { id: "rp-" + id++, label: d && d.label, _desc: d }; },
    createComputePipeline(d: GPUComputePipelineDescriptor) { return { id: "cp-" + id++, label: d && d.label, _desc: d }; },
    createSampler(d?: GPUSamplerDescriptor) { return { id: "samp-" + id++, ...d }; },
    createBuffer(d: GPUBufferDescriptor) { const b = { id: "buf-" + id++, size: d.size, destroy() { calls.destroyed.push(b); } }; return b; },
    createTexture(d: GPUTextureDescriptor) {
      const t: MockTexture = { id: "tex-" + id++, ...d, createView(vd) { return { id: "view-" + id++, tex: t, desc: vd }; }, destroy() { calls.destroyed.push(t); } };
      return t;
    },
    createBindGroup(d: GPUBindGroupDescriptor) { calls.createBindGroup++; return { id: "bg-" + id++, layout: d.layout, entries: d.entries }; },
    createCommandEncoder(d?: GPUCommandEncoderDescriptor) {
      const enc = {
        label: d && d.label,
        beginRenderPass(pd: GPURenderPassDescriptor) {
          const rec = { label: pd && pd.label, pd, draws: 0 };
          calls.renderPasses.push(rec);
          return { setPipeline() {}, setBindGroup() {}, setViewport() {}, setScissorRect() {}, draw() { rec.draws++; }, end() {} };
        },
        beginComputePass(pd?: GPUComputePassDescriptor) {
          const rec: MockCalls["computePasses"][number] = { label: pd && pd.label, bgs: [], dispatches: 0 };
          calls.computePasses.push(rec);
          return { setPipeline() {}, setBindGroup(_s: number, bg: object) { rec.bgs.push(bg); }, dispatchWorkgroups() { rec.dispatches++; }, end() {} };
        },
        copyTextureToTexture() {}, copyBufferToBuffer() {}, finish() { return { id: "cmd" }; },
      };
      return enc;
    },
  });
  return { device, calls };
}

test("1. EnvironmentIR preserves all 14 Lazy keys across normalize + resolve + _envHash", () => {
  const coreSrc = transpile("client/js/bootstrap-src/10-runtime-scene-core.ts");
  const keys = [
    "visBuffer", "vsm", "gi", "pathTracer", "taau", "hairSSS",
    "gpuBVH", "elioVFX", "elioSynth", "floatingOrigin",
    "worldStream", "pipelineIDBCache", "areaLights", "wboit",
  ];
  const raw = {
    visBuffer: { enabled: true }, vsm: { enabled: true }, gi: { enabled: true }, pathTracer: { enabled: true },
    taau: { enabled: true, renderScale: 0.75 }, hairSSS: { enabled: true }, gpuBVH: { enabled: true },
    elioVFX: { enabled: true }, elioSynth: { enabled: true }, floatingOrigin: { enabled: true },
    worldStream: { enabled: true }, pipelineIDBCache: { enabled: true }, areaLights: [{ kind: "rect" }], wboit: true,
  };
  const start = coreSrc.indexOf("const LAZY_ENV_KEYS");
  const end = coreSrc.indexOf("function sceneNormalizeGroups");
  assert.ok(start >= 0 && end > start, "EnvironmentIR block present in 10-runtime-scene-core.ts");
  const envSlice = coreSrc.slice(start, end);
  const testCtx: Context = {
    Math, JSON, Array, Object, Number, String, Boolean,
    sceneIsPlainObject(v: unknown) { return Boolean(v && typeof v === "object" && !Array.isArray(v)); },
    sceneNumber(v: unknown, d: number) { const n = Number(v); return Number.isFinite(n) ? n : d; },
    sceneEnvironmentText: (s: Record<string, unknown> | null, k: string) => (s && typeof s[k] === "string" ? s[k] : ""),
    sceneClampNumberOrCSSVar: (v: unknown, d: unknown) => (typeof v === "number" ? v : d),
    normalizeSceneEnvironmentIBL: () => null,
    normalizeSceneSky: () => null,
    normalizeSceneOcean: () => null,
    sceneHaze: () => null,
    sceneEnvironmentCrowds: () => null,
    sceneNormalizeLifecycle: () => ({}),
    hashEnvironmentContent(env: { ambientIntensity?: number } | null) { return env && env.ambientIntensity ? 99 : 12345; },
  };
  vm.createContext(testCtx);
  vm.runInContext(envSlice, testCtx);
  const norm = testCtx.normalizeSceneEnvironment(raw, null);
  assert.equal(norm.specified, true);
  for (const k of keys) assert.notEqual(norm[k], undefined, `normalize preserves ${k}`);
  const h1 = norm._envHash;
  assert.equal(typeof h1, "number");

  const resolved = testCtx.sceneResolveLightingEnvironment(norm, true);
  for (const k of keys) assert.notEqual(resolved[k], undefined, `resolve preserves ${k}`);
  assert.equal(resolved._envHash, h1);

  const changed = testCtx.normalizeSceneEnvironment({ ...raw, gi: { enabled: false } }, null);
  assert.notEqual(changed._envHash, h1, "_envHash updates when Lazy key changes");
});

test("2. Volumetrics binds directional shadow map, stores prevCameraPos, reuses bind groups, and accepts sky LUTs", () => {
  const { device, calls } = makeMockDevice();
  const ctx: Context = {
    window: {}, Math, Float32Array, GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 },
    GPUShaderStage: { COMPUTE: 4, FRAGMENT: 2 },
  };
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/volumetrics-wgpu.ts"), ctx);
  const api = ctx.window.__gosx_scene3d_volumetrics_wgpu_api;
  assert.match(api.WGSL_FROXEL_INJECT_COMPUTE, /shadowMapTex/);
  assert.match(api.WGSL_FROXEL_INJECT_COMPUTE, /skyTransmittanceLUT/);
  assert.match(api.WGSL_FROXEL_TEMPORAL_COMPUTE, /prevViewProj/);
  assert.match(api.WGSL_FROXEL_TEMPORAL_COMPUTE, /prevCameraPos/);

  const vol = api.createVolumetrics({ device });
  const enc = device.createCommandEncoder({ label: "vol" });
  const sharedShadowView = { id: "csm-view" };
  const sharedShadowSamp = { id: "csm-samp" };
  const sharedSkyT = { id: "sky-t" };
  const sharedSkyV = { id: "sky-v" };
  const idMat = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];

  vol.update(enc, { cameraPos: [1, 2, 3], invViewProj: idMat, prevViewProj: idMat, shadowView: sharedShadowView, shadowSampler: sharedShadowSamp, shadowMatrix: idMat, skyTransmittanceLUT: sharedSkyT, skyViewLUT: sharedSkyV });
  const writes1 = calls.bufferWrites.length;
  assert.equal(calls.bufferWrites[2].data[3], 1, "hasShadow flag packed");
  assert.equal(calls.bufferWrites[2].data[22], 1, "hasSkyLUT flag packed");

  // Frame 2 moves cameraPos -> prevCameraPos must equal Frame 1's [1, 2, 3]!
  vol.update(enc, { cameraPos: [10, 20, 30], invViewProj: idMat, prevViewProj: idMat, shadowView: sharedShadowView, shadowSampler: sharedShadowSamp, shadowMatrix: idMat, skyTransmittanceLUT: sharedSkyT, skyViewLUT: sharedSkyV });
  assert.deepEqual(Array.from(calls.bufferWrites[writes1 + 2].data.slice(0, 3)), [1, 2, 3]);

  // Frame 3 & 4 with stable views must hit bind group cache -> 0 new createBindGroup calls!
  vol.update(enc, { cameraPos: [11, 20, 30], invViewProj: idMat, prevViewProj: idMat, shadowView: sharedShadowView, shadowSampler: sharedShadowSamp, shadowMatrix: idMat, skyTransmittanceLUT: sharedSkyT, skyViewLUT: sharedSkyV });
  const bgAfterWarm = calls.createBindGroup;
  vol.update(enc, { cameraPos: [12, 20, 30], invViewProj: idMat, prevViewProj: idMat, shadowView: sharedShadowView, shadowSampler: sharedShadowSamp, shadowMatrix: idMat, skyTransmittanceLUT: sharedSkyT, skyViewLUT: sharedSkyV });
  assert.equal(calls.createBindGroup, bgAfterWarm, "steady frames incur zero createBindGroup allocations");

  // Match the first 100 floats of the surface shadow slot. The third
  // texture layer is static, so it must not count as a third cascade.
  const slot = new Float32Array(100);
  slot.set(idMat); slot.set(idMat, 16); slot[28] = 7;
  slot.set([12, 96, 0, 0], 64);
  slot.set([2, 0.005, 0, 0.12, 1, 2], 68);
  slot.set(idMat, 80); slot[92] = 13; slot.set([1, 0.25], 96);
  const view = [...idMat]; view[14] = -6;
  const start = calls.bufferWrites.length;
  vol.update(enc, { viewMatrix: view, shadowView: sharedShadowView, shadowSlotData: slot });
  const packed = calls.bufferWrites[start + 2]!.data;
  assert.equal(packed[4 + 14], -6);
  assert.deepEqual(Array.from(packed.slice(24, 124)), Array.from(slot));
  assert.match(api.WGSL_FROXEL_INJECT_COMPUTE, /extra\.splits\[k\]/);
  assert.match(api.WGSL_FROXEL_INJECT_COMPUTE, /extra\.matrices\[c \+ 1u\]/);
  assert.doesNotMatch(api.WGSL_FROXEL_INJECT_COMPUTE, /cascadePos/);
  vol.dispose();

  for (const limit of [undefined, 128, 256, 512]) {
    const gpu = Object.assign({}, device, { limits: { maxTextureDimension3D: limit } });
    const config = { gridWidth: 512, gridHeight: 256, gridDepth: 256 };
    const fog = api.createVolumetrics({ device: gpu }, { config });
    // 128 cubed fits. The fallback and 256 cubed scale uniformly to
    // 161 cubed. A full 512 x 256 x 256 scales by exactly one half.
    const expected = limit === 128 ? [128, 128, 128] : limit === 512 ? [256, 128, 128] : [161, 161, 161];
    fog.prepare();
    assert.deepEqual(Array.from(fog.gridSize()), expected);
    fog.update(enc, { config });
    assert.deepEqual(Array.from(fog.gridSize()), expected);
    const [x, y, z] = fog.gridSize();
    assert.ok(x * y * z * 4 * 8 <= 128 * 1024 * 1024);
    fog.update(enc, { config: { gridWidth: 120, gridHeight: 64, gridDepth: 48 } });
    assert.deepEqual(Array.from(fog.gridSize()), [120, 64, 48]);
    fog.dispose();
  }
});

test("3. GTAO modulates ambient/IBL only without attenuating direct sunlight", () => {
  const { device } = makeMockDevice();
  const ctx: Context = {
    window: {}, Math, Float32Array,
    GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 },
    GPUShaderStage: { FRAGMENT: 2 },
    sceneNumber(v: unknown, d: number) { const n = Number(v); return Number.isFinite(n) ? n : d; },
  };
  vm.createContext(ctx);
  vm.runInContext(
    transpile("client/runtime/scene3d/gtao-wgpu.ts") +
      "\n;globalThis.__gtaoOut = { WGSL_POST_GTAO_FRAGMENT, WGSL_POST_GTAO_DENOISE_FRAGMENT };",
    ctx,
  );
  assert.match(ctx.__gtaoOut.WGSL_POST_GTAO_DENOISE_FRAGMENT, /direct \+ occludedAmbient/);
  assert.match(ctx.__gtaoOut.WGSL_POST_GTAO_FRAGMENT, /normalTex/);
  const gtao = ctx.wgpuCreateGTAO(() => ({ device }));
  const ok = gtao.apply(device.createCommandEncoder({ label: "gtao" }), { id: "in" }, { id: "out" }, { id: "d" }, { kind: "gtao" }, { fov: 60 }, { width: 320, height: 180, normalRoughnessView: { id: "nr" }, environment: { ambientColor: [0.1, 0.2, 0.3], ambientIntensity: 0.4 } });
  assert.equal(ok, true);
  gtao.dispose();
});

test("4. Built WebGPU bundle contains tile-level shadow atlas clear and Lean/MRT anchors", () => {
  const webgpuBundle = readBuilt("bootstrap-feature-scene3d-webgpu.js");
  assert.match(webgpuBundle, /gosx-shadow-atlas-tile-clear/);
  assert.match(webgpuBundle, /gosx-shadow-atlas-clear/);
  assert.match(webgpuBundle, /gosx-frame-lean/);
  assert.match(webgpuBundle, /fragmentMainMRT/);
  assert.match(webgpuBundle, /fragmentMainNormalRoughness/);
  assert.match(webgpuBundle, /gosxLastNR/);
  assert.match(webgpuBundle, /gosx-normal-roughness/);
});

test("5. TAAU fixes: accepts bundle, honors renderScale, resolves MSAA depth, wires velocityView, and keys cache by owner", () => {
  const { device } = makeMockDevice();
  const ctx: Context = {
    window: {}, Math, Float32Array, Uint32Array, ArrayBuffer, WeakMap, Map, Set,
    GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
    GPUTextureUsage: { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_SRC: 1, COPY_DST: 2 },
    GPUShaderStage: { COMPUTE: 4, FRAGMENT: 2 },
  };
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/temporal-camera.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/taau-wgpu.ts"), ctx);
  const api = ctx.window.__gosx_scene3d_taau_wgpu_api;
  const ownerA = { id: "sceneA" }, ownerB = { id: "sceneB" };
  const enc = device.createCommandEncoder({ label: "taau" });
  const rA = api.renderTAAUFrame({
    owner: ownerA, device, encoder: enc, width: 1280, height: 720,
    bundle: { environment: { taau: { enabled: true, renderScale: 0.5 } }, camera: { view: new Float32Array(16), projection: new Float32Array(16) } },
    colorView: { id: "cA" }, depthView: { id: "dA" }, samples: 4, depthResolved: false,
  });
  const rB = api.renderTAAUFrame({
    owner: ownerB, device, encoder: enc, width: 1280, height: 720,
    colorView: { id: "cB" }, depthView: { id: "dB" }, taau: { enabled: true, renderScale: 0.75 },
  });
  assert.equal(rA.rendered, true);
  assert.equal(rA.renderWidth, 640);
  assert.equal(rA.renderHeight, 360);
  assert.equal(rB.renderWidth, 960);
  api.disposeTAAUResources(ownerA);
  assert.equal(rA.controller.isDisposed(), true);
  assert.equal(rB.controller.isDisposed(), false, "disposing sceneA must not dispose sceneB on shared GPUDevice");
  api.disposeTAAUResources(ownerB);
});

test("6. Owner-keyed caches isolate asset-ext (uv1/color0) and crowd-wgsl across scenes sharing GPUDevice", () => {
  const { device } = makeMockDevice();
  const ctx: Context = {
    window: {}, Math, Float32Array, Uint16Array, Map, WeakMap, Set, Object,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, COPY_DST: 8, UNIFORM: 64 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  };
  vm.createContext(ctx);
  vm.runInContext(transpile("client/runtime/scene3d/asset-ext.ts"), ctx);
  const ext = ctx.window.__gosx_scene3d_asset_ext;
  const ownerA = { id: "A" }, ownerB = { id: "B" };
  const pass = { setVertexBuffer() {}, draw() {} };
  const obj = { id: "mesh1", uvs1: new Float32Array([0, 0, 1, 0, 0, 1]), colors: new Float32Array(12) };
  assert.equal(ext.uv1.gpuBind(device, pass, obj, 4, ownerA), true);
  assert.equal(ext.uv1.gpuBind(device, pass, obj, 4, ownerB), true);
  assert.equal(ext.color0.gpuBind(device, pass, obj, 4, ownerA), true);
  assert.equal(ext.color0.gpuBind(device, pass, obj, 4, ownerB), true);
  ext.uv1.gpuDispose(ownerA);
  ext.color0.gpuDispose(ownerA);
  assert.equal(ext.uv1.gpuBind(device, pass, obj, 4, ownerB), true, "ownerB uv1 cache intact after ownerA disposal");
  assert.equal(ext.color0.gpuBind(device, pass, obj, 4, ownerB), true, "ownerB color0 cache intact after ownerA disposal");
  ext.uv1.gpuDispose(ownerB);
  ext.color0.gpuDispose(ownerB);

  const crowdCtx: Context = {
    window: {}, Math, Float32Array, Uint8Array, Uint16Array, Map, WeakMap, Set, Object,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, COPY_DST: 8, UNIFORM: 64 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    SCENE_CROWD_VERTEX_BYTES: 36, SCENE_CROWD_RECORD_BYTES: 32,
    SCENE_CROWD_UNIFORM_VEC4S: 16, SCENE_CROWD_SECTION_TEXELS: 4,
    sceneCrowdBake: () => ({ width: 2, height: 2, data: new Float32Array(16) }),
    sceneCrowdMeshes: () => [{ vertices: new Float32Array(16), indices: new Uint16Array([0, 1, 2]), indexCount: 3, bodyIndexCount: 3 }],
  };
  vm.createContext(crowdCtx);
  vm.runInContext(
    transpile("client/runtime/scene3d/crowd-wgsl.ts") +
      "\n;globalThis.__crowdOut = { sceneCrowdGPUStatic, sceneCrowdGPUDispose, sceneCrowdGPUResources };",
    crowdCtx,
  );
  const resA = crowdCtx.__crowdOut.sceneCrowdGPUStatic(device, 1.75, "", ownerA);
  const resB = crowdCtx.__crowdOut.sceneCrowdGPUStatic(device, 1.75, "", ownerB);
  assert.notEqual(resA, resB);
  crowdCtx.__crowdOut.sceneCrowdGPUDispose(ownerA);
  assert.equal(crowdCtx.__crowdOut.sceneCrowdGPUResources.has(ownerA), false);
  assert.equal(crowdCtx.__crowdOut.sceneCrowdGPUResources.get(ownerB), resB, "ownerB crowd cache intact after ownerA disposal");
  crowdCtx.__crowdOut.sceneCrowdGPUDispose(ownerB);
});

interface VSMTile { vx: number; vy: number }
type DrawTileCasters = (pass: GPURenderPassEncoder, slot: VSMTile) => boolean | void;

test("VSM keeps unrendered pages dirty and isolates VisBuffer, VSM and WBOIT on one device", () => {
  const { device, calls } = makeMockDevice();
  device.features = new Set(["primitive-index", "indirect-first-instance"]);
  const ctx = vm.createContext<Context>({
    window: {},
    GPUBufferUsage: { UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, COPY_DST: 8 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  for (const name of ["vsm-wgpu", "visbuffer-wgpu", "wboit-wgpu"]) {
    vm.runInContext(transpile("client/runtime/scene3d/" + name + ".ts"), ctx);
  }
  const vsm = ctx.window.__gosx_scene3d_vsm_wgpu_api;
  const vis = ctx.window.__gosx_scene3d_visbuffer_wgpu_api;
  const wboit = ctx.window.__gosx_scene3d_wboit_wgpu_api;
  const ownerA = { resources: {} }, ownerB = {}, unknown = {};
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lights = [{ lightId: 0, viewProj: matrix }];
  const bounds = { min: [0.5, 0.55, 0], max: [0.6, 0.6, 0.5] };
  const frame = {
    device, lights, options: { physicalPoolSize: 512, virtualPagesPerAxis: 8 },
    visiblePages: (activeLights: object[], stats: object) => vsm.visiblePageRequests(matrix, bounds, activeLights, stats),
  };
  const render = (owner: object, drawTileCasters?: DrawTileCasters) => vsm.renderVSMFrame({
    ...frame, owner, encoder: device.createCommandEncoder(), drawTileCasters,
  });
  const unavailable = render(ownerA);
  assert.equal(unavailable.dirtyPagesRendered, 0);
  assert.equal(unavailable.stats.dirtyPages, 1);
  assert.equal(calls.renderPasses.length, 0);
  assert.equal(render(ownerA, () => false).stats.dirtyPages, 1);
  const draw = (pass: GPURenderPassEncoder, slot: VSMTile) => {
    assert.deepEqual([slot.vx, slot.vy], [6, 1]);
    pass.draw(12);
  };
  const a = render(ownerA, draw), b = render(ownerB, draw);
  assert.equal(a.dirtyPagesRendered, 1);
  assert.equal(a.stats.dirtyPages, 0);
  assert.equal(calls.renderPasses.at(-1)!.draws, 2, "page is cleared and receives caster geometry");
  assert.equal(render(ownerA, draw).skippedCachedRender, true);
  assert.notEqual(a.bindings.vsmPageTableBuffer, b.bindings.vsmPageTableBuffer);
  assert.equal(vsm.getBindings(unknown), null);

  const bindingsByOwner = new Map([[ownerA, a.bindings.vsmPageTableBuffer], [ownerB, b.bindings.vsmPageTableBuffer]]);
  ctx.window.__gosx_scene3d_gpu_scene_wgpu_api = {
    negotiateGPUSceneSupport: () => ({ supported: true, indirectFirstInstance: true, maxStorageBuffersPerShaderStage: 8 }),
    extractSceneForVisBuffer: () => ({ uploadInput: {}, fallbackDraws: { opaqueVisCount: 1 } }),
  };
  vis.createVisBufferController = ({ owner }: { owner: object }) => {
    let disposed = false;
    const color = {};
    return {
      syncScene() {}, render(_encoder: object, frame: { vsm: { vsmPageTableBuffer: object } }) {
        assert.equal(frame.vsm.vsmPageTableBuffer, bindingsByOwner.get(owner));
        return true;
      },
      depthView() {}, sampleDepthView() {}, samples: () => 1, visView() {}, normalRoughnessView() {}, shadowMaskView() {}, stats() {},
      colorView: () => color, isDisposed: () => disposed, dispose: () => { disposed = true; },
    };
  };
  const visFrame = (owner: object) => vis.renderVisBufferFrame({ owner, device, encoder: {} });
  const visA = visFrame(ownerA), visB = visFrame(ownerB);
  assert.notEqual(visA.controller, visB.controller);
  assert.equal(visFrame(ownerA).controller, visA.controller);

  const oitA = wboit.getController(ownerA, {}, device);
  const oitB = wboit.getController(ownerB, {}, device);
  wboit.dispose(device);
  wboit.dispose(undefined);
  assert.equal(oitA.isDisposed(), false);
  assert.equal(oitB.isDisposed(), false);
  for (const api of [vsm, vis, wboit]) api.dispose(ownerA);
  assert.equal(visA.controller.isDisposed(), true);
  assert.equal(visB.controller.isDisposed(), false);
  assert.equal(a.controller.isDisposed(), true);
  assert.equal(b.controller.isDisposed(), false);
  assert.equal(oitA.isDisposed(), true);
  assert.equal(oitB.isDisposed(), false);
  wboit.dispose();
  assert.equal(oitB.isDisposed(), true);
});

test("pipeline cache replays tracked explicit layouts and skips opaque handles", async () => {
  const ctx = vm.createContext<Context>({ window: {}, TextEncoder });
  vm.runInContext(transpile("client/runtime/scene3d/pipeline-idb-cache.ts"), ctx);
  const api = ctx.window.__gosx_scene3d_pipeline_idb_cache_api;
  const cache = api.createCache();
  const layouts = new WeakMap();
  const device = {
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) { const handle = {}; layouts.set(handle, desc); return handle; },
    createPipelineLayout(desc: { bindGroupLayouts: object[] }) { const handle = {}; layouts.set(handle, desc); return handle; },
    createShaderModule: (desc: { code: string }) => ({ desc }),
    createRenderPipeline: (desc: object) => ({ desc }),
    createComputePipeline: (desc: object) => ({ desc }),
  };
  const makeLayout = (binding: number) => api.createPipelineLayout(device, { bindGroupLayouts: [
    api.createBindGroupLayout(device, { entries: new Set([{ binding, visibility: 4, buffer: { type: "uniform" } }]) }),
  ] });
  const layoutA = makeLayout(0), layoutB = makeLayout(1);
  const wgsl = "@vertex fn main() -> @builtin(position) vec4f { return vec4f(0); }";
  const renderDesc = (layout: object) => ({ layout, vertex: { entryPoint: "main", module: device.createShaderModule({ code: wgsl }) } });
  const opts = { wgslSources: { vertex: wgsl } };
  const a = await cache.warmRenderPipeline(device, renderDesc(layoutA), opts);
  const same = await cache.warmRenderPipeline(device, renderDesc(layoutA), opts);
  const b = await cache.warmRenderPipeline(device, renderDesc(layoutB), opts);
  assert.equal(a.pipeline, same.pipeline);
  assert.notEqual(a.key, b.key);
  assert.notEqual(a.pipeline, b.pipeline);
  const opaque = device.createPipelineLayout({ bindGroupLayouts: [] });
  assert.equal((await cache.warmRenderPipeline(device, renderDesc(opaque), opts)).key, "");
  const untracked = await cache.warmRenderPipeline(device, renderDesc(opaque), opts);
  assert.equal(untracked.cacheHit, false);
  const recorded = await cache.recordPipelines("scene", [
    { descriptor: renderDesc(layoutA), ...opts },
    { descriptor: renderDesc(opaque), ...opts },
    { kind: "compute-pipeline", descriptor: { layout: layoutB, compute: { entryPoint: "main" } },
      wgslSources: { compute: "@compute @workgroup_size(1) fn main() {}" } },
  ]);
  assert.equal(recorded.recorded, 2);
  const replay = await cache.warmFromCache(device, "scene", { owner: {} });
  assert.equal(replay.pipelines.length, 2);
  assert.equal(replay.errors.length, 0);
  for (const [index, old] of [layoutA, layoutB].entries()) {
    const { layout } = replay.pipelines[index].desc;
    assert.notEqual(layout, old);
    assert.equal(layouts.get(layouts.get(layout).bindGroupLayouts[0]).entries[0].binding, index);
  }
  cache.close();
});

test("disposing a pipeline owner cancels warmup before and during async creation", async () => {
  const ctx = vm.createContext<Context>({ window: {}, TextEncoder });
  vm.runInContext(transpile("client/runtime/scene3d/pipeline-idb-cache.ts"), ctx);
  const cache = ctx.window.__gosx_scene3d_pipeline_idb_cache_api.createCache();
  const owner = {}, peer = {};
  let modules = 0;
  await cache.recordPipelines("scene", [{ kind: "render-pipeline",
    descriptor: { layout: "auto", vertex: { entryPoint: "main" } }, wgslSources: { vertex: "vertex source" } }]);
  let started!: () => void, finish!: (pipeline: object) => void;
  const building = new Promise<void>(resolve => { started = resolve; });
  const device = {
    createShaderModule() { modules++; return {}; },
    createRenderPipeline: () => ({}),
    createRenderPipelineAsync: () => new Promise(resolve => { finish = resolve; started(); }),
  };
  const early = cache.warmFromCache(device, "scene", { owner });
  cache.disposeOwner(owner);
  assert.equal((await early).warmed, 0);
  assert.equal(modules, 0);
  const inflight = cache.warmFromCache(device, "scene", { owner });
  await building;
  cache.disposeOwner(owner);
  finish({});
  assert.equal((await inflight).pipelines.length, 0);
  assert.equal((await cache.warmFromCache(device, "scene", { owner: peer, async: false })).pipelines.length, 1);
  assert.equal(modules, 2);
  cache.close();
});

test("GPU scene geometry hash covers index/meshlet content, unsampled bytes, explicit 0, and clean zero-write frames", () => {
  const { device, calls } = makeMockDevice();
  const ctx = vm.createContext<Context>({
    window: {}, Math, JSON, Array, Object, Number, String, Boolean, Float32Array, Uint8Array, Uint32Array, Uint16Array, DataView, ArrayBuffer, Map, WeakMap, Set,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, INDIRECT: 256 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  vm.runInContext(transpile("client/runtime/scene3d/gpu-scene-wgpu.ts") + "\n;globalThis.__gpuSceneExtract = { gpuSceneExtractSceneForVisBuffer, gpuSceneFnv1aBytes };", ctx);
  const api = ctx.window.__gosx_scene3d_gpu_scene_wgpu_api;
  const extract = ctx.__gpuSceneExtract.gpuSceneExtractSceneForVisBuffer;
  const mesh = {
    positions: new Float32Array([0,0,0, 1,0,0, 0,1,0, 1,1,0]),
    indices: new Uint32Array([0,1,2, 1,3,2]), materialId: 0,
  };
  const meshes = [mesh];
  const ctxFor = (extra: Record<string, unknown>) => ({ meshes, materials: [{}], ...extra });
  const first = extract(ctxFor({}));
  assert.ok(first.uploadInput);
  mesh.indices = new Uint32Array([2,1,0, 2,3,1]);
  const reordered = extract(ctxFor({}));
  assert.deepEqual([...reordered.uploadInput.vertexPool], [...first.uploadInput.vertexPool]);
  assert.notEqual(reordered.geometryHash, first.geometryHash, "index reorder changes geometry hash");
  mesh.indices = new Uint32Array([0,1,2, 1,3,2]);
  const beforeBounds = extract(ctxFor({}));
  mesh.positions[0] = 5;
  const moved = extract(ctxFor({}));
  assert.notEqual(moved.geometryHash, beforeBounds.geometryHash);
  assert.notDeepEqual(moved.uploadInput.meshlets[0].boundsCenter, beforeBounds.uploadInput.meshlets[0].boundsCenter);
  const big = new Uint8Array(200000); for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  const fnv = ctx.__gpuSceneExtract.gpuSceneFnv1aBytes;
  const h1 = fnv(big); big[100003] ^= 0xff;
  assert.notEqual(fnv(big), h1, "unsampled-byte mutation changes hash");
  assert.equal(extract(ctxFor({ geometryHash: 0 })).geometryHash, "0");
  assert.equal(extract(ctxFor({ geometryHash: 0 })).uploadInput.geometryHash, "0");
  // gpuSceneResolveDevice(st) unwraps st.resources.device (gpu-scene-wgpu.ts), so pass {device};
  // negotiateGPUSceneSupport needs pipeline APIs + storage-buffer limits, and indirect-first-instance.
  device.features = new Set(["primitive-index", "indirect-first-instance"]);
  device.limits = { ...device.limits, maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 4 };
  const host = api.createGPUSceneHost({ device });
  const meshlet = { boundsCenter: [0,0,0], boundsRadius: 1, coneAxisI8: [0,0,1,0], vertexOffset: 0, indexOffset: 0, vertexCount: 3, triangleCount: 1, lodError: 0, parentError: 0, materialId: 0, level: 0 };
  const input = {
    vertexPool: big, indexPool: new Uint32Array([0,1,2]), meshlets: [meshlet],
    instances: [{ model: [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1], boundsCenter: [0,0,0], boundsRadius: 1, firstMeshlet: 0, meshletCount: 1, materialId: 0 }],
    materials: [{}], geometryDirty: true, instancesDirty: true, materialsDirty: true,
  };
  const r1 = host.syncScene(input); assert.equal(r1.ok, true); assert.equal(r1.geometryUploaded, true);
  const writes1 = calls.bufferWrites.length;
  const cleanInput = { ...input, geometryDirty: false, instancesDirty: false, materialsDirty: false };
  const r2 = host.syncScene(cleanInput); assert.equal(r2.geometryUploaded, false);
  assert.equal(calls.bufferWrites.length, writes1, "unchanged frame performs zero writes");
  meshlet.boundsCenter = [9,0,0];
  const r3 = host.syncScene({ ...cleanInput, geometryDirty: undefined });
  assert.equal(r3.geometryUploaded, true, "bounds-only meshlet change (same size/count) re-uploads");
  host.dispose();
});

test("GPU scene clean extraction reuses vertexPool-only memo and picks up mesh.flags without repacking", () => {
  const { device } = makeMockDevice();
  device.features = new Set(["primitive-index", "indirect-first-instance"]);
  device.limits = { ...device.limits, maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 4 };
  const ctx = vm.createContext<Context>({
    window: {}, Math, JSON, Array, Object, Number, String, Boolean, Float32Array, Uint8Array, Uint32Array, Uint16Array, DataView, ArrayBuffer, Map, WeakMap, Set,
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, INDIRECT: 256 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  vm.runInContext(transpile("client/runtime/scene3d/gpu-scene-wgpu.ts") + "\n;globalThis.__gpuSceneExtract = { gpuSceneExtractSceneForVisBuffer };", ctx);
  const api = ctx.window.__gosx_scene3d_gpu_scene_wgpu_api;
  const extract = ctx.__gpuSceneExtract.gpuSceneExtractSceneForVisBuffer;
  let packCalls = 0;
  const origPack = api.packGPUVertexPool;
  api.packGPUVertexPool = (...a: unknown[]) => { packCalls++; return origPack(...a); };
  try {
    const mesh = {
      positions: new Float32Array([0,0,0, 1,0,0, 0,1,0, 1,1,0]),
      indices: new Uint32Array([0,1,2, 1,3,2]), materialId: 0, flags: 0,
    };
    const meshes = [mesh];
    const ctxFor = (extra: Record<string, unknown>) => ({ meshes, materials: [{}], ...extra });
    const clean1 = extract(ctxFor({ geometryDirty: false }));
    assert.equal(clean1.uploadInput.instances[0].flags, 0);
    const packsAfterClean1 = packCalls;
    const clean2 = extract(ctxFor({ geometryDirty: false }));
    assert.equal(packCalls, packsAfterClean1, "geometryDirty:false reuses packed geometry");
    assert.equal(clean2.uploadInput.vertexPool, clean1.uploadInput.vertexPool, "vertexPool-only reuse on clean extraction");
    assert.equal(clean2.geometryHash, clean1.geometryHash);
    mesh.flags = 7;
    const flagged = extract(ctxFor({ geometryDirty: false }));
    assert.equal(packCalls, packsAfterClean1, "mesh.flags change on clean extraction does not repack");
    assert.equal(flagged.uploadInput.vertexPool, clean1.uploadInput.vertexPool);
    assert.equal(flagged.uploadInput.instances[0].flags, 7, "second clean extraction updates current instance flags");
    const staleBytes = [...clean1.uploadInput.vertexPool];
    // clean -> unknown (unversioned) must not reuse stale vertices after mutation.
    mesh.positions[0] = 10;
    const packsBeforeUnknown = packCalls;
    const unknown = extract(ctxFor({}));
    assert.ok(packCalls > packsBeforeUnknown, "clean->unknown repacks mutated positions");
    assert.notDeepEqual([...unknown.uploadInput.vertexPool], staleBytes, "unknown extraction has no stale vertex bytes");
    const unknownBytes = [...unknown.uploadInput.vertexPool];
    const packsBeforeCleanAfterUnknown = packCalls;
    const cleanAfterUnknown = extract(ctxFor({ geometryDirty: false }));
    assert.ok(packCalls > packsBeforeCleanAfterUnknown, "unknown result is not stored for clean reuse");
    assert.deepEqual([...cleanAfterUnknown.uploadInput.vertexPool], unknownBytes, "clean after unknown matches mutated bytes, not stale clean bytes");
    assert.notDeepEqual([...cleanAfterUnknown.uploadInput.vertexPool], staleBytes);
    const packsAfterCleanAfterUnknown = packCalls;
    const cleanAgain = extract(ctxFor({ geometryDirty: false }));
    assert.equal(packCalls, packsAfterCleanAfterUnknown, "consecutive clean flags only reuse memo without packing");
    assert.equal(cleanAgain.uploadInput.vertexPool, cleanAfterUnknown.uploadInput.vertexPool);
    // clean -> dirty must not reuse stale vertices after mutation.
    mesh.positions[0] = 20;
    const packsBeforeDirty = packCalls;
    const dirty = extract(ctxFor({ geometryDirty: true }));
    assert.ok(packCalls > packsBeforeDirty, "clean->dirty repacks mutated positions");
    assert.notDeepEqual([...dirty.uploadInput.vertexPool], unknownBytes, "dirty extraction has no stale vertex bytes");
    const dirtyBytes = [...dirty.uploadInput.vertexPool];
    const packsBeforeCleanAfterDirty = packCalls;
    const cleanAfterDirty = extract(ctxFor({ geometryDirty: false }));
    assert.ok(packCalls > packsBeforeCleanAfterDirty, "dirty result is not stored for clean reuse");
    assert.deepEqual([...cleanAfterDirty.uploadInput.vertexPool], dirtyBytes, "clean after dirty matches mutated bytes, not stale clean bytes");
    assert.notDeepEqual([...cleanAfterDirty.uploadInput.vertexPool], unknownBytes);
  } finally {
    api.packGPUVertexPool = origPack;
  }
});
