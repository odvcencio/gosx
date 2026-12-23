// WebGPU 3D Froxel Volumetric Fog and God-Rays compute pipeline (window.__gosx_scene3d_volumetrics_wgpu_api).
interface VolumetricLightInput { caster?: number; kind?: string; position?: number[]; direction?: number[]; color?: number[]; intensity?: number; range?: number; spotAngle?: number; }
interface VolumetricDenoiseConfigInput { enabled?: boolean; depthSigma?: number; spatialSigma?: number; radius?: number; strength?: number; }
interface VolumetricDenoiseConfig { enabled: boolean; depthSigma: number; spatialSigma: number; radius: number; strength: number; }
interface VolumetricParallelIntegrationPlan { blockSize: number; blockCount: number; grid: [number, number, number]; workgroups: [number, number, number]; }
interface VolumetricCloudShadowInput { enabled: boolean; coverage: number; shadowStrength: number; uvScale: [number, number]; uvOffset: [number, number]; density?: number; wind?: [number, number]; time?: number; }
interface VolumetricAerialPerspectiveLUTDescriptor {
  kind: "aerial-perspective"; view: any; dimension: "3d"; format: "rgba16float";
  size: [number, number, number]; encoding: "in-scatter-rgb-transmittance-a";
  near: number; far: number; depthDistribution: number; cameraPosition: [number, number, number];
  invViewProj: Float32Array; frameIndex: number; skyTransmittanceView: any; skyMultiScatteringView: any;
  shadowSlotData: Float32Array | null; cloudShadow: VolumetricCloudShadowInput | null;
}
interface VolumetricConfigInput {
  enabled?: boolean; gridWidth?: number; gridHeight?: number; gridDepth?: number; near?: number; far?: number; depthDistribution?: number;
  baseDensity?: number; heightFalloff?: number; baseHeight?: number; anisotropy?: number; albedo?: number[]; ambientColor?: number[]; ambientIntensity?: number;
  sunColor?: number[]; sunDirection?: number[]; sunIntensity?: number; temporalBlend?: number; jitter?: boolean; extinctionScale?: number; godRaysIntensity?: number;
  parallelIntegration?: boolean; integrationBlockSize?: number; denoise?: boolean | VolumetricDenoiseConfigInput;
  lights?: VolumetricLightInput[];
}
interface VolumetricsHostOptions { inlineTiming?: boolean; }
interface VolumetricsCreateOptions { host?: VolumetricsHostOptions; config?: VolumetricConfigInput; labelPrefix?: string; }
interface VolumetricsFrameInput {
  host?: VolumetricsHostOptions; config?: VolumetricConfigInput; invViewProj?: Float32Array | number[]; prevViewProj?: Float32Array | number[];
  cameraPos?: number[]; prevCameraPos?: number[]; depthView?: any; shadowAtlas?: any; shadowView?: any; shadowSampler?: any; shadowMatrix?: Float32Array | number[];
  viewMatrix?: ArrayLike<number>; shadowSlotData?: Float32Array; cascadeSplits?: ArrayLike<number>;
  shadowLayer?: number; shadowBias?: number; cloudShadowMetadata?: VolumetricCloudShadowInput | null;
  giAmbientRadiance?: number[]; giAmbientIntensity?: number;
  skyTransmittanceLUT?: any; skyTransmittanceView?: any; skyViewLUT?: any; skyMultiScatteringLUT?: any; skyAerialLUT?: any; skyScatteringView?: any; skyLUTStrength?: number;
  timestampWrites?: Record<string, unknown>;
}
interface VolumetricsCompositeOptions { outputFormat?: string; }
interface VolumetricsController {
  prepare: (outputFormat?: string) => void; update: (encoder: any, frame?: VolumetricsFrameInput) => boolean;
  composite: (encoder: any, inputView: any, depthView: any, outputView: any, opts?: VolumetricsCompositeOptions) => boolean;
  integratedView: () => any; rawView: () => any; historyView: () => any; cloudTransmittanceView: () => any; gridSize: () => [number, number, number];
  aerialPerspectiveLUT: () => VolumetricAerialPerspectiveLUTDescriptor | null;
  dispose: () => void; isDisposed: () => boolean;
}
const VOL_MAX_LIGHTS = 64;
const VOL_UNIFORM_FLOATS = 64;
// The first 24 floats hold frame data, then the packed ShadowCascades slot and lighting extensions.
const VOL_SHADOW_SLOT_FLOATS = 100;
const VOL_LIGHTING_EXTRA_FLOATS = 12;
// The last 64 floats name each light's shadow atlas entry.
const VOL_CASTER_AT = 24 + VOL_SHADOW_SLOT_FLOATS + VOL_LIGHTING_EXTRA_FLOATS, VOL_EXTRA_FLOATS = VOL_CASTER_AT + 64;
const VOL_DENOISE_FLOATS = 8;
const VOL_PARALLEL_BLOCK_SIZE = 64;


(function () {
  const WGSL_FROXEL_COMMON = [
    "struct FroxelParams { invViewProj: mat4x4f, prevViewProj: mat4x4f, cameraPos: vec4f, sunDir: vec4f, sunColor: vec4f, ambientColor: vec4f, fogParams: vec4f, gridParams: vec4f, depthParams: vec4f, albedoParams: vec4f, };",
    "struct FroxelExtra { prevCameraPos: vec4f, viewMatrix: mat4x4f, shadowParams: vec4f,",
    "  matrices: array<mat4x4f, 4>, splits: vec4f, cascadeParams: vec4f, scales: vec4f, texel: vec4f,",
    "  staticMatrix: mat4x4f, staticParams: vec4f, cloudParams: vec4f, cloudMapping: vec4f, giAmbient: vec4f, casters: array<vec4f, 16>, };",
    "struct VolumetricLight { posRange: vec4f, colorIntensity: vec4f, dirSpotKind: vec4f, };",
    "fn froxelSliceDepth(s: f32, n: f32, nz: f32, fz: f32, dp: f32) -> f32 { return nz * pow(max(fz / max(nz, 0.001), 1.0001), pow(clamp(s / max(n, 1.0), 0.0, 1.0), max(dp, 0.25))); }",
    "fn froxelSliceFromViewZ(vz: f32, n: f32, nz: f32, fz: f32, dp: f32) -> f32 { let sn = max(nz, 0.001); let sf = max(fz, sn + 0.01); return pow(clamp(log(clamp(vz, sn, sf) / sn) / max(log(sf / sn), 1e-5), 0.0, 1.0), 1.0 / max(dp, 0.25)) * n; }",
    "fn froxelWorldAtSlice(uv: vec2f, s: f32, p: FroxelParams) -> vec3f { let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0); let fc = p.invViewProj * vec4f(ndc, 1.0, 1.0); let fw = select(max(abs(fc.w), 1e-5), -max(abs(fc.w), 1e-5), fc.w < 0.0); let nc = p.invViewProj * vec4f(ndc, 0.0, 1.0); let nw = select(max(abs(nc.w), 1e-5), -max(abs(nc.w), 1e-5), nc.w < 0.0); let rd = (fc.xyz / fw) - (nc.xyz / nw); let rl = length(rd); return p.cameraPos.xyz + select(vec3f(0.0, 0.0, -1.0), rd / max(rl, 1e-6), rl > 1e-6) * froxelSliceDepth(s, p.gridParams.z, p.gridParams.w, p.depthParams.x, p.depthParams.y); }",
    "fn froxelHeightDensity(y: f32, bd: f32, fo: f32, bh: f32) -> f32 { return max(0.0, bd) * exp(-clamp(max(0.0, fo) * max(0.0, y - bh), 0.0, 40.0)); }",
    "fn froxelHenyeyGreenstein(ct: f32, g: f32) -> f32 { let gc = clamp(g, -0.88, 0.88); let g2 = gc * gc; let d = max(1e-5, 1.0 + g2 - 2.0 * gc * clamp(ct, -1.0, 1.0)); return (1.0 - g2) / (12.5663706 * d * sqrt(d)); }",
    "fn froxelIGN3(c: vec3f, f: f32) -> f32 { return fract(52.9829189 * fract(dot(c.xy + vec2f(c.z * 11.3 + f * 5.588238, c.z * 17.7 + f * 5.588238), vec2f(0.06711056, 0.00583715)))); }",
  ].join("\n");
  const WGSL_FROXEL_INJECT_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var<storage, read> lights: array<VolumetricLight>;",
    "@group(0) @binding(2) var rawOut: texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(3) var shadowMapTex: texture_depth_2d_array; @group(0) @binding(4) var shadowSamp: sampler_comparison;",
    "@group(0) @binding(5) var skyTransmittanceLUT: texture_2d<f32>; @group(0) @binding(6) var skyViewLUT: texture_2d<f32>; @group(0) @binding(7) var skySamp: sampler;",
    "@group(0) @binding(8) var<uniform> extra: FroxelExtra;",
    "@group(0) @binding(9) var cloudTransmittanceTex: texture_2d<f32>; @group(0) @binding(10) var cloudSamp: sampler;",
    "fn froxelShadowTap(lightVP: mat4x4f, wp: vec3f, layer: u32, biasScale: f32) -> f32 {",
    "  let sc = lightVP * vec4f(wp, 1.0);",
    "  if (sc.w <= 1e-5) { return 1.0; }",
    "  let sn = sc.xyz / sc.w;",
    "  if (any(abs(sn.xy) > vec2f(1.0)) || sn.z < 0.0 || sn.z > 1.0) { return 1.0; }",
    "  let uv = vec2f(sn.x, -sn.y) * 0.5 + 0.5;",
    "  let refDepth = clamp(sn.z - extra.cascadeParams.y * biasScale, 0.0, 1.0);",
    "  return textureSampleCompareLevel(shadowMapTex, shadowSamp, uv, i32(layer), refDepth);",
    "}",
    "fn froxelShadow(wp: vec3f) -> f32 {",
    "  if (extra.prevCameraPos.w < 0.5) { return 1.0; }",
    "  let layers = textureNumLayers(shadowMapTex);",
    "  let first = min(u32(extra.shadowParams.y), layers - 1u);",
    "  let count = min(min(u32(extra.cascadeParams.x), 4u), layers - first);",
    "  if (count == 0u) { return 1.0; }",
    "  let depth = -(extra.viewMatrix * vec4f(wp, 1.0)).z;",
    "  var factor = 1.0;",
    "  if (count == 1u || depth < extra.splits[count - 1u]) {",
    "    var c = 0u;",
    "    for (var k = 0u; k + 1u < count; k++) {",
    "      if (depth >= extra.splits[k]) { c = k + 1u; }",
    "    }",
    "    factor = froxelShadowTap(extra.matrices[c], wp, first + c, extra.scales[c]);",
    "    if (count > 1u) {",
    "      let far = extra.splits[c];",
    "      let near = select(0.0, extra.splits[max(c, 1u) - 1u], c > 0u);",
    "      let band = max((far - near) * extra.cascadeParams.w, 0.0001);",
    "      let blend = clamp((depth - (far - band)) / band, 0.0, 1.0);",
    "      if (blend > 0.0) {",
    "        var next = 1.0;",
    "        if (c + 1u < count) {",
    "          next = froxelShadowTap(extra.matrices[c + 1u], wp, first + c + 1u, extra.scales[c + 1u]);",
    "        }",
    "        factor = mix(factor, next, blend);",
    "      }",
    "    }",
    "  }",
    "  if (extra.staticParams.x > 0.5 && first + count < layers) {",
    "    factor = min(factor, froxelShadowTap(extra.staticMatrix, wp, first + count, extra.staticParams.y));",
    "  }",
    "  return factor;",
    "}",
    "fn froxelCloudTransmittance(wp: vec3f) -> f32 { if (extra.cloudParams.x < 0.5) { return 1.0; } let uv = wp.xz * extra.cloudMapping.xy; return clamp(textureSampleLevel(cloudTransmittanceTex, cloudSamp, uv, 0.0).r, 0.0, 1.0); }",
    "struct FogTile { matrix: mat4x4f, uvRect: vec4f, params: vec4f, }; struct FogCaster { tileStart: u32, tileCount: u32, lightIndex: i32, kind: u32, posRange: vec4f, };",
    "struct FogAtlas { lightCount: u32, tileCount: u32, atlasTexel: f32, atlasSize: f32, lights: array<FogCaster, 16>, tiles: array<FogTile, 64>, };",
    "@group(0) @binding(11) var<uniform> atlas: FogAtlas; @group(0) @binding(12) var atlasTex: texture_depth_2d_array;",
    "fn froxelCasterShadow(i: u32, wp: vec3f) -> f32 { let caster = i32(extra.casters[i / 4u][i % 4u]) - 1;",
    "for (var a = 0u; a < min(atlas.lightCount, 16u); a++) { let al = atlas.lights[a]; if (al.lightIndex != caster || al.tileCount == 0u) { continue; }",
    "var tile = al.tileStart; var moved = wp; var bias = atlas.tiles[tile].params.x;",
    "if (al.kind == 2u) { let d = wp - al.posRange.xyz; let m = abs(d); var face = select(select(4u, 5u, d.z < 0.0), select(2u, 3u, d.y < 0.0), m.y >= m.z); if (m.x >= m.y && m.x >= m.z) { face = select(0u, 1u, d.x < 0.0); } tile += min(face, al.tileCount - 1u); }",
    // A perspective map's depth crowds toward its far plane, so a lamp's bias is a part of the distance to it.
    "if (al.kind != 0u) { moved = mix(al.posRange.xyz, wp, 1.0 - atlas.tiles[tile].params.x); bias = 0.0; }",
    "let t = atlas.tiles[tile]; let p = t.matrix * vec4f(moved, 1.0); if (p.w <= 0.0) { return 1.0; }",
    "let n = p.xyz / p.w; let uv = vec2f(n.x * 0.5 + 0.5, 0.5 - n.y * 0.5); if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || n.z < 0.0 || n.z > 1.0) { return 1.0; }",
    "return textureSampleCompareLevel(atlasTex, shadowSamp, t.uvRect.xy + uv * t.uvRect.zw, 0, n.z - bias); }",
    "return 1.0; }",
    "@compute @workgroup_size(4, 4, 4) fn injectMain(@builtin(global_invocation_id) gid: vec3u) {",
    "let dm = textureDimensions(rawOut); if (gid.x >= dm.x || gid.y >= dm.y || gid.z >= dm.z) { return; }",
    "let j = select(0.0, froxelIGN3(vec3f(gid), params.cameraPos.w) - 0.5, params.depthParams.w > 0.5);",
    "let wp = froxelWorldAtSlice((vec2f(gid.xy) + 0.5) / vec2f(dm.xy), clamp(f32(gid.z) + 0.5 + j, 0.5, f32(dm.z) - 0.5), params);",
    "let vv = wp - params.cameraPos.xyz; let vl = length(vv); let vd = select(vec3f(0.0, 0.0, -1.0), vv / max(vl, 1e-6), vl > 1e-6);",
    "let dn = froxelHeightDensity(wp.y, params.fogParams.x, params.fogParams.y, params.fogParams.z); let ex = dn * max(0.0, params.fogParams.w);",
    "let sl = length(params.sunDir.xyz); let sd = select(vec3f(0.0, 1.0, 0.0), params.sunDir.xyz / max(sl, 1e-6), sl > 1e-6);",
    "let ct = dot(vd, sd); let sp = mix(froxelHenyeyGreenstein(ct, 0.82), froxelHenyeyGreenstein(ct, -0.22), 0.25);",
    "let ss = froxelShadow(wp);",
    "let sh = ss * froxelCloudTransmittance(wp);",
    "let hs = extra.shadowParams.z > 0.5; var st = vec3f(1.0); var sv = params.ambientColor.rgb; if (hs) { st = textureSampleLevel(skyTransmittanceLUT, skySamp, vec2f(clamp(sd.y * 0.5 + 0.5, 0.0, 1.0), clamp(max(0.0, wp.y) / 80000.0, 0.0, 1.0)), 0.0).rgb; sv = textureSampleLevel(skyViewLUT, skySamp, vec2f(atan2(vd.z, vd.x) / 6.2831853 + 0.5, asin(clamp(vd.y, -1.0, 1.0)) / 3.14159265 + 0.5), 0.0).rgb; }",
    "",
    "let kt = select(vec3f(1.0), clamp(st, vec3f(0.0), vec3f(4.0)), hs);",
    "let elevation = clamp(wp.y / max(params.depthParams.x, 1.0), -1.0, 1.0); let groundMix = 1.0 - smoothstep(-0.65, 0.25, elevation); let skyAmbient = vec3f(0.52, 0.68, 1.0); let groundAmbient = vec3f(1.0, 0.54, 0.28);",
    "let verticalAmbient = mix(skyAmbient, groundAmbient, groundMix); let lowSun = 1.0 - smoothstep(0.02, 0.35, abs(sd.y)); let golden = mix(vec3f(1.0), vec3f(1.18, 0.78, 0.48), lowSun);",
    "let ka = select(params.ambientColor.rgb * verticalAmbient, mix(params.ambientColor.rgb * verticalAmbient, sv, clamp(extra.shadowParams.w, 0.0, 1.0)), hs) + max(extra.giAmbient.rgb, vec3f(0.0));",
    "var sct = max(params.sunColor.rgb * golden, vec3f(0.0)) * kt * max(0.0, params.sunDir.w) * max(0.0, params.ambientColor.w) * sp * sh + max(ka, vec3f(0.0)) * 0.07957747;",
    "let lc = min(u32(max(0.0, params.albedoParams.w) + 0.5), 64u);",
    "for (var i = 0u; i < lc; i = i + 1u) { let l = lights[i]; let kw = l.dirSpotKind.w; let ldl = length(l.dirSpotKind.xyz); let lf = select(vec3f(0.0, -1.0, 0.0), l.dirSpotKind.xyz / max(ldl, 1e-6), ldl > 1e-6); var ld = -lf; var at = 1.0;",
    "if (kw < 2.5) { let tl = l.posRange.xyz - wp; let d = length(tl); ld = select(vec3f(0.0, 1.0, 0.0), tl / max(d, 1e-4), d > 1e-4); let rn = clamp(d / max(l.posRange.w, 0.1), 0.0, 1.0); let w = max(0.0, 1.0 - rn * rn * rn * rn); at = (w * w) / (1.0 + d * d); if (kw <= 1.0) { at *= smoothstep(kw - 0.08, kw + 0.08, dot(-ld, lf)); } }",
    "sct += max(l.colorIntensity.rgb, vec3f(0.0)) * max(0.0, l.colorIntensity.w) * at * froxelHenyeyGreenstein(dot(vd, ld), params.sunColor.w) * froxelCasterShadow(i, wp); }",
    "let inScatter = sct * max(params.albedoParams.rgb, vec3f(0.0)) * dn; let sliceT = smoothstep(0.0, 0.08, (f32(gid.z) + 0.5) / f32(dm.z)); let opticalClamp = mix(0.82, 1.0, sliceT);",
    "textureStore(rawOut, vec3i(gid), vec4f(clamp(select(vec3f(0.0), inScatter * opticalClamp, inScatter == inScatter), vec3f(0.0), vec3f(64.0)), clamp(select(0.0, ex, ex == ex), 0.0, 64.0))); }",
  ].join("\n");
  const WGSL_FROXEL_CLOUD_SHADOW_COMPUTE = [
    "struct CloudShadowParams { unused: array<vec4f, 31>, cloudParams: vec4f, cloudMapping: vec4f, };",
    "@group(0) @binding(0) var<uniform> extra: CloudShadowParams;",
    "@group(0) @binding(1) var cloudOut: texture_storage_2d<rgba16float, write>;",
    "fn cloudHash(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }",
    "fn cloudNoise(p: vec2f) -> f32 { let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f); let a = cloudHash(i); let b = cloudHash(i + vec2f(1.0, 0.0)); let c = cloudHash(i + vec2f(0.0, 1.0)); let d = cloudHash(i + vec2f(1.0, 1.0)); return mix(mix(a, b, u.x), mix(c, d, u.x), u.y); }",
    "@compute @workgroup_size(8, 8, 1) fn cloudShadowMain(@builtin(global_invocation_id) gid: vec3u) {",
    "  let size = textureDimensions(cloudOut); if (gid.x >= size.x || gid.y >= size.y) { return; }",
    "  if (extra.cloudParams.x < 0.5 || extra.cloudParams.y <= 0.0 || extra.cloudParams.z <= 0.0) { textureStore(cloudOut, vec2i(gid.xy), vec4f(1.0)); return; }",
    "  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(size); let q = uv + extra.cloudMapping.zw; let noise = cloudNoise(q * 12.0); let coverage = clamp(extra.cloudParams.y, 0.0, 1.0);",
    "  let mask = smoothstep(1.0 - coverage - 0.12, 1.0 - coverage + 0.12, noise);",
    "  let opticalDepth = mask * clamp(extra.cloudParams.z, 0.0, 1.0) * clamp(extra.cloudParams.w, 0.0, 8.0) * 4.0;",
    "  let transmittance = clamp(exp(-opticalDepth), 0.0, 1.0); textureStore(cloudOut, vec2i(gid.xy), vec4f(transmittance, transmittance, transmittance, 1.0));",
    "}",
  ].join("\n");
  const WGSL_FROXEL_TEMPORAL_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams; @group(0) @binding(1) var rawTex: texture_3d<f32>; @group(0) @binding(2) var historyTex: texture_3d<f32>; @group(0) @binding(3) var linearSamp: sampler; @group(0) @binding(4) var accumOut: texture_storage_3d<rgba16float, write>; @group(0) @binding(5) var<uniform> extra: FroxelExtra;",
    "@compute @workgroup_size(4, 4, 4) fn temporalMain(@builtin(global_invocation_id) gid: vec3u) {",
    "let dm = textureDimensions(accumOut); if (gid.x >= dm.x || gid.y >= dm.y || gid.z >= dm.z) { return; }",
    "let currRaw = textureLoad(rawTex, vec3i(gid), 0); let c = clamp(select(vec4f(0.0), currRaw, currRaw == currRaw), vec4f(0.0), vec4f(64.0)); let bl = clamp(params.depthParams.z, 0.0, 0.98);",
    "if (bl <= 0.001 || params.cameraPos.w <= 1.0) { textureStore(accumOut, vec3i(gid), c); return; }",
    "let wp = froxelWorldAtSlice((vec2f(gid.xy) + 0.5) / vec2f(dm.xy), f32(gid.z) + 0.5, params); let pc = params.prevViewProj * vec4f(wp, 1.0); var o = c;",
    "if (pc.w > 0.001) { let pn = pc.xyz / pc.w; let pu = vec2f(pn.x * 0.5 + 0.5, 0.5 - pn.y * 0.5); let prevNear = max(params.gridParams.w, 0.001); let prevFar = max(params.depthParams.x, prevNear + 0.01); let prevViewZ = prevNear * prevFar / max(prevFar - pn.z * (prevFar - prevNear), 1e-5); let pw = froxelSliceFromViewZ(prevViewZ, f32(dm.z), params.gridParams.w, params.depthParams.x, params.depthParams.y) / f32(dm.z);",
    "if (all(pu >= vec2f(0.0)) && all(pu <= vec2f(1.0)) && pw >= 0.0 && pw <= 1.0) { let pr = textureSampleLevel(historyTex, linearSamp, vec3f(pu, pw), 0.0); let densityDelta = abs(pr.a - c.a); let densityLimit = max(0.015, max(pr.a, c.a) * 0.35); let lightingDelta = length(pr.rgb - c.rgb); let lightingLimit = max(0.08, max(length(pr.rgb), length(c.rgb)) * 0.6); let historyValid = densityDelta <= densityLimit && lightingDelta <= lightingLimit; let densityAgreement = clamp(1.0 - densityDelta / max(densityLimit, 1e-5), 0.0, 1.0); let lightingAgreement = clamp(1.0 - lightingDelta / max(lightingLimit, 1e-5), 0.0, 1.0); let historyWeight = bl * min(densityAgreement, lightingAgreement) * select(0.0, 1.0, historyValid); o = mix(c, clamp(select(c, pr, pr == pr), vec4f(0.0), vec4f(64.0)), historyWeight); } }",
    "textureStore(accumOut, vec3i(gid), o); }",
  ].join("\n");
  const WGSL_FROXEL_RAYMARCH_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams; @group(0) @binding(1) var accumTex: texture_3d<f32>; @group(0) @binding(2) var integratedOut: texture_storage_3d<rgba16float, write>;",
    "@compute @workgroup_size(8, 8, 1) fn raymarchMain(@builtin(global_invocation_id) gid: vec3u) {",
    "let dm = textureDimensions(integratedOut); if (gid.x >= dm.x || gid.y >= dm.y) { return; }",
    "let ns = f32(dm.z); var al = vec3f(0.0); var tr = 1.0;",
    "for (var z = 0u; z < dm.z; z = z + 1u) { let sampleVal = textureLoad(accumTex, vec3i(i32(gid.x), i32(gid.y), i32(z)), 0);",
    "let sr = clamp(select(vec3f(0.0), sampleVal.rgb, sampleVal.rgb == sampleVal.rgb), vec3f(0.0), vec3f(64.0));",
    "let dz = max(0.0, froxelSliceDepth(f32(z) + 1.0, ns, params.gridParams.w, params.depthParams.x, params.depthParams.y) - froxelSliceDepth(f32(z), ns, params.gridParams.w, params.depthParams.x, params.depthParams.y));",
    "let sigma = clamp(select(0.0, sampleVal.a, sampleVal.a == sampleVal.a), 0.0, 64.0); let st = exp(-sigma * dz);",
    "let wt = select(dz * (1.0 - 0.5 * sigma * dz), (1.0 - st) / max(sigma, 1e-5), sigma > 1e-5);",
    "al = clamp(al + tr * sr * wt, vec3f(0.0), vec3f(64.0)); tr = clamp(tr * st, 0.0, 1.0);",
    "textureStore(integratedOut, vec3i(i32(gid.x), i32(gid.y), i32(z)), vec4f(al, tr)); } }",
  ].join("\n");
  const WGSL_FROXEL_RAYMARCH_PARALLEL_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams; @group(0) @binding(1) var accumTex: texture_3d<f32>; @group(0) @binding(2) var integratedOut: texture_storage_3d<rgba16float, write>;",
    "const FROXEL_SCAN_BLOCK: u32 = 64u;",
    "var<workgroup> scanL: array<vec3f, 64>;",
    "var<workgroup> scanT: array<f32, 64>;",
    "@compute @workgroup_size(64, 1, 1) fn raymarchParallelMain(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {",
    "let dm = textureDimensions(integratedOut); let inXY = wid.x < dm.x && wid.y < dm.y; let ns = f32(dm.z);",
    "var carryL = vec3f(0.0); var carryT = 1.0;",
    "let numBlocks = (dm.z + FROXEL_SCAN_BLOCK - 1u) / FROXEL_SCAN_BLOCK;",
    "for (var b = 0u; b < numBlocks; b = b + 1u) {",
    "  let z = b * FROXEL_SCAN_BLOCK + lid;",
    "  var segL = vec3f(0.0); var segT = 1.0;",
    "  if (inXY && z < dm.z) {",
    "    let sampleVal = textureLoad(accumTex, vec3i(i32(wid.x), i32(wid.y), i32(z)), 0);",
    "    let sr = clamp(select(vec3f(0.0), sampleVal.rgb, sampleVal.rgb == sampleVal.rgb), vec3f(0.0), vec3f(64.0));",
    "    let dz = max(0.0, froxelSliceDepth(f32(z) + 1.0, ns, params.gridParams.w, params.depthParams.x, params.depthParams.y) - froxelSliceDepth(f32(z), ns, params.gridParams.w, params.depthParams.x, params.depthParams.y));",
    "    let sigma = clamp(select(0.0, sampleVal.a, sampleVal.a == sampleVal.a), 0.0, 64.0);",
    "    let st = exp(-sigma * dz);",
    "    let wt = select(dz * (1.0 - 0.5 * sigma * dz), (1.0 - st) / max(sigma, 1e-5), sigma > 1e-5);",
    "    segL = clamp(sr * wt, vec3f(0.0), vec3f(64.0)); segT = clamp(st, 0.0, 1.0);",
    "  }",
    "  scanL[lid] = segL; scanT[lid] = segT; workgroupBarrier();",
    "  for (var stride = 1u; stride < FROXEL_SCAN_BLOCK; stride = stride << 1u) {",
    "    var nextL = scanL[lid]; var nextT = scanT[lid];",
    "    if (lid >= stride) {",
    "      let pL = scanL[lid - stride]; let pT = scanT[lid - stride];",
    "      nextL = clamp(pL + pT * nextL, vec3f(0.0), vec3f(64.0));",
    "      nextT = clamp(pT * nextT, 0.0, 1.0);",
    "    }",
    "    workgroupBarrier(); scanL[lid] = nextL; scanT[lid] = nextT; workgroupBarrier();",
    "  }",
    "  let prefixL = clamp(carryL + carryT * scanL[lid], vec3f(0.0), vec3f(64.0));",
    "  let prefixT = clamp(carryT * scanT[lid], 0.0, 1.0);",
    "  if (inXY && z < dm.z) { textureStore(integratedOut, vec3i(i32(wid.x), i32(wid.y), i32(z)), vec4f(prefixL, prefixT)); }",
    "  let blockL = scanL[FROXEL_SCAN_BLOCK - 1u]; let blockT = scanT[FROXEL_SCAN_BLOCK - 1u];",
    "  carryL = clamp(carryL + carryT * blockL, vec3f(0.0), vec3f(64.0));",
    "  carryT = clamp(carryT * blockT, 0.0, 1.0);",
    "  workgroupBarrier();",
    "} }",
  ].join("\n");
  const WGSL_FROXEL_DENOISE_XY_COMPUTE = [
    WGSL_FROXEL_COMMON,
    "struct FroxelDenoiseParams { cfg: vec4f, flags: vec4f, };",
    "@group(0) @binding(0) var<uniform> params: FroxelParams;",
    "@group(0) @binding(1) var<uniform> denoise: FroxelDenoiseParams;",
    "@group(0) @binding(2) var srcTex: texture_3d<f32>;",
    "@group(0) @binding(3) var depthTex: texture_depth_2d;",
    "@group(0) @binding(4) var dstOut: texture_storage_3d<rgba16float, write>;",
    "fn froxelLinearDepth(uv: vec2f) -> f32 {",
    "  let dd = vec2i(textureDimensions(depthTex));",
    "  let d = textureLoad(depthTex, clamp(vec2i(uv * vec2f(dd)), vec2i(0), max(dd - vec2i(1), vec2i(0))), 0);",
    "  let wp = params.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);",
    "  let pw = select(max(abs(wp.w), 1e-5), -max(abs(wp.w), 1e-5), wp.w < 0.0);",
    "  return select(params.depthParams.x, length(wp.xyz / pw - params.cameraPos.xyz), d < 0.99999);",
    "}",
    "@compute @workgroup_size(4, 4, 4) fn denoiseMain(@builtin(global_invocation_id) gid: vec3u) {",
    "let dm = textureDimensions(dstOut); if (gid.x >= dm.x || gid.y >= dm.y || gid.z >= dm.z) { return; }",
    "let rawC = textureLoad(srcTex, vec3i(gid), 0); let c = clamp(select(vec4f(0.0), rawC, rawC == rawC), vec4f(0.0), vec4f(64.0));",
    "let strength = clamp(denoise.cfg.w, 0.0, 1.0); if (strength <= 0.001) { textureStore(dstOut, vec3i(gid), c); return; }",
    "let depthSigma = max(denoise.cfg.x, 0.001); let spatialSigma = max(denoise.cfg.y, 0.25);",
    "let radius = clamp(i32(denoise.cfg.z + 0.5), 1, 3); let useDepth = denoise.flags.x > 0.5;",
    "let invTwoSig2 = 1.0 / max(2.0 * spatialSigma * spatialSigma, 0.001);",
    "let cuv = (vec2f(gid.xy) + 0.5) / vec2f(dm.xy); let cvz = select(froxelSliceDepth(f32(gid.z) + 0.5, f32(dm.z), params.gridParams.w, params.depthParams.x, params.depthParams.y), froxelLinearDepth(cuv), useDepth);",
    "let depthScale = max(depthSigma * max(cvz, 1.0), 0.01);",
    "var sum = c; var wsum = 1.0;",
    "for (var oy = -3; oy <= 3; oy = oy + 1) {",
    "  if (abs(oy) > radius) { continue; }",
    "  for (var ox = -3; ox <= 3; ox = ox + 1) {",
    "    if (abs(ox) > radius || (ox == 0 && oy == 0)) { continue; }",
    "    let nc = clamp(vec2i(gid.xy) + vec2i(ox, oy), vec2i(0), max(vec2i(dm.xy) - vec2i(1), vec2i(0)));",
    "    let rawN = textureLoad(srcTex, vec3i(nc.x, nc.y, i32(gid.z)), 0);",
    "    let n = clamp(select(vec4f(0.0), rawN, rawN == rawN), vec4f(0.0), vec4f(64.0));",
    "    let ws = exp(-f32(ox * ox + oy * oy) * invTwoSig2);",
    "    var wd = 1.0;",
    "    if (useDepth) { let nvz = froxelLinearDepth((vec2f(nc) + 0.5) / vec2f(dm.xy)); wd = exp(-abs(nvz - cvz) / depthScale); }",
    "    let wa = exp(-abs(n.a - c.a) / max(0.05 + c.a * 0.5, 0.01));",
    "    let w = ws * wd * wa; sum = sum + n * w; wsum = wsum + w;",
    "  }",
    "}",
    "let filtered = clamp(sum / max(wsum, 1e-5), vec4f(0.0), vec4f(64.0));",
    "textureStore(dstOut, vec3i(gid), mix(c, filtered, strength)); }",
  ].join("\n");
  const WGSL_FROXEL_FULLSCREEN_VERTEX = [
    "struct FroxelVertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };",
    "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> FroxelVertexOut { let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); return FroxelVertexOut(vec4f(p[i], 0.0, 1.0), vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5)); }",
  ].join("\n");
  const WGSL_FROXEL_COMPOSITE_FRAGMENT = [
    WGSL_FROXEL_COMMON,
    "@group(0) @binding(0) var<uniform> params: FroxelParams; @group(0) @binding(1) var sceneColorTex: texture_2d<f32>; @group(0) @binding(2) var depthTex: texture_depth_2d; @group(0) @binding(3) var integratedTex: texture_3d<f32>; @group(0) @binding(4) var linearSamp: sampler;",
    "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
    "let dm = vec2i(textureDimensions(depthTex)); let sc = textureSampleLevel(sceneColorTex, linearSamp, uv, 0.0);",
    "let d = textureLoad(depthTex, clamp(vec2i(uv * vec2f(dm)), vec2i(0), dm - vec2i(1)), 0); let wpos = params.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d, 1.0);",
    "let wp3 = wpos.xyz / select(max(abs(wpos.w), 1e-5), -max(abs(wpos.w), 1e-5), wpos.w < 0.0);",
    "let vz = select(params.depthParams.x, length(wp3 - params.cameraPos.xyz), d < 0.99999);",
    "let w = clamp(froxelSliceFromViewZ(vz, params.gridParams.z, params.gridParams.w, params.depthParams.x, params.depthParams.y) / max(params.gridParams.z, 1.0), 0.0, 1.0);",
    "let fog = textureSampleLevel(integratedTex, linearSamp, vec3f(uv, w), 0.0);",
    "return vec4f(clamp(select(vec3f(0.0), sc.rgb, sc.rgb == sc.rgb), vec3f(0.0), vec3f(1024.0)) * clamp(select(1.0, fog.a, fog.a == fog.a), 0.0, 1.0) + clamp(select(vec3f(0.0), fog.rgb, fog.rgb == fog.rgb), vec3f(0.0), vec3f(64.0)), clamp(select(1.0, sc.a, sc.a == sc.a), 0.0, 1.0)); }",
  ].join("\n");
  // Packing helpers live below the IIFE (module-scoped inside postfx-webgpu) to keep the IIFE complexity bounded.
  function createVolumetrics(deviceOrResources: any, opts?: VolumetricsCreateOptions): VolumetricsController {
    const resolveDevice = (): any => (typeof deviceOrResources === "function" ? deviceOrResources().device : (deviceOrResources.device || deviceOrResources));
    const prefix = (opts && opts.labelPrefix) || "gosx-volumetrics-";
    const defaultCfg = (opts && opts.config) || {};
    const paramFloats = new Float32Array(VOL_UNIFORM_FLOATS);
    const extraFloats = new Float32Array(VOL_EXTRA_FLOATS);
    const lightFloats = new Float32Array(VOL_MAX_LIGHTS * 12);
    const denoiseFloats = new Float32Array(VOL_DENOISE_FLOATS);
    let disposed = false, grid: [number, number, number] = volNormalizeGrid(defaultCfg), fc = 0, hi = 0;
    let lastFrame: VolumetricsFrameInput | undefined;
    let lastConfig: VolumetricConfigInput = defaultCfg;
    let prevCam: number[] | undefined;
    let pBuf: any = null, lBuf: any = null, dBuf: any = null, dBufBinding: any = null, lSamp: any = null, sSamp: any = null, kSamp: any = null, cloudSamp: any = null;
    let fbS: any = null, fbSV: any = null, fbK: any = null, fbKV: any = null, fbD: any = null, fbDV: any = null, noAtlas: any = null;
    let iL: any = null, iP: any = null, tL: any = null, tP: any = null, rL: any = null, rP: any = null, rpP: any = null, dL: any = null, dP: any = null, cL: any = null, cP: any = null, cFmt = "";
    let cloudL: any = null, cloudP: any = null, cloudT: any = null, cloudV: any = null, cloudFallbackT: any = null, cloudFallbackV: any = null, activeCloudView: any = null;
    let rawT: any = null, rawV: any = null, intT: any = null, intV: any = null, dnT: any = null, dnV: any = null;
    let hT: [any, any] = [null, null], hV: [any, any] = [null, null];
    let bgI: VolBGCache = { bg: null, keys: [] }, bgT: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }];
    let bgD: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }];
    let bgR: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }], bgRD: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }];
    let bgRP: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }], bgRPD: [VolBGCache, VolBGCache] = [{ bg: null, keys: [] }, { bg: null, keys: [] }];
    let bgC: VolBGCache = { bg: null, keys: [] }, bgCloud: VolBGCache = { bg: null, keys: [] };
    function clearBGs() { for (const c of [bgI, bgT[0], bgT[1], bgD[0], bgD[1], bgR[0], bgR[1], bgRD[0], bgRD[1], bgRP[0], bgRP[1], bgRPD[0], bgRPD[1], bgC, bgCloud]) { c.bg = null; c.keys = []; } }
    const tu = volTextureUsage();
    function mk3d(device: any, name: string, g: [number, number, number], extra: number) {
      const texture = device.createTexture({ label: prefix + name, dimension: "3d", size: g, format: "rgba16float", usage: tu.STORAGE_BINDING | tu.TEXTURE_BINDING | extra });
      return [texture, texture.createView({ dimension: "3d" })];
    }
    function dropVols() {
      volDestroyResources([rawT, intT, dnT, hT[0], hT[1]]);
      rawT = rawV = intT = intV = dnT = dnV = null; hT = [null, null]; hV = [null, null]; clearBGs();
    }
    function ensureVols(device: any, g: [number, number, number]) {
      if (rawT && grid[0] === g[0] && grid[1] === g[1] && grid[2] === g[2]) return;
      dropVols();
      [rawT, rawV] = mk3d(device, "raw", g, 0); [intT, intV] = mk3d(device, "integrated", g, 0);
      const [h0, h0v] = mk3d(device, "history-0", g, 0), [h1, h1v] = mk3d(device, "history-1", g, 0);
      hT = [h0, h1]; hV = [h0v, h1v]; grid = [g[0], g[1], g[2]];
    }
    function ensureCompute(device: any) {
      if (iP) return;
      const bu = volBufferUsage();
      const C = volShaderStage().COMPUTE;
      pBuf = device.createBuffer({ label: prefix + "params", size: VOL_UNIFORM_FLOATS * 4, usage: bu.UNIFORM | bu.COPY_DST });
      lBuf = device.createBuffer({ label: prefix + "lights", size: VOL_MAX_LIGHTS * 48 + VOL_EXTRA_FLOATS * 4, usage: bu.STORAGE | bu.UNIFORM | bu.COPY_DST });
      lSamp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
      sSamp = device.createSampler({ compare: "less", magFilter: "linear", minFilter: "linear" });
      kSamp = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat" });
      cloudSamp = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
      fbS = device.createTexture({ label: prefix + "fb-s", dimension: "2d", size: [1, 1, 1], format: "depth32float", usage: tu.TEXTURE_BINDING }); fbSV = fbS.createView({ dimension: "2d-array", arrayLayerCount: 1 });
      noAtlas = device.createBuffer({ label: prefix + "no-atlas", size: 6672, usage: bu.UNIFORM | bu.COPY_DST });
      fbK = device.createTexture({ label: prefix + "fb-k", dimension: "2d", size: [1, 1, 1], format: "rgba16float", usage: tu.TEXTURE_BINDING }); fbKV = fbK.createView();
      const u = { visibility: C, buffer: { type: "uniform" } }, st3 = { visibility: C, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } }, t3 = { visibility: C, texture: { sampleType: "float", viewDimension: "3d" } }, st2 = { visibility: C, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" } };
      const t2 = { visibility: C, texture: { sampleType: "float", viewDimension: "2d" } }, flt = { visibility: C, sampler: { type: "filtering" } };
      const mk = (nm: string, code: string, defs: any[]) => {
        const bgl = device.createBindGroupLayout({ label: prefix + nm, entries: defs.map((o: any, binding: number) => Object.assign({ binding }, o)) });
        return [bgl, device.createComputePipeline({ label: prefix + nm, layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), compute: { module: device.createShaderModule({ label: prefix + nm, code }), entryPoint: nm + "Main" } })];
      };
      [iL, iP] = mk("inject", WGSL_FROXEL_INJECT_COMPUTE, [u, { visibility: C, buffer: { type: "read-only-storage" } }, st3, { visibility: C, texture: { sampleType: "depth", viewDimension: "2d-array" } }, { visibility: C, sampler: { type: "comparison" } }, t2, t2, flt, u, t2, flt, u, { visibility: C, texture: { sampleType: "depth", viewDimension: "2d-array" } }]);
      [tL, tP] = mk("temporal", WGSL_FROXEL_TEMPORAL_COMPUTE, [u, t3, t3, flt, st3, u]);
      [rL, rP] = mk("raymarch", WGSL_FROXEL_RAYMARCH_COMPUTE, [u, t3, st3]);
      cloudT = device.createTexture({ label: prefix + "cloud-transmittance", dimension: "2d", size: [256, 256, 1], format: "rgba16float", usage: tu.STORAGE_BINDING | tu.TEXTURE_BINDING });
      cloudV = cloudT.createView({ dimension: "2d" });
      cloudFallbackT = device.createTexture({ label: prefix + "cloud-transmittance-white", dimension: "2d", size: [1, 1, 1], format: "rgba16float", usage: tu.STORAGE_BINDING | tu.TEXTURE_BINDING | tu.COPY_DST });
      device.queue.writeTexture?.({ texture: cloudFallbackT }, new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
      cloudFallbackV = cloudFallbackT.createView({ dimension: "2d" });
      activeCloudView = cloudFallbackV;
      cloudL = device.createBindGroupLayout({ label: prefix + "cloud-shadow", entries: [u, st2].map((o: any, binding: number) => Object.assign({ binding }, o)) });
      cloudP = device.createComputePipeline({ label: prefix + "cloud-shadow", layout: device.createPipelineLayout({ bindGroupLayouts: [cloudL] }), compute: { module: device.createShaderModule({ label: prefix + "cloud-shadow", code: WGSL_FROXEL_CLOUD_SHADOW_COMPUTE }), entryPoint: "cloudShadowMain" } });
    }
    function ensureParallelRaymarch(device: any) {
      rpP = volEnsureParallelRaymarchPipeline(device, prefix, rL, rpP);
    }
    function ensureDenoise(device: any, g: [number, number, number]) {
      const res = volEnsureDenoiseResources(device, prefix, tu, g, { dBuf, dBufBinding, fbD, fbDV, dL, dP, dnT, dnV });
      dBuf = res.dBuf; dBufBinding = res.dBufBinding; fbD = res.fbD; fbDV = res.fbDV; dL = res.dL; dP = res.dP; dnT = res.dnT; dnV = res.dnV;
    }
    function ensureComp(device: any, format: string) {
      const res = volEnsureCompositeResources(device, prefix, format, { cL, cP, cFmt });
      cL = res.cL; cP = res.cP; cFmt = res.cFmt;
    }
    function dispatchComputePasses(device: any, encoder: any, inlineTiming: boolean, frame: VolumetricsFrameInput | undefined, cfg: VolumetricConfigInput): void {
      const tsMap = frame?.timestampWrites, readHist = hV[hi]!, writeHist = hV[hi ^ 1]!;
      const gx4 = Math.ceil(grid[0] / 4), gy4 = Math.ceil(grid[1] / 4), gz4 = Math.ceil(grid[2] / 4);
      const sView = frame?.shadowView || fbSV, sSampArg = frame?.shadowSampler || sSamp;
      const [skyTrans, skyView] = volSkyViews(frame, fbKV);
      const denoiseCfg = volNormalizeDenoiseConfig(cfg);
      const useParallel = Boolean(cfg.parallelIntegration);
      const cloudEnabled = Boolean(frame?.cloudShadowMetadata?.enabled);
      const cloudOutput = cloudEnabled ? cloudV : cloudFallbackV;
      activeCloudView = cloudOutput;
      const cloudDims: [number, number, number] = cloudEnabled ? [256, 256, 1] : [1, 1, 1];
      const runCtx = { device, prefix, inlineTiming, tsMap, pBuf, lBuf };
      const runComp = (nm: string, pipe: any, bgl: any, cache: VolBGCache, resList: any[], wx: number, wy: number, wz: number) =>
        volRunComputePass(encoder, runCtx, { name: nm, pipeline: pipe, layout: bgl, cache, resources: resList, workgroups: [wx, wy, wz] });
      runComp("cloud-shadow", cloudP, cloudL, bgCloud, ["extra", cloudOutput], Math.ceil(cloudDims[0] / 8), Math.ceil(cloudDims[1] / 8), 1);
      runComp("inject", iP, iL, bgI, [pBuf, lBuf, rawV, sView, sSampArg, skyTrans, skyView, kSamp, "extra", cloudOutput, cloudSamp, ...volAtlasResources(frame, noAtlas, fbSV)], gx4, gy4, gz4);
      runComp("temporal", tP, tL, bgT[hi], [pBuf, rawV, readHist, lSamp, writeHist, "extra"], gx4, gy4, gz4);
      let raymarchSrc = writeHist;
      if (denoiseCfg.enabled) {
        ensureDenoise(device, grid);
        volPackDenoiseParams(denoiseFloats, denoiseCfg, Boolean(frame?.depthView));
        device.queue.writeBuffer(dBuf, 0, denoiseFloats);
        runComp("denoise", dP, dL, bgD[hi], [pBuf, dBufBinding, writeHist, frame?.depthView || fbDV, dnV], gx4, gy4, gz4);
        raymarchSrc = dnV;
      }
      if (useParallel) {
        ensureParallelRaymarch(device);
        const plan = volParallelIntegrationPlan(grid, VOL_PARALLEL_BLOCK_SIZE);
        runComp("raymarch", rpP, rL, denoiseCfg.enabled ? bgRPD[hi] : bgRP[hi], [pBuf, raymarchSrc, intV], plan.workgroups[0], plan.workgroups[1], plan.workgroups[2]);
      } else {
        runComp("raymarch", rP, rL, denoiseCfg.enabled ? bgRD[hi] : bgR[hi], [pBuf, raymarchSrc, intV], Math.ceil(grid[0] / 8), Math.ceil(grid[1] / 8), 1);
      }
      hi ^= 1;
    }
    return {
      prepare: (outputFormat: string = "rgba16float") => {
        if (disposed) return;
        const device = resolveDevice();
        if (!rawT) grid = volNormalizeGrid(defaultCfg, device);
        ensureCompute(device); ensureVols(device, grid); ensureComp(device, outputFormat);
      },
      update: (encoder: any, frame?: VolumetricsFrameInput): boolean => {
        if (disposed || !encoder) return false;
        const cfg = Object.assign({}, defaultCfg, frame?.config || {});
        if (cfg.enabled === false) return false;
        lastFrame = frame; lastConfig = cfg;
        const device = resolveDevice(), g = volNormalizeGrid(cfg, device);
        ensureCompute(device); ensureVols(device, g);
        fc = (fc + 1) & 0x7fffffff;
        volPackParams(paramFloats, extraFloats, cfg, g, fc, frame, prevCam);
        prevCam ??= [0, 0, 0];
        prevCam[0] = paramFloats[32]!; prevCam[1] = paramFloats[33]!; prevCam[2] = paramFloats[34]!;
        volPackLights(lightFloats, cfg.lights);
        volPackCasters(extraFloats, cfg.lights);
        device.queue.writeBuffer(pBuf, 0, paramFloats);
        device.queue.writeBuffer(lBuf, 0, lightFloats);
        if (volNeedsExtraUniforms(fc, frame, extraFloats)) device.queue.writeBuffer(lBuf, VOL_MAX_LIGHTS * 48, extraFloats);
        dispatchComputePasses(device, encoder, volInlineTiming(frame, opts), frame, cfg);
        volPublishAerialPerspectiveLUT(volCreateAerialPerspectiveLUTDescriptor(intV, grid, cfg, frame, fc));
        return true;
      },
      composite: (encoder: any, inputView: any, depthView: any, outputView: any, compOpts?: VolumetricsCompositeOptions): boolean => {
        if (disposed || !encoder || !inputView || !depthView || !outputView || !intV) return false;
        const device = resolveDevice();
        ensureComp(device, compOpts?.outputFormat || "rgba16float");
        const pass = encoder.beginRenderPass({ label: prefix + "composite", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(cP);
        pass.setBindGroup(0, volBindGroup(device, bgC, cL, [pBuf, inputView, depthView, intV, lSamp], pBuf, lBuf));
        pass.draw(3); pass.end();
        return true;
      },
      integratedView: () => intV,
      rawView: () => rawV,
      historyView: () => hV[hi],
      cloudTransmittanceView: () => activeCloudView || cloudFallbackV,
      gridSize: () => [grid[0], grid[1], grid[2]],
      aerialPerspectiveLUT: () => volBuildPublishedLUT(disposed, intV, grid, lastConfig, lastFrame, fc),
      dispose: () => {
        if (disposed) return;
        disposed = true; dropVols();
        volDestroyResources([pBuf, lBuf, dBuf, fbS, fbK, fbD, cloudT, cloudFallbackT, lSamp, sSamp, kSamp, cloudSamp, noAtlas]);
        pBuf = lBuf = dBuf = dBufBinding = fbS = fbSV = fbK = fbKV = fbD = fbDV = cloudL = cloudP = cloudT = cloudV = cloudFallbackT = cloudFallbackV = noAtlas = activeCloudView = iP = tP = rP = rpP = dP = dL = cP = cloudSamp = null;
      },
      isDisposed: () => disposed,
    };
  }
  function volBuildPublishedLUT(disposed: boolean, intV: any, grid: [number, number, number], lastConfig: VolumetricConfigInput, lastFrame: VolumetricsFrameInput | undefined, fc: number) {
    if (disposed || !intV) return null;
    const descriptor = volCreateAerialPerspectiveLUTDescriptor(intV, grid, lastConfig, lastFrame, fc);
    volPublishAerialPerspectiveLUT(descriptor);
    return descriptor;
  }
  (window as any).__gosx_scene3d_volumetrics_wgpu_api = {
    WGSL_FROXEL_INJECT_COMPUTE, WGSL_FROXEL_CLOUD_SHADOW_COMPUTE, WGSL_FROXEL_TEMPORAL_COMPUTE, WGSL_FROXEL_RAYMARCH_COMPUTE,
    WGSL_FROXEL_RAYMARCH_PARALLEL_COMPUTE, WGSL_FROXEL_DENOISE_XY_COMPUTE, WGSL_FROXEL_FULLSCREEN_VERTEX, WGSL_FROXEL_COMPOSITE_FRAGMENT,
    volNormalizeDenoiseConfig, volParallelIntegrationPlan, volPackDenoiseParams, volPackLightingExtensions,
    volCreateAerialPerspectiveLUTDescriptor, volNormalizeGrid, getSharedAerialPerspectiveLUT: () => sharedAerialPerspectiveLUT, createVolumetrics,
  };
})();
function volDestroyResources(items: any[]): void { for (const r of items) if (r && r.destroy) r.destroy(); }
function volClamp(v: unknown, lo: number, hi: number, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}
function volNormalizeGrid(cfg: VolumetricConfigInput, device?: any): [number, number, number] {
  const max3D = device?.limits?.maxTextureDimension3D || 256;
  const gw = Math.min(max3D, 512, Math.max(8, (cfg.gridWidth || 160) | 0));
  const gh = Math.min(max3D, 256, Math.max(8, (cfg.gridHeight || 90) | 0));
  const gd = Math.min(max3D, 256, Math.max(8, (cfg.gridDepth || 64) | 0));
  const raw = cfg.denoise, budget = raw === true || (typeof raw === "object" && raw !== null && raw.enabled !== false) ? 3355443 : 4194304;
  const count = gw * gh * gd;
  if (count <= budget) return [gw, gh, gd];
  const scale = Math.cbrt(budget / count);
  return [Math.floor(gw * scale), Math.floor(gh * scale), Math.floor(gd * scale)];
}

function volWriteVec3(dst: Float32Array, offset: number, v: number[] | undefined, def: [number, number, number], lo: number = -1e6, hi: number = 1e6): void {
  dst[offset] = v ? volClamp(v[0], lo, hi, def[0]) : def[0];
  dst[offset + 1] = v ? volClamp(v[1], lo, hi, def[1]) : def[1];
  dst[offset + 2] = v ? volClamp(v[2], lo, hi, def[2]) : def[2];
}
function volWriteNormVec3(dst: Float32Array, offset: number, v: number[] | undefined, def: [number, number, number]): void {
  volWriteVec3(dst, offset, v, def);
  let x = dst[offset]!, y = dst[offset + 1]!, z = dst[offset + 2]!, lenSq = x * x + y * y + z * z;
  if (!Number.isFinite(lenSq) || lenSq <= 1e-12) { x = def[0]; y = def[1]; z = def[2]; lenSq = x * x + y * y + z * z; }
  const invLen = 1 / Math.sqrt(Math.max(lenSq, 1e-12));
  dst[offset] = x * invLen; dst[offset + 1] = y * invLen; dst[offset + 2] = z * invLen;
}
function volSkyViews(frame: VolumetricsFrameInput | undefined, fb: any): [any, any, boolean] {
  const st = frame?.skyTransmittanceLUT || frame?.skyTransmittanceView, sv = frame?.skyMultiScatteringLUT || frame?.skyViewLUT || frame?.skyScatteringView || frame?.skyAerialLUT;
  return [st || fb, sv || fb, Boolean(st && sv)];
}
function volCascadeSplits(source: ArrayLike<number> | undefined, offset: number, count: number, near: number, far: number): [number, number, number, number] {
  const active = Math.max(0, Math.min(4, Math.floor(count)));
  let valid = Boolean(source && source.length >= offset + active && active > 0);
  let previous = 0;
  for (let i = 0; valid && i < active; i++) {
    const split = source![offset + i]!;
    if (!Number.isFinite(split) || split <= previous) valid = false;
    previous = split;
  }
  const result: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < active; i++) {
    result[i] = valid ? source![offset + i]! : near + (far - near) * ((i + 1) / active);
  }
  return result;
}
function volPackParams(
  out: Float32Array,
  extra: Float32Array,
  cfg: VolumetricConfigInput,
  grid: [number, number, number],
  frameCounter: number,
  frame: VolumetricsFrameInput | undefined,
  prevCamStored?: number[]
): void {
  const writeMat = (dst: Float32Array, base: number, m: any) => {
    const ok = m && m.length >= 16;
    for (let i = 0; i < 16; i++) { const v = ok ? Number(m[i]) : NaN; dst[base + i] = Number.isFinite(v) ? v : (i % 5 === 0 ? 1 : 0); }
  };
  writeMat(out, 0, frame?.invViewProj); writeMat(out, 16, frame?.prevViewProj); writeMat(extra, 4, frame?.viewMatrix);
  const vc = volClamp, w3 = volWriteVec3;
  w3(out, 32, frame?.cameraPos, [0, 0, 0]);
  out[35] = frameCounter;
  volWriteNormVec3(out, 36, cfg.sunDirection, [0.42, 0.56, -0.71]);
  out[39] = vc(cfg.sunIntensity, 0, 100, 2.5);
  w3(out, 40, cfg.sunColor, [1.0, 0.95, 0.85], 0, 100);
  out[43] = vc(cfg.anisotropy, -0.95, 0.95, 0.62);
  const ambInt = vc(cfg.ambientIntensity, 0, 10, 0.35);
  w3(out, 44, cfg.ambientColor, [0.18, 0.22, 0.28], 0, 100);
  for (let i = 44; i < 47; i++) out[i] *= ambInt;
  out[47] = vc(cfg.godRaysIntensity, 0, 8, 1.0); out[48] = vc(cfg.baseDensity, 0, 2, 0.015);
  out[49] = vc(cfg.heightFalloff, 0, 4, 0.08); out[50] = vc(cfg.baseHeight, -1e4, 1e4, 0);
  out[51] = vc(cfg.extinctionScale, 0, 8, 1.0); out[52] = grid[0]; out[53] = grid[1]; out[54] = grid[2];
  const nearZ = vc(cfg.near, 0.01, 100, 0.1);
  out[55] = nearZ; out[56] = Math.max(nearZ + 1.0, vc(cfg.far, 1, 1e4, 120));
  out[57] = vc(cfg.depthDistribution, 0.5, 4, 2.0); out[58] = vc(cfg.temporalBlend, 0, 0.98, 0.88);
  out[59] = cfg.jitter === false ? 0 : 1;
  w3(out, 60, cfg.albedo, [0.85, 0.90, 0.98], 0, 100);
  out[63] = Math.min(64, cfg.lights ? cfg.lights.length : 0);
  w3(extra, 0, frame?.prevCameraPos || prevCamStored || frame?.cameraPos, [0, 0, 0]);
  const slot = frame?.shadowSlotData;
  const packed = slot && slot.length >= VOL_SHADOW_SLOT_FLOATS;
  // A separate static shadow layer can follow the dynamic cascades.
  // Use the renderer's actual split distances, matrices, bias and blend band.
  if (frame?.shadowView && packed) {
    for (let i = 0; i < VOL_SHADOW_SLOT_FLOATS; i++) extra[24 + i] = slot[i]!;
    extra[3] = slot[68]! > 0 ? 1 : 0;
  } else if (frame?.shadowView && frame.shadowMatrix && frame.shadowMatrix.length >= 16) {
    // Standalone users may supply a single matrix and a base layer.
    extra.fill(0, 24);
    writeMat(extra, 24, frame.shadowMatrix);
    extra[3] = extra[92] = extra[96] = 1;
    extra[93] = vc(frame.shadowBias, 0, 0.1, 0.002);
  } else {
    extra[3] = 0;
  }
  const splitCount = Math.max(0, Math.min(4, Math.floor(Number(extra[92]) || 0)));
  const explicitSplits = frame?.cascadeSplits;
  const splitSource = explicitSplits !== undefined ? explicitSplits : (packed ? slot : undefined);
  const splitOffset = explicitSplits !== undefined || !packed ? 0 : 64;
  const cascadeSplits = volCascadeSplits(splitSource, splitOffset, splitCount, nearZ, out[56]!);
  for (let i = 0; i < 4; i++) extra[88 + i] = cascadeSplits[i];
  extra[20] = vc(frame?.shadowBias, 0, 0.1, 0.002); extra[21] = vc(frame?.shadowLayer, 0, 16, 0);
  extra[22] = volSkyViews(frame, null)[2] ? 1 : 0; extra[23] = vc(frame?.skyLUTStrength, 0, 4, 1);
  volPackLightingExtensions(extra, frame, frameCounter);
}
function volPackLightingExtensions(extra: Float32Array, frame: VolumetricsFrameInput | undefined, frameCounter: number = 0): void {
  const cloud = frame?.cloudShadowMetadata;
  const wind = cloud?.wind || [0, 0];
  const cloudTime = volClamp(cloud?.time, -1e6, 1e6, frameCounter / 60);
  extra[124] = cloud?.enabled ? 1 : 0;
  extra[125] = volClamp(cloud?.coverage, 0, 1, 0);
  extra[126] = volClamp(cloud?.shadowStrength, 0, 1, 0);
  extra[127] = volClamp(cloud?.density, 0, 8, 1);
  extra[128] = volClamp(cloud?.uvScale?.[0], -1e6, 1e6, 0);
  extra[129] = volClamp(cloud?.uvScale?.[1], -1e6, 1e6, 0);
  extra[130] = volClamp(cloud?.uvOffset?.[0], -1e6, 1e6, 0) + volClamp(wind[0], -1e4, 1e4, 0) * cloudTime;
  extra[131] = volClamp(cloud?.uvOffset?.[1], -1e6, 1e6, 0) + volClamp(wind[1], -1e4, 1e4, 0) * cloudTime;
  volWriteVec3(extra, 132, frame?.giAmbientRadiance, [0, 0, 0], 0, 1e4);
  extra[135] = volClamp(frame?.giAmbientIntensity, 0, 16, 1);
  for (let i = 132; i < 135; i++) extra[i] *= extra[135]!;
}
function volCreateAerialPerspectiveLUTDescriptor(
  view: any,
  grid: [number, number, number],
  cfg: VolumetricConfigInput,
  frame: VolumetricsFrameInput | undefined,
  frameIndex: number
): VolumetricAerialPerspectiveLUTDescriptor {
  const rawMatrix = frame?.invViewProj, matrix = new Float32Array(16);
  if (rawMatrix && rawMatrix.length >= 16) for (let i = 0; i < 16; i++) matrix[i] = Number(rawMatrix[i]);
  else matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
  const camera = frame?.cameraPos || [0, 0, 0];
  const [skyTransmittanceView, skyMultiScatteringView] = volSkyViews(frame, null);
  const cloud = frame?.cloudShadowMetadata;
  const near = volClamp(cfg.near, 0.01, 100, 0.1);
  return {
    kind: "aerial-perspective", view, dimension: "3d", format: "rgba16float",
    size: [grid[0], grid[1], grid[2]], encoding: "in-scatter-rgb-transmittance-a",
    near, far: Math.max(near + 1, volClamp(cfg.far, 1, 1e4, 120)),
    depthDistribution: volClamp(cfg.depthDistribution, 0.5, 4, 2),
    cameraPosition: [volClamp(camera[0], -1e6, 1e6, 0), volClamp(camera[1], -1e6, 1e6, 0), volClamp(camera[2], -1e6, 1e6, 0)],
    invViewProj: matrix, frameIndex, skyTransmittanceView, skyMultiScatteringView,
    shadowSlotData: frame?.shadowSlotData ? new Float32Array(frame.shadowSlotData) : null,
    cloudShadow: cloud ? {
      enabled: cloud.enabled, coverage: cloud.coverage, shadowStrength: cloud.shadowStrength,
      density: cloud.density, uvScale: [cloud.uvScale[0], cloud.uvScale[1]], uvOffset: [cloud.uvOffset[0], cloud.uvOffset[1]],
      wind: cloud.wind ? [cloud.wind[0], cloud.wind[1]] : undefined, time: cloud.time,
    } : null,
  };
}
let sharedAerialPerspectiveLUT: VolumetricAerialPerspectiveLUTDescriptor | null = null;
function volPublishAerialPerspectiveLUT(descriptor: VolumetricAerialPerspectiveLUTDescriptor): void {
  sharedAerialPerspectiveLUT = descriptor;
  if (typeof window !== "undefined") (window as any).__gosx_scene3d_aerial_perspective_lut = descriptor;
}
function volPackCasters(extra: Float32Array, lights: VolumetricLightInput[] | undefined): void {
  for (let i = 0; i < 64; i++) extra[VOL_CASTER_AT + i] = lights?.[i]?.caster || 0;
}
// The inject pass's atlas block and texture, or blanks without an atlas.
function volAtlasResources(frame: VolumetricsFrameInput | undefined, block: any, view: any): any[] {
  const atlas = frame?.shadowAtlas;
  return [atlas?.uniformBuffer() || block, atlas?.atlasView() || view];
}
function volPackLights(out: Float32Array, lights: VolumetricLightInput[] | undefined): void {
  out.fill(0);
  if (!lights?.length) return;
  const count = Math.min(64, lights.length), vc = volClamp, w3 = volWriteVec3;
  for (let i = 0; i < count; i++) {
    const l = lights[i]!, b = i * 12, k = (l.kind || "point").toLowerCase();
    w3(out, b, l.position, [0, 0, 0]);
    out[b + 3] = vc(l.range, 0.1, 2000, 25);
    w3(out, b + 4, l.color, [1, 1, 1], 0, 100);
    out[b + 7] = vc(l.intensity, 0, 1000, 1);
    volWriteNormVec3(out, b + 8, l.direction, [0, -1, 0]);
    out[b + 11] = k === "directional" ? 3 : (k === "spot" ? Math.cos(vc(l.spotAngle, 0.05, Math.PI, Math.PI * 0.25)) : 2);
  }
}
interface VolBGCache { bg: any; keys: any[]; }
function volBindGroup(device: any, cache: VolBGCache, layout: any, resources: any[], params: any, lights: any) {
  if (cache.bg && cache.keys[0] === layout && resources.every((r, i) => cache.keys[i + 1] === r)) return cache.bg;
  cache.keys = [layout].concat(resources);
  cache.bg = device.createBindGroup({ layout, entries: resources.map((resource, binding) => {
    if (resource === params) resource = { buffer: params, offset: 0, size: VOL_UNIFORM_FLOATS * 4 };
    else if (resource === lights) resource = { buffer: lights, offset: 0, size: VOL_MAX_LIGHTS * 48 };
    else if (resource === "extra") resource = { buffer: lights, offset: VOL_MAX_LIGHTS * 48, size: VOL_EXTRA_FLOATS * 4 };
    else if (resources.length === 13 && binding === 11) resource = { buffer: resource }; // the inject pass's atlas block
    return { binding, resource };
  }) });
  return cache.bg;
}
function volTextureUsage() { return typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage : { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_SRC: 1, COPY_DST: 2 }; }
function volBufferUsage() { return typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage : { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 }; }
function volShaderStage() { return typeof GPUShaderStage !== "undefined" ? GPUShaderStage : { COMPUTE: 4, FRAGMENT: 2 }; }
function volNeedsExtraUniforms(fc: number, frame: VolumetricsFrameInput | undefined, extra: Float32Array) {
  return fc > 1 || frame?.prevCameraPos || frame?.shadowAtlas || extra[3]! > 0 || extra[22]! > 0 || Boolean(frame?.cloudShadowMetadata || frame?.giAmbientRadiance);
}
function volInlineTiming(frame?: VolumetricsFrameInput, opts?: VolumetricsCreateOptions) {
  return Boolean(frame?.host?.inlineTiming || opts?.host?.inlineTiming);
}
function volNormalizeDenoiseConfig(cfg?: VolumetricConfigInput): VolumetricDenoiseConfig {
  const raw = cfg?.denoise;
  if (!raw) return { enabled: false, depthSigma: 0.12, spatialSigma: 1.15, radius: 1, strength: 0.75 };
  if (raw === true) return { enabled: true, depthSigma: 0.12, spatialSigma: 1.15, radius: 1, strength: 0.75 };
  return { enabled: raw.enabled !== false, depthSigma: volClamp(raw.depthSigma, 0.001, 10, 0.12), spatialSigma: volClamp(raw.spatialSigma, 0.25, 8, 1.15), radius: Math.round(volClamp(raw.radius, 1, 3, 1)), strength: volClamp(raw.strength, 0, 1, 0.75) };
}
function volPackDenoiseParams(out: Float32Array, denoise: VolumetricDenoiseConfig, hasDepth: boolean): void {
  out[0] = volClamp(denoise.depthSigma, 0.001, 10, 0.12); out[1] = volClamp(denoise.spatialSigma, 0.25, 8, 1.15);
  out[2] = Math.round(volClamp(denoise.radius, 1, 3, 1)); out[3] = volClamp(denoise.strength, 0, 1, 0.75);
  out[4] = hasDepth ? 1 : 0; out[5] = 0; out[6] = 0; out[7] = 0;
}
function volEnsureParallelRaymarchPipeline(device: any, prefix: string, rL: any, rpP: any) {
  if (rpP) return rpP;
  const api = (window as any).__gosx_scene3d_volumetrics_wgpu_api;
  return device.createComputePipeline({ label: prefix + "raymarch-parallel", layout: device.createPipelineLayout({ bindGroupLayouts: [rL] }), compute: { module: device.createShaderModule({ label: prefix + "raymarch-parallel", code: api.WGSL_FROXEL_RAYMARCH_PARALLEL_COMPUTE }), entryPoint: "raymarchParallelMain" } });
}
function volEnsureCompositeResources(device: any, prefix: string, format: string, cur: { cL: any; cP: any; cFmt: string }) {
  let { cL, cP, cFmt } = cur;
  if (cP && cFmt === format) return cur;
  const F = volShaderStage().FRAGMENT;
  const api = (window as any).__gosx_scene3d_volumetrics_wgpu_api;
  if (!cL) cL = device.createBindGroupLayout({ label: prefix + "composite", entries: [{ binding: 0, visibility: F, buffer: { type: "uniform" } }, { binding: 1, visibility: F, texture: { sampleType: "float" } }, { binding: 2, visibility: F, texture: { sampleType: "depth" } }, { binding: 3, visibility: F, texture: { sampleType: "float", viewDimension: "3d" } }, { binding: 4, visibility: F, sampler: { type: "filtering" } }] });
  const mod = device.createShaderModule({ label: prefix + "composite", code: api.WGSL_FROXEL_FULLSCREEN_VERTEX + "\n" + api.WGSL_FROXEL_COMPOSITE_FRAGMENT });
  cP = device.createRenderPipeline({ label: prefix + "composite", layout: device.createPipelineLayout({ bindGroupLayouts: [cL] }), vertex: { module: mod, entryPoint: "vertexMain" }, fragment: { module: mod, entryPoint: "fragmentMain", targets: [{ format }] }, primitive: { topology: "triangle-list" } });
  cFmt = format;
  return { cL, cP, cFmt };
}
function volEnsureDenoiseResources(device: any, prefix: string, tu: any, g: [number, number, number], cur: { dBuf: any; dBufBinding: any; fbD: any; fbDV: any; dL: any; dP: any; dnT: any; dnV: any }) {
  let { dBuf, dBufBinding, fbD, fbDV, dL, dP, dnT, dnV } = cur;
  if (!dP) {
    const bu = volBufferUsage();
    const C = volShaderStage().COMPUTE;
    const api = (window as any).__gosx_scene3d_volumetrics_wgpu_api;
    dBuf = device.createBuffer({ label: prefix + "denoise-params", size: VOL_DENOISE_FLOATS * 4, usage: bu.UNIFORM | bu.COPY_DST });
    dBufBinding = { buffer: dBuf, offset: 0, size: VOL_DENOISE_FLOATS * 4 };
    fbD = device.createTexture({ label: prefix + "fb-d", dimension: "2d", size: [1, 1, 1], format: "depth32float", usage: tu.TEXTURE_BINDING });
    fbDV = fbD.createView();
    const u = { visibility: C, buffer: { type: "uniform" } }, st3 = { visibility: C, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" } }, t3 = { visibility: C, texture: { sampleType: "float", viewDimension: "3d" } }, td2 = { visibility: C, texture: { sampleType: "depth", viewDimension: "2d" } };
    dL = device.createBindGroupLayout({ label: prefix + "denoise", entries: [u, u, t3, td2, st3].map((o, binding) => Object.assign({ binding }, o)) });
    dP = device.createComputePipeline({ label: prefix + "denoise", layout: device.createPipelineLayout({ bindGroupLayouts: [dL] }), compute: { module: device.createShaderModule({ label: prefix + "denoise", code: api.WGSL_FROXEL_DENOISE_XY_COMPUTE }), entryPoint: "denoiseMain" } });
  }
  if (!dnT) {
    dnT = device.createTexture({ label: prefix + "denoise", dimension: "3d", size: g, format: "rgba16float", usage: tu.STORAGE_BINDING | tu.TEXTURE_BINDING });
    dnV = dnT.createView({ dimension: "3d" });
  }
  return { dBuf, dBufBinding, fbD, fbDV, dL, dP, dnT, dnV };
}
function volRunComputePass(encoder: any, ctx: { device: any; prefix: string; inlineTiming: boolean; tsMap: any; pBuf: any; lBuf: any }, desc: { name: string; pipeline: any; layout: any; cache: VolBGCache; resources: any[]; workgroups: [number, number, number] }): void {
  const passDesc: any = { label: ctx.prefix + desc.name };
  const ts = ctx.tsMap?.[desc.name];
  if (ts && !ctx.inlineTiming) passDesc.timestampWrites = ts;
  const pass = encoder.beginComputePass(passDesc);
  pass.setPipeline(desc.pipeline);
  pass.setBindGroup(0, volBindGroup(ctx.device, desc.cache, desc.layout, desc.resources, ctx.pBuf, ctx.lBuf));
  pass.dispatchWorkgroups(desc.workgroups[0], desc.workgroups[1], desc.workgroups[2]);
  pass.end();
}
function volParallelIntegrationPlan(grid: [number, number, number], blockSize: number = VOL_PARALLEL_BLOCK_SIZE): VolumetricParallelIntegrationPlan {
  const requested = Math.max(16, Math.min(256, Math.round(volClamp(blockSize, 16, 256, VOL_PARALLEL_BLOCK_SIZE))));
  let normalized = 16;
  while (normalized * 2 <= requested) normalized *= 2;
  const g: [number, number, number] = [Math.max(1, grid[0] | 0), Math.max(1, grid[1] | 0), Math.max(1, grid[2] | 0)];
  return { blockSize: normalized, blockCount: Math.max(1, Math.ceil(g[2] / normalized)), grid: g, workgroups: [g[0], g[1], 1] };
}
