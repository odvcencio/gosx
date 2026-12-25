// gpu-scene-wgpu.ts — Content-gated GPU-driven Scene & 2-pass Hi-Z meshlet culling host for WebGPU.
// Uses <= 4 mega-packed storage buffers per shader stage (vertexPool, indexPool, meshlets, instancesMaterials).
// Exposed via window.__gosx_scene3d_gpu_scene_wgpu_api.

interface GPUSceneMeshletInput {
  boundsCenter: [number, number, number];
  boundsRadius: number;
  coneAxisI8: [number, number, number, number];
  vertexOffset: number;
  indexOffset: number;
  vertexCount: number;
  triangleCount: number;
  lodError: number;
  parentError: number;
  materialId: number;
  level: number;
}

interface GPUSceneInstanceInput {
  model: ArrayLike<number>;
  boundsCenter: [number, number, number];
  boundsRadius: number;
  firstMeshlet: number;
  meshletCount: number;
  materialId: number;
  flags?: number; rootNode?: number; // 1 + the node of input.hierarchy to start from
}

interface GPUSceneMaterialInput {
  baseColor?: [number, number, number, number];
  emissive?: [number, number, number];
  roughness?: number;
  metallic?: number;
  ior?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  albedoTex?: number;
  normalTex?: number;
  mrTex?: number;
  flags?: number;
}

interface GPUSceneUploadInput {
  vertexPool: Uint8Array | ArrayBuffer;
  indexPool: Uint32Array | Uint8Array | ArrayBuffer;
  meshlets: GPUSceneMeshletInput[] | Uint8Array | ArrayBuffer;
  meshletCount?: number;
  instances: GPUSceneInstanceInput[];
  materials: GPUSceneMaterialInput[];
  geometryHash?: string | number; instancesHash?: string | number; materialsHash?: string | number;
  geometryDirty?: boolean; instancesDirty?: boolean; materialsDirty?: boolean; force?: boolean; hierarchy?: GPUSceneHierarchyInput; dagNodes?: GPUSceneDAGNodeInput[] | Uint8Array; dagChildIDs?: Uint32Array | number[]; dagHash?: string | number;
}

interface GPUSceneNegotiation {
  supported: boolean;
  mode: "gpu-scene" | "forward-fallback";
  reason: string;
  maxStorageBuffersPerShaderStage: number;
  maxStorageBuffersInVertexStage: number;
  indirectFirstInstance: boolean;
}

interface GPUSceneCullFrameInput {
  swThresholdPx?: number; swCapacity?: number;
  viewProj: ArrayLike<number>;
  invViewProj?: ArrayLike<number>;
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  lodErrorThreshold?: number;
  lodErrorPixels?: number;
  compactRaster?: boolean;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number]; groundColor?: [number, number, number];
  iblStrength?: number; envIntensity?: number; shadowMatrix?: ArrayLike<number>;
  hasShadowMap?: boolean; cells?: Uint32Array; hasVSM?: boolean; shadowStrength?: number; shadowBias?: number;
  viewportWidth: number;
  viewportHeight: number;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface GPUSceneHostController {
  negotiate: () => GPUSceneNegotiation;
  uploadScene: (input: GPUSceneUploadInput) => boolean;
  syncScene: (input: GPUSceneUploadInput) => GPUSceneSyncResult;
  preparePipelines: () => void;
  ensureHiZ: (width: number, height: number) => void;
  dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  buildHiZ: (encoder: any, depthView: any, width: number, height: number, inlineTiming?: boolean) => boolean;
  dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  selectDAGCut: (errThresh: number | null, revision?: string | number) => GPUSceneDAGCutResult | null;
  buffers: () => { vertexPool: any; indexPool: any; meshlets: any; instancesMaterials: any; drawArgsAndVis: any; viewUniforms: any; viewUniformsLate: any; };
  hizView: () => any;
  hizLevels: () => Array<{ x: number; y: number; w: number; h: number }>;
  counts: () => { instanceCount: number; meshletCount: number; materialCount: number; totalClusterDraws: number; maxDrawArgs: number; drawIndirectByteOffset: number; dispatchVec4Offset?: number; };
  stats: () => Record<string, unknown>; walkCounters: () => any[]; walkCounts: (words: Uint32Array) => Record<string, number>; pageStats: () => { pages: number; resident: number; slots: number } | null; castShadows: (encoder: any, maps: any[], rasterWGSL: () => string, lodErrorPixels?: number, newPages?: any) => void; shadowVersion: () => number; shadowTriangles: () => any; partitionSurvivingClusters: <T extends { screenExtentPx: number; triangleCount?: number }>(clusters: T[], thresholdPx?: number) => { hwClusters: T[]; swClusters: T[]; thresholdPx: number; swTriangleCount: number; indirectArgs: Uint32Array }; swIndirectArgsBuffer: () => any; dispatchSWRaster: (pass: any, controller: { dispatch: (pass: any, indirectBuffer?: any) => void; updateTriangleCount?: (count: number) => void }) => boolean;
  dispose: () => void;
  isDisposed: () => boolean;
}

// Keep (function () { at line 107 for architecture ratchet anchor alignment.
// Supporting helpers live below this closure within default function budgets.
//
// Zero per-frame static geometry re-upload via FNV-1a dirty checks.
// Supports dual-phase view uniforms and explicit fallback draw separation.
// Compatible with VisBuffer deferred PBR compute resolution.
// Max 4 storage buffers bound in compute/vertex stages.
(function () {
  const GPU_VERTEX_STRIDE_BYTES = 32;
  const GPU_MESHLET_STRIDE_BYTES = 48;
  const GPU_INSTANCE_VEC4_STRIDE = 8; // 128 bytes
  const GPU_MATERIAL_VEC4_STRIDE = 4; // 64 bytes
  const INST_MAT_HEADER_VEC4S = 2; // vec4u[0] counts/offsets + vec4u[1] O(1) dispatch table header (S3D-44)
  const GPU_MAX_INSTANCES = 0x3ffff;
  const GPU_MAX_MESHLETS_PER_INSTANCE = 0x3fff;
  const DRAW_ARGS_HEADER_U32S = 16; // 64 bytes header inside drawArgsAndVis
  const VIEW_UNIFORM_BYTES = 640; // 40 * vec4

  const _halfF32 = new Float32Array(1);
  const _halfU32 = new Uint32Array(_halfF32.buffer);

  function floatToHalfBits(val: number): number {
    _halfF32[0] = val;
    const x = _halfU32[0]!;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x800000) >>> (1 - exp);
      const bias = 0xfff + ((m >>> 12) & 1);
      return sign | ((m + bias) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    const bias = 0xfff + ((mant >>> 12) & 1);
    return sign | ((exp << 10) + ((mant + bias) >>> 13));
  }

  function packOctNormalU32(nx: number, ny: number, nz: number): number {
    let x = nx;
    let y = ny;
    let z = nz;
    const l = Math.abs(x) + Math.abs(y) + Math.abs(z);
    if (l > 1e-12) {
      x /= l;
      y /= l;
      z /= l;
    } else {
      x = 0;
      y = 1;
      z = 0;
    }
    if (z < 0) {
      const ox = (1 - Math.abs(y)) * (x < 0 ? -1 : 1);
      const oy = (1 - Math.abs(x)) * (y < 0 ? -1 : 1);
      x = ox;
      y = oy;
    }
    const ix = Math.round(Math.max(-1, Math.min(1, x)) * 32767) & 0xffff;
    const iy = Math.round(Math.max(-1, Math.min(1, y)) * 32767) & 0xffff;
    return (ix | (iy << 16)) >>> 0;
  }

  function packSnorm4x8(x: number, y: number, z: number, w: number): number {
    const q = (v: number): number => (Math.round(Math.max(-1, Math.min(1, v)) * 127) & 0xff);
    return (q(x) | (q(y) << 8) | (q(z) << 16) | (q(w) << 24)) >>> 0;
  }

  function packHalf2x16(a: number, b: number): number {
    return (floatToHalfBits(a) | (floatToHalfBits(b) << 16)) >>> 0;
  }

  function packGPUVertexPool(
    positions: ArrayLike<number>,
    normals?: ArrayLike<number>,
    uvs?: ArrayLike<number>,
    tangents?: ArrayLike<number>,
    materialId = 0
  ): Uint8Array {
    const vCount = Math.floor(positions.length / 3);
    const out = new Uint8Array(vCount * GPU_VERTEX_STRIDE_BYTES);
    const dv = new DataView(out.buffer);
    for (let v = 0; v < vCount; v++) {
      const off = v * GPU_VERTEX_STRIDE_BYTES;
      dv.setFloat32(off + 0, positions[v * 3 + 0] || 0, true);
      dv.setFloat32(off + 4, positions[v * 3 + 1] || 0, true);
      dv.setFloat32(off + 8, positions[v * 3 + 2] || 0, true);
      const nx = normals ? normals[v * 3 + 0] ?? 0 : 0;
      const ny = normals ? normals[v * 3 + 1] ?? 1 : 1;
      const nz = normals ? normals[v * 3 + 2] ?? 0 : 0;
      dv.setUint32(off + 12, packOctNormalU32(nx, ny, nz), true);
      const u = uvs ? uvs[v * 2 + 0] || 0 : 0;
      const tv = uvs ? uvs[v * 2 + 1] || 0 : 0;
      dv.setUint32(off + 16, packHalf2x16(u, tv), true);
      const tx = tangents ? tangents[v * 4 + 0] ?? 1 : 1;
      const ty = tangents ? tangents[v * 4 + 1] ?? 0 : 0;
      const tz = tangents ? tangents[v * 4 + 2] ?? 0 : 0;
      const tw = tangents ? tangents[v * 4 + 3] ?? 1 : 1;
      dv.setUint32(off + 20, packSnorm4x8(tx, ty, tz, tw), true);
      dv.setUint32(off + 24, 0xffffffff, true);
      dv.setUint32(off + 28, materialId >>> 0, true);
    }
    return out;
  }

  function packGPUMeshletDescs(meshlets: GPUSceneMeshletInput[]): Uint8Array {
    const out = new Uint8Array(meshlets.length * GPU_MESHLET_STRIDE_BYTES);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < meshlets.length; i++) {
      const m = meshlets[i]!;
      const off = i * GPU_MESHLET_STRIDE_BYTES;
      dv.setFloat32(off + 0, m.boundsCenter[0], true);
      dv.setFloat32(off + 4, m.boundsCenter[1], true);
      dv.setFloat32(off + 8, m.boundsCenter[2], true);
      dv.setFloat32(off + 12, m.boundsRadius, true);
      const c0 = (m.coneAxisI8[0] & 0xff) >>> 0;
      const c1 = (m.coneAxisI8[1] & 0xff) >>> 0;
      const c2 = (m.coneAxisI8[2] & 0xff) >>> 0;
      const c3 = (m.coneAxisI8[3] & 0xff) >>> 0;
      dv.setUint32(off + 16, (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0, true);
      dv.setUint32(off + 20, m.vertexOffset >>> 0, true);
      dv.setUint32(off + 24, m.indexOffset >>> 0, true);
      dv.setUint32(off + 28, (((m.vertexCount & 0xffff) << 16) | (m.triangleCount & 0xffff)) >>> 0, true);
      dv.setFloat32(off + 32, m.lodError, true);
      dv.setFloat32(off + 36, m.parentError, true);
      dv.setUint32(off + 40, m.materialId >>> 0, true);
      dv.setUint32(off + 44, m.level >>> 0, true);
    }
    return out;
  }

  function validateGPUInstanceCounts(instances: GPUSceneInstanceInput[]): string | null {
    if (!Array.isArray(instances)) return "instances must be an array";
    if (instances.length > GPU_MAX_INSTANCES) {
      return "instance count " + instances.length + " exceeds GPU_MAX_INSTANCES (0x3ffff)";
    }
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      if (!inst) return "instance " + i + " is missing";
      const meshletCount = (inst.meshletCount | 0);
      if (meshletCount < 0 || meshletCount > GPU_MAX_MESHLETS_PER_INSTANCE) {
        return "instance " + i + " meshletCount " + meshletCount + " exceeds GPU_MAX_MESHLETS_PER_INSTANCE (0x3fff)";
      }
    }
    return null;
  }

  function packInstancesMaterialsBuffer(
    instances: GPUSceneInstanceInput[],
    materials: GPUSceneMaterialInput[]
  ): { data: Uint8Array; instanceVec4Offset: number; materialVec4Offset: number; dispatchVec4Offset: number; totalClusterDraws: number } {
    // S3D-44: reject oversized counts before allocating or packing anything.
    const invalidReason = validateGPUInstanceCounts(instances);
    if (invalidReason) throw new Error(invalidReason);
    const safeMats = materials.length > 0 ? materials : [{}];
    const instanceVec4Offset = INST_MAT_HEADER_VEC4S;
    const materialVec4Offset = instanceVec4Offset + instances.length * GPU_INSTANCE_VEC4_STRIDE;
    let totalClusterDraws = 0;
    for (let i = 0; i < instances.length; i++) {
      totalClusterDraws += Math.max(0, instances[i]!.meshletCount | 0);
    }
    const dispatchVec4Offset = materialVec4Offset + safeMats.length * GPU_MATERIAL_VEC4_STRIDE;
    const totalVec4s = dispatchVec4Offset + Math.ceil(totalClusterDraws / 4);
    const out = new Uint8Array(Math.max(64, totalVec4s * 16));
    const dv = new DataView(out.buffer);

    // Header vec4[0]: instanceCount, materialCount, instanceVec4Offset, materialVec4Offset
    dv.setUint32(0, instances.length >>> 0, true);
    dv.setUint32(4, safeMats.length >>> 0, true);
    dv.setUint32(8, instanceVec4Offset >>> 0, true);
    dv.setUint32(12, materialVec4Offset >>> 0, true);
    // Header vec4[1] (S3D-44 O(1) dispatch): dispatchVec4Offset, totalClusterDraws, 0, 0
    dv.setUint32(16, dispatchVec4Offset >>> 0, true);
    dv.setUint32(20, totalClusterDraws >>> 0, true);
    dv.setUint32(24, 0, true);
    dv.setUint32(28, 0, true);

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i]!;
      const base = (instanceVec4Offset + i * GPU_INSTANCE_VEC4_STRIDE) * 16;
      for (let k = 0; k < 16; k++) {
        dv.setFloat32(base + k * 4, inst.model[k] ?? (k % 5 === 0 ? 1 : 0), true);
      }
      dv.setFloat32(base + 64, inst.boundsCenter[0], true);
      dv.setFloat32(base + 68, inst.boundsCenter[1], true);
      dv.setFloat32(base + 72, inst.boundsCenter[2], true);
      dv.setFloat32(base + 76, inst.boundsRadius, true);
      dv.setUint32(base + 80, inst.firstMeshlet >>> 0, true);
      dv.setUint32(base + 84, inst.meshletCount >>> 0, true);
      dv.setUint32(base + 88, inst.materialId >>> 0, true);
      dv.setUint32(base + 92, (inst.flags || 0) >>> 0, true);
      dv.setUint32(base + 96, (inst.rootNode || 0) >>> 0, true);
    }

    for (let m = 0; m < safeMats.length; m++) {
      const mat = safeMats[m]!;
      const base = (materialVec4Offset + m * GPU_MATERIAL_VEC4_STRIDE) * 16;
      const bc = mat.baseColor || [1, 1, 1, 1];
      const em = mat.emissive || [0, 0, 0];
      dv.setFloat32(base + 0, bc[0], true);
      dv.setFloat32(base + 4, bc[1], true);
      dv.setFloat32(base + 8, bc[2], true);
      dv.setFloat32(base + 12, bc[3], true);
      dv.setFloat32(base + 16, em[0], true);
      dv.setFloat32(base + 20, em[1], true);
      dv.setFloat32(base + 24, em[2], true);
      dv.setFloat32(base + 28, mat.roughness !== undefined ? mat.roughness : 0.5, true);
      dv.setFloat32(base + 32, mat.metallic !== undefined ? mat.metallic : 0.0, true);
      dv.setFloat32(base + 36, mat.ior !== undefined ? mat.ior : 1.5, true);
      dv.setFloat32(base + 40, mat.clearcoat !== undefined ? mat.clearcoat : 0.0, true);
      dv.setFloat32(base + 44, mat.clearcoatRoughness !== undefined ? mat.clearcoatRoughness : 0.1, true);
      dv.setUint32(base + 48, (mat.albedoTex || 0) >>> 0, true);
      dv.setUint32(base + 52, (mat.normalTex || 0) >>> 0, true);
      dv.setUint32(base + 56, (mat.mrTex || 0) >>> 0, true);
      dv.setUint32(base + 60, (mat.flags || 0) >>> 0, true);
    }

    // S3D-44 compact O(1) dispatch table: 4 slots per vec4u, instance-major slot order.
    let clusterSlot = 0;
    for (let i = 0; i < instances.length; i++) {
      const meshletCount = Math.max(0, instances[i]!.meshletCount | 0);
      for (let localMeshlet = 0; localMeshlet < meshletCount; localMeshlet++) {
        const word = ((i << 14) | (localMeshlet & GPU_MAX_MESHLETS_PER_INSTANCE)) >>> 0;
        dv.setUint32((dispatchVec4Offset + (clusterSlot >> 2)) * 16 + (clusterSlot & 3) * 4, word, true);
        clusterSlot++;
      }
    }

    return { data: out, instanceVec4Offset, materialVec4Offset, dispatchVec4Offset, totalClusterDraws };
  }

  function extractFrustumPlanes(m: ArrayLike<number>, planes = new Float32Array(24)): Float32Array {
    // Column-major 4x4 projection * view -> 6 normalized planes (Gribb/Hartmann, WebGPU z in [0,1]).
    const row = (r: number): [number, number, number, number] => [
      m[0 + r] || 0,
      m[4 + r] || 0,
      m[8 + r] || 0,
      m[12 + r] || 0,
    ];
    const r0 = row(0);
    const r1 = row(1);
    const r2 = row(2);
    const r3 = row(3);
    const raw: Array<[number, number, number, number]> = [
      [r3[0] + r0[0], r3[1] + r0[1], r3[2] + r0[2], r3[3] + r0[3]], // left
      [r3[0] - r0[0], r3[1] - r0[1], r3[2] - r0[2], r3[3] - r0[3]], // right
      [r3[0] + r1[0], r3[1] + r1[1], r3[2] + r1[2], r3[3] + r1[3]], // bottom
      [r3[0] - r1[0], r3[1] - r1[1], r3[2] - r1[2], r3[3] - r1[3]], // top
      [r2[0], r2[1], r2[2], r2[3]],                                   // near (z >= 0)
      [r3[0] - r2[0], r3[1] - r2[1], r3[2] - r2[2], r3[3] - r2[3]], // far (z <= w)
    ];
    for (let i = 0; i < 6; i++) {
      const p = raw[i]!;
      const len = Math.hypot(p[0], p[1], p[2]) || 1;
      planes[i * 4 + 0] = p[0] / len;
      planes[i * 4 + 1] = p[1] / len;
      planes[i * 4 + 2] = p[2] / len;
      planes[i * 4 + 3] = p[3] / len;
    }
    return planes;
  }

  function negotiateGPUSceneSupport(deviceOrAdapter: any): GPUSceneNegotiation {
    if (!deviceOrAdapter) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "no-webgpu-device",
        maxStorageBuffersPerShaderStage: 0,
        maxStorageBuffersInVertexStage: 0,
        indirectFirstInstance: false,
      };
    }
    const limits = deviceOrAdapter.limits || {};
    const features = deviceOrAdapter.features;
    const hasFeature = (name: string): boolean =>
      Boolean(features && typeof features.has === "function" && features.has(name));
    const maxStage = typeof limits.maxStorageBuffersPerShaderStage === "number" ? limits.maxStorageBuffersPerShaderStage : 8;
    const maxVertex = typeof limits.maxStorageBuffersInVertexStage === "number" ? limits.maxStorageBuffersInVertexStage : 4;
    const indirectFirstInstance = hasFeature("indirect-first-instance");

    if (typeof deviceOrAdapter.createComputePipeline !== "function" || typeof deviceOrAdapter.createRenderPipeline !== "function") {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "missing-pipeline-api",
        maxStorageBuffersPerShaderStage: maxStage,
        maxStorageBuffersInVertexStage: maxVertex,
        indirectFirstInstance,
      };
    }
    if (maxStage < 4) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "maxStorageBuffersPerShaderStage<4",
        maxStorageBuffersPerShaderStage: maxStage,
        maxStorageBuffersInVertexStage: maxVertex,
        indirectFirstInstance,
      };
    }
    if (maxVertex < 3) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "maxStorageBuffersInVertexStage<3",
        maxStorageBuffersPerShaderStage: maxStage,
        maxStorageBuffersInVertexStage: maxVertex,
        indirectFirstInstance,
      };
    }
    return {
      supported: true,
      mode: "gpu-scene",
      reason: "ok",
      maxStorageBuffersPerShaderStage: maxStage,
      maxStorageBuffersInVertexStage: maxVertex,
      indirectFirstInstance,
    };
  }

  // WGSL shared structs for GPUScene + VisBuffer (<= 4 storage buffers per stage).
  const WGSL_GPU_SCENE_STRUCTS = [
    "struct GPUSceneViewUniforms {",
    "    viewProj: mat4x4f,",
    "    invViewProj: mat4x4f,",
    "    planes: array<vec4f, 6>,",
    "    eyeAndMaxDist: vec4f,",
    "    viewportAndLod: vec4f,",
    "    control: vec4u,",
    "    offsets: vec4u,",
    "    sunDir: vec4f,",
    "    sunColor: vec4f,",
    "    ambientColor: vec4f,",
    "    hzbSizes: array<vec4u, 12>,",
    "    skyColor: vec4f,",
    "    groundColor: vec4f,",
    "    shadowParams: vec4f,",
    "    shadowMatrix: mat4x4f,",
    "};",
    "struct GPUVertex {",
    "    posX: f32,",
    "    posY: f32,",
    "    posZ: f32,",
    "    octNormal: u32,",
    "    uvHalf: u32,",
    "    tangentSnorm: u32,",
    "    colorRGBA: u32,",
    "    materialId: u32,",
    "};",
    "struct GPUMeshletDesc {",
    "    boundSphere: vec4f,",
    "    conePacked: u32,",
    "    vertexOffset: u32,",
    "    indexOffset: u32,",
    "    counts: u32,",
    "    lodError: f32,",
    "    parentError: f32,",
    "    materialId: u32,",
    "    level: u32,",
    "};",
    "struct GPUDAGNode {",
    "    boundSphere: vec4f,",
    "    parentBoundSphere: vec4f,",
    "    lodError: f32,",
    "    parentError: f32,",
    "    firstChild: u32,",
    "    childCount: u32,",
    "    pageIndex: u32,",
    "    fallbackNode: u32,",
    "    meshletIndex: u32,",
    "    levelAndFlags: u32,",
    "};",
    "fn decodeSnorm8(b: u32) -> f32 {",
    "    let s = i32(b << 24u) >> 24u;",
    "    return clamp(f32(s) / 127.0, -1.0, 1.0);",
    "}",
    "fn decodeCone(packed: u32) -> vec4f {",
    "    return vec4f(",
    "        decodeSnorm8(packed & 0xffu),",
    "        decodeSnorm8((packed >> 8u) & 0xffu),",
    "        decodeSnorm8((packed >> 16u) & 0xffu),",
    "        decodeSnorm8((packed >> 24u) & 0xffu)",
    "    );",
    "}",
  ].join("\n");

  // 2-Pass Hi-Z Cluster Cull Compute (uses ONLY 3 storage buffers: meshlets, instancesMaterials, drawArgsAndVis).
  const WGSL_GPU_SCENE_CULL_CS = [
    WGSL_GPU_SCENE_STRUCTS,
    "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
    "@group(0) @binding(1) var<storage, read> meshlets: array<GPUMeshletDesc>;",
    "@group(0) @binding(2) var<storage, read> instancesMaterials: array<vec4u>;",
    "@group(0) @binding(3) var<storage, read_write> drawArgsAndVis: array<atomic<u32>>;",
    "@group(0) @binding(4) var hizTex: texture_2d<f32>;",
    "",
    "fn hizTestSphere(center: vec3f, radius: f32) -> bool {",
    "    let vp = view.viewProj;",
    "    var minX = 1e30;",
    "    var maxX = -1e30;",
    "    var minY = 1e30;",
    "    var maxY = -1e30;",
    "    var minZ = 1e30;",
    "    var maxZ = -1e30;",
    "    var behindPlane = 0u;",
    "    var nearClip = 0u;",
    "    for (var c = 0u; c < 8u; c = c + 1u) {",
    "        let sx = select(-1.0, 1.0, (c & 1u) != 0u);",
    "        let sy = select(-1.0, 1.0, (c & 2u) != 0u);",
    "        let sz = select(-1.0, 1.0, (c & 4u) != 0u);",
    "        let clip = vp * vec4f(center + vec3f(sx, sy, sz) * radius, 1.0);",
    "        if (clip.w <= 0.0) { behindPlane = behindPlane + 1u; continue; }",
    "        if (clip.w <= 0.0001) { nearClip = nearClip + 1u; continue; }",
    "        let invW = 1.0 / clip.w;",
    "        let nx = clip.x * invW;",
    "        let ny = clip.y * invW;",
    "        let nz = clip.z * invW;",
    "        minX = min(minX, nx);",
    "        maxX = max(maxX, nx);",
    "        minY = min(minY, ny);",
    "        maxY = max(maxY, ny);",
    "        minZ = min(minZ, nz);",
    "        maxZ = max(maxZ, nz);",
    "    }",
    "    if (behindPlane == 8u) { return false; }",
    "    if (behindPlane > 0u || nearClip > 0u) { return true; }",
    "    if (maxX < -1.0 || minX > 1.0 || maxY < -1.0 || minY > 1.0 || minZ > 1.0 || maxZ < 0.0) { return false; }",
    "    let w = view.viewportAndLod.x;",
    "    let h = view.viewportAndLod.y;",
    "    let x0 = clamp((clamp(minX, -1.0, 1.0) * 0.5 + 0.5) * w, 0.0, w);",
    "    let x1 = clamp((clamp(maxX, -1.0, 1.0) * 0.5 + 0.5) * w, 0.0, w);",
    "    let y0 = clamp((0.5 - clamp(maxY, -1.0, 1.0) * 0.5) * h, 0.0, h);",
    "    let y1 = clamp((0.5 - clamp(minY, -1.0, 1.0) * 0.5) * h, 0.0, h);",
    "    let extent = max(x1 - x0, y1 - y0);",
    "    if (view.viewportAndLod.w > 0.0 && extent < view.viewportAndLod.w) {",
    "        return false;",
    "    }",
    "    let mipCount = view.control.z;",
    "    if (mipCount == 0u) { return true; }",
    "    let mip = min(u32(max(ceil(log2(max(extent, 1.0))) - 1.0, 0.0)), mipCount - 1u);",
    "    let lv = view.hzbSizes[min(mip, 11u)];",
    // Each level folds any odd edge into the last texel. Normalized
    // coordinates select the wrong cell for non-power-of-two dimensions.
    "    let shift = mip + 1u;",
    "    let tx0 = min(u32(x0) >> shift, max(lv.x, 1u) - 1u);",
    "    let tx1 = min(u32(max(x1 - 0.001, x0)) >> shift, max(lv.x, 1u) - 1u);",
    "    let ty0 = min(u32(y0) >> shift, max(lv.y, 1u) - 1u);",
    "    let ty1 = min(u32(max(y1 - 0.001, y0)) >> shift, max(lv.y, 1u) - 1u);",
    "    if (tx1 - tx0 > 1u || ty1 - ty0 > 1u) { return true; }",
    "    let z00 = textureLoad(hizTex, vec2i(i32(tx0), i32(ty0)), i32(mip)).r;",
    "    let z10 = textureLoad(hizTex, vec2i(i32(tx1), i32(ty0)), i32(mip)).r;",
    "    let z01 = textureLoad(hizTex, vec2i(i32(tx0), i32(ty1)), i32(mip)).r;",
    "    let z11 = textureLoad(hizTex, vec2i(i32(tx1), i32(ty1)), i32(mip)).r;",
    "    let farthest = max(max(z00, z10), max(z01, z11));",
    "    return max(minZ, 0.0) <= farthest;",
    "}",
    "",
    gpuSceneEmitWGSL(),
    "",
    "fn dagLoadNode(dagVec4Off: u32, nodeIdx: u32) -> GPUDAGNode {",
    "    let b = dagVec4Off + nodeIdx * 4u;",
    "    let v0 = instancesMaterials[b + 0u];",
    "    let v1 = instancesMaterials[b + 1u];",
    "    let v2 = instancesMaterials[b + 2u];",
    "    let v3 = instancesMaterials[b + 3u];",
    "    return GPUDAGNode(bitcast<vec4f>(v0), bitcast<vec4f>(v1), bitcast<f32>(v2.x), bitcast<f32>(v2.y), v2.z, v2.w, v3.x, v3.y, v3.z, v3.w);",
    "}",
    "",
    "fn dagHasMissingDirectChild(node: GPUDAGNode, dagVec4Off: u32, dagNodeCount: u32, dagChildVec4Off: u32) -> bool {",
    "    if (node.childCount == 0u) { return false; }",
    "    for (var i = 0u; i < node.childCount; i = i + 1u) {",
    "        let ci = node.firstChild + i;",
    "        let cid = instancesMaterials[dagChildVec4Off + (ci >> 2u)][ci & 3u];",
    "        if (cid >= dagNodeCount) { return true; }",
    "        let child = dagLoadNode(dagVec4Off, cid);",
    "        if (((child.levelAndFlags >> 16u) & 1u) == 0u) { return true; }",
    "    }",
    "    return false;",
    "}",
    "",
    "fn dagIsCutSelected(nodeIdx: u32, errThresh: f32, dagVec4Off: u32, dagNodeCount: u32) -> bool {",
    "    if (nodeIdx >= dagNodeCount) { return false; }",
    "    let node = dagLoadNode(dagVec4Off, nodeIdx);",
    "    if (((node.levelAndFlags >> 16u) & 1u) == 0u) { return false; }",
    "    let dagChildVec4Off = dagVec4Off + dagNodeCount * 4u;",
    "    let inCut = node.lodError <= errThresh && errThresh < node.parentError;",
    "    let needsFallback = errThresh < node.lodError && dagHasMissingDirectChild(node, dagVec4Off, dagNodeCount, dagChildVec4Off);",
    "    if (!inCut && !needsFallback) { return false; }",
    "    var ancId = node.fallbackNode;",
    "    for (var step = 0u; step < 16u; step = step + 1u) {",
    "        if (ancId == 0xffffffffu || ancId >= dagNodeCount) { break; }",
    "        let anc = dagLoadNode(dagVec4Off, ancId);",
    "        if (((anc.levelAndFlags >> 16u) & 1u) != 0u && errThresh < anc.lodError && dagHasMissingDirectChild(anc, dagVec4Off, dagNodeCount, dagChildVec4Off)) {",
    "            return false;",
    "        }",
    "        ancId = anc.fallbackNode;",
    "    }",
    "    return true;",
    "}",
    "",
    "@compute @workgroup_size(64, 1, 1)",
    "fn cullClusters(@builtin(global_invocation_id) gid: vec3u) {",
    "    let clusterSlot = gid.x;",
    "    if (clusterSlot >= view.control.x) { return; }",
    "    let hdr1 = instancesMaterials[1];",
    "    let dispatchVec4Off = hdr1.x;",
    "    let dispatchCount = hdr1.y;",
    "    if (clusterSlot >= dispatchCount) { return; }",
    "    let dispatchWord = instancesMaterials[dispatchVec4Off + (clusterSlot >> 2u)][clusterSlot & 3u];",
    "    let instId = dispatchWord >> 14u;",
    "    let localMeshlet = dispatchWord & 0x3fffu;",
    "    let instStride = 8u;",
    "    let instBase = view.offsets.x + instId * instStride;",
    "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase + 0u]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
    "    let instMeta = instancesMaterials[instBase + 5u];",
    "    let m = meshlets[instMeta.x + localMeshlet];",
    "    let wordIdx = clusterSlot >> 5u;",
    "    let bitMask = 1u << (clusterSlot & 31u);",
    "    let prevBitWordOff = 16u + wordIdx;",
    "    let wasVisible = (atomicLoad(&drawArgsAndVis[prevBitWordOff]) & bitMask) != 0u;",
    "    let phase = view.control.y;",
    "    if (phase == 0u && !wasVisible) { return; }",
    "    if (phase == 1u && wasVisible) { return; }",
    "",
    "    // LOD DAG cut test: keep cluster if lodError <= threshold < parentError.",
    // In pixel mode every child and replacement cluster uses the same
    // instance sphere. Testing independent cluster depths would create gaps.
    "    var errThresh = view.viewportAndLod.z;",
    "    if (errThresh < 0.0) {",
    "        let sphere = bitcast<vec4f>(instancesMaterials[instBase + 4u]);",
    "        let s = max(length(model[0].xyz), max(length(model[1].xyz), length(model[2].xyz)));",
    "        let centerClip = view.viewProj * (model * vec4f(sphere.xyz, 1.0));",
    "        let wSlope = length(vec3f(view.viewProj[0].w, view.viewProj[1].w, view.viewProj[2].w));",
    "        let front = max(0.0, centerClip.w - wSlope * sphere.w * s);",
    "        errThresh = -errThresh * front / max(1e-8, s);",
    "    }",
    "    let dagVec4Off = hdr1.z;",
    "    let dagNodeCount = hdr1.w;",
    "    var keepCluster = false;",
    "    if (dagVec4Off > 0u && dagNodeCount > 0u) {",
    "        keepCluster = dagIsCutSelected(instMeta.x + localMeshlet, errThresh, dagVec4Off, dagNodeCount);",
    "    } else {",
    "        keepCluster = m.lodError <= errThresh && errThresh < m.parentError;",
    "    }",
    "    if (!keepCluster) { if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); } return; }",
    "",
    "    let worldCenter = (model * vec4f(m.boundSphere.xyz, 1.0)).xyz;",
    "    let sx = length(model[0].xyz);",
    "    let sy = length(model[1].xyz);",
    "    let sz = length(model[2].xyz);",
    "    let worldRadius = m.boundSphere.w * max(sx, max(sy, sz));",
    "",
    "    // Frustum cull",
    "    for (var p = 0u; p < 6u; p = p + 1u) {",
    "        let pl = view.planes[p];",
    "        if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) { if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); } return; }",
    "    }",
    "    // Cone backface cull",
    "    let cone = decodeCone(m.conePacked);",
    "    if (cone.w < 0.99) {",
    "        let worldAxis = normalize((model * vec4f(cone.xyz, 0.0)).xyz);",
    "        let toC = worldCenter - view.eyeAndMaxDist.xyz;",
    "        if (dot(toC, worldAxis) >= cone.w * length(toC) + worldRadius) { if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); } return; }",
    "    }",
    "    // Hi-Z occlusion & subpixel cull in Late pass (or Early pass against previous Hi-Z)",
    "    if (!hizTestSphere(worldCenter, worldRadius)) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); return; }",
    "    if (phase == 1u) {",
    "        atomicOr(&drawArgsAndVis[prevBitWordOff], bitMask);",
    "    }",
    "    emitCluster((instId << 14u) | localMeshlet, m, worldCenter, worldRadius, phase);",
    "}",
  ].join("\n");

  const WGSL_GPU_SCENE_HIZ_SEED_CS = [
    "@group(0) @binding(0) var depthTex: texture_depth_2d;",
    "@group(0) @binding(1) var dstMip: texture_storage_2d<r32float, write>;",
    "@compute @workgroup_size(8, 8, 1)",
    "fn seedHiZ(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dstDim = textureDimensions(dstMip);",
    "    if (gid.x >= dstDim.x || gid.y >= dstDim.y) { return; }",
    "    let srcDim = textureDimensions(depthTex);",
    "    let base = vec2u(gid.x * 2u, gid.y * 2u);",
    "    var maxZ = 0.0;",
    "    for (var dy = 0u; dy < 2u; dy = dy + 1u) {",
    "        for (var dx = 0u; dx < 2u; dx = dx + 1u) {",
    "            let p = vec2i(i32(min(base.x + dx, srcDim.x - 1u)), i32(min(base.y + dy, srcDim.y - 1u)));",
    "            maxZ = max(maxZ, textureLoad(depthTex, p, 0));",
    "        }",
    "    }",
    "    if ((srcDim.x & 1u) != 0u && gid.x == dstDim.x - 1u) {",
    "        maxZ = max(maxZ, textureLoad(depthTex, vec2i(i32(srcDim.x - 1u), i32(base.y)), 0));",
    "        maxZ = max(maxZ, textureLoad(depthTex, vec2i(i32(srcDim.x - 1u), i32(min(base.y + 1u, srcDim.y - 1u))), 0));",
    "    }",
    "    if ((srcDim.y & 1u) != 0u && gid.y == dstDim.y - 1u) {",
    "        maxZ = max(maxZ, textureLoad(depthTex, vec2i(i32(base.x), i32(srcDim.y - 1u)), 0));",
    "        maxZ = max(maxZ, textureLoad(depthTex, vec2i(i32(min(base.x + 1u, srcDim.x - 1u)), i32(srcDim.y - 1u)), 0));",
    "    }",
    "    if ((srcDim.x & 1u) != 0u && (srcDim.y & 1u) != 0u && gid.x == dstDim.x - 1u && gid.y == dstDim.y - 1u) {",
    "        maxZ = max(maxZ, textureLoad(depthTex, vec2i(i32(srcDim.x - 1u), i32(srcDim.y - 1u)), 0));",
    "    }",
    "    textureStore(dstMip, vec2i(gid.xy), vec4f(maxZ, 0.0, 0.0, 1.0));",
    "}",
  ].join("\n");

  const WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS = [
    "@group(0) @binding(0) var srcMip: texture_2d<f32>;",
    "@group(0) @binding(1) var dstMip: texture_storage_2d<r32float, write>;",
    "@compute @workgroup_size(8, 8, 1)",
    "fn downsampleHiZ(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dstDim = textureDimensions(dstMip);",
    "    if (gid.x >= dstDim.x || gid.y >= dstDim.y) { return; }",
    "    let srcDim = textureDimensions(srcMip, 0);",
    "    let base = vec2u(gid.x * 2u, gid.y * 2u);",
    "    var maxZ = 0.0;",
    "    for (var dy = 0u; dy < 2u; dy = dy + 1u) {",
    "        for (var dx = 0u; dx < 2u; dx = dx + 1u) {",
    "            let p = vec2i(i32(min(base.x + dx, srcDim.x - 1u)), i32(min(base.y + dy, srcDim.y - 1u)));",
    "            maxZ = max(maxZ, textureLoad(srcMip, p, 0).r);",
    "        }",
    "    }",
    "    if ((srcDim.x & 1u) != 0u && gid.x == dstDim.x - 1u) {",
    "        maxZ = max(maxZ, textureLoad(srcMip, vec2i(i32(srcDim.x - 1u), i32(base.y)), 0).r);",
    "        maxZ = max(maxZ, textureLoad(srcMip, vec2i(i32(srcDim.x - 1u), i32(min(base.y + 1u, srcDim.y - 1u))), 0).r);",
    "    }",
    "    if ((srcDim.y & 1u) != 0u && gid.y == dstDim.y - 1u) {",
    "        maxZ = max(maxZ, textureLoad(srcMip, vec2i(i32(base.x), i32(srcDim.y - 1u)), 0).r);",
    "        maxZ = max(maxZ, textureLoad(srcMip, vec2i(i32(min(base.x + 1u, srcDim.x - 1u)), i32(srcDim.y - 1u)), 0).r);",
    "    }",
    "    if ((srcDim.x & 1u) != 0u && (srcDim.y & 1u) != 0u && gid.x == dstDim.x - 1u && gid.y == dstDim.y - 1u) {",
    "        maxZ = max(maxZ, textureLoad(srcMip, vec2i(i32(srcDim.x - 1u), i32(srcDim.y - 1u)), 0).r);",
    "    }",
    "    textureStore(dstMip, vec2i(gid.xy), vec4f(maxZ, 0.0, 0.0, 1.0));",
    "}",
  ].join("\n");

  function computeHiZLevels(width: number, height: number): Array<{ x: number; y: number; w: number; h: number }> {
    const levels: Array<{ x: number; y: number; w: number; h: number }> = [];
    let w = Math.max(1, Math.floor(width / 2));
    let h = Math.max(1, Math.floor(height / 2));
    while (levels.length < 12) {
      levels.push({ x: w, y: h, w, h });
      if (w === 1 && h === 1) break;
      w = Math.max(1, Math.floor(w / 2));
      h = Math.max(1, Math.floor(h / 2));
    }
    return levels;
  }

  // Stateful GPUScene host closure anchored cleanly at line 625.
  // Heavy helpers live below the closure within default function budgets.
  type GPUSceneSurvivorCandidate = { screenExtentPx: number; triangleCount?: number };
  type GPUSceneSurvivorPartition<T extends GPUSceneSurvivorCandidate = GPUSceneSurvivorCandidate> = {
    hwClusters: T[];
    swClusters: T[];
    thresholdPx: number;
    swTriangleCount: number;
    indirectArgs: Uint32Array;
  };

  function partitionGPUSceneSurvivors<T extends GPUSceneSurvivorCandidate>(
    clusters: T[],
    thresholdPx = 4,
  ): GPUSceneSurvivorPartition<T> {
    const limit = Number.isFinite(thresholdPx) ? Math.max(0, thresholdPx) : 4;
    const hwClusters: T[] = [];
    const swClusters: T[] = [];
    let swTriangleCount = 0;
    for (const cluster of clusters) {
      if (Number.isFinite(cluster.screenExtentPx) && cluster.screenExtentPx > limit) hwClusters.push(cluster);
      else {
        swClusters.push(cluster);
        swTriangleCount += Math.max(0, Math.floor(cluster.triangleCount ?? 1));
      }
    }
    return {
      hwClusters,
      swClusters,
      thresholdPx: limit,
      swTriangleCount,
      indirectArgs: new Uint32Array([Math.ceil(swTriangleCount / 64), 1, 1]),
    };
  }

  function createGPUSceneHost(resources: any): GPUSceneHostController {
    const st: any = {
      resources,
      disposed: false,
      vertexPoolBuf: null,
      indexPoolBuf: null,
      meshletsBuf: null,
      instancesMaterialsBuf: null,
      drawArgsAndVisBuf: null,
      viewUniformBuf: null,
      viewUniformBufLate: null,
      hizTexture: null,
      hizFullView: null,
      hizMipViews: [] as any[],
      hizW: 0,
      hizH: 0,
      hizLevelList: [] as Array<{ x: number; y: number; w: number; h: number }>,
      cullLayout: null,
      cullPipeline: null,
      hizSeedLayout: null,
      hizSeedPipeline: null,
      hizDownLayout: null,
      hizDownPipeline: null,
      instanceCount: 0,
      meshletCount: 0,
      materialCount: 0,
      totalClusterDraws: 0,
      swIndirectArgsBuf: null,
      swClusterDraws: 0,
      hwClusterDraws: 0,
      swTriangleCount: 0,
      microThresholdPx: 4,
      partition: null as GPUSceneSurvivorPartition | null,
      instVec4Offset: INST_MAT_HEADER_VEC4S,
      matVec4Offset: INST_MAT_HEADER_VEC4S,
      dispatchVec4Offset: 0,
      drawArgsU32Offset: DRAW_ARGS_HEADER_U32S,
      maxDrawArgs: 1024,
      cullDispatches: 0,
      hizBuilds: 0,
      lastGeomHash: null as string | null,
      lastInstHash: null as string | null,
      lastMatHash: null as string | null,
      lastInstCount: -1,
      lastMatCount: -1,
      lastTotalClusterDraws: -1,
      lastDispatchLayoutHash: null as string | null,
      dagInput: null as GPUSceneUploadInput | null,
      dagRevision: null as string | null,
      dagCutCacheKey: null as string | null,
      dagCutCache: null as GPUSceneDAGCutResult | null,
      activeDAGThreshold: null as number | null,
      activeDAGDispatchKey: null as string | null,
      dagCutCacheHits: 0,
      activeDAGClusterCount: 0,
      geometryUploads: 0,
      geometryCacheHits: 0,
      instanceUploads: 0,
      instanceCacheHits: 0,
      materialUploads: 0,
      materialCacheHits: 0,
      ssboBytesUploaded: 0,
      lastFrameUploadSkipped: false,
      WGSL_GPU_SCENE_CULL_CS,
      WGSL_GPU_SCENE_HIZ_SEED_CS,
      WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS,
      VIEW_UNIFORM_BYTES,
      INST_MAT_HEADER_VEC4S,
      GPU_MAX_INSTANCES,
      GPU_MAX_MESHLETS_PER_INSTANCE,
      validateGPUInstanceCounts,
      GPU_MESHLET_STRIDE_BYTES,
      DRAW_ARGS_HEADER_U32S,
      packGPUMeshletDescs,
      packInstancesMaterialsBuffer,
      extractFrustumPlanes,
      computeHiZLevels,
      negotiateGPUSceneSupport,
    };

    const preparePipelines = (): void => gpuScenePrepareHostPipelines(st);
    const ensureHiZ = (width: number, height: number): void => gpuSceneEnsureHostHiZ(st, width, height);
    const syncScene = (input: GPUSceneUploadInput): GPUSceneSyncResult => {
      const result = gpuSceneSyncBuffers(st, input);
      if (result.ok) {
        st.dagInput = input;
        const dagHash = input.dagNodes ? (input.dagHash !== undefined ? String(input.dagHash) : gpuSceneHashDAGInput(input.dagNodes, input.dagChildIDs)) : "none";
        if (dagHash !== st.dagRevision) { st.dagRevision = dagHash; st.dagCutCacheKey = null; st.activeDAGDispatchKey = null; }
        else if (result.materialsUploaded) st.activeDAGDispatchKey = null;
        if (!input.dagNodes) { st.activeDAGThreshold = null; st.activeDAGClusterCount = st.totalClusterDraws; }
        else if (st.activeDAGThreshold !== null) gpuSceneHostSelectDAGCut(st, st.activeDAGThreshold);
      }
      return result;
    };
    const uploadScene = (input: GPUSceneUploadInput): boolean => syncScene(input).ok;
    const selectDAGCut = (errThresh: number | null, revision?: string | number): GPUSceneDAGCutResult | null => gpuSceneHostSelectDAGCut(st, errThresh, revision);
    const partitionSurvivingClusters = <T extends GPUSceneSurvivorCandidate>(clusters: T[], thresholdPx = 4): GPUSceneSurvivorPartition<T> => {
      const split = partitionGPUSceneSurvivors(clusters, thresholdPx);
      st.partition = split;
      st.microThresholdPx = split.thresholdPx;
      st.hwClusterDraws = split.hwClusters.length;
      st.swClusterDraws = split.swClusters.length;
      st.swTriangleCount = split.swTriangleCount;
      const device = gpuSceneResolveDevice(st);
      if (device?.queue?.writeBuffer) {
        st.swIndirectArgsBuf = gpuSceneEnsureStorageBuf(device, st.swIndirectArgsBuf, "gosx-gpusecene-sw-indirect", 12, GPUBufferUsage.INDIRECT);
        device.queue.writeBuffer(st.swIndirectArgsBuf, 0, split.indirectArgs);
      }
      return split;
    };
    const dispatchSWRaster = (pass: any, controller: { dispatch: (pass: any, indirectBuffer?: any) => void; updateTriangleCount?: (count: number) => void }): boolean => {
      if (!st.swIndirectArgsBuf || st.swTriangleCount <= 0 || !controller) return false;
      controller.updateTriangleCount?.(st.swTriangleCount);
      controller.dispatch(pass, st.swIndirectArgsBuf);
      return true;
    };

    const host: GPUSceneHostController = {
      negotiate: () => negotiateGPUSceneSupport(gpuSceneResolveDevice(st)),
      uploadScene,
      syncScene,
      preparePipelines,
      ensureHiZ,
      dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => gpuSceneRunCullPhase(st, encoder, frame, 0),
      buildHiZ: (encoder: any, depthView: any, width: number, height: number, inlineTiming = false) =>
        gpuSceneBuildHostHiZ(st, encoder, depthView, width, height, inlineTiming),
      dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => gpuSceneRunCullPhase(st, encoder, frame, 1),
      selectDAGCut,
      partitionSurvivingClusters,
      swIndirectArgsBuffer: () => st.swIndirectArgsBuf,
      dispatchSWRaster,
      buffers: () => ({
        vertexPool: st.vertexPoolBuf,
        indexPool: st.indexPoolBuf,
        meshlets: st.meshletsBuf,
        instancesMaterials: st.instancesMaterialsBuf,
        drawArgsAndVis: st.drawArgsAndVisBuf,
        viewUniforms: st.viewUniformBuf,
        viewUniformsLate: st.viewUniformBufLate,
      }),
      hizView: () => st.hizFullView,
      hizLevels: () => st.hizLevelList.slice(),
      counts: () => ({
        instanceCount: st.instanceCount,
        meshletCount: st.meshletCount,
        materialCount: st.materialCount,
        totalClusterDraws: st.totalClusterDraws,
        maxDrawArgs: st.maxDrawArgs,
        drawIndirectByteOffset: st.drawArgsU32Offset * 4,
        dispatchVec4Offset: st.dispatchVec4Offset,
        swListByteOffset: (st.drawArgsU32Offset + st.maxDrawArgs * 10) * 4,
      }),
      stats: () => gpuSceneHostStats(st),
      walkCounters: () => st.walk?.counters() ?? [], walkCounts: (words: Uint32Array) => st.walk?.counts(words), pageStats: () => st.pages?.stats() ?? null, shadowVersion: () => st.pages?.shadowVersion() ?? 0,
      castShadows: (encoder: any, maps: any[], rasterWGSL: () => string, lodErrorPixels?: number, newPages?: any) => gpuSceneCastShadows(st, encoder, maps, rasterWGSL, lodErrorPixels, newPages),
      shadowTriangles: () => st.shadows?.triangles() ?? null,
      dispose: () => gpuSceneDisposeHostState(st, host),
      isDisposed: () => st.disposed,
    };

    st.host = host;
    gpuSceneRegisterHost(host, gpuSceneResolveDevice(st));
    return host;
  }

  (window as any).__gosx_scene3d_gpu_scene_wgpu_api = {
    GPU_VERTEX_STRIDE_BYTES,
    GPU_MESHLET_STRIDE_BYTES,
    GPU_INSTANCE_VEC4_STRIDE,
    GPU_MATERIAL_VEC4_STRIDE,
    INST_MAT_HEADER_VEC4S,
    GPU_MAX_INSTANCES,
    GPU_MAX_MESHLETS_PER_INSTANCE,
    validateGPUInstanceCounts,
    WGSL_GPU_SCENE_STRUCTS,
    WGSL_GPU_SCENE_CULL_CS,
    WGSL_GPU_SCENE_HIZ_SEED_CS,
    WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS,
    negotiateGPUSceneSupport,
    packGPUVertexPool,
    packGPUMeshletDescs,
    packInstancesMaterialsBuffer,
    extractFrustumPlanes,
    computeHiZLevels,
    createGPUSceneHost,
    partitionGPUSceneSurvivors,
    extractStats: () => ({ ...gpuSceneExtractCounts }),
  };
})();

interface GPUSceneHierarchyInput { tree: Uint8Array; clusters: number; nodes: number; depth: number; roomVertices: number; roomIndices: number; slots: number }

interface GPUSceneSyncResult {
  ok: boolean;
  reason?: string;
  geometryUploaded: boolean;
  instancesUploaded: boolean;
  materialsUploaded: boolean;
  bytesUploaded: number;
}

interface GPUSceneFallbackDraws {
  alpha: any[];
  additive: any[];
  selena: any[];
  nonIndexed: any[];
  all: any[];
  hasFallback: boolean;
  opaqueVisCount: number;
  coveredDraws?: any[];
}

interface GPUSceneExtractedBundle {
  uploadInput: GPUSceneUploadInput | null;
  fallbackDraws: GPUSceneFallbackDraws;
  geometryHash: string;
}

const gpuSceneActiveHostsByOwner = new WeakMap<object, GPUSceneHostController>();
const gpuSceneAllActiveHosts = new Set<GPUSceneHostController>();
const GPU_SCENE_IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// The part of the cull shader that cluster-hierarchy-wgpu.mts uses too. It
// needs the bindings view and drawArgsAndVis.
function gpuSceneEmitWGSL(): string {
  return [
    // A meshlet goes to the software rasterizer when its triangles are only a
    // few pixels wide (shadowParams.x, 0 off) and it lies wholly in front of
    // the camera. Its diameter then bounds every triangle's screen box.
    "fn swTest(center: vec3f, radius: f32, triCount: u32) -> bool {",
    "    let vp = view.viewProj;",
    "    let clip = vp * vec4f(center, 1.0);",
    "    let wNear = clip.w - radius * length(vec3f(vp[0].w, vp[1].w, vp[2].w));",
    "    if (wNear <= 0.0001 || clip.z - radius * length(vec3f(vp[0].z, vp[1].z, vp[2].z)) <= 0.0) { return false; }",
    "    let diameter = radius * max(length(vec3f(vp[0].x, vp[1].x, vp[2].x)) * view.viewportAndLod.x, length(vec3f(vp[0].y, vp[1].y, vp[2].y)) * view.viewportAndLod.y) / wNear;",
    // The cap keeps the software raster's integer edge tests from overflowing.
    "    return diameter <= min(view.shadowParams.x * sqrt(f32(triCount)), 90.0);",
    "}",
    "",
    // Adds a visible meshlet to the software list or to its phase's draw records.
    // The answer is false when there is no room left.
    "fn emitCluster(id: u32, m: GPUMeshletDesc, center: vec3f, radius: f32, phase: u32) -> bool {",
    "    let triCount = m.counts & 0xffffu;",
    // The software list follows both sets of draw records: three indirect
    // dispatch words, then one word per meshlet. Words 12 and 13 count the
    // triangles sent to hardware and to software.
    "    if (view.shadowParams.x > 0.0 && triCount <= 64u && swTest(center, radius, triCount)) {",
    "        let list = view.offsets.z + view.offsets.w * 10u;",
    "        let slot = atomicAdd(&drawArgsAndVis[list], 1u);",
    "        if (slot < u32(view.shadowParams.z)) {",
    "            atomicStore(&drawArgsAndVis[list + 3u + slot], id);",
    "            atomicAdd(&drawArgsAndVis[13], triCount);",
    "            return true;",
    "        }",
    "        atomicSub(&drawArgsAndVis[list], 1u);",
    "    }",
    // Header words 4..7 and 8..11 hold two drawIndirect records.
    // Their instance counts double as compaction cursors.
    "    let compact = (view.control.w & 0x80000000u) != 0u;",
    "    let header = 4u + phase * 4u;",
    "    let cursor = select(phase, header + 1u, compact);",
    "    let drawIdx = atomicAdd(&drawArgsAndVis[cursor], 1u);",
    "    if (drawIdx >= view.offsets.w) { atomicSub(&drawArgsAndVis[cursor], 1u); return false; }",
    "    let argBase = view.offsets.z + (phase * view.offsets.w + drawIdx) * 5u;",
    "    atomicAdd(&drawArgsAndVis[12], triCount);",
    "    if (compact) { atomicMax(&drawArgsAndVis[header], triCount * 3u); }",
    "    atomicStore(&drawArgsAndVis[argBase + 0u], triCount * 3u);",
    "    atomicStore(&drawArgsAndVis[argBase + 1u], 1u);",
    "    atomicStore(&drawArgsAndVis[argBase + 2u], m.indexOffset);",
    "    atomicStore(&drawArgsAndVis[argBase + 3u], 0u);",
    "    atomicStore(&drawArgsAndVis[argBase + 4u], id);",
    "    return true;",
    "}",
  ].join("\n");
}

function gpuSceneResolveDevice(st: any): any {
  const r = st.resources;
  return typeof r === "function" ? r().device : (r && r.device) || r;
}

function gpuSceneResolveOwner(stOrCtx: any, fallbackDevice?: any): any {
  if (stOrCtx && typeof stOrCtx === "object") {
    if (stOrCtx.owner && typeof stOrCtx.owner === "object") return stOrCtx.owner;
    if (stOrCtx.resources && typeof stOrCtx.resources === "object") {
      return stOrCtx.resources.owner || stOrCtx.resources.device || stOrCtx.resources;
    }
    if (!fallbackDevice) return stOrCtx;
  }
  return fallbackDevice || null;
}

function gpuSceneRegisterHost(host: GPUSceneHostController, ownerOrDev: any): void {
  gpuSceneAllActiveHosts.add(host);
  const key = gpuSceneResolveOwner(ownerOrDev, ownerOrDev);
  if (key && typeof key === "object" && !gpuSceneActiveHostsByOwner.has(key)) {
    gpuSceneActiveHostsByOwner.set(key, host);
  }
}

function gpuSceneDestroyBuf(b: any): void {
  if (b && typeof b.destroy === "function") {
    try {
      b.destroy();
    } catch (_e) {}
  }
}

function gpuSceneEnsureStorageBuf(device: any, existing: any, label: string, byteSize: number, extraUsage = 0): any {
  const aligned = Math.max(64, Math.ceil(byteSize / 16) * 16);
  if (existing && existing.size >= aligned) return existing;
  gpuSceneDestroyBuf(existing);
  return device.createBuffer({ label, size: aligned, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | extraUsage });
}

function gpuScenePrepareHostPipelines(st: any): void {
  if (st.disposed) return;
  const device = gpuSceneResolveDevice(st);
  if (!device || !st.negotiateGPUSceneSupport(device).supported) return;

  if (!st.cullLayout) {
    st.cullLayout = device.createBindGroupLayout({
      label: "gosx-gpusecene-cull",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-gpusecene-cull-wgsl", code: st.WGSL_GPU_SCENE_CULL_CS });
    st.cullPipeline = device.createComputePipeline({
      label: "gosx-gpusecene-cull-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.cullLayout] }),
      compute: { module: mod, entryPoint: "cullClusters" },
    });
  }
  if (!st.hizSeedLayout) {
    st.hizSeedLayout = device.createBindGroupLayout({
      label: "gosx-gpusecene-hiz-seed",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-gpusecene-hiz-seed-wgsl", code: st.WGSL_GPU_SCENE_HIZ_SEED_CS });
    st.hizSeedPipeline = device.createComputePipeline({
      label: "gosx-gpusecene-hiz-seed-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.hizSeedLayout] }),
      compute: { module: mod, entryPoint: "seedHiZ" },
    });
  }
  if (!st.hizDownLayout) {
    st.hizDownLayout = device.createBindGroupLayout({
      label: "gosx-gpusecene-hiz-down",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-gpusecene-hiz-down-wgsl", code: st.WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS });
    st.hizDownPipeline = device.createComputePipeline({
      label: "gosx-gpusecene-hiz-down-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.hizDownLayout] }),
      compute: { module: mod, entryPoint: "downsampleHiZ" },
    });
  }
  if (!st.viewUniformBuf) {
    st.viewUniformBuf = device.createBuffer({ label: "gosx-gpusecene-view", size: st.VIEW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
  if (!st.viewUniformBufLate) {
    st.viewUniformBufLate = device.createBuffer({ label: "gosx-gpusecene-view-late", size: st.VIEW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }
}

function gpuSceneEnsureHostHiZ(st: any, width: number, height: number): void {
  if (st.disposed) return;
  const device = gpuSceneResolveDevice(st);
  if (!device) return;
  const w = Math.max(2, Math.floor(width));
  const h = Math.max(2, Math.floor(height));
  if (st.hizTexture && st.hizW === w && st.hizH === h) return;
  if (st.hizTexture && typeof st.hizTexture.destroy === "function") st.hizTexture.destroy();
  st.hizMipBindGroups = null;
  st.cullBG = null;
  st.hizW = w;
  st.hizH = h;
  st.hizLevelList = st.computeHiZLevels(w, h);
  st.hizTexture = device.createTexture({
    label: "gosx-gpusecene-hiz",
    size: { width: st.hizLevelList[0].w, height: st.hizLevelList[0].h, depthOrArrayLayers: 1 },
    mipLevelCount: st.hizLevelList.length,
    format: "r32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  st.hizFullView = st.hizTexture.createView({ baseMipLevel: 0, mipLevelCount: st.hizLevelList.length });
  st.hizMipViews = st.hizLevelList.map((_lv: any, i: number) => st.hizTexture.createView({ baseMipLevel: i, mipLevelCount: 1 }));
  st.hizMipBindGroups = st.hizLevelList.slice(1).map((_lv: any, i: number) => device.createBindGroup({ layout: st.hizDownLayout, entries: [{ binding: 0, resource: st.hizMipViews[i] }, { binding: 1, resource: st.hizMipViews[i + 1] }] }));
  st.hizSeedBindGroup = null;
}

function gpuSceneFnv1aBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x01000193 >>> 0;
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    h1 ^= bytes[i]!;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[len - 1 - i]!;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return len + ":" + h1.toString(16) + ":" + h2.toString(16);
}

function gpuSceneHashPackedGeometry(vertexPool: Uint8Array, indexPool: Uint8Array, meshletBytes: Uint8Array): string {
  return gpuSceneFnv1aBytes(vertexPool) + "|" + gpuSceneFnv1aBytes(indexPool) + "|" + gpuSceneFnv1aBytes(meshletBytes);
}

function gpuSceneIndexBytes(indexPool: Uint32Array): Uint8Array {
  return new Uint8Array(indexPool.buffer, indexPool.byteOffset, indexPool.byteLength);
}

function gpuSceneExplicitHash(value: unknown): string | null {
  return value !== undefined && value !== null ? String(value) : null;
}

function gpuSceneHashNumberArray(h: number, arr: ArrayLike<number> | undefined, len: number): number {
  if (!arr) return Math.imul(h ^ 0x9e3779b9, 0x01000193) >>> 0;
  for (let i = 0; i < len; i++) {
    h ^= Math.round(((arr[i] as number) || 0) * 10000) | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function gpuSceneHashInstances(instances: GPUSceneInstanceInput[]): string {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i]!;
    h = gpuSceneHashNumberArray(h, inst.model, 16);
    h = gpuSceneHashNumberArray(h, inst.boundsCenter, 3);
    h = gpuSceneHashNumberArray(h, [inst.boundsRadius, inst.firstMeshlet, inst.meshletCount, inst.materialId], 4);
    h = Math.imul(h ^ ((inst.flags || 0) >>> 0), 0x01000193) >>> 0;
  }
  return instances.length + ":" + h.toString(16);
}

function gpuSceneHashMaterials(materials: GPUSceneMaterialInput[]): string {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < materials.length; i++) {
    const m = materials[i]!;
    h = gpuSceneHashNumberArray(h, m.baseColor || [1, 1, 1, 1], 4);
    h = gpuSceneHashNumberArray(h, m.emissive || [0, 0, 0], 3);
    h = gpuSceneHashNumberArray(h, [
      m.roughness ?? 0.5, m.metallic ?? 0, m.ior ?? 1.5, m.clearcoat ?? 0,
      m.clearcoatRoughness ?? 0.1, m.albedoTex || 0, m.normalTex || 0, m.mrTex || 0, m.flags || 0,
    ], 9);
  }
  return materials.length + ":" + h.toString(16);
}

function gpuSceneValidateInstanceCounts(instances: unknown): string | null {
  if (!Array.isArray(instances)) return "instances must be an array";
  if (instances.length > 0x3ffff) {
    return "instance count " + instances.length + " exceeds GPU_MAX_INSTANCES (0x3ffff)";
  }
  for (let i = 0; i < instances.length; i++) {
    const inst: unknown = instances[i];
    if (!inst || typeof inst !== "object") return "instance " + i + " is missing";
    const meshletCount = ((inst as GPUSceneInstanceInput).meshletCount | 0);
    if (meshletCount < 0 || meshletCount > 0x3fff) {
      return "instance " + i + " meshletCount " + meshletCount + " exceeds GPU_MAX_MESHLETS_PER_INSTANCE (0x3fff)";
    }
  }
  return null;
}

function gpuSceneDispatchLayoutHash(instances: GPUSceneInstanceInput[], materialCount: number): string {
  let h = 0x811c9dc5 >>> 0;
  const mix = (value: number): void => {
    h ^= value | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (value >>> 16) | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  mix(instances.length);
  mix(materialCount);
  let totalClusterDraws = 0;
  for (let i = 0; i < instances.length; i++) {
    const meshletCount = (instances[i]!.meshletCount | 0);
    totalClusterDraws += Math.max(0, meshletCount);
    mix(meshletCount);
  }
  return instances.length + ":" + materialCount + ":" + totalClusterDraws + ":" + h.toString(16);
}

function gpuSceneSyncGeometry(st: any, device: any, input: GPUSceneUploadInput): { uploaded: boolean; bytes: number } {
  const force = input.force === true;
  const vBytes = input.vertexPool instanceof Uint8Array ? input.vertexPool : new Uint8Array(input.vertexPool);
  const iBytes = input.indexPool instanceof Uint32Array
    ? new Uint8Array(input.indexPool.buffer, input.indexPool.byteOffset, input.indexPool.byteLength)
    : input.indexPool instanceof Uint8Array ? input.indexPool : new Uint8Array(input.indexPool);
  st.meshletCount = Array.isArray(input.meshlets) ? input.meshlets.length : (input.meshletCount || Math.floor(input.meshlets.byteLength / st.GPU_MESHLET_STRIDE_BYTES));
  const explicitHash = gpuSceneExplicitHash(input.geometryHash);
  const hasBuffers = Boolean(st.vertexPoolBuf && st.indexPoolBuf && st.meshletsBuf);
  // Trustworthy unchanged revision: explicit clean flag (or matching explicit hash) skips packing/hashing entirely.
  // A changed explicit hash must never be overridden by geometryDirty:false.
  if (!force && hasBuffers && input.geometryDirty === false && (explicitHash === null || explicitHash === st.lastGeomHash)) {
    st.geometryCacheHits++;
    return { uploaded: false, bytes: 0 };
  }
  if (!force && hasBuffers && input.geometryDirty !== true && explicitHash !== null && explicitHash === st.lastGeomHash) {
    st.geometryCacheHits++;
    return { uploaded: false, bytes: 0 };
  }
  const mBytes = Array.isArray(input.meshlets)
    ? st.packGPUMeshletDescs(input.meshlets)
    : input.meshlets instanceof Uint8Array ? input.meshlets : new Uint8Array(input.meshlets);
  if (!Array.isArray(input.meshlets)) st.meshletCount = input.meshletCount || Math.floor(mBytes.byteLength / st.GPU_MESHLET_STRIDE_BYTES);
  const geomHash = explicitHash !== null ? explicitHash : gpuSceneHashPackedGeometry(vBytes, iBytes, mBytes);
  const geomClean = !force && input.geometryDirty !== true && hasBuffers && geomHash === st.lastGeomHash;
  if (geomClean) {
    st.geometryCacheHits++;
    return { uploaded: false, bytes: 0 };
  }
  // The pools of a hierarchy asset are filled page by page, as the picture needs them.
  const paged = input.hierarchy;
  const vertexBytes = paged ? paged.slots * paged.roomVertices * 32 : vBytes.byteLength;
  const indexBytes = paged ? paged.slots * paged.roomIndices * 4 : iBytes.byteLength;
  st.vertexPoolBuf = gpuSceneEnsureStorageBuf(device, st.vertexPoolBuf, "gosx-gpusecene-vertex-pool", vertexBytes);
  st.indexPoolBuf = gpuSceneEnsureStorageBuf(device, st.indexPoolBuf, "gosx-gpusecene-index-pool", indexBytes, GPUBufferUsage.INDEX);
  st.meshletsBuf = gpuSceneEnsureStorageBuf(device, st.meshletsBuf, "gosx-gpusecene-meshlets", mBytes.byteLength);
  device.queue.writeBuffer(st.vertexPoolBuf, 0, vBytes);
  device.queue.writeBuffer(st.indexPoolBuf, 0, iBytes);
  device.queue.writeBuffer(st.meshletsBuf, 0, mBytes);
  st.lastGeomHash = geomHash;
  st.geometryUploads++;
  return { uploaded: true, bytes: vBytes.byteLength + iBytes.byteLength + mBytes.byteLength };
}

function gpuSceneSyncInstancesMaterials(
  st: any,
  device: any,
  input: GPUSceneUploadInput
): { instancesUploaded: boolean; materialsUploaded: boolean; bytes: number } {
  const force = input.force === true;
  const instHash = input.instancesHash !== undefined ? String(input.instancesHash) : gpuSceneHashInstances(input.instances);
  const matHash = input.materialsHash !== undefined ? String(input.materialsHash) : gpuSceneHashMaterials(input.materials);
  const hasDAG = Boolean(input.dagNodes && (Array.isArray(input.dagNodes) ? input.dagNodes.length > 0 : input.dagNodes.byteLength > 0));
  const dagHash = hasDAG ? (input.dagHash !== undefined ? String(input.dagHash) : gpuSceneHashDAGInput(input.dagNodes!, input.dagChildIDs)) : "none";
  // S3D-44: lightweight layout hash over instance/material counts + per-instance meshletCounts.
  // Transform-only changes keep this clean; any dispatch-table redistribution does not.
  const dispatchLayoutHash = gpuSceneDispatchLayoutHash(input.instances, Math.max(1, input.materials.length)) + "|" + dagHash;
  const dispatchClean = Boolean(st.instancesMaterialsBuf) && dispatchLayoutHash === st.lastDispatchLayoutHash;
  const instClean = !force && input.instancesDirty !== true && Boolean(st.instancesMaterialsBuf) &&
    st.instanceCount === st.lastInstCount && (input.instancesDirty === false || instHash === st.lastInstHash);
  const matClean = !force && input.materialsDirty !== true && Boolean(st.instancesMaterialsBuf) &&
    st.materialCount === st.lastMatCount && (input.materialsDirty === false || matHash === st.lastMatHash);
  if (instClean && matClean && dispatchClean) {
    st.instanceCacheHits++;
    st.materialCacheHits++;
    return { instancesUploaded: false, materialsUploaded: false, bytes: 0 };
  }
  const packedIM = gpuSceneAttachDAGToInstancesMaterials(st.packInstancesMaterialsBuffer(input.instances, input.materials), input);
  st.instVec4Offset = packedIM.instanceVec4Offset;
  st.matVec4Offset = packedIM.materialVec4Offset;
  st.dispatchVec4Offset = packedIM.dispatchVec4Offset;
  const needed = packedIM.data.byteLength;
  // Partial upload is only safe when layout/sizes are unchanged: transforms rewrite
  // [instVec4Offset*16, matVec4Offset*16) only, never geometry or the dispatch table.
  const canPartial = Boolean(!force && st.instancesMaterialsBuf && st.instancesMaterialsBuf.size >= needed &&
    st.instanceCount === st.lastInstCount && st.materialCount === st.lastMatCount &&
    dispatchClean && (Boolean(input.hierarchy) || packedIM.totalClusterDraws === st.totalClusterDraws)); // the walk counts its own

  if (!canPartial) {
    st.instancesMaterialsBuf = gpuSceneEnsureStorageBuf(device, st.instancesMaterialsBuf, "gosx-gpusecene-instances-materials", needed);
    device.queue.writeBuffer(st.instancesMaterialsBuf, 0, packedIM.data);
    st.lastInstHash = instHash; st.lastMatHash = matHash;
    st.lastInstCount = st.instanceCount; st.lastMatCount = st.materialCount;
    st.lastDispatchLayoutHash = dispatchLayoutHash;
    st.instanceUploads++; st.materialUploads++;
    return { instancesUploaded: true, materialsUploaded: true, bytes: needed };
  }
  let bytes = 0, instancesUploaded = false, materialsUploaded = false;
  if (!instClean) {
    const start = st.instVec4Offset * 16, end = st.matVec4Offset * 16;
    device.queue.writeBuffer(st.instancesMaterialsBuf, start, packedIM.data.subarray(start, end));
    bytes += end - start; st.lastInstHash = instHash; st.instanceUploads++; instancesUploaded = true;
  } else {
    st.instanceCacheHits++;
  }
  if (!matClean) {
    const mStart = st.matVec4Offset * 16;
    device.queue.writeBuffer(st.instancesMaterialsBuf, mStart, packedIM.data.subarray(mStart));
    bytes += needed - mStart; st.lastMatHash = matHash; st.materialUploads++; materialsUploaded = true;
  } else {
    st.materialCacheHits++;
  }
  st.lastDispatchLayoutHash = dispatchLayoutHash;
  return { instancesUploaded, materialsUploaded, bytes };
}

function gpuSceneSyncBuffers(st: any, input: GPUSceneUploadInput): GPUSceneSyncResult {
  const empty = { ok: false, geometryUploaded: false, instancesUploaded: false, materialsUploaded: false, bytesUploaded: 0 };
  if (st.disposed || !input) return empty;
  if (input.hierarchy && input === st.walkInput && !input.force) {
    st.lastFrameUploadSkipped = true;
    st.pages.frame(st.walk.tight);
    return { ...empty, ok: true };
  }
  // S3D-44: validate before resolving/preparing or allocating any GPU buffer.
  const invalidReason = gpuSceneValidateInstanceCounts(input.instances);
  if (invalidReason) return { ...empty, reason: invalidReason };
  const device = gpuSceneResolveDevice(st);
  if (!device) return empty;
  gpuScenePrepareHostPipelines(st);

  st.instanceCount = input.instances.length;
  st.materialCount = Math.max(1, input.materials.length);
  st.totalClusterDraws = 0;
  for (let i = 0; i < input.instances.length; i++) {
    st.totalClusterDraws += Math.max(0, input.instances[i]!.meshletCount | 0);
  }
  gpuSceneSyncWalk(st, device, input);

  const g = gpuSceneSyncGeometry(st, device, input);
  const im = gpuSceneSyncInstancesMaterials(st, device, input);
  const bitsetWords = Math.max(1, Math.ceil(Math.max(1, st.totalClusterDraws) / 32));
  st.drawArgsU32Offset = st.DRAW_ARGS_HEADER_U32S + bitsetWords;
  st.maxDrawArgs = Math.max(64, st.totalClusterDraws);
  const drawArgsBytes = (st.drawArgsU32Offset + st.maxDrawArgs * 2 * 5 + 3 + st.maxDrawArgs) * 4;
  const needResetVis = !st.drawArgsAndVisBuf || st.drawArgsAndVisBuf.size < drawArgsBytes ||
    g.uploaded || st.totalClusterDraws !== st.lastTotalClusterDraws || input.force === true;
  st.drawArgsAndVisBuf = gpuSceneEnsureStorageBuf(device, st.drawArgsAndVisBuf, "gosx-gpusecene-draw-args-vis", drawArgsBytes, GPUBufferUsage.INDIRECT | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC);
  if (needResetVis) {
    device.queue.writeBuffer(st.drawArgsAndVisBuf, 0, new Uint32Array(st.drawArgsU32Offset));
    st.lastTotalClusterDraws = st.totalClusterDraws;
  }

  gpuSceneSyncPages(st, device, input.hierarchy, g.uploaded);
  const bytesUploaded = g.bytes + im.bytes;
  st.ssboBytesUploaded += bytesUploaded;
  st.lastFrameUploadSkipped = !g.uploaded && !im.instancesUploaded && !im.materialsUploaded;
  // Set last, so an upload that failed part way is tried again.
  st.walkInput = input.hierarchy ? input : null;
  return { ok: true, geometryUploaded: g.uploaded, instancesUploaded: im.instancesUploaded, materialsUploaded: im.materialsUploaded, bytesUploaded };
}

// The pages of a hierarchy asset start again when its clusters are uploaded.
function gpuSceneSyncPages(st: any, device: any, hierarchy: GPUSceneHierarchyInput | undefined, uploaded: boolean): void {
  if (!hierarchy || uploaded || st.pages?.data !== hierarchy) {
    st.pages?.destroy();
    st.pages = null;
  }
  if (!hierarchy) return;
  if (!st.pages) {
    const tree = st.walk.tree();
    device.queue.writeBuffer(tree, 0, hierarchy.tree);
    // Not in one expression: tdewolff's minifier turns "new (f().C)()" into "new f().C".
    const { ClusterPages } = gpuSceneHierarchyAPI();
    st.pages = new ClusterPages(device, hierarchy, { vertices: st.vertexPoolBuf, indices: st.indexPoolBuf, meshlets: st.meshletsBuf, tree });
  }
  st.pages.frame(st.walk.tight);
}

// A hierarchy asset lists no meshlets for each instance. The walk finds them,
// and totalClusterDraws is the most that one phase may draw.
function gpuSceneSyncWalk(st: any, device: any, input: GPUSceneUploadInput): void {
  const api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  st.walkInput = null;
  if (!input.hierarchy) {
    st.walk?.destroy();
    st.shadows?.destroy(); st.shadowPages?.destroy();
    st.walk = st.shadows = st.shadowPages = null;
    return;
  }
  st.walk ??= new api.ClusterHierarchy(device, api.WGSL_GPU_SCENE_STRUCTS, gpuSceneEmitWGSL());
  st.walk.upload(input.hierarchy, input.instances.filter((inst) => inst.rootNode).length);
  st.totalClusterDraws = st.walk.draws;
}

function gpuSceneInvertMat4(m: ArrayLike<number>): Float32Array {
  const out = new Float32Array(16);
  const a00 = m[0] || 0, a01 = m[1] || 0, a02 = m[2] || 0, a03 = m[3] || 0;
  const a10 = m[4] || 0, a11 = m[5] || 0, a12 = m[6] || 0, a13 = m[7] || 0;
  const a20 = m[8] || 0, a21 = m[9] || 0, a22 = m[10] || 0, a23 = m[11] || 0;
  const a30 = m[12] || 0, a31 = m[13] || 0, a32 = m[14] || 0, a33 = m[15] || 0;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const rawDet = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(rawDet) < 1e-12) { out[0] = out[5] = out[10] = out[15] = 1; return out; }
  const d = 1.0 / rawDet;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * d; out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * d;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * d; out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * d;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * d; out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * d;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * d; out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * d;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * d; out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * d;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * d; out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * d;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * d; out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * d;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * d; out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * d;
  return out;
}

function gpuSceneWriteViewUniforms(st: any, frame: GPUSceneCullFrameInput, phase: number, targetBuf: any): void {
  const device = gpuSceneResolveDevice(st);
  if (!device || !targetBuf) return;
  const buf = st.viewUniformData || (st.viewUniformData = new ArrayBuffer(st.VIEW_UNIFORM_BYTES));
  const f32: Float32Array = st.viewFloats ??= new Float32Array(buf);
  const u32: Uint32Array = st.viewWords ??= new Uint32Array(buf);

  for (let i = 0; i < 16; i++) f32[i] = frame.viewProj[i] ?? (i % 5 === 0 ? 1 : 0);
  f32.set(frame.invViewProj || gpuSceneInvertMat4(frame.viewProj), 16);
  f32.set(st.extractFrustumPlanes(frame.viewProj, st.planesScratch || (st.planesScratch = new Float32Array(24))), 32);
  f32[56] = frame.eye[0]; f32[57] = frame.eye[1]; f32[58] = frame.eye[2]; f32[59] = frame.maxDistance || 0;
  f32[60] = Math.max(1, frame.viewportWidth); f32[61] = Math.max(1, frame.viewportHeight);
  // A negative threshold encodes pixels / focal length. This works for
  // perspective and orthographic projections and needs no extra uniforms.
  const pixels = frame.lodErrorPixels || (st.walk && !frame.lodErrorThreshold ? 1 : 0);
  if (pixels > 0 && Number.isFinite(pixels)) {
    const focal = 0.5 * Math.max(
      f32[60]! * Math.hypot(f32[0]!, f32[4]!, f32[8]!),
      f32[61]! * Math.hypot(f32[1]!, f32[5]!, f32[9]!));
    f32[62] = focal > 0 ? -pixels / focal : 0;
  } else f32[62] = Math.max(0, frame.lodErrorThreshold ?? 0.0);
  f32[63] = frame.minScreenExtentPx ?? 1.0;

  const bitsetWords = Math.max(1, Math.ceil(Math.max(1, st.totalClusterDraws) / 32));
  u32[64] = st.totalClusterDraws >>> 0; u32[65] = phase >>> 0;
  u32[66] = phase === 2 ? 0 : st.hizLevelList.length >>> 0; u32[67] = bitsetWords | (frame.compactRaster ? 0x80000000 : 0);
  u32[68] = st.instVec4Offset >>> 0; u32[69] = st.matVec4Offset >>> 0;
  u32[70] = st.drawArgsU32Offset >>> 0; u32[71] = st.maxDrawArgs >>> 0;
  const sd = frame.sunDir || [0.5, 0.8, 0.3], sc = frame.sunColor || [3.0, 2.85, 2.6], ac = frame.ambientColor || [0.18, 0.22, 0.28];
  f32.set([sd[0], sd[1], sd[2], 1.0, sc[0], sc[1], sc[2], 1.0, ac[0], ac[1], ac[2], 1.0], 72);
  for (let m = 0; m < st.hizLevelList.length && m < 12; m++) {
    const lv = st.hizLevelList[m]!;
    u32.set([lv.w >>> 0, lv.h >>> 0, m >>> 0, 0], 84 + m * 4);
  }
  if (phase === 2) u32.set(frame.cells || new Uint32Array(9).fill(0xffffffff, 0, 8), 84);
  const sky = frame.skyColor || [0.42, 0.62, 0.92], ground = frame.groundColor || [0.14, 0.12, 0.10];
  f32.set([sky[0], sky[1], sky[2], frame.iblStrength ?? 1.0, ground[0], ground[1], ground[2], frame.envIntensity ?? 1.0,
    frame.swThresholdPx ?? 0.0, frame.shadowStrength ?? 1.0, frame.swCapacity ?? 0.0, frame.hasVSM ? 1.0 : 0.0], 132);
  for (let i = 0; i < 16; i++) f32[144 + i] = frame.shadowMatrix ? (frame.shadowMatrix[i] ?? (i % 5 === 0 ? 1 : 0)) : (i % 5 === 0 ? 1 : 0);
  device.queue.writeBuffer(targetBuf, 0, buf);
}

// Draws the copies of a hierarchy asset into maps, a list of ShadowMap from cluster-shadows-wgpu.mts, along with the
// camera's phases of the same frame, and into newPages, the NewPages of cluster-shadow-pages-wgpu.mts. That is null if
// no page is new, and undefined without virtual shadow maps. A shadow may be twice as far off as the picture, because
// its edge is soft.
function gpuSceneCastShadows(st: any, encoder: any, maps: any[], rasterWGSL: () => string, lodErrorPixels?: number, newPages?: any): void {
  const device = gpuSceneResolveDevice(st);
  if (newPages === undefined) { st.shadowPages?.destroy(); st.shadowPages = null; }
  if (st.disposed || !st.walk || !st.hizFullView || (newPages === undefined && !maps.length)) return;
  const { ClusterShadows, ShadowPages } = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  st.shadows ??= new ClusterShadows(device, rasterWGSL());
  if (newPages) maps = maps.concat((st.shadowPages ??= new ShadowPages(device)).maps(newPages));
  if (newPages === undefined || newPages?.whole) st.pages.forgetShadows(encoder);
  st.shadows.encode(encoder, st.walk, {
    meshlets: st.meshletsBuf, instances: st.instancesMaterialsBuf, vertices: st.vertexPoolBuf, indices: st.indexPoolBuf,
    notes: st.pages.notes, hiz: st.hizFullView, instanceCount: st.instanceCount, recordStart: st.drawArgsU32Offset * 4, viewBytes: st.VIEW_UNIFORM_BYTES,
    writeView: (map: any, eye: [number, number, number], buffer: any) => gpuSceneWriteViewUniforms(st,
      { viewProj: map.matrix, eye, viewportWidth: map.size, viewportHeight: map.size, compactRaster: true, cells: map.cells, lodErrorPixels: 2 * (lodErrorPixels || 1) }, 2, buffer),
  }, maps);
}

function gpuSceneRunCullPhase(st: any, encoder: any, frame: GPUSceneCullFrameInput, phase: number): boolean {
  if (st.disposed || !encoder || st.totalClusterDraws <= 0) return false;
  const device = gpuSceneResolveDevice(st);
  if (!device || !st.cullPipeline || !st.drawArgsAndVisBuf) return false;
  gpuSceneEnsureHostHiZ(st, frame.viewportWidth, frame.viewportHeight);
  if (!st.hizFullView) return false;

  const clear = (offset: number, size: number) => {
    if (typeof encoder.clearBuffer === "function") encoder.clearBuffer(st.drawArgsAndVisBuf, offset, size);
    else {
      if (!st.zeroes || st.zeroes.byteLength < size) st.zeroes = new Uint32Array(size / 4);
      device.queue.writeBuffer(st.drawArgsAndVisBuf, offset, st.zeroes, 0, size / 4);
    }
  };
  // The compact raster reads exactly the emitted records. Unused slots
  // require no clearing, even when the number of visible clusters shrinks.
  if (frame.compactRaster) clear(16 + phase * 16, 16);
  else {
    clear(phase * 4, 4);
    clear((st.drawArgsU32Offset + phase * st.maxDrawArgs * 5) * 4, st.maxDrawArgs * 5 * 4);
  }

  if (phase === 0) {
    device.queue.writeBuffer(st.drawArgsAndVisBuf, 48, new Uint32Array(4));
    device.queue.writeBuffer(st.drawArgsAndVisBuf, (st.drawArgsU32Offset + st.maxDrawArgs * 10) * 4, new Uint32Array([0, 1, 1]));
  }
  const uniformTarget = phase === 0 ? st.viewUniformBuf : st.viewUniformBufLate;
  gpuSceneWriteViewUniforms(st, frame, phase, uniformTarget);
  const passDesc: Record<string, unknown> = { label: phase === 0 ? "gosx-gpusecene-cull-early" : "gosx-gpusecene-cull-late" };
  if (frame.timestampWrites && !frame.inlineTiming) passDesc.timestampWrites = frame.timestampWrites;
  st.cullDispatches++;
  if (st.walk) {
    const pass = encoder.beginComputePass(passDesc);
    st.walk.encode(pass, { view: st.viewUniformBuf, viewLate: st.viewUniformBufLate, meshlets: st.meshletsBuf, instances: st.instancesMaterialsBuf,
      drawArgs: st.drawArgsAndVisBuf, notes: st.pages.notes, hiz: st.hizFullView, instanceCount: st.instanceCount }, frame.viewProj, phase);
    pass.end();
    return true;
  }
  const cullBG = st.cullBG || (st.cullBG = []);
  let bg = cullBG[phase];
  if (!bg || bg.meshlets !== st.meshletsBuf || bg.instances !== st.instancesMaterialsBuf || bg.drawArgs !== st.drawArgsAndVisBuf || bg.hiz !== st.hizTexture || bg.uniform !== uniformTarget) {
    bg = cullBG[phase] = {
      meshlets: st.meshletsBuf, instances: st.instancesMaterialsBuf, drawArgs: st.drawArgsAndVisBuf, hiz: st.hizTexture, uniform: uniformTarget,
      group: device.createBindGroup({ label: "gosx-gpusecene-cull-bg-" + phase, layout: st.cullLayout, entries: [
        { binding: 0, resource: { buffer: uniformTarget } },
        { binding: 1, resource: { buffer: st.meshletsBuf } },
        { binding: 2, resource: { buffer: st.instancesMaterialsBuf } },
        { binding: 3, resource: { buffer: st.drawArgsAndVisBuf } },
        { binding: 4, resource: st.hizFullView },
      ] })
    };
  }
  bg = bg.group;
  const pass = encoder.beginComputePass(passDesc);
  pass.setPipeline(st.cullPipeline);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(Math.ceil(st.totalClusterDraws / 64), 1, 1);
  pass.end();
  return true;
}

function gpuSceneBuildHostHiZ(st: any, encoder: any, depthView: any, width: number, height: number, inlineTiming = false): boolean {
  if (st.disposed || !encoder || !depthView) return false;
  const device = gpuSceneResolveDevice(st);
  if (!device || !st.hizSeedPipeline || !st.hizDownPipeline) return false;
  gpuSceneEnsureHostHiZ(st, width, height);
  if (st.hizMipViews.length === 0) return false;
  void inlineTiming;

  const seedPass = encoder.beginComputePass({ label: "gosx-gpusecene-hiz-seed" });
  seedPass.setPipeline(st.hizSeedPipeline);
  const seedBG = st.hizSeedBindGroup;
  const seedBindGroup = seedBG && seedBG.depth === depthView && seedBG.texture === st.hizTexture ? seedBG.group : (st.hizSeedBindGroup = { depth: depthView, texture: st.hizTexture, group: device.createBindGroup({ layout: st.hizSeedLayout, entries: [{ binding: 0, resource: depthView }, { binding: 1, resource: st.hizMipViews[0] }] }) }).group;
  seedPass.setBindGroup(0, seedBindGroup);
  seedPass.dispatchWorkgroups(Math.ceil(st.hizLevelList[0].w / 8), Math.ceil(st.hizLevelList[0].h / 8), 1);
  seedPass.end();

  for (let i = 1; i < st.hizLevelList.length; i++) {
    const lv = st.hizLevelList[i];
    const pass = encoder.beginComputePass({ label: "gosx-gpusecene-hiz-mip-" + i });
    pass.setPipeline(st.hizDownPipeline);
    pass.setBindGroup(0, st.hizMipBindGroups[i - 1]);
    pass.dispatchWorkgroups(Math.ceil(lv.w / 8), Math.ceil(lv.h / 8), 1);
    pass.end();
  }
  st.hizBuilds++;
  return true;
}

function gpuSceneHostStats(st: any): Record<string, unknown> {
  return {
    instanceCount: st.instanceCount, meshletCount: st.meshletCount, materialCount: st.materialCount,
    totalClusterDraws: st.totalClusterDraws, activeDAGClusterCount: st.activeDAGClusterCount,
    dagRevision: st.dagRevision, dagCutCacheHits: st.dagCutCacheHits,
    dispatchVec4Offset: st.dispatchVec4Offset, cullDispatches: st.cullDispatches, hizBuilds: st.hizBuilds,
    hizWidth: st.hizW, hizHeight: st.hizH, geometryUploads: st.geometryUploads, geometryCacheHits: st.geometryCacheHits,
    instanceUploads: st.instanceUploads, instanceCacheHits: st.instanceCacheHits, materialUploads: st.materialUploads,
    materialCacheHits: st.materialCacheHits, ssboBytesUploaded: st.ssboBytesUploaded, lastFrameUploadSkipped: st.lastFrameUploadSkipped,
    swClusterDraws: st.swClusterDraws, hwClusterDraws: st.hwClusterDraws, microThresholdPx: st.microThresholdPx,
  };
}

function gpuSceneDisposeHostState(st: any, host: GPUSceneHostController): void {
  if (st.disposed) return;
  st.disposed = true;
  gpuSceneDestroyBuf(st.swIndirectArgsBuf);
  st.swIndirectArgsBuf = null;
  for (const part of [st.walk, st.shadows, st.shadowPages, st.pages]) part?.destroy();
  st.walk = st.shadows = st.shadowPages = st.pages = st.walkInput = null;
  for (const key of ["vertexPoolBuf", "indexPoolBuf", "meshletsBuf", "instancesMaterialsBuf", "drawArgsAndVisBuf", "viewUniformBuf", "viewUniformBufLate"]) {
    gpuSceneDestroyBuf(st[key]);
    st[key] = null;
  }
  if (st.hizTexture && typeof st.hizTexture.destroy === "function") st.hizTexture.destroy();
  st.hizTexture = st.hizFullView = null;
  st.hizMipViews = [];
  gpuSceneAllActiveHosts.delete(host);
  const owner = gpuSceneResolveOwner(st.resources, gpuSceneResolveDevice(st));
  if (owner && typeof owner === "object" && gpuSceneActiveHostsByOwner.get(owner) === host) {
    gpuSceneActiveHostsByOwner.delete(owner);
  }
}

// The material fields the visibility buffer draws correctly: the ones its shader
// reads, the ones that only route the draw, and parameters that do nothing
// without a field outside this list. Any other field that is set keeps the mesh
// in the forward pass, so a new material setting is never silently dropped.
const GPU_SCENE_MATERIAL_FIELDS = new Set((
  "color baseColor emissive emissiveColor roughness metalness metallic ior clearcoat clearcoatRoughness unlit flags doubleSided " +
  "albedoTex normalTex mrTex " +
  "kind materialKind key name id label revision materialRevision wireframe shaderData _blendModeDerived _renderPassDerived " +
  "opacity blendMode renderPass alphaMode transparent alphaCutoff transmission " +
  "normalScale normalUVScale occlusionStrength occlusionTexCoord emissiveTexCoord clearcoatNormalScale sheenColor sheenRoughness " +
  "diffuseTransmissionColor dispersion thickness attenuationDistance attenuationColor iridescenceIOR iridescenceThicknessMin " +
  "iridescenceThicknessMax anisotropyRotation dashSize gapSize parallaxScale customUniforms shaderLayout " +
  "specularIntensity specularColor"
).split(" "));
const GPU_SCENE_MATERIAL_KINDS = new Set(["", "flat", "standard", "matte", "ghost", "glass", "glow"]);

function gpuSceneMaterialNeedsForward(mat: any): boolean {
  if (!GPU_SCENE_MATERIAL_KINDS.has(String(mat.kind || "").toLowerCase())) return true;
  if (mat.specularIntensity != null && Number(mat.specularIntensity) !== 1) return true;
  if (mat.specularColor != null && mat.specularColor !== "" &&
    !(Array.isArray(mat.specularColor) && mat.specularColor.every((c: any) => Number(c) === 1))) return true;
  for (const key in mat) {
    if (mat[key] && !GPU_SCENE_MATERIAL_FIELDS.has(key)) return true;
  }
  return false;
}

function gpuSceneUsesCustomShader(obj: any, mat: any): boolean {
  if (obj && (obj.selena || obj.selenaShader || obj.surface || obj.customShader || obj.shaderName)) return true;
  return Boolean(mat && (mat.selena || mat.selenaShader || mat.customWGSL || mat.customFragmentWGSL || mat.customVertexWGSL ||
    mat.shader || mat.shaderName || mat.shaderBackend || mat.detail));
}

// Texture maps and these lobes exist only in the forward shader.
function gpuSceneUsesMapsOrLobes(mat: any): boolean {
  if (!mat) return false;
  const maps = ["texture", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "occlusionMap"];
  if (maps.some(key => typeof mat[key] === "string" && mat[key])) return true;
  if (mat.anisotropy !== undefined && Number(mat.anisotropy) !== 0) return true;
  return Number(mat.sheen) > 0 || Number(mat.iridescence) > 0 || Number(mat.rimStrength) > 0;
}

function gpuSceneBlendMode(obj: any, mat: any): string {
  return String((obj && (obj.renderPass || obj.blendMode)) || (mat && (mat.renderPass || mat.blendMode)) || (mat && mat.alphaMode) || "opaque").toLowerCase();
}

function gpuSceneIsSeeThrough(blend: string, mat: any): boolean {
  if (blend === "alpha" || blend === "blend") return true;
  if (!mat) return false;
  const opacity = typeof mat.opacity === "number" ? mat.opacity
    : Array.isArray(mat.baseColor) && typeof mat.baseColor[3] === "number" ? mat.baseColor[3] : 1;
  return Number(mat.alphaCutoff) > 0 || mat.transparent === true || Number(mat.transmission) > 0 || opacity < 0.999;
}

function gpuSceneClassifyDrawMaterial(obj: any, mat: any): "alpha" | "additive" | "selena" | "opaque" {
  if (gpuSceneUsesCustomShader(obj, mat) || gpuSceneUsesMapsOrLobes(mat)) return "selena";
  const blend = gpuSceneBlendMode(obj, mat);
  if (blend === "additive") return "additive";
  if (gpuSceneIsSeeThrough(blend, mat)) return "alpha";
  return mat && gpuSceneMaterialNeedsForward(mat) ? "selena" : "opaque";
}

// The bundle authors colors as CSS strings. Shading wants linear values, as
// the forward renderer converts them.
function gpuSceneLinearColor(value: any): [number, number, number] | null {
  if (typeof value !== "string") return null;
  const parse = (window as any).__gosx_scene3d_api?.sceneColorRGBA;
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  const rgba = parse ? parse(value, [0.8, 0.8, 0.8, 1])
    : hex ? [0, 2, 4].map(at => parseInt(hex[1]!.slice(at, at + 2), 16) / 255) : null;
  if (!rgba) return null;
  const linear = (c: number) => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return [linear(rgba[0]), linear(rgba[1]), linear(rgba[2])];
}

function gpuSceneToMaterial(mat: any): GPUSceneMaterialInput {
  if (!mat || typeof mat !== "object") return {};
  const linear = gpuSceneLinearColor(mat.color);
  const bc: [number, number, number, number] = Array.isArray(mat.baseColor)
    ? [Number(mat.baseColor[0] ?? 1), Number(mat.baseColor[1] ?? 1), Number(mat.baseColor[2] ?? 1), Number(mat.baseColor[3] ?? 1)]
    : Array.isArray(mat.color) ? [Number(mat.color[0] ?? 1), Number(mat.color[1] ?? 1), Number(mat.color[2] ?? 1), Number(mat.opacity ?? 1)]
    : linear ? [...linear, Number(mat.opacity ?? 1)] : [1, 1, 1, Number(mat.opacity ?? 1)];
  // A numeric emissive is a strength for emissiveColor, or for the base color.
  const glow = typeof mat.emissive === "number" ? mat.emissive : 0;
  const glowColor = Array.isArray(mat.emissiveColor) ? mat.emissiveColor : bc;
  const em: [number, number, number] = Array.isArray(mat.emissive)
    ? [Number(mat.emissive[0] ?? 0), Number(mat.emissive[1] ?? 0), Number(mat.emissive[2] ?? 0)]
    : [glow * Number(glowColor[0] ?? 0), glow * Number(glowColor[1] ?? 0), glow * Number(glowColor[2] ?? 0)];
  const unlit = mat.unlit || mat.kind === "flat" || mat.materialKind === "flat";
  return {
    baseColor: bc, emissive: em, roughness: typeof mat.roughness === "number" ? mat.roughness : 0.5,
    metallic: typeof mat.metallic === "number" ? mat.metallic : (typeof mat.metalness === "number" ? mat.metalness : 0),
    ior: typeof mat.ior === "number" ? mat.ior : 1.5, clearcoat: typeof mat.clearcoat === "number" ? mat.clearcoat : 0,
    clearcoatRoughness: typeof mat.clearcoatRoughness === "number" ? mat.clearcoatRoughness : 0.1,
    albedoTex: Number(mat.albedoTex || 0), normalTex: Number(mat.normalTex || 0), mrTex: Number(mat.mrTex || 0),
    flags: (Number(mat.flags || 0) | (unlit ? 1 : 0)) >>> 0,
  };
}

function gpuSceneTriNormal(positions: ArrayLike<number>, normals: ArrayLike<number> | undefined, i0: number, i1: number, i2: number): [number, number, number] {
  const p0x = Number(positions[i0 * 3 + 0] || 0), p0y = Number(positions[i0 * 3 + 1] || 0), p0z = Number(positions[i0 * 3 + 2] || 0);
  const p1x = Number(positions[i1 * 3 + 0] || 0), p1y = Number(positions[i1 * 3 + 1] || 0), p1z = Number(positions[i1 * 3 + 2] || 0);
  const p2x = Number(positions[i2 * 3 + 0] || 0), p2y = Number(positions[i2 * 3 + 1] || 0), p2z = Number(positions[i2 * 3 + 2] || 0);
  const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
  const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;
  const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen > 1e-8) return [fx / fLen, fy / fLen, fz / fLen];
  if (normals) return [Number(normals[i0 * 3 + 0] || 0), Number(normals[i0 * 3 + 1] || 1), Number(normals[i0 * 3 + 2] || 0)];
  return [0, 1, 0];
}

function gpuSceneExpandBounds(box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }, positions: ArrayLike<number>, idx: number): void {
  const px = Number(positions[idx * 3 + 0] || 0), py = Number(positions[idx * 3 + 1] || 0), pz = Number(positions[idx * 3 + 2] || 0);
  if (px < box.minX) box.minX = px;
  if (py < box.minY) box.minY = py;
  if (pz < box.minZ) box.minZ = pz;
  if (px > box.maxX) box.maxX = px;
  if (py > box.maxY) box.maxY = py;
  if (pz > box.maxZ) box.maxZ = pz;
}

function gpuSceneConeAxisI8(nxSum: number, nySum: number, nzSum: number, triNormals: number[]): [number, number, number, number] {
  const axisLen = Math.hypot(nxSum, nySum, nzSum);
  const ax = axisLen > 1e-6 ? nxSum / axisLen : 0;
  const ay = axisLen > 1e-6 ? nySum / axisLen : 1;
  const az = axisLen > 1e-6 ? nzSum / axisLen : 0;
  let minDot = 1.0;
  const count = Math.floor(triNormals.length / 3);
  for (let t = 0; t < count; t++) {
    const d = ax * triNormals[t * 3]! + ay * triNormals[t * 3 + 1]! + az * triNormals[t * 3 + 2]!;
    if (d < minDot) minDot = d;
  }
  const coneSin = minDot <= 0 ? 1.0 : Math.min(0.98, Math.sqrt(Math.max(0, 1 - minDot * minDot)) + 0.05);
  const q = (v: number): number => Math.max(-127, Math.min(127, Math.round(v * 127)));
  return [q(ax), q(ay), q(az), q(coneSin)];
}

function gpuSceneBuildMeshlets(opts: {
  positions: ArrayLike<number>; normals?: ArrayLike<number>; indices: ArrayLike<number>;
  indexStart: number; indexCount: number; vertexBase: number; vertexCount: number;
  materialId: number; outIndexPool: number[]; outMeshlets: GPUSceneMeshletInput[];
  // The scene's meshlet limits. A meshlet holds at most 64 triangles.
  maxTriangles?: number; maxVertices?: number;
}) {
  const firstMeshlet = opts.outMeshlets.length;
  const totalTris = Math.floor(opts.indexCount / 3);
  const boxAll = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  const maxTris = Math.max(1, Math.min(64, Math.floor(Number(opts.maxTriangles) || 64)));
  const maxVerts = Number(opts.maxVertices) >= 3 ? Math.floor(Number(opts.maxVertices)) : Infinity;
  const used = new Set<number>();
  for (let tStart = 0, tCount = 0; tStart < totalTris; tStart += tCount) {
    tCount = Math.min(maxTris, totalTris - tStart);
    if (maxVerts < tCount * 3) {
      used.clear();
      let fit = 0;
      for (; fit < tCount; fit++) {
        for (let corner = 0; corner < 3; corner++) used.add(Number(opts.indices[opts.indexStart + (tStart + fit) * 3 + corner]));
        if (used.size > maxVerts) break;
      }
      tCount = Math.max(1, fit);
    }
    const mIndexOffset = opts.outIndexPool.length;
    const box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
    let nxSum = 0, nySum = 0, nzSum = 0;
    const triNormals: number[] = [];
    for (let t = 0; t < tCount; t++) {
      const base = opts.indexStart + (tStart + t) * 3;
      const i0 = (Number(opts.indices[base + 0]) | 0) + opts.vertexBase;
      const i1 = (Number(opts.indices[base + 1]) | 0) + opts.vertexBase;
      const i2 = (Number(opts.indices[base + 2]) | 0) + opts.vertexBase;
      opts.outIndexPool.push(i0 >>> 0, i1 >>> 0, i2 >>> 0);
      gpuSceneExpandBounds(box, opts.positions, i0); gpuSceneExpandBounds(box, opts.positions, i1); gpuSceneExpandBounds(box, opts.positions, i2);
      const [fnx, fny, fnz] = gpuSceneTriNormal(opts.positions, opts.normals, i0, i1, i2);
      nxSum += fnx; nySum += fny; nzSum += fnz;
      triNormals.push(fnx, fny, fnz);
    }
    if (box.minX < boxAll.minX) boxAll.minX = box.minX;
    if (box.minY < boxAll.minY) boxAll.minY = box.minY;
    if (box.minZ < boxAll.minZ) boxAll.minZ = box.minZ;
    if (box.maxX > boxAll.maxX) boxAll.maxX = box.maxX;
    if (box.maxY > boxAll.maxY) boxAll.maxY = box.maxY;
    if (box.maxZ > boxAll.maxZ) boxAll.maxZ = box.maxZ;
    const cx = (box.minX + box.maxX) * 0.5, cy = (box.minY + box.maxY) * 0.5, cz = (box.minZ + box.maxZ) * 0.5;
    opts.outMeshlets.push({
      boundsCenter: [cx, cy, cz], boundsRadius: Math.max(0.001, Math.hypot(box.maxX - cx, box.maxY - cy, box.maxZ - cz)),
      coneAxisI8: gpuSceneConeAxisI8(nxSum, nySum, nzSum, triNormals),
      vertexOffset: opts.vertexBase >>> 0, indexOffset: mIndexOffset >>> 0,
      vertexCount: Math.min(65535, opts.vertexCount), triangleCount: tCount,
      lodError: 0, parentError: 1e6, materialId: opts.materialId >>> 0, level: 0,
    });
  }
  const bCx = Number.isFinite(boxAll.minX) ? (boxAll.minX + boxAll.maxX) * 0.5 : 0;
  const bCy = Number.isFinite(boxAll.minY) ? (boxAll.minY + boxAll.maxY) * 0.5 : 0;
  const bCz = Number.isFinite(boxAll.minZ) ? (boxAll.minZ + boxAll.maxZ) * 0.5 : 0;
  const bRad = Number.isFinite(boxAll.minX) ? Math.max(0.001, Math.hypot(boxAll.maxX - bCx, boxAll.maxY - bCy, boxAll.maxZ - bCz)) : 1;
  return { firstMeshlet, meshletCount: opts.outMeshlets.length - firstMeshlet, boundsCenter: [bCx, bCy, bCz] as [number, number, number], boundsRadius: bRad };
}

function gpuScenePushFallback(fallbackDraws: GPUSceneFallbackDraws, kind: "alpha" | "additive" | "selena" | "nonIndexed", entry: any): void {
  fallbackDraws[kind].push(entry);
  fallbackDraws.all.push(entry);
  fallbackDraws.hasFallback = true;
}

function gpuSceneCollectContextFallbacks(ctx: any, bundle: any, fallbackDraws: GPUSceneFallbackDraws): void {
  if (bundle && Array.isArray(bundle.surfaces)) {
    for (let i = 0; i < bundle.surfaces.length; i++) gpuScenePushFallback(fallbackDraws, "selena", bundle.surfaces[i]);
  }
  for (const listHolder of [ctx.drawList, ctx.instancedDrawList]) {
    if (!listHolder) continue;
    for (const kind of ["alpha", "additive"] as const) {
      const arr = listHolder[kind];
      if (Array.isArray(arr)) for (let i = 0; i < arr.length; i++) gpuScenePushFallback(fallbackDraws, kind, arr[i]);
    }
  }
}

function gpuSceneSequentialIndices(triVertCount: number): Uint32Array {
  const usable = Math.floor(triVertCount / 3) * 3;
  const seq = new Uint32Array(usable);
  for (let k = 0; k < usable; k++) seq[k] = k >>> 0;
  return seq;
}

function gpuSceneResolveInlineGeom(obj: any): any {
  const v = obj.vertices;
  const g = obj.meshGeometry || (v && !Array.isArray(v) && !ArrayBuffer.isView(v) ? v : null) || obj.geometry || null;
  const positions = obj.positions || g?.positions || (Array.isArray(v) || ArrayBuffer.isView(v) ? v : null);
  if (!positions || positions.length < 9) return null;
  return { ...obj, _gosxVisSource: obj, positions, normals: obj.normals || g?.normals, uvs: obj.uvs || g?.uvs, tangents: obj.tangents || g?.tangents, indices: obj.indices || g?.indices };
}

function gpuSceneSlice(data: any, start: number, end: number): any {
  return data ? (data.subarray ? data.subarray(start, end) : data.slice(start, end)) : undefined;
}

// A record without a model matrix was baked by the scene core: its place is in
// the bundle's world-space streams, and its own vertices are still local.
function gpuSceneWorldSlice(bundle: any, obj: any): any {
  if (obj.directVertices || obj.modelMatrix || obj.model || obj.transform) return null;
  const world = bundle.worldMeshPositions;
  const start = Math.max(0, Number(obj.vertexOffset) | 0), count = Math.max(0, Number(obj.vertexCount) | 0);
  if (!world || obj.vertexOffset === undefined || count < 3 || world.length < (start + count) * 3) return null;
  const local = obj.vertices;
  return {
    ...obj, _gosxVisSource: obj, meshGeometry: null, geometry: null,
    positions: gpuSceneSlice(world, start * 3, (start + count) * 3),
    normals: gpuSceneSlice(bundle.worldMeshNormals, start * 3, (start + count) * 3),
    uvs: gpuSceneSlice(bundle.worldMeshUVs, start * 2, (start + count) * 2),
    tangents: gpuSceneSlice(bundle.worldMeshTangents, start * 4, (start + count) * 4),
    indices: gpuSceneSequentialIndices(count),
    // The same immutable source under the same transform bakes the same slice.
    _gosxVisToken: local?.immutable === true && obj._worldBakedMatrix
      ? [local, local.positions, obj.geometryRevision ?? local.revision, ...Array.from(obj._worldBakedMatrix as ArrayLike<number>)]
      : null,
  };
}

function gpuSceneCollectInlineMeshes(ctx: any, meshObjects: any[], rawMats: any[], gpuMaterials: GPUSceneMaterialInput[], fallbackDraws: GPUSceneFallbackDraws): GPUSceneExtractedBundle | null {
  const perObjMeshes: any[] = [];
  for (let i = 0; i < meshObjects.length; i++) {
    const obj = meshObjects[i];
    if (!obj || obj.visible === false || obj.viewCulled === true) continue;
    const mesh = gpuSceneResolveInlineGeom(obj);
    if (mesh) perObjMeshes.push(mesh);
  }
  return perObjMeshes.length > 0 ? gpuSceneExtractFromMeshes(ctx, perObjMeshes, rawMats, gpuMaterials, fallbackDraws) : null;
}

function gpuScenePushBundleObject(
  ctx: any, bundle: any, obj: any, rawMats: any[], fallbackDraws: GPUSceneFallbackDraws,
  pooled: any[], inline: any[]
): null {
  if (!obj || obj.visible === false || obj.viewCulled === true) return null;
  const matId = Math.max(0, (obj.materialIndex ?? obj.materialId ?? 0) | 0);
  const matKind = gpuSceneClassifyDrawMaterial(obj, rawMats[matId]);
  if (matKind !== "opaque") { if (!ctx.drawList || matKind === "selena") gpuScenePushFallback(fallbackDraws, matKind, obj); return null; }
  const topologyOk = !obj.topology || obj.topology === "triangle-list";
  if (!topologyOk || gpuSceneMeshRequiresForwardDraw(obj, rawMats[matId])) { gpuScenePushFallback(fallbackDraws, "nonIndexed", obj); return null; }
  const totalWorldVerts = Math.floor(bundle.worldMeshPositions.length / 3);
  const vStart = Math.max(0, Number(obj.vertexOffset ?? obj.offset ?? obj.vertexStart ?? obj.baseVertex ?? 0) | 0);
  const vCount = Math.max(0, Number(obj.vertexCount ?? obj.count ?? (totalWorldVerts - vStart)) | 0);
  const iStart = Math.max(0, Number(obj.indexOffset ?? obj.indexStart ?? obj.firstIndex ?? 0) | 0);
  const iCount = Math.max(0, Number(obj.indexCount ?? 0) | 0);
  const indices: any = bundle.worldMeshIndices;
  const effICount = indices && iCount < 3 && bundle.meshObjects.length === 1 && iStart === 0 && vStart === 0 ? indices.length : iCount;
  const model = obj.modelMatrix || obj.model || obj.transform || GPU_SCENE_IDENTITY_MAT4;
  // A packed bundle: ranges into shared vertex and index streams.
  const pool = (start: number, end: number, idx: any) => ({
    ...obj, _gosxVisSource: obj, meshGeometry: null, geometry: null, model,
    positions: gpuSceneSlice(bundle.worldMeshPositions, start * 3, end * 3),
    normals: gpuSceneSlice(bundle.worldMeshNormals, start * 3, end * 3),
    uvs: gpuSceneSlice(bundle.worldMeshUVs, start * 2, end * 2),
    tangents: gpuSceneSlice(bundle.worldMeshTangents, start * 4, end * 4),
    indices: idx,
  });
  if (indices && effICount >= 3) {
    pooled.push(pool(vStart, Math.max(vStart + vCount, totalWorldVerts), gpuSceneSlice(indices, iStart, iStart + effICount)));
    return null;
  }
  const mesh = gpuSceneWorldSlice(bundle, obj) || gpuSceneResolveInlineGeom(obj);
  if (mesh) { inline.push(mesh); return null; }
  if (vCount >= 3) { inline.push(pool(vStart, vStart + vCount, gpuSceneSequentialIndices(vCount))); return null; }
  gpuScenePushFallback(fallbackDraws, "nonIndexed", obj);
  return null;
}

// Meshlets, packed vertices and the index pool depend only on mesh geometry.
// Each renderer keeps them per mesh, and keeps them in its pool while the mesh
// is hidden or culled, so that only the instance list changes. A mesh is rebuilt
// when its geometry changes. Arrays the scene core marks immutable are
// recognised by identity; other arrays by their contents, unless the caller
// vouches for them with geometryDirty false or a geometryHash.
interface GPUSceneBuiltMesh {
  key: unknown;
  token: unknown[] | null;
  sources: Array<ArrayLike<number> | undefined> | null;
  vertexCount: number;
  indexCount: number;
  meshHash: string;
  explicitHash: string | null;
  vouched: boolean;
  vertexPool: Uint8Array;
  indices: Uint32Array;
  meshlets: GPUSceneMeshletInput[];
  boundsCenter: [number, number, number];
  boundsRadius: number;
}

interface GPUSceneGeometryState {
  meshes: Map<unknown, GPUSceneBuiltMesh>;
  resident: Map<GPUSceneBuiltMesh, number>; // mesh -> its first meshlet in the pool
  pool: { vertexPool: Uint8Array; indexPool: Uint32Array; meshlets: GPUSceneMeshletInput[]; geometryHash: string } | null;
  revision: number;
  explicit?: string | null;
}

const gpuSceneGeometryCache = new WeakMap<object, GPUSceneGeometryState>();
const gpuSceneDefaultOwner = {};
const gpuSceneExtractCounts = { meshletBuilds: 0, meshletReuses: 0 };
// The shading passes take the material from the instance for this meshlet id, so
// a recoloured object keeps its meshlets. Meshlet hierarchies name their own.
const GPU_SCENE_INSTANCE_MATERIAL = 0xffffffff;

function gpuSceneSameContents(a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// The identity of one mesh's geometry when the scene core promises that the
// arrays never change in place.
function gpuSceneMeshToken(mesh: any): unknown[] | null {
  if (mesh._gosxVisToken !== undefined) return mesh._gosxVisToken;
  const v = mesh.vertices;
  return v && v.immutable === true
    // Generated indices are new arrays each frame, so only authored ones count.
    ? [mesh.positions, mesh.normals, mesh.uvs, mesh.tangents, v.indices, mesh.geometryRevision ?? v.revision]
    : null;
}

function gpuSceneBuiltMesh(ctx: any, state: GPUSceneGeometryState, key: unknown, mesh: any, indices: ArrayLike<number>): GPUSceneBuiltMesh {
  const vertexCount = Math.floor(mesh.positions.length / 3);
  const explicitHash = gpuSceneExplicitHash(ctx.geometryHash);
  const vouched = ctx.geometryDirty === false;
  const token = gpuSceneMeshToken(mesh);
  const maxTriangles = ctx.options?.meshletMaxTriangles, maxVertices = ctx.options?.meshletMaxVertices;
  // A change of meshlet limits rebuilds, like a change of geometry.
  const meshHash = [mesh.geometryHash ?? "", maxTriangles ?? "", maxVertices ?? ""].join("/");
  const cached = state.meshes.get(key);
  const sources = [mesh.positions, mesh.normals, mesh.uvs, mesh.tangents, indices];
  if (cached && ctx.geometryDirty !== true && cached.vertexCount === vertexCount && cached.indexCount === indices.length &&
    cached.meshHash === meshHash && cached.explicitHash === explicitHash && (!vouched || cached.vouched) &&
    (explicitHash !== null || vouched ||
      (token && cached.token ? token.every((value, i) => value === cached.token![i])
        : Boolean(cached.sources) && sources.every((source, i) => gpuSceneSameContents(source, cached.sources![i]))))) {
    gpuSceneExtractCounts.meshletReuses++;
    return cached;
  }
  gpuSceneExtractCounts.meshletBuilds++;
  const api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  const meshlets: GPUSceneMeshletInput[] = [], indexList: number[] = [];
  const bounds = gpuSceneBuildMeshlets({
    positions: mesh.positions, normals: mesh.normals, indices, indexStart: 0, indexCount: indices.length,
    vertexBase: 0, vertexCount, materialId: GPU_SCENE_INSTANCE_MATERIAL, outIndexPool: indexList, outMeshlets: meshlets,
    maxTriangles, maxVertices,
  });
  const built: GPUSceneBuiltMesh = {
    key, token, vertexCount, indexCount: indices.length, meshHash, explicitHash, vouched,
    sources: token ? null : sources.map((source) => source && Float64Array.from(source)),
    vertexPool: api.packGPUVertexPool(mesh.positions, mesh.normals, mesh.uvs, mesh.tangents, 0) as Uint8Array,
    indices: new Uint32Array(indexList), meshlets,
    boundsCenter: bounds.boundsCenter, boundsRadius: bounds.boundsRadius,
  };
  state.meshes.set(key, built);
  return built;
}

// Joins the meshes into one vertex pool, index pool and meshlet list. The pool
// stays as it is while it already holds every mesh of this frame.
function gpuSceneGeometryPool(ctx: any, state: GPUSceneGeometryState, frame: GPUSceneBuiltMesh[]) {
  const active = new Set(frame);
  if (state.pool && frame.every((mesh) => state.resident.has(mesh))) return state.pool;
  let hidden = [...state.resident.keys()].filter((mesh) => !active.has(mesh) && state.meshes.get(mesh.key) === mesh);
  const vertices = (list: GPUSceneBuiltMesh[]) => list.reduce((sum, mesh) => sum + mesh.vertexCount, 0);
  if (vertices(hidden) > vertices([...active])) {
    for (const mesh of hidden) state.meshes.delete(mesh.key);
    hidden = [];
  }
  const meshes = [...hidden, ...active];
  const vertexPool = new Uint8Array(meshes.reduce((sum, mesh) => sum + mesh.vertexPool.length, 0));
  const indexPool = new Uint32Array(meshes.reduce((sum, mesh) => sum + mesh.indices.length, 0));
  const meshlets: GPUSceneMeshletInput[] = [];
  state.resident = new Map();
  let vertexBase = 0, indexBase = 0, byteBase = 0;
  for (const mesh of meshes) {
    state.resident.set(mesh, meshlets.length);
    vertexPool.set(mesh.vertexPool, byteBase);
    for (let i = 0; i < mesh.indices.length; i++) indexPool[indexBase + i] = mesh.indices[i]! + vertexBase;
    for (const m of mesh.meshlets) meshlets.push({ ...m, vertexOffset: vertexBase >>> 0, indexOffset: (m.indexOffset + indexBase) >>> 0 });
    vertexBase += mesh.vertexCount; indexBase += mesh.indices.length; byteBase += mesh.vertexPool.length;
  }
  const explicit = gpuSceneExplicitHash(ctx.geometryHash);
  state.revision++;
  // A second pool under one explicit hash must still reach the GPU.
  const geometryHash = explicit === null ? "meshlets:" + state.revision : explicit === state.explicit ? explicit + "#" + state.revision : explicit;
  state.explicit = explicit;
  state.pool = { vertexPool, indexPool, meshlets, geometryHash };
  return state.pool;
}

// flags bit 31 tells the shading pass that the object receives shadows.
function gpuSceneInstanceFlags(object: any): number {
  return ((Number(object.flags || 0) & 0x7fffffff) | (object.receiveShadow ? 0x80000000 : 0)) >>> 0;
}

function gpuSceneExtractFromBundle(
  ctx: any,
  bundle: any,
  rawMats: any[],
  gpuMaterials: GPUSceneMaterialInput[],
  fallbackDraws: GPUSceneFallbackDraws
): GPUSceneExtractedBundle | null {
  if (!bundle || !Array.isArray(bundle.meshObjects)) return null;
  if (!bundle.worldMeshPositions) return gpuSceneCollectInlineMeshes(ctx, bundle.meshObjects, rawMats, gpuMaterials, fallbackDraws);
  const pooled: any[] = [], inline: any[] = [];
  for (let i = 0; i < bundle.meshObjects.length; i++) gpuScenePushBundleObject(ctx, bundle, bundle.meshObjects[i], rawMats, fallbackDraws, pooled, inline);
  const meshes = pooled.concat(inline);
  return meshes.length > 0 ? gpuSceneExtractFromMeshes(ctx, meshes, rawMats, gpuMaterials, fallbackDraws) : null;
}

function gpuSceneDeterminantSign(m: ArrayLike<number> | undefined): number {
  return m ? Math.sign(m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) +
    m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!)) : 1;
}

// The raster passes cull back faces, assume counterclockwise front faces and
// draw fixed positions without vertex colors. Everything else stays in the forward pass.
function gpuSceneMeshRequiresForwardDraw(mesh: any, material: any): boolean {
  return Boolean(mesh.nonIndexed || mesh.skinned || mesh.skin || mesh._gosxWGPUElioSkinOutputBuffer ||
    mesh.morphTargets || mesh.computedMorph || mesh.vertices?.dynamic || mesh._crowdBatch || mesh._crowdSkin ||
    mesh.cutaway || mesh.cut || mesh.wind || mesh.colors || mesh.vertices?.colors || mesh.texture || mesh.overlay || mesh.depthWrite === false ||
    mesh.doubleSided || mesh.kind === "sprite" || material?.doubleSided || material?.kind === "sprite" ||
    gpuSceneDeterminantSign(mesh.modelMatrix || mesh.model) < 0);
}

function gpuSceneFilterMeshEntry(
  mesh: any,
  rawMats: any[],
  fallbackDraws: GPUSceneFallbackDraws
): { mesh: any; matId: number; indices: ArrayLike<number> } | null {
  if (!mesh || mesh.visible === false) return null;
  const source = mesh._gosxVisSource || mesh;
  const matId = Math.max(0, (mesh.materialId ?? mesh.materialIndex ?? 0) | 0);
  const material = mesh.material || rawMats[matId];
  const matKind = gpuSceneClassifyDrawMaterial(mesh, material);
  if (matKind !== "opaque") {
    gpuScenePushFallback(fallbackDraws, matKind, source);
    return null;
  }
  const geomObj = mesh.meshGeometry || (mesh.vertices && !Array.isArray(mesh.vertices) && !ArrayBuffer.isView(mesh.vertices) ? mesh.vertices : null) || mesh.geometry || null;
  const p = mesh.positions || (geomObj && geomObj.positions) || ((Array.isArray(mesh.vertices) || ArrayBuffer.isView(mesh.vertices)) ? mesh.vertices : null);
  const rawIdx = mesh.indices || (geomObj && geomObj.indices);
  const topologyOk = !mesh.topology || mesh.topology === "triangle-list";
  if (!p || p.length < 9 || !topologyOk || gpuSceneMeshRequiresForwardDraw(mesh, material)) {
    gpuScenePushFallback(fallbackDraws, "nonIndexed", source);
    return null;
  }
  const idx = (rawIdx && rawIdx.length >= 3) ? rawIdx : gpuSceneSequentialIndices(Math.floor(p.length / 3));
  if (!idx || idx.length < 3) {
    gpuScenePushFallback(fallbackDraws, "nonIndexed", source);
    return null;
  }
  const normalizedMesh = p === mesh.positions && idx === mesh.indices
    ? mesh
    : {
      ...mesh,
      positions: p,
      normals: mesh.normals || (geomObj && geomObj.normals),
      uvs: mesh.uvs || (geomObj && geomObj.uvs),
      tangents: mesh.tangents || (geomObj && geomObj.tangents),
      indices: idx,
    };
  return { mesh: normalizedMesh, matId, indices: idx };
}

function gpuSceneExtractFromMeshes(
  ctx: any,
  meshes: any[],
  rawMats: any[],
  gpuMaterials: GPUSceneMaterialInput[],
  fallbackDraws: GPUSceneFallbackDraws
): GPUSceneExtractedBundle | null {
  const owner: object = ctx.owner || ctx.controller || gpuSceneDefaultOwner;
  let state = gpuSceneGeometryCache.get(owner);
  if (!state) gpuSceneGeometryCache.set(owner, state = { meshes: new Map(), resident: new Map(), pool: null, revision: 0 });

  // A mesh too large for the pool's bindings stays forward by itself.
  const device = ctx.device || ctx.resources?.device;
  const byteLimit = Math.min(device?.limits?.maxStorageBufferBindingSize || 134217728, device?.limits?.maxBufferSize || 268435456);
  let vertexBytes = 0, indexCount = 0;
  const keys = new Set<unknown>();
  const eligible: Array<{ mesh: any; matId: number; built: GPUSceneBuiltMesh }> = [];
  const frame: GPUSceneBuiltMesh[] = [];
  for (let i = 0; i < meshes.length; i++) {
    const ok = gpuSceneFilterMeshEntry(meshes[i], rawMats, fallbackDraws);
    if (!ok) continue;
    const mesh = ok.mesh;
    // Retained meshes that share immutable vertices share their meshlets too.
    const shared = mesh.vertices && mesh.vertices.immutable === true && mesh._gosxVisToken === undefined;
    let key: unknown = shared ? mesh.vertices : mesh.id ?? i;
    while (!shared && keys.has(key)) key = String(key) + "#" + i;
    const firstUse = !keys.has(key);
    keys.add(key);
    const bytes = Math.floor(mesh.positions.length / 3) * 32;
    if (firstUse && (vertexBytes + bytes > byteLimit || (indexCount + ok.indices.length) * 4 > byteLimit)) {
      keys.delete(key);
      gpuScenePushFallback(fallbackDraws, "nonIndexed", mesh._gosxVisSource || mesh);
      gpuSceneWarnOnce("too-large", "Scene3D visibility buffer: mesh " + (mesh.id ?? i) + " does not fit a " + byteLimit + " byte buffer; the forward pass draws it.");
      continue;
    }
    const built = firstUse ? gpuSceneBuiltMesh(ctx, state, key, mesh, ok.indices) : state.meshes.get(key)!;
    if (firstUse) { vertexBytes += bytes; indexCount += ok.indices.length; frame.push(built); }
    eligible.push({ mesh, matId: ok.matId, built });
  }
  if (eligible.length === 0) return null;
  for (const [key, built] of state.meshes) if (!keys.has(key) && !state.resident.has(built)) state.meshes.delete(key);

  const pool = gpuSceneGeometryPool(ctx, state, frame);
  const instances: GPUSceneInstanceInput[] = [];
  for (const { mesh, matId, built } of eligible) {
    const first = state.resident.get(built)!;
    // Local meshlet ids have 14 bits, so a large mesh takes several instances.
    for (let at = 0; at < built.meshlets.length; at += 0x3fff) {
      instances.push({
        model: mesh.model || mesh.modelMatrix || GPU_SCENE_IDENTITY_MAT4,
        boundsCenter: built.boundsCenter, boundsRadius: built.boundsRadius,
        firstMeshlet: first + at, meshletCount: Math.min(0x3fff, built.meshlets.length - at),
        materialId: matId, flags: gpuSceneInstanceFlags(mesh),
      });
    }
  }
  fallbackDraws.opaqueVisCount = instances.length;
  fallbackDraws.coveredDraws = eligible.map(({ mesh }) => mesh._gosxVisSource || mesh);
  return {
    uploadInput: {
      vertexPool: pool.vertexPool, indexPool: pool.indexPool, meshlets: pool.meshlets, instances, materials: gpuMaterials,
      geometryHash: pool.geometryHash,
      geometryDirty: ctx.geometryDirty, instancesDirty: ctx.instancesDirty, materialsDirty: ctx.materialsDirty,
    },
    fallbackDraws,
    geometryHash: pool.geometryHash,
  };
}

const gpuSceneWarned = new Set<string>();
function gpuSceneWarnOnce(code: string, message: string): void {
  if (gpuSceneWarned.has(code)) return;
  gpuSceneWarned.add(code);
  console.warn(message);
}

function gpuSceneExtractSceneForVisBuffer(ctx: any): GPUSceneExtractedBundle {
  const fallbackDraws: GPUSceneFallbackDraws = { alpha: [], additive: [], selena: [], nonIndexed: [], all: [], hasFallback: false, opaqueVisCount: 0 };
  if (!ctx) return { uploadInput: null, fallbackDraws, geometryHash: "empty" };
  if (ctx.uploadInput && ctx.uploadInput.vertexPool && ctx.uploadInput.indexPool && ctx.uploadInput.meshlets) {
    fallbackDraws.opaqueVisCount = Array.isArray(ctx.uploadInput.instances) ? ctx.uploadInput.instances.length : 0;
    return { uploadInput: ctx.uploadInput, fallbackDraws, geometryHash: gpuSceneExplicitHash(ctx.uploadInput.geometryHash) ?? gpuSceneExplicitHash(ctx.geometryHash) ?? "prepacked" };
  }
  const bundle = ctx.bundle || ctx.scene || ctx;
  const rawMats: any[] = Array.isArray(ctx.materials) ? ctx.materials : (Array.isArray(bundle.materials) ? bundle.materials : []);
  const gpuMaterials = rawMats.length > 0 ? rawMats.map(gpuSceneToMaterial) : [{}];
  gpuSceneCollectContextFallbacks(ctx, bundle, fallbackDraws);

  const fromBundle = gpuSceneExtractFromBundle(ctx, bundle, rawMats, gpuMaterials, fallbackDraws);
  if (fromBundle) return fromBundle;
  const meshes: any[] | null = Array.isArray(ctx.meshes) ? ctx.meshes : (Array.isArray(bundle.meshes) ? bundle.meshes : null);
  if (meshes && meshes.length > 0) {
    const fromMeshes = gpuSceneExtractFromMeshes(ctx, meshes, rawMats, gpuMaterials, fallbackDraws);
    if (fromMeshes) return fromMeshes;
  }
  return { uploadInput: null, fallbackDraws, geometryHash: "empty" };
}

function gpuSceneDisposeAll(ownerOrDevice?: any): void {
  const key = gpuSceneResolveOwner(ownerOrDevice, ownerOrDevice);
  if (key && typeof key === "object") {
    const h = gpuSceneActiveHostsByOwner.get(key);
    if (h) {
      h.dispose();
      gpuSceneActiveHostsByOwner.delete(key);
    }
    return;
  }
  for (const h of Array.from(gpuSceneAllActiveHosts)) h.dispose();
  gpuSceneAllActiveHosts.clear();
}

// GSD1 is emitted by assetpipe/meshlet.WriteDAG, GSD3 by WriteHierarchy. The
// full asset stays resident. Every frame changes only the projected error
// threshold.
const gpuSceneDAGMaxBytes = 256 * 1024 * 1024;
let gpuSceneDAGRevision = 0;

function gpuSceneDAGLayout(bytes: Uint8Array, limits?: any) {
  if (bytes.byteLength < 16) throw new Error("Truncated meshlet header");
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (d.getUint32(0, true) !== 0x31445347) throw new Error("Expected a GSD1 meshlet hierarchy");
  const vertices = d.getUint32(4, true), indices = d.getUint32(8, true), clusters = d.getUint32(12, true);
  const indexStart = 16 + vertices * 32, clusterStart = indexStart + indices * 4;
  const size = clusterStart + clusters * 48;
  const max = Math.min(limits?.maxStorageBufferBindingSize || 134217728, limits?.maxBufferSize || 268435456);
  if (!vertices || !clusters || !indices || indices % 3 || size > gpuSceneDAGMaxBytes ||
      Math.max(vertices * 32, indices * 4, clusters * 48) > max ||
      clusters > (limits?.maxComputeWorkgroupsPerDimension || 65535) * 64) {
    throw new Error("Unsupported meshlet buffer dimensions");
  }
  return { d, vertices, indices, clusters, indexStart, clusterStart, size };
}

function gpuSceneDAGBounds(view: DataView, start: number, count: number, indices: number, materials: number) {
  let next = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const at = start + i * 48;
    const x = view.getFloat32(at, true), y = view.getFloat32(at + 4, true), z = view.getFloat32(at + 8, true);
    const r = view.getFloat32(at + 12, true), first = view.getUint32(at + 24, true);
    const triangles = view.getUint16(at + 28, true), vertices = view.getUint16(at + 30, true);
    const error = view.getFloat32(at + 32, true), parent = view.getFloat32(at + 36, true);
    if (!Number.isFinite(x + y + z + r) || r < 0 || first !== next || !triangles || triangles > 124 ||
        !vertices || vertices > 64 || !(error >= 0 && error < parent && Number.isFinite(parent))) throw new Error("Invalid meshlet descriptor " + i);
    const material = view.getUint32(at + 40, true);
    if (material >= materials) throw new Error("A meshlet's material " + material + " is missing: the scene has " + materials);
    next += 3 * triangles;
    minX = Math.min(minX, x - r); minY = Math.min(minY, y - r); minZ = Math.min(minZ, z - r);
    maxX = Math.max(maxX, x + r); maxY = Math.max(maxY, y + r); maxZ = Math.max(maxZ, z + r);
  }
  if (next !== indices) throw new Error("Meshlet index range mismatch");
  const center: [number, number, number] = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  return { boundsCenter: center, boundsRadius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5 };
}

function gpuSceneDecodeDAG(src: ArrayBuffer | Uint8Array, materials: GPUSceneMaterialInput[] = [{}], limits?: any): GPUSceneUploadInput {
  const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
  if (gpuSceneIsHierarchy(bytes)) {
    const reader = gpuSceneHierarchyReader(materials, { limits });
    reader.push(bytes);
    reader.end();
    return reader.input;
  }
  const { d, vertices, indices, clusters, indexStart, clusterStart, size } = gpuSceneDAGLayout(bytes, limits);
  if (bytes.byteLength !== size) throw new Error("Meshlet asset length mismatch");
  for (let i = 16; i < indexStart; i += 32) {
    if (!Number.isFinite(d.getFloat32(i, true) + d.getFloat32(i + 4, true) + d.getFloat32(i + 8, true)))
      throw new Error("Non-finite meshlet position");
  }
  for (let offset = indexStart; offset < clusterStart; offset += 4) {
    if (d.getUint32(offset, true) >= vertices) throw new Error("Invalid meshlet vertex index");
  }
  return { ...gpuSceneDAGInput(bytes.subarray(clusterStart), clusters, indices, materials),
    vertexPool: bytes.subarray(16, indexStart), indexPool: bytes.subarray(indexStart, clusterStart) };
}

// The upload for an asset's clusters. A hierarchy finds the clusters itself, so
// its instances list none.
function gpuSceneDAGInput(meshlets: Uint8Array, clusters: number, indices: number, materials: GPUSceneMaterialInput[], hierarchy = false): GPUSceneUploadInput {
  const bounds = gpuSceneDAGBounds(new DataView(meshlets.buffer, meshlets.byteOffset, meshlets.byteLength), 0, clusters, indices, materials.length);
  const model = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const instances: GPUSceneInstanceInput[] = [];
  // Local cluster IDs have 14 bits. Keep a common sphere for the entire
  // hierarchy so adjacent sections always choose the same cut.
  for (let first = 0; first < clusters; first += 0x3fff) instances.push({
    ...bounds, model, firstMeshlet: first, meshletCount: hierarchy ? 0 : Math.min(clusters - first, 0x3fff), materialId: 0,
    rootNode: hierarchy && first === 0 ? 1 : 0,
  });
  return { vertexPool: new Uint8Array(0), indexPool: new Uint8Array(0), meshlets, meshletCount: clusters, instances, materials,
    geometryHash: "gsd1-" + (++gpuSceneDAGRevision) };
}

function gpuSceneHierarchyAPI(): any {
  const api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  if (!api?.HierarchyReader) throw new Error("Cluster hierarchies need cluster-pages-wgpu.mts");
  return api;
}

// GSD3 starts with its name.
function gpuSceneIsHierarchy(bytes: Uint8Array): boolean {
  return bytes[0] === 0x47 && bytes[1] === 0x53 && bytes[2] === 0x44 && bytes[3] === 0x33;
}

function gpuSceneHierarchyReader(materials: GPUSceneMaterialInput[], options: any): any {
  const { HierarchyReader } = gpuSceneHierarchyAPI();
  return new HierarchyReader(options, (meshlets: Uint8Array, clusters: number, indices: number) =>
    gpuSceneDAGInput(meshlets, clusters, indices, materials, true));
}

// The column-major matrix for placement i of scene.VisBufferPlacements: seven
// numbers each, for position, XYZ rotation and scale.
function gpuScenePlacementMatrix(placements: ArrayLike<number>, i: number): Float32Array {
  const [x, y, z, rx, ry, rz, s] = Array.from({ length: 7 }, (_, k) => Number(placements[i * 7 + k])) as [number, number, number, number, number, number, number];
  const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
  return new Float32Array([
    cz * cy * s, sz * cy * s, -sy * s, 0,
    (cz * sy * sx - sz * cx) * s, (sz * sy * sx + cz * cx) * s, cy * sx * s, 0,
    (cz * sy * cx + sz * sx) * s, (sz * sy * cx - cz * sx) * s, cy * cx * s, 0,
    x, y, z, 1,
  ]);
}

// Repeats an asset's instances for each placement, if it has any.
function gpuScenePlaceInstances(input: GPUSceneUploadInput, placements?: ArrayLike<number>, receiveShadow = false): GPUSceneUploadInput {
  const flags = gpuSceneInstanceFlags({ receiveShadow });
  if (!placements) return { ...input, instances: input.instances.map((inst) => ({ ...inst, flags })), instancesHash: "placed-" + (++gpuSceneDAGRevision) };
  const wanted = Math.floor(placements.length / 7);
  const count = Math.min(wanted, Math.floor(0x3ffff / input.instances.length));
  if (count < wanted) gpuSceneWarnOnce("placements", "Scene3D draws " + count + " of " + wanted + " meshlet placements: there is no room for more");
  const instances: GPUSceneInstanceInput[] = [];
  for (let i = 0; i < count; i++) {
    const model = gpuScenePlacementMatrix(placements, i);
    for (const inst of input.instances) instances.push({ ...inst, model, flags });
  }
  return { ...input, instances, instancesHash: "placed-" + (++gpuSceneDAGRevision) };
}

// The asset with the values that the materials of the palette have now. It stays
// the same object while they do, and keeps its geometry and instances anyway.
// last are the materials that it had until now. What a shorter list lacks stays
// as it was there, because clusters may name it. Unless the scene has named the
// materials for the asset, a shorter palette has lost some of the scene's
// objects, so its numbers may mean others and nothing changes.
function gpuSceneRepaintDAG(input: GPUSceneUploadInput, palette?: any[], named = false, last = input.materials): GPUSceneUploadInput {
  const keep = !palette || !named && palette.length < last.length;
  const materials = keep ? last : [...palette.map(gpuSceneToMaterial), ...last.slice(palette.length)];
  return gpuSceneHashMaterials(materials) === gpuSceneHashMaterials(input.materials) ? input : { ...input, materials };
}

// Allocate the exact uncompressed payload once, as soon as the header has
// arrived. The transfer may be compressed or have no Content-Length header.
// onPage gets a hierarchy asset each time that more of it can be drawn.
async function gpuSceneFetchDAG(path: string, materialInputs: any[] | undefined, limits: any, signal: AbortSignal, onPage?: (input: GPUSceneUploadInput) => void, cacheBytes?: number): Promise<GPUSceneUploadInput> {
  const url = new URL(path, window.location.href);
  if (url.origin !== window.location.origin || !/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new Error("Meshlet assets require a same-origin HTTP URL");
  const response = await fetch(url, { signal, mode: "same-origin", redirect: "error" });
  if (!response.ok || !response.body) throw new Error("Meshlet request failed " + response.status);
  const reader = response.body.getReader();
  const materials: GPUSceneMaterialInput[] = materialInputs ? materialInputs.map(gpuSceneToMaterial) : [{}];
  // The longest header. No valid asset is shorter.
  let bytes = new Uint8Array(48), pos = 0, complete = false, paged: any = null;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let at = 0;
      if (pos < 48) {
        at = Math.min(48 - pos, value.length);
        bytes.set(value.subarray(0, at), pos);
        pos += at;
        if (pos < 48) continue;
        if (gpuSceneIsHierarchy(bytes)) {
          paged = gpuSceneHierarchyReader(materials, { limits, cacheBytes, ranges: gpuSceneHierarchyAPI().rangeReader(url, response) });
          paged.push(bytes);
        } else {
          const payload = new Uint8Array(gpuSceneDAGLayout(bytes, limits).size);
          payload.set(bytes);
          bytes = payload;
        }
      }
      if (paged) {
        if (paged.push(value.subarray(at))) onPage?.(paged.input);
        // The rest stays on the server until the picture needs it.
        if (paged.stopped) return paged.input;
        continue;
      }
      if (pos + value.length - at > bytes.length) throw new Error("Excess meshlet data");
      bytes.set(value.subarray(at), pos);
      pos += value.length - at;
    }
    complete = true;
    if (paged) {
      paged.end();
      return paged.input;
    }
    if (pos !== bytes.length) throw new Error("Truncated meshlet asset");
    return gpuSceneDecodeDAG(bytes, materials, limits);
  } finally {
    if (paged?.input) paged.input.hierarchy.arriving = false;
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const GPU_DAG_FORMAT_VERSION = 2;
const GPU_DAG_HEADER_BYTES = 32;
const GPU_DAG_PAGE_STRIDE_BYTES = 32;
const GPU_DAG_NODE_STRIDE_BYTES = 64;
const GPU_DAG_INVALID_INDEX = 0xffffffff;
const GPU_DAG_FLAG_RESIDENT = 1;
const GPU_DAG_FLAG_ROOT = 2;
const GPU_DAG_FLAG_LEAF = 4;
const GPU_DAG_HEADER_FLAG_HAS_RESIDENCY = 1;

interface GPUSceneDAGNodeInput {
  boundsCenter: [number, number, number];
  boundsRadius: number;
  parentBoundsCenter?: [number, number, number];
  parentBoundsRadius?: number;
  lodError: number;
  parentError: number;
  firstChild: number;
  childCount: number;
  pageIndex: number;
  fallbackNode: number;
  meshletIndex: number;
  level: number;
  resident: boolean;
  isRoot?: boolean;
  isLeaf?: boolean;
}

interface GPUSceneHiZProjectionResult {
  visible: boolean;
  reason: "visible" | "behind-camera" | "near-plane-straddle" | "offscreen" | "subpixel" | "occluded";
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  minZ: number;
  maxZ: number;
  extent: number;
  mip: number;
  tx0: number;
  tx1: number;
  ty0: number;
  ty1: number;
}

interface GPUSceneDAGCutResult {
  selected: number[];
  fallbackParents: number[];
  skippedNonResident: number[];
}

function gpuScenePackDAGNodes(
  nodes: GPUSceneDAGNodeInput[],
  childIDs: Uint32Array | number[] = []
): { data: Uint8Array; childData: Uint8Array; nodeCount: number; childIDCount: number } {
  const nodeBytes = new Uint8Array(nodes.length * GPU_DAG_NODE_STRIDE_BYTES);
  const dv = new DataView(nodeBytes.buffer);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const off = i * GPU_DAG_NODE_STRIDE_BYTES;
    const pb = n.parentBoundsCenter ?? n.boundsCenter;
    const pr = (n.parentBoundsRadius !== undefined && n.parentBoundsRadius > 0) ? n.parentBoundsRadius : n.boundsRadius;
    const flags = (n.resident ? GPU_DAG_FLAG_RESIDENT : 0) |
      (n.isRoot ? GPU_DAG_FLAG_ROOT : 0) |
      (n.isLeaf || n.childCount === 0 ? GPU_DAG_FLAG_LEAF : 0);
    dv.setFloat32(off + 0, n.boundsCenter[0], true);
    dv.setFloat32(off + 4, n.boundsCenter[1], true);
    dv.setFloat32(off + 8, n.boundsCenter[2], true);
    dv.setFloat32(off + 12, n.boundsRadius, true);
    dv.setFloat32(off + 16, pb[0], true);
    dv.setFloat32(off + 20, pb[1], true);
    dv.setFloat32(off + 24, pb[2], true);
    dv.setFloat32(off + 28, pr, true);
    dv.setFloat32(off + 32, n.lodError, true);
    dv.setFloat32(off + 36, n.parentError, true);
    dv.setUint32(off + 40, n.firstChild >>> 0, true);
    dv.setUint32(off + 44, n.childCount >>> 0, true);
    dv.setUint32(off + 48, n.pageIndex >>> 0, true);
    dv.setUint32(off + 52, n.fallbackNode >>> 0, true);
    dv.setUint32(off + 56, n.meshletIndex >>> 0, true);
    dv.setUint32(off + 60, ((n.level & 0xffff) | (flags << 16)) >>> 0, true);
  }
  const childCount = childIDs.length;
  const childBytes = new Uint8Array(childCount * 4);
  const cv = new DataView(childBytes.buffer);
  for (let i = 0; i < childCount; i++) {
    cv.setUint32(i * 4, childIDs[i]! >>> 0, true);
  }
  return { data: nodeBytes, childData: childBytes, nodeCount: nodes.length, childIDCount: childCount };
}

function gpuSceneHashDAGInput(dagNodes: GPUSceneDAGNodeInput[] | Uint8Array, dagChildIDs?: Uint32Array | number[]): string {
  if (dagNodes instanceof Uint8Array) {
    const childBytes = dagChildIDs instanceof Uint32Array
      ? new Uint8Array(dagChildIDs.buffer, dagChildIDs.byteOffset, dagChildIDs.byteLength)
      : dagChildIDs && dagChildIDs.length > 0
        ? new Uint8Array(new Uint32Array(dagChildIDs).buffer)
        : new Uint8Array(0);
    return "b:" + gpuSceneFnv1aBytes(dagNodes) + ":" + gpuSceneFnv1aBytes(childBytes);
  }
  const packed = gpuScenePackDAGNodes(dagNodes, dagChildIDs || []);
  return "n:" + gpuSceneFnv1aBytes(packed.data) + ":" + gpuSceneFnv1aBytes(packed.childData);
}

function gpuSceneAttachDAGToInstancesMaterials(
  packedIM: { data: Uint8Array; instanceVec4Offset: number; materialVec4Offset: number; dispatchVec4Offset: number; totalClusterDraws: number },
  input: GPUSceneUploadInput
): { data: Uint8Array; instanceVec4Offset: number; materialVec4Offset: number; dispatchVec4Offset: number; totalClusterDraws: number; dagVec4Offset?: number; dagNodeCount?: number } {
  if (!input.dagNodes) return packedIM;
  let nodeBytes: Uint8Array;
  let childBytes: Uint8Array;
  let nodeCount: number;
  if (input.dagNodes instanceof Uint8Array) {
    nodeBytes = input.dagNodes;
    nodeCount = Math.floor(nodeBytes.byteLength / GPU_DAG_NODE_STRIDE_BYTES);
    const cSrc = input.dagChildIDs;
    childBytes = cSrc instanceof Uint32Array
      ? new Uint8Array(cSrc.buffer, cSrc.byteOffset, cSrc.byteLength)
      : cSrc && cSrc.length > 0 ? new Uint8Array(new Uint32Array(cSrc).buffer) : new Uint8Array(0);
  } else {
    const packed = gpuScenePackDAGNodes(input.dagNodes, input.dagChildIDs || []);
    nodeBytes = packed.data;
    childBytes = packed.childData;
    nodeCount = packed.nodeCount;
  }
  if (nodeCount === 0 || nodeBytes.byteLength !== nodeCount * GPU_DAG_NODE_STRIDE_BYTES) {
    return packedIM;
  }
  const dagVec4Offset = Math.ceil(packedIM.data.byteLength / 16);
  const childVec4Count = Math.ceil(childBytes.byteLength / 16);
  const out = new Uint8Array((dagVec4Offset + nodeCount * 4 + childVec4Count) * 16);
  out.set(packedIM.data, 0);
  out.set(nodeBytes, dagVec4Offset * 16);
  if (childBytes.byteLength > 0) {
    out.set(childBytes, (dagVec4Offset + nodeCount * 4) * 16);
  }
  const dv = new DataView(out.buffer);
  dv.setUint32(24, dagVec4Offset >>> 0, true);
  dv.setUint32(28, nodeCount >>> 0, true);
  return { ...packedIM, data: out, dagVec4Offset, dagNodeCount: nodeCount };
}

function gpuSceneDecodeDAGV2(src: ArrayBuffer | Uint8Array, materials: GPUSceneMaterialInput[] = [{}], limits?: any): GPUSceneUploadInput & {
  dagVersion: number;
  dagFlags: number;
  dagPages: Uint8Array;
  dagPageCount: number;
  dagNodes: Uint8Array;
  dagNodeCount: number;
  dagChildIDs: Uint32Array;
  dagChildIDCount: number;
} {
  const bytes = src instanceof Uint8Array ? src : new Uint8Array(src);
  if (bytes.byteLength < GPU_DAG_HEADER_BYTES) throw new Error("Truncated GSD2 header");
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (d.getUint32(0, true) !== 0x32445347) throw new Error("Expected a GSD2 meshlet hierarchy");
  const version = d.getUint32(4, true);
  if (version !== GPU_DAG_FORMAT_VERSION) throw new Error("Unsupported GSD2 version " + version);
  const vertices = d.getUint32(8, true);
  const indices = d.getUint32(12, true);
  const clusters = d.getUint32(16, true);
  const pageCount = d.getUint32(20, true);
  const childIDCount = d.getUint32(24, true);
  const flags = d.getUint32(28, true);
  const indexStart = GPU_DAG_HEADER_BYTES + vertices * 32;
  const clusterStart = indexStart + indices * 4;
  const pageStart = clusterStart + clusters * 48;
  const nodeStart = pageStart + pageCount * GPU_DAG_PAGE_STRIDE_BYTES;
  const childStart = nodeStart + clusters * GPU_DAG_NODE_STRIDE_BYTES;
  const totalSize = childStart + childIDCount * 4;
  const max = Math.min(limits?.maxStorageBufferBindingSize || 134217728, limits?.maxBufferSize || 268435456);
  if (!vertices || !clusters || !indices || indices % 3 || !pageCount || totalSize > gpuSceneDAGMaxBytes ||
      Math.max(vertices * 32, indices * 4, clusters * 48, clusters * GPU_DAG_NODE_STRIDE_BYTES) > max ||
      clusters > (limits?.maxComputeWorkgroupsPerDimension || 65535) * 64) {
    throw new Error("Unsupported GSD2 buffer dimensions");
  }
  if (bytes.byteLength !== totalSize) throw new Error("GSD2 asset length mismatch");
  const bounds = gpuSceneDAGBounds(d, clusterStart, clusters, indices, materials.length);
  for (let i = 0; i < clusters; i++) {
    const at = nodeStart + i * GPU_DAG_NODE_STRIDE_BYTES;
    const lodErr = d.getFloat32(at + 32, true);
    const parentErr = d.getFloat32(at + 36, true);
    const firstChild = d.getUint32(at + 40, true);
    const childCount = d.getUint32(at + 44, true);
    const pageIdx = d.getUint32(at + 48, true);
    const fbNode = d.getUint32(at + 52, true);
    if (!(lodErr >= 0 && lodErr < parentErr && Number.isFinite(parentErr)) ||
        firstChild + childCount > childIDCount || pageIdx >= pageCount ||
        (fbNode !== GPU_DAG_INVALID_INDEX && fbNode >= clusters)) {
      throw new Error("Invalid GSD2 node record " + i);
    }
  }
  const childIDs = new Uint32Array(childIDCount);
  for (let i = 0; i < childIDCount; i++) {
    const cid = d.getUint32(childStart + i * 4, true);
    if (cid >= clusters) throw new Error("Invalid GSD2 child reference " + cid);
    childIDs[i] = cid;
  }
  const model = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const instances: GPUSceneInstanceInput[] = [];
  for (let first = 0; first < clusters; first += 0x3fff) {
    instances.push({ ...bounds, model, firstMeshlet: first, meshletCount: Math.min(clusters - first, 0x3fff), materialId: 0 });
  }
  const dagNodes = bytes.subarray(nodeStart, childStart);
  return {
    vertexPool: bytes.subarray(GPU_DAG_HEADER_BYTES, indexStart),
    indexPool: bytes.subarray(indexStart, clusterStart),
    meshlets: bytes.subarray(clusterStart, pageStart),
    meshletCount: clusters,
    instances,
    materials,
    geometryHash: "gsd2-" + (++gpuSceneDAGRevision),
    dagVersion: version,
    dagFlags: flags,
    dagPages: bytes.subarray(pageStart, nodeStart),
    dagPageCount: pageCount,
    dagNodes,
    dagNodeCount: clusters,
    dagChildIDs: childIDs,
    dagChildIDCount: childIDCount,
  };
}

function gpuSceneComputeScreenSpaceErrorThreshold(
  viewProj: ArrayLike<number>,
  sphereCenter: [number, number, number],
  sphereRadius: number,
  modelScale: number,
  lodErrorPixels: number,
  viewportWidth: number,
  viewportHeight: number
): number {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  if (!(lodErrorPixels > 0) || !Number.isFinite(lodErrorPixels)) return 0;
  const focal = 0.5 * Math.max(
    w * Math.hypot(viewProj[0] || 0, viewProj[4] || 0, viewProj[8] || 0),
    h * Math.hypot(viewProj[1] || 0, viewProj[5] || 0, viewProj[9] || 0)
  );
  if (!(focal > 0)) return 0;
  const s = Math.max(1e-8, modelScale);
  const clipW = (viewProj[3] || 0) * sphereCenter[0] + (viewProj[7] || 0) * sphereCenter[1] + (viewProj[11] || 0) * sphereCenter[2] + (viewProj[15] || 0);
  const wSlope = Math.hypot(viewProj[3] || 0, viewProj[7] || 0, viewProj[11] || 0);
  const front = Math.max(0, clipW - wSlope * Math.max(0, sphereRadius) * s);
  return (lodErrorPixels / focal) * front / s;
}

function gpuSceneHostSelectDAGCut(st: any, errThresh: number | null, revision?: string | number): GPUSceneDAGCutResult | null {
  const input = st.dagInput as GPUSceneUploadInput | null;
  if (!input || !input.dagNodes || !st.instancesMaterialsBuf) return null;
  if (errThresh !== null && !Number.isFinite(errThresh)) return null;
  st.activeDAGThreshold = errThresh;
  const rev = revision === undefined ? st.dagRevision : String(revision);
  const cacheKey = errThresh === null ? String(rev) + "|all" : String(rev) + "|" + errThresh;
  let cut: GPUSceneDAGCutResult | null = null;
  if (errThresh !== null) {
    if (cacheKey === st.dagCutCacheKey && st.dagCutCache) st.dagCutCacheHits++;
    else { cut = gpuSceneSelectDAGCut(input.dagNodes, input.dagChildIDs || [], errThresh); st.dagCutCacheKey = cacheKey; st.dagCutCache = cut; }
    if (!cut) cut = st.dagCutCache;
  }
  const selected = cut ? new Set(cut.selected) : null;
  const words: number[] = [];
  for (let i = 0; i < input.instances.length; i++) {
    const inst = input.instances[i]!;
    for (let local = 0; local < Math.max(0, inst.meshletCount | 0); local++) {
      if (!selected || selected.has((inst.firstMeshlet | 0) + local)) words.push(((i << 14) | (local & st.GPU_MAX_MESHLETS_PER_INSTANCE)) >>> 0);
    }
  }
  const dispatchKey = String(rev) + "|" + words.join(",");
  if (dispatchKey !== st.activeDAGDispatchKey) {
    const device = gpuSceneResolveDevice(st);
    if (device?.queue?.writeBuffer) {
      device.queue.writeBuffer(st.instancesMaterialsBuf, 20, new Uint32Array([words.length]));
      if (words.length) device.queue.writeBuffer(st.instancesMaterialsBuf, st.dispatchVec4Offset * 16, new Uint32Array(words));
      const visibility = new Uint32Array(Math.max(1, Math.ceil(words.length / 32)));
      visibility.fill(0xffffffff);
      if (words.length & 31) visibility[visibility.length - 1] = (2 ** (words.length & 31) - 1) >>> 0;
      if (st.drawArgsAndVisBuf) device.queue.writeBuffer(st.drawArgsAndVisBuf, 16, visibility);
    }
    st.activeDAGDispatchKey = dispatchKey;
  }
  st.totalClusterDraws = words.length;
  st.activeDAGClusterCount = words.length;
  st.drawArgsU32Offset = st.DRAW_ARGS_HEADER_U32S + Math.max(1, Math.ceil(Math.max(1, words.length) / 32));
  return cut ? { selected: cut.selected.slice(), fallbackParents: cut.fallbackParents.slice(), skippedNonResident: cut.skippedNonResident.slice() } : null;
}

function gpuSceneSelectDAGCut(
  dagNodes: Uint8Array | GPUSceneDAGNodeInput[],
  dagChildIDs: Uint32Array | number[],
  errThresh: number
): GPUSceneDAGCutResult {
  const selected: number[] = [];
  const fallbackParents: number[] = [];
  const skippedNonResident: number[] = [];
  const bytes = dagNodes instanceof Uint8Array ? dagNodes : gpuScenePackDAGNodes(dagNodes, dagChildIDs).data;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / GPU_DAG_NODE_STRIDE_BYTES);
  const readResident = (id: number): boolean => {
    if (id < 0 || id >= count) return false;
    return (((dv.getUint32(id * GPU_DAG_NODE_STRIDE_BYTES + 60, true) >>> 16) & GPU_DAG_FLAG_RESIDENT) !== 0);
  };
  const readLod = (id: number): number => dv.getFloat32(id * GPU_DAG_NODE_STRIDE_BYTES + 32, true);
  const readParentErr = (id: number): number => dv.getFloat32(id * GPU_DAG_NODE_STRIDE_BYTES + 36, true);
  const readFirstChild = (id: number): number => dv.getUint32(id * GPU_DAG_NODE_STRIDE_BYTES + 40, true);
  const readChildCount = (id: number): number => dv.getUint32(id * GPU_DAG_NODE_STRIDE_BYTES + 44, true);
  const readFallback = (id: number): number => dv.getUint32(id * GPU_DAG_NODE_STRIDE_BYTES + 52, true);
  const hasMissingDirectChild = (id: number): boolean => {
    const cc = readChildCount(id);
    if (cc === 0) return false;
    const fc = readFirstChild(id);
    for (let i = 0; i < cc; i++) {
      const ci = fc + i;
      if (ci >= dagChildIDs.length) return true;
      if (!readResident(dagChildIDs[ci]!)) return true;
    }
    return false;
  };
  for (let id = 0; id < count; id++) {
    if (!readResident(id)) {
      skippedNonResident.push(id);
      continue;
    }
    const lodErr = readLod(id);
    const parentErr = readParentErr(id);
    const inCut = lodErr <= errThresh && errThresh < parentErr;
    const needsFallback = errThresh < lodErr && hasMissingDirectChild(id);
    if (!inCut && !needsFallback) continue;
    let coveredByAncestor = false;
    let ancId = readFallback(id);
    for (let step = 0; step < 16; step++) {
      if (ancId === GPU_DAG_INVALID_INDEX || ancId >= count) break;
      if (readResident(ancId) && errThresh < readLod(ancId) && hasMissingDirectChild(ancId)) {
        coveredByAncestor = true;
        break;
      }
      ancId = readFallback(ancId);
    }
    if (coveredByAncestor) continue;
    selected.push(id);
    if (needsFallback) fallbackParents.push(id);
  }
  return { selected, fallbackParents, skippedNonResident };
}

function gpuSceneDotClipRow(m: ArrayLike<number>, row: number, px: number, py: number, pz: number): number {
  return (m[row] || 0) * px + (m[row + 4] || 0) * py + (m[row + 8] || 0) * pz + (m[row + 12] || 0);
}

function gpuSceneProjectClipPoint(viewProj: ArrayLike<number>, px: number, py: number, pz: number): [number, number, number, number] {
  return [
    gpuSceneDotClipRow(viewProj, 0, px, py, pz),
    gpuSceneDotClipRow(viewProj, 1, px, py, pz),
    gpuSceneDotClipRow(viewProj, 2, px, py, pz),
    gpuSceneDotClipRow(viewProj, 3, px, py, pz),
  ];
}

function gpuSceneProjectSphereCorners(
  viewProj: ArrayLike<number>,
  center: [number, number, number],
  radius: number
): { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number; behindPlane: number; nearClip: number } {
  let minX = 1e30, maxX = -1e30, minY = 1e30, maxY = -1e30, minZ = 1e30, maxZ = -1e30;
  let behindPlane = 0, nearClip = 0;
  for (let c = 0; c < 8; c++) {
    const px = center[0] + ((c & 1) ? radius : -radius);
    const py = center[1] + ((c & 2) ? radius : -radius);
    const pz = center[2] + ((c & 4) ? radius : -radius);
    const [cx, cy, cz, cw] = gpuSceneProjectClipPoint(viewProj, px, py, pz);
    if (cw <= 0.0) { behindPlane++; continue; }
    if (cw <= 0.0001) { nearClip++; continue; }
    const invW = 1 / cw;
    const nx = cx * invW, ny = cy * invW, nz = cz * invW;
    minX = Math.min(minX, nx); maxX = Math.max(maxX, nx);
    minY = Math.min(minY, ny); maxY = Math.max(maxY, ny);
    minZ = Math.min(minZ, nz); maxZ = Math.max(maxZ, nz);
  }
  return { minX, maxX, minY, maxY, minZ, maxZ, behindPlane, nearClip };
}

function gpuSceneComputeHiZMipRect(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  extent: number,
  hizLevels: Array<{ w: number; h: number }>
): { mip: number; tx0: number; tx1: number; ty0: number; ty1: number } {
  if (hizLevels.length === 0) return { mip: 0, tx0: 0, tx1: 0, ty0: 0, ty1: 0 };
  const mip = Math.min(Math.floor(Math.max(Math.ceil(Math.log2(Math.max(extent, 1))) - 1, 0)), hizLevels.length - 1);
  const lv = hizLevels[Math.min(mip, 11)]!;
  const shift = mip + 1;
  const maxTx = Math.max(lv.w, 1) - 1;
  const maxTy = Math.max(lv.h, 1) - 1;
  return {
    mip,
    tx0: Math.min(Math.floor(x0) >>> shift, maxTx),
    tx1: Math.min(Math.floor(Math.max(x1 - 0.001, x0)) >>> shift, maxTx),
    ty0: Math.min(Math.floor(y0) >>> shift, maxTy),
    ty1: Math.min(Math.floor(Math.max(y1 - 0.001, y0)) >>> shift, maxTy),
  };
}

function gpuSceneProjectHiZSphereBounds(
  viewProj: ArrayLike<number>,
  center: [number, number, number],
  radius: number,
  viewportWidth: number,
  viewportHeight: number,
  hizLevels: Array<{ w: number; h: number }> = [],
  minScreenExtentPx = 0
): GPUSceneHiZProjectionResult {
  const empty = (visible: boolean, reason: GPUSceneHiZProjectionResult["reason"]): GPUSceneHiZProjectionResult => ({
    visible, reason, x0: 0, x1: 0, y0: 0, y1: 0, minZ: 0, maxZ: 0, extent: 0, mip: 0, tx0: 0, tx1: 0, ty0: 0, ty1: 0,
  });
  const b = gpuSceneProjectSphereCorners(viewProj, center, radius);
  if (b.behindPlane === 8) return empty(false, "behind-camera");
  if (b.behindPlane > 0 || b.nearClip > 0) return empty(true, "near-plane-straddle");
  if (b.maxX < -1 || b.minX > 1 || b.maxY < -1 || b.minY > 1 || b.minZ > 1 || b.maxZ < 0) return empty(false, "offscreen");
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const clampNdc = (v: number): number => Math.max(-1, Math.min(1, v));
  const x0 = Math.max(0, Math.min(w, (clampNdc(b.minX) * 0.5 + 0.5) * w));
  const x1 = Math.max(0, Math.min(w, (clampNdc(b.maxX) * 0.5 + 0.5) * w));
  const y0 = Math.max(0, Math.min(h, (0.5 - clampNdc(b.maxY) * 0.5) * h));
  const y1 = Math.max(0, Math.min(h, (0.5 - clampNdc(b.minY) * 0.5) * h));
  const extent = Math.max(x1 - x0, y1 - y0);
  const clampedMinZ = Math.max(0, b.minZ);
  const clampedMaxZ = Math.min(1, b.maxZ);
  if (minScreenExtentPx > 0 && extent < minScreenExtentPx) {
    return { visible: false, reason: "subpixel", x0, x1, y0, y1, minZ: clampedMinZ, maxZ: clampedMaxZ, extent, mip: 0, tx0: 0, tx1: 0, ty0: 0, ty1: 0 };
  }
  const rect = gpuSceneComputeHiZMipRect(x0, x1, y0, y1, extent, hizLevels);
  return { visible: true, reason: "visible", x0, x1, y0, y1, minZ: clampedMinZ, maxZ: clampedMaxZ, extent, ...rect };
}

Object.assign((window as any).__gosx_scene3d_gpu_scene_wgpu_api, {
  GPU_DAG_FORMAT_VERSION,
  GPU_DAG_HEADER_BYTES,
  GPU_DAG_PAGE_STRIDE_BYTES,
  GPU_DAG_NODE_STRIDE_BYTES,
  GPU_DAG_INVALID_INDEX,
  GPU_DAG_FLAG_RESIDENT,
  GPU_DAG_FLAG_ROOT,
  GPU_DAG_FLAG_LEAF,
  GPU_DAG_HEADER_FLAG_HAS_RESIDENCY,
  decodeDAG: gpuSceneDecodeDAG,
  decodeDAGV2: gpuSceneDecodeDAGV2,
  packGPUDAGNodes: gpuScenePackDAGNodes,
  selectGPUDAGCut: gpuSceneSelectDAGCut,
  computeScreenSpaceErrorThreshold: gpuSceneComputeScreenSpaceErrorThreshold,
  projectHiZSphereBounds: gpuSceneProjectHiZSphereBounds,
  fetchDAG: gpuSceneFetchDAG,
  emitWGSL: gpuSceneEmitWGSL,
  placeInstances: gpuScenePlaceInstances,
  repaintDAG: gpuSceneRepaintDAG,
  extractSceneForVisBuffer: gpuSceneExtractSceneForVisBuffer,
  dispose: gpuSceneDisposeAll,
});
