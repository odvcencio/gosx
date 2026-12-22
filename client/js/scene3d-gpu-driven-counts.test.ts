"use strict";

// Work counted per frame for 10,000 ordinary meshes, with gpuDriven off and on,
// still and all moving. The counts are exact where the renderer's work does not
// depend on unrelated features, so a regression fails.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");

const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");

const MESHES = 10_000;

async function measure(gpuDriven: any) {
  const uploads: { total: number; byLabel: Record<string, number> } = { total: 0, byLabel: {} };
  const harness = await createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device: any) {
      const createBuffer = device.createBuffer;
      device.createBuffer = function(desc: any) {
        const buffer = createBuffer.call(this, desc);
        buffer.label = desc && desc.label;
        return buffer;
      };
      // WebGPU counts a typed array's offset and size in elements.
      device.queue.writeBuffer = function(buffer: any, _offset: any, data: any, dataOffset = 0, size: any) {
        const unit = data.BYTES_PER_ELEMENT || 1;
        const bytes = (size ?? (data.byteLength / unit - dataOffset)) * unit;
        uploads.total += bytes;
        uploads.byLabel[buffer.label] = (uploads.byLabel[buffer.label] || 0) + bytes;
      };
    },
    fakeDeviceOptions: { timestampQuery: true },
  });
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  const api = harness.env.context.__gosx_scene3d_api;
  // Eight geometry and material pairs, assigned round-robin. The camera sees
  // all of them, so the bundle builder does not set any batch aside.
  const objects = Array.from({ length: MESHES }, (_, i) => ({
    id: "m" + i, kind: "box", size: 0.1 + 0.02 * (i % 4), wireframe: false,
    color: i % 8 < 4 ? "#ff8800" : "#0088ff",
    x: (i % 100) * 0.3 - 15, y: 0, z: -Math.floor(i / 100) * 0.3,
    castShadow: true, receiveShadow: true,
  }));
  const state = api.createSceneState({ scene: {
    objects,
    lights: [{ id: "sun", kind: "directional", castShadow: true, x: -1, y: -2, z: -1, intensity: 1 }],
  } }, { tier: "full" });
  const records = api.sceneStateObjects(state);
  let now = 0;
  let built: any = null;
  const frame = async () => {
    built = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 8, z: 60, fov: 60, near: 0.05, far: 200 },
      api.sceneStateObjects(state), [], [], [], api.sceneStateLights(state), state.environment, 0, [], [], [], [], [], 0, false,
      { retainedGeometry: true }, state);
    if (gpuDriven) built.gpuDriven = { occlusion: false, shadowCulling: true };
    harness.fake.state.renderPasses.length = 0;
    harness.fake.state.computePasses.length = 0;
    uploads.total = 0;
    uploads.byLabel = {};
    harness.renderer.render(built, { width: 64, height: 64 }, { nowMS: (now += 16), active: true });
    await flushAsyncWork();
  };
  const counts = () => {
    const passes = harness.fake.state.renderPasses;
    const sum = (list: any, key: any) => list.reduce((total: any, pass: any) => total + (pass[key]?.length || 0), 0);
    return {
      draws: ["draws", "drawIndexeds", "drawIndirects", "drawIndexedIndirects"].reduce((total, key) => total + sum(passes, key), 0),
      binds: sum(passes, "bindGroups") + sum(harness.fake.state.computePasses, "bindGroups"),
      bytes: uploads.total,
      transforms: uploads.byLabel["gosx.gpu-driven.instances"] || 0,
    };
  };
  for (let i = 0; i < 4; i += 1) await frame();
  await frame();
  const still = counts();
  let step = 0;
  const moveAll = async () => {
    step += 1;
    for (const record of records) record.y = step * 0.01;
    await frame();
  };
  await moveAll();
  await moveAll();
  const moving = counts();
  return { still, moving, batches: built.instancedMeshes.length, loose: built.meshObjects.length, mount: harness.mount, labels: uploads.byLabel };
}

test("gpu-driven counts: 10,000 ordinary meshes, off and on, still and moving", async () => {
  const off = await measure(false);
  const on = await measure(true);
  assert.equal(on.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-instances"), String(MESHES));
  assert.equal(off.batches, 8, "the meshes merge into one batch per geometry and material");
  assert.equal(off.loose, 0);

  // Draws and bind group changes are exact. Uploads are the moved data exactly,
  // plus a small fixed amount of per-frame uniforms and draw arguments.
  const check = (label: any, got: any, draws: any, binds: any, payload: any, fixed: any) => {
    assert.equal(got.draws, draws, label + " draw calls");
    assert.equal(got.binds, binds, label + " bind group changes");
    assert.ok(got.bytes >= payload && got.bytes <= payload + fixed, label + " uploaded " + got.bytes + " bytes, want " + payload + " plus at most " + fixed);
  };
  // The renderer's own bind group changes belong to other features, so they are
  // capped, and the changes that gpuDriven and movement add are exact.
  const base = off.still.binds;
  assert.ok(base <= 8, "off, still bind group changes: " + base);
  // 8 camera draws and 8 shadow draws either way.
  check("off, still", off.still, 16, base, 0, 512);
  // One 64-byte matrix per moved mesh. Batched objects are culled by view, so
  // they run no GPU cull pass and movement adds no bind group changes.
  check("off, moving", off.moving, 16, base, MESHES * 64, 1024);
  check("on, still", on.still, 16, base + 4, 0, 2048);
  // One 96-byte instance record per moved mesh, and no further binds.
  check("on, moving", on.moving, 16, base + 4, MESHES * 96, 2048);
  assert.equal(on.still.transforms, 0);
  assert.equal(on.moving.transforms, MESHES * 96);
});
