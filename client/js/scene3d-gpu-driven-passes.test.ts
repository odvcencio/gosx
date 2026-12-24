"use strict";

// What GPU-driven meshes look like to the passes around the main one: the
// occlusion pyramid after a resize, the normal and roughness pass, and a mirror.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const { harness, rejected, draws, H, readBuilt } = require("./gpu-driven-strict-harness.ts");
type GPUDrivenBundle = import("./gpu-driven-strict-harness.ts").GPUDrivenBundle;
type GPUDrivenMesh = import("./gpu-driven-strict-harness.ts").GPUDrivenMesh;
type StrictHarness = Awaited<ReturnType<typeof harness>>;

// run draws n frames and returns every problem a real queue would report.
async function run(m: StrictHarness, batches: GPUDrivenMesh[], n: number, patch?: (b: GPUDrivenBundle) => void) {
  const problems: string[] = [];
  for (let i = 0; i < n; i++) for (const s of rejected(await m.frame(batches, patch))) problems.push(...s.problems);
  return Array.from(new Set(problems));
}

test("enlarging the canvas with occlusion on keeps every frame valid", async () => {
  const m = await harness({ occlusion: true, size: 64 }), list = [m.batch("a", 5), m.batch("b", 3)];
  assert.deepEqual(await run(m, list, 14), []);
  assert.equal(m.attr("active"), "true", m.attr("reason"));
  m.h.canvas.width = m.h.canvas.height = 512;
  assert.deepEqual(await run(m, list, 30), []);
});

for (const [label, patch] of [
  ["gtao", (b: GPUDrivenBundle) => { b.postEffects = [{ kind: "gtao", enabled: true }]; }],
  ["ssr", (b: GPUDrivenBundle) => { b.postEffects = [{ kind: "ssr", enabled: true }]; }],
  ["area lights", (b: GPUDrivenBundle) => { b.environment = Object.assign({}, b.environment, { areaLights: [{ x: 0, y: 3, z: 0, width: 1, height: 1, intensity: 2, color: "#ffffff" }] }); }],
] as const) for (const samples of [1, 4]) for (const occlusion of [false, true]) {
  test(`normal pass, ${label}, ${samples} sample, occlusion ${occlusion}: GPU-driven meshes use a matching pipeline`, async () => {
    const m = await harness({ occlusion }), list = [m.batch("a", 5), m.batch("b", 3)];
    const settings = (b: GPUDrivenBundle) => { patch(b); b.msaaSamples = samples; };
    await run(m, list, 14, settings);
    assert.deepEqual(await run(m, list, 6, settings), []);
    assert.equal(m.attr("active"), "true", m.attr("reason"));
    const pass = m.passNamed("gosx-normal-roughness");
    assert.ok(pass, "the normal pass ran");
    const indirect = draws(pass).filter((d) => d.buffer);
    assert.ok(indirect.every((d) => d.pipeline!.desc.fragment!.entryPoint!.startsWith("fragmentMainNormal")),
      "normal pass entry points: " + indirect.map((d) => d.pipeline!.desc.fragment!.entryPoint));
    // Each mesh is drawn from every camera list the main pass used.
    const lists = indirect.map((d) => (d.offset! / 16) % 4).sort();
    assert.deepEqual(lists, occlusion ? [0, 0, 1, 1] : [0, 0]);
  });
}

test("a mirror draws GPU-driven meshes itself, not from the main camera's lists", async () => {
  const m = await harness({}), api = m.api;
  H.runScript(readBuilt("bootstrap-feature-scene3d-planar-reflector.js"), m.h.env.context, "planar.js");
  // One crate in view and one behind the camera, over a mirror.
  const transforms = [...m.at(3, -1, 0), ...m.at(3, -1, 30)];
  const mesh = api.normalizeSceneInstancedMeshEntry({ id: "crates", count: 6, kind: "box", width: 1, height: 1, depth: 1, color: "#c04040", transforms }, 0, null);
  const state = api.createSceneState({ scene: { objects: [{ id: "mirror", kind: "plane", width: 40, height: 40, depth: 40, y: -1, color: "#909090", wireframe: false }] } }, null);
  for (let i = 0; i < 14; i++) {
    const b = api.createSceneRenderBundle(64, 64, "#000", m.camera(), api.sceneStateObjects(state), [], [], [], [], {}, 0, [], [mesh], [], [], [], 0, false, { retainedGeometry: true }, state);
    b.gpuDriven = { occlusion: false, shadowCulling: true };
    b.environment = Object.assign({}, b.environment, { planarReflector: { enabled: true, mirrorNode: "mirror" } });
    assert.deepEqual(rejected(await m.show(b)), []);
  }
  assert.equal(m.attr("active"), "true", m.attr("reason"));
  const mirror = m.passNamed("planar-reflector-mirror");
  assert.ok(mirror, "the mirror pass ran");
  const drawn = draws(mirror);
  assert.deepEqual(drawn.filter((d) => d.buffer).map((d) => d.buffer!.label), [], "no indirect draws");
  assert.ok(drawn.some((d) => d.instanceCount === 6), "every crate is drawn: " + drawn.map((d) => d.instanceCount));
});

test("a batch that leaves and returns somewhere else gets new bounding spheres", async () => {
  const m = await harness({});
  const bridge = await import(require("node:path").join(__dirname, "../runtime/scene3d/gpu-driven-bridge.ts"));
  m.h.env.context.__gosx_scene3d_gpu_driven_api = { renderGPUDrivenFrame: bridge.renderGPUDrivenFrame, disposeGPUDriven: bridge.disposeGPUDriven };
  const settings = (b: GPUDrivenBundle) => { b.environment = Object.assign({}, b.environment, { gpuDriven: { enabled: true, batches: [{ name: "near", sortByDepth: true }] } }); };
  const keep = m.batch("keep", 3), spheres = () => m.uploads.filter((u) => u.label === "gosx.gpu-driven.lod-spheres").length;
  await run(m, [m.batch("near", 4, m.at(4, 400, 0)), keep], 14, settings);
  await run(m, [keep], 2, settings);
  const back = m.batch("near", 4, m.at(4, -1, 0));
  let written = 0;
  for (let i = 0; i < 10; i++) { await m.frame([back, keep], settings); written += spheres(); }
  assert.ok(written > 0, "spheres of the returned batch were uploaded");
});

test("a sheared instance gets a bounding sphere that covers it", async () => {
  const m = await harness({});
  const bridge = await import(require("node:path").join(__dirname, "../runtime/scene3d/gpu-driven-bridge.ts"));
  m.h.env.context.__gosx_scene3d_gpu_driven_api = { renderGPUDrivenFrame: bridge.renderGPUDrivenFrame, disposeGPUDriven: bridge.disposeGPUDriven };
  const sheared = m.at(1);
  sheared[4] = 1; // the y axis leans along x
  const list = [m.batch("near", 1, sheared)];
  await run(m, list, 14, (b: GPUDrivenBundle) => { b.environment = Object.assign({}, b.environment, { gpuDriven: { enabled: true, batches: [{ name: "near", sortByDepth: true }] } }); });
  const buffer = m.buffers.filter((x) => x.label === "gosx.gpu-driven.lod-spheres").at(-1)!;
  const radius = new Float32Array(buffer.shadow!.slice().buffer)[3];
  // The triangle's own radius is sqrt(2); its corner (1,-1,0) maps to (0,-1,0) and (-1,-1,0) to (-2,-1,0).
  assert.ok(radius >= Math.hypot(2, 1), "radius " + radius);
});

test("panning a GPU-driven scene uploads no instances again", async () => {
  const m = await harness({ occlusion: true }), api = m.api;
  let seed = 11; const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const objects = Array.from({ length: 200 }, (_, i) => ({ id: "o" + i, kind: "box", size: 0.4, x: (random() - 0.5) * 60, y: (random() - 0.5) * 6, z: -20 + (random() - 0.5) * 20, color: "#909090", wireframe: false, castShadow: false }));
  const state = api.createSceneState({ scene: { objects, gpuDriven: { occlusion: true, shadowCulling: true } } }, null), city = m.batch("city", 10000);
  assert.ok(state.gpuDriven, "the scene asks for GPU-driven drawing");
  const counts = new Set<number>();
  let most = 0, records = 0;
  for (let i = 0; i < 44; i++) {
    const b = m.bundle(api.sceneStateObjects(state), state, m.camera({ y: 0, z: 6, rotationY: Math.max(0, i - 14) * 0.008 }));
    for (const merged of b.instancedMeshes) if (i >= 14) counts.add(merged.count);
    b.instancedMeshes.unshift(Object.assign({}, city));
    b.gpuDriven = state.gpuDriven;
    assert.deepEqual(rejected(await m.show(b)), []);
    if (i < 14) continue;
    records += m.uploads.filter((u) => u.label === "gosx.gpu-driven.instances").length;
    most = Math.max(most, m.uploads.reduce((n, u) => n + u.bytes, 0));
  }
  assert.equal(m.attr("active"), "true", m.attr("reason"));
  assert.deepEqual([...counts], [200], "one batch holds every box");
  assert.equal(records, 0, "record uploads while panning");
  assert.ok(most <= 8192, "largest upload in a panning frame: " + most + " bytes");
});

test("a device that refuses the host culls ordinary batches on the CPU", async () => {
  const m = await harness({ limits: { maxStorageBuffersInVertexStage: 0 } }), api = m.api;
  const objects = Array.from({ length: 200 }, (_, i) => ({ id: "o" + i, kind: "box", size: 0.4, x: (i % 40) - 20, y: 0, z: -20 - (i % 5), color: "#909090", wireframe: false, castShadow: false }));
  const state = api.createSceneState({ scene: { objects, gpuDriven: { shadowCulling: true } } }, null);
  let out = 0;
  for (let i = 0; i < 20; i++) {
    const b = m.bundle(api.sceneStateObjects(state), state, m.camera({ y: 0, z: 6, rotationY: 0.5 }));
    b.gpuDriven = state.gpuDriven;
    out = b.instancedMeshes.filter((x) => x.viewCulled).reduce((n, x) => n + x.count, 0);
    assert.deepEqual(rejected(await m.show(b)), []);
  }
  assert.equal(m.attr("reason"), "unsupported");
  assert.ok(out > 0, "boxes outside the view are left out of the draw");
});
