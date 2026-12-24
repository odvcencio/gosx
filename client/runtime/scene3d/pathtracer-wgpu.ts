// Opt-in Desktop Progressive Wavefront Compute Path Tracer for WebGPU.
// Integrates:
//   - Shared GPU BVH primary ray generation & closest-hit / any-hit traversal
//   - Full GoSX PBR BSDF evaluation & sampling (GGX + multi-scatter, transmission, clearcoat, sheen, anisotropy, iridescence)
//   - Wavefront path compaction & dispatchWorkgroupsIndirect bounce loop
//   - ReSTIR DI & ReSTIR GI spatio-temporal reservoir resampling
//   - SVGF spatio-temporal variance-guided À-Trous denoiser & progressive accumulation
//
// Exposed via window.__gosx_scene3d_pathtracer_wgpu_api.

interface RadianceTransportBridge {
  enabled?: boolean;
  readonly generation?: number;
  invalidate?: (snapshot?: any, reason?: string) => number;
  query?: (encoder: any, batch: any) => boolean;
  sample?: (encoder: any, batch: any) => boolean;
  train?: (encoder: any, batch: any) => boolean;
  exchange?: (encoder: any, batch: any) => boolean;
  consumeCascades?: (encoder: any, view: any) => boolean;
  schedule?: (encoder: any, input?: any) => any;
  dispose?: () => void;
}

interface AccelerationStructureCapability {
  traceBackend: "software-bvh" | "hardware-ray-query";
  rayQueryReady: boolean;
  softwareBVHFallback: true;
  accelerationStructure: any;
}

interface PathTracerLightInput {
  kind?: string; // "directional" | "point" | "spot" | "rect-area"
  position?: [number, number, number];
  direction?: [number, number, number];
  color?: [number, number, number];
  intensity?: number;
  range?: number;
  spotAngle?: number;
  halfWidth?: [number, number, number];
  halfHeight?: [number, number, number];
}

interface PathTracerConfig {
  enabled: boolean;
  width: number;
  height: number;
  maxBounces: number;
  samplesPerPixel: number;
  maxFrames: number;
  progressive: boolean;
  restirDI: boolean;
  restirGI: boolean;
  svgf: boolean;
  svgfIterations: number;
  neuralDenoise?: boolean;
  denoiseModel?: string;
  neuralUpscaleScale?: number;
  dynamicHistoryRetention?: number;
  diCandidates: number;
  diSpatialNeighbors: number;
  giSpatialNeighbors: number;
  aperture: number;
  focusDistance: number;
  clampRadiance: number;
}

interface PathTracerHostOptions {
  inlineTiming?: boolean;
}

interface PathTracerCreateOptions {
  config?: Partial<PathTracerConfig>;
  host?: PathTracerHostOptions;
  bvh?: any;
  lights?: PathTracerLightInput[];
  radianceTransport?: RadianceTransportBridge;
  labelPrefix?: string;
  onResourceReady?: () => void;
}

interface PathTracerFrameInput {
  host?: PathTracerHostOptions;
  invViewProj?: Float32Array | number[];
  viewProj?: Float32Array | number[];
  prevViewProj?: Float32Array | number[];
  historyViewProj?: Float32Array | number[];
  cameraPos?: [number, number, number];
  cameraForward?: [number, number, number];
  cameraRight?: [number, number, number];
  cameraUp?: [number, number, number];
  cameraDirty?: boolean;
  forceRender?: boolean;
  geometryHash?: string;
  bvh?: any;
  bvhTopologyEpoch?: number;
  bvhInstanceEpoch?: number;
  bvhDirtyEpoch?: number;
  bvhDirtyInstanceMask?: number;
  bvhFullReset?: boolean;
  dynamicHistoryRetention?: number;
  lights?: PathTracerLightInput[];
  scene?: { data: Float32Array; count: number; hash: string }; // lights and environment, packed
  backdropView?: any; // what the rasterizer drew; shown where a ray hits nothing
  backdropKey?: string; // changes when the backdrop does
  imageLight?: { kind: string; view: any; radiance?: any; sampler: any } | null;
  envIntensity?: number;
  envRotation?: number;
  radianceTransport?: RadianceTransportBridge;
  radianceQueries?: any;
  radianceSamples?: any;
  radianceReservoirs?: any;
  radianceSecondaryVertices?: any;
  radianceCascadeView?: any;
  visBuffer?: any;
  radianceGeneration?: number;
  hdrOutputView?: any;
  timestampWrites?: Record<string, unknown>;
}

interface PathTracerStats {
  enabled: boolean;
  width: number;
  height: number;
  sampleCount: number;
  maxFrames: number;
  converged: boolean;
  convergence: number;
  resets: number;
  resetReason: string;
  neuralDenoise: string;
  neuralError: string;
  geometryHash: string;
  lightHash: string;
  bvhTopologyEpoch: number;
  bvhInstanceEpoch: number;
  bvhDirtyEpoch: number;
  bvhDirtyInstanceMask: number;
  historyAttenuation: number;
  historyInvalidations: number;
  frameIndex: number;
  maxBounces: number;
  lightCount: number;
  restirDI: boolean;
  restirGI: boolean;
  svgf: boolean;
  progressive: boolean;
}

interface PathTracerController {
  prepare: () => void;
  setBVH: (bvhHandle: any) => void;
  setLights: (lights: PathTracerLightInput[]) => void;
  resetAccumulation: (reason?: string, countReset?: boolean) => void;
  loadDenoiseWeights: (bytes: ArrayBuffer | ArrayBufferView) => void;
  render: (encoder: any, frame?: PathTracerFrameInput) => boolean;
  resize: (width: number, height: number) => void;
  outputView: () => any;
  directView: () => any;
  indirectView: () => any;
  getConfig: () => PathTracerConfig;
  getStats: () => PathTracerStats;
  getAccelerationStructureCapability: () => AccelerationStructureCapability;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const PT_UNIFORM_FLOATS = 88;
  const PT_UNIFORM_STRIDE = 512; // 352 bytes rounded up to WebGPU uniform alignment
  const PT_DYN_FULL_RESET = 1;
  const PT_DYN_ATTENUATE = 2;
  const PT_DYN_PER_INSTANCE = 4;
  const PATH_QUEUE_HEADER = 16;  // active count and padding before the first vec4
  const GBUFFER_FLOATS = 20; // 80 bytes per pixel
  const PATH_STATE_FLOATS = 20; // 80 bytes per path (incl. carried hit normal/material)
  const DI_RES_FLOATS = 8; // 32 bytes per reservoir
  const GI_RES_FLOATS = 16; // 64 bytes per reservoir

  const PT_PIXEL_BYTES = Math.max(GBUFFER_FLOATS, PATH_STATE_FLOATS, DI_RES_FLOATS, GI_RES_FLOATS) * 4;

  function describeAccelerationStructure(bvh: any, device?: any): AccelerationStructureCapability {
    const accelerationStructure = bvh?.accelerationStructure || bvh?.hardwareAccelerationStructure || null;
    const hasRayQuery = Boolean(device?.features?.has?.("ray-query") || device?.features?.has?.("ray-tracing"));
    const rayQueryReady = Boolean(accelerationStructure && hasRayQuery && accelerationStructure.ready !== false);
    return { traceBackend: rayQueryReady ? "hardware-ray-query" : "software-bvh", rayQueryReady, softwareBVHFallback: true, accelerationStructure: rayQueryReady ? accelerationStructure : null };
  }

  function pathTracerPixelLimit(limits: any): number {
    const bytes = Math.min(limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024,
      limits?.maxBufferSize ?? Infinity);
    return Math.max(0, Math.floor((bytes - PATH_QUEUE_HEADER) / PT_PIXEL_BYTES));
  }

  function pathTracerResolution(device: any, width: number, height: number): [number, number] {
    const limit = pathTracerPixelLimit(device.limits);
    const maxSide = device.limits?.maxTextureDimension2D ?? 8192;
    const scale = Math.min(1, Math.sqrt(limit / (width * height)), maxSide / width, maxSide / height);
    const w = Math.max(1, Math.min(limit, Math.floor(width * scale)));
    return [w, Math.max(1, Math.min(Math.floor(limit / w), Math.floor(height * scale)))];
  }

  function isSupported(device: any, adapter?: any): boolean {
    if (!device || typeof device.createComputePipeline !== "function" || typeof device.createBuffer !== "function") {
      return false;
    }
    const limits = (device && device.limits) || (adapter && adapter.limits) || null;
    if (pathTracerPixelLimit(limits) < 1) return false;
    if (limits) {
      if (typeof limits.maxStorageBuffersPerShaderStage === "number" && limits.maxStorageBuffersPerShaderStage < 8) {
        return false;
      }
      if (typeof limits.maxComputeInvocationsPerWorkgroup === "number" && limits.maxComputeInvocationsPerWorkgroup < 64) {
        return false;
      }
    }
    return true;
  }

  function defaultConfig(): PathTracerConfig {
    return {
      enabled: false, // Opt-in desktop path tracer
      width: 1280,
      height: 720,
      maxBounces: 4,
      samplesPerPixel: 1,
      maxFrames: 64,
      progressive: true,
      restirDI: true,
      restirGI: true,
      svgf: true,
      svgfIterations: 4,
      neuralDenoise: false,
      neuralUpscaleScale: 1.0,
      dynamicHistoryRetention: 0.25,
      diCandidates: 8,
      diSpatialNeighbors: 4,
      giSpatialNeighbors: 3,
      aperture: 0.0,
      focusDistance: 10.0,
      clampRadiance: 24.0,
    };
  }

  function normalizeConfig(input?: Partial<PathTracerConfig>): PathTracerConfig {
    const d = defaultConfig();
    const s = input || {};
    return {
      enabled: s.enabled === true,
      width: Math.max(1, (s.width ?? d.width) | 0),
      height: Math.max(1, (s.height ?? d.height) | 0),
      maxBounces: Math.max(1, Math.min(8, (s.maxBounces ?? d.maxBounces) | 0)),
      samplesPerPixel: Math.max(1, Math.min(8, (s.samplesPerPixel ?? d.samplesPerPixel) | 0)),
      maxFrames: s.maxFrames != null ? Math.max(0, s.maxFrames | 0) : d.maxFrames,
      progressive: s.progressive !== false,
      restirDI: s.restirDI !== false,
      restirGI: s.restirGI !== false,
      svgf: s.svgf !== false,
      svgfIterations: Math.max(1, Math.min(5, (s.svgfIterations ?? d.svgfIterations) | 0)),
      neuralDenoise: s.neuralDenoise === true,
      denoiseModel: typeof s.denoiseModel === "string" ? s.denoiseModel.trim() : "",
      neuralUpscaleScale: Math.max(0.5, Math.min(2.0, s.neuralUpscaleScale ?? (d.neuralUpscaleScale ?? 1.0))),
      dynamicHistoryRetention: Math.max(0, Math.min(1, s.dynamicHistoryRetention ?? d.dynamicHistoryRetention ?? 0.25)),
      diCandidates: Math.max(1, Math.min(32, (s.diCandidates ?? d.diCandidates) | 0)),
      diSpatialNeighbors: Math.max(0, Math.min(8, (s.diSpatialNeighbors ?? d.diSpatialNeighbors) | 0)),
      giSpatialNeighbors: Math.max(0, Math.min(8, (s.giSpatialNeighbors ?? d.giSpatialNeighbors) | 0)),
      aperture: Math.max(0, s.aperture ?? d.aperture),
      focusDistance: Math.max(0.1, s.focusDistance ?? d.focusDistance),
      clampRadiance: Math.max(1.0, s.clampRadiance ?? d.clampRadiance),
    };
  }

  function hashBytesHex(bytes: Uint8Array): string {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      h = Math.imul(h ^ bytes[i]!, 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  }

  function mat4Changed(a: Float32Array | null, b: ArrayLike<number> | undefined, eps = 1e-5): boolean {
    if (!b || b.length < 16) return false;
    if (!a) return true;
    for (let i = 0; i < 16; i++) {
      if (Math.abs((a[i] || 0) - (Number(b[i]) || 0)) > eps) return true;
    }
    return false;
  }

  function vec3Changed(a: number[] | null, b: ArrayLike<number> | undefined, eps = 1e-5): boolean {
    if (!b || b.length < 3) return false;
    if (!a) return true;
    for (let i = 0; i < 3; i++) {
      if (Math.abs((a[i] || 0) - (Number(b[i]) || 0)) > eps) return true;
    }
    return false;
  }

  // The lights and environment terms of a bundle, packed as SCENE_WGSL reads them.
  function packScene(bundle: any, lights?: any[], probeSH?: Float32Array | null): { data: Float32Array; count: number; hash: string } {
    const bvhApi = (window as any).__gosx_scene3d_bvh_wgpu_api;
    return bvhApi?.scene ? bvhApi.scene(bundle, lights, probeSH) : { data: new Float32Array(4), count: 0, hash: "" };
  }

  function buildBVHPrefixWGSL(mode: "indexed" | "stackless" | "both"): string {
    const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
    if (bvhApi && typeof bvhApi.buildTraversalWGSL === "function") {
      return bvhApi.buildTraversalWGSL({ group: 0, baseBinding: 0, mode });
    }
    return [
      "struct BVHHeader { nodeCount: u32, triCount: u32, materialCount: u32, rootIndex: u32, worldMin: vec4f, worldMax: vec4f };",
      "struct BVHNode { minX: f32, minY: f32, minZ: f32, meta0: u32, maxX: f32, maxY: f32, maxZ: f32, meta1: u32 };",
      "struct BVHTriangle { v0: vec3f, materialIndex: u32, e1: vec3f, objectIndex: u32, e2: vec3f, flags: u32 };",
      "struct BVHTriangleShading { n0: vec3f, u0: f32, n1: vec3f, v0: f32, n2: vec3f, u1: f32, v1: f32, u2: f32, v2: f32, area: f32 };",
      "struct BVHMaterial { baseColorOpacity: vec4f, pbrParams: vec4f, emissiveColorStrength: vec4f, coatSheen: vec4f, sheenColorAniso: vec4f, extraLobes: vec4f };",
      "struct BVHHit { t: f32, u: f32, v: f32, triIndex: u32, materialIndex: u32, objectIndex: u32, hit: u32, _pad: u32 };",
      "struct BVHSurfaceSample { normal: vec3f, geoNormal: vec3f, tangent: vec3f, bitangent: vec3f, uv: vec2f, materialIndex: u32, frontFace: u32 };",
      "@group(0) @binding(0) var<uniform> bvhHeader: BVHHeader;",
      "@group(0) @binding(1) var<storage, read> bvhNodes: array<BVHNode>;",
      "@group(0) @binding(2) var<storage, read> bvhTriIndices: array<u32>;",
      "@group(0) @binding(3) var<storage, read> bvhTriangles: array<BVHTriangle>;",
      "@group(0) @binding(4) var<storage, read> bvhShading: array<BVHTriangleShading>;",
      "@group(0) @binding(5) var<storage, read> bvhMaterials: array<BVHMaterial>;",
      "fn bvhTraceIndexedClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit { return BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u); }",
      "fn bvhTraceStacklessClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit { return BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u); }",
      "fn bvhTraceAnyHit(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> bool { return false; }",
      "fn bvhSampleSurface(hit: BVHHit, rayDir: vec3f) -> BVHSurfaceSample { return BVHSurfaceSample(vec3f(0.0,1.0,0.0), vec3f(0.0,1.0,0.0), vec3f(1.0,0.0,0.0), vec3f(0.0,0.0,1.0), vec2f(0.0), 0u, 1u); }",
    ].join("\n");
  }

  const WGSL_PT_TYPES = [
    "const PT_PI: f32 = 3.14159265;",
    "const PT_INV_PI: f32 = 0.31830989;",
    "struct PTParams {",
    "    invViewProj: mat4x4f,",
    "    viewProj: mat4x4f,",
    "    prevViewProj: mat4x4f,",
    "    cameraPos: vec4f,",      // xyz, signed frameIndex (negative rejects stale history)
    "    cameraForward: vec4f,",  // xyz, aperture
    "    cameraRight: vec4f,",    // xyz, focusDistance
    "    cameraUp: vec4f,",       // xyz, sampleCount
    "    screenMeta: vec4u,",     // width, height, maxBounces, lightCount
    "    restirMeta: vec4u,",     // diCandidates, diSpatialNeighbors, giSpatialNeighbors, bounceIdx
    "    envMeta: vec4f,",        // image light (1 map, 2 IBL), hasBackdrop, envIntensity, envRotation
    "    clampMeta: vec4f,",      // -, -, -, clampRadiance
    "    filterMeta: vec4f,",     // -, -, -, atrousStep
    "    dynamicMeta: vec4f,",    // historyRetention [0..1], bitcast<f32>(dirtyInstanceMask), bitcast<f32>(dynamicFlags), f32(dirtyEpoch)
    "};",
    "struct PTGBuffer {",
    "    worldPosDepth: vec4f,",  // xyz, linearDepth (0 = sky)
    "    normalRough: vec4f,",    // xyz, roughness
    "    albedoMetal: vec4f,",    // rgb, metalness
    "    motionMat: vec4f,",      // mv.xy, bitcast<f32>(matIdx), transmission
    "    aniso: vec4f,",          // anisotropy direction, strength
    "};",
    "struct PTPathState {",
    "    originT: vec4f,",
    "    dirBounce: vec4f,",       // xyz, f32(bounce)
    "    throughputFlags: vec4f,", // rgb, f32(active)
    "    pixelSeed: vec4u,",       // pixelX, pixelY, rngState, bouncedSpec
    "    hitNormalMat: vec4f,",    // xyz, bitcast<f32>(materialIndex) of last hit surface
    "};",
    "struct PTReadQueue { count: u32, paths: array<PTPathState> };",
    "struct PTWriteQueue { count: atomic<u32>, paths: array<PTPathState> };",
    "struct PTQueueCounters {",
    "    activeCount: atomic<u32>,",
    "    nextCount: atomic<u32>,",
    "    bounceIdx: u32,",
    "    _pad: u32,",
    "};",
    "struct PTDIReservoir {",
    "    lightPosIdx: vec4f,", // xyz, bitcast<f32>(lightIdx)
    "    weightMeta: vec4f,",  // wSum, W, f32(M), targetPdf
    "};",
    "struct PTGIReservoir {",
    "    samplePos: vec4f,",    // xyz, valid
    "    sampleNormal: vec4f,", // xyz, targetPdf
    "    radianceW: vec4f,",    // rgb, W
    "    weightMeta: vec4f,",   // wSum, M, pathDepth, reserved
    "};",
    "fn ptHash(v: u32) -> u32 {",
    "    var x = v;",
    "    x = (x ^ 61u) ^ (x >> 16u);",
    "    x = x + (x << 3u);",
    "    x = x ^ (x >> 4u);",
    "    x = x * 0x27d4eb2du;",
    "    x = x ^ (x >> 15u);",
    "    return x;",
    "}",
    "fn ptRand(state: ptr<function, u32>) -> f32 {",
    "    *state = *state * 747796405u + 2891336453u;",
    "    let word = ((*state >> ((*state >> 28u) + 4u)) ^ *state) * 277803737u;",
    "    let res = (word >> 22u) ^ word;",
    "    return f32(res) / 4294967296.0;",
    "}",
    "fn ptLuminance(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }",
    "fn ptClampRad(c: vec3f, maxLum: f32) -> vec3f {",
    "    let lum = ptLuminance(c);",
    "    if (lum > maxLum) { return c * (maxLum / max(lum, 1e-6)); }",
    "    return c;",
    "}",
  ].join("\n");

  const WGSL_PT_BSDF = [
    "struct PTBSDFSample {",
    "    dir: vec3f,",
    "    pdf: f32,",
    "    weight: vec3f,",
    "    isDelta: u32,",
    "};",
    "fn ptDistGGX(N: vec3f, H: vec3f, rough: f32) -> f32 {",
    "    let a = rough * rough;",
    "    let a2 = a * a;",
    "    let NoH = max(dot(N, H), 0.0);",
    "    let denom = NoH * NoH * (a2 - 1.0) + 1.0;",
    "    return a2 / max(PT_PI * denom * denom, 1e-7);",
    "}",
    "fn ptGeomSchlick(NoV: f32, rough: f32) -> f32 {",
    "    let a = rough * rough;",
    "    let a2 = a * a;",
    "    return (2.0 * NoV) / max(NoV + sqrt(a2 + (1.0 - a2) * NoV * NoV), 1e-5);",
    "}",
    "fn ptGeomSmith(NoV: f32, NoL: f32, rough: f32) -> f32 {",
    "    return ptGeomSchlick(NoV, rough) * ptGeomSchlick(NoL, rough);",
    "}",
    "fn ptFresnelSchlick(cosTheta: f32, F0: vec3f) -> vec3f {",
    "    return F0 + (vec3f(1.0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);",
    "}",
    "fn ptSheenLambda(x: f32, alphaG: f32) -> f32 {",
    "    let w = (1.0 - alphaG) * (1.0 - alphaG);",
    "    let a = mix(21.5473, 25.3245, w);",
    "    let b = mix(3.82987, 3.32435, w);",
    "    let c = mix(0.19823, 0.16801, w);",
    "    let d = mix(-1.97760, -1.27393, w);",
    "    let e = mix(-4.32054, -4.85967, w);",
    "    let lx = a / (1.0 + b * pow(max(x, 0.0001), c)) + d * x + e;",
    "    let lhalf = a / (1.0 + b * pow(0.5, c)) + d * 0.5 + e;",
    "    let l1mx = a / (1.0 + b * pow(max(1.0 - x, 0.0001), c)) + d * (1.0 - x) + e;",
    "    return select(exp(2.0 * lhalf - l1mx), exp(lx), x < 0.5);",
    "}",
    "fn ptHalfVector(N: vec3f, V: vec3f, L: vec3f) -> vec3f {",
    "    let vl = V + L; let len = length(vl);",
    "    return select(N, vl / max(len, 1e-5), len > 1e-5);",
    "}",
    "fn ptSheenLobe(N: vec3f, V: vec3f, L: vec3f, sheenCol: vec3f, sheenRough: f32) -> vec3f {",
    "    let r = clamp(sheenRough, 0.07, 1.0);",
    "    let alphaG = r * r;",
    "    let H = ptHalfVector(N, V, L);",
    "    let NoH = clamp(dot(N, H), 0.0, 1.0);",
    "    let NoV = max(dot(N, V), 0.0001);",
    "    let NoL = max(dot(N, L), 0.0001);",
    "    let sin2h = max(1.0 - NoH * NoH, 0.0078125);",
    "    let D = (2.0 + 1.0 / alphaG) * pow(sin2h, 0.5 / alphaG) / (2.0 * PT_PI);",
    "    let vis = 1.0 / ((1.0 + ptSheenLambda(NoV, alphaG) + ptSheenLambda(NoL, alphaG)) * max(4.0 * NoV * NoL, 0.0001));",
    "    return sheenCol * (D * vis);",
    "}",
    // The anisotropy of the surface being shaded: direction and strength.
    "var<private> ptAniso: vec4f;",
    "fn ptAnisoGGX(N: vec3f, V: vec3f, L: vec3f, H: vec3f, rough: f32) -> f32 {",
    "    let T = normalize(ptAniso.xyz - N * dot(N, ptAniso.xyz)); let B = cross(N, T);",
    "    let a = rough * rough; let s = clamp(ptAniso.w, 0.0, 1.0);",
    "    let at = max(mix(a, 1.0, s * s), 0.0016); let ab = max(a, 0.0016);",
    "    let q = vec3f(dot(T, H) / at, dot(B, H) / ab, max(dot(N, H), 0.0));",
    "    let q2 = max(dot(q, q), 1e-6);",
    "    let NoV = max(dot(N, V), 0.0001); let NoL = max(dot(N, L), 0.0001);",
    "    let lambdaV = NoL * length(vec3f(at * dot(T, V), ab * dot(B, V), NoV));",
    "    let lambdaL = NoV * length(vec3f(at * dot(T, L), ab * dot(B, L), NoL));",
    "    return 0.5 / max(lambdaV + lambdaL, 0.00001) / (PT_PI * at * ab * q2 * q2);",
    "}",
    "fn ptEvalBSDF(mat: BVHMaterial, N: vec3f, V: vec3f, L: vec3f) -> vec3f {",
    "    let NoV = max(dot(N, V), 1e-4);",
    "    let NoL = max(dot(N, L), 0.0);",
    "    if (NoL <= 0.0) { return vec3f(0.0); }",
    "    let albedo = mat.baseColorOpacity.rgb;",
    "    let rough = clamp(mat.pbrParams.x, 0.04, 1.0);",
    "    let metal = clamp(mat.pbrParams.y, 0.0, 1.0);",
    "    let ior = max(mat.pbrParams.z, 1.0);",
    "    let trans = clamp(mat.pbrParams.w, 0.0, 1.0);",
    "    let f0Dielectric = pow((ior - 1.0) / (ior + 1.0), 2.0) * mat.extraLobes.w;",
    "    let F0 = mix(vec3f(f0Dielectric), albedo, metal);",
    "    let H = ptHalfVector(N, V, L);",
    "    let VoH = clamp(dot(V, H), 0.0, 1.0);",
    "    let F = ptFresnelSchlick(VoH, F0);",
    "    let D = ptDistGGX(N, H, rough);",
    "    let G = ptGeomSmith(NoV, NoL, rough);",
    "    var spec = (D * G * F) / max(4.0 * NoV * NoL, 1e-4);",
    "    if (ptAniso.w > 0.0001) { spec = ptAnisoGGX(N, V, L, H, rough) * F; }",
    "    let kD = (vec3f(1.0) - F) * (1.0 - metal) * (1.0 - trans);",
    "    var brdf = kD * albedo * PT_INV_PI + spec;",
    "    let sheenCol = mat.sheenColorAniso.rgb;",
    "    if (max(sheenCol.x, max(sheenCol.y, sheenCol.z)) > 0.0001) {",
    "        brdf += ptSheenLobe(N, V, L, sheenCol, mat.coatSheen.w);",
    "    }",
    "    let coat = mat.coatSheen.x;",
    "    if (coat > 0.001) {",
    "        let coatRough = clamp(mat.coatSheen.y, 0.04, 1.0);",
    "        let Fc = (0.04 + 0.96 * pow(1.0 - VoH, 5.0)) * coat;",
    "        let coatSpec = ptDistGGX(N, H, coatRough) * ptGeomSmith(NoV, NoL, coatRough) * Fc / max(4.0 * NoV * NoL, 1e-4);",
    "        brdf = brdf * (1.0 - Fc) + vec3f(coatSpec);",
    "    }",
    "    return brdf * NoL;",
    "}",
    "fn ptSampleCosine(N: vec3f, u1: f32, u2: f32) -> vec3f {",
    "    let r = sqrt(u1);",
    "    let phi = 2.0 * PT_PI * u2;",
    "    let x = r * cos(phi);",
    "    let y = r * sin(phi);",
    "    let z = sqrt(max(0.0, 1.0 - u1));",
    "    let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(N.z) < 0.999);",
    "    let T = normalize(cross(up, N));",
    "    let B = cross(N, T);",
    "    return normalize(T * x + B * y + N * z);",
    "}",
    "fn ptSampleGGXHalf(N: vec3f, rough: f32, u1: f32, u2: f32) -> vec3f {",
    "    let a = rough * rough;",
    "    let phi = 2.0 * PT_PI * u1;",
    "    let cosTheta = sqrt(clamp((1.0 - u2) / max(1.0 + (a * a - 1.0) * u2, 1e-6), 0.0, 1.0));",
    "    let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));",
    "    let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(N.z) < 0.999);",
    "    let T = normalize(cross(up, N));",
    "    let B = cross(N, T);",
    "    return normalize(T * (sinTheta * cos(phi)) + B * (sinTheta * sin(phi)) + N * cosTheta);",
    "}",
    "fn ptSampleBSDF(mat: BVHMaterial, N: vec3f, V: vec3f, frontFace: u32, rng: ptr<function, u32>) -> PTBSDFSample {",
    "    let rough = clamp(mat.pbrParams.x, 0.04, 1.0);",
    "    let metal = clamp(mat.pbrParams.y, 0.0, 1.0);",
    "    let ior = max(mat.pbrParams.z, 1.0);",
    "    let trans = clamp(mat.pbrParams.w, 0.0, 1.0);",
    "    let albedo = mat.baseColorOpacity.rgb;",
    "    let u0 = ptRand(rng);",
    "    let u1 = ptRand(rng);",
    "    let u2 = ptRand(rng);",
    "    let pTrans = trans * (1.0 - metal);",
    "    if (pTrans > 0.0 && u0 < pTrans) {",
    "        let eta = select(ior, 1.0 / ior, frontFace != 0u);",
    "        let H = ptSampleGGXHalf(N, rough, u1, u2);",
    "        let cosI = clamp(dot(V, H), 0.0, 1.0);",
    "        let r0s = (1.0 - eta) / (1.0 + eta); let r0 = r0s * r0s;",
    "        let f1 = 1.0 - cosI; let f2 = f1 * f1; let fres = r0 + (1.0 - r0) * f2 * f2 * f1;",
    "        let sin2T = eta * eta * max(0.0, 1.0 - cosI * cosI);",
    "        if (sin2T > 1.0 || ptRand(rng) < fres) {",
    "            let R = reflect(-V, H);",
    "            return PTBSDFSample(R, pTrans, vec3f(1.0) / pTrans, 1u);",
    "        }",
    "        let refr = normalize(refract(-V, H, eta));",
    "        return PTBSDFSample(refr, pTrans, albedo / pTrans, 1u);",
    "    }",
    "    let uRemain = (u0 - pTrans) / max(1.0 - pTrans, 1e-6);",
    "    let specProb = clamp(mix(0.25, 0.9, metal) + mat.coatSheen.x * 0.15, 0.1, 0.95);",
    "    let pSpec = (1.0 - pTrans) * specProb;",
    "    let pDiff = 1.0 - pTrans - pSpec;",
    "    if (uRemain < pSpec / max(1.0 - pTrans, 1e-6)) {",
    "        let H = ptSampleGGXHalf(N, rough, u1, u2);",
    "        let L = reflect(-V, H);",
    "        let NoL = dot(N, L);",
    "        if (NoL <= 0.0) { return PTBSDFSample(N, 1.0, vec3f(0.0), 0u); }",
    "        let NoV = max(dot(N, V), 1e-4);",
    "        let NoH = max(dot(N, H), 1e-4);",
    "        let VoH = max(dot(V, H), 1e-4);",
    "        let iorS = (ior - 1.0) / (ior + 1.0); let f0Dielectric = iorS * iorS * mat.extraLobes.w;",
    "        let F0 = mix(vec3f(f0Dielectric), albedo, metal);",
    "        let F = ptFresnelSchlick(VoH, F0);",
    "        let G = ptGeomSmith(NoV, NoL, rough);",
    "        let w = (F * G * VoH) / max(NoV * NoH * pSpec, 1e-4);",
    "        return PTBSDFSample(L, pSpec, w, 0u);",
    "    }",
    "    let L = ptSampleCosine(N, u1, u2);",
    "    let iorS = (ior - 1.0) / (ior + 1.0); let f0Dielectric = iorS * iorS * mat.extraLobes.w;",
    "    let F0 = mix(vec3f(f0Dielectric), albedo, metal);",
    "    let F = ptFresnelSchlick(max(dot(N, V), 0.0), F0);",
    "    let w = albedo * (vec3f(1.0) - F) * (1.0 - metal) / max(pDiff, 1e-4);",
    "    return PTBSDFSample(L, pDiff, w, 0u);",
    "}",
  ].join("\n");

  // The lights and environment uniform, at the binding a pass gives it.
  const tracedWGSL = (binding: number): string => ((window as any).__gosx_scene3d_bvh_wgpu_api?.SCENE_WGSL || "") +
    `\n@group(1) @binding(${binding}) var<uniform> traced: GosxTraced;`;

  const WGSL_PT_ANISO_FRAME = [
    "fn ptAnisoFrame(mat: BVHMaterial, surf: BVHSurfaceSample) -> vec4f {",
    "    let turn = floor(mat.sheenColorAniso.w / 4.0 + 0.5);",
    "    let strength = mat.sheenColorAniso.w - 4.0 * turn;",
    "    if (abs(strength) < 0.0001) { return vec4f(0.0); }",
    "    let angle = turn / 1024.0 * 6.2831853 + select(0.0, 1.5707963, strength < 0.0);",
    "    return vec4f(surf.tangent * cos(angle) + surf.bitangent * sin(angle), abs(strength));",
    "}",
  ].join("\n");

  const WGSL_PT_RAYGEN_PRIMARY = [
    buildBVHPrefixWGSL("indexed"),
    WGSL_PT_TYPES,
    WGSL_PT_ANISO_FRAME,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(1) var<storage, read_write> gbuffer: array<PTGBuffer>;",
    "@group(1) @binding(2) var<storage, read_write> pathQueueA: PTWriteQueue;",
    "@group(1) @binding(3) var<storage, read_write> giRes: array<PTGIReservoir>;",
    "@group(1) @binding(4) var directTex: texture_storage_2d<rgba16float, write>;",
    "@group(1) @binding(5) var indirectTex: texture_storage_2d<rgba16float, write>;",
    tracedWGSL(6),
    "@group(1) @binding(7) var backdropTex: texture_2d<f32>;",
    "@compute @workgroup_size(8, 8, 1) fn ptRaygen(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 71993u + 17u + ptParams.restirMeta.w * 2654435761u));",
    "    let jx = ptRand(&rng) - 0.5;",
    "    let jy = ptRand(&rng) - 0.5;",
    "    let uv = (vec2f(gid.xy) + 0.5 + vec2f(jx, jy)) / vec2f(f32(w), f32(h));",
    "    let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);",
    "    let nearClip = ptParams.invViewProj * vec4f(ndc, 0.0, 1.0);",
    "    let farClip = ptParams.invViewProj * vec4f(ndc, 1.0, 1.0);",
    "    let nearP = nearClip.xyz / max(abs(nearClip.w), 1e-5) * sign(nearClip.w);",
    "    let farP = farClip.xyz / max(abs(farClip.w), 1e-5) * sign(farClip.w);",
    "    var rayOrigin = ptParams.cameraPos.xyz;",
    "    var rayDir = normalize(farP - nearP);",
    "    let aperture = ptParams.cameraForward.w;",
    "    if (aperture > 0.0001) {",
    "        let rA = sqrt(ptRand(&rng)) * aperture;",
    "        let theta = 2.0 * PT_PI * ptRand(&rng);",
    "        let lensOffset = ptParams.cameraRight.xyz * (rA * cos(theta)) + ptParams.cameraUp.xyz * (rA * sin(theta));",
    "        let focusP = rayOrigin + rayDir * ptParams.cameraRight.w;",
    "        rayOrigin += lensOffset;",
    "        rayDir = normalize(focusP - rayOrigin);",
    "    }",
    "    let hit = bvhTraceIndexedClosest(rayOrigin, rayDir, 0.001, 1e6);",
    "    if (hit.hit == 0u) {",
    "        gbuffer[pxIdx] = PTGBuffer(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));",
    "        var behind = gosxTracedAmbient(rayDir) + gosxTracedEnvironment(rayDir);",
    "        if (ptParams.envMeta.y > 0.5) { behind = textureLoad(backdropTex, vec2i(clamp(uv, vec2f(0.0), vec2f(0.999)) * vec2f(textureDimensions(backdropTex))), 0).rgb; }",
    "        textureStore(directTex, vec2i(gid.xy), vec4f(behind, 1.0));",
    "        textureStore(indirectTex, vec2i(gid.xy), vec4f(0.0));",
    "        giRes[pxIdx] = PTGIReservoir();",
    "        return;",
    "    }",
    "    let surf = bvhSampleSurface(hit, rayDir);",
    "    let mat = bvhMaterials[surf.materialIndex];",
    "    let worldP = rayOrigin + rayDir * hit.t;",
    "    let prevClip = ptParams.prevViewProj * vec4f(worldP, 1.0);",
    "    var mv = vec2f(0.0);",
    "    if (abs(prevClip.w) > 1e-5) {",
    "        let prevNDC = prevClip.xy / prevClip.w;",
    "        let prevUV = vec2f(prevNDC.x * 0.5 + 0.5, 0.5 - prevNDC.y * 0.5);",
    "        mv = uv - prevUV;",
    "    }",
    "    gbuffer[pxIdx] = PTGBuffer(",
    "        vec4f(worldP, hit.t),",
    "        vec4f(surf.normal, mat.pbrParams.x),",
    "        vec4f(mat.baseColorOpacity.rgb, mat.pbrParams.y),",
    "        vec4f(mv, bitcast<f32>(surf.materialIndex), mat.pbrParams.w),",
    "        ptAnisoFrame(mat, surf)",
    "    );",
    "    let emis = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
    "    textureStore(directTex, vec2i(gid.xy), vec4f(emis, 1.0));",
    "    giRes[pxIdx] = PTGIReservoir(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0, 0.0, 0.0, bitcast<f32>(hit.objectIndex)));",
    "    let slot = atomicAdd(&pathQueueA.count, 1u);",
    "    pathQueueA.paths[slot] = PTPathState(",
    "        vec4f(worldP + surf.normal * 0.002, hit.t),",
    "        vec4f(rayDir, 0.0),",
    "        vec4f(1.0, 1.0, 1.0, f32(surf.frontFace)),",
    "        vec4u(gid.x, gid.y, rng, 0u),",
    "        vec4f(surf.normal, bitcast<f32>(surf.materialIndex))",
    "    );",
    "}",
  ].join("\n");

  const WGSL_PT_EVAL_LIGHT_CANDIDATE = [
    "fn ptEvalLightCandidate(lightIdx: u32, u: vec2f, P: vec3f, N: vec3f, V: vec3f, mat: BVHMaterial) -> vec4f {",
    "    if (lightIdx >= traced.count.x) { return vec4f(0.0); }",
    "    let s = gosxTracedSample(lightIdx, P, u);",
    "    let contrib = ptEvalBSDF(mat, N, V, s.L) * s.radiance;",
    "    return vec4f(contrib, ptLuminance(contrib));",
    "}",
  ].join("\n");

  const WGSL_PT_RESTIR_DI_INITIAL = [
    buildBVHPrefixWGSL("stackless"),
    WGSL_PT_TYPES,
    WGSL_PT_BSDF,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    tracedWGSL(2),
    "@group(1) @binding(3) var<storage, read_write> diResOut: array<PTDIReservoir>;",
    WGSL_PT_EVAL_LIGHT_CANDIDATE,
    "@compute @workgroup_size(8, 8, 1) fn ptRestirDIInitial(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    ptAniso = gb.aniso;",
    "    if (gb.worldPosDepth.w <= 0.0) {",
    "        diResOut[pxIdx] = PTDIReservoir(vec4f(0.0), vec4f(0.0));",
    "        return;",
    "    }",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 19349663u + 101u + ptParams.restirMeta.w * 83492791u));",
    "    let P = gb.worldPosDepth.xyz;",
    "    let N = normalize(gb.normalRough.xyz);",
    "    let V = normalize(ptParams.cameraPos.xyz - P);",
    "    let matIdx = bitcast<u32>(gb.motionMat.z);",
    "    let mat = bvhMaterials[matIdx];",
    "    let lightCount = max(ptParams.screenMeta.w, 1u);",
    "    let candidates = max(ptParams.restirMeta.x, 1u);",
    "    var wSum = 0.0;",
    "    var selIdx = 0u;",
    "    var selPdf = 0.0;",
    "    var selU = vec2f(0.0);",
    "    var selM = 0u;",
    "    for (var c = 0u; c < candidates; c += 1u) {",
    "        let candIdx = min(u32(ptRand(&rng) * f32(lightCount)), lightCount - 1u);",
    "        let u = vec2f(ptRand(&rng), ptRand(&rng));",
    "        let eval = ptEvalLightCandidate(candIdx, u, P, N, V, mat);",
    "        let pHat = eval.w;",
    "        let wi = pHat * f32(lightCount);",
    "        wSum += wi;",
    "        selM += 1u;",
    "        if (ptRand(&rng) * max(wSum, 1e-8) < wi) {",
    "            selIdx = candIdx;",
    "            selPdf = pHat;",
    "            selU = u;",
    "        }",
    "    }",
    "    var W = select(0.0, wSum / max(f32(selM) * selPdf, 1e-6), selPdf > 1e-6);",
    "    if (W > 0.0) {",
    "        let s = gosxTracedSample(selIdx, P, selU);",
    "        if (bvhTraceAnyHit(P + N * 0.005, s.L, 0.001, s.dist - 0.01)) { W = 0.0; }",
    "    }",
    "    diResOut[pxIdx] = PTDIReservoir(vec4f(selU, 0.0, bitcast<f32>(selIdx)), vec4f(wSum, W, f32(selM), selPdf));",
    "}",
  ].join("\n");

  const WGSL_PT_RESTIR_DI_TEMPORAL = [
    // This pass traces no ray, so it declares only the BVH's materials. All five
    // BVH buffers would take it past the default limit of 8 storage buffers.
    (window as any).__gosx_scene3d_bvh_wgpu_api?.WGSL_BVH_STRUCTS || "",
    "@group(0) @binding(5) var<storage, read> bvhMaterials: array<BVHMaterial>;",
    WGSL_PT_TYPES,
    WGSL_PT_BSDF,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    tracedWGSL(2),
    "@group(1) @binding(3) var<storage, read> curRes: array<PTDIReservoir>;",
    "@group(1) @binding(4) var<storage, read> prevRes: array<PTDIReservoir>;",
    "@group(1) @binding(5) var<storage, read_write> outRes: array<PTDIReservoir>;",
    WGSL_PT_EVAL_LIGHT_CANDIDATE,
    "@compute @workgroup_size(8, 8, 1) fn ptRestirDITemporal(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    ptAniso = gb.aniso;",
    "    let cur = curRes[pxIdx];",
    "    let dynMask = bitcast<u32>(ptParams.dynamicMeta.y);",
    "    let dynFlags = bitcast<u32>(ptParams.dynamicMeta.z);",
    "    let dynRetention = clamp(ptParams.dynamicMeta.x, 0.0, 1.0);",
    "    let dynFullReset = (dynFlags & 1u) != 0u || (dynMask != 0u && dynRetention <= 0.001);",
    "    if (gb.worldPosDepth.w <= 0.0 || ptParams.cameraPos.w < 0.5 || dynFullReset) {",
    "        outRes[pxIdx] = cur;",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(f32(w), f32(h));",
    "    let prevUV = uv - gb.motionMat.xy;",
    "    if (any(prevUV < vec2f(0.0)) || any(prevUV >= vec2f(1.0))) {",
    "        outRes[pxIdx] = cur;",
    "        return;",
    "    }",
    "    let prevPx = clamp(vec2i(prevUV * vec2f(f32(w), f32(h))), vec2i(0), vec2i(i32(w) - 1, i32(h) - 1));",
    "    let prevGb = gbuffer[u32(prevPx.y) * w + u32(prevPx.x)];",
    "    if (prevGb.worldPosDepth.w <= 0.0 || abs(prevGb.worldPosDepth.w - gb.worldPosDepth.w) / max(gb.worldPosDepth.w, 0.1) > 0.1 || dot(normalize(prevGb.normalRough.xyz), normalize(gb.normalRough.xyz)) < 0.9) {",
    "        outRes[pxIdx] = cur;",
    "        return;",
    "    }",
    "    let prev = prevRes[u32(prevPx.y) * w + u32(prevPx.x)];",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 83492791u + 313u));",
    "    var wSum = cur.weightMeta.w * cur.weightMeta.y * cur.weightMeta.z;",
    "    var selIdx = bitcast<u32>(cur.lightPosIdx.w);",
    "    var selPdf = cur.weightMeta.w;",
    "    var selU = cur.lightPosIdx.xy;",
    "    let prevM = min(prev.weightMeta.z, cur.weightMeta.z * 20.0) * select(1.0, dynRetention, dynMask != 0u && (dynFlags & 2u) != 0u);",
    "    let prevEval = ptEvalLightCandidate(bitcast<u32>(prev.lightPosIdx.w), prev.lightPosIdx.xy, gb.worldPosDepth.xyz, normalize(gb.normalRough.xyz), normalize(ptParams.cameraPos.xyz - gb.worldPosDepth.xyz), bvhMaterials[bitcast<u32>(gb.motionMat.z)]);",
    "    let wiPrev = prevEval.w * prev.weightMeta.y * prevM;",
    "    wSum += wiPrev;",
    "    let totalM = cur.weightMeta.z + prevM;",
    "    if (ptRand(&rng) * max(wSum, 1e-8) < wiPrev) {",
    "        selIdx = bitcast<u32>(prev.lightPosIdx.w);",
    "        selPdf = prevEval.w;",
    "        selU = prev.lightPosIdx.xy;",
    "    }",
    "    let outW = select(0.0, wSum / max(totalM * selPdf, 1e-6), selPdf > 1e-6);",
    "    outRes[pxIdx] = PTDIReservoir(vec4f(selU, 0.0, bitcast<f32>(selIdx)), vec4f(wSum, outW, totalM, selPdf));",
    "}",
  ].join("\n");

  const WGSL_PT_RESTIR_DI_SPATIAL = [
    buildBVHPrefixWGSL("stackless"),
    WGSL_PT_TYPES,
    WGSL_PT_BSDF,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    tracedWGSL(2),
    "@group(1) @binding(3) var<storage, read> inRes: array<PTDIReservoir>;",
    "@group(1) @binding(4) var<storage, read_write> outRes: array<PTDIReservoir>;",
    "@group(1) @binding(5) var directTex: texture_storage_2d<rgba16float, write>;",
    WGSL_PT_EVAL_LIGHT_CANDIDATE,
    "@compute @workgroup_size(8, 8, 1) fn ptRestirDISpatial(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    ptAniso = gb.aniso;",
    "    if (gb.worldPosDepth.w <= 0.0) {",
    "        outRes[pxIdx] = inRes[pxIdx];",
    "        return;",
    "    }",
    "    let center = inRes[pxIdx];",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 2971215073u + 997u));",
    "    let P = gb.worldPosDepth.xyz;",
    "    let N = normalize(gb.normalRough.xyz);",
    "    let V = normalize(ptParams.cameraPos.xyz - P);",
    "    let matIdx = bitcast<u32>(gb.motionMat.z);",
    "    let mat = bvhMaterials[matIdx];",
    "    var wSum = center.weightMeta.w * center.weightMeta.y * center.weightMeta.z;",
    "    var selIdx = bitcast<u32>(center.lightPosIdx.w);",
    "    var selPdf = center.weightMeta.w;",
    "    var selU = center.lightPosIdx.xy;",
    "    var totalM = center.weightMeta.z;",
    "    let neighbors = ptParams.restirMeta.y;",
    "    for (var k = 0u; k < neighbors; k += 1u) {",
    "        let ang = 2.0 * PT_PI * ptRand(&rng);",
    "        let rad = (1.0 + ptRand(&rng) * 15.0);",
    "        let nPx = clamp(vec2i(gid.xy) + vec2i(i32(cos(ang) * rad), i32(sin(ang) * rad)), vec2i(0), vec2i(i32(w) - 1, i32(h) - 1));",
    "        let nIdx = u32(nPx.y) * w + u32(nPx.x);",
    "        let ngb = gbuffer[nIdx];",
    "        if (ngb.worldPosDepth.w <= 0.0 || dot(normalize(ngb.normalRough.xyz), N) < 0.9) { continue; }",
    "        if (abs(ngb.worldPosDepth.w - gb.worldPosDepth.w) / max(gb.worldPosDepth.w, 0.1) > 0.1) { continue; }",
    "        let nr = inRes[nIdx];",
    "        let nrEval = ptEvalLightCandidate(bitcast<u32>(nr.lightPosIdx.w), nr.lightPosIdx.xy, P, N, normalize(ptParams.cameraPos.xyz - P), mat);",
    "        let wi = nrEval.w * nr.weightMeta.y * nr.weightMeta.z;",
    "        wSum += wi;",
    "        totalM += nr.weightMeta.z;",
    "        if (ptRand(&rng) * max(wSum, 1e-8) < wi) {",
    "            selIdx = bitcast<u32>(nr.lightPosIdx.w);",
    "            selPdf = nrEval.w;",
    "            selU = nr.lightPosIdx.xy;",
    "        }",
    "    }",
    "    let outW = select(0.0, wSum / max(totalM * selPdf, 1e-6), selPdf > 1e-6);",
    "    outRes[pxIdx] = PTDIReservoir(vec4f(selU, 0.0, bitcast<f32>(selIdx)), vec4f(wSum, outW, totalM, selPdf));",
    "    var direct = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
    "    if (outW > 0.0) {",
    "        let s = gosxTracedSample(selIdx, P, selU);",
    "        if (!bvhTraceAnyHit(P + N * 0.005, s.L, 0.001, s.dist - 0.01)) {",
    "            direct += ptEvalBSDF(mat, N, V, s.L) * s.radiance * outW;",
    "        }",
    "    }",
    "    textureStore(directTex, vec2i(gid.xy), vec4f(ptClampRad(direct, ptParams.clampMeta.w), 1.0));",
    "}",
  ].join("\n");

  const WGSL_PT_PREPARE_INDIRECT = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<storage, read> inHeader: array<u32, 4>;",
    "@group(0) @binding(1) var<storage, read_write> indirectBuf: array<u32, 4>;",
    "@group(0) @binding(2) var<storage, read_write> outHeader: array<u32, 4>;",
    "@compute @workgroup_size(1, 1, 1) fn ptPrepareIndirect() {",
    "    let groups = (inHeader[0] + 63u) / 64u;",
    "    indirectBuf[0] = min(groups, 65535u);",
    "    indirectBuf[1] = max(1u, (groups + 65534u) / 65535u);",
    "    indirectBuf[2] = 1u;",
    "    indirectBuf[3] = inHeader[0];",
    "    outHeader[0] = 0u;",
    "}",
  ].join("\n");

  // Compatibility source for callers using the original two-counter ABI.
  // The controller now swaps queues with their counts in the same allocation.
  const WGSL_PT_PROMOTE_QUEUE = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<storage, read_write> counters: PTQueueCounters;",
    "@compute @workgroup_size(1, 1, 1) fn ptPromoteQueue() {",
    "    let nextN = atomicLoad(&counters.nextCount);",
    "    atomicStore(&counters.activeCount, nextN);",
    "    atomicStore(&counters.nextCount, 0u);",
    "}",
  ].join("\n");

  const WGSL_PT_WAVEFRONT_EXTEND = [
    buildBVHPrefixWGSL("stackless"),
    WGSL_PT_TYPES,
    WGSL_PT_BSDF,
    WGSL_PT_ANISO_FRAME,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(2) var<storage, read> pathQueueIn: PTReadQueue;",
    "@group(1) @binding(3) var<storage, read_write> pathQueueOut: PTWriteQueue;",
    "@group(1) @binding(5) var<storage, read_write> giRes: array<PTGIReservoir>;",
    "@group(1) @binding(6) var indirectTex: texture_storage_2d<rgba16float, write>;",
    tracedWGSL(1),
    "@group(1) @binding(4) var imageSampler: sampler;",
    "@group(1) @binding(7) var envMapTex: texture_2d<f32>;",
    "@group(1) @binding(8) var iblTex: texture_cube_array<f32>;",
    // The image light replaces the environment colours, as in the forward pass.
    "fn ptEnvironment(dir: vec3f) -> vec3f {",
    "    var env = gosxTracedEnvironment(dir);",
    "    if (ptParams.envMeta.x > 0.5) {",
    "        let c = cos(ptParams.envMeta.w); let s = sin(ptParams.envMeta.w);",
    "        let d = normalize(vec3f(dir.x * c + dir.z * s, dir.y, -dir.x * s + dir.z * c));",
    "        let uv = vec2f(atan2(d.z, d.x) / (2.0 * PT_PI) + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PT_PI);",
    "        if (ptParams.envMeta.x > 1.5) { env = textureSampleLevel(iblTex, imageSampler, d, 0, 0.0).rgb; }",
    "        else { env = textureSampleLevel(envMapTex, imageSampler, uv, 0.0).rgb; }",
    "        env *= ptParams.envMeta.z;",
    "    }",
    "    return gosxTracedAmbient(dir) + env;",
    "}",
    "@compute @workgroup_size(64, 1, 1) fn ptWavefrontExtend(@builtin(global_invocation_id) gid: vec3u) {",
    "    let pathIndex = gid.y * (65535u * 64u) + gid.x;",
    "    if (pathIndex >= pathQueueIn.count) { return; }",
    "    let state = pathQueueIn.paths[pathIndex];",
    "    let w = ptParams.screenMeta.x;",
    "    let pxIdx = state.pixelSeed.y * w + state.pixelSeed.x;",
    "    var rng = state.pixelSeed.z;",
    "    let bounce = u32(state.dirBounce.w);",
    "    let prevPos = state.originT.xyz;",
    "    var prevNormal = normalize(state.hitNormalMat.xyz);",
    "    var matIdx = bitcast<u32>(state.hitNormalMat.w);",
    "    let V = -normalize(state.dirBounce.xyz);",
    "    let mat = bvhMaterials[matIdx];",
    "    let samp = ptSampleBSDF(mat, prevNormal, V, u32(state.throughputFlags.w), &rng);",
    "    let nextThroughput = state.throughputFlags.rgb * samp.weight;",
    "    if (ptLuminance(nextThroughput) < 1e-4) {",
    "        if (bounce == 0u) {",
    "            let objMeta = giRes[pxIdx].weightMeta.w;",
    "            giRes[pxIdx] = PTGIReservoir(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0, 0.0, 0.0, objMeta));",
    "            textureStore(indirectTex, vec2i(state.pixelSeed.xy), vec4f(0.0));",
    "        }",
    "        return;",
    "    }",
    "    let hit = bvhTraceStacklessClosest(prevPos, samp.dir, 0.002, 1e6);",
    "    if (hit.hit == 0u) {",
    "        let skyRad = ptClampRad(nextThroughput * ptEnvironment(samp.dir), ptParams.clampMeta.w);",
    "        let skyLum = ptLuminance(skyRad);",
    "        let curSkyRes = giRes[pxIdx];",
    "        let prevSky = select(curSkyRes.radianceW.rgb, vec3f(0.0), bounce == 0u);",
    "        let accumulated = ptClampRad(prevSky + skyRad, ptParams.clampMeta.w);",
    "        giRes[pxIdx] = PTGIReservoir(select(curSkyRes.samplePos, vec4f(prevPos + samp.dir * 100.0, 1.0), bounce == 0u), select(curSkyRes.sampleNormal, vec4f(-samp.dir, skyLum), bounce == 0u), vec4f(accumulated, select(curSkyRes.radianceW.w, 1.0, bounce == 0u)), select(curSkyRes.weightMeta, vec4f(skyLum, 1.0, 1.0, curSkyRes.weightMeta.w), bounce == 0u));",
    "        textureStore(indirectTex, vec2i(state.pixelSeed.xy), vec4f(accumulated, 1.0));",
    "        return;",
    "    }",
    "    let hitSurf = bvhSampleSurface(hit, samp.dir);",
    "    let hitMat = bvhMaterials[hitSurf.materialIndex];",
    "    ptAniso = ptAnisoFrame(hitMat, hitSurf);",
    "    let hitPos = prevPos + samp.dir * hit.t;",
    "    var directAtHit = vec3f(0.0);",
    "    if (traced.count.x > 0u) {",
    "        let pick = min(u32(ptRand(&rng) * f32(traced.count.x)), traced.count.x - 1u);",
    "        let s = gosxTracedSample(pick, hitPos, vec2f(ptRand(&rng), ptRand(&rng)));",
    "        let contrib = ptEvalBSDF(hitMat, hitSurf.normal, -samp.dir, s.L) * s.radiance * f32(traced.count.x);",
    "        if (ptLuminance(contrib) > 0.0 && !bvhTraceAnyHit(hitPos + hitSurf.normal * 0.005, s.L, 0.001, s.dist - 0.01)) { directAtHit = contrib; }",
    "    }",
    "    let emisAtHit = hitMat.emissiveColorStrength.rgb * hitMat.emissiveColorStrength.w;",
    "    let hitRad = ptClampRad(nextThroughput * (directAtHit + emisAtHit), ptParams.clampMeta.w);",
    "    let lum = ptLuminance(hitRad);",
    "    let curHitRes = giRes[pxIdx];",
    "    let prevHit = select(curHitRes.radianceW.rgb, vec3f(0.0), bounce == 0u);",
    "    let accumulated = ptClampRad(prevHit + hitRad, ptParams.clampMeta.w);",
    "    giRes[pxIdx] = PTGIReservoir(select(curHitRes.samplePos, vec4f(hitPos, 1.0), bounce == 0u), select(curHitRes.sampleNormal, vec4f(hitSurf.normal, lum), bounce == 0u), vec4f(accumulated, select(curHitRes.radianceW.w, 1.0, bounce == 0u)), select(curHitRes.weightMeta, vec4f(lum, 1.0, 1.0, curHitRes.weightMeta.w), bounce == 0u));",
    "    textureStore(indirectTex, vec2i(state.pixelSeed.xy), vec4f(accumulated, 1.0));",
    "    if (bounce + 1u < ptParams.screenMeta.z) {",
    "        let surviveProb = select(1.0, clamp(max(nextThroughput.x, max(nextThroughput.y, nextThroughput.z)), 0.1, 0.95), bounce >= 1u);",
    "        if (ptRand(&rng) < surviveProb) {",
    "            let nextSlot = atomicAdd(&pathQueueOut.count, 1u);",
    "            pathQueueOut.paths[nextSlot] = PTPathState(",
    "                vec4f(hitPos + hitSurf.normal * 0.002, hit.t),",
    "                vec4f(samp.dir, f32(bounce + 1u)),",
    "                vec4f(nextThroughput / surviveProb, f32(hitSurf.frontFace)),",
    "                vec4u(state.pixelSeed.x, state.pixelSeed.y, rng, samp.isDelta),",
    "                vec4f(hitSurf.normal, bitcast<f32>(hitSurf.materialIndex))",
    "            );",
    "        }",
    "    }",
    "}",
  ].join("\n");

  const WGSL_PT_RESTIR_GI_TEMPORAL = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    "@group(0) @binding(2) var<storage, read> curGI: array<PTGIReservoir>;",
    "@group(0) @binding(3) var<storage, read> prevGI: array<PTGIReservoir>;",
    "@group(0) @binding(4) var<storage, read_write> outGI: array<PTGIReservoir>;",
    "@compute @workgroup_size(8, 8, 1) fn ptRestirGITemporal(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    let cur = curGI[pxIdx];",
    "    let dynMask = bitcast<u32>(ptParams.dynamicMeta.y);",
    "    let dynFlags = bitcast<u32>(ptParams.dynamicMeta.z);",
    "    let dynRetention = clamp(ptParams.dynamicMeta.x, 0.0, 1.0);",
    "    let curObjIdx = bitcast<u32>(cur.weightMeta.w);",
    "    let objMaskDirty = (dynMask == 0xffffffffu) || ((dynMask & (1u << (curObjIdx & 31u))) != 0u);",
    "    let applyDyn = (dynMask != 0u) && (((dynFlags & 4u) == 0u) || objMaskDirty);",
    "    if (gb.worldPosDepth.w <= 0.0 || ptParams.cameraPos.w < 0.5 || (dynFlags & 1u) != 0u || (applyDyn && dynRetention <= 0.001)) {",
    "        outGI[pxIdx] = cur;",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(f32(w), f32(h));",
    "    let prevUV = uv - gb.motionMat.xy;",
    "    if (any(prevUV < vec2f(0.0)) || any(prevUV >= vec2f(1.0))) {",
    "        outGI[pxIdx] = cur;",
    "        return;",
    "    }",
    "    let prevPx = clamp(vec2i(prevUV * vec2f(f32(w), f32(h))), vec2i(0), vec2i(i32(w) - 1, i32(h) - 1));",
    "    let prev = prevGI[u32(prevPx.y) * w + u32(prevPx.x)];",
    "    if (prev.samplePos.w < 0.5) { outGI[pxIdx] = cur; return; }",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 4123123u + 59u));",
    "    let curM = cur.weightMeta.y;",
    "    let prevM = min(prev.weightMeta.y, 16.0) * select(1.0, dynRetention, applyDyn && (dynFlags & 2u) != 0u);",
    "    var wSum = cur.sampleNormal.w * cur.radianceW.w * curM;",
    "    let wiPrev = prev.sampleNormal.w * prev.radianceW.w * prevM;",
    "    wSum += wiPrev;",
    "    var chosen = cur;",
    "    if (ptRand(&rng) * max(wSum, 1e-8) < wiPrev) { chosen = prev; }",
    "    let totalM = curM + prevM;",
    "    let pHat = chosen.sampleNormal.w;",
    "    let outW = select(0.0, wSum / max(totalM * pHat, 1e-6), pHat > 1e-6);",
    "    outGI[pxIdx] = PTGIReservoir(chosen.samplePos, chosen.sampleNormal, vec4f(chosen.radianceW.rgb, outW), vec4f(wSum, totalM, chosen.weightMeta.z, cur.weightMeta.w));",
    "}",
  ].join("\n");

  const WGSL_PT_RESTIR_GI_SPATIAL = [
    buildBVHPrefixWGSL("stackless"),
    WGSL_PT_TYPES,
    "@group(1) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(1) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    "@group(1) @binding(2) var<storage, read> inGI: array<PTGIReservoir>;",
    "@group(1) @binding(3) var<storage, read_write> outGI: array<PTGIReservoir>;",
    "@group(1) @binding(4) var indirectTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn ptRestirGISpatial(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    if (gb.worldPosDepth.w <= 0.0) { outGI[pxIdx] = inGI[pxIdx]; return; }",
    "    let P = gb.worldPosDepth.xyz;",
    "    let N = normalize(gb.normalRough.xyz);",
    "    var chosen = inGI[pxIdx];",
    "    var rng = ptHash(pxIdx ^ (u32(abs(ptParams.cameraPos.w)) * 1597334677u + 41u));",
    "    var wSum = chosen.sampleNormal.w * chosen.radianceW.w * chosen.weightMeta.y;",
    "    var totalM = chosen.weightMeta.y;",
    "    let neighbors = ptParams.restirMeta.z;",
    "    for (var k = 0u; k < neighbors; k += 1u) {",
    "        let ang = 2.0 * PT_PI * ptRand(&rng);",
    "        let rad = 2.0 + ptRand(&rng) * 14.0;",
    "        let nPx = clamp(vec2i(gid.xy) + vec2i(i32(cos(ang) * rad), i32(sin(ang) * rad)), vec2i(0), vec2i(i32(w) - 1, i32(h) - 1));",
    "        let nIdx = u32(nPx.y) * w + u32(nPx.x);",
    "        let ngb = gbuffer[nIdx];",
    "        if (ngb.worldPosDepth.w <= 0.0 || dot(normalize(ngb.normalRough.xyz), N) < 0.85) { continue; }",
    "        let nr = inGI[nIdx];",
    "        if (nr.samplePos.w < 0.5) { continue; }",
    "        let toSample = nr.samplePos.xyz - P;",
    "        let dist = length(toSample);",
    "        if (dist < 0.05) { continue; }",
    "        let dirToS = toSample / dist;",
    "        if (dot(N, dirToS) <= 0.0) { continue; }",
    "        if (bvhTraceAnyHit(P + N * 0.005, dirToS, 0.002, dist - 0.02)) { continue; }",
    "        let wi = nr.sampleNormal.w * nr.radianceW.w * nr.weightMeta.y;",
    "        wSum += wi;",
    "        totalM += nr.weightMeta.y;",
    "        if (ptRand(&rng) * max(wSum, 1e-8) < wi) { chosen = nr; }",
    "    }",
    "    let pHat = chosen.sampleNormal.w;",
    "    let outW = select(0.0, wSum / max(totalM * pHat, 1e-6), pHat > 1e-6);",
    "    outGI[pxIdx] = PTGIReservoir(chosen.samplePos, chosen.sampleNormal, vec4f(chosen.radianceW.rgb, outW), vec4f(wSum, totalM, chosen.weightMeta.z, inGI[pxIdx].weightMeta.w));",
    "    let outRad = ptClampRad(chosen.radianceW.rgb * outW, ptParams.clampMeta.w);",
    "    textureStore(indirectTex, vec2i(gid.xy), vec4f(outRad, 1.0));",
    "}",
  ].join("\n");

  const WGSL_PT_SVGF_TEMPORAL = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    "@group(0) @binding(2) var directTex: texture_2d<f32>;",
    "@group(0) @binding(3) var indirectTex: texture_2d<f32>;",
    "@group(0) @binding(4) var prevHistoryTex: texture_2d<f32>;",
    "@group(0) @binding(5) var prevMomentsTex: texture_2d<f32>;",
    "@group(0) @binding(6) var outHistoryTex: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(7) var outMomentsTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn svgfTemporal(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    let curCol = textureLoad(directTex, vec2i(gid.xy), 0).rgb + textureLoad(indirectTex, vec2i(gid.xy), 0).rgb;",
    "    let lum = ptLuminance(curCol);",
    "    let dynMask = bitcast<u32>(ptParams.dynamicMeta.y);",
    "    let dynFlags = bitcast<u32>(ptParams.dynamicMeta.z);",
    "    let dynRetention = clamp(ptParams.dynamicMeta.x, 0.0, 1.0);",
    "    let dynFullReset = (dynFlags & 1u) != 0u || (dynMask != 0u && dynRetention <= 0.001);",
    "    if (gb.worldPosDepth.w <= 0.0 || ptParams.cameraPos.w < 0.5 || dynFullReset) {",
    "        textureStore(outHistoryTex, vec2i(gid.xy), vec4f(curCol, 1.0));",
    "        textureStore(outMomentsTex, vec2i(gid.xy), vec4f(lum, lum * lum, 1.0, gb.worldPosDepth.w));",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(f32(w), f32(h));",
    "    let prevUV = uv - gb.motionMat.xy;",
    "    if (any(prevUV < vec2f(0.0)) || any(prevUV >= vec2f(1.0))) {",
    "        textureStore(outHistoryTex, vec2i(gid.xy), vec4f(curCol, 1.0));",
    "        textureStore(outMomentsTex, vec2i(gid.xy), vec4f(lum, lum * lum, 1.0, gb.worldPosDepth.w));",
    "        return;",
    "    }",
    "    let prevPx = clamp(vec2i(prevUV * vec2f(f32(w), f32(h))), vec2i(0), vec2i(i32(w) - 1, i32(h) - 1));",
    "    let prevHist = textureLoad(prevHistoryTex, prevPx, 0);",
    "    let prevMom = textureLoad(prevMomentsTex, prevPx, 0);",
    "    let depthDiff = abs(prevMom.w - gb.worldPosDepth.w) / max(gb.worldPosDepth.w, 0.1);",
    "    if (depthDiff > 0.1 || prevMom.w <= 0.0) {",
    "        textureStore(outHistoryTex, vec2i(gid.xy), vec4f(curCol, 1.0));",
    "        textureStore(outMomentsTex, vec2i(gid.xy), vec4f(lum, lum * lum, 1.0, gb.worldPosDepth.w));",
    "        return;",
    "    }",
    "    let histLen = min(prevHist.a * select(1.0, dynRetention, dynMask != 0u && (dynFlags & 2u) != 0u) + 1.0, 32.0);",
    "    let alpha = max(1.0 / histLen, 0.08);",
    "    let blendedCol = mix(prevHist.rgb, curCol, alpha);",
    "    let mu1 = mix(prevMom.x, lum, alpha);",
    "    let mu2 = mix(prevMom.y, lum * lum, alpha);",
    "    let variance = max(0.0, mu2 - mu1 * mu1);",
    "    textureStore(outHistoryTex, vec2i(gid.xy), vec4f(blendedCol, histLen));",
    "    textureStore(outMomentsTex, vec2i(gid.xy), vec4f(mu1, mu2, variance, gb.worldPosDepth.w));",
    "}",
  ].join("\n");

  const WGSL_PT_SVGF_ATROUS = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var<storage, read> gbuffer: array<PTGBuffer>;",
    "@group(0) @binding(2) var inColorTex: texture_2d<f32>;",
    "@group(0) @binding(3) var momentsTex: texture_2d<f32>;",
    "@group(0) @binding(4) var outColorTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn svgfAtrous(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let pxIdx = gid.y * w + gid.x;",
    "    let gb = gbuffer[pxIdx];",
    "    let centerCol = textureLoad(inColorTex, vec2i(gid.xy), 0);",
    "    if (gb.worldPosDepth.w <= 0.0) {",
    "        textureStore(outColorTex, vec2i(gid.xy), centerCol);",
    "        return;",
    "    }",
    "    let centerN = normalize(gb.normalRough.xyz);",
    "    let centerD = gb.worldPosDepth.w;",
    "    let centerLum = ptLuminance(centerCol.rgb);",
    "    let variance = max(textureLoad(momentsTex, vec2i(gid.xy), 0).z, 1e-4);",
    "    let stepSize = max(i32(ptParams.filterMeta.w), 1);",
    "    let kernel = array<f32, 3>(1.0, 2.0 / 3.0, 1.0 / 6.0);",
    "    var sumCol = centerCol.rgb;",
    "    var sumW = 1.0;",
    "    for (var ky = -1; ky <= 1; ky = ky + 1) {",
    "        for (var kx = -1; kx <= 1; kx = kx + 1) {",
    "            if (kx == 0 && ky == 0) { continue; }",
    "            let q = vec2i(gid.xy) + vec2i(kx, ky) * stepSize;",
    "            if (q.x < 0 || q.y < 0 || q.x >= i32(w) || q.y >= i32(h)) { continue; }",
    "            let qIdx = u32(q.y) * w + u32(q.x);",
    "            let qgb = gbuffer[qIdx];",
    "            if (qgb.worldPosDepth.w <= 0.0) { continue; }",
    "            let qCol = textureLoad(inColorTex, q, 0).rgb;",
    "            let wZ = exp(-abs(centerD - qgb.worldPosDepth.w) / max(centerD * 0.15, 0.05));",
    "            let wN = pow(max(dot(centerN, normalize(qgb.normalRough.xyz)), 0.0), 64.0);",
    "            let wL = exp(-abs(centerLum - ptLuminance(qCol)) / max(4.0 * sqrt(variance), 0.05));",
    "            let weight = kernel[abs(kx)] * kernel[abs(ky)] * wZ * wN * wL;",
    "            sumCol += qCol * weight;",
    "            sumW += weight;",
    "        }",
    "    }",
    "    textureStore(outColorTex, vec2i(gid.xy), vec4f(sumCol / max(sumW, 1e-5), centerCol.a));",
    "}",
  ].join("\n");

  const WGSL_PT_ACCUMULATE = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var curFrameTex: texture_2d<f32>;",
    "@group(0) @binding(2) var prevAccumTex: texture_2d<f32>;",
    "@group(0) @binding(3) var outAccumTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn ptAccumulate(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let cur = textureLoad(curFrameTex, vec2i(gid.xy), 0).rgb;",
    "    let sampCount = max(ptParams.cameraUp.w, 1.0);",
    "    if (sampCount <= 1.5) {",
    "        textureStore(outAccumTex, vec2i(gid.xy), vec4f(cur, 1.0));",
    "        return;",
    "    }",
    "    let prev = textureLoad(prevAccumTex, vec2i(gid.xy), 0).rgb;",
    "    let blended = mix(prev, cur, 1.0 / sampCount);",
    "    textureStore(outAccumTex, vec2i(gid.xy), vec4f(blended, 1.0));",
    "}",
  ].join("\n");

  const WGSL_PT_COMBINE = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var directTex: texture_2d<f32>;",
    "@group(0) @binding(2) var indirectTex: texture_2d<f32>;",
    "@group(0) @binding(3) var outTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn ptCombineDirectIndirect(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let c = textureLoad(directTex, vec2i(gid.xy), 0).rgb + textureLoad(indirectTex, vec2i(gid.xy), 0).rgb;",
    "    textureStore(outTex, vec2i(gid.xy), vec4f(max(c, vec3f(0.0)), 1.0));",
    "}",
  ].join("\n");

  const WGSL_PT_BLIT_HDR = [
    WGSL_PT_TYPES,
    "@group(0) @binding(0) var<uniform> ptParams: PTParams;",
    "@group(0) @binding(1) var srcTex: texture_2d<f32>;",
    "@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn ptBlitHDR(@builtin(global_invocation_id) gid: vec3u) {",
    "    let w = ptParams.screenMeta.x;",
    "    let h = ptParams.screenMeta.y;",
    "    if (gid.x >= w || gid.y >= h) { return; }",
    "    let c = textureLoad(srcTex, vec2i(gid.xy), 0);",
    "    textureStore(dstTex, vec2i(gid.xy), vec4f(max(c.rgb, vec3f(0.0)), 1.0));",
    "}",
  ].join("\n");

  function createController(device: any, opts?: PathTracerCreateOptions): PathTracerController {
    if (!device) {
      throw new Error("pathtracer-wgpu: WebGPU device is required");
    }
    const cfg = normalizeConfig(opts && opts.config);
    [cfg.width, cfg.height] = pathTracerResolution(device, cfg.width, cfg.height);
    const prefix = (opts && opts.labelPrefix) || "gosx-pt-";
    const defaultHost = opts && opts.host;

    let disposed = false;
    let prepared = false;
    let frameIndex = 0;
    let sampleCount = 0;
    let currentSampleSubIndex = 0;
    let resets = 0;
    let resetReason = "";
    let denoiser: any = null;
    let denoiseState = cfg.neuralDenoise ? "waiting" : "off", denoiseError = "";
    let request: AbortController | null = null;

    function loadDenoiseWeights(bytes: ArrayBuffer | ArrayBufferView): void {
      if (disposed || !cfg.neuralDenoise) return;
      const api = (globalThis as any).__gosx_scene3d_neural_denoise_api;
      if (!api?.createNeuralDenoiser) throw new Error("pathtracer: neural-ml is unavailable");
      const next = api.createNeuralDenoiser(device, { width: cfg.width, height: cfg.height, pathTracer: true });
      try {
        const model = next.loadWeights(bytes);
        if (model.config.kind !== "neural_denoise") throw new Error("pathtracer: expected a neural_denoise model");
      } catch (error) {
        next.dispose();
        throw error;
      }
      request?.abort();
      request = null;
      denoiser?.dispose();
      denoiser = next;
      denoiseState = "ready";
      denoiseError = "";
      sampleCount = 0;
      resetReason = "neural-model";
    }

    function requestDenoiser(): void {
      if (denoiseState !== "waiting") return;
      if (!cfg.denoiseModel) {
        // Weights can still be handed to loadDenoiseWeights, so it stays waiting.
        if (!denoiseError) {
          denoiseError = "NeuralDenoise needs a DenoiseModel URL";
          console.warn(`[gosx] PathTracer: ${denoiseError}; SVGF settings apply instead`);
        }
        return;
      }
      const mll = (globalThis as any).__gosx_scene3d_neural_mll_api;
      if (!mll?.loadMLShaderBytes) return;
      const pending = new AbortController();
      request = pending;
      denoiseState = "loading";
      mll.loadMLShaderBytes(cfg.denoiseModel, pending.signal).then((bytes: Uint8Array) => {
        if (disposed || request !== pending) return;
        request = null;
        loadDenoiseWeights(bytes);
        opts?.onResourceReady?.();
      }).catch((error: any) => {
        if (disposed || pending.signal.aborted) return;
        request = null;
        denoiseState = "failed";
        denoiseError = String(error?.message || error);
      });
    }
    let lastViewProj: Float32Array | null = null;
    const prevRayViewProjBuf = new Float32Array(16);
    let hasPrevRayViewProj = false;
    let effectivePrevViewProj: Float32Array | number[] | undefined;
    let lastInvViewProj: Float32Array | null = null;
    let lastCameraPos: number[] | null = null;
    let lastGeometryHash = "";
    let lastLightHash = "";
    let lastBVHHandle: any = null;
    let hasSeenBVHEpochs = false;
    let lastTopologyEpoch = 0;
    let lastInstanceEpoch = 0;
    let lastDirtyEpoch = 0;
    let lastDirtyInstanceMask = 0;
    let lastHistoryAttenuation = 1.0;
    let historyInvalidations = 0;
    let pendingBVHReset = false;
    let currentDynamicRetention = 1.0;
    let currentDynamicMask = 0;
    let currentDynamicFlags = 0;
    let currentDynamicEpoch = 0;
    let bvhHandle: any = (opts && opts.bvh) || null;
    let fallbackBVH: any = null;
    let packed = packScene({}, opts && opts.lights);
    const zeroCounters = new Uint32Array([0, 0, 0, 0]);
    // A pipeline may return a new wrapper on each getBindGroupLayout call.
    // Cache by pipeline and compare the actual buffers after a BVH rebuild.
    const bvhBindGroupCache = new WeakMap<object, WeakMap<object, any>>();
    const bvhNames = ["header", "nodes", "triIndices", "triangles", "shading", "materials"];
    const completeBVH = [0, 1, 2, 3, 4, 5], visibilityBVH = [0, 1, 2, 3, 5], materialBVH = [5];
    const getBVHBindGroup = (bvh: any, pipe: any, slots = completeBVH): any => {
      let byPipeline = bvhBindGroupCache.get(bvh);
      if (!byPipeline) { byPipeline = new WeakMap(); bvhBindGroupCache.set(bvh, byPipeline); }
      const buffers = bvh.getBuffers?.();
      const cached = byPipeline.get(pipe);
      if (cached) {
        let same = true;
        if (buffers) for (let i = 0; i < slots.length; ++i) {
          if (cached.entries[i].resource.buffer !== buffers[bvhNames[slots[i]!]!]) { same = false; break; }
        }
        if (same) return cached.group;
      }
      const layout = pipe.getBindGroupLayout(0);
      const entries = buffers && slots.map(binding => ({ binding, resource: { buffer: buffers[bvhNames[binding]!] } }));
      const group = entries ? device.createBindGroup({ layout, entries }) : bvh.createBindGroup(device, layout);
      byPipeline.set(pipe, { entries, group });
      return group;
    };
    const bgCache = new Map<string, any>();
    let diFlip = 0;
    let giFlip = 0;
    let svgfFlip = 0;
    let accumFlip = 0;
    let lastBlitSrcView: any = null;
    let lastBlitDstView: any = null;
    let lastBlitBG: any = null;
    const cachedBG = (key: string, make: () => any): any => {
      key = `${key}|sample-${currentSampleSubIndex}`;
      let bg = bgCache.get(key);
      if (!bg) {
        bg = make();
        bgCache.set(key, bg);
      }
      return bg;
    };

    const uniformSlots = cfg.samplesPerPixel * (cfg.svgf ? cfg.svgfIterations : 1);
    const uniformData = new ArrayBuffer(PT_UNIFORM_STRIDE * uniformSlots);
    const uniformF32 = new Float32Array(uniformData);
    const uniformU32 = new Uint32Array(uniformData);

    const sceneBytes = (window as any).__gosx_scene3d_bvh_wgpu_api?.SCENE_BYTES || 16;
    const lightBuffer = device.createBuffer({ label: prefix + "lights", size: sceneBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(lightBuffer, 0, packed.data);

    // Stand-ins for a backdrop or an image light the frame does not have.
    const blank = (layers: number): any => device.createTexture({
      label: prefix + "blank", size: [1, 1, layers], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const blanks = [blank(1), blank(6)];
    const blankImage = blanks[0].createView({ dimension: "2d" }), blankCube = blanks[1].createView({ dimension: "cube-array" });
    const blankSampler = device.createSampler?.({ magFilter: "linear", minFilter: "linear" });
    let images = { backdrop: blankImage, map: blankImage, ibl: blankCube, sampler: blankSampler };
    let imageKind = 0, hasBackdrop = false, envIntensity = 1, envRotation = 0, imageKey = "";
    const viewIds = new WeakMap<object, number>();
    let viewCount = 0;
    const viewId = (view: any): number => {
      let id = viewIds.get(view);
      if (id === undefined) viewIds.set(view, id = ++viewCount);
      return id;
    };
    const setImages = (frame: PathTracerFrameInput): void => {
      const light = frame.imageLight;
      imageKind = light?.kind === "map" && light.view ? 1 : light?.kind === "ibl" && light.radiance ? 2 : 0;
      hasBackdrop = Boolean(frame.backdropView);
      envIntensity = frame.envIntensity ?? 1;
      envRotation = frame.envRotation ?? 0;
      images = {
        backdrop: frame.backdropView || blankImage, map: imageKind === 1 ? light!.view : blankImage,
        ibl: imageKind === 2 ? light!.radiance : blankCube, sampler: imageKind ? light!.sampler : blankSampler,
      };
      imageKey = `${viewId(images.backdrop)}|${viewId(images.map)}|${viewId(images.ibl)}`;
    };

    const indirectBuffer = device.createBuffer({
      label: prefix + "indirect",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });

    let gbufferBuffer: any = null;
    let pathQueueA: any = null;
    let pathQueueB: any = null;
    let diResPrev: any = null;
    let diResCurr: any = null;
    let diResTemp: any = null;
    let giResPrev: any = null;
    let giResCurr: any = null;
    let giResTemp: any = null;

    let directTex: { tex: any; view: any } | null = null;
    let indirectTex: { tex: any; view: any } | null = null;
    let svgfHistA: { tex: any; view: any } | null = null;
    let svgfHistB: { tex: any; view: any } | null = null;
    let svgfMomA: { tex: any; view: any } | null = null;
    let svgfMomB: { tex: any; view: any } | null = null;
    let svgfPing: { tex: any; view: any } | null = null;
    let svgfPong: { tex: any; view: any } | null = null;
    let accumA: { tex: any; view: any } | null = null;
    let accumB: { tex: any; view: any } | null = null;

    const makeTex = (label: string, w: number, h: number): { tex: any; view: any } => {
      const tex = device.createTexture({
        label: prefix + label,
        size: [w, h, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
      });
      return { tex, view: tex.createView() };
    };

    const allocResolutionResources = (w: number, h: number): void => {
      const pxCount = Math.max(1, w * h);
      const destroyBuf = (b: any): void => { if (b && typeof b.destroy === "function") b.destroy(); };
      const destroyTex = (t: { tex: any } | null): void => { if (t && t.tex && typeof t.tex.destroy === "function") t.tex.destroy(); };

      destroyBuf(gbufferBuffer);
      destroyBuf(pathQueueA);
      destroyBuf(pathQueueB);
      destroyBuf(diResPrev);
      destroyBuf(diResCurr);
      destroyBuf(diResTemp);
      destroyBuf(giResPrev);
      destroyBuf(giResCurr);
      destroyBuf(giResTemp);

      const stor = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      gbufferBuffer = device.createBuffer({ label: prefix + "gbuffer", size: pxCount * GBUFFER_FLOATS * 4, usage: stor });
      pathQueueA = device.createBuffer({ label: prefix + "paths-a", size: PATH_QUEUE_HEADER + pxCount * PATH_STATE_FLOATS * 4, usage: stor });
      pathQueueB = device.createBuffer({ label: prefix + "paths-b", size: PATH_QUEUE_HEADER + pxCount * PATH_STATE_FLOATS * 4, usage: stor });
      diResPrev = cfg.restirDI ? device.createBuffer({ label: prefix + "di-res-prev", size: pxCount * DI_RES_FLOATS * 4, usage: stor }) : null;
      diResCurr = device.createBuffer({ label: prefix + "di-res-curr", size: pxCount * DI_RES_FLOATS * 4, usage: stor });
      diResTemp = device.createBuffer({ label: prefix + "di-res-temp", size: pxCount * DI_RES_FLOATS * 4, usage: stor });
      giResPrev = cfg.restirGI ? device.createBuffer({ label: prefix + "gi-res-prev", size: pxCount * GI_RES_FLOATS * 4, usage: stor }) : null;
      giResCurr = device.createBuffer({ label: prefix + "gi-res-curr", size: pxCount * GI_RES_FLOATS * 4, usage: stor });
      giResTemp = cfg.restirGI ? device.createBuffer({ label: prefix + "gi-res-temp", size: pxCount * GI_RES_FLOATS * 4, usage: stor }) : null;

      destroyTex(directTex); destroyTex(indirectTex);
      destroyTex(svgfHistA); destroyTex(svgfHistB);
      destroyTex(svgfMomA); destroyTex(svgfMomB);
      destroyTex(svgfPing); destroyTex(svgfPong);
      destroyTex(accumA); destroyTex(accumB);

      directTex = makeTex("direct", w, h);
      indirectTex = makeTex("indirect", w, h);
      svgfHistA = cfg.svgf ? makeTex("svgf-hist-a", w, h) : null;
      svgfHistB = cfg.svgf ? makeTex("svgf-hist-b", w, h) : null;
      svgfMomA = cfg.svgf ? makeTex("svgf-mom-a", w, h) : null;
      svgfMomB = cfg.svgf ? makeTex("svgf-mom-b", w, h) : null;
      svgfPing = makeTex("svgf-ping", w, h);
      svgfPong = cfg.neuralDenoise || (cfg.svgf && cfg.svgfIterations > 1) ? makeTex("svgf-pong", w, h) : null;
      accumA = makeTex("accum-a", w, h);
      accumB = makeTex("accum-b", w, h);
      denoiser?.resize(w, h);
      bgCache.clear();
      diFlip = giFlip = svgfFlip = accumFlip = 0;
      lastBlitSrcView = lastBlitDstView = lastBlitBG = null;
      sampleCount = 0;
    };

    allocResolutionResources(cfg.width, cfg.height);

    let pipelines: Record<string, any> = {};

    const ensureBVHHandle = (): any => {
      if (bvhHandle && !bvhHandle.isDisposed?.()) return bvhHandle;
      if (!fallbackBVH) {
        const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
        if (bvhApi && typeof bvhApi.buildFromTriangles === "function" && typeof bvhApi.upload === "function") {
          fallbackBVH = bvhApi.upload(device, bvhApi.buildFromTriangles([]), { labelPrefix: prefix + "empty-bvh-" });
        }
      }
      return fallbackBVH;
    };

    const prepare = (): void => {
      if (disposed || prepared) return;
      prepared = true;
      // Explicit pipeline layouts matching exactly the bind groups render()
      // supplies. "auto" layouts infer only bindings the entry point uses,
      // which rejects the full BVH group on shaders that use a subset.
      const stage = GPUShaderStage.COMPUTE;
      const bufEntry = (binding: number, type: string): any => ({ binding, visibility: stage, buffer: { type } });
      const texEntry = (binding: number): any => ({ binding, visibility: stage, texture: { sampleType: "float", viewDimension: "2d" } });
      const storeEntry = (binding: number): any => ({ binding, visibility: stage, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" } });
      const cubeEntry = (binding: number): any => ({ binding, visibility: stage, texture: { sampleType: "float", viewDimension: "cube-array" } });
      const samplerEntry = (binding: number): any => ({ binding, visibility: stage, sampler: { type: "filtering" } });
      const bvhEntries = [bufEntry(0, "uniform"), bufEntry(1, "read-only-storage"), bufEntry(2, "read-only-storage"), bufEntry(3, "read-only-storage"), bufEntry(4, "read-only-storage"), bufEntry(5, "read-only-storage")];
      const explicitLayout = (name: string, groups: any[][]): any => {
        if (typeof device.createPipelineLayout !== "function" || typeof device.createBindGroupLayout !== "function") return "auto";
        return device.createPipelineLayout({
          label: prefix + name,
          bindGroupLayouts: groups.map((entries, gi) => device.createBindGroupLayout({ label: `${prefix}${name}-bgl${gi}`, entries })),
        });
      };
      const makeCompute = (name: string, code: string, entryPoint: string, groups: any[][]): any => {
        const module = device.createShaderModule({ label: prefix + name, code });
        return device.createComputePipeline({
          label: prefix + name,
          layout: explicitLayout(name, groups),
          compute: { module, entryPoint },
        });
      };
      const U = "uniform", RO = "read-only-storage", RW = "storage";
      pipelines = {
        raygen: makeCompute("raygen", WGSL_PT_RAYGEN_PRIMARY, "ptRaygen", [bvhEntries, [bufEntry(0, U), bufEntry(1, RW), bufEntry(2, RW), bufEntry(3, RW), storeEntry(4), storeEntry(5), bufEntry(6, U), texEntry(7)]]),
        diInitial: makeCompute("di-init", WGSL_PT_RESTIR_DI_INITIAL, "ptRestirDIInitial", [visibilityBVH.map(n => bvhEntries[n]), [bufEntry(0, U), bufEntry(1, RO), bufEntry(2, U), bufEntry(3, RW)]]),
        diTemporal: cfg.restirDI && makeCompute("di-temp", WGSL_PT_RESTIR_DI_TEMPORAL, "ptRestirDITemporal", [materialBVH.map(n => bvhEntries[n]), [bufEntry(0, U), bufEntry(1, RO), bufEntry(2, U), bufEntry(3, RO), bufEntry(4, RO), bufEntry(5, RW)]]),
        diSpatial: makeCompute("di-spat", WGSL_PT_RESTIR_DI_SPATIAL, "ptRestirDISpatial", [visibilityBVH.map(n => bvhEntries[n]), [bufEntry(0, U), bufEntry(1, RO), bufEntry(2, U), bufEntry(3, RO), bufEntry(4, RW), storeEntry(5)]]),
        prepIndirect: makeCompute("prep-ind", WGSL_PT_PREPARE_INDIRECT, "ptPrepareIndirect", [[bufEntry(0, RO), bufEntry(1, RW), bufEntry(2, RW)]]),
        extend: makeCompute("extend", WGSL_PT_WAVEFRONT_EXTEND, "ptWavefrontExtend", [bvhEntries, [bufEntry(0, U), bufEntry(1, U), bufEntry(2, RO), bufEntry(3, RW), samplerEntry(4), bufEntry(5, RW), storeEntry(6), texEntry(7), cubeEntry(8)]]),
        giTemporal: cfg.restirGI && makeCompute("gi-temp", WGSL_PT_RESTIR_GI_TEMPORAL, "ptRestirGITemporal", [[bufEntry(0, U), bufEntry(1, RO), bufEntry(2, RO), bufEntry(3, RO), bufEntry(4, RW)]]),
        giSpatial: cfg.restirGI && makeCompute("gi-spat", WGSL_PT_RESTIR_GI_SPATIAL, "ptRestirGISpatial", [bvhEntries, [bufEntry(0, U), bufEntry(1, RO), bufEntry(2, RO), bufEntry(3, RW), storeEntry(4)]]),
        svgfTemporal: cfg.svgf && makeCompute("svgf-temp", WGSL_PT_SVGF_TEMPORAL, "svgfTemporal", [[bufEntry(0, U), bufEntry(1, RO), texEntry(2), texEntry(3), texEntry(4), texEntry(5), storeEntry(6), storeEntry(7)]]),
        svgfAtrous: cfg.svgf && makeCompute("svgf-atrous", WGSL_PT_SVGF_ATROUS, "svgfAtrous", [[bufEntry(0, U), bufEntry(1, RO), texEntry(2), texEntry(3), storeEntry(4)]]),
        accumulate: makeCompute("accum", WGSL_PT_ACCUMULATE, "ptAccumulate", [[bufEntry(0, U), texEntry(1), texEntry(2), storeEntry(3)]]),
        combineDI: makeCompute("combine-di", WGSL_PT_COMBINE, "ptCombineDirectIndirect", [[bufEntry(0, U), texEntry(1), texEntry(2), storeEntry(3)]]),
        blitHDR: makeCompute("blit-hdr", WGSL_PT_BLIT_HDR, "ptBlitHDR", [[bufEntry(0, U), texEntry(1), storeEntry(2)]]),
      };
    };

    const writeMat4 = (dstOffset: number, mat?: Float32Array | number[]): void => {
      if (mat && mat.length >= 16) {
        for (let i = 0; i < 16; i++) uniformF32[dstOffset + i] = mat[i] ?? 0;
      } else {
        for (let i = 0; i < 16; i++) uniformF32[dstOffset + i] = (i % 5 === 0) ? 1 : 0;
      }
    };

    // One upload covers all subsamples and filter steps. A bind group
    // selects a distinct aligned slice, even when recorded before submit.
    const writeUniforms = (frame: PathTracerFrameInput | undefined, samples: number, historyValid = true): void => {
      writeMat4(0, frame && frame.invViewProj);
      writeMat4(16, frame && frame.viewProj);
      writeMat4(32, (frame && frame.prevViewProj) || effectivePrevViewProj || (frame && frame.viewProj));

      const cp = frame?.cameraPos;
      const cf = frame?.cameraForward;
      const cr = frame?.cameraRight;
      const cu = frame?.cameraUp;

      uniformF32[48] = cp?.[0] ?? 0; uniformF32[49] = cp?.[1] ?? 1.5; uniformF32[50] = cp?.[2] ?? 4;
      // Keep the noise sequence independent of history invalidation. The temporal
      // passes reject nonpositive frame numbers on the first sample after a cut.
      uniformF32[51] = historyValid ? frameIndex : -frameIndex;
      uniformF32[52] = cf?.[0] ?? 0; uniformF32[53] = cf?.[1] ?? 0; uniformF32[54] = cf?.[2] ?? -1;
      uniformF32[55] = cfg.aperture;
      uniformF32[56] = cr?.[0] ?? 1; uniformF32[57] = cr?.[1] ?? 0; uniformF32[58] = cr?.[2] ?? 0;
      uniformF32[59] = cfg.focusDistance;
      uniformF32[60] = cu?.[0] ?? 0; uniformF32[61] = cu?.[1] ?? 1; uniformF32[62] = cu?.[2] ?? 0;
      uniformF32[63] = sampleCount;
      uniformU32[64] = cfg.width >>> 0;
      uniformU32[65] = cfg.height >>> 0;
      uniformU32[66] = cfg.maxBounces >>> 0;
      uniformU32[67] = packed.count >>> 0;

      // Without resampling, one light sample per pixel and no reuse.
      uniformU32[68] = (cfg.restirDI ? cfg.diCandidates! : 1) >>> 0;
      uniformU32[69] = (cfg.restirDI ? cfg.diSpatialNeighbors! : 0) >>> 0;
      uniformU32[70] = cfg.giSpatialNeighbors >>> 0;
      uniformU32[71] = currentSampleSubIndex >>> 0;

      uniformF32[72] = imageKind; uniformF32[73] = hasBackdrop ? 1 : 0;
      uniformF32[74] = envIntensity; uniformF32[75] = envRotation;
      uniformF32[79] = cfg.clampRadiance;
      uniformF32[84] = currentDynamicRetention;
      uniformU32[85] = currentDynamicMask >>> 0;
      uniformU32[86] = currentDynamicFlags >>> 0;
      uniformF32[87] = currentDynamicEpoch;
      const iterations = cfg.svgf && !denoiser ? cfg.svgfIterations : 1;
      const words = PT_UNIFORM_STRIDE / 4;
      for (let iter = 0; iter < iterations; ++iter) {
        for (let sample = 0; sample < samples; ++sample) {
          const offset = (iter * cfg.samplesPerPixel + sample) * words;
          if (offset) uniformU32.copyWithin(offset, 0, PT_UNIFORM_FLOATS);
          if (sample > 0) {
            uniformF32[offset + 51] = frameIndex;
            uniformF32[offset + 84] = 1.0;
            uniformU32[offset + 85] = 0;
            uniformU32[offset + 86] = 0;
          }
          uniformF32[offset + 63] = sampleCount + sample + 1;
          uniformU32[offset + 71] = sample;
          uniformF32[offset + 83] = 1 << iter;
        }
      }
      const used = ((iterations - 1) * cfg.samplesPerPixel + samples - 1) * PT_UNIFORM_STRIDE + PT_UNIFORM_FLOATS * 4;
      device.queue.writeBuffer(mainUniformBuffer, 0, uniformData, 0, used);
    };

    const mainUniformBuffer = device.createBuffer({
      label: prefix + "params-full", size: uniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const setScene = (next: { data: Float32Array; count: number; hash: string }): void => {
      if (disposed || next.hash === packed.hash) return;
      packed = next;
      device.queue.writeBuffer(lightBuffer, 0, packed.data);
    };
    const setLights = (lights: PathTracerLightInput[]): void => setScene(packScene({}, lights));

    const beginCompute = (encoder: any, name: string, frame: PathTracerFrameInput | undefined): any => {
      const inlineTiming = Boolean((frame && frame.host && frame.host.inlineTiming) || (defaultHost && defaultHost.inlineTiming));
      const desc: Record<string, unknown> = { label: prefix + name };
      const tsWrites = frame && frame.timestampWrites && frame.timestampWrites[name];
      // CRITICAL: Never attach timestampWrites to compute passes when host.inlineTiming is active.
      if (tsWrites && !inlineTiming) desc.timestampWrites = tsWrites;
      return encoder.beginComputePass(desc);
    };

    const render = (encoder: any, frame?: PathTracerFrameInput): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      if (cfg.neuralDenoise) requestDenoiser();
      if (frame && frame.bvh) bvhHandle = frame.bvh;
      if (frame && (frame.scene || frame.lights)) setScene(frame.scene || packScene({}, frame.lights));
      if (frame) setImages(frame);
      const activeBVH = ensureBVHHandle();
      if (!activeBVH) return false;

      const bvhSnap = typeof activeBVH.getDirtyEpochs === "function" ? activeBVH.getDirtyEpochs() : null;
      const bvhTopoEpoch: number = frame?.bvhTopologyEpoch ?? bvhSnap?.topologyEpoch ?? (typeof activeBVH.getTopologyEpoch === "function" ? activeBVH.getTopologyEpoch() : 0);
      const bvhInstEpoch: number = frame?.bvhInstanceEpoch ?? bvhSnap?.instanceEpoch ?? (typeof activeBVH.getInstanceEpoch === "function" ? activeBVH.getInstanceEpoch() : 0);
      const bvhDirtyEpoch: number = frame?.bvhDirtyEpoch ?? bvhSnap?.dirtyEpoch ?? (typeof activeBVH.getDirtyEpoch === "function" ? activeBVH.getDirtyEpoch() : (bvhTopoEpoch + bvhInstEpoch));
      const transport = frame?.radianceTransport || opts?.radianceTransport;
      if (transport && transport.enabled !== false && typeof transport.schedule === "function") {
        const bvhState = { bvh: activeBVH, dirtyEpoch: bvhDirtyEpoch, topologyEpoch: bvhTopoEpoch, instanceEpoch: bvhInstEpoch, geometryHash: frame?.geometryHash };
        if (frame?.bvhFullReset) transport.invalidate?.(bvhState, "bvh-full-reset");
        transport.schedule(encoder, {
          producer: "pathtracer", generation: frame?.radianceGeneration,
          bvhState,
          queries: frame?.radianceQueries, samples: frame?.radianceSamples,
          secondaryVertices: frame?.radianceSecondaryVertices || frame?.radianceSamples,
          reservoirs: frame?.radianceReservoirs, visBuffer: frame?.visBuffer,
          cascadeView: frame?.radianceCascadeView,
          accelerationStructure: describeAccelerationStructure(activeBVH, device),
        });
      }
      const bvhSnapMask: number = (frame?.bvhDirtyInstanceMask ?? bvhSnap?.dirtyInstanceMask ?? 0) >>> 0;
      const bvhSnapFullReset = Boolean(frame?.bvhFullReset ?? bvhSnap?.fullReset);
      const hasBVHEpochs = Boolean(
        frame?.bvhTopologyEpoch != null ||
        frame?.bvhInstanceEpoch != null ||
        frame?.bvhDirtyEpoch != null ||
        bvhSnap ||
        typeof activeBVH.getTopologyEpoch === "function" ||
        typeof activeBVH.getInstanceEpoch === "function" ||
        typeof activeBVH.getDirtyEpoch === "function"
      );

      // Avoid materializing a lazy full BVH digestHex after refitDirty when monotonic epochs are available.
      const geomHash = (frame && frame.geometryHash) || (!hasBVHEpochs && activeBVH.getPack ? activeBVH.getPack().digestHex : "") || "";
      const lightHash = `${packed.hash}:${imageKind}:${envIntensity}:${envRotation}:${frame?.backdropKey || ""}`;
      // Temporal jitter changes the ray matrices every frame. Only stable
      // camera motion should invalidate the accumulated samples.
      const historyViewProj = frame?.historyViewProj || frame?.viewProj;
      const historyInvViewProj = frame?.historyViewProj ? null : frame?.invViewProj;
      const camMoved =
        Boolean(frame && frame.cameraDirty) ||
        mat4Changed(lastViewProj, historyViewProj) ||
        mat4Changed(lastInvViewProj, historyInvViewProj || undefined) ||
        vec3Changed(lastCameraPos, frame && frame.cameraPos);
      const lightsChanged = lastLightHash !== "" && lightHash !== lastLightHash;
      const geomChanged = geomHash !== "" && lastGeometryHash !== "" && geomHash !== lastGeometryHash;

      const bvhSwapped = lastBVHHandle !== null && activeBVH !== lastBVHHandle;
      const topoAdvanced = hasBVHEpochs && hasSeenBVHEpochs && !bvhSwapped && bvhTopoEpoch > lastTopologyEpoch;
      const instAdvanced = hasBVHEpochs && hasSeenBVHEpochs && !bvhSwapped && bvhInstEpoch > lastInstanceEpoch;
      const dirtyAdvanced = hasBVHEpochs && hasSeenBVHEpochs && !bvhSwapped && bvhDirtyEpoch > lastDirtyEpoch;
      const anyBVHChange = bvhSwapped || pendingBVHReset || topoAdvanced || instAdvanced || dirtyAdvanced;
      const configuredRetention = Math.max(0, Math.min(1, frame?.dynamicHistoryRetention ?? cfg.dynamicHistoryRetention ?? 0.25));

      currentDynamicRetention = 1.0;
      currentDynamicMask = 0;
      currentDynamicFlags = 0;
      currentDynamicEpoch = bvhDirtyEpoch;

      let triggeredReason = "";
      let attenuatedThisFrame = false;
      if (camMoved) triggeredReason = "camera";
      else if (lightsChanged) triggeredReason = "lights";
      else if (geomChanged) triggeredReason = "geometry";
      else if (bvhSwapped || pendingBVHReset) triggeredReason = "bvh";
      else if (topoAdvanced || ((instAdvanced || dirtyAdvanced) && bvhSnapFullReset)) triggeredReason = "bvh-topology";
      else if (instAdvanced || dirtyAdvanced) {
        if (configuredRetention <= 0.001) {
          triggeredReason = "bvh-instance";
        } else {
          attenuatedThisFrame = true;
          const hasPerInstanceMask = bvhSnapMask !== 0 && bvhSnapMask !== 0xffffffff;
          currentDynamicRetention = configuredRetention;
          currentDynamicMask = bvhSnapMask !== 0 ? bvhSnapMask : 0xffffffff;
          currentDynamicFlags = PT_DYN_ATTENUATE | (hasPerInstanceMask ? PT_DYN_PER_INSTANCE : 0);
          lastDirtyInstanceMask = currentDynamicMask;
          lastHistoryAttenuation = configuredRetention;
          historyInvalidations++;
          resetReason = "bvh-attenuate";
          if (sampleCount > 1) sampleCount = Math.max(1, Math.floor(sampleCount * configuredRetention));
        }
      }

      if (triggeredReason) {
        const isBVHReset = triggeredReason === "bvh" || triggeredReason === "bvh-topology" || triggeredReason === "bvh-instance";
        if (sampleCount > 0) resets++;
        sampleCount = 0;
        resetReason = triggeredReason;
        if (isBVHReset || anyBVHChange) {
          const isInstOnlyReset = triggeredReason === "bvh-instance" && bvhSnapMask !== 0 && bvhSnapMask !== 0xffffffff;
          currentDynamicRetention = 0.0;
          currentDynamicMask = isInstOnlyReset ? bvhSnapMask : 0xffffffff;
          currentDynamicFlags = PT_DYN_FULL_RESET | (isInstOnlyReset ? PT_DYN_PER_INSTANCE : 0);
          lastDirtyInstanceMask = currentDynamicMask;
          lastHistoryAttenuation = 0.0;
          historyInvalidations++;
        } else {
          lastDirtyInstanceMask = 0;
          lastHistoryAttenuation = 0.0;
        }
      } else if (!attenuatedThisFrame) {
        lastDirtyInstanceMask = 0;
        lastHistoryAttenuation = 1.0;
      }

      lastBVHHandle = activeBVH;
      pendingBVHReset = false;
      if (hasBVHEpochs) {
        hasSeenBVHEpochs = true;
        lastTopologyEpoch = bvhTopoEpoch;
        lastInstanceEpoch = bvhInstEpoch;
        lastDirtyEpoch = bvhDirtyEpoch;
      }

      if (historyViewProj && historyViewProj.length >= 16) {
        if (!lastViewProj) lastViewProj = new Float32Array(16);
        for (let i = 0; i < 16; i++) lastViewProj[i] = Number(historyViewProj[i]) || 0;
      }
      if (historyInvViewProj && historyInvViewProj.length >= 16) {
        if (!lastInvViewProj) lastInvViewProj = new Float32Array(16);
        for (let i = 0; i < 16; i++) lastInvViewProj[i] = Number(historyInvViewProj[i]) || 0;
      } else lastInvViewProj = null;
      effectivePrevViewProj = (frame && frame.prevViewProj) || (hasPrevRayViewProj ? prevRayViewProjBuf : frame?.viewProj);
      if (frame && frame.cameraPos && frame.cameraPos.length >= 3) {
        if (!lastCameraPos) lastCameraPos = [0, 0, 0];
        lastCameraPos[0] = frame.cameraPos[0] ?? 0;
        lastCameraPos[1] = frame.cameraPos[1] ?? 0;
        lastCameraPos[2] = frame.cameraPos[2] ?? 0;
      }
      lastLightHash = lightHash;
      lastGeometryHash = geomHash;

      prepare();

      const getBlitBG = (pipe: any, srcView: any, dstView: any): any => {
        if (lastBlitBG && lastBlitSrcView === srcView && lastBlitDstView === dstView) return lastBlitBG;
        lastBlitSrcView = srcView;
        lastBlitDstView = dstView;
        lastBlitBG = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer, offset: 0, size: PT_UNIFORM_FLOATS * 4 } },
            { binding: 1, resource: srcView },
            { binding: 2, resource: dstView },
          ],
        });
        return lastBlitBG;
      };

      const wgX = Math.ceil(cfg.width / 8);
      const wgY = Math.ceil(cfg.height / 8);

      const converged = cfg.progressive && cfg.maxFrames > 0 && sampleCount >= cfg.maxFrames;
      if (converged && !(frame && frame.forceRender)) {
        if (frame && frame.hdrOutputView && accumA) {
          writeUniforms(frame, 1);
          const blitPass = beginCompute(encoder, "pt-blit-hdr", frame);
          const pipe = pipelines.blitHDR;
          blitPass.setPipeline(pipe);
          blitPass.setBindGroup(0, getBlitBG(pipe, accumA.view, frame.hdrOutputView));
          blitPass.dispatchWorkgroups(wgX, wgY, 1);
          blitPass.end();
        }
        if (frame?.viewProj && frame.viewProj.length >= 16) {
          for (let i = 0; i < 16; i++) prevRayViewProjBuf[i] = frame.viewProj[i] ?? 0;
          hasPrevRayViewProj = true;
        }
        frameIndex++;
        return true;
      }

      const historyValid = sampleCount > 0;
      if (!cfg.progressive) sampleCount = 0;
      const sampleTotal = cfg.progressive && cfg.maxFrames > 0 && !frame?.forceRender
        ? Math.min(cfg.samplesPerPixel, cfg.maxFrames - sampleCount) : cfg.samplesPerPixel;
      writeUniforms(frame, sampleTotal, historyValid);
      for (let sampleSubIndex = 0; sampleSubIndex < sampleTotal; sampleSubIndex++) {
        currentSampleSubIndex = sampleSubIndex;
        sampleCount++;

        // Clear queue counters in encoder order for every subsample; queue writes issued
        // while recording would otherwise all target the same counter state.
        if (typeof encoder.clearBuffer === "function") {
          encoder.clearBuffer(pathQueueA, 0, PATH_QUEUE_HEADER);
        } else {
          device.queue.writeBuffer(pathQueueA, 0, zeroCounters);
        }

      // 1. Primary Raygen + G-Buffer
      {
        const pass = beginCompute(encoder, "pt-raygen", frame);
        const pipe = pipelines.raygen;
        pass.setPipeline(pipe);
        pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe));
        pass.setBindGroup(1, cachedBG("raygen|" + giFlip + "|" + imageKey, () => device.createBindGroup({
          layout: pipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
            { binding: 1, resource: { buffer: gbufferBuffer } },
            { binding: 2, resource: { buffer: pathQueueA } },
            { binding: 3, resource: { buffer: giResCurr } },
            { binding: 4, resource: directTex!.view },
            { binding: 5, resource: indirectTex!.view },
            { binding: 6, resource: { buffer: lightBuffer } },
            { binding: 7, resource: images.backdrop },
          ],
        })));
        pass.dispatchWorkgroups(wgX, wgY, 1);
        pass.end();
      }

      // 2. Direct light: initial candidates, ReSTIR reuse when on, then shade.
      {
        {
          const pass = beginCompute(encoder, "pt-di-init", frame);
          const pipe = pipelines.diInitial;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe, visibilityBVH));
          pass.setBindGroup(1, cachedBG("diInit|" + diFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: { buffer: lightBuffer } },
              { binding: 3, resource: { buffer: diResCurr } },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
        }
        {
          if (cfg.restirDI) {
          const pass = beginCompute(encoder, "pt-di-temporal", frame);
          const pipe = pipelines.diTemporal;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe, materialBVH));
          pass.setBindGroup(1, cachedBG("diTemp|" + diFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: { buffer: lightBuffer } },
              { binding: 3, resource: { buffer: diResCurr } },
              { binding: 4, resource: { buffer: diResPrev } },
              { binding: 5, resource: { buffer: diResTemp } },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
          }
        }
        {
          const pass = beginCompute(encoder, "pt-di-spatial", frame);
          const pipe = pipelines.diSpatial;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe, visibilityBVH));
          pass.setBindGroup(1, cachedBG("diSpat|" + diFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: { buffer: lightBuffer } },
              { binding: 3, resource: { buffer: cfg.restirDI ? diResTemp : diResCurr } },
              { binding: 4, resource: { buffer: cfg.restirDI ? diResCurr : diResTemp } },
              { binding: 5, resource: directTex!.view },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
        }
      }

      // 3. Wavefront Indirect Bounces via Indirect Dispatch
      let qIn = pathQueueA;
      let qOut = pathQueueB;
      // Active counts travel with their queues. Preparation reads only
      // the input header and resets the next output header. Completed rays
      // leave their accumulated value in the one shared indirect image.
      for (let bounce = 0; bounce < cfg.maxBounces; bounce++) {
        {
          const pass = beginCompute(encoder, `pt-prep-ind-${bounce}`, frame);
          const pipe = pipelines.prepIndirect;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, cachedBG("prepInd|" + (qIn === pathQueueA ? 0 : 1), () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: qIn, size: PATH_QUEUE_HEADER } },
              { binding: 1, resource: { buffer: indirectBuffer } },
              { binding: 2, resource: { buffer: qOut, size: PATH_QUEUE_HEADER } },
            ],
          })));
          pass.dispatchWorkgroups(1, 1, 1);
          pass.end();
        }
        {
          const pass = beginCompute(encoder, `pt-extend-${bounce}`, frame);
          const pipe = pipelines.extend;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe));
          const indKey = "extend|" + (qIn === pathQueueA ? 0 : 1) + "|" + giFlip + "|" + imageKey;
          pass.setBindGroup(1, cachedBG(indKey, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 2, resource: { buffer: qIn } },
              { binding: 3, resource: { buffer: qOut } },
              { binding: 5, resource: { buffer: giResCurr } },
              { binding: 6, resource: indirectTex!.view },
              { binding: 1, resource: { buffer: lightBuffer } },
              { binding: 4, resource: images.sampler },
              { binding: 7, resource: images.map },
              { binding: 8, resource: images.ibl },
            ],
          })));
          pass.dispatchWorkgroupsIndirect(indirectBuffer, 0);
          pass.end();
        }
        const tmp = qIn; qIn = qOut; qOut = tmp;
      }

      // 4. ReSTIR GI (Temporal + Spatial)
      if (cfg.restirGI) {
        {
          const pass = beginCompute(encoder, "pt-gi-temporal", frame);
          const pipe = pipelines.giTemporal;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, cachedBG("giTemp|" + giFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: { buffer: giResCurr } },
              { binding: 3, resource: { buffer: giResPrev } },
              { binding: 4, resource: { buffer: giResTemp } },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
        }
        {
          const pass = beginCompute(encoder, "pt-gi-spatial", frame);
          const pipe = pipelines.giSpatial;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, pipe));
          pass.setBindGroup(1, cachedBG("giSpat|" + giFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: { buffer: giResTemp } },
              { binding: 3, resource: { buffer: giResCurr } },
              { binding: 4, resource: indirectTex!.view },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
        }
      }

      // 5. SVGF Spatio-Temporal Variance-Guided Denoiser
      let finalFrameView = indirectTex!.view;
      let finalTag = "ind";
      if (cfg.svgf && !denoiser) {
        {
          const pass = beginCompute(encoder, "pt-svgf-temporal", frame);
          const pipe = pipelines.svgfTemporal;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, cachedBG("svgfTemp|" + svgfFlip, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: directTex!.view },
              { binding: 3, resource: indirectTex!.view },
              { binding: 4, resource: svgfHistA!.view },
              { binding: 5, resource: svgfMomA!.view },
              { binding: 6, resource: svgfHistB!.view },
              { binding: 7, resource: svgfMomB!.view },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
        }
        const tmpH = svgfHistA; svgfHistA = svgfHistB; svgfHistB = tmpH;
        const tmpM = svgfMomA; svgfMomA = svgfMomB; svgfMomB = tmpM;
        svgfFlip ^= 1;

        let srcTex = svgfHistA!;
        let dstTex = svgfPing!;
        let srcTag = "h" + svgfFlip;
        for (let iter = 0; iter < cfg.svgfIterations; iter++) {
          const pass = beginCompute(encoder, `pt-svgf-atrous-${iter}`, frame);
          const pipe = pipelines.svgfAtrous;
          pass.setPipeline(pipe);
          const dstTag = dstTex === svgfPing ? "p0" : "p1";
          const atrousKey = "svgfA|" + iter + "|" + srcTag + "|" + svgfFlip + "|" + dstTag;
          pass.setBindGroup(0, cachedBG(atrousKey, () => device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: mainUniformBuffer, offset: (iter * cfg.samplesPerPixel + currentSampleSubIndex) * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
              { binding: 1, resource: { buffer: gbufferBuffer } },
              { binding: 2, resource: srcTex.view },
              { binding: 3, resource: svgfMomA!.view },
              { binding: 4, resource: dstTex.view },
            ],
          })));
          pass.dispatchWorkgroups(wgX, wgY, 1);
          pass.end();
          srcTex = dstTex;
          srcTag = dstTag;
          dstTex = dstTex === svgfPing ? svgfPong! : svgfPing!;
        }
        finalFrameView = srcTex.view;
        finalTag = srcTag;
      } else {
        const pass = beginCompute(encoder, "pt-combine-direct-indirect", frame);
        const pipe = pipelines.combineDI;
        pass.setPipeline(pipe);
        pass.setBindGroup(0, cachedBG("combineDI", () => device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
            { binding: 1, resource: directTex!.view },
            { binding: 2, resource: indirectTex!.view },
            { binding: 3, resource: svgfPing!.view },
          ],
        })));
        pass.dispatchWorkgroups(wgX, wgY, 1);
        pass.end();
        finalFrameView = svgfPing!.view;
        finalTag = "p0";
      }

      // The trained pass replaces SVGF once the model is ready. The combine
      // pass wrote ping. Reuse pong and the existing accumulation history.
      if (denoiser) {
        denoiser.encode(encoder, {
          noisyView: finalFrameView, historyView: accumA!.view, gbuffer: gbufferBuffer,
          outputView: svgfPong!.view, reset: !historyValid && currentSampleSubIndex === 0,
        });
        finalFrameView = svgfPong!.view;
        finalTag = "neural";
      }

      // 6. Progressive Accumulation
      {
        const pass = beginCompute(encoder, "pt-accumulate", frame);
        const pipe = pipelines.accumulate;
        pass.setPipeline(pipe);
        pass.setBindGroup(0, cachedBG("accum|" + finalTag + "|" + accumFlip, () => device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer, offset: currentSampleSubIndex * PT_UNIFORM_STRIDE, size: PT_UNIFORM_FLOATS * 4 } },
            { binding: 1, resource: finalFrameView },
            { binding: 2, resource: accumA!.view },
            { binding: 3, resource: accumB!.view },
          ],
        })));
        pass.dispatchWorkgroups(wgX, wgY, 1);
        pass.end();
        const tmpA = accumA; accumA = accumB; accumB = tmpA;
        accumFlip ^= 1;
      }
      } // samplesPerPixel loop

      if (frame && frame.hdrOutputView && accumA) {
        const blitPass = beginCompute(encoder, "pt-blit-hdr", frame);
        const pipe = pipelines.blitHDR;
        blitPass.setPipeline(pipe);
        blitPass.setBindGroup(0, getBlitBG(pipe, accumA.view, frame.hdrOutputView));
        blitPass.dispatchWorkgroups(wgX, wgY, 1);
        blitPass.end();
      }

      if (frame?.viewProj && frame.viewProj.length >= 16) {
        for (let i = 0; i < 16; i++) prevRayViewProjBuf[i] = frame.viewProj[i] ?? 0;
        hasPrevRayViewProj = true;
      }
      if (cfg.restirDI) {
        const tmpDI = diResPrev; diResPrev = diResCurr; diResCurr = tmpDI;
        diFlip ^= 1;
      }
      if (cfg.restirGI) {
        const tmpGI = giResPrev; giResPrev = giResCurr; giResCurr = tmpGI;
        giFlip ^= 1;
      }
      frameIndex++;
      return true;
    };

    const buildStats = (): PathTracerStats => {
      const converged = cfg.maxFrames > 0 && sampleCount >= cfg.maxFrames;
      const convergence = cfg.maxFrames > 0 ? Math.min(1, sampleCount / cfg.maxFrames) : 0;
      return {
        enabled: cfg.enabled,
        width: cfg.width,
        height: cfg.height,
        sampleCount,
        maxFrames: cfg.maxFrames,
        converged,
        convergence,
        resets,
        resetReason,
        geometryHash: lastGeometryHash,
        lightHash: lastLightHash,
        bvhTopologyEpoch: lastTopologyEpoch,
        bvhInstanceEpoch: lastInstanceEpoch,
        bvhDirtyEpoch: lastDirtyEpoch,
        bvhDirtyInstanceMask: lastDirtyInstanceMask,
        historyAttenuation: lastHistoryAttenuation,
        historyInvalidations,
        frameIndex,
        maxBounces: cfg.maxBounces,
        lightCount: packed.count,
        restirDI: cfg.restirDI,
        restirGI: cfg.restirGI,
        svgf: cfg.svgf && !denoiser,
        neuralDenoise: denoiseState,
        neuralError: denoiseError,
        progressive: cfg.progressive,
      };
    };

    return {
      prepare,
      setBVH: (handle: any) => { bvhHandle = handle; hasSeenBVHEpochs = false; pendingBVHReset = true; sampleCount = 0; resetReason = "bvh"; },
      setLights: (lights: PathTracerLightInput[]) => { setLights(lights); sampleCount = 0; resetReason = "lights"; },
      loadDenoiseWeights,
      resetAccumulation: (reason = "manual", countReset = false) => {
        if (countReset && sampleCount > 0) resets++;
        sampleCount = 0;
        resetReason = reason;
      },
      render,
      resize: (width: number, height: number) => {
        if (disposed) return;
        const [w, h] = pathTracerResolution(device, Math.max(1, width | 0), Math.max(1, height | 0));
        if (w === cfg.width && h === cfg.height) return;
        cfg.width = w;
        cfg.height = h;
        allocResolutionResources(w, h);
      },
      outputView: () => (accumA ? accumA.view : null),
      directView: () => (directTex ? directTex.view : null),
      indirectView: () => (indirectTex ? indirectTex.view : null),
      getConfig: () => cfg,
      getStats: buildStats,
      getAccelerationStructureCapability: () => describeAccelerationStructure(bvhHandle, device),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        request?.abort();
        request = null;
        denoiser?.dispose();
        denoiser = null;
        mainUniformBuffer.destroy?.();
        lightBuffer.destroy?.();
        blanks.forEach((t) => t.destroy?.());
        indirectBuffer.destroy?.();
        gbufferBuffer?.destroy?.();
        pathQueueA?.destroy?.(); pathQueueB?.destroy?.();
        diResPrev?.destroy?.(); diResCurr?.destroy?.(); diResTemp?.destroy?.();
        giResPrev?.destroy?.(); giResCurr?.destroy?.(); giResTemp?.destroy?.();
        directTex?.tex.destroy?.(); indirectTex?.tex.destroy?.();
        svgfHistA?.tex.destroy?.(); svgfHistB?.tex.destroy?.();
        svgfMomA?.tex.destroy?.(); svgfMomB?.tex.destroy?.();
        svgfPing?.tex.destroy?.(); svgfPong?.tex.destroy?.();
        accumA?.tex.destroy?.(); accumB?.tex.destroy?.();
        bgCache.clear();
        lastBlitSrcView = lastBlitDstView = lastBlitBG = null;
        if (fallbackBVH && typeof fallbackBVH.dispose === "function") fallbackBVH.dispose();
        pipelines = {};
      },
      isDisposed: () => disposed,
    };
  }

  const devicePTState = new WeakMap<object, {
    controller: PathTracerController | null;
    bvhSync: any;
    configKey: string;
  }>();

  function resolvePTOwnerKey(ownerOrCtx: any, device?: any): object | null {
    if (ownerOrCtx && typeof ownerOrCtx === "object") {
      if (ownerOrCtx.owner && typeof ownerOrCtx.owner === "object") return ownerOrCtx.owner;
      if (ownerOrCtx.resources && typeof ownerOrCtx.resources === "object") {
        return ownerOrCtx.resources.owner || ownerOrCtx.resources;
      }
      if (!device) return ownerOrCtx;
    }
    return (device && typeof device === "object") ? device : null;
  }

  function disposePathTracerResources(ownerOrDevice?: any): void {
    const key = resolvePTOwnerKey(ownerOrDevice);
    if (!key) return;
    const entry = devicePTState.get(key);
    if (!entry) return;
    entry.controller?.dispose();
    entry.bvhSync?.dispose?.();
    devicePTState.delete(key);
  }

  function renderPathTracerFrame(ctx: any): Record<string, any> {
    if (!ctx || typeof ctx !== "object") return { rendered: false, reason: "missing-ctx" };
    const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
    if (!device || !isSupported(device, ctx.adapter)) return { rendered: false, reason: "unsupported" };

    const env = ctx.environment || (ctx.bundle && ctx.bundle.environment) || {};
    const bundlePT = env.pathTracer;
    const rawCfg = ctx.config || ctx.pathTracer || bundlePT || {};
    const explicitRun = Boolean(ctx.config || ctx.pathTracer || ctx.forceEnable);
    if (rawCfg.enabled === false || (!explicitRun && bundlePT && bundlePT.enabled !== true)) {
      return { rendered: false, reason: "disabled" };
    }

    const width = Math.max(1, (ctx.width ?? rawCfg.width ?? 1280) | 0);
    const height = Math.max(1, (ctx.height ?? rawCfg.height ?? 720) | 0);
    const mergedCfg: Partial<PathTracerConfig> = {
      ...rawCfg,
      enabled: rawCfg.enabled !== false,
      width,
      height,
    };
    const normCfg = normalizeConfig(mergedCfg);
    const cfgKey = [
      normCfg.maxBounces,
      normCfg.samplesPerPixel,
      normCfg.maxFrames,
      normCfg.restirDI ? 1 : 0,
      normCfg.restirGI ? 1 : 0,
      normCfg.svgf ? normCfg.svgfIterations : 0,
      normCfg.progressive ? 1 : 0,
      normCfg.neuralDenoise ? 1 : 0,
      normCfg.denoiseModel,
    ].join("|");

    const ownerKey = resolvePTOwnerKey(ctx, device) || device;
    let state = devicePTState.get(ownerKey);
    if (!state) {
      state = { controller: null, bvhSync: null, configKey: "" };
      devicePTState.set(ownerKey, state);
    }

    const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
    let activeBVH = ctx.bvh || null;
    let geometryHash = ctx.geometryHash || "";
    if (!activeBVH && bvhApi && typeof bvhApi.createSceneSync === "function") {
      if (!state.bvhSync || state.bvhSync.isDisposed?.()) {
        state.bvhSync = bvhApi.createSceneSync(device, { labelPrefix: "gosx-pt-bvh-" });
      }
      const sceneInput = ctx.scene || ctx.bundle || {
        meshes: ctx.meshes,
        meshObjects: ctx.meshObjects,
        instancedMeshes: ctx.instancedMeshes,
        instances: ctx.instances,
        triangles: ctx.triangles,
        materials: ctx.materials,
      };
      const syncRes = state.bvhSync.sync(sceneInput);
      activeBVH = syncRes.handle;
      geometryHash = ctx.geometryHash != null ? String(ctx.geometryHash) : (syncRes.geometryHash || geometryHash);
    }

    const scene = packScene({ ...ctx.bundle, environment: env }, ctx.lights || ctx.bundle?.lights, ctx.probeSH);
    if (!state.controller || state.controller.isDisposed() || state.configKey !== cfgKey) {
      state.controller?.dispose();
      state.controller = createController(device, {
        config: mergedCfg,
        onResourceReady: ctx.onResourceReady || ctx.owner?.gpuRes?.textureCache?._gosxGeneration?.onResourceReady,
        host: ctx.host || (ctx.inlineTiming != null ? { inlineTiming: Boolean(ctx.inlineTiming) } : undefined),
        bvh: activeBVH,
      });
      state.configKey = cfgKey;
    } else {
      state.controller.resize(width, height);
    }

    if (ctx.reset === true) state.controller.resetAccumulation();

    const previousStats = state.controller.getStats();
    const prevResets = previousStats.resets;
    const ownEncoder = !ctx.encoder;
    const encoder = ctx.encoder || device.createCommandEncoder({ label: "gosx-pt-frame" });
    const cam = ctx.camera || {};
    const useEpochs = Boolean(activeBVH && (typeof activeBVH.getDirtyEpochs === "function" || typeof activeBVH.getDirtyEpoch === "function"));
    const frameInput: PathTracerFrameInput = {
      host: ctx.host || (ctx.inlineTiming != null ? { inlineTiming: Boolean(ctx.inlineTiming) } : undefined),
      invViewProj: ctx.invViewProj,
      viewProj: ctx.viewProj,
      prevViewProj: ctx.prevViewProj,
      historyViewProj: ctx.historyViewProj,
      cameraPos: ctx.cameraPos || (cam.x != null ? [cam.x, cam.y ?? 1.5, cam.z ?? 4] : undefined),
      cameraForward: ctx.cameraForward,
      cameraRight: ctx.cameraRight,
      cameraUp: ctx.cameraUp,
      cameraDirty: ctx.cameraDirty,
      forceRender: ctx.forceRender,
      geometryHash: ctx.geometryHash != null ? String(ctx.geometryHash) : (useEpochs ? undefined : (geometryHash || undefined)),
      dynamicHistoryRetention: ctx.dynamicHistoryRetention,
      bvh: activeBVH,
      scene,
      backdropView: ctx.colorView,
      backdropKey: JSON.stringify([env.sky, env.envMap]),
      imageLight: ctx.imageLight,
      envIntensity: env.envIntensity,
      envRotation: env.envRotation,
      radianceTransport: ctx.radianceTransport || rawCfg.radianceTransport,
      radianceQueries: ctx.radianceQueries,
      radianceSamples: ctx.radianceSamples,
      radianceReservoirs: ctx.radianceReservoirs,
      radianceSecondaryVertices: ctx.radianceSecondaryVertices,
      radianceCascadeView: ctx.radianceCascadeView,
      visBuffer: ctx.visBuffer,
      radianceGeneration: ctx.radianceGeneration,
      hdrOutputView: ctx.hdrOutputView || ctx.outputView,
      timestampWrites: ctx.timestampWrites,
    };

    const geometryHashAvailable = typeof frameInput.geometryHash === "string" && frameInput.geometryHash.length > 0;
    if (geometryHashAvailable && !previousStats.geometryHash && previousStats.sampleCount > 0) {
      state.controller.resetAccumulation("geometry", true);
    }
    const rendered = state.controller.render(encoder, frameInput);
    if (ownEncoder && rendered && device.queue && typeof device.queue.submit === "function") {
      device.queue.submit([encoder.finish()]);
    }

    const stats = state.controller.getStats();
    return {
      rendered,
      converged: stats.converged,
      convergence: stats.convergence,
      sampleCount: stats.sampleCount,
      maxFrames: stats.maxFrames,
      geometryHash: geometryHash || stats.geometryHash,
      lightHash: stats.lightHash,
      resetTriggered: stats.resets > prevResets,
      resetReason: stats.resetReason,
      outputView: ctx.hdrOutputView || ctx.outputView || state.controller.outputView(),
      directView: state.controller.directView(),
      indirectView: state.controller.indirectView(),
      radianceCascadeView: frameInput.radianceCascadeView,
      controller: state.controller,
      stats,
    };
  }

  (window as any).__gosx_scene3d_pathtracer_wgpu_api = {
    isSupported,
    defaultConfig,
    createController,
    describeAccelerationStructure,
    renderPathTracerFrame,
    disposePathTracerResources,
    WGSL_PT_TYPES,
    WGSL_PT_BSDF,
    WGSL_PT_RAYGEN_PRIMARY,
    WGSL_PT_RESTIR_DI_INITIAL,
    WGSL_PT_RESTIR_DI_TEMPORAL,
    WGSL_PT_RESTIR_DI_SPATIAL,
    WGSL_PT_PREPARE_INDIRECT,
    WGSL_PT_PROMOTE_QUEUE,
    WGSL_PT_COMBINE,
    WGSL_PT_WAVEFRONT_EXTEND,
    WGSL_PT_RESTIR_GI_TEMPORAL,
    WGSL_PT_RESTIR_GI_SPATIAL,
    WGSL_PT_SVGF_TEMPORAL,
    WGSL_PT_SVGF_ATROUS,
    WGSL_PT_ACCUMULATE,
    WGSL_PT_BLIT_HDR,
  };
})();
