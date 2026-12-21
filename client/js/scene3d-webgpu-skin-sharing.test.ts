"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");

function loadSkinInputFunctions(globals) {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const first = source.indexOf("  function webGPUElioSkinVertexBuffer");
  const last = source.indexOf("  function webGPUElioEnsureOutputBuffer", first);
  assert.ok(first >= 0 && last > first);
  const code = ts.transpileModule(source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext(globals);
  vm.runInContext(code, context);
  return context;
}

function loadHydrationObjectFunction() {
  const source = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/model-hydration.ts"), "utf8");
  const first = source.indexOf("  function sceneInstantiateModelObject(");
  const last = source.indexOf("\n  function sceneModelMeshObject(", first);
  assert.ok(first >= 0 && last > first);
  const dependencies = `
    var sceneSkinnedBindIdentityBySource = new WeakMap();
    var sceneRigidPrimitiveGeometry = new WeakMap();
    function sceneApplyMaterialOverride(raw) { return Object.assign({}, raw); }
    function normalizeSceneObject(raw) { return Object.assign({}, raw, { vertices: Object.assign({}, raw.vertices) }); }
    function sceneModelMeshObject(object) { return object; }
  `;
  const code = ts.transpileModule(dependencies + source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({});
  vm.runInContext(code, context);
  return context.sceneInstantiateModelObject;
}

test("hydration gives only non-morph skinned bind vertices a shared non-enumerable source identity", () => {
  const instantiate = loadHydrationObjectFunction();
  const rawVertices = { count: 1, positions: new Float32Array([0, 0, 0]) };
  const raw = { vertices: rawVertices, skin: {} };
  const first = instantiate(raw, {}, "one", 0, null);
  const second = instantiate(raw, {}, "two", 1, null);
  assert.notEqual(first.vertices, second.vertices, "each actor keeps its own CPU wrapper");
  const firstIdentity = Object.getOwnPropertyDescriptor(first.vertices, "_gosxSkinBindSourceIdentity");
  const secondIdentity = Object.getOwnPropertyDescriptor(second.vertices, "_gosxSkinBindSourceIdentity");
  assert.ok(firstIdentity && secondIdentity);
  assert.equal(firstIdentity.enumerable, false);
  assert.equal(firstIdentity.configurable, false);
  assert.equal(firstIdentity.value, secondIdentity.value);
  assert.equal(instantiate({ vertices: rawVertices, skin: {}, _morphAnim: {} }, {}, "morph", 2, null).vertices._gosxSkinBindSourceIdentity, undefined);
  assert.equal(instantiate({ vertices: rawVertices }, {}, "rigid", 3, null).vertices._gosxSkinBindSourceIdentity, undefined);
});

test("skinned instances share only identical immutable bind inputs and replace disposed shared buffers safely", () => {
  const created = [];
  const uploads = [];
  const packCalls = [];
  const meshState = { pointsEntryGPUBuffers: new Set() };
  const api = loadSkinInputFunctions({
    GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 },
    webGPUDirectAttribute: (obj, key) => obj.vertices[key],
    webGPUDefaultAttributeData: (_state, obj, key) => obj.vertices[key],
    wgpuSameItems: (a, b) => a.length === b.length && a.every((value, index) => Object.is(value, b[index])),
    wgpuPackElioSkinVertices: (_key, _count, paddedCount) => { packCalls.push(paddedCount); return new Uint8Array(paddedCount * 72); },
    wgpuTrackedBufferSize: (buffer) => buffer.size,
    wgpuCreateTrackedBuffer: (state, _device, _usage, size) => {
      const buffer = { size, destroyed: false, destroy() { this.destroyed = true; } };
      created.push(buffer); state.pointsEntryGPUBuffers.add(buffer); return buffer;
    },
  });
  const device = { queue: { writeBuffer: (buffer, _offset, bytes) => uploads.push([buffer, bytes.byteLength]) } };
  const identity = {};
  const vertices = (position = 2) => ({
    count: 1, immutable: true,
    positions: new Float32Array([position, 0, 0]), joints: new Float32Array([0, 0, 0, 0]),
    weights: new Float32Array([1, 0, 0, 0]), normals: new Float32Array([0, 0, 1]),
    tangents: new Float32Array([1, 0, 0, 1]), uvs: new Float32Array([0, 0]),
    _gosxSkinBindSourceIdentity: identity,
  });
  const actor = (position = 2) => ({ vertices: vertices(position), geometryRevision: 0 });
  const first = actor(), matching = actor();
  const shared = api.webGPUElioSkinVertexBuffer(meshState, device, first, 1, 64, 2);
  assert.equal(api.webGPUElioSkinVertexBuffer(meshState, device, matching, 1, 64, 2), shared);
  assert.equal(created.length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(packCalls.length, 1, "identical hydrated siblings pack the shared input only once");
  assert.equal(api.webGPUElioSkinVertexBuffer(meshState, device, matching, 1, 64, 2), shared, "a hot per-instance cache hit does not upload again");
  assert.equal(uploads.length, 1);

  const paddedPrivate = api.webGPUElioSkinVertexBuffer(meshState, device, matching, 1, 128, 2);
  assert.notEqual(paddedPrivate, shared, "a different packed layout cannot alias the shared buffer");
  const countPrivate = api.webGPUElioSkinVertexBuffer(meshState, device, actor(), 2, 64, 2);
  assert.notEqual(countPrivate, shared, "a different active vertex count cannot alias the shared buffer");
  const jointPrivate = api.webGPUElioSkinVertexBuffer(meshState, device, actor(), 1, 64, 3);
  assert.notEqual(jointPrivate, shared, "a different joint layout cannot alias the shared buffer");
  const changed = actor(3);
  const privateBuffer = api.webGPUElioSkinVertexBuffer(meshState, device, changed, 1, 64, 2);
  assert.notEqual(privateBuffer, shared, "different active attribute bits get a private input buffer");
  assert.equal(shared.destroyed, false, "a detached instance cannot destroy another instance's shared input");
  first.geometryRevision = 1;
  const revisedPrivate = api.webGPUElioSkinVertexBuffer(meshState, device, first, 1, 64, 2);
  assert.notEqual(revisedPrivate, shared, "a revision change detaches privately");
  assert.equal(shared.destroyed, false);

  meshState.pointsEntryGPUBuffers.delete(shared);
  shared.destroy();
  const replacement = api.webGPUElioSkinVertexBuffer(meshState, device, actor(), 1, 64, 2);
  assert.notEqual(replacement, shared);
  assert.equal(meshState.pointsEntryGPUBuffers.has(replacement), true, "replacement remains in renderer disposal tracking");
  assert.equal(created.length, 7);
  assert.equal(uploads.length, 7);
});

test("mutable vertices with a stale shared cache detach instead of reusing shared input", () => {
  const created = [];
  const packCalls = [];
  const meshState = { pointsEntryGPUBuffers: new Set() };
  const api = loadSkinInputFunctions({
    GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 },
    webGPUDirectAttribute: (obj, key) => obj.vertices[key],
    webGPUDefaultAttributeData: (_state, obj, key) => obj.vertices[key],
    wgpuSameItems: (a, b) => a.length === b.length && a.every((value, index) => Object.is(value, b[index])),
    wgpuPackElioSkinVertices: (_key, _count, paddedCount) => { packCalls.push(paddedCount); return new Uint8Array(paddedCount * 72); },
    wgpuTrackedBufferSize: (buffer) => buffer.size,
    wgpuCreateTrackedBuffer: (state, _device, _usage, size) => {
      const buffer = { size, destroy() {} }; created.push(buffer); state.pointsEntryGPUBuffers.add(buffer); return buffer;
    },
  });
  const device = { queue: { writeBuffer() {} } };
  const v = { count: 1, immutable: true, positions: new Float32Array([0, 0, 0]), joints: new Float32Array(4), weights: new Float32Array([1, 0, 0, 0]), normals: new Float32Array([0, 0, 1]), tangents: new Float32Array([1, 0, 0, 1]), uvs: new Float32Array(2), _gosxSkinBindSourceIdentity: {} };
  const object = { vertices: v, geometryRevision: 0 };
  const shared = api.webGPUElioSkinVertexBuffer(meshState, device, object, 1, 64, 1);
  v.immutable = false;
  assert.notEqual(api.webGPUElioSkinVertexBuffer(meshState, device, object, 1, 64, 1), shared);
  assert.equal(created.length, 2);
  assert.equal(meshState.pointsEntryGPUBuffers.has(shared), true);
  assert.equal(packCalls.length, 2, "the shared input and detached private input are each packed once");
});
