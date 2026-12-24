import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(dirname, "../..");
const require = createRequire(import.meta.url);
const localTS = path.join(root, "client/runtime/node_modules/typescript");
const ts = require(fs.existsSync(localTS) ? localTS : "typescript");

function runScript(relativePath: string, sandbox: any): any {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return vm.runInContext(javascript, vm.createContext(sandbox));
}

function cacheContext() {
  const sandbox: any = {
    console, Math, JSON, Number, Object, Array, String, Boolean, Date, Promise, Error,
    Map, Set, WeakMap, WeakSet, WeakRef, Uint8Array, Uint32Array, DataView, ArrayBuffer,
    TextEncoder, TextDecoder, indexedDB: undefined,
  };
  runScript("client/runtime/scene3d/pipeline-idb-cache.ts", sandbox);
  return sandbox.__gosx_scene3d_pipeline_idb_cache_api;
}

const LAZY_DISPATCH = "client/runtime/scene3d/webgpu-lazy-feature-dispatch.ts";

test("default pipeline cache is manifest-versioned, observable, and memory-backed without IndexedDB", async () => {
  const api = cacheContext();
  assert.equal(api.schemaVersion, 2);
  assert.equal(api.manifestVersion, 1);
  const device = { createShaderModule: (desc: any) => ({ code: desc.code }) };
  const descriptor = { kind: "shader-module", label: "visible-pbr", code: "fn visible() {}" };
  const recorded = await api.recordPipelines("warmup-test", [descriptor]);
  assert.equal(recorded.backend, "memory");
  assert.equal(recorded.recorded, 1);
  assert.equal(recorded.persisted, true);
  const warmed = await api.warmFromCache(device, "warmup-test");
  assert.equal(warmed.backend, "memory");
  assert.equal(warmed.manifestHit, true);
  assert.equal(warmed.manifestMiss, false);
  assert.equal(warmed.found, true);
  assert.equal(warmed.warmed, 1);
  assert.equal(warmed.errors.length, 0);
  const missing = await api.warmFromCache(device, "not-recorded");
  assert.equal(missing.manifestHit, false);
  assert.equal(missing.manifestMiss, true);
  assert.equal(missing.found, false);
  const stats = await api.getDefaultCache().stats();
  assert.equal(stats.backend, "memory");
  assert.equal(stats.manifestHits, 1);
  assert.equal(stats.manifestMisses, 1);
});

test("shader warmup prioritizes visible declarations and emits a bounded batch per frame", () => {
  const sandbox: any = {
    Date,
    Float32Array,
    Uint32Array,
    CustomEvent: undefined,
    __gosx_scene3d_api: {
      sceneWorldObjectRenderPass: () => "opaque",
      scenePBRObjectRenderPass: () => "opaque",
    },
  };
  runScript("client/runtime/scene3d/pipeline-warmup.ts", sandbox);
  const mount = { setAttribute() {}, dispatchEvent() {}, isConnected: true };
  const renderer = { kind: "webgpu", shaderPrograms: () => ({ total: 0, pending: 0, failed: 0 }) };
  const props = { shaderWarmup: { perFrameBudget: 1, materials: [
    { material: { label: "background" } },
    { visible: true, material: { label: "visible" } },
    { material: { label: "declared" } },
  ] } };
  const profile = (material: any) => material;
  const api = sandbox.__gosx_scene3d_warmup_api;
  const first = api.frame(mount, props, renderer, profile);
  assert.equal(first.materials[0].label, "visible");
  api.settle({ warmup: first }, "submitted");
  const second = api.frame(mount, props, renderer, profile);
  assert.equal(second.materials.length, 1);
  assert.equal(second.materials[0].label, "background");
  api.settle({ warmup: second }, "submitted");
  const third = api.frame(mount, props, renderer, profile);
  assert.equal(third.materials.length, 1);
  assert.equal(third.materials[0].label, "declared");
  api.settle({ warmup: third }, "submitted");
  assert.equal(api.frame(mount, props, renderer, profile), null);
});

// The renderer's side and the cache's own file, with fakes in place of the parts
// that touch storage.
function warmSceneContext(fakes: any, extra: any = {}) {
  const sandbox: any = { console, WeakMap, WeakSet, Map, Set, dispatchEvent() {}, CustomEvent: class {}, ...extra };
  runScript(LAZY_DISPATCH, sandbox);
  runScript("client/runtime/scene3d/pipeline-idb-cache.ts", sandbox);
  Object.assign(sandbox.__gosx_scene3d_pipeline_idb_cache_api, fakes);
  return sandbox;
}

test("WebGPU cache warmup reports non-blocking hit and miss telemetry", async () => {
  const events: any[] = [];
  class EventMock {
    type: string;
    detail: any;
    constructor(type: string, init: any) { this.type = type; this.detail = init.detail; }
  }
  const state: any = { device: {}, _gosxLazyIDBWarmed: false };
  const sandbox = warmSceneContext({
    watch: () => null,
    warmFromCache: async (_device: any, key: string) => ({
      backend: "memory", found: key === "exists", cacheHit: key === "exists",
      manifestHit: key === "exists", manifestMiss: key !== "exists", warmed: key === "exists" ? 3 : 0,
    }),
  }, { CustomEvent: EventMock, dispatchEvent(event: any) { events.push(event); } });
  sandbox.wgpuLazyWarmIDB(state, { pipelineIDBCache: { enabled: true, cacheKey: "exists" } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(state._gosxPipelineIDBCacheTelemetry.hit, true);
  assert.equal(state._gosxPipelineIDBCacheTelemetry.warmed, 3);
  assert.equal(events[0].type, "gosx:scene3d:pipeline-cache");
  assert.equal(events[0].detail.backend, "memory");
});

function warmupContext(extra: any = {}) {
  const sandbox: any = {
    Date, Float32Array, Uint32Array, JSON, console, CustomEvent: undefined,
    __gosx_scene3d_api: { sceneWorldObjectRenderPass: () => "opaque", scenePBRObjectRenderPass: () => "opaque" },
    ...extra,
  };
  runScript("client/runtime/scene3d/pipeline-warmup.ts", sandbox);
  return sandbox.__gosx_scene3d_warmup_api;
}

test("warm-up bundles carry instanced culling choices and PipelineWarmup entries", () => {
  const api = warmupContext();
  const mount = { setAttribute() {}, dispatchEvent() {}, isConnected: true };
  const renderer = { kind: "webgpu" };
  const entry = { label: "own", wgsl: "" };
  for (const [name, props, want] of [
    ["instanced double sided", { shaderWarmup: { materials: [{ material: {}, instances: 4, doubleSided: true }] } }, (b: any) => b.instancedMeshes[0].doubleSided === true],
    ["pipelines beside materials", { shaderWarmup: { materials: [{ material: {} }] }, pipelineWarmup: [entry] }, (b: any) => b.pipelines.length === 1],
    ["pipelines alone", { pipelineWarmup: [entry] }, (b: any) => b.pipelines.length === 1],
    ["pipelines only on the last batch", { shaderWarmup: { perFrameBudget: 1, materials: [{ material: {} }, { material: {} }] }, pipelineWarmup: [entry] }, (b: any) => b.pipelines.length === 0],
  ] as any[]) {
    const bundle = api.frame(Object.create(mount), props, renderer, (source: any) => ({ ...source }));
    assert.ok(bundle && want(bundle), name);
  }
});

test("WebGPU compiles the PipelineWarmup entries written in WGSL, once", () => {
  const made: string[] = [];
  const warned: string[] = [];
  const api = warmupContext({ console: { warn: (text: string) => warned.push(text) } });
  const device = {
    createShaderModule: (desc: any) => ({ code: desc.code }),
    createRenderPipelineAsync: (desc: any) => { made.push("render " + desc.label + " " + desc.layout); return Promise.resolve({}); },
    createComputePipelineAsync: (desc: any) => { made.push("compute " + desc.label + " " + desc.compute.entryPoint); return Promise.resolve({}); },
  };
  const list = [
    { label: "gl", vertexGLSL: "v", fragmentGLSL: "f" },
    { label: "draw", wgsl: "shader", descriptor: { vertex: { entryPoint: "v" } } },
    { label: "simulate", kind: "compute-pipeline", wgslSources: { compute: "shader" }, descriptor: { compute: { entryPoint: "c" } } },
    { label: "empty" },
  ];
  api.pipelines(device, list);
  api.pipelines(device, list);
  assert.deepEqual(made, ["render draw auto", "compute simulate c"]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /"empty".*no WGSL/);
});

test("the watched pipeline cache shares equal pipelines and stores what the renderer asked for", async () => {
  let creations = 0;
  class GPUDevice {
    createShaderModule(desc: any) { return { ...desc }; }
    createRenderPipeline(desc: any) { creations++; return { desc }; }
  }
  const sandbox: any = {
    console, Math, JSON, Number, Object, Array, String, Boolean, Date, Promise, Error, Map, Set, WeakMap, WeakSet, WeakRef,
    Uint8Array, Uint32Array, DataView, ArrayBuffer, TextEncoder, TextDecoder, indexedDB: undefined, GPUDevice,
    setTimeout: (run: () => void) => { setImmediate(run); return 1; }, clearTimeout() {},
  };
  runScript("client/runtime/scene3d/pipeline-idb-cache.ts", sandbox);
  const api = sandbox.__gosx_scene3d_pipeline_idb_cache_api;
  const device: any = new GPUDevice();
  const cache = api.watch(device, { enabled: true, maxEntries: 1 }, "page");
  const describe = (label: string, code: string) => ({ label, layout: "auto", vertex: { module: device.createShaderModule({ code }), entryPoint: "v" } });
  const first = device.createRenderPipeline(describe("a", "one"));
  assert.equal(device.createRenderPipeline(describe("b", "one")), first, "equal pipelines are one object");
  assert.notEqual(device.createRenderPipeline(describe("c", "two")), first);
  assert.equal(creations, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const stored = await cache.get("manifest:page");
  assert.equal(JSON.parse(stored.descriptorJson).entries.length, 1, "MaxEntries caps the stored set");
});

test("the pipeline cache settings reach the watched cache", () => {
  const calls: any[] = [];
  const sandbox = warmSceneContext({
    watch: (device: any, setting: any, key: string) => { calls.push([device, setting.dbName, setting.maxEntries, key]); return "cache"; },
    warmFromCache: (_device: any, key: string, opts: any) => { calls.push([key, opts.cache]); return Promise.resolve(null); },
  }, { location: { pathname: "/arena" } });
  const renderer = { rawDevice: "raw", device: "guarded" };
  for (let frame = 0; frame < 2; frame++) sandbox.wgpuLazyWarmIDB(renderer, { pipelineIDBCache: { enabled: true, dbName: "mine", maxEntries: 9 } });
  assert.deepEqual(calls, [["raw", "mine", 9, "gosx-scene3d-default/arena"], ["gosx-scene3d-default/arena", "cache"]]);
});

test("warm-up builds every listed variant of a post pass, which its renderer owns until a slot takes it", () => {
  for (const chunk of ["depthfx", "smaa"]) {
    const sandbox: any = { console };
    runScript("client/runtime/scene3d/" + chunk + ".ts", sandbox);
    const api = sandbox["__gosx_scene3d_" + chunk + "_api"];
    const kind = chunk === "smaa" ? "smaa" : "motionBlur";
    const built: any[] = [];
    const factory = () => {
      const pass: any = { qualities: [], disposed: 0, apply: () => false, prepare: (effect: any) => pass.qualities.push(effect?.quality), dispose: () => pass.disposed++ };
      built.push(pass);
      return pass;
    };
    if (chunk === "smaa") api.webgl = factory;
    else api.webgl.motionBlur = factory;
    const state = { gl: "context" };
    for (const quality of ["low", "high", "low", "high"]) api.prepare(state, { kind, quality });
    api.prepare(state, { kind: "toneMapping" });
    assert.equal(built.length, 1, chunk + ": one pass serves every variant");
    if (chunk === "depthfx") assert.deepEqual(built[0].qualities, ["low", "high"], "each variant is prepared once");
    api.dispose(state);
    assert.equal(built[0].disposed, 1, chunk + ": the pass no frame took is disposed with its renderer");

    api.prepare(state, { kind });
    api.webglRun(state, { kind }, 0, null, null, 1, 1, null, {});
    assert.equal(built.length, 2, chunk + ": the first slot takes the warmed pass");
    api.dispose(state);
    assert.equal(built[1].disposed, 1, chunk + ": a taken pass is disposed once");
  }
});

test("a half-written PipelineWarmup GLSL entry is reported", () => {
  const warned: string[] = [];
  const api = warmupContext({ console: { warn: (text: string) => warned.push(text) } });
  api.pipelines({}, [{ label: "half-v", vertexGLSL: "v" }, { label: "half-f", fragmentGLSL: "f" }]);
  assert.equal(warned.length, 2);
  assert.match(warned[0], /"half-v".*vertexGLSL and fragmentGLSL/);

  const sandbox: any = { console: { warn: (text: string) => warned.push(text) }, JSON, scenePBRPrepareBundlePrograms() {} };
  runScript("client/runtime/scene3d/webgl-warmup.ts", sandbox);
  sandbox.sceneWebGLPrepareWarmup({}, { pipelines: [{ label: "half", fragmentGLSL: "f" }, { label: "wgsl", wgsl: "w" }] }, {});
  assert.equal(warned.length, 3, "WebGL2 reports the half entry and leaves the WebGPU one alone");
  assert.match(warned[2], /"half".*vertexGLSL and fragmentGLSL/);
});

test("caches that share a page store what all of them compiled", async () => {
  class GPUDevice {
    createShaderModule(desc: any) { return { ...desc }; }
    createRenderPipeline(desc: any) { return { desc }; }
  }
  class WebGL2RenderingContext {
    linkProgram() {}
    getAttachedShaders(program: any) { return program.shaders; }
    getShaderParameter(shader: any) { return shader.type; }
    getShaderSource(shader: any) { return shader.source; }
    isContextLost() { return false; }
  }
  const sandbox: any = {
    console, Math, JSON, Number, Object, Array, String, Boolean, Date, Promise, Error, Map, Set, WeakMap, WeakSet, WeakRef,
    Uint8Array, Uint32Array, DataView, ArrayBuffer, TextEncoder, TextDecoder, indexedDB: undefined, GPUDevice, WebGL2RenderingContext,
    setTimeout: (run: () => void) => { setImmediate(run); return 1; }, clearTimeout() {}, location: { pathname: "/two" },
  };
  runScript("client/runtime/scene3d/pipeline-idb-cache.ts", sandbox);
  const api = sandbox.__gosx_scene3d_pipeline_idb_cache_api;
  const setting = { enabled: true, dbName: "shared" };
  let cache: any, glCache: any;
  for (const code of ["first", "second"]) {
    const device: any = new GPUDevice();
    cache = api.watch(device, setting, "page");
    device.createRenderPipeline({ layout: "auto", vertex: { module: device.createShaderModule({ code }), entryPoint: "v" } });
    const gl: any = new WebGL2RenderingContext();
    Object.assign(gl, { VERTEX_SHADER: 0, SHADER_TYPE: 1 });
    glCache = api.watchGL(gl, setting);
    gl.linkProgram({ shaders: [{ type: 0, source: code + "-v" }, { type: 1, source: code + "-f" }] });
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  const webgpu = JSON.parse((await cache.get("manifest:page")).descriptorJson).entries;
  assert.equal(webgpu.length, 2, "both devices' pipelines");
  const webgl = JSON.parse((await glCache.get("gosx-scene3d-glsl/two")).descriptorJson);
  assert.equal(webgl.length, 2, "both contexts' programs");
});

test("a warm-up batch waits for the file that draws its effects, and does without it when the file fails", () => {
  let missing: (() => void) | undefined, asked = 0, ready = false;
  const sandbox: any = {
    console, Set, Map, WeakMap, Object, Array, String, Boolean, Promise, Error, Math, JSON, Number,
    wgpuPostChainReady: () => ready,
    sceneWebGPURequestLeaf(_state: any, key: string, failed: () => void) { assert.equal(key, "webgpu-post"); asked++; missing = failed; return "pending"; },
    sceneTransmissionEffects: (effects: any[]) => effects.concat({ kind: "toneMapping", implicit: true }),
  };
  runScript(LAZY_DISPATCH, sandbox);
  const listed = { postEffects: [{ kind: "bloom" }] }, state: any = {};
  const kinds = (passes: any) => passes && passes.map((p: any) => p.kind).join();
  assert.equal(kinds(sandbox.wgpuWarmupEffects(state, { postEffects: [] }, {})), "");
  assert.equal(asked, 0, "nothing listed, nothing fetched");
  assert.equal(sandbox.wgpuWarmupEffects(state, listed, {}), null);
  assert.equal(asked, 1);
  missing!();
  assert.equal(kinds(sandbox.wgpuWarmupEffects(state, listed, {})), "", "the rest is warmed without the effects");
  ready = true;
  assert.equal(kinds(sandbox.wgpuWarmupEffects({}, listed, {})), "bloom,toneMapping");
});

test("decal lighting reads the colours every scene field accepts", () => {
  const shared: any = vm.createContext({});
  for (const name of ["10-runtime-scene-utils.ts", "11-scene-math.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "client/js/bootstrap-src", name), "utf8"), shared, { filename: name });
  }
  const sandbox: any = { console, __gosx_scene3d_api: { sceneColorRGBA: shared.sceneColorRGBA } };
  runScript("client/runtime/scene3d/depthfx.ts", sandbox);
  for (const [text, want] of [
    ["rgb(255, 0, 0)", [1, 0, 0]], ["#f00", [1, 0, 0]], ["#ff000080", [1, 0, 0]], ["00ff00", [0, 1, 0]],
    ["#abcde", [0.5, 0.5, 0.5]], ["no-such-colour", [0.5, 0.5, 0.5]], [undefined, [0.5, 0.5, 0.5]],
  ] as [string, number[]][]) {
    const out = new Float32Array(3);
    sandbox.__gosx_scene3d_depthfx_api.parseColor(text, out, 0, 0.5);
    assert.deepEqual([...out], want, String(text));
  }

});
