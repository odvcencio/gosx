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

test("WebGPU cache warmup reports non-blocking hit and miss telemetry", async () => {
  const events: any[] = [];
  class EventMock {
    type: string;
    detail: any;
    constructor(type: string, init: any) { this.type = type; this.detail = init.detail; }
  }
  const sandbox: any = {
    CustomEvent: EventMock,
    dispatchEvent(event: any) { events.push(event); },
    wgpuEnvUsesHDR: () => false,
  };
  runScript(LAZY_DISPATCH, sandbox);
  const state: any = { device: {}, _gosxLazyIDBWarmed: false };
  sandbox.__gosx_scene3d_pipeline_idb_cache_api = {
    warmFromCache: async (_device: any, key: string) => ({
      backend: "memory", found: key === "exists", cacheHit: key === "exists",
      manifestHit: key === "exists", manifestMiss: key !== "exists", warmed: key === "exists" ? 3 : 0,
    }),
  };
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
  const sandbox: any = {
    console, window: null, CustomEvent: class {}, dispatchEvent() {}, location: { pathname: "/arena" },
    __gosx_scene3d_pipeline_idb_cache_api: {
      watch: (device: any, setting: any, key: string) => { calls.push([device, setting.dbName, setting.maxEntries, key]); return "cache"; },
      warmFromCache: (_device: any, key: string, opts: any) => { calls.push([key, opts.cache]); return Promise.resolve(null); },
    },
    wgpuLazyFlag: (value: any) => Boolean(value && value.enabled),
  };
  runScript(LAZY_DISPATCH, sandbox);
  sandbox.wgpuLazyWarmIDB({ rawDevice: "raw", device: "guarded" }, { pipelineIDBCache: { enabled: true, dbName: "mine", maxEntries: 9 } });
  assert.deepEqual(calls, [["raw", "mine", 9, "gosx-scene3d-default/arena"], ["gosx-scene3d-default/arena", "cache"]]);
});

test("a warmed post pass is the one the first slot of its device receives", () => {
  const api = warmupContext();
  let made = 0, prepared = 0;
  const factory = (host: any) => ({ id: ++made, host, prepare() { prepared++; } });
  const kinds: any = { motionBlur: factory };
  const state = { gl: "context" };
  api.effect(kinds, state, { kind: "motionBlur" });
  api.effect(kinds, state, { kind: "motionBlur" });
  assert.deepEqual([made, prepared], [1, 1], "a second warm-up builds nothing");
  assert.equal(kinds.motionBlur("context").id, 1);
  assert.equal(kinds.motionBlur, factory, "the warm pass is handed out once");
  api.effect(kinds, { gl: "context", 0: { kind: "motionBlur" } }, { kind: "motionBlur" });
  api.effect(kinds, state, { kind: "unknown" });
  assert.equal(made, 1, "a live or unknown effect is left alone");
});

test("decal lighting reads rgb() colours", () => {
  const sandbox: any = { console, __gosx_scene3d_api: { sceneColorRGBA: (text: string, fallback: number[]) => (text === "rgb(255, 0, 0)" ? [1, 0, 0, 1] : fallback) } };
  runScript("client/runtime/scene3d/depthfx.ts", sandbox);
  for (const [text, want] of [["rgb(255, 0, 0)", [1, 0, 0]], ["no-such-colour", [0.5, 0.5, 0.5]]] as [string, number[]][]) {
    const out = new Float32Array(3);
    sandbox.__gosx_scene3d_depthfx_api.parseColor(text, out, 0, 0.5);
    assert.deepEqual([...out], want, text);
  }
});
