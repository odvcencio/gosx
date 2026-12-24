"use strict";
// handle.setFrameDriver: an external loop (a WebXR session) owns the mount's
// frames and hands them back (client/runtime/scene3d/mount-frame-driver.ts).

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bootstrapSource,
  FakeElement,
  createContext,
  runScript,
  flushAsyncWork,
  installManualRAF,
  flushSceneInitialFrameBoundary,
} = require("./runtime-test-harness.ts");

async function mountScene(extraProps?: Record<string, unknown>) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-frame-driver-root";
  const env = createContext({
    elements: [mount],
    manifest: {
      engines: [{
        id: "gosx-engine-frame-driver",
        component: "GoSXScene3D",
        kind: "surface",
        mountId: mount.id,
        jsExport: "GoSXScene3D",
        props: Object.assign({
          width: 320,
          height: 200,
          autoRotate: false,
          scene: { points: [{ id: "still", count: 2, positions: [0, 0, 0, 1, 0, 0], sizes: [2, 2], color: "#ffffff" }] },
        }, extraProps),
        capabilities: ["canvas", "animation"],
      }],
    },
  });
  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  await flushAsyncWork();
  return { env, mount, raf, handle: mount.__gosxScene3DHandle! };
}

type DriverFrame = (now: number, info?: { views: unknown[] }) => void;

function fakeDriver() {
  const pending = new Map<number, DriverFrame>();
  let next = 1;
  let endListener: (() => void) | null = null;
  const reasons: string[] = [];
  return {
    reasons,
    requestFrame(callback: DriverFrame) { pending.set(next, callback); return next++; },
    cancelFrame(handle: number) { pending.delete(handle); },
    onEnd(listener: () => void) { endListener = listener; return () => { endListener = null; }; },
    released(reason: string) { reasons.push(reason); },
    count: () => pending.size,
    async frame(now: number, info?: { views: unknown[] }) {
      const callbacks = Array.from(pending.values());
      pending.clear();
      for (const callback of callbacks) callback(now, info);
      await flushAsyncWork();
    },
    end() { pending.clear(); if (endListener) endListener(); },
  };
}

const loop = (mount: { getAttribute(name: string): string | null }) => [mount.getAttribute("data-gosx-scene3d-render-loop"), mount.getAttribute("data-gosx-scene3d-render-loop-reason")];

test("a frame driver owns the loop and hands it back", async () => {
  const { mount, raf, handle } = await mountScene();
  assert.equal(typeof handle.setFrameDriver, "function");
  const times: number[] = [];
  handle.setFrameHook((now: number) => { times.push(now); return 0; });
  const driver = fakeDriver();
  const remove = handle.setFrameDriver(driver);
  assert.equal(raf.count(), 0, "the window loop is parked");
  assert.equal(driver.count(), 1);
  assert.deepEqual(loop(mount), ["active", "frame-driver"]);
  await driver.frame(1000, { views: [] });
  await driver.frame(1011);
  assert.deepEqual(times, [1000, 1011], "every driver frame draws");
  assert.equal(driver.count(), 1);
  assert.equal(raf.count(), 0);
  handle.setAnimationClock({ timeSeconds: 2 });
  assert.equal(raf.count(), 0, "a scene change waits for the driver");
  await driver.frame(1022);
  assert.equal(mount.getAttribute("data-gosx-scene3d-animation-clock"), "2.000");
  remove();
  assert.deepEqual(driver.reasons, ["cleared"]);
  assert.equal(driver.count(), 0);
  assert.ok(raf.count() > 0, "the window loop resumes");
  raf.flush(64);
  await flushAsyncWork();
  assert.equal(times.at(-1), 64);
});

test("a static scene parks again after the driver is cleared or ends", async () => {
  const { mount, raf, handle } = await mountScene();
  for (const stop of ["null", "end"]) {
    const driver = fakeDriver();
    handle.setFrameDriver(driver);
    await driver.frame(100);
    if (stop === "null") handle.setFrameDriver(null);
    else driver.end();
    assert.deepEqual(driver.reasons, [stop === "null" ? "cleared" : "ended"]);
    for (let i = 0; i < 3; i++) { raf.flush(116 + i * 16); await flushAsyncWork(); }
    assert.equal(raf.count(), 0);
    assert.equal(loop(mount)[0], "stopped");
  }
});

test("a driver keeps drawing while the page is hidden", async () => {
  const { env, raf, handle } = await mountScene();
  let calls = 0;
  handle.setFrameHook(() => { calls++; return 0; });
  const driver = fakeDriver();
  handle.setFrameDriver(driver);
  env.context.document.visibilityState = "hidden";
  env.context.document.hidden = true;
  env.context.document.dispatchEvent(new env.context.CustomEvent("visibilitychange"));
  await driver.frame(200);
  assert.equal(calls, 1);
  handle.setFrameDriver(null);
  raf.flush(216);
  await flushAsyncWork();
  assert.equal(calls, 1, "a hidden page stops once the driver is gone");
});

test("a failing driver, a replaced driver and disposal release cleanly", async () => {
  const { raf, handle } = await mountScene();
  const first = fakeDriver();
  const second = fakeDriver();
  handle.setFrameDriver(first);
  handle.setFrameDriver(second);
  assert.deepEqual(first.reasons, ["replaced"]);
  assert.equal(first.count(), 0);
  const broken = fakeDriver();
  broken.requestFrame = () => { throw new Error("session is gone"); };
  const original = console.error;
  console.error = () => {};
  try { handle.setFrameDriver(broken); } finally { console.error = original; }
  assert.deepEqual(broken.reasons, ["failed"]);
  assert.throws(() => handle.setFrameDriver({} as import("./runtime-test-harness.ts").SceneFrameDriver), /requestFrame/);
  const last = fakeDriver();
  handle.setFrameDriver(last);
  handle.dispose();
  assert.deepEqual(last.reasons, ["disposed"]);
  assert.equal(last.count(), 0);
  assert.throws(() => handle.setFrameDriver(fakeDriver()), /disposed/);
});
