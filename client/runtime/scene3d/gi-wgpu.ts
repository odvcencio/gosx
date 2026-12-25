// WebGPU Tier-1 Real-Time Global Illumination:
//   - Radiance Cascades (directional multi-level cascade probing + far-to-near merging)
//   - DDGI Irradiance Probe Volumes (Fibonacci BVH ray tracing + octahedral irradiance/Chebyshev distance atlases)
//   - Combined near-field RC + far-field DDGI screen-space indirect GI resolve
//
// Exposed via window.__gosx_scene3d_gi_wgpu_api.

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

interface GICascadeConfig {
  enabled: boolean;
  cascadeCount: number;
  baseProbeSpacing: number;
  baseRaysPerProbe: number;
  branchingFactor: number;
  intervalBase: number;
  maxRayDistance: number;
}

interface GIDDGIConfig {
  enabled: boolean;
  gridDims: [number, number, number];
  origin: [number, number, number];
  probeSpacing: [number, number, number];
  raysPerProbe: number;
  irradianceProbeSize: number;
  distanceProbeSize: number;
  hysteresis: number;
  normalBias: number;
  chebyshevBias: number;
  multiBounce: number;
  scrolling: boolean;
  rayBudget: number;
  scrollUpdateDivisor: number;
}

interface GIConfig {
  enabled: boolean;
  mode: string;
  width: number;
  height: number;
  rcWeight: number;
  ddgiWeight: number;
  indirectStrength: number;
  ssrEnabled: boolean;
  ssrRoughnessLimit: number;
  ssrMaxSteps: number;
  ssrMaxDistance: number;
  ssrThickness: number;
  ssrStrength: number;
  requireAlbedo?: boolean;
  nrcEnabled?: boolean;
  cascades: GICascadeConfig;
  ddgi: GIDDGIConfig;
}

interface GIHostOptions {
  inlineTiming?: boolean;
}

interface GICreateOptions {
  config?: Partial<GIConfig> & {
    cascadeCount?: number;
    probeSpacing?: number | [number, number, number];
    raysPerProbe?: number;
    hysteresis?: number;
    cascades?: Partial<GICascadeConfig>;
    ddgi?: Partial<GIDDGIConfig>;
  };
  host?: GIHostOptions;
  bvh?: any;
  radianceTransport?: RadianceTransportBridge;
  labelPrefix?: string;
}

interface GIFrameInput {
  scene?: { data: Float32Array; hash: string }; // lights and environment, packed
  host?: GIHostOptions;
  viewProj?: Float32Array | number[];
  invViewProj?: Float32Array | number[];
  cameraPos?: [number, number, number];
  frameIndex?: number;
  /** Frames since the scene last changed. Left out, the scene counts as changing. */
  stillFrames?: number;
  bvh?: any;
  depthView?: any;
  sharedHiZView?: any;
  sharedHiZMipCount?: number;
  sharedHiZWidth?: number;
  sharedHiZHeight?: number;
  normalView?: any;
  albedoView?: any;
  hdrColorView?: any;
  hdrOutputView?: any;
  indirectStrength?: number;
  ssrEnabled?: boolean;
  ssrRoughnessLimit?: number;
  geometryHash?: string | number;
  invalidateDDGI?: boolean;
  radianceTransport?: RadianceTransportBridge;
  radianceQueries?: any;
  radianceSamples?: any;
  radianceReservoirs?: any;
  radianceSecondaryVertices?: any;
  radianceCascadeView?: any;
  visBuffer?: any;
  radianceGeneration?: number;
  nrcController?: any;
  neuralRadianceCache?: any;
  nrc?: any;
  timestampWrites?: Record<string, unknown>;
}

interface GIStats {
  width: number;
  height: number;
  cascadeCount: number;
  probeCount: number;
  raysPerProbe: number;
  indirectStrength: number;
  frameIndex: number;
  rcEnabled: boolean;
  ddgiEnabled: boolean;
  ssrEnabled: boolean;
  ssrPasses: number;
  compositePasses: number;
  albedoSource: string;
  ddgiScrolling: boolean;
  ddgiOrigin: [number, number, number];
  ddgiScrollOffset: [number, number, number];
  ddgiDirtyProbes: number;
  ddgiUpdatedProbes: number;
  ddgiRayBudget: number;
  ddgiFullFrameRays: number;
  ddgiDispatchedRays: number;
  ddgiInvalidationCount: number;
}

interface GIController {
  prepare: () => void;
  setBVH: (bvhHandle: any) => void;
  invalidateDDGI: () => void;
  update: (encoder: any, frame?: GIFrameInput) => boolean;
  resolve: (encoder: any, frame?: GIFrameInput) => boolean;
  traceSSR: (encoder: any, frame?: GIFrameInput) => boolean;
  compositeHDR: (encoder: any, frame?: GIFrameInput) => boolean;
  renderFrame: (encoder: any, frame?: GIFrameInput) => boolean;
  resize: (width: number, height: number) => void;
  outputView: () => any;
  ssrView: () => any;
  compositeView: () => any;
  rcResolvedView: () => any;
  irradianceAtlasView: () => any;
  distanceAtlasView: () => any;
  getConfig: () => GIConfig;
  getStats: () => GIStats;
  getAccelerationStructureCapability: () => AccelerationStructureCapability;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const GI_UNIFORM_FLOATS = 56; // Include GIParams.rcParams and GIParams.atlasParams.

  function describeAccelerationStructure(bvh: any, device?: any): AccelerationStructureCapability {
    const accelerationStructure = bvh?.accelerationStructure || bvh?.hardwareAccelerationStructure || null;
    const hasRayQuery = Boolean(device?.features?.has?.("ray-query") || device?.features?.has?.("ray-tracing"));
    const rayQueryReady = Boolean(accelerationStructure && hasRayQuery && accelerationStructure.ready !== false);
    return { traceBackend: rayQueryReady ? "hardware-ray-query" : "software-bvh", rayQueryReady, softwareBVHFallback: true, accelerationStructure: rayQueryReady ? accelerationStructure : null };
  }

  function octahedralSignNotZero(v: number): number {
    return v >= 0.0 ? 1.0 : -1.0;
  }

  function octahedralEncode(nx: number, ny: number, nz: number): [number, number] {
    const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    if (l1 <= 1e-12) return [0.5, 0.5];
    let ox = nx / l1;
    let oy = ny / l1;
    if (nz < 0.0) {
      const tx = (1.0 - Math.abs(oy)) * octahedralSignNotZero(ox);
      const ty = (1.0 - Math.abs(ox)) * octahedralSignNotZero(oy);
      ox = tx;
      oy = ty;
    }
    return [ox * 0.5 + 0.5, oy * 0.5 + 0.5];
  }

  function octahedralDecode(u: number, v: number): [number, number, number] {
    const fx = u * 2.0 - 1.0;
    const fy = v * 2.0 - 1.0;
    const fz = 1.0 - Math.abs(fx) - Math.abs(fy);
    let x = fx;
    let y = fy;
    if (fz < 0.0) {
      x = (1.0 - Math.abs(fy)) * octahedralSignNotZero(fx);
      y = (1.0 - Math.abs(fx)) * octahedralSignNotZero(fy);
    }
    const len = Math.hypot(x, y, fz) || 1.0;
    return [x / len, y / len, fz / len];
  }

  const WGSL_GI_COMMON = [
    "const GI_PI: f32 = 3.14159265;",
    "const GI_TWO_PI: f32 = 6.28318530;",
    "struct GIParams {",
    "    invViewProj: mat4x4f,",
    "    cameraPos: vec4f,",      // xyz, frameIndex
    "    screenSize: vec4f,",     // w, h, rcWeight, ddgiWeight
    "    probeBlend: vec4f,",     // usual share of a new update, -, -, -
    "    intervalMeta: vec4f,",   // -, -, -, intervalBase
    "    rayMeta: vec4f,",        // -, -, -, maxRayDist
    "    ddgiOrigin: vec4f,",     // xyz, hysteresis
    "    ddgiSpacing: vec4f,",    // xyz, normalBias
    "    ddgiGrid: vec4u,",       // nx, ny, nz, raysPerProbe
    "    rcParams: vec4u,",       // cascadeCount, baseProbeSpacing, baseRays, branchingFactor
    "    atlasParams: vec4u,",    // irrProbeSize, distProbeSize, cascadeIdx, reserved
    "};",
    "fn giSignNotZero(v: vec2f) -> vec2f {",
    "    return vec2f(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));",
    "}",
    "fn giOctEncode(n: vec3f) -> vec2f {",
    "    let l1 = abs(n.x) + abs(n.y) + abs(n.z);",
    "    var p = n.xy / max(l1, 1e-8);",
    "    if (n.z < 0.0) {",
    "        p = (1.0 - abs(p.yx)) * giSignNotZero(p);",
    "    }",
    "    return p * 0.5 + 0.5;",
    "}",
    "fn giOctDecode(uv: vec2f) -> vec3f {",
    "    var f = uv * 2.0 - 1.0;",
    "    var n = vec3f(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));",
    "    let t = clamp(-n.z, 0.0, 1.0);",
    "    n.x += select(t, -t, n.x >= 0.0);",
    "    n.y += select(t, -t, n.y >= 0.0);",
    "    return normalize(n);",
    "}",
    "fn giFibonacciSphere(idx: u32, count: u32, frame: u32) -> vec3f {",
    "    let golden = 2.39996323;",
    "    let i = f32(idx) + 0.5;",
    "    let z = 1.0 - 2.0 * i / max(f32(count), 1.0);",
    "    let r = sqrt(max(0.0, 1.0 - z * z));",
    "    let phi = golden * i + f32(frame % 256u) * 0.61803399;",
    "    return normalize(vec3f(r * cos(phi), z, r * sin(phi)));",
    "}",
    "fn giReconstructWorld(uv: vec2f, depth: f32, invVP: mat4x4f) -> vec3f {",
    "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "    let wp = invVP * ndc;",
    "    return wp.xyz / max(abs(wp.w), 1e-6) * sign(wp.w);",
    "}",
  ].join("\n");

  function ddgiWrapCoord(c: number, dim: number): number {
    const d = Math.max(1, dim | 0);
    const r = (c | 0) % d;
    const w = r < 0 ? r + d : r;
    return w === 0 ? 0 : w;
  }

  function ddgiLogicalToRingCoord(
    lx: number,
    ly: number,
    lz: number,
    scroll: [number, number, number],
    grid: [number, number, number],
  ): [number, number, number] {
    return [
      ddgiWrapCoord((lx | 0) + (scroll[0] | 0), grid[0]),
      ddgiWrapCoord((ly | 0) + (scroll[1] | 0), grid[1]),
      ddgiWrapCoord((lz | 0) + (scroll[2] | 0), grid[2]),
    ];
  }

  function ddgiRingToLogicalCoord(
    rx: number,
    ry: number,
    rz: number,
    scroll: [number, number, number],
    grid: [number, number, number],
  ): [number, number, number] {
    return [
      ddgiWrapCoord((rx | 0) - (scroll[0] | 0), grid[0]),
      ddgiWrapCoord((ry | 0) - (scroll[1] | 0), grid[1]),
      ddgiWrapCoord((rz | 0) - (scroll[2] | 0), grid[2]),
    ];
  }

  function ddgiSnapOrigin(
    cameraPos: [number, number, number],
    grid: [number, number, number],
    spacing: [number, number, number],
  ): { scroll: [number, number, number]; origin: [number, number, number] } {
    const sx = Math.max(0.25, spacing[0]);
    const sy = Math.max(0.25, spacing[1]);
    const sz = Math.max(0.25, spacing[2]);
    const cx = Math.floor((cameraPos[0] ?? 0) / sx) - Math.floor(grid[0] * 0.5);
    const cy = Math.floor((cameraPos[1] ?? 0) / sy) - Math.floor(grid[1] * 0.5);
    const cz = Math.floor((cameraPos[2] ?? 0) / sz) - Math.floor(grid[2] * 0.5);
    return {
      scroll: [cx, cy, cz],
      origin: [cx * sx, cy * sy, cz * sz],
    };
  }

  // The first vector belongs to the current atlases, the second to the next trace.
  // Negative w excludes an inside probe. Positive w resets temporal blending.
  const WGSL_DDGI_PROBE = `
// nextOffset.w counts the updates since the probe last started over.
struct DDGIProbe { baked: vec4f, nextOffset: vec4f, };
struct DDGIScrollParams { scroll: vec4i, budget: vec4u, };
fn ddgiDue(p: DDGIProbe, index: u32, frame: u32) -> bool {
    return p.baked.w >= 0.0 || any(p.baked.xyz != p.nextOffset.xyz) || ((index + frame) & 7u) == 0u;
}
fn ddgiLogicalToRing(logicalCoord: vec3i, scroll: vec3i, grid: vec3i) -> vec3u {
    let r = (logicalCoord + scroll) % grid;
    return vec3u(select(r, r + grid, r < vec3i(0)));
}
fn ddgiRingToLogical(ringCoord: vec3i, scroll: vec3i, grid: vec3i) -> vec3i {
    let l = (ringCoord - scroll) % grid;
    return select(l, l + grid, l < vec3i(0));
}
`;

  // Use the same ray distances and Fibonacci directions as the trace. One
  // invocation owns each probe. No CPU readback or second ray budget.
  const WGSL_DDGI_CLASSIFY = WGSL_GI_COMMON + WGSL_DDGI_PROBE + `
@group(0) @binding(0) var<uniform> giParams: GIParams;
@group(0) @binding(1) var<storage, read> rays: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> probes: array<DDGIProbe>;
@group(0) @binding(3) var<uniform> ddgiScroll: DDGIScrollParams;
@group(0) @binding(4) var<storage, read> ddgiUpdateList: array<u32>;
@compute @workgroup_size(64) fn ddgiClassify(@builtin(global_invocation_id) gid: vec3u) {
    let dims = giParams.ddgiGrid;
    let totalProbes = dims.x * dims.y * dims.z;
    let scrolling = ddgiScroll.scroll.w != 0;
    let activeProbes = select(totalProbes, ddgiScroll.budget.x, scrolling);
    if (gid.x >= activeProbes) { return; }
    var idx = gid.x;
    var isDirty = false;
    if (scrolling) {
        let packed = ddgiUpdateList[gid.x];
        idx = packed & 0x7fffffffu;
        isDirty = (packed & 0x80000000u) != 0u;
    }
    if (idx >= totalProbes) { return; }
    let prev = probes[idx];
    let frame = u32(giParams.cameraPos.w);
    if (!isDirty && !ddgiDue(prev, idx, frame)) { return; }
    let spacing = giParams.ddgiSpacing.xyz;
    let pitch = min(spacing.x, min(spacing.y, spacing.z));
    let offset = select(prev.nextOffset.xyz, vec3f(0.0), isDirty);
    var closestFront = giParams.rayMeta.w;
    var closestBack = giParams.rayMeta.w;
    var front = 0u;
    var back = 0u;
    var backs = 0u;
    for (var r = 0u; r < dims.w; r++) {
        let d = rays[idx * dims.w + r].w;
        if (d < 0.0) {
            // Trace encodes a backface as -0.2 times the hit distance.
            let depth = -5.0 * d;
            if (depth < closestBack) { closestBack = depth; back = r; }
            backs++;
        } else if (d < closestFront) {
            closestFront = d;
            front = r;
        }
    }
    let inside = backs * 4u > dims.w;
    var candidate = offset;
    if (inside) {
        candidate += giFibonacciSphere(back, dims.w, frame) * (closestBack + 0.05 * pitch) / spacing;
    } else if (closestFront < pitch * 0.10) {
        candidate -= giFibonacciSphere(front, dims.w, frame) * (pitch * 0.12 - closestFront) / spacing;
    } else if (closestFront > length(offset * spacing) + pitch * 0.20) {
        candidate = vec3f(0.0);
    }
    // Keep trilinear neighbors in their own cells, including anisotropic grids.
    candidate *= 0.45 / max(length(candidate), 0.45);
    if (distance(offset, candidate) < 0.005) { candidate = offset; }
    let reset = isDirty || prev.baked.w < 0.0 || any(prev.baked.xyz != offset);
    let state = select(select(0.0, 1.0, reset), -1.0, inside);
    let updates = select(min(prev.nextOffset.w + 1.0, 255.0), 1.0, reset);
    probes[idx] = DDGIProbe(vec4f(offset, state), vec4f(candidate, updates));
}
`;

  const WGSL_DDGI_SAMPLE = [
    WGSL_DDGI_PROBE,
    "fn ddgiProbeCoordToAtlasUV(probeCoord: vec3u, octUV: vec2f, grid: vec3u, probeTexels: u32) -> vec2f {",
    "    let tileSize = f32(probeTexels + 2u);",
    "    let index = probeCoord.x + grid.x * (probeCoord.y + grid.y * probeCoord.z);",
    "    let cols = min(grid.x * grid.y, 128u);",
    "    let probeIndexX = index % cols;",
    "    let probeIndexY = index / cols;",
    "    let atlasW = f32(cols) * tileSize;",
    "    let atlasH = f32((grid.x * grid.y * grid.z + cols - 1u) / cols) * tileSize;",
    "    let pixel = vec2f(f32(probeIndexX) * tileSize + 1.0, f32(probeIndexY) * tileSize + 1.0) + octUV * f32(probeTexels);",
    "    return pixel / vec2f(atlasW, atlasH);",
    "}",
    "fn ddgiSampleVolume(",
    "    worldPos: vec3f, normal: vec3f, viewDir: vec3f,",
    "    irrAtlas: texture_2d<f32>, distAtlas: texture_2d<f32>, linearSamp: sampler,",
    "    origin: vec3f, spacing: vec3f, grid: vec3u, normalBias: f32, chebBias: f32, irrSize: u32, distSize: u32,",
    "    scrollOffset: vec3i",
    ") -> vec4f {",
    "    let n = normalize(normal);",
    "    let v = normalize(viewDir);",
    "    let biasedPos = worldPos + (n * 0.65 + v * 0.35) * normalBias;",
    "    let gridFloat = (biasedPos - origin) / max(spacing, vec3f(0.001));",
    "    let baseCoord = vec3i(floor(gridFloat));",
    "    let alpha = clamp(gridFloat - vec3f(baseCoord), vec3f(0.0), vec3f(1.0));",
    "    let maxCoord = vec3i(grid) - vec3i(1);",
    "    let probeCellSpacing = max(abs(spacing), vec3f(1e-5));",
    "    let worldGridPos = (worldPos - origin) / probeCellSpacing;",
    "    let outsideOffset = max(max(-worldGridPos, worldGridPos - vec3f(maxCoord)), vec3f(0.0));",
    "    let outsideDistance = max(max(outsideOffset.x, outsideOffset.y), outsideOffset.z);",
    "    if (outsideDistance >= 1.0) { return vec4f(0.0); }",
    "    let volumeFade = 1.0 - smoothstep(0.0, 1.0, outsideDistance);",
    "    let irrOct = giOctEncode(normalize(normal));",
    "    var sumIrr = vec3f(0.0);",
    "    var sumWeight = 0.0;",
    "    for (var i = 0; i < 8; i = i + 1) {",
    "        let offset = vec3i(i & 1, (i >> 1) & 1, (i >> 2) & 1);",
    "        let probeCoord = clamp(baseCoord + offset, vec3i(0), maxCoord);",
    "        let ringCoord = ddgiLogicalToRing(probeCoord, scrollOffset, vec3i(grid));",
    "        let ix = ringCoord.x + grid.x * (ringCoord.y + grid.y * ringCoord.z);",
    "        let state = ddgiProbes[ix].baked;",
    "        if (state.w < 0.0) { continue; }",
    "        let probePos = origin + (vec3f(probeCoord) + state.xyz) * spacing;",
    "        let trilinear = select(1.0 - alpha.x, alpha.x, offset.x == 1) *",
    "                        select(1.0 - alpha.y, alpha.y, offset.y == 1) *",
    "                        select(1.0 - alpha.z, alpha.z, offset.z == 1);",
    "        let toProbe = probePos - worldPos;",
    "        let distToProbe = length(toProbe);",
    "        let dirToProbe = toProbe / max(distToProbe, 1e-5);",
    "        let backface = pow(max(0.0001, (dot(dirToProbe, normal) + 1.0) * 0.5), 2.0) + 0.2;",
    "        let distOct = giOctEncode(-dirToProbe);",
    "        let distUV = ddgiProbeCoordToAtlasUV(ringCoord, distOct, grid, distSize);",
    "        let moments = textureSampleLevel(distAtlas, linearSamp, distUV, 0.0).rg;",
    "        var chebWeight = 1.0;",
    "        if (distToProbe > moments.x) {",
    "            let variance = max(abs(moments.y - moments.x * moments.x), chebBias);",
    "            let d = distToProbe - moments.x;",
    "            chebWeight = clamp(variance / (variance + d * d), 0.0, 1.0);",
    "            chebWeight = max(chebWeight * chebWeight * chebWeight * chebWeight, 0.0001);",
    "        }",
    // A probe must fade to nothing at the edge of its cell, or the edge shows.
    // The tiny rest counts only where every nearer probe is inside a solid.
    "        let w = max(trilinear, 0.0001) * backface * chebWeight;",
    "        let irrUV = ddgiProbeCoordToAtlasUV(ringCoord, irrOct, grid, irrSize);",
    "        let irr = textureSampleLevel(irrAtlas, linearSamp, irrUV, 0.0).rgb;",
    "        sumIrr += irr * w;",
    "        sumWeight += w;",
    "    }",
    "    return vec4f(sumIrr / max(sumWeight, 1e-5), select(0.0, volumeFade, sumWeight > 0.0));",
    "}",
  ].join("\n");

  function buildBVHPrefixWGSL(): string {
    const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
    if (bvhApi && typeof bvhApi.buildTraversalWGSL === "function") {
      return bvhApi.buildTraversalWGSL({ group: 0, baseBinding: 0, mode: "stackless" });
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
      "fn bvhTraceStacklessClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit { return BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u); }",
      "fn bvhTraceAnyHit(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> bool { return false; }",
      "fn bvhSampleSurface(hit: BVHHit, rayDir: vec3f) -> BVHSurfaceSample { return BVHSurfaceSample(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), vec2f(0.0), hit.materialIndex, 1u); }",
    ].join("\n");
  }

  // The lights and environment uniform and the diffuse light of a traced surface.
  const tracedSurfaceWGSL = (binding: number): string => [
    (window as any).__gosx_scene3d_bvh_wgpu_api?.SCENE_WGSL || "",
    `@group(1) @binding(${binding}) var<uniform> traced: GosxTraced;`,
    "fn giSurfaceLight(P: vec3f, N: vec3f, albedo: vec3f) -> vec3f {",
    "    var sum = vec3f(0.0);",
    "    for (var i = 0u; i < traced.count.x; i += 1u) {",
    "        let s = gosxTracedSample(i, P, vec2f(0.5));",
    "        let ndl = max(dot(N, s.L), 0.0);",
    "        if (ndl * dot(s.radiance, vec3f(1.0)) > 0.0 && !bvhTraceAnyHit(P + N * 0.01, s.L, 0.005, min(s.dist - 0.02, giParams.rayMeta.w))) { sum += s.radiance * ndl; }",
    "    }",
    "    return albedo * (sum / GI_PI + gosxTracedHemisphere(N));",
    "}",
  ].join("\n");

  function buildDDGITraceWGSL(): string {
    return [
      buildBVHPrefixWGSL(),
      WGSL_GI_COMMON,
      WGSL_DDGI_SAMPLE,
      "@group(1) @binding(0) var<uniform> giParams: GIParams;",
      "@group(1) @binding(1) var<storage, read_write> ddgiRayResults: array<vec4f>;",
      "@group(1) @binding(2) var prevIrradianceAtlas: texture_2d<f32>;",
      "@group(1) @binding(3) var prevDistanceAtlas: texture_2d<f32>;",
      "@group(1) @binding(4) var atlasSampler: sampler;",
      "@group(1) @binding(5) var<storage, read> ddgiProbes: array<DDGIProbe>;",
      "@group(1) @binding(6) var<uniform> ddgiScroll: DDGIScrollParams;",
      "@group(1) @binding(7) var<storage, read> ddgiUpdateList: array<u32>;",
      tracedSurfaceWGSL(8),
      "@compute @workgroup_size(64, 1, 1) fn ddgiTrace(@builtin(global_invocation_id) gid: vec3u) {",
      "    let raysPerProbe = max(giParams.ddgiGrid.w, 1u);",
      "    let totalProbes = giParams.ddgiGrid.x * giParams.ddgiGrid.y * giParams.ddgiGrid.z;",
      "    let scrolling = ddgiScroll.scroll.w != 0;",
      "    let activeProbes = select(totalProbes, ddgiScroll.budget.x, scrolling);",
      "    let rayIdx = gid.x;",
      "    let slotIdx = gid.y;",
      "    if (rayIdx >= raysPerProbe || slotIdx >= activeProbes) { return; }",
      "    var probeIdx = slotIdx;",
      "    var isDirty = false;",
      "    if (scrolling) {",
      "        let packed = ddgiUpdateList[slotIdx];",
      "        probeIdx = packed & 0x7fffffffu;",
      "        isDirty = (packed & 0x80000000u) != 0u;",
      "    }",
      "    if (probeIdx >= totalProbes) { return; }",
      "    let probe = ddgiProbes[probeIdx];",
      "    if (!isDirty && !ddgiDue(probe, probeIdx, u32(giParams.cameraPos.w))) { return; }",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let px = probeIdx % nx;",
      "    let py = (probeIdx / nx) % ny;",
      "    let pz = probeIdx / (nx * ny);",
      "    let ringCoord = vec3i(i32(px), i32(py), i32(pz));",
      "    let logicalCoord = select(ringCoord, ddgiRingToLogical(ringCoord, ddgiScroll.scroll.xyz, vec3i(giParams.ddgiGrid.xyz)), scrolling);",
      "    let probeOffset = select(probe.nextOffset.xyz, vec3f(0.0), isDirty);",
      "    let probePos = giParams.ddgiOrigin.xyz + (vec3f(logicalCoord) + probeOffset) * giParams.ddgiSpacing.xyz;",
      "    let rayDir = giFibonacciSphere(rayIdx, raysPerProbe, u32(giParams.cameraPos.w));",
      "    let hit = bvhTraceStacklessClosest(probePos, rayDir, 0.01, giParams.rayMeta.w);",
      "    var radiance = vec3f(0.0);",
      "    var outDist = giParams.rayMeta.w;",
      "    if (hit.hit != 0u) {",
      "        let surf = bvhSampleSurface(hit, rayDir);",
      "        let mat = bvhMaterials[surf.materialIndex];",
      "        if (surf.frontFace == 0u) {",
      "            outDist = -hit.t * 0.2;",
      "        } else {",
      "            outDist = hit.t;",
      "            let hitPos = probePos + rayDir * hit.t;",
      "            let direct = giSurfaceLight(hitPos, surf.normal, mat.baseColorOpacity.rgb);",
      "            let emissive = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
      "            let multiBounceIrr = ddgiSampleVolume(hitPos, surf.normal, -rayDir, prevIrradianceAtlas, prevDistanceAtlas, atlasSampler, giParams.ddgiOrigin.xyz, giParams.ddgiSpacing.xyz, giParams.ddgiGrid.xyz, giParams.ddgiSpacing.w, 0.05, giParams.atlasParams.x, giParams.atlasParams.y, ddgiScroll.scroll.xyz);",
      "            let safeBounce = min(max(multiBounceIrr.rgb * multiBounceIrr.w, vec3f(0.0)), vec3f(1.0));",
      "            radiance = direct + emissive + mat.baseColorOpacity.rgb * safeBounce * 0.65;",
      "        }",
      "    }",
      "    ddgiRayResults[probeIdx * raysPerProbe + rayIdx] = vec4f(radiance, outDist);",
      "}",
    ].join("\n");
  }

  // Few rays reach a small bright object: one in some frames, none in the rest.
  // Such a hit looks like a change of light, so a probe follows a difference
  // fast only when it is well above the noise of its rays. error is the squared
  // standard error of this frame's light, and noise is half of the usual one.
  // The result is the share of the new light, between slow and fast, and the
  // noise to remember.
  const WGSL_DDGI_ADAPT = `
fn ddgiAdapt(light: f32, old: f32, error: f32, noise: f32, updates: f32, slow: f32, fast: f32) -> vec2f {
    let fresh = 0.25 * error;
    let usual = noise * noise;
    let delta = abs(light - old);
    let certain = smoothstep(2.0, 4.0, delta / max(sqrt(usual + fresh), 0.0001));
    let shift = certain * smoothstep(0.08, 0.45, delta / max(light, 0.05));
    // The first updates count alike, or the very first one stays visible for long.
    let average = 1.0 / updates;
    let share = max(mix(slow, fast, shift), select(0.0, average, updates < 13.0));
    return vec2f(share, sqrt(mix(usual, fresh, max(shift, max(average, 0.0625)))));
}`;

  function buildDDGIUpdateIrradianceWGSL(): string {
    return [
      WGSL_GI_COMMON,
      "@group(0) @binding(0) var<uniform> giParams: GIParams;",
      "@group(0) @binding(1) var<storage, read> ddgiRayResults: array<vec4f>;",
      WGSL_DDGI_PROBE,
      WGSL_DDGI_ADAPT,
      "@group(0) @binding(4) var<storage, read> ddgiProbes: array<DDGIProbe>;",
      "@group(0) @binding(5) var<uniform> ddgiScroll: DDGIScrollParams;",
      "@group(0) @binding(6) var<storage, read> ddgiScrollFlags: array<u32>;",
      "@group(0) @binding(2) var prevIrrAtlas: texture_2d<f32>;",
      "@group(0) @binding(3) var outIrrAtlas: texture_storage_2d<rgba16float, write>;",
      "var<workgroup> giRayDirections: array<vec3f, 256>;",
      "@compute @workgroup_size(8, 8, 1) fn updateIrradiance(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) localIdx: u32) {",
      "    let dm = textureDimensions(outIrrAtlas);",
      "    let raysPerProbe = min(max(giParams.ddgiGrid.w, 1u), 256u);",
      "    for (var ray = localIdx; ray < raysPerProbe; ray += 64u) { giRayDirections[ray] = giFibonacciSphere(ray, raysPerProbe, u32(giParams.cameraPos.w)); }",
      "    workgroupBarrier();",
      "    let probeSize = giParams.atlasParams.x;",
      "    let tileSize = probeSize + 2u;",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let nz = giParams.ddgiGrid.z;",
      "    let cols = min(nx * ny, 128u);",
      "    if (any(gid.xy >= dm)) { return; }",
      "    let tileX = gid.x / tileSize;",
      "    let tileY = gid.y / tileSize;",
      "    let localX = gid.x % tileSize;",
      "    let localY = gid.y % tileSize;",
      "    let probeIdx = tileX + tileY * cols;",
      "    if (probeIdx >= nx * ny * nz) { return; }",
      "    var scrollFlag = 1u;",
      "    if (ddgiScroll.scroll.w != 0) {",
      "        scrollFlag = ddgiScrollFlags[probeIdx];",
      "        if (scrollFlag == 0u) {",
      "            textureStore(outIrrAtlas, vec2i(gid.xy), textureLoad(prevIrrAtlas, vec2i(gid.xy), 0));",
      "            return;",
      "        }",
      "    }",
      "    let state = ddgiProbes[probeIdx].baked.w;",
      "    if (state < 0.0) { return; }",
      "    var innerX = i32(localX) - 1;",
      "    var innerY = i32(localY) - 1;",
      "    if (localX == 0u || localX == tileSize - 1u || localY == 0u || localY == tileSize - 1u) {",
      "        if (localX == 0u) { innerX = 0; } else if (localX == tileSize - 1u) { innerX = i32(probeSize) - 1; }",
      "        if (localY == 0u) { innerY = 0; } else if (localY == tileSize - 1u) { innerY = i32(probeSize) - 1; }",
      "        if (localX == 0u || localX == tileSize - 1u) { innerY = i32(probeSize) - 1 - innerY; }",
      "        if (localY == 0u || localY == tileSize - 1u) { innerX = i32(probeSize) - 1 - innerX; }",
      "    }",
      "    let octUV = (vec2f(f32(innerX), f32(innerY)) + 0.5) / f32(probeSize);",
      "    let texelDir = giOctDecode(octUV);",
      "    let luma = vec3f(0.2126, 0.7152, 0.0722);",
      "    var sumIrr = vec3f(0.0);",
      "    var sumW = 0.0;",
      "    var squares = vec3f(0.0);", // of the weights, alone and times the light and its square
      "    for (var r = 0u; r < raysPerProbe; r += 1u) {",
      "        let sample = ddgiRayResults[probeIdx * raysPerProbe + r];",
      "        if (sample.w < 0.0) { continue; }",
      "        let rayDir = giRayDirections[r];",
      "        let w = max(dot(texelDir, rayDir), 0.0);",
      // Half floats end at 65504. An infinite probe would never become finite again.
      "        let radiance = min(sample.rgb, vec3f(65000.0));",
      "        let light = dot(radiance, luma);",
      "        sumIrr += radiance * w;",
      "        sumW += w;",
      "        squares += w * w * vec3f(1.0, light, light * light);",
      "    }",
      "    let newIrr = sumIrr / max(sumW, 1e-4);",
      "    let newLight = dot(newIrr, luma);",
      "    let error = max(squares.z + newLight * (newLight * squares.x - 2.0 * squares.y), 0.0) / max(sumW * sumW, 1e-8);",
      "    let prevIrr = textureLoad(prevIrrAtlas, vec2i(gid.xy), 0);",
      "    let updates = select(max(ddgiProbes[probeIdx].nextOffset.w, 1.0), 1.0, giParams.cameraPos.w < 0.5 || state > 0.0 || scrollFlag == 2u);",
      // Alpha is 1 plus the noise: readers clamp it, so 1 and more mean lit.
      "    let adapt = ddgiAdapt(newLight, dot(prevIrr.rgb, luma), error, max(prevIrr.a - 1.0, 0.0), updates, giParams.probeBlend.x, 1.0 - giParams.ddgiOrigin.w * 0.3);",
      "    let blended = mix(prevIrr.rgb, newIrr, adapt.x);",
      "    textureStore(outIrrAtlas, vec2i(gid.xy), vec4f(blended, min(1.0 + adapt.y, 60000.0)));",
      "}",
    ].join("\n");
  }

  function buildDDGIUpdateDistanceWGSL(): string {
    return [
      WGSL_GI_COMMON,
      "@group(0) @binding(0) var<uniform> giParams: GIParams;",
      "@group(0) @binding(1) var<storage, read> ddgiRayResults: array<vec4f>;",
      WGSL_DDGI_PROBE,
      "@group(0) @binding(4) var<storage, read> ddgiProbes: array<DDGIProbe>;",
      "@group(0) @binding(5) var<uniform> ddgiScroll: DDGIScrollParams;",
      "@group(0) @binding(6) var<storage, read> ddgiScrollFlags: array<u32>;",
      "@group(0) @binding(2) var prevDistAtlas: texture_2d<f32>;",
      "@group(0) @binding(3) var outDistAtlas: texture_storage_2d<rgba16float, write>;",
      "var<workgroup> giRayDirections: array<vec3f, 256>;",
      "@compute @workgroup_size(8, 8, 1) fn updateDistance(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) localIdx: u32) {",
      "    let dm = textureDimensions(outDistAtlas);",
      "    let raysPerProbe = min(max(giParams.ddgiGrid.w, 1u), 256u);",
      "    for (var ray = localIdx; ray < raysPerProbe; ray += 64u) { giRayDirections[ray] = giFibonacciSphere(ray, raysPerProbe, u32(giParams.cameraPos.w)); }",
      "    workgroupBarrier();",
      "    let probeSize = giParams.atlasParams.y;",
      "    let tileSize = probeSize + 2u;",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let nz = giParams.ddgiGrid.z;",
      "    let cols = min(nx * ny, 128u);",
      "    if (any(gid.xy >= dm)) { return; }",
      "    let tileX = gid.x / tileSize;",
      "    let tileY = gid.y / tileSize;",
      "    let localX = gid.x % tileSize;",
      "    let localY = gid.y % tileSize;",
      "    let probeIdx = tileX + tileY * cols;",
      "    if (probeIdx >= nx * ny * nz) { return; }",
      "    var scrollFlag = 1u;",
      "    if (ddgiScroll.scroll.w != 0) {",
      "        scrollFlag = ddgiScrollFlags[probeIdx];",
      "        if (scrollFlag == 0u) {",
      "            textureStore(outDistAtlas, vec2i(gid.xy), textureLoad(prevDistAtlas, vec2i(gid.xy), 0));",
      "            return;",
      "        }",
      "    }",
      "    let state = ddgiProbes[probeIdx].baked.w;",
      "    if (state < 0.0) { return; }",
      "    var innerX = i32(localX) - 1;",
      "    var innerY = i32(localY) - 1;",
      "    if (localX == 0u) { innerX = 0; } else if (localX == tileSize - 1u) { innerX = i32(probeSize) - 1; }",
      "    if (localY == 0u) { innerY = 0; } else if (localY == tileSize - 1u) { innerY = i32(probeSize) - 1; }",
      "    if (localX == 0u || localX == tileSize - 1u) { innerY = i32(probeSize) - 1 - innerY; }",
      "    if (localY == 0u || localY == tileSize - 1u) { innerX = i32(probeSize) - 1 - innerX; }",
      "    let octUV = (vec2f(f32(innerX), f32(innerY)) + 0.5) / f32(probeSize);",
      "    let texelDir = giOctDecode(octUV);",
      "    let maxD = max(giParams.ddgiSpacing.x, max(giParams.ddgiSpacing.y, giParams.ddgiSpacing.z)) * 2.0;",
      "    var sumD = 0.0;",
      "    var sumD2 = 0.0;",
      "    var sumW = 0.0;",
      "    for (var r = 0u; r < raysPerProbe; r += 1u) {",
      "        let sample = ddgiRayResults[probeIdx * raysPerProbe + r];",
      "        let d = clamp(abs(sample.w), 0.0, maxD);",
      "        let rayDir = giRayDirections[r];",
      "        let w = pow(max(dot(texelDir, rayDir), 0.0), 16.0);",
      "        sumD += d * w;",
      "        sumD2 += d * d * w;",
      "        sumW += w;",
      "    }",
      "    let newMoments = vec2f(sumD, sumD2) / max(sumW, 1e-4);",
      "    let prevMoments = textureLoad(prevDistAtlas, vec2i(gid.xy), 0).rg;",
      "    let hyst = select(giParams.ddgiOrigin.w, 0.0, giParams.cameraPos.w < 0.5 || state > 0.0 || scrollFlag == 2u);",
      "    let blended = mix(newMoments, prevMoments, hyst);",
      "    textureStore(outDistAtlas, vec2i(gid.xy), vec4f(blended, 0.0, 1.0));",
      "}",
    ].join("\n");
  }

  function buildRCTraceWGSL(): string {
    return [
      buildBVHPrefixWGSL(),
      WGSL_GI_COMMON,
      "@group(1) @binding(0) var<uniform> giParams: GIParams;",
      "@group(1) @binding(1) var depthTex: texture_depth_2d;",
      "@group(1) @binding(2) var normalTex: texture_2d<f32>;",
      "@group(1) @binding(3) var rcOut: texture_storage_2d<rgba16float, write>;",
      tracedSurfaceWGSL(4),
      "fn rcIntervalRange(cascadeIdx: u32, baseLen: f32, branch: u32) -> vec2f {",
      "    let b = f32(max(branch, 2u));",
      "    let p0 = pow(b, f32(cascadeIdx));",
      "    let p1 = p0 * b;",
      "    let t0 = baseLen * (p0 - 1.0) / (b - 1.0);",
      "    let t1 = baseLen * (p1 - 1.0) / (b - 1.0);",
      "    return vec2f(t0, t1);",
      "}",
      "fn rcDirectionFromIndex(dirIdx: u32, dirCount: u32) -> vec3f {",
      "    let cols = max(u32(sqrt(f32(dirCount))), 1u);",
      "    let dx = f32(dirIdx % cols) + 0.5;",
      "    let dy = f32(dirIdx / cols) + 0.5;",
      "    let octUV = vec2f(dx, dy) / f32(cols);",
      "    return giOctDecode(octUV);",
      "}",
      "@compute @workgroup_size(8, 8, 1) fn rcTrace(@builtin(global_invocation_id) gid: vec3u) {",
      "    let dims = textureDimensions(rcOut);",
      "    if (gid.x >= dims.x || gid.y >= dims.y) { return; }",
      "    let cIdx = giParams.atlasParams.z;",
      "    let baseSpace = max(giParams.rcParams.y, 1u);",
      "    let probeSpace = baseSpace << cIdx;",
      "    let branch = max(giParams.rcParams.w, 2u);",
      "    let dirs = max(giParams.rcParams.z, 4u) * u32(pow(f32(branch), f32(cIdx)));",
      "    let dirGrid = max(u32(sqrt(f32(dirs))), 1u);",
      "    let probeXY = gid.xy / dirGrid;",
      "    let dirXY = gid.xy % dirGrid;",
      "    let dirIdx = dirXY.x + dirXY.y * dirGrid;",
      "    let screenPx = clamp(vec2i(probeXY * probeSpace + probeSpace / 2u), vec2i(0), vec2i(giParams.screenSize.xy) - vec2i(1));",
      "    let depth = textureLoad(depthTex, screenPx, 0);",
      "    if (depth >= 0.99999) {",
      "        textureStore(rcOut, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));",
      "        return;",
      "    }",
      "    let uv = (vec2f(screenPx) + 0.5) / giParams.screenSize.xy;",
      "    let worldPos = giReconstructWorld(uv, depth, giParams.invViewProj);",
      "    let nrm = normalize(textureLoad(normalTex, screenPx, 0).xyz * 2.0 - 1.0);",
      "    let dir = rcDirectionFromIndex(dirIdx, dirs);",
      "    let rng = rcIntervalRange(cIdx, giParams.intervalMeta.w, branch);",
      "    let origin = worldPos + nrm * 0.02;",
      "    let hit = bvhTraceStacklessClosest(origin, dir, max(0.005, rng.x), rng.y);",
      "    if (hit.hit != 0u) {",
      "        let surf = bvhSampleSurface(hit, dir);",
      "        let mat = bvhMaterials[surf.materialIndex];",
      "        let hitP = origin + dir * hit.t;",
      "        let direct = giSurfaceLight(hitP, surf.normal, mat.baseColorOpacity.rgb);",
      "        let emis = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
      "        textureStore(rcOut, vec2i(gid.xy), vec4f(min(direct + emis, vec3f(65000.0)), 0.0));",
      "    } else {",
      "        textureStore(rcOut, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));",
      "    }",
      "}",
    ].join("\n");
  }

  const WGSL_RC_MERGE = [
    WGSL_GI_COMMON,
    "@group(0) @binding(0) var<uniform> giParams: GIParams;",
    "@group(0) @binding(1) var nearCascade: texture_2d<f32>;",
    "@group(0) @binding(2) var farCascade: texture_2d<f32>;",
    "@group(0) @binding(3) var mergedOut: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn rcMerge(@builtin(global_invocation_id) gid: vec3u) {",
    "    let nearDims = textureDimensions(mergedOut);",
    "    if (gid.x >= nearDims.x || gid.y >= nearDims.y) { return; }",
    "    let cIdx = giParams.atlasParams.z;",
    "    let branch = max(giParams.rcParams.w, 2u);",
    "    let nearDirs = max(giParams.rcParams.z, 4u) * u32(pow(f32(branch), f32(cIdx)));",
    "    let nearDirGrid = max(u32(sqrt(f32(nearDirs))), 1u);",
    "    let farDirGrid = nearDirGrid * 2u;",
    "    let nearProbe = gid.xy / nearDirGrid;",
    "    let nearDirXY = gid.xy % nearDirGrid;",
    "    let nearVal = textureLoad(nearCascade, vec2i(gid.xy), 0);",
    "    if (nearVal.a <= 0.001) {",
    "        textureStore(mergedOut, vec2i(gid.xy), nearVal);",
    "        return;",
    "    }",
    "    let farDims = vec2i(textureDimensions(farCascade));",
    "    let farMaxProbe = max(farDims / i32(farDirGrid) - vec2i(1), vec2i(0));",
    "    let parentPos = (vec2f(nearProbe) + 0.5) * 0.5 - 0.5;",
    "    let baseP = vec2i(floor(parentPos));",
    "    let frac = clamp(parentPos - vec2f(baseP), vec2f(0.0), vec2f(1.0));",
    "    var farAccum = vec4f(0.0);",
    "    for (var sy = 0; sy < 2; sy = sy + 1) {",
    "        for (var sx = 0; sx < 2; sx = sx + 1) {",
    "            let bilinear = select(1.0 - frac.x, frac.x, sx == 1) * select(1.0 - frac.y, frac.y, sy == 1);",
    "            let pCoord = clamp(baseP + vec2i(sx, sy), vec2i(0), farMaxProbe);",
    "            var dirSum = vec4f(0.0);",
    "            for (var dy = 0u; dy < 2u; dy = dy + 1u) {",
    "                for (var dx = 0u; dx < 2u; dx = dx + 1u) {",
    "                    let fPx = pCoord * i32(farDirGrid) + vec2i(nearDirXY * 2u + vec2u(dx, dy));",
    "                    dirSum += textureLoad(farCascade, clamp(fPx, vec2i(0), farDims - vec2i(1)), 0);",
    "                }",
    "            }",
    "            farAccum += (dirSum * 0.25) * bilinear;",
    "        }",
    "    }",
    "    let outRGB = nearVal.rgb + nearVal.a * farAccum.rgb;",
    "    let outT = nearVal.a * farAccum.a;",
    "    textureStore(mergedOut, vec2i(gid.xy), vec4f(outRGB, outT));",
    "}",
  ].join("\n");

  const WGSL_RC_RESOLVE = [
    WGSL_GI_COMMON,
    "@group(0) @binding(0) var<uniform> giParams: GIParams;",
    "@group(0) @binding(1) var mergedC0: texture_2d<f32>;",
    "@group(0) @binding(2) var depthTex: texture_depth_2d;",
    "@group(0) @binding(3) var normalTex: texture_2d<f32>;",
    "@group(0) @binding(4) var rcResolvedOut: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn rcResolve(@builtin(global_invocation_id) gid: vec3u) {",
    "    let outDims = textureDimensions(rcResolvedOut);",
    "    if (gid.x >= outDims.x || gid.y >= outDims.y) { return; }",
    "    let depth = textureLoad(depthTex, vec2i(gid.xy), 0);",
    "    if (depth >= 0.99999) {",
    "        textureStore(rcResolvedOut, vec2i(gid.xy), vec4f(0.0));",
    "        return;",
    "    }",
    "    let nrm = normalize(textureLoad(normalTex, vec2i(gid.xy), 0).xyz * 2.0 - 1.0);",
    "    let baseSpace = max(giParams.rcParams.y, 1u);",
    "    let dirCount = max(giParams.rcParams.z, 4u);",
    "    let dirGrid = max(u32(sqrt(f32(dirCount))), 1u);",
    "    let c0Dims = vec2i(textureDimensions(mergedC0));",
    "    let maxProbe = max(c0Dims / i32(dirGrid) - vec2i(1), vec2i(0));",
    "    let pFloat = (vec2f(gid.xy) + 0.5) / f32(baseSpace) - 0.5;",
    "    let pBase = vec2i(floor(pFloat));",
    "    let pFrac = clamp(pFloat - vec2f(pBase), vec2f(0.0), vec2f(1.0));",
    "    var irr = vec3f(0.0);",
    "    var wSum = 0.0;",
    "    for (var dy = 0u; dy < dirGrid; dy = dy + 1u) {",
    "        for (var dx = 0u; dx < dirGrid; dx = dx + 1u) {",
    "            let octUV = (vec2f(f32(dx), f32(dy)) + 0.5) / f32(dirGrid);",
    "            let dir = giOctDecode(octUV);",
    "            let ndl = max(dot(nrm, dir), 0.0);",
    "            if (ndl <= 0.0001) { continue; }",
    "            var rad = vec3f(0.0);",
    "            for (var sy = 0; sy < 2; sy = sy + 1) {",
    "                for (var sx = 0; sx < 2; sx = sx + 1) {",
    "                    let bw = select(1.0 - pFrac.x, pFrac.x, sx == 1) * select(1.0 - pFrac.y, pFrac.y, sy == 1);",
    "                    let pCoord = clamp(pBase + vec2i(sx, sy), vec2i(0), maxProbe);",
    "                    let px = pCoord * i32(dirGrid) + vec2i(i32(dx), i32(dy));",
    "                    rad += textureLoad(mergedC0, clamp(px, vec2i(0), c0Dims - vec2i(1)), 0).rgb * bw;",
    "                }",
    "            }",
    "            irr += rad * ndl;",
    "            wSum += ndl;",
    "        }",
    "    }",
    "    textureStore(rcResolvedOut, vec2i(gid.xy), vec4f(irr / max(wSum, 1e-4), 1.0));",
    "}",
  ].join("\n");

  const WGSL_GI_COMBINE = [
    WGSL_GI_COMMON,
    WGSL_DDGI_SAMPLE,
    "@group(0) @binding(0) var<uniform> giParams: GIParams;",
    "@group(0) @binding(1) var rcResolvedTex: texture_2d<f32>;",
    "@group(0) @binding(2) var irrAtlas: texture_2d<f32>;",
    "@group(0) @binding(3) var distAtlas: texture_2d<f32>;",
    "@group(0) @binding(4) var depthTex: texture_depth_2d;",
    "@group(0) @binding(5) var normalTex: texture_2d<f32>;",
    "@group(0) @binding(6) var linearSamp: sampler;",
    "@group(0) @binding(7) var giOut: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(8) var<storage, read> ddgiProbes: array<DDGIProbe>;",
    "@group(0) @binding(9) var<uniform> ddgiScroll: DDGIScrollParams;",
    "@compute @workgroup_size(8, 8, 1) fn giCombine(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = textureDimensions(giOut);",
    "    if (gid.x >= dims.x || gid.y >= dims.y) { return; }",
    "    let depth = textureLoad(depthTex, vec2i(gid.xy), 0);",
    "    if (depth >= 0.99999) {",
    "        textureStore(giOut, vec2i(gid.xy), vec4f(0.0));",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(dims);",
    "    let worldPos = giReconstructWorld(uv, depth, giParams.invViewProj);",
    "    let normal = normalize(textureLoad(normalTex, vec2i(gid.xy), 0).xyz * 2.0 - 1.0);",
    "    let viewDir = normalize(giParams.cameraPos.xyz - worldPos);",
    "    let wRC = giParams.screenSize.z;",
    "    let wDDGI = giParams.screenSize.w;",
    "    var rcIrr = vec3f(0.0);",
    "    if (wRC > 0.0) { rcIrr = textureLoad(rcResolvedTex, vec2i(gid.xy), 0).rgb; }",
    "    var ddgiIrr = vec3f(0.0);",
    "    if (wDDGI > 0.0) {",
    "        let sampleIrr = ddgiSampleVolume(worldPos, normal, viewDir, irrAtlas, distAtlas, linearSamp, giParams.ddgiOrigin.xyz, giParams.ddgiSpacing.xyz, giParams.ddgiGrid.xyz, giParams.ddgiSpacing.w, 0.05, giParams.atlasParams.x, giParams.atlasParams.y, ddgiScroll.scroll.xyz);",
    "        ddgiIrr = sampleIrr.rgb;",
    "        if (sampleIrr.w < 1.0) { ddgiIrr *= sampleIrr.w; }",
    "    }",
    "    let wSum = max(wRC + wDDGI, 1e-4);",
    "    let combined = (rcIrr * wRC + ddgiIrr * wDDGI) / wSum;",
    "    textureStore(giOut, vec2i(gid.xy), vec4f(combined, 1.0));",
    "}",
  ].join("\n");

  const WGSL_GI_HIZ_INIT = [
    "@group(0) @binding(0) var depthTex: texture_depth_2d;",
    "@group(0) @binding(1) var hizOut: texture_storage_2d<r32float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn initHiZ(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dstDims = textureDimensions(hizOut);",
    "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
    "    let srcDims = vec2i(textureDimensions(depthTex));",
    "    let p = clamp(vec2i(gid.xy), vec2i(0), srcDims - vec2i(1));",
    "    let d = textureLoad(depthTex, p, 0);",
    "    textureStore(hizOut, vec2i(gid.xy), vec4f(d, 0.0, 0.0, 0.0));",
    "}",
  ].join("\n");

  const WGSL_GI_HIZ_MIP = [
    "@group(0) @binding(0) var prevMip: texture_2d<f32>;",
    "@group(0) @binding(1) var nextMip: texture_storage_2d<r32float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn mipHiZ(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dstDims = textureDimensions(nextMip);",
    "    if (gid.x >= dstDims.x || gid.y >= dstDims.y) { return; }",
    "    let srcDims = vec2i(textureDimensions(prevMip));",
    "    let dstDimsI = vec2i(dstDims);",
    "    let srcX0 = i32(gid.x * u32(srcDims.x) / u32(dstDimsI.x));",
    "    let srcX1 = i32(((gid.x + 1u) * u32(srcDims.x) + u32(dstDimsI.x) - 1u) / u32(dstDimsI.x));",
    "    let srcY0 = i32(gid.y * u32(srcDims.y) / u32(dstDimsI.y));",
    "    let srcY1 = i32(((gid.y + 1u) * u32(srcDims.y) + u32(dstDimsI.y) - 1u) / u32(dstDimsI.y));",
    "    var m = textureLoad(prevMip, clamp(vec2i(srcX0, srcY0), vec2i(0), srcDims - vec2i(1)), 0).r;",
    "    for (var sy = srcY0; sy < min(srcY1, srcDims.y); sy++) {",
    "        for (var sx = srcX0; sx < min(srcX1, srcDims.x); sx++) {",
    "            m = min(m, textureLoad(prevMip, vec2i(sx, sy), 0).r);",
    "        }",
    "    }",
    "    textureStore(nextMip, vec2i(gid.xy), vec4f(m, 0.0, 0.0, 0.0));",
    "}",
  ].join("\n");

  const WGSL_GI_SSR_TRACE = [
    WGSL_GI_COMMON,
    WGSL_DDGI_SAMPLE,
    "struct GISSRParams {",
    "    viewProj: mat4x4f,",
    "    invViewProj: mat4x4f,",
    "    cameraPos: vec4f,",       // xyz, frameIndex
    "    ssrSettings: vec4f,",     // x: maxDist, y: thickness, z: roughLimit, w: strength
    "    screenMeta: vec4f,",      // x: w, y: h, z: maxSteps, w: hizMipCount
    "    reserved0: vec4f,",
    "    indirect: vec4f,",      // -, -, -, indirectStrength
    "    reserved1: vec4f,",
    "    ddgiOrigin: vec4f,",      // xyz, hysteresis
    "    ddgiSpacing: vec4f,",     // xyz, normalBias
    "    ddgiGrid: vec4u,",        // nx, ny, nz, raysPerProbe
    "    atlasParams: vec4u,",     // irrSize, distSize, 0, 0
    "};",
    "@group(0) @binding(0) var<uniform> ssrParams: GISSRParams;",
    "@group(0) @binding(1) var depthTex: texture_depth_2d;",
    "@group(0) @binding(2) var normalRoughTex: texture_2d<f32>;",
    "@group(0) @binding(3) var hizTex: texture_2d<f32>;",
    "@group(0) @binding(4) var hdrColorTex: texture_2d<f32>;",
    "@group(0) @binding(5) var irrAtlas: texture_2d<f32>;",
    "@group(0) @binding(6) var distAtlas: texture_2d<f32>;",
    "@group(0) @binding(7) var linearSamp: sampler;",
    "@group(0) @binding(8) var ssrOut: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(9) var<storage, read> ddgiProbes: array<DDGIProbe>;",
    "@group(0) @binding(10) var<uniform> ddgiScroll: DDGIScrollParams;",
    "fn giProjectWorldUVZ(wp: vec3f) -> vec3f {",
    "    let clip = ssrParams.viewProj * vec4f(wp, 1.0);",
    "    if (clip.w <= 1e-5) { return vec3f(-1.0); }",
    "    let ndc = clip.xyz / clip.w;",
    "    return vec3f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z);",
    "}",
    "fn giReadHiZ(uv: vec2f, mip: i32) -> f32 {",
    "    let maxMip = max(0, i32(ssrParams.screenMeta.w) - 1);",
    "    let m = clamp(mip, 0, maxMip);",
    "    let dims = vec2i(textureDimensions(hizTex, m));",
    "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
    "    return textureLoad(hizTex, px, m).r;",
    "}",
    "@compute @workgroup_size(8, 8, 1) fn giSSRTrace(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = vec2i(textureDimensions(ssrOut));",
    "    if (i32(gid.x) >= dims.x || i32(gid.y) >= dims.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let depth = textureLoad(depthTex, px, 0);",
    "    if (depth >= 0.99999) {",
    "        textureStore(ssrOut, px, vec4f(0.0));",
    "        return;",
    "    }",
    "    let uv = (vec2f(px) + 0.5) / vec2f(dims);",
    "    let nr = textureLoad(normalRoughTex, px, 0);",
    "    let N = normalize(select(vec3f(0.0, 0.0, 1.0), nr.xyz * 2.0 - 1.0, dot(nr.xyz * 2.0 - 1.0, nr.xyz * 2.0 - 1.0) > 1e-8));",
    "    let roughness = clamp(select(nr.a, 0.25, nr.a <= 0.0001), 0.04, 1.0);",
    "    let worldPos = giReconstructWorld(uv, depth, ssrParams.invViewProj);",
    "    let V = normalize(ssrParams.cameraPos.xyz - worldPos);",
    "    let R = normalize(reflect(-V, N));",
    "    let iblFallback = vec3f(0.0);",
    "    var glossyFallback = iblFallback;",
    "    if (ssrParams.ddgiGrid.w > 0u) {",
    "        let ddgiFallback = ddgiSampleVolume(worldPos, R, V, irrAtlas, distAtlas, linearSamp, ssrParams.ddgiOrigin.xyz, ssrParams.ddgiSpacing.xyz, ssrParams.ddgiGrid.xyz, ssrParams.ddgiSpacing.w, 0.05, ssrParams.atlasParams.x, ssrParams.atlasParams.y, ddgiScroll.scroll.xyz);",
    "        glossyFallback = mix(iblFallback, ddgiFallback.rgb, 0.7 * ddgiFallback.w);",
    "    }",
    "    let roughLimit = max(ssrParams.ssrSettings.z, 0.05);",
    "    if (roughness >= roughLimit) {",
    "        textureStore(ssrOut, px, vec4f(glossyFallback * ssrParams.ssrSettings.w, 0.0));",
    "        return;",
    "    }",
    "    let maxDist = max(ssrParams.ssrSettings.x, 0.5);",
    "    let thickness = max(ssrParams.ssrSettings.y, 0.005);",
    "    let maxSteps = i32(clamp(ssrParams.screenMeta.z, 4.0, 64.0));",
    "    let stepLen = maxDist / f32(maxSteps);",
    "    let rayStart = worldPos + N * 0.03;",
    "    var hit = false;",
    "    var prevT = 0.0;",
    "    var hitT = 0.0;",
    "    var hitUV = vec2f(0.0);",
    "    let hizMip = select(0, 1, ssrParams.screenMeta.w > 1.5);",
    "    for (var i = 1; i <= maxSteps; i = i + 1) {",
    "        let curT = (f32(i) / f32(maxSteps)) * maxDist;",
    "        let sampleP = rayStart + R * curT;",
    "        let proj = giProjectWorldUVZ(sampleP);",
    "        if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z < 0.0 || proj.z > 1.0) { break; }",
    "        let hizD = giReadHiZ(proj.xy, hizMip);",
    "        if (proj.z > hizD) {",
    "            let finePx = clamp(vec2i(proj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));",
    "            let fineD = textureLoad(depthTex, finePx, 0);",
    "            if (fineD < 0.99999 && proj.z >= fineD) {",
    "                let surfP = giReconstructWorld(proj.xy, fineD, ssrParams.invViewProj);",
    "                if (length(sampleP - surfP) < max(thickness, stepLen * 1.15)) {",
    "                    hit = true;",
    "                    hitT = curT;",
    "                    hitUV = proj.xy;",
    "                    break;",
    "                }",
    "            }",
    "        }",
    "        prevT = curT;",
    "    }",
    "    if (hit) {",
    "        var lo = prevT;",
    "        var hi = hitT;",
    "        for (var b = 0; b < 4; b = b + 1) {",
    "            let mid = 0.5 * (lo + hi);",
    "            let midProj = giProjectWorldUVZ(rayStart + R * mid);",
    "            if (midProj.x < 0.0 || midProj.x > 1.0 || midProj.y < 0.0 || midProj.y > 1.0) { break; }",
    "            let fPx = clamp(vec2i(midProj.xy * vec2f(dims)), vec2i(0), dims - vec2i(1));",
    "            let fD = textureLoad(depthTex, fPx, 0);",
    "            if (midProj.z >= fD && fD < 0.99999) { hi = mid; hitUV = midProj.xy; hitT = mid; } else { lo = mid; }",
    "        }",
    "        let edgeDist = min(min(hitUV.x, 1.0 - hitUV.x), min(hitUV.y, 1.0 - hitUV.y));",
    "        let edgeFade = clamp(smoothstep(0.0, 0.15, edgeDist), 0.0, 1.0);",
    "        let distFade = 1.0 - smoothstep(maxDist * 0.65, maxDist, hitT);",
    "        let roughFade = 1.0 - smoothstep(roughLimit * 0.6, roughLimit, roughness);",
    "        let conf = clamp(edgeFade * distFade * roughFade, 0.0, 1.0);",
    "        let ssrCol = textureSampleLevel(hdrColorTex, linearSamp, hitUV, 0.0).rgb;",
    "        let outSpec = mix(glossyFallback, ssrCol, conf) * ssrParams.ssrSettings.w;",
    "        textureStore(ssrOut, px, vec4f(outSpec, conf));",
    "        return;",
    "    }",
    "    textureStore(ssrOut, px, vec4f(glossyFallback * ssrParams.ssrSettings.w, 0.0));",
    "}",
  ].join("\n");

  const WGSL_GI_COMPOSITE_HDR = [
    WGSL_GI_COMMON,
    "struct GICompositeParams {",
    "    viewProj: mat4x4f,",
    "    invViewProj: mat4x4f,",
    "    cameraPos: vec4f,",
    "    ssrSettings: vec4f,",
    "    screenMeta: vec4f,",
    "    reserved0: vec4f,",
    "    indirect: vec4f,",      // -, -, -, indirectStrength
    "    reserved1: vec4f,",
    "    ddgiOrigin: vec4f,",
    "    ddgiSpacing: vec4f,",
    "    ddgiGrid: vec4u,",
    "    atlasParams: vec4u,",
    "};",
    "@group(0) @binding(0) var<uniform> compParams: GICompositeParams;",
    "@group(0) @binding(1) var hdrInTex: texture_2d<f32>;",
    "@group(0) @binding(2) var giDiffuseTex: texture_2d<f32>;",
    "@group(0) @binding(3) var ssrSpecTex: texture_2d<f32>;",
    "@group(0) @binding(4) var albedoTex: texture_2d<f32>;",
    "@group(0) @binding(5) var normalRoughTex: texture_2d<f32>;",
    "@group(0) @binding(6) var depthTex: texture_depth_2d;",
    "@group(0) @binding(7) var hdrOutTex: texture_storage_2d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn giCompositeHDR(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = vec2i(textureDimensions(hdrOutTex));",
    "    if (i32(gid.x) >= dims.x || i32(gid.y) >= dims.y) { return; }",
    "    let px = vec2i(gid.xy);",
    "    let baseHDR = textureLoad(hdrInTex, px, 0);",
    "    let depth = textureLoad(depthTex, px, 0);",
    "    if (depth >= 0.99999) {",
    "        textureStore(hdrOutTex, px, baseHDR);",
    "        return;",
    "    }",
    "    let uv = (vec2f(px) + 0.5) / vec2f(dims);",
    "    let worldPos = giReconstructWorld(uv, depth, compParams.invViewProj);",
    "    let nr = textureLoad(normalRoughTex, px, 0);",
    "    let N = normalize(select(vec3f(0.0, 0.0, 1.0), nr.xyz * 2.0 - 1.0, dot(nr.xyz * 2.0 - 1.0, nr.xyz * 2.0 - 1.0) > 1e-8));",
    "    let V = normalize(compParams.cameraPos.xyz - worldPos);",
    "    let NoV = clamp(dot(N, V), 0.0, 1.0);",
    "    let rough = clamp(select(nr.a, 0.25, nr.a <= 0.0001), 0.04, 1.0);",
    "    let fresnel = vec3f(0.04) + (max(vec3f(1.0 - rough), vec3f(0.04)) - vec3f(0.04)) * pow(1.0 - NoV, 5.0);",
    "    let albedo = textureLoad(albedoTex, px, 0).rgb;",
    "    let diffGI = textureLoad(giDiffuseTex, px, 0).rgb;",
    "    let specGI = textureLoad(ssrSpecTex, px, 0).rgb;",
    "    let indirectStrength = max(compParams.indirect.w, 0.0);",
    "    let indirectColor = clamp((diffGI * albedo * (vec3f(1.0) - fresnel) + specGI * fresnel) * indirectStrength, vec3f(0.0), vec3f(64.0));",
    "    textureStore(hdrOutTex, px, vec4f(max(baseHDR.rgb + indirectColor, vec3f(0.0)), baseHDR.a));",
    "}",
  ].join("\n");

  function buildCascadeConfig(input?: Partial<GICascadeConfig>): GICascadeConfig {
    const src = input || {};
    return {
      enabled: src.enabled !== false,
      cascadeCount: Math.max(1, Math.min(6, (src.cascadeCount ?? 4) | 0)),
      baseProbeSpacing: Math.max(1, Math.min(8, (src.baseProbeSpacing ?? 2) | 0)),
      baseRaysPerProbe: Math.max(4, Math.min(16, (src.baseRaysPerProbe ?? 4) | 0)),
      branchingFactor: Math.max(2, Math.min(4, (src.branchingFactor ?? 4) | 0)),
      intervalBase: src.intervalBase != null ? Math.max(0.05, src.intervalBase) : 0.75,
      maxRayDistance: src.maxRayDistance != null ? Math.max(1.0, src.maxRayDistance) : 128.0,
    };
  }

  function buildDDGIConfig(input?: Partial<GIDDGIConfig>): GIDDGIConfig {
    const src = input || {};
    const gd = src.gridDims || [8, 4, 8];
    const sp = src.probeSpacing || [3, 2, 3];
    // Centred on the world origin, with one layer of probes below it.
    const orig = src.origin || [-((gd[0] ?? 8) - 1) * (sp[0] ?? 3) / 2, -(sp[1] ?? 2), -((gd[2] ?? 8) - 1) * (sp[2] ?? 3) / 2];
    const scrolling = Boolean(src.scrolling);
    const defaultDivisor = scrolling ? 3 : 1;
    const rawDivisor = src.scrollUpdateDivisor != null ? Number(src.scrollUpdateDivisor) : defaultDivisor;
    const scrollUpdateDivisor = Number.isFinite(rawDivisor)
      ? Math.max(1, Math.min(16, Math.round(rawDivisor)))
      : defaultDivisor;
    const rawBudget = src.rayBudget != null ? Number(src.rayBudget) : 0;
    const rayBudget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.max(1, Math.floor(rawBudget)) : 0;
    return {
      enabled: src.enabled !== false,
      gridDims: [
        Math.max(2, Math.min(32, (gd[0] ?? 8) | 0)),
        Math.max(2, Math.min(16, (gd[1] ?? 4) | 0)),
        Math.max(2, Math.min(32, (gd[2] ?? 8) | 0)),
      ],
      origin: [orig[0], orig[1], orig[2]],
      probeSpacing: [Math.max(0.25, sp[0] ?? 3), Math.max(0.25, sp[1] ?? 2), Math.max(0.25, sp[2] ?? 3)],
      raysPerProbe: Math.max(16, Math.min(256, (src.raysPerProbe ?? 64) | 0)),
      irradianceProbeSize: Math.max(4, Math.min(16, (src.irradianceProbeSize ?? 8) | 0)),
      distanceProbeSize: Math.max(8, Math.min(32, (src.distanceProbeSize ?? 16) | 0)),
      hysteresis: Math.max(0.0, Math.min(0.99, src.hysteresis ?? 0.97)),
      normalBias: Math.max(0.0, Math.min(1.0, src.normalBias ?? 0.15)),
      chebyshevBias: Math.max(0.001, Math.min(1.0, src.chebyshevBias ?? 0.05)),
      multiBounce: Math.max(0.0, Math.min(1.0, src.multiBounce ?? 0.65)),
      scrolling,
      rayBudget,
      scrollUpdateDivisor,
    };
  }

  // The documented spellings of GIConfig.Mode; anything else is reported once.
  const GI_MODES: Record<string, string> = {
    "": "hybrid", hybrid: "hybrid", "radiance-cascades+ddgi": "hybrid", ddgi: "ddgi",
    "radiance-cascades": "rc", rc: "rc", cascades: "rc",
  };
  const unknownModes = new Set<string>();
  function giMode(value: unknown): string {
    const name = String(value || "").trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(GI_MODES, name)) return GI_MODES[name]!;
    if (!unknownModes.has(name)) {
      unknownModes.add(name);
      console.warn(`[gosx] GI: unknown mode "${name}"; using "hybrid" (also "ddgi" and "radiance-cascades")`);
    }
    return "hybrid";
  }

  function normalizeConfig(input?: GICreateOptions["config"]): GIConfig {
    const src = input || {};
    const mode = giMode(src.mode);
    const cascadesSrc: Partial<GICascadeConfig> = { ...(src.cascades || {}) };
    if (src.cascadeCount != null && cascadesSrc.cascadeCount == null) cascadesSrc.cascadeCount = src.cascadeCount;
    if (mode === "ddgi") cascadesSrc.enabled = false;
    const ddgiSrc: Partial<GIDDGIConfig> = { ...(src.ddgi || {}) };
    if (src.probeSpacing != null && ddgiSrc.probeSpacing == null) {
      ddgiSrc.probeSpacing = Array.isArray(src.probeSpacing)
        ? src.probeSpacing
        : [Number(src.probeSpacing), Number(src.probeSpacing), Number(src.probeSpacing)];
    }
    if (src.raysPerProbe != null && ddgiSrc.raysPerProbe == null) ddgiSrc.raysPerProbe = src.raysPerProbe;
    if (src.hysteresis != null && ddgiSrc.hysteresis == null) ddgiSrc.hysteresis = src.hysteresis;
    if (mode === "rc") ddgiSrc.enabled = false;

    return {
      enabled: src.enabled !== false,
      mode,
      width: Math.max(1, (src.width ?? 640) | 0),
      height: Math.max(1, (src.height ?? 360) | 0),
      rcWeight: Math.max(0, src.rcWeight ?? (mode === "ddgi" ? 0.0 : 0.55)),
      ddgiWeight: Math.max(0, src.ddgiWeight ?? (mode === "rc" ? 0.0 : 0.45)),
      indirectStrength: Math.max(0, src.indirectStrength ?? 1.0),
      ssrEnabled: src.ssrEnabled !== false,
      ssrRoughnessLimit: Math.max(0.05, Math.min(1.0, src.ssrRoughnessLimit ?? 0.65)),
      ssrMaxSteps: Math.max(4, Math.min(64, (src.ssrMaxSteps ?? 32) | 0)),
      ssrMaxDistance: Math.max(0.5, src.ssrMaxDistance ?? 24.0),
      ssrThickness: Math.max(0.005, src.ssrThickness ?? 0.25),
      ssrStrength: Math.max(0, src.ssrStrength ?? 1.0),
      requireAlbedo: Boolean((src as any).requireAlbedo),
      nrcEnabled: Boolean((src as any).nrcEnabled),
      cascades: buildCascadeConfig(cascadesSrc),
      ddgi: buildDDGIConfig(ddgiSrc),
    };
  }

  function createController(device: any, opts?: GICreateOptions): GIController {
    if (!device) {
      throw new Error("gi-wgpu: WebGPU device is required");
    }
    const cfg = normalizeConfig(opts && opts.config);
    const prefix = (opts && opts.labelPrefix) || "gosx-gi-";
    const defaultHost = opts && opts.host;

    let disposed = false;
    let prepared = false;
    let frameIndex = 0;
    let bvhHandle: any = (opts && opts.bvh) || null;
    let fallbackBVH: any = null;

    const uniformData = new ArrayBuffer(GI_UNIFORM_FLOATS * 4);
    const uniformF32 = new Float32Array(uniformData);
    const uniformU32 = new Uint32Array(uniformData);

    const mainUniformBuffer = device.createBuffer({
      label: prefix + "params",
      size: GI_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // Lights and environment of the scene, as GosxTraced reads them.
    const tracedBuffer = device.createBuffer({
      label: prefix + "scene", size: (window as any).__gosx_scene3d_bvh_wgpu_api?.SCENE_BYTES || 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const tracedRes = { buffer: tracedBuffer };
    let tracedHash = "";
    const cascadeUniformBuffers: any[] = [];
    for (let c = 0; cfg.cascades.enabled && c < cfg.cascades.cascadeCount; c++) {
      cascadeUniformBuffers.push(device.createBuffer({
        label: `${prefix}rc-params-${c}`,
        size: GI_UNIFORM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }));
    }

    const totalProbes = cfg.ddgi.enabled ? cfg.ddgi.gridDims[0] * cfg.ddgi.gridDims[1] * cfg.ddgi.gridDims[2] : 0;
    const fullFrameRays = totalProbes * cfg.ddgi.raysPerProbe;
    const scrollMaxProbesPerFrame = !cfg.ddgi.enabled
      ? 0
      : !cfg.ddgi.scrolling
        ? totalProbes
        : cfg.ddgi.rayBudget > 0
          ? Math.max(1, Math.min(totalProbes, Math.floor(Math.max(cfg.ddgi.raysPerProbe, Math.min(fullFrameRays, cfg.ddgi.rayBudget)) / cfg.ddgi.raysPerProbe)))
          : Math.max(1, Math.min(totalProbes, Math.ceil(totalProbes / Math.max(1, cfg.ddgi.scrollUpdateDivisor))));
    const effectiveRayBudget = cfg.ddgi.scrolling ? scrollMaxProbesPerFrame * cfg.ddgi.raysPerProbe : 0;

    const probeBuffer = device.createBuffer({
      label: prefix + "ddgi-probes", size: Math.max(1, totalProbes) * 32, usage: GPUBufferUsage.STORAGE,
    });
    const probeRes = { buffer: probeBuffer };
    const ddgiRayBuffer = device.createBuffer({
      label: prefix + "ddgi-rays",
      size: Math.max(64, totalProbes * cfg.ddgi.raysPerProbe * 16),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const ddgiScrollData = new ArrayBuffer(32);
    const ddgiScrollI32 = new Int32Array(ddgiScrollData);
    const ddgiScrollU32 = new Uint32Array(ddgiScrollData);
    const ddgiScrollBuffer = device.createBuffer({
      label: prefix + "ddgi-scroll-state",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const ddgiUpdateListArray = new Uint32Array(Math.max(1, totalProbes));
    const ddgiUpdateListBuffer = device.createBuffer({
      label: prefix + "ddgi-update-list",
      size: Math.max(1, totalProbes) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const ddgiScrollFlagsArray = new Uint32Array(Math.max(1, totalProbes));
    const ddgiScrollFlagsBuffer = device.createBuffer({
      label: prefix + "ddgi-scroll-flags",
      size: Math.max(1, totalProbes) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const ddgiScrollRes = { buffer: ddgiScrollBuffer };
    const ddgiUpdateListRes = { buffer: ddgiUpdateListBuffer };
    const ddgiScrollFlagsRes = { buffer: ddgiScrollFlagsBuffer };

    let ddgiScrollInitialized = false;
    let ddgiScroll: [number, number, number] = [0, 0, 0];
    let ddgiOrigin: [number, number, number] = [cfg.ddgi.origin[0], cfg.ddgi.origin[1], cfg.ddgi.origin[2]];
    const ddgiDirtyFlags = new Uint8Array(Math.max(1, totalProbes));
    let ddgiDirtyCount = 0;
    let ddgiInvalidationCount = 0;
    let ddgiGeometryVersion = 0;
    let ddgiLastGeometryHash: string | number | null = null;
    let ddgiLastBVH: any = null;
    let ddgiScheduleCursor = 0;
    let ddgiActiveProbes = totalProbes;
    let ddgiLastUpdatedProbes = 0;
    let ddgiLastDispatchedRays = 0;

    const ringIndex = (lx: number, ly: number, lz: number): number => {
      const [rx, ry, rz] = ddgiLogicalToRingCoord(lx, ly, lz, ddgiScroll, cfg.ddgi.gridDims);
      return rx + cfg.ddgi.gridDims[0] * (ry + cfg.ddgi.gridDims[1] * rz);
    };

    const markAllDDGIDirty = (): void => {
      if (!totalProbes) return;
      for (let i = 0; i < totalProbes; i++) {
        if (ddgiDirtyFlags[i] === 0) {
          ddgiDirtyFlags[i] = 1;
          ddgiDirtyCount++;
        }
        ddgiInvalidationCount++;
      }
      ddgiGeometryVersion = (ddgiGeometryVersion + 1) >>> 0;
    };

    const invalidateDDGI = (): void => {
      if (!cfg.ddgi.enabled || !cfg.ddgi.scrolling) return;
      markAllDDGIDirty();
    };

    const advanceDDGIScrollAndSchedule = (frame: GIFrameInput | undefined, activeBVH: any): void => {
      if (!cfg.ddgi.enabled || !cfg.ddgi.scrolling || totalProbes <= 0) {
        ddgiActiveProbes = totalProbes;
        ddgiLastUpdatedProbes = totalProbes;
        ddgiLastDispatchedRays = fullFrameRays;
        return;
      }

      const [nx, ny, nz] = cfg.ddgi.gridDims;
      const cam = frame && frame.cameraPos;
      if (!ddgiScrollInitialized) {
        const initCam: [number, number, number] = cam ? [cam[0] ?? 0, cam[1] ?? 1.5, cam[2] ?? 4] : [0, 1.5, 4];
        const snapped = ddgiSnapOrigin(initCam, cfg.ddgi.gridDims, cfg.ddgi.probeSpacing);
        ddgiScroll = snapped.scroll;
        ddgiOrigin = snapped.origin;
        ddgiScrollInitialized = true;
        markAllDDGIDirty();
      } else if (cam) {
        const snapped = ddgiSnapOrigin([cam[0] ?? 0, cam[1] ?? 1.5, cam[2] ?? 4], cfg.ddgi.gridDims, cfg.ddgi.probeSpacing);
        const dx = snapped.scroll[0] - ddgiScroll[0];
        const dy = snapped.scroll[1] - ddgiScroll[1];
        const dz = snapped.scroll[2] - ddgiScroll[2];
        if (dx !== 0 || dy !== 0 || dz !== 0) {
          ddgiScroll = snapped.scroll;
          ddgiOrigin = snapped.origin;
          if (Math.abs(dx) >= nx || Math.abs(dy) >= ny || Math.abs(dz) >= nz) {
            markAllDDGIDirty();
          } else {
            const markDirtyRing = (lx: number, ly: number, lz: number): void => {
              const rIdx = ringIndex(lx, ly, lz);
              if (ddgiDirtyFlags[rIdx] === 0) {
                ddgiDirtyFlags[rIdx] = 1;
                ddgiDirtyCount++;
                ddgiInvalidationCount++;
              }
            };
            if (dx > 0) {
              for (let lx = nx - dx; lx < nx; lx++) {
                for (let lz = 0; lz < nz; lz++) {
                  for (let ly = 0; ly < ny; ly++) markDirtyRing(lx, ly, lz);
                }
              }
            } else if (dx < 0) {
              for (let lx = 0; lx < -dx; lx++) {
                for (let lz = 0; lz < nz; lz++) {
                  for (let ly = 0; ly < ny; ly++) markDirtyRing(lx, ly, lz);
                }
              }
            }
            if (dy > 0) {
              for (let ly = ny - dy; ly < ny; ly++) {
                for (let lz = 0; lz < nz; lz++) {
                  for (let lx = 0; lx < nx; lx++) markDirtyRing(lx, ly, lz);
                }
              }
            } else if (dy < 0) {
              for (let ly = 0; ly < -dy; ly++) {
                for (let lz = 0; lz < nz; lz++) {
                  for (let lx = 0; lx < nx; lx++) markDirtyRing(lx, ly, lz);
                }
              }
            }
            if (dz > 0) {
              for (let lz = nz - dz; lz < nz; lz++) {
                for (let ly = 0; ly < ny; ly++) {
                  for (let lx = 0; lx < nx; lx++) markDirtyRing(lx, ly, lz);
                }
              }
            } else if (dz < 0) {
              for (let lz = 0; lz < -dz; lz++) {
                for (let ly = 0; ly < ny; ly++) {
                  for (let lx = 0; lx < nx; lx++) markDirtyRing(lx, ly, lz);
                }
              }
            }
          }
        }
      }

      const hasHash = Boolean(frame && frame.geometryHash !== undefined && frame.geometryHash !== null);
      if (hasHash) {
        const h = frame!.geometryHash!;
        if (ddgiLastGeometryHash !== null && ddgiLastGeometryHash !== h) {
          markAllDDGIDirty();
        }
        ddgiLastGeometryHash = h;
      } else if (ddgiLastBVH !== null && activeBVH && activeBVH !== ddgiLastBVH) {
        markAllDDGIDirty();
      }
      if (frame && frame.invalidateDDGI) {
        markAllDDGIDirty();
      }
      if (activeBVH) ddgiLastBVH = activeBVH;

      ddgiScrollFlagsArray.fill(0);
      let count = 0;

      // Priority 1: Dirty probes (newly scrolled-in or geometry-invalidated)
      if (ddgiDirtyCount > 0) {
        for (let step = 0; step < totalProbes && count < scrollMaxProbesPerFrame && ddgiDirtyCount > 0; step++) {
          const idx = (ddgiScheduleCursor + step) % totalProbes;
          if (ddgiDirtyFlags[idx] !== 0) {
            ddgiDirtyFlags[idx] = 0;
            ddgiDirtyCount--;
            ddgiUpdateListArray[count++] = (idx | 0x80000000) >>> 0;
            ddgiScrollFlagsArray[idx] = 2;
          }
        }
      }

      // Priority 2: Amortized round-robin clean probes to fill remaining frame budget
      for (let step = 0; step < totalProbes && count < scrollMaxProbesPerFrame; step++) {
        const idx = (ddgiScheduleCursor + step) % totalProbes;
        if (ddgiScrollFlagsArray[idx] === 0) {
          ddgiUpdateListArray[count++] = idx >>> 0;
          ddgiScrollFlagsArray[idx] = 1;
        }
      }
      ddgiScheduleCursor = (ddgiScheduleCursor + Math.max(1, count)) % totalProbes;

      ddgiActiveProbes = count;
      ddgiLastUpdatedProbes = count;
      ddgiLastDispatchedRays = count * cfg.ddgi.raysPerProbe;

      ddgiScrollI32[0] = ddgiScroll[0] | 0;
      ddgiScrollI32[1] = ddgiScroll[1] | 0;
      ddgiScrollI32[2] = ddgiScroll[2] | 0;
      ddgiScrollI32[3] = 1;
      ddgiScrollU32[4] = count >>> 0;
      ddgiScrollU32[5] = cfg.ddgi.raysPerProbe >>> 0;
      ddgiScrollU32[6] = ddgiDirtyCount >>> 0;
      ddgiScrollU32[7] = ddgiGeometryVersion >>> 0;
      device.queue.writeBuffer(ddgiScrollBuffer, 0, ddgiScrollData);
      device.queue.writeBuffer(ddgiUpdateListBuffer, 0, ddgiUpdateListArray.buffer, 0, Math.max(1, count) * 4);
      device.queue.writeBuffer(ddgiScrollFlagsBuffer, 0, ddgiScrollFlagsArray.buffer, 0, totalProbes * 4);
    };

    const linearSampler = device.createSampler({
      label: prefix + "sampler",
      magFilter: "linear",
      minFilter: "linear",
    });

    // Bound both axes for 32 x 16 x 32 probes and 34-texel distance tiles.
    const columns = Math.min(128, cfg.ddgi.gridDims[0] * cfg.ddgi.gridDims[1]);
    const rows = Math.ceil(totalProbes / columns);
    const irrW = totalProbes ? columns * (cfg.ddgi.irradianceProbeSize + 2) : 1;
    const irrH = totalProbes ? rows * (cfg.ddgi.irradianceProbeSize + 2) : 1;
    const distW = totalProbes ? columns * (cfg.ddgi.distanceProbeSize + 2) : 1;
    const distH = totalProbes ? rows * (cfg.ddgi.distanceProbeSize + 2) : 1;

    const makeAtlasTex = (label: string, w: number, h: number, format: string): { tex: any; view: any } => {
      const tex = device.createTexture({
        label: prefix + label,
        size: [w, h, 1],
        format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST,
      });
      return { tex, view: tex.createView() };
    };

    let irrA = makeAtlasTex("ddgi-irr-a", irrW, irrH, "rgba16float");
    let irrB = makeAtlasTex("ddgi-irr-b", irrW, irrH, "rgba16float");
    let distA = makeAtlasTex("ddgi-dist-a", distW, distH, "rgba16float");
    let distB = makeAtlasTex("ddgi-dist-b", distW, distH, "rgba16float");
    const irrInitA = irrA;
    const bgCache = new Map<string, { layout: any; res: any[]; bg: any }>();
    const getCachedBG = (key: string, layout: any, res: any[]): any => {
      const hit = bgCache.get(key);
      if (hit && hit.layout === layout && hit.res.length === res.length) {
        let same = true;
        for (let i = 0; i < res.length; i++) {
          if (hit.res[i] !== res[i]) { same = false; break; }
        }
        if (same) return hit.bg;
      }
      const entries: any[] = [];
      for (let i = 0; i < res.length; i++) entries.push({ binding: i, resource: res[i] });
      const bg = device.createBindGroup({ layout, entries });
      bgCache.set(key, { layout, res, bg });
      return bg;
    };
    const clearBGCache = (): void => { bgCache.clear(); };

    let rcCascadesA: { tex: any; view: any }[] = [];
    let rcCascadesB: { tex: any; view: any }[] = [];
    let rcResolved: { tex: any; view: any } | null = null;
    let giOutput: { tex: any; view: any } | null = null;
    let ssrOutput: { tex: any; view: any } | null = null;
    let compositeOutput: { tex: any; view: any } | null = null;
    let hizTex: any = null;
    let hizMips: any[] = [];
    let hizAllView: any = null;
    let hizMipCount = 2;
    let fallbackDepth: { tex: any; view: any } | null = null;
    let fallbackNormal: { tex: any; view: any } | null = null;
    let fallbackAlbedo: { tex: any; view: any } | null = null;
    let fallbackHDR: { tex: any; view: any } | null = null;
    let ssrPasses = 0;
    let compositePasses = 0;
    let lastAlbedoSource = "fallback";

    const allocScreenTextures = (w: number, h: number): void => {
      clearBGCache();
      const destroyPair = (p: { tex: any } | null): void => {
        if (p && p.tex && typeof p.tex.destroy === "function") p.tex.destroy();
      };
      for (const c of rcCascadesA) destroyPair(c);
      for (const c of rcCascadesB) destroyPair(c);
      destroyPair(rcResolved);
      destroyPair(giOutput);
      destroyPair(ssrOutput);
      destroyPair(compositeOutput);
      destroyPair(fallbackDepth);
      destroyPair(fallbackNormal);
      destroyPair(fallbackAlbedo);
      destroyPair(fallbackHDR);
      if (hizTex && typeof hizTex.destroy === "function") hizTex.destroy();
      rcCascadesA = [];
      rcCascadesB = [];
      hizMips = [];
      hizTex = hizAllView = null;

      for (let c = 0; cfg.cascades.enabled && c < cfg.cascades.cascadeCount; c++) {
        const probeSpace = cfg.cascades.baseProbeSpacing << c;
        const dirs = cfg.cascades.baseRaysPerProbe * Math.pow(cfg.cascades.branchingFactor, c);
        const dirGrid = Math.max(1, Math.round(Math.sqrt(dirs)));
        const probesX = Math.max(1, Math.ceil(w / probeSpace));
        const probesY = Math.max(1, Math.ceil(h / probeSpace));
        const cw = Math.max(1, probesX * dirGrid);
        const ch = Math.max(1, probesY * dirGrid);
        rcCascadesA.push(makeAtlasTex(`rc-a-${c}`, cw, ch, "rgba16float"));
        rcCascadesB.push(makeAtlasTex(`rc-b-${c}`, cw, ch, "rgba16float"));
      }
      rcResolved = makeAtlasTex("rc-resolved", cfg.cascades.enabled ? w : 1, cfg.cascades.enabled ? h : 1, "rgba16float");
      giOutput = makeAtlasTex("output", w, h, "rgba16float");
      ssrOutput = makeAtlasTex("ssr-out", w, h, "rgba16float");
      compositeOutput = makeAtlasTex("hdr-composite", w, h, "rgba16float");

      hizMipCount = Math.max(1, Math.min(5, Math.floor(Math.log2(Math.max(2, w, h)))));
      hizTex = device.createTexture({
        label: prefix + "hiz",
        size: [w, h, 1],
        mipLevelCount: hizMipCount,
        format: "r32float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      for (let m = 0; m < hizMipCount; m++) {
        hizMips.push(hizTex.createView({ baseMipLevel: m, mipLevelCount: 1 }));
      }
      hizAllView = hizTex.createView();

      const fdTex = device.createTexture({
        label: prefix + "fallback-depth",
        size: [w, h, 1],
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      fallbackDepth = { tex: fdTex, view: fdTex.createView() };
      fallbackNormal = makeAtlasTex("fallback-normal", w, h, "rgba16float");
      fallbackAlbedo = makeAtlasTex("fallback-albedo", w, h, "rgba16float");
      fallbackHDR = makeAtlasTex("fallback-hdr", w, h, "rgba16float");
    };

    allocScreenTextures(cfg.width, cfg.height);

    let pipelines: Record<string, any> = {};
    let hizInitLayout: any = null;
    let hizMipLayout: any = null;
    let ssrTraceLayout: any = null;

    const ensureBVHHandle = (): any => {
      if (bvhHandle && !bvhHandle.isDisposed?.()) return bvhHandle;
      if (!fallbackBVH) {
        const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
        if (bvhApi && typeof bvhApi.buildFromTriangles === "function" && typeof bvhApi.upload === "function") {
          const emptyPack = bvhApi.buildFromTriangles([]);
          fallbackBVH = bvhApi.upload(device, emptyPack, { labelPrefix: prefix + "empty-bvh-" });
        }
      }
      return fallbackBVH;
    };

    const prepare = (): void => {
      if (disposed || prepared) return;
      prepared = true;
      const hasExplicitLayout = typeof device.createPipelineLayout === "function"
        && typeof device.createBindGroupLayout === "function";
      const makeCompute = (name: string, code: string, entryPoint: string, explicitLayout?: any): any => {
        const module = device.createShaderModule({ label: prefix + name, code });
        return device.createComputePipeline({
          label: prefix + name,
          layout: (explicitLayout && hasExplicitLayout)
            ? device.createPipelineLayout({ bindGroupLayouts: [explicitLayout] })
            : "auto",
          compute: { module, entryPoint },
        });
      };
      if (hasExplicitLayout) {
        hizInitLayout = device.createBindGroupLayout({
          label: prefix + "hiz-init-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
          ],
        });
        hizMipLayout = device.createBindGroupLayout({
          label: prefix + "hiz-mip-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
          ],
        });
        ssrTraceLayout = device.createBindGroupLayout({
          label: prefix + "ssr-trace-bgl",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
            { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: {} },
            { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float" } },
            { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
            { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          ],
        });
      }
      pipelines = {
        ddgiTrace: cfg.ddgi.enabled && makeCompute("ddgi-trace", buildDDGITraceWGSL(), "ddgiTrace"),
        ddgiIrr: cfg.ddgi.enabled && makeCompute("ddgi-irr", buildDDGIUpdateIrradianceWGSL(), "updateIrradiance"),
        ddgiDist: cfg.ddgi.enabled && makeCompute("ddgi-dist", buildDDGIUpdateDistanceWGSL(), "updateDistance"),
        classify: cfg.ddgi.enabled && makeCompute("ddgi-classify", WGSL_DDGI_CLASSIFY, "ddgiClassify"),
        rcTrace: makeCompute("rc-trace", buildRCTraceWGSL(), "rcTrace"),
        rcMerge: makeCompute("rc-merge", WGSL_RC_MERGE, "rcMerge"),
        rcResolve: makeCompute("rc-resolve", WGSL_RC_RESOLVE, "rcResolve"),
        combine: makeCompute("combine", WGSL_GI_COMBINE, "giCombine"),
        hizInit: makeCompute("hiz-init", WGSL_GI_HIZ_INIT, "initHiZ", hizInitLayout),
        hizMip: makeCompute("hiz-mip", WGSL_GI_HIZ_MIP, "mipHiZ", hizMipLayout),
        ssrTrace: makeCompute("ssr-trace", WGSL_GI_SSR_TRACE, "giSSRTrace", ssrTraceLayout),
        compositeHDR: makeCompute("composite-hdr", WGSL_GI_COMPOSITE_HDR, "giCompositeHDR"),
      };
    };

    const writeFullParams = (frame: GIFrameInput | undefined, cascadeIdx: number, targetBuf: any): void => {
      const invVP = frame && frame.invViewProj;
      if (invVP && invVP.length >= 16) {
        for (let i = 0; i < 16; i++) uniformF32[i] = invVP[i] ?? 0;
      } else {
        for (let i = 0; i < 16; i++) uniformF32[i] = (i % 5 === 0) ? 1 : 0;
      }
      const cam = (frame && frame.cameraPos) || [0, 1.5, 4];
      uniformF32[16] = cam[0] ?? 0; uniformF32[17] = cam[1] ?? 1.5; uniformF32[18] = cam[2] ?? 4;
      uniformF32[19] = (frame && frame.frameIndex != null ? frame.frameIndex : frameIndex) >>> 0;

      uniformF32[20] = cfg.width; uniformF32[21] = cfg.height;
      uniformF32[22] = cfg.cascades.enabled ? cfg.rcWeight : 0; uniformF32[23] = cfg.ddgi.enabled ? cfg.ddgiWeight : 0;

      // While the scene stands still, every update counts alike.
      const updates = (frame?.stillFrames || 0) * ddgiLastUpdatedProbes / Math.max(1, totalProbes);
      uniformF32[24] = Math.min(Math.max(0.08, 1 - cfg.ddgi.hysteresis), 1 / Math.max(1, Math.min(updates, GI_SETTLE_FRAMES)));

      uniformF32[31] = cfg.cascades.intervalBase;

      uniformF32[35] = cfg.cascades.maxRayDistance;

      const activeDDGIOrigin = cfg.ddgi.scrolling ? ddgiOrigin : cfg.ddgi.origin;
      uniformF32[36] = activeDDGIOrigin[0]; uniformF32[37] = activeDDGIOrigin[1]; uniformF32[38] = activeDDGIOrigin[2];
      uniformF32[39] = cfg.ddgi.hysteresis;

      uniformF32[40] = cfg.ddgi.probeSpacing[0]; uniformF32[41] = cfg.ddgi.probeSpacing[1]; uniformF32[42] = cfg.ddgi.probeSpacing[2];
      uniformF32[43] = cfg.ddgi.normalBias;

      uniformU32[44] = cfg.ddgi.gridDims[0] >>> 0;
      uniformU32[45] = cfg.ddgi.gridDims[1] >>> 0;
      uniformU32[46] = cfg.ddgi.gridDims[2] >>> 0;
      uniformU32[47] = cfg.ddgi.raysPerProbe >>> 0;

      uniformU32[48] = cfg.cascades.cascadeCount >>> 0;
      uniformU32[49] = cfg.cascades.baseProbeSpacing >>> 0;
      uniformU32[50] = cfg.cascades.baseRaysPerProbe >>> 0;
      uniformU32[51] = cfg.cascades.branchingFactor >>> 0;
      uniformU32[52] = cfg.ddgi.irradianceProbeSize >>> 0;
      uniformU32[53] = cfg.ddgi.distanceProbeSize >>> 0;
      uniformU32[54] = cascadeIdx >>> 0;
      uniformU32[55] = typeof window !== "undefined" && Boolean((window as any).__gosx_scene3d_nrc_api?.nrcEnabled) ? 1 : 0;
      device.queue.writeBuffer(targetBuf, 0, uniformData);
    };

    const mainUBufRes = { buffer: mainUniformBuffer };
    const ddgiRayRes = { buffer: ddgiRayBuffer };
    const cascadeUBufRes = cascadeUniformBuffers.map((b) => ({ buffer: b }));

    const beginCompute = (encoder: any, name: string, frame: GIFrameInput | undefined): any => {
      const inlineTiming = Boolean((frame && frame.host && frame.host.inlineTiming) || (defaultHost && defaultHost.inlineTiming));
      const desc: Record<string, unknown> = { label: prefix + name };
      const tsWrites = frame && frame.timestampWrites && frame.timestampWrites[name];
      // CRITICAL: Never attach timestampWrites to compute passes when host.inlineTiming is active.
      if (tsWrites && !inlineTiming) desc.timestampWrites = tsWrites;
      return encoder.beginComputePass(desc);
    };

    // WebGPU can return a fresh wrapper from each getBindGroupLayout.
    // Retain the layouts by pipeline and reject stale BVH buffer bindings.
    const layouts = new WeakMap<object, any[]>();
    const getLayout = (pipe: any, index: number): any => {
      let groups = layouts.get(pipe);
      if (!groups) layouts.set(pipe, groups = []);
      return groups[index] ??= pipe.getBindGroupLayout(index);
    };
    const bvhGroups = new WeakMap<object, any>();
    const getBVHBindGroup = (bvh: any, layout: any): any => {
      const buffers = bvh.getBuffers?.() || {};
      const old = bvhGroups.get(layout);
      if (old && old.bvh === bvh && old.header === buffers.header && old.nodes === buffers.nodes &&
          old.triIndices === buffers.triIndices && old.triangles === buffers.triangles &&
          old.shading === buffers.shading && old.materials === buffers.materials) return old.bg;
      const bg = bvh.createBindGroup(device, layout);
      bvhGroups.set(layout, { ...buffers, bvh, bg });
      return bg;
    };

    const update = (encoder: any, frame?: GIFrameInput): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      if (frame && frame.bvh) bvhHandle = frame.bvh;
      if (frame && frame.scene && frame.scene.hash !== tracedHash) {
        tracedHash = frame.scene.hash;
        device.queue.writeBuffer(tracedBuffer, 0, frame.scene.data);
      }
      prepare();
      const activeBVH = ensureBVHHandle();
      const transport = frame?.radianceTransport || opts?.radianceTransport;
      const nrcController = frame?.nrcController || frame?.neuralRadianceCache || frame?.nrc || (globalThis as any).__gosx_scene3d_nrc_controller;
      const bvhEpochs = activeBVH?.getDirtyEpochs?.() || {};
      const bvhState = { bvh: activeBVH, generation: frame?.radianceGeneration, dirtyEpoch: bvhEpochs.dirtyEpoch ?? activeBVH?.getDirtyEpoch?.(), topologyEpoch: bvhEpochs.topologyEpoch ?? activeBVH?.getTopologyEpoch?.(), instanceEpoch: bvhEpochs.instanceEpoch ?? activeBVH?.getInstanceEpoch?.(), geometryHash: frame?.geometryHash };
      const transportEpoch = { generation: frame?.radianceGeneration ?? transport?.generation, dirtyEpoch: bvhState.dirtyEpoch, topologyEpoch: bvhState.topologyEpoch, instanceEpoch: bvhState.instanceEpoch };
      let scheduledTransportGeneration: number | undefined;
      if (transport && transport.enabled !== false && typeof transport.schedule === "function") {
        if (frame?.invalidateDDGI) transport.invalidate?.(bvhState, "gi-explicit");
        transport.schedule(encoder, {
          producer: "gi", generation: frame?.radianceGeneration,
          bvhState,
          queries: frame?.radianceQueries, samples: frame?.radianceSamples,
          secondaryVertices: frame?.radianceSecondaryVertices || frame?.radianceSamples,
          reservoirs: frame?.radianceReservoirs, visBuffer: frame?.visBuffer,
          accelerationStructure: describeAccelerationStructure(activeBVH, device),
        });
        if (Number.isFinite(Number(transport.generation))) scheduledTransportGeneration = Number(transport.generation);
      } else if (nrcController && typeof nrcController.encodeReservoirExchange === "function") {
        const reservoirInput = frame?.radianceReservoirs;
        const reservoirRecords: Array<{ buffer: any; count: number; kind?: "di" | "gi" }> = [];
        const addReservoir = (buffer: any, countHint?: number, kind?: "di" | "gi"): void => {
          if (!buffer) return;
          const strideBytes = kind === "di" ? 32 : 64;
          const inferredCount = countHint ?? buffer.count ?? (Number.isFinite(Number(buffer.size)) ? Math.floor(Number(buffer.size) / strideBytes) : 0);
          if (Number.isFinite(Number(inferredCount)) && Number(inferredCount) > 0) reservoirRecords.push({ buffer, count: Math.floor(Number(inferredCount)), kind });
        };
        if (reservoirInput && typeof reservoirInput === "object") {
          addReservoir(reservoirInput.diReservoirsBuf, reservoirInput.count, "di");
          addReservoir(reservoirInput.giReservoirsBuf, reservoirInput.count, "gi");
          addReservoir(reservoirInput.reservoirsBuf || reservoirInput.buffer, reservoirInput.count);
          if (!reservoirRecords.length && Number.isFinite(Number(reservoirInput.size))) addReservoir(reservoirInput);
        }
        for (const record of reservoirRecords) nrcController.encodeReservoirExchange(encoder, record.buffer, record.count, record.kind ? { ...transportEpoch, kind: record.kind } : transportEpoch);
        const sampleInput = frame?.radianceSecondaryVertices || frame?.radianceSamples;
        if (sampleInput && typeof nrcController.encodeTrain === "function") {
          const sampleBuffer = sampleInput.samplesBuf || sampleInput.buffer || sampleInput;
          if (sampleBuffer && sampleInput.count > 0) nrcController.encodeTrain(encoder, sampleBuffer, sampleInput.count);
        }
      }
      if (cfg.ddgi.enabled && activeBVH) {
        advanceDDGIScrollAndSchedule(frame, activeBVH);
      }
      writeFullParams(frame, 0, mainUniformBuffer);

      // 1. DDGI Probe Ray Trace + Irradiance/Distance Octahedral Update
      if (cfg.ddgi.enabled && activeBVH) {
        const tracePass = beginCompute(encoder, "ddgi-trace", frame);
        const tracePipe = pipelines.ddgiTrace;
        const bvhBG = getBVHBindGroup(activeBVH, getLayout(tracePipe, 0));
        const ddgiParity = irrA === irrInitA ? "0" : "1";
        const ddgiBG = getCachedBG("ddgi-trace:" + ddgiParity, getLayout(tracePipe, 1), [mainUBufRes, ddgiRayRes, irrA.view, distA.view, linearSampler, probeRes, ddgiScrollRes, ddgiUpdateListRes, tracedRes]);
        tracePass.setPipeline(tracePipe);
        tracePass.setBindGroup(0, bvhBG);
        tracePass.setBindGroup(1, ddgiBG);
        const dispatchProbes = cfg.ddgi.scrolling ? ddgiActiveProbes : totalProbes;
        if (dispatchProbes > 0) {
          tracePass.dispatchWorkgroups(Math.ceil(cfg.ddgi.raysPerProbe / 64), dispatchProbes, 1);
          // The classification dispatch consumes the completed ray writes.
          const classify = pipelines.classify;
          tracePass.setPipeline(classify);
          tracePass.setBindGroup(0, getCachedBG("ddgi-classify", getLayout(classify, 0), [mainUBufRes, ddgiRayRes, probeRes, ddgiScrollRes, ddgiUpdateListRes]));
          tracePass.dispatchWorkgroups(Math.ceil(dispatchProbes / 64), 1, 1);
        }
        tracePass.end();

        // Update irradiance atlas (irrA -> irrB)
        const irrPass = beginCompute(encoder, "ddgi-irr", frame);
        const irrPipe = pipelines.ddgiIrr;
        irrPass.setPipeline(irrPipe);
        irrPass.setBindGroup(0, getCachedBG("ddgi-irr:" + ddgiParity, getLayout(irrPipe, 0), [mainUBufRes, ddgiRayRes, irrA.view, irrB.view, probeRes, ddgiScrollRes, ddgiScrollFlagsRes]));
        irrPass.dispatchWorkgroups(Math.ceil(irrW / 8), Math.ceil(irrH / 8), 1);
        irrPass.end();

        // Update distance atlas (distA -> distB)
        const distPass = beginCompute(encoder, "ddgi-dist", frame);
        const distPipe = pipelines.ddgiDist;
        distPass.setPipeline(distPipe);
        distPass.setBindGroup(0, getCachedBG("ddgi-dist:" + ddgiParity, getLayout(distPipe, 0), [mainUBufRes, ddgiRayRes, distA.view, distB.view, probeRes, ddgiScrollRes, ddgiScrollFlagsRes]));
        distPass.dispatchWorkgroups(Math.ceil(distW / 8), Math.ceil(distH / 8), 1);
        distPass.end();

        // Ping-pong swap so A holds the latest updated atlases
        const tmpIrr = irrA; irrA = irrB; irrB = tmpIrr;
        const tmpDist = distA; distA = distB; distB = tmpDist;
      }

      // 2. Radiance Cascades Trace + Far-to-Near Merge
      if (cfg.cascades.enabled && activeBVH) {
        const depthView = (frame && frame.depthView) || fallbackDepth!.view;
        const normalView = (frame && frame.normalView) || fallbackNormal!.view;

        for (let c = 0; c < cfg.cascades.cascadeCount; c++) {
          writeFullParams(frame, c, cascadeUniformBuffers[c]!);
          const target = rcCascadesA[c]!;
          const pass = beginCompute(encoder, `rc-trace-${c}`, frame);
          const pipe = pipelines.rcTrace;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getBVHBindGroup(activeBVH, getLayout(pipe, 0)));
          pass.setBindGroup(1, getCachedBG("rc-trace:" + c, getLayout(pipe, 1), [cascadeUBufRes[c]!, depthView, normalView, target.view, tracedRes]));
          const cw = target.tex.width || cfg.width;
          const ch = target.tex.height || cfg.height;
          pass.dispatchWorkgroups(Math.ceil(cw / 8), Math.ceil(ch / 8), 1);
          pass.end();
        }

        // Far-to-near cascade merging: c = cascadeCount - 2 down to 0
        for (let c = cfg.cascades.cascadeCount - 2; c >= 0; c--) {
          const nearSrc = rcCascadesA[c]!;
          const farSrc = (c === cfg.cascades.cascadeCount - 2) ? rcCascadesA[c + 1]! : rcCascadesB[c + 1]!;
          const mergedDst = rcCascadesB[c]!;
          const pass = beginCompute(encoder, `rc-merge-${c}`, frame);
          const pipe = pipelines.rcMerge;
          pass.setPipeline(pipe);
          pass.setBindGroup(0, getCachedBG("rc-merge:" + c, getLayout(pipe, 0), [cascadeUBufRes[c]!, nearSrc.view, farSrc.view, mergedDst.view]));
          const mw = mergedDst.tex.width || cfg.width;
          const mh = mergedDst.tex.height || cfg.height;
          pass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8), 1);
          pass.end();
        }

        // Resolve cascade 0 to screen space
        const mergedC0 = cfg.cascades.cascadeCount > 1 ? rcCascadesB[0]! : rcCascadesA[0]!;
        const resPass = beginCompute(encoder, "rc-resolve", frame);
        const resPipe = pipelines.rcResolve;
        resPass.setPipeline(resPipe);
        resPass.setBindGroup(0, getCachedBG("rc-resolve", getLayout(resPipe, 0), [cascadeUBufRes[0]!, mergedC0.view, depthView, normalView, rcResolved!.view]));
        resPass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
        resPass.end();
      }
      const cascadeView = cfg.cascades.enabled && activeBVH ? rcResolved!.view : frame?.radianceCascadeView;
      const viewGeneration = cascadeView?.generation ?? cascadeView?.epoch;
      const viewIsCurrent = frame?.radianceGeneration == null || viewGeneration == null || viewGeneration === frame.radianceGeneration;
      const transportIsCurrent = scheduledTransportGeneration == null || transport?.generation == null || transport.generation === scheduledTransportGeneration;
      if (cascadeView && viewIsCurrent && transportIsCurrent) {
        if (transport && transport.enabled !== false && typeof transport.consumeCascades === "function") transport.consumeCascades(encoder, cascadeView);
        else if (nrcController && typeof nrcController.encodeCascadeInput === "function") nrcController.encodeCascadeInput(encoder, cascadeView, transportEpoch);
      }
      if (cfg.ddgi.enabled && activeBVH && transportIsCurrent) {
        const ddgiRadianceView = irrA?.view;
        if (ddgiRadianceView) {
          if (transport && transport.enabled !== false && typeof transport.consumeCascades === "function") transport.consumeCascades(encoder, ddgiRadianceView);
          else if (nrcController && typeof nrcController.encodeCascadeInput === "function") nrcController.encodeCascadeInput(encoder, ddgiRadianceView, transportEpoch);
        }
      }

      frameIndex++;
      return true;
    };

    const ssrFullData = new ArrayBuffer(72 * 4);
    const ssrF32 = new Float32Array(ssrFullData);
    const ssrFullU32 = new Uint32Array(ssrFullData);

    const writeFullSSRParams = (frame: GIFrameInput | undefined): void => {
      const vp = frame && frame.viewProj;
      const invVP = frame && frame.invViewProj;
      for (let i = 0; i < 16; i++) {
        ssrF32[i] = vp && vp.length >= 16 ? (vp[i] ?? 0) : (i % 5 === 0 ? 1 : 0);
        ssrF32[16 + i] = invVP && invVP.length >= 16 ? (invVP[i] ?? 0) : (i % 5 === 0 ? 1 : 0);
      }
      const cam = (frame && frame.cameraPos) || [0, 1.5, 4];
      ssrF32[32] = cam[0] ?? 0;
      ssrF32[33] = cam[1] ?? 1.5;
      ssrF32[34] = cam[2] ?? 4;
      ssrF32[35] = (frame && frame.frameIndex != null ? frame.frameIndex : frameIndex) >>> 0;

      ssrF32[36] = cfg.ssrMaxDistance;
      ssrF32[37] = cfg.ssrThickness;
      ssrF32[38] = frame && frame.ssrRoughnessLimit != null ? frame.ssrRoughnessLimit : cfg.ssrRoughnessLimit;
      ssrF32[39] = cfg.ssrStrength;

      ssrF32[40] = cfg.width;
      ssrF32[41] = cfg.height;
      ssrF32[42] = cfg.ssrMaxSteps;
      ssrF32[43] = frame && frame.sharedHiZView && typeof frame.sharedHiZMipCount === "number" && frame.sharedHiZMipCount >= 1
        && frame.sharedHiZWidth === cfg.width && frame.sharedHiZHeight === cfg.height
        ? Math.floor(frame.sharedHiZMipCount) : hizMipCount;

      ssrF32[51] = frame && frame.indirectStrength != null ? frame.indirectStrength : cfg.indirectStrength;

      const activeDDGIOrigin = cfg.ddgi.scrolling ? ddgiOrigin : cfg.ddgi.origin;
      ssrF32[56] = activeDDGIOrigin[0];
      ssrF32[57] = activeDDGIOrigin[1];
      ssrF32[58] = activeDDGIOrigin[2];
      ssrF32[59] = cfg.ddgi.hysteresis;

      ssrF32[60] = cfg.ddgi.probeSpacing[0];
      ssrF32[61] = cfg.ddgi.probeSpacing[1];
      ssrF32[62] = cfg.ddgi.probeSpacing[2];
      ssrF32[63] = cfg.ddgi.normalBias;


      ssrFullU32[64] = cfg.ddgi.gridDims[0] >>> 0;
      ssrFullU32[65] = cfg.ddgi.gridDims[1] >>> 0;
      ssrFullU32[66] = cfg.ddgi.gridDims[2] >>> 0;
      ssrFullU32[67] = cfg.ddgi.enabled ? cfg.ddgi.raysPerProbe >>> 0 : 0;
      ssrFullU32[68] = cfg.ddgi.irradianceProbeSize >>> 0;
      ssrFullU32[69] = cfg.ddgi.distanceProbeSize >>> 0;
      ssrFullU32[70] = 0;
      ssrFullU32[71] = 0;
      device.queue.writeBuffer(ssrFullUniformBuffer, 0, ssrFullData);
    };
    const ssrFullUniformBuffer = device.createBuffer({
      label: prefix + "ssr-params-full",
      size: 72 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const ssrFullUBufRes = { buffer: ssrFullUniformBuffer };

    const resolve = (encoder: any, frame?: GIFrameInput, written = false): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      prepare();
      if (!written) writeFullParams(frame, 0, mainUniformBuffer);
      const depthView = (frame && frame.depthView) || fallbackDepth!.view;
      const normalView = (frame && frame.normalView) || fallbackNormal!.view;

      const pass = beginCompute(encoder, "gi-combine", frame);
      const pipe = pipelines.combine;
      pass.setPipeline(pipe);
      pass.setBindGroup(0, getCachedBG("gi-combine:" + (irrA === irrInitA ? "0" : "1"), getLayout(pipe, 0), [mainUBufRes, rcResolved!.view, irrA.view, distA.view, depthView, normalView, linearSampler, giOutput!.view, probeRes, ddgiScrollRes]));
      pass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
      pass.end();
      return true;
    };

    const traceSSR = (encoder: any, frame?: GIFrameInput): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      const enabled = frame && frame.ssrEnabled !== undefined ? frame.ssrEnabled : cfg.ssrEnabled;
      if (!enabled) return false;
      prepare();
      writeFullSSRParams(frame);
      const depthView = (frame && frame.depthView) || fallbackDepth!.view;
      const normalView = (frame && frame.normalView) || fallbackNormal!.view;
      const hdrView = (frame && frame.hdrColorView) || fallbackHDR!.view;
      const sharedHiZ = frame && frame.sharedHiZView && typeof frame.sharedHiZMipCount === "number" && frame.sharedHiZMipCount >= 1
        && frame.sharedHiZWidth === cfg.width && frame.sharedHiZHeight === cfg.height ? frame.sharedHiZView : null;
      const frameHiZMips = sharedHiZ ? Math.floor(frame!.sharedHiZMipCount!) : hizMipCount;
      if (!sharedHiZ) {
        const initPass = beginCompute(encoder, "gi-hiz-init", frame);
        initPass.setPipeline(pipelines.hizInit);
        initPass.setBindGroup(0, getCachedBG("gi-hiz-init", hizInitLayout || getLayout(pipelines.hizInit, 0), [depthView, hizMips[0]]));
        initPass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
        initPass.end();
        for (let m = 1; m < hizMipCount; m++) {
          const mw = Math.max(1, cfg.width >> m);
          const mh = Math.max(1, cfg.height >> m);
          const mipPass = beginCompute(encoder, `gi-hiz-mip-${m}`, frame);
          mipPass.setPipeline(pipelines.hizMip);
          mipPass.setBindGroup(0, getCachedBG("gi-hiz-mip:" + m, hizMipLayout || getLayout(pipelines.hizMip, 0), [hizMips[m - 1], hizMips[m]]));
          mipPass.dispatchWorkgroups(Math.ceil(mw / 8), Math.ceil(mh / 8), 1);
          mipPass.end();
        }
      }
      const traceHiZView = sharedHiZ || hizAllView;
      const ssrPass = beginCompute(encoder, "gi-ssr-trace", frame);
      ssrPass.setPipeline(pipelines.ssrTrace);
      ssrPass.setBindGroup(0, getCachedBG("gi-ssr-trace:" + (irrA === irrInitA ? "0" : "1"), ssrTraceLayout || getLayout(pipelines.ssrTrace, 0), [ssrFullUBufRes, depthView, normalView, traceHiZView, hdrView, irrA.view, distA.view, linearSampler, ssrOutput!.view, probeRes, ddgiScrollRes]));
      ssrPass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
      ssrPass.end();
      ssrPasses++;
      return true;
    };

    const compositeHDR = (encoder: any, frame?: GIFrameInput, written = false): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      lastAlbedoSource = (frame && frame.albedoView) ? "gbuffer" : "fallback";
      if ((cfg as any).requireAlbedo && !(frame && frame.albedoView)) {
        lastAlbedoSource = "missing-disabled";
        return false;
      }
      prepare();
      if (!written) writeFullSSRParams(frame);
      const depthView = (frame && frame.depthView) || fallbackDepth!.view;
      const normalView = (frame && frame.normalView) || fallbackNormal!.view;
      const albedoView = (frame && frame.albedoView) || fallbackAlbedo!.view;
      const hdrInView = (frame && frame.hdrColorView) || fallbackHDR!.view;
      const hdrOutView = (frame && frame.hdrOutputView) || compositeOutput!.view;

      const pass = beginCompute(encoder, "gi-composite-hdr", frame);
      const pipe = pipelines.compositeHDR;
      pass.setPipeline(pipe);
      pass.setBindGroup(0, getCachedBG("gi-composite-hdr", getLayout(pipe, 0), [ssrFullUBufRes, hdrInView, giOutput!.view, ssrOutput!.view, albedoView, normalView, depthView, hdrOutView]));
      pass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
      pass.end();
      compositePasses++;
      return true;
    };

    const renderFrame = (encoder: any, frame?: GIFrameInput): boolean => {
      if (!update(encoder, frame)) return false;
      if (!resolve(encoder, frame, true)) return false;
      const tracedSSR = traceSSR(encoder, frame);
      compositeHDR(encoder, frame, tracedSSR);
      return true;
    };

    return {
      prepare,
      setBVH: (handle: any) => { bvhHandle = handle; },
      invalidateDDGI,
      update,
      resolve,
      traceSSR,
      compositeHDR,
      renderFrame,
      resize: (width: number, height: number) => {
        if (disposed) return;
        const w = Math.max(1, width | 0);
        const h = Math.max(1, height | 0);
        if (w === cfg.width && h === cfg.height) return;
        cfg.width = w;
        cfg.height = h;
        allocScreenTextures(w, h);
      },
      outputView: () => (giOutput ? giOutput.view : null),
      ssrView: () => (ssrOutput ? ssrOutput.view : null),
      compositeView: () => (compositeOutput ? compositeOutput.view : null),
      rcResolvedView: () => (rcResolved ? rcResolved.view : null),
      irradianceAtlasView: () => irrA.view,
      distanceAtlasView: () => distA.view,
      getConfig: () => cfg,
      getStats: () => {
        const activeOrigin = cfg.ddgi.scrolling ? ddgiOrigin : cfg.ddgi.origin;
        return {
          width: cfg.width,
          height: cfg.height,
          cascadeCount: cfg.cascades.cascadeCount,
          probeCount: totalProbes,
          raysPerProbe: cfg.ddgi.raysPerProbe,
          indirectStrength: cfg.indirectStrength,
          frameIndex,
          rcEnabled: cfg.cascades.enabled,
          ddgiEnabled: cfg.ddgi.enabled,
          ssrEnabled: cfg.ssrEnabled,
          ssrPasses,
          compositePasses,
          albedoSource: lastAlbedoSource,
          ddgiScrolling: cfg.ddgi.scrolling,
          ddgiOrigin: [activeOrigin[0], activeOrigin[1], activeOrigin[2]],
          ddgiScrollOffset: [ddgiScroll[0], ddgiScroll[1], ddgiScroll[2]],
          ddgiDirtyProbes: ddgiDirtyCount,
          ddgiUpdatedProbes: ddgiLastUpdatedProbes,
          ddgiRayBudget: effectiveRayBudget,
          ddgiFullFrameRays: fullFrameRays,
          ddgiDispatchedRays: ddgiLastDispatchedRays,
          ddgiInvalidationCount,
        };
      },
      getAccelerationStructureCapability: () => describeAccelerationStructure(bvhHandle, device),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        mainUniformBuffer.destroy?.();
        tracedBuffer.destroy?.();
        ssrFullUniformBuffer.destroy?.();
        for (const b of cascadeUniformBuffers) b.destroy?.();
        ddgiRayBuffer.destroy?.();
        ddgiScrollBuffer.destroy?.();
        ddgiUpdateListBuffer.destroy?.();
        ddgiScrollFlagsBuffer.destroy?.();
        probeBuffer.destroy?.();
        irrA.tex.destroy?.(); irrB.tex.destroy?.();
        distA.tex.destroy?.(); distB.tex.destroy?.();
        for (const c of rcCascadesA) c.tex.destroy?.();
        for (const c of rcCascadesB) c.tex.destroy?.();
        rcResolved?.tex.destroy?.();
        giOutput?.tex.destroy?.();
        ssrOutput?.tex.destroy?.();
        compositeOutput?.tex.destroy?.();
        hizTex?.destroy?.();
        fallbackDepth?.tex.destroy?.();
        fallbackNormal?.tex.destroy?.();
        fallbackAlbedo?.tex.destroy?.();
        fallbackHDR?.tex.destroy?.();
        if (fallbackBVH && typeof fallbackBVH.dispose === "function") fallbackBVH.dispose();
        clearBGCache();
        pipelines = {};
      },
      isDisposed: () => disposed,
    };
  }

  // Frames the probes and cascades need after the scene changes.
  const GI_SETTLE_FRAMES = 96;
  const deviceGIState = new WeakMap<object, {
    controller: GIController | null;
    bvhSync: any;
    configKey: string;
    sceneKey?: string;
    frames?: number;
  }>();

  function resolveGIOwnerKey(ownerOrCtx: any, deviceHint?: any): object | null {
    if (ownerOrCtx && typeof ownerOrCtx === "object") {
      if (ownerOrCtx.owner && typeof ownerOrCtx.owner === "object") return ownerOrCtx.owner;
      if (ownerOrCtx.resources && typeof ownerOrCtx.resources === "object") {
        return ownerOrCtx.resources.owner || ownerOrCtx.resources.device || ownerOrCtx.resources;
      }
      if (!deviceHint) return ownerOrCtx;
    }
    return (deviceHint && typeof deviceHint === "object") ? deviceHint : null;
  }

  function disposeGIResources(ownerOrDevice?: any): void {
    const key = resolveGIOwnerKey(ownerOrDevice);
    if (!key) return;
    const entry = deviceGIState.get(key);
    if (!entry) return;
    entry.controller?.dispose();
    entry.bvhSync?.dispose?.();
    deviceGIState.delete(key);
  }

  function renderGIFrame(ctx: any): Record<string, any> {
    if (!ctx || typeof ctx !== "object") return { rendered: false, reason: "missing-ctx" };
    const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
    if (!device) return { rendered: false, reason: "missing-device" };

    const rawCfg = ctx.config || ctx.gi || (ctx.bundle && ctx.bundle.environment && ctx.bundle.environment.gi) || (ctx.environment && ctx.environment.gi) || {};
    if (rawCfg.enabled === false) return { rendered: false, reason: "disabled" };

    const width = Math.max(1, (ctx.width ?? rawCfg.width ?? 640) | 0);
    const height = Math.max(1, (ctx.height ?? rawCfg.height ?? 360) | 0);
    const env = ctx.environment || (ctx.bundle && ctx.bundle.environment) || {};
    const mergedCfg = {
      ...rawCfg,
      width,
      height,
    };
    const normCfg = normalizeConfig(mergedCfg);
    const cfgKey = [
      normCfg.mode,
      normCfg.cascades.enabled, normCfg.cascades.cascadeCount, normCfg.cascades.baseProbeSpacing,
      normCfg.cascades.baseRaysPerProbe, normCfg.cascades.branchingFactor,
      normCfg.ddgi.enabled, normCfg.ddgi.origin.join(","), normCfg.ddgi.gridDims.join(","),
      normCfg.ddgi.probeSpacing.join(","), normCfg.ddgi.raysPerProbe,
      normCfg.ddgi.irradianceProbeSize, normCfg.ddgi.distanceProbeSize,
      normCfg.ddgi.scrolling, normCfg.ddgi.rayBudget, normCfg.ddgi.scrollUpdateDivisor,
    ].join("|");

    const ownerKey = resolveGIOwnerKey(ctx, device) || device;
    let state = deviceGIState.get(ownerKey);
    if (!state) {
      state = { controller: null, bvhSync: null, configKey: "" };
      deviceGIState.set(ownerKey, state);
    }

    const bvhApi = (typeof window !== "undefined" && (window as any).__gosx_scene3d_bvh_wgpu_api) || null;
    let activeBVH = ctx.bvh || null;
    let bvhSyncStats: any = null;
    if (!activeBVH && bvhApi && typeof bvhApi.createSceneSync === "function") {
      if (!state.bvhSync || state.bvhSync.isDisposed?.()) {
        state.bvhSync = bvhApi.createSceneSync(device, { labelPrefix: "gosx-gi-bvh-" });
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
      bvhSyncStats = {
        updated: syncRes.updated,
        dirty: syncRes.dirty,
        dirtyInstances: syncRes.dirtyInstances,
        blasRebuilt: syncRes.blasRebuilt,
        tlasRebuilt: syncRes.tlasRebuilt,
        incrementalSkips: syncRes.incrementalSkips,
        geometryHash: syncRes.geometryHash,
        blasCount: syncRes.blasCount,
        tlasNodeCount: syncRes.tlasNodeCount,
      };
    }

    if (!state.controller || state.controller.isDisposed() || state.configKey !== cfgKey) {
      state.controller?.dispose();
      state.controller = createController(device, {
        config: mergedCfg,
        host: ctx.host || (ctx.inlineTiming != null ? { inlineTiming: Boolean(ctx.inlineTiming) } : undefined),
        bvh: activeBVH,
      });
      state.configKey = cfgKey;
    } else {
      state.controller.resize(width, height);
      if (activeBVH) state.controller.setBVH(activeBVH);
      const liveCfg = state.controller.getConfig();
      liveCfg.indirectStrength = normCfg.indirectStrength;
      liveCfg.ssrEnabled = normCfg.ssrEnabled;
      liveCfg.ssrRoughnessLimit = normCfg.ssrRoughnessLimit;
      liveCfg.ssrStrength = normCfg.ssrStrength;
      liveCfg.requireAlbedo = normCfg.requireAlbedo;
      liveCfg.ddgi.hysteresis = normCfg.ddgi.hysteresis;
    }

    const ownEncoder = !ctx.encoder;
    const encoder = ctx.encoder || device.createCommandEncoder({ label: "gosx-gi-frame" });
    const frameInput: GIFrameInput = {
      host: ctx.host || (ctx.inlineTiming != null ? { inlineTiming: Boolean(ctx.inlineTiming) } : undefined),
      viewProj: ctx.viewProj,
      invViewProj: ctx.invViewProj,
      cameraPos: ctx.cameraPos,
      frameIndex: ctx.frameIndex,
      bvh: activeBVH,
      scene: bvhApi?.scene?.({ ...ctx.bundle, environment: env }, ctx.lights || ctx.bundle?.lights, ctx.probeSH),
      depthView: ctx.depthView,
      sharedHiZView: ctx.sharedHiZView,
      sharedHiZMipCount: ctx.sharedHiZMipCount,
      sharedHiZWidth: ctx.sharedHiZWidth,
      sharedHiZHeight: ctx.sharedHiZHeight,
      normalView: ctx.normalView || ctx.normalRoughnessView,
      albedoView: ctx.albedoView,
      hdrColorView: ctx.hdrColorView || ctx.colorView,
      hdrOutputView: ctx.hdrOutputView || ctx.outputView,
      indirectStrength: normCfg.indirectStrength,
      ssrEnabled: normCfg.ssrEnabled,
      ssrRoughnessLimit: normCfg.ssrRoughnessLimit,
      geometryHash: bvhSyncStats ? bvhSyncStats.geometryHash : ctx.geometryHash,
      radianceTransport: ctx.radianceTransport || rawCfg.radianceTransport,
      radianceQueries: ctx.radianceQueries,
      radianceSamples: ctx.radianceSamples,
      radianceReservoirs: ctx.radianceReservoirs,
      radianceSecondaryVertices: ctx.radianceSecondaryVertices,
      radianceCascadeView: ctx.radianceCascadeView,
      visBuffer: ctx.visBuffer,
      radianceGeneration: ctx.radianceGeneration,
      nrcController: ctx.nrcController || ctx.neuralRadianceCache || ctx.nrc,
      invalidateDDGI: Boolean(ctx.invalidateDDGI || (bvhSyncStats && bvhSyncStats.updated)),
      timestampWrites: ctx.timestampWrites,
    };

    const sceneKey = `${cfgKey}|${frameInput.scene?.hash}|${frameInput.geometryHash}|${activeBVH?.getDirtyEpoch?.()}`;
    state.frames = sceneKey === state.sceneKey ? (state.frames || 0) + 1 : 1;
    state.sceneKey = sceneKey;
    frameInput.stillFrames = state.frames - 1;

    const rendered = state.controller.renderFrame(encoder, frameInput);
    if (ownEncoder && rendered && device.queue && typeof device.queue.submit === "function") {
      device.queue.submit([encoder.finish()]);
    }

    return {
      rendered,
      converged: state.frames >= GI_SETTLE_FRAMES,
      controller: state.controller,
      bvhSync: state.bvhSync,
      bvhStats: bvhSyncStats,
      giStats: state.controller.getStats(),
      albedoSource: state.controller.getStats().albedoSource,
      outputView: ctx.hdrOutputView || ctx.outputView || state.controller.compositeView(),
      diffuseView: state.controller.outputView(),
      radianceCascadeView: state.controller.rcResolvedView(),
      ssrView: state.controller.ssrView(),
      irradianceAtlasView: state.controller.irradianceAtlasView(),
      distanceAtlasView: state.controller.distanceAtlasView(),
    };
  }

  (window as any).__gosx_scene3d_gi_wgpu_api = {
    octahedralEncode,
    octahedralDecode,
    ddgiWrapCoord,
    ddgiLogicalToRingCoord,
    ddgiRingToLogicalCoord,
    ddgiSnapOrigin,
    buildCascadeConfig,
    buildDDGIConfig,
    createController,
    describeAccelerationStructure,
    renderGIFrame,
    disposeGIResources,
    WGSL_GI_COMMON,
    WGSL_DDGI_SAMPLE,
    WGSL_RC_MERGE,
    WGSL_RC_RESOLVE,
    WGSL_GI_COMBINE,
    WGSL_GI_HIZ_INIT,
    WGSL_GI_HIZ_MIP,
    WGSL_GI_SSR_TRACE,
    WGSL_GI_COMPOSITE_HDR,
    WGSL_DDGI_CLASSIFY,
    buildDDGITraceWGSL,
    buildDDGIUpdateIrradianceWGSL,
    buildDDGIUpdateDistanceWGSL,
    buildRCTraceWGSL,
  };
})();
