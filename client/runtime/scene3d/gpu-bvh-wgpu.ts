/// <reference path="./bvh-refit.ts" />
// Shared GPU BVH storage buffer uploader and WGSL stackless/indexed traversal library.
// Exposed via window.__gosx_scene3d_bvh_wgpu_api.

interface GPUBVHMaterialInput {
  baseColor?: number[];
  opacity?: number;
  roughness?: number;
  metalness?: number;
  ior?: number;
  transmission?: number;
  emissiveColor?: number[];
  emissive?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  sheen?: number;
  sheenColor?: number[];
  sheenRoughness?: number;
  anisotropy?: number;
  anisotropyRotation?: number;
  iridescence?: number;
  iridescenceIOR?: number;
  iridescenceThicknessMax?: number;
  specularIntensity?: number;
}

interface GPUBVHTriangleBuildInput {
  v0: number[];
  v1: number[];
  v2: number[];
  n0?: number[];
  n1?: number[];
  n2?: number[];
  uv0?: number[];
  uv1?: number[];
  uv2?: number[];
  materialIndex?: number;
  objectIndex?: number;
  flags?: number;
}

interface GPUBVHPackData {
  flags: number;
  nodeCount: number;
  triIndexCount: number;
  triCount: number;
  materialCount: number;
  worldMin: [number, number, number];
  worldMax: [number, number, number];
  digestHex: string;
  nodes: Float32Array;
  triIndices: Uint32Array;
  triangles: Float32Array;
  shading: Float32Array;
  materials: Float32Array;
}

interface GPUBVHUploadOptions {
  labelPrefix?: string;
  extraUsage?: number;
  maxTriangles?: number; // Instances that would pass this count are left out; 0 is no limit.
  refitDynamic?: boolean; // Refit the tree, rather than rebuild it, while the same meshes only move or deform.
}

interface GPUBVHBufferSet {
  header: any;
  nodes: any;
  triIndices: any;
  triangles: any;
  shading: any;
  materials: any;
}

interface GPUBVHDirtyEpochs {
  topologyEpoch: number;
  instanceEpoch: number;
  dirtyEpoch: number;
  dirtyInstanceMask: number;
  fullReset: boolean;
}

interface GPUBVHUpdateMeta {
  topology?: boolean;
  instance?: boolean;
  dirtyInstanceMask?: number;
  fullReset?: boolean;
}

interface GPUBVHStats {
  nodeCount: number;
  triIndexCount: number;
  triCount: number;
  materialCount: number;
  totalBytes: number;
  digestHex: string;
  worldMin: [number, number, number];
  worldMax: [number, number, number];
  topologyEpoch: number;
  instanceEpoch: number;
  dirtyEpoch: number;
}

interface GPUBVHResourceHandle {
  update: (packOrBytes: GPUBVHPackData | ArrayBuffer | Uint8Array, meta?: GPUBVHUpdateMeta) => void;
  getBuffers: () => GPUBVHBufferSet;
  getBindGroupLayout: (device?: any, visibility?: number) => any;
  createBindGroup: (device?: any, layout?: any) => any;
  getPack: () => GPUBVHPackData;
  /** After editing getPack().triangles, refit bounds and upload changed rows. */
  refitDirty: (ids: readonly number[] | Uint32Array) => number;
  /** Monotonic counter incremented on BVH topology/rebuild/full-pack updates. */
  getTopologyEpoch: () => number;
  /** Monotonic counter incremented on instance/refit updates. */
  getInstanceEpoch: () => number;
  /** Monotonic counter incremented on any topology or instance mutation. */
  getDirtyEpoch: () => number;
  /** Snapshot of monotonic dirty epochs and last dirty instance bitmask. */
  getDirtyEpochs: () => GPUBVHDirtyEpochs;
  stats: () => GPUBVHStats;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const MAGIC = 0x48564247; // "GBVH"
  const VERSION = 1;
  const HEADER_BYTES = 64;
  const NODE_STRIDE_BYTES = 32;
  const TRI_STRIDE_BYTES = 48;
  const SHADING_STRIDE_BYTES = 64;
  const MATERIAL_STRIDE_BYTES = 96;
  const SAH_BINS = 12;

  const FLAG_SAH = 1 << 0;
  const FLAG_STACKLESS = 1 << 1;

  const WGSL_BVH_STRUCTS = [
    "struct BVHHeader {",
    "    nodeCount: u32,",
    "    triCount: u32,",
    "    materialCount: u32,",
    "    rootIndex: u32,",
    "    worldMin: vec4f,",
    "    worldMax: vec4f,",
    "};",
    "struct BVHNode {",
    "    minX: f32,",
    "    minY: f32,",
    "    minZ: f32,",
    "    meta0: u32,", // leaf: firstTri | interior: missNext
    "    maxX: f32,",
    "    maxY: f32,",
    "    maxZ: f32,",
    "    meta1: u32,", // leaf: triCount (>0) | interior: 0
    "};",
    "struct BVHTriangle {",
    "    v0: vec3f,",
    "    materialIndex: u32,",
    "    e1: vec3f,",
    "    objectIndex: u32,",
    "    e2: vec3f,",
    "    flags: u32,",
    "};",
    "struct BVHTriangleShading {",
    "    n0: vec3f,",
    "    u0: f32,",
    "    n1: vec3f,",
    "    v0: f32,",
    "    n2: vec3f,",
    "    u1: f32,",
    "    v1: f32,",
    "    u2: f32,",
    "    v2: f32,",
    "    area: f32,",
    "};",
    "struct BVHMaterial {",
    "    baseColorOpacity: vec4f,",      // linear rgb, opacity
    "    pbrParams: vec4f,",             // roughness, metalness, ior, transmission
    "    emissiveColorStrength: vec4f,", // emissive rgb, strength
    "    coatSheen: vec4f,",             // clearcoat, clearcoatRoughness, sheen, sheenRoughness
    "    sheenColorAniso: vec4f,",       // sheenColor rgb, anisotropy + 4 * rotation in 1/1024 turns
    "    extraLobes: vec4f,",            // iridescence, iridescenceIOR, iridescenceThicknessMax, specularIntensity
    "};",
    "struct BVHHit {",
    "    t: f32,",
    "    u: f32,",
    "    v: f32,",
    "    triIndex: u32,",
    "    materialIndex: u32,",
    "    objectIndex: u32,",
    "    hit: u32,",
    "    _pad: u32,",
    "};",
    "struct BVHSurfaceSample {",
    "    normal: vec3f,",
    "    geoNormal: vec3f,",
    "    tangent: vec3f,",
    "    bitangent: vec3f,",
    "    uv: vec2f,",
    "    materialIndex: u32,",
    "    frontFace: u32,",
    "};",
  ].join("\n");

  const WGSL_BVH_INTERSECT_COMMON = [
    "fn bvhSafeInvDir(dir: vec3f) -> vec3f {",
    "    let eps = vec3f(1e-20);",
    "    let s = select(dir, eps, abs(dir) < eps);",
    "    return 1.0 / s;",
    "}",
    "fn bvhIntersectAABB(origin: vec3f, invDir: vec3f, bmin: vec3f, bmax: vec3f, tMin: f32, tMax: f32) -> f32 {",
    "    let t0 = (bmin - origin) * invDir;",
    "    let t1 = (bmax - origin) * invDir;",
    "    let tsmall = min(t0, t1);",
    "    let tbig = max(t0, t1);",
    "    let near = max(tMin, max(tsmall.x, max(tsmall.y, tsmall.z)));",
    "    let far = min(tMax, min(tbig.x, min(tbig.y, tbig.z)));",
    "    return select(1e30, near, near <= far);",
    "}",
    "fn bvhIntersectTriangle(origin: vec3f, dir: vec3f, tri: BVHTriangle, tMin: f32, tMax: f32) -> vec4f {",
    "    let pvec = cross(dir, tri.e2);",
    "    let det = dot(tri.e1, pvec);",
    "    if (abs(det) < 1e-10) { return vec4f(1e30, 0.0, 0.0, 0.0); }",
    "    let invDet = 1.0 / det;",
    "    let tvec = origin - tri.v0;",
    "    let u = dot(tvec, pvec) * invDet;",
    "    if (u < -1e-6 || u > 1.0 + 1e-6) { return vec4f(1e30, 0.0, 0.0, 0.0); }",
    "    let qvec = cross(tvec, tri.e1);",
    "    let v = dot(dir, qvec) * invDet;",
    "    if (v < -1e-6 || u + v > 1.0 + 1e-6) { return vec4f(1e30, 0.0, 0.0, 0.0); }",
    "    let t = dot(tri.e2, qvec) * invDet;",
    "    if (t < tMin || t > tMax) { return vec4f(1e30, 0.0, 0.0, 0.0); }",
    "    return vec4f(t, clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0), 1.0);",
    "}",
    "fn bvhSampleSurface(hit: BVHHit, rayDir: vec3f) -> BVHSurfaceSample {",
    "    let tri = bvhTriangles[hit.triIndex];",
    "    let sh = bvhShading[hit.triIndex];",
    "    let w = max(1.0 - hit.u - hit.v, 0.0);",
    "    let rawGeoN = cross(tri.e1, tri.e2);",
    "    let geoLen = length(rawGeoN);",
    "    var geoN = select(vec3f(0.0, 1.0, 0.0), rawGeoN / max(geoLen, 1e-12), geoLen > 1e-12);",
    "    var n = sh.n0 * w + sh.n1 * hit.u + sh.n2 * hit.v;",
    "    let nLen = length(n);",
    "    n = select(geoN, n / max(nLen, 1e-12), nLen > 1e-12);",
    "    let frontFace = select(0u, 1u, dot(rayDir, geoN) < 0.0);",
    "    if (frontFace == 0u) { geoN = -geoN; n = -n; }",
    "    let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n.y) < 0.99);",
    "    var tangent = normalize(cross(up, n));",
    "    var bitangent = cross(n, tangent);",
    // Anisotropic highlights follow the texture's u axis, as in the raster.
    "    let d1 = vec2f(sh.u1 - sh.u0, sh.v1 - sh.v0); let d2 = vec2f(sh.u2 - sh.u0, sh.v2 - sh.v0);",
    "    let det = d1.x * d2.y - d2.x * d1.y;",
    "    if (abs(det) > 1e-12) {",
    "        let t = (tri.e1 * d2.y - tri.e2 * d1.y) / det;",
    "        let along = t - n * dot(n, t);",
    "        if (length(along) > 1e-6) {",
    "            tangent = normalize(along);",
    "            bitangent = cross(n, tangent) * select(-1.0, 1.0, dot(cross(n, tangent), (tri.e2 * d1.x - tri.e1 * d2.x) / det) >= 0.0);",
    "        }",
    "    }",
    "    let uv = vec2f(sh.u0, sh.v0) * w + vec2f(sh.u1, sh.v1) * hit.u + vec2f(sh.u2, sh.v2) * hit.v;",
    "    return BVHSurfaceSample(n, geoN, tangent, bitangent, uv, tri.materialIndex, frontFace);",
    "}",
  ].join("\n");

  const WGSL_BVH_TRAVERSAL_INDEXED = [
    "fn bvhTraceIndexedClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit {",
    "    var best = BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u);",
    "    if (bvhHeader.nodeCount == 0u || bvhHeader.triCount == 0u) { return best; }",
    "    let invDir = bvhSafeInvDir(dir);",
    "    var stack: array<u32, 64>; var tStack: array<f32, 64>;",
    "    var sp: u32 = 1u;",
    "    stack[0] = bvhHeader.rootIndex;",
    "    tStack[0] = tMin;",
    "    while (sp > 0u) {",
    "        sp -= 1u;",
    "        let idx = stack[sp]; let boxT = tStack[sp];",
    "        let node = bvhNodes[idx];",
    "        if (boxT >= 1e29 || boxT > best.t) { continue; }",
    "        if (node.meta1 > 0u) {",
    "            let endIdx = node.meta0 + node.meta1;",
    "            for (var k = node.meta0; k < endIdx; k += 1u) {",
    "                let triIdx = bvhTriIndices[k];",
    "                let tri = bvhTriangles[triIdx];",
    "                let res = bvhIntersectTriangle(origin, dir, tri, tMin, best.t);",
    "                if (res.w > 0.5 && res.x < best.t) {",
    "                    best = BVHHit(res.x, res.y, res.z, triIdx, tri.materialIndex, tri.objectIndex, 1u, 0u);",
    "                }",
    "            }",
    "            continue;",
    "        }",
    "        let leftIdx = idx + 1u;",
    "        let leftNode = bvhNodes[leftIdx];",
    "        let rightIdx = select(leftNode.meta0, leftIdx + 1u, leftNode.meta1 > 0u);",
    "        let rightNode = bvhNodes[rightIdx];",
    "        let tLeft = bvhIntersectAABB(origin, invDir, vec3f(leftNode.minX, leftNode.minY, leftNode.minZ), vec3f(leftNode.maxX, leftNode.maxY, leftNode.maxZ), tMin, best.t);",
    "        let tRight = bvhIntersectAABB(origin, invDir, vec3f(rightNode.minX, rightNode.minY, rightNode.minZ), vec3f(rightNode.maxX, rightNode.maxY, rightNode.maxZ), tMin, best.t);",
    "        if (tLeft < 1e29 && tRight < 1e29) {",
    "            if (tLeft <= tRight) {",
    "                if (sp < 63u) { stack[sp] = rightIdx; tStack[sp] = tRight; stack[sp + 1u] = leftIdx; tStack[sp + 1u] = tLeft; sp += 2u; }",
    "            } else {",
    "                if (sp < 63u) { stack[sp] = leftIdx; tStack[sp] = tLeft; stack[sp + 1u] = rightIdx; tStack[sp + 1u] = tRight; sp += 2u; }",
    "            }",
    "        } else if (tLeft < 1e29) {",
    "            if (sp < 64u) { stack[sp] = leftIdx; tStack[sp] = tLeft; sp += 1u; }",
    "        } else if (tRight < 1e29) {",
    "            if (sp < 64u) { stack[sp] = rightIdx; tStack[sp] = tRight; sp += 1u; }",
    "        }",
    "    }",
    "    return best;",
    "}",
  ].join("\n");

  const WGSL_BVH_TRAVERSAL_STACKLESS = [
    "fn bvhTraceStacklessClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit {",
    "    var best = BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u);",
    "    let nodeCount = bvhHeader.nodeCount;",
    "    if (nodeCount == 0u || bvhHeader.triCount == 0u) { return best; }",
    "    let invDir = bvhSafeInvDir(dir);",
    "    var idx: u32 = bvhHeader.rootIndex;",
    "    while (idx < nodeCount) {",
    "        let node = bvhNodes[idx];",
    "        let boxT = bvhIntersectAABB(origin, invDir, vec3f(node.minX, node.minY, node.minZ), vec3f(node.maxX, node.maxY, node.maxZ), tMin, best.t);",
    "        if (boxT >= 1e29) {",
    "            idx = select(node.meta0, idx + 1u, node.meta1 > 0u);",
    "            continue;",
    "        }",
    "        if (node.meta1 > 0u) {",
    "            let endIdx = node.meta0 + node.meta1;",
    "            for (var k = node.meta0; k < endIdx; k += 1u) {",
    "                let triIdx = bvhTriIndices[k];",
    "                let tri = bvhTriangles[triIdx];",
    "                let res = bvhIntersectTriangle(origin, dir, tri, tMin, best.t);",
    "                if (res.w > 0.5 && res.x < best.t) {",
    "                    best = BVHHit(res.x, res.y, res.z, triIdx, tri.materialIndex, tri.objectIndex, 1u, 0u);",
    "                }",
    "            }",
    "        }",
    "        idx += 1u;",
    "    }",
    "    return best;",
    "}",
    "fn bvhTraceAnyHit(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> bool {",
    "    let nodeCount = bvhHeader.nodeCount;",
    "    if (nodeCount == 0u || bvhHeader.triCount == 0u) { return false; }",
    "    let invDir = bvhSafeInvDir(dir);",
    "    var idx: u32 = bvhHeader.rootIndex;",
    "    while (idx < nodeCount) {",
    "        let node = bvhNodes[idx];",
    "        let boxT = bvhIntersectAABB(origin, invDir, vec3f(node.minX, node.minY, node.minZ), vec3f(node.maxX, node.maxY, node.maxZ), tMin, tMax);",
    "        if (boxT >= 1e29) {",
    "            idx = select(node.meta0, idx + 1u, node.meta1 > 0u);",
    "            continue;",
    "        }",
    "        if (node.meta1 > 0u) {",
    "            let endIdx = node.meta0 + node.meta1;",
    "            for (var k = node.meta0; k < endIdx; k += 1u) {",
    "                let triIdx = bvhTriIndices[k];",
    "                let res = bvhIntersectTriangle(origin, dir, bvhTriangles[triIdx], tMin, tMax);",
    "                if (res.w > 0.5) { return true; }",
    "            }",
    "        }",
    "        idx += 1u;",
    "    }",
    "    return false;",
    "}",
  ].join("\n");

  const WGSL_BVH_LIBRARY = [
    WGSL_BVH_STRUCTS,
    WGSL_BVH_INTERSECT_COMMON,
    WGSL_BVH_TRAVERSAL_INDEXED,
    WGSL_BVH_TRAVERSAL_STACKLESS,
  ].join("\n");

  function buildTraversalWGSL(opts?: { group?: number; baseBinding?: number; mode?: "both" | "indexed" | "stackless" }): string {
    const group = opts && typeof opts.group === "number" ? opts.group | 0 : 0;
    const base = opts && typeof opts.baseBinding === "number" ? opts.baseBinding | 0 : 0;
    const mode = (opts && opts.mode) || "both";
    const bindings = [
      `@group(${group}) @binding(${base + 0}) var<uniform> bvhHeader: BVHHeader;`,
      `@group(${group}) @binding(${base + 1}) var<storage, read> bvhNodes: array<BVHNode>;`,
      `@group(${group}) @binding(${base + 2}) var<storage, read> bvhTriIndices: array<u32>;`,
      `@group(${group}) @binding(${base + 3}) var<storage, read> bvhTriangles: array<BVHTriangle>;`,
      `@group(${group}) @binding(${base + 4}) var<storage, read> bvhShading: array<BVHTriangleShading>;`,
      `@group(${group}) @binding(${base + 5}) var<storage, read> bvhMaterials: array<BVHMaterial>;`,
    ].join("\n");
    const parts = [WGSL_BVH_STRUCTS, bindings, WGSL_BVH_INTERSECT_COMMON];
    if (mode === "indexed" || mode === "both") parts.push(WGSL_BVH_TRAVERSAL_INDEXED);
    if (mode === "stackless" || mode === "both") parts.push(WGSL_BVH_TRAVERSAL_STACKLESS);
    return parts.join("\n");
  }

  function align16(n: number): number {
    return (n + 15) & ~15;
  }

  function fnv1a64Hex(bytes: Uint8Array): string {
    let h = 14695981039346656037n;
    const prime = 1099511628211n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < bytes.length; i++) {
      h = ((h ^ BigInt(bytes[i]!)) * prime) & mask;
    }
    return h.toString(16).padStart(16, "0");
  }

  function fnv1a64BigInt(bytes: Uint8Array): bigint {
    let h = 14695981039346656037n;
    const prime = 1099511628211n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < bytes.length; i++) {
      h = ((h ^ BigInt(bytes[i]!)) * prime) & mask;
    }
    return h;
  }

  function toUint8View(input: ArrayBuffer | Uint8Array): Uint8Array {
    if (input instanceof Uint8Array) return input;
    return new Uint8Array(input);
  }

  function decodePack(input: ArrayBuffer | Uint8Array): GPUBVHPackData {
    const bytes = toUint8View(input);
    if (bytes.byteLength < HEADER_BYTES) {
      throw new Error("GPUBVHPack binary truncated");
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = dv.getUint32(0, true);
    if (magic !== MAGIC) {
      throw new Error("Invalid GPUBVHPack magic");
    }
    const version = dv.getUint32(4, true);
    if (version !== VERSION) {
      throw new Error(`Unsupported GPUBVHPack version: ${version}`);
    }
    const flags = dv.getUint32(8, true);
    const nodeCount = dv.getUint32(12, true);
    const triIndexCount = dv.getUint32(16, true);
    const triCount = dv.getUint32(20, true);
    const materialCount = dv.getUint32(24, true);
    const digestLo = BigInt(dv.getUint32(32, true));
    const digestHi = BigInt(dv.getUint32(36, true));
    const digest = digestLo | (digestHi << 32n);

    const nodeBytes = nodeCount * NODE_STRIDE_BYTES;
    const idxBytes = align16(triIndexCount * 4);
    const triBytes = triCount * TRI_STRIDE_BYTES;
    const shadeBytes = triCount * SHADING_STRIDE_BYTES;
    const matBytes = materialCount * MATERIAL_STRIDE_BYTES;
    const expected = HEADER_BYTES + nodeBytes + idxBytes + triBytes + shadeBytes + matBytes;
    if (bytes.byteLength !== expected) {
      throw new Error(`GPUBVHPack byte length mismatch: expected ${expected}, got ${bytes.byteLength}`);
    }
    const actualDigest = fnv1a64BigInt(bytes.subarray(HEADER_BYTES));
    if (actualDigest !== digest) {
      throw new Error("GPUBVHPack digest mismatch");
    }

    const worldMin: [number, number, number] = [dv.getFloat32(40, true), dv.getFloat32(44, true), dv.getFloat32(48, true)];
    const worldMax: [number, number, number] = [dv.getFloat32(52, true), dv.getFloat32(56, true), dv.getFloat32(60, true)];

    const copyFloats = (off: number, count: number): Float32Array => {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = dv.getFloat32(off + i * 4, true);
      return out;
    };
    const copyNodes = (off: number, count: number): Float32Array => {
      const words = count * 8;
      const out = new Float32Array(words);
      const u32 = new Uint32Array(out.buffer);
      for (let i = 0; i < count; i++) {
        const bo = off + i * NODE_STRIDE_BYTES;
        const wo = i * 8;
        out[wo + 0] = dv.getFloat32(bo + 0, true);
        out[wo + 1] = dv.getFloat32(bo + 4, true);
        out[wo + 2] = dv.getFloat32(bo + 8, true);
        u32[wo + 3] = dv.getUint32(bo + 12, true);
        out[wo + 4] = dv.getFloat32(bo + 16, true);
        out[wo + 5] = dv.getFloat32(bo + 20, true);
        out[wo + 6] = dv.getFloat32(bo + 24, true);
        u32[wo + 7] = dv.getUint32(bo + 28, true);
      }
      return out;
    };
    const copyTriangles = (off: number, count: number): Float32Array => {
      const out = new Float32Array(count * 12);
      const u32 = new Uint32Array(out.buffer);
      for (let i = 0; i < count; i++) {
        const bo = off + i * TRI_STRIDE_BYTES;
        const wo = i * 12;
        out[wo + 0] = dv.getFloat32(bo + 0, true);
        out[wo + 1] = dv.getFloat32(bo + 4, true);
        out[wo + 2] = dv.getFloat32(bo + 8, true);
        u32[wo + 3] = dv.getUint32(bo + 12, true);
        out[wo + 4] = dv.getFloat32(bo + 16, true);
        out[wo + 5] = dv.getFloat32(bo + 20, true);
        out[wo + 6] = dv.getFloat32(bo + 24, true);
        u32[wo + 7] = dv.getUint32(bo + 28, true);
        out[wo + 8] = dv.getFloat32(bo + 32, true);
        out[wo + 9] = dv.getFloat32(bo + 36, true);
        out[wo + 10] = dv.getFloat32(bo + 40, true);
        u32[wo + 11] = dv.getUint32(bo + 44, true);
      }
      return out;
    };

    let off = HEADER_BYTES;
    const nodes = copyNodes(off, nodeCount);
    off += nodeBytes;
    const triIndices = new Uint32Array(triIndexCount);
    for (let i = 0; i < triIndexCount; i++) triIndices[i] = dv.getUint32(off + i * 4, true);
    off += idxBytes;
    const triangles = copyTriangles(off, triCount);
    off += triBytes;
    const shading = copyFloats(off, triCount * 16);
    off += shadeBytes;
    const materials = copyFloats(off, materialCount * 24);

    return {
      flags,
      nodeCount,
      triIndexCount,
      triCount,
      materialCount,
      worldMin,
      worldMax,
      digestHex: digest.toString(16).padStart(16, "0"),
      nodes,
      triIndices,
      triangles,
      shading,
      materials,
    };
  }

  function encodePack(pack: GPUBVHPackData): Uint8Array {
    const nodeBytes = pack.nodeCount * NODE_STRIDE_BYTES;
    const idxBytes = align16(pack.triIndexCount * 4);
    const triBytes = pack.triCount * TRI_STRIDE_BYTES;
    const shadeBytes = pack.triCount * SHADING_STRIDE_BYTES;
    const matBytes = pack.materialCount * MATERIAL_STRIDE_BYTES;
    const out = new Uint8Array(HEADER_BYTES + nodeBytes + idxBytes + triBytes + shadeBytes + matBytes);
    const dv = new DataView(out.buffer);

    dv.setUint32(0, MAGIC, true);
    dv.setUint32(4, VERSION, true);
    dv.setUint32(8, pack.flags >>> 0, true);
    dv.setUint32(12, pack.nodeCount >>> 0, true);
    dv.setUint32(16, pack.triIndexCount >>> 0, true);
    dv.setUint32(20, pack.triCount >>> 0, true);
    dv.setUint32(24, pack.materialCount >>> 0, true);
    dv.setUint32(28, 0, true);
    dv.setFloat32(40, pack.worldMin[0], true);
    dv.setFloat32(44, pack.worldMin[1], true);
    dv.setFloat32(48, pack.worldMin[2], true);
    dv.setFloat32(52, pack.worldMax[0], true);
    dv.setFloat32(56, pack.worldMax[1], true);
    dv.setFloat32(60, pack.worldMax[2], true);

    let off = HEADER_BYTES;
    out.set(new Uint8Array(pack.nodes.buffer, pack.nodes.byteOffset, Math.min(nodeBytes, pack.nodes.byteLength)), off);
    off += nodeBytes;
    out.set(new Uint8Array(pack.triIndices.buffer, pack.triIndices.byteOffset, Math.min(pack.triIndexCount * 4, pack.triIndices.byteLength)), off);
    off += idxBytes;
    out.set(new Uint8Array(pack.triangles.buffer, pack.triangles.byteOffset, Math.min(triBytes, pack.triangles.byteLength)), off);
    off += triBytes;
    out.set(new Uint8Array(pack.shading.buffer, pack.shading.byteOffset, Math.min(shadeBytes, pack.shading.byteLength)), off);
    off += shadeBytes;
    out.set(new Uint8Array(pack.materials.buffer, pack.materials.byteOffset, Math.min(matBytes, pack.materials.byteLength)), off);

    const digest = fnv1a64BigInt(out.subarray(HEADER_BYTES));
    dv.setUint32(32, Number(digest & 0xffffffffn), true);
    dv.setUint32(36, Number((digest >> 32n) & 0xffffffffn), true);
    return out;
  }

  function clamp01Local(v: number): number {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function packMaterialArray(materials?: GPUBVHMaterialInput[]): { data: Float32Array; count: number } {
    const list: GPUBVHMaterialInput[] = materials && materials.length > 0 ? materials : [{}];
    const data = new Float32Array(list.length * 24);
    for (let i = 0; i < list.length; i++) {
      const m = list[i] || {};
      const o = i * 24;
      const bc = m.baseColor || [0.8, 0.8, 0.8];
      data[o + 0] = bc[0] ?? 0.8;
      data[o + 1] = bc[1] ?? 0.8;
      data[o + 2] = bc[2] ?? 0.8;
      data[o + 3] = m.opacity != null ? clamp01Local(m.opacity) : 1.0;

      data[o + 4] = m.roughness != null ? Math.max(0.04, Math.min(1.0, m.roughness)) : 0.5;
      data[o + 5] = m.metalness != null ? clamp01Local(m.metalness) : 0.0;
      data[o + 6] = m.ior != null ? Math.max(1.0, m.ior) : 1.5;
      data[o + 7] = m.transmission != null ? clamp01Local(m.transmission) : 0.0;

      const ec = m.emissiveColor || [0, 0, 0];
      data[o + 8] = ec[0] ?? 0;
      data[o + 9] = ec[1] ?? 0;
      data[o + 10] = ec[2] ?? 0;
      data[o + 11] = m.emissive != null ? Math.max(0, m.emissive) : 0;

      data[o + 12] = m.clearcoat != null ? clamp01Local(m.clearcoat) : 0.0;
      data[o + 13] = m.clearcoatRoughness != null ? Math.max(0.04, Math.min(1.0, m.clearcoatRoughness)) : 0.04;
      data[o + 14] = m.sheen != null ? clamp01Local(m.sheen) : 0.0;
      data[o + 15] = m.sheenRoughness != null ? Math.max(0.07, Math.min(1.0, m.sheenRoughness)) : 0.5;

      const sc = m.sheenColor || [0, 0, 0];
      data[o + 16] = sc[0] ?? 0;
      data[o + 17] = sc[1] ?? 0;
      data[o + 18] = sc[2] ?? 0;
      const turns = ((m.anisotropyRotation || 0) / (2 * Math.PI)) % 1;
      data[o + 19] = (m.anisotropy != null ? Math.max(-1, Math.min(1, m.anisotropy)) : 0) + 4 * (Math.round((turns + 1) * 1024) % 1024);

      data[o + 20] = m.iridescence != null ? clamp01Local(m.iridescence) : 0;
      data[o + 21] = m.iridescenceIOR != null ? Math.max(1.0, m.iridescenceIOR) : 1.3;
      data[o + 22] = m.iridescenceThicknessMax != null ? Math.max(0, m.iridescenceThicknessMax) : 400;
      data[o + 23] = m.specularIntensity != null ? Math.max(0, Math.min(2, m.specularIntensity)) : 1.0;
    }
    return { data, count: list.length };
  }

  function buildFromTriangles(
    inputs: GPUBVHTriangleBuildInput[],
    materials?: GPUBVHMaterialInput[],
    opts?: { maxLeafSize?: number }
  ): GPUBVHPackData {
    const maxLeaf = Math.max(1, (opts && opts.maxLeafSize) || 4);
    const matPacked = packMaterialArray(materials);
    const n = inputs.length;
    const triangles = new Float32Array(n * 12);
    const triU32 = new Uint32Array(triangles.buffer);
    const shading = new Float32Array(n * 16);

    if (n === 0) {
      return {
        flags: FLAG_SAH | FLAG_STACKLESS,
        nodeCount: 0,
        triIndexCount: 0,
        triCount: 0,
        materialCount: matPacked.count,
        worldMin: [0, 0, 0],
        worldMax: [0, 0, 0],
        digestHex: fnv1a64Hex(new Uint8Array(matPacked.data.buffer)),
        nodes: new Float32Array(0),
        triIndices: new Uint32Array(0),
        triangles,
        shading,
        materials: matPacked.data,
      };
    }

    const boxMin = new Float32Array(n * 3);
    const boxMax = new Float32Array(n * 3);
    const centroids = new Float32Array(n * 3);
    const triIndices = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      const tri = inputs[i]!;
      const v0 = tri.v0, v1 = tri.v1, v2 = tri.v2;
      const e1x = v1[0]! - v0[0]!, e1y = v1[1]! - v0[1]!, e1z = v1[2]! - v0[2]!;
      const e2x = v2[0]! - v0[0]!, e2y = v2[1]! - v0[1]!, e2z = v2[2]! - v0[2]!;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const len = Math.hypot(nx, ny, nz);
      const area = len * 0.5;
      const gx = len > 0 ? nx / len : 0;
      const gy = len > 0 ? ny / len : 1;
      const gz = len > 0 ? nz / len : 0;

      const to = i * 12;
      triangles[to + 0] = v0[0]!; triangles[to + 1] = v0[1]!; triangles[to + 2] = v0[2]!;
      triU32[to + 3] = Math.min(tri.materialIndex || 0, matPacked.count - 1) >>> 0;
      triangles[to + 4] = e1x; triangles[to + 5] = e1y; triangles[to + 6] = e1z;
      triU32[to + 7] = (tri.objectIndex || 0) >>> 0;
      triangles[to + 8] = e2x; triangles[to + 9] = e2y; triangles[to + 10] = e2z;
      triU32[to + 11] = (tri.flags || 0) >>> 0;

      const n0 = tri.n0 || [gx, gy, gz];
      const n1 = tri.n1 || [gx, gy, gz];
      const n2 = tri.n2 || [gx, gy, gz];
      const uv0 = tri.uv0 || [0, 0];
      const uv1 = tri.uv1 || [0, 0];
      const uv2 = tri.uv2 || [0, 0];
      const so = i * 16;
      shading[so + 0] = n0[0]!; shading[so + 1] = n0[1]!; shading[so + 2] = n0[2]!; shading[so + 3] = uv0[0]!;
      shading[so + 4] = n1[0]!; shading[so + 5] = n1[1]!; shading[so + 6] = n1[2]!; shading[so + 7] = uv0[1]!;
      shading[so + 8] = n2[0]!; shading[so + 9] = n2[1]!; shading[so + 10] = n2[2]!; shading[so + 11] = uv1[0]!;
      shading[so + 12] = uv1[1]!; shading[so + 13] = uv2[0]!; shading[so + 14] = uv2[1]!; shading[so + 15] = area;

      const minX = Math.min(v0[0]!, v1[0]!, v2[0]!);
      const minY = Math.min(v0[1]!, v1[1]!, v2[1]!);
      const minZ = Math.min(v0[2]!, v1[2]!, v2[2]!);
      const maxX = Math.max(v0[0]!, v1[0]!, v2[0]!);
      const maxY = Math.max(v0[1]!, v1[1]!, v2[1]!);
      const maxZ = Math.max(v0[2]!, v1[2]!, v2[2]!);
      const bo = i * 3;
      boxMin[bo + 0] = minX; boxMin[bo + 1] = minY; boxMin[bo + 2] = minZ;
      boxMax[bo + 0] = maxX; boxMax[bo + 1] = maxY; boxMax[bo + 2] = maxZ;
      centroids[bo + 0] = (minX + maxX) * 0.5;
      centroids[bo + 1] = (minY + maxY) * 0.5;
      centroids[bo + 2] = (minZ + maxZ) * 0.5;
      triIndices[i] = i;
    }

    const rawNodes: { min: [number, number, number]; max: [number, number, number]; meta0: number; meta1: number }[] = [];

    const boxArea = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): number => {
      const dx = Math.max(0, maxX - minX);
      const dy = Math.max(0, maxY - minY);
      const dz = Math.max(0, maxZ - minZ);
      return 2 * (dx * dy + dy * dz + dz * dx);
    };

    const binMin = new Float32Array(SAH_BINS * 3);
    const binMax = new Float32Array(SAH_BINS * 3);
    const binCount = new Uint32Array(SAH_BINS);
    const leftArea = new Float64Array(SAH_BINS - 1);
    const leftCnt = new Uint32Array(SAH_BINS - 1);

    const buildNode = (first: number, count: number): number => {
      const self = rawNodes.length;
      rawNodes.push({ min: [0, 0, 0], max: [0, 0, 0], meta0: 0, meta1: 0 });

      let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
      let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
      let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

      for (let k = first; k < first + count; k++) {
        const idx = triIndices[k]!;
        const bo = idx * 3;
        if (boxMin[bo]! < bMinX) bMinX = boxMin[bo]!;
        if (boxMin[bo + 1]! < bMinY) bMinY = boxMin[bo + 1]!;
        if (boxMin[bo + 2]! < bMinZ) bMinZ = boxMin[bo + 2]!;
        if (boxMax[bo]! > bMaxX) bMaxX = boxMax[bo]!;
        if (boxMax[bo + 1]! > bMaxY) bMaxY = boxMax[bo + 1]!;
        if (boxMax[bo + 2]! > bMaxZ) bMaxZ = boxMax[bo + 2]!;
        const cx = centroids[bo]!, cy = centroids[bo + 1]!, cz = centroids[bo + 2]!;
        if (cx < cMinX) cMinX = cx; if (cx > cMaxX) cMaxX = cx;
        if (cy < cMinY) cMinY = cy; if (cy > cMaxY) cMaxY = cy;
        if (cz < cMinZ) cMinZ = cz; if (cz > cMaxZ) cMaxZ = cz;
      }

      const bMin: [number, number, number] = [bMinX, bMinY, bMinZ];
      const bMax: [number, number, number] = [bMaxX, bMaxY, bMaxZ];

      if (count <= maxLeaf) {
        rawNodes[self] = { min: bMin, max: bMax, meta0: first, meta1: count };
        return rawNodes.length;
      }

      const parentArea = boxArea(bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ);
      const cMin = [cMinX, cMinY, cMinZ];
      const cMax = [cMaxX, cMaxY, cMaxZ];
      let bestCost = Infinity;
      let bestAxis = -1;
      let bestBin = -1;

      if (parentArea > 0) {
        for (let axis = 0; axis < 3; axis++) {
          const extent = cMax[axis]! - cMin[axis]!;
          if (extent <= 1e-12) continue;
          const scale = SAH_BINS / extent;
          for (let b = 0; b < SAH_BINS; b++) {
            binCount[b] = 0;
            binMin[b * 3] = Infinity; binMin[b * 3 + 1] = Infinity; binMin[b * 3 + 2] = Infinity;
            binMax[b * 3] = -Infinity; binMax[b * 3 + 1] = -Infinity; binMax[b * 3 + 2] = -Infinity;
          }
          for (let k = first; k < first + count; k++) {
            const idx = triIndices[k]!;
            const bo = idx * 3;
            let binIdx = Math.floor((centroids[bo + axis]! - cMin[axis]!) * scale);
            if (binIdx < 0) binIdx = 0;
            else if (binIdx >= SAH_BINS) binIdx = SAH_BINS - 1;
            binCount[binIdx] = (binCount[binIdx] || 0) + 1;
            const bm = binIdx * 3;
            if (boxMin[bo]! < binMin[bm]!) binMin[bm] = boxMin[bo]!;
            if (boxMin[bo + 1]! < binMin[bm + 1]!) binMin[bm + 1] = boxMin[bo + 1]!;
            if (boxMin[bo + 2]! < binMin[bm + 2]!) binMin[bm + 2] = boxMin[bo + 2]!;
            if (boxMax[bo]! > binMax[bm]!) binMax[bm] = boxMax[bo]!;
            if (boxMax[bo + 1]! > binMax[bm + 1]!) binMax[bm + 1] = boxMax[bo + 1]!;
            if (boxMax[bo + 2]! > binMax[bm + 2]!) binMax[bm + 2] = boxMax[bo + 2]!;
          }

          let lMinX = Infinity, lMinY = Infinity, lMinZ = Infinity;
          let lMaxX = -Infinity, lMaxY = -Infinity, lMaxZ = -Infinity;
          let lCnt = 0;
          for (let b = 0; b < SAH_BINS - 1; b++) {
            if (binCount[b]! > 0) {
              const bm = b * 3;
              lMinX = Math.min(lMinX, binMin[bm]!); lMinY = Math.min(lMinY, binMin[bm + 1]!); lMinZ = Math.min(lMinZ, binMin[bm + 2]!);
              lMaxX = Math.max(lMaxX, binMax[bm]!); lMaxY = Math.max(lMaxY, binMax[bm + 1]!); lMaxZ = Math.max(lMaxZ, binMax[bm + 2]!);
              lCnt += binCount[b]!;
            }
            leftArea[b] = lCnt > 0 ? boxArea(lMinX, lMinY, lMinZ, lMaxX, lMaxY, lMaxZ) : 0;
            leftCnt[b] = lCnt;
          }

          let rMinX = Infinity, rMinY = Infinity, rMinZ = Infinity;
          let rMaxX = -Infinity, rMaxY = -Infinity, rMaxZ = -Infinity;
          let rCnt = 0;
          for (let b = SAH_BINS - 1; b >= 1; b--) {
            if (binCount[b]! > 0) {
              const bm = b * 3;
              rMinX = Math.min(rMinX, binMin[bm]!); rMinY = Math.min(rMinY, binMin[bm + 1]!); rMinZ = Math.min(rMinZ, binMin[bm + 2]!);
              rMaxX = Math.max(rMaxX, binMax[bm]!); rMaxY = Math.max(rMaxY, binMax[bm + 1]!); rMaxZ = Math.max(rMaxZ, binMax[bm + 2]!);
              rCnt += binCount[b]!;
            }
            const lc = leftCnt[b - 1]!;
            if (lc === 0 || rCnt === 0) continue;
            const rArea = boxArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ);
            const cost = 0.125 + (leftArea[b - 1]! * lc + rArea * rCnt) / parentArea;
            if (cost < bestCost) {
              bestCost = cost;
              bestAxis = axis;
              bestBin = b;
            }
          }
        }
      }

      let mid = 0;
      if (bestAxis >= 0 && bestCost < count) {
        const scale = SAH_BINS / (cMax[bestAxis]! - cMin[bestAxis]!);
        let i = first;
        let j = first + count - 1;
        while (i <= j) {
          while (i <= j) {
            let binIdx = Math.floor((centroids[triIndices[i]! * 3 + bestAxis]! - cMin[bestAxis]!) * scale);
            if (binIdx < 0) binIdx = 0; else if (binIdx >= SAH_BINS) binIdx = SAH_BINS - 1;
            if (binIdx >= bestBin) break;
            i++;
          }
          while (i <= j) {
            let binIdx = Math.floor((centroids[triIndices[j]! * 3 + bestAxis]! - cMin[bestAxis]!) * scale);
            if (binIdx < 0) binIdx = 0; else if (binIdx >= SAH_BINS) binIdx = SAH_BINS - 1;
            if (binIdx < bestBin) break;
            j--;
          }
          if (i < j) {
            const tmp = triIndices[i]!;
            triIndices[i] = triIndices[j]!;
            triIndices[j] = tmp;
            i++;
            j--;
          }
        }
        mid = i - first;
      }

      if (mid <= 0 || mid >= count) {
        let wideAxis = 0;
        let wideSpan = cMaxX - cMinX;
        if (cMaxY - cMinY > wideSpan) { wideSpan = cMaxY - cMinY; wideAxis = 1; }
        if (cMaxZ - cMinZ > wideSpan) { wideSpan = cMaxZ - cMinZ; wideAxis = 2; }
        if (wideSpan <= 0) {
          rawNodes[self] = { min: bMin, max: bMax, meta0: first, meta1: count };
          return rawNodes.length;
        }
        const slice = Array.from(triIndices.subarray(first, first + count));
        slice.sort((a, b) => {
          const da = centroids[a * 3 + wideAxis]!;
          const db = centroids[b * 3 + wideAxis]!;
          return da !== db ? da - db : a - b;
        });
        for (let k = 0; k < slice.length; k++) triIndices[first + k] = slice[k]!;
        mid = (count >> 1);
        if (mid === 0) {
          rawNodes[self] = { min: bMin, max: bMax, meta0: first, meta1: count };
          return rawNodes.length;
        }
      }

      buildNode(first, mid);
      const subtreeEnd = buildNode(first + mid, count - mid);
      rawNodes[self] = { min: bMin, max: bMax, meta0: subtreeEnd, meta1: 0 };
      return subtreeEnd;
    };

    buildNode(0, n);

    const nodes = new Float32Array(rawNodes.length * 8);
    const nodeU32 = new Uint32Array(nodes.buffer);
    for (let i = 0; i < rawNodes.length; i++) {
      const rn = rawNodes[i]!;
      const wo = i * 8;
      nodes[wo + 0] = rn.min[0]; nodes[wo + 1] = rn.min[1]; nodes[wo + 2] = rn.min[2];
      nodeU32[wo + 3] = rn.meta0 >>> 0;
      nodes[wo + 4] = rn.max[0]; nodes[wo + 5] = rn.max[1]; nodes[wo + 6] = rn.max[2];
      nodeU32[wo + 7] = rn.meta1 >>> 0;
    }

    const root = rawNodes[0]!;
    const pack: GPUBVHPackData = {
      flags: FLAG_SAH | FLAG_STACKLESS,
      nodeCount: rawNodes.length,
      triIndexCount: n,
      triCount: n,
      materialCount: matPacked.count,
      worldMin: root.min,
      worldMax: root.max,
      digestHex: "",
      nodes,
      triIndices,
      triangles,
      shading,
      materials: matPacked.data,
    };
    // Compute digest directly from packed typed buffers without a redundant full copy.
    const digest = gpuBvhHashPack(pack);
    pack.digestHex = digest;

    return pack;
  }

  function normalizePackInput(packOrBytes: GPUBVHPackData | ArrayBuffer | Uint8Array): GPUBVHPackData {
    if (packOrBytes instanceof ArrayBuffer || packOrBytes instanceof Uint8Array) {
      return decodePack(packOrBytes);
    }
    return packOrBytes;
  }

  function upload(device: any, packOrBytes: GPUBVHPackData | ArrayBuffer | Uint8Array, opts?: GPUBVHUploadOptions): GPUBVHResourceHandle {
    if (!device) {
      throw new Error("gpu-bvh-wgpu: WebGPU device is required");
    }
    const prefix = (opts && opts.labelPrefix) || "gosx-bvh-";
    const extraUsage = (opts && opts.extraUsage) || 0;
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | extraUsage;
    const uniformUsage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | extraUsage;

    let currentPack = normalizePackInput(packOrBytes);
    const dirty: GPUBVHDirtyIndex = {};
    let disposed = false;
    const bglCache: { layout: any } = { layout: null };
    let cachedBindGroup: any = null;
    let topologyEpoch = 1;
    let instanceEpoch = 0;
    let dirtyEpoch = 1;
    let lastDirtyInstanceMask = 0;
    let lastFullReset = false;

    const allocBuffer = (label: string, byteSize: number, usage: number): any => {
      const size = Math.max(16, align16(byteSize));
      return device.createBuffer({ label: prefix + label, size, usage });
    };

    const writeHeaderFull = (buf: any, pack: GPUBVHPackData): void => gpuBvhWriteHeaderFull(device, buf, pack);

    const buffers: GPUBVHBufferSet = {
      header: allocBuffer("header", 48, uniformUsage),
      nodes: allocBuffer("nodes", Math.max(NODE_STRIDE_BYTES, currentPack.nodes.byteLength), storageUsage),
      triIndices: allocBuffer("tri-indices", Math.max(16, currentPack.triIndices.byteLength), storageUsage),
      triangles: allocBuffer("triangles", Math.max(TRI_STRIDE_BYTES, currentPack.triangles.byteLength), storageUsage),
      shading: allocBuffer("shading", Math.max(SHADING_STRIDE_BYTES, currentPack.shading.byteLength), storageUsage),
      materials: allocBuffer("materials", Math.max(MATERIAL_STRIDE_BYTES, currentPack.materials.byteLength), storageUsage),
    };

    const uploadAll = (pack: GPUBVHPackData): void => {
      const ensure = (key: keyof GPUBVHBufferSet, minBytes: number, neededBytes: number, label: string): boolean => {
        const cur = buffers[key];
        const target = Math.max(minBytes, align16(neededBytes));
        if (cur && cur.size >= target) return false;
        if (cur && typeof cur.destroy === "function") cur.destroy();
        buffers[key] = allocBuffer(label, target, key === "header" ? uniformUsage : storageUsage);
        return true;
      };

      const r0 = ensure("nodes", NODE_STRIDE_BYTES, pack.nodes.byteLength, "nodes"), r1 = ensure("triIndices", 16, pack.triIndices.byteLength, "tri-indices");
      const r2 = ensure("triangles", TRI_STRIDE_BYTES, pack.triangles.byteLength, "triangles"), r3 = ensure("shading", SHADING_STRIDE_BYTES, pack.shading.byteLength, "shading");
      const r4 = ensure("materials", MATERIAL_STRIDE_BYTES, pack.materials.byteLength, "materials"), resized = r0 || r1 || r2 || r3 || r4;
      if (resized) cachedBindGroup = null;

      writeHeaderFull(buffers.header, pack);
      gpuBvhWriteTyped(device, buffers.nodes, pack.nodes);
      gpuBvhWriteTyped(device, buffers.triIndices, pack.triIndices);
      gpuBvhWriteTyped(device, buffers.triangles, pack.triangles);
      gpuBvhWriteTyped(device, buffers.shading, pack.shading);
      gpuBvhWriteTyped(device, buffers.materials, pack.materials);
    };

    uploadAll(currentPack);

    const getBindGroupLayout = (dev?: any, visibility?: number): any =>
      gpuBvhResolveBindGroupLayout(device, bglCache, prefix, dev, visibility);

    const createBindGroup = (dev?: any, layout?: any): any => {
      const targetDev = dev || device;
      const targetLayout = layout || getBindGroupLayout(targetDev);
      if (cachedBindGroup && targetDev === device && !layout) return cachedBindGroup;
      const bg = targetDev.createBindGroup({
        label: prefix + "bg",
        layout: targetLayout,
        entries: [
          { binding: 0, resource: { buffer: buffers.header } },
          { binding: 1, resource: { buffer: buffers.nodes } },
          { binding: 2, resource: { buffer: buffers.triIndices } },
          { binding: 3, resource: { buffer: buffers.triangles } },
          { binding: 4, resource: { buffer: buffers.shading } },
          { binding: 5, resource: { buffer: buffers.materials } },
        ],
      });
      if (targetDev === device && !layout) cachedBindGroup = bg;
      return bg;
    };

    const getDirtyEpochs = (): GPUBVHDirtyEpochs => ({
      topologyEpoch,
      instanceEpoch,
      dirtyEpoch,
      dirtyInstanceMask: lastDirtyInstanceMask,
      fullReset: lastFullReset,
    });

    return {
      update: (next: GPUBVHPackData | ArrayBuffer | Uint8Array, meta?: GPUBVHUpdateMeta) => {
        if (disposed) return;
        currentPack = normalizePackInput(next);
        dirty.refitter = undefined;
        uploadAll(currentPack);
        const resolvedMeta = gpuBvhResolveUpdateMeta(meta);
        if (resolvedMeta.topo) topologyEpoch++;
        if (resolvedMeta.inst) instanceEpoch++;
        if (resolvedMeta.topo || resolvedMeta.inst) dirtyEpoch++;
        lastDirtyInstanceMask = resolvedMeta.dirtyInstanceMask;
        lastFullReset = resolvedMeta.fullReset;
      },
      getBuffers: () => buffers,
      getBindGroupLayout,
      createBindGroup,
      getPack: () => currentPack,
      refitDirty: (ids: readonly number[] | Uint32Array) => {
        if (disposed) return 0;
        const written = gpuBvhUploadDirty(device, buffers, currentPack, dirty, ids, writeHeaderFull);
        if (written > 0) {
          instanceEpoch++;
          dirtyEpoch++;
          lastDirtyInstanceMask = gpuBvhComputeDirtyInstanceMask(currentPack, ids);
          lastFullReset = false;
        }
        return written;
      },
      getTopologyEpoch: () => topologyEpoch,
      getInstanceEpoch: () => instanceEpoch,
      getDirtyEpoch: () => dirtyEpoch,
      getDirtyEpochs,
      stats: () => ({
        nodeCount: currentPack.nodeCount,
        triIndexCount: currentPack.triIndexCount,
        triCount: currentPack.triCount,
        materialCount: currentPack.materialCount,
        totalBytes:
          (buffers.header.size || 0) +
          (buffers.nodes.size || 0) +
          (buffers.triIndices.size || 0) +
          (buffers.triangles.size || 0) +
          (buffers.shading.size || 0) +
          (buffers.materials.size || 0),
        digestHex: currentPack.digestHex,
        worldMin: currentPack.worldMin,
        worldMax: currentPack.worldMax,
        topologyEpoch,
        instanceEpoch,
        dirtyEpoch,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        for (const buf of Object.values(buffers)) {
          if (buf && typeof buf.destroy === "function") buf.destroy();
        }
        cachedBindGroup = null;
        bglCache.layout = null;
      },
      isDisposed: () => disposed,
    };
  }

  (window as any).__gosx_scene3d_bvh_wgpu_api = {
    MAGIC,
    VERSION,
    HEADER_BYTES,
    NODE_STRIDE_BYTES,
    TRI_STRIDE_BYTES,
    SHADING_STRIDE_BYTES,
    MATERIAL_STRIDE_BYTES,
    WGSL_BVH_STRUCTS,
    WGSL_BVH_INTERSECT_COMMON,
    WGSL_BVH_TRAVERSAL_INDEXED,
    WGSL_BVH_TRAVERSAL_STACKLESS,
    WGSL_BVH_LIBRARY,
    buildTraversalWGSL,
    refitFromTriangles: gpuBvhBindRefit(normalizePackInput),
    decodePack,
    encodePack,
    buildFromTriangles,
    upload,
  };
})();

function gpuBvhResolveBindGroupLayout(device: any, cache: { layout: any }, prefix: string, dev?: any, visibility?: number): any {
  const targetDev = dev || device;
  if (cache.layout && targetDev === device && visibility == null) return cache.layout;
  const vis = visibility != null ? visibility : GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
  const layout = targetDev.createBindGroupLayout({
    label: prefix + "bgl",
    entries: [
      { binding: 0, visibility: vis, buffer: { type: "uniform" } },
      { binding: 1, visibility: vis, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: vis, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: vis, buffer: { type: "read-only-storage" } },
      { binding: 4, visibility: vis, buffer: { type: "read-only-storage" } },
      { binding: 5, visibility: vis, buffer: { type: "read-only-storage" } },
    ],
  });
  if (targetDev === device && visibility == null) cache.layout = layout;
  return layout;
}

function gpuBvhWriteHeaderFull(device: any, buf: any, pack: GPUBVHPackData): void {
  const hdr = new ArrayBuffer(48);
  const u32 = new Uint32Array(hdr);
  const f32 = new Float32Array(hdr);
  u32[0] = pack.nodeCount >>> 0;
  u32[1] = pack.triCount >>> 0;
  u32[2] = pack.materialCount >>> 0;
  u32[3] = 0;
  f32[4] = pack.worldMin[0]; f32[5] = pack.worldMin[1]; f32[6] = pack.worldMin[2]; f32[7] = 0;
  f32[8] = pack.worldMax[0]; f32[9] = pack.worldMax[1]; f32[10] = pack.worldMax[2]; f32[11] = 0;
  device.queue.writeBuffer(buf, 0, hdr);
}

function gpuBvhResolveUpdateMeta(meta?: GPUBVHUpdateMeta): { topo: boolean; inst: boolean; fullReset: boolean; dirtyInstanceMask: number } {
  const topo = meta ? Boolean(meta.topology) : true;
  const inst = meta ? Boolean(meta.instance) : false;
  const fullReset = meta?.fullReset != null ? Boolean(meta.fullReset) : topo;
  const dirtyInstanceMask = (meta?.dirtyInstanceMask != null ? meta.dirtyInstanceMask : (topo ? 0xffffffff : 0)) >>> 0;
  return { topo, inst, fullReset, dirtyInstanceMask };
}

function gpuBvhComputeDirtyInstanceMask(pack: GPUBVHPackData, ids: readonly number[] | Uint32Array): number {
  const triU32 = new Uint32Array(pack.triangles.buffer, pack.triangles.byteOffset, pack.triangles.length);
  let mask = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    if (Number.isInteger(id) && id >= 0 && id < pack.triCount) {
      mask = (mask | (1 << ((triU32[id * 12 + 7] ?? 0) & 31))) >>> 0;
    }
  }
  return mask;
}

interface GPUBVHMeshInput {
  id?: string;
  key?: string;
  geometryHash?: string | number;
  version?: number;
  positions?: ArrayLike<number>;
  normals?: ArrayLike<number>;
  uvs?: ArrayLike<number>;
  indices?: ArrayLike<number>;
  triangles?: GPUBVHTriangleBuildInput[];
  materialIndex?: number;
}

interface GPUBVHInstanceInput {
  id?: string;
  objectIndex?: number;
  meshId?: string;
  mesh?: GPUBVHMeshInput;
  modelMatrix?: ArrayLike<number>;
  matrix?: ArrayLike<number>;
  transform?: ArrayLike<number>;
  materialIndex?: number;
  material?: GPUBVHMaterialInput;
  visible?: boolean;
  flags?: number;
  dirty?: boolean;
}

interface GPUBVHSceneInput {
  meshes?: GPUBVHMeshInput[] | Record<string, GPUBVHMeshInput>;
  meshObjects?: any[];
  instancedMeshes?: any[];
  instances?: GPUBVHInstanceInput[];
  triangles?: GPUBVHTriangleBuildInput[];
  materials?: GPUBVHMaterialInput[];
  forceRebuild?: boolean;
}

interface GPUBVHSceneSyncResult {
  updated: boolean;
  dirty: boolean;
  dirtyInstances: number;
  dirtyInstanceMask: number;
  topologyEpoch: number;
  instanceEpoch: number;
  dirtyEpoch: number;
  fullReset: boolean;
  blasRebuilt: number;
  tlasRebuilt: number;
  incrementalSkips: number;
  geometryHash: string;
  instanceCount: number;
  triCount: number;
  blasCount: number;
  tlasNodeCount: number;
  droppedInstances?: number;
  droppedTriangles?: number;
  refitted?: number;
  handle: GPUBVHResourceHandle;
}

interface GPUBVHSceneSync {
  sync: (sceneInput: GPUBVHSceneInput) => GPUBVHSceneSyncResult;
  getHandle: () => GPUBVHResourceHandle;
  getTLASBuffers: () => { nodes: any; instances: any; nodeCount: number; instanceCount: number };
  getTopologyEpoch: () => number;
  getInstanceEpoch: () => number;
  getDirtyEpoch: () => number;
  getDirtyEpochs: () => GPUBVHDirtyEpochs;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

interface GPUBVHBLASRecord {
  id: string;
  hash: string;
  triangles: GPUBVHTriangleBuildInput[];
  pack: GPUBVHPackData;
}

const GPU_BVH_FLAG_SAH = 1 << 0;
const GPU_BVH_FLAG_STACKLESS = 1 << 1;
const GPU_BVH_FLAG_LBVH = 1 << 2;

const WGSL_BVH_TLAS_TRAVERSAL = [
  "struct BVHTLASInstance {",
  "    modelMatrix: mat4x4f,",
  "    invModelMatrix: mat4x4f,",
  "    blasNodeOffset: u32,",
  "    blasTriOffset: u32,",
  "    materialOverride: u32,",
  "    objectIndex: u32,",
  "};",
  "fn bvhTransformRay(invM: mat4x4f, origin: vec3f, dir: vec3f) -> array<vec3f, 2> {",
  "    let o = (invM * vec4f(origin, 1.0)).xyz;",
  "    let d = (invM * vec4f(dir, 0.0)).xyz;",
  "    return array<vec3f, 2>(o, d);",
  "}",
].join("\n");

function gpuBvhAlign16(n: number): number {
  return (n + 15) & ~15;
}

function gpuBvhHashPack(pack: GPUBVHPackData): string {
  let lo = 0x84222325, hi = 0xcbf29ce4;
  const hashByte = (b: number): void => {
    const x = (lo ^ b) >>> 0, product = x * 435;
    lo = product >>> 0;
    hi = (Math.imul(hi, 435) + Math.imul(x, 256) + Math.floor(product / 0x100000000)) >>> 0;
  };
  const add = (bytes: Uint8Array): void => {
    for (let i = 0; i < bytes.length; i++) hashByte(bytes[i]!);
  };
  add(new Uint8Array(pack.nodes.buffer, pack.nodes.byteOffset, Math.min(pack.nodeCount * 32, pack.nodes.byteLength)));
  add(new Uint8Array(pack.triIndices.buffer, pack.triIndices.byteOffset, Math.min(pack.triIndexCount * 4, pack.triIndices.byteLength)));
  for (let i = pack.triIndices.byteLength; i < gpuBvhAlign16(pack.triIndexCount * 4); i++) hashByte(0);
  add(new Uint8Array(pack.triangles.buffer, pack.triangles.byteOffset, Math.min(pack.triCount * 48, pack.triangles.byteLength)));
  add(new Uint8Array(pack.shading.buffer, pack.shading.byteOffset, Math.min(pack.triCount * 64, pack.shading.byteLength)));
  add(new Uint8Array(pack.materials.buffer, pack.materials.byteOffset, Math.min(pack.materialCount * 96, pack.materials.byteLength)));
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

function gpuBvhFnv1a64Hex(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]!);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

function gpuBvhExpandBits10(v: number): number {
  let x = v & 0x3ff;
  x = (x * 0x00010001) & 0xff0000ff;
  x = (x * 0x00000101) & 0x0f00f00f;
  x = (x * 0x00000011) & 0xc30c30c3;
  x = (x * 0x00000005) & 0x49249249;
  return x >>> 0;
}

function gpuBvhMorton3D(x: number, y: number, z: number): number {
  const nx = Math.max(0, Math.min(1023, Math.floor(x * 1023.0)));
  const ny = Math.max(0, Math.min(1023, Math.floor(y * 1023.0)));
  const nz = Math.max(0, Math.min(1023, Math.floor(z * 1023.0)));
  return ((gpuBvhExpandBits10(nx) << 2) | (gpuBvhExpandBits10(ny) << 1) | gpuBvhExpandBits10(nz)) >>> 0;
}

function gpuBvhFindMortonSplit(sortedCodes: Uint32Array, first: number, n: number, bit: number): number {
  const midFallback = first + (n >> 1);
  if (bit < 0) return midFallback;
  const cFirst = sortedCodes[first]!;
  const cLast = sortedCodes[first + n - 1]!;
  if (cFirst === cLast) return midFallback;
  let b = bit;
  while (b >= 0 && ((cFirst & (1 << b)) === (cLast & (1 << b)))) b--;
  if (b < 0) return midFallback;
  const mask = 1 << b;
  let lo = first;
  let hi = first + n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sortedCodes[mid]! & mask) === 0) lo = mid;
    else hi = mid;
  }
  return (sortedCodes[lo]! & mask) === 0 ? lo + 1 : midFallback;
}

function gpuBvhBuildLBVHSort(centroids: Float32Array, count: number): { sortedCodes: Uint32Array; indices: Uint32Array } {
  let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
  let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const bo = i * 3;
    const cx = centroids[bo]!, cy = centroids[bo + 1]!, cz = centroids[bo + 2]!;
    if (cx < cMinX) cMinX = cx; if (cx > cMaxX) cMaxX = cx;
    if (cy < cMinY) cMinY = cy; if (cy > cMaxY) cMaxY = cy;
    if (cz < cMinZ) cMinZ = cz; if (cz > cMaxZ) cMaxZ = cz;
  }
  const invX = cMaxX > cMinX ? 1 / (cMaxX - cMinX) : 0;
  const invY = cMaxY > cMinY ? 1 / (cMaxY - cMinY) : 0;
  const invZ = cMaxZ > cMinZ ? 1 / (cMaxZ - cMinZ) : 0;
  const codes = new Uint32Array(count);
  const order = new Uint32Array(count);
  const scratchOrder = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  for (let shift = 0; shift < 32; shift += 8) {
    const buckets = new Uint32Array(256);
    for (let i = 0; i < count; i++) buckets[(codes[order[i]!]! >>> shift) & 0xff]++;
    let offset = 0;
    for (let bucket = 0; bucket < 256; bucket++) {
      const size = buckets[bucket]!;
      buckets[bucket] = offset;
      offset += size;
    }
    for (let i = 0; i < count; i++) {
      const item = order[i]!;
      const bucket = (codes[item]! >>> shift) & 0xff;
      scratchOrder[buckets[bucket]!] = item;
      buckets[bucket]++;
    }
    order.set(scratchOrder);
  }
  const sortedCodes = new Uint32Array(count);
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    indices[i] = order[i]!;
    sortedCodes[i] = codes[order[i]!]!;
  }
  return { sortedCodes, indices };
}

function gpuBvhRangeBounds(
  boxMin: Float32Array,
  boxMax: Float32Array,
  indices: Uint32Array,
  first: number,
  n: number
): { min: [number, number, number]; max: [number, number, number] } {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let k = first; k < first + n; k++) {
    const bo = indices[k]! * 3;
    if (boxMin[bo]! < minX) minX = boxMin[bo]!;
    if (boxMin[bo + 1]! < minY) minY = boxMin[bo + 1]!;
    if (boxMin[bo + 2]! < minZ) minZ = boxMin[bo + 2]!;
    if (boxMax[bo]! > maxX) maxX = boxMax[bo]!;
    if (boxMax[bo + 1]! > maxY) maxY = boxMax[bo + 1]!;
    if (boxMax[bo + 2]! > maxZ) maxZ = boxMax[bo + 2]!;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function gpuBvhBuildLBVHFromAABBList(
  boxMin: Float32Array,
  boxMax: Float32Array,
  centroids: Float32Array,
  count: number,
  maxLeafSize: number
): { nodes: Float32Array; indices: Uint32Array; nodeCount: number; worldMin: [number, number, number]; worldMax: [number, number, number] } {
  if (count <= 0) {
    return { nodes: new Float32Array(0), indices: new Uint32Array(0), nodeCount: 0, worldMin: [0, 0, 0], worldMax: [0, 0, 0] };
  }
  const { sortedCodes, indices } = gpuBvhBuildLBVHSort(centroids, count);
  const maxLeaf = Math.max(1, maxLeafSize | 0);
  const rawNodes: { min: [number, number, number]; max: [number, number, number]; meta0: number; meta1: number }[] = [];

  const emitNode = (first: number, n: number, bit: number): number => {
    const self = rawNodes.length;
    rawNodes.push({ min: [0, 0, 0], max: [0, 0, 0], meta0: 0, meta1: 0 });
    const bounds = gpuBvhRangeBounds(boxMin, boxMax, indices, first, n);
    if (n <= maxLeaf) {
      rawNodes[self] = { min: bounds.min, max: bounds.max, meta0: first, meta1: n };
      return rawNodes.length;
    }
    let split = gpuBvhFindMortonSplit(sortedCodes, first, n, bit);
    if (split <= first || split >= first + n) split = first + (n >> 1);
    emitNode(first, split - first, bit - 1);
    const subtreeEnd = emitNode(split, first + n - split, bit - 1);
    rawNodes[self] = { min: bounds.min, max: bounds.max, meta0: subtreeEnd, meta1: 0 };
    return subtreeEnd;
  };
  emitNode(0, count, 29);

  const nodes = new Float32Array(rawNodes.length * 8);
  const nodeU32 = new Uint32Array(nodes.buffer);
  for (let i = 0; i < rawNodes.length; i++) {
    const rn = rawNodes[i]!;
    const wo = i * 8;
    nodes[wo + 0] = rn.min[0]; nodes[wo + 1] = rn.min[1]; nodes[wo + 2] = rn.min[2]; nodeU32[wo + 3] = rn.meta0 >>> 0;
    nodes[wo + 4] = rn.max[0]; nodes[wo + 5] = rn.max[1]; nodes[wo + 6] = rn.max[2]; nodeU32[wo + 7] = rn.meta1 >>> 0;
  }
  const root = rawNodes[0]!;
  return { nodes, indices, nodeCount: rawNodes.length, worldMin: root.min, worldMax: root.max };
}

function gpuBvhBuildLBVH(
  inputs: GPUBVHTriangleBuildInput[],
  materials?: GPUBVHMaterialInput[],
  opts?: { maxLeafSize?: number }
): GPUBVHPackData {
  const api = (window as any).__gosx_scene3d_bvh_wgpu_api;
  const emptyPack: GPUBVHPackData = api.buildFromTriangles([], materials);
  const n = inputs.length;
  if (n === 0) {
    return { ...emptyPack, flags: GPU_BVH_FLAG_LBVH | GPU_BVH_FLAG_STACKLESS };
  }
  const triangles = new Float32Array(n * 12);
  const triU32 = new Uint32Array(triangles.buffer);
  const shading = new Float32Array(n * 16);
  const boxMin = new Float32Array(n * 3);
  const boxMax = new Float32Array(n * 3);
  const centroids = new Float32Array(n * 3);
  const matCap = Math.max(0, emptyPack.materialCount - 1);

  const triWriteDst = { triangles, triU32, shading, boxMin, boxMax, centroids };
  for (let i = 0; i < n; i++) {
    gpuBvhWriteTriangleItem(inputs[i]!, i, matCap, triWriteDst);
  }
  const lbvh = gpuBvhBuildLBVHFromAABBList(boxMin, boxMax, centroids, n, (opts && opts.maxLeafSize) || 4);
  const pack: GPUBVHPackData = {
    flags: GPU_BVH_FLAG_LBVH | GPU_BVH_FLAG_STACKLESS,
    nodeCount: lbvh.nodeCount,
    triIndexCount: n,
    triCount: n,
    materialCount: emptyPack.materialCount,
    worldMin: lbvh.worldMin,
    worldMax: lbvh.worldMax,
    digestHex: "",
    nodes: lbvh.nodes,
    triIndices: lbvh.indices,
    triangles,
    shading,
    materials: emptyPack.materials,
  };
  const encoded: Uint8Array = api.encodePack(pack);
  const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const digest = BigInt(dv.getUint32(32, true)) | (BigInt(dv.getUint32(36, true)) << 32n);
  pack.digestHex = digest.toString(16).padStart(16, "0");
  return pack;
}

function gpuBvhWriteTriangleItem(
  tri: GPUBVHTriangleBuildInput,
  i: number,
  matCap: number,
  dst: { triangles: Float32Array; triU32: Uint32Array; shading: Float32Array; boxMin: Float32Array; boxMax: Float32Array; centroids: Float32Array }
): void {
  const { triangles, triU32, shading, boxMin, boxMax, centroids } = dst;
  const v0 = tri.v0, v1 = tri.v1, v2 = tri.v2;
  const e1x = v1[0]! - v0[0]!, e1y = v1[1]! - v0[1]!, e1z = v1[2]! - v0[2]!;
  const e2x = v2[0]! - v0[0]!, e2y = v2[1]! - v0[1]!, e2z = v2[2]! - v0[2]!;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  const gN: [number, number, number] = len > 0 ? [nx / len, ny / len, nz / len] : [0, 1, 0];

  const to = i * 12;
  triangles[to + 0] = v0[0]!; triangles[to + 1] = v0[1]!; triangles[to + 2] = v0[2]!;
  triU32[to + 3] = Math.min(tri.materialIndex || 0, matCap) >>> 0;
  triangles[to + 4] = e1x; triangles[to + 5] = e1y; triangles[to + 6] = e1z;
  triU32[to + 7] = (tri.objectIndex || 0) >>> 0;
  triangles[to + 8] = e2x; triangles[to + 9] = e2y; triangles[to + 10] = e2z;
  triU32[to + 11] = (tri.flags || 0) >>> 0;

  const n0 = tri.n0 || gN, n1 = tri.n1 || gN, n2 = tri.n2 || gN;
  const uv0 = tri.uv0 || [0, 0], uv1 = tri.uv1 || [0, 0], uv2 = tri.uv2 || [0, 0];
  const so = i * 16;
  shading[so + 0] = n0[0]!; shading[so + 1] = n0[1]!; shading[so + 2] = n0[2]!; shading[so + 3] = uv0[0]!;
  shading[so + 4] = n1[0]!; shading[so + 5] = n1[1]!; shading[so + 6] = n1[2]!; shading[so + 7] = uv0[1]!;
  shading[so + 8] = n2[0]!; shading[so + 9] = n2[1]!; shading[so + 10] = n2[2]!; shading[so + 11] = uv1[0]!;
  shading[so + 12] = uv1[1]!; shading[so + 13] = uv2[0]!; shading[so + 14] = uv2[1]!; shading[so + 15] = len * 0.5;

  const minX = Math.min(v0[0]!, v1[0]!, v2[0]!), maxX = Math.max(v0[0]!, v1[0]!, v2[0]!);
  const minY = Math.min(v0[1]!, v1[1]!, v2[1]!), maxY = Math.max(v0[1]!, v1[1]!, v2[1]!);
  const minZ = Math.min(v0[2]!, v1[2]!, v2[2]!), maxZ = Math.max(v0[2]!, v1[2]!, v2[2]!);
  const bo = i * 3;
  boxMin[bo] = minX; boxMin[bo + 1] = minY; boxMin[bo + 2] = minZ;
  boxMax[bo] = maxX; boxMax[bo + 1] = maxY; boxMax[bo + 2] = maxZ;
  centroids[bo] = (minX + maxX) * 0.5; centroids[bo + 1] = (minY + maxY) * 0.5; centroids[bo + 2] = (minZ + maxZ) * 0.5;
}

function gpuBvhIdentityMat4(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function gpuBvhInvertMat4(m: ArrayLike<number>): Float32Array {
  const out = new Float32Array(16);
  const a00 = m[0] || 0, a01 = m[1] || 0, a02 = m[2] || 0, a03 = m[3] || 0;
  const a10 = m[4] || 0, a11 = m[5] || 0, a12 = m[6] || 0, a13 = m[7] || 0;
  const a20 = m[8] || 0, a21 = m[9] || 0, a22 = m[10] || 0, a23 = m[11] || 0;
  const a30 = m[12] || 0, a31 = m[13] || 0, a32 = m[14] || 0, a33 = m[15] || 0;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) return gpuBvhIdentityMat4();
  det = 1.0 / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det; out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det; out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det; out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det; out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det; out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det; out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det; out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det; out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

function gpuBvhTransformPoint(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number] {
  return [
    (m[0] || 0) * x + (m[4] || 0) * y + (m[8] || 0) * z + (m[12] || 0),
    (m[1] || 0) * x + (m[5] || 0) * y + (m[9] || 0) * z + (m[13] || 0),
    (m[2] || 0) * x + (m[6] || 0) * y + (m[10] || 0) * z + (m[14] || 0),
  ];
}

function gpuBvhTransformNormal(m: ArrayLike<number>, nx: number, ny: number, nz: number): [number, number, number] {
  const a = m[0] || 0, b = m[4] || 0, c = m[8] || 0, d = m[1] || 0, e = m[5] || 0, f = m[9] || 0, g = m[2] || 0, h = m[6] || 0, i = m[10] || 0;
  const x = (e * i - f * h) * nx + (f * g - d * i) * ny + (d * h - e * g) * nz;
  const y = (c * h - b * i) * nx + (a * i - c * g) * ny + (b * g - a * h) * nz;
  const z = (b * f - c * e) * nx + (c * d - a * f) * ny + (a * e - b * d) * nz;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function gpuBvhTransformAABB(
  m: ArrayLike<number>,
  bmin: [number, number, number],
  bmax: [number, number, number]
): { min: [number, number, number]; max: [number, number, number] } {
  const cx = (bmin[0] + bmax[0]) * 0.5, cy = (bmin[1] + bmax[1]) * 0.5, cz = (bmin[2] + bmax[2]) * 0.5;
  const ex = (bmax[0] - bmin[0]) * 0.5, ey = (bmax[1] - bmin[1]) * 0.5, ez = (bmax[2] - bmin[2]) * 0.5;
  const m0 = m[0] || 0, m1 = m[1] || 0, m2 = m[2] || 0;
  const m4 = m[4] || 0, m5 = m[5] || 0, m6 = m[6] || 0;
  const m8 = m[8] || 0, m9 = m[9] || 0, m10 = m[10] || 0;
  const wx = m0 * cx + m4 * cy + m8 * cz + (m[12] || 0);
  const wy = m1 * cx + m5 * cy + m9 * cz + (m[13] || 0);
  const wz = m2 * cx + m6 * cy + m10 * cz + (m[14] || 0);
  const rx = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const ry = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const rz = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;
  return { min: [wx - rx, wy - ry, wz - rz], max: [wx + rx, wy + ry, wz + rz] };
}

// Linear RGB of an array (already linear) or of any CSS colour the renderers
// parse, decoded the way they decode material colours.
function gpuBvhNormalizeColor(c: any, def: [number, number, number]): [number, number, number] {
  if (Array.isArray(c) || ArrayBuffer.isView(c)) {
    const a = c as ArrayLike<number>;
    return [Number(a[0] ?? def[0]), Number(a[1] ?? def[1]), Number(a[2] ?? def[2])];
  }
  const rgba = tracedColor(c);
  return rgba ? [tracedLinear(rgba[0]!), tracedLinear(rgba[1]!), tracedLinear(rgba[2]!)] : def;
}

// The material the forward pass would shade: an unset emissive colour is the
// albedo, and an unlit surface only shows its own colour.
function gpuBvhNormalizeMaterial(m: any): GPUBVHMaterialInput {
  if (!m || typeof m !== "object") return {};
  const num = (v: any, d: number): number => (v != null && Number.isFinite(Number(v)) ? Number(v) : d);
  const baseColor = gpuBvhNormalizeColor(m.baseColor || m.color || m.albedo, [0.8, 0.8, 0.8]);
  const emissiveColor = gpuBvhNormalizeColor(m.emissiveColor, baseColor);
  const emissive = num(m.emissive ?? m.emissiveIntensity, 0);
  if (m.unlit === true || m.kind === "flat" || m.materialKind === "flat") {
    return { baseColor: [0, 0, 0], opacity: num(m.opacity, 1), roughness: 1, metalness: 0, specularIntensity: 0, emissive: 1,
      emissiveColor: [0, 1, 2].map((i) => baseColor[i]! + emissiveColor[i]! * emissive) as [number, number, number] };
  }
  // Sheen scales SheenColor, which alone is at full strength, as in the raster.
  const colored = m.sheenColor != null && m.sheenColor.length >= 3;
  const tint = colored ? gpuBvhNormalizeColor(m.sheenColor, [1, 1, 1]) : [1, 1, 1];
  const sheen = Math.min(1, Math.max(0, num(m.sheen, 0))) || (colored ? 1 : 0);
  return {
    baseColor,
    opacity: num(m.opacity, 1),
    roughness: num(m.roughness, 0.5),
    metalness: num(m.metalness ?? m.metallic, 0),
    ior: num(m.ior, 1.5),
    transmission: num(m.transmission, 0),
    emissiveColor,
    emissive,
    clearcoat: num(m.clearcoat, 0),
    clearcoatRoughness: num(m.clearcoatRoughness, 0),
    sheenColor: tint.map((c) => Math.max(0, c) * sheen),
    sheenRoughness: num(m.sheenRoughness, 0.5),
    anisotropy: num(m.anisotropy, 0),
    anisotropyRotation: num(m.anisotropyRotation, 0),
    iridescence: num(m.iridescence, 0),
    iridescenceIOR: num(m.iridescenceIOR, 1.3),
    specularIntensity: num(m.specularIntensity, 1),
  };
}

function gpuBvhMeshToTriangles(mesh: GPUBVHMeshInput, defaultMatIdx = 0): GPUBVHTriangleBuildInput[] {
  if (Array.isArray(mesh.triangles)) {
    return mesh.triangles.map((t) => ({ ...t, materialIndex: t.materialIndex ?? mesh.materialIndex ?? defaultMatIdx }));
  }
  const pos = mesh.positions;
  if (!pos || pos.length < 9) return [];
  const nrm = mesh.normals, uvs = mesh.uvs, idx = mesh.indices;
  const matIdx = mesh.materialIndex ?? defaultMatIdx;
  const triCount = idx && idx.length >= 3 ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);
  const out: GPUBVHTriangleBuildInput[] = [];
  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? Number(idx[t * 3 + 0]!) : t * 3 + 0;
    const i1 = idx ? Number(idx[t * 3 + 1]!) : t * 3 + 1;
    const i2 = idx ? Number(idx[t * 3 + 2]!) : t * 3 + 2;
    const tri: GPUBVHTriangleBuildInput = {
      v0: [Number(pos[i0 * 3] || 0), Number(pos[i0 * 3 + 1] || 0), Number(pos[i0 * 3 + 2] || 0)],
      v1: [Number(pos[i1 * 3] || 0), Number(pos[i1 * 3 + 1] || 0), Number(pos[i1 * 3 + 2] || 0)],
      v2: [Number(pos[i2 * 3] || 0), Number(pos[i2 * 3 + 1] || 0), Number(pos[i2 * 3 + 2] || 0)],
      materialIndex: matIdx,
      objectIndex: 0,
    };
    const maxI = Math.max(i0, i1, i2);
    if (nrm && nrm.length >= (maxI + 1) * 3) {
      tri.n0 = [Number(nrm[i0 * 3] || 0), Number(nrm[i0 * 3 + 1] || 0), Number(nrm[i0 * 3 + 2] || 0)];
      tri.n1 = [Number(nrm[i1 * 3] || 0), Number(nrm[i1 * 3 + 1] || 0), Number(nrm[i1 * 3 + 2] || 0)];
      tri.n2 = [Number(nrm[i2 * 3] || 0), Number(nrm[i2 * 3 + 1] || 0), Number(nrm[i2 * 3 + 2] || 0)];
    }
    if (uvs && uvs.length >= (maxI + 1) * 2) {
      tri.uv0 = [Number(uvs[i0 * 2] || 0), Number(uvs[i0 * 2 + 1] || 0)];
      tri.uv1 = [Number(uvs[i1 * 2] || 0), Number(uvs[i1 * 2 + 1] || 0)];
      tri.uv2 = [Number(uvs[i2 * 2] || 0), Number(uvs[i2 * 2 + 1] || 0)];
    }
    out.push(tri);
  }
  return out;
}

function gpuBvhHashMesh(mesh: GPUBVHMeshInput, tris: GPUBVHTriangleBuildInput[]): string {
  if (mesh.geometryHash != null || mesh.version != null) {
    return `${mesh.id || mesh.key || "mesh"}:${mesh.geometryHash ?? ""}:${mesh.version ?? ""}:${tris.length}`;
  }
  const buf = new Float32Array(tris.length * 27 + 1);
  buf[0] = tris.length;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i]!, o = 1 + i * 27;
    buf[o + 0] = t.v0[0]!; buf[o + 1] = t.v0[1]!; buf[o + 2] = t.v0[2]!;
    buf[o + 3] = t.v1[0]!; buf[o + 4] = t.v1[1]!; buf[o + 5] = t.v1[2]!;
    buf[o + 6] = t.v2[0]!; buf[o + 7] = t.v2[1]!; buf[o + 8] = t.v2[2]!;
    buf[o + 9] = t.n0 ? t.n0[0]! : NaN; buf[o + 10] = t.n0 ? t.n0[1]! : NaN; buf[o + 11] = t.n0 ? t.n0[2]! : NaN;
    buf[o + 12] = t.n1 ? t.n1[0]! : NaN; buf[o + 13] = t.n1 ? t.n1[1]! : NaN; buf[o + 14] = t.n1 ? t.n1[2]! : NaN;
    buf[o + 15] = t.n2 ? t.n2[0]! : NaN; buf[o + 16] = t.n2 ? t.n2[1]! : NaN; buf[o + 17] = t.n2 ? t.n2[2]! : NaN;
    buf[o + 18] = t.uv0 ? t.uv0[0]! : NaN; buf[o + 19] = t.uv0 ? t.uv0[1]! : NaN;
    buf[o + 20] = t.uv1 ? t.uv1[0]! : NaN; buf[o + 21] = t.uv1 ? t.uv1[1]! : NaN;
    buf[o + 22] = t.uv2 ? t.uv2[0]! : NaN; buf[o + 23] = t.uv2 ? t.uv2[1]! : NaN;
    buf[o + 24] = t.materialIndex ?? 0; buf[o + 25] = t.objectIndex ?? 0; buf[o + 26] = t.flags ?? 0;
  }
  return gpuBvhFnv1a64Hex(new Uint8Array(buf.buffer));
}

function gpuBvhBuildBLAS(meshInput: GPUBVHMeshInput, materials?: GPUBVHMaterialInput[], opts?: { fastLBVH?: boolean }): GPUBVHBLASRecord {
  const api = (window as any).__gosx_scene3d_bvh_wgpu_api;
  const triangles = gpuBvhMeshToTriangles(meshInput);
  const hash = gpuBvhHashMesh(meshInput, triangles);
  const pack = opts && opts.fastLBVH ? gpuBvhBuildLBVH(triangles, materials) : api.buildFromTriangles(triangles, materials);
  return { id: String(meshInput.id || meshInput.key || hash), hash, triangles, pack };
}

function gpuBvhBuildTLAS(
  instances: Array<{ id: string; objectIndex: number; materialIndex: number; blas: { hash: string; pack: GPUBVHPackData }; modelMatrix: ArrayLike<number> }>
): { nodeCount: number; instanceCount: number; nodes: Float32Array; instancesData: Float32Array; worldMin: [number, number, number]; worldMax: [number, number, number] } {
  const count = instances.length;
  if (count === 0) {
    return { nodeCount: 0, instanceCount: 0, nodes: new Float32Array(0), instancesData: new Float32Array(0), worldMin: [0, 0, 0], worldMax: [0, 0, 0] };
  }
  const boxMin = new Float32Array(count * 3);
  const boxMax = new Float32Array(count * 3);
  const centroids = new Float32Array(count * 3);
  const instancesData = new Float32Array(count * 36);
  const instU32 = new Uint32Array(instancesData.buffer);

  for (let i = 0; i < count; i++) {
    const inst = instances[i]!;
    const mm = inst.modelMatrix && inst.modelMatrix.length >= 16 ? inst.modelMatrix : gpuBvhIdentityMat4();
    const inv = gpuBvhInvertMat4(mm);
    const aabb = gpuBvhTransformAABB(mm, inst.blas.pack.worldMin, inst.blas.pack.worldMax);
    const bo = i * 3, io = i * 36;
    boxMin[bo] = aabb.min[0]; boxMin[bo + 1] = aabb.min[1]; boxMin[bo + 2] = aabb.min[2];
    boxMax[bo] = aabb.max[0]; boxMax[bo + 1] = aabb.max[1]; boxMax[bo + 2] = aabb.max[2];
    centroids[bo] = (aabb.min[0] + aabb.max[0]) * 0.5;
    centroids[bo + 1] = (aabb.min[1] + aabb.max[1]) * 0.5;
    centroids[bo + 2] = (aabb.min[2] + aabb.max[2]) * 0.5;
    for (let k = 0; k < 16; k++) {
      instancesData[io + k] = Number(mm[k] ?? (k % 5 === 0 ? 1 : 0));
      instancesData[io + 16 + k] = inv[k]!;
    }
    instU32[io + 32] = 0; instU32[io + 33] = 0;
    instU32[io + 34] = inst.materialIndex >>> 0; instU32[io + 35] = inst.objectIndex >>> 0;
  }
  const tlas = gpuBvhBuildLBVHFromAABBList(boxMin, boxMax, centroids, count, 1);
  return { nodeCount: tlas.nodeCount, instanceCount: count, nodes: tlas.nodes, instancesData, worldMin: tlas.worldMin, worldMax: tlas.worldMax };
}

function gpuBvhResolveInlineMat(materials: GPUBVHMaterialInput[], mat: any, fallbackIdx: number): number {
  if (typeof mat === "number") return Math.max(0, mat | 0);
  if (mat && typeof mat === "object") {
    const idx = materials.length;
    materials.push(gpuBvhNormalizeMaterial(mat));
    return idx;
  }
  return fallbackIdx;
}

function gpuBvhExtractMeshesAndInstances(
  sceneInput: GPUBVHSceneInput,
  meshes: Map<string, GPUBVHMeshInput>,
  instances: GPUBVHInstanceInput[],
  materials: GPUBVHMaterialInput[]
): void {
  if (Array.isArray(sceneInput.meshes)) {
    for (let i = 0; i < sceneInput.meshes.length; i++) {
      const m = sceneInput.meshes[i]!;
      const id = String(m.id || m.key || `mesh-${i}`);
      meshes.set(id, { ...m, id });
    }
  } else if (sceneInput.meshes) {
    for (const [k, m] of Object.entries(sceneInput.meshes)) meshes.set(k, { ...m, id: String(m.id || k) });
  }
  if (!Array.isArray(sceneInput.instances)) return;
  for (let i = 0; i < sceneInput.instances.length; i++) {
    const inst = sceneInput.instances[i]!;
    if (inst.visible === false) continue;
    let meshId = inst.meshId ? String(inst.meshId) : "";
    if (!meshId && inst.mesh) {
      meshId = String(inst.mesh.id || inst.mesh.key || `inst-mesh-${i}`);
      if (!meshes.has(meshId)) meshes.set(meshId, { ...inst.mesh, id: meshId });
    }
    if (!meshId) continue;
    instances.push({
      ...inst,
      id: String(inst.id || `inst-${i}`),
      meshId,
      objectIndex: inst.objectIndex ?? i,
      materialIndex: gpuBvhResolveInlineMat(materials, inst.material, inst.materialIndex ?? 0),
      modelMatrix: inst.modelMatrix || inst.matrix || inst.transform || gpuBvhIdentityMat4(),
    });
  }
}

function gpuBvhSliceWorldMesh(sceneInput: any, obj: any): GPUBVHMeshInput | null {
  const worldPos: ArrayLike<number> | undefined = sceneInput && sceneInput.worldMeshPositions;
  if (!worldPos || worldPos.length < 9) return null;
  const worldIdx: ArrayLike<number> | undefined = sceneInput.worldMeshIndices;
  const worldNrm: ArrayLike<number> | undefined = sceneInput.worldMeshNormals;
  const worldUVs: ArrayLike<number> | undefined = sceneInput.worldMeshUVs;
  const vStart = Math.max(0, Number(obj.vertexOffset ?? obj.offset ?? obj.vertexStart ?? obj.baseVertex ?? 0) | 0);
  const vCountRaw = Number(obj.vertexCount ?? obj.count ?? 0) | 0;
  const iStart = Math.max(0, Number(obj.indexOffset ?? obj.indexStart ?? obj.firstIndex ?? 0) | 0);
  const iCount = Math.max(0, Number(obj.indexCount ?? 0) | 0);
  const totalVerts = Math.floor(worldPos.length / 3);
  if (worldIdx && iCount >= 3 && obj.nonIndexed !== true) {
    const outIdx = new Uint32Array(iCount);
    let maxIdx = 0;
    for (let k = 0; k < iCount; k++) {
      const idxVal = (Number(worldIdx[iStart + k]) | 0) + vStart;
      outIdx[k] = Math.max(0, idxVal) >>> 0;
      if (idxVal > maxIdx) maxIdx = idxVal;
    }
    const maxVertexAvail = Math.min(totalVerts, maxIdx + 1);
    const localCount = Math.max(1, maxVertexAvail - vStart);
    for (let k = 0; k < iCount; k++) outIdx[k] = (outIdx[k]! - vStart) >>> 0;
    return {
      positions: (worldPos as any).subarray ? (worldPos as Float32Array).subarray(vStart * 3, (vStart + localCount) * 3) : Array.prototype.slice.call(worldPos, vStart * 3, (vStart + localCount) * 3),
      normals: worldNrm && (worldNrm as any).subarray ? (worldNrm as Float32Array).subarray(vStart * 3, (vStart + localCount) * 3) : undefined,
      uvs: worldUVs && (worldUVs as any).subarray ? (worldUVs as Float32Array).subarray(vStart * 2, (vStart + localCount) * 2) : undefined,
      indices: outIdx,
    };
  }
  const vCount = vCountRaw >= 3 ? Math.min(vCountRaw, totalVerts - vStart) : Math.max(0, totalVerts - vStart);
  const usable = Math.floor(vCount / 3) * 3;
  if (usable < 3) return null;
  const slicePos = (arr: ArrayLike<number>, stride: number) =>
    (arr as any).subarray ? (arr as Float32Array).subarray(vStart * stride, (vStart + usable) * stride) : Array.prototype.slice.call(arr, vStart * stride, (vStart + usable) * stride);
  return {
    positions: slicePos(worldPos, 3),
    normals: worldNrm && worldNrm.length >= (vStart + usable) * 3 ? slicePos(worldNrm, 3) : undefined,
    uvs: worldUVs && worldUVs.length >= (vStart + usable) * 2 ? slicePos(worldUVs, 2) : undefined,
  };
}

function gpuBvhResolveObjGeometry(sceneInput: GPUBVHSceneInput, obj: any): GPUBVHMeshInput | null {
  if (obj._worldBakedMatrix) return gpuBvhSliceWorldMesh(sceneInput, obj);
  const skinned = tracedSkinnedMesh(obj);
  if (skinned) return skinned;
  const geomObj = obj.meshGeometry || (obj.vertices && !Array.isArray(obj.vertices) && !ArrayBuffer.isView(obj.vertices) ? obj.vertices : null) || obj.geometry || null;
  const rawPos = obj.positions || (geomObj && geomObj.positions) || ((Array.isArray(obj.vertices) || ArrayBuffer.isView(obj.vertices)) ? obj.vertices : undefined);
  const rawTris = obj.triangles || (geomObj && geomObj.triangles);
  if ((rawPos && rawPos.length >= 9) || (Array.isArray(rawTris) && rawTris.length > 0)) {
    return {
      geometryHash: obj.geometryHash ?? obj.meshHash ?? obj.version ?? (geomObj && geomObj.geometryHash),
      positions: rawPos,
      normals: obj.normals || (geomObj && geomObj.normals),
      uvs: obj.uvs || (geomObj && geomObj.uvs),
      indices: obj.indices || (geomObj && geomObj.indices),
      triangles: rawTris,
      materialIndex: typeof obj.materialIndex === "number" ? obj.materialIndex : 0,
    };
  }
  return gpuBvhSliceWorldMesh(sceneInput, obj);
}

function gpuBvhExtractMeshObjects(
  sceneInput: GPUBVHSceneInput,
  meshes: Map<string, GPUBVHMeshInput>,
  instances: GPUBVHInstanceInput[],
  materials: GPUBVHMaterialInput[]
): void {
  if (!Array.isArray(sceneInput.meshObjects)) return;
  for (let i = 0; i < sceneInput.meshObjects.length; i++) {
    const obj = sceneInput.meshObjects[i];
    if (!obj || obj.visible === false) continue;
    const baseMeshId = String(obj.meshId || obj.geometryId || obj.id || `meshObj-${i}`);
    const hasOffsetSlice = !obj.positions && !obj.triangles && !obj.meshGeometry && !(obj.vertices && obj.vertices.positions) && Boolean((sceneInput as any).worldMeshPositions);
    // A posed or world-baked mesh is its own tree, and its version does not say where it is.
    const placed = obj.skin?.jointMatrices || obj._worldBakedMatrix;
    const meshId = hasOffsetSlice || placed ? `${baseMeshId}#${i}` : baseMeshId;
    if (!meshes.has(meshId)) {
      const resolved = gpuBvhResolveObjGeometry(sceneInput, obj);
      if (resolved) {
        meshes.set(meshId, {
          ...resolved,
          id: meshId,
          geometryHash: placed ? tracedPlacedHash(obj, resolved) : resolved.geometryHash ?? obj.geometryHash ?? obj.meshHash ?? obj.version,
          materialIndex: typeof obj.materialIndex === "number" ? obj.materialIndex : 0,
        });
      }
    }
    const baseMat = typeof obj.materialIndex === "number" ? obj.materialIndex : 0;
    instances.push({
      id: String(obj.id || `meshObj-${i}`),
      meshId,
      objectIndex: obj.objectIndex ?? i,
      materialIndex: gpuBvhResolveInlineMat(materials, obj.material, baseMat),
      modelMatrix: (!obj._worldBakedMatrix && (obj.modelMatrix || obj.matrix || obj.transform)) || gpuBvhIdentityMat4(),
      dirty: Boolean(obj.dirty),
    });
  }
}

function gpuBvhExtractInstancedBatches(
  sceneInput: GPUBVHSceneInput,
  meshes: Map<string, GPUBVHMeshInput>,
  instances: GPUBVHInstanceInput[],
  materials: GPUBVHMaterialInput[]
): void {
  if (!Array.isArray(sceneInput.instancedMeshes)) return;
  for (let b = 0; b < sceneInput.instancedMeshes.length; b++) {
    const batch = sceneInput.instancedMeshes[b];
    if (!batch || batch.visible === false) continue;
    const meshId = String(batch.meshId || batch.geometryId || batch.id || `batch-mesh-${b}`);
    if (!meshes.has(meshId)) {
      meshes.set(meshId, {
        ...tracedBatchGeometry(batch), id: meshId,
        materialIndex: typeof batch.materialIndex === "number" ? batch.materialIndex : 0,
      });
    }
    const batchMat = gpuBvhResolveInlineMat(materials, batch.material, typeof batch.materialIndex === "number" ? batch.materialIndex : 0);
    const first = instances.length;
    gpuBvhPushBatchMatrices(batch, meshId, batchMat, instances);
    tracedInstanceColors(batch, instances, first, materials);
  }
}

function gpuBvhPushBatchMatrices(batch: any, meshId: string, batchMat: number, instances: GPUBVHInstanceInput[]): void {
  let mats = batch._cachedTransforms || batch.matrices || batch.transforms || batch.instances || [];
  if (Array.isArray(mats) && typeof mats[0] === "number") mats = Float32Array.from(mats);
  if (Array.isArray(mats)) {
    for (let j = 0; j < mats.length; j++) {
      const entry = mats[j];
      const mm = Array.isArray(entry) || ArrayBuffer.isView(entry) ? entry : (entry && (entry.modelMatrix || entry.matrix || entry.transform));
      if (!mm) continue;
      instances.push({
        id: `${meshId}#${j}`, meshId,
        objectIndex: batch.baseObjectIndex != null ? (batch.baseObjectIndex + j) : instances.length,
        materialIndex: entry && typeof entry.materialIndex === "number" ? entry.materialIndex : batchMat,
        modelMatrix: mm,
      });
    }
  } else if (ArrayBuffer.isView(mats) && (mats as Float32Array).length >= 16) {
    const f = mats as Float32Array;
    const whole = Math.floor(f.length / 16);
    const nInst = batch.count != null ? Math.min(whole, Math.max(0, batch.count | 0)) : whole;
    for (let j = 0; j < nInst; j++) {
      instances.push({ id: `${meshId}#${j}`, meshId, objectIndex: instances.length, materialIndex: batchMat, modelMatrix: f.subarray(j * 16, j * 16 + 16) });
    }
  }
}

function gpuBvhExtractSceneGeometry(sceneInput: GPUBVHSceneInput): {
  meshes: Map<string, GPUBVHMeshInput>;
  instances: GPUBVHInstanceInput[];
  materials: GPUBVHMaterialInput[];
} {
  const meshes = new Map<string, GPUBVHMeshInput>();
  const instances: GPUBVHInstanceInput[] = [];
  const materials: GPUBVHMaterialInput[] = Array.isArray(sceneInput.materials) ? sceneInput.materials.map(gpuBvhNormalizeMaterial) : [];
  gpuBvhExtractMeshesAndInstances(sceneInput, meshes, instances, materials);
  gpuBvhExtractMeshObjects(sceneInput, meshes, instances, materials);
  gpuBvhExtractInstancedBatches(sceneInput, meshes, instances, materials);
  if (Array.isArray(sceneInput.triangles) && sceneInput.triangles.length > 0) {
    const rawId = "__raw_scene_triangles__";
    meshes.set(rawId, { id: rawId, triangles: sceneInput.triangles });
    instances.push({ id: rawId, meshId: rawId, objectIndex: 0, materialIndex: 0, modelMatrix: gpuBvhIdentityMat4() });
  }
  return { meshes, instances, materials };
}

function gpuBvhBuildWorldTriangles(
  resolvedInstances: Array<{ id: string; objectIndex: number; materialIndex: number; blas: GPUBVHBLASRecord; modelMatrix: ArrayLike<number> }>
): GPUBVHTriangleBuildInput[] {
  const worldTriangles: GPUBVHTriangleBuildInput[] = [];
  for (let i = 0; i < resolvedInstances.length; i++) {
    const inst = resolvedInstances[i]!, mm = inst.modelMatrix, srcTris = inst.blas.triangles;
    for (let k = 0; k < srcTris.length; k++) {
      const t = srcTris[k]!;
      const wt: GPUBVHTriangleBuildInput = {
        v0: gpuBvhTransformPoint(mm, t.v0[0]!, t.v0[1]!, t.v0[2]!),
        v1: gpuBvhTransformPoint(mm, t.v1[0]!, t.v1[1]!, t.v1[2]!),
        v2: gpuBvhTransformPoint(mm, t.v2[0]!, t.v2[1]!, t.v2[2]!),
        uv0: t.uv0, uv1: t.uv1, uv2: t.uv2,
        materialIndex: inst.materialIndex > 0 ? inst.materialIndex : (t.materialIndex ?? 0),
        objectIndex: inst.objectIndex,
        flags: t.flags,
      };
      if (t.n0) wt.n0 = gpuBvhTransformNormal(mm, t.n0[0]!, t.n0[1]!, t.n0[2]!);
      if (t.n1) wt.n1 = gpuBvhTransformNormal(mm, t.n1[0]!, t.n1[1]!, t.n1[2]!);
      if (t.n2) wt.n2 = gpuBvhTransformNormal(mm, t.n2[0]!, t.n2[1]!, t.n2[2]!);
      worldTriangles.push(wt);
    }
  }
  return worldTriangles;
}

const _gpuBvhInstF32 = new Float32Array(18);
const _gpuBvhInstU8 = new Uint8Array(_gpuBvhInstF32.buffer);

function gpuBvhHashInstance(instId: string, blasHash: string, mm: ArrayLike<number>, matIdx: number, objIdx: number): string {
  for (let i = 0; i < 16; i++) _gpuBvhInstF32[i] = Number(mm[i] ?? (i % 5 === 0 ? 1 : 0));
  _gpuBvhInstF32[16] = matIdx; _gpuBvhInstF32[17] = objIdx;
  return `${instId}|${blasHash}|${gpuBvhFnv1a64Hex(_gpuBvhInstU8)}`;
}

function gpuBvhSyncBLAS(
  extracted: { meshes: Map<string, GPUBVHMeshInput>; materials: GPUBVHMaterialInput[] },
  blasCache: Map<string, GPUBVHBLASRecord>,
  forceRebuild: boolean
): { activeBlas: Map<string, GPUBVHBLASRecord>; blasRebuilt: number } {
  let blasRebuilt = 0;
  for (const cachedId of blasCache.keys()) {
    if (!extracted.meshes.has(cachedId)) blasCache.delete(cachedId);
  }
  const activeBlas = new Map<string, GPUBVHBLASRecord>();
  for (const [meshId, mesh] of extracted.meshes.entries()) {
    const cached = blasCache.get(meshId);
    const stableHash = mesh.geometryHash ?? mesh.version;
    if (cached && stableHash != null && cached.hash === String(stableHash) && !forceRebuild) { activeBlas.set(meshId, cached); continue; }
    const tris = gpuBvhMeshToTriangles(mesh);
    const h = stableHash != null ? String(stableHash) : gpuBvhHashMesh(mesh, tris);
    if (!cached || cached.hash !== h || forceRebuild) {
      const built = { id: meshId, hash: h, triangles: tris, pack: gpuBvhBuildLBVH(tris, extracted.materials) };
      blasCache.set(meshId, built);
      activeBlas.set(meshId, built);
      blasRebuilt++;
    } else {
      activeBlas.set(meshId, cached);
    }
  }
  return { activeBlas, blasRebuilt };
}

// gpuBvhResolveInstances pairs the instances with their triangle trees, leaves out
// what would pass maxTriangles, and finds what changed since the previous hashes.
// It fills hashes with the new ones.
function gpuBvhResolveInstances(instances: any[], activeBlas: Map<string, GPUBVHBLASRecord>, previous: Map<string, string>, hashes: Map<string, string>, maxTriangles: number) {
  const resolved: Array<{ id: string; objectIndex: number; materialIndex: number; blas: GPUBVHBLASRecord; modelMatrix: ArrayLike<number> }> = [];
  const moved: number[] = [], dropped = { instances: 0, triangles: 0 };
  let dirtyInstances = 0, dirtyInstanceMask = 0, membershipChanged = false, triTotal = 0;
  hashes.clear();
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i]!, blas = activeBlas.get(inst.meshId!);
    if (!blas || blas.triangles.length === 0) continue;
    if (maxTriangles && triTotal + blas.triangles.length > maxTriangles) {
      dropped.instances++; dropped.triangles += blas.triangles.length;
      continue;
    }
    triTotal += blas.triangles.length;
    const mm = inst.modelMatrix && inst.modelMatrix.length >= 16 ? inst.modelMatrix : gpuBvhIdentityMat4();
    const instId = inst.id || `inst-${i}`, matIdx = inst.materialIndex ?? 0, objIdx = inst.objectIndex ?? i;
    const ih = gpuBvhHashInstance(instId, blas.hash, mm, matIdx, objIdx);
    hashes.set(instId, ih);
    const prevH = previous.get(instId);
    if (prevH === undefined) membershipChanged = true;
    if (inst.dirty || prevH !== ih) {
      dirtyInstances++;
      dirtyInstanceMask = (dirtyInstanceMask | (1 << (objIdx & 31))) >>> 0;
      moved.push(resolved.length);
    }
    resolved.push({ id: instId, objectIndex: objIdx, materialIndex: matIdx, blas, modelMatrix: mm });
  }
  if (previous.size !== hashes.size) membershipChanged = true;
  for (const prevId of previous.keys()) {
    if (!hashes.has(prevId)) {
      membershipChanged = true;
      dirtyInstances++;
    }
  }
  return { resolved, moved, dropped, dirtyInstances, dirtyInstanceMask, membershipChanged, triTotal };
}

function gpuBvhCreateSceneSync(device: any, opts?: GPUBVHUploadOptions): GPUBVHSceneSync {
  if (!device) throw new Error("gpu-bvh-wgpu: WebGPU device is required for createSceneSync");
  const api = (window as any).__gosx_scene3d_bvh_wgpu_api;
  const prefix = (opts && opts.labelPrefix) || "gosx-bvh-sync-";
  const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | ((opts && opts.extraUsage) || 0);
  const blasCache = new Map<string, GPUBVHBLASRecord>();
  let prevInstanceHashes = new Map<string, string>();
  let nextInstanceHashes = new Map<string, string>();
  const maxTriangles = Math.max(0, Math.floor(Number(opts && opts.maxTriangles) || 0));
  let prevLayout = "";
  const st = { droppedInstances: 0, droppedTriangles: 0, refitted: 0, prevGeometryHash: "", prevMatHash: "", incrementalSkips: 0, totalSyncs: 0, lastBlasRebuilt: 0, lastTlasRebuilt: 0, lastDirtyInstances: 0, lastTlasNodeCount: 0, lastInstanceCount: 0, disposed: false };
  const handle: GPUBVHResourceHandle = api.upload(device, api.buildFromTriangles([]), { labelPrefix: prefix, extraUsage: opts?.extraUsage });
  let tlasNodeBuffer = device.createBuffer({ label: prefix + "tlas-nodes", size: 32, usage: storageUsage });
  let tlasInstBuffer = device.createBuffer({ label: prefix + "tlas-instances", size: 144, usage: storageUsage });

  const cleanResult = (info: {
    updated: boolean; dirty: boolean; dirtyInstances: number; dirtyInstanceMask: number;
    fullReset: boolean; blasRebuilt: number; tlasRebuilt: number; instCount: number; triCount: number;
  }): GPUBVHSceneSyncResult => ({
    updated: info.updated, dirty: info.dirty, dirtyInstances: info.dirtyInstances, dirtyInstanceMask: info.dirtyInstanceMask,
    topologyEpoch: handle.getTopologyEpoch(),
    instanceEpoch: handle.getInstanceEpoch(),
    dirtyEpoch: handle.getDirtyEpoch(),
    fullReset: info.fullReset,
    blasRebuilt: info.blasRebuilt, tlasRebuilt: info.tlasRebuilt, incrementalSkips: st.incrementalSkips,
    geometryHash: st.prevGeometryHash, instanceCount: info.instCount, triCount: info.triCount, blasCount: blasCache.size, tlasNodeCount: st.lastTlasNodeCount, handle,
    droppedInstances: st.droppedInstances, droppedTriangles: st.droppedTriangles, refitted: info.tlasRebuilt ? 0 : st.refitted,
  });

  const sync = (sceneInput: GPUBVHSceneInput): GPUBVHSceneSyncResult => {
    if (st.disposed) return cleanResult({ updated: false, dirty: false, dirtyInstances: 0, dirtyInstanceMask: 0, fullReset: false, blasRebuilt: 0, tlasRebuilt: 0, instCount: st.lastInstanceCount, triCount: handle.getPack().triCount });
    st.totalSyncs++;
    const extracted = gpuBvhExtractSceneGeometry(sceneInput || {});
    const matHash = api.buildFromTriangles([], extracted.materials).digestHex as string;
    const matDirty = matHash !== st.prevMatHash;
    const { activeBlas, blasRebuilt } = gpuBvhSyncBLAS(extracted, blasCache, Boolean(sceneInput?.forceRebuild));

    const { resolved, moved, dirtyInstances, dirtyInstanceMask, membershipChanged, triTotal, dropped } =
      gpuBvhResolveInstances(extracted.instances, activeBlas, prevInstanceHashes, nextInstanceHashes, maxTriangles);
    st.droppedInstances = dropped.instances; st.droppedTriangles = dropped.triangles; st.refitted = 0;
    const layout = opts?.refitDynamic ? resolved.map((r) => `${r.id}:${r.blas.triangles.length}:${r.materialIndex}:${r.objectIndex}`).join("|") : "";
    const sameLayout = layout !== "" && layout === prevLayout && !matDirty && !sceneInput?.forceRebuild;
    prevLayout = layout;
    const topologyDirty = !sameLayout && (Boolean(sceneInput?.forceRebuild) || blasRebuilt > 0 || membershipChanged || st.totalSyncs === 1);
    const instanceDirty = dirtyInstances > 0 || matDirty;
    const dirty = topologyDirty || instanceDirty;
    if (!dirty) {
      st.incrementalSkips++; st.lastBlasRebuilt = 0; st.lastTlasRebuilt = 0; st.lastDirtyInstances = 0;
      return cleanResult({ updated: false, dirty: false, dirtyInstances: 0, dirtyInstanceMask: 0, fullReset: false, blasRebuilt: 0, tlasRebuilt: 0, instCount: resolved.length, triCount: handle.getPack().triCount });
    }

    const tlas = gpuBvhBuildTLAS(resolved);
    if (tlas.nodes.byteLength > tlasNodeBuffer.size) { tlasNodeBuffer.destroy?.(); tlasNodeBuffer = device.createBuffer({ label: prefix + "tlas-nodes", size: gpuBvhAlign16(tlas.nodes.byteLength), usage: storageUsage }); }
    if (tlas.instancesData.byteLength > tlasInstBuffer.size) { tlasInstBuffer.destroy?.(); tlasInstBuffer = device.createBuffer({ label: prefix + "tlas-instances", size: gpuBvhAlign16(tlas.instancesData.byteLength), usage: storageUsage }); }
    if (tlas.nodes.byteLength > 0) device.queue.writeBuffer(tlasNodeBuffer, 0, tlas.nodes);
    if (tlas.instancesData.byteLength > 0) device.queue.writeBuffer(tlasInstBuffer, 0, tlas.instancesData);

    if (sameLayout && moved.length) {
      st.refitted = gpuBvhRefitInstances(device, handle, resolved, moved);
      [prevInstanceHashes, nextInstanceHashes] = [nextInstanceHashes, prevInstanceHashes];
      st.prevGeometryHash = handle.getPack().digestHex; st.lastBlasRebuilt = blasRebuilt; st.lastTlasRebuilt = 0;
      st.lastDirtyInstances = dirtyInstances; st.lastInstanceCount = resolved.length;
      return cleanResult({ updated: true, dirty: true, dirtyInstances, dirtyInstanceMask: dirtyInstanceMask >>> 0, fullReset: false, blasRebuilt, tlasRebuilt: 0, instCount: resolved.length, triCount: handle.getPack().triCount });
    }

    const fullReset = topologyDirty || matDirty;
    const effectiveMask = fullReset ? 0xffffffff : (dirtyInstanceMask >>> 0);
    const worldPack = gpuBvhBuildLBVH(gpuBvhBuildWorldTriangles(resolved), extracted.materials);
    handle.update(worldPack, { topology: topologyDirty, instance: instanceDirty, dirtyInstanceMask: effectiveMask, fullReset });
    const tmpHashes = prevInstanceHashes;
    prevInstanceHashes = nextInstanceHashes;
    nextInstanceHashes = tmpHashes;
    st.prevMatHash = matHash; st.prevGeometryHash = worldPack.digestHex; st.lastBlasRebuilt = blasRebuilt; st.lastTlasRebuilt = 1;
    st.lastDirtyInstances = dirtyInstances; st.lastTlasNodeCount = tlas.nodeCount; st.lastInstanceCount = resolved.length;
    return cleanResult({ updated: true, dirty: true, dirtyInstances, dirtyInstanceMask: effectiveMask, fullReset, blasRebuilt, tlasRebuilt: 1, instCount: resolved.length, triCount: worldPack.triCount });
  };

  return {
    sync,
    getHandle: () => handle,
    getTLASBuffers: () => ({ nodes: tlasNodeBuffer, instances: tlasInstBuffer, nodeCount: st.lastTlasNodeCount, instanceCount: st.lastInstanceCount }),
    getTopologyEpoch: () => handle.getTopologyEpoch(),
    getInstanceEpoch: () => handle.getInstanceEpoch(),
    getDirtyEpoch: () => handle.getDirtyEpoch(),
    getDirtyEpochs: () => handle.getDirtyEpochs(),
    stats: () => ({ ...st, topologyEpoch: handle.getTopologyEpoch(), instanceEpoch: handle.getInstanceEpoch(), dirtyEpoch: handle.getDirtyEpoch(), blasCount: blasCache.size, bvh: handle.stats() }),
    dispose: () => { if (st.disposed) return; st.disposed = true; handle.dispose(); tlasNodeBuffer?.destroy?.(); tlasInstBuffer?.destroy?.(); blasCache.clear(); prevInstanceHashes.clear(); nextInstanceHashes.clear(); },
    isDisposed: () => st.disposed,
  };
}

const gpuBvhSyncsByOwner = new WeakMap<object, GPUBVHSceneSync>();

function gpuBvhResolveOwnerKey(ownerOrDevice: any): object | null {
  if (!ownerOrDevice || typeof ownerOrDevice !== "object") return null;
  if (ownerOrDevice.owner && typeof ownerOrDevice.owner === "object") return ownerOrDevice.owner;
  if (ownerOrDevice.resources && typeof ownerOrDevice.resources === "object") {
    return ownerOrDevice.resources.owner || ownerOrDevice.resources;
  }
  return ownerOrDevice;
}

function gpuBvhGetSceneSync(ownerOrCtx: any, opts?: GPUBVHUploadOptions): GPUBVHSceneSync | null {
  const device = ownerOrCtx && (ownerOrCtx.device || (ownerOrCtx.resources && ownerOrCtx.resources.device) || ownerOrCtx);
  const ownerKey = gpuBvhResolveOwnerKey(ownerOrCtx) || device;
  if (!device || !ownerKey) return null;
  let sync = gpuBvhSyncsByOwner.get(ownerKey);
  if (!sync || sync.isDisposed()) {
    sync = gpuBvhCreateSceneSync(device, opts);
    gpuBvhSyncsByOwner.set(ownerKey, sync);
  }
  return sync;
}

function gpuBvhDispose(ownerOrDevice?: any): void {
  const key = gpuBvhResolveOwnerKey(ownerOrDevice);
  if (!key) return;
  const sync = gpuBvhSyncsByOwner.get(key);
  if (sync) {
    sync.dispose();
    gpuBvhSyncsByOwner.delete(key);
  }
}

function gpuBvhRefitLeafBounds(nodes: Float32Array, triIndices: Uint32Array, triangles: Float32Array, nodeIndex: number, first: number, count: number): void {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let k = first; k < first + count; k++) {
    const tri = triIndices[k]! * 12;
    for (let v = 0; v < 3; v++) {
      const x = triangles[tri]! + (v === 0 ? 0 : triangles[tri + 4 * v]!);
      const y = triangles[tri + 1]! + (v === 0 ? 0 : triangles[tri + 4 * v + 1]!);
      const z = triangles[tri + 2]! + (v === 0 ? 0 : triangles[tri + 4 * v + 2]!);
      minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
    }
  }
  const o = nodeIndex * 8;
  nodes[o] = minX; nodes[o + 1] = minY; nodes[o + 2] = minZ;
  nodes[o + 4] = maxX; nodes[o + 5] = maxY; nodes[o + 6] = maxZ;
}

function gpuBvhRefitFromTriangles(source: GPUBVHPackData, triangles: Float32Array): GPUBVHPackData {
  if (triangles.length !== source.triCount * 12) throw new Error("GPUBVH refit triangle data length mismatch");
  const nodes = new Float32Array(source.nodes), nodeWords = new Uint32Array(nodes.buffer);
  const triIndices = new Uint32Array(source.triIndices), updatedTriangles = new Float32Array(triangles);
  for (let i = source.nodeCount - 1; i >= 0; i--) {
    const o = i * 8, triCount = nodeWords[o + 7]!;
    if (triCount > 0) {
      gpuBvhRefitLeafBounds(nodes, triIndices, updatedTriangles, i, nodeWords[o + 3]!, triCount);
    } else {
      const leftO = (i + 1) * 8;
      const rightO = (nodeWords[leftO + 7]! > 0 ? i + 2 : nodeWords[leftO + 3]!) * 8;
      nodes[o] = Math.min(nodes[leftO]!, nodes[rightO]!); nodes[o + 1] = Math.min(nodes[leftO + 1]!, nodes[rightO + 1]!); nodes[o + 2] = Math.min(nodes[leftO + 2]!, nodes[rightO + 2]!);
      nodes[o + 4] = Math.max(nodes[leftO + 4]!, nodes[rightO + 4]!); nodes[o + 5] = Math.max(nodes[leftO + 5]!, nodes[rightO + 5]!); nodes[o + 6] = Math.max(nodes[leftO + 6]!, nodes[rightO + 6]!);
    }
  }
  const worldMin: [number, number, number] = source.nodeCount ? [nodes[0]!, nodes[1]!, nodes[2]!] : [...source.worldMin];
  const worldMax: [number, number, number] = source.nodeCount ? [nodes[4]!, nodes[5]!, nodes[6]!] : [...source.worldMax];
  const result: GPUBVHPackData = { ...source, nodes, triIndices, triangles: updatedTriangles, worldMin, worldMax, digestHex: "" };
  result.digestHex = gpuBvhHashPack(result);
  return result;
}

function gpuBvhBindRefit(normalizePack: (p: GPUBVHPackData | ArrayBuffer | Uint8Array) => GPUBVHPackData) {
  return (packOrBytes: GPUBVHPackData | ArrayBuffer | Uint8Array, triangles: Float32Array) =>
    gpuBvhRefitFromTriangles(normalizePack(packOrBytes), triangles);
}

Object.assign((window as any).__gosx_scene3d_bvh_wgpu_api, {
  FLAG_SAH: GPU_BVH_FLAG_SAH,
  FLAG_STACKLESS: GPU_BVH_FLAG_STACKLESS,
  FLAG_LBVH: GPU_BVH_FLAG_LBVH,
  WGSL_BVH_TLAS_TRAVERSAL,
  morton3D: gpuBvhMorton3D,
  buildLBVH: gpuBvhBuildLBVH,
  buildBLAS: gpuBvhBuildBLAS,
  buildTLAS: gpuBvhBuildTLAS,
  extractSceneGeometry: gpuBvhExtractSceneGeometry,
  createSceneSync: gpuBvhCreateSceneSync,
  getSceneSync: gpuBvhGetSceneSync,
  dispose: gpuBvhDispose,
});

function gpuBvhWriteTyped(device: any, buf: any, arr: ArrayBufferView): void {
  if (!arr.byteLength) return;
  const aligned = Math.ceil(arr.byteLength / 16) * 16;
  if (aligned === arr.byteLength) {
    device.queue.writeBuffer(buf, 0, arr.buffer, arr.byteOffset, arr.byteLength);
    return;
  }
  const padded = new Uint8Array(aligned);
  padded.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  device.queue.writeBuffer(buf, 0, padded.buffer, 0, aligned);
}

type GPUBVHDirtyIndex = { refitter?: ReturnType<typeof createBVHRefitter> };

function gpuBvhUploadDirty(device: any, buffers: GPUBVHBufferSet, pack: GPUBVHPackData,
  dirty: GPUBVHDirtyIndex, ids: readonly number[] | Uint32Array,
  writeHeaderFull: (buf: any, pack: GPUBVHPackData) => void): number {
  if (!ids.length) return 0;
  dirty.refitter ??= createBVHRefitter(pack);
  const ranges = dirty.refitter.refit(ids);
  let written = 0;
  for (const kind of ["triangles", "nodes"] as const) {
    const data = pack[kind];
    for (const { offsetBytes, sizeBytes } of ranges[kind]) {
      device.queue.writeBuffer(buffers[kind], offsetBytes, data.buffer, data.byteOffset + offsetBytes, sizeBytes);
      written += sizeBytes;
    }
  }
  if (ranges.nodes[0]?.offsetBytes === 0) {
    const n = pack.nodes;
    pack.worldMin = [n[0]!, n[1]!, n[2]!];
    pack.worldMax = [n[4]!, n[5]!, n[6]!];
    writeHeaderFull(buffers.header, pack);
    written += 48;
  }
  // Computing a full content hash on every vertex edit would dominate
  // the refit. Materialize it only for callers requesting the digest.
  let digest: string | undefined;
  Object.defineProperty(pack, "digestHex", { enumerable: true, configurable: true,
    get() { return digest ??= gpuBvhHashPack(pack); },
    set(value: string) { digest = value; },
  });
  return written;
}

// Rewrites the triangles of the moved instances where they are in the pack and
// refits their bounds. The pack holds one run of triangles per instance, in order.
function gpuBvhRefitInstances(device: any, handle: GPUBVHResourceHandle,
  resolved: Array<{ id: string; objectIndex: number; materialIndex: number; blas: GPUBVHBLASRecord; modelMatrix: ArrayLike<number> }>,
  moved: number[]): number {
  const pack = handle.getPack(), count = pack.triCount;
  const dst = { triangles: pack.triangles, triU32: new Uint32Array(pack.triangles.buffer, pack.triangles.byteOffset, pack.triangles.length),
    shading: pack.shading, boxMin: new Float32Array(count * 3), boxMax: new Float32Array(count * 3), centroids: new Float32Array(count * 3) };
  const starts: number[] = [0];
  for (const r of resolved) starts.push(starts[starts.length - 1]! + r.blas.triangles.length);
  const ids: number[] = [];
  const matCap = Math.max(0, pack.materialCount - 1);
  for (const at of moved) {
    const tris = gpuBvhBuildWorldTriangles([resolved[at]!]);
    for (let k = 0; k < tris.length; k++) {
      gpuBvhWriteTriangleItem(tris[k]!, starts[at]! + k, matCap, dst);
      ids.push(starts[at]! + k);
    }
    // Vertex normals are not part of the bounds, so the refit does not upload them.
    const offset = starts[at]! * 64;
    device.queue.writeBuffer(handle.getBuffers().shading, offset, pack.shading.buffer, pack.shading.byteOffset + offset, tris.length * 64);
  }
  handle.refitDirty(ids);
  return ids.length;
}

// ── The scene as the renderers draw it ──────────────────────────────────────

// [r, g, b, a] of a CSS colour as the renderers read it, or null.
function tracedColor(value: any): number[] | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parse = (window as any).__gosx_scene3d_api?.sceneColorRGBA;
  if (parse) {
    const rgba = parse(value, [-1, -1, -1, 1]);
    return rgba[0] < 0 ? null : rgba;
  }
  const hex = /^#([0-9a-fA-F]{6})$/.exec(value.trim());
  return hex ? [0, 2, 4].map((o) => parseInt(hex[1]!.slice(o, o + 2), 16) / 255) : null;
}

function tracedLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// A skinned mesh in its current pose, in model space: the same linear blend
// the vertex shaders run.
function tracedSkinnedMesh(obj: any): GPUBVHMeshInput | null {
  const vertices = obj.vertices, joints = vertices?.joints, weights = vertices?.weights;
  const matrices = obj.skin?.jointMatrices, positions = vertices?.positions;
  if (!matrices || matrices.length < 16 || !joints || !weights || !positions || positions.length < 9) return null;
  const normals = vertices.normals, count = Math.floor(positions.length / 3);
  const outP = new Float32Array(count * 3), outN = normals ? new Float32Array(count * 3) : undefined;
  const m = new Float64Array(16);
  for (let v = 0; v < count; v++) {
    m.fill(0);
    for (let k = 0; k < 4; k++) {
      const w = Number(weights[v * 4 + k]) || 0, base = (joints[v * 4 + k] | 0) * 16;
      if (!w || base + 16 > matrices.length) continue;
      for (let e = 0; e < 16; e++) m[e]! += w * matrices[base + e];
    }
    outP.set(gpuBvhTransformPoint(m, positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]), v * 3);
    if (outN) outN.set(gpuBvhTransformNormal(m, normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]), v * 3);
  }
  return { positions: outP, normals: outN, uvs: vertices.uvs, indices: obj.indices || vertices.indices, materialIndex: 0 };
}

// Says when a posed or world-baked mesh changes without hashing every triangle.
function tracedPlacedHash(obj: any, mesh: GPUBVHMeshInput): string | undefined {
  const source = obj.geometryHash ?? obj.meshHash ?? obj.version;
  const matrices = obj.skin?.jointMatrices || obj._worldBakedMatrix;
  if (!obj.skin && source == null) return undefined;
  return `${source ?? ""}:${mesh.positions?.length}:${tracedHash(Float32Array.from(matrices))}`;
}

// Tells two sets of floats apart. It runs every frame, so it reads whole words.
function tracedHash(values: Float32Array): string {
  const words = new Uint32Array(values.buffer, values.byteOffset, values.length);
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    a = Math.imul(a ^ words[i]!, 0x01000193);
    b = Math.imul(b ^ words[i]! ^ (a >>> 15), 0x85ebca6b);
    b ^= b >>> 13;
  }
  return `${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}`;
}

// The geometry of an instanced batch: its own streams, or what the renderer
// generates for its kind and sizes.
function tracedBatchGeometry(batch: any): any {
  if (batch.positions || batch.triangles) {
    return { geometryHash: batch.geometryHash ?? batch.version, positions: batch.positions, normals: batch.normals, uvs: batch.uvs, indices: batch.indices, triangles: batch.triangles };
  }
  const generate = (window as any).__gosx_scene3d_api?.generateInstancedGeometry;
  const dims: Record<string, unknown> = { vertices: batch.vertices };
  for (const key of ["size", "width", "height", "depth", "radius", "radiusTop", "radiusBottom", "tube", "segments", "radialSegments", "tubularSegments"]) {
    if (batch[key]) dims[key] = batch[key];
  }
  const geometry = generate ? generate(batch.kind, dims) : null;
  if (!geometry) return { positions: batch.vertices };
  return { positions: geometry.positions, normals: geometry.normals, uvs: geometry.uvs, indices: geometry.indices };
}

// Instance colours tint the albedo, so each colour of a batch is a material.
function tracedInstanceColors(batch: any, instances: GPUBVHInstanceInput[], first: number, materials: GPUBVHMaterialInput[]): void {
  const count = instances.length - first;
  const prepare = (window as any).__gosx_scene3d_api?.scenePrepareInstancedColors;
  const colors = prepare && batch.colors ? prepare(batch, batch.colors, count) : null;
  if (!colors || colors.length < count * 4) return;
  const made = new Map<string, number>();
  for (let j = 0; j < count; j++) {
    const inst = instances[first + j]!, rgb = [colors[j * 4]!, colors[j * 4 + 1]!, colors[j * 4 + 2]!];
    if (rgb[0] === 1 && rgb[1] === 1 && rgb[2] === 1) continue;
    const key = `${inst.materialIndex}:${rgb.join(",")}`;
    let index = made.get(key);
    if (index === undefined) {
      const source: any = materials[inst.materialIndex || 0] || { baseColor: [0.8, 0.8, 0.8] };
      index = materials.length;
      materials.push({ ...source, baseColor: (source.baseColor || [0.8, 0.8, 0.8]).map((c: number, i: number) => c * rgb[i]!) });
      made.set(key, index);
    }
    inst.materialIndex = index;
  }
}

// ── Lights and environment ──────────────────────────────────────────────────

// Layout of the uniform block TRACED_WGSL declares, in floats.
const TRACED_MAX_LIGHTS = 64;
let tracedLightsWarned = false;
const TRACED_HEADER_FLOATS = 48; // count, four environment terms, seven SH rows
const TRACED_LIGHT_FLOATS = 24;
const TRACED_FLOATS = TRACED_HEADER_FLOATS + TRACED_MAX_LIGHTS * TRACED_LIGHT_FLOATS;

function tracedVector(value: any, fallback: number[]): number[] {
  if (!value) return fallback;
  if (typeof value.length === "number") return [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0];
  return [Number(value.x) || 0, Number(value.y) || 0, Number(value.z) || 0];
}

function tracedNormalize(v: number[], fallback: number[]): number[] {
  const len = Math.hypot(v[0]!, v[1]!, v[2]!);
  return len > 1e-6 ? [v[0]! / len, v[1]! / len, v[2]! / len] : fallback;
}

function tracedCross(a: number[], b: number[]): number[] {
  return [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
}

// The two half edges of a rectangular light, built as the forward pass builds
// them: the lit side follows the light's direction.
function tracedRectAxes(n: number[], width: number, height: number): [number[], number[]] {
  const r = tracedNormalize(tracedCross(Math.abs(n[2]!) > 0.9 ? [1, 0, 0] : [0, 0, 1], n), [1, 0, 0]);
  return [r.map((v) => v * width / 2), tracedCross(r, n).map((v) => v * height / 2)];
}

interface TracedLightRecord {
  type: number; position: number[]; direction: number[]; color: number[]; range: number; decay: number;
  cone: number[]; halfWidth: number[]; halfHeight: number[];
}

function tracedLightBase(light: any, color: number[]): TracedLightRecord {
  return {
    type: 2,
    position: light.position ? tracedVector(light.position, [0, 0, 0]) : tracedVector(light, [0, 0, 0]),
    direction: tracedNormalize(tracedVector(light.direction || { x: light.directionX, y: light.directionY ?? -1, z: light.directionZ }, [0, -1, 0]), [0, -1, 0]),
    color, range: Number(light.range) || 0, decay: light.decay != null ? Number(light.decay) : 2,
    cone: [-1, -1, 0, 0], halfWidth: [0, 0, 0], halfHeight: [0, 0, 0],
  };
}

function tracedSceneLight(light: any, color: number[]): TracedLightRecord {
  const out = tracedLightBase(light, color);
  const kind = String(light.kind || "point").toLowerCase();
  if (kind === "directional") out.type = 1;
  if (kind === "spot") {
    const angle = Number(light.angle ?? light.spotAngle) || Math.PI / 6;
    const penumbra = Math.max(0, Math.min(1, Number(light.penumbra) || 0));
    out.type = 3;
    out.cone = [Math.cos(angle), Math.cos(angle * (1 - penumbra)), 0, 0];
  }
  if (kind === "rect-area") {
    const [w, h] = tracedRectAxes(out.direction, Math.max(0, Number(light.width ?? 1)), Math.max(0, Number(light.height ?? 1)));
    out.type = 4; out.halfWidth = w; out.halfHeight = h;
  }
  return out;
}

// scene.AreaLight, with the defaults and axes of the LTC pass.
function tracedAreaLight(light: any, color: number[]): TracedLightRecord {
  const kind = String(light.kind || light.shape || "rect").trim().toLowerCase();
  const disk = kind === "disk" || kind === "disc", tube = kind === "tube" || kind === "line" || kind === "capsule";
  const radius = light.radius != null ? Math.max(0.02, Number(light.radius)) : 0.25;
  const size = (value: any): number => disk && light.radius != null ? radius * 2 : value != null ? Math.max(0.02, Number(value)) : radius * 2;
  const width = size(light.width);
  // The height of a tube is its radius.
  const height = !tube ? size(light.height) : light.radius == null && light.height != null ? Math.max(0.02, Number(light.height)) : radius;
  const normal = tracedNormalize(tracedVector(light.normal || light.direction, [0, -1, 0]), [0, -1, 0]);
  const tangent = tracedVector(light.tangent, [1, 0, 0]);
  const dot = tangent[0]! * normal[0]! + tangent[1]! * normal[1]! + tangent[2]! * normal[2]!;
  const u = tracedNormalize([0, 1, 2].map((i) => tangent[i]! - normal[i]! * dot),
    tracedNormalize(tracedCross(Math.abs(normal[1]!) < 0.99 ? [0, 1, 0] : [1, 0, 0], normal), [1, 0, 0]));
  const v = tracedNormalize(tracedCross(normal, u), [0, 0, 1]);
  const hw = disk ? Math.max(width, height) / 2 : width / 2, hh = disk ? hw : tube ? height : height / 2;
  return {
    type: 4, position: tracedVector(light.position, [0, 2, 0]), direction: normal, color, range: 0, decay: 2,
    cone: [-1, -1, disk ? 1 : tube ? 2 : 0, light.twoSided || tube ? 1 : 0],
    halfWidth: u.map((x) => x * hw), halfHeight: v.map((x) => x * hh),
  };
}

// tracedScene packs the lights and the environment terms of a render bundle
// with the colours, intensities and defaults the forward pass shades with.
// probeSH is that pass's packed probe light, with Environment.IBL's harmonics.
function tracedScene(bundle: any, lights?: any[], probeSH?: Float32Array | null): { data: Float32Array; count: number; hash: string } {
  const env = bundle?.environment || {};
  const physical = String(env.lightModel || "").trim().toLowerCase() === "physical";
  const list: any[] = Array.isArray(lights) ? lights : Array.isArray(bundle?.lights) ? bundle.lights : [];
  const data = new Float32Array(TRACED_FLOATS);
  const channel = (c: number): number => (physical ? tracedLinear(c) : c);
  const colorOf = (value: any, fallback: number[]): number[] => {
    if (Array.isArray(value)) return [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0];
    return (tracedColor(value) || fallback).slice(0, 3).map(channel);
  };
  const add = (at: number, color: number[], scale: number): void => {
    for (let i = 0; i < 3; i++) data[at + i]! += color[i]! * scale;
  };
  // [4] sky and [8] ground of the ambient lights, [12] and [16] of the environment.
  for (const [key, at, fallback] of [["ambient", 12, [1, 1, 1]], ["sky", 12, [0.88, 0.94, 1]], ["ground", 16, [0.12, 0.16, 0.22]]] as [string, number, number[]][]) {
    const scale = Number(env[key + "Intensity"]) || 0, color = colorOf(env[key + "Color"], fallback);
    add(at, color, scale);
    if (key === "ambient") add(16, color, scale);
  }
  const records: TracedLightRecord[] = [];
  for (const light of list) {
    if (!light) continue;
    const kind = String(light.kind || "point").toLowerCase();
    const intensity = light.intensity != null ? Math.max(0, Number(light.intensity)) : 1;
    const color = colorOf(light.color, [1, 1, 1]).map((c) => c * intensity);
    if (kind === "ambient" || (kind === "light-probe" && !light.coefficients?.length)) {
      add(4, color, 1); add(8, color, 1);
    } else if (kind === "hemisphere") {
      add(4, color, 1); add(8, colorOf(light.groundColor, [0, 0, 0]), intensity);
    } else if (kind !== "light-probe") {
      records.push(tracedSceneLight(light, color));
    }
  }
  for (const light of Array.isArray(env.areaLights) ? env.areaLights : []) {
    const intensity = light.intensity != null ? Math.max(0, Number(light.intensity)) : 1;
    // Their pass reads a CSS colour as sRGB whatever the light model.
    const color = Array.isArray(light.color) ? colorOf(light.color, [1, 1, 1]) : (tracedColor(light.color) || [1, 1, 1]).slice(0, 3).map((c: number) => Math.pow(c, 2.2));
    records.push(tracedAreaLight(light, color.map((c) => c * intensity)));
  }
  if (probeSH) data.set(probeSH, 20);
  else (window as any).__gosx_scene3d_api?.scenePackProbeSH?.(data.subarray(20, 48), list, list.length, physical);
  const count = Math.min(records.length, TRACED_MAX_LIGHTS);
  if (records.length > count && !tracedLightsWarned) {
    tracedLightsWarned = true;
    console.warn(`[gosx] path tracing and GI use the first ${count} lights; ${records.length - count} are left out`);
  }
  for (let i = 0; i < count; i++) {
    const r = records[i]!, at = TRACED_HEADER_FLOATS + i * TRACED_LIGHT_FLOATS;
    data.set([...r.position, r.type, ...r.direction, r.range, ...r.color, r.decay, ...r.cone,
      ...r.halfWidth, 0, ...r.halfHeight, 0], at);
  }
  new Uint32Array(data.buffer)[0] = count;
  return { data, count, hash: tracedHash(data) };
}

// The lights and environment for compute shaders. The consumer declares
// `var<uniform> traced: GosxTraced` in its own binding.
const TRACED_WGSL = [
  "struct GosxTracedLight { posType: vec4f, dirRange: vec4f, colorDecay: vec4f, cone: vec4f, halfW: vec4f, halfH: vec4f };",
  `struct GosxTraced { count: vec4u, lightSky: vec4f, lightGround: vec4f, envSky: vec4f, envGround: vec4f, sh: array<vec4f, 7>, lights: array<GosxTracedLight, ${TRACED_MAX_LIGHTS}> };`,
  "struct GosxTracedSample { L: vec3f, dist: f32, radiance: vec3f };",
  // Seen from a surface, the ambient and hemisphere terms are a sky above and a ground below.
  "fn gosxTracedAmbient(d: vec3f) -> vec3f {",
  "    return select(traced.lightGround.rgb, traced.lightSky.rgb, d.y >= 0.0) + gosxTracedProbe(d, vec2f(1.5, 4.0));",
  "}",
  // The packed probe light is averaged over the hemisphere around a normal, which
  // scales its bands by 2/3 and 1/4. band (1, 1) reads it so; (1.5, 4) undoes the
  // average and gives the light from the one direction d.
  "fn gosxTracedProbe(d: vec3f, band: vec2f) -> vec3f {",
  "    let q = d.xyzz * d.yzzx; let third = vec3f(traced.sh[3].z, traced.sh[4].z, traced.sh[5].z) / 3.0;",
  "    let l0 = vec3f(traced.sh[0].w, traced.sh[1].w, traced.sh[2].w) + third;",
  "    let l1 = vec3f(dot(traced.sh[0].xyz, d), dot(traced.sh[1].xyz, d), dot(traced.sh[2].xyz, d));",
  "    let l2 = vec3f(dot(traced.sh[3], q), dot(traced.sh[4], q), dot(traced.sh[5], q)) - third + traced.sh[6].rgb * (d.x * d.x - d.y * d.y);",
  "    return max(l0 + band.x * l1 + band.y * l2, vec3f(0.0));",
  "}",
  "fn gosxTracedEnvironment(d: vec3f) -> vec3f { return select(traced.envGround.rgb, traced.envSky.rgb, d.y >= 0.0); }",
  // The diffuse term of the forward pass at a surface with normal n.
  "fn gosxTracedHemisphere(n: vec3f) -> vec3f {",
  "    let up = n.y * 0.5 + 0.5;",
  "    return gosxTracedProbe(n, vec2f(1.0)) + mix(traced.lightGround.rgb + traced.envGround.rgb, traced.lightSky.rgb + traced.envSky.rgb, up);",
  "}",
  // The light arriving at P from light i; u picks a point of an area light.
  "fn gosxTracedSample(i: u32, P: vec3f, u: vec2f) -> GosxTracedSample {",
  "    let l = traced.lights[i];",
  "    let kind = u32(l.posType.w);",
  "    if (kind == 1u) { return GosxTracedSample(normalize(-l.dirRange.xyz), 1e5, l.colorDecay.rgb); }",
  "    var at = l.posType.xyz;",
  "    var area = 0.0;",
  "    if (kind == 4u) {",
  "        let v = u * 2.0 - vec2f(1.0);",
  "        if (l.cone.z == 1.0) {",
  "            let r = sqrt(u.x); let a = u.y * 6.2831853;",
  "            at += (l.halfW.xyz * cos(a) + l.halfH.xyz * sin(a)) * r;",
  "            area = 3.14159265 * dot(l.halfW.xyz, l.halfW.xyz);",
  "        } else if (l.cone.z == 2.0) {",
  "            let side = cross(l.halfW.xyz, P - l.posType.xyz);",
  "            let radius = length(l.halfH.xyz);",
  "            at += l.halfW.xyz * v.x + side / max(length(side), 1e-5) * radius * v.y;",
  "            area = 4.0 * length(l.halfW.xyz) * radius;",
  "        } else {",
  "            at += l.halfW.xyz * v.x + l.halfH.xyz * v.y;",
  "            area = 4.0 * length(l.halfW.xyz) * length(l.halfH.xyz);",
  "        }",
  "    }",
  "    let toLight = at - P;",
  "    let dist = length(toLight);",
  "    let L = toLight / max(dist, 1e-4);",
  "    if (kind == 4u) {",
  // Range and decay of a panel go by the distance to its centre, as in the forward pass.
  "        let centre = distance(l.posType.xyz, P);",
  "        var fade = pow(max(centre, 1.0), 2.0 - l.colorDecay.w);",
  "        if (l.dirRange.w > 0.0) { let ratio = clamp(1.0 - pow(centre / l.dirRange.w, 4.0), 0.0, 1.0); fade *= ratio * ratio; }",
  "        var facing = dot(l.dirRange.xyz, -L);",
  "        if (l.cone.w > 0.5) { facing = abs(facing); }",
  "        if (l.cone.z == 2.0) { facing = 1.0; }",
  "        return GosxTracedSample(L, dist, l.colorDecay.rgb * fade * area * max(facing, 0.0) / max(dist * dist, area * 0.16));",
  "    }",
  "    var atten = 1.0 / max(pow(dist, l.colorDecay.w), 0.0001);",
  "    if (l.dirRange.w > 0.0) {",
  "        let ratio = clamp(1.0 - pow(dist / l.dirRange.w, 4.0), 0.0, 1.0);",
  "        atten *= ratio * ratio;",
  "    }",
  "    if (kind == 3u) { atten *= clamp((dot(L, -l.dirRange.xyz) - l.cone.x) / max(l.cone.y - l.cone.x, 0.001), 0.0, 1.0); }",
  "    return GosxTracedSample(L, dist, l.colorDecay.rgb * atten);",
  "}",
].join("\n");

// ── The shared tree (Environment.GPUBVH) ────────────────────────────────────

// gpuBvhFrame keeps one tree per renderer for every traced feature, built with
// the scene's GPUBVH settings. It returns null while the setting is off, or no
// feature traces: the tree costs a CPU pass over the meshes every frame.
function gpuBvhFrame(owner: any, bundle: any): GPUBVHSceneSyncResult | null {
  const env = bundle?.environment, config = env?.gpuBVH;
  const on = (setting: any): boolean => setting === true || setting?.enabled === true;
  if (!on(config) || !(on(env.gi) || on(env.pathTracer))) {
    if (owner._gosxBVHKey !== undefined) { gpuBvhDispose(owner); owner._gosxBVHKey = owner._gosxBVHStats = undefined; }
    return null;
  }
  const key = `${config.maxTriangles || 0}|${Boolean(config.refitDynamic)}`;
  if (owner._gosxBVHKey !== key) { gpuBvhDispose(owner); owner._gosxBVHKey = key; }
  const sync = gpuBvhGetSceneSync(owner, { labelPrefix: "gosx-bvh-", maxTriangles: config.maxTriangles, refitDynamic: config.refitDynamic });
  if (!sync) return null;
  const result = sync.sync(bundle);
  const stats = { triangles: result.triCount, instances: result.instanceCount, droppedTriangles: result.droppedTriangles || 0,
    droppedInstances: result.droppedInstances || 0, refitted: result.refitted || 0 };
  if (stats.droppedInstances && stats.droppedInstances !== owner._gosxBVHStats?.droppedInstances) {
    console.warn(`[gosx] GPUBVH: MaxTriangles ${config.maxTriangles} leaves out ${stats.droppedInstances} mesh instances (${stats.droppedTriangles} triangles)`);
  }
  owner._gosxBVHStats = stats;
  return result;
}

Object.assign((window as any).__gosx_scene3d_bvh_wgpu_api, {
  frame: gpuBvhFrame,
  scene: tracedScene,
  SCENE_BYTES: TRACED_FLOATS * 4,
  SCENE_WGSL: TRACED_WGSL,
});
