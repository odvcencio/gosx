"use strict";

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const vm = require("node:vm");
const {
  bootstrapRuntimeSource, createContext, freshFeatureBundleSource,
  createWebGLRendererForPost, runScript, flushAsyncWork, buildMinimalGLBBytes, FakeWebGLContext,
} = require("./runtime-test-harness.ts");

type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;
type RuntimeTestOptions = import("./runtime-test-harness.ts").RuntimeTestOptions;
type WebGLHarnessOptions = import("./runtime-test-harness.ts").WebGLHarnessOptions;
type FakeWebGLContext = import("./runtime-test-harness.ts").FakeWebGLContext;
type Bounds = import("./runtime-test-harness.ts").Bounds;
type SceneBuiltBundle<Mesh extends SceneMeshRecord> = import("./runtime-test-harness.ts").SceneBuiltBundle<Mesh>;
type SceneBundleCamera = import("./runtime-test-harness.ts").SceneBundleCamera;
type SceneBundleRecord = import("./runtime-test-harness.ts").SceneBundleRecord;
type SceneBundleStream = import("./runtime-test-harness.ts").SceneBundleStream;
type SceneDrawBundle = import("./runtime-test-harness.ts").SceneDrawBundle;
type SceneMeshObject = import("./runtime-test-harness.ts").SceneMeshObject;
type SceneMeshRecord = import("./runtime-test-harness.ts").SceneMeshRecord;
type SceneMeshVertices = import("./runtime-test-harness.ts").SceneMeshVertices;
type SceneState = import("./runtime-test-harness.ts").SceneState;

// The tests make more arrays with the constructor of the page's own Float32Array.
type Floats = Float32Array & { constructor: Float32ArrayConstructor };

interface MeshVertices extends SceneMeshVertices { _rigidPool?: boolean }

// An object of the scene state that a model or a test put there.
interface MeshObject {
  id: string; color: string; visible: boolean; pickable: boolean; selected?: boolean;
  interactive?: boolean; interactiveOrder?: number; label?: string;
  vertices: MeshVertices;
  parentMatrix: Float32Array;
  customUniforms?: Record<string, number[]>;
  planarReflection?: boolean;
  _rigidMaterialProfileStable?: boolean; _rigidSharedAppearance?: boolean;
}

// The fields that the tests change on a mesh with its own shader.
interface AuthoredMesh {
  id: string; color: string; wireframe: boolean;
  x: number; y: number; z: number;
  rotationX: number; rotationY: number; rotationZ: number;
  scaleX: number; scaleY: number; scaleZ: number;
  parentMatrix?: Float32Array;
  blendMode?: string; opacity?: number; customUniforms?: Record<string, number>;
  geometryDirty?: boolean;
  vertices: MeshVertices;
}

// A mesh record that a test writes for the renderer.
interface DrawRecord extends SceneMeshObject {
  id: string;
  vertices: MeshVertices;
  modelMatrix: Float32Array;
  bounds?: Bounds;
}

// A mesh record that the bundle builder makes.
interface MeshRecord extends SceneMeshRecord {
  vertices: MeshVertices;
  planarReflection: boolean;
  // Equal imported meshes share one record, with a matrix and the bounds of each.
  _rigidImportedBatch?: boolean; instanceMatrices?: Float32Array[]; instanceBounds?: Bounds[];
}

interface MeshBundle extends Omit<SceneBuiltBundle<MeshRecord>, SceneBundleStream | "materials">, Record<SceneBundleStream, Floats> {
  materials: (SceneBundleRecord & { customUniforms: Record<string, number>; shaderData: number[] })[];
  plannerTelemetry: { fullVertexHashScans: number };
}

type InstanceDeclaration = { id: string; x?: number; scaleX?: number };
type ModelDeclaration = {
  id: string; src: string; x?: number;
  materialOverride?: { color: string }; animation?: string; _live?: { event: string }[];
};

interface HydratedState extends Omit<SceneState, "objects" | "_hydratedModelRecords"> {
  objects: Map<string, MeshObject>;
  models: ModelDeclaration[];
  instancedGLBMeshes: { instances: InstanceDeclaration[] }[];
  _hydratedModelRecords: {
    objects: string[];
    staticModels: Map<string, { objects: MeshObject[] }>;
    rigidInstances: Map<string, { objects: MeshObject[] }>;
    rigidInstancesByID: Map<string, object>;
  };
  _modelHydrationGeneration: number;
  _modelTextureVariantScope?: { key: string };
  _modelOwner?: () => boolean;
}

// How often the bake called each attribute helper.
type HelperCounts = Record<"normalInto" | "worldNormalInto" | "uvInto" | "tangentInto" | "worldTangentInto" | "normalizeInto", number>;

type BundleCapabilities = { retainedGeometry: boolean; rigidImportedBatches?: boolean; objectBatches?: boolean };

function importedMeshRuntime(options: RuntimeTestOptions = {}) {
  const env = createContext(options);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  const source = freshFeatureBundleSource("scene3d").replace(
    "window.__gosx_scene3d_available = true;",
    "window.__meshTest = { countVertexCopies: function() { const original=sceneNormalizeMeshVertexData; let count=0; sceneNormalizeMeshVertexData=function(value) { if(value && value.positions && value.positions.length) count++; return original(value); }; return function(){return count;}; }, countVertexTransforms: function() { const original=sceneModelTransformMeshFloats; let count=0; sceneModelTransformMeshFloats=function(...args) { count++; return original(...args); }; return function(){return count;}; }, countStages: () => sceneModelHydrationAPI().countStages(), countMembershipWork: function() { const expand=sceneInstancedGLBModelsFromBatches, clone=sceneCloneHydrationModel, key=sceneRigidInstanceHydrationKey; let expansions=0, clones=0, keyIDs=[]; sceneInstancedGLBModelsFromBatches=function(...args){expansions++;return expand(...args);}; sceneCloneHydrationModel=function(...args){clones++;return clone(...args);}; window.__meshTest.wrapModelBindings(function(){clones++;}, function(model){keyIDs.push(String(model&&model.id||''));}); return function(){return {expansions:expansions,clones:clones,keys:keyIDs.length,keyIDs:keyIDs.slice()};}; }, countMaterialInputComparisons: function() { const original=sceneMaterialInputEqual; let count=0; sceneMaterialInputEqual=function(...args){count++;return original(...args);}; return function(){return count;}; }, materialProfile: sceneObjectMaterialProfile, resolveUniforms: sceneResolveMaterialUniforms, prepare: prepareScene, hydrate: hydrateSceneStateModels, updatePoses: sceneUpdateRigidInstancePoses, holdLoad: src => sceneModelHydrationAPI().holdLoad(src), rigidGeometry: function(raw) { return sceneRigidPrimitiveGeometry.get(raw.vertices); }, normalize: normalizeSceneModel, instantiate: (...args) => sceneModelHydrationAPI().instantiateObject(...args), transform: (...args) => window.__gosx_scene3d_model_live_api.sceneApplyStaticModelObjectTransform(...args), failLoad: src => sceneModelHydrationAPI().failLoad(src), countMatrices: function() { const original = sceneObjectModelMatrix; let count = 0; sceneObjectModelMatrix = function(object, time) { count++; return original(object, time); }; return function() { return count; }; }, fallbackReference: function(object,time) { const vertexNormal=function(vertices,index){const offset=index*3;if(!vertices||!vertices.normals||vertices.normals.length<offset+3)return{x:0,y:1,z:0};return{x:sceneNumber(vertices.normals[offset],0),y:sceneNumber(vertices.normals[offset+1],1),z:sceneNumber(vertices.normals[offset+2],0)};}, vertexUV=function(vertices,index){const offset=index*2;if(!vertices||!vertices.uvs||vertices.uvs.length<offset+2)return{x:0,y:0};return{x:sceneNumber(vertices.uvs[offset],0),y:sceneNumber(vertices.uvs[offset+1],0)};}, vertexTangent=function(vertices,index){const offset=index*4;if(!vertices||!vertices.tangents||vertices.tangents.length<offset+4)return{x:1,y:0,z:0,w:1};return{x:sceneNumber(vertices.tangents[offset],1),y:sceneNumber(vertices.tangents[offset+1],0),z:sceneNumber(vertices.tangents[offset+2],0),w:sceneNumber(vertices.tangents[offset+3],1)};}, normalize=function(point){const x=sceneNumber(point&&point.x,0),y=sceneNumber(point&&point.y,0),z=sceneNumber(point&&point.z,0),length=Math.sqrt(x*x+y*y+z*z);return length<=.000001?{x:0,y:1,z:0}:{x:x/length,y:y/length,z:z/length};}, worldNormal=function(vertices,index,normalTransform){const normal=vertexNormal(vertices,index);return normalize(sceneMatrixTransformInto(normal,normalTransform,normal.x,normal.y,normal.z,3,false));}, worldTangent=function(vertices,index,modelMatrix,normal,orientation){const tangent=vertexTangent(vertices,index);sceneMatrixTransformInto(tangent,modelMatrix,tangent.x,tangent.y,tangent.z,4,false);let x=tangent.x,y=tangent.y,z=tangent.z;const normalDot=x*normal.x+y*normal.y+z*normal.z;x-=normal.x*normalDot;y-=normal.y*normalDot;z-=normal.z*normalDot;let length=Math.sqrt(x*x+y*y+z*z);if(length<=.000001){if(Math.abs(normal.x)<=Math.abs(normal.y)&&Math.abs(normal.x)<=Math.abs(normal.z)){x=0;y=-normal.z;z=normal.y;}else if(Math.abs(normal.y)<=Math.abs(normal.z)){x=normal.z;y=0;z=-normal.x;}else{x=-normal.y;y=normal.x;z=0;}length=Math.max(.000001,Math.sqrt(x*x+y*y+z*z));}return{x:x/length,y:y/length,z:z/length,w:tangent.w*orientation};}, vertices=object.vertices, matrix=sceneObjectModelMatrix(object,time||0), linear=sceneObjectMeshBakeLinearState(object,matrix), indices=vertices.indices instanceof Uint32Array&&vertices.indices.length>=3&&vertices.indices.length%3===0?vertices.indices:null, count=indices?indices.length:vertices.count, normals=[],uvs=[],tangents=[];for(let tri=0;tri+2<count;tri+=3){const a=indices?indices[tri]:tri,b=indices?indices[tri+1]:tri+1,c=indices?indices[tri+2]:tri+2,order=linear[9]<0?[a,c,b]:[a,b,c];for(const source of order){const normal=worldNormal(vertices,source,linear),uv=vertexUV(vertices,source),tangent=worldTangent(vertices,source,matrix,normal,linear[9]);normals.push(normal.x,normal.y,normal.z);uvs.push(uv.x,uv.y);tangents.push(tangent.x,tangent.y,tangent.z,tangent.w);}}return{normals,uvs,tangents};}, countFallbackAttributeHelpers: function() { const counts={allocating:0,normalInto:0,worldNormalInto:0,uvInto:0,tangentInto:0,worldTangentInto:0,normalizeInto:0}; for (const name of ['sceneMeshVertexNormal','sceneMeshWorldNormal','sceneMeshVertexUV','sceneMeshVertexTangent','sceneMeshWorldTangent']) { const original=eval(name); eval(name+'=function(...args){counts.allocating++;return original(...args);}'); } for (const pair of [['sceneMeshVertexNormalInto','normalInto'],['sceneMeshWorldNormalInto','worldNormalInto'],['sceneMeshVertexUVInto','uvInto'],['sceneMeshVertexTangentInto','tangentInto'],['sceneMeshWorldTangentInto','worldTangentInto'],['sceneNormalizeDirectionInto','normalizeInto']]) { const original=eval(pair[0]); eval(pair[0]+'=function(...args){counts[pair[1]]++;return original(...args);}'); } return function(){return Object.assign({},counts);}; }, countStreamAllocations: function() { const original=sceneReserveFloat32Builder; let allocations=0,copiedFloats=0; sceneReserveFloat32Builder=function(builder,count) { const before=builder.buffer,length=builder.length; original(builder,count); if(before!==builder.buffer){allocations++;if(before)copiedFloats+=length;} }; return function(){return{allocations,copiedFloats};}; }, floatBuilder: { create: sceneCreateFloat32Builder, reserve: sceneReserveFloat32Builder, append2: sceneAppendFloat32Pair, append3: sceneAppendFloat32Triple, append4: sceneAppendFloat32Quad, repeat4: sceneAppendFloat32RepeatedQuad, finish: sceneFinishFloat32Builder }, worldBakeCache: sceneWorldBakedGeometryCacheDiagnostics }; window.__gosx_scene3d_available = true;",
  );
  runScript(source, env.context, "bootstrap-feature-scene3d.js");
  const hydration = freshFeatureBundleSource("scene3d-model-hydration").replace(
    "return { loadSceneModelAsset, instantiateObject:",
    `return {
      countStages() {
        const original = sceneStageModelHydration;
        let count = 0;
        sceneStageModelHydration = (...args) => { count++; return original(...args); };
        return () => count;
      },
      holdLoad(src) {
        const original = loadSceneModelAsset;
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        loadSceneModelAsset = async (path, ...args) => {
          if (path === src) await gate;
          return original(path, ...args);
        };
        return release;
      },
      failLoad(src) {
        const original = loadSceneModelAsset;
        loadSceneModelAsset = async (path, ...args) => {
          if (path === src) throw new Error("injected stage failure");
          return original(path, ...args);
        };
      },
      loadSceneModelAsset, instantiateObject:`,
  ).replace("stage: sceneStageModelHydration,", "stage: (...args) => sceneStageModelHydration(...args),");
  const hooked = hydration.replace("window.__gosx_scene3d_model_live_api = {", `window.__meshTest.wrapModelBindings = (onClone, onKey) => {
  const clone = sceneCloneHydrationModel, key = sceneRigidInstanceHydrationKey;
  sceneCloneHydrationModel = (...args) => { onClone(); return clone(...args); };
  sceneRigidInstanceHydrationKey = (state, model, ...args) => { onKey(model); return key(state, model, ...args); };
};
window.__gosx_scene3d_model_live_api = {`);
  assert.notEqual(hooked, hydration);
  runScript(hooked, env.context, "bootstrap-feature-scene3d-model-hydration.js");
  return env;
}

function buildWorldBakedBundle(env: RuntimeTestEnv, objects: object[], timeSeconds = 0, camera: SceneBundleCamera | null = null): MeshBundle {
  return env.context.__gosx_scene3d_api.createSceneRenderBundle(640, 360, "#000000",
    camera || { x: 0, y: 1, z: 8, fov: 72, near: .05, far: 128 },
    objects, [], [], [], [], {}, timeSeconds, [], [], [], [], [], 0, false,
    { retainedGeometry: true, rigidImportedBatches: true });
}

function immutableAuthoredShaderTriangle(env: RuntimeTestEnv, overrides: Partial<AuthoredMesh> = {}): AuthoredMesh {
  const F32 = vm.runInContext("Float32Array", env.context);
  const U32 = vm.runInContext("Uint32Array", env.context);
  return Object.assign({
    id: "authored-baked", kind: "mesh", visible: true, static: true,
    x: 2, y: -1, z: .5, rotationX: 0, rotationY: 0, rotationZ: 0,
    scaleX: 2, scaleY: .5, scaleZ: 1,
    materialKind: "standard", color: "#204060", wireframe: false,
    customVertex: "void main() { gl_Position = vec4(a_position, 1.0); }",
    customFragment: "void main() { gl_FragColor = vec4(1.0); }",
    vertices: {
      count: 3,
      positions: new F32([0,0,0, 1,0,0, 0,1,0]),
      normals: new F32([0,0,1, 0,0,1, 0,0,1]),
      uvs: new F32([0,0, 1,0, 0,1]),
      tangents: new F32([1,0,0,1, 1,0,0,1, 1,0,0,1]),
      indices: new U32([0,1,2]),
      immutable: true, revision: 0, dynamic: false,
    },
  }, overrides);
}

function fallbackHelperCalls(counts: HelperCounts) {
  return {
    normalInto: counts.normalInto,
    worldNormalInto: counts.worldNormalInto,
    uvInto: counts.uvInto,
    tangentInto: counts.tangentInto,
    worldTangentInto: counts.worldTangentInto,
    normalizeInto: counts.normalizeInto,
  };
}

test("world-mesh typed builder grows geometrically and finalizes exact owned storage", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const builderAPI = env.context.__meshTest.floatBuilder;
  const builder = builderAPI.create();
  assert.equal(builder.buffer, null, "an unused stream allocates no staging storage");
  assert.equal(Array.isArray(builder), false, "scalar attributes are not staged in a number array");

  builderAPI.reserve(builder, 3);
  const firstAllocation = builder.buffer;
  assert.ok(firstAllocation instanceof F32);
  assert.equal(firstAllocation.length, 3);
  builderAPI.append3(builder, 1 / 3, NaN, Infinity);
  assert.equal(builder.buffer, firstAllocation, "per-mesh reserve avoids per-vertex growth");
  builderAPI.reserve(builder, 2);
  builderAPI.append2(builder, -Infinity, undefined);
  assert.equal(builder.buffer.length, 6, "growth doubles the previous capacity");
  assert.notEqual(builder.buffer, firstAllocation);
  const grownAllocation = builder.buffer;
  const finalized = builderAPI.finish(builder);
  assert.ok(finalized instanceof F32);
  assert.equal(finalized.length, 5);
  assert.notEqual(finalized, grownAllocation, "spare capacity is not exposed by the completed bundle");
  assert.equal(finalized.buffer, grownAllocation.buffer, "finalization transfers storage without a copy");
  assert.equal(builder.buffer, null, "the builder relinquishes completed storage");
  assert.equal(builder.length, 0);
  builderAPI.reserve(builder, 4); builderAPI.append4(builder, 99, 98, 97, 96);
  assert.notEqual(builder.buffer.buffer, finalized.buffer, "reusing a finished builder cannot overwrite a held frame");
  assert.deepEqual(Array.from(finalized), Array.from(new F32([1 / 3, NaN, Infinity, -Infinity, undefined])));

  const exact = builderAPI.create();
  builderAPI.reserve(exact, 4);
  builderAPI.append4(exact, 1, 2, 3, 4);
  const exactStorage = exact.buffer;
  assert.equal(builderAPI.finish(exact), exactStorage, "exact capacity needs no final copy");
});

test("repeated world colors preserve scalar Float32 output, offsets and independent frames", () => {
  const env = importedMeshRuntime();
  const api = env.context.__meshTest.floatBuilder;
  const F32 = vm.runInContext("Float32Array", env.context);
  for (const count of [0, 1, 3, 17, 4097]) {
    const builder = api.create();
    api.reserve(builder, (count + 2) * 4);
    api.append4(builder, .1, .2, .3, .4);
    const color = [1 / 3, -0, NaN, Infinity];
    api.repeat4(builder, count, ...color);
    api.append4(builder, 9, 8, 7, 6);
    const actual = api.finish(builder);
    const expected = new F32((count + 2) * 4);
    expected.set([.1, .2, .3, .4]);
    for (let i = 0; i < count; i++) expected.set(color, (i + 1) * 4);
    expected.set([9, 8, 7, 6], (count + 1) * 4);
    assert.deepEqual(actual, expected, "same finalized attributes as scalar appends: " + count);
    const before = actual.slice();
    api.reserve(builder, 4);
    api.repeat4(builder, 1, 99, 98, 97, 96);
    assert.deepEqual(actual, before, "later frames cannot overwrite completed colors");
  }
});

test("immutable authored-shader world bake reuses exact finalized attributes without caching live routing", () => {
  const env = importedMeshRuntime();
  const object = immutableAuthoredShaderTriangle(env, { customUniforms: { pulse: .25 } });
  const reference = env.context.__meshTest.fallbackReference(object, 0);
  const helperCounts = env.context.__meshTest.countFallbackAttributeHelpers();
  const first = buildWorldBakedBundle(env, [object]);
  for (const key of ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const) {
    assert.ok(first[key] instanceof vm.runInContext("Float32Array", env.context), key);
  }
  const firstCalls = fallbackHelperCalls(helperCounts());
  assert.deepEqual(firstCalls, {
    normalInto: 3, worldNormalInto: 3, uvInto: 3,
    tangentInto: 3, worldTangentInto: 3, normalizeInto: 3,
  });
  assert.deepEqual(Array.from(first.worldMeshPositions), [2,-1,.5, 4,-1,.5, 2,-.5,.5]);
  assert.deepEqual(Array.from(first.worldMeshNormals), Array.from(new (first.worldMeshNormals.constructor)(reference.normals)));
  assert.deepEqual(Array.from(first.worldMeshUVs), Array.from(new (first.worldMeshUVs.constructor)(reference.uvs)));
  assert.deepEqual(Array.from(first.worldMeshTangents), Array.from(new (first.worldMeshTangents.constructor)(reference.tangents)));
  assert.deepEqual({ ...first.meshObjects[0].bounds }, {
    minX: 2, minY: -1, minZ: .5, maxX: 4, maxY: -.5, maxZ: .5,
  });
  const snapshot = {
    positions: Array.from(first.worldMeshPositions),
    normals: Array.from(first.worldMeshNormals),
    uvs: Array.from(first.worldMeshUVs),
    tangents: Array.from(first.worldMeshTangents),
  };
  first.worldMeshPositions[0] = 999;
  first.worldMeshColors[0] = 999;
  first.worldMeshNormals[0] = 999;
  first.worldMeshUVs[0] = 999;
  first.worldMeshTangents[0] = 999;
  object.id = "authored-baked-live-id";
  object.color = "#80a0c0";
  object.blendMode = "alpha";
  object.opacity = .75;
  object.customUniforms = { pulse: .75 };
  const second = buildWorldBakedBundle(env, [object], 3.25,
    { x: 0, y: 1, z: 12, fov: 72, near: .05, far: 128 });
  assert.deepEqual(fallbackHelperCalls(helperCounts()), firstCalls, "cache hit skips every per-vertex bake helper");
  assert.deepEqual(Array.from(second.worldMeshPositions), snapshot.positions);
  assert.deepEqual(Array.from(second.worldMeshNormals), snapshot.normals);
  assert.deepEqual(Array.from(second.worldMeshUVs), snapshot.uvs);
  assert.deepEqual(Array.from(second.worldMeshTangents), snapshot.tangents);
  for (const key of ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const) {
    assert.notEqual(second[key], first[key], `${key} storage is owned by its bundle`);
  }
  assert.equal(second.meshObjects[0].id, "authored-baked-live-id");
  assert.equal(second.meshObjects[0].renderPass, "alpha");
  assert.equal(second.timeSeconds, 3.25);
  assert.equal(second.materials[0].customUniforms.pulse, .75);
  assert.notEqual(second.meshObjects[0].depthCenter, first.meshObjects[0].depthCenter,
    "camera-relative depth remains live on a geometry hit");
  assert.notDeepEqual(Array.from(second.worldMeshColors), Array.from(first.worldMeshColors),
    "current material color must remain outside the geometry cache");
  assert.deepEqual({ ...env.context.__meshTest.worldBakeCache() }, {
    entries: 1, bytes: 144, maxBytes: 8 * 1024 * 1024, epoch: 2,
  });
});

test("transformed authored meshes reserve their complete world payload without copying earlier meshes", () => {
  const env = importedMeshRuntime();
  const allocations = env.context.__meshTest.countStreamAllocations();
  const objects = Array.from({ length: 16 }, (_, index) =>
    immutableAuthoredShaderTriangle(env, { id: "authored-" + index, x: index + 1 }));
  const first = buildWorldBakedBundle(env, objects);
  assert.equal(first.worldMeshVertexCount, 48);
  assert.deepEqual({ ...allocations() }, { allocations: 5, copiedFloats: 0 },
    "one allocation per attribute, independent of the number of authored meshes");
  const second = buildWorldBakedBundle(env, objects);
  assert.deepEqual({ ...allocations() }, { allocations: 10, copiedFloats: 0 });
  assert.deepEqual(Array.from(second.worldMeshPositions), Array.from(first.worldMeshPositions));
});

test("a mesh in world coordinates carries its second UV set and vertex colors in the order of its corners", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const U32 = vm.runInContext("Uint32Array", env.context);
  const mesh = (id: string, scaleX: number) => {
    const object = immutableAuthoredShaderTriangle(env, { id, scaleX });
    // Four corners, of which the mesh draws the last three.
    Object.assign(object.vertices, {
      count: 4, dynamic: true, indices: new U32([3, 1, 2]),
      positions: new F32([9,9,9, 1,0,0, 0,1,0, 0,0,0]), normals: new F32([0,0,1, 0,0,1, 0,0,1, 0,0,1]),
      uvs: new F32(8), tangents: new F32([1,0,0,1, 1,0,0,1, 1,0,0,1, 1,0,0,1]),
      uvs1: new F32([90,91, 10,11, 20,21, 30,31]),
      colors: new F32([9,9,9,9, .1,.2,.3,.4, .5,.6,.7,.8, 1,0,0,1]),
    });
    return object;
  };
  const plain = immutableAuthoredShaderTriangle(env, { id: "plain" });
  const [as, mirrored, none] = buildWorldBakedBundle(env, [mesh("as-is", 1), mesh("mirrored", -1), plain]).meshObjects as
    (MeshRecord & { uvs1?: Float32Array; colors?: Float32Array })[];
  assert.deepEqual(Array.from(as.uvs1!), [30,31, 10,11, 20,21]);
  assert.deepEqual(Array.from(as.colors!), Array.from(new F32([1,0,0,1, .1,.2,.3,.4, .5,.6,.7,.8])));
  // A mirrored mesh swaps two corners of each triangle, so its streams do too.
  assert.deepEqual(Array.from(mirrored.uvs1!), [30,31, 20,21, 10,11]);
  assert.deepEqual(Array.from(mirrored.colors!), Array.from(new F32([1,0,0,1, .5,.6,.7,.8, .1,.2,.3,.4])));
  assert.equal(none.uvs1, undefined);
  assert.equal(none.colors, undefined);
});

test("cached world attributes preserve mixed object offsets and independent frame snapshots", () => {
  const env = importedMeshRuntime();
  const objects = [
    immutableAuthoredShaderTriangle(env, { id: "first", x: -3, color: "#203040" }),
    immutableAuthoredShaderTriangle(env, { id: "second", x: 4, color: "#506070" }),
    immutableAuthoredShaderTriangle(env, { id: "moving", x: 9, color: "#8090a0" }),
  ];
  objects[2].vertices.dynamic = true;
  const cold = buildWorldBakedBundle(env, objects);
  const keys = ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const;
  const expected = Object.fromEntries(keys.map(key => [key, Array.from(cold[key])]));
  const warm = buildWorldBakedBundle(env, objects);
  for (const key of keys) {
    assert.deepEqual(Array.from(warm[key]), expected[key], key);
    assert.notEqual(warm[key].buffer, cold[key].buffer, "completed frames own independent storage");
  }
  assert.deepEqual(Array.from(warm.meshObjects, mesh => [mesh.id, mesh.vertexOffset, mesh.vertexCount]),
    [["first", 0, 3], ["second", 3, 3], ["moving", 6, 3]]);
  objects[2].x += 2;
  const moved = buildWorldBakedBundle(env, objects);
  assert.deepEqual(Array.from(moved.worldMeshPositions.slice(0, 18)), expected.worldMeshPositions.slice(0, 18));
  assert.equal(moved.worldMeshPositions[18], expected.worldMeshPositions[18] + 2);
  for (const key of keys) assert.deepEqual(Array.from(warm[key]), expected[key], "later frames cannot mutate earlier ones");
});

test("authored-shader world bake invalidates exact transform, revision, attribute, and index changes", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const U32 = vm.runInContext("Uint32Array", env.context);
  const object = immutableAuthoredShaderTriangle(env);
  const helperCounts = env.context.__meshTest.countFallbackAttributeHelpers();
  const build = () => buildWorldBakedBundle(env, [object]);
  build();
  build();
  assert.equal(helperCounts().worldNormalInto, 3);

  object.x = 3;
  const moved = build();
  assert.equal(helperCounts().worldNormalInto, 6, "matrix change rebakes");
  assert.equal(moved.worldMeshPositions[0], 3);

  object.vertices.normals = new F32([0,1,0, 0,1,0, 0,1,0]);
  const replacedNormal = build();
  assert.equal(helperCounts().worldNormalInto, 9, "attribute identity change rebakes at the same revision");
  assert.deepEqual(Array.from(replacedNormal.worldMeshNormals.slice(0, 3)), [0,1,0]);

  object.vertices.positions[0] = 2;
  object.vertices.revision! += 1;
  const revised = build();
  assert.equal(helperCounts().worldNormalInto, 12, "revision change rebakes in-place attribute edits");
  assert.equal(revised.worldMeshPositions[0], 7);

  object.vertices.indices = new U32([0,2,1]);
  const reindexed = build();
  assert.equal(helperCounts().worldNormalInto, 15, "index identity change rebakes");
  assert.deepEqual(Array.from(reindexed.worldMeshUVs), [0,0, 0,1, 1,0]);

  object.scaleX = -2;
  const reflected = build();
  assert.equal(helperCounts().worldNormalInto, 18, "reflection matrix rebakes");
  assert.deepEqual(Array.from(reflected.worldMeshUVs), [0,0, 1,0, 0,1],
    "negative determinant keeps the established CCW source order adjustment");
  assert.deepEqual(Array.from(reflected.worldMeshTangents).filter((_, index) => index % 4 === 3), [-1,-1,-1]);
});

test("authored-shader world bake observes in-place parent matrices and reuses the new transform", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const parentMatrix = new F32([
    1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1,
  ]);
  const object = immutableAuthoredShaderTriangle(env, {
    id: "parent-matrix-owner", parentMatrix,
    x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
    scaleX: 1, scaleY: 1, scaleZ: 1,
  });
  const helperCounts = env.context.__meshTest.countFallbackAttributeHelpers();
  const first = buildWorldBakedBundle(env, [object]);
  buildWorldBakedBundle(env, [object]);
  assert.equal(helperCounts().worldNormalInto, 3);
  parentMatrix[12] = 4;
  const moved = buildWorldBakedBundle(env, [object]);
  assert.equal(helperCounts().worldNormalInto, 6, "in-place parent matrix edit invalidates");
  assert.equal(moved.worldMeshPositions[0], first.worldMeshPositions[0] + 4);
  const repeated = buildWorldBakedBundle(env, [object]);
  assert.equal(helperCounts().worldNormalInto, 6, "the replacement transform becomes the next exact hit");
  assert.deepEqual(Array.from(repeated.worldMeshPositions), Array.from(moved.worldMeshPositions));
});

test("mutable, dirty, and wire authored-shader meshes never enter the world-bake cache", () => {
  for (const fixture of [
    { name: "mutable", mutate: (object: AuthoredMesh) => { object.vertices.immutable = false; } },
    { name: "dynamic", mutate: (object: AuthoredMesh) => { object.vertices.dynamic = true; } },
    { name: "dirty", mutate: (object: AuthoredMesh) => { object.geometryDirty = true; } },
    { name: "wire", mutate: (object: AuthoredMesh) => { object.wireframe = true; } },
  ]) {
    const env = importedMeshRuntime();
    const object = immutableAuthoredShaderTriangle(env, { id: fixture.name });
    fixture.mutate(object);
    const helperCounts = env.context.__meshTest.countFallbackAttributeHelpers();
    const first = buildWorldBakedBundle(env, [object]);
    const second = buildWorldBakedBundle(env, [object]);
    assert.equal(helperCounts().worldNormalInto, 6, fixture.name);
    assert.equal(env.context.__meshTest.worldBakeCache().entries, 0, fixture.name);
    if (fixture.name === "wire") {
      assert.ok(first.worldPositions.length > 0 && second.worldPositions.length > 0,
        "wire lighting and line geometry remain on the live path");
      for (const key of ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const) {
        assert.ok(first[key] instanceof vm.runInContext("Float32Array", env.context), key);
      }
    }
  }
});

function largeWorldBakedVertices(env: RuntimeTestEnv, vertexCount: number): MeshVertices {
  const F32 = vm.runInContext("Float32Array", env.context);
  const positions = new F32(vertexCount * 3);
  const normals = new F32(vertexCount * 3);
  const uvs = new F32(vertexCount * 2);
  const tangents = new F32(vertexCount * 4);
  for (let index = 0; index < vertexCount; index += 1) {
    const corner = index % 3;
    positions[index * 3] = corner === 1 ? 1 : 0;
    positions[index * 3 + 1] = corner === 2 ? 1 : 0;
    normals[index * 3 + 2] = 1;
    uvs[index * 2] = corner === 1 ? 1 : 0;
    uvs[index * 2 + 1] = corner === 2 ? 1 : 0;
    tangents[index * 4] = 1;
    tangents[index * 4 + 3] = 1;
  }
  return { count: vertexCount, positions, normals, uvs, tangents,
    indices: null, immutable: true, revision: 0, dynamic: false };
}

test("world-bake cache retains a dense multi-mesh scene within one bounded budget", () => {
  const env = importedMeshRuntime();
  const vertices = largeWorldBakedVertices(env, 18000);
  const objects = Array.from({ length: 8 }, (_, index) =>
    immutableAuthoredShaderTriangle(env, {
      id: "dense-mesh-" + index, vertices, x: index + 2,
      scaleX: 1, scaleY: 1, scaleZ: 1,
    }));
  const helpers = env.context.__meshTest.countFallbackAttributeHelpers();
  const first = buildWorldBakedBundle(env, objects);
  const counts = fallbackHelperCalls(helpers());
  const second = buildWorldBakedBundle(env, objects);
  assert.deepEqual(fallbackHelperCalls(helpers()), counts,
    "unchanged dense meshes must skip every per-vertex attribute helper");
  const diagnostics = env.context.__meshTest.worldBakeCache();
  assert.equal(diagnostics.entries, objects.length);
  assert.equal(diagnostics.bytes, objects.length * 18000 * 48);
  assert.ok(diagnostics.bytes > 2 * 1024 * 1024 && diagnostics.bytes <= diagnostics.maxBytes);
  for (const key of ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const) {
    assert.notEqual(first[key], second[key], "each frame owns its " + key);
    assert.deepEqual(first[key], second[key], "caching must preserve every " + key + " value");
  }
});

test("world-bake cache keeps hot owners, declines over-budget churn, and releases stale payloads", () => {
  const env = importedMeshRuntime();
  const maxBytes = env.context.__meshTest.worldBakeCache().maxBytes;
  const hotCount = Math.floor(maxBytes * .7 / (48 * 3)) * 3;
  const churnCount = Math.floor(maxBytes * .35 / (48 * 3)) * 3;
  const hot = immutableAuthoredShaderTriangle(env, {
    id: "hot-cache-owner", vertices: largeWorldBakedVertices(env, hotCount), x: 0, y: 0, z: 0,
    scaleX: 1, scaleY: 1, scaleZ: 1,
  });
  const churnVertices = largeWorldBakedVertices(env, churnCount);
  const helperCounts = env.context.__meshTest.countFallbackAttributeHelpers();
  buildWorldBakedBundle(env, [hot]);
  const hotDiagnostics = env.context.__meshTest.worldBakeCache();
  assert.deepEqual({ entries: hotDiagnostics.entries, bytes: hotDiagnostics.bytes },
    { entries: 1, bytes: hotCount * 48 });

  let lastChurn: AuthoredMesh = null!;
  for (let index = 0; index < 12; index += 1) {
    lastChurn = immutableAuthoredShaderTriangle(env, {
      id: `replacement-${index}`, vertices: churnVertices, x: index + 2,
      y: 0, z: 0, scaleX: 1, scaleY: 1, scaleZ: 1,
    });
    const bundle = buildWorldBakedBundle(env, [hot, lastChurn]);
    assert.equal(bundle.meshObjects[0].vertexOffset, 0);
    assert.equal(bundle.meshObjects[1].vertexOffset, hotCount);
    const diagnostics = env.context.__meshTest.worldBakeCache();
    assert.equal(diagnostics.entries, 1, "new owners cannot evict the hot record");
    assert.equal(diagnostics.bytes, hotCount * 48);
    assert.ok(diagnostics.bytes <= diagnostics.maxBytes);
  }
  assert.equal(helperCounts().worldNormalInto, hotCount + 12 * churnCount,
    "the hot owner hits while each over-budget replacement bakes once");

  for (let index = 0; index < 9; index += 1) buildWorldBakedBundle(env, []);
  assert.deepEqual({
    entries: env.context.__meshTest.worldBakeCache().entries,
    bytes: env.context.__meshTest.worldBakeCache().bytes,
  }, { entries: 0, bytes: 0 }, "stale residency releases its complete payload");

  const beforeReturn = helperCounts().worldNormalInto;
  buildWorldBakedBundle(env, [lastChurn]);
  buildWorldBakedBundle(env, [lastChurn]);
  assert.equal(helperCounts().worldNormalInto - beforeReturn, churnCount,
    "a replacement owner can enter the cache after stale bytes are reclaimed");
  assert.equal(env.context.__meshTest.worldBakeCache().bytes, churnCount * 48);
});

test("world-baked mesh attribute scratches preserve exact legacy output without aliasing", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const U32 = vm.runInContext("Uint32Array", env.context);
  const vertices = {
    count: 6,
    positions: new F32([0,0,0, 1,0,0, 0,1,0, 1,0,0, 1,1,0, 0,1,0]),
    normals: new F32([0,0,1, 0,1,1, NaN,0,1, 1,0,0]),
    uvs: new F32([0,0, 1,0, .25,1, .5,.25, NaN,.75]),
    tangents: new F32([1,0,0,1, 0,0,0,-1, NaN,1,0,1, 0,1,0,-1]),
    indices: new U32([0,1,2, 3,4,5]),
    dynamic: true,
  };
  const object = {
    id: "baked-reference", kind: "mesh", vertices,
    x: 1.25, y: -.5, z: .75,
    rotationX: .31, rotationY: -.47, rotationZ: .22,
    scaleX: -1.7, scaleY: .65, scaleZ: 1.25,
    materialKind: "standard", color: "#62869a", roughness: .6, metalness: .1,
    selected: true, outlineColor: "#ffd34d", outlineWidth: 2,
    visible: true, pickable: true,
  };
  const reference = env.context.__meshTest.fallbackReference(object, 0);
  const countHelpers = env.context.__meshTest.countFallbackAttributeHelpers();
  const first = buildWorldBakedBundle(env, [object]);
  assert.deepEqual(Array.from(first.worldMeshNormals), Array.from(new F32(reference.normals)));
  assert.deepEqual(Array.from(first.worldMeshUVs), Array.from(new F32(reference.uvs)));
  assert.deepEqual(Array.from(first.worldMeshTangents), Array.from(new F32(reference.tangents)));
  assert.ok(first.worldPositions.length > 0, "wire selection still emits its independent line geometry");
  assert.deepEqual({ ...countHelpers() }, {
    allocating: 0,
    normalInto: 6,
    worldNormalInto: 6,
    uvInto: 6,
    tangentInto: 6,
    worldTangentInto: 6,
    normalizeInto: 6,
  });

  const snapshot = {
    positions: Array.from(first.worldMeshPositions),
    normals: Array.from(first.worldMeshNormals),
    uvs: Array.from(first.worldMeshUVs),
    tangents: Array.from(first.worldMeshTangents),
  };
  const missing = {
    id: "missing-attributes", kind: "mesh", visible: true,
    x: -2, y: 1, z: 0, rotationX: 0, rotationY: .2, rotationZ: 0,
    scaleX: 1, scaleY: 2, scaleZ: .5,
    materialKind: "standard", color: "#ffffff",
    vertices: { count: 3, positions: new F32([0,0,0, 0,1,0, 1,0,0]), dynamic: true },
  };
  const missingReference = env.context.__meshTest.fallbackReference(missing, 0);
  const second = buildWorldBakedBundle(env, [missing, object]);
  assert.deepEqual(Array.from(second.meshObjects, mesh => mesh.vertexOffset), [0, 3]);
  assert.deepEqual(Array.from(second.meshObjects, mesh => mesh.vertexCount), [3, 6]);
  assert.equal(second.worldMeshPositions.length, 9 * 3);
  assert.equal(second.worldMeshColors.length, 9 * 4);
  assert.equal(second.worldMeshNormals.length, 9 * 3);
  assert.equal(second.worldMeshUVs.length, 9 * 2);
  assert.equal(second.worldMeshTangents.length, 9 * 4);
  assert.deepEqual(Array.from(second.worldMeshNormals.slice(0, 9)), Array.from(new F32(missingReference.normals)));
  assert.deepEqual(Array.from(second.worldMeshUVs.slice(0, 6)), Array.from(new F32(missingReference.uvs)));
  assert.deepEqual(Array.from(second.worldMeshTangents.slice(0, 12)), Array.from(new F32(missingReference.tangents)));
  assert.deepEqual(Array.from(first.worldMeshPositions), snapshot.positions, "later meshes cannot alias prior frame positions");
  assert.deepEqual(Array.from(first.worldMeshNormals), snapshot.normals, "later valid/default mixes cannot overwrite prior normals");
  assert.deepEqual(Array.from(first.worldMeshUVs), snapshot.uvs, "later valid/default mixes cannot overwrite prior UVs");
  assert.deepEqual(Array.from(first.worldMeshTangents), snapshot.tangents, "later valid/default mixes cannot overwrite prior tangents");
});

test("representative 8,184-vertex fallback uses only fixed attribute scratches", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const vertexCount = 8184;
  const positions = new F32(vertexCount * 3);
  const normals = new F32(vertexCount * 3);
  const uvs = new F32(vertexCount * 2);
  const tangents = new F32(vertexCount * 4);
  for (let index = 0; index < vertexCount; index += 1) {
    const corner = index % 3;
    positions[index * 3] = corner === 1 ? 1 : 0;
    positions[index * 3 + 1] = corner === 2 ? 1 : 0;
    normals[index * 3 + 2] = 1;
    uvs[index * 2] = corner === 1 ? 1 : 0;
    uvs[index * 2 + 1] = corner === 2 ? 1 : 0;
    tangents[index * 4] = 1;
    tangents[index * 4 + 3] = 1;
  }
  const object = { id: "representative-baked-deck", kind: "mesh", visible: true,
    x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
    scaleX: 1, scaleY: 1, scaleZ: 1,
    materialKind: "standard", color: "#888888",
    vertices: { count: vertexCount, positions, normals, uvs, tangents, dynamic: true } };
  const countHelpers = env.context.__meshTest.countFallbackAttributeHelpers();
  const bundle = buildWorldBakedBundle(env, [object]);
  assert.equal(bundle.worldMeshPositions.length, vertexCount * 3);
  assert.deepEqual({ ...countHelpers() }, {
    allocating: 0,
    normalInto: vertexCount,
    worldNormalInto: vertexCount,
    uvInto: vertexCount,
    tangentInto: vertexCount,
    worldTangentInto: vertexCount,
    normalizeInto: vertexCount,
  });
  // Five former helper-result objects per vertex plus three former attribute
  // arrays per triangle cost 6*N allocations. The fallback now owns twelve
  // bounded scratch objects/arrays per mesh: for this fixture the net removal
  // is 6*8,184 - 12 = 49,092 allocations per invocation.
});

for (const fresh of [true, false]) {
  test(`WebGL ${fresh ? "source" : "generated"} instanced meshes obey blend and depth passes`, () => {
    const h = createWebGLRendererForPost({ fresh });
    const api = h.env.context.__gosx_scene3d_api;
    const bundle = api.createSceneRenderBundle(320, 180, "#000000",
      { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
      [], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
    const identity = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    bundle.materials = ["opaque", "alpha", "additive"].map((pass, index) => ({
      key: pass, kind: "standard", color: "#ffffff", renderPass: pass, opacity: index ? .2 : 1,
    }));
    // Reverse declaration order: batching must still draw opaque first and
    // never write transparent geometry into the depth buffer.
    bundle.instancedMeshes = [2, 1, 0].map(index => ({ id: "batch"+index, kind: "box", materialIndex: index,
      count: index+2, transforms: Array.from({ length: index+2 }, () => identity).flat() }));
    const gl = h.canvas.getContext("webgl2")!;
    const start = gl.ops.length;
    h.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
    let blend = false, depth = true, destination;
    const draws = [];
    for (const op of gl.ops.slice(start)) {
      if ((op[0] === "enable" || op[0] === "disable") && op[1] === gl.BLEND) blend = op[0] === "enable";
      if (op[0] === "depthMask") depth = op[1];
      if (op[0] === "blendFunc") destination = op[2];
      if (op[0] === "drawArraysInstanced") draws.push({ count: op[4], blend, depth, destination });
    }
    assert.deepEqual(draws.map(d => d.count), [2, 3, 4]);
    assert.equal(draws[0].blend, false);
    assert.equal(draws[0].depth, true);
    assert.equal(draws[1].blend, true);
    assert.equal(draws[1].depth, false);
    assert.equal(draws[1].destination, gl.ONE_MINUS_SRC_ALPHA);
    assert.equal(draws[2].blend, true);
    assert.equal(draws[2].depth, false);
    assert.equal(draws[2].destination, gl.ONE);
    h.renderer.dispose();
  });
}

test("ordinary rigid Model updates retain GPU geometry and still invalidate changed static models", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const models = [{ id: "deck", src: "/actor.glb", static: true }, { id: "robot", src: "/actor.glb", x: 1 }];
  const state: HydratedState = api.createSceneState({ scene: { models } });
  await env.context.__meshTest.hydrate(state, null);
  const robot = Array.from(state.objects.values()).find(o => o.id.startsWith("robot/"))!;
  const generation = state._modelHydrationGeneration;
  await api.applySceneCommands(state, [{ kind: 10, data: { models: [models[0], { ...models[1], x: 7, rotationY: .5, scaleX: 2 }] } }]);
  assert.equal(state._modelHydrationGeneration, generation);
  assert.equal(state.objects.get(robot.id), robot);
  assert.equal(robot.parentMatrix[12], 7);
  assert.ok(Math.abs(robot.parentMatrix[0] - Math.cos(.5)*2) < 1e-6);
  await api.applySceneCommands(state, [{ kind: 10, data: { models: [{ ...models[0], x: 4 }, models[1]] } }]);
  assert.ok(state._modelHydrationGeneration > generation, "a changed static model must not be skipped by the pose shortcut");
});

test("rigid instances of the same GLB share immutable geometry and keep independent poses", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/swarm.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const models = [{ id: "a", src: "/swarm.glb", x: -2 }, { id: "b", src: "/swarm.glb", x: 3 }];
  const state: HydratedState = api.createSceneState({ scene: { models } });
  await env.context.__meshTest.hydrate(state, null);
  const objects = Array.from(state.objects.values());
  assert.equal(objects.length, 2);
  assert.equal(objects[0].vertices, objects[1].vertices, "identical imported primitives must share one geometry identity");
  assert.notEqual(objects[0].parentMatrix, objects[1].parentMatrix);
  const vertices = objects[0].vertices;
  const positions = Array.from(vertices.positions);
  await api.applySceneCommands(state, [{ kind: 10, data: { models: [models[0], { ...models[1], x: 8, scaleY: 2 }] } }]);
  assert.equal(objects[0].parentMatrix[12], -2);
  assert.equal(objects[1].parentMatrix[12], 8);
  assert.deepEqual(Array.from(vertices.positions), positions, "pose changes must never rebake the shared stream");
});

// The ways in which an author can make the vertices of a skin change.
type MutableSkin = {
  vertices: { dynamic?: boolean; dirty?: boolean; revision: number | null };
  geometryDynamic?: boolean; computedMorph?: object;
};

function ordinarySkinFixture(metadata = {}) {
  const env = importedMeshRuntime({ enableWebGL2: true, disableCanvas2D: true });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  runScript(freshFeatureBundleSource("scene3d-compute"), env.context, "compute.js");
  runScript(freshFeatureBundleSource("scene3d-webgl"), env.context, "webgl.js");
  const api = env.context.__gosx_scene3d_api;
  const canvas = env.document.createElement("canvas");
  const backend = api.sceneBackendRegistry.select({ webgl: true, webgl2: true, canvas2d: false });
  const renderer = backend.create(canvas, { background: "#000000" }, { tier: "full" });
  const gl = canvas.getContext("webgl2")!;
  const attribute = gl.getAttribLocation.bind(gl);
  gl.getAttribLocation = (program, name) => name === "a_tangent" ? 6 : attribute(program, name);
  const raw = vm.runInContext(`({id:"skin",kind:"gltf-mesh",wireframe:false,skinIndex:0,
    material:{kind:"standard",color:"#557799",clearcoat:.4},
    vertices:{count:3,positions:new Float32Array([0,0,0,1,0,0,0,1,0]),
      normals:new Float32Array([0,0,1,0,0,1,0,0,1]),uvs:new Float32Array([0,0,1,0,0,1]),
      tangents:new Float32Array([1,0,0,1,1,0,0,1,1,0,0,1]),
      joints:new Float32Array(12),weights:new Float32Array([1,0,0,0,1,0,0,0,1,0,0,0])},
    skin:{jointMatrices:new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1])}})`, env.context);
  Object.assign(raw, metadata);
  const instantiate = (id: string) => env.context.__meshTest.instantiate(raw,
    env.context.__meshTest.normalize({ id, scaleX: 1, scaleY: 1, scaleZ: 1 }, 0), id, 0,
    [{ jointMatrices: new raw.skin.jointMatrices.constructor(raw.skin.jointMatrices) }]);
  const build = (objects: object[]) => buildWorldBakedBundle(env, objects);
  const render = (bundle: MeshBundle) => renderer.render(bundle, { cssWidth: 640, cssHeight: 360, width: 640, height: 360 });
  return { env, api, raw, instantiate, build, render, renderer, gl };
}

test("ordinary imported skeletal bind streams stay resident while live joints and materials update", () => {
  const h = ordinarySkinFixture();
  const first = h.instantiate("first"), second = h.instantiate("second");
  assert.equal(first.vertices.immutable, true);
  assert.equal(first.vertices.revision, 0);
  assert.notEqual(first.vertices, second.vertices, "independent instances own their bind snapshots");
  assert.notEqual(first.skin, second.skin, "joint animation ownership stays independent");
  const bundle = h.build([first, second]);
  assert.equal(bundle.retainedMeshObjectCount, 2);
  assert.equal(bundle.meshObjects[0].resourceOwner, first);
  assert.equal(bundle.meshObjects[0].skin, first.skin);
  assert.equal(bundle.materials[bundle.meshObjects[0].materialIndex].clearcoat, .4);
  h.render(bundle);
  const warm = h.renderer.diagnostics().retainedGeometry;
  assert.equal(warm.allocations, 12, "all six bind attributes are uploaded once for each independent owner");
  const start = h.gl.ops.length;
  const joints: number[][] = [];
  const uploadMatrix = h.gl.uniformMatrix4fv.bind(h.gl);
  h.gl.uniformMatrix4fv = (location, transpose, value) => {
    if (location?.name === "u_jointMatrices[0]") joints.push(Array.from(value));
    uploadMatrix(location, transpose, value);
  };
  first.skin.jointMatrices[12] = 5;
  first.color = "#ff4422";
  const changed = h.build([first, second]);
  for (let frame = 0; frame < 4; frame++) h.render(changed);
  assert.equal(changed.plannerTelemetry.fullVertexHashScans, 0, "the renderer planner never rescans fixed bind streams");
  assert.equal(h.gl.ops.slice(start).filter(op => op[0] === "bufferData").length, 0,
    "joint-only poses do not stream any bind attributes");
  assert.ok(joints.some(matrix => matrix[12] === 5), "new joint matrices still reach the GPU");
  assert.equal(second.skin.jointMatrices[12], 0);
  assert.equal(h.renderer.diagnostics().retainedGeometry.allocations, warm.allocations);
  first.vertices.positions[0] = .25;
  first.vertices.revision++;
  h.render(h.build([first, second]));
  assert.equal(h.renderer.diagnostics().retainedGeometry.revisionInvalidations, 1,
    "an explicit bind revision replaces this owner's buffers");
  assert.equal(h.renderer.diagnostics().retainedGeometry.allocations, warm.allocations + 6);
  assert.ok(Array.from(h.gl.bufferUploads.values()).some(data => data.length === 9 && data[0] === .25),
    "revised bind positions reach the replacement GPU buffer");
  h.render(h.build([second]));
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, warm.liveBytes / 2,
    "removing an owner retires only its private buffers");
  h.renderer.dispose();
  assert.equal(h.renderer.diagnostics().retainedGeometry.liveBytes, 0);
});

for (const [name, metadata] of [["node", { _nodeAnim: { nodeIndex: 0 } }]]) {
  test(`ordinary imported ${name} animation keeps mutable skeletal vertex uploads`, () => {
    const h = ordinarySkinFixture(metadata);
    const object = h.instantiate("animated");
    assert.notEqual(object.vertices.immutable, true);
    const first = h.build([object]);
    assert.equal(first.meshObjects[0].retainedGeometry, false);
    h.render(first);
    const start = h.gl.ops.length;
    object.vertices.positions[0] = .25;
    const changed = h.build([object]);
    h.render(changed);
    assert.ok(changed.plannerTelemetry.fullVertexHashScans > 0,
      "mutable pose changes still invalidate the renderer plan");
    assert.ok(h.gl.ops.slice(start).some(op => op[0] === "bufferData"),
      "changed deformation streams still upload");
    h.renderer.dispose();
  });
}

test("ordinary imported skinned morph animation is a revisioned snapshot that uploads after a fold", () => {
  const h = ordinarySkinFixture({ _morphAnim: { defaults: [0], skinned: true } });
  const object = h.instantiate("animated");
  assert.equal(object.vertices.immutable, true, "a skinned morph fold advances the revision, so its streams are a snapshot");
  const first = h.build([object]);
  assert.equal(first.meshObjects[0].retainedGeometry, true);
  h.render(first);
  const start = h.gl.ops.length;
  object.vertices.positions[0] = .25;
  object.vertices.revision!++;
  h.render(h.build([object]));
  assert.ok(h.gl.ops.slice(start).some(op => op[0] === "bufferData"), "a folded revision uploads the changed streams");
  h.renderer.dispose();
});

test("ordinary skeletal retention rejects authored mutable or unversioned snapshots", () => {
  const h = ordinarySkinFixture();
  for (const mutate of [(object: MutableSkin) => { object.vertices.dynamic = true; },
                        (object: MutableSkin) => { object.vertices.dirty = true; },
                        (object: MutableSkin) => { object.geometryDynamic = true; },
                        (object: MutableSkin) => { object.computedMorph = {}; },
                        (object: MutableSkin) => { object.vertices.revision = null; }]) {
    const object = h.instantiate("mutable");
    mutate(object);
    const record = h.build([object]).meshObjects[0];
    assert.equal(record.retainedGeometry, false);
    assert.equal(record.resourceOwner, object, "the per-frame record still names its owner for per-object GPU state");
  }
  h.renderer.dispose();
});

function rigidBatchFixture(fresh: boolean, count = 100) {
  const h = createWebGLRendererForPost({ fresh });
  const api = h.env.context.__gosx_scene3d_api;
  const vertices = vm.runInContext(`({count:3, immutable:true, revision:0,
    positions:new Float32Array([-.1,0,0, .1,0,0, 0,.2,0]),
    normals:new Float32Array([0,0,1, 0,0,1, 0,0,1]),
    uvs:new Float32Array([0,0,1,0,.5,1]),
    indices:new Uint32Array([0,1,2])})`, h.env.context);
  const F32 = vm.runInContext("Float32Array", h.env.context);
  const bundle: Omit<SceneDrawBundle, "meshObjects"> & { meshObjects: DrawRecord[] } = api.createSceneRenderBundle(320, 180, "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
    [], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
  bundle.materials = [{ key:"swarm", kind:"standard", color:"#669966", renderPass:"opaque", opacity:1 }];
  bundle.meshObjects = Array.from({length:count}, (_, i) => ({
    id:"bug-"+i, vertices, directVertices:true, retainedGeometry:true, geometryRevision:0,
    vertexOffset:0, vertexCount:3, materialIndex:0, depthNear:4, depthFar:6,
    castShadow:true, receiveShadow:true,
    modelMatrix:new F32([1,0,0,0, 0,1,0,0, 0,0,1,0, (i%10)*.15-1,Math.floor(i/10)*.1,0,1]),
  }));
  const gl = h.canvas.getContext("webgl2")!;
  const render = () => h.renderer.render(bundle, { cssWidth:320, cssHeight:180, width:320, height:180 });
  return { ...h, bundle, gl, render };
}

type RigidOverrides = {
  pickable?: boolean; castShadow?: boolean; opacity?: number | string; planarReflection?: boolean; viewCulled?: boolean;
  _rigidSharedAppearance?: boolean;
};

function earlyRigidFixture(fresh: boolean, xs: number[], overrides: Record<number, RigidOverrides> = {}, rendererOptions: WebGLHarnessOptions = {}) {
  const h = createWebGLRendererForPost(Object.assign({ fresh }, rendererOptions));
  const api = h.env.context.__gosx_scene3d_api;
  const F32 = vm.runInContext("Float32Array", h.env.context);
  const U32 = vm.runInContext("Uint32Array", h.env.context);
  const vertices = { count:3, immutable:true, revision:0, _rigidPool:true,
    positions:new F32([-.1,0,0, .1,0,0, 0,.2,0]),
    normals:new F32([0,0,1, 0,0,1, 0,0,1]),
    uvs:new F32([0,0,1,0,.5,1]), tangents:new F32([1,0,0,1, 1,0,0,1, 1,0,0,1]),
    indices:new U32([0,1,2]) };
  const objects = xs.map((x, index) => Object.assign({
    id:"effect-"+index, kind:"mesh", vertices, _rigidMaterialProfileStable:true,
    _rigidSharedAppearance:true,
    pickable:false, visible:true, castShadow:false, receiveShadow:false,
    materialKind:"standard", color:"#669966", opacity:1, roughness:.5, metalness:0,
    wireframe:false, blendMode:"opaque", renderPass:"opaque", depthWrite:true,
    scaleX:1, scaleY:1, scaleZ:1, x:0, y:0, z:0,
    rotationX:0, rotationY:0, rotationZ:0,
    parentMatrix:new F32([1,0,0,0, 0,1,0,0, 0,0,1,0, x,0,0,1]),
  }, overrides[index] || {}));
  const build = (source: object[] = objects, capabilities: BundleCapabilities = { retainedGeometry:true, rigidImportedBatches:true }): MeshBundle =>
    api.createSceneRenderBundle(320,180,"#000000",{x:0,y:0,z:6,fov:72,near:.05,far:128},
      source,[],[],[],[],{},0,[],[],[],[],[],0,false,capabilities);
  return { ...h, api, F32, vertices, objects, build };
}

for (const fresh of [true, false]) {
  test(`WebGL ${fresh ? "source" : "generated"} builds early rigid imported cohorts across 0/1/2 membership`, () => {
    const h = earlyRigidFixture(fresh, [1,2]);
    assert.equal(h.build([]).meshObjects.length, 0);
    const one = h.build([h.objects[0]]);
    assert.equal(one.meshObjects.length, 1);
    assert.equal(one.meshObjects[0]._rigidImportedBatch, true);
    assert.equal(one.meshObjects[0].instanceCount, 1);
    assert.equal(one.meshObjects[0].modelMatrix![12], 1);
    const stableID = one.meshObjects[0].id;
    assert.equal(h.build([]).meshObjects.length,0);
    assert.equal(h.build([h.objects[0]]).meshObjects[0].id,stableID,
      "an empty wave must not discard the recent cohort identity");
    const two = h.build();
    assert.equal(two.meshObjects.length, 1);
    assert.equal(two.meshObjects[0].id, stableID);
    assert.equal(two.meshObjects[0].instanceCount, 2);
    assert.deepEqual(Array.from(two.meshObjects[0].instanceMatrices!,matrix=>matrix[12]),[1,2]);
    h.objects[0].parentMatrix[12] = 4;
    const moved = h.build([h.objects[0]]);
    assert.equal(moved.meshObjects[0].id, stableID);
    assert.equal(moved.meshObjects[0].modelMatrix![12], 4,
      "a 1-member cohort must carry the current pose for the ordinary draw fallback");
    const firstPlan=h.api.prepareScene(one,one.camera,{width:320,height:180},null,{});
    const movedPlan=h.api.prepareScene(moved,moved.camera,{width:320,height:180},firstPlan,{});
    assert.equal(movedPlan,firstPlan,"pose-only cohort changes keep the prepared pass identity");
    assert.equal(movedPlan.pbrPasses.opaque[0],moved.meshObjects[0],
      "the cache-hit planner must still route the current cohort transform record");
    h.renderer.dispose();
  });
}

test("early rigid imported cohorts fail closed for unsafe and backend-fallback records", () => {
  const h = earlyRigidFixture(true, [0,1,2,3], {
    1:{pickable:true}, 2:{castShadow:true}, 3:{opacity:"var(--mesh-opacity)"},
  });
  const bundle = h.build();
  assert.equal(bundle.meshObjects.length, 4, "one safe cohort plus three ordinary unsafe records");
  assert.equal(bundle.meshObjects.filter(object=>object._rigidImportedBatch===true).length, 1);
  assert.equal(bundle.meshObjects.filter(object=>object._rigidImportedBatch!==true).length, 3);
  const fallback = h.build([h.objects[0],h.objects[1]], {retainedGeometry:true});
  assert.equal(fallback.meshObjects.length, 2);
  assert.equal(fallback.meshObjects.some(object=>object._rigidImportedBatch===true), false,
    "renderers without the explicit capability retain the per-object contract");
  h.renderer.dispose();
});

test("a model's planar-mirror participation reaches every mesh object it makes, and a model that says nothing participates", () => {
  const env = importedMeshRuntime();
  const raw = () => vm.runInContext(`({
    id: "dome", kind: "gltf-mesh", wireframe: false, material: { kind: "standard", color: "#5b7580" },
    vertices: { count: 3, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1]), tangents: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]) } })`, env.context);
  const hooks = env.context.__meshTest, api = env.context.__gosx_scene3d_api;
  const modelWith = (extra: { planarReflection?: boolean }) =>
    hooks.normalize(vm.runInContext(`(${JSON.stringify(Object.assign({ id: "sky", scaleX: 1, scaleY: 1, scaleZ: 1 }, extra))})`, env.context), 0);
  // The model record keeps what its author wrote; absent stays absent so that it overrides nothing.
  assert.deepEqual([modelWith({}).planarReflection, modelWith({ planarReflection: true }).planarReflection, modelWith({ planarReflection: false }).planarReflection], [undefined, true, false]);
  const objects = [undefined, true, false].map((value) => hooks.instantiate(raw(), modelWith(value === undefined ? {} : { planarReflection: value }), "sky", 0, []));
  assert.deepEqual(objects.map((object) => object.planarReflection), [true, true, false], "the mesh object takes the model's value; no value means participates");
  const bundle: MeshBundle = api.createSceneRenderBundle(320, 180, "#000000", { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
    objects.map((object, index) => Object.assign(object, { id: "sky-" + index })), [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  assert.deepEqual(Array.from(bundle.meshObjects, (record) => record.planarReflection), [true, true, false]);
  assert.deepEqual(Array.from(api.sceneReflectOpaqueList(bundle.meshObjects, bundle.materials), (record: MeshRecord) => record.id), ["sky-0", "sky-1"],
    "the mirror leaves out the dome that opts out");
});

test("a SetModels change of planarReflection reaches the mesh objects of a hydrated model, and a record without the key restores the default", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/prepared.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "gltf.js");
  const api = env.context.__gosx_scene3d_api, state: HydratedState = api.createSceneState({ scene: { models: [] } });
  const flags = () => Array.from([...state.objects.values()].filter((object) => object.id.startsWith("dome/")), (object) => object.planarReflection);
  const setModels = (extra: { planarReflection?: boolean }) => api.applySceneCommands(state, [{ kind: 10, data: { models: [Object.assign({ id: "dome", src: "/prepared.glb", x: 7 }, extra)] } }]);
  state.models = [env.context.__meshTest.normalize({ id: "dome", src: "/prepared.glb", x: 7 }, 0)];
  await env.context.__meshTest.hydrate(state, null);
  assert.deepEqual(flags(), [true], "a model that says nothing participates");
  await setModels({ planarReflection: false });
  assert.deepEqual(flags(), [false], "a diff that opts the model out reaches its meshes");
  await setModels({ planarReflection: true });
  assert.deepEqual(flags(), [true]);
  await setModels({ planarReflection: false });
  await setModels({});
  assert.deepEqual(flags(), [true], "a record that drops the key restores the default");
});

for (const fresh of [true, false]) {
  test(`${fresh ? "source" : "generated"} early rigid imported cohorts keep meshes with different planar-mirror participation apart`, () => {
    // Two of four otherwise identical meshes opt out of the sea's planar mirror. One record cannot say both, so they form two cohorts.
    const h = earlyRigidFixture(fresh, [1,2,3,4], {0:{planarReflection:false}, 1:{planarReflection:false}});
    const split = h.build().meshObjects.filter(object=>object._rigidImportedBatch===true);
    assert.deepEqual(Array.from(split,record=>[record.planarReflection,record.instanceCount]).sort(), [[false,2],[true,2]]);
    assert.deepEqual(Array.from(h.api.sceneReflectOpaqueList(split,[]),(record: MeshRecord)=>record.planarReflection), [true],
      "the mirror draws the participating cohort only");
    // Without the key every mesh participates and the four share one cohort again.
    const plain = earlyRigidFixture(fresh, [1,2,3,4]).build().meshObjects.filter(object=>object._rigidImportedBatch===true);
    assert.deepEqual(Array.from(plain,record=>[record.planarReflection,record.instanceCount]), [[true,4]]);
    h.renderer.dispose();
  });
}

test("early rigid imported cohorts require an explicit shared-appearance contract", () => {
  const h=earlyRigidFixture(true,[0,1],{0:{_rigidSharedAppearance:false},1:{_rigidSharedAppearance:false}});
  const ordinary=h.build();
  assert.equal(ordinary.meshObjects.length,2);
  assert.equal(ordinary.meshObjects.some(object=>object._rigidImportedBatch===true),false,
    "the default path keeps individual record IDs available to scene-node CSS");
  h.objects[0]._rigidSharedAppearance=true;
  h.objects[1]._rigidSharedAppearance=true;
  const shared=h.build();
  assert.equal(shared.meshObjects.length,1);
  assert.equal(shared.meshObjects[0]._rigidImportedBatch,true);
  h.renderer.dispose();
});

test("failed instanced shader preflight preserves ordinary imported records", () => {
  const h=earlyRigidFixture(true,[0,1],{}, {rejectShaderSources:["in mat4 a_instanceMatrix;"]});
  assert.equal(h.renderer.supportsRigidImportedBatches,false);
  // What the mount tells the builder about this renderer.
  const mountSource=require("node:fs").readFileSync(require("node:path").join(__dirname,"../runtime/scene3d/mount.ts"),"utf8");
  assert.match(mountSource,/objectBatches: renderer\?\.kind !== "webgl" \|\| renderer\.supportsRigidImportedBatches === true,/);
  const bundle=h.build(h.objects,{retainedGeometry:true,
    rigidImportedBatches:h.renderer.supportsRigidImportedBatches,
    objectBatches:h.renderer.supportsRigidImportedBatches});
  assert.equal(bundle.meshObjects.length,2,"shader failure must not collapse records that the fallback cannot draw");
  assert.equal(bundle.meshObjects.some(object=>object._rigidImportedBatch===true),false);
  h.renderer.dispose();
});

test("dynamic registered materials and explicit geometry revisions bypass stale cohort descriptors", () => {
  const h=earlyRigidFixture(true,[0]);
  let pulse=0;
  h.api.registerSceneMaterialProfile("pulse-shell",{shaderData:()=>[1,++pulse,1]});
  const dynamic=Object.assign({},h.objects[0],{materialKind:"pulse-shell"});
  const firstDynamic=h.build([dynamic]);
  const secondDynamic=h.build([dynamic]);
  assert.equal(firstDynamic.meshObjects[0]._rigidImportedBatch,undefined);
  assert.equal(secondDynamic.meshObjects[0]._rigidImportedBatch,undefined);
  assert.ok(secondDynamic.materials[0].shaderData[1]>firstDynamic.materials[0].shaderData[1],
    "a registered shader-data factory keeps its per-frame external-state contract");
  h.api.unregisterSceneMaterialProfile("pulse-shell");
  const first=h.build();
  const firstID=first.meshObjects[0].id;
  h.vertices.revision=1;
  h.vertices.positions[0]=-2;
  const revised=h.build();
  assert.equal(revised.meshObjects[0].geometryRevision,1);
  assert.notEqual(revised.meshObjects[0].id,firstID);
  assert.ok(revised.meshObjects[0].bounds.minX<-1,
    "revision changes must recompute local bounds instead of reusing a cached descriptor");
  h.renderer.dispose();
});

test("early rigid imported cohorts preserve per-instance side-frustum culling and stream cleanup", () => {
  const h = earlyRigidFixture(true, [0,100]);
  let bundle = h.build();
  h.renderer.render(bundle,{cssWidth:320,cssHeight:180,width:320,height:180});
  const firstDraws = h.canvas.getContext("webgl2").ops.filter(op=>op[0]==="drawElements");
  assert.equal(firstDraws.length,1,"one surviving member uses the ordinary retained draw with its current matrix");
  assert.equal(bundle.meshObjects[0].modelMatrix![12],0);
  const stableID = bundle.meshObjects[0].id;
  h.objects[1].parentMatrix[12] = .5;
  bundle = h.build();
  assert.equal(bundle.meshObjects[0].id,stableID);
  h.renderer.render(bundle,{cssWidth:320,cssHeight:180,width:320,height:180});
  assert.equal(h.canvas.getContext("webgl2").ops.filter(op=>op[0]==="drawElementsInstanced").at(-1)![5],2);
  const removedAt = h.canvas.getContext("webgl2").ops.length;
  bundle = h.build([]);
  bundle.points=[{id:"keep",count:1,positions:new h.F32([0,0,0]),color:"#fff"}];
  h.renderer.render(bundle,{cssWidth:320,cssHeight:180,width:320,height:180});
  assert.ok(h.canvas.getContext("webgl2").ops.slice(removedAt).some(op=>op[0]==="deleteBuffer"),
    "zero membership retires the cohort transform stream while retained geometry follows its pool policy");
  const repopulatedAt=h.canvas.getContext("webgl2").ops.length;
  bundle=h.build([h.objects[0],h.objects[1]]);
  assert.equal(bundle.meshObjects[0].id,stableID);
  h.renderer.render(bundle,{cssWidth:320,cssHeight:180,width:320,height:180});
  assert.equal(h.canvas.getContext("webgl2").ops.slice(repopulatedAt)
    .filter(op=>op[0]==="bufferData" && op[3]===h.canvas.getContext("webgl2").STATIC_DRAW).length,0,
    "repopulation reuses retained geometry while creating only a fresh transform stream");
  const resizedAt=h.canvas.getContext("webgl2").ops.length;
  h.renderer.render(h.build([h.objects[0]]),{cssWidth:320,cssHeight:180,width:320,height:180});
  h.renderer.render(h.build([h.objects[0],h.objects[1]]),{cssWidth:320,cssHeight:180,width:320,height:180});
  assert.equal(h.canvas.getContext("webgl2").ops.slice(resizedAt)
    .filter(op=>op[0]==="bufferData" && op[4]===h.canvas.getContext("webgl2").DYNAMIC_DRAW).length,0,
    "1-to-many membership must reuse geometric CPU and GPU transform capacity");
  h.renderer.dispose();
});

test("early rigid cohort identity cache is bounded across immutable appearance replacement", () => {
  const h=earlyRigidFixture(true,[0]);
  const first=h.build().meshObjects[0].id;
  for(let index=1;index<=40;index++) {
    const object=Object.assign({},h.objects[0],{id:"variant-"+index,color:"#"+index.toString(16).padStart(6,"0")});
    assert.equal(h.build([object]).meshObjects.length,1);
  }
  const restored=Object.assign({},h.objects[0],{id:"restored"});
  assert.notEqual(h.build([restored]).meshObjects[0].id,first,
    "the per-geometry cache must evict old appearance keys instead of growing without bound");
  h.renderer.dispose();
});

test("early rigid imported cohorts reduce an 832-member bundle to one planner record", () => {
  const h=earlyRigidFixture(true,Array.from({length:832},(_,i)=>(i%32)*.05-1));
  const batched=h.build();
  // One record per object: ordinary meshes would otherwise batch too.
  const fallback=h.build(h.objects,{retainedGeometry:true,objectBatches:false});
  assert.equal(batched.meshObjects.length,1);
  assert.equal(batched.meshObjects[0].instanceCount,832);
  assert.equal(fallback.meshObjects.length,832);
  assert.equal(batched.retainedMeshObjectCount,fallback.retainedMeshObjectCount);
  assert.equal(batched.retainedMeshVertexCount,fallback.retainedMeshVertexCount);
  h.renderer.dispose();
});

for (const fresh of [true, false]) {
  test(`WebGL ${fresh ? "source" : "generated"} batches shared indexed geometry and retires its streams`, () => {
    const h = rigidBatchFixture(fresh);
    h.render();
    let draws = h.gl.ops.filter(op => op[0] === "drawElementsInstanced");
    assert.equal(draws.length, 1);
    assert.equal(draws[0][5], 100, "one indexed GPU call must render the whole compatible group");
    const warm = h.gl.ops.length;
    for (let frame = 0; frame < 180; frame++) {
      h.bundle.meshObjects.forEach((obj, i) => obj.modelMatrix[12] = .01*Math.sin(frame+i));
      h.render();
    }
    assert.equal(h.gl.ops.slice(warm).filter(op => op[0] === "createBuffer").length, 0);
    assert.equal(h.gl.ops.slice(warm).filter(op => op[0] === "drawElementsInstanced").length, 180);
    const removed = h.gl.ops.length;
    h.bundle.meshObjects = [];
    h.bundle.points = [{ id:"keep",count:1,positions:new Float32Array([0,0,0]),color:"#fff" }];
    h.render();
    assert.ok(h.gl.ops.slice(removed).filter(op => op[0] === "deleteBuffer").length >= 4,
      "geometry and transform buffers must retire after the group disappears");
    h.renderer.dispose();
  });
}

test("pooled swarm geometry survives an empty wave and expires within its residency window", () => {
  const h=rigidBatchFixture(true,10), actors=h.bundle.meshObjects;
  actors[0].vertices._rigidPool=true;
  h.render();
  h.bundle.meshObjects=[];
  h.bundle.points=[{id:"keep",count:1,positions:new Float32Array([0,0,0]),color:"#fff"}];
  for(let i=0;i<20;i++) h.render();
  const start=h.gl.ops.length;
  h.bundle.meshObjects=actors; h.render();
  const uploads=h.gl.ops.slice(start).filter(op=>op[0]==="bufferData" && op[3]===h.gl.STATIC_DRAW);
  assert.equal(uploads.length,0,"respawning a warm type must not upload static vertices again");
  h.bundle.meshObjects=[];
  const removed=h.gl.ops.length;
  for(let i=0;i<122;i++) h.render();
  assert.ok(h.gl.ops.slice(removed).filter(op=>op[0]==="deleteBuffer").length>=4,"idle pool must release its GPU handles");
  h.renderer.dispose();
});

test("pooled swarm geometry retains a returning wave between 32 and 48 MiB", () => {
  const h=rigidBatchFixture(true,1), F32=vm.runInContext("Float32Array",h.env.context);
  const padded=new F32(3*400000);
  padded.set([-.1,0,0,.1,0,0,0,.2,0]);
  const base=h.bundle.meshObjects[0];
  const actors=Array.from({length:4},(_,index)=>Object.assign({},base,{
    id:"heavy-pool-"+index,
    vertices:Object.assign({},base.vertices,{count:400000,positions:padded,normals:padded,_rigidPool:true}),
    vertexCount:400000,
    modelMatrix:new F32(base.modelMatrix),
  }));
  h.bundle.meshObjects=actors;
  h.render();
  const warm=h.renderer.diagnostics().retainedGeometry;
  h.bundle.meshObjects=[];
  h.bundle.points=[{id:"keep",count:1,positions:new F32([0,0,0]),color:"#fff"}];
  h.render();
  const idle=h.renderer.diagnostics().retainedGeometry;
  assert.ok(idle.idleBytes!>32*1024*1024,
    `the measured returning wave must exceed the former 32 MiB limit (got ${idle.idleBytes})`);
  assert.ok(idle.idleBytes!<=48*1024*1024,"idle residency remains within its bounded 48 MiB limit");
  assert.equal(idle.retirements,warm.retirements,"the complete sub-48 MiB wave must remain resident");
  const start=h.gl.ops.length;
  h.bundle.meshObjects=actors;
  h.render();
  assert.equal(h.gl.ops.slice(start).filter(op=>op[0]==="bufferData" && op[3]===h.gl.STATIC_DRAW).length,0,
    "the returning wave must reuse every retained static vertex stream");
  const beforeRevision=h.renderer.diagnostics().retainedGeometry;
  actors[0].vertices.revision=1;
  actors[0].geometryRevision=1;
  h.render();
  assert.equal(h.renderer.diagnostics().retainedGeometry.revisionInvalidations,beforeRevision.revisionInvalidations+1,
    "an explicit revision must still invalidate pooled geometry");
  h.renderer.dispose();
});

test("instanced GLB sharedAppearance reaches only opted-in rigid wrappers", async () => {
  const env=importedMeshRuntime({fetchRoutes:{"/actor.glb":{bytes:buildMinimalGLBBytes()}}});
  runScript(freshFeatureBundleSource("scene3d-gltf"),env.context,"bootstrap-feature-scene3d-gltf.js");
  const api=env.context.__gosx_scene3d_api;
  const state: HydratedState=api.createSceneState({scene:{instancedGLBMeshes:[
    {id:"shared",src:"/actor.glb",sharedAppearance:true,instances:[{id:"one"}]},
    {id:"styled",src:"/actor.glb",instances:[{id:"two"}]},
  ]}});
  await env.context.__meshTest.hydrate(state,null);
  const objects=Array.from(state.objects.values());
  const shared=objects.find(object=>object.id.startsWith("shared/one/"))!;
  assert.equal(shared._rigidSharedAppearance,true);
  assert.equal(objects.find(object=>object.id.startsWith("styled/two/"))!._rigidSharedAppearance,false);
  await api.applySceneCommands(state,[{kind:11,data:{instancedGLBMeshes:[
    {id:"shared",src:"/actor.glb",instances:[{id:"one"}]},
    {id:"styled",src:"/actor.glb",instances:[{id:"two"}]},
  ]}}]);
  const cleared=Array.from(state.objects.values()).find(object=>object.id.startsWith("shared/one/"))!;
  assert.notEqual(cleared,shared,"clearing the contract must invalidate the trusted hydration template");
  assert.equal(cleared._rigidSharedAppearance,false,"an omitted replacement field restores exact per-node CSS semantics");
});

test("rigid batches separate materials, preserve alpha draws and omit view-culled actors", () => {
  const h = rigidBatchFixture(true, 10);
  h.bundle.materials.push({key:"other",kind:"standard",color:"#336699",renderPass:"opaque",opacity:1});
  h.bundle.materials.push({key:"glass",kind:"standard",color:"#ffffff",renderPass:"alpha",opacity:.2});
  h.bundle.meshObjects.slice(4,7).forEach(obj=>obj.materialIndex=1);
  h.bundle.meshObjects[7].materialIndex = 2;
  h.bundle.meshObjects[8].viewCulled = true;
  h.bundle.meshObjects[9].viewCulled = true;
  h.render();
  assert.deepEqual(h.gl.ops.filter(op=>op[0]==="drawElementsInstanced").map(op=>op[5]).sort(), [3,4]);
  assert.equal(h.gl.ops.filter(op=>op[0]==="drawElements").length, 1, "alpha object keeps the sorted regular draw path");
  h.renderer.dispose();
});

test("shadow depth pass instances the same shared geometry", () => {
  const h = rigidBatchFixture(true, 40);
  h.bundle.lights = [{ kind:"directional",color:"#ffffff",intensity:1,x:0,y:5,z:3,
    directionX:-.4,directionY:-1,directionZ:-.3,castShadow:true,shadowSize:256 }];
  h.render();
  const draws = h.gl.ops.filter(op=>op[0]==="drawElementsInstanced");
  assert.equal(draws.length, 2, "one depth and one color draw for forty casters");
  assert.ok(draws.every(op=>op[5]===40));
  assert.equal(h.gl.ops.filter(op=>op[0]==="drawElements").length, 0);
  h.renderer.dispose();
});

test("side-frustum culling skips off-camera color draws while preserving their shadows", () => {
  const h = rigidBatchFixture(true, 10);
  h.bundle.lights = [{kind:"directional",color:"#ffffff",intensity:1,x:0,y:5,z:3,
    directionX:-.4,directionY:-1,directionZ:-.3,castShadow:true,shadowSize:256}];
  h.bundle.meshObjects.forEach((obj,i) => {
    const x=i<6?0:80;
    obj.modelMatrix[12]=x;
    obj.bounds={minX:x-.2,maxX:x+.2,minY:0,maxY:.2,minZ:-.1,maxZ:.1};
  });
  h.render();
  const counts=h.gl.ops.filter(op=>op[0]==="drawElementsInstanced").map(op=>op[5]).sort();
  assert.deepEqual(counts,[4,6,6],"six visible actors receive color+shadow; four off-camera actors receive shadow only");
  h.renderer.dispose();
});

test("hundreds of fresh instance arrays reuse stream buffers and retire removed batches", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = api.createSceneRenderBundle(320, 180, "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
    [], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
  bundle.materials = [{ key: "effect", kind: "standard", color: "#ffffff", renderPass: "alpha", opacity: .2 }];
  const gl = h.canvas.getContext("webgl2")!;
  const render = () => h.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
  function update(frame: number) {
    bundle.instancedMeshes = [{ id: "live-fx", kind: "box", materialIndex: 0, count: 1,
      transforms: [1,0,0,0, 0,1,0,0, 0,0,1,0, frame/100,0,0,1], colors: [frame % 2 ? "#44ccff" : "#ffcc44"] }];
    render();
  }
  update(0);
  const start = gl.ops.length;
  for (let frame = 1; frame <= 240; frame++) update(frame);
  assert.equal(gl.ops.slice(start).filter(op => op[0] === "createBuffer").length, 0,
    "fresh command arrays must not allocate a new GPU buffer each frame");
  assert.ok(gl.ops.slice(start).filter(op => op[0] === "bufferSubData").length >= 480,
    "reusing buffers must still upload changed transforms and colors");
  const removed = gl.ops.length;
  bundle.instancedMeshes = [];
  // Keep an ordinary drawable so this exercises frame retirement, not dispose.
  bundle.points = [{ id: "keep-rendering", count: 1, positions: new Float32Array([0,0,0]), color: "#fff" }];
  render();
  assert.equal(gl.ops.slice(removed).filter(op => op[0] === "deleteBuffer").length, 2);
  h.renderer.dispose();
});

test("rigid imported mesh snapshots retain attributes and invalidate after a live transform", () => {
  const env = importedMeshRuntime();
  const F32 = vm.runInContext("Float32Array", env.context);
  const raw = vm.runInContext(`({
    id: "triangle", kind: "gltf-mesh", wireframe: false,
    material: { kind: "standard", color: "#5b7580" },
    vertices: { count: 3, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
      tangents: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]) },
  })`, env.context);
  const model = env.context.__meshTest.normalize(vm.runInContext('({ id: "actor", x: 2, y: 0, z: 0, scaleX: 1, scaleY: 1, scaleZ: 1, static: true })', env.context), 0);
  const matrixCalls = env.context.__meshTest.countMatrices();
  const object = env.context.__meshTest.instantiate(raw, model, "actor", 0, []);
  const smallMatrixCalls = matrixCalls();
  assert.equal(object.vertices.immutable, true);
  assert.equal(object.vertices.revision, 0);
  assert.equal(object.vertices.positions[0], 2);
  const api = env.context.__gosx_scene3d_api;
  const bundle = api.createSceneRenderBundle(320, 180, "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
    [object], [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  assert.equal(bundle.retainedMeshObjectCount, 1);
  const retainedAgain = api.createSceneRenderBundle(320, 180, "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
    [object], [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  for (const key of ["worldMeshPositions", "worldMeshColors", "worldMeshNormals", "worldMeshUVs", "worldMeshTangents"] as const) {
    assert.ok(bundle[key] instanceof F32, key);
    assert.equal(bundle[key].length, 0, key);
    assert.notEqual(bundle[key], retainedAgain[key], `${key} empty output remains bundle-owned`);
  }
  model.x = 5;
  const record = { staticModel: true, model, objectIDs: [object.id] };
  const state = { objects: new Map([[object.id, object]]) };
  assert.equal(env.context.__meshTest.transform(state, record), true);
  assert.equal(object.vertices.revision, 1);
  assert.equal(object.vertices.positions[0], 5);
  assert.equal(raw.vertices.positions[0], 0, "live transforms cannot mutate the shared asset");
  raw.vertices.count = 3000;
  for (const [key, width] of [["positions", 3], ["normals", 3], ["uvs", 2], ["tangents", 4]] as const) {
    raw.vertices[key] = new F32(raw.vertices.count * width);
  }
  const beforeLarge = matrixCalls();
  env.context.__meshTest.instantiate(raw, model, "large-actor", 0, []);
  assert.ok(matrixCalls() - beforeLarge <= smallMatrixCalls + 2,
    "increasing the vertex count 1000x must not repeat TRS/inverse matrix construction per vertex");
});

for (const fresh of [true, false]) {
  test(`WebGL ${fresh ? "source" : "generated"} draws HTML texture surfaces without world lines`, async () => {
    const harness = createWebGLRendererForPost({ fresh });
    const api = harness.env.context.__gosx_scene3d_api;
    const html = api.normalizeSceneHTML({ id: "panel", mode: "texture", html: "<b>STATUS</b>",
      surfaceWidth: 2, surfaceHeight: 1, rotationX: -Math.PI / 2,
      textureKey: "data:image/svg+xml,<svg/>", textureWidth: 256, textureHeight: 128,
      textureReady: true }, 0, null);
    const bundle = api.createSceneRenderBundle(320, 180, "#000000",
      { x: 0, y: 0, z: 6, fov: 72, near: .05, far: 128 },
      [], [], [], [html], [], {}, 0, [], [], [], [], [], 0, false);
    assert.equal(bundle.worldVertexCount, 0);
    assert.equal(bundle.surfaces.length, 1);
    const gl = harness.canvas.getContext("webgl2")!;
    const start = gl.ops.length;
    harness.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
    assert.equal(gl.ops.slice(start).filter(op => op[0] === "drawArrays" && op[1] === gl.TRIANGLES).length, 0,
      "pending HTML textures must not draw a white placeholder");
    await flushAsyncWork();
    harness.renderer.render(bundle, { cssWidth: 320, cssHeight: 180, width: 320, height: 180 });
    const draws = gl.ops.slice(start).filter(op => op[0] === "drawArrays" && op[1] === gl.TRIANGLES && op[3] === 6);
    assert.equal(draws.length, 1, "the panel must issue its own textured triangle draw");
    harness.renderer.dispose();
  });
}


test("instance-only hydration retains the static deck and bounds its cache to the current generation", async () => {
  const env = importedMeshRuntime({ fetchRoutes: {
    "/models/deck.glb": { bytes: buildMinimalGLBBytes() },
    "/models/hero.glb": { bytes: buildMinimalGLBBytes() },
  } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const state: HydratedState = api.createSceneState({ scene: {
    models: [{ id: "deck", src: "/models/deck.glb", static: true }],
    instancedGLBMeshes: [{ id: "heroes", src: "/models/hero.glb", instances: [{ id: "one", x: 0 }] }],
  } });
  const hydrate = () => env.context.__meshTest.hydrate(state, null);
  assert.equal((await hydrate()).committed, true);
  const find = (prefix: string) => Array.from(state.objects.values()).find(object => object.id.startsWith(prefix));
  const deck = find("deck/");
  const initialHero = find("heroes/one/");
  assert.ok(deck && initialHero, "real GLB stages must emit both the static deck and the moving instance");
  assert.equal(state._hydratedModelRecords.staticModels.size, 1);
  for (let x = 1; x <= 8; x++) {
    state.instancedGLBMeshes[0].instances[0].x = x;
    assert.equal((await hydrate()).committed, true);
    assert.equal(find("deck/"), deck);
    assert.equal(find("deck/")!.vertices.positions, deck.vertices.positions);
    assert.equal(find("heroes/one/")!.vertices.positions, initialHero.vertices.positions);
    assert.equal(find("heroes/one/")!.parentMatrix[12], x);
    assert.equal(state._hydratedModelRecords.staticModels.size, 1);
  }
  state.models[0].x = 4;
  await hydrate();
  const movedDeck = find("deck/")!;
  assert.notEqual(movedDeck.vertices.positions, deck.vertices.positions);
  assert.equal(movedDeck.vertices.positions[0], deck.vertices.positions[0] + 4);
  state.models[0].materialOverride = { color: "#112233" };
  await hydrate();
  const recoloredDeck = find("deck/")!;
  assert.notEqual(recoloredDeck, movedDeck);
  assert.equal(recoloredDeck.color, "#112233");
  state._modelTextureVariantScope = { key: "different-texture-backend" };
  await hydrate();
  assert.notEqual(find("deck/"), recoloredDeck, "texture backend changes must invalidate staged mesh reuse");
  const committedDeck = find("deck/");
  const committedCache = state._hydratedModelRecords.staticModels;
  state._modelOwner = () => false;
  assert.equal((await hydrate()).stale, true);
  assert.equal(find("deck/"), committedDeck);
  assert.equal(state._hydratedModelRecords.staticModels, committedCache,
    "a stale generation must preserve the committed objects and cache");
  state._modelOwner = () => true;
  state.models[0].animation = "idle";
  await hydrate();
  assert.equal(state._hydratedModelRecords.staticModels.size, 0,
    "animation declarations cannot reuse static stages even when their clip is absent");
  state.models[0].animation = "";
  state.models[0]._live = [{ event: "deck-pose" }];
  await hydrate();
  assert.equal(state._hydratedModelRecords.staticModels.size, 0,
    "live-bound declarations cannot reuse static stages");
  state.models = [];
  await hydrate();
  assert.equal(state._hydratedModelRecords.staticModels.size, 0);
  assert.equal(find("deck/"), undefined);
});

test("spawning and clearing waves preserve survivor wrappers and isolate failed stages", async () => {
  const env=importedMeshRuntime({fetchRoutes:{"/actor.glb":{bytes:buildMinimalGLBBytes()},"/missing.glb":{ok:false,status:500,text:"unavailable"}}});
  runScript(freshFeatureBundleSource("scene3d-gltf"),env.context,"bootstrap-feature-scene3d-gltf.js");
  const api=env.context.__gosx_scene3d_api;
  const state: HydratedState=api.createSceneState({scene:{models:[{id:"survivor",src:"/actor.glb",x:1}]}});
  const hydrate=()=>env.context.__meshTest.hydrate(state,null);
  const models=(values: ModelDeclaration[])=>{state.models=values.map(env.context.__meshTest.normalize);};
  await hydrate();
  const survivor=Array.from(state.objects.values())[0];
  const vertexTransforms=env.context.__meshTest.countVertexTransforms();
  const vertexCopies=env.context.__meshTest.countVertexCopies();
  for(let wave=0;wave<12;wave++) {
    models([{id:"survivor",src:"/actor.glb",x:wave},...Array.from({length:20},(_,i)=>({id:`wave${wave}-${i}`,src:"/actor.glb",x:i}))]);
    await hydrate();
    assert.equal(state.objects.get(survivor.id),survivor,"spawn must not invalidate every survivor's caches");
    assert.equal(survivor.parentMatrix[12],wave);
    state.models=state.models.slice(0,1); await hydrate();
    assert.equal(state.objects.size,1);
    assert.equal(state.objects.get(survivor.id),survivor);
  }
  assert.equal(vertexTransforms(),0,"new identities must reuse decoded geometry before doing any vertex transforms");
  assert.equal(vertexCopies(),0,"warmed spawn must not copy immutable vertex arrays during normalization");
  const pose=survivor.parentMatrix;
  env.context.__meshTest.failLoad("/missing.glb");
  models([{id:"survivor",src:"/actor.glb",x:99},{id:"bad",src:"/missing.glb"}]);
  assert.equal((await hydrate()).committed,false);
  assert.equal(survivor.parentMatrix,pose,"failed spawn must not move the live survivor");
  models([{id:"survivor",src:"/actor.glb",x:99}]); state._modelOwner=()=>false;
  assert.equal((await hydrate()).stale,true);
  assert.equal(survivor.parentMatrix,pose,"superseded spawn must not mutate the live generation");
});

test("rigid actor pose and membership commands preserve survivors without full hydration", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
    { id: "swarm", src: "/actor.glb", instances: [{ id: "one", x: 2 }, { id: "two", x: -2 }] },
  ] } });
  await env.context.__meshTest.hydrate(state, null);
  const generation = state._modelHydrationGeneration;
  const first = Array.from(state.objects.values()).find(o => o.id.startsWith("swarm/one/"))!;
  const vertices = first.vertices.positions;
  const matrices = env.context.__meshTest.countMatrices();
  for (let frame = 0; frame < 60; frame++) {
    await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
      { id: "swarm", src: "/actor.glb", instances: [{ id: "one", x: frame / 10, rotationY: .4 }, { id: "two", x: -2 }] },
    ] } }]);
    assert.equal(state._modelHydrationGeneration, generation);
    assert.equal(state.objects.get(first.id), first);
    assert.equal(first.vertices.positions, vertices);
  }
  assert.equal(matrices(),120,"two actors build one matrix each per submitted pose");
  assert.ok(Math.abs(first.parentMatrix[12] - 5.9) < .00001);
  const second = Array.from(state.objects.values()).find(o => o.id.startsWith("swarm/two/"))!;
  const membershipWork = env.context.__meshTest.countMembershipWork();
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "swarm", src: "/actor.glb", instances: [{ id: "one", x: 7 }, { id: "three", x: 3 }] },
  ] } }]);
  const third = Array.from(state.objects.values()).find(o => o.id.startsWith("swarm/three/"))!;
  assert.equal(state._modelHydrationGeneration, generation, "rigid membership uses its incremental transaction");
  assert.equal(state.objects.get(first.id), first, "survivor wrapper identity must remain stable");
  assert.equal(first.parentMatrix[12], 7);
  assert.equal(state.objects.has(second.id), false, "removed membership must leave the committed object map");
  assert.ok(third);
  assert.equal(third.vertices, first.vertices, "new membership reuses the warmed immutable geometry");
  const work = membershipWork();
  assert.equal(work.expansions, 1,
    "one normalized InstancedGLB snapshot must serve count detection and the async transaction");
  assert.equal(work.clones, 0, "owned InstancedGLB snapshots must not deep-clone every survivor");
  assert.ok(work.keys > 0, "the new member still receives a validated hydration identity");
  assert.equal(work.keyIDs.includes("swarm/one"), false,
    "the indexed survivor should not regenerate its full JSON hydration key");
  assert.equal(state._hydratedModelRecords.rigidInstances.size, 2);
  const before = first.parentMatrix;
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "swarm", src: "/actor.glb", color: "#ff0000", instances: [{ id: "one", x: 8 }] },
  ] } }]);
  assert.ok(state._modelHydrationGeneration > generation, "material changes still use full atomic hydration");
  assert.equal(state._hydratedModelRecords.rigidInstances.size, 1);
  assert.equal(first.parentMatrix, before, "replacing a collection must not mutate an old committed wrapper");
});

test("an instance outside a crowd draws in its color, and only a new color makes new objects", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  for (const fixed of [false, true]) {
    const batch = (x: number, second: string, base = "#bcbcbc") => ({ instancedGLBMeshes: [
      { id: "row", src: "/actor.glb", color: base, static: fixed, palette: ["#ff0000", second],
        instances: [{ id: "one", x, tint: 1 }, { id: "two", tint: 2 }, { id: "three" }] },
    ] });
    const state: HydratedState = api.createSceneState({ scene: batch(0, "#00ff00") });
    await env.context.__meshTest.hydrate(state, null);
    const parts = () => ["one", "two", "three"].map(id => Array.from(state.objects.values()).find(o => o.id.startsWith("row/" + id + "/"))!);
    const colors = () => parts().map(object => object.color);
    // #bcbcbc is half of white in linear light, and so is its product with a full channel.
    assert.deepEqual(colors(), ["rgb(188, 0, 0)", "rgb(0, 188, 0)", "#bcbcbc"]);
    const first = parts();
    await api.applySceneCommands(state, [{ kind: 11, data: batch(2, "#00ff00") }]);
    assert.deepEqual(parts(), first, "a move keeps every object");
    assert.equal(first[0].parentMatrix[12], 2);
    await api.applySceneCommands(state, [{ kind: 11, data: batch(2, "#0000ff") }]);
    assert.deepEqual(colors(), ["rgb(188, 0, 0)", "rgb(0, 0, 188)", "#bcbcbc"]);
    assert.equal(parts()[0], first[0], "an instance with the old color keeps its objects");
    assert.equal(parts()[2], first[2]);
    await api.applySceneCommands(state, [{ kind: 11, data: batch(2, "#0000ff", "#ffffff") }]);
    assert.deepEqual(colors(), ["rgb(255, 0, 0)", "rgb(0, 0, 255)", "#ffffff"]);
    await api.applySceneCommands(state, [{ kind: 11, data: batch(2, "#0000ff", "var(--row)") }]);
    assert.deepEqual(colors(), ["var(--row)", "var(--row)", "var(--row)"], "a page's variable has no color yet");
  }
});

test("batches keep their identity when the instances of a model have many colors", () => {
  const h = earlyRigidFixture(true, Array.from({ length: 50 }, (_, i) => i / 100));
  h.objects.forEach((object, i) => { object.color = `rgb(${i}, 0, 0)`; });
  const ids = () => h.build().meshObjects.map(object => object.id);
  const first = ids();
  assert.equal(new Set(first).size, 50);
  assert.deepEqual(ids(), first);
  assert.deepEqual(ids(), first);
  h.renderer.dispose();
});

test("rigid imported material profiles skip deep comparison until a supported mutable route is used", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
    { id: "swarm", src: "/actor.glb", customUniforms: { pulse: [0.25, 0.75] }, instances: [{ id: "one" }] },
  ] } });
  await env.context.__meshTest.hydrate(state, null);
  const object = Array.from(state.objects.values())[0];
  assert.equal(object._rigidMaterialProfileStable, true);
  const comparisons = env.context.__meshTest.countMaterialInputComparisons();
  const initial = env.context.__meshTest.materialProfile(object);
  assert.equal(env.context.__meshTest.materialProfile(object), initial);
  assert.equal(comparisons(), 0, "engine-owned rigid wrappers must not rescan nested material inputs");

  const uniforms = env.context.__meshTest.resolveUniforms(state, object.id);
  uniforms.pulse[0] = 0.9;
  assert.equal(object._rigidMaterialProfileStable, false, "live inline uniforms permanently invalidate trust");
  const animated = env.context.__meshTest.materialProfile(object);
  assert.notEqual(animated, initial);
  assert.equal(animated.customUniforms.pulse[0], 0.9);
  assert.ok(comparisons() > 0, "mutable wrappers retain the recursive invalidation contract");

  await api.applySceneCommands(state, [{ kind: 3, objectId: object.id, data: { color: "#123456" } }]);
  const patched = state.objects.get(object.id)!;
  assert.notEqual(patched, object);
  assert.equal(patched._rigidMaterialProfileStable, false);
  assert.equal(env.context.__meshTest.materialProfile(patched).color, "#123456");
});

test("incremental additions retain the normalized nested batch snapshot across await", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const initial = { id: "swarm", src: "/actor.glb", customUniforms: { pulse: [0.25, 0.75] }, instances: [{ id: "one" }] };
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [initial] } });
  await env.context.__meshTest.hydrate(state, null);
  const next = { id: "swarm", src: "/actor.glb", customUniforms: { pulse: [0.25, 0.75] }, instances: [{ id: "one" }, { id: "two" }] };
  const pending = api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [next] } }]);
  next.customUniforms.pulse[0] = 9;
  await pending;
  const added = Array.from(state.objects.values()).find(o => o.id.startsWith("swarm/two/"))!;
  assert.equal(added.customUniforms!.pulse[0], 0.25,
    "async staging must observe the once-normalized command snapshot, not later authored mutation");
});

test("mixed ordinary and instanced membership snapshots do not alias later matrix caches", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const state: HydratedState = api.createSceneState({ scene: {
    models: [{ id: "ordinary", src: "/actor.glb", x: 1 }],
    instancedGLBMeshes: [{ id: "effects", src: "/actor.glb", instances: [{ id: "one" }] }],
  } });
  await env.context.__meshTest.hydrate(state, null);
  const ordinary = Array.from(state.objects.values()).find(object => object.id.startsWith("ordinary/"))!;
  state.models[0].x = 3;
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", instances: [{ id: "one" }, { id: "two" }] },
  ] } }]);
  const committedMatrix = ordinary.parentMatrix;
  assert.equal(committedMatrix[12], 3);
  state.models[0].x = 9;
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", instances: [{ id: "one" }, { id: "three" }] },
  ] } }]);
  assert.equal(committedMatrix[12], 3,
    "a persistent ordinary Model matrix cache must not mutate the prior committed snapshot");
  assert.equal(ordinary.parentMatrix[12], 9);
});

test("indexed rigid survivors fall back when a pose becomes mirrored", async () => {
  const makeState = async () => {
    const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
    runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
    const api = env.context.__gosx_scene3d_api;
    const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
      { id: "effects", src: "/actor.glb", instances: [{ id: "one", scaleX: 1 }] },
    ] } });
    await env.context.__meshTest.hydrate(state, null);
    return { env, api, state };
  };
  for (const countChanges of [false, true]) {
    const { api, state } = await makeState();
    const generation = state._modelHydrationGeneration;
    const prior = Array.from(state.objects.values())[0];
    const instances: InstanceDeclaration[] = [{ id: "one", scaleX: -1 }];
    if (countChanges) instances.push({ id: "two" });
    await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
      { id: "effects", src: "/actor.glb", instances },
    ] } }]);
    assert.ok(state._modelHydrationGeneration > generation,
      `${countChanges ? "count-changing" : "pose-only"} reflection must use full hydration`);
    assert.notEqual(Array.from(state.objects.values())[0], prior,
      "the prior positive-determinant wrapper cannot be reused with mirrored winding");
  }
});

test("832 moving rigid wrappers retain constant-time material profile cache hits", async (t) => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const instances = Array.from({ length: 832 }, (_, index) => ({ id: "slot-" + index, x: index / 100 }));
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", customUniforms: { pulse: [0.25, 0.75] }, instances },
  ] } });
  await env.context.__meshTest.hydrate(state, null);
  const objects = Array.from(state.objects.values());
  assert.equal(objects.length, 832);
  for (const object of objects) env.context.__meshTest.materialProfile(object);
  const comparisons = env.context.__meshTest.countMaterialInputComparisons();
  let started = process.hrtime.bigint();
  for (let frame = 0; frame < 60; frame++) {
    for (const object of objects) {
      object.parentMatrix[12] += 0.000001;
      env.context.__meshTest.materialProfile(object);
    }
  }
  const stableMS = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(comparisons(), 0, "pose-only frames must perform no nested material comparisons");

  for (const object of objects) object._rigidMaterialProfileStable = false;
  started = process.hrtime.bigint();
  for (let frame = 0; frame < 60; frame++) {
    for (const object of objects) env.context.__meshTest.materialProfile(object);
  }
  const mutableMS = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(comparisons() >= 832 * 60, "mutable wrappers must retain recursive comparison coverage");
  t.diagnostic(`49,920 material lookups: rigid=${stableMS.toFixed(2)}ms mutable=${mutableMS.toFixed(2)}ms`);
});

test("rigid membership failures and stale additions preserve the complete committed generation", async () => {
  const env = importedMeshRuntime({ fetchRoutes: {
    "/actor.glb": { bytes: buildMinimalGLBBytes() },
    "/missing.glb": { ok: false, status: 500, text: "unavailable" },
  } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const batch = (instances: InstanceDeclaration[]) => ({ id: "swarm", src: "/actor.glb", instances });
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [batch([{ id: "one", x: 1 }])] } });
  await env.context.__meshTest.hydrate(state, null);
  env.context.__meshTest.failLoad("/missing.glb");
  const one = Array.from(state.objects.values())[0];
  const matrix = one.parentMatrix;
  const committed = state._hydratedModelRecords;
  const failed = await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    batch([{ id: "one", x: 9 }]),
    { id: "bad-family", src: "/missing.glb", instances: [{ id: "bad" }] },
  ] } }]);
  assert.equal(failed[0].committed, false);
  assert.equal(state._hydratedModelRecords, committed);
  assert.equal(state.objects.get(one.id), one);
  assert.equal(one.parentMatrix, matrix, "failed staging must not apply a survivor pose early");

  state._modelOwner = () => true;
  const pending = api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    batch([{ id: "one", x: 11 }, { id: "two", x: 2 }]),
  ] } }]);
  state._modelOwner = () => false;
  const stale = await pending;
  assert.equal(stale[0].stale, true);
  assert.equal(state._hydratedModelRecords, committed);
  assert.equal(state.objects.get(one.id), one);
  assert.equal(one.parentMatrix, matrix, "superseded staging must not apply a survivor pose early");

  state._modelOwner = () => true;
  const accepted = await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    batch([{ id: "one", x: 13 }, { id: "two", x: 2 }]),
  ] } }]);
  assert.equal(accepted[0].committed, true);
  const committedMatrix = one.parentMatrix;
  assert.notEqual(committedMatrix, matrix, "a successful transaction owns a fresh matrix snapshot");
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    batch([{ id: "one", x: 17 }, { id: "two", x: 3 }]),
  ] } }]);
  assert.equal(committedMatrix[12], 13, "a later command must not mutate a previously committed matrix snapshot");
  assert.equal(one.parentMatrix[12], 17);
});

test("rigid membership churn retains one survivor and only live records", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const command = (instances: InstanceDeclaration[]) => [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", instances },
  ] } }];
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", instances: [{ id: "anchor" }, { id: "slot-0" }] },
  ] } });
  await env.context.__meshTest.hydrate(state, null);
  const stages = env.context.__meshTest.countStages();
  const membershipWork = env.context.__meshTest.countMembershipWork();
  const generation = state._modelHydrationGeneration;
  const anchor = Array.from(state.objects.values()).find(o => o.id.startsWith("effects/anchor/"))!;
  const vertices = anchor.vertices;
  for (let wave = 1; wave <= 100; wave += 1) {
    await api.applySceneCommands(state, command([{ id: "anchor", x: wave / 10 }, { id: "slot-" + wave, x: wave }]));
    assert.equal(state.objects.get(anchor.id), anchor);
    assert.equal(state.objects.size, 2);
    assert.equal(state._hydratedModelRecords.rigidInstances.size, 2);
    assert.equal(state._hydratedModelRecords.rigidInstancesByID.size, 2,
      "the logical-ID index contains only the current live membership");
    assert.equal(state._hydratedModelRecords.objects.length, 2);
  }
  assert.equal(state._modelHydrationGeneration, generation, "bounded churn must not create full hydration generations");
  assert.equal(stages(), 100, "each churn step stages only its one new member, never every survivor");
  const work = membershipWork();
  assert.ok(work.keys > 0);
  assert.equal(work.keyIDs.some((id: string) => id === "effects/anchor"), false,
    "bounded churn generates hydration identity only for admitted members, not the survivor");
  assert.equal(anchor.vertices, vertices);
  assert.equal(anchor.parentMatrix[12], 10);
});

test("static membership changes fall back instead of leaving derived objects orphaned", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const state: HydratedState = api.createSceneState({ scene: {
    models: [{ id: "deck", src: "/actor.glb", static: true }],
    instancedGLBMeshes: [{ id: "effects", src: "/actor.glb", instances: [{ id: "one" }] }],
  } });
  await env.context.__meshTest.hydrate(state, null);
  const generation = state._modelHydrationGeneration;
  const deck = Array.from(state.objects.values()).find(o => o.id.startsWith("deck/"))!;
  state.models = [];
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    { id: "effects", src: "/actor.glb", instances: [{ id: "one" }, { id: "two" }] },
  ] } }]);
  assert.ok(state._modelHydrationGeneration > generation, "changed static membership must use full hydration");
  assert.equal(state.objects.has(deck.id), false);
  assert.equal(state._hydratedModelRecords.staticModels.size, 0);
  assert.equal(state._hydratedModelRecords.rigidInstances.size, 2);
});

test("a logical pool slot can transfer families while an unrelated sibling keeps identity", async () => {
  const env = importedMeshRuntime({ fetchRoutes: { "/actor.glb": { bytes: buildMinimalGLBBytes() } } });
  runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
  const api = env.context.__gosx_scene3d_api;
  const family = (id: string, instances: InstanceDeclaration[]) => ({ id, src: "/actor.glb", instances });
  const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [
    family("shell", [{ id: "sibling" }, { id: "death-slot-7", x: 1 }]),
    family("metal", [{ id: "steady", x: 2 }]),
  ] } });
  await env.context.__meshTest.hydrate(state, null);
  const generation = state._modelHydrationGeneration;
  const sibling = Array.from(state.objects.values()).find(o => o.id.startsWith("shell/sibling/"))!;
  const oldSlot = Array.from(state.objects.values()).find(o => o.id.startsWith("shell/death-slot-7/"))!;
  await api.applySceneCommands(state, [{ kind: 11, data: { instancedGLBMeshes: [
    family("shell", [{ id: "sibling", x: 4 }]),
    family("metal", [{ id: "steady", x: 2 }, { id: "death-slot-7", x: 8 }]),
  ] } }]);
  const newSlot = Array.from(state.objects.values()).find(o => o.id.startsWith("metal/death-slot-7/"))!;
  assert.equal(state._modelHydrationGeneration, generation);
  assert.equal(state.objects.get(sibling.id), sibling);
  assert.equal(sibling.parentMatrix[12], 4);
  assert.equal(state.objects.has(oldSlot.id), false);
  assert.ok(newSlot);
  assert.equal(newSlot.vertices, sibling.vertices);
  assert.equal(state._hydratedModelRecords.rigidInstances.size, 3);
});

test("shared hydration templates keep per-actor IDs and observe nested overrides and texture scopes", async () => {
  const env=importedMeshRuntime({fetchRoutes:{"/actor.glb":{bytes:buildMinimalGLBBytes()}}});
  runScript(freshFeatureBundleSource("scene3d-gltf"),env.context,"bootstrap-feature-scene3d-gltf.js");
  const api=env.context.__gosx_scene3d_api;
  const batch={id:"swarm",src:"/actor.glb",specularColor:[1,.8,.6],instances:[{id:"a",x:1},{id:"b",x:2}]};
  const state: HydratedState=api.createSceneState({scene:{instancedGLBMeshes:[batch]}});
  await env.context.__meshTest.hydrate(state,null);
  const initial=state._modelHydrationGeneration;
  batch.instances.reverse();batch.instances[0].x=5;
  await api.applySceneCommands(state,[{kind:11,data:{instancedGLBMeshes:[batch]}}]);
  assert.equal(state._modelHydrationGeneration,initial,"reordering identical declarations preserves identity");
  assert.equal(state._hydratedModelRecords.rigidInstances.size,2);
  const actorB=Array.from(state.objects.values()).find(o=>o.id.startsWith('swarm/b/'))!;
  assert.equal(actorB.parentMatrix[12],5);
  batch.specularColor[1]=.25;
  await api.applySceneCommands(state,[{kind:11,data:{instancedGLBMeshes:[batch]}}]);
  assert.ok(state._modelHydrationGeneration>initial,"nested appearance changes create new templates");
  const generation=state._modelHydrationGeneration;
  state._modelTextureVariantScope={key:"changed-scope"};
  await api.applySceneCommands(state,[{kind:11,data:{instancedGLBMeshes:[batch]}}]);
  assert.ok(state._modelHydrationGeneration>generation,"scope remains part of model identity");
});

test("embedded GLB images share one URL across material slots and refresh on re-extraction", () => {
  const env=importedMeshRuntime({});
  let allocations=0;
  env.context.Blob=Blob;
  env.context.URL.createObjectURL=()=>"blob:test/"+(++allocations);
  const source=freshFeatureBundleSource("scene3d-gltf").replaceAll('sceneLoadGLTFModel: sceneLoadGLTFModel,','sceneLoadGLTFModel: sceneLoadGLTFModel, extractForTest: gltfExtractScene,');
  runScript(source,env.context,"bootstrap-feature-scene3d-gltf.js");
  const gltf={asset:{version:"2.0"},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],
    meshes:[{primitives:[0,1,2].map(material=>({attributes:{POSITION:0},material}))}],
    accessors:[{bufferView:0,componentType:5126,count:3,type:"VEC3"}],
    bufferViews:[{buffer:0,byteOffset:0,byteLength:36},{buffer:0,byteOffset:36,byteLength:4}],
    buffers:[{byteLength:40}],images:[{bufferView:1,mimeType:"image/png"}],
    textures:[{source:0},{source:0},{source:0}],materials:[0,1,2].map(index=>({
      pbrMetallicRoughness:{baseColorTexture:{index},metallicRoughnessTexture:{index}},normalTexture:{index}}))};
  const bytes=new Uint8Array(40);new Float32Array(bytes.buffer,0,9).set([0,0,0,1,0,0,0,1,0]);
  const api=env.context.__gosx_scene3d_gltf_api;
  const first=api.extractForTest(gltf,bytes.buffer);
  assert.equal(first.objects.length,3);assert.equal(allocations,1);
  assert.equal(new Set(first.objects.map((o: { material: { texture: string } })=>o.material.texture)).size,1);
  assert.equal(first.objects[0].material.texture,first.objects[0].material.normalMap);
  const second=api.extractForTest(gltf,bytes.buffer);
  assert.equal(allocations,2,"new extraction owns new image bytes");
  assert.notEqual(second.objects[0].material.texture,first.objects[0].material.texture);
});


test("committed actor poses advance through held, rejected and superseded asset loads", async t => {
  for (const mode of ["membership", "full"])
  for (const outcome of ["committed", "failed", "stale"]) await t.test(mode + "/" + outcome, async () => {
    const env = importedMeshRuntime({ fetchRoutes: {
      "/actor.glb": { bytes: buildMinimalGLBBytes() },
      "/slow.glb": outcome === "failed" ? { ok: false, status: 500, text: "unavailable" } : { bytes: buildMinimalGLBBytes() },
    } });
    runScript(freshFeatureBundleSource("scene3d-gltf"), env.context, "bootstrap-feature-scene3d-gltf.js");
    const bridgeSource = freshFeatureBundleSource("scene3d-command");
    runScript(bridgeSource, env.context, "command-runtime.ts");
    const api = env.context.__gosx_scene3d_api;
    const bridge = env.context.__gosx_scene3d_command_bridge;
    const batch = (x: number) => ({ id: "heroes", src: "/actor.glb", instances: [{ id: "hero", x }] });
    const state: HydratedState = api.createSceneState({ scene: { instancedGLBMeshes: [batch(1)] } });
    await env.context.__meshTest.hydrate(state, null);
    const hero = Array.from(state.objects.values()).find(o => o.id.startsWith("heroes/hero/"))!;
    if (outcome === "failed") env.context.__meshTest.failLoad("/slow.glb");
    const release = env.context.__meshTest.holdLoad("/slow.glb");
    t.after(release);
    const commands = mode === "membership" ? [{ kind: 11, data: { instancedGLBMeshes: [batch(1),
      { id: "newcomers", src: "/slow.glb", instances: [{ id: "new", x: 9 }] },
    ] } }] : [{ kind: 10, data: { models: [{ id: "new", src: "/slow.glb", x: 9 }] } }];
    const loading = api.applySceneCommands(state, commands);
    assert.ok(state._modelHydrationPromise, "fixture must hold an actual hydration transaction");
    const handle = {};
    const pose = (x: number) => bridge.applyMountedPoseFrame(state, [{ id: "heroes", instances: [{
      id: "hero", x, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
      scaleX: 1, scaleY: 1, scaleZ: 1, animation: "", animationTime: 0, animationLoop: false,
    }] }], env.context.__meshTest.updatePoses, () => {}, handle);
    for (const x of [2, 3]) {
      assert.equal(pose(x).binary, true);
      assert.equal(state.objects.get(hero.id), hero);
      assert.equal(hero.parentMatrix[12], x, "committed wrapper must advance before the load resolves");
    }
    if (outcome === "stale") {
      await api.applySceneCommands(state, [
        ...(mode === "full" ? [{ kind: 10, data: { models: [] } }] : []),
        { kind: 11, data: { instancedGLBMeshes: [batch(4)] } },
      ]);
      pose(5);
    }
    release();
    const result = await loading;
    assert.equal(result[0].committed, outcome === "committed");
    assert.equal(result[0].stale, outcome === "stale");
    assert.equal(state.objects.get(hero.id), hero, "late completion must retain the current wrapper");
    assert.equal(hero.parentMatrix[12], outcome === "stale" ? 5 : 3, "late completion must not restore the captured pose");
    assert.equal(state.objects.size, outcome === "committed" ? 2 : 1);
    const caches = state._hydratedModelRecords;
    const owners = [...caches.rigidInstances.values(), ...caches.staticModels.values()];
    const cachedObjects = new Set(owners.flatMap(owner => owner.objects));
    assert.equal(cachedObjects.size, state.objects.size, "only committed geometry owners may remain cached");
    for (const object of cachedObjects) {
      assert.equal(state.objects.get(object.id), object, "stale stages must not retain retired wrappers");
    }
    if (outcome === "failed") {
      assert.equal(pose(4).binary, true, "a rejected asset must not permanently block surviving actors");
      assert.equal(hero.parentMatrix[12], 4);
      assert.equal(state.objects.get(hero.id), hero);
    }
  });
});


test("object state patches keep normalized vertex buffers and clear old interaction defaults", async () => {
  const env=importedMeshRuntime(),api=env.context.__gosx_scene3d_api;
  const state: HydratedState=api.createSceneState({scene:{objects:[{id:"tile",kind:"mesh",interactive:true,label:"Play",interactiveOrder:7,pickable:true,selected:true,visible:false,
   vertices:{positions:[0,0,0,1,0,0,0,1,0],immutable:true,revision:1}}]}});
  const previous=state.objects.get("tile")!,vertices=previous.vertices;
  await api.applySceneCommands(state,[{kind:2,objectId:"tile",data:{x:0,y:0,z:0,rotationX:0,rotationY:0,rotationZ:0,scaleX:1,scaleY:1,scaleZ:1,parentMatrix:null,
   interactive:false,label:"",interactiveOrder:0,pickable:false,visible:true,selected:false}}]);
  const next=state.objects.get("tile")!;assert.equal(next.vertices,vertices,"turn changes must not normalize/re-upload unchanged geometry");
  assert.equal(next.interactive,false);assert.equal(next.label,"");assert.equal(next.interactiveOrder,0);assert.equal(next.pickable,false);assert.equal(next.visible,true);assert.equal(next.selected,false);
});


test("geometry caches survive state patches and still invalidate changed transforms", async () => {
  const env=importedMeshRuntime(),api=env.context.__gosx_scene3d_api;
  const state: HydratedState=api.createSceneState({scene:{objects:[{id:"cached-tile",kind:"mesh",x:2,wireframe:false,
   customVertex:"void main() { gl_Position = vec4(a_position, 1.0); }",customFragment:"void main() { gl_FragColor = vec4(1.0); }",
   vertices:{positions:[0,0,0,1,0,0,0,1,0],immutable:true,revision:1}}]}});
  const counts=env.context.__meshTest.countFallbackAttributeHelpers();
  const first=buildWorldBakedBundle(env,[state.objects.get("cached-tile")!]);const before=counts().worldNormalInto;
  await api.applySceneCommands(state,[{kind:2,objectId:"cached-tile",data:{label:"Next turn",interactive:true}}]);
  const second=buildWorldBakedBundle(env,[state.objects.get("cached-tile")!]);
  assert.equal(counts().worldNormalInto,before,"unchanged triangles stay warm across interaction patches");
  assert.deepEqual(Array.from(second.worldMeshPositions),Array.from(first.worldMeshPositions));
  await api.applySceneCommands(state,[{kind:2,objectId:"cached-tile",data:{x:3}}]);
  const moved=buildWorldBakedBundle(env,[state.objects.get("cached-tile")!]);
  assert.equal(counts().worldNormalInto,before+3,"changed transform re-bakes the triangle");
  assert.notDeepEqual(Array.from(moved.worldMeshPositions),Array.from(first.worldMeshPositions));
});


test("resource-only rigid preparation creates no scene members and first visible hydration reuses streams", async () => {
 const env=importedMeshRuntime({fetchRoutes:{"/prepared.glb":{bytes:buildMinimalGLBBytes()}}});
 runScript(freshFeatureBundleSource("scene3d-gltf"),env.context,"gltf.js");
 const api=env.context.__gosx_scene3d_api, state: HydratedState=api.createSceneState({scene:{models:[]}});
 const initialMembers=[...state.objects.entries()];
 const asset=await env.context.__gosx_scene3d_preload_model("/prepared.glb");
 const transforms=env.context.__meshTest.countVertexTransforms();
 const copies=env.context.__meshTest.countVertexCopies();
 asset.objects.forEach((raw: object)=>env.context.__gosx_scene3d_api.modelGeometry.prepare(raw));
 const prepared=env.context.__meshTest.rigidGeometry(asset.objects[0]);
 assert.ok(prepared && prepared.immutable && prepared._rigidPool);
 assert.deepEqual([...state.objects.entries()],initialMembers,"no scene nodes or drawable membership added");
 const warmTransforms=transforms(),warmCopies=copies();
 assert.ok(warmTransforms>0,"actually prepares CPU streams");
 asset.objects.forEach((raw: object)=>env.context.__gosx_scene3d_api.modelGeometry.prepare(raw));
 assert.equal(transforms(),warmTransforms,"repeated preparation does no geometry work");
 state.models=[env.context.__meshTest.normalize({id:"first-visible",src:"/prepared.glb",x:7},0)];
 await env.context.__meshTest.hydrate(state,null);
 const visible=[...state.objects.values()].filter(object=>object.id.startsWith("first-visible/"));
 assert.equal(visible.length,1);
 assert.equal(visible[0].vertices,prepared,"first visible actor reuses the exact warmed stream");
 assert.equal(transforms(),warmTransforms);
 assert.equal(copies(),warmCopies);
 assert.equal(visible[0].parentMatrix[12],7);
 const other=await env.context.__gosx_scene3d_preload_model("/prepared.glb");
 assert.equal(other,asset,"cache remains owned by decoded asset");
});

test("rigid cohort reuses stationary bounds and detects in-place movement", () => {
  const h = earlyRigidFixture(true, [0,1]);
  const first = h.build().meshObjects[0];
  const same = h.build().meshObjects[0];
  assert.equal(same.instanceBounds![0],first.instanceBounds![0]);
  const min = first.instanceBounds![0].minX;
  h.objects[0].parentMatrix[12] = .25;
  const moved = h.build().meshObjects[0];
  assert.equal(moved.instanceBounds![0].minX,min+.25);
  assert.equal(first.instanceBounds![0].minX,min);
  h.objects[0].viewCulled=true;
  assert.equal(h.build().meshObjects[0].instanceCount,1);
  h.renderer.dispose();
});
