function sceneWebGPUWaterShaders(host: any) {
  const { WGSL_COMMON_CONSTANTS, WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_PBR_VOUT, sceneNumber } = host;
  const SCENE_WATER_UNIFORMS_WGSL = `struct WaterUniforms {
resolution: u32, cellCount: u32, seedDrops: u32, frameIndex: u32,
deltaTime: f32, time: f32, waveSpeed: f32, damping: f32,
dropRadius: f32, dropStrength: f32, normalScale: f32, poolWidth: f32,
poolHeight: f32, poolLength: f32, cornerRadius: f32, poolShape: f32,
lightDir: vec4f, shallowColor: vec4f, deepColor: vec4f,
objectCenter: vec4f, objectPreviousCenter: vec4f, objectHalfSizeRadius: vec4f,
objectParams: vec4f, opticsFlags: vec4f, interactiveDrop: vec4f, seedSalt: f32,
aboveWaterColor: vec4f, model: mat4x4f, modelInverse: mat4x4f,
};`;
  const SCENE_WATER_SPHERE_WGSL = `struct WaterDisplacementSphere { offsetRadius: vec4f, };`;
  const SCENE_WATER_INDEX_WGSL = `fn waterIndex(x: u32, y: u32) -> u32 { return y * params.resolution + x; }`;
  const SCENE_WATER_TEXMAT_WGSL = `struct WaterObjectTextureMatrices { viewProjectionMatrix: mat4x4f, reflectionViewProjectionMatrix: mat4x4f, };`;
  const SCENE_WATER_INFO_WGSL = `${SCENE_WATER_INDEX_WGSL}
fn sampleWaterInfo(uv: vec2f) -> vec4f {
let safeUV = clamp(uv, vec2f(0.0), vec2f(1.0));
let maxCoord = max(params.resolution - 1u, 1u);
return state[waterIndex(min(u32(round(safeUV.x * f32(maxCoord))), params.resolution - 1u), min(u32(round(safeUV.y * f32(maxCoord))), params.resolution - 1u))];
}`;

  var SCENE_WATER_COMPUTE_SOURCE = `${WGSL_COMMON_CONSTANTS}
${SCENE_WATER_UNIFORMS_WGSL}
${SCENE_WATER_SPHERE_WGSL}
@group(0) @binding(0) var<uniform> params: WaterUniforms;
@group(0) @binding(1) var<storage, read> inState: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> outState: array<vec4f>;
@group(0) @binding(3) var<storage, read> objectSpheres: array<WaterDisplacementSphere>;
${SCENE_WATER_INDEX_WGSL}
fn hash01(n: f32) -> f32 { return fract(sin(n) * 43758.5453123); }
fn waterCoord(i: u32) -> vec2f { let res = params.resolution; let x = i % res; let y = i / res; return (vec2f(f32(x), f32(y)) + vec2f(0.5)) / max(vec2f(f32(res)), vec2f(1.0)); }
fn volumeInSphere(coord: vec2f, center: vec3f, radius: f32, displacementScale: f32) -> f32 {
let dy = exp(-pow(length(vec3f(coord.x * 2.0 - 1.0, 0.0, coord.y * 2.0 - 1.0) - center) / max(radius, 0.0001) * 1.5, 6.0));
let ymin = min(0.0, center.y - dy);
return (min(max(0.0, center.y + dy), ymin + 2.0 * dy) - ymin) * 0.1 * displacementScale;
}
fn volumeInCube(coord: vec2f, center: vec3f, halfSize: vec3f, displacementScale: f32) -> f32 {
let s = max(halfSize, vec3f(0.0001));
let d = abs(vec3f(coord.x * 2.0 - 1.0, 0.0, coord.y * 2.0 - 1.0) - center) - s;
let sd = length(max(d, vec3f(0.0))) + min(max(d.x, max(d.y, d.z)), 0.0);
let dy = exp(-pow(max(sd, 0.0) / max(max(s.x, s.y), s.z) * 1.5, 6.0));
let ymin = min(0.0, center.y - dy);
return (min(max(0.0, center.y + dy), ymin + 2.0 * dy) - ymin) * 0.1 * displacementScale;
}
@compute @workgroup_size(64) fn seedDrops(@builtin(global_invocation_id) gid: vec3u) {
let i = gid.x; if (i >= params.cellCount) { return; }
let res = params.resolution; let x = i % res; let y = i / res; let uv = (vec2f(f32(x), f32(y)) + vec2f(0.5)) / max(vec2f(f32(res)), vec2f(1.0));
var info = inState[i]; let count = min(params.seedDrops, 64u); let seedSalt = params.seedSalt;
for (var j = 0u; j < count; j = j + 1u) {
let jf = f32(j + 1u);
let center = vec2f(hash01(jf * 12.9898 + seedSalt + 0.173), hash01(jf * 78.233 + seedSalt * 1.371 + 0.719));
let drop = 0.5 - cos(max(0.0, 1.0 - length(center - uv) / max(params.dropRadius, 0.0001)) * PI) * 0.5;
let polarity = select(1.0, -1.0, (j & 1u) == 0u);
info.x += drop * params.dropStrength * polarity;
}
outState[i] = info;
}
@compute @workgroup_size(64) fn addDrop(@builtin(global_invocation_id) gid: vec3u) {
let i = gid.x; if (i >= params.cellCount) { return; }
var info = inState[i];
let drop = 0.5 - cos(max(0.0, 1.0 - length((params.interactiveDrop.xy * 0.5 + vec2f(0.5)) - waterCoord(i)) / max(params.interactiveDrop.z, 0.0001)) * PI) * 0.5;
info.x += drop * params.interactiveDrop.w; outState[i] = info;
}
@compute @workgroup_size(64) fn displaceObject(@builtin(global_invocation_id) gid: vec3u) {
let i = gid.x; if (i >= params.cellCount) { return; }
var info = inState[i]; let kind = params.objectParams.x; let displacementScale = max(params.objectParams.y, 0.0);
if (kind < 0.5 || displacementScale <= 0.0) { outState[i] = info; return; }
let coord = waterCoord(i); let previous = params.objectPreviousCenter.xyz; let current = params.objectCenter.xyz;
if (kind < 1.5) {
let r = params.objectHalfSizeRadius.w;
info.x += volumeInSphere(coord, previous, r, displacementScale) - volumeInSphere(coord, current, r, displacementScale);
} else if (kind < 2.5) {
let hs = params.objectHalfSizeRadius.xyz;
info.x += volumeInCube(coord, previous, hs, displacementScale) - volumeInCube(coord, current, hs, displacementScale);
} else {
let sphereCount = min(u32(params.objectParams.z), 32u);
for (var si = 0u; si < sphereCount; si = si + 1u) {
let sp = objectSpheres[si].offsetRadius; let offset = sp.xyz; let r = max(sp.w, 0.0001);
info.x += volumeInSphere(coord, previous + offset, r, displacementScale) - volumeInSphere(coord, current + offset, r, displacementScale);
}
}
outState[i] = info;
}
@compute @workgroup_size(64) fn stepSimulation(@builtin(global_invocation_id) gid: vec3u) {
let i = gid.x; if (i >= params.cellCount) { return; }
let res = params.resolution; let x = i % res; let y = i / res;
let wx = select(0u, x - 1u, x > 0u); let ex = min(x + 1u, res - 1u);
let sy = select(0u, y - 1u, y > 0u); let ny = min(y + 1u, res - 1u);
var info = inState[i];
let avg = (inState[waterIndex(wx, y)].x + inState[waterIndex(ex, y)].x + inState[waterIndex(x, sy)].x + inState[waterIndex(x, ny)].x) * 0.25;
info.y = (info.y + (avg - info.x) * 2.0 * params.waveSpeed) * params.damping; info.x += info.y; outState[i] = info;
}
@compute @workgroup_size(64) fn updateNormals(@builtin(global_invocation_id) gid: vec3u) {
let i = gid.x; if (i >= params.cellCount) { return; }
let res = params.resolution; let x = i % res; let y = i / res;
var info = inState[i];
let dx = vec3f(2.0 * max(params.poolWidth, 0.0001) / max(f32(res), 1.0), inState[waterIndex(min(x + 1u, res - 1u), y)].x - info.x, 0.0);
let dz = vec3f(0.0, inState[waterIndex(x, min(y + 1u, res - 1u))].x - info.x, 2.0 * max(params.poolLength, 0.0001) / max(f32(res), 1.0));
let n = normalize(cross(dz, dx)); info.z = n.x; info.w = n.z; outState[i] = info;
}`;

  // The surface grid is drawn INDEXED (see vertex_index math below).
  var SCENE_WATER_RENDER_VERTEX_SOURCE = `${WGSL_FRAME_STRUCTS}
${SCENE_WATER_UNIFORMS_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) height: f32, };
${SCENE_WATER_TEXMAT_WGSL}
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> params: WaterUniforms;
@group(1) @binding(1) var<storage, read> state: array<vec4f>;
${SCENE_WATER_INDEX_WGSL}
@vertex fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
let cells = max(params.resolution - 1u, 1u); let quad = vertexIndex / 6u; let corner = vertexIndex % 6u;
let ox = select(0u, 1u, corner == 1u || corner == 2u || corner == 4u);
let oy = select(0u, 1u, corner == 2u || corner == 4u || corner == 5u);
let gx = min((quad % cells) + ox, params.resolution - 1u); let gy = min((quad / cells) + oy, params.resolution - 1u);
let uv = vec2f(f32(gx), f32(gy)) / max(vec2f(f32(params.resolution - 1u)), vec2f(1.0));
let info = state[waterIndex(gx, gy)];
var out: VertexOutput; out.height = info.x; out.uv = uv;
out.worldPos = vec3f((uv.x - 0.5) * params.poolWidth * 2.0, info.x * params.poolHeight, (uv.y - 0.5) * params.poolLength * 2.0);
out.normal = normalize(vec3f(info.z * params.normalScale, sqrt(max(0.0, 1.0 - info.z * info.z - info.w * info.w)), info.w * params.normalScale));
out.clipPos = frame.projMatrix * frame.viewMatrix * params.model * vec4f(out.worldPos, 1.0);
return out;
}`;

  var SCENE_WATER_RENDER_FRAGMENT_SOURCE = `${WGSL_FRAME_STRUCTS}
const WATER_SURFACE_VIEW_BELOW: bool = false;
${SCENE_WATER_UNIFORMS_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) height: f32, };
${SCENE_WATER_TEXMAT_WGSL}
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> params: WaterUniforms;
@group(1) @binding(2) var causticSampler: sampler;
@group(1) @binding(3) var causticTexture: texture_2d<f32>;
@group(1) @binding(4) var objectReflectionTexture: texture_2d<f32>;
@group(1) @binding(5) var objectClippedReflectionTexture: texture_2d<f32>;
@group(1) @binding(6) var objectRefractionTexture: texture_2d<f32>;
@group(1) @binding(7) var waterSkyTexture: texture_cube<f32>;
@group(1) @binding(8) var<uniform> objectTextureMatrices: WaterObjectTextureMatrices;
fn roundedPoolSDF(point: vec2f, halfSize: vec2f, radius: f32) -> f32 {
let r = clamp(radius, 0.0, max(0.0, min(halfSize.x, halfSize.y) - 0.001)); let q = abs(point) - max(halfSize - vec2f(r), vec2f(0.001));
return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
}
fn roundedWaterSDF(point: vec2f, halfSize: vec2f, radius: f32) -> f32 {
let inset = max(min(halfSize.x, halfSize.y) * 0.018, 0.012);
return roundedPoolSDF(point, max(halfSize - vec2f(inset), vec2f(0.001)), max(radius - inset, 0.0));
}
fn sampleWaterSky(direction: vec3f) -> vec3f {
return mix(mix(params.deepColor.rgb * 0.55, params.shallowColor.rgb * 1.12, clamp(direction.y * 0.5 + 0.5, 0.0, 1.0)), textureSample(waterSkyTexture, causticSampler, normalize(direction)).rgb, 0.82);
}
fn sampleProjectedTexture(tex: texture_2d<f32>, matrix: mat4x4f, worldPos: vec3f) -> vec4f {
let c = matrix * vec4f(worldPos, 1.0); if (c.w <= 0.0001) { return vec4f(0.0); }
let uv = (c.xy / c.w) * vec2f(0.5, -0.5) + vec2f(0.5);
if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec4f(0.0); }
let inBounds = 1.0; return textureSampleLevel(tex, causticSampler, uv, 0.0) * inBounds;
}
fn intersectSurfaceSphereBounds(origin: vec3f, ray: vec3f, c: vec3f, rad: f32) -> f32 {
let ts = origin - c; let a = dot(ray, ray); let b = 2.0 * dot(ts, ray); let d = b * b - 4.0 * a * (dot(ts, ts) - rad * rad);
if (d > 0.0 && a > 0.0000001) { let rt = sqrt(d); let near = (-b - rt) / (2.0 * a); let far = (-b + rt) / (2.0 * a); if (near > 0.0) { return near; } if (far > 0.0) { return 0.0; } }
return 1000000.0;
}
fn surfaceObjectCenterWorld() -> vec3f { return vec3f(params.objectCenter.x * params.poolWidth, params.objectCenter.y, params.objectCenter.z * params.poolLength); }
fn surfaceObjectHalfSizeWorld() -> vec3f { return vec3f(params.objectHalfSizeRadius.x * params.poolWidth, params.objectHalfSizeRadius.y, params.objectHalfSizeRadius.z * params.poolLength); }
fn surfaceObjectRadiusWorld() -> f32 { return max(params.objectHalfSizeRadius.w * params.poolLength, 0.001); }
fn objectTextureRadiusWorld() -> f32 {
if (params.objectParams.x < 2.5) { let hs = surfaceObjectHalfSizeWorld(); return max(max(max(hs.x, hs.y), hs.z), surfaceObjectRadiusWorld()); }
return max(surfaceObjectRadiusWorld(), 0.31);
}
fn sampleObjectRefraction(origin: vec3f, ray: vec3f) -> vec4f {
if (params.objectParams.x < 0.5 || params.opticsFlags.w <= 0.0) { return vec4f(0.0); }
let hit = intersectSurfaceSphereBounds(origin, ray, surfaceObjectCenterWorld(), objectTextureRadiusWorld());
if (hit >= 1000000.0) { return vec4f(0.0); }
return sampleProjectedTexture(objectRefractionTexture, objectTextureMatrices.viewProjectionMatrix, origin + ray * hit);
}
fn sampleObjectReflection(origin: vec3f, ray: vec3f) -> vec4f {
if (params.objectParams.x < 0.5 || params.opticsFlags.w <= 0.0) { return vec4f(0.0); }
let hit = intersectSurfaceSphereBounds(origin, ray, surfaceObjectCenterWorld(), objectTextureRadiusWorld());
if (hit >= 1000000.0) { return vec4f(0.0); }
return sampleProjectedTexture(objectReflectionTexture, objectTextureMatrices.reflectionViewProjectionMatrix, origin + ray * hit);
}
@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f {
var shapeAlpha = 1.0;
if (params.poolShape > 0.5) {
let halfSize = vec2f(max(params.poolWidth, 0.001), max(params.poolLength, 0.001));
let sdf = roundedWaterSDF(in.worldPos.xz, halfSize, params.cornerRadius);
let edge = max(0.008, min(params.poolWidth, params.poolLength) / max(f32(params.resolution), 1.0));
shapeAlpha = smoothstep(edge, -edge, sdf); if (shapeAlpha <= 0.001) { discard; }
}
var n = normalize(in.normal); if (WATER_SURFACE_VIEW_BELOW) { n = -n; }
let viewDir = normalize((params.modelInverse * vec4f(frame.cameraPos, 1.0)).xyz - in.worldPos); let reflectDir = reflect(-viewDir, n);
let refractEta = select(1.0 / 1.333, 1.333 / 1.0, WATER_SURFACE_VIEW_BELOW);
let refractDir = refract(-viewDir, n, refractEta);
let fresnelBase = select(0.25, 0.50, WATER_SURFACE_VIEW_BELOW);
let f1 = 1.0 - clamp(dot(n, viewDir), 0.0, 1.0); let fresnel = mix(fresnelBase, 1.0, f1 * f1 * f1);
let causticsEnabled = clamp(params.opticsFlags.x, 0.0, 1.0); let reflectionEnabled = clamp(params.opticsFlags.y, 0.0, 1.0); let refractionEnabled = clamp(params.opticsFlags.z, 0.0, 1.0);
var causticTexel = vec3f(0.0);
if (causticsEnabled > 0.0) { causticTexel = textureSample(causticTexture, causticSampler, clamp(in.uv, vec2f(0.0), vec2f(1.0))).rgb; }
var reflectionTexel = vec4f(0.0); var clippedReflectionTexel = vec4f(0.0); var refractionTexel = vec4f(0.0);
if (reflectionEnabled > 0.0) { reflectionTexel = sampleObjectReflection(in.worldPos, reflectDir); clippedReflectionTexel = sampleProjectedTexture(objectClippedReflectionTexture, objectTextureMatrices.reflectionViewProjectionMatrix, in.worldPos); }
if (refractionEnabled > 0.0) { refractionTexel = sampleObjectRefraction(in.worldPos, refractDir); }
let causticHint = causticTexel.r * causticsEnabled;
var reflectedColor = select(params.deepColor.rgb * 0.55, sampleWaterSky(reflectDir), reflectionEnabled > 0.0);
let depthMix = clamp(0.38 + in.height * 8.0 + in.uv.y * 0.18, 0.0, 1.0);
var refractedColor = mix(params.deepColor.rgb, params.shallowColor.rgb, select(0.0, depthMix, refractionEnabled > 0.0));
if (WATER_SURFACE_VIEW_BELOW) {
reflectedColor *= vec3f(0.4, 0.9, 1.0); refractedColor = refractedColor * vec3f(0.8, 1.0, 1.1) + vec3f(0.10, 0.38, 0.46) * causticHint * 0.10;
} else {
refractedColor = refractedColor * params.aboveWaterColor.rgb + vec3f(0.18, 0.28, 0.22) * causticHint * 0.08;
}
if (params.objectParams.x >= 2.5 && params.opticsFlags.w > 0.0) {
let b1 = params.objectParams.w > 0.5 && params.objectParams.w < 1.5;
let rTex = select(refractionTexel, select(refractionTexel * vec4f(0.78, 1.0, 1.08, 1.0), max(refractionTexel, refractionTexel * vec4f(0.78, 1.0, 1.08, 1.0)), b1), WATER_SURFACE_VIEW_BELOW);
refractedColor = mix(refractedColor, rTex.rgb, refractionTexel.a * refractionEnabled);
if (WATER_SURFACE_VIEW_BELOW || b1) { reflectedColor = mix(reflectedColor, reflectionTexel.rgb, reflectionTexel.a * reflectionEnabled); }
else { reflectedColor = mix(reflectedColor, clippedReflectionTexel.rgb, clippedReflectionTexel.a * reflectionEnabled); }
}
if (WATER_SURFACE_VIEW_BELOW) { return vec4f(mix(reflectedColor, refractedColor, (1.0 - fresnel) * length(refractDir)), shapeAlpha); }
return vec4f(mix(refractedColor, reflectedColor, fresnel), shapeAlpha);
}`;

  var SCENE_WATER_RENDER_BELOW_FRAGMENT_SOURCE = SCENE_WATER_RENDER_FRAGMENT_SOURCE.replace(
    "const WATER_SURFACE_VIEW_BELOW: bool = false;",
    "const WATER_SURFACE_VIEW_BELOW: bool = true;"
  );

  var SCENE_WATER_POOL_VERTEX_SOURCE = `${WGSL_FRAME_STRUCTS}
${SCENE_WATER_UNIFORMS_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) tileUV: vec2f, @location(3) waterUV: vec2f, @location(4) face: f32, };
@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> params: WaterUniforms;
const WATER_POOL_ROUNDED_SEGMENTS: u32 = 44u;
const WPC: u32 = 11u; const WPS: f32 = 10.0; const WPF: u32 = WATER_POOL_ROUNDED_SEGMENTS * 3u; const WHP: f32 = 1.57079632679;
fn wpS(c: u32) -> vec2f { return vec2f(select(1.0, -1.0, c == 1u || c == 2u), select(1.0, -1.0, c >= 2u)); }
fn waterPoolRoundedBoundaryPoint(idx: u32, hw: f32, hl: f32, rad: f32) -> vec2f {
let w = idx % WATER_POOL_ROUNDED_SEGMENTS; let c = min(w / WPC, 3u);
let th = f32(c) * WHP + f32(w % WPC) / WPS * WHP;
return wpS(c) * max(vec2f(hw, hl) - vec2f(rad), vec2f(0.001)) + vec2f(cos(th), sin(th)) * rad;
}
fn waterPoolRoundedBoundaryNormal(pt: vec2f, hw: f32, hl: f32, rad: f32) -> vec2f {
let inset = max(vec2f(hw, hl) - vec2f(rad), vec2f(0.001)); let ap = abs(pt);
if (ap.x > inset.x && ap.y > inset.y && rad > 0.0001) { return -normalize(pt - sign(pt) * inset); }
if (ap.x / max(hw, 0.001) > ap.y / max(hl, 0.001)) { return vec2f(-sign(pt.x), 0.0); }
return vec2f(0.0, -sign(pt.y));
}
fn wpQ(c: u32) -> vec2f { return vec2f(select(0.0, 1.0, c == 1u || c == 2u || c == 4u), select(0.0, 1.0, c == 2u || c == 4u || c == 5u)); }
fn waterPoolRoundedVertex(vi: u32, hw: f32, hl: f32, fy: f32, ry: f32, rad: f32) -> VertexOutput {
var wp = vec3f(0.0); var n = vec3f(0.0, 1.0, 0.0); var tuv = vec2f(0.0); var face = 0.0;
if (vi < WPF) {
let tri = vi / 3u; let c = vi % 3u; var pt = vec2f(0.0);
if (c == 1u) { pt = waterPoolRoundedBoundaryPoint((tri + 1u) % WATER_POOL_ROUNDED_SEGMENTS, hw, hl, rad); }
else if (c == 2u) { pt = waterPoolRoundedBoundaryPoint(tri, hw, hl, rad); }
wp = vec3f(pt.x, fy, pt.y); tuv = pt * 0.42;
} else {
let li = vi - WPF; let seg = (li / 6u) % WATER_POOL_ROUNDED_SEGMENTS; let q = wpQ(li % 6u);
let pt = mix(waterPoolRoundedBoundaryPoint(seg, hw, hl, rad), waterPoolRoundedBoundaryPoint((seg + 1u) % WATER_POOL_ROUNDED_SEGMENTS, hw, hl, rad), q.x);
let inw = waterPoolRoundedBoundaryNormal(pt, hw, hl, rad);
wp = vec3f(pt.x, mix(fy, ry, q.y), pt.y); n = vec3f(inw.x, 0.0, inw.y);
tuv = vec2f((f32(seg) + q.x) * 0.18, wp.y * 0.72); face = 5.0;
}
var out: VertexOutput; out.worldPos = wp; out.normal = n; out.tileUV = tuv;
out.waterUV = wp.xz / max(vec2f(params.poolWidth * 2.0, params.poolLength * 2.0), vec2f(0.001)) + vec2f(0.5);
out.face = face; out.clipPos = frame.projMatrix * frame.viewMatrix * params.model * vec4f(wp, 1.0); return out;
}
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> VertexOutput {
let hw = max(params.poolWidth, 0.001); let hl = max(params.poolLength, 0.001);
let fy = -max(params.poolHeight, 0.001); let ry = max(params.poolHeight * (2.0 / 12.0), 0.025);
let cr = clamp(params.cornerRadius, 0.0, max(0.0, min(hw, hl) - 0.001));
if (params.poolShape > 0.5 && cr > 0.0001) { return waterPoolRoundedVertex(vi, hw, hl, fy, ry, cr); }
let face = min(vi / 6u, 4u); let corner = vi % 6u;
let u = select(0.0, 1.0, corner == 1u || corner == 2u || corner == 5u); let v = select(0.0, 1.0, corner == 1u || corner == 4u || corner == 5u);
var wp = vec3f(0.0); var n = vec3f(0.0, 1.0, 0.0); var tuv = vec2f(0.0);
if (face == 0u) { wp = vec3f(mix(-hw, hw, u), fy, mix(-hl, hl, v)); tuv = wp.xz * 0.42; }
else if (face == 1u) { wp = vec3f(mix(-hw, hw, u), mix(fy, ry, v), hl); n = vec3f(0.0, 0.0, -1.0); tuv = vec2f(wp.x * 0.42, wp.y * 0.72); }
else if (face == 2u) { wp = vec3f(mix(hw, -hw, u), mix(fy, ry, v), -hl); n = vec3f(0.0, 0.0, 1.0); tuv = vec2f(wp.x * 0.42, wp.y * 0.72); }
else if (face == 3u) { wp = vec3f(hw, mix(fy, ry, v), mix(hl, -hl, u)); n = vec3f(-1.0, 0.0, 0.0); tuv = vec2f(wp.z * 0.42, wp.y * 0.72); }
else { wp = vec3f(-hw, mix(fy, ry, v), mix(-hl, hl, u)); n = vec3f(1.0, 0.0, 0.0); tuv = vec2f(wp.z * 0.42, wp.y * 0.72); }
var out: VertexOutput; out.worldPos = wp; out.normal = n; out.tileUV = tuv;
out.waterUV = wp.xz / max(vec2f(params.poolWidth * 2.0, params.poolLength * 2.0), vec2f(0.001)) + vec2f(0.5);
out.face = f32(face); out.clipPos = frame.projMatrix * frame.viewMatrix * params.model * vec4f(wp, 1.0); return out;
}`;

  var SCENE_WATER_POOL_FRAGMENT_SOURCE = `${SCENE_WATER_UNIFORMS_WGSL}
${SCENE_WATER_SPHERE_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) tileUV: vec2f, @location(3) waterUV: vec2f, @location(4) face: f32, };
@group(1) @binding(0) var<uniform> params: WaterUniforms;
@group(1) @binding(1) var<storage, read> state: array<vec4f>;
@group(1) @binding(2) var poolSampler: sampler;
@group(1) @binding(3) var causticTexture: texture_2d<f32>;
@group(1) @binding(4) var objectShadowTexture: texture_2d<f32>;
@group(1) @binding(5) var tileTexture: texture_2d<f32>;
${SCENE_WATER_INFO_WGSL}
fn objectPoolShadow(uv: vec2f, point: vec3f) -> f32 {
if (params.objectParams.x < 0.5 || params.opticsFlags.w <= 0.0) { return 0.0; }
let cUV = params.objectCenter.xz * 0.5 + vec2f(0.5); let aspect = vec2f(max(params.poolWidth / max(params.poolLength, 0.001), 0.001), 1.0);
let sr = max(params.objectHalfSizeRadius.w * 0.55, 0.018); let rad = select(sr, max(max(params.objectHalfSizeRadius.x, params.objectHalfSizeRadius.z) * 0.62, sr), params.objectParams.x > 1.5);
let fp = 1.0 - smoothstep(rad, rad + max(rad * 1.25, 0.022), length((uv - cUV) * aspect));
let pr = select(params.objectHalfSizeRadius.w, max(max(params.objectHalfSizeRadius.x, params.objectHalfSizeRadius.y), params.objectHalfSizeRadius.z), params.objectParams.x > 1.5);
let prox = 1.0 - smoothstep(pr, pr + max(pr * 2.0, 0.08), length(point - params.objectCenter.xyz));
return max(fp * 0.68, prox * 0.38);
}
@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f {
let waterUV = clamp(in.waterUV, vec2f(0.0), vec2f(1.0)); let wh = sampleWaterInfo(waterUV).x * params.poolHeight;
let refractedLight = refract(-normalize(params.lightDir.xyz), vec3f(0.0, 1.0, 0.0), 1.0 / 1.333);
let refractedY = select(0.05, refractedLight.y, abs(refractedLight.y) > 0.05);
let worldPosition = in.worldPos;
let causticUV = clamp((worldPosition.xz - worldPosition.y * refractedLight.xz / refractedY) / max(vec2f(params.poolWidth * 2.0, params.poolLength * 2.0), vec2f(0.001)) * 0.75 + vec2f(0.5), vec2f(0.0), vec2f(1.0));
let tc = textureSample(tileTexture, poolSampler, in.tileUV).rgb; let ca = textureSample(causticTexture, poolSampler, causticUV).rgb;
let os = max(textureSample(objectShadowTexture, poolSampler, waterUV).r, objectPoolShadow(waterUV, in.worldPos));
let diff = max(dot(normalize(in.normal), normalize(-refractedLight)), 0.0); let below = select(0.0, 1.0, in.worldPos.y < wh);
let df = 1.0 / max(length(in.worldPos) * 0.52, 1.0);
var col = tc * (0.46 + diff * 0.34) * df;
col = mix(col, col * vec3f(0.42, 0.92, 1.0) * (0.72 + diff * 0.22) + ca * params.opticsFlags.x * (1.55 + dot(ca, vec3f(0.34, 0.44, 0.22)) * 0.6), below);
col *= (1.0 - clamp(os, 0.0, 1.0) * 0.62);
col = mix(col, col + vec3f(0.05, 0.035, 0.018), smoothstep(0.0, 0.12, in.worldPos.y) * (1.0 - below));
return vec4f(col, 1.0);
}`;

  var SCENE_WATER_CAUSTICS_VERTEX_SOURCE = `struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> VertexOutput {
let x = f32((vi << 1u) & 2u); let y = f32(vi & 2u);
var out: VertexOutput; out.uv = vec2f(x, y); out.clipPos = vec4f(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0); return out;
}`;

  var SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE = `${WGSL_COMMON_CONSTANTS}
${SCENE_WATER_UNIFORMS_WGSL}
${SCENE_WATER_SPHERE_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };
@group(0) @binding(0) var<uniform> params: WaterUniforms;
@group(0) @binding(1) var<storage, read> state: array<vec4f>;
@group(0) @binding(2) var<storage, read> objectSpheres: array<WaterDisplacementSphere>;
@group(0) @binding(3) var objectShadowSampler: sampler;
@group(0) @binding(4) var objectShadowTexture: texture_2d<f32>;
${SCENE_WATER_INFO_WGSL}
fn objectShadowMask(uv: vec2f) -> f32 {
if (params.objectParams.x < 0.5 || params.opticsFlags.w <= 0.0) { return 0.0; }
let cUV = params.objectCenter.xz * 0.5 + vec2f(0.5); let aspect = vec2f(max(params.poolWidth / max(params.poolLength, 0.001), 0.001), 1.0);
if (params.objectParams.x >= 2.5) {
let count = min(u32(params.objectParams.z), 32u); var mask = 0.0;
for (var i = 0u; i < count; i = i + 1u) {
let sp = objectSpheres[i].offsetRadius; let r = max(sp.w * 0.72, 0.012);
mask = max(mask, 1.0 - smoothstep(r, r + max(r * 1.25, 0.018), length((uv - (cUV + sp.xz * 0.5)) * aspect)));
}
return mask;
}
let sr = max(params.objectHalfSizeRadius.w * 0.55, 0.018); let rad = select(sr, max(max(params.objectHalfSizeRadius.x, params.objectHalfSizeRadius.z) * 0.6, sr), params.objectParams.x > 1.5);
return 1.0 - smoothstep(rad, rad + max(rad * 1.2, 0.02), length((uv - cUV) * aspect));
}
@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f {
let uv = clamp(in.uv, vec2f(0.0), vec2f(1.0)); let tx = 1.0 / max(f32(params.resolution), 1.0);
let c = sampleWaterInfo(uv); let conv = abs((sampleWaterInfo(uv + vec2f(tx, 0.0)).x + sampleWaterInfo(uv - vec2f(tx, 0.0)).x + sampleWaterInfo(uv + vec2f(0.0, tx)).x + sampleWaterInfo(uv - vec2f(0.0, tx)).x) - c.x * 4.0);
let wn = normalize(vec3f(c.z * params.normalScale, 1.0, c.w * params.normalScale));
let refr = refract(-normalize(params.lightDir.xyz), wn, 1.0 / 1.333);
let sf = max(0.0, dot(normalize(vec3f(-refr.x, max(refr.y, 0.05), -refr.z)), wn));
let sh = 0.5 + 0.5 * sin((uv.x * 41.0 + uv.y * 37.0) + params.time * 2.4 + c.x * 180.0);
var intensity = smoothstep(0.001, 0.028, conv * 0.72 + length(c.zw) * 0.035) * (0.52 + 0.48 * sh) * (0.58 + 0.42 * sf);
intensity *= (1.0 - max(objectShadowMask(uv), textureSample(objectShadowTexture, objectShadowSampler, uv).r) * 0.82);
return vec4f(mix(vec3f(0.44, 0.95, 1.0), vec3f(1.0, 0.78, 0.42), clamp(intensity * 1.8, 0.0, 1.0)) * intensity, 1.0);
}`;

  var SCENE_WATER_OBJECT_TEXTURE_VERTEX_SOURCE = SCENE_WATER_CAUSTICS_VERTEX_SOURCE;

  var SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE = `${WGSL_COMMON_CONSTANTS}
${SCENE_WATER_UNIFORMS_WGSL}
${SCENE_WATER_SPHERE_WGSL}
struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };
struct ObjectTextureOutput { @location(0) reflection: vec4f, @location(1) clippedReflection: vec4f, @location(2) refraction: vec4f, };
@group(0) @binding(0) var<uniform> params: WaterUniforms;
@group(0) @binding(1) var<storage, read> objectSpheres: array<WaterDisplacementSphere>;
fn objectMaskInfo(uv: vec2f) -> vec4f {
if (params.objectParams.x < 0.5 || params.opticsFlags.w <= 0.0) { return vec4f(0.0); }
let cUV = params.objectCenter.xz * 0.5 + vec2f(0.5); let aspect = vec2f(max(params.poolWidth / max(params.poolLength, 0.001), 0.001), 1.0);
var mask = 0.0; var core = 0.0;
if (params.objectParams.x >= 2.5) {
let count = min(u32(params.objectParams.z), 32u);
for (var i = 0u; i < count; i = i + 1u) {
let sp = objectSpheres[i].offsetRadius; let r = max(sp.w * 0.72, 0.012); let d = length((uv - (cUV + sp.xz * 0.5)) * aspect);
mask = max(mask, 1.0 - smoothstep(r, r + max(r * 1.18, 0.018), d)); core = max(core, 1.0 - smoothstep(r * 0.42, r, d));
}
} else {
let sr = max(params.objectHalfSizeRadius.w * 0.55, 0.018); let rad = select(sr, max(max(params.objectHalfSizeRadius.x, params.objectHalfSizeRadius.z) * 0.6, sr), params.objectParams.x > 1.5);
let d = length((uv - cUV) * aspect); mask = 1.0 - smoothstep(rad, rad + max(rad * 1.2, 0.02), d); core = 1.0 - smoothstep(rad * 0.38, rad, d);
}
return vec4f(clamp(mask, 0.0, 1.0), clamp(core, 0.0, 1.0), smoothstep(-0.08, 0.16, params.objectCenter.y + max(params.objectHalfSizeRadius.y, params.objectHalfSizeRadius.w)), 0.0);
}
@fragment fn fragmentMain(in: VertexOutput) -> ObjectTextureOutput {
let lo = normalize(params.lightDir.xyz).xz * vec2f(0.025, -0.025);
let info = objectMaskInfo(clamp(clamp(in.uv, vec2f(0.0), vec2f(1.0)) - lo, vec2f(0.0), vec2f(1.0)));
let mask = info.x; let core = info.y;
var out: ObjectTextureOutput;
out.reflection = vec4f(mix(vec3f(0.12, 0.24, 0.42), vec3f(0.82, 0.92, 1.0), clamp(mask - core * 0.35, 0.0, 1.0)), mask * params.opticsFlags.y);
out.clippedReflection = vec4f(mix(vec3f(0.10, 0.18, 0.28), vec3f(0.72, 0.84, 0.96), core), mask * info.z * params.opticsFlags.y);
out.refraction = vec4f(mix(vec3f(0.06, 0.22, 0.28), vec3f(0.88, 0.66, 0.36), core), mask * params.opticsFlags.z);
return out;
}
@fragment fn shadowMain(in: VertexOutput) -> @location(0) vec4f {
let info = objectMaskInfo(clamp(in.uv, vec2f(0.0), vec2f(1.0)));
return vec4f(vec3f(info.x * (0.42 + 0.58 * info.y)), 1.0);
}`;

  var SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE = SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE;

  var SCENE_WATER_OBJECT_MESH_SHADOW_VERTEX_SOURCE = `struct ObjectMeshShadowUniforms { light: vec4f, pool: vec4f, };
struct VertexInput { @location(0) position: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec4f, };
@group(0) @binding(0) var<uniform> shadow: ObjectMeshShadowUniforms;
@vertex fn vertexMain(in: VertexInput) -> @builtin(position) vec4f {
let rl = refract(-normalize(shadow.light.xyz), vec3f(0.0, 1.0, 0.0), 1.0 / 1.333);
let ry = select(select(-0.0001, 0.0001, rl.y >= 0.0), rl.y, abs(rl.y) > 0.0001);
let p = 0.75 * (in.position.xz - in.position.y * rl.xz / ry);
return vec4f(p.x / max(shadow.pool.x, 0.0001), p.y / max(shadow.pool.y, 0.0001), 0.0, 1.0);
}`;

  var SCENE_WATER_OBJECT_MESH_SHADOW_FRAGMENT_SOURCE = `@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }`;

  function sceneWaterObjectMeshFragmentSource(texturePassMode: number) {
    var mode = Math.max(1, Math.min(2, Math.floor(sceneNumber(texturePassMode, 1))));
    return `${WGSL_MATERIAL_STRUCT}
${WGSL_PBR_VOUT}
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(1) @binding(1) var albedoTex: texture_2d<f32>; @group(1) @binding(2) var albedoSamp: sampler;
@group(1) @binding(9) var emissiveTex: texture_2d<f32>; @group(1) @binding(10) var emissiveSamp: sampler;
@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f {
let texturePassMode = 1u;
if (texturePassMode == 2u && in.worldPos.y < 0.0) { discard; }
var albedo = material.albedo; var texAlpha = 1.0;
if (material.hasAlbedoMap != 0u) { let t = textureSample(albedoTex, albedoSamp, in.uv); albedo *= t.rgb; texAlpha = t.a; }
albedo *= in.instanceColor.rgb;
var ec = albedo;
if (material.hasEmissiveMap != 0u) { ec = textureSample(emissiveTex, emissiveSamp, in.uv).rgb; }
let up = clamp(normalize(in.normal).y * 0.5 + 0.5, 0.0, 1.0);
var col = albedo * (0.58 + up * 0.34) + ec * material.emissive;
col = select(mix(col, vec3f(0.08, 0.18, 0.26), 0.08), mix(col, vec3f(0.62, 0.82, 0.96), 0.18 + pow(1.0 - up, 2.0) * 0.24), texturePassMode == 2u);
let uo = material.opacity * clamp(in.instanceColor.a, 0.0, 1.0); let cutoff = material.alphaCutoff; let ae = cutoff >= 0.0; let cov = uo * texAlpha;
if (ae && cov < cutoff) { discard; }
return vec4f(col, select(select(uo, cov, cutoff < -1.5), 1.0, ae));
}`.replace("let texturePassMode = 1u;\n", "let texturePassMode = " + mode + "u;\n");
  }
  return {
    SCENE_WATER_COMPUTE_SOURCE, SCENE_WATER_RENDER_VERTEX_SOURCE,
    SCENE_WATER_RENDER_FRAGMENT_SOURCE, SCENE_WATER_RENDER_BELOW_FRAGMENT_SOURCE,
    SCENE_WATER_POOL_VERTEX_SOURCE, SCENE_WATER_POOL_FRAGMENT_SOURCE,
    SCENE_WATER_CAUSTICS_VERTEX_SOURCE, SCENE_WATER_CAUSTICS_FRAGMENT_SOURCE,
    SCENE_WATER_OBJECT_TEXTURE_VERTEX_SOURCE, SCENE_WATER_OBJECT_TEXTURE_FRAGMENT_SOURCE,
    SCENE_WATER_OBJECT_SHADOW_FRAGMENT_SOURCE, SCENE_WATER_OBJECT_MESH_SHADOW_VERTEX_SOURCE,
    SCENE_WATER_OBJECT_MESH_SHADOW_FRAGMENT_SOURCE, sceneWaterObjectMeshFragmentSource,
  };
}
