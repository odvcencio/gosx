// Work counts for the visibility buffer: meshlet rebuilds, uploaded bytes,
// passes and buffer memory. A regression changes a count, not a timing.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer, gridBundle } from "./scene3d-visbuffer-harness.mts";

const GEOMETRY_BUFFERS = /gosx-gpusecene-(vertex-pool|index-pool|meshlets)$/;

test("unchanged geometry is built into meshlets once and never uploaded again", () => {
  const { render, gpuScene, calls, liveBufferBytes } = loadVisBuffer();
  assert.equal(render(gridBundle(8)).rendered, true);
  assert.equal(gpuScene.extractStats().meshletBuilds, 1);
  const uploads = () => calls.bufferWrites.filter((w) => GEOMETRY_BUFFERS.test(w.label)).length;
  assert.equal(uploads(), 3);
  const memory = liveBufferBytes();

  // The renderer hands over new arrays with the same contents every frame.
  for (let frame = 0; frame < 4; frame++) assert.equal(render(gridBundle(8)).rendered, true);
  assert.equal(gpuScene.extractStats().meshletBuilds, 1, "rebuilt meshlets for unchanged geometry");
  assert.equal(uploads(), 3, "uploaded unchanged geometry");
  assert.equal(liveBufferBytes(), memory, "buffer memory grew on static frames");

  const moved = gridBundle(8);
  moved.worldMeshPositions[1] += 0.5;
  render(moved);
  assert.equal(gpuScene.extractStats().meshletBuilds, 2, "kept meshlets after a vertex moved");
});

test("geometry that changes in place is rebuilt", () => {
  const { render, gpuScene } = loadVisBuffer();
  const bundle = gridBundle(8);
  render(bundle);
  bundle.worldMeshPositions[2] += 0.25;
  render(bundle);
  assert.equal(gpuScene.extractStats().meshletBuilds, 2);
});

const SW_LIMITS = { maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 8 };

// The Hi-Z pyramid takes one pass per level.
const work = (passes: string[]) => passes.filter((label) => !label.includes("hiz-"));

test("hardware alone runs two raster passes, two cull passes and one shading pass", () => {
  const { render, calls } = loadVisBuffer();
  render(gridBundle(8));
  assert.deepEqual(work(calls.passes), [
    "gosx-gpusecene-cull-early", "gosx-visbuffer-raster-early",
    "gosx-gpusecene-cull-late", "gosx-visbuffer-raster-late",
    "gosx-visbuffer-deferred-pbr",
  ]);
  assert.equal(calls.passes.length - work(calls.passes).length, 8);
});

test("software raster adds one compute and one merge pass and holds its buffers", () => {
  const { render, calls, device, liveBufferBytes } = loadVisBuffer();
  assert.deepEqual(device.limits, SW_LIMITS);
  render(gridBundle(8));
  const hardwareOnly = liveBufferBytes();

  const software = { swRaster: true };
  render(gridBundle(8), {}, software);
  assert.deepEqual(work(calls.passes).slice(-3), ["gosx-visbuffer-sw-raster", "gosx-visbuffer-sw-merge", "gosx-visbuffer-deferred-pbr"]);
  assert.equal(work(calls.passes).length, 7);
  // 128 triangles fill two meshlets: 4096 bytes of triangles each, a depth and
  // an ID word per pixel, and the raster parameters.
  assert.equal(liveBufferBytes() - hardwareOnly, 2 * 4096 + 2 * 320 * 180 * 4 + 16);
  const held = liveBufferBytes();
  for (let frame = 0; frame < 3; frame++) render(gridBundle(8), {}, software);
  assert.equal(liveBufferBytes(), held, "software raster buffers were reallocated");

  render(gridBundle(8));
  assert.equal(work(calls.passes).length, 5);
  assert.equal(liveBufferBytes(), hardwareOnly, "software raster buffers outlived the setting");
});

test("a picture too large for the software raster's buffers stays in hardware", () => {
  const { render, calls, device, liveBufferBytes } = loadVisBuffer();
  const software = { swRaster: true }, large = { swRaster: true, samples: 4 };
  const swPasses = () => calls.passes.filter((label) => label.includes("-sw-")).length;
  render(gridBundle(8), {}, { samples: 4 });
  const hardwareOnly = liveBufferBytes();

  // Depth and IDs each take one word per sample of the 320 x 180 picture.
  device.limits.maxStorageBufferBindingSize = 320 * 180 * 4 * 4;
  render(gridBundle(8), {}, large);
  assert.equal(swPasses(), 2);
  device.limits.maxStorageBufferBindingSize -= 4;
  render(gridBundle(8), {}, large);
  assert.equal(swPasses(), 0);
  assert.equal(liveBufferBytes(), hardwareOnly, "the software raster's buffers were kept");
  render(gridBundle(8), {}, software);
  assert.equal(swPasses(), 2, "one sample fits");
});

// The browser hands each mesh its own vertices and no shared world-space pool.
test("every mesh with its own vertices is drawn, not only the first", () => {
  const { gpuScene } = loadVisBuffer();
  const mesh = (id: string) => ({ id, vertices: { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) }, vertexCount: 3, materialIndex: 0 });
  const meshObjects = [mesh("floor"), mesh("ball"), mesh("box")];
  const extracted = gpuScene.extractSceneForVisBuffer({
    bundle: { meshObjects, materials: [{}], worldMeshPositions: new Float32Array(0) }, materials: [{}],
  });
  assert.equal(extracted.uploadInput.instances.length, 3);
  assert.deepEqual([...extracted.fallbackDraws.coveredDraws].map((object: any) => object.id), ["floor", "ball", "box"]);
});

// Three spheres' worth of work: separate meshes with their own immutable vertices.
function threeMeshes() {
  const vertices = [0, 1, 2].map((n) => ({ immutable: true, positions: new Float32Array([n, 0, 0, n + 1, 0, 0, n, 1, 0]) }));
  const object = (n: number, more: any = {}) => ({ id: "mesh" + n, vertices: vertices[n], vertexCount: 3, materialIndex: 0, ...more });
  const bundle = (meshObjects: any[]) => ({ meshObjects, materials: [{ color: "#808080" }, { color: "#ff0000" }], worldMeshPositions: new Float32Array(0), lights: [], environment: {} });
  return { object, bundle };
}

test("hiding, showing and recolouring an object rebuild no meshlets and upload no geometry", () => {
  const { render, gpuScene, calls } = loadVisBuffer();
  const { object, bundle } = threeMeshes();
  const uploads = () => calls.bufferWrites.filter((w) => GEOMETRY_BUFFERS.test(w.label)).length;
  const all = () => bundle([object(0), object(1), object(2)]);
  render(all());
  assert.equal(gpuScene.extractStats().meshletBuilds, 3);
  const uploaded = uploads();

  render(bundle([object(0), object(2)]));
  render(bundle([object(0), object(1, { viewCulled: true }), object(2)]));
  render(all());
  render(bundle([object(0), object(1, { materialIndex: 1 }), object(2)]));
  assert.equal(gpuScene.extractStats().meshletBuilds, 3, "rebuilt meshlets");
  assert.equal(uploads(), uploaded, "uploaded unchanged geometry");
});

test("a change of receiveShadow alone uploads the instances", () => {
  const { render, calls } = loadVisBuffer();
  const { object, bundle } = threeMeshes();
  const writes = () => calls.bufferWrites.filter((w) => w.label.endsWith("instances-materials")).length;
  render(bundle([object(0, { receiveShadow: false })]));
  const before = writes();
  render(bundle([object(0, { receiveShadow: true })]));
  assert.equal(writes(), before + 1, "switching receiveShadow on");
  render(bundle([object(0, { receiveShadow: false })]));
  assert.equal(writes(), before + 2, "switching receiveShadow off");
});

test("the draw mode follows the meshlet count", () => {
  const { render, calls, device } = loadVisBuffer();
  device.features.add("primitive-index");
  device.features.add("indirect-first-instance");
  render(gridBundle(8));
  assert.ok(calls.draws.every((draw) => draw === "drawIndexedIndirect"), calls.draws.join());
  render(gridBundle(100));
  assert.deepEqual(calls.draws, ["drawIndirect", "drawIndirect"], "a large scene draws once per phase");
  render(gridBundle(8));
  assert.ok(calls.draws.every((draw) => draw === "drawIndexedIndirect"), calls.draws.join());
});

test("the meshlet limits of the scene size the meshlets", () => {
  const { gpuScene } = loadVisBuffer();
  const extract = (options: any) => Array.from(gpuScene.extractSceneForVisBuffer({ owner: {}, options, bundle: gridBundle(8), materials: [{}] }).uploadInput.meshlets) as any[];
  assert.deepEqual(extract({}).map((m) => m.triangleCount), [64, 64]);
  assert.deepEqual(extract({ meshletMaxTriangles: 32 }).map((m) => m.triangleCount), [32, 32, 32, 32]);
  assert.ok(extract({ meshletMaxVertices: 16 }).every((m) => m.triangleCount < 32));
});

test("a hundred lights all reach the shading pass", () => {
  const { render, calls, context } = loadVisBuffer();
  context.__gosx_scene3d_api = { sceneWebGPUPackLights() {} };
  const lights = Array.from({ length: 100 }, (_unused, i) => ({ kind: "point", x: i, intensity: 1 }));
  render({ ...gridBundle(8), lights }, {}, { lighting: {} });
  const written = calls.bufferWrites.filter((w) => w.label.endsWith("lightsUniform")).at(-1)!;
  assert.equal(new Uint32Array(written.data.buffer)[0], 100);
});

test("a mesh with more meshlets than one instance holds is split", () => {
  const { gpuScene } = loadVisBuffer();
  const triangles = 1_100_000;
  const mesh = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array(triangles * 3).map((_v, i) => i % 3), immutable: true };
  const result = gpuScene.extractSceneForVisBuffer({ owner: {}, meshes: [mesh], materials: [{}] });
  const counts = Array.from(result.uploadInput.instances, (i: any) => i.meshletCount);
  assert.deepEqual(counts, [16383, Math.ceil(triangles / 64) - 16383]);
});

test("TileClassify shades by material in indirect passes", () => {
  const { render, calls } = loadVisBuffer(["gpu-scene-wgpu.ts", "sw-raster-wgpu.mts", "visbuffer-tile-classify.mts", "visbuffer-wgpu.ts"]);
  render(gridBundle(8), { tileClassify: true });
  assert.deepEqual(calls.passes.slice(-4), ["gosx-visbuffer-deferred-pbr", "gosx-visbuffer-tile-classified-classify",
    "gosx-visbuffer-tile-classified-dispatch-args", "gosx-visbuffer-tile-classified-selena-materials"]);
  render(gridBundle(8));
  assert.equal(calls.passes.at(-1), "gosx-visbuffer-deferred-pbr");
});
