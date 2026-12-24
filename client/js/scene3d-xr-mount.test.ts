"use strict";
// scene.XR on a mounted WebGL2 scene, with a fake XR device: the enter button,
// the frame loop handover, stereo draws into the session's framebuffer, a
// controller select, and the loop's return. No headset.
const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  bootstrapSource, FakeElement, FakeWebGLContext, createContext, runScript,
  flushAsyncWork, installManualRAF, flushSceneInitialFrameBoundary,
} = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeFramebuffer = import("./runtime-test-harness.ts").FakeFramebuffer;
type FetchReply = import("./runtime-test-harness.ts").FetchReply;
type SessionListener = (event: object) => void;
type SessionFrameCallback = (time: number, frame: object) => void;
interface FakeXRSystem {
  isSessionSupported(mode: string): Promise<boolean>;
  requestSession(mode: string, init: object): Promise<object>;
  addEventListener?(type: string, listener: () => void): void;
}
interface SceneInteraction { detail: { type: string; hovered?: boolean } }

const chunk = (name: string): string => fs.readFileSync(path.join(process.env.GOSX_BUILT_RUNTIME_ROOT!, "static", "gosx", name), "utf8");
const xrChunk = chunk("bootstrap-feature-scene3d-xr.js");
const sessionChunk = chunk("bootstrap-feature-scene3d-xr-session.js");
const sessionURL = "/gosx/bootstrap-feature-scene3d-xr-session.js";

const identityAt = (x: number, y: number, z: number): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

function fakeDevice() {
  const listeners = new Map<string, Set<SessionListener>>();
  const pending = new Map<number, SessionFrameCallback>();
  let next = 1;
  const framebuffer = { id: "xr-framebuffer" };
  const views = [-0.03, 0.03].map((x, i) => ({
    eye: i ? "right" : "left",
    projectionMatrix: [1.4, 0, 0, 0, 0, 1.4, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.1, 0],
    transform: { inverse: { matrix: identityAt(-x, 0, 0) } },
  }));
  // The controller sits at the head and points down -Z.
  let aim = identityAt(0, 0, 0);
  const frame = { getViewerPose: () => ({ views }), getPose: () => ({ transform: { matrix: aim } }) };
  const session = {
    inputSources: [] as object[],
    visibilityState: "visible",
    ended: 0,
    addEventListener(type: string, fn: SessionListener) { (listeners.get(type) || listeners.set(type, new Set()).get(type)!).add(fn); },
    removeEventListener(type: string, fn: SessionListener) { listeners.get(type)?.delete(fn); },
    emit(type: string, event: object = {}) { for (const fn of Array.from(listeners.get(type) || [])) fn(event); },
    updateRenderState() {},
    requestReferenceSpace: async (type: string) => ({ type }),
    requestAnimationFrame(fn: SessionFrameCallback) { pending.set(next, fn); return next++; },
    cancelAnimationFrame(id: number) { pending.delete(id); },
    async end() { this.ended++; pending.clear(); this.emit("end"); },
  };
  const requests: { mode: string; init: object }[] = [];
  const xr: FakeXRSystem = {
    isSessionSupported: async (mode) => mode === "immersive-vr",
    requestSession: async (mode, init) => { requests.push({ mode, init }); return session; },
  };
  return {
    xr, session, requests, framebuffer, views, frame,
    aimAt(x: number, y: number, z: number) {
      const length = Math.hypot(x, y, z);
      aim = identityAt(0, 0, 0);
      aim[8] = -x / length; aim[9] = -y / length; aim[10] = -z / length;
    },
    count: () => pending.size,
    async step(time: number) {
      const callbacks = Array.from(pending.values());
      pending.clear();
      for (const callback of callbacks) callback(time, frame);
      await flushAsyncWork();
    },
  };
}

async function mountXR(device: ReturnType<typeof fakeDevice>, extraProps: Record<string, unknown> = {}, route: FetchReply = { text: sessionChunk }) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-xr-root";
  const log = { viewports: [] as string[], framebuffers: [] as object[] };
  const tag = new FakeElement("script", null);
  tag.setAttribute("data-gosx-script", "bootstrap");
  tag.setAttribute("data-gosx-scene3d-xr-session-url", sessionURL);
  const env = createContext({
    elements: [mount, tag],
    fetchRoutes: { [sessionURL]: route },
    createWebGL2Context: () => {
      const gl = new FakeWebGLContext({});
      gl.checkFramebufferStatus = () => (gl.FRAMEBUFFER_COMPLETE = 0x8cd5);
      gl.scissor = gl.scissor || (() => {});
      let bound: FakeFramebuffer | null = null;
      const bind = gl.bindFramebuffer.bind(gl), viewport = gl.viewport.bind(gl);
      gl.bindFramebuffer = (target: number, fb: FakeFramebuffer | null) => { bound = fb; return bind(target, fb); };
      gl.viewport = (x: number, y: number, w: number, h: number) => { if (bound === device.framebuffer) log.viewports.push([x, y, w, h].join(",")); return viewport(x, y, w, h); };
      return gl;
    },
    manifest: { engines: [{
      id: "gosx-engine-xr", component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D",
      capabilities: ["canvas", "animation"],
      props: {
        width: 320, height: 200, autoRotate: false, forceWebGL: true,
        xr: { mode: "immersive-vr", referenceSpace: "local-floor" },
        pickSignalNamespace: "$scene.pick",
        camera: { x: 0, y: 0, z: 4, fov: 60 },
        scene: { objects: [{ id: "target", kind: "box", width: 1, height: 1, depth: 1, pickable: true, color: "#ff8844" }] },
        ...extraProps,
      },
    }] },
  });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  env.context.navigator.xr = device.xr;
  env.context.XRWebGLLayer = class {
    framebuffer = device.framebuffer;
    getViewport(view: { eye: string }) { return { x: view.eye === "left" ? 0 : 500, y: 0, width: 500, height: 500 }; }
  };
  const cameras: object[] = [];
  env.document.addEventListener("gosx:engine:scene-camera", (event: { detail: object }) => cameras.push(event.detail));
  const contextOptions: (WebGLContextAttributes & { xrCompatible?: boolean })[] = [];
  const getContext = FakeElement.prototype.getContext;
  FakeElement.prototype.getContext = function (this: InstanceType<typeof FakeElement>, kind: string, options?: WebGLContextAttributes | null) {
    if (kind === "webgl2" && options) contextOptions.push(options);
    return getContext.call(this, kind, options);
  } as typeof getContext;
  const events: SceneInteraction[] = [];
  env.document.addEventListener("gosx:engine:scene-interaction", (event: { detail: SceneInteraction }) => events.push(event.detail));
  const raf = installManualRAF(env.context);
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(xrChunk, env.context, "bootstrap-feature-scene3d-xr.js");
  await flushAsyncWork();
  await flushAsyncWork();
  await flushSceneInitialFrameBoundary(raf);
  raf.flush(48);
  for (let i = 0; i < 6; i++) await flushAsyncWork();
  FakeElement.prototype.getContext = getContext;
  await settle();
  const find = () => mount.children.find((child) => child.getAttribute?.("data-gosx-scene3d-xr-enter") != null);
  const requested = () => env.fetchCalls.filter((call) => String(call.url).includes("xr-session")).length;
  return { env, mount, raf, log, events, cameras, contextOptions, button: find(), find, requested, handle: mount.__gosxScene3DHandle! };
}

// Script loads land on a timer.
async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushAsyncWork();
  }
}

async function enter(button: FakeElement | undefined) {
  button!.dispatchEvent({ type: "click" });
  for (let i = 0; i < 6; i++) await flushAsyncWork();
}

test("the enter button shows only when the device supports the session", async () => {
  const device = fakeDevice();
  device.xr.isSessionSupported = async () => false;
  const { button } = await mountXR(device);
  assert.equal(button, undefined);
});

test("a session owns the loop, draws both eyes and hands the loop back", async () => {
  const device = fakeDevice();
  const { mount, raf, log, button, handle } = await mountXR(device);
  assert.ok(button, "the enter button is in the mount");
  assert.equal(button.getAttribute("type"), "button");
  assert.equal(button.textContent, "Enter VR");
  assert.equal(device.requests.length, 0, "no session before the click");
  const times: number[] = [];
  handle.setFrameHook((now: number) => { times.push(now); return 0; });
  await enter(button);
  assert.equal(device.requests[0].mode, "immersive-vr");
  assert.equal(mount.getAttribute("data-gosx-scene3d-xr"), "presenting");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop-reason"), "frame-driver");
  assert.equal(raf.count(), 0, "the window loop is parked");
  log.viewports.length = 0;
  await device.step(1000);
  await device.step(1011);
  assert.deepEqual(times, [1000, 1011], "one scene frame per XR frame");
  assert.ok(log.viewports.includes("0,0,500,500"), "left eye: " + log.viewports);
  assert.ok(log.viewports.includes("500,0,500,500"), "right eye: " + log.viewports);
  assert.equal(button.textContent, "Exit XR");
  button.dispatchEvent({ type: "click" });
  for (let i = 0; i < 4; i++) await flushAsyncWork();
  assert.equal(device.session.ended, 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-xr"), "ready");
  assert.equal(button.textContent, "Enter VR");
  assert.ok(raf.count() > 0, "the window loop returns");
  raf.flush(2000);
  await flushAsyncWork();
  assert.equal(times.at(-1), 2000);
});

// An animated scene keeps its own loop running, so a doubled or a dropped loop
// shows as two or no scene frames for one browser frame.
test("frames are neither doubled nor lost across a session", async () => {
  const device = fakeDevice();
  const { raf, button, handle } = await mountXR(device, { autoRotate: true });
  const times: number[] = [];
  handle.setFrameHook((now: number) => { times.push(now); return 0; });
  const page = async (start: number) => {
    const before = times.length;
    for (let i = 0; i < 5; i++) {
      assert.equal(raf.count(), 1, "one browser frame is pending");
      raf.flush(start + i * 40);
      await flushAsyncWork();
      assert.equal(times.length, before + i + 1, "one scene frame per browser frame");
    }
  };
  await page(100);
  for (const [start, stop] of [[1000, "button"], [3000, "device"]] as const) {
    await enter(button);
    assert.equal(raf.count(), 0, "the page's loop stops for the session");
    const before = times.length;
    for (let i = 0; i < 4; i++) {
      assert.equal(device.count(), 1, "one XR frame is pending");
      await device.step(start + i * 11);
    }
    assert.deepEqual(times.slice(before), [0, 1, 2, 3].map((i) => start + i * 11), "one scene frame per XR frame");
    if (stop === "button") button!.dispatchEvent({ type: "click" });
    else await device.session.end(); // the headset's own exit
    for (let i = 0; i < 4; i++) await flushAsyncWork();
    assert.equal(device.count(), 0, "no XR frame is left behind");
    await page(start + 500);
  }
});

test("a controller select runs the scene's pick handlers", async () => {
  const device = fakeDevice();
  const { events, button } = await mountXR(device);
  await enter(button);
  await device.step(1000);
  const source = { targetRaySpace: {}, targetRayMode: "tracked-pointer" };
  const select = async () => {
    device.session.emit("selectstart", { inputSource: source, frame: device.frame });
    device.session.emit("select", { inputSource: source, frame: device.frame });
    device.session.emit("selectend", { inputSource: source, frame: device.frame });
    await flushAsyncWork();
  };
  const selected = () => events.filter((e) => e.detail.type === "select").length;
  device.aimAt(1, 0, 0);
  await select();
  assert.equal(selected(), 0, "a ray that misses selects nothing");
  device.aimAt(0, 0, -1);
  await select();
  assert.ok(selected() > 0, "events: " + JSON.stringify(events));
  assert.match(JSON.stringify(events), /target/);
});

test("disposing the mount ends the session and removes the button", async () => {
  const device = fakeDevice();
  const { mount, button, handle } = await mountXR(device);
  await enter(button);
  handle.dispose();
  for (let i = 0; i < 4; i++) await flushAsyncWork();
  assert.equal(device.session.ended, 1);
  assert.equal(device.count(), 0);
  assert.ok(!mount.children.includes(button!));
});

test("the headset pose is not published as the page's camera", async () => {
  const device = fakeDevice();
  const { cameras, button } = await mountXR(device);
  await enter(button);
  cameras.length = 0;
  for (let i = 0; i < 4; i++) await device.step(1000 + i * 11);
  assert.deepEqual(cameras, []);
});

test("hover ends when the controller goes away and when the session ends", async () => {
  const device = fakeDevice();
  const { events, button } = await mountXR(device);
  const source = { targetRaySpace: {}, targetRayMode: "tracked-pointer" };
  const hovered = () => events.filter((e) => "hovered" in e.detail).at(-1)?.detail.hovered;
  const run = async (from: number) => { for (let i = 0; i < 13; i++) await device.step(from + i * 11); };
  for (const way of ["removed", "ended"]) {
    await enter(button);
    device.session.inputSources = [source];
    device.aimAt(0, 0, -1);
    await run(1000);
    assert.equal(hovered(), true, way + ": " + JSON.stringify(events.at(-1)));
    if (way === "removed") {
      device.session.inputSources = [];
      await run(2000);
    } else await device.session.end();
    for (let i = 0; i < 4; i++) await flushAsyncWork();
    assert.equal(hovered(), false, way + ": " + JSON.stringify(events.at(-1)));
    if (way === "removed") await device.session.end();
  }
});

test("the WebGL2 context is made for XR, and a renderer swapped while entering ends the session", async () => {
  const device = fakeDevice();
  const { mount, button, contextOptions } = await mountXR(device);
  assert.ok(contextOptions.some((options) => options.xrCompatible === true), JSON.stringify(contextOptions));
  // The headset sits on another GPU: the page's context is lost while the session starts.
  const canvas = mount.querySelector("canvas");
  canvas.getContext("webgl2")!.makeXRCompatible = async () => canvas.dispatchEvent({ type: "webglcontextlost", preventDefault() {} });
  await enter(button);
  assert.equal(mount.getAttribute("data-gosx-scene3d-xr"), "ready");
  assert.equal(device.session.ended, 1);
  assert.equal(device.count(), 0);
  assert.match(mount.getAttribute("data-gosx-scene3d-xr-error") || "", /renderer changed/);
});

test("a WebGPU mount without the XR binding moves to WebGL2, or shows no button", async () => {
  const { attachSceneXR } = await import("../runtime/scene3d/xr-attach.ts");
  for (const [canMove, binding] of [[true, false], [false, false], [false, true]] as const) {
    const children: object[] = [], attributes: Record<string, string> = { "data-gosx-scene3d-renderer": "webgpu" };
    let moves = 0;
    const mount = {
      ownerDocument: { createElement: () => new FakeElement("button", null) },
      appendChild: (child: object) => children.push(child),
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
      removeAttribute: (name: string) => { delete attributes[name]; },
      __gosxScene3DHandle: { useWebGL: async () => { moves++; return canMove; } },
    };
    attachSceneXR(mount, { xr: {} }, { xr: fakeDevice().xr, load: async () => ({}), session: binding ? { gpuBindingFactory: () => ({}) } : {} });
    for (let i = 0; i < 4; i++) await flushAsyncWork();
    assert.equal(moves, binding ? 0 : 1);
    assert.equal(children.length, canMove || binding ? 1 : 0, `canMove ${canMove}, binding ${binding}`);
  }
});

test("a device without XR support never requests the session chunk", async () => {
  for (const unsupported of [async () => false, async () => { throw new Error("blocked"); }]) {
    const device = fakeDevice();
    device.xr.isSessionSupported = unsupported;
    const { button, requested } = await mountXR(device);
    assert.equal(button, undefined);
    assert.equal(requested(), 0);
  }
});

test("the session chunk is in before the button, and the click requests the session at once", async () => {
  const device = fakeDevice();
  const route = { text: sessionChunk, delayMs: 400 };
  const { find, requested } = await mountXR(device, {}, route);
  assert.equal(requested(), 1, "a supported device loads the chunk");
  assert.equal(find(), undefined, "no button while it loads");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await flushAsyncWork();
  const button = find();
  assert.ok(button);
  assert.equal(device.requests.length, 0);
  button.dispatchEvent({ type: "click" });
  assert.equal(device.requests.length, 1, "requested in the click's own task");
  await flushAsyncWork();
  assert.equal(requested(), 1);
});

test("a session chunk that fails to load leaves no button, and devicechange tries again", async () => {
  const device = fakeDevice();
  let changed = () => {};
  device.xr.addEventListener = (_type, fn) => { changed = fn; };
  const route: FetchReply = { text: sessionChunk, status: 404 };
  const { env, mount, find, requested } = await mountXR(device, {}, route);
  const reports = () => env.consoleLogs.error.filter((line: string) => line.includes("xr-session")).length;
  assert.equal(reports(), 1);
  assert.equal(find(), undefined);
  assert.match(mount.getAttribute("data-gosx-scene3d-xr-error") || "", /xr-session/);
  changed();
  await settle();
  assert.equal(requested(), 2);
  assert.equal(reports(), 1, "one report");
  route.status = 200;
  changed();
  await settle();
  assert.ok(find(), "the button appears");
  assert.equal(mount.getAttribute("data-gosx-scene3d-xr-error"), null);
});

test("enter and startSession before the session chunk load it, then run", async () => {
  const device = fakeDevice();
  device.xr.isSessionSupported = async () => false; // nothing preloads it
  const { env, mount, requested } = await mountXR(device);
  const api: {
    enter(mount: FakeElement, config: { mode: string }, env: { xr: FakeXRSystem }): Promise<{ end(): Promise<void> }>;
    startSession(env: { xr: FakeXRSystem }): Promise<unknown>;
  } = env.context.__gosx_scene3d_xr_api;
  assert.equal(requested(), 0);
  const entered = await api.enter(mount, { mode: "immersive-vr" }, { xr: device.xr });
  assert.equal(requested(), 1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-xr"), "presenting");
  await entered.end();
  await assert.rejects(() => api.startSession({ xr: device.xr }), /requires device/);
});
