// Declarative GPU Deformable Host (NeDO + Elio DAT) for GoSX Scene3D.
// Ships inside the lazy bootstrap-feature-scene3d-deformable.js chunk so
// scenes without `deformables` download and execute zero host code.

(function () {
  "use strict";

  const WGSL_DEFORMABLE_SHADOW_VERTEX = [
    "struct DeformableShadowUniforms {",
    "  lightViewProj: mat4x4<f32>,",
    "};",
    "@group(0) @binding(0) var<uniform> shadowU: DeformableShadowUniforms;",
    "@vertex",
    "fn vs_deformable_shadow(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {",
    "  return shadowU.lightViewProj * vec4<f32>(pos, 1.0);",
    "}",
  ].join("\n");

  interface Bounds3D {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  }

  interface DeformableHostShadowInfo {
    slot0?: any;
    bgl?: any;
    cmpSampler?: any;
    dummyView?: any;
  }

  interface DeformableHostDeps {
    s: any;
    createValidatedPipeline?: (device: any, kind: string, desc: any) => any;
    requirePipeline?: (handle: any) => any;
    pipelineValidation?: any;
    onTelemetry?: (passName: string, meshDrawDelta: number) => void;
    shadowInfo?: () => DeformableHostShadowInfo;
    destroyGPUResource?: (res: any) => void;
    number?: (val: any, fallback: number) => number;
    colorRGBA?: (val: any, fallback: [number, number, number, number]) => [number, number, number, number];
    srgbToLinear?: (channel: number) => number;
  }

  function defaultNum(val: any, fallback: number): number {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function defaultSRGBToLinear(c: number): number {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function defaultColorRGBA(val: any, fallback: [number, number, number, number]): [number, number, number, number] {
    if (Array.isArray(val) && val.length >= 3) {
      return [
        defaultNum(val[0], fallback[0]),
        defaultNum(val[1], fallback[1]),
        defaultNum(val[2], fallback[2]),
        defaultNum(val[3], fallback[3]),
      ];
    }
    if (typeof val === "string") {
      const hex = val.trim().replace(/^#/, "");
      if (hex.length === 6) {
        const r = parseInt(hex.slice(0, 2), 16) / 255;
        const g = parseInt(hex.slice(2, 4), 16) / 255;
        const b = parseInt(hex.slice(4, 6), 16) / 255;
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          return [r, g, b, 1.0];
        }
      }
    }
    return fallback;
  }

  function isFetchableModelURL(url: string): boolean {
    if (!url) return false;
    return /^(https?:\/\/|\/|\.\/|\.\.\/|blob:|data:)/i.test(url);
  }

  function weldDeformableMesh(
    positions: Float32Array,
    uvs: Float32Array | null,
  ): { positions: Float32Array; uvs: Float32Array; indices: Uint32Array } {
    const vertCount = (positions.length / 3) | 0;
    const map = new Map<string, number>();
    const outPos: number[] = [];
    const outUV: number[] = [];
    const indices = new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) {
      const x = positions[i * 3]!;
      const y = positions[i * 3 + 1]!;
      const z = positions[i * 3 + 2]!;
      const key = Math.round(x * 1e4) + "," + Math.round(y * 1e4) + "," + Math.round(z * 1e4);
      let idx = map.get(key);
      if (idx === undefined) {
        idx = (outPos.length / 3) | 0;
        map.set(key, idx);
        outPos.push(x, y, z);
        if (uvs && uvs.length >= (i + 1) * 2) {
          outUV.push(uvs[i * 2]!, uvs[i * 2 + 1]!);
        } else {
          outUV.push(0, 0);
        }
      }
      indices[i] = idx;
    }
    return {
      positions: new Float32Array(outPos),
      uvs: new Float32Array(outUV),
      indices,
    };
  }

  function boundsFromObject(obj: any, num: (v: any, f: number) => number): Bounds3D {
    if (obj && obj.bounds && Number.isFinite(obj.bounds.minX) && Number.isFinite(obj.bounds.maxX)) {
      return {
        minX: Number(obj.bounds.minX),
        minY: Number(obj.bounds.minY),
        minZ: Number(obj.bounds.minZ),
        maxX: Number(obj.bounds.maxX),
        maxY: Number(obj.bounds.maxY),
        maxZ: Number(obj.bounds.maxZ),
      };
    }
    const cx = num(obj && obj.x, 0);
    const cy = num(obj && obj.y, 1.5);
    const cz = num(obj && obj.z, 0);
    const sx = Math.abs(num(obj && obj.scaleX, 1));
    const sy = Math.abs(num(obj && obj.scaleY, 1));
    const sz = Math.abs(num(obj && obj.scaleZ, 1));
    const size = num(obj && obj.size, 0);
    const w = Math.max(0.05, num(obj && obj.width, size > 0 ? size : 2.0) * sx);
    const h = Math.max(0.001, num(obj && obj.height, obj && obj.kind === "plane" ? 0.001 : (size > 0 ? size : 2.0)) * sy);
    const d = Math.max(0.05, num(obj && obj.depth, size > 0 ? size : 2.0) * sz);
    return {
      minX: cx - w * 0.5,
      maxX: cx + w * 0.5,
      minY: cy - h * 0.5,
      maxY: cy + h * 0.5,
      minZ: cz - d * 0.5,
      maxZ: cz + d * 0.5,
    };
  }

  function computePositionBounds(positions: Float32Array): Bounds3D {
    const count = (positions.length / 3) | 0;
    if (count <= 0) {
      return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    }
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = positions[i * 3]!;
      const y = positions[i * 3 + 1]!;
      const z = positions[i * 3 + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { minX, minY, minZ, maxX, maxY, maxZ };
  }

  function buildSubdividedClothGrid(bounds: Bounds3D, cols: number, rows: number) {
    const dx = Math.max(0.05, bounds.maxX - bounds.minX);
    const dy = Math.max(0.0, bounds.maxY - bounds.minY);
    const dz = Math.max(0.05, bounds.maxZ - bounds.minZ);
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cy = (bounds.minY + bounds.maxY) * 0.5;
    const cz = (bounds.minZ + bounds.maxZ) * 0.5;
    const nx = Math.max(2, cols | 0);
    const ny = Math.max(2, rows | 0);
    const vertCount = (nx + 1) * (ny + 1);
    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const indices = new Uint32Array(nx * ny * 6);
    let mode = "xz";
    if (dz <= Math.max(dx, dy) * 0.25 && dy > 0.05) mode = "xy";
    else if (dx <= Math.max(dy, dz) * 0.25 && dy > 0.05) mode = "zy";
    let vi = 0;
    for (let j = 0; j <= ny; j++) {
      const v = j / ny;
      for (let i = 0; i <= nx; i++) {
        const u = i / nx;
        let px = cx, py = cy, pz = cz;
        if (mode === "xz") {
          px = bounds.minX + u * dx;
          py = dy > 0.05 ? bounds.maxY : cy;
          pz = bounds.minZ + v * dz;
        } else if (mode === "xy") {
          px = bounds.minX + u * dx;
          py = bounds.maxY - v * dy;
          pz = cz;
        } else {
          px = cx;
          py = bounds.maxY - v * dy;
          pz = bounds.minZ + u * dz;
        }
        positions[vi * 3] = px;
        positions[vi * 3 + 1] = py;
        positions[vi * 3 + 2] = pz;
        uvs[vi * 2] = u;
        uvs[vi * 2 + 1] = v;
        vi++;
      }
    }
    let ti = 0;
    const stride = nx + 1;
    for (let r = 0; r < ny; r++) {
      for (let c = 0; c < nx; c++) {
        const a = r * stride + c;
        const b = a + 1;
        const d0 = (r + 1) * stride + c;
        const e = d0 + 1;
        indices[ti++] = a;
        indices[ti++] = d0;
        indices[ti++] = b;
        indices[ti++] = b;
        indices[ti++] = d0;
        indices[ti++] = e;
      }
    }
    return { positions, uvs, indices };
  }

  function buildSubdividedTetGrid(bounds: Bounds3D, nx: number, ny: number, nz: number) {
    const dx = Math.max(0.1, bounds.maxX - bounds.minX);
    const dy = Math.max(0.1, bounds.maxY - bounds.minY);
    const dz = Math.max(0.1, bounds.maxZ - bounds.minZ);
    const sx = nx + 1, sy = ny + 1, sz = nz + 1;
    const numVerts = sx * sy * sz;
    const positions = new Float32Array(numVerts * 3);
    const uvs = new Float32Array(numVerts * 2);
    const idxOf = (ix: number, iy: number, iz: number): number => (iz * sy + iy) * sx + ix;
    for (let iz = 0; iz <= nz; iz++) {
      const wz = iz / nz;
      for (let iy = 0; iy <= ny; iy++) {
        const wy = iy / ny;
        for (let ix = 0; ix <= nx; ix++) {
          const wx = ix / nx;
          const id = idxOf(ix, iy, iz);
          positions[id * 3] = bounds.minX + wx * dx;
          positions[id * 3 + 1] = bounds.minY + wy * dy;
          positions[id * 3 + 2] = bounds.minZ + wz * dz;
          uvs[id * 2] = wx;
          uvs[id * 2 + 1] = wy;
        }
      }
    }
    const tets = new Uint32Array(nx * ny * nz * 5 * 4);
    let cursor = 0;
    const pushTet = (a: number, b: number, c: number, d: number): void => {
      tets[cursor++] = a; tets[cursor++] = b; tets[cursor++] = c; tets[cursor++] = d;
    };
    for (let cz = 0; cz < nz; cz++) {
      for (let cy = 0; cy < ny; cy++) {
        for (let cx = 0; cx < nx; cx++) {
          const v000 = idxOf(cx, cy, cz), v100 = idxOf(cx + 1, cy, cz);
          const v010 = idxOf(cx, cy + 1, cz), v110 = idxOf(cx + 1, cy + 1, cz);
          const v001 = idxOf(cx, cy, cz + 1), v101 = idxOf(cx + 1, cy, cz + 1);
          const v011 = idxOf(cx, cy + 1, cz + 1), v111 = idxOf(cx + 1, cy + 1, cz + 1);
          if (((cx + cy + cz) & 1) === 0) {
            pushTet(v000, v100, v110, v101);
            pushTet(v000, v110, v010, v011);
            pushTet(v000, v001, v101, v011);
            pushTet(v111, v110, v101, v011);
            pushTet(v000, v110, v101, v011);
          } else {
            pushTet(v100, v110, v010, v111);
            pushTet(v000, v100, v010, v001);
            pushTet(v100, v101, v001, v111);
            pushTet(v010, v011, v001, v111);
            pushTet(v100, v010, v001, v111);
          }
        }
      }
    }
    return { positions, uvs, tets };
  }

  function planarUVs(positions: Float32Array): Float32Array {
    const count = (positions.length / 3) | 0;
    const b = computePositionBounds(positions);
    const dx = b.maxX - b.minX, dy = b.maxY - b.minY, dz = b.maxZ - b.minZ;
    const uvs = new Float32Array(count * 2);
    const useXZ = dy <= dx && dy <= dz;
    for (let j = 0; j < count; j++) {
      if (useXZ) {
        uvs[j * 2] = dx > 1e-5 ? (positions[j * 3]! - b.minX) / dx : 0;
        uvs[j * 2 + 1] = dz > 1e-5 ? (positions[j * 3 + 2]! - b.minZ) / dz : 0;
      } else {
        uvs[j * 2] = dx > 1e-5 ? (positions[j * 3]! - b.minX) / dx : 0;
        uvs[j * 2 + 1] = dy > 1e-5 ? (positions[j * 3 + 1]! - b.minY) / dy : 0;
      }
    }
    return uvs;
  }

  function extractDeformableGeometry(
    obj: any,
    bundle: any,
    defKind: string,
    def: any,
    num: (v: any, f: number) => number,
  ): {
    mode: "cloth" | "tet";
    positions: Float32Array;
    uvs: Float32Array;
    indices?: Uint32Array;
    tets?: Uint32Array;
    surfaceTriangles?: Uint32Array;
    center: [number, number, number];
    geometryKey: string;
  } {
    const isTet = defKind === "softbody" || defKind === "tet";
    const verts = obj && obj.vertices;
    const rawPos = verts && verts.positions;
    const isPrimitive = obj && (obj.kind === "plane" || obj.kind === "box");
    const hasDirectRichMesh = Boolean(rawPos && rawPos.length >= 9 && (!isPrimitive || (verts.indices && verts.indices.length >= 24) || rawPos.length >= 48));

    const centerOf = (pos: Float32Array): [number, number, number] => {
      const b = computePositionBounds(pos);
      return [(b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5, (b.minZ + b.maxZ) * 0.5];
    };

    if (hasDirectRichMesh) {
      const count = (rawPos.length / 3) | 0;
      const pos = new Float32Array(count * 3);
      const m = obj.modelMatrix;
      if (m && m.length >= 16) {
        for (let i = 0; i < count; i++) {
          const lx = Number(rawPos[i * 3]) || 0;
          const ly = Number(rawPos[i * 3 + 1]) || 0;
          const lz = Number(rawPos[i * 3 + 2]) || 0;
          pos[i * 3] = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
          pos[i * 3 + 1] = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
          pos[i * 3 + 2] = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
        }
      } else {
        for (let k = 0; k < count * 3; k++) pos[k] = Number(rawPos[k]) || 0;
      }
      const rawUV = verts.uvs;
      const uvs = rawUV && rawUV.length >= count * 2 ? new Float32Array(rawUV.slice ? rawUV.slice(0, count * 2) : rawUV) : planarUVs(pos);
      if (isTet && (def?.tets || verts.tets)) {
        const rawTets = def?.tets || verts.tets;
        const tets = rawTets instanceof Uint32Array ? new Uint32Array(rawTets) : new Uint32Array(rawTets);
        return {
          mode: "tet",
          positions: pos,
          uvs,
          tets,
          surfaceTriangles: verts.indices ? new Uint32Array(verts.indices) : undefined,
          center: centerOf(pos),
          geometryKey: "tet-direct:" + count + ":" + tets.length + ":" + (obj.geometryRevision || 0),
        };
      }
      if (!isTet && verts.indices && verts.indices.length >= 3) {
        const idxArr = verts.indices instanceof Uint32Array ? new Uint32Array(verts.indices) : new Uint32Array(verts.indices);
        return {
          mode: "cloth",
          positions: pos,
          uvs,
          indices: idxArr,
          center: centerOf(pos),
          geometryKey: "cloth-idx:" + count + ":" + idxArr.length + ":" + (obj.geometryRevision || 0),
        };
      }
      if (!isTet && count >= 3 && count % 3 === 0) {
        const welded = weldDeformableMesh(pos, uvs);
        if (!isPrimitive || (welded.positions.length / 3) >= 12) {
          return {
            mode: "cloth",
            positions: welded.positions,
            uvs: welded.uvs,
            indices: welded.indices,
            center: centerOf(welded.positions),
            geometryKey: "cloth-weld:" + count + ":" + (obj.geometryRevision || 0),
          };
        }
      }
    }

    if (!isTet && !isPrimitive && bundle && bundle.worldMeshPositions && Number.isFinite(obj?.vertexOffset) && Number.isFinite(obj?.vertexCount) && obj.vertexCount > 36) {
      const off = Math.max(0, Math.floor(obj.vertexOffset));
      const cnt = Math.floor(obj.vertexCount);
      const worldPos = bundle.worldMeshPositions.subarray(off * 3, (off + cnt) * 3);
      const worldUV = bundle.worldMeshUVs && bundle.worldMeshUVs.length >= (off + cnt) * 2 ? bundle.worldMeshUVs.subarray(off * 2, (off + cnt) * 2) : null;
      const baked = weldDeformableMesh(worldPos, worldUV);
      if (baked.indices.length >= 3) {
        return {
          mode: "cloth",
          positions: baked.positions,
          uvs: baked.uvs,
          indices: baked.indices,
          center: centerOf(baked.positions),
          geometryKey: "cloth-baked:" + cnt,
        };
      }
    }

    const bounds = boundsFromObject(obj, num);
    const bKey = [bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ].map((v) => Math.round(v * 100)).join(",");
    const center: [number, number, number] = [(bounds.minX + bounds.maxX) * 0.5, (bounds.minY + bounds.maxY) * 0.5, (bounds.minZ + bounds.maxZ) * 0.5];
    if (isTet) {
      const tetGrid = buildSubdividedTetGrid(bounds, 5, 5, 5);
      return { mode: "tet", positions: tetGrid.positions, uvs: tetGrid.uvs, tets: tetGrid.tets, center, geometryKey: "tet-grid:" + bKey };
    }
    const clothGrid = buildSubdividedClothGrid(bounds, 20, 20);
    return { mode: "cloth", positions: clothGrid.positions, uvs: clothGrid.uvs, indices: clothGrid.indices, center, geometryKey: "cloth-grid:" + bKey };
  }

  function peekDeformableGeometryKey(
    obj: any,
    bundle: any,
    defKind: string,
    def: any,
    num: (v: any, f: number) => number,
  ): string | null {
    const isTet = defKind === "softbody" || defKind === "tet";
    const verts = obj && obj.vertices;
    const rawPos = verts && verts.positions;
    const isPrimitive = obj && (obj.kind === "plane" || obj.kind === "box");
    const hasDirectRichMesh = Boolean(rawPos && rawPos.length >= 9 && (!isPrimitive || (verts.indices && verts.indices.length >= 24) || rawPos.length >= 48));
    if (hasDirectRichMesh) {
      const count = (rawPos.length / 3) | 0;
      if (isTet && (def?.tets || verts.tets)) {
        const rawTets = def?.tets || verts.tets;
        return "tet-direct:" + count + ":" + rawTets.length + ":" + (obj.geometryRevision || 0);
      }
      if (!isTet && verts.indices && verts.indices.length >= 3) {
        return "cloth-idx:" + count + ":" + verts.indices.length + ":" + (obj.geometryRevision || 0);
      }
      if (!isTet && count >= 3 && count % 3 === 0) {
        if (isPrimitive) return null;
        return "cloth-weld:" + count + ":" + (obj.geometryRevision || 0);
      }
    }
    if (!isTet && !isPrimitive && bundle && bundle.worldMeshPositions && Number.isFinite(obj?.vertexOffset) && Number.isFinite(obj?.vertexCount) && obj.vertexCount > 36) {
      return "cloth-baked:" + Math.floor(obj.vertexCount);
    }
    const bounds = boundsFromObject(obj, num);
    const bKey = [bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ].map((v) => Math.round(v * 100)).join(",");
    return (isTet ? "tet-grid:" : "cloth-grid:") + bKey;
  }

  interface ColliderCandidate {
    a0: number;
    a1: number;
    a2: number;
    kind: number;
    b0: number;
    b1: number;
    b2: number;
    b3: number;
    dist2: number;
    order: number;
  }

  function packDeformableColliders(
    bundle: any,
    skipIds: Set<string>,
    out: Float32Array,
    maxCount: number,
    friction: number,
    contactRadius: number,
    entryCenter: [number, number, number],
  ): number {
    const kc = 50000.0;
    const seen = new Set<string>();
    const planes: ColliderCandidate[] = [];
    const shapes: ColliderCandidate[] = [];
    let orderSeq = 0;

    const scan = (list: any): void => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (!obj || !obj.bounds) continue;
        if (obj.visible === false || obj.collidable === false || obj.collide === false) continue;
        const id = String(obj.id || "");
        if (id && (skipIds.has(id) || seen.has(id))) continue;
        if (id) seen.add(id);
        const b = obj.bounds;
        if (!Number.isFinite(b.minX) || !Number.isFinite(b.maxX)) continue;
        const cx = (b.minX + b.maxX) * 0.5;
        const cy = (b.minY + b.maxY) * 0.5;
        const cz = (b.minZ + b.maxZ) * 0.5;
        const hx = (b.maxX - b.minX) * 0.5;
        const hy = (b.maxY - b.minY) * 0.5;
        const hz = (b.maxZ - b.minZ) * 0.5;
        const dx = cx - entryCenter[0];
        const dy = cy - entryCenter[1];
        const dz = cz - entryCenter[2];
        const dist2 = dx * dx + dy * dy + dz * dz;
        const kind = String(obj.kind || "").toLowerCase();
        if (kind === "plane" || (hy <= 0.06 && hx >= 1.0 && hz >= 1.0) || (/^(floor|ground|plane)/i.test(id) && hy <= 0.25)) {
          planes.push({ a0: 0, a1: 1, a2: 0, kind: 0, b0: cx, b1: b.maxY, b2: cz, b3: 0, dist2, order: orderSeq++ });
        } else if (kind === "sphere" || kind === "icosphere") {
          shapes.push({ a0: cx, a1: cy, a2: cz, kind: 1, b0: 0, b1: 0, b2: 0, b3: Math.max(0.02, Math.max(hx, hy, hz)), dist2, order: orderSeq++ });
        } else if (kind === "capsule" || kind === "cylinder") {
          const rad = Math.max(0.02, Math.max(hx, hz));
          const halfSeg = Math.max(0.0, hy - rad);
          shapes.push({ a0: cx, a1: cy - halfSeg, a2: cz, kind: 2, b0: cx, b1: cy + halfSeg, b2: cz, b3: rad, dist2, order: orderSeq++ });
        } else if (hx > 0.01 && hy > 0.01 && hz > 0.01) {
          shapes.push({ a0: cx, a1: cy, a2: cz, kind: 3, b0: hx, b1: hy, b2: hz, b3: 0.005, dist2, order: orderSeq++ });
        }
      }
    };

    scan(bundle && bundle.meshObjects);
    scan(bundle && bundle.objects);

    shapes.sort((a, b) => (a.dist2 !== b.dist2 ? a.dist2 - b.dist2 : a.order - b.order));

    let count = 0;
    const emitList = (items: ColliderCandidate[]): void => {
      for (let i = 0; i < items.length && count < maxCount; i++) {
        const c = items[i]!;
        const base = count * 12;
        out[base + 0] = c.a0; out[base + 1] = c.a1; out[base + 2] = c.a2; out[base + 3] = c.kind;
        out[base + 4] = c.b0; out[base + 5] = c.b1; out[base + 6] = c.b2; out[base + 7] = c.b3;
        out[base + 8] = kc; out[base + 9] = friction; out[base + 10] = contactRadius; out[base + 11] = 0.0;
        count++;
      }
    };

    emitList(planes);
    emitList(shapes);
    return count;
  }

  function buildStructuralConfigKey(geomKey: string, targetId: string, defKind: string, def: any, matIn: any, solverIn: any, num: (v: any, f: number) => number): string {
    const pinned = Array.isArray(def.pinnedVertices) ? def.pinnedVertices.join(",") : "";
    const solverMode = (solverIn.mode || solverIn.solverMode || (typeof def.solver === "string" ? def.solver : "")) === "gd" ? "gd" : "nedo";
    const collisionMode = String(solverIn.collisionMode || def.collisionMode || "").toLowerCase() === "analytical" ? "analytical" : "dat";
    const modelUrl = String(solverIn.optimizerModel || def.optimizerModel || "").trim();
    const inferredDim = modelUrl.toLowerCase().indexOf("32") !== -1 ? 32 : 96;
    const latentDim = Number(solverIn.latentDim ?? def.latentDim) || inferredDim;
    return [
      geomKey,
      targetId,
      defKind,
      pinned,
      num(matIn.density ?? def.density, 0),
      num(matIn.mu ?? def.mu, 0),
      num(matIn.lambda ?? def.lambda, 0),
      num(matIn.thickness ?? def.thickness, 0),
      num(matIn.bendingStiffness ?? def.bendingStiffness, 0),
      num(matIn.plasticYieldAngle ?? def.plasticYield ?? def.plasticYieldAngle, 0),
      num(matIn.plasticHardening ?? def.plasticHardening, 0),
      num(def.damping ?? matIn.damping, 0),
      num(def.youngsModulus, 0),
      num(def.poissonRatio, 0),
      collisionMode,
      String(solverIn.historyAtStepStart || def.historyAtStepStart || ""),
      String(solverIn.initialization || def.initialization || ""),
      String(solverIn.scaleResponse || def.scaleResponse || ""),
      Number(solverIn.substeps ?? def.substeps) || 0,
      Number(solverIn.iterations ?? def.iterations) || 0,
      solverMode,
      latentDim,
      num(solverIn.queryRadius ?? def.queryRadius, 0),
      num(solverIn.datRelaxation ?? def.datRelaxation, 0),
    ].join("|");
  }

  function createDeformableHost(deps: DeformableHostDeps) {
    const s = deps.s;
    const createValidatedPipeline = deps.createValidatedPipeline || ((device: any, kind: string, desc: any) =>
      kind === "compute" ? device.createComputePipeline(desc) : device.createRenderPipeline(desc));
    const requirePipeline = deps.requirePipeline || ((handle: any) => handle);
    function tryResolvePipeline(handle: any): any {
      if (!handle) return null;
      try {
        return requirePipeline(handle);
      } catch (err: any) {
        if (err && err.pipelineValidation) return null;
        throw err;
      }
    }
    const pipelineValidation = deps.pipelineValidation;
    const onTelemetry = deps.onTelemetry || (() => {});
    const readShadowInfo: () => DeformableHostShadowInfo = deps.shadowInfo || (() => ({}));
    const destroyGPUResource = deps.destroyGPUResource || ((res: any) => {
      if (res && typeof res.destroy === "function") res.destroy();
    });
    const num = deps.number || defaultNum;
    const colorRGBA = deps.colorRGBA || defaultColorRGBA;
    const srgbToLinear = deps.srgbToLinear || defaultSRGBToLinear;

    const entries = new Map<string, any>();
    const activeTargets = new Set<string>();
    const weightCache = new Map<string, { state: string; buffer: ArrayBuffer | null; parsed: any }>();
    const warnedFailedUrls = new Set<string>();
    const colliderScratch = new Float32Array(64 * 12);
    let shadowModule: any = null;
    let shadowPipeline: any = null;
    let clothModule: any = null;
    let clothBindGroupLayout: any = null;
    let clothPipelineLayout: any = null;
    const clothPipelines = new Map<string, any>();
    let prepareSeq = 0;
    let disposed = false;
    const hostStats = {
      systemsCreated: 0,
      steps: 0,
      draws: 0,
      shadowDraws: 0,
      weightsLoaded: 0,
      weightsFailed: 0,
      activeCount: 0,
      lastModelArch: "",
      lastLatentDim: 0,
      lastPassesEncoded: 0,
      lastDispatchesEncoded: 0,
      pipelineCompiles: 0,
      pipelineCacheHits: 0,
      avgStepCpuMs: 0,
    };
    const gwInit = typeof window !== "undefined" ? (window as any) : null;
    if (gwInit && gwInit.__gosx_scene3d_deformable_api) {
      gwInit.__gosx_scene3d_deformable_api.stats = hostStats;
    }

    function warnWeightFailure(modelUrl: string, err: unknown): void {
      if (!modelUrl || warnedFailedUrls.has(modelUrl)) return;
      warnedFailedUrls.add(modelUrl);
      hostStats.weightsFailed++;
      if (typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn("[gosx] Scene3D deformable weights failed for " + modelUrl + ":", err);
      }
    }

    function destroyEntry(entry: any): void {
      if (!entry) return;
      try { entry.system && typeof entry.system.dispose === "function" && entry.system.dispose(); } catch (_err) {}
      destroyGPUResource(entry.uvBuf);
      destroyGPUResource(entry.clothUniformBuf);
      entry.uvBuf = null;
      entry.clothUniformBuf = null;
      entry.clothBindGroup = null;
    }

    function clearAllEntries(): void {
      entries.forEach((entry) => destroyEntry(entry));
      entries.clear();
      activeTargets.clear();
      hostStats.activeCount = 0;
      if (s && s.drawState) s.drawState.deformableSkipIds = null;
    }

    function requestWeights(modelUrl: string): void {
      if (!isFetchableModelURL(modelUrl) || typeof fetch !== "function") return;
      if (weightCache.has(modelUrl)) return;
      const record: { state: string; buffer: ArrayBuffer | null; parsed: any } = { state: "loading", buffer: null, parsed: null };
      weightCache.set(modelUrl, record);
      fetch(modelUrl).then((resp: Response) => {
        if (!resp || !resp.ok) throw new Error("HTTP " + (resp && resp.status));
        return resp.arrayBuffer();
      }).then((buf: ArrayBuffer) => {
        if (disposed) return;
        record.state = "ready";
        record.buffer = buf;
        const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_deformable_api : null;
        if (api && typeof api.parseNeDOMLL === "function") {
          try {
            record.parsed = api.parseNeDOMLL(buf);
          } catch (parseErr) {
            record.state = "failed";
            warnWeightFailure(modelUrl, parseErr);
            return;
          }
        }
        const payload = record.parsed || buf;
        entries.forEach((entry) => {
          if (entry && entry.optimizerModel === modelUrl && entry.weightsAppliedUrl !== modelUrl) {
            try {
              entry.system.loadWeights(payload);
              entry.weightsAppliedUrl = modelUrl;
              hostStats.weightsLoaded++;
            } catch (loadErr) {
              warnWeightFailure(modelUrl, loadErr);
            }
          }
        });
      }).catch((err: unknown) => {
        if (disposed) return;
        record.state = "failed";
        warnWeightFailure(modelUrl, err);
      });
    }

    function syncAndStep(encoder: any, bundle: any, dt: number, frameMeta: any): number {
      if (disposed || !s || !s.device || !encoder) return 0;
      const stepCpuStart = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0;
      const defs = bundle && Array.isArray(bundle.deformables) ? bundle.deformables : null;
      const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_deformable_api : null;
      if (!defs || defs.length === 0 || !api || typeof api.createDeformableSystem !== "function") {
        if (entries.size > 0) clearAllEntries();
        return 0;
      }

      const enabledDefs: Array<{ key: string; def: any }> = [];
      const liveKeys = new Set<string>();
      for (let i = 0; i < defs.length; i++) {
        const d = defs[i];
        if (!d || d.enabled === false || !d.targetObjectId) continue;
        const key = String(d.id || d.targetObjectId);
        enabledDefs.push({ key, def: d });
        liveKeys.add(key);
      }

      entries.forEach((entry, key) => {
        if (!liveKeys.has(key)) {
          destroyEntry(entry);
          entries.delete(key);
        }
      });

      if (enabledDefs.length === 0) {
        activeTargets.clear();
        if (s.drawState) s.drawState.deformableSkipIds = null;
        return 0;
      }

      const objectMap = new Map<string, any>();
      const registerObjs = (list: any): void => {
        if (!Array.isArray(list)) return;
        for (let j = 0; j < list.length; j++) {
          const o = list[j];
          if (o && o.id && !objectMap.has(String(o.id))) objectMap.set(String(o.id), o);
        }
      };
      registerObjs(bundle.meshObjects);
      registerObjs(bundle.objects);

      const inlineTiming = Boolean(s.timingState && s.timingState.gpuTiming && !s.timingState.gpuFrameTimerUnusable);
      const hostOpts = { create: createValidatedPipeline, require: requirePipeline, validation: pipelineValidation, inlineTiming };
      activeTargets.clear();

      for (let di = 0; di < enabledDefs.length; di++) {
        const item = enabledDefs[di]!;
        const def = item.def;
        const targetId = String(def.targetObjectId);
        const obj = objectMap.get(targetId);
        if (!obj) continue;

        const kindRaw = String(def.kind || "cloth").toLowerCase();
        const defKind: "cloth" | "softbody" | "shell" = (kindRaw === "softbody" || kindRaw === "tet") ? "softbody" : (kindRaw === "shell" ? "shell" : "cloth");
        const matIn = def.material && typeof def.material === "object" ? def.material : {};
        const solverIn = def.solver && typeof def.solver === "object" ? def.solver : {};
        let entry = entries.get(item.key);
        const peekKey = entry ? peekDeformableGeometryKey(obj, bundle, defKind, def, num) : null;
        const peekConfigKey = entry && peekKey ? buildStructuralConfigKey(peekKey, targetId, defKind, def, matIn, solverIn, num) : "";

        let geom: ReturnType<typeof extractDeformableGeometry> | null = null;
        let nextConfigKey = peekConfigKey;
        if (!entry || !peekKey || entry.configKey !== peekConfigKey) {
          geom = extractDeformableGeometry(obj, bundle, defKind, def, num);
          nextConfigKey = buildStructuralConfigKey(geom.geometryKey, targetId, defKind, def, matIn, solverIn, num);
        }

        if (!entry || entry.configKey !== nextConfigKey) {
          if (!geom) geom = extractDeformableGeometry(obj, bundle, defKind, def, num);
          if (entry) destroyEntry(entry);
          const youngs = Number(def.youngsModulus);
          const poisson = Number(def.poissonRatio);
          let muVal = Number(matIn.mu ?? def.mu);
          let lambdaVal = Number(matIn.lambda ?? def.lambda);
          if (!(Number.isFinite(muVal) && muVal > 0) && Number.isFinite(youngs) && youngs > 0) {
            const nu = Number.isFinite(poisson) ? Math.max(-0.45, Math.min(0.49, poisson)) : 0.3;
            muVal = youngs / (2.0 * (1.0 + nu));
            lambdaVal = (youngs * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
          }
          const densityVal = Number(matIn.density ?? def.density);
          const thicknessVal = Number(matIn.thickness ?? def.thickness);
          const dampingVal = Number(def.damping ?? matIn.damping);
          const pinned = Array.isArray(def.pinnedVertices) ? def.pinnedVertices : undefined;
          const meshData: any = geom.mode === "tet" && typeof api.buildTetMeshData === "function"
            ? api.buildTetMeshData(geom.positions, geom.tets, pinned, {
                density: Number.isFinite(densityVal) && densityVal > 0 ? densityVal : undefined,
                surfaceTriangles: geom.surfaceTriangles,
              })
            : api.buildClothMeshData(geom.positions, geom.indices, pinned, {
                density: Number.isFinite(densityVal) && densityVal > 0 ? densityVal : undefined,
                thickness: Number.isFinite(thicknessVal) && thicknessVal > 0 ? thicknessVal : undefined,
              });
          const modelUrl = String(solverIn.optimizerModel || def.optimizerModel || "").trim();
          const cachedW = modelUrl ? weightCache.get(modelUrl) : undefined;
          const inferredDim = modelUrl.toLowerCase().indexOf("32") !== -1 ? 32 : 96;
          const createOpts: any = {
            kind: defKind,
            substeps: Number(solverIn.substeps ?? def.substeps) || undefined,
            iterations: Number(solverIn.iterations ?? def.iterations) || undefined,
            latentDim: Number(solverIn.latentDim ?? def.latentDim) || inferredDim,
            tierIterations: solverIn.tierIterations || def.tierIterations || def.qualityLadder || undefined,
            solverMode: (solverIn.mode || solverIn.solverMode || (typeof def.solver === "string" ? def.solver : "")) === "gd" ? "gd" : "nedo",
            collisionMode: String(solverIn.collisionMode || def.collisionMode || "").toLowerCase() === "analytical" ? "analytical" : "dat",
            contactRadius: Number(solverIn.contactRadius ?? def.contactRadius) || undefined,
            queryRadius: Number(solverIn.queryRadius ?? def.queryRadius) || undefined,
            datRelaxation: Number(solverIn.datRelaxation ?? def.datRelaxation) || undefined,
            damping: Number.isFinite(dampingVal) ? dampingVal : undefined,
            historyAtStepStart: solverIn.historyAtStepStart || def.historyAtStepStart || undefined,
            initialization: solverIn.initialization || def.initialization || undefined,
            scaleResponse: solverIn.scaleResponse || def.scaleResponse || undefined,
            material: {
              density: Number.isFinite(densityVal) && densityVal > 0 ? densityVal : undefined,
              mu: Number.isFinite(muVal) && muVal > 0 ? muVal : undefined,
              lambda: Number.isFinite(lambdaVal) && lambdaVal > 0 ? lambdaVal : undefined,
              thickness: Number.isFinite(thicknessVal) && thicknessVal > 0 ? thicknessVal : undefined,
              bendingStiffness: Number.isFinite(Number(matIn.bendingStiffness ?? def.bendingStiffness)) ? Number(matIn.bendingStiffness ?? def.bendingStiffness) : undefined,
              friction: Number.isFinite(Number(matIn.friction ?? def.friction)) ? Number(matIn.friction ?? def.friction) : undefined,
              plasticYieldAngle: Number.isFinite(Number(matIn.plasticYieldAngle ?? def.plasticYield ?? def.plasticYieldAngle)) ? Number(matIn.plasticYieldAngle ?? def.plasticYield ?? def.plasticYieldAngle) : undefined,
              plasticHardening: Number.isFinite(Number(matIn.plasticHardening ?? def.plasticHardening)) ? Number(matIn.plasticHardening ?? def.plasticHardening) : undefined,
            },
            batchComputePass: true,
            fusedFastPath: true,
            labelPrefix: "gosx-deformable-" + item.key + "-",
            host: hostOpts,
          };
          if (cachedW && cachedW.state === "ready" && (cachedW.parsed || cachedW.buffer)) {
            createOpts.weights = cachedW.parsed || cachedW.buffer;
            hostStats.weightsLoaded++;
          }
          const system = api.createDeformableSystem(s.device, meshData, createOpts);
          hostStats.systemsCreated++;
          const uvBytes = Math.max(8, geom.uvs.byteLength);
          const uvBuf = s.device.createBuffer({
            label: "gosx-deformable-uv-" + item.key,
            size: (uvBytes + 3) & ~3,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
          });
          s.device.queue.writeBuffer(uvBuf, 0, geom.uvs);
          const clothUniformBuf = s.device.createBuffer({
            label: "gosx-deformable-cloth-u-" + item.key,
            size: 496,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          entry = {
            id: item.key,
            targetObjectId: targetId,
            kind: defKind,
            def,
            configKey: nextConfigKey,
            center: geom.center,
            system,
            uvBuf,
            clothUniformBuf,
            clothUniformF: new Float32Array(124),
            clothBindGroup: null,
            clothBindGroupShadowView: null,
            lastPreparedSeq: -1,
            numVerts: meshData.numVerts,
            indexCount: meshData.numTris * 3,
            materialIndex: num(obj.materialIndex, 0),
            doubleSided: defKind === "softbody" ? Boolean(obj.doubleSided) : (obj.doubleSided !== false),
            castShadow: obj.castShadow !== false,
            receiveShadow: obj.receiveShadow !== false,
            lastTier: "",
            optimizerModel: modelUrl,
            weightsAppliedUrl: cachedW && cachedW.state === "ready" ? modelUrl : "",
            geometryKey: geom.geometryKey,
          };
          entries.set(item.key, entry);
          if (modelUrl && !entry.weightsAppliedUrl) requestWeights(modelUrl);
        } else {
          entry.def = def;
          if (geom) entry.center = geom.center;
          entry.materialIndex = num(obj.materialIndex, 0);
          entry.doubleSided = defKind === "softbody" ? Boolean(obj.doubleSided) : (obj.doubleSided !== false);
          entry.castShadow = obj.castShadow !== false;
          entry.receiveShadow = obj.receiveShadow !== false;
          const nextModelUrl = String(solverIn.optimizerModel || def.optimizerModel || "").trim();
          if (nextModelUrl && nextModelUrl !== entry.optimizerModel) {
            entry.optimizerModel = nextModelUrl;
            entry.weightsAppliedUrl = "";
            const hit = weightCache.get(nextModelUrl);
            if (hit && hit.state === "ready" && (hit.parsed || hit.buffer)) {
              try {
                entry.system.loadWeights(hit.parsed || hit.buffer);
                entry.weightsAppliedUrl = nextModelUrl;
                hostStats.weightsLoaded++;
              } catch (loadErr) {
                warnWeightFailure(nextModelUrl, loadErr);
              }
            } else {
              requestWeights(nextModelUrl);
            }
          }
        }

        const tier = String(frameMeta?.qualityActiveTier || frameMeta?.qualityTier || "").trim().toLowerCase();
        if (tier && tier !== "fixed" && tier !== entry.lastTier && typeof entry.system.applyQualityTier === "function") {
          entry.system.applyQualityTier(tier);
          entry.lastTier = tier;
        }
        activeTargets.add(targetId);
      }

      if (s.drawState) s.drawState.deformableSkipIds = activeTargets.size > 0 ? activeTargets : null;
      hostStats.activeCount = activeTargets.size;
      if (typeof api.getPipelineCacheStats === "function") {
        const pStats = api.getPipelineCacheStats();
        if (pStats) {
          hostStats.pipelineCompiles = Number(pStats.compiles) || 0;
          hostStats.pipelineCacheHits = Number(pStats.hits) || 0;
        }
      }

      const mountAny: any = s.mount || (s.canvas && s.canvas.parentNode);
      const defTimeScale = mountAny && Number.isFinite(mountAny.__gosxScene3DDeformableTimeScale)
        ? Math.max(0, Math.min(4, Number(mountAny.__gosxScene3DDeformableTimeScale)))
        : 1;
      if (defTimeScale <= 0) {
        return activeTargets.size;
      }
      const clampedDt = Math.max(1 / 1200, Math.min(1 / 20, (Number.isFinite(dt) && dt > 0 ? dt : 1 / 60) * defTimeScale));
      let steppedAny = false;
      const envWind = bundle.environment && bundle.environment.wind;
      const dynWind = mountAny && Array.isArray(mountAny.__gosxScene3DDeformableWind) && mountAny.__gosxScene3DDeformableWind.length >= 3
        ? mountAny.__gosxScene3DDeformableWind
        : null;

      const stepQueue: Array<{
        entry: any;
        windVec: [number, number, number];
        dragCoeff: number;
        liftCoeff: number;
        grav: [number, number, number];
        damping: number | undefined;
      }> = [];

      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId)) return;
        const d = entry.def || {};
        const matIn = d.material && typeof d.material === "object" ? d.material : {};
        const solverIn = d.solver && typeof d.solver === "object" ? d.solver : {};
        const friction = Math.max(0, Math.min(2.0, num(matIn.friction ?? d.friction, 0.35)));
        const contactRadius = Math.max(0.002, Math.min(0.25, num(solverIn.contactRadius ?? d.contactRadius, 0.015)));
        if (d.usePhysicsColliders === true) {
          const colCount = packDeformableColliders(bundle, activeTargets, colliderScratch, 64, friction, contactRadius, entry.center);
          entry.system.setColliders(colCount > 0 ? colliderScratch.subarray(0, colCount * 12) : null, colCount);
        } else {
          entry.system.setColliders(null, 0);
        }
        const wc = num(d.windCoupling, 0);
        let windVec: [number, number, number] = [0, 0, 0];
        let dragCoeff = 0;
        let liftCoeff = 0;
        if (wc > 0 && envWind) {
          const ws = num(envWind.speed, num(envWind.strength, 1.5));
          const dirX = num(envWind.directionX, 1);
          const dirY = num(envWind.directionY, 0);
          const dirZ = num(envWind.directionZ, 0.25);
          const dLen = Math.hypot(dirX, dirY, dirZ) || 1;
          windVec = [(dirX / dLen) * ws * wc, (dirY / dLen) * ws * wc, (dirZ / dLen) * ws * wc];
          dragCoeff = 0.0022 * wc;
          liftCoeff = 0.0007 * wc;
        }
        if (wc > 0 && dynWind) {
          const dxW = Number(dynWind[0]) || 0;
          const dyW = Number(dynWind[1]) || 0;
          const dzW = Number(dynWind[2]) || 0;
          if (dxW !== 0 || dyW !== 0 || dzW !== 0) {
            windVec = [windVec[0] + dxW * wc, windVec[1] + dyW * wc, windVec[2] + dzW * wc];
            dragCoeff = Math.max(dragCoeff, 0.0028 * wc);
            liftCoeff = Math.max(liftCoeff, 0.0009 * wc);
          }
        }
        const grav: [number, number, number] = Array.isArray(d.gravity) && d.gravity.length >= 3
          ? [Number(d.gravity[0]) || 0, Number(d.gravity[1]) || 0, Number(d.gravity[2]) || 0]
          : [0, -9.81, 0];
        stepQueue.push({
          entry,
          windVec,
          dragCoeff,
          liftCoeff,
          grav,
          damping: Number.isFinite(Number(d.damping ?? matIn.damping)) ? Number(d.damping ?? matIn.damping) : undefined,
        });
      });

      const canSharePass = stepQueue.length > 1 && typeof encoder.beginComputePass === "function";
      if (canSharePass) {
        for (let qi = 0; qi < stepQueue.length; qi++) {
          const item = stepQueue[qi]!;
          if (typeof item.entry.system.copyPrevPositions === "function") {
            item.entry.system.copyPrevPositions(encoder);
          }
        }
      }
      const sharedComputePass = canSharePass
        ? encoder.beginComputePass({ label: "gosx-deformable-shared-step" })
        : undefined;
      let totalDispatches = 0;
      let maxPasses = 0;
      for (let qi = 0; qi < stepQueue.length; qi++) {
        const item = stepQueue[qi]!;
        const ok = item.entry.system.step(encoder, {
          dt: clampedDt,
          gravity: item.grav,
          wind: item.windVec,
          dragCoeff: item.dragCoeff,
          liftCoeff: item.liftCoeff,
          damping: item.damping,
          inlineTiming,
          sharedComputePass,
          skipSubstepCopy: canSharePass,
        });
        if (ok) {
          steppedAny = true;
          if (typeof item.entry.system.stats === "function") {
            const sysStats = item.entry.system.stats();
            if (sysStats) {
              if (sysStats.modelArch) hostStats.lastModelArch = String(sysStats.modelArch);
              if (Number.isFinite(sysStats.latentDim)) hostStats.lastLatentDim = Number(sysStats.latentDim);
              if (Number.isFinite(sysStats.lastPassesEncoded)) maxPasses = Math.max(maxPasses, Number(sysStats.lastPassesEncoded));
              if (Number.isFinite(sysStats.lastDispatchesEncoded)) totalDispatches += Number(sysStats.lastDispatchesEncoded);
            }
          }
        }
      }
      if (sharedComputePass) {
        sharedComputePass.end();
      }
      if (steppedAny) {
        hostStats.steps++;
        hostStats.lastPassesEncoded = canSharePass ? 1 : maxPasses;
        hostStats.lastDispatchesEncoded = totalDispatches;
        if (stepCpuStart > 0) {
          const elapsed = performance.now() - stepCpuStart;
          hostStats.avgStepCpuMs = hostStats.steps <= 1 ? elapsed : hostStats.avgStepCpuMs * 0.85 + elapsed * 0.15;
        }
        onTelemetry("deformable-sim", 0);
      }
      return activeTargets.size;
    }

    function drawShadows(pass: any, _lightMatrix: any, drawState: any, device: any): number {
      if (disposed || activeTargets.size === 0 || !pass || !device) return 0;
      if (!shadowPipeline) {
        const sInfo = readShadowInfo();
        if (!sInfo || !sInfo.bgl) return 0;
        shadowModule = device.createShaderModule({ label: "gosx-deformable-shadow-vert", code: WGSL_DEFORMABLE_SHADOW_VERTEX });
        shadowPipeline = createValidatedPipeline(device, "render", {
          label: "gosx-deformable-shadow",
          layout: device.createPipelineLayout({ bindGroupLayouts: [sInfo.bgl] }),
          vertex: {
            module: shadowModule,
            entryPoint: "vs_deformable_shadow",
            buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }],
          },
          primitive: { topology: "triangle-list", cullMode: "none" },
          depthStencil: {
            format: "depth24plus",
            depthWriteEnabled: true,
            depthCompare: "less-equal",
            depthBias: 1,
            depthBiasSlopeScale: 1.5,
          },
        });
      }
      const resolved = tryResolvePipeline(shadowPipeline);
      if (!resolved) return 0;
      pass.setPipeline(resolved);
      let drawn = 0;
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId) || entry.castShadow === false || !(entry.indexCount > 0)) return;
        const bufs = entry.system.buffers();
        if (!bufs || !bufs.positions || !bufs.indices) return;
        pass.setVertexBuffer(0, bufs.positions);
        pass.setIndexBuffer(bufs.indices, "uint32");
        pass.drawIndexed(entry.indexCount);
        drawn++;
      });
      if (drawn > 0) hostStats.shadowDraws += drawn;
      return drawn;
    }

    function ensureClothPipeline(format: string, samples: number, doubleSided: boolean, selectiveBloom: boolean): any {
      const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_deformable_api : null;
      if (!api || typeof api.WGSL_DEFORMABLE_CLOTH_SURFACE !== "string") return null;
      if (!clothBindGroupLayout) {
        clothBindGroupLayout = s.device.createBindGroupLayout({
          label: "gosx-deformable-cloth-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", viewDimension: "2d" } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "comparison" } },
          ],
        });
        clothPipelineLayout = s.device.createPipelineLayout({ bindGroupLayouts: [clothBindGroupLayout] });
      }
      if (!clothModule) {
        clothModule = s.device.createShaderModule({ label: "gosx-deformable-cloth-mod", code: api.WGSL_DEFORMABLE_CLOTH_SURFACE });
      }
      const key = format + "|" + samples + "|" + (doubleSided ? "ds" : "ccw") + "|" + (selectiveBloom ? "spec" : "std");
      let pipe = clothPipelines.get(key);
      if (!pipe) {
        pipe = createValidatedPipeline(s.device, "render", {
          label: "gosx-deformable-cloth-" + key,
          layout: clothPipelineLayout,
          vertex: {
            module: clothModule,
            entryPoint: "vs_deformable_cloth",
            buffers: [
              { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
              { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: "float32x3" }] },
              { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: "float32x2" }] },
              { arrayStride: 16, attributes: [{ shaderLocation: 3, offset: 0, format: "float32x4" }] },
            ],
          },
          fragment: {
            module: clothModule,
            entryPoint: "fs_deformable_cloth",
            targets: selectiveBloom ? [{ format }, { format: "rgba16float", writeMask: 0 }] : [{ format }],
          },
          primitive: { topology: "triangle-list", cullMode: doubleSided ? "none" : "back" },
          multisample: { count: samples },
          depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
        });
        clothPipelines.set(key, pipe);
      }
      return pipe;
    }

    function writeEntryDrawState(entry: any, envCtx: ReturnType<typeof resolveDrawEnvironment>, opts: any): void {
      const { env, materials, cam, viewProj, shadowView2D, hasShadowMap, lightMat, shadowTexel, ldx, ldy, ldz, sunIntensity, sunRGBA, sunBias, skyRGBA, gndRGBA, ambIntensity, extraLights } = envCtx;
      const mat = materials[entry.materialIndex] || {};
      const baseRGBA = colorRGBA(mat.baseColor || mat.color, [0.76, 0.22, 0.24, 1.0]);
      const baseR = srgbToLinear(baseRGBA[0]);
      const baseG = srgbToLinear(baseRGBA[1]);
      const baseB = srgbToLinear(baseRGBA[2]);
      const rough = Math.max(0.04, Math.min(0.98, num(mat.roughness, entry.kind === "softbody" ? 0.35 : 0.72)));
      const metalVal = Math.max(0, Math.min(1, num(mat.metalness ?? mat.metallic, entry.kind === "shell" ? 0.92 : 0)));
      const transVal = Math.max(0, Math.min(1, num(mat.transmission, 0)));
      const isOpticalGel = transVal >= 0.1 || (entry.kind === "softbody" && rough <= 0.32 && metalVal < 0.35);
      const isMetallicShell = !isOpticalGel && (metalVal >= 0.5 || entry.kind === "shell");
      const surfaceMode = isOpticalGel ? 2 : (isMetallicShell ? 1 : 0);
      const sheenAmt = mat.sheen !== undefined ? Math.max(0, Math.min(1, num(mat.sheen, 0))) : (surfaceMode === 0 ? 0.24 : 0.0);
      const sheenRGBA: [number, number, number, number] = mat.sheenColor
        ? colorRGBA(mat.sheenColor, [1, 1, 1, 1])
        : [baseRGBA[0] * 0.5 + 0.5, baseRGBA[1] * 0.5 + 0.5, baseRGBA[2] * 0.5 + 0.5, 1];
      const sheenRough = Math.max(0.07, Math.min(1.0, num(mat.sheenRoughness, 0.48)));

      const u: Float32Array = entry.clothUniformF;
      for (let mi = 0; mi < 16; mi++) {
        u[mi] = viewProj ? (Number(viewProj[mi]) || 0) : (mi % 5 === 0 ? 1 : 0);
        u[16 + mi] = mi % 5 === 0 ? 1 : 0;
        u[32 + mi] = lightMat ? (Number(lightMat[mi]) || 0) : (mi % 5 === 0 ? 1 : 0);
      }
      u[48] = num(cam.x, 0); u[49] = num(cam.y, 2); u[50] = num(cam.z, 5);
      u[51] = hasShadowMap && entry.receiveShadow ? 1.0 : 0.0;
      u[52] = ldx; u[53] = ldy; u[54] = ldz; u[55] = sunIntensity;
      u[56] = srgbToLinear(sunRGBA[0]);
      u[57] = srgbToLinear(sunRGBA[1]);
      u[58] = srgbToLinear(sunRGBA[2]);
      u[59] = sunBias;
      u[60] = skyRGBA[0];
      u[61] = skyRGBA[1];
      u[62] = skyRGBA[2];
      u[63] = ambIntensity;
      u[64] = gndRGBA[0];
      u[65] = gndRGBA[1];
      u[66] = gndRGBA[2];
      u[67] = shadowTexel;
      u[68] = baseR; u[69] = baseG; u[70] = baseB; u[71] = rough;
      u[72] = srgbToLinear(sheenRGBA[0]) * sheenAmt;
      u[73] = srgbToLinear(sheenRGBA[1]) * sheenAmt;
      u[74] = srgbToLinear(sheenRGBA[2]) * sheenAmt;
      u[75] = sheenRough;
      const rawAtten = mat.attenuationColor ? colorRGBA(mat.attenuationColor, [1, 1, 1, 1]) : null;
      const isDefaultWhiteAtten = !rawAtten || (
        Math.abs(rawAtten[0] - 1) < 1e-3 &&
        Math.abs(rawAtten[1] - 1) < 1e-3 &&
        Math.abs(rawAtten[2] - 1) < 1e-3
      );
      const sssRGBA = !isDefaultWhiteAtten ? rawAtten : null;
      u[76] = sssRGBA ? srgbToLinear(sssRGBA[0]) : Math.min(1.0, baseR * 1.15 + 0.08);
      u[77] = sssRGBA ? srgbToLinear(sssRGBA[1]) : Math.min(1.0, baseG * 1.05 + 0.05);
      u[78] = sssRGBA ? srgbToLinear(sssRGBA[2]) : Math.min(1.0, baseB * 0.95 + 0.04);
      u[79] = isOpticalGel ? Math.max(0.75, transVal) : (isMetallicShell ? 0.0 : (transVal > 0 ? transVal : 0.24));
      u[80] = isOpticalGel ? 8.0 : (isMetallicShell ? 56.0 : 48.0);
      u[81] = isOpticalGel ? 0.0 : (isMetallicShell ? 0.04 : 0.08);
      u[82] = isOpticalGel ? 6.0 : 12.0;
      u[83] = isOpticalGel ? 0.08 : 0.28;
      u[84] = isOpticalGel ? 0.52 : 0.72;
      u[85] = 0.15;
      u[86] = surfaceMode * 2 + (entry.doubleSided ? 1.0 : 0.0);
      // Negative exposure outputs linear HDR for post-FX; positive applies ACES + sRGB encode.
      u[87] = opts && opts.usePostProcessing ? -1.0 : Math.max(0.01, num(env.exposure, 1.0));
      u[88] = metalVal;
      u[89] = isMetallicShell ? Math.max(0.25, Math.min(0.92, 1.0 - rough * 0.65)) : 0.0;
      u[90] = extraLights.length;
      u[91] = Math.max(1.05, Math.min(2.2, num(mat.ior, 1.46)));
      for (let ei = 0; ei < 4; ei++) {
        const el = ei < extraLights.length ? extraLights[ei]! : null;
        const pOff = 92 + ei * 4;
        const cOff = 108 + ei * 4;
        if (el) {
          u[pOff + 0] = el.x; u[pOff + 1] = el.y; u[pOff + 2] = el.z; u[pOff + 3] = el.type;
          u[cOff + 0] = el.r; u[cOff + 1] = el.g; u[cOff + 2] = el.b; u[cOff + 3] = el.invRange2;
        } else {
          u[pOff + 0] = 0; u[pOff + 1] = 0; u[pOff + 2] = 0; u[pOff + 3] = 0;
          u[cOff + 0] = 0; u[cOff + 1] = 0; u[cOff + 2] = 0; u[cOff + 3] = 0;
        }
      }

      s.device.queue.writeBuffer(entry.clothUniformBuf, 0, u);
      const cmpSampler = readShadowInfo().cmpSampler;
      if (!entry.clothBindGroup || entry.clothBindGroupShadowView !== shadowView2D) {
        entry.clothBindGroup = s.device.createBindGroup({
          label: "gosx-deformable-cloth-bg-" + entry.id,
          layout: clothBindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: entry.clothUniformBuf } },
            { binding: 1, resource: shadowView2D },
            { binding: 2, resource: cmpSampler },
          ],
        });
        entry.clothBindGroupShadowView = shadowView2D;
      }
    }

    function resolveDrawEnvironment(opts: any) {
      const bundle = (opts && opts.bundle) || {};
      const materials: any[] = Array.isArray(opts && opts.materials) ? opts.materials : [];
      const cam = (opts && opts.cam) || { x: 0, y: 2, z: 5 };
      const viewProj = opts && opts.viewProj;
      const sInfo = readShadowInfo();
      const slot0 = sInfo.slot0 || null;
      const shadowView2D = (slot0 && slot0.layerViews && slot0.layerViews[0]) || sInfo.dummyView;
      const hasShadowMap = Boolean(slot0 && slot0.layerViews && slot0.layerViews[0]);
      const lightMat = (slot0 && slot0.cascades && slot0.cascades[0] && slot0.cascades[0].lightMatrix) ||
        (opts && opts.shadowLightMatrix) || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const shadowTexel = 1.0 / Math.max(256, num(slot0 && slot0.size, 2048));

      let keyLight: any = null;
      const extraLights: Array<{ x: number; y: number; z: number; type: number; r: number; g: number; b: number; invRange2: number }> = [];
      let hemiSkyR = 0, hemiSkyG = 0, hemiSkyB = 0;
      let hemiGndR = 0, hemiGndG = 0, hemiGndB = 0;
      let ambLightR = 0, ambLightG = 0, ambLightB = 0;

      const lights: any[] = Array.isArray(bundle.lights) ? bundle.lights : [];
      for (let li = 0; li < lights.length; li++) {
        const lt = lights[li];
        if (!lt) continue;
        const kind = String(lt.kind || "").toLowerCase();
        if (kind === "directional") {
          if (!keyLight) {
            keyLight = lt;
          } else if (extraLights.length < 4) {
            let ex = -num(lt.directionX, 0);
            let ey = -num(lt.directionY, -1);
            let ez = -num(lt.directionZ, 0);
            const eLen = Math.hypot(ex, ey, ez) || 1;
            const eInt = Math.max(0, num(lt.intensity, 1.0));
            const eCol = colorRGBA(lt.color, [1, 1, 1, 1]);
            extraLights.push({
              x: ex / eLen,
              y: ey / eLen,
              z: ez / eLen,
              type: 1.0,
              r: srgbToLinear(eCol[0]) * eInt,
              g: srgbToLinear(eCol[1]) * eInt,
              b: srgbToLinear(eCol[2]) * eInt,
              invRange2: 0.0,
            });
          }
        } else if ((kind === "point" || kind === "spot") && extraLights.length < 4) {
          const pInt = Math.max(0, num(lt.intensity, 1.0));
          const pCol = colorRGBA(lt.color, [1, 1, 1, 1]);
          const range = Math.max(0.5, num(lt.range ?? lt.distance, 18.0));
          extraLights.push({
            x: num(lt.x ?? lt.positionX, 0),
            y: num(lt.y ?? lt.positionY, 2),
            z: num(lt.z ?? lt.positionZ, 0),
            type: 2.0,
            r: srgbToLinear(pCol[0]) * pInt,
            g: srgbToLinear(pCol[1]) * pInt,
            b: srgbToLinear(pCol[2]) * pInt,
            invRange2: 1.0 / (range * range),
          });
        } else if (kind === "hemisphere") {
          const hInt = Math.max(0, num(lt.intensity, 0.5));
          const sC = colorRGBA(lt.skyColor || lt.color, [0.85, 0.9, 1.0, 1.0]);
          const gC = colorRGBA(lt.groundColor, [0.22, 0.2, 0.18, 1.0]);
          hemiSkyR += srgbToLinear(sC[0]) * hInt;
          hemiSkyG += srgbToLinear(sC[1]) * hInt;
          hemiSkyB += srgbToLinear(sC[2]) * hInt;
          hemiGndR += srgbToLinear(gC[0]) * hInt;
          hemiGndG += srgbToLinear(gC[1]) * hInt;
          hemiGndB += srgbToLinear(gC[2]) * hInt;
        } else if (kind === "ambient") {
          const aInt = Math.max(0, num(lt.intensity, 0.2));
          const aC = colorRGBA(lt.color, [1, 1, 1, 1]);
          ambLightR += srgbToLinear(aC[0]) * aInt;
          ambLightG += srgbToLinear(aC[1]) * aInt;
          ambLightB += srgbToLinear(aC[2]) * aInt;
        }
      }

      let ldx = -num(keyLight && keyLight.directionX, -0.45);
      let ldy = -num(keyLight && keyLight.directionY, -0.82);
      let ldz = -num(keyLight && keyLight.directionZ, -0.35);
      const lLen = Math.hypot(ldx, ldy, ldz) || 1;
      ldx /= lLen; ldy /= lLen; ldz /= lLen;
      const sunIntensity = num(keyLight && keyLight.intensity, 2.4);
      const sunRGBA = colorRGBA(keyLight && keyLight.color, [1.0, 0.96, 0.9, 1.0]);
      const sunBias = num(keyLight && keyLight.shadowBias, 0.002);

      const env = bundle.environment || {};
      const skyC = colorRGBA(env.skyColor || env.ambientColor, [0.55, 0.68, 0.88, 1.0]);
      const gndC = colorRGBA(env.groundColor, [0.22, 0.2, 0.18, 1.0]);
      const envSkyInt = num(env.skyIntensity, 0.48);
      const envGndInt = num(env.groundIntensity, 0.35);
      const envAmbInt = num(env.ambientIntensity, 0.25);
      const envSkyScale = Math.max(envSkyInt, envAmbInt, 0.2);

      const skyLin: [number, number, number, number] = [
        srgbToLinear(skyC[0]) * envSkyScale + hemiSkyR + ambLightR,
        srgbToLinear(skyC[1]) * envSkyScale + hemiSkyG + ambLightG,
        srgbToLinear(skyC[2]) * envSkyScale + hemiSkyB + ambLightB,
        1.0,
      ];
      const gndLin: [number, number, number, number] = [
        srgbToLinear(gndC[0]) * envGndInt + hemiGndR + ambLightR,
        srgbToLinear(gndC[1]) * envGndInt + hemiGndG + ambLightG,
        srgbToLinear(gndC[2]) * envGndInt + hemiGndB + ambLightB,
        1.0,
      ];
      const ambIntensity = 1.0;

      return { env, materials, cam, viewProj, shadowView2D, hasShadowMap, lightMat, shadowTexel, ldx, ldy, ldz, sunIntensity, sunRGBA, sunBias, skyRGBA: skyLin, gndRGBA: gndLin, ambIntensity, extraLights };
    }

    function prepareDraw(opts: any): number {
      if (disposed || activeTargets.size === 0 || !s || !s.device) return 0;
      prepareSeq++;
      const envCtx = resolveDrawEnvironment(opts);
      let prepared = 0;
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId) || !(entry.indexCount > 0)) return;
        const pipeHandle = ensureClothPipeline(opts.format, opts.samples, entry.doubleSided, Boolean(opts.selectiveBloom));
        if (!pipeHandle) return;
        writeEntryDrawState(entry, envCtx, opts);
        entry.lastPreparedSeq = prepareSeq;
        prepared++;
      });
      return prepared;
    }

    function drawMain(pass: any, opts: any): number {
      if (disposed || activeTargets.size === 0 || !pass || !s || !s.device) return 0;
      let envCtx: ReturnType<typeof resolveDrawEnvironment> | null = null;
      let drawn = 0;
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId) || !(entry.indexCount > 0)) return;
        const pipeHandle = ensureClothPipeline(opts.format, opts.samples, entry.doubleSided, Boolean(opts.selectiveBloom));
        if (!pipeHandle) return;
        const resolvedPipe = tryResolvePipeline(pipeHandle);
        if (!resolvedPipe) return;
        const bufs = entry.system.buffers();
        if (!bufs || !bufs.positions || !bufs.normals || !bufs.strainAO || !bufs.indices || !entry.uvBuf) return;

        if (entry.lastPreparedSeq !== prepareSeq || prepareSeq === 0) {
          if (!envCtx) envCtx = resolveDrawEnvironment(opts);
          writeEntryDrawState(entry, envCtx, opts);
          entry.lastPreparedSeq = prepareSeq;
        }
        if (!entry.clothBindGroup) return;

        pass.setPipeline(resolvedPipe);
        pass.setBindGroup(0, entry.clothBindGroup);
        pass.setVertexBuffer(0, bufs.positions);
        pass.setVertexBuffer(1, bufs.normals);
        pass.setVertexBuffer(2, entry.uvBuf);
        pass.setVertexBuffer(3, bufs.strainAO);
        pass.setIndexBuffer(bufs.indices, "uint32");
        pass.drawIndexed(entry.indexCount);
        drawn++;
      });
      if (drawn > 0) {
        hostStats.draws += drawn;
        onTelemetry("deformable-cloth", drawn);
      }
      return drawn;
    }

    function renderVelocity(encoder: any, targetView: any, depthView: any, viewProj: any, prevViewProj: any, inlineTiming: boolean): boolean {
      if (disposed || activeTargets.size === 0 || !encoder || !targetView) return false;
      let rendered = false;
      let idx = 0;
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId) || typeof entry.system.renderVelocity !== "function") return;
        const ok = entry.system.renderVelocity(encoder, targetView, depthView, viewProj, prevViewProj, {
          format: "rgba16float",
          depthFormat: "depth24plus",
          loadOp: idx === 0 ? "clear" : "load",
          depthLoadOp: "load",
          depthStoreOp: "store",
          depthWriteEnabled: false,
          depthCompare: "less-equal",
          cullMode: entry.doubleSided ? "none" : "back",
          inlineTiming,
        });
        if (ok) rendered = true;
        idx++;
      });
      return rendered;
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      clearAllEntries();
      weightCache.clear();
      warnedFailedUrls.clear();
      clothPipelines.clear();
      shadowPipeline = null;
      shadowModule = null;
      clothModule = null;
      clothBindGroupLayout = null;
      clothPipelineLayout = null;
    }

    const host = {
      syncAndStep,
      prepareDraw,
      drawShadows,
      drawMain,
      renderVelocity,
      hasActive: () => !disposed && activeTargets.size > 0,
      activeCount: () => (disposed ? 0 : activeTargets.size),
      activeTargetIds: () => activeTargets,
      stats: hostStats,
      dispose,
    };
    if (s) {
      s.deformableHost = host;
      if (s.drawState) s.drawState.deformableHost = host;
    }
    return host;
  }

  const gosxWindow = typeof window !== "undefined" ? (window as any) : null;
  if (gosxWindow && gosxWindow.__gosx_scene3d_deformable_api) {
    gosxWindow.__gosx_scene3d_deformable_api.createDeformableHost = createDeformableHost;
    gosxWindow.__gosx_scene3d_deformable_api._packDeformableColliders = packDeformableColliders;
    gosxWindow.__gosx_scene3d_deformable_api.WGSL_DEFORMABLE_SHADOW_VERTEX = WGSL_DEFORMABLE_SHADOW_VERTEX;
    if (!gosxWindow.__gosx_scene3d_deformable_api.stats) {
      gosxWindow.__gosx_scene3d_deformable_api.stats = {
        systemsCreated: 0,
        steps: 0,
        draws: 0,
        shadowDraws: 0,
        weightsLoaded: 0,
        weightsFailed: 0,
        activeCount: 0,
        lastModelArch: "",
        lastLatentDim: 0,
        lastPassesEncoded: 0,
        lastDispatchesEncoded: 0,
        pipelineCompiles: 0,
        pipelineCacheHits: 0,
        avgStepCpuMs: 0,
      };
    }
  }
})();
