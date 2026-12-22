import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");
const stripTypeScriptTypes = (require("node:module") as any).stripTypeScriptTypes;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function runSource(context: any, relativePath: string): string {
  const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context, { filename: relativePath });
  return source;
}

function loadLazyChunks(window: any): any {
  const context = vm.createContext({ window, applyScenePostUniformsCommand: () => {} });
  runSource(context, "client/runtime/generated/scene-chunks.ts");
  runSource(context, "client/runtime/scene3d/optional-chunks.ts");
  return context;
}

function loadDispatch(window: any): { context: any; source: string } {
  const context = vm.createContext({ window });
  const source = readWebGPULazyDispatchSource();
  vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context);
  return { context, source };
}

test("W46 lazy feature chunks are strictly environment-gated", async () => {
  let requests = 0;
  const context = loadLazyChunks({ __gosx: { host: { scripts: { load() { requests++; } } } } });
  const detect = context.sceneDetectLazyChunks;
  const disabled = { gpuDriven: false, foliage: { enabled: false }, waterWakes: null };
  assert.deepEqual(Array.from(detect({ environment: disabled })), []);
  const disabledResult = await context.sceneLoadLazyChunks({ environment: disabled });
  assert.equal(disabledResult.requested.length, 0);
  assert.equal(disabledResult.loaded.length, 0);
  assert.equal(disabledResult.failed.length, 0);
  assert.equal(requests, 0);
  assert.deepEqual(Array.from(detect({ environment: { gpuDriven: true } })), ["gpu-driven"]);
  assert.deepEqual(Array.from(detect({ environment: { foliage: true } })), ["foliage"]);
  assert.deepEqual(Array.from(detect({ environment: { waterWakes: true } })), ["water-wakes"]);

  const specs = Array.from(context.window.__gosx_scene3d_api.lazyChunkSpecs) as Array<{ key: string; apiKey: string }>;
  for (const [key, apiKey] of [
    ["gpu-driven", "__gosx_scene3d_gpu_driven_api"],
    ["foliage", "__gosx_scene3d_foliage_api"],
    ["water-wakes", "__gosx_scene3d_water_wakes_api"],
  ]) assert.equal(specs.find((spec) => spec.key === key)?.apiKey, apiKey);
});

test("W46 WebGPU dispatch honors flags and disposes live APIs", () => {
  const renders: string[] = [];
  const disposals: string[] = [];
  const api = (name: string, render: string, dispose: string) => ({
    [render]() { renders.push(name); },
    [dispose]() { disposals.push(name); },
  });
  const window = {
    __gosx_scene3d_gpu_driven_api: api("gpu-driven", "renderGPUDrivenFrame", "disposeGPUDriven"),
    __gosx_scene3d_foliage_api: api("foliage", "renderFoliageFrame", "disposeFoliage"),
    __gosx_scene3d_water_wakes_api: api("water-wakes", "renderWaterWakesFrame", "disposeWaterWakes"),
  };
  const { context, source } = loadDispatch(window);
  const dispatcher = fs.readFileSync(new URL("../runtime/scene3d/webgpu-lazy-feature-dispatch.ts", import.meta.url), "utf8");
  assert.ok(dispatcher.trimEnd().split(/\r?\n/).length <= 314, "lazy feature dispatcher must stay at or below 314 lines");

  const owner = { device: {} };
  const hdr = { id: "hdr" };
  const disabledBundle = { environment: { gpuDriven: false, foliage: false, waterWakes: false } };
  context.wgpuLazyWaterWakes(owner, {}, disabledBundle, 0, 0, null);
  context.wgpuLazyPreFrame(owner, {}, disabledBundle, { bundle: disabledBundle });
  context.wgpuLazyPostFrame(owner, {}, { bundle: disabledBundle, postTarget: { colorView: hdr } });
  assert.deepEqual(renders, []);

  const enabledBundle = { environment: { gpuDriven: true, foliage: true, waterWakes: true } };
  context.wgpuLazyWaterWakes(owner, {}, enabledBundle, 0, 0, null); // before the preframe: oceans and pools read it
  context.wgpuLazyPreFrame(owner, {}, enabledBundle, { bundle: enabledBundle });
  context.wgpuLazyPostFrame(owner, {}, { bundle: enabledBundle, postTarget: { colorView: hdr } });
  assert.deepEqual(renders, ["water-wakes", "gpu-driven", "foliage"]);
  context.wgpuLazyDispose(owner);
  assert.deepEqual(disposals, ["gpu-driven", "foliage", "water-wakes"]);
});
