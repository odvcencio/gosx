// WebGPU Tier-1 Real-Time Global Illumination:
//   - Radiance Cascades (directional multi-level cascade probing + far-to-near merging)
//   - DDGI Irradiance Probe Volumes (Fibonacci BVH ray tracing + octahedral irradiance/Chebyshev distance atlases)
//   - Combined near-field RC + far-field DDGI screen-space indirect GI resolve
//
// Exposed via window.__gosx_scene3d_gi_wgpu_api.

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
}

interface GIConfig {
  enabled: boolean;
  width: number;
  height: number;
  rcWeight: number;
  ddgiWeight: number;
  skyColor: [number, number, number];
  sunDirection: [number, number, number];
  sunColor: [number, number, number];
  sunIntensity: number;
  cascades: GICascadeConfig;
  ddgi: GIDDGIConfig;
}

interface GIHostOptions {
  inlineTiming?: boolean;
}

interface GICreateOptions {
  config?: Partial<GIConfig> & {
    cascades?: Partial<GICascadeConfig>;
    ddgi?: Partial<GIDDGIConfig>;
  };
  host?: GIHostOptions;
  bvh?: any;
  labelPrefix?: string;
}

interface GIFrameInput {
  host?: GIHostOptions;
  invViewProj?: Float32Array | number[];
  cameraPos?: [number, number, number];
  frameIndex?: number;
  bvh?: any;
  depthView?: any;
  normalView?: any;
  albedoView?: any;
  skyColor?: [number, number, number];
  sunDirection?: [number, number, number];
  sunColor?: [number, number, number];
  sunIntensity?: number;
  timestampWrites?: Record<string, unknown>;
}

interface GIStats {
  width: number;
  height: number;
  cascadeCount: number;
  probeCount: number;
  raysPerProbe: number;
  frameIndex: number;
  rcEnabled: boolean;
  ddgiEnabled: boolean;
}

interface GIController {
  prepare: () => void;
  setBVH: (bvhHandle: any) => void;
  update: (encoder: any, frame?: GIFrameInput) => boolean;
  resolve: (encoder: any, frame?: GIFrameInput) => boolean;
  resize: (width: number, height: number) => void;
  outputView: () => any;
  rcResolvedView: () => any;
  irradianceAtlasView: () => any;
  distanceAtlasView: () => any;
  getConfig: () => GIConfig;
  getStats: () => GIStats;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const GI_UNIFORM_FLOATS = 48; // 192 bytes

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
    "    skyColor: vec4f,",       // rgb, sunIntensity
    "    sunDir: vec4f,",         // xyz, intervalBase
    "    sunColor: vec4f,",       // rgb, maxRayDist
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
    "fn giSkyRadiance(dir: vec3f, p: GIParams) -> vec3f {",
    "    let up = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);",
    "    let sky = mix(p.skyColor.rgb * 0.25, p.skyColor.rgb, pow(up, 0.65));",
    "    let sunCos = max(dot(normalize(dir), normalize(p.sunDir.xyz)), 0.0);",
    "    return sky + p.sunColor.rgb * p.skyColor.w * pow(sunCos, 64.0) * 0.35;",
    "}",
    "fn giReconstructWorld(uv: vec2f, depth: f32, invVP: mat4x4f) -> vec3f {",
    "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);",
    "    let wp = invVP * ndc;",
    "    return wp.xyz / max(abs(wp.w), 1e-6) * sign(wp.w);",
    "}",
  ].join("\n");

  const WGSL_DDGI_SAMPLE = [
    "fn ddgiProbeCoordToAtlasUV(probeCoord: vec3u, octUV: vec2f, grid: vec3u, probeTexels: u32) -> vec2f {",
    "    let tileSize = f32(probeTexels + 2u);",
    "    let probeIndexX = probeCoord.x + probeCoord.y * grid.x;",
    "    let probeIndexY = probeCoord.z;",
    "    let atlasW = f32(grid.x * grid.y) * tileSize;",
    "    let atlasH = f32(grid.z) * tileSize;",
    "    let pixel = vec2f(f32(probeIndexX) * tileSize + 1.0, f32(probeIndexY) * tileSize + 1.0) + octUV * f32(probeTexels);",
    "    return pixel / vec2f(atlasW, atlasH);",
    "}",
    "fn ddgiSampleVolume(",
    "    worldPos: vec3f, normal: vec3f, viewDir: vec3f,",
    "    irrAtlas: texture_2d<f32>, distAtlas: texture_2d<f32>, linearSamp: sampler,",
    "    origin: vec3f, spacing: vec3f, grid: vec3u, normalBias: f32, chebBias: f32, irrSize: u32, distSize: u32",
    ") -> vec3f {",
    "    let biasedPos = worldPos + (normal * 0.2 + viewDir * 0.8) * normalBias;",
    "    let gridFloat = (biasedPos - origin) / max(spacing, vec3f(0.001));",
    "    let baseCoord = vec3i(floor(gridFloat));",
    "    let alpha = clamp(gridFloat - vec3f(baseCoord), vec3f(0.0), vec3f(1.0));",
    "    let maxCoord = vec3i(grid) - vec3i(1);",
    "    let irrOct = giOctEncode(normalize(normal));",
    "    var sumIrr = vec3f(0.0);",
    "    var sumWeight = 0.0;",
    "    for (var i = 0; i < 8; i = i + 1) {",
    "        let offset = vec3i(i & 1, (i >> 1) & 1, (i >> 2) & 1);",
    "        let probeCoord = clamp(baseCoord + offset, vec3i(0), maxCoord);",
    "        let probePos = origin + vec3f(probeCoord) * spacing;",
    "        let trilinear = select(1.0 - alpha.x, alpha.x, offset.x == 1) *",
    "                        select(1.0 - alpha.y, alpha.y, offset.y == 1) *",
    "                        select(1.0 - alpha.z, alpha.z, offset.z == 1);",
    "        let toProbe = probePos - worldPos;",
    "        let distToProbe = length(toProbe);",
    "        let dirToProbe = toProbe / max(distToProbe, 1e-5);",
    "        let backface = pow(max(0.0001, (dot(dirToProbe, normal) + 1.0) * 0.5), 2.0) + 0.2;",
    "        let distOct = giOctEncode(-dirToProbe);",
    "        let distUV = ddgiProbeCoordToAtlasUV(vec3u(probeCoord), distOct, grid, distSize);",
    "        let moments = textureSampleLevel(distAtlas, linearSamp, distUV, 0.0).rg;",
    "        var chebWeight = 1.0;",
    "        if (distToProbe > moments.x) {",
    "            let variance = max(abs(moments.y - moments.x * moments.x), chebBias);",
    "            let d = distToProbe - moments.x;",
    "            chebWeight = clamp(variance / (variance + d * d), 0.0, 1.0);",
    "            chebWeight = max(chebWeight * chebWeight * chebWeight, 0.001);",
    "        }",
    "        let w = max(0.00001, trilinear * backface * chebWeight);",
    "        let irrUV = ddgiProbeCoordToAtlasUV(vec3u(probeCoord), irrOct, grid, irrSize);",
    "        let irr = textureSampleLevel(irrAtlas, linearSamp, irrUV, 0.0).rgb;",
    "        sumIrr += irr * w;",
    "        sumWeight += w;",
    "    }",
    "    return sumIrr / max(sumWeight, 1e-5);",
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
      "@group(0) @binding(0) var<uniform> bvhHeader: BVHHeader;",
      "@group(0) @binding(1) var<storage, read> bvhNodes: array<BVHNode>;",
      "@group(0) @binding(2) var<storage, read> bvhTriIndices: array<u32>;",
      "@group(0) @binding(3) var<storage, read> bvhTriangles: array<BVHTriangle>;",
      "@group(0) @binding(4) var<storage, read> bvhShading: array<BVHTriangleShading>;",
      "@group(0) @binding(5) var<storage, read> bvhMaterials: array<BVHMaterial>;",
      "fn bvhTraceStacklessClosest(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> BVHHit { return BVHHit(tMax, 0.0, 0.0, 0u, 0u, 0u, 0u, 0u); }",
      "fn bvhTraceAnyHit(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32) -> bool { return false; }",
    ].join("\n");
  }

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
      "@compute @workgroup_size(64, 1, 1) fn ddgiTrace(@builtin(global_invocation_id) gid: vec3u) {",
      "    let raysPerProbe = max(giParams.ddgiGrid.w, 1u);",
      "    let totalProbes = giParams.ddgiGrid.x * giParams.ddgiGrid.y * giParams.ddgiGrid.z;",
      "    let rayIdx = gid.x;",
      "    let probeIdx = gid.y;",
      "    if (rayIdx >= raysPerProbe || probeIdx >= totalProbes) { return; }",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let px = probeIdx % nx;",
      "    let py = (probeIdx / nx) % ny;",
      "    let pz = probeIdx / (nx * ny);",
      "    let probePos = giParams.ddgiOrigin.xyz + vec3f(f32(px), f32(py), f32(pz)) * giParams.ddgiSpacing.xyz;",
      "    let rayDir = giFibonacciSphere(rayIdx, raysPerProbe, u32(giParams.cameraPos.w));",
      "    let hit = bvhTraceStacklessClosest(probePos, rayDir, 0.01, giParams.sunColor.w);",
      "    var radiance = vec3f(0.0);",
      "    var outDist = giParams.sunColor.w;",
      "    if (hit.hit != 0u) {",
      "        let surf = bvhSampleSurface(hit, rayDir);",
      "        let mat = bvhMaterials[surf.materialIndex];",
      "        if (surf.frontFace == 0u) {",
      "            outDist = -hit.t * 0.2;",
      "        } else {",
      "            outDist = hit.t;",
      "            let hitPos = probePos + rayDir * hit.t;",
      "            let sunL = normalize(giParams.sunDir.xyz);",
      "            let ndl = max(dot(surf.normal, sunL), 0.0);",
      "            var vis = 1.0;",
      "            if (ndl > 0.001) {",
      "                if (bvhTraceAnyHit(hitPos + surf.normal * 0.01, sunL, 0.005, giParams.sunColor.w)) { vis = 0.0; }",
      "            }",
      "            let direct = mat.baseColorOpacity.rgb * (giParams.sunColor.rgb * giParams.skyColor.w * ndl * vis / GI_PI);",
      "            let emissive = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
      "            let multiBounceIrr = ddgiSampleVolume(hitPos, surf.normal, -rayDir, prevIrradianceAtlas, prevDistanceAtlas, atlasSampler, giParams.ddgiOrigin.xyz, giParams.ddgiSpacing.xyz, giParams.ddgiGrid.xyz, giParams.ddgiSpacing.w, 0.05, giParams.atlasParams.x, giParams.atlasParams.y);",
      "            radiance = direct + emissive + mat.baseColorOpacity.rgb * multiBounceIrr * 0.65;",
      "        }",
      "    } else {",
      "        radiance = giSkyRadiance(rayDir, giParams);",
      "    }",
      "    ddgiRayResults[probeIdx * raysPerProbe + rayIdx] = vec4f(radiance, outDist);",
      "}",
    ].join("\n");
  }

  function buildDDGIUpdateIrradianceWGSL(): string {
    return [
      WGSL_GI_COMMON,
      "@group(0) @binding(0) var<uniform> giParams: GIParams;",
      "@group(0) @binding(1) var<storage, read> ddgiRayResults: array<vec4f>;",
      "@group(0) @binding(2) var prevIrrAtlas: texture_2d<f32>;",
      "@group(0) @binding(3) var outIrrAtlas: texture_storage_2d<rgba16float, write>;",
      "@compute @workgroup_size(8, 8, 1) fn updateIrradiance(@builtin(global_invocation_id) gid: vec3u) {",
      "    let probeSize = giParams.atlasParams.x;",
      "    let tileSize = probeSize + 2u;",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let nz = giParams.ddgiGrid.z;",
      "    let atlasW = nx * ny * tileSize;",
      "    let atlasH = nz * tileSize;",
      "    if (gid.x >= atlasW || gid.y >= atlasH) { return; }",
      "    let tileX = gid.x / tileSize;",
      "    let tileY = gid.y / tileSize;",
      "    let localX = gid.x % tileSize;",
      "    let localY = gid.y % tileSize;",
      "    let probeIdx = tileX + tileY * (nx * ny);",
      "    var innerX = i32(localX) - 1;",
      "    var innerY = i32(localY) - 1;",
      "    if (localX == 0u || localX == tileSize - 1u || localY == 0u || localY == tileSize - 1u) {",
      "        if (localX == 0u) { innerX = 0; } else if (localX == tileSize - 1u) { innerX = i32(probeSize) - 1; }",
      "        if (localY == 0u) { innerY = 0; } else if (localY == tileSize - 1u) { innerY = i32(probeSize) - 1; }",
      "        innerX = i32(probeSize) - 1 - innerX;",
      "        innerY = i32(probeSize) - 1 - innerY;",
      "    }",
      "    let octUV = (vec2f(f32(innerX), f32(innerY)) + 0.5) / f32(probeSize);",
      "    let texelDir = giOctDecode(octUV);",
      "    let raysPerProbe = max(giParams.ddgiGrid.w, 1u);",
      "    var sumIrr = vec3f(0.0);",
      "    var sumW = 0.0;",
      "    for (var r = 0u; r < raysPerProbe; r += 1u) {",
      "        let sample = ddgiRayResults[probeIdx * raysPerProbe + r];",
      "        if (sample.w < 0.0) { continue; }",
      "        let rayDir = giFibonacciSphere(r, raysPerProbe, u32(giParams.cameraPos.w));",
      "        let w = max(dot(texelDir, rayDir), 0.0);",
      "        sumIrr += sample.rgb * w;",
      "        sumW += w;",
      "    }",
      "    let newIrr = sumIrr / max(sumW, 1e-4);",
      "    let prevIrr = textureLoad(prevIrrAtlas, vec2i(gid.xy), 0).rgb;",
      "    let hyst = select(giParams.ddgiOrigin.w, 0.0, giParams.cameraPos.w < 0.5);",
      "    let blended = mix(newIrr, prevIrr, hyst);",
      "    textureStore(outIrrAtlas, vec2i(gid.xy), vec4f(blended, 1.0));",
      "}",
    ].join("\n");
  }

  function buildDDGIUpdateDistanceWGSL(): string {
    return [
      WGSL_GI_COMMON,
      "@group(0) @binding(0) var<uniform> giParams: GIParams;",
      "@group(0) @binding(1) var<storage, read> ddgiRayResults: array<vec4f>;",
      "@group(0) @binding(2) var prevDistAtlas: texture_2d<f32>;",
      "@group(0) @binding(3) var outDistAtlas: texture_storage_2d<rg16float, write>;",
      "@compute @workgroup_size(8, 8, 1) fn updateDistance(@builtin(global_invocation_id) gid: vec3u) {",
      "    let probeSize = giParams.atlasParams.y;",
      "    let tileSize = probeSize + 2u;",
      "    let nx = giParams.ddgiGrid.x;",
      "    let ny = giParams.ddgiGrid.y;",
      "    let nz = giParams.ddgiGrid.z;",
      "    let atlasW = nx * ny * tileSize;",
      "    let atlasH = nz * tileSize;",
      "    if (gid.x >= atlasW || gid.y >= atlasH) { return; }",
      "    let tileX = gid.x / tileSize;",
      "    let tileY = gid.y / tileSize;",
      "    let localX = gid.x % tileSize;",
      "    let localY = gid.y % tileSize;",
      "    let probeIdx = tileX + tileY * (nx * ny);",
      "    var innerX = clamp(i32(localX) - 1, 0, i32(probeSize) - 1);",
      "    var innerY = clamp(i32(localY) - 1, 0, i32(probeSize) - 1);",
      "    let octUV = (vec2f(f32(innerX), f32(innerY)) + 0.5) / f32(probeSize);",
      "    let texelDir = giOctDecode(octUV);",
      "    let raysPerProbe = max(giParams.ddgiGrid.w, 1u);",
      "    let maxD = max(giParams.ddgiSpacing.x, max(giParams.ddgiSpacing.y, giParams.ddgiSpacing.z)) * 2.0;",
      "    var sumD = 0.0;",
      "    var sumD2 = 0.0;",
      "    var sumW = 0.0;",
      "    for (var r = 0u; r < raysPerProbe; r += 1u) {",
      "        let sample = ddgiRayResults[probeIdx * raysPerProbe + r];",
      "        let d = clamp(abs(sample.w), 0.0, maxD);",
      "        let rayDir = giFibonacciSphere(r, raysPerProbe, u32(giParams.cameraPos.w));",
      "        let w = pow(max(dot(texelDir, rayDir), 0.0), 16.0);",
      "        sumD += d * w;",
      "        sumD2 += d * d * w;",
      "        sumW += w;",
      "    }",
      "    let newMoments = vec2f(sumD, sumD2) / max(sumW, 1e-4);",
      "    let prevMoments = textureLoad(prevDistAtlas, vec2i(gid.xy), 0).rg;",
      "    let hyst = select(giParams.ddgiOrigin.w, 0.0, giParams.cameraPos.w < 0.5);",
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
      "    let rng = rcIntervalRange(cIdx, giParams.sunDir.w, branch);",
      "    let origin = worldPos + nrm * 0.02;",
      "    let hit = bvhTraceStacklessClosest(origin, dir, max(0.005, rng.x), rng.y);",
      "    if (hit.hit != 0u) {",
      "        let surf = bvhSampleSurface(hit, dir);",
      "        let mat = bvhMaterials[surf.materialIndex];",
      "        let sunL = normalize(giParams.sunDir.xyz);",
      "        let ndl = max(dot(surf.normal, sunL), 0.0);",
      "        let hitP = origin + dir * hit.t;",
      "        var vis = 1.0;",
      "        if (ndl > 0.001 && bvhTraceAnyHit(hitP + surf.normal * 0.01, sunL, 0.005, giParams.sunColor.w)) { vis = 0.0; }",
      "        let direct = mat.baseColorOpacity.rgb * (giParams.sunColor.rgb * giParams.skyColor.w * ndl * vis / GI_PI);",
      "        let emis = mat.emissiveColorStrength.rgb * mat.emissiveColorStrength.w;",
      "        textureStore(rcOut, vec2i(gid.xy), vec4f(direct + emis, 0.0));",
      "    } else {",
      "        let sky = select(vec3f(0.0), giSkyRadiance(dir, giParams), cIdx + 1u >= giParams.rcParams.x);",
      "        textureStore(rcOut, vec2i(gid.xy), vec4f(sky, 1.0));",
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
    "    let rcIrr = textureLoad(rcResolvedTex, vec2i(gid.xy), 0).rgb;",
    "    let ddgiIrr = ddgiSampleVolume(worldPos, normal, viewDir, irrAtlas, distAtlas, linearSamp, giParams.ddgiOrigin.xyz, giParams.ddgiSpacing.xyz, giParams.ddgiGrid.xyz, giParams.ddgiSpacing.w, 0.05, giParams.atlasParams.x, giParams.atlasParams.y);",
    "    let wRC = giParams.screenSize.z;",
    "    let wDDGI = giParams.screenSize.w;",
    "    let wSum = max(wRC + wDDGI, 1e-4);",
    "    let combined = (rcIrr * wRC + ddgiIrr * wDDGI) / wSum;",
    "    textureStore(giOut, vec2i(gid.xy), vec4f(combined, 1.0));",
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
    const orig = src.origin || [-12, -2, -12];
    const sp = src.probeSpacing || [3, 2, 3];
    return {
      enabled: src.enabled !== false,
      gridDims: [
        Math.max(2, Math.min(32, (gd[0] ?? 8) | 0)),
        Math.max(2, Math.min(16, (gd[1] ?? 4) | 0)),
        Math.max(2, Math.min(32, (gd[2] ?? 8) | 0)),
      ],
      origin: [orig[0] ?? -12, orig[1] ?? -2, orig[2] ?? -12],
      probeSpacing: [Math.max(0.25, sp[0] ?? 3), Math.max(0.25, sp[1] ?? 2), Math.max(0.25, sp[2] ?? 3)],
      raysPerProbe: Math.max(16, Math.min(256, (src.raysPerProbe ?? 64) | 0)),
      irradianceProbeSize: Math.max(4, Math.min(16, (src.irradianceProbeSize ?? 8) | 0)),
      distanceProbeSize: Math.max(8, Math.min(32, (src.distanceProbeSize ?? 16) | 0)),
      hysteresis: Math.max(0.0, Math.min(0.99, src.hysteresis ?? 0.97)),
      normalBias: Math.max(0.0, Math.min(1.0, src.normalBias ?? 0.15)),
      chebyshevBias: Math.max(0.001, Math.min(1.0, src.chebyshevBias ?? 0.05)),
      multiBounce: Math.max(0.0, Math.min(1.0, src.multiBounce ?? 0.65)),
    };
  }

  function normalizeConfig(input?: GICreateOptions["config"]): GIConfig {
    const src = input || {};
    const sky = src.skyColor || [0.35, 0.55, 0.9];
    const sunD = src.sunDirection || [0.4, 0.85, 0.35];
    const sunC = src.sunColor || [1.0, 0.96, 0.9];
    return {
      enabled: src.enabled !== false,
      width: Math.max(1, (src.width ?? 640) | 0),
      height: Math.max(1, (src.height ?? 360) | 0),
      rcWeight: Math.max(0, src.rcWeight ?? 0.55),
      ddgiWeight: Math.max(0, src.ddgiWeight ?? 0.45),
      skyColor: [sky[0] ?? 0.35, sky[1] ?? 0.55, sky[2] ?? 0.9],
      sunDirection: [sunD[0] ?? 0.4, sunD[1] ?? 0.85, sunD[2] ?? 0.35],
      sunColor: [sunC[0] ?? 1.0, sunC[1] ?? 0.96, sunC[2] ?? 0.9],
      sunIntensity: Math.max(0, src.sunIntensity ?? 3.0),
      cascades: buildCascadeConfig(src.cascades),
      ddgi: buildDDGIConfig(src.ddgi),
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

    const uniformBuffer = device.createBuffer({
      label: prefix + "params",
      size: GI_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const cascadeUniformBuffers: any[] = [];
    for (let c = 0; c < cfg.cascades.cascadeCount; c++) {
      cascadeUniformBuffers.push(device.createBuffer({
        label: `${prefix}rc-params-${c}`,
        size: GI_UNIFORM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }));
    }

    const totalProbes = cfg.ddgi.gridDims[0] * cfg.ddgi.gridDims[1] * cfg.ddgi.gridDims[2];
    const ddgiRayBuffer = device.createBuffer({
      label: prefix + "ddgi-rays",
      size: Math.max(64, totalProbes * cfg.ddgi.raysPerProbe * 16),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const linearSampler = device.createSampler({
      label: prefix + "sampler",
      magFilter: "linear",
      minFilter: "linear",
    });

    const irrW = cfg.ddgi.gridDims[0] * cfg.ddgi.gridDims[1] * (cfg.ddgi.irradianceProbeSize + 2);
    const irrH = cfg.ddgi.gridDims[2] * (cfg.ddgi.irradianceProbeSize + 2);
    const distW = cfg.ddgi.gridDims[0] * cfg.ddgi.gridDims[1] * (cfg.ddgi.distanceProbeSize + 2);
    const distH = cfg.ddgi.gridDims[2] * (cfg.ddgi.distanceProbeSize + 2);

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
    let distA = makeAtlasTex("ddgi-dist-a", distW, distH, "rg16float");
    let distB = makeAtlasTex("ddgi-dist-b", distW, distH, "rg16float");

    let rcCascadesA: { tex: any; view: any }[] = [];
    let rcCascadesB: { tex: any; view: any }[] = [];
    let rcResolved: { tex: any; view: any } | null = null;
    let giOutput: { tex: any; view: any } | null = null;
    let fallbackDepth: { tex: any; view: any } | null = null;
    let fallbackNormal: { tex: any; view: any } | null = null;

    const allocScreenTextures = (w: number, h: number): void => {
      const destroyPair = (p: { tex: any } | null): void => {
        if (p && p.tex && typeof p.tex.destroy === "function") p.tex.destroy();
      };
      for (const c of rcCascadesA) destroyPair(c);
      for (const c of rcCascadesB) destroyPair(c);
      destroyPair(rcResolved);
      destroyPair(giOutput);
      destroyPair(fallbackDepth);
      destroyPair(fallbackNormal);
      rcCascadesA = [];
      rcCascadesB = [];

      for (let c = 0; c < cfg.cascades.cascadeCount; c++) {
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
      rcResolved = makeAtlasTex("rc-resolved", w, h, "rgba16float");
      giOutput = makeAtlasTex("output", w, h, "rgba16float");

      const fdTex = device.createTexture({
        label: prefix + "fallback-depth",
        size: [w, h, 1],
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      fallbackDepth = { tex: fdTex, view: fdTex.createView() };
      fallbackNormal = makeAtlasTex("fallback-normal", w, h, "rgba16float");
    };

    allocScreenTextures(cfg.width, cfg.height);

    let pipelines: Record<string, any> = {};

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
      const makeCompute = (name: string, code: string, entryPoint: string): any => {
        const module = device.createShaderModule({ label: prefix + name, code });
        return device.createComputePipeline({
          label: prefix + name,
          layout: "auto",
          compute: { module, entryPoint },
        });
      };
      pipelines = {
        ddgiTrace: makeCompute("ddgi-trace", buildDDGITraceWGSL(), "ddgiTrace"),
        ddgiIrr: makeCompute("ddgi-irr", buildDDGIUpdateIrradianceWGSL(), "updateIrradiance"),
        ddgiDist: makeCompute("ddgi-dist", buildDDGIUpdateDistanceWGSL(), "updateDistance"),
        rcTrace: makeCompute("rc-trace", buildRCTraceWGSL(), "rcTrace"),
        rcMerge: makeCompute("rc-merge", WGSL_RC_MERGE, "rcMerge"),
        rcResolve: makeCompute("rc-resolve", WGSL_RC_RESOLVE, "rcResolve"),
        combine: makeCompute("combine", WGSL_GI_COMBINE, "giCombine"),
      };
    };

    const writeParams = (frame: GIFrameInput | undefined, cascadeIdx: number, targetBuf: any): void => {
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
      uniformF32[22] = cfg.rcWeight; uniformF32[23] = cfg.ddgiWeight;

      const sky = (frame && frame.skyColor) || cfg.skyColor;
      uniformF32[24] = sky[0] ?? 0.35; uniformF32[25] = sky[1] ?? 0.55; uniformF32[26] = sky[2] ?? 0.9;
      uniformF32[27] = frame && frame.sunIntensity != null ? frame.sunIntensity : cfg.sunIntensity;

      const sunD = (frame && frame.sunDirection) || cfg.sunDirection;
      uniformF32[28] = sunD[0] ?? 0.4; uniformF32[29] = sunD[1] ?? 0.85; uniformF32[30] = sunD[2] ?? 0.35;
      uniformF32[31] = cfg.cascades.intervalBase;

      const sunC = (frame && frame.sunColor) || cfg.sunColor;
      uniformF32[32] = sunC[0] ?? 1.0; uniformF32[33] = sunC[1] ?? 0.96; uniformF32[34] = sunC[2] ?? 0.9;
      uniformF32[35] = cfg.cascades.maxRayDistance;

      uniformF32[36] = cfg.ddgi.origin[0]; uniformF32[37] = cfg.ddgi.origin[1]; uniformF32[38] = cfg.ddgi.origin[2];
      uniformF32[39] = cfg.ddgi.hysteresis;

      uniformF32[40] = cfg.ddgi.probeSpacing[0]; uniformF32[41] = cfg.ddgi.probeSpacing[1]; uniformF32[42] = cfg.ddgi.probeSpacing[2];
      uniformF32[43] = cfg.ddgi.normalBias;

      uniformU32[44] = cfg.ddgi.gridDims[0] >>> 0;
      uniformU32[45] = cfg.ddgi.gridDims[1] >>> 0;
      uniformU32[46] = cfg.ddgi.gridDims[2] >>> 0;
      uniformU32[47] = cfg.ddgi.raysPerProbe >>> 0;

      // Note: GI_UNIFORM_FLOATS = 48 covers up to index 47; ensure buffer >= 56 floats if rcParams/atlasParams appended.
      device.queue.writeBuffer(targetBuf, 0, uniformData);
      void cascadeIdx;
    };

    // Expand uniform buffer capacity to 56 floats (224 bytes) for rcParams + atlasParams
    const fullUniformData = new ArrayBuffer(56 * 4);
    const fullF32 = new Float32Array(fullUniformData);
    const fullU32 = new Uint32Array(fullUniformData);

    const writeFullParams = (frame: GIFrameInput | undefined, cascadeIdx: number, targetBuf: any): void => {
      writeParams(frame, cascadeIdx, targetBuf);
      fullF32.set(uniformF32, 0);
      fullU32[48] = cfg.cascades.cascadeCount >>> 0;
      fullU32[49] = cfg.cascades.baseProbeSpacing >>> 0;
      fullU32[50] = cfg.cascades.baseRaysPerProbe >>> 0;
      fullU32[51] = cfg.cascades.branchingFactor >>> 0;
      fullU32[52] = cfg.ddgi.irradianceProbeSize >>> 0;
      fullU32[53] = cfg.ddgi.distanceProbeSize >>> 0;
      fullU32[54] = cascadeIdx >>> 0;
      fullU32[55] = 0;
      device.queue.writeBuffer(targetBuf, 0, fullUniformData);
    };

    // Reallocate uniform buffers at 224 bytes
    uniformBuffer.destroy?.();
    const mainUniformBuffer = device.createBuffer({
      label: prefix + "params-full",
      size: 56 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    for (let c = 0; c < cascadeUniformBuffers.length; c++) {
      cascadeUniformBuffers[c].destroy?.();
      cascadeUniformBuffers[c] = device.createBuffer({
        label: `${prefix}rc-params-${c}`,
        size: 56 * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }

    const beginCompute = (encoder: any, name: string, frame: GIFrameInput | undefined): any => {
      const inlineTiming = Boolean((frame && frame.host && frame.host.inlineTiming) || (defaultHost && defaultHost.inlineTiming));
      const desc: Record<string, unknown> = { label: prefix + name };
      const tsWrites = frame && frame.timestampWrites && frame.timestampWrites[name];
      // CRITICAL: Never attach timestampWrites to compute passes when host.inlineTiming is active.
      if (tsWrites && !inlineTiming) desc.timestampWrites = tsWrites;
      return encoder.beginComputePass(desc);
    };

    const update = (encoder: any, frame?: GIFrameInput): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      if (frame && frame.bvh) bvhHandle = frame.bvh;
      prepare();
      writeFullParams(frame, 0, mainUniformBuffer);

      const activeBVH = ensureBVHHandle();

      // 1. DDGI Probe Ray Trace + Irradiance/Distance Octahedral Update
      if (cfg.ddgi.enabled && activeBVH) {
        const bvhBuffers = activeBVH.getBuffers();
        const tracePass = beginCompute(encoder, "ddgi-trace", frame);
        const tracePipe = pipelines.ddgiTrace;
        const bvhBG = activeBVH.createBindGroup(device, tracePipe.getBindGroupLayout(0));
        const ddgiBG = device.createBindGroup({
          layout: tracePipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer } },
            { binding: 1, resource: { buffer: ddgiRayBuffer } },
            { binding: 2, resource: irrA.view },
            { binding: 3, resource: distA.view },
            { binding: 4, resource: linearSampler },
          ],
        });
        tracePass.setPipeline(tracePipe);
        tracePass.setBindGroup(0, bvhBG);
        tracePass.setBindGroup(1, ddgiBG);
        tracePass.dispatchWorkgroups(Math.ceil(cfg.ddgi.raysPerProbe / 64), totalProbes, 1);
        tracePass.end();
        void bvhBuffers;

        // Update irradiance atlas (irrA -> irrB)
        const irrPass = beginCompute(encoder, "ddgi-irr", frame);
        const irrPipe = pipelines.ddgiIrr;
        irrPass.setPipeline(irrPipe);
        irrPass.setBindGroup(0, device.createBindGroup({
          layout: irrPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer } },
            { binding: 1, resource: { buffer: ddgiRayBuffer } },
            { binding: 2, resource: irrA.view },
            { binding: 3, resource: irrB.view },
          ],
        }));
        irrPass.dispatchWorkgroups(Math.ceil(irrW / 8), Math.ceil(irrH / 8), 1);
        irrPass.end();

        // Update distance atlas (distA -> distB)
        const distPass = beginCompute(encoder, "ddgi-dist", frame);
        const distPipe = pipelines.ddgiDist;
        distPass.setPipeline(distPipe);
        distPass.setBindGroup(0, device.createBindGroup({
          layout: distPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: mainUniformBuffer } },
            { binding: 1, resource: { buffer: ddgiRayBuffer } },
            { binding: 2, resource: distA.view },
            { binding: 3, resource: distB.view },
          ],
        }));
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
          pass.setBindGroup(0, activeBVH.createBindGroup(device, pipe.getBindGroupLayout(0)));
          pass.setBindGroup(1, device.createBindGroup({
            layout: pipe.getBindGroupLayout(1),
            entries: [
              { binding: 0, resource: { buffer: cascadeUniformBuffers[c]! } },
              { binding: 1, resource: depthView },
              { binding: 2, resource: normalView },
              { binding: 3, resource: target.view },
            ],
          }));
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
          pass.setBindGroup(0, device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: cascadeUniformBuffers[c]! } },
              { binding: 1, resource: nearSrc.view },
              { binding: 2, resource: farSrc.view },
              { binding: 3, resource: mergedDst.view },
            ],
          }));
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
        resPass.setBindGroup(0, device.createBindGroup({
          layout: resPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: cascadeUniformBuffers[0]! } },
            { binding: 1, resource: mergedC0.view },
            { binding: 2, resource: depthView },
            { binding: 3, resource: normalView },
            { binding: 4, resource: rcResolved!.view },
          ],
        }));
        resPass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
        resPass.end();
      }

      frameIndex++;
      return true;
    };

    const resolve = (encoder: any, frame?: GIFrameInput): boolean => {
      if (disposed || !cfg.enabled || !encoder) return false;
      prepare();
      writeFullParams(frame, 0, mainUniformBuffer);
      const depthView = (frame && frame.depthView) || fallbackDepth!.view;
      const normalView = (frame && frame.normalView) || fallbackNormal!.view;

      const pass = beginCompute(encoder, "gi-combine", frame);
      const pipe = pipelines.combine;
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: mainUniformBuffer } },
          { binding: 1, resource: rcResolved!.view },
          { binding: 2, resource: irrA.view },
          { binding: 3, resource: distA.view },
          { binding: 4, resource: depthView },
          { binding: 5, resource: normalView },
          { binding: 6, resource: linearSampler },
          { binding: 7, resource: giOutput!.view },
        ],
      }));
      pass.dispatchWorkgroups(Math.ceil(cfg.width / 8), Math.ceil(cfg.height / 8), 1);
      pass.end();
      return true;
    };

    return {
      prepare,
      setBVH: (handle: any) => { bvhHandle = handle; },
      update,
      resolve,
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
      rcResolvedView: () => (rcResolved ? rcResolved.view : null),
      irradianceAtlasView: () => irrA.view,
      distanceAtlasView: () => distA.view,
      getConfig: () => cfg,
      getStats: () => ({
        width: cfg.width,
        height: cfg.height,
        cascadeCount: cfg.cascades.cascadeCount,
        probeCount: totalProbes,
        raysPerProbe: cfg.ddgi.raysPerProbe,
        frameIndex,
        rcEnabled: cfg.cascades.enabled,
        ddgiEnabled: cfg.ddgi.enabled,
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        mainUniformBuffer.destroy?.();
        for (const b of cascadeUniformBuffers) b.destroy?.();
        ddgiRayBuffer.destroy?.();
        irrA.tex.destroy?.(); irrB.tex.destroy?.();
        distA.tex.destroy?.(); distB.tex.destroy?.();
        for (const c of rcCascadesA) c.tex.destroy?.();
        for (const c of rcCascadesB) c.tex.destroy?.();
        rcResolved?.tex.destroy?.();
        giOutput?.tex.destroy?.();
        fallbackDepth?.tex.destroy?.();
        fallbackNormal?.tex.destroy?.();
        if (fallbackBVH && typeof fallbackBVH.dispose === "function") fallbackBVH.dispose();
        pipelines = {};
      },
      isDisposed: () => disposed,
    };
  }

  (window as any).__gosx_scene3d_gi_wgpu_api = {
    octahedralEncode,
    octahedralDecode,
    buildCascadeConfig,
    buildDDGIConfig,
    createController,
    WGSL_GI_COMMON,
    WGSL_DDGI_SAMPLE,
    WGSL_RC_MERGE,
    WGSL_RC_RESOLVE,
    WGSL_GI_COMBINE,
    buildDDGITraceWGSL,
    buildDDGIUpdateIrradianceWGSL,
    buildDDGIUpdateDistanceWGSL,
    buildRCTraceWGSL,
  };
})();
