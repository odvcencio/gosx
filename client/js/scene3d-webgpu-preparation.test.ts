"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");

function loadSection(start: string, end: string, globals: Record<string, unknown> = {}) {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  const layouts = source.slice(source.indexOf("function wgpuHasLobeMaps("), source.indexOf("function wgpuLobeResources(")) +
    source.slice(source.indexOf("  function wgpuBundleNeedsFullLayouts("), source.indexOf("  function wgpuBGL("));
  const sidedness = source.slice(source.indexOf("  function wgpuObjectIsDoubleSided("), source.indexOf("  function wgpuPBRUsesLean("));
  const solidInstance = source.slice(source.indexOf("function wgpuSolidInstance("), source.indexOf("function wgpuSolidInstancePipeline("));
  const code = ts.transpileModule(layouts + sidedness + solidInstance + source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ window: { __gosx_scene3d_asset_ext: { uv1: { gpuWanted: () => "" } } }, ...globals });
  vm.runInContext(code, context);
  return context;
}

type PassCall = [name: string, first?: object | number, group?: object, offsets?: ArrayLike<number>];
interface PassDescriptor { colorAttachments: { view: object }[] }
interface RecordingPass {
  setPipeline(...args: [pipeline: object]): void;
  draw(...args: [vertexCount: number]): void;
  end(): void;
  setBindGroup?(...args: [slot: number, group: object, offsets: Uint32Array]): void;
}
interface FrameEncoder { beginRenderPass(desc: PassDescriptor): RecordingPass; finish(): PassCall[] }
interface PipelineGuard {
  pending: number; framePipelinesReady: boolean;
  canvasView?: object; canvasContext?: { getCurrentTexture(): { createView(): object } };
}

// What the pipeline choice reads from a draw and its material.
interface DrawMaterial { detail?: boolean; selena?: boolean }
interface DrawObject { directVertices?: boolean; negative?: boolean; depthWrite?: boolean; skin?: object }

function encoderFixture() {
  const calls: PassCall[] = [];
  const pass: RecordingPass = { setPipeline(...args) { calls.push(["pipeline", ...args]); }, draw(...args) { calls.push(["draw", ...args]); }, end() { calls.push(["end"]); } };
  const encoder: FrameEncoder = { beginRenderPass() { return pass; }, finish() { return calls; } };
  const guard: PipelineGuard = { pending: 0, framePipelinesReady: false };
  return { calls, pass, encoder, guard };
}

test("ready frame pipelines use the native encoder and pass without recording", () => {
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const h = encoderFixture(); h.guard.framePipelinesReady = true;
  const encoder = api.wgpuTrackFrameEncoder(h.encoder, h.guard);
  assert.equal(encoder, h.encoder);
  assert.equal(encoder.beginRenderPass({ colorAttachments: [] }), h.pass);
});

test("pass wrappers are cached and preserve missing optional methods", () => {
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const h = encoderFixture();
  const pass = api.wgpuTrackFrameEncoder(h.encoder, h.guard).beginRenderPass({ colorAttachments: [] });
  assert.equal(pass.draw, pass.draw);
  assert.equal(pass.executeBundles, undefined);
  assert.equal(pass.setScissorRect, undefined);
});

test("pipeline preparation hits across orbit and resize and invalidates material variants", () => {
  let pbrCalls = 0;
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null, getPBRPipeline: () => { pbrCalls++; return {}; }, getShadowPipeline: () => ({}),
    pbrVariant: (_ps: unknown, _gr: unknown, _dev: unknown, material?: DrawMaterial) => Boolean(material && material.detail),
    sceneAffineDeterminant: () => 1, sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_object: unknown, _material: unknown, depth: boolean) => depth, sceneOverlayDepthState: (_object: unknown, depth: boolean) => depth, scenePBRObjectBlendPass: () => "opaque",
    webGPUObjectIsSkinned: () => false, pipelineGuard: { pending: 0 },
  });
  const s = { initialPipelinesPrepared: false, preparedPipelineKey: "", pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false }, gpuRes: {}, meshState: {}, telemetryState: {} }, device = {};
  const bundle = { materials: [{}], lights: [], instancedMeshes: [], waterSystems: [] };
  const prepared = { signature: "camera-one", materialsHash: "material-one", shadowPassHash: "shadow-one", pipelineVariantHash: "opaque-ccw", pbrPasses: { opaque: [{ materialIndex: 0 }], alpha: [], additive: [] } };
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  const first = pbrCalls;
  api.prepareBundlePipelines(s, device, bundle, { ...prepared, signature: "orbit-and-resize" }, [], false);
  assert.equal(pbrCalls, first, "camera and viewport changes must not walk every draw again");
  api.prepareBundlePipelines(s, device, bundle, { ...prepared, materialsHash: "material-two" }, [], false);
  assert.ok(pbrCalls > first);
});


test("glass gets the shader that reads the scene behind it", () => {
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle");
  const full = (material: object) => api.wgpuBundleNeedsFullLayouts({ materials: [{}, material] }, {});
  assert.equal(full({ transmission: 1, thickness: 0.4 }), true, "clear glass");
  assert.equal(full({ transmission: 0.12, clearcoat: 0.9 }), true, "a little transmission");
  assert.equal(full({ transmission: 0 }), false, "an opaque material keeps the small shader");
  assert.equal(full({ clearcoat: 1, sheen: 1 }), false, "other lobes need no scene texture");
});

test("deferred canvas replay preserves optional methods and snapshots dynamic offsets", () => {
  const h = encoderFixture(), sentinel = {}, view = {}, offsets = new Uint32Array([16]);
  h.pass.setBindGroup = (...args) => h.calls.push(["group", ...args]);
  let acquired = 0, descriptor!: PassDescriptor;
  h.encoder.beginRenderPass = desc => { descriptor = desc; return h.pass; };
  h.guard.canvasView = sentinel;
  h.guard.canvasContext = { getCurrentTexture: () => { acquired++; return { createView: () => view }; } };
  const api = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice", { GPURenderPassEncoder: { prototype: h.pass } });
  const encoder = api.wgpuTrackFrameEncoder(h.encoder, h.guard);
  const pass = encoder.beginRenderPass({ colorAttachments: [{ view: sentinel }] });
  assert.equal(pass.executeBundles, undefined);
  assert.equal(pass.setScissorRect, undefined);
  assert.equal(pass.draw, pass.draw);
  pass.setBindGroup(0, {}, offsets); offsets[0] = 32;
  pass.draw(3); pass.end();
  assert.equal(acquired, 0); assert.equal(h.calls.length, 0);
  encoder.finish();
  assert.equal(acquired, 1); assert.equal(descriptor.colorAttachments[0].view, view);
  assert.equal(h.calls[0][3]![0], 16);
  assert.deepEqual(h.calls.slice(1), [["draw", 3], ["end"]]);
});

test("preparation selects drawn reflection, Selena, skin+morph and instanced cull variants", () => {
  const calls: unknown[][] = [];
  const pipeState = { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false }, gpuRes = {}, device = {}, getSelenaPipeline = () => null;
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline,
    getObjectSelenaPipeline: (_getSelena: unknown, _object: unknown, material: DrawMaterial) => material.selena ? {} : null,
    getPBRPipeline: (_ps: unknown, _dev: unknown, ...args: unknown[]) => calls.push(["pbr", ...args]), getShadowPipeline: (...args: unknown[]) => calls.push(["shadow", ...args]),
    pbrVariant: (_ps: unknown, _gr: unknown, _dev: unknown, material?: DrawMaterial) => Boolean(material && material.detail),
    sceneWebGPUObjectReflected: (object: DrawObject) => !!object.directVertices && object.negative,
    sceneTransmissionDepthWrite: (object: DrawObject, _material: unknown, depth: boolean) => object.depthWrite ?? depth, sceneOverlayDepthState: (_object: unknown, depth: boolean) => depth, scenePBRObjectBlendPass: () => "alpha",
    webGPUObjectIsSkinned: (object: DrawObject) => !!object.skin,
    ensureElioSkinPipeline: () => calls.push(["skin"]), ensureComputedMorphPipeline: () => calls.push(["morph"]),
    instancedMeshMaterial: (mesh: { materialIndex: number }, materials: DrawMaterial[]) => materials[mesh.materialIndex], scenePBRObjectRenderPass: () => "alpha",
    getPBRInstancedPipeline: (_ps: unknown, _dev: unknown, ...args: unknown[]) => calls.push(["instanced", ...args]), getPBRInstancedCullPipeline: (_ps: unknown, _dev: unknown, ...args: unknown[]) => calls.push(["cull", ...args]),
    getShadowInstancedPipeline: () => calls.push(["shadow-instanced"]), pipelineGuard: { pending: 0 },
    wgpuInstancedAuthoredPipeline: () => null,
    wgpuShadowCaster: (light: { castShadow?: boolean }) => !!light.castShadow,
  });
  const s = { initialPipelinesPrepared: false, preparedPipelineKey: "", pipeState, gpuRes, meshState: {}, telemetryState: {} };
  const bundle = { materials: [{}, { selena: true }], lights: [{ castShadow: true }], instancedMeshes: [{ materialIndex: 0, cull: true, depthWrite: true }] };
  const prepared = { pipelineVariantHash: "variants", materialsHash: "materials", shadowPassHash: "shadow", pbrPasses: {
    opaque: [{ materialIndex: 0, negative: true, castShadow: true }, { materialIndex: 1, skin: {}, computedMorph: {} }],
    alpha: [{ materialIndex: 0, negative: true, directVertices: true }], additive: [],
  } };
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.deepEqual(calls.filter(c => c[0] === "pbr"), [["pbr", "opaque", true, "ccw", false, "", false], ["pbr", "alpha", false, "cw", false, "", false]]);
  assert.ok(calls.some(c => c[0] === "skin")); assert.ok(calls.some(c => c[0] === "morph"));
  assert.ok(calls.some(c => c[0] === "instanced" && c[2] === true));
  assert.equal(calls.filter(c => c[0] === "cull").length, 0, "matrix compaction shares the direct draw layout");
  Object.assign(bundle.instancedMeshes[0], { cullKernelWGSL: "custom" });
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.ok(calls.some(c => c[0] === "cull" && c[2] === true), "authored kernels need the pick-data layout");
  const first = calls.length;
  bundle.instancedMeshes[0].depthWrite = false;
  api.prepareBundlePipelines(s, device, bundle, prepared, [], false);
  assert.ok(calls.length > first, "instanced variant changes invalidate preparation at the same mesh count");
});

// The compile calls of the fake device. The test gives them stand-ins.
interface CompilingDevice {
  createComputePipeline(desc: object): object; createComputePipelineAsync?(desc: object): Promise<object>;
  createRenderPipeline(desc: object): object; createRenderPipelineAsync?(desc: object): Promise<object>;
}

test("fake async pipeline compilation settles and rejects in a microtask", async () => {
  const { makeFakeGPUDevice, makeFakeGPUDeviceForPoints } = require("./runtime-test-harness.ts");
  const fake: { device: CompilingDevice } = makeFakeGPUDevice();
  let compiled = false;
  fake.device.createComputePipeline = () => { compiled = true; return {}; };
  const pending = fake.device.createComputePipelineAsync!({});
  assert.ok(pending instanceof Promise); assert.equal(compiled, false);
  await pending; assert.equal(compiled, true);
  fake.device.createComputePipeline = () => { throw new Error("invalid compute"); };
  await assert.rejects(fake.device.createComputePipelineAsync!({}), /invalid compute/);
  const points: { device: CompilingDevice } = makeFakeGPUDeviceForPoints();
  points.device.createRenderPipeline = () => { throw new Error("invalid render"); };
  await assert.rejects(points.device.createRenderPipelineAsync!({ label: "gosx-pbr-opaque" }), /invalid render/);
});

type SkinStream = "positions" | "joints" | "weights" | "normals" | "tangents";
interface SkinVertices extends Record<SkinStream, Float32Array> { count: number; _gosxWGPUElioSkinVertexData?: object }
interface TrackedBuffer { size: number; destroyed: boolean; destroy(): void }

test("the skin input buffer is exactly the packed size, so a player whose gear shrinks does not read his normals from the wrong region", () => {
  // The skin kernel takes its vertex count from arrayLength(&verts) and puts the
  // normal and tangent regions at count and 2 * count; the draw reads them at the
  // padded count it packed. A buffer left larger after the count shrank (gear
  // taken off in a substitution) made the two disagree: flat, blocky shading.
  const written: number[][] = [];
  const tracked = new Set<TrackedBuffer>();
  const meshState = { pointsEntryGPUBuffers: tracked };
  const stream = (count: number, tuple: number) => new Float32Array(count * tuple);
  const vertices = (count: number): SkinVertices => ({ count, positions: stream(count, 3), joints: stream(count, 4), weights: stream(count, 4), normals: stream(count, 3), tangents: stream(count, 4) });
  const api = loadSection("  function webGPUElioSkinVertexBuffer", "  function webGPUElioEnsureOutputBuffer", {
    GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 },
    webGPUDirectAttribute: (obj: { vertices: SkinVertices }, key: SkinStream) => obj.vertices[key],
    webGPUDefaultAttributeData: (_state: unknown, obj: { vertices: SkinVertices }, key: SkinStream) => obj.vertices[key],
    wgpuSameItems: (a: unknown[], b: unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]),
    wgpuPackElioSkinVertices: (_key: unknown, _count: unknown, padded: number) => new Uint8Array(padded * 72),
    wgpuTrackedBufferSize: (buffer: TrackedBuffer) => buffer.size,
    wgpuCreateTrackedBuffer: (state: typeof meshState, _device: unknown, _usage: unknown, size: number) => { const buffer = { size, destroyed: false, destroy() { this.destroyed = true; } }; state.pointsEntryGPUBuffers.add(buffer); return buffer; },
  });
  const device = { queue: { writeBuffer: (buffer: TrackedBuffer, _at: number, bytes: Uint8Array) => written.push([buffer.size, bytes.byteLength]) } };
  const object = { vertices: vertices(100) };
  const first = api.webGPUElioSkinVertexBuffer(meshState, device, object, 100, 128, 5);
  assert.equal(first.size, 128 * 72);
  object.vertices = Object.assign(vertices(60), { _gosxWGPUElioSkinVertexData: object.vertices._gosxWGPUElioSkinVertexData });
  const smaller = api.webGPUElioSkinVertexBuffer(meshState, device, object, 60, 64, 5);
  assert.equal(smaller.size, 64 * 72, "the buffer is the new packed size, not the old larger one");
  assert.equal(first.destroyed, true, "the larger buffer is released");
  assert.ok(!tracked.has(first));
  assert.deepEqual(written.at(-1), [64 * 72, 64 * 72]);
});

test("prepareBundlePipelines pre-warms points and compute-particle variants and clears warmPipelineKey", () => {
  const calls: Array<unknown[]> = [];
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null,
    getPBRPipeline: () => ({}),
    getShadowPipeline: () => ({}),
    getPointsVertexPipeline: (_ps: unknown, _dev: unknown, blend: unknown, dw: unknown) => { calls.push(["points-builtin", blend, dw]); return {}; },
    getPointsPipeline: (_ps: unknown, _dev: unknown, blend: unknown, dw: unknown) => { calls.push(["cp-builtin", blend, dw]); return {}; },
    buildAuthoredParticleOrPointsPipelineAsync: (_ds: unknown, _dev: unknown, _entry: unknown, blend: unknown, dw: unknown, id: unknown, isCP: unknown) => { calls.push([isCP ? "cp-authored" : "points-authored", id, blend, dw]); return null; },
    pbrVariant: () => false,
    sceneNumber: (v: unknown, d: number) => (typeof v === "number" ? v : d),
    sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_o: unknown, _m: unknown, depth: unknown) => depth,
    sceneOverlayDepthState: (_o: unknown, depth: unknown) => depth,
    scenePBRObjectBlendPass: () => "opaque",
    webGPUObjectIsSkinned: () => false,
    wgpuShadowCaster: () => false,
  });
  const s = {
    initialPipelinesPrepared: false,
    preparedPipelineKey: "",
    warmPipelineKey: "stale",
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: false },
    drawState: { pointsAuthoredLayerFailed: new Map<string, boolean>() },
    gpuRes: {},
    meshState: {},
    telemetryState: {},
  };
  const bundle = {
    materials: [],
    lights: [],
    instancedMeshes: [],
    waterSystems: [],
    points: [
      { id: "stars", count: 100, blendMode: "additive", depthWrite: false, customVertexWGSL: "v", customFragmentWGSL: "f" },
      { id: "dust", count: 50, blendMode: "alpha", depthWrite: false },
    ],
    computeParticles: [
      { id: "cp-0", count: 64, material: { blendMode: "additive" }, renderVertexWGSL: "rv", renderFragmentWGSL: "rf" },
    ],
  };
  const prepared = { signature: "s1", materialsHash: "m1", shadowPassHash: "sh1", pipelineVariantHash: "v1", pbrPasses: { opaque: [], alpha: [], additive: [], overlay: [] } };
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.equal(s.warmPipelineKey, "");
  assert.deepEqual(calls, [
    ["points-authored", "stars", "additive", false],
    ["points-builtin", "additive", false],
    ["points-builtin", "alpha", false],
    ["cp-authored", "cp-0", "additive", false],
    ["cp-builtin", "additive", false],
  ]);
  const countAfterFirst = calls.length;
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.equal(calls.length, countAfterFirst, "repeat calls hit preparedPipelineKey cache");
});

test("buildAuthoredParticleOrPointsPipelineAsync reuses one shader module when vertex and fragment WGSL match", async () => {
  const createdModules: Array<{ label: string }> = [];
  const modHelper = loadSection("  function wgpuAuthoredShaderModules", "  function wgpuPointBlendMode", {
    renderTruth: () => ({ captureShaderInfo() {} }),
  });
  const api = loadSection("  function wgpuAuthoredSource", "  function ensurePointsAuthoredUserUniformBuffer", {
    renderTruth: () => ({ captureShaderInfo() {} }),
    wgpuAuthoredShaderModules: modHelper.wgpuAuthoredShaderModules,
    sceneReportPipelineFailure: () => {},
    sceneShaderModuleError: async () => null,
    wgpuBlendState: () => undefined,
    WGPU_POINTS_INSTANCE_VERTEX_LAYOUT: [],
    wgpuAuthoredFragment: (entry: { customFragmentWGSL: string }) => ({ wgsl: entry.customFragmentWGSL, specular: false }),
    wgpuDropSpecular: () => {},
    sceneWebGPUColorTarget: () => [],
    sceneWebGPUColorFragment: (module: unknown) => ({ module }),
  });
  const drawState = {
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1 },
    pointsAuthoredPipelineCache: new Map<string, unknown>(),
    pointsAuthoredLayerFailed: new Map<string, boolean>(),
    pointsAuthoredVertexPipelineLayout: {},
    pointsAuthoredStoragePipelineLayout: {},
    deviceStillActive: () => true,
  };
  const pipelineDescs: Array<{ vertex: { module: unknown }; fragment: { module: unknown } }> = [];
  const device = {
    createShaderModule: (desc: { label: string }) => { const m = { label: desc.label }; createdModules.push(m); return m; },
    createRenderPipelineAsync: async (desc: { vertex: { module: unknown }; fragment: { module: unknown } }) => {
      pipelineDescs.push(desc);
      return {};
    },
  };
  const combined = "@vertex fn vertexMain() {} @fragment fn fragmentMain() {}";
  api.buildAuthoredPointsVertexPipelineAsync(drawState, device, { customVertexWGSL: combined, customFragmentWGSL: combined }, "additive", false, "layer-a");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(createdModules.length, 1, "identical WGSL creates one shader module instead of two");
  assert.equal(pipelineDescs.length, 1, "authored pipeline compilation runs once");
  assert.equal(pipelineDescs[0].vertex.module, createdModules[0], "vertex stage references the single shared shader module");
  assert.equal(pipelineDescs[0].fragment.module, createdModules[0], "fragment stage references the exact same shared shader module");
  assert.equal(drawState.pointsAuthoredLayerFailed.get("layer-a"), undefined, "pipeline build succeeds without fallback");
});

test("empty-to-populated point layer invalidates warmPipelineKey and uses guarded encoder", () => {
  const builtinCalls: Array<[string, boolean]> = [];
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    getSelenaPipeline: () => null,
    getObjectSelenaPipeline: () => null, getPBRPipeline: () => ({}), getShadowPipeline: () => ({}),
    pbrVariant: () => false, sceneAffineDeterminant: () => 1, sceneWebGPUObjectReflected: () => false,
    sceneTransmissionDepthWrite: (_o: unknown, _m: unknown, d: boolean) => d,
    sceneOverlayDepthState: () => ({ depthWrite: false }),
    scenePBRObjectRenderPass: () => "opaque", scenePBRObjectBlendPass: () => "opaque",
    instancedMeshMaterial: () => null, instancedMeshUsesCull: () => false,
    getPBRInstancedPipeline: () => ({}), getPBRInstancedCullPipeline: () => ({}), getShadowInstancedPipeline: () => ({}),
    buildDrawList: () => ({ opaque: [], alpha: [], additive: [], overlay: [] }),
    sceneNumber: (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb),
    buildAuthoredParticleOrPointsPipelineAsync: () => null,
    getPointsVertexPipeline: (_ps: unknown, _dev: unknown, blend: string, dw: boolean) => { builtinCalls.push([blend, dw]); return {}; },
    getPointsPipeline: () => ({}),
    syncComputeParticleSystems: () => {},
    sceneWebGPUWaterAPI: () => null,
    wgpuCreatePostProcessor: () => ({ prepare: () => {} }),
    reportWebGPUFrameError: () => {},
  });
  const encApi = loadSection("  function wgpuReplayFrameCommands", "  function wgpuGuardDevice");
  const s = {
    pipeState: { targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, _lp: false },
    drawState: { pointsAuthoredLayerFailed: new Map(), computeParticleSystems: new Map() },
    preparedPipelineKey: "",
    warmPipelineKey: "",
    telemetryState: { presentationFormat: "bgra8unorm" },
  };
  const prepared = { pipelineVariantHash: "pv", materialsHash: "mh", shadowPassHash: "sh", pbrPasses: { opaque: [], alpha: [], additive: [], overlay: [] } };
  const layer = { id: "stars", count: 0, blendMode: "additive", depthWrite: false };
  const bundle = { objects: [], materials: [], lights: [], points: [layer], computeParticles: [] };

  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.deepEqual(builtinCalls, [], "zero-count point layer skips pipeline preparation");
  const emptyKey = s.preparedPipelineKey;
  s.warmPipelineKey = emptyKey;

  layer.count = 1;
  api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  assert.notEqual(s.preparedPipelineKey, emptyKey, "populating a zero-count point layer changes preparedPipelineKey");
  assert.equal(s.warmPipelineKey, "", "populating a zero-count point layer clears warmPipelineKey");
  assert.deepEqual(builtinCalls, [["additive", false]], "populated point layer triggers pipeline preparation");

  const h = encoderFixture();
  h.guard.framePipelinesReady = Boolean(s.warmPipelineKey && s.warmPipelineKey === s.preparedPipelineKey);
  const tracked = encApi.wgpuTrackFrameEncoder(h.encoder, h.guard);
  assert.notEqual(tracked, h.encoder, "unwarmed transition uses guarded encoder rather than raw native encoder");
});

test("wgpuTrackInFlight and wgpuTrimTransientTargets pace GPU submits and free idle VRAM", async () => {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts") as { readSceneRendererBackendSrc: (b: string) => string };
  const webgpuSrc = readSceneRendererBackendSrc("webgpu");
  const start = webgpuSrc.indexOf("  function wgpuTrackInFlight");
  const endMarker = webgpuSrc.indexOf("  function wgpuSetLifecycle", start);
  const end = webgpuSrc.indexOf("\n", endMarker);
  assert.ok(start >= 0 && end > start, "expected WebGPU pacing helpers in renderer source");
  const destroyed: string[] = [];
  let postTrimmed = 0, specDisposed = 0;
  const code = ts.transpileModule(webgpuSrc.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const ctx = vm.createContext({
    Date,
    Math,
    Promise,
    wgpuSafeDispose: (fn: () => void) => { try { fn(); } catch (_e) {} },
    destroyRendererGPUResource: (r: { destroy?: () => void } | null) => { if (r && r.destroy) r.destroy(); },
    sceneWebGPUWaterAPI: () => ({ setLifecycle: () => "water-ok" }),
  });
  vm.runInContext(code, ctx);
  const api = ctx as unknown as {
    wgpuTrackInFlight: (t: Record<string, unknown>, d: Record<string, unknown>) => void;
    wgpuSetLifecycle: (s: Record<string, unknown>, st: Record<string, unknown>) => unknown;
  };
  let resolveWork!: () => void;
  const telemetry = { webGPUFrameProof: {} as { inFlight?: number; inFlightAt?: number } };
  api.wgpuTrackInFlight(telemetry, { queue: { onSubmittedWorkDone: () => new Promise<void>((r) => { resolveWork = r; }) } });
  assert.equal(telemetry.webGPUFrameProof.inFlight, 1);
  resolveWork();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(telemetry.webGPUFrameProof.inFlight, 0);

  const mkTex = (name: string) => ({ destroy: () => { destroyed.push(name); } });
  const ps: Record<string, unknown> = {
    mainDepthTexture: mkTex("depth"), mainDepthView: {}, mainDepthWidth: 800, mainDepthHeight: 600,
    mainMSAATexture: mkTex("msaa"), mainMSAAView: {}, mainMSAAWidth: 800, mainMSAAHeight: 600,
    nrT: mkTex("nrT"), nrV: {}, nrD: mkTex("nrD"), nrDV: {}, nrW: 800, nrH: 600, sssT: mkTex("sssT"), sssV: {},
  };
  const state = {
    telemetryState: { rendererResourcesDisposed: false },
    pipeState: ps,
    postProcessor: { trimTargets: () => { postTrimmed++; } },
    specularTarget: { dispose: () => { specDisposed++; } },
    waterState: {},
  };
  assert.equal(api.wgpuSetLifecycle(state, { active: false, trim: true }), "water-ok");
  assert.equal(postTrimmed, 1);
  assert.equal(specDisposed, 1);
  assert.deepEqual(destroyed, ["depth", "msaa", "nrT", "nrD", "sssT"]);
  assert.equal(ps.mainDepthWidth, 0);
  assert.equal(ps.mainMSAATexture, null);
  assert.equal(ps.nrW, 0);
});

test("mount.ts keeps paused scenes silent on hub-event/css and paces passive renders under maxFrameRate", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const mountSrc = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount.ts"), "utf8");
  assert.match(mountSrc, /const passiveScheduled = scheduledRender && animation\.wants && \(lastRenderReason === "hub-event" \|\| lastRenderReason === "hub-motion" \|\| lastRenderReason === "css" \|\|/);
  assert.match(mountSrc, /lastRenderReason === "pose-frame" && frameOwner\.hook && sceneAnimationFrameIntervalMS\(animation\.reason\) > 0/);
  assert.match(mountSrc, /if \(scheduledRender && !passiveScheduled\) \{ if \(typeof now === "number"\) lastAnimationFrameAt = now; renderFrame\(now, lastRenderReason \|\| "refresh"\); return; \}/);
  assert.match(mountSrc, /if \(!animationPaused\) scheduleRender\(reason \|\| "css"\);/);
  assert.match(mountSrc, /if \(\(cameraChanged \|\| modelChanged \|\| liveChanged\) && !animationPaused\) \{/);
});

test("enabling the point atlas prepares the shadowed variant before the first draw", () => {
  const api = loadSection("  function prepareBundlePipelines", "  function supportsBundle", {
    wgpuShadowCaster: (light: { kind: string; castShadow: boolean }) => light.kind !== "point" && light.castShadow,
    wgpuShadowCasterIncludesPoint: (light: { castShadow: boolean }) => light.castShadow,
    getShadowPipeline: () => ({}),
  });
  const pipeState: { targetFormat: string; activeSampleCount: number; pbrShadowsActive?: boolean } =
    { targetFormat: "rgba8unorm", activeSampleCount: 1 };
  const s = { pipeState, warmPipelineKey: "", preparedPipelineKey: "" };
  const bundle = { lights: [{ kind: "point", castShadow: true }], shadowAtlas: false, shadowAtlasMaxPixels: 0 };
  const prepared = { shadowPassHash: "fixed-lights", pbrPasses: {} };
  const prepare = () => api.prepareBundlePipelines(s, {}, bundle, prepared, [], false);
  prepare();
  // A casting point light turns the atlas on by itself.
  assert.equal(s.pipeState.pbrShadowsActive, true);
  s.warmPipelineKey = s.preparedPipelineKey;
  bundle.shadowAtlas = true;
  prepare();
  assert.equal(s.pipeState.pbrShadowsActive, true);
  assert.equal(s.warmPipelineKey, "");
  s.warmPipelineKey = s.preparedPipelineKey;
  bundle.shadowAtlasMaxPixels = 1;
  prepare();
  assert.equal(s.warmPipelineKey, "", "dropping tiles can select an unshadowed pipeline");
});
