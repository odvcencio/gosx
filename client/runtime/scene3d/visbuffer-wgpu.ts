// visbuffer-wgpu.ts — Content-gated Visibility Buffer 2-pass Hi-Z + drawIndexedIndirect +
// deferred compute PBR using <= 4 mega-packed storage buffers per shader stage
// (vertexPool, indexPool, meshlets, instancesMaterials).
// Exposed via window.__gosx_scene3d_visbuffer_wgpu_api.

type VisBufferTextureTableMode = "none" | "array" | "bindless";
type VisBufferMDIMode = "multi-draw-indirect" | "indexed-indirect-loop" | "compact-indirect";

interface VisBufferShadeOptions {
  textureTable?: boolean;
  bindlessTextures?: boolean;
  textureTableMode?: VisBufferTextureTableMode;
  textureTableSize?: number;
}

interface VisBufferMDIBatch {
  byteOffset: number;
  drawCount: number;
  stride: number;
  firstDraw: number;
}

interface VisBufferMDIBatchPlan {
  mode: VisBufferMDIMode;
  totalDraws: number;
  batchCount: number;
  expectedDrawCalls: number;
  batches: VisBufferMDIBatch[];
}

interface VisBufferMDISubmitResult {
  mode: VisBufferMDIMode;
  batchesSubmitted: number;
  drawCallsSubmitted: number;
  indirectDrawsCovered: number;
}

interface VisBufferNegotiation {
  supported: boolean;
  mode: "visbuffer" | "forward-fallback";
  reason: string;
  usePrimitiveIndex: boolean;
  indirectFirstInstance: boolean;
  bindlessTextures: boolean;
  textureTableMode: VisBufferTextureTableMode;
  multiDrawIndirect: boolean;
  maxStorageBuffersPerShaderStage: number;
  maxStorageBuffersInVertexStage: number;
  storageBufferSlotsUsed: number;
}

interface VisBufferCreateOptions {
  forceFallback?: boolean;
  requirePrimitiveIndex?: boolean;
  compactRaster?: boolean;
  enableTextureTable?: boolean;
  textureTableMode?: Exclude<VisBufferTextureTableMode, "none">;
  textureTableSize?: number;
  textureTableView?: any;
  textureTableSampler?: any;
  enableMDI?: boolean;
  forceDisableMDI?: boolean;
  maxDrawsPerMDIBatch?: number;
  gpuScene?: any;
  hybridSW?: boolean | any; swRaster?: any; swRasterController?: any;
  onForwardFallback?: (encoder: any, frame: any) => boolean;
  labelPrefix?: string;
  halfResShadow?: boolean;
}

interface VisBufferFrameInput {
  width: number;
  height: number;
  viewProj: ArrayLike<number>;
  invViewProj?: ArrayLike<number>;
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  lodErrorThreshold?: number;
  lodErrorPixels?: number;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number]; groundColor?: [number, number, number]; iblStrength?: number; envIntensity?: number; vsm?: any;
  textureTableView?: any; textureTableSampler?: any; materialTextureViews?: any[];
  textureViews?: any[];
  textureTableViews?: any[];
  materials?: any[];
  halfResShadow?: boolean;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
  survivingClusters?: Array<{ screenExtentPx: number; triangleCount?: number }>; swRaster?: any; swRasterController?: any; hybridSW?: any;
}

interface VisBufferController {
  negotiate: () => VisBufferNegotiation;
  isSupported: () => boolean;
  prepare: (width: number, height: number) => boolean;
  uploadScene: (input: any) => boolean;
  syncScene: (input: any) => any;
  render: (encoder: any, frame: VisBufferFrameInput) => boolean;
  colorView: () => any; depthView: () => any; visView: () => any;
  normalRoughnessView: () => any; shadowMaskView: () => any;
  gpuScene: () => any;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const MAX_STORAGE_BUFFERS_PER_STAGE = 4;
  const STORAGE_BUFFER_NAMES = ["vertexPool", "indexPool", "meshlets", "instancesMaterials"] as const;
  const VB_TEX_INVALID = 0xffffffff;
  const VB_DRAW_INDIRECT_RECORD_BYTES = 20;
  const VB_DEFAULT_MAX_DRAWS_PER_MDI_BATCH = 4096;

  function getGPUSceneAPI(): any {
    return typeof window !== "undefined" ? (window as any).__gosx_scene3d_gpu_scene_wgpu_api : null;
  }

  function negotiateSupport(deviceOrAdapter: any, opts?: VisBufferCreateOptions): VisBufferNegotiation {
    const gpuSceneApi = getGPUSceneAPI();
    if (opts && opts.forceFallback) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "forced-forward-fallback",
        usePrimitiveIndex: false,
        indirectFirstInstance: false,
        bindlessTextures: false,
        textureTableMode: "none",
        multiDrawIndirect: false,
        maxStorageBuffersPerShaderStage: 0,
        maxStorageBuffersInVertexStage: 0,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }
    if (!gpuSceneApi) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "missing-gpu-scene-api",
        usePrimitiveIndex: false,
        indirectFirstInstance: false,
        bindlessTextures: false,
        textureTableMode: "none",
        multiDrawIndirect: false,
        maxStorageBuffersPerShaderStage: 0,
        maxStorageBuffersInVertexStage: 0,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }
    const base = gpuSceneApi.negotiateGPUSceneSupport(deviceOrAdapter);
    const features = deviceOrAdapter && deviceOrAdapter.features;
    const hasFeature = (name: string): boolean =>
      Boolean(features && typeof features.has === "function" && features.has(name));
    const usePrimitiveIndex = hasFeature("primitive-index") || hasFeature("chromium-experimental-primitive-index");
    const indirectFirstInstance = hasFeature("indirect-first-instance");
    const bindlessTextures =
      hasFeature("chromium-experimental-bindless") ||
      hasFeature("binding-array") ||
      hasFeature("sampled-texture-and-storage-buffer-array-non-uniform-indexing");
    const wantsTextureTable = Boolean(
      opts?.enableTextureTable || opts?.textureTableMode || opts?.textureTableView
    );
    const textureTableMode: VisBufferTextureTableMode = !wantsTextureTable
      ? "none"
      : opts?.textureTableMode === "bindless" && bindlessTextures
        ? "bindless"
        : "array";
    const mdiFeature =
      hasFeature("multi-draw-indirect") || hasFeature("chromium-experimental-multi-draw-indirect");
    const multiDrawIndirect = Boolean(
      mdiFeature && !opts?.forceDisableMDI && opts?.enableMDI !== false
    );
    // The indexed fast path needs both optional features. Devices missing
    // either feature can use vertex pulling with a per-corner triangle ID.
    if (!base.supported) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: base.reason,
        usePrimitiveIndex,
        indirectFirstInstance,
        bindlessTextures,
        textureTableMode: "none",
        multiDrawIndirect: false,
        maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
        maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }
    if (opts?.requirePrimitiveIndex && (!usePrimitiveIndex || !indirectFirstInstance)) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: !usePrimitiveIndex && !indirectFirstInstance
          ? "missing-primitive-index-and-indirect-first-instance"
          : !usePrimitiveIndex ? "missing-primitive-index" : "missing-indirect-first-instance",
        usePrimitiveIndex,
        indirectFirstInstance,
        bindlessTextures,
        textureTableMode,
        multiDrawIndirect,
        maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
        maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }

    return {
      supported: true,
      mode: "visbuffer",
      reason: "ok",
      usePrimitiveIndex,
      indirectFirstInstance,
      bindlessTextures,
      textureTableMode,
      multiDrawIndirect,
      maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
      maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
      storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
    };
  }

  function buildStructsWGSL(): string {
    const gpuSceneApi = getGPUSceneAPI();
    if (gpuSceneApi && gpuSceneApi.WGSL_GPU_SCENE_STRUCTS) {
      return gpuSceneApi.WGSL_GPU_SCENE_STRUCTS;
    }
    return visBufferFallbackStructsWGSL();
  }

  // VisBuffer Rasterize Vertex+Fragment shader.
  // Both paths bind three vertex-stage storage buffers. The compact path
  // pulls the original indices from the pool and feeds one indirect record
  // per visible meshlet through an instanced vertex stream.
  function wgpuVisBufferRasterWGSL(_usePrimitiveIndex = true, compact = false): string {
    const header = compact ? "" : "enable primitive_index;\n";
    const fsSig = compact
      ? "@fragment fn fragmentMain(in: VisVertexOut) -> @location(0) vec4u { let primId = in.triangle;"
      : "@fragment fn fragmentMain(in: VisVertexOut, @builtin(primitive_index) primId: u32) -> @location(0) vec4u {";
    return [
      header + buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> vertexPool: array<GPUVertex>;",
      compact ? "@group(0) @binding(2) var<storage, read> indexPool: array<u32>;" :
        "@group(0) @binding(2) var<storage, read> meshlets: array<GPUMeshletDesc>;",
      "@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;",
      "",
      "struct VisVertexOut {",
      "    @builtin(position) clipPos: vec4f,",
      "    @location(0) @interpolate(flat) clusterSlot: u32,",
      compact ? "    @location(1) @interpolate(flat) triangle: u32," : "",
      "};",
      "",
      ...(compact ? [
        "@vertex fn vertexMain(@builtin(vertex_index) corner: u32, @location(0) count: u32, @location(1) first: u32, @location(2) instSlot: u32) -> VisVertexOut {",
        "    if (corner >= count) { return VisVertexOut(vec4f(2.0, 2.0, 2.0, 1.0), 0u, 0u); }",
        "    let vid = indexPool[first + corner];",
      ] : ["@vertex fn vertexMain(@builtin(vertex_index) vid: u32, @builtin(instance_index) instSlot: u32) -> VisVertexOut {"]),
      "    let instId = instSlot >> 14u;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
      "    let v = vertexPool[vid];",
      "    let worldPos = model * vec4f(v.posX, v.posY, v.posZ, 1.0);",
      "    var out: VisVertexOut;",
      "    out.clipPos = view.viewProj * worldPos;",
      "    out.clusterSlot = instSlot;",
      compact ? "    out.triangle = corner / 3u;" : "",
      "    return out;",
      "}",
      "",
      fsSig,
      "    return vec4u(in.clusterSlot, primId, 0u, 1u);",
      "}",
    ].join("\n");
  }

  function shadeHelpersWGSL(): string {
    return [
      "fn decodeOctNormal(packed: u32) -> vec3f {",
      "    let ix = f32(i32(packed << 16u) >> 16u) / 32767.0;",
      "    let iy = f32(i32(packed) >> 16u) / 32767.0;",
      "    var n = vec3f(ix, iy, 1.0 - abs(ix) - abs(iy));",
      "    let t = max(-n.z, 0.0);",
      "    n.x += select(t, -t, n.x >= 0.0);",
      "    n.y += select(t, -t, n.y >= 0.0);",
      "    return normalize(n);",
      "}",
      "fn decodeTangent(packed: u32) -> vec4f {",
      "    return vec4f(",
      "        f32(i32(packed << 24u) >> 24u) / 127.0,",
      "        f32(i32(packed << 16u) >> 24u) / 127.0,",
      "        f32(i32(packed << 8u) >> 24u) / 127.0,",
      "        f32(i32(packed) >> 24u) / 127.0",
      "    );",
      "}",
      "struct BaryDerivs {",
      "    lambda: vec3f,",
      "    ddx: vec3f,",
      "    ddy: vec3f,",
      "};",
      "fn computeBarycentrics(c0: vec4f, c1: vec4f, c2: vec4f, pixelNdc: vec2f, invViewport: vec2f) -> BaryDerivs {",
      "    let invW = vec3f(1.0 / max(abs(c0.w), 1e-5), 1.0 / max(abs(c1.w), 1e-5), 1.0 / max(abs(c2.w), 1e-5));",
      "    let ndc0 = c0.xy * invW.x;",
      "    let ndc1 = c1.xy * invW.y;",
      "    let ndc2 = c2.xy * invW.z;",
      "    let det = determinant(mat2x2f(ndc1 - ndc0, ndc2 - ndc0));",
      "    let invDet = select(-1.0, 1.0, det >= 0.0) / max(abs(det), 1e-8);",
      "    let d0 = vec2f(ndc1.y - ndc2.y, ndc2.x - ndc1.x) * invDet;",
      "    let d1 = vec2f(ndc2.y - ndc0.y, ndc0.x - ndc2.x) * invDet;",
      "    let d2 = vec2f(ndc0.y - ndc1.y, ndc1.x - ndc0.x) * invDet;",
      "    let ddxL = vec3f(d0.x, d1.x, d2.x) * (2.0 * invViewport.x) * invW;",
      "    let ddyL = vec3f(d0.y, d1.y, d2.y) * (-2.0 * invViewport.y) * invW;",
      "    let rel0 = pixelNdc - ndc0;",
      "    let l1 = dot(rel0, d1);",
      "    let l2 = dot(rel0, d2);",
      "    let l0 = 1.0 - l1 - l2;",
      "    let w = 1.0 / max(l0 * invW.x + l1 * invW.y + l2 * invW.z, 1e-6);",
      "    let lambda = vec3f(l0 * invW.x * w, l1 * invW.y * w, l2 * invW.z * w);",
      "    var out: BaryDerivs;",
      "    out.lambda = lambda;",
      "    out.ddx = (ddxL - lambda * dot(ddxL, vec3f(1.0))) * w;",
      "    out.ddy = (ddyL - lambda * dot(ddyL, vec3f(1.0))) * w;",
      "    return out;",
      "}",
      "fn vbDGGX(NdotH: f32, roughness: f32) -> f32 {",
      "    let a = roughness * roughness;",
      "    let a2 = a * a;",
      "    let d = NdotH * NdotH * (a2 - 1.0) + 1.0;",
      "    return a2 / max(VB_PI * d * d, 1e-7);",
      "}",
      "fn vbSmith(NdotV: f32, NdotL: f32, roughness: f32) -> f32 {",
      "    let r = roughness + 1.0;",
      "    let k = (r * r) * 0.125;",
      "    return (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));",
      "}",
      "fn vbHalfVector(N: vec3f, V: vec3f, L: vec3f) -> vec3f {",
      "    let vl = V + L;",
      "    let l = length(vl);",
      "    return select(N, vl / max(l, 1e-5), l > 1e-5);",
      "}",
      "fn vbEnvIBL(R: vec3f, r: f32, sky: vec3f, gnd: vec3f, sDir: vec3f, sCol: vec3f) -> vec3f {",
      "    let h = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);",
      "    let g = mix(gnd, sky, smoothstep(0.15, 0.85, h));",
      "    let s = pow(max(dot(normalize(R), normalize(sDir)), 0.0), mix(64.0, 4.0, r)) * (1.0 - r * 0.7);",
      "    return g + sCol * s * 0.12;",
      "}",
    ].join("\n");
  }

  function wgpuVisBufferShadeCS(opts?: VisBufferShadeOptions): string {
    const texMode = visBufferResolveShadeTextureTableMode(opts);
    const bindlessCount = Math.max(1, Math.floor(opts?.textureTableSize || 64));
    const tex = visBufferShadeTextureSnippets(texMode, bindlessCount);
    return [
      buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> vertexPool: array<GPUVertex>;",
      "@group(0) @binding(2) var<storage, read> indexPool: array<u32>;",
      "@group(0) @binding(3) var<storage, read> meshlets: array<GPUMeshletDesc>;",
      "@group(0) @binding(4) var<storage, read> instancesMaterials: array<vec4u>;",
      "@group(0) @binding(5) var visTex: texture_2d<u32>;",
      "@group(0) @binding(6) var depthTex: texture_depth_2d;",
      "@group(0) @binding(7) var outColor: texture_storage_2d<rgba16float, write>;",
      "@group(0) @binding(8) var outNormalRoughness: texture_storage_2d<rgba16float, write>;",
      "@group(0) @binding(9) var shadowMaskTex: texture_2d<f32>;",
      ...tex.texBindings,
      "const VB_PI : f32 = 3.14159265359;",
      ...tex.texHelpers,
      shadeHelpersWGSL(),
      "@compute @workgroup_size(8, 8, 1)",
      "fn shadeVisBuffer(@builtin(global_invocation_id) gid: vec3u) {",
      "    let dim = textureDimensions(visTex);",
      "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
      "    let px = vec2i(gid.xy);",
      "    let vis = textureLoad(visTex, px, 0);",
      "    if (vis.x == 0xffffffffu) {",
      "        textureStore(outColor, px, vec4f(mix(view.groundColor.rgb, view.skyColor.rgb, 0.5) * view.ambientColor.rgb * 0.35, 0.0));",
      "        textureStore(outNormalRoughness, px, vec4f(0.0, 1.0, 0.0, 1.0));",
      "        return;",
      "    }",
      "    let instId = vis.x >> 14u;",
      "    let localMeshlet = vis.x & 0x3fffu;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
      "    let instMeta = instancesMaterials[instBase + 5u];",
      "    let m = meshlets[instMeta.x + localMeshlet];",
      "    let triId = min(vis.y, max(m.counts & 0xffffu, 1u) - 1u);",
      "    let i0 = indexPool[m.indexOffset + triId * 3u + 0u];",
      "    let i1 = indexPool[m.indexOffset + triId * 3u + 1u];",
      "    let i2 = indexPool[m.indexOffset + triId * 3u + 2u];",
      "    let v0 = vertexPool[i0]; let v1 = vertexPool[i1]; let v2 = vertexPool[i2];",
      "    let wp0 = (model * vec4f(v0.posX, v0.posY, v0.posZ, 1.0)).xyz;",
      "    let wp1 = (model * vec4f(v1.posX, v1.posY, v1.posZ, 1.0)).xyz;",
      "    let wp2 = (model * vec4f(v2.posX, v2.posY, v2.posZ, 1.0)).xyz;",
      "    let c0 = view.viewProj * vec4f(wp0, 1.0);",
      "    let c1 = view.viewProj * vec4f(wp1, 1.0);",
      "    let c2 = view.viewProj * vec4f(wp2, 1.0);",
      "    let invDim = 1.0 / vec2f(f32(dim.x), f32(dim.y));",
      "    let uvScreen = (vec2f(gid.xy) + vec2f(0.5)) * invDim;",
      "    let pixelNdc = vec2f(uvScreen.x * 2.0 - 1.0, 1.0 - uvScreen.y * 2.0);",
      "    let bary = computeBarycentrics(c0, c1, c2, pixelNdc, invDim);",
      "    let worldPos = wp0 * bary.lambda.x + wp1 * bary.lambda.y + wp2 * bary.lambda.z;",
      "    let normalMatrix = mat3x3f(cross(model[1].xyz, model[2].xyz), cross(model[2].xyz, model[0].xyz), cross(model[0].xyz, model[1].xyz));",
      "    let n0 = normalize(normalMatrix * decodeOctNormal(v0.octNormal));",
      "    let n1 = normalize(normalMatrix * decodeOctNormal(v1.octNormal));",
      "    let n2 = normalize(normalMatrix * decodeOctNormal(v2.octNormal));",
      tex.normalLine,
      "    let t0 = decodeTangent(v0.tangentSnorm); let t1 = decodeTangent(v1.tangentSnorm); let t2 = decodeTangent(v2.tangentSnorm);",
      "    let tRaw = (model * vec4f(t0.xyz * bary.lambda.x + t1.xyz * bary.lambda.y + t2.xyz * bary.lambda.z, 0.0)).xyz;",
      ...tex.tbnLines,
      "    let dNdx = n0 * bary.ddx.x + n1 * bary.ddx.y + n2 * bary.ddx.z;",
      "    let dNdy = n0 * bary.ddy.x + n1 * bary.ddy.y + n2 * bary.ddy.z;",
      "    let normalVariance = clamp(dot(dNdx, dNdx) + dot(dNdy, dNdy), 0.0, 0.25);",
      "    let uv0 = unpack2x16float(v0.uvHalf); let uv1 = unpack2x16float(v1.uvHalf); let uv2 = unpack2x16float(v2.uvHalf);",
      "    let uv = uv0 * bary.lambda.x + uv1 * bary.lambda.y + uv2 * bary.lambda.z;",
      "    let duvdx = uv0 * bary.ddx.x + uv1 * bary.ddx.y + uv2 * bary.ddx.z;",
      "    let duvdy = uv0 * bary.ddy.x + uv1 * bary.ddy.y + uv2 * bary.ddy.z;",
      "    let matBase = view.offsets.y + m.materialId * 4u;",
      "    let mat0 = bitcast<vec4f>(instancesMaterials[matBase + 0u]);",
      "    let mat1 = bitcast<vec4f>(instancesMaterials[matBase + 1u]);",
      "    let mat2 = bitcast<vec4f>(instancesMaterials[matBase + 2u]);",
      ...tex.materialLines,
      "    let clearcoat = clamp(mat2.z, 0.0, 1.0); let clearcoatRoughness = clamp(mat2.w, 0.06, 1.0);",
      "    let iorR = (ior - 1.0) / (ior + 1.0); let dielectricF0 = iorR * iorR;",
      "    let F0 = mix(vec3f(dielectricF0), baseColor, metallic);",
      "    let V = normalize(view.eyeAndMaxDist.xyz - worldPos);",
      "    let L = normalize(view.sunDir.xyz); let H = vbHalfVector(N, V, L);",
      "    let NdotV = max(dot(N, V), 1e-4); let NdotL = max(dot(N, L), 0.0);",
      "    let NdotH = max(dot(N, H), 0.0); let VdotH = clamp(dot(V, H), 0.0, 1.0);",
      "    let f1v = 1.0 - VdotH; let f2v = f1v * f1v; let f5v = f2v * f2v * f1v;",
      "    let f1n = 1.0 - NdotV; let f2n = f1n * f1n; let f5n = f2n * f2n * f1n;",
      "    let D = vbDGGX(NdotH, roughness); let G = vbSmith(NdotV, max(NdotL, 1e-4), roughness);",
      "    let F = F0 + (vec3f(1.0) - F0) * f5v;",
      "    let spec = (D * G * F) / max(4.0 * NdotV * max(NdotL, 1e-4), 1e-4);",
      "    let diff = (vec3f(1.0) - F) * (1.0 - metallic) * baseColor / VB_PI;",
      "    let coatD = vbDGGX(NdotH, clearcoatRoughness); let coatF = 0.04 + 0.96 * f5v;",
      "    let coatSpec = min(clearcoat * coatD * coatF * 0.25, 64.0);",
      "    let shadowDim = textureDimensions(shadowMaskTex);",
      "    var shadowValue = 1.0;",
      "    if (all(shadowDim == dim)) {",
      "        shadowValue = textureLoad(shadowMaskTex, px, 0).r;",
      "    } else {",
      "        let shadowPos = uvScreen * vec2f(shadowDim) - vec2f(0.5);",
      "        let shadowBase = vec2i(floor(shadowPos));",
      "        let depthCenter = textureLoad(depthTex, px, 0);",
      "        var bestDepthDelta = 1.0;",
      "        for (var sy = 0; sy < 2; sy++) {",
      "            for (var sx = 0; sx < 2; sx++) {",
      "                let candidate = clamp(shadowBase + vec2i(sx, sy), vec2i(0), vec2i(shadowDim) - vec2i(1));",
      "                let candidateUV = (vec2f(candidate) + vec2f(0.5)) / vec2f(shadowDim);",
      "                let depthDim = textureDimensions(depthTex);",
      "                let depthPx = clamp(vec2i(candidateUV * vec2f(depthDim)), vec2i(0), vec2i(depthDim) - vec2i(1));",
      "                let depthDelta = abs(textureLoad(depthTex, depthPx, 0) - depthCenter);",
      "                if (depthDelta < bestDepthDelta) {",
      "                    bestDepthDelta = depthDelta;",
      "                    shadowValue = textureLoad(shadowMaskTex, candidate, 0).r;",
      "                }",
      "            }",
      "        }",
      "    }",
      "    let shadowFactor = mix(1.0, shadowValue, clamp(view.shadowParams.y, 0.0, 1.0));",
      "    let direct = (diff + spec + vec3f(coatSpec)) * view.sunColor.rgb * NdotL * shadowFactor;",
      "    let R = reflect(-V, N); let iblStr = max(view.skyColor.w, 0.0); let envInt = max(view.groundColor.w, 0.0);",
      "    let F_ibl = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * f5n;",
      "    let irradiance = mix(view.groundColor.rgb, view.skyColor.rgb, N.y * 0.5 + 0.5) * view.ambientColor.rgb;",
      "    let envSpecCol = vbEnvIBL(R, roughness, view.skyColor.rgb, view.groundColor.rgb, L, view.sunColor.rgb);",
      "    let iblDiffuse = (vec3f(1.0) - F_ibl) * (1.0 - metallic) * baseColor * irradiance * iblStr;",
      "    let iblSpecular = F_ibl * envSpecCol * (1.0 - roughness * 0.65) * envInt;",
      "    let coatIBL = clearcoat * (0.04 + 0.96 * f5n) * envSpecCol * (1.0 - clearcoatRoughness * 0.6) * envInt;",
      "    let hdr = direct + iblDiffuse + iblSpecular + vec3f(coatIBL) + emissive;",
      "    textureStore(outColor, px, vec4f(hdr, 1.0));",
      "    textureStore(outNormalRoughness, px, vec4f(N * 0.5 + 0.5, roughness));",
      "}",
    ].join("\n");
  }

  function visBufferInitControllerState(resources: any, opts?: VisBufferCreateOptions): any {
    const gpuSceneApi = getGPUSceneAPI();
    return {
      resources, opts, labelPrefix: (opts && opts.labelPrefix) || "gosx-visbuffer-", disposed: false,
      gpuScene: (opts && opts.gpuScene) || (gpuSceneApi ? gpuSceneApi.createGPUSceneHost(resources) : null),
      negotiation: null as VisBufferNegotiation | null,
      rasterLayout: null, rasterPipeline: null, shadeLayout: null, shadePipeline: null,
      shadeTexLayout: null, shadeTexPipeline: null, shadeTexMode: "none" as VisBufferTextureTableMode,
      shadeTexTableSize: 0, materialTexSampler: null, cachedShadeTexBG: null,
      swRasterController: null, swRasterControllerOwned: false, swRasterControllerKey: null,
      residentTableMode: "none", residentTableSource: null, residentTableViews: [], residentTableView: null,
      residentTableTexture: null, residentTableSize: 0, residentTableBuilds: 0, residentTableCacheHits: 0,
      vsmEvalLayout: null, vsmEvalPipeline: null, vsmCompSampler: null, fallbackShadowTex: null, fallbackShadowView: null,
      visTex: null, visViewObj: null, depthTex: null, depthViewObj: null,
      colorTex: null, colorViewObj: null, normalRoughTex: null, normalRoughViewObj: null,
      shadowMaskTex: null, shadowMaskViewObj: null,
      halfResShadow: Boolean(opts && opts.halfResShadow), curShadowW: 0, curShadowH: 0,
      curW: 0, curH: 0, renderedFrames: 0, fallbackFrames: 0, indirectCalls: 0, vsmShadowPasses: 0,
      mdiMode: "none" as VisBufferMDIMode | "none", mdiBatches: 0, mdiDrawCalls: 0,
      mdiFallbackCalls: 0, mdiFallbackPasses: 0, mdiCoveredDraws: 0,
      lastBatchPlan: null as VisBufferMDIBatchPlan | null,
      textureTableMode: "none" as VisBufferTextureTableMode, textureTableActive: false,
      textureTableFallbackFrames: 0,
      classifiedMaterials: 0, classifiedTiles: 0, indirectMaterialPasses: 0,
    };
  }
  // Anchor note: createVisBufferController starts at line 373.

  function createVisBufferController(resources: any, opts?: VisBufferCreateOptions): VisBufferController {
    const st = visBufferInitControllerState(resources, opts);
    const resolveDevice = (): any => visBufferResolveDevice(st);
    const negotiate = (): VisBufferNegotiation => {
      st.negotiation = negotiateSupport(resolveDevice(), opts);
      return st.negotiation;
    };
    const prepare = (width: number, height: number): boolean => visBufferPrepareController(st, negotiate, width, height);
    const uploadScene = (input: any): boolean => Boolean(!st.disposed && st.gpuScene && st.gpuScene.uploadScene(input));
    const syncScene = (input: any): any => visBufferSyncScene(st, input);
    const render = (encoder: any, frame: VisBufferFrameInput): boolean => visBufferRenderFrameInternal(st, negotiate, prepare, encoder, frame);

    const ctrl: VisBufferController = {
      negotiate,
      isSupported: () => negotiate().supported,
      prepare,
      uploadScene,
      syncScene,
      render,
      colorView: () => st.colorViewObj,
      depthView: () => st.depthViewObj,
      visView: () => st.visViewObj,
      normalRoughnessView: () => st.normalRoughViewObj,
      shadowMaskView: () => st.shadowMaskViewObj,
      gpuScene: () => st.gpuScene,
      stats: () => visBufferControllerStats(st, negotiate),
      dispose: () => visBufferDisposeController(st, ctrl, visBufferResolveOwnerKey(st.resources, resolveDevice())),
      isDisposed: () => st.disposed,
    };

    st.ctrl = ctrl;
    visBufferRegisterController(ctrl, visBufferResolveOwnerKey(st.resources, resolveDevice()));
    return ctrl;
  }

  (window as any).__gosx_scene3d_visbuffer_wgpu_api = {
    MAX_STORAGE_BUFFERS_PER_STAGE,
    STORAGE_BUFFER_NAMES,
    VB_TEX_INVALID,
    VB_DRAW_INDIRECT_RECORD_BYTES,
    negotiateSupport,
    wgpuVisBufferRasterWGSL,
    wgpuVisBufferShadeCS,
    planMDIBatches: (opts: { baseByteOffset: number; drawCount: number; stride?: number; maxDrawsPerBatch?: number; multiDrawIndirect?: boolean; compactRaster?: boolean }) => planVisBufferMDIBatches(opts),
    submitMDIBatches: (pass: any, buffer: any, plan: VisBufferMDIBatchPlan, opts?: { compactCountByteOffset?: number; countBuffer?: any; countByteOffset?: number }) => submitVisBufferMDIBatches(pass, buffer, plan, opts),
    createVisBufferController,
  };
})();

interface VisBufferFrameInput {
  tileClassified?: boolean;
  selenaVisBufferRegistry?: unknown;
}

const VISBUFFER_DRAW_INDIRECT_RECORD_BYTES = 20;
const VISBUFFER_DEFAULT_MAX_DRAWS_PER_MDI_BATCH = 4096;

function visBufferResolveShadeTextureTableMode(opts?: VisBufferShadeOptions): VisBufferTextureTableMode {
  if (!opts) return "none";
  if (opts.textureTableMode === "bindless" || (opts.bindlessTextures && opts.textureTableMode !== "array")) {
    return "bindless";
  }
  if (opts.textureTableMode === "array" || opts.textureTable) {
    return "array";
  }
  return "none";
}

function visBufferShadeTextureSnippets(texMode: VisBufferTextureTableMode, bindlessCount: number): {
  texBindings: string[];
  texHelpers: string[];
  normalLine: string;
  tbnLines: string[];
  materialLines: string[];
} {
  const hasTexTable = texMode !== "none";
  const texBindings = texMode === "bindless"
    ? [
        `@group(0) @binding(10) var materialTexTable: binding_array<texture_2d<f32>, ${bindlessCount}>;`,
        "@group(0) @binding(11) var materialTexSampler: sampler;",
        `const VB_TEX_TABLE_SIZE : u32 = ${bindlessCount}u;`,
      ]
    : texMode === "array"
      ? [
          "@group(0) @binding(10) var materialTexTable: texture_2d_array<f32>;",
          "@group(0) @binding(11) var materialTexSampler: sampler;",
        ]
      : [];
  const texHelpers = hasTexTable
    ? [
        "const VB_TEX_INVALID : u32 = 0xffffffffu;",
        "fn vbTexLayerValid(texId: u32, layerCount: u32) -> bool {",
        "    return texId != 0u && texId != VB_TEX_INVALID && (texId - 1u) < layerCount;",
        "}",
        "fn vbDecodeEmissiveTexId(packedFlags: u32) -> u32 {",
        "    let hi = (packedFlags >> 16u) & 0xffffu;",
        "    return select(hi, 0u, packedFlags == VB_TEX_INVALID || hi == 0xffffu);",
        "}",
      ]
    : [];
  const sampleExpr = (idExpr: string): string =>
    texMode === "bindless"
      ? `textureSampleGrad(materialTexTable[${idExpr} - 1u], materialTexSampler, uv, duvdx, duvdy)`
      : `textureSampleGrad(materialTexTable, materialTexSampler, uv, i32(${idExpr} - 1u), duvdx, duvdy)`;
  const normalLine = hasTexTable
    ? "    let geomN = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);"
    : "    let N = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);";
  const tbnLines = hasTexTable
    ? [
        "    let T = normalize(tRaw - geomN * dot(geomN, tRaw) + vec3f(1e-5, 0.0, 0.0));",
        "    let B = cross(geomN, T) * select(-1.0, 1.0, t0.w >= 0.0);",
      ]
    : [
        "    let T = normalize(tRaw - N * dot(N, tRaw) + vec3f(1e-5, 0.0, 0.0));",
        "    let B = cross(N, T) * select(-1.0, 1.0, t0.w >= 0.0);",
      ];
  const materialLines = hasTexTable
    ? [
        "    let matTex = instancesMaterials[matBase + 3u];",
        texMode === "bindless"
          ? "    let texLayerCount = VB_TEX_TABLE_SIZE;"
          : "    let texLayerCount = textureNumLayers(materialTexTable);",
        "    var baseColor = mat0.rgb;",
        "    if (vbTexLayerValid(matTex.x, texLayerCount)) {",
        `        baseColor = baseColor * ${sampleExpr("matTex.x")}.rgb;`,
        "    }",
        "    var N = geomN;",
        "    if (vbTexLayerValid(matTex.y, texLayerCount)) {",
        `        let mapN = ${sampleExpr("matTex.y")}.xyz * 2.0 - 1.0;`,
        "        let worldMapN = T * mapN.x + B * mapN.y + geomN * mapN.z;",
        "        let nLen = length(worldMapN);",
        "        N = select(geomN, worldMapN / max(nLen, 1e-5), nLen > 1e-5);",
        "    }",
        "    var rawRoughness = mat1.w;",
        "    var metallic = clamp(mat2.x, 0.0, 1.0);",
        "    if (vbTexLayerValid(matTex.z, texLayerCount)) {",
        `        let mrSample = ${sampleExpr("matTex.z")};`,
        "        rawRoughness = rawRoughness * mrSample.g;",
        "        metallic = clamp(metallic * mrSample.b, 0.0, 1.0);",
        "    }",
        "    var emissive = mat1.rgb;",
        "    let emissiveTexId = vbDecodeEmissiveTexId(matTex.w);",
        "    if (vbTexLayerValid(emissiveTexId, texLayerCount)) {",
        `        emissive = emissive * ${sampleExpr("emissiveTexId")}.rgb;`,
        "    }",
        "    let roughness = clamp(sqrt(rawRoughness * rawRoughness + normalVariance * 0.5), 0.04, 1.0);",
        "    let ior = max(mat2.y, 1.0);",
      ]
    : [
        "    let baseColor = mat0.rgb; let emissive = mat1.rgb;",
        "    let roughness = clamp(sqrt(mat1.w * mat1.w + normalVariance * 0.5), 0.04, 1.0);",
        "    let metallic = clamp(mat2.x, 0.0, 1.0); let ior = max(mat2.y, 1.0);",
      ];
  return { texBindings, texHelpers, normalLine, tbnLines, materialLines };
}

function planVisBufferMDIBatches(opts: {
  baseByteOffset: number;
  drawCount: number;
  stride?: number;
  maxDrawsPerBatch?: number;
  multiDrawIndirect?: boolean;
  compactRaster?: boolean;
}): VisBufferMDIBatchPlan {
  const stride = opts.stride && opts.stride > 0 ? Math.floor(opts.stride) : VISBUFFER_DRAW_INDIRECT_RECORD_BYTES;
  const totalDraws = Math.max(0, Math.floor(opts.drawCount));
  const mode: VisBufferMDIMode = opts.compactRaster
    ? "compact-indirect"
    : opts.multiDrawIndirect
      ? "multi-draw-indirect"
      : "indexed-indirect-loop";
  if (totalDraws === 0) {
    return { mode, totalDraws: 0, batchCount: 0, expectedDrawCalls: 0, batches: [] };
  }
  if (mode === "compact-indirect") {
    return {
      mode,
      totalDraws,
      batchCount: 1,
      expectedDrawCalls: 1,
      batches: [{ byteOffset: opts.baseByteOffset, drawCount: totalDraws, stride, firstDraw: 0 }],
    };
  }
  if (mode === "indexed-indirect-loop") {
    return {
      mode,
      totalDraws,
      batchCount: 1,
      expectedDrawCalls: totalDraws,
      batches: [{ byteOffset: opts.baseByteOffset, drawCount: totalDraws, stride, firstDraw: 0 }],
    };
  }
  const batchLimit = Math.max(
    1,
    Math.floor(opts.maxDrawsPerBatch ?? VISBUFFER_DEFAULT_MAX_DRAWS_PER_MDI_BATCH)
  );
  const batches: VisBufferMDIBatch[] = [];
  for (let firstDraw = 0; firstDraw < totalDraws; firstDraw += batchLimit) {
    const count = Math.min(batchLimit, totalDraws - firstDraw);
    batches.push({
      byteOffset: opts.baseByteOffset + firstDraw * stride,
      drawCount: count,
      stride,
      firstDraw,
    });
  }
  return {
    mode,
    totalDraws,
    batchCount: batches.length,
    expectedDrawCalls: batches.length,
    batches,
  };
}

function submitVisBufferMDIBatches(
  pass: any,
  buffer: any,
  plan: VisBufferMDIBatchPlan,
  opts?: { compactCountByteOffset?: number; countBuffer?: any; countByteOffset?: number }
): VisBufferMDISubmitResult {
  if (!plan || plan.totalDraws === 0 || plan.batches.length === 0) {
    return {
      mode: plan ? plan.mode : "indexed-indirect-loop",
      batchesSubmitted: 0,
      drawCallsSubmitted: 0,
      indirectDrawsCovered: 0,
    };
  }
  if (plan.mode === "compact-indirect") {
    pass.drawIndirect(buffer, opts?.compactCountByteOffset ?? 0);
    return {
      mode: "compact-indirect",
      batchesSubmitted: 1,
      drawCallsSubmitted: 1,
      indirectDrawsCovered: plan.totalDraws,
    };
  }
  const canMDI =
    plan.mode === "multi-draw-indirect" &&
    pass &&
    typeof pass.multiDrawIndexedIndirect === "function";
  if (canMDI) {
    let drawCallsSubmitted = 0;
    let indirectDrawsCovered = 0;
    const useCountBuffer = Boolean(
      plan.batches.length === 1 && opts?.countBuffer !== undefined && opts?.countByteOffset !== undefined
    );
    for (let i = 0; i < plan.batches.length; i++) {
      const batch = plan.batches[i]!;
      if (useCountBuffer) {
        pass.multiDrawIndexedIndirect(
          buffer,
          batch.byteOffset,
          batch.drawCount,
          opts!.countBuffer,
          opts!.countByteOffset
        );
      } else {
        pass.multiDrawIndexedIndirect(buffer, batch.byteOffset, batch.drawCount);
      }
      drawCallsSubmitted++;
      indirectDrawsCovered += batch.drawCount;
    }
    return {
      mode: "multi-draw-indirect",
      batchesSubmitted: plan.batches.length,
      drawCallsSubmitted,
      indirectDrawsCovered,
    };
  }
  let drawCallsSubmitted = 0;
  let indirectDrawsCovered = 0;
  for (let i = 0; i < plan.batches.length; i++) {
    const batch = plan.batches[i]!;
    for (let d = 0; d < batch.drawCount; d++) {
      pass.drawIndexedIndirect(buffer, batch.byteOffset + d * batch.stride);
      drawCallsSubmitted++;
      indirectDrawsCovered++;
    }
  }
  return {
    mode: "indexed-indirect-loop",
    batchesSubmitted: plan.batches.length,
    drawCallsSubmitted,
    indirectDrawsCovered,
  };
}

const visActiveControllersByOwner = new WeakMap<object, VisBufferController>();
const visAllControllers = new Set<VisBufferController>();

function visBufferResolveDevice(st: any): any {
  const res = st.resources;
  return typeof res === "function" ? res().device : (res && res.device) || res;
}

function visBufferResolveOwnerKey(ownerOrCtx: any, deviceHint?: any): any {
  const res = typeof ownerOrCtx === "function" ? ownerOrCtx() : ownerOrCtx;
  if (res && typeof res === "object") {
    if (res.owner && typeof res.owner === "object") return res.owner;
    if (res.resources && typeof res.resources === "object") {
      return res.resources.owner || res.resources.device || res.resources;
    }
    if (!deviceHint) return res;
  }
  return deviceHint || null;
}

function visBufferGetVSMAPI(): any {
  return typeof window !== "undefined" ? (window as any).__gosx_scene3d_vsm_wgpu_api : null;
}

function visBufferFallbackStructsWGSL(): string {
  return [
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
    "struct GPUVertex { posX: f32, posY: f32, posZ: f32, octNormal: u32, uvHalf: u32, tangentSnorm: u32, colorRGBA: u32, materialId: u32 };",
    "struct GPUMeshletDesc { boundSphere: vec4f, conePacked: u32, vertexOffset: u32, indexOffset: u32, counts: u32, lodError: f32, parentError: f32, materialId: u32, level: u32 };",
  ].join("\n");
}

function visBufferVSMEvalCS(vsmTranslateSnippet: string): string {
  return [
    vsmTranslateSnippet,
    "@group(0) @binding(0) var<uniform> vsm: VSMUniforms;",
    "@group(0) @binding(1) var<storage, read> pageTable: array<u32>;",
    "@group(0) @binding(2) var poolTex: texture_depth_2d;",
    "@group(0) @binding(3) var poolSamp: sampler_comparison;",
    "@group(0) @binding(4) var sceneDepth: texture_depth_2d;",
    "@group(0) @binding(5) var outShadowMask: texture_storage_2d<rgba16float, write>;",
    "",
    "@compute @workgroup_size(8, 8, 1)",
    "fn evalVSMShadowMask(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(outShadowMask);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(dim.x), f32(dim.y));",
    "    let depthDim = textureDimensions(sceneDepth);",
    "    let depthPx = clamp(vec2i(uv * vec2f(depthDim)), vec2i(0), vec2i(depthDim) - vec2i(1));",
    "    let depth = textureLoad(sceneDepth, depthPx, 0);",
    "    if (depth >= 0.99999 || vsm.dims.x == 0u) {",
    "        textureStore(outShadowMask, px, vec4f(1.0, 1.0, 1.0, 1.0));",
    "        return;",
    "    }",
    "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "    let wp4 = vsm.invViewProj * ndc;",
    "    let worldPos = wp4.xyz / max(abs(wp4.w), 1e-5);",
    "    let vsmPageIdx = vsmComputePageIndex(vsm, 0u, worldPos);",
    "    let vsmEntry = select(0u, pageTable[vsmPageIdx], vsmPageIdx != 0xffffffffu);",
    "    let shadow = vsmSampleShadow(vsmEntry, poolTex, poolSamp, vsm, 0u, worldPos);",
    "    textureStore(outShadowMask, px, vec4f(shadow, shadow, shadow, 1.0));",
    "}",
  ].join("\n");
}

function visBufferDestroyTex(t: any): void {
  if (t && typeof t.destroy === "function") {
    try {
      t.destroy();
    } catch (_e) {}
  }
}

function visBufferDestroyTargets(st: any): void {
  visBufferDestroyTex(st.visTex);
  visBufferDestroyTex(st.depthTex);
  visBufferDestroyTex(st.colorTex);
  visBufferDestroyTex(st.normalRoughTex);
  visBufferDestroyTex(st.shadowMaskTex);
  st.visTex = st.depthTex = st.colorTex = st.normalRoughTex = st.shadowMaskTex = null;
  st.visViewObj = st.depthViewObj = st.colorViewObj = st.normalRoughViewObj = st.shadowMaskViewObj = null;
  st.curW = st.curH = st.curShadowW = st.curShadowH = 0;
}

function visBufferEnsureTargets(st: any, device: any, width: number, height: number, halfResShadow = false): void {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const shadowW = halfResShadow ? Math.max(1, Math.ceil(w / 2)) : w;
  const shadowH = halfResShadow ? Math.max(1, Math.ceil(h / 2)) : h;
  if (st.visTex && st.curW === w && st.curH === h && st.curShadowW === shadowW && st.curShadowH === shadowH) return;
  visBufferDestroyTargets(st);
  st.curW = w;
  st.curH = h;
  st.curShadowW = shadowW;
  st.curShadowH = shadowH;
  st.halfResShadow = halfResShadow;
  st.visTex = device.createTexture({
    label: st.labelPrefix + "vis-rg32uint",
    size: { width: w, height: h, depthOrArrayLayers: 1 },
    format: "rg32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.visViewObj = st.visTex.createView();
  st.depthTex = device.createTexture({
    label: st.labelPrefix + "depth",
    size: { width: w, height: h, depthOrArrayLayers: 1 },
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.depthViewObj = st.depthTex.createView();
  st.colorTex = device.createTexture({
    label: st.labelPrefix + "hdr-color",
    size: { width: w, height: h, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.colorViewObj = st.colorTex.createView();
  st.normalRoughTex = device.createTexture({
    label: st.labelPrefix + "normal-roughness",
    size: { width: w, height: h, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.normalRoughViewObj = st.normalRoughTex.createView();
  st.shadowMaskTex = device.createTexture({
    label: st.labelPrefix + "shadow-mask",
    size: { width: shadowW, height: shadowH, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.shadowMaskViewObj = st.shadowMaskTex.createView();
}

function visBufferEnsureFallbackShadow(st: any, device: any): void {
  if (st.fallbackShadowTex) return;
  st.fallbackShadowTex = device.createTexture({
    label: st.labelPrefix + "shadow-fallback-1x1",
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  if (device.queue && typeof device.queue.writeTexture === "function") {
    device.queue.writeTexture(
      { texture: st.fallbackShadowTex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 }
    );
  }
  st.fallbackShadowView = st.fallbackShadowTex.createView();
}

function visBufferEnsurePipelines(st: any, device: any, neg: VisBufferNegotiation, api: any): void {
  visBufferEnsureFallbackShadow(st, device);
  if (!st.rasterLayout) {
    st.rasterLayout = device.createBindGroupLayout({
      label: st.labelPrefix + "raster-bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      ],
    });
    // At most two CPU draw calls for large scenes. Small meshes can use
    // the hardware index cache when both optional features are present.
    st.compactRaster = !neg.usePrimitiveIndex || !neg.indirectFirstInstance ||
      (!st.opts?.requirePrimitiveIndex && (st.opts?.compactRaster ?? (st.gpuScene.counts?.().totalClusterDraws >= 64)));
    const mod = device.createShaderModule({ label: st.labelPrefix + "raster-wgsl",
      code: api.wgpuVisBufferRasterWGSL(neg.usePrimitiveIndex, st.compactRaster) });
    st.rasterPipeline = device.createRenderPipeline({
      label: st.labelPrefix + "raster-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.rasterLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain", buffers: st.compactRaster ? [
        { arrayStride: 20, stepMode: "instance", attributes: [
          { shaderLocation: 0, offset: 0, format: "uint32" },
          { shaderLocation: 1, offset: 8, format: "uint32" },
          { shaderLocation: 2, offset: 16, format: "uint32" },
        ] },
      ] : [] },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: "rg32uint" }] },
      primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });
  }
  if (!st.shadeLayout) {
    st.shadeLayout = device.createBindGroupLayout({
      label: st.labelPrefix + "shade-bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      ],
    });
    const mod = device.createShaderModule({ label: st.labelPrefix + "shade-wgsl", code: api.wgpuVisBufferShadeCS() });
    st.shadePipeline = device.createComputePipeline({
      label: st.labelPrefix + "shade-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.shadeLayout] }),
      compute: { module: mod, entryPoint: "shadeVisBuffer" },
    });
  }
}

function visBufferEnsureVSMEvalPipeline(st: any, device: any): boolean {
  const vsmApi = visBufferGetVSMAPI();
  if (!vsmApi || !vsmApi.WGSL_VSM_TRANSLATE_WGSL) return false;
  if (!st.vsmCompSampler && typeof device.createSampler === "function") {
    st.vsmCompSampler = device.createSampler({
      label: st.labelPrefix + "vsm-comp-sampler",
      compare: "less-equal",
      magFilter: "linear",
      minFilter: "linear",
    });
  }
  if (!st.vsmEvalLayout) {
    st.vsmEvalLayout = device.createBindGroupLayout({
      label: st.labelPrefix + "vsm-eval-bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: "comparison" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
      ],
    });
    const mod = device.createShaderModule({
      label: st.labelPrefix + "vsm-eval-wgsl",
      code: visBufferVSMEvalCS(vsmApi.WGSL_VSM_TRANSLATE_WGSL),
    });
    st.vsmEvalPipeline = device.createComputePipeline({
      label: st.labelPrefix + "vsm-eval-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.vsmEvalLayout] }),
      compute: { module: mod, entryPoint: "evalVSMShadowMask" },
    });
  }
  return Boolean(st.vsmEvalPipeline && st.vsmCompSampler);
}

function visBufferPrepareController(st: any, negotiate: () => VisBufferNegotiation, width: number, height: number): boolean {
  if (st.disposed) return false;
  const neg = negotiate();
  if (!neg.supported) return false;
  const device = visBufferResolveDevice(st);
  if (!device || !st.gpuScene) return false;
  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  st.gpuScene.preparePipelines();
  st.gpuScene.ensureHiZ(width, height);
  visBufferEnsurePipelines(st, device, neg, api);
  visBufferEnsureTargets(st, device, width, height, Boolean(st.halfResShadow));
  return true;
}

function visBufferSyncScene(st: any, input: any): any {
  if (st.disposed || !st.gpuScene) {
    return { ok: false, geometryUploaded: false, instancesUploaded: false, materialsUploaded: false, bytesUploaded: 0 };
  }
  if (typeof st.gpuScene.syncScene === "function") return st.gpuScene.syncScene(input);
  const ok = st.gpuScene.uploadScene(input);
  return { ok, geometryUploaded: ok, instancesUploaded: ok, materialsUploaded: ok, bytesUploaded: 0 };
}

function visBufferEnsureShadeTexPipeline(
  st: any,
  device: any,
  api: any,
  texMode: Exclude<VisBufferTextureTableMode, "none">,
  tableSize: number
): boolean {
  const normalizedSize = Math.max(1, Math.floor(tableSize || 64));
  if (
    st.shadeTexLayout &&
    st.shadeTexPipeline &&
    st.shadeTexMode === texMode &&
    st.shadeTexTableSize === normalizedSize
  ) {
    return true;
  }
  if (!st.materialTexSampler && typeof device.createSampler === "function") {
    st.materialTexSampler = device.createSampler({
      label: st.labelPrefix + "material-tex-sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });
  }
  if (!st.materialTexSampler) return false;
  const entries: any[] = [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
    { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
    { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
    { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
    { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      ...(texMode === "bindless" ? { count: normalizedSize } : {}),
      texture: texMode === "array"
        ? { sampleType: "float", viewDimension: "2d-array" }
        : { sampleType: "float", viewDimension: "2d" },
    },
    { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
  ];
  st.shadeTexLayout = device.createBindGroupLayout({
    label: st.labelPrefix + "shade-tex-bgl",
    entries,
  });
  const mod = device.createShaderModule({
    label: st.labelPrefix + "shade-tex-wgsl",
    code: api.wgpuVisBufferShadeCS({
      textureTable: true,
      textureTableMode: texMode,
      textureTableSize: normalizedSize,
    }),
  });
  st.shadeTexPipeline = device.createComputePipeline({
    label: st.labelPrefix + "shade-tex-pipe",
    layout: device.createPipelineLayout({ bindGroupLayouts: [st.shadeTexLayout] }),
    compute: { module: mod, entryPoint: "shadeVisBuffer" },
  });
  st.shadeTexMode = texMode;
  st.shadeTexTableSize = normalizedSize;
  st.cachedShadeTexBG = null;
  return true;
}

function visBufferEncodeRasterPhase(opts: {
  st: any;
  encoder: any;
  bufs: any;
  rasterBG: any;
  byteOffset: number;
  maxDraws: number;
  late: boolean;
  multiDrawIndirect?: boolean;
}): void {
  const { st, encoder, bufs, rasterBG, byteOffset, maxDraws, late, multiDrawIndirect } = opts;
  const loadOp = late ? "load" : "clear";
  const colorAttach: Record<string, any> = { view: st.visViewObj, loadOp, storeOp: "store" };
  if (!late) colorAttach.clearValue = { r: 0xffffffff, g: 0xffffffff, b: 0, a: 1 };
  const depthAttach: Record<string, any> = { view: st.depthViewObj, depthLoadOp: loadOp, depthStoreOp: "store" };
  if (!late) depthAttach.depthClearValue = 1.0;

  const pass = encoder.beginRenderPass({
    label: st.labelPrefix + (late ? "raster-late" : "raster-early"),
    colorAttachments: [colorAttach],
    depthStencilAttachment: depthAttach,
  });
  pass.setPipeline(st.rasterPipeline);
  pass.setBindGroup(0, rasterBG);
  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  const plan: VisBufferMDIBatchPlan = api.planMDIBatches({
    baseByteOffset: byteOffset,
    drawCount: maxDraws,
    maxDrawsPerBatch: st.opts?.maxDrawsPerMDIBatch,
    multiDrawIndirect: Boolean(multiDrawIndirect),
    compactRaster: Boolean(st.compactRaster),
  });
  if (st.compactRaster) {
    pass.setVertexBuffer(0, bufs.drawArgsAndVis, byteOffset, maxDraws * 20);
  } else {
    pass.setIndexBuffer(bufs.indexPool, "uint32");
  }
  const submitted: VisBufferMDISubmitResult = api.submitMDIBatches(
    pass,
    bufs.drawArgsAndVis,
    plan,
    { compactCountByteOffset: late ? 32 : 16 }
  );
  st.indirectCalls += submitted.drawCallsSubmitted;
  st.mdiBatches += submitted.batchesSubmitted;
  st.mdiCoveredDraws += submitted.indirectDrawsCovered;
  st.mdiMode = submitted.mode;
  st.lastBatchPlan = plan;
  if (submitted.mode === "multi-draw-indirect") {
    st.mdiDrawCalls += submitted.drawCallsSubmitted;
  } else if (submitted.mode === "indexed-indirect-loop") {
    st.mdiFallbackCalls += submitted.drawCallsSubmitted;
    if (multiDrawIndirect) st.mdiFallbackPasses++;
  }
  pass.end();
}

function visBufferEncodeVSMPass(st: any, device: any, encoder: any, vsmBindings: any): any {
  if (!vsmBindings || !visBufferEnsureVSMEvalPipeline(st, device)) return st.fallbackShadowView;
  const ptResource = vsmBindings.vsmPageTableView && vsmBindings.vsmPageTableView.buffer
    ? vsmBindings.vsmPageTableView
    : { buffer: vsmBindings.vsmPageTableBuffer || vsmBindings.vsmPageTableView };
  const ptBuf = (vsmBindings.vsmPageTableView && vsmBindings.vsmPageTableView.buffer) || vsmBindings.vsmPageTableBuffer || vsmBindings.vsmPageTableView;
  let vsmBG = st.cachedVsmBG;
  if (!vsmBG || st.cachedVsmLayout !== st.vsmEvalLayout || st.cachedVsmUniform !== vsmBindings.vsmUniformBuffer || st.cachedVsmPt !== ptBuf || st.cachedVsmPool !== vsmBindings.vsmPhysicalPoolView || st.cachedVsmDepth !== st.depthViewObj || st.cachedVsmMask !== st.shadowMaskViewObj) {
    vsmBG = device.createBindGroup({
      label: st.labelPrefix + "vsm-eval-bg",
      layout: st.vsmEvalLayout,
      entries: [
        { binding: 0, resource: { buffer: vsmBindings.vsmUniformBuffer } },
        { binding: 1, resource: ptResource },
        { binding: 2, resource: vsmBindings.vsmPhysicalPoolView },
        { binding: 3, resource: st.vsmCompSampler },
        { binding: 4, resource: st.depthViewObj },
        { binding: 5, resource: st.shadowMaskViewObj },
      ],
    });
    st.cachedVsmBG = vsmBG; st.cachedVsmLayout = st.vsmEvalLayout; st.cachedVsmUniform = vsmBindings.vsmUniformBuffer; st.cachedVsmPt = ptBuf; st.cachedVsmPool = vsmBindings.vsmPhysicalPoolView; st.cachedVsmDepth = st.depthViewObj; st.cachedVsmMask = st.shadowMaskViewObj;
  }
  const vsmPass = encoder.beginComputePass({ label: st.labelPrefix + "vsm-shadow" });
  vsmPass.setPipeline(st.vsmEvalPipeline);
  vsmPass.setBindGroup(0, vsmBG);
  vsmPass.dispatchWorkgroups(Math.ceil(st.curShadowW / 8), Math.ceil(st.curShadowH / 8), 1);
  vsmPass.end();
  st.vsmShadowPasses++;
  return st.shadowMaskViewObj;
}

function visBufferBuildCullArgs(frame: VisBufferFrameInput, hasVSM: boolean, compactRaster: boolean) {
  return {
    viewProj: frame.viewProj,
    invViewProj: frame.invViewProj,
    prevViewProj: frame.prevViewProj,
    eye: frame.eye,
    maxDistance: frame.maxDistance,
    viewportWidth: frame.width,
    viewportHeight: frame.height,
    lodErrorThreshold: frame.lodErrorThreshold, lodErrorPixels: frame.lodErrorPixels, compactRaster,
    minScreenExtentPx: frame.minScreenExtentPx,
    sunDir: frame.sunDir,
    sunColor: frame.sunColor,
    ambientColor: frame.ambientColor,
    skyColor: frame.skyColor,
    groundColor: frame.groundColor,
    iblStrength: frame.iblStrength,
    envIntensity: frame.envIntensity,
    hasVSM,
    shadowStrength: hasVSM ? 1.0 : 0.0,
    inlineTiming: frame.inlineTiming,
  };
}

function visBufferCollectTextureSources(frame: VisBufferFrameInput): { sourceRef: any[]; sourceIdentity: any; views: any[] } | null {
  const explicitSources = frame.materialTextureViews ?? frame.textureViews ?? frame.textureTableViews;
  const sourceRef: any[] = explicitSources ?? (frame.materials || []).flatMap((m: any) => {
    const views = m?.materialTextureViews ?? m?.textureViews;
    return Array.isArray(views) ? views : [m?.albedoView, m?.baseColorView, m?.normalView, m?.mrView, m?.emissiveView].filter(Boolean);
  });
  if (!Array.isArray(sourceRef) || !sourceRef.length) return null;
  const views = sourceRef.map((v: any) => v?.view ?? v?.textureView ?? v?.gpuView ?? v).filter(Boolean);
  if (!views.length) return null;
  return { sourceRef, sourceIdentity: explicitSources ?? frame.materials ?? sourceRef, views };
}

function visBufferPackTextureArray(
  st: any, device: any, encoder: any, sourceRef: any[], cap: number
): { view: any; size: number } | null {
  const provided = sourceRef.find((v: any) => v?.arrayView)?.arrayView;
  if (provided) return { view: provided, size: Math.min(cap, sourceRef.length) };
  const descs = sourceRef.slice(0, cap).map((v: any) => v?.view ? v : { view: v });
  const tex = descs.map((v: any) => v.texture ?? v.sourceTexture ?? v.view?.texture);
  const w = descs[0]?.width ?? tex[0]?.width, h = descs[0]?.height ?? tex[0]?.height;
  const format = descs[0]?.format ?? tex[0]?.format ?? "rgba8unorm";
  if (!w || !h || !tex.every(Boolean) || !device.createTexture || !encoder?.copyTextureToTexture) return null;
  if (descs.some((d: any, i: number) => (d.width && d.width !== w) || (d.height && d.height !== h) || (d.format && d.format !== format) || (tex[i]?.format && tex[i].format !== format))) return null;
  const copySrc = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_SRC : 1;
  if (tex.some((t: any) => t.usage !== undefined && !(t.usage & copySrc))) return null;
  const usage = (typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.TEXTURE_BINDING : 4) | (typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_DST : 2);
  const packed = device.createTexture({ label: st.labelPrefix + "resident-material-table", size: { width: w, height: h, depthOrArrayLayers: tex.length }, format, usage });
  for (let i = 0; i < tex.length; i++) encoder.copyTextureToTexture({ texture: tex[i], origin: { x: 0, y: 0, z: descs[i]?.layer || 0 } }, { texture: packed, origin: { x: 0, y: 0, z: i } }, { width: w, height: h, depthOrArrayLayers: 1 });
  st.residentTableTexture = packed;
  return { view: packed.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: tex.length }), size: tex.length };
}

function visBufferBuildResidentMaterialTextureTable(
  st: any, device: any, frame: VisBufferFrameInput, mode: Exclude<VisBufferTextureTableMode, "none">, encoder: any
): { view: any; sampler: any; size: number } | null {
  const sampler = frame.textureTableSampler ?? st.opts?.textureTableSampler;
  const explicit = frame.textureTableView ?? st.opts?.textureTableView;
  if (explicit) return { view: explicit, sampler, size: st.opts?.textureTableSize || 64 };
  const collected = visBufferCollectTextureSources(frame);
  if (!collected) return null;
  const { sourceRef, sourceIdentity, views } = collected;
  const requested = st.opts?.textureTableSize ? Math.max(1, Math.floor(st.opts.textureTableSize)) : 0;
  const limit = mode === "bindless" ? device.limits?.maxSampledTexturesPerShaderStage : device.limits?.maxTextureArrayLayers;
  const fallbackCap = mode === "bindless" ? Math.min(64, limit || 64) : Math.min(views.length, limit || views.length);
  const cap = Math.max(1, requested ? Math.min(requested, limit || requested) : fallbackCap);
  if (st.residentTableMode === mode && st.residentTableSource === sourceIdentity && st.residentTableViews?.length === views.length && views.every((v: any, i: number) => st.residentTableViews[i] === v)) {
    st.residentTableCacheHits++;
    return { view: st.residentTableView, sampler, size: st.residentTableSize };
  }
  if (st.residentTableTexture?.destroy) st.residentTableTexture.destroy();
  st.residentTableTexture = null;
  let tableView: any = null, size = Math.min(cap, views.length);
  if (mode === "bindless") {
    const resources = views.slice(0, cap);
    while (resources.length < cap) resources.push(resources[0]);
    tableView = resources; size = cap;
  } else {
    const packed = visBufferPackTextureArray(st, device, encoder, sourceRef, cap);
    if (!packed) return null;
    tableView = packed.view; size = packed.size;
  }
  if (!tableView) return null;
  st.residentTableMode = mode; st.residentTableSource = sourceIdentity; st.residentTableViews = views.slice();
  st.residentTableView = tableView; st.residentTableSize = size; st.residentTableBuilds++;
  return { view: tableView, sampler, size };
}

function visBufferEncodeShadePass(opts: {
  st: any;
  device: any;
  encoder: any;
  bufs: any;
  activeShadowView: any;
  frame: VisBufferFrameInput;
  textureTableMode: VisBufferTextureTableMode;
  api: any;
}): void {
  const { st, device, encoder, bufs, activeShadowView, frame, textureTableMode, api } = opts;
  const explicitTexView = frame.textureTableView ?? st.opts?.textureTableView ?? null;
  const activeTable = textureTableMode === "none" ? null : visBufferBuildResidentMaterialTextureTable(st, device, frame, textureTableMode, encoder);
  const activeTexView = explicitTexView ?? activeTable?.view ?? null;
  const activeTexSampler = frame.textureTableSampler ?? st.opts?.textureTableSampler ?? activeTable?.sampler ?? null;
  const useTexTable = Boolean(
    textureTableMode !== "none" &&
    activeTexView &&
    visBufferEnsureShadeTexPipeline(
      st,
      device,
      api,
      textureTableMode,
      activeTable?.size || st.opts?.textureTableSize || 64
    )
  );
  let shadePipeline = st.shadePipeline;
  let shadeBG: any;
  if (useTexTable) {
    const resolvedSampler = activeTexSampler || st.materialTexSampler;
    shadePipeline = st.shadeTexPipeline;
    shadeBG = st.cachedShadeTexBG;
    if (!shadeBG || st.cachedShadeTexLayout !== st.shadeTexLayout || st.cachedShadeTexViewU !== bufs.viewUniforms || st.cachedShadeTexVP !== bufs.vertexPool || st.cachedShadeTexIP !== bufs.indexPool || st.cachedShadeTexM !== bufs.meshlets || st.cachedShadeTexIM !== bufs.instancesMaterials || st.cachedShadeTexVis !== st.visViewObj || st.cachedShadeTexDepth !== st.depthViewObj || st.cachedShadeTexColor !== st.colorViewObj || st.cachedShadeTexNR !== st.normalRoughViewObj || st.cachedShadeTexShadow !== activeShadowView || st.cachedShadeTexTable !== activeTexView || st.cachedShadeTexSampler !== resolvedSampler) {
      shadeBG = device.createBindGroup({
        label: st.labelPrefix + "shade-tex-bg",
        layout: st.shadeTexLayout,
        entries: [
          { binding: 0, resource: { buffer: bufs.viewUniforms } },
          { binding: 1, resource: { buffer: bufs.vertexPool } },
          { binding: 2, resource: { buffer: bufs.indexPool } },
          { binding: 3, resource: { buffer: bufs.meshlets } },
          { binding: 4, resource: { buffer: bufs.instancesMaterials } },
          { binding: 5, resource: st.visViewObj },
          { binding: 6, resource: st.depthViewObj },
          { binding: 7, resource: st.colorViewObj },
          { binding: 8, resource: st.normalRoughViewObj },
          { binding: 9, resource: activeShadowView },
          { binding: 10, resource: activeTexView },
          { binding: 11, resource: resolvedSampler },
        ],
      });
      st.cachedShadeTexBG = shadeBG; st.cachedShadeTexLayout = st.shadeTexLayout; st.cachedShadeTexViewU = bufs.viewUniforms; st.cachedShadeTexVP = bufs.vertexPool; st.cachedShadeTexIP = bufs.indexPool; st.cachedShadeTexM = bufs.meshlets; st.cachedShadeTexIM = bufs.instancesMaterials; st.cachedShadeTexVis = st.visViewObj; st.cachedShadeTexDepth = st.depthViewObj; st.cachedShadeTexColor = st.colorViewObj; st.cachedShadeTexNR = st.normalRoughViewObj; st.cachedShadeTexShadow = activeShadowView; st.cachedShadeTexTable = activeTexView; st.cachedShadeTexSampler = resolvedSampler;
    }
    st.textureTableActive = true;
    st.textureTableMode = textureTableMode;
  } else {
    shadeBG = st.cachedShadeBG;
    if (!shadeBG || st.cachedShadeLayout !== st.shadeLayout || st.cachedShadeViewU !== bufs.viewUniforms || st.cachedShadeVP !== bufs.vertexPool || st.cachedShadeIP !== bufs.indexPool || st.cachedShadeM !== bufs.meshlets || st.cachedShadeIM !== bufs.instancesMaterials || st.cachedShadeVis !== st.visViewObj || st.cachedShadeDepth !== st.depthViewObj || st.cachedShadeColor !== st.colorViewObj || st.cachedShadeNR !== st.normalRoughViewObj || st.cachedShadeShadow !== activeShadowView) {
      shadeBG = device.createBindGroup({
        label: st.labelPrefix + "shade-bg",
        layout: st.shadeLayout,
        entries: [
          { binding: 0, resource: { buffer: bufs.viewUniforms } },
          { binding: 1, resource: { buffer: bufs.vertexPool } },
          { binding: 2, resource: { buffer: bufs.indexPool } },
          { binding: 3, resource: { buffer: bufs.meshlets } },
          { binding: 4, resource: { buffer: bufs.instancesMaterials } },
          { binding: 5, resource: st.visViewObj },
          { binding: 6, resource: st.depthViewObj },
          { binding: 7, resource: st.colorViewObj },
          { binding: 8, resource: st.normalRoughViewObj },
          { binding: 9, resource: activeShadowView },
        ],
      });
      st.cachedShadeBG = shadeBG; st.cachedShadeLayout = st.shadeLayout; st.cachedShadeViewU = bufs.viewUniforms; st.cachedShadeVP = bufs.vertexPool; st.cachedShadeIP = bufs.indexPool; st.cachedShadeM = bufs.meshlets; st.cachedShadeIM = bufs.instancesMaterials; st.cachedShadeVis = st.visViewObj; st.cachedShadeDepth = st.depthViewObj; st.cachedShadeColor = st.colorViewObj; st.cachedShadeNR = st.normalRoughViewObj; st.cachedShadeShadow = activeShadowView;
    }
    st.textureTableActive = false;
    st.textureTableMode = "none";
    if (textureTableMode !== "none") st.textureTableFallbackFrames++;
  }
  const shadeDesc: Record<string, unknown> = { label: st.labelPrefix + "deferred-pbr" };
  if (frame.timestampWrites && !frame.inlineTiming) shadeDesc.timestampWrites = frame.timestampWrites;
  const shadePass = encoder.beginComputePass(shadeDesc);
  shadePass.setPipeline(shadePipeline);
  shadePass.setBindGroup(0, shadeBG);
  shadePass.dispatchWorkgroups(Math.ceil(st.curW / 8), Math.ceil(st.curH / 8), 1);
  shadePass.end();
  visBufferEncodeTileClassifiedShadePass(st, device, encoder, bufs, frame);
}

function visBufferEncodeTileClassifiedShadePass(st: any, device: any, encoder: any, bufs: any, frame: VisBufferFrameInput): void {
  st.classifiedMaterials = 0;
  st.classifiedTiles = 0;
  st.indirectMaterialPasses = 0;
  const input = frame as any;
  const tileApi = (window as any).__gosx_scene3d_visbuffer_tile_classify_api;
  const registry = input.tileClassified === true ? input.selenaVisBufferRegistry : null;
  if (!tileApi || typeof tileApi.encodeVisBufferTileClassifiedPass !== "function" || !registry) return;
  const sceneApi = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  try {
    const result = tileApi.encodeVisBufferTileClassifiedPass({
      device,
      encoder,
      sceneStructsWGSL: sceneApi?.WGSL_GPU_SCENE_STRUCTS || "",
      label: st.labelPrefix + "tile-classified",
      cacheOwner: st,
      registry,
      viewUniforms: bufs.viewUniforms,
      visTexture: st.visViewObj,
      meshlets: bufs.meshlets,
      instancesMaterials: bufs.instancesMaterials,
      width: st.curW,
      height: st.curH,
      materialCount: st.gpuScene.counts().materialCount,
    });
    if (result) {
      st.classifiedMaterials = result.classifiedMaterials;
      st.classifiedTiles = result.classifiedTiles;
      st.indirectMaterialPasses = result.indirectMaterialPasses;
    }
  } catch {
    st.classifiedMaterials = 0;
    st.classifiedTiles = 0;
    st.indirectMaterialPasses = 0;
  }
}

function visBufferEnsureRasterBindGroup(st: any, device: any, bufs: any, rasterIndices: any): any {
  let rasterBG = st.cachedRasterBG;
  if (!rasterBG || st.cachedRasterLayout !== st.rasterLayout || st.cachedRasterViewU !== bufs.viewUniforms || st.cachedRasterVP !== bufs.vertexPool || st.cachedRasterM !== rasterIndices || st.cachedRasterIM !== bufs.instancesMaterials) {
    rasterBG = device.createBindGroup({
      label: st.labelPrefix + "raster-bg",
      layout: st.rasterLayout,
      entries: [
        { binding: 0, resource: { buffer: bufs.viewUniforms } },
        { binding: 1, resource: { buffer: bufs.vertexPool } },
        { binding: 2, resource: { buffer: rasterIndices } },
        { binding: 3, resource: { buffer: bufs.instancesMaterials } },
      ],
    });
    st.cachedRasterBG = rasterBG; st.cachedRasterLayout = st.rasterLayout; st.cachedRasterViewU = bufs.viewUniforms; st.cachedRasterVP = bufs.vertexPool; st.cachedRasterM = rasterIndices; st.cachedRasterIM = bufs.instancesMaterials;
  }
  return rasterBG;
}

function visBufferResolveEffectiveTexMode(frame: VisBufferFrameInput, neg: VisBufferNegotiation): VisBufferTextureTableMode {
  const hasMaterialViews = Boolean(frame.materialTextureViews?.length || frame.textureViews?.length || frame.textureTableViews?.length || frame.materials?.length);
  if ((frame.textureTableView || hasMaterialViews) && neg.textureTableMode === "none") {
    return hasMaterialViews && !frame.textureTableView && neg.bindlessTextures ? "bindless" : "array";
  }
  return neg.textureTableMode;
}

function visBufferRenderFrameInternal(
  st: any,
  negotiate: () => VisBufferNegotiation,
  prepare: (w: number, h: number) => boolean,
  encoder: any,
  frame: VisBufferFrameInput
): boolean {
  if (st.disposed || !encoder || !frame) return false;
  const neg = negotiate();
  if (!neg.supported || !st.gpuScene) {
    st.fallbackFrames++;
    return st.opts && typeof st.opts.onForwardFallback === "function" ? st.opts.onForwardFallback(encoder, frame) : false;
  }
  const device = visBufferResolveDevice(st);
  if (!device) return false;
  if (typeof st.gpuScene.selectDAGCut === "function") {
    const threshold = Number.isFinite(frame.lodErrorThreshold) && !Number.isFinite(frame.lodErrorPixels) ? frame.lodErrorThreshold : null;
    st.gpuScene.selectDAGCut(threshold);
  }
  const counts = st.gpuScene.counts();
  if (counts.totalClusterDraws <= 0) return false;

  st.halfResShadow = Boolean(frame.halfResShadow ?? st.opts?.halfResShadow);
  prepare(frame.width, frame.height);
  const bufs = st.gpuScene.buffers();
  if (!bufs.vertexPool || !bufs.indexPool || !bufs.meshlets || !bufs.instancesMaterials || !bufs.drawArgsAndVis) {
    return false;
  }

  const rasterBG = visBufferEnsureRasterBindGroup(st, device, bufs, st.compactRaster ? bufs.indexPool : bufs.meshlets);

  const vsmBindings = frame.vsm && frame.vsm.vsmPageTableView ? frame.vsm : null;
  const hasVSM = Boolean(vsmBindings && vsmBindings.vsmPageTableView && vsmBindings.vsmPhysicalPoolView && vsmBindings.vsmUniformBuffer && st.shadowMaskViewObj);
  const cullArgs = visBufferBuildCullArgs(frame, hasVSM, st.compactRaster);
  const baseOffset = counts.drawIndirectByteOffset;
  const strideDraws = counts.maxDrawArgs || Math.max(64, counts.totalClusterDraws);
  const maxDraws = Math.min(counts.totalClusterDraws, strideDraws);

  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  st.gpuScene.dispatchEarlyCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset, maxDraws, late: false, multiDrawIndirect: neg.multiDrawIndirect });
  st.gpuScene.buildHiZ(encoder, st.depthViewObj, frame.width, frame.height, Boolean(frame.inlineTiming));
  st.gpuScene.dispatchLateCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset + strideDraws * 20, maxDraws, late: true, multiDrawIndirect: neg.multiDrawIndirect });
  visBufferExecuteHybridSWRaster(st, device, encoder, frame);

  const activeShadowView = hasVSM ? visBufferEncodeVSMPass(st, device, encoder, vsmBindings) : st.fallbackShadowView;
  visBufferEncodeShadePass({ st, device, encoder, bufs, activeShadowView, frame, textureTableMode: visBufferResolveEffectiveTexMode(frame, neg), api });
  st.renderedFrames++;
  return true;
}

function visBufferFirstDefined<T>(values: T[]): T | null {
  for (let i = 0; i < values.length; i++) if (values[i]) return values[i]!;
  return null;
}

function visBufferResolveHybridSW(st: any, frame: VisBufferFrameInput): any {
  const configured = st.opts?.hybridSW;
  if (configured !== true && (!configured || typeof configured !== "object")) return null;
  const scene = st.gpuScene;
  if (!scene || typeof scene.partitionSurvivingClusters !== "function" || typeof scene.dispatchSWRaster !== "function") return null;
  const config: any = configured === true ? {} : configured;
  const frameHybrid: any = frame.hybridSW && typeof frame.hybridSW === "object" ? frame.hybridSW : {};
  const frameRaster: any = visBufferFirstDefined([
    frame.swRaster,
    frameHybrid.swRaster,
    config.swRaster,
    st.opts?.swRaster,
    frameHybrid.triangleBuffer || frameHybrid.controller ? frameHybrid : null,
    config.triangleBuffer ? config : null,
  ]);
  const source: any = visBufferFirstDefined([frameRaster?.options, frameRaster, config.options, st.opts?.swRaster, config]);
  const clusters: Array<{ screenExtentPx: number; triangleCount?: number }> | null = visBufferFirstDefined([
    frame.survivingClusters,
    frameHybrid.survivingClusters,
    frameHybrid.clusters,
    frameRaster?.survivingClusters,
    config.survivingClusters,
    source?.survivingClusters,
  ]);
  if (!Array.isArray(clusters)) return null;
  const api = visBufferFirstDefined([
    frameHybrid.api,
    frameRaster?.api,
    config.api,
    typeof window !== "undefined" ? (window as any).__gosx_scene3d_sw_raster_wgpu_api : null,
  ]);
  const controller = visBufferFirstDefined([
    frame.swRasterController,
    frameHybrid.controller,
    frameRaster?.controller,
    source?.controller,
    config.controller,
    st.opts?.swRasterController,
  ]);
  const canCreate = typeof api?.createSWRasterWGPUController === "function" && Boolean(source?.triangleBuffer) && Boolean(source?.visBuffer);
  if (!controller && !canCreate) return null;
  return { scene, config, source, clusters, api, controller };
}

function visBufferAcquireHybridSWController(st: any, device: any, encoder: any, frame: VisBufferFrameInput, ctx: any, swTriangleCount: number): any {
  if (ctx.controller) return ctx.controller;
  const indirectArgsBuffer = ctx.scene.swIndirectArgsBuffer?.();
  if (!indirectArgsBuffer || typeof encoder.beginComputePass !== "function") return null;
  const width = Number.isFinite(ctx.source.width) ? ctx.source.width : frame.width;
  const height = Number.isFinite(ctx.source.height) ? ctx.source.height : frame.height;
  if (!(width > 0) || !(height > 0)) return null;
  const previous = st.swRasterControllerCache;
  if (previous && previous.source === ctx.source && previous.device === device && previous.width === width && previous.height === height) {
    return previous.controller;
  }
  if (previous?.controller && typeof previous.controller.destroy === "function") previous.controller.destroy();
  const controller = ctx.api.createSWRasterWGPUController(device, {
    ...ctx.source,
    width,
    height,
    triangleCount: swTriangleCount,
    indirectArgsBuffer,
  });
  st.swRasterControllerCache = { source: ctx.source, device, width, height, controller };
  st.swRasterController = controller;
  st.swRasterControllerOwned = true;
  return controller;
}

function visBufferExecuteHybridSWRaster(st: any, device: any, encoder: any, frame: VisBufferFrameInput): boolean {
  const ctx = visBufferResolveHybridSW(st, frame);
  if (!ctx) return false;
  const threshold = Number.isFinite(ctx.config.thresholdPx) ? ctx.config.thresholdPx : 4;
  const partition = ctx.scene.partitionSurvivingClusters(ctx.clusters, threshold);
  if (!partition || partition.swTriangleCount <= 0) return false;
  const controller = visBufferAcquireHybridSWController(st, device, encoder, frame, ctx, partition.swTriangleCount);
  if (typeof controller?.dispatch !== "function" || typeof encoder.beginComputePass !== "function") return false;
  const pass = encoder.beginComputePass({ label: "gosx-visbuffer-hybrid-sw-raster" });
  try {
    return ctx.scene.dispatchSWRaster(pass, controller);
  } finally {
    if (typeof pass?.end === "function") pass.end();
  }
}

function visBufferControllerStats(st: any, negotiate: () => VisBufferNegotiation): Record<string, unknown> {
  const n = st.negotiation || negotiate();
  return {
    mode: n.mode,
    supported: n.supported,
    maxStorageBuffersPerStage: 4,
    renderedFrames: st.renderedFrames,
    fallbackFrames: st.fallbackFrames,
    indirectCalls: st.indirectCalls, compactRaster: Boolean(st.compactRaster),
    mdiMode: st.mdiMode,
    mdiBatches: st.mdiBatches,
    mdiDrawCalls: st.mdiDrawCalls,
    mdiFallbackCalls: st.mdiFallbackCalls,
    mdiFallbackPasses: st.mdiFallbackPasses,
    mdiCoveredDraws: st.mdiCoveredDraws,
    lastBatchPlan: st.lastBatchPlan,
    textureTableMode: st.textureTableMode,
    textureTableActive: Boolean(st.textureTableActive),
    textureTableFallbackFrames: st.textureTableFallbackFrames,
    classifiedMaterials: st.classifiedMaterials,
    classifiedTiles: st.classifiedTiles,
    indirectMaterialPasses: st.indirectMaterialPasses,
    residentTextureTableBuilds: st.residentTableBuilds, residentTextureTableCacheHits: st.residentTableCacheHits,
    vsmShadowPasses: st.vsmShadowPasses,
    width: st.curW,
    height: st.curH,
    gpuScene: st.gpuScene ? st.gpuScene.stats() : null,
  };
}

function visBufferDisposeController(st: any, ctrl: VisBufferController, dev: any): void {
  if (st.disposed) return;
  st.disposed = true;
  const tileApi = (window as any).__gosx_scene3d_visbuffer_tile_classify_api;
  if (tileApi && typeof tileApi.releaseVisBufferTileBuffers === "function") tileApi.releaseVisBufferTileBuffers(st);
  if (st.swRasterControllerOwned && st.swRasterController && typeof st.swRasterController.destroy === "function") st.swRasterController.destroy();
  st.swRasterController = st.swRasterControllerCache = null;
  st.swRasterControllerOwned = false;
  visBufferDestroyTargets(st);
  visBufferDestroyTex(st.fallbackShadowTex);
  visBufferDestroyTex(st.residentTableTexture);
  st.residentTableTexture = st.residentTableView = st.residentTableSource = null;
  st.residentTableViews = [];
  st.fallbackShadowTex = st.fallbackShadowView = st.vsmCompSampler = st.materialTexSampler = null;
  st.rasterLayout = st.rasterPipeline = st.shadeLayout = st.shadePipeline = st.shadeTexLayout = st.shadeTexPipeline = st.vsmEvalLayout = st.vsmEvalPipeline = null;
  st.shadeTexMode = "none"; st.shadeTexTableSize = 0;
  st.cachedVsmBG = st.cachedShadeBG = st.cachedShadeTexBG = st.cachedRasterBG = null;
  if (st.gpuScene && typeof st.gpuScene.dispose === "function") st.gpuScene.dispose();
  visAllControllers.delete(ctrl);
  if (dev && typeof dev === "object" && visActiveControllersByOwner.get(dev) === ctrl) {
    visActiveControllersByOwner.delete(dev);
  }
}

function visBufferRegisterController(ctrl: VisBufferController, ownerOrDev: any): void {
  visAllControllers.add(ctrl);
  if (ownerOrDev && typeof ownerOrDev === "object" && !visActiveControllersByOwner.has(ownerOrDev)) {
    visActiveControllersByOwner.set(ownerOrDev, ctrl);
  }
}

function visBufferGetController(ownerOrDevice: any, opts?: VisBufferCreateOptions, deviceHint?: any): VisBufferController | null {
  const device = deviceHint || ownerOrDevice?.device || ownerOrDevice?.resources?.device || ownerOrDevice;
  return visBufferControllerForOwner(visBufferResolveOwnerKey(ownerOrDevice) || device, device, opts);
}

function visBufferControllerForOwner(ownerKey: any, device: any, opts?: VisBufferCreateOptions): VisBufferController | null {
  if (!ownerKey || !device || typeof device !== "object") return null;
  let ctrl = visActiveControllersByOwner.get(ownerKey);
  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  if ((!ctrl || ctrl.isDisposed()) && api && typeof api.createVisBufferController === "function") {
    ctrl = api.createVisBufferController({ device, owner: ownerKey }, opts);
    if (ctrl) visActiveControllersByOwner.set(ownerKey, ctrl);
  }
  return ctrl || null;
}

interface VisDAGAsset {
  url: string;
  abort: AbortController;
  input?: any;
  failure?: string;
}

// A pending load may predate the first GPU controller. Tie cancellation
// to the scene owner, including during a device reset or an early unmount.
let visDAGAssets = new WeakMap<object, VisDAGAsset>();
const visDAGPending = new Set<VisDAGAsset>();

function visBufferReleaseDAG(owner?: object) {
  if (owner) {
    const asset = visDAGAssets.get(owner);
    if (asset) {
      visDAGAssets.delete(owner);
      visDAGPending.delete(asset);
      asset.abort.abort();
    }
    return;
  }
  for (const a of visDAGPending) a.abort.abort();
  visDAGPending.clear();
  visDAGAssets = new WeakMap();
}

function visBufferOpenDAG(ctx: any, device: any, owner: object, url: string, api: any): VisDAGAsset {
  const previous = visDAGAssets.get(owner);
  if (previous?.url === url) return previous;
  visBufferReleaseDAG(owner);
  const asset: VisDAGAsset = { url, abort: new AbortController() };
  visDAGAssets.set(owner, asset);
  visDAGPending.add(asset);
  api.fetchDAG(url, ctx.materials || ctx.bundle?.materials, device?.limits, asset.abort.signal).then(
    (input: any) => { asset.input = input; },
    (err: any) => {
      if (asset.abort.signal.aborted) return;
      asset.failure = String(err?.message || err);
      console.warn("Scene3D meshlet load failed", asset.failure);
    },
  ).finally(() => {
    visDAGPending.delete(asset);
    if (visDAGAssets.get(owner) === asset) ctx.onDAGReady?.();
  });
  return asset;
}

function visBufferDisposeAll(ownerOrDevice?: any): void {
  visBufferReleaseDAG(ownerOrDevice);
  const key = visActiveControllersByOwner.has(ownerOrDevice) ? ownerOrDevice : visBufferResolveOwnerKey(ownerOrDevice);
  if (key && typeof key === "object") {
    visForwardResources.delete(key);
    const c = visActiveControllersByOwner.get(key);
    if (c) {
      c.dispose();
      visActiveControllersByOwner.delete(key);
    }
    return;
  }
  for (const c of Array.from(visAllControllers)) c.dispose();
  visAllControllers.clear();
}

function visBufferExtractSun(ctx: any): { sunDir: [number, number, number]; sunColor: [number, number, number] } {
  const lights: any[] = (ctx && ctx.lights) || (ctx && ctx.bundle && ctx.bundle.lights) || [];
  let sunDir: [number, number, number] = ctx && ctx.sunDir ? ctx.sunDir : [0.5, 0.8, 0.3];
  let sunColor: [number, number, number] = ctx && ctx.sunColor ? ctx.sunColor : [3.0, 2.85, 2.6];
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (!l || String(l.kind || "").toLowerCase() !== "directional") continue;
    if (typeof l.directionX === "number" || typeof l.directionY === "number") {
      sunDir = [-Number(l.directionX ?? 0), -Number(l.directionY ?? -1), -Number(l.directionZ ?? 0)];
    } else if (Array.isArray(l.direction)) {
      sunDir = [-Number(l.direction[0] ?? 0), -Number(l.direction[1] ?? -1), -Number(l.direction[2] ?? 0)];
    }
    if (Array.isArray(l.color)) {
      const inten = typeof l.intensity === "number" ? l.intensity : 1;
      sunColor = [Number(l.color[0] ?? 1) * inten, Number(l.color[1] ?? 1) * inten, Number(l.color[2] ?? 1) * inten];
    }
    break;
  }
  return { sunDir, sunColor };
}

function visBufferExtractLighting(ctx: any) {
  const env = (ctx && ctx.environment) || (ctx && ctx.bundle && ctx.bundle.environment) || {};
  const { sunDir, sunColor } = visBufferExtractSun(ctx);
  return {
    sunDir,
    sunColor,
    ambientColor: (ctx && ctx.ambientColor) || (env && Array.isArray(env.ambientColor) ? env.ambientColor : [0.18, 0.22, 0.28]) as [number, number, number],
    skyColor: (ctx && ctx.skyColor) || (env && env.sky && Array.isArray(env.sky.zenithColor) ? env.sky.zenithColor : [0.42, 0.62, 0.92]) as [number, number, number],
    groundColor: (ctx && ctx.groundColor) || (env && env.sky && Array.isArray(env.sky.groundColor) ? env.sky.groundColor : [0.14, 0.12, 0.10]) as [number, number, number],
  };
}

function visBufferFallbackResult(ok: boolean, mode: string, reason: string, fallbackDraws: any): Record<string, unknown> {
  return {
    ok,
    rendered: false,
    mode,
    reason,
    fallbackDraws,
    colorView: null,
    depthView: null,
    visView: null,
    normalRoughnessView: null,
    shadowMaskView: null,
    controller: null,
  };
}

function visBufferFrameParams(ctx: any, ownerKey: any) {
  const width = Math.max(1, (ctx.width || ctx.scaledW || ctx.viewportWidth || 1280) | 0);
  const height = Math.max(1, (ctx.height || ctx.scaledH || ctx.viewportHeight || 720) | 0);
  const cam = ctx.camera || {};
  const eye: [number, number, number] = ctx.eye || ctx.cameraPos || [Number(cam.x || 0), Number(cam.y || 0), Number(cam.z !== undefined ? cam.z : 5)];
  const viewProj = ctx.viewProj || ctx.viewProjection || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lighting = visBufferExtractLighting(ctx);
  const vsmApi = visBufferGetVSMAPI();
  const vsmBindings = ctx.vsm === undefined ? vsmApi?.getBindings?.(ownerKey) : ctx.vsm;

  return {
    width, height, viewProj, invViewProj: ctx.invViewProj, prevViewProj: ctx.prevViewProj, eye,
    maxDistance: ctx.maxDistance, lodErrorThreshold: ctx.lodErrorThreshold, minScreenExtentPx: ctx.minScreenExtentPx,
    lodErrorPixels: ctx.lodErrorPixels ?? ctx.options?.lodErrorPixels,
    sunDir: lighting.sunDir, sunColor: lighting.sunColor, ambientColor: lighting.ambientColor,
    skyColor: lighting.skyColor, groundColor: lighting.groundColor, iblStrength: ctx.iblStrength,
    envIntensity: ctx.envIntensity, vsm: vsmBindings, inlineTiming: Boolean(ctx.inlineTiming), timestampWrites: ctx.timestampWrites,
    materialTextureViews: ctx.materialTextureViews ?? ctx.textureTableViews ?? ctx.textureViews,
    materials: ctx.materials,
    hybridSW: ctx.hybridSW,
    swRaster: ctx.swRaster,
    swRasterController: ctx.swRasterController,
    survivingClusters: ctx.survivingClusters ?? ctx.swRaster?.survivingClusters ?? ctx.hybridSW?.survivingClusters,
  };
}

function visBufferRenderFrame(ctx: any): Record<string, unknown> {
  const emptyFallback = { alpha: [] as any[], additive: [] as any[], selena: [] as any[], nonIndexed: [] as any[], all: [] as any[], hasFallback: false, opaqueVisCount: 0 };
  if (!ctx) return visBufferFallbackResult(false, "forward-fallback", "missing-context", emptyFallback);
  const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
  const gpuSceneApi = typeof window !== "undefined" ? (window as any).__gosx_scene3d_gpu_scene_wgpu_api : null;
  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  const ownerKey = visBufferResolveOwnerKey(ctx, device) || device;
  const neg = api?.negotiateSupport?.(device, ctx.options) || { supported: false, reason: "missing-api" };
  const dagURL = ctx.options?.dagURL;
  if (ownerKey && !dagURL && visDAGAssets.has(ownerKey)) visBufferReleaseDAG(ownerKey);
  if (dagURL && !ctx.uploadInput && device && neg.supported && gpuSceneApi?.fetchDAG) {
    const dag = visBufferOpenDAG(ctx, device, ownerKey, dagURL, gpuSceneApi);
    if (!dag.input) return visBufferFallbackResult(!dag.failure, "forward-fallback", dag.failure || "loading-dag", emptyFallback);
    ctx = { ...ctx, uploadInput: dag.input };
  }
  const extracted = gpuSceneApi && typeof gpuSceneApi.extractSceneForVisBuffer === "function"
    ? gpuSceneApi.extractSceneForVisBuffer(ctx)
    : { uploadInput: ctx.uploadInput || null, fallbackDraws: emptyFallback, geometryHash: "none" };
  if (!neg.supported) return visBufferFallbackResult(false, "forward-fallback", neg.reason, extracted.fallbackDraws);
  if (!ctx.encoder) return visBufferFallbackResult(false, "forward-fallback", "missing-encoder", extracted.fallbackDraws);
  if (!extracted.uploadInput || extracted.fallbackDraws.opaqueVisCount === 0) {
    return visBufferFallbackResult(true, "visbuffer", "no-visbuffer-draws", extracted.fallbackDraws);
  }
  const ctrl = ctx.controller || visBufferControllerForOwner(ownerKey, device, ctx.options);
  if (!ctrl) return visBufferFallbackResult(false, "forward-fallback", "missing-controller", extracted.fallbackDraws);

  const syncStats = ctrl.syncScene(extracted.uploadInput);
  if (syncStats?.ok === false) return visBufferFallbackResult(false, "forward-fallback", syncStats.reason || "upload-failed", extracted.fallbackDraws);
  const rendered = ctrl.render(ctx.encoder, visBufferFrameParams(ctx, ownerKey));

  return {
    ok: rendered,
    rendered,
    mode: rendered ? "visbuffer" : "forward-fallback",
    reason: rendered ? "ok" : "render-skipped",
    colorView: ctrl.colorView(),
    depthView: ctrl.depthView(),
    visView: ctrl.visView(),
    normalRoughnessView: ctrl.normalRoughnessView(),
    shadowMaskView: ctrl.shadowMaskView(),
    fallbackDraws: extracted.fallbackDraws,
    syncStats,
    stats: ctrl.stats(),
    controller: ctrl,
  };
}

function visBufferForwardOpaque(vis: any, opaque: any[]): any[] {
  if (!vis?.fallbackDraws?.coveredDraws) return opaque;
  const covered = new Set(vis.fallbackDraws.coveredDraws);
  const fallback = new Set(vis.fallbackDraws.all);
  return opaque.filter(draw => fallback.has(draw) || !covered.has(draw));
}

const visForwardResources = new WeakMap<object, any>();

function visBufferSeedForwardPass(ctx: any): void {
  const { owner, device, pass, vis, samples, specular } = ctx;
  let cache = visForwardResources.get(owner);
  if (!cache) {
    cache = { pipelines: new Map(), layout: device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
    ] }) };
    visForwardResources.set(owner, cache);
  }
  const key = samples + "|" + specular;
  let pipeline = cache.pipelines.get(key);
  if (!pipeline) {
    const specularField = specular ? ", @location(1) specular: vec4f" : "";
    const specularValue = specular ? ", vec4f(0)" : "";
    const module = device.createShaderModule({ label: "gosx-visbuffer-seed", code: [
      "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3))[i], 0, 1); }",
      " @group(0) @binding(0) var color: texture_2d<f32>;",
      " @group(0) @binding(1) var depth: texture_depth_2d;",
      " struct VisSeed { @location(0) color: vec4f, @builtin(frag_depth) depth: f32" + specularField + " };",
      " @fragment fn seed(@builtin(position) pos: vec4f) -> VisSeed {",
      "   let px = vec2i(pos.xy); let z = textureLoad(depth, px, 0);",
      "   if (z >= 1.0) { discard; }",
      "   return VisSeed(textureLoad(color, px, 0), z" + specularValue + ");",
      " }",
    ].join("\n") });
    pipeline = ctx.createPipeline(device, "render", { label: "gosx-visbuffer-seed",
      layout: device.createPipelineLayout({ bindGroupLayouts: [cache.layout] }),
      vertex: { module, entryPoint: "vertexMain" },
      fragment: { module, entryPoint: "seed", targets: specular ? [{ format: "rgba16float" }, { format: "rgba16float" }] : [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "always" },
      multisample: { count: samples },
    });
    cache.pipelines.set(key, pipeline);
  }
  const cView = vis.outputView || vis.colorView;
  if (!cache.bg || cache.bgColor !== cView || cache.bgDepth !== vis.depthView) {
    cache.bgColor = cView; cache.bgDepth = vis.depthView;
    cache.bg = device.createBindGroup({ layout: cache.layout, entries: [
      { binding: 0, resource: cView }, { binding: 1, resource: vis.depthView },
    ] });
  }
  pass.setPipeline(ctx.requirePipeline(pipeline));
  pass.setBindGroup(0, cache.bg);
  pass.draw(3);
}

Object.assign((window as any).__gosx_scene3d_visbuffer_wgpu_api, {
  wgpuVisBufferVSMEvalCS: visBufferVSMEvalCS,
  getController: visBufferGetController,
  releaseDAG: visBufferReleaseDAG,
  seedForwardPass: visBufferSeedForwardPass,
  forwardOpaque: visBufferForwardOpaque,
  renderVisBufferFrame: visBufferRenderFrame,
  buildResidentMaterialTextureTable: visBufferBuildResidentMaterialTextureTable,
  encodeTileClassifiedShadePass: visBufferEncodeTileClassifiedShadePass,
  dispose: visBufferDisposeAll,
});
