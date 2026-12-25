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

test("sceneTerrainBands accepts both [x,y,z] array and {x,y,z} object lodCenter", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(terrainChunk, env.context, "bootstrap-feature-scene3d-terrain.js");
  await flushAsyncWork();
  const bands = env.context.__gosx_scene3d_terrain_api.bands;
  const arr = [
    { id: "near-arr", lodGroup: "g-arr", lodLevel: 0, lodMinDistance: 0, lodMaxDistance: 20, lodCenter: [100, 0, 0] },
    { id: "far-arr", lodGroup: "g-arr", lodLevel: 1, lodMinDistance: 20, lodMaxDistance: 60, lodCenter: [100, 0, 0] },
  ];
  const obj = [
    { id: "near-obj", lodGroup: "g-obj", lodLevel: 0, lodMinDistance: 0, lodMaxDistance: 20, lodCenter: { x: 100, y: 0, z: 0 } },
    { id: "far-obj", lodGroup: "g-obj", lodLevel: 1, lodMinDistance: 20, lodMaxDistance: 60, lodCenter: { x: 100, y: 0, z: 0 } },
  ];
  assert.deepEqual(bands(arr, { x: 105, y: 0, z: 0 }).map((m: any) => m.id), ["near-arr"]);
  assert.deepEqual(bands(arr, { x: 135, y: 0, z: 0 }).map((m: any) => m.id), ["far-arr"]);
  assert.deepEqual(bands(obj, { x: 105, y: 0, z: 0 }).map((m: any) => m.id), ["near-obj"]);
  assert.deepEqual(bands(obj, { x: 135, y: 0, z: 0 }).map((m: any) => m.id), ["far-obj"]);
});

test("sceneTerrainBands applies opt-in LODHysteresis without flicker or double-draw", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(terrainChunk, env.context, "bootstrap-feature-scene3d-terrain.js");
  await flushAsyncWork();
  const bands = env.context.__gosx_scene3d_terrain_api.bands;
  const list = [
    { id: "near", lodGroup: "g", lodLevel: 0, lodMinDistance: 0, lodMaxDistance: 40, lodHysteresis: 5, x: 0, y: 0, z: 0 },
    { id: "far", lodGroup: "g", lodLevel: 1, lodMinDistance: 40, lodMaxDistance: 100, lodHysteresis: 5, x: 0, y: 0, z: 0 },
  ];
  const state = new Map<string, number>();
  const at = (d: number) => bands(list, { x: d, y: 0, z: 0 }, state).map((m: any) => m.id);
  assert.deepEqual(at(38), ["near"]);
  // Oscillating inside [40, 45) stays on near (no flicker, no double-draw).
  assert.deepEqual(at(42), ["near"]);
  assert.deepEqual(at(44.9), ["near"]);
  assert.deepEqual(at(39), ["near"]);
  // Crossing past 40 + 5 switches cleanly to far.
  assert.deepEqual(at(45.1), ["far"]);
  // Oscillating inside [35, 45) stays on far.
  assert.deepEqual(at(37), ["far"]);
  assert.deepEqual(at(35.1), ["far"]);
  // Crossing below 40 - 5 switches back to near.
  assert.deepEqual(at(34.9), ["near"]);
  // Jump to far, then stay visible in [100, 105), drop past 105.
  assert.deepEqual(at(80), ["far"]);
  assert.deepEqual(at(103), ["far"]);
  assert.deepEqual(at(105.5), []);
});

test("sceneSelectLODObjects applies LODHysteresis for mesh objects across frames", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(terrainChunk, env.context, "bootstrap-feature-scene3d-terrain.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const hierarchyState: any = {};
  const objects = [
    { id: "hero-near", kind: "box", lodGroup: "hero", lodLevel: 0, lodMinDistance: 0, lodMaxDistance: 40, lodHysteresis: 5, x: 0, y: 0, z: 0 },
    { id: "hero-far", kind: "box", lodGroup: "hero", lodLevel: 1, lodMinDistance: 40, lodMaxDistance: 100, lodHysteresis: 5, x: 0, y: 0, z: 0 },
  ];
  const idsAt = (x: number) => {
    const cam = api.sceneRenderCamera({ x, y: 0, z: 0, fov: 60 });
    const bundle = api.createSceneRenderBundle(
      320, 180, "#000000", cam, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, null, hierarchyState,
    );
    return Array.from(bundle.objects, (o: any) => o.id);
  };
  assert.deepEqual(idsAt(38), ["hero-near"]);
  assert.deepEqual(idsAt(42), ["hero-near"], "holds level 0 within +5 hysteresis band");
  assert.deepEqual(idsAt(44.9), ["hero-near"]);
  assert.deepEqual(idsAt(45.1), ["hero-far"], "switches to level 1 past max + h");
  assert.deepEqual(idsAt(37), ["hero-far"], "holds level 1 within -5 hysteresis band");
  assert.deepEqual(idsAt(34.9), ["hero-near"], "switches back to level 0 below min - h");
});

test("mixed-kind LODGroups keep independent hysteresis state per list kind", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(terrainChunk, env.context, "bootstrap-feature-scene3d-terrain.js");
  await flushAsyncWork();
  const api = env.context.__gosx_scene3d_api;
  const hierarchyState: any = {};
  const sprites = [
    { id: "sp-0", text: "a", src: "/dot.png", width: 1, height: 1, lodGroup: "shared", lodLevel: 0, lodMinDistance: 0, lodMaxDistance: 40, lodHysteresis: 5, x: 0, y: 0, z: 0 },
  ];
  const instanced = [
    api.normalizeSceneInstancedMeshEntry({
      id: "im-1", kind: "box", count: 1,
      transforms: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      lodGroup: "shared", lodLevel: 1, lodMinDistance: 60, lodMaxDistance: 120, lodHysteresis: 5, x: 0, y: 0, z: 0,
    }, 0, null),
  ];
  const step = (z: number) => {
    const cam = api.sceneRenderCamera({ x: 0, y: 0, z, fov: 60 });
    return api.createSceneRenderBundle(
      320, 180, "#000000", cam, [], [], sprites, [], [], {}, 0, [], instanced, [], [], [], 0, false, null, hierarchyState,
    );
  };
  // At z=38 (looking down -Z at origin), sprite is active at level 0 while instanced mesh (60..120) is inactive (-1).
  const b1 = step(38);
  assert.deepEqual(Array.from(b1.sprites, (s: any) => s.id), ["sp-0"]);
  assert.deepEqual(Array.from(b1.instancedMeshes, (m: any) => m.id), []);
  // At z=42 (inside sprite's hysteresis band 40..45), instancedMeshes must NOT have clobbered sprite's level 0 state!
  const b2 = step(42);
  assert.deepEqual(Array.from(b2.sprites, (s: any) => s.id), ["sp-0"], "sprite keeps level 0 despite shared lodGroup name");
  assert.deepEqual(Array.from(b2.instancedMeshes, (m: any) => m.id), []);
});
