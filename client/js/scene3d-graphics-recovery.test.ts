"use strict";
// Graphics resets: the mount rebuilds its renderer after a WebGL context loss
// or a WebGPU device loss, and reports each transition on the mount so a game
// can pause and resume (scene.Surface.OnGraphicsReset).
const test = require("node:test");
const assert = require("node:assert/strict");
const H = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");
const { mountScene } = require("./runtime-camera-test-helpers.ts");
type FakeEvent = import("./runtime-test-harness.ts").FakeEvent;
type SceneCamera = import("./runtime-camera-test-helpers.ts").SceneCamera;

function recoveryAPI() {
  return H.createAdaptiveQualityHarness().api;
}

function recordingMount() {
  const events: FakeEvent[] = [];
  return { events, dispatchEvent(event: FakeEvent) { events.push({ type: event.type, ...event.detail }); return true; } };
}

test("a WebGPU device loss may return to WebGPU twice per five minutes", () => {
  const api = recoveryAPI();
  const recovery = api.createSceneGraphicsRecovery();
  assert.equal(api.sceneWebGPULossReturnAllowed(recovery, 1000), true);
  assert.equal(api.sceneWebGPULossReturnAllowed(recovery, 2000), true);
  assert.equal(api.sceneWebGPULossReturnAllowed(recovery, 3000), false, "a third loss in the window stays on WebGL");
  assert.equal(api.sceneWebGPULossReturnAllowed(recovery, 1000 + 300000), true, "the window slides");
  assert.equal(api.sceneWebGPULossReturnAllowed(api.createSceneGraphicsRecovery(), 0, "destroyed"), false, "a page's own device.destroy() stays on WebGL");
  assert.equal(api.sceneWebGPULossReturnAllowed(api.createSceneGraphicsRecovery(), 0, "unknown"), true);
});

test("reset events pair each loss with the renderer that draws next", () => {
  const api = recoveryAPI();
  const recovery = api.createSceneGraphicsRecovery();
  const mount = recordingMount();
  api.sceneGraphicsResetSwap(mount, recovery, "webgpu", "webgpu-probe-recovered");
  assert.equal(mount.events.length, 0, "a first WebGPU arrival without a loss is not a reset");
  api.sceneDispatchGraphicsReset(mount, recovery, "lost", "webgpu", "webgpu-device-lost");
  api.sceneGraphicsResetSwap(mount, recovery, "canvas", "webgpu-device-lost");
  assert.equal(mount.events.length, 1, "a Canvas2D stand-in is not a restore");
  api.sceneGraphicsResetSwap(mount, recovery, "webgl", "webgpu-device-lost");
  api.sceneGraphicsResetSwap(mount, recovery, "webgl", "renderer-swap");
  api.sceneGraphicsResetSwap(mount, recovery, "webgpu", "webgpu-probe-recovered");
  assert.deepEqual(mount.events.map((e) => [e.type, e.phase, e.backend, e.reason, e.count]), [
    ["gosx:scene3d:graphics-reset", "lost", "webgpu", "webgpu-device-lost", 1],
    ["gosx:scene3d:graphics-reset", "restored", "webgl", "webgpu-device-lost", 1],
    ["gosx:scene3d:graphics-reset", "restored", "webgpu", "webgpu-probe-recovered", 1],
  ]);
});

test("a renderer swap resets adaptive sampling so recovery is not judged as load", () => {
  const h = H.createAdaptiveQualityHarness({ qualityTier: "full" });
  for (let i = 0; i < 30; i++) h.sample(40, 1000 / 60);
  assert.ok(h.state.badFrames > 0);
  h.api.sceneAdaptiveResumeSampling(h.state);
  assert.equal(h.state.badFrames, 0);
  assert.equal(h.state.sampleWindow.length, 0);
  assert.equal(h.state.resumePending, true);
});

test("a mounted scene reports WebGL context loss and restore on the mount", async () => {
  const mount = new H.FakeElement("div", null);
  mount.id = "scene-graphics-reset";
  const env = H.createContext({
    elements: [mount], enableWebGL: true,
    manifest: { engines: [{ id: "graphics-reset-engine", component: "GoSXScene3D", kind: "surface", mountId: mount.id,
      props: { width: 320, height: 200, autoRotate: false,
        scene: { objects: [{ kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] } } }] },
  });
  const resets: Record<string, unknown>[] = [];
  mount.addEventListener("gosx:scene3d:graphics-reset", (event) => resets.push(event.detail!));
  H.runScript(H.bootstrapSource, env.context, "bootstrap.js");
  await H.flushAsyncWork();
  const canvas = mount.children[0];
  canvas.dispatchEvent({ type: "webglcontextlost", preventDefault() {} });
  await H.flushAsyncWork();
  canvas.dispatchEvent({ type: "webglcontextrestored" });
  await H.flushAsyncWork();
  assert.deepEqual(resets.map((r) => [r.phase, r.backend, r.count]), [["lost", "webgl", 1], ["restored", "webgl", 1]]);
});

// A lens whose signal is already on announces itself while the controls of a new
// canvas start. A listener that uses the handle then gets the camera as the page set
// it: not turned by the controls that went with the old canvas, and without their
// lens, which would magnify a camera that the listener sets twice.
test("the handle leaves out the old controls while new ones start on a new canvas", async () => {
  const { env, mount, mounted, canvas } = await mountScene(
    { controls: "orbit", optics: { magnification: 3, inputSignal: "$lens" } }, { disableCanvas2D: false },
    (page) => H.runScript(readBuilt("bootstrap-feature-scene3d-zoom.js"), page.context, "bootstrap-feature-scene3d-zoom.js"));
  mount.setAttribute("data-gosx-engine", "GoSXScene3D"); // the lens looks for the mount by this
  const { handle } = mounted;
  handle.setCamera({ x: 0, y: 1, z: 6, rotationX: -0.1 }); // from here on the controls hold the camera and turn it to their target
  const page = handle.getCamera();
  env.context.__gosx_notify_shared_signal("$lens", "true");
  await H.flushAsyncWork();
  const before = handle.getCamera();
  assert.ok(before.fov < page.fov / 2, "the lens magnifies: " + before.fov);
  const seen: SceneCamera[] = [], set: SceneCamera[] = [];
  env.document.addEventListener("gosx:engine:scene-camera", (event: { detail: { detail: { camera: SceneCamera } } }) => set.push(event.detail.detail.camera));
  mount.addEventListener("gosx:scene3d:optical-zoom-state", () => {
    seen.push(handle.getCamera());
    handle.setCamera({ x: 3, y: 4, z: 5 });
  });
  // A browser gives a WebGL canvas no 2D context, so the stand-in needs a new canvas.
  const getContext = canvas.getContext;
  canvas.getContext = function(this: typeof canvas, kind: string) { return kind === "2d" ? null : getContext.call(this, kind); } as typeof getContext;
  canvas.dispatchEvent({ type: "webglcontextlost", preventDefault() {} });
  assert.notEqual(mount.children[0], canvas, "the canvas was replaced");
  assert.notEqual(page.rotationX, -0.1);
  assert.deepEqual(seen.map((c) => [c.x, c.y, c.z, c.rotationX, c.fov]), [[0, 1, 6, -0.1, page.fov]]);
  assert.ok(set.length > 0, "the listener set a camera");
  assert.deepEqual([set[0].x, set[0].y, set[0].z, set[0].fov], [3, 4, 5, page.fov]);
  await H.flushAsyncWork();
  assert.equal(handle.getCamera().fov, before.fov, "the new lens magnifies once");
});
