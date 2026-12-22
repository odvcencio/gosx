// Dense instance batches: the cull update and the draw must agree, and a moving
// camera must not walk the instances on the CPU.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { boot, submit, frame, harness } from "./scene3d-webgpu-probe-harness.mts";

const COUNT = 4096;

function grid(h: any, options: { castShadow?: boolean; revision?: number } = {}) {
  // The renderer's realm has its own Float32Array, and it checks for that one.
  const transforms = new (vm.runInContext("Float32Array", h.env.context))(COUNT * 16);
  for (let i = 0; i < COUNT; i++) {
    const base = i * 16;
    transforms[base] = transforms[base + 5] = transforms[base + 10] = transforms[base + 15] = 1;
    transforms[base + 12] = (i % 64) * 0.01 - 0.32;
    transforms[base + 13] = Math.floor(i / 64) * 0.01 - 0.32;
  }
  const api = h.env.context.__gosx_scene3d_api;
  const state = api.createSceneState({ scene: {
    objects: [{ id: "floor", kind: "box", width: 4, height: 0.2, depth: 4, y: -1, color: "#909090", wireframe: false, receiveShadow: true }],
    instancedMeshes: [{ id: "grid", count: COUNT, kind: "box", width: 0.005, height: 0.005, depth: 0.005, transforms: Array.from(transforms), color: "#90b0d0", castShadow: Boolean(options.castShadow) }],
  } }, { tier: "full" });
  const rows = api.sceneStateInstancedMeshesWithMaterials(state);
  Object.assign(rows[0], { transforms, _instanceStreamBuffer: transforms, _instanceStreamRevision: options.revision ?? 1 });
  const bundle = api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 6, fov: 60, near: 0.05, far: 128 },
    api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], rows, [], [], [], 0, false);
  if (options.castShadow) bundle.lights = [{ kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: "#ffffff" }];
  return bundle;
}

const isCull = (pass: any) => pass.descriptor?.label === "gosx-instanced-cull";

// The counts of one submitted frame.
async function measure(h: any, bundle: any, meta: any = {}) {
  const passes = h.fake.state.renderPasses.length, computes = h.fake.state.computePasses.length;
  const writes = h.fake.state.writeBufferCalls.length, pipelines = h.fake.state.renderPipelines.length + h.fake.state.computePipelines.length;
  await submit(h, bundle, meta);
  const drawn = h.fake.state.renderPasses.slice(passes);
  return {
    cullPasses: h.fake.state.computePasses.slice(computes).filter(isCull).length,
    draws: drawn.reduce((n: number, p: any) => n + p.draws.length + p.drawIndexeds.length, 0),
    indirect: drawn.reduce((n: number, p: any) => n + p.drawIndirects.length + p.drawIndexedIndirects.length, 0),
    bytes: h.fake.state.writeBufferCalls.slice(writes).reduce((n: number, call: any) => n + call.data.byteLength, 0),
    compiled: h.fake.state.renderPipelines.length + h.fake.state.computePipelines.length - pipelines,
  };
}

test("a shadowed 4,096-instance batch culls on the GPU and draws the result", async () => {
  const h = await boot();
  try {
    const bundle = grid(h, { castShadow: true });
    await submit(h, bundle);
    const next = await measure(h, bundle);
    assert.ok(next.indirect >= 1, "the batch draws from the culled arguments");
    // The cull system wrote those arguments: it dispatched at least once.
    assert.ok(h.fake.state.computePasses.some(isCull), "the cull update ran");
  } finally { h.renderer.dispose(); }
});

test("a moving camera scans no instance of a batch with an unchanged revision", async () => {
  let scanned = 0;
  const h = await boot({ probes: {
    sceneInstanceColumnScale: () => { scanned++; },
    sceneInstanceTransformFingerprint: (_transforms, count) => { scanned += count; },
  } });
  try {
    const bundle = grid(h);
    const first = await measure(h, bundle);
    assert.ok(first.draws >= 1);
    // A new cull system names its stream on the first two frames; the box follows.
    await measure(h, bundle);
    await measure(h, bundle);
    assert.equal(scanned, COUNT, "one scan builds the box");
    scanned = 0;
    let steady: any;
    for (let i = 1; i <= 5; i++) {
      bundle.camera = { ...bundle.camera, x: i * 0.01 };
      steady = await measure(h, bundle);
      assert.equal(scanned, 0, `instances scanned on frame ${i}`);
      assert.equal(steady.cullPasses, 0, "all instances are inside, so none is culled");
      assert.equal(steady.compiled, 0, "no pipeline compiles while the camera moves");
    }
    assert.equal(steady.draws, 2, "one draw for the floor and one for the batch");
    assert.ok(steady.bytes <= 1024, `${steady.bytes} bytes uploaded while the camera moves`);
  } finally { h.renderer.dispose(); }
});

test("a batch that changed this frame is culled on the GPU without a CPU scan", async () => {
  let scanned = 0;
  const h = await boot({ probes: { sceneInstanceColumnScale: () => { scanned++; } } });
  try {
    const bundle = grid(h);
    await submit(h, bundle);
    for (let revision = 2; revision <= 4; revision++) {
      bundle.instancedMeshes[0]._instanceStreamRevision = revision;
      const moved = await measure(h, bundle);
      assert.equal(scanned, 0);
      assert.equal(moved.cullPasses, 1);
      assert.ok(moved.indirect >= 1);
    }
  } finally { h.renderer.dispose(); }
});

test("a batch partly outside the view stays on the GPU cull", async () => {
  const h = await boot();
  try {
    const bundle = grid(h);
    bundle.instancedMeshes[0].transforms[12] = 500;
    for (let i = 0; i < 3; i++) await submit(h, bundle);
    bundle.camera = { ...bundle.camera, x: 0.05 };
    const next = await measure(h, bundle);
    assert.equal(next.cullPasses, 1);
    assert.ok(next.indirect >= 1);
  } finally { h.renderer.dispose(); }
});

// Batched objects arrive already culled by view, and their count changes as
// the camera turns. A GPU cull system per count would be rebuilt every frame.
test("a turning camera over batched objects builds no cull system", async () => {
  let built = 0;
  const h = await boot({ configureDevice(device: any) {
    const create = device.createComputePipelineAsync.bind(device);
    device.createComputePipelineAsync = (desc: any) => { if (desc.compute?.entryPoint === "cullMatrices") built++; return create(desc); };
  } });
  try {
    const api = h.env.context.__gosx_scene3d_api, objects: any[] = [];
    for (let x = 0; x < 50; x++) for (let z = 0; z < 20; z++) objects.push({ id: `house-${x}-${z}`, kind: "box", width: 1, height: 1.5, depth: 1, x: (x - 25) * 2, y: 0, z: -z * 2, color: "#909090", wireframe: false });
    const state = api.createSceneState({ scene: { objects } }, null);
    const counts = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const bundle = api.createSceneRenderBundle(1280, 720, "#000", { x: 0, y: 3, z: 6, fov: 60, near: 0.05, far: 200, rotationY: i * 0.05 },
        api.sceneStateObjects(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true }, state);
      for (const mesh of bundle.instancedMeshes) if (!mesh.viewCulled) counts.add(mesh.count);
      await frame(h, bundle);
    }
    assert.ok(counts.size > 3, "the batch in view changes size: " + [...counts].join());
    assert.equal(built, 0);
  } finally { h.renderer.dispose(); }
});
