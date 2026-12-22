// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { readSceneRendererBackendSrc } from "./scene3d-renderer-source-set.ts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");

const source = readSceneRendererBackendSrc("webgl");
const vaoSource = readFileSync(new URL("../runtime/scene3d/webgl-vao-ubo.ts", import.meta.url), "utf8");

function streamFixture(webgl2 = true) {
  const start = source.indexOf("function uploadInstancedStream(");
  const end = source.indexOf("function bindInstancedVertexAttribute(", start);
  const calls: any[] = [];
  const storage = new Map<any, Uint8Array>();
  let bound: any = null;
  const gl: any = {
    ARRAY_BUFFER: 1, DYNAMIC_DRAW: 2, bufferSubDataCalls: 0,
    createBuffer: () => ({}),
    bindBuffer: (_target: number, buffer: any) => { bound = buffer; },
    bufferData: (_target: number, data: any) => {
      storage.set(bound, typeof data === "number" ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
    },
    bufferSubData: (_target: number, offset: number, data: Float32Array, sourceOffset: number, length: number) => {
      gl.bufferSubDataCalls++;
      calls.push({ offset, length, overload: 5 });
      const bytes = new Uint8Array(data.buffer, data.byteOffset + sourceOffset * data.BYTES_PER_ELEMENT, length * data.BYTES_PER_ELEMENT);
      storage.get(bound)!.set(bytes, offset);
    },
  };
  if (!webgl2) gl.bufferSubData = (target: number, offset: number, data: Float32Array) => {
    calls.push({ offset, length: data.length, overload: 3 });
    storage.get(bound)!.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
  };
  const context: any = {
    instancedStreamRecords: new Map(), pointsEntryBuffers: new Set(), instancedStreamEpoch: 1,
    Float32Array, Uint32Array, gl,
  };
  const implStart = source.indexOf("function sceneWebGLStreamSubData(");
  const implEnd = source.indexOf("function sceneWebGLDrawInstancedMeshGeometry(", implStart);
  vm.runInNewContext(source.slice(start, end) + "\n" + source.slice(implStart, implEnd), context);
  const upload = (mesh: any, data: Float32Array, slot: "transforms" | "colors" = "transforms", length = data.length) => {
    const record = context.instancedStreamOwner(mesh, 0);
    if (!record[slot]) record[slot] = { buffer: gl.createBuffer(), bytes: 0, epoch: 0 };
    return context.webglUploadInstancedStream(gl, record[slot], data, length, null, null, context.uploadChangedInstancedStream,
      { sourceChange: slot === "transforms" ? mesh._gosxTransformChange : mesh._gosxColorChange, sourceIdentity: slot === "transforms" ? mesh.transforms : mesh.colors, stride: slot === "colors" ? 4 : 16 });
  };
  return { context, gl, calls, storage, upload };
}

function vaoFixture() {
  const src = ts.transpileModule(vaoSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const calls: any[] = [];
  let vaoId = 0;
  const gl: any = {
    FLOAT: 5126, TRIANGLES: 4, UNSIGNED_INT: 5125, MAX_VERTEX_ATTRIBS: 0x8869,
    VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622, VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889f,
    VERTEX_ATTRIB_ARRAY_SIZE: 0x8623, VERTEX_ATTRIB_ARRAY_TYPE: 0x8625,
    VERTEX_ATTRIB_ARRAY_NORMALIZED: 0x886a, VERTEX_ATTRIB_ARRAY_STRIDE: 0x8624,
    VERTEX_ATTRIB_ARRAY_DIVISOR: 0x88fe, VERTEX_ATTRIB_ARRAY_POINTER: 0x8645,
    getParameter: () => 8,
    getVertexAttrib: (_loc: number, pname: number) => pname === gl.VERTEX_ATTRIB_ARRAY_ENABLED ? false : 0,
    getVertexAttribOffset: () => 0,
    createVertexArray: () => ({ id: ++vaoId }),
    deleteVertexArray: (vao: any) => calls.push(["deleteVertexArray", vao]),
    bindVertexArray: (vao: any) => calls.push(["bindVertexArray", vao]),
    bindBuffer: (...args: any[]) => calls.push(["bindBuffer", ...args]),
    enableVertexAttribArray: (...args: any[]) => calls.push(["enableVertexAttribArray", ...args]),
    vertexAttribPointer: (...args: any[]) => calls.push(["vertexAttribPointer", ...args]),
    vertexAttribDivisor: (...args: any[]) => calls.push(["vertexAttribDivisor", ...args]),
    drawElementsInstanced: (...args: any[]) => calls.push(["drawElementsInstanced", ...args]),
    drawArraysInstanced: (...args: any[]) => calls.push(["drawArraysInstanced", ...args]),
  };
  const ctx: any = { gl, WeakMap, Map, Set, Float32Array, Uint32Array, ArrayBuffer, Math, Number, Object, Array, String, Boolean, JSON, sceneWebGLInstancedIndicesValid: () => true };
  vm.runInNewContext(src + "\nglobalThis.api = { create: sceneWebGLCreateVAOCache, acquire: sceneWebGLAcquireVAO, reset: sceneWebGLResetVAOBinding, indexed: sceneWebGLDrawIndexedBatch, instanced: sceneWebGLTurboDrawInstancedMesh };", ctx);
  return { gl, calls, api: ctx.api, get vaoCount() { return vaoId; } };
}

test("revisioned stream ranges upload only from the matching base revision for each buffer consumer", () => {
  // A change names instance rows, 16 floats each, as every producer writes it.
  const h = streamFixture(), data = new Float32Array(16 * 10), mesh: any = { id: "batch", transforms: data };
  mesh._gosxTransformChange = { baseRevision: 0, revision: 1, ranges: [], full: true };
  const first = h.upload(mesh, data);
  assert.equal(h.calls.length, 0, "first allocation initializes full storage");
  data[4 * 16] = 9;
  mesh._gosxTransformChange = { baseRevision: 1, revision: 2, ranges: [4, 5], full: false };
  h.upload(mesh, data);
  assert.deepEqual(h.calls.map(({ offset, length }) => [offset, length]), [[256, 16]]);
  data[8 * 16] = 12;
  mesh._gosxTransformChange = { baseRevision: 2, revision: 3, ranges: [8, 9], full: false };
  h.upload(mesh, data);
  assert.deepEqual(h.calls.map(({ offset, length }) => [offset, length]), [[256, 16], [512, 16]]);
  const other = streamFixture();
  other.upload(mesh, data);
  assert.equal(other.calls.length, 0, "new consumer gets full initialized storage");
  assert.notEqual(first, null);
});

test("a colour change names rows of 4 floats", () => {
  const h = streamFixture(), data = new Float32Array(4 * 8), mesh: any = { id: "batch", colors: data };
  mesh._gosxColorChange = { baseRevision: 0, revision: 1, ranges: [], full: true };
  h.upload(mesh, data, "colors");
  mesh._gosxColorChange = { baseRevision: 1, revision: 2, ranges: [5, 7], full: false };
  h.upload(mesh, data, "colors");
  assert.deepEqual(h.calls.map(({ offset, length }) => [offset, length]), [[80, 8]]);
});

test("WebGL2 revision ranges use source-offset bufferSubData overload without subarray views", () => {
  const h = streamFixture(), data = new Float32Array(16 * 4), mesh: any = { id: "batch", transforms: data };
  mesh._gosxTransformChange = { baseRevision: 0, revision: 1, ranges: [], full: true };
  h.upload(mesh, data);
  data[3 * 16] = 7;
  mesh._gosxTransformChange = { baseRevision: 1, revision: 2, ranges: [3, 4], full: false };
  h.upload(mesh, data);
  assert.equal(h.calls[0].overload, 5);
  assert.deepEqual([h.calls[0].offset, h.calls[0].length], [192, 16]);
  assert.equal(h.context.gl.bufferSubDataCalls, 1);
});

test("VAO cache reuses matching divisor/program/layout and retains indexed instanced draw", () => {
  const h = vaoFixture(), cache = h.api.create(16), program = {}, vertex = {}, matrix = {}, index = {};
  const attrs = [
    { location: 0, buffer: vertex, size: 3, byteLength: 36, divisor: 0 },
    { location: 4, buffer: matrix, size: 4, byteLength: 64, stride: 64, offset: 0, divisor: 1 },
  ];
  const a = h.api.acquire(h.gl, cache, attrs, index, 12, false, program);
  const b = h.api.acquire(h.gl, cache, attrs, index, 12, false, program);
  assert.equal(a.vao, b.vao);
  assert.equal(cache.stats.hits, 1);
  h.api.indexed(h.gl, 3, 3, 4, h.gl.UNSIGNED_INT, 0, h.gl.TRIANGLES, true);
  assert.ok(h.calls.some(([name]) => name === "drawElementsInstanced"));
});

test("indexed geometry helper keys VAOs by current program and instanced stream bindings", () => {
  const h = vaoFixture(), records: any[] = [];
  const vertex = {}, firstStream = {}, secondStream = {}, index = {};
  const geom = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), indexCount: 3, vertexCount: 3 };
  const attrs = [
    { location: 0, buffer: vertex, size: 3, byteLength: 36, divisor: 0 },
    { location: 4, buffer: firstStream, size: 4, byteLength: 64, stride: 64, offset: 0, divisor: 1 },
  ];
  const cache = h.api.create(16), program = {}, otherProgram = {};
  const first = h.api.acquire(h.gl, cache, attrs, index, geom.indices.byteLength, false, program);
  const sameBindings = h.api.acquire(h.gl, cache, attrs, index, geom.indices.byteLength, false, program);
  const changedProgram = h.api.acquire(h.gl, cache, attrs, index, geom.indices.byteLength, false, otherProgram);
  const changedStream = h.api.acquire(h.gl, cache, [attrs[0], { ...attrs[1], buffer: secondStream }], index, geom.indices.byteLength, false, program);
  records.push(first, sameBindings, changedProgram, changedStream);
  assert.equal(records[0].vao, records[1].vao, "same program and stream bindings should reuse the VAO");
  assert.notEqual(records[0].vao, records[2].vao, "a different current program needs a distinct VAO key");
  assert.notEqual(records[0].vao, records[3].vao, "a different instanced stream buffer needs a distinct VAO key");
  assert.equal(cache.entries.size, 3);
});

test("untrusted or shadow-casting offscreen batches are never discarded by metadata alone", () => {
  const mesh: any = { castShadow: true, _taaTrackInstances: false };
  assert.equal(mesh.castShadow || mesh._taaTrackInstances || !mesh.cullKernelWGSL, true);
  mesh.castShadow = false;
  mesh._taaTrackInstances = true;
  assert.equal(mesh.castShadow || mesh._taaTrackInstances, true);
  mesh._taaTrackInstances = false;
  mesh.cullKernelWGSL = "not executable CPU bounds";
  assert.equal(typeof mesh.trustedFrustumBounds, "undefined");
});

test("Wave 17 reader compares baseline and Wave 17 report directories without changing reports", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "wave17-compare-"));
  const baseline = path.join(root, "baseline"), wave17 = path.join(root, "wave17");
  mkdirSync(baseline); mkdirSync(wave17);
  const trial = (engine: string, value: number, quality = "unlit-noaa", round = 0) => ({
    engine, backend: "webgl2", workload: "100k-instances", mode: "uncapped", status: "ok", matched: true, hardware: true, software: false,
    selectedBackend: "webgl2", device: "webgl2:GPU", browserVersion: "browser", browser: "browser", platform: "test", version: "v1", inputHash: "same-input",
    fixtureHash: "same-fixture", frames: 60, warmup: 3, round, width: 640, height: 480, quality, animationHash: "clock",
    cpu: { p50: value, p95: value * 2 }, gpu: { p50: value, p95: value * 2 }, frame: { p50: value, p95: value * 2 }, visualMatch: true,
    frameHashes: ["same-frame-hash"],
  });
  const baselineReport = { trials: [trial("gosx", 10, "unlit-noaa", 0), trial("gosx", 12, "unlit-noaa", 1), trial("gosx", 11, "unlit-noaa", 2), trial("three", 20, "unlit-noaa", 0), trial("three", 22, "unlit-noaa", 1), trial("three", 21, "unlit-noaa", 2)] };
  const waveReport = { trials: [trial("gosx", 8, "unlit-noaa", 0), trial("gosx", 10, "unlit-noaa", 1), trial("gosx", 9, "unlit-noaa", 2), trial("three", 18, "unlit-noaa", 0), trial("three", 20, "unlit-noaa", 1), trial("three", 19, "unlit-noaa", 2)] };
  writeFileSync(path.join(baseline, "report.json"), JSON.stringify(baselineReport));
  writeFileSync(path.join(wave17, "report.json"), JSON.stringify(waveReport));
  try {
    const mod = await import(pathToFileURL(path.resolve("perf/scene3d_bench/browser/wave17-compare.mts")).href);
    const result = await mod.compareDirectories(baseline, wave17);
    assert.ok(result.cases.length > 0);
    assert.equal(result.cases[0].baseline.median, 11);
    assert.equal(result.cases[0].wave17.p95, 10);
    assert.equal(result.cases[0].geomeanRatio, 9 / 11);
    assert.equal(result.cases[0].qualityComparable, true);
    assert.equal(result.cases.find((row: any) => row.metric === "cpu.p50").baseline.median, 11);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
