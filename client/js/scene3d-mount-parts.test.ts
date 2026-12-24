// The core Scene3D chunk leaves out the parts a scene does not use
// (client/runtime/scene3d/mount-parts.ts). A scene that uses a part has it
// before the first frame.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readBuilt } = require("./built-runtime.ts");
const {
  bootstrapRuntimeSource, bootstrapFeatureEnginesSource, bootstrapFeatureScene3DSource,
  FakeElement, createContext, installManualRAF, runScript, flushAsyncWork,
} = require("./runtime-test-harness.ts");
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;

async function mountScene(extra: object) {
  const mount = new FakeElement("div", null);
  mount.id = "parts";
  const events: string[] = [];
  const fetchRoutes: Record<string, FetchRoute> = { "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource } };
  for (const part of ["controls", "input"]) {
    const file = "bootstrap-feature-scene3d-" + part + ".js";
    const source = readBuilt(file);
    fetchRoutes["/gosx/" + file] = { get text() { events.push(part); return source; } };
  }
  const props = Object.assign({
    width: 320, height: 180, preferWebGL: true, adaptiveQuality: false, camera: { z: 6 },
    scene: {
      objects: [{ id: "ball", kind: "sphere", radius: 1 }],
      lights: [{ id: "sun", kind: "directional", intensity: 1 }],
    },
  }, extra);
  const env = createContext({
    elements: [mount], enableWebGL2: true, disableCanvas2D: true, prefersReducedMotion: true, fetchRoutes,
    manifest: { engines: [{ id: "parts-engine", component: "GoSXScene3D", kind: "surface", mountId: mount.id, props }] },
  });
  env.context.__gosx_scene3d_webgl_api = {
    createScenePBRRendererOrFallback: () => ({ kind: "webgl", render() { events.push("render"); }, renderSurfaces() {}, dispose() {} }),
  };
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  for (let turn = 0; turn < 40 && !events.includes("render"); turn++) {
    await flushAsyncWork();
    raf.flush();
  }
  assert.ok(events.includes("render"), "the scene must draw a frame");
  assert.deepEqual(env.consoleLogs.error, []);
  return { env, mount, events, parts: events.slice(0, events.indexOf("render")), all: events.filter((e) => e !== "render") };
}

test("a still scene downloads no controls and no canvas interactions", async () => {
  const scene = await mountScene({});
  assert.deepEqual(scene.all, []);
});

test("orbit controls arrive before the first frame, without canvas interactions", async () => {
  const scene = await mountScene({ controls: "orbit" });
  assert.deepEqual(scene.parts, ["controls"]);
  assert.deepEqual(scene.all, ["controls"]);
  const canvas = scene.mount.children.find((child) => child.tagName === "CANVAS")!;
  assert.equal(canvas.style.touchAction, "none");
  assert.equal(canvas.style.cursor, "grab");
});

test("drag to rotate has its handlers before the first frame", async () => {
  const scene = await mountScene({ dragToRotate: true });
  assert.deepEqual(scene.parts, ["controls", "input"]);
  const canvas = scene.mount.children.find((child) => child.tagName === "CANVAS")!;
  assert.equal(canvas.style.cursor, "grab");
});

test("a focusable node brings canvas interactions with it", async () => {
  const scene = await mountScene({ scene: {
    objects: [{ id: "button", kind: "box", width: 1, height: 1, depth: 1, pickable: true, focusable: true, interactive: true, label: "Press" }],
  } });
  assert.deepEqual(scene.parts, ["controls", "input"]);
});
