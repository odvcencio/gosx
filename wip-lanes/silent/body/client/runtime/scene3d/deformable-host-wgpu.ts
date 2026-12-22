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
  }

  function defaultNum(val: any, fallback: number): number {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function isFetchableModelURL(url: string): boolean {
    if (!url) return false;
    return /^(https?:\/\/|\/|\.\/|\.\.\/|blob:|data:)/i.test(url);
  }

  function inferLatentDimFromURL(url: string): number {
    if (/(?:^|[-_/])128(?:[-_.]|$)/.test(url)) return 128;
    if (/(?:^|[-_/])32(?:[-_.]|$)/.test(url)) return 32;
    return 96;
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

  // Moves the points of a tet block so that its hull follows the surface of a
  // star-shaped mesh: each point keeps its direction from the centre and its
  // fraction of the way out. A box maps to itself; a direction that misses the
  // surface keeps the block's point.
  function sceneFitTetGridToSurface(grid: Float32Array, bounds: Bounds3D, surface: Float32Array, indices: ArrayLike<number> | null): void {
    const c = [(bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, (bounds.minZ + bounds.maxZ) / 2];
    const h = [Math.max(1e-6, (bounds.maxX - bounds.minX) / 2), Math.max(1e-6, (bounds.maxY - bounds.minY) / 2), Math.max(1e-6, (bounds.maxZ - bounds.minZ) / 2)];
    const count = indices ? indices.length : surface.length / 3;
    const at = (n: number, k: number) => surface[(indices ? indices[n]! : n) * 3 + k]!;
    for (let p = 0; p < grid.length; p += 3) {
      const d = [grid[p]! - c[0]!, grid[p + 1]! - c[1]!, grid[p + 2]! - c[2]!];
      const length = Math.hypot(d[0]!, d[1]!, d[2]!);
      if (length < 1e-6) continue;
      const out = Math.max(Math.abs(d[0]!) / h[0]!, Math.abs(d[1]!) / h[1]!, Math.abs(d[2]!) / h[2]!);
      const x = d[0]! / length, y = d[1]! / length, z = d[2]! / length;
      let far = 0;
      for (let t = 0; t + 2 < count; t += 3) {
        const ax = at(t, 0) - c[0]!, ay = at(t, 1) - c[1]!, az = at(t, 2) - c[2]!;
        const ux = at(t + 1, 0) - c[0]! - ax, uy = at(t + 1, 1) - c[1]! - ay, uz = at(t + 1, 2) - c[2]! - az;
        const vx = at(t + 2, 0) - c[0]! - ax, vy = at(t + 2, 1) - c[1]! - ay, vz = at(t + 2, 2) - c[2]! - az;
        const px = y * vz - z * vy, py = z * vx - x * vz, pz = x * vy - y * vx;
        const det = ux * px + uy * py + uz * pz;
        if (Math.abs(det) < 1e-12) continue;
        const a = -(ax * px + ay * py + az * pz) / det;
        if (a < -1e-5 || a > 1 + 1e-5) continue;
        const qx = -ay * uz + az * uy, qy = -az * ux + ax * uz, qz = -ax * uy + ay * ux;
        const b = (x * qx + y * qy + z * qz) / det;
        if (b < -1e-5 || a + b > 1 + 1e-5) continue;
        far = Math.max(far, (vx * qx + vy * qy + vz * qz) / det);
      }
      if (!(far > 1e-6)) continue;
      grid[p] = c[0]! + x * far * out;
      grid[p + 1] = c[1]! + y * far * out;
      grid[p + 2] = c[2]! + z * far * out;
    }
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

    let surface: Float32Array | null = null;
    if (hasDirectRichMesh) {
      const count = (rawPos.length / 3) | 0;
      const pos = new Float32Array(count * 3);
      // World-baked records retain local indexed positions without a
      // modelMatrix. Recover the transform without reordering authored pins.
      const m = obj.modelMatrix || obj._worldBakedMatrix;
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
      surface = pos;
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
      if (surface && obj.kind !== "box" && obj.kind !== "plane") {
        sceneFitTetGridToSurface(tetGrid.positions, bounds, surface, verts.indices && verts.indices.length >= 3 ? verts.indices : null);
      }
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
    id: string;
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
    turn?: number;
  }

  const deformableColliderLocalBounds = new WeakMap<ArrayLike<number> & object, ReturnType<typeof computePositionBounds>>();

  interface BakedColliderBasis {
    corners: [number, number, number, number];
    inverse: Float64Array;
  }

  const bakedColliderBases = new WeakMap<object, BakedColliderBasis | null>();

  // World-baked rendering retains authored vertices on the record and emits
  // triangles in the same order. The first corner is invariant even if a
  // mirrored transform swaps the second and third corners.
  function deformableBakedColliderBasis(vertices: any, count: number): BakedColliderBasis | null {
    const positions = vertices.positions as Float32Array;
    const indices = vertices.indices;
    const difference = (corner: number, origin: number): [number, number, number] => {
      const a = 3 * (indices ? indices[corner] : corner);
      const b = 3 * (indices ? indices[origin] : origin);
      return [positions[a]! - positions[b]!, positions[a + 1]! - positions[b + 1]!, positions[a + 2]! - positions[b + 2]!];
    };
    const cross = (a: readonly number[], b: readonly number[]): [number, number, number] =>
      [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
    const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
    function farthest(measure: (v: [number, number, number]) => number): number {
      let index = 0;
      let best = 0;
      for (let i = 3; i < count; i += 3) {
        const magnitude = measure(difference(i, 0));
        if (magnitude > best) {
          best = magnitude;
          index = i;
        }
      }
      return index;
    }
    const x = farthest((v) => dot(v, v));
    const a = difference(x, 0);
    const y = farthest((v) => { const n = cross(a, v); return dot(n, n); });
    const b = difference(y, 0);
    const normal = cross(a, b);
    const z = farthest((v) => Math.abs(dot(normal, v)));
    const c = difference(z, 0);
    const det = dot(normal, c);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    return { corners: [0, x, y, z], inverse: Float64Array.from([...cross(b, c), ...cross(c, a), ...normal], (value) => value / det) };
  }

  function deformableBakedColliderMatrix(obj: any, world: ArrayLike<number> | undefined): Float64Array | null {
    const v = obj.vertices;
    const count = obj.vertexCount;
    const offset = 3 * obj.vertexOffset;
    if (!obj._worldBakedBounds || !v?.positions || !world || !(offset >= 0) || !(count >= 12) || offset + 3 * count > world.length) return null;
    let basis = bakedColliderBases.get(v);
    if (basis === undefined) {
      basis = deformableBakedColliderBasis(v, count);
      bakedColliderBases.set(v, basis);
    }
    if (!basis) return null;
    const m = new Float64Array(16);
    const origin = 3 * (v.indices ? v.indices[0] : 0);
    for (let row = 0; row < 3; row++) {
      const first = world[offset + row]!;
      for (let column = 0; column < 3; column++) {
        let value = 0;
        for (let axis = 0; axis < 3; axis++) {
          const corner = basis.corners[axis + 1]!;
          value += (world[offset + 3 * corner + row]! - first) * basis.inverse[3 * axis + column]!;
        }
        m[4 * column + row] = value;
      }
      m[12 + row] = first - m[row]! * v.positions[origin] - m[4 + row]! * v.positions[origin + 1] - m[8 + row]! * v.positions[origin + 2];
    }
    m[15] = 1;
    return m;
  }

  function deformableCapsuleSegment(obj: any, world: ArrayLike<number> | undefined, center: [number, number, number], fallback: [number, number, number]): [number, number, number, number] {
    const m = obj.modelMatrix || obj._worldBakedMatrix || deformableBakedColliderMatrix(obj, world);
    const positions = obj.vertices?.positions;
    if (!m || m.length < 16) {
      const radius = Math.max(0.02, fallback[0], fallback[2]);
      return [0, Math.max(0, fallback[1] - radius), 0, radius];
    }
    let local = positions && deformableColliderLocalBounds.get(positions);
    if (!local && positions?.length >= 3) {
      local = computePositionBounds(positions);
      deformableColliderLocalBounds.set(positions, local);
    }
    if (!local && !Number.isFinite(obj.height)) {
      const radius = Math.max(0.02, fallback[0], fallback[2]);
      return [0, Math.max(0, fallback[1] - radius), 0, radius];
    }
    const xScale = Math.hypot(m[0], m[1], m[2]);
    const yScale = Math.hypot(m[4], m[5], m[6]);
    const zScale = Math.hypot(m[8], m[9], m[10]);
    const localX = local ? (local.maxX - local.minX) * 0.5 : Math.max(obj.radiusTop || 0, obj.radiusBottom || 0);
    const localZ = local ? (local.maxZ - local.minZ) * 0.5 : localX;
    const localY = local ? (local.maxY - local.minY) * 0.5 : obj.height * 0.5;
    const radius = Math.max(0.02, localX * xScale, localZ * zScale);
    if (local) {
      const x = (local.minX + local.maxX) * 0.5;
      const y = (local.minY + local.maxY) * 0.5;
      const z = (local.minZ + local.maxZ) * 0.5;
      for (let axis = 0; axis < 3; axis++) center[axis] = m[axis] * x + m[4 + axis] * y + m[8 + axis] * z + m[12 + axis];
    }
    const half = Math.max(0, localY * yScale - radius) / Math.max(yScale, 1e-8);
    return [m[4] * half, m[5] * half, m[6] * half, radius];
  }

  // Rotates a vector by Euler angles in the engine's X, Y, Z order.
  function sceneEulerRotate(v: number[], e: any): number[] {
    let [x, y, z] = v as [number, number, number];
    const rx = Number(e && e.x) || 0, ry = Number(e && e.y) || 0, rz = Number(e && e.z) || 0;
    [y, z] = [y * Math.cos(rx) - z * Math.sin(rx), y * Math.sin(rx) + z * Math.cos(rx)];
    [x, z] = [x * Math.cos(ry) + z * Math.sin(ry), -x * Math.sin(ry) + z * Math.cos(ry)];
    [x, y] = [x * Math.cos(rz) - y * Math.sin(rz), x * Math.sin(rz) + y * Math.cos(rz)];
    return [x, y, z];
  }

  // The orientation with these three axes as one number for a box record:
  // which quaternion part is largest and the other three in seven bits each.
  // 0 means not rotated.
  function scenePackRotation(ax: number[], ay: number[], az: number[]): number {
    if (ax[0]! > 0.99999 && ay[1]! > 0.99999 && az[2]! > 0.99999) return 0;
    const m00 = ax[0]!, m10 = ax[1]!, m20 = ax[2]!, m01 = ay[0]!, m11 = ay[1]!, m21 = ay[2]!, m02 = az[0]!, m12 = az[1]!, m22 = az[2]!;
    const q = [
      Math.sqrt(Math.max(0, 1 + m00 - m11 - m22)) / 2,
      Math.sqrt(Math.max(0, 1 - m00 + m11 - m22)) / 2,
      Math.sqrt(Math.max(0, 1 - m00 - m11 + m22)) / 2,
      Math.sqrt(Math.max(0, 1 + m00 + m11 + m22)) / 2,
    ];
    let big = 0;
    for (let i = 1; i < 4; i++) if (q[i]! > q[big]!) big = i;
    // The other parts, from the largest one.
    const s = 4 * q[big]!;
    const xy = (m01 + m10) / s, xz = (m02 + m20) / s, yz = (m12 + m21) / s;
    const xw = (m21 - m12) / s, yw = (m02 - m20) / s, zw = (m10 - m01) / s;
    const rest = [[xy, xz, xw], [xy, yz, yw], [xz, yz, zw], [xw, yw, zw]][big]!;
    let code = 0;
    for (let i = 2; i >= 0; i--) code = code * 128 + Math.round(Math.max(-1, Math.min(1, rest[i]! * Math.SQRT2)) * 63) + 63;
    return 1 + big + 4 * code;
  }

  // Records for the Collider3D shapes that the scene declares. A shape of a
  // rigid body follows the mesh with its id.
  function sceneDeclaredColliders(colliders: any[], objects: Map<string, any>): ColliderCandidate[] {
    const out: ColliderCandidate[] = [];
    colliders.forEach((shape: any, order: number) => {
      if (!shape || shape.isTrigger) return;
      const body = objects.get(String(shape.object || ""));
      const m = body && body.modelMatrix;
      const offset = shape.offset || {};
      let center = [Number(offset.x) || 0, Number(offset.y) || 0, Number(offset.z) || 0];
      let axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((a) => sceneEulerRotate(a, shape.rotation));
      if (m && m.length >= 16) {
        // Colliders do not take the mesh's scale.
        const columns = [0, 4, 8].map((c) => {
          const len = Math.hypot(m[c], m[c + 1], m[c + 2]) || 1;
          return [m[c] / len, m[c + 1] / len, m[c + 2] / len];
        });
        const turn = (v: number[]) => [0, 1, 2].map((k) => columns[0]![k]! * v[0]! + columns[1]![k]! * v[1]! + columns[2]![k]! * v[2]!);
        axes = axes.map(turn);
        center = turn(center).map((value, k) => value + m[12 + k]);
      } else if (shape.bodyPosition || shape.bodyRotation) {
        const at = shape.bodyPosition || {};
        axes = axes.map((a) => sceneEulerRotate(a, shape.bodyRotation));
        center = sceneEulerRotate(center, shape.bodyRotation).map((value, k) => value + (Number([at.x, at.y, at.z][k]) || 0));
      }
      const [cx, cy, cz] = center as [number, number, number];
      const base = { id: String(shape.object || "collider:" + order), dist2: 0, order };
      if (shape.shape === "plane") {
        const n = shape.normal || {};
        let normal = [Number(n.x) || 0, Number(n.y) || 0, Number(n.z) || 0];
        const len = Math.hypot(normal[0]!, normal[1]!, normal[2]!);
        normal = len > 1e-8 ? normal.map((value) => value / len) : [0, 1, 0];
        const d = Number(shape.distance) || 0;
        out.push({ ...base, kind: 0, a0: normal[0]!, a1: normal[1]!, a2: normal[2]!, b0: cx + normal[0]! * d, b1: cy + normal[1]! * d, b2: cz + normal[2]! * d, b3: 0 });
      } else if (shape.shape === "sphere") {
        out.push({ ...base, kind: 1, a0: cx, a1: cy, a2: cz, b0: 0, b1: 0, b2: 0, b3: Number(shape.radius) || 0 });
      } else if (shape.shape === "capsule") {
        const half = (Number(shape.height) || 0) / 2, up = axes[1]!;
        out.push({ ...base, kind: 2, a0: cx - up[0]! * half, a1: cy - up[1]! * half, a2: cz - up[2]! * half,
          b0: cx + up[0]! * half, b1: cy + up[1]! * half, b2: cz + up[2]! * half, b3: Number(shape.radius) || 0 });
      } else if (shape.shape === "box") {
        out.push({ ...base, kind: 3, a0: cx, a1: cy, a2: cz, b0: (Number(shape.width) || 0) / 2, b1: (Number(shape.height) || 0) / 2,
          b2: (Number(shape.depth) || 0) / 2, b3: 0.005, turn: scenePackRotation(axes[0]!, axes[1]!, axes[2]!) });
      }
    });
    return out;
  }

  function packDeformableColliders(
    bundle: any,
    skipIds: Set<string>,
    out: Float32Array,
    ids: string[],
    maxCount: number,
    friction: number,
    contactRadius: number,
    entryCenter: [number, number, number],
    startCount = 0,
    declared: any[] | null = null,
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
        if (kind === "plane" || (kind !== "capsule" && kind !== "cylinder" && hy <= 0.06 && hx >= 1.0 && hz >= 1.0) || (/^(floor|ground|plane)/i.test(id) && hy <= 0.25)) {
          planes.push({ id, a0: 0, a1: 1, a2: 0, kind: 0, b0: cx, b1: b.maxY, b2: cz, b3: 0, dist2, order: orderSeq++ });
        } else if (kind === "sphere" || kind === "icosphere") {
          shapes.push({ id, a0: cx, a1: cy, a2: cz, kind: 1, b0: 0, b1: 0, b2: 0, b3: Math.max(0.02, Math.max(hx, hy, hz)), dist2, order: orderSeq++ });
        } else if (kind === "capsule" || kind === "cylinder") {
          const center: [number, number, number] = [cx, cy, cz];
          const [x, y, z, radius] = deformableCapsuleSegment(obj, bundle.worldMeshPositions, center, [hx, hy, hz]);
          shapes.push({ id, a0: center[0] - x, a1: center[1] - y, a2: center[2] - z, kind: 2,
            b0: center[0] + x, b1: center[1] + y, b2: center[2] + z, b3: radius, dist2, order: orderSeq++ });
        } else if (hx > 0.01 && hy > 0.01 && hz > 0.01) {
          shapes.push({ id, a0: cx, a1: cy, a2: cz, kind: 3, b0: hx, b1: hy, b2: hz, b3: 0.005, dist2, order: orderSeq++ });
        }
      }
    };

    if (declared && declared.length) {
      // The scene says what collides, so the meshes are not guessed at.
      const objects = new Map<string, any>();
      for (const list of [bundle && bundle.objects, bundle && bundle.meshObjects]) {
        if (Array.isArray(list)) for (const o of list) if (o && o.id) objects.set(String(o.id), o);
      }
      for (const c of sceneDeclaredColliders(declared, objects)) (c.kind === 0 ? planes : shapes).push(c);
    } else {
      scan(bundle && bundle.meshObjects);
      scan(bundle && bundle.objects);
    }

    shapes.sort((a, b) => (a.dist2 !== b.dist2 ? a.dist2 - b.dist2 : a.order - b.order));

    let count = Math.max(0, Math.min(maxCount, Math.floor(startCount) || 0));
    const emitList = (items: ColliderCandidate[]): void => {
      for (let i = 0; i < items.length && count < maxCount; i++) {
        const c = items[i]!;
        ids[count] = c.id;
        const base = count * 12;
        out[base + 0] = c.a0; out[base + 1] = c.a1; out[base + 2] = c.a2; out[base + 3] = c.kind;
        out[base + 4] = c.b0; out[base + 5] = c.b1; out[base + 6] = c.b2; out[base + 7] = c.b3;
        out[base + 8] = kc; out[base + 9] = friction; out[base + 10] = contactRadius; out[base + 11] = c.turn || 0;
        count++;
      }
    };

    emitList(planes);
    emitList(shapes);
    return count;
  }

  interface BonePinDef { vertex: number; joint: number; bind: [number, number, number]; }
  function isStrictFiniteNumber(value: any): value is number {
    return typeof value === "number" && Number.isFinite(value);
  }
  function validBonePin(p: any): boolean {
    if (!p || typeof p !== "object") return false;
    const vertex = p.vertex, joint = p.joint, bind = p.bind;
    return typeof vertex === "number" && Number.isInteger(vertex) && vertex >= 0
      && typeof joint === "number" && Number.isInteger(joint) && joint >= 0
      && Array.isArray(bind) && bind.length >= 3
      && isStrictFiniteNumber(bind[0]) && isStrictFiniteNumber(bind[1]) && isStrictFiniteNumber(bind[2]);
  }
  function parseBonePins(def: any): BonePinDef[] {
    const raw = def && Array.isArray(def.bonePins) ? def.bonePins : null;
    if (!raw || raw.length === 0) return [];
    const out: BonePinDef[] = [];
    for (let i = 0; i < raw.length; i++) {
      const p: any = raw[i];
      if (!validBonePin(p)) continue;
      out.push({ vertex: p.vertex, joint: p.joint, bind: [p.bind[0], p.bind[1], p.bind[2]] });
    }
    return out;
  }
  function bonePinKeyPart(def: any): string {
    const raw = def && Array.isArray(def.bonePins) ? def.bonePins : null;
    if (!raw || raw.length === 0) return "";
    let part = String(def.skinnedBodyId || "") + "#";
    let valid = 0;
    for (let i = 0; i < raw.length; i++) {
      const p: any = raw[i];
      if (!validBonePin(p)) continue;
      if (valid++ > 0) part += ";";
      part += p.vertex + ":" + p.joint + ":" + p.bind[0] + "," + p.bind[1] + "," + p.bind[2];
    }
    return valid > 0 ? part : "";
  }
  // targets is DENSE: indexed by actual vertex (vertex*3), holding every
  // vertex xyz. Only entries for bone-pinned vertices are overwritten;
  // all other vertices keep their bind-pose copy from geom.positions.
  function applyBonePinsToDenseTargets(
    pins: readonly BonePinDef[],
    jointMatrices: ArrayLike<number>,
    bodyMatrix: ArrayLike<number> | null,
    targets: Float32Array,
  ): boolean {
    let hasTargets = false;
    const jmLength = jointMatrices.length;
    const hasBody = !!bodyMatrix && bodyMatrix.length >= 16;
    for (let bi = 0; bi < pins.length; bi++) {
      const pin = pins[bi]!;
      const off = pin.joint * 16;
      if (!Number.isInteger(pin.joint) || pin.joint < 0 || off < 0 || off + 16 > jmLength) continue;
      let ok = true;
      for (let a = 0; a < 16; a++) {
        if (!isStrictFiniteNumber(jointMatrices[off + a])) { ok = false; break; }
      }
      if (!ok) continue;
      if (hasBody) {
        for (let a = 0; a < 16; a++) {
          if (!isStrictFiniteNumber(bodyMatrix![a])) { ok = false; break; }
        }
        if (!ok) continue;
      }
      const bx = pin.bind[0], by = pin.bind[1], bz = pin.bind[2];
      if (!isStrictFiniteNumber(bx) || !isStrictFiniteNumber(by) || !isStrictFiniteNumber(bz)) continue;
      let tx = jointMatrices[off]! * bx + jointMatrices[off + 4]! * by + jointMatrices[off + 8]! * bz + jointMatrices[off + 12]!;
      let ty = jointMatrices[off + 1]! * bx + jointMatrices[off + 5]! * by + jointMatrices[off + 9]! * bz + jointMatrices[off + 13]!;
      let tz = jointMatrices[off + 2]! * bx + jointMatrices[off + 6]! * by + jointMatrices[off + 10]! * bz + jointMatrices[off + 14]!;
      if (hasBody) {
        const mm = bodyMatrix!;
        const wx = mm[0]! * tx + mm[4]! * ty + mm[8]! * tz + mm[12]!;
        const wy = mm[1]! * tx + mm[5]! * ty + mm[9]! * tz + mm[13]!;
        const wz = mm[2]! * tx + mm[6]! * ty + mm[10]! * tz + mm[14]!;
        tx = wx; ty = wy; tz = wz;
      }
      const rx = Math.fround(tx), ry = Math.fround(ty), rz = Math.fround(tz);
      if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) continue;
      const voff = pin.vertex * 3;
      if (voff < 0 || voff + 3 > targets.length) continue;
      targets[voff] = rx; targets[voff + 1] = ry; targets[voff + 2] = rz;
      hasTargets = true;
    }
    return hasTargets;
  }
  function resolveSkinnedBody(objectMap: Map<string, any>, bodyId: string): any {
    if (!bodyId) return null;
    const direct = objectMap.get(bodyId);
    if (direct && direct.skin && direct.skin.jointMatrices && direct.skin.jointMatrices.length >= 16) return direct;
    const prefix = bodyId + "/";
    let found: any = null;
    objectMap.forEach((o: any) => {
      if (found || !o || !o.id || String(o.id).indexOf(prefix) !== 0) return;
      if (o.skin && o.skin.jointMatrices && o.skin.jointMatrices.length >= 16) found = o;
    });
    return found;
  }
  // The mesh with this id, or the first part ("id/part") of the model with it.
  function resolveDeformableTarget(objectMap: Map<string, any>, targetId: string): any {
    const direct = objectMap.get(targetId);
    if (direct) return direct;
    const prefix = targetId + "/";
    let found: any = null;
    objectMap.forEach((o: any, id: string) => { if (!found && id.indexOf(prefix) === 0) found = o; });
    return found;
  }
  // A model's parts appear only after it loads, so a target must stay missing
  // for some seconds before this says so.
  const missingTargetFrames = new Map<string, number>();
  function sceneWarnMissingDeformableTarget(targetId: string): void {
    const frames = (missingTargetFrames.get(targetId) || 0) + 1;
    missingTargetFrames.set(targetId, frames);
    if (frames === 300) console.warn("[gosx] deformable target " + JSON.stringify(targetId) + " matches no solid mesh or model in the scene");
  }
  interface BoneCapsuleDef { joint: number; a: [number, number, number]; b: [number, number, number]; radius: number; }
  function isFiniteVec3Strict(value: any): value is [number, number, number] {
    return Array.isArray(value) && value.length >= 3 && isStrictFiniteNumber(value[0]) && isStrictFiniteNumber(value[1]) && isStrictFiniteNumber(value[2]);
  }
  function validBoneCapsule(p: any): p is BoneCapsuleDef {
    if (!p || typeof p !== "object") return false;
    return typeof p.joint === "number" && Number.isSafeInteger(p.joint) && p.joint >= 0 && isFiniteVec3Strict(p.a) && isFiniteVec3Strict(p.b) && isStrictFiniteNumber(p.radius) && p.radius > 0;
  }
  function isArrayLikeNumber(value: unknown): value is ArrayLike<number> {
    if (Array.isArray(value)) {
      return typeof value.length === "number" && Number.isInteger(value.length);
    }
    if (ArrayBuffer.isView(value) && !(value instanceof DataView) && "length" in value) {
      const length: unknown = value.length;
      return typeof length === "number" && Number.isInteger(length);
    }
    return false;
  }
  function packBoneColliders(
    objectMap: Map<string, any>,
    def: any,
    out: Float32Array,
    ids: string[],
    startCount: number,
    maxCount: number,
    friction: number,
    contactRadius: number,
  ): number {
    const raw = def && Array.isArray(def.boneCapsules) ? def.boneCapsules : null;
    if (!raw || raw.length === 0) return startCount;
    const bodyId = String(def.skinnedBodyId || "").trim();
    const body = resolveSkinnedBody(objectMap, bodyId);
    if (!body || !body.skin || !body.skin.jointMatrices) return startCount;
    const jointMatrices: ArrayLike<number> = body.skin.jointMatrices;
    const jmLength = jointMatrices.length;
    if (typeof jmLength !== "number" || !Number.isInteger(jmLength) || jmLength < 16) return startCount;
    const rawBodyMatrix = body.modelMatrix;
    let bodyMatrix: ArrayLike<number> | null = null;
    if (rawBodyMatrix !== undefined && rawBodyMatrix !== null) {
      if (!isArrayLikeNumber(rawBodyMatrix)) return startCount;
      const bmLength = rawBodyMatrix.length;
      if (typeof bmLength !== "number" || !Number.isInteger(bmLength) || bmLength < 16) return startCount;
      for (let a = 0; a < 16; a++) if (!isStrictFiniteNumber(rawBodyMatrix[a])) return startCount;
      bodyMatrix = rawBodyMatrix;
    }
    const bodyName = String(body.id || bodyId);
    let count = Math.max(0, Math.min(maxCount, Math.floor(startCount) || 0));
    const kc = 50000.0;
    const transformPoint = (off: number, x: number, y: number, z: number): [number, number, number] => {
      let tx = jointMatrices[off]! * x + jointMatrices[off + 4]! * y + jointMatrices[off + 8]! * z + jointMatrices[off + 12]!;
      let ty = jointMatrices[off + 1]! * x + jointMatrices[off + 5]! * y + jointMatrices[off + 9]! * z + jointMatrices[off + 13]!;
      let tz = jointMatrices[off + 2]! * x + jointMatrices[off + 6]! * y + jointMatrices[off + 10]! * z + jointMatrices[off + 14]!;
      if (bodyMatrix) {
        const wx = bodyMatrix[0]! * tx + bodyMatrix[4]! * ty + bodyMatrix[8]! * tz + bodyMatrix[12]!;
        const wy = bodyMatrix[1]! * tx + bodyMatrix[5]! * ty + bodyMatrix[9]! * tz + bodyMatrix[13]!;
        const wz = bodyMatrix[2]! * tx + bodyMatrix[6]! * ty + bodyMatrix[10]! * tz + bodyMatrix[14]!;
        tx = wx; ty = wy; tz = wz;
      }
      return [tx, ty, tz];
    };
    for (let i = 0; i < raw.length && count < maxCount; i++) {
      const p: any = raw[i];
      if (!validBoneCapsule(p)) continue;
      const off = p.joint * 16;
      if (off < 0 || off + 16 > jmLength) continue;
      let ok = true;
      for (let a = 0; a < 16; a++) {
        if (!isStrictFiniteNumber(jointMatrices[off + a])) { ok = false; break; }
      }
      if (!ok) continue;
      // Composed linear transform C = bodyMatrix * jointMatrix (column-major):
      // column col of C is bodyMatrix-linear applied to column col of the joint.
      let scale = 0;
      for (let col = 0; col < 3; col++) {
        const j0 = jointMatrices[off + 4 * col]!;
        const j1 = jointMatrices[off + 4 * col + 1]!;
        const j2 = jointMatrices[off + 4 * col + 2]!;
        let c0 = j0, c1 = j1, c2 = j2;
        if (bodyMatrix) {
          c0 = bodyMatrix[0]! * j0 + bodyMatrix[4]! * j1 + bodyMatrix[8]! * j2;
          c1 = bodyMatrix[1]! * j0 + bodyMatrix[5]! * j1 + bodyMatrix[9]! * j2;
          c2 = bodyMatrix[2]! * j0 + bodyMatrix[6]! * j1 + bodyMatrix[10]! * j2;
        }
        if (!Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(c2)) { ok = false; break; }
        const len = Math.hypot(c0, c1, c2);
        if (!Number.isFinite(len)) { ok = false; break; }
        if (len > scale) scale = len;
      }
      if (!ok || !(scale > 0)) continue;
      const scaledRadius = p.radius * scale;
      if (!Number.isFinite(scaledRadius) || !(scaledRadius > 0)) continue;
      const aWorld = transformPoint(off, p.a[0], p.a[1], p.a[2]);
      const bWorld = transformPoint(off, p.b[0], p.b[1], p.b[2]);
      const r32 = Math.fround(scaledRadius);
      if (!Number.isFinite(r32) || !(r32 > 0)) continue;
      const vals = [aWorld[0], aWorld[1], aWorld[2], bWorld[0], bWorld[1], bWorld[2]].map((v) => Math.fround(v));
      if (vals.some((v) => !Number.isFinite(v))) continue;
      const base = count * 12;
      if (base + 12 > out.length) break;
      out[base + 0] = vals[0]!; out[base + 1] = vals[1]!; out[base + 2] = vals[2]!; out[base + 3] = 2;
      out[base + 4] = vals[3]!; out[base + 5] = vals[4]!; out[base + 6] = vals[5]!; out[base + 7] = r32;
      out[base + 8] = kc; out[base + 9] = friction; out[base + 10] = contactRadius; out[base + 11] = 0.0;
      ids[count] = bodyName + "#boneCapsule:" + i + ":" + p.joint + ":" + p.a[0] + "," + p.a[1] + "," + p.a[2] + ":" + p.b[0] + "," + p.b[1] + "," + p.b[2] + ":" + p.radius;
      count++;
    }
    return count;
  }
  function buildStructuralConfigKey(geomKey: string, targetId: string, defKind: string, def: any, matIn: any, solverIn: any, num: (v: any, f: number) => number): string {
    const pinned = Array.isArray(def.pinnedVertices) ? def.pinnedVertices.join(",") : "";
    const solverMode = (solverIn.mode || solverIn.solverMode || (typeof def.solver === "string" ? def.solver : "")) === "gd" ? "gd" : "nedo";
    const collisionMode = String(solverIn.collisionMode || def.collisionMode || "").toLowerCase() === "analytical" ? "analytical" : "dat";
    const modelUrl = String(solverIn.optimizerModel ?? def.optimizerModel ?? "").trim();
    const inferredDim = inferLatentDimFromURL(modelUrl);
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
      num(matIn.fractureStretchThreshold, 0),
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
      num(solverIn.selfContactRadius ?? def.selfContactRadius, 0),
      num(solverIn.queryRadius ?? def.queryRadius, 0),
      num(solverIn.datRelaxation ?? def.datRelaxation, 0),
      bonePinKeyPart(def),
    ].join("|");
  }

  // The sea under a body with OceanCoupling, taken at the body's centre as a
  // level surface for the step.
  function sceneDeformableWater(bundle: any, def: any, center: any, cache: any): any {
    const coupling = Number(def.oceanCoupling) || 0;
    const ocean = bundle.environment && bundle.environment.ocean;
    const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_ocean_query : null;
    if (!(coupling > 0) || !ocean || !api || !center) return null;
    if (cache.ocean !== ocean) { cache.ocean = ocean; cache.query = api.create(ocean, "high", ocean.bathymetry || null, true); }
    const at = api.sample(cache.query, center[0], center[2], Number(bundle.timeSeconds) || 0);
    return { height: at.y, coupling, flow: [at.velocity.x, at.velocity.y, at.velocity.z] };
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
      if (res && typeof res.destroy === "function") { try { res.destroy(); } catch (_err) {} }
    });
    const num = deps.number || defaultNum;

    const entries = new Map<string, any>();
    const targetEntries = new Map<string, any>();
    const activeTargets = new Set<string>();
    const weightCache = new Map<string, { state: string; buffer: ArrayBuffer | null; parsed: any; controller: any; startedAt: number }>();
    const warnedFailedUrls = new Set<string>();
    const warnedTimeoutUrls = new Set<string>();
    let lastOptimizerAttr: string | null = null;
    const OPTIMIZER_WAIT_CAP_MS = 8000;
    const colliderScratch = new Float32Array(64 * 12);
    const colliderIDs: string[] = [];
    let shadowModule: any = null;
    let shadowPipeline: any = null;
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

    function nowMonotonic(): number {
      if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
      return Date.now();
    }

    function mountElement(): any {
      const m: any = (s && s.mount) || (s && s.canvas && s.canvas.parentNode) || null;
      return m && typeof m.setAttribute === "function" ? m : null;
    }

    function optimizerStatus(entry: any): string {
      if (!entry || entry.solverMode === "gd" || entry.waitForOptimizer !== true) return "";
      const modelUrl = String(entry.optimizerModel || "");
      if (!isFetchableModelURL(modelUrl)) return "";
      if (entry.weightsAppliedUrl === modelUrl) return "trained";
      const rec = weightCache.get(modelUrl);
      if (!rec) return "fallback";
      if (rec.state === "failed") return "fallback";
      if (entry.optimizerApplyFailed) return "fallback";
      if (rec.state === "ready") return "fallback";
      if (entry.optimizerFallback) return "fallback";
      if (nowMonotonic() - rec.startedAt > OPTIMIZER_WAIT_CAP_MS) {
        entry.optimizerFallback = true;
        if (!warnedTimeoutUrls.has(modelUrl)) {
          warnedTimeoutUrls.add(modelUrl);
          if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn("[gosx] Scene3D deformable optimizer wait timed out for " + modelUrl + "; using fallback.");
          }
        }
        return "fallback";
      }
      return "loading";
    }

    function clearOptimizerAttr(): void {
      if (lastOptimizerAttr === null) return;
      lastOptimizerAttr = null;
      const m = mountElement();
      if (m && typeof m.removeAttribute === "function") m.removeAttribute("data-gosx-deformable-optimizer");
    }

    function refreshOptimizerAttr(): void {
      let agg: string | null = null;
      entries.forEach((entry) => {
        const st = optimizerStatus(entry);
        if (st === "loading") agg = "loading";
        else if (st === "fallback" && agg !== "loading") agg = "fallback";
        else if (st === "trained" && agg === null) agg = "trained";
      });
      if (agg === null) { clearOptimizerAttr(); return; }
      if (agg === lastOptimizerAttr) return;
      lastOptimizerAttr = agg;
      const m = mountElement();
      if (m) m.setAttribute("data-gosx-deformable-optimizer", agg);
    }

    function destroyEntry(entry: any): void {
      if (!entry) return;
      try { entry.system && typeof entry.system.dispose === "function" && entry.system.dispose(); } catch (_err) {}
      entry.drawRecord = null;
      entry.onDrawn = null;
    }

    function clearAllEntries(): void {
      entries.forEach((entry) => destroyEntry(entry));
      entries.clear();
      targetEntries.clear();
      activeTargets.clear();
      hostStats.activeCount = 0;
      if (s && s.drawState) s.drawState.deformableSkipIds = null;
      refreshOptimizerAttr();
    }

    function requestWeights(modelUrl: string): void {
      if (!isFetchableModelURL(modelUrl) || typeof fetch !== "function") return;
      if (weightCache.has(modelUrl)) return;
      const record: { state: string; buffer: ArrayBuffer | null; parsed: any; controller: any; startedAt: number } = { state: "loading", buffer: null, parsed: null, controller: null, startedAt: nowMonotonic() };
      weightCache.set(modelUrl, record);
      let controller: any = null;
      try { if (typeof AbortController !== "undefined") controller = new AbortController(); } catch (_err) {}
      record.controller = controller;
      const fetchPromise: any = controller ? fetch(modelUrl, { signal: controller.signal }) : fetch(modelUrl);
      fetchPromise.then((resp: Response) => {
        if (!resp || !resp.ok) throw new Error("HTTP " + (resp && resp.status));
        return resp.arrayBuffer();
      }).then((buf: ArrayBuffer) => {
        if (disposed) return;
        const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_deformable_api : null;
        const hasParser = api && typeof api.parseNeDOMLL === "function";
        if (hasParser) {
          try {
            record.parsed = api.parseNeDOMLL(buf);
          } catch (parseErr) {
            record.state = "failed";
            record.buffer = null;
            record.parsed = null;
            warnWeightFailure(modelUrl, parseErr);
            refreshOptimizerAttr();
            return;
          }
          if (record.parsed) record.buffer = null;
          else record.buffer = buf;
        } else {
          record.buffer = buf;
          record.parsed = null;
        }
        record.state = "ready";
        const payload = record.parsed || buf;
        entries.forEach((entry) => {
          if (entry && entry.optimizerModel === modelUrl && entry.weightsAppliedUrl !== modelUrl) {
            try {
              entry.system.loadWeights(payload);
              entry.weightsAppliedUrl = modelUrl;
              hostStats.weightsLoaded++;
            } catch (loadErr) {
              entry.optimizerApplyFailed = true;
              warnWeightFailure(modelUrl, loadErr);
            }
          }
        });
        refreshOptimizerAttr();
      }).catch((err: unknown) => {
        if (disposed) return;
        record.state = "failed";
        record.buffer = null;
        record.parsed = null;
        warnWeightFailure(modelUrl, err);
        refreshOptimizerAttr();
      }).finally(() => {
        if (record.controller === controller) record.controller = null;
      });
    }

    const enabledDefs: Array<{ key: string; def: any }> = [];
    const liveKeys = new Set<string>();
    const objectMap = new Map<string, any>();
    const stepQueue: Array<{
      entry: any;
      windVec: [number, number, number];
      dragCoeff: number;
      liftCoeff: number;
      grav: [number, number, number];
      damping: number | undefined;
      pinTargets: Float32Array | null;
      water: any;
    }> = [];
    const FIXED_STEP_DT = 1 / 60;
    const MAX_TICKS_PER_FRAME = 3;
    let simAccumulator = 0;
    let simClockTime = 0;
    let lastSceneTime: number | null = null;

    function syncAndStep(encoder: any, bundle: any, dtOrMeta?: any, frameMetaArg?: any): number {
      const frameMeta = dtOrMeta && typeof dtOrMeta === "object" ? dtOrMeta : frameMetaArg;
      const explicitDt = typeof dtOrMeta === "number" ? dtOrMeta : undefined;
      if (disposed || !s || !s.device || !encoder) return 0;
      const stepCpuStart = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0;
      const defs = bundle && Array.isArray(bundle.deformables) ? bundle.deformables : null;
      const api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_deformable_api : null;
      if (!defs || defs.length === 0 || !api || typeof api.createDeformableSystem !== "function") {
        if (entries.size > 0) clearAllEntries();
        lastSceneTime = null;
        simAccumulator = 0;
        hostStats.lastPassesEncoded = 0;
        hostStats.lastDispatchesEncoded = 0;
        return 0;
      }

      enabledDefs.length = 0;
      liveKeys.clear();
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
        targetEntries.clear();
        if (s.drawState) s.drawState.deformableSkipIds = null;
        hostStats.lastPassesEncoded = 0;
        hostStats.lastDispatchesEncoded = 0;
        refreshOptimizerAttr();
        return 0;
      }

      objectMap.clear();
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
      targetEntries.clear();

      for (let di = 0; di < enabledDefs.length; di++) {
        const item = enabledDefs[di]!;
        const def = item.def;
        const obj = resolveDeformableTarget(objectMap, String(def.targetObjectId));
        if (!obj) {
          sceneWarnMissingDeformableTarget(String(def.targetObjectId));
          continue;
        }
        const targetId = String(obj.id);

        const kindRaw = String(def.kind || "cloth").toLowerCase();
        const defKind: "cloth" | "softbody" | "shell" = (kindRaw === "softbody" || kindRaw === "tet") ? "softbody" : (kindRaw === "shell" ? "shell" : "cloth");
        const matIn = def.material && typeof def.material === "object" ? def.material : {};
        const solverIn = def.solver && typeof def.solver === "object" ? def.solver : {};
        const selfContactRadius = Number(solverIn.selfContactRadius ?? def.selfContactRadius) || undefined;
        const drawBothSides = defKind === "shell" || (defKind === "cloth" && Number(selfContactRadius) > 0) ||
          (defKind === "softbody" ? Boolean(obj.doubleSided) : obj.doubleSided !== false);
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
          const staticPinned: any[] = Array.isArray(def.pinnedVertices) ? def.pinnedVertices : [];
          const geomVertCount = (geom.positions.length / 3) | 0;
          const bonePins = parseBonePins(def).filter((p) => p.vertex < geomVertCount);
          const densePinned: number[] = [];
          let pinTargets: Float32Array | null = null;
          if (bonePins.length > 0) {
            // Dense buffer: a full copy of every vertex position, indexed by
            // actual cloth vertex. The solver reads target_pos[vertex], so a
            // pin-slot-compacted array would scramble non-contiguous pins.
            pinTargets = new Float32Array(geom.positions);
            const seenPins = new Set<number>();
            for (let pi = 0; pi < staticPinned.length; pi++) {
              const pv = Number(staticPinned[pi]);
              if (!Number.isInteger(pv) || pv < 0 || seenPins.has(pv)) continue;
              seenPins.add(pv); densePinned.push(pv);
            }
            for (let bi = 0; bi < bonePins.length; bi++) {
              const bv = bonePins[bi]!.vertex;
              if (seenPins.has(bv)) continue;
              seenPins.add(bv); densePinned.push(bv);
            }
          }
          const pinned = pinTargets ? densePinned : (Array.isArray(def.pinnedVertices) ? def.pinnedVertices : undefined);
          const meshData: any = geom.mode === "tet" && typeof api.buildTetMeshData === "function"
            ? api.buildTetMeshData(geom.positions, geom.tets, pinned, {
                density: Number.isFinite(densityVal) && densityVal > 0 ? densityVal : undefined,
                surfaceTriangles: geom.surfaceTriangles,
              })
            : api.buildClothMeshData(geom.positions, geom.indices, pinned, {
                density: Number.isFinite(densityVal) && densityVal > 0 ? densityVal : undefined,
                thickness: Number.isFinite(thicknessVal) && thicknessVal > 0 ? thicknessVal : undefined,
              });
          const modelUrl = String(solverIn.optimizerModel ?? def.optimizerModel ?? "").trim();
          const solverMode = (solverIn.mode || solverIn.solverMode || (typeof def.solver === "string" ? def.solver : "")) === "gd" ? "gd" : "nedo";
          const cachedW = solverMode === "gd" ? undefined : (modelUrl ? weightCache.get(modelUrl) : undefined);
          const inferredDim = inferLatentDimFromURL(modelUrl);
          const createOpts: any = {
            kind: defKind,
            substeps: Number(solverIn.substeps ?? def.substeps) || undefined,
            iterations: Number(solverIn.iterations ?? def.iterations) || undefined,
            latentDim: Number(solverIn.latentDim ?? def.latentDim) || inferredDim,
            tierIterations: solverIn.tierIterations || def.tierIterations || def.qualityLadder || undefined,
            solverMode,
            collisionMode: String(solverIn.collisionMode || def.collisionMode || "").toLowerCase() === "analytical" ? "analytical" : "dat",
            contactRadius: Number(solverIn.contactRadius ?? def.contactRadius) || undefined,
            selfContactRadius,
            queryRadius: Number(solverIn.queryRadius ?? def.queryRadius) || undefined,
            datRelaxation: Number(solverIn.datRelaxation ?? def.datRelaxation) || undefined,
            damping: Number.isFinite(dampingVal) ? dampingVal : undefined,
            tearStretch: Number(matIn.fractureStretchThreshold) || undefined,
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
            uvs: geom.uvs,
            deferNeDOPipelines: Boolean(modelUrl) && solverMode !== "gd",
            labelPrefix: "gosx-deformable-" + item.key + "-",
            host: hostOpts,
          };
          if (cachedW && cachedW.state === "ready" && (cachedW.parsed || cachedW.buffer)) {
            createOpts.weights = cachedW.parsed || cachedW.buffer;
            hostStats.weightsLoaded++;
          }
          const system = api.createDeformableSystem(s.device, meshData, createOpts);
          hostStats.systemsCreated++;
          const doubleSided = drawBothSides;
          const onDrawn = () => {
            hostStats.draws++;
            onTelemetry("deformable-surface", 1);
          };
          const drawRecord: any = {
            positions: null,
            normals: null,
            uvs: null,
            tangents: null,
            strainAO: null,
            indices: null,
            indexCount: meshData.numTris * 3,
            numVerts: meshData.numVerts,
            doubleSided,
            owner: { id: targetId, directVertices: false, doubleSided },
            bind(pass: any, attr: any): boolean {
              const src = attr.source, c = attr.components;
              const buf = src === "positions" && c === 3 ? drawRecord.positions
                : src === "normals" && c === 3 ? drawRecord.normals
                : src === "uvs" && c === 2 ? drawRecord.uvs
                : src === "tangents" && c === 4 ? drawRecord.tangents
                : src === "custom" && (attr.name === "strainAO" || attr.name === "strain_ao") && c === 4 ? drawRecord.strainAO
                : null;
              if (!buf) return false;
              pass.setVertexBuffer(attr.slot, buf);
              return true;
            },
            draw(pass: any, selenaOnly = false): void {
              if (!selenaOnly) {
                pass.setVertexBuffer(0, drawRecord.positions);
                pass.setVertexBuffer(1, drawRecord.normals);
                pass.setVertexBuffer(2, drawRecord.uvs);
                pass.setVertexBuffer(3, drawRecord.tangents);
              }
              pass.setIndexBuffer(drawRecord.indices, "uint32");
              pass.drawIndexed(drawRecord.indexCount);
              onDrawn();
            },
            onDrawn,
          };
          entry = {
            id: item.key,
            targetObjectId: targetId,
            kind: defKind,
            def,
            configKey: nextConfigKey,
            center: geom.center,
            system,
            onDrawn,
            drawRecord,
            numVerts: meshData.numVerts,
            indexCount: meshData.numTris * 3,
            materialIndex: num(obj.materialIndex, 0),
            doubleSided,
            castShadow: obj.castShadow !== false,
            receiveShadow: obj.receiveShadow !== false,
            lastTier: "",
            optimizerModel: modelUrl,
            solverMode,
            waitForOptimizer: solverMode !== "gd" && solverIn.waitForOptimizer === true,
            optimizerApplyFailed: false,
            optimizerFallback: false,
            weightsAppliedUrl: cachedW && cachedW.state === "ready" ? modelUrl : "",
            geometryKey: geom.geometryKey,
            pinTargets,
            bonePins: pinTargets ? bonePins : null,
            bonePinBodyId: pinTargets ? String(def.skinnedBodyId || "") : "",
          };
          entries.set(item.key, entry);
          if (modelUrl && solverMode !== "gd" && !entry.weightsAppliedUrl) requestWeights(modelUrl);
        } else {
          entry.def = def;
          if (geom) entry.center = geom.center;
          entry.materialIndex = num(obj.materialIndex, 0);
          entry.doubleSided = drawBothSides;
          if (entry.selenaOwner) entry.selenaOwner.doubleSided = entry.doubleSided;
          entry.castShadow = obj.castShadow !== false;
          entry.receiveShadow = obj.receiveShadow !== false;
          const updateSolverMode = (solverIn.mode || solverIn.solverMode || (typeof def.solver === "string" ? def.solver : "")) === "gd" ? "gd" : "nedo";
          entry.solverMode = updateSolverMode;
          entry.waitForOptimizer = updateSolverMode !== "gd" && solverIn.waitForOptimizer === true;
          const nextModelUrl = String(solverIn.optimizerModel ?? def.optimizerModel ?? "").trim();
          if (nextModelUrl !== entry.optimizerModel) {
            const hadWeights = Boolean(entry.weightsAppliedUrl);
            entry.optimizerModel = nextModelUrl;
            entry.weightsAppliedUrl = "";
            entry.optimizerApplyFailed = false;
            entry.optimizerFallback = false;
            const hit = updateSolverMode === "gd" ? undefined : weightCache.get(nextModelUrl);
            if (hit && hit.state === "ready" && (hit.parsed || hit.buffer)) {
              try {
                entry.system.loadWeights(hit.parsed || hit.buffer);
                entry.weightsAppliedUrl = nextModelUrl;
                hostStats.weightsLoaded++;
              } catch (loadErr) {
                entry.optimizerApplyFailed = true;
                if (hadWeights) entry.system.resetWeights();
                warnWeightFailure(nextModelUrl, loadErr);
              }
            } else {
              if (hadWeights) entry.system.resetWeights();
              if (nextModelUrl && updateSolverMode !== "gd") requestWeights(nextModelUrl);
            }
          }
        }

        const tier = String(frameMeta?.qualityActiveTier || frameMeta?.qualityTier || "").trim().toLowerCase();
        if (tier && tier !== "fixed" && tier !== entry.lastTier && typeof entry.system.applyQualityTier === "function") {
          entry.system.applyQualityTier(tier);
          entry.lastTier = tier;
        }
        activeTargets.add(targetId);
        targetEntries.set(targetId, entry);
      }

      if (s.drawState) s.drawState.deformableSkipIds = activeTargets.size > 0 ? activeTargets : null;
      hostStats.activeCount = activeTargets.size;
      refreshOptimizerAttr();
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
      let rawDelta = 0;
      if (frameMeta && Number.isFinite(frameMeta.sceneTime)) {
        const sceneTime = Number(frameMeta.sceneTime);
        if (lastSceneTime === null || sceneTime < lastSceneTime) {
          lastSceneTime = sceneTime;
          rawDelta = 0;
        } else {
          rawDelta = sceneTime - lastSceneTime;
          lastSceneTime = sceneTime;
          if (rawDelta > 0.25) rawDelta = FIXED_STEP_DT;
        }
      } else if (frameMeta && Number.isFinite(frameMeta.displayDeltaMS)) {
        rawDelta = Math.max(0, Math.min(0.25, Number(frameMeta.displayDeltaMS) * 0.001));
      } else if (Number.isFinite(explicitDt)) {
        rawDelta = Math.max(0, Math.min(0.25, explicitDt as number));
      } else {
        rawDelta = FIXED_STEP_DT;
      }
      const scaledDelta = rawDelta * defTimeScale;
      if (scaledDelta > 0) {
        simAccumulator = Math.min(FIXED_STEP_DT * MAX_TICKS_PER_FRAME, simAccumulator + scaledDelta);
      }
      let ticksToRun = Math.min(MAX_TICKS_PER_FRAME, Math.floor((simAccumulator + 1e-6) / FIXED_STEP_DT));
      if (defTimeScale <= 0) {
        ticksToRun = 0;
        simAccumulator = 0;
      } else if (ticksToRun > 0) {
        simAccumulator = Math.max(0, simAccumulator - ticksToRun * FIXED_STEP_DT);
      }
      if (ticksToRun === 0) {
        hostStats.lastPassesEncoded = 0;
        hostStats.lastDispatchesEncoded = 0;
        entries.forEach((entry) => {
          if (activeTargets.has(entry.targetObjectId) && typeof entry.system.copyPrevPositions === "function") {
            entry.system.copyPrevPositions(encoder);
          }
        });
        return activeTargets.size;
      }
      let steppedAny = false;
      const envWind = bundle.environment && bundle.environment.wind;
      const dynWind = mountAny && Array.isArray(mountAny.__gosxScene3DDeformableWind) && mountAny.__gosxScene3DDeformableWind.length >= 3
        ? mountAny.__gosxScene3DDeformableWind
        : null;

      stepQueue.length = 0;
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId)) return;
        if (optimizerStatus(entry) === "loading") return;
        const d = entry.def || {};
        const matIn = d.material && typeof d.material === "object" ? d.material : {};
        const solverIn = d.solver && typeof d.solver === "object" ? d.solver : {};
        const friction = Math.max(0, Math.min(2.0, num(matIn.friction ?? d.friction, 0.35)));
        const contactRadius = Math.max(0.002, Math.min(0.25, num(solverIn.contactRadius ?? d.contactRadius, 0.015)));
        let colCount = 0;
        if (Array.isArray(d.boneCapsules)) {
          colCount = packBoneColliders(objectMap, d, colliderScratch, colliderIDs, 0, 64, friction, contactRadius);
        }
        if (d.usePhysicsColliders === true && colCount < 64) {
          colCount = packDeformableColliders(bundle, activeTargets, colliderScratch, colliderIDs, 64, friction, contactRadius, entry.center, colCount, d.colliders || null);
        }
        if (colCount > 0) {
          entry.system.setColliders(colliderScratch.subarray(0, colCount * 12), colCount, colliderIDs);
        } else {
          entry.system.setColliders(null, 0);
        }
        const wc = Math.max(0, num(d.windCoupling, 0));
        let windVec: [number, number, number] = [0, 0, 0];
        let dragCoeff = 0;
        let liftCoeff = 0;
        if (wc > 0 && envWind) {
          const ws = num(envWind.speed, num(envWind.strength, 1.5));
          const dirX = num(envWind.directionX, 1);
          const dirY = num(envWind.directionY, 0);
          const dirZ = num(envWind.directionZ, 0.25);
          const dLen = Math.hypot(dirX, dirY, dirZ) || 1;
          windVec = [(dirX / dLen) * ws, (dirY / dLen) * ws, (dirZ / dLen) * ws];
          dragCoeff = 0.0022 * wc;
          liftCoeff = 0.0007 * wc;
        }
        if (wc > 0 && dynWind) {
          const dxW = Number(dynWind[0]) || 0;
          const dyW = Number(dynWind[1]) || 0;
          const dzW = Number(dynWind[2]) || 0;
          if (dxW !== 0 || dyW !== 0 || dzW !== 0) {
            windVec = [windVec[0] + dxW, windVec[1] + dyW, windVec[2] + dzW];
            dragCoeff = Math.max(dragCoeff, 0.0028 * wc);
            liftCoeff = Math.max(liftCoeff, 0.0009 * wc);
          }
        }
        const grav: [number, number, number] = Array.isArray(d.gravity) && d.gravity.length >= 3
          ? [Number(d.gravity[0]) || 0, Number(d.gravity[1]) || 0, Number(d.gravity[2]) || 0]
          : [0, -9.81, 0];
        let framePinTargets: Float32Array | null = null;
        if (entry.pinTargets && entry.bonePins && entry.bonePins.length > 0) {
          const body = resolveSkinnedBody(objectMap, String(entry.bonePinBodyId || ""));
          const jm = body && body.skin ? body.skin.jointMatrices : null;
          if (body && jm && jm.length >= 16) {
            const mm = body.modelMatrix && body.modelMatrix.length >= 16 ? body.modelMatrix : null;
            // Dense target buffer already holds bind pose for every vertex;
            // overwrite only pinned vertices at their actual offsets. When
            // no pin produced a valid live point this frame, leave
            // framePinTargets null so nothing is uploaded and pins hold.
            if (applyBonePinsToDenseTargets(entry.bonePins, jm, mm, entry.pinTargets)) {
              framePinTargets = entry.pinTargets;
            }
          }
        }
        stepQueue.push({
          entry,
          windVec,
          dragCoeff,
          liftCoeff,
          grav,
          damping: Number.isFinite(Number(d.damping ?? matIn.damping)) ? Number(d.damping ?? matIn.damping) : undefined,
          pinTargets: framePinTargets,
          water: sceneDeformableWater(bundle, d, entry.center, entry),
        });
      });

      // Snapshot displayed previous positions ONCE per rendered frame across multi-tick catch-up.
      for (let qi = 0; qi < stepQueue.length; qi++) {
        const item = stepQueue[qi]!;
        if (typeof item.entry.system.copyPrevPositions === "function") {
          item.entry.system.copyPrevPositions(encoder);
        }
      }
      const canSharePass = stepQueue.length > 1 && typeof encoder.beginComputePass === "function";
      let totalDispatches = 0;
      let totalPasses = 0;
      const effectiveTicks = stepQueue.length > 0 ? ticksToRun : 0;
      for (let tk = 0; tk < effectiveTicks; tk++) {
        const splatBridgesAfterStep: { bridge: any; item: any }[] = [];
        simClockTime += FIXED_STEP_DT;
        const sharedComputePass = canSharePass
          ? encoder.beginComputePass({ label: "gosx-deformable-shared-step-" + tk })
          : undefined;
        let tickDispatches = 0;
        let tickPasses = 0;
        let steppedThisTick = false;
        for (let qi = 0; qi < stepQueue.length; qi++) {
          const item = stepQueue[qi]!;
          const ok = item.entry.system.step(encoder, {
            dt: FIXED_STEP_DT,
            simTime: simClockTime,
            tickIndex: tk,
            finalTick: tk === effectiveTicks - 1,
            gravity: item.grav,
            wind: item.windVec,
            dragCoeff: item.dragCoeff,
            liftCoeff: item.liftCoeff,
            water: item.water,
            damping: item.damping,
            inlineTiming,
            sharedComputePass,
            skipSubstepCopy: true,
            pinTargets: item.pinTargets || undefined,
          });
          if (ok) {
            steppedAny = true;
            steppedThisTick = true;
            if (tk === effectiveTicks - 1 && item.entry.splatDeformBridge?.afterStep) {
              splatBridgesAfterStep.push({ bridge: item.entry.splatDeformBridge, item });
            }
            if (typeof item.entry.system.stats === "function") {
              const sysStats = item.entry.system.stats();
              if (sysStats) {
                if (sysStats.modelArch) hostStats.lastModelArch = String(sysStats.modelArch);
                if (Number.isFinite(sysStats.latentDim)) hostStats.lastLatentDim = Number(sysStats.latentDim);
                if (Number.isFinite(sysStats.lastPassesEncoded)) tickPasses += Number(sysStats.lastPassesEncoded);
                if (Number.isFinite(sysStats.lastDispatchesEncoded)) tickDispatches += Number(sysStats.lastDispatchesEncoded);
              }
            }
          }
        }
        if (sharedComputePass) {
          sharedComputePass.end();
        }
        for (const { bridge, item } of splatBridgesAfterStep) {
          try { bridge.afterStep(encoder, item.entry.system.buffers().positions, item.entry.targetObjectId ?? item.entry.objectId); } catch { /* rendering can safely retain its undeformed fallback */ }
        }
        if (steppedThisTick) {
          totalDispatches += tickDispatches;
          totalPasses += canSharePass ? 1 : tickPasses;
        }
      }
      if (steppedAny) {
        hostStats.steps++;
        hostStats.lastPassesEncoded = totalPasses;
        hostStats.lastDispatchesEncoded = totalDispatches;
        if (stepCpuStart > 0) {
          const elapsed = performance.now() - stepCpuStart;
          hostStats.avgStepCpuMs = hostStats.steps <= 1 ? elapsed : hostStats.avgStepCpuMs * 0.85 + elapsed * 0.15;
        }
        onTelemetry("deformable-sim", 0);
      } else {
        hostStats.lastPassesEncoded = 0;
        hostStats.lastDispatchesEncoded = 0;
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

    function getDrawRecord(targetObjectId: string): any {
      if (disposed || !targetObjectId || !activeTargets.has(targetObjectId)) return null;
      const entry = targetEntries.get(targetObjectId);
      if (!entry || !(entry.indexCount > 0)) return null;
      const bufs = entry.system && typeof entry.system.buffers === "function" ? entry.system.buffers() : null;
      if (!bufs || !bufs.positions || !bufs.normals || !bufs.uvs || !bufs.tangents || !bufs.indices) return null;
      const rec = entry.drawRecord;
      rec.positions = bufs.positions;
      rec.normals = bufs.normals;
      rec.uvs = bufs.uvs;
      rec.tangents = bufs.tangents;
      rec.strainAO = bufs.strainAO || null;
      rec.indices = bufs.indices;
      rec.indexCount = entry.indexCount;
      rec.numVerts = entry.numVerts;
      rec.doubleSided = rec.owner.doubleSided = entry.doubleSided;
      return rec;
    }

    function drawVelocity(pass: any, viewProj: any, prevViewProj: any, jitter?: [number, number], prevJitter?: [number, number]): number {
      if (disposed || activeTargets.size === 0 || !pass || !viewProj) return 0;
      let drawn = 0;
      const clipJitter: [number, number] = jitter ? [2 * jitter[0], -2 * jitter[1]] : [0, 0];
      const clipPrevJitter: [number, number] = prevJitter ? [2 * prevJitter[0], -2 * prevJitter[1]] : [0, 0];
      entries.forEach((entry) => {
        if (!activeTargets.has(entry.targetObjectId) || typeof entry.system.drawVelocity !== "function") return;
        const ok = entry.system.drawVelocity(pass, viewProj, prevViewProj, {
          format: "rgba16float",
          hasDepth: true,
          depthFormat: "depth24plus",
          depthWriteEnabled: true,
          depthCompare: "less",
          cullMode: entry.doubleSided ? "none" : "back",
          jitter: clipJitter,
          prevJitter: clipPrevJitter,
          encoding: "clipW",
        });
        if (ok) drawn++;
      });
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
      weightCache.forEach((record) => {
        if (record.controller && typeof record.controller.abort === "function") { try { record.controller.abort(); } catch (_err) {} }
      });
      clearAllEntries();
      clearOptimizerAttr();
      weightCache.clear();
      warnedFailedUrls.clear();
      warnedTimeoutUrls.clear();
      shadowPipeline = null;
      shadowModule = null;
    }

    const host = {
      syncAndStep,
      getDrawRecord,
      drawShadows,
      renderVelocity,
      drawVelocity,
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
