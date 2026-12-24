// The GSD3 cluster hierarchy: what the loader accepts, the instance records it
// makes, and the work a frame hands to the GPU. e2e/scene3d_cluster_hierarchy
// checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";

const FILES = ["gpu-scene-wgpu.ts", "cluster-pages-wgpu.mts", "cluster-hierarchy-wgpu.mts", "cluster-shadows-wgpu.mts", "sw-raster-wgpu.mts", "visbuffer-wgpu.ts"];
const LEAF = 0x80000000;

const CLOSED = 0x80000000;

// hierarchyAsset packs one triangle for each cluster under a root with one leaf
// for each entry of leaves, which says how many clusters it holds. Each leaf has
// a page of its own. The clusters of a leaf were simplified from the next leaf,
// where the error is 1 / its number.
function hierarchyAsset(leaves: number[]): Uint8Array {
  const clusters = leaves.reduce((sum, n) => sum + n, 0), nodes = leaves.length + 1;
  const parts = layoutOf(clusters, nodes, leaves.length);
  const geometry = (count: number) => 3 * 32 + Math.ceil(count * 3 / 2) * 4;
  const bytes = new Uint8Array(parts.geometry + leaves.reduce((sum, n) => sum + geometry(n), 0)), d = new DataView(bytes.buffer);
  [0x33445347, 2, clusters, clusters * 3, nodes, 2, leaves.length, 8, 3 * Math.max(...leaves)].forEach((word, i) => d.setUint32(i * 4, word, true));
  const sphere = (at: number) => d.setFloat32(at + 12, 2, true);
  const node = (i: number, first: number, count: number, error: number, page: number) => {
    const at = parts.nodes + i * 32;
    sphere(at);
    d.setFloat32(at + 16, error, true);
    [first, count, page].forEach((word, k) => d.setUint32(at + 20 + k * 4, word >>> 0, true));
  };
  node(0, 1, leaves.length, 3e38, 0);
  let first = 0, page = parts.geometry;
  leaves.forEach((count, i) => {
    const error = i ? 1 / i : 3e38;
    node(i + 1, first, LEAF | count, error, CLOSED | i);
    [first, count, 3, count * 3].forEach((word, k) => d.setUint32(parts.pages + i * 16 + k * 4, word, true));
    for (let c = first; c < first + count; c++) {
      const at = parts.clusters + c * 48;
      sphere(at);
      d.setUint32(at + 24, c * 3, true);
      d.setUint32(at + 28, (3 << 16) | 1, true);
      d.setFloat32(at + 36, error, true);
      sphere(parts.bounds + c * 16);
      d.setUint32(parts.sources + c * 4, i + 1 < leaves.length ? i + 2 : 0, true);
      [0, 1, 2].forEach((v, k) => d.setUint16(page + 96 + ((c - first) * 3 + k) * 2, v, true));
    }
    d.setFloat32(page + 32, 1, true);
    d.setFloat32(page + 64 + 4, 1, true);
    page += geometry(count);
    first += count;
  });
  return bytes;
}

// Where each part of the file starts.
function layoutOf(clusters: number, nodes: number, pages: number) {
  const bounds = 48 + clusters * 48, tree = bounds + clusters * 16, sources = tree + nodes * 32, table = sources + clusters * 4;
  return { clusters: 48, bounds, nodes: tree, sources, pages: table, geometry: table + pages * 16 };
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
  const at = layoutOf(5, 3, 2);
  const damaged = (change: (d: DataView) => void) => {
    const bytes = hierarchyAsset([2, 3]);
    change(new DataView(bytes.buffer));
    return () => gpuScene.decodeDAG(bytes);
  };
  const word = (offset: number, value: number) => damaged((d) => d.setUint32(offset, value >>> 0, true));
  assert.doesNotThrow(damaged(() => {}));
  assert.throws(word(4, 1), /version 2/);
  assert.throws(word(20, 25), /dimensions/);
  assert.throws(word(20, 3), /tree mismatch/);
  // A node that leads back to the root would keep the GPU busy forever.
  assert.throws(damaged((d) => { d.setUint32(at.nodes + 32 + 20, 0, true); d.setUint32(at.nodes + 32 + 24, 1, true); }), /node 1/);
  assert.throws(word(at.nodes + 64 + 24, LEAF + 4), /node 2/);
  assert.throws(word(at.nodes + 64 + 24, LEAF + 2), /tree mismatch/);
  assert.throws(damaged((d) => d.setFloat32(at.nodes + 12, NaN, true)), /node 0/);
  // Pages: one that is too big, one that skips a cluster, and wrong counts.
  assert.throws(word(28, 2), /page 0/);
  assert.throws(word(at.pages + 16, 3), /page 1/);
  assert.throws(word(at.pages + 16 + 4, 2), /index range/);
  assert.throws(word(at.pages + 16 + 12, 6), /index range/);
  assert.throws(word(at.nodes + 64 + 28, CLOSED), /node 2 is in the wrong page/);
  assert.throws(word(at.nodes + 28, CLOSED), /node 0 is in the wrong page/);
  assert.throws(word(at.sources, 7), /cluster 0/i);
  assert.throws(word(at.sources + 4 * 4, 1), /cluster 4/i);
  assert.throws(damaged((d) => d.setUint16(at.geometry + 96, 3, true)), /vertex index/);
  assert.throws(damaged((d) => d.setFloat32(at.geometry, Infinity, true)), /position/);
  assert.throws(() => gpuScene.decodeDAG(hierarchyAsset([2, 3]).subarray(0, 40)), /Truncated/);
  assert.throws(() => gpuScene.decodeDAG(hierarchyAsset([2, 3]).slice(0, -4)), /Truncated/);
  const long = new Uint8Array(hierarchyAsset([2, 3]).length + 4);
  long.set(hierarchyAsset([2, 3]));
  assert.throws(() => gpuScene.decodeDAG(long), /Excess/);
});

test("a page opens its leaves and hands its clusters' parents their error", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset([1, 2, 3]), at = layoutOf(6, 4, 3);
  let more!: (value?: Uint8Array) => void;
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(new ReadableStream({ start(c) { more = (value) => value ? c.enqueue(value) : c.close(); } })) });
  const owner = {};
  let asked = 0;
  const frame = () => {
    calls.bufferWrites.length = 0;
    const vis = render({}, { dagURL: "/rock.gsd" }, { owner, onDAGReady: () => { asked++; } });
    const writes = calls.bufferWrites.filter((w) => /pool|meshlets|tree/.test(w.label));
    return { rendered: vis.rendered, writes, small: writes.filter((w) => w.data.length === 4).map((w) => [w.label, w.offset]) };
  };
  const send = async (from: number, to: number) => {
    asked = 0;
    more(bytes.slice(from, to));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
    return asked;
  };
  const error = (w: { data: Uint8Array }) => new Float32Array(w.data.buffer)[0];
  const ends = [96 + 8, 96 + 12, 96 + 20].map((_, i, sizes) => at.geometry + sizes.slice(0, i + 1).reduce((a, b) => a + b, 0));
  frame();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await send(0, 7), 0, "a header in two pieces");
  assert.equal(await send(7, at.geometry + 50), 0);
  assert.equal(frame().rendered, false, "nothing can be drawn before the first page");

  assert.equal(await send(at.geometry + 50, ends[0]!), 1);
  const first = frame();
  assert.equal(first.rendered, true);
  assert.deepEqual(first.small, [["gosx-hierarchy-tree", 6 * 16 + 32 + 28]]);
  const tree = first.writes.find((w) => w.label === "gosx-hierarchy-tree" && w.data.length > 4)!;
  assert.equal(new DataView(tree.data.buffer).getUint32(6 * 16 + 64 + 28, true), CLOSED + 1, "the second leaf starts closed");
  assert.ok(first.writes.indexOf(tree) < first.writes.findIndex((w) => w.data.length === 4));
  assert.deepEqual(frame().writes, [], "a still frame sends nothing");

  // Two pages in one piece, and the start of nothing more.
  assert.equal(await send(ends[0]!, ends[2]!), 1);
  const rest = frame();
  assert.deepEqual(rest.small, [
    ["gosx-hierarchy-tree", 6 * 16 + 64 + 28], ["gosx-gpusecene-meshlets", 32],
    ["gosx-hierarchy-tree", 6 * 16 + 96 + 28], ["gosx-gpusecene-meshlets", 48 + 32], ["gosx-gpusecene-meshlets", 2 * 48 + 32],
  ]);
  assert.deepEqual(rest.writes.filter((w) => w.label === "gosx-gpusecene-meshlets").map(error), [1, 0.5, 0.5]);
  // The third page's triangles use the third page's vertices.
  const pools = rest.writes.filter((w) => /pool/.test(w.label));
  assert.deepEqual(pools.map((w) => [w.label.slice(15), w.offset]), [["vertex-pool", 8 * 32], ["index-pool", 9 * 4], ["vertex-pool", 16 * 32], ["index-pool", 18 * 4]]);
  assert.deepEqual(Array.from(new Uint32Array(pools[3]!.data.buffer)), [16, 17, 18, 16, 17, 18, 16, 17, 18]);
});

test("a load that breaks off keeps the detail that arrived", async () => {
  const { render, context } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset([1, 2, 3]), at = layoutOf(6, 4, 3), warnings: string[] = [];
  serve(context, bytes.slice(0, at.geometry + 150));
  context.console = { warn: (...words: unknown[]) => warnings.push(words.join(" ")) };
  const owner = {};
  const frame = () => render({}, { dagURL: "/rock.gsd" }, { owner });
  frame();
  for (let i = 0; i < 100 && !warnings.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(warnings.join(), /Truncated/);
  assert.equal(frame().rendered, true);
});

test("a big asset reaches the GPU over several frames", () => {
  const { gpuScene, render, calls } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset(Array(8).fill(1)));
  const { hierarchy } = input, pageBytes = 65536 * 32;
  hierarchy.roomVertices = 65536;
  hierarchy.pages.forEach((page: any, i: number) => {
    page.vertices = 65536;
    hierarchy.loaded[i] = new Uint8Array(pageBytes + 8);
  });
  let asked = 0, frames = 0, bytes = 0;
  do {
    asked = 0;
    calls.bufferWrites.length = 0;
    render({}, {}, { uploadInput: input, onDAGReady: () => { asked++; } });
    const sent = calls.bufferWrites.filter((w) => /pool/.test(w.label)).reduce((sum, w) => sum + w.data.length, 0);
    assert.ok(sent < 9 * 1024 * 1024, sent + " bytes in one frame");
    assert.equal(calls.draws.length, 2, "the pages that are there are drawn");
    bytes += sent;
    frames++;
  } while (asked);
  assert.equal(frames, 2);
  assert.equal(bytes, 8 * (pageBytes + 3 * 4));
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
