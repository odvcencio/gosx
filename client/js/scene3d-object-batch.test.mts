import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type {
  Forward, SceneBuiltBundle, SceneBundleArgs, SceneBundleCamera, SceneCapability, SceneCommand, SceneFrameAPI, SceneFrameDriver,
  SceneMeshRecord, SceneObjectRecord, SceneRendererCapabilities, SceneState,
} from "./runtime-test-harness.ts";

// A stand-in for an element that a stylesheet rule can match.
interface StyledElement {
  attributes: Record<string, string>; children: StyledElement[]; parentNode: StyledElement | null;
  getAttribute(name: string): string | null; setAttribute(name: string, value: string): void;
  appendChild(child: StyledElement): void; removeChild(child: StyledElement): void;
}
interface StyledMount extends StyledElement {
  __gosxScene3DSentinels: Map<string, StyledElement>; __gosxScene3DCSSRevision: number;
  querySelector(selector: string): null;
}
type StyleRule = [matches: (el: StyledElement, mount: StyledMount) => boolean | undefined, properties: Record<string, string>];

// One draw for the objects that share a geometry and a material. Slot n holds sourceObjects[n].
interface ObjectBatch extends SceneMeshRecord {
  count: number; instanceCount: number; transforms: Float32Array; pickable: boolean; shadowCulled: boolean;
  sourceObjects: SceneObjectRecord[]; sourceObjectIds: string[]; sourceObjectIndices: ArrayLike<number>;
  // The slots written for this frame, as pairs of a first slot and an end.
  _gosxTransformChange: { revision: number; full: boolean; ranges: number[] };
}
interface BatchBundle extends SceneBuiltBundle { instancedMeshes: ObjectBatch[] }
interface PreparedScene { ir: BatchBundle; rebuilds: number; pbrPasses: { alpha: SceneMeshRecord[] } }
interface BatchState extends SceneState {
  camera: SceneBundleCamera; environment: object; _modelStatusMount?: StyledMount;
  _gosxMotionRuntimeBindings?: Map<string, Map<string, { binding: { target: string; property: string }; value: number }>>;
}
interface BatchSceneAPI extends SceneFrameAPI<BatchState> {
  createSceneState(props: { scene: object }, capability?: SceneCapability | null): BatchState;
  createSceneRenderBundle(...frame: SceneBundleArgs): BatchBundle;
  prepareScene(bundle: object, camera: object, viewport: object, previous: PreparedScene | null, cssContext: object | null): PreparedScene;
  applySceneCommands(state: BatchState, commands: SceneCommand[]): void;
  normalizeSceneEnvironment(raw: object, previous: object | null): object;
  sceneTryRetainedCamera(bundle: BatchBundle, camera: SceneBundleCamera): boolean;
  sceneRaycastPick(
    x: number, y: number, width: number, height: number, camera: SceneBundleCamera, bundle: BatchBundle,
  ): { object: SceneObjectRecord } | null;
}

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness } = require("./runtime-test-harness.ts");

const harness = createBoardWebGPUHarness({ fresh: true });
const sceneAPI = async (): Promise<BatchSceneAPI> => (await harness).env.context.__gosx_scene3d_api;

const COUNT = 10_000;
// Eight geometry and material pairs, assigned round-robin.
function authored(i: number, extra: Record<string, unknown> = {}) {
  const shape = i % 8;
  return {
    id: "o" + i, kind: "box", size: 1 + (shape % 4), color: shape < 4 ? "#ff0000" : "#00ff00", wireframe: false,
    x: (i % 100) * 3, y: 0, z: Math.floor(i / 100) * 3, ...extra,
  };
}

// One mounted scene: the same state, object records and primitive meshes are
// reused between frames, as the mount does.
async function mountScene(props: object[], capabilities: SceneRendererCapabilities = { retainedGeometry: true }, mount: StyledMount | null = null) {
  const api = await sceneAPI();
  const state = api.createSceneState({ scene: { objects: props } }, null);
  let previous: PreparedScene | null = null;
  if (mount) state._modelStatusMount = mount;
  return {
    api, state,
    frame() {
      const bundle = api.createSceneRenderBundle(640, 480, "#000", state.camera, api.sceneStateObjects(state), [], [], [], [],
        state.environment, 0, [], [], [], [], [], 0, false, capabilities, state);
      const rebuildsBefore = previous ? previous.rebuilds : 0;
      previous = api.prepareScene(bundle, bundle.camera, { width: 640, height: 480 }, previous,
        mount && { mount, sentinels: mount.__gosxScene3DSentinels });
      const changes = bundle.instancedMeshes.map((batch) => {
        // No pass of the main view reads this record, so nothing is uploaded.
        if (batch.viewCulled && batch.shadowCulled) return 0;
        const change = batch._gosxTransformChange;
        const fresh = this.seen.get(batch.id) !== change.revision;
        this.seen.set(batch.id, change.revision);
        if (!fresh) return 0;
        if (change.full) return batch.count * 64;
        let rows = 0;
        for (let i = 0; i < change.ranges.length; i += 2) rows += change.ranges[i + 1] - change.ranges[i];
        return rows * 64;
      });
      return {
        bundle,
        resolved: previous.ir,
        rebuilds: previous.rebuilds - rebuildsBefore,
        // The planner walks every meshObjects record to build its signature.
        rescanned: bundle.meshObjects.length,
        batches: bundle.instancedMeshes.length,
        bytes: changes.reduce((a, b) => a + b, 0),
      };
    },
    seen: new Map<string, number>(),
    // Through a scene command, as a program, hub or island moves an object.
    move(id: string, patch: Record<string, unknown>) { api.applySceneCommands(state, [{ kind: 2, objectId: id, data: patch }]); },
    // For what a mount writes onto a record itself and no command carries.
    assign(id: string, patch: Record<string, unknown>) { Object.assign(state.objects.get(id)!, patch); },
  };
}

type Frame = ReturnType<Awaited<ReturnType<typeof mountScene>>["frame"]>;
const counts = ({ rebuilds, rescanned, batches, bytes }: Frame) => ({ rebuilds, rescanned, batches, bytes });
// For counts over the whole grid, most of which the default camera cannot see.
const everything = { retainedGeometry: true, batchViewCulling: false };

test("10,000 objects sharing 8 geometries and materials make 8 batches with per-slot writes", async () => {
  const scene = await mountScene(Array.from({ length: COUNT }, (_, i) => authored(i)), everything);
  assert.deepEqual(counts(scene.frame()), { rebuilds: 1, rescanned: 0, batches: 8, bytes: COUNT * 64 });
  const still = scene.frame();
  assert.deepEqual(counts(still), { rebuilds: 0, rescanned: 0, batches: 8, bytes: 0 }, "nothing moves");
  // A renderer may upload again for a change that still says full.
  assert.equal(still.bundle.instancedMeshes.some((b) => b._gosxTransformChange.full), false);

  scene.move("o123", { x: 999 });
  const one = scene.frame();
  assert.deepEqual(counts(one), { rebuilds: 0, rescanned: 0, batches: 8, bytes: 64 }, "one object moves");
  const batch = one.bundle.instancedMeshes.find((b) => b.sourceObjectIds.includes("o123"))!;
  const slot = batch.sourceObjectIds.indexOf("o123");
  assert.deepEqual([...batch._gosxTransformChange.ranges], [slot, slot + 1]);
  assert.equal(batch.transforms[slot * 16 + 12], 999);
  assert.equal(batch.sourceObjects[slot].id, "o123");
  assert.equal(batch.sourceObjectIndices[slot], 123);
  assert.equal(batch.bounds.maxX >= 999, true);

  for (let i = 0; i < COUNT; i++) scene.move("o" + i, { y: 5 });
  assert.deepEqual(counts(scene.frame()), { rebuilds: 0, rescanned: 0, batches: 8, bytes: COUNT * 64 }, "all move");
});

test("10,000 unbatched objects: moving keeps the cached plan and mirroring misses it", async () => {
  // Depth writes off keeps each object on its own draw, so the planner sees all of them.
  const scene = await mountScene(Array.from({ length: COUNT }, (_, i) => authored(i, { depthWrite: false })));
  const expect = (rebuilds: number, label: string) =>
    assert.deepEqual(counts(scene.frame()), { rebuilds, rescanned: COUNT, batches: 0, bytes: 0 }, label);
  expect(1, "first frame");
  expect(0, "nothing moves");
  scene.move("o7", { x: 50, rotationY: 1 });
  expect(0, "one object moves");
  for (let i = 0; i < COUNT; i++) scene.move("o" + i, { y: 2 });
  expect(0, "all move");
});

test("mirroring a retained mesh rebuilds the plan and translucent meshes stay depth sorted on a cache hit", async () => {
  const api = await sceneAPI();
  const record = (id: string, z: number) => ({
    id, kind: "box", materialIndex: 0, vertexOffset: 0, vertexCount: 3, retainedGeometry: true, directVertices: true,
    geometryRevision: 0, depthCenter: z,
    modelMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1]),
  });
  const bundle = { camera: {}, materials: [{ opacity: 0.5, renderPass: "alpha" }], meshObjects: [record("a", 1), record("b", 2)] };
  const prepare = (previous: PreparedScene | null) => api.prepareScene(bundle, bundle.camera, { width: 1, height: 1 }, previous, null);
  let plan = prepare(null);
  assert.deepEqual(Array.from(plan.pbrPasses.alpha, (o) => o.id), ["b", "a"]);
  bundle.meshObjects = [record("a", 3), record("b", 2)];
  let next = prepare(plan);
  assert.equal(next, plan, "moving hits the cache");
  assert.equal(next.rebuilds, 1);
  assert.deepEqual(Array.from(next.pbrPasses.alpha, (o) => o.id), ["a", "b"], "nearer mesh now draws last");
  bundle.meshObjects[0].modelMatrix[0] = -1;
  next = prepare(plan);
  assert.equal(next.rebuilds, 2, "mirroring misses the cache");
});

test("objects that need their own draw are not batched", async () => {
  const special: Record<string, Record<string, unknown>> = {
    cutaway: {},
    overlay: { overlay: "always" },
    transparent: { opacity: 0.4, blendMode: "alpha" },
    mirrored: { scaleX: -1 },
    custom: { customFragmentWGSL: "fn f() {}" },
    cssVar: { color: "var(--tint)" },
    selected: { selected: true },
    interactive: { interactive: true },
    morph: {},
    hidden: { visible: false },
  };
  const names = Object.keys(special);
  const props = names.flatMap((name) => [0, 1].map((n) => ({ ...authored(0), id: name + n, ...special[name] })));
  props.push(authored(0, { id: "plain0" }), authored(0, { id: "plain1" }));
  const scene = await mountScene(props);
  // The runtime sets these two on mounted objects; they are not authored props.
  for (const n of [0, 1]) {
    scene.assign("cutaway" + n, { cutaway: new Float32Array(8) });
    scene.assign("morph" + n, { computedMorph: { weights: [1] } });
  }
  const { bundle } = scene.frame();
  const batched = bundle.instancedMeshes.flatMap((b) => [...b.sourceObjectIds]);
  assert.deepEqual(Array.from(batched).sort(), ["plain0", "plain1"]);
});

test("shadow flags split batches and a hidden member leaves no gap", async () => {
  const props = [0, 1, 2].map((i) => authored(0, { id: "c" + i, x: i - 1, castShadow: true }));
  props.push(...[0, 1].map((i) => authored(0, { id: "r" + i, x: i, receiveShadow: true })));
  const scene = await mountScene(props);
  const { bundle } = scene.frame();
  assert.deepEqual(Array.from(bundle.instancedMeshes, (b) => [b.castShadow, b.receiveShadow, b.count]).sort(), [[false, true, 2], [true, false, 3]]);
  scene.move("c0", { visible: false });
  const next = scene.frame();
  const casters = next.bundle.instancedMeshes.find((b) => b.castShadow)!;
  // The last object moves into the gap; the one before it stays put.
  assert.deepEqual([...casters.sourceObjectIds], ["c2", "c1"]);
  assert.deepEqual([casters.transforms[12], casters.transforms[28]], [1, 0]);
  assert.equal(casters.transforms.length, 32);
});

// A mounted element tree with a stylesheet: each rule says which elements it
// matches and what it sets. Unset properties are inherited.
async function styledMount(rules: StyleRule[]) {
  const h = await harness;
  const element = (): StyledElement => {
    const attributes: Record<string, string> = {};
    const children: StyledElement[] = [];
    return {
      attributes, children, parentNode: null,
      getAttribute: (name) => attributes[name] ?? null,
      setAttribute(name, value) { attributes[name] = String(value); },
      appendChild(child) { child.parentNode = this; children.push(child); },
      removeChild(child) { children.splice(children.indexOf(child), 1); child.parentNode = null; },
    };
  };
  const mount: StyledMount = Object.assign(element(), {
    __gosxScene3DSentinels: new Map(), __gosxScene3DCSSRevision: 0, querySelector: () => null,
  });
  const context = h.env.context;
  const restore = { style: context.window.getComputedStyle, create: context.document.createElement };
  let reads = 0;
  context.document.createElement = () => element();
  context.window.getComputedStyle = (target: StyledElement) => {
    reads++;
    const values: Record<string, string> = {};
    for (const node of target === mount ? [mount] : [mount, target]) {
      for (const [matches, properties] of rules) if (matches(node, mount)) Object.assign(values, properties);
    }
    return { getPropertyValue: (name: string) => values[name] || "" };
  };
  return {
    mount,
    reads: () => reads,
    sentinel(id: string) {
      const node = element();
      node.setAttribute("data-gosx-scene-node", id);
      mount.appendChild(node);
      mount.__gosxScene3DSentinels.set(id, node);
      return node;
    },
    release() { context.window.getComputedStyle = restore.style; context.document.createElement = restore.create; },
  };
}

const byId = (id: string) => (el: StyledElement) => el.getAttribute("data-gosx-scene-node") === id;

// The material each object ends up drawn with, after stylesheet rules.
function drawnWith(frame: Frame) {
  const out: Record<string, string> = {};
  const look = (record: SceneMeshRecord) => {
    const m = frame.resolved.materials[record.materialIndex];
    return [m.color, m.roughness, m.metalness, m.opacity].join(" ");
  };
  for (const object of frame.resolved.meshObjects) out[object.id] = look(object);
  for (const batch of frame.resolved.instancedMeshes) for (const id of batch.sourceObjectIds) out[id] = look(batch);
  return out;
}

const styleCases: [name: string, rules: StyleRule[]][] = [
  ["a rule on one object's id", [[byId("o8"), { "--mesh-color": "#123456" }]]],
  ["an attribute rule on one object", [[(el) => el.getAttribute("data-gosx-scene-node")?.endsWith("16"), { "--mesh-roughness": "0.9" }]]],
  ["a translucent object", [[byId("o8"), { "--mesh-opacity": "0.5" }]]],
  ["a default for the whole mount", [[(el, mount) => el === mount, { "--mesh-color": "#abcdef", "--mesh-metalness": "0.4" }]]],
  ["a translucent default", [[(el, mount) => el === mount, { "--material-opacity": "0.5" }]]],
];
for (const [name, rules] of styleCases) {
  test(name + " looks the same batched and unbatched", async () => {
    const styled = await styledMount(rules);
    try {
      const props = () => Array.from({ length: 24 }, (_, i) => authored(i, { x: (i % 5) - 2, z: 0 }));
      const separate = (await mountScene(props(), { retainedGeometry: true, objectBatches: false }, styled.mount)).frame();
      const scene = await mountScene(props(), { retainedGeometry: true }, styled.mount);
      // The first frame has no elements yet; the second has them.
      const first = scene.frame();
      assert.deepEqual(drawnWith(first), drawnWith(separate), "first frame");
      for (let i = 0; i < 24; i++) styled.sentinel("o" + i);
      assert.deepEqual(drawnWith(scene.frame()), drawnWith(separate), "with elements");
      assert.equal(styled.mount.children.length, 24, "temporary elements are removed");
    } finally {
      styled.release();
    }
  });
}

test("only the object a rule targets leaves its batch, and a class added later is seen", async () => {
  const styled = await styledMount([
    [byId("o8"), { "--mesh-color": "#123456" }],
    [(el, mount) => mount.getAttribute("class") === "lit" && byId("o16")(el), { "--mesh-color": "#fedcba" }],
    [(el) => el.getAttribute("class") === "hot", { "--mesh-roughness": "0.1" }],
  ]);
  try {
    const scene = await mountScene(Array.from({ length: 32 }, (_, i) => authored(i, { x: (i % 5) - 2, z: 0 })), undefined, styled.mount);
    const sentinels = Array.from({ length: 32 }, (_, i) => styled.sentinel("o" + i));
    const own = () => Array.from(scene.frame().bundle.meshObjects, (o) => o.id).sort();
    assert.deepEqual(own(), ["o8"]);
    const reads = styled.reads();
    own();
    assert.equal(styled.reads() - reads < 8, true, "a still scene does not read every element again");
    styled.mount.setAttribute("class", "lit");
    styled.mount.__gosxScene3DCSSRevision++;
    assert.deepEqual(own(), ["o16", "o8"]);
    sentinels[24]!.setAttribute("class", "hot");
    assert.deepEqual(own(), ["o16", "o24", "o8"]);
  } finally {
    styled.release();
  }
});

// 150,000 vertices, so 50,000 triangles.
// Built in the runtime's realm: retention checks `instanceof Float32Array`.
const heavy = (Float32: Float32ArrayConstructor) => {
  const count = 150_000;
  const positions = new Float32(count * 3);
  for (let i = 0; i < count; i++) positions.set([(i % 3) * 0.1, ((i + 1) % 3) * 0.1, 0], i * 3);
  return { immutable: true, revision: 0, count, positions, normals: new Float32(count * 3), uvs: new Float32(count * 2), tangents: new Float32(count * 4) };
};

for (const castShadow of [false, true]) {
  test("200 heavy objects with 5 in view submit 5 objects' triangles" + (castShadow ? " and cast from all 200" : ""), async () => {
    const vertices = heavy(require("node:vm").runInContext("Float32Array", (await harness).env.context));
    const scene = await mountScene(Array.from({ length: 200 }, (_, i) =>
      ({ id: "h" + i, kind: "gltf-mesh", color: "#ff0000", wireframe: false, castShadow, x: i < 5 ? i - 2 : 500 + i, y: 0, z: 0 })));
    // The mount loads geometry onto the state objects; props cannot carry it.
    for (let i = 0; i < 200; i++) scene.assign("h" + i, { vertices });
    const submitted = (bundle: BatchBundle, pass: "color" | "shadow") => bundle.instancedMeshes.reduce((sum, b) => {
      const culled = pass === "color" ? b.viewCulled : (b.shadowCulled ?? b.viewCulled) || !b.castShadow;
      return sum + (culled ? 0 : b.count * b.vertices.count / 3);
    }, 0);
    const first = scene.frame();
    assert.equal(submitted(first.bundle, "color"), 5 * 50_000);
    assert.equal(submitted(first.bundle, "shadow"), castShadow ? 200 * 50_000 : 0);
    assert.equal(first.bytes, (castShadow ? 200 : 5) * 64);
    assert.equal(first.bundle.instancedMeshes.flatMap((b) => [...b.sourceObjectIds]).length, 200, "every object keeps its id");
    const still = scene.frame();
    assert.deepEqual(counts(still), { rebuilds: 0, rescanned: 0, batches: 2, bytes: 0 }, "still scene, still camera");
    scene.move("h2", { y: 0.5 });
    assert.equal(scene.frame().bytes, 64, "one visible object moves");
    scene.move("h0", { x: 800 });
    const left = scene.frame();
    assert.equal(submitted(left.bundle, "color"), 4 * 50_000, "an object leaves the view");
    scene.move("h100", { x: 0 });
    assert.equal(submitted(scene.frame().bundle, "color"), 5 * 50_000, "an object enters it");
  });
}

test("backends without retained geometry and features that read mesh records keep per-object draws", async () => {
  const props = [0, 1].map((i) => authored(0, { id: "o" + i, x: i * 4 }));
  assert.equal((await mountScene(props, {})).frame().batches, 0);
  for (const key of ["gi", "pathTracer", "vsm", "visBuffer", "swRaster", "ocean"]) {
    const scene = await mountScene(props);
    scene.state.environment = scene.api.normalizeSceneEnvironment({ [key]: { enabled: true } }, null);
    assert.equal(scene.frame().batches, 0, key);
  }
  // GPUBVH only shares a tree between gi and pathTracer; on its own nothing reads one.
  const tree = await mountScene(props);
  tree.state.environment = tree.api.normalizeSceneEnvironment({ gpuBVH: { enabled: true } }, null);
  assert.equal(tree.frame().batches, 1, "gpuBVH alone");
});

test("the WebGPU renderer uploads 64 bytes when one batched object moves", async () => {
  const scene = await mountScene(Array.from({ length: 64 }, (_, i) => authored(i)), everything);
  const h = await harness;
  const writes: number[] = [];
  const queue = h.fake.device.queue;
  const writeBuffer: typeof queue.writeBuffer & Forward<typeof queue.writeBuffer> = queue.writeBuffer;
  // Each of the 8 batches holds 8 objects, so its transform buffer is 512
  // bytes with vertex and storage usage (0x20 | 0x80).
  queue.writeBuffer = function(buffer, offset, data, dataOffset, size) {
    if (buffer.size === 512 && (buffer.usage & 0xa0) === 0xa0) {
      writes.push(size === undefined ? data.byteLength : size * (data.BYTES_PER_ELEMENT || 1));
    }
    return writeBuffer.apply(this, arguments);
  };
  const draw = async () => {
    writes.length = 0;
    h.renderer.render(scene.frame().bundle, { width: 64, height: 64 });
    await new Promise((resolve) => setImmediate(resolve));
    return writes.reduce((a, b) => a + b, 0);
  };
  try {
    assert.equal(await draw(), 64 * 64, "first frame");
    await draw();
    assert.equal(await draw(), 0, "nothing moves");
    scene.move("o5", { x: 7 });
    assert.equal(await draw(), 64, "one object moves");
  } finally {
    queue.writeBuffer = writeBuffer;
  }
});

test("batched planes and very small objects do not take a click meant for the object behind them", async () => {
  const chest = { id: "chest", kind: "box", size: 1, z: -3, color: "#00ff00", wireframe: false };
  const facing = (x: number) => ({ id: "p" + x, kind: "plane", size: 2, x, rotationX: Math.PI / 2, color: "#909090", wireframe: false });
  const small = (x: number) => ({ id: "c" + x, kind: "box", size: 0.1, x, color: "#909090", wireframe: false });
  const click = async (front: object[]) => {
    const scene = await mountScene([...front, chest]);
    const { bundle } = scene.frame();
    assert.equal(bundle.instancedMeshes.length, 1, "the objects in front are batched");
    const hit = scene.api.sceneRaycastPick(320, 240, 640, 480, bundle.camera, bundle);
    return hit && hit.object.id;
  };
  assert.equal(await click([facing(0), facing(2.2)]), "chest", "planes");
  assert.equal(await click([small(0), small(1)]), "chest", "small boxes");
  // An explicit setting still decides, as it does for an object drawn alone.
  assert.equal(await click([facing(0), facing(2.2)].map((p) => ({ ...p, pickable: true }))), "p0", "pickable planes");
  // Objects that differ only in what a click may take go to separate batches.
  const mixed = await mountScene([small(0), small(1), { ...small(2), size: 1 }, { ...small(3), size: 1 }]);
  assert.deepEqual(Array.from(mixed.frame().bundle.instancedMeshes, (b) => [b.pickable, b.count]), [[false, 2], [true, 2]]);
});

test("a frame with its own views culls batched objects for none of them", async () => {
  const require = createRequire(import.meta.url);
  const { flushAsyncWork, FakeWebGLContext } = require("./runtime-test-harness.ts");
  const { mountScene: mount } = require("./runtime-camera-test-helpers.ts");
  FakeWebGLContext.prototype.scissor ||= function() {};
  // Two boxes in front of the page camera and two far to its side.
  const objects = [0, 1, 40, 41].map((x, i) => ({ id: "b" + i, kind: "box", size: 0.5, x, color: "#ff0000", wireframe: false }));
  const s = await mount({ forceWebGL: true, scene: { objects } }, { enableWebGL2: true },
    (env) => { env.context.WebGL2RenderingContext = FakeWebGLContext; });
  for (let i = 0; i < 6; i++) await flushAsyncWork();
  let next: Parameters<SceneFrameDriver["requestFrame"]>[0] | null = null;
  s.mounted.handle.setFrameDriver({ requestFrame(cb) { next = cb; return 1; }, cancelFrame() { next = null; } });
  const draw = async (now: number, info?: { views: object[] }) => {
    const ops = s.canvas._webglContext!.ops;
    ops.length = 0;
    next!(now, info);
    for (let i = 0; i < 3; i++) await flushAsyncWork();
    return ops.filter((op) => /Instanced$/.test(op[0]) && /^draw/.test(op[0])).map((op) => op[op.length - 1]);
  };
  assert.deepEqual(await draw(1000), [2], "one camera: the side boxes are culled");
  const view = {
    viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -6, 1],
    projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.1, 0],
    viewport: { x: 0, y: 0, width: 320, height: 200 },
  };
  assert.deepEqual(await draw(1016, { views: [view] }), [4], "views: every box is submitted");
});

test("a mirror can draw batch members the camera cannot see", async () => {
  // The mirror pass ignores viewCulled and draws each record's count.
  const scene = await mountScene([0, 1, 400, 401].map((x, i) => ({ id: "m" + i, kind: "box", size: 1, x, color: "#ff0000", wireframe: false })));
  const records = Array.from(scene.frame().bundle.instancedMeshes, (b) => [b.count, b.instanceCount, b.viewCulled, b.shadowCulled]);
  // These cast no shadow and receive none, so no shadow pass reads either record.
  assert.deepEqual(records, [[2, 2, false, true], [2, 2, true, true]]);
});

test("a scene command leaves a batched object batched", async () => {
  const scene = await mountScene(Array.from({ length: 64 }, (_, i) => authored(0, { id: "o" + i, x: (i % 8) * 2, z: -Math.floor(i / 8) * 2 })), everything);
  const drawn = () => { const { bundle } = scene.frame(); return [bundle.instancedMeshes.reduce((n, b) => n + b.count, 0), bundle.meshObjects.length]; };
  assert.deepEqual(drawn(), [64, 0]);
  const commands: [number, Record<string, unknown>][] = [[2, { x: 1 }], [3, { color: "#00ff00" }], [2, { castShadow: true }], [2, {}]];
  for (const [kind, data] of commands) {
    for (let i = 0; i < 64; i++) scene.api.applySceneCommands(scene.state, [{ kind, objectId: "o" + i, data }]);
    assert.deepEqual(drawn(), [64, 0], JSON.stringify(data));
  }
  assert.equal(scene.frame().bundle.instancedMeshes.every((b) => b.pickable === true), true, "and still takes clicks");
  // Only a material that turns depth writes off still needs its own draw.
  scene.move("o3", { depthWrite: false });
  assert.deepEqual(drawn(), [63, 1]);
});

const row = () => Array.from({ length: 41 }, (_, i) => authored(0, { id: "o" + i, x: (i - 20) * 3, z: 0 }));
const inView = (bundle: BatchBundle) => Array.from(bundle.instancedMeshes.filter((b) => !b.viewCulled)
  .flatMap((b) => Array.from(b.sourceObjects, (o) => o.x)));

test("a camera change rebuilds the frame while a batch has objects out of view", async () => {
  const scene = await mountScene(row());
  const { bundle } = scene.frame();
  assert.ok(inView(bundle).length < 41);
  assert.equal(scene.api.sceneTryRetainedCamera(bundle, { ...scene.state.camera, x: 30 }), false);
  // With everything in view, moving the camera closer to nothing new may reuse it.
  const near = await mountScene(row().slice(19, 22));
  assert.equal(near.api.sceneTryRetainedCamera(near.frame().bundle, { ...near.state.camera, x: 0.5 }), true);
});

test("batches are culled for the camera a motion program drives", async () => {
  const scene = await mountScene(row());
  scene.state._gosxMotionRuntimeBindings = new Map([["flight", new Map([["x", { binding: { target: "camera", property: "position.x" }, value: 45 }]])]]);
  const seen = inView(scene.frame().bundle) as number[];
  assert.ok(seen.includes(45) && !seen.includes(0), JSON.stringify(seen));
});

test("a mesh no other object shares is not worked out for batching", async () => {
  const reads = async (capabilities: SceneRendererCapabilities) => {
    const scene = await mountScene(Array.from({ length: 50 }, (_, i) => authored(i, { size: 1 + i / 100, x: 0, z: 0 })), capabilities);
    scene.frame();
    let count = 0;
    for (const object of scene.state.objects.values()) {
      const held = object.depthWrite;
      Object.defineProperty(object, "depthWrite", { get() { count++; return held; }, configurable: true });
    }
    assert.equal(scene.frame().batches, 0);
    return count;
  };
  assert.equal(await reads(everything), await reads({ ...everything, objectBatches: false }));
});

test("cut-out casters keep their own draw and shadowless batches leave the shadow fit alone", async () => {
  const two = (extra: Record<string, unknown>) => mountScene([authored(0, extra), authored(8, { ...extra, x: 2, z: 0 })], everything);
  assert.equal((await two({ alphaCutoff: 0.5, castShadow: true })).frame().batches, 0, "cut-out casters");
  assert.equal((await two({ alphaCutoff: 0.5 })).frame().batches, 1, "cut-outs that cast nothing still batch");
  const [plain] = (await two({})).frame().bundle.instancedMeshes;
  assert.equal(plain.shadowCulled, true, "neither casts nor receives");
  for (const extra of [{ castShadow: true }, { receiveShadow: true }]) {
    assert.equal((await two(extra)).frame().bundle.instancedMeshes[0].shadowCulled, false, JSON.stringify(extra));
  }
});
