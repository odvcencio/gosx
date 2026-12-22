// 64-bit floating-origin rebasing, cell-relative offset packing, and
// sub-millimeter camera-local matrix construction for 16 km+ worlds.
// Exposed via window.__gosx_scene3d_floating_origin_api.

interface FloatingOriginConfigInput {
  cellSize?: number;
  shiftThreshold?: number;
  hysteresis?: number;
  snapToCell?: boolean;
  snapStep?: number;
}

interface FloatingOriginConfigResolved {
  cellSize: number;
  shiftThreshold: number;
  hysteresis: number;
  snapToCell: boolean;
  snapStep: number;
}

interface CellRelativePosition {
  cell: [number, number, number];
  offset: [number, number, number];
}

interface CellOffsetPackInput {
  position?: readonly [number, number, number];
  cellRelative?: CellRelativePosition;
  flags?: number;
  radius?: number;
}

interface CellOffsetRecord {
  cell: [number, number, number];
  flags: number;
  offset: [number, number, number];
  radius: number;
}

interface FloatingOriginCameraInput {
  position: readonly [number, number, number];
  rotation?: readonly [number, number, number];
}

interface ShadowCascadeMatrixInput {
  lightDir: readonly [number, number, number];
  cameraPosition: readonly [number, number, number];
  cameraRotation?: readonly [number, number, number];
  fov?: number;
  aspect?: number;
  cascadeNear: number;
  cascadeFar: number;
  shadowSize?: number;
  sceneCenterWorld?: readonly [number, number, number];
  sceneRadius?: number;
  webgpuDepth?: boolean;
}

interface FloatingOriginShiftResult {
  shifted: boolean;
  delta: [number, number, number];
  origin: [number, number, number];
  originCell: [number, number, number];
  originOffset: [number, number, number];
  cameraLocal: [number, number, number];
  shiftCount: number;
  rebaseEpoch: number;
}

interface FloatingOriginSnapshot {
  config: FloatingOriginConfigResolved;
  origin: [number, number, number];
  originCell: [number, number, number];
  originOffset: [number, number, number];
  cameraWorld: [number, number, number];
  cameraLocal: [number, number, number];
  shiftCount: number;
  rebaseEpoch: number;
  lastShiftDelta: [number, number, number];
}

interface FloatingOriginController {
  update: (cameraWorld: readonly [number, number, number]) => FloatingOriginShiftResult;
  setOrigin: (origin: readonly [number, number, number]) => void;
  getState: () => FloatingOriginSnapshot;
  getRebaseEpoch: () => number;
  getRebaseSignal: () => AbortSignal | undefined;
  rebasePoint: (worldPos: readonly [number, number, number], out?: Float32Array) => Float32Array;
  rebasePoint64: (worldPos: readonly [number, number, number]) => [number, number, number];
  rebaseCellPosition: (pos: CellRelativePosition, out?: Float32Array) => Float32Array;
  rebaseCellPositions: (positions: readonly CellRelativePosition[], out: Float32Array, outOffset?: number) => number;
  computeLocalModelMatrix: (
    worldPos: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    scale?: readonly [number, number, number],
    out?: Float32Array
  ) => Float32Array;
  computeCameraRelativeModelMatrix: (
    worldPos: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    scale?: readonly [number, number, number],
    out?: Float32Array
  ) => Float32Array;
  computeLocalViewMatrix: (camera: FloatingOriginCameraInput, out?: Float32Array) => Float32Array;
  computeCameraRelativeViewMatrix: (rotation?: readonly [number, number, number], out?: Float32Array) => Float32Array;
  computeLocalShadowCascadeMatrix: (opts: ShadowCascadeMatrixInput, out?: Float32Array) => Float32Array;
}

interface FloatingOriginRebaseObjectInput {
  id?: string;
  worldPosition?: readonly [number, number, number];
  cellRelative?: CellRelativePosition;
  rotation?: readonly [number, number, number];
  scale?: readonly [number, number, number];
  modelMatrix?: Float32Array;
  cameraRelativeMatrix?: Float32Array;
  matrix?: Float32Array;
  boundingRadius?: number;
}

interface FloatingOriginRebaseCascadeInput {
  lightDir: readonly [number, number, number];
  cameraPosition?: readonly [number, number, number];
  cameraRotation?: readonly [number, number, number];
  fov?: number;
  aspect?: number;
  cascadeNear: number;
  cascadeFar: number;
  shadowSize?: number;
  sceneCenterWorld?: readonly [number, number, number];
  sceneRadius?: number;
  webgpuDepth?: boolean;
}

interface FloatingOriginRebaseFrameContext {
  owner?: object;
  controller?: FloatingOriginController;
  originConfig?: FloatingOriginConfigInput;
  floatingOrigin?: FloatingOriginConfigInput;
  config?: FloatingOriginConfigInput;
  cameraPosition?: readonly [number, number, number] | { x?: number; y?: number; z?: number };
  camera?: { position?: readonly [number, number, number] | { x?: number; y?: number; z?: number }; rotation?: readonly [number, number, number]; forward?: readonly [number, number, number]; x?: number; y?: number; z?: number };
  cameraRotation?: readonly [number, number, number];
  cameraForward?: readonly [number, number, number];
  objects?: FloatingOriginRebaseObjectInput[];
  instances?: FloatingOriginRebaseObjectInput[];
  cellOffsetRecords?: CellOffsetPackInput[];
  shadowCascades?: FloatingOriginRebaseCascadeInput[];
  worldStream?: any;
  manifest?: any;
  worldStreamOptions?: Record<string, any>;
  impostorGrid?: any;
  impostorObjects?: Array<{ id?: string; worldPosition: readonly [number, number, number]; boundingRadius?: number }>;
  dispose?: boolean;
}

interface FloatingOriginRebasedObjectResult {
  id: string;
  localPosition: [number, number, number];
  cameraRelativePosition: [number, number, number];
  modelMatrix: Float32Array;
  cameraRelativeMatrix: Float32Array;
}

interface FloatingOriginRebaseFrameResult {
  active: boolean;
  shifted: boolean;
  delta: [number, number, number];
  origin: [number, number, number];
  originCell: [number, number, number];
  originOffset: [number, number, number];
  cameraWorld: [number, number, number];
  cameraLocal: [number, number, number];
  shiftCount: number;
  rebaseEpoch: number;
  localViewMatrix: Float32Array;
  cameraRelativeViewMatrix: Float32Array;
  rebasedObjects: FloatingOriginRebasedObjectResult[];
  rebasedInstances: FloatingOriginRebasedObjectResult[];
  packedCellOffsets: ArrayBuffer | null;
  shadowMatrices: Float32Array[];
  worldStream: any;
  controller: FloatingOriginController | null;
}

(function () {
  const DEFAULT_CELL_SIZE = 512.0;
  const DEFAULT_SHIFT_THRESHOLD = 1024.0;
  const DEFAULT_HYSTERESIS = 128.0;
  const CELL_OFFSET_RECORD_BYTES = 32;
  const INT32_MIN = -2147483648;
  const INT32_MAX = 2147483647;

  const WGSL_FLOATING_ORIGIN_HELPERS = [
    "struct CellOffsetRecord {",
    "    cell: vec3i,",
    "    flags: u32,",
    "    offset: vec3f,",
    "    radius: f32,",
    "};",
    "struct FloatingOriginUniforms {",
    "    originCell: vec3i,",
    "    cellSize: f32,",
    "    originOffset: vec3f,",
    "    pad0: f32,",
    "    cameraLocal: vec3f,",
    "    pad1: f32,",
    "};",
    "fn rebaseCellOffset(rec: CellOffsetRecord, origin: FloatingOriginUniforms) -> vec3f {",
    "    let cellDiff = vec3f(rec.cell - origin.originCell);",
    "    return cellDiff * origin.cellSize + (rec.offset - origin.originOffset);",
    "}",
    "fn rebaseCameraRelative(rec: CellOffsetRecord, origin: FloatingOriginUniforms) -> vec3f {",
    "    return rebaseCellOffset(rec, origin) - origin.cameraLocal;",
    "}",
  ].join("\n");

  function finiteNum(v: unknown, fallback: number): number {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function normalizeConfig(cfg?: FloatingOriginConfigInput): FloatingOriginConfigResolved {
    const c = cfg || {};
    const cellSize = finiteNum(c.cellSize, DEFAULT_CELL_SIZE);
    const resolvedCellSize = cellSize > 0 ? cellSize : DEFAULT_CELL_SIZE;
    const shiftRaw = finiteNum(c.shiftThreshold, DEFAULT_SHIFT_THRESHOLD);
    const shiftThreshold = shiftRaw >= 0 ? shiftRaw : DEFAULT_SHIFT_THRESHOLD;
    const hystRaw = finiteNum(c.hysteresis, DEFAULT_HYSTERESIS);
    const hysteresis = hystRaw >= 0 ? hystRaw : DEFAULT_HYSTERESIS;
    const snapToCell = c.snapToCell === undefined ? true : Boolean(c.snapToCell);
    let snapStep = finiteNum(c.snapStep, snapToCell ? resolvedCellSize : 0);
    if (snapStep < 0) snapStep = 0;
    if (snapToCell && snapStep === 0) snapStep = resolvedCellSize;
    return {
      cellSize: resolvedCellSize,
      shiftThreshold,
      hysteresis,
      snapToCell,
      snapStep,
    };
  }

  function packCellRelative(worldPos: readonly [number, number, number], cellSize?: number): CellRelativePosition {
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    const cell: [number, number, number] = [0, 0, 0];
    const offset: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const v = worldPos[i]!;
      if (!Number.isFinite(v)) {
        throw new Error("floating-origin: position components must be finite numbers");
      }
      const ci = Math.floor(v / step);
      if (ci < INT32_MIN || ci > INT32_MAX) {
        throw new Error("floating-origin: position cell index is outside int32 range");
      }
      cell[i] = ci;
      offset[i] = Math.fround(v - ci * step);
    }
    return { cell, offset };
  }

  function unpackCellRelative(pos: CellRelativePosition, cellSize?: number): [number, number, number] {
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    return [
      pos.cell[0] * step + pos.offset[0],
      pos.cell[1] * step + pos.offset[1],
      pos.cell[2] * step + pos.offset[2],
    ];
  }

  function rebaseCellRelative(
    pos: CellRelativePosition,
    originCell: readonly [number, number, number],
    originOffset: readonly [number, number, number],
    cellSize?: number
  ): [number, number, number] {
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    return [
      Math.fround((pos.cell[0] - originCell[0]) * step + (pos.offset[0] - originOffset[0])),
      Math.fround((pos.cell[1] - originCell[1]) * step + (pos.offset[1] - originOffset[1])),
      Math.fround((pos.cell[2] - originCell[2]) * step + (pos.offset[2] - originOffset[2])),
    ];
  }

  function rebaseCellPositionsInto(
    positions: readonly CellRelativePosition[],
    originCell: readonly [number, number, number],
    originOffset: readonly [number, number, number],
    cellSize: number,
    out: Float32Array,
    outOffset = 0
  ): number {
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    for (let i = 0; i < positions.length; i++) {
      const pos = positions[i];
      const dst = outOffset + i * 3;
      out[dst] = Math.fround((pos.cell[0] - originCell[0]) * step + (pos.offset[0] - originOffset[0]));
      out[dst + 1] = Math.fround((pos.cell[1] - originCell[1]) * step + (pos.offset[1] - originOffset[1]));
      out[dst + 2] = Math.fround((pos.cell[2] - originCell[2]) * step + (pos.offset[2] - originOffset[2]));
    }
    return positions.length;
  }

  function rebaseCellOffsetBufferInto(
    records: DataView,
    originCell: readonly [number, number, number],
    originOffset: readonly [number, number, number],
    cellSize: number,
    out: Float32Array,
    outOffset = 0
  ): number {
    if (records.byteLength % CELL_OFFSET_RECORD_BYTES !== 0) {
      throw new Error("floating-origin: buffer length must be a multiple of 32 bytes");
    }
    const count = records.byteLength / CELL_OFFSET_RECORD_BYTES;
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    for (let i = 0; i < count; i++) {
      const src = i * CELL_OFFSET_RECORD_BYTES;
      const dst = outOffset + i * 3;
      out[dst] = Math.fround((records.getInt32(src, true) - originCell[0]) * step + (records.getFloat32(src + 16, true) - originOffset[0]));
      out[dst + 1] = Math.fround((records.getInt32(src + 4, true) - originCell[1]) * step + (records.getFloat32(src + 20, true) - originOffset[1]));
      out[dst + 2] = Math.fround((records.getInt32(src + 8, true) - originCell[2]) * step + (records.getFloat32(src + 24, true) - originOffset[2]));
    }
    return count;
  }

  function packCellOffsetBuffer(records: CellOffsetPackInput[], cellSize?: number): ArrayBuffer {
    const cs = finiteNum(cellSize, DEFAULT_CELL_SIZE);
    const step = cs > 0 ? cs : DEFAULT_CELL_SIZE;
    const buf = new ArrayBuffer(records.length * CELL_OFFSET_RECORD_BYTES);
    const view = new DataView(buf);
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const cr = rec.cellRelative
        ? rec.cellRelative
        : packCellRelative(rec.position || [0, 0, 0], step);
      for (let axis = 0; axis < 3; axis++) {
        if (!Number.isInteger(cr.cell[axis]) || cr.cell[axis]! < INT32_MIN || cr.cell[axis]! > INT32_MAX) {
          throw new Error("floating-origin: cell index must be an int32 integer");
        }
        if (!Number.isFinite(Math.fround(cr.offset[axis]!))) {
          throw new Error("floating-origin: cell-relative offsets must be finite numbers");
        }
      }
      const base = i * CELL_OFFSET_RECORD_BYTES;
      view.setInt32(base + 0, cr.cell[0] | 0, true);
      view.setInt32(base + 4, cr.cell[1] | 0, true);
      view.setInt32(base + 8, cr.cell[2] | 0, true);
      view.setUint32(base + 12, (rec.flags || 0) >>> 0, true);
      view.setFloat32(base + 16, cr.offset[0], true);
      view.setFloat32(base + 20, cr.offset[1], true);
      view.setFloat32(base + 24, cr.offset[2], true);
      view.setFloat32(base + 28, finiteNum(rec.radius, 0), true);
    }
    return buf;
  }

  function unpackCellOffsetBuffer(buf: ArrayBuffer | Uint8Array): CellOffsetRecord[] {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (bytes.byteLength % CELL_OFFSET_RECORD_BYTES !== 0) {
      throw new Error("floating-origin: buffer length must be a multiple of 32 bytes");
    }
    const count = bytes.byteLength / CELL_OFFSET_RECORD_BYTES;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out: CellOffsetRecord[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const base = i * CELL_OFFSET_RECORD_BYTES;
      out[i] = {
        cell: [
          view.getInt32(base + 0, true),
          view.getInt32(base + 4, true),
          view.getInt32(base + 8, true),
        ],
        flags: view.getUint32(base + 12, true),
        offset: [
          view.getFloat32(base + 16, true),
          view.getFloat32(base + 20, true),
          view.getFloat32(base + 24, true),
        ],
        radius: view.getFloat32(base + 28, true),
      };
    }
    return out;
  }

  function eulerModelMatrixInto(
    out: Float32Array,
    lx: number,
    ly: number,
    lz: number,
    rx: number,
    ry: number,
    rz: number,
    sxScale: number,
    syScale: number,
    szScale: number
  ): Float32Array {
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);

    const r00 = cy * cz;
    const r10 = cy * sz;
    const r20 = -sy;

    const r01 = sx * sy * cz - cx * sz;
    const r11 = sx * sy * sz + cx * cz;
    const r21 = sx * cy;

    const r02 = cx * sy * cz + sx * sz;
    const r12 = cx * sy * sz - sx * cz;
    const r22 = cx * cy;

    out[0] = r00 * sxScale; out[1] = r10 * sxScale; out[2] = r20 * sxScale; out[3] = 0;
    out[4] = r01 * syScale; out[5] = r11 * syScale; out[6] = r21 * syScale; out[7] = 0;
    out[8] = r02 * szScale; out[9] = r12 * szScale; out[10] = r22 * szScale; out[11] = 0;
    out[12] = lx; out[13] = ly; out[14] = lz; out[15] = 1;
    return out;
  }

  function viewMatrixInto(
    out: Float32Array,
    camLocalX: number,
    camLocalY: number,
    camLocalZ: number,
    rx: number,
    ry: number,
    rz: number
  ): Float32Array {
    const tx = -camLocalX;
    const ty = -camLocalY;
    const tz = -camLocalZ;

    const sx = Math.sin(-rx), cx = Math.cos(-rx);
    const sy = Math.sin(-ry), cy = Math.cos(-ry);
    const sz = Math.sin(-rz), cz = Math.cos(-rz);

    const r00 = cy * cz;
    const r01 = -cy * sz;
    const r02 = sy;

    const r10 = cx * sz + sx * sy * cz;
    const r11 = cx * cz - sx * sy * sz;
    const r12 = -sx * cy;

    const r20 = sx * sz - cx * sy * cz;
    const r21 = sx * cz + cx * sy * sz;
    const r22 = cx * cy;

    const d0 = r00 * tx + r01 * ty + r02 * tz;
    const d1 = r10 * tx + r11 * ty + r12 * tz;
    const d2 = r20 * tx + r21 * ty + r22 * tz;

    out[0] = r00; out[1] = r10; out[2] = r20; out[3] = 0;
    out[4] = r01; out[5] = r11; out[6] = r21; out[7] = 0;
    out[8] = r02; out[9] = r12; out[10] = r22; out[11] = 0;
    out[12] = d0; out[13] = d1; out[14] = d2; out[15] = 1;
    return out;
  }

  function rotateLocalForward(rx: number, ry: number, rz: number): [number, number, number] {
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    const x0 = -(sy * cx);
    const y0 = sx;
    const z0 = -(cy * cx);
    return [cz * x0 - sz * y0, sz * x0 + cz * y0, z0];
  }

  function shadowSubFrustumSphere(near: number, far: number, tanX: number, tanY: number): { distance: number; radius: number } {
    const k2 = tanX * tanX + tanY * tanY;
    const sum = far + near;
    if (far - near <= 0) {
      return { distance: near, radius: Math.max(0.01, near * Math.sqrt(k2)) };
    }
    let c = 0.5 * sum + 0.5 * sum * k2;
    if (c > far) c = far;
    else if (c < near) c = near;
    const dn = c - near;
    const df = far - c;
    const r2Near = dn * dn + near * near * k2;
    const r2Far = df * df + far * far * k2;
    return { distance: c, radius: Math.sqrt(Math.max(r2Near, r2Far)) };
  }

  function createFloatingOriginState(cfg?: FloatingOriginConfigInput): FloatingOriginController {
    const config = normalizeConfig(cfg);
    let origin: [number, number, number] = [0, 0, 0];
    let originCell: [number, number, number] = [0, 0, 0];
    let originOffset: [number, number, number] = [0, 0, 0];
    let cameraWorld: [number, number, number] = [0, 0, 0];
    let cameraLocal: [number, number, number] = [0, 0, 0];
    let shiftCount = 0;
    let rebaseEpoch = 0;
    let rebaseAbort: AbortController | null = typeof AbortController === "function" ? new AbortController() : null;
    let lastShiftDelta: [number, number, number] = [0, 0, 0];
    let initialized = false;

    function advanceRebaseEpoch(): void {
      rebaseEpoch++;
      const prev = rebaseAbort;
      rebaseAbort = typeof AbortController === "function" ? new AbortController() : null;
      if (prev && !prev.signal.aborted) {
        prev.abort();
      }
    }

    function setOriginInternal(next: readonly [number, number, number]): void {
      origin = [
        finiteNum(next[0], 0),
        finiteNum(next[1], 0),
        finiteNum(next[2], 0),
      ];
      const packed = packCellRelative(origin, config.cellSize);
      originCell = packed.cell;
      originOffset = packed.offset;
      cameraLocal = [
        cameraWorld[0] - origin[0],
        cameraWorld[1] - origin[1],
        cameraWorld[2] - origin[2],
      ];
      initialized = true;
    }

    function setOrigin(next: readonly [number, number, number]): void {
      const nx = finiteNum(next[0], 0);
      const ny = finiteNum(next[1], 0);
      const nz = finiteNum(next[2], 0);
      const changed = initialized
        ? (nx !== origin[0] || ny !== origin[1] || nz !== origin[2])
        : (nx !== 0 || ny !== 0 || nz !== 0);
      setOriginInternal([nx, ny, nz]);
      if (changed) {
        advanceRebaseEpoch();
      }
    }

    function computeRebasedOrigin(cam: readonly [number, number, number]): [number, number, number] {
      if (config.snapToCell) {
        const cs = config.cellSize;
        return [
          Math.round(cam[0] / cs) * cs,
          Math.round(cam[1] / cs) * cs,
          Math.round(cam[2] / cs) * cs,
        ];
      }
      if (config.snapStep > 0) {
        const step = config.snapStep;
        return [
          Math.round(cam[0] / step) * step,
          Math.round(cam[1] / step) * step,
          Math.round(cam[2] / step) * step,
        ];
      }
      return [cam[0], cam[1], cam[2]];
    }

    function update(nextCamWorld: readonly [number, number, number]): FloatingOriginShiftResult {
      cameraWorld = [
        finiteNum(nextCamWorld[0], 0),
        finiteNum(nextCamWorld[1], 0),
        finiteNum(nextCamWorld[2], 0),
      ];
      const trigger = config.shiftThreshold + config.hysteresis;
      const dx = Math.abs(cameraWorld[0] - origin[0]);
      const dy = Math.abs(cameraWorld[1] - origin[1]);
      const dz = Math.abs(cameraWorld[2] - origin[2]);
      const maxAxis = Math.max(dx, dy, dz);

      let shifted = false;
      let delta: [number, number, number] = [0, 0, 0];

      if (!initialized || maxAxis > trigger) {
        const nextOrigin = computeRebasedOrigin(cameraWorld);
        delta = [
          nextOrigin[0] - origin[0],
          nextOrigin[1] - origin[1],
          nextOrigin[2] - origin[2],
        ];
        const wasInit = initialized;
        setOriginInternal(nextOrigin);
        if (wasInit || delta[0] !== 0 || delta[1] !== 0 || delta[2] !== 0) {
          shiftCount++;
          lastShiftDelta = delta;
          shifted = true;
          advanceRebaseEpoch();
        }
      }

      cameraLocal = [
        cameraWorld[0] - origin[0],
        cameraWorld[1] - origin[1],
        cameraWorld[2] - origin[2],
      ];

      return {
        shifted,
        delta,
        origin: [origin[0], origin[1], origin[2]],
        originCell: [originCell[0], originCell[1], originCell[2]],
        originOffset: [originOffset[0], originOffset[1], originOffset[2]],
        cameraLocal: [cameraLocal[0], cameraLocal[1], cameraLocal[2]],
        shiftCount,
        rebaseEpoch,
      };
    }

    function rebasePoint64(worldPos: readonly [number, number, number]): [number, number, number] {
      return [
        finiteNum(worldPos[0], 0) - origin[0],
        finiteNum(worldPos[1], 0) - origin[1],
        finiteNum(worldPos[2], 0) - origin[2],
      ];
    }

    function rebasePoint(worldPos: readonly [number, number, number], out?: Float32Array): Float32Array {
      const target = out || new Float32Array(3);
      target[0] = finiteNum(worldPos[0], 0) - origin[0];
      target[1] = finiteNum(worldPos[1], 0) - origin[1];
      target[2] = finiteNum(worldPos[2], 0) - origin[2];
      return target;
    }

    function rebaseCellPosition(pos: CellRelativePosition, out?: Float32Array): Float32Array {
      const target = out || new Float32Array(3);
      const r = rebaseCellRelative(pos, originCell, originOffset, config.cellSize);
      target[0] = r[0];
      target[1] = r[1];
      target[2] = r[2];
      return target;
    }

    function rebaseCellPositions(positions: readonly CellRelativePosition[], out: Float32Array, outOffset = 0): number {
      return rebaseCellPositionsInto(positions, originCell, originOffset, config.cellSize, out, outOffset);
    }

    function resolvedScaleAxis(v: number | undefined): number {
      const n = finiteNum(v, 1);
      return n === 0 ? 1 : n;
    }

    function computeLocalModelMatrix(
      worldPos: readonly [number, number, number],
      rotation?: readonly [number, number, number],
      scale?: readonly [number, number, number],
      out?: Float32Array
    ): Float32Array {
      const target = out || new Float32Array(16);
      const rot = rotation || [0, 0, 0];
      const sc = scale || [1, 1, 1];
      return eulerModelMatrixInto(
        target,
        finiteNum(worldPos[0], 0) - origin[0],
        finiteNum(worldPos[1], 0) - origin[1],
        finiteNum(worldPos[2], 0) - origin[2],
        finiteNum(rot[0], 0),
        finiteNum(rot[1], 0),
        finiteNum(rot[2], 0),
        resolvedScaleAxis(sc[0]),
        resolvedScaleAxis(sc[1]),
        resolvedScaleAxis(sc[2])
      );
    }

    function computeCameraRelativeModelMatrix(
      worldPos: readonly [number, number, number],
      rotation?: readonly [number, number, number],
      scale?: readonly [number, number, number],
      out?: Float32Array
    ): Float32Array {
      const target = out || new Float32Array(16);
      const rot = rotation || [0, 0, 0];
      const sc = scale || [1, 1, 1];
      return eulerModelMatrixInto(
        target,
        finiteNum(worldPos[0], 0) - cameraWorld[0],
        finiteNum(worldPos[1], 0) - cameraWorld[1],
        finiteNum(worldPos[2], 0) - cameraWorld[2],
        finiteNum(rot[0], 0),
        finiteNum(rot[1], 0),
        finiteNum(rot[2], 0),
        resolvedScaleAxis(sc[0]),
        resolvedScaleAxis(sc[1]),
        resolvedScaleAxis(sc[2])
      );
    }

    function computeLocalViewMatrix(camera: FloatingOriginCameraInput, out?: Float32Array): Float32Array {
      const target = out || new Float32Array(16);
      const rot = camera.rotation || [0, 0, 0];
      return viewMatrixInto(
        target,
        finiteNum(camera.position[0], 0) - origin[0],
        finiteNum(camera.position[1], 0) - origin[1],
        finiteNum(camera.position[2], 0) - origin[2],
        finiteNum(rot[0], 0),
        finiteNum(rot[1], 0),
        finiteNum(rot[2], 0)
      );
    }

    function computeCameraRelativeViewMatrix(rotation?: readonly [number, number, number], out?: Float32Array): Float32Array {
      const target = out || new Float32Array(16);
      const rot = rotation || [0, 0, 0];
      return viewMatrixInto(
        target,
        0,
        0,
        0,
        finiteNum(rot[0], 0),
        finiteNum(rot[1], 0),
        finiteNum(rot[2], 0)
      );
    }

    function computeLocalShadowCascadeMatrix(opts: ShadowCascadeMatrixInput, out?: Float32Array): Float32Array {
      const target = out || new Float32Array(16);
      const shadowSize = Math.max(1, Math.floor(finiteNum(opts.shadowSize, 1024)));
      const fovRaw = finiteNum(opts.fov, 60);
      const fov = fovRaw > 0 && fovRaw < 180 ? fovRaw : 60;
      const aspectRaw = finiteNum(opts.aspect, 1);
      const aspect = aspectRaw > 0 ? aspectRaw : 1;
      const near = Math.max(0.01, finiteNum(opts.cascadeNear, 0.1));
      const far = Math.max(near + 0.01, finiteNum(opts.cascadeFar, 64));

      // Light basis in float64.
      let fx = finiteNum(opts.lightDir[0], 0);
      let fy = finiteNum(opts.lightDir[1], -1);
      let fz = finiteNum(opts.lightDir[2], 0);
      const fLen = Math.hypot(fx, fy, fz);
      if (fLen < 1e-6) {
        fx = 0; fy = -1; fz = 0;
      } else {
        fx /= fLen; fy /= fLen; fz /= fLen;
      }
      let uy = 1;
      let uz = 0;
      if (Math.abs(fy) > 0.99) {
        uy = 0;
        uz = 1;
      }
      let rx = fy * uz - fz * uy;
      let ry = fz * 0 - fx * uz;
      let rz = fx * uy - fy * 0;
      const rLen = Math.hypot(rx, ry, rz) || 1;
      rx /= rLen; ry /= rLen; rz /= rLen;
      const upx = ry * fz - rz * fy;
      const upy = rz * fx - rx * fz;
      const upz = rx * fy - ry * fx;

      const camRot = opts.cameraRotation || [0, 0, 0];
      const camFwd = rotateLocalForward(
        finiteNum(camRot[0], 0),
        finiteNum(camRot[1], 0),
        finiteNum(camRot[2], 0)
      );
      const tanY = Math.tan((fov * Math.PI) / 360.0);
      const tanX = tanY * aspect;
      const sphere = shadowSubFrustumSphere(near, far, tanX, tanY);

      const camPosX = finiteNum(opts.cameraPosition[0], 0);
      const camPosY = finiteNum(opts.cameraPosition[1], 0);
      const camPosZ = finiteNum(opts.cameraPosition[2], 0);

      const worldCenterX = camPosX + camFwd[0] * sphere.distance;
      const worldCenterY = camPosY + camFwd[1] * sphere.distance;
      const worldCenterZ = camPosZ + camFwd[2] * sphere.distance;

      const radius = (sphere.radius * shadowSize) / Math.max(1, shadowSize - 2);
      const texel = (2.0 * radius) / Math.max(1, shadowSize);

      const cr = rx * worldCenterX + ry * worldCenterY + rz * worldCenterZ;
      const cu = upx * worldCenterX + upy * worldCenterY + upz * worldCenterZ;
      const dr = Math.round(cr / texel) * texel - cr;
      const du = Math.round(cu / texel) * texel - cu;

      const snappedWorldX = worldCenterX + rx * dr + upx * du;
      const snappedWorldY = worldCenterY + ry * dr + upy * du;
      const snappedWorldZ = worldCenterZ + rz * dr + upz * du;

      // Subtract origin in float64 before computing eye/view/proj.
      const cx = snappedWorldX - origin[0];
      const cy = snappedWorldY - origin[1];
      const cz = snappedWorldZ - origin[2];

      const sc = opts.sceneCenterWorld || [camPosX, camPosY, camPosZ];
      const scx = finiteNum(sc[0], 0) - origin[0];
      const scy = finiteNum(sc[1], 0) - origin[1];
      const scz = finiteNum(sc[2], 0) - origin[2];
      const sceneRadius = Math.max(0, finiteNum(opts.sceneRadius, 0));

      const gap = Math.hypot(cx - scx, cy - scy, cz - scz);
      const back = Math.max(radius, gap + sceneRadius) + radius * 0.05;
      const depth = back + radius;

      const ex = cx - fx * back;
      const ey = cy - fy * back;
      const ez = cz - fz * back;

      const vtx = -(rx * ex + ry * ey + rz * ez);
      const vty = -(upx * ex + upy * ey + upz * ez);
      const vtz = fx * ex + fy * ey + fz * ez;

      const invR = 1.0 / radius;
      const webgpuDepth = opts.webgpuDepth === undefined ? true : Boolean(opts.webgpuDepth);
      const p22 = webgpuDepth ? -1.0 / depth : -2.0 / depth;
      const p32 = webgpuDepth ? 0.0 : -1.0;

      // Multiply diag/ortho proj * view in float64 directly into Float32Array.
      target[0] = invR * rx;
      target[1] = invR * upx;
      target[2] = p22 * -fx;
      target[3] = 0;

      target[4] = invR * ry;
      target[5] = invR * upy;
      target[6] = p22 * -fy;
      target[7] = 0;

      target[8] = invR * rz;
      target[9] = invR * upz;
      target[10] = p22 * -fz;
      target[11] = 0;

      target[12] = invR * vtx;
      target[13] = invR * vty;
      target[14] = p22 * vtz + p32;
      target[15] = 1;

      return target;
    }

    function getState(): FloatingOriginSnapshot {
      return {
        config: { ...config },
        origin: [origin[0], origin[1], origin[2]],
        originCell: [originCell[0], originCell[1], originCell[2]],
        originOffset: [originOffset[0], originOffset[1], originOffset[2]],
        cameraWorld: [cameraWorld[0], cameraWorld[1], cameraWorld[2]],
        cameraLocal: [cameraLocal[0], cameraLocal[1], cameraLocal[2]],
        shiftCount,
        rebaseEpoch,
        lastShiftDelta: [lastShiftDelta[0], lastShiftDelta[1], lastShiftDelta[2]],
      };
    }

    function getRebaseEpoch(): number {
      return rebaseEpoch;
    }

    function getRebaseSignal(): AbortSignal | undefined {
      return rebaseAbort ? rebaseAbort.signal : undefined;
    }

    return {
      update,
      setOrigin,
      getState,
      getRebaseEpoch,
      getRebaseSignal,
      rebasePoint,
      rebasePoint64,
      rebaseCellPosition,
      rebaseCellPositions,
      computeLocalModelMatrix,
      computeCameraRelativeModelMatrix,
      computeLocalViewMatrix,
      computeCameraRelativeViewMatrix,
      computeLocalShadowCascadeMatrix,
    };
  }

  const ownerControllers = new WeakMap<object, FloatingOriginController>();
  let defaultOwnerController: FloatingOriginController | null = null;

  function resolveVec3(v: unknown, fallback: readonly [number, number, number]): [number, number, number] {
    if (Array.isArray(v)) {
      return [finiteNum(v[0], fallback[0]), finiteNum(v[1], fallback[1]), finiteNum(v[2], fallback[2])];
    }
    if (v && typeof v === "object") {
      const o = v as { x?: unknown; y?: unknown; z?: unknown };
      return [finiteNum(o.x, fallback[0]), finiteNum(o.y, fallback[1]), finiteNum(o.z, fallback[2])];
    }
    return [fallback[0], fallback[1], fallback[2]];
  }

  function rebaseObjectList(
    ctrl: FloatingOriginController,
    camWorld: readonly [number, number, number],
    cellSize: number,
    list?: FloatingOriginRebaseObjectInput[]
  ): FloatingOriginRebasedObjectResult[] {
    if (!Array.isArray(list) || list.length === 0) return [];
    const out: FloatingOriginRebasedObjectResult[] = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const item = list[i] || {};
      const worldPos: [number, number, number] = item.cellRelative
        ? unpackCellRelative(item.cellRelative, cellSize)
        : resolveVec3(item.worldPosition, [0, 0, 0]);
      const localPos = ctrl.rebasePoint64(worldPos);
      const camRelPos: [number, number, number] = [
        Math.fround(worldPos[0] - camWorld[0]),
        Math.fround(worldPos[1] - camWorld[1]),
        Math.fround(worldPos[2] - camWorld[2]),
      ];
      const modelMatrix = ctrl.computeLocalModelMatrix(worldPos, item.rotation, item.scale, item.modelMatrix);
      const cameraRelativeMatrix = ctrl.computeCameraRelativeModelMatrix(
        worldPos,
        item.rotation,
        item.scale,
        item.cameraRelativeMatrix || item.matrix
      );
      out[i] = {
        id: String(item.id || i),
        localPosition: [Math.fround(localPos[0]), Math.fround(localPos[1]), Math.fround(localPos[2])],
        cameraRelativePosition: camRelPos,
        modelMatrix,
        cameraRelativeMatrix,
      };
    }
    return out;
  }

  function rebaseFrame(ctx: FloatingOriginRebaseFrameContext = {}): FloatingOriginRebaseFrameResult {
    const wsApi = (window as any).__gosx_scene3d_world_stream_api;
    if (ctx.dispose === true) {
      if (ctx.owner) ownerControllers.delete(ctx.owner);
      else defaultOwnerController = null;
      if (wsApi && typeof wsApi.disposeOwner === "function") {
        wsApi.disposeOwner(ctx.owner);
      }
      return {
        active: false,
        shifted: false,
        delta: [0, 0, 0],
        origin: [0, 0, 0],
        originCell: [0, 0, 0],
        originOffset: [0, 0, 0],
        cameraWorld: [0, 0, 0],
        cameraLocal: [0, 0, 0],
        shiftCount: 0,
        rebaseEpoch: 0,
        localViewMatrix: new Float32Array(16),
        cameraRelativeViewMatrix: new Float32Array(16),
        rebasedObjects: [],
        rebasedInstances: [],
        packedCellOffsets: null,
        shadowMatrices: [],
        worldStream: null,
        controller: null,
      };
    }

    let ctrl = ctx.controller || null;
    if (!ctrl) {
      if (ctx.owner) {
        ctrl = ownerControllers.get(ctx.owner) || null;
        const originCfg = ctx.originConfig || ctx.floatingOrigin || ctx.config;
        if (!ctrl) {
          ctrl = createFloatingOriginState(originCfg);
          ownerControllers.set(ctx.owner, ctrl);
        }
      } else {
        const originCfg = ctx.originConfig || ctx.floatingOrigin || ctx.config;
        if (!defaultOwnerController) {
          defaultOwnerController = createFloatingOriginState(originCfg);
        }
        ctrl = defaultOwnerController;
      }
    }

    const rawCamPos = ctx.cameraPosition ?? ctx.camera?.position ?? ctx.camera;
    const camWorld = resolveVec3(rawCamPos, [0, 0, 0]);
    const camRot = resolveVec3(ctx.cameraRotation ?? ctx.camera?.rotation, [0, 0, 0]);
    const camFwd = resolveVec3(ctx.cameraForward ?? ctx.camera?.forward, [0, 0, -1]);

    const shiftRes = ctrl.update(camWorld);
    const snap = ctrl.getState();
    const localViewMatrix = ctrl.computeLocalViewMatrix({ position: camWorld, rotation: camRot });
    const cameraRelativeViewMatrix = ctrl.computeCameraRelativeViewMatrix(camRot);

    const rebasedObjects = rebaseObjectList(ctrl, camWorld, snap.config.cellSize, ctx.objects);
    const rebasedInstances = rebaseObjectList(ctrl, camWorld, snap.config.cellSize, ctx.instances);
    const packedCellOffsets = Array.isArray(ctx.cellOffsetRecords) && ctx.cellOffsetRecords.length > 0
      ? packCellOffsetBuffer(ctx.cellOffsetRecords, snap.config.cellSize)
      : null;

    const shadowMatrices: Float32Array[] = [];
    if (Array.isArray(ctx.shadowCascades)) {
      for (let i = 0; i < ctx.shadowCascades.length; i++) {
        const sc = ctx.shadowCascades[i];
        shadowMatrices.push(
          ctrl.computeLocalShadowCascadeMatrix({
            ...sc,
            cameraPosition: sc.cameraPosition || camWorld,
            cameraRotation: sc.cameraRotation || camRot,
          })
        );
      }
    }

    const worldStream = wsApi && typeof wsApi.stepFrame === "function"
      ? wsApi.stepFrame(ctx, ctrl, camWorld, camFwd)
      : null;

    return {
      active: true,
      shifted: shiftRes.shifted,
      delta: shiftRes.delta,
      origin: shiftRes.origin,
      originCell: shiftRes.originCell,
      originOffset: shiftRes.originOffset,
      cameraWorld: camWorld,
      cameraLocal: shiftRes.cameraLocal,
      shiftCount: shiftRes.shiftCount,
      rebaseEpoch: shiftRes.rebaseEpoch,
      localViewMatrix,
      cameraRelativeViewMatrix,
      rebasedObjects,
      rebasedInstances,
      packedCellOffsets,
      shadowMatrices,
      worldStream,
      controller: ctrl,
    };
  }

  (window as any).__gosx_scene3d_floating_origin_api = {
    DEFAULT_CELL_SIZE,
    DEFAULT_SHIFT_THRESHOLD,
    DEFAULT_HYSTERESIS,
    CELL_OFFSET_RECORD_BYTES,
    WGSL_FLOATING_ORIGIN_HELPERS,
    packCellRelative,
    unpackCellRelative,
    rebaseCellRelative,
    rebaseCellPositionsInto,
    rebaseCellOffsetBufferInto,
    packCellOffsetBuffer,
    unpackCellOffsetBuffer,
    createFloatingOriginState,
    rebaseFrame,
  };
})();
