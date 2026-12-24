// The GSD3 cluster hierarchy: what the loader accepts, the instance records it
// makes, and the work a frame hands to the GPU. e2e/scene3d_cluster_hierarchy
// checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";

const FILES = ["gpu-scene-wgpu.ts", "cluster-hierarchy-wgpu.mts", "cluster-shadows-wgpu.mts", "sw-raster-wgpu.mts", "visbuffer-wgpu.ts"];
const LEAF = 0x80000000;

// hierarchyAsset packs one triangle for each cluster under a root with one
// leaf for each entry of leaves, which says how many clusters it holds.
function hierarchyAsset(leaves: number[]): Uint8Array {
  const clusters = leaves.reduce((sum, n) => sum + n, 0), nodes = leaves.length + 1;
  const indexStart = 48 + 3 * 32, clusterStart = indexStart + clusters * 12;
  const boundsStart = clusterStart + clusters * 48, nodeStart = boundsStart + clusters * 16;
  const bytes = new Uint8Array(nodeStart + nodes * 32), d = new DataView(bytes.buffer);
  [0x33445347, 1, 3, clusters * 3, clusters, nodes, 2, 0].forEach((word, i) => d.setUint32(i * 4, word, true));
  const sphere = (at: number) => d.setFloat32(at + 12, 2, true);
  sphere(32);
  d.setFloat32(48 + 32, 1, true);
  d.setFloat32(48 + 64 + 4, 1, true);
  for (let c = 0; c < clusters; c++) {
    [0, 1, 2].forEach((v, k) => d.setUint32(indexStart + (c * 3 + k) * 4, v, true));
    const at = clusterStart + c * 48;
    sphere(at);
    d.setUint32(at + 24, c * 3, true);
    d.setUint32(at + 28, (3 << 16) | 1, true);
    d.setFloat32(at + 36, 3e38, true);
    sphere(boundsStart + c * 16);
  }
  const node = (i: number, first: number, count: number) => {
    sphere(nodeStart + i * 32);
    d.setFloat32(nodeStart + i * 32 + 16, 3e38, true);
    d.setUint32(nodeStart + i * 32 + 20, first, true);
    d.setUint32(nodeStart + i * 32 + 24, count, true);
  };
  node(0, 1, leaves.length);
  let first = 0;
  leaves.forEach((count, i) => {
    node(i + 1, first, (LEAF | count) >>> 0);
    first += count;
  });
  return bytes;
}

function nodeStart(bytes: Uint8Array): number {
  const d = new DataView(bytes.buffer);
  return bytes.byteLength - d.getUint32(20, true) * 32;
}

test("a hierarchy becomes one instance record with no meshlet list of its own", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset([2, 3]));
  assert.equal(input.meshletCount, 5);
  assert.equal(input.hierarchy.nodes, 3);
  assert.equal(input.hierarchy.depth, 2);
  assert.equal(input.instances.length, 1);
  assert.equal(input.instances[0].rootNode, 1);
  assert.equal(input.instances[0].meshletCount, 0);
});

test("a cluster number that a pixel can't hold gets a record of its own", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset([0x3fff, 10]));
  assert.deepEqual(Array.from(input.instances, (i: any) => [i.firstMeshlet, i.rootNode]), [[0, 1], [0x3fff, 0]]);
  const placed = gpuScene.placeInstances(input, [0, 0, 0, 0, 0, 0, 1, 5, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(placed.instances, (i: any) => i.rootNode), [1, 0, 1, 0]);
  assert.deepEqual(Array.from(placed.instances, (i: any) => i.model[12]), [0, 0, 5, 5]);
});

test("damaged hierarchies are refused", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const damaged = (change: (d: DataView, nodes: number) => void) => {
    const bytes = hierarchyAsset([2, 3]);
    change(new DataView(bytes.buffer), nodeStart(bytes));
    return () => gpuScene.decodeDAG(bytes);
  };
  assert.doesNotThrow(damaged(() => {}));
  assert.throws(damaged((d) => d.setUint32(4, 2, true)), /version 1/);
  assert.throws(damaged((d) => d.setUint32(24, 25, true)), /dimensions/);
  assert.throws(damaged((d) => d.setUint32(24, 3, true)), /tree mismatch/);
  // A node that leads back to the root would keep the GPU busy forever.
  assert.throws(damaged((d, nodes) => { d.setUint32(nodes + 32 + 20, 0, true); d.setUint32(nodes + 32 + 24, 1, true); }), /node 1/);
  assert.throws(damaged((d, nodes) => d.setUint32(nodes + 64 + 24, LEAF + 4, true)), /node 2/);
  assert.throws(damaged((d, nodes) => d.setUint32(nodes + 64 + 24, LEAF + 2, true)), /tree mismatch/);
  assert.throws(damaged((d, nodes) => d.setFloat32(nodes + 12, NaN, true)), /node 0/);
  assert.throws(() => gpuScene.decodeDAG(hierarchyAsset([2, 3]).subarray(0, 40)), /Truncated/);
  assert.throws(() => gpuScene.decodeDAG(hierarchyAsset([2, 3]).slice(0, -4)), /length/);
});

test("placements turn like scene.Euler: about X, then Y, then Z", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset([1]));
  const quarter = Math.PI / 2;
  const { model } = gpuScene.placeInstances(input, [1, 2, 3, quarter, quarter, 0, 2]).instances[0];
  // Y goes to Z about X, then to X about Y.
  assert.deepEqual(Array.from(model.subarray(4, 8), (v: any) => Math.round(v)), [2, 0, 0, 0]);
  assert.deepEqual(Array.from(model.subarray(12)), [1, 2, 3, 1]);
});

test("thousands of copies are uploaded once and drawn with two draw calls", () => {
  const { gpuScene, render, calls, liveBufferBytes } = loadVisBuffer(FILES);
  const placements = Array.from({ length: 5000 }, (_, i) => [i, 0, 0, 0, 0, 0, 1]).flat();
  const uploadInput = gpuScene.placeInstances(gpuScene.decodeDAG(hierarchyAsset([2, 3])), placements);
  assert.equal(render({}, {}, { uploadInput }).rendered, true);
  assert.deepEqual(calls.draws, ["drawIndirect", "drawIndirect"]);
  const memory = liveBufferBytes();
  calls.bufferWrites.length = 0;
  assert.equal(render({}, {}, { uploadInput }).rendered, true);
  const scene = calls.bufferWrites.map((w) => w.label).filter((label) => /pool|meshlets|instances|tree/.test(label));
  assert.deepEqual(scene, [], "a still frame uploaded the scene again");
  assert.equal(liveBufferBytes(), memory);
});

test("the walk's buffers go when the scene has no hierarchy any more", () => {
  const { gpuScene, render, calls } = loadVisBuffer(FILES);
  const walk = () => calls.buffers.filter((b) => b.label.startsWith("gosx-hierarchy-") && !b.destroyed).length;
  render({}, {}, { uploadInput: gpuScene.decodeDAG(hierarchyAsset([2])) });
  assert.equal(walk(), 6);
  render({}, {}, { uploadInput: { ...gpuScene.decodeDAG(hierarchyAsset([2])), hierarchy: undefined, geometryHash: "flat" } });
  assert.equal(walk(), 0);
});

// shadowSlot is a light's shadow map as the renderer keeps it, with one ortho
// matrix for each cascade.
function shadowSlot(name: string, scales: number[]) {
  return { size: 512, layerViews: scales.map((_, i) => name + i),
    cascades: scales.map((s) => ({ lightMatrix: new Float32Array([s, 0, 0, 0, 0, 0, -0.01, 0, 0, s, 0, 0, 0, 0, 0.5, 1]) })) };
}

test("the copies are added to every cascade of every light's shadow map", () => {
  const { gpuScene, render, calls, device } = loadVisBuffer(FILES);
  const uploadInput = gpuScene.placeInstances(gpuScene.decodeDAG(hierarchyAsset([2, 3])), [0, 0, 0, 0, 0, 0, 1, 5, 0, 0, 0, 0, 0, 1]);
  const uniform = () => device.createBuffer({ label: "renderer", size: 4096, usage: 64 });
  const lighting = { frameUniforms: uniform(), envUniforms: uniform(), fogUniforms: uniform(), shadowUniforms: uniform(), shadowViews: [{}, {}],
    sampler: {}, shadowWGSL: "fn wgpuShadow() {}", shadowMaps: [shadowSlot("sun", [0.2, 0.1]), null, shadowSlot("spot", [0.05])] };
  const shadowPasses = () => calls.passes.filter((label) => label.startsWith("gosx-cluster-shadow"));

  assert.equal(render({}, {}, { uploadInput, lighting }).rendered, true);
  assert.deepEqual(shadowPasses(), [], "copies cast shadows only when asked to");

  calls.bufferWrites.length = 0;
  assert.equal(render({}, { castShadow: true }, { uploadInput, lighting }).rendered, true);
  assert.deepEqual(shadowPasses(), Array(3).fill(["gosx-cluster-shadow-cull", "gosx-cluster-shadow"]).flat());
  // The maps already hold the renderer's own casters.
  assert.deepEqual(calls.depthTargets.filter((t) => typeof t.view === "string").map((t) => [t.view, t.depthLoadOp]),
    [["sun0", "load"], ["sun1", "load"], ["spot0", "load"]]);
  assert.ok(calls.passes.lastIndexOf("gosx-cluster-shadow") < calls.passes.findIndex((label) => label.endsWith("cascade-shadow")), "the copies must read their own shadows");
  const views = calls.bufferWrites.filter((w) => w.label === "gosx-cluster-shadow-view").map((w) => new Float32Array(w.data.buffer));
  assert.deepEqual(views.map((v) => Math.fround(v[0]!)), [0.2, 0.1, 0.05].map(Math.fround));
  // One texel of each map: 512 texels show 2 / scale units.
  views.forEach((v, i) => assert.ok(Math.abs(v[62]! * -256 * [0.2, 0.1, 0.05][i]! - 1) < 1e-5));
});

test("a map's rays start at its light", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  // A sun straight above: depth grows as y falls.
  const [x, y, z] = gpuScene.lightEye(shadowSlot("sun", [0.2]).cascades[0]!.lightMatrix);
  assert.ok(y > 1e11 && Math.abs(x / y) < 1e-9 && Math.abs(z / y) < 1e-9);
  // A spot light at (3, 4, 5) that looks along -Z, with depth from 0 to 1.
  const f = 1.7, near = 0.1, far = 50, a = far / (near - far), b = near * a;
  const spot = [f, 0, 0, 0, 0, f, 0, 0, 0, 0, a, -1, -3 * f, -4 * f, -5 * a + b, 5];
  gpuScene.lightEye(spot).forEach((v: number, i: number) => assert.ok(Math.abs(v - [3, 4, 5][i]!) < 1e-9));
});

test("shadows fall on the copies when asked to", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset([1]));
  const flags = (placements?: number[], receives?: boolean) => Array.from(gpuScene.placeInstances(input, placements, receives).instances, (i: any) => i.flags);
  assert.deepEqual(flags([0, 0, 0, 0, 0, 0, 1]), [0]);
  assert.deepEqual(flags([0, 0, 0, 0, 0, 0, 1], true), [0x80000000]);
  assert.deepEqual(flags(undefined, true), [0x80000000]);
});

function serve(context: any, bytes: Uint8Array) {
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(bytes.buffer as ArrayBuffer) });
}

test("the renderer learns how far the copies reach and draws once more", async () => {
  const { render, context } = loadVisBuffer(FILES);
  serve(context, hierarchyAsset([2, 3]));
  const owner: any = { drawState: {} };
  let asked = 0;
  const frame = (options: any) => render({}, { dagURL: "/rock.gsd", placements, ...options }, { owner, onDAGReady: () => { asked++; } });
  const placements = [0, 0, 0, 0, 0, 0, 1, 10, 0, -4, 0, 0, 0, 2];
  frame({ castShadow: true });
  for (let i = 0; i < 100 && !asked; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(asked, 1);
  frame({ castShadow: true });
  assert.equal(asked, 2);
  const box = owner.drawState.meshletBounds;
  // The clusters are spheres of radius 2, in a box whose own sphere has radius 2√3.
  const r = 2 * Math.sqrt(3);
  assert.deepEqual([box.minX, box.maxX, box.minY, box.maxZ].map((v) => v.toFixed(4)), [-r, 10 + 2 * r, -2 * r, r].map((v) => v.toFixed(4)));
  frame({ castShadow: true });
  assert.equal(asked, 2, "a still scene must not draw forever");
  frame({ castShadow: true, placements: [] });
  assert.equal(owner.drawState.meshletBounds, null, "no copies reach nowhere");
  frame({ castShadow: true });
  frame({});
  assert.equal(owner.drawState.meshletBounds, null);
  frame({ castShadow: true });
  context.__gosx_scene3d_visbuffer_wgpu_api.dispose(owner);
  assert.equal(owner.drawState.meshletBounds, null);
});

test("an empty list of placements draws nothing, and no list draws the mesh once", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  serve(context, hierarchyAsset([2, 3]));
  const owner = {};
  let loaded = false;
  const frame = (placements?: number[] | null) => render({}, { dagURL: "/rock.gsd", placements }, { owner, onDAGReady: () => { loaded = true; } });
  frame();
  for (let i = 0; i < 100 && !loaded; i++) await new Promise((r) => setTimeout(r, 5));
  const copy = [4, 0, 0, 0, 0, 0, 1];
  for (const [placements, drawn] of [[undefined, true], [copy, true], [[], false], [null, true], [[], false], [copy, true]] as const) {
    const vis = frame(placements as number[] | undefined);
    assert.equal(vis.rendered, drawn, JSON.stringify(placements));
    assert.equal(vis.ok, true);
    assert.equal(calls.draws.length > 0, drawn);
  }
});
