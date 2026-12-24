import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

import crypto from "node:crypto";
const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const { createContext } = require("./runtime-test-harness.ts");
const { architecture, readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const TURBO_TS_PATH = path.join(REPO_ROOT, "client/runtime/scene3d/webgl-vao-ubo.ts");

function transpileTS(source: string) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function createTurboContext(extraGlobals = {}) {
  const ctx = vm.createContext({
    Math, Number, Array, Object, String, Boolean, JSON, Map, Set, WeakMap,
    Float32Array, Uint32Array, Int32Array, Uint8Array, ArrayBuffer,
    ...extraGlobals,
  });
  const source = fs.readFileSync(TURBO_TS_PATH, "utf8");
  vm.runInContext(transpileTS(source), ctx, { filename: "webgl-vao-ubo.js" });
  return ctx;
}

interface MockGLObject { id: number; kind: string }
type MockGLOp = [name: string, ...args: unknown[]];
interface MultiDrawCall {
  kind: string; mode: GLenum; type: GLenum; drawCount: number;
  counts: number[]; offsets: number[]; instanceCounts?: number[];
}

function createMockWebGL2(options: { blockIndices?: Record<string, number>; withMultiDraw?: boolean } = {}) {
  let seq = 0;
  let contextLost = false;
  const ops: MockGLOp[] = [];
  const vaos = new Set<MockGLObject>();
  const buffers = new Set<MockGLObject>();
  const storage = new Map<MockGLObject | null, Uint8Array<ArrayBuffer>>();
  const blockIndices = new Map(Object.entries(options.blockIndices || { SceneFrameUBO: 0, SceneMaterialUBO: 1 }));
  const multiDrawCalls: MultiDrawCall[] = [];
  const multiDrawExt = options.withMultiDraw ? {
    multiDrawElementsInstancedWEBGL(mode: GLenum, counts: Int32Array, countsOffset: number, type: GLenum,
        offsets: Int32Array, offsetsOffset: number, instanceCounts: Int32Array, instanceOffset: number, drawCount: number) {
      ops.push(["multiDrawElementsInstancedWEBGL", mode, drawCount]);
      multiDrawCalls.push({
        kind: "instanced",
        mode,
        type,
        drawCount,
        counts: Array.from(counts.slice(countsOffset, countsOffset + drawCount)),
        offsets: Array.from(offsets.slice(offsetsOffset, offsetsOffset + drawCount)),
        instanceCounts: Array.from(instanceCounts.slice(instanceOffset, instanceOffset + drawCount)),
      });
    },
    multiDrawElementsWEBGL(mode: GLenum, counts: Int32Array, countsOffset: number, type: GLenum, offsets: Int32Array, offsetsOffset: number, drawCount: number) {
      ops.push(["multiDrawElementsWEBGL", mode, drawCount]);
      multiDrawCalls.push({
        kind: "elements",
        mode,
        type,
        drawCount,
        counts: Array.from(counts.slice(countsOffset, countsOffset + drawCount)),
        offsets: Array.from(offsets.slice(offsetsOffset, offsetsOffset + drawCount)),
      });
    },
  } : null;

  let boundArrayBuffer: MockGLObject | null = null;
  let boundElementBuffer: MockGLObject | null = null;
  let boundUniformBuffer: MockGLObject | null = null;
  let boundVAO: MockGLObject | null = null;

  const gl = {
    TRIANGLES: 0x0004,
    FLOAT: 0x1406,
    UNSIGNED_INT: 0x1405,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    STATIC_DRAW: 0x88e4,
    ops,
    vaos,
    buffers,
    storage,
    multiDrawCalls,
    setContextLost(lost: boolean) {
      contextLost = Boolean(lost);
      if (contextLost) {
        vaos.clear();
        buffers.clear();
        storage.clear();
        boundVAO = null;
      }
    },
    isContextLost() { return contextLost; },
    getExtension(name: string) {
      ops.push(["getExtension", name]);
      if (name === "WEBGL_multi_draw") return multiDrawExt;
      return null;
    },
    createVertexArray() {
      const vao = { id: ++seq, kind: "vao" };
      vaos.add(vao);
      ops.push(["createVertexArray", vao.id]);
      return vao;
    },
    deleteVertexArray(vao: MockGLObject) {
      vaos.delete(vao);
      if (boundVAO === vao) boundVAO = null;
      ops.push(["deleteVertexArray", vao && vao.id]);
    },
    bindVertexArray(vao: MockGLObject | null) {
      boundVAO = vao;
      ops.push(["bindVertexArray", vao ? vao.id : null]);
    },
    createBuffer() {
      const buf = { id: ++seq, kind: "buffer" };
      buffers.add(buf);
      ops.push(["createBuffer", buf.id]);
      return buf;
    },
    deleteBuffer(buf: MockGLObject) {
      buffers.delete(buf);
      storage.delete(buf);
      ops.push(["deleteBuffer", buf && buf.id]);
    },
    bindBuffer(target: GLenum, buf: MockGLObject | null) {
      if (target === gl.ARRAY_BUFFER) boundArrayBuffer = buf;
      else if (target === gl.ELEMENT_ARRAY_BUFFER) boundElementBuffer = buf;
      else if (target === gl.UNIFORM_BUFFER) boundUniformBuffer = buf;
      ops.push(["bindBuffer", target, buf ? buf.id : null]);
    },
    bufferData(target: GLenum, dataOrSize: number | ArrayBufferView) {
      const targetBuf = target === gl.ARRAY_BUFFER ? boundArrayBuffer : target === gl.ELEMENT_ARRAY_BUFFER ? boundElementBuffer : boundUniformBuffer;
      const bytes = typeof dataOrSize === "number"
        ? new Uint8Array(dataOrSize)
        : new Uint8Array(dataOrSize.buffer, dataOrSize.byteOffset, dataOrSize.byteLength).slice();
      storage.set(targetBuf, bytes);
      ops.push(["bufferData", target, targetBuf && targetBuf.id, bytes.length]);
    },
    bufferSubData(target: GLenum, offset: number, data: ArrayBufferView) {
      const targetBuf = target === gl.UNIFORM_BUFFER ? boundUniformBuffer : boundArrayBuffer;
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const dst = storage.get(targetBuf);
      if (dst) dst.set(bytes, offset);
      ops.push(["bufferSubData", target, targetBuf && targetBuf.id, offset, bytes.length]);
    },
    bindBufferRange(target: GLenum, index: number, buffer: MockGLObject | null, offset: number, size: number) {
      ops.push(["bindBufferRange", target, index, buffer && buffer.id, offset, size]);
    },
    getUniformBlockIndex(program: { id: number } | null, name: string) {
      ops.push(["getUniformBlockIndex", program && program.id, name]);
      return blockIndices.has(name) ? blockIndices.get(name) : 0xffffffff;
    },
    uniformBlockBinding(program: { id: number } | null, blockIndex: number, bindingPoint: number) {
      ops.push(["uniformBlockBinding", program && program.id, blockIndex, bindingPoint]);
    },
    enableVertexAttribArray(loc: number) { ops.push(["enableVertexAttribArray", loc]); },
    vertexAttribPointer(loc: number, size: number, type: GLenum, normalized: boolean, stride: number, offset: number) {
      ops.push(["vertexAttribPointer", loc, size, type, normalized, stride, offset]);
    },
    vertexAttribIPointer(loc: number, size: number, type: GLenum, stride: number, offset: number) {
      ops.push(["vertexAttribIPointer", loc, size, type, stride, offset]);
    },
    vertexAttribDivisor(loc: number, divisor: number) { ops.push(["vertexAttribDivisor", loc, divisor]); },
    drawElements(mode: GLenum, count: number, type: GLenum, offset: number) {
      ops.push(["drawElements", mode, count, type, offset]);
    },
    drawElementsInstanced(mode: GLenum, count: number, type: GLenum, offset: number, instanceCount: number) {
      ops.push(["drawElementsInstanced", mode, count, type, offset, instanceCount]);
    },
    drawArrays(mode: GLenum, first: number, count: number) {
      ops.push(["drawArrays", mode, first, count]);
    },
    drawArraysInstanced(mode: GLenum, first: number, count: number, instanceCount: number) {
      ops.push(["drawArraysInstanced", mode, first, count, instanceCount]);
    },
  };
  return gl;
}

interface VertexBinding {
  location: number; buffer: object; size?: number; offset?: number; stride?: number; divisor?: number; byteLength?: number;
}

test("interleaved VAO attribute keys track mutations, first size and generation", () => {
  const ctx = createTurboContext();
  const cache = ctx.sceneWebGLCreateVAOCache(4);
  const buffer = {};
  const a: VertexBinding = { location: 1, buffer, size: 3, offset: 16, stride: 64 };
  const b: Record<string, unknown> = { ...a, location: 2, offset: 32 };
  const key = () => ctx.sceneWebGLBuildVAOKey(cache, [a, b], null).key;
  const first = key();
  assert.equal(key(), first);
  for (const [field, value] of Object.entries({location: 3, size: 2, type: 5121, integer: true,
    normalized: true, stride: 72, offset: 44, divisor: 1})) {
    const old = b[field];
    b[field] = value;
    assert.notEqual(key(), first, field);
    b[field] = old;
    assert.equal(key(), first);
  }
  a.byteLength = 256;
  const sized = key();
  assert.notEqual(sized, first);
  assert.equal(key(), sized);
  ctx.sceneWebGLInvalidateVAOBuffer(null, cache, buffer, 256);
  assert.notEqual(key(), sized);
});

test("VAO cache hits on identical geometry/layout/divisor, misses on divisor/layout changes, and auto-invalidates on resize, replace, context loss, and disposal", () => {
  const ctx = createTurboContext();
  const gl = createMockWebGL2();
  const cache = ctx.sceneWebGLCreateVAOCache(2);
  const posBuf = gl.createBuffer();
  const normBuf = gl.createBuffer();
  const instBuf = gl.createBuffer();
  const idxBuf = gl.createBuffer();

  const layoutA = [
    { location: 0, buffer: posBuf, size: 3, stride: 0, offset: 0, divisor: 0, byteLength: 36 },
    { location: 1, buffer: normBuf, size: 3, stride: 0, offset: 0, divisor: 0, byteLength: 36 },
    { location: 4, buffer: instBuf, size: 4, stride: 64, offset: 0, divisor: 1, byteLength: 256 },
  ];

  // First acquisition: miss + configure VAO
  const first = ctx.sceneWebGLAcquireVAO(gl, cache, layoutA, idxBuf, 24);
  assert.equal(first.hit, false);
  assert.equal(gl.vaos.size, 1);
  assert.equal(gl.ops.filter((op) => op[0] === "vertexAttribPointer").length, 3);
  assert.equal(gl.ops.filter((op) => op[0] === "vertexAttribDivisor" && op[2] === 1).length, 1);

  // Second acquisition with re-ordered attribute array but identical layout/divisor: HIT, zero attrib setup!
  const mark = gl.ops.length;
  const second = ctx.sceneWebGLAcquireVAO(gl, cache, [layoutA[2], layoutA[0], layoutA[1]], idxBuf, 24);
  assert.equal(second.hit, true);
  assert.equal(second.vao, first.vao);
  assert.equal(gl.ops.slice(mark).filter((op) => op[0] === "createVertexArray" || op[0] === "vertexAttribPointer").length, 0);

  // Changing divisor creates a distinct VAO
  const layoutB = [
    { location: 0, buffer: posBuf, size: 3, stride: 0, offset: 0, divisor: 0, byteLength: 36 },
    { location: 4, buffer: instBuf, size: 4, stride: 64, offset: 0, divisor: 2, byteLength: 256 },
  ];
  const third = ctx.sceneWebGLAcquireVAO(gl, cache, layoutB, idxBuf, 24);
  assert.equal(third.hit, false);
  assert.notEqual(third.vao, first.vao);
  assert.equal(gl.vaos.size, 2);

  // LRU eviction when maxEntries=2 is exceeded
  const posBuf2 = gl.createBuffer();
  const fourth = ctx.sceneWebGLAcquireVAO(gl, cache, [
    { location: 0, buffer: posBuf2, size: 3, byteLength: 48 },
  ], null);
  assert.equal(fourth.hit, false);
  assert.equal(gl.vaos.size, 2);
  assert.equal(cache.stats.evictions, 1);

  // Automatic invalidation on buffer resize (same instBuf handle, new byteLength 512 != 256)
  const resized = ctx.sceneWebGLAcquireVAO(gl, cache, [
    { location: 0, buffer: posBuf, size: 3, stride: 0, offset: 0, divisor: 0, byteLength: 36 },
    { location: 4, buffer: instBuf, size: 4, stride: 64, offset: 0, divisor: 2, byteLength: 512 },
  ], idxBuf, 24);
  assert.equal(resized.hit, false);
  assert.notEqual(resized.vao, third.vao);
  assert.ok(cache.stats.invalidations >= 1);

  // Explicit buffer replacement invalidation
  const removedCount = ctx.sceneWebGLInvalidateVAOBuffer(gl, cache, posBuf2);
  assert.equal(removedCount, 1);
  assert.equal(gl.vaos.size, 1);

  // Context loss clears entries cleanly and returns null
  gl.setContextLost(true);
  assert.equal(ctx.sceneWebGLAcquireVAO(gl, cache, layoutA, idxBuf, 24), null);
  assert.equal(cache.contextEpoch, 2);
  assert.equal(cache.entries.size, 0);
  gl.setContextLost(false);

  // Re-acquire after context recovery, then dispose
  const recovered = ctx.sceneWebGLAcquireVAO(gl, cache, layoutA, idxBuf, 24);
  assert.ok(recovered && recovered.vao);
  ctx.sceneWebGLDisposeVAOCache(gl, cache);
  assert.equal(gl.vaos.size, 0);
  assert.equal(cache.disposed, true);
  assert.equal(ctx.sceneWebGLAcquireVAO(gl, cache, layoutA, idxBuf, 24), null);
});

test("std140 layout engine enforces exact GLSL std140 byte alignments and scalar packing", () => {
  const ctx = createTurboContext();
  const layout = ctx.sceneWebGLComputeStd140Layout([
    { name: "aFloat", type: "float" },
    { name: "aVec2", type: "vec2" },
    { name: "aVec3", type: "vec3" },
    { name: "packedScalar", type: "float" },
    { name: "aBool", type: "bool" },
    { name: "aMat3", type: "mat3" },
    { name: "scalarArray", type: "float", count: 3 },
  ]);

  // float(0..4) -> align 8: vec2(8..16) -> align 16: vec3(16..28) -> packed float(28..32)
  // bool(32..36) -> align 16: mat3(48..96) -> scalarArray[3] stride 16(96..144) -> total 144
  assert.equal(layout.offsets.aFloat.offset, 0);
  assert.equal(layout.offsets.aVec2.offset, 8);
  assert.equal(layout.offsets.aVec3.offset, 16);
  assert.equal(layout.offsets.packedScalar.offset, 28);
  assert.equal(layout.offsets.aBool.offset, 32);
  assert.equal(layout.offsets.aMat3.offset, 48);
  assert.equal(layout.offsets.scalarArray.offset, 96);
  assert.equal(layout.offsets.scalarArray.stride, 16);
  assert.equal(layout.byteLength, 144);

  const scratch = ctx.sceneWebGLPackStd140Block(layout, {
    aFloat: 2.5,
    aVec2: [3, 4],
    aVec3: [5, 6, 7],
    packedScalar: 8.25,
    aBool: true,
    aMat3: [1, 0, 0, 0, 2, 0, 0, 0, 3],
    scalarArray: [11, 22, 33],
  });
  assert.equal(scratch.f32[0], 2.5);
  assert.deepEqual(Array.from(scratch.f32.slice(2, 4)), [3, 4]);
  assert.deepEqual(Array.from(scratch.f32.slice(4, 8)), [5, 6, 7, 8.25]);
  assert.equal(scratch.u32[8], 1);
  assert.equal(scratch.f32[12], 1);
  assert.equal(scratch.f32[17], 2);
  assert.equal(scratch.f32[22], 3);
  assert.equal(scratch.f32[24], 11);
  assert.equal(scratch.f32[28], 22);
  assert.equal(scratch.f32[32], 33);
});

test("std140 Frame & Material UBOs pack exact byte layouts and skip redundant uploads via dirty hash & bindBufferRange cache", () => {
  const ctx = createTurboContext();
  const gl = createMockWebGL2();
  const pool = ctx.sceneWebGLCreateUBOPool();
  const prog = { id: 42 };

  const frameScratch = ctx.sceneWebGLCreateStd140Scratch(320);
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]);
  const proj = new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0]);
  ctx.sceneWebGLPackStd140FrameUBO(frameScratch, {
    viewMatrix: view,
    projectionMatrix: proj,
    cameraPosition: { x: 1, y: 2, z: 3 },
    environment: { exposure: 1.5, fogDensity: 0.05, lightModel: "physical", toneMapping: "aces" },
    linear: true,
    lightCount: 3,
    hasEnvMap: true,
    hasIBL: false,
  });
  assert.equal(frameScratch.buffer.byteLength, 320);
  assert.deepEqual(Array.from(frameScratch.f32.slice(48, 52)), [1, 2, 3, 1.5]);
  assert.equal(frameScratch.u32[72], 3);
  assert.equal(frameScratch.u32[73], 1);
  assert.equal(frameScratch.u32[74], 1);
  assert.equal(frameScratch.u32[75], 1);
  assert.equal(frameScratch.u32[76], 1);
  assert.equal(frameScratch.u32[77], 1);
  assert.equal(frameScratch.u32[78], 0);

  // First upload uploads bytes + binds range + binds program block
  const u1 = ctx.sceneWebGLUploadUBO(gl, pool, "SceneFrameUBO", 0, frameScratch.f32, 320);
  assert.equal(u1.uploaded, true);
  assert.equal(ctx.sceneWebGLBindProgramUBO(gl, pool, prog, "SceneFrameUBO", 0), true);
  assert.equal(ctx.sceneWebGLBindProgramUBO(gl, pool, prog, "MissingBlock", 2), false);

  // Steady frames with identical data: 0 bufferSubData, 0 bindBufferRange, 0 uniformBlockBinding!
  const mark = gl.ops.length;
  for (let f = 0; f < 10; f++) {
    const uSteady = ctx.sceneWebGLUploadUBO(gl, pool, "SceneFrameUBO", 0, frameScratch.f32, 320);
    assert.equal(uSteady.uploaded, false);
    ctx.sceneWebGLBindProgramUBO(gl, pool, prog, "SceneFrameUBO", 0);
  }
  assert.equal(gl.ops.slice(mark).filter((op) => op[0] === "bufferSubData").length, 0);
  assert.equal(gl.ops.slice(mark).filter((op) => op[0] === "bindBufferRange").length, 0);
  assert.equal(gl.ops.slice(mark).filter((op) => op[0] === "uniformBlockBinding").length, 0);
  assert.equal(pool.stats.skippedUploads, 10);
  assert.equal(pool.stats.skippedBindRanges, 10);

  // Material UBO: bit-level dirty check catches signed zero / uint flag mutation
  const matScratch = ctx.sceneWebGLCreateStd140Scratch(192);
  ctx.sceneWebGLPackStd140MaterialUBO(matScratch, {
    color: [1, 0.5, 0.25, 1],
    roughness: 0.35,
    metalness: 0.8,
    alphaCutoff: 0.5,
    unlit: true,
    texture: "/albedo.png",
  }, 7);
  assert.equal(matScratch.buffer.byteLength, 192);
  assert.equal(matScratch.f32[3], Math.fround(0.35));
  assert.equal(matScratch.f32[7], Math.fround(0.8));
  assert.equal(matScratch.f32[43], 0.5);
  assert.equal(matScratch.u32[46], 7);
  assert.ok((matScratch.u32[44] & 1) === 1); // unlit bit

  const m1 = ctx.sceneWebGLUploadUBO(gl, pool, "SceneMaterialUBO", 1, matScratch.f32, 192);
  assert.equal(m1.uploaded, true);
  // Signed zero flip on roughness/anisotropy triggers dirty upload
  matScratch.f32[33] = -0.0;
  const m2 = ctx.sceneWebGLUploadUBO(gl, pool, "SceneMaterialUBO", 1, matScratch.f32, 192);
  assert.equal(m2.uploaded, true);

  ctx.sceneWebGLDisposeUBOPool(gl, pool);
  assert.equal(gl.buffers.size, 0);
});

test("Indexed and WEBGL_multi_draw batching uses multiDraw when available and transparently falls back when absent", () => {
  const ctx = createTurboContext();
  const items = [
    { count: 36, offsetBytes: 0, instanceCount: 4 },
    { count: 72, offsetBytes: 144, instanceCount: 12 },
    { count: 0, offsetBytes: 0, instanceCount: 5 }, // skipped
    { count: 24, offsetBytes: 432, instanceCount: 2 },
  ];

  // 1. With WEBGL_multi_draw extension
  const glMulti = createMockWebGL2({ withMultiDraw: true });
  const rInst = ctx.sceneWebGLMultiDrawElements(glMulti, items, { instanced: true });
  assert.deepEqual({ ...rInst }, { usedMultiDraw: true, drawCalls: 1, items: 3 });
  assert.equal(glMulti.multiDrawCalls.length, 1);
  assert.equal(glMulti.multiDrawCalls[0].kind, "instanced");
  assert.deepEqual(glMulti.multiDrawCalls[0].counts, [36, 72, 24]);
  assert.deepEqual(glMulti.multiDrawCalls[0].offsets, [0, 144, 432]);
  assert.deepEqual(glMulti.multiDrawCalls[0].instanceCounts, [4, 12, 2]);

  // Non-instanced multi-draw
  const rNonInst = ctx.sceneWebGLMultiDrawElements(glMulti, [
    { count: 12, offsetBytes: 0 },
    { count: 18, offsetBytes: 48 },
  ]);
  assert.deepEqual({ ...rNonInst }, { usedMultiDraw: true, drawCalls: 1, items: 2 });
  assert.equal(glMulti.multiDrawCalls[1].kind, "elements");

  // 2. Without WEBGL_multi_draw extension -> transparent fallback
  const glFallback = createMockWebGL2({ withMultiDraw: false });
  const rFallbackInst = ctx.sceneWebGLMultiDrawElements(glFallback, items, { instanced: true });
  assert.deepEqual({ ...rFallbackInst }, { usedMultiDraw: false, drawCalls: 3, items: 3 });
  assert.deepEqual(
    glFallback.ops.filter((op) => op[0] === "drawElementsInstanced"),
    [
      ["drawElementsInstanced", glFallback.TRIANGLES, 36, glFallback.UNSIGNED_INT, 0, 4],
      ["drawElementsInstanced", glFallback.TRIANGLES, 72, glFallback.UNSIGNED_INT, 144, 12],
      ["drawElementsInstanced", glFallback.TRIANGLES, 24, glFallback.UNSIGNED_INT, 432, 2],
    ],
  );

  const glFallbackSingle = createMockWebGL2({ withMultiDraw: false });
  const rFallbackSingle = ctx.sceneWebGLMultiDrawElements(glFallbackSingle, [
    { count: 12, offsetBytes: 0 },
    { count: 18, offsetBytes: 48 },
  ]);
  assert.deepEqual({ ...rFallbackSingle }, { usedMultiDraw: false, drawCalls: 2, items: 2 });
  assert.deepEqual(
    glFallbackSingle.ops.filter((op) => op[0] === "drawElements"),
    [
      ["drawElements", glFallbackSingle.TRIANGLES, 12, glFallbackSingle.UNSIGNED_INT, 0],
      ["drawElements", glFallbackSingle.TRIANGLES, 18, glFallbackSingle.UNSIGNED_INT, 48],
    ],
  );

  // Single-batch draw helper covers indexed + non-indexed instanced fallback
  ctx.sceneWebGLDrawInstancedBatch(glFallbackSingle, 30, 10, 3);
  ctx.sceneWebGLDrawInstancedBatch(glFallbackSingle, 0, 10, 3);
  assert.ok(glFallbackSingle.ops.some((op) => op[0] === "drawElementsInstanced" && op[2] === 30 && op[5] === 3));
  assert.ok(glFallbackSingle.ops.some((op) => op[0] === "drawArraysInstanced" && op[3] === 10 && op[4] === 3));
});

test("WebGL backend module-level typeof-guarded safe hooks never throw ReferenceError when sliced alone, preserve SCENE_PBR_FRAGMENT_SOURCE hash, and integrate cleanly with webgl-vao-ubo.ts", () => {
  const webglSource = readSceneRendererBackendSrc("webgl", {
    availableSources: architecture.sourceSets.webgl.sources,
  });

  // Verify SCENE_PBR_FRAGMENT_SOURCE base hash is untouched
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(REPO_ROOT, "client/js/bootstrap-src/10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(transpileTS(webglSource), env.context);
  // Static shadow layer (PR 975): shadowFactor takes a clampDepth flag and each light samples its cascade and static layer in one loop.
  // Wave 4A: height-correlated Smith GGX BRDF, equirect V-coord fix, unlit sRGB encode, backface TBN bitangent flip.
  // Wave 5: post-normal-map gosxSpecularRoughness and high-gloss distributionGGX.
  // Wave 10: IGN shadow rotation + physical aerial perspective.
  // POM, packed ORM and diffuse transmission share this path.
  const fragment = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", env.context);
  assert.match(fragment, /gosxRectLTCSpecular\(/);
  assert.match(fragment, /specularEnvironment = skyReflection \* fresnelSchlickRoughness/);
  assert.match(fragment, /lightType == 5/);
  assert.equal(
    crypto.createHash("sha256").update(fragment).digest("hex"),
    "ec9db08e5c8508f83958043c023b938c6ad8c087cc8cd2bab1c158181140b5b4"
  );
  const cloud = vm.runInContext("SCENE_CLOUD_GLSL", env.context);
  assert.doesNotMatch(cloud, /\bfma\s*\(/);
  assert.match(cloud, /float gosxCloudMulAdd\(float a,float b,float c\)/);
  assert.match(fragment, /int lightType = [^;]+;[\s\S]*float attenuation = 1\.0;[\s\S]*reliefPending && lightType == 1/);

  const safeSliceStart = webglSource.indexOf("function sceneWebGLSafeInvalidateVAOBuffer");
  const disposeStart = webglSource.indexOf("function sceneWebGLSafeDisposeTurbo", safeSliceStart);
  const safeSliceEnd = webglSource.indexOf("}", disposeStart) + 1;
  assert.ok(safeSliceStart >= 0 && disposeStart > safeSliceStart && safeSliceEnd > disposeStart, "module-level safe turbo wrappers exist in WebGL backend");
  const safeSlice = transpileTS(webglSource.slice(safeSliceStart, safeSliceEnd));

  // 1. Sliced alone WITHOUT webgl-vao-ubo.ts: zero ReferenceErrors, fallback draw works
  const isolatedCtx = vm.createContext({ Float32Array, Uint32Array });
  vm.runInContext(safeSlice, isolatedCtx, { filename: "webgl-safe-slice.js" });
  const glAlone = createMockWebGL2();
  const fakeBuf = { id: 99 };
  isolatedCtx.sceneWebGLSafeInvalidateVAOBuffer(glAlone, fakeBuf, 64);
  isolatedCtx.sceneWebGLSafeSyncFrameUBO(glAlone, { id: 1 }, new Float32Array(16), new Float32Array(16), { x: 0, y: 0, z: 0 }, {}, false);
  isolatedCtx.sceneWebGLSafeSyncMaterialUBO(glAlone, { id: 1 }, { color: [1, 1, 1, 1] }, 0, {});
  isolatedCtx.sceneWebGLSafeDrawInstancedBatch(glAlone, 24, 8, 5);
  isolatedCtx.sceneWebGLSafeDrawInstancedBatch(glAlone, 0, 8, 5);
  isolatedCtx.sceneWebGLSafeDisposeTurbo(glAlone);
  assert.deepEqual(
    glAlone.ops.filter((op) => op[0] === "drawElementsInstanced" || op[0] === "drawArraysInstanced"),
    [
      ["drawElementsInstanced", glAlone.TRIANGLES, 24, glAlone.UNSIGNED_INT, 0, 5],
      ["drawArraysInstanced", glAlone.TRIANGLES, 0, 8, 5],
    ],
  );

  // 2. Loaded WITH webgl-vao-ubo.ts: safe wrappers drive UBO uploads + VAO invalidation + cleanup
  const joinedCtx = createTurboContext();
  vm.runInContext(safeSlice, joinedCtx, { filename: "webgl-safe-joined.js" });
  const glJoined = createMockWebGL2();
  const prog = { id: 7 };
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  joinedCtx.sceneWebGLSafeSyncFrameUBO(glJoined, prog, view, proj, { x: 0, y: 1, z: 2 }, { lights: [], environment: {} }, false);
  joinedCtx.sceneWebGLSafeSyncFrameUBO(glJoined, prog, view, proj, { x: 0, y: 1, z: 2 }, { lights: [], environment: {} }, false);
  const state = joinedCtx.sceneWebGLGetTurboState(glJoined);
  assert.equal(state.uboPool.stats.uploads, 1);
  assert.equal(state.uboPool.stats.skippedUploads, 1);
  joinedCtx.sceneWebGLSafeSyncMaterialUBO(glJoined, prog, { roughness: 0.4 }, 0, { _sceneTextureEpoch: 1 });
  assert.equal(state.uboPool.stats.uploads, 2);
  joinedCtx.sceneWebGLSafeDisposeTurbo(glJoined);
  assert.equal(glJoined.buffers.size, 0);
});

test("WebGL2 live turbo wires uboFrame/uboLights, per-(geometry,program) VAO pooling, and WEBGL_multi_draw instanced batching", () => {
  const webglSource = readSceneRendererBackendSrc("webgl", {
    availableSources: architecture.sourceSets.webgl.sources,
  });
  const safeSliceStart = webglSource.indexOf("function sceneWebGLSafeInvalidateVAOBuffer");
  const disposeStart = webglSource.indexOf("function sceneWebGLSafeDisposeTurbo", safeSliceStart);
  const safeSliceEnd = webglSource.indexOf("}", disposeStart) + 1;
  const safeSlice = transpileTS(webglSource.slice(safeSliceStart, safeSliceEnd));

  const instStart = webglSource.indexOf("function sceneWebGLDrawInstancedMeshGeometry");
  const instEnd = webglSource.indexOf("\n  function ", instStart + 10);
  const instSlice = transpileTS(webglSource.slice(instStart, instEnd > instStart ? instEnd : webglSource.length));

  // 1. Isolated slice without webgl-vao-ubo.ts never throws
  const isolated = vm.createContext({ Float32Array, Uint32Array, WeakMap, Set, Map });
  vm.runInContext(safeSlice + "\n" + instSlice, isolated);
  const glIso = createMockWebGL2();
  isolated.sceneWebGLSafeSyncLightsUBO(glIso, { id: 1 }, [], {});
  isolated.sceneWebGLSafeBindProgramUBOs(glIso, { id: 1 });
  isolated.sceneWebGLSafeBindDirectVAO(glIso, { id: 1 }, {}, { position: 0 }, new WeakMap());
  isolated.sceneWebGLSafeResetVAO(glIso);

  // 2. Joined with webgl-vao-ubo.ts
  const ctx = createTurboContext();
  vm.runInContext(safeSlice + "\n" + instSlice, ctx);
  const gl = createMockWebGL2({
    withMultiDraw: true,
    blockIndices: { uboFrame: 0, SceneMaterialUBO: 1, uboLights: 2 },
  });
  const progA = { id: 101 };
  const progB = { id: 102 };
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -4, 1]);
  const proj = new Float32Array([1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0]);
  const lights = [{ kind: "directional", directionX: 0.2, directionY: -0.9, directionZ: 0.3, color: [1, 0.95, 0.9], intensity: 2.5 }];

  ctx.sceneWebGLSafeSyncFrameUBO(gl, progA, view, proj, { x: 0, y: 2, z: 4 }, { lights, environment: { exposure: 1.2 } }, true);
  ctx.sceneWebGLSafeSyncLightsUBO(gl, progA, lights, { lightModel: "physical" });
  const turbo = ctx.sceneWebGLGetTurboState(gl);
  assert.ok(turbo.uboPool.uboFrame, "uboFrame slot tracked");
  assert.ok(turbo.uboPool.uboLights, "uboLights slot tracked");
  assert.equal(turbo.uboPool.stats.uploads, 2);

  // Repeat identical lights -> skipped upload
  ctx.sceneWebGLSafeSyncLightsUBO(gl, progA, lights, { lightModel: "physical" });
  assert.equal(turbo.uboPool.stats.skippedUploads, 1);

  // Program switch binds uboFrame and uboLights onto progB
  ctx.sceneWebGLSafeBindProgramUBOs(gl, progB);
  assert.ok(gl.ops.some((op) => op[0] === "uniformBlockBinding" && op[1] === 102 && op[3] === 0));
  assert.ok(gl.ops.some((op) => op[0] === "uniformBlockBinding" && op[1] === 102 && op[3] === 2));

  // Per-(geometry, program) VAO pooling
  const verts = { positions: new Float32Array(9) };
  const posBuf = gl.createBuffer();
  const idxBuf = gl.createBuffer();
  const directCache = new WeakMap();
  directCache.set(verts, { attributes: { positions: { buffer: posBuf, byteLength: 36 }, indices: { buffer: idxBuf, byteLength: 12 } } });
  const attribs = { position: 0, normal: -1, uv: -1, tangent: -1, joints: -1, weights: -1 };

  ctx.sceneWebGLSafeBindDirectVAO(gl, progA, { vertices: verts }, attribs, directCache);
  assert.equal(turbo.vaoCache.stats.misses, 1);
  ctx.sceneWebGLSafeResetVAO(gl);
  ctx.sceneWebGLSafeBindDirectVAO(gl, progA, { vertices: verts }, attribs, directCache);
  assert.equal(turbo.vaoCache.stats.hits, 1);
  ctx.sceneWebGLSafeBindDirectVAO(gl, progB, { vertices: verts }, attribs, directCache);
  assert.equal(turbo.vaoCache.stats.misses, 2, "different program produces distinct pooled VAO");

  // WEBGL_multi_draw via sceneWebGLSafeDrawInstancedBatch and sceneWebGLDrawInstancedMeshGeometry
  ctx.sceneWebGLSafeDrawInstancedBatch(gl, 36, 12, 4, {
    multiDrawItems: [{ count: 18, offsetBytes: 0, instanceCount: 4 }, { count: 18, offsetBytes: 72, instanceCount: 4 }],
  });
  assert.equal(gl.multiDrawCalls.length, 1);
  assert.equal(gl.multiDrawCalls[0].kind, "instanced");

  const geom = {
    vertexCount: 4,
    indexCount: 6,
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    _vaoAttributes: [{ location: 0, buffer: posBuf, size: 3, byteLength: 36 }],
    multiDrawItems: [{ count: 3, offsetBytes: 0, instanceCount: 5 }, { count: 3, offsetBytes: 12, instanceCount: 5 }],
  };
  const owner = new WeakMap();
  const ownedBufs = new Set();
  const cachedFn = (cache: WeakMap<object, object>, key: object, createFn: () => object, uploadFn: (buffer: object, key: object) => void) => {
    let b = cache.get(key);
    if (!b) { b = createFn(); uploadFn(b, key); cache.set(key, b); }
    return b;
  };
  ctx.sceneWebGLDrawInstancedMeshGeometry(gl, owner, ownedBufs, geom, 4, 5, cachedFn);
  assert.equal(gl.multiDrawCalls.length, 2);
  assert.equal(turbo.vaoCache.stats.misses, 3);
  ctx.sceneWebGLDrawInstancedMeshGeometry(gl, owner, ownedBufs, geom, 4, 5, cachedFn);
  assert.equal(turbo.vaoCache.stats.hits, 2);

  const uboBufs = [turbo.uboPool.uboFrame.buffer, turbo.uboPool.uboLights.buffer];
  ctx.sceneWebGLSafeDisposeTurbo(gl);
  for (const ub of uboBufs) assert.equal(gl.buffers.has(ub), false, "turbo UBO buffers must be deleted on dispose");
  assert.equal(gl.vaos.size, 0);
});

test("a retained shadow caster must upload its shading streams before the first color VAO", () => {
  const ctx = createTurboContext();
  const gl = createMockWebGL2();
  const state = ctx.sceneWebGLGetTurboState(gl);
  const depth = { id: 41 }, color = { id: 42 };
  for (const indexed of [false, true]) {
    const vertices = {
      positions: new Float32Array(9), normals: new Float32Array(9),
      uvs: new Float32Array(6), tangents: new Float32Array(12),
      ...(indexed ? { indices: new Uint32Array([0, 1, 2]) } : {}),
    };
    const obj = { vertices };
    const record = (byteLength: number) => ({ buffer: gl.createBuffer(), byteLength });
    const attributes = { positions: record(36), ...(indexed ? { indices: record(12) } : {}) };
    const cache = new WeakMap([[vertices, { attributes }]]);
    const lit = { position: 0, normal: 1, uv: 2, tangent: 3 };
    assert.equal(ctx.sceneWebGLBindDirectVAO(gl, depth, obj, { position: 0 }, cache), true);
    ctx.sceneWebGLResetVAO(gl);
    const misses = state.vaoCache.stats.misses;
    for (const key of ["normals", "uvs", "tangents"] as const) {
      assert.equal(ctx.sceneWebGLBindDirectVAO(gl, color, obj, lit, cache), false, key);
      assert.equal(state.vaoCache.stats.misses, misses, "partial VAO must never enter the cache");
      Object.assign(attributes, { [key]: record(vertices[key].byteLength) });
    }
    assert.equal(ctx.sceneWebGLBindDirectVAO(gl, color, obj, lit, cache), true);
    ctx.sceneWebGLResetVAO(gl);
    const hits = state.vaoCache.stats.hits;
    assert.equal(ctx.sceneWebGLBindDirectVAO(gl, color, obj, lit, cache), true);
    assert.equal(state.vaoCache.stats.hits, hits + 1);
    ctx.sceneWebGLResetVAO(gl);
  }
});

test("material UBO macros survive a packed fragment with a local vector m", () => {
  const ctx = createTurboContext();
  const header = "#version 300 es\nprecision highp float;\n";
  const shader = ctx.sceneWebGLInjectUBOSources({ bindBufferRange() {} },
    header + "uniform mat4 u_viewMatrix;",
    header + "uniform vec3 u_albedo; uniform float u_rimStrength; void main(){vec3 m=u_albedo; m*=u_rimStrength;}");
  assert.match(shader.fragmentSource, /vec4 gosxMaterialRows\[11\]/);
  assert.match(shader.fragmentSource, /#define u_rimStrength gosxMaterialRows\[10\]\.y/);
  assert.doesNotMatch(shader.fragmentSource, /#define \w+ m\[/);
});

test("rectangular lights reuse the light block and upload the fitted table once when available", () => {
  const host: { __gosx_scene3d_hair_sss_wgpu_api?: object } = {};
  const ctx = createTurboContext({ window: host });
  const gl = createMockWebGL2({ blockIndices: { SceneLightsUBO: 2 } });
  const program = { id: 81 };
  const rect = { kind: "rect-area", width: 3, height: 0.25 };
  const spot = { kind: "spot", angle: 0.75, penumbra: 0.125 };
  const sync = (lights = [rect, spot]) => ctx.sceneWebGLSyncLightsUBO(gl, program, lights, {});
  const tables = () => gl.ops.filter((op) => op[0] === "bufferSubData" && op[3] === 656);
  assert.ok(sync());
  const { uboPool: pool } = ctx.sceneWebGLGetTurboState(gl);
  const buffer = pool.uboLights.buffer;
  const data = gl.storage.get(buffer)!;
  assert.equal(data.byteLength, 656 + 31 * 31 * 16);
  const floats = new Float32Array(data.buffer);
  assert.deepEqual([floats[7], floats[101], floats[102]], [5, 3, 0.25]);
  assert.deepEqual([floats[11], floats[105], floats[106]], [3, 0.75, 0.125]);
  const flags = new Uint32Array(data.buffer);
  assert.equal(flags[2], 0);
  assert.equal(tables().length, 0);
  let calls = 0;
  host.__gosx_scene3d_hair_sss_wgpu_api = {
    generateLTCLUTData(size: number) {
      calls++;
      assert.equal(size, 31);
      const ltc1Half = new Uint16Array(size * size * 4);
      const ltc2Half = new Uint16Array(ltc1Half.length);
      ltc1Half.set([1, 2, 3, 4]);
      ltc2Half.set([5, 6, 7, 8]);
      ltc1Half[ltc1Half.length - 1] = 23;
      return { ltc1Half, ltc2Half };
    },
  };
  assert.ok(sync([spot]));
  assert.equal(calls, 0);
  assert.ok(sync());
  assert.equal(flags[2], 1);
  const table = new Uint16Array(data.buffer, 656);
  assert.deepEqual(Array.from(table.slice(0, 8)), [1, 2, 3, 4, 5, 6, 0, 0]);
  assert.equal(table[table.length - 5], 23);
  rect.width = 5;
  assert.ok(sync());
  assert.ok(sync());
  assert.equal(floats[101], 5);
  assert.equal(calls, 1);
  assert.equal(tables().length, 1);
  assert.equal(tables()[0][4], 31 * 31 * 16);
  assert.equal(pool.uboLights.buffer, buffer);
  ctx.sceneWebGLDisposeUBOPool(gl, pool);
  assert.ok(!gl.buffers.has(buffer));
});

test("instanced mesh VAOs reuse bound streams without synchronous attribute queries", () => {
  const source = readSceneRendererBackendSrc("webgl", { availableSources: architecture.sourceSets.webgl.sources });
  const gl: ReturnType<typeof createMockWebGL2> & Partial<Record<"getVertexAttrib" | "getVertexAttribOffset", () => void>> = createMockWebGL2();
  gl.getVertexAttrib = gl.getVertexAttribOffset = () => assert.fail("attribute readback during submit");
  const pos = gl.createBuffer(), matrix = gl.createBuffer(), color = gl.createBuffer();
  const ctx = createTurboContext({ gl, staticMeshArrayVBOs: new WeakMap(), ensureStaticArrayVBO: () => pos });
  for (const name of ["sceneInstancedAttributeCapacity", "bindInstancedVertexAttribute", "bindInstanceMatrixAttributes",
    "bindInstanceColors", "sceneWebGLDrawInstancedMeshGeometry"]) {
    const start = source.indexOf("function " + name + "(");
    assert.ok(start >= 0, name);
    const end = source.indexOf("\n" + (name.startsWith("bind") || name === "sceneInstancedAttributeCapacity" ? "    " : "  ") + "}", start);
    assert.ok(end > start, name);
    vm.runInContext(transpileTS(source.slice(start, source.indexOf("}", end) + 1)), ctx);
  }
  const bindings: VertexBinding[] = [];
  assert.equal(ctx.bindInstancedVertexAttribute(0, new Float32Array(9), 3, [0, 0, 0], bindings), 3);
  assert.equal(ctx.bindInstancedVertexAttribute(-1, null, 3, [0, 1, 0], bindings), 0);
  ctx.bindInstanceMatrixAttributes(2, bindings, matrix, 128);
  ctx.bindInstanceColors({ attributes: { instanceColor: 6 } }, color, bindings);
  assert.deepEqual(bindings.map((b) => [b.location, b.buffer, b.stride || 0, b.offset || 0, b.divisor || 0]), [
    [0, pos, 0, 0, 0], [2, matrix, 64, 0, 1], [3, matrix, 64, 16, 1],
    [4, matrix, 64, 32, 1], [5, matrix, 64, 48, 1], [6, color, 0, 0, 1],
  ]);
  const state = ctx.sceneWebGLGetTurboState(gl);
  state.instancedDrawInfo = { bindings, program: {} };
  const draw = () => ctx.sceneWebGLDrawInstancedMeshGeometry(gl, new WeakMap(), new Set(), {}, 3, 2);
  draw();
  draw();
  assert.equal(state.vaoCache.stats.misses, 1);
  assert.equal(state.vaoCache.stats.hits, 1);
  state.instancedDrawInfo.bindings = bindings.slice(0, -1);
  draw();
  assert.equal(state.vaoCache.stats.misses, 2, "disabling per-instance color changes the layout");
  assert.equal(gl.ops.filter((op) => op[0] === "drawArraysInstanced").length, 3);
});
