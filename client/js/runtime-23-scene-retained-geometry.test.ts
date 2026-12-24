"use strict";

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const vm = require("node:vm");

const {
  bootstrapFeatureScene3DSource,
  bootstrapRuntimeSource,
  createContext,
  createBoardWebGPUHarness,
  createWebGLRendererForPost,
  freshFeatureBundleSource,
  runScript,
} = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeGPU = import("./runtime-test-harness.ts").FakeGPU;
type GPUUpload = import("./runtime-test-harness.ts").GPUUpload;
type SceneBuiltBundle<Mesh extends SceneMeshRecord> = import("./runtime-test-harness.ts").SceneBuiltBundle<Mesh>;
type SceneBundleArgs = import("./runtime-test-harness.ts").SceneBundleArgs;
type SceneInstancedMesh = import("./runtime-test-harness.ts").SceneInstancedMesh;
type SceneMeshRecord = import("./runtime-test-harness.ts").SceneMeshRecord;
type SceneMeshVertices = import("./runtime-test-harness.ts").SceneMeshVertices;
type SceneObjectRecord = import("./runtime-test-harness.ts").SceneObjectRecord;
type WebGLOp = import("./runtime-test-harness.ts").WebGLOp;
type BufferDataOp = Extract<WebGLOp, { 0: "bufferData" }>;

interface TriangleVertices extends SceneMeshVertices { attributes?: Record<string, { itemSize: number; array: Float32Array }> }

interface TriangleMesh extends SceneObjectRecord {
  x: number; y: number; z: number;
  scaleX: number; scaleY: number; scaleZ: number;
  rotationZ: number; spinZ: number;
  color: string; wireframe: boolean; castShadow: boolean; visible?: boolean;
  vertices: TriangleVertices;
  parentMatrix?: Float32Array;
  customVertex?: string; customFragment?: string;
  geometryDirty?: boolean; computedMorph?: { alpha: number };
  skin?: { jointMatrices: Float32Array }; _morphAnim?: { skinned: boolean };
}

interface TriangleRecord extends SceneMeshRecord {
  vertices: TriangleVertices;
  // On a mesh whose world vertices the runtime keeps from frame to frame, until the renderer may let them go.
  _worldBakedUpload?: { resident: boolean };
}
// Meshes that share their geometry and material draw as one of these.
interface ObjectBatch extends SceneInstancedMesh { sourceObjectIds: ArrayLike<string>; transforms: ArrayLike<number> }
interface TriangleBundle extends SceneBuiltBundle<TriangleRecord> { instancedMeshes: ObjectBatch[] }
interface RetainedSceneAPI { createSceneRenderBundle(...frame: SceneBundleArgs): TriangleBundle }

// One draw of a shadow map, with the geometry and the matrices that it used.
interface ShadowDraw {
  count: number; positions: number[]; model: number[]; lightMatrix: number[]; winding: number; buffer: number;
}

function retainedTriangle(overrides: Partial<TriangleMesh>, Float32Ctor?: Float32ArrayConstructor): TriangleMesh {
  const F32 = Float32Ctor || Float32Array;
  const vertices = {
    count: 3,
    positions: new F32([-1, -1, 0, 1, -1, 0, 0, 1, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 0, 1, 0, 0.5, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    immutable: true,
    revision: 0,
    dynamic: false,
  };
  return Object.assign({
    id: "retained-triangle",
    kind: "mesh",
    x: 2,
    y: 0,
    z: 0,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
    rotationX: 0,
    rotationY: 0,
    rotationZ: 0,
    spinX: 0,
    spinY: 0,
    spinZ: 0.5,
    driftPhase: 0,
    driftSpeed: 0,
    shiftX: 0,
    shiftY: 0,
    shiftZ: 0,
    materialKind: "standard",
    color: "#8de1ff",
    opacity: 1,
    roughness: 0.5,
    metalness: 0,
    wireframe: false,
    castShadow: false,
    receiveShadow: true,
    vertices,
  }, overrides || {});
}

function obliqueTriangle(overrides: Partial<TriangleMesh>, Float32Ctor?: Float32ArrayConstructor) {
  const F32 = Float32Ctor || Float32Array;
  const invSqrt3 = 1 / Math.sqrt(3);
  const invSqrt2 = 1 / Math.sqrt(2);
  const vertices = {
    count: 3,
    positions: new F32([
      1, -1, 0,
      0, 1, -1,
      -1, 0, 1,
    ]),
    normals: new F32([
      invSqrt3, invSqrt3, invSqrt3,
      invSqrt3, invSqrt3, invSqrt3,
      invSqrt3, invSqrt3, invSqrt3,
    ]),
    uvs: new F32([1, 0, 0, 1, 0, 0]),
    tangents: new F32([
      invSqrt2, -invSqrt2, 0, 1,
      invSqrt2, -invSqrt2, 0, 1,
      invSqrt2, -invSqrt2, 0, 1,
    ]),
    immutable: true,
    revision: 0,
    dynamic: false,
  };
  return retainedTriangle(Object.assign({
    id: "oblique-triangle",
    x: 0,
    spinZ: 0,
    vertices,
  }, overrides || {}), F32);
}

function vec3At(values: ArrayLike<number>, index: number) {
  const offset = index * 3;
  return [values[offset], values[offset + 1], values[offset + 2]];
}

function vec4At(values: ArrayLike<number>, index: number) {
  const offset = index * 4;
  return [values[offset], values[offset + 1], values[offset + 2], values[offset + 3]];
}

function normalized(values: number[]) {
  const length = Math.hypot(values[0], values[1], values[2]);
  return values.map((value) => value / length);
}

function subtract(left: number[], right: number[]) {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

function cross(left: number[], right: number[]) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function dot(left: number[], right: number[]) {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function assertVectorClose(actual: number[], expected: number[], message?: string) {
  assert.equal(actual.length, expected.length, message);
  for (let index = 0; index < actual.length; index += 1) {
    assert.ok(
      Math.abs(actual[index] - expected[index]) <= 1e-5,
      `${message || "vector"}[${index}] = ${actual[index]}, want ${expected[index]}`,
    );
  }
}

function renderBundle(
  api: RetainedSceneAPI, object: SceneObjectRecord | SceneObjectRecord[], timeSeconds?: number, waterSystems?: object[],
  retainedGeometry?: boolean, lights?: object[], worldBakedAttributeViews?: boolean,
) {
  return api.createSceneRenderBundle(
    320,
    180,
    "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: 0.05, far: 128 },
    Array.isArray(object) ? object : [object],
    [],
    [],
    [],
    lights || [],
    {},
    timeSeconds || 0,
    [],
    [],
    [],
    waterSystems || [],
    [],
    0,
    false,
    { retainedGeometry: retainedGeometry !== false, worldBakedAttributeViews: worldBakedAttributeViews === true },
  );
}

function latestPBRMaterialBuffer(fake: FakeGPU) {
  for (let index = fake.state.bindGroups.length - 1; index >= 0; index -= 1) {
    const group = fake.state.bindGroups[index];
    // The material bind group now carries 17 entries to the frame group's
    // 15, so entry count alone misclassifies groups. Identify the real
    // PBR material group by its gosx-material bind group layout descriptor.
    const layout = group && group.desc && group.desc.layout;
    const layoutDesc = layout && layout.desc;
    if (!layoutDesc || layoutDesc.label !== "gosx-material") continue;
    const entries = group.desc.entries;
    if (!Array.isArray(entries)) continue;
    const uniform = entries.find((entry) => entry.binding === 0);
    if (uniform && uniform.resource && uniform.resource.buffer) {
      return uniform.resource.buffer;
    }
  }
  return null;
}

function loadFreshSceneAPI() {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  return { env, api: env.context.__gosx_scene3d_api };
}

function expandedIndexedMesh(object: TriangleMesh, F32: Float32ArrayConstructor) {
  const source = object.vertices;
  const vertices: Partial<TriangleVertices> & { count: number } = { count: source.indices!.length, immutable: false };
  for (const [key, width] of [["positions", 3], ["normals", 3], ["uvs", 2], ["tangents", 4]] as const) {
    vertices[key] = new F32(vertices.count * width);
    for (let i = 0; i < source.indices!.length; i++) {
      for (let j = 0; j < width; j++) vertices[key]![i * width + j] = source[key][source.indices![i] * width + j];
    }
  }
  return Object.assign({}, object, { vertices });
}

function bakedMeshSnapshot(bundle: TriangleBundle) {
  return {
    positions: Array.from(bundle.worldMeshPositions), normals: Array.from(bundle.worldMeshNormals),
    uvs: Array.from(bundle.worldMeshUVs), tangents: Array.from(bundle.worldMeshTangents),
    colors: Array.from(bundle.worldMeshColors), lines: Array.from(bundle.worldPositions),
    lineColors: Array.from(bundle.worldColors),
    bounds: bundle.meshObjects.map(mesh => ({ ...mesh.bounds })),
  };
}

for (const fresh of [true, false]) {
  test(`${fresh ? "source" : "generated"} indexed world bakes preserve triangle soup through pose and source edits`, () => {
    const env = createContext({});
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(fresh ? freshFeatureBundleSource("scene3d") : bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
    const api = env.context.__gosx_scene3d_api;
    const F32 = vm.runInContext("Float32Array", env.context);
    const U32 = vm.runInContext("Uint32Array", env.context);
    const object = obliqueTriangle({ x: 0, castShadow: true }, F32);
    object.vertices.immutable = false;
    object.vertices.indices = new U32(Array.from({ length: 192 }, (_, i) => i % 3));
    const other = Object.assign({}, object, { id: "interleaved-mesh", x: 3, rotationY: 0.6, scaleZ: 1.7 });
    const lights = [{ kind: "directional", x: 1, y: 3, z: 2, color: "#ffffff", intensity: 1 }];
    for (const [step, scale] of [[2, 3, 4], [-2, 3, 4], [-2, -3, -4], [1, 1, 1]].entries()) {
      [object.scaleX, object.scaleY, object.scaleZ] = scale;
      object.rotationZ = step * 0.3;
      object.wireframe = step === 3;
      if (step === 2) {
        object.vertices.positions[0] += 0.125;
        object.vertices.normals[1] = 0.9;
        object.vertices.tangents[3] = -1;
        object.vertices.uvs[0] = 0.75;
        object.vertices.indices!.reverse();
      }
      const objects = [object, other];
      const actual = renderBundle(api, objects, step, [], false, lights);
      const expected = renderBundle(api, objects.map(mesh => expandedIndexedMesh(mesh, F32)), step, [], false, lights);
      assert.deepEqual(bakedMeshSnapshot(actual), bakedMeshSnapshot(expected), `pose ${step} must match expanded geometry exactly`);
      const hit = api.sceneRaycastPick(160, 90, 320, 180, actual.camera, actual);
      const oracleHit = api.sceneRaycastPick(160, 90, 320, 180, expected.camera, expected);
      assert.ok(hit && oracleHit, `pose ${step} remains pickable`);
      assert.equal(hit.triangleIndex, oracleHit.triangleIndex);
      assert.deepEqual({ ...hit.worldPosition }, { ...oracleHit.worldPosition });
      assert.deepEqual({ ...hit.uv }, { ...oracleHit.uv });
    }
  });

  test(`${fresh ? "source" : "generated"} indexed world bakes transform shared vertices once and bound scratch use`, () => {
    const env = createContext({});
    runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
    runScript(fresh ? freshFeatureBundleSource("scene3d") : bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
    const api = env.context.__gosx_scene3d_api;
    const F32 = vm.runInContext("Float32Array", env.context);
    const U32 = vm.runInContext("Uint32Array", env.context);
    for (const [count, indexCount, expectedReads] of [[3, 192, 9], [3, 6, 18], [1024, 96, 288], [8193, 24579, 73737]]) {
      let reads = 0;
      const object = obliqueTriangle({}, F32);
      const normals = new F32(count * 3);
      normals.set(object.vertices.normals);
      object.vertices.normals = new Proxy(normals, {
        get(target, key) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, target);
        },
      });
      object.vertices.count = count;
      object.vertices.immutable = false;
      object.vertices.indices = new U32(Array.from({ length: indexCount }, (_, i) => i % 3));
      for (let pose = 0; pose < 2; pose++) {
        reads = 0;
        object.x = pose;
        const bundle = renderBundle(api, object, pose, [], false);
        assert.equal(reads, expectedReads, `${count}/${indexCount}, pose ${pose}`);
        assert.equal(bundle.worldBakedMeshVertexCount, indexCount);
      }
    }
  });
}

test("Scene3D retains eligible local mesh arrays and updates only compact transform state", () => {
  const { env, api } = loadFreshSceneAPI();
  const object = retainedTriangle({}, vm.runInContext("Float32Array", env.context));
  const first = renderBundle(api, object, 0);
  const firstMatrix = Array.from(first.meshObjects[0].modelMatrix!);
  const second = renderBundle(api, object, 1);
  const retained = second.meshObjects[0] as TriangleRecord & { modelMatrix: Float32Array }; // a retained mesh has its matrix

  assert.equal(first.retainedMeshObjectCount, 1);
  assert.equal(first.retainedMeshVertexCount, 3);
  assert.equal(first.worldBakedMeshObjectCount, 0);
  assert.equal(first.worldMeshPositions.length, 0);
  assert.equal(retained.retainedGeometry, true);
  assert.equal(retained.directVertices, true);
  assert.equal(retained.vertices, object.vertices);
  assert.equal(retained.resourceOwner, object);
  assert.equal(retained.modelMatrix, first.meshObjects[0].modelMatrix, "model matrix storage should be reused");
  assert.notDeepEqual(Array.from(retained.modelMatrix), firstMatrix, "animated transform values should still update");
  assert.deepEqual(
    { minX: retained.bounds.minX, maxX: retained.bounds.maxX },
    {
      minX: Math.min(
        retained.modelMatrix[0] * -1 + retained.modelMatrix[4] * -1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * 1 + retained.modelMatrix[4] * -1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * -1 + retained.modelMatrix[4] * 1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * 1 + retained.modelMatrix[4] * 1 + retained.modelMatrix[12],
      ),
      maxX: Math.max(
        retained.modelMatrix[0] * -1 + retained.modelMatrix[4] * -1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * 1 + retained.modelMatrix[4] * -1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * -1 + retained.modelMatrix[4] * 1 + retained.modelMatrix[12],
        retained.modelMatrix[0] * 1 + retained.modelMatrix[4] * 1 + retained.modelMatrix[12],
      ),
    },
  );
});

test("Scene3D mixed baked meshes keep exact, independent frame payloads", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const moving = retainedTriangle({ id: "moving", x: 0, spinZ: 0, geometryDirty: true }, F32);
  const retained = retainedTriangle({ id: "retained", spinZ: 0 }, F32);
  const wire = retainedTriangle({ id: "wire", x: 4, spinZ: 0, wireframe: true }, F32);
  const first = renderBundle(api, [moving, retained, wire]);
  const saved = Array.from(first.worldMeshPositions);
  assert.equal(first.worldBakedMeshObjectCount, 2);
  assert.equal(first.retainedMeshObjectCount, 1);
  for (const [name, stride] of [["Positions", 3], ["Colors", 4], ["Normals", 3], ["UVs", 2], ["Tangents", 4]] as const) {
    assert.equal(first["worldMesh" + name as `worldMesh${typeof name}`].length, 6 * stride, name);
  }
  moving.x = 1;
  wire.visible = false;
  const second = renderBundle(api, [moving, retained, wire]);
  assert.equal(second.worldMeshPositions.length, 9);
  assert.equal(second.worldBakedMeshObjectCount, 1);
  assertVectorClose(Array.from(second.worldMeshPositions), [0, -1, 0, 2, -1, 0, 1, 1, 0]);
  assert.deepEqual(Array.from(first.worldMeshPositions), saved, "later frames cannot overwrite earlier geometry");
});

test("Scene3D retained geometry uses explicit semantic fallbacks", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const cases = [
    retainedTriangle({ id: "dynamic", geometryDirty: true }, F32),
    retainedTriangle({ id: "wire", wireframe: true }, F32),
    retainedTriangle({ id: "custom", customVertex: "void main() {}" }, F32),
    retainedTriangle({ id: "morph", computedMorph: { alpha: 0.5 } }, F32),
    retainedTriangle({ id: "mutable", vertices: Object.assign({}, retainedTriangle({}, F32).vertices, { immutable: false }) }, F32),
    retainedTriangle({ id: "revisionless", vertices: Object.assign({}, retainedTriangle({}, F32).vertices, { revision: null }) }, F32),
    retainedTriangle({ id: "reflected-scale", scaleX: -1 }, F32),
  ];
  for (const object of cases) {
    const bundle = renderBundle(api, object, 0);
    assert.equal(bundle.retainedMeshObjectCount, 0, object.id);
    assert.equal(bundle.worldBakedMeshObjectCount, 1, object.id);
    assert.equal(bundle.worldMeshPositions.length, 9, object.id);
  }

  const waterBundle = renderBundle(api, retainedTriangle({ id: "water-subject" }, F32), 0, [{ id: "pool" }]);
  assert.equal(waterBundle.retainedMeshObjectCount, 0);
  assert.equal(waterBundle.worldBakedMeshObjectCount, 1);

  const backendNeutral = renderBundle(api, retainedTriangle({ id: "backend-neutral" }, F32), 0, [], false);
  assert.equal(backendNeutral.retainedMeshObjectCount, 0);
  assert.equal(backendNeutral.worldBakedMeshObjectCount, 1);
  assert.equal(backendNeutral.worldMeshPositions.length, 9);
});

test("Scene3D immutable meshes complete missing attributes once and retain indexed geometry", () => {
  const { env, api } = loadFreshSceneAPI();
  const raw = {
    id: "untextured-moment", kind: "mesh", wireframe: false,
    vertices: {
      positions: [-1, 0, 0, 1, 0, 0, 1, 0, 2, -1, 0, 2],
      indices: [0, 2, 1, 0, 3, 2], immutable: true, revision: 1,
    },
  };
  const object = api.normalizeSceneObject(raw, 0);
  const again = api.normalizeSceneObject(raw, 0);
  assert.equal(again.vertices, object.vertices, "the completed snapshot is shared across normalization");
  assert.deepEqual(Array.from(object.vertices.normals), [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
  assert.deepEqual(Array.from(object.vertices.uvs), new Array(8).fill(0));
  assert.deepEqual(Array.from(object.vertices.tangents), [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
  const retained = renderBundle(api, object, 0);
  const baked = renderBundle(api, object, 0, [], false);
  assert.equal(retained.retainedMeshObjectCount, 1);
  assert.equal(retained.worldMeshPositions.length, 0);
  assert.deepEqual(Array.from(retained.meshObjects[0].vertices.indices!), raw.vertices.indices);
  assert.deepEqual(Array.from(baked.worldMeshUVs), new Array(12).fill(0), "CPU fallback keeps the same defaults");
  const mutable = api.normalizeSceneObject({ ...raw, vertices: { ...raw.vertices, immutable: false } }, 0);
  assert.equal(mutable.vertices.uvs.length, 0, "mutable geometry keeps the live baked fallback");
  raw.vertices.revision = 2;
  raw.vertices.positions[0] = -2;
  const revised = api.normalizeSceneObject(raw, 0);
  assert.notEqual(revised.vertices, object.vertices, "a new revision must rebuild the snapshot");
  assert.equal(revised.vertices.positions[0], -2);
});

test("Scene3D retains unindexed shadow casters with positive non-uniform scale", () => {
  const { env, api } = loadFreshSceneAPI();
  const object = retainedTriangle({
    id: "scaled-shadow-caster",
    castShadow: true,
    scaleX: 2,
    scaleY: 0.25,
    scaleZ: 1.5,
  }, vm.runInContext("Float32Array", env.context));
  const bundle = renderBundle(api, object, 0);

  assert.equal(bundle.retainedMeshObjectCount, 1);
  assert.equal(bundle.retainedMeshVertexCount, 3);
  assert.equal(bundle.worldBakedMeshObjectCount, 0);
  assert.equal(bundle.worldMeshPositions.length, 0);
  assert.equal(bundle.meshObjects[0].retainedGeometry, true);
  assert.equal(bundle.meshObjects[0].castShadow, true);
  assert.deepEqual(
    {
      minX: bundle.meshObjects[0].bounds.minX,
      minY: bundle.meshObjects[0].bounds.minY,
      maxX: bundle.meshObjects[0].bounds.maxX,
      maxY: bundle.meshObjects[0].bounds.maxY,
    },
    { minX: 0, minY: -0.25, maxX: 4, maxY: 0.25 },
  );
});

test("Scene3D retains a generated flattened sphere shadow caster end to end", () => {
  const { api } = loadFreshSceneAPI();
  const object = api.normalizeSceneObject({
    id: "board-socket",
    kind: "sphere",
    radius: 0.3,
    segments: 20,
    scale: { x: 1, y: 0.28, z: 1 },
    materialKind: "standard",
    color: "#071019",
    wireframe: false,
    castShadow: true,
    receiveShadow: true,
  }, 0, null);
  const bundle = renderBundle(api, object, 0);

  assert.equal(object.vertices.count, 1080, "20-segment sphere keeps its existing tessellation");
  assert.equal(object.vertices.tangents.length, object.vertices.count * 4, "primitive lowering completes tangent frames once");
  assert.equal(bundle.retainedMeshObjectCount, 1);
  assert.equal(bundle.retainedMeshVertexCount, object.vertices.count);
  assert.equal(bundle.worldBakedMeshObjectCount, 0);
  assert.equal(bundle.worldBakedMeshVertexCount, 0);
  assert.equal(bundle.worldMeshPositions.length, 0);
});

test("Scene3D world-baked non-uniform transforms use inverse-transpose normals and linear tangents", () => {
  const { env, api } = loadFreshSceneAPI();
  const object = obliqueTriangle({ scaleX: 2, scaleY: 3, scaleZ: 4 }, vm.runInContext("Float32Array", env.context));
  const bundle = renderBundle(api, object, 0, [], false);
  const mesh = bundle.meshObjects[0];
  const expectedNormal = normalized([1 / 2, 1 / 3, 1 / 4]);
  const expectedTangent = normalized([2, -3, 0]);

  assert.equal(bundle.retainedMeshObjectCount, 0);
  assert.equal(bundle.worldBakedMeshObjectCount, 1);
  assert.equal(mesh.viewCulled, false);
  assertVectorClose(vec3At(bundle.worldMeshPositions, 0), [2, -3, 0], "positive determinant keeps vertex 0");
  assertVectorClose(vec3At(bundle.worldMeshPositions, 1), [0, 3, -4], "positive determinant keeps vertex 1");
  assert.deepEqual(
    {
      minX: mesh.bounds.minX, minY: mesh.bounds.minY, minZ: mesh.bounds.minZ,
      maxX: mesh.bounds.maxX, maxY: mesh.bounds.maxY, maxZ: mesh.bounds.maxZ,
    },
    { minX: -2, minY: -3, minZ: -4, maxX: 2, maxY: 3, maxZ: 4 },
  );

  for (let vertex = 0; vertex < 3; vertex += 1) {
    const normal = vec3At(bundle.worldMeshNormals, vertex);
    const tangent = vec4At(bundle.worldMeshTangents, vertex);
    assertVectorClose(normal, expectedNormal, `normal ${vertex}`);
    assertVectorClose(tangent.slice(0, 3), expectedTangent, `tangent ${vertex}`);
    assert.ok(Math.abs(dot(normal, tangent)) <= 1e-5, `tangent ${vertex} must stay orthogonal`);
    assert.equal(tangent[3], 1);
  }
  const geometricNormal = normalized(cross(
    subtract(vec3At(bundle.worldMeshPositions, 1), vec3At(bundle.worldMeshPositions, 0)),
    subtract(vec3At(bundle.worldMeshPositions, 2), vec3At(bundle.worldMeshPositions, 0)),
  ));
  assert.ok(dot(geometricNormal, expectedNormal) > 0.99999, "CCW face and shading normal must agree");

  const hit = api.sceneRaycastPick(160, 90, 320, 180, bundle.camera, bundle);
  assert.ok(hit, "center ray must survive transformed AABB and triangle narrow phases");
  assert.equal(hit.triangleIndex, 0);
  assertVectorClose([hit.worldPosition.x, hit.worldPosition.y, hit.worldPosition.z], [0, 0, 0], "pick position");
  assertVectorClose([hit.uv.x, hit.uv.y], [1 / 3, 1 / 3], "pick UV");
});

test("Scene3D world-baked reflections preserve CCW faces and tangent-frame handedness", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const cases = [
    { id: "single-negative", scale: [-2, 3, 4], reversed: true, handedness: -1 },
    { id: "double-negative", scale: [-2, -3, 4], reversed: false, handedness: 1 },
    { id: "triple-negative", scale: [-2, -3, -4], reversed: true, handedness: -1 },
  ];
  const sourcePositions = [[1, -1, 0], [0, 1, -1], [-1, 0, 1]];

  for (const fixture of cases) {
    const [scaleX, scaleY, scaleZ] = fixture.scale;
    const object = obliqueTriangle({ id: fixture.id, scaleX, scaleY, scaleZ }, F32);
    const bundle = renderBundle(api, object, 0, [], false);
    const mesh = bundle.meshObjects[0];
    const expectedOrder = fixture.reversed ? [0, 2, 1] : [0, 1, 2];
    const expectedNormal = normalized([1 / scaleX, 1 / scaleY, 1 / scaleZ]);
    const expectedTangent = normalized([scaleX, -scaleY, 0]);

    assert.equal(bundle.retainedMeshObjectCount, 0, fixture.id);
    assert.equal(mesh.viewCulled, false, fixture.id);
    for (let vertex = 0; vertex < 3; vertex += 1) {
      const source = sourcePositions[expectedOrder[vertex]];
      assertVectorClose(
        vec3At(bundle.worldMeshPositions, vertex),
        [source[0] * scaleX, source[1] * scaleY, source[2] * scaleZ],
        `${fixture.id} position ${vertex}`,
      );
      const normal = vec3At(bundle.worldMeshNormals, vertex);
      const tangent = vec4At(bundle.worldMeshTangents, vertex);
      assertVectorClose(normal, expectedNormal, `${fixture.id} normal ${vertex}`);
      assertVectorClose(tangent.slice(0, 3), expectedTangent, `${fixture.id} tangent ${vertex}`);
      assert.ok(Math.abs(dot(normal, tangent)) <= 1e-5, `${fixture.id} tangent ${vertex} must stay orthogonal`);
      assert.equal(tangent[3], fixture.handedness, `${fixture.id} tangent handedness`);
    }
    assertVectorClose(
      Array.from(bundle.worldMeshUVs.slice(2, 4)),
      fixture.reversed ? [0, 0] : [0, 1],
      `${fixture.id} UV order follows position order`,
    );
    const geometricNormal = normalized(cross(
      subtract(vec3At(bundle.worldMeshPositions, 1), vec3At(bundle.worldMeshPositions, 0)),
      subtract(vec3At(bundle.worldMeshPositions, 2), vec3At(bundle.worldMeshPositions, 0)),
    ));
    assert.ok(dot(geometricNormal, expectedNormal) > 0.99999, `${fixture.id} must remain CCW/outward`);

    const hit = api.sceneRaycastPick(160, 90, 320, 180, bundle.camera, bundle);
    assert.ok(hit, `${fixture.id} remains pickable`);
    assert.equal(hit.triangleIndex, 0, fixture.id);
    assertVectorClose([hit.worldPosition.x, hit.worldPosition.y, hit.worldPosition.z], [0, 0, 0], `${fixture.id} pick`);
    assert.deepEqual(
      {
        minX: mesh.bounds.minX, minY: mesh.bounds.minY, minZ: mesh.bounds.minZ,
        maxX: mesh.bounds.maxX, maxY: mesh.bounds.maxY, maxZ: mesh.bounds.maxZ,
      },
      { minX: -2, minY: -3, minZ: -4, maxX: 2, maxY: 3, maxZ: 4 },
      `${fixture.id} bounds`,
    );
  }
});

test("Scene3D retained mesh CPU picking transforms local positions on demand", () => {
  const { env, api } = loadFreshSceneAPI();
  const object = retainedTriangle({ x: 0, spinZ: 0 }, vm.runInContext("Float32Array", env.context));
  const bundle = renderBundle(api, object, 0);
  const hit = api.sceneRaycastPick(160, 90, 320, 180, bundle.camera, bundle);

  assert.ok(hit, "center ray should hit retained local triangle");
  assert.equal(hit.object.retainedGeometry, true);
  assert.equal(hit.triangleIndex, 0);
  assert.ok(Math.abs(hit.worldPosition.z) < 1e-6);
});

test("Scene3D WebGL retained meshes upload static attributes once across animated frames", () => {
  const harness = createWebGLRendererForPost({ fresh: true });
  const api = harness.env.context.__gosx_scene3d_api;
  const object = retainedTriangle({}, vm.runInContext("Float32Array", harness.env.context));
  const gl = harness.canvas.getContext("webgl2");
  const viewport = { cssWidth: 320, cssHeight: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 };
  harness.env.document.body.appendChild(harness.canvas);

  harness.renderer.render(renderBundle(api, object, 0), viewport);
  const firstStaticUploads = gl.ops.filter((entry) => entry[0] === "bufferData" && entry[4] === gl.STATIC_DRAW).length;
  const firstModelUploads = gl.ops.filter((entry) => entry[0] === "uniformMatrix4fv" && entry[1] === "u_modelMatrix").length;
  harness.renderer.render(renderBundle(api, object, 1), viewport);
  const secondStaticUploads = gl.ops.filter((entry) => entry[0] === "bufferData" && entry[4] === gl.STATIC_DRAW).length;
  const secondModelUploads = gl.ops.filter((entry) => entry[0] === "uniformMatrix4fv" && entry[1] === "u_modelMatrix").length;

  assert.equal(secondStaticUploads, firstStaticUploads, "unchanged retained attributes must not re-upload");
  assert.ok(secondModelUploads > firstModelUploads, "animated retained draw must upload its compact model matrix");
  assert.equal((harness.canvas.parentNode as FakeElement).getAttribute("data-gosx-scene3d-retained-mesh-objects"), "1");

  object.vertices.positions[0] = -2;
  object.vertices.revision = 1;
  harness.renderer.render(renderBundle(api, object, 2), viewport);
  const dirtyStaticUploads = gl.ops.filter((entry) => entry[0] === "bufferData" && entry[4] === gl.STATIC_DRAW).length;
  assert.equal(
    dirtyStaticUploads,
    secondStaticUploads + firstStaticUploads,
    "explicit revision must refresh every retained attribute active in the linked program",
  );
  const dirtyStats = harness.renderer.diagnostics().retainedGeometry;
  assert.equal(dirtyStats.revisionInvalidations, 1);
  assert.equal(dirtyStats.cacheEntries, 1);
});

function worldUploadHarness(fresh = true) {
  const h = createWebGLRendererForPost({ fresh });
  const api = h.env.context.__gosx_scene3d_api;
  const object = retainedTriangle({ spinZ: 0,
    customVertex: "attribute vec3 a_position; uniform mat4 u_mvp; void main() { gl_Position = u_mvp * vec4(a_position, 1.0); }",
    customFragment: "precision mediump float; void main() { gl_FragColor = vec4(1.0); }",
  }, vm.runInContext("Float32Array", h.env.context));
  const gl = h.canvas.getContext("webgl2");
  const viewport = { cssWidth: 320, cssHeight: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 };
  h.env.document.body.appendChild(h.canvas);
  return { ...h, api, object, gl, draw: (b: object) => h.renderer.render(b, viewport) };
}

function worldShadowUploadHarness(fresh: boolean, worldBakedAttributeViews?: boolean) {
  const h = worldUploadHarness(fresh);
  h.object.castShadow = true;
  h.object.scaleX = 2;
  h.object.x = 0;
  h.object.parentMatrix = new (vm.runInContext("Float32Array", h.env.context))([
    -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ]);
  h.object.vertices.positions[2] = -1;
  h.object.vertices.positions[5] = 1;
  h.object.vertices.indices = new (vm.runInContext("Uint32Array", h.env.context))([2, 0, 1, 0, 2, 1]);
  const light = h.api.normalizeSceneLight({ id: "sun", kind: "directional", x: 4, y: 6, z: 8,
    intensity: 1, castShadow: true, shadowCascades: 2, shadowSize: 256 }, 0, null);
  // A small moving caster inside the first mesh's bounds redraws the maps
  // without changing their fit, as a landing ficha does among settled fichas.
  const other = retainedTriangle({ id: "moving-caster", x: 0, spinZ: 0,
    scaleX: 0.1, scaleY: 0.1, scaleZ: 0.1, castShadow: true },
    vm.runInContext("Float32Array", h.env.context));
  other.vertices.immutable = false;
  const draws: ShadowDraw[] = [];
  let positionBuffer: number, model: number[], lightMatrix: number[], winding = h.gl.CCW;
  const pointer = h.gl.vertexAttribPointer;
  h.gl.vertexAttribPointer = function(location, ...args) {
    if (location === 0) positionBuffer = this._boundArrayBuffer!.id;
    return pointer.call(this, location, ...args);
  };
  const matrix = h.gl.uniformMatrix4fv;
  h.gl.uniformMatrix4fv = function(location, transpose, value) {
    if (location!.name === "u_modelMatrix") model = Array.from(value);
    if (location!.name === "u_lightViewProjection") lightMatrix = Array.from(value);
    return matrix.call(this, location, transpose, value);
  };
  const frontFace = h.gl.frontFace;
  h.gl.frontFace = function(mode) { winding = mode; return frontFace.call(this, mode); };
  const drawArrays = h.gl.drawArrays;
  h.gl.drawArrays = function(mode, first, count) {
    if (count === 6 && /u_lightViewProjection\s*\*/.test(this.programShaderSources(this._activeProgram))) {
      draws.push({ count, positions: this.bufferUploads.get(positionBuffer)!.slice(0, count * 3),
        model, lightMatrix, winding, buffer: positionBuffer });
    }
    return drawArrays.call(this, mode, first, count);
  };
  return { ...h, draws, bundle(time: number) {
    other.z = (time % 4) * 0.1;
    return renderBundle(h.api, [h.object, other], time, [], true, [light], worldBakedAttributeViews);
  } };
}

for (const fresh of [true, false]) {
  test(`world-baked ${fresh ? "source" : "generated"} shadows reuse positions across cascades without changing geometry`, t => {
    const h = worldShadowUploadHarness(fresh); t.after(() => h.renderer.dispose());
    h.draw(h.bundle(0));
    const cold = h.draws.slice(); assert.equal(cold.length, 2);
    const warm = h.bundle(1), at = h.gl.ops.length;
    h.draw(warm);
    const cached = h.draws.slice(2); assert.equal(cached.length, 2);
    for (let i = 0; i < 2; i++) {
      assert.equal(cached[i].count, 6, "authored indices are expanded exactly once");
      for (const key of ["positions", "model", "lightMatrix", "winding"] as const) assert.deepEqual(cached[i][key], cold[i][key], key);
      assert.deepEqual(cached[i].positions, Array.from(warm.worldMeshPositions.subarray(0, 18)));
      assert.equal(cached[i].winding, h.gl.CCW, "mirrored world geometry already has corrected winding");
    }
    assert.equal(cached[0].buffer, cached[1].buffer, "cascades share one cached position buffer");
    assert.equal(h.gl.ops.slice(at).filter(op => op[0] === "bufferData" && op[2] === cached[0].buffer).length, 1);
    const next = h.gl.ops.length; h.draw(h.bundle(2));
    assert.equal(h.gl.ops.slice(next).filter(op => op[0] === "bufferData" && op[2] === cached[0].buffer).length, 0,
      "settled shadow and color passes upload no geometry again");
  });
}

for (const fresh of [true, false]) {
  test(`${fresh ? "source" : "generated"} world snapshots draw without copying settled geometry into frame streams`, t => {
    const h = worldShadowUploadHarness(fresh, true); t.after(() => h.renderer.dispose());
    const cold = h.bundle(0); h.draw(cold);
    const before = h.draws.slice();
    const warm = h.bundle(1), mesh = warm.meshObjects[0];
    for (const [key, stride] of [["Positions", 3], ["Normals", 3], ["UVs", 2], ["Tangents", 4]] as const) {
      assert.deepEqual(Array.from(mesh.vertices[key.toLowerCase() as Lowercase<typeof key>]), Array.from(cold["worldMesh" + key as `worldMesh${typeof key}`].subarray(0, 6 * stride)), key);
      assert.equal(warm["worldMesh" + key as `worldMesh${typeof key}`].length, 3 * stride, "only the moving caster occupies frame streams");
    }
    assert.equal(warm.worldMeshColors.length, 12, "settled color tuples are not rebuilt");
    assert.equal(warm.worldMeshVertexCount + warm.retainedMeshVertexCount,
      cold.worldMeshVertexCount + cold.retainedMeshVertexCount, "geometry accounting includes direct world snapshots");
    assert.equal(mesh.directVertices, true);
    assert.equal(mesh.vertexOffset, 0);
    assert.deepEqual(Array.from(mesh.modelMatrix!), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    h.draw(warm);
    for (let i = 0; i < 2; i++) for (const key of ["positions", "model", "lightMatrix", "winding"] as const) {
      assert.deepEqual(h.draws[i + 2][key], before[i][key], key);
    }
    const next = h.bundle(2);
    assert.equal(next.meshObjects[0].vertices, mesh.vertices, "later frames reuse the immutable snapshot");
    h.draw(next);
    const at = h.gl.ops.length; h.draw(h.bundle(3));
    assert.equal(h.gl.ops.slice(at).filter(op => op[0] === "bufferData" && op[4] === h.gl.STATIC_DRAW).length, 0);
    h.object.color = "#804020";
    const appearance = h.bundle(4);
    assert.equal(appearance.meshObjects[0].vertices, mesh.vertices);
    assert.equal(appearance.materials[appearance.meshObjects[0].materialIndex].color, "#804020");
    h.object.x += 1;
    const moved = h.bundle(5); h.draw(moved);
    assert.equal(moved.meshObjects[0].directVertices, undefined, "a changing pose keeps the streaming path");
    assert.deepEqual(Array.from(mesh.vertices.positions), before[0].positions, "held frames retain their old world geometry");
    assert.equal(mesh._worldBakedUpload!.resident, false);
    h.draw(warm);
    for (let i = 0; i < 2; i++) for (const key of ["positions", "model", "lightMatrix", "winding"] as const) {
      assert.deepEqual(h.draws.at(-2 + i)![key], before[i][key], key);
    }
    assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, 0, "expired held frames stream instead of retaining GPU buffers");
  });
}

test("world snapshot views preserve custom attribute fallback", t => {
  const h = worldUploadHarness(); t.after(() => h.renderer.dispose());
  h.object.vertices.attributes = { a_weight: { itemSize: 1, array: new Float32Array([1, 2, 3]) } };
  renderBundle(h.api, h.object, 0, [], true, [], true);
  const warm = renderBundle(h.api, h.object, 1, [], true, [], true);
  assert.equal(warm.meshObjects[0].directVertices, undefined);
  assert.equal(warm.meshObjects[0].vertices.attributes, h.object.vertices.attributes);
  assert.equal(warm.worldMeshPositions.length, 9);
});

test("moving and mutable world casters keep their current shadow geometry", t => {
  const h = worldShadowUploadHarness(true); t.after(() => h.renderer.dispose());
  h.draw(h.bundle(0)); h.draw(h.bundle(1));
  h.object.x += 1;
  const moved = h.bundle(2); assert.equal(moved.meshObjects[0]._worldBakedUpload, undefined);
  h.draw(moved);
  assert.deepEqual(h.draws.at(-1)!.positions, Array.from(moved.worldMeshPositions.subarray(0, 18)));
  assert.notDeepEqual(h.draws.at(-1)!.positions, h.draws[0].positions);
  h.object.vertices.immutable = false; h.object.vertices.positions[0] -= 0.5;
  const mutable = h.bundle(3); h.draw(mutable);
  assert.deepEqual(h.draws.at(-1)!.positions, Array.from(mutable.worldMeshPositions.subarray(0, 18)));
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, 0);
});

test("expired world snapshots preserve held-frame shadow geometry through streaming", t => {
  const h = worldShadowUploadHarness(true); t.after(() => h.renderer.dispose());
  h.bundle(0); const held = h.bundle(1); h.draw(held);
  const before = h.draws.slice();
  h.draw(h.bundle(2));
  for (let frame = 0; frame < 10; frame++) renderBundle(h.api, [], frame);
  assert.equal(held.meshObjects[0]._worldBakedUpload!.resident, false);
  const at = h.draws.length;
  h.draw(held);
  for (let i = 0; i < 2; i++) for (const key of ["positions", "model", "lightMatrix", "winding"] as const) {
    assert.deepEqual(h.draws[i + at][key], before[i][key], key);
  }
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, 0);
});

test("world-baked WebGL attributes upload once, stay private, and refresh on pose/revision edits", t => {
  const h = worldUploadHarness(); t.after(() => h.renderer.dispose());
  const U32 = vm.runInContext("Uint32Array", h.env.context);
  h.object.vertices.indices = new U32([2, 0, 1]);
  const cold = renderBundle(h.api, h.object, 0);
  assert.equal(cold.meshObjects[0]._worldBakedUpload, undefined, "the first pose streams normally");
  h.draw(cold);
  const first = renderBundle(h.api, h.object, 1);
  const mesh = first.meshObjects[0], upload = mesh._worldBakedUpload;
  assert.equal(mesh.directVertices, undefined, "authored shader world-space semantics stay unchanged");
  assert.ok(upload && upload.resident);
  assert.equal(Object.keys(mesh).includes("_worldBakedUpload"), false);
  assert.equal(JSON.stringify(first).includes("_worldBakedUpload"), false);
  const at = h.gl.ops.length;
  h.draw(first);
  const staticOps = h.gl.ops.slice(at).filter((op): op is BufferDataOp => op[0] === "bufferData" && op[4] === h.gl.STATIC_DRAW);
  assert.ok(staticOps.length > 0);
  assert.ok(staticOps.some(op => JSON.stringify(h.gl.bufferUploads.get(op[2]!)) === JSON.stringify(Array.from(first.worldMeshPositions))),
    "the uploaded indexed triangle soup matches the ordinary world-space stream exactly");
  const initial = h.renderer.diagnostics().retainedGeometry;
  for (let frame = 2; frame < 15; frame++) h.draw(renderBundle(h.api, h.object, frame));
  assert.equal(h.renderer.diagnostics().retainedGeometry.uploadCalls, initial.uploadCalls);
  h.object.color = "#804020";
  h.draw(renderBundle(h.api, h.object, 15));
  assert.equal(h.renderer.diagnostics().retainedGeometry.uploadCalls, initial.uploadCalls, "appearance edits keep geometry buffers warm");
  const priorPosition = first.worldMeshPositions[0];
  h.object.x += 1;
  h.draw(renderBundle(h.api, h.object, 16));
  assert.equal(upload.resident, false, "an obsolete pose cannot retain upload eligibility");
  assert.equal(first.worldMeshPositions[0], priorPosition, "held frame storage remains independent");
  const moving = h.renderer.diagnostics().retainedGeometry;
  assert.equal(moving.uploadCalls, initial.uploadCalls, "a moving frame does not allocate retained buffers");
  assert.equal(moving.liveBytes, 0);
  h.draw(renderBundle(h.api, h.object, 17));
  const moved = h.renderer.diagnostics().retainedGeometry;
  assert.ok(moved.uploadCalls > initial.uploadCalls);
  assert.ok(moved.retirements > initial.retirements);
  assert.equal(moved.liveBytes, initial.liveBytes, "old GPU attributes retire in the next submitted frame");
  h.object.vertices.positions[0] -= 0.25;
  h.object.vertices.revision!++;
  h.draw(renderBundle(h.api, h.object, 18));
  assert.equal(h.renderer.diagnostics().retainedGeometry.uploadCalls, moved.uploadCalls);
  h.draw(renderBundle(h.api, h.object, 19));
  assert.ok(h.renderer.diagnostics().retainedGeometry.uploadCalls > moved.uploadCalls);
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, initial.liveBytes);
});

test("continuously moving world meshes keep streaming until their pose settles", t => {
  const h = worldUploadHarness(); t.after(() => h.renderer.dispose());
  for (let frame = 0; frame < 12; frame++) {
    h.object.x += 0.1;
    const bundle = renderBundle(h.api, h.object, frame);
    assert.equal(bundle.meshObjects[0]._worldBakedUpload, undefined);
    h.draw(bundle);
    assert.equal(h.renderer.diagnostics().retainedGeometry.uploadCalls, 0);
  }
  h.draw(renderBundle(h.api, h.object, 12));
  assert.ok(h.renderer.diagnostics().retainedGeometry.uploadCalls > 0, "the settled pose becomes reusable");
});

test("mutable world-baked geometry keeps streaming current attributes", t => {
  const h = worldUploadHarness(); t.after(() => h.renderer.dispose());
  h.object.vertices.immutable = false;
  const first = renderBundle(h.api, h.object, 0);
  assert.equal(first.meshObjects[0]._worldBakedUpload, undefined);
  h.draw(first);
  const initial = h.gl.ops.filter(op => op[0] === "bufferData" && op[4] === h.gl.DYNAMIC_DRAW).length;
  h.object.vertices.positions[0] -= 1;
  const next = renderBundle(h.api, h.object, 1); h.draw(next);
  assert.notEqual(next.worldMeshPositions[0], first.worldMeshPositions[0]);
  assert.ok(h.gl.ops.filter(op => op[0] === "bufferData" && op[4] === h.gl.DYNAMIC_DRAW).length > initial);
  assert.equal(h.renderer.diagnostics().retainedGeometry.cacheEntries, 0);
});

test("evicted world snapshots fall back safely when a held frame is rendered again", t => {
  const h = worldUploadHarness(); t.after(() => h.renderer.dispose());
  renderBundle(h.api, h.object, 0);
  const held = renderBundle(h.api, h.object, 1); h.draw(held);
  const upload = held.meshObjects[0]._worldBakedUpload!;
  const initial = h.renderer.diagnostics().retainedGeometry.uploadCalls;
  for (let frame = 0; frame < 10; frame++) renderBundle(h.api, [], frame);
  assert.equal(upload.resident, false);
  const start = h.gl.ops.length;
  h.draw(held);
  assert.equal(h.renderer.diagnostics().retainedGeometry.uploadCalls, initial, "an evicted snapshot uses ordinary streaming");
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, 0);
  assert.ok(h.gl.ops.slice(start).some(op => op[0] === "bufferData" && op[4] === h.gl.DYNAMIC_DRAW &&
    JSON.stringify(h.gl.bufferUploads.get(op[2]!)) === JSON.stringify(Array.from(held.worldMeshPositions))));
});

for (const fixture of [
  { label: "source", fresh: true },
  { label: "generated", fresh: false },
]) {
  test(`Scene3D WebGL ${fixture.label} publishes retained/planner telemetry only when values change and keeps mounts isolated`, () => {
    const harness = createWebGLRendererForPost({ fresh: fixture.fresh });
    const api = harness.env.context.__gosx_scene3d_api;
    const F32 = vm.runInContext("Float32Array", harness.env.context);
    const viewport = { cssWidth: 320, cssHeight: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 };
    const mountA = harness.env.document.createElement("section");
    const mountB = harness.env.document.createElement("section");
    mountA.appendChild(harness.canvas);
    harness.env.document.body.appendChild(mountA);
    const secondCanvas = harness.env.document.createElement("canvas");
    secondCanvas.width = 320;
    secondCanvas.height = 180;
    mountB.appendChild(secondCanvas);
    harness.env.document.body.appendChild(mountB);
    const backend = api.sceneBackendRegistry.select({
      webgl: true, webgl2: true, webgpu: false, canvas: false, canvas2d: false,
    });
    const secondRenderer = backend.create(secondCanvas, { background: "#000000" }, { tier: "full" });

    const writes: string[][] = [];
    const originalSetAttribute = mountA.setAttribute;
    mountA.setAttribute = function(name, value) {
      writes.push([name, String(value)]);
      return originalSetAttribute.call(this, name, value);
    };
    const retainedBundle = renderBundle(api, retainedTriangle({}, F32), 0);
    harness.renderer.render(retainedBundle, viewport);
    const firstHits = Number(mountA.getAttribute("data-gosx-scene3d-retained-cache-hits"));

    // A second mount performs one full vertex scan. Renderer A's next retained
    // plan still publishes its own zero delta, not the module-global total.
    secondRenderer.render(renderBundle(api, retainedTriangle({ id: "world-baked" }, F32), 0, [], false), viewport);
    harness.renderer.render(retainedBundle, viewport);

    const writesFor = (name: string) => writes.filter((entry) => entry[0] === name);
    assert.equal(mountA.getAttribute("data-gosx-scene3d-planner-full-vertex-hash-scans"), "0");
    assert.equal(mountB.getAttribute("data-gosx-scene3d-planner-full-vertex-hash-scans"), "1");
    assert.equal(
      writesFor("data-gosx-scene3d-planner-full-vertex-hash-scans").length,
      1,
      "unchanged per-mount planner telemetry must not rewrite the DOM",
    );
    assert.equal(
      writesFor("data-gosx-scene3d-retained-mesh-objects").length,
      1,
      "unchanged retained counts must not rewrite the DOM",
    );
    assert.ok(Number(mountA.getAttribute("data-gosx-scene3d-retained-cache-hits")) > firstHits);
    assert.equal(
      writesFor("data-gosx-scene3d-retained-cache-hits").length,
      2,
      "changed retained telemetry must publish its new value",
    );

    harness.renderer.dispose();
    secondRenderer.dispose();
  });
}

test("Scene3D WebGL retained caches are renderer-scoped and sweep replaced geometry", () => {
  const harness = createWebGLRendererForPost({ fresh: true });
  const api = harness.env.context.__gosx_scene3d_api;
  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const object = retainedTriangle({}, F32);
  const viewport = { cssWidth: 320, cssHeight: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 };
  const secondCanvas = harness.env.document.createElement("canvas");
  secondCanvas.width = 320;
  secondCanvas.height = 180;
  const backend = api.sceneBackendRegistry.select({ webgl: true, webgl2: true, webgpu: false, canvas: false, canvas2d: false });
  const secondRenderer = backend.create(secondCanvas, { background: "#000000" }, { tier: "full" });

  harness.renderer.render(renderBundle(api, object, 0), viewport);
  secondRenderer.render(renderBundle(api, object, 0), viewport);
  const firstRendererAllocations = harness.renderer.diagnostics().retainedGeometry.allocations;
  assert.ok(firstRendererAllocations >= 3);
  assert.equal(secondRenderer.diagnostics().retainedGeometry.allocations, firstRendererAllocations);
  assert.equal(Object.keys(object.vertices).some((key) => key === "_pbrAttributeBuffers"), false);

  harness.renderer.dispose();
  const beforeSecond = secondRenderer.diagnostics().retainedGeometry;
  secondRenderer.render(renderBundle(api, object, 1), viewport);
  const afterSecond = secondRenderer.diagnostics().retainedGeometry;
  assert.equal(afterSecond.uploadCalls, beforeSecond.uploadCalls, "disposing renderer A must not invalidate renderer B");

  const replacement = retainedTriangle({ id: "replacement" }, F32);
  secondRenderer.render(renderBundle(api, replacement, 2), viewport);
  const replaced = secondRenderer.diagnostics().retainedGeometry;
  assert.equal(replaced.cacheEntries, 1);
  assert.equal(replaced.liveBytes, afterSecond.liveBytes);
  assert.ok(replaced.retirements >= firstRendererAllocations);
  secondRenderer.dispose();
});

for (const fixture of [
  { label: "source", fresh: true },
  { label: "generated", fresh: false },
]) {
test(`Scene3D WebGPU ${fixture.label} retained meshes share materials independently of geometry`, async () => {
  const harness = await createBoardWebGPUHarness({ fresh: fixture.fresh });
  harness.env.context.__gosx_scene3d_webgpu_render_bundles = false;
  const api = harness.env.context.__gosx_scene3d_api;
  const object = retainedTriangle({}, vm.runInContext("Float32Array", harness.env.context));
  const viewport = { cssWidth: 640, cssHeight: 480, pixelWidth: 640, pixelHeight: 480, pixelRatio: 1 };

  harness.renderer.render(renderBundle(api, object, 0), viewport);
  const firstMaterialBuffer = latestPBRMaterialBuffer(harness.fake);
  assert.ok(firstMaterialBuffer, "retained draw must allocate a material uniform buffer");
  const firstWrites = harness.fake.state.writeBufferCalls.length;
  const firstRetainedStats = harness.renderer.diagnostics().retainedGeometry;
  assert.equal(firstRetainedStats.allocations, 4, "first frame must create every retained attribute buffer");
  assert.equal(firstRetainedStats.uploadCalls, 4);
  assert.equal(Object.keys(object.vertices).some((key) => key.includes("WGPURetained")), false, "GPU handles must not leak onto public vertices");
  harness.renderer.render(renderBundle(api, object, 1), viewport);
  const secondWrites = harness.fake.state.writeBufferCalls.slice(firstWrites);
  const secondRetainedStats = harness.renderer.diagnostics().retainedGeometry;
  assert.equal(secondRetainedStats.uploadCalls, firstRetainedStats.uploadCalls, "second frame must not upload retained vertex arrays");
  assert.ok(secondRetainedStats.hits >= firstRetainedStats.hits + 4);
  assert.equal(secondWrites.some(call => call.buffer === firstMaterialBuffer), false,
    "steady frames reuse packed material fields");
  const arena = harness.fake.state.bindGroups.flatMap(group => group.desc.entries || [])
    .find(entry => entry.binding === 19 && entry.resource && entry.resource.buffer && entry.resource.size! > 0)?.resource.buffer;
  assert.ok(arena && secondWrites.some(call => call.buffer === arena), "model transforms upload through the frame arena");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-retained-mesh-objects"), "1");

  object.vertices.positions[0] = -2;
  object.vertices.revision = 1;
  harness.renderer.render(renderBundle(api, object, 2), viewport);
  const revisedMaterialBuffer = latestPBRMaterialBuffer(harness.fake)!;
  const dirtyRetainedStats = harness.renderer.diagnostics().retainedGeometry;
  assert.notEqual(firstMaterialBuffer.destroyed, true, "geometry revision preserves the shared material");
  assert.equal(revisedMaterialBuffer, firstMaterialBuffer);
  assert.notEqual(revisedMaterialBuffer.destroyed, true);
  assert.equal(dirtyRetainedStats.uploadCalls, secondRetainedStats.uploadCalls + 4, "explicit revision must refresh all retained GPU attributes");
  assert.equal(dirtyRetainedStats.revisionInvalidations, 1);

  const replacement = retainedTriangle({ id: "wgpu-replacement" }, vm.runInContext("Float32Array", harness.env.context));
  harness.renderer.render(renderBundle(api, replacement, 3), viewport);
  const replacementMaterialBuffer = latestPBRMaterialBuffer(harness.fake)!;
  const replacedStats = harness.renderer.diagnostics().retainedGeometry;
  assert.notEqual(revisedMaterialBuffer.destroyed, true, "object replacement preserves the shared material");
  assert.equal(replacementMaterialBuffer, revisedMaterialBuffer);
  assert.equal(replacedStats.cacheEntries, 1);
  assert.equal(replacedStats.liveBytes, dirtyRetainedStats.liveBytes);
  assert.ok(replacedStats.retirements >= dirtyRetainedStats.retirements + 4);

  harness.renderer.render(renderBundle(api, replacement, 4, [], false), viewport);
  const retiredStats = harness.renderer.diagnostics().retainedGeometry;
  assert.notEqual(replacementMaterialBuffer.destroyed, true, "world-baked geometry also uses the shared material");
  assert.equal(retiredStats.cacheEntries, 0);
  assert.equal(retiredStats.liveBytes, 0);
  const empty = renderBundle(api, replacement, 5); empty.materials = []; empty.meshObjects = [];
  harness.renderer.render(empty, viewport);
  assert.equal(replacementMaterialBuffer.destroyed, true, "removing the last material retires its uniform");
});
}

for (const fresh of [true, false]) {
  test(`Scene3D WebGPU ${fresh ? 'source' : 'generated'} mixed meshes preserve baked vertex uploads`, async () => {
    const harness = await createBoardWebGPUHarness({ fresh });
    harness.env.context.__gosx_scene3d_webgpu_render_bundles = false;
    const api = harness.env.context.__gosx_scene3d_api;
    const F32 = vm.runInContext('Float32Array', harness.env.context);
    const retained = retainedTriangle({ id: 'large-retained' }, F32);
    for (const key of ['positions', 'normals', 'uvs', 'tangents'] as const) {
      retained.vertices[key] = new F32(Array.from(retained.vertices[key]).concat(...Array(3).fill(Array.from(retained.vertices[key]))));
    }
    retained.vertices.count = 12;
    const baked = retainedTriangle({ id: 'small-baked', x: -2, spinZ: 0 }, F32);
    baked.vertices.immutable = false;
    baked.vertices.revision = null;
    const viewport = { cssWidth: 640, cssHeight: 480, pixelWidth: 640, pixelHeight: 480, pixelRatio: 1 };
    for (const objects of [[retained, baked], [baked, retained]]) {
      const bundle = renderBundle(api, objects, 0);
      assert.equal(bundle.retainedMeshObjectCount, 1);
      assert.equal(bundle.worldBakedMeshObjectCount, 1);
      assert.ok(bundle.meshObjects.find((o) => o.retainedGeometry)!.vertexCount > bundle.worldMeshVertexCount);
      const start = harness.fake.state.renderPasses.length;
      harness.renderer.render(bundle, viewport);
      const bindings = harness.fake.state.renderPasses.slice(start).flatMap(pass => pass.vertexBuffers);
      for (const [slot, values] of [bundle.worldMeshPositions, bundle.worldMeshNormals, bundle.worldMeshUVs, bundle.worldMeshTangents].entries()) {
        const binding = bindings.find(b => b.slot === slot && (b.offset || 0) === 0 && (b.size ?? b.buffer.size) === values.byteLength);
        assert.ok(binding, `baked attribute slot ${slot} must be bound`);
        const write = harness.fake.state.writeBufferCalls.filter(w => w.buffer === binding.buffer).at(-1);
        const data = write ? write.data as GPUUpload : new Float32Array(binding.buffer.getMappedRange!()!);
        assert.deepEqual(Array.from(data), Array.from(values), `slot ${slot} must upload authored baked values, without retained-mesh padding/defaults`);
      }
    }
    harness.renderer.dispose();
  });
}

test("Scene3D keeps a skinned mesh's shadow-casting flag in the draw bundle", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const skinned = (castShadow: boolean) => {
    const object = retainedTriangle({ id: "skinned-" + castShadow, castShadow }, F32);
    object.vertices = {
      ...object.vertices,
      joints: new F32([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    };
    object.skin = { jointMatrices: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
    return renderBundle(api, object, 0).meshObjects[0];
  };
  assert.equal(skinned(true).castShadow, true, "a skinned caster reaches the shadow passes");
  assert.equal(skinned(false).castShadow, false, "a skinned mesh that does not cast stays out of them");
});

test("Scene3D never frustum-culls a skinned shadow caster, so players just off screen still cast", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const farOff = { z: 50, castShadow: true }; // behind the camera at z 6, which looks down -z
  const plain = renderBundle(api, retainedTriangle({ id: "far-plain", ...farOff }, F32), 0).meshObjects[0];
  const skinned = retainedTriangle({ id: "far-skinned", ...farOff }, F32);
  skinned.vertices = {
    ...skinned.vertices,
    joints: new F32(12),
    weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  skinned.skin = { jointMatrices: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
  const record = renderBundle(api, skinned, 0).meshObjects[0];
  assert.equal(plain.viewCulled, true, "the control: an ordinary mesh behind the camera is culled from the camera view");
  assert.equal(record.viewCulled, false, "a skinned mesh is not, so the shadow passes can still draw it");
  assert.equal(record.castShadow, true);
});

test("Scene3D retains a skinned morph mesh whose snapshot is revisioned, and no other morph mesh", () => {
  const { env, api } = loadFreshSceneAPI();
  const F32 = vm.runInContext("Float32Array", env.context);
  const morphed = (skinnedEntry: boolean) => {
    const object = retainedTriangle({ id: "morphed-" + skinnedEntry }, F32);
    object.vertices = { ...object.vertices, joints: new F32(12), weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]) };
    object.skin = { jointMatrices: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) };
    object._morphAnim = { skinned: skinnedEntry };
    return renderBundle(api, object, 0).meshObjects[0];
  };
  assert.equal(morphed(true).retainedGeometry, true, "the skinned fold bumps the revision, so the mesh is a retained snapshot");
  assert.equal(morphed(false).retainedGeometry, false, "a rigid morph changes its streams every pose and stays live");
});

test("Scene3D publishes the planner's live counters on window.__gosx_scene3d_counters", () => {
  const { env, api } = loadFreshSceneAPI();
  const before = vm.runInContext("window.__gosx_scene3d_counters.planner.cssRecordHashes", env.context);
  assert.equal(typeof before, "number");
  renderBundle(api, retainedTriangle({ id: "counted" }, vm.runInContext("Float32Array", env.context)), 0);
  const planner = vm.runInContext("window.__gosx_scene3d_counters.planner", env.context);
  assert.equal(typeof planner.plans, "number");
  assert.equal(typeof planner.fullVertexHashScans, "number");
});

test("Scene3D generated solids share one immutable stream per shape within a scene", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const gl = h.canvas.getContext("webgl2");
  const viewport = { cssWidth: 320, cssHeight: 180, width: 320, height: 180 };
  const light = { kind: "directional", color: "#ffffff", intensity: 1, x: 0, y: 5, z: 3,
    directionX: -0.4, directionY: -1, directionZ: -0.3, castShadow: true, shadowSize: 256 };
  const objects = Array.from({ length: 6 }, (_, i) => ({
    id: "tile-" + i, kind: "box", material: "standard", wireframe: false, size: 0.7,
    x: i - 2, rotationY: i * 0.08, pickable: true, castShadow: true,
    color: i < 4 ? "#9ad597" : "#896431",
  }));
  try {
    const state = api.createSceneState({ scene: { objects } });
    const items = api.sceneStateObjectsWithMaterials(state);
    const bundle = renderBundle(api, items, 0, [], true, [light], false);
    const batches = bundle.instancedMeshes;
    assert.equal(bundle.meshObjects.length, 0);
    assert.equal(batches.length, 2);
    assert.equal(new Set(Array.from(batches, (m) => m.vertices)).size, 1);
    assert.equal(batches[0].transforms[12], -2);
    assert.equal(batches[1].transforms[16 + 12], 3);
    assert.equal(api.sceneRaycastPick(160, 90, 320, 180, bundle.camera, bundle).object.id, "tile-2");
    h.renderer.render(bundle, viewport);
    const counts = (start: number) => gl.ops.slice(start)
      .filter((op) => op[0] === "drawArraysInstanced" && op[3] === 36)
      .map((op) => op[4]).sort();
    assert.deepEqual(counts(0), [2, 2, 4, 4], "two materials each draw a color and a shadow batch");

    const start = gl.ops.length;
    items[2].x = 4;
    items[2].color = "#896431";
    const edited = renderBundle(api, items, 1, [], true, [], false);
    const moved = Array.from(edited.instancedMeshes).find((m) => Array.from(m.sourceObjectIds).includes("tile-2"))!;
    assert.equal(moved.transforms[Array.from(moved.sourceObjectIds).indexOf("tile-2") * 16 + 12], 4);
    assert.ok(!api.sceneRaycastPick(160, 90, 320, 180, edited.camera, edited));
    h.renderer.render(edited, viewport);
    assert.deepEqual(counts(start), [3, 3], "a changed material rejoins the right batch; its old batch closes the gap");
    assert.notEqual(api.sceneStateObjects(api.createSceneState({ scene: { objects } }))[0].vertices, items[0].vertices);
  } finally {
    h.renderer.dispose();
  }
});

test("Scene3D solid mesh reuse distinguishes dimensions and tessellation", () => {
  const { api } = loadFreshSceneAPI();
  const objects = [
    { kind: "cube", height: 1 }, { kind: "cube", height: 2 },
    { kind: "sphere", segments: 10 }, { kind: "sphere", segments: 14 },
    { kind: "plane", depth: 1 }, { kind: "plane", depth: 4 },
    { kind: "torus", tube: 0.2 }, { kind: "torus", tube: 0.3 },
    { kind: "cylinder", radiusTop: 0.1 }, { kind: "cylinder", radiusTop: 0.2 },
    { kind: "cone", radiusBottom: 0.1 }, { kind: "cone", radiusBottom: 0.2 },
    { kind: "pyramid", width: 1 }, { kind: "pyramid", width: 2 },
    { kind: "torusknot", radialSegments: 8 }, { kind: "torusknot", radialSegments: 12 },
  ].map((obj, i) => ({ ...obj, id: "primitive-" + i, material: "standard", wireframe: false }));
  const state = api.createSceneState({ scene: { objects } });
  const vertices = api.sceneStateObjects(state).map((m: {vertices: unknown}) => m.vertices);
  assert.equal(vertices.length, objects.length);
  assert.ok(vertices.every(Boolean));
  assert.equal(new Set(vertices).size, objects.length);
});
