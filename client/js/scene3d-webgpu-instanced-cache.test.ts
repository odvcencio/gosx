"use strict";

// Instanced meshes reach the WebGPU renderer as a fresh shallow copy every
// frame (appendSceneInstancedMeshesToBundle). Their GPU caches must survive
// that copy: no buffer or bind group per frame, and a static scene must
// replay its render bundle. These tests build a NEW bundle per frame the way
// mount.ts does; reusing one bundle object would hide the defect.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBoardWebGPUHarness, flushAsyncWork, mainRenderPasses } = require("./runtime-test-harness.ts");

type BoardWebGPUHarness = import("./runtime-test-harness.ts").BoardWebGPUHarness;
type SceneFrameAPI = import("./runtime-test-harness.ts").SceneFrameAPI;
type SceneState = import("./runtime-test-harness.ts").SceneState;

function instancedSceneState(api: SceneFrameAPI, id: string, count: number, perInstanceColor = false) {
  const transforms = [];
  for (let i = 0; i < count; i += 1) {
    transforms.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 20) - 10, 0, -Math.floor(i / 20), 1);
  }
  return api.createSceneState({
    scene: {
      instancedMeshes: [{ id, count, kind: "box", width: 0.2, height: 0.2, depth: 0.2, transforms, color: "#44aa44",
        ...(perInstanceColor ? { colors: new Array(count * 4).fill(1) } : {}) }],
    },
  }, { tier: "full" });
}

function frameBundle(api: SceneFrameAPI, instancedMeshes: object[]) {
  return api.createSceneRenderBundle(
    64, 64, "#000000",
    { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 },
    [], [], [], [], [], {}, 0, [], instancedMeshes, [], [], [], 0, false,
  );
}

async function renderFrames(harness: BoardWebGPUHarness, api: SceneFrameAPI, state: SceneState | null, frames: number, startFrame: number) {
  const samples = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const meshes = state ? api.sceneStateInstancedMeshesWithMaterials(state) : [];
    const result = harness.renderer.render(frameBundle(api, meshes), { width: 64, height: 64 }, { nowMS: (startFrame + frame) * 16, active: true });
    await flushAsyncWork();
    samples.push({
      buffers: harness.fake.state.buffers.length,
      bindGroups: harness.fake.state.bindGroups.length,
      bundle: harness.mount.getAttribute("data-gosx-scene3d-webgpu-bundle-state"),
    });
  }
  return samples;
}

for (const count of [300, 8]) {
  test(`instanced cache: per-frame bundle copies reuse GPU state (count ${count})`, async () => {
    const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: true } });
    const api = harness.env.context.__gosx_scene3d_api;
    harness.canvas.width = 64;
    harness.canvas.height = 64;
    const samples = await renderFrames(harness, api, instancedSceneState(api, "grass", count), 6, 0);
    const detail = JSON.stringify(samples);
    assert.equal(samples[5].buffers, samples[2].buffers, "a GPU buffer was created per frame: " + detail);
    assert.equal(samples[5].bindGroups, samples[2].bindGroups, "a bind group was created per frame: " + detail);
    assert.equal(samples[5].bundle, "replayed", "a static instanced scene must replay its render bundle: " + detail);
  });
}

test("instanced cache: equivalent meshes share a binding until their materials diverge", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true });
  const api = harness.env.context.__gosx_scene3d_api;
  const [first] = api.sceneStateInstancedMeshesWithMaterials(instancedSceneState(api, "left", 8));
  const second = { ...first, id: "right" };
  const next = async (ms: number) => {
    const bundle = frameBundle(api, [first, second]);
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: ms, active: true });
    await flushAsyncWork();
    const pass = mainRenderPasses(harness.fake).at(-1)!;
    assert.equal(pass.draws.length, 2);
    const groups: { slot: number; group: object }[] = pass.bindGroups;
    return groups.filter(g => g.slot === 1).map(g => g.group);
  };
  await next(0);
  const shared = await next(16);
  assert.equal(shared.length, 1);
  second.color = "#e66440";
  const changed = await next(32);
  assert.equal(changed.length, 2);
  assert.equal(changed[0], shared[0]);
  assert.notEqual(changed[0], changed[1]);
  second.color = first.color;
  second.wind = { strength: 0.25 };
  const wind = await next(48);
  assert.equal(wind.length, 2);
  assert.notEqual(wind[0], wind[1]);
});

test("instanced cache: owners of meshes gone for 120 frames are released", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: true } });
  const api = harness.env.context.__gosx_scene3d_api;
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  // Request per-instance colors so the full pipeline owns all three buffers.
  await renderFrames(harness, api, instancedSceneState(api, "rocks", 8, true), 3, 0);
  const destroyedBefore = harness.fake.state.buffers.filter((buffer) => buffer.destroyed).length;
  await renderFrames(harness, api, null, 122, 3);
  const destroyedAfter = harness.fake.state.buffers.filter((buffer) => buffer.destroyed).length;
  // The transform and colour buffers age out with the mesh. Its shared
  // material uniform also retires when the last mesh stops using it.
  assert.ok(destroyedAfter - destroyedBefore >= 3, `expected the three owner buffers to be destroyed, got ${destroyedAfter - destroyedBefore}`);
});

test("solid instances retire their transform and material without allocating per-instance colors", async () => {
  const harness = await createBoardWebGPUHarness({ fresh: true, fakeDeviceOptions: { renderBundles: true } });
  const api = harness.env.context.__gosx_scene3d_api;
  harness.canvas.width = harness.canvas.height = 64;
  const count = 8;
  await renderFrames(harness, api, instancedSceneState(api, "solid", count), 3, 0);
  const owned = harness.fake.state.buffers.filter((buffer: { destroyed?: boolean }) => !buffer.destroyed);
  const hasColorBuffer = owned.some((buffer: { size: number; usage: number }) =>
    (buffer.usage & 0x20) !== 0 && buffer.size === count * 4 * Float32Array.BYTES_PER_ELEMENT);
  assert.equal(hasColorBuffer, false);
  await renderFrames(harness, api, null, 122, 3);
  const retired = owned.filter((buffer: { destroyed?: boolean }) => buffer.destroyed);
  assert.equal(retired.length, 2);
  assert.ok(retired.some((buffer: { size: number }) => buffer.size === count * 16 * Float32Array.BYTES_PER_ELEMENT));
  assert.ok(retired.some((buffer: { usage: number }) => buffer.usage & 0x40));
});
