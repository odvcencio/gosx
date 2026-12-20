import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface Desc { label?: string }
interface Touched {
  taaParticleMask: boolean;
  softPrepared: string[];
  computeWarmed: boolean;
  postWarmed: string[];
  pointsBlends: string[];
  postSamples?: number;
}
interface WarmupBundle { postEffects: unknown[]; warmupParticles: unknown[]; warmupState?: { phase: string } }
interface WarmupWindow {
  __gosx_scene3d_api: Record<string, unknown>;
  __gosx_scene3d_warmup_api?: {
    frame(mount: object, props: object, renderer: object, map: (m: unknown) => unknown): WarmupBundle;
    settle(meta: object, outcome: string): string;
  };
}
const ROOT = path.join(__dirname, "../..");
const ts = require("../runtime/node_modules/typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

function transpileTS(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function makeMockGPUDevice() {
  let shaderCount = 0;
  let computePipelineCount = 0;
  let renderPipelineCount = 0;
  let id = 1;
  const labels: { shaders: string[]; computePipelines: string[]; renderPipelines: string[] } = { shaders: [], computePipelines: [], renderPipelines: [] };
  const rawDevice = {
    features: new Set(),
    limits: {},
    queue: { writeBuffer() {}, submit() {} },
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
    createBindGroupLayout: (desc: Desc) => ({ id: id++, desc }),
    createPipelineLayout: (desc: Desc) => ({ id: id++, desc }),
    createBindGroup: (desc: Desc) => ({ id: id++, desc }),
    createBuffer: (desc: Desc) => ({ id: id++, desc, destroy() {} }),
    createSampler: (desc: Desc) => ({ id: id++, desc }),
    createTexture: (desc: Desc) => ({ id: id++, desc, createView: () => ({ id: id++ }), destroy() {} }),
    createShaderModule: (desc: Desc) => {
      shaderCount++;
      labels.shaders.push(desc && desc.label || "");
      return { id: id++, desc, getCompilationInfo: () => Promise.resolve({ messages: [] }) };
    },
    createComputePipelineAsync: (desc: Desc) => {
      computePipelineCount++;
      labels.computePipelines.push(desc && desc.label || "");
      return Promise.resolve({ id: id++, desc });
    },
    createRenderPipelineAsync: (desc: Desc) => {
      renderPipelineCount++;
      labels.renderPipelines.push(desc && desc.label || "");
      return Promise.resolve({ id: id++, desc });
    },
  };
  return { rawDevice, counts: () => ({ shaderCount, computePipelineCount, renderPipelineCount }), labels };
}

test("compute-particle-builtin shader and pipeline compile once per raw GPUDevice across bursts and warmup", async () => {
  const { rawDevice, counts, labels } = makeMockGPUDevice();
  const computeSrc = transpileTS(fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/compute.ts"), "utf8"));
  const guard = { pending: 0, created: 0, shadersCreated: 0, pipelinesCreated: 0, changed() {} };
  const wrappedDevice = new Proxy(rawDevice, {
    get(target, key) {
      if (key === "__gosxRawDevice") return rawDevice;
      if (key === "__gosxPipelineGuard") return guard;
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const ctx = vm.createContext({
    console,
    Float32Array,
    Uint32Array,
    WeakMap,
    Map,
    Set,
    Promise,
    GPUBufferUsage: { STORAGE: 1, VERTEX: 2, UNIFORM: 4, COPY_DST: 8 },
    GPUShaderStage: { COMPUTE: 4 },
    window: { __gosx_scene3d_api: {} },
    sceneNumber: (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d),
    sceneReportPipelineFailure() {},
  });
  vm.runInContext(transpileTS(fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/instanced-cull-kernel.ts"), "utf8")), ctx);
  vm.runInContext(computeSrc, ctx);

  await ctx.window.__gosx_scene3d_api.sceneWarmupComputeParticleBuiltin(wrappedDevice);
  const s1 = ctx.createSceneComputeParticleSystem(wrappedDevice, { id: "burst-1", count: 32, forces: [] });
  const s2 = ctx.createSceneComputeParticleSystem(rawDevice, { id: "burst-2", count: 64, forces: [] });
  assert.ok(s1 && s2);
  await Promise.resolve();
  await Promise.resolve();

  const c = counts();
  assert.equal(c.shaderCount, 1, "builtin compute shader must compile only once per device");
  assert.equal(c.computePipelineCount, 1, "builtin compute pipeline must compile only once per device");
  assert.equal(labels.shaders[0], "compute-particle-builtin");
});

test("ShaderWarmup PostEffects and Particles pre-warm post-dof, post-depth-resolve, soft-points, taa-particle-mask, and compute-particle-builtin", async () => {
  const { rawDevice, counts } = makeMockGPUDevice();
  const guard = { pending: 0, created: 0, shadersCreated: 0, pipelinesCreated: 0, frameShadersStart: 0, framePipelinesStart: 0, disabled: new Set(), changed() {}, snapshot(this: { pending: number }, o: object) { Object.assign(o, { pendingPipelines: this.pending }); } };
  const warmupSrc = transpileTS(fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/pipeline-warmup.ts"), "utf8"));
  const wgpuSrc = transpileTS(readSceneRendererBackendSrc("webgpu"));
  const fakeWindow: WarmupWindow = { __gosx_scene3d_api: { sceneWorldObjectRenderPass: () => "opaque", scenePBRObjectRenderPass: () => "opaque" } };
  const ctx = vm.createContext({
    console,
    Math,
    Object,
    Array,
    Float32Array,
    Uint32Array,
    Uint16Array,
    WeakMap,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    performance: { now: () => 123 },
    GPUBufferUsage: { STORAGE: 1, VERTEX: 2, UNIFORM: 4, COPY_DST: 8, INDEX: 16, COPY_SRC: 32 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16, COPY_DST: 2, STORAGE_BINDING: 8 },
    window: fakeWindow,
    globalThis: {},
    sceneNumber: (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d),
    sceneReportPipelineFailure() {},
    sceneWebGPUPostPrecisionMode: () => "rgba16float",
    scenePBRDepthSort: () => {},
    scenePBRObjectRenderPass: () => "opaque",
    sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: () => true,
    renderTruth: () => ({ enabled: () => false, implementation: () => "mock", shaderCounts: () => ({ messages: 0, errors: 0 }), events: () => [] }),
  });
  ctx.globalThis = ctx;
  vm.runInContext(warmupSrc, ctx);
  vm.runInContext(wgpuSrc, ctx);

  const fakeMount = { setAttribute() {} };
  const fakeRenderer = { kind: "webgpu", shaderPrograms: () => ({ total: 1, pending: 1, failed: 0 }) };
  const warmupBundle = fakeWindow.__gosx_scene3d_warmup_api!.frame(fakeMount, {
    shaderWarmup: {
      postEffects: [{ kind: "dof" }, { kind: "taa" }],
      particles: [{ blend: "alpha", soft: true, compute: true, particleMask: true }],
    },
  }, fakeRenderer, (m: unknown) => m);
  assert.equal(warmupBundle.postEffects.length, 2);
  assert.equal(warmupBundle.warmupParticles.length, 1);

  const touched: Touched = { taaParticleMask: false, softPrepared: [], computeWarmed: false, postWarmed: [], pointsBlends: [] };
  const s = {
    device: rawDevice,
    waterState: { waterSystems: new Map() },
    meshState: { retainedMeshBufferStats: {}, retainedMeshAttributeCache: new Map(), retainedMeshAttributeEpoch: 0 },
    gpuRes: { textureCache: new Map(), defaultMaterialOwner: {} },
    selenaState: { frame: { time: 1 } },
    telemetryState: { presentationFormat: "bgra8unorm" },
    pipeState: { targetFormat: "rgba16float", activeSampleCount: 4, postEffectsSignature: "", warmupPreparedSignature: "", selectiveBloom: false, pbrShadowsActive: false },
    preparedPipelineKey: "",
    initialPipelinesPrepared: false,
    postProcessor: {
      preparePipelines(effects: { kind: string }[], samples: number) {
        touched.postSamples = samples;
        touched.postWarmed = effects.map((e) => e.kind);
      },
    },
    temporalAA: {
      prepare(formats: unknown[], _s: unknown, _m: unknown, _extra: unknown, particleMask: boolean) { touched.taaParticleMask = Boolean(formats.length && particleMask); },
    },
    softParticles: {
      prepare(blends: string[]) { touched.softPrepared = blends.slice(); },
    },
  };
  ctx.getPointsPipeline = (_ps: unknown, _d: unknown, blend: string) => { touched.pointsBlends.push(blend); return {}; };
  fakeWindow.__gosx_scene3d_api.sceneWarmupComputeParticleBuiltin = (dev: unknown) => {
    assert.equal(dev, rawDevice);
    touched.computeWarmed = true;
    return Promise.resolve({ pipeline: {} });
  };
  const telemetryState = {
    canvas: { parentNode: { setAttribute() {}, removeAttribute() {} } },
    timing: { webGPUFrameSeq: 0 },
    draw: { lastCullSurvivors: null, selenaState: { frame: { time: 0 } } },
    pipelineGuard: { shadersCreated: 7, pipelinesCreated: 5, frameShadersStart: 4, framePipelinesStart: 3, snapshot() {} },
    executedPasses: ["shadow", "main-pbr", "post-depth-resolve", "post-dof", "taa"],
    shadowCasterCount: 2,
    shadowCasterDraws: 14,
    clusteredLightCount: 6,
    lastWebGPUFrameStats: null,
    spareFrameStats: {},
    webGPUFrameProof: {},
    webGPUConsecutiveFrameErrors: 0,
    webGPUAttributeSink: null,
    webGPUPendingAttributes: {},
    rendererResourcesDisposed: false,
  };
  const pipeState: Record<string, unknown> = s.pipeState;
  const meshState = s.meshState;
  const uniformState = { iblResources: { diagnostics: {} } };
  const drawState = {
    pointsAuthoredPipelineCache: new Map(), pointsAuthoredLayerFailed: new Map(), computeParticleSystems: new Map(),
    instancedCullSystems: new Map(),
  };
  const selenaState = { frame: { time: 1 }, pipelineCache: new Map(), computePipelineCache: new Map(), postPipelineCache: new Map() };
  const waterState = { waterSystems: new Map(), waterPoolPipelineCache: {} };
  pipeState.pipelineCache = {};
  pipeState.waterObjectMeshPipelineCache = {};
  const gpuRes = s.gpuRes;

  const basePrepared = { pbrPasses: { opaque: [], alpha: [], additive: [] }, pipelineVariantHash: "base", materialsHash: "", shadowPassHash: "" };
  ctx.prepareBundlePipelines(s, rawDevice, { materials: [], meshObjects: [], instancedMeshes: [], lights: [] }, basePrepared, [], false, warmupBundle);
  assert.equal(touched.postSamples, 4);
  assert.deepEqual(Array.from(touched.postWarmed), ["dof", "taa"]);
  assert.deepEqual(Array.from(touched.pointsBlends), ["alpha"]);
  assert.equal(touched.taaParticleMask, true);
  assert.deepEqual(Array.from(touched.softPrepared), ["alpha"]);
  assert.equal(touched.computeWarmed, true);

  // Verify real diagnostics + frame stats counters without relying on private stubs.
  ctx.publishWebGPUFrameStats(telemetryState, { volumetricGridDims: [160, 90, 64] });
  const diag = ctx.diagnostics({
    device: rawDevice,
    activePresentation: {},
    activePowerPreference: "high-performance",
    timingState: telemetryState.timing,
    meshState,
    uniformState,
    pipeState,
    selenaState,
    waterState,
    drawState,
    telemetryState,
    gpuRes,
    pipelineGuard: telemetryState.pipelineGuard,
    textureVariantContext: { backend: "webgpu", uploadReady: true, tokens: [] },
  });
  assert.deepEqual(Array.from(diag.executedPasses), ["shadow", "main-pbr", "post-depth-resolve", "post-dof", "taa"]);
  assert.equal(diag.clusteredLightCount, 6);
  assert.equal(diag.shadowCasterCount, 2);
  assert.deepEqual(Array.from(diag.volumetricGridDims), [160, 90, 64]);
  assert.equal(diag.shadersCreated, 7);
  assert.equal(diag.pipelinesCreated, 5);
  assert.equal(diag.frameShadersCreated, 3);
  assert.equal(diag.framePipelinesCreated, 2);
  assert.ok(counts().shaderCount >= 0);
});

test("shader warmup publishes changing pending labels without changing readiness", () => {
  const warmupSrc = transpileTS(fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/pipeline-warmup.ts"), "utf8"));
  const wgpuSrc = transpileTS(readSceneRendererBackendSrc("webgpu"));
  const fakeWindow: WarmupWindow = { __gosx_scene3d_api: { sceneWorldObjectRenderPass: () => "opaque", scenePBRObjectRenderPass: () => "opaque" } };
  const polls: Array<() => void> = [];
  const ctx = vm.createContext({
    console, Math, Object, Array, Float32Array, Uint32Array, Uint16Array, WeakMap, Map, Set, Promise,
    setTimeout, clearTimeout,
    requestAnimationFrame(callback: () => void) { polls.push(callback); return polls.length; },
    performance: { now: () => 123 },
    GPUBufferUsage: { STORAGE: 1, VERTEX: 2, UNIFORM: 4, COPY_DST: 8, INDEX: 16, COPY_SRC: 32 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16, COPY_DST: 2, STORAGE_BINDING: 8 },
    window: fakeWindow, globalThis: {},
    sceneNumber: (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) ? v : d,
    sceneReportPipelineFailure() {},
    sceneWebGPUPostPrecisionMode: () => "rgba16float",
    scenePBRDepthSort: () => {},
    scenePBRObjectRenderPass: () => "opaque",
    sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: () => true,
    renderTruth: () => ({ enabled: () => false, implementation: () => "mock", shaderCounts: () => ({ messages: 0, errors: 0 }), events: () => [] }),
  });
  ctx.globalThis = ctx;
  vm.runInContext(warmupSrc, ctx);
  vm.runInContext(wgpuSrc, ctx);

  const attributes = new Map<string, string>();
  const fakeMount = {
    setAttribute(name: string, value: string) { attributes.set(name, value); },
    removeAttribute(name: string) { attributes.delete(name); },
  };
  const count = { total: 27, pending: 1, failed: 0 };
  let pendingLabel = "27:gosx-post:fragmentMain";
  const fakeRenderer = { kind: "webgpu", shaderPrograms: () => ({ ...count, pendingLabel }) };
  const warmupAPI = fakeWindow.__gosx_scene3d_warmup_api!;
  const bundle = warmupAPI.frame(fakeMount, { shaderWarmup: { postEffects: [{ kind: "dof" }], particles: [] } }, fakeRenderer, (m: unknown) => m);
  warmupAPI.settle({ warmup: bundle }, "pending");
  const pendingAttribute = "data-gosx-scene3d-shaders-pending";
  assert.equal(attributes.get(pendingAttribute), "27:gosx-post:fragmentMain");
  assert.equal(count.total, 27);
  assert.equal(count.pending, 1);

  pendingLabel = "27:gosx-post:fragmentMain-updated";
  polls.shift()!();
  assert.equal(attributes.get(pendingAttribute), "27:gosx-post:fragmentMain-updated");
  assert.equal(count.total, 27);
  assert.equal(count.pending, 1);
  assert.equal(bundle.warmupState?.phase, "compiling");

  warmupAPI.settle({ warmup: bundle }, "submitted");
  assert.equal(attributes.has(pendingAttribute), false);
  assert.equal(attributes.get("data-gosx-scene3d-shaders"), "ready");
  assert.equal(bundle.warmupState?.phase, "ready");
});
