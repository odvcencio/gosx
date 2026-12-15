// Hydration keeps the staged objects and playback record of an animated model whose declaration did not
// change, so a command that rebuilds the hydration set restages only the models it touched.
// Sampled-clip snapshots are likewise shared within a generation but isolated per player.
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

test("two same-asset sampled models share one generation snapshot but isolated lazy clips", async () => {
  const c = hydrationFixture();
  const out = await vm.runInContext(`(async () => {
    const buffer = new ArrayBuffer(512), f = new Float32Array(buffer), u8 = new Uint8Array(buffer);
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
      normalizeSceneModel({ id: "p0", src: "/p.glb", clipSampled: true, x: 0 }, 0),
      normalizeSceneModel({ id: "p1", src: "/p.glb", clipSampled: true, x: 3 }, 1)] };
    const animationApi = window.__gosx_scene3d_animation_api;
    const realConfigure = animationApi.configureSampledRecord;
    const captured = [];
    animationApi.configureSampledRecord = (stage, record, clips, model) => { captured.push({ snapshots: stage._sampledClipSnapshots, id: record.id, clip: clips[0] }); return realConfigure(stage, record, clips, model); };
    const first = await hydrateSceneStateModels(state, null);
    const [firstCapture, secondCapture] = captured;
    const clipA = firstCapture?.clip, clipB = secondCapture?.clip;
    const descA = clipA ? Object.getOwnPropertyDescriptor(clipA, "channels") : undefined;
    const descB = clipB ? Object.getOwnPropertyDescriptor(clipB, "channels") : undefined;
    const eagerGetter = !!(clipA && clipB && descA?.enumerable && typeof descA.get === "function" && !("value" in descA) && descB?.enumerable && typeof descB.get === "function" && !("value" in descB));
    const sourceValues = asset.animations[0].channels[0].values;
    const originalValue = sourceValues[0];
    sourceValues[0] = 0.75;
    const channelsA = clipA?.channels, channelsB = clipB?.channels;
    const memoized = !!(clipA && clipA.channels === channelsA && clipB && clipB.channels === channelsB);
    const originalRetained = channelsA?.[0].values[0] === originalValue && channelsB?.[0].values[0] === originalValue;
    const storageIsolated = !!channelsA && channelsA !== channelsB && channelsA[0].values !== channelsB[0].values && channelsA[0].values !== sourceValues && channelsB[0].values !== sourceValues;
    state.models[1] = Object.assign({}, state.models[1], { x: 9 });
    await hydrateSceneStateModels(state, null);
    const lastCapture = captured[captured.length - 1];
    return { first: first.committed, capturedTwo: captured.length >= 2 && !!clipA && !!clipB && firstCapture.id !== secondCapture.id,
      sameWeakMap: !!firstCapture?.snapshots && firstCapture.snapshots === secondCapture?.snapshots && firstCapture.snapshots instanceof WeakMap,
      distinctWrappers: !!clipA && !!clipB && clipA !== clipB && clipA !== asset.animations[0] && clipB !== asset.animations[0], eagerGetter, memoized,
      channelsIsolated: !!channelsA && channelsA !== channelsB, storageIsolated, originalRetained,
      freshWeakMap: !!lastCapture?.snapshots && lastCapture.snapshots !== firstCapture?.snapshots && lastCapture.snapshots instanceof WeakMap,
      newIncludesLater: lastCapture?.clip?.channels?.[0].values[0] === 0.75 };
  })()`, c);
  assert.deepEqual({ ...out }, { first: true, capturedTwo: true, sameWeakMap: true, distinctWrappers: true, eagerGetter: true, memoized: true, channelsIsolated: true, storageIsolated: true, originalRetained: true, freshWeakMap: true, newIncludesLater: true });
});
