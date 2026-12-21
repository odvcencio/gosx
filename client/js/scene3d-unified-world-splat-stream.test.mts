import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import {
  createUnifiedResidencyBudget,
  selectSplatPages,
  validateSplatManifest,
  type SplatStreamManifest,
  type UnifiedResidencyBudget,
} from '../runtime/scene3d/splat-stream.ts';

type WorldObject = { assetUri: string; importance: number };
type WorldCell = {
  key: string;
  coord: { x: number; y: number; z: number };
  origin: [number, number, number];
  center: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  radius: number;
  objects: WorldObject[];
  hlodMeshUri?: string;
  hlodError?: number;
  impostorAtlasUri?: string;
  totalTriangles: number;
  totalBytes: number;
  priority: number;
};
type WorldManifest = {
  schemaVersion: number;
  cellSize: number;
  loadRadius: number;
  unloadRadius: number;
  hlodDistance: number;
  impostorDistance: number;
  worldMin: [number, number, number];
  worldMax: [number, number, number];
  cells: WorldCell[];
  totalObjects: number;
  totalTriangles: number;
  totalBytes: number;
  digestHex: string;
};
type PlanEntry = { key: string; tier: string; distance: number; score: number; prefetch?: boolean };
type StreamReport = { loaded: string[] };
type WorldController = {
  plan(camera: readonly [number, number, number], forward?: readonly [number, number, number]): PlanEntry[];
  update(camera: readonly [number, number, number], forward?: readonly [number, number, number], velocity?: readonly [number, number, number]): Promise<StreamReport>;
  dispose(): void;
};
type LazyWorldController = WorldController & { getDecodedCellCount(): number };
type WorldControllerOptions = {
  manifest: WorldManifest | Uint8Array;
  loadCell?: (cell: WorldCell, tier: string, context?: unknown) => unknown | Promise<unknown>;
  loadRadius?: number;
  unloadRadius?: number;
  hlodDistance?: number;
  impostorDistance?: number;
  tierHysteresis?: number;
  prefetchSeconds?: number;
  maxResidentCells?: number;
  maxResidentBytes?: number;
  maxLoadsPerUpdate?: number;
  sharedBudget?: UnifiedResidencyBudget;
};
type WorldApi = {
  decodeBinaryManifest(bytes: Uint8Array): WorldManifest;
  createWorldStreamController(options: WorldControllerOptions): WorldController;
  createLazyWorldStreamController(options: WorldControllerOptions): LazyWorldController;
};
type TypeScriptApi = {
  transpileModule(source: string, options: { compilerOptions: { target: number; module: number } }): { outputText: string };
  ScriptTarget: { ES2022: number };
  ModuleKind: { None: number };
};
type WindowBag = { __gosx_scene3d_world_stream_api?: unknown };

const typescript = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript') as TypeScriptApi;

function loadWorldApi(): WorldApi {
  const source = fs.readFileSync(new URL('../runtime/scene3d/world-stream.ts', import.meta.url), 'utf8');
  const output = typescript.transpileModule(source, {
    compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.None },
  }).outputText;
  const context = { window: {} as WindowBag, TextDecoder, Uint8Array, ArrayBuffer, DataView, AbortController };
  vm.runInNewContext(output, context);
  const api = context.window.__gosx_scene3d_world_stream_api;
  if (!api || typeof api !== 'object') throw new TypeError('world-stream API was not installed');
  return api as WorldApi;
}

function binaryWorldManifest(): Uint8Array {
  const bytes: number[] = [];
  const emit = (size: number, write: (view: DataView) => void): void => {
    const buffer = new ArrayBuffer(size);
    write(new DataView(buffer));
    bytes.push(...new Uint8Array(buffer));
  };
  const u32 = (value: number): void => emit(4, view => view.setUint32(0, value, true));
  const i32 = (value: number): void => emit(4, view => view.setInt32(0, value, true));
  const i64 = (value: number): void => emit(8, view => view.setBigInt64(0, BigInt(value), true));
  const f32 = (value: number): void => emit(4, view => view.setFloat32(0, value, true));
  const f64 = (value: number): void => emit(8, view => view.setFloat64(0, value, true));
  const string = (value: string): void => {
    const encoded = new TextEncoder().encode(value);
    u32(encoded.length);
    bytes.push(...encoded);
  };
  const cell = (key: string, x: number, importance: number): void => {
    string(key);
    i32(x / 10); i32(0); i32(0);
    for (const value of [x, 0, 0, x, 0, 0, x - 4, -4, -4, x + 4, 4, 4]) f64(value);
    f64(4); string(''); f64(0); string(''); u32(12); i64(64); f64(1); u32(1);
    string(`${key}-object`); string(`${key}.glb`);
    f32(0); f32(0); f32(0); f32(1); f64(importance);
    u32(12); i64(64); i32(0); string(''); u32(1); string('tag');
  };
  u32(0x31535747); u32(1); u32(0); u32(2);
  for (const value of [10, 30, 40, 10, 20, -100, -100, -100, 100, 100, 100]) f64(value);
  u32(2); u32(24); i64(128); string('incremental-test');
  cell('near', 0, 2);
  cell('far', 32, 9);
  let hash = 0xcbf29ce484222325n;
  for (const value of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(value)) * 0x100000001b3n);
  emit(8, view => view.setBigUint64(0, hash, true));
  return new Uint8Array(bytes);
}

function splatManifest(): SplatStreamManifest {
  return validateSplatManifest({
    version: 1,
    count: 2,
    pages: [
      { id: 0, offset: 0, count: 1, min: [-100, -100, -100], max: [100, 100, 100], shScale: 0, children: [1] },
      { id: 1, offset: 48, count: 1, min: [19, -1, -1], max: [21, 1, 1], shScale: 0, children: [] },
    ],
  });
}

function comparablePlan(entries: PlanEntry[]): Array<{ key: string; tier: string; distance: number; score: number }> {
  return Array.from(entries, entry => ({ key: entry.key, tier: entry.tier, distance: entry.distance, score: entry.score }));
}

test('splat selection uses perceptual error, velocity prefetch, retained-page hysteresis, and shared VRAM claims', () => {
  const manifest = splatManifest();
  const staticSelection = selectSplatPages(manifest, [0, 0, 0], 512, 100, 20);
  assert.deepEqual(staticSelection, [0]);
  const prefetched = selectSplatPages(manifest, [0, 0, 0], 512, 100, 20, undefined, Infinity, {
    velocity: [20, 0, 0], prefetchSeconds: 0.75,
  });
  assert.deepEqual(prefetched, [0, 1]);
  const retained = selectSplatPages(manifest, [0, 0, 0], 512, 100, 20, undefined, Infinity, {
    previousIds: [1], hysteresisFactor: 0.25,
  });
  assert.deepEqual(retained, [0, 1]);

  const shared = createUnifiedResidencyBudget(256);
  let worldLeaseEvicted = false;
  assert.equal(shared.reserve('world', 'meshlet-1', 256, 1, () => { worldLeaseEvicted = true; }), true);
  const evictedPages: number[] = [];
  const sharedSelection = selectSplatPages(manifest, [0, 0, 0], 256, 100, 0, undefined, Infinity, {
    sharedBudget: shared,
    onSharedEvict: pageId => evictedPages.push(pageId),
  });
  assert.deepEqual(sharedSelection, [0]);
  assert.equal(worldLeaseEvicted, true);
  assert.equal(shared.usedBytes, 256);
  assert.equal(shared.reserve('world', 'meshlet-2', 256, 1e20), true);
  assert.deepEqual(evictedPages, [0]);
  assert.equal(shared.usedBytes, 256);
});

test('lazy spatial directory matches eager plans, decodes active cells only, and schedules directional prefetch with LOD hysteresis', async () => {
  const world = loadWorldApi();
  const binary = binaryWorldManifest();
  const eagerManifest = world.decodeBinaryManifest(binary);
  const eager = world.createWorldStreamController({
    manifest: eagerManifest, loadRadius: 10, unloadRadius: 40, maxResidentCells: 2, maxResidentBytes: 128,
  });
  const lazy = world.createLazyWorldStreamController({
    manifest: binary, loadRadius: 10, unloadRadius: 40, maxResidentCells: 2, maxResidentBytes: 128,
    loadCell: cell => ({ key: cell.key, assetUri: cell.objects[0]?.assetUri ?? '' }),
  });
  assert.equal(lazy.getDecodedCellCount(), 0);
  assert.deepEqual(comparablePlan(lazy.plan([0, 0, 0])), comparablePlan(eager.plan([0, 0, 0])));
  assert.equal(lazy.getDecodedCellCount(), 0);
  const report = await lazy.update([0, 0, 0]);
  assert.deepEqual(Array.from(report.loaded), ['near']);
  assert.equal(lazy.getDecodedCellCount(), 1);

  const shared = createUnifiedResidencyBudget(320);
  const prefetchedKeys: string[] = [];
  const streaming = world.createWorldStreamController({
    manifest: eagerManifest, loadRadius: 10, unloadRadius: 40, prefetchSeconds: 1,
    maxResidentCells: 1, maxResidentBytes: 64, maxLoadsPerUpdate: 1, sharedBudget: shared,
    loadCell: cell => { prefetchedKeys.push(cell.key); return { key: cell.key }; },
  });
  await streaming.update([0, 0, 0], [1, 0, 0], [32, 0, 0]);
  assert.deepEqual(prefetchedKeys, ['far']);
  assert.equal(shared.usedBytes, 64);
  const splatPages = selectSplatPages(splatManifest(), [0, 0, 0], 256, 100, 0, undefined, Infinity, { sharedBudget: shared });
  assert.deepEqual(splatPages, [0]);
  assert.equal(shared.usedBytes, 320);

  const singleCellManifest: WorldManifest = {
    ...eagerManifest,
    cells: [eagerManifest.cells[0]!],
    totalObjects: 1,
    totalTriangles: 12,
    totalBytes: 64,
  };
  const tiers: string[] = [];
  const tiered = world.createWorldStreamController({
    manifest: singleCellManifest, loadRadius: 10, unloadRadius: 30, hlodDistance: 10, impostorDistance: 20,
    tierHysteresis: 3, maxResidentCells: 1, maxResidentBytes: 64,
    loadCell: (_cell, tier) => { tiers.push(tier); return { tier }; },
  });
  await tiered.update([0, 0, 0]);
  await tiered.update([15, 0, 0]);
  assert.deepEqual(tiers, ['full']);
  await tiered.update([18, 0, 0]);
  await tiered.update([16, 0, 0]);
  assert.deepEqual(tiers, ['full', 'hlod']);
  eager.dispose();
  lazy.dispose();
  streaming.dispose();
  tiered.dispose();
});
