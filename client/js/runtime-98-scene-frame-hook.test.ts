"use strict";
// The Scene3D frame hook: one engine callback inside the mount's animation
// frame (docs/engine-frame-loop.md). A Go game registers it through
// game/host.SceneFrameSource so the renderer's requestAnimationFrame is the
// page's only frame loop. These tests pin the contract the Go side relies on:
//
//   1. A registered hook keeps a static scene drawing every frame and runs
//      once per frame, before the draw, with the frame time and the delta
//      since the previous hook frame.
//   2. The hook's return value is the frame's interpolation alpha, kept on
//      the mount's telemetry.
//   3. Work the hook schedules (a command, a stream write) draws in the same
//      frame and does not add a second frame request.
//   4. Removing the hook lets a static scene stop; replacing it or disposing
//      the mount tells the old hook it was let go.
//   5. The pause after a slow software frame holds back drawing, not the hook.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bootstrapSource,
  FakeElement,
  FakeWebGLContext,
  createContext,
  runScript,
  flushAsyncWork,
  installManualRAF,
  flushSceneInitialFrameBoundary,
} = require("./runtime-test-harness.ts");

function staticManifest(props: object = {}) {
  return {
    engines: [
      {
        id: "gosx-engine-frame-hook",
        component: "GoSXScene3D",
        kind: "surface",
        mountId: "scene-frame-hook-root",
        jsExport: "GoSXScene3D",
        props: {
          width: 320,
          height: 200,
          autoRotate: false,
          scene: { points: [{ id: "still", count: 2, positions: [0, 0, 0, 1, 0, 0], sizes: [2, 2], color: "#ffffff" }] },
          ...props,
        },
        capabilities: ["canvas", "animation"],
      },
    ],
  };
}

async function mountStaticScene(options: object = {}, props: object = {}) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-frame-hook-root";
  const env = createContext({ elements: [mount], manifest: staticManifest(props), ...options });
  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  return { mount, raf, handle: mount.__gosxScene3DHandle };
}

test("a frame hook drives a static scene once per frame, before the draw", async () => {
  const { mount, raf, handle } = await mountStaticScene();
  assert.ok(handle && typeof handle.setFrameHook === "function", "the mount handle exposes setFrameHook");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "stopped", "a static scene parks its loop");

  const calls = [];
  const remove = handle.setFrameHook(function(now, delta, detached) {
    calls.push({ now, delta, detached: detached === true });
    // Camera and clock writes from the hook must draw in this frame.
    if (calls.length <= 3) {
      handle.setCamera({ ...handle.getCamera(), x: calls.length });
      handle.setAnimationClock({ timeSeconds: calls.length });
    }
    return 0.25;
  });
  assert.equal(typeof remove, "function");
  for (const time of [100, 116, 133]) {
    raf.flush(time);
    await flushAsyncWork();
    assert.equal(raf.count(), 1, "exactly one frame request after a hook frame at " + time);
  }
  assert.deepEqual(calls.map(c => c.now), [100, 116, 133]);
  assert.deepEqual(calls.map(c => c.delta), [0, 16, 17]);
  assert.ok(calls.every(c => !c.detached));
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "active");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop-reason"), "frame-hook");
  assert.equal(handle.getTelemetry().frameHook.alpha, 0.25);
  assert.equal(handle.getCamera().x, 3, "the hook's camera writes draw in the hook's frame");
  assert.equal(mount.getAttribute("data-gosx-scene3d-animation-clock"), "3.000", "the hook's clock command drew in the hook's frame");

  // An external camera invalidation after hook writes still reaches the next
  // continuous frame, without queuing an additional frame request.
  const bundleBeforeExternalCamera = handle.getTelemetry().bundle;
  handle.setCamera({ ...handle.getCamera(), x: 9 });
  assert.equal(raf.count(), 1);
  raf.flush(140);
  await flushAsyncWork();
  assert.equal(handle.getCamera().x, 9, "a subsequent external camera update is not swallowed");
  assert.equal(handle.getTelemetry().bundle.builds, bundleBeforeExternalCamera.builds + 1, "the external camera invalidation is rebuilt and drawn on the next frame");
  assert.equal(raf.count(), 1, "the active hook keeps exactly one continuous frame request");

  assert.deepEqual(calls.map(c => c.now), [100, 116, 133, 140], "the hook runs on the next eligible frame");

  remove();
  raf.flush(166);
  await flushAsyncWork();
  assert.equal(calls.length, 4, "a removed hook does not run");
  assert.equal(handle.getTelemetry().frameHook, null);
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "stopped", "without a hook the static scene stops again");
  assert.equal(raf.count(), 0);
});

test("a slow software frame pauses drawing, not the engine's frame hook", async () => {
  let clock = 0;
  const { raf, handle } = await mountStaticScene({
    performanceNow: () => clock,
    createWebGL2Context: () => new FakeWebGLContext({
      vendor: "Google Inc.",
      renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
    }),
  }, {
    requireWebGL: true,
    scene: { objects: [{ id: "still", kind: "box", width: 1, height: 1, depth: 1, color: "#8de1ff" }] },
  });
  const deltas: number[] = [];
  handle.setFrameHook(function(_now: number, delta: number) {
    deltas.push(delta);
    return 0;
  });
  const drawn = () => handle.getFrameStats().completeFrames;
  const frame = async (ms: number) => {
    clock = ms;
    raf.flush(ms);
    await flushAsyncWork();
  };
  await frame(100);
  await frame(116);
  const before = drawn();
  // The 1000 ms gap starts a 200 ms pause.
  for (const ms of [1116, 1132, 1148]) await frame(ms);
  assert.equal(drawn(), before, "nothing is drawn during the pause");
  assert.deepEqual(deltas, [0, 16, 1000, 16, 16], "the hook runs in every frame of the pause");
  await frame(1332);
  assert.equal(drawn(), before + 1, "drawing goes on after the pause");
  assert.equal(raf.count(), 1, "the page keeps one frame request");
});

test("a replaced hook and a disposed mount release the hook", async () => {
  const { raf, handle } = await mountStaticScene();
  const released = [];
  handle.setFrameHook(function(now, delta, detached) { if (detached) released.push("first"); return 0; });
  handle.setFrameHook(function(now, delta, detached) { if (detached) released.push("second"); return 1; });
  assert.deepEqual(released, ["first"], "replacing a hook lets the old one go");
  raf.flush(16);
  await flushAsyncWork();
  assert.equal(handle.getTelemetry().frameHook.alpha, 1);
  assert.throws(() => handle.setFrameHook(42), /function/);
  handle.dispose();
  assert.deepEqual(released, ["first", "second"], "disposing the mount lets the hook go");
  assert.throws(() => handle.setFrameHook(function() {}), /disposed/);
});

test("a hook that throws does not stop the frame loop", async () => {
  const { raf, handle, mount } = await mountStaticScene();
  let calls = 0;
  const original = console.error;
  console.error = function() {};
  try {
    handle.setFrameHook(function() { calls++; throw new Error("boom"); });
    raf.flush(16);
    await flushAsyncWork();
    raf.flush(32);
    await flushAsyncWork();
  } finally {
    console.error = original;
  }
  assert.equal(calls, 2);
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "active");
  assert.equal(handle.getTelemetry().frameHook.alpha, 0);
});

test("hook frames that change nothing draw the retained bundle", async () => {
  const { raf, handle } = await mountStaticScene();
  let write = false;
  handle.setFrameHook(function() {
    if (write) handle.setAnimationClock({ timeSeconds: 1 });
    return 0;
  });
  raf.flush(16);
  await flushAsyncWork();
  const start = Object.assign({}, handle.getTelemetry().bundle);
  for (const time of [32, 48, 64, 80]) {
    raf.flush(time);
    await flushAsyncWork();
  }
  const idle = handle.getTelemetry().bundle;
  assert.equal(idle.builds, start.builds, "an idle hook frame must not rebuild the bundle");
  assert.equal(idle.reuses, start.reuses + 4);
  write = true;
  raf.flush(96);
  await flushAsyncWork();
  assert.equal(handle.getTelemetry().bundle.builds, idle.builds + 1, "a hook that changes the scene rebuilds the bundle");
});

function bakedScene(api, x) {
  const state = api.createSceneState({
    scene: {
      materials: [{ id: "m", color: "#8de1ff", roughness: 0.4, metalness: 0.1 }],
      objects: [
        { id: "box", kind: "box", width: 1, height: 1, depth: 1, x: x, y: 0, z: 0, material: "m", wireframe: false },
        { id: "edge", kind: "box", width: 1, height: 1, depth: 1, x: -2, y: 0, z: 0, material: "m", wireframe: true },
      ],
    },
  }, { tier: "full" });
  return api.sceneStateObjectsWithMaterials(state);
}

function buildBaked(api, objects, retention) {
  return api.createSceneRenderBundle(
    64, 64, "#000000",
    { x: 0, y: 0, z: 6, fov: 60, near: 0.05, far: 128 },
    objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, undefined, undefined, retention,
  );
}

test("the bundle build reuses a typed array only when its values are unchanged", async () => {
  const env = createContext({ elements: [] });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const keys = ["worldPositions", "worldColors", "worldMeshPositions", "worldMeshNormals"];
  const retention = {};
  const first = buildBaked(api, bakedScene(api, 0), retention);
  for (const key of keys) assert.ok(first[key].length > 0, key + " must hold data for this test");
  const same = buildBaked(api, bakedScene(api, 0), retention);
  for (const key of keys) assert.equal(same[key], first[key], key + ": unchanged values keep the array");
  const moved = buildBaked(api, bakedScene(api, 1), retention);
  assert.notEqual(moved.worldMeshPositions, first.worldMeshPositions, "changed values get a new array");
  assert.notDeepEqual(Array.from(moved.worldMeshPositions), Array.from(first.worldMeshPositions));
  assert.deepEqual(Array.from(first.worldMeshPositions), Array.from(same.worldMeshPositions), "a handed-out array is never rewritten");
  const back = buildBaked(api, bakedScene(api, 0), retention);
  assert.notEqual(back.worldMeshPositions, first.worldMeshPositions, "an older array is not handed out again");
  assert.deepEqual(Array.from(back.worldMeshPositions), Array.from(first.worldMeshPositions));
  // Without retention every build gets new arrays, as before.
  const a = buildBaked(api, bakedScene(api, 0));
  const b = buildBaked(api, bakedScene(api, 0));
  assert.notEqual(a.worldMeshPositions, b.worldMeshPositions);
});

test("camera pans reuse mounted static meshes and never swallow a coalesced update", async () => {
  const { mountScene } = require("./runtime-camera-test-helpers.ts");
  let raf: any;
  const mesh = {
    id: "fixed", kind: "mesh", static: true, wireframe: false, unlit: true, pickable: false,
    vertices: {
      count: 3, immutable: true, revision: 0,
      positions: [-1,-1,0, 1,-1,0, 0,1,0], normals: [0,0,1, 0,0,1, 0,0,1],
      uvs: [0,0, 1,0, .5,1], tangents: [1,0,0,1, 1,0,0,1, 1,0,0,1],
    },
  };
  const { mounted, env } = await mountScene({ scene: { objects: [mesh] } },
    { enableWebGL: false, enableWebGL2: true },
    (runtime: any) => {
      // Let the mount recognize the recording context as WebGL2.
      runtime.context.WebGL2RenderingContext = runtime.context.document.createWebGL2Context().constructor;
      raf = installManualRAF(runtime.context);
    });
  const handle = mounted.handle;
  try {
    await flushSceneInitialFrameBoundary(raf);
    raf.flush(48);
    await flushAsyncWork();
    const start = handle.getTelemetry().bundle;
    const pan = (x: number) => handle.setCamera({ ...handle.getCamera(), x });
    pan(1);
    pan(2);
    raf.flush(80);
    await flushAsyncWork();
    assert.equal(handle.getCamera().x, 2);
    const moved = handle.getTelemetry().bundle;
    assert.equal(moved.builds, start.builds);
    assert.equal(moved.reuses, start.reuses + 1);
    handle.setAnimationClock({ timeSeconds: 1 });
    pan(3);
    raf.flush(112);
    await flushAsyncWork();
    assert.equal(handle.getTelemetry().bundle.builds, start.builds + 1);
    pan(4);
    handle.setAnimationClock({ timeSeconds: 2 });
    raf.flush(144);
    await flushAsyncWork();
    assert.equal(handle.getTelemetry().bundle.builds, start.builds + 2);
    assert.equal(env.consoleLogs.error.length, 0);
  } finally {
    handle.dispose();
  }
});
