// WebGPU 3D Froxel Volumetric Fog and God-Rays compute pipeline.
// Exposed via window.__gosx_scene3d_volumetrics_wgpu_api.
//
// Passes:
//   1. Light & height-fog density injection into 3D froxel grid (Henyey-Greenstein phase)
//   2. Temporal reprojection & EMA accumulation against previous-frame history volume
//   3. Front-to-back Beer-Lambert slice integration along Z
//   4. Fullscreen composite against scene color and depth buffer

interface VolumetricLightInput {
  kind?: string;
  position?: number[];
  direction?: number[];
  color?: number[];
  intensity?: number;
  range?: number;
  spotAngle?: number;
}

interface VolumetricConfigInput {
  enabled?: boolean;
  gridWidth?: number;
  gridHeight?: number;
  gridDepth?: number;
  near?: number;
  far?: number;
  depthDistribution?: number;
  baseDensity?: number;
  heightFalloff?: number;
  baseHeight?: number;
  anisotropy?: number;
  albedo?: number[];
  ambientColor?: number[];
  ambientIntensity?: number;
  sunColor?: number[];
  sunDirection?: number[];
  sunIntensity?: number;
  temporalBlend?: number;
  jitter?: boolean;
  extinctionScale?: number;
  godRaysIntensity?: number;
  lights?: VolumetricLightInput[];
}

interface VolumetricsHostOptions {
  inlineTiming?: boolean;
}

interface VolumetricsCreateOptions {
  host?: VolumetricsHostOptions;
  config?: VolumetricConfigInput;
  labelPrefix?: string;
}

interface VolumetricsFrameInput {
  host?: VolumetricsHostOptions;
  config?: VolumetricConfigInput;
  invViewProj?: Float32Array | number[];
  prevViewProj?: Float32Array | number[];
  cameraPos?: number[];
  timestampWrites?: Record<string, unknown>;
}

interface VolumetricsCompositeOptions {
  outputFormat?: string;
}

interface VolumetricsController {
  prepare: (outputFormat?: string) => void;
  update: (encoder: any, frame?: VolumetricsFrameInput) => boolean;
  composite: (encoder: any, inputView: any, depthView: any, outputView: any, opts?: VolumetricsCompositeOptions) => boolean;
  integratedView: () => any;
  rawView: () => any;
  historyView: () => any;
  gridSize: () => [number, number, number];
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  const MAX_LIGHTS = 64;
  const UNIFORM_FLOATS = 64; // 256 bytes

  const WGSL_FROXEL_COMMON = [
    "struct FroxelParams {",
    "    invViewProj: mat4x4f,",
    "    prevViewProj: mat4x4f,",
    "    cameraPos: vec4f,",
    "    sunDir: vec4f,",
    "    sunColor: vec4f,",
    "    ambientColor: vec4f,",
    "    fogParams: vec4f,",
    "    gridParams: vec4f,",
    "    depthParams: vec4f,",
    "    albedoParams: vec4f,",
    "};",
    "struct VolumetricLight {",
    "    posRange: vec4f,",
    "    colorIntensity: vec4f,",
    "    dirSpotKind: vec4f,",
    "};",
    "fn froxelSliceDepth(sliceF: f32, numSlices: f32, nearZ: f32, farZ: f32, distPow: f32) -> f32 {",
    "    let t = clamp(sliceF / max(numSlices, 1.0), 0.0, 1.0);",
    "    let ratio = max(farZ / max(nearZ, 0.001), 1.0001);",
    "    return nearZ * pow(ratio, pow(t, max(distPow, 0.25)));",
    "}",
    "fn froxelSliceFromViewZ(viewZ: f32, numSlices: f32, nearZ: f32, farZ: f32, distPow: f32) -> f32 {",
    "    let safeNear = max(nearZ, 0.001);",
    "    let safeFar = max(farZ, safeNear + 0.01);",
    "    let denom = max(log(safeFar / safeNear), 1e-5);",
    "    let t = clamp(log(clamp(viewZ, safeNear, safeFar) / safeNear) / denom, 0.0, 1.0);",
    "    return pow(t, 1.0 / max(distPow, 0.25)) * numSlices;",
    "}",
    "fn froxelWorldAtSlice(uv: vec2f, sliceF: f32, p: FroxelParams) -> vec3f {",
    "    let ndcXY = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);",
    "    let farClip = p.invViewProj * vec4f(ndcXY, 1.0, 1.0);",
    "    let farW = select(max(abs(farClip.w), 1e-5), -max(abs(farClip.w), 1e-5), farClip.w < 0.0);",
    "    let farWorld = farClip.xyz / farW;",
    "    let nearClip = p.invViewProj * vec4f(ndcXY, 0.0, 1.0);",
    "    let nearW = select(max(abs(nearClip.w), 1e-5), -max(abs(nearClip.w), 1e-5), nearClip.w < 0.0);",
    "    let nearWorld = nearClip.xyz / nearW;",
    "    let rayDelta = farWorld - nearWorld;",
    "    let rayLen = length(rayDelta);",
    "    let rayDir = select(vec3f(0.0, 0.0, -1.0), rayDelta / max(rayLen, 1e-6), rayLen > 1e-6);",
    "    let zDist = froxelSliceDepth(sliceF, p.gridParams.z, p.gridParams.w, p.depthParams.x, p.depthParams.y);",
    "    return p.cameraPos.xyz + rayDir * zDist;",
    "}",
    "fn froxelHeightDensity(worldY: f32, baseDensity: f32, falloff: f32, baseH: f32) -> f32 {",
    "    let dh = max(0.0, worldY - baseH);",
    "    return max(0.0, baseDensity) * exp(-clamp(max(0.0, falloff) * dh, 0.0, 40.0));",
    "}",
    "fn froxelHenyeyGreenstein(cosTheta: f32, g: f32) -> f32 {",
    "    let gc = clamp(g, -0.95, 0.95);",
    "    let g2 = gc * gc;",
    "    let d = max(1e-5, 1.0 + g2 - 2.0 * gc * clamp(cosTheta, -1.0, 1.0));",
    "    return (1.0 - g2) / (12.5663706 * d * sqrt(d));",
    "}",
    "fn froxelIGN3(coord: vec3f, frame: f32) -> f32 {",
    "    let p = coord.xy + vec2f(coord.z * 11.3 + frame * 5.588238, coord.z * 17.7 + frame * 5.588238);",
    "    return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));",
    "}",
  ].join("\n");

  const WGSL_FROXEL_INJECT_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var<storage, read> lights: array<VolumetricLight>;",
    "@group(0) @binding(2) var rawOut: texture_storage_3d<rgba16float, write>;",
    "@compute @workgroup_size(4, 4, 4) fn injectMain(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = textureDimensions(rawOut);",
    "    if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) { return; }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(dims.xy);",
    "    let jitter = select(0.0, froxelIGN3(vec3f(gid), params.cameraPos.w) - 0.5, params.depthParams.w > 0.5);",
    "    let sliceF = clamp(f32(gid.z) + 0.5 + jitter, 0.01, f32(dims.z));",
    "    let worldPos = froxelWorldAtSlice(uv, sliceF, params);",
    "    let viewVec = worldPos - params.cameraPos.xyz;",
    "    let viewLen = length(viewVec);",
    "    let viewDir = select(vec3f(0.0, 0.0, -1.0), viewVec / max(viewLen, 1e-6), viewLen > 1e-6);",
    "    let density = froxelHeightDensity(worldPos.y, params.fogParams.x, params.fogParams.y, params.fogParams.z);",
    "    let extinction = density * max(0.0, params.fogParams.w);",
    "    let sunLen = length(params.sunDir.xyz);",
    "    let sunDir = select(vec3f(0.0, 1.0, 0.0), params.sunDir.xyz / max(sunLen, 1e-6), sunLen > 1e-6);",
    "    let sunCos = dot(viewDir, sunDir);",
    "    let sunPhase = froxelHenyeyGreenstein(sunCos, params.sunColor.w);",
    "    var scatter = max(params.sunColor.rgb, vec3f(0.0)) * max(0.0, params.sunDir.w) * max(0.0, params.ambientColor.w) * sunPhase;",
    "    scatter += max(params.ambientColor.rgb, vec3f(0.0)) * 0.07957747;",
    "    let lightCount = min(u32(max(0.0, params.albedoParams.w) + 0.5), 64u);",
    "    for (var i = 0u; i < lightCount; i = i + 1u) {",
    "        let l = lights[i];",
    "        let kindVal = l.dirSpotKind.w;",
    "        let ldLen = length(l.dirSpotKind.xyz);",
    "        let lightFwd = select(vec3f(0.0, -1.0, 0.0), l.dirSpotKind.xyz / max(ldLen, 1e-6), ldLen > 1e-6);",
    "        var lDir = -lightFwd;",
    "        var atten = 1.0;",
    "        if (kindVal < 2.5) {",
    "            let toLight = l.posRange.xyz - worldPos;",
    "            let dist = length(toLight);",
    "            lDir = select(vec3f(0.0, 1.0, 0.0), toLight / max(dist, 1e-4), dist > 1e-4);",
    "            let rNorm = clamp(dist / max(l.posRange.w, 0.1), 0.0, 1.0);",
    "            let w = max(0.0, 1.0 - rNorm * rNorm * rNorm * rNorm);",
    "            atten = (w * w) / (1.0 + dist * dist);",
    "            if (kindVal <= 1.0) {",
    "                let cosA = dot(-lDir, lightFwd);",
    "                atten *= smoothstep(kindVal - 0.08, kindVal + 0.08, cosA);",
    "            }",
    "        }",
    "        let lPhase = froxelHenyeyGreenstein(dot(viewDir, lDir), params.sunColor.w);",
    "        scatter += max(l.colorIntensity.rgb, vec3f(0.0)) * max(0.0, l.colorIntensity.w) * atten * lPhase;",
    "    }",
    "    let inScatter = scatter * max(params.albedoParams.rgb, vec3f(0.0)) * density;",
    "    let safeScatter = clamp(select(vec3f(0.0), inScatter, inScatter == inScatter), vec3f(0.0), vec3f(64.0));",
    "    let safeExtinction = clamp(select(0.0, extinction, extinction == extinction), 0.0, 64.0);",
    "    textureStore(rawOut, vec3i(gid), vec4f(safeScatter, safeExtinction));",
    "}",
  ].join("\n");

  const WGSL_FROXEL_TEMPORAL_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var rawTex: texture_3d<f32>;",
    "@group(0) @binding(2) var historyTex: texture_3d<f32>;",
    "@group(0) @binding(3) var linearSamp: sampler;",
    "@group(0) @binding(4) var accumOut: texture_storage_3d<rgba16float, write>;",
    "@compute @workgroup_size(4, 4, 4) fn temporalMain(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = textureDimensions(accumOut);",
    "    if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) { return; }",
    "    let currRaw = textureLoad(rawTex, vec3i(gid), 0);",
    "    let curr = clamp(select(vec4f(0.0), currRaw, currRaw == currRaw), vec4f(0.0), vec4f(64.0));",
    "    let blend = clamp(params.depthParams.z, 0.0, 0.98);",
    "    if (blend <= 0.001 || params.cameraPos.w <= 1.0) {",
    "        textureStore(accumOut, vec3i(gid), curr);",
    "        return;",
    "    }",
    "    let uv = (vec2f(gid.xy) + 0.5) / vec2f(dims.xy);",
    "    let worldPos = froxelWorldAtSlice(uv, f32(gid.z) + 0.5, params);",
    "    let prevClip = params.prevViewProj * vec4f(worldPos, 1.0);",
    "    var outVal = curr;",
    "    if (prevClip.w > 0.001) {",
    "        let prevNDC = prevClip.xyz / prevClip.w;",
    "        let prevUV = vec2f(prevNDC.x * 0.5 + 0.5, 0.5 - prevNDC.y * 0.5);",
    "        let prevZ = length(worldPos - params.cameraPos.xyz);",
    "        let prevSlice = froxelSliceFromViewZ(prevZ, f32(dims.z), params.gridParams.w, params.depthParams.x, params.depthParams.y);",
    "        let prevW = prevSlice / f32(dims.z);",
    "        if (all(prevUV >= vec2f(0.0)) && all(prevUV <= vec2f(1.0)) && prevW >= 0.0 && prevW <= 1.0) {",
    "            let prevRaw = textureSampleLevel(historyTex, linearSamp, vec3f(prevUV, prevW), 0.0);",
    "            let prevSample = clamp(select(curr, prevRaw, prevRaw == prevRaw), vec4f(0.0), vec4f(64.0));",
    "            outVal = clamp(mix(curr, prevSample, blend), vec4f(0.0), vec4f(64.0));",
    "        }",
    "    }",
    "    textureStore(accumOut, vec3i(gid), outVal);",
    "}",
  ].join("\n");

  const WGSL_FROXEL_RAYMARCH_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var accumTex: texture_3d<f32>;",
    "@group(0) @binding(2) var integratedOut: texture_storage_3d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn raymarchMain(@builtin(global_invocation_id) gid: vec3u) {",
    "    let dims = textureDimensions(integratedOut);",
    "    if (gid.x >= dims.x || gid.y >= dims.y) { return; }",
    "    let numSlices = f32(dims.z);",
    "    var accumLight = vec3f(0.0);",
    "    var transmittance = 1.0;",
    "    for (var z = 0u; z < dims.z; z = z + 1u) {",
    "        let sampleVal = textureLoad(accumTex, vec3i(i32(gid.x), i32(gid.y), i32(z)), 0);",
    "        let safeRGB = clamp(select(vec3f(0.0), sampleVal.rgb, sampleVal.rgb == sampleVal.rgb), vec3f(0.0), vec3f(64.0));",
    "        let z0 = froxelSliceDepth(f32(z), numSlices, params.gridParams.w, params.depthParams.x, params.depthParams.y);",
    "        let z1 = froxelSliceDepth(f32(z) + 1.0, numSlices, params.gridParams.w, params.depthParams.x, params.depthParams.y);",
    "        let dz = max(0.0, z1 - z0);",
    "        let sigma = clamp(select(0.0, sampleVal.a, sampleVal.a == sampleVal.a), 0.0, 64.0);",
    "        let sliceTrans = exp(-sigma * dz);",
    "        let weight = select(dz * (1.0 - 0.5 * sigma * dz), (1.0 - sliceTrans) / max(sigma, 1e-5), sigma > 1e-5);",
    "        accumLight = clamp(accumLight + transmittance * safeRGB * weight, vec3f(0.0), vec3f(64.0));",
    "        transmittance = clamp(transmittance * sliceTrans, 0.0, 1.0);",
    "        textureStore(integratedOut, vec3i(i32(gid.x), i32(gid.y), i32(z)), vec4f(accumLight, transmittance));",
    "    }",
    "}",
  ].join("\n");

  const WGSL_FROXEL_FULLSCREEN_VERTEX = [
    "struct FroxelVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
    "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> FroxelVertexOut {",
    "    let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));",
    "    var out: FroxelVertexOut;",
    "    out.position = vec4f(p[i], 0.0, 1.0);",
    "    out.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);",
    "    return out;",
    "}",
  ].join("\n");

  const WGSL_FROXEL_COMPOSITE_FRAGMENT = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var sceneColorTex: texture_2d<f32>;",
    "@group(0) @binding(2) var depthTex: texture_depth_2d;",
    "@group(0) @binding(3) var integratedTex: texture_3d<f32>;",
    "@group(0) @binding(4) var linearSamp: sampler;",
    "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
    "    let dims = vec2i(textureDimensions(depthTex));",
    "    let px = clamp(vec2i(pos.xy), vec2i(0), dims - vec2i(1));",
    "    let sceneColor = textureSampleLevel(sceneColorTex, linearSamp, uv, 0.0);",
    "    let d = textureLoad(depthTex, px, 0);",
    "    let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);",
    "    let wp = params.invViewProj * ndc;",
    "    let wpW = select(max(abs(wp.w), 1e-5), -max(abs(wp.w), 1e-5), wp.w < 0.0);",
    "    let worldPos = wp.xyz / wpW;",
    "    let viewZ = select(params.depthParams.x, length(worldPos - params.cameraPos.xyz), d < 0.99999);",
    "    let sliceF = froxelSliceFromViewZ(viewZ, params.gridParams.z, params.gridParams.w, params.depthParams.x, params.depthParams.y);",
    "    let w = clamp(sliceF / max(params.gridParams.z, 1.0), 0.0, 1.0);",
    "    let fog = textureSampleLevel(integratedTex, linearSamp, vec3f(uv, w), 0.0);",
    "    let safeScene = clamp(select(vec3f(0.0), sceneColor.rgb, sceneColor.rgb == sceneColor.rgb), vec3f(0.0), vec3f(1024.0));",
    "    let safeFogRGB = clamp(select(vec3f(0.0), fog.rgb, fog.rgb == fog.rgb), vec3f(0.0), vec3f(64.0));",
    "    let safeFogA = clamp(select(1.0, fog.a, fog.a == fog.a), 0.0, 1.0);",
    "    let safeAlpha = clamp(select(1.0, sceneColor.a, sceneColor.a == sceneColor.a), 0.0, 1.0);",
    "    return vec4f(safeScene * safeFogA + safeFogRGB, safeAlpha);",
    "}",
  ].join("\n");

  function volClamp(v: unknown, lo: number, hi: number, def: number): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, n));
  }

  function volNormalizeGrid(cfg: VolumetricConfigInput): [number, number, number] {
    const gw = Math.min(512, Math.max(8, (cfg.gridWidth || 160) | 0));
    const gh = Math.min(256, Math.max(8, (cfg.gridHeight || 90) | 0));
    const gd = Math.min(256, Math.max(8, (cfg.gridDepth || 64) | 0));
    return [gw, gh, gd];
  }

  function volIdentityMat4(): Float32Array {
    return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }

  function volWriteVec3(dst: Float32Array, offset: number, v: number[] | undefined, def: [number, number, number], lo: number = -1e6, hi: number = 1e6): void {
    dst[offset] = v ? volClamp(v[0], lo, hi, def[0]) : def[0];
    dst[offset + 1] = v ? volClamp(v[1], lo, hi, def[1]) : def[1];
    dst[offset + 2] = v ? volClamp(v[2], lo, hi, def[2]) : def[2];
  }

  function volWriteNormVec3(dst: Float32Array, offset: number, v: number[] | undefined, def: [number, number, number]): void {
    let x = v ? volClamp(v[0], -1e6, 1e6, def[0]) : def[0];
    let y = v ? volClamp(v[1], -1e6, 1e6, def[1]) : def[1];
    let z = v ? volClamp(v[2], -1e6, 1e6, def[2]) : def[2];
    let lenSq = x * x + y * y + z * z;
    if (!Number.isFinite(lenSq) || lenSq <= 1e-12) {
      x = def[0]; y = def[1]; z = def[2];
      lenSq = x * x + y * y + z * z;
    }
    const invLen = 1.0 / Math.sqrt(Math.max(lenSq, 1e-12));
    dst[offset] = x * invLen;
    dst[offset + 1] = y * invLen;
    dst[offset + 2] = z * invLen;
  }

  function volPackParams(
    out: Float32Array,
    cfg: VolumetricConfigInput,
    grid: [number, number, number],
    frameCounter: number,
    frame: VolumetricsFrameInput | undefined
  ): void {
    const invVP = frame && frame.invViewProj && frame.invViewProj.length >= 16 ? frame.invViewProj : volIdentityMat4();
    const prevVP = frame && frame.prevViewProj && frame.prevViewProj.length >= 16 ? frame.prevViewProj : volIdentityMat4();
    for (let i = 0; i < 16; i++) {
      const id = i % 5 === 0 ? 1 : 0;
      const a = Number(invVP[i]);
      const b = Number(prevVP[i]);
      out[i] = Number.isFinite(a) ? a : id;
      out[16 + i] = Number.isFinite(b) ? b : id;
    }
    volWriteVec3(out, 32, frame && frame.cameraPos, [0, 0, 0]);
    out[35] = frameCounter;
    volWriteNormVec3(out, 36, cfg.sunDirection, [0.42, 0.56, -0.71]);
    out[39] = volClamp(cfg.sunIntensity, 0, 100, 2.5);
    volWriteVec3(out, 40, cfg.sunColor, [1.0, 0.95, 0.85], 0, 100);
    out[43] = volClamp(cfg.anisotropy, -0.95, 0.95, 0.62);
    const ambInt = volClamp(cfg.ambientIntensity, 0, 10, 0.35);
    volWriteVec3(out, 44, cfg.ambientColor, [0.18, 0.22, 0.28], 0, 100);
    out[44] *= ambInt;
    out[45] *= ambInt;
    out[46] *= ambInt;
    out[47] = volClamp(cfg.godRaysIntensity, 0, 8, 1.0);
    out[48] = volClamp(cfg.baseDensity, 0, 2, 0.015);
    out[49] = volClamp(cfg.heightFalloff, 0, 4, 0.08);
    out[50] = volClamp(cfg.baseHeight, -10000, 10000, 0.0);
    out[51] = volClamp(cfg.extinctionScale, 0, 8, 1.0);
    out[52] = grid[0];
    out[53] = grid[1];
    out[54] = grid[2];
    const nearZ = volClamp(cfg.near, 0.01, 100, 0.1);
    out[55] = nearZ;
    out[56] = Math.max(nearZ + 1.0, volClamp(cfg.far, 1, 10000, 120.0));
    out[57] = volClamp(cfg.depthDistribution, 0.5, 4, 2.0);
    out[58] = volClamp(cfg.temporalBlend, 0, 0.98, 0.88);
    out[59] = cfg.jitter === false ? 0.0 : 1.0;
    volWriteVec3(out, 60, cfg.albedo, [0.85, 0.90, 0.98], 0, 100);
    out[63] = Math.min(MAX_LIGHTS, cfg.lights ? cfg.lights.length : 0);
  }

  function volPackLights(out: Float32Array, lights: VolumetricLightInput[] | undefined): void {
    out.fill(0);
    if (!lights || !lights.length) return;
    const count = Math.min(MAX_LIGHTS, lights.length);
    for (let i = 0; i < count; i++) {
      const l = lights[i]!;
      const base = i * 12;
      volWriteVec3(out, base, l.position, [0, 0, 0]);
      out[base + 3] = volClamp(l.range, 0.1, 2000, 25.0);
      volWriteVec3(out, base + 4, l.color, [1, 1, 1], 0, 100);
      out[base + 7] = volClamp(l.intensity, 0, 1000, 1.0);
      volWriteNormVec3(out, base + 8, l.direction, [0, -1, 0]);
      const kind = (l.kind || "point").toLowerCase();
      out[base + 11] = kind === "directional" ? 3.0 : (kind === "spot" ? Math.cos(volClamp(l.spotAngle, 0.05, Math.PI, Math.PI * 0.25)) : 2.0);
    }
  }

  interface VolumetricsState {
    disposed: boolean;
    grid: [number, number, number];
    frameCounter: number;
    historyIdx: number;
    paramBuffer: any;
    lightBuffer: any;
    linearSampler: any;
    injectLayout: any;
    injectPipeline: any;
    temporalLayout: any;
    temporalPipeline: any;
    raymarchLayout: any;
    raymarchPipeline: any;
    compositeLayout: any;
    compositePipeline: any;
    compositeFormat: string;
    rawTex: any;
    rawView: any;
    accumTex: any;
    accumView: any;
    integratedTex: any;
    integratedView: any;
    historyTex: [any, any];
    historyView: [any, any];
  }

  function volCreate3DTexture(device: any, label: string, grid: [number, number, number], extraUsage: number): { texture: any; view: any } {
    const texUsage = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage : {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
    };
    const texture = device.createTexture({
      label,
      dimension: "3d",
      size: [grid[0], grid[1], grid[2]],
      format: "rgba16float",
      usage: texUsage.STORAGE_BINDING | texUsage.TEXTURE_BINDING | extraUsage,
    });
    return { texture, view: texture.createView({ dimension: "3d" }) };
  }

  function volDestroyVolumes(st: VolumetricsState): void {
    const texList = [st.rawTex, st.accumTex, st.integratedTex, st.historyTex[0], st.historyTex[1]];
    for (let i = 0; i < texList.length; i++) {
      if (texList[i] && texList[i].destroy) texList[i].destroy();
    }
    st.rawTex = st.rawView = null;
    st.accumTex = st.accumView = null;
    st.integratedTex = st.integratedView = null;
    st.historyTex = [null, null];
    st.historyView = [null, null];
  }

  function volEnsureVolumes(st: VolumetricsState, device: any, grid: [number, number, number], prefix: string): void {
    if (st.rawTex && st.grid[0] === grid[0] && st.grid[1] === grid[1] && st.grid[2] === grid[2]) return;
    volDestroyVolumes(st);
    const texUsage = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage : { COPY_SRC: 1, COPY_DST: 2 };
    const raw = volCreate3DTexture(device, prefix + "raw", grid, 0);
    const accum = volCreate3DTexture(device, prefix + "accum", grid, texUsage.COPY_SRC);
    const integrated = volCreate3DTexture(device, prefix + "integrated", grid, 0);
    const h0 = volCreate3DTexture(device, prefix + "history-0", grid, texUsage.COPY_DST);
    const h1 = volCreate3DTexture(device, prefix + "history-1", grid, texUsage.COPY_DST);
    st.rawTex = raw.texture; st.rawView = raw.view;
    st.accumTex = accum.texture; st.accumView = accum.view;
    st.integratedTex = integrated.texture; st.integratedView = integrated.view;
    st.historyTex = [h0.texture, h1.texture];
    st.historyView = [h0.view, h1.view];
    st.grid = [grid[0], grid[1], grid[2]];
  }

  function volEnsureComputePipelines(st: VolumetricsState, device: any, prefix: string): void {
    if (st.injectPipeline) return;
    const bufUsage = typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage : { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 };
    const stage = typeof GPUShaderStage !== "undefined" ? GPUShaderStage : { COMPUTE: 4, FRAGMENT: 2 };
    st.paramBuffer = device.createBuffer({ label: prefix + "params", size: UNIFORM_FLOATS * 4, usage: bufUsage.UNIFORM | bufUsage.COPY_DST });
    st.lightBuffer = device.createBuffer({ label: prefix + "lights", size: MAX_LIGHTS * 48, usage: bufUsage.STORAGE | bufUsage.COPY_DST });
    st.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

    st.injectLayout = device.createBindGroupLayout({
      label: prefix + "inject",
      entries: [
        { binding: 0, visibility: stage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: stage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: stage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
      ],
    });
    const injectMod = device.createShaderModule({ label: prefix + "inject", code: WGSL_FROXEL_INJECT_COMPUTE });
    st.injectPipeline = device.createComputePipeline({
      label: prefix + "inject",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.injectLayout] }),
      compute: { module: injectMod, entryPoint: "injectMain" },
    });

    st.temporalLayout = device.createBindGroupLayout({
      label: prefix + "temporal",
      entries: [
        { binding: 0, visibility: stage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: stage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 2, visibility: stage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 3, visibility: stage.COMPUTE, sampler: { type: "filtering" } },
        { binding: 4, visibility: stage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
      ],
    });
    const temporalMod = device.createShaderModule({ label: prefix + "temporal", code: WGSL_FROXEL_TEMPORAL_COMPUTE });
    st.temporalPipeline = device.createComputePipeline({
      label: prefix + "temporal",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.temporalLayout] }),
      compute: { module: temporalMod, entryPoint: "temporalMain" },
    });

    st.raymarchLayout = device.createBindGroupLayout({
      label: prefix + "raymarch",
      entries: [
        { binding: 0, visibility: stage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: stage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 2, visibility: stage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } },
      ],
    });
    const raymarchMod = device.createShaderModule({ label: prefix + "raymarch", code: WGSL_FROXEL_RAYMARCH_COMPUTE });
    st.raymarchPipeline = device.createComputePipeline({
      label: prefix + "raymarch",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.raymarchLayout] }),
      compute: { module: raymarchMod, entryPoint: "raymarchMain" },
    });
  }

  function volEnsureCompositePipeline(st: VolumetricsState, device: any, outputFormat: string, prefix: string): void {
    if (st.compositePipeline && st.compositeFormat === outputFormat) return;
    const stage = typeof GPUShaderStage !== "undefined" ? GPUShaderStage : { FRAGMENT: 2 };
    if (!st.compositeLayout) {
      st.compositeLayout = device.createBindGroupLayout({
        label: prefix + "composite",
        entries: [
          { binding: 0, visibility: stage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: stage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 2, visibility: stage.FRAGMENT, texture: { sampleType: "depth" } },
          { binding: 3, visibility: stage.FRAGMENT, texture: { sampleType: "float", viewDimension: "3d" } },
          { binding: 4, visibility: stage.FRAGMENT, sampler: { type: "filtering" } },
        ],
      });
    }
    const mod = device.createShaderModule({ label: prefix + "composite", code: WGSL_FROXEL_FULLSCREEN_VERTEX + "\n" + WGSL_FROXEL_COMPOSITE_FRAGMENT });
    st.compositePipeline = device.createRenderPipeline({
      label: prefix + "composite",
      layout: device.createPipelineLayout({ bindGroupLayouts: [st.compositeLayout] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format: outputFormat }] },
      primitive: { topology: "triangle-list" },
    });
    st.compositeFormat = outputFormat;
  }

  function volBeginComputePassDesc(label: string, tsWrites: unknown, inlineTiming: boolean): Record<string, unknown> {
    const desc: Record<string, unknown> = { label };
    // CRITICAL: Compute pass encoders MUST NEVER attach timestampWrites when host.inlineTiming is active.
    if (tsWrites && !inlineTiming) desc.timestampWrites = tsWrites;
    return desc;
  }

  function createVolumetrics(deviceOrResources: any, opts?: VolumetricsCreateOptions): VolumetricsController {
    const resolveDevice = (): any => (typeof deviceOrResources === "function" ? deviceOrResources().device : (deviceOrResources.device || deviceOrResources));
    const prefix = (opts && opts.labelPrefix) || "gosx-volumetrics-";
    const defaultCfg = (opts && opts.config) || {};
    const paramFloats = new Float32Array(UNIFORM_FLOATS);
    const lightFloats = new Float32Array(MAX_LIGHTS * 12);

    const st: VolumetricsState = {
      disposed: false,
      grid: volNormalizeGrid(defaultCfg),
      frameCounter: 0,
      historyIdx: 0,
      paramBuffer: null,
      lightBuffer: null,
      linearSampler: null,
      injectLayout: null,
      injectPipeline: null,
      temporalLayout: null,
      temporalPipeline: null,
      raymarchLayout: null,
      raymarchPipeline: null,
      compositeLayout: null,
      compositePipeline: null,
      compositeFormat: "",
      rawTex: null,
      rawView: null,
      accumTex: null,
      accumView: null,
      integratedTex: null,
      integratedView: null,
      historyTex: [null, null],
      historyView: [null, null],
    };

    function dispatchComputePasses(device: any, encoder: any, inlineTiming: boolean, tsMap: Record<string, unknown> | undefined): void {
      const readHist = st.historyView[st.historyIdx]!;
      const writeHistTex = st.historyTex[st.historyIdx ^ 1]!;
      const gx4 = Math.ceil(st.grid[0] / 4);
      const gy4 = Math.ceil(st.grid[1] / 4);
      const gz4 = Math.ceil(st.grid[2] / 4);

      const injectPass = encoder.beginComputePass(volBeginComputePassDesc(prefix + "inject", tsMap && tsMap.inject, inlineTiming));
      injectPass.setPipeline(st.injectPipeline);
      injectPass.setBindGroup(0, device.createBindGroup({
        layout: st.injectLayout,
        entries: [{ binding: 0, resource: { buffer: st.paramBuffer } }, { binding: 1, resource: { buffer: st.lightBuffer } }, { binding: 2, resource: st.rawView }],
      }));
      injectPass.dispatchWorkgroups(gx4, gy4, gz4);
      injectPass.end();

      const temporalPass = encoder.beginComputePass(volBeginComputePassDesc(prefix + "temporal", tsMap && tsMap.temporal, inlineTiming));
      temporalPass.setPipeline(st.temporalPipeline);
      temporalPass.setBindGroup(0, device.createBindGroup({
        layout: st.temporalLayout,
        entries: [
          { binding: 0, resource: { buffer: st.paramBuffer } },
          { binding: 1, resource: st.rawView },
          { binding: 2, resource: readHist },
          { binding: 3, resource: st.linearSampler },
          { binding: 4, resource: st.accumView },
        ],
      }));
      temporalPass.dispatchWorkgroups(gx4, gy4, gz4);
      temporalPass.end();

      if (encoder.copyTextureToTexture) {
        encoder.copyTextureToTexture({ texture: st.accumTex }, { texture: writeHistTex }, [st.grid[0], st.grid[1], st.grid[2]]);
      }

      const raymarchPass = encoder.beginComputePass(volBeginComputePassDesc(prefix + "raymarch", tsMap && tsMap.raymarch, inlineTiming));
      raymarchPass.setPipeline(st.raymarchPipeline);
      raymarchPass.setBindGroup(0, device.createBindGroup({
        layout: st.raymarchLayout,
        entries: [{ binding: 0, resource: { buffer: st.paramBuffer } }, { binding: 1, resource: st.accumView }, { binding: 2, resource: st.integratedView }],
      }));
      raymarchPass.dispatchWorkgroups(Math.ceil(st.grid[0] / 8), Math.ceil(st.grid[1] / 8), 1);
      raymarchPass.end();
      st.historyIdx ^= 1;
    }

    return {
      prepare: (outputFormat: string = "rgba16float") => {
        if (st.disposed) return;
        const device = resolveDevice();
        volEnsureComputePipelines(st, device, prefix);
        volEnsureVolumes(st, device, st.grid, prefix);
        volEnsureCompositePipeline(st, device, outputFormat, prefix);
      },
      update: (encoder: any, frame?: VolumetricsFrameInput): boolean => {
        if (st.disposed || !encoder) return false;
        const cfg = Object.assign({}, defaultCfg, (frame && frame.config) || {});
        if (cfg.enabled === false) return false;
        const device = resolveDevice();
        const grid = volNormalizeGrid(cfg);
        volEnsureComputePipelines(st, device, prefix);
        volEnsureVolumes(st, device, grid, prefix);
        st.frameCounter = (st.frameCounter + 1) & 0x7fffffff;

        volPackParams(paramFloats, cfg, grid, st.frameCounter, frame);
        volPackLights(lightFloats, cfg.lights);
        device.queue.writeBuffer(st.paramBuffer, 0, paramFloats);
        device.queue.writeBuffer(st.lightBuffer, 0, lightFloats);

        const inlineTiming = Boolean((frame && frame.host && frame.host.inlineTiming) || (opts && opts.host && opts.host.inlineTiming));
        dispatchComputePasses(device, encoder, inlineTiming, frame && frame.timestampWrites);
        return true;
      },
      composite: (encoder: any, inputView: any, depthView: any, outputView: any, compOpts?: VolumetricsCompositeOptions): boolean => {
        if (st.disposed || !encoder || !inputView || !depthView || !outputView || !st.integratedView) return false;
        const device = resolveDevice();
        const format = (compOpts && compOpts.outputFormat) || "rgba16float";
        volEnsureCompositePipeline(st, device, format, prefix);
        const pass = encoder.beginRenderPass({
          label: prefix + "composite",
          colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
        });
        pass.setPipeline(st.compositePipeline);
        pass.setBindGroup(0, device.createBindGroup({
          layout: st.compositeLayout,
          entries: [
            { binding: 0, resource: { buffer: st.paramBuffer } },
            { binding: 1, resource: inputView },
            { binding: 2, resource: depthView },
            { binding: 3, resource: st.integratedView },
            { binding: 4, resource: st.linearSampler },
          ],
        }));
        pass.draw(3);
        pass.end();
        return true;
      },
      integratedView: () => st.integratedView,
      rawView: () => st.rawView,
      historyView: () => st.historyView[st.historyIdx],
      gridSize: () => [st.grid[0], st.grid[1], st.grid[2]],
      dispose: () => {
        if (st.disposed) return;
        st.disposed = true;
        volDestroyVolumes(st);
        if (st.paramBuffer && st.paramBuffer.destroy) st.paramBuffer.destroy();
        if (st.lightBuffer && st.lightBuffer.destroy) st.lightBuffer.destroy();
        st.paramBuffer = st.lightBuffer = null;
        st.injectPipeline = st.temporalPipeline = st.raymarchPipeline = st.compositePipeline = null;
      },
      isDisposed: () => st.disposed,
    };
  }

  (window as any).__gosx_scene3d_volumetrics_wgpu_api = {
    WGSL_FROXEL_INJECT_COMPUTE,
    WGSL_FROXEL_TEMPORAL_COMPUTE,
    WGSL_FROXEL_RAYMARCH_COMPUTE,
    WGSL_FROXEL_FULLSCREEN_VERTEX,
    WGSL_FROXEL_COMPOSITE_FRAGMENT,
    createVolumetrics,
  };
})();
