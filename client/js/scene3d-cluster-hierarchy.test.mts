// The GSD3 cluster hierarchy: what the loader accepts, the instance records it
// makes, and the work a frame hands to the GPU. e2e/scene3d_cluster_hierarchy
// checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";

const FILES = ["gpu-scene-wgpu.ts", "cluster-hierarchy-wgpu.mts", "sw-raster-wgpu.mts", "visbuffer-wgpu.ts"];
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
  assert.equal(walk(), 5);
  render({}, {}, { uploadInput: { ...gpuScene.decodeDAG(hierarchyAsset([2])), hierarchy: undefined, geometryHash: "flat" } });
  assert.equal(walk(), 0);
});

test("an empty list of placements draws nothing, and no list draws the mesh once", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset([2, 3]);
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(bytes.buffer as ArrayBuffer) });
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
