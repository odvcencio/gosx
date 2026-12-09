"use strict";
// Skinned-rig first use and upload: the skin input packer, the bone-matrix change flag, and the
// per-frame budget for rigs drawn for the first time.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");

function loadSection(start: string, end: string, globals: any = {}): any {
  const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
  const source = readSceneRendererBackendSrc("webgpu");
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  const code = ts.transpileModule(source.slice(first, last), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ ...globals });
  vm.runInContext(code, context);
  return context;
}

test("the skin input packer matches the byte layout of the per-field DataView packer it replaced", () => {
  const sceneNumber = (value: any, fallback: any) => { const number = Number(value); return Number.isFinite(number) ? number : fallback; };
  // The earlier packer, kept as the reference: one DataView write per field.
  function reference(src: any, count: number, paddedCount: number, jointCount: number) {
    const [positions, joints, weights, normals, tangents] = src, stride = 72, bytes = new Uint8Array(paddedCount * stride), view = new DataView(bytes.buffer), maxJoint = Math.max(0, jointCount - 1), sn = sceneNumber;
    for (let i = 0; i < paddedCount; i++) {
      const off = i * stride, f = (o: number, v: any, d = 0) => view.setFloat32(off + o, sn(v, d), true);
      if (i >= count) { view.setFloat32(off + 12, 1, true); continue; }
      const p = i * 3, q = i * 4, w0 = Math.max(0, sn(weights[q], 0)), w1 = Math.max(0, sn(weights[q + 1], 0)), w2 = Math.max(0, sn(weights[q + 2], 0)), w3 = Math.max(0, sn(weights[q + 3], 0));
      const sum = w0 + w1 + w2 + w3, ws = sum <= 1e-6 ? [1, 0, 0, 0] : [w0 / sum, w1 / sum, w2 / sum, w3 / sum];
      for (let k = 0; k < 3; k++) { f(k * 4, positions[p + k]); f(44 + k * 4, normals[p + k]); }
      for (let k = 0; k < 4; k++) {
        f(12 + k * 4, ws[k]);
        view.setUint32(off + 28 + k * 4, Math.min(maxJoint, Math.max(0, Math.floor(sn(joints[q + k], 0)))), true);
        f(56 + k * 4, tangents[q + k], k === 0 || k === 3 ? 1 : 0);
      }
    }
    return bytes;
  }
  const api = loadSection("  function wgpuPackElioSkinVertices", "  function wgpuEmitGPUTiming", { sceneNumber });
  let seed = 12345;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const count = 37, padded = 64;
  const fill = (n: number) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = rand() * 4 - 2; return a; };
  const positions = fill(count * 3), normals = fill(count * 3), tangents = fill(count * 4), weights = fill(count * 4), joints = fill(count * 4).map((v: number) => Math.floor((v + 2) * 3));
  // Edge cases: zero weights, negative weights, NaN and infinite values, joints past the last joint, plain arrays with strings.
  weights.set([0, 0, 0, 0], 0); weights.set([-1, -2, 0, 0], 4); weights.set([NaN, 1, Infinity, 2], 8);
  positions[3] = NaN; normals[4] = -Infinity; tangents[0] = NaN; tangents[3] = NaN; tangents[5] = Infinity; joints[0] = 99; joints[1] = -3; joints[2] = NaN; joints[3] = 2.9;
  const arrays = [positions, joints, weights, normals, tangents];
  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(arrays, count, padded, 5)), Array.from(reference(arrays, count, padded, 5)));
  const plain = arrays.map((a: any) => Array.from(a, (v: number, i: number) => (i % 7 === 0 ? String(v) : v)));
  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(plain, count, padded, 5)), Array.from(reference(plain, count, padded, 5)));
  assert.deepEqual(Array.from(api.wgpuPackElioSkinVertices(arrays, count, padded, 0)), Array.from(reference(arrays, count, padded, 0)));
});

test("bone matrices are recomputed and flagged changed only when the model or a joint matrix changed", () => {
  const api = loadSection("  // webGPUFiniteOr", "  // webGPUObjectResourceOwner returns", {
    sceneNumber: (value: any, fallback: any) => { const number = Number(value); return Number.isFinite(number) ? number : fallback; },
    webGPUObjectModelMatrix: (obj: any) => obj.model,
  });
  const identity = (): any => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
  const joints = new Float32Array(32); joints.set(identity(), 0); joints.set(identity(), 16); joints[28] = 2;
  const obj: any = { model: identity(), skin: { jointMatrices: joints } };
  obj.model[12] = 5;
  const first = api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "the first frame uploads");
  assert.equal(first[12], 5); assert.equal(first[28], 2 + 5, "joint 1 translation x is its own 2 plus the model's 5");
  const again = api.webGPUElioBoneData({ model: Float32Array.from(obj.model), skin: obj.skin }, 2);
  assert.equal(again, first, "the same array is returned so the uploaded copy stays valid");
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, false, "equal inputs, even in a fresh model array, are unchanged");
  joints[28] = 3;
  const moved = api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "a joint change uploads");
  assert.equal(moved, first);
  assert.equal(moved[28], 3 + 5);
  obj.model[12] = 6;
  api.webGPUElioBoneData(obj, 2);
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true, "a model change uploads");
  const grown = new Float32Array(48); grown.set(joints, 0); grown.set(identity(), 32);
  obj.skin.jointMatrices = grown;
  assert.notEqual(api.webGPUElioBoneData(obj, 3), first, "a new joint count makes a new array");
  assert.equal(obj.skin._gosxWGPUElioBoneChanged, true);
});

test("first-use skin staging builds rigs within the budget, keeps waiting while some are left, and never stalls", () => {
  const tracked = new Set<any>();
  const meshState = { pointsEntryGPUBuffers: tracked };
  const built: string[] = [];
  const api = loadSection("  // First use of a skinned rig", "  // stamps, when given", {
    webGPUObjectIsSkinned: (obj: any) => !!obj.skin,
    webGPUObjectVertexCount: (obj: any) => obj.vertices.count,
    webGPUElioSkinRecord: (state: any, _device: any, obj: any) => {
      built.push(obj.id);
      const buffer = {}; state.pointsEntryGPUBuffers.add(buffer);
      obj.vertices._gosxWGPUElioSkinVertexData = { buffer };
      return obj.id === "bad" ? null : {};
    },
  });
  const rig = (id: string, count = 64): any => ({ id, skin: {}, vertices: { count } });
  const bytes = 64 * 72;
  const bundle = { meshObjects: [rig("a"), rig("b"), rig("c"), { id: "culled", viewCulled: true, skin: {}, vertices: { count: 64 } }, { id: "static", vertices: { count: 3 } }] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), true, "two of three rigs fit, so one waits");
  assert.deepEqual(built, ["a", "b"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), false, "the last rig builds and nothing waits");
  assert.deepEqual(built, ["a", "b", "c"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, bundle, bytes * 2), false, "built rigs cost nothing");
  assert.equal(built.length, 3, "culled and unskinned objects are never built");
  const huge = { meshObjects: [rig("x", 6400), rig("y", 6400)] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, huge, 1), true, "a rig larger than the budget still builds, one per frame");
  assert.deepEqual(built.slice(3), ["x"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, huge, 1), false);
  const failing = { meshObjects: [rig("bad"), rig("d")] };
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, failing, 1), false, "a rig that cannot build spends nothing and does not hold up the next one");
  assert.deepEqual(built.slice(5), ["bad", "d"]);
  assert.equal(api.webGPUStageSkinFirstUse(meshState, {}, { meshObjects: [rig("e"), rig("f")] }), false, "the default budget covers small scenes in one frame");
});

test("an interrupted shadow pass uploads the matrices its recorded draws will read", () => {
  const { wgpuWriteDirtyRuns } = loadSection("  var WGPU_DIRTY_RUN_GAP_BYTES", "  // webGPUFiniteOr");
  const arena = loadSection("  // The shadow arena keeps", "  function ensureShadowFrameBufferCapacity", { wgpuWriteDirtyRuns });
  const state = { shadowFrameBuffer: {}, shadowFrameBufferCapacity: 2, shadowFrameBufferStride: 256 };
  const gpu = new Float32Array(128);
  const device = { queue: { writeBuffer(_buffer: unknown, offset: number, data: Float32Array) { gpu.set(data, offset / 4); } } };
  const matrix = Float32Array.from({ length: 16 }, (_, i) => i + 1);
  const pending = Object.assign(new Error("next caster awaits validation"), { pipelineValidation: true });
  const api = loadSection("  function renderShadowPass(", "  function wgpuDrawShadowCasters(", {
    gpuPassTimestampWrites: () => null,
    applyShadowPassViewport() {},
    wgpuDrawShadowCasters() { arena.wgpuShadowArenaSet(state, 256, matrix); throw pending; },
    wgpuShadowArenaFlush: arena.wgpuShadowArenaFlush,
  });
  const encoder = { beginRenderPass: () => ({ end() {} }) };
  assert.throws(() => api.renderShadowPass(state, device, encoder, matrix, {}, { view: {} }, {}), pending);
  assert.deepEqual(gpu.slice(64, 80), matrix);
});
