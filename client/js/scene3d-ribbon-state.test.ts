"use strict";

// Ribbon records in scene state: normalization, the in-place points command
// (kind 18), create and remove, and the render bundle field both renderers read.

const test = require("node:test");
const assert = require("node:assert/strict");
const { bootstrapRuntimeSource, createContext, freshFeatureBundleSource, runScript } = require("./runtime-test-harness.ts");

function loadApi() {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  return env.context.__gosx_scene3d_api;
}

// Go: EncodeRibbonPoints([]Vector3{{1,2,3},{4,5,6}})
const wire = Buffer.from(Float32Array.from([1, 2, 3, 4, 5, 6]).buffer).toString("base64");

test("ribbons in scene props become state records with clamped, defaulted fields", () => {
  const api = loadApi();
  const state = api.createSceneState({ scene: { ribbons: [{ id: "trail", capacity: 1000, count: 2, points: wire, headWidth: 0.3, tailWidth: -4, widthMode: "screen", headAlpha: 2, color: "#f80", blend: "additive" }, { id: "plain" }] } });
  const list = api.sceneStateRibbons(state);
  assert.equal(list.length, 2);
  const [trail, plain] = list;
  assert.equal(trail.capacity, 256);
  assert.equal(trail.count, 2);
  assert.equal(trail.points, wire);
  assert.equal(trail.tailWidth, 0);
  assert.equal(trail.widthMode, "screen");
  assert.equal(trail.headAlpha, 1);
  assert.equal(trail.blend, "additive");
  assert.deepEqual([plain.capacity, plain.count, plain.widthMode, plain.headAlpha, plain.tailAlpha, plain.blend, plain.color], [8, 0, "world", 1, 0, "alpha", "#ffffff"]);
});

test("command kind 18 replaces the points of an existing ribbon in place", () => {
  const api = loadApi();
  const state = api.createSceneState({ scene: { ribbons: [{ id: "trail", capacity: 8 }] } });
  const before = api.sceneStateRibbons(state)[0];
  const rev = before.rev;
  api.applySceneCommands(state, [{ kind: 18, objectId: "trail", data: { count: 2, points: wire } }]);
  const after = api.sceneStateRibbons(state)[0];
  assert.equal(after, before, "the same record object is updated, nothing is created");
  assert.equal(after.points, wire);
  assert.equal(after.count, 2);
  assert.equal(after.rev, rev + 1);
  assert.equal(state.ribbons.size, 1);
  // A command for an unknown ribbon changes nothing and does not create one.
  api.applySceneCommands(state, [{ kind: 18, objectId: "ghost", data: { count: 2, points: wire } }]);
  assert.equal(state.ribbons.size, 1);
});

test("create and remove commands add and drop a ribbon", () => {
  const api = loadApi();
  const state = api.createSceneState({ scene: {} });
  api.applySceneCommands(state, [{ kind: 0, objectId: "trail", data: { kind: "ribbon", props: { id: "trail", capacity: 6, headAlpha: 1, tailAlpha: 0, widthMode: "screen", headWidth: 8 } } }]);
  assert.equal(api.sceneStateRibbons(state).length, 1);
  assert.equal(api.sceneStateRibbons(state)[0].capacity, 6);
  api.applySceneCommands(state, [{ kind: 1, objectId: "trail" }]);
  assert.equal(api.sceneStateRibbons(state).length, 0);
});

test("ribbon overlay fields normalize: unknown modes drop to none", () => {
  const api = loadApi();
  const state = api.createSceneState({ scene: { ribbons: [{ id: "a", overlay: "always", overlayOrder: 3.9 }, { id: "b", overlay: "front", overlayOrder: 2 }, { id: "c" }] } });
  const [a, b, c] = api.sceneStateRibbons(state);
  assert.deepEqual([a.overlay, a.overlayOrder, b.overlay, c.overlay, c.overlayOrder], ["always", 3, "", "", 0]);
});
