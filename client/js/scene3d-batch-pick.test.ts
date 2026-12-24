"use strict";
// CPU picking of automatic batches: a hit reports the instance's source object.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { bootstrapSource, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

test("a ray that hits a batch slot reports its source object", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  const pick = env.context.__gosx_scene3d_api.sceneRaycastPickInstancedMeshes;
  const F32 = vm.runInContext("Float32Array", env.context);
  const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  // One triangle in the z = 0 plane, shared by three slots; the middle slot is vacated.
  const batch: any = {
    id: "batch", _gosxObjectBatch: true, pickable: true, count: 3, instanceCount: 3, localRadius: 2,
    vertices: { count: 3, positions: new F32([-1, -1, 0, 1, -1, 0, 0, 1, 0]) },
    transforms: new F32([...at(0), ...new Array(16).fill(0), ...at(6)]),
    sourceObjects: [{ id: "first" }, null, { id: "third" }],
    sourceObjectIndices: new Uint32Array([4, 0, 9]),
  };
  const shoot = (x: number, y = 0) => pick({ origin: { x, y, z: 5 }, dir: { x: 0, y: 0, z: -1 } }, [batch], 0);
  assert.equal(shoot(6).object.id, "third");
  assert.equal(shoot(6).index, 9);
  assert.equal(shoot(0).object.id, "first");
  assert.equal(shoot(0.9, 0.9), null, "inside the bounding sphere but outside the triangle");
  batch.sourceObjects[2].pickable = false;
  assert.equal(shoot(6), null);
});
