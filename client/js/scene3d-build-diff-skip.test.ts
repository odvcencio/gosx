"use strict";

// Build and diff savings that must not change what the engine produces: the
// out-free determinant path, and the per-record planner digest. The
// production fragments run unmodified in a vm context.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { readSceneCoreSource } = require("./scene3d-test-source.ts");

const srcDir = path.join(__dirname, "bootstrap-src");
const SHARED_API_EXPORT_MARKER = "// Scene3D shared API";

function readBootstrapSource(name: string) {
  return fs.readFileSync(path.join(srcDir, name), "utf8");
}

const FRAGMENTS = [
  "10-runtime-primitives.ts",
  "10-runtime-scene-utils.ts",
  "11-scene-math.ts",
  "12-scene-geometry.ts",
  "13-scene-material.ts",
  "14-scene-lighting.ts",
  "15-scene-draw-plan.ts",
  "16c-scene-shared-pbr.ts",
];


const harnessWindow = {};

function createContext() {
  const context = vm.createContext({ console, window: harnessWindow });
  for (const name of FRAGMENTS) {
    vm.runInContext(readBootstrapSource(name), context, { filename: name });
  }
  const core = readSceneCoreSource();
  const at = core.indexOf(SHARED_API_EXPORT_MARKER);
  assert.ok(at >= 0, "core export marker located");
  vm.runInContext(core.slice(0, at), context, { filename: "10-runtime-scene-core.ts" });
  vm.runInContext(readBootstrapSource("15b-scene-planner.ts"), context, { filename: "15b-scene-planner.ts" });
  return vm.runInContext("({\n" +
    "  normalizeSceneObject,\n" +
    "  createSceneRenderBundle,\n" +
    "  prepareScene,\n" +
    "  scenePreparedSignature,\n" +
    "  scenePlannerShadowHash,\n" +
    "  sceneAffineDeterminant,\n" +
    "  Float32Array,\n" +
    "  Float64Array\n" +
    "})", context, { filename: "collect-api.js" });
}

const api = createContext();
const F32 = api.Float32Array;

// ---- sceneAffineDeterminant ------------------------------------------------

function matrices() {
  const rows = [
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 5, 6, 7, 1],
    [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1],
    [0.6, 0.8, 0, 0, -0.8, 0.6, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1e-14, 0, 0, 0, 0, 1],
    [1e-200, 0, 0, 0, 0, 1e-200, 0, 0, 0, 0, 1e-200, 0, 0, 0, 0, 1],
    [1e150, 0, 0, 0, 0, 1e150, 0, 0, 0, 0, 1e150, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2],
    [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [NaN, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, Infinity, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 10, 0, 1, 1, 1, 1],
  ];
  const out = [];
  for (const row of rows) { out.push(new F32(row), row.slice()); }
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  for (let i = 0; i < 400; i++) {
    const m = [next(), next(), next(), 0, next(), next(), next(), 0, next(), next(), next(), 0, next(), next(), next(), 1];
    const scale = Math.pow(10, Math.floor(next() * 40));
    for (let k = 0; k < 12; k++) if (k % 4 !== 3) m[k] *= scale;
    out.push(new F32(m), m);
  }
  out.push(new F32(8), null, undefined);
  return out;
}

test("sceneAffineDeterminant returns the same value with and without an output buffer", () => {
  let checked = 0, negative = 0, zero = 0;
  for (const matrix of matrices()) {
    const out = new api.Float64Array(12);
    const withOut = api.sceneAffineDeterminant(matrix, 0, out);
    const without = api.sceneAffineDeterminant(matrix, 0);
    assert.ok(Object.is(withOut, without), `matrix ${matrix && Array.from(matrix)}: ${withOut} vs ${without}`);
    checked += 1;
    if (without < 0) negative += 1;
    if (without === 0) zero += 1;
  }
  assert.ok(checked > 400 && negative > 50 && zero > 8, `corpus covers reflections and rejects (${negative} negative, ${zero} zero)`);
});

test("sceneAffineDeterminant still fills the output buffer it is given", () => {
  const out = new api.Float64Array(12);
  assert.equal(api.sceneAffineDeterminant(new F32([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]), 0, out), 1);
  assert.equal(out[0], 0.5);
  assert.ok(api.sceneAffineDeterminant(new F32([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1])) > 0);
});

// ---- Planner digest --------------------------------------------------------

function cube() {
  const n = 3;
  return { count: n, positions: new F32([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new F32([0, 0, 1, 0, 0, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), immutable: true, revision: 0, dynamic: false };
}

const caps = { retainedGeometry: true, worldBakedAttributeViews: true, rigidImportedBatches: true, crowdBatches: true };

function bundleOf(objects: unknown[]) {
  return api.createSceneRenderBundle(64, 64, "#000000", {}, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, caps);
}

function scene() {
  return [0, 1, 2].map((i) => api.normalizeSceneObject({ id: "o" + i, kind: "mesh", vertices: cube(), materialKind: "standard",
    color: "#88ccff", pickable: false, castShadow: true, receiveShadow: true, x: i }, 0));
}

test("the planner signature follows every field and the matrix handedness of a retained record", () => {
  const bundle = bundleOf(scene());
  const record = bundle.meshObjects[1];
  assert.equal(record.retainedGeometry, true, "the record is retained");
  assert.ok(record.resourceOwner && typeof record.resourceOwner === "object", "the record names its owner");
  const sig = () => api.scenePreparedSignature(bundle, {}, {}) + "|" + api.scenePlannerShadowHash(bundle);
  const base = sig();
  assert.equal(sig(), base, "an unchanged bundle hashes the same twice");
  const keys = ["id", "kind", "materialIndex", "vertexOffset", "vertexCount", "viewCulled", "castShadow",
    "receiveShadow", "staticShadow", "overlay", "overlayOrder", "renderPass", "_renderPassDerived", "geometryRevision"];
  const change = (value: unknown) => typeof value === "boolean" ? !value : typeof value === "number" ? value + 3 : String(value) + "x";
  for (const key of keys) {
    const before = record[key];
    record[key] = key === "overlay" ? "hud" : change(before === undefined ? 0 : before);
    assert.notEqual(sig(), base, `${key} changes the signature`);
    record[key] = before;
    assert.equal(sig(), base, `restoring ${key} restores the signature`);
  }
  // Only the sign of the matrix determinant reaches the passes, so a move
  // keeps the plan and a mirror does not.
  const held = Array.from(record.modelMatrix as Float32Array);
  for (const i of [12, 13, 14]) {
    record.modelMatrix[i] += 0.5;
    assert.equal(sig(), base, `modelMatrix[${i}] keeps the signature`);
  }
  record.modelMatrix[0] = -held[0];
  assert.notEqual(sig(), base, "mirroring changes the signature");
  record.modelMatrix.set(held);
  assert.equal(sig(), base, "restoring the matrix restores the signature");
});

test("a fresh record of the same content hashes like the cached one", () => {
  const objects = scene();
  const first = bundleOf(objects);
  const cached = api.scenePreparedSignature(first, {}, {});
  // The second bundle holds new record objects and finds the digests kept
  // with each owner; a third scene has none.
  assert.equal(api.scenePreparedSignature(bundleOf(objects), {}, {}), cached);
  assert.equal(api.scenePreparedSignature(bundleOf(scene()), {}, {}), cached);
});
