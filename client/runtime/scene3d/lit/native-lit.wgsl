//#if SKINNED
//#include skinning.wgsl

//#endif

// Light is one packed scene light. resolveSceneLights in renderer.go writes it,
// and the fields carry the same meaning as the browser Light struct
// in 16a-scene-webgpu.js, field for field.
struct Light {
  position       : vec4<f32>, // xyz = world position, w = kind code
  direction      : vec4<f32>, // xyz = direction the light shines, w = intensity
  color          : vec4<f32>, // rgb = colour, or the sky colour, a = range
  params         : vec4<f32>, // x = decay, y = shadow bias, z = 1 + the first map of localShadows or 0, w = cone angle, or the shape of an area light
  groundPenumbra : vec4<f32>, // rgb = hemisphere ground colour, a = spot penumbra
  areaHalfWidth  : vec4<f32>, // xyz = half of one edge of a rect-area light
  areaHalfHeight : vec4<f32>, // xyz = half of the other edge, or x = the radius of a tube
};

struct Scene {
  viewProj         : mat4x4<f32>,
  lightViewProj0   : mat4x4<f32>,
  lightViewProj1   : mat4x4<f32>,
  lightViewProj2   : mat4x4<f32>,
  cameraPos        : vec4<f32>,
  lightDir         : vec4<f32>, // w = levels of behindTexture, or 0 without glass
  lightColor       : vec4<f32>,
  ambientColor     : vec4<f32>,
  skyColor         : vec4<f32>,
  groundColor      : vec4<f32>,
  cascadeSplits    : vec4<f32>, // xyz = view-space far distances for cascades 0/1/2
  envParams        : vec4<f32>, // x = cubemap intensity, y = Y rotation, z = has cubemap, w = 1 + last mip level of an environment image, the same number negated for baked image light, or 0
  lightParams      : vec4<f32>, // x = light count, y = shadowed light index, z = four-tap PCF, w = orthographic camera
  staticLightViewProj : mat4x4<f32>, // light view-projection of the static shadow layer
  staticParams     : vec4<f32>, // x = 1 when the static layer holds a map, y = depth bias
  fogParams        : vec4<f32>, // rgb = fog color, w = density, zero for no fog
  displayParams    : vec4<f32>, // x = 1 + tone curve to apply here, or 0, y = exposure, z = encode sRGB
  probeSH          : array<vec4<f32>, 7>, // spherical harmonics, see probeLight in probe_light.go
  probeInfo        : vec4<f32>, // x = how many environment probes, y = 1 when panoramaTexture holds their BRDF table
  probeVolumes     : array<ProbeVolume, 4>,
  wind             : vec4<f32>, // xy = direction in XZ, z = speed, w = time
  windGust         : vec4<f32>, // x = strength, y = distance between gusts, z = their speed, w = flutter rate
  clusterView      : vec4<f32>, // turns a world position into its depth for lightLists, or zero without clusters
};

// ProbeVolume is an environment probe: light that was captured at one point, for the
// surfaces in a box.
struct ProbeVolume {
  influenceMinFade      : vec4<f32>, // w = how far inside the box the light is complete
  influenceMaxIntensity : vec4<f32>,
  projectionMinCube     : vec4<f32>, // box of the walls that reflections show, w = which cube of the arrays
  projectionMax         : vec4<f32>,
  positionMaxLod        : vec4<f32>,
};

struct Material {
  baseColor     : vec4<f32>, // rgba
  pbrParams     : vec4<f32>, // x=metalness, y=roughness, z=emissiveStrength, w=useVertexColor
  emissive      : vec4<f32>, // xyz = unclamped dielectric F0 when tint map is active, w = normal map strength
  textureParams : vec4<f32>, // x=hasBaseColor, y=hasNormal, z=hasRoughMap, w=hasMetalMap
  textureParams2: vec4<f32>, // x=hasEmissiveMap, y=alphaCutoff, z=map flags, w=parallax scale
  physicalParams : vec4<f32>, // x=clearcoat, y=sheen, z=transmission, w=iridescence
  physicalParams2: vec4<f32>, // x=anisotropy, y=dielectricF0, z=occlusion strength, w=look flags, 256 times the subsurface strength
  specularParams : vec4<f32>, // xyz = effective dielectric F0, w = F90
  emissionColor  : vec4<f32>, // rgb = authored emissive color, w = 1 when there is one
  rimLight       : vec4<f32>, // rgb = linear color times strength, w = power
  specularAA     : vec4<f32>, // x = variance, y = threshold, z = clear coat roughness, w = turn of the anisotropy
  sheen          : vec4<f32>, // rgb = linear color times strength, w = roughness
  film           : vec4<f32>, // x = refractive index of the iridescent film, y = thickness in nanometers, z = the least one of its map, w = MAPPED_ bits
  glass          : vec4<f32>, // x = thickness, y = refractive index, z = 1 / attenuation distance, w = dispersion
  glassColor     : vec4<f32>, // rgb = color of the light after that distance, w = strength of the clear coat normal map
  thin           : vec4<f32>, // rgb = color of the light that shines through a leaf or a sheet, w = its share
};

@group(0) @binding(0) var<uniform> scene             : Scene;
@group(0) @binding(1) var          shadowMap         : texture_depth_2d_array;
@group(0) @binding(2) var          shadowSampler     : sampler_comparison;
@group(0) @binding(3) var          envCubeTexture    : texture_cube_array<f32>;
@group(0) @binding(4) var          envCubeSampler    : sampler;
// The light array is a storage buffer, not a fixed uniform array, so no
// compile-time light cap exists. The fragment loop bounds itself with
// arrayLength, exactly as the browser copy does.
@group(0) @binding(5) var<storage, read> lights       : array<Light>;
@group(0) @binding(6) var          panoramaTexture   : texture_2d<f32>;
@group(0) @binding(7) var          panoramaSampler   : sampler;
// With baked image light, envCubeTexture holds the radiance and panoramaTexture
// the BRDF table. The first cube of each array lights the whole scene, and the
// others belong to the environment probes.
@group(0) @binding(8) var          irradianceTexture : texture_cube_array<f32>;
// 64 by 64 entries: roughness by the square root of 1 - NdotV. It holds one
// entry until the scene has a rect-area light.
@group(0) @binding(9) var<storage, read> rectLTCTable : array<RectLTCFit>;
// The shadow maps of the lights without cascades, and how to read each.
@group(0) @binding(10) var          localShadowMap    : texture_depth_2d_array;
@group(0) @binding(11) var<storage, read> localShadows : array<LocalShadow>;
// The opaque scene and smaller copies of it, for glass to look through.
@group(0) @binding(12) var         behindTexture     : texture_2d<f32>;
@group(0) @binding(13) var         behindSampler     : sampler;
// Which lights reach each cell of the view, see cluster.go. One word without clusters.
@group(0) @binding(14) var<storage, read> lightLists  : array<u32>;
@group(1) @binding(0) var<uniform> material          : Material;
@group(1) @binding(1) var          baseColorTexture  : texture_2d<f32>;
@group(1) @binding(2) var          baseColorSampler  : sampler;
@group(1) @binding(3) var          normalMapTexture  : texture_2d<f32>;
@group(1) @binding(4) var          normalMapSampler  : sampler;
@group(1) @binding(5) var          roughnessMapTex   : texture_2d<f32>;
@group(1) @binding(6) var          metalnessMapTex   : texture_2d<f32>;
@group(1) @binding(7) var          emissiveMapTex    : texture_2d<f32>;
@group(1) @binding(8) var          occlusionMapTex   : texture_2d<f32>;
@group(1) @binding(9) var          heightMapTex      : texture_2d<f32>;
@group(1) @binding(10) var         specIntensityTex  : texture_2d<f32>;
@group(1) @binding(11) var         specColorTex      : texture_2d<f32>;
// One layer for each bit of MAPPED_ that the material sets, in order. Together they
// take one of the 16 textures that a fragment shader may read.
@group(1) @binding(12) var         layerMaps         : texture_2d_array<f32>;

// render/internal/litmaps has the same numbers.
const MAPPED_COAT_ROUGHNESS = 0u;
const MAPPED_COAT_NORMAL = 1u;
const MAPPED_SHEEN_COLOR = 2u;
const MAPPED_SHEEN_ROUGHNESS = 3u;
const MAPPED_FILM_THICKNESS = 4u;
const MAPPED_STRETCH = 5u;
const MAPPED_TRANSMISSION = 6u;
const MAPPED_THICKNESS = 7u;
const MAPPED_THIN = 8u;
const MAPPED_THIN_COLOR = 9u;

// The parts of the shader that many scenes do without. The renderer turns one off
// when no material, light or environment uses it (lit_features.go), because
// Direct3D's compiler needs several seconds for all of them.
const USES_SHADOW : bool = true;
const USES_LOCAL_SHADOWS : bool = true;
const USES_RECT_LIGHTS : bool = true;
const USES_IMAGE_LIGHT : bool = true;
const USES_PROBES : bool = true;
const USES_RELIEF : bool = true;
const USES_LAYER_MAPS : bool = true;
const USES_COAT : bool = true;
const USES_SHEEN : bool = true;
const USES_FILM : bool = true;
const USES_STRETCH : bool = true;
const USES_GLASS : bool = true;
const USES_CLUSTERS : bool = true;
// Only the color needs light. The passes for the normals and for the light under
// the surface turn it off.
const USES_LIGHT : bool = true;

fn hasLayerMap(map : u32) -> bool {
  return USES_LAYER_MAPS && (u32(material.film.w) & (1u << map)) != 0u;
}

fn readLayerMap(map : u32, uv : vec2<f32>) -> vec4<f32> {
  let layer = countOneBits(u32(material.film.w) & ((1u << map) - 1u));
  return textureSampleLevel(layerMaps, baseColorSampler, uv, i32(layer), 0.0);
}

fn layerMapLight(encoded : f32) -> f32 {
  if (encoded <= 0.04045) { return encoded / 12.92; }
  return pow((encoded + 0.055) / 1.055, 2.4);
}

// shineThrough is the color of the light that crosses a thin surface, and its share
// of the diffuse light.
fn shineThrough(uv : vec2<f32>) -> vec4<f32> {
  var thin = material.thin;
  if (thin.w <= 0.0) { return vec4<f32>(0.0); }
  if (hasLayerMap(MAPPED_THIN)) { thin.w *= readLayerMap(MAPPED_THIN, uv).a; }
  if (hasLayerMap(MAPPED_THIN_COLOR)) {
    let tint = readLayerMap(MAPPED_THIN_COLOR, uv).rgb;
    thin = vec4<f32>(thin.rgb * vec3<f32>(layerMapLight(tint.r), layerMapLight(tint.g), layerMapLight(tint.b)), thin.w);
  }
  return thin;
}

struct AffineNormalResult {
  normal : vec3<f32>,
  orientation : f32,
};

fn affineNormal(model : mat4x4<f32>, localNormal : vec3<f32>) -> AffineNormalResult {
  let linearScale = max(max(max(abs(model[0].x), abs(model[0].y)), max(abs(model[0].z), abs(model[1].x))), max(max(abs(model[1].y), abs(model[1].z)), max(max(abs(model[2].x), abs(model[2].y)), abs(model[2].z))));
  if (linearScale == 0.0) {
    return AffineNormalResult(normalize(localNormal), 1.0);
  }
  let c0 = model[0].xyz / linearScale;
  let c1 = model[1].xyz / linearScale;
  let c2 = model[2].xyz / linearScale;
  let co0 = cross(c1, c2);
  let co1 = cross(c2, c0);
  let co2 = cross(c0, c1);
  let determinant = dot(c0, co0);
  if (abs(determinant) <= 1e-12) {
    return AffineNormalResult(normalize(localNormal), 1.0);
  }
  let orientation = select(-1.0, 1.0, determinant > 0.0);
  return AffineNormalResult(normalize(mat3x3<f32>(co0, co1, co2) * localNormal * orientation), orientation);
}

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  // The opacity is -1 for a mesh whose vertices do not tint the material.
  @location(0) color    : vec4<f32>,
  @location(1) worldPos : vec3<f32>,
  @location(2) worldNrm : vec3<f32>,
  @location(3) viewZ    : f32,
  @location(4) uv       : vec2<f32>,
  @location(5) @interpolate(flat) pickId : u32,
  @location(6) @interpolate(flat) orientation : f32,
  @location(7) @interpolate(flat) instanceColor : vec4<f32>,
  @location(8) @interpolate(flat) glassScale : f32,
};

// The last two used lanes of an instance record hold its color as four half
// floats. Each half is stored XOR 1.0, so the zeros that a compute pass without
// colors writes mean opaque white.
fn unpackInstanceColor(packed : vec2<u32>) -> vec4<f32> {
  return vec4<f32>(unpack2x16float(packed.x ^ 0x3c003c00u), unpack2x16float(packed.y ^ 0x3c003c00u));
}

//#if SKINNED
//#else
// windOffset is how far the wind moves a vertex. The last lane of an instance record
// holds the sway of its mesh and the height at which it bends the full way, as half
// floats. A gust reaches a whole instance at once.
fn windOffset(model : mat4x4<f32>, pos : vec3<f32>, packed : u32) -> vec3<f32> {
  let sway = unpack2x16float(packed);
  if (sway.x <= 0.0) { return vec3<f32>(0.0); }
  let origin = model[3].xz;
  let along = dot(origin, scene.wind.xy) - scene.windGust.z * scene.wind.w;
  let across = dot(origin, vec2<f32>(scene.wind.y, -scene.wind.x));
  let phase = along * 6.2831853 / scene.windGust.y + 0.35 * sin(across * 6.2831853 / (scene.windGust.y * 1.7));
  let flutter = 0.75 + 0.25 * sin(6.2831853 * scene.windGust.w * scene.wind.w + origin.x * 0.37 + origin.y * 0.53);
  let up = clamp(pos.y / sway.y, 0.0, 1.0);
  let bend = sway.x * scene.wind.z * 0.1 * (1.0 + scene.windGust.x * sin(phase)) * flutter * up * up * sway.y * length(model[1].xyz);
  return vec3<f32>(scene.wind.x * bend, -0.3 * abs(bend) * up, scene.wind.y * bend);
}

//#endif
struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
//#if SKINNED
fn vs_main(
  @location(0) pos     : vec3<f32>,
  @location(1) color   : vec4<f32>,
  @location(2) normal  : vec3<f32>,
  @location(3) uv      : vec2<f32>,
  @location(4) m0      : vec4<f32>,
  @location(5) m1      : vec4<f32>,
  @location(6) m2      : vec4<f32>,
  @location(7) m3      : vec4<f32>,
  @location(8) pickData : vec4<u32>,
  @location(9) joints  : vec4<u32>,
  @location(10) weights : vec4<f32>,
  @location(11) b0     : vec4<f32>,
  @location(12) b1     : vec4<f32>,
  @location(13) b2     : vec4<f32>,
  @location(14) b3     : vec4<f32>,
) -> VSOut {
//#else
fn vs_main(
  @location(0) pos    : vec3<f32>,
  @location(1) color  : vec4<f32>,
  @location(2) normal : vec3<f32>,
  @location(3) uv     : vec2<f32>,
  @location(4) m0     : vec4<f32>,
  @location(5) m1     : vec4<f32>,
  @location(6) m2     : vec4<f32>,
  @location(7) m3     : vec4<f32>,
  @location(8) pickData : vec4<u32>,
) -> VSOut {
//#endif
//#if SKINNED
  let model = mat4x4<f32>(m0, m1, m2, m3);
  let bindPose = mat4x4<f32>(b0, b1, b2, b3);
  let skinnedLocal = bindPose * applySkinning(pos, joints, weights);
  let skinnedNormal = affineNormal(bindPose, applySkinningNormal(normal, joints, weights)).normal;
  let world = model * skinnedLocal;
  let affine = affineNormal(model, skinnedNormal);
  let worldNormal = affine.normal;
//#else
  let model = mat4x4<f32>(m0, m1, m2, m3);
  let world = model * vec4<f32>(pos, 1.0) + vec4<f32>(windOffset(model, pos, pickData.w), 0.0);
  let affine = affineNormal(model, normal);
  let worldNormal = affine.normal;
//#endif

  var out : VSOut;
  out.pos      = scene.viewProj * world;
  // mat4Perspective produces OpenGL clip depth (-w..w); WebGPU clips depth
  // outside 0..w, so remap z at this pass boundary (as shadow.wgsl does for
  // its own output). w is untouched, so the viewZ selection below is unaffected.
  out.pos.z    = (out.pos.z + out.pos.w) * 0.5;
  out.worldPos = world.xyz;
  out.worldNrm = worldNormal;
  out.color    = color;
  // Perspective clip W is view depth. The single-tap path still selects
  // cascades by radial distance, while PCF uses the browser's view depth. An
  // orthographic clip W is always one, so that camera keeps the radial distance.
  let toCam = world.xyz - scene.cameraPos.xyz;
  out.viewZ    = select(length(toCam), out.pos.w, scene.lightParams.z > 0.0 && scene.lightParams.w <= 0.0);
  out.uv       = uv;
  out.pickId   = pickData.x;
  out.instanceColor = unpackInstanceColor(pickData.yz);
  out.orientation = affine.orientation;
  out.glassScale = glassScale(model);
  return out;
}

// glassScale is how much a mesh lengthens the way of the light through its glass.
fn glassScale(model : mat4x4<f32>) -> f32 {
  let x = length(model[0].xyz);
  let y = length(model[1].xyz);
  let z = length(model[2].xyz);
  if (x + y + z < 0.00001) { return 1.0; }
  return max(pow(max(x * y * z, 1e-12), 1.0 / 3.0), 0.0001);
}

fn cascadeLightMatrix(idx : i32) -> mat4x4<f32> {
  if (idx == 0) { return scene.lightViewProj0; }
  if (idx == 1) { return scene.lightViewProj1; }
  return scene.lightViewProj2;
}

fn pickCascade(viewZ : f32) -> i32 {
  if (viewZ < scene.cascadeSplits.x) { return 0; }
  if (viewZ < scene.cascadeSplits.y) { return 1; }
  return 2;
}

fn sampleShadowCascade(worldPos : vec3<f32>, idx : i32) -> f32 {
  let lm  = cascadeLightMatrix(idx);
  let lightUV = lm * vec4<f32>(worldPos, 1.0);
  let proj = lightUV.xyz / lightUV.w;
  let uv   = vec2<f32>(proj.x * 0.5 + 0.5, 0.5 - proj.y * 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return 1.0;
  }
  let bias = 0.003 + 0.003 * f32(idx);
  // The cascade matrix uses -w..w clip depth. The shadow pass remaps it to
  // WebGPU's depth range before rasterization, so compare in that range.
  if (scene.lightParams.z > 0.0) {
    let depthRef = (proj.z - bias) * 0.5 + 0.5;
    let texel = 1.0 / vec2<f32>(textureDimensions(shadowMap));
    let a = vec2<f32>(0.85, 0.35) * texel;
    let b = vec2<f32>(-0.35, 0.85) * texel;
    return 0.25 * (textureSampleCompareLevel(shadowMap, shadowSampler, uv + a, idx, depthRef)
                 + textureSampleCompareLevel(shadowMap, shadowSampler, uv - a, idx, depthRef)
                 + textureSampleCompareLevel(shadowMap, shadowSampler, uv + b, idx, depthRef)
                 + textureSampleCompareLevel(shadowMap, shadowSampler, uv - b, idx, depthRef));
  }
  // Single-tap path keeps the preexisting bias application.
  let depthRef = proj.z * 0.5 + 0.5 - bias;
  return textureSampleCompareLevel(shadowMap, shadowSampler, uv, idx, depthRef);
}

fn sampleShadow(worldPos : vec3<f32>, viewZ : f32) -> f32 {
  let idx = pickCascade(viewZ);
  if (scene.lightParams.z <= 0.0) {
    return sampleShadowCascade(worldPos, idx);
  }
  if (viewZ >= scene.cascadeSplits.z) { return 1.0; }
  let far = scene.cascadeSplits[idx];
  var near = 0.0;
  if (idx > 0) { near = scene.cascadeSplits[idx - 1]; }
  let band = max((far - near) * 0.12, 0.0001);
  let t = clamp((viewZ - (far - band)) / band, 0.0, 1.0);
  let current = sampleShadowCascade(worldPos, idx);
  if (t <= 0.0) { return current; }
  if (idx == 2) { return mix(current, 1.0, t); }
  return mix(current, sampleShadowCascade(worldPos, idx + 1), t);
}

// The static shadow layer is array layer 3, after the three cascades. It is fitted to the static
// casters' bounding box instead of the camera, so it shades receivers the cascades never reach.
// A receiver outside the layer's light-space footprint is lit by it; a receiver behind its far
// plane clamps to depth 1, so only a texel a caster covers shades it. The result is the darker of
// this and the cascades' (see the call site).
fn sampleStaticShadow(worldPos : vec3<f32>) -> f32 {
  if (scene.staticParams.x < 0.5) {
    return 1.0;
  }
  let lightUV = scene.staticLightViewProj * vec4<f32>(worldPos, 1.0);
  let proj = lightUV.xyz / lightUV.w;
  let uv   = vec2<f32>(proj.x * 0.5 + 0.5, 0.5 - proj.y * 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return 1.0;
  }
  let depthRef = clamp(proj.z * 0.5 + 0.5, 0.0, 1.0) - scene.staticParams.y;
  return textureSampleCompareLevel(shadowMap, shadowSampler, uv, 3, depthRef);
}

struct LocalShadow {
  viewProj : mat4x4<f32>, // clip depth from -w to w
  params   : vec4<f32>,   // x = depth bias, y = softness, z = the size of a texel that the light asked for
};

const SHADOW_HARD = array<vec2<f32>, 4>(vec2<f32>(0.85, 0.35), vec2<f32>(-0.85, -0.35), vec2<f32>(-0.35, 0.85), vec2<f32>(0.35, -0.85));
const SHADOW_DISK = array<vec2<f32>, 8>(
  vec2<f32>(-0.94201624, -0.39906216), vec2<f32>(0.94558609, -0.76890725),
  vec2<f32>(-0.09418410, -0.92938870), vec2<f32>(0.34495938, 0.29387760),
  vec2<f32>(-0.91588581, 0.45771432), vec2<f32>(-0.81544232, -0.87912464),
  vec2<f32>(0.38277543, 0.27676845), vec2<f32>(0.97484398, 0.75648379),
);

// cubeFace picks the map of a point light: +X, -X, +Y, -Y, +Z, -Z.
fn cubeFace(d : vec3<f32>) -> u32 {
  let a = abs(d);
  if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, d.x >= 0.0); }
  if (a.y >= a.x && a.y >= a.z) { return select(3u, 2u, d.y >= 0.0); }
  return select(5u, 4u, d.z >= 0.0);
}

// sampleLocalShadow is the lit share of a light with maps of its own, by the
// formulas of the browser. A point light takes its bias as a part of the
// distance, because perspective depth crowds toward the far plane.
fn sampleLocalShadow(light : Light, worldPos : vec3<f32>) -> f32 {
  var index = u32(light.params.z) - 1u;
  var at = worldPos;
  let point = light.position.w == 2.0;
  if (point) {
    index = index + cubeFace(worldPos - light.position.xyz);
    at = mix(light.position.xyz, worldPos, 1.0 - localShadows[index].params.x);
  }
  let clip = localShadows[index].viewProj * vec4<f32>(at, 1.0);
  if (clip.w <= 0.0) { return 1.0; }
  let ndc = clip.xyz / clip.w;
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z < -1.0 || ndc.z > 1.0) { return 1.0; }
  let receiver = clamp(ndc.z * 0.5 + 0.5 - select(localShadows[index].params.x, 0.0, point), 0.0, 1.0);
  return localShadowTaps(uv, i32(index), receiver, localShadows[index].params.y, localShadows[index].params.z);
}

// localShadowTaps takes four taps one texel apart, or for a soft shadow eight
// over a width that grows with the distance from the caster.
fn localShadowTaps(uv : vec2<f32>, layer : i32, receiver : f32, softness : f32, texel : f32) -> f32 {
  var lit = 0.0;
  if (softness <= 0.0001) {
    for (var i = 0u; i < 4u; i = i + 1u) {
      lit = lit + textureSampleCompareLevel(localShadowMap, shadowSampler, uv + SHADOW_HARD[i] * texel, layer, receiver);
    }
    return lit * 0.25;
  }
  let size = vec2<f32>(textureDimensions(localShadowMap));
  let turn = fract(sin(dot(floor(uv / texel), vec2<f32>(12.9898, 78.233))) * 43758.5453) * 6.2831853;
  let rotation = mat2x2<f32>(cos(turn), sin(turn), -sin(turn), cos(turn));
  let search = max(1.0, softness * 32.0) * texel;
  var blockerSum = 0.0;
  var blockers = 0.0;
  for (var i = 0u; i < 8u; i = i + 1u) {
    let tap = clamp(uv + (rotation * SHADOW_DISK[i]) * search, vec2<f32>(0.0), vec2<f32>(1.0));
    let depth = textureLoad(localShadowMap, vec2<i32>(min(tap * size, size - vec2<f32>(1.0))), layer, 0);
    if (receiver > depth) {
      blockerSum = blockerSum + depth;
      blockers = blockers + 1.0;
    }
  }
  if (blockers < 0.5) { return 1.0; }
  let penumbra = (receiver - blockerSum / blockers) * softness;
  let radius = max(1.0, clamp(penumbra * 128.0, 1.0, softness * 96.0)) * texel;
  for (var i = 0u; i < 8u; i = i + 1u) {
    lit = lit + textureSampleCompareLevel(localShadowMap, shadowSampler, uv + (rotation * SHADOW_DISK[i]) * radius, layer, receiver);
  }
  return lit * 0.125;
}

// GGX / Trowbridge-Reitz normal distribution.
fn distributionGGX(NdotH : f32, roughness : f32) -> f32 {
  let a  = roughness * roughness;
  let a2 = a * a;
  let nh = clamp(NdotH, 0.0, 1.0);
  let d  = (1.0 - nh * nh) + nh * nh * a2;
  return a2 / (3.141592653589793 * d * d);
}

// Smith joint visibility approximation (Hammon 2017): cancels out the 4*NdotL*NdotV.
fn geometrySmith(NdotV : f32, NdotL : f32, roughness : f32) -> f32 {
  let a = roughness * roughness;
  let ggxV = NdotL * (NdotV * (1.0 - a) + a);
  let ggxL = NdotV * (NdotL * (1.0 - a) + a);
  return 0.5 / max(ggxV + ggxL, 1e-5);
}

fn fresnelSchlick(F0 : vec3<f32>, F90 : f32, VdotH : f32) -> vec3<f32> {
  let k = pow(clamp(1.0 - VdotH, 0.0, 1.0), 5.0);
  return F0 + (vec3<f32>(F90) - F0) * k;
}

// coatLobe is the highlight of the clear coat, a second GGX layer, before its
// Fresnel term. It follows the surface without the normal map.
fn coatLobe(N : vec3<f32>, V : vec3<f32>, L : vec3<f32>, H : vec3<f32>, NdotL : f32, coatRoughness : f32) -> f32 {
  let roughness = max(coatRoughness, 0.06);
  let a = roughness * roughness;
  let a2 = a * a;
  let nv = max(dot(N, V), 0.0);
  let nl = max(dot(N, L), 0.0);
  let lv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let ll = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  let visibility = 0.5 / max(lv + ll, 1e-5);
  var weight = 0.0;
  if (NdotL > 0.0001) { weight = min(nl / max(NdotL, 0.01), 4.0); }
  return distributionGGX(dot(N, H), roughness) * visibility * weight;
}

// filmSpectrum is the color of light whose two paths differ by pathNm nanometers
// (Belcour and Barla, "A Practical Extension to Microfacet Theory for the Modeling
// of Varying Iridescence", 2017). It fits the sensitivity of the eye with Gaussians.
fn filmSpectrum(pathNm : f32, shift : vec3<f32>) -> vec3<f32> {
  let phase = 2.0 * 3.141592653589793 * pathNm * 1.0e-9;
  let width = vec3<f32>(4.3278e+09, 9.3046e+09, 6.6121e+09);
  var xyz = vec3<f32>(5.4856e-13, 4.4201e-13, 5.2481e-13) * sqrt(2.0 * 3.141592653589793 * width)
    * cos(vec3<f32>(1.6810e+06, 1.7953e+06, 2.2084e+06) * phase + shift) * exp(-width * phase * phase);
  xyz.x += 9.7470e-14 * sqrt(2.0 * 3.141592653589793 * 4.5282e+09) * cos(2.2399e+06 * phase + shift.x) * exp(-4.5282e+09 * phase * phase);
  xyz = xyz / 1.0685e-7 * vec3<f32>(0.95047, 1.0, 1.08883);
  return vec3<f32>(
    dot(xyz, vec3<f32>(3.2404542, -1.5371385, -0.4985314)),
    dot(xyz, vec3<f32>(-0.9692660, 1.8760108, 0.0415560)),
    dot(xyz, vec3<f32>(0.0556434, -0.2040259, 1.0572252)));
}

// filmReflectance is F0 of a surface under a thin film, such as oil on water.
// Light that the film reflects interferes with light that the surface reflects.
fn filmReflectance(outsideIOR : f32, F0 : vec3<f32>, NdotV : f32, thickness : f32) -> vec3<f32> {
  let ior = material.film.x;
  let inside2 = 1.0 - (outsideIOR / ior) * (outsideIOR / ior) * max(1.0 - NdotV * NdotV, 0.0);
  if (inside2 <= 0.0) { return vec3<f32>(1.0); }
  let inside = sqrt(inside2);
  let r0 = (ior - outsideIOR) / (ior + outsideIOR);
  let top = r0 * r0 + (1.0 - r0 * r0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);
  let through = 1.0 - top;
  let s = sqrt(clamp(F0, vec3<f32>(0.0), vec3<f32>(0.9999)));
  let base = (vec3<f32>(1.0) + s) / (vec3<f32>(1.0) - s);
  let r1 = (base - vec3<f32>(ior)) / (base + vec3<f32>(ior));
  let bottom = fresnelSchlick(r1 * r1, 1.0, inside);
  // A wave turns over where it meets a denser medium.
  let pi = 3.141592653589793;
  let shift = vec3<f32>(select(pi, 0.0, ior < outsideIOR))
    + vec3<f32>(select(0.0, pi, base.r < ior), select(0.0, pi, base.g < ior), select(0.0, pi, base.b < ior));
  let path = 2.0 * ior * thickness * inside;
  let both = clamp(top * bottom, vec3<f32>(1e-5), vec3<f32>(0.9999));
  let below = through * through * bottom / (vec3<f32>(1.0) - both);
  let echo = (below - vec3<f32>(through)) * sqrt(both);
  let sum = vec3<f32>(top) + below + echo * 2.0 * filmSpectrum(path, shift)
    + echo * sqrt(both) * 2.0 * filmSpectrum(2.0 * path, 2.0 * shift);
  return clamp(sum, vec3<f32>(0.0), vec3<f32>(1.0));
}

// stretchedGGX is the highlight of a brushed surface, long across the grooves
// (Heitz, "Understanding the Masking-Shadowing Function", 2014). It holds the
// shadowing between the facets too. T points along the stretch.
fn stretchedGGX(N : vec3<f32>, V : vec3<f32>, L : vec3<f32>, H : vec3<f32>, T : vec3<f32>, roughness : f32, strength : f32) -> f32 {
  let B = cross(N, T);
  let a = roughness * roughness;
  let at = max(mix(a, 1.0, strength * strength), 0.0016);
  let ab = max(a, 0.0016);
  let q = vec3<f32>(dot(T, H) / at, dot(B, H) / ab, max(dot(N, H), 0.0));
  let q2 = max(dot(q, q), 1e-6);
  let nv = max(dot(N, V), 0.0001);
  let nl = max(dot(N, L), 0.0001);
  let lv = nl * length(vec3<f32>(at * dot(T, V), ab * dot(B, V), nv));
  let ll = nv * length(vec3<f32>(at * dot(T, L), ab * dot(B, L), nl));
  return 0.5 / (max(lv + ll, 0.00001) * 3.141592653589793 * at * ab * q2 * q2);
}

// stretchedNormal bends the normal for a mirrored image, which a brushed surface
// smears along its stretch.
fn stretchedNormal(N : vec3<f32>, V : vec3<f32>, T : vec3<f32>, roughness : f32, strength : f32) -> vec3<f32> {
  let B = cross(N, T);
  let across = cross(B, V);
  let bent = cross(across, B);
  if (dot(across, across) < 1e-6 || dot(bent, bent) < 1e-6) { return N; }
  return normalize(mix(N, normalize(bent), strength * clamp(1.0 - roughness, 0.0, 1.0)));
}

// fuzzLobe is the light that the fibers of a fabric throw back at a grazing
// angle (Estevez and Kulla, "Production Friendly Microfacet Sheen BRDF", 2017).
// towardView is fuzzLambda of NdotV.
fn fuzzLobe(NdotH : f32, NdotV : f32, NdotL : f32, towardView : f32, roughness : f32) -> f32 {
  let alpha = roughness * roughness;
  let sin2h = max(1.0 - NdotH * NdotH, 0.0078125);
  let D = (2.0 + 1.0 / alpha) * pow(sin2h, 0.5 / alpha) / 6.283185307179586;
  let nv = max(NdotV, 0.0001);
  let nl = max(NdotL, 0.0001);
  return D / ((1.0 + towardView + fuzzLambda(nl, alpha)) * max(4.0 * nv * nl, 0.0001));
}

fn fuzzLambda(x : f32, alpha : f32) -> f32 {
  if (x < 0.5) { return exp(fuzzCurve(x, alpha)); }
  return exp(2.0 * fuzzCurve(0.5, alpha) - fuzzCurve(1.0 - x, alpha));
}

fn fuzzCurve(x : f32, alpha : f32) -> f32 {
  let w = (1.0 - alpha) * (1.0 - alpha);
  let a = mix(21.5473, 25.3245, w);
  let b = mix(3.82987, 3.32435, w);
  let c = mix(0.19823, 0.16801, w);
  let d = mix(-1.97760, -1.27393, w);
  let e = mix(-4.32054, -4.85967, w);
  return a / (1.0 + b * pow(max(x, 0.0001), c)) + d * x + e;
}

// fuzzAlbedo is the share of the light that the fibers throw back in all.
fn fuzzAlbedo(cosine : f32, roughness : f32) -> f32 {
  let low = mix(0.008, 0.32, roughness * roughness);
  let high = mix(0.92, 0.56, sqrt(roughness));
  let away = 1.0 - clamp(cosine, 0.0, 1.0);
  return clamp(low + (high - low) * pow(away, mix(5.0, 1.6, roughness)), 0.0, 1.0);
}

// fuzzSurroundings is the light around that the fibers throw back.
fn fuzzSurroundings(N : vec3<f32>) -> vec3<f32> {
  if (scene.envParams.w > 0.0) { return samplePanorama(N, scene.envParams.w - 1.0) * scene.envParams.x; }
  if (scene.envParams.w < 0.0) {
    return textureSampleLevel(irradianceTexture, envCubeSampler, rotateEnvY(N, scene.envParams.y), 0, 0.0).rgb * scene.envParams.x;
  }
  return textureSampleLevel(envCubeTexture, envCubeSampler, rotateEnvY(N, scene.envParams.y), 0, 0.0).rgb * scene.envParams.x * scene.envParams.z;
}

// coatReflection is the environment that the clear coat mirrors.
fn coatReflection(direction : vec3<f32>, coatRoughness : f32) -> vec3<f32> {
  if (scene.envParams.w > 0.0) { return samplePanorama(direction, coatRoughness * (scene.envParams.w - 1.0)) * scene.envParams.x; }
  let level = coatRoughness * max(-scene.envParams.w - 1.0, 0.0);
  let light = textureSampleLevel(envCubeTexture, envCubeSampler, rotateEnvY(direction, scene.envParams.y), 0, level).rgb * scene.envParams.x;
  if (scene.envParams.w < 0.0) { return light; }
  return light * scene.envParams.z;
}

// surroundings is the light from one direction without the meshes of the scene.
fn surroundings(direction : vec3<f32>, roughness : f32) -> vec3<f32> {
  return ambientAround(direction.y) + coatReflection(direction, roughness);
}

// ambientAround sums the ambient light, the sky and the ground on a direction with
// this height.
fn ambientAround(up : f32) -> vec3<f32> {
  let hemi = clamp(up * 0.5 + 0.5, 0.0, 1.0);
  return scene.ambientColor.rgb * scene.ambientColor.a
       + scene.skyColor.rgb * hemi
       + scene.groundColor.rgb * (1.0 - hemi);
}

// behindGlass is the light that enters a glass body at the far end of a bent ray:
// the opaque scene, or the surroundings where the ray leaves the picture.
fn behindGlass(position : vec3<f32>, ray : vec3<f32>, roughness : f32, path : f32) -> vec3<f32> {
  if (dot(ray, ray) < 0.0001) { return vec3<f32>(0.0); }
  let light = surroundings(ray, roughness);
  let exit = scene.viewProj * vec4<f32>(position + ray * path, 1.0);
  if (scene.lightDir.w <= 0.0 || exit.w <= 0.0 || exit.z < -exit.w) { return light; }
  let uv = exit.xy / exit.w * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  let edge = min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y));
  let shown = textureSampleLevel(behindTexture, behindSampler, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), roughness * (scene.lightDir.w - 1.0)).rgb;
  return mix(light, shown, smoothstep(0.0, 0.025, edge));
}

// throughGlass bends the view ray and colors the light on its way through the body.
fn throughGlass(position : vec3<f32>, N : vec3<f32>, V : vec3<f32>, roughness : f32, path : f32) -> vec3<f32> {
  let ior = material.glass.y;
  if (ior == 0.0) { return vec3<f32>(0.0); }
  var light = behindGlass(position, refract(-V, N, 1.0 / ior), roughness, path);
  if (material.glass.w > 0.0001) {
    let spread = (ior - 1.0) * 0.025 * material.glass.w;
    light.r = behindGlass(position, refract(-V, N, 1.0 / max(1.0, ior - spread)), roughness, path).r;
    light.b = behindGlass(position, refract(-V, N, 1.0 / (ior + spread)), roughness, path).b;
  }
  if (path > 0.0 && material.glass.z > 0.0) {
    light = light * pow(material.glassColor.rgb, vec3<f32>(path * material.glass.z));
  }
  return light;
}

// fresnelRoughness is the Fresnel term of light from all around.
fn fresnelRoughness(NdotV : f32, F0 : vec3<f32>, F90 : f32, roughness : f32) -> vec3<f32> {
  return F0 + (max(vec3<f32>((1.0 - roughness) * F90), F0) - F0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);
}

// specularRoughness widens the highlight where the normal turns fast from pixel
// to pixel, or polished edges flicker.
fn specularRoughness(n : vec3<f32>, roughness : f32) -> f32 {
  let dx = dpdx(n);
  let dy = dpdy(n);
  let kernel = min(2.0 * material.specularAA.x * (dot(dx, dx) + dot(dy, dy)), material.specularAA.y);
  if (kernel <= 0.0) { return roughness; }
  return sqrt(sqrt(min(roughness * roughness * roughness * roughness + kernel, 1.0)));
}

// approximateDFG fits the split-sum BRDF table: x scales F0 and y scales F90.
fn approximateDFG(NdotV : f32, roughness : f32) -> vec2<f32> {
  let r = roughness * vec4<f32>(-1.0, -0.0275, -0.572, 0.022) + vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * NdotV)) * r.x + r.y;
  return vec2<f32>(-1.04, 1.04) * a004 + r.zw;
}

// probeDiffuse is the light of the probes and harmonics on a surface.
fn probeDiffuse(N : vec3<f32>) -> vec3<f32> {
  let linearSH = vec4<f32>(N, 1.0);
  let quadraticSH = N.xyzz * N.yzzx;
  return max(vec3<f32>(0.0), vec3<f32>(dot(scene.probeSH[0], linearSH), dot(scene.probeSH[1], linearSH), dot(scene.probeSH[2], linearSH))
    + vec3<f32>(dot(scene.probeSH[3], quadraticSH), dot(scene.probeSH[4], quadraticSH), dot(scene.probeSH[5], quadraticSH))
    + scene.probeSH[6].rgb * (N.x * N.x - N.y * N.y));
}

// bakedDFG reads the BRDF table at texel centers, because panoramaSampler wraps.
fn bakedDFG(NdotV : f32, roughness : f32) -> vec2<f32> {
  let edge = 0.5 / vec2<f32>(textureDimensions(panoramaTexture));
  return textureSampleLevel(panoramaTexture, panoramaSampler, clamp(vec2<f32>(NdotV, roughness), edge, vec2<f32>(1.0) - edge), 0.0).rg;
}

// multiscatter is the light that bounces between the facets of a rough surface,
// after Fdez-Aguera 2019.
fn multiscatter(single : vec3<f32>, F0 : vec3<f32>, dfg : vec2<f32>) -> vec3<f32> {
  let lost = 1.0 - dfg.x - dfg.y;
  let average = F0 + (vec3<f32>(1.0) - F0) / 21.0;
  return lost * single * average / (vec3<f32>(1.0) - lost * average);
}

// bakedLight is the split-sum light of the baked radiance and irradiance cubes.
fn bakedLight(N : vec3<f32>, mirrored : vec3<f32>, baseColor : vec3<f32>, metalness : f32, roughness : f32,
    F0 : vec3<f32>, F90 : f32, specF0 : vec3<f32>, specF90 : f32, dfg : vec2<f32>) -> vec3<f32> {
  let maxLod = -scene.envParams.w - 1.0;
  let irradiance = textureSampleLevel(irradianceTexture, envCubeSampler, rotateEnvY(N, scene.envParams.y), 0, 0.0).rgb;
  let radiance = textureSampleLevel(envCubeTexture, envCubeSampler, rotateEnvY(mirrored, scene.envParams.y), 0, roughness * maxLod).rgb;
  return splitSum(irradiance, radiance, baseColor, metalness, F0, F90, specF0, specF90, dfg) * scene.envParams.x;
}

// insideBox is the distance to the nearest side of a box, negative outside.
fn insideBox(P : vec3<f32>, low : vec3<f32>, high : vec3<f32>) -> f32 {
  let margin = min(P - low, high - P);
  return min(margin.x, min(margin.y, margin.z));
}

// wallDistance is how far a ray goes along one axis to the wall of the box ahead.
fn wallDistance(start : f32, ray : f32, low : f32, high : f32) -> f32 {
  if (abs(ray) < 0.000001) { return 1.0e20; }
  if (ray > 0.0) { return (high - start) / ray; }
  return (low - start) / ray;
}

// probeRay turns a ray that leaves P toward the point that it hits on the walls, as
// seen from where the probe was captured. Outside of the walls the ray stays.
fn probeRay(P : vec3<f32>, ray : vec3<f32>, probe : ProbeVolume) -> vec3<f32> {
  let low = probe.projectionMinCube.xyz;
  let high = probe.projectionMax.xyz;
  let edge = insideBox(P, low, high);
  if (edge <= 0.0) { return ray; }
  let reach = min(wallDistance(P.x, ray.x, low.x, high.x), min(wallDistance(P.y, ray.y, low.y, high.y), wallDistance(P.z, ray.z, low.z, high.z)));
  let hit = P + reach * ray - probe.positionMaxLod.xyz;
  let turned = hit * inverseSqrt(max(dot(hit, hit), 1.0e-12));
  return mix(ray, turned, smoothstep(0.0, probe.influenceMinFade.w, edge));
}

// splitSum is the light from all around on a surface, from what a diffuse and a
// mirroring surface get and an entry of the BRDF table.
fn splitSum(irradiance : vec3<f32>, radiance : vec3<f32>, baseColor : vec3<f32>, metalness : f32,
    F0 : vec3<f32>, F90 : f32, specF0 : vec3<f32>, specF90 : f32, dfg : vec2<f32>) -> vec3<f32> {
  let single = F0 * dfg.x + vec3<f32>(F90 * dfg.y);
  let dielectric = specF0 * dfg.x + vec3<f32>(specF90 * dfg.y);
  let reflected = dielectric + multiscatter(dielectric, specF0, dfg);
  let kD = (1.0 - max(reflected.x, max(reflected.y, reflected.z))) * (1.0 - metalness);
  let specular = radiance * single + irradiance * multiscatter(single, F0, dfg);
  return irradiance * baseColor * kD + specular;
}

// probeDFG reads the BRDF table of the probes. A scene with a panorama has no place
// for one, so there it is the fit.
fn probeDFG(NdotV : f32, roughness : f32) -> vec2<f32> {
  if (scene.probeInfo.y > 0.0) { return bakedDFG(NdotV, roughness); }
  return approximateDFG(NdotV, roughness);
}

// probeLight blends the light of the environment probes over the light from around.
// Where the boxes of two probes overlap, they share the surface.
fn probeLight(around : vec3<f32>, P : vec3<f32>, N : vec3<f32>, V : vec3<f32>, NdotV : f32, baseColor : vec3<f32>, metalness : f32, roughness : f32,
    F0 : vec3<f32>, F90 : f32, specF0 : vec3<f32>, specF90 : f32, coat : f32, coatRoughness : f32, ao : f32) -> vec3<f32> {
  var covered = 0.0;
  var irradiance = vec3<f32>(0.0);
  var radiance = vec3<f32>(0.0);
  var coatRadiance = vec3<f32>(0.0);
  let mirrored = reflect(-V, N);
  for (var i = 0; i < i32(scene.probeInfo.x); i = i + 1) {
    let probe = scene.probeVolumes[i];
    let edge = insideBox(P, probe.influenceMinFade.xyz, probe.influenceMaxIntensity.xyz);
    if (edge <= 0.0) { continue; }
    let weight = smoothstep(0.0, probe.influenceMinFade.w, edge);
    let strength = weight * probe.influenceMaxIntensity.w;
    let cube = i32(probe.projectionMinCube.w);
    let ray = probeRay(P, mirrored, probe);
    covered = covered + weight;
    irradiance = irradiance + textureSampleLevel(irradianceTexture, envCubeSampler, N, cube, 0.0).rgb * strength;
    radiance = radiance + textureSampleLevel(envCubeTexture, envCubeSampler, ray, cube, roughness * probe.positionMaxLod.w).rgb * strength;
    if (coat > 0.0) {
      coatRadiance = coatRadiance + textureSampleLevel(envCubeTexture, envCubeSampler, ray, cube, coatRoughness * probe.positionMaxLod.w).rgb * strength;
    }
  }
  if (covered <= 0.0) { return around; }
  var light = splitSum(irradiance, radiance, baseColor, metalness, F0, F90, specF0, specF90, probeDFG(NdotV, roughness));
  if (coat > 0.0) {
    let coatDFG = probeDFG(NdotV, coatRoughness);
    light = mix(light, coatRadiance, (0.04 * coatDFG.x + coatDFG.y) * coat);
  }
  return around * max(1.0 - covered, 0.0) + light * ao / max(covered, 1.0);
}

// LightSpan is a range of slots in lightLists, or of lights when listed is false.
struct LightSpan {
  start  : u32,
  end    : u32,
  listed : bool,
};

// lightsAround finds the list of the cell that holds a pixel. Its header holds the
// columns, the rows, the size of a cell in pixels, 1 for an orthographic camera, the
// slices, the near plane, and how many slices a unit of depth or a doubling takes.
fn lightsAround(pixel : vec2<f32>, worldPos : vec3<f32>, lightCount : u32) -> LightSpan {
  if (!USES_CLUSTERS || dot(scene.clusterView.xyz, scene.clusterView.xyz) == 0.0) { return LightSpan(0u, lightCount, false); }
  let near = bitcast<f32>(lightLists[5]);
  let depth = max(dot(scene.clusterView.xyz, worldPos) + scene.clusterView.w, near);
  var slice = depth - near;
  if (lightLists[3] == 0u) { slice = log2(depth / near); }
  let z = min(u32(slice * bitcast<f32>(lightLists[6])), lightLists[4] - 1u);
  let x = min(u32(pixel.x) / lightLists[2], lightLists[0] - 1u);
  let y = min(u32(pixel.y) / lightLists[2], lightLists[1] - 1u);
  let list = lightLists[8u + (z * lightLists[1] + y) * lightLists[0] + x];
  let start = list & 0xfffffu;
  return LightSpan(start, start + (list >> 20u), true);
}

// Point light distance falloff: the inverse power of the decay. A light with a
// range fades that out to nothing at the range, with the window three.js uses.
// Both browser renderers carry this expression unchanged.
fn pointLightAttenuation(dist : f32, range : f32, decay : f32) -> f32 {
  if (range > 0.0) {
    let ratio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);
    return ratio * ratio / max(pow(dist, decay), 0.0001);
  }
  return 1.0 / max(pow(dist, decay), 0.0001);
}

// Rect-area lights: a rectangle that shines from one side. The light on the
// surface is the integral over the four edges of the rectangle, seen from the
// surface. For a highlight, a table turns the GGX lobe into that same integral
// (Heitz et al., "Real-Time Polygonal-Light Shading with Linearly Transformed
// Cosines", SIGGRAPH 2016). The functions follow the browser's WGSL_BRDF code.
fn ltcEdgeVectorFormFactor(v1 : vec3<f32>, v2 : vec3<f32>) -> vec3<f32> {
  let x = dot(v1, v2);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  var thetaSinTheta = a / b;
  if (x <= 0.0) { thetaSinTheta = 0.5 * inverseSqrt(max(1.0 - x * x, 0.0000001)) - thetaSinTheta; }
  return cross(v2, v1) * thetaSinTheta;
}

// rectFormFactor takes the center and the half edges of the light in a space
// where the surface is at zero and its normal is +Z.
fn rectFormFactor(center : vec3<f32>, halfWidth : vec3<f32>, halfHeight : vec3<f32>) -> f32 {
  let c0 = normalize(center + halfWidth - halfHeight);
  let c1 = normalize(center - halfWidth - halfHeight);
  let c2 = normalize(center - halfWidth + halfHeight);
  let c3 = normalize(center + halfWidth + halfHeight);
  let edges = ltcEdgeVectorFormFactor(c0, c1) + ltcEdgeVectorFormFactor(c1, c2)
    + ltcEdgeVectorFormFactor(c2, c3) + ltcEdgeVectorFormFactor(c3, c0);
  let l = length(edges);
  return max((l * l + edges.z) / (l + 1.0), 0.0);
}

// RectLTCFit is one entry of the table: four terms of the inverse matrix, and
// the weights of F0 and F90.
struct RectLTCFit {
  inverse   : vec4<f32>,
  amplitude : vec4<f32>,
};

fn rectLTCMix(a : RectLTCFit, b : RectLTCFit, t : f32) -> RectLTCFit {
  return RectLTCFit(mix(a.inverse, b.inverse, t), mix(a.amplitude, b.amplitude, t));
}

fn rectLTCFit(NdotV : f32, roughness : f32) -> RectLTCFit {
  let uv = vec2<f32>(sqrt(1.0 - clamp(NdotV, 0.001, 1.0)), clamp(roughness, 0.02, 1.0)) * 63.0;
  let p = min(vec2<u32>(uv), vec2<u32>(62u));
  let f = uv - vec2<f32>(p);
  let i = p.y * 64u + p.x;
  let low = rectLTCMix(rectLTCTable[i], rectLTCTable[i + 1u], f.x);
  let high = rectLTCMix(rectLTCTable[i + 64u], rectLTCTable[i + 65u], f.x);
  return rectLTCMix(low, high, f.y);
}

// rectAreaFade applies range and decay by the distance to the center. A decay of
// 2 is the falloff of the rectangle itself, and a range of 0 is no limit.
fn rectAreaFade(dist : f32, range : f32, decay : f32) -> f32 {
  var fade = pow(max(dist, 1.0), 2.0 - decay);
  if (range > 0.0) {
    let ratio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);
    fade = fade * ratio * ratio;
  }
  return fade;
}

// receivesShadow is false on a mesh that asks to stay out of every shadow.
fn receivesShadow() -> bool {
  return (u32(material.physicalParams2.w) & LOOK_NO_SHADOW) == 0u;
}

// behind is the color of a thin surface under light from its other side.
fn rectAreaLightRadiance(light : Light, P : vec3<f32>, N : vec3<f32>, V : vec3<f32>, albedo : vec3<f32>, behind : vec3<f32>,
    roughness : f32, metalness : f32, F0 : vec3<f32>, F90 : f32, NdotV : f32) -> vec3<f32> {
  let center = light.position.xyz - P;
  let halfWidth = light.areaHalfWidth.xyz;
  var halfHeight = light.areaHalfHeight.xyz;
  // Shapes: 0 shines from one side, 1 from both, 2 is a tube, which lights a
  // point as the strip that faces it.
  let shape = light.params.w;
  if (shape == 2.0) {
    let across = cross(halfWidth, center);
    if (dot(across, across) <= 1e-10 * dot(halfWidth, halfWidth)) { return vec3<f32>(0.0); }
    halfHeight = normalize(across) * light.areaHalfHeight.x;
  }
  if (dot(cross(halfWidth, halfHeight), center) < 0.0) {
    // Behind a light with one side there is none.
    if (shape == 0.0) { return vec3<f32>(0.0); }
    halfHeight = -halfHeight;
  }
  var tangent = V - N * dot(N, V);
  if (dot(tangent, tangent) < 1e-8) {
    var other = vec3<f32>(0.0, 0.0, 1.0);
    if (abs(N.z) > 0.999) { other = vec3<f32>(1.0, 0.0, 0.0); }
    tangent = cross(other, N);
  }
  tangent = normalize(tangent);
  let basis = transpose(mat3x3<f32>(tangent, cross(N, tangent), N));
  let formFactor = rectFormFactor(basis * center, basis * halfWidth, basis * halfHeight);
  var through = vec3<f32>(0.0);
  if (max(behind.r, max(behind.g, behind.b)) > 0.0) {
    // The same rectangle, seen from the other side.
    let turned = transpose(mat3x3<f32>(tangent, cross(tangent, N), -N));
    through = behind * rectFormFactor(turned * center, turned * halfWidth, turned * halfHeight);
  }
  if (formFactor <= 0.0 && through.r + through.g + through.b <= 0.0) { return vec3<f32>(0.0); }
  let fit = rectLTCFit(NdotV, roughness);
  let k = fit.inverse;
  let lobe = mat3x3<f32>(vec3<f32>(k.x, 0.0, k.w), vec3<f32>(0.0, k.z, 0.0), vec3<f32>(k.y, 0.0, 1.0)) * basis;
  var highlight = vec3<f32>(0.0);
  if (formFactor > 0.0) {
    highlight = (F0 * fit.amplitude.x + (vec3<f32>(F90) - F0) * fit.amplitude.y)
      * rectFormFactor(lobe * center, lobe * halfWidth, lobe * halfHeight);
  }
  var shadow = 1.0;
  if (light.params.z > 0.0 && receivesShadow()) { shadow = sampleLocalShadow(light, P); }
  return light.color.rgb * light.direction.w * shadow * rectAreaFade(length(center), light.color.a, light.params.x)
    * (albedo * (1.0 - metalness) * formFactor + highlight + through);
}

// Spot cone falloff. L points from the surface toward the light, and spotDir is
// the direction the light shines. The penumbra narrows the inner cone, so a
// penumbra of zero gives a hard edge and a penumbra of one fades from the axis.
fn spotConeAttenuation(L : vec3<f32>, spotDir : vec3<f32>, angle : f32, penumbra : f32) -> f32 {
  let cosAngle = dot(L, -normalize(spotDir));
  let outerCos = cos(angle);
  let innerCos = cos(angle * (1.0 - penumbra));
  return clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0);
}

fn rotateEnvY(v : vec3<f32>, radians : f32) -> vec3<f32> {
  let c = cos(radians);
  let s = sin(radians);
  return vec3<f32>(
    v.x * c + v.z * s,
    v.y,
    -v.x * s + v.z * c,
  );
}

// samplePanorama reads the equirectangular environment image along dir.
fn samplePanorama(dir : vec3<f32>, lod : f32) -> vec3<f32> {
  let d = normalize(rotateEnvY(dir, scene.envParams.y));
  let uv = vec2<f32>(atan2(d.z, d.x) / 6.283185307179586 + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.141592653589793);
  return textureSampleLevel(panoramaTexture, panoramaSampler, uv, lod).rgb;
}

// panoramaLight lights a surface from the environment image as both browser
// renderers do: the smallest mip level is the diffuse light, and roughness picks
// the level of the reflection. The image replaces the ambient, sky and ground
// colors, which the renderer sets to zero.
fn panoramaLight(N : vec3<f32>, mirrored : vec3<f32>, NdotV : f32, baseColor : vec3<f32>, behind : vec3<f32>, metalness : f32, roughness : f32,
                 F0 : vec3<f32>, F90 : f32, specF0 : vec3<f32>, specF90 : f32) -> vec3<f32> {
  let maxLod = scene.envParams.w - 1.0;
  let F = fresnelRoughness(NdotV, F0, F90, roughness);
  let Fdiel = fresnelRoughness(NdotV, specF0, specF90, roughness);
  let kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);
  var diffuse = kD * baseColor * samplePanorama(N, maxLod);
  if (max(behind.r, max(behind.g, behind.b)) > 0.0) { diffuse = diffuse + kD * behind * samplePanorama(-N, maxLod); }
  let specular = samplePanorama(mirrored, roughness * maxLod) * F * (1.0 - roughness * 0.65);
  return (diffuse + specular) * scene.envParams.x;
}

// These bits are shared with render/internal/litmaps. A packed surface
// replaces the roughness texture and needs only one ORM fetch.
const MAP_ORM = 1u;
const MAP_AO = 2u;
const MAP_HEIGHT = 4u;
const MAP_SPEC_INTENSITY = 8u;
const MAP_SPEC_COLOR = 16u;
const MAP_SHARED_SPEC = 32u;

fn gosxDepthAt(uv: vec2f, dx: vec2f, dy: vec2f, source: u32) -> f32 {
    if (source == MAP_HEIGHT) { return 1.0 - textureSampleGrad(heightMapTex, baseColorSampler, uv, dx, dy).r; }
    return 1.0 - textureSampleGrad(roughnessMapTex, baseColorSampler, uv, dx, dy).a;
}
fn gosxParallax(uv: vec2f, dx: vec2f, dy: vec2f, view: vec3f, source: u32, scale: f32) -> vec3f {
    if (view.z <= 0.0) { return vec3f(uv, 0.0); }
    let layers = ceil(mix(28.0, 8.0, min(view.z, 1.0)));
    let step = vec3f(-view.xy * (scale / max(view.z, 0.15)), 1.0) / layers;
    var pos = vec3f(uv, 0.0);
    var gap = gosxDepthAt(uv, dx, dy, source);
    for (var i = 0; i < 28 && gap > 0.0; i++) {
        let last = gap;
        pos += step;
        gap = gosxDepthAt(pos.xy, dx, dy, source) - pos.z;
        if (gap <= 0.0) { return pos + step * (gap / max(last - gap, 1e-6)); }
    }
    return pos;
}
fn gosxReliefShadow(hit: vec3f, dx: vec2f, dy: vec2f, light: vec3f, source: u32, scale: f32) -> f32 {
    if (hit.z < 0.02 || light.z <= 0.0) { return 1.0; }
    let step = vec3f(light.xy * (scale / max(light.z, 0.15)), -1.0) * (hit.z / 6.0);
    var visible = 1.0;
    for (var i = 1; i < 6; i++) {
        let ray = hit + f32(i) * step;
        let above = ray.z - gosxDepthAt(ray.xy, dx, dy, source);
        visible = min(visible, 1.0 - smoothstep(0.025, 0.12, above));
        if (visible <= 0.0) { break; }
    }
    return visible;
}

// Use the original texture derivatives for the frame and the ray footprint.
// The sign of dP/dv preserves mirrored UV islands on either screen axis.
fn surfaceFrame(n: vec3f, q1: vec3f, q2: vec3f, dx: vec2f, dy: vec2f) -> mat3x3f {
  let det = dx.x * dy.y - dy.x * dx.y;
  let empty = mat3x3f(vec3f(0.0), vec3f(0.0), n);
  if (abs(det) < 1e-12) { return empty; }
  let raw = (q1 * dy.y - q2 * dx.y) / det;
  let tangent = raw - n * dot(n, raw);
  if (dot(tangent, tangent) < 1e-12) { return empty; }
  let t = normalize(tangent);
  let b = normalize(cross(n, t));
  let dv = (q2 * dx.x - q1 * dy.x) / det;
  return mat3x3f(t, b * select(-1.0, 1.0, dot(b, dv) >= 0.0), n);
}

// Flags in Material.physicalParams2.w.
const LOOK_BLENDED : u32 = 1u;
const LOOK_UNLIT : u32 = 2u;
const LOOK_ADDITIVE : u32 = 4u;
const LOOK_DOUBLE_SIDED : u32 = 8u;
const LOOK_NO_SHADOW : u32 = 16u;

// encodeDisplay applies the sRGB transfer when the renderer decoded the authored
// colors.
fn encodeDisplay(color : vec3<f32>) -> vec3<f32> {
  let c = max(color, vec3<f32>(0.0));
  // One channel at a time: Direct3D 12's HLSL has no select for a vector condition.
  let encoded = vec3<f32>(encodeChannel(c.r), encodeChannel(c.g), encodeChannel(c.b));
  return select(c, encoded, scene.displayParams.z > 0.5);
}

fn encodeChannel(c : f32) -> f32 {
  return select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
}

// toDisplay turns light into screen color. Without post effects the browser does
// this in the material shader too, so see-through surfaces blend screen colors.
// With post effects the present pass does it, and the light passes unchanged.
fn toDisplay(light : vec3<f32>) -> vec3<f32> {
  let curve = i32(scene.displayParams.x);
  if (curve == 0) { return light; }
  let x = max(light * scene.displayParams.y, vec3<f32>(0.0));
  if (curve == 4) {
    // The filmic curve holds the display encoding.
    let c = max(x - 0.004, vec3<f32>(0.0));
    return clamp((c * (6.2 * c + 0.5)) / (c * (6.2 * c + 1.7) + 0.06), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  var y = x;
  if (curve == 2) {
    y = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
  } else if (curve == 3) {
    y = x / (1.0 + x);
  }
  return encodeDisplay(clamp(y, vec3<f32>(0.0), vec3<f32>(1.0)));
}

// The scene is drawn into half floats, which end at 65504. More would become
// infinite, and effects turn that into black.
const MAX_LIGHT = 65000.0;

// finish turns a shaded color into the fragment output. A blended pipeline adds
// premultiplied color, so an additive material hides nothing behind it.
fn finish(shaded : vec3<f32>, opacity : f32, look : u32, pickId : u32) -> FSOut {
  let color = min(shaded, vec3<f32>(MAX_LIGHT));
  var out : FSOut;
  out.color = vec4<f32>(color, 1.0);
  if ((look & LOOK_BLENDED) != 0u) {
    let a = clamp(opacity, 0.0, 1.0);
    out.color = vec4<f32>(color * a, select(a, 0.0, (look & LOOK_ADDITIVE) != 0u));
  }
  out.pickId = pickId;
  return out;
}

// The normal in world space and the roughness that the last shaded surface had,
// both from 0 to 1. Screen effects read them from the target of fs_normals.
var<private> shadedNormalRoughness : vec4<f32>;

@fragment
fn fs_main(in : VSOut, @builtin(front_facing) frontFacing : bool) -> FSOut {
  return shadeSurface(in, frontFacing);
}

@fragment
fn fs_normals(in : VSOut, @builtin(front_facing) frontFacing : bool) -> @location(0) vec4<f32> {
  let shaded = shadeSurface(in, frontFacing);
  return shadedNormalRoughness;
}

// fs_subsurface writes how strongly light spreads under the surface.
@fragment
fn fs_subsurface(in : VSOut, @builtin(front_facing) frontFacing : bool) -> @location(0) vec4<f32> {
  let shaded = shadeSurface(in, frontFacing);
  let packed = u32(material.physicalParams2.w);
  if ((packed & LOOK_UNLIT) != 0u) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  return vec4<f32>(f32(packed >> 8u) / 255.0, 0.0, 0.0, 1.0);
}

fn shadeSurface(vertexIn : VSOut, frontFacing : bool) -> FSOut {
  var in = vertexIn;
  let look = u32(material.physicalParams2.w);
  // Only a double-sided material shows its back faces, as in the browser.
  let backSide = frontFacing != (in.orientation > 0.0);
  if (backSide && (look & LOOK_DOUBLE_SIDED) == 0u) { discard; }
  let geomN = normalize(in.worldNrm);
  let V = normalize(scene.cameraPos.xyz - in.worldPos);
  let mapFlags = u32(material.textureParams2.z);
  let scale = material.textureParams2.w;
  let source = mapFlags & MAP_HEIGHT;
  let uvDx = dpdx(in.uv);
  let uvDy = dpdy(in.uv);
  var basis: mat3x3f;
  var hit = vec3f(in.uv, 0.0);
  var N = geomN;
  var stretch = clamp(abs(material.physicalParams2.x), 0.0, 1.0);
  let coatBumps = hasLayerMap(MAPPED_COAT_NORMAL);
  if (scale > 0.0 || material.textureParams.y > 0.5 || stretch > 0.0 || coatBumps) {
    basis = surfaceFrame(geomN, dpdx(in.worldPos), dpdy(in.worldPos), uvDx, uvDy);
    let valid = dot(basis[0], basis[0]) > 0.5;
    if (USES_RELIEF && scale > 0.0 && valid) {
      hit = gosxParallax(in.uv, uvDx, uvDy, transpose(basis) * V, source, scale);
      in.uv = hit.xy;
    }
    if (material.textureParams.y > 0.5) {
      var mapped = textureSampleGrad(normalMapTexture, normalMapSampler, in.uv, uvDx, uvDy).xyz * 2.0 - vec3f(1.0);
      mapped = vec3f(mapped.xy * material.emissive.w, mapped.z);
      // On a back face the browser keeps the tangent and turns the other two axes.
      if (backSide) { mapped.x = -mapped.x; }
      if (valid && dot(mapped, mapped) > 1e-12) { N = normalize(basis * mapped); }
    }
  }
  if (backSide) { N = -N; }
  var reliefPending = hit.z > 0.0;
  // scene.lightDir still carries the primary directional light. The cascade fit
  // uses it, and the image-based terms at the end of this function take their
  // Fresnel from it. The light loop below shades every light from the light
  // array instead, and declares its own copy of each term.
  let L = normalize(-scene.lightDir.xyz);
  let H = normalize(V + L);

  let NdotV = max(dot(N, V), 1e-4);
  let VdotH = max(dot(V, H), 0.0);

  // Material resolution: vertex color acts as baseColor when the material
  // flags it (useVertexColor = 1). A per-material baseColor texture (white
  // 1×1 fallback when none specified) modulates the resolved baseColor so
  // textures tint rather than replace.
  let useVertex = step(0.5, material.pbrParams.w);
  var solid = mix(material.baseColor.rgb, in.color.rgb, useVertex);
  var vertexAlpha = 1.0;
  if (in.color.a > -0.5) {
    if (useVertex < 0.5) { solid = solid * in.color.rgb; }
    vertexAlpha = in.color.a;
  }
  let sampled = textureSample(baseColorTexture, baseColorSampler, in.uv);
  let instanceAlpha = clamp(in.instanceColor.a * vertexAlpha, 0.0, 1.0);
  if (sampled.a * material.baseColor.a * instanceAlpha < material.textureParams2.y) { discard; }
  let baseColor = solid * sampled.rgb * in.instanceColor.rgb;
  let opacity = material.baseColor.a * instanceAlpha;

  // Emissive maps replace the shaded base color rather than tinting it. An
  // authored emissive color replaces it too, and tints the map.
  var hasEmissiveMap = step(0.5, material.textureParams2.x);
  var emissiveSample = vec3f(1.0);
  if (hasEmissiveMap > 0.0) {
    emissiveSample = textureSample(emissiveMapTex, baseColorSampler, in.uv).rgb;
  }
  if (material.emissionColor.w > 0.0) {
    emissiveSample = emissiveSample * material.emissionColor.rgb;
    hasEmissiveMap = 1.0;
  }
  let emissiveColor = mix(baseColor, emissiveSample, hasEmissiveMap);
  let emissive = emissiveColor * material.pbrParams.z;

  shadedNormalRoughness = vec4<f32>(N * 0.5 + 0.5, clamp(material.pbrParams.y, 0.04, 1.0));
  // Unlit: no light, no fog and no tone mapping, as in the browser.
  if ((look & LOOK_UNLIT) != 0u) {
    var shown = baseColor + emissive;
    if (scene.displayParams.x > 0.0) { shown = encodeDisplay(shown); }
    return finish(shown, opacity, look, in.pickId);
  }

  // Per-texel material inputs. glTF 2.0 packs roughness in green and metalness
  // in blue, and leaves red for the occlusion map that shares the texture. Read
  // green and blue, or a packed texture drives both factors from occlusion.
  // Both browser renderers read the same two channels, and
  // assetpipe/texture PackMetallicRoughness writes that layout. A grey
  // single-factor map holds one value in all three channels, so the channel
  // choice changes the image only for a packed texture. hasRoughMap and
  // hasMetalMap gate the lookup, so a material with no map keeps its flat
  // factor.
  var orm = vec3f(1.0);
  if ((mapFlags & MAP_ORM) != 0u) {
    orm = textureSample(roughnessMapTex, baseColorSampler, in.uv).rgb;
  } else {
    if (material.textureParams.z > 0.5) {
      let roughSample = textureSample(roughnessMapTex, baseColorSampler, in.uv).g;
      orm.g = roughSample;
    }
    if (material.textureParams.w > 0.5) {
      let metalSample = textureSample(metalnessMapTex, baseColorSampler, in.uv).b;
      orm.b = metalSample;
    }
    if ((mapFlags & MAP_AO) != 0u) {
      orm.r = textureSample(occlusionMapTex, baseColorSampler, in.uv).r;
    }
  }
  let ao = mix(1.0, clamp(orm.r, 0.0, 1.0), material.physicalParams2.z);
  let metalness = clamp(material.pbrParams.x * orm.b, 0.0, 1.0);
  var roughness = clamp(material.pbrParams.y * orm.g, 0.04, 1.0);
  roughness = specularRoughness(N, roughness);
  shadedNormalRoughness = vec4<f32>(N * 0.5 + 0.5, roughness);
  if (!USES_LIGHT) { return finish(emissive, opacity, look, in.pickId); }

  // Specular: the prepared material carries the effective dielectric F0 in
  // linear light in specularParams.xyz (min(IOR F0 * colour, 1) * intensity)
  // and its grazing reflectance F90 in specularParams.w (= the intensity).
  // Byte 100 still carries the legacy IOR F0 for readers without the vec4;
  // this shader reads the prepared one.
  var specF0 = material.specularParams.xyz;
  var specF90 = material.specularParams.w;
  var specScale = 1.0;
  if ((mapFlags & MAP_SPEC_INTENSITY) != 0u) {
    specScale = textureSample(specIntensityTex, baseColorSampler, in.uv).a;
  }
  if ((mapFlags & MAP_SPEC_COLOR) != 0u) {
    let tint = textureSample(specColorTex, baseColorSampler, in.uv);
    if ((mapFlags & MAP_SHARED_SPEC) != 0u) { specScale = tint.a; }
    // Apply the map before clamping an authored HDR tint to unit reflectance.
    let tinted = min(material.emissive.xyz * tint.rgb, vec3f(1.0)) * specF90;
    // One select per channel: Direct3D 12's HLSL has none for a vector condition.
    specF0 = vec3f(select(tinted.r, specF0.r, tint.r == 1.0),
      select(tinted.g, specF0.g, tint.g == 1.0), select(tinted.b, specF0.b, tint.b == 1.0));
  }
  specF0 *= specScale;
  specF90 *= specScale;

  // F0: the dielectric F0, the base colour for metals. A fully metallic
  // surface takes the base colour exactly, so no dielectric lane can leak in
  // through a rounding of the lerp.
  var F0 = mix(specF0, baseColor, metalness);
  var F90 = mix(specF90, 1.0, metalness);
  if (metalness >= 1.0) {
    F0 = baseColor;
    F90 = 1.0;
  }
  let iridescence = clamp(material.physicalParams.w, 0.0, 1.0);
  if (USES_FILM && iridescence > 0.0001) {
    // The film lies on the surface, under the clear coat.
    let outsideIOR = mix(1.0, 1.5, clamp(material.physicalParams.x, 0.0, 1.0));
    var thickness = material.film.y;
    if (hasLayerMap(MAPPED_FILM_THICKNESS)) {
      thickness = mix(material.film.z, thickness, readLayerMap(MAPPED_FILM_THICKNESS, in.uv).g);
    }
    F0 = mix(F0, filmReflectance(outsideIOR, F0, NdotV, thickness), iridescence);
  }

  // Fresnel at the primary light. The image-based terms below reuse it, so a
  // cubemap keeps the exact response it had before the light array arrived.
  let F = fresnelSchlick(F0, F90, VdotH);

  // Energy-conserving diffuse. The weight is a scalar built from the
  // dielectric Fresnel alone: (1 - maxRGB(Fdiel)) * (1 - metalness). The
  // earlier componentwise mixed form tinted the diffuse by the metallic
  // Fresnel, double-counting the base colour. The browser copy still uses
  // that form; see the divergence ledger.
  let Fdiel = fresnelSchlick(specF0, specF90, VdotH);
  let kD = (1.0 - max(Fdiel.x, max(Fdiel.y, Fdiel.z))) * (1.0 - metalness);

  // A single lobe loses the light that bounces between the facets of a rough
  // surface. This factor gives it back, as in the browser.
  var dfg = approximateDFG(NdotV, roughness);
  if (USES_IMAGE_LIGHT && scene.envParams.w < 0.0) { dfg = bakedDFG(NdotV, roughness); }
  let energy = vec3<f32>(1.0) + F0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0);

  // The clear coat mirrors coatEdge of the light around the surface.
  let coat = clamp(material.physicalParams.x, 0.0, 1.0);
  var coatRoughness = material.specularAA.z;
  if (hasLayerMap(MAPPED_COAT_ROUGHNESS)) { coatRoughness *= readLayerMap(MAPPED_COAT_ROUGHNESS, in.uv).g; }
  coatRoughness = clamp(coatRoughness, 0.04, 1.0);
  var coatN = geomN;
  if (backSide) { coatN = -coatN; }
  if (coatBumps && dot(basis[0], basis[0]) > 0.5) {
    var bump = readLayerMap(MAPPED_COAT_NORMAL, in.uv).xyz * 2.0 - vec3f(1.0);
    bump = vec3f(bump.xy * material.glassColor.w, bump.z);
    if (dot(bump, bump) > 1e-12) { coatN = normalize(basis[0] * bump.x + basis[1] * bump.y + coatN * bump.z); }
  }
  var coatEdge = 0.0;
  if (USES_COAT && coat > 0.0) {
    let coatNdotV = max(dot(coatN, V), 0.0);
    var coatDFG = approximateDFG(coatNdotV, coatRoughness);
    if (USES_IMAGE_LIGHT && scene.envParams.w < 0.0) { coatDFG = bakedDFG(coatNdotV, coatRoughness); }
    coatEdge = (0.04 * coatDFG.x + coatDFG.y) * coat;
  }

  // Sheen: a layer of fibers over the surface, which gets the light that is left.
  var fuzz = material.sheen.rgb;
  if (hasLayerMap(MAPPED_SHEEN_COLOR)) {
    let tint = readLayerMap(MAPPED_SHEEN_COLOR, in.uv).rgb;
    fuzz = fuzz * vec3<f32>(layerMapLight(tint.r), layerMapLight(tint.g), layerMapLight(tint.b));
  }
  let fuzzPeak = max(fuzz.r, max(fuzz.g, fuzz.b));
  var fuzzRoughness = material.sheen.w;
  if (hasLayerMap(MAPPED_SHEEN_ROUGHNESS)) { fuzzRoughness *= readLayerMap(MAPPED_SHEEN_ROUGHNESS, in.uv).a; }
  fuzzRoughness = clamp(fuzzRoughness, 0.07, 1.0);
  var fuzzShare = 0.0;
  var fuzzView = 0.0;
  if (USES_SHEEN && fuzzPeak > 0.0001) {
    fuzzShare = fuzzAlbedo(NdotV, fuzzRoughness);
    fuzzView = fuzzLambda(max(NdotV, 0.0001), fuzzRoughness * fuzzRoughness);
  }

  // A brushed surface stretches its highlight along the texture, turned by an angle.
  var stretchT = vec3<f32>(0.0);
  var mirrorRay = reflect(-V, N);
  if (USES_STRETCH && stretch > 0.0001) {
    var along = basis[0];
    if (dot(along, along) < 0.5) {
      along = vec3<f32>(1.0, 0.0, 0.0);
      if (abs(N.x) > 0.999) { along = vec3<f32>(0.0, 1.0, 0.0); }
    }
    along = normalize(along - N * dot(N, along));
    var side = cross(N, along);
    if (dot(side, basis[1]) < 0.0) { side = -side; }
    var turn = material.specularAA.w;
    var heading = vec2<f32>(1.0, 0.0);
    if (hasLayerMap(MAPPED_STRETCH)) {
      let mapped = readLayerMap(MAPPED_STRETCH, in.uv).rgb;
      stretch = stretch * mapped.b;
      let direction = mapped.rg * 2.0 - vec2<f32>(1.0);
      if (dot(direction, direction) > 1e-6) {
        heading = normalize(direction);
        // The map alone gives the direction, so a negative strength turns nothing.
        if (material.physicalParams2.x < 0.0) { turn = turn - 1.5707963267948966; }
      }
    }
    let c = cos(turn);
    let s = sin(turn);
    stretchT = normalize(along * (c * heading.x - s * heading.y) + side * (s * heading.x + c * heading.y));
    mirrorRay = reflect(-V, stretchedNormal(N, V, stretchT, roughness, stretch));
  }

  // What passes through the surface scatters no light in it.
  var transmission = clamp(material.physicalParams.z, 0.0, 1.0) * (1.0 - metalness);
  if (!USES_GLASS) { transmission = 0.0; } // solid until the shader for glass is ready
  if (hasLayerMap(MAPPED_TRANSMISSION)) { transmission *= readLayerMap(MAPPED_TRANSMISSION, in.uv).r; }
  // A thin surface lets a share of its diffuse light out on the other side. Even
  // light, such as the ambient light, shows both shares at once.
  let thin = shineThrough(in.uv);
  let frontColor = baseColor * (1.0 - thin.w);
  let thinColor = thin.rgb * thin.w;
  let evenColor = frontColor + thinColor;
  let bodyColor = frontColor * (1.0 - transmission);
  let thinBody = thinColor * (1.0 - transmission);
  let behindColor = thinBody * (1.0 - metalness) * (1.0 - max(specF0.x, max(specF0.y, specF0.z)));

  // Direct light: one Cook-Torrance lobe per scene light.
  //
  // The array holds every authored light, in bundle order, so a scene lit by a
  // point light shades here instead of falling back to a canned key light. The
  // kind codes match the two browser renderers: 0 ambient, 1 directional,
  // 2 point, 3 spot, 4 hemisphere, 5 rect-area. A LightProbe arrives as code 0,
  // because a probe is a flat term with no position; the browser folds it the
  // same way.
  //
  // Every texture read stays outside this loop on purpose. textureSample needs
  // uniform control flow, and a loop over a per-pixel count is not uniform.
  var directSum = vec3<f32>(0.0);
  if (scene.probeSH[6].w > 0.0) { directSum = evenColor * probeDiffuse(N) * ao; }
  let lightCount = min(u32(max(scene.lightParams.x, 0.0)), arrayLength(&lights));
  let shadowLightIndex = i32(scene.lightParams.y);
  let receives = receivesShadow();
  let span = lightsAround(in.pos.xy, in.worldPos, lightCount);
  for (var slot = span.start; slot < span.end; slot = slot + 1u) {
    var i = slot;
    if (USES_CLUSTERS && span.listed) { i = (lightLists[slot >> 1u] >> ((slot & 1u) * 16u)) & 0xffffu; }
    let light = lights[i];
    let kind = u32(light.position.w);
    let lightColor = light.color.rgb;
    let intensity = light.direction.w * select(1.0, ao, kind == 0u || kind == 4u);
    let range = light.color.a;
    let decay = light.params.x;

    // Ambient (code 0): a flat term with no BRDF and no falloff.
    if (kind == 0u) {
      directSum = directSum + evenColor * lightColor * intensity;
      continue;
    }
    // Hemisphere (code 4): sky above, ground below, blended by the normal Y.
    if (kind == 4u) {
      let hemiBlend = N.y * 0.5 + 0.5;
      let hemiColor = mix(light.groundPenumbra.rgb, lightColor, hemiBlend);
      directSum = directSum + evenColor * hemiColor * intensity
        + (mix(lightColor, light.groundPenumbra.rgb, hemiBlend) - hemiColor) * intensity * thinBody * (1.0 - metalness);
      continue;
    }
    if (kind == 5u) {
      if (USES_RECT_LIGHTS) {
        directSum = directSum + rectAreaLightRadiance(light, in.worldPos, N, V, frontColor, behindColor, roughness, metalness, F0, F90, NdotV);
      }
      continue;
    }

    var L : vec3<f32>;
    var attenuation = 1.0;
    if (kind == 1u) {
      L = normalize(-light.direction.xyz);
      if (USES_RELIEF && reliefPending) {
        attenuation *= gosxReliefShadow(hit, uvDx, uvDy, transpose(basis) * L, source, scale);
        reliefPending = false;
      }
    } else if (kind == 3u) {
      let toLight = light.position.xyz - in.worldPos;
      let dist = length(toLight);
      L = toLight / max(dist, 0.0001);
      let cone = spotConeAttenuation(L, light.direction.xyz, light.params.w, light.groundPenumbra.a);
      attenuation = pointLightAttenuation(dist, range, decay) * cone;
    } else {
      let toLight = light.position.xyz - in.worldPos;
      let dist = length(toLight);
      L = toLight / max(dist, 0.0001);
      attenuation = pointLightAttenuation(dist, range, decay);
    }

    let H = normalize(V + L);
    let NdotL = max(dot(N, L), 0.0);
    let NdotH = max(dot(N, H), 0.0);
    let VdotH = max(dot(V, H), 0.0);

    var D = distributionGGX(NdotH, roughness);
    var G = geometrySmith(NdotV, NdotL, roughness);
    if (USES_STRETCH && stretch > 0.0001) {
      D = stretchedGGX(N, V, L, H, stretchT, roughness, stretch);
      G = 1.0;
    }
    let F = fresnelSchlick(F0, F90, VdotH);

    let FdielL = fresnelSchlick(specF0, specF90, VdotH);
    let kD = (1.0 - max(FdielL.x, max(FdielL.y, FdielL.z))) * (1.0 - metalness);

    let specular = D * G * F * energy;

    let diffuse = kD * bodyColor / 3.141592653589793;

    let radiance = lightColor * intensity * attenuation;
    // The cascades are fitted to the light in scene.lightDir. The other lights
    // have maps of their own.
    var shadow = 1.0;
    if (!receives) {
      shadow = 1.0;
    } else if (USES_SHADOW && kind == 1u && i32(i) == shadowLightIndex) {
      shadow = min(sampleShadow(in.worldPos, in.viewZ), sampleStaticShadow(in.worldPos));
    } else if (USES_LOCAL_SHADOWS && light.params.z > 0.0) {
      shadow = sampleLocalShadow(light, in.worldPos);
    }
    let behind = -dot(N, L);
    if (behind >= 0.0) {
      // The light is on the other side. Only a thin surface shows it.
      directSum = directSum + behindColor / 3.141592653589793 * radiance * behind * shadow;
      continue;
    }
    let direct = (diffuse + specular) * radiance * NdotL * shadow;
    var lit = direct;
    if (USES_SHEEN && fuzzPeak > 0.0001) {
      lit = direct * (1.0 - fuzzPeak * max(fuzzShare, fuzzAlbedo(NdotL, fuzzRoughness)))
        + fuzz * fuzzLobe(NdotH, NdotV, NdotL, fuzzView, fuzzRoughness) * radiance * NdotL * shadow;
    }
    if (!USES_COAT || coat <= 0.0) {
      directSum = directSum + lit;
      continue;
    }
    // The coat reflects first, and the surface below gets the rest.
    let Fc = (0.04 + 0.96 * pow(1.0 - VdotH, 5.0)) * coat;
    let coatLight = min(coatLobe(coatN, V, L, H, NdotL, coatRoughness) * Fc, 64.0);
    directSum = directSum + lit * (1.0 - Fc) + coatLight * radiance * NdotL * shadow;
  }
  // direct names the summed direct light. The per-light line above keeps the
  // exact expression the browser copy and the CPU oracle in
  // render/gpu/headless both pin, so all three copies still name one term.
  let direct = directSum;

  // Environment ambient: sum three independent terms, so each intensity gates
  // only its own colour. Both browser renderers sum the same three terms. The
  // earlier form also multiplied the sky and ground blend by the ambient
  // intensity. The default ambient intensity is 0.3, so that form cut the whole
  // dome to about a third and made every native image too dark.
  //
  // The sky and ground intensities arrive premultiplied into .rgb from
  // resolveHemisphereAmbient in renderer.go, so this line carries no explicit
  // sky or ground factor. ambientAround applies the ambient intensity from .a, and
  // applies it once.
  let envDiffuse = ambientAround(N.y);
  let ambient = (envDiffuse * bodyColor + ambientAround(-N.y) * thinBody) * ao;
  let cubeDiffuse = textureSample(envCubeTexture, envCubeSampler, rotateEnvY(N, scene.envParams.y), 0).rgb * (bodyColor + thinBody) * kD;
  let envReflect = rotateEnvY(mirrorRay, scene.envParams.y);
  let envSpecular = textureSample(envCubeTexture, envCubeSampler, envReflect, 0).rgb * F * (1.0 - roughness * 0.65);
  let cubeIBL = (cubeDiffuse + envSpecular) * scene.envParams.x * scene.envParams.z * ao;
  var color = direct + ambient + cubeIBL + emissive;
  var around = ambient + cubeIBL;
  var imageLight = vec3<f32>(0.0);
  if (USES_IMAGE_LIGHT && scene.envParams.w > 0.0) {
    imageLight = panoramaLight(N, mirrorRay, NdotV, bodyColor, thinBody, metalness, roughness, F0, F90, specF0, specF90) * ao;
  } else if (USES_IMAGE_LIGHT && scene.envParams.w < 0.0) {
    imageLight = bakedLight(N, mirrorRay, bodyColor + thinBody, metalness, roughness, F0, F90, specF0, specF90, dfg) * ao;
  }
  color = color + imageLight;
  around = around + imageLight;
  if (USES_SHEEN && fuzzPeak > 0.0001) {
    let sheened = around * (1.0 - fuzzPeak * fuzzShare) + fuzz * fuzzShare * (envDiffuse + fuzzSurroundings(N)) * ao;
    color = color + sheened - around;
    around = sheened;
  }
  if (USES_COAT && coat > 0.0) {
    let mirrored = (envDiffuse + coatReflection(reflect(-V, coatN), coatRoughness)) * ao;
    let coated = (mirrored - around) * coatEdge;
    color = color + coated;
    around = around + coated;
  }
  if (USES_GLASS && transmission > 0.0) {
    let glassEdge = fresnelRoughness(NdotV, specF0, specF90, roughness);
    if (scene.envParams.z == 0.0 && scene.envParams.w == 0.0) {
      // An environment image has its reflection above. Without one, glass mirrors
      // the ambient light.
      let mirrored = transmission * glassEdge * surroundings(reflect(-V, N), roughness) * ao;
      color = color + mirrored;
      around = around + mirrored;
    }
    var depth = material.glass.x * in.glassScale;
    if (hasLayerMap(MAPPED_THICKNESS)) { depth = depth * readLayerMap(MAPPED_THICKNESS, in.uv).g; }
    color = color + transmission * (vec3<f32>(1.0) - glassEdge) * throughGlass(in.worldPos, N, V, roughness, depth);
  }
  if (USES_PROBES && scene.probeInfo.x > 0.0) {
    color = color - around + probeLight(around, in.worldPos, N, V, NdotV, bodyColor + thinBody, metalness, roughness, F0, F90, specF0, specF90, coat, coatRoughness, ao);
  }
  // Rim: light at the silhouette, on top of the lit surface.
  if (material.rimLight.w > 0.0) {
    color = color + material.rimLight.rgb * pow(clamp(1.0 - NdotV, 0.0, 1.0), material.rimLight.w);
  }
  // Fog: fade the finished color toward the fog color with the square of the
  // distance, as both browser renderers do.
  if (scene.fogParams.w > 0.0) {
    let fogDist = length(in.worldPos - scene.cameraPos.xyz);
    let fogFactor = exp(-scene.fogParams.w * scene.fogParams.w * fogDist * fogDist);
    color = mix(scene.fogParams.rgb, color, clamp(fogFactor, 0.0, 1.0));
  }
  return finish(toDisplay(color), opacity, look, in.pickId);
}
