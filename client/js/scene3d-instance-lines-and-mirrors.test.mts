// What an instanced batch hands to the renderers and to the pointer when some of
// its instances are mirrored or when it is drawn as lines.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createWebGLRendererForPost } = require("./runtime-test-harness.ts");

const CAMERA = { x: 0, y: 0, z: 6, fov: 60, near: 0.05, far: 128 };

function sceneAPI(): any {
  return createWebGLRendererForPost({ fresh: true }).env.context.__gosx_scene3d_api;
}

// plain copies a list out of the script's own realm.
function plain(list: any, read: (entry: any) => any): any[] {
  return Array.from(list as ArrayLike<any>, read);
}

function bundleOf(api: any, state: any): any {
  return api.createSceneRenderBundle(320, 180, "#000000", CAMERA, api.sceneStateObjectsWithMaterials(state), [], [], [], api.sceneStateLights(state),
    state.environment, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false);
}

function sceneOf(api: any, scene: any): any {
  return api.createSceneState({ scene }, { tier: "full" });
}

// placed is a column-major matrix that scales and then moves.
function placed(x: number, y: number, z: number, sx = 1, sy = 1, sz = 1): number[] {
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, x, y, z, 1];
}

function determinant(m: any, at: number): number {
  return m[at] * (m[at + 5] * m[at + 10] - m[at + 6] * m[at + 9]) - m[at + 4] * (m[at + 1] * m[at + 10] - m[at + 2] * m[at + 9]) +
    m[at + 8] * (m[at + 1] * m[at + 6] - m[at + 2] * m[at + 5]);
}

// triangles lists the world corners of every triangle an entry draws, each
// triangle starting at its smallest corner so that only its winding matters.
function triangles(api: any, entry: any): string[] {
  const geometry = entry.vertices && entry.vertices.positions ? entry.vertices : api.generateInstancedGeometry(entry.kind, entry);
  const order = geometry.indices ? Array.from(geometry.indices as number[]) : Array.from({ length: geometry.positions.length / 3 }, (_, i) => i);
  const out: string[] = [];
  for (let i = 0; i < entry.count; i += 1) {
    const at = i * 16, m = entry.transforms, flip = determinant(m, at) < 0;
    for (let t = 0; t + 2 < order.length; t += 3) {
      const corners = [0, 1, 2].map((c) => {
        const p = order[t + c] * 3, [x, y, z] = [geometry.positions[p], geometry.positions[p + 1], geometry.positions[p + 2]];
        return [0, 1, 2].map((row) => (m[at + row] * x + m[at + 4 + row] * y + m[at + 8 + row] * z + m[at + 12 + row] + 0).toFixed(3).replace("-0.000", "0.000")).join(",");
      });
      // The world winding of a mirrored matrix is turned round.
      if (flip) corners.reverse();
      if (new Set(corners).size < 3) continue; // a pole's sliver has no winding
      const first = corners.indexOf([...corners].sort()[0]);
      out.push([...corners.slice(first), ...corners.slice(0, first)].join(" "));
    }
  }
  return out.sort();
}

test("mirrored instances become a second batch that draws the same surface with a plain winding", () => {
  const api = sceneAPI();
  const transforms = [placed(-2, 0, 0), placed(0, 0, 0, -1), placed(2, 0, 0, 1, 1, 1), placed(4, 0, 0, 1, -2, 1)].flat();
  const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffffff"];
  for (const kind of ["box", "sphere", "torusknot"]) {
    const shape = { id: "gems", kind, count: 4, transforms, colors, width: 1, height: 1, depth: 1, radius: 0.5, tube: 0.2, color: "#888888" };
    const state = sceneOf(api, { instancedMeshes: [shape] });
    const source = api.sceneStateInstancedMeshesWithMaterials(state)[0];
    const parts = bundleOf(api, state).instancedMeshes;
    assert.deepEqual(plain(parts, (p) => [p.id, p.count, Array.from(p.sourceInstances).join()]), [["gems", 2, "0,2"], ["gems:mirrored", 2, "1,3"]]);
    for (const part of parts) {
      for (let i = 0; i < part.count; i += 1) assert.ok(determinant(part.transforms, i * 16) > 0, `${kind}: ${part.id}[${i}] has a plain matrix`);
    }
    // The corners must be where the author's matrices put them.
    const drawn = plain(parts, (part) => triangles(api, part)).flat().sort();
    const authored = triangles(api, { ...source, count: 4, transforms });
    assert.equal(drawn.length, authored.length);
    assert.deepEqual(drawn, authored, `${kind} keeps its world surface`);
  }
});

test("a mirrored batch keeps its colours, its buffers while nothing moves, and its own id when every instance is mirrored", () => {
  const api = sceneAPI();
  const shape = (transforms: number[]) => ({ id: "gems", kind: "box", count: transforms.length / 16, transforms, colors: ["#ff0000", "#00ff00"], width: 1, height: 1, depth: 1 });
  const mixed = sceneOf(api, { instancedMeshes: [shape([...placed(-1, 0, 0), ...placed(1, 0, 0, -1)])] });
  const first = bundleOf(api, mixed).instancedMeshes, second = bundleOf(api, mixed).instancedMeshes;
  assert.equal(first.length, 2);
  first.forEach((part: any, i: number) => {
    assert.equal(second[i].transforms, part.transforms, "the matrices keep their buffer");
    assert.equal(second[i].transformRevision, part.transformRevision, "a still batch is not sent again");
  });
  const tint = (part: any) => Array.from(part.colors as ArrayLike<any>).slice(0, 3).join();
  assert.notEqual(tint(first[0]), tint(first[1]), "each part has the colour of its own instance");
  const whole = bundleOf(api, sceneOf(api, { instancedMeshes: [shape(placed(0, 0, 0, -1))] })).instancedMeshes;
  assert.deepEqual(plain(whole, (p) => p.id), ["gems"]);
  const usual = bundleOf(api, sceneOf(api, { instancedMeshes: [shape(placed(0, 0, 0))] })).instancedMeshes;
  assert.equal(usual[0].sourceMesh, undefined, "a batch without mirrored instances is left as it is");
});

test("a pointer hit on a mirrored instance names the author's batch and instance", () => {
  const api = sceneAPI();
  const transforms = [placed(-2, 0, 0), placed(0, 0, 0, -1), placed(2, 0, 0)].flat();
  const state = sceneOf(api, { instancedMeshes: [{ id: "gems", kind: "box", count: 3, transforms, width: 1, height: 1, depth: 1, pickable: true }] });
  const hit = api.sceneRaycastPick(160, 90, 320, 180, CAMERA, bundleOf(api, state));
  assert.ok(hit, "the middle of the picture shows the mirrored box");
  assert.equal(hit.object.id, "gems");
  assert.equal(hit.instanceIndex ?? hit.instanceId, 1);
});

test("wireframes and line batches can be picked by the shape they outline", () => {
  const api = sceneAPI();
  const box = { width: 2, height: 2, depth: 2, wireframe: true, pickable: true };
  const scenes: Record<string, any> = {
    cage: { objects: [{ id: "cage", kind: "box", ...box }] },
    cages: { instancedMeshes: [{ id: "cages", kind: "box", count: 1, transforms: placed(0, 0, 0), ...box }] },
  };
  for (const [id, scene] of Object.entries(scenes)) {
    const bundle = bundleOf(api, sceneOf(api, scene));
    const hit = api.sceneRaycastPick(160, 90, 320, 180, CAMERA, bundle);
    assert.ok(hit, `${id} is hit between its lines`);
    assert.equal(hit.object.id, id);
    assert.equal(api.sceneRaycastPick(4, 4, 320, 180, CAMERA, bundle), null, `${id} is not hit beside it`);
  }
  const quiet = bundleOf(api, sceneOf(api, { objects: [{ id: "cage", kind: "box", ...box, pickable: false }] }));
  assert.equal(api.sceneRaycastPick(160, 90, 320, 180, CAMERA, quiet), null, "pickable: false still counts");
});

test("live updates turn a wireframe on and off and change a plane's height", () => {
  const api = sceneAPI();
  const state = sceneOf(api, {
    objects: [{ id: "crate", kind: "box", width: 1, height: 1, depth: 1, wireframe: false }],
    instancedMeshes: [{ id: "sheets", kind: "plane", count: 1, width: 1, height: 1, transforms: placed(0, 0, 0) }],
  });
  const filled = () => bundleOf(api, state).meshObjects.some((o: any) => o.id === "crate");
  assert.equal(filled(), true);
  api.applySceneCommands(state, [{ kind: 3, objectId: "crate", data: { wireframe: true } }]);
  assert.equal(filled(), false, "the wireframe replaces the surface");
  api.applySceneCommands(state, [{ kind: 3, objectId: "crate", data: { wireframe: false } }]);
  assert.equal(filled(), true, "the surface is back");
  api.applySceneCommands(state, [{ kind: 8, objectId: "sheets", data: { instancedMeshes: [{ id: "sheets", kind: "plane", count: 1, width: 1, height: 3, transforms: placed(0, 0, 0) }] } }]);
  const sheet = bundleOf(api, state).instancedMeshes[0];
  const depth = api.generateInstancedGeometry("plane", sheet).positions.filter((_: number, i: number) => i % 3 !== 0).reduce((far: number, v: number) => Math.max(far, Math.abs(v)), 0);
  assert.equal(depth, 1.5, "the plane is three units high");
});

test("each instance of a line batch is placed by its whole matrix and keeps its own colour", () => {
  const api = sceneAPI();
  // A quarter turn about Z, twice as long along X, then a move; and a plain move.
  const transforms = [0, 2, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1, ...placed(-1, 0, 0)];
  const draw = (extra: any) => bundleOf(api, sceneOf(api, { instancedMeshes: [{ id: "rods", count: 2, transforms, ...extra }] }));
  const want = [3, 4, 5, 3, 6, 5, -1, 0, 0, 0, 0, 0];
  const rods = draw({ kind: "lines", points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }], lineSegments: [[0, 1]], colors: [1, 0, 0, 0, 0, 1] });
  assert.deepEqual(plain(rods.worldPositions, Number), want);
  const tints = plain(rods.worldColors, Number);
  assert.ok(tints[0] > tints[2], "the first instance is red");
  assert.ok(tints[8] < tints[10], "the second instance is blue");
  // The same places for a wireframe of a triangle mesh, each edge once.
  const mesh = draw({ kind: "mesh", wireframe: true, vertices: { count: 3, positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] } });
  const edges = plain(mesh.worldPositions, Number);
  assert.equal(edges.length, 2 * 3 * 6);
  assert.deepEqual([...edges.slice(0, 6), ...edges.slice(18, 24)], want);
});

test("a line instance is lit like an ordinary line with the same matrix", () => {
  const api = sceneAPI();
  // scene.LinesGeometry sends no size, so the points give it.
  const line = { kind: "lines", points: [{ x: 0.2, y: 0.1, z: 0 }, { x: 1, y: 0.1, z: 0 }], lineSegments: [[0, 1]], color: "#808080", emissive: 0 };
  const lit = (scene: any, direction: number[]) => {
    const [directionX, directionY, directionZ] = direction;
    const state = sceneOf(api, { lights: [{ id: "sun", kind: "directional", color: "#ffffff", intensity: 1, directionX, directionY, directionZ }], ...scene });
    const bundle = api.createSceneRenderBundle(320, 180, "#000000", CAMERA, api.sceneStateObjectsWithMaterials(state), [], [], [],
      Array.from(state.lights.values()), { ambientIntensity: 0.0001 }, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false);
    return plain(bundle.worldColors, (v) => Number(v).toFixed(4));
  };
  const c = Math.SQRT1_2, quarter = [c, c, 0, 0, -c, c, 0, 0, 0, 0, 1, 0, 0, 5, 0, 1];
  const matrices: Record<string, number[]> = {
    moved: placed(0, 5, 0),
    turned: quarter,
    "turned after an uneven scale": quarter.map((v, i) => (i < 4 ? 3 * v : v)),
    "scaled unevenly after a turn": quarter.map((v, i) => (i % 4 === 0 ? 3 * v : v)),
    mirrored: placed(0, 5, 0, -1),
  };
  const shades = new Set<string>();
  for (const [name, matrix] of Object.entries(matrices)) {
    for (const direction of [[-1, 0, 0], [0, -1, 0], [1, -1, 0]]) {
      for (const size of [{}, { width: 0.8, height: 0.0001, depth: 0.0001 }, { width: 2, height: 3, depth: 4 }]) {
        const ordinary = lit({ objects: [{ id: "line", ...line, ...size, parentMatrix: matrix }] }, direction);
        assert.deepEqual(lit({ instancedMeshes: [{ id: "lines", count: 1, transforms: matrix, ...line, ...size }] }, direction), ordinary, `${name}, light along ${direction}, size ${JSON.stringify(size)}`);
        shades.add(ordinary.join());
      }
    }
  }
  assert.ok(shades.size > 3, "the light reaches the lines at different angles");
});
