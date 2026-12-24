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

function runSource(context: any, relativePath: string): void {
  const source = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
  vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context, { filename: relativePath });
}

function loadDetector(): (bundle: any) => string[] {
  const context = vm.createContext({ window: {}, applyScenePostUniformsCommand: () => {} });
  runSource(context, "client/runtime/generated/scene-chunks.ts");
  runSource(context, "client/runtime/scene3d/optional-chunks.ts");
  return (context as any).sceneDetectLazyChunks;
}

function loadDispatch(window: any): any {
  const context = vm.createContext({ window });
  vm.runInContext(stripTypeScriptTypes(readWebGPULazyDispatchSource(), { mode: "strip" }), context);
  return context;
}

test("beauty client detection opts in only to enabled features", () => {
  const detect = loadDetector();
  assert.deepEqual(Array.from(detect({})), []);
  assert.deepEqual(Array.from(detect({
    studioIBL: { enabled: false }, planarReflector: false,
    selenaEffect: { enabled: false }, selenaPostChain: false,
  })), []);
  assert.deepEqual(Array.from(detect({
    environment: { studioIBL: true, planarReflector: { enabled: true }, selenaPostChain: true },
  })), ["studio-ibl", "planar-reflector", "selena-effect"]);
  assert.deepEqual(Array.from(detect({ selenaEffect: { enabled: true } })), ["selena-effect"]);
});

test("beauty WebGPU pre/post hooks dispatch with frame contexts", () => {
  const calls: Array<{ name: string; ctx: any }> = [];
  const window: any = {
    __gosx_scene3d_studio_ibl_api: { renderStudioIBLFrame(ctx: any) { calls.push({ name: "studio", ctx }); } },
    __gosx_scene3d_planar_reflector_api: { renderPlanarReflectorFrame(ctx: any) { calls.push({ name: "planar", ctx }); } },
    __gosx_scene3d_selena_effect_api: { renderSelenaFrame(ctx: any) { calls.push({ name: "selena", ctx }); } },
    __gosx_scene3d_frame_graph_api: { runAliasedFrame(ctx: any) { calls.push({ name: "frame-graph", ctx }); } },
  };
  const dispatch = loadDispatch(window);
  const owner = { device: {} };
  const bundle = { environment: {
    studioIBL: { enabled: true }, planarReflector: true,
    selenaPostChain: { enabled: true }, frameGraph: { enabled: true },
  } };
  const hdr = { id: "hdr" };
  const frame = { bundle, width: 20, height: 10 };
  assert.equal(dispatch.wgpuLazyPreFrame(owner, {}, bundle, frame), null);
  assert.equal(dispatch.wgpuLazyPostFrame(owner, {}, { ...frame, postTarget: { colorView: hdr } }), hdr);
  assert.deepEqual(calls.map(call => call.name), ["studio", "planar", "selena", "frame-graph"]);
  assert.equal(calls[0].ctx.owner, owner);
  assert.equal(calls[0].ctx.frame, frame);
  assert.equal(calls[2].ctx.owner, owner);
  assert.equal(calls[2].ctx.colorView, hdr);
});

test("beauty hooks stay inert when disabled and feature disposers run", () => {
  const calls: string[] = [];
  const window: any = {
    __gosx_scene3d_studio_ibl_api: {
      renderStudioIBLFrame() { calls.push("render-studio"); },
      disposeStudioIBL(owner: any) { calls.push(owner.tag + ":studio"); },
    },
    __gosx_scene3d_planar_reflector_api: {
      renderPlanarReflectorFrame() { calls.push("render-planar"); },
      disposePlanarReflector(owner: any) { calls.push(owner.tag + ":planar"); },
    },
    __gosx_scene3d_selena_effect_api: {
      renderSelenaFrame() { calls.push("render-selena"); },
      disposeSelenaEffect(owner: any) { calls.push(owner.tag + ":selena"); },
    },
    __gosx_scene3d_frame_graph_api: { runAliasedFrame() { calls.push("render-frame-graph"); } },
  };
  const dispatch = loadDispatch(window);
  const owner = { device: {}, tag: "owner" };
  const bundle = { environment: {
    studioIBL: false, planarReflector: { enabled: false },
    selenaEffect: false, selenaPostChain: { enabled: false }, frameGraph: false,
  } };
  const hdr = { id: "hdr" };
  assert.equal(dispatch.wgpuLazyPreFrame(owner, {}, bundle, { bundle }), null);
  assert.equal(dispatch.wgpuLazyPostFrame(owner, {}, { bundle, postTarget: { colorView: hdr } }), hdr);
  assert.deepEqual(calls, []);

  dispatch.wgpuLazyDispose(owner);
  assert.deepEqual(calls, ["owner:studio", "owner:planar", "owner:selena"]);
});

test("beauty W46 hooks match the live lazy feature dispatch", () => {
  const calls: string[] = [];
  const api = (name: string, render: string, dispose: string) => ({
    [render]() { calls.push(name); },
    [dispose]() { calls.push(name + ":dispose"); },
  });
  const window: any = {
    __gosx_scene3d_gpu_driven_api: api("gpu-driven", "renderGPUDrivenFrame", "disposeGPUDriven"),
    __gosx_scene3d_foliage_api: api("foliage", "renderFoliageFrame", "disposeFoliage"),
    __gosx_scene3d_water_wakes_api: api("water-wakes", "renderWaterWakesFrame", "disposeWaterWakes"),
  };
  const dispatch = loadDispatch(window);
  const bundle = { environment: { gpuDriven: true, foliage: true, waterWakes: true } };
  const hdr = { id: "hdr" };
  dispatch.wgpuLazyWaterWakes({ device: {} }, {}, bundle, 0, 0, null); // runs before the preframe
  dispatch.wgpuLazyPreFrame({ device: {} }, {}, bundle, { bundle });
  dispatch.wgpuLazyPostFrame({ device: {} }, {}, { bundle, postTarget: { colorView: hdr } });
  assert.deepEqual(calls, ["water-wakes", "gpu-driven", "foliage"]);
  dispatch.wgpuLazyDispose({ device: {} });
  assert.deepEqual(calls, ["water-wakes", "gpu-driven", "foliage", "gpu-driven:dispose", "foliage:dispose", "water-wakes:dispose"]);
});
