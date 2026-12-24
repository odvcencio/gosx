"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

type Bounds = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
type Expand = (bounds: Bounds | null, mesh: unknown, data: ArrayLike<number>, count: number) => Bounds | null;

function sceneNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function loadExpand(): Expand {
  const src: string = fs.readFileSync(path.join(__dirname, "bootstrap-src/16c3-scene-data-texture-shims.ts"), "utf8");
  const start = src.indexOf("function instancedLocalBounds");
  assert.ok(start >= 0, "expandInstancedBounds slice not found");
  const context: Record<string, unknown> = { sceneNumber, normalizeInstancedGeometryKind: (kind: string) => kind };
  vm.runInNewContext(src.slice(start), context);
  assert.strictEqual(typeof context.expandInstancedBounds, "function");
  return context.expandInstancedBounds as Expand;
}
const expand = loadExpand();

function mat(rx: number[], ry: number[], rz: number[], t: number[]): number[] {
  return [rx[0]!, ry[0]!, rz[0]!, 0, rx[1]!, ry[1]!, rz[1]!, 0, rx[2]!, ry[2]!, rz[2]!, 0, t[0]!, t[1]!, t[2]!, 1];
}
const identity = (t: number[]) => mat([1, 0, 0], [0, 1, 0], [0, 0, 1], t);

// Independent oracle: project all 8 corners of the local bounds per instance.
function oracle(pos: readonly number[], data: readonly number[], count: number, initial: Bounds | null): Bounds | null {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let j = 0; j < 3; j++) { lo[j] = Math.min(lo[j]!, pos[i + j]!); hi[j] = Math.max(hi[j]!, pos[i + j]!); }
  let bounds = initial ? { ...initial } : null;
  for (let ii = 0; ii < count; ii++) {
    const b = ii * 16;
    for (const x of [lo[0]!, hi[0]!]) for (const y of [lo[1]!, hi[1]!]) for (const z of [lo[2]!, hi[2]!]) {
      const p = [data[b]! * x + data[b + 4]! * y + data[b + 8]! * z + data[b + 12]!, data[b + 1]! * x + data[b + 5]! * y + data[b + 9]! * z + data[b + 13]!, data[b + 2]! * x + data[b + 6]! * y + data[b + 10]! * z + data[b + 14]!];
      if (!bounds) bounds = { minX: p[0]!, minY: p[1]!, minZ: p[2]!, maxX: p[0]!, maxY: p[1]!, maxZ: p[2]! };
      else { bounds.minX = Math.min(bounds.minX, p[0]!); bounds.minY = Math.min(bounds.minY, p[1]!); bounds.minZ = Math.min(bounds.minZ, p[2]!); bounds.maxX = Math.max(bounds.maxX, p[0]!); bounds.maxY = Math.max(bounds.maxY, p[1]!); bounds.maxZ = Math.max(bounds.maxZ, p[2]!); }
    }
  }
  return bounds;
}
function equal(actual: Bounds | null, expected: Bounds | null, label: string): Bounds {
  assert.ok(actual !== null && expected !== null, label + ": bounds must not be null");
  assert.ok(actual!.minX === expected!.minX && actual!.minY === expected!.minY && actual!.minZ === expected!.minZ && actual!.maxX === expected!.maxX && actual!.maxY === expected!.maxY && actual!.maxZ === expected!.maxZ, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  return actual!;
}
function check(label: string, pos: number[], mats: number[][], initial: Bounds | null = null): Bounds {
  const data = mats.flat();
  const supplied = initial ? { ...initial } : null;
  const actual = expand(supplied, { vertices: { positions: [...pos] } }, data, mats.length);
  if (initial) assert.strictEqual(actual, supplied, label + ": supplied bounds must be reused");
  return equal(actual, oracle(pos, data, mats.length, initial), label);
}
const box = [-1, -2, -3, 1, 2, 3, 0.25, -0.5, 0.75];
const cases = [
  { name: "skew", pos: box, mats: [mat([1, 0.7, -0.3], [0, 1, 0.4], [0.2, 0, 1], [3, -4, 5]), mat([1, 0, 1.5], [-0.9, 1, 0], [0, 0.6, 1], [-10, 2, 7]), mat([0.5, -1.25, 0], [2, 0.5, -0.75], [-0.4, 0, 1.2], [0, 0, -3])] },
  { name: "negative scale and reflection", pos: box, mats: [mat([-2, 0, 0], [0, 3, 0], [0, 0, -0.5], [1, 1, 1]), mat([-0.5, 1.5, 0.25], [1.5, 0.5, 0], [0, -0.25, -1], [-2, 8, 4]), mat([0, -4, 0], [-4, 0, 0], [0, 0, 2], [5, 5, 5])] },
  { name: "off-centre", pos: [10, -5, 100, 14, -1, 103, 12, -3, 101.5, 10, -1, 103], mats: [mat([0.3, -0.8, 1.1], [1.2, 0.2, -0.4], [-0.6, 0.9, 0.5], [7, -9, 11]), identity([-100, 50, 0.25])] },
  { name: "flat dimensions", pos: [-2, 4, 9, 6, 4, 9, 1, 4, 9], mats: [mat([1, 2, 3], [-1, 0.5, 2], [4, -3, 0.25], [10, 20, 30]), mat([-0.5, 0, 1.5], [2.5, -1, 0], [0, 3, -2], [-5, 5, -5])] },
  { name: "single point", pos: [3, -7, 2], mats: [mat([1, -2, 0.5], [0, 4, -1], [2, 0, -3], [100, -100, 50])] },
  { name: "large translations", pos: box, mats: [mat([1, 0.25, -0.5], [0.75, 1, 0], [0, -0.125, 2], [1e9, -1e9, 123456789]), mat([-1, 0, 0], [0, -1, 0], [0, 0, -1], [-987654321, 1e9, -1e9]), identity([1e15, -1e15, 0])] },
  { name: "zero and identity", pos: box, mats: [mat([0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]), mat([0, 0, 0], [0, 0, 0], [0, 0, 0], [5, -6, 7]), identity([0, 0, 0])] },
];
for (const c of cases) test(`${c.name} transforms match corner projection exactly`, () => check(c.name, c.pos, c.mats));

test("seeded dense affine transforms match corner projection exactly", () => {
  let seed = 0x12345678;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const entry = () => rand() * 4 - 2;
  const mats = Array.from({ length: 17 }, () => mat([entry(), entry(), entry()], [entry(), entry(), entry()], [entry(), entry(), entry()], [rand() * 2000 - 1000, rand() * 2000 - 1000, rand() * 2000 - 1000]));
  check("dense affine", box, mats);
});
test("reused matrix edits and fresh transforms are seen (no stale cache)", () => {
  const mats = [identity([0, 0, 0])];
  const first = check("before edit", box, mats);
  mats[0]![0] = -2; mats[0]![4] = 0.5; mats[0]![9] = 3; mats[0]![12] = 1000; mats[0]![13] = -1000;
  const second = check("after in-place edit", box, mats);
  assert.ok(second.minX !== first.minX || second.maxX !== first.maxX || second.minY !== first.minY || second.maxY !== first.maxY, "edited transforms must change bounds");
  check("fresh transforms", box, [mat([-3, 0, 1], [0, 0.5, 0], [2, 0, -1], [9, 9, 9])]);
  equal(check("first transforms again", box, [identity([0, 0, 0])]), first, "returning to the first transforms must reproduce its bounds");
});
test("null stays null, zero count is a no-op, and union reuses supplied bounds", () => {
  const mesh = { vertices: { positions: [...box] } };
  assert.strictEqual(expand(null, mesh, identity([1, 2, 3]), 0), null);
  const initial = { minX: -100, minY: 0, minZ: -50, maxX: 1, maxY: 60, maxZ: 2 };
  const snapshot = { ...initial };
  assert.strictEqual(expand(initial, mesh, identity([1, 2, 3]), 0), initial);
  equal(initial, snapshot, "count 0 must not change bounds");
  const mats = [mat([2, -1, 0.5], [0, 1, 3], [-0.25, 0, 1], [4, 4, 4]), mat([-1, 0, 0], [0, 2, -1], [1, 0, 0.5], [-30, 10, 0])];
  const result = expand(initial, mesh, mats.flat(), mats.length);
  assert.strictEqual(result, initial, "supplied bounds object must be reused in place");
  equal(result, oracle(box, mats.flat(), mats.length, snapshot), "union with previous bounds");
});
test("a matrix that is not finite is left out of the box", () => {
  const mesh = { vertices: { positions: [...box] } };
  const broken = identity([NaN, 0, 0]), endless = identity([0, Infinity, 0]), whole = identity([3, 4, 5]);
  const expected = oracle(box, whole, 1, null);
  for (const mats of [[broken, whole], [whole, endless], [endless, broken, whole]]) equal(expand(null, mesh, mats.flat(), mats.length), expected, "one whole matrix");
  assert.strictEqual(expand(null, mesh, broken, 1), null, "no whole matrix, no box");
});
test("geometry that is edited in place is measured again, and an immutable stream only at a new revision", () => {
  const live = { positions: [...box], count: box.length / 3 }, fixed = { ...live, positions: [...box], immutable: true, revision: 1 };
  const width = (vertices: unknown) => { const b = expand(null, { vertices }, identity([0, 0, 0]), 1)!; return b.maxX - b.minX; };
  assert.deepEqual([width(live), width(fixed)], [2, 2]);
  live.positions[3] = 9; fixed.positions[3] = 9;
  assert.deepEqual([width(live), width(fixed)], [10, 2]);
  fixed.revision = 2;
  assert.strictEqual(width(fixed), 10);
});
test("a cube is as big as its size, whatever width it kept", () => {
  const cube = { kind: "cube", size: 6, width: 1, height: 1, depth: 1 };
  assert.deepEqual({ ...expand(null, cube, identity([0, 0, 0]), 1) }, { minX: -3, minY: -3, minZ: -3, maxX: 3, maxY: 3, maxZ: 3 });
  assert.deepEqual({ ...expand(null, { ...cube, kind: "box" }, identity([0, 0, 0]), 1) }, { minX: -0.5, minY: -0.5, minZ: -0.5, maxX: 0.5, maxY: 0.5, maxZ: 0.5 });
});
