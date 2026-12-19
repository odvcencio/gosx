import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const source = fs.readFileSync(new URL("../runtime/scene3d/world-stream.ts", import.meta.url), "utf8");
const context: any = { window: {}, TextDecoder, Uint8Array, ArrayBuffer, DataView };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
const world = context.window.__gosx_scene3d_world_stream_api;

function linearReference(cells: any[], camera: number[], unloadRadius: number, forward = [0, 0, -1]) {
  const fwdLength = Math.hypot(...forward) || 1;
  const fwd = forward.map(value => value / fwdLength);
  return cells.map((cell, index) => {
    let sq = 0;
    for (let axis = 0; axis < 3; axis++) {
      const p = Number.isFinite(camera[axis]) ? camera[axis] : 0;
      if (p < cell.boundsMin[axis]) sq += (cell.boundsMin[axis] - p) ** 2;
      else if (p > cell.boundsMax[axis]) sq += (p - cell.boundsMax[axis]) ** 2;
    }
    const distance = Math.sqrt(sq);
    if (distance > unloadRadius) return null;
    const dx = cell.center[0] - camera[0], dy = cell.center[1] - camera[1], dz = cell.center[2] - camera[2];
    const centerDistance = Math.hypot(dx, dy, dz);
    const dot = centerDistance > 1e-6 ? (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / centerDistance : 0;
    const importance = cell.objects.reduce((max: number, object: any) => Math.max(max, object.importance), 0);
    const score = 1000 / (1 + distance) + (dot > 0 ? dot * 0.25 : 0) + importance * 0.1;
    const tier = distance >= 20 ? "impostor" : distance >= 10 ? "hlod" : "full";
    return { key: cell.key, tier, distance, score, coord: cell.coord, index };
  }).filter(Boolean).sort((a: any, b: any) =>
    b.score - a.score || a.distance - b.distance ||
    a.coord.x - b.coord.x || a.coord.y - b.coord.y || a.coord.z - b.coord.z || a.index - b.index
  ).map(({ key, tier, distance, score }: any) => ({ key, tier, distance, score }));
}

test("resident cells match the exhaustive plan after moves and teleports", async () => {
  let reads = 0;
  const cells = Array.from({ length: 1024 }, (_, i) => {
    const x = (i - 512) * 10, w = i === 400 ? 1300 : 5;
    return { key: String(i), coord: { x, y: 0, z: 0 }, center: [x,0,0],
      get boundsMin() { reads++; return [x - w,-5,-5]; },
      boundsMax: [x + w,5,5], priority: 1, objects: [], totalBytes: 0 };
  });
  const controller = world.createWorldStreamController({
    manifest: { cellSize: 10, loadRadius: 20, unloadRadius: 25, hlodDistance: 10, impostorDistance: 20, cells },
    maxLoadsPerUpdate: 100,
  });
  let expected = new Set<string>();
  for (const camera of [[0,0,0],[19,0,0],[-31,0,0],[4375,0,0],[0,0,0]]) {
    const all = controller.plan(camera);
    assert.deepEqual(Array.from(all, (entry: any) => ({ ...entry })), linearReference(cells, camera, 25));
    expected = new Set(Array.from(all).filter((entry: any) => entry.distance <= 20 ||
      (entry.distance <= 25 && expected.has(entry.key))).map((entry: any) => entry.key));
    reads = 0;
    await controller.update(camera);
    assert.ok(reads < cells.length / 2, "update rescanned the full manifest");
    const actual = Array.from(controller.getResidentCells(), (entry: any) => entry.key).sort();
    assert.deepEqual(actual, Array.from(expected).sort());
  }
  controller.dispose();
});

test("spatial plan ordering is deterministic for equal score and coordinate", () => {
  const cells = Array.from({ length: 256 }, (_, i) => ({
    key: `cell-${i}`,
    coord: i < 4 ? { x: 0, y: 0, z: 0 } : { x: i % 7, y: i % 3, z: i % 11 },
    origin: [0, 0, 0], center: [0, 0, 0],
    boundsMin: [0, 0, 0], boundsMax: [0, 0, 0],
    radius: 0, objects: [], totalTriangles: 0, totalBytes: 0, priority: 0,
  }));
  const controller = world.createWorldStreamController({
    manifest: { cellSize: 10, loadRadius: 10, unloadRadius: 25, hlodDistance: 10, impostorDistance: 20, cells },
  });
  const expected = linearReference(cells, [0, 0, 0], 25);
  const first = Array.from(controller.plan([0, 0, 0]), (entry: any) => ({ ...entry }));
  const second = Array.from(controller.plan([0, 0, 0]), (entry: any) => ({ ...entry }));
  assert.deepEqual(first, expected);
  assert.deepEqual(second, expected);
  assert.deepEqual(first.slice(0, 4).map((entry: any) => entry.key), ["cell-0", "cell-1", "cell-2", "cell-3"]);
  controller.dispose();
});

test("empty and enormous bounds remain safe indexed plan inputs", () => {
  const empty = world.createWorldStreamController({
    manifest: { cellSize: 10, loadRadius: 10, unloadRadius: 25, hlodDistance: 10, impostorDistance: 20, cells: [] },
  });
  assert.deepEqual(Array.from(empty.plan([0, 0, 0])), []);
  empty.dispose();

  const cells = Array.from({ length: 256 }, (_, i) => ({
    key: `far-${i}`, coord: { x: i, y: 0, z: 0 },
    origin: [0, 0, 0], center: [i * 10000, 0, 0],
    boundsMin: [i * 10000 - 1, -1, -1], boundsMax: [i * 10000 + 1, 1, 1],
    radius: 1, objects: [], totalTriangles: 0, totalBytes: 0, priority: 0,
  }));
  cells.push({
    key: "huge", coord: { x: -1, y: 0, z: -1 }, origin: [0, 0, 0], center: [0, 0, 0],
    boundsMin: [-1e9, -1e9, -1e9], boundsMax: [1e9, 1e9, 1e9],
    radius: 1e9, objects: [], totalTriangles: 0, totalBytes: 0, priority: 0,
  });
  const controller = world.createWorldStreamController({
    manifest: { cellSize: 10, loadRadius: 10, unloadRadius: 25, hlodDistance: 10, impostorDistance: 20, cells },
  });
  const camera = [999999999, 0, 999999999];
  assert.deepEqual(
    Array.from(controller.plan(camera), (entry: any) => ({ ...entry })),
    linearReference(cells, camera, 25),
  );
  controller.dispose();
});

function manifest(size: number, cells: number, objects = 0, tags = 0) {
  const bytes = new Uint8Array(size + 8), view = new DataView(bytes.buffer);
  view.setUint32(0, world.MANIFEST_MAGIC, true);
  view.setUint32(4, world.SCHEMA_VERSION, true);
  view.setUint32(12, cells, true);
  if (objects) view.setUint32(124 + 156, objects, true);
  if (tags) view.setUint32(124 + 160 + 52, tags, true);
  let h = 0xcbf29ce484222325n;
  for (const b of bytes.subarray(0, size)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  view.setBigUint64(size, h, true);
  return bytes;
}

test("binary counts must fit before allocating cells, objects or tags", () => {
  assert.throws(() => world.decodeBinaryManifest(manifest(124, 0xffffffff)), /cell count/);
  assert.throws(() => world.decodeBinaryManifest(manifest(284, 1, 0xffffffff)), /object count/);
  assert.throws(() => world.decodeBinaryManifest(manifest(340, 1, 1, 0xffffffff)), /tag count/);
  assert.throws(() => world.decodeBinaryManifest(manifest(340 + 4 * 1025, 1, 1, 1025)), /tag count/);
  assert.equal(world.decodeBinaryManifest(manifest(340, 1, 1)).cells[0].objects.length, 1);
});
