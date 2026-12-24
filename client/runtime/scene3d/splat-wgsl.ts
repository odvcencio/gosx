export const SPLAT_RENDER_WGSL = `
struct Splat { positionOpacity: vec4f, scale: vec4f, rotation: vec4f, color: vec4f };
struct Camera { viewProj: mat4x4f, view: mat4x4f, focal: vec2f, viewport: vec2f, camPos: vec4f, shBands: u32 };
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<storage, read> splats: array<Splat>;
@group(0) @binding(2) var<storage, read> order: array<u32>;
@group(0) @binding(3) var<storage, read> shRest: array<f32>;
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) offset: vec2f,
  @location(2) conic: vec3f,
};
fn quatRotate(q: vec4f, v: vec3f) -> vec3f {
  let u = q.yzw;
  return v + 2.0 * cross(u, cross(u, v) + q.x * v);
}
fn shColor(splatIndex: u32, direction: vec3f, base: vec3f) -> vec3f {
  var result = base;
  if (camera.shBands == 0u) { return result; }
  let baseIndex = splatIndex * (camera.shBands * (camera.shBands + 2u) * 3u);
  let x = direction.x; let y = direction.y; let z = direction.z;
  let b1 = array<f32, 3>(-0.4886025*y, 0.4886025*z, -0.4886025*x);
  for (var i = 0u; i < min(camera.shBands, 1u) * 3u; i++) { let index = baseIndex + i * 3u; result += vec3f(shRest[index], shRest[index + 1u], shRest[index + 2u]) * b1[i]; }
  if (camera.shBands >= 2u) {
    let b2 = array<f32, 5>(1.0925484*x*y, -1.0925484*y*z, 0.3153916*(3.0*z*z-1.0), -1.0925484*x*z, 0.5462742*(x*x-y*y));
    for (var i = 0u; i < 5u; i++) { let index = baseIndex + (3u + i) * 3u; result += vec3f(shRest[index], shRest[index + 1u], shRest[index + 2u]) * b2[i]; }
  }
  if (camera.shBands >= 3u) {
    let b3 = array<f32, 7>(-0.5900436*y*(3.0*x*x-y*y), 2.8906114*x*y*z, -0.4570458*y*(5.0*z*z-1.0), 0.3731763*z*(5.0*z*z-3.0), -0.4570458*x*(5.0*z*z-1.0), 1.4453057*z*(x*x-y*y), -0.5900436*x*(x*x-3.0*y*y));
    for (var i = 0u; i < 7u; i++) { let index = baseIndex + (8u + i) * 3u; result += vec3f(shRest[index], shRest[index + 1u], shRest[index + 2u]) * b3[i]; }
  }
  return max(result, vec3f(0.0));
}
@vertex fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> VertexOut {
  let splatIndex = order[instance];
  let splat = splats[splatIndex];
  let center = splat.positionOpacity.xyz;
  let viewCenter = (camera.view * vec4f(center, 1.0)).xyz;
  let clip = camera.viewProj * vec4f(center, 1.0);
  // A scaled parent node scales the view matrix.
  let viewScale = max(max(length(camera.view[0].xyz), length(camera.view[1].xyz)), length(camera.view[2].xyz));
  let radiusWorld = 3.0 * viewScale * max(max(abs(splat.scale.x), abs(splat.scale.y)), abs(splat.scale.z));
  let safeDepth = max(-viewCenter.z, 1e-5);
  let screenRadius = radiusWorld * max(camera.focal.x, camera.focal.y) / safeDepth;
  let clipRadius = radiusWorld * vec3f(
    length(vec3f(camera.viewProj[0].x, camera.viewProj[1].x, camera.viewProj[2].x)),
    length(vec3f(camera.viewProj[0].y, camera.viewProj[1].y, camera.viewProj[2].y)),
    length(vec3f(camera.viewProj[0].z, camera.viewProj[1].z, camera.viewProj[2].z))
  );
  let clipRadiusW = radiusWorld * length(vec3f(camera.viewProj[0].w, camera.viewProj[1].w, camera.viewProj[2].w));
  let screenExtent = vec2f(2.0 * screenRadius / max(camera.viewport.x, 1.0), 2.0 * screenRadius / max(camera.viewport.y, 1.0));
  if (viewCenter.z - radiusWorld >= -0.05 || clip.w + clipRadiusW <= 0.0 ||
      clip.z + clipRadius.z < 0.0 || clip.z - clipRadius.z > clip.w + clipRadiusW ||
      abs(clip.x) > clip.w + clipRadius.x + clipRadiusW + screenExtent.x * clip.w ||
      abs(clip.y) > clip.w + clipRadius.y + clipRadiusW + screenExtent.y * clip.w || screenRadius < 0.5) {
    var culled: VertexOut;
    culled.position = vec4f(0.0, 0.0, 2.0, 1.0);
    return culled;
  }
  let safeZ = max(-viewCenter.z, 0.0001);
  let sx = splat.scale.x * splat.scale.x;
  let sy = splat.scale.y * splat.scale.y;
  let sz = splat.scale.z * splat.scale.z;
  let q = normalize(splat.rotation);
  let rx = quatRotate(q, vec3f(1.0, 0.0, 0.0));
  let ry = quatRotate(q, vec3f(0.0, 1.0, 0.0));
  let rz = quatRotate(q, vec3f(0.0, 0.0, 1.0));
  let sigma3 = mat3x3f(rx.x * rx * sx + ry.x * ry * sy + rz.x * rz * sz, rx.y * rx * sx + ry.y * ry * sy + rz.y * rz * sz, rx.z * rx * sx + ry.z * ry * sy + rz.z * rz * sz);
  let w = mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz);
  let sigmaView = w * sigma3 * transpose(w);
  let limx = 1.3 * (0.5 * camera.viewport.x / max(camera.focal.x, 1e-4));
  let limy = 1.3 * (0.5 * camera.viewport.y / max(camera.focal.y, 1e-4));
  let tx = clamp(viewCenter.x, -limx * safeZ, limx * safeZ);
  let ty = clamp(viewCenter.y, -limy * safeZ, limy * safeZ);
  let j = mat3x3f(vec3f(camera.focal.x / safeZ, 0.0, 0.0), vec3f(0.0, camera.focal.y / safeZ, 0.0), vec3f(camera.focal.x * tx / (safeZ * safeZ), camera.focal.y * ty / (safeZ * safeZ), 0.0));
  let covariance = j * sigmaView * transpose(j);
  let a0 = covariance[0][0]; let b = covariance[1][0]; let c0 = covariance[1][1];
  let originalDeterminant = max(a0 * c0 - b * b, 0.000001);
  let a = a0 + 0.3; let c = c0 + 0.3;
  let determinant = max(a * c - b * b, 0.000001);
  let opacityCompensation = clamp(sqrt(originalDeterminant / determinant), 0.0, 1.0);
  let trace = a + c;
  let root = sqrt(max(0.0, 0.25 * (a - c) * (a - c) + b * b));
  let lambda1 = max(0.3, 0.5 * trace + root); let lambda2 = max(0.3, 0.5 * trace - root);
  let rawAxis = vec2f(b, lambda1 - a);
  let axis1 = select(vec2f(1.0, 0.0), normalize(rawAxis), dot(rawAxis, rawAxis) > 1e-12);
  let axis2 = vec2f(-axis1.y, axis1.x);
  let corners = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
  let corner = corners[vertex];
  let offsetPx = 3.0 * (axis1 * sqrt(lambda1) * corner.x + axis2 * sqrt(lambda2) * corner.y);
  var out: VertexOut;
  let ndcOffset = 2.0 * offsetPx / camera.viewport * clip.w;
  out.position = vec4f(clip.x + ndcOffset.x, clip.y + ndcOffset.y, clip.z, clip.w);
  let viewDirection = normalize(center - camera.camPos.xyz);
  let rgb = shColor(splatIndex, viewDirection, splat.color.rgb);
  out.color = vec4f(rgb, splat.positionOpacity.w * splat.color.a * opacityCompensation);
  out.offset = offsetPx;
  out.conic = vec3f(c / determinant, -b / determinant, a / determinant);
  return out;
}
@fragment fn fs(input: VertexOut) -> @location(0) vec4f {
  let q = input.conic.x * input.offset.x * input.offset.x + 2.0 * input.conic.y * input.offset.x * input.offset.y + input.conic.z * input.offset.y * input.offset.y;
  if (!(q == q) || abs(q) >= 1e20) { discard; }
  let alpha = input.color.a * exp(-0.5 * q);
  if (!(alpha == alpha) || abs(alpha) >= 1e20 || alpha < (1.0 / 255.0)) { discard; }
  return vec4f(input.color.rgb * alpha, alpha);
}
`;

function packedSplatShader(source: string): string {
  return source
    .replace(
      '@group(0) @binding(1) var<storage, read> splats: array<Splat>;',
      `@group(0) @binding(1) var<storage, read> splats: array<u32>;
fn loadSplat(index: u32) -> Splat {
  let base = index * 8u;
  let positionOpacity = vec4f(unpack2x16float(splats[base]), unpack2x16float(splats[base + 1u]));
  let scale = vec4f(unpack2x16float(splats[base + 2u]), unpack2x16float(splats[base + 3u]));
  let rotation = vec4f(unpack2x16float(splats[base + 4u]), unpack2x16float(splats[base + 5u]));
  let color = vec4f(unpack2x16float(splats[base + 6u]), unpack2x16float(splats[base + 7u]));
  return Splat(positionOpacity, scale, rotation, color);
}`,
    )
    .replace('let splat = splats[splatIndex];', 'let splat = loadSplat(splatIndex);');
}

export const SPLAT_RENDER_F16_WGSL = packedSplatShader(SPLAT_RENDER_WGSL);

export const SPLAT_RENDER_SPECULAR_WGSL = SPLAT_RENDER_WGSL
  .replace('@fragment fn fs(input: VertexOut) -> @location(0) vec4f {', 'struct FragOut { @location(0) color: vec4f, @location(1) specular: vec4f }\n@fragment fn fs(input: VertexOut) -> FragOut {')
  .replace('return vec4f(input.color.rgb * alpha, alpha);', 'var out: FragOut; out.color = vec4f(input.color.rgb * alpha, alpha); out.specular = vec4f(0.0); return out;');

export type SplatShadowMode = 'off' | 'cast' | 'receive' | 'cast-receive';

export interface SplatShadowOptions {
  mode?: SplatShadowMode;
  /** Depth bias applied in shadow receive mode. Default: 0.002. */
  bias?: number;
  /** Minimum lit multiplier when shadowed in [0, 1]. Default: 0.35. */
  strength?: number;
  /** Alpha cutoff threshold used in shadow cast mode in [0, 1]. Default: 0.25. */
  alphaCutoff?: number;
}

/**
 * Depth-only Gaussian splat shadow-casting shader. Reuses @group(0) bindings
 * so it can render from a light camera without allocating a separate layout.
 */
export const SPLAT_SHADOW_CAST_WGSL = `
override shadowAlphaCutoff: f32 = 0.25;
struct Splat { positionOpacity: vec4f, scale: vec4f, rotation: vec4f, color: vec4f };
struct Camera { viewProj: mat4x4f, view: mat4x4f, focal: vec2f, viewport: vec2f, camPos: vec4f, shBands: u32 };
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<storage, read> splats: array<Splat>;
@group(0) @binding(2) var<storage, read> order: array<u32>;
@group(0) @binding(3) var<storage, read> shRest: array<f32>;
struct ShadowVertexOut {
  @builtin(position) position: vec4f,
  @location(0) opacity: f32,
  @location(1) offset: vec2f,
  @location(2) conic: vec3f,
};
fn quatRotate(q: vec4f, v: vec3f) -> vec3f {
  let u = q.yzw;
  return v + 2.0 * cross(u, cross(u, v) + q.x * v);
}
@vertex fn vs_shadow(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> ShadowVertexOut {
  let splatIndex = order[instance];
  let splat = splats[splatIndex];
  let center = splat.positionOpacity.xyz;
  let viewCenter = (camera.view * vec4f(center, 1.0)).xyz;
  let clip = camera.viewProj * vec4f(center, 1.0);
  if (viewCenter.z >= -0.05 || clip.w <= 0.0001) {
    var culled: ShadowVertexOut;
    culled.position = vec4f(0.0, 0.0, 2.0, 1.0);
    return culled;
  }
  let safeZ = max(-viewCenter.z, 0.0001);
  let sx = splat.scale.x * splat.scale.x;
  let sy = splat.scale.y * splat.scale.y;
  let sz = splat.scale.z * splat.scale.z;
  let q = normalize(splat.rotation);
  let rx = quatRotate(q, vec3f(1.0, 0.0, 0.0));
  let ry = quatRotate(q, vec3f(0.0, 1.0, 0.0));
  let rz = quatRotate(q, vec3f(0.0, 0.0, 1.0));
  let sigma3 = mat3x3f(rx.x * rx * sx + ry.x * ry * sy + rz.x * rz * sz, rx.y * rx * sx + ry.y * ry * sy + rz.y * rz * sz, rx.z * rx * sx + ry.z * ry * sy + rz.z * rz * sz);
  let w = mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz);
  let sigmaView = w * sigma3 * transpose(w);
  let limx = 1.3 * (0.5 * camera.viewport.x / max(camera.focal.x, 1e-4));
  let limy = 1.3 * (0.5 * camera.viewport.y / max(camera.focal.y, 1e-4));
  let tx = clamp(viewCenter.x, -limx * safeZ, limx * safeZ);
  let ty = clamp(viewCenter.y, -limy * safeZ, limy * safeZ);
  let j = mat3x3f(vec3f(camera.focal.x / safeZ, 0.0, 0.0), vec3f(0.0, camera.focal.y / safeZ, 0.0), vec3f(camera.focal.x * tx / (safeZ * safeZ), camera.focal.y * ty / (safeZ * safeZ), 0.0));
  let covariance = j * sigmaView * transpose(j);
  let a0 = covariance[0][0]; let b = covariance[1][0]; let c0 = covariance[1][1];
  let originalDeterminant = max(a0 * c0 - b * b, 0.000001);
  let a = a0 + 0.3; let c = c0 + 0.3;
  let determinant = max(a * c - b * b, 0.000001);
  let opacityCompensation = clamp(sqrt(originalDeterminant / determinant), 0.0, 1.0);
  let trace = a + c;
  let root = sqrt(max(0.0, 0.25 * (a - c) * (a - c) + b * b));
  let lambda1 = max(0.3, 0.5 * trace + root); let lambda2 = max(0.3, 0.5 * trace - root);
  let rawAxis = vec2f(b, lambda1 - a);
  let axis1 = select(vec2f(1.0, 0.0), normalize(rawAxis), dot(rawAxis, rawAxis) > 1e-12);
  let axis2 = vec2f(-axis1.y, axis1.x);
  let corners = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
  let corner = corners[vertex];
  let offsetPx = 3.0 * (axis1 * sqrt(lambda1) * corner.x + axis2 * sqrt(lambda2) * corner.y);
  var out: ShadowVertexOut;
  let ndcOffset = 2.0 * offsetPx / camera.viewport * clip.w;
  out.position = vec4f(clip.x + ndcOffset.x, clip.y + ndcOffset.y, clip.z, clip.w);
  out.opacity = splat.positionOpacity.w * splat.color.a * opacityCompensation;
  out.offset = offsetPx;
  out.conic = vec3f(c / determinant, -b / determinant, a / determinant);
  return out;
}
@fragment fn fs_shadow(input: ShadowVertexOut) {
  let q = input.conic.x * input.offset.x * input.offset.x + 2.0 * input.conic.y * input.offset.x * input.offset.y + input.conic.z * input.offset.y * input.offset.y;
  if (!(q == q) || abs(q) >= 1e20) { discard; }
  let alpha = input.opacity * exp(-0.5 * q);
  if (!(alpha == alpha) || abs(alpha) >= 1e20 || alpha < shadowAlphaCutoff) { discard; }
}
`;

const SHADOW_RECEIVE_DECLS = `
struct ShadowParams {
  lightViewProj: mat4x4f,
  bias: f32,
  strength: f32,
  alphaCutoff: f32,
  invMapSize: f32,
};
@group(1) @binding(0) var<uniform> shadowParams: ShadowParams;
@group(1) @binding(1) var shadowMap: texture_depth_2d;
@group(1) @binding(2) var shadowSampler: sampler_comparison;
fn sampleSplatShadow(worldPos: vec3f) -> f32 {
  let lightClip = shadowParams.lightViewProj * vec4f(worldPos, 1.0);
  if (lightClip.w <= 0.0001) { return 1.0; }
  let ndc = lightClip.xyz / lightClip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) { return 1.0; }
  let lit = textureSampleCompareLevel(shadowMap, shadowSampler, uv, ndc.z - shadowParams.bias);
  return mix(shadowParams.strength, 1.0, lit);
}
`;

/** Optional shadow-receiving Gaussian splat shader (uses @group(1) shadow map bindings). */
export const SPLAT_RENDER_SHADOW_RECEIVE_WGSL = SPLAT_RENDER_WGSL
  .replace('@group(0) @binding(3) var<storage, read> shRest: array<f32>;', `@group(0) @binding(3) var<storage, read> shRest: array<f32>;\n${SHADOW_RECEIVE_DECLS}`)
  .replace('@location(2) conic: vec3f,\n};', '@location(2) conic: vec3f,\n  @location(3) worldPos: vec3f,\n};')
  .replace('culled.position = vec4f(0.0, 0.0, 2.0, 1.0);\n    return culled;', 'culled.position = vec4f(0.0, 0.0, 2.0, 1.0);\n    culled.worldPos = vec3f(0.0);\n    return culled;')
  .replace('out.conic = vec3f(c / determinant, -b / determinant, a / determinant);', 'out.conic = vec3f(c / determinant, -b / determinant, a / determinant);\n  out.worldPos = center;')
  .replace('return vec4f(input.color.rgb * alpha, alpha);', 'let shadowVis = sampleSplatShadow(input.worldPos);\n  return vec4f(input.color.rgb * shadowVis * alpha, alpha);');

export const SPLAT_RENDER_SHADOW_RECEIVE_SPECULAR_WGSL = SPLAT_RENDER_SHADOW_RECEIVE_WGSL
  .replace('@fragment fn fs(input: VertexOut) -> @location(0) vec4f {', 'struct FragOut { @location(0) color: vec4f, @location(1) specular: vec4f }\n@fragment fn fs(input: VertexOut) -> FragOut {')
  .replace('return vec4f(input.color.rgb * shadowVis * alpha, alpha);', 'var out: FragOut; out.color = vec4f(input.color.rgb * shadowVis * alpha, alpha); out.specular = vec4f(0.0); return out;');

export function cullSplatSortKeysWGSL(source: string): string {
  const packedF16 = source.includes('var<storage, read> splats: array<u32>;');
  const scaleRead = packedF16
    ? `  let scaleXY = unpack2x16float(splats[record * 8u + 2u]);
  let scaleZ = unpack2x16float(splats[record * 8u + 3u]).x;
  let scale = vec3f(scaleXY, scaleZ);`
    : '  let scale = splats[record * 4u + 1u].xyz;';
  return source
    .replace(
      'struct Params { count: u32, pageCount: u32, stride: u32, _pad: u32, view: mat4x4f };',
      'struct Params { count: u32, pageCount: u32, stride: u32, _pad: u32, view: mat4x4f, viewProj: mat4x4f, focal: vec2f, viewport: vec2f };',
    )
    .replace(
      '  let depth = -viewZ;',
      `${scaleRead}
  // A scaled parent node scales the view matrix.
  let viewScale = max(max(length(params.view[0].xyz), length(params.view[1].xyz)), length(params.view[2].xyz));
  let radiusWorld = 3.0 * viewScale * max(max(abs(scale.x), abs(scale.y)), abs(scale.z));
  let clip = params.viewProj * vec4f(p, 1.0);
  let depth = -viewZ;
  let screenRadius = radiusWorld * max(params.focal.x, params.focal.y) / max(depth, 1e-5);
  let clipRadius = radiusWorld * vec3f(
    length(vec3f(params.viewProj[0].x, params.viewProj[1].x, params.viewProj[2].x)),
    length(vec3f(params.viewProj[0].y, params.viewProj[1].y, params.viewProj[2].y)),
    length(vec3f(params.viewProj[0].z, params.viewProj[1].z, params.viewProj[2].z))
  );
  let clipRadiusW = radiusWorld * length(vec3f(params.viewProj[0].w, params.viewProj[1].w, params.viewProj[2].w));
  let screenExtent = vec2f(2.0 * screenRadius / max(params.viewport.x, 1.0), 2.0 * screenRadius / max(params.viewport.y, 1.0));
  if (viewZ - radiusWorld >= -0.05 || clip.w + clipRadiusW <= 0.0 ||
      clip.z + clipRadius.z < 0.0 || clip.z - clipRadius.z > clip.w + clipRadiusW ||
      abs(clip.x) > clip.w + clipRadius.x + clipRadiusW + screenExtent.x * clip.w ||
      abs(clip.y) > clip.w + clipRadius.y + clipRadiusW + screenExtent.y * clip.w || screenRadius < 0.5) {
    // Below the key of the padding: with equal keys, a padding entry could
    // land in the drawn part of the list and repeat the last splat.
    keys[i] = 0xfffffffeu;
    order[i] = record;
    return;
  }
  atomicAdd(&visibleCount, 1u);`,
    );
}

export type SplatSurfaceMode = 'gaussian' | 'surfel';

function surfelShader(source: string): string {
  const normalHelper = `
fn surfelNormal(splat: Splat) -> vec3f {
  let scale = abs(splat.scale.xyz);
  var axis = vec3f(0.0, 0.0, 1.0);
  if (scale.x <= scale.y && scale.x <= scale.z) { axis = vec3f(1.0, 0.0, 0.0); }
  else if (scale.y <= scale.x && scale.y <= scale.z) { axis = vec3f(0.0, 1.0, 0.0); }
  var normal = normalize(quatRotate(normalize(splat.rotation), axis));
  let viewDirection = normalize(splat.positionOpacity.xyz - camera.camPos.xyz);
  if (dot(normal, viewDirection) < 0.0) { normal = -normal; }
  return normal;
}`;
  const outputFields = `  @location(3) worldPos: vec3f,
  @location(4) surfelNormal: vec3f,
  @location(5) albedo: vec3f,
  @location(6) roughness: f32,
};`;
  let shader = source;
  if (source.includes('@location(3) worldPos: vec3f,')) {
    shader = shader.replace(
      '  @location(3) worldPos: vec3f,\n};',
      '  @location(3) worldPos: vec3f,\n  @location(4) surfelNormal: vec3f,\n  @location(5) albedo: vec3f,\n  @location(6) roughness: f32,\n};',
    );
  } else {
    shader = shader.replace('  @location(2) conic: vec3f,\n};', `  @location(2) conic: vec3f,\n${outputFields}`);
  }
  shader = shader
    .replace('  return v + 2.0 * cross(u, cross(u, v) + q.x * v);\n}', `  return v + 2.0 * cross(u, cross(u, v) + q.x * v);\n}\n${normalHelper}`)
    .replace('    culled.position = vec4f(0.0, 0.0, 2.0, 1.0);\n    return culled;', '    culled.position = vec4f(0.0, 0.0, 2.0, 1.0);\n    culled.worldPos = vec3f(0.0);\n    culled.surfelNormal = vec3f(0.0, 0.0, 1.0);\n    culled.albedo = vec3f(0.0);\n    culled.roughness = 1.0;\n    return culled;')
    .replace('    culled.worldPos = vec3f(0.0);\n    return culled;', '    culled.worldPos = vec3f(0.0);\n    culled.surfelNormal = vec3f(0.0, 0.0, 1.0);\n    culled.albedo = vec3f(0.0);\n    culled.roughness = 1.0;\n    return culled;')
    .replace('  out.color = vec4f(rgb, splat.positionOpacity.w * splat.color.a * opacityCompensation);', `  let normal = surfelNormal(splat);
  let viewRotation = mat3x3f(camera.view[0].xyz, camera.view[1].xyz, camera.view[2].xyz);
  let viewNormal = normalize(viewRotation * normal);
  let rayView = normalize(vec3f(
    (viewCenter.x + offsetPx.x * safeDepth / max(camera.focal.x, 1e-4)) / safeDepth,
    (viewCenter.y - offsetPx.y * safeDepth / max(camera.focal.y, 1e-4)) / safeDepth,
    -1.0
  ));
  let planeDenom = dot(viewNormal, rayView);
  let safeDenom = select(select(-1e-4, 1e-4, planeDenom >= 0.0), planeDenom, abs(planeDenom) > 1e-4);
  let surfelViewPos = rayView * (dot(viewNormal, viewCenter) / safeDenom);
  out.worldPos = transpose(viewRotation) * surfelViewPos + camera.camPos.xyz;
  out.surfelNormal = normal;
  out.albedo = rgb;
  out.roughness = select(0.65, clamp(splat.scale.w, 0.08, 0.96), splat.scale.w > 0.0);
  out.color = vec4f(rgb, splat.positionOpacity.w * splat.color.a * opacityCompensation);`)
    .replace('  out.worldPos = center;', '');
  shader = shader.replace(
    '@fragment fn fs(input: VertexOut) -> @location(0) vec4f {',
    `struct SurfelFragOut {
  @location(0) color: vec4f,
  @location(1) normal: vec4f,
  @location(2) albedo: vec4f,
  @location(3) roughness: vec4f,
  @builtin(frag_depth) depth: f32,
};
@fragment fn fs(input: VertexOut) -> SurfelFragOut {`,
  );
  const emit = (color: string): string => `  let worldClip = camera.viewProj * vec4f(input.worldPos, 1.0);
  var out: SurfelFragOut;
  out.color = ${color};
  out.normal = vec4f(normalize(input.surfelNormal), 1.0);
  out.albedo = vec4f(input.albedo, 1.0);
  out.roughness = vec4f(input.roughness, 0.0, 0.0, 1.0);
  out.depth = clamp(worldClip.z / max(worldClip.w, 1e-6), 0.0, 1.0);
  return out;`;
  if (shader.includes('sampleSplatShadow(input.worldPos)')) {
    shader = shader.replace(
      '  let shadowVis = sampleSplatShadow(input.worldPos);\n  return vec4f(input.color.rgb * shadowVis * alpha, alpha);',
      '  let shadowVis = sampleSplatShadow(input.worldPos);\n  ' + emit('vec4f(input.color.rgb * shadowVis * alpha, alpha)'),
    );
  } else {
    shader = shader.replace('  return vec4f(input.color.rgb * alpha, alpha);', emit('vec4f(input.color.rgb * alpha, alpha)'));
  }
  return shader;
}

export const SPLAT_RENDER_SURFEL_WGSL = surfelShader(SPLAT_RENDER_WGSL);
export const SPLAT_RENDER_SURFEL_SHADOW_RECEIVE_WGSL = surfelShader(SPLAT_RENDER_SHADOW_RECEIVE_WGSL);

/**
 * Select the WGSL shader module for a Gaussian splat pass.
 * Shadow mode defaults to 'off', returning the exact unmodified base shader source.
 */
export function selectSplatWGSL(options: { specular?: boolean; shadowMode?: SplatShadowMode; surfaceMode?: SplatSurfaceMode; packedF16?: boolean } = {}): string {
  const mode = options.shadowMode ?? 'off';
  let source: string;
  if (mode === 'cast') source = SPLAT_SHADOW_CAST_WGSL;
  else if (mode === 'receive' || mode === 'cast-receive') {
    source = options.specular ? SPLAT_RENDER_SHADOW_RECEIVE_SPECULAR_WGSL : SPLAT_RENDER_SHADOW_RECEIVE_WGSL;
  } else source = options.specular ? SPLAT_RENDER_SPECULAR_WGSL : SPLAT_RENDER_WGSL;
  if (options.surfaceMode === 'surfel' && mode !== 'cast') {
    if (options.specular) source = mode === 'receive' || mode === 'cast-receive' ? SPLAT_RENDER_SHADOW_RECEIVE_WGSL : SPLAT_RENDER_WGSL;
    source = surfelShader(source);
  }
  return options.packedF16 ? packedSplatShader(source) : source;
}
