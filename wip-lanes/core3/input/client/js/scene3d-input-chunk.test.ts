"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const { builtPath } = require("./built-runtime.ts");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

const source = transpileScene3DSource("../runtime/scene3d/mount-parts.ts");

async function partsLoaded(props: any, sceneState?: any): Promise<string[]> {
  const loaded: string[] = [];
  const context = vm.createContext({
    window: {},
    sceneSplitParts: true,
    ensureSceneGatedFeatureLoaded: (kind: string) => { loaded.push(kind); return Promise.resolve(); },
    normalizeSceneControlsMode: (value: any) => value || "",
    sceneWalkEnabled: () => false,
    sceneVesselEnabled: () => false,
    sceneFocusEnabled: (state: any) => Boolean(state.focusable),
    sceneBool: (value: any, fallback: boolean) => value === undefined ? fallback : Boolean(value),
  });
  vm.runInContext(source, context);
  await context.sceneLoadMountParts(props, sceneState);
  return loaded;
}

const button = { id: "a", interactive: true, label: "Open" };

test("a scene loads one chunk for its pointer and keyboard handling", async () => {
  assert.deepEqual(await partsLoaded({}), []);
  assert.deepEqual(await partsLoaded({ controls: "orbit" }), ["controls"]);
  assert.deepEqual(await partsLoaded({ dragToRotate: true }), ["input"]);
  assert.deepEqual(await partsLoaded({ controls: "orbit", pickSignalNamespace: "pick" }), ["input"]);
  assert.deepEqual(await partsLoaded({}, { focusable: true }), ["input"]);
});

test("a focusable node in the props asks for input before the scene state exists", async () => {
  assert.deepEqual(await partsLoaded({ controls: "orbit", scene: { objects: [button] } }), ["input"]);
  assert.deepEqual(await partsLoaded({ scene: { models: [button] } }), ["input"]);
  assert.deepEqual(await partsLoaded({ nodes: [button] }), ["input"]);
  assert.deepEqual(await partsLoaded({ scene: { objects: [{ id: "a", interactive: true, label: " " }] } }), []);
  assert.deepEqual(await partsLoaded({ scene: { objects: [{ id: "a", label: "Open" }] } }), []);
});

function chunkContext() {
  const context = vm.createContext({ window: { __gosx_scene3d_api: {} } as any });
  const load = function(name: string) {
    vm.runInContext(fs.readFileSync(builtPath(name), "utf8"), context, { filename: name });
  };
  return { window: context.window, load };
}

test("the input chunk holds the controls and keeps the instance already loaded", () => {
  const alone = chunkContext();
  alone.load("bootstrap-feature-scene3d-input.js");
  assert.equal(typeof alone.window.__gosx_scene3d_controls_api?.setupSceneBuiltInControls, "function");
  assert.equal(typeof alone.window.__gosx_scene3d_input_api?.setupScenePickInteractions, "function");

  const later = chunkContext();
  later.load("bootstrap-feature-scene3d-controls.js");
  const controls = later.window.__gosx_scene3d_controls_api;
  later.load("bootstrap-feature-scene3d-input.js");
  assert.equal(later.window.__gosx_scene3d_controls_api, controls);
  assert.equal(typeof later.window.__gosx_scene3d_input_api?.setupSceneDragInteractions, "function");
});
