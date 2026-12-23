// visbuffer-wgpu.ts — Content-gated GPU-driven visibility buffer for WebGPU.
//
// Clusters are culled against a screen-space LOD cut on the GPU (gpu-scene-wgpu.ts), the surviving
// triangles are compacted into one list, and the list is drawn with ONE drawIndirect per pass using
// vertex pulling: three vertices per triangle, triangle id = vertex_index / 3. That needs no
// primitive_index, no firstInstance and no multi-draw, so it runs on a WebGPU core device.
// A compute pass then shades the visibility buffer.
// Two geometry formats: "legacy" (32-byte vertices + uint32 index pool) and "packed-lattice"
// (assetpipe/meshlet PackedAsset). At most 5 storage buffers per stage.
// Exposed via window.__gosx_scene3d_visbuffer_wgpu_api.

type VisGeometryFormat = "legacy" | "packed-lattice";

interface VisBufferNegotiation {
  supported: boolean;
  mode: "visbuffer" | "forward-fallback";
  reason: string;
  indirectFirstInstance: boolean;
  maxStorageBuffersPerShaderStage: number;
  maxStorageBuffersInVertexStage: number;
  storageBufferSlotsUsed: number;
}

interface VisBufferCreateOptions {
  forceFallback?: boolean;
  gpuScene?: any;
  onForwardFallback?: (encoder: any, frame: any) => boolean;
  labelPrefix?: string;
}

interface VisBufferFrameInput {
  width: number;
  height: number;
  viewProj: ArrayLike<number>;
  invViewProj?: ArrayLike<number>;
  prevViewProj?: ArrayLike<number>;
  eye: [number, number, number];
  maxDistance?: number;
  // LOD tolerance in pixels: a cluster is kept while its simplification error projects to at most
  // this many pixels. 0 (the default) draws the finest level everywhere.
  lodErrorThreshold?: number;
  lodProjScale?: number;
  // false renders one pass with no occlusion test and no frame history.
  hiZOcclusion?: boolean;
  minScreenExtentPx?: number;
  sunDir?: [number, number, number];
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  skyColor?: [number, number, number]; groundColor?: [number, number, number]; iblStrength?: number; envIntensity?: number; vsm?: any;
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
  // Legacy vertex stage: clusters, instancesMaterials, work, vertexPool, indexPool.
  const MAX_STORAGE_BUFFERS_PER_STAGE = 5;
  const STORAGE_BUFFER_NAMES = ["clusters", "instancesMaterials", "work", "vertexPool|pagePool", "indexPool"] as const;

  function getGPUSceneAPI(): any {
    return typeof window !== "undefined" ? (window as any).__gosx_scene3d_gpu_scene_wgpu_api : null;
  }

  function fallbackNegotiation(reason: string, base?: any): VisBufferNegotiation {
    return {
      supported: false,
      mode: "forward-fallback",
      reason,
      indirectFirstInstance: Boolean(base && base.indirectFirstInstance),
      maxStorageBuffersPerShaderStage: base ? base.maxStorageBuffersPerShaderStage : 0,
      maxStorageBuffersInVertexStage: base ? base.maxStorageBuffersInVertexStage : 0,
      storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
    };
  }

  function negotiateSupport(deviceOrAdapter: any, opts?: VisBufferCreateOptions): VisBufferNegotiation {
    const gpuSceneApi = getGPUSceneAPI();
    if (opts && opts.forceFallback) return fallbackNegotiation("forced-forward-fallback");
    if (!gpuSceneApi) return fallbackNegotiation("missing-gpu-scene-api");
    const base = gpuSceneApi.negotiateGPUSceneSupport(deviceOrAdapter);
    if (!base.supported) return fallbackNegotiation(base.reason, base);
    return {
      supported: true,
      mode: "visbuffer",
      reason: "ok",
      indirectFirstInstance: base.indirectFirstInstance,
      maxStorageBuffersPerShaderStage: base.maxStorageBuffersPerShaderStage,
      maxStorageBuffersInVertexStage: base.maxStorageBuffersInVertexStage,
      storageBufferSlotsUsed: MAX_STORAGE_BUFFERS_PER_STAGE,
    };
  }

  function buildStructsWGSL(): string {
    const gpuSceneApi = getGPUSceneAPI();
    return gpuSceneApi && gpuSceneApi.WGSL_GPU_SCENE_STRUCTS ? gpuSceneApi.WGSL_GPU_SCENE_STRUCTS : "";
  }

  // Geometry access for one format. firstBinding is the binding index of the first geometry buffer.
  // Provides fetchCornerPos(cl, org, tri, corner) and fetchTriGeom(cl, org, tri). `org` is the
  // instance's vec4 #6: lattice origin xyz and step (unused by the legacy format).
  function geometryWGSL(format: VisGeometryFormat, firstBinding: number, withNormals: boolean): string {
    if (format === "legacy") {
      const lines = [
        "@group(0) @binding(" + firstBinding + ") var<storage, read> vertexPool: array<GPUVertex>;",
        "@group(0) @binding(" + (firstBinding + 1) + ") var<storage, read> indexPool: array<u32>;",
        "fn fetchCornerPos(cl: GPUCluster, org: vec4f, tri: u32, corner: u32) -> vec3f {",
        "    let v = vertexPool[indexPool[cl.dataBase + tri * 3u + corner]];",
        "    return vec3f(v.posX, v.posY, v.posZ);",
        "}",
      ];
      if (withNormals) {
        lines.push(
          "fn decodeOctNormal(packed: u32) -> vec3f {",
          "    let ix = f32(i32(packed << 16u) >> 16u) / 32767.0;",
          "    let iy = f32(i32(packed) >> 16u) / 32767.0;",
          "    var n = vec3f(ix, iy, 1.0 - abs(ix) - abs(iy));",
          "    let t = max(-n.z, 0.0);",
          "    n.x += select(t, -t, n.x >= 0.0);",
          "    n.y += select(t, -t, n.y >= 0.0);",
          "    return normalize(n);",
          "}",
          "struct TriGeom { p0: vec3f, p1: vec3f, p2: vec3f, n0: vec3f, n1: vec3f, n2: vec3f };",
          "fn fetchTriGeom(cl: GPUCluster, org: vec4f, tri: u32) -> TriGeom {",
          "    let v0 = vertexPool[indexPool[cl.dataBase + tri * 3u + 0u]];",
          "    let v1 = vertexPool[indexPool[cl.dataBase + tri * 3u + 1u]];",
          "    let v2 = vertexPool[indexPool[cl.dataBase + tri * 3u + 2u]];",
          "    var g: TriGeom;",
          "    g.p0 = vec3f(v0.posX, v0.posY, v0.posZ); g.p1 = vec3f(v1.posX, v1.posY, v1.posZ); g.p2 = vec3f(v2.posX, v2.posY, v2.posZ);",
          "    g.n0 = decodeOctNormal(v0.octNormal); g.n1 = decodeOctNormal(v1.octNormal); g.n2 = decodeOctNormal(v2.octNormal);",
          "    return g;",
          "}",
        );
      }
      return lines.join("\n");
    }
    // Packed: each cluster is [indices][positions][normals], word aligned (see assetpipe/meshlet/pack.go).
    // A position is origin + f32(minG + local) * step, so a seam vertex is bit-identical in every cluster.
    const lines = [
      "@group(0) @binding(" + firstBinding + ") var<storage, read> pagePool: array<u32>;",
      "fn readBits(base: u32, bitPos: u32, n: u32) -> u32 {",
      "    if (n == 0u) { return 0u; }",
      "    let w = base + (bitPos >> 5u);",
      "    let o = bitPos & 31u;",
      "    var v = pagePool[w] >> o;",
      "    if (o + n > 32u) { v = v | (pagePool[w + 1u] << (32u - o)); }",
      "    return v & ((1u << n) - 1u);",
      "}",
      "fn packedIndexBits(cl: GPUCluster) -> u32 { return (cl.counts >> 16u) & 7u; }",
      "fn packedPosBase(cl: GPUCluster) -> u32 {",
      "    return cl.dataBase + (((cl.counts & 0xffu) * 3u * packedIndexBits(cl) + 31u) >> 5u);",
      "}",
      "fn packedPos(cl: GPUCluster, org: vec4f, li: u32) -> vec3f {",
      "    let bx = (cl.counts >> 19u) & 15u;",
      "    let by = (cl.counts >> 23u) & 15u;",
      "    let bz = (cl.counts >> 27u) & 15u;",
      "    let base = packedPosBase(cl);",
      "    let bit = li * (bx + by + bz);",
      "    let gx = (cl.minGxy & 0x7fffu) + readBits(base, bit, bx);",
      "    let gy = ((cl.minGxy >> 15u) & 0x7fffu) + readBits(base, bit + bx, by);",
      "    let gz = (cl.minGzMat & 0x7fffu) + readBits(base, bit + bx + by, bz);",
      "    return org.xyz + vec3f(f32(gx), f32(gy), f32(gz)) * org.w;",
      "}",
      "fn packedLocalIndex(cl: GPUCluster, tri: u32, corner: u32) -> u32 {",
      "    let ib = packedIndexBits(cl);",
      "    return readBits(cl.dataBase, (tri * 3u + corner) * ib, ib);",
      "}",
      "fn fetchCornerPos(cl: GPUCluster, org: vec4f, tri: u32, corner: u32) -> vec3f {",
      "    return packedPos(cl, org, packedLocalIndex(cl, tri, corner));",
      "}",
    ];
    if (withNormals) {
      lines.push(
        "fn decodeOct8(p: u32) -> vec3f {",
        "    var n = vec3f(f32(i32(p << 24u) >> 24u) / 127.0, f32(i32(p << 16u) >> 24u) / 127.0, 0.0);",
        "    n.z = 1.0 - abs(n.x) - abs(n.y);",
        "    let t = max(-n.z, 0.0);",
        "    n.x += select(t, -t, n.x >= 0.0);",
        "    n.y += select(t, -t, n.y >= 0.0);",
        "    return normalize(n);",
        "}",
        "fn packedNormal(cl: GPUCluster, li: u32) -> vec3f {",
        "    let bx = (cl.counts >> 19u) & 15u;",
        "    let by = (cl.counts >> 23u) & 15u;",
        "    let bz = (cl.counts >> 27u) & 15u;",
        "    let nrmBase = packedPosBase(cl) + ((((cl.counts >> 8u) & 0xffu) * (bx + by + bz) + 31u) >> 5u);",
        "    return decodeOct8(readBits(nrmBase, li * 16u, 16u));",
        "}",
        "struct TriGeom { p0: vec3f, p1: vec3f, p2: vec3f, n0: vec3f, n1: vec3f, n2: vec3f };",
        "fn fetchTriGeom(cl: GPUCluster, org: vec4f, tri: u32) -> TriGeom {",
        "    let i0 = packedLocalIndex(cl, tri, 0u);",
        "    let i1 = packedLocalIndex(cl, tri, 1u);",
        "    let i2 = packedLocalIndex(cl, tri, 2u);",
        "    var g: TriGeom;",
        "    g.p0 = packedPos(cl, org, i0); g.p1 = packedPos(cl, org, i1); g.p2 = packedPos(cl, org, i2);",
        "    g.n0 = packedNormal(cl, i0); g.n1 = packedNormal(cl, i1); g.n2 = packedNormal(cl, i2);",
        "    return g;",
        "}",
      );
    }
    return lines.join("\n");
  }

  const WGSL_INSTANCE_MODEL = [
    "fn instanceModel(instBase: u32) -> mat4x4f {",
    "    return mat4x4f(bitcast<vec4f>(instancesMaterials[instBase]), bitcast<vec4f>(instancesMaterials[instBase + 1u]), bitcast<vec4f>(instancesMaterials[instBase + 2u]), bitcast<vec4f>(instancesMaterials[instBase + 3u]));",
    "}",
  ].join("\n");

  // Raster: draw(3 * triangleCount) with drawIndirect. Each triangle record is (global cluster, (instance << 8) | triangle).
  function wgpuVisBufferRasterWGSL(format: VisGeometryFormat = "legacy"): string {
    return [
      buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> clusters: array<GPUCluster>;",
      "@group(0) @binding(2) var<storage, read> instancesMaterials: array<vec4u>;",
      "@group(0) @binding(3) var<storage, read> work: array<u32>;",
      geometryWGSL(format, 4, false),
      WGSL_INSTANCE_MODEL,
      "",
      "struct VisVertexOut {",
      "    @builtin(position) clipPos: vec4f,",
      "    @location(0) @interpolate(flat) vis: vec2u,",
      "};",
      "",
      "@vertex fn vertexMain(@builtin(vertex_index) vid: u32) -> VisVertexOut {",
      "    var out: VisVertexOut;",
      "    out.clipPos = vec4f(2.0, 2.0, 2.0, 1.0);",
      "    out.vis = vec2u(0xffffffffu, 0u);",
      "    let t = vid / 3u;",
      "    if (t >= view.work2.y) { return out; }",
      "    let corner = vid - t * 3u;",
      "    let listBase = select(view.work0.z, view.work0.w, view.control.y == 1u) + t * 2u;",
      "    let rec = vec2u(work[listBase], work[listBase + 1u]);",
      "    let cl = clusters[rec.x];",
      "    let instBase = view.offsets.x + (rec.y >> 8u) * 8u;",
      "    let org = bitcast<vec4f>(instancesMaterials[instBase + 6u]);",
      "    let p = fetchCornerPos(cl, org, rec.y & 0xffu, corner);",
      "    out.clipPos = view.viewProj * (instanceModel(instBase) * vec4f(p, 1.0));",
      "    out.vis = rec;",
      "    return out;",
      "}",
      "",
      "@fragment fn fragmentMain(in: VisVertexOut) -> @location(0) vec4u {",
      "    return vec4u(in.vis.x, in.vis.y, 0u, 1u);",
      "}",
    ].join("\n");
  }

  function barycentricsWGSL(): string {
    return [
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
    ].join("\n");
  }

  // Surface lighting shared by the deferred resolve and by forward references, so a comparison between
  // the two measures geometry and not shading. Needs `view: GPUSceneViewUniforms` in scope.
  function wgpuVisBufferLightingWGSL(): string {
    return [
      "const VB_PI : f32 = 3.14159265359;",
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
      "fn vbRoughness(mat1: vec4f, normalVariance: f32) -> f32 {",
      "    return clamp(sqrt(mat1.w * mat1.w + normalVariance * 0.5), 0.04, 1.0);",
      "}",
      "// mat0.rgb base color; mat1.rgb emissive, mat1.w roughness; mat2 = metallic, ior, clearcoat, clearcoat roughness.",
      "fn vbLighting(N: vec3f, worldPos: vec3f, mat0: vec4f, mat1: vec4f, mat2: vec4f, normalVariance: f32, shadowFactor: f32) -> vec3f {",
      "    let baseColor = mat0.rgb; let emissive = mat1.rgb;",
      "    let roughness = vbRoughness(mat1, normalVariance);",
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
      "    let direct = (diff + spec + vec3f(coatSpec)) * view.sunColor.rgb * NdotL * shadowFactor;",
      "    let R = reflect(-V, N); let iblStr = max(view.skyColor.w, 0.0); let envInt = max(view.groundColor.w, 0.0);",
      "    let F_ibl = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * pow(1.0 - NdotV, 5.0);",
      "    let irradiance = mix(view.groundColor.rgb, view.skyColor.rgb, N.y * 0.5 + 0.5) * view.ambientColor.rgb;",
      "    let envSpecCol = vbEnvIBL(R, roughness, view.skyColor.rgb, view.groundColor.rgb, L, view.sunColor.rgb);",
      "    let iblDiffuse = (vec3f(1.0) - F_ibl) * (1.0 - metallic) * baseColor * irradiance * iblStr;",
      "    let iblSpecular = F_ibl * envSpecCol * (1.0 - roughness * 0.65) * envInt;",
      "    let coatIBL = clearcoat * (0.04 + 0.96 * pow(1.0 - NdotV, 5.0)) * envSpecCol * (1.0 - clearcoatRoughness * 0.6) * envInt;",
      "    return direct + iblDiffuse + iblSpecular + vec3f(coatIBL) + emissive;",
      "}",
    ].join("\n");
  }

  // Deferred compute resolve. Bindings: 0 view, 1 clusters, 2 instancesMaterials, geometry buffers,
  // then visTex, depthTex, outColor, outNormalRoughness, shadowMaskTex.
  function wgpuVisBufferShadeCS(format: VisGeometryFormat = "legacy"): string {
    const g = visShadeBindings(format);
    return [
      buildStructsWGSL(),
      "@group(0) @binding(0) var<uniform> view: GPUSceneViewUniforms;",
      "@group(0) @binding(1) var<storage, read> clusters: array<GPUCluster>;",
      "@group(0) @binding(2) var<storage, read> instancesMaterials: array<vec4u>;",
      geometryWGSL(format, 3, true),
      "@group(0) @binding(" + g.visTex + ") var visTex: texture_2d<u32>;",
      "@group(0) @binding(" + g.depthTex + ") var depthTex: texture_depth_2d;",
      "@group(0) @binding(" + g.outColor + ") var outColor: texture_storage_2d<rgba16float, write>;",
      "@group(0) @binding(" + g.outNormalRoughness + ") var outNormalRoughness: texture_storage_2d<rgba16float, write>;",
      "@group(0) @binding(" + g.shadowMask + ") var shadowMaskTex: texture_2d<f32>;",
      WGSL_INSTANCE_MODEL,
      wgpuVisBufferLightingWGSL(),
      barycentricsWGSL(),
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
      "    let cl = clusters[vis.x];",
      "    let instBase = view.offsets.x + (vis.y >> 8u) * 8u;",
      "    let model = instanceModel(instBase);",
      "    let org = bitcast<vec4f>(instancesMaterials[instBase + 6u]);",
      "    let tg = fetchTriGeom(cl, org, vis.y & 0xffu);",
      "    let wp0 = (model * vec4f(tg.p0, 1.0)).xyz;",
      "    let wp1 = (model * vec4f(tg.p1, 1.0)).xyz;",
      "    let wp2 = (model * vec4f(tg.p2, 1.0)).xyz;",
      "    let c0 = view.viewProj * vec4f(wp0, 1.0);",
      "    let c1 = view.viewProj * vec4f(wp1, 1.0);",
      "    let c2 = view.viewProj * vec4f(wp2, 1.0);",
      "    let invDim = 1.0 / vec2f(f32(dim.x), f32(dim.y));",
      "    let uvScreen = (vec2f(gid.xy) + vec2f(0.5)) * invDim;",
      "    let pixelNdc = vec2f(uvScreen.x * 2.0 - 1.0, 1.0 - uvScreen.y * 2.0);",
      "    let bary = computeBarycentrics(c0, c1, c2, pixelNdc, invDim);",
      "    let worldPos = wp0 * bary.lambda.x + wp1 * bary.lambda.y + wp2 * bary.lambda.z;",
      "    let n0 = normalize((model * vec4f(tg.n0, 0.0)).xyz);",
      "    let n1 = normalize((model * vec4f(tg.n1, 0.0)).xyz);",
      "    let n2 = normalize((model * vec4f(tg.n2, 0.0)).xyz);",
      "    let N = normalize(n0 * bary.lambda.x + n1 * bary.lambda.y + n2 * bary.lambda.z);",
      "    let dNdx = n0 * bary.ddx.x + n1 * bary.ddx.y + n2 * bary.ddx.z;",
      "    let dNdy = n0 * bary.ddy.x + n1 * bary.ddy.y + n2 * bary.ddy.z;",
      "    let normalVariance = clamp(dot(dNdx, dNdx) + dot(dNdy, dNdy), 0.0, 0.25);",
      "    let matBase = view.offsets.y + (cl.minGzMat >> 15u) * 4u;",
      "    let mat0 = bitcast<vec4f>(instancesMaterials[matBase + 0u]);",
      "    let mat1 = bitcast<vec4f>(instancesMaterials[matBase + 1u]);",
      "    let mat2 = bitcast<vec4f>(instancesMaterials[matBase + 2u]);",
      "    let shadowDim = textureDimensions(shadowMaskTex);",
      "    let shadowPx = min(px, vec2i(i32(shadowDim.x) - 1, i32(shadowDim.y) - 1));",
      "    let shadowFactor = mix(1.0, textureLoad(shadowMaskTex, shadowPx, 0).r, clamp(view.shadowParams.y, 0.0, 1.0));",
      "    let hdr = vbLighting(N, worldPos, mat0, mat1, mat2, normalVariance, shadowFactor);",
      "    textureStore(outColor, px, vec4f(hdr, 1.0));",
      "    textureStore(outNormalRoughness, px, vec4f(N * 0.5 + 0.5, vbRoughness(mat1, normalVariance)));",
      "}",
    ].join("\n");
  }

  function visShadeBindings(format: VisGeometryFormat): { visTex: number; depthTex: number; outColor: number; outNormalRoughness: number; shadowMask: number } {
    const first = format === "legacy" ? 5 : 4;
    return { visTex: first, depthTex: first + 1, outColor: first + 2, outNormalRoughness: first + 3, shadowMask: first + 4 };
  }

  function visBufferInitControllerState(resources: any, opts?: VisBufferCreateOptions): any {
    const gpuSceneApi = getGPUSceneAPI();
    return {
      resources, opts, labelPrefix: (opts && opts.labelPrefix) || "gosx-visbuffer-", disposed: false,
      gpuScene: (opts && opts.gpuScene) || (gpuSceneApi ? gpuSceneApi.createGPUSceneHost(resources) : null),
      negotiation: null as VisBufferNegotiation | null,
      pipelineFormat: null as VisGeometryFormat | null,
      rasterLayout: null, rasterPipeline: null, shadeLayout: null, shadePipeline: null,
      vsmEvalLayout: null, vsmEvalPipeline: null, vsmCompSampler: null, fallbackShadowTex: null, fallbackShadowView: null,
      visTex: null, visViewObj: null, depthTex: null, depthViewObj: null,
      colorTex: null, colorViewObj: null, normalRoughTex: null, normalRoughViewObj: null,
      shadowMaskTex: null, shadowMaskViewObj: null,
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
    wgpuVisBufferLightingWGSL,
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
    "    let dim = textureDimensions(sceneDepth);",
    "    if (gid.x >= dim.x || gid.y >= dim.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let depth = textureLoad(sceneDepth, px, 0);",
    "    if (depth >= 0.99999 || vsm.dims.x == 0u) {",
    "        textureStore(outShadowMask, px, vec4f(1.0, 1.0, 1.0, 1.0));",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(dim.x), f32(dim.y));",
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
  st.curW = st.curH = 0;
}

function visBufferEnsureTargets(st: any, device: any, width: number, height: number): void {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (st.visTex && st.curW === w && st.curH === h) return;
  visBufferDestroyTargets(st);
  st.curW = w;
  st.curH = h;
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
    size: { width: w, height: h, depthOrArrayLayers: 1 },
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

function visBufferEnsurePipelines(st: any, device: any, format: VisGeometryFormat, api: any): void {
  visBufferEnsureFallbackShadow(st, device);
  if (st.pipelineFormat === format && st.rasterPipeline && st.shadePipeline) return;
  st.pipelineFormat = format;
  const geometryBuffers = format === "legacy" ? 2 : 1;
  const vertexStorage = (binding: number) => ({ binding, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } });
  const rasterEntries: any[] = [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
    vertexStorage(1), vertexStorage(2), vertexStorage(3),
  ];
  for (let i = 0; i < geometryBuffers; i++) rasterEntries.push(vertexStorage(4 + i));
  st.rasterLayout = device.createBindGroupLayout({ label: st.labelPrefix + "raster-bgl-" + format, entries: rasterEntries });
  const rasterMod = device.createShaderModule({ label: st.labelPrefix + "raster-wgsl-" + format, code: api.wgpuVisBufferRasterWGSL(format) });
  st.rasterPipeline = device.createRenderPipeline({
    label: st.labelPrefix + "raster-pipe-" + format,
    layout: device.createPipelineLayout({ bindGroupLayouts: [st.rasterLayout] }),
    vertex: { module: rasterMod, entryPoint: "vertexMain" },
    fragment: { module: rasterMod, entryPoint: "fragmentMain", targets: [{ format: "rg32uint" }] },
    primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
  });

  const computeStorage = (binding: number) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } });
  const shadeEntries: any[] = [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
    computeStorage(1), computeStorage(2),
  ];
  for (let i = 0; i < geometryBuffers; i++) shadeEntries.push(computeStorage(3 + i));
  const first = 3 + geometryBuffers;
  shadeEntries.push(
    { binding: first, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
    { binding: first + 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
    { binding: first + 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
    { binding: first + 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
    { binding: first + 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  );
  st.shadeLayout = device.createBindGroupLayout({ label: st.labelPrefix + "shade-bgl-" + format, entries: shadeEntries });
  const shadeMod = device.createShaderModule({ label: st.labelPrefix + "shade-wgsl-" + format, code: api.wgpuVisBufferShadeCS(format) });
  st.shadePipeline = device.createComputePipeline({
    label: st.labelPrefix + "shade-pipe-" + format,
    layout: device.createPipelineLayout({ bindGroupLayouts: [st.shadeLayout] }),
    compute: { module: shadeMod, entryPoint: "shadeVisBuffer" },
  });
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
  visBufferEnsurePipelines(st, device, st.gpuScene.geometryFormat(), api);
  visBufferEnsureTargets(st, device, width, height);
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

// One render pass, one drawIndirect: vertexCount = 3 * surviving triangles, written by the expand shader.
function visBufferEncodeRasterPhase(opts: {
  st: any;
  device: any;
  encoder: any;
  bufs: any;
  uniformBuffer: any;
  drawArgsByteOffset: number;
  late: boolean;
}): void {
  const { st, device, encoder, bufs, uniformBuffer, drawArgsByteOffset, late } = opts;
  const loadOp = late ? "load" : "clear";
  const colorAttach: Record<string, any> = { view: st.visViewObj, loadOp, storeOp: "store" };
  if (!late) colorAttach.clearValue = { r: 0xffffffff, g: 0xffffffff, b: 0, a: 1 };
  const depthAttach: Record<string, any> = { view: st.depthViewObj, depthLoadOp: loadOp, depthStoreOp: "store" };
  if (!late) depthAttach.depthClearValue = 1.0;

  const entries: any[] = [
    { binding: 0, resource: { buffer: uniformBuffer } },
    { binding: 1, resource: { buffer: bufs.clusters } },
    { binding: 2, resource: { buffer: bufs.instancesMaterials } },
    { binding: 3, resource: { buffer: bufs.work } },
  ];
  if (st.pipelineFormat === "legacy") {
    entries.push({ binding: 4, resource: { buffer: bufs.vertexPool } }, { binding: 5, resource: { buffer: bufs.indexPool } });
  } else {
    entries.push({ binding: 4, resource: { buffer: bufs.pagePool } });
  }
  const rasterBG = device.createBindGroup({ label: st.labelPrefix + "raster-bg", layout: st.rasterLayout, entries });
  const pass = encoder.beginRenderPass({
    label: st.labelPrefix + (late ? "raster-late" : "raster-early"),
    colorAttachments: [colorAttach],
    depthStencilAttachment: depthAttach,
  });
  pass.setPipeline(st.rasterPipeline);
  pass.setBindGroup(0, rasterBG);
  pass.drawIndirect(bufs.work, drawArgsByteOffset);
  st.indirectCalls++;
  pass.end();
}

function visBufferEncodeVSMPass(st: any, device: any, encoder: any, vsmBindings: any): any {
  if (!vsmBindings || !visBufferEnsureVSMEvalPipeline(st, device)) return st.fallbackShadowView;
  const ptResource = vsmBindings.vsmPageTableView && vsmBindings.vsmPageTableView.buffer
    ? vsmBindings.vsmPageTableView
    : { buffer: vsmBindings.vsmPageTableBuffer || vsmBindings.vsmPageTableView };
  const vsmBG = device.createBindGroup({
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
  const vsmPass = encoder.beginComputePass({ label: st.labelPrefix + "vsm-shadow" });
  vsmPass.setPipeline(st.vsmEvalPipeline);
  vsmPass.setBindGroup(0, vsmBG);
  vsmPass.dispatchWorkgroups(Math.ceil(st.curW / 8), Math.ceil(st.curH / 8), 1);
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
    lodProjScale: frame.lodProjScale,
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
  const entries: any[] = [
    { binding: 0, resource: { buffer: bufs.viewUniforms } },
    { binding: 1, resource: { buffer: bufs.clusters } },
    { binding: 2, resource: { buffer: bufs.instancesMaterials } },
  ];
  let next = 3;
  if (st.pipelineFormat === "legacy") {
    entries.push({ binding: next++, resource: { buffer: bufs.vertexPool } }, { binding: next++, resource: { buffer: bufs.indexPool } });
  } else {
    entries.push({ binding: next++, resource: { buffer: bufs.pagePool } });
  }
  entries.push(
    { binding: next++, resource: st.visViewObj },
    { binding: next++, resource: st.depthViewObj },
    { binding: next++, resource: st.colorViewObj },
    { binding: next++, resource: st.normalRoughViewObj },
    { binding: next++, resource: activeShadowView },
  );
  const shadeBG = device.createBindGroup({ label: st.labelPrefix + "shade-bg", layout: st.shadeLayout, entries });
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

  prepare(frame.width, frame.height);
  const bufs = st.gpuScene.buffers();
  const geometryReady = st.pipelineFormat === "legacy" ? bufs.vertexPool && bufs.indexPool : bufs.pagePool;
  if (!geometryReady || !bufs.clusters || !bufs.instancesMaterials || !bufs.work) return false;

  const vsmBindings = frame.vsm && frame.vsm.vsmPageTableView ? frame.vsm : null;
  const hasVSM = Boolean(vsmBindings && vsmBindings.vsmPageTableView && vsmBindings.vsmPhysicalPoolView && vsmBindings.vsmUniformBuffer && st.shadowMaskViewObj);
  const cullArgs = visBufferBuildCullArgs(frame, hasVSM);
  const [args0, args1] = counts.drawArgsByteOffset;

  if (frame.hiZOcclusion === false) {
    st.gpuScene.dispatchSingleCull(encoder, cullArgs);
    visBufferEncodeRasterPhase({ st, device, encoder, bufs, uniformBuffer: bufs.viewUniforms, drawArgsByteOffset: args0, late: false });
  } else {
    st.gpuScene.dispatchEarlyCull(encoder, cullArgs);
    visBufferEncodeRasterPhase({ st, device, encoder, bufs, uniformBuffer: bufs.viewUniforms, drawArgsByteOffset: args0, late: false });
    st.gpuScene.buildHiZ(encoder, st.depthViewObj, frame.width, frame.height, Boolean(frame.inlineTiming));
    st.gpuScene.dispatchLateCull(encoder, cullArgs);
    visBufferEncodeRasterPhase({ st, device, encoder, bufs, uniformBuffer: bufs.viewUniformsLate, drawArgsByteOffset: args1, late: true });
  }

  const activeShadowView = hasVSM ? visBufferEncodeVSMPass(st, device, encoder, vsmBindings) : st.fallbackShadowView;
  visBufferEncodeShadePass({ st, device, encoder, bufs, activeShadowView, frame });
  st.renderedFrames++;
  return true;
}

const MAX_STORAGE_BUFFERS_PER_STAGE_USED = 5;

function visBufferControllerStats(st: any, negotiate: () => VisBufferNegotiation): Record<string, unknown> {
  const n = st.negotiation || negotiate();
  return {
    mode: n.mode,
    supported: n.supported,
    maxStorageBuffersPerStage: MAX_STORAGE_BUFFERS_PER_STAGE_USED,
    geometryFormat: st.pipelineFormat,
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
  st.pipelineFormat = null;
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
      sunDir = [-Number(l.directionX || 0), -Number(l.directionY || -1), -Number(l.directionZ || 0)];
    } else if (Array.isArray(l.direction)) {
      sunDir = [-Number(l.direction[0] || 0), -Number(l.direction[1] || -1), -Number(l.direction[2] || 0)];
    }
    if (Array.isArray(l.color)) {
      const inten = typeof l.intensity === "number" ? l.intensity : 1;
      sunColor = [Number(l.color[0] || 1) * inten, Number(l.color[1] || 1) * inten, Number(l.color[2] || 1) * inten];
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

// Packed assets load once per owner. The fetch is asynchronous, so the frames before it finishes draw
// only the scene's ordinary meshes.
const visBufferPackedByOwner = new WeakMap<object, { url: string; state: string; input: any; radius: number }>();

function visBufferPackedInput(buf: ArrayBuffer, hash: string): { input: any; radius: number } {
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (bytes.length < 64 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "GVMP") throw new Error("packed asset: bad magic");
  const nc = dv.getUint32(12, true), ng = dv.getUint32(16, true), np = dv.getUint32(20, true);
  const origin: [number, number, number] = [dv.getFloat32(32, true), dv.getFloat32(36, true), dv.getFloat32(40, true)];
  const step = dv.getFloat32(44, true);
  const clusterBytes = new Uint8Array(buf, 64, nc * 48);
  const groups = new Uint8Array(buf, 64 + nc * 48, ng * 32);
  const pool = new Uint32Array(buf.slice(64 + nc * 48 + ng * 32, 64 + nc * 48 + ng * 32 + np * 4));
  let radius = 0;
  const cf = new Float32Array(buf.slice(64, 64 + nc * 48));
  for (let i = 0; i < nc; i++) radius = Math.max(radius, Math.hypot(cf[i * 12], cf[i * 12 + 1], cf[i * 12 + 2]) + cf[i * 12 + 3]);
  return {
    radius,
    input: {
      geometryFormat: "packed-lattice", pagePool: pool, groups, meshlets: clusterBytes, meshletCount: nc,
      instances: [{ model: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], boundsCenter: [0, 0, 0], boundsRadius: radius, firstMeshlet: 0, meshletCount: nc, materialId: 0, latticeOrigin: origin, latticeStep: step }],
      materials: [{ baseColor: [0.8, 0.8, 0.8, 1], emissive: [0, 0, 0], roughness: 0.6, metallic: 0, ior: 1.5, clearcoat: 0, clearcoatRoughness: 0.1 }],
      geometryHash: hash,
    },
  };
}

function visBufferPackedFor(owner: object, url: string): any {
  let entry = visBufferPackedByOwner.get(owner);
  if (entry && entry.url === url) return entry.state === "ready" ? entry.input : null;
  entry = { url, state: "loading", input: null, radius: 0 };
  visBufferPackedByOwner.set(owner, entry);
  const slot = entry;
  fetch(url).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); }).then((buf) => {
    const packed = visBufferPackedInput(buf, "packed:" + url + ":" + buf.byteLength);
    slot.input = packed.input; slot.radius = packed.radius; slot.state = "ready";
  }).catch((err) => {
    slot.state = "failed";
    if (typeof console !== "undefined") console.warn("[gosx] visBuffer packed asset " + url + " did not load: " + (err && err.message ? err.message : err));
  });
  return null;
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
  const packedURL = ctx.options && typeof ctx.options === "object" ? ctx.options.packedAssetUrl : "";
  if (packedURL) {
    const packed = visBufferPackedFor((ctx.owner || device) as object, String(packedURL));
    if (!packed) return visBufferFallbackResult(true, "visbuffer", "packed-asset-loading", extracted.fallbackDraws);
    extracted.uploadInput = packed;
    extracted.fallbackDraws.opaqueVisCount = Math.max(1, extracted.fallbackDraws.opaqueVisCount);
    if (ctx.lodErrorThreshold === undefined) ctx = { ...ctx, lodErrorThreshold: Number(ctx.options.lodErrorPixels) > 0 ? Number(ctx.options.lodErrorPixels) : 1 };
  }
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
  pass.setPipeline(ctx.requirePipeline(pipeline));
  pass.setBindGroup(0, device.createBindGroup({ layout: cache.layout, entries: [
    { binding: 0, resource: vis.outputView || vis.colorView }, { binding: 1, resource: vis.depthView },
  ] }));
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
