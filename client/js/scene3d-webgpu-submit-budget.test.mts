// @ts-nocheck -- the shared Node test fakes carry no types; the renderer contracts below are what this file checks.
"use strict";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { createBoardWebGPUHarness, flushAsyncWork, makeFakeGPUDeviceForCompute, createCullSystemHarness, freshFeatureBundleSource } = require("./runtime-test-harness.ts");

test("cached render commands use the native pass receiver and rebind after bundles", () => {
  const source = freshFeatureBundleSource("scene3d-webgpu");
  const end = source.lastIndexOf("})();");
  assert.ok(end >= 0);
  const window = { __gosx_scene3d_api: {} };
  vm.runInNewContext(source.slice(0, end) + "window.cachePass = wgpuCachePassBindings;" + source.slice(end), { window });

  const calls = [];
  const offsetSnapshots = [];
  const prototype = {};
  const pass = Object.create(prototype);
  const setters = ["setPipeline", "setBindGroup", "setVertexBuffer", "setIndexBuffer"];
  const draws = ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"];
  const other = ["setViewport", "setScissorRect", "pushDebugGroup", "insertDebugMarker", "popDebugGroup", "executeBundles", "end"];
  for (const name of [...setters, ...draws, ...other]) {
    Object.defineProperty(prototype, name, { writable: true, value(...args) {
      if (this !== pass) throw new TypeError("Illegal invocation of " + name);
      calls.push([name, ...args]);
      if (name === "setBindGroup") offsetSnapshots.push(Array.from(args[2] || []));
    } });
  }
  Object.defineProperty(prototype, "label", { get() { assert.equal(this, pass); return "main"; } });
  const wrapped = window.cachePass(pass);
  const buffer = {}, pipeline = {}, group = {};
  const bind = () => {
    wrapped.setPipeline(pipeline);
    wrapped.setBindGroup(0, group, [0]);
    wrapped.setVertexBuffer(0, buffer);
    wrapped.setIndexBuffer(buffer, "uint32");
  };
  wrapped.setPipeline(pipeline);
  wrapped.setPipeline(pipeline);
  wrapped.setBindGroup(0, group, [0]);
  wrapped.setBindGroup(0, group, [0]);
  const offsets = new Uint32Array([10, 20, 30]);
  wrapped.setBindGroup(2, group, offsets, 0, 1);
  wrapped.setBindGroup(2, group, offsets, 0, 1);
  wrapped.setBindGroup(2, group, offsets, 1, 1);
  offsets[1] = 42;
  wrapped.setBindGroup(2, group, offsets, 1, 1);
  wrapped.setVertexBuffer(0, buffer, 4, 64);
  wrapped.setVertexBuffer(0, buffer, 4, 64);
  wrapped.setVertexBuffer(0, buffer, 8, 64);
  wrapped.setVertexBuffer(1, buffer, 8, 64);
  wrapped.setVertexBuffer(1, buffer, 8, 128);
  wrapped.setIndexBuffer(buffer, "uint16", 2, 32);
  wrapped.setIndexBuffer(buffer, "uint16", 2, 32);
  wrapped.setIndexBuffer(buffer, "uint32", 2, 32);
  wrapped.setIndexBuffer(buffer, "uint32", 2, 64);
  assert.deepEqual(calls.map(call => call[0]), [
    "setPipeline", "setBindGroup", "setBindGroup", "setBindGroup", "setBindGroup", "setVertexBuffer", "setVertexBuffer", "setVertexBuffer", "setVertexBuffer", "setIndexBuffer", "setIndexBuffer", "setIndexBuffer",
  ]);
  assert.deepEqual(offsetSnapshots, [[0], [10, 20, 30], [10, 20, 30], [10, 42, 30]]);
  assert.equal(calls[2][1], 2);
  assert.equal(calls[2][3], offsets);
  assert.equal(calls[2][4], 0);
  assert.equal(calls[3][4], 1, "a distinct 5-argument dynamic-offset start index is forwarded");
  assert.equal(calls[4][3], offsets);
  assert.equal(calls[4][5], 1, "a mutated typed offset array is forwarded");
  assert.deepEqual(calls.slice(5, 9), [
    ["setVertexBuffer", 0, buffer, 4, 64], ["setVertexBuffer", 0, buffer, 8, 64], ["setVertexBuffer", 1, buffer, 8, 64], ["setVertexBuffer", 1, buffer, 8, 128],
  ]);
  assert.deepEqual(calls.slice(9), [
    ["setIndexBuffer", buffer, "uint16", 2, 32], ["setIndexBuffer", buffer, "uint32", 2, 32], ["setIndexBuffer", buffer, "uint32", 2, 64],
  ]);
  calls.length = 0;
  wrapped.executeBundles([]);
  calls.length = 0;
  bind();
  bind();
  wrapped.draw(3, 4);
  wrapped.drawIndexed(6, 4);
  wrapped.drawIndirect(buffer, 16);
  wrapped.drawIndexedIndirect(buffer, 32);
  assert.equal(wrapped.label, "main");
  assert.equal(wrapped.draw, wrapped.draw);
  assert.equal(wrapped.beginOcclusionQuery, undefined);
  wrapped.setViewport(0, 0, 64, 64, 0, 1);
  wrapped.setScissorRect(0, 0, 64, 64);
  wrapped.pushDebugGroup("instances");
  wrapped.insertDebugMarker("drawn");
  wrapped.popDebugGroup();
  wrapped.executeBundles([]);
  bind();
  const mutableOffsets = [5, 6];
  const beforeMutableBinds = calls.length;
  const beforeMutableSnapshots = offsetSnapshots.length;
  wrapped.setBindGroup(0, group, mutableOffsets);
  mutableOffsets[0] = 9;
  wrapped.setBindGroup(0, group, mutableOffsets);
  wrapped.setBindGroup(0, group, mutableOffsets);
  assert.equal(calls.length - beforeMutableBinds, 2, "changed plain-array offsets rebind; the next identical value elides");
  assert.deepEqual(offsetSnapshots.slice(beforeMutableSnapshots), [[5, 6], [9, 6]]);
  wrapped.end();
  assert.deepEqual(calls.map(call => call[0]), [...setters, ...draws, ...other.slice(0, -1), ...setters, "setBindGroup", "setBindGroup", "end"]);
  assert.deepEqual(calls.slice(4, 8), [
    ["draw", 3, 4], ["drawIndexed", 6, 4], ["drawIndirect", buffer, 16], ["drawIndexedIndirect", buffer, 32],
  ]);
});

test("dense 60k rigid instance submission stays within the byte and repack budgets", async t => {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: false } });
  t.after(() => harness.renderer.dispose());
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  const api = harness.env.context.__gosx_scene3d_api;
  const count = 60000;
  const transforms = new Array(count * 16).fill(0);
  for (let i = 0; i < count; i++) {
    const base = i * 16;
    transforms[base] = transforms[base + 5] = transforms[base + 10] = transforms[base + 15] = 1;
    transforms[base + 14] = -3;
  }
  const state = api.createSceneState({ scene: { instancedMeshes: [{ id: "budget", count, kind: "box", width: 0.05, height: 0.05, depth: 0.05, transforms, color: "#90b0d0" }] } }, { tier: "full" });
  const render = async () => {
    const rows = api.sceneStateInstancedMeshesWithMaterials(state);
    const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 0, fov: 60, near: 0.05, far: 128 }, [], [], [], [], [], {}, 0, [], rows, [], [], [], 0, false);
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: harness.fake.state.submitCount * 16, active: true });
    await flushAsyncWork();
  };
  await render();
  await render();
  const mesh = api.sceneStateInstancedMeshesWithMaterials(state)[0];
  const arena = harness.fake.state.buffers.find(buffer => (buffer.usage & 0x80) && buffer.size >= count * 64 && buffer.size < count * 80);
  assert.ok(arena, "one compact 64-byte matrix buffer backs dense rigid draws; mesh=" + JSON.stringify({ count: mesh.count, instanceCount: mesh.instanceCount, transforms: mesh.transforms?.length }) + " frame=" + JSON.stringify({ draws: harness.fake.state.renderPasses.map(pass => pass.draws.length), computes: harness.fake.state.computePasses?.length, cull: harness.mount.getAttribute("data-gosx-scene3d-webgpu-cull-builtin-systems") }) + " buffers=" + JSON.stringify(harness.fake.state.buffers.map(buffer => [buffer.size, buffer.usage])));
  const owner = mesh.id;
  const writes = harness.fake.state.writeBufferCalls.filter(call => call.buffer === arena);
  const bytes = writes.reduce((total, call) => total + call.data.byteLength, 0);
  assert.ok(bytes <= 3840000, `submitted ${bytes} transform bytes, budget is 3840000`);
  assert.equal(writes.length, 1, "static transforms are uploaded once per batch");
  assert.equal(transforms.length, count * 16, "no repack or scan changed the owned transform stream");
  assert.equal(harness.fake.state.readbacks?.length || 0, 0, "submission has no synchronous GPU readback");
  assert.equal(owner, "budget");
});

test("structural material and render binding budgets retain preparation and skip redundant bindings", async t => {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: false } });
  t.after(() => harness.renderer.dispose());
  harness.canvas.width = 640;
  harness.canvas.height = 480;
  const api = harness.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: { materials: [{ id: "shared", color: "#90b0d0", roughness: 0.4, metalness: 0.1 }], objects: Array.from({ length: 24 }, (_, i) => ({
    id: "box-" + i, kind: "box", width: 0.4, height: 0.4, depth: 0.4, x: (i % 6) * 0.6 - 1.5, y: Math.floor(i / 6) * 0.6 - 1, z: -2, material: "shared", wireframe: false,
  })) } }, { tier: "full" });
  const render = async () => {
    const bundle = api.createSceneRenderBundle(640, 480, "#000000", { x: 0, y: 0, z: 14, fov: 60, near: 0.05, far: 128 },
      api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
    harness.renderer.render(bundle, { width: 640, height: 480 }, { nowMS: harness.fake.state.submitCount * 16, active: true });
    await flushAsyncWork();
  };
  await render();
  const bgAfterWarm = harness.fake.state.bindGroups.length;
  const bufAfterWarm = harness.fake.state.buffers.length;
  await render();
  assert.equal(harness.fake.state.bindGroups.length, bgAfterWarm, "steady frames reuse cached material bind groups");
  assert.equal(harness.fake.state.buffers.length, bufAfterWarm, "steady frames allocate zero extra GPU buffers");
  const pass = harness.fake.state.renderPasses.at(-1);
  assert.ok(pass.draws.length >= 1);
  assert.ok((pass.bindGroups?.length || 0) < pass.draws.length * 3, "pass-local bind groups, including offsets, skip repeats");
  assert.ok((pass.vertexBuffers?.length || 0) < pass.draws.length * 5, "pass-local vertex bindings skip repeats");
  assert.ok((pass.pipelines?.length || 0) <= 1, "a stable batch binds its pipeline once");
  assert.equal(harness.fake.state.readbacks?.length || 0, 0);
});

test("matrix stream culler validates revision ranges and uploads partial matrix writes", async () => {
  const fake = makeFakeGPUDeviceForCompute({});
  const harness = await createCullSystemHarness(fake.device);
  const api = harness.api;
  assert.equal(typeof api.sceneUploadInstancedStream, "function");
  const buffer = fake.device.createBuffer({ size: 4 * 16 * 4, usage: 0x20 | 0x8 });
  const source = new Float32Array(4 * 16);
  for (let i = 0; i < source.length; i++) source[i] = i;
  const state = { source: null, capacity: 0, count: 0, revision: null };
  assert.equal(api.sceneUploadInstancedStream(fake.device, buffer, source, source, 4, { baseRevision: 0, revision: 1, ranges: [0, 4], full: true }, state, 16), true);
  fake.state.writeBufferCalls.length = 0;
  source[16 + 12] += 1;
  assert.equal(api.sceneUploadInstancedStream(fake.device, buffer, source, source, 4, { baseRevision: 1, revision: 2, ranges: [1, 2], full: false }, state, 16), true);
  assert.equal(fake.state.writeBufferCalls.length, 1);
  assert.equal(fake.state.writeBufferCalls[0].offset, 64);
  assert.equal(fake.state.writeBufferCalls[0].data.byteLength, 64);
  fake.state.writeBufferCalls.length = 0;
  assert.equal(api.sceneUploadInstancedStream(fake.device, buffer, source, source, 4, { baseRevision: 0, revision: 3, ranges: [2, 2], full: false }, state, 16), true);
  assert.equal(fake.state.writeBufferCalls[0].offset, 0, "stale or malformed range falls back to a full upload");
  assert.equal(fake.state.writeBufferCalls[0].data.byteLength, source.byteLength);
});

test("dense frustum decision and structural bind-skip hooks remain conservative", () => {
  const backend = readSceneRendererBackendSrc("webgpu");
  assert.match(backend, /allInsideFrustum/);
  assert.match(backend, /denseDirect/);
  assert.match(backend, /wgpuCachePassBindings/);
  assert.match(backend, /inputAlreadyUploaded/);
  assert.match(backend, /matrixBuffer: !wgsl \? transformBuffer : null/);
  assert.match(backend, /webGPUInstancedCullRadius/);
});

test("prepared material cache owns uniform snapshot and keys extra PBR fields", () => {
  const backend = readSceneRendererBackendSrc("webgpu");
  assert.match(backend, /_gosxWGPUPreparedUniform/);
  for (const field of ["clearcoatRoughness", "clearcoatNormalScale", "sheenRoughness", "sheenColor", "iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "anisotropyRotation", "dispersion"]) {
    assert.ok(backend.includes('"' + field + '"'), "wgpuMaterialPrepSignature must include " + field);
  }
});
