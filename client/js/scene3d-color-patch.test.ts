"use strict";
// Color-only material patches (kind 3) on normalized plain static meshes take
// a guarded shallow-spread fast path in applySceneObjectPatch instead of a
// full normalizeSceneObject. These tests pin the fast path's identity
// guarantees and prove everything else still takes the general fallback with
// identical results.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts") as {
  createBoardWebGPUHarness: (options: unknown) => Promise<RawHarness>;
  flushAsyncWork: () => Promise<void>;
};

type VertexStreams = {
  count: number; immutable: boolean; revision: number;
  positions: number[]; normals: number[]; uvs: number[];
  [key: string]: unknown;
};
type SceneObject = {
  id: string;
  color?: unknown;
  vertices: VertexStreams;
  parentMatrix: number[] | null;
  points: unknown[];
  lineSegments: unknown[];
  _rigidMaterialProfileStable?: unknown;
  [key: string]: unknown;
};
type SceneState = {
  objects: {
    get: (id: string) => SceneObject;
    set: (id: string, object: SceneObject) => unknown;
  };
  [key: string]: unknown;
};
type RenderBundle = {
  materials: Array<{ color?: unknown }>;
  meshObjects: Array<{ materialIndex: number }>;
};
type SceneApi = {
  normalizeSceneObject: (object: unknown, id?: unknown, previous?: unknown) => SceneObject;
  createSceneState: (scene: unknown, options: unknown) => SceneState;
  applySceneCommands: (state: SceneState, commands: Array<Record<string, unknown>>) => unknown;
  createSceneRenderBundle: (...args: unknown[]) => RenderBundle;
  sceneStateObjectsWithMaterials: (state: SceneState) => SceneObject[];
};
type Renderer = {
  dispose: () => void;
  render: (bundle: RenderBundle, viewport: unknown, frame: unknown) => string;
};
type RawHarness = {
  env: { context: Record<string, unknown> };
  renderer: Renderer;
  [key: string]: unknown;
};
type TestContext = { after: (fn: () => void) => void };

const PARENT_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 0, 6, 1];

function triangleVertices() {
  return {
    count: 3, immutable: true, revision: 0,
    positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 0.5, 1],
  };
}

// Mirrors scripts/scene3d-environment-swap-bench.mts: a normalized mesh whose
// transform/static fields are stamped on afterwards, sharing immutable
// vertex streams. parentMatrix is passed through normalizeSceneObject (which
// copies it), not stamped on raw, so fallback results field-match.
function eligibleObject(api: SceneApi, id = "scenery/0"): SceneObject {
  const o = api.normalizeSceneObject(
    { id, kind: "mesh", vertices: triangleVertices(), materialKind: "standard", color: "#8a8f98", roughness: .7, parentMatrix: PARENT_MATRIX }, 0);
  assert.equal(o.vertices.count, 3);
  Object.freeze(o.parentMatrix);
  Object.assign(o, {
    x: 3, y: 0.5, z: 6, scaleX: 2, scaleY: 1, scaleZ: 2,
    rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0,
    shiftX: 0, shiftY: 0, shiftZ: 0, static: true, castShadow: true,
    receiveShadow: true, pickable: false,
  });
  return o;
}

async function colorPatchHarness() {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: true, validateBindings: true } });
  const api = harness.env.context.__gosx_scene3d_api as SceneApi;
  const state = api.createSceneState({ scene: { materials: [], objects: [] } }, { tier: "full" });
  const add = (o: SceneObject): SceneObject => { state.objects.set(o.id, o); return o; };
  const patch = (id: string, data: Record<string, unknown>): unknown => api.applySceneCommands(state, [{ kind: 3, objectId: id, data }]);
  return { ...harness, api, state, add, patch };
}

// The exact general path applySceneObjectPatch falls back to.
function fallbackResult(api: SceneApi, current: SceneObject, patch: Record<string, unknown>): SceneObject {
  const merged = Object.assign({}, current, patch || {}) as SceneObject;
  if (!Object.prototype.hasOwnProperty.call(patch || {}, "vertices")) delete (merged as { vertices?: unknown }).vertices;
  return api.normalizeSceneObject(merged, current.id, current);
}

function assertFallbackEquivalent(api: SceneApi, current: SceneObject, applied: SceneObject, patch: Record<string, unknown>): void {
  const expected = fallbackResult(api, current, patch);
  const got = { ...applied };
  const want = { ...expected };
  delete got._rigidMaterialProfileStable; // stamped by the patch applier on both routes
  delete want._rigidMaterialProfileStable;
  assert.deepEqual(got, want);
  assert.equal(applied.vertices, current.vertices);
}

test("color-only patch fast path: spread replacement, geometry identity kept, original untouched", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  const original = h.add(eligibleObject(h.api));
  const vertices = original.vertices;
  const positions = vertices.positions;
  const blendMode = original.blendMode;
  const derived = original._blendModeDerived;
  original.depthWrite = false;
  await h.patch(original.id, { color: "#ff0000" });
  const next = h.state.objects.get(original.id);
  assert.notEqual(next, original, "patch replaces the record instead of mutating it");
  assert.equal(next.color, "#ff0000");
  assert.equal(next.depthWrite, false);
  assert.equal(original.color, "#8a8f98", "original object is unchanged");
  assert.equal(next.vertices, vertices);
  assert.equal(next.vertices.positions, positions);
  // Proof the fast path was taken: a full normalize re-copies parentMatrix
  // (sceneNormalizeParentMatrix), the spread retains the exact array.
  assert.equal(next.parentMatrix, original.parentMatrix);
  assert.equal(next.blendMode, blendMode, "derived blend routing is unchanged");
  assert.notEqual(next.specularColor, original.specularColor, "successor specularColor is an independent copy");
  assert.notEqual(next.attenuationColor, original.attenuationColor, "successor attenuationColor is an independent copy");
  assert.equal(next._blendModeDerived, derived);
  // A second color-only patch stays on the fast path.
  await h.patch(original.id, { color: "#00ff00" });
  const third = h.state.objects.get(original.id);
  assert.equal(third.color, "#00ff00");
  assert.equal(third.parentMatrix, original.parentMatrix);
  assert.equal(third.vertices.positions, positions);
});

test("color-only patch result matches the full normalize fallback field-for-field", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  const original = h.add(eligibleObject(h.api));
  await h.patch(original.id, { color: "#123456" });
  const next = h.state.objects.get(original.id);
  const expected = { ...fallbackResult(h.api, original, { color: "#123456" }) };
  delete expected._rigidMaterialProfileStable;
  const got = { ...next };
  delete got._rigidMaterialProfileStable;
  assert.deepEqual(got, expected);
});

test("patched color reaches the render bundle (appearance change)", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  h.add(eligibleObject(h.api));
  const bundle = () => h.api.createSceneRenderBundle(640, 480, "#000000",
    { x: 0, y: 0, z: 6, fov: 72, near: 0.05, far: 128 }, h.api.sceneStateObjectsWithMaterials(h.state),
    [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  let result = h.renderer.render(bundle(), { width: 640, height: 480 }, { nowMS: 0, active: true });
  await flushAsyncWork();
  await h.patch("scenery/0", { color: "#ff0000" });
  const objects = h.api.sceneStateObjectsWithMaterials(h.state);
  assert.equal(objects[0].color, "#ff0000", "material resolution sees the patched color");
  const appearance = bundle();
  assert.equal(appearance.materials[appearance.meshObjects[0].materialIndex].color, "#ff0000");
  result = h.renderer.render(appearance, { width: 640, height: 480 }, { nowMS: 16, active: true });
  await flushAsyncWork();
  assert.ok(result === "pending" || result === "submitted", "patched object still renders: " + result);
});

test("scene material objects are fresh ordered snapshots of live state", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  const first = h.add(eligibleObject(h.api, "scenery/first"));
  const second = h.add(eligibleObject(h.api, "scenery/second"));
  const third = h.add(eligibleObject(h.api, "scenery/third"));

  const snapshot = h.api.sceneStateObjectsWithMaterials(h.state);
  const anotherSnapshot = h.api.sceneStateObjectsWithMaterials(h.state);
  assert.notEqual(snapshot, anotherSnapshot, "each read returns a fresh array");
  assert.deepEqual(snapshot, [first, second, third]);
  assert.equal(snapshot[0], first, "objects retain their original identity");
  assert.equal(snapshot[1], second);
  assert.equal(snapshot[2], third);
  snapshot.reverse();
  snapshot.pop();
  assert.deepEqual(h.api.sceneStateObjectsWithMaterials(h.state), [first, second, third],
    "changing a returned array does not change state or later snapshots");

  const replacement = eligibleObject(h.api, second.id);
  h.add(replacement);
  assert.deepEqual(h.api.sceneStateObjectsWithMaterials(h.state), [first, replacement, third],
    "replacing an existing key preserves its order and exposes the new object");

  const objects = h.state.objects as unknown as Map<string, SceneObject>;
  objects.delete(first.id);
  h.add(first);
  assert.deepEqual(h.api.sceneStateObjectsWithMaterials(h.state), [replacement, third, first],
    "deleting and reinserting a key moves it to the end");
});

test("mixed, empty and invalid-color patches fall back with identical results", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  const cases: Array<[string, Record<string, unknown>]> = [
    ["mixed color+transform", { color: "#ff0000", x: 9 }],
    ["transform only", { x: -2 }],
    ["empty patch", {}],
    ["empty color", { color: "" }],
    ["null color", { color: null }],
    ["numeric color", { color: 42 }],
    ["nested material override", { material: { color: "#ff0000" } }],
    ["extra key alongside color", { color: "#ff0000", roughness: 0.1 }],
  ];
  for (let i = 0; i < cases.length; i++) {
    const [name, patch] = cases[i];
    const id = "case/" + i;
    const original = h.add(eligibleObject(h.api, id));
    await h.patch(id, patch);
    const next = h.state.objects.get(id);
    assert.notEqual(next, original, name + ": record replaced");
    // Full normalize copies parentMatrix; identity here would prove the fast
    // path leaked into a case it must not handle.
    assert.notEqual(next.parentMatrix, original.parentMatrix, name + ": took the fallback");
    assertFallbackEquivalent(h.api, original, next, patch);
  }
});

test("unnormalized look-alike records fall back (no WeakSet provenance)", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  // Field-for-field identical to an eligible record, but a fresh spread is
  // not in the provenance WeakSet, so the cheap guard must not take it.
  const lookAlike = { ...eligibleObject(h.api, "lookalike/0") };
  h.add(lookAlike);
  await h.patch("lookalike/0", { color: "#ff0000" });
  const next = h.state.objects.get("lookalike/0");
  assert.notEqual(next.parentMatrix, lookAlike.parentMatrix, "took the fallback");
  assert.equal(next.color, "#ff0000");
});

test("ineligible meshes fall back even for a pure color patch", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  const variants: Array<[string, (o: SceneObject) => void]> = [
    ["named material reference", o => { o.material = "m"; }],
    ["non-static", o => { o.static = false; }],
    ["mutable vertex streams", o => { o.vertices = { ...o.vertices, immutable: false }; }],
    ["skinned", o => { o.skin = { joints: [] }; }],
    ["rigid imported profile", o => { o._rigidMaterialProfileStable = true; }],
    ["crowd wrapper state", o => { o._crowdSkin = {}; }],
    ["custom shader override", o => { o.customVertexWGSL = "fn main() {}"; }],
    ["animated spin", o => { o.spinX = 0.5; }],
    ["textured", o => { o.texture = "atlas"; }],
    ["material revision stamp", o => { o._matRev = 1; }],
    ["authored (unnormalized) transform string", o => { o.x = "3"; }],
  ];
  for (let i = 0; i < variants.length; i++) {
    const [name, spoil] = variants[i];
    const id = "spoiled/" + i;
    const original = eligibleObject(h.api, id);
    spoil(original);
    h.add(original);
    await h.patch(id, { color: "#ff0000" });
    const next = h.state.objects.get(id);
    assert.notEqual(next.parentMatrix, original.parentMatrix, name + ": took the fallback");
    assert.equal(next.color, "#ff0000", name + ": color still applied via fallback");
    assertFallbackEquivalent(h.api, original, next, { color: "#ff0000" });
  }
});

test("mutable parentMatrix falls back; null parent takes fast path with own empty arrays", async (t: TestContext) => {
  const h = await colorPatchHarness();
  t.after(() => h.renderer.dispose());
  // Mutable parent (as the normalizer's plain Array copy is): must decline.
  const mutable = eligibleObject(h.api, "mutable-parent/0");
  mutable.parentMatrix = [...PARENT_MATRIX];
  h.add(mutable);
  await h.patch(mutable.id, { color: "#ff0000" });
  const mutableNext = h.state.objects.get(mutable.id);
  assert.notEqual(mutableNext.parentMatrix, mutable.parentMatrix, "mutable parentMatrix: took the fallback (copied)");
  assert.deepEqual(Array.from(mutableNext.parentMatrix ?? []), mutable.parentMatrix);
  assertFallbackEquivalent(h.api, mutable, mutableNext, { color: "#ff0000" });
  const mutableParent = mutableNext.parentMatrix;
  if (mutableParent) mutableParent[0] = 999;
  assert.equal(mutable.parentMatrix[0], PARENT_MATRIX[0], "copied parentMatrix is independent");
  // Null parent: fast path stays, successor owns distinct empty arrays.
  const noParent = eligibleObject(h.api, "null-parent/0");
  noParent.parentMatrix = null;
  h.add(noParent);
  await h.patch(noParent.id, { color: "#00ff00" });
  const next = h.state.objects.get(noParent.id);
  assert.equal(next.color, "#00ff00");
  assert.equal(next.parentMatrix, null);
  assert.equal(next.points.length, 0);
  assert.equal(next.lineSegments.length, 0);
  assert.notEqual(next.points, noParent.points, "successor points is its own array");
  assert.notEqual(next.lineSegments, noParent.lineSegments, "successor lineSegments is its own array");
  next.points.push(1);
  assert.equal(noParent.points.length, 0, "mutating successor points leaves previous record untouched");
  next.points.pop();
});
