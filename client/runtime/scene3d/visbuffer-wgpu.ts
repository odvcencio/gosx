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
}

interface VisBufferFrameInput {
  width: number;
  height: number;
  viewProj: ArrayLike<number>;
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  lodErrorThreshold?: number;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface VisBufferController {
  negotiate: () => VisBufferNegotiation;
  isSupported: () => boolean;
  prepare: (width: number, height: number) => boolean;
  uploadScene: (input: any) => boolean;
  render: (encoder: any, frame: VisBufferFrameInput) => boolean;
  colorView: () => any;
  depthView: () => any;
  visView: () => any;
  normalRoughnessView: () => any;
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

    if (!base.supported) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: base.reason,
        usePrimitiveIndex,
        indirectFirstInstance: base.indirectFirstInstance,
        maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
        maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
        storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
      };
    }
    if (opts && opts.requirePrimitiveIndex && !usePrimitiveIndex) {
      return {
        supported: false,
        mode: "forward-fallback",
        reason: "missing-primitive-index",
        usePrimitiveIndex: false,
        indirectFirstInstance: base.indirectFirstInstance,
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
      indirectFirstInstance: base.indirectFirstInstance,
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
      "};",
      "struct GPUVertex { posX: f32, posY: f32, posZ: f32, octNormal: u32, uvHalf: u32, tangentSnorm: u32, colorRGBA: u32, materialId: u32 };",
      "struct GPUMeshletDesc { boundSphere: vec4f, conePacked: u32, vertexOffset: u32, indexOffset: u32, counts: u32, lodError: f32, parentError: f32, materialId: u32, level: u32 };",
      "fn readInstMat4(buf: ptr<storage, array<vec4u>, read>, baseVec4: u32) -> mat4x4f {",
      "    return mat4x4f(bitcast<vec4f>((*buf)[baseVec4]), bitcast<vec4f>((*buf)[baseVec4 + 1u]), bitcast<vec4f>((*buf)[baseVec4 + 2u]), bitcast<vec4f>((*buf)[baseVec4 + 3u]));",
      "}",
    ].join("\n");
  }

  // VisBuffer Rasterize Vertex+Fragment shader.
  // Uses ONLY 3 storage buffers in vertex stage (vertexPool, meshlets, instancesMaterials) + hardware index buffer.
  function wgpuVisBufferRasterWGSL(usePrimitiveIndex = false): string {
    const header = usePrimitiveIndex ? "enable primitive_index;\n" : "";
    const fsSig = usePrimitiveIndex
      ? "@fragment fn fragmentMain(in: VisVertexOut, @builtin(primitive_index) primId: u32) -> @location(0) vec4u {"
      : "@fragment fn fragmentMain(in: VisVertexOut) -> @location(0) vec4u {\n    let primId = in.triHint;";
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
      "    @location(1) @interpolate(flat) triHint: u32,",
      "};",
      "",
      "@vertex fn vertexMain(@builtin(vertex_index) vid: u32, @builtin(instance_index) instSlot: u32) -> VisVertexOut {",
      "    let instId = instSlot >> 14u;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = readInstMat4(&instancesMaterials, instBase);",
      "    let v = vertexPool[vid];",
      "    let worldPos = model * vec4f(v.posX, v.posY, v.posZ, 1.0);",
      "    var out: VisVertexOut;",
      "    out.clipPos = view.viewProj * worldPos;",
      "    out.clusterSlot = instSlot;",
      "    out.triHint = vid;",
      "    return out;",
      "}",
      "",
      fsSig,
      "    return vec4u(in.clusterSlot, primId, 0u, 1u);",
      "}",
    ].join("\n");
  }

  // Deferred Compute PBR Resolve Shader.
  // Uses EXACTLY 4 mega-packed storage buffers (vertexPool, indexPool, meshlets, instancesMaterials).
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
      "",
      "const VB_PI : f32 = 3.14159265359;",
      "",
      "fn decodeOctNormal(packed: u32) -> vec3f {",
      "    let ix = f32(i32(packed << 16u) >> 16u) / 32767.0;",
      "    let iy = f32(i32(packed) >> 16u) / 32767.0;",
      "    var n = vec3f(ix, iy, 1.0 - abs(ix) - abs(iy));",
      "    let t = max(-n.z, 0.0);",
      "    n.x += select(t, -t, n.x >= 0.0);",
      "    n.y += select(t, -t, n.y >= 0.0);",
      "    return normalize(n);",
      "}",
      "",
      "fn decodeTangent(packed: u32) -> vec4f {",
      "    return vec4f(",
      "        f32(i32(packed << 24u) >> 24u) / 127.0,",
      "        f32(i32(packed << 16u) >> 24u) / 127.0,",
      "        f32(i32(packed << 8u) >> 24u) / 127.0,",
      "        f32(i32(packed) >> 24u) / 127.0",
      "    );",
      "}",
      "",
      "struct BaryDerivs {",
      "    lambda: vec3f,",
      "    ddx: vec3f,",
      "    ddy: vec3f,",
      "};",
      "",
      "// Perspective-correct barycentric coordinates & screen-space partial derivatives (Schultz / Burns & Hunt).",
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
      "    let wSum = l0 * invW.x + l1 * invW.y + l2 * invW.z;",
      "    let w = 1.0 / max(wSum, 1e-6);",
      "    let lambda = vec3f(l0 * invW.x * w, l1 * invW.y * w, l2 * invW.z * w);",
      "    let ddxL = vec3f(-(ddx2d.x + ddx2d.y), ddx2d.x, ddx2d.y) * invW;",
      "    let ddyL = vec3f(-(ddy2d.x + ddy2d.y), ddy2d.x, ddy2d.y) * invW;",
      "    let ddxW = dot(ddxL, vec3f(1.0));",
      "    let ddyW = dot(ddyL, vec3f(1.0));",
      "    var out: BaryDerivs;",
      "    out.lambda = lambda;",
      "    out.ddx = (ddxL - lambda * ddxW) * w;",
      "    out.ddy = (ddyL - lambda * ddyW) * w;",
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
      "    let gV = NdotV / (NdotV * (1.0 - k) + k);",
      "    let gL = NdotL / (NdotL * (1.0 - k) + k);",
      "    return gV * gL;",
      "}",
      "fn vbHalfVector(N: vec3f, V: vec3f, L: vec3f) -> vec3f {",
      "    let vl = V + L; let len = length(vl); return select(N, vl / max(len, 1e-5), len > 1e-5);",
      "}",
      "@compute @workgroup_size(8, 8, 1)",
      "fn shadeVisBuffer(@builtin(global_invocation_id) gid: vec3u) {",
      "    let dim = textureDimensions(visTex);",
      "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
      "    let px = vec2i(gid.xy);",
      "    let vis = textureLoad(visTex, px, 0);",
      "    if (vis.x == 0xffffffffu) {",
      "        textureStore(outColor, px, vec4f(view.ambientColor.rgb * 0.35, 0.0));",
      "        textureStore(outNormalRoughness, px, vec4f(0.0, 1.0, 0.0, 1.0));",
      "        return;",
      "    }",
      "    let instId = vis.x >> 14u;",
      "    let localMeshlet = vis.x & 0x3fffu;",
      "    let instBase = view.offsets.x + instId * 8u;",
      "    let model = readInstMat4(&instancesMaterials, instBase);",
      "    let instMeta = instancesMaterials[instBase + 5u];",
      "    let m = meshlets[instMeta.x + localMeshlet];",
      "    let triCount = max(m.counts & 0xffffu, 1u);",
      "    let triId = min(vis.y, triCount - 1u);",
      "    let i0 = indexPool[m.indexOffset + triId * 3u + 0u];",
      "    let i1 = indexPool[m.indexOffset + triId * 3u + 1u];",
      "    let i2 = indexPool[m.indexOffset + triId * 3u + 2u];",
      "    let v0 = vertexPool[i0];",
      "    let v1 = vertexPool[i1];",
      "    let v2 = vertexPool[i2];",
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
      "    let N = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
      "    let uv0 = unpack2x16float(v0.uvHalf);",
      "    let uv1 = unpack2x16float(v1.uvHalf);",
      "    let uv2 = unpack2x16float(v2.uvHalf);",
      "    let uv = uv0 * bary.lambda.x + uv1 * bary.lambda.y + uv2 * bary.lambda.z;",
      "    let duvdx = uv0 * bary.ddx.x + uv1 * bary.ddx.y + uv2 * bary.ddx.z;",
      "    let duvdy = uv0 * bary.ddy.x + uv1 * bary.ddy.y + uv2 * bary.ddy.z;",
      "    let matId = m.materialId;",
      "    let matBase = view.offsets.y + matId * 4u;",
      "    let mat0 = bitcast<vec4f>(instancesMaterials[matBase + 0u]);",
      "    let mat1 = bitcast<vec4f>(instancesMaterials[matBase + 1u]);",
      "    let mat2 = bitcast<vec4f>(instancesMaterials[matBase + 2u]);",
      "    let baseColor = mat0.rgb;",
      "    let emissive = mat1.rgb;",
      "    let roughness = clamp(mat1.w, 0.04, 1.0);",
      "    let metallic = clamp(mat2.x, 0.0, 1.0);",
      "    let ior = max(mat2.y, 1.0);",
      "    let clearcoat = clamp(mat2.z, 0.0, 1.0);",
      "    let clearcoatRoughness = clamp(mat2.w, 0.06, 1.0);",
      "    let dielectricF0 = pow((ior - 1.0) / (ior + 1.0), 2.0);",
      "    let F0 = mix(vec3f(dielectricF0), baseColor, metallic);",
      "    let V = normalize(view.eyeAndMaxDist.xyz - worldPos);",
      "    let L = normalize(view.sunDir.xyz);",
      "    let H = vbHalfVector(N, V, L);",
      "    let NdotV = max(dot(N, V), 1e-4);",
      "    let NdotL = max(dot(N, L), 0.0);",
      "    let NdotH = max(dot(N, H), 0.0);",
      "    let VdotH = clamp(dot(V, H), 0.0, 1.0);",
      "    let D = vbDGGX(NdotH, roughness);",
      "    let G = vbSmith(NdotV, max(NdotL, 1e-4), roughness);",
      "    let F = F0 + (vec3f(1.0) - F0) * pow(1.0 - VdotH, 5.0);",
      "    let spec = (D * G * F) / max(4.0 * NdotV * max(NdotL, 1e-4), 1e-4);",
      "    let kD = (vec3f(1.0) - F) * (1.0 - metallic);",
      "    let diff = kD * baseColor / VB_PI;",
      "    let coatD = vbDGGX(NdotH, clearcoatRoughness);",
      "    let coatF = 0.04 + 0.96 * pow(1.0 - VdotH, 5.0);",
      "    let coatSpec = min(clearcoat * coatD * coatF * 0.25, 64.0);",
      "    let mipHint = clamp(0.5 * log2(max(dot(duvdx, duvdx) + dot(duvdy, duvdy), 1e-8)), -2.0, 2.0) * 0.001;",
      "    let direct = (diff + spec + vec3f(coatSpec)) * view.sunColor.rgb * NdotL;",
      "    let ambient = baseColor * view.ambientColor.rgb * (0.5 + 0.5 * N.y);",
      "    let hdr = direct + ambient + emissive + vec3f(max(mipHint, 0.0));",
      "    textureStore(outColor, px, vec4f(hdr, 1.0));",
      "    textureStore(outNormalRoughness, px, vec4f(N * 0.5 + 0.5, roughness));",
      "}",
    ].join("\n");
  }

  function createVisBufferController(resources: any, opts?: VisBufferCreateOptions): VisBufferController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-visbuffer-";
    let disposed = false;

    const gpuSceneApi = getGPUSceneAPI();
    const gpuScene = (opts && opts.gpuScene) || (gpuSceneApi ? gpuSceneApi.createGPUSceneHost(resources) : null);
    let negotiation: VisBufferNegotiation | null = null;

    let rasterLayout: any = null;
    let rasterPipeline: any = null;
    let shadeLayout: any = null;
    let shadePipeline: any = null;

    let visTex: any = null;
    let visViewObj: any = null;
    let depthTex: any = null;
    let depthViewObj: any = null;
    let colorTex: any = null;
    let colorViewObj: any = null;
    let normalRoughTex: any = null;
    let normalRoughViewObj: any = null;
    let curW = 0;
    let curH = 0;

    let renderedFrames = 0;
    let fallbackFrames = 0;
    let indirectCalls = 0;

    function negotiate(): VisBufferNegotiation {
      negotiation = negotiateSupport(resolveDevice(), opts);
      return negotiation;
    }

    function isSupported(): boolean {
      return negotiate().supported;
    }

    function destroyTargets(): void {
      const destroyTex = (t: any): void => {
        if (t && typeof t.destroy === "function") {
          try {
            t.destroy();
          } catch (_e) {}
        }
      };
      destroyTex(visTex);
      destroyTex(depthTex);
      destroyTex(colorTex);
      destroyTex(normalRoughTex);
      visTex = depthTex = colorTex = normalRoughTex = null;
      visViewObj = depthViewObj = colorViewObj = normalRoughViewObj = null;
      curW = curH = 0;
    }

    function ensureTargets(device: any, width: number, height: number): void {
      const w = Math.max(1, Math.floor(width));
      const h = Math.max(1, Math.floor(height));
      if (visTex && curW === w && curH === h) return;
      destroyTargets();
      curW = w;
      curH = h;
      visTex = device.createTexture({
        label: labelPrefix + "vis-rg32uint",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "rg32uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      visViewObj = visTex.createView();

      depthTex = device.createTexture({
        label: labelPrefix + "depth",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      depthViewObj = depthTex.createView();

      colorTex = device.createTexture({
        label: labelPrefix + "hdr-color",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      colorViewObj = colorTex.createView();

      normalRoughTex = device.createTexture({
        label: labelPrefix + "normal-roughness",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      normalRoughViewObj = normalRoughTex.createView();
    }

    function ensurePipelines(device: any, neg: VisBufferNegotiation): void {
      if (!rasterLayout) {
        // 3 storage buffers in vertex stage (<= 4 limit)
        rasterLayout = device.createBindGroupLayout({
          label: labelPrefix + "raster-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
          ],
        });
        const mod = device.createShaderModule({
          label: labelPrefix + "raster-wgsl",
          code: wgpuVisBufferRasterWGSL(neg.usePrimitiveIndex),
        });
        rasterPipeline = device.createRenderPipeline({
          label: labelPrefix + "raster-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [rasterLayout] }),
          vertex: { module: mod, entryPoint: "vertexMain" },
          fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: "rg32uint" }] },
          primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
        });
      }

      if (!shadeLayout) {
        // EXACTLY 4 storage buffers in compute stage: vertexPool, indexPool, meshlets, instancesMaterials
        shadeLayout = device.createBindGroupLayout({
          label: labelPrefix + "shade-bgl",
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
          ],
        });
        const mod = device.createShaderModule({
          label: labelPrefix + "shade-wgsl",
          code: wgpuVisBufferShadeCS(),
        });
        shadePipeline = device.createComputePipeline({
          label: labelPrefix + "shade-pipe",
          layout: device.createPipelineLayout({ bindGroupLayouts: [shadeLayout] }),
          compute: { module: mod, entryPoint: "shadeVisBuffer" },
        });
      }
    }

    function prepare(width: number, height: number): boolean {
      if (disposed) return false;
      const neg = negotiate();
      if (!neg.supported) return false;
      const device = resolveDevice();
      if (!device || !gpuScene) return false;
      gpuScene.preparePipelines();
      gpuScene.ensureHiZ(width, height);
      ensurePipelines(device, neg);
      ensureTargets(device, width, height);
      return true;
    }

    function uploadScene(input: any): boolean {
      if (disposed || !gpuScene) return false;
      return gpuScene.uploadScene(input);
    }

    function render(encoder: any, frame: VisBufferFrameInput): boolean {
      if (disposed || !encoder || !frame) return false;
      const neg = negotiate();
      if (!neg.supported || !gpuScene) {
        fallbackFrames++;
        if (opts && typeof opts.onForwardFallback === "function") {
          return opts.onForwardFallback(encoder, frame);
        }
        return false;
      }
      const device = resolveDevice();
      if (!device) return false;
      const counts = gpuScene.counts();
      if (counts.totalClusterDraws <= 0) return false;

      prepare(frame.width, frame.height);
      const bufs = gpuScene.buffers();
      if (!bufs.vertexPool || !bufs.indexPool || !bufs.meshlets || !bufs.instancesMaterials || !bufs.drawArgsAndVis) {
        return false;
      }

      const rasterBG = device.createBindGroup({
        label: labelPrefix + "raster-bg",
        layout: rasterLayout,
        entries: [
          { binding: 0, resource: { buffer: bufs.viewUniforms } },
          { binding: 1, resource: { buffer: bufs.vertexPool } },
          { binding: 2, resource: { buffer: bufs.meshlets } },
          { binding: 3, resource: { buffer: bufs.instancesMaterials } },
        ],
      });

      const cullArgs = {
        viewProj: frame.viewProj,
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
        inlineTiming: frame.inlineTiming,
      };

      // Phase 0: Early cull (prev-frame survivors) + VisBuffer raster
      gpuScene.dispatchEarlyCull(encoder, cullArgs);
      const pass0 = encoder.beginRenderPass({
        label: labelPrefix + "raster-early",
        colorAttachments: [
          {
            view: visViewObj,
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 1 },
          },
        ],
        depthStencilAttachment: {
          view: depthViewObj,
          depthLoadOp: "clear",
          depthStoreOp: "store",
          depthClearValue: 1.0,
        },
      });
      pass0.setPipeline(rasterPipeline);
      pass0.setBindGroup(0, rasterBG);
      pass0.setIndexBuffer(bufs.indexPool, "uint32");
      const baseIndirectByteOffset = counts.drawIndirectByteOffset;
      const strideDraws = counts.maxDrawArgs || Math.max(64, counts.totalClusterDraws);
      const maxDraws = Math.min(counts.totalClusterDraws, strideDraws);
      for (let d = 0; d < maxDraws; d++) {
        pass0.drawIndexedIndirect(bufs.drawArgsAndVis, baseIndirectByteOffset + d * 20);
        indirectCalls++;
      }
      pass0.end();

      // Build Hi-Z pyramid from Phase 0 depth
      gpuScene.buildHiZ(encoder, depthViewObj, frame.width, frame.height, Boolean(frame.inlineTiming));

      // Phase 1: Late cull against current Hi-Z + VisBuffer raster (load existing vis & depth)
      gpuScene.dispatchLateCull(encoder, cullArgs);
      const pass1 = encoder.beginRenderPass({
        label: labelPrefix + "raster-late",
        colorAttachments: [
          {
            view: visViewObj,
            loadOp: "load",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: depthViewObj,
          depthLoadOp: "load",
          depthStoreOp: "store",
        },
      });
      pass1.setPipeline(rasterPipeline);
      pass1.setBindGroup(0, rasterBG);
      pass1.setIndexBuffer(bufs.indexPool, "uint32");
      const lateIndirectByteOffset = baseIndirectByteOffset + strideDraws * 20;
      for (let d = 0; d < maxDraws; d++) {
        pass1.drawIndexedIndirect(bufs.drawArgsAndVis, lateIndirectByteOffset + d * 20);
        indirectCalls++;
      }
      pass1.end();

      // Deferred Compute PBR Resolve (exact 4 storage buffers)
      const shadeBG = device.createBindGroup({
        label: labelPrefix + "shade-bg",
        layout: shadeLayout,
        entries: [
          { binding: 0, resource: { buffer: bufs.viewUniforms } },
          { binding: 1, resource: { buffer: bufs.vertexPool } },
          { binding: 2, resource: { buffer: bufs.indexPool } },
          { binding: 3, resource: { buffer: bufs.meshlets } },
          { binding: 4, resource: { buffer: bufs.instancesMaterials } },
          { binding: 5, resource: visViewObj },
          { binding: 6, resource: depthViewObj },
          { binding: 7, resource: colorViewObj },
          { binding: 8, resource: normalRoughViewObj },
        ],
      });
      const shadeDesc: Record<string, unknown> = { label: labelPrefix + "deferred-pbr" };
      if (frame.timestampWrites && !frame.inlineTiming) shadeDesc.timestampWrites = frame.timestampWrites;
      const shadePass = encoder.beginComputePass(shadeDesc);
      shadePass.setPipeline(shadePipeline);
      shadePass.setBindGroup(0, shadeBG);
      shadePass.dispatchWorkgroups(Math.ceil(curW / 8), Math.ceil(curH / 8), 1);
      shadePass.end();

      renderedFrames++;
      return true;
    }

    return {
      negotiate,
      isSupported,
      prepare,
      uploadScene,
      render,
      colorView: () => colorViewObj,
      depthView: () => depthViewObj,
      visView: () => visViewObj,
      normalRoughnessView: () => normalRoughViewObj,
      gpuScene: () => gpuScene,
      stats: () => ({
        mode: negotiation ? negotiation.mode : negotiate().mode,
        supported: negotiation ? negotiation.supported : negotiate().supported,
        maxStorageBuffersPerStage: MAX_STORAGE_BUFFERS_PER_STAGE,
        renderedFrames,
        fallbackFrames,
        indirectCalls,
        width: curW,
        height: curH,
        gpuScene: gpuScene ? gpuScene.stats() : null,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        destroyTargets();
        if (gpuScene && typeof gpuScene.dispose === "function") gpuScene.dispose();
      },
      isDisposed: () => disposed,
    };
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
