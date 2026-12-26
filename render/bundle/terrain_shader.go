package bundle

import (
	"fmt"
	"strings"
	"sync"
)

// The shader of the ground is the lit shader with another vertex stage, and with the
// color, the normal and the roughness of the layers in place of those of the material.
// drawTerrain in render/gpu/headless/terrain.go is the CPU copy. The functions of the
// layers are those of terrain-wgsl.ts, which TestTerrainShaderIsTheBrowsers checks.

// terrainVectors is the length of terrain.p. The first 36 vectors are those of the
// browser, and the last one is the camera.
const terrainVectors = 37

// terrainGridWGSL places the vertices. tile.w holds the level of a patch, and 16 times
// the shadow map that it is for.
const terrainGridWGSL = `
struct TerrainBlock { p : array<vec4f, 37> };
@group(GROUND) @binding(0) var<uniform> terrain : TerrainBlock;
@group(GROUND) @binding(1) var<storage, read> terrainHeights : array<f32>;
fn terrainTexel(c : vec2i) -> f32 {
  let at = clamp(c, vec2i(0), vec2i(terrain.p[1].zw) - vec2i(1));
  return terrainHeights[u32(at.y) * u32(terrain.p[1].z) + u32(at.x)];
}
fn terrainGrid(xz: vec2f) -> vec2f {
  let last = terrain.p[1].zw - vec2f(1.0);
  return clamp((xz - terrain.p[0].xy) / terrain.p[0].zw * last, vec2f(0.0), last);
}
fn terrainSurface(xz: vec2f) -> f32 {
  let g = terrainGrid(xz);
  let cell = min(floor(g), terrain.p[1].zw - vec2f(2.0));
  let f = g - cell;
  let c = vec2i(cell);
  let h00 = terrainTexel(c);
  let h10 = terrainTexel(c + vec2i(1, 0));
  let h01 = terrainTexel(c + vec2i(0, 1));
  let h11 = terrainTexel(c + vec2i(1, 1));
  var h = h00 + f.y * (h01 - h00) + f.x * (h11 - h01);
  if (f.x >= f.y) { h = h00 + f.x * (h10 - h00) + f.y * (h11 - h10); }
  return terrain.p[1].x + h * terrain.p[1].y;
}
// terrainPoint slides every other vertex onto the grid of the next level, the closer the
// next level is.
fn terrainPoint(vid : u32, tile : vec4f) -> vec3f {
  let q = u32(terrain.p[2].y);
  let ij = vec2f(f32(vid % (q + 1u)), f32(vid / (q + 1u)));
  let level = u32(tile.w) % 16u;
  let lo = terrain.p[0].xy;
  let hi = lo + terrain.p[0].zw;
  let s = terrain.p[2].x;
  let start = min(lo + (tile.xy + ij * tile.z) * s, hi);
  let height = terrainSurface(start);
  let d = distance(terrain.p[36].xyz, vec3f(start.x, height, start.y));
  let m = terrain.p[4u + min(level, 11u)];
  let k = clamp((d - m.x) * m.y, 0.0, 1.0);
  if (k == 0.0) { return vec3f(start.x, height, start.y); }
  let xz = min(lo + (tile.xy + ij * tile.z - (ij - 2.0 * floor(ij * 0.5)) * tile.z * k) * s, hi);
  return vec3f(xz.x, terrainSurface(xz), xz.y);
}
`

const terrainVertexWGSL = `
@vertex
fn vs_terrain(@builtin(vertex_index) vid : u32, @location(0) tile : vec4f) -> VSOut {
  let world = terrainPoint(vid, tile);
  var out : VSOut;
  out.pos = scene.viewProj * vec4f(world, 1.0);
  out.pos.z = (out.pos.z + out.pos.w) * 0.5;
  out.worldPos = world;
  out.worldNrm = vec3f(0.0, 1.0, 0.0);
  out.color = vec4f(1.0, 1.0, 1.0, -1.0);
  out.viewZ = select(length(world - scene.cameraPos.xyz), out.pos.w, scene.lightParams.z > 0.0 && scene.lightParams.w <= 0.0);
  out.uv = (terrainGrid(world.xz) + vec2f(0.5)) / terrain.p[1].zw;
  out.pickId = 0u;
  out.instanceColor = vec4f(1.0);
  out.orientation = 1.0;
  out.glassScale = 1.0;
  return out;
}
`

// terrainShadowWGSL draws the ground into the shadow maps. The first three belong to a
// light without a place, so ground between the light and the map is moved into the map.
const terrainShadowWGSL = `
@group(0) @binding(2) var<uniform> terrainLights : array<mat4x4<f32>, 67>;
@vertex
fn vs_terrain_shadow(@builtin(vertex_index) vid : u32, @location(0) tile : vec4f) -> @builtin(position) vec4f {
  let map = u32(tile.w) / 16u;
  var clip = terrainLights[map] * vec4f(terrainPoint(vid, tile), 1.0);
  if (map < 3u) { clip.z = max(clip.z, -clip.w); }
  clip.z = (clip.z + clip.w) * 0.5;
  return clip;
}
@fragment
fn fs_terrain_shadow() {}
`

const terrainSurfaceWGSL = `
const TERRAIN_LAYER_LIMIT : u32 = 4u;
const TERRAIN_TRIPLANAR_ENABLED : u32 = 1u;
struct TerrainSurface { albedo: vec3f, normal: vec3f, roughness: f32 };
fn terrainMask(lo: f32, hi: f32, blend: f32, v: f32) -> f32 {
  let b = blend * 0.5;
  return smoothstep(lo - b, lo + b, v) * (1.0 - smoothstep(hi - b, hi + b, v));
}
fn terrainTap(layer: u32, uv: vec2f, gx: vec2f, gy: vec2f) -> vec3f {
  if (layer == 0u) { return textureSampleGrad(roughnessMapTex, baseColorSampler, uv, gx, gy).rgb; }
  if (layer == 1u) { return textureSampleGrad(metalnessMapTex, baseColorSampler, uv, gx, gy).rgb; }
  if (layer == 2u) { return textureSampleGrad(emissiveMapTex, baseColorSampler, uv, gx, gy).rgb; }
  return textureSampleGrad(specColorTex, baseColorSampler, uv, gx, gy).rgb;
}
fn terrainHash(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}
fn terrainMacroNoise(p: vec2f) -> f32 {
  let cell = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(terrainHash(cell), terrainHash(cell + vec2f(1.0, 0.0)), u.x),
    mix(terrainHash(cell + vec2f(0.0, 1.0)), terrainHash(cell + vec2f(1.0, 1.0)), u.x), u.y);
}
fn terrainNormalTap(layer: u32, uv: vec2f, gx: vec2f, gy: vec2f) -> vec3f {
  var n: vec3f;
  if (layer == 0u) { n = textureSampleGrad(occlusionMapTex, baseColorSampler, uv, gx, gy).xyz; }
  else if (layer == 1u) { n = textureSampleGrad(specIntensityTex, baseColorSampler, uv, gx, gy).xyz; }
  else if (layer == 2u) { n = textureSampleGrad(normalMapTexture, baseColorSampler, uv, gx, gy).xyz; }
  else { n = textureSampleGrad(layerMaps, baseColorSampler, uv, gx, gy).xyz; }
  return n * 2.0 - 1.0;
}
fn terrainPerturb(N: vec3f, tY: vec3f, tX: vec3f, tZ: vec3f, w: vec3f, tri: f32) -> vec3f {
  let nY = normalize(vec3f(tY.x + N.x, N.y * tY.z, tY.y + N.z));
  if (TERRAIN_TRIPLANAR_ENABLED == 0u || tri <= 0.001) { return nY; }
  let nX = normalize(vec3f(N.x * tX.z, tX.y + N.y, tX.x + N.z));
  let nZ = normalize(vec3f(tZ.x + N.x, tZ.y + N.y, N.z * tZ.z));
  return normalize(mix(nY, normalize(nX * w.x + nY * w.y + nZ * w.z), tri));
}
fn terrainLayer(layer: u32, p: vec3f, dx: vec3f, dy: vec3f, w: vec3f, tri: f32) -> vec3f {
  let a = terrain.p[16u + layer * 4u];
  let b = terrain.p[17u + layer * 4u];
  if (b.y < 0.5) { return a.rgb; }
  let s = 1.0 / b.x;
  var c = terrainTap(layer, p.xz * s, dx.xz * s, dy.xz * s);
  if (TERRAIN_TRIPLANAR_ENABLED != 0u && tri > 0.001) {
    let cx = terrainTap(layer, p.zy * s, dx.zy * s, dy.zy * s);
    let cz = terrainTap(layer, p.xy * s, dx.xy * s, dy.xy * s);
    c = mix(c, cx * w.x + c * w.y + cz * w.z, tri);
  }
  return a.rgb * c;
}
fn terrainLayerNormal(layer: u32, N: vec3f, p: vec3f, dx: vec3f, dy: vec3f, w: vec3f, tri: f32) -> vec3f {
  let b = terrain.p[17u + layer * 4u];
  if (b.z < 0.5) { return N; }
  let s = 1.0 / b.x;
  let tY = terrainNormalTap(layer, p.xz * s, dx.xz * s, dy.xz * s);
  var tX = vec3f(0.0, 0.0, 1.0);
  var tZ = vec3f(0.0, 0.0, 1.0);
  if (TERRAIN_TRIPLANAR_ENABLED != 0u && tri > 0.001) {
    tX = terrainNormalTap(layer, p.zy * s, dx.zy * s, dy.zy * s);
    tZ = terrainNormalTap(layer, p.xy * s, dx.xy * s, dy.xy * s);
  }
  return terrainPerturb(N, tY, tX, tZ, w, tri);
}
fn terrainSurfaceAt(in: VSOut, dx: vec3f, dy: vec3f, ux: vec2f, uy: vec2f) -> TerrainSurface {
  let N = normalize(textureSampleGrad(baseColorTexture, normalMapSampler, in.uv, ux, uy).xyz * 2.0 - 1.0);
  let slope = degrees(acos(clamp(N.y, -1.0, 1.0)));
  let p = in.worldPos;
  let edge = terrain.p[2].w;
  let tri = select(0.0, smoothstep(edge - 5.0, edge + 5.0, slope), TERRAIN_TRIPLANAR_ENABLED != 0u && edge < 89.5);
  var w = pow(abs(N), vec3f(4.0));
  w = w / max(w.x + w.y + w.z, 1e-5);
  let cliff = 1.0 - smoothstep(0.55, 0.75, abs(N.y));
  let verticalW = abs(N.xz) / max(abs(N.x) + abs(N.z), 1e-5);
  let projectionW = mix(w, vec3f(verticalW.x, 0.0, verticalW.y), cliff);
  let dim = max(terrain.p[3].yz, vec2f(1.0));
  let suv = (clamp((p.xz - terrain.p[0].xy) / terrain.p[0].zw, vec2f(0.0), vec2f(1.0)) * (dim - 1.0) + 0.5) / dim;
  let splat = select(vec4f(1.0), textureSampleLevel(heightMapTex, normalMapSampler, suv, 0.0), terrain.p[3].x > 0.5);
  var albedo = terrainLayer(0u, p, dx, dy, projectionW, tri);
  let baseLuma = dot(albedo, vec3f(0.299, 0.587, 0.114));
  var rough = terrain.p[16].w;
  var normalSum = terrainLayerNormal(0u, N, p, dx, dy, w, tri);
  let count = min(u32(terrain.p[2].z), TERRAIN_LAYER_LIMIT);
  for (var i = 1u; i < TERRAIN_LAYER_LIMIT; i++) {
    if (i >= count) { break; }
    let hb = terrain.p[18u + i * 4u];
    let sb = terrain.p[19u + i * 4u];
    let paint = select(splat.b, select(splat.g, splat.r, i == 1u), i < 3u);
    let m = terrainMask(hb.x, hb.y, hb.z, p.y) * terrainMask(sb.x, sb.y, sb.z, slope) * paint;
    if (m > 0.001) {
    let layerColor = terrainLayer(i, p, dx, dy, projectionW, tri);
      let microHeight = dot(layerColor, vec3f(0.299, 0.587, 0.114)) - baseLuma;
      let contrast = clamp(0.5 + microHeight * 2.0, 0.0, 1.0);
      let sharpened = smoothstep(0.12, 0.88, pow(clamp(m, 0.0, 1.0), 0.75) + (contrast - 0.5) * 0.28);
      let blend = mix(m, sharpened, 0.7);
      albedo = mix(albedo, layerColor, blend);
      rough = mix(rough, terrain.p[16u + i * 4u].w, blend);
      normalSum = normalize(mix(normalSum, terrainLayerNormal(i, N, p, dx, dy, w, tri), blend));
    }
  }
  let macroNoise = terrainMacroNoise(p.xz * 0.012) - 0.5;
  albedo = albedo * (1.0 + macroNoise * 0.16);
  rough = rough + macroNoise * 0.16;
  return TerrainSurface(albedo * in.instanceColor.rgb, normalSum, clamp(rough, 0.04, 1.0));
}
`

func terrainGridSource(group string) string {
	return strings.Replace(terrainGridWGSL, "GROUND", group, 2)
}

func terrainShadowSource() string { return terrainGridSource("0") + terrainShadowWGSL }

var terrainLitSource = sync.OnceValues(func() (string, error) {
	return groundIn(litWGSL)
})

// groundIn puts the ground into the lit shader. It fails when a place to do so is gone,
// because the ground would then show the white material that it binds.
func groundIn(source string) (string, error) {
	for _, edit := range [...][2]string{
		{" : texture_2d_array<f32>;", " : texture_2d<f32>;"},
		// The ground has no such maps, and the texture has another shape.
		{"  return textureSampleLevel(layerMaps, baseColorSampler, uv, i32(layer), 0.0);\n", "  return vec4<f32>(0.0);\n"},
		{"  if (backSide) { N = -N; }\n", "  let ground = terrainSurfaceAt(in, dpdx(in.worldPos), dpdy(in.worldPos), uvDx, uvDy);\n  N = ground.normal;\n"},
		{"  let sampled = textureSample(baseColorTexture, baseColorSampler, in.uv);\n", "  let sampled = vec4f(ground.albedo, 1.0);\n"},
		{"  var roughness = clamp(material.pbrParams.y * orm.g, 0.04, 1.0);\n", "  var roughness = ground.roughness;\n"},
		// Both sides show, and the light falls on them as from above.
		{"  let backSide = frontFacing != (in.orientation > 0.0);\n", "  let backSide = false;\n"},
	} {
		if strings.Count(source, edit[0]) != 1 {
			return "", fmt.Errorf("bundle: the lit shader has no %q for the ground", strings.TrimSpace(edit[0]))
		}
		source = strings.Replace(source, edit[0], edit[1], 1)
	}
	return source + terrainGridSource("2") + terrainVertexWGSL + terrainSurfaceWGSL, nil
}
