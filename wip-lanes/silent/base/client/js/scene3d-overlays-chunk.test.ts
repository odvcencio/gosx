"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

const source = transpileScene3DSource("../runtime/scene3d/mount-parts.ts");

async function partsLoaded(props: any, inspectorFlag?: boolean): Promise<string[]> {
  const loaded: string[] = [];
  const context = vm.createContext({
    window: inspectorFlag ? { __gosx_scene3d_inspector: true } : {},
    sceneSplitParts: true,
    ensureSceneGatedFeatureLoaded: (kind: string) => { loaded.push(kind); return Promise.resolve(); },
    normalizeSceneControlsMode: () => "",
    sceneWalkEnabled: () => false,
    sceneVesselEnabled: () => false,
    sceneBool: (value: any, fallback: boolean) => value === undefined ? fallback : Boolean(value),
  });
  vm.runInContext(source, context);
  await context.sceneLoadMountParts(props);
  return loaded;
}

test("the overlays chunk loads for a stats or inspector scene and for no other", async () => {
  assert.deepEqual(await partsLoaded({}), []);
  assert.deepEqual(await partsLoaded({ stats: false }), []);
  assert.deepEqual(await partsLoaded({ stats: true }), ["overlays"]);
  assert.deepEqual(await partsLoaded({ inspector: true }), ["overlays"]);
  assert.deepEqual(await partsLoaded({}, true), ["overlays"]);
});
