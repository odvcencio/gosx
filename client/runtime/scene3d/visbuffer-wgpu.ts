// visbuffer-wgpu.ts — Content-gated Visibility Buffer 2-pass Hi-Z + drawIndexedIndirect +
// deferred compute PBR using <= 4 mega-packed storage buffers per shader stage
// (vertexPool, indexPool, meshlets, instancesMaterials).
// Exposed via window.__gosx_scene3d_visbuffer_wgpu_api.

interface VisBufferNegotiation {
  supported: boolean;
  mode: "visbuffer" | "forward-fallback";
  reason: string;
  usePrimitiveIndex: boolean;
  indirectFirstInstance: boolean;
  maxStorageBuffersPerShaderStage: number;
  maxStorageBuffersInVertexStage: number;
  storageBufferSlotsUsed: number;
}

interface VisBufferCreateOptions {
  forceFallback?: boolean;
  requirePrimitiveIndex?: boolean;
  gpuScene?: any;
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
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number]; groundColor?: [number, number, number]; iblStrength?: number; envIntensity?: number; vsm?: any;
  halfResShadow?: boolean;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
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
    // Indexed visbuffer raster uses @builtin(primitive_index) (never a vertex-index
    // substitute) and drawIndexedIndirect with firstInstance; both are required.
    // Base (GPU scene) support takes precedence over the visbuffer-specific
    // feature checks below.
    if (!base.supported) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: base.reason,
        usePrimitiveIndex,
        indirectFirstInstance,
        maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
        maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }
    if (!usePrimitiveIndex || !indirectFirstInstance) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: !usePrimitiveIndex && !indirectFirstInstance
          ? "missing-primitive-index-and-indirect-first-instance"
          : !usePrimitiveIndex ? "missing-primitive-index" : "missing-indirect-first-instance",
        usePrimitiveIndex,
        indirectFirstInstance,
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
  // Uses ONLY 3 storage buffers in vertex stage (vertexPool, meshlets, instancesMaterials) + hardware index buffer.
  function wgpuVisBufferRasterWGSL(_usePrimitiveIndex = true): string {
    // Triangle identity comes solely from @builtin(primitive_index),
    // which is shared by the three vertices of an indexed triangle. The legacy
    // boolean is retained for API compatibility but no longer selects a
    // vertex_index substitute; negotiation gates unsupported devices to
    // forward fallback before this shader is used live.
    const header = "enable primitive_index;\n";
    const fsSig = "@fragment fn fragmentMain(in: VisVertexOut, @builtin(primitive_index) primId: u32) -> @location(0) vec4u {";
    return [
      header + buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> vertexPool: array<GPUVertex>;",
      "@group(0) @binding(2) var<storage, read> meshlets: array<GPUMeshletDesc>;",
      "@group(0) @binding(3) var<storage, read> instancesMaterials: array<vec4u>;",
      "",
      "struct VisVertexOut {",
      "    @builtin(position) clipPos: vec4f,",
      "    @location(0) @interpolate(flat) clusterSlot: u32,",
      "};",
      "",
      "@vertex fn vertexMain(@builtin(vertex_index) vid: u32, @builtin(instance_index) instSlot: u32) -> VisVertexOut {",
      "    let instId = instSlot >> 14u;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
      "    let v = vertexPool[vid];",
      "    let worldPos = model * vec4f(v.posX, v.posY, v.posZ, 1.0);",
      "    var out: VisVertexOut;",
      "    out.clipPos = view.viewProj * worldPos;",
      "    out.clusterSlot = instSlot;",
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
      "    let invDet = 1.0 / select(det, sign(det) * 1e-8 + 1e-8, abs(det) < 1e-8);",
      "    let d0 = vec2f(ndc1.y - ndc2.y, ndc2.x - ndc1.x) * invDet;",
      "    let d1 = vec2f(ndc2.y - ndc0.y, ndc0.x - ndc2.x) * invDet;",
      "    let d2 = vec2f(ndc0.y - ndc1.y, ndc1.x - ndc0.x) * invDet;",
      "    let ddx2d = vec2f(d0.x, d1.x) * (2.0 * invViewport.x);",
      "    let ddy2d = vec2f(d0.y, d1.y) * (-2.0 * invViewport.y);",
      "    let rel0 = pixelNdc - ndc0;",
      "    let l1 = dot(rel0, d1);",
      "    let l2 = dot(rel0, d2);",
      "    let l0 = 1.0 - l1 - l2;",
      "    let w = 1.0 / max(l0 * invW.x + l1 * invW.y + l2 * invW.z, 1e-6);",
      "    let lambda = vec3f(l0 * invW.x * w, l1 * invW.y * w, l2 * invW.z * w);",
      "    let ddxL = vec3f(-(ddx2d.x + ddx2d.y), ddx2d.x, ddx2d.y) * invW;",
      "    let ddyL = vec3f(-(ddy2d.x + ddy2d.y), ddy2d.x, ddy2d.y) * invW;",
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

  // Deferred Compute PBR Resolve Shader (EXACTLY 4 mega-packed storage buffers).
  function wgpuVisBufferShadeCS(): string {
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
      "const VB_PI : f32 = 3.14159265359;",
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
      "    let N = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
      "    let t0 = decodeTangent(v0.tangentSnorm); let t1 = decodeTangent(v1.tangentSnorm); let t2 = decodeTangent(v2.tangentSnorm);",
      "    let tRaw = (model * vec4f(t0.xyz * bary.lambda.x + t1.xyz * bary.lambda.y + t2.xyz * bary.lambda.z, 0.0)).xyz;",
      "    let T = normalize(tRaw - N * dot(N, tRaw) + vec3f(1e-5, 0.0, 0.0));",
      "    let B = cross(N, T) * select(-1.0, 1.0, t0.w >= 0.0);",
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
      "    let baseColor = mat0.rgb; let emissive = mat1.rgb;",
      "    let roughness = clamp(sqrt(mat1.w * mat1.w + normalVariance * 0.5), 0.04, 1.0);",
      "    let metallic = clamp(mat2.x, 0.0, 1.0); let ior = max(mat2.y, 1.0);",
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
      vsmEvalLayout: null, vsmEvalPipeline: null, vsmCompSampler: null, fallbackShadowTex: null, fallbackShadowView: null,
      visTex: null, visViewObj: null, depthTex: null, depthViewObj: null,
      colorTex: null, colorViewObj: null, normalRoughTex: null, normalRoughViewObj: null,
      shadowMaskTex: null, shadowMaskViewObj: null,
      halfResShadow: Boolean(opts && opts.halfResShadow), curShadowW: 0, curShadowH: 0,
      curW: 0, curH: 0, renderedFrames: 0, fallbackFrames: 0, indirectCalls: 0, vsmShadowPasses: 0,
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
    negotiateSupport,
    wgpuVisBufferRasterWGSL,
    wgpuVisBufferShadeCS,
    createVisBufferController,
  };
})();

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

function visBufferShadeHelpersWGSL(): string {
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
    "struct BaryDerivs { lambda: vec3f, ddx: vec3f, ddy: vec3f };",
    "fn computeBarycentrics(c0: vec4f, c1: vec4f, c2: vec4f, pixelNdc: vec2f, invViewport: vec2f) -> BaryDerivs {",
    "    let invW = vec3f(1.0 / max(abs(c0.w), 1e-5), 1.0 / max(abs(c1.w), 1e-5), 1.0 / max(abs(c2.w), 1e-5));",
    "    let ndc0 = c0.xy * invW.x; let ndc1 = c1.xy * invW.y; let ndc2 = c2.xy * invW.z;",
    "    let det = determinant(mat2x2f(ndc1 - ndc0, ndc2 - ndc0));",
    "    let invDet = 1.0 / select(det, sign(det) * 1e-8 + 1e-8, abs(det) < 1e-8);",
    "    let d0 = vec2f(ndc1.y - ndc2.y, ndc2.x - ndc1.x) * invDet;",
    "    let d1 = vec2f(ndc2.y - ndc0.y, ndc0.x - ndc2.x) * invDet;",
    "    let d2 = vec2f(ndc0.y - ndc1.y, ndc1.x - ndc0.x) * invDet;",
    "    let ddxL = vec3f(d0.x, d1.x, d2.x) * (2.0 * invViewport.x) * invW;",
    "    let ddyL = vec3f(d0.y, d1.y, d2.y) * (-2.0 * invViewport.y) * invW;",
    "    let rel0 = pixelNdc - ndc0; let l1 = dot(rel0, d1); let l2 = dot(rel0, d2); let l0 = 1.0 - l1 - l2;",
    "    let wSum = l0 * invW.x + l1 * invW.y + l2 * invW.z; let w = 1.0 / max(wSum, 1e-6);",
    "    let lambda = vec3f(l0 * invW.x * w, l1 * invW.y * w, l2 * invW.z * w);",
    "    let ddxL = vec3f(-(ddx2d.x + ddx2d.y), ddx2d.x, ddx2d.y) * invW;",
    "    let ddyL = vec3f(-(ddy2d.x + ddy2d.y), ddy2d.x, ddy2d.y) * invW;",
    "    var out: BaryDerivs;",
    "    out.lambda = lambda;",
    "    out.ddx = (ddxL - lambda * dot(ddxL, vec3f(1.0))) * w;",
    "    out.ddy = (ddyL - lambda * dot(ddyL, vec3f(1.0))) * w;",
    "    return out;",
    "}",
    "fn vbDGGX(NdotH: f32, roughness: f32) -> f32 {",
    "    let a = roughness * roughness; let a2 = a * a; let d = NdotH * NdotH * (a2 - 1.0) + 1.0;",
    "    return a2 / max(VB_PI * d * d, 1e-7);",
    "}",
    "fn vbSmith(NdotV: f32, NdotL: f32, roughness: f32) -> f32 {",
    "    let r = roughness + 1.0; let k = (r * r) * 0.125;",
    "    return (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));",
    "}",
    "fn vbHalfVector(N: vec3f, V: vec3f, L: vec3f) -> vec3f {",
    "    let vl = V + L; let len = length(vl); return select(N, vl / max(len, 1e-5), len > 1e-5);",
    "}",
    "fn vbEnvIBL(R: vec3f, roughness: f32, sky: vec3f, ground: vec3f, sunDir: vec3f, sunCol: vec3f) -> vec3f {",
    "    let h = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);",
    "    let hemi = mix(ground, sky, smoothstep(0.15, 0.85, h));",
    "    let sunGloss = pow(max(dot(normalize(R), normalize(sunDir)), 0.0), mix(64.0, 4.0, roughness)) * (1.0 - roughness * 0.7);",
    "    return hemi + sunCol * sunGloss * 0.12;",
    "}",
  ].join("\n");
}

function visBufferShadeMainWGSL(): string {
  return [
    "@compute @workgroup_size(8, 8, 1)",
    "fn shadeVisBuffer(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dim = textureDimensions(visTex);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let vis = textureLoad(visTex, px, 0);",
    "    if (vis.x == 0xffffffffu) {",
    "        let skyBg = mix(view.groundColor.rgb, view.skyColor.rgb, 0.5) * view.ambientColor.rgb;",
    "        textureStore(outColor, px, vec4f(skyBg * 0.35, 0.0));",
    "        textureStore(outNormalRoughness, px, vec4f(0.0, 1.0, 0.0, 1.0));",
    "        return;",
    "    }",
    "    let instId = vis.x >> 14u;",
    "    let localMeshlet = vis.x & 0x3fffu;",
    "    let instBase = view.offsets.x + instId * 8u;",
    "    let model = mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
    "    let instMeta = instancesMaterials[instBase + 5u];",
    "    let m = meshlets[instMeta.x + localMeshlet];",
    "    let triCount = max(m.counts & 0xffffu, 1u);",
    "    let triId = min(vis.y, triCount - 1u);",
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
    "    let n0 = normalize((model * vec4f(decodeOctNormal(v0.octNormal), 0.0)).xyz);",
    "    let n1 = normalize((model * vec4f(decodeOctNormal(v1.octNormal), 0.0)).xyz);",
    "    let n2 = normalize((model * vec4f(decodeOctNormal(v2.octNormal), 0.0)).xyz);",
    "    let Ngeom = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
    "    let t0 = decodeTangent(v0.tangentSnorm); let t1 = decodeTangent(v1.tangentSnorm); let t2 = decodeTangent(v2.tangentSnorm);",
    "    let tRaw = (model * vec4f(t0.xyz * bary.lambda.x + t1.xyz * bary.lambda.y + t2.xyz * bary.lambda.z, 0.0)).xyz;",
    "    let T = normalize(tRaw - Ngeom * dot(Ngeom, tRaw) + vec3f(1e-5, 0.0, 0.0));",
    "    let B = cross(Ngeom, T) * select(-1.0, 1.0, t0.w >= 0.0);",
    "    let N = Ngeom;",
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
    "    let baseColor = mat0.rgb; let emissive = mat1.rgb;",
    "    let roughness = clamp(sqrt(mat1.w * mat1.w + normalVariance * 0.5), 0.04, 1.0);",
    "    let metallic = clamp(mat2.x, 0.0, 1.0); let ior = max(mat2.y, 1.0);",
    "    let clearcoat = clamp(mat2.z, 0.0, 1.0); let clearcoatRoughness = clamp(mat2.w, 0.06, 1.0);",
    "    let dielectricF0 = pow((ior - 1.0) / (ior + 1.0), 2.0);",
    "    let F0 = mix(vec3f(dielectricF0), baseColor, metallic);",
    "    let V = normalize(view.eyeAndMaxDist.xyz - worldPos);",
    "    let L = normalize(view.sunDir.xyz); let H = vbHalfVector(N, V, L);",
    "    let NdotV = max(dot(N, V), 1e-4); let NdotL = max(dot(N, L), 0.0);",
    "    let NdotH = max(dot(N, H), 0.0); let VdotH = clamp(dot(V, H), 0.0, 1.0);",
    "    let D = vbDGGX(NdotH, roughness); let G = vbSmith(NdotV, max(NdotL, 1e-4), roughness);",
    "    let F = F0 + (vec3f(1.0) - F0) * pow(1.0 - VdotH, 5.0);",
    "    let spec = (D * G * F) / max(4.0 * NdotV * max(NdotL, 1e-4), 1e-4);",
    "    let diff = (vec3f(1.0) - F) * (1.0 - metallic) * baseColor / VB_PI;",
    "    let coatD = vbDGGX(NdotH, clearcoatRoughness); let coatF = 0.04 + 0.96 * pow(1.0 - VdotH, 5.0);",
    "    let coatSpec = min(clearcoat * coatD * coatF * 0.25, 64.0);",
    "    let shadowDim = textureDimensions(shadowMaskTex);",
    "    let shadowPx = min(px, vec2i(i32(shadowDim.x) - 1, i32(shadowDim.y) - 1));",
    "    let shadowFactor = mix(1.0, textureLoad(shadowMaskTex, shadowPx, 0).r, clamp(view.shadowParams.y, 0.0, 1.0));",
    "    let direct = (diff + spec + vec3f(coatSpec)) * view.sunColor.rgb * NdotL * shadowFactor;",
    "    let R = reflect(-V, N); let iblStr = max(view.skyColor.w, 0.0); let envInt = max(view.groundColor.w, 0.0);",
    "    let F_ibl = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * pow(1.0 - NdotV, 5.0);",
    "    let kD_ibl = (vec3f(1.0) - F_ibl) * (1.0 - metallic);",
    "    let irradiance = mix(view.groundColor.rgb, view.skyColor.rgb, N.y * 0.5 + 0.5) * view.ambientColor.rgb;",
    "    let envSpecCol = vbEnvIBL(R, roughness, view.skyColor.rgb, view.groundColor.rgb, L, view.sunColor.rgb);",
    "    let iblDiffuse = kD_ibl * baseColor * irradiance * iblStr;",
    "    let iblSpecular = F_ibl * envSpecCol * (1.0 - roughness * 0.65) * envInt;",
    "    let coatIBL = clearcoat * (0.04 + 0.96 * pow(1.0 - NdotV, 5.0)) * envSpecCol * (1.0 - clearcoatRoughness * 0.6) * envInt;",
    "    let mipHint = clamp(0.5 * log2(max(dot(duvdx, duvdx) + dot(duvdy, duvdy), 1e-8)), -2.0, 2.0) * 0.0001;",
    "    let hdr = direct + iblDiffuse + iblSpecular + vec3f(coatIBL) + emissive + vec3f(max(mipHint, 0.0) + (abs(B.x) + abs(uv.x)) * 0.0);",
    "    textureStore(outColor, px, vec4f(hdr, 1.0));",
    "    textureStore(outNormalRoughness, px, vec4f(N * 0.5 + 0.5, roughness));",
    "}",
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
    const mod = device.createShaderModule({ label: st.labelPrefix + "raster-wgsl", code: api.wgpuVisBufferRasterWGSL(neg.usePrimitiveIndex) });
    st.rasterPipeline = device.createRenderPipeline({
      label: st.labelPrefix + "raster-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.rasterLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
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

function visBufferEncodeRasterPhase(opts: {
  st: any;
  encoder: any;
  bufs: any;
  rasterBG: any;
  byteOffset: number;
  maxDraws: number;
  late: boolean;
}): void {
  const { st, encoder, bufs, rasterBG, byteOffset, maxDraws, late } = opts;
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
  pass.setIndexBuffer(bufs.indexPool, "uint32");
  for (let d = 0; d < maxDraws; d++) {
    pass.drawIndexedIndirect(bufs.drawArgsAndVis, byteOffset + d * 20);
    st.indirectCalls++;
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

function visBufferBuildCullArgs(frame: VisBufferFrameInput, hasVSM: boolean) {
  return {
    viewProj: frame.viewProj,
    invViewProj: frame.invViewProj,
    prevViewProj: frame.prevViewProj,
    eye: frame.eye,
    maxDistance: frame.maxDistance,
    viewportWidth: frame.width,
    viewportHeight: frame.height,
    lodErrorThreshold: frame.lodErrorThreshold,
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

function visBufferEncodeShadePass(opts: {
  st: any;
  device: any;
  encoder: any;
  bufs: any;
  activeShadowView: any;
  frame: VisBufferFrameInput;
}): void {
  const { st, device, encoder, bufs, activeShadowView, frame } = opts;
  let shadeBG = st.cachedShadeBG;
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
  const shadeDesc: Record<string, unknown> = { label: st.labelPrefix + "deferred-pbr" };
  if (frame.timestampWrites && !frame.inlineTiming) shadeDesc.timestampWrites = frame.timestampWrites;
  const shadePass = encoder.beginComputePass(shadeDesc);
  shadePass.setPipeline(st.shadePipeline);
  shadePass.setBindGroup(0, shadeBG);
  shadePass.dispatchWorkgroups(Math.ceil(st.curW / 8), Math.ceil(st.curH / 8), 1);
  shadePass.end();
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
  const counts = st.gpuScene.counts();
  if (!device || counts.totalClusterDraws <= 0) return false;

  st.halfResShadow = Boolean(frame.halfResShadow ?? st.opts?.halfResShadow);
  prepare(frame.width, frame.height);
  const bufs = st.gpuScene.buffers();
  if (!bufs.vertexPool || !bufs.indexPool || !bufs.meshlets || !bufs.instancesMaterials || !bufs.drawArgsAndVis) {
    return false;
  }

  let rasterBG = st.cachedRasterBG;
  if (!rasterBG || st.cachedRasterLayout !== st.rasterLayout || st.cachedRasterViewU !== bufs.viewUniforms || st.cachedRasterVP !== bufs.vertexPool || st.cachedRasterM !== bufs.meshlets || st.cachedRasterIM !== bufs.instancesMaterials) {
    rasterBG = device.createBindGroup({
      label: st.labelPrefix + "raster-bg",
      layout: st.rasterLayout,
      entries: [
        { binding: 0, resource: { buffer: bufs.viewUniforms } },
        { binding: 1, resource: { buffer: bufs.vertexPool } },
        { binding: 2, resource: { buffer: bufs.meshlets } },
        { binding: 3, resource: { buffer: bufs.instancesMaterials } },
      ],
    });
    st.cachedRasterBG = rasterBG; st.cachedRasterLayout = st.rasterLayout; st.cachedRasterViewU = bufs.viewUniforms; st.cachedRasterVP = bufs.vertexPool; st.cachedRasterM = bufs.meshlets; st.cachedRasterIM = bufs.instancesMaterials;
  }

  const vsmBindings = frame.vsm && frame.vsm.vsmPageTableView ? frame.vsm : null;
  const hasVSM = Boolean(vsmBindings && vsmBindings.vsmPageTableView && vsmBindings.vsmPhysicalPoolView && vsmBindings.vsmUniformBuffer && st.shadowMaskViewObj);
  const cullArgs = visBufferBuildCullArgs(frame, hasVSM);
  const baseOffset = counts.drawIndirectByteOffset;
  const strideDraws = counts.maxDrawArgs || Math.max(64, counts.totalClusterDraws);
  const maxDraws = Math.min(counts.totalClusterDraws, strideDraws);

  st.gpuScene.dispatchEarlyCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset, maxDraws, late: false });
  st.gpuScene.buildHiZ(encoder, st.depthViewObj, frame.width, frame.height, Boolean(frame.inlineTiming));
  st.gpuScene.dispatchLateCull(encoder, cullArgs);
  visBufferEncodeRasterPhase({ st, encoder, bufs, rasterBG, byteOffset: baseOffset + strideDraws * 20, maxDraws, late: true });

  const activeShadowView = hasVSM ? visBufferEncodeVSMPass(st, device, encoder, vsmBindings) : st.fallbackShadowView;
  visBufferEncodeShadePass({ st, device, encoder, bufs, activeShadowView, frame });
  st.renderedFrames++;
  return true;
}

function visBufferControllerStats(st: any, negotiate: () => VisBufferNegotiation): Record<string, unknown> {
  const n = st.negotiation || negotiate();
  return {
    mode: n.mode,
    supported: n.supported,
    maxStorageBuffersPerStage: 4,
    renderedFrames: st.renderedFrames,
    fallbackFrames: st.fallbackFrames,
    indirectCalls: st.indirectCalls,
    vsmShadowPasses: st.vsmShadowPasses,
    width: st.curW,
    height: st.curH,
    gpuScene: st.gpuScene ? st.gpuScene.stats() : null,
  };
}

function visBufferDisposeController(st: any, ctrl: VisBufferController, dev: any): void {
  if (st.disposed) return;
  st.disposed = true;
  visBufferDestroyTargets(st);
  visBufferDestroyTex(st.fallbackShadowTex);
  st.fallbackShadowTex = st.fallbackShadowView = st.vsmCompSampler = null;
  st.rasterLayout = st.rasterPipeline = st.shadeLayout = st.shadePipeline = st.vsmEvalLayout = st.vsmEvalPipeline = null;
  st.cachedVsmBG = st.cachedShadeBG = st.cachedRasterBG = null;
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

function visBufferDisposeAll(ownerOrDevice?: any): void {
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

function visBufferRenderFrame(ctx: any): Record<string, unknown> {
  const emptyFallback = { alpha: [] as any[], additive: [] as any[], selena: [] as any[], nonIndexed: [] as any[], all: [] as any[], hasFallback: false, opaqueVisCount: 0 };
  if (!ctx) return visBufferFallbackResult(false, "forward-fallback", "missing-context", emptyFallback);
  const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
  const gpuSceneApi = typeof window !== "undefined" ? (window as any).__gosx_scene3d_gpu_scene_wgpu_api : null;
  const api = (window as any).__gosx_scene3d_visbuffer_wgpu_api;
  const extracted = gpuSceneApi && typeof gpuSceneApi.extractSceneForVisBuffer === "function"
    ? gpuSceneApi.extractSceneForVisBuffer(ctx)
    : { uploadInput: ctx.uploadInput || null, fallbackDraws: emptyFallback, geometryHash: "none" };
  const neg = api && typeof api.negotiateSupport === "function" ? api.negotiateSupport(device, ctx.options) : { supported: false, reason: "missing-api" };
  if (!neg.supported) return visBufferFallbackResult(false, "forward-fallback", neg.reason, extracted.fallbackDraws);
  if (!ctx.encoder) return visBufferFallbackResult(false, "forward-fallback", "missing-encoder", extracted.fallbackDraws);
  if (!extracted.uploadInput || extracted.fallbackDraws.opaqueVisCount === 0) {
    return visBufferFallbackResult(true, "visbuffer", "no-visbuffer-draws", extracted.fallbackDraws);
  }
  const ownerKey = visBufferResolveOwnerKey(ctx, device) || device;
  const ctrl = ctx.controller || visBufferControllerForOwner(ownerKey, device, ctx.options);
  if (!ctrl) return visBufferFallbackResult(false, "forward-fallback", "missing-controller", extracted.fallbackDraws);

  const syncStats = ctrl.syncScene(extracted.uploadInput);
  const width = Math.max(1, (ctx.width || ctx.scaledW || ctx.viewportWidth || 1280) | 0);
  const height = Math.max(1, (ctx.height || ctx.scaledH || ctx.viewportHeight || 720) | 0);
  const cam = ctx.camera || {};
  const eye: [number, number, number] = ctx.eye || ctx.cameraPos || [Number(cam.x || 0), Number(cam.y || 0), Number(cam.z !== undefined ? cam.z : 5)];
  const viewProj = ctx.viewProj || ctx.viewProjection || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lighting = visBufferExtractLighting(ctx);
  const vsmApi = visBufferGetVSMAPI();
  const vsmBindings = ctx.vsm === undefined ? vsmApi?.getBindings?.(ownerKey) : ctx.vsm;

  const rendered = ctrl.render(ctx.encoder, {
    width, height, viewProj, invViewProj: ctx.invViewProj, prevViewProj: ctx.prevViewProj, eye,
    maxDistance: ctx.maxDistance, lodErrorThreshold: ctx.lodErrorThreshold, minScreenExtentPx: ctx.minScreenExtentPx,
    sunDir: lighting.sunDir, sunColor: lighting.sunColor, ambientColor: lighting.ambientColor,
    skyColor: lighting.skyColor, groundColor: lighting.groundColor, iblStrength: ctx.iblStrength,
    envIntensity: ctx.envIntensity, vsm: vsmBindings, inlineTiming: Boolean(ctx.inlineTiming), timestampWrites: ctx.timestampWrites,
  });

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
  seedForwardPass: visBufferSeedForwardPass,
  forwardOpaque: visBufferForwardOpaque,
  renderVisBufferFrame: visBufferRenderFrame,
  dispose: visBufferDisposeAll,
});
