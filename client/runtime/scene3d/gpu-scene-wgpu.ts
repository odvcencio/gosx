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
  flags?: number;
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
  geometryHash?: string | number;
  instancesHash?: string | number;
  materialsHash?: string | number;
  geometryDirty?: boolean;
  instancesDirty?: boolean;
  materialsDirty?: boolean;
  force?: boolean;
}

interface GPUSceneFallbackDraws {
  alpha: any[];
  additive: any[];
  selena: any[];
  nonIndexed: any[];
  all: any[];
  hasFallback: boolean;
  opaqueVisCount: number;
}

interface GPUSceneExtractedBundle {
  uploadInput: GPUSceneUploadInput | null;
  fallbackDraws: GPUSceneFallbackDraws;
  geometryHash: string;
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
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  viewportWidth: number;
  viewportHeight: number;
  lodErrorThreshold?: number;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number];
  groundColor?: [number, number, number];
  iblStrength?: number;
  envIntensity?: number;
  shadowMatrix?: ArrayLike<number>;
  hasShadowMap?: boolean;
  hasVSM?: boolean;
  shadowStrength?: number;
  shadowBias?: number;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface GPUSceneHostController {
  negotiate: () => GPUSceneNegotiation;
  uploadScene: (input: GPUSceneUploadInput) => boolean;
  syncScene: (input: GPUSceneUploadInput) => {
    ok: boolean;
    geometryUploaded: boolean;
    instancesUploaded: boolean;
    materialsUploaded: boolean;
    bytesUploaded: number;
  };
  preparePipelines: () => void;
  ensureHiZ: (width: number, height: number) => void;
  dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  buildHiZ: (encoder: any, depthView: any, width: number, height: number, inlineTiming?: boolean) => boolean;
  dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => boolean;
  buffers: () => {
    vertexPool: any;
    indexPool: any;
    meshlets: any;
    instancesMaterials: any;
    drawArgsAndVis: any;
    viewUniforms: any;
    viewUniformsLate: any;
  };
  hizView: () => any;
  hizLevels: () => Array<{ x: number; y: number; w: number; h: number }>;
  counts: () => {
    instanceCount: number;
    meshletCount: number;
    materialCount: number;
    totalClusterDraws: number;
    maxDrawArgs: number;
    drawIndirectByteOffset: number;
  };
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const GPU_VERTEX_STRIDE_BYTES = 32;
  const GPU_MESHLET_STRIDE_BYTES = 48;
  const GPU_INSTANCE_VEC4_STRIDE = 8; // 128 bytes
  const GPU_MATERIAL_VEC4_STRIDE = 4; // 64 bytes
  const INST_MAT_HEADER_VEC4S = 4; // 64 bytes header inside instancesMaterials
  const DRAW_ARGS_HEADER_U32S = 16; // 64 bytes header inside drawArgsAndVis
  const VIEW_UNIFORM_BYTES = 640; // 40 * vec4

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
    "    eyeAndMaxDist: vec4f,",     // xyz: eye, w: maxDist (0 = unlimited)
    "    viewportAndLod: vec4f,",    // x: w, y: h, z: lodErrorThreshold, w: minScreenExtentPx
    "    control: vec4u,",           // x: totalClusterDraws, y: phase (0=early,1=late), z: hzbMipCount, w: visBitsetWords
    "    offsets: vec4u,",           // x: instVec4Off, y: matVec4Off, z: drawArgsU32Off, w: maxDrawArgs
    "    sunDir: vec4f,",
    "    sunColor: vec4f,",
    "    ambientColor: vec4f,",
    "    hzbSizes: array<vec4u, 12>,", // x: w, y: h, z: mip, w: pad
    "    skyColor: vec4f,",          // rgb: sky zenith IBL, w: iblStrength
    "    groundColor: vec4f,",       // rgb: ground bounce IBL, w: envIntensity
    "    shadowParams: vec4f,",      // x: hasShadowMap, y: shadowStrength, z: shadowBias, w: hasVSM
    "    shadowMatrix: mat4x4f,",
    "};",
    "",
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
    "",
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
    "",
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
    "fn readInstMat4(buf: ptr<storage, array<vec4u>, read>, baseVec4: u32) -> mat4x4f {",
    "    return mat4x4f(",
    "        bitcast<vec4f>((*buf)[baseVec4 + 0u]),",
    "        bitcast<vec4f>((*buf)[baseVec4 + 1u]),",
    "        bitcast<vec4f>((*buf)[baseVec4 + 2u]),",
    "        bitcast<vec4f>((*buf)[baseVec4 + 3u])",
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
    "    let model = readInstMat4(&instancesMaterials, instBase);",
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
    "    let errThresh = view.viewportAndLod.z;",
    "    if (m.lodError > errThresh || errThresh >= m.parentError) {",
    "        if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); }",
    "        return;",
    "    }",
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
    "        if (dot(pl.xyz, worldCenter) + pl.w < -worldRadius) {",
    "            if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); }",
    "            return;",
    "        }",
    "    }",
    "    // Cone backface cull",
    "    let cone = decodeCone(m.conePacked);",
    "    if (cone.w < 0.99) {",
    "        let worldAxis = normalize((model * vec4f(cone.xyz, 0.0)).xyz);",
    "        let toCenter = normalize(worldCenter - view.eyeAndMaxDist.xyz);",
    "        if (dot(toCenter, worldAxis) >= cone.w) {",
    "            if (phase == 0u) { atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask); }",
    "            return;",
    "        }",
    "    }",
    "    // Hi-Z occlusion & subpixel cull in Late pass (or Early pass against previous Hi-Z)",
    "    if (!hizTestSphere(worldCenter, worldRadius)) {",
    "        atomicAnd(&drawArgsAndVis[prevBitWordOff], ~bitMask);",
    "        return;",
    "    }",
    "    if (phase == 1u) {",
    "        atomicOr(&drawArgsAndVis[prevBitWordOff], bitMask);",
    "    }",
    "    let drawIdx = atomicAdd(&drawArgsAndVis[phase], 1u);",
    "    if (drawIdx >= view.offsets.w) { return; }",
    "    let argBase = view.offsets.z + (phase * view.offsets.w + drawIdx) * 5u;",
    "    let triCount = m.counts & 0xffffu;",
    "    atomicStore(&drawArgsAndVis[argBase + 0u], triCount * 3u);",
    "    atomicStore(&drawArgsAndVis[argBase + 1u], 1u);",
    "    atomicStore(&drawArgsAndVis[argBase + 2u], m.indexOffset);",
    "    atomicStore(&drawArgsAndVis[argBase + 3u], 0u);",
    "    atomicStore(&drawArgsAndVis[argBase + 4u], (instId << 14u) | (localMeshlet & 0x3fffu));",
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

  function fnv1aBytes(bytes: Uint8Array): string {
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
      const tailStart = Math.max(0, len - 256);
      for (let i = tailStart; i < len; i++) {
        h2 ^= bytes[i]!;
        h2 = Math.imul(h2, 0x01000193) >>> 0;
      }
    }
    return len + ":" + h1.toString(16) + ":" + h2.toString(16);
  }

  function hashNumberArray(h: number, arr: ArrayLike<number> | undefined, len: number): number {
    if (!arr) return Math.imul(h ^ 0x9e3779b9, 0x01000193) >>> 0;
    for (let i = 0; i < len; i++) {
      const v = Math.round(((arr[i] as number) || 0) * 10000);
      h ^= v | 0;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }

  function hashInstances(instances: GPUSceneInstanceInput[]): string {
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i]!;
      h = hashNumberArray(h, inst.model, 16);
      h = hashNumberArray(h, inst.boundsCenter, 3);
      h = hashNumberArray(h, [inst.boundsRadius, inst.firstMeshlet, inst.meshletCount, inst.materialId, inst.flags || 0], 5);
    }
    return instances.length + ":" + h.toString(16);
  }

  function hashMaterials(materials: GPUSceneMaterialInput[]): string {
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < materials.length; i++) {
      const m = materials[i]!;
      h = hashNumberArray(h, m.baseColor || [1, 1, 1, 1], 4);
      h = hashNumberArray(h, m.emissive || [0, 0, 0], 3);
      h = hashNumberArray(
        h,
        [
          m.roughness !== undefined ? m.roughness : 0.5,
          m.metallic !== undefined ? m.metallic : 0,
          m.ior !== undefined ? m.ior : 1.5,
          m.clearcoat !== undefined ? m.clearcoat : 0,
          m.clearcoatRoughness !== undefined ? m.clearcoatRoughness : 0.1,
          m.albedoTex || 0,
          m.normalTex || 0,
          m.mrTex || 0,
          m.flags || 0,
        ],
        9
      );
    }
    return materials.length + ":" + h.toString(16);
  }

  function classifyDrawMaterial(obj: any, mat: any): "alpha" | "additive" | "selena" | "opaque" {
    if (
      (obj && (obj.selena || obj.selenaShader || obj.surface || obj.customShader || obj.shaderName)) ||
      (mat && (mat.selena || mat.selenaShader || mat.customWGSL || mat.shader || mat.shaderName))
    ) {
      return "selena";
    }
    const blend = String((obj && obj.blendMode) || (mat && mat.blendMode) || (mat && mat.alphaMode) || "opaque").toLowerCase();
    if (blend === "additive") return "additive";
    const opacity = mat && typeof mat.opacity === "number" ? mat.opacity : (mat && Array.isArray(mat.baseColor) && typeof mat.baseColor[3] === "number" ? mat.baseColor[3] : 1);
    if (blend === "alpha" || blend === "blend" || (mat && mat.transparent === true) || (mat && Number(mat.transmission) > 0) || opacity < 0.999) {
      return "alpha";
    }
    return "opaque";
  }

  function toGPUSceneMaterial(mat: any): GPUSceneMaterialInput {
    if (!mat || typeof mat !== "object") return {};
    const bc: [number, number, number, number] = Array.isArray(mat.baseColor)
      ? [Number(mat.baseColor[0] ?? 1), Number(mat.baseColor[1] ?? 1), Number(mat.baseColor[2] ?? 1), Number(mat.baseColor[3] ?? 1)]
      : Array.isArray(mat.color)
      ? [Number(mat.color[0] ?? 1), Number(mat.color[1] ?? 1), Number(mat.color[2] ?? 1), Number(mat.opacity ?? 1)]
      : [1, 1, 1, Number(mat.opacity ?? 1)];
    const em: [number, number, number] = Array.isArray(mat.emissive)
      ? [Number(mat.emissive[0] ?? 0), Number(mat.emissive[1] ?? 0), Number(mat.emissive[2] ?? 0)]
      : [0, 0, 0];
    return {
      baseColor: bc,
      emissive: em,
      roughness: typeof mat.roughness === "number" ? mat.roughness : 0.5,
      metallic: typeof mat.metallic === "number" ? mat.metallic : (typeof mat.metalness === "number" ? mat.metalness : 0),
      ior: typeof mat.ior === "number" ? mat.ior : 1.5,
      clearcoat: typeof mat.clearcoat === "number" ? mat.clearcoat : 0,
      clearcoatRoughness: typeof mat.clearcoatRoughness === "number" ? mat.clearcoatRoughness : 0.1,
      albedoTex: Number(mat.albedoTex || 0),
      normalTex: Number(mat.normalTex || 0),
      mrTex: Number(mat.mrTex || 0),
      flags: Number(mat.flags || 0),
    };
  }

  function buildMeshletsForTriangleRange(
    positions: ArrayLike<number>,
    normals: ArrayLike<number> | undefined,
    indices: ArrayLike<number>,
    indexStart: number,
    indexCount: number,
    vertexBase: number,
    vertexCount: number,
    materialId: number,
    outIndexPool: number[],
    outMeshlets: GPUSceneMeshletInput[]
  ): { firstMeshlet: number; meshletCount: number; boundsCenter: [number, number, number]; boundsRadius: number } {
    const firstMeshlet = outMeshlets.length;
    const totalTris = Math.floor(indexCount / 3);
    const MAX_TRIS_PER_MESHLET = 64;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (let tStart = 0; tStart < totalTris; tStart += MAX_TRIS_PER_MESHLET) {
      const tCount = Math.min(MAX_TRIS_PER_MESHLET, totalTris - tStart);
      const mIndexOffset = outIndexPool.length;
      let mMinX = Infinity, mMinY = Infinity, mMinZ = Infinity;
      let mMaxX = -Infinity, mMaxY = -Infinity, mMaxZ = -Infinity;
      let nxSum = 0, nySum = 0, nzSum = 0;
      const triNormals: number[] = [];

      for (let t = 0; t < tCount; t++) {
        const base = indexStart + (tStart + t) * 3;
        const i0 = (Number(indices[base + 0]) | 0) + vertexBase;
        const i1 = (Number(indices[base + 1]) | 0) + vertexBase;
        const i2 = (Number(indices[base + 2]) | 0) + vertexBase;
        outIndexPool.push(i0 >>> 0, i1 >>> 0, i2 >>> 0);

        const p0x = Number(positions[i0 * 3 + 0] || 0);
        const p0y = Number(positions[i0 * 3 + 1] || 0);
        const p0z = Number(positions[i0 * 3 + 2] || 0);
        const p1x = Number(positions[i1 * 3 + 0] || 0);
        const p1y = Number(positions[i1 * 3 + 1] || 0);
        const p1z = Number(positions[i1 * 3 + 2] || 0);
        const p2x = Number(positions[i2 * 3 + 0] || 0);
        const p2y = Number(positions[i2 * 3 + 1] || 0);
        const p2z = Number(positions[i2 * 3 + 2] || 0);

        for (const [px, py, pz] of [[p0x, p0y, p0z], [p1x, p1y, p1z], [p2x, p2y, p2z]] as const) {
          if (px < mMinX) mMinX = px;
          if (py < mMinY) mMinY = py;
          if (pz < mMinZ) mMinZ = pz;
          if (px > mMaxX) mMaxX = px;
          if (py > mMaxY) mMaxY = py;
          if (pz > mMaxZ) mMaxZ = pz;
        }

        const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
        const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;
        let fnx = e1y * e2z - e1z * e2y;
        let fny = e1z * e2x - e1x * e2z;
        let fnz = e1x * e2y - e1y * e2x;
        const fnLen = Math.hypot(fnx, fny, fnz);
        if (fnLen > 1e-8) {
          fnx /= fnLen; fny /= fnLen; fnz /= fnLen;
        } else if (normals) {
          fnx = Number(normals[i0 * 3 + 0] || 0);
          fny = Number(normals[i0 * 3 + 1] || 1);
          fnz = Number(normals[i0 * 3 + 2] || 0);
        } else {
          fnx = 0; fny = 1; fnz = 0;
        }
        nxSum += fnx; nySum += fny; nzSum += fnz;
        triNormals.push(fnx, fny, fnz);
      }

      if (mMinX < minX) minX = mMinX;
      if (mMinY < minY) minY = mMinY;
      if (mMinZ < minZ) minZ = mMinZ;
      if (mMaxX > maxX) maxX = mMaxX;
      if (mMaxY > maxY) maxY = mMaxY;
      if (mMaxZ > maxZ) maxZ = mMaxZ;

      const cx = (mMinX + mMaxX) * 0.5;
      const cy = (mMinY + mMaxY) * 0.5;
      const cz = (mMinZ + mMaxZ) * 0.5;
      const radius = Math.max(0.001, Math.hypot(mMaxX - cx, mMaxY - cy, mMaxZ - cz));

      const axisLen = Math.hypot(nxSum, nySum, nzSum);
      const ax = axisLen > 1e-6 ? nxSum / axisLen : 0;
      const ay = axisLen > 1e-6 ? nySum / axisLen : 1;
      const az = axisLen > 1e-6 ? nzSum / axisLen : 0;
      let minDot = 1.0;
      for (let t = 0; t < tCount; t++) {
        const d = ax * triNormals[t * 3]! + ay * triNormals[t * 3 + 1]! + az * triNormals[t * 3 + 2]!;
        if (d < minDot) minDot = d;
      }
      // Cone culling test: dot(toCenter, axis) >= sin(halfAngle); disable if wide (> 180 deg)
      const coneSin = minDot <= 0 ? 1.0 : Math.min(0.98, Math.sqrt(Math.max(0, 1 - minDot * minDot)) + 0.05);
      const toI8 = (v: number): number => Math.max(-127, Math.min(127, Math.round(v * 127)));

      outMeshlets.push({
        boundsCenter: [cx, cy, cz],
        boundsRadius: radius,
        coneAxisI8: [toI8(ax), toI8(ay), toI8(az), toI8(coneSin)],
        vertexOffset: vertexBase >>> 0,
        indexOffset: mIndexOffset >>> 0,
        vertexCount: Math.min(65535, vertexCount),
        triangleCount: tCount,
        lodError: 0,
        parentError: 1e6,
        materialId: materialId >>> 0,
        level: 0,
      });
    }

    const bCx = Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0;
    const bCy = Number.isFinite(minY) ? (minY + maxY) * 0.5 : 0;
    const bCz = Number.isFinite(minZ) ? (minZ + maxZ) * 0.5 : 0;
    const bRad = Number.isFinite(minX) ? Math.max(0.001, Math.hypot(maxX - bCx, maxY - bCy, maxZ - bCz)) : 1;
    return {
      firstMeshlet,
      meshletCount: outMeshlets.length - firstMeshlet,
      boundsCenter: [bCx, bCy, bCz],
      boundsRadius: bRad,
    };
  }

  const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const packedGeometryMemo = new WeakMap<object, { key: string; vertexPool: Uint8Array; indexPool: Uint32Array; meshlets: GPUSceneMeshletInput[] }>();

  function extractSceneForVisBuffer(ctx: any): GPUSceneExtractedBundle {
    const fallbackDraws: GPUSceneFallbackDraws = {
      alpha: [],
      additive: [],
      selena: [],
      nonIndexed: [],
      all: [],
      hasFallback: false,
      opaqueVisCount: 0,
    };
    const pushFallback = (kind: "alpha" | "additive" | "selena" | "nonIndexed", entry: any): void => {
      fallbackDraws[kind].push(entry);
      fallbackDraws.all.push(entry);
      fallbackDraws.hasFallback = true;
    };

    if (!ctx) {
      return { uploadInput: null, fallbackDraws, geometryHash: "empty" };
    }

    // Fast path: caller already supplied packed GPUSceneUploadInput
    if (ctx.uploadInput && ctx.uploadInput.vertexPool && ctx.uploadInput.indexPool && ctx.uploadInput.meshlets) {
      fallbackDraws.opaqueVisCount = Array.isArray(ctx.uploadInput.instances) ? ctx.uploadInput.instances.length : 0;
      return {
        uploadInput: ctx.uploadInput,
        fallbackDraws,
        geometryHash: String(ctx.uploadInput.geometryHash || ctx.geometryHash || "prepacked"),
      };
    }

    const bundle = ctx.bundle || ctx.scene || ctx;
    const rawMats: any[] = Array.isArray(ctx.materials) ? ctx.materials : (Array.isArray(bundle.materials) ? bundle.materials : []);
    const gpuMaterials: GPUSceneMaterialInput[] = rawMats.length > 0 ? rawMats.map(toGPUSceneMaterial) : [{}];

    // Check explicit surfaces / alpha / additive drawLists passed from webgpu.ts
    if (bundle && Array.isArray(bundle.surfaces)) {
      for (let i = 0; i < bundle.surfaces.length; i++) {
        pushFallback("selena", bundle.surfaces[i]);
      }
    }
    if (ctx.drawList) {
      if (Array.isArray(ctx.drawList.alpha)) {
        for (let i = 0; i < ctx.drawList.alpha.length; i++) pushFallback("alpha", ctx.drawList.alpha[i]);
      }
      if (Array.isArray(ctx.drawList.additive)) {
        for (let i = 0; i < ctx.drawList.additive.length; i++) pushFallback("additive", ctx.drawList.additive[i]);
      }
    }
    if (ctx.instancedDrawList) {
      if (Array.isArray(ctx.instancedDrawList.alpha)) {
        for (let i = 0; i < ctx.instancedDrawList.alpha.length; i++) pushFallback("alpha", ctx.instancedDrawList.alpha[i]);
      }
      if (Array.isArray(ctx.instancedDrawList.additive)) {
        for (let i = 0; i < ctx.instancedDrawList.additive.length; i++) pushFallback("additive", ctx.instancedDrawList.additive[i]);
      }
    }

    const instances: GPUSceneInstanceInput[] = [];
    const meshlets: GPUSceneMeshletInput[] = [];
    const indexPoolList: number[] = [];

    // Path A: GoSX bundle.worldMeshPositions + bundle.meshObjects
    if (bundle && bundle.worldMeshPositions && Array.isArray(bundle.meshObjects)) {
      const positions: ArrayLike<number> = bundle.worldMeshPositions;
      const normals: ArrayLike<number> | undefined = bundle.worldMeshNormals;
      const uvs: ArrayLike<number> | undefined = bundle.worldMeshUVs;
      const tangents: ArrayLike<number> | undefined = bundle.worldMeshTangents;
      const indices: ArrayLike<number> | undefined = bundle.worldMeshIndices;
      const objs: any[] = bundle.meshObjects;

      const eligible: Array<{ obj: any; matId: number; vStart: number; vCount: number; iStart: number; iCount: number; model: ArrayLike<number> }> = [];
      for (let i = 0; i < objs.length; i++) {
        const obj = objs[i];
        if (!obj || obj.visible === false || obj.viewCulled === true) continue;
        const matId = Math.max(0, (obj.materialIndex ?? obj.materialId ?? 0) | 0);
        const mat = rawMats[matId];
        const matKind = classifyDrawMaterial(obj, mat);
        if (matKind !== "opaque") {
          // Avoid duplicate fallback push if ctx.drawList already provided alpha/additive
          if (!ctx.drawList || matKind === "selena") {
            pushFallback(matKind, obj);
          }
          continue;
        }
        const iCount = Number(obj.indexCount || 0);
        const iStart = Number(obj.indexStart ?? obj.firstIndex ?? 0);
        const hasIndices = Boolean(indices && iCount >= 3 && obj.nonIndexed !== true && (!obj.topology || obj.topology === "triangle-list"));
        if (!hasIndices || obj.skinned || obj.morphTargets) {
          pushFallback("nonIndexed", obj);
          continue;
        }
        eligible.push({
          obj,
          matId,
          vStart: Number(obj.vertexStart ?? obj.baseVertex ?? 0) | 0,
          vCount: Number(obj.vertexCount ?? Math.floor(positions.length / 3)) | 0,
          iStart,
          iCount,
          model: obj.modelMatrix || obj.model || obj.transform || IDENTITY_MAT4,
        });
      }

      if (eligible.length > 0) {
        const vertexPool = packGPUVertexPool(positions, normals, uvs, tangents, 0);
        for (let i = 0; i < eligible.length; i++) {
          const item = eligible[i]!;
          const built = buildMeshletsForTriangleRange(
            positions,
            normals,
            indices!,
            item.iStart,
            item.iCount,
            item.vStart,
            item.vCount,
            item.matId,
            indexPoolList,
            meshlets
          );
          instances.push({
            model: item.model,
            boundsCenter: built.boundsCenter,
            boundsRadius: built.boundsRadius,
            firstMeshlet: built.firstMeshlet,
            meshletCount: built.meshletCount,
            materialId: item.matId,
            flags: Number(item.obj.flags || 0),
          });
        }
        fallbackDraws.opaqueVisCount = instances.length;
        const indexPool = new Uint32Array(indexPoolList);
        const geomHash = ctx.geometryHash
          ? String(ctx.geometryHash)
          : "bundle:" + fnv1aBytes(vertexPool) + ":" + indexPool.length + ":" + meshlets.length;
        return {
          uploadInput: {
            vertexPool,
            indexPool,
            meshlets,
            instances,
            materials: gpuMaterials,
            geometryHash: geomHash,
            geometryDirty: ctx.geometryDirty,
            instancesDirty: ctx.instancesDirty,
            materialsDirty: ctx.materialsDirty,
          },
          fallbackDraws,
          geometryHash: geomHash,
        };
      }
    }

    // Path B: Direct meshes array: [{ positions, normals, uvs, tangents, indices, model, materialId, blendMode, selenaShader, ... }]
    const meshes: any[] | null = Array.isArray(ctx.meshes) ? ctx.meshes : (Array.isArray(bundle.meshes) ? bundle.meshes : null);
    if (meshes && meshes.length > 0) {
      const posParts: number[] = [];
      const normParts: number[] = [];
      const uvParts: number[] = [];
      const tanParts: number[] = [];
      let totalVerts = 0;

      // Key geometry hash by static mesh vertex/index content (excludes per-instance model transform!)
      let geomKey = "meshes:" + meshes.length;
      const eligibleMeshes: Array<{ mesh: any; matId: number; vBase: number; vCount: number }> = [];

      for (let i = 0; i < meshes.length; i++) {
        const mesh = meshes[i];
        if (!mesh || mesh.visible === false) continue;
        const matId = Math.max(0, (mesh.materialId ?? mesh.materialIndex ?? 0) | 0);
        const mat = mesh.material || rawMats[matId];
        const matKind = classifyDrawMaterial(mesh, mat);
        if (matKind !== "opaque") {
          pushFallback(matKind, mesh);
          continue;
        }
        const indices = mesh.indices;
        const positions = mesh.positions;
        const hasIndices = Boolean(
          positions &&
            positions.length >= 9 &&
            indices &&
            indices.length >= 3 &&
            mesh.nonIndexed !== true &&
            (!mesh.topology || mesh.topology === "triangle-list")
        );
        if (!hasIndices || mesh.skinned || mesh.morphTargets) {
          pushFallback("nonIndexed", mesh);
          continue;
        }
        const vCount = Math.floor(positions.length / 3);
        const vBase = totalVerts;
        totalVerts += vCount;
        geomKey += "|" + vCount + ":" + indices.length + ":" + matId + ":" + (mesh.geometryHash || "");
        eligibleMeshes.push({ mesh, matId, vBase, vCount });

        const n = mesh.normals;
        const u = mesh.uvs;
        const t = mesh.tangents;
        for (let v = 0; v < vCount; v++) {
          posParts.push(Number(positions[v * 3 + 0] || 0), Number(positions[v * 3 + 1] || 0), Number(positions[v * 3 + 2] || 0));
          normParts.push(n ? Number(n[v * 3 + 0] || 0) : 0, n ? Number(n[v * 3 + 1] || 1) : 1, n ? Number(n[v * 3 + 2] || 0) : 0);
          uvParts.push(u ? Number(u[v * 2 + 0] || 0) : 0, u ? Number(u[v * 2 + 1] || 0) : 0);
          tanParts.push(t ? Number(t[v * 4 + 0] || 1) : 1, t ? Number(t[v * 4 + 1] || 0) : 0, t ? Number(t[v * 4 + 2] || 0) : 0, t ? Number(t[v * 4 + 3] || 1) : 1);
        }
      }

      if (eligibleMeshes.length > 0) {
        const memoTarget = Array.isArray(meshes) ? meshes : null;
        const memoHit = memoTarget ? packedGeometryMemo.get(memoTarget) : undefined;
        let vertexPool: Uint8Array;
        let indexPool: Uint32Array;
        let builtMeshlets: GPUSceneMeshletInput[];
        const builtPerMesh: Array<{ firstMeshlet: number; meshletCount: number; boundsCenter: [number, number, number]; boundsRadius: number }> = [];

        // Build meshlet metadata and geometry pools (memoized when static mesh array & key unchanged)
        vertexPool = memoHit && memoHit.key === geomKey
          ? memoHit.vertexPool
          : packGPUVertexPool(posParts, normParts, uvParts, tanParts, 0);

        for (let i = 0; i < eligibleMeshes.length; i++) {
          const item = eligibleMeshes[i]!;
          const m = item.mesh;
          const built = buildMeshletsForTriangleRange(
            m.positions,
            m.normals,
            m.indices,
            0,
            m.indices.length,
            0,
            item.vCount,
            item.matId,
            indexPoolList,
            meshlets
          );
          // Adjust vertex offsets of generated meshlets to global vertex pool base
          for (let k = built.firstMeshlet; k < meshlets.length; k++) {
            const ml = meshlets[k]!;
            ml.vertexOffset = item.vBase >>> 0;
          }
          // Offset generated indices by vBase
          const idxStart = meshlets[built.firstMeshlet]!.indexOffset;
          for (let j = idxStart; j < indexPoolList.length; j++) {
            indexPoolList[j] = (indexPoolList[j]! + item.vBase) >>> 0;
          }
          builtPerMesh.push(built);
        }

        indexPool = memoHit && memoHit.key === geomKey ? memoHit.indexPool : new Uint32Array(indexPoolList);
        builtMeshlets = memoHit && memoHit.key === geomKey ? memoHit.meshlets : meshlets;
        if (memoTarget && (!memoHit || memoHit.key !== geomKey)) {
          packedGeometryMemo.set(memoTarget, { key: geomKey, vertexPool, indexPool, meshlets: builtMeshlets });
        }

        for (let i = 0; i < eligibleMeshes.length; i++) {
          const item = eligibleMeshes[i]!;
          const built = builtPerMesh[i]!;
          instances.push({
            model: item.mesh.model || item.mesh.modelMatrix || IDENTITY_MAT4,
            boundsCenter: built.boundsCenter,
            boundsRadius: built.boundsRadius,
            firstMeshlet: built.firstMeshlet,
            meshletCount: built.meshletCount,
            materialId: item.matId,
            flags: Number(item.mesh.flags || 0),
          });
        }

        fallbackDraws.opaqueVisCount = instances.length;
        const fullGeomHash = ctx.geometryHash ? String(ctx.geometryHash) : geomKey + ":" + fnv1aBytes(vertexPool);
        return {
          uploadInput: {
            vertexPool,
            indexPool,
            meshlets: builtMeshlets,
            instances,
            materials: gpuMaterials,
            geometryHash: fullGeomHash,
            geometryDirty: ctx.geometryDirty,
            instancesDirty: ctx.instancesDirty,
            materialsDirty: ctx.materialsDirty,
          },
          fallbackDraws,
          geometryHash: fullGeomHash,
        };
      }
    }

    return { uploadInput: null, fallbackDraws, geometryHash: "empty" };
  }

  const activeHostsByDevice = new WeakMap<object, GPUSceneHostController>();
  const allActiveHosts = new Set<GPUSceneHostController>();

  function createGPUSceneHost(resources: any): GPUSceneHostController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;

    let disposed = false;
    let vertexPoolBuf: any = null;
    let indexPoolBuf: any = null;
    let meshletsBuf: any = null;
    let instancesMaterialsBuf: any = null;
    let drawArgsAndVisBuf: any = null;
    let viewUniformBuf: any = null;
    let viewUniformBufLate: any = null;
    let hizTexture: any = null;
    let hizFullView: any = null;
    let hizMipViews: any[] = [];
    let hizW = 0;
    let hizH = 0;
    let hizLevelList: Array<{ x: number; y: number; w: number; h: number }> = [];

    let cullLayout: any = null;
    let cullPipeline: any = null;
    let hizSeedLayout: any = null;
    let hizSeedPipeline: any = null;
    let hizDownLayout: any = null;
    let hizDownPipeline: any = null;

    let instanceCount = 0;
    let meshletCount = 0;
    let materialCount = 0;
    let totalClusterDraws = 0;
    let instVec4Offset = INST_MAT_HEADER_VEC4S;
    let matVec4Offset = INST_MAT_HEADER_VEC4S;
    let drawArgsU32Offset = DRAW_ARGS_HEADER_U32S;
    let maxDrawArgs = 1024;
    let cullDispatches = 0;
    let hizBuilds = 0;

    // Dirty tracking state for zero per-frame re-upload of static geometry
    let lastGeomHash: string | null = null;
    let lastInstHash: string | null = null;
    let lastMatHash: string | null = null;
    let lastInstCount = -1;
    let lastMatCount = -1;
    let lastTotalClusterDraws = -1;
    let geometryUploads = 0;
    let geometryCacheHits = 0;
    let instanceUploads = 0;
    let instanceCacheHits = 0;
    let materialUploads = 0;
    let materialCacheHits = 0;
    let ssboBytesUploaded = 0;
    let lastFrameUploadSkipped = false;

    function destroyBuf(b: any): void {
      if (b && typeof b.destroy === "function") {
        try {
          b.destroy();
        } catch (_e) {}
      }
    }

    function ensureStorageBuf(device: any, existing: any, label: string, byteSize: number, extraUsage = 0): any {
      const aligned = Math.max(64, Math.ceil(byteSize / 16) * 16);
      if (existing && existing.size >= aligned) return existing;
      destroyBuf(existing);
      return device.createBuffer({
        label,
        size: aligned,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | extraUsage,
      });
    }

    function negotiate(): GPUSceneNegotiation {
      return negotiateGPUSceneSupport(resolveDevice());
    }

    function preparePipelines(): void {
      if (disposed) return;
      const device = resolveDevice();
      if (!device || !negotiateGPUSceneSupport(device).supported) return;

      if (!cullLayout) {
        cullLayout = device.createBindGroupLayout({
          label: "gosx-gpusecene-cull",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
          ],
        });
        const mod = device.createShaderModule({ label: "gosx-gpusecene-cull-wgsl", code: WGSL_GPU_SCENE_CULL_CS });
        cullPipeline = device.createComputePipeline({
          label: "gosx-gpusecene-cull-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [cullLayout] }),
          compute: { module: mod, entryPoint: "cullClusters" },
        });
      }

      if (!hizSeedLayout) {
        hizSeedLayout = device.createBindGroupLayout({
          label: "gosx-gpusecene-hiz-seed",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
          ],
        });
        const mod = device.createShaderModule({ label: "gosx-gpusecene-hiz-seed-wgsl", code: WGSL_GPU_SCENE_HIZ_SEED_CS });
        hizSeedPipeline = device.createComputePipeline({
          label: "gosx-gpusecene-hiz-seed-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [hizSeedLayout] }),
          compute: { module: mod, entryPoint: "seedHiZ" },
        });
      }

      if (!hizDownLayout) {
        hizDownLayout = device.createBindGroupLayout({
          label: "gosx-gpusecene-hiz-down",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
          ],
        });
        const mod = device.createShaderModule({ label: "gosx-gpusecene-hiz-down-wgsl", code: WGSL_GPU_SCENE_HIZ_DOWNSAMPLE_CS });
        hizDownPipeline = device.createComputePipeline({
          label: "gosx-gpusecene-hiz-down-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [hizDownLayout] }),
          compute: { module: mod, entryPoint: "downsampleHiZ" },
        });
      }

      if (!viewUniformBuf) {
        viewUniformBuf = device.createBuffer({
          label: "gosx-gpusecene-view",
          size: VIEW_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      if (!viewUniformBufLate) {
        viewUniformBufLate = device.createBuffer({
          label: "gosx-gpusecene-view-late",
          size: VIEW_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
    }

    function ensureHiZ(width: number, height: number): void {
      if (disposed) return;
      const device = resolveDevice();
      if (!device) return;
      const w = Math.max(2, Math.floor(width));
      const h = Math.max(2, Math.floor(height));
      if (hizTexture && hizW === w && hizH === h) return;
      if (hizTexture && typeof hizTexture.destroy === "function") hizTexture.destroy();
      hizW = w;
      hizH = h;
      hizLevelList = computeHiZLevels(w, h);
      const texW = hizLevelList[0]!.w;
      const texH = hizLevelList[0]!.h;
      hizTexture = device.createTexture({
        label: "gosx-gpusecene-hiz",
        size: { width: texW, height: texH, depthOrArrayLayers: 1 },
        mipLevelCount: hizLevelList.length,
        format: "r32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
      hizFullView = hizTexture.createView({ baseMipLevel: 0, mipLevelCount: hizLevelList.length });
      hizMipViews = hizLevelList.map((_lv, i) => hizTexture.createView({ baseMipLevel: i, mipLevelCount: 1 }));
    }

    function syncScene(input: GPUSceneUploadInput): {
      ok: boolean;
      geometryUploaded: boolean;
      instancesUploaded: boolean;
      materialsUploaded: boolean;
      bytesUploaded: number;
    } {
      if (disposed || !input) {
        return { ok: false, geometryUploaded: false, instancesUploaded: false, materialsUploaded: false, bytesUploaded: 0 };
      }
      const device = resolveDevice();
      if (!device) {
        return { ok: false, geometryUploaded: false, instancesUploaded: false, materialsUploaded: false, bytesUploaded: 0 };
      }
      preparePipelines();

      const force = input.force === true;
      const vBytes = input.vertexPool instanceof Uint8Array ? input.vertexPool : new Uint8Array(input.vertexPool);
      const iBytes =
        input.indexPool instanceof Uint32Array
          ? new Uint8Array(input.indexPool.buffer, input.indexPool.byteOffset, input.indexPool.byteLength)
          : input.indexPool instanceof Uint8Array
          ? input.indexPool
          : new Uint8Array(input.indexPool);
      const mBytes = Array.isArray(input.meshlets)
        ? packGPUMeshletDescs(input.meshlets)
        : input.meshlets instanceof Uint8Array
        ? input.meshlets
        : new Uint8Array(input.meshlets);

      meshletCount = Array.isArray(input.meshlets)
        ? input.meshlets.length
        : input.meshletCount || Math.floor(mBytes.byteLength / GPU_MESHLET_STRIDE_BYTES);
      instanceCount = input.instances.length;
      materialCount = Math.max(1, input.materials.length);
      totalClusterDraws = 0;
      for (let i = 0; i < input.instances.length; i++) {
        totalClusterDraws += Math.max(0, input.instances[i]!.meshletCount | 0);
      }

      const geomHash =
        input.geometryHash !== undefined
          ? String(input.geometryHash)
          : fnv1aBytes(vBytes) + "|" + fnv1aBytes(iBytes) + "|" + fnv1aBytes(mBytes);
      const instHash = input.instancesHash !== undefined ? String(input.instancesHash) : hashInstances(input.instances);
      const matHash = input.materialsHash !== undefined ? String(input.materialsHash) : hashMaterials(input.materials);

      const geomClean = !force && input.geometryDirty !== true && Boolean(vertexPoolBuf && indexPoolBuf && meshletsBuf) &&
        (input.geometryDirty === false || geomHash === lastGeomHash);
      const instClean = !force && input.instancesDirty !== true && Boolean(instancesMaterialsBuf) &&
        instanceCount === lastInstCount && (input.instancesDirty === false || instHash === lastInstHash);
      const matClean = !force && input.materialsDirty !== true && Boolean(instancesMaterialsBuf) &&
        materialCount === lastMatCount && (input.materialsDirty === false || matHash === lastMatHash);

      let geometryUploaded = false;
      let instancesUploaded = false;
      let materialsUploaded = false;
      let bytesUploaded = 0;

      if (geomClean) {
        geometryCacheHits++;
      } else {
        vertexPoolBuf = ensureStorageBuf(device, vertexPoolBuf, "gosx-gpusecene-vertex-pool", vBytes.byteLength);
        indexPoolBuf = ensureStorageBuf(device, indexPoolBuf, "gosx-gpusecene-index-pool", iBytes.byteLength, GPUBufferUsage.INDEX);
        meshletsBuf = ensureStorageBuf(device, meshletsBuf, "gosx-gpusecene-meshlets", mBytes.byteLength);
        device.queue.writeBuffer(vertexPoolBuf, 0, vBytes);
        device.queue.writeBuffer(indexPoolBuf, 0, iBytes);
        device.queue.writeBuffer(meshletsBuf, 0, mBytes);
        bytesUploaded += vBytes.byteLength + iBytes.byteLength + mBytes.byteLength;
        lastGeomHash = geomHash;
        geometryUploads++;
        geometryUploaded = true;
      }

      if (instClean && matClean) {
        instanceCacheHits++;
        materialCacheHits++;
      } else {
        const packedIM = packInstancesMaterialsBuffer(input.instances, input.materials);
        instVec4Offset = packedIM.instanceVec4Offset;
        matVec4Offset = packedIM.materialVec4Offset;
        const neededBytes = packedIM.data.byteLength;
        const canPartialUpdate = Boolean(
          !force &&
            instancesMaterialsBuf &&
            instancesMaterialsBuf.size >= neededBytes &&
            instanceCount === lastInstCount &&
            materialCount === lastMatCount
        );

        if (canPartialUpdate) {
          if (!instClean) {
            const instByteStart = instVec4Offset * 16;
            const instByteEnd = matVec4Offset * 16;
            device.queue.writeBuffer(instancesMaterialsBuf, instByteStart, packedIM.data.subarray(instByteStart, instByteEnd));
            bytesUploaded += instByteEnd - instByteStart;
            lastInstHash = instHash;
            instanceUploads++;
            instancesUploaded = true;
          } else {
            instanceCacheHits++;
          }
          if (!matClean) {
            const matByteStart = matVec4Offset * 16;
            device.queue.writeBuffer(instancesMaterialsBuf, matByteStart, packedIM.data.subarray(matByteStart));
            bytesUploaded += packedIM.data.byteLength - matByteStart;
            lastMatHash = matHash;
            materialUploads++;
            materialsUploaded = true;
          } else {
            materialCacheHits++;
          }
        } else {
          instancesMaterialsBuf = ensureStorageBuf(device, instancesMaterialsBuf, "gosx-gpusecene-instances-materials", neededBytes);
          device.queue.writeBuffer(instancesMaterialsBuf, 0, packedIM.data);
          bytesUploaded += packedIM.data.byteLength;
          lastInstHash = instHash;
          lastMatHash = matHash;
          lastInstCount = instanceCount;
          lastMatCount = materialCount;
          instanceUploads++;
          materialUploads++;
          instancesUploaded = true;
          materialsUploaded = true;
        }
      }

      const bitsetWords = Math.max(1, Math.ceil(Math.max(1, totalClusterDraws) / 32));
      drawArgsU32Offset = DRAW_ARGS_HEADER_U32S + bitsetWords;
      maxDrawArgs = Math.max(64, totalClusterDraws);
      const drawArgsBytes = (drawArgsU32Offset + maxDrawArgs * 2 * 5) * 4;
      const needResetVis =
        !drawArgsAndVisBuf ||
        drawArgsAndVisBuf.size < drawArgsBytes ||
        geometryUploaded ||
        totalClusterDraws !== lastTotalClusterDraws ||
        force;
      drawArgsAndVisBuf = ensureStorageBuf(
        device,
        drawArgsAndVisBuf,
        "gosx-gpusecene-draw-args-vis",
        drawArgsBytes,
        GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
      );
      if (needResetVis) {
        device.queue.writeBuffer(drawArgsAndVisBuf, 0, new Uint32Array(drawArgsU32Offset));
        lastTotalClusterDraws = totalClusterDraws;
      }

      ssboBytesUploaded += bytesUploaded;
      lastFrameUploadSkipped = !geometryUploaded && !instancesUploaded && !materialsUploaded;
      return { ok: true, geometryUploaded, instancesUploaded, materialsUploaded, bytesUploaded };
    }

    function uploadScene(input: GPUSceneUploadInput): boolean {
      return syncScene(input).ok;
    }

    function invertMat4(m: ArrayLike<number>): Float32Array {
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
      if (Math.abs(det) < 1e-12) {
        out[0] = out[5] = out[10] = out[15] = 1;
        return out;
      }
      det = 1.0 / det;
      out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
      out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
      out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
      out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
      out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
      out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
      out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
      out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
      out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
      out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
      out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
      out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
      out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
      out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
      out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
      out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
      return out;
    }

    function writeViewUniforms(frame: GPUSceneCullFrameInput, phase: number, targetBuf: any): void {
      const device = resolveDevice();
      if (!device || !targetBuf) return;
      const buf = new ArrayBuffer(VIEW_UNIFORM_BYTES);
      const f32 = new Float32Array(buf);
      const u32 = new Uint32Array(buf);

      for (let i = 0; i < 16; i++) {
        f32[i] = frame.viewProj[i] ?? (i % 5 === 0 ? 1 : 0);
      }
      f32.set(invertMat4(frame.viewProj), 16);
      const planes = extractFrustumPlanes(frame.viewProj);
      f32.set(planes, 32);
      f32[56] = frame.eye[0];
      f32[57] = frame.eye[1];
      f32[58] = frame.eye[2];
      f32[59] = frame.maxDistance || 0;
      f32[60] = Math.max(1, frame.viewportWidth);
      f32[61] = Math.max(1, frame.viewportHeight);
      f32[62] = frame.lodErrorThreshold !== undefined ? frame.lodErrorThreshold : 0.0;
      f32[63] = frame.minScreenExtentPx !== undefined ? frame.minScreenExtentPx : 1.0;

      const bitsetWords = Math.max(1, Math.ceil(Math.max(1, totalClusterDraws) / 32));
      u32[64] = totalClusterDraws >>> 0;
      u32[65] = phase >>> 0;
      u32[66] = hizLevelList.length >>> 0;
      u32[67] = bitsetWords >>> 0;
      u32[68] = instVec4Offset >>> 0;
      u32[69] = matVec4Offset >>> 0;
      u32[70] = drawArgsU32Offset >>> 0;
      u32[71] = maxDrawArgs >>> 0;

      const sd = frame.sunDir || [0.5, 0.8, 0.3];
      const sc = frame.sunColor || [3.0, 2.85, 2.6];
      const ac = frame.ambientColor || [0.18, 0.22, 0.28];
      f32[72] = sd[0];
      f32[73] = sd[1];
      f32[74] = sd[2];
      f32[75] = 1.0;
      f32[76] = sc[0];
      f32[77] = sc[1];
      f32[78] = sc[2];
      f32[79] = 1.0;
      f32[80] = ac[0];
      f32[81] = ac[1];
      f32[82] = ac[2];
      f32[83] = 1.0;

      for (let m = 0; m < hizLevelList.length && m < 12; m++) {
        const lv = hizLevelList[m]!;
        u32[84 + m * 4 + 0] = lv.w >>> 0;
        u32[84 + m * 4 + 1] = lv.h >>> 0;
        u32[84 + m * 4 + 2] = m >>> 0;
        u32[84 + m * 4 + 3] = 0;
      }

      const sky = frame.skyColor || [0.42, 0.62, 0.92];
      const ground = frame.groundColor || [0.14, 0.12, 0.10];
      f32[132] = sky[0];
      f32[133] = sky[1];
      f32[134] = sky[2];
      f32[135] = frame.iblStrength !== undefined ? frame.iblStrength : 1.0;
      f32[136] = ground[0];
      f32[137] = ground[1];
      f32[138] = ground[2];
      f32[139] = frame.envIntensity !== undefined ? frame.envIntensity : 1.0;
      f32[140] = frame.hasShadowMap ? 1.0 : 0.0;
      f32[141] = frame.shadowStrength !== undefined ? frame.shadowStrength : 1.0;
      f32[142] = frame.shadowBias !== undefined ? frame.shadowBias : 0.002;
      f32[143] = frame.hasVSM ? 1.0 : 0.0;
      if (frame.shadowMatrix) {
        for (let i = 0; i < 16; i++) f32[144 + i] = frame.shadowMatrix[i] ?? (i % 5 === 0 ? 1 : 0);
      } else {
        for (let i = 0; i < 16; i++) f32[144 + i] = i % 5 === 0 ? 1 : 0;
      }

      device.queue.writeBuffer(targetBuf, 0, buf);
    }

    function runCullPhase(encoder: any, frame: GPUSceneCullFrameInput, phase: number): boolean {
      if (disposed || !encoder || totalClusterDraws <= 0) return false;
      const device = resolveDevice();
      if (!device || !cullPipeline || !drawArgsAndVisBuf) return false;
      ensureHiZ(frame.viewportWidth, frame.viewportHeight);
      if (!hizFullView) return false;

      // Zero atomic draw counter AND this phase's indirect draw slots before dispatching.
      device.queue.writeBuffer(drawArgsAndVisBuf, phase * 4, new Uint32Array([0]));
      const phaseSliceU32Offset = drawArgsU32Offset + phase * maxDrawArgs * 5;
      const phaseSliceBytes = maxDrawArgs * 5 * 4;
      if (typeof encoder.clearBuffer === "function") {
        encoder.clearBuffer(drawArgsAndVisBuf, phaseSliceU32Offset * 4, phaseSliceBytes);
      } else {
        device.queue.writeBuffer(drawArgsAndVisBuf, phaseSliceU32Offset * 4, new Uint32Array(maxDrawArgs * 5));
      }

      const uniformTarget = phase === 0 ? viewUniformBuf : viewUniformBufLate;
      writeViewUniforms(frame, phase, uniformTarget);

      const bg = device.createBindGroup({
        layout: cullLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformTarget } },
          { binding: 1, resource: { buffer: meshletsBuf } },
          { binding: 2, resource: { buffer: instancesMaterialsBuf } },
          { binding: 3, resource: { buffer: drawArgsAndVisBuf } },
          { binding: 4, resource: hizFullView },
        ],
      });

      const passDesc: Record<string, unknown> = { label: phase === 0 ? "gosx-gpusecene-cull-early" : "gosx-gpusecene-cull-late" };
      if (frame.timestampWrites && !frame.inlineTiming) passDesc.timestampWrites = frame.timestampWrites;
      const pass = encoder.beginComputePass(passDesc);
      pass.setPipeline(cullPipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(totalClusterDraws / 64), 1, 1);
      pass.end();
      cullDispatches++;
      return true;
    }

    function buildHiZ(encoder: any, depthView: any, width: number, height: number, inlineTiming = false): boolean {
      if (disposed || !encoder || !depthView) return false;
      const device = resolveDevice();
      if (!device || !hizSeedPipeline || !hizDownPipeline) return false;
      ensureHiZ(width, height);
      if (hizMipViews.length === 0) return false;

      // Mip 0 from depth texture
      const seedDesc: Record<string, unknown> = { label: "gosx-gpusecene-hiz-seed" };
      void inlineTiming;
      const seedPass = encoder.beginComputePass(seedDesc);
      seedPass.setPipeline(hizSeedPipeline);
      seedPass.setBindGroup(
        0,
        device.createBindGroup({
          layout: hizSeedLayout,
          entries: [
            { binding: 0, resource: depthView },
            { binding: 1, resource: hizMipViews[0] },
          ],
        })
      );
      seedPass.dispatchWorkgroups(Math.ceil(hizLevelList[0]!.w / 8), Math.ceil(hizLevelList[0]!.h / 8), 1);
      seedPass.end();

      // Remaining mips
      for (let i = 1; i < hizLevelList.length; i++) {
        const lv = hizLevelList[i]!;
        const pass = encoder.beginComputePass({ label: "gosx-gpusecene-hiz-mip-" + i });
        pass.setPipeline(hizDownPipeline);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: hizDownLayout,
            entries: [
              { binding: 0, resource: hizMipViews[i - 1] },
              { binding: 1, resource: hizMipViews[i] },
            ],
          })
        );
        pass.dispatchWorkgroups(Math.ceil(lv.w / 8), Math.ceil(lv.h / 8), 1);
        pass.end();
      }
      hizBuilds++;
      return true;
    }

    const host: GPUSceneHostController = {
      negotiate,
      uploadScene,
      syncScene,
      preparePipelines,
      ensureHiZ,
      dispatchEarlyCull: (encoder: any, frame: GPUSceneCullFrameInput) => runCullPhase(encoder, frame, 0),
      buildHiZ,
      dispatchLateCull: (encoder: any, frame: GPUSceneCullFrameInput) => runCullPhase(encoder, frame, 1),
      buffers: () => ({
        vertexPool: vertexPoolBuf,
        indexPool: indexPoolBuf,
        meshlets: meshletsBuf,
        instancesMaterials: instancesMaterialsBuf,
        drawArgsAndVis: drawArgsAndVisBuf,
        viewUniforms: viewUniformBuf,
        viewUniformsLate: viewUniformBufLate,
      }),
      hizView: () => hizFullView,
      hizLevels: () => hizLevelList.slice(),
      counts: () => ({
        instanceCount,
        meshletCount,
        materialCount,
        totalClusterDraws,
        maxDrawArgs,
        drawIndirectByteOffset: drawArgsU32Offset * 4,
      }),
      stats: () => ({
        instanceCount,
        meshletCount,
        materialCount,
        totalClusterDraws,
        cullDispatches,
        hizBuilds,
        hizWidth: hizW,
        hizHeight: hizH,
        geometryUploads,
        geometryCacheHits,
        instanceUploads,
        instanceCacheHits,
        materialUploads,
        materialCacheHits,
        ssboBytesUploaded,
        lastFrameUploadSkipped,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        destroyBuf(vertexPoolBuf);
        destroyBuf(indexPoolBuf);
        destroyBuf(meshletsBuf);
        destroyBuf(instancesMaterialsBuf);
        destroyBuf(drawArgsAndVisBuf);
        destroyBuf(viewUniformBuf);
        destroyBuf(viewUniformBufLate);
        if (hizTexture && typeof hizTexture.destroy === "function") hizTexture.destroy();
        vertexPoolBuf = indexPoolBuf = meshletsBuf = instancesMaterialsBuf = drawArgsAndVisBuf = viewUniformBuf = viewUniformBufLate = null;
        hizTexture = hizFullView = null;
        hizMipViews = [];
        allActiveHosts.delete(host);
        const dev = resolveDevice();
        if (dev && typeof dev === "object" && activeHostsByDevice.get(dev) === host) {
          activeHostsByDevice.delete(dev);
        }
      },
      isDisposed: () => disposed,
    };

    allActiveHosts.add(host);
    const dev = resolveDevice();
    if (dev && typeof dev === "object" && !activeHostsByDevice.has(dev)) {
      activeHostsByDevice.set(dev, host);
    }
    return host;
  }

  function disposeGPUScene(device?: any): void {
    if (device && typeof device === "object") {
      const h = activeHostsByDevice.get(device);
      if (h) {
        h.dispose();
        activeHostsByDevice.delete(device);
      }
      return;
    }
    for (const h of Array.from(allActiveHosts)) {
      h.dispose();
    }
    allActiveHosts.clear();
  }

  (window as any).__gosx_scene3d_gpu_scene_wgpu_api = {
    GPU_VERTEX_STRIDE_BYTES,
    GPU_MESHLET_STRIDE_BYTES,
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
    extractSceneForVisBuffer,
    createGPUSceneHost,
    dispose: disposeGPUScene,
  };
})();
