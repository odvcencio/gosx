import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import type { Vector3 } from "./runtime-test-harness.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scene3dDir = path.join(__dirname, "..", "runtime", "scene3d");

function readScene3dFile(name: string) {
  return fs.readFileSync(path.join(scene3dDir, name), "utf8");
}

function loadWave3WorldContext() {
  const sandbox: Context = {
    console,
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Boolean,
    BigInt,
    Float32Array,
    Float64Array,
    Uint32Array,
    Uint8Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    TextEncoder,
    Promise,
    Error,
    Map,
    Set,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const file of ["floating-origin.ts", "world-stream.ts"]) {
    const src = readScene3dFile(file);
    const js = ts.transpileModule(src, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    vm.runInContext(js, ctx, { filename: file });
  }
  return sandbox;
}

function mulMat4Vec4(m: ArrayLike<number>, v: ArrayLike<number>) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
    m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
  ];
}

function encodeSyntheticBinaryManifest(manifest: WsManifest) {
  const chunks: Uint8Array[] = [];
  const pushU32 = (v: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setUint32(0, v >>> 0, true);
    chunks.push(new Uint8Array(b));
  };
  const pushI32 = (v: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setInt32(0, v | 0, true);
    chunks.push(new Uint8Array(b));
  };
  const pushI64 = (v: number) => {
    const b = new ArrayBuffer(8);
    new DataView(b).setBigInt64(0, BigInt(Math.trunc(v)), true);
    chunks.push(new Uint8Array(b));
  };
  const pushF32 = (v: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, v, true);
    chunks.push(new Uint8Array(b));
  };
  const pushF64 = (v: number) => {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    chunks.push(new Uint8Array(b));
  };
  const enc = new TextEncoder();
  const pushStr = (s: string) => {
    const bytes = enc.encode(s || "");
    pushU32(bytes.length);
    chunks.push(bytes);
  };

  pushU32(0x31535747); // GWS1
  pushU32(1);
  pushU32(manifest.partition3d ? 1 : 0);
  pushU32(manifest.cells.length);
  pushF64(manifest.cellSize);
  pushF64(manifest.loadRadius);
  pushF64(manifest.unloadRadius);
  pushF64(manifest.hlodDistance);
  pushF64(manifest.impostorDistance);
  for (let i = 0; i < 3; i++) pushF64(manifest.worldMin[i]);
  for (let i = 0; i < 3; i++) pushF64(manifest.worldMax[i]);
  pushU32(manifest.totalObjects);
  pushU32(manifest.totalTriangles);
  pushI64(manifest.totalBytes);
  pushStr(manifest.digestHex);

  for (const c of manifest.cells) {
    pushStr(c.key);
    pushI32(c.coord.x);
    pushI32(c.coord.y);
    pushI32(c.coord.z);
    for (let i = 0; i < 3; i++) pushF64(c.origin[i]);
    for (let i = 0; i < 3; i++) pushF64(c.center[i]);
    for (let i = 0; i < 3; i++) pushF64(c.boundsMin[i]);
    for (let i = 0; i < 3; i++) pushF64(c.boundsMax[i]);
    pushF64(c.radius);
    pushStr(c.hlodMeshUri || "");
    pushF64(c.hlodError || 0);
    pushStr(c.impostorAtlasUri || "");
    pushU32(c.totalTriangles);
    pushI64(c.totalBytes);
    pushF64(c.priority);
    pushU32(c.objects.length);
    for (const o of c.objects) {
      pushStr(o.id);
      pushStr(o.assetUri);
      for (let i = 0; i < 3; i++) pushF32(o.cellOffset[i]);
      pushF32(o.radius);
      pushF64(o.importance);
      pushU32(o.triangleCount);
      pushI64(o.byteSize);
      pushI32(o.hlodLevel);
      pushStr(o.impostorAtlasUri || "");
      pushU32((o.tags || []).length);
      for (const tag of o.tags || []) pushStr(tag);
    }
  }

  let payloadLen = 0;
  for (const ch of chunks) payloadLen += ch.length;
  const out = new Uint8Array(payloadLen + 8);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.length;
  }

  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < payloadLen; i++) {
    h ^= BigInt(out[i]);
    h = (h * prime) & mask;
  }
  new DataView(out.buffer).setBigUint64(payloadLen, h, true);
  return out;
}

test("floating-origin.ts and world-stream.ts compile with strict + noImplicitAny", () => {
  const files = [
    path.join(scene3dDir, "bootstrap-bridge.d.ts"),
    path.join(scene3dDir, "floating-origin.ts"),
    path.join(scene3dDir, "world-stream.ts"),
  ];
  const program = ts.createProgram(files, {
    allowJs: false,
    lib: ["lib.dom.d.ts", "lib.es2022.d.ts"],
    module: ts.ModuleKind.None,
    noEmit: true,
    noImplicitAny: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(
    diagnostics.length,
    0,
    diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n")
  );
});

test("floating-origin API provides sub-millimeter precision, hysteresis, and shadow stability at 16km", () => {
  const win = loadWave3WorldContext();
  const api = win.__gosx_scene3d_floating_origin_api;
  assert.ok(api, "expected window.__gosx_scene3d_floating_origin_api");
  assert.match(api.WGSL_FLOATING_ORIGIN_HELPERS, /fn rebaseCellOffset\(/);

  // 1. Sub-millimeter precision at 16 km.
  const fo = api.createFloatingOriginState({ cellSize: 512, shiftThreshold: 512, hysteresis: 64, snapToCell: true });
  const camWorld = [15987.654321, 12.345678, -15432.109876];
  const shift = fo.update(camWorld);
  assert.equal(shift.shifted, true);

  const objWorld = [camWorld[0] + 3.2502, camWorld[1] - 1.1254, camWorld[2] + 4.5008];
  const modelMat = fo.computeLocalModelMatrix(objWorld, [0, 0, 0], [1, 1, 1]);
  const viewMat = fo.computeLocalViewMatrix({ position: camWorld, rotation: [0, 0, 0] });
  assert.ok(modelMat instanceof Float32Array);
  assert.ok(viewMat instanceof Float32Array);

  assert.ok(Math.abs(modelMat[12] + viewMat[12] - 3.2502) < 1e-4);
  assert.ok(Math.abs(modelMat[13] + viewMat[13] - -1.1254) < 1e-4);
  assert.ok(Math.abs(modelMat[14] + viewMat[14] - 4.5008) < 1e-4);

  const camRelMat = fo.computeCameraRelativeModelMatrix(objWorld);
  assert.ok(Math.abs(camRelMat[12] - 3.2502) < 1e-6);

  // 2. Shadow cascade stability across sub-mm move and origin rebase at 16 km.
  const casterWorld = [15991.5, 1.0, -15425.25];
  const matA = fo.computeLocalShadowCascadeMatrix({
    lightDir: [0.35, -0.85, 0.38],
    cameraPosition: camWorld,
    cameraRotation: [-0.2, 0.4, 0],
    fov: 60,
    aspect: 16 / 9,
    cascadeNear: 0.1,
    cascadeFar: 64,
    shadowSize: 1024,
    sceneCenterWorld: [16000, 0, -15400],
    sceneRadius: 500,
  });
  const localA = fo.rebasePoint(casterWorld);
  const clipA = mulMat4Vec4(matA, [localA[0], localA[1], localA[2], 1]);

  const matB = fo.computeLocalShadowCascadeMatrix({
    lightDir: [0.35, -0.85, 0.38],
    cameraPosition: [camWorld[0] + 0.0005, camWorld[1], camWorld[2] - 0.0003],
    cameraRotation: [-0.2, 0.4, 0],
    fov: 60,
    aspect: 16 / 9,
    cascadeNear: 0.1,
    cascadeFar: 64,
    shadowSize: 1024,
    sceneCenterWorld: [16000, 0, -15400],
    sceneRadius: 500,
  });
  const clipB = mulMat4Vec4(matB, [localA[0], localA[1], localA[2], 1]);
  assert.ok(Math.abs(clipA[0] - clipB[0]) < 1e-4 && Math.abs(clipA[1] - clipB[1]) < 1e-4);

  // Force origin shift and confirm shadow projection of static caster stays locked.
  const prevOrigin = fo.getState().origin;
  fo.setOrigin([prevOrigin[0] + 512, prevOrigin[1], prevOrigin[2] - 512]);
  const matC = fo.computeLocalShadowCascadeMatrix({
    lightDir: [0.35, -0.85, 0.38],
    cameraPosition: camWorld,
    cameraRotation: [-0.2, 0.4, 0],
    fov: 60,
    aspect: 16 / 9,
    cascadeNear: 0.1,
    cascadeFar: 64,
    shadowSize: 1024,
    sceneCenterWorld: [16000, 0, -15400],
    sceneRadius: 500,
  });
  const localC = fo.rebasePoint(casterWorld);
  const clipC = mulMat4Vec4(matC, [localC[0], localC[1], localC[2], 1]);
  assert.ok(Math.abs(clipA[0] - clipC[0]) < 1e-4 && Math.abs(clipA[1] - clipC[1]) < 1e-4);

  // 3. Hysteresis prevents thrashing around boundary.
  const hState = api.createFloatingOriginState({ cellSize: 512, shiftThreshold: 512, hysteresis: 64, snapToCell: true });
  hState.update([0, 0, 0]);
  const baseCount = hState.getState().shiftCount;
  assert.equal(hState.update([576, 0, 0]).shifted, false);
  const crossed = hState.update([577, 0, 0]);
  assert.equal(crossed.shifted, true);
  assert.equal(crossed.origin[0], 512);
  for (let i = 0; i < 16; i++) {
    assert.equal(hState.update([i % 2 === 0 ? 575 : 580, 0, 0]).shifted, false);
  }
  assert.equal(hState.getState().shiftCount, baseCount + 1);

  // 4. Cell-relative offset packing & 32B buffer round-trip.
  const buf = api.packCellOffsetBuffer([
    { position: [16123.4567, -12.5, -15890.25], flags: 0x1234, radius: 9.5 },
  ], 512);
  assert.equal(buf.byteLength, 32);
  const unpacked = api.unpackCellOffsetBuffer(buf);
  assert.equal(unpacked.length, 1);
  assert.equal(unpacked[0].flags, 0x1234);
  const worldRecon = api.unpackCellRelative({ cell: unpacked[0].cell, offset: unpacked[0].offset }, 512);
  assert.ok(Math.abs(worldRecon[0] - 16123.4567) < 1e-4);
  assert.ok(Math.abs(worldRecon[2] - -15890.25) < 1e-4);
});

test("world-stream API decodes binary manifests, streams/evicts cells lazily, and selects octahedral impostors", async () => {
  const win = loadWave3WorldContext();
  const foApi = win.__gosx_scene3d_floating_origin_api;
  const wsApi = win.__gosx_scene3d_world_stream_api;
  assert.ok(wsApi, "expected window.__gosx_scene3d_world_stream_api");

  // 1. Octahedral impostor encode/decode & selection.
  for (const mode of ["hemisphere", "full-sphere"]) {
    const dirs = mode === "hemisphere"
      ? [[0, 1, 0], [1, 0.3, 0], [-0.4, 0.8, 0.44], [0.2, 0.5, -0.84]]
      : [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-0.5, -0.7, 0.5], [0.3, -0.8, -0.52]];
    for (const [x, y, z] of dirs) {
      const len = Math.hypot(x, y, z);
      const nx = x / len, ny = y / len, nz = z / len;
      const uv = wsApi.octahedralEncode(nx, ny, nz, mode);
      const dec = wsApi.octahedralDecode(uv[0], uv[1], mode);
      const dot = nx * dec[0] + ny * dec[1] + nz * dec[2];
      assert.ok(dot > 0.9999, `mode=${mode} round-trip dot=${dot}`);
    }
  }

  const grid = wsApi.createOctahedralGrid({ mode: "hemisphere", gridSize: 8, atlasSize: 1024, paddingTexels: 2, boundingRadius: 10 });
  assert.equal(grid.views.length, 64);
  const sel = wsApi.selectImpostorViews(grid, [15000, 0, 15000], [15080, 35, 14940]);
  const wSum = sel.blendWeights.reduce((a: number, b: number) => a + b, 0);
  assert.ok(Math.abs(wSum - 1.0) < 1e-5);
  assert.equal(sel.tileIndices.length, 4);
  assert.equal(sel.tileUvRects.length, 4);

  // 2. Binary manifest decode & checksum rejection.
  const syntheticManifest = {
    schemaVersion: 1,
    cellSize: 512,
    partition3d: false,
    loadRadius: 1000,
    unloadRadius: 1400,
    hlodDistance: 400,
    impostorDistance: 800,
    worldMin: [0, 0, 0],
    worldMax: [4096, 100, 512],
    totalObjects: 3,
    totalTriangles: 1500,
    totalBytes: 30720,
    digestHex: "deadbeef00000001",
    cells: [
      {
        key: "0,0,0",
        coord: { x: 0, y: 0, z: 0 },
        origin: [0, 0, 0],
        center: [256, 10, 256],
        boundsMin: [0, 0, 0],
        boundsMax: [512, 20, 512],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 10240,
        priority: 10,
        objects: [{ id: "o0", assetUri: "a.glb", cellOffset: [10, 0, 10], radius: 5, importance: 2, triangleCount: 500, byteSize: 10240, hlodLevel: 0, tags: ["near"] }],
      },
      {
        key: "1,0,0",
        coord: { x: 1, y: 0, z: 0 },
        origin: [512, 0, 0],
        center: [768, 10, 256],
        boundsMin: [512, 0, 0],
        boundsMax: [1024, 20, 512],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 10240,
        priority: 5,
        objects: [{ id: "o1", assetUri: "b.glb", cellOffset: [20, 0, 20], radius: 5, importance: 1, triangleCount: 500, byteSize: 10240, hlodLevel: 1, tags: [] }],
      },
      {
        key: "6,0,0",
        coord: { x: 6, y: 0, z: 0 },
        origin: [3072, 0, 0],
        center: [3328, 10, 256],
        boundsMin: [3072, 0, 0],
        boundsMax: [3584, 20, 512],
        radius: 362,
        totalTriangles: 500,
        totalBytes: 10240,
        priority: 1,
        objects: [{ id: "o2", assetUri: "c.glb", cellOffset: [30, 0, 30], radius: 5, importance: 1, triangleCount: 500, byteSize: 10240, hlodLevel: 2, tags: ["far"] }],
      },
    ],
  };

  const bin = encodeSyntheticBinaryManifest(syntheticManifest);
  const decoded = wsApi.decodeBinaryManifest(bin);
  assert.equal(decoded.cells.length, 3);
  assert.equal(decoded.digestHex, "deadbeef00000001");

  const corrupt = new Uint8Array(bin);
  corrupt[corrupt.length - 1] ^= 0xff;
  assert.throws(() => wsApi.decodeBinaryManifest(corrupt), /checksum mismatch/i);

  // 3. Lazy streaming load, tier transitions, hysteresis eviction, and maxLoadsPerUpdate cap.
  const fo = foApi.createFloatingOriginState({ cellSize: 512, shiftThreshold: 512, hysteresis: 64 });
  const loadedKeys = [];
  const evictedKeys: string[] = [];
  const ctrl = wsApi.createWorldStreamController({
    manifest: bin,
    floatingOrigin: fo,
    maxResidentCells: 2,
    maxLoadsPerUpdate: 1,
    loadCell: async (cell: WsCell, tier: string) => {
      loadedKeys.push(`${cell.key}:${tier}`);
      return { key: cell.key, tier };
    },
    evictCell: (key: string) => {
      evictedKeys.push(key);
    },
  });

  // Update near cell 0,0,0 -> loads 1 cell per tick due to maxLoadsPerUpdate: 1.
  const r1 = await ctrl.update([100, 10, 100], [1, 0, 0]);
  assert.equal(r1.loaded.length, 1);
  assert.equal(r1.loaded[0], "0,0,0");
  assert.equal(r1.pending, 1); // 1,0,0 is within loadRadius and queued

  const r2 = await ctrl.update([100, 10, 100], [1, 0, 0]);
  assert.equal(r2.loaded.length, 1);
  assert.equal(r2.loaded[0], "1,0,0");
  assert.equal(ctrl.stats().residentCount, 2);
  assert.equal(ctrl.getCellState("0,0,0").tier, "full");
  assert.equal(ctrl.getCellState("1,0,0").tier, "hlod");

  // Move to 3200,10,100 -> origin shifts, far cells (0,0,0 and 1,0,0) exceed unloadRadius -> evicted, 6,0,0 loads!
  const r3 = await ctrl.update([3200, 10, 100], [1, 0, 0]);
  assert.equal(r3.originShifted, true);
  assert.deepEqual(Array.from(r3.evicted).sort(), ["0,0,0", "1,0,0"]);
  assert.deepEqual(Array.from(r3.loaded), ["6,0,0"]);
  assert.equal(ctrl.stats().residentCount, 1);

  ctrl.dispose();
  assert.equal(ctrl.isDisposed(), true);
  assert.equal(ctrl.stats().residentCount, 0);
  assert.ok(evictedKeys.includes("6,0,0"));
});

type WsCellObject = { id: string; assetUri: string; cellOffset: number[]; radius: number; importance: number; triangleCount: number; byteSize: number; hlodLevel: number; tags: string[]; impostorAtlasUri?: string };
type WsCell = {
  key: string; coord: { x: number; y: number; z: number }; origin: number[]; center: number[];
  boundsMin: number[]; boundsMax: number[]; radius: number; totalTriangles: number; totalBytes: number; priority: number;
  objects: WsCellObject[]; hlodMeshUri?: string; hlodError?: number; impostorAtlasUri?: string;
};
type WsManifest = {
  schemaVersion: number; cellSize: number; partition3d?: boolean; loadRadius: number; unloadRadius: number; hlodDistance: number; impostorDistance: number;
  worldMin: number[]; worldMax: number[]; cells: WsCell[]; totalObjects: number; totalTriangles: number; totalBytes: number; digestHex: string;
};
type WsPayload = { key: string; tier: string };
type WsEntry = { payload: WsPayload };
type WsDeferred = { promise: Promise<WsPayload>; resolve: (value: WsPayload) => void; reject: (err: Error) => void };
type WsControllerOptions = {
  manifest: WsManifest;
  maxResidentCells?: number;
  loadCell: (cell: WsCell, tier: string) => Promise<WsPayload>;
  evictCell?: (key: string, entry: WsEntry) => void;
};
type WsController = {
  update(position: number[], direction: number[]): Promise<{ tierChanged: Set<string> }>;
  getCellState(key: string): { state: string; tier: string; entry: WsEntry };
  getResidentCells(): Array<{ key: string }>;
  stats(): { residentCount: number };
  dispose(): void;
};
type WsStreamApi = {
  createWorldStreamController(opts: WsControllerOptions): WsController;
  stepFrame(ctx: { worldStreamOptions: WsControllerOptions }, owner: unknown, position: number[], direction: number[]): { controller: WsController; streamPromise: Promise<unknown> };
};
function loadWsApi(): WsStreamApi {
  return (loadWave3WorldContext() as unknown as { __gosx_scene3d_world_stream_api: WsStreamApi }).__gosx_scene3d_world_stream_api;
}

function wsCell(key: string, x: number): WsCell {
  return {
    key, coord: { x, y: 0, z: 0 }, origin: [x - 5, -5, -5], center: [x, 0, 0],
    boundsMin: [x - 5, -5, -5], boundsMax: [x + 5, 5, 5], radius: 5,
    totalTriangles: 10, totalBytes: 100, priority: 1,
    objects: [{ id: key + "-o", assetUri: "a.glb", cellOffset: [0, 0, 0], radius: 1, importance: 1, triangleCount: 10, byteSize: 100, hlodLevel: 0, tags: [] }],
  };
}
function wsManifest(cells: WsCell[]): WsManifest {
  return { schemaVersion: 1, cellSize: 512, loadRadius: 2000, unloadRadius: 3000, hlodDistance: 400, impostorDistance: 900, worldMin: [0, 0, 0], worldMax: [1000, 100, 100], cells, totalObjects: cells.length, totalTriangles: 10, totalBytes: 100, digestHex: "x" };
}
function wsDeferred(): WsDeferred {
  let resolve: (value: WsPayload) => void = () => {};
  let reject: (err: Error) => void = () => {};
  const promise = new Promise<WsPayload>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("world-stream: a stationary camera does not reload a cell that cannot win a resident slot", async () => {
  const wsApi = loadWsApi();
  const loads: string[] = [], evictions: string[] = [];
  const ctrl = wsApi.createWorldStreamController({
    manifest: wsManifest([wsCell("A", 0), wsCell("B", 100)]),
    maxResidentCells: 1,
    loadCell: async (cell, tier) => { loads.push(cell.key); return { key: cell.key, tier }; },
    evictCell: (key) => { evictions.push(key); },
  });
  for (let i = 0; i < 3; i++) await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.deepEqual(loads, ["A"], "B is never loaded while A outranks it for the only slot");
  assert.equal(ctrl.getCellState("A").state, "resident");
  await ctrl.update([100, 0, 0], [-1, 0, 0]);
  assert.deepEqual(loads, ["A", "B"], "moving closer to B lets B replace A");
  assert.equal(ctrl.getCellState("B").state, "resident");
  assert.equal(ctrl.getCellState("A").state, "unloaded");
  assert.deepEqual(evictions, ["A"]);
  ctrl.dispose();
});

test("world-stream: a rejected stale load does not erase its replacement", async () => {
  const wsApi = loadWsApi();
  const calls: Array<WsDeferred & { key: string; tier: string }> = [];
  const ctrl = wsApi.createWorldStreamController({
    manifest: wsManifest([wsCell("A", 0)]),
    loadCell: (cell, tier) => { const d = wsDeferred(); calls.push({ ...d, key: cell.key, tier }); return d.promise; },
  });
  const first = ctrl.update([0, 0, 0], [1, 0, 0]);
  await ctrl.update([10000, 0, 0], [1, 0, 0]); // outside unloadRadius: cancels the first load
  const replacement = ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls.length, 2);
  calls[0].reject(new Error("first load failed"));
  await assert.rejects(first, /first load failed/);
  assert.equal(ctrl.getCellState("A").state, "loading", "the replacement load is still pending");
  await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(calls.length, 2, "no third load is started");
  calls[1].resolve({ key: "A", tier: "full" });
  await replacement;
  assert.equal(ctrl.getCellState("A").state, "resident");
  ctrl.dispose();
});

test("world-stream: a partially failed batch still enforces the resident cap before rejecting", async () => {
  const wsApi = loadWsApi();
  const deferreds = new Map<string, WsDeferred>(), evictions: Array<[string, string]> = [];
  let failing = new Set<string>();
  const ctrl = wsApi.createWorldStreamController({
    manifest: wsManifest([wsCell("A", 0), wsCell("B", 100), wsCell("C", 200), wsCell("D", 300)]),
    maxResidentCells: 2,
    loadCell: (cell, tier) => {
      if (failing.has(cell.key)) { const d = wsDeferred(); deferreds.set(cell.key, d); return d.promise; }
      return Promise.resolve({ key: cell.key, tier });
    },
    evictCell: (key, entry) => { evictions.push([key, entry.payload && entry.payload.key]); },
  });
  await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.deepEqual(ctrl.getResidentCells().map((e) => e.key).sort(), ["A", "B"]);
  failing = new Set(["C", "D"]);
  const batch = ctrl.update([300, 0, 0], [-1, 0, 0]);
  deferreds.get("C")!.reject(new Error("C failed"));
  await new Promise((r) => setTimeout(r, 0));
  deferreds.get("D")!.resolve({ key: "D", tier: "full" });
  await assert.rejects(batch, /C failed/);
  assert.ok(ctrl.stats().residentCount <= 2, "resident count stays within the cap");
  assert.equal(ctrl.getCellState("D").state, "resident");
  assert.equal(evictions.filter(([k]) => k === "A").length, 1, "the surplus payload is evicted exactly once");
  ctrl.dispose();
});

test("world-stream: crossing a tier threshold reloads the payload instead of relabelling it", async () => {
  const wsApi = loadWsApi();
  const released: WsPayload[] = [];
  const ctrl = wsApi.createWorldStreamController({
    manifest: wsManifest([wsCell("A", 0)]),
    loadCell: async (cell, tier) => ({ key: cell.key, tier }),
    evictCell: (key, entry) => { released.push(entry.payload); },
  });
  await ctrl.update([0, 0, 0], [1, 0, 0]);
  assert.equal(ctrl.getCellState("A").entry.payload.tier, "full");
  const report = await ctrl.update([600, 0, 0], [-1, 0, 0]);
  const away = ctrl.getCellState("A");
  assert.equal(away.tier, "hlod");
  assert.equal(away.entry.payload.tier, "hlod", "the installed payload matches the reported tier");
  assert.deepEqual(Array.from(report.tierChanged), ["A"]);
  assert.deepEqual(released.map((p) => p.tier), ["full"], "the replaced payload is released once");
  await ctrl.update([0, 0, 0], [1, 0, 0]);
  const back = ctrl.getCellState("A");
  assert.equal(back.tier, "full");
  assert.equal(back.entry.payload.tier, "full");
  assert.deepEqual(released.map((p) => p.tier), ["full", "hlod"]);
  ctrl.dispose();
});

test("world-stream: stepFrame retains the ownerless default controller for identical options", async () => {
  const wsApi = loadWsApi();
  let loads = 0; const evictions: string[] = [];
  const opts: WsControllerOptions = {
    manifest: wsManifest([wsCell("A", 0)]),
    loadCell: async (cell, tier) => { loads++; return { key: cell.key, tier }; },
    evictCell: (key) => { evictions.push(key); },
  };
  const ctx = { worldStreamOptions: opts };
  const first = wsApi.stepFrame(ctx, null, [0, 0, 0], [1, 0, 0]);
  await first.streamPromise;
  const second = wsApi.stepFrame(ctx, null, [0, 0, 0], [1, 0, 0]);
  await second.streamPromise;
  assert.equal(second.controller, first.controller, "the same options object reuses the controller");
  assert.equal(loads, 1);
  assert.deepEqual(evictions, []);
  second.controller.dispose();
});

test("cell packing enforces signed 32-bit bounds before serialization", () => {
  type Packed = {cell: number[], offset: number[]};
  type Codec = {
    packCellOffsetBuffer(entries: ({position: number[]} | {cellRelative: Packed})[], step: number): ArrayBuffer;
    unpackCellOffsetBuffer(buffer: ArrayBuffer): Packed[];
    packCellRelative(position: number[], step: number): Packed;
    unpackCellRelative(entry: Packed, step: number): number[];
  };
  const api = (loadWave3WorldContext() as unknown as { __gosx_scene3d_floating_origin_api: Codec }).__gosx_scene3d_floating_origin_api;
  const step = 512;
  const max = 2 ** 31 * step;
  for (const x of [-max, -max + .25, -.01, .01, max - .25]) {
    const packed = api.packCellOffsetBuffer([{position: [x, -1, 0]}], step);
    const entry = api.unpackCellOffsetBuffer(packed)[0];
    assert.equal(entry.cell[0], Math.floor(x / step));
    const [actual] = api.unpackCellRelative(entry, step);
    assert.ok(Math.abs(x - actual) <= step * 2 ** -24);
  }
  for (const x of [-max - .25, max, Infinity, NaN]) {
    assert.throws(() => api.packCellRelative([x, 0, 0], step), /floating-origin/);
  }
  for (const cell of [2 ** 31, -(2 ** 31) - 1, 1.5]) {
    assert.throws(() => api.packCellOffsetBuffer([{cellRelative: {cell: [cell, 0, 0], offset: [0, 0, 0]}}], step), /int32/);
  }
});

interface HostedRecord {
  id?: string; parentNode?: string; x?: number; parentMatrix?: number[]; transforms?: number[]; _lodAt?: number[];
  lodGroup?: string; lodCenter?: number[];
  positions?: number[]; sizes?: number[]; extra?: number;
  // What the host and the renderers keep on the record that is drawn.
  _cachedTransforms?: Float32Array; _cachedPos?: unknown; _cachedSizes?: unknown; _gosxWGPUPointsParticleVertexBuffer?: unknown;
}
// What the host leaves on the scene's state.
interface HostedState { _modelStatusMount?: object; _worldHosted?: boolean }
// The origin and the source camera are null when the host has moved nothing.
interface PlacedFrame<Lists, Environment> {
  origin: Vector3 | null; sourceCamera: Vector3 | null;
  camera: Vector3; environment: Environment; lists: Lists; hierarchy: Map<string, ArrayLike<number>> | null;
}
interface WorldHost {
  frame<Lists extends Record<string, HostedRecord[]>, Environment extends object>(
    state: HostedState, environment: Environment, camera: Vector3, lists: Lists, hierarchy: Map<string, number[]> | null,
  ): PlacedFrame<Lists, Environment>;
  ribbons(state: HostedState, records: { id: string; rev: number }[], origin: Vector3): { rev: number; offset: Float64Array }[];
}

function loadWorldHost(): WorldHost {
  const sandbox = loadWave3WorldContext();
  const source = ts.transpileModule(readScene3dFile("world-host.ts"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  vm.runInContext(source, sandbox, { filename: "world-host.ts" });
  sandbox.__gosx_scene3d_api = { sceneRenderCamera: (camera: object) => ({ ...camera }) };
  return sandbox.__gosx_scene3d_world_stream_api.host;
}

const originFar = 2 ** 23;
const rebasing = { floatingOrigin: { enabled: true } };
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

test("the world host draws every kind of record relative to the floating origin", () => {
  const api = loadWorldHost();
  const far = originFar;
  const cases: Array<{ name: string; record: HostedRecord; at: (r: HostedRecord) => number; local?: number }> = [
    { name: "position", record: { x: far + 0.25 }, at: (r) => r.x! },
    { name: "parent matrix", record: { parentMatrix: [...identity, far + 0.25, 0, 0, 1] }, at: (r) => r.parentMatrix![12] },
    { name: "instances", record: { transforms: [...identity, far + 0.25, 0, 0, 1] }, at: (r) => r._cachedTransforms![12] },
    { name: "LOD centre", record: { x: far + 0.25, _lodAt: [far + 0.25, 0, 0] }, at: (r) => r._lodAt![0] },
    { name: "band centre", record: { x: far, lodCenter: [far + 0.25, 0, 0] }, at: (r) => r.lodCenter![0] },
    { name: "band centre inside a group", record: { x: 0.25, parentNode: "g", lodCenter: [far + 0.25, 0, 0] }, at: (r) => r.lodCenter![0] },
    { name: "band centre of instances inside a group", record: { x: far + 0.25, parentNode: "g", lodGroup: "g", transforms: [...identity, 0.25, 0, 0, 1] }, at: (r) => r.lodCenter![0] },
    { name: "instances inside a group", record: { x: far, parentNode: "g", lodGroup: "g", transforms: [...identity, 0.25, 0, 0, 1] }, at: (r) => r.transforms![12], local: 0.25 },
    { name: "inside a group", record: { x: 0.25, parentNode: "g" }, at: (r) => r.x!, local: 0.25 },
    { name: "banded inside a group", record: { x: 0.25, parentNode: "g", lodCenter: [far, 0, 0] }, at: (r) => r.x!, local: 0.25 },
    { name: "under an object", record: { x: 0.25, parentNode: "position" }, at: (r) => r.x!, local: 0.25 },
    { name: "under no known parent", record: { x: far + 0.25, parentNode: "gone" }, at: (r) => r.x! },
  ];
  cases[0].record.id = "position";
  const hierarchy = new Map([["g", [...identity, far, 0, 0, 1]]]);
  const placed = api.frame({}, rebasing, { x: far, y: 0, z: 0 }, { objects: cases.map((c) => c.record) }, hierarchy);
  assert.ok(Math.abs(placed.origin!.x - far) <= 512, "the origin follows the camera");
  const local = far - placed.origin!.x;
  assert.equal(placed.camera.x, local);
  assert.equal(placed.sourceCamera!.x, far, "the page's camera stays in world coordinates");
  assert.equal(placed.hierarchy!.get("g")![12], local, "the group moves, so its members need not");
  assert.equal(hierarchy.get("g")![12], far, "the hierarchy's own matrix is untouched");
  cases.forEach((c, i) => {
    assert.equal(c.at(placed.lists.objects[i]), c.local ?? local + 0.25, c.name);
  });
  assert.equal(cases[0].record.x, far + 0.25, "the scene's own record keeps world coordinates");
});

test("the cell of a packed stream moves with the floating origin", () => {
  const api = loadWorldHost(), far = originFar, place = [...identity, far + 1, 0, 0, 1];
  const packed = { words: new Uint32Array(5), count: 1, revision: 3, origin: Float32Array.of(far + 1, 1, 2), step: Float32Array.of(1, 1, 1), bounds: { minX: far + 1, minY: 1, minZ: 2, maxX: far + 2, maxY: 1, maxZ: 2 } };
  const record = { transforms: place, _quantizedTRS: packed }, state = {};
  const frame = (x: number) => {
    const placed = api.frame(state, rebasing, { x, y: 0, z: 0 }, { objects: [record] }, null), local = far - placed.origin!.x, cell = placed.lists.objects[0]._quantizedTRS as typeof packed & { expanded: { revision: number; matrices: Float32Array } };
    assert.deepEqual([cell.origin[0], cell.origin[1], cell.bounds.minX, cell.bounds.maxX, cell.bounds.maxZ], [local + 1, 1, local + 1, local + 2, 2]);
    assert.equal(cell.words, packed.words);
    // What reads the matrices finds the moved ones, and unpacks nothing.
    assert.equal(cell.expanded.revision, 3);
    assert.equal(cell.expanded.matrices[12], local + 1);
    return placed.origin!.x;
  };
  assert.notEqual(frame(far), frame(far - 4096), "the origin has moved between the two frames");
  assert.equal(packed.origin[0], far + 1, "the stream's own cell stays in world coordinates");
});

interface Box { min: Vector3; max: Vector3 }
// The features of an environment that have a place, and a field that has none.
interface PlacedFeatures {
  floatingOrigin: { enabled: boolean }; fogDensity: number;
  terrain: { minX: number; minZ: number; baseY: number; minHeight: number; maxHeight: number; layers: { color: string; minHeight: number; maxHeight: number }[] };
  crowds: { id: string; x: number; seats: number }[];
  // A light's place is an object or an array. The host gives a light without one the renderers' default.
  areaLights: [{ id: string; position: Vector3; direction: Vector3; intensity: number }, { position: number[] }, { id: string; position?: number[] }];
  probes: { id: string; position: Vector3; influence: Box; projection: Box }[];
  haze: { center: number[] };
}

test("the world host moves every environment feature that has a place", () => {
  const api = loadWorldHost();
  const state = {}, far = originFar;
  const at = (x: number, y = 0, z = 0) => ({ x, y, z });
  const environment: PlacedFeatures = {
    ...rebasing, fogDensity: 0.1,
    terrain: { minX: far - 8, minZ: -8, baseY: -2, minHeight: -2, maxHeight: 6, layers: [{ color: "#fff", minHeight: 3, maxHeight: 1e6 }] },
    crowds: [{ id: "stand", x: far, seats: 3 }],
    areaLights: [{ id: "key", position: at(far + 1, 2, 3), direction: at(0, -1), intensity: 4 }, { position: [far + 1, 2, 3] }, { id: "default" }],
    probes: [{ id: "room", position: at(far), influence: { min: at(far - 4, -4, -4), max: at(far + 4, 4, 4) }, projection: { min: at(far - 5), max: at(far + 5, 1, 1) } }],
    haze: { center: [far, 0, 0] },
  };
  const before = JSON.stringify(environment);
  const place = (x: number, y = 0) => { const placed = api.frame(state, environment, { x, y, z: 0 }, {}, null); return { ...placed.environment, origin: placed.origin! }; };
  const home = api.frame(state, environment, at(0), {}, null).environment;
  assert.deepEqual([home.crowds[0].x, home.terrain.minX], [far, far - 8]);
  const env = place(far), local = far - env.origin.x;
  assert.equal(env.crowds[0], home.crowds[0], "a crowd keeps its live colours and its buffers when the origin leaves zero");
  assert.deepEqual([env.terrain.minX, env.terrain.minZ, env.terrain.baseY], [local - 8, -8 - env.origin.z, -2]);
  assert.equal(env.crowds[0].x, local);
  assert.deepEqual({ ...env.areaLights[0].position }, at(local + 1, 2, 3 - env.origin.z));
  assert.equal(env.areaLights[0].intensity, 4);
  assert.deepEqual([...env.areaLights[1].position], [local + 1, 2, 3 - env.origin.z]);
  assert.deepEqual([...env.areaLights[2].position!], [-env.origin.x, 2, 0 - env.origin.z]);
  const [probe] = env.probes;
  assert.deepEqual([probe.position.x, probe.influence.min.x, probe.influence.max.x, probe.projection.min.x, probe.projection.max.x], [local, local - 4, local + 4, local - 5, local + 5]);
  assert.equal(env.haze.center[0], local);
  assert.equal(env.fogDensity, 0.1);

  // The renderers rebuild a terrain or a crowd that is a new object.
  const next = place(far + 4096, 4096);
  assert.notEqual(next.origin.x, env.origin.x, "the origin moved on");
  assert.equal(next.terrain, env.terrain);
  assert.equal(next.crowds[0], env.crowds[0]);
  assert.deepEqual([next.terrain.minX, next.crowds[0].x], [far - 8 - next.origin.x, far - next.origin.x]);
  const { y } = next.origin;
  assert.ok(y > 0);
  assert.deepEqual([next.terrain.baseY, next.terrain.minHeight, next.terrain.maxHeight, next.terrain.layers[0].minHeight], [-2 - y, -2 - y, 6 - y, 3 - y]);
  assert.equal(JSON.stringify(environment), before, "the scene's own environment keeps world coordinates");
});

test("a rebased record keeps its view, and the view keeps what still holds", () => {
  const api = loadWorldHost();
  const state = {};
  const record: HostedRecord = { positions: [0, 0, 0], sizes: [1], x: originFar };
  const at = (x: number) => api.frame(state, rebasing, { x, y: 0, z: 0 }, { points: [record] }, null).lists.points[0];
  const view = at(originFar);
  // What a renderer keeps on the record it draws.
  view._gosxWGPUPointsParticleVertexBuffer = "buffer";
  view._cachedPos = "positions";
  view._cachedSizes = "sizes";

  assert.equal(at(originFar + 4096), view, "an origin shift keeps the view, and so its GPU buffers");
  assert.equal(view._gosxWGPUPointsParticleVertexBuffer, "buffer");
  assert.equal(view._cachedPos, "positions");

  record.positions = [1, 1, 1];
  at(originFar + 4096);
  assert.equal(view._cachedPos, undefined, "new positions drop what was built from the old ones");
  assert.equal(view._cachedSizes, "sizes");

  record.extra = 1;
  at(originFar + 4096);
  delete record.extra;
  at(originFar + 4096);
  assert.equal("extra" in view, false, "what the record dropped is dropped");
});

test("ribbons are moved by the renderer, by the offset the host gives them", () => {
  const api = loadWorldHost();
  const state = {}, ribbon = { id: "trail", rev: 1 };
  const { origin } = api.frame(state, rebasing, { x: originFar, y: 0, z: 0 }, {}, null);
  const [view] = api.ribbons(state, [ribbon], origin!);
  assert.deepEqual([...view.offset], [-origin!.x, -origin!.y, -origin!.z]);
  assert.equal(view.rev, 1);
  assert.equal("offset" in ribbon, false);
});

test("the world host runs until a turned-off setting has left nothing behind", () => {
  const api = loadWorldHost();
  const removed: string[] = [];
  const state: HostedState = { _modelStatusMount: { setAttribute() {}, removeAttribute: (name: string) => removed.push(name) } };
  api.frame(state, rebasing, { x: originFar, y: 0, z: 0 }, {}, null);
  assert.equal(state._worldHosted, true);
  const placed = api.frame(state, { floatingOrigin: null }, { x: originFar, y: 0, z: 0 }, {}, null);
  assert.equal(placed.origin, null);
  assert.equal(state._worldHosted, false);
  assert.deepEqual(removed, ["data-gosx-scene3d-floating-origin"]);
});

test("the world host rebases lodCenter arrays and objects without mutating records", () => {
  const api = loadWorldHost();
  const far = originFar;
  const arrCenter = [far + 10, -2048, -far + 5];
  const objCenter = { x: far + 20, y: -4096, z: -far + 8 };
  const recArr = { id: "a", x: far + 10, y: -2048, z: -far + 5, lodCenter: arrCenter };
  const recObj = { id: "b", x: far + 20, y: -4096, z: -far + 8, lodCenter: objCenter };
  const placed = api.frame({}, rebasing, { x: far, y: -2048, z: -far }, { objects: [recArr, recObj as any] }, null);
  if (!placed.origin) throw new Error("expected floating origin");
  const dx = -placed.origin.x, dy = -placed.origin.y, dz = -placed.origin.z;

  assert.deepEqual([...(placed.lists.objects[0].lodCenter as number[])], [arrCenter[0] + dx, arrCenter[1] + dy, arrCenter[2] + dz]);
  assert.deepEqual({ ...placed.lists.objects[1].lodCenter }, { x: objCenter.x + dx, y: objCenter.y + dy, z: objCenter.z + dz });
  assert.deepEqual(arrCenter, [far + 10, -2048, -far + 5], "source lodCenter array stays untouched");
  assert.deepEqual(objCenter, { x: far + 20, y: -4096, z: -far + 8 }, "source lodCenter object stays untouched");
});

test("the world host shifts terrain, ocean, volumetric fog, and water-wake environment fields on all 3 axes", () => {
  const api = loadWorldHost();
  const farX = 4096, farY = -6144, farZ = 2048;
  const env: any = {
    floatingOrigin: { enabled: true },
    selenaEffect: { center: { x: farX + 2, y: farY + 3, z: farZ + 4 } },
    terrain: { sizeX: 512, sizeZ: 256, layers: [{ minHeight: -50, maxHeight: 120 }] },
    ocean: {
      level: 0,
      bathymetry: { encoding: "linear", minX: farX - 256, maxX: farX + 256, minZ: farZ - 128, maxZ: farZ + 128, minHeight: -50, maxHeight: 20 },
    },
    volumetricFog: {
      baseHeight: -50,
      lights: [
        { position: [farX + 10, farY + 5, farZ - 4], intensity: 2 },
        { position: { x: 1, y: 2, z: 3 }, intensity: 1 },
      ],
    },
    volumetrics: {
      baseHeight: -80,
      lights: [{ position: [farX, farY, farZ], intensity: 3 }],
    },
    waterWakes: {
      enabled: true,
      emitters: [
        { x: farX + 12, z: farZ - 8, directionX: 1, speed: 5 },
        { nodeId: "ship-1", x: 99, z: 88, speed: 4 },
      ],
    },
  };
  const placed = api.frame({}, env, { x: farX, y: farY, z: farZ }, {}, null);
  if (!placed.origin) throw new Error("expected floating origin");
  const dx = -placed.origin.x, dy = -placed.origin.y, dz = -placed.origin.z;
  assert.ok(dx !== 0 && dy !== 0 && dz !== 0, "expected 3-axis rebase");

  // Generic feature.center still works.
  assert.deepEqual({ ...placed.environment.selenaEffect.center }, { x: farX + 2 + dx, y: farY + 3 + dy, z: farZ + 4 + dz });

  // Terrain defaults minX/minZ to -size/2 and baseY to 0, and shifts layers once without adding heightOffset.
  assert.deepEqual(
    {
      minX: placed.environment.terrain.minX,
      minZ: placed.environment.terrain.minZ,
      baseY: placed.environment.terrain.baseY,
      layerMin: placed.environment.terrain.layers[0].minHeight,
      layerMax: placed.environment.terrain.layers[0].maxHeight,
    },
    { minX: -256 + dx, minZ: -128 + dz, baseY: dy, layerMin: -50 + dy, layerMax: 120 + dy },
  );
  assert.equal("heightOffset" in placed.environment.terrain, false, "shiftTerrain must not double-shift layers via heightOffset");
  assert.equal(env.terrain.layers[0].minHeight, -50, "caller terrain layers are untouched");
  assert.equal("minX" in env.terrain, false, "caller terrain object is untouched");

  // Ocean linear bathymetry.
  assert.equal(placed.environment.ocean.level, dy);
  assert.equal(placed.environment.ocean.world, env.ocean, "the moved ocean names the caller's, for what answers in world coordinates");
  assert.equal(placed.environment.ocean.bathymetry.minX, farX - 256 + dx);
  assert.equal(placed.environment.ocean.bathymetry.maxX, farX + 256 + dx);
  assert.equal(placed.environment.ocean.bathymetry.minZ, farZ - 128 + dz);
  assert.equal(placed.environment.ocean.bathymetry.maxZ, farZ + 128 + dz);
  assert.equal(placed.environment.ocean.bathymetry.minHeight, -50 + dy);
  assert.equal(placed.environment.ocean.bathymetry.maxHeight, 20 + dy);
  assert.equal(env.ocean.bathymetry.minHeight, -50, "caller ocean bathymetry is untouched");

  // Volumetric fog & volumetrics.
  for (const key of ["volumetricFog", "volumetrics"] as const) {
    assert.equal(placed.environment[key].baseHeight, env[key].baseHeight + dy, key + ".baseHeight");
    const p0 = env[key].lights[0].position;
    assert.deepEqual([...placed.environment[key].lights[0].position], [p0[0] + dx, p0[1] + dy, p0[2] + dz], key + ".lights[0]");
    assert.deepEqual(env[key].lights[0].position, p0, "caller light position is untouched");
  }
  assert.deepEqual({ ...placed.environment.volumetricFog.lights[1].position }, { x: 1, y: 2, z: 3 }, "non-array light position left alone");

  // Water wakes: shift authored emitters only, not node-bound ones.
  assert.equal(placed.environment.waterWakes.emitters[0].x, farX + 12 + dx);
  assert.equal(placed.environment.waterWakes.emitters[0].z, farZ - 8 + dz);
  assert.equal(placed.environment.waterWakes.emitters[1].x, 99);
  assert.equal(placed.environment.waterWakes.emitters[1].z, 88);
  assert.equal(env.waterWakes.emitters[0].x, farX + 12, "caller emitter is untouched");

  // Ocean signed-sqrt bathymetry shifts heightOffset while preserving minHeight/maxHeight magnitude.
  const sqrtEnv: any = {
    floatingOrigin: { enabled: true },
    ocean: {
      level: 0,
      bathymetry: { encoding: "signed-sqrt", minX: -100, maxX: 100, minZ: -100, maxZ: 100, minHeight: -120, maxHeight: 40 },
    },
  };
  const sqrtPlaced = api.frame({}, sqrtEnv, { x: farX, y: farY, z: farZ }, {}, null);
  if (!sqrtPlaced.origin) throw new Error("expected floating origin");
  assert.equal(sqrtPlaced.environment.ocean.bathymetry.heightOffset, -sqrtPlaced.origin.y);
  assert.equal(sqrtPlaced.environment.ocean.bathymetry.minHeight, -120);
  assert.equal(sqrtPlaced.environment.ocean.bathymetry.maxHeight, 40);
  assert.equal("heightOffset" in sqrtEnv.ocean.bathymetry, false);
});
