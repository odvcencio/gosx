// The GSD3 cluster hierarchy: what the loader accepts, the instance records it
// makes, and the work a frame hands to the GPU. e2e/scene3d_cluster_hierarchy
// checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";
import { add, hierarchyAsset, layoutOf, treeLevels } from "./scene3d-hierarchy-asset.mts";
import type { HierarchyPage } from "../runtime/scene3d/cluster-pages-wgpu.mts";
import type { Bounds } from "../runtime/scene3d/cluster-shadows-wgpu.mts";

const FILES = ["residency.ts", "gpu-scene-wgpu.ts", "cluster-pages-wgpu.mts", "cluster-hierarchy-wgpu.mts", "cluster-material-tiles-wgpu.mts", "cluster-material-wgpu.mts", "cluster-residency-wgpu.mts", "cluster-shadows-wgpu.mts", "sw-raster-wgpu.mts", "visbuffer-wgpu.ts"];

const LEAF = 0x80000000, CLOSED = 0x80000000;

// What these tests read of a GPUSceneInstanceInput in gpu-scene-wgpu.ts.
interface InstanceRecord { model: ArrayLike<number>; firstMeshlet: number; rootNode?: number; flags?: number }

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
  assert.deepEqual(Array.from(input.instances, (i: InstanceRecord) => [i.firstMeshlet, i.rootNode]), [[0, 1], [0x3fff, 0]]);
  const placed = gpuScene.placeInstances(input, [0, 0, 0, 0, 0, 0, 1, 5, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(placed.instances, (i: InstanceRecord) => i.rootNode), [1, 0, 1, 0]);
  assert.deepEqual(Array.from(placed.instances, (i: InstanceRecord) => i.model[12]), [0, 0, 5, 5]);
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
  assert.throws(word(4, 1), /version 3/);
  // A later format may need what this page doesn't know, and would show holes.
  assert.throws(word(4, 4), /needs a newer GoSX than the page has \(version 4\)/);
  assert.throws(word(36, 4), /needs a newer GoSX than the page has \(feature 0x4\)/);
  assert.throws(word(36, 0x80000003), /needs a newer GoSX than the page has \(feature 0x80000000\)/);
  assert.doesNotThrow(word(36, 3));
  assert.throws(word(20, 25), /dimensions/);
  assert.throws(word(20, 3), /tree mismatch/);
  // Each page alone would fit into a buffer, but not the two together.
  assert.throws(word(32, 134217728 / 8 + 1), /dimensions/);
  // A node that leads back to the root would keep the GPU busy forever.
  assert.throws(damaged((d) => { d.setUint32(at.nodes + 32 + 20, 0, true); d.setUint32(at.nodes + 32 + 24, 1, true); }), /node 1/);
  assert.throws(word(at.nodes + 64 + 24, LEAF + 4), /node 2/);
  assert.throws(word(at.nodes + 64 + 24, LEAF + 2), /tree mismatch/);
  assert.throws(damaged((d) => d.setFloat32(at.nodes + 12, NaN, true)), /node 0/);
  assert.throws(damaged((d) => d.setFloat32(at.bounds + 3 * 16 + 4, NaN, true)), /bounds of cluster 3/);
  // A leaf that has no coarser version, or a node above it, must never be left
  // out for a small error. One that has must not be drawn together with it.
  assert.throws(damaged((d) => d.setFloat32(at.nodes + 32 + 16, 0.5, true)), /node 1 has the wrong error/);
  assert.throws(damaged((d) => d.setFloat32(at.nodes + 64 + 16, 3.4028234663852886e38, true)), /node 2 has the wrong error/);
  assert.throws(damaged((d) => d.setFloat32(at.nodes + 16, 0.5, true)), /node 0 has a smaller error than node 1/);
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
});

// The file with what a later GoSX may add for pages that know it: two words of
// the header, and more after the last page.
function extended(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length + 5000).fill(0xff);
  out.set(bytes);
  return out.fill(0xff, 40, 48);
}

test("a page ignores what a file has for a later GoSX", async () => {
  const { gpuScene, render, context } = loadVisBuffer(FILES);
  const plain = gpuScene.decodeDAG(hierarchyAsset([2, 3])), long = gpuScene.decodeDAG(extended(hierarchyAsset([2, 3])));
  const data = ({ hierarchy }: typeof plain) => JSON.stringify([hierarchy.pages, hierarchy.loaded.map((page: Uint8Array) => [...page]), [...hierarchy.tree], [...hierarchy.meshlets]]);
  assert.equal(data(long), data(plain));

  const warnings: string[] = [], owner = {};
  serve(context, extended(hierarchyAsset([2, 3])));
  context.console = { warn: (...words: unknown[]) => warnings.push(words.join(" ")) };
  let rendered = false;
  for (let i = 0; i < 100 && !rendered; i++) {
    rendered = render({}, { dagURL: "/rock.gsd" }, { owner }).rendered as boolean;
    await rest();
  }
  assert.equal(rendered, true);
  assert.deepEqual(warnings, []);
});

// Lets everything that has been started finish.
async function rest(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test("a page opens its leaves and hands its clusters' parents their error", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset([1, 2, 3]), at = layoutOf(6, 4, 3);
  let more!: (value?: Uint8Array) => void;
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(new ReadableStream({ start(c) { more = (value) => value ? c.enqueue(value) : c.close(); } })) });
  const owner = {};
  let asked = 0, rendered = false;
  // frames draws until nothing asks for a new frame, and returns what was sent.
  const frames = async () => {
    calls.bufferWrites.length = 0;
    do {
      asked = 0;
      rendered = render({}, { dagURL: "/rock.gsd" }, { owner, onDAGReady: () => { asked++; } }).rendered as boolean;
      await rest();
    } while (asked);
    return calls.bufferWrites.filter((w) => /pool|meshlets|tree/.test(w.label)).map((w) => ({ ...w, label: w.label.replace(/^gosx-(hierarchy|gpusecene)-/, "") }));
  };
  const send = async (from: number, to: number) => {
    asked = 0;
    more(bytes.slice(from, to));
    await rest();
    return asked;
  };
  type Sent = Awaited<ReturnType<typeof frames>>;
  const small = (writes: Sent) => writes.filter((w) => w.data.length === 4).map((w) => [w.label, w.offset]);
  const ends = [96 + 8, 96 + 12, 96 + 20].map((_, i, sizes) => at.geometry + add(sizes.slice(0, i + 1)));
  await frames();
  assert.equal(await send(0, 7), 0, "a header in two pieces");
  assert.equal(await send(7, at.geometry + 50), 0);
  await frames();
  assert.equal(rendered, false, "nothing can be drawn before the first page");

  assert.equal(await send(at.geometry + 50, ends[0]!), 1);
  const first = await frames();
  assert.equal(rendered, true);
  assert.deepEqual(small(first), [["tree", 6 * 16 + 32 + 28]]);
  const tree = first.find((w) => w.label === "tree" && w.data.length > 4)!;
  assert.equal(new DataView(tree.data.buffer).getUint32(6 * 16 + 64 + 28, true), CLOSED + 1, "the second leaf starts closed");
  assert.ok(first.indexOf(tree) < first.findIndex((w) => w.data.length === 4));
  assert.deepEqual(await frames(), [], "a still frame sends nothing");

  // Two pages in one piece, and the start of nothing more.
  assert.equal(await send(ends[0]!, ends[2]!), 1);
  const later = await frames();
  assert.deepEqual(small(later), [
    ["tree", 6 * 16 + 64 + 28], ["meshlets", 32],
    ["tree", 6 * 16 + 96 + 28], ["meshlets", 48 + 32], ["meshlets", 2 * 48 + 32],
  ]);
  assert.deepEqual(later.filter((w) => w.label === "meshlets" && w.data.length === 4).map((w) => new Float32Array(w.data.buffer)[0]), [1, 0.5, 0.5]);
  // The third page's triangles use the third page's vertices.
  const pools = later.filter((w) => /pool/.test(w.label));
  assert.deepEqual(pools.map((w) => [w.label, w.offset]), [["vertex-pool", 8 * 32], ["index-pool", 9 * 4], ["vertex-pool", 16 * 32], ["index-pool", 18 * 4]]);
  assert.deepEqual(Array.from(new Uint32Array(pools[3]!.data.buffer)), [16, 17, 18, 16, 17, 18, 16, 17, 18]);
  const third = later.find((w) => w.label === "meshlets" && w.offset === 3 * 48)!;
  assert.deepEqual([0, 1, 2].map((c) => new DataView(third.data.buffer).getUint32(c * 48 + 24, true)), [18, 21, 24]);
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

test("a big asset reaches the GPU over several frames", async () => {
  const { gpuScene, render, calls } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset(Array(8).fill(1)));
  const { hierarchy } = input, pageBytes = 65536 * 32;
  hierarchy.roomVertices = 65536;
  hierarchy.pages.forEach((page: HierarchyPage, i: number) => {
    page.vertices = 65536;
    hierarchy.loaded[i] = new Uint8Array(pageBytes + 8);
  });
  let asked = 0, bytes = 0;
  const sizes: number[] = [];
  hierarchy.changed = () => { asked++; };
  do {
    asked = 0;
    calls.bufferWrites.length = 0;
    render({}, {}, { uploadInput: input });
    const sent = calls.bufferWrites.filter((w) => /pool/.test(w.label)).reduce((sum, w) => sum + w.data.length, 0);
    if (sent) sizes.push(Math.round(sent / pageBytes));
    assert.equal(calls.draws.length, 2, "the pages that are there are drawn");
    bytes += sent;
    await rest();
  } while (asked);
  assert.deepEqual(sizes, [1, 3, 3, 1]);
  assert.equal(bytes, 8 * (pageBytes + 3 * 4));
});

// family makes a mesh whose pages are the finer versions of one or two pages
// that come before them, and tells which. The first base pages have the coarsest.
function family(count: number, random: () => number, base: number) {
  const children: number[][] = Array.from({ length: count }, () => []);
  for (let page = base; page < count; page++) {
    for (let i = 0; i < 1 + (page % 3 ? 0 : 1); i++) children[Math.floor(random() * page)]!.push(page);
  }
  const finer = children.map((c) => c.length ? c : [0]);
  return { leaves: finer.map((c) => c.length), finer: finer.flat() };
}

function randomNumbers(seed: number): () => number {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

for (const base of [1, 4]) test(`whatever pages come and go after the first ${base}, what is open can be drawn without holes`, async () => {
  const random = randomNumbers(7), count = 40, { leaves, finer } = family(count, random, base);
  const { gpuScene, render, calls } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset(leaves, { finer, base }), clusters = finer.length, inner = add(treeLevels(count).slice(0, -1));
  const at = layoutOf(clusters, inner + count, count);
  // Room for eight pages, or seven and the first ones, which arrive in any order.
  const uploadInput = gpuScene.decodeDAG(bytes), { hierarchy } = uploadInput, pages = hierarchy.loaded.splice(base), room = base + 7;
  assert.equal(hierarchy.base, base);
  Object.assign(hierarchy, { slots: room, feedback: true, changed: () => { asked++; }, fetchPage: async (page: number) => {
    flying++;
    for (let wait = random() * 4; wait > 1; wait--) await rest();
    flying--;
    return pages[page - base];
  } });
  const gpu: Record<string, Uint8Array> = {};
  let asked = 0, flying = 0;
  const frames = async () => {
    do {
      asked = 0;
      assert.equal(render({}, {}, { uploadInput }).rendered, true);
      for (const w of calls.bufferWrites) (gpu[w.label] ??= new Uint8Array(1 << 16)).set(w.data, w.offset);
      calls.bufferWrites.length = 0;
      check();
      await rest();
    } while (asked || flying);
  };
  const file = new DataView(bytes.buffer), view = (label: string) => new DataView(gpu[label]!.buffer);
  const firstOf = (page: number) => file.getUint32(at.pages + page * 16, true);
  const open = () => leaves.map((_, page) => view("gosx-hierarchy-tree").getUint32(clusters * 16 + (inner + page) * 32 + 28, true) < CLOSED);
  const seen = new Set<string>();
  function check() {
    const isOpen = open(), meshlets = view("gosx-gpusecene-meshlets"), indices = view("gosx-gpusecene-index-pool"), slots = new Set<number>();
    assert.ok(isOpen.slice(0, base).every(Boolean), "the first pages are always there");
    leaves.forEach((n, page) => {
      for (let c = firstOf(page); c < firstOf(page) + n; c++) {
        const child = finer[c]!;
        // A cluster gives way only to a finer version that can be drawn.
        const error = meshlets.getFloat32(c * 48 + 32, true);
        if (isOpen[page]) assert.equal(error, child && isOpen[child] ? Math.fround(1 / child) : 0, "cluster " + c);
        if (child && isOpen[child]) assert.ok(isOpen[page], `page ${child} is open without page ${page}`);
        if (!isOpen[page]) continue;
        const index = meshlets.getUint32(c * 48 + 24, true), slot = Math.floor(index / (3 * Math.max(...leaves)));
        assert.equal(indices.getUint32(index * 4, true), slot * 8, "cluster " + c + " uses its own page's vertices");
        if (c === firstOf(page)) {
          assert.ok(!slots.has(slot), "two open pages in one place");
          slots.add(slot);
        }
      }
    });
    assert.ok(slots.size <= room);
    seen.add(isOpen.map(Number).join(""));
  }
  await frames();
  for (let round = 0; round < 60; round++) {
    calls.notes = Array.from({ length: count }, (_, page) => page >= base && random() < 0.15 ? 1 + Math.floor(random() * 1000) : 0);
    await frames();
  }
  assert.ok(seen.size > 30, "only " + seen.size + " different states");

  // Every page can be reached, also when the pages it needs arrive after it.
  const chain = (page: number, found = new Set<number>()): Set<number> => {
    hierarchy.pages[page].needs.forEach((i: number) => chain(i, found));
    return found.add(page);
  };
  for (let i = 0; i < count; i++) {
    const page = i * 7 % count;
    calls.notes = Array.from({ length: count }, (_, k) => Number(k && k === page));
    await frames();
    if (chain(page).size <= 8) assert.ok(open()[page], "page " + page + " did not open");
  }
});

test("a mesh of many pieces is drawn once all of its coarsest pages are there", async () => {
  // Pages 0 to 2 have the coarsest clusters, and pages 3 to 11 finer versions.
  const finer = [3, 4, 5, 6, 7, 8, 9, 10, 11, ...Array(9).fill(0)], leaves = [3, 3, 3, ...Array(9).fill(1)];
  const bytes = hierarchyAsset(leaves, { finer, base: 3 }), at = layoutOf(18, add(treeLevels(12)), 12);
  const { render, context, calls, gpuScene } = loadVisBuffer(FILES);
  let more!: (value: Uint8Array) => void;
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(new ReadableStream({ start(c) { more = (value) => c.enqueue(value); } })) });
  const owner = {}, sizeOf = (clusters: number) => 96 + Math.ceil(clusters * 3 / 2) * 4;
  let asked = 0, from = 0;
  // read sends the file up to a page and returns the leaves that have opened.
  const read = async (page: number) => {
    const to = at.geometry + add(leaves.slice(0, page).map(sizeOf));
    calls.bufferWrites.length = asked = 0;
    more(bytes.slice(from, from = to));
    await rest();
    const news = asked > 0;
    let rendered = false;
    do {
      asked = 0;
      rendered = render({}, { dagURL: "/many.gsd", cacheBytes: 1 }, { owner, onDAGReady: () => { asked++; } }).rendered as boolean;
      await rest();
    } while (asked);
    const opened = calls.bufferWrites.filter((w) => w.label === "gosx-hierarchy-tree" && w.data.length === 4).map((w) => new Uint32Array(w.data.buffer)[0]!);
    return { news, rendered, opened: opened.filter((w) => w < CLOSED).sort((a, b) => a - b) };
  };
  render({}, { dagURL: "/many.gsd", cacheBytes: 1 }, { owner, onDAGReady: () => { asked++; } });
  await rest();
  assert.deepEqual(await read(1), { news: false, rendered: false, opened: [] });
  assert.deepEqual(await read(2), { news: false, rendered: false, opened: [] }, "a third of the mesh is still missing");
  assert.deepEqual(await read(3), { news: true, rendered: true, opened: [0, 1, 2] });
  assert.deepEqual(await read(12), { news: true, rendered: true, opened: [3, 4, 5, 6, 7, 8, 9] }, "there is room for seven more");

  // Seven more pages must fit into the GPU's largest buffer, 256 bytes each.
  const decode = (pages: number) => () => gpuScene.decodeDAG(bytes.slice(), [{}], { maxStorageBufferBindingSize: pages * 256 });
  assert.throws(decode(9), /dimensions/);
  assert.doesNotThrow(decode(10));
});

test("the pages that the picture misses most are loaded, and stay while they are asked for", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  // The first page has a coarse version of all the others.
  const finer = [...Array.from({ length: 11 }, (_, i) => i + 1), ...Array(11).fill(0)];
  const bytes = hierarchyAsset([11, ...Array(11).fill(1)], { finer });
  serve(context, bytes);
  const owner = {};
  let asked = 0;
  // Which leaves were opened and closed until nothing changed any more.
  const look = async (notes: Record<number, number>) => {
    calls.notes = Array.from({ length: 12 }, (_, i) => notes[i] || 0);
    calls.bufferWrites.length = 0;
    let rendered = false, tries = 0;
    do {
      assert.ok(tries++ < 1000, "nothing was drawn");
      asked = 0;
      rendered = render({}, { dagURL: "/rock.gsd", cacheBytes: 1 }, { owner, onDAGReady: () => { asked++; } }).rendered as boolean;
      await rest();
    } while (asked || !rendered);
    const words = calls.bufferWrites.filter((w) => w.label === "gosx-hierarchy-tree" && w.data.length === 4).map((w) => new Uint32Array(w.data.buffer)[0]!);
    const sorted = (list: number[]) => list.sort((a, b) => a - b);
    return { opened: sorted(words.filter((w) => w < CLOSED)), closed: sorted(words.filter((w) => w >= CLOSED).map((w) => w - CLOSED)) };
  };
  assert.deepEqual(await look({}), { opened: [0, 1, 2, 3, 4, 5, 6, 7], closed: [] }, "until something is asked for, in the order of the file");
  assert.deepEqual(await look({ 9: 100, 8: 100 }), { opened: [8, 9], closed: [1, 2] }, "the ones that were there first go first");
  assert.deepEqual(await look({ 9: 100, 8: 100 }), { opened: [], closed: [] });
  // Nine pages for seven places. The two that are missed least stay away.
  const nine = { 1: 900, 2: 800, 3: 700, 4: 600, 5: 500, 6: 400, 7: 300, 10: 3, 11: 2 };
  assert.deepEqual(await look(nine), { opened: [1, 2], closed: [8, 9] });
  assert.deepEqual(await look({ ...nine, 10: 310 }), { opened: [], closed: [] }, "missed about as much as page 7, which is there");
  assert.deepEqual(await look({ ...nine, 10: 3000 }), { opened: [10], closed: [7] });
});

test("only the start of a big file is loaded, and then what the picture needs", async () => {
  const count = 120, leaves = [count - 1, ...Array(count - 1).fill(1)];
  const finer = [...Array.from({ length: count - 1 }, (_, i) => i + 1), ...Array(count - 1).fill(0)];
  const bytes = extended(hierarchyAsset(leaves, { finer, vertices: 2048 })), at = layoutOf(finer.length, add(treeLevels(count)), count);
  // Where page i is in the file: they all have as many vertices.
  const firstPage = 2048 * 32 + Math.ceil((count - 1) * 3 / 2) * 4, laterPage = 2048 * 32 + 8;
  const where = (i: number) => i ? at.geometry + firstPage + (i - 1) * laterPage : at.geometry;
  const open = (answer: (range: string, version: string | null) => Response | null, headers: Record<string, string>) => {
    const harness = loadVisBuffer(FILES), ranges: string[] = [], warnings: string[] = [], rests: Array<{ ms: number; end: () => void }> = [];
    let sent = 0, cancelled = false, asked = 0;
    const body = () => new ReadableStream({
      pull(c) {
        if (sent >= bytes.length) return c.close();
        c.enqueue(bytes.slice(sent, sent += 100000));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    Object.assign(harness.context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
      // The test ends the long rests itself.
      setTimeout: (run: () => void, ms: number) => { rests.push({ ms, end: run }); if (ms < 16000) setImmediate(run); }, console: { warn: (...words: unknown[]) => warnings.push(words.join(" ")) },
      fetch: async (_: URL, options: { headers?: { Range: string; "If-Range"?: string } }) => {
        const range = options.headers?.Range;
        if (!range) return new Response(body(), { headers });
        ranges.push(range);
        const [from, to] = range.slice(6).split("-").map(Number);
        return answer(range, options.headers!["If-Range"] ?? null) ||
          new Response(bytes.slice(from, to + 1), { status: 206, headers: { "Content-Range": `bytes ${from}-${to}/${bytes.length}` } });
      } });
    const owner = {};
    const look = async (notes: Record<number, number>) => {
      harness.calls.notes = Array.from({ length: count }, (_, i) => notes[i] || 0);
      ranges.length = 0;
      let rendered = false, tries = 0;
      do {
        assert.ok(tries++ < 1000, "nothing was drawn");
        asked = 0;
        rendered = harness.render({}, { dagURL: "/rock.gsd" }, { owner, onDAGReady: () => { asked++; } }).rendered as boolean;
        await rest();
      } while (asked || !rendered);
    };
    return { look, ranges, warnings, rests, sent: () => sent, cancelled: () => cancelled };
  };
  const rangeOf = (i: number) => `bytes=${where(i)}-${where(i) + laterPage - 1}`;
  const headers = { "Accept-Ranges": "bytes", ETag: '"v1"' };

  const versions = new Set<string | null>();
  const rock = open((_, version) => { versions.add(version); return null; }, headers);
  await rock.look({});
  assert.ok(rock.sent() < 1.3 * 1024 * 1024, "read " + rock.sent() + " bytes of the start");
  assert.equal(rock.cancelled(), true);
  assert.deepEqual(rock.ranges, []);
  await rock.look({ 3: 50, 100: 500, 60: 900 });
  assert.deepEqual(rock.ranges, [rangeOf(60), rangeOf(100)], "page 3 came with the start");
  assert.deepEqual([...versions], ['"v1"']);
  await rock.look({ 3: 50, 100: 500, 60: 900 });
  assert.deepEqual(rock.ranges, []);
  assert.deepEqual(rock.warnings, []);

  // A weak tag is no promise that the bytes are the same.
  const weak = open((_, version) => { versions.add(version); return null; }, { ...headers, ETag: 'W/"v1"', "Last-Modified": "Thu, 24 Dec 2026 13:00:00 GMT" });
  await weak.look({});
  await weak.look({ 60: 900 });
  assert.deepEqual([...versions], ['"v1"', "Thu, 24 Dec 2026 13:00:00 GMT"]);

  // A request that fails is made again.
  let failures = 2;
  const flaky = open(() => failures-- > 0 ? new Response(null, { status: 503 }) : null, headers);
  await flaky.look({});
  await flaky.look({ 60: 900 });
  assert.deepEqual(flaky.ranges, Array(3).fill(rangeOf(60)));
  assert.deepEqual(flaky.warnings, []);

  // The rests get longer, also when the camera turns away and back.
  failures = 7;
  const broken = open(() => failures-- > 0 ? new Response(null, { status: 503 }) : null, headers);
  await broken.look({});
  await broken.look({ 60: 900 });
  assert.deepEqual(broken.ranges, Array(6).fill(rangeOf(60)));
  assert.deepEqual(broken.rests.map((r) => r.ms), [500, 1000, 2000, 4000, 8000, 16000]);
  assert.match(broken.warnings.join(), /page 60 did not load.*503/);
  await broken.look({});
  await broken.look({ 60: 900 });
  assert.deepEqual(broken.ranges, [], "asked for before its rest was over");
  broken.rests.at(-1)!.end();
  await broken.look({ 60: 900 });
  assert.equal(broken.rests.at(-1)!.ms, 32000);
  broken.rests.at(-1)!.end();
  await broken.look({ 60: 900 });
  assert.deepEqual([failures, broken.rests.length, broken.warnings.length], [-1, 7, 1], "loaded once the server was back");

  // A new file under the same name must not be mixed with the old one.
  const changed = open(() => new Response(bytes.slice(0, 10)), headers);
  await changed.look({});
  await changed.look({ 60: 900 });
  assert.match(changed.warnings.join(), /page 60 did not load.*changed on the server/);

  // Without parts, or with a compressed file, everything is read at once.
  for (const plain of [{}, { ...headers, "Content-Encoding": "zstd" }]) {
    const whole = open(() => null, plain);
    await whole.look({});
    await whole.look({ 60: 900 });
    assert.deepEqual([whole.sent(), whole.ranges], [Math.ceil(bytes.length / 100000) * 100000, []]);
  }
});

test("placements turn like scene.Euler: about X, then Y, then Z", () => {
  const { gpuScene } = loadVisBuffer(FILES);
  const input = gpuScene.decodeDAG(hierarchyAsset([1]));
  const quarter = Math.PI / 2;
  const { model } = gpuScene.placeInstances(input, [1, 2, 3, quarter, quarter, 0, 2]).instances[0];
  // Y goes to Z about X, then to X about Y.
  assert.deepEqual(Array.from(model.subarray(4, 8), (v: number) => Math.round(v)), [2, 0, 0, 0]);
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

// The URL of each map that a material has, by its property.
type MaterialMapURLs = Record<string, string>;

test("an asset is shaded with the maps of its own materials while they have some", () => {
  const { gpuScene, render, calls, device } = loadVisBuffer(FILES);
  const pipelines: string[] = [], create = device.createComputePipeline;
  device.createComputePipeline = (d: { label: string }) => { pipelines.push(d.label); return create(d); };
  const asset = hierarchyAsset([3]), clusters = layoutOf(3, 2, 1).clusters;
  [1, 3, 1].forEach((material, i) => new DataView(asset.buffer).setUint32(clusters + i * 48 + 40, material, true));
  const uploadInput = gpuScene.decodeDAG(asset, [{}, {}, {}, {}]);
  // The engine leaves two slots null for a material with an ORM map; none here has one.
  const maps = { slots: ["texture", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "occlusionMap"].map((prop, index) => ({ prop, index })),
    fill: (material: MaterialMapURLs, loaded: Uint32Array, slots: ({ prop: string; index: number } | null)[], _: number, views: object[], samplers: object[]) => slots.forEach((slot, i) => {
      loaded[slot!.index] = Number(Boolean(material[slot!.prop])); views[i] = samplers[i] = maps;
    }) };
  const frame = (...materials: MaterialMapURLs[]) => {
    const result = render({ materials }, {}, { uploadInput, maps });
    assert.equal(result.rendered, true);
    return [calls.buffers.filter((b) => b.label.endsWith("maps") && !b.destroyed).length, result.controller.stats().indirectMaterialPasses];
  };
  const built = () => pipelines.filter((label) => /shade-maps|material-tiles/.test(label)).length;
  const a = { texture: "/a.png" }, b = { normalMap: "/b.png" };
  assert.deepEqual(frame(a, {}, a, {}), [0, 0], "the maps of other materials");
  assert.deepEqual(frame({}, a, a, {}), [1, 0], "one pass over the whole picture");
  assert.deepEqual(frame({}, {}, a, b), [1, 0]);
  assert.equal(built(), 1);
  assert.deepEqual(frame({}, a, {}, b), [3, 3], "a pass for each, and one for all that has no maps");
  assert.deepEqual(frame({}, b, {}, a), [3, 3]);
  assert.equal(built(), 3);
  assert.deepEqual(frame({}, {}, {}, {}), [0, 0]);
  assert.deepEqual(calls.buffers.filter((made) => /material-(tile|slots)/.test(made.label) && !made.destroyed), []);
});

test("the walk's buffers go when the scene has no hierarchy any more", () => {
  const { gpuScene, render, calls } = loadVisBuffer(FILES);
  const walk = () => calls.buffers.filter((b) => b.label.startsWith("gosx-hierarchy-") && !b.destroyed).length;
  render({}, {}, { uploadInput: gpuScene.decodeDAG(hierarchyAsset([2])) });
  assert.equal(walk(), 6);
  render({}, {}, { uploadInput: { ...gpuScene.decodeDAG(hierarchyAsset([2])), hierarchy: undefined, geometryHash: "flat" } });
  assert.equal(walk(), 0);
});

test("a scene that may need more than the lists hold hears from the GPU", async () => {
  const { gpuScene, render, calls } = loadVisBuffer(FILES), warnings: string[] = [];
  const asset = (copies: number) => {
    const input = gpuScene.placeInstances(gpuScene.decodeDAG(hierarchyAsset(Array(64).fill(64))), Array.from({ length: copies }, (_, i) => [i, 0, 0, 0, 0, 0, 1]).flat());
    input.hierarchy.changed = () => { asked++; };
    return input;
  };
  const size = (label: string) => calls.buffers.filter((b) => b.label === label && !b.destroyed)[0].size;
  let asked = 0;
  // Everything fits: 4,096 clusters and a little room to spare. Nothing is read back.
  const few = asset(1);
  for (let i = 0; i < 30; i++) { render({}, {}, { uploadInput: few }); await rest(); }
  const reads = () => calls.buffers.filter((b) => b.label === "gosx-hierarchy-notes-read").length;
  assert.equal(reads(), 0);
  assert.equal(size("gosx-hierarchy-work"), 4342 * 5 * 8);

  // 81,920,000 clusters: the lists have their greatest length.
  const many = asset(20000);
  const frames = async (n: number) => { for (let i = 0; i < n; i++) { render({}, {}, { uploadInput: many }); await rest(); } };
  await frames(30);
  assert.equal(size("gosx-hierarchy-work"), (262144 * 3 + 2097152 * 2) * 8);
  assert.equal(reads(), 1);
  asked = 0;
  await frames(3);
  assert.equal(asked, 0, "a picture that fits comes to rest");
  calls.notes = [1];
  await frames(1);
  assert.equal(asked, 1, "a picture that will look different is drawn again");
  const warn = console.warn;
  console.warn = (text: string) => { warnings.push(text); };
  try {
    calls.notes = [2];
    await frames(3);
  } finally {
    console.warn = warn;
  }
  assert.equal(asked, 1, "drawing again would not help");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /parts of them are missing/);

  // The camera and the shadow maps share the note, one bit for each message.
  calls.notes = [3];
  await frames(1);
  assert.equal(asked, 2, "one view is lost for good, another one will look different");

  // Nobody listens once everything fits again, so the detail goes back at once.
  calls.notes = [];
  const reset = () => calls.bufferWrites.filter((w) => w.label === "gosx-hierarchy-counters").length;
  assert.equal(reset(), 0);
  render({}, {}, { uploadInput: few });
  assert.equal(reset(), 1);
});

test("the counts tell the camera and the shadow maps apart", () => {
  const { gpuScene, device } = loadVisBuffer(FILES);
  const walk = new gpuScene.ClusterHierarchy(device, "", ""), bits = (f: number) => new Uint32Array(new Float32Array([f]).buffer)[0]!;
  assert.deepEqual({ ...walk.counts(new Uint32Array([10, 20, 3, 0, bits(1.5), 1, 1, 4, 0, 0, 1, 1, 5, 0, bits(2)])) },
    { nodesTested: 10, clustersTested: 20, clustersDropped: 3, coarser: 1.5, shadowClustersDropped: 9, shadowCoarser: 2 });
  assert.deepEqual({ ...walk.counts(new Uint32Array(5)) },
    { nodesTested: 0, clustersTested: 0, clustersDropped: 0, coarser: 1, shadowClustersDropped: 0, shadowCoarser: 1 });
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
  // Two texels of each map: 512 texels show 2 / scale units.
  views.forEach((v, i) => assert.ok(Math.abs(v[62]! * -128 * [0.2, 0.1, 0.05][i]! - 1) < 1e-5));
});

test("a held shadow map gets no copies on top of the ones it has", () => {
  const { gpuScene, render, calls, device } = loadVisBuffer(FILES);
  const uploadInput = gpuScene.placeInstances(gpuScene.decodeDAG(hierarchyAsset([2, 3])), [0, 0, 0, 0, 0, 0, 1]);
  const uniform = () => device.createBuffer({ label: "renderer", size: 4096, usage: 64 });
  const lighting = { frameUniforms: uniform(), envUniforms: uniform(), fogUniforms: uniform(), shadowUniforms: uniform(), shadowViews: [{}, {}],
    sampler: {}, shadowWGSL: "fn wgpuShadow() {}", shadowMaps: [{ ...shadowSlot("sun", [0.2, 0.1]), held: true }, shadowSlot("spot", [0.05])] };
  const targets = () => {
    assert.equal(render({}, { castShadow: true }, { uploadInput, lighting }).rendered, true);
    return calls.depthTargets.map((t) => t.view).filter((view) => typeof view === "string");
  };
  assert.deepEqual(targets(), ["spot0"]);
  lighting.shadowMaps = [{ ...shadowSlot("sun", [0.2, 0.1]), held: true }];
  assert.deepEqual(targets(), []);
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
  const flags = (placements?: number[], receives?: boolean) => Array.from(gpuScene.placeInstances(input, placements, receives).instances, (i: InstanceRecord) => i.flags);
  assert.deepEqual(flags([0, 0, 0, 0, 0, 0, 1]), [0]);
  assert.deepEqual(flags([0, 0, 0, 0, 0, 0, 1], true), [0x80000000]);
  assert.deepEqual(flags(undefined, true), [0x80000000]);
});

function serve(context: object, bytes: Uint8Array) {
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" },
    fetch: async () => new Response(bytes.buffer as ArrayBuffer) });
}

test("the renderer learns how far the copies reach and draws once more", async () => {
  const { render, context } = loadVisBuffer(FILES);
  serve(context, hierarchyAsset([2, 3]));
  const owner: { drawState: { meshletBounds?: Bounds | null } } = { drawState: {} };
  let asked = 0;
  const frame = (options: { castShadow?: boolean; placements?: number[] }) => render({}, { dagURL: "/rock.gsd", placements, ...options }, { owner, onDAGReady: () => { asked++; } });
  const placements = [0, 0, 0, 0, 0, 0, 1, 10, 0, -4, 0, 0, 0, 2];
  frame({ castShadow: true });
  for (let i = 0; i < 100 && !asked; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(asked, 1);
  frame({ castShadow: true });
  assert.equal(asked, 2);
  const box = owner.drawState.meshletBounds!;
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

test("a material that changes later changes on the copies", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  serve(context, hierarchyAsset([2, 3]));
  const owner = {}, options = { dagURL: "/rock.gsd", placements: Array.from({ length: 1000 }, (_, i) => [i, 0, 0, 0, 0, 0, 1]).flat() };
  let loaded = 0;
  // What a frame sends to the buffer with the instances and the materials.
  const frame = (color: string, placed: { dagURL: string; placements?: number[] } = options) => {
    calls.bufferWrites.length = 0;
    render({ materials: [{ color, roughness: 0.5 }] }, placed, { owner, onDAGReady: () => { loaded++; } });
    return calls.bufferWrites.filter((w) => w.label === "gosx-gpusecene-instances-materials").map((w) => w.data.length);
  };
  frame("#ff0000");
  for (let i = 0; i < 100 && !loaded; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(frame("#ff0000").length, 1);
  assert.deepEqual(frame("#ff0000"), []);
  assert.deepEqual(frame("#0000ff"), [64], "only the material is sent");
  const [r, , b] = new Float32Array(calls.bufferWrites.find((w) => w.data.length === 64)!.data.buffer);
  assert.deepEqual([r, b], [0, 1]);
  assert.deepEqual(frame("#0000ff"), []);
  const single = { dagURL: "/rock.gsd" };
  frame("#0000ff", single);
  assert.deepEqual(frame("#00ff00", single), [64]);
  assert.deepEqual(frame("#00ff00", single), []);
});

test("an asset shows the materials that the scene names for it", async () => {
  const { render, context, calls } = loadVisBuffer(FILES);
  type Named = { color?: string };
  const ROUGHNESS = 0.375; // tells a material from the instances that are sent with it
  const read: Named[] = [];
  context.__gosx_scene3d_api = { sceneObjectMaterialProfile: (named: Named) => { read.push(named); return { roughness: ROUGHNESS, ...named }; } };
  const asset = hierarchyAsset([3]), clusters = layoutOf(3, 2, 1).clusters;
  [1, 0, 1].forEach((material, i) => new DataView(asset.buffer).setUint32(clusters + i * 48 + 40, material, true));
  serve(context, asset);
  const owner = {};
  let placements: number[] | undefined = [0, 0, 0, 0, 0, 0, 1], objects = Array(3).fill("#ffffff");
  let loaded = 0;
  // The red of each material that a frame sends.
  const frame = (materials?: Named[]) => {
    calls.bufferWrites.length = 0;
    const { rendered } = render({ materials: objects.map((color) => ({ color, roughness: ROUGHNESS })) }, { dagURL: "/rock.gsd", placements, materials }, { owner, onDAGReady: () => { loaded++; } });
    const sent = calls.bufferWrites.filter((w) => w.label === "gosx-gpusecene-instances-materials").at(-1)?.data;
    const floats = sent ? [...new Float32Array(sent.buffer)] : [];
    return { rendered, reds: floats.flatMap((v, i) => v === ROUGHNESS ? [floats[i - 7]] : []) };
  };
  const red = { color: "#ff0000" }, black = { color: "#000000" };
  frame([red, black]);
  for (let i = 0; i < 100 && !loaded; i++) await rest();
  assert.equal(frame([red, black]).rendered, true);
  assert.ok(read.includes(red) && read.includes(black));
  assert.deepEqual(frame([red, black]).reds, [], "a still scene sends nothing");
  assert.deepEqual(frame([black, red]).reds, [0, 1]);
  assert.deepEqual(frame([red]).reds, [1, 1], "a shorter list leaves the rest as it was");
  placements = [...placements]; // as each change to the scene brings them
  assert.deepEqual(frame([black]).reds, [0, 1], "also when the copies are placed again");
  placements = undefined;
  assert.deepEqual(frame([red]).reds, [1, 1]);
  assert.deepEqual(frame([black, black, red]).reds, [0, 0, 1]);
  assert.deepEqual(frame().reds, [1, 1, 1], "without a list, the scene's own materials");
  objects = ["#000000", "#000000"];
  assert.deepEqual(frame().reds, [], "when an object goes, the numbers of the others may mean something else");
});

// The list of a scene may come in parts, or be mended while it is open.
test("an asset that lacked a material is opened again when the list grows", async () => {
  for (const early of [false, true]) {
    const { render, context } = loadVisBuffer(FILES);
    context.__gosx_scene3d_api = { sceneObjectMaterialProfile: (named: object) => named };
    context.console = { ...console, warn: () => {} };
    const asset = hierarchyAsset([3]);
    new DataView(asset.buffer).setUint32(layoutOf(3, 2, 1).clusters + 40, 1, true);
    serve(context, asset);
    let fetched = 0, told = 0;
    const fetchAsset = context.fetch;
    context.fetch = (...args: unknown[]) => { fetched++; return fetchAsset(...args); };
    const owner = {}, one = [{}], two = [{}, {}];
    const frame = (materials: object[]) => render({}, { dagURL: "/rock.gsd", materials }, { owner, onDAGReady: () => { told++; } });
    const answer = async (count: number) => { for (let i = 0; i < 100 && told < count; i++) await rest(); };
    frame(one);
    if (early) frame(two);
    await answer(1);
    if (!early) {
      for (let i = 0; i < 3; i++) assert.match(String(frame(one).reason), /A meshlet's material 1 is missing/);
      assert.equal(fetched, 1, "the same list is not tried again");
    }
    frame(two);
    await answer(2);
    assert.equal(frame(two).rendered, true, early ? "it grew while the file was loading" : "it grew after the failure");
    assert.equal(fetched, 2);
  }
});

test("an empty list of materials lacks all of them", async () => {
  const { render, context } = loadVisBuffer(FILES);
  context.__gosx_scene3d_api = { sceneObjectMaterialProfile: (named: object) => named };
  context.console = { ...console, warn: () => {} };
  serve(context, hierarchyAsset([3]));
  for (const [materials, reason] of [[[], /A meshlet's material 0 is missing: the scene has 0/], [undefined, null]] as const) {
    const owner = {};
    let told = false;
    const frame = () => render({ materials: [] }, { dagURL: "/rock.gsd", materials }, { owner, onDAGReady: () => { told = true; } });
    frame();
    for (let i = 0; i < 100 && !told; i++) await rest();
    if (reason) assert.match(String(frame().reason), reason);
    else assert.equal(frame().rendered, true, "a scene without materials draws the mesh in the default one");
  }
});

test("an asset with a material that the scene lacks says which", async () => {
  const { render, context } = loadVisBuffer(FILES);
  context.__gosx_scene3d_api = { sceneObjectMaterialProfile: (named: object) => named };
  const warnings: string[] = [];
  context.console = { ...console, warn: (...parts: string[]) => { warnings.push(parts.join(" ")); } };
  const asset = hierarchyAsset([3]);
  new DataView(asset.buffer).setUint32(layoutOf(3, 2, 1).clusters + 40, 2, true);
  serve(context, asset);
  const owner = {}, options = { dagURL: "/rock.gsd", materials: [{}, {}] };
  let told = false;
  const frame = () => render({}, options, { owner, onDAGReady: () => { told = true; } });
  frame();
  for (let i = 0; i < 100 && !told; i++) await rest();
  assert.match(String(frame().reason), /A meshlet's material 2 is missing: the scene has 2/);
  assert.match(warnings.join("\n"), /A meshlet's material 2 is missing/);
});

test("a page says why it doesn't draw an asset from a newer GoSX", async () => {
  const { render, context } = loadVisBuffer(FILES);
  const bytes = hierarchyAsset([2, 3]), warnings: string[] = [];
  new DataView(bytes.buffer).setUint32(36, 8, true);
  serve(context, bytes);
  context.console = { warn: (...words: unknown[]) => warnings.push(words.join(" ")) };
  const owner = {};
  let told = false;
  const frame = () => render({}, { dagURL: "/rock.gsd" }, { owner, onDAGReady: () => { told = true; } });
  frame();
  for (let i = 0; i < 100 && !told; i++) await rest();
  assert.equal(frame().rendered, false);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0]!, /needs a newer GoSX than the page has \(feature 0x8\)/);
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
