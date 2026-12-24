"use strict";
// The WebGL shadow pass draws scene InstancedMesh casters, and its skip-if-unchanged hash follows their
// instances so a stream-driven caster's moving shadow is redrawn (e2e TestInstancedShadowOnTheGPU checks the pixels).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

type FakeBuffer = import("./runtime-test-harness.ts").FakeBuffer;
type FakeWebGLContext = import("./runtime-test-harness.ts").FakeWebGLContext;
// The calls that the matrices pass through, with what the renderer gives each.
interface WatchedCalls {
  bindBuffer: Parameters<FakeWebGLContext["bindBuffer"]>;
  // A number reserves that many bytes.
  bufferData: [target: GLenum, data: Float32Array | number, usage: GLenum];
  // The renderer may name a part of the array, which the fake context does not record.
  bufferSubData: [target: GLenum, offset: GLintptr, data: Float32Array, from?: number, count?: number];
  vertexAttribPointer: Parameters<FakeWebGLContext["vertexAttribPointer"]>;
  drawArraysInstanced: Parameters<FakeWebGLContext["drawArraysInstanced"]>;
}
// A method's parameters also accept narrower types than unknown.
type Method = { call(...args: unknown[]): unknown }["call"];
type WatchedGL = Pick<FakeWebGLContext, "ARRAY_BUFFER"> & Record<keyof WatchedCalls, Method>;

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
const caster = (x: number) => ({ castShadow: true, count: 1, transforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 1.5, 0, 1]) });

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

test("fitting the shadow map leaves each batch its own matrices, also when two batches share an ID", () => {
  const { createWebGLRendererForPost } = require("./runtime-test-harness.ts");
  const h = createWebGLRendererForPost({ fresh: true }), api = h.env.context.__gosx_scene3d_api, gl: WatchedGL = h.canvas.getContext("webgl2");
  // Follow the matrices from the upload to the draw.
  const contents = new Map<FakeBuffer | null, number[]>(), drawn: number[][] = [];
  let bound: FakeBuffer | null = null, matrices: FakeBuffer | null = null;
  const watch = <Name extends keyof WatchedCalls>(name: Name, see: (args: WatchedCalls[Name]) => void) => { const original = gl[name]; gl[name] = function (...args: WatchedCalls[Name]) { see(args); return original.apply(this, args); }; };
  watch("bindBuffer", ([target, buffer]) => { if (target === gl.ARRAY_BUFFER) bound = buffer; });
  watch("bufferData", ([target, data]) => { if (target === gl.ARRAY_BUFFER && ArrayBuffer.isView(data)) contents.set(bound, Array.from(data)); });
  watch("bufferSubData", ([target, at, data, from = 0, count = data.length - from]) => { if (target === gl.ARRAY_BUFFER) contents.get(bound)?.splice(at / 4, count, ...data.subarray(from, from + count)); });
  watch("vertexAttribPointer", (args) => { if (args[4] === 64 && args[5] === 0) matrices = bound; });
  watch("drawArraysInstanced", (args) => { drawn.push(Array.from({ length: args[3] }, (_, i) => contents.get(matrices)?.[i * 16 + 12] ?? NaN)); });
  const at = (...xs: number[]) => xs.flatMap((x) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]);
  const batch = (id: string, extra: object) => ({ id, kind: "box", width: 1, height: 1, depth: 1, count: 2, color: "#888888", ...extra });
  const sun = api.normalizeSceneLight({ id: "sun", kind: "directional", directionY: -1, intensity: 2, castShadow: true }, 0, null);
  const state = api.createSceneState({ scene: { lights: [sun], instancedMeshes: [
    batch("field", { receiveShadow: true, transforms: at(-4, -3) }), batch("field", { receiveShadow: true, transforms: at(4, 5) }), batch("caster", { castShadow: true, transforms: at(0, 1) }) ] } }, { tier: "full" });
  h.renderer.render(api.createSceneRenderBundle(320, 180, "#000", { x: 0, y: 2, z: 12, fov: 60, near: 0.1, far: 100 }, [], [], [], [], [sun], {}, 0, [],
    [...api.sceneStateInstancedMeshesWithMaterials(state)], [], [], [], 0, false), { cssWidth: 320, cssHeight: 180, width: 320, height: 180, pixelWidth: 320, pixelHeight: 180, pixelRatio: 1 });
  h.renderer.dispose();
  assert.deepEqual(drawn, [[0, 1], [-4, -3], [4, 5], [0, 1]], "the caster in the shadow map, then the three batches in the picture");
});
