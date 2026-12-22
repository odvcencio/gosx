"use strict";

// The GPU-driven host fed with merged batches of ordinary meshes (entries with
// their own vertices, shadow flags, stream revisions and sourceObjectIndices),
// and a transform ring as their transform source.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");

const vm = require("node:vm");

// The renderer checks arrays with instanceof, so they come from its own realm.
let realm: any;
const floats = (values: any) => new realm.Float32Array(values);

// One triangle, standing in for the shared geometry of a batch.
const triangle = () => ({
  positions: floats([-1, -1, 0, 1, -1, 0, 0, 1, 0]),
  normals: floats([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uvs: floats(6),
  tangents: floats([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
  count: 3,
});

function transformsFor(count: any, z = 0) {
  const out = floats(count * 16);
  for (let i = 0; i < count; i += 1) out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i, 0, z, 1], i * 16);
  return out;
}

function batch(id: any, count: any, extra = {}) {
  const transforms = transformsFor(count);
  return {
    id, vertices: triangle(), count, materialIndex: 0, castShadow: true, receiveShadow: true, pickable: true,
    transforms, _instanceStreamBuffer: transforms, _instanceStreamRevision: 1,
    _gosxTransformChange: { revision: 1, baseRevision: 0, full: true, ranges: [] },
    sourceObjectIndices: realm.Uint32Array.from({ length: count }, (_: any, i: any) => i),
    ...extra,
  };
}

async function hostHarness(production = false) {
  const harness = await createBoardWebGPUHarness({
    fresh: !production,
    configureDevice(device: any) {
      checkGPUBindings(device);
      const createBuffer = device.createBuffer;
      device.createBuffer = function(desc: any) {
        const buffer = createBuffer.call(this, desc);
        buffer.label = desc && desc.label;
        return buffer;
      };
    },
    fakeDeviceOptions: { timestampQuery: true },
  });
  realm = vm.runInContext("({ Float32Array, Uint32Array })", harness.env.context);
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  const api = harness.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: {
    materials: [{ color: "#ff8800" }],
    lights: [{ id: "sun", kind: "directional", castShadow: true, x: -1, y: -2, z: -1, intensity: 1 }],
  } }, { tier: "full" });
  const bundle = (batches: any) => {
    const out = api.createSceneRenderBundle(64, 64, "#000000",
      { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], api.sceneStateLights(state), {}, 0, [], [], [], [], [], 0, false);
    // Like the mount, every frame hands the renderer fresh records.
    out.instancedMeshes = batches.map((entry: any) => Object.assign({}, entry));
    out.materials = [{ color: "#ff8800", kind: "standard" }];
    out.gpuDriven = { occlusion: false, shadowCulling: true };
    return out;
  };
  let now = 0;
  const frames = async (batches: any, count = 1) => {
    for (let i = 0; i < count; i += 1) {
      harness.fake.state.renderPasses.length = 0;
      harness.fake.state.computePasses.length = 0;
      harness.renderer.render(bundle(batches), { width: 64, height: 64 }, { nowMS: (now += 16), active: true });
      await flushAsyncWork();
    }
  };
  const writes = () => harness.fake.state.writeBufferCalls.filter((call: any) => call.buffer.label === "gosx.gpu-driven.instances");
  return { harness, api, bundle, frames, writes };
}

// The fake device records the whole source array and the destination offset.
function record(write: any, byteOffset: any) {
  const words = new Uint32Array(write.data, byteOffset, 24);
  const floats = new Float32Array(write.data, byteOffset, 24);
  return { x: floats[12], pickId: words[21], meshIndex: words[20] };
}

test("gpu-driven host: merged batches of ordinary meshes draw indirectly and cast shadows", async () => {
  const { harness, frames } = await hostHarness();
  const batches = [batch("batch-a", 5), batch("batch-b", 3)];
  await frames(batches, 4);
  console.log("DBG", harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-reason"), harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), harness.env.context.__gosx_scene3d_api.createSceneGPUDrivenHost ? "api" : "noapi", harness.fake.state.renderPasses.length, JSON.stringify(harness.env.consoleLogs?.warn || []).slice(0,800));
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-meshes"), "2");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-instances"), "8");
  const indirect = harness.fake.state.renderPasses.flatMap((pass: any) => pass.drawIndirects)
    .filter((draw: any) => draw.buffer.label === "gosx.gpu-driven.args");
  assert.deepEqual(indirect.filter((d: any) => d.pipeline.desc.label === "gosx-gpu-driven-shadow").map((d: any) => d.offset), [32, 96]);
  assert.deepEqual(indirect.filter((d: any) => d.pipeline.desc.label === "gosx-gpu-driven-pbr").map((d: any) => d.offset), [0, 64]);
});

test("gpu-driven host: each instance record carries the pick ID of the renderer's pick plan", async () => {
  const { api, bundle, frames, writes } = await hostHarness();
  const batches = [batch("batch-a", 5), batch("batch-b", 3)];
  await frames(batches, 3);
  const plan = api.sceneWebGPUPickIDPlan(bundle(batches));
  const last = writes().slice(-2);
  const ids = [record(last[0], 0).pickId, record(last[0], 96).pickId, record(last[1], 5 * 96).pickId];
  assert.deepEqual(ids, [plan.instancedBases[0], plan.instancedBases[0] + 1, plan.instancedBases[1]]);
  assert.ok(ids[0] > 0, "0 means background");
});

test("gpu-driven host: a batch that moves in the layout is uploaded again", async () => {
  const { frames, writes } = await hostHarness();
  const kept = batch("kept", 5);
  await frames([kept], 3);
  const before = writes().length;
  await frames([batch("added", 2), kept], 1);
  const uploads = writes().slice(before);
  assert.deepEqual(uploads.map((write: any) => write.offset).sort((a: any, b: any) => a - b), [0, 2 * 96]);
});

test("gpu-driven host: a transform ring feeds the instance records", async () => {
  const { harness, frames, writes } = await hostHarness();
  const ringAPI = await import("../runtime/scene3d/sab-transform-ring.mts");
  const ring = ringAPI.createSABTransformRing(6, { shared: false });
  const moved = batch("ring", 6, { transformRing: ring });
  await frames([moved], 3);
  const before = writes().length;

  const writer = ring.acquireWriteSlot();
  for (const index of [1, 4]) writer.writeMat4(index, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 40 + index, 0, 0, 1]);
  writer.publish();
  await frames([moved], 1);

  const uploads = writes().slice(before);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].offset, 96);
  assert.equal(record(uploads[0], 96).x, 41);
  assert.equal(record(uploads[0], 2 * 96).x, 2, "an instance the producer never wrote keeps its transform");
  assert.equal(record(uploads[0], 4 * 96).x, 44);
  assert.equal(moved.transforms[16 + 12], 41, "picking and bounds read the same transforms");

  await frames([moved], 1);
  assert.equal(writes().length, before + 1, "a ring with nothing new uploads nothing");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");
});

async function withController(setting: any, makeBatches: any, lights = [], production = false, occlusion = false) {
  const made = await hostHarness(production);
  const batches = makeBatches();
  const bridge = await import("../runtime/scene3d/gpu-driven-bridge.ts");
  made.harness.env.context.__gosx_scene3d_gpu_driven_api = {
    renderGPUDrivenFrame: bridge.renderGPUDrivenFrame,
    disposeGPUDriven: bridge.disposeGPUDriven,
  };
  const bundle = () => {
    const out = made.bundle(batches);
    out.gpuDriven = { occlusion, shadowCulling: true };
    out.environment = Object.assign({}, out.environment, { gpuDriven: Object.assign({ enabled: true }, setting) });
    out.lights = out.lights.concat(lights);
    return out;
  };
  const passes: any[] = [];
  const run = async (count: any) => {
    for (let i = 0; i < count; i += 1) {
      made.harness.fake.state.renderPasses.length = 0;
      made.harness.fake.state.computePasses.length = 0;
      made.harness.renderer.render(bundle(), { width: 64, height: 64 }, { nowMS: 1000 + i * 16, active: true });
      await flushAsyncWork();
    }
    passes.length = 0;
    passes.push(...made.harness.fake.state.computePasses);
  };
  const labels = () => passes.map((pass) => pass.descriptor?.label).filter((label) => label?.startsWith("gpu-driven"));
  const draws = () => made.harness.fake.state.renderPasses.flatMap((pass: any) => pass.drawIndirects)
    .filter((draw: any) => draw.pipeline.desc.label === "gosx-gpu-driven-pbr");
  return { ...made, run, labels, draws, passes };
}

test("gpu-driven controller: levels of detail are culled, then drawn by the host", async () => {
  const setting = { batches: [{ name: "near", sortByDepth: true, lods: [
    { meshId: "near", minScreenRadius: 8 }, { meshId: "far", minScreenRadius: 0 },
  ] }] };
  const { run, labels, draws, passes } = await withController(setting, () => [batch("near", 300), batch("far", 1)]);
  await run(4);
  const order = labels();
  assert.equal(order.filter((label) => label.startsWith("gpu-driven-radix")).length, 24);
  assert.equal(order[0], "gpu-driven-depth-keys");
  assert.equal(order.at(-1), "gpu-driven-cull-lod");
  assert.ok(passes.filter((pass) => pass.descriptor?.label === "gpu-driven-cull-lod").every((pass) => pass.dispatches[0].workgroupCountX === 5));
  // Two levels of "near" at five words each, then the untouched batch.
  assert.deepEqual(draws().map((draw: any) => draw.offset), [0, 20, 64]);
});

// Production chunks shorten the renderer's private property names, so anything
// the host or the controller reads across chunks has to keep its name.
test("gpu-driven controller: production chunks keep pick IDs and the controller's host", async () => {
  const setting = { batches: [{ name: "near", sortByDepth: true }] };
  const bridgeless = await hostHarness(true);
  assert.equal(bridgeless.harness.renderer.getFailureReason(), "");
  const { harness, run, labels } = await withController(setting, () => [batch("near", 4)], [], true);
  await run(4);
  assert.equal(harness.renderer.getFailureReason(), "");
  assert.equal(labels().at(-1), "gpu-driven-cull-lod", "the controller found the host");
});

// The forward pass has its own clustered light grid (Environment.ClusteredLighting),
// so the controller has no light stage.
test("gpu-driven controller: local lights add no work", async () => {
  const lights = [{ id: "lamp", kind: "point", x: 0, y: 0, z: 0, range: 3, intensity: 1 }];
  const { run, labels } = await withController({ batches: [] }, () => [batch("near", 4)], lights as any);
  await run(4);
  assert.deepEqual(labels(), []);
});

// The parameters of the last cull: the level distances and the first vertices.
function cullParams(harness: any) {
  const call = harness.fake.state.writeBufferCalls.filter((c: any) => c.buffer.label === "gosx.gpu-driven.lod-cull-params").at(-1);
  return { floats: new Float32Array(call.data), words: new Uint32Array(call.data) };
}

test("gpu-driven controller: a level's distance, base vertex and count reach the cull", async () => {
  const setting = { batches: [{ name: "near", lods: [
    { meshId: "near", minScreenRadius: 8, maxDistance: 25, baseVertex: 1, firstIndex: 1, indexCount: 1 }, { meshId: "far" },
  ] }] };
  const { run, harness } = await withController(setting, () => [batch("near", 4), batch("far", 1)]);
  await run(4);
  const { floats, words } = cullParams(harness);
  assert.deepEqual([...floats.slice(60, 64)], [25, 0, 0, 0]);
  assert.equal(words[52], 1, "index count");
  assert.equal(words[56], 2, "base vertex plus first index");
  assert.deepEqual([...floats.slice(64, 67)], [0, 2, 12], "the eye the distance is measured from");
});

for (const [name, config] of [
  ["a part of its own mesh", { lods: [{ meshId: "near", baseVertex: 1 }] }],
  ["subgroup culling", { subgroupCulling: true }],
] as const) {
  test("gpu-driven controller: " + name + " alone uses the controller", async () => {
    const { run, labels, harness } = await withController({ batches: [{ name: "near", ...config }] }, () => [batch("near", 4)]);
    harness.fake.device.features.add("subgroups");
    await run(4);
    assert.deepEqual(labels(), ["gpu-driven-cull-lod"]);
  });
}

test("gpu-driven controller: with occlusion, levels are culled again against the depth pyramid", async () => {
  const setting = { batches: [{ name: "near", lods: [{ meshId: "near", minScreenRadius: 8 }, { meshId: "far" }] }] };
  const { run, labels, draws } = await withController(setting, () => [batch("near", 300), batch("far", 1)], [], false, true);
  await run(4);
  const order = labels().filter((label: string) => label !== "gpu-driven-depth-keys");
  assert.deepEqual(order, ["gpu-driven-cull-lod", "gpu-driven-cull-lod"], "early and late");
  // Early lists at words 0 and 5, late lists after the four early levels; then the other batch.
  const offsets = draws().filter((draw: any) => draw.buffer.label.startsWith("gpu-driven-draw")).map((draw: any) => draw.offset);
  assert.deepEqual(offsets, [0, 20, 80, 100]);
});

test("gpu-driven controller: with nothing to add it records nothing", async () => {
  const unknown = { batches: [{ name: "near", lods: [{ meshId: "near" }, { meshId: "missing" }] }, { name: "absent", sortByDepth: true }] };
  const { run, labels, draws } = await withController(unknown, () => [batch("near", 4)]);
  await run(4);
  assert.deepEqual(labels(), []);
  assert.deepEqual(draws().map((draw: any) => draw.offset), [0], "the host still draws the batch itself");
});
