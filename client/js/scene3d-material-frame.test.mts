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

test("wgpuTextureCacheKey caches long URI keys only within a live generation", () => {
  const fromKey = src.indexOf('  function wgpuTextureCacheKey');
  const toKey = src.indexOf('  var wgpuMaterialSamplerCache', fromKey);
  assert.ok(fromKey >= 0 && toKey > fromKey);
  const keyCode = ts.transpileModule(src.slice(fromKey, toKey), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const fromTargets = src.indexOf('  function wgpuBasisTargets');
  const toTargets = src.indexOf('  function wgpuBasisVkFormat', fromTargets);
  assert.ok(fromTargets >= 0 && toTargets > fromTargets);
  const targetsSource = src.slice(fromTargets, toTargets);
  assert.match(targetsSource, /features\.has\("texture-compression-bc"\).*targets\.push\("bc7"\)/s);
  assert.match(targetsSource, /features\.has\("texture-compression-astc"\).*targets\.push\("astc4x4"\)/s);
  const targetsCode = ts.transpileModule(targetsSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const realm: any = vm.createContext({ joinCount: 0 });
  vm.runInContext(targetsCode, realm);
  vm.runInContext(keyCode, realm);
  vm.runInContext(`
    const originalJoin = Array.prototype.join;
    Array.prototype.join = function (...args) {
      globalThis.joinCount++;
      return originalJoin.apply(this, args);
    };
  `, realm);
  const key = realm.wgpuTextureCacheKey;
  const fields = [
    "uri", "role", "colorSpace", "view", "format", "width", "height",
    "faces", "mipLevels", "previewURI", "refinementURI", "wrapS", "wrapT",
  ];
  const longUri = `https://example.test/${"x".repeat(2048)}`;
  const descriptor: any = Object.fromEntries(fields.map((field) => [field, field]));
  descriptor.uri = longUri;
  const generation: any = {};
  const expected = (value: any) => fields.map((field) => value[field]).concat(["", "", ""]).join("\u0000");

  assert.equal(key(descriptor, undefined, generation), expected(descriptor));
  assert.equal(realm.joinCount, 1);
  assert.equal(key({ ...descriptor }, undefined, generation), expected(descriptor));
  assert.equal(realm.joinCount, 1, "same content in a new descriptor reuses the key");

  for (const field of fields) {
    descriptor[field] = field === "uri" ? `${longUri}-mutated` : `${field}-mutated`;
    assert.equal(key(descriptor, undefined, generation), expected(descriptor), `${field} remains in key order`);
  }
  assert.equal(realm.joinCount, 14, "each in-place field mutation invalidates the cached key");

  const generationDescriptor: any = Object.fromEntries(fields.map((field) => [field, field]));
  generationDescriptor.uri = longUri;
  const generationA: any = {};
  const generationB: any = {};
  key(generationDescriptor, undefined, generationA);
  key(generationDescriptor, undefined, generationB);
  const afterGenerations = realm.joinCount;
  key(generationDescriptor, undefined, generationA);
  key(generationDescriptor, undefined, generationB);
  assert.equal(realm.joinCount, afterGenerations, "each generation reuses only its own cached key");
  assert.equal(afterGenerations, 16, "a different generation does not reuse another generation's key");

  const disposedDescriptor: any = Object.fromEntries(fields.map((field) => [field, field]));
  disposedDescriptor.uri = longUri;
  const disposedGeneration: any = { disposed: true };
  key(disposedDescriptor, undefined, disposedGeneration);
  key(disposedDescriptor, undefined, disposedGeneration);
  assert.equal(realm.joinCount, 18, "disposed generations do not cache keys");

  const capacityGeneration: any = {};
  const first: any = Object.fromEntries(fields.map((field) => [field, field]));
  first.uri = `${longUri}/0`;
  key(first, undefined, capacityGeneration);
  for (let index = 1; index < 10; index++) {
    const fresh: any = Object.fromEntries(fields.map((field) => [field, field]));
    fresh.uri = `${longUri}/${index}`;
    key(fresh, undefined, capacityGeneration);
  }
  const beforeEvictedKey = realm.joinCount;
  key(first, undefined, capacityGeneration);
  assert.equal(realm.joinCount, beforeEvictedKey + 1, "the bounded cache evicts its oldest key");

  const withoutGeneration: any = Object.fromEntries(fields.map((field) => [field, field]));
  withoutGeneration.uri = longUri;
  const beforeNoGeneration = realm.joinCount;
  assert.equal(key(withoutGeneration), expected(withoutGeneration));
  assert.equal(key(withoutGeneration), expected(withoutGeneration));
  assert.equal(realm.joinCount, beforeNoGeneration + 2, "calls without a generation retain uncached behavior");

  const basisDescriptor: any = Object.fromEntries(fields.map((field) => [field, field]));
  basisDescriptor.uri = longUri;
  basisDescriptor.colorSpace = "srgb";
  basisDescriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")] = { id: "basis-id" };
  const basisDevice = { features: new Set(["texture-compression-bc", "texture-compression-astc"]) };
  assert.equal(realm.wgpuBasisTargets(basisDevice).join(","), "bc7,astc4x4");
  const basisGeneration: any = {};
  const basisKey = key(basisDescriptor, basisDevice, basisGeneration);
  assert.equal(
    basisKey,
    fields.map((field) => basisDescriptor[field]).concat(["basis-id", "bc7,astc4x4", "srgb"]).join("\u0000"),
    "Basis id, ordered format targets, and colorspace are included in the key",
  );
  basisDescriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")].id = "other-basis";
  assert.notEqual(key(basisDescriptor, basisDevice, basisGeneration), basisKey, "Basis identity changes the key");
  basisDescriptor[Symbol.for("gosx.scene3d.gltf.basis.v1")].id = "basis-id";
  const otherTargetDevice = { features: new Set(["texture-compression-etc2"]) };
  assert.notEqual(key(basisDescriptor, otherTargetDevice, basisGeneration), basisKey, "format target changes the key");
  basisDescriptor.colorSpace = "linear";
  assert.notEqual(key(basisDescriptor, basisDevice, basisGeneration), basisKey, "Basis colorspace changes the key");
});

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

test('in-place material descriptor mutations match JSON serialization', () => {
  const c = fixture();
  const mat: any = {
    kind: 'pbr',
    textureDescriptors: {
      baseColor: { uri: 'a.png', wrapS: 1, wrapT: 2 },
      normal: { uri: 'n.png', scale: 1 },
    },
  };
  const signature = () => {
    const result = c.webGPUMaterialSignature(mat);
    assert.equal(result, JSON.stringify(c.materialCacheFields.map((key: string) => mat[key])));
    return result;
  };
  const changes = [
    () => { mat.textureDescriptors.baseColor.uri = 'b.png'; },
    () => { mat.textureDescriptors.baseColor.wrapS = 3; },
    () => { mat.textureDescriptors.baseColor.minFilter = 4; },
    () => { delete mat.textureDescriptors.baseColor.minFilter; },
    () => {
      const descriptor = mat.textureDescriptors.baseColor;
      const wrapS = descriptor.wrapS;
      delete descriptor.wrapS;
      descriptor.wrapS = wrapS;
    },
    () => { mat.textureDescriptors.baseColor.extra = 'changed'; },
    () => { delete mat.textureDescriptors.baseColor.extra; },
    () => { mat.textureDescriptors.normal.uri = 'changed.png'; },
    () => { mat.textureDescriptors.normal.scale = 0.5; },
    () => { mat.textureDescriptors.emissive = { uri: 'e.png' }; },
    () => { delete mat.textureDescriptors.emissive; },
    () => {
      const descriptor = mat.textureDescriptors.baseColor;
      delete mat.textureDescriptors.baseColor;
      mat.textureDescriptors.baseColor = descriptor;
    },
  ];
  let previous = signature();
  for (const change of changes) {
    change();
    const next = signature();
    assert.notEqual(next, previous);
    previous = next;
  }
});

test('equal-content replacement texture descriptors retain the same material signature', () => {
  const c = fixture();
  const mat: any = { kind: 'pbr', textureDescriptors: { baseColor: { uri: 'a.png', wrapS: 1, minFilter: 2 } } };
  const signature = () => {
    const result = c.webGPUMaterialSignature(mat);
    assert.equal(result, JSON.stringify(c.materialCacheFields.map((key: string) => mat[key])));
    return result;
  };
  const first = signature();
  mat.textureDescriptors = { baseColor: { uri: 'a.png', wrapS: 1, minFilter: 2 } };
  assert.equal(signature(), first);
});

test('material signatures serialize nested descriptor data, arrays, and custom toJSON values', () => {
  const c = fixture();
  const mat: any = {
    kind: 'pbr',
    textureDescriptors: [{ data: { channels: [1, 2, 3] } }],
  };
  const signature = () => {
    const result = c.webGPUMaterialSignature(mat);
    assert.equal(result, JSON.stringify(c.materialCacheFields.map((key: string) => mat[key])));
    return result;
  };
  let previous = signature();
  mat.textureDescriptors[0].data.channels[1] = 9;
  let next = signature();
  assert.notEqual(next, previous);
  previous = next;
  mat.textureDescriptors[0].data.channels.push(4);
  next = signature();
  assert.notEqual(next, previous);
  previous = next;

  const custom: any = {
    value: 'first',
    toJSON() { return { serialized: this.value }; },
  };
  mat.textureDescriptors[0].data = custom;
  next = signature();
  assert.notEqual(next, previous);
  previous = next;
  custom.value = 'second';
  next = signature();
  assert.notEqual(next, previous);
  previous = next;

  const prototype = { inherited: 'not serialized' };
  const descriptor = Object.assign(Object.create(prototype), { uri: 'custom.png', nested: { value: 1 } });
  mat.textureDescriptors[0] = descriptor;
  next = signature();
  assert.notEqual(next, previous);
  previous = next;
  descriptor.nested.value = 2;
  next = signature();
  assert.notEqual(next, previous);
});

test('unchanged plain texture descriptors do not stringify again', () => {
  const c = fixture();
  const hostStringify = JSON.stringify;
  let stringifyCalls = 0;
  c.JSON = {
    stringify(value: any) {
      stringifyCalls++;
      return hostStringify(value);
    },
  };
  const mat: any = {
    kind: 'pbr',
    textureDescriptors: { baseColor: { uri: 'a.png', wrapS: 1 }, normal: { uri: 'b.png', wrapT: 2 } },
  };
  const result = c.webGPUMaterialSignature(mat);
  assert.equal(result, JSON.stringify(c.materialCacheFields.map((key: string) => mat[key])));
  assert.equal(stringifyCalls, 1);
  for (let i = 0; i < 100; i++) assert.equal(c.webGPUMaterialSignature(mat), result);
  assert.equal(stringifyCalls, 1);
});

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

test('material signatures match JSON serialization for arrays and nested values', () => {
  const c = fixture();
  assert.ok(c.materialCacheFields.length > 0);
  const material = (value: any) => ({ kind: 'pbr', color: value }) as any;
  const signature = (mat: any) => {
    const result = c.webGPUMaterialSignature(mat);
    assert.equal(result, JSON.stringify(c.materialCacheFields.map((key: string) => mat[key])));
    return result;
  };

  const mat = material([1, 8, 3]);
  const initialVector = signature(mat);
  mat.color = [1, 8, 3];
  assert.equal(signature(mat), initialVector);
  assert.equal(c.window.__gosx_scene3d_counters.materialSignatures, 1);

  mat.color = [1, 2];
  const arraySignature = signature(mat);
  mat.color = '1,2';
  const stringSignature = signature(mat);
  assert.notEqual(stringSignature, arraySignature);

  mat.color = { uri: 'a' };
  const objectSignature = signature(mat);
  mat.color = JSON.stringify({ uri: 'a' });
  const jsonSignature = signature(mat);
  assert.notEqual(jsonSignature, objectSignature);

  mat.color = [null];
  const nullSignature = signature(mat);
  mat.color = [''];
  assert.notEqual(signature(mat), nullSignature);

  const ambiguous = ['a,b', 'c'];
  const ambiguousMat = material(ambiguous);
  const beforeAmbiguous = signature(ambiguousMat);
  ambiguous[0] = 'a';
  ambiguous[1] = 'b,c';
  assert.notEqual(signature(ambiguousMat), beforeAmbiguous);

  const texture = { uri: 'texture.png' };
  assert.notEqual(signature(material({ texture })), signature(material(JSON.stringify({ texture }))));

  const typed = new Float32Array([1, 2, 3]);
  const typedMat = material(typed);
  const typedSignature = signature(typedMat);
  assert.equal(signature(typedMat), typedSignature);
  assert.equal(signature(material(new Float32Array([1, 2, 3]))), typedSignature);
  const large = Array.from({ length: 512 }, (_: any, i: number) => i);
  const largeMat = material(large);
  const largeSignature = signature(largeMat);
  assert.equal(signature(largeMat), largeSignature);
  assert.equal(signature(material(Array.from({ length: 512 }, (_: any, i: number) => i))), largeSignature);

  const primitiveVector = [4, 5, 6];
  const primitiveMat = material(primitiveVector);
  const primitiveSignature = signature(primitiveMat);
  (primitiveVector as any).join = () => { throw new Error('unchanged vector must not be joined'); };
  assert.equal(c.webGPUMaterialSignature(primitiveMat), primitiveSignature);
  assert.equal(primitiveSignature, JSON.stringify(c.materialCacheFields.map((key: string) => primitiveMat[key])));

  const customValue = { current: 'before' };
  const custom = ['custom'] as any;
  custom.toJSON = () => customValue.current;
  const customMat = material(custom);
  const customSignature = signature(customMat);
  customValue.current = 'after';
  assert.notEqual(signature(customMat), customSignature);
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

test('material frame groups are cached by signature across reorder and swept by epoch', () => {
  const c = fixture();
  const first: any = {
    kind: 'pbr', roughness: 0.25,
    textureDescriptors: { baseColor: { uri: 'a.png', wrapS: 1, wrapT: 2 } },
  };
  const second: any = {
    kind: 'pbr', roughness: 0.75,
    textureDescriptors: { baseColor: { uri: 'b.png', wrapS: 1, wrapT: 2 } },
  };
  const bundle: any = { meshObjects: [], materials: [first, second] };
  const prep = (e: number) => {
    bundle.meshObjects = bundle.materials.map((_: any, i: number) => ({ cut: null, materialIndex: i }));
    return c.webGPUPrepareMaterialFrame(c.frame, c.device, bundle, e, c.createBuffer, new Set());
  };
  const created: any[] = [];
  const group = (slot: number, material: any, lean: boolean) =>
    c.webGPUFrameMaterialGroup(c.frame, slot, material, false, lean, () => {
      const value = { id: created.length };
      created.push(value);
      return value;
    });

  prep(1);
  const firstFull = group(0, first, false);
  const firstLean = group(0, first, true);
  const secondFull = group(1, second, false);
  assert.equal(created.length, 3);

  const firstClone = JSON.parse(JSON.stringify(first));
  bundle.materials = [second, firstClone];
  prep(2);
  assert.equal(group(1, firstClone, false), firstFull);
  assert.equal(group(1, firstClone, true), firstLean);
  assert.equal(group(0, second, false), secondFull);
  assert.equal(created.length, 3);
  assert.equal(c.frame.groupKeys.size, 2);
  const entries = Array.from(c.frame.groupKeys.values()) as any[];
  assert.equal(entries[0].slots.length, 4);
  assert.equal(entries[1].slots.length, 4);
  const tokens = entries.flatMap((entry: any) => Array.from(entry.slots));
  assert.equal(tokens.length, 8);
  assert.equal(new Set(tokens).size, 8);
  assert.equal(c.frame.resources.size, 3);
  assert.equal(c.frame.resources.has(c.frame.groupKeys.get(c.frame.signatures[1]).slots[0]), true);
  assert.equal(c.frame.resources.has(c.frame.groupKeys.get(c.frame.signatures[1]).slots[2]), true);
  assert.equal(c.frame.resources.has(c.frame.groupKeys.get(c.frame.signatures[0]).slots[0]), true);

  bundle.materials = [second];
  prep(3);
  c.webGPUSweepMaterialFrame(c.frame, new Set());
  assert.equal(c.frame.resources.size, 1);
  assert.equal(c.frame.groupKeys.size, 1);

  bundle.materials = [second, firstClone];
  prep(4);
  const readdedFull = group(1, firstClone, false);
  const readdedLean = group(1, firstClone, true);
  assert.notEqual(readdedFull, firstFull);
  assert.notEqual(readdedLean, firstLean);
  assert.equal(group(0, second, false), secondFull);
  assert.equal(created.length, 5);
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
  const groupKeys = f.groupKeys;
  const signature = f.signatures[0];
  const record = f.groupKeys.get(signature);
  assert.equal(record.slots.length, 4);
  for (const key of record.slots) f.resources.set(key, {owner: {}, seenEpoch: 1});
  prep([a, b]);
  assert.equal(f.groupKeys, groupKeys);
  assert.equal(f.groupKeys.get(signature), record);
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
