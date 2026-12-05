// Skinned models of one asset share their bind-pose streams. A skinned object's pose lives in its own
// joint matrices, so the vertices of two instances are identical; one vertices object lets the
// renderers keep one GPU copy of the packed skin input and the UVs, and keeps a rehydration from
// copying and uploading every stream for every model again.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]) => fs.readFileSync(path.join(here, ...parts), "utf8");
const transpile = (text: string) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function context() {
  const sandbox: any = {
    __gosx_scene3d_api: {}, console: { warn() {}, error() {}, log() {} },
    Math, JSON, Number, Object, Array, Map, Set, WeakMap, Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array,
    Int8Array, Int16Array, ArrayBuffer, DataView, TextDecoder, Error, String, Boolean, isFinite,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const c = vm.createContext(sandbox);
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts", "14-scene-lighting.ts", "15-scene-draw-plan.ts"]) {
    vm.runInContext(read("bootstrap-src", name), c, { filename: name });
  }
  const core = read("bootstrap-src", "10-runtime-scene-core.ts");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), c, { filename: "10-runtime-scene-core.ts" });
  vm.runInContext("Object.assign(window.__gosx_scene3d_api,{sceneNormalizeParentMatrix,sceneNormalizeDirection});", c);
  for (const name of ["model-pose-data.ts", "mount-webgl.ts"]) vm.runInContext(transpile(read("..", "runtime", "scene3d", name)), c, { filename: name });
  c.gosxSceneEmit = () => {};
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "model-looks.ts")), c);
  const hydration = read("..", "runtime", "scene3d", "model-hydration.ts").replace("  return { loadSceneModelAsset, instantiateObject:",
    "  loadSceneModelAsset = (...args) => globalThis.loadSceneModelAsset(...args);\n  return { loadSceneModelAsset, instantiateObject:");
  vm.runInContext(transpile(hydration), c);
  vm.runInContext("const instantiate = (...args) => sceneModelHydrationAPI().instantiateObject(...args);", c);
  vm.runInContext(`
    function primitive(extra) {
      return Object.assign({ id: "body", kind: "mesh", skinIndex: 0, materialKind: "standard", color: "#cc8855", vertices: {
        count: 3, positions: new Float32Array([0,0,0, 1,0,0, 0,1,0]), normals: new Float32Array([0,0,1, 0,0,1, 0,0,1]),
        uvs: new Float32Array([0,0, 1,0, 0,1]), tangents: new Float32Array([1,0,0,1, 1,0,0,1, 1,0,0,1]),
        joints: new Float32Array([0,1,0,0, 0,1,0,0, 0,1,0,0]), weights: new Float32Array([.5,.5,0,0, .5,.5,0,0, .5,.5,0,0]) } }, extra);
    }
    function skins() { return [{ joints: [0, 1], inverseBindMatrices: new Float32Array(32), jointMatrices: new Float32Array(32), skeleton: 0 }]; }
    function model(id, extra) {
      return Object.assign({ id, x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1, animation: "Run" }, extra);
    }
  `, c);
  return (expression: string) => vm.runInContext(expression, c);
}

test("instances of one skinned asset share one vertices object and keep their own skin", () => {
  const run = context();
  assert.equal(run(`(() => {
    const raw = primitive();
    const a = instantiate(raw, model("a"), "a", 0, skins());
    const b = instantiate(raw, model("b"), "b", 0, skins());
    return a.vertices === b.vertices && a.skin !== b.skin && a.skin.jointMatrices !== b.skin.jointMatrices && a.id !== b.id;
  })()`), true);
});

test("the shared streams are the asset's bind pose and are immutable", () => {
  const run = context();
  assert.equal(run(`(() => {
    const raw = primitive();
    const a = instantiate(raw, model("a"), "a", 0, skins());
    const b = instantiate(raw, model("b"), "b", 0, skins());
    const v = b.vertices;
    return v.immutable === true && v.revision === 0 && v.count === 3 && Array.from(v.positions).join() === "0,0,0,1,0,0,0,1,0" &&
      Array.from(v.joints).join() === Array.from(raw.vertices.joints).join() && Array.from(v.weights).join() === Array.from(raw.vertices.weights).join() &&
      v.positions !== raw.vertices.positions;
  })()`), true, "a copy of the asset's streams, not the asset's own arrays");
});

test("another asset primitive does not share", () => {
  const run = context();
  assert.equal(run(`(() => {
    const a = instantiate(primitive(), model("a"), "a", 0, skins());
    const b = instantiate(primitive(), model("b"), "b", 0, skins());
    return a.vertices !== b.vertices;
  })()`), true);
});

test("a model with a model transform, material or visibility of its own still shares", () => {
  const run = context();
  assert.equal(run(`(() => {
    const raw = primitive();
    const a = instantiate(raw, model("a"), "a", 0, skins());
    const b = instantiate(raw, model("b", { x: 5, scaleX: 2, color: "#2e86c1", castShadow: false, visible: false }), "b", 0, skins());
    return a.vertices === b.vertices && b.castShadow === false;
  })()`), true);
});

test("a morph host keeps its own streams, because the morph fold writes them", () => {
  const run = context();
  assert.equal(run(`(() => {
    const morph = { defaults: [0], targets: [], count: 3 };
    const raw = primitive({ _morphAnim: morph });
    const a = instantiate(raw, model("a"), "a", 0, skins());
    const b = instantiate(raw, model("b"), "b", 0, skins());
    return Boolean(a && b) && a.vertices !== b.vertices;
  })()`), true);
});

test("a model with attachments keeps its own streams, because gear merges into them", () => {
  const run = context();
  assert.equal(run(`(() => {
    const raw = primitive();
    const gear = [{ name: "helmet", joint: "head" }];
    const a = instantiate(raw, model("a", { attachments: gear }), "a", 0, skins());
    const b = instantiate(raw, model("b", { attachments: gear }), "b", 0, skins());
    return a.vertices !== b.vertices;
  })()`), true);
});

test("an unskinned mesh does not take this path", () => {
  const run = context();
  assert.equal(run(`(() => {
    const raw = primitive();
    delete raw.skinIndex;
    const a = instantiate(raw, model("a", { animation: "" }), "a", 0, null);
    const b = instantiate(raw, model("b", { animation: "" }), "b", 0, null);
    return a.vertices !== b.vertices && !a.skin;
  })()`), true);
});

// ---- Hydration keeps an unchanged animated model ----------------------------------------------------

function hydrationFixture() {
  const sandbox: any = {
    __gosx_scene3d_api: {}, console: { warn() {}, error() {}, log() {} },
    Math, JSON, Number, Object, Array, Map, Set, WeakMap, Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array,
    Int8Array, Int16Array, ArrayBuffer, DataView, TextDecoder, Error, String, Boolean, isFinite, Promise, performance,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const c = vm.createContext(sandbox);
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts", "14-scene-lighting.ts", "15-scene-draw-plan.ts"]) {
    vm.runInContext(read("bootstrap-src", name), c, { filename: name });
  }
  const core = read("bootstrap-src", "10-runtime-scene-core.ts");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), c, { filename: "10-runtime-scene-core.ts" });
  vm.runInContext("Object.assign(window.__gosx_scene3d_api,{sceneNormalizeParentMatrix,sceneNormalizeDirection});", c);
  for (const name of ["model-pose-data.ts", "mount-webgl.ts", "gltf.ts", "animation.ts"]) vm.runInContext(transpile(read("..", "runtime", "scene3d", name)), c, { filename: name });
  c.gosxSceneEmit = () => {};
  // The feature chunks are already on the page: a gated feature resolves to its published API.
  c.ensureSceneGatedFeatureLoaded = (kind: string) => Promise.resolve(c.window["__gosx_scene3d_" + kind + "_api"]);
  vm.runInContext(transpile(read("..", "runtime", "scene3d", "model-looks.ts")), c);
  const hydration = read("..", "runtime", "scene3d", "model-hydration.ts").replace("  return { loadSceneModelAsset, instantiateObject:",
    "  loadSceneModelAsset = (...args) => globalThis.loadSceneModelAsset(...args);\n  return { loadSceneModelAsset, instantiateObject:");
  vm.runInContext(transpile(hydration), c);
  return c;
}

test("hydration keeps the staged objects and record of a model whose declaration did not change", async () => {
  const c = hydrationFixture();
  const out = await vm.runInContext(`(async () => {
    const buffer = new ArrayBuffer(512), f = new Float32Array(buffer), u8 = new Uint8Array(buffer);
    // positions 0..8 (3 verts), joints bytes at 36, weights at 48, ibm at 112 (2 mat4), times at 240, rotations at 248
    f.set([0,0,0, 1,0,0, 0,1,0], 0);
    u8.set([0,1,0,0, 0,1,0,0, 0,1,0,0], 36);
    f.set([.5,.5,0,0, .5,.5,0,0, .5,.5,0,0], 12);
    const ibm = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1, 1,0,0,0,0,1,0,0,0,0,1,0,0,-1,0,1]; f.set(ibm, 28);
    f.set([0,1], 60); f.set([0,0,0,1, 0,0,.3,.95], 62);
    const doc = { asset:{version:"2.0"}, buffers:[{byteLength:512}],
      bufferViews:[{buffer:0,byteOffset:0,byteLength:36},{buffer:0,byteOffset:36,byteLength:12},{buffer:0,byteOffset:48,byteLength:48},{buffer:0,byteOffset:112,byteLength:128},{buffer:0,byteOffset:240,byteLength:8},{buffer:0,byteOffset:248,byteLength:32}],
      accessors:[{bufferView:0,componentType:5126,count:3,type:"VEC3",min:[0,0,0],max:[1,1,0]},{bufferView:1,componentType:5121,count:3,type:"VEC4"},{bufferView:2,componentType:5126,count:3,type:"VEC4"},
        {bufferView:3,componentType:5126,count:2,type:"MAT4"},{bufferView:4,componentType:5126,count:2,type:"SCALAR",min:[0],max:[1]},{bufferView:5,componentType:5126,count:2,type:"VEC4"}],
      nodes:[{mesh:0,skin:0},{name:"j0",children:[2]},{name:"j1",translation:[0,1,0]}], scenes:[{nodes:[0,1]}],
      skins:[{joints:[1,2],inverseBindMatrices:3,skeleton:1}], meshes:[{primitives:[{attributes:{POSITION:0,JOINTS_0:1,WEIGHTS_0:2},mode:4}]}],
      animations:[{name:"Run",samplers:[{input:4,output:5}],channels:[{sampler:0,target:{node:2,path:"rotation"}}]}] };
    const asset = Object.assign({ points: [], labels: [], sprites: [], html: [], lights: [] }, gltfExtractScene(doc, buffer));
    globalThis.loadSceneModelAsset = async () => asset;
    window.__gosx_scene3d_gltf_api = { sceneLoadGLTFModel: async () => asset };
    const state = { objects: sceneObjectTable(), labels: new Map(), sprites: new Map(), html: new Map(), lights: new Map(), points: [], models: [
      normalizeSceneModel({ id: "p0", src: "/p.glb", animation: "Run", animationLoop: true, x: 0 }, 0),
      normalizeSceneModel({ id: "p1", src: "/p.glb", animation: "Run", animationLoop: true, x: 3 }, 1)] };
    const api = sceneModelHydrationAPI();
    const first = await hydrateSceneStateModels(state, null);
    const objects = state.models.map((m, i) => [...state.objects.values()].find(o => o.id.startsWith("p" + i + "/")));
    const records = state._modelSkins.slice();
    // Nothing changed: the same objects and records stay.
    await hydrateSceneStateModels(state, null);
    const same = state.models.every((m, i) => state.objects.get(objects[i].id) === objects[i]) && records.every((r, i) => state._modelSkins[i] === r);
    // One model moves: it alone is staged again.
    state.models[1] = Object.assign({}, state.models[1], { x: 9 });
    await hydrateSceneStateModels(state, null);
    const movedOnly = state.objects.get(objects[0].id) === objects[0] && state.objects.get(objects[1].id) !== objects[1] &&
      state._modelSkins.length === 2 && state._modelSkins[0] === records[0] && state._modelSkins[1] !== records[1] && state._modelSkins[1].model.x === 9;
    // A model that left is gone, and the others stay.
    state.models.splice(1, 1);
    await hydrateSceneStateModels(state, null);
    const removed = state.objects.get(objects[0].id) === objects[0] && ![...state.objects.keys()].some(k => k.startsWith("p1/")) && state._modelSkins.length === 1;
    // An object another command replaced is staged again.
    state.objects.set(objects[0].id, Object.assign({}, objects[0]));
    await hydrateSceneStateModels(state, null);
    const replaced = state._modelSkins[0] !== records[0];
    return { first: first.committed, same, movedOnly, removed, replaced };
  })()`, c);
  assert.deepEqual({ ...out }, { first: true, same: true, movedOnly: true, removed: true, replaced: true });
});
