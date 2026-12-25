"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

// A scene that is at rest. The runtime sets _settling while its picture still improves.
interface StillState { postEffects?: { kind: string }[]; environment?: object; _settling?: boolean }

function sceneCore() {
  const context = vm.createContext({ window: {}, console });
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts",
    "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts",
    "10-runtime-scene-core.ts", "15-scene-draw-plan.ts", "15b-scene-planner.ts"]) {
    let source = fs.readFileSync(path.join(__dirname, "bootstrap-src", name), "utf8");
    if (name === "10-runtime-scene-core.ts") source = source.slice(0, source.indexOf("// Scene3D shared API"));
    vm.runInContext(source, context, { filename: name });
  }
  return context;
}

function sourceSection(file: string, start: string | RegExp, end: string | RegExp, context: import("node:vm").Context) {
  const source = file.includes("\n") ? file : fs.readFileSync(path.join(__dirname, file), "utf8");
  const first = start instanceof RegExp ? source.search(start) : source.indexOf(start);
  const last = end instanceof RegExp ? (first < 0 ? -1 : first + source.slice(first).search(end)) : source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `section ${start} exists in ${file}`);
  vm.runInContext(stripTypeScriptTypes(source.slice(first, last), { mode: "strip" }), context, { filename: file });
  return context;
}

test("vertex normalization hits by immutable revision and misses after edits", () => {
  const api = sceneCore();
  const raw = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], immutable: true, revision: 0 };
  const first = api.sceneNormalizeMeshVertexDataCached(raw);
  assert.equal(api.sceneNormalizeMeshVertexDataCached(raw), first);
  raw.positions[0] = 4;
  raw.revision = 1;
  const revised = api.sceneNormalizeMeshVertexDataCached(raw);
  assert.notEqual(revised, first);
  assert.equal(revised.positions[0], 4);
  assert.notEqual(api.sceneNormalizeMeshVertexDataCached({ ...raw }), revised);
  raw.immutable = false;
  raw.positions[0] = 8;
  assert.equal(api.sceneNormalizeMeshVertexDataCached(raw).positions[0], 8);
  raw.positions[0] = 9;
  assert.equal(api.sceneNormalizeMeshVertexDataCached(raw).positions[0], 9);
});

interface InstancedMeshState { instancedMeshes: { _cachedTransforms?: Float32Array }[] }

test("instanced transform cache follows the same ID and clears on replacement or remount", () => {
  const api = sceneCore();
  const state: InstancedMeshState = { instancedMeshes: [] };
  api.applySceneInstancedMeshesCommand(state, { instancedMeshes: [{ id: "a", count: 1, transforms: Array(16).fill(1) }] });
  state.instancedMeshes[0]._cachedTransforms = new Float32Array(16);
  const cached = state.instancedMeshes[0]._cachedTransforms;
  api.applySceneInstancedMeshesCommand(state, { instancedMeshes: [{ id: "a", count: 1 }] });
  assert.equal(state.instancedMeshes[0]._cachedTransforms, cached);
  api.applySceneInstancedMeshesCommand(state, { instancedMeshes: [{ id: "a", count: 1, transforms: Array(16).fill(2) }] });
  assert.equal(state.instancedMeshes[0]._cachedTransforms, undefined);
  state.instancedMeshes[0]._cachedTransforms = cached;
  api.applySceneInstancedMeshesCommand(state, { instancedMeshes: [{ id: "b", count: 1 }] });
  assert.equal(state.instancedMeshes[0]._cachedTransforms, undefined);
  const remount: InstancedMeshState = { instancedMeshes: [] };
  api.applySceneInstancedMeshesCommand(remount, { instancedMeshes: [{ id: "a", count: 1 }] });
  assert.equal(remount.instancedMeshes[0]._cachedTransforms, undefined);

  const reordered: InstancedMeshState = { instancedMeshes: [] };
  api.applySceneInstancedMeshesCommand(reordered, { instancedMeshes: [{ id: "a", count: 1 }, { id: "b", count: 1 }] });
  reordered.instancedMeshes[0]._cachedTransforms = cached;
  api.applySceneInstancedMeshesCommand(reordered, { instancedMeshes: [{ id: "b", count: 1 }, { id: "a", count: 1 }] });
  assert.equal(reordered.instancedMeshes[1]._cachedTransforms, cached);
});

test("planner vertex scans hit by revision and invalidate on resize and material edits", () => {
  const api = sceneCore();
  const vertices = { count: 3, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array(9), uvs: new Float32Array(6), immutable: true, revision: 0 };
  const scans = () => vm.runInContext("scenePlannerTelemetryState.fullVertexHashScans", api);
  const initial = scans();
  const first = api.scenePlannerHashMeshVertices(123, vertices);
  assert.equal(scans(), initial + 1);
  assert.equal(api.scenePlannerHashMeshVertices(123, vertices), first);
  assert.equal(scans(), initial + 1);
  api.scenePlannerHashMeshVertices(123, { ...vertices });
  assert.equal(scans(), initial + 2);
  vertices.positions[0] = 2;
  vertices.revision = 1;
  assert.notEqual(api.scenePlannerHashMeshVertices(123, vertices), first);
  assert.equal(scans(), initial + 3);
  vertices.immutable = false;
  vertices.positions[0] = 3;
  api.scenePlannerHashMeshVertices(123, vertices);
  vertices.positions[0] = 4;
  api.scenePlannerHashMeshVertices(123, vertices);
  assert.equal(scans(), initial + 5);

  const bundle = { materials: [{ color: "#112233" }] };
  const camera = { x: 0, y: 0, z: 5 };
  const viewport = { cssWidth: 640, cssHeight: 360, pixelWidth: 640, pixelHeight: 360, pixelRatio: 1 };
  const signature = api.scenePreparedSignature(bundle, camera, viewport);
  assert.equal(api.scenePreparedSignature(bundle, camera, viewport), signature);
  // Camera and viewport reach the renderer as uniforms; they do not rebuild the plan.
  assert.equal(api.scenePreparedSignature(bundle, camera, { ...viewport, cssWidth: 800, pixelWidth: 800 }), signature);
  assert.equal(api.scenePreparedSignature(bundle, { ...camera, x: 3, fov: 80 }, viewport), signature);
  bundle.materials[0].color = "#445566";
  assert.notEqual(api.scenePreparedSignature(bundle, camera, viewport), signature);
});

test("shared instance color parsing retains cache hits and bounds string entries", () => {
  let parses = 0;
  const api = vm.createContext({
    sceneColorRGBA: (value: unknown) => { parses += 1; return [value, 1, 1, 1]; },
  });
  const ts = require("../runtime/node_modules/typescript");
  const source = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/instanced-data.ts"), "utf8");
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, api);
  const first = api.sceneInstancedPreparedColor("#112233");
  assert.equal(api.sceneInstancedPreparedColor("#112233"), first);
  assert.equal(parses, 1);
  api.sceneInstancedPreparedColor("#445566");
  assert.equal(parses, 2);
  for (let i = 0; i < 512; i++) api.sceneInstancedPreparedColor("color-" + i);
  assert.notEqual(api.sceneInstancedPreparedColor("#112233"), first);
  assert.equal(parses, 515, "a bounded cache reparses an evicted color");
  const mutableColor = {};
  api.sceneInstancedPreparedColor(mutableColor);
  api.sceneInstancedPreparedColor(mutableColor);
  assert.equal(parses, 517, "mutable non-string colors cannot reuse a parsed snapshot");
});

test("WebGL constant and rigid key caches hit and invalidate", () => {
  const api = vm.createContext({});
  sourceSection(readSceneRendererBackendSrc("webgl"), "  var sceneGLConstantCache = new WeakMap();",
    "  function scenePBRHDRIBLTextureMinimum(", api);
  let queries = 0;
  const gl = { getParameter: () => ++queries };
  assert.equal(api.sceneCachedGLParameter(gl, 1), 1);
  assert.equal(api.sceneCachedGLParameter(gl, 1), 1);
  assert.equal(queries, 1);
  api.sceneCachedGLParameter(gl, 2);
  assert.equal(queries, 2);
  api.sceneInvalidateGLConstantCache(gl); // Renderer disposal on context loss.
  assert.equal(api.sceneCachedGLParameter(gl, 1), 3);
  assert.equal(queries, 3);
  const restoredGL = { getParameter: () => ++queries };
  api.sceneCachedGLParameter(restoredGL, 1);
  assert.equal(queries, 4);

  const owner = Object.freeze({});
  const rigid = { resourceOwner: owner, materialIndex: 0, vertexCount: 12,
    geometryRevision: 0, receiveShadow: false, castShadow: false,
    depthWrite: true, doubleSided: false };
  const key = api.sceneRigidBatchKey(rigid, true);
  const record = vm.runInContext("sceneRigidBatchKeyCache.get(owner)", Object.assign(api, { owner }));
  assert.equal(api.sceneRigidBatchKey(rigid, true), key);
  assert.equal(vm.runInContext("sceneRigidBatchKeyCache.get(owner)", api), record);
  rigid.materialIndex = 1;
  assert.notEqual(api.sceneRigidBatchKey(rigid, true), key);
  assert.notEqual(vm.runInContext("sceneRigidBatchKeyCache.get(owner)", api), record);
  assert.notEqual(api.sceneRigidBatchKey(rigid, false), api.sceneRigidBatchKey(rigid, true));
  const mutableOwner: { _rigidBatchKeyCache?: { key: string } } = {};
  const mutableRigid = { ...rigid, resourceOwner: mutableOwner };
  const mutableKey = api.sceneRigidBatchKey(mutableRigid, true);
  assert.equal(api.sceneRigidBatchKey(mutableRigid, true), mutableKey);
  assert.equal(mutableOwner._rigidBatchKeyCache!.key, mutableKey);
});

test("frame attributes skip unchanged values and publish on change and remount", () => {
  const writes: [name: string, value: string][] = [];
  const makeMount = () => ({ setAttribute(name: string, value: string) { writes.push([name, value]); } });
  const mount = makeMount();
  const load = (mount: ReturnType<typeof makeMount>) => sourceSection("../runtime/scene3d/mount.ts",
    "    const lastPublishedFrameAttrs = Object.create(null);",
    "    function mountedSceneController(", vm.createContext({ mount,
      setAttrValue: (target: ReturnType<typeof makeMount>, name: string, value: string) => target.setAttribute(name, value) }));
  const first = load(mount);
  first.publishSceneFrameAttr("clock", "1");
  first.publishSceneFrameAttr("clock", "1");
  assert.equal(writes.length, 1);
  first.publishSceneFrameAttr("clock", "2");
  assert.equal(writes.length, 2);
  load(makeMount()).publishSceneFrameAttr("clock", "2");
  assert.equal(writes.length, 3);
});

test("WebGL particle attributes publish again when the mount changes", () => {
  const writes: [name: string, value: string][] = [];
  const api = vm.createContext({
    lastPublishedComputeParticleAttrs: Object.create(null),
    lastPublishedComputeParticleMount: null,
  });
  sourceSection(readSceneRendererBackendSrc("webgl"),
    "    function publishWebGLComputeParticleStatAttr(",
    "    function publishWebGLComputeParticleDrawStats()", api);
  const mount = () => ({ setAttribute: (name: string, value: string) => writes.push([name, value]) });
  const a = mount();
  api.publishWebGLComputeParticleStatAttr(a, "draws", "0");
  api.publishWebGLComputeParticleStatAttr(a, "draws", "0");
  assert.equal(writes.length, 1);
  api.publishWebGLComputeParticleStatAttr(a, "draws", "1");
  assert.equal(writes.length, 2);
  api.publishWebGLComputeParticleStatAttr(mount(), "draws", "1");
  assert.equal(writes.length, 3);
});

interface BackendProps { preferWebGPU?: boolean; requireWebGL?: boolean; forceWebGL?: boolean }

test("a SwiftShader WebGPU adapter preserves constrained tier and one MSAA sample without probing WebGL", () => {
  const api = sceneCore();
  sourceSection("../runtime/scene3d/mount-backend.ts", "  function sceneWebGLRendererLooksSoftware", "  function sceneProbeWebGLRenderer", api);
  sourceSection("../runtime/scene3d/mount-backend.ts", "  function sceneWebGPUOptions", "  function sceneWebGPUPresentationOptions", api);
  sourceSection("../runtime/scene3d/mount-capability.ts", /  function sceneCapabilityProfile\(props[^)]*\)/, "  function sceneCapabilityWebGLPreference", api);
  let probes = 0;
  const adapter: { info: Partial<GPUAdapterInfo>; isFallbackAdapter?: boolean } = { info: { vendor: "google", architecture: "swiftshader", description: "SwiftShader Device" }, isFallbackAdapter: false };
  Object.assign(api, {
    window: { navigator: {}, __gosx_scene3d_webgpu_probe: () => ({ ready: true, adapter }) }, normalizeSceneCapabilityTier: (value: string) => value || "", gosxLowEndHardware: () => false,
    sceneEnvironmentState: () => ({ coarsePointer: false, hover: true, lowPower: false }),
    sceneProbeWebGLRenderer: () => { probes++; return { available: true, software: true }; },
    sceneWebGPUAvailable: () => true, scenePrefersWebGPU: (props: BackendProps) => props.preferWebGPU === true,
    sceneRequiresWebGL: (props: BackendProps) => props.requireWebGL === true, sceneForcesWebGL: (props: BackendProps) => props.forceWebGL === true,
    sceneNeedsWebGLForWebGPUCoverage: () => false,
    sceneBackendCapsOf: () => null, chooseSceneBackend: () => null,
    sceneWebGPUPowerPreference: () => "default", sceneWebGPUPresentationOptions: () => ({}),
  });
  const props = { preferWebGPU: true };
  const capability = api.sceneCapabilityProfile(props);
  assert.equal(capability.softwareWebGL, true);
  assert.equal(capability.lowPower, true);
  assert.equal(capability.tier, "constrained");
  assert.equal(api.sceneWebGPUOptions(props, capability).msaaSamples, 1);
  assert.equal(probes, 0);
  adapter.info = {};
  adapter.isFallbackAdapter = true;
  assert.equal(api.sceneCapabilityProfile(props).tier, "constrained");
  assert.equal(probes, 0);
  adapter.isFallbackAdapter = undefined; // current browsers have the flag on the info only
  for (const [flag, tier] of [[true, "constrained"], [false, "full"]] as const) {
    adapter.info = { vendor: "microsoft", architecture: "warp", isFallbackAdapter: flag };
    assert.equal(api.sceneCapabilityProfile(props).tier, tier);
  }
  assert.equal(probes, 0);
  adapter.info = {};
  assert.equal(api.sceneCapabilityProfile(props).tier, "constrained", "unknown GPU metadata retains legacy classification");
  assert.equal(probes, 1);
  api.sceneWebGPUAvailable = () => false;
  assert.equal(api.sceneCapabilityProfile({ preferWebGPU: true }).softwareWebGL, true);
  assert.equal(probes, 2);
  api.sceneWebGPUAvailable = () => true;
  api.sceneCapabilityProfile({ forceWebGL: true, preferWebGPU: true });
  api.sceneCapabilityProfile({});
  assert.equal(probes, 4, "forced WebGL and default backend classification stay unchanged");
});

test("an authored MSAA sample count overrides the WebGPU tier default", () => {
  const api = sceneCore();
  sourceSection("../runtime/scene3d/mount-backend.ts", "  function sceneWebGPUOptions", "  function sceneWebGPUPresentationOptions", api);
  Object.assign(api, { sceneWebGPUPowerPreference: () => "default", sceneWebGPUPresentationOptions: () => ({}) });
  const full = { tier: "full" };
  assert.equal(api.sceneWebGPUOptions({}, full).msaaSamples, 4);
  const single = api.sceneWebGPUOptions({ msaaSamples: 1 }, full);
  assert.equal(single.msaaSamples, 1);
  assert.equal(single.antialias, false);
  assert.equal(api.sceneWebGPUOptions({ msaaSamples: 4 }, { tier: "constrained" }).msaaSamples, 4);
});

test("compressed maps have their reader before the renderer starts", async () => {
  const loads = async (scene: object) => {
    let loaded = 0;
    const api = sourceSection("../runtime/scene3d/mount-chunks.ts", "  function scenePropsHasKTX2Textures", "  // Cached promise for the animation sub-feature chunk", vm.createContext({
      window: { __gosx_scene3d_ktx2: {} }, ensureGLTFFeatureLoaded: async () => { loaded++; },
    }));
    assert.equal(await api.settleSceneIBLFeature({ scene }), true);
    return loaded;
  };
  assert.equal(await loads({ objects: [{ texture: "/a.png" }], environment: { visBuffer: true } }), 0);
  assert.equal(await loads({ objects: [{}, { normalMap: "/a.ktx2?v=1" }] }), 1);
  assert.equal(await loads({ environment: { visBuffer: { materials: [{ color: "#fff" }] } } }), 0);
  assert.equal(await loads({ environment: { visBuffer: { materials: [{}, { ormMap: "/a.ktx2" }] } } }), 1);
});

test("settling WebGPU has no extra animation-frame boundary", async () => {
  let frames = 0;
  const preparation: string[] = [];
  const api = sourceSection("../runtime/scene3d/mount-chunks.ts", "  async function ensurePreferredWebGPUBackend", "  function ensureWebGLFeatureLoaded", vm.createContext({
    window: { __gosx_scene3d_webgpu_probe_ready: async () => { preparation.push("probe"); return true; } },
    sceneCapabilityWebGPUPreference: () => "prefer",
    sceneNeedsWebGLForWebGPUCoverage: () => false, sceneNeedsWebGPUPost: () => false,
    ensureWebGPUFeatureLoaded: async () => { preparation.push("load"); },
    sceneWebGPUAvailable: () => true, sceneNextFrame: async () => { frames++; },
  }));
  assert.equal(await api.ensurePreferredWebGPUBackend({}, {}), true);
  assert.deepEqual(preparation, ["probe", "load"]);
  assert.equal(frames, 0);
});

test("named materials reuse the WebGL rigid key across persistent-state frames", () => {
  const api = sceneCore();
  sourceSection(readSceneRendererBackendSrc("webgl"), "  var sceneGLConstantCache = new WeakMap();",
    "  function scenePBRHDRIBLTextureMinimum(", api);
  const state = api.createSceneState({ scene: { materials: [{ id: "m", color: "#112233" }],
    objects: [{ id: "box", kind: "box", material: "m", wireframe: false }] } }, { tier: "full" });
  let first;
  let hits = 0;
  for (let frame = 0; frame < 30; frame++) {
    const bundle = api.createSceneRenderBundle(640, 480, "#000000", { x: 0, y: 0, z: 5 },
      api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false,
      { retainedGeometry: true });
    const obj = bundle.meshObjects[0];
    const prior = obj.resourceOwner._rigidBatchKeyCache;
    api.sceneRigidBatchKey(obj, true);
    if (prior === obj.resourceOwner._rigidBatchKeyCache) hits++;
    if (!first) first = obj.resourceOwner;
    assert.equal(obj.resourceOwner, first);
  }
  assert.equal(hits, 29, "29 cache hits after the initial miss");
});


test("opaque planner groups pipelines and materials stably and keeps depth overrides last", () => {
  const api = sceneCore();
  const obj = (id: string, materialIndex: number, extra = {}) => ({ id, materialIndex, vertexOffset: 0,
    vertexCount: 3, depthCenter: 1, ...extra });
  const a = obj("a", 1), b = obj("b", 0), c = obj("c", 1);
  const override = obj("override", 0, { depthWrite: false });
  const detail = obj("detail", 2);
  const passes = api.prepareScenePBRPasses({ materials: [{}, {}, { detail: {} }],
    meshObjects: [override, detail, a, b, c] });
  assert.deepEqual(Array.from(passes.opaque, (o: { id: string }) => o.id), ["b", "a", "c", "detail", "override"]);
});


test("opaque planner preserves painter order without depth metadata", () => {
  const api = sceneCore();
  const objects = [{ id: "fill", materialIndex: 0, vertexOffset: 0, vertexCount: 6 },
    { id: "sprite", materialIndex: 1, vertexOffset: 6, vertexCount: 6 }];
  const passes = api.prepareScenePBRPasses({ materials: [{ shaderBackend: "selena" }, {}], meshObjects: objects });
  assert.deepEqual(Array.from(passes.opaque, (o: { id: string }) => o.id), ["fill", "sprite"]);
});

test("mipmapped images share one anisotropy query until context disposal", () => {
  const api = vm.createContext({
    scenePBRTextureLive: () => true,
    scenePBRNotifyTextureSettled() {},
    scenePBRTextureUpload: (_gl: object, _target: number, upload: () => void) => upload(),
  });
  const source = readSceneRendererBackendSrc("webgl");
  sourceSection(source, "  var sceneGLConstantCache = new WeakMap();", "  function scenePBRHDRIBLTextureMinimum(", api);
  sourceSection(source, "  function scenePBRUploadImageTexture(", "  function scenePBRBasisTargets(", api);
  const events: (number|string)[] = [];
  let limit = 16;
  const gl = {
    LINEAR_MIPMAP_LINEAR: 9987, bindTexture() {}, texParameteri() {},
    getExtension: () => ({ MAX_TEXTURE_MAX_ANISOTROPY_EXT: 34047 }),
    getParameter() { events.push("query"); return limit; },
    texImage2D() { events.push("image"); },
    generateMipmap() { events.push("mips"); },
    texParameterf(_target: number, _filter: number, value: number) { events.push(value); },
  };
  const upload = () => api.scenePBRUploadImageTexture(gl, {descriptor: {}}, {width: 64, height: 64});
  upload();
  upload();
  api.sceneInvalidateGLConstantCache(gl);
  limit = 4;
  upload();
  assert.deepEqual(events, ["query","image","mips",8,"image","mips",8,"query","image","mips",4]);
});

test("the WebGL texture key cache checks every sampler, image and Basis field", () => {
  const ctx = vm.createContext({});
  sourceSection("../runtime/scene3d/webgl-textures.ts", "  const scenePBRTextureKeyTables", "  function scenePBRStartTextureLoad", ctx);
  const d = {uri:"hull",role:"color",colorSpace:"srgb",view:"2d",format:"png",width:4,height:4,
    faces:1,mipLevels:3,wrapS:33071,wrapT:10497,basisID:12,basisContextID:2,basisTarget:"astc"};
  const cache=new Map();
  const original=ctx.scenePBRTextureCacheKey(d,cache);
  assert.equal(original,Object.values(d).join("\u0000"));
  assert.equal(ctx.scenePBRTextureCacheKey({...d},cache),original);
  for (const [field,value] of Object.entries(d)) {
    const changed={...d,[field]:typeof value==="number"?value+1:value+"x"};
    assert.notEqual(ctx.scenePBRTextureCacheKey(changed,cache),original,field);
    assert.equal(ctx.scenePBRTextureCacheKey(d,cache),original,field);
  }
  for(let i=0;i<300;i++)ctx.scenePBRTextureCacheKey({...d,uri:"pose"+i},cache);
  ctx.textureCache=cache;
  assert.ok(vm.runInContext("scenePBRTextureKeyTables.get(textureCache).size",ctx)<=256);
});

test("a still scene draws once more when its ribbon, crowd or splat file arrives", async () => {
  const cases: { name: string; state: object; want: string[]; loaded?: boolean; fails?: boolean }[] = [
    { name: "ribbon", state: { ribbons: new Map([["trail", {}]]) }, want: ["ribbon-ready"] },
    { name: "crowd", state: { ribbons: new Map(), environment: { crowds: [{}] } }, want: ["crowd-ready"] },
    { name: "both", state: { ribbons: new Map([["trail", {}]]), environment: { crowds: [{}] } }, want: ["ribbon-ready", "crowd-ready"] },
    { name: "splat", state: { splats: [{ id: "cloud" }] }, want: ["splat-ready"] },
    { name: "none", state: { ribbons: new Map(), environment: {}, splats: [] }, want: [] },
    { name: "file already there", state: { ribbons: new Map([["trail", {}]]) }, loaded: true, want: [] },
    { name: "file that cannot be fetched", state: { ribbons: new Map([["trail", {}]]) }, fails: true, want: [] },
  ];
  for (const c of cases) {
    const redraws: string[] = [], fetched: string[] = [];
    const ctx = vm.createContext({
      sceneGatedFeatureAPI: () => c.loaded ? {} : null,
      ensureSceneGatedFeatureLoaded: (kind: string) => { fetched.push(kind); return c.fails ? Promise.reject(new Error("offline")) : Promise.resolve({}); },
    });
    sourceSection("../runtime/scene3d/mount-backend.ts", "function sceneLateContentRedraw", "\n// Temporal anti-aliasing builds", ctx);
    const check = ctx.sceneLateContentRedraw(c.state, (reason: string) => redraws.push(reason));
    check();
    check();
    assert.deepEqual(redraws, [], c.name + ": no redraw before the file is there");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(redraws, c.want, c.name);
    assert.equal(fetched.length, c.loaded ? 0 : c.want.length || (c.fails ? 1 : 0), c.name + ": asks once per file");
  }
});

test("a still scene draws once more when a file for terrain, waves, particles, shadows or batches arrives", async () => {
  const lamp = new Map([["lamp", { kind: "point", castShadow: true }]]);
  const cases: { name: string; state: object }[] = [
    { name: "terrain", state: { environment: { terrain: {} } } },
    { name: "ocean-fft", state: { environment: { ocean: { spectrum: {} } } } },
    { name: "ocean-fft", state: { computeGraphs: [{}] } },
    { name: "compute", state: { computeParticles: [{}] } },
    { name: "compute", state: { instancedMeshes: [{}] } },
    { name: "shadows", state: { lights: lamp } },
    { name: "gpu-driven-host", state: { gpuDriven: true } },
    { name: "", state: { environment: {} } },
  ];
  for (const c of cases) {
    let land!: (api: object) => void;
    const file = new Promise((resolve) => { land = resolve; });
    const redraws: string[] = [], fetched = new Set<string>();
    const ctx = vm.createContext({
      window: {},
      ensureSceneGatedFeatureLoaded: (kind: string) => { fetched.add(kind); return file; },
    });
    sourceSection("../runtime/scene3d/mount-chunks.ts", "function ensureComputeFeatureLoaded", "// Props.shaderWarmup can list", ctx);
    const ask = () => ctx.requestSceneComputeFeatureIfNeeded(c.state, (reason: string) => redraws.push(reason));
    ask();
    ask();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...fetched], c.name ? [c.name] : [], c.name + ": asks for the file");
    assert.deepEqual(redraws, [], c.name + ": no redraw before the file is there");
    land({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(redraws.length, c.name ? 1 : 0, c.name + ": one redraw");
  }
});

test("a still scene draws the frames TAA needs after each change, and then stops", () => {
  const taa = { postEffects: [{ kind: "tonemap" }, { kind: "taa" }] };
  const cases: { name: string; state: StillState; want: number; moves?: boolean; drawn?: object[]; frameMS?: number; stall?: [afterFrames: number, waitMS: number] }[] = [
    { name: "taa", state: taa, want: 40 },
    { name: "taau effect", state: { postEffects: [{ kind: "taau" }] }, want: 40 },
    { name: "taau environment", state: { postEffects: [], environment: { taau: { enabled: true } } }, want: 40 },
    { name: "taau off", state: { postEffects: [], environment: { taau: { enabled: false } } }, want: 0 },
    { name: "fxaa", state: { postEffects: [{ kind: "fxaa" }] }, want: 0 },
    { name: "no effects", state: {}, want: 0 },
    { name: "a scene that moves by itself", state: taa, moves: true, want: 0 },
    { name: "taa switched off in the inspector", state: taa, drawn: [{ kind: "tonemap" }], want: 0 },
    // One long wait may be a hidden page or a shader that compiles, so only a second one counts.
    { name: "taa on a page that is hidden for a minute after the change", state: taa, stall: [1, 60000], want: 40 },
    { name: "taa on a page that is hidden for a minute in the middle", state: taa, stall: [20, 60000], want: 40 },
    { name: "taa at 70 ms a frame with a shader that takes 10 s", state: taa, frameMS: 70, stall: [1, 10000], want: 16 },
    // A slow device stops once a round is complete after 2 seconds, and after 4 seconds in any case.
    { name: "taa at 40 ms a frame", state: taa, frameMS: 40, want: 40 },
    { name: "taa at 70 ms a frame", state: taa, frameMS: 70, want: 32 },
    { name: "taa at 250 ms a frame", state: taa, frameMS: 250, want: 16 },
    { name: "taa at 1 s a frame", state: taa, frameMS: 1000, want: 5 },
    { name: "taa at 5 s a frame", state: taa, frameMS: 5000, want: 2 },
  ];
  for (const c of cases) {
    const ctx = sceneCore();
    let clock = 1000;
    ctx.sceneNowMilliseconds = () => clock;
    ctx.sceneLateContentRedraw = () => () => {};
    sourceSection("../runtime/scene3d/mount-backend.ts", "const SCENE_TEMPORAL_CLEAR_FRAMES", "\n// A live event can switch on", ctx);
    let next = "";
    const ask = ctx.sceneStillFrames(c.state, () => c.drawn || c.state.postEffects, () => !c.moves, (reason: string) => { next = reason; });
    // Draws a frame for a change, then every frame that was asked for.
    const drawn = (reason: string) => {
      const equal: number[] = [];
      for (next = reason; next && equal.length < 500;) { const now = next; next = ""; equal.push(ask(now)); clock += c.stall?.[0] === equal.length ? c.stall[1] : c.frameMS || 16; assert.equal(c.state._settling, now === "temporal-settle"); }
      return equal;
    };
    for (const change of ["camera", "resize"]) {
      const equal = drawn(change);
      assert.equal(equal.length - 1, c.want, c.name + ": frames after a " + change);
      // The first 8 clear away what moved; then the history holds 1, 2, 3 ... equal frames.
      assert.deepEqual(equal.filter((n) => n > 0), Array.from({ length: Math.max(0, c.want - 8) }, (_, i) => i + 1), c.name);
    }
  }
});

test("frames in which only the traced picture improves count as settling while the scene is still", () => {
  const ctx = sceneCore();
  ctx.sceneNowMilliseconds = () => 0;
  ctx.sceneLateContentRedraw = () => () => {};
  sourceSection("../runtime/scene3d/mount-backend.ts", "const SCENE_TEMPORAL_CLEAR_FRAMES", "\n// A live event can switch on", ctx);
  const state: StillState = { environment: { pathTracer: { enabled: true } } };
  let still = true;
  const asked: string[] = [];
  const ask = ctx.sceneStillFrames(state, () => [], () => still, (reason: string) => { asked.push(reason); });
  for (const [reason, moves, settling] of [["camera", false, false], ["temporal-settle", false, true], ["temporal-settle", true, false]] as [string, boolean, boolean][]) {
    still = !moves;
    assert.equal(ask(reason), 0);
    assert.equal(state._settling, settling, `${reason}, ${moves ? "moving" : "still"}`);
  }
  assert.deepEqual(asked, [], "the renderer asks for these frames");
});

test("a WebGL2 renderer without screen-fx is replaced when a live change needs it", async () => {
  const cases = [
    { name: "wboit", state: { postEffects: [{ kind: "wboit" }] }, want: 1 },
    { name: "ssr", state: { postEffects: [{ kind: "ssr" }] }, want: 1 },
    { name: "glare", state: { environment: { optics: { enabled: true, glare: true } } }, want: 1 },
    { name: "glare with optics off", state: { environment: { optics: { glare: true } } }, want: 0 },
    { name: "bloom", state: { postEffects: [{ kind: "bloom" }] }, want: 0 },
    { name: "already built with it", state: { postEffects: [{ kind: "wboit" }] }, built: {}, want: 0 },
    { name: "webgpu", state: { postEffects: [{ kind: "wboit" }] }, kind: "webgpu", want: 0 },
  ];
  for (const c of cases) {
    const api = sceneCore();
    sourceSection("../runtime/scene3d/mount-backend.ts", "function sceneScreenFXLoader", "// A live event can switch on", api);
    api.ensureSceneGatedFeatureLoaded = () => Promise.resolve();
    let renderer: { kind: string; screenFX?: object } = { kind: c.kind || "webgl", screenFX: c.built }, replaced = 0;
    const load = api.sceneScreenFXLoader(c.state, () => renderer, () => { replaced++; renderer = { kind: "webgl" }; });
    load(); load();
    await new Promise(resolve => setImmediate(resolve));
    load();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replaced, c.want, c.name);
  }
});
