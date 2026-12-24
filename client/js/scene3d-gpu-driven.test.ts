"use strict";

// GPU-driven instancing: the Elio culling kernel, depth pyramid layout,
// the pure helpers in indirect-instancing.ts, and the renderer seam in
// the WebGPU renderer driven through the fake WebGPU device. Every renderer test builds
// a NEW bundle per frame, the way mount.ts does.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");
type BoardHarnessOptions = import("./runtime-test-harness.ts").BoardHarnessOptions;
type BoardWebGPUHarness = import("./runtime-test-harness.ts").BoardWebGPUHarness;
type FakeGPU = import("./runtime-test-harness.ts").FakeGPU;
type FakeGPUBuffer = import("./runtime-test-harness.ts").FakeGPUBuffer;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeGPUPass = import("./runtime-test-harness.ts").FakeGPUPass;
type SceneDrawBundle = import("./runtime-test-harness.ts").SceneDrawBundle;
type SceneInstancedMesh = import("./runtime-test-harness.ts").SceneInstancedMesh;
type GPUDrivenSettings = import("./gpu-driven-strict-harness.ts").GPUDrivenSettings;

interface InstancedMesh {
  colors?: string[]; transforms?: ArrayLike<number> | null; _instanceStreamRevision?: number; _quantizedTRS?: { revision: number; [field: string]: unknown };
}
interface DrawnBatch { id: string; count: number; _quantizedTRS?: object | null }
interface InstancedState { gpuDriven?: GPUDrivenSettings; instancedMeshes: InstancedMesh[] }
type InstancingAPI = import("./runtime-test-harness.ts").SceneFrameAPI<InstancedState>;
interface InstancedBundle extends SceneDrawBundle {
  gpuDriven?: GPUDrivenSettings; instancedMeshes: (SceneInstancedMesh & { _cachedInstanceColors?: Float32Array })[];
}
interface SceneOptions { light?: boolean; surface?: boolean; noDepthWrite?: boolean; transmission?: boolean }
interface HarnessOptions extends Pick<BoardHarnessOptions, "configureDevice"> { production?: boolean; device?: BoardHarnessOptions["fakeDeviceOptions"] }
// Both builders by what one replacement for the two needs.
interface PipelineBuilders extends Omit<FakeGPUDevice, "createRenderPipeline" | "createComputePipeline"> {
  createRenderPipeline(descriptor: { label?: string }): object;
  createComputePipeline(descriptor: { label?: string }): object;
}

function golden(name: string) {
  return fs.readFileSync(path.join(__dirname, "testdata", "elio", name), "utf8").replace(/\n$/, "");
}

async function apiOnly() {
  const harness = await createBoardWebGPUHarness({ fresh: true });
  return harness.env.context.__gosx_scene3d_api;
}

test("gpu-driven: embedded culling kernel equals the Elio golden", async () => {
  const api = await apiOnly();
  assert.equal(api.SCENE_GPU_DRIVEN_CULL_WGSL, golden("gpudriven_cull.wgsl"));
});

test("gpu-driven: depth pyramid packs four levels per dispatch at odd sizes", async () => {
  const api = await apiOnly(), width = 1921, height = 1081;
  const { levels } = api.sceneGPUDrivenHiZLevels(width, height);
  const table = api.sceneGPUDrivenPackHiZ(width, height, levels);
  assert.equal(levels.length, 11);
  assert.equal(table.byteLength, 3 * 256);
  assert.deepEqual(Array.from(table.slice(0, 8)), [1921, 1081, 0, 4, 0, 961, 541, 0]);
  assert.deepEqual(Array.from(table.slice(64, 68)), [levels[3].width, levels[3].height, levels[3].offset, 4]);
  assert.deepEqual(Array.from(table.slice(128, 132)), [levels[7].width, levels[7].height, levels[7].offset, 3]);
  assert.deepEqual(Array.from(table.slice(140, 148)), [levels[10].offset, 1, 1, 0, 0, 0, 0, 0]);
  const smallest = api.sceneGPUDrivenPackHiZ(1, 1, api.sceneGPUDrivenHiZLevels(1, 1).levels);
  assert.deepEqual(Array.from(smallest.slice(0, 8)), [1, 1, 0, 1, 0, 1, 1, 0]);
  assert.match(api.SCENE_GPU_DRIVEN_HIZ_SEED_WGSL, /var gdDepth: texture_depth_2d;/);
  assert.match(api.SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL, /var gdDepth: texture_depth_multisampled_2d;/);
});

test("gpu-driven: pure helpers match appendix B", async () => {
  const api = await apiOnly();
  const hiz = api.sceneGPUDrivenHiZLevels(320, 240);
  assert.equal(hiz.levels.length, 9);
  assert.equal(hiz.total, 25609);
  assert.deepEqual(JSON.parse(JSON.stringify(hiz.levels[4])), { offset: 25500, width: 10, height: 8 });
  assert.equal(api.sceneGPUDrivenHiZLevels(1, 1).levels.length, 1);
  assert.equal(api.sceneGPUDrivenMaxInstances({}), 1398101);
  assert.equal(api.sceneGPUDrivenMaxInstances({ maxStorageBufferBindingSize: 1 << 30 }), 4194240);
  const maxDefaultInstances = api.sceneGPUDrivenMaxInstances({});
  const maxDefaultCapacity = api.sceneGPUDrivenInstanceCapacity(maxDefaultInstances, {});
  assert.equal(maxDefaultCapacity, maxDefaultInstances);
  assert.ok(maxDefaultCapacity * 96 <= 128 * 1024 * 1024);
  assert.equal(api.sceneGPUDrivenInstanceCapacity(10, {}), 64);
  assert.equal(api.sceneGPUDrivenInstanceCapacity(42, { maxStorageBufferBindingSize: 4096 }), 42);
  assert.equal(api.sceneGPUDrivenConfig(null), null);
  assert.deepEqual(JSON.parse(JSON.stringify(api.sceneGPUDrivenConfig({}))), { occlusion: false, shadowCulling: true });
  assert.equal(api.sceneGPUDrivenMeshEligible({ id: "a", transforms: new Array(32) }, 2), true);
  assert.equal(api.sceneGPUDrivenMeshEligible({ id: "a", transforms: new Array(16) }, 2), false);
  assert.equal(api.sceneGPUDrivenMeshEligible({ id: "a", cullKernelWGSL: "fn k() {}", transforms: new Array(16) }, 1), false);
  assert.equal(api.sceneGPUDrivenMeshEligible({ transforms: new Array(16) }, 1), false);

  // Identity view-projection: planes are x = ±1, y = ±1, z = 0 and z = 1.
  const planes = api.sceneGPUDrivenFrustumPlanes([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], new Array(24), 0);
  assert.deepEqual(planes, [1, 0, 0, 1, -1, 0, 0, 1, 0, 1, 0, 1, 0, -1, 0, 1, 0, 0, 1, 0, 0, 0, -1, 1]);

  const buffer = new ArrayBuffer(512);
  const f32 = new Float32Array(buffer);
  const u32 = new Uint32Array(buffer);
  api.sceneGPUDrivenPackView(f32, u32, 0, {
    viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], width: 320, height: 240,
    eye: { x: 1, y: 2, z: 3 }, total: 7, slot: 1, phase: 1, levels: hiz.levels,
  });
  assert.deepEqual(Array.from(f32.slice(40, 48)), [320, 240, Math.fround(1 / 320), Math.fround(1 / 240), 1, 2, 3, 0]);
  assert.deepEqual(Array.from(u32.slice(52, 56)), [7, 1, 1, 9]);
  assert.deepEqual(Array.from(u32.slice(56 + 8 * 4, 56 + 9 * 4)), [25608, 1, 1, 0]);
  assert.deepEqual(Array.from(u32.slice(56 + 9 * 4, 56 + 10 * 4)), [0, 0, 0, 0]);
});


function transformsFor(count: number) {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 10) - 5, 0, -Math.floor(i / 10), 1);
  return out;
}

function sceneState(api: InstancingAPI, gpuDriven: GPUDrivenSettings | null, options?: SceneOptions) {
  const opts = options || {};
  const scene: { instancedMeshes: { depthWrite?: boolean; [field: string]: unknown }[]; lights?: object[]; gpuDriven?: GPUDrivenSettings } = {
    instancedMeshes: [
      { id: "crates", count: 30, kind: "box", width: 0.5, height: 0.5, depth: 0.5, transforms: transformsFor(30), castShadow: true, colors: new Array(30).fill("#ff8800") },
      { id: "orbs", count: 12, kind: "sphere", radius: 0.3, transforms: transformsFor(12) },
      { id: "glass", count: 4, kind: "box", transforms: transformsFor(4), opacity: 0.4, ...(opts.transmission ? { materialKind: "standard", transmission: 0.8, thickness: 0.4 } : {}) },
    ],
  };
  if (opts.surface) {
    const fixture = path.join(__dirname, "testdata", "selena-surface");
    Object.assign(scene.instancedMeshes[0], {
      materialKind: "custom", shaderBackend: "selena",
      shaderLayout: JSON.parse(fs.readFileSync(path.join(fixture, "rock.layout.json"), "utf8")),
      customFragmentWGSL: fs.readFileSync(path.join(fixture, "rock.wgsl"), "utf8"),
      customUniforms: { tint: [0.9, 0.85, 0.8], roughness: 0.6 },
    });
  }
  if (opts.noDepthWrite) scene.instancedMeshes[0].depthWrite = false;
  if (opts.light) scene.lights = [{ id: "sun", kind: "directional", castShadow: true, x: -1, y: -2, z: -1, intensity: 1 }];
  if (gpuDriven) scene.gpuDriven = gpuDriven;
  return api.createSceneState({ scene }, { tier: "full" });
}

function frameBundle(api: InstancingAPI, state: InstancedState) {
  const bundle: InstancedBundle = api.createSceneRenderBundle(
    64, 64, "#000000",
    { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 },
    [], [], [], [], api.sceneStateLights(state), {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
  );
  bundle.gpuDriven = state.gpuDriven;
  return bundle;
}

async function renderFrames(harness: BoardWebGPUHarness, api: InstancingAPI, state: InstancedState, frames: number) {
  for (let frame = 0; frame < frames; frame += 1) {
    harness.fake.state.renderPasses.length = 0;
    harness.fake.state.computePasses.length = 0;
    harness.renderer.render(frameBundle(api, state), { width: 64, height: 64 }, { nowMS: frame * 16, active: true });
    await flushAsyncWork();
  }
}

async function gpuDrivenHarness(options?: HarnessOptions) {
  const opts = options || {};
  const harness = await createBoardWebGPUHarness({ fresh: opts.production !== true, configureDevice: opts.configureDevice, fakeDeviceOptions: Object.assign({ timestampQuery: true }, opts.device || {}) });
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  // The fake device drops buffer labels; keep them so tests can find buffers.
  const createBuffer = harness.fake.device.createBuffer;
  harness.fake.device.createBuffer = function(desc) {
    const buffer = createBuffer.call(this, desc);
    buffer.label = desc && desc.label;
    return buffer;
  };
  return { harness, api: harness.env.context.__gosx_scene3d_api };
}

const label = (buffer: FakeGPUBuffer) => buffer && buffer.label;
const mainPasses = (fake: FakeGPU) => fake.state.renderPasses.filter((pass) => pass.descriptor && pass.descriptor.colorAttachments && pass.descriptor.colorAttachments.length > 0 && pass.descriptor.label !== "gosx-frame-end-marker");
const shadowPasses = (fake: FakeGPU) => fake.state.renderPasses.filter((pass) => pass.descriptor && pass.descriptor.colorAttachments && pass.descriptor.colorAttachments.length === 0);
const cullPasses = (fake: FakeGPU) => fake.state.computePasses.filter((pass) => pass.descriptor && pass.descriptor.label === "gosx-gpu-driven-cull");

test("gpu-driven: without the mode the renderer takes its classic path", async () => {
  const { harness, api } = await gpuDrivenHarness();
  await renderFrames(harness, api, sceneState(api, null), 3);
  assert.equal(cullPasses(harness.fake).length, 0);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "false");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-reason"), "off");
});

test("gpu-driven: frustum mode culls once and draws owned meshes indirectly", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const state = sceneState(api, { occlusion: false, shadowCulling: true });
  await renderFrames(harness, api, state, 1);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-reason"), "warming", "pipelines resolve after the first frame");
  await renderFrames(harness, api, state, 2);
  const fake = harness.fake;
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-meshes"), "2", "the translucent mesh stays classic");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-instances"), "42");
  const culls = cullPasses(fake);
  assert.equal(culls.length, 1);
  assert.equal(culls[0].dispatches[0].workgroupCountX, 1);
  const main = mainPasses(fake)[0];
  const indirect = main.drawIndirects.filter((d) => label(d.buffer) === "gosx.gpu-driven.args");
  assert.deepEqual(indirect.map((d) => d.offset), [0, 64], "slot 0 of mesh 0 and mesh 1");
  assert.equal(indirect[0].pipeline!.desc.label, "gosx-gpu-driven-pbr");
  assert.equal(main.pipelines.filter((p: unknown) => p === indirect[0].pipeline).length, 1,
    "consecutive indirect draws share a pipeline within one pass");
  assert.equal(main.bindGroups.filter((b: { slot: number }) => b.slot === 2).length, 1,
    "both camera draws read from the same instance buffer");
  const lists = main.vertexBuffers.filter((v) => v.slot === 4 && label(v.buffer) === "gosx.gpu-driven.visible");
  assert.deepEqual(lists.map((v) => [v.offset, v.size]), [[0, 120], [480, 48]]);
  assert.ok(!fake.state.buffers.some((b) => b.label === "gosx.cull.input"), "owned meshes never build a per-mesh cull system");
  assert.equal(main.draws.length >= 1, true, "the translucent mesh still draws directly");
});

test("gpu-driven: shadow lights cull casters and draw from their own slot", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const state = sceneState(api, {}, { light: true });
  await renderFrames(harness, api, state, 3);
  const fake = harness.fake;
  const before = fake.state.submitCount;
  await renderFrames(harness, api, state, 1);
  assert.equal(fake.state.submitCount - before, 3,
    "camera cull, joint crowd and light cull, then the timed frame");
  const culls = cullPasses(fake);
  assert.equal(culls.length, 2, "camera + one shadow light");
  const shadow = shadowPasses(fake).find((pass) => pass.drawIndirects.length > 0);
  assert.ok(shadow, "the shadow pass draws owned casters indirectly");
  assert.deepEqual(shadow.drawIndirects.map((d) => d.offset), [32], "slot 2 of the one owned caster (orbs cast no shadow)");
  assert.equal(shadow.drawIndirects[0].pipeline!.desc.label, "gosx-gpu-driven-shadow");
});

test("gpu-driven: frustum mode keeps render bundles replaying and uploads only on change", async () => {
  const { harness, api } = await gpuDrivenHarness({ device: { renderBundles: true } });
  const state = sceneState(api, {});
  await renderFrames(harness, api, state, 3);
  const writesBefore = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.instances").length;
  await renderFrames(harness, api, state, 3);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-bundle-state"), "replayed");
  const writesAfter = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.instances").length;
  assert.equal(writesAfter, writesBefore, "static transforms upload once");
  state.instancedMeshes[1].transforms = transformsFor(12).map((v, i) => (i % 16 === 13 ? v + 1 : v));
  await renderFrames(harness, api, state, 1);
  const changed = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.instances").slice(writesAfter);
  assert.equal(changed.length, 1, "one mesh changed, one range uploaded");
  assert.equal(changed[0].offset, 30 * 96);
});

test("gpu-driven: vertex shader derivations swap every instance input", async () => {
  const { harness, api } = await gpuDrivenHarness();
  await renderFrames(harness, api, sceneState(api, {}), 2);
  const code = (name: string) => harness.fake.state.shaderModules.find((m) => m.label === name)!.code;
  const pbr = code("gosx-gpu-driven-pbr-vert");
  assert.ok(pbr.includes("@location(4) gdSlot: u32,"));
  assert.ok(pbr.includes("@group(2) @binding(0) var<storage, read> gdInstances: array<GDInstance>;"));
  assert.ok(pbr.includes("let gdInstance = gdInstances[in.gdSlot];"));
  assert.ok(pbr.includes("out.instanceColor = gdInstance.color;"));
  assert.ok(!pbr.includes("instanceMatrix") && !pbr.includes("@location(8)"));
  const shadow = code("gosx-gpu-driven-shadow-vert");
  assert.ok(shadow.includes("@location(4) gdSlot: u32,"));
  assert.ok(shadow.includes("@group(1) @binding(0) var<storage, read> gdInstances: array<GDInstance>;"));
  assert.ok(shadow.includes("let model = gdInstances[in.gdSlot].model;"));
  assert.ok(!shadow.includes("instanceMatrix"));
  assert.throws(() => api.sceneGPUDrivenPBRVertexWGSL("fn main() {}"), /anchor missing: pbr inputs/);
});

test("gpu-driven: production chunks derive packed shaders and keep indirect rendering active", async () => {
  const { harness, api } = await gpuDrivenHarness({ production: true });
  await renderFrames(harness, api, sceneState(api, { occlusion: true }, { light: true }), 5);
  assert.equal(harness.renderer.getFailureReason(), "", "packed WGSL must not trip an indentation-sensitive anchor: " + JSON.stringify(harness.env.consoleLogs));
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");
  assert.ok(harness.fake.state.shaderModules.some(module => module.label === "gosx-gpu-driven-shadow-vert" && !module.code.includes("instanceMatrix")));
  assert.ok(mainPasses(harness.fake).some(pass => pass.drawIndirects.length > 0), "the emitted chunks must submit a real indirect draw, not only load");
});

test("gpu-driven: material layout matches the renderer's dynamic model binding", async () => {
  const { harness, api } = await gpuDrivenHarness();
  await renderFrames(harness, api, sceneState(api, {}), 4);
  const pipeline = harness.fake.state.renderPipelines.find(value => value.desc.label === "gosx-gpu-driven-pbr");
  assert.ok(pipeline, "the indirect PBR pipeline must be created");
  const expected = pipeline.desc.layout.desc!.bindGroupLayouts[1].desc.entries;
  const draws = mainPasses(harness.fake).flatMap(pass => pass.drawIndirects).filter(draw => draw.pipeline === pipeline);
  assert.ok(draws.length > 0, "the indirect pipeline must draw");
  for (const draw of draws) {
    const bound = draw.materialBinding;
    assert.ok(bound, "the indirect draw must bind a material group");
    assert.deepEqual(expected, bound.group.desc.layout.desc.entries, "indirect draws must accept the exact material ABI, including dynamic model binding 19");
    assert.deepEqual(bound.dynamicOffsets, [0]);
  }
});

test("gpu-driven: a Selena surface retains its fragment and uniform bindings in the indirect draw", async () => {
  const { harness, api } = await gpuDrivenHarness({ production: true });
  await renderFrames(harness, api, sceneState(api, { occlusion: true }, { surface: true }), 5);
  const main = mainPasses(harness.fake);
  const surface = main.flatMap(pass => pass.drawIndirects).find(draw => draw.pipeline!.desc.label === "gosx-gpu-driven-pbr-selena");
  assert.ok(surface, "the authored batch must reach an indirect Selena draw");
  const pipeline = surface.pipeline!.desc;
  assert.match(pipeline.vertex.module.code, /@group\(3\) @binding\(0\) var<storage, read> gdInstances/);
  assert.match(pipeline.fragment!.module.code, /@group\(2\) @binding\(0\) var<uniform> selenaParams/);
  assert.deepEqual(Array.from(pipeline.layout.desc!.bindGroupLayouts).slice(2).map(layout => layout.desc.label),
    ["gosx-selena-surface", "gosx-gpu-driven-instances"]);
  const bindings = main.flatMap(pass => pass.bindGroups);
  assert.ok(bindings.some(b => b.slot === 2 && b.group.desc.layout.desc.label === "gosx-selena-surface"));
  assert.ok(bindings.some(b => b.slot === 3 && b.group.desc.layout.desc.label === "gosx-gpu-driven-instances"));
  assert.ok(main.flatMap(pass => pass.drawIndirects).some(draw => draw.pipeline!.desc.label === "gosx-gpu-driven-pbr"),
    "the standard batch shares the same cull");
});

test("gpu-driven: failure to build the indirect Selena pipeline keeps its classic surface draw", async () => {
  let rejected = 0;
  const { harness, api } = await gpuDrivenHarness({ configureDevice(device) {
    const create = device.createRenderPipelineAsync;
    device.createRenderPipelineAsync = function(desc) {
      if (desc.label === "gosx-gpu-driven-pbr-selena") {
        rejected++;
        return Promise.reject(new Error("test rejected the indirect pipeline"));
      }
      return create ? create.call(this, desc) : Promise.resolve(this.createRenderPipeline(desc));
    };
  } });
  await renderFrames(harness, api, sceneState(api, {}, { surface: true }), 5);
  const passes = mainPasses(harness.fake);
  assert.equal(rejected, 1, JSON.stringify(harness.env.consoleLogs));
  assert.ok(passes.flatMap(pass => pass.draws).some(draw => draw.pipeline?.desc.fragment!.module.label === "selena-surface-frag"));
  assert.ok(passes.flatMap(pass => pass.drawIndirects).some(draw => draw.pipeline!.desc.label === "gosx-gpu-driven-pbr"));
  assert.equal(harness.renderer.getFailureReason(), "");
});

test("gpu-driven: a surface without depth writes draws only in the classic opaque pass", async () => {
  const { harness, api } = await gpuDrivenHarness();
  await renderFrames(harness, api, sceneState(api, { occlusion: true }, { surface: true, noDepthWrite: true }), 5);
  const [early, late] = mainPasses(harness.fake);
  const surfaceDraws = (pass: FakeGPUPass) => pass.draws.filter(draw => draw.pipeline?.desc.fragment!.module.label === "selena-surface-frag");
  assert.equal(surfaceDraws(early).length, 1);
  assert.equal(surfaceDraws(early)[0].pipeline!.desc.depthStencil!.depthWriteEnabled, false);
  assert.equal(surfaceDraws(late).length, 0);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-meshes"), "1");
});

test("gpu-driven: pipeline settlement wakes a stationary scene after host readiness", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const createHost = api.createSceneGPUDrivenHost;
  let ready = 0;
  api.createSceneGPUDrivenHost = function(device: object, hooks: { onResourceReady(): void }) {
    assert.equal(typeof hooks.onResourceReady, "function", "renderer must forward its resource-ready notification");
    const notify = hooks.onResourceReady;
    hooks.onResourceReady = function() { ready++; notify(); };
    return createHost(device, hooks);
  };
  const state = sceneState(api, {});
  await renderFrames(harness, api, state, 1);
  assert.ok(ready >= 3, "cull, shadow and PBR pipelines must notify after diagnostic settlement");
  await renderFrames(harness, api, state, 1);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");
});

test("gpu-driven: derivation accepts packed shader indentation and renamed matrix bindings", async () => {
  const { api } = await gpuDrivenHarness();
  const packed = await createBoardWebGPUHarness({ fresh: false });
  const packedApi = packed.env.context.__gosx_scene3d_api;
  await renderFrames(packed, packedApi, sceneState(packedApi, null, { light: true }), 1);
  for (const [label, derive] of [
    ["pbr-instanced-vert", api.sceneGPUDrivenPBRVertexWGSL],
    ["shadow-instanced-vert", api.sceneGPUDrivenShadowVertexWGSL],
  ]) {
    const module = packed.fake.state.shaderModules.find(value => value.label === label);
    assert.ok(module, "packed renderer must publish " + label);
    const derived = derive(module.code);
    assert.ok(derived.includes("gdInstances"));
    assert.ok(!derived.includes("instanceMatrix"), "all packed matrix references must be replaced");
  }
});

test("gpu-driven: two-phase occlusion splits the main pass around a Hi-Z build", async () => {
  const { harness, api } = await gpuDrivenHarness({ device: { renderBundles: true } });
  await renderFrames(harness, api, sceneState(api, { occlusion: true }), 4);
  const fake = harness.fake;
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-occlusion"), "true");
  const passes = mainPasses(fake);
  assert.equal(passes.length, 2, "early + late");
  const late = passes[1];
  assert.equal(late.descriptor.label, "gosx-main-late");
  assert.equal(late.descriptor.colorAttachments[0].loadOp, "load");
  assert.equal(late.descriptor.depthStencilAttachment!.depthLoadOp, "load");
  assert.equal(passes[0].ended, true);
  assert.equal(passes[0].descriptor.timestampWrites!.endOfPassWriteIndex, undefined, "the early pass only stamps the start");
  assert.equal(late.descriptor.timestampWrites!.endOfPassWriteIndex, passes[0].descriptor.timestampWrites!.beginningOfPassWriteIndex! + 1, "the late pass stamps the end");
  assert.deepEqual(late.drawIndirects.map((d) => d.offset), [16, 80], "slot 1 of both owned meshes");
  const hiz = fake.state.computePasses.find((pass) => pass.descriptor && pass.descriptor.label === "gosx-gpu-driven-hiz");
  assert.ok(hiz, "Hi-Z pass ran");
  assert.deepEqual(hiz.dispatches.map(d => [d.workgroupCountX, d.workgroupCountY, d.pipeline!.desc.label]), [
    [4, 4, "gosx-gpu-driven-hiz-seed"],
    [1, 1, "gosx-gpu-driven-hiz-downsample"],
  ], "six pyramid levels in two dispatches");
  assert.equal(cullPasses(fake).length, 2, "early + late camera culls");
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-bundle-reason"), "gpu-driven-occlusion");
});

for (const rejected of ["gosx-gpu-driven-cull", "gosx-gpu-driven-pbr"]) {
  test(`gpu-driven: scoped synchronous ${rejected} rejection keeps the classic renderer safe`, async () => {
    const warnings: string[] = [], stack: { filter?: GPUErrorFilter; error: { message: string } | null }[] = [], message = "Validation Error: rejected " + rejected;
    let attempts = 0;
    const { harness, api } = await gpuDrivenHarness({ configureDevice(device: PipelineBuilders, state, env) {
      env.context.console = { warn: (...args: unknown[]) => warnings.push(args.join(" ")), error() {}, log() {} };
      device.createRenderPipelineAsync = device.createComputePipelineAsync = undefined;
      device.pushErrorScope = filter => stack.push({ filter, error: null });
      device.popErrorScope = () => Promise.resolve(stack.pop()!.error);
      for (const method of ["createRenderPipeline", "createComputePipeline"] as const) {
        const create = device[method];
        device[method] = descriptor => {
          assert.equal(stack.at(-1)!.filter, "validation");
          if (descriptor.label === rejected) {
            attempts++;
            stack.at(-1)!.error = { message };
          }
          return create(descriptor);
        };
      }
    } });
    await renderFrames(harness, api, sceneState(api, {}), 20);
    assert.equal(attempts, 1);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(message));
    assert.equal(stack.length, 0);
    assert.equal(harness.fake.state.renderPasses.some(pass => pass.pipelines.some(pipeline => pipeline.desc.label === rejected)), false);
    assert.equal(harness.fake.state.computePasses.some(pass => pass.pipelines.some(pipeline => pipeline.desc.label === rejected)), false);
    assert.ok(harness.fake.state.renderPasses.some(pass => pass.draws.length > 0 || pass.drawIndexeds.length > 0));
    assert.equal(harness.renderer.getFailureReason(), "");
    harness.renderer.dispose();
  });
}


test("gpu-driven: selective bloom preserves both MSAA attachments across occlusion passes", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const state = sceneState(api, { occlusion: true });
  for (let frame = 0; frame < 4; frame++) {
    harness.fake.state.renderPasses.length = 0;
    const bundle = frameBundle(api, state);
    bundle.msaaSamples = 4;
    bundle.postEffects = [{ kind: "bloom", source: "specular", mode: "mip", intensity: 0.1 }];
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: frame * 16, active: true });
    await flushAsyncWork();
  }
  const passes = mainPasses(harness.fake).filter(pass => pass.descriptor.colorAttachments.length === 2);
  assert.equal(passes.length, 2, "early and late passes retain both attachments");
  const [early, late] = passes;
  assert.equal(late.descriptor.label, "gosx-main-late");
  for (let index = 0; index < 2; index++) {
    const a = early.descriptor.colorAttachments[index], b = late.descriptor.colorAttachments[index];
    assert.equal(a.resolveTarget, undefined, "do not resolve incomplete early pass");
    assert.equal(b.view, a.view);
    assert.equal(b.loadOp, "load");
    assert.ok(b.resolveTarget, "resolve each color attachment after late geometry");
  }
  assert.ok(late.drawIndirects.length, "actual indirect draw uses the MRT pipeline");
  for (const draw of late.drawIndirects) {
    assert.equal(draw.pipeline!.desc.fragment!.entryPoint, "fragmentMainSpecular");
    assert.deepEqual(Array.from(draw.pipeline!.desc.fragment!.targets, target => target.format), ["rgba16float", "rgba16float"]);
  }
  assert.equal(harness.renderer.getFailureReason(), "");
  harness.renderer.dispose();
});


test("gpu-driven: transmission continuation resolves both selective MSAA attachments", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const state = sceneState(api, { occlusion: true }, { transmission: true });
  for (let frame = 0; frame < 4; frame++) {
    harness.fake.state.renderPasses.length = 0;
    const b = frameBundle(api, state);
    b.msaaSamples = 4;
    b.postEffects = [{ kind: "bloom", source: "specular", mode: "mip", intensity: 0.1 }];
    harness.renderer.render(b, { width: 64, height: 64 }, { nowMS: frame * 16, active: true });
    await flushAsyncWork();
  }
  const passes = mainPasses(harness.fake).filter(p => p.descriptor.colorAttachments.length === 2);
  assert.equal(passes.length, 3, "opaque, late occlusion, then transparent transmission");
  for (const attachment of passes.at(-1)!.descriptor.colorAttachments) {
    assert.equal(attachment.loadOp, "load");
    assert.ok(attachment.resolveTarget, "transparent contribution must reach the resolved texture");
  }
  assert.equal(harness.renderer.getFailureReason(), "");
  harness.renderer.dispose();
});


test("gpu-driven: changed palettes upload correctly while CPU color storage is retained", async () => {
  const { harness, api } = await gpuDrivenHarness();
  const state = sceneState(api, {});
  await renderFrames(harness, api, state, 4);
  state.instancedMeshes[0].colors = ["#00ff00"];
  const first = frameBundle(api, state);
  harness.renderer.render(first, { width:64,height:64 }, { nowMS:80,active:true });
  await flushAsyncWork();
  const prepared = first.instancedMeshes[0]._cachedInstanceColors;
  assert.ok(prepared);
  assert.deepEqual(Array.from(prepared.slice(0,4)), [0,1,0,1]);
  const mark = harness.fake.state.writeBufferCalls.length;
  state.instancedMeshes[0].colors = ["#0000ff"];
  const second = frameBundle(api, state);
  harness.renderer.render(second, { width:64,height:64 }, { nowMS:96,active:true });
  await flushAsyncWork();
  assert.equal(second.instancedMeshes[0]._cachedInstanceColors!.buffer, prepared.buffer);
  const writes = harness.fake.state.writeBufferCalls.slice(mark).filter(call => label(call.buffer) === "gosx.gpu-driven.instances");
  assert.equal(writes.length, 1); assert.equal(writes[0].offset, 0);
  const data = writes[0].data;
  const values = ArrayBuffer.isView(data) ? new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4) : new Float32Array(data);
  assert.deepEqual(Array.from(values.slice(16,20)), [0,0,1,1]);
  harness.renderer.dispose();
});

test("S3D-48: 300 unchanged frames skip transform scans for revision-owned instances while mutable arrays still fingerprint", async () => {
  const { harness, api } = await gpuDrivenHarness({});
  const F32 = require("node:vm").runInContext("Float32Array", harness.env.context);
  let fingerprintCalls = 0;
  const origScale = api.sceneInstancedMaxTransformScale;
  let scaleScans = 0;
  api.sceneInstancedMaxTransformScale = (tf: Float32Array, count: number) => {
    scaleScans++;
    return origScale(tf, count);
  };
  const origFingerprint = api.sceneInstanceTransformFingerprint;
  api.sceneInstanceTransformFingerprint = function(tf: Float32Array, count: number) {
    fingerprintCalls += 1;
    return origFingerprint(tf, count);
  };
  try {
    const tf256 = new F32(transformsFor(256));
    const tf8 = new F32(transformsFor(8));
    const revState = api.createSceneState({
      scene: {
        instancedMeshes: [
          { id: "rev-culled", count: 256, kind: "box", transforms: tf256, transformRevision: 1 },
          { id: "rev-direct", count: 8, kind: "box", transforms: tf8, transformRevision: 1 },
        ],
      },
    }, { tier: "full" });
    for (let f = 0; f < 300; f += 1) {
      const bundle = api.createSceneRenderBundle(
        64, 64, "#000000",
        { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
        [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(revState), [], [], [], 0, false,
      );
      harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: f * 16, active: true });
      if (f === 0) await flushAsyncWork();
    }
    assert.equal(fingerprintCalls, 0, "revision-owned instances must perform 0 transform scans across 300 frames");

    const beforeBump = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input").length;
    assert.ok(beforeBump >= 1, "initial culled transforms upload must have occurred");
    const writesTo = (name: string) => harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === name).length;
    const priorUniforms = writesTo("gosx.cull.uniform"), priorArgs = writesTo("gosx.cull.drawArgs");
    assert.ok(priorUniforms > 0);
    revState.instancedMeshes[0].transforms[12] += 1;
    revState.instancedMeshes[0].transformRevision = 2;
    const bumpedBundle = api.createSceneRenderBundle(
      64, 64, "#000000",
      { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(revState), [], [], [], 0, false,
    );
    harness.renderer.render(bumpedBundle, { width: 64, height: 64 }, { nowMS: 5000, active: true });
    assert.equal(fingerprintCalls, 0);
    const afterBump = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input").length;
    assert.equal(afterBump, beforeBump + 1, "bumping transformRevision triggers input buffer upload");
    assert.equal(writesTo("gosx.cull.uniform"), priorUniforms, "camera and instance count stayed fixed");
    assert.equal(writesTo("gosx.cull.drawArgs"), priorArgs + 1, "new transforms still reset the counter");

    // Equal revisions describe reuse of the same array only. A replacement
    // array can come from a new stream with its own revision counter.
    const replacement = new F32(revState.instancedMeshes[0].transforms);
    replacement[12] += 8;
    revState.instancedMeshes[0].transforms = replacement;
    for (let i = 0; i < 2; i++) {
      const next = api.createSceneRenderBundle(
        64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
        [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(revState), [], [], [], 0, false,
      );
      harness.renderer.render(next, { width: 64, height: 64 }, { nowMS: 5004 + i * 4, active: true });
      assert.equal(harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input").length,
        afterBump + 1, "replacement with unchanged revision uploads once");
    }
    assert.equal(fingerprintCalls, 0);

    const mutTf = new F32(transformsFor(256));
    const mutState = api.createSceneState({
      scene: { instancedMeshes: [{ id: "mutable-culled", count: 256, kind: "box", transforms: mutTf }] },
    }, { tier: "full" });
    const mutB1 = api.createSceneRenderBundle(
      64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(mutState), [], [], [], 0, false,
    );
    harness.renderer.render(mutB1, { width: 64, height: 64 }, { nowMS: 5020, active: true });
    await flushAsyncWork();
    const mutB1Ready = api.createSceneRenderBundle(
      64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(mutState), [], [], [], 0, false,
    );
    harness.renderer.render(mutB1Ready, { width: 64, height: 64 }, { nowMS: 5030, active: true });
    const mutBefore = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input").length;
    mutTf[12] += 2;
    const mutB2 = api.createSceneRenderBundle(
      64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(mutState), [], [], [], 0, false,
    );
    harness.renderer.render(mutB2, { width: 64, height: 64 }, { nowMS: 5040, active: true });
    assert.ok(fingerprintCalls >= 2, "unowned mutable transforms must keep fingerprinting");
    const mutAfter = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input").length;
    assert.equal(mutAfter, mutBefore + 1, "in-place mutation without transformRevision must upload via fingerprint");
    assert.equal(scaleScans, 0, "the built-in kernel scales each sphere on the GPU");
  } finally {
    api.sceneInstancedMaxTransformScale = origScale;
    api.sceneInstanceTransformFingerprint = origFingerprint;
    harness.renderer.dispose();
  }
});

test("S3D-48: built-in indexed indirect cull uses 20B drawIndexedIndirect while custom kernels keep 16B drawIndirect", async () => {
  const { harness, api } = await gpuDrivenHarness({});
  const vm = require("node:vm");
  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const U32 = vm.runInContext("Uint32Array", harness.env.context);
  const quadVerts = {
    immutable: true,
    revision: 1,
    count: 4,
    positions: new F32([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 0, 1, 0, 1, 1, 0, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    indices: new U32([0, 1, 2, 0, 2, 3]),
  };
  const state = api.createSceneState({
    scene: {
      instancedMeshes: [
        { id: "indexed-builtin", count: 256, vertices: quadVerts, transforms: new F32(transformsFor(256)), transformRevision: 1 },
        { id: "indexed-custom", count: 256, vertices: quadVerts, transforms: new F32(transformsFor(256)), transformRevision: 1, cullKernelWGSL: api.SCENE_INSTANCED_CULL_BUILTIN_WGSL, cullRadius: 1.0 },
      ],
    },
  }, { tier: "full" });
  const renderOnce = async (tMS: number) => {
    harness.fake.state.renderPasses.length = 0;
    const bundle = api.createSceneRenderBundle(
      64, 64, "#000000",
      { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
    );
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: tMS, active: true });
    await flushAsyncWork();
  };
  const maxScale = api.sceneInstancedMaxTransformScale;
  const scans: number[] = [];
  api.sceneInstancedMaxTransformScale = (tf: Float32Array, count: number) => {
    scans.push(count);
    return maxScale(tf, count);
  };
  try {
    await renderOnce(0);
    const direct = mainPasses(harness.fake).at(-1)!;
    const buffers = harness.fake.state.buffers;
    const matrices = buffers.find((b) => label(b) === "gosx.cull.input")!;
    const visible = buffers.find((b) => label(b) === "gosx.cull.output")!;
    assert.ok(direct.vertexBuffers.some((v) => v.buffer === matrices),
      "the initial direct draw must bind the same matrices as the subsequent cull");
    assert.ok(!direct.vertexBuffers.some((v) => v.buffer === visible), "the first draw cannot read the unfilled output");
    assert.equal(matrices.size, 256 * 64, "the built-in input holds just the live matrices");
    assert.equal(visible.size, 256 * 64, "visible matrices use the direct draw layout without pick IDs");
    assert.equal(harness.fake.state.writeBufferCalls.filter((c) => c.buffer === matrices).length, 1,
      "the warm-up draw needs initialized transforms");
    await renderOnce(16);
    await renderOnce(32);
    assert.deepEqual(scans, [256], "only the custom kernel needs a CPU radius bound, once per revision");
    const inputs = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.cull.input");
    assert.deepEqual(inputs.map((c) => c.data.byteLength), [256 * 64, 256 * 80], "built-in uploads matrices and custom uploads records");
    assert.equal(inputs[0].buffer, matrices, "pipeline readiness must not cause a second matrix upload");
    const entries = harness.fake.state.bindGroups.find((g) => g.desc.entries.some((e) => e.resource?.buffer === matrices))?.desc.entries!;
    assert.equal(entries.find((e) => e.binding === 4)?.resource.size, 256 * 64);
    assert.equal(entries.find((e) => e.binding === 5)?.resource.buffer, visible);
    assert.equal(entries.find((e) => e.binding === 5)?.resource.size, 256 * 64);
    assert.equal(inputs[1].buffer.size, 320 * 80);
    assert.ok(harness.fake.state.buffers.some((b) => label(b) === "gosx.cull.output" && b.size === 320 * 80),
      "the custom kernel still writes full records with picking data");
  } finally {
    api.sceneInstancedMaxTransformScale = maxScale;
  }
  const drawArgsBufs = harness.fake.state.buffers.filter((b) => label(b) === "gosx.cull.drawArgs");
  assert.ok(drawArgsBufs.some((b) => b.size === 20), "built-in indexed cull allocates 20B DrawIndexedIndirect args");
  assert.ok(drawArgsBufs.some((b) => b.size === 16), "custom-kernel cull preserves 16B drawIndirect args");
  const main = mainPasses(harness.fake).at(-1)!;
  assert.ok(main.drawIndexedIndirects.length >= 1, "built-in indexed mesh draws with drawIndexedIndirect");
  assert.ok(main.drawIndexedIndirects[0].indexBuffer, "index buffer is bound before drawIndexedIndirect");
  assert.equal(main.drawIndexedIndirects[0].buffer.size, 20);
  assert.ok(main.drawIndirects.some((d) => d.buffer.size === 16), "custom-kernel indexed mesh keeps 16B drawIndirect");
  harness.renderer.dispose();
});

test("compact built-in cull binds instance colors for the direct PBR layout", async () => {
  const { harness, api } = await gpuDrivenHarness({});
  const vm = require("node:vm");
  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const state = api.createSceneState({
    scene: { instancedMeshes: [{ id: "lit-builtin", count: 256, kind: "box", emissive: 0.2, transforms: new F32(transformsFor(256)), transformRevision: 1 }] },
  }, { tier: "full" });
  for (const nowMS of [0, 16, 32]) {
    const bundle = api.createSceneRenderBundle(
      64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
      [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
    );
    harness.renderer.render(bundle, { width: 64, height: 64 }, { nowMS, active: true });
    await flushAsyncWork();
  }
  const main = mainPasses(harness.fake).at(-1)!;
  const draws = [...main.drawIndirects, ...main.drawIndexedIndirects];
  assert.ok(draws.some((d) => d.pipeline?.desc?.vertex?.buffers?.length === 6),
    "the built-in cull draws visible matrices through the six-buffer direct PBR layout");
  assert.ok(main.vertexBuffers.some((v) => v.slot === 5 && v.buffer),
    "that layout reads instance colors at slot 5, so the indirect draw must bind it");
  harness.renderer.dispose();
});

test("built-in culling falls back before allocating buffers beyond device limits", async () => {
  const { harness, api } = await gpuDrivenHarness({});
  const fake = harness.fake;
  const before = fake.state.buffers.length;
  for (const limits of [
    { maxStorageBufferBindingSize: 257 * 64 - 1 },
    { maxBufferSize: 257 * 64 - 1 },
    { maxComputeWorkgroupsPerDimension: 4 },
  ]) {
    const device = { ...fake.device, limits };
    const sys = api.createSceneInstancedCullSystem(device, { id: "large", count: 257 }, { matrixInput: true });
    assert.equal(sys, null, JSON.stringify(limits));
    assert.equal(fake.state.buffers.length, before, "an unsupported cull must not partially allocate");
  }
  const limits = { maxStorageBufferBindingSize: 257 * 64, maxBufferSize: 257 * 64, maxComputeWorkgroupsPerDimension: 5 };
  const exact = api.createSceneInstancedCullSystem({ ...fake.device, limits }, { count: 257 }, { matrixInput: true });
  assert.equal(exact.capacity, 257);
  assert.equal(exact.outputBuf.size, limits.maxStorageBufferBindingSize);
  exact.dispose();
  harness.renderer.dispose();
});

test("gpu-driven: a quantized stream keeps 24-byte records on the GPU and never expands on the CPU", async () => {
  const { harness, api } = await gpuDrivenHarness({ device: { renderBundles: true } });
  let reads = 0;
  // Stand-in for instance-stream.ts's accessors: count every CPU read.
  harness.env.context.__gosx_scene3d_quantized_attach = (entry: { count: number }) => Object.defineProperty(entry, "transforms", {
    configurable: true, enumerable: false, get() { reads++; return new Float32Array(entry.count * 16); },
  });
  const state = sceneState(api, {}, { light: true });
  const crates = state.instancedMeshes[0];
  const words = new Uint32Array(30 * 5);
  for (let i = 0; i < words.length; i++) words[i] = (i * 2654435761) >>> 0;
  for (let i = 0; i < 30; i++) { words[i * 5 + 1] &= 0x3bffffff | 0x0000ffff; words[i * 5 + 2] = 0x3c003c00; }
  crates._quantizedTRS = {
    words, count: 30, origin: new Float32Array([-5, 0, -3]), step: new Float32Array([1e-3, 1e-3, 1e-3]), revision: 1, maxScale: 1,
    bounds: { minX: -5, minY: 0, minZ: -3, maxX: 60, maxY: 65, maxZ: 62 },
  };
  crates._instanceStreamRevision = 1;
  Object.defineProperty(crates, "transforms", { configurable: true, enumerable: false, get() { reads++; return null; } });
  await renderFrames(harness, api, state, 4);
  const get = (name: string) => harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + name);
  assert.equal(get("active"), "true");
  assert.equal(get("quantized"), "true");
  // While pipelines warm up the batch draws classically, which expands it once; that is the fallback.
  reads = 0;
  assert.equal(get("meshes"), "1", "the float meshes keep the classic path while a quantized layout owns the buffers");
  assert.equal(get("instances"), "30");
  const code = (name: string) => harness.fake.state.shaderModules.find((m) => m.label === name)!.code;
  for (const name of ["gosx-gpu-driven-pbr-vert", "gosx-gpu-driven-shadow-vert"]) {
    assert.ok(code(name).includes("gdQLoad(in.gdSlot)"), name);
    assert.ok(code(name).includes("array<u32>"), name);
  }
  const instances = harness.fake.state.buffers.find((b) => b.label === "gosx.gpu-driven.instances")!;
  assert.equal(instances.size, 64 * 24, "24 bytes per record, 64-record minimum capacity");
  const writes = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.instances");
  assert.equal(writes.length, 1, "an unchanged revision uploads once");
  assert.equal(writes[0].data.byteLength, 64 * 24, "the staging copy holds 24-byte records (the fake records the whole staging buffer, not the range)");
  // A new revision uploads again, without any CPU read of the matrices.
  crates._quantizedTRS.revision = 2;
  crates._instanceStreamRevision = 2;
  await renderFrames(harness, api, state, 1);
  assert.equal(harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.instances").length, 2);
  const qmeshWrites = harness.fake.state.writeBufferCalls.filter((c) => label(c.buffer) === "gosx.gpu-driven.meshes");
  assert.ok(qmeshWrites.length >= 4, "the mesh rows carry the stream cell, so they are rewritten every frame");
  assert.equal(reads, 0, "no CPU expansion of an owned quantized batch");
});

test("gpu-driven: a quantized stream with mirrored instances or a transform ring draws from matrices", async () => {
  const { harness, api } = await gpuDrivenHarness({});
  const matrices = new Float32Array(transformsFor(30));
  matrices[16] = -matrices[16]; // instance 1 is mirrored
  harness.env.context.__gosx_scene3d_quantized_attach = (entry: InstancedMesh) => { entry.transforms = matrices; };
  const words = new Uint32Array(30 * 5);
  const stream = (mirrored: boolean) => ({ words, count: 30, origin: new Float32Array(3), step: new Float32Array([1, 1, 1]), revision: 1, maxScale: 1, mirrored,
    bounds: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 } });
  const batches = (packed: InstancedMesh["_quantizedTRS"], extra = {}) => {
    const state = sceneState(api, {}, {});
    Object.assign(state.instancedMeshes[0], { _quantizedTRS: packed, _instanceStreamRevision: 1 }, extra);
    return state;
  };
  const bundleOf = (state: InstancedState) => api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 2, z: 20, fov: 60, near: 0.05, far: 200 },
    [], [], [], [], [], {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false).instancedMeshes.filter((m: DrawnBatch) => m.id.startsWith("crates"));

  assert.deepEqual(Array.from(bundleOf(batches(stream(false))), (m: DrawnBatch) => [m.id, m.count, !!m._quantizedTRS]), [["crates", 30, true]],
    "a stream without mirrored instances stays whole and packed");
  assert.deepEqual(Array.from(bundleOf(batches(stream(true))), (m: DrawnBatch) => [m.id, m.count, !!m._quantizedTRS]),
    [["crates", 29, false], ["crates:mirrored", 1, false]], "the two parts draw from matrices");

  const state = batches(stream(false), { transformRing: { consume() {} } });
  await renderFrames(harness, api, state, 4);
  const get = (name: string) => harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + name);
  assert.equal(get("active"), "true");
  assert.equal(get("quantized"), "false", "a transform ring writes matrices, so its batch keeps them");
  harness.renderer.dispose();
});

test("gpu-driven: derivations for quantized records name the same inputs as the float ones", async () => {
  const api = await apiOnly();
  const cull = api.SCENE_GPU_DRIVEN_CULL_Q_WGSL;
  assert.ok(cull.includes("gdInstances : array<u32>") && cull.includes("gdQLoad(i)") && cull.includes("cellOrigin"));
  assert.equal(api.sceneGPUDrivenMeshEligible({ id: "q", _quantizedTRS: { words: new Uint32Array(10), count: 2 } }, 2), true);
  assert.equal(api.sceneGPUDrivenMeshEligible({ id: "q", _quantizedTRS: { words: new Uint32Array(10), count: 2 } }, 3), false);
  assert.equal(api.sceneGPUDrivenQuantizedMesh({ id: "q", parentNode: "ship", _quantizedTRS: { words: new Uint32Array(10), count: 2 } }, 2), false);
});
