// Which casters have changed since the last frame, and in which boxes.
import test from "node:test";
import assert from "node:assert/strict";
import { ShadowCasters, steadyBounds, type CasterSource, type ShadowBox } from "../runtime/scene3d/vsm-casters-wgpu.mts";

type Mesh = Record<string, any>;
const TURN = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// Reads the same casters twice, with a change between, and returns the boxes that changed.
function changed(bundle: CasterSource["bundle"], change: () => void, more: Partial<CasterSource> = {}): ShadowBox[] | null {
  const casters = new ShadowCasters(), source = { bundle, instancedBounds: () => null, ...more };
  assert.equal(casters.update(source), null, "the first frame draws everything");
  change();
  return casters.update(source);
}
const still = (mesh: Mesh = {}): Mesh => ({ id: "a", castShadow: true, vertexCount: 3, directVertices: true, bounds: { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 }, ...mesh });

test("the box of a skinned mesh holds every vertex in every pose", () => {
  let seed = 3;
  const random = (below: number) => (seed = Math.imul(seed, 48271) >>> 0) % 10007 / 10007 * below;
  const count = 200, joints = 5;
  const matrix = () => {
    const [a, b, c] = [random(6), random(6), random(6)], [ca, sa, cb, sb, cc, sc] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(c), Math.sin(c)], size = 0.5 + random(1);
    return [ca * cb, sa * cb, -sb, 0, ca * sb * sc - sa * cc, sa * sb * sc + ca * cc, cb * sc, 0, ca * sb * cc + sa * sc, sa * sb * cc - ca * sc, cb * cc, 0]
      .map((v) => v * size).concat([random(8) - 4, random(8) - 4, random(8) - 4, 1]);
  };
  const by = (m: ArrayLike<number>, p: number[]) => [0, 1, 2].map((row) => m[row]! * p[0]! + m[row + 4]! * p[1]! + m[row + 8]! * p[2]! + m[row + 12]!);
  for (const spread of [0, 0.009]) {
    const vertices = { immutable: true, positions: Float32Array.from({ length: count * 3 }, () => random(2) - 1), joints: Uint16Array.from({ length: count * 4 }, () => Math.floor(random(joints))), weights: new Float32Array(count * 4) };
    for (let v = 0; v < count; v++) {
      const parts = Array.from({ length: 4 }, () => random(1)), sum = parts.reduce((a, b) => a + b) / (1 + spread * (random(2) - 1));
      parts.forEach((part, i) => { vertices.weights[v * 4 + i] = part / sum; });
    }
    const mesh = { id: "body", castShadow: true, vertexCount: count, vertices, modelMatrix: matrix(), skin: { jointMatrices: new Float32Array(joints * 16) } };
    const casters = new ShadowCasters();
    let last: ShadowBox | undefined;
    for (let frame = 0; frame < 20; frame++) {
      mesh.skin.jointMatrices.set(Array.from({ length: joints }, matrix).flat());
      const boxes = casters.update({ bundle: { meshObjects: [mesh] }, instancedBounds: () => null })!;
      if (!frame) continue;
      assert.equal(boxes.length, 2);
      if (last) assert.deepEqual(boxes[0], last, "the pages under the last pose change too");
      const box = last = boxes[1]!;
      for (let v = 0; v < count; v++) {
        const at = [0, 0, 0];
        for (let i = 0; i < 4; i++) by(mesh.skin.jointMatrices.subarray(vertices.joints[v * 4 + i]! * 16), [...vertices.positions.subarray(v * 3, v * 3 + 3)]).forEach((value, axis) => { at[axis]! += value * vertices.weights[v * 4 + i]!; });
        by(mesh.modelMatrix, at).forEach((value, axis) => assert.ok(value >= box.min[axis]! - 1e-4 && value <= box.max[axis]! + 1e-4, `vertex ${v} is at ${value} on axis ${axis}, outside ${box.min[axis]} to ${box.max[axis]}`));
      }
    }
  }
});

test("a body whose reach nobody knows changes every page", () => {
  const body = (mesh: Mesh): CasterSource["bundle"] => ({ meshObjects: [still(mesh)], materials: [{}] });
  const nothing = () => {};
  assert.equal(changed(body({ skin: {} }), nothing), null, "no pose");
  assert.equal(changed(body({ skin: { jointMatrices: new Float32Array(16) }, vertices: { positions: new Float32Array(9), joints: new Uint16Array(12), weights: new Float32Array(12) } }), nothing), null, "no weights");
  assert.equal(changed(body({ computedMorph: {} }), nothing), null);
  assert.equal(changed(body({}), nothing, { simulated: new Set(["a"]) }), null);
  const waving = body({});
  waving.materials![0]!.customVertexWGSL = "fn wave() {}";
  assert.deepEqual(changed(waving, nothing), [], "it stands still, though");
  assert.equal(changed(waving, () => { waving.meshObjects![0]!.modelMatrix = TURN; }), null);
  // A whole shader may be in either field. A surface's fragment hook moves nothing.
  const shader = body({});
  Object.assign(shader.materials![0]!, { shaderBackend: "selena", customFragmentWGSL: "@vertex fn vertexMain() {}" });
  const turn = () => { shader.meshObjects![0]!.modelMatrix = shader.meshObjects![0]!.modelMatrix ? null : TURN; };
  assert.equal(changed(shader, turn), null);
  shader.materials![0]!.shaderLayout = { surface: {} };
  assert.equal(changed(shader, turn)!.length, 2);
  const lost = body({});
  assert.equal(changed(lost, () => { lost.meshObjects![0]!.bounds.maxX = NaN; }), null);
});

test("a body that changes in every frame changes the pages under it", () => {
  for (const mark of ["dynamic", "isDynamic", "_crowdBatch", "_crowdSkin"]) {
    const mesh = still({ [mark]: true });
    assert.deepEqual(changed({ meshObjects: [mesh] }, () => { mesh.bounds = { min: [0, 0, 0], max: [2, 2, 2] }; }), [{ min: [-1, -1, -1], max: [1, 1, 1] }, { min: [0, 0, 0], max: [2, 2, 2] }], mark);
    assert.equal(changed({ meshObjects: [mesh] }, () => {})!.length, 2, mark);
  }
});

test("what has no mesh changes the pages under it in every frame", () => {
  const casters = new ShadowCasters(), box = (at: number): ShadowBox => ({ min: [at, 0, 0], max: [at + 1, 1, 1] });
  const frame = (...restless: any[]) => casters.update({ bundle: {}, restless, instancedBounds: () => null });
  frame(box(1));
  assert.deepEqual(frame(box(2)), [box(1), box(2)]);
  assert.deepEqual(frame(), [box(2)], "it went away");
  assert.deepEqual(frame(), []);
  assert.equal(frame(undefined), null, "nobody knows where it is");
});

test("a mesh that is placed on the processor counts by what it draws", () => {
  // The renderer writes a moving mesh to the shared stream, and keeps it in the mesh's own buffer once it stands still.
  const positions = Float32Array.from([9, 9, 9, 0, 0, 0, 1, 0, 0, 0, 1, 0]), mesh = still({ directVertices: false, vertexOffset: 1, modelMatrix: TURN });
  const bundle = { meshObjects: [mesh], worldMeshPositions: positions };
  assert.deepEqual(changed(bundle, () => { positions[0] = 7; mesh.modelMatrix = [...TURN]; }), [], "another mesh of the stream has moved");
  assert.equal(changed(bundle, () => { positions[4] = 0.5; })!.length, 2, "one of its corners has moved");
  const held = { positions: positions.slice(3) };
  assert.deepEqual(changed(bundle, () => { Object.assign(mesh, { directVertices: true, vertexOffset: 0, _worldBakedMatrix: TURN, vertices: held }); }), [], "it came to rest");
  assert.equal(changed(bundle, () => { mesh.vertices = { positions: held.positions.map((v) => v + 1) }; })!.length, 2, "it was moved and came to rest again");
});

test("a cut-out changes when its holes do", () => {
  const texture: Mesh = { loaded: false }, material: Mesh = { alphaCutoff: 0.5, texture: "leaf.png" };
  const bundle = { meshObjects: [still({ materialIndex: 0 })], materials: [material] }, more = { textures: new Map([["leaf.png", texture]]) };
  const count = (change: () => void) => changed(bundle, change, more)!.length;
  assert.equal(count(() => { texture.loaded = true; }), 2, "the picture has arrived");
  assert.equal(count(() => { texture.view = {}; }), 2, "a sharper picture has taken its place");
  assert.equal(count(() => { material.alphaCutoff = 0.6; }), 2);
  assert.equal(count(() => { material.opacity = 0.6; }), 2);
  assert.equal(count(() => { material.texture = "other.png"; }), 2);
  assert.equal(count(() => { material.color = "#fff"; }), 0, "a colour casts no shadow");
  material.alphaCutoff = 0;
  assert.equal(count(() => { material.texture = "leaf.png"; }), 0, "without holes, the picture doesn't matter");
});

test("a cut-out changes when its holes slide over it", () => {
  const vertices = (uv = 0) => ({ positions: new Float32Array(9), uvs: new Float32Array(6).fill(uv), immutable: true, count: 3 });
  const baked = { directVertices: false, vertexOffset: 0 }, atRest = { _worldBakedMatrix: TURN };
  for (const [name, mesh] of Object.entries({ held: still({ vertices: vertices() }), baked: still(baked), atRest: still({ ...atRest, vertices: vertices() }) })) for (const alphaCutoff of [0.5, 0]) {
    const bundle = { meshObjects: [mesh], materials: [{ alphaCutoff }], worldMeshPositions: new Float32Array(9), worldMeshUVs: new Float32Array(6) };
    assert.deepEqual(changed(bundle, () => {}), [], name);
    assert.equal(changed(bundle, () => { bundle.worldMeshUVs[2] = 0.5; if (mesh.vertices) mesh.vertices = { ...mesh.vertices, uvs: new Float32Array(6).fill(0.5) }; })!.length, alphaCutoff ? 2 : 0, name);
  }
  const batch = { id: "leaves", castShadow: true, count: 1, transforms: TURN, vertices: vertices() }, bundle = { instancedMeshes: [batch], materials: [{ alphaCutoff: 0.5 }] };
  assert.equal(changed(bundle, () => { batch.vertices = vertices(0.5); }, { instancedBounds: () => ({ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }) })!.length, 2);
  // Another shape of the same size may take the place of a mesh, too.
  const mesh = still({ vertices: vertices(), geometryRevision: 0 });
  assert.equal(changed({ meshObjects: [mesh] }, () => { mesh.vertices = { ...mesh.vertices, positions: new Float32Array(9) }; })!.length, 2);
});

test("the address of an embedded picture is read once", (t) => {
  const material = { alphaCutoff: 0.5, texture: "data:image/png;base64," + "A".repeat(10_000) };
  const bundle = { meshObjects: Array.from({ length: 20 }, (_, id) => still({ id })), materials: [material] };
  const letters = t.mock.method(String.prototype, "charCodeAt"), casters = new ShadowCasters();
  for (let frame = 0; frame < 3; frame++) casters.update({ bundle, instancedBounds: () => null });
  assert.equal(letters.mock.callCount(), material.texture.length);
});

test("instances change one by one, a few at a time", () => {
  const rows = 400, transforms = new Float32Array(rows * 16);
  for (let i = 0; i < rows; i++) transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 3, 0, 0, 1], i * 16);
  const mesh: Mesh = { id: "grass", castShadow: true, count: rows, transforms, kind: "box", width: 1 };
  // The box of a mesh of unit cubes, as the renderer finds it.
  const instancedBounds = ({ transforms: of, count }: Mesh) => {
    const x = Array.from({ length: count }, (_, i) => of[i * 16 + 12]);
    return { minX: Math.min(...x) - 0.5, minY: -0.5, minZ: -0.5, maxX: Math.max(...x) + 0.5, maxY: 0.5, maxZ: 0.5 };
  };
  const bundle = { instancedMeshes: [mesh] }, change = (what: () => void) => changed(bundle, what, { instancedBounds });
  assert.deepEqual(change(() => { mesh.transforms = transforms.slice(); }), [], "the same places in another list");
  assert.deepEqual(change(() => { mesh.transforms[16 * 7 + 13] = 5; }), [{ min: [20.5, -0.5, -0.5], max: [21.5, 0.5, 0.5] }, { min: [20.5, 4.5, -0.5], max: [21.5, 5.5, 0.5] }]);
  const whole = { min: [-0.5, -0.5, -0.5], max: [1197.5, 0.5, 0.5] };
  assert.deepEqual(change(() => { for (let i = 0; i < rows; i++) mesh.transforms[i * 16 + 14] = 0.1; }), [whole, whole], "all of them moved");
  assert.deepEqual(change(() => { mesh.width = 2; }), [whole, whole]);
  assert.equal(change(() => { mesh.count = 399; })!.length, 2);
  mesh.vertices = { positions: new Float32Array(9), indices: new Uint16Array(3), count: 3, revision: null };
  assert.deepEqual(change(() => { mesh.vertices = { ...mesh.vertices, positions: new Float32Array(9) }; }), [], "the same shape in another list");
  assert.equal(change(() => { mesh.vertices.positions[4] = 9; })!.length, 2, "a shape that is written again");
  assert.equal(change(() => { mesh.vertices.indices[1] = 2; })!.length, 2);
  Object.assign(mesh.vertices, { immutable: true, revision: 1 });
  assert.deepEqual(change(() => {}), []);
  assert.equal(change(() => { mesh.vertices = { ...mesh.vertices, positions: new Float32Array(9) }; })!.length, 2, "another shape under the same number");
  // Packed places aren't told apart. They are places in a cell.
  const packed = mesh._quantizedTRS = { words: Uint32Array.from({ length: 3 * rows }, (_, i) => i), origin: new Float32Array(3), step: new Float32Array([1, 1, 1]) };
  assert.deepEqual(change(() => {}), []);
  assert.equal(change(() => { packed.words[5] = 99; })!.length, 2);
  assert.equal(change(() => { packed.origin[0] = 9; })!.length, 2, "all moved by the same way");
  assert.equal(change(() => { packed.step[2] = 2; })!.length, 2, "all moved apart");
  mesh.castShadow = false;
  assert.deepEqual(change(() => { mesh._quantizedTRS.words[5] = 100; }), []);
});

test("two casters of one name are told apart", () => {
  const bundle = { meshObjects: [still(), still({ bounds: { min: [5, 5, 5], max: [6, 6, 6] } })] };
  assert.deepEqual(changed(bundle, () => {}), []);
  assert.deepEqual(changed(bundle, () => { bundle.meshObjects[1]!.vertexCount = 6; }), [{ min: [5, 5, 5], max: [6, 6, 6] }, { min: [5, 5, 5], max: [6, 6, 6] }]);
});

test("the box of a light's map stays while the scene moves in it", () => {
  const box = (from: number, to: number) => ({ minX: from, minY: 0, minZ: from, maxX: to, maxY: 4, maxZ: to });
  const first = box(-10, 10);
  assert.equal(steadyBounds(null, first), first);
  assert.equal(steadyBounds(first, box(-9, 8)), first, "the scene still fits");
  const wider = steadyBounds(first, box(-10, 10.1));
  assert.deepEqual(wider, { ...first, maxX: 11.35625, maxZ: 11.35625 }, "with room for more");
  assert.equal(steadyBounds(wider, box(-10, 11.3)), wider);
  assert.deepEqual(steadyBounds(first, box(-10, 11), true), box(-10, 11), "a model has loaded, and needs no room");
  assert.equal(steadyBounds(first, box(-10, 9), true), first);
  const model = box(-7, 7);
  assert.equal(steadyBounds(first, model), first);
  assert.equal(steadyBounds(first, model, true), model, "it is smaller than the box that stood in for it");
  const far = box(1000, 1020);
  assert.equal(steadyBounds(first, far), far, "a box around both places would be far too wide");
  const small = box(-6, 6);
  assert.equal(steadyBounds(first, small), small, "a map that is far too wide wastes its pixels");
  // Something that swings back and forth settles it once and for all.
  let kept = first, changes = 0;
  for (let i = 0; i < 200; i++) { const next = steadyBounds(kept, box(-10 - Math.sin(i / 9), 10 + Math.sin(i / 7))); if (next !== kept) changes++; kept = next; }
  assert.ok(changes <= 3, `${changes} changes`);
});

test("without kept pages nothing is compared, and the first kept frame starts over", () => {
  const casters = new ShadowCasters(), mesh = still(), bundle = { meshObjects: [mesh] };
  const frame = (redrawn: boolean) => casters.update({ bundle, redrawn, instancedBounds: () => null });
  frame(false);
  assert.deepEqual(frame(false), []);
  assert.equal(frame(true), null);
  mesh.vertexCount = 6;
  assert.equal(frame(true), null);
  assert.equal(frame(false), null, "nobody knows what the pages hold");
  assert.deepEqual(frame(false), []);
});

test("a light's map that stays follows its casters", () => {
  const casters = new ShadowCasters(), map = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  for (const at of [0, 5, 0]) {
    const meshObjects = [still({ bounds: { min: [at, 0, 0], max: [at + 0.5, 0.5, 0.5] } })];
    casters.update({ bundle: { meshObjects }, instancedBounds: () => null });
    assert.equal(Boolean(casters.near({ meshObjects }, map).meshObjects[0]), at === 0);
  }
});

test("a page keeps every caster that shows in it", () => {
  let seed = 11;
  const random = (from: number, to: number) => from + (seed = Math.imul(seed, 48271) >>> 0) % 10007 / 10007 * (to - from);
  const place = (reach: number) => [random(-reach, reach), random(-reach, reach), random(-reach, reach)];
  let shown = 0, kept = 0, all = 0;
  for (let light = 0; light < 60; light++) {
    const boxes = Array.from({ length: 30 }, (): ShadowBox => { const min = place(20); return { min: min as any, max: min.map((v) => v + random(0, 6)) as any }; });
    const meshObjects = boxes.map(({ min, max }, i) => still({ id: i, bounds: { min, max } })), casters = new ShadowCasters();
    casters.update({ bundle: { meshObjects }, instancedBounds: () => null });
    // A sun's map, or a spot light's, whose w is the distance along its direction.
    const [a, b, c] = [place(1), place(1), place(1)], spot = light % 2 === 1, map = new Float32Array(16), wide = random(0.02, 0.1);
    for (let axis = 0; axis < 3; axis++) map.set([a[axis]! * (spot ? 2 : wide), b[axis]! * (spot ? 2 : wide), 0, spot ? c[axis]! : 0], axis * 4);
    map.set([random(-0.5, 0.5), random(-0.5, 0.5), 0, spot ? random(-4, 8) : 1], 12);
    for (let page = 0; page < 16; page++) {
      const x = page % 4 / 2 - 1, y = Math.floor(page / 4) / 2 - 1, near = casters.near({ meshObjects }, map, [x, y, x + 0.5, y + 0.5]).meshObjects;
      boxes.forEach(({ min, max }, i) => {
        const shows = Array.from({ length: 200 }).some(() => {
          const at = [0, 1, 2].map((axis) => random(min[axis]!, max[axis]!));
          const [u, v, , w] = [0, 1, 2, 3].map((row) => map[row]! * at[0]! + map[row + 4]! * at[1]! + map[row + 8]! * at[2]! + map[row + 12]!) as [number, number, number, number];
          return w > 0 && u >= x * w && u <= (x + 0.5) * w && v >= y * w && v <= (y + 0.5) * w;
        });
        all++;
        if (near[i]) kept++;
        if (!shows) return;
        shown++;
        assert.ok(near[i], `light ${light}: box ${i} shows in page ${page}`);
      });
    }
  }
  assert.ok(shown > 1000 && kept < all / 2, `${shown} of ${all} show, and ${kept} are drawn`);
});
