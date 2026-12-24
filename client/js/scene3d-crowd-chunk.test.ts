"use strict";

// Crowd batch records ship in the model chunk, not in the Scene3D core.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const viewport = { cssWidth: 640, cssHeight: 360, pixelWidth: 640, pixelHeight: 360, pixelRatio: 1 };
let Float32: any = Float32Array;
const path = require("node:path");
const { readBuilt } = require("./built-runtime.ts");
const { bootstrapRuntimeSource, bootstrapFeatureScene3DSource, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

const capabilities = { retainedGeometry: true, worldBakedAttributeViews: true, rigidImportedBatches: true, crowdBatches: true };

function cubeVertices() {
  const faces = [
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  ];
  const positions = [], normals = [], uvs = [], tangents = [], joints = [], weights = [];
  for (const [n, u, v] of faces) {
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
      for (let k = 0; k < 3; k++) positions.push(n[k] * .5 + u[k] * a * .5 + v[k] * b * .5);
      normals.push(...n); uvs.push((a + 1) / 2, (b + 1) / 2); tangents.push(...u, 1);
      joints.push(0, 0, 0, 0); weights.push(1, 0, 0, 0);
    }
  }
  const f32 = (values: number[]) => new Float32(values);
  return { count: 36, positions: f32(positions), normals: f32(normals), uvs: f32(uvs), tangents: f32(tangents), joints: f32(joints), weights: f32(weights) };
}

function matrixAt(x: number, z: number) {
  return new Float32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1]);
}

// Agents shaped like hydrated InstancedGLB crowd objects.
function makeCrowd(api: any, count: number, options: any = {}) {
  const proto = api.normalizeSceneObject(Object.assign({ id: "proto", kind: "mesh", vertices: cubeVertices(),
    materialKind: "standard", color: "#c8b27a", pickable: false }, options.appearance), 0);
  proto.vertices.immutable = true;
  proto.vertices.revision = 0;
  const atlas = { id: "atlas" };
  const bounds = { minX: -.5, minY: -.5, minZ: -.5, maxX: .5, maxY: .5, maxZ: .5 };
  const objects: any[] = [];
  for (let i = 0; i < count; i++) {
    const object = Object.assign({}, proto, {
      id: `crowd/agent-${i}/0`, x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
      spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0, driftSpeed: 0, driftPhase: 0,
      static: false, skin: null, parentMatrix: matrixAt(i * 2, -10),
    });
    object._crowdSkin = { atlas, bounds, rows: new Float32([1, 2, .5]), poseRows: null, batchID: "crowd", rev: 0, group: null, parent: options.parent || "" };
    if (options.motion) {
      object._crowdMotion = { atlas, clipTable: { count: 1 }, record: new Float32(24), dirty: false,
        bounds: { minX: i * 2 - 1, minY: -1, minZ: -11, maxX: i * 2 + 1, maxY: 1, maxZ: -9 } };
    }
    objects.push(object);
  }
  return objects;
}

function build(api: any, objects: any, camera = { x: 0, y: 2, z: 10, fov: 60, near: .1, far: 500 }, caps = capabilities) {
  return api.createSceneRenderBundle(640, 360, "#000000", camera, objects, [], [], [], [], {}, 0,
    [], [], [], [], [], 0, false, caps);
}

function batchRecords(bundle: any) {
  return bundle.meshObjects.filter((record: any) => record._crowdBatch === true);
}

test("the core draws agents one by one until the model chunk loads, then batches them", async () => {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  Float32 = vm.runInContext("Float32Array", env.context);
  const agents = makeCrowd(api, 8);

  assert.doesNotMatch(bootstrapFeatureScene3DSource, /crowdDirtyRanges/);
  assert.equal(batchRecords(build(api, agents)).length, 0);

  runScript(readBuilt("bootstrap-feature-scene3d-model-hydration.js"), env.context, "bootstrap-feature-scene3d-model-hydration.js");
  const batches = batchRecords(build(api, agents));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].instanceCount, 8);
});
