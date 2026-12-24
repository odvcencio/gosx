
// sides.x = 1 keeps the sides of the casters that the light does not reach, as
// the browser does. The small bias of the local shadow maps needs that. The
// cascades keep the lit sides: see shadow_drift_test.go.
struct ShadowUniforms {
  lightViewProj : mat4x4<f32>,
  sides : vec4<f32>,
};

@group(0) @binding(0) var<uniform> shadowU : ShadowUniforms;

struct ShadowOut {
  @builtin(position) position : vec4<f32>,
  @location(0) @interpolate(flat) orientation : f32,
};

@vertex
fn vs_main(
  @location(0) pos : vec3<f32>,
  @location(1) m0  : vec4<f32>,
  @location(2) m1  : vec4<f32>,
  @location(3) m2  : vec4<f32>,
  @location(4) m3  : vec4<f32>,
) -> ShadowOut {
  let model = mat4x4<f32>(m0, m1, m2, m3);
  return projectCaster(pos, model);
}

fn projectCaster(pos : vec3<f32>, model : mat4x4<f32>) -> ShadowOut {
  let linearScale = max(max(max(abs(model[0].x), abs(model[0].y)), max(abs(model[0].z), abs(model[1].x))), max(max(abs(model[1].y), abs(model[1].z)), max(max(abs(model[2].x), abs(model[2].y)), abs(model[2].z))));
  var orientation = 1.0;
  if (linearScale > 0.0) {
    let c0 = model[0].xyz / linearScale;
    let c1 = model[1].xyz / linearScale;
    let c2 = model[2].xyz / linearScale;
    let determinant = dot(c0, cross(c1, c2));
    if (abs(determinant) > 1e-12) { orientation = select(-1.0, 1.0, determinant > 0.0); }
  }
  var out : ShadowOut;
  out.position = shadowU.lightViewProj * model * vec4<f32>(pos, 1.0);
  // The cascade matrix is orthographic with GL clip depth (-1..1). WebGPU clips
  // depth outside 0..1, which dropped the near half of every cascade (every
  // caster, in practice). Remap z to (z + w) / 2, as the browser does in
  // sceneWebGPUShadowDepthMatrix.
  out.position.z = (out.position.z + out.position.w) * 0.5;
  out.orientation = orientation;
  return out;
}

@fragment
fn fs_main(in : ShadowOut, @builtin(front_facing) frontFacing : bool) {
  let away = frontFacing != (in.orientation > 0.0);
  if (away != (shadowU.sides.x > 0.0)) { discard; }
}

// Masked casters use a separate pipeline so opaque shadow draws need only
// the position and transform streams. Reuse the lit pass's material bytes.
struct MaskMaterial {
  baseColor : vec4<f32>,
  @size(48) reserved : vec4<f32>,
  textureParams2 : vec4<f32>,
  physicalParams : vec4<f32>,
  physicalParams2 : vec4<f32>, // w = look flags
};
@group(1) @binding(0) var<uniform> mask : MaskMaterial;
@group(1) @binding(1) var colorMap : texture_2d<f32>;
@group(1) @binding(2) var colorSampler : sampler;

struct MaskOut {
  @builtin(position) position : vec4<f32>,
  @location(0) @interpolate(flat) orientation : f32,
  @location(1) uv : vec2<f32>,
};

@vertex
fn vs_mask(
  @location(0) pos : vec3<f32>,
  @location(1) m0 : vec4<f32>,
  @location(2) m1 : vec4<f32>,
  @location(3) m2 : vec4<f32>,
  @location(4) m3 : vec4<f32>,
  @location(5) uv : vec2<f32>,
) -> MaskOut {
  let vertex = projectCaster(pos, mat4x4<f32>(m0, m1, m2, m3));
  return MaskOut(vertex.position, vertex.orientation, uv);
}

@fragment
fn fs_mask(in : MaskOut, @builtin(front_facing) frontFacing : bool) {
  let coverage = textureSample(colorMap, colorSampler, in.uv).a * mask.baseColor.a;
  // Flag 8 is LOOK_DOUBLE_SIDED of the lit shader. A cutout is often one sheet,
  // so a local map keeps both of its sides.
  let bothSides = (u32(mask.physicalParams2.w) & 8u) != 0u || shadowU.sides.x > 0.0;
  if ((!bothSides && frontFacing != (in.orientation > 0.0)) || coverage < mask.textureParams2.y) { discard; }
}
