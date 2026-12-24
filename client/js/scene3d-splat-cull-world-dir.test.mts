import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

function loadClassic(path: string): any {
  const source = fs.readFileSync(new URL(path, import.meta.url), "utf8");
  const context: Record<string, any> = { window: {}, TextDecoder, Uint8Array, ArrayBuffer, DataView, AbortController };
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  vm.runInNewContext(output, context);
  return context.window.__gosx_scene3d_world_stream_api;
}

function loadModule(path: string): Record<string, any> {
  const source = fs.readFileSync(new URL(path, import.meta.url), "utf8");
  const exports: Record<string, any> = {};
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.runInNewContext(output, { exports });
  return exports;
}

function binaryManifest(): Uint8Array {
  const bytes: number[] = [];
  const number = (size: number, setter: (view: DataView) => void) => {
    const buffer = new ArrayBuffer(size);
    setter(new DataView(buffer));
    bytes.push(...new Uint8Array(buffer));
  };
  const u32 = (value: number) => number(4, view => view.setUint32(0, value, true));
  const i32 = (value: number) => number(4, view => view.setInt32(0, value, true));
  const i64 = (value: number) => number(8, view => view.setBigInt64(0, BigInt(value), true));
  const f32 = (value: number) => number(4, view => view.setFloat32(0, value, true));
  const f64 = (value: number) => number(8, view => view.setFloat64(0, value, true));
  const str = (value: string) => {
    const encoded = new TextEncoder().encode(value);
    u32(encoded.length);
    bytes.push(...encoded);
  };
  const cell = (key: string, x: number, importance: number) => {
    str(key); i32(x); i32(0); i32(0);
    for (const value of [x, 0, 0, x, 0, 0, x - 4, -4, -4, x + 4, 4, 4]) f64(value);
    f64(4); str(""); f64(0); str(""); u32(12); i64(64); f64(1); u32(1);
    str(`${key}-object`); str(`${key}.glb`); f32(0); f32(0); f32(0); f32(1); f64(importance);
    u32(12); i64(64); i32(0); str(""); u32(1); str("tag");
  };
  u32(0x31535747); u32(1); u32(0); u32(2);
  for (const value of [10, 30, 40, 10, 20, -100, -100, -100, 100, 100, 100]) f64(value);
  u32(2); u32(24); i64(128); str("lazy-test");
  cell("near", 0, 2);
  cell("far", 32, 9);
  let hash = 0xcbf29ce484222325n;
  for (const value of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(value)) * 0x100000001b3n);
  number(8, view => view.setBigUint64(0, hash, true));
  return new Uint8Array(bytes);
}

test("sort-key culling is conservative and retains sorted-key sentinel behavior", () => {
  const wgslApi = loadModule("../runtime/scene3d/splat-wgsl.ts");
  const sortApi = loadModule("../runtime/scene3d/splat-sort-wgsl.ts");
  const keys = wgslApi.cullSplatSortKeysWGSL(sortApi.SPLAT_SORT_KEYS_WGSL);
  assert.match(keys, /viewProj: mat4x4f/);
  assert.match(keys, /screenRadius < 0\.5/);
  // A culled splat sorts before the padding of a small cloud. With equal keys
  // a padding entry could be drawn, which repeats the last splat.
  assert.match(keys, /i >= params\.count\) \{ keys\[i\] = 0xffffffffu/);
  assert.match(keys, /keys\[i\] = 0xfffffffeu;\s+order\[i\] = record;/);
  assert.match(wgslApi.SPLAT_RENDER_WGSL, /clip\.z \+ clipRadius\.z < 0\.0/);
  assert.match(wgslApi.SPLAT_RENDER_WGSL, /screenRadius < 0\.5/);
  const wgpuSource = fs.readFileSync(new URL("../runtime/scene3d/splat-wgpu.ts", import.meta.url), "utf8");
  assert.ok(wgpuSource.includes("getCullStats"));
});

test("lazy world directory ranks like eager decode and decodes cells only on demand", async () => {
  const world = loadClassic("../runtime/scene3d/world-stream.ts");
  const binary = binaryManifest();
  const eagerManifest = world.decodeBinaryManifest(binary);
  const eager = world.createWorldStreamController({
    manifest: eagerManifest, loadRadius: 30, unloadRadius: 40, maxResidentCells: 1, maxResidentBytes: 64, maxLoadsPerUpdate: 1,
  });
  let loadedCell = "";
  const lazy = world.createLazyWorldStreamController({
    manifest: binary,
    loadRadius: 30,
    unloadRadius: 40,
    maxResidentCells: 1,
    maxResidentBytes: 64,
    maxLoadsPerUpdate: 1,
    loadCell: async (cell: any) => {
      loadedCell = cell.key;
      assert.equal(cell.objects[0].assetUri, `${cell.key}.glb`);
      return { key: cell.key };
    },
  });
  assert.equal(lazy.getDecodedCellCount(), 0);
  assert.deepEqual(Array.from(lazy.plan([0, 0, 0]), (entry: any) => ({ ...entry })),
    Array.from(eager.plan([0, 0, 0]), (entry: any) => ({ ...entry })));
  assert.equal(lazy.getDecodedCellCount(), 0);
  const eagerReport = await eager.update([0, 0, 0]);
  const lazyReport = await lazy.update([0, 0, 0]);
  assert.equal(loadedCell, "near");
  assert.deepEqual(lazyReport.loaded, eagerReport.loaded);
  assert.deepEqual(lazy.getResidentCells().map((cell: any) => cell.key), eager.getResidentCells().map((cell: any) => cell.key));
  assert.equal(lazy.getDecodedCellCount(), 1);
  lazy.dispose();
  eager.dispose();
});

