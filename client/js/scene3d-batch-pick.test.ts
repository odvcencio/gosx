"use strict";
// CPU picking of automatic batches and of animated characters.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readBuilt } = require("./built-runtime.ts");
const { bootstrapSource, bootstrapRuntimeSource, bootstrapFeatureEnginesSource, bootstrapFeatureScene3DSource,
  buildSkinnedGLBBytes, createContext, runScript, flushAsyncWork, FakeElement } = require("./runtime-test-harness.ts");

interface SkinnedVertices { count: number; positions: number[]; joints: number[]; weights: number[]; revision?: number }
interface SceneInteraction { detail: { targetID: string } }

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

test("a ray hits an animated mesh where its joints and its placement have moved it", async () => {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  const pick = env.context.__gosx_scene3d_api.sceneRaycastPickGroup;
  const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  // A square 2 wide. The left edge follows joint 0, the right edge joint 1.
  const vertices: SkinnedVertices = { count: 6, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0],
    joints: [0, 1, 1, 0, 1, 0].flatMap((joint) => [joint, 0, 0, 0]), weights: Array(6).fill([1, 0, 0, 0]).flat() };
  const part = (id: string, placed: number, left: number, right: number) => ({ id, kind: "gltf-mesh", directVertices: true, resourceOwner: { id }, vertices,
    vertexCount: 6, bounds: { minX: -1, minY: -1, minZ: 0, maxX: 1, maxY: 1, maxZ: 0 }, modelMatrix: at(placed), skin: { jointMatrices: [...at(left), ...at(right)] } });
  const parts = [part("rest", 0, 0, 0), part("placed", 10, 0, 0), part("posed", 0, 20, 20), part("both", 10, 20, 20), part("stretched", 0, 40, 45)];
  const shoot = (x: number, y = 0) => pick({ origin: { x, y, z: 5 }, dir: { x: 0, y: 0, z: -1 } }, parts, null, 0, null);
  for (const [x, id] of [[0, "rest"], [10, "placed"], [20, "posed"], [30, "both"], [39.5, "stretched"], [43, "stretched"], [45.5, "stretched"]] as Array<[number, string]>) {
    const hit = shoot(x);
    assert.equal(hit?.object.id, id, `at ${x}`);
    assert.equal(hit.distance, 5);
    assert.ok(Math.abs(hit.worldPosition.x - x) < 1e-6);
  }
  for (const x of [5, 15, 25, 35, 47]) assert.equal(shoot(x), null, `nothing stands at ${x}`);
  // A morph target moves the vertices themselves, and counts the change.
  vertices.positions = vertices.positions.map((value: number, i: number) => i % 3 === 1 ? value + 3 : value);
  vertices.revision = 1;
  assert.equal(shoot(20, 3)?.object.id, "posed");
  assert.equal(shoot(20), null);
});

// A page with the split runtime gets the code for this with its first model.
test("the pointer finds an imported character away from the origin", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "scene-pick-character";
  const env = createContext({
    scene3DLazyChunks: true, elements: [mount], enableWebGL2: true, disableCanvas2D: true,
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      ...Object.fromEntries(["gltf", "animation"].map((part) => [`/gosx/bootstrap-feature-scene3d-${part}.js`, { text: readBuilt(`bootstrap-feature-scene3d-${part}.js`) }])),
      "/models/rig.glb": { bytes: buildSkinnedGLBBytes() },
    },
    manifest: { engines: [{ id: "gosx-engine-pick-character", component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D", capabilities: ["canvas", "webgl", "animation"],
      props: { width: 640, height: 360, autoRotate: false, eventSignalNamespace: "$scene.event", camera: { x: 0, y: 0, z: 6, fov: 60 },
        models: [{ id: "rig", src: "/models/rig.glb", x: 3, pickable: true }] } }] },
  });
  const hits: string[] = [];
  env.document.addEventListener("gosx:engine:scene-interaction", (event: { detail: SceneInteraction }) => hits.push(event.detail.detail.targetID));
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  for (let i = 0; i < 20; i++) await flushAsyncWork();
  const over = async (x: number, y: number) => {
    const at = env.context.__gosx_scene3d_api.sceneProjectPoint({ x, y, z: 0 }, { x: 0, y: 0, z: 6, fov: 60 }, 640, 360);
    mount.children[0].dispatchEvent({ type: "pointermove", button: 0, pointerId: 1, clientX: at.x, clientY: at.y, preventDefault() {}, stopPropagation() {} });
    await flushAsyncWork();
  };
  // The model is a triangle from (0, 0) to (1, 0) and (0, 1), placed 3 to the right.
  await over(0.25, 0.25);
  assert.deepEqual(hits, [], "nothing stands at the origin");
  await over(3.25, 0.25);
  assert.equal(hits.length, 1);
  assert.match(hits[0], /^rig/);
  assert.deepEqual(env.consoleLogs.error, []);
});
