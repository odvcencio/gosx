import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const root = new URL("../runtime/scene3d/", import.meta.url);
const bootstrap = new URL("./bootstrap-src/", import.meta.url);
const ctx: any = vm.createContext({ window: {}, console, GPUBufferUsage: { STORAGE: 128, COPY_DST: 8 } });
function run(name: string, dir: URL = root, slice?: (s: string) => string) {
  const src = fs.readFileSync(new URL(name + ".ts", dir), "utf8");
  const text = slice ? slice(src) : src;
  assert.ok(text.length);
  const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  vm.runInContext(js, ctx, { filename: name });
}
for (const name of ["10-runtime-primitives", "10-runtime-scene-utils", "11-scene-math", "12-scene-geometry", "13-scene-material"]) run(name, bootstrap);
run("10-runtime-scene-core", bootstrap, s => s.slice(0, s.indexOf("// Scene3D shared API")));
run("15b-scene-planner", bootstrap);
run("16c-scene-shared-pbr", bootstrap, s => s.slice(s.indexOf("var _scenePBRLightsHashBuf"), s.indexOf("function hashEnvironmentContent")) +
  s.slice(s.indexOf("function sceneReliefBindings")));
run("webgpu-brdf");
run("webgl-brdf");
run("webgpu-material");
run("webgpu-helpers", root, s => s.slice(s.indexOf("function wgpuTextureReadiness"), s.indexOf("function wgpuBundlePhysicalLights")));
run("webgpu-textures", root, s => s.slice(s.indexOf("function wgpuNotifyTextureSettled"), s.indexOf("// wgpuUploadKTX2Texture")) +
  s.slice(s.indexOf("function wgpuLoadCubeTexture")));
run("webgl-material");
run("webgl-context", root, s => s.slice(s.indexOf("function sceneWebGLBindElioUrl"), s.indexOf("function sceneWebGLBindElioTexture")));
const slots = vm.runInContext("WGPU_SURFACE_SLOTS", ctx);
function plan(mat: any, ao = true) { return ctx.sceneReliefBindings(mat, slots, ao); }

test("planner, material profile cache and CSS rows notice relief changes with an unchanged material key", () => {
  const obj: any = { id: "x", kind: "standard", key: "stable" };
  for (const [key, value] of [["ormMap", "a"], ["heightMap", "b"], ["parallaxScale", 0.031], ["neuralBRDF", "a.mll"]] as const) {
    const first = ctx.sceneObjectMaterialProfile(obj);
    assert.equal(first, ctx.sceneObjectMaterialProfile(obj));
    const oldHash = ctx.scenePlannerHashMaterial(0, obj);
    const oldKey = ctx.sceneMaterialProfileKey(obj);
    const rows = ["Material", "Instanced", "Mesh"].map(name => {
      const keys: string[] = vm.runInContext("sceneCSS" + name + "InputKeys", ctx);
      return { keys, values: keys.map(k => obj[k]) };
    });
    obj[key] = value;
    assert.notEqual(oldHash, ctx.scenePlannerHashMaterial(0, obj), key);
    assert.notEqual(oldKey, ctx.sceneMaterialProfileKey(obj), key);
    const updated = ctx.sceneObjectMaterialProfile(obj);
    assert.notEqual(first, updated);
    assert.equal(updated[key], value);
    for (const { keys, values } of rows) {
      assert.equal(ctx.sceneCSSSlotMatches(obj, keys, values), false, key);
      assert.equal(ctx.sceneCSSSlotMatches(obj, keys, keys.map(k => obj[k])), true, key);
    }
  }
});

test("packed ORM takes precedence and separate relief chooses only an unused linear slot", () => {
  assert.equal(plan({}), null);
  assert.equal(plan({ heightMap: "h", parallaxScale: NaN }), null);
  const packed = plan({ ormMap: "p", roughnessMap: "r", metalnessMap: "m", occlusionMap: "o", parallaxScale: 10 });
  assert.equal(packed.source, 1);
  assert.equal(packed.scale, 0.15);
  assert.equal(packed.maps.length, slots.length);
  assert.equal(packed.maps[2].prop, "ormMap");
  assert.equal(packed.maps[2].role, "data");
  assert.equal(packed.maps[3], null);
  assert.equal(packed.maps[5], null);
  const explicit = plan({ ormMap: "p", heightMap: "h", parallaxScale: 0.03 });
  assert.equal(explicit.source, 3);
  assert.equal(explicit.maps[3].descriptor, "height");
  assert.equal(slots[3].prop, "metalnessMap");
  const mat: any = { textureDescriptors: { height: { uri: "h" }, metalness: { uri: "m" } }, parallaxScale: 0.1 };
  assert.equal(plan(mat).source, 2);
  mat.roughnessMap = "r";
  assert.equal(plan(mat).source, 5);
  const noAO = plan(mat, false);
  assert.equal(noAO.source, 4);
  assert.equal(noAO.maps[4].colorSpace, "linear");
});

test("WebGPU relief flags suppress pending samples and never report borrowed samplers as scalar maps", () => {
  for (const separate of [false, true]) for (const packedReady of [false, true]) for (const heightReady of [false, true]) {
    const u = new Uint32Array(80);
    const map = plan({ ormMap: "p", heightMap: separate ? "h" : "", parallaxScale: 0.05 });
    u[15] = +packedReady;
    u[16] = +(heightReady && separate);
    ctx.wgpuFinishRelief(u, map);
    const flags = u[19]!;
    const source = separate ? (heightReady ? 3 : 0) : (packedReady ? 1 : 0);
    assert.equal((flags >> 2) & 7, source);
    assert.equal(flags & 3, packedReady ? 2 : 0);
    assert.equal(flags >> 8, source ? Math.round(65535 * 0.05) : 0);
    assert.equal(u[16], 0);
  }
  const borrowed = plan({ heightMap: "h", metalnessMap: "m", roughnessMap: "r", parallaxScale: 0.03 });
  const u = new Uint32Array(80);
  u[19] = 1;
  ctx.wgpuFinishRelief(u, borrowed);
  assert.equal(u[19]! & 31, 5 << 2);
});

test("WebGL2 handles UBO, individual uniforms, data placeholders, and switching back to a plain material", () => {
  const values: any[] = [], flags: any[] = [];
  const gl = { uniform3f: (...v: any[]) => values.push(v), uniform1i: (...v: any[]) => flags.push(v) };
  const maps = slots.map((slot: any, i: number) => ({ ...slot, has: "has" + i, unit: i }));
  for (const ubo of [true, false]) {
    const uniforms: any = { _hasMaterialUBO: ubo, has3: 13, relief: 7 };
    const binding = ctx.sceneReliefBindings({ ormMap: "p", heightMap: "h", parallaxScale: 0.07 }, maps, true);
    flags.length = 0;
    assert.equal(ctx.sceneFinishRelief(gl, uniforms, binding, 12), 4);
    assert.deepEqual(values.at(-1), [7, 3, 0.07, 1]);
    assert.deepEqual(flags, ubo ? [] : [[13, 0]]);
    assert.equal(ctx.sceneFinishRelief(gl, uniforms, binding, 4), 4);
    assert.deepEqual(values.at(-1), [7, 0, 0, 1]);
    assert.equal(ctx.sceneFinishRelief(gl, uniforms, null, 2), 2);
    assert.deepEqual(values.at(-1), [7, 0, 0, 0]);
  }
  ctx.scenePBRBindTexture = () => {};
  const bind = (url: string, cache = {}) => ctx.sceneWebGLBindDataTextureSlot(gl, {}, maps[3], null, url, { has3: 13 }, {}, cache);
  assert.equal(bind("normal.png"), 0);
  assert.equal(bind("gosx:data:height"), -1);
  ctx.sceneDataTextureBind = () => true;
  assert.equal(bind("gosx:data:height"), 1);
  assert.equal(bind("elio:graph:height"), -1);
  assert.equal(bind("elio:graph:height", { _gosxElioExports: { graph: { height: { tex: {} } } } }), 1);
});

test("fitted rectangular light table uploads once, replaces the fallback bind group, and cleans up after failure", () => {
  const cache = {};
  const state: any = { _frameBindGroupCache: cache }, res: any = {};
  let allocations = 0, writes = 0, destroyed = 0;
  const device = {
    createBuffer: (d: { size: number }) => { assert.equal(d.size, 65536); allocations++; return { destroy() { destroyed++; } }; },
    queue: { writeBuffer(_buf: any, offset: number, data: Uint16Array) {
      assert.equal(offset, 0);
      assert.equal(data.byteLength, 65536);
      assert.ok(data.some(x => x !== 0));
      writes++;
    } },
  };
  assert.equal(ctx.wgpuEnsureRectLTC(state, res, device), false);
  assert.equal(state._frameBindGroupCache, cache);
  run("hair-sss-wgpu");
  assert.equal(ctx.wgpuEnsureRectLTC(state, res, device), true);
  assert.equal(state._frameBindGroupCache, null);
  state._frameBindGroupCache = cache;
  assert.equal(ctx.wgpuEnsureRectLTC(state, res, device), true);
  assert.equal(state._frameBindGroupCache, cache);
  assert.equal(allocations, 1);
  assert.equal(writes, 1);
  assert.throws(() => ctx.wgpuEnsureRectLTC(state, {}, { ...device, queue: { writeBuffer() { throw Error("failed"); } } }), /failed/);
  assert.equal(destroyed, 1);
});

test("neural tables survive render bundle replay and retire after a material leaves", async () => {
  let bakes = 0, releases = 0, ready = 0, invalidations = 0;
  const res: any = {
    owner: { webGPUBundleCache: { invalidate: () => invalidations++ }, uniformState: { materialFrame: { textureRevision: 7 } } },
    textureCache: Object.assign(new Map(), { _gosxGeneration: { onResourceReady: () => ready++ } }),
  };
  const device = {};
  ctx.AbortController = AbortController;
  ctx.__gosx_scene3d_neural_mll_api = { loadMLShaderBytes: async () => new Uint8Array(4) };
  ctx.__gosx_scene3d_neural_brdf_api = { bakeMaterialTable() {
    bakes++;
    return { destroy() { releases++; } };
  } };
  const url = "/brdf.mll";
  const materials = [{ neuralBRDF: url }];
  assert.equal(ctx.wgpuNeuralBRDFBuffer(res, device, url), null);
  assert.equal(ctx.wgpuNeuralBRDFBuffer(res, device, url), null);
  const entry = res.neuralTables.get(url);
  assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 1);
  await entry.ready;
  assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 0);
  assert.equal(bakes, 1);
  assert.equal(ready, 1);
  assert.equal(invalidations, 1);
  assert.equal(ctx.wgpuNeuralBRDFBuffer(res, device, url), entry.buffer);
  for (let i = 0; i < 600; i++) ctx.wgpuReleaseBRDFTables(res, false, materials);
  assert.equal(releases, 0);
  for (let i = 0; i < 120; i++) ctx.wgpuReleaseBRDFTables(res, false, []);
  assert.equal(releases, 1);
  assert.equal(invalidations, 2);
  assert.equal(res.owner.uniformState.materialFrame.textureRevision, 8);
  assert.equal(res.neuralTables, null);
  ctx.wgpuNeuralBRDFBuffer(res, device, url);
  const pending = res.neuralTables.get(url);
  ctx.wgpuReleaseBRDFTables(res, true);
  await pending.ready;
  assert.ok(pending.abort.signal.aborted);
  assert.equal(bakes, 1);
  assert.equal(res.neuralTables, null);
});

test("readiness skips settled caches and wakes on late material errors", async () => {
  let scans = 0;
  const textureCache = new class extends Map<string, any> {
    override values() { scans++; return super.values(); }
  }();
  const res: any = { textureCache };
  textureCache.set("a", { loaded: true });
  for (let i = 0; i < 60; ++i) assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 0);
  assert.equal(scans, 1);
  textureCache.set("b", { pending: true, refining: true });
  assert.equal(ctx.wgpuSceneTextureReadiness(res).refinements, 1);
  textureCache.get("b").pending = false;
  assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 0);
  ctx.AbortController = AbortController;
  let notifications = 0;
  (textureCache as any)._gosxGeneration = { onResourceReady() { notifications++; } };
  ctx.__gosx_scene3d_neural_mll_api = { async loadMLShaderBytes() { throw Error("bad model"); } };
  ctx.__gosx_scene3d_neural_brdf_api = {};
  const log = ctx.console;
  ctx.console = { warn() {} };
  try {
    ctx.wgpuNeuralBRDFBuffer(res, {}, "invalid");
    assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 1);
    await res.neuralTables.get("invalid").ready;
    assert.equal(notifications, 1);
    assert.deepEqual({ ...ctx.wgpuSceneTextureReadiness(res) }, { pending: 0, failed: 1 });
  } finally {
    ctx.console = log;
    ctx.wgpuReleaseBRDFTables(res, true);
  }
});

test("cube decode releases every face on partial failure, cancellation and upload failure", async () => {
  ctx.wgpuCreatePlaceholderCubeTexture = () => ({ createView() { return {}; }, destroy() {} });
  ctx.wgpuWaterCubeMapFaceURLs = () => ["a", "b", "c", "d", "e", "f"];
  ctx.wgpuTextureRecordDisposed = (r: any) => r.disposed || r.generation?.disposed;
  ctx.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 };
  for (const mode of ["partial", "disposed", "mismatch", "upload", "success"]) {
    let closed = 0, created = 0, released = 0, notifications = 0;
    const generation = { disposed: false, onResourceReady() { notifications++; } };
    const cache = Object.assign(new Map(), { _gosxGeneration: generation });
    const device = {
      createTexture() {
        created++;
        return { createView() { return {}; }, destroy() { released++; } };
      },
      queue: { copyExternalImageToTexture() { if (mode === "upload") throw Error("upload"); } },
    };
    const images: any[] = [];
    ctx.Image = class {
      width = 4; height = 4;
      constructor() { images.push(this); }
    };
    ctx.createImageBitmap = async (im: any) => {
      if (mode === "partial" && im === images[1]) throw Error("decode");
      return { close() { closed++; } };
    };
    const record = ctx.wgpuLoadCubeTexture(device, {}, cache);
    if (mode === "mismatch") images[1].height = 8;
    for (const im of images) im.onload();
    if (mode === "disposed") generation.disposed = true;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    assert.equal(closed, mode === "mismatch" ? 0 : mode === "partial" ? 5 : 6, mode);
    assert.equal(created, mode === "success" || mode === "upload" ? 1 : 0, mode);
    assert.equal(released, mode === "upload" ? 1 : 0, mode);
    assert.equal(notifications, mode === "disposed" ? 0 : 1, mode);
    assert.equal(record.loaded, mode === "success", mode);
    assert.equal(record.failed, mode !== "success" && mode !== "disposed", mode);
  }
});

test("height uses an idle normal slot or the stack when all six maps are present", () => {
  const mat = { texture: "a", heightMap: "h", parallaxScale: 0.08, roughnessMap: "r", metalnessMap: "m", emissiveMap: "e", occlusionMap: "o" };
  const normal = plan(mat);
  assert.equal(normal.source, 6);
  const u = new Uint32Array(84);
  u[14] = 1;
  ctx.wgpuFinishRelief(u, normal);
  assert.equal(u[14], 0);
  assert.equal(u[19]! >> 2 & 7, 6);
  const full = { ...mat, normalMap: "n" };
  const atlas = plan(full);
  assert.equal(atlas.source, 7);
  assert.ok(ctx.sceneWebGLMaterialHasPBRLobeMaps(full));
  let source = -1;
  const gl = { uniform3f(_: number, v: number) { source = v; } };
  const uniforms: any = { relief: 1, _hasMaterialUBO: true };
  assert.equal(ctx.sceneFinishRelief(gl, uniforms, normal, 63), 61);
  assert.equal(source, 6);
  assert.equal(ctx.sceneFinishRelief(gl, uniforms, atlas, 63), 63);
  assert.equal(source, 0);
  uniforms._uboLobeMapMask = 128;
  assert.equal(ctx.sceneFinishRelief(gl, uniforms, atlas, 63), 63);
  assert.equal(source, 7);
});

test("one optical map binds directly, multiple maps share a cached stack with relief and thickness", () => {
  const views = new Map(["sheen", "coat", "height"].map(name => [name, { name }]));
  ctx.wgpuLoadTexture = (_: unknown, name: string) => ({ loaded: true, view: views.get(name) });
  ctx.wgpuCreateValidatedPipeline = () => ({ getBindGroupLayout: () => ({}) });
  ctx.wgpuRequirePipeline = (p: unknown) => p;
  ctx.GPUTextureUsage = { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
  let draws = 0, submits = 0, released = 0;
  const pass = { setPipeline() {}, setBindGroup() {}, setViewport() {}, draw() { draws++; }, end() {} };
  const device = checkGPUBindings({
    createTexture: () => ({ createView: () => ({}), destroy() { released++; } }),
    createShaderModule() {}, createBindGroup() {}, createSampler: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => pass, finish() {} }),
    queue: { submit() { submits++; } },
  });
  const gpu: any = { owner: { uniformState: { materialFrame: { textureRevision: 1 } } } };
  const m: any = { sheenColorMap: "sheen" };
  const u = new Uint32Array(84), bound: any[] = [];
  ctx.wgpuResolvePBRLobeAtlas(device, gpu, m, false, u, bound, []);
  assert.equal(bound[8], views.get("sheen"));
  assert.equal(u[83], 4);
  assert.equal(submits, 0);
  Object.assign(m, { clearcoatRoughnessMap: "coat", heightMap: "height" });
  const thick = {};
  function bind() {
    u.fill(0); u[71] = 1; u[83] = 0xaa000000;
    bound[8] = thick;
    ctx.wgpuResolvePBRLobeAtlas(device, gpu, m, true, u, bound, []);
    ctx.wgpuFinishRelief(u, { source: 7, scale: 0.03 });
    assert.equal(u[83], 0xaa000185);
    assert.equal(u[71], 2);
    assert.equal(u[19]! >> 2 & 7, 7);
    return bound[8];
  }
  assert.equal(gpu.lobes.bake, undefined);
  ctx.wgpuWarmLobeStack(device, gpu, [m]);
  assert.ok(gpu.lobes.bake);
  const first = bind();
  assert.equal(first, bind());
  assert.equal(submits, 1);
  assert.equal(draws, 4);
  views.set("coat", { name: "replacement" });
  assert.notEqual(first, bind());
  assert.equal(submits, 2);
  // Detail uses the eighth material texture pair plus the detail array.
  // The compact stack must retain all other maps, including thickness.
  u.fill(0); u[71] = 1;
  bound[8] = thick; bound[6] = { name: "intensity" };
  ctx.wgpuResolvePBRLobeAtlas(device, gpu, m, true, u, bound, [], true);
  assert.equal(u[83], 0x385);
  assert.equal(draws, 13);
  for (let i = 0; i < 120; ++i) ctx.wgpuReleaseLobeStacks(gpu, [m]);
  assert.equal(released, 2);
  delete m.clearcoatRoughnessMap;
  delete m.heightMap;
  u.fill(0);
  ctx.wgpuResolvePBRLobeAtlas(device, gpu, m, false, u, bound, []);
  for (let i = 0; i < 120; ++i) ctx.wgpuReleaseLobeStacks(gpu, [m]);
  assert.equal(released, 3);
  ctx.wgpuReleaseLobeStacks(gpu);
  assert.equal(released, 3);
});

test("physical sky loading aborts superseded requests and yields to baked lighting", async () => {
  const scene: any = { sky: { mode: "physical", neuralIBL: "/a.mll" } };
  const state: any = { active: false, key: "previous" };
  let installs = 0, releases = 0, wakes = 0;
  const res: any = { textureCache: Object.assign(new Map(), {
    _gosxGeneration: { onResourceReady() { wakes++; } },
  }) };
  ctx.AbortController = AbortController;
  ctx.__gosx_scene3d_neural_mll_api = { loadMLShaderBytes: async () => new Uint8Array(4) };
  ctx.__gosx_scene3d_neural_ibl_api = { createSkyLighting() {
    installs++;
    return {
      update: () => ({ active: true, radiance: { levels: 5 }, irradiance: { levels: 1 } }),
      dispose: () => releases++,
    };
  } };
  const sync = () => ctx.wgpuSyncNeuralSky(state, res, {}, scene, {});
  assert.equal(sync(), true);
  assert.equal(state.key, "");
  assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 1);
  const stale = res.neuralSky;
  scene.sky.neuralIBL = "/b.mll";
  sync();
  assert.ok(stale.abort.signal.aborted);
  await Promise.all([stale.ready, res.neuralSky.ready]);
  sync();
  assert.equal(wakes, 1);
  assert.equal(installs, 1);
  assert.ok(state.active);
  assert.equal(state.radiance.levels, 5);
  assert.equal(ctx.wgpuSceneTextureReadiness(res).pending, 0);
  scene.ibl = { radiance: "baked.ktx2" };
  assert.equal(sync(), false);
  assert.equal(res.neuralSky, null);
  assert.equal(state.radiance, null);
  ctx.wgpuReleaseNeuralSky(res);
  assert.equal(releases, 1);
});

test("packed three-band probe irradiance matches independent real SH basis at arbitrary normals", () => {
  const c = Array.from({ length: 9 }, (_, i) => ({ x: i - 4, y: i / 9, z: 1 - i / 3 }));
  const probe = { kind: "light-probe", intensity: 0.8, color: "#ffffff", coefficients: c };
  const sh = ctx.scenePackProbeSH(undefined, [probe, null, { ...probe, intensity: 0.2 }], 3, true);
  assert.equal(sh[27], 5, "only SH slots are masked out of flat ambient");
  const pi = Math.PI;
  for (const n of [[0, 0, 1], [-1, 0, 0], [0, 1, 0], [5, -6, 8], [-4, 8, -1]]) {
    const [x, y, z] = n.map(v => v / Math.hypot(...n));
    const basis = [0.5 / Math.sqrt(pi), ...[y, z, x].map(v => v * Math.sqrt(3 / (4*pi)) * 2/3),
      x*y * Math.sqrt(15/(4*pi))/4, y*z * Math.sqrt(15/(4*pi))/4,
      (3*z*z-1) * Math.sqrt(5/(16*pi))/4, x*z * Math.sqrt(15/(4*pi))/4, (x*x-y*y) * Math.sqrt(15/(16*pi))/4];
    for (const [j, channel] of (["x", "y", "z"] as const).entries()) {
      const expected = basis.reduce((sum, v, i) => sum + v*c[i][channel], 0);
      const a = 4*j;
      const result = x*sh[a] + y*sh[a+1] + z*sh[a+2] + sh[a+3] + x*y*sh[a+12] +
        y*z*sh[a+13] + z*z*sh[a+14] + x*z*sh[a+15] + (x*x-y*y)*sh[24+j];
      assert.ok(Math.abs(result - expected) < 1e-6, `${channel} at ${n} got ${result}, expected ${expected}`);
    }
  }
  const dc = { ...probe, intensity: 1, color: "#808080", coefficients: [{ x: Math.sqrt(4*pi), y: 0, z: 0 }] };
  assert.equal(ctx.scenePackProbeSH(sh, [dc], 1, true), sh);
  assert.ok(Math.abs(sh[3] - 0.2158605) < 1e-6, "tint is linear and missing coefficients are zero");
  ctx.scenePackProbeSH(sh, [dc], 0, true);
  assert.ok(sh.every((v: number) => !v), "clears stale coefficients on removal");
});

test("opposing red and blue probe lobes and mirrored directions invalidate light uploads", () => {
  const probe = (d: number) => ctx.hashLightContent({ kind: "light-probe", coefficients: [
    { x: 1, y: 1, z: 1 }, {}, {}, { x: d, y: 0, z: -d },
  ] });
  const directional = (d: number) => ctx.hashLightContent({ kind: "directional", directionX: d, directionY: -d });
  assert.notEqual(probe(1), probe(-1));
  assert.notEqual(directional(0.5), directional(-0.5));
  assert.equal(probe(1), probe(1));
});

test("large material sets reuse stable hashes and still observe edits beyond row 512", () => {
  const materials = Array.from({length: 1000}, (_, i) => ({ id: "mat-" + i, roughness: i / 1000 }));
  const old = ctx.sceneCSSInputSignature({materials});
  const count = () => vm.runInContext("scenePlannerTelemetryState.cssRecordHashes", ctx);
  const start = count();
  assert.equal(ctx.sceneCSSInputSignature({materials: materials.map(m => ({...m}))}), old);
  assert.equal(count(), start);
  materials[999]!.roughness = 0.125;
  assert.notEqual(ctx.sceneCSSInputSignature({materials}), old);
  assert.equal(count(), start + 1);
  ctx.sceneCSSInputSignature({materials: []});
  assert.equal(vm.runInContext("sceneCSSSlots.get(sceneCSSMaterialInputKeys).length", ctx), 512);
});

test("retained mesh fingerprints notice overrides attached after bundle construction", () => {
  for (const key of ["ormMap", "heightMap", "parallaxScale", "neuralBRDF"]) {
    const record: Record<string, unknown> = { retainedGeometry: true, id: "panel", kind: "mesh", materialIndex: 0, renderPass: "opaque" };
    ctx.sceneStampRetainedMeshCSSInput(record, {});
    assert.ok(ctx.sceneRetainedMeshCSSInputFingerprint(record) > 0);
    const before = ctx.sceneCSSInputSignature({meshObjects: [record]});
    record[key] = key === "parallaxScale" ? 0.1 : "texture";
    assert.equal(ctx.sceneRetainedMeshCSSInputFingerprint(record), 0);
    assert.notEqual(ctx.sceneCSSInputSignature({meshObjects: [record]}), before);
  }
});
