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
  runScript("client/runtime/scene3d/webgpu-lazy-feature-dispatch.ts", sandbox);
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
