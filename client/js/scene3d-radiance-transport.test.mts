import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const ts = require(path.join(ROOT, "client/runtime/node_modules/typescript"));

function loadClassic(relPath: string): any {
  const source = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const win: any = {};
  const ctx: any = { window: win, globalThis: win, console, Math, Number, Boolean, Object, Array, Map, WeakMap, Set,
    Float32Array, Uint32Array, Uint8Array, ArrayBuffer, DataView };
  win.globalThis = win;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return win;
}

test("radiance transport schedules NRC queries and training while propagating dirty-BVH generations", () => {
  const win = loadClassic("client/runtime/scene3d/neural-radiance-cache-wgpu.ts");
  const api = win.__gosx_scene3d_nrc_api;
  assert.equal(typeof api.createRadianceTransportBridge, "function");
  const calls: any[] = [];
  const cache = {
    reset() { calls.push(["reset"]); },
    encodeQuery(_encoder: any, _queries: any, _results: any, count: number) { calls.push(["query", count]); },
    encodeTrain(_encoder: any, _samples: any, count: number) { calls.push(["train", count]); },
  };
  const bridge = api.createRadianceTransportBridge(cache);
  const bvh = {};
  const queries = { queriesBuf: {}, resultsBuf: {}, count: 4 };
  const samples = { samplesBuf: {}, count: 6 };
  const first = bridge.schedule({}, { producer: "gi", bvhState: { bvh, dirtyEpoch: 1 }, queries, samples });
  assert.deepEqual([first.generation, first.queried, first.trained], [0, true, true]);

  const stale = bridge.schedule({}, { producer: "pathtracer", bvhState: { bvh, dirtyEpoch: 2 },
    queries: { ...queries, generation: 0 }, samples: { ...samples, generation: 0 } });
  assert.deepEqual([stale.generation, stale.queried, stale.trained], [1, false, false]);
  assert.equal(calls.filter((call) => call[0] === "reset").length, 1);

  const current = bridge.schedule({}, { producer: "pathtracer", bvhState: { bvh, dirtyEpoch: 2 },
    queries: { ...queries, generation: 1 }, samples: { ...samples, generation: 1 } });
  assert.deepEqual([current.generation, current.queried, current.trained], [1, true, true]);
  assert.equal(calls.filter((call) => call[0] === "query").length, 2);
  assert.equal(calls.filter((call) => call[0] === "train").length, 2);

  const disabled = api.createRadianceTransportBridge(cache, { enabled: false });
  const disabledResult = disabled.schedule({}, { queries, samples });
  assert.equal(disabledResult.generation, 0);
  assert.equal(disabledResult.queried, false);
  assert.equal(disabledResult.trained, false);
});

test("GI and path tracing expose ray-query-ready acceleration descriptors with software BVH fallback", () => {
  const bvh = { accelerationStructure: { ready: true, id: "as" } };
  const device = { features: { has: (name: string) => name === "ray-query" } };
  for (const [file, apiName] of [
    ["client/runtime/scene3d/gi-wgpu.ts", "__gosx_scene3d_gi_wgpu_api"],
    ["client/runtime/scene3d/pathtracer-wgpu.ts", "__gosx_scene3d_pathtracer_wgpu_api"],
  ]) {
    const api = loadClassic(file)[apiName];
    const fallback = api.describeAccelerationStructure({}, device);
    assert.equal(fallback.traceBackend, "software-bvh");
    assert.equal(fallback.softwareBVHFallback, true);
    const hardware = api.describeAccelerationStructure(bvh, device);
    assert.equal(hardware.traceBackend, "hardware-ray-query");
    assert.equal(hardware.rayQueryReady, true);
    assert.equal(hardware.accelerationStructure, bvh.accelerationStructure);
    assert.equal(hardware.softwareBVHFallback, true);
  }
});

test("GI and path tracing controllers accept an opt-in radiance transport schedule", () => {
  for (const file of ["client/runtime/scene3d/gi-wgpu.ts", "client/runtime/scene3d/pathtracer-wgpu.ts"]) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    assert.match(source, /radianceTransport\?: RadianceTransportBridge/);
    assert.match(source, /transport\.schedule\(encoder/);
    assert.match(source, /queries: frame\?\.radianceQueries, samples: frame\?\.radianceSamples/);
  }
});
