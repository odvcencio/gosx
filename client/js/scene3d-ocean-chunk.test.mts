import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness, createWebGLRendererForPost, bundleBoxes, bundleMeshScene, freshFeatureBundleSource, renderPreparedFrame } = require("./runtime-test-harness.ts");

const viewport = { width: 64, height: 64 };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const attribute = "data-gosx-scene3d-ocean";
const ocean = { level: 0, windDirection: 0, waveHeight: 0.8, waveLength: 18, choppiness: 0.6, speed: 1, deepColor: "#03141f", shallowColor: "#1f6f78",
  scatterColor: "#2fa58f", foamColor: "#e9eef0", clarity: 4, roughness: 0.06, foam: 0.6, surf: 0.5, extent: 4000, bathymetry: null };

// The loader under control: it records each request and settles on demand.
function controlledLoader(context: any, mount: any) {
  const loader = { keys: [] as string[], resolve: null as any, reject: null as any, wakes: 0 };
  mount.addEventListener("gosx:scene3d:program-ready", () => loader.wakes++);
  context.__gosx_scene3d_api.ensureLazyChunkLoaded = (key: string) => {
    loader.keys.push(key);
    return new Promise((resolve, reject) => { loader.resolve = resolve; loader.reject = reject; });
  };
  return loader;
}

async function webgpu() {
  const h = await createBoardWebGPUHarness({ fresh: true, rendererLeaves: ["webgpu-post"] });
  const bundle = bundleMeshScene(h.env.context.__gosx_scene3d_api, bundleBoxes(1, 1));
  return { h, context: h.env.context, mount: h.mount, bundle, loader: controlledLoader(h.env.context, h.mount),
    frame: () => h.renderer.render(bundle, viewport, {}), settled: () => renderPreparedFrame(h.renderer, bundle, viewport, {}) };
}

function webgl() {
  const h = createWebGLRendererForPost({ fresh: true, oceanChunk: false });
  const mount = h.env.document.createElement("div"); mount.appendChild(h.canvas);
  const gl = h.canvas.getContext("webgl2");
  gl.createSampler = () => ({}); gl.deleteSampler = () => {}; gl.samplerParameteri = () => {}; gl.bindSampler = () => {};
  gl.uniform4fv ||= () => {}; gl.blendFuncSeparate ||= () => {};
  const bundle = bundleMeshScene(h.env.context.__gosx_scene3d_api, bundleBoxes(1, 1));
  return { h, context: h.env.context, mount, bundle, loader: controlledLoader(h.env.context, mount), frame: () => h.renderer.render(bundle, viewport) };
}

test("a scene without an ocean never requests an ocean file", async () => {
  const gpu = await webgpu();
  assert.equal(await gpu.settled(), "submitted");
  assert.deepEqual(gpu.loader.keys, []);
  assert.equal(gpu.mount.getAttribute(attribute), "none");
  gpu.h.renderer.dispose();
  const gl = webgl();
  gl.frame();
  assert.deepEqual(gl.loader.keys, []);
  assert.equal(gl.mount.getAttribute(attribute), "none");
  gl.h.renderer.dispose();
});

test("WebGPU keeps its last frame until the file of a new ocean arrives", async () => {
  const { h, context, mount, bundle, loader, frame, settled } = await webgpu();
  assert.equal(await settled(), "submitted");
  bundle.environment = { ...bundle.environment, ocean };
  for (let i = 0; i < 3; i++) assert.equal(frame(), "pending");
  assert.deepEqual(loader.keys, ["webgpu-ocean"]);
  vm.runInContext(freshFeatureBundleSource("scene3d-webgpu-ocean"), context);
  loader.resolve({});
  await tick();
  assert.equal(loader.wakes, 1);
  assert.equal(await settled(), "submitted");
  assert.equal(mount.getAttribute(attribute), "surface");
  bundle.environment = { ...bundle.environment, ocean: null };
  assert.equal(await settled(), "submitted");
  assert.equal(mount.getAttribute(attribute), "none");
  h.renderer.dispose();
});

test("WebGPU draws on without its ocean when the file cannot be fetched", async () => {
  const { h, mount, bundle, loader, frame, settled } = await webgpu();
  bundle.environment = { ...bundle.environment, ocean };
  assert.equal(frame(), "pending");
  loader.reject(new Error("offline"));
  await tick();
  assert.equal(loader.wakes, 1);
  assert.equal(await settled(), "submitted");
  assert.equal(h.renderer.getFailureReason?.() || "", "");
  assert.equal(mount.getAttribute(attribute), "unavailable");
  assert.deepEqual(loader.keys, ["webgpu-ocean"], "one request, not one per frame");
  h.renderer.dispose();
});

test("WebGL2 draws without a new ocean until its file arrives, and counts it as pending", async () => {
  const { h, context, mount, bundle, loader, frame } = webgl();
  frame();
  bundle.environment = { ...bundle.environment, ocean };
  const pending = h.renderer.shaderPrograms().pending;
  for (let i = 0; i < 3; i++) frame();
  assert.deepEqual(loader.keys, ["webgl-ocean"]);
  assert.equal(mount.getAttribute(attribute), "loading");
  assert.equal(h.renderer.shaderPrograms().pending, pending + 1);
  vm.runInContext(freshFeatureBundleSource("scene3d-webgl-ocean"), context);
  loader.resolve({});
  await tick();
  assert.equal(loader.wakes, 1);
  assert.equal(h.renderer.shaderPrograms().pending, pending);
  frame();
  assert.equal(mount.getAttribute(attribute), "surface");
  assert.deepEqual(h.warnLog, []);
  h.renderer.dispose();
});

test("WebGL2 draws on without its ocean when the file cannot be fetched", async () => {
  const { h, mount, bundle, loader, frame } = webgl();
  bundle.environment = { ...bundle.environment, ocean };
  frame();
  loader.reject(new Error("offline"));
  await tick();
  assert.equal(loader.wakes, 1);
  for (let i = 0; i < 3; i++) frame();
  assert.equal(mount.getAttribute(attribute), "unavailable");
  assert.deepEqual(loader.keys, ["webgl-ocean"], "one request, not one per frame");
  h.renderer.dispose();
});
