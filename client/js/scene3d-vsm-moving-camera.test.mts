// The pages of virtual shadow maps while the camera moves: what was drawn stays
// where it belongs, and only what comes into view is drawn.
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

const PAGE = 32, AXIS = 16, REACH = 64;

// A sun straight overhead of a ground of 2 * REACH each way: x goes right in its
// map, and z goes down.
const SUN = [1 / REACH, 0, 0, 0, 0, 0, -1 / REACH, 0, 0, -1 / REACH, 0, 0, 0, 0, 0.5, 1];

// A scene whose GPU remembers with which matrix each page of the pool was drawn.
function makeScene(config: object = {}, see = 30) {
  const drawn = new Map<string, ArrayLike<number>>();
  let table = new Uint32Array(0), at = "";
  const pass = { setPipeline() {}, setBindGroup() {}, draw() {}, end() {}, setScissorRect() {}, setViewport: (x: number, y: number) => { at = x / PAGE + "," + y / PAGE; } };
  const thing = () => ({ createView: () => ({}), destroy() {} });
  const device = checkGPUBindings({
    limits: { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 1 << 27 },
    queue: { writeBuffer(buffer: { label: string }, _: number, data: Uint32Array) { if (buffer.label.endsWith("page-table")) table = data.slice(); } },
    createBuffer: (descriptor: object) => ({ ...descriptor, destroy() {} }), createTexture: thing, createSampler: thing, createBindGroupLayout: thing,
    createPipelineLayout: thing, createBindGroup: thing, createShaderModule: thing, createRenderPipeline: thing, createComputePipeline: thing,
  });
  const owner = { drawState: {} };
  const bundle = { lights: [{ kind: "directional" }], meshObjects: [{ id: "tree", castShadow: true, vertexCount: 3, modelMatrix: [1, 0, 0] }] as object[] };
  let sun = SUN;
  return {
    bundle, setSun(matrix: number[]) { sun = matrix; },
    // Draws a frame and returns how many pages it drew.
    frame(eye: Vec3): number {
      const ctx = { device, owner, bundle, environment: { vsm: { pageSize: PAGE, virtualResolution: PAGE * AXIS, physicalPages: 2304,
        clipmapLevels: 4, staticPageCache: true, ...config } }, cameraPos: eye };
      const inputs = vsm.rendererFrameInputs(ctx, {}, {
        computeBounds: () => ({ minX: -REACH, minY: 0, minZ: -REACH, maxX: REACH, maxY: 1, maxZ: REACH }),
        castsShadow: () => true, fitLight: () => sun, depthMatrix: (matrix: number[]) => matrix,
        drawCasters: (_state: unknown, _device: unknown, _pass: unknown, matrix: ArrayLike<number>) => { drawn.set(at, matrix); return 1; },
      });
      // Looks straight down on the ground around the eye.
      const inverse = [see, 0, 0, 0, 0, 0, see, 0, 0, 1, 0, 0, eye[0], 0, eye[2], 1];
      const { dirtyPagesRendered } = vsm.renderVSMFrame({ ...ctx, ...inputs, encoder: { beginRenderPass: () => pass },
        visiblePages: (lights: Record[], stats: unknown) => vsm.visiblePageRequests(inverse, inputs.bounds, lights, stats) });
      check(inputs.vsmLights);
      return dirtyPagesRendered;
    },
  };

  // Every page that the picture may read must hold what this frame's own matrix
  // would have drawn there.
  function check(lights: Record[]): void {
    let read = 0;
    const perLight = table.length / lights.length;
    lights.forEach(({ viewProj }, light) => {
      for (let cell = 0; cell < AXIS * AXIS; cell++) {
        const entry = table[light * perLight + cell]!;
        if (entry >>> 30 !== 2) continue;
        read++;
        const page = drawn.get((entry & 0xfff) + "," + (entry >>> 12 & 0xfff))!;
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
