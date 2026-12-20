import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const floatingOriginSource = fs.readFileSync(new URL("../runtime/scene3d/floating-origin.ts", import.meta.url), "utf8");
const worldStreamSource = fs.readFileSync(new URL("../runtime/scene3d/world-stream.ts", import.meta.url), "utf8");

function loadApis() {
  const context: Record<string, any> = {
    window: {},
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    AbortController,
    AbortSignal,
  };
  for (const src of [floatingOriginSource, worldStreamSource]) {
    const out = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    vm.runInNewContext(out, context);
  }
  return {
    foApi: context.window.__gosx_scene3d_floating_origin_api,
    wsApi: context.window.__gosx_scene3d_world_stream_api,
  };
}

function makeCell(key: string, x: number, totalBytes: number, y = 0, z = 0, priority = 1) {
  return {
    key,
    coord: { x, y, z },
    origin: [x - 5, y - 5, z - 5],
    center: [x, y, z],
    boundsMin: [x - 5, y - 5, z - 5],
    boundsMax: [x + 5, y + 5, z + 5],
    radius: 5,
    totalTriangles: 10,
    totalBytes,
    priority,
    objects: [
      {
        id: `${key}-obj`,
        assetUri: `${key}.glb`,
        cellOffset: [0, 0, 0],
        radius: 1,
        importance: 1,
        triangleCount: 10,
        byteSize: totalBytes,
        hlodLevel: 0,
        impostorAtlasUri: "",
        tags: [],
      },
    ],
  };
}

function makeManifest(cells: any[], overrides: Record<string, any> = {}) {
  const totalBytes = cells.reduce((sum, c) => sum + c.totalBytes, 0);
  return {
    schemaVersion: 1,
    cellSize: 64,
    loadRadius: 1000,
    unloadRadius: 2000,
    hlodDistance: 500,
    impostorDistance: 900,
    worldMin: [-2000, -100, -2000],
    worldMax: [2000, 100, 2000],
    cells,
    totalObjects: cells.length,
    totalTriangles: cells.length * 10,
    totalBytes,
    digestHex: "budget-test",
    ...overrides,
  };
}

function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("byte budgets omitted keep backward-compatible unbounded behavior and report telemetry", async () => {
  const { wsApi } = loadApis();
  const cells = [makeCell("A", 0, 400), makeCell("B", 10, 500), makeCell("C", 20, 600)];
  const ctrl = wsApi.createWorldStreamController({
    manifest: makeManifest(cells),
    maxLoadsPerUpdate: 3,
    loadCell: async (cell: any, tier: string) => ({ key: cell.key, tier }),
  });

  const report = await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(report.residentCount, 3);
  assert.equal(report.residentBytes, 1500);
  assert.equal(report.inFlightCount, 0);
  assert.equal(report.inFlightBytes, 0);
  assert.equal(report.maxResidentBytes, null);
  assert.equal(report.maxInFlightBytes, null);

  const st = ctrl.stats();
  assert.equal(st.residentBytes, 1500);
  assert.equal(st.peakResidentBytes, 1500);
  assert.equal(st.peakInFlightBytes, 1500);
  assert.equal(st.inFlightBytes, 0);
  assert.equal(st.byteEvictCount, 0);
  assert.equal(st.cancelCount, 0);
  assert.equal(st.originEpoch, 0);
  ctrl.dispose();
});

test("maxResidentBytes evicts farthest cells under byte pressure and skips oversize cells", async () => {
  const { wsApi } = loadApis();
  const loaded: string[] = [];
  const evicted: string[] = [];
  const cells = [
    makeCell("A", 0, 400),
    makeCell("B", 40, 400),
    makeCell("C", 80, 400),
    makeCell("HUGE", 5, 2000),
  ];
  const ctrl = wsApi.createWorldStreamController({
    manifest: makeManifest(cells),
    maxResidentBytes: 800,
    maxLoadsPerUpdate: 4,
    loadCell: async (cell: any, tier: string) => {
      loaded.push(cell.key);
      return { key: cell.key, tier };
    },
    evictCell: (key: string) => {
      evicted.push(key);
    },
  });

  // At x=0, A and B fit (800B); C is excluded by resident budget; HUGE exceeds cap and is skipped.
  const r1 = await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.deepEqual(Array.from(r1.loaded).sort(), ["A", "B"]);
  assert.equal(r1.residentBytes, 800);
  assert.equal(r1.pending, 0);
  assert.ok(!loaded.includes("HUGE"));

  // Moving to x=80 makes C closest (dist 0), B mid (dist 40), A farthest (dist 80).
  // C loads and pushes residentBytes to 1200 -> A (farthest) is evicted back down to 800B.
  const r2 = await ctrl.update([80, 0, 0], [-1, 0, 0]);
  assert.deepEqual(Array.from(r2.loaded), ["C"]);
  assert.deepEqual(Array.from(r2.evicted), ["A"]);
  assert.equal(r2.residentBytes, 800);
  assert.equal(ctrl.getCellState("A").state, "unloaded");
  assert.equal(ctrl.getCellState("B").state, "resident");
  assert.equal(ctrl.getCellState("C").state, "resident");

  const st = ctrl.stats();
  assert.equal(st.residentBytes, 800);
  assert.equal(st.peakResidentBytes, 1200);
  assert.equal(st.byteEvictCount, 1);
  assert.ok(evicted.includes("A"));
  ctrl.dispose();
});

test("maxResidentBytes breaks distance ties by evicting oldest loaded cell", async () => {
  const { wsApi } = loadApis();
  const baseNew = makeCell("NEW", 100, 500);
  const tieCells = [
    makeCell("OLD", 0, 500),
    makeCell("MID", 0, 500),
    {
      ...baseNew,
      objects: [{ ...baseNew.objects[0], importance: 10 }],
    },
  ];
  const eqCtrl = wsApi.createWorldStreamController({
    manifest: makeManifest(tieCells),
    maxResidentBytes: 1000,
    maxLoadsPerUpdate: 1,
    loadCell: async (cell: any) => ({ key: cell.key }),
  });
  await eqCtrl.update([0, 0, 0], [1, 0, 0]); // OLD loaded first (seq 1)
  await eqCtrl.update([0, 0, 0], [1, 0, 0]); // MID loaded second (seq 2)
  // At x=50 with forward [0, 1, 0], all three have identical surface distance = 45.
  // NEW ranks highest due to object importance 10, so it loads and triggers byte eviction
  // between OLD (dist 45, seq 1) and MID (dist 45, seq 2). OLD must be evicted.
  const rEvict = await eqCtrl.update([50, 0, 0], [0, 1, 0]);
  assert.deepEqual(Array.from(rEvict.loaded), ["NEW"]);
  assert.deepEqual(Array.from(rEvict.evicted), ["OLD"]);
  assert.equal(eqCtrl.getCellState("OLD").state, "unloaded");
  assert.equal(eqCtrl.getCellState("MID").state, "resident");
  assert.equal(eqCtrl.getCellState("NEW").state, "resident");
  assert.equal(eqCtrl.stats().byteEvictCount, 1);

  eqCtrl.dispose();
});

test("maxInFlightBytes caps concurrent load bytes and reports live in-flight telemetry", async () => {
  const { wsApi } = loadApis();
  const calls: Array<{ key: string; bytes: number; d: ReturnType<typeof deferred> }> = [];
  const cells = [
    makeCell("A", 0, 600),
    makeCell("B", 20, 600),
    makeCell("C", 40, 350),
    makeCell("BIG", 5, 1200),
  ];
  const ctrl = wsApi.createWorldStreamController({
    manifest: makeManifest(cells),
    maxInFlightBytes: 1000,
    maxLoadsPerUpdate: 4,
    loadCell: (cell: any) => {
      const d = deferred();
      calls.push({ key: cell.key, bytes: cell.totalBytes, d });
      return d.promise;
    },
  });

  // A (600) starts; BIG (1200) exceeds maxInFlightBytes and is skipped; B (600) would push to 1200 so deferred;
  // C (350) fits in remaining 400B -> total in-flight = 950 <= 1000.
  const u1 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.deepEqual(calls.map((c) => c.key), ["A", "C"]);
  assert.equal(ctrl.stats().inFlightCount, 2);
  assert.equal(ctrl.stats().inFlightBytes, 950);
  assert.equal(ctrl.stats().peakInFlightBytes, 950);

  // Overlapping update while A and C are still loading must not exceed maxInFlightBytes (950 + 600 > 1000).
  const u2 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls.length, 2);
  assert.equal(ctrl.stats().inFlightBytes, 950);
  const r2 = await u2;
  assert.equal(r2.pending, 1); // B still waiting on in-flight budget
  assert.equal(r2.inFlightBytes, 950);

  // Resolve A and C -> in-flight drops to 0 and residentBytes becomes 950.
  calls[0].d.resolve({ key: "A" });
  calls[1].d.resolve({ key: "C" });
  const r1 = await u1;
  assert.equal(r1.residentBytes, 950);
  assert.equal(r1.inFlightBytes, 0);
  assert.equal(r1.pending, 1);

  // Next update can now start B (600 <= 1000).
  const u3 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.deepEqual(calls.map((c) => c.key), ["A", "C", "B"]);
  assert.equal(ctrl.stats().inFlightBytes, 600);
  calls[2].d.resolve({ key: "B" });
  const r3 = await u3;
  assert.equal(r3.residentBytes, 1550);
  assert.equal(r3.inFlightBytes, 0);
  assert.equal(ctrl.stats().peakInFlightBytes, 950);
  assert.equal(ctrl.stats().peakResidentBytes, 1550);
  ctrl.dispose();
});

test("floating-origin rebase immediately aborts stale in-flight loads via AbortSignal and epoch", async () => {
  const { foApi, wsApi } = loadApis();
  const fo = foApi.createFloatingOriginState({ cellSize: 512, shiftThreshold: 512, hysteresis: 64 });
  const calls: Array<{ key: string; signal?: AbortSignal; originEpoch: number; d: ReturnType<typeof deferred> }> = [];
  const released: string[] = [];
  const cells = [makeCell("NEAR", 0, 500), makeCell("FAR", 3000, 500)];

  const ctrl = wsApi.createWorldStreamController({
    manifest: makeManifest(cells, { loadRadius: 1000, unloadRadius: 4000 }),
    floatingOrigin: fo,
    loadCell: (cell: any, _tier: string, ctx: any) => {
      const d = deferred();
      calls.push({ key: cell.key, signal: ctx?.signal, originEpoch: ctx?.originEpoch, d });
      return d.promise;
    },
    evictCell: (key: string) => {
      released.push(key);
    },
  });

  // 1. Start load at epoch 0.
  const u1 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, "NEAR");
  assert.equal(calls[0].originEpoch, 0);
  assert.equal(calls[0].signal?.aborted, false);
  assert.equal(ctrl.stats().inFlightBytes, 500);
  const epoch0Signal = fo.getRebaseSignal();
  assert.equal(epoch0Signal?.aborted, false);

  // 2. Direct floating-origin rebase while load is still in flight (even though NEAR stays within unloadRadius=4000).
  const shift = fo.update([3000, 0, 0]);
  assert.equal(shift.shifted, true);
  assert.equal(shift.rebaseEpoch, 1);
  assert.equal(epoch0Signal?.aborted, true);
  assert.equal(fo.getRebaseSignal()?.aborted, false);
  assert.equal(calls[0].signal?.aborted, true, "load AbortSignal must abort synchronously on rebase");
  assert.equal(ctrl.stats().inFlightCount, 0);
  assert.equal(ctrl.stats().inFlightBytes, 0);
  assert.equal(ctrl.stats().cancelCount, 1);
  assert.equal(ctrl.stats().originEpoch, 1);

  // Stale payload resolving after rebase is discarded and released, never made resident.
  calls[0].d.resolve({ key: "NEAR-stale" });
  await u1;
  assert.equal(ctrl.getCellState("NEAR").state, "unloaded");
  assert.deepEqual(released, ["NEAR"]);
  assert.equal(ctrl.stats().residentBytes, 0);

  // 3. Rebase triggered via ctrl.update() cancels the previous epoch's load and starts a fresh load at epoch 2.
  const u2 = ctrl.update([3000, 0, 0], [1, 0, 0]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].key, "FAR");
  assert.equal(calls[1].originEpoch, 1);
  assert.equal(calls[1].signal?.aborted, false);

  const u3 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls[1].signal?.aborted, true);
  assert.equal(calls[2].key, "NEAR");
  assert.equal(calls[2].originEpoch, 2);
  assert.equal(calls[2].signal?.aborted, false);

  calls[1].d.resolve({ key: "FAR-stale" });
  calls[2].d.resolve({ key: "NEAR-fresh" });
  await u2;
  const r3 = await u3;
  assert.equal(r3.originShifted, true);
  assert.equal(r3.originEpoch, 2);
  assert.deepEqual(Array.from(r3.cancelled), ["FAR"]);
  assert.deepEqual(Array.from(r3.loaded), ["NEAR"]);
  assert.equal(ctrl.getCellState("FAR").state, "unloaded");
  assert.equal(ctrl.getCellState("NEAR").state, "resident");
  assert.equal(ctrl.stats().cancelCount, 2);

  // 4. Direct setOrigin() change also advances epoch and cancels in-flight loads (including tier reloads).
  const beforeU4 = calls.length;
  const u4 = ctrl.update([3000, 0, 0], [1, 0, 0]);
  const u4Calls = calls.slice(beforeU4);
  assert.ok(u4Calls.length >= 1);
  for (const c of u4Calls) assert.equal(c.signal?.aborted, false);
  const prevEpoch = fo.getRebaseEpoch();
  fo.setOrigin([6000, 0, 0]);
  assert.equal(fo.getRebaseEpoch(), prevEpoch + 1);
  for (const c of u4Calls) assert.equal(c.signal?.aborted, true);
  for (const c of u4Calls) c.d.resolve({ key: `${c.key}-stale-2` });
  await u4;
  assert.equal(ctrl.getCellState("FAR").state, "unloaded");
  assert.equal(ctrl.stats().inFlightBytes, 0);
  ctrl.dispose();
});

test("mock floatingOrigin without getRebaseSignal cancels stale loads on shift and dispose aborts active loads", async () => {
  const { wsApi } = loadApis();
  let shouldShift = false;
  const mockFo = {
    update: () => {
      const shifted = shouldShift;
      shouldShift = false;
      return { shifted };
    },
  };
  const calls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred> }> = [];
  const ctrl = wsApi.createWorldStreamController({
    manifest: makeManifest([makeCell("A", 0, 250)], { loadRadius: 500, unloadRadius: 1000 }),
    floatingOrigin: mockFo,
    loadCell: (_cell: any, _tier: string, ctx: any) => {
      const d = deferred();
      calls.push({ signal: ctx?.signal, d });
      return d.promise;
    },
  });

  const u1 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls[0].signal?.aborted, false);
  shouldShift = true;
  const u2 = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls[0].signal?.aborted, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].signal?.aborted, false);

  ctrl.dispose();
  assert.equal(calls[1].signal?.aborted, true);
  assert.equal(ctrl.stats().inFlightBytes, 0);
  assert.equal(ctrl.stats().inFlightCount, 0);
  assert.equal(ctrl.stats().residentBytes, 0);

  calls[0].d.resolve({ key: "A-0" });
  calls[1].d.resolve({ key: "A-1" });
  await u1;
  const r2 = await u2;
  assert.deepEqual(Array.from(r2.cancelled), ["A"]);
  assert.equal(ctrl.stats().residentCount, 0);
});
