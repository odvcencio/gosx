import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('../runtime/node_modules/typescript');
const { readSceneRendererBackendSrc } = createRequire(import.meta.url)('./scene3d-renderer-source-set.ts');
const src = readSceneRendererBackendSrc('webgpu');
const from = src.indexOf('  var materialCacheFields');
const to = src.indexOf('  function wgpuTrim', from);
assert.ok(from >= 0 && to > from);
const code = ts.transpileModule(src.slice(from, to), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture() {
  const writes: any[] = [];
  const ctx: any = {
    console, WeakMap, Map, Set, Float32Array, Uint32Array, Uint8Array, JSON, Object, Array, Math,
    window: { __gosx_scene3d_counters: {} },
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2 },
    SCENE_WEBGPU_CUTAWAY_SLOT_BYTES: 128,
    sceneNumber: (v: any, d: any) => typeof v === 'number' ? v : d,
    destroyRendererGPUResource: () => {},
    webGPUCutawayHasSlot: (o: any) => Boolean(o),
    webGPUObjectModelMatrix: (o: any) => o.matrix || null,
    webGPUCutawayKey: () => null,
    webGPUFiniteOr: (v: any, d: any) => typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity ? v : d,
    dirtyCounts: [] as number[],
    wgpuWriteDirtyRuns: (_device: any, _buffer: any, _data: any, _stride: any, _slots: any, _bytes: any, count: number) => { ctx.dirtyCounts.push(count); },
    wgpuPackPBRMaterialExtra: () => {},
    cutWrites: writes,
    webGPUCutawayWrite: (frame: any, offset: number, cut: any) => {
      writes.push(cut ? 'cut' : 'clear');
      const i = offset / 4 + 16, v = cut ? 99 : 0;
      const changed = frame.data[i] !== v; frame.data[i] = v; return changed;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  ctx.frame = { signatures: [], resources: new Map(), offsets: new Map(), groups: [], capacity: 0 };
  ctx.device = { limits: {}, queue: { writeBuffer: () => {} } };
  ctx.createBuffer = () => ({});
  return ctx;
}

test('material signature is lazy on hits and catches nested mutation', () => {
  const c = fixture();
  const mat: any = { kind: 'pbr', roughness: NaN, texture: { uri: 'a' } };
  const s1 = c.webGPUMaterialSignature(mat);
  assert.equal(c.webGPUMaterialSignature(mat), s1);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 1);
  mat.texture.uri = 'b';
  const s2 = c.webGPUMaterialSignature(mat);
  assert.notEqual(s2, s1);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 2);
  assert.equal(c.webGPUMaterialSignature(mat), s2);
});

test('material signature cache preserves exact small-array values and detects mutations', () => {
  const c = fixture();
  const mat: any = { kind: 'pbr', color: [1, 2, 3] };
  const sig = () => c.webGPUMaterialSignature(mat);

  const initial = sig();
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 1);
  mat.color = [1, 2, 3]; // A new array with equivalent primitive values is still a cache hit.
  assert.equal(sig(), initial);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 1);

  const sameArray = mat.color;
  sameArray[1] = 4;
  const mutated = sig();
  assert.notEqual(mutated, initial);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 2);

  sameArray[0] = '1'; sameArray[1] = '4'; // Same comma-joined text, different element types.
  const typed = sig();
  assert.notEqual(typed, mutated);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 3);

  sameArray[0] = 'a,b'; sameArray[1] = 'c';
  const firstCollision = sig();
  sameArray[0] = 'a'; sameArray[1] = 'b,c'; // Also the same comma-joined text.
  const secondCollision = sig();
  assert.notEqual(secondCollision, firstCollision);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 5);

  mat.texture = { uri: 'before' };
  const beforeNestedMutation = sig();
  mat.texture.uri = 'after';
  const afterNestedMutation = sig();
  assert.notEqual(afterNestedMutation, beforeNestedMutation);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 7);
});

test('unchanged Float32Array matrix skips dirty runs; edits, signed zero and nonfinite still upload sanitized', () => {
  const c = fixture();
  const matrix = new Float32Array(16);
  matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
  const obj: any = { cut: null, materialIndex: 0, retainedGeometry: true, matrix };
  const bundle = { meshObjects: [obj], materials: [{ kind: 'pbr' }] };
  const prep = (e: number) => { c.webGPUPrepareMaterialFrame(c.frame, c.device, bundle, e, c.createBuffer, new Set()); return c.dirtyCounts.at(-1); };
  const slot = () => c.frame.data.subarray(c.frame.stride / 4, c.frame.stride / 4 + 16);
  assert.equal(prep(1), 1); // resized: initial upload
  assert.equal(prep(2), 0); // unchanged Float32Array: fast path, no dirty run
  matrix[0] = 2; // in-place edit of the retained array
  assert.equal(prep(3), 1);
  assert.equal(slot()[0], 2);
  assert.equal(prep(4), 0);
  matrix[1] = -0; // Object.is distinguishes -0 from the stored +0
  assert.equal(prep(5), 1);
  assert.ok(Object.is(slot()[1], -0));
  assert.equal(prep(6), 0);
  matrix[1] = NaN; // nonfinite sanitizes to the column default (0) on the slow path
  assert.equal(prep(7), 1);
  assert.equal(slot()[1], 0);
  assert.ok(!Object.is(slot()[1], -0));
  matrix[0] = Infinity; // sanitizes to 1, differing from the stored 2
  assert.equal(prep(8), 1);
  assert.equal(slot()[0], 1);
  assert.equal(prep(9), 0); // sanitized again to same bits, though dirty inputs differ
});

test('uncut slots skip clearing until occupant cut state or matrix changes; groups reuse arrays', () => {
  const c = fixture();
  const obj: any = { cut: null, materialIndex: 0 };
  const bundle = { meshObjects: [obj], materials: [{ kind: 'pbr' }] };
  const prep = (e: number) => c.webGPUPrepareMaterialFrame(c.frame, c.device, bundle, e, c.createBuffer, new Set());
  prep(1);
  const groupArr = c.frame.groups[0];
  const bg = c.webGPUFrameMaterialGroup(c.frame, 0, bundle.materials[0], false, false, () => ({}));
  assert.ok(bg);
  const before = c.cutWrites.length;
  prep(2); // unchanged uncut: no pointless clearing, stale group slot reset
  assert.equal(c.cutWrites.length, before);
  assert.equal(c.frame.groups[0], groupArr);
  assert.equal(groupArr.length, 0);
  obj.cut = {}; prep(3);
  assert.equal(c.cutWrites.at(-1), 'cut');
  obj.cut = null; prep(4); // cut -> uncut must clear
  assert.equal(c.cutWrites.at(-1), 'clear');
  assert.equal(c.frame.data[c.frame.stride / 4 + 16], 0);
  const n = c.cutWrites.length;
  prep(5);
  assert.equal(c.cutWrites.length, n);
});

test('material signature rows and active keys survive reorder, duplicates, mutation and churn', () => {
  const c = fixture();
  const f = c.frame;
  const a = { kind: 'pbr', color: '#111111' };
  const aClone = { ...a };
  const b = { kind: 'pbr', color: '#222222' };
  const cObject = { kind: 'pbr', color: '#333333' };
  const d = { kind: 'pbr', color: '#444444' };
  const sig = (material: any) => c.webGPUMaterialSignature(material);
  const rowFor = (material: any) => f.groupKeys.find((row: string[]) => row[0] === `${sig(material)}:0`);
  const keysFor = (materials: any[]) => [...new Set(materials.flatMap((material) => [0, 1, 2, 3].map((slot) => `${sig(material)}:${slot}`)))].sort();
  const checkRow = (row: string[], material: any) => assert.deepEqual([...row], [0, 1, 2, 3].map((slot) => `${sig(material)}:${slot}`));
  const prep = (materials: any[], missingMaterial = false) => {
    f.epoch = (f.epoch || 0) + 1;
    c.webGPUMaterialFrameRefreshSignatures(f, materials, missingMaterial);
    c.webGPUSweepMaterialFrame(f, new Set());
  };

  prep([a, b, cObject]);
  const initialRows = new Map([[sig(a), rowFor(a)], [sig(b), rowFor(b)], [sig(cObject), rowFor(cObject)]]);
  for (const material of [a, b, cObject]) checkRow(rowFor(material), material);
  assert.deepEqual([...f.activeKeys].sort(), keysFor([a, b, cObject]));

  const active = f.activeKeys;
  let additions = 0;
  const add = active.add.bind(active);
  (active as any).add = (key: string) => { additions++; return add(key); };
  const revision = f.signatureRevision;
  for (const key of initialRows.get(sig(a))!) f.resources.set(key, { owner: {}, seenEpoch: -1 });
  prep([cObject, a, aClone, b]);
  assert.ok(f.signatureRevision > revision, 'signature revision changes for a reorder');
  assert.equal(additions, 0, 'unchanged membership does not reinsert active keys');
  assert.strictEqual(f.groupKeys[0], initialRows.get(sig(cObject)));
  assert.strictEqual(f.groupKeys[1], initialRows.get(sig(a)));
  assert.strictEqual(f.groupKeys[2], initialRows.get(sig(a)), 'duplicate clone reuses the signature row');
  assert.strictEqual(f.groupKeys[3], initialRows.get(sig(b)));
  for (const material of [cObject, a, aClone, b]) checkRow(rowFor(material), material);
  assert.deepEqual([...f.activeKeys].sort(), keysFor([cObject, a, aClone, b]));
  assert.equal(f.resources.size, 4, 'duplicate references keep the material resources alive');

  prep([cObject, d, b]);
  assert.equal(f.activeKeys.size, 12);
  assert.ok(f.activeKeys.size <= 3 * 4);
  assert.deepEqual([...f.activeKeys].sort(), keysFor([cObject, d, b]));
  assert.equal(f.resources.size, 0, 'resources are swept once the last matching row is removed');
  for (const key of f.groupKeys[1]) f.resources.set(key, { owner: {}, seenEpoch: -1 });
  const beforeMutation = f.signatureRevision;
  d.color = '#444455';
  prep([cObject, d, b]);
  assert.ok(f.signatureRevision > beforeMutation, 'material mutation invalidates its signature row');
  assert.ok(f.groupKeys[1].every((key: string) => f.activeKeys.has(key)));
  assert.equal(f.resources.size, 0, 'resources for the mutated signature are swept');

  for (let i = 0; i < 8; i++) {
    const churned = { kind: 'pbr', color: `#${i}00000` };
    prep([cObject, churned, b]);
    assert.equal(f.activeKeys.size, 12);
    assert.deepEqual([...f.activeKeys].sort(), keysFor([cObject, churned, b]));
  }
  prep([cObject, d, b], true);
  const missing = c.webGPUMaterialSignature(undefined);
  checkRow(f.groupKeys[3], undefined);
  assert.deepEqual([...f.groupKeys[3]], [0, 1, 2, 3].map((slot) => `${missing}:${slot}`));
  assert.equal(f.activeKeys.size, 16, 'missing material retains all four variants');
  for (const key of f.groupKeys[3]) f.resources.set(key, { owner: {}, seenEpoch: -1 });
  prep([cObject, d, b]);
  assert.deepEqual([...f.activeKeys].sort(), keysFor([cObject, d, b]));
  assert.equal(f.resources.size, 0, 'missing-material resources are swept when the fallback disappears');
});

test('material membership retains unused layouts, drops removed signatures and expires fallback draws', () => {
  const c = fixture();
  const f = c.frame;
  const a = {kind: 'pbr', color: '#111111'};
  const b = {kind: 'pbr', color: '#222222'};
  const prep = (materials: any[]) => {
    f.epoch = (f.epoch || 0) + 1;
    c.webGPUMaterialFrameRefreshSignatures(f, materials, false);
    c.webGPUSweepMaterialFrame(f, new Set());
  };
  prep([a, b]);
  const keys = [...f.groupKeys[0]];
  for (const key of keys) f.resources.set(key, {owner: {}, seenEpoch: 1});
  const membership = f.activeKeys;
  prep([a, b]);
  assert.equal(f.activeKeys, membership);
  assert.equal(f.resources.size, 4);
  prep([b, a, a]);
  assert.equal(f.resources.size, 4);
  prep([b]);
  assert.equal(f.resources.size, 0);
  c.webGPUFrameMaterialGroup(f, 3, a, false, false, () => ({}));
  c.webGPUSweepMaterialFrame(f, new Set());
  assert.equal(f.resources.size, 1);
  prep([b]);
  assert.equal(f.resources.size, 0);
});

test('static slot reuse refreshes materials and expires on a new revision or an unmarked frame', () => {
  const c = fixture();
  let scans = 0;
  const matrix = new Float32Array(16);
  matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
  const object = { retainedGeometry: true, materialIndex: 0, matrix };
  const material = { kind: 'pbr', roughness: 0.2 };
  const bundle = { meshObjects: [object], materials: [material] };
  const a = {}, b = {};
  c.webGPUObjectModelMatrix = () => { scans++; return matrix; };
  let epoch = 0;
  const prep = (token?: object) => c.webGPUPrepareMaterialFrame(c.frame, c.device, bundle, ++epoch, c.createBuffer, new Set(), token);
  prep(a);
  const revision = c.frame.signatureRevision;
  prep(a);
  assert.equal(c.frame.signatureRevision, revision);
  material.roughness = 0.8;
  prep(a);
  assert.equal(scans, 1);
  assert.ok(c.frame.signatureRevision > revision);
  matrix[12] = 4;
  prep(b);
  assert.equal(scans, 2);
  assert.equal(c.frame.data[c.frame.stride / 4 + 12], 4);
  prep();
  prep(b);
  assert.equal(scans, 4);
  bundle.materials = [];
  prep(b);
  prep(b);
  assert.equal(scans, 6);
  assert.equal(c.frame.staticMeshes, null);
});
