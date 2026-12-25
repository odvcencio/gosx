  // WGSL shared by the WebGPU shaders: constants, frame and material structs, skinning and morphs.
  // WGSL Shader Sources

  var WGSL_COMMON_CONSTANTS = "const PI: f32 = 3.14159265359;";
  const WGSL_ENCODE_SRGB = `fn gosxEncodeSRGB(radiance: vec3f) -> vec3f { let c = max(radiance, vec3f(0.0)); return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }`;
  var SCENE_WEBGPU_IBL_BRDF_MODEL = "ggx-split-sum/smith-schlick-k=alpha-over-2/schlick-fresnel";

  var WGSL_FRAME_STRUCTS = [
    "struct Light {",
    "    position: vec4f,",
    "    direction: vec4f,",
    "    color: vec4f,",
    "    params: vec4f,",
    "    groundPenumbra: vec4f,",
    "    areaHalfWidth: vec4f,",
    "    areaHalfHeight: vec4f,",
    "};",
    "struct FrameUniforms { viewMatrix: mat4x4f, projMatrix: mat4x4f, cameraPos: vec3f, lightCount: u32, viewportWidth: f32, viewportHeight: f32, toneMap: u32, clusteredLighting: u32, };",
    "struct FogUniforms { fogColor: vec3f, fogDensity: f32, hasFog: u32, _pad0: u32, _pad1: u32, _pad2: u32, };",
    WGSL_ENVIRONMENT_PROBE,
    "struct EnvUniforms { ambientColor: vec3f, ambientIntensity: f32, skyColor: vec3f, skyIntensity: f32, groundColor: vec3f, groundIntensity: f32, envIntensity: f32, envRotation: f32, hasIBL: u32, radianceMipLevels: u32, hasEnvMap: u32, envMapMaxLod: f32, lightModel: u32, probeCount: u32, probes: array<GosxProbeVolume, 4>, probeSH: array<vec4f, 7>, };",
    WGSL_SHADOW_UNIFORMS_STRUCT,
  ].join("\n");

  var WGSL_MATERIAL_STRUCT = `struct MaterialUniforms {
albedo: vec3f, roughness: f32, metalness: f32, emissive: f32, opacity: f32, clearcoat: f32, sheen: f32, transmission: f32, iridescence: f32, anisotropy: f32,
unlit: u32, hasAlbedoMap: u32, hasNormalMap: u32, hasRoughnessMap: u32, hasMetalnessMap: u32, hasEmissiveMap: u32, receiveShadow: u32, hasOcclusionMap: u32,
modelMatrix: mat4x4f, modelScaleSigns: vec4f, dielectricF0: f32, hasSpecularIntensityMap: u32, alphaCutoff: f32, normalUVScaleV: f32,
specularF0: vec3f, specularF90: f32, specularColorLog: vec3f, hasSpecularColorMap: u32,
normalScale: f32, occlusionStrength: f32, hasEmissiveColor: u32, rimPower: f32, emissiveColor: vec3f, rimStrength: f32, rimColor: vec3f,
specularAAVariance: f32, volume: vec4f, attenuationColor: vec3f, hasThicknessMap: u32, clearcoatRoughness: f32, clearcoatNormalScale: f32,
sheenRoughness: f32, iridescenceIOR: f32, sheenColor: vec3f, iridescenceThicknessMin: f32, iridescenceThicknessMax: f32, anisotropyRotation: f32, dispersion: f32, pbrLobeMapMask: u32,
};`;

  var WGSL_AFFINE_NORMAL = "fn gosxAffineNormal(m:mat4x4f,n:vec3f)->vec4f{let e=max(max(abs(m[0].xyz),abs(m[1].xyz)),abs(m[2].xyz));let s=max(e.x,max(e.y,e.z));if(s==0.0){return vec4f(normalize(n),1.0);}let a=m[0].xyz/s;let b=m[1].xyz/s;let c=m[2].xyz/s;let x=cross(b,c);let y=cross(c,a);let z=cross(a,b);let d=dot(a,x);if(abs(d)<=1e-12){return vec4f(normalize(n),1.0);}let o=select(-1.0,1.0,d>0.0);return vec4f(normalize(mat3x3f(x,y,z)*n*o),o);}";

  // PBR Vertex Shader (WGSL)

  var WGSL_PBR_VOUT = "struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec3f, @location(4) bitangent: vec3f, @location(5) @interpolate(flat) instanceColor: vec4f, };";
  var WGSL_PBR_VERTEX = [
    WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_AFFINE_NORMAL,
    "struct VertexInput { @location(0) position: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec4f, };",
    WGSL_PBR_VOUT,
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "@group(1) @binding(0) var<uniform> material: MaterialUniforms;",
    "@group(1) @binding(19) var<uniform> objectModel: mat4x4f;",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "var out: VertexOutput; let worldPosition = objectModel * vec4f(in.position, 1.0); let an = gosxAffineNormal(objectModel, in.normal);",
    "out.worldPos = worldPosition.xyz; out.normal = an.xyz; out.uv = in.uv;",
    "let rawT = (objectModel * vec4f(in.tangent.xyz, 0.0)).xyz; let N = out.normal; var tangentFrame = rawT - N * dot(N, rawT);",
    "if (dot(tangentFrame, tangentFrame) < 1e-12) { let axis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(N.x) < 0.8); tangentFrame = axis - N * dot(N, axis); }",
    "let T = normalize(tangentFrame); out.tangent = T; out.bitangent = cross(N, T) * in.tangent.w * an.w;",
    "out.instanceColor = vec4f(1.0, 1.0, 1.0, 1.0); out.clipPos = frame.projMatrix * frame.viewMatrix * worldPosition; return out; }",
  ].join("\n");

  // Extends Elio's stdlib.Skin() position blend to skin normals and tangents.
  // The runtime pads each dispatch buffer to the 64-wide workgroup size.
  //
  // Each invocation blends four bone matrices for one vertex. The tracked output
  // stores padded regions for position, normal and tangent (arrayLength(&verts)
  // entries each). Normalize degenerate directions to zero and keep tangent w.
  var SCENE_ELIO_SKIN_LBS_SOURCE = [
    WGSL_AFFINE_NORMAL,
    "",
    "struct SkinVertex { px : f32, py : f32, pz : f32, w0 : f32, w1 : f32, w2 : f32, w3 : f32, b0 : u32, b1 : u32, b2 : u32, b3 : u32, nx : f32, ny : f32, nz : f32, tx : f32, ty : f32, tz : f32, tw : f32 };",
    "@group(0) @binding(0) var<storage, read> bones : array<mat4x4<f32>>;",
    "@group(0) @binding(1) var<storage, read> verts : array<SkinVertex>;",
    "@group(0) @binding(2) var<storage, read_write> out : array<f32>;",
    "@compute @workgroup_size(64)",
    "fn skin(@builtin(global_invocation_id) gid : vec3<u32>) {",
    "  let i = gid.x;",
    "  let paddedCount = arrayLength(&verts);",
    "  let v = verts[i];",
    "  let m = (bones[v.b0] * v.w0 + bones[v.b1] * v.w1) + (bones[v.b2] * v.w2 + bones[v.b3] * v.w3);",
    "  let skinned = (m * vec4f(v.px, v.py, v.pz, 1.0)).xyz;",
    "  let an = gosxAffineNormal(m, vec3f(v.nx, v.ny, v.nz));",
    "  let rn = an.xyz;",
    "  let rt = (m * vec4f(v.tx, v.ty, v.tz, 0.0)).xyz;",
    "  let nLen = length(rn); let sn = select(rn, rn / nLen, nLen > 0.000001);",
    "  let ot = rt - sn * dot(sn, rt); let tLen = length(ot); let st = select(ot, ot / tLen, tLen > 0.000001);",
    "  let posBase = i * 3u; out[posBase] = skinned.x; out[posBase + 1u] = skinned.y; out[posBase + 2u] = skinned.z;",
    "  let normBase = (paddedCount * 3u) + posBase; out[normBase] = sn.x; out[normBase + 1u] = sn.y; out[normBase + 2u] = sn.z;",
    "  let tanBase = (paddedCount * 6u) + (i * 4u); out[tanBase] = st.x; out[tanBase + 1u] = st.y; out[tanBase + 2u] = st.z; out[tanBase + 3u] = v.tw * an.w;",
    "}",
  ].join("\n");

  var SCENE_COMPUTED_MORPH_SOURCE = [
    WGSL_AFFINE_NORMAL,
    "",
    "struct MorphUniforms {",
    "  model : mat4x4<f32>,",
    "  alpha : f32,",
    "  count : f32,",
    "  _pad0 : f32,",
    "  _pad1 : f32,",
    "};",
    "",
    "@group(0) @binding(0) var<storage, read> sourcePacked : array<f32>;",
    "@group(0) @binding(1) var<storage, read> targetPacked : array<f32>;",
    "@group(0) @binding(2) var<storage, read_write> outPositions : array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> outNormals : array<f32>;",
    "@group(0) @binding(4) var<storage, read_write> outTangents : array<f32>;",
    "@group(0) @binding(5) var<uniform> morph : MorphUniforms;",
    "",
    "fn safeNormalize(v : vec3<f32>, fallback : vec3<f32>) -> vec3<f32> {",
    "  let len = length(v);",
    "  if (len > 0.000001) {",
    "    return v / len;",
    "  }",
    "  return fallback;",
    "}",
    "",
    "@compute @workgroup_size(64)",
    "fn morphPose(@builtin(global_invocation_id) gid : vec3<u32>) {",
    "  let i = gid.x;",
    "  if (f32(i) >= morph.count) {",
    "    return;",
    "  }",
    "  let p = i * 3u;",
    "  let t = i * 4u;",
    "  let packed = i * 10u;",
    "  let a = clamp(morph.alpha, 0.0, 1.0);",
    "  let localPosition = mix(",
    "    vec3<f32>(sourcePacked[packed], sourcePacked[packed + 1u], sourcePacked[packed + 2u]),",
    "    vec3<f32>(targetPacked[packed], targetPacked[packed + 1u], targetPacked[packed + 2u]),",
    "    a",
    "  );",
    "  let worldPosition = morph.model * vec4<f32>(localPosition, 1.0);",
    "  outPositions[p] = worldPosition.x;",
    "  outPositions[p + 1u] = worldPosition.y;",
    "  outPositions[p + 2u] = worldPosition.z;",
    "",
    "  let localNormal = mix(",
    "    vec3<f32>(sourcePacked[packed + 3u], sourcePacked[packed + 4u], sourcePacked[packed + 5u]),",
    "    vec3<f32>(targetPacked[packed + 3u], targetPacked[packed + 4u], targetPacked[packed + 5u]),",
    "    a",
    "  );",
    "  let an = gosxAffineNormal(morph.model, localNormal);",
    "  let wn = an.xyz;",
    "  outNormals[p] = wn.x;",
    "  outNormals[p + 1u] = wn.y;",
    "  outNormals[p + 2u] = wn.z;",
    "",
    "  let localTangent = mix(",
    "    vec3<f32>(sourcePacked[packed + 6u], sourcePacked[packed + 7u], sourcePacked[packed + 8u]),",
    "    vec3<f32>(targetPacked[packed + 6u], targetPacked[packed + 7u], targetPacked[packed + 8u]),",
    "    a",
    "  );",
    "  let rt = (morph.model * vec4<f32>(localTangent, 0.0)).xyz;",
    "  let wt = safeNormalize(rt-wn*dot(wn,rt), vec3<f32>(1.0, 0.0, 0.0));",
    "  outTangents[t] = wt.x;",
    "  outTangents[t + 1u] = wt.y;",
    "  outTangents[t + 2u] = wt.z;",
    "  outTangents[t + 3u] = mix(sourcePacked[packed + 9u], targetPacked[packed + 9u], a) * an.w;",
    "}",
  ].join("\n");
