// The copies of a hierarchy asset in virtual shadow maps: which part of a level
// is drawn for its new pages, and which pages are new at all.
// e2e/scene3d_vsm_copies_pixels_test.go checks the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";
import { hierarchyAsset } from "./scene3d-hierarchy-asset.mts";
import type { NewPages } from "../runtime/scene3d/cluster-shadow-pages-wgpu.mts";
import type { ShadowMap } from "../runtime/scene3d/cluster-shadows-wgpu.mts";

const FILES = ["residency.ts", "gpu-scene-wgpu.ts", "cluster-pages-wgpu.mts", "cluster-hierarchy-wgpu.mts", "cluster-material-tiles-wgpu.mts", "cluster-material-wgpu.mts", "cluster-residency-wgpu.mts",
  "cluster-shadows-wgpu.mts", "cluster-shadow-pages-wgpu.mts", "sw-raster-wgpu.mts", "vsm-casters-wgpu.mts", "vsm-wgpu.ts", "visbuffer-wgpu.ts"];

// A level that shows x and z from -8 to 8, z downwards.
const LEVEL = [1 / 8, 0, 0, 0, 0, 0, -0.01, 0, 0, -1 / 8, 0, 0, 0, 0, 0.5, 1];

test("a new page gets what the level shows there", () => {
  const { gpuScene, device, calls } = loadVisBuffer(FILES), pages = new gpuScene.ShadowPages(device);
  const page = (vx: number, vy: number, physX: number, physY: number) => ({ vx, vy, physX, physY });
  for (const [axis, pageSize, sizes] of [[16, 128, [2048]], [8, 64, [512]], [40, 128, [2048]], [5, 256, [1280]]] as const) {
    const news = [page(0, 0, 3, 1), page(axis - 1, 2, 0, 0), page(2, axis - 1, 5, 6), page(3, axis - 1, 1, 7)];
    calls.bufferWrites.length = 0;
    const maps: ShadowMap[] = pages.maps({ pool: "pool", pageSize, axis, whole: false, levels: [{ matrix: LEVEL, whole: true, pages: [] }, { matrix: LEVEL, whole: false, pages: news }] } satisfies NewPages);
    assert.deepEqual([...new Set(maps.map((map) => map.size))], [...sizes], `${axis} pages`);
    assert.equal(maps.length, axis === 40 ? 3 : 1, "tiles without a new page are not drawn");
    const shifts = new Int32Array(calls.bufferWrites.find((write) => write.label === "gosx-cluster-shadow-shifts")!.data.buffer);
    // A tile keeps its slot whatever other tiles have new pages.
    const last = maps.at(-1)!, alone = pages.maps({ pool: "pool", pageSize, axis, whole: true, levels: [{ matrix: LEVEL, whole: true, pages: [] }, { matrix: LEVEL, whole: true, pages: [news[2]!] }] });
    assert.deepEqual(alone.map((map: ShadowMap) => map.slot), maps.filter((map) => Array.from(map.matrix).every((v, i) => v === alone[0].matrix[i])).map((map) => map.slot));
    assert.equal(new Set(maps.map((map) => map.slot)).size, maps.length);
    assert.deepEqual([last.cells![8], alone[0].cells[8]], [1, 0], "whether the level has other pages too");
    let at = 0;
    for (const map of maps) {
      const drawn: Array<{ port: number[]; instance: number }> = [];
      let port: number[] = [];
      map.copy!({ clearBuffer: () => assert.fail(), beginComputePass: () => assert.fail(), beginRenderPass: (desc: unknown) => {
        const target = (desc as { depthStencilAttachment: { view: unknown; depthLoadOp: string } }).depthStencilAttachment;
        assert.equal(target.view, "pool");
        assert.equal(target.depthLoadOp, "load", "the ordinary casters are there already");
        return { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, drawIndirect() {}, end() {}, setViewport: (...args: number[]) => { port = args; },
          draw: (_vertices: number, _instances: number, _first: number, instance: number) => { drawn.push({ port, instance }); } };
      } });
      const wanted = new Set<number>();
      for (const { port: [x, y, width], instance } of drawn) {
        assert.equal(instance, at++);
        const { vx, vy } = news.find((n) => n.physX * pageSize === x && n.physY * pageSize === y)!;
        assert.equal(width, pageSize);
        // The world point in a page's middle, by the level's matrix, must be drawn
        // in the tile where the copy reads it.
        const wx = ((vx + 0.5) / axis * 2 - 1) * 8, wz = ((vy + 0.5) / axis * 2 - 1) * 8, m = map.matrix;
        const texel = [(m[0]! * wx + m[8]! * wz + m[12]! + 1) / 2 * map.size, (1 - m[1]! * wx - m[9]! * wz - m[13]!) / 2 * map.size];
        const read = [x! + pageSize / 2 + shifts[instance * 2]!, y! + pageSize / 2 + shifts[instance * 2 + 1]!];
        texel.forEach((v, i) => assert.ok(Math.abs(v - read[i]!) < 0.01, `page ${vx}, ${vy} is drawn at ${texel} and read at ${read}`));
        // Every cell of 16 by 16 that the page touches is of interest.
        const from = read.map((v) => Math.floor((v - pageSize / 2) / map.size * 16)), to = read.map((v) => Math.ceil((v + pageSize / 2) / map.size * 16));
        for (let row = from[1]!; row < to[1]!; row++) for (let cell = from[0]!; cell < to[0]!; cell++) wanted.add(row * 16 + cell);
      }
      const marked = Array.from({ length: 256 }, (_, i) => i).filter((i) => map.cells![i >> 5]! >>> (i & 31) & 1);
      assert.deepEqual(marked, [...wanted].sort((a, b) => a - b), "and no other cell is");
    }
    assert.equal(at, news.length);
  }
  assert.equal(pages.maps({ pool: "pool", pageSize: 128, axis: 16, whole: true, levels: [{ matrix: LEVEL, whole: true, pages: [] }] }).length, 0);
  pages.destroy();
  assert.ok(calls.textures.every((texture) => texture.destroyed) && calls.buffers.every((buffer) => buffer.destroyed));
});

type Notes = Record<number, number>;

// The buffer of notes on the GPU: walks raise them, and a reader copies and clears them.
function fakeNotes(calls: ReturnType<typeof loadVisBuffer>["calls"], device: ReturnType<typeof loadVisBuffer>["device"], pages: number) {
  const words = new Uint32Array(2 * pages);
  const clear = () => { for (const { label, offset, size } of calls.clears.splice(0)) if (label === "gosx-hierarchy-notes") words.fill(0, offset / 4, (offset + size) / 4); };
  const encoder = device.createCommandEncoder;
  device.createCommandEncoder = () => ({ ...encoder(), copyBufferToBuffer() { clear(); calls.notes = [...words]; } });
  return { clear, note(notes: Notes, from: number) { for (const [page, note] of Object.entries(notes)) words[from + Number(page)] = Math.max(words[from + Number(page)]!, note); } };
}

// makeScene draws frames as the renderer does: first the pages of the virtual
// shadow map, then the visibility buffer with the copies. needs are the notes
// that the walks for the picture and for the shadows leave.
function makeScene(leaves = [2, 3], config: object = {}, needs?: { finer: number[]; picture: Notes; shadows: Notes }) {
  const loaded = loadVisBuffer(FILES), { context, calls, device } = loaded, owner = { drawState: {} };
  const gpu = needs && fakeNotes(calls, device, leaves.length);
  const encoder = { clearBuffer() {}, beginComputePass: () => ({}), beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, setViewport() {}, setScissorRect() {}, draw() {}, end() {} }) };
  const vis = { castShadow: true, dagURL: "/rock.gsd", placements: [0, 0, 0, 0, 0, 0, 1], ...config };
  const vsm = context.__gosx_scene3d_vsm_wgpu_api;
  const ctx = { device, owner, encoder, bundle: { lights: [{ kind: "directional" }], meshObjects: [] }, cameraPos: [0, 5, 0],
    environment: { visBuffer: vis, vsm: { pageSize: 64, virtualResolution: 512, physicalPages: 64, staticPageCache: true } } };
  let asked = 0, reply = async () => new Response(hierarchyAsset(leaves, needs).buffer as ArrayBuffer);
  Object.assign(context, { URL, AbortController, location: { href: "https://example.test/", origin: "https://example.test" }, fetch: () => reply() });
  const pages = [{ lightId: 0, vx: 1, vy: 1 }, { lightId: 0, vx: 5, vy: 2 }], frame = { usePostProcessing: true }, extra = {};
  return {
    calls, vis, pages, frame, extra, asked: () => asked, serve(answer: typeof reply) { reply = answer; },
    dispose() { context.__gosx_scene3d_visbuffer_wgpu_api.dispose(owner); vsm.dispose(owner); }, newPages: () => vsm.takeNewPages(owner) as NewPages | null,
    // How many pages the renderer drew. What casts is not ready for undrawn of them.
    shadows(undrawn = 0): number {
      const inputs = vsm.rendererFrameInputs({ ...ctx, frame }, {}, { computeBounds: () => ({ minX: -8, minY: 0, minZ: -8, maxX: 8, maxY: 1, maxZ: 8 }),
        castsShadow: () => true, fitLight: () => LEVEL, depthMatrix: (matrix: number[]) => matrix, drawCasters: () => undrawn-- > 0 ? undefined : 0 });
      return vsm.renderVSMFrame({ ...ctx, ...inputs, visiblePages: () => pages }).dirtyPagesRendered;
    },
    // Whether the copies were drawn into the pages.
    async picture(): Promise<boolean> {
      const { rendered } = loaded.render({}, vis, { owner, vsm: null, onDAGReady: () => { asked++; }, ...extra });
      const added = calls.passes.includes("gosx-cluster-shadow-pages");
      gpu?.clear();
      if (rendered) gpu?.note(needs!.picture, 0);
      if (added) gpu?.note(needs!.shadows, leaves.length);
      assert.equal(added, calls.passes.includes("gosx-cluster-shadow"));
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve));
      return rendered && added;
    },
  };
}

// loaded draws frames until the asset is there and nothing asks for another frame.
async function loaded(scene: ReturnType<typeof makeScene>): Promise<void> {
  let before: number;
  do {
    before = scene.asked();
    scene.shadows();
    await scene.picture();
  } while (scene.asked() > before);
}

// atRest draws the frames that the scene asks for, until it has not asked for a
// while and nothing is busy. It returns how many there were, and in how many the shadows were drawn.
async function atRest(scene: ReturnType<typeof makeScene>, busy = () => false): Promise<{ frames: number; drawn: number }> {
  let frames = 0, drawn = 0, before = -1;
  for (let still = 0; still < 40 || busy(); still++) {
    if (scene.asked() !== before) {
      assert.ok(frames++ < 2000, "the scene comes to rest");
      still = 0;
      before = scene.asked();
      if (scene.shadows()) drawn++;
      await scene.picture();
    } else await new Promise((resolve) => setTimeout(resolve));
  }
  return { frames, drawn };
}

test("the copies are drawn into new pages, once", async () => {
  const scene = makeScene();
  await loaded(scene);
  for (let i = 0; i < 3; i++) {
    assert.equal(scene.shadows(), 0);
    assert.equal(await scene.picture(), false, "a kept page has its copies");
  }
  // The program changes a copy, which is so large now that it is in both pages.
  scene.vis.placements = [2, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(), 2);
  assert.equal(await scene.picture(), true);
  assert.equal(scene.shadows(), 0);
  scene.vis.castShadow = false;
  assert.equal(scene.shadows(), 2, "without their shadows the pages hold less");
  assert.equal(await scene.picture(), false);
  assert.equal(scene.shadows(), 0);
  // Without post-processing the renderer draws no visibility buffer.
  scene.vis.castShadow = true;
  scene.frame.usePostProcessing = false;
  for (let i = 0; i < 3; i++) assert.equal(scene.shadows(), 0);
});

test("the copies go into the frame's ordinary maps and then into its new pages", async () => {
  const scene = makeScene(), { calls } = scene;
  await loaded(scene);
  const uniform = () => ({ size: 256, destroy() {} });
  Object.assign(scene.extra, { lighting: { frameUniforms: uniform(), envUniforms: uniform(), fogUniforms: uniform(), shadowUniforms: uniform(), shadowViews: [{}, {}], sampler: {}, shadowWGSL: "fn wgpuShadow() {}",
    shadowMaps: [{ size: 1024, cascades: [{ lightMatrix: LEVEL }], layerViews: ["map"] }] } });
  scene.vis.placements = [2, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(), 2);
  calls.bufferWrites.length = 0;
  assert.equal(await scene.picture(), true);
  const tile = (view: unknown) => (view as { desc?: { label: string } }).desc?.label === "gosx-cluster-shadow-tile";
  const drawn = calls.depthTargets.flatMap((target) => target?.view === "map" || tile(target?.view || {}) ? [[target!.view === "map", target!.depthLoadOp]] : []);
  assert.deepEqual(drawn, [[true, "load"], [false, "clear"]], "the tile holds nothing of the last frame");
  // The walk for the map looks everywhere, and the one for the pages only at
  // pages (1, 1) and (5, 2) of 8 by 8, which are two cells of 16 each way.
  const cells = calls.bufferWrites.filter(({ label }) => label === "gosx-cluster-shadow-view").map(({ data }) => [...new Uint32Array(data.buffer, data.byteOffset + 84 * 4, 9)]);
  const rows = Array(16).fill(0);
  rows[2] = rows[3] = 0b1100;
  rows[4] = rows[5] = 0b11 << 10;
  assert.deepEqual(cells, [[...Array(8).fill(0xffffffff), 0], [...Array.from({ length: 8 }, (_, i) => rows[2 * i] | rows[2 * i + 1] << 16), 0]]);
  // A page that lacks the ordinary casters is drawn again, so it gets no copies.
  scene.vis.placements = [3, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(1), 1);
  assert.deepEqual(Array.from(scene.newPages()!.levels[0]!.pages, ({ vx, vy }) => [vx, vy]), [[1, 1]]);
  assert.equal(scene.shadows(), 1);
  assert.deepEqual(Array.from(scene.newPages()!.levels[0]!.pages, ({ vx, vy }) => [vx, vy]), [[5, 2]]);
});

test("a page that never got its copies is drawn again", async () => {
  const scene = makeScene();
  await loaded(scene);
  scene.vis.placements = [2, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(), 2);
  // The visibility buffer did not draw this time, for one of its many reasons.
  assert.equal(scene.shadows(), 2);
  assert.equal(await scene.picture(), true);
  assert.equal(scene.shadows(), 0);
});

test("a copy that moves changes only the pages under it", async () => {
  // Five small copies in the middle of each of the 64 pages.
  const copies = Array.from({ length: 320 }, (_, i) => [i % 8 * 2 - 7 + (i >> 6) / 9, 0, (i >> 3) % 8 * 2 - 7, 0, i, 0, 0.1]);
  const scene = makeScene([2, 3], { placements: copies.flat() }), at = ([x, , z]: number[]) => [x, z].map((v) => Math.floor((v! + 8) / 2)).join();
  scene.pages.splice(0, 2, ...Array.from({ length: 64 }, (_, i) => ({ lightId: 0, vx: i % 8, vy: i >> 3 })));
  await loaded(scene);
  assert.equal(scene.shadows(), 0);
  // Changes the list, and returns the pages that are new, in which the copies are drawn.
  const change = async (places: number[][]) => {
    scene.vis.placements = places.flat();
    scene.shadows();
    const pages = scene.newPages();
    await atRest(scene);
    return Array.from(pages?.levels[0]!.pages || [], ({ vx, vy }) => [vx, vy].join()).sort();
  };
  const both = (a: number[], b: number[]) => [...new Set([at(a), at(b)])].sort();
  assert.deepEqual(await change(copies.map((copy) => [...copy])), [], "another list of the same places");
  const moved = [5.1, 0, 5.1, 0, 1, 0, 0.1], old = copies[47]!;
  copies[47] = moved;
  assert.deepEqual(await change(copies), both(old, moved));
  const added = [-2.9, 0, 6.9, 0, 0, 0, 0.1];
  assert.deepEqual(await change([...copies, added]), [at(added)]);
  assert.deepEqual(await change(copies), [at(added)], "and gone again");
  // The whole list in another order: many copies have moved.
  assert.equal((await change([...copies].reverse())).length, 64);
  copies[3]![0] = NaN;
  assert.equal((await change(copies)).length, 64, "nobody knows where that is");
  // Without a list the mesh is drawn once, as it is.
  scene.vis.placements = undefined as any;
  assert.equal(scene.shadows(), 64);
  await atRest(scene);
  assert.equal((await change([moved])).length, 64);
});

test("copies that go away take their shadows with them", async () => {
  const scene = makeScene(), tile = () => scene.calls.textures.filter(({ desc, destroyed }) => desc.label === "gosx-cluster-shadow-tile" && !destroyed).length;
  await loaded(scene);
  // Another asset, which takes its time.
  let arrive = (_: Response) => {};
  scene.serve(() => new Promise((resolve) => { arrive = resolve; }));
  scene.vis.dagURL = "/tree.gsd";
  assert.equal(scene.shadows(), 2, "the old asset's shadows go in the frame that no longer draws it");
  assert.equal(await scene.picture(), false);
  assert.equal(scene.shadows(), 0);
  arrive(new Response(hierarchyAsset([1]).buffer as ArrayBuffer));
  await atRest(scene);
  assert.equal(scene.shadows(), 0);
  assert.equal(tile(), 1);

  for (const change of [{ placements: [] }, { dagURL: undefined }]) {
    Object.assign(scene.vis, change);
    assert.equal(scene.shadows(), 2);
    assert.equal(await scene.picture(), false);
    for (let i = 0; i < 3; i++) {
      assert.equal(scene.shadows(), 0, "and then the pages are kept");
      await scene.picture();
    }
    Object.assign(scene.vis, { placements: [0, 0, 0, 0, 0, 0, 1], dagURL: "/tree.gsd" });
    scene.serve(async () => new Response(hierarchyAsset([1]).buffer as ArrayBuffer));
    await atRest(scene);
  }
  assert.equal(tile(), 1);
  scene.vis.castShadow = false;
  scene.shadows();
  await scene.picture();
  assert.equal(tile(), 0, "without shadows no memory is kept for them");
  scene.vis.castShadow = true;
  await loaded(scene);
  assert.equal(tile(), 1);
  scene.dispose();
  assert.deepEqual([...scene.calls.textures, ...scene.calls.buffers].filter(({ destroyed }) => !destroyed).map(({ desc }) => desc.label), []);
});

test("shadows are drawn again when the detail is there, but not for every piece", async () => {
  const scene = makeScene(Array(200).fill(1)), { frames, drawn } = await atRest(scene);
  assert.ok(frames > 5 && drawn >= 2 && drawn <= 3 + frames / 30, `${frames} frames drew the shadows ${drawn} times`);
  assert.equal(scene.shadows(), 0);
});

test("nor for every piece that a slow connection brings", async () => {
  const count = 60, file = hierarchyAsset(Array(count).fill(1)), size = Math.ceil(file.length / 100);
  for (const last of [100, 80]) {
    const scene = makeScene(Array(count).fill(1));
    let piece = 0;
    scene.serve(async () => new Response(new ReadableStream({ async pull(stream) {
      for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve));
      if (piece < last) stream.enqueue(file.slice(piece * size, ++piece * size));
      else if (last < 100) stream.error(new Error("the connection broke"));
      else stream.close();
    } })));
    const { frames, drawn } = await atRest(scene, () => piece < last);
    assert.ok(frames > 20, `${frames} frames`);
    assert.ok(drawn >= 2 && drawn <= 3 + frames / 30, `${frames} frames drew the shadows ${drawn} times`);
    for (let i = 0; i < 40; i++) assert.equal(scene.shadows(), 0, "what has arrived is in the shadows");
  }
});

test("pages that needed a coarser picture are drawn again with one", async () => {
  // Enough clusters that the lists may overflow, so the walk is listened to.
  const scene = makeScene(Array(64).fill(64), { placements: Array(20000).fill([0, 0, 0, 0, 0, 0, 1]).flat() });
  await loaded(scene);
  // The note says that the camera's next picture will look different, and then
  // that a shadow map's will.
  for (const [note, pages] of [[1, 0], [1 | 4, 2]] as const) {
    scene.calls.notes = [note];
    await scene.picture();
    await scene.picture();
    scene.calls.notes = [];
    assert.equal(scene.shadows(), pages);
  }
  assert.equal(await scene.picture(), true);
  await scene.picture();
  assert.equal(scene.shadows(), 0);
});

test("the picture and kept shadows share a memory that is too small for both", async () => {
  // Page 0 has a coarse version of the other eleven, and there is room for seven.
  const finer = [...Array.from({ length: 11 }, (_, i) => i + 1), ...Array(11).fill(0)];
  for (const [picture, shadows] of [
    [{ 1: 200, 2: 200, 3: 200, 4: 200, 5: 200 }, { 6: 900, 7: 900, 8: 900, 9: 900, 10: 900 }],
    [{ 1: 900, 2: 800, 3: 700, 4: 600, 5: 300, 6: 200, 7: 100 }, { 9: 600 }],
  ] as const) {
    const scene = makeScene([11, ...Array(11).fill(1)], { cacheBytes: 1 }, { finer, picture, shadows });
    let frames = 0, drawn = 0;
    for (let still = 0; still < 3; frames++) {
      assert.ok(frames < 100, "the scene comes to rest");
      const before = scene.asked();
      if (scene.shadows()) drawn++;
      await scene.picture();
      still = scene.asked() === before ? still + 1 : 0;
    }
    assert.ok(drawn <= 4, `the shadows were drawn ${drawn} times`);
    const open = new Set<number>();
    for (const { label, data } of scene.calls.bufferWrites) if (label === "gosx-hierarchy-tree" && data.length === 4) {
      const word = new DataView(data.buffer).getUint32(0, true), page = word % 0x80000000;
      if (word === page) open.add(page); else open.delete(page);
    }
    for (const page of Object.keys(picture)) assert.ok(open.has(Number(page)), `the picture has page ${page}`);
    assert.equal(open.size, 8, "and the shadows have the rest");
  }
});

// makePages opens an asset of twelve pages whose server answers when the test says so.
function makePages() {
  const { gpuScene, device, calls, context } = loadVisBuffer(FILES), count = 12;
  let asked = 0;
  // A page that has failed is not tried again while the test runs.
  Object.assign(context, { setTimeout() {} });
  const data = gpuScene.decodeDAG(hierarchyAsset([11, ...Array(11).fill(1)], { finer: [...Array.from({ length: 11 }, (_, i) => i + 1), ...Array(11).fill(0)] })).hierarchy;
  const later = data.loaded.splice(1), waiting = new Map<number, (broken?: boolean) => void>(), stopped: number[] = [];
  Object.assign(data, { arriving: false, feedback: true, slots: count, changed() { asked++; }, fetchPage: (page: number, signal: AbortSignal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { stopped.push(page); waiting.delete(page); });
    waiting.set(page, (broken) => { waiting.delete(page); if (broken) reject(new Error("no answer")); else resolve(later[page - 1]); });
  }) });
  const gpu = fakeNotes(calls, device, count), buffer = (label: string) => device.createBuffer({ label, size: 65536, usage: 0 });
  const pages = new gpuScene.ClusterPages(device, data, { vertices: buffer("v"), indices: buffer("i"), meshlets: buffer("m"), tree: buffer("t") });
  const encoder = { clearBuffer: ({ label }: { label: string }, offset: number, size: number) => { calls.clears.push({ label, offset, size }); } };
  return { pages, waiting, stopped, asked: () => asked,
    // frame draws one whose walks leave these notes, those for the shadows only if it draws them.
    async frame(picture: Notes, shadows?: Notes) {
      pages.frame();
      if (shadows) pages.forgetShadows(encoder);
      gpu.clear();
      gpu.note(picture, 0);
      if (shadows) gpu.note(shadows, count);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve));
    } };
}

test("what the shadows need is loaded, however long that takes", async () => {
  const { pages, waiting, stopped, ...scene } = makePages(), frame = (shadows?: Notes) => scene.frame({ 2: 100 }, shadows);
  // Page 2 is in the picture, and page 5 was needed when the shadows were drawn.
  await frame({ 5: 40 });
  for (let i = 0; i < 10; i++) await frame();
  assert.deepEqual([...waiting.keys()].filter((page) => page === 2 || page === 5).sort(), [2, 5]);
  assert.ok(!stopped.includes(5) && !stopped.includes(2));
  // All shadows are drawn again without it.
  await frame({ 7: 40 });
  await frame();
  assert.ok(stopped.includes(5) && waiting.has(7));
  pages.destroy();
});

test("kept shadows are drawn again when no more pages are coming", async () => {
  for (const end of ["arrives", "fails", "is given up"]) {
    const { pages, waiting, asked, frame } = makePages(), first = pages.shadowVersion();
    const both = { 2: 100, 3: 90 };
    await frame(both, {});
    await frame(both);
    waiting.get(2)!();
    await frame(both);
    await frame(both);
    assert.equal(pages.shadowVersion(), first, "page 2 is there, and page 3 will be soon");
    const before = asked();
    if (end !== "is given up") waiting.get(3)!(end === "fails");
    await frame(end === "is given up" ? { 2: 100 } : both);
    assert.ok(asked() > before, `a frame shows it when page 3 ${end}`);
    await frame({ 2: 100 });
    assert.equal(pages.shadowVersion(), first + 1, `page 3 ${end}`);
    for (let i = 0, quiet = asked(); i < 5; i++) {
      await frame({ 2: 100 });
      assert.deepEqual([pages.shadowVersion(), asked()], [first + 1, quiet]);
    }
    pages.destroy();
  }

  // A page that takes long does not hold up the others for ever.
  const { pages, waiting, frame } = makePages(), first = pages.shadowVersion();
  await frame({ 2: 100, 3: 90 }, {});
  await frame({ 2: 100, 3: 90 });
  waiting.get(2)!();
  let frames = 0;
  for (; pages.shadowVersion() === first; frames++) {
    assert.ok(frames < 100);
    await frame({ 2: 100, 3: 90 });
  }
  assert.ok(frames > 20 && waiting.has(3), `${frames} frames`);
  pages.destroy();
});

test("new pages tell whether they are all there is", async () => {
  const scene = makeScene(Array(12).fill(1), { cacheBytes: 1 });
  await loaded(scene);
  // What the shadows need is forgotten only when all of them are drawn again.
  const forgotten = async () => {
    scene.calls.clears.length = 0;
    await scene.picture();
    return scene.calls.clears.filter(({ label, offset }) => label === "gosx-hierarchy-notes" && offset > 0).length;
  };
  assert.equal(await forgotten(), 0);
  scene.pages.push({ lightId: 0, vx: 7, vy: 7 });
  assert.equal(scene.shadows(), 1);
  assert.equal(await forgotten(), 0);
  scene.vis.placements = [1, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(), 3);
  assert.equal(await forgotten(), 1);
  scene.pages.push({ lightId: 0, vx: 2, vy: 1 });
  assert.equal(scene.shadows(), 1);
  let news = scene.newPages()!;
  assert.deepEqual([news.whole, news.levels[0]!.whole, news.levels[0]!.pages.length], [false, false, 1]);
  scene.vis.placements = [2, 0, 0, 0, 0, 0, 99];
  assert.equal(scene.shadows(), 4);
  news = scene.newPages()!;
  assert.deepEqual([news.whole, news.levels[0]!.whole], [true, true]);
});

// The settle kernel itself, run as JavaScript on lists that are full times too
// long. The words that it keeps are in counters.
function settle(counters: number[], full: number, strip: boolean): number {
  const { gpuScene } = SHADERS, code: string = gpuScene.hierarchyWalkWGSL("", ""), start = code.indexOf("{", code.indexOf("fn settle()"));
  const body = code.slice(start + 1, code.indexOf("\n}", start)).replace(/\bvar\b/g, "let").replace(/\b(\d+)u\b/g, "$1").replace(/&(\w+)\[(\w+)\]/g, "$1, $2").replace(/bitcast<u32>/g, "");
  const names = [...code.matchAll(/^const (\w+) = (\w+?)u;/gm)].map(([, name, value]) => [name, Number(value)] as const);
  let said = 0;
  const words = { DROPPED: full > 1 ? 1 : 0, FULLEST: Math.ceil(full * 1024) } as Record<string, number>, at = Object.fromEntries(names);
  for (const [name, value] of Object.entries(words)) counters[at[name]!] = value;
  const row = { x: 1, y: 1, z: 1, w: 0 }, scope = { ...at, counters, drawArgsAndVis: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], notes: [0],
    view: { control: { y: 2 }, hzbSizes: [{}, {}, { x: strip ? 1 : 0 }], offsets: { w: 1 }, viewProj: [row, row, row, row], viewportAndLod: { x: 1, y: 1, z: -1 } },
    atomicLoad: (list: number[], i: number) => list[i] || 0, atomicStore: (list: number[], i: number, value: number) => { list[i] = value; }, atomicOr: (_: unknown, __: number, bits: number) => { said |= bits; },
    max: Math.max, abs: Math.abs, sqrt: Math.sqrt, length: () => 1, vec3f: () => 0, f32: Number, clamp: (v: number, a: number, b: number) => Math.min(Math.max(v, a), b),
    select: (no: unknown, yes: unknown, which: boolean) => which ? yes : no, persistent: (i: number) => counters[i] || 0, coarser: () => Math.max(1, counters[at.COARSER!] || 0) };
  new Function(...Object.keys(scope), body)(...Object.values(scope));
  return said;
}
const SHADERS = loadVisBuffer(FILES), COARSER = 12;

test("strips of new pages leave a full map as coarse as it has to be", () => {
  // Drawn whole at full detail, the map needs four times what the lists hold.
  const counters: number[] = [], due: number[] = [0];
  let whole = 0, holes = 0, broken = false;
  const need = (all: number) => all / Math.max(1, counters[COARSER] || 0) ** 2;
  for (let frame = 0; frame < 300; frame++) {
    const again = due[0] === frame, full = need(again ? 4 : 0.1);
    if (again) { due.shift(); whole++; broken = full > 1; }
    if (broken) holes++;
    // What it says is read three frames later, and then everything is drawn again.
    if (settle(counters, full, !again) & 4) due.push(frame + 3);
  }
  assert.ok(whole <= 4 && holes <= 6, `drawn whole ${whole} times, and ${holes} frames lacked pieces`);
  assert.equal(due.length, 0, "it comes to rest");
  assert.ok(need(4) <= 1);

  // Once there is less to draw, whole pictures bring the detail back.
  for (let i = 0; i < 20; i++) settle(counters, need(0.3), false);
  assert.equal(counters[COARSER], 1);
  assert.equal(settle(counters, 0.3, false), 0);
  assert.equal(settle(counters, 3, true) & 4, 4, "a strip that is too much by itself counts");
});
