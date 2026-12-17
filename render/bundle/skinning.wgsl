
// Skinning helper: blend up to 4 weighted bone transforms from the palette.
// Call from a skinned @vertex entry; bindings must be wired per pipeline.

@group(2) @binding(0) var<storage, read> bonePalette : array<mat4x4<f32>>;

fn applySkinning(localPos : vec3<f32>, joints : vec4<u32>, weights : vec4<f32>) -> vec4<f32> {
  var skinned = vec4<f32>(0.0);
  let base = vec4<f32>(localPos, 1.0);
  skinned = skinned + (bonePalette[joints.x] * base) * weights.x;
  skinned = skinned + (bonePalette[joints.y] * base) * weights.y;
  skinned = skinned + (bonePalette[joints.z] * base) * weights.z;
  skinned = skinned + (bonePalette[joints.w] * base) * weights.w;
  // If weights don't sum to 1 (sloppy export), fall back to the rigid pose
  // so the mesh doesn't collapse toward origin.
  let total = weights.x + weights.y + weights.z + weights.w;
  if (total < 1e-4) {
    return base;
  }
  return skinned;
}

fn applySkinningNormal(localNrm : vec3<f32>, joints : vec4<u32>, weights : vec4<f32>) -> vec3<f32> {
  var nSkinned = vec3<f32>(0.0);
  let base = vec4<f32>(localNrm, 0.0);
  nSkinned = nSkinned + (bonePalette[joints.x] * base).xyz * weights.x;
  nSkinned = nSkinned + (bonePalette[joints.y] * base).xyz * weights.y;
  nSkinned = nSkinned + (bonePalette[joints.z] * base).xyz * weights.z;
  nSkinned = nSkinned + (bonePalette[joints.w] * base).xyz * weights.w;
  let total = weights.x + weights.y + weights.z + weights.w;
  if (total < 1e-4) {
    return localNrm;
  }
  if (dot(nSkinned, nSkinned) > 1e-12) {
    return normalize(nSkinned);
  }
  return localNrm;
}
