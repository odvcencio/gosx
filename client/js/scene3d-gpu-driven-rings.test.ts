"use strict";

// Transform rings of GPU-driven batches: who owns them, when they draw, and
// what turning a batch off releases.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { harness, rejected, H, readBuilt } = require("./gpu-driven-strict-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;
type GPUDrivenBundle = import("./gpu-driven-strict-harness.ts").GPUDrivenBundle;
type GPUDrivenMesh = import("./gpu-driven-strict-harness.ts").GPUDrivenMesh;
type StrictHarness = Awaited<ReturnType<typeof harness>>;
type TransformRing = import("../runtime/scene3d/sab-transform-ring.mts").SABTransformRing;

const identity = (x = 0, y = 0, z = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const loadBridge = () => import(path.join(__dirname, "../runtime/scene3d/gpu-driven-bridge.ts"));

// controlled is a strict harness with the bridge installed, as the chunk would be.
async function controlled() {
  const m = await harness({}), bridge = await loadBridge();
  m.h.env.context.__gosx_scene3d_gpu_driven_api = { renderGPUDrivenFrame: bridge.renderGPUDrivenFrame, disposeGPUDriven: bridge.disposeGPUDriven };
  return { m, bridge };
}
const setting = (batches: object[]) => (b: GPUDrivenBundle) => { b.environment = Object.assign({}, b.environment, { gpuDriven: { enabled: true, batches } }); };
async function run(m: StrictHarness, batches: GPUDrivenMesh[], n: number, patch?: (b: GPUDrivenBundle) => void) {
  for (let i = 0; i < n; i++) assert.deepEqual(rejected(await m.frame(batches, patch)), []);
}
function publish(ring: TransformRing, count: number, x: number) {
  const write = ring.acquireWriteSlot();
  for (let i = 0; i < count; i++) write.writeMat4(i, identity(i + x, 2));
  write.publish();
}

// mounted is a whole page with a still scene: nothing asks for a frame.
async function mounted(batches: object[]) {
  const mount = new H.FakeElement("div", null);
  mount.id = "scene-rings";
  const fake = H.makeFakeGPUDevice({ renderBundles: true }), uploads: (string | undefined)[] = [];
  checkGPUBindings(fake.device);
  const createBuffer = fake.device.createBuffer;
  fake.device.createBuffer = function (desc) { const made = createBuffer.call(this, desc); made.label = desc?.label; return made; };
  const write = fake.device.queue.writeBuffer;
  fake.device.queue.writeBuffer = function (buffer, ...rest) { uploads.push(buffer.label); return write.call(this, buffer, ...rest); };
  const chunks: Record<string, FetchRoute> = {};
  for (const name of ["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-compute", "scene3d-webgl", "scene3d-postfx-webgl", "scene3d-gpu-driven", "scene3d-gpu-driven-host"]) {
    chunks[`/gosx/bootstrap-feature-${name}.js`] = { text: readBuilt(`bootstrap-feature-${name}.js`) };
  }
  const transforms: number[] = [];
  for (let i = 0; i < 4; i++) transforms.push(...identity(i - 1.5));
  const env = H.createContext({ elements: [mount], enableWebGPU: true, enableWebGL2: true,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => fake.device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({ __kind: "canvasTextureView" }) }) }),
    fetchRoutes: chunks,
    manifest: H.scene3dWebGLSplitManifest("scene-rings", { preferWebGPU: true, autoRotate: false, camera: { x: 0, y: 1.5, z: 6, fov: 60, near: 0.05, far: 200 },
      scene: { gpuDriven: { shadowCulling: true }, environment: { gpuDriven: { enabled: true, batches } },
        backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] },
        instancedMeshes: [{ id: "crates", kind: "box", width: 0.5, height: 0.5, depth: 0.5, count: 4, transforms, color: "#c04040" }] } }) });
  env.context.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
  env.context.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  env.context.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const raf = H.installManualRAF(env.context);
  H.runScript(H.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  H.runScript(H.bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  H.runScript(readBuilt("bootstrap-feature-scene3d-compute.js"), env.context, "compute.js");
  H.runScript(readBuilt("bootstrap-feature-scene3d-gpu-driven.js"), env.context, "gpu-driven.js");
  H.runScript(readBuilt("bootstrap-feature-scene3d-gpu-driven-host.js"), env.context, "gpu-driven-host.js");
  await H.flushAsyncWork(); await H.flushSceneInitialFrameBoundary(raf); await H.flushAsyncWork();
  let now = 0;
  const spin = async (n: number) => { for (let i = 0; i < n; i++) { raf.flush(now += 16); await H.flushAsyncWork(); } };
  await spin(60);
  return { env, mount, spin, uploads };
}

test("a still scene draws what a ring publishes", async () => {
  const m = await mounted([{ name: "crates", sabTransformRing: true, maxInstances: 4 }]);
  const ring = m.env.context.__gosx_scene3d_gpu_driven_api.transformRing("crates");
  assert.ok(ring, "the batch has a ring");
  for (const x of [1, 2]) {
    m.uploads.length = 0;
    publish(ring, 4, x);
    await m.spin(30);
    assert.ok(m.uploads.includes("gosx.gpu-driven.instances"), "publish " + x + " reached the GPU");
  }
});

test("scenes with a batch of the same name have their own rings", async () => {
  const a = await controlled(), b = await controlled(), bridge = a.bridge;
  const config = setting([{ name: "crates", sabTransformRing: true, maxInstances: 4 }]);
  const A = a.m.batch("crates", 4), B = b.m.batch("crates", 4);
  for (let i = 0; i < 14; i++) { await run(a.m, [A], 1, config); await run(b.m, [B], 1, config); }
  const ringA = bridge.transformRing("crates", a.m.h.mount), ringB = bridge.transformRing("crates", b.m.h.mount);
  assert.ok(ringA && ringB && ringA !== ringB, "one ring per scene");
  assert.equal(bridge.transformRing("crates"), null, "the name alone does not choose a scene");
  publish(ringA, 4, 50);
  for (let i = 0; i < 3; i++) { await run(b.m, [B], 1, config); await run(a.m, [A], 1, config); }
  assert.deepEqual([A.transforms[12], B.transforms[12]], [50, 0]);
  bridge.disposeGPUDriven({});
});

test("a batch that grows keeps its ring", async () => {
  const { m, bridge } = await controlled();
  const config = setting([{ name: "crates", sabTransformRing: true }]);
  await run(m, [m.batch("crates", 4)], 14, config);
  const before = bridge.transformRing("crates", m.h.mount);
  assert.ok(before, "the batch has a ring");
  await run(m, [m.batch("crates", 40)], 4, config);
  assert.equal(bridge.transformRing("crates", m.h.mount), before);
});

test("a parented batch stays where the ring put it", async () => {
  const { m, bridge } = await controlled(), api = m.api;
  const hull = api.normalizeSceneObject({ id: "ship/hull", kind: "cube", size: 0.2 }, 0);
  Object.assign(hull, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, parentMatrix: m.floats(identity(0, 1, 0)), static: false });
  const mesh = api.normalizeSceneInstancedMeshEntry({ id: "windows", count: 2, kind: "box", size: 0.5, color: "#c04040", parentNode: "ship", transforms: [...identity(-1), ...identity(1)] }, 0, null);
  const frame = async () => {
    const b = api.createSceneRenderBundle(64, 64, "#000000", m.camera(), [hull], [], [], [], [], {}, 0, [], [mesh], [], [], [], 0, false, {});
    b.gpuDriven = { occlusion: false, shadowCulling: true };
    setting([{ name: "windows", sabTransformRing: true, maxInstances: 2 }])(b);
    assert.deepEqual(rejected(await m.show(b)), []);
    return [b.instancedMeshes[0].transforms[12], b.instancedMeshes[0].transforms[13]];
  };
  for (let i = 0; i < 8; i++) await frame();
  const ring = bridge.transformRing("windows", m.h.mount);
  assert.ok(ring, "the batch has a ring");
  const write = ring.acquireWriteSlot();
  write.writeMat4(0, identity(5));
  write.publish();
  const places = [];
  for (let i = 0; i < 4; i++) places.push(await frame());
  // The published place is in the parent's space, one unit below the world.
  assert.deepEqual(places, [[5, 1], [5, 1], [5, 1], [5, 1]]);
});

const controllerBuffers = (m: StrictHarness) => m.buffers.filter((b) => !b.destroyed && /^gosx\.gpu-driven\.(lod|light)/.test(b.label || ""));

test("turning batches, or their rings, off releases them", async () => {
  const { m, bridge } = await controlled();
  const one = m.batch("one", 40), two = m.batch("two", 40);
  const sorted = (name: string, ring = true) => ({ name, sortByDepth: true, sabTransformRing: ring, maxInstances: 40 });
  await run(m, [one, two], 14, setting([sorted("one"), sorted("two")]));
  const both = controllerBuffers(m).length, ringOne = bridge.transformRing("one", m.h.mount), ringTwo = bridge.transformRing("two", m.h.mount);
  assert.ok(both > 0 && ringOne && ringTwo);
  // "one" leaves the list; "two" keeps its levels but gives up its ring.
  await run(m, [one, two], 6, setting([sorted("two", false)]));
  assert.ok(controllerBuffers(m).length < both, "buffers of the removed batch are freed");
  assert.equal(bridge.transformRing("one", m.h.mount), null);
  assert.equal(bridge.transformRing("two", m.h.mount), null);
  publish(ringOne, 1, 77);
  publish(ringTwo, 1, 88);
  await run(m, [one, two], 3, setting([sorted("two", false)]));
  assert.deepEqual([one.transforms[12], two.transforms[12]], [0, 0], "a detached ring moves nothing");
});

test("turning the whole setting off releases every controller buffer and ring", async () => {
  const { m, bridge } = await controlled();
  const one = m.batch("one", 40);
  await run(m, [one], 14, setting([{ name: "one", sortByDepth: true, sabTransformRing: true, maxInstances: 40 }]));
  const ring = bridge.transformRing("one", m.h.mount);
  assert.ok(ring && controllerBuffers(m).length > 0);
  await run(m, [one], 4);
  assert.deepEqual(controllerBuffers(m).map((b) => b.label), []);
  publish(ring, 1, 77);
  await run(m, [one], 3);
  assert.equal(one.transforms[12], 0);
});
