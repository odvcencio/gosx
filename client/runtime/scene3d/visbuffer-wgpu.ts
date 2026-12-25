// visbuffer-wgpu.ts — Content-gated Visibility Buffer 2-pass Hi-Z + drawIndexedIndirect +
// deferred compute PBR using <= 4 mega-packed storage buffers per shader stage
// (vertexPool, indexPool, meshlets, instancesMaterials).
// Exposed via window.__gosx_scene3d_visbuffer_wgpu_api.

type VisBufferTextureTableMode = "none" | "array" | "bindless";
type VisBufferMDIMode = "multi-draw-indirect" | "indexed-indirect-loop" | "compact-indirect";

interface VisBufferShadeOptions {
  samples?: number; maps?: boolean; tiles?: boolean; // for MapShading of cluster-material-wgpu.mts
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
  hybridSW?: boolean | any; swRaster?: any;
  tileClassify?: boolean; meshletMaxVertices?: number; meshletMaxTriangles?: number;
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
  samples?: number; // of the main pass; the visibility targets match it
  onReady?: () => void; // asks for another frame
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
  swRaster?: any; hybridSW?: any; shadowMaps?: any[]; newPages?: any; maps?: any; // ShadowMap of cluster-shadows-wgpu.mts and NewPages, for the copies, and MaterialMaps
}

const VB_MAX_LIGHTS = 256; // the forward renderer's limit, which reports "light-cap" above it
const VB_LIGHT_FLOATS = 28;

// The forward renderer's lights, environment and fog, without maps: same light
// types, BRDF, hemisphere ambient and fog, so a surface matches either path.
const WGSL_VISBUFFER_LIGHTING = `
struct VBLight { position: vec4f, direction: vec4f, color: vec4f, params: vec4f, groundPenumbra: vec4f, areaHalfWidth: vec4f, areaHalfHeight: vec4f };
struct VBLights { counts: vec4u, items: array<VBLight, ${VB_MAX_LIGHTS}> };
struct VBEnv { ambientColor: vec3f, ambientIntensity: f32, skyColor: vec3f, skyIntensity: f32, groundColor: vec3f, groundIntensity: f32, envIntensity: f32, envRotation: f32, hasIBL: u32, radianceMipLevels: u32, hasEnvMap: u32, envMapMaxLod: f32, lightModel: u32, probeCount: u32 };
struct VBFog { color: vec3f, density: f32, enabled: u32, pad0: u32, pad1: u32, pad2: u32 };
@group(0) @binding(12) var<uniform> vbLights: VBLights;
@group(0) @binding(13) var<uniform> vbEnv: VBEnv;
@group(0) @binding(14) var<uniform> vbFog: VBFog;
@group(0) @binding(15) var cascadeMaskTex: texture_2d<f32>;

// Set where a pixel holds more than one triangle.
var<private> vbEdgePixel: bool = false; var<private> vbOcclusion: f32 = 1.0; // from a map, for indirect light
// The mask holds one surface per pixel, the one in front. At an edge a surface
// behind it takes the texel of a neighbour at its own depth, or its samples
// would be lit as the front surface is. A half resolution mask always takes the
// texel closest in depth.
fn vbMaskTexel(px: vec2i, uvScreen: vec2f, dim: vec2u, surfaceDepth: f32) -> vec2i {
    let maskDim = textureDimensions(cascadeMaskTex);
    if (all(maskDim == dim)) {
        var own = px;
        if (vbEdgePixel) {
            var closest = abs(textureLoad(depthTex, px, 0) - surfaceDepth);
            for (var i = 0; i < 9; i++) {
                let near = clamp(px + vec2i(i % 3 - 1, i / 3 - 1), vec2i(0), vec2i(dim) - vec2i(1));
                let delta = abs(textureLoad(depthTex, near, 0) - surfaceDepth);
                if (delta < closest) { closest = delta; own = near; }
            }
        }
        return own;
    }
    let base = vec2i(floor(uvScreen * vec2f(maskDim) - vec2f(0.5)));
    let depthDim = textureDimensions(depthTex);
    var best = 1.0;
    var texel = clamp(base, vec2i(0), vec2i(maskDim) - vec2i(1));
    for (var i = 0; i < 4; i++) {
        let candidate = clamp(base + vec2i(i & 1, i >> 1), vec2i(0), vec2i(maskDim) - vec2i(1));
        let candidateUV = (vec2f(candidate) + vec2f(0.5)) / vec2f(maskDim);
        let delta = abs(textureLoad(depthTex, clamp(vec2i(candidateUV * vec2f(depthDim)), vec2i(0), vec2i(depthDim) - vec2i(1)), 0) - surfaceDepth);
        if (delta < best) { best = delta; texel = candidate; }
    }
    return texel;
}
fn vbGGXVis(N: vec3f, H: vec3f, NoV: f32, NoL: f32, roughness: f32) -> f32 {
    let a = max(roughness * roughness, 0.0016); let a2 = a * a;
    let NoH = clamp(dot(N, H), 0.0, 1.0);
    let d = (1.0 - NoH * NoH) + NoH * NoH * a2;
    let s = roughness * roughness; let s2 = s * s;
    let lv = NoL * sqrt(NoV * NoV * (1.0 - s2) + s2);
    let ll = NoV * sqrt(NoL * NoL * (1.0 - s2) + s2);
    return a2 / (VB_PI * d * d) * 0.5 / max(lv + ll, 0.00001);
}
fn vbFresnel(cosTheta: f32, F0: vec3f, F90: f32) -> vec3f {
    return F0 + (vec3f(F90) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}
fn vbDFG(NoV: f32, roughness: f32) -> vec2f {
    let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
    let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
    return vec2f(-1.04, 1.04) * a004 + r.zw;
}
fn vbShade(worldPos: vec3f, N: vec3f, albedo: vec3f, metalness: f32, roughness: f32, ior: f32, coat: f32, coatRoughness: f32, emission: vec3f, receives: bool, px: vec2i, uvScreen: vec2f, dim: vec2u) -> vec3f {
    let t = (ior - 1.0) / (ior + 1.0);
    let specF0 = vec3f(t * t);
    let F0 = mix(specF0, albedo, metalness);
    let V = normalize(view.eyeAndMaxDist.xyz - worldPos);
    let NoV = max(dot(N, V), 0.0);
    let dfg = vbDFG(NoV, roughness);
    let energy = vec3f(1.0) + F0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0);
    let clip = view.viewProj * vec4f(worldPos, 1.0);
    let maskTexel = vbMaskTexel(px, uvScreen, dim, clip.z / clip.w);
    let cascade = textureLoad(cascadeMaskTex, maskTexel, 0);
    let virtualDim = textureDimensions(shadowMaskTex);
    var virtualShadow = 1.0;
    if (all(virtualDim == textureDimensions(cascadeMaskTex))) { virtualShadow = textureLoad(shadowMaskTex, maskTexel, 0).r; }
    var Lo = vec3f(0.0);
    var indirect = vec3f(0.0);
    for (var i = 0u; i < min(vbLights.counts.x, ${VB_MAX_LIGHTS}u); i++) {
        let light = vbLights.items[i];
        let kind = u32(light.position.w);
        let color = light.color.rgb;
        let intensity = light.direction.w;
        if (kind == 0u || kind == 4u) {
            if (kind == 0u && light.areaHalfWidth.w != 0.0) { continue; }
            var fill = color;
            if (kind == 4u) { fill = mix(light.groundPenumbra.rgb, color, N.y * 0.5 + 0.5); }
            if (vbEnv.lightModel == 1u) { indirect += fill * intensity; } else { Lo += albedo * fill * intensity; }
            continue;
        }
        if (kind == 5u) { continue; }
        var L = vec3f(0.0); var attenuation = 1.0;
        if (kind == 1u) {
            L = normalize(-light.direction.xyz);
        } else {
            let toLight = light.position.xyz - worldPos; let dist = length(toLight);
            L = toLight / max(dist, 0.0001);
            if (light.color.a > 0.0) { let ratio = clamp(1.0 - pow(dist / light.color.a, 4.0), 0.0, 1.0); attenuation = ratio * ratio / max(pow(dist, light.params.x), 0.0001); }
            else { attenuation = 1.0 / max(pow(dist, light.params.x), 0.0001); }
            if (kind == 3u) {
                let outerCos = cos(light.params.w); let innerCos = cos(light.params.w * (1.0 - light.groundPenumbra.a));
                attenuation *= clamp((dot(L, -normalize(light.direction.xyz)) - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0);
            }
        }
        let NoL = max(dot(N, L), 0.0);
        if (attenuation == 0.0 || NoL <= 0.0) { continue; }
        var shadowValue = 1.0;
        if (receives) {
            if (i == vbLights.counts.y) { shadowValue = virtualShadow; }
            else if (i32(cascade.b) == i32(i)) { shadowValue = cascade.r; }
            else if (i32(cascade.a) == i32(i)) { shadowValue = cascade.g; }
        }
        let H = vbHalfVector(N, V, L);
        let VdotH = clamp(dot(V, H), 0.0, 1.0);
        let specular = vbGGXVis(N, H, NoV, NoL, roughness) * vbFresnel(VdotH, F0, 1.0) * energy;
        let Fd = vbFresnel(VdotH, specF0, 1.0);
        var brdf = (1.0 - max(Fd.x, max(Fd.y, Fd.z))) * (1.0 - metalness) * albedo / VB_PI + specular;
        if (coat > 0.0) {
            let Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * coat;
            let lobe = vbGGXVis(N, H, NoV, NoL, max(coatRoughness, 0.06)) * Fc;
            brdf = brdf * (1.0 - Fc) + min(vec3f(lobe), vec3f(64.0));
        }
        Lo += brdf * color * intensity * attenuation * NoL * shadowValue;
    }
    let eA = vbEnv.ambientColor * vbEnv.ambientIntensity;
    let eS = vbEnv.skyColor * vbEnv.skyIntensity;
    let eG = vbEnv.groundColor * vbEnv.groundIntensity;
    let envDiffuse = eA + mix(eG, eS, N.y * 0.5 + 0.5);
    var envSpecular = vec3f(0.0);
    if (vbEnv.lightModel == 1u) {
        let fresnel = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * pow(1.0 - NoV, 5.0);
        envSpecular = (eA + mix(eG, eS, clamp(reflect(-V, N).y * 0.5 + 0.5, 0.0, 1.0))) * fresnel * (1.0 - roughness * 0.65);
    }
    var ambient = envDiffuse * albedo * select(1.0, 1.0 - metalness, vbEnv.lightModel == 1u) + envSpecular;
    if (coat > 0.0) {
        let coatDFG = vbDFG(NoV, clamp(coatRoughness, 0.04, 1.0));
        let Ec = (0.04 * coatDFG.x + coatDFG.y) * coat;
        ambient = ambient * (1.0 - Ec) + envDiffuse * Ec;
    }
    if (vbEnv.lightModel == 1u) { ambient += indirect * albedo * (1.0 - metalness); } ambient *= vbOcclusion;
    var color = ambient + Lo + emission;
    if (vbFog.enabled != 0u) {
        let distance = length(worldPos - view.eyeAndMaxDist.xyz);
        color = mix(vbFog.color, color, clamp(exp(-vbFog.density * vbFog.density * distance * distance), 0.0, 1.0));
    }
    return color;
}
`;

interface VisBufferController {
  negotiate: () => VisBufferNegotiation;
  isSupported: () => boolean;
  prepare: (width: number, height: number) => boolean;
  uploadScene: (input: any) => boolean;
  syncScene: (input: any) => any;
  render: (encoder: any, frame: VisBufferFrameInput) => boolean;
  colorView: () => any; depthView: () => any; visView: () => any;
  sampleDepthView: () => any; samples: () => number;
  normalRoughnessView: () => any; shadowMaskView: () => any;
  gpuScene: () => any;
  stats: () => Record<string, unknown>;
  rasterCounts: () => Promise<Record<string, number> | null>;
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
      "    return vec4u(in.clusterSlot & 0xffffu, in.clusterSlot >> 16u, primId, 1u);",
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
      // Go writes this value for a normal of zero: each triangle is lit on its own.
      "fn vertexNormal(packed: u32, face: vec3f) -> vec3f { return select(decodeOctNormal(packed), face, packed == 0x80008000u); }",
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
    const tex = opts?.maps ? getGPUSceneAPI().mapSnippets(opts.tiles) : visBufferShadeTextureSnippets(texMode, bindlessCount);
    // A hierarchy asset has full floats in the last two words of a vertex.
    const uvOf = (v: number) => opts?.maps ? `bitcast<vec2f>(vec2u(v${v}.colorRGBA, v${v}.materialId))` : `unpack2x16float(v${v}.uvHalf)`;
    const samples = opts?.samples === 4 ? 4 : 1;
    return [
      buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> vertexPool: array<GPUVertex>;",
      "@group(0) @binding(2) var<storage, read> indexPool: array<u32>;",
      "@group(0) @binding(3) var<storage, read> meshlets: array<GPUMeshletDesc>;",
      "@group(0) @binding(4) var<storage, read> instancesMaterials: array<vec4u>;",
      `@group(0) @binding(5) var visTex: ${samples > 1 ? "texture_multisampled_2d" : "texture_2d"}<u32>;`,
      "@group(0) @binding(6) var depthTex: texture_depth_2d;",
      "@group(0) @binding(7) var outColor: texture_storage_2d_array<rgba16float, write>;",
      "@group(0) @binding(8) var outNormalRoughness: texture_storage_2d<rgba16float, write>;",
      "@group(0) @binding(9) var shadowMaskTex: texture_2d<f32>;",
      WGSL_VISBUFFER_LIGHTING,
      ...tex.texBindings,
      "const VB_PI : f32 = 3.14159265359;",
      ...tex.texHelpers,
      shadeHelpersWGSL(),
      "struct VBSurface { color: vec4f, normalRoughness: vec4f };",
      "fn vbCluster(vis: vec4u) -> u32 { return vis.x | (vis.y << 16u); }",
      "fn shadeSurface(vis: vec4u, pixel: vec2u, dim: vec2u) -> VBSurface {",
      "    let px = vec2i(pixel);",
      "    let cluster = vbCluster(vis);",
      "    if (cluster == 0xffffffffu) {",
      "        return VBSurface(vec4f(mix(view.groundColor.rgb, view.skyColor.rgb, 0.5) * view.ambientColor.rgb * 0.35, 0.0), vec4f(0.0, 1.0, 0.0, 1.0));",
      "    }",
      "    let instId = cluster >> 14u;",
      "    let localMeshlet = cluster & 0x3fffu;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
      "    let instMeta = instancesMaterials[instBase + 5u];",
      "    let m = meshlets[instMeta.x + localMeshlet];",
      "    let triId = min(vis.z, max(m.counts & 0xffffu, 1u) - 1u);",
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
      "    let uvScreen = (vec2f(pixel) + vec2f(0.5)) * invDim;",
      "    let pixelNdc = vec2f(uvScreen.x * 2.0 - 1.0, 1.0 - uvScreen.y * 2.0);",
      "    let bary = computeBarycentrics(c0, c1, c2, pixelNdc, invDim);",
      "    let worldPos = wp0 * bary.lambda.x + wp1 * bary.lambda.y + wp2 * bary.lambda.z;",
      "    let normalMatrix = mat3x3f(cross(model[1].xyz, model[2].xyz), cross(model[2].xyz, model[0].xyz), cross(model[0].xyz, model[1].xyz));",
      "    let face = cross(vec3f(v1.posX - v0.posX, v1.posY - v0.posY, v1.posZ - v0.posZ), vec3f(v2.posX - v0.posX, v2.posY - v0.posY, v2.posZ - v0.posZ));",
      "    let n0 = normalize(normalMatrix * vertexNormal(v0.octNormal, face));",
      "    let n1 = normalize(normalMatrix * vertexNormal(v1.octNormal, face));",
      "    let n2 = normalize(normalMatrix * vertexNormal(v2.octNormal, face));",
      tex.normalLine,
      "    let t0 = decodeTangent(v0.tangentSnorm); let t1 = decodeTangent(v1.tangentSnorm); let t2 = decodeTangent(v2.tangentSnorm);",
      "    let tRaw = (model * vec4f(t0.xyz * bary.lambda.x + t1.xyz * bary.lambda.y + t2.xyz * bary.lambda.z, 0.0)).xyz;",
      ...tex.tbnLines,
      "    let dNdx = n0 * bary.ddx.x + n1 * bary.ddx.y + n2 * bary.ddx.z;",
      "    let dNdy = n0 * bary.ddy.x + n1 * bary.ddy.y + n2 * bary.ddy.z;",
      "    let normalVariance = clamp(dot(dNdx, dNdx) + dot(dNdy, dNdy), 0.0, 0.25);",
      `    let uv0 = ${uvOf(0)}; let uv1 = ${uvOf(1)}; let uv2 = ${uvOf(2)};`,
      "    let uv = uv0 * bary.lambda.x + uv1 * bary.lambda.y + uv2 * bary.lambda.z;",
      "    let duvdx = uv0 * bary.ddx.x + uv1 * bary.ddx.y + uv2 * bary.ddx.z;",
      "    let duvdy = uv0 * bary.ddy.x + uv1 * bary.ddy.y + uv2 * bary.ddy.z;",
      "    let matId = select(m.materialId, instMeta.z, m.materialId == 0xffffffffu);",
      "    let matBase = view.offsets.y + matId * 4u;",
      "    let mat0 = bitcast<vec4f>(instancesMaterials[matBase + 0u]);",
      "    let mat1 = bitcast<vec4f>(instancesMaterials[matBase + 1u]);",
      "    let mat2 = bitcast<vec4f>(instancesMaterials[matBase + 2u]);",
      ...tex.materialLines,
      "    let clearcoat = clamp(mat2.z, 0.0, 1.0); let clearcoatRoughness = clamp(mat2.w, 0.06, 1.0);",
      "    let receives = (instMeta.w & 0x80000000u) != 0u;",
      "    var hdr = vbShade(worldPos, N, baseColor, metallic, roughness, ior, clearcoat, clearcoatRoughness, emissive, receives, px, uvScreen, dim);",
      "    if ((instancesMaterials[matBase + 3u].w & 1u) != 0u) { hdr = baseColor + emissive; }",
      "    return VBSurface(vec4f(min(hdr, vec3f(65000.0)), 1.0), vec4f(N * 0.5 + 0.5, roughness));",
      "}",
      // As multisampled drawing does: each triangle in a pixel is shaded once,
      // at the pixel centre, and fills the samples it covers.
      "fn shadePixel(gid: vec3u) {",
      "    let px = vec2i(gid.xy);",
      `    var seen: array<vec4u, ${samples}>;`,
      `    var colors: array<vec4f, ${samples}>;`,
      "    var normalRoughness = vec4f(0.0, 1.0, 0.0, 1.0);",
      "    var described = false;",
      `    var tells = ${tex.background ?? "true"};`, // this pass writes the pixel's normal
      `    for (var s = 1; s < ${samples}; s++) { if (any(textureLoad(visTex, px, s) != textureLoad(visTex, px, 0))) { vbEdgePixel = true; } }`,
      `    for (var s = 0; s < ${samples}; s++) {`,
      "        let vis = textureLoad(visTex, px, s);",
      "        let front = !described && vbCluster(vis) != 0xffffffffu;",
      `        let own = ${tex.own ?? "true"};`,
      "        if (front) { described = true; tells = own; }",
      "        seen[s] = vis;",
      "        if (!own) { continue; }",
      "        var found = -1;",
      "        for (var t = 0; t < s; t++) { if (all(seen[t] == vis)) { found = t; } }",
      "        if (found >= 0) {",
      "            colors[s] = colors[found];",
      "        } else {",
      "            let surface = shadeSurface(vis, gid.xy, textureDimensions(visTex));",
      "            colors[s] = surface.color;",
      "            if (front) { normalRoughness = surface.normalRoughness; }",
      "        }",
      "        textureStore(outColor, px, s, colors[s]);",
      "    }",
      "    if (tells) { textureStore(outNormalRoughness, px, normalRoughness); }",
      "}",
      tex.entry ?? "@compute @workgroup_size(8, 8, 1)\n" +
        "fn shadeVisBuffer(@builtin(global_invocation_id) gid: vec3u) { if (all(gid.xy < textureDimensions(visTex))) { shadePixel(gid); } }",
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
      sw: null,
      residentTableMode: "none", residentTableSource: null, residentTableViews: [], residentTableView: null,
      residentTableTexture: null, residentTableSize: 0, residentTableBuilds: 0, residentTableCacheHits: 0,
      vsmEvalLayout: null, vsmEvalPipeline: null, vsmCompSampler: null, fallbackShadowTex: null, fallbackShadowView: null,
      samples: 1, visTex: null, visViewObj: null, depthTex: null, depthViewObj: null,
      sampleDepthTex: null, sampleDepthViewObj: null, depthResolve: null,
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
      sampleDepthView: () => st.sampleDepthViewObj,
      samples: () => st.samples,
      normalRoughnessView: () => st.normalRoughViewObj,
      shadowMaskView: () => st.shadowMaskViewObj,
      gpuScene: () => st.gpuScene,
      stats: () => visBufferControllerStats(st, negotiate),
      rasterCounts: () => visBufferReadRasterCounts(st),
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
  tileClassify?: boolean;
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
  materialLines: string[]; own?: string; background?: string; entry?: string;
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
    "    var shadow = 1.0;",
    "    for (var record = vsm.pageTableDims.z; record < vsm.pageTableDims.z + vsm.pageTableDims.w; record++) {",
    "        let pageIdx = vsmComputePageIndex(vsm, record, worldPos);",
    "        if (pageIdx == 0xffffffffu || (pageTable[pageIdx] & (VSM_VALID_BIT | VSM_DIRTY_BIT)) != VSM_VALID_BIT) { continue; }",
    "        shadow = vsmSampleShadow(pageTable[pageIdx], poolTex, poolSamp, vsm, record, worldPos);",
    "        break;",
    "    }",
    "    textureStore(outShadowMask, px, vec4f(shadow, shadow, shadow, 1.0));",
    "}",
  ].join("\n");
}

function visBufferLightingLayoutEntries(): any[] {
  const uniform = (binding: number) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } });
  return [uniform(12), uniform(13), uniform(14), { binding: 15, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } }];
}

function visBufferShadeLayoutEntries(samples: number): any[] {
  return [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint", multisampled: samples > 1 } },
    { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
    { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d-array" } },
    { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
    { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
    ...visBufferLightingLayoutEntries(),
  ];
}

// visBufferCascadeShadowCS writes each pixel's shadow factor for the two
// cascade slots, with the forward renderer's own sampling functions. b and a
// hold the index of the light each slot belongs to.
function visBufferCascadeShadowCS(shadowWGSL: string): string {
  return [
    "struct VBFrameView { viewMatrix: mat4x4f };",
    "struct VBMaskView { viewProj: mat4x4f, invViewProj: mat4x4f };",
    "@group(0) @binding(0) var<uniform> frame: VBFrameView;",
    shadowWGSL,
    "@group(0) @binding(1) var<uniform> shadow: ShadowUniforms;",
    "@group(0) @binding(2) var shadowMap0: texture_depth_2d_array;",
    "@group(0) @binding(3) var shadowMap1: texture_depth_2d_array;",
    "@group(0) @binding(4) var shadowSampler: sampler_comparison;",
    "@group(0) @binding(5) var sceneDepth: texture_depth_2d;",
    "@group(0) @binding(6) var outMask: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(7) var<uniform> maskView: VBMaskView;",
    "@compute @workgroup_size(8, 8, 1)",
    "fn evalCascadeShadowMask(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(outMask);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(dim);",
    "    let depthDim = textureDimensions(sceneDepth);",
    "    let depth = textureLoad(sceneDepth, clamp(vec2i(uv * vec2f(depthDim)), vec2i(0), vec2i(depthDim) - vec2i(1)), 0);",
    "    var mask = vec4f(1.0, 1.0, f32(shadow.lightIndex.x), f32(shadow.lightIndex.y));",
    "    if (depth < 1.0) {",
    "        let clip = maskView.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "        let worldPos = clip.xyz / clip.w;",
    "        if (shadow.lightIndex.x >= 0) { mask.r = shadowSlotFactor(shadowMap0, shadowSampler, shadow.slot0, worldPos); }",
    "        if (shadow.lightIndex.y >= 0) { mask.g = shadowSlotFactor(shadowMap1, shadowSampler, shadow.slot1, worldPos); }",
    "    }",
    "    textureStore(outMask, vec2i(gid.xy), mask);",
    "}",
  ].join("\n");
}

// visBufferPackLights fills the lights uniform. Without a renderer there is
// only the frame's sun.
function visBufferPackLights(st: any, frame: any, hasVSM: boolean): Float32Array {
  const data = st.lightData || (st.lightData = new Float32Array(4 + VB_MAX_LIGHTS * VB_LIGHT_FLOATS));
  const header = st.lightHeader || (st.lightHeader = new Uint32Array(data.buffer, 0, 4));
  data.fill(0);
  const pack = (window as any).__gosx_scene3d_api?.sceneWebGPUPackLights;
  const lights: any[] = Array.isArray(frame.lights) ? frame.lights : [];
  let count = 1, virtualLight = hasVSM ? 0 : 0xffffffff;
  if (frame.lighting && pack) {
    count = Math.min(lights.length, VB_MAX_LIGHTS);
    pack(lights, count, data.subarray(4), st.lightColors || (st.lightColors = {}), frame.lighting.physical);
    if (hasVSM) {
      const sun = lights.findIndex(light => light?.castShadow && String(light.kind || "").toLowerCase() === "directional");
      virtualLight = sun < 0 ? 0xffffffff : sun;
    }
  } else {
    const d = frame.sunDir || [0.5, 0.8, 0.3], c = frame.sunColor || [3, 2.85, 2.6];
    data.set([0, 0, 0, 1, -d[0], -d[1], -d[2], 1, c[0], c[1], c[2], 0], 4);
  }
  header[0] = count;
  header[1] = virtualLight;
  return data;
}

function visBufferUniform(st: any, device: any, key: string, data: Float32Array): any {
  st[key] ||= device.createBuffer({ label: st.labelPrefix + key, size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(st[key], 0, data);
  return st[key];
}

// visBufferPrepareLighting uploads the shading inputs and fills the cascaded
// shadow mask from the frame's shadow maps.
function visBufferPrepareLighting(st: any, device: any, encoder: any, bufs: any, frame: any, hasVSM: boolean): void {
  const renderer = frame.lighting;
  const lights = visBufferUniform(st, device, "lightsUniform", visBufferPackLights(st, frame, hasVSM));
  let env = renderer?.envUniforms, fog = renderer?.fogUniforms;
  if (!env) {
    const sky = frame.skyColor || [0.42, 0.62, 0.92], ground = frame.groundColor || [0.14, 0.12, 0.1];
    const ambient = frame.ambientColor || [0.18, 0.22, 0.28], strength = frame.iblStrength ?? 1;
    const data = new Float32Array(20);
    data.set([0, 0, 0, 0, sky[0] * ambient[0], sky[1] * ambient[1], sky[2] * ambient[2], strength,
      ground[0] * ambient[0], ground[1] * ambient[1], ground[2] * ambient[2], strength]);
    env = visBufferUniform(st, device, "envUniform", data);
  }
  if (!fog) fog = visBufferUniform(st, device, "fogUniform", st.noFog || (st.noFog = new Float32Array(8)));

  let mask = st.fallbackShadowView;
  if (renderer?.shadowWGSL && (renderer.shadowViews[0] || renderer.shadowViews[1])) mask = visBufferEncodeCascadePass(st, device, encoder, bufs, renderer);
  const bound = st.lightingBound || [];
  if (bound[0] !== lights || bound[1] !== env || bound[2] !== fog || bound[3] !== mask) {
    st.lightingBound = [lights, env, fog, mask];
    st.lightingRevision = (st.lightingRevision || 0) + 1;
    st.lightingBindings = [
      { binding: 12, resource: { buffer: lights } },
      { binding: 13, resource: { buffer: env } },
      { binding: 14, resource: { buffer: fog } },
      { binding: 15, resource: mask },
    ];
  }
}

function visBufferEncodeCascadePass(st: any, device: any, encoder: any, bufs: any, renderer: any): any {
  if (!st.cascadePipeline) {
    const entry = (binding: number, type: any) => ({ binding, visibility: GPUShaderStage.COMPUTE, ...type });
    const depthArray = { texture: { sampleType: "depth", viewDimension: "2d-array" } };
    st.cascadeLayout = device.createBindGroupLayout({ label: st.labelPrefix + "cascade-bgl", entries: [
      entry(0, { buffer: { type: "uniform" } }), entry(1, { buffer: { type: "uniform" } }), entry(2, depthArray), entry(3, depthArray),
      entry(4, { sampler: { type: "comparison" } }), entry(5, { texture: { sampleType: "depth" } }),
      entry(6, { storageTexture: { access: "write-only", format: "rgba16float" } }), entry(7, { buffer: { type: "uniform" } }),
    ] });
    const module = device.createShaderModule({ label: st.labelPrefix + "cascade-wgsl", code: visBufferCascadeShadowCS(renderer.shadowWGSL) });
    st.cascadePipeline = device.createComputePipeline({ label: st.labelPrefix + "cascade-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.cascadeLayout] }), compute: { module, entryPoint: "evalCascadeShadowMask" } });
  }
  if (!st.cascadeMaskTex) {
    st.cascadeMaskTex = device.createTexture({ label: st.labelPrefix + "cascade-mask",
      size: { width: st.curShadowW, height: st.curShadowH, depthOrArrayLayers: 1 }, format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
    st.cascadeMaskView = st.cascadeMaskTex.createView();
  }
  // A slot without a light still needs a depth array to bind.
  if (!st.noShadowTex && (!renderer.shadowViews[0] || !renderer.shadowViews[1])) {
    st.noShadowTex = device.createTexture({ label: st.labelPrefix + "cascade-none", size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING });
    st.noShadowView = st.noShadowTex.createView({ dimension: "2d-array" });
  }
  const group = device.createBindGroup({ label: st.labelPrefix + "cascade-bg", layout: st.cascadeLayout, entries: [
    { binding: 0, resource: { buffer: renderer.frameUniforms } },
    { binding: 1, resource: { buffer: renderer.shadowUniforms } },
    { binding: 2, resource: renderer.shadowViews[0] || st.noShadowView },
    { binding: 3, resource: renderer.shadowViews[1] || st.noShadowView },
    { binding: 4, resource: renderer.sampler },
    { binding: 5, resource: st.depthViewObj },
    { binding: 6, resource: st.cascadeMaskView },
    { binding: 7, resource: { buffer: bufs.viewUniforms } },
  ] });
  const pass = encoder.beginComputePass({ label: st.labelPrefix + "cascade-shadow" });
  pass.setPipeline(st.cascadePipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(st.curShadowW / 8), Math.ceil(st.curShadowH / 8), 1);
  pass.end();
  return st.cascadeMaskView;
}

function visBufferDestroyLighting(st: any): void {
  for (const key of ["lightsUniform", "envUniform", "fogUniform", "noShadowTex"]) {
    visBufferDestroyTex(st[key]);
    st[key] = null;
  }
  st.cascadePipeline = st.cascadeLayout = st.noShadowView = st.lightingBindings = st.lightingBound = null;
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
  if (st.sampleDepthTex !== st.depthTex) visBufferDestroyTex(st.sampleDepthTex);
  visBufferDestroyTex(st.colorTex);
  visBufferDestroyTex(st.normalRoughTex);
  visBufferDestroyTex(st.shadowMaskTex);
  visBufferDestroyTex(st.cascadeMaskTex);
  st.cascadeMaskTex = st.cascadeMaskView = null;
  st.visTex = st.depthTex = st.colorTex = st.normalRoughTex = st.shadowMaskTex = null;
  st.visViewObj = st.depthViewObj = st.colorViewObj = st.normalRoughViewObj = st.shadowMaskViewObj = null;
  st.sampleDepthTex = st.sampleDepthViewObj = null;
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
    label: st.labelPrefix + "vis",
    size: { width: w, height: h, depthOrArrayLayers: 1 },
    format: "rgba16uint", // the meshlet in two halves, then the triangle; 32-bit formats cannot be multisampled
    sampleCount: st.samples,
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
  // Rasterization draws into the multisampled depth; everything that reads one
  // depth per pixel reads the resolve of it.
  st.sampleDepthTex = st.depthTex;
  st.sampleDepthViewObj = st.depthViewObj;
  if (st.samples > 1) {
    st.sampleDepthTex = device.createTexture({
      label: st.labelPrefix + "sample-depth",
      size: { width: w, height: h, depthOrArrayLayers: 1 },
      format: "depth32float",
      sampleCount: st.samples,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    st.sampleDepthViewObj = st.sampleDepthTex.createView();
  }
  st.colorTex = device.createTexture({
    label: st.labelPrefix + "hdr-color",
    size: { width: w, height: h, depthOrArrayLayers: st.samples },
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  st.colorViewObj = st.colorTex.createView({ dimension: "2d-array" });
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
  }
  if (!st.shadeLayout) {
    st.shadeLayout = device.createBindGroupLayout({
      label: st.labelPrefix + "shade-bgl",
      entries: visBufferShadeLayoutEntries(st.samples),
    });
    const mod = device.createShaderModule({ label: st.labelPrefix + "shade-wgsl", code: api.wgpuVisBufferShadeCS({ samples: st.samples }) });
    st.shadePipeline = device.createComputePipeline({
      label: st.labelPrefix + "shade-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.shadeLayout] }),
      compute: { module: mod, entryPoint: "shadeVisBuffer" },
    });
  }
}

// At most two CPU draw calls for large scenes. Small meshes can use the hardware
// index cache when both optional features are present. The meshlet count changes
// with the scene, so the choice is made again every frame.
function visBufferEnsureRasterPipeline(st: any, device: any, neg: VisBufferNegotiation, api: any): void {
  const compact = !neg.usePrimitiveIndex || !neg.indirectFirstInstance ||
    (!st.opts?.requirePrimitiveIndex && (st.opts?.compactRaster ?? (st.gpuScene.counts?.().totalClusterDraws >= 64)));
  if (st.rasterPipeline && st.compactRaster === compact) return;
  st.compactRaster = compact;
  const mod = device.createShaderModule({ label: st.labelPrefix + "raster-wgsl",
    code: api.wgpuVisBufferRasterWGSL(neg.usePrimitiveIndex, compact) });
  st.rasterPipeline = device.createRenderPipeline({
    label: st.labelPrefix + "raster-pipe",
    layout: device.createPipelineLayout({ bindGroupLayouts: [st.rasterLayout] }),
    vertex: { module: mod, entryPoint: "vertexMain", buffers: compact ? [
      { arrayStride: 20, stepMode: "instance", attributes: [
        { shaderLocation: 0, offset: 0, format: "uint32" },
        { shaderLocation: 1, offset: 8, format: "uint32" },
        { shaderLocation: 2, offset: 16, format: "uint32" },
      ] },
    ] : [] },
    fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: "rgba16uint" }] },
    primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    multisample: { count: st.samples },
  });
}

// The pipelines are built for one sample count; drop them when it changes.
function visBufferSetSamples(st: any, samples: number): void {
  if (st.samples === samples) return;
  st.samples = samples;
  visBufferDestroyTargets(st);
  visBufferDestroySW(st);
  st.rasterPipeline = st.shadeLayout = st.shadePipeline = st.shadeTexLayout = st.shadeTexPipeline = st.tilePipelines = null;
  st.cachedShadeBG = st.cachedShadeTexBG = null;
  visBufferDropMapShading(st);
}

function visBufferDropMapShading(st: any): void {
  st.mapShading?.destroy();
  st.mapShading = null;
}

// The pipelines for the maps of the asset's materials, once one of them has loaded.
function visBufferMapShading(st: any, device: any, frame: VisBufferFrameInput, api: any): any {
  const tiles = frame.maps?.named > 1;
  if (!frame.maps || st.mapShading?.tiled !== tiles) visBufferDropMapShading(st);
  if (frame.maps && !st.mapShading) {
    const { MapShading, WGSL_GPU_SCENE_STRUCTS: structs } = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
    st.mapShading = new MapShading(device, st.labelPrefix, st.shadeLayout, api.wgpuVisBufferShadeCS({ samples: st.samples, maps: true, tiles }), tiles ? { structs, samples: st.samples } : undefined);
  }
  return st.mapShading;
}

// One depth per pixel from the samples. Occlusion culling needs the farthest.
// Shading needs the surface in front: the mean of the samples where one triangle
// covers them all, which is its depth at the pixel centre, else the nearest.
function visBufferResolveDepth(st: any, device: any, encoder: any, mode: "farthest" | "nearest"): void {
  if (st.samples <= 1) return;
  if (!st.depthResolve) {
    const module = device.createShaderModule({ label: st.labelPrefix + "depth-resolve-wgsl", code: visBufferDepthResolveWGSL() });
    const layout = device.createBindGroupLayout({ label: st.labelPrefix + "depth-resolve-bgl", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: true } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "uint", multisampled: true } },
    ] });
    const pipeline = (entryPoint: string) => device.createRenderPipeline({
      label: st.labelPrefix + "depth-resolve-" + entryPoint,
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vertexMain" },
      fragment: { module, entryPoint, targets: [] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    });
    st.depthResolve = { layout, farthest: pipeline("farthest"), nearest: pipeline("nearest"), bound: null, group: null };
  }
  const resolve = st.depthResolve;
  if (resolve.bound !== st.sampleDepthViewObj) {
    resolve.bound = st.sampleDepthViewObj;
    resolve.group = device.createBindGroup({ layout: resolve.layout, entries: [
      { binding: 0, resource: st.sampleDepthViewObj }, { binding: 1, resource: st.visViewObj },
    ] });
  }
  const pass = encoder.beginRenderPass({
    label: st.labelPrefix + "depth-resolve-" + mode,
    colorAttachments: [],
    depthStencilAttachment: { view: st.depthViewObj, depthLoadOp: "clear", depthClearValue: 1.0, depthStoreOp: "store" },
  });
  pass.setPipeline(resolve[mode]);
  pass.setBindGroup(0, resolve.group);
  pass.draw(3);
  pass.end();
}

function visBufferDepthResolveWGSL(): string {
  return [
    "@group(0) @binding(0) var depth: texture_depth_multisampled_2d;",
    "@group(0) @binding(1) var vis: texture_multisampled_2d<u32>;",
    "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3))[i], 0, 1); }",
    "fn samples(px: vec2i) -> vec4f { return vec4f(textureLoad(depth, px, 0), textureLoad(depth, px, 1), textureLoad(depth, px, 2), textureLoad(depth, px, 3)); }",
    "@fragment fn farthest(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {",
    "  let z = samples(vec2i(pos.xy));",
    "  return max(max(z.x, z.y), max(z.z, z.w));",
    "}",
    "@fragment fn nearest(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {",
    "  let px = vec2i(pos.xy); let z = samples(px); let first = textureLoad(vis, px, 0);",
    "  if (all(textureLoad(vis, px, 1) == first) && all(textureLoad(vis, px, 2) == first) && all(textureLoad(vis, px, 3) == first)) {",
    "    return dot(z, vec4f(0.25));",
    "  }",
    "  return min(min(z.x, z.y), min(z.z, z.w));",
    "}",
  ].join("\n");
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
  visBufferEnsureRasterPipeline(st, device, neg, api);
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
  const entries = visBufferShadeLayoutEntries(st.samples);
  entries.splice(10, 0,
    {
      binding: 10,
      visibility: GPUShaderStage.COMPUTE,
      ...(texMode === "bindless" ? { count: normalizedSize } : {}),
      texture: texMode === "array"
        ? { sampleType: "float", viewDimension: "2d-array" }
        : { sampleType: "float", viewDimension: "2d" },
    },
    { binding: 11, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
  );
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
      samples: st.samples,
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
  if (!late) colorAttach.clearValue = { r: 0xffff, g: 0xffff, b: 0, a: 1 };
  const depthAttach: Record<string, any> = { view: st.sampleDepthViewObj, depthLoadOp: loadOp, depthStoreOp: "store" };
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
  const entries = () => visBufferShadeEntries(st, bufs, activeShadowView);
  const mapped = visBufferMapShading(st, device, frame, api);
  const table = mapped ? null : visBufferShadeTextureTable(st, device, encoder, frame, textureTableMode, api);
  let shadePipeline = st.shadePipeline;
  let shadeBG: any;
  if (table) {
    shadePipeline = st.shadeTexPipeline;
    shadeBG = visBufferTexturedShadeBindGroup(st, device, bufs, activeShadowView, table, entries);
    st.textureTableActive = true;
    st.textureTableMode = textureTableMode;
  } else {
    shadeBG = visBufferPlainShadeBindGroup(st, device, bufs, activeShadowView, entries);
    st.textureTableActive = false;
    st.textureTableMode = "none";
    if (textureTableMode !== "none") st.textureTableFallbackFrames++;
  }
  const picture = { ...bufs, visView: st.visViewObj, width: st.curW, height: st.curH };
  mapped?.prepare(encoder, frame.maps, picture);
  const shadeDesc: Record<string, unknown> = { label: st.labelPrefix + "deferred-pbr" };
  if (frame.timestampWrites && !frame.inlineTiming) shadeDesc.timestampWrites = frame.timestampWrites;
  const shadePass = encoder.beginComputePass(shadeDesc);
  st.classifiedMaterials = st.classifiedTiles = st.indirectMaterialPasses = 0;
  const tiled = table || mapped ? null : visBufferTileShading(st, device, frame, entries);
  if (mapped) st.indirectMaterialPasses = mapped.shade(shadePass, shadeBG, frame.maps, picture);
  else {
    shadePass.setPipeline(tiled ? tiled.background : shadePipeline);
    shadePass.setBindGroup(0, tiled ? tiled.bindGroup() : shadeBG);
    shadePass.dispatchWorkgroups(Math.ceil(st.curW / 8), Math.ceil(st.curH / 8), 1);
  }
  shadePass.end();
  if (tiled) tiled.shade(encoder, bufs);
}

// The resident material textures for this frame, or null to shade without them.
function visBufferShadeTextureTable(st: any, device: any, encoder: any, frame: VisBufferFrameInput, mode: VisBufferTextureTableMode, api: any) {
  if (mode === "none") return null;
  const built = visBufferBuildResidentMaterialTextureTable(st, device, frame, mode, encoder);
  const view = frame.textureTableView ?? st.opts?.textureTableView ?? built?.view ?? null;
  const sampler = frame.textureTableSampler ?? st.opts?.textureTableSampler ?? built?.sampler ?? null;
  if (!view || !visBufferEnsureShadeTexPipeline(st, device, api, mode, built?.size || st.opts?.textureTableSize || 64)) return null;
  return { view, sampler: sampler || st.materialTexSampler };
}

// Bindings 0..9 and the lighting, which every shading pipeline shares.
function visBufferShadeEntries(st: any, bufs: any, activeShadowView: any): any[] {
  return [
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
    ...st.lightingBindings,
  ];
}

// The resources a shading bind group was made from. It is made again when one changes.
function visBufferShadeResources(st: any, bufs: any, activeShadowView: any): unknown[] {
  return [bufs.viewUniforms, bufs.vertexPool, bufs.indexPool, bufs.meshlets, bufs.instancesMaterials,
    st.visViewObj, st.depthViewObj, st.colorViewObj, st.normalRoughViewObj, activeShadowView, st.lightingRevision];
}

function visBufferCachedBindGroup(cached: { resources: unknown[]; group: any } | null, resources: unknown[], create: () => any) {
  if (cached && cached.resources.length === resources.length && resources.every((value, i) => value === cached.resources[i])) return cached;
  return { resources, group: create() };
}

function visBufferPlainShadeBindGroup(st: any, device: any, bufs: any, activeShadowView: any, entries: () => any[]): any {
  st.cachedShadeBG = visBufferCachedBindGroup(st.cachedShadeBG,
    [st.shadeLayout, ...visBufferShadeResources(st, bufs, activeShadowView)],
    () => device.createBindGroup({ label: st.labelPrefix + "shade-bg", layout: st.shadeLayout, entries: entries() }));
  return st.cachedShadeBG.group;
}

function visBufferTexturedShadeBindGroup(st: any, device: any, bufs: any, activeShadowView: any, table: { view: any; sampler: any }, entries: () => any[]): any {
  st.cachedShadeTexBG = visBufferCachedBindGroup(st.cachedShadeTexBG,
    [st.shadeTexLayout, table.view, table.sampler, ...visBufferShadeResources(st, bufs, activeShadowView)],
    () => {
      const list = entries();
      list.splice(10, 0, { binding: 10, resource: table.view }, { binding: 11, resource: table.sampler });
      return device.createBindGroup({ label: st.labelPrefix + "shade-tex-bg", layout: st.shadeTexLayout, entries: list });
    });
  return st.cachedShadeTexBG.group;
}

// TileClassify shades in 8x8 tiles sorted by material: a full-screen pass clears
// the background, then each material shades only the tiles that hold it. A tile
// lists eight materials, so a scene with more is shaded in one full pass.
function visBufferTileShading(st: any, device: any, frame: any, shadeEntries: () => any[]) {
  const tileApi = (window as any).__gosx_scene3d_visbuffer_tile_classify_api;
  const sceneApi = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  const materialCount = st.gpuScene.counts().materialCount;
  if (!(frame.tileClassify ?? st.opts?.tileClassify) || !tileApi?.encodeVisBufferTileClassifiedPass ||
    !(materialCount >= 1 && materialCount <= tileApi.VISBUFFER_MAX_UNIQUE_MATERIALS_PER_TILE)) return null;
  let pipelines = st.tilePipelines;
  if (!pipelines) {
    const COMPUTE = GPUShaderStage.COMPUTE;
    const layout = device.createBindGroupLayout({ label: st.labelPrefix + "tile-shade-bgl", entries: [
      ...visBufferShadeLayoutEntries(st.samples),
    ] });
    const tileLayout = device.createBindGroupLayout({ label: st.labelPrefix + "tile-list-bgl", entries: [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    ] });
    const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
    const mod = device.createShaderModule({ label: st.labelPrefix + "tile-shade-wgsl", code: visBufferTileShadeWGSL(api.wgpuVisBufferShadeCS({ samples: st.samples }), st.samples, tileApi.VISBUFFER_TILES_PER_ROW) });
    const pipeline = (entryPoint: string, groups: any[]) => device.createComputePipeline({
      label: st.labelPrefix + entryPoint, layout: device.createPipelineLayout({ bindGroupLayouts: groups }), compute: { module: mod, entryPoint },
    });
    pipelines = st.tilePipelines = { layout, tileLayout, background: pipeline("shadeBackground", [layout]), tiles: pipeline("shadeTiles", [layout, tileLayout]), params: [] as any[] };
  }
  const bindGroup = () => device.createBindGroup({ label: st.labelPrefix + "tile-shade-bg", layout: pipelines.layout, entries: shadeEntries() });
  const shade = (encoder: any, bufs: any) => {
    const registry = new tileApi.SelenaVisBufferShaderRegistry();
    for (let materialId = 0; materialId < materialCount; materialId++) {
      registry.register({
        materialId,
        pipeline: pipelines.tiles,
        createBindGroup: () => bindGroup(),
        createTileBindGroup: (resources: any) => {
          const params = pipelines.params[materialId] ||= device.createBuffer({ label: st.labelPrefix + "tile-material", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
          device.queue.writeBuffer(params, 0, new Uint32Array([materialId, Math.ceil(resources.width / 8), resources.materialOffsetWordBase + materialId, 0]));
          return device.createBindGroup({ layout: pipelines.tileLayout, entries: [
            { binding: 0, resource: { buffer: params } },
            { binding: 1, resource: { buffer: resources.materialTiles } },
            { binding: 2, resource: { buffer: resources.dispatchArgs } },
          ] });
        },
      });
    }
    const result = tileApi.encodeVisBufferTileClassifiedPass({
      device, encoder, registry, materialCount, cacheOwner: st, label: st.labelPrefix + "tile-classified",
      sceneStructsWGSL: sceneApi.WGSL_GPU_SCENE_STRUCTS, viewUniforms: bufs.viewUniforms, visTexture: st.visViewObj,
      meshlets: bufs.meshlets, instancesMaterials: bufs.instancesMaterials, width: st.curW, height: st.curH, samples: st.samples,
    });
    if (!result) return;
    st.classifiedMaterials = result.classifiedMaterials;
    st.classifiedTiles = result.classifiedTiles;
    st.indirectMaterialPasses = result.indirectMaterialPasses;
  };
  return { background: pipelines.background, bindGroup, shade };
}

// The shading shader with two more entry points, for tiled shading. A pixel is
// in the tile list of the material of its first covered sample. A last row that is
// not full shades some tiles of the next list once more, which changes nothing.
function visBufferTileShadeWGSL(shadeWGSL: string, samples: number, tilesPerRow: number): string {
  return shadeWGSL + `
struct VBTileMaterial { materialId: u32, tilesWide: u32, offsetWord: u32, pad: u32 };
@group(1) @binding(0) var<uniform> tileMaterial: VBTileMaterial;
@group(1) @binding(1) var<storage, read> materialTiles: array<u32>;
@group(1) @binding(2) var<storage, read> tileArgs: array<u32>;
fn materialAt(cluster: u32) -> u32 {
  let info = instancesMaterials[view.offsets.x + (cluster >> 14u) * 8u + 5u];
  let id = meshlets[info.x + (cluster & 0x3fffu)].materialId;
  return select(id, info.z, id == 0xffffffffu);
}
fn firstCluster(px: vec2i) -> u32 {
  var cluster = 0xffffffffu;
  for (var s = 0; s < ${samples} && cluster == 0xffffffffu; s++) { cluster = vbCluster(textureLoad(visTex, px, s)); }
  return cluster;
}
@compute @workgroup_size(8, 8, 1)
fn shadeBackground(@builtin(global_invocation_id) gid: vec3u) {
  let dim = textureDimensions(visTex);
  if (gid.x >= dim.x || gid.y >= dim.y) { return; }
  if (firstCluster(vec2i(gid.xy)) == 0xffffffffu) { shadePixel(gid); }
}
@compute @workgroup_size(8, 8, 1)
fn shadeTiles(@builtin(workgroup_id) cell: vec3u, @builtin(local_invocation_id) local: vec3u) {
  let tile = materialTiles[tileArgs[tileMaterial.offsetWord] + cell.y * ${tilesPerRow}u + cell.x];
  let pixel = vec2u(tile % tileMaterial.tilesWide, tile / tileMaterial.tilesWide) * 8u + local.xy;
  let dim = textureDimensions(visTex);
  if (pixel.x >= dim.x || pixel.y >= dim.y) { return; }
  let cluster = firstCluster(vec2i(pixel));
  if (cluster != 0xffffffffu && materialAt(cluster) == tileMaterial.materialId) { shadePixel(vec3u(pixel, 0u)); }
}
`;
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
  visBufferSetSamples(st, frame.samples === 4 ? 4 : 1);
  prepare(frame.width, frame.height);
  const bufs = st.gpuScene.buffers();
  if (!bufs.vertexPool || !bufs.indexPool || !bufs.meshlets || !bufs.instancesMaterials || !bufs.drawArgsAndVis) {
    return false;
  }

  const rasterBG = visBufferEnsureRasterBindGroup(st, device, bufs, st.compactRaster ? bufs.indexPool : bufs.meshlets);

  const vsmBindings = frame.vsm && frame.vsm.vsmPageTableView ? frame.vsm : null;
  const hasVSM = Boolean(vsmBindings && vsmBindings.vsmPageTableView && vsmBindings.vsmPhysicalPoolView && vsmBindings.vsmUniformBuffer && st.shadowMaskViewObj);
  const cullArgs: any = visBufferBuildCullArgs(frame, hasVSM, st.compactRaster);
  const baseOffset = counts.drawIndirectByteOffset;
  const strideDraws = counts.maxDrawArgs || Math.max(64, counts.totalClusterDraws);
  const maxDraws = Math.min(counts.totalClusterDraws, strideDraws);

  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  const sw = visBufferSWConfig(st, device, frame, maxDraws);
  if (sw) {
    cullArgs.swThresholdPx = sw.thresholdPx;
    cullArgs.swCapacity = sw.capacity;
  } else visBufferDestroySW(st);
  st.gpuScene.dispatchEarlyCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset, maxDraws, late: false, multiDrawIndirect: neg.multiDrawIndirect });
  visBufferResolveDepth(st, device, encoder, "farthest");
  st.gpuScene.buildHiZ(encoder, st.depthViewObj, frame.width, frame.height, Boolean(frame.inlineTiming));
  st.gpuScene.dispatchLateCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset + strideDraws * 20, maxDraws, late: true, multiDrawIndirect: neg.multiDrawIndirect });
  if (sw) visBufferEncodeSWRaster(st, device, encoder, bufs, sw, counts.swListByteOffset, frame.onReady);
  visBufferResolveDepth(st, device, encoder, "nearest");
  st.gpuScene.castShadows(encoder, frame.shadowMaps || [], () => api.wgpuVisBufferRasterWGSL(true, true), frame.lodErrorPixels, frame.newPages);

  const activeShadowView = hasVSM ? visBufferEncodeVSMPass(st, device, encoder, vsmBindings) : st.fallbackShadowView;
  visBufferPrepareLighting(st, device, encoder, bufs, frame, hasVSM);
  visBufferEncodeShadePass({ st, device, encoder, bufs, activeShadowView, frame, textureTableMode: visBufferResolveEffectiveTexMode(frame, neg), api });
  st.renderedFrames++;
  return true;
}

// Software raster for small triangles needs the sw-raster chunk and six
// compute storage buffers. Without them every meshlet stays in hardware.
function visBufferSWConfig(st: any, device: any, frame: any, meshletDraws: number): { thresholdPx: number; capacity: number } | null {
  // The frame carries the current settings; the controller's options are the
  // first frame's, for callers that drive it directly.
  const own = frame.swRaster === undefined && frame.hybridSW === undefined ? st.opts : frame;
  const setting = own?.swRaster || own?.hybridSW;
  const api = (window as any).__gosx_scene3d_sw_raster_wgpu_api;
  const limits = device.limits || {};
  if (!setting || !api?.createSWRasterWGPUController || (limits.maxStorageBuffersPerShaderStage || 0) < 6) return null;
  const threshold = Number(setting.thresholdPx);
  // 64 triangles of 64 bytes per listed meshlet.
  const largest = Math.min(limits.maxStorageBufferBindingSize || 134217728, limits.maxBufferSize || 268435456);
  // Depth and IDs take one word per sample each. The hardware draws the same picture when they do not fit.
  if (st.curW * st.curH * st.samples * 4 > largest) return null;
  return {
    thresholdPx: Number.isFinite(threshold) && threshold > 0 ? threshold : 4,
    capacity: Math.min(meshletDraws, Math.floor(largest / 4096), 65535),
  };
}

function visBufferEncodeSWRaster(st: any, device: any, encoder: any, bufs: any, sw: { capacity: number }, listByteOffset: number, onReady?: () => void): void {
  const buffer = (label: string, size: number) => device.createBuffer({ label: st.labelPrefix + label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const bound = [bufs.vertexPool, bufs.indexPool, bufs.meshlets, bufs.instancesMaterials, bufs.drawArgsAndVis, bufs.viewUniforms, listByteOffset];
  let state = st.sw;
  if (!state || state.width !== st.curW || state.height !== st.curH || state.capacity < sw.capacity || bound.some((value, i) => value !== state.bound[i])) {
    visBufferDestroySW(st);
    const words = st.curW * st.curH * st.samples;
    const triangles = buffer("sw-triangles", sw.capacity * 4096), depth = buffer("sw-depth", words * 4), ids = buffer("sw-ids", words * 4);
    const controller = (window as any).__gosx_scene3d_sw_raster_wgpu_api.createSWRasterWGPUController(device, {
      triangleBuffer: triangles, depthBuffer: depth, visBuffer: ids, indirectArgsBuffer: bufs.drawArgsAndVis, indirectOffset: listByteOffset,
      width: st.curW, height: st.curH, samples: st.samples, triangleCount: sw.capacity * 64, onChange: onReady,
      setup: { structsWGSL: (window as any).__gosx_scene3d_gpu_scene_wgpu_api.WGSL_GPU_SCENE_STRUCTS, view: bufs.viewUniforms,
        vertexPool: bufs.vertexPool, indexPool: bufs.indexPool, meshlets: bufs.meshlets, instancesMaterials: bufs.instancesMaterials },
    });
    state = st.sw = { width: st.curW, height: st.curH, capacity: sw.capacity, bound, triangles, depth, ids, controller };
  }
  encoder.clearBuffer(state.depth);
  encoder.clearBuffer(state.ids);
  const raster = encoder.beginComputePass({ label: st.labelPrefix + "sw-raster" });
  state.controller.dispatch(raster);
  raster.end();
  const merge = encoder.beginRenderPass({
    label: st.labelPrefix + "sw-merge",
    colorAttachments: [{ view: st.visViewObj, loadOp: "load", storeOp: "store" }],
    depthStencilAttachment: { view: st.sampleDepthViewObj, depthLoadOp: "load", depthStoreOp: "store" },
  });
  state.controller.merge(merge);
  merge.end();
}

function visBufferDestroySW(st: any): void {
  if (!st.sw) return;
  st.sw.controller.destroy();
  for (const buffer of [st.sw.triangles, st.sw.depth, st.sw.ids]) visBufferDestroyTex(buffer);
  st.sw = null;
}

// visBufferReadRasterCounts copies the last frame's cull counters back. It is
// for diagnostics and tests; the renderer never waits on it.
async function visBufferReadRasterCounts(st: any): Promise<Record<string, number> | null> {
  const device = visBufferResolveDevice(st), buffers = st.gpuScene?.buffers?.();
  if (st.disposed || !device || !buffers?.drawArgsAndVis) return null;
  const walks: any[] = st.gpuScene.walkCounters?.() ?? [], shadow = st.gpuScene.shadowTriangles?.();
  const staging = device.createBuffer({ label: st.labelPrefix + "raster-counts", size: 16 + 20 * walks.length, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffers.drawArgsAndVis, 48, staging, 0, 8);
  encoder.copyBufferToBuffer(buffers.drawArgsAndVis, st.gpuScene.counts().swListByteOffset, staging, 8, 4);
  walks.forEach((walk, i) => encoder.copyBufferToBuffer(walk, 32, staging, 16 + 20 * i, 20));
  if (shadow) encoder.copyBufferToBuffer(shadow.buffer, shadow.offset, staging, 12, 4);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const words = new Uint32Array(staging.getMappedRange());
  const counts: Record<string, number> = { hardwareTriangles: words[0]!, softwareTriangles: words[1]!, softwareMeshlets: words[2]! };
  if (walks.length) Object.assign(counts, { shadowTriangles: words[3]! }, st.gpuScene.walkCounts(words.slice(4)), st.gpuScene.pageStats?.());
  staging.destroy();
  return counts;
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
  visBufferDestroySW(st);
  for (const buffer of st.tilePipelines?.params || []) buffer?.destroy?.();
  st.tilePipelines = null;
  visBufferDestroyTargets(st);
  visBufferDestroyLighting(st);
  visBufferDestroyTex(st.fallbackShadowTex);
  visBufferDestroyTex(st.residentTableTexture);
  visBufferDropMapShading(st);
  st.residentTableTexture = st.residentTableView = st.residentTableSource = null;
  st.residentTableViews = [];
  st.fallbackShadowTex = st.fallbackShadowView = st.vsmCompSampler = st.materialTexSampler = null;
  st.rasterLayout = st.rasterPipeline = st.shadeLayout = st.shadePipeline = st.shadeTexLayout = st.shadeTexPipeline = st.vsmEvalLayout = st.vsmEvalPipeline = null;
  st.shadeTexMode = "none"; st.shadeTexTableSize = 0; st.depthResolve = null;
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
  cacheBytes: number;
  abort: AbortController;
  redraw?: () => void;
  input?: any;
  placements?: ArrayLike<number>;
  receives?: boolean;
  placed?: any;
  materials?: any[]; // the ones it was drawn with last
  known: number; // how many materials there were when it was opened
  failure?: string;
}

function visBufferPlacedDAG(asset: VisDAGAsset, options: any, api: any, palette?: any[]): any {
  const placements = options.placements || undefined, receives = Boolean(options.receiveShadow);
  const repaint = (input: any) => {
    const painted = api.repaintDAG(input, palette, Boolean(options.materials), asset.materials);
    asset.materials = painted.materials;
    return painted;
  };
  if (!placements && !receives) return asset.input = repaint(asset.input);
  if (!asset.placed || asset.placements !== placements || asset.receives !== receives) {
    asset.placements = placements;
    asset.receives = receives;
    asset.placed = api.placeInstances(asset.input, placements, receives);
  }
  return asset.placed = repaint(asset.placed);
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
      if ((owner as any).drawState) (owner as any).drawState.meshletBounds = null;
      visDAGPending.delete(asset);
      asset.abort.abort();
    }
    return;
  }
  for (const a of visDAGPending) a.abort.abort();
  visDAGPending.clear();
  visDAGAssets = new WeakMap();
}

function visBufferHasDAG(asset: VisDAGAsset | undefined, options: any): boolean {
  return asset?.url === options?.dagURL && asset?.cacheBytes === (options?.cacheBytes || 0);
}

function visBufferOpenDAG(ctx: any, device: any, owner: object, url: string, api: any): VisDAGAsset {
  const previous = visDAGAssets.get(owner);
  const cacheBytes = ctx.options?.cacheBytes || 0;
  const palette = visBufferPalette(ctx), known = palette?.length || 0;
  // An asset that failed may have lacked a material, so more of them are worth
  // another try.
  if (previous && visBufferHasDAG(previous, ctx.options) && !(previous.failure && known > previous.known)) {
    // Losing the device replaces the callback.
    previous.redraw = ctx.onDAGReady;
    return previous;
  }
  visBufferReleaseDAG(owner);
  const asset: VisDAGAsset = { url, cacheBytes, abort: new AbortController(), redraw: ctx.onDAGReady, known };
  visDAGAssets.set(owner, asset);
  visDAGPending.add(asset);
  // A hierarchy asset is drawn from its first page on, and sharpens with each.
  const redraw = () => { if (visDAGAssets.get(owner) === asset) asset.redraw?.(); };
  const show = (input?: any) => {
    if (input?.hierarchy) input.hierarchy.changed = redraw;
    asset.input = input || asset.input;
    redraw();
  };
  api.fetchDAG(url, known || ctx.options?.materials ? palette : undefined, device?.limits, asset.abort.signal, show, cacheBytes).then(
    (input: any) => { if (asset.input !== input) show(input); },
    (err: any) => {
      if (asset.abort.signal.aborted) return;
      visBufferReported.add(asset.failure = String(err?.message || err));
      console.warn("Scene3D meshlet load failed", asset.failure);
      show();
    },
  ).finally(() => visDAGPending.delete(asset));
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

const visBufferReported = new Set<string>();
function visBufferFallbackResult(ok: boolean, mode: string, reason: string, fallbackDraws: any): Record<string, unknown> {
  if (!ok && !visBufferReported.has(reason)) {
    visBufferReported.add(reason);
    console.warn("Scene3D visibility buffer is not drawing: " + reason);
  }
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
    samples: ctx.samples,
    onReady: ctx.onDAGReady,
    lights: ctx.lights || ctx.bundle?.lights,
    lighting: ctx.lighting, shadowMaps: ctx.options?.castShadow ? visBufferShadowMaps(ctx) : undefined, newPages: ctx.options?.castShadow ? vsmApi?.takeNewPages?.(ownerKey) : undefined,
    maps: visBufferMaterialMaps(ctx),
    hybridSW: ctx.hybridSW || ctx.options?.hybridSW || false,
    tileClassify: Boolean(ctx.options?.tileClassify),
    swRaster: ctx.swRaster || ctx.options?.swRaster || false,
  };
}

// The materials that an asset's material IDs index: its own if the scene names
// them, read as those of an object are, or else the scene palette.
function visBufferPalette(ctx: any): any[] | undefined {
  const own = ctx.options?.materials;
  return own ? own.map((window as any).__gosx_scene3d_api.sceneObjectMaterialProfile) : ctx.materials || ctx.bundle?.materials;
}

// The maps of a hierarchy asset's materials.
function visBufferMaterialMaps(ctx: any): any {
  const clusters: Uint8Array | undefined = ctx.uploadInput?.hierarchy?.meshlets;
  return clusters ? (window as any).__gosx_scene3d_gpu_scene_wgpu_api.assetMaps(ctx.maps, visBufferPalette(ctx), clusters) : null;
}

// Every cascade of the renderer's shadow maps that was drawn earlier this frame.
// A map that a quality rung holds still has its copies from the last time.
function visBufferShadowMaps(ctx: any): any[] {
  return (ctx.lighting?.shadowMaps || []).filter((slot: any) => slot && !slot.held).flatMap((slot: any) =>
    slot.cascades.map((cascade: any, i: number) => ({ view: slot.layerViews[i], matrix: cascade.lightMatrix, size: slot.size })));
}

// What virtual shadow maps look at before they keep a page: it changes with the
// shadows of all copies, and is empty when they cast none. They are drawn before
// a scene's new asset replaces the old one.
function visBufferShadowInput(owner: object, config: any): any {
  const asset = visDAGAssets.get(owner);
  return config?.castShadow && visBufferHasDAG(asset, config) && !(config.placements?.length < 7) && asset!.input?.hierarchy ? asset!.input : null;
}
function visBufferShadowKey(owner: object, config: any): string {
  if (!visBufferShadowInput(owner, config)) return "";
  return String(visActiveControllersByOwner.get(owner)?.gpuScene()?.shadowVersion() ?? 0);
}

// Where those copies are, and the box of one, so that a copy that moves changes only
// the pages under it.
function visBufferShadowCopies(owner: object, config: any): object | null {
  const input = visBufferShadowInput(owner, config), api = (window as any).__gosx_scene3d_gpu_scene_wgpu_api;
  return input && config.placements && { places: config.placements, box: (places: ArrayLike<number>, copy: number) => api.copyBounds(api.placeInstances(input, Array.prototype.slice.call(places, copy * 7, copy * 7 + 7))) };
}

// The renderer fits its shadow maps around the casters before this file runs,
// so new bounds need one more frame.
function visBufferSetCasterBounds(ctx: any, api: any): void {
  const state = ctx.owner?.drawState;
  if (!state) return;
  const bounds = ctx.options.castShadow && ctx.uploadInput.hierarchy && ctx.uploadInput.instances.length ? api.copyBounds(ctx.uploadInput) : null;
  if ((state.meshletBounds || null) === bounds) return;
  state.meshletBounds = bounds;
  ctx.onDAGReady?.();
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
    ctx = { ...ctx, uploadInput: visBufferPlacedDAG(dag, ctx.options, gpuSceneApi, visBufferPalette(ctx)) };
    visBufferSetCasterBounds(ctx, gpuSceneApi);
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
    sampleDepthView: ctrl.sampleDepthView(),
    samples: ctrl.samples(),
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
  // The visibility targets have the main pass's samples, so each sample of the
  // pass takes its own colour and depth.
  let cache = visForwardResources.get(owner);
  if (!cache || cache.samples !== samples) {
    cache = { samples, pipelines: new Map(), layout: device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: samples > 1 } },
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
      " @group(0) @binding(0) var color: texture_2d_array<f32>;",
      ` @group(0) @binding(1) var depth: ${samples > 1 ? "texture_depth_multisampled_2d" : "texture_depth_2d"};`,
      " struct VisSeed { @location(0) color: vec4f, @builtin(frag_depth) depth: f32" + specularField + " };",
      " @fragment fn seed(@builtin(position) pos: vec4f, @builtin(sample_index) s: u32) -> VisSeed {",
      "   let px = vec2i(pos.xy); let z = textureLoad(depth, px, s);",
      "   if (z >= 1.0) { discard; }",
      "   return VisSeed(textureLoad(color, px, s, 0), z" + specularValue + ");",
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
  const depthView = vis.sampleDepthView;
  if (!cache.bg || cache.bgColor !== cView || cache.bgDepth !== depthView) {
    cache.bgColor = cView; cache.bgDepth = depthView;
    cache.bg = device.createBindGroup({ layout: cache.layout, entries: [
      { binding: 0, resource: cView }, { binding: 1, resource: depthView },
    ] });
  }
  pass.setPipeline(ctx.requirePipeline(pipeline));
  pass.setBindGroup(0, cache.bg);
  pass.draw(3);
}

Object.assign((window as any).__gosx_scene3d_visbuffer_wgpu_api, {
  wgpuVisBufferVSMEvalCS: visBufferVSMEvalCS,
  rasterCounts: () => Promise.all(Array.from(visAllControllers, (c: any) => c.rasterCounts())),
  getController: visBufferGetController,
  releaseDAG: visBufferReleaseDAG,
  seedForwardPass: visBufferSeedForwardPass,
  forwardOpaque: visBufferForwardOpaque,
  renderVisBufferFrame: visBufferRenderFrame,
  shadowKey: visBufferShadowKey,
  shadowCopies: visBufferShadowCopies,
  buildResidentMaterialTextureTable: visBufferBuildResidentMaterialTextureTable,
  dispose: visBufferDisposeAll,
});
