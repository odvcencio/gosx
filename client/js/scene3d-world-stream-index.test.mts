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
    assert.equal(all.length, cells.length);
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
