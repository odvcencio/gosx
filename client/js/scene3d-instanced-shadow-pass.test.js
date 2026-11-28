"use strict";
// The WebGL shadow pass draws scene InstancedMesh casters, and its skip-if-unchanged hash follows their
// instances so a stream-driven caster's moving shadow is redrawn (e2e TestInstancedShadowOnTheGPU checks the pixels).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.js");

function hashFn() {
  const source = readSceneRendererBackendSrc("webgl");
  const start = source.indexOf("function sceneShadowPassHash(");
  const end = source.indexOf("function sceneShadowSkinHash", start);
  const helper = source.indexOf("function sceneShadowInstancedHash(");
  const context = vm.createContext({});
  vm.runInContext("function sceneFiniteNumber(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; } function sceneNumber(v, d) { return Number.isFinite(Number(v)) ? Number(v) : d; }" + source.slice(helper, source.indexOf("function sceneDrawInstancedShadowCasters", helper)).replace(/: any/g, "") + source.slice(start, end) + "\nglobalThis.hash = sceneShadowPassHash;", context);
  return context.hash;
}

const light = new Float32Array(16).fill(0.25);
const caster = (x) => ({ castShadow: true, count: 1, transforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 1.5, 0, 1]) });

test("a scene with no instanced caster hashes as it did before", () => {
  const hash = hashFn();
  const plain = hash(light, [], { cascadeIndex: 0 });
  assert.equal(hash(light, [], { cascadeIndex: 0, instancedMeshes: [] }), plain);
  assert.equal(hash(light, [], { cascadeIndex: 0, instancedMeshes: [{ castShadow: false, count: 1, transforms: new Float32Array(16) }] }), plain, "a non-caster adds nothing");
  assert.equal(hash(light, [], { cascadeIndex: 0, instancedMeshes: [{ castShadow: true, viewCulled: true, count: 1, transforms: new Float32Array(16) }] }), plain, "a culled caster adds nothing");
});

test("an instanced caster that moves, appears or changes count changes the hash", () => {
  const hash = hashFn();
  const none = hash(light, [], { instancedMeshes: [] });
  const here = hash(light, [], { instancedMeshes: [caster(0)] });
  const moved = hash(light, [], { instancedMeshes: [caster(2)] });
  assert.notEqual(here, none);
  assert.notEqual(moved, here);
  assert.equal(hash(light, [], { instancedMeshes: [caster(0)] }), here, "the same instances hash the same");
  const two = caster(0); two.count = 2; two.transforms = new Float32Array(32); two.transforms.set(caster(0).transforms);
  assert.notEqual(hash(light, [], { instancedMeshes: [two] }), here);
});

test("the shadow pass draws instanced casters and retries while their program compiles", () => {
  const source = readSceneRendererBackendSrc("webgl");
  assert.match(source, /drawInstancedMeshCasters\(bundle, lightMatrix\) === false\) shadowResources\._lastPassHash = null/);
  assert.match(source, /drawInstancedMeshCasters: drawInstancedShadowCasters/);
});
