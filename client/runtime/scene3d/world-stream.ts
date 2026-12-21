// Lazy world-streaming cell loader/evictor, binary manifest decoder,
// and octahedral impostor selector for 16 km+ floating-origin worlds.
// Exposed via window.__gosx_scene3d_world_stream_api.

type WorldStreamLODTier = "full" | "hlod" | "impostor" | "culled";
type OctahedralMode = "hemisphere" | "full-sphere";

interface WorldStreamCellObject {
  id: string;
  assetUri: string;
  cellOffset: [number, number, number];
  radius: number;
  importance: number;
  triangleCount: number;
  byteSize: number;
  hlodLevel: number;
  impostorAtlasUri: string;
  tags: string[];
}

interface WorldStreamCell {
  key: string;
  coord: { x: number; y: number; z: number };
  origin: [number, number, number];
  center: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  radius: number;
  objects: WorldStreamCellObject[];
  hlodMeshUri?: string;
  hlodError?: number;
  impostorAtlasUri?: string;
  totalTriangles: number;
  totalBytes: number;
  priority: number;
  /** Compact spatial-directory summaries used while detailed objects remain undecoded. */
  directoryObjectCount?: number;
  directoryMaxImportance?: number;
}

interface WorldStreamManifest {
  schemaVersion: number;
  cellSize: number;
  partition3d?: boolean;
  loadRadius: number;
  unloadRadius: number;
  hlodDistance: number;
  impostorDistance: number;
  worldMin: [number, number, number];
  worldMax: [number, number, number];
  cells: WorldStreamCell[];
  totalObjects: number;
  totalTriangles: number;
  totalBytes: number;
  digestHex: string;
}

interface ResidentWorldCell {
  key: string;
  cell: WorldStreamCell;
  tier: WorldStreamLODTier;
  requestedTier?: WorldStreamLODTier;
  distance: number;
  priorityScore: number;
  payload: any;
  byteSize: number;
  lastUsedTick: number;
  loadedSeq?: number;
}

interface WorldStreamLoadContext {
  signal?: AbortSignal;
  originEpoch: number;
}

interface WorldStreamPlanEntry {
  key: string;
  tier: WorldStreamLODTier;
  distance: number;
  score: number;
  prefetch?: boolean;
}

interface WorldStreamUpdateReport {
  tick: number;
  originShifted: boolean;
  originEpoch: number;
  loaded: string[];
  evicted: string[];
  cancelled: string[];
  tierChanged: string[];
  pending: number;
  residentCount: number;
  residentBytes: number;
  inFlightCount: number;
  inFlightBytes: number;
  maxResidentBytes: number | null;
  maxInFlightBytes: number | null;
}

interface WorldStreamStats {
  tick: number;
  totalCells: number;
  residentCount: number;
  loadingCount: number;
  inFlightCount: number;
  residentBytes: number;
  inFlightBytes: number;
  maxResidentBytes: number | null;
  maxInFlightBytes: number | null;
  peakResidentBytes: number;
  peakInFlightBytes: number;
  loadCount: number;
  evictCount: number;
  byteEvictCount: number;
  cancelCount: number;
  originEpoch: number;
  tierCounts: { full: number; hlod: number; impostor: number };
}

interface WorldStreamControllerOptions {
  manifest: WorldStreamManifest | ArrayBuffer | Uint8Array;
  loadCell?: (cell: WorldStreamCell, tier: WorldStreamLODTier, context?: WorldStreamLoadContext) => Promise<any> | any;
  evictCell?: (cellKey: string, entry: ResidentWorldCell) => void;
  maxResidentCells?: number;
  maxResidentBytes?: number;
  maxInFlightBytes?: number;
  maxLoadsPerUpdate?: number;
  loadRadius?: number;
  unloadRadius?: number;
  hlodDistance?: number;
  impostorDistance?: number;
  tierHysteresis?: number;
  prefetchSeconds?: number;
  sharedBudget?: WorldSharedResidencyBudget;
  floatingOrigin?: any;
}

interface WorldSharedResidencyBudget {
  reserve(owner: string, key: string, bytes: number, screenError: number, onEvict?: () => void): boolean;
  release(owner: string, key: string): boolean;
  releaseOwner(owner: string): number;
}

interface WorldStreamSyncStepReport {
  evicted: string[];
  tierChanged: string[];
  plan: WorldStreamPlanEntry[];
  fullCells: string[];
  hlodCells: string[];
  impostorCells: string[];
  culledCells: string[];
}

interface WorldStreamController {
  plan: (cameraWorld: readonly [number, number, number], cameraForward?: readonly [number, number, number]) => WorldStreamPlanEntry[];
  evictOutOfRange: (cameraWorld: readonly [number, number, number], cameraForward?: readonly [number, number, number]) => WorldStreamSyncStepReport;
  update: (cameraWorld: readonly [number, number, number], cameraForward?: readonly [number, number, number], cameraVelocity?: readonly [number, number, number]) => Promise<WorldStreamUpdateReport>;
  getResidentCells: () => ResidentWorldCell[];
  getCellState: (key: string) => { state: "unloaded" | "loading" | "resident"; tier: WorldStreamLODTier | null; entry: ResidentWorldCell | null };
  stats: () => WorldStreamStats;
  dispose: () => void;
  isDisposed: () => boolean;
}

interface OctahedralGridOptions {
  mode?: OctahedralMode;
  gridSize?: number;
  atlasSize?: number;
  paddingTexels?: number;
  boundingRadius?: number;
  alphaCutoff?: number;
}

interface OctahedralGridView {
  index: number;
  gx: number;
  gy: number;
  uv: [number, number];
  direction: [number, number, number];
  uvRect: [number, number, number, number];
}

interface OctahedralGridData {
  mode: OctahedralMode;
  gridSize: number;
  atlasSize: number;
  tileSize: number;
  paddingTexels: number;
  boundingRadius: number;
  alphaCutoff: number;
  views: OctahedralGridView[];
}

interface ImpostorSelectionResult {
  octUv: [number, number];
  quantizedUv: [number, number];
  gridCoord: [number, number];
  primaryCell: [number, number];
  tileIndices: [number, number, number, number];
  blendWeights: [number, number, number, number];
  tileUvRects: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ];
  billboardRight: [number, number, number];
  billboardUp: [number, number, number];
  billboardForward: [number, number, number];
}

(function () {
  const MANIFEST_MAGIC = 0x31535747; // "GWS1"
  const SCHEMA_VERSION = 1;
  const FNV64_OFFSET = 0xcbf29ce484222325n;
  const FNV64_PRIME = 0x100000001b3n;
  const U64_MASK = 0xffffffffffffffffn;
  let streamBudgetSequence = 0;

  const WGSL_IMPOSTOR_HELPERS = [
    "fn octSignNotZero(v: vec2f) -> vec2f {",
    "    return vec2f(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));",
    "}",
    "fn octahedralEncodeHemi(dir: vec3f) -> vec2f {",
    "    let d = normalize(vec3f(dir.x, max(dir.y, 0.0), dir.z));",
    "    let l1 = abs(d.x) + abs(d.y) + abs(d.z);",
    "    let p = vec2f(d.x, d.z) / max(l1, 1e-6);",
    "    return clamp(vec2f(p.x + p.y, p.x - p.y) * 0.5 + 0.5, vec2f(0.0), vec2f(1.0));",
    "}",
    "fn octahedralEncodeFull(dir: vec3f) -> vec2f {",
    "    let d = normalize(dir);",
    "    let l1 = abs(d.x) + abs(d.y) + abs(d.z);",
    "    var p = vec2f(d.x, d.z) / max(l1, 1e-6);",
    "    if (d.y < 0.0) {",
    "        p = (vec2f(1.0) - abs(p.yx)) * octSignNotZero(p);",
    "    }",
    "    return clamp(p * 0.5 + 0.5, vec2f(0.0), vec2f(1.0));",
    "}",
  ].join("\n");

  function finiteNum(v: unknown, fallback: number): number {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function normalizeByteBudget(v: unknown): number | null {
    if (v === undefined || v === null) return null;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.floor(n));
  }

  function cellByteSize(cell: WorldStreamCell): number {
    return Math.max(0, finiteNum(cell.totalBytes, 0));
  }

  function clamp01Local(v: number): number {
    if (!Number.isFinite(v) || v < 0) return 0;
    if (v > 1) return 1;
    return v;
  }

  function signNotZero(v: number): number {
    return v >= 0 ? 1.0 : -1.0;
  }

  function normalize3(x: number, y: number, z: number): [number, number, number] {
    const l = Math.hypot(x, y, z);
    if (!Number.isFinite(l) || l <= 1e-12) return [0, 1, 0];
    return [x / l, y / l, z / l];
  }

  function fnv1a64(bytes: Uint8Array): bigint {
    let h = FNV64_OFFSET;
    for (let i = 0; i < bytes.length; i++) {
      h ^= BigInt(bytes[i]);
      h = (h * FNV64_PRIME) & U64_MASK;
    }
    return h;
  }

  function decodeUTF8(bytes: Uint8Array): string {
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder().decode(bytes);
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  function decodeBinaryManifest(input: ArrayBuffer | Uint8Array): WorldStreamManifest {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength < 16) {
      throw new Error("world-stream: binary manifest truncated");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const payloadLen = bytes.byteLength - 8;
    const expectedSum = view.getBigUint64(payloadLen, true);
    const actualSum = fnv1a64(bytes.subarray(0, payloadLen));
    if (actualSum !== expectedSum) {
      throw new Error("world-stream: binary manifest checksum mismatch");
    }

    let off = 0;
    const u32 = (): number => {
      if (off + 4 > payloadLen) throw new Error("world-stream: unexpected EOF reading u32");
      const v = view.getUint32(off, true);
      off += 4;
      return v;
    };
    const i32 = (): number => {
      if (off + 4 > payloadLen) throw new Error("world-stream: unexpected EOF reading i32");
      const v = view.getInt32(off, true);
      off += 4;
      return v;
    };
    const i64 = (): number => {
      if (off + 8 > payloadLen) throw new Error("world-stream: unexpected EOF reading i64");
      const v = view.getBigInt64(off, true);
      off += 8;
      return Number(v);
    };
    const f32 = (): number => {
      if (off + 4 > payloadLen) throw new Error("world-stream: unexpected EOF reading f32");
      const v = view.getFloat32(off, true);
      off += 4;
      return v;
    };
    const f64 = (): number => {
      if (off + 8 > payloadLen) throw new Error("world-stream: unexpected EOF reading f64");
      const v = view.getFloat64(off, true);
      off += 8;
      return v;
    };
    const str = (): string => {
      const len = u32();
      if (len > 16 * 1024 * 1024 || off + len > payloadLen) throw new Error("world-stream: unexpected EOF reading string");
      const s = decodeUTF8(bytes.subarray(off, off + len));
      off += len;
      return s;
    };

    const magic = u32();
    if (magic !== MANIFEST_MAGIC) {
      throw new Error("world-stream: invalid binary manifest magic");
    }
    const schemaVersion = u32();
    if (schemaVersion !== SCHEMA_VERSION) {
      throw new Error("world-stream: unsupported manifest schema version " + schemaVersion);
    }
    const flags = u32();
    const cellCount = u32();
    if (cellCount > 1000000 || cellCount > Math.floor((payloadLen - off) / 160)) {
      throw new Error("world-stream: invalid cell count");
    }
    const cellSize = f64();
    const loadRadius = f64();
    const unloadRadius = f64();
    const hlodDistance = f64();
    const impostorDistance = f64();
    const worldMin: [number, number, number] = [f64(), f64(), f64()];
    const worldMax: [number, number, number] = [f64(), f64(), f64()];
    const totalObjects = u32();
    const totalTriangles = u32();
    const totalBytes = i64();
    const digestHex = str();

    const cells: WorldStreamCell[] = new Array(cellCount);
    for (let c = 0; c < cellCount; c++) {
      const key = str();
      const cx = i32(), cy = i32(), cz = i32();
      const origin: [number, number, number] = [f64(), f64(), f64()];
      const center: [number, number, number] = [f64(), f64(), f64()];
      const boundsMin: [number, number, number] = [f64(), f64(), f64()];
      const boundsMax: [number, number, number] = [f64(), f64(), f64()];
      const radius = f64();
      const hlodMeshUri = str();
      const hlodError = f64();
      const impostorAtlasUri = str();
      const cellTriangles = u32();
      const cellBytes = i64();
      const priority = f64();
      const objCount = u32();
      if (objCount > 100000 || objCount > Math.floor((payloadLen - off) / 56)) throw new Error("world-stream: invalid object count");
      const objects: WorldStreamCellObject[] = new Array(objCount);

      for (let o = 0; o < objCount; o++) {
        const id = str();
        const assetUri = str();
        const cellOffset: [number, number, number] = [f32(), f32(), f32()];
        const objRadius = f32();
        const importance = f64();
        const triangleCount = u32();
        const byteSize = i64();
        const hlodLevel = i32();
        const objImpostorUri = str();
        const tagCount = u32();
        if (tagCount > 1024 || tagCount > Math.floor((payloadLen - off) / 4)) throw new Error("world-stream: invalid tag count");
        const tags: string[] = new Array(tagCount);
        for (let t = 0; t < tagCount; t++) {
          tags[t] = str();
        }
        objects[o] = {
          id,
          assetUri,
          cellOffset,
          radius: objRadius,
          importance,
          triangleCount,
          byteSize,
          hlodLevel,
          impostorAtlasUri: objImpostorUri,
          tags,
        };
      }

      cells[c] = {
        key,
        coord: { x: cx, y: cy, z: cz },
        origin,
        center,
        boundsMin,
        boundsMax,
        radius,
        objects,
        hlodMeshUri: hlodMeshUri || undefined,
        hlodError: hlodError || undefined,
        impostorAtlasUri: impostorAtlasUri || undefined,
        totalTriangles: cellTriangles,
        totalBytes: cellBytes,
        priority,
      };
    }

    if (off !== payloadLen) {
      throw new Error("world-stream: trailing bytes in binary manifest");
    }

    return {
      schemaVersion,
      cellSize,
      partition3d: (flags & 1) !== 0,
      loadRadius,
      unloadRadius,
      hlodDistance,
      impostorDistance,
      worldMin,
      worldMax,
      cells,
      totalObjects,
      totalTriangles,
      totalBytes,
      digestHex,
    };
  }

  function createLazyBinaryReader(input: ArrayBuffer | Uint8Array, verify = false): any {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength < 16) throw new Error("world-stream: binary manifest truncated");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const payloadLen = bytes.byteLength - 8;
    if (verify && fnv1a64(bytes.subarray(0, payloadLen)) !== view.getBigUint64(payloadLen, true)) {
      throw new Error("world-stream: binary manifest checksum mismatch");
    }
    let off = 0;
    const need = (size: number) => { if (off + size > payloadLen) throw new Error("world-stream: unexpected EOF in lazy directory"); };
    const reader: any = {
      bytes, view, payloadLen,
      get offset() { return off; },
      set offset(next: number) { off = next; },
      u32() { need(4); const value = view.getUint32(off, true); off += 4; return value; },
      i32() { need(4); const value = view.getInt32(off, true); off += 4; return value; },
      i64() { need(8); const value = Number(view.getBigInt64(off, true)); off += 8; return value; },
      f32() { need(4); const value = view.getFloat32(off, true); off += 4; return value; },
      f64() { need(8); const value = view.getFloat64(off, true); off += 8; return value; },
      str(keep = true) {
        const len = reader.u32();
        if (len > 16 * 1024 * 1024) throw new Error("world-stream: invalid string length");
        need(len);
        const start = off;
        off += len;
        return keep ? decodeUTF8(bytes.subarray(start, off)) : "";
      },
    };
    return reader;
  }

  function readLazyBinaryCell(reader: any, includeObjects: boolean): WorldStreamCell {
    const key = reader.str();
    const cx = reader.i32(), cy = reader.i32(), cz = reader.i32();
    const origin: [number, number, number] = [reader.f64(), reader.f64(), reader.f64()];
    const center: [number, number, number] = [reader.f64(), reader.f64(), reader.f64()];
    const boundsMin: [number, number, number] = [reader.f64(), reader.f64(), reader.f64()];
    const boundsMax: [number, number, number] = [reader.f64(), reader.f64(), reader.f64()];
    const radius = reader.f64();
    const hlodMeshUri = reader.str(includeObjects);
    const hlodError = reader.f64();
    const impostorAtlasUri = reader.str(includeObjects);
    const totalTriangles = reader.u32();
    const totalBytes = reader.i64();
    const priority = reader.f64();
    const objectCount = reader.u32();
    if (objectCount > 100000 || objectCount > Math.floor((reader.payloadLen - reader.offset) / 56)) throw new Error("world-stream: invalid object count");
    const objects: WorldStreamCellObject[] = includeObjects ? new Array(objectCount) : [];
    let maxImportance = 0;
    for (let i = 0; i < objectCount; i++) {
      const id = reader.str(includeObjects);
      const assetUri = reader.str(includeObjects);
      const cellOffset: [number, number, number] = [reader.f32(), reader.f32(), reader.f32()];
      const objectRadius = reader.f32();
      const importance = reader.f64();
      if (importance > maxImportance) maxImportance = importance;
      const triangleCount = reader.u32();
      const byteSize = reader.i64();
      const hlodLevel = reader.i32();
      const objectImpostor = reader.str(includeObjects);
      const tagCount = reader.u32();
      if (tagCount > 1024 || tagCount > Math.floor((reader.payloadLen - reader.offset) / 4)) throw new Error("world-stream: invalid tag count");
      const tags: string[] = includeObjects ? new Array(tagCount) : [];
      for (let tag = 0; tag < tagCount; tag++) tags[tag] = reader.str(includeObjects);
      if (includeObjects) objects[i] = {
        id, assetUri, cellOffset, radius: objectRadius, importance, triangleCount, byteSize,
        hlodLevel, impostorAtlasUri: objectImpostor, tags,
      };
    }
    const directorySummary = includeObjects
      ? {}
      : { directoryObjectCount: objectCount, directoryMaxImportance: maxImportance };
    return {
      key, coord: { x: cx, y: cy, z: cz }, origin, center, boundsMin, boundsMax, radius, objects,
      hlodMeshUri: hlodMeshUri || undefined, hlodError: hlodError || undefined,
      impostorAtlasUri: impostorAtlasUri || undefined, totalTriangles, totalBytes, priority,
      ...directorySummary,
    };
  }

  function scanLazyBinaryManifest(input: ArrayBuffer | Uint8Array): { manifest: WorldStreamManifest; offsets: Map<string, number>; bytes: Uint8Array } {
    const reader = createLazyBinaryReader(input, true);
    const bytes = reader.bytes as Uint8Array;
    const u32 = () => reader.u32(), i64 = () => reader.i64(), f64 = () => reader.f64();
    if (u32() !== MANIFEST_MAGIC) throw new Error("world-stream: invalid binary manifest magic");
    const schemaVersion = u32();
    if (schemaVersion !== SCHEMA_VERSION) throw new Error("world-stream: unsupported manifest schema version " + schemaVersion);
    const flags = u32();
    const cellCount = u32();
    if (cellCount > 1000000 || cellCount > Math.floor((reader.payloadLen - reader.offset) / 160)) throw new Error("world-stream: invalid cell count");
    const cellSize = f64(), loadRadius = f64(), unloadRadius = f64(), hlodDistance = f64(), impostorDistance = f64();
    const worldMin: [number, number, number] = [f64(), f64(), f64()];
    const worldMax: [number, number, number] = [f64(), f64(), f64()];
    const totalObjects = u32(), totalTriangles = u32(), totalBytes = i64(), digestHex = reader.str();
    const cells: WorldStreamCell[] = new Array(cellCount);
    const offsets = new Map<string, number>();
    for (let i = 0; i < cellCount; i++) {
      const start = reader.offset;
      const cell = readLazyBinaryCell(reader, false);
      cells[i] = cell;
      offsets.set(cell.key, start);
    }
    if (reader.offset !== reader.payloadLen) throw new Error("world-stream: trailing bytes in binary manifest");
    return {
      manifest: { schemaVersion, cellSize, partition3d: (flags & 1) !== 0, loadRadius, unloadRadius,
        hlodDistance, impostorDistance, worldMin, worldMax, cells, totalObjects, totalTriangles, totalBytes, digestHex },
      offsets, bytes,
    };
  }

  function decodeLazyBinaryCell(bytes: Uint8Array, start: number): WorldStreamCell {
    const reader = createLazyBinaryReader(bytes);
    reader.offset = start;
    return readLazyBinaryCell(reader, true);
  }

  function normalizeManifest(input: WorldStreamManifest | ArrayBuffer | Uint8Array): WorldStreamManifest {
    if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
      return decodeBinaryManifest(input);
    }
    return {
      schemaVersion: finiteNum(input.schemaVersion, SCHEMA_VERSION),
      cellSize: Math.max(1, finiteNum(input.cellSize, 512)),
      partition3d: Boolean(input.partition3d),
      loadRadius: Math.max(1, finiteNum(input.loadRadius, 2048)),
      unloadRadius: Math.max(1, finiteNum(input.unloadRadius, 2560)),
      hlodDistance: Math.max(1, finiteNum(input.hlodDistance, 512)),
      impostorDistance: Math.max(1, finiteNum(input.impostorDistance, 1536)),
      worldMin: input.worldMin || [0, 0, 0],
      worldMax: input.worldMax || [0, 0, 0],
      cells: Array.isArray(input.cells) ? input.cells : [],
      totalObjects: finiteNum(input.totalObjects, 0),
      totalTriangles: finiteNum(input.totalTriangles, 0),
      totalBytes: finiteNum(input.totalBytes, 0),
      digestHex: String(input.digestHex || ""),
    };
  }

  function cellSurfaceDistance(cell: WorldStreamCell, cam: readonly [number, number, number]): number {
    let sq = 0;
    for (let i = 0; i < 3; i++) {
      const p = finiteNum(cam[i], 0);
      const bMin = cell.boundsMin[i];
      const bMax = cell.boundsMax[i];
      if (p < bMin) {
        const d = bMin - p;
        sq += d * d;
      } else if (p > bMax) {
        const d = p - bMax;
        sq += d * d;
      }
    }
    return Math.sqrt(sq);
  }

  function computePriorityScore(
    cell: WorldStreamCell,
    cam: readonly [number, number, number],
    fwd: readonly [number, number, number],
    distance: number
  ): number {
    const dx = cell.center[0] - cam[0];
    const dy = cell.center[1] - cam[1];
    const dz = cell.center[2] - cam[2];
    const cDist = Math.hypot(dx, dy, dz);
    let viewBoost = 0;
    if (cDist > 1e-6) {
      const dot = (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / cDist;
      if (dot > 0) viewBoost = dot * 0.25;
    }
    let maxImp = cell.directoryMaxImportance ?? 0;
    if (cell.directoryMaxImportance === undefined) {
      for (let i = 0; i < cell.objects.length; i++) {
        if (cell.objects[i].importance > maxImp) maxImp = cell.objects[i].importance;
      }
    }
    const geometricError = Math.max(0, finiteNum(cell.radius, 0), finiteNum(cell.hlodError, 0));
    const screenError = 1000 * geometricError / Math.max(1, cDist, distance);
    return screenError + viewBoost + maxImp * 0.1;
  }

  function compareCoord(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
    if (a.x !== b.x) return a.x - b.x;
    if (a.y !== b.y) return a.y - b.y;
    return a.z - b.z;
  }

  function octahedralEncode(dx: number, dy: number, dz: number, mode?: OctahedralMode): [number, number] {
    let [nx, ny, nz] = normalize3(dx, dy, dz);
    if (mode !== "full-sphere") {
      if (ny < 0) {
        [nx, , nz] = normalize3(nx, 0, nz);
        ny = 0;
      }
      const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
      if (l1 <= 1e-12) return [0.5, 0.5];
      const px = nx / l1;
      const pz = nz / l1;
      return [clamp01Local((px + pz) * 0.5 + 0.5), clamp01Local((px - pz) * 0.5 + 0.5)];
    }

    const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    if (l1 <= 1e-12) return [0.5, 0.5];
    let ox = nx / l1;
    let oz = nz / l1;
    if (ny < 0) {
      const tx = (1.0 - Math.abs(oz)) * signNotZero(ox);
      const tz = (1.0 - Math.abs(ox)) * signNotZero(oz);
      ox = tx;
      oz = tz;
    }
    return [clamp01Local(ox * 0.5 + 0.5), clamp01Local(oz * 0.5 + 0.5)];
  }

  function octahedralDecode(u: number, v: number, mode?: OctahedralMode): [number, number, number] {
    const cu = clamp01Local(u);
    const cv = clamp01Local(v);
    if (mode !== "full-sphere") {
      const ox = cu * 2.0 - 1.0;
      const oy = cv * 2.0 - 1.0;
      const px = (ox + oy) * 0.5;
      const pz = (ox - oy) * 0.5;
      const py = Math.max(0.0, 1.0 - Math.abs(px) - Math.abs(pz));
      return normalize3(px, py, pz);
    }

    const fx = cu * 2.0 - 1.0;
    const fz = cv * 2.0 - 1.0;
    const fy = 1.0 - Math.abs(fx) - Math.abs(fz);
    let x = fx;
    let z = fz;
    if (fy < 0) {
      x = (1.0 - Math.abs(fz)) * signNotZero(fx);
      z = (1.0 - Math.abs(fx)) * signNotZero(fz);
    }
    return normalize3(x, fy, z);
  }

  function quantizeOctahedralUV(uv: readonly [number, number]): [number, number] {
    return [
      Math.round(clamp01Local(uv[0]) * 65535),
      Math.round(clamp01Local(uv[1]) * 65535),
    ];
  }

  function dequantizeOctahedralUV(q: readonly [number, number]): [number, number] {
    return [
      clamp01Local(finiteNum(q[0], 0) / 65535),
      clamp01Local(finiteNum(q[1], 0) / 65535),
    ];
  }

  function createOctahedralGrid(opts?: OctahedralGridOptions): OctahedralGridData {
    const o = opts || {};
    const mode: OctahedralMode = o.mode === "full-sphere" ? "full-sphere" : "hemisphere";
    const gridSize = Math.min(64, Math.max(2, Math.floor(finiteNum(o.gridSize, 8))));
    const atlasSize = Math.min(8192, Math.max(gridSize * 4, Math.floor(finiteNum(o.atlasSize, 1024))));
    const tileSize = Math.floor(atlasSize / gridSize);
    const defaultPad = tileSize >= 16 ? 2 : 0;
    let paddingTexels = Math.max(0, Math.floor(finiteNum(o.paddingTexels, defaultPad)));
    if (paddingTexels * 2 >= tileSize) {
      paddingTexels = Math.max(0, Math.floor(tileSize / 4) - 1);
    }
    const boundingRadius = Math.max(0.01, finiteNum(o.boundingRadius, 1.0));
    const alphaRaw = finiteNum(o.alphaCutoff, 0.5);
    const alphaCutoff = alphaRaw > 0 && alphaRaw <= 1 ? alphaRaw : 0.5;

    const views: OctahedralGridView[] = [];
    const inner = tileSize - paddingTexels * 2;
    const uScale = inner / atlasSize;
    const vScale = inner / atlasSize;
    const denom = gridSize - 1;

    for (let gy = 0; gy < gridSize; gy++) {
      const v = gy / denom;
      for (let gx = 0; gx < gridSize; gx++) {
        const u = gx / denom;
        const direction = octahedralDecode(u, v, mode);
        const px = gx * tileSize;
        const py = gy * tileSize;
        const uMin = (px + paddingTexels) / atlasSize;
        const vMin = (py + paddingTexels) / atlasSize;
        views.push({
          index: gy * gridSize + gx,
          gx,
          gy,
          uv: [u, v],
          direction,
          uvRect: [uMin, vMin, uScale, vScale],
        });
      }
    }

    return {
      mode,
      gridSize,
      atlasSize,
      tileSize,
      paddingTexels,
      boundingRadius,
      alphaCutoff,
      views,
    };
  }

  function selectImpostorViews(
    grid: OctahedralGridData,
    objectWorldPos: readonly [number, number, number],
    cameraWorldPos: readonly [number, number, number]
  ): ImpostorSelectionResult {
    // Compute view direction from object to camera in float64.
    const dx = finiteNum(cameraWorldPos[0], 0) - finiteNum(objectWorldPos[0], 0);
    const dy = finiteNum(cameraWorldPos[1], 0) - finiteNum(objectWorldPos[1], 0);
    const dz = finiteNum(cameraWorldPos[2], 0) - finiteNum(objectWorldPos[2], 0);
    const dir = normalize3(dx, dy, dz);

    const octUv = octahedralEncode(dir[0], dir[1], dir[2], grid.mode);
    const quantizedUv = quantizeOctahedralUV(octUv);
    const dqUv = dequantizeOctahedralUV(quantizedUv);

    const maxIdx = grid.gridSize - 1;
    const gxF = dqUv[0] * maxIdx;
    const gyF = dqUv[1] * maxIdx;

    let x0 = Math.floor(gxF);
    let y0 = Math.floor(gyF);
    if (x0 < 0) x0 = 0;
    else if (x0 >= maxIdx) x0 = maxIdx - 1;
    if (y0 < 0) y0 = 0;
    else if (y0 >= maxIdx) y0 = maxIdx - 1;
    const x1 = x0 + 1;
    const y1 = y0 + 1;

    const fx = clamp01Local(gxF - x0);
    const fy = clamp01Local(gyF - y0);

    const i00 = y0 * grid.gridSize + x0;
    const i10 = y0 * grid.gridSize + x1;
    const i01 = y1 * grid.gridSize + x0;
    const i11 = y1 * grid.gridSize + x1;

    const w00 = (1.0 - fx) * (1.0 - fy);
    const w10 = fx * (1.0 - fy);
    const w01 = (1.0 - fx) * fy;
    const w11 = fx * fy;

    const primaryX = fx >= 0.5 ? x1 : x0;
    const primaryY = fy >= 0.5 ? y1 : y0;

    // Billboard basis facing camera (forward points from billboard toward camera).
    const fwd = dir;
    let refUp: [number, number, number] = [0, 1, 0];
    if (Math.abs(fwd[1]) > 0.99) {
      refUp = fwd[1] > 0 ? [0, 0, -1] : [0, 0, 1];
    }
    const rx = refUp[1] * fwd[2] - refUp[2] * fwd[1];
    const ry = refUp[2] * fwd[0] - refUp[0] * fwd[2];
    const rz = refUp[0] * fwd[1] - refUp[1] * fwd[0];
    const right = normalize3(rx, ry, rz);
    const ux = fwd[1] * right[2] - fwd[2] * right[1];
    const uy = fwd[2] * right[0] - fwd[0] * right[2];
    const uz = fwd[0] * right[1] - fwd[1] * right[0];
    const up = normalize3(ux, uy, uz);

    return {
      octUv,
      quantizedUv,
      gridCoord: [gxF, gyF],
      primaryCell: [primaryX, primaryY],
      tileIndices: [i00, i10, i01, i11],
      blendWeights: [w00, w10, w01, w11],
      tileUvRects: [
        grid.views[i00].uvRect,
        grid.views[i10].uvRect,
        grid.views[i01].uvRect,
        grid.views[i11].uvRect,
      ],
      billboardRight: right,
      billboardUp: up,
      billboardForward: fwd,
    };
  }

  function createWorldStreamController(options: WorldStreamControllerOptions): WorldStreamController {
    const manifest = normalizeManifest(options.manifest);
    const maxResidentCells = Math.max(1, Math.floor(finiteNum(options.maxResidentCells, 128)));
    const maxResidentBytes = normalizeByteBudget(options.maxResidentBytes);
    const maxInFlightBytes = normalizeByteBudget(options.maxInFlightBytes);
    const maxLoadsPerUpdate = Math.max(1, Math.floor(finiteNum(options.maxLoadsPerUpdate, 4)));
    const loadRadius = Math.max(1, finiteNum(options.loadRadius, manifest.loadRadius));
    const unloadRadius = Math.max(loadRadius, finiteNum(options.unloadRadius, manifest.unloadRadius));
    const hlodDistance = Math.max(1, finiteNum(options.hlodDistance, manifest.hlodDistance));
    const impostorDistance = Math.max(hlodDistance, finiteNum(options.impostorDistance, manifest.impostorDistance));
    const sharedBudget = options.sharedBudget || null;
    const sharedBudgetOwner = sharedBudget ? `world-stream-${++streamBudgetSequence}` : "";
    const tierHysteresis = Math.max(0, finiteNum(options.tierHysteresis, manifest.cellSize * 0.05));
    const prefetchSeconds = Math.max(0, finiteNum(options.prefetchSeconds, 0.75));
    const floatingOrigin = options.floatingOrigin || null;

    // Hierarchical uniform XZ buckets keep each neighborhood lookup bounded.
    // Each cell is assigned to a level sized for its half-span plus the
    // unload radius, so large cells remain indexed rather than overflow-scanned.
    const baseBucketSize = Math.max(manifest.cellSize, unloadRadius);
    const bucketFactor = 2;
    const levels = new Map<number, { size: number; buckets: Map<number, Map<number, WorldStreamCell[]>> }>();
    const candidates: WorldStreamCell[] = [];
    const manifestOrder = new Map<WorldStreamCell, number>();
    for (let i = 0; i < manifest.cells.length; i++) {
      const cell = manifest.cells[i];
      manifestOrder.set(cell, i);
      const lo = cell.boundsMin, hi = cell.boundsMax;
      if (![lo[0], lo[2], hi[0], hi[2]].every(Number.isFinite) || lo[0] > hi[0] || lo[2] > hi[2]) continue;
      const halfSpanX = hi[0] * 0.5 - lo[0] * 0.5;
      const halfSpanZ = hi[2] * 0.5 - lo[2] * 0.5;
      const halfSpan = Math.max(halfSpanX, halfSpanZ);
      const requiredSpan = halfSpan + unloadRadius;
      let level = 0;
      let size = baseBucketSize;
      while (size < requiredSpan && Number.isFinite(size)) {
        size *= bucketFactor;
        level++;
      }
      if (!Number.isFinite(size)) size = Number.MAX_VALUE;
      const x = Math.floor((lo[0] * 0.5 + hi[0] * 0.5) / size);
      const z = Math.floor((lo[2] * 0.5 + hi[2] * 0.5) / size);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      let index = levels.get(level);
      if (!index) levels.set(level, index = { size, buckets: new Map() });
      let row = index.buckets.get(x);
      if (!row) index.buckets.set(x, row = new Map());
      let group = row.get(z);
      if (!group) row.set(z, group = []);
      group.push(cell);
    }

    function nearby(cam: readonly [number, number, number]): WorldStreamCell[] {
      candidates.length = 0;
      for (const index of levels.values()) {
        const cx = Math.floor(cam[0] / index.size), cz = Math.floor(cam[2] / index.size);
        if (!Number.isFinite(cx) || !Number.isFinite(cz)) continue;
        for (let i = -2; i <= 2; i++) {
          const row = index.buckets.get(cx + i);
          if (!row) continue;
          for (let j = -2; j <= 2; j++) {
            const list = row.get(cz + j);
            if (list) for (const cell of list) candidates.push(cell);
          }
        }
      }
      return candidates;
    }

    const cellsByKey = new Map<string, WorldStreamCell>();
    for (let i = 0; i < manifest.cells.length; i++) {
      cellsByKey.set(manifest.cells[i].key, manifest.cells[i]);
    }

    interface InFlightLoad {
      tier: WorldStreamLODTier;
      bytes: number;
      originEpoch: number;
      cancelled: boolean;
      abortController: AbortController | null;
      cleanupRebaseListener: (() => void) | null;
    }

    const resident = new Map<string, ResidentWorldCell>();
    const loading = new Map<string, InFlightLoad>();
    const entryByKeyScratch = new Map<string, WorldStreamPlanEntry>();
    const defaultFwd: readonly [number, number, number] = [0, 0, -1];
    const invalidatedSharedClaims = new Set<string>();

    let tick = 0;
    let loadSeq = 0;
    let loadCount = 0;
    let evictCount = 0;
    let byteEvictCount = 0;
    let cancelCount = 0;
    let residentBytes = 0;
    let inFlightBytes = 0;
    let peakResidentBytes = 0;
    let peakInFlightBytes = 0;
    let disposed = false;

    function readOriginEpoch(shiftRes?: any): number {
      if (!floatingOrigin) return 0;
      if (shiftRes && typeof shiftRes.rebaseEpoch === "number" && Number.isFinite(shiftRes.rebaseEpoch)) {
        return shiftRes.rebaseEpoch;
      }
      if (typeof floatingOrigin.getRebaseEpoch === "function") {
        const epoch = floatingOrigin.getRebaseEpoch();
        if (typeof epoch === "number" && Number.isFinite(epoch)) return epoch;
      }
      if (typeof floatingOrigin.getState === "function") {
        const st = floatingOrigin.getState();
        if (st) {
          if (typeof st.rebaseEpoch === "number" && Number.isFinite(st.rebaseEpoch)) return st.rebaseEpoch;
          if (typeof st.shiftCount === "number" && Number.isFinite(st.shiftCount)) return st.shiftCount;
        }
      }
      if (shiftRes && typeof shiftRes.shiftCount === "number" && Number.isFinite(shiftRes.shiftCount)) {
        return shiftRes.shiftCount;
      }
      return lastOriginEpoch;
    }

    function readOriginSignal(): AbortSignal | undefined {
      if (!floatingOrigin || typeof floatingOrigin.getRebaseSignal !== "function") return undefined;
      const sig = floatingOrigin.getRebaseSignal();
      return sig && typeof sig.addEventListener === "function" ? sig : undefined;
    }

    let lastOriginEpoch = 0;
    lastOriginEpoch = readOriginEpoch();

    function updatePeakResidentBytes(): void {
      if (residentBytes > peakResidentBytes) peakResidentBytes = residentBytes;
    }

    function updatePeakInFlightBytes(): void {
      if (inFlightBytes > peakInFlightBytes) peakInFlightBytes = inFlightBytes;
    }

    function finishInFlight(key: string, token: InFlightLoad): boolean {
      if (token.cleanupRebaseListener) {
        token.cleanupRebaseListener();
        token.cleanupRebaseListener = null;
      }
      if (loading.get(key) !== token) return false;
      loading.delete(key);
      inFlightBytes = Math.max(0, inFlightBytes - token.bytes);
      return true;
    }

    function cancelInFlight(key: string, token: InFlightLoad): boolean {
      if (token.cancelled) return false;
      token.cancelled = true;
      finishInFlight(key, token);
      if (token.abortController && !token.abortController.signal.aborted) {
        token.abortController.abort();
      }
      if (!resident.has(key)) sharedBudget?.release(sharedBudgetOwner, key);
      cancelCount++;
      return true;
    }

    function cancelStaleEpochLoads(currentEpoch: number, cancelledOut?: string[]): void {
      for (const [key, inflight] of Array.from(loading.entries())) {
        if (inflight.originEpoch !== currentEpoch) {
          if (cancelInFlight(key, inflight) && cancelledOut) {
            cancelledOut.push(key);
          }
        }
      }
    }

    function resolveTier(distance: number, previousTier?: WorldStreamLODTier): WorldStreamLODTier {
      if (distance > unloadRadius) return "culled";
      if (previousTier === "full" && distance < hlodDistance + tierHysteresis) return "full";
      if (previousTier === "hlod" && distance >= hlodDistance - tierHysteresis && distance < impostorDistance + tierHysteresis) return "hlod";
      if (previousTier === "impostor" && distance >= impostorDistance - tierHysteresis) return "impostor";
      if (distance >= impostorDistance) return "impostor";
      if (distance >= hlodDistance) return "hlod";
      return "full";
    }

    function plan(
      cameraWorld: readonly [number, number, number],
      cameraForward?: readonly [number, number, number]
    ): WorldStreamPlanEntry[] {
      return rank(cameraWorld, cameraForward);
    }

    function rank(
      cameraWorld: readonly [number, number, number],
      cameraForward: readonly [number, number, number] | undefined,
      cameraVelocity?: readonly [number, number, number]
    ): WorldStreamPlanEntry[] {
      const fwdRaw = cameraForward || defaultFwd;
      const fwd = normalize3(
        finiteNum(fwdRaw[0], 0),
        finiteNum(fwdRaw[1], 0),
        finiteNum(fwdRaw[2], -1)
      );
      const cam: [number, number, number] = [
        finiteNum(cameraWorld[0], 0),
        finiteNum(cameraWorld[1], 0),
        finiteNum(cameraWorld[2], 0),
      ];

      const projectedCam: [number, number, number] | null = cameraVelocity
        ? [cam[0] + finiteNum(cameraVelocity[0], 0) * prefetchSeconds, cam[1] + finiteNum(cameraVelocity[1], 0) * prefetchSeconds, cam[2] + finiteNum(cameraVelocity[2], 0) * prefetchSeconds]
        : null;
      const out: WorldStreamPlanEntry[] = [];
      const cells = nearby(cam);
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        const distance = cellSurfaceDistance(cell, cam);
        if (distance > unloadRadius) continue;
        const predictedDistance = projectedCam ? cellSurfaceDistance(cell, projectedCam) : distance;
        const prefetch = distance > loadRadius && predictedDistance <= loadRadius && predictedDistance < distance;
        const previousTier = resident.get(cell.key)?.tier;
        const tier = resolveTier(distance, previousTier);
        const score = prefetch && projectedCam
          ? Math.max(computePriorityScore(cell, cam, fwd, distance), computePriorityScore(cell, projectedCam, fwd, predictedDistance) * 1.1)
          : computePriorityScore(cell, cam, fwd, distance);
        out.push({ key: cell.key, tier, distance, score, ...(prefetch ? { prefetch: true } : {}) });
      }
      out.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.distance !== b.distance) return a.distance - b.distance;
        const ca = cellsByKey.get(a.key)!;
        const cb = cellsByKey.get(b.key)!;
        const coordOrder = compareCoord(ca.coord, cb.coord);
        return coordOrder || manifestOrder.get(ca)! - manifestOrder.get(cb)!;
      });
      return out;
    }

    function evictEntry(key: string, isByteEvict = false): boolean {
      const entry = resident.get(key);
      if (!entry) return false;
      resident.delete(key);
      residentBytes = Math.max(0, residentBytes - entry.byteSize);
      if (sharedBudget) sharedBudget.release(sharedBudgetOwner, key);
      evictCount++;
      if (isByteEvict) byteEvictCount++;
      if (typeof options.evictCell === "function") {
        options.evictCell(key, entry);
      }
      return true;
    }

    function reserveSharedClaim(key: string, bytes: number, score: number): boolean {
      if (!sharedBudget || bytes <= 0) return true;
      invalidatedSharedClaims.delete(key);
      return sharedBudget.reserve(sharedBudgetOwner, key, bytes, Math.max(0, score), () => {
        const inflight = loading.get(key);
        if (inflight) cancelInFlight(key, inflight);
        const removed = evictEntry(key);
        if (!removed && !inflight) invalidatedSharedClaims.add(key);
      });
    }

    function evictForByteBudget(evicted: string[]): void {
      if (maxResidentBytes === null || residentBytes <= maxResidentBytes) return;
      const victims = Array.from(resident.values()).sort((a, b) => {
        if (a.distance !== b.distance) return b.distance - a.distance;
        if (a.lastUsedTick !== b.lastUsedTick) return a.lastUsedTick - b.lastUsedTick;
        if (a.priorityScore !== b.priorityScore) return a.priorityScore - b.priorityScore;
        return (a.loadedSeq || 0) - (b.loadedSeq || 0);
      });
      while (residentBytes > maxResidentBytes && victims.length > 0) {
        const victim = victims.shift()!;
        if (evictEntry(victim.key, true)) evicted.push(victim.key);
      }
    }

    async function update(
      cameraWorld: readonly [number, number, number],
      cameraForward?: readonly [number, number, number],
      cameraVelocity?: readonly [number, number, number]
    ): Promise<WorldStreamUpdateReport> {
      if (disposed) {
        return {
          tick,
          originShifted: false,
          originEpoch: lastOriginEpoch,
          loaded: [],
          evicted: [],
          cancelled: [],
          tierChanged: [],
          pending: 0,
          residentCount: 0,
          residentBytes: 0,
          inFlightCount: 0,
          inFlightBytes: 0,
          maxResidentBytes,
          maxInFlightBytes,
        };
      }
      tick++;

      const evicted: string[] = [];
      const cancelled: string[] = [];
      const tierChanged: string[] = [];

      const prevEpoch = lastOriginEpoch;
      const prevLoadingTokens = floatingOrigin && typeof floatingOrigin.update === "function" && loading.size > 0
        ? Array.from(loading.entries())
        : null;
      let originShifted = false;
      let currentEpoch = prevEpoch;
      if (floatingOrigin && typeof floatingOrigin.update === "function") {
        const shiftRes = floatingOrigin.update(cameraWorld);
        originShifted = Boolean(shiftRes && shiftRes.shifted);
        currentEpoch = readOriginEpoch(shiftRes);
      } else {
        currentEpoch = readOriginEpoch();
      }
      const epochChanged = currentEpoch !== lastOriginEpoch;
      if (prevLoadingTokens) {
        for (let i = 0; i < prevLoadingTokens.length; i++) {
          const [key, inflight] = prevLoadingTokens[i];
          if (inflight.originEpoch !== currentEpoch && inflight.cancelled) {
            cancelled.push(key);
          }
        }
      }
      if (epochChanged) {
        lastOriginEpoch = currentEpoch;
        cancelStaleEpochLoads(currentEpoch, cancelled);
      } else if (originShifted) {
        for (const [key, inflight] of Array.from(loading.entries())) {
          if (cancelInFlight(key, inflight)) cancelled.push(key);
        }
      }

      const entries = rank(cameraWorld, cameraForward, cameraVelocity);
      const entryByKey = entryByKeyScratch;
      entryByKey.clear();
      for (let i = 0; i < entries.length; i++) {
        entryByKey.set(entries[i].key, entries[i]);
      }

      // 1. Evict cells outside unloadRadius (hysteresis boundary) and cancel stale inflight loads.
      for (const [key, inflight] of Array.from(loading.entries())) {
        const p = entryByKey.get(key);
        if (!p || p.distance > unloadRadius) {
          if (cancelInFlight(key, inflight)) cancelled.push(key);
        }
      }

      for (const [key, entry] of resident) {
        const p = entryByKey.get(key);
        if (!p || p.distance > unloadRadius) {
          if (evictEntry(key)) evicted.push(key);
          continue;
        }
        entry.distance = p.distance;
        entry.priorityScore = p.score;
        entry.lastUsedTick = tick;
        entry.requestedTier = p.tier;
      }
      if (sharedBudget) {
        for (const entry of resident.values()) reserveSharedClaim(entry.key, entry.byteSize, entry.priorityScore);
      }

      // 2. Rank retained residents, in-flight loads, and load-eligible cells
      // together (plan order is priority order). A newcomer may start only
      // when its rank fits within maxResidentCells and maxResidentBytes, so a
      // cell that the caps would evict as soon as it loads is never fetched.
      // A resident whose requested tier differs from its installed tier reloads in place.
      type LoadCandidate = WorldStreamPlanEntry & { reload: boolean; bytes: number };
      const toLoad: LoadCandidate[] = [];
      let slot = 0;
      let projectedBytes = 0;
      for (let i = 0; i < entries.length; i++) {
        const p = entries[i];
        const cell = cellsByKey.get(p.key);
        if (!cell) continue;
        const bytes = cellByteSize(cell);
        const isResident = resident.has(p.key);
        const isLoading = loading.has(p.key);
        if (isResident) {
          slot++;
          const entry = resident.get(p.key)!;
          projectedBytes += entry.byteSize;
          if (entry.tier !== p.tier && p.tier !== "culled") {
            if (maxInFlightBytes === null || bytes <= maxInFlightBytes) {
              toLoad.push({ ...p, reload: true, bytes });
            }
          }
          continue;
        }
        if (isLoading) {
          slot++;
          projectedBytes += loading.get(p.key)!.bytes;
          continue;
        }
        if (p.distance > loadRadius && !p.prefetch) continue;
        if (maxResidentBytes !== null && bytes > maxResidentBytes) continue;
        if (maxInFlightBytes !== null && bytes > maxInFlightBytes) continue;
        if (slot >= maxResidentCells) continue;
        if (maxResidentBytes !== null && projectedBytes + bytes > maxResidentBytes) continue;
        slot++;
        projectedBytes += bytes;
        toLoad.push({ ...p, reload: false, bytes });
      }

      const batch: LoadCandidate[] = [];
      let plannedInFlightBytes = 0;
      for (let i = 0; i < toLoad.length; i++) {
        const candidate = toLoad[i];
        if (batch.length >= maxLoadsPerUpdate) break;
        if (maxInFlightBytes !== null && inFlightBytes + plannedInFlightBytes + candidate.bytes > maxInFlightBytes) continue;
        if (!reserveSharedClaim(candidate.key, candidate.bytes, candidate.score)) continue;
        batch.push(candidate);
        plannedInFlightBytes += candidate.bytes;
      }
      const loaded: string[] = [];

      const rebaseSignal = readOriginSignal();
      const loadPromises = batch.map(async (p) => {
        if (invalidatedSharedClaims.delete(p.key)) return;
        const cell = cellsByKey.get(p.key);
        if (!cell) {
          sharedBudget?.release(sharedBudgetOwner, p.key);
          return;
        }
        const abortController = typeof AbortController === "function" ? new AbortController() : null;
        const token: InFlightLoad = {
          tier: p.tier,
          bytes: p.bytes,
          originEpoch: currentEpoch,
          cancelled: false,
          abortController,
          cleanupRebaseListener: null,
        };
        loading.set(p.key, token);
        inFlightBytes += token.bytes;
        updatePeakInFlightBytes();
        if (rebaseSignal) {
          const onRebaseAbort = () => {
            cancelInFlight(p.key, token);
          };
          if (rebaseSignal.aborted) {
            onRebaseAbort();
          } else {
            rebaseSignal.addEventListener("abort", onRebaseAbort, { once: true });
            token.cleanupRebaseListener = () => {
              rebaseSignal.removeEventListener("abort", onRebaseAbort);
            };
          }
        }
        const releasePayload = (payload: any, tier: WorldStreamLODTier) => {
          if (typeof options.evictCell === "function") {
            options.evictCell(p.key, {
              key: p.key,
              cell,
              tier,
              requestedTier: tier,
              distance: p.distance,
              priorityScore: p.score,
              payload,
              byteSize: token.bytes,
              lastUsedTick: tick,
            });
          }
        };
        if (token.cancelled) {
          if (!cancelled.includes(p.key)) cancelled.push(p.key);
          return;
        }
        try {
          const loadCtx: WorldStreamLoadContext = {
            signal: abortController ? abortController.signal : undefined,
            originEpoch: token.originEpoch,
          };
          const payload = typeof options.loadCell === "function"
            ? await options.loadCell(cell, p.tier, loadCtx)
            : { cellKey: cell.key, tier: p.tier, objects: cell.objects };
          const settledEpoch = readOriginEpoch();
          if (disposed || token.cancelled || loading.get(p.key) !== token || settledEpoch !== token.originEpoch) {
            if (!token.cancelled && settledEpoch !== token.originEpoch) {
              if (cancelInFlight(p.key, token)) cancelled.push(p.key);
            } else {
              finishInFlight(p.key, token);
              if (!resident.has(p.key)) sharedBudget?.release(sharedBudgetOwner, p.key);
            }
            releasePayload(payload, p.tier);
            return;
          }
          finishInFlight(p.key, token);
          loadCount++;
          if (p.reload) {
            const entry = resident.get(p.key);
            if (!entry) { sharedBudget?.release(sharedBudgetOwner, p.key); releasePayload(payload, p.tier); return; }
            const previous = { ...entry };
            const prevBytes = entry.byteSize;
            entry.payload = payload;
            entry.tier = p.tier;
            entry.requestedTier = p.tier;
            entry.distance = p.distance;
            entry.priorityScore = p.score;
            entry.byteSize = token.bytes;
            entry.lastUsedTick = tick;
            entry.loadedSeq = ++loadSeq;
            residentBytes = Math.max(0, residentBytes - prevBytes + token.bytes);
            updatePeakResidentBytes();
            loaded.push(p.key);
            tierChanged.push(p.key);
            if (typeof options.evictCell === "function") options.evictCell(p.key, previous);
            return;
          }
          const existing = resident.get(p.key);
          if (existing) {
            residentBytes = Math.max(0, residentBytes - existing.byteSize);
          }
          resident.set(p.key, {
            key: p.key,
            cell,
            tier: p.tier,
            requestedTier: p.tier,
            distance: p.distance,
            priorityScore: p.score,
            payload,
            byteSize: token.bytes,
            lastUsedTick: tick,
            loadedSeq: ++loadSeq,
          });
          residentBytes += token.bytes;
          updatePeakResidentBytes();
          loaded.push(p.key);
        } catch (err) {
          finishInFlight(p.key, token);
          if (!resident.has(p.key)) sharedBudget?.release(sharedBudgetOwner, p.key);
          throw err;
        }
      });

      const settled = await Promise.allSettled(loadPromises);

      // 3. Enforce maxResidentCells and maxResidentBytes caps.
      if (resident.size > maxResidentCells) {
        const candidates = Array.from(resident.values()).sort((a, b) => {
          if (a.priorityScore !== b.priorityScore) return a.priorityScore - b.priorityScore;
          if (a.lastUsedTick !== b.lastUsedTick) return a.lastUsedTick - b.lastUsedTick;
          return b.distance - a.distance;
        });
        while (resident.size > maxResidentCells && candidates.length > 0) {
          const victim = candidates.shift()!;
          if (evictEntry(victim.key)) evicted.push(victim.key);
        }
      }
      evictForByteBudget(evicted);

      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }

      return {
        tick,
        originShifted,
        originEpoch: readOriginEpoch(),
        loaded,
        evicted,
        cancelled,
        tierChanged,
        pending: Math.max(0, toLoad.length - batch.length),
        residentCount: resident.size,
        residentBytes,
        inFlightCount: loading.size,
        inFlightBytes,
        maxResidentBytes,
        maxInFlightBytes,
      };
    }

    function getResidentCells(): ResidentWorldCell[] {
      return Array.from(resident.values()).sort((a, b) => b.priorityScore - a.priorityScore);
    }

    function getCellState(key: string): ReturnType<WorldStreamController["getCellState"]> {
      const r = resident.get(key) || null;
      if (r) return { state: "resident" as const, tier: r.tier, entry: r };
      const l = loading.get(key);
      if (l) return { state: "loading" as const, tier: l.tier, entry: null };
      return { state: "unloaded" as const, tier: null, entry: null };
    }

    function stats(): WorldStreamStats {
      const tierCounts = { full: 0, hlod: 0, impostor: 0 };
      for (const entry of resident.values()) {
        if (entry.tier === "full") tierCounts.full++;
        else if (entry.tier === "hlod") tierCounts.hlod++;
        else if (entry.tier === "impostor") tierCounts.impostor++;
      }
      return {
        tick,
        totalCells: manifest.cells.length,
        residentCount: resident.size,
        loadingCount: loading.size,
        inFlightCount: loading.size,
        residentBytes,
        inFlightBytes,
        maxResidentBytes,
        maxInFlightBytes,
        peakResidentBytes,
        peakInFlightBytes,
        loadCount,
        evictCount,
        byteEvictCount,
        cancelCount,
        originEpoch: readOriginEpoch(),
        tierCounts,
      };
    }

    function evictOutOfRange(
      cameraWorld: readonly [number, number, number],
      cameraForward?: readonly [number, number, number]
    ): WorldStreamSyncStepReport {
      if (disposed) {
        return { evicted: [], tierChanged: [], plan: [], fullCells: [], hlodCells: [], impostorCells: [], culledCells: [] };
      }
      const currentEpoch = readOriginEpoch();
      if (currentEpoch !== lastOriginEpoch) {
        lastOriginEpoch = currentEpoch;
        cancelStaleEpochLoads(currentEpoch);
      }
      const entries = plan(cameraWorld, cameraForward);
      const entryByKey = entryByKeyScratch;
      entryByKey.clear();
      const fullCells: string[] = [];
      const hlodCells: string[] = [];
      const impostorCells: string[] = [];
      const culledCells: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        const p = entries[i];
        entryByKey.set(p.key, p);
        if (p.tier === "full") fullCells.push(p.key);
        else if (p.tier === "hlod") hlodCells.push(p.key);
        else if (p.tier === "impostor") impostorCells.push(p.key);
        else culledCells.push(p.key);
      }

      const evicted: string[] = [];
      const tierChanged: string[] = [];
      for (const [key, inflight] of Array.from(loading.entries())) {
        const p = entryByKey.get(key);
        if (!p || p.distance > unloadRadius) {
          cancelInFlight(key, inflight);
        }
      }
      for (const [key, entry] of resident) {
        const p = entryByKey.get(key);
        if (!p || p.distance > unloadRadius) {
          if (evictEntry(key)) evicted.push(key);
          continue;
        }
        entry.distance = p.distance;
        entry.priorityScore = p.score;
        entry.requestedTier = p.tier;
        if (entry.tier !== p.tier && p.tier !== "culled") tierChanged.push(key);
      }
      evictForByteBudget(evicted);
      return { evicted, tierChanged, plan: entries, fullCells, hlodCells, impostorCells, culledCells };
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const [key, inflight] of Array.from(loading.entries())) {
        cancelInFlight(key, inflight);
      }
      for (const key of Array.from(resident.keys())) {
        evictEntry(key);
      }
      if (sharedBudget) sharedBudget.releaseOwner(sharedBudgetOwner);
    }

    return {
      plan,
      evictOutOfRange,
      update,
      getResidentCells,
      getCellState,
      stats,
      dispose,
      isDisposed: () => disposed,
    };
  }

  function createLazyWorldStreamController(options: WorldStreamControllerOptions): any {
    const input = options.manifest as any;
    if (!(input instanceof Uint8Array) && !(input instanceof ArrayBuffer)) {
      throw new TypeError("world-stream: lazy controller requires a binary manifest");
    }
    const directory = scanLazyBinaryManifest(input);
    let decodedCellCount = 0;
    const originalLoad = options.loadCell;
    const controller = createWorldStreamController({
      ...options,
      manifest: directory.manifest,
      loadCell: async (metadataCell: WorldStreamCell, tier: WorldStreamLODTier, context: WorldStreamLoadContext) => {
        const offset = directory.offsets.get(metadataCell.key);
        if (offset === undefined) throw new Error("world-stream: missing lazy cell directory entry " + metadataCell.key);
        const cell = decodeLazyBinaryCell(directory.bytes, offset);
        decodedCellCount++;
        return typeof originalLoad === "function"
          ? await originalLoad(cell, tier, context)
          : { cellKey: cell.key, tier, objects: cell.objects };
      },
    });
    return { ...controller, getDecodedCellCount: () => decodedCellCount };
  }

  const ownerStreamControllers = new WeakMap<object, WorldStreamController>();
  let defaultStreamController: WorldStreamController | null = null;
  let defaultStreamManifest: any = null;
  let defaultStreamOptions: any = null;
  let defaultStreamOrigin: any = null;

  function disposeOwner(owner?: object): void {
    if (owner) {
      const ctrl = ownerStreamControllers.get(owner);
      if (ctrl) {
        ctrl.dispose();
        ownerStreamControllers.delete(owner);
      }
      return;
    }
    if (defaultStreamController) {
      defaultStreamController.dispose();
      defaultStreamController = null;
      defaultStreamManifest = null;
      defaultStreamOptions = null;
      defaultStreamOrigin = null;
    }
  }

  function stepFrame(
    ctx: any,
    floatingOriginCtrl: any,
    camWorld: readonly [number, number, number],
    camFwd: readonly [number, number, number]
  ): any {
    if (!ctx) return null;
    const rawCtrl = ctx.worldStream;
    const isCtrl = rawCtrl && typeof rawCtrl.evictOutOfRange === "function" && typeof rawCtrl.update === "function";
    const wsOpts = ctx.worldStreamOptions || (!isCtrl && rawCtrl && typeof rawCtrl === "object" ? rawCtrl : undefined);
    const wsManifest = ctx.manifest || (wsOpts && wsOpts.manifest);
    let ctrl: WorldStreamController | null = isCtrl ? rawCtrl : null;
    if (!ctrl) {
      if (ctx.owner) {
        const cachedCtrl = ownerStreamControllers.get(ctx.owner) || null;
        if (cachedCtrl && !cachedCtrl.isDisposed()) {
          ctrl = cachedCtrl;
        } else if (wsManifest) {
          ctrl = createWorldStreamController({
            ...(wsOpts || {}),
            manifest: wsManifest,
            floatingOrigin: floatingOriginCtrl,
          });
          ownerStreamControllers.set(ctx.owner, ctrl);
        }
      } else if (wsManifest) {
        if (!defaultStreamController || defaultStreamController.isDisposed()
          || defaultStreamManifest !== wsManifest || defaultStreamOptions !== wsOpts
          || defaultStreamOrigin !== floatingOriginCtrl) {
          if (defaultStreamController && !defaultStreamController.isDisposed()) {
            defaultStreamController.dispose();
          }
          defaultStreamController = createWorldStreamController({
            ...(wsOpts || {}),
            manifest: wsManifest,
            floatingOrigin: floatingOriginCtrl,
          });
          defaultStreamManifest = wsManifest;
          defaultStreamOptions = wsOpts || null;
          defaultStreamOrigin = floatingOriginCtrl || null;
        }
        ctrl = defaultStreamController;
      } else if (defaultStreamController && !defaultStreamController.isDisposed()) {
        ctrl = defaultStreamController;
      }
    }

    const impostorSelections: Array<{ id: string; selection: ImpostorSelectionResult }> = [];
    const grid: OctahedralGridData | null = ctx.impostorGrid || null;
    if (grid && Array.isArray(ctx.impostorObjects)) {
      for (let i = 0; i < ctx.impostorObjects.length; i++) {
        const imp = ctx.impostorObjects[i];
        if (!imp || !imp.worldPosition) continue;
        impostorSelections.push({
          id: String(imp.id || i),
          selection: selectImpostorViews(grid, imp.worldPosition, camWorld),
        });
      }
    }

    if (!ctrl) {
      return impostorSelections.length > 0 ? { impostorSelections, controller: null } : null;
    }

    const syncReport = ctrl.evictOutOfRange(camWorld, camFwd);
    const streamPromise = ctrl.update(camWorld, camFwd);
    if (streamPromise && typeof streamPromise.catch === "function") streamPromise.catch(() => {});

    if (grid) {
      const cells = ctrl.getResidentCells();
      for (let i = 0; i < cells.length; i++) {
        const entry = cells[i];
        if (entry.tier === "impostor") {
          impostorSelections.push({
            id: entry.key,
            selection: selectImpostorViews(grid, entry.cell.center, camWorld),
          });
        }
      }
    }

    return {
      controller: ctrl,
      plan: syncReport.plan,
      fullCells: syncReport.fullCells,
      hlodCells: syncReport.hlodCells,
      impostorCells: syncReport.impostorCells,
      culledCells: syncReport.culledCells,
      evicted: syncReport.evicted,
      tierChanged: syncReport.tierChanged,
      impostorSelections,
      streamPromise,
      stats: ctrl.stats(),
    };
  }

  function rebaseFrame(ctx: any = {}): any {
    const foApi = (window as any).__gosx_scene3d_floating_origin_api;
    if (foApi && typeof foApi.rebaseFrame === "function") {
      return foApi.rebaseFrame(ctx);
    }
    if (ctx && ctx.dispose === true) {
      disposeOwner(ctx.owner);
      return { active: false, worldStream: null };
    }
    const rawCam = ctx?.cameraPosition ?? ctx?.camera?.position ?? ctx?.camera ?? [0, 0, 0];
    const camWorld: [number, number, number] = Array.isArray(rawCam)
      ? [finiteNum(rawCam[0], 0), finiteNum(rawCam[1], 0), finiteNum(rawCam[2], 0)]
      : [finiteNum(rawCam.x, 0), finiteNum(rawCam.y, 0), finiteNum(rawCam.z, 0)];
    const rawFwd = ctx?.cameraForward ?? ctx?.camera?.forward ?? [0, 0, -1];
    const camFwd: [number, number, number] = [finiteNum(rawFwd[0], 0), finiteNum(rawFwd[1], 0), finiteNum(rawFwd[2], -1)];
    return {
      active: true,
      cameraWorld: camWorld,
      worldStream: stepFrame(ctx, null, camWorld, camFwd),
    };
  }

  (window as any).__gosx_scene3d_world_stream_api = {
    MANIFEST_MAGIC,
    SCHEMA_VERSION,
    WGSL_IMPOSTOR_HELPERS,
    decodeBinaryManifest,
    octahedralEncode,
    octahedralDecode,
    quantizeOctahedralUV,
    dequantizeOctahedralUV,
    createOctahedralGrid,
    selectImpostorViews,
    createWorldStreamController,
    createLazyWorldStreamController,
    stepFrame,
    disposeOwner,
    rebaseFrame,
  };
})();
