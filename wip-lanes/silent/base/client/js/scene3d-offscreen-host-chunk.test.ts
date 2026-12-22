"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

async function partsLoaded(props: any): Promise<string[]> {
  const loaded: string[] = [];
  const context = vm.createContext({
    window: {},
    sceneSplitParts: true,
    ensureSceneGatedFeatureLoaded: (kind: string) => { loaded.push(kind); return Promise.resolve(); },
    normalizeSceneControlsMode: () => "",
    sceneWalkEnabled: () => false,
    sceneVesselEnabled: () => false,
    sceneBool: (value: any, fallback: boolean) => value === undefined ? fallback : Boolean(value),
  });
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/mount-parts.ts"), context);
  await context.sceneLoadMountParts(props);
  return loaded;
}

test("the offscreen host loads for an OffscreenWorker scene and for no other", async () => {
  assert.deepEqual(await partsLoaded({}), []);
  assert.deepEqual(await partsLoaded({ offscreenWorker: false }), []);
  assert.deepEqual(await partsLoaded({ offscreenWorker: true }), ["offscreen-host"]);
  assert.deepEqual(await partsLoaded({ scene: { offscreenWorker: true } }), ["offscreen-host"]);
});

test("a host chunk that failed to load leaves the canvas on the page and says why", async () => {
  const context = vm.createContext({ window: { __gosx_scene3d_api: {} } });
  vm.runInContext(transpileScene3DSource("bootstrap-src/26d1-feature-scene3d-parts-bridge.ts"), context);
  const canvas = {};
  const plan = await context.sceneOffscreenWorkerPlan({ offscreenWorker: true }, {});
  assert.equal(plan.url, "");
  const route = context.sceneCreateOffscreenWorkerRoute(canvas, plan);
  assert.equal(route.canvas, canvas);
  assert.equal(route.ownsCanvas, false);
  assert.equal(route.worker, null);
  assert.equal(route.fallbackReason, "offscreen-worker-unavailable");
  assert.equal(await route.ready, false);
  await context.sceneDisposeOffscreenWorkerRoute(route, {});
});
