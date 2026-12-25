// The pages of virtual shadow maps while the camera or a caster moves: what was
// drawn stays where it belongs, and only what comes into view or has changed is drawn.
import test from "node:test";
import assert from "node:assert/strict";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

type Vec3 = [number, number, number];
interface Record { lightId: number; viewProj: ArrayLike<number> }
interface Frame { vsmLights: Record[]; options: { [key: string]: unknown }; [key: string]: unknown }
interface VSM {
  rendererFrameInputs(ctx: object, buffers: object, host: object): Frame;
  renderVSMFrame(ctx: object): { dirtyPagesRendered: number };
  visiblePageRequests(inverse: ArrayLike<number>, bounds: unknown, lights: Record[], stats: unknown): unknown[];
}

const usage = new Proxy({}, { get: () => 1 });
Object.assign(globalThis, { window: globalThis, GPUBufferUsage: usage, GPUTextureUsage: { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 }, GPUShaderStage: usage });
await import("../runtime/scene3d/vsm-wgpu.ts" as string);
const vsm = (globalThis as unknown as { __gosx_scene3d_vsm_wgpu_api: VSM }).__gosx_scene3d_vsm_wgpu_api;
Object.assign(vsm, await import("../runtime/scene3d/vsm-casters-wgpu.mts"));

const PAGE = 32, AXIS = 16, REACH = 64;

// A sun straight overhead of a ground of 2 * REACH each way: x goes right in its
// map, and z goes down.
const SUN = [1 / REACH, 0, 0, 0, 0, 0, -1 / REACH, 0, 0, -1 / REACH, 0, 0, 0, 0, 0.5, 1];

interface Box { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }
interface Caster { id: string; bounds?: Box; transforms?: ArrayLike<number>; [key: string]: unknown }
interface Casters { meshObjects?: Array<Caster | null>; instancedMeshes?: Array<Caster | null> }

// A box of a size each way around a place on the ground.
const boxAt = (x: number, z: number, size: number): Box => ({ minX: x - size / 2, minY: 0, minZ: z - size / 2, maxX: x + size / 2, maxY: 1, maxZ: z + size / 2 });
const moveTo = (x: number, z: number): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1];
const crate = (id: string, x: number, z: number, size = 1): Caster => ({ id, castShadow: true, vertexCount: 36, directVertices: true, modelMatrix: moveTo(x, z), bounds: boxAt(x, z, size) });
const grove = (id: string, places: Array<[number, number]>): Caster => ({ id, castShadow: true, count: places.length, transforms: Float32Array.from(places.flatMap(([x, z]) => moveTo(x, z))) });
const placesOf = ({ transforms, count }: Caster): Box[] => Array.from({ length: Number(count) }, (_, i) => boxAt(transforms![i * 16 + 12]!, transforms![i * 16 + 14]!, 1));

// What a page of the sun's map holds, seen from above: each caster that is in it, and where.
function contentOf(casters: Casters, page: ArrayLike<number>): string {
  const inside = ({ minX, minZ, maxX, maxZ }: Box) => {
    const x = [minX, maxX].map((at) => page[0]! * at + page[12]!), z = [minZ, maxZ].map((at) => page[9]! * at + page[13]!), hair = 1e-3;
    return Math.max(...x) > hair - 1 && Math.min(...x) < 1 - hair && Math.max(...z) > hair - 1 && Math.min(...z) < 1 - hair;
  };
  const seen: string[] = [];
  const add = (mesh: Caster, box: Box | undefined) => { if (box && inside(box)) seen.push(`${mesh.id} at ${box.minX} ${box.minZ}`); };
  for (const mesh of casters.meshObjects || []) if (mesh?.castShadow) add(mesh, mesh.bounds);
  for (const mesh of casters.instancedMeshes || []) if (mesh?.castShadow) for (const box of placesOf(mesh)) add(mesh, box);
  return seen.sort().join(", ");
}

// A scene whose GPU remembers with which matrix each page of the pool was drawn, and what it holds.
function makeScene(config: object = {}, see = 30) {
  const drawn = new Map<string, { matrix: ArrayLike<number>; content: string }>();
  let table = new Uint32Array(0), at = "";
  const pass = { setPipeline() {}, setBindGroup() {}, draw() {}, end() {}, setScissorRect() {}, setViewport: (x: number, y: number) => { at = x / PAGE + "," + y / PAGE; } };
  const thing = () => ({ createView: () => ({}), destroy() {} });
  const device = checkGPUBindings({
    limits: { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 1 << 27 },
    queue: { writeBuffer(buffer: { label: string }, _: number, data: Uint32Array) { if (buffer.label.endsWith("page-table")) table = data.slice(); } },
    createBuffer: (descriptor: object) => ({ ...descriptor, destroy() {} }), createTexture: thing, createSampler: thing, createBindGroupLayout: thing,
    createPipelineLayout: thing, createBindGroup: thing, createShaderModule: thing, createRenderPipeline: thing, createComputePipeline: thing,
  });
  const owner = { drawState: {} as { [key: string]: unknown }, gpuRes: { textureCache: new Map<string, { loaded: boolean }>() } };
  const bundle: { lights: object[]; meshObjects: object[]; instancedMeshes: object[]; materials?: object[] } = { lights: [{ kind: "directional" }], meshObjects: [{ id: "tree", castShadow: true, vertexCount: 3, modelMatrix: [1, 0, 0] }], instancedMeshes: [] };
  let sun = SUN;
  let calls = 0, reach = REACH;
  return {
    bundle, owner, setSun(matrix: number[]) { sun = matrix; },
    // How far the scene goes each way. The sun's map covers it.
    setReach(of: number) { reach = of; },
    // How many casters the pages of the last frame had to draw.
    calls: () => calls,
    // Draws a frame and returns how many pages it drew.
    frame(eye: Vec3): number {
      const ctx = { device, owner, bundle, environment: { vsm: { pageSize: PAGE, virtualResolution: PAGE * AXIS, physicalPages: 2304,
        clipmapLevels: 4, staticPageCache: true, ...config } }, cameraPos: eye };
      const inputs = vsm.rendererFrameInputs(ctx, {}, {
        computeBounds: (_state: unknown, _device: unknown, of: Casters) => {
          const boxes = of.meshObjects ? [boxAt(0, 0, 2 * reach)] : of.instancedMeshes!.flatMap((mesh) => placesOf(mesh!));
          return { minX: Math.min(...boxes.map((box) => box.minX)), minY: 0, minZ: Math.min(...boxes.map((box) => box.minZ)), maxX: Math.max(...boxes.map((box) => box.maxX)), maxY: 1, maxZ: Math.max(...boxes.map((box) => box.maxZ)) };
        },
        castsShadow: () => true, fitLight: (_light: unknown, bounds: Box) => sun.map((value, i) => i < 12 ? value * REACH / bounds.maxX : value), depthMatrix: (matrix: number[]) => matrix,
        drawCasters: (_state: unknown, _device: unknown, _pass: unknown, matrix: ArrayLike<number>, casters: Casters) => {
          drawn.set(at, { matrix, content: contentOf(casters, matrix) });
          assert.equal(casters.meshObjects!.length, bundle.meshObjects.length, "each caster keeps its place in the list");
          calls += [...casters.meshObjects!, ...casters.instancedMeshes!].filter(Boolean).length;
          return 1;
        },
      });
      calls = 0;
      // Looks straight down on the ground around the eye.
      const inverse = [see, 0, 0, 0, 0, 0, see, 0, 0, 1, 0, 0, eye[0], 0, eye[2], 1];
      const { dirtyPagesRendered } = vsm.renderVSMFrame({ ...ctx, ...inputs, encoder: { beginRenderPass: () => pass },
        visiblePages: (lights: Record[], stats: unknown) => vsm.visiblePageRequests(inverse, inputs.bounds, lights, stats) });
      check(inputs.vsmLights);
      return dirtyPagesRendered;
    },
  };

  // Every page that the picture may read must hold what this frame's own matrix
  // and casters would have drawn there.
  function check(lights: Record[]): void {
    let read = 0;
    const perLight = table.length / lights.length;
    lights.forEach(({ viewProj }, light) => {
      for (let cell = 0; cell < AXIS * AXIS; cell++) {
        const entry = table[light * perLight + cell]!;
        if (entry >>> 30 !== 2) continue;
        read++;
        const { matrix: page, content } = drawn.get((entry & 0xfff) + "," + (entry >>> 12 & 0xfff))!;
        assert.equal(content, contentOf(bundle as Casters, page), "a page holds what is there now");
        const x = cell % AXIS, y = Math.floor(cell / AXIS);
        for (let i = 0; i < 16; i += 4) {
          near(page[i]!, AXIS * viewProj[i]! + (AXIS - 2 * x - 1) * viewProj[i + 3]!);
          near(page[i + 1]!, AXIS * viewProj[i + 1]! + (2 * y + 1 - AXIS) * viewProj[i + 3]!);
        }
      }
    });
    assert.ok(read > 0, "the picture has pages to read");
  }
  function near(a: number, b: number): void { assert.ok(Math.abs(a - b) < 1e-4 * Math.max(1, Math.abs(b)), `a page was drawn with ${a}, and is read with ${b}`); }
}

// Where the middle of the finest level is on the ground.
function middle(viewProj: ArrayLike<number>): [number, number] { return [-viewProj[12]! / viewProj[0]!, -viewProj[13]! / viewProj[9]!]; }

test("the finest level stays around the camera", () => {
  const owner = { drawState: {} }, bundle = { lights: [{ kind: "directional" }] };
  for (const [x, z] of [[0, 0], [20, -35], [-41, 12], [63, 63]] as const) {
    const { vsmLights } = vsm.rendererFrameInputs({ device: {}, owner, bundle, environment: { vsm: { pageSize: PAGE, virtualResolution: PAGE * AXIS, clipmapLevels: 4 } }, cameraPos: [x, 5, z] }, {}, {
      computeBounds: () => ({ minX: -REACH, minY: 0, minZ: -REACH, maxX: REACH, maxY: 1, maxZ: REACH }), castsShadow: () => true, fitLight: () => SUN, depthMatrix: (matrix: number[]) => matrix });
    // It covers 16 units of the ground in 16 pages, and stops at the scene's edge.
    const at = middle(vsmLights[0]!.viewProj), want = [x, z].map((v) => Math.max(-56, Math.min(56, v)));
    assert.ok(Math.abs(at[0] - want[0]!) <= 0.5 && Math.abs(at[1] - want[1]!) <= 0.5, `${at} is around ${want}`);
    assert.deepEqual(middle(vsmLights[3]!.viewProj).map(Math.abs), [0, 0], "the widest level holds the whole scene");
  }
});

test("a moving camera draws only the pages that come into view", () => {
  const scene = makeScene();
  const all = scene.frame([0, 5, 0]);
  assert.ok(all > 600, `the first frame draws every page in view, ${all}`);
  assert.equal(scene.frame([0, 5, 0]), 0, "a still camera draws nothing");
  let total = 0, frames = 0;
  // Three units of the ground, in steps of a tenth, are three pages of the finest level.
  for (let i = 1; i <= 30; i++, frames++) total += scene.frame([i / 10, 5, -i / 20]);
  assert.ok(total > 0 && total < all / 3, `30 frames of a slow flight drew ${total} pages, and one picture has ${all}`);
  // Back again, and a jump that leaves nothing of the finest level.
  for (let i = 30; i >= 0; i--) scene.frame([i / 10, 5, -i / 20]);
  scene.frame([50, 5, 50]);
  scene.frame([-50, 5, -50]);
  assert.equal(scene.frame([-50, 5, -50]), 0);
});

test("pages that are all there already are found where the level has moved to", () => {
  // Five units each way: much less than the finest level holds.
  const scene = makeScene({}, 5);
  for (let i = 0; i <= 20; i++) scene.frame([i / 10, 5, 0]);
  let drawn = 0;
  for (let i = 20; i >= 0; i--) drawn += scene.frame([i / 10, 5, 0]);
  assert.equal(drawn, 0, "the way back needs nothing new");
});

test("a pool that is too small still comes to rest", () => {
  for (const physicalPages of [576, 256, 64]) {
    const scene = makeScene({ physicalPages });
    assert.equal(scene.frame([0, 5, 0]), physicalPages);
    assert.equal(scene.frame([0, 5, 0]), 0, `${physicalPages} pages`);
    for (let i = 1; i <= 30; i++) scene.frame([i / 10, 5, i / 20]);
    scene.frame([3, 5, 2]);
    assert.equal(scene.frame([3, 5, 2]), 0, `${physicalPages} pages after a flight`);
  }
});

test("without the cache every page in view is drawn again, and no other", () => {
  const scene = makeScene({ staticPageCache: false });
  const all = scene.frame([0, 5, 0]);
  assert.equal(scene.frame([0, 5, 0]), all);
  scene.frame([40, 5, 40]);
  assert.equal(scene.frame([0, 5, 0]), all, "pages that are out of view stay as they are");
});

test("a light that comes back does not find its old pages", () => {
  const scene = makeScene();
  const all = scene.frame([0, 5, 0]);
  const second = { kind: "directional" };
  scene.bundle.lights.push(second);
  const both = scene.frame([0, 5, 0]);
  assert.ok(both >= all, `a second sun draws its own pages, ${both}`);
  scene.bundle.lights.pop();
  scene.bundle.meshObjects[0] = { id: "tree", castShadow: true, vertexCount: 3, modelMatrix: [1, 0, 9] };
  scene.frame([0, 5, 0]);
  scene.bundle.lights.push(second);
  assert.equal(scene.frame([0, 5, 0]), both, "the tree has moved since the second sun was there");
});

test("pages are drawn again when the renderer draws a mesh that it left out before", () => {
  const scene = makeScene(), [tree] = scene.bundle.meshObjects;
  const draw = (marks: object) => { scene.bundle.meshObjects[0] = { ...tree, ...marks }; return scene.frame([0, 5, 0]); };
  const all = draw({ viewCulled: false, shadowCulled: false });
  assert.equal(draw({ viewCulled: true, shadowCulled: false }), 0, "out of sight");
  assert.equal(draw({ viewCulled: true, shadowCulled: true }), all, "hidden");
  assert.equal(draw({ viewCulled: false, shadowCulled: false }), all, "shown again");
  // Without shadowCulled, the renderer draws no shadow for a mesh out of sight.
  assert.equal(draw({ viewCulled: true }), all);
  assert.equal(draw({ viewCulled: false }), all, "in sight again");
});

test("a caster that moves draws only the pages under it again", () => {
  const scene = makeScene();
  scene.bundle.meshObjects = [crate("house", -8, -8, 6), crate("ball", 0, 0)];
  scene.bundle.instancedMeshes = [grove("trees", [[5, 5], [9, -3], [-12, 4]])];
  const all = scene.frame([0, 5, 0]);
  const few = (what: string) => {
    const pages = scene.frame([0, 5, 0]);
    // In each of the four levels, a caster of one unit reaches into four pages at most where it was and as many where it is.
    assert.ok(pages > 0 && pages <= 32, `${what} drew ${pages} of ${all} pages`);
    assert.equal(scene.frame([0, 5, 0]), 0, `${what}, and then stood still`);
  };
  for (let i = 1; i <= 20; i++) { scene.bundle.meshObjects[1] = crate("ball", i / 7, i / 11); few("the ball rolled"); }
  scene.bundle.meshObjects.push(crate("box", 12, 12)); few("a box fell");
  scene.bundle.meshObjects.splice(1, 1); few("the ball went away");
  scene.bundle.instancedMeshes = [grove("trees", [[5, 5], [9.5, -3], [-12, 4]])]; few("one tree of a grove moved");
  scene.bundle.instancedMeshes = []; assert.ok(scene.frame([0, 5, 0]) < all / 3, "the grove went away");
});

test("many random changes leave no page behind", () => {
  let seed = 7;
  const random = (below: number) => (seed = Math.imul(seed, 48271) >>> 0) % 1009 / 1009 * below;
  const place = (): [number, number] => [random(40) - 20, random(40) - 20];
  const scene = makeScene({}, 12), { bundle } = scene;
  bundle.meshObjects = Array.from({ length: 12 }, (_, i) => crate("mesh " + i, ...place(), 0.3 + random(4)));
  bundle.instancedMeshes = [grove("a", [place(), place(), place()]), grove("b", [place()])];
  const eye: Vec3 = [0, 5, 0];
  for (let i = 0; i < 150; i++) {
    const at = Math.floor(random(bundle.meshObjects.length)), which = Math.floor(random(7));
    const mesh = bundle.meshObjects[at] as Caster;
    if (which === 0 && bundle.meshObjects.length > 4) bundle.meshObjects.splice(at, 1);
    else if (which === 1) bundle.meshObjects.splice(at, 0, crate("new " + i, ...place(), 0.3 + random(4)));
    else if (which === 2) bundle.instancedMeshes[0] = grove("a", Array.from({ length: Math.floor(random(5)) }, place));
    else if (which === 3) { // in place, as a program that keeps its list does
      const trees = bundle.instancedMeshes[1] as Caster & { transforms: Float32Array };
      trees.transforms.set(moveTo(...place()));
    } else if (which === 4) bundle.meshObjects[at] = { ...mesh, castShadow: !mesh.castShadow };
    else if (which === 5) { eye[0] += random(4) - 2; eye[2] += random(4) - 2; }
    else bundle.meshObjects[at] = crate(mesh.id, ...place(), 0.3 + random(4));
    scene.frame(eye); // checks every page
  }
});

test("what the renderer hands over reaches the pages", () => {
  const scene = makeScene(), { owner, bundle } = scene, frame = () => scene.frame([0, 5, 0]);
  bundle.meshObjects = [{ ...crate("leaf", 0, 0), materialIndex: 0 }];
  bundle.materials = [{ alphaCutoff: 0.5, texture: "leaf.png" }];
  const all = frame(), few = (what: string) => { const pages = frame(); assert.ok(pages > 0 && pages <= 32, `${what} drew ${pages} of ${all} pages`); };
  assert.equal(frame(), 0);
  owner.gpuRes.textureCache.set("leaf.png", { loaded: true });
  few("a cut-out whose picture has arrived");
  assert.equal(frame(), 0);
  // Grass that the graphics card grows, and that may sway.
  owner.drawState.proceduralGeometry = { drawShadow() {}, shadowBounds: boxAt(5, 5, 1) };
  few("grass that has come");
  few("grass that sways");
  owner.drawState.proceduralGeometry = null;
  few("grass that is gone");
  assert.equal(frame(), 0);
  owner.drawState.deformableSkipIds = new Set(["leaf"]);
  assert.equal(frame(), all, "a cloth may hang anywhere");
  assert.equal(frame(), all);
});

test("no page keeps a caster that has moved out of sight", () => {
  // Nothing in view changes, but a mirror also reads the pages behind the camera.
  const scene = makeScene({}, 3), away: Vec3 = [-10, 5, 0];
  scene.bundle.meshObjects = [crate("near", 0, 0), crate("far", 20, 0)];
  scene.frame([20, 5, 0]);
  scene.frame(away);
  assert.equal(scene.frame(away), 0);
  scene.bundle.meshObjects[1] = crate("far", 23, 3);
  scene.frame(away); // checks every page that may be read
});

test("a caster outside a level's map changes nothing in it", () => {
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const scene = makeScene({}, 8), eye: Vec3 = [-10 * x, 5, -10 * z];
    for (let i = 0; i < 9; i++) {
      scene.bundle.meshObjects = [crate("far", 20 * x + i / 3, 20 * z + i / 3)];
      assert.equal(scene.frame(eye) === 0, i > 0, `to ${x} ${z}`);
    }
  }
});

test("casters are compared only where pages are kept", () => {
  let compared = 0;
  const tree = { ...crate("tree", 0, 0), get geometryRevision() { compared++; return 1; } };
  for (const staticPageCache of [true, false]) {
    const scene = makeScene({ staticPageCache });
    scene.bundle.meshObjects = [tree];
    scene.frame([0, 5, 0]);
    assert.equal(compared > 0, staticPageCache);
    compared = 0;
  }
});

test("the sun's map stays while the edge of the scene moves in it", () => {
  const scene = makeScene(), all = scene.frame([0, 5, 0]);
  scene.setReach(REACH - 2);
  assert.equal(scene.frame([0, 5, 0]), 0);
  scene.setReach(REACH + 2);
  assert.ok(scene.frame([0, 5, 0]) > all * 0.9, "the scene has outgrown it");
  for (const more of [1, 3, 2, 4]) { scene.setReach(REACH + more); assert.equal(scene.frame([0, 5, 0]), 0, "there is room for more"); }
  // Another caster comes, and the map is as sharp as it can be again.
  scene.setReach(REACH - 2);
  assert.equal(scene.frame([0, 5, 0]), 0);
  scene.bundle.meshObjects.push(crate("model", 0, 0));
  assert.ok(scene.frame([0, 5, 0]) > all * 0.9);
  assert.equal(scene.frame([0, 5, 0]), 0);
});

test("a page draws only the casters that reach into it", () => {
  const scene = makeScene();
  scene.bundle.meshObjects = Array.from({ length: 100 }, (_, i) => crate("crate " + i, i % 10 * 5 - 22, Math.floor(i / 10) * 5 - 22));
  const pages = scene.frame([0, 5, 0]);
  assert.ok(scene.calls() < 100 * 4 * 4, `${pages} pages drew ${scene.calls()} casters`);
  // Nobody knows how far a body goes that a simulation or a shader of the scene's own moves.
  scene.bundle.meshObjects = [{ ...crate("cloth", 0, 0), computedMorph: {} }];
  assert.equal(scene.frame([0, 5, 0]), pages);
  assert.equal(scene.calls(), pages);
});

test("a sun that turns draws everything again", () => {
  const scene = makeScene();
  const all = scene.frame([3, 5, 3]);
  scene.setSun(SUN.map((value, i) => i === 4 ? 0.001 : value));
  assert.equal(scene.frame([3, 5, 3]), all);
});

test("in a wide scene, the finest shadows start over first when the sun turns", () => {
  const scene = makeScene(), wide = SUN.map((value, i) => i < 14 ? value / 100 : value);
  // Turned about the vertical by so many texels of the widest level at its edge.
  const turn = (texels: number) => {
    const angle = texels / (PAGE * AXIS / 2), c = Math.cos(angle), s = Math.sin(angle);
    scene.setSun(wide.map((value, i) => i === 0 || i === 9 ? value * c : i === 8 ? s * wide[0]! : i === 1 ? -s * wide[9]! : value));
    return scene.frame([0, 5, 0]);
  };
  const all = turn(0);
  assert.equal(turn(0), 0);
  assert.equal(turn(0.001), 0, "nobody can see that");
  const some = turn(0.1);
  assert.ok(some > 0 && some < all, `${some} of ${all} pages`);
  assert.equal(turn(2), all);
  let slowly = 0;
  for (let i = 1; i <= 40; i++) slowly += turn(2 + i / 100);
  assert.ok(slowly > 0, "many steps that nobody can see add up");
});

test("the light's box holds the copies and what has no mesh", () => {
  const copies = { minX: -50, minY: 0, minZ: 2, maxX: 4, maxY: 90, maxZ: 5 }, grass = { minX: 0, minY: -7, minZ: 0, maxX: 1, maxY: 0, maxZ: 300 };
  const fit = (drawState: object, meshes: object | undefined) => vsm.rendererFrameInputs({ device: {}, owner: { drawState }, bundle: { lights: [{ kind: "directional" }] },
    environment: { vsm: { pageSize: PAGE } } }, {}, { computeBounds: (_state: unknown, _device: unknown, _bundle: unknown, none: unknown = { minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 }) => meshes || none,
      castsShadow: () => true, fitLight: () => SUN, depthMatrix: (matrix: number[]) => matrix }).bounds;
  const box = { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 };
  assert.deepEqual(fit({}, undefined), { min: [-10, -10, -10], max: [10, 10, 10] });
  assert.deepEqual(fit({ meshletBounds: copies }, undefined), { min: [-50, 0, 2], max: [4, 90, 5] });
  assert.deepEqual(fit({ meshletBounds: copies, proceduralGeometry: { shadowBounds: grass } }, box), { min: [-50, -7, -1], max: [4, 90, 300] });
});

test("the light's box does not change with what the camera sees", () => {
  // The renderer leaves out what is out of view, and a mesh that the program has hidden is out of view for shadows too.
  const seen = (meshObjects: object[]) => {
    const reach: number[] = [];
    vsm.rendererFrameInputs({ device: {}, owner: { drawState: {} }, bundle: { lights: [], meshObjects, instancedMeshes: ["grass"] }, environment: { vsm: {} } }, {}, {
      computeBounds: (_state: unknown, _device: unknown, bundle: { meshObjects: Array<{ viewCulled?: boolean; reach: number }>; instancedMeshes: string[] }) => {
        assert.deepEqual(bundle.instancedMeshes, ["grass"]);
        for (const mesh of bundle.meshObjects) if (!mesh.viewCulled) reach.push(mesh.reach);
        return null;
      } });
    return reach;
  };
  const meshes = [{ reach: 1 }, { reach: 2, viewCulled: false, shadowCulled: false }, { reach: 3, viewCulled: true, shadowCulled: false }, { reach: 4, viewCulled: true, shadowCulled: true }, { reach: 5, viewCulled: true }];
  assert.deepEqual(seen(meshes), [1, 2, 3]);
  assert.equal(meshes[2]!.viewCulled, true, "the renderer's own mesh stays as it is");
});
