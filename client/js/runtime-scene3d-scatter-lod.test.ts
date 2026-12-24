// Scatter batches (scene.Scatter) reach the render bundle only while the
// camera sits inside their distance band, and keep their wind sway.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { readBuilt } = require("./built-runtime.ts");
const path = require("node:path");
const { bootstrapSource, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");
const terrainChunk = readBuilt("bootstrap-feature-scene3d-terrain.js");

type SceneBuiltBundle = import("./runtime-test-harness.ts").SceneBuiltBundle;
type SceneBundleRecord = import("./runtime-test-harness.ts").SceneBundleRecord;
interface ScatterBatch { id: string; x: number; lodMaxDistance: number; wind?: { sway: number; height: number }; }

function batch(id: string, level: number, min: number, max: number, wind?: ScatterBatch["wind"]) {
  return {
    id, kind: "box", count: 2, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1],
    lodGroup: "veg/grass/0,0", lodLevel: level, lodMinDistance: min, lodMaxDistance: max, x: 10, y: 0, z: 0, wind,
  };
}

async function bundleAt(cameraX: number): Promise<{ instancedMeshes: ScatterBatch[] }> {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  // The band selection ships in the terrain chunk the mount fetches for scatter scenes.
  runScript(terrainChunk, env.context, "bootstrap-feature-scene3d-terrain.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const meshes = [
    batch("near", 0, 0, 40, { sway: 0.8, height: 0.6 }),
    batch("far", 1, 40, 120),
    { id: "plain", kind: "box", count: 1, transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
  ].map((entry, index) => api.normalizeSceneInstancedMeshEntry(entry, index, null));
  const camera = api.sceneRenderCamera({ x: cameraX, y: 0, z: 0, fov: 60 });
  return api.createSceneRenderBundle(320, 180, "#000000", camera, [], [], [], [], [], {}, 0, [], meshes, [], [], [], 0);
}

test("scatter bands select one level by camera distance and drop the cell beyond the last band", async () => {
  const ids = async (x: number) => JSON.parse(JSON.stringify((await bundleAt(x)).instancedMeshes.map((mesh) => mesh.id).sort()));
  assert.deepEqual(await ids(0), ["near", "plain"]);
  assert.deepEqual(await ids(-60), ["far", "plain"]);
  assert.deepEqual(await ids(-300), ["plain"]);
});

test("scatter batches keep their wind sway and band fields through normalization", async () => {
  const bundle = await bundleAt(0);
  const near = bundle.instancedMeshes.find((mesh) => mesh.id === "near")!;
  assert.deepEqual(JSON.parse(JSON.stringify(near.wind)), { sway: 0.8, height: 0.6 });
  assert.equal(near.lodMaxDistance, 40);
  assert.equal(near.x, 10);
});

// scene.LODGroup sends the centre of its band as an array, in world coordinates.
const banded = (id: string, min: number, max: number) => ({ id, x: 100, y: 5, z: 0, lodGroup: "lod", lodLevel: min ? 1 : 0, lodMinDistance: min, lodMaxDistance: max, lodCenter: [100, 5, 0] });
const levels = (extra: object = {}) => [Object.assign(banded("near", 0, 10), extra), Object.assign(banded("far", 10, 40), extra)];

test("a level-of-detail group far from the world origin picks its level by the camera's distance to the group", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  for (const name of ["terrain", "world-stream", "hierarchy"]) runScript(readBuilt("bootstrap-feature-scene3d-" + name + ".js"), env.context, name + ".js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: {
    lights: levels({ kind: "point", intensity: 1 }), labels: levels({ text: "sign" }), sprites: levels({ src: "/s.png", width: 1, height: 1 }),
    // A record in a group sits relative to it; the centre of its band does not.
    groups: [{ id: "yard", x: 60, y: 0, z: 0 }], points: levels({ count: 1, positions: [0, 0, 0], parentNode: "yard", x: 40 }), computeParticles: levels({ count: 1, emitter: { kind: "point" } }),
  } }, null);
  // The state keeps labels, sprites and lights in maps, and points and particles in arrays.
  const list = (table: Map<string, SceneBundleRecord> | SceneBundleRecord[]) => Array.from(table.values());
  for (const floatingOrigin of [undefined, { enabled: true, cellSize: 16, shiftThreshold: 16, hysteresis: 1 }]) {
    for (const [x, want] of [[101, ["near"]], [120, ["far"]], [0, []]]) {
      const environment = Object.assign({}, state.environment, { floatingOrigin });
      const bundle: SceneBuiltBundle = api.createSceneRenderBundle(320, 180, "#000000", api.sceneRenderCamera({ x, y: 5, z: 6, fov: 60, far: 500 }), [], list(state.labels), list(state.sprites), [], list(state.lights),
        environment, 0, list(state.points), [], list(state.computeParticles), [], [], 0, false, {}, state);
      for (const kind of ["lights", "points", "computeParticles"] as const) {
        assert.deepEqual(Array.from(bundle[kind], (record) => record.id), want, kind + " seen from x " + x + ", floating origin " + Boolean(floatingOrigin));
      }
      if (x === 101) for (const kind of ["labels", "sprites"] as const) assert.deepEqual(Array.from(bundle[kind], (record) => record.id), want, kind);
    }
  }
});
