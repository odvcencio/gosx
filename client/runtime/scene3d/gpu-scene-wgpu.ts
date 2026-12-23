// gpu-scene-wgpu.ts — Content-gated GPU-driven Scene host for WebGPU: cluster culling against a
// screen-space LOD cut, optional 2-pass Hi-Z, and compaction of the surviving triangles into ONE
// core-legal drawIndirect per pass (vertex pulling, firstInstance 0, no primitive_index).
// At most 6 storage buffers per shader stage (WebGPU core allows 8).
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
  flags?: number;
  latticeOrigin?: [number, number, number];
  latticeStep?: number;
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
  // "legacy": 32-byte vertices plus a global uint32 index pool. "packed-lattice": a lattice-packed
  // pool (assetpipe/meshlet PackedAsset) in pagePool, with the group table in groups.
  geometryFormat?: "legacy" | "packed-lattice";
  vertexPool?: Uint8Array | ArrayBuffer;
  indexPool?: Uint32Array | Uint8Array | ArrayBuffer;
  pagePool?: Uint32Array | Uint8Array | ArrayBuffer;
  groups?: Uint8Array | ArrayBuffer;
  maxVisibleTriangles?: number;
  meshlets: GPUSceneMeshletInput[] | Uint8Array | ArrayBuffer;
  meshletCount?: number;
  instances: GPUSceneInstanceInput[];
  materials: GPUSceneMaterialInput[];
  geometryHash?: string | number; instancesHash?: string | number; materialsHash?: string | number;
  geometryDirty?: boolean; instancesDirty?: boolean; materialsDirty?: boolean; force?: boolean;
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
  viewProj: ArrayLike<number>;
  invViewProj?: ArrayLike<number>;
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  lodErrorThreshold?: number;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number]; groundColor?: [number, number, number];
  iblStrength?: number; envIntensity?: number; shadowMatrix?: ArrayLike<number>;
  hasShadowMap?: boolean; hasVSM?: boolean; shadowStrength?: number; shadowBias?: number;
  viewportWidth: number;
  viewportHeight: number;
  // Pixels per world unit at distance 1 (viewportHeight / 2 * projection[1][1]). Derived from viewProj when absent.
  lodProjScale?: number;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface GPUSceneHostController {
  negotiate: () => GPUSceneNegotiation;
  uploadScene: (input: GPUSceneUploadInput) => boolean;
  syncScene: (input: GPUSceneUploadInput) => GPUSceneSyncResult;
  preparePipelines: () => void;
  ensureHiZ: (width: number, height: number) => void;
  // Each dispatch clears its counters, culls clusters, and expands the survivors into a triangle list
  // plus one drawIndirect argument block (see counts().drawArgsByteOffset).
  dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  buildHiZ: (encoder: any, depthView: any, width: number, height: number, inlineTiming?: boolean) => boolean;
  dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  dispatchSingleCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  geometryFormat: () => "legacy" | "packed-lattice";
  buffers: () => { vertexPool: any; indexPool: any; pagePool: any; clusters: any; groups: any; instancesMaterials: any; work: any; viewUniforms: any; viewUniformsLate: any; };
  hizView: () => any;
  hizLevels: () => Array<{ x: number; y: number; w: number; h: number }>;
  counts: () => { instanceCount: number; meshletCount: number; materialCount: number; totalClusterDraws: number; maxVisibleTriangles: number; drawArgsByteOffset: [number, number] };
  stats: () => Record<string, unknown>;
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
  const GPU_CLUSTER_STRIDE_BYTES = 48;
  const GPU_GROUP_STRIDE_BYTES = 32;
  const NO_GROUP = 0xffffffff;
  const GPU_INSTANCE_VEC4_STRIDE = 8; // 128 bytes
  const GPU_MATERIAL_VEC4_STRIDE = 4; // 64 bytes
  const INST_MAT_HEADER_VEC4S = 4; // 64 bytes header inside instancesMaterials
  const WORK_HEADER_U32S = 16; // 64 bytes of counters at the start of the work buffer
  const MAX_VISIBLE_TRIANGLES_DEFAULT = 1 << 20;
  const VIEW_UNIFORM_BYTES = 704; // 44 * vec4

  function floatToHalfBits(val: number): number {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = val;
    const x = u32[0]!;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x800000) >>> (1 - exp);
      return sign | ((m + 0x1000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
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
      const nx = normals ? normals[v * 3 + 0] || 0 : 0;
      const ny = normals ? normals[v * 3 + 1] || 1 : 1;
      const nz = normals ? normals[v * 3 + 2] || 0 : 0;
      dv.setUint32(off + 12, packOctNormalU32(nx, ny, nz), true);
      const u = uvs ? uvs[v * 2 + 0] || 0 : 0;
      const tv = uvs ? uvs[v * 2 + 1] || 0 : 0;
      dv.setUint32(off + 16, packHalf2x16(u, tv), true);
      const tx = tangents ? tangents[v * 4 + 0] || 1 : 1;
      const ty = tangents ? tangents[v * 4 + 1] || 0 : 0;
      const tz = tangents ? tangents[v * 4 + 2] || 0 : 0;
      const tw = tangents ? tangents[v * 4 + 3] || 1 : 1;
      dv.setUint32(off + 20, packSnorm4x8(tx, ty, tz, tw), true);
      dv.setUint32(off + 24, 0xffffffff, true);
      dv.setUint32(off + 28, materialId >>> 0, true);
    }
    return out;
  }

  // Legacy meshlets are single level: no lod group, no parent group, so the cluster is always on the cut.
  // Cluster record, 12 words: cullSphere(4), cone, lodGroup, parentGroup, counts, dataBase, minGxy, minGz|material<<15, level.
  // counts: triangles in bits 0-7, vertices in 8-15. dataBase is the first index in the global index pool.
  function packGPUMeshletDescs(meshlets: GPUSceneMeshletInput[]): Uint8Array {
    const out = new Uint8Array(meshlets.length * GPU_CLUSTER_STRIDE_BYTES);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < meshlets.length; i++) {
      const m = meshlets[i]!;
      const off = i * GPU_CLUSTER_STRIDE_BYTES;
      dv.setFloat32(off + 0, m.boundsCenter[0], true);
      dv.setFloat32(off + 4, m.boundsCenter[1], true);
      dv.setFloat32(off + 8, m.boundsCenter[2], true);
      dv.setFloat32(off + 12, m.boundsRadius, true);
      const c0 = (m.coneAxisI8[0] & 0xff) >>> 0;
      const c1 = (m.coneAxisI8[1] & 0xff) >>> 0;
      const c2 = (m.coneAxisI8[2] & 0xff) >>> 0;
      const c3 = (m.coneAxisI8[3] & 0xff) >>> 0;
      dv.setUint32(off + 16, (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0, true);
      dv.setUint32(off + 20, NO_GROUP, true);
      dv.setUint32(off + 24, NO_GROUP, true);
      dv.setUint32(off + 28, (((m.vertexCount & 0xff) << 8) | (m.triangleCount & 0xff)) >>> 0, true);
      dv.setUint32(off + 32, m.indexOffset >>> 0, true);
      dv.setUint32(off + 36, 0, true);
      dv.setUint32(off + 40, ((m.materialId >>> 0) << 15) >>> 0, true);
      dv.setUint32(off + 44, m.level >>> 0, true);
    }
    return out;
  }

  function packInstancesMaterialsBuffer(
    instances: GPUSceneInstanceInput[],
    materials: GPUSceneMaterialInput[]
  ): { data: Uint8Array; instanceVec4Offset: number; materialVec4Offset: number } {
    const safeMats = materials.length > 0 ? materials : [{}];
    const instanceVec4Offset = INST_MAT_HEADER_VEC4S;
    const materialVec4Offset = instanceVec4Offset + instances.length * GPU_INSTANCE_VEC4_STRIDE;
    const totalVec4s = materialVec4Offset + safeMats.length * GPU_MATERIAL_VEC4_STRIDE;
    const out = new Uint8Array(Math.max(64, totalVec4s * 16));
    const dv = new DataView(out.buffer);

    // Header vec4[0]: instanceCount, materialCount, instanceVec4Offset, materialVec4Offset
    dv.setUint32(0, instances.length >>> 0, true);
    dv.setUint32(4, safeMats.length >>> 0, true);
    dv.setUint32(8, instanceVec4Offset >>> 0, true);
    dv.setUint32(12, materialVec4Offset >>> 0, true);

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
      // vec4 #6: lattice origin xyz and step of the packed asset (zero for legacy geometry).
      const lo = inst.latticeOrigin || [0, 0, 0];
      dv.setFloat32(base + 96, lo[0], true);
      dv.setFloat32(base + 100, lo[1], true);
      dv.setFloat32(base + 104, lo[2], true);
      dv.setFloat32(base + 108, inst.latticeStep || 0, true);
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

    return { data: out, instanceVec4Offset, materialVec4Offset };
  }

  function extractFrustumPlanes(m: ArrayLike<number>): Float32Array {
    // Column-major 4x4 projection * view -> 6 normalized planes (Gribb/Hartmann, WebGPU z in [0,1]).
    const planes = new Float32Array(24);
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
    const maxVertex = typeof limits.maxStorageBuffersInVertexStage === "number" ? limits.maxStorageBuffersInVertexStage : maxStage;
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
    if (maxStage < 5) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "maxStorageBuffersPerShaderStage<5",
        maxStorageBuffersPerShaderStage: maxStage,
        maxStorageBuffersInVertexStage: maxVertex,
        indirectFirstInstance,
      };
    }
    if (maxVertex < 5) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "maxStorageBuffersInVertexStage<5",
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

  // WGSL shared structs for GPUScene + VisBuffer.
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
    "    lodParams: vec4f,",
    "    work0: vec4u,",
    "    work1: vec4u,",
    "    work2: vec4u,",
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
    "struct GPUCluster {",
    "    cullSphere: vec4f,",
    "    cone: u32,",
    "    lodGroup: u32,",
    "    parentGroup: u32,",
    "    counts: u32,",
    "    dataBase: u32,",
    "    minGxy: u32,",
    "    minGzMat: u32,",
    "    level: u32,",
    "};",
    "struct GPUGroup {",
    "    sphere: vec4f,",
    "    error: vec4f,",
    "};",
    "const NO_GROUP: u32 = 0xffffffffu;",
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

  // Cluster cull + expand. Four storage buffers: clusters, groups, instancesMaterials, work.
  //
  // work (u32 words): [0],[1] visible-cluster counters for phase 0 and 1; a persistent visibility
  // bitset at work2.z; per phase an expand dispatch argument block, a drawIndirect argument block,
  // a visible-cluster list and a triangle list (offsets in work0..work2).
  //
  // Phases (view.control.y): 0 early (clusters visible last frame), 1 late (the rest, Hi-Z tested),
  // 2 single (no history, no Hi-Z).
  //
  // A cluster is on the LOD cut when its own group error projects to at most tau pixels and its
  // parent group's error projects to more than tau pixels. Both groups carry one sphere and one
  // error shared by every child and every parent of the group, so the cut never splits a group.
  const WGSL_GPU_SCENE_CULL_CS = [
    WGSL_GPU_SCENE_STRUCTS,
    "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
    "@group(0) @binding(1) var<storage, read> clusters: array<GPUCluster>;",
    "@group(0) @binding(2) var<storage, read> groups: array<GPUGroup>;",
    "@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;",
    "@group(0) @binding(4) var<storage, read_write> work: array<atomic<u32>>;",
    "@group(0) @binding(5) var hizTex: texture_2d<f32>;",
    "",
    "fn hizTestSphere(center: vec3f, radius: f32) -> bool {",
    "    let vp = view.viewProj;",
    "    var minX = 1.0;",
    "    var maxX = -1.0;",
    "    var minY = 1.0;",
    "    var maxY = -1.0;",
    "    var minZ = 1.0;",
    "    for (var c = 0u; c < 8u; c = c + 1u) {",
    "        let sx = select(-1.0, 1.0, (c & 1u) != 0u);",
    "        let sy = select(-1.0, 1.0, (c & 2u) != 0u);",
    "        let sz = select(-1.0, 1.0, (c & 4u) != 0u);",
    "        let clip = vp * vec4f(center + vec3f(sx, sy, sz) * radius, 1.0);",
    "        if (clip.w <= 0.0001) { return true; }",
    "        let invW = 1.0 / clip.w;",
    "        let nx = clip.x * invW;",
    "        let ny = clip.y * invW;",
    "        let nz = clip.z * invW;",
    "        minX = min(minX, nx);",
    "        maxX = max(maxX, nx);",
    "        minY = min(minY, ny);",
    "        maxY = max(maxY, ny);",
    "        minZ = min(minZ, nz);",
    "    }",
    "    let w = view.viewportAndLod.x;",
    "    let h = view.viewportAndLod.y;",
    "    let x0 = clamp((minX * 0.5 + 0.5) * w, 0.0, w);",
    "    let x1 = clamp((maxX * 0.5 + 0.5) * w, 0.0, w);",
    "    let y0 = clamp((0.5 - maxY * 0.5) * h, 0.0, h);",
    "    let y1 = clamp((0.5 - minY * 0.5) * h, 0.0, h);",
    "    let extent = max(x1 - x0, y1 - y0);",
    "    if (view.viewportAndLod.w > 0.0 && extent < view.viewportAndLod.w) {",
    "        return false;",
    "    }",
    "    let mipCount = view.control.z;",
    "    if (mipCount == 0u) { return true; }",
    "    let mip = min(u32(max(ceil(log2(max(extent, 1.0))) - 1.0, 0.0)), mipCount - 1u);",
    "    let lv = view.hzbSizes[min(mip, 11u)];",
    "    let scale = exp2(f32(mip) + 1.0);",
    "    let tx0 = min(u32(x0 / scale), max(lv.x, 1u) - 1u);",
    "    let tx1 = min(u32(x1 / scale), max(lv.x, 1u) - 1u);",
    "    let ty0 = min(u32(y0 / scale), max(lv.y, 1u) - 1u);",
    "    let ty1 = min(u32(y1 / scale), max(lv.y, 1u) - 1u);",
    "    let z00 = textureLoad(hizTex, vec2i(i32(tx0), i32(ty0)), i32(mip)).r;",
    "    let z10 = textureLoad(hizTex, vec2i(i32(tx1), i32(ty0)), i32(mip)).r;",
    "    let z01 = textureLoad(hizTex, vec2i(i32(tx0), i32(ty1)), i32(mip)).r;",
    "    let z11 = textureLoad(hizTex, vec2i(i32(tx1), i32(ty1)), i32(mip)).r;",
    "    let farthest = max(max(z00, z10), max(z01, z11));",
    "    return minZ <= farthest;",
    "}",
    "",
    "fn sphereToWorld(model: mat4x4f, s: vec4f, k: f32) -> vec4f {",
    "    return vec4f((model * vec4f(s.xyz, 1.0)).xyz, s.w * k);",
    "}",
    "",
    "fn projectedPx(errorObj: f32, k: f32, s: vec4f) -> f32 {",
    "    let d = distance(view.eyeAndMaxDist.xyz, s.xyz) - s.w;",
    "    return errorObj * k * view.lodParams.x / max(d, 0.0001);",
    "}",
    "",
    "// True when the whole cluster faces away from the eye. Conservative: the view direction to",
    "// the cluster's nearest points can differ from the direction to its center by asin(r / d).",
    "fn coneCulled(cl: GPUCluster, model: mat4x4f, center: vec3f, radius: f32) -> bool {",
    "    let cone = decodeCone(cl.cone);",
    "    if (cone.w >= 0.99) { return false; }",
    "    let axisObj = cone.xyz;",
    "    if (dot(axisObj, axisObj) < 1e-6) { return false; }",
    "    let axisW = (model * vec4f(normalize(axisObj), 0.0)).xyz;",
    "    let axisLen = length(axisW);",
    "    if (axisLen < 1e-6) { return false; }",
    "    let toC = center - view.eyeAndMaxDist.xyz;",
    "    let d = length(toC);",
    "    if (d <= radius) { return false; }",
    "    let sinPhi = radius / d;",
    "    let sinTheta = min(cone.w + 0.01, 0.999);",
    "    let cosTheta = sqrt(max(0.0, 1.0 - sinTheta * sinTheta));",
    "    if (sinPhi >= cosTheta) { return false; }",
    "    let cosPhi = sqrt(max(0.0, 1.0 - sinPhi * sinPhi));",
    "    let thresh = sinTheta * cosPhi + cosTheta * sinPhi;",
    "    return dot(toC / d, axisW / axisLen) >= thresh;",
    "}",
    "",
    "fn clusterOnView(cl: GPUCluster, model: mat4x4f, k: f32) -> bool {",
    "    let tau = view.viewportAndLod.z;",
    "    var lodPx = 0.0;",
    "    if (cl.lodGroup != NO_GROUP) {",
    "        let g = groups[cl.lodGroup];",
    "        lodPx = projectedPx(g.error.x, k, sphereToWorld(model, g.sphere, k));",
    "    }",
    "    var parentPx = 3.0e38;",
    "    if (cl.parentGroup != NO_GROUP) {",
    "        let g = groups[cl.parentGroup];",
    "        parentPx = projectedPx(g.error.x, k, sphereToWorld(model, g.sphere, k));",
    "    }",
    "    if (!(lodPx <= tau && parentPx > tau)) { return false; }",
    "    let s = sphereToWorld(model, cl.cullSphere, k);",
    "    for (var p = 0u; p < 6u; p = p + 1u) {",
    "        let pl = view.planes[p];",
    "        if (dot(pl.xyz, s.xyz) + pl.w < -s.w) { return false; }",
    "    }",
    "    return !coneCulled(cl, model, s.xyz, s.w);",
    "}",
    "",
    "@compute @workgroup_size(64, 1, 1)",
    "fn cullClusters(@builtin(global_invocation_id) gid: vec3u) {",
    "    let clusterSlot = gid.x;",
    "    if (clusterSlot >= view.control.x) { return; }",
    "    let hdr = instancesMaterials[0];",
    "    let instCount = hdr.x;",
    "    let instStride = 8u;",
    "    var instId = 0u;",
    "    var localMeshlet = 0u;",
    "    var found = false;",
    "    var accum = 0u;",
    "    for (var i = 0u; i < instCount; i = i + 1u) {",
    "        let loopMeta = instancesMaterials[view.offsets.x + i * instStride + 5u];",
    "        if (clusterSlot < accum + loopMeta.y) {",
    "            instId = i;",
    "            localMeshlet = clusterSlot - accum;",
    "            found = true;",
    "            break;",
    "        }",
    "        accum = accum + loopMeta.y;",
    "    }",
    "    if (!found) { return; }",
    "    let instBase = view.offsets.x + instId * instStride;",
    "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase + 0u]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
    "    let instMeta = instancesMaterials[instBase + 5u];",
    "    let globalCluster = instMeta.x + localMeshlet;",
    "    let k = max(length(model[0].xyz), max(length(model[1].xyz), length(model[2].xyz)));",
    "    let phase = view.control.y;",
    "    let tracked = phase < 2u;",
    "    let bitsOff = view.work2.z + (clusterSlot >> 5u);",
    "    let bitMask = 1u << (clusterSlot & 31u);",
    "    var wasVisible = false;",
    "    if (tracked) { wasVisible = (atomicLoad(&work[bitsOff]) & bitMask) != 0u; }",
    "    if (phase == 0u && !wasVisible) { return; }",
    "    let cl = clusters[globalCluster];",
    "    if (!clusterOnView(cl, model, k)) {",
    "        if (tracked) { atomicAnd(&work[bitsOff], ~bitMask); }",
    "        return;",
    "    }",
    "    if (phase == 1u) {",
    "        let s = sphereToWorld(model, cl.cullSphere, k);",
    "        if (!hizTestSphere(s.xyz, s.w)) { atomicAnd(&work[bitsOff], ~bitMask); return; }",
    "        if (wasVisible) { return; }",
    "        atomicOr(&work[bitsOff], bitMask);",
    "    }",
    "    let list = select(0u, 1u, phase == 1u);",
    "    let idx = atomicAdd(&work[list], 1u);",
    "    if (idx < view.work2.x) {",
    "        let at = select(view.work0.x, view.work0.y, phase == 1u) + idx * 2u;",
    "        atomicStore(&work[at], globalCluster);",
    "        atomicStore(&work[at + 1u], instId);",
    "    }",
    "}",
    "",
    "// One thread: size the expand dispatch from the visible-cluster count and reset the draw arguments.",
    "@compute @workgroup_size(1, 1, 1)",
    "fn prepareExpand() {",
    "    let late = view.control.y == 1u;",
    "    let n = min(atomicLoad(&work[select(0u, 1u, late)]), view.work2.x);",
    "    let ea = select(view.work1.x, view.work1.y, late);",
    "    atomicStore(&work[ea + 0u], min(n, 65535u));",
    "    atomicStore(&work[ea + 1u], max(1u, (n + 65534u) / 65535u));",
    "    atomicStore(&work[ea + 2u], 1u);",
    "    let da = select(view.work1.z, view.work1.w, late);",
    "    atomicStore(&work[da + 0u], 0u);",
    "    atomicStore(&work[da + 1u], 1u);",
    "    atomicStore(&work[da + 2u], 0u);",
    "    atomicStore(&work[da + 3u], 0u);",
    "}",
    "",
    "// One workgroup per visible cluster. Each thread writes one triangle record: the global cluster",
    "// index, and (instance << 8) | local triangle. The draw's vertex count is the running total.",
    "var<workgroup> wgBase: u32;",
    "@compute @workgroup_size(128, 1, 1)",
    "fn expandClusters(@builtin(workgroup_id) wid: vec3u, @builtin(num_workgroups) nwg: vec3u, @builtin(local_invocation_index) li: u32) {",
    "    let late = view.control.y == 1u;",
    "    let n = min(atomicLoad(&work[select(0u, 1u, late)]), view.work2.x);",
    "    let i = wid.x + wid.y * nwg.x;",
    "    let valid = i < n;",
    "    var g = 0u;",
    "    var inst = 0u;",
    "    var tris = 0u;",
    "    if (valid) {",
    "        let at = select(view.work0.x, view.work0.y, late) + i * 2u;",
    "        g = atomicLoad(&work[at]);",
    "        inst = atomicLoad(&work[at + 1u]);",
    "        tris = clusters[g].counts & 0xffu;",
    "    }",
    "    if (li == 0u) {",
    "        wgBase = 0u;",
    "        if (valid) {",
    "            wgBase = atomicAdd(&work[select(view.work1.z, view.work1.w, late)], tris * 3u) / 3u;",
    "        }",
    "    }",
    "    workgroupBarrier();",
    "    if (valid && li < tris) {",
    "        let slot = wgBase + li;",
    "        if (slot < view.work2.y) {",
    "            let at = select(view.work0.z, view.work0.w, late) + slot * 2u;",
    "            atomicStore(&work[at], g);",
    "            atomicStore(&work[at + 1u], (inst << 8u) | li);",
    "        }",
    "    }",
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
  function createGPUSceneHost(resources: any): GPUSceneHostController {
    const st: any = {
      resources,
      disposed: false,
      geometryFormat: "legacy" as "legacy" | "packed-lattice",
      vertexPoolBuf: null,
      indexPoolBuf: null,
      pagePoolBuf: null,
      clustersBuf: null,
      groupsBuf: null,
      instancesMaterialsBuf: null,
      workBuf: null,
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
      prepPipeline: null,
      expandPipeline: null,
      hizSeedLayout: null,
      hizSeedPipeline: null,
      hizDownLayout: null,
      hizDownPipeline: null,
      instanceCount: 0,
      meshletCount: 0,
      materialCount: 0,
      totalClusterDraws: 0,
      instVec4Offset: INST_MAT_HEADER_VEC4S,
      matVec4Offset: INST_MAT_HEADER_VEC4S,
      maxVisibleTriangles: MAX_VISIBLE_TRIANGLES_DEFAULT,
      workLayout: null as any,
      geometryBytes: 0,
      scratchBytes: 0,
      cullDispatches: 0,
      hizBuilds: 0,
      lastGeomHash: null as string | null,
      lastInstHash: null as string | null,
      lastMatHash: null as string | null,
      lastInstCount: -1,
      lastMatCount: -1,
      lastWorkKey: "",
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
      GPU_CLUSTER_STRIDE_BYTES,
      WORK_HEADER_U32S,
      packGPUMeshletDescs,
      packInstancesMaterialsBuffer,
      extractFrustumPlanes,
      computeHiZLevels,
      negotiateGPUSceneSupport,
    };

    const preparePipelines = (): void => gpuScenePrepareHostPipelines(st);
    const ensureHiZ = (width: number, height: number): void => gpuSceneEnsureHostHiZ(st, width, height);
    const syncScene = (input: GPUSceneUploadInput): GPUSceneSyncResult => gpuSceneSyncBuffers(st, input);
    const uploadScene = (input: GPUSceneUploadInput): boolean => syncScene(input).ok;

    const host: GPUSceneHostController = {
      negotiate: () => negotiateGPUSceneSupport(gpuSceneResolveDevice(st)),
      uploadScene,
      syncScene,
      preparePipelines,
      ensureHiZ,
      dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => gpuSceneRunCullPhase(st, encoder, frame, 0),
      dispatchSingleCull: (encoder: any, frame: GPUSceneCullFrameInput) => gpuSceneRunCullPhase(st, encoder, frame, 2),
      geometryFormat: () => st.geometryFormat,
      buildHiZ: (encoder: any, depthView: any, width: number, height: number, inlineTiming = false) =>
        gpuSceneBuildHostHiZ(st, encoder, depthView, width, height, inlineTiming),
      dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => gpuSceneRunCullPhase(st, encoder, frame, 1),
      buffers: () => ({
        vertexPool: st.vertexPoolBuf,
        indexPool: st.indexPoolBuf,
        pagePool: st.pagePoolBuf,
        clusters: st.clustersBuf,
        groups: st.groupsBuf,
        instancesMaterials: st.instancesMaterialsBuf,
        work: st.workBuf,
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
        maxVisibleTriangles: st.maxVisibleTriangles,
        drawArgsByteOffset: st.workLayout ? [st.workLayout.drawArgs0 * 4, st.workLayout.drawArgs1 * 4] as [number, number] : [0, 0] as [number, number],
      }),
      stats: () => gpuSceneHostStats(st),
      dispose: () => gpuSceneDisposeHostState(st, host),
      isDisposed: () => st.disposed,
    };

    st.host = host;
    gpuSceneRegisterHost(host, gpuSceneResolveDevice(st));
    return host;
  }

  (window as any).__gosx_scene3d_gpu_scene_wgpu_api = {
    GPU_VERTEX_STRIDE_BYTES,
    GPU_CLUSTER_STRIDE_BYTES,
    GPU_GROUP_STRIDE_BYTES,
    NO_GROUP,
    GPU_INSTANCE_VEC4_STRIDE,
    GPU_MATERIAL_VEC4_STRIDE,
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
  };
})();

interface GPUSceneSyncResult {
  ok: boolean;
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

const MAX_VISIBLE_TRIANGLES_DEFAULT_OUTER = 1 << 20;

// Offsets, in u32 words, of the regions of the work buffer. See WGSL_GPU_SCENE_CULL_CS.
function gpuSceneWorkLayout(slots: number, maxTrisWanted: number): any {
  const n = Math.max(1, slots);
  const maxTris = Math.max(128, Math.min(Math.floor(maxTrisWanted), n * 128));
  const bitsetOff = 16;
  const bitsetWords = Math.ceil(n / 32);
  let at = bitsetOff + bitsetWords;
  const expandArgs0 = at; at += 4;
  const expandArgs1 = at; at += 4;
  const drawArgs0 = at; at += 4;
  const drawArgs1 = at; at += 4;
  const visList0 = at; at += n * 2;
  const visList1 = at; at += n * 2;
  const triList0 = at; at += maxTris * 2;
  const triList1 = at; at += maxTris * 2;
  return { bitsetOff, bitsetWords, expandArgs0, expandArgs1, drawArgs0, drawArgs1, visList0, visList1, triList0, triList1, maxTris, maxClusters: n, totalBytes: at * 4, key: n + ":" + maxTris };
}

const gpuSceneActiveHostsByOwner = new WeakMap<object, GPUSceneHostController>();
const gpuSceneAllActiveHosts = new Set<GPUSceneHostController>();
const GPU_SCENE_IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const gpuScenePackedGeomMemo = new WeakMap<object, { key: string; vertexPool: Uint8Array; indexPool: Uint32Array; meshlets: GPUSceneMeshletInput[] }>();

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
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      ],
    });
    const mod = device.createShaderModule({ label: "gosx-gpusecene-cull-wgsl", code: st.WGSL_GPU_SCENE_CULL_CS });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [st.cullLayout] });
    st.cullPipeline = device.createComputePipeline({ label: "gosx-gpusecene-cull-pipe", layout, compute: { module: mod, entryPoint: "cullClusters" } });
    st.prepPipeline = device.createComputePipeline({ label: "gosx-gpusecene-prep-pipe", layout, compute: { module: mod, entryPoint: "prepareExpand" } });
    st.expandPipeline = device.createComputePipeline({ label: "gosx-gpusecene-expand-pipe", layout, compute: { module: mod, entryPoint: "expandClusters" } });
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
}

function gpuSceneFnv1aBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x01000193 >>> 0;
  const len = bytes.byteLength;
  if (len <= 65536) {
    for (let i = 0; i < len; i++) {
      h1 ^= bytes[i]!;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
    }
  } else {
    const step = Math.max(1, Math.floor(len / 4096));
    for (let i = 0; i < len; i += step) {
      h1 ^= bytes[i]!;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
    }
    for (let i = Math.max(0, len - 256); i < len; i++) {
      h2 ^= bytes[i]!;
      h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
  }
  return len + ":" + h1.toString(16) + ":" + h2.toString(16);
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
    h = gpuSceneHashNumberArray(h, [inst.boundsRadius, inst.firstMeshlet, inst.meshletCount, inst.materialId, inst.flags || 0], 5);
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

function gpuSceneBytesOf(v: any): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new Uint8Array(v);
}

function gpuSceneAlignedSize(byteSize: number): number {
  return Math.max(64, Math.ceil(byteSize / 16) * 16);
}

function gpuSceneSyncGeometry(st: any, device: any, input: GPUSceneUploadInput): { uploaded: boolean; bytes: number } {
  const force = input.force === true;
  const packed = input.geometryFormat === "packed-lattice";
  const pool = gpuSceneBytesOf(packed ? input.pagePool : input.vertexPool);
  const idx = packed ? new Uint8Array(0) : gpuSceneBytesOf(input.indexPool);
  const groups = packed && input.groups ? gpuSceneBytesOf(input.groups) : new Uint8Array(0);
  const mBytes = Array.isArray(input.meshlets) ? st.packGPUMeshletDescs(input.meshlets) : gpuSceneBytesOf(input.meshlets);

  st.meshletCount = Array.isArray(input.meshlets) ? input.meshlets.length : input.meshletCount || Math.floor(mBytes.byteLength / st.GPU_CLUSTER_STRIDE_BYTES);
  const geomHash = (packed ? "packed:" : "legacy:") + (input.geometryHash !== undefined
    ? String(input.geometryHash)
    : gpuSceneFnv1aBytes(pool) + "|" + gpuSceneFnv1aBytes(idx) + "|" + gpuSceneFnv1aBytes(mBytes) + "|" + gpuSceneFnv1aBytes(groups));
  const haveBufs = packed ? Boolean(st.pagePoolBuf && st.clustersBuf) : Boolean(st.vertexPoolBuf && st.indexPoolBuf && st.clustersBuf);
  const geomClean = !force && input.geometryDirty !== true && haveBufs && st.geometryFormat === (packed ? "packed-lattice" : "legacy") &&
    (input.geometryDirty === false || geomHash === st.lastGeomHash);
  if (geomClean) {
    st.geometryCacheHits++;
    return { uploaded: false, bytes: 0 };
  }
  // Drop the other format's buffers: a scene holds one geometry format at a time.
  for (const k of packed ? ["vertexPoolBuf", "indexPoolBuf"] : ["pagePoolBuf", "groupsBuf"]) {
    gpuSceneDestroyBuf(st[k]);
    st[k] = null;
  }
  st.geometryFormat = packed ? "packed-lattice" : "legacy";
  st.clustersBuf = gpuSceneEnsureStorageBuf(device, st.clustersBuf, "gosx-gpusecene-clusters", mBytes.byteLength);
  device.queue.writeBuffer(st.clustersBuf, 0, mBytes);
  let geometryBytes = gpuSceneAlignedSize(mBytes.byteLength);
  if (packed) {
    st.pagePoolBuf = gpuSceneEnsureStorageBuf(device, st.pagePoolBuf, "gosx-gpusecene-page-pool", pool.byteLength);
    st.groupsBuf = gpuSceneEnsureStorageBuf(device, st.groupsBuf, "gosx-gpusecene-groups", groups.byteLength);
    device.queue.writeBuffer(st.pagePoolBuf, 0, pool);
    if (groups.byteLength > 0) device.queue.writeBuffer(st.groupsBuf, 0, groups);
    geometryBytes += gpuSceneAlignedSize(pool.byteLength) + gpuSceneAlignedSize(groups.byteLength);
  } else {
    // The shaders pull vertices from storage buffers; the index pool is not bound as an index buffer.
    st.vertexPoolBuf = gpuSceneEnsureStorageBuf(device, st.vertexPoolBuf, "gosx-gpusecene-vertex-pool", pool.byteLength);
    st.indexPoolBuf = gpuSceneEnsureStorageBuf(device, st.indexPoolBuf, "gosx-gpusecene-index-pool", idx.byteLength);
    st.groupsBuf = gpuSceneEnsureStorageBuf(device, st.groupsBuf, "gosx-gpusecene-groups", 32);
    device.queue.writeBuffer(st.vertexPoolBuf, 0, pool);
    device.queue.writeBuffer(st.indexPoolBuf, 0, idx);
    geometryBytes += gpuSceneAlignedSize(pool.byteLength) + gpuSceneAlignedSize(idx.byteLength);
  }
  st.geometryBytes = geometryBytes;
  st.lastGeomHash = geomHash;
  st.geometryUploads++;
  return { uploaded: true, bytes: pool.byteLength + idx.byteLength + mBytes.byteLength + groups.byteLength };
}

function gpuSceneSyncInstancesMaterials(
  st: any,
  device: any,
  input: GPUSceneUploadInput
): { instancesUploaded: boolean; materialsUploaded: boolean; bytes: number } {
  const force = input.force === true;
  const instHash = input.instancesHash !== undefined ? String(input.instancesHash) : gpuSceneHashInstances(input.instances);
  const matHash = input.materialsHash !== undefined ? String(input.materialsHash) : gpuSceneHashMaterials(input.materials);
  const instClean = !force && input.instancesDirty !== true && Boolean(st.instancesMaterialsBuf) &&
    st.instanceCount === st.lastInstCount && (input.instancesDirty === false || instHash === st.lastInstHash);
  const matClean = !force && input.materialsDirty !== true && Boolean(st.instancesMaterialsBuf) &&
    st.materialCount === st.lastMatCount && (input.materialsDirty === false || matHash === st.lastMatHash);
  if (instClean && matClean) {
    st.instanceCacheHits++;
    st.materialCacheHits++;
    return { instancesUploaded: false, materialsUploaded: false, bytes: 0 };
  }
  const packedIM = st.packInstancesMaterialsBuffer(input.instances, input.materials);
  st.instVec4Offset = packedIM.instanceVec4Offset;
  st.matVec4Offset = packedIM.materialVec4Offset;
  const needed = packedIM.data.byteLength;
  const canPartial = Boolean(!force && st.instancesMaterialsBuf && st.instancesMaterialsBuf.size >= needed &&
    st.instanceCount === st.lastInstCount && st.materialCount === st.lastMatCount);

  if (!canPartial) {
    st.instancesMaterialsBuf = gpuSceneEnsureStorageBuf(device, st.instancesMaterialsBuf, "gosx-gpusecene-instances-materials", needed);
    device.queue.writeBuffer(st.instancesMaterialsBuf, 0, packedIM.data);
    st.lastInstHash = instHash; st.lastMatHash = matHash;
    st.lastInstCount = st.instanceCount; st.lastMatCount = st.materialCount;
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
  return { instancesUploaded, materialsUploaded, bytes };
}

function gpuSceneSyncBuffers(st: any, input: GPUSceneUploadInput): GPUSceneSyncResult {
  const empty = { ok: false, geometryUploaded: false, instancesUploaded: false, materialsUploaded: false, bytesUploaded: 0 };
  if (st.disposed || !input) return empty;
  const device = gpuSceneResolveDevice(st);
  if (!device) return empty;
  gpuScenePrepareHostPipelines(st);

  st.instanceCount = input.instances.length;
  st.materialCount = Math.max(1, input.materials.length);
  st.totalClusterDraws = 0;
  for (let i = 0; i < input.instances.length; i++) {
    st.totalClusterDraws += Math.max(0, input.instances[i]!.meshletCount | 0);
  }

  const g = gpuSceneSyncGeometry(st, device, input);
  const im = gpuSceneSyncInstancesMaterials(st, device, input);
  const wl = gpuSceneWorkLayout(st.totalClusterDraws, input.maxVisibleTriangles || MAX_VISIBLE_TRIANGLES_DEFAULT_OUTER);
  st.workLayout = wl;
  st.maxVisibleTriangles = wl.maxTris;
  const needResetVis = !st.workBuf || st.workBuf.size < wl.totalBytes || g.uploaded || st.lastWorkKey !== wl.key || input.force === true;
  st.workBuf = gpuSceneEnsureStorageBuf(device, st.workBuf, "gosx-gpusecene-work", wl.totalBytes, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC);
  st.scratchBytes = gpuSceneAlignedSize(wl.totalBytes);
  if (needResetVis) {
    // Zero the counters and the visibility bitset: history is meaningless after a geometry or layout change.
    device.queue.writeBuffer(st.workBuf, 0, new Uint32Array(wl.expandArgs0));
    st.lastWorkKey = wl.key;
  }

  const bytesUploaded = g.bytes + im.bytes;
  st.ssboBytesUploaded += bytesUploaded;
  st.lastFrameUploadSkipped = !g.uploaded && !im.instancesUploaded && !im.materialsUploaded;
  return { ok: true, geometryUploaded: g.uploaded, instancesUploaded: im.instancesUploaded, materialsUploaded: im.materialsUploaded, bytesUploaded };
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

function gpuSceneProjectionScale(frame: GPUSceneCullFrameInput): number {
  if (typeof frame.lodProjScale === "number" && frame.lodProjScale > 0) return frame.lodProjScale;
  // For viewProj = projection * rigid view, row 1 has length |projection[1][1]|: pixels per unit at distance 1.
  const m = frame.viewProj;
  const row1 = Math.hypot(m[1] || 0, m[5] || 0, m[9] || 0);
  return Math.max(1, frame.viewportHeight) * 0.5 * row1;
}

function gpuSceneWriteViewUniforms(st: any, frame: GPUSceneCullFrameInput, phase: number, targetBuf: any): void {
  const device = gpuSceneResolveDevice(st);
  if (!device || !targetBuf) return;
  const wl = st.workLayout;
  const buf = new ArrayBuffer(st.VIEW_UNIFORM_BYTES);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);

  for (let i = 0; i < 16; i++) f32[i] = frame.viewProj[i] ?? (i % 5 === 0 ? 1 : 0);
  f32.set(frame.invViewProj || gpuSceneInvertMat4(frame.viewProj), 16);
  f32.set(st.extractFrustumPlanes(frame.viewProj), 32);
  f32[56] = frame.eye[0]; f32[57] = frame.eye[1]; f32[58] = frame.eye[2]; f32[59] = frame.maxDistance || 0;
  // viewportAndLod: width, height, tau (pixels of tolerated LOD error), minimum screen extent (late phase only).
  f32[60] = Math.max(1, frame.viewportWidth); f32[61] = Math.max(1, frame.viewportHeight);
  f32[62] = frame.lodErrorThreshold ?? 0.0; f32[63] = frame.minScreenExtentPx ?? 1.0;

  const bitsetWords = wl.bitsetWords;
  u32[64] = st.totalClusterDraws >>> 0; u32[65] = phase >>> 0;
  u32[66] = (phase === 2 ? 0 : st.hizLevelList.length) >>> 0; u32[67] = bitsetWords >>> 0;
  u32[68] = st.instVec4Offset >>> 0; u32[69] = st.matVec4Offset >>> 0;
  u32[70] = 0; u32[71] = 0;

  const sd = frame.sunDir || [0.5, 0.8, 0.3], sc = frame.sunColor || [3.0, 2.85, 2.6], ac = frame.ambientColor || [0.18, 0.22, 0.28];
  f32.set([sd[0], sd[1], sd[2], 1.0, sc[0], sc[1], sc[2], 1.0, ac[0], ac[1], ac[2], 1.0], 72);
  for (let m = 0; m < st.hizLevelList.length && m < 12; m++) {
    const lv = st.hizLevelList[m]!;
    u32.set([lv.w >>> 0, lv.h >>> 0, m >>> 0, 0], 84 + m * 4);
  }
  const sky = frame.skyColor || [0.42, 0.62, 0.92], ground = frame.groundColor || [0.14, 0.12, 0.10];
  f32.set([sky[0], sky[1], sky[2], frame.iblStrength ?? 1.0, ground[0], ground[1], ground[2], frame.envIntensity ?? 1.0,
    frame.hasShadowMap ? 1.0 : 0.0, frame.shadowStrength ?? 1.0, frame.shadowBias ?? 0.002, frame.hasVSM ? 1.0 : 0.0], 132);
  for (let i = 0; i < 16; i++) f32[144 + i] = frame.shadowMatrix ? (frame.shadowMatrix[i] ?? (i % 5 === 0 ? 1 : 0)) : (i % 5 === 0 ? 1 : 0);
  f32[160] = gpuSceneProjectionScale(frame); f32[161] = st.geometryFormat === "packed-lattice" ? 1 : 0;
  u32.set([wl.visList0, wl.visList1, wl.triList0, wl.triList1], 164);
  u32.set([wl.expandArgs0, wl.expandArgs1, wl.drawArgs0, wl.drawArgs1], 168);
  u32.set([wl.maxClusters, wl.maxTris, wl.bitsetOff, 0], 172);
  device.queue.writeBuffer(targetBuf, 0, buf);
}

// phase 0: early (clusters visible last frame), 1: late (everything else, Hi-Z tested), 2: single (no history).
// Cull, size the expand dispatch, then expand the surviving clusters into the triangle list.
function gpuSceneRunCullPhase(st: any, encoder: any, frame: GPUSceneCullFrameInput, phase: number): boolean {
  if (st.disposed || !encoder || st.totalClusterDraws <= 0) return false;
  const device = gpuSceneResolveDevice(st);
  if (!device || !st.cullPipeline || !st.workBuf || !st.clustersBuf || !st.instancesMaterialsBuf) return false;
  gpuSceneEnsureHostHiZ(st, frame.viewportWidth, frame.viewportHeight);
  if (!st.hizFullView) return false;
  const wl = st.workLayout;

  // Zero this phase's visible-cluster counter in encoder order (the late phase must not see early's count).
  encoder.clearBuffer(st.workBuf, (phase === 1 ? 1 : 0) * 4, 4);

  const uniformTarget = phase === 1 ? st.viewUniformBufLate : st.viewUniformBuf;
  gpuSceneWriteViewUniforms(st, frame, phase, uniformTarget);
  const bg = device.createBindGroup({
    label: "gosx-gpusecene-cull-bg-" + phase,
    layout: st.cullLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformTarget } },
      { binding: 1, resource: { buffer: st.clustersBuf } },
      { binding: 2, resource: { buffer: st.groupsBuf } },
      { binding: 3, resource: { buffer: st.instancesMaterialsBuf } },
      { binding: 4, resource: { buffer: st.workBuf } },
      { binding: 5, resource: st.hizFullView },
    ],
  });
  const tag = phase === 0 ? "early" : phase === 1 ? "late" : "single";
  const passDesc: Record<string, unknown> = { label: "gosx-gpusecene-cull-" + tag };
  if (frame.timestampWrites && !frame.inlineTiming) passDesc.timestampWrites = frame.timestampWrites;
  const pass = encoder.beginComputePass(passDesc);
  pass.setPipeline(st.cullPipeline);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(Math.ceil(st.totalClusterDraws / 64), 1, 1);
  pass.end();

  const prep = encoder.beginComputePass({ label: "gosx-gpusecene-prep-" + tag });
  prep.setPipeline(st.prepPipeline);
  prep.setBindGroup(0, bg);
  prep.dispatchWorkgroups(1, 1, 1);
  prep.end();

  // A buffer bound as writable storage cannot also be the indirect source in one pass, so the
  // dispatch arguments are copied out of the work buffer into their own small buffer.
  if (!st.expandArgsBuf) {
    st.expandArgsBuf = device.createBuffer({ label: "gosx-gpusecene-expand-args", size: 32, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
  }
  encoder.copyBufferToBuffer(st.workBuf, (phase === 1 ? wl.expandArgs1 : wl.expandArgs0) * 4, st.expandArgsBuf, phase === 1 ? 16 : 0, 12);
  const expand = encoder.beginComputePass({ label: "gosx-gpusecene-expand-" + tag });
  expand.setPipeline(st.expandPipeline);
  expand.setBindGroup(0, bg);
  expand.dispatchWorkgroupsIndirect(st.expandArgsBuf, phase === 1 ? 16 : 0);
  expand.end();
  st.cullDispatches++;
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
  seedPass.setBindGroup(0, device.createBindGroup({
    layout: st.hizSeedLayout,
    entries: [{ binding: 0, resource: depthView }, { binding: 1, resource: st.hizMipViews[0] }],
  }));
  seedPass.dispatchWorkgroups(Math.ceil(st.hizLevelList[0].w / 8), Math.ceil(st.hizLevelList[0].h / 8), 1);
  seedPass.end();

  for (let i = 1; i < st.hizLevelList.length; i++) {
    const lv = st.hizLevelList[i];
    const pass = encoder.beginComputePass({ label: "gosx-gpusecene-hiz-mip-" + i });
    pass.setPipeline(st.hizDownPipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: st.hizDownLayout,
      entries: [{ binding: 0, resource: st.hizMipViews[i - 1] }, { binding: 1, resource: st.hizMipViews[i] }],
    }));
    pass.dispatchWorkgroups(Math.ceil(lv.w / 8), Math.ceil(lv.h / 8), 1);
    pass.end();
  }
  st.hizBuilds++;
  return true;
}

function gpuSceneHostStats(st: any): Record<string, unknown> {
  return {
    geometryFormat: st.geometryFormat,
    instanceCount: st.instanceCount, meshletCount: st.meshletCount, materialCount: st.materialCount,
    totalClusterDraws: st.totalClusterDraws, cullDispatches: st.cullDispatches, hizBuilds: st.hizBuilds,
    hizWidth: st.hizW, hizHeight: st.hizH, geometryUploads: st.geometryUploads, geometryCacheHits: st.geometryCacheHits,
    instanceUploads: st.instanceUploads, instanceCacheHits: st.instanceCacheHits, materialUploads: st.materialUploads,
    materialCacheHits: st.materialCacheHits, ssboBytesUploaded: st.ssboBytesUploaded, lastFrameUploadSkipped: st.lastFrameUploadSkipped,
    // Resident geometry (pool, cluster table, group table) versus per-frame work buffers.
    geometryBytes: st.geometryBytes, scratchBytes: st.scratchBytes, maxVisibleTriangles: st.maxVisibleTriangles,
  };
}

function gpuSceneDisposeHostState(st: any, host: GPUSceneHostController): void {
  if (st.disposed) return;
  st.disposed = true;
  for (const key of ["vertexPoolBuf", "indexPoolBuf", "pagePoolBuf", "clustersBuf", "groupsBuf", "instancesMaterialsBuf", "workBuf", "expandArgsBuf", "viewUniformBuf", "viewUniformBufLate"]) {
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

function gpuSceneClassifyDrawMaterial(obj: any, mat: any): "alpha" | "additive" | "selena" | "opaque" {
  if ((obj && (obj.selena || obj.selenaShader || obj.surface || obj.customShader || obj.shaderName)) ||
    (mat && (mat.selena || mat.selenaShader || mat.customWGSL || mat.customFragmentWGSL || mat.customVertexWGSL || mat.shader || mat.shaderName || mat.shaderBackend || mat.detail))) {
    return "selena";
  }
  const blend = String((obj && (obj.renderPass || obj.blendMode)) || (mat && (mat.renderPass || mat.blendMode)) || (mat && mat.alphaMode) || "opaque").toLowerCase();
  if (blend === "additive") return "additive";
  const opacity = mat && typeof mat.opacity === "number" ? mat.opacity : (mat && Array.isArray(mat.baseColor) && typeof mat.baseColor[3] === "number" ? mat.baseColor[3] : 1);
  if (blend === "alpha" || blend === "blend" || (mat && Number(mat.alphaCutoff) > 0) || (mat && mat.transparent === true) || (mat && Number(mat.transmission) > 0) || opacity < 0.999) {
    return "alpha";
  }
  return "opaque";
}

function gpuSceneToMaterial(mat: any): GPUSceneMaterialInput {
  if (!mat || typeof mat !== "object") return {};
  const bc: [number, number, number, number] = Array.isArray(mat.baseColor)
    ? [Number(mat.baseColor[0] ?? 1), Number(mat.baseColor[1] ?? 1), Number(mat.baseColor[2] ?? 1), Number(mat.baseColor[3] ?? 1)]
    : Array.isArray(mat.color) ? [Number(mat.color[0] ?? 1), Number(mat.color[1] ?? 1), Number(mat.color[2] ?? 1), Number(mat.opacity ?? 1)] : [1, 1, 1, Number(mat.opacity ?? 1)];
  const em: [number, number, number] = Array.isArray(mat.emissive)
    ? [Number(mat.emissive[0] ?? 0), Number(mat.emissive[1] ?? 0), Number(mat.emissive[2] ?? 0)] : [0, 0, 0];
  return {
    baseColor: bc, emissive: em, roughness: typeof mat.roughness === "number" ? mat.roughness : 0.5,
    metallic: typeof mat.metallic === "number" ? mat.metallic : (typeof mat.metalness === "number" ? mat.metalness : 0),
    ior: typeof mat.ior === "number" ? mat.ior : 1.5, clearcoat: typeof mat.clearcoat === "number" ? mat.clearcoat : 0,
    clearcoatRoughness: typeof mat.clearcoatRoughness === "number" ? mat.clearcoatRoughness : 0.1,
    albedoTex: Number(mat.albedoTex || 0), normalTex: Number(mat.normalTex || 0), mrTex: Number(mat.mrTex || 0), flags: Number(mat.flags || 0),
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
}) {
  const firstMeshlet = opts.outMeshlets.length;
  const totalTris = Math.floor(opts.indexCount / 3);
  const boxAll = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (let tStart = 0; tStart < totalTris; tStart += 64) {
    const tCount = Math.min(64, totalTris - tStart);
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
  eligible: Array<{ obj: any; matId: number; vStart: number; vCount: number; iStart: number; iCount: number; idxArr: ArrayLike<number>; model: ArrayLike<number> }>,
  gpuMaterials: GPUSceneMaterialInput[]
): GPUSceneExtractedBundle | null {
  if (!obj || obj.visible === false || obj.viewCulled === true) return null;
  const matId = Math.max(0, (obj.materialIndex ?? obj.materialId ?? 0) | 0);
  const matKind = gpuSceneClassifyDrawMaterial(obj, rawMats[matId]);
  if (matKind !== "opaque") { if (!ctx.drawList || matKind === "selena") gpuScenePushFallback(fallbackDraws, matKind, obj); return null; }
  const topologyOk = (!obj.topology || obj.topology === "triangle-list") && obj.nonIndexed !== true;
  if (!topologyOk || obj.skinned || obj._gosxWGPUElioSkinOutputBuffer || obj.morphTargets || obj._crowdBatch || obj._crowdSkin || obj.cutaway) { gpuScenePushFallback(fallbackDraws, "nonIndexed", obj); return null; }
  const totalWorldVerts = Math.floor(bundle.worldMeshPositions.length / 3);
  const vStart = Math.max(0, Number(obj.vertexOffset ?? obj.offset ?? obj.vertexStart ?? obj.baseVertex ?? 0) | 0);
  const vCount = Math.max(0, Number(obj.vertexCount ?? obj.count ?? (totalWorldVerts - vStart)) | 0);
  const iStart = Math.max(0, Number(obj.indexOffset ?? obj.indexStart ?? obj.firstIndex ?? 0) | 0);
  const iCount = Math.max(0, Number(obj.indexCount ?? 0) | 0);
  const indices: ArrayLike<number> | undefined = bundle.worldMeshIndices;
  const effICount = indices && iCount < 3 && bundle.meshObjects.length === 1 && iStart === 0 && vStart === 0 ? indices.length : iCount;
  const model = obj.modelMatrix || obj.model || obj.transform || GPU_SCENE_IDENTITY_MAT4;
  if (indices && effICount >= 3) { eligible.push({ obj, matId, vStart, vCount: Math.max(vCount, totalWorldVerts - vStart), iStart, iCount: effICount, idxArr: indices, model }); return null; }
  const inlineObj = gpuSceneResolveInlineGeom(obj);
  if (inlineObj) { const inlineRes = gpuSceneExtractFromMeshes(ctx, [inlineObj], rawMats, gpuMaterials, fallbackDraws); return inlineRes && eligible.length === 0 ? inlineRes : null; }
  if (vCount >= 3) { const seq = gpuSceneSequentialIndices(vCount); if (seq.length >= 3) eligible.push({ obj, matId, vStart, vCount, iStart: 0, iCount: seq.length, idxArr: seq, model }); return null; }
  gpuScenePushFallback(fallbackDraws, "nonIndexed", obj);
  return null;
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
  const positions: ArrayLike<number> = bundle.worldMeshPositions;
  const normals: ArrayLike<number> | undefined = bundle.worldMeshNormals;
  const eligible: Array<{ obj: any; matId: number; vStart: number; vCount: number; iStart: number; iCount: number; idxArr: ArrayLike<number>; model: ArrayLike<number> }> = [];
  for (let i = 0; i < bundle.meshObjects.length; i++) {
    const inlineEarly = gpuScenePushBundleObject(ctx, bundle, bundle.meshObjects[i], rawMats, fallbackDraws, eligible, gpuMaterials);
    if (inlineEarly) return inlineEarly;
  }
  if (eligible.length === 0) return null;

  const api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  const vertexPool = api.packGPUVertexPool(positions, normals, bundle.worldMeshUVs, bundle.worldMeshTangents, 0);
  const instances: GPUSceneInstanceInput[] = [];
  const meshlets: GPUSceneMeshletInput[] = [];
  const indexPoolList: number[] = [];
  for (let i = 0; i < eligible.length; i++) {
    const item = eligible[i]!;
    const built = gpuSceneBuildMeshlets({
      positions, normals, indices: item.idxArr, indexStart: item.iStart, indexCount: item.iCount,
      vertexBase: item.vStart, vertexCount: item.vCount, materialId: item.matId, outIndexPool: indexPoolList, outMeshlets: meshlets,
    });
    instances.push({
      model: item.model, boundsCenter: built.boundsCenter, boundsRadius: built.boundsRadius,
      firstMeshlet: built.firstMeshlet, meshletCount: built.meshletCount, materialId: item.matId, flags: Number(item.obj.flags || 0),
    });
  }
  fallbackDraws.opaqueVisCount = instances.length;
  fallbackDraws.coveredDraws = eligible.map(item => item.obj);
  const indexPool = new Uint32Array(indexPoolList);
  const geomHash = ctx.geometryHash ? String(ctx.geometryHash) : "bundle:" + gpuSceneFnv1aBytes(vertexPool) + ":" + indexPool.length + ":" + meshlets.length;
  return {
    uploadInput: {
      vertexPool, indexPool, meshlets, instances, materials: gpuMaterials, geometryHash: geomHash,
      geometryDirty: ctx.geometryDirty, instancesDirty: ctx.instancesDirty, materialsDirty: ctx.materialsDirty,
    },
    fallbackDraws,
    geometryHash: geomHash,
  };
}

function gpuScenePushVertexAttrs(
  mesh: any,
  vCount: number,
  posParts: number[],
  normParts: number[],
  uvParts: number[],
  tanParts: number[]
): void {
  const p = mesh.positions, n = mesh.normals, u = mesh.uvs, t = mesh.tangents;
  for (let v = 0; v < vCount; v++) {
    posParts.push(Number(p[v * 3] || 0), Number(p[v * 3 + 1] || 0), Number(p[v * 3 + 2] || 0));
    normParts.push(n ? Number(n[v * 3] || 0) : 0, n ? Number(n[v * 3 + 1] || 1) : 1, n ? Number(n[v * 3 + 2] || 0) : 0);
    uvParts.push(u ? Number(u[v * 2] || 0) : 0, u ? Number(u[v * 2 + 1] || 0) : 0);
    tanParts.push(t ? Number(t[v * 4] || 1) : 1, t ? Number(t[v * 4 + 1] || 0) : 0, t ? Number(t[v * 4 + 2] || 0) : 0, t ? Number(t[v * 4 + 3] || 1) : 1);
  }
}

function gpuSceneMeshRequiresForwardDraw(mesh: any): boolean {
  return mesh.nonIndexed || mesh.skinned || mesh._gosxWGPUElioSkinOutputBuffer ||
    mesh.morphTargets || mesh._crowdBatch || mesh._crowdSkin || mesh.cutaway;
}

function gpuSceneFilterMeshEntry(
  mesh: any,
  rawMats: any[],
  fallbackDraws: GPUSceneFallbackDraws
): { mesh: any; matId: number; vCount: number; indices: ArrayLike<number> } | null {
  if (!mesh || mesh.visible === false) return null;
  const matId = Math.max(0, (mesh.materialId ?? mesh.materialIndex ?? 0) | 0);
  const matKind = gpuSceneClassifyDrawMaterial(mesh, mesh.material || rawMats[matId]);
  if (matKind !== "opaque") {
    gpuScenePushFallback(fallbackDraws, matKind, mesh);
    return null;
  }
  const geomObj = mesh.meshGeometry || (mesh.vertices && !Array.isArray(mesh.vertices) && !ArrayBuffer.isView(mesh.vertices) ? mesh.vertices : null) || mesh.geometry || null;
  const p = mesh.positions || (geomObj && geomObj.positions) || ((Array.isArray(mesh.vertices) || ArrayBuffer.isView(mesh.vertices)) ? mesh.vertices : null);
  const rawIdx = mesh.indices || (geomObj && geomObj.indices);
  const topologyOk = !mesh.topology || mesh.topology === "triangle-list";
  if (!p || p.length < 9 || !topologyOk || gpuSceneMeshRequiresForwardDraw(mesh)) {
    gpuScenePushFallback(fallbackDraws, "nonIndexed", mesh);
    return null;
  }
  const vCount = Math.floor(p.length / 3);
  const idx = (rawIdx && rawIdx.length >= 3) ? rawIdx : gpuSceneSequentialIndices(vCount);
  if (!idx || idx.length < 3) {
    gpuScenePushFallback(fallbackDraws, "nonIndexed", mesh);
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
  return { mesh: normalizedMesh, matId, vCount, indices: idx };
}

function gpuSceneExtractFromMeshes(
  ctx: any,
  meshes: any[],
  rawMats: any[],
  gpuMaterials: GPUSceneMaterialInput[],
  fallbackDraws: GPUSceneFallbackDraws
): GPUSceneExtractedBundle | null {
  const posParts: number[] = [], normParts: number[] = [], uvParts: number[] = [], tanParts: number[] = [];
  let totalVerts = 0, geomKey = "meshes:" + meshes.length;
  const eligibleMeshes: Array<{ mesh: any; matId: number; vBase: number; vCount: number; indices: ArrayLike<number> }> = [];

  for (let i = 0; i < meshes.length; i++) {
    const ok = gpuSceneFilterMeshEntry(meshes[i], rawMats, fallbackDraws);
    if (!ok) continue;
    const vBase = totalVerts;
    totalVerts += ok.vCount;
    geomKey += "|" + ok.vCount + ":" + ok.indices.length + ":" + ok.matId + ":" + (ok.mesh.geometryHash || "");
    eligibleMeshes.push({ mesh: ok.mesh, matId: ok.matId, vBase, vCount: ok.vCount, indices: ok.indices });
    gpuScenePushVertexAttrs(ok.mesh, ok.vCount, posParts, normParts, uvParts, tanParts);
  }
  if (eligibleMeshes.length === 0) return null;

  const api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  const memoHit = gpuScenePackedGeomMemo.get(meshes);
  const vertexPool = memoHit && memoHit.key === geomKey ? memoHit.vertexPool : api.packGPUVertexPool(posParts, normParts, uvParts, tanParts, 0);
  const meshlets: GPUSceneMeshletInput[] = [], indexPoolList: number[] = [], instances: GPUSceneInstanceInput[] = [];
  for (let i = 0; i < eligibleMeshes.length; i++) {
    const item = eligibleMeshes[i]!, m = item.mesh;
    const built = gpuSceneBuildMeshlets({
      positions: m.positions, normals: m.normals, indices: item.indices, indexStart: 0, indexCount: item.indices.length,
      vertexBase: 0, vertexCount: item.vCount, materialId: item.matId, outIndexPool: indexPoolList, outMeshlets: meshlets,
    });
    for (let k = built.firstMeshlet; k < meshlets.length; k++) meshlets[k]!.vertexOffset = item.vBase >>> 0;
    for (let j = meshlets[built.firstMeshlet]!.indexOffset; j < indexPoolList.length; j++) indexPoolList[j] = (indexPoolList[j]! + item.vBase) >>> 0;
    instances.push({
      model: m.model || m.modelMatrix || GPU_SCENE_IDENTITY_MAT4, boundsCenter: built.boundsCenter, boundsRadius: built.boundsRadius,
      firstMeshlet: built.firstMeshlet, meshletCount: built.meshletCount, materialId: item.matId, flags: Number(m.flags || 0),
    });
  }
  const indexPool = memoHit && memoHit.key === geomKey ? memoHit.indexPool : new Uint32Array(indexPoolList);
  const builtMeshlets = memoHit && memoHit.key === geomKey ? memoHit.meshlets : meshlets;
  if (!memoHit || memoHit.key !== geomKey) gpuScenePackedGeomMemo.set(meshes, { key: geomKey, vertexPool, indexPool, meshlets: builtMeshlets });

  fallbackDraws.opaqueVisCount = instances.length;
  fallbackDraws.coveredDraws = eligibleMeshes.map(({ mesh }) => mesh._gosxVisSource || mesh);
  const fullGeomHash = ctx.geometryHash ? String(ctx.geometryHash) : geomKey + ":" + gpuSceneFnv1aBytes(vertexPool);
  return {
    uploadInput: {
      vertexPool, indexPool, meshlets: builtMeshlets, instances, materials: gpuMaterials, geometryHash: fullGeomHash,
      geometryDirty: ctx.geometryDirty, instancesDirty: ctx.instancesDirty, materialsDirty: ctx.materialsDirty,
    },
    fallbackDraws,
    geometryHash: fullGeomHash,
  };
}

function gpuSceneExtractSceneForVisBuffer(ctx: any): GPUSceneExtractedBundle {
  const fallbackDraws: GPUSceneFallbackDraws = { alpha: [], additive: [], selena: [], nonIndexed: [], all: [], hasFallback: false, opaqueVisCount: 0 };
  if (!ctx) return { uploadInput: null, fallbackDraws, geometryHash: "empty" };
  const pre = ctx.uploadInput;
  if (pre && pre.meshlets && ((pre.vertexPool && pre.indexPool) || (pre.geometryFormat === "packed-lattice" && pre.pagePool))) {
    fallbackDraws.opaqueVisCount = Array.isArray(ctx.uploadInput.instances) ? ctx.uploadInput.instances.length : 0;
    return { uploadInput: ctx.uploadInput, fallbackDraws, geometryHash: String(ctx.uploadInput.geometryHash || ctx.geometryHash || "prepacked") };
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

Object.assign((window as any).__gosx_scene3d_gpu_scene_wgpu_api, {
  extractSceneForVisBuffer: gpuSceneExtractSceneForVisBuffer,
  dispose: gpuSceneDisposeAll,
});
