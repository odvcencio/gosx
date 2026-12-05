import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createWebGLRendererForPost, createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.js");

const MARKER = 7.25;
const viewport = { cssWidth: 320, cssHeight: 180, width: 320, height: 180 };
const transforms = [
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1,
];

function vertices(extra) {
  return {
    count: 4,
    positions: [-0.4, 0, 0, 0.4, 0, 0, 0, 1.5, 0, 0, 0, 0.4],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0],
    uvs: [0, 0, 1, 0, 0.5, 1, 0.5, 0.5],
    indices: [0, 1, 2, 1, 3, 2],
    ...extra,
  };
}

function bundleFor(api, verts) {
  const state = api.createSceneState({
    scene: {
      lights: [{ id: "sun", kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 2, castShadow: true }],
      instancedMeshes: [{ id: "custom", kind: "gltf-mesh", count: 2, castShadow: true, receiveShadow: true, color: "#226633", vertices: verts, transforms }],
    },
  }, { tier: "full" });
  return api.createSceneRenderBundle(
    320, 180, "#000000", { x: 0, y: 2, z: 8, fov: 60, near: 0.1, far: 100 },
    [], [], [], [], state.lights, state.environment, 0,
    [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
  );
}

async function webgpuFrames(h, bundle, count, start = 0) {
  for (let i = 0; i < count; i++) {
    // A frame of an unchanged bundle is skipped, so each frame is a new bundle over the same meshes.
    h.renderer.render({ ...bundle, instancedMeshes: [...bundle.instancedMeshes] }, { width: 320, height: 180 }, { nowMS: (start + i) * 16, active: true });
    await flushAsyncWork();
  }
}

const sawMarker = (data) => data && typeof data.length === "number" && Array.prototype.includes.call(data, MARKER);

// The fake device drops the bytes of a buffer created mapped, so keep a reference to them.
function captureMappedBuffers(device) {
  // The default fake device has no async render pipeline creation, which the core pipelines need.
  device.createRenderPipelineAsync = (desc) => Promise.resolve().then(() => device.createRenderPipeline(desc));
  const create = device.createBuffer.bind(device);
  device.createBuffer = (desc) => {
    const buffer = create(desc);
    const range = buffer.getMappedRange;
    if (typeof range === "function") buffer.getMappedRange = (...args) => (buffer._captured = range.apply(buffer, args));
    return buffer;
  };
}
// Bytes the GPU holds for a vertex stream: written after creation, or filled while mapped.
const gpuSawMarker = (fake) => fake.writeBufferCalls.some((c) => sawMarker(c.data)) ||
  fake.buffers.some((b) => b._captured && sawMarker(new Float32Array(b._captured)));

test("WebGPU re-uploads mutable custom geometry that is edited in place", async () => {
  let fake;
  const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device, state) { fake = state; captureMappedBuffers(device); } });
  h.canvas.width = 320; h.canvas.height = 180;
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, vertices());
  const edited = bundle.instancedMeshes[0].vertices.positions;
  await webgpuFrames(h, bundle, 3);
  assert.equal(gpuSawMarker(fake), false);
  edited[0] = MARKER;
  await webgpuFrames(h, bundle, 3, 3);
  assert.ok(gpuSawMarker(fake), "the edited vertex never reached the GPU");
  h.renderer.dispose();
});

test("WebGPU retires the buffers of custom geometry it replaces", async () => {
  let fake;
  const h = await createBoardWebGPUHarness({ fresh: true, configureDevice(device, state) { fake = state; captureMappedBuffers(device); } });
  h.canvas.width = 320; h.canvas.height = 180;
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, vertices({ immutable: true, revision: 1 }));
  const live = () => fake.buffers.filter((b) => !b.destroyed).length;
  await webgpuFrames(h, bundle, 3);
  let frame = 3;
  const replace = async (revision) => {
    const v = bundle.instancedMeshes[0].vertices;
    bundle.instancedMeshes[0].vertices = { ...v, positions: Array.from(v.positions, (x) => x + revision * 0.01), revision };
    await webgpuFrames(h, bundle, 3, frame); frame += 3;
  };
  await replace(2); await replace(3);
  const baseline = live();
  for (let revision = 4; revision < 12; revision++) await replace(revision);
  assert.ok(live() - baseline < 6, `live GPU buffers grew from ${baseline} to ${live()} across 8 replacements`);
  assert.ok(fake.buffers.some((b) => b.destroyed), "replaced geometry was never destroyed");
  h.renderer.dispose();
});

test("WebGL rebuilds mutable custom geometry that is edited in place", () => {
  const h = createWebGLRendererForPost({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const bundle = bundleFor(api, vertices());
  const edited = bundle.instancedMeshes[0].vertices.positions;
  const gl = h.canvas.getContext("webgl2");
  const frame = () => h.renderer.render({ ...bundle, instancedMeshes: [...bundle.instancedMeshes] }, viewport);
  frame(); frame();
  const uploaded = () => Array.from(gl.bufferUploads.values()).some(sawMarker);
  assert.equal(uploaded(), false);
  edited[0] = MARKER;
  frame();
  assert.equal(uploaded(), true, "the edited vertex never reached the GPU");
  h.renderer.dispose();
});
