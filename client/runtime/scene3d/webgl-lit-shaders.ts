  // The lit, skinned and crowd shaders of the WebGL2 renderer, a
  // PBR rendering backend for GoSX Scene3D.
  //
  // Provides Cook-Torrance BRDF with per-pixel lighting, replacing
  // the legacy vertex-color renderer for WebGL2-capable browsers.
  //
  // This file ships as the lazily fetched bootstrap-feature-scene3d-webgl.js
  // chunk. A WebGPU-capable browser never runs it, so it must not load until
  // the mount path picks WebGL, or until a WebGPU device loss forces the
  // fallback ladder down to WebGL. See 26j-feature-scene3d-webgl-prefix.js
  // for the symbols the base chunk bridges in, and 16c-scene-shared-pbr.ts
  // for the backend-agnostic helpers that stayed eager.

  /**
   * @typedef {object} GoSXSceneWebGLRenderer
   * @property {(bundle: object, frame?: number) => void} render
   * @property {() => void} dispose
   */

  // --- PBR Shader Sources ---

  // Joint palette for skinned vertex shaders. Rigs of up to 64 joints use the
  // u_jointMatrices uniform array. Larger rigs (up to SCENE_MAX_SKIN_JOINTS)
  // set u_jointTexCount > 0 and read the palette from a float texture, four
  // RGBA32F texels per matrix on row 0, so the uniform-vector budget stays flat.
  const SCENE_UNIFORM_SKIN_JOINTS = 64;
  const SCENE_MAX_SKIN_JOINTS = 256;
  const SCENE_GLSL_JOINT_PALETTE = "uniform mat4 u_jointMatrices[64];\nuniform highp sampler2D u_jointTexture;\nuniform int u_jointTexCount;\nmat4 gosxJointMatrix(int j){if(u_jointTexCount>0){int x=j*4;return mat4(texelFetch(u_jointTexture,ivec2(x,0),0),texelFetch(u_jointTexture,ivec2(x+1,0),0),texelFetch(u_jointTexture,ivec2(x+2,0),0),texelFetch(u_jointTexture,ivec2(x+3,0),0));}return u_jointMatrices[j];}";
  // GLSL ES 1.00 sources (no texelFetch) keep the 64-joint uniform array only.
  const SCENE_GLSL_JOINT_PALETTE_LEGACY = "uniform mat4 u_jointMatrices[64];\nmat4 gosxJointMatrix(int j){return u_jointMatrices[j];}";
  const SCENE_GLSL_TANGENT_FRAME = "vec3 t=m*a_tangent.xyz;vec3 N=v_normal;vec3 tangentFrame=t-N*dot(N,t);vec3 tangentAxis=abs(N.x)<0.8?vec3(1,0,0):vec3(0,1,0);vec3 T=normalize(dot(tangentFrame,tangentFrame)>1e-12?tangentFrame:tangentAxis-N*dot(N,tangentAxis));";
  const SCENE_GLSL_PBR_VOUT = "out vec3 v_worldPosition;\nout vec3 v_normal;\nout vec2 v_uv;\nout vec3 v_tangent;\nout vec3 v_bitangent;\nflat out vec4 v_instanceColor;";
  const SCENE_GLSL_PBR_VIN = "in vec3 a_position;\nin vec3 a_normal;\nin vec2 a_uv;\nin vec4 a_tangent;";
  const SCENE_GLSL_CROWD_CULLED = "bool gosxCrowdCulled(mat4 m){vec3 p=m[3].xyz;return dot(u_crowdCut[0].xyz,p)+u_crowdCut[0].w>0.0||dot(u_crowdCut[1].xyz,p)+u_crowdCut[1].w>0.0;}";
  const SCENE_GLSL_CROWD_JOINT = "mat4 gosxCrowdJoint(int joint,int row){int x=joint*4;return mat4(texelFetch(u_crowdAtlas,ivec2(x,row),0),texelFetch(u_crowdAtlas,ivec2(x+1,row),0),texelFetch(u_crowdAtlas,ivec2(x+2,row),0),texelFetch(u_crowdAtlas,ivec2(x+3,row),0));}";
  const SCENE_GLSL_AFFINE_NORMAL = "vec4 gosxAffineNormal(mat3 m,vec3 n){vec3 e=max(max(abs(m[0]),abs(m[1])),abs(m[2]));float s=max(e.x,max(e.y,e.z));mat3 a=m/s;vec3 x=cross(a[1],a[2]),y=cross(a[2],a[0]),z=cross(a[0],a[1]);float d=dot(a[0],x);if(!(s>0.)||abs(d)<=1e-12)return vec4(normalize(n),1.);float o=sign(d);return vec4(normalize(mat3(x,y,z)*n*o),o);}";

  const SCENE_PBR_VERTEX_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "",
    SCENE_GLSL_PBR_VIN,
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform mat4 u_modelMatrix;",
    "",
    SCENE_GLSL_PBR_VOUT,
    "",
    SCENE_GLSL_AFFINE_NORMAL,
    "",
    "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}",
    "",
    "void main() {",
    "vec3 gosxPosition = a_position;",
    "vec3 gosxNormal = a_normal;",
    "vec2 gosxUV = a_uv;",
    "gosxApplyCustomVertex(gosxPosition, gosxNormal, gosxUV);",
    "vec4 gosxWorldPosition = u_modelMatrix * vec4(gosxPosition, 1.0);",
    "mat3 m=mat3(u_modelMatrix);vec4 q=gosxAffineNormal(m,gosxNormal);",
    "v_worldPosition = gosxWorldPosition.xyz;",
    "v_normal=q.xyz;",
    "v_uv = gosxUV;",
    "",
    SCENE_GLSL_TANGENT_FRAME,
    "vec3 B=cross(N,T)*a_tangent.w*q.w;",
    "v_tangent = T;",
    "v_bitangent = B;",
    "v_instanceColor = vec4(1.0);",
    "",
    "gl_Position = u_projectionMatrix * u_viewMatrix * gosxWorldPosition;",
    "}",
  ].join("\n");

  const SCENE_GLSL_ENCODE_SRGB = `vec3 gosxEncodeSRGB(vec3 radiance) {
    vec3 c = max(radiance, vec3(0.0));
    return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308)));
  }`;
  const SCENE_PBR_FRAGMENT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "#define GOSX_HDR_IBL 1", // 0: off, 1: image lighting and occlusion maps, 2: occlusion maps only
    "#define GOSX_PBR_LOBE_MAPS 0",
    SCENE_GLSL_ENCODE_SRGB,
    "",
    "in vec3 v_worldPosition;",
    "in vec3 v_normal;",
    "in vec2 v_uv;",
    "in vec3 v_tangent;",
    "in vec3 v_bitangent;",
    "flat in vec4 v_instanceColor;",
    "",
    // Camera
    "uniform vec3 u_cameraPosition;",
    "uniform mat4 u_viewMatrix;",
    "",
    // Material
    "uniform vec3 u_albedo;",
    "uniform float u_roughness;",
    "uniform float u_metalness;",
    "uniform float u_clearcoat;",
    "uniform float u_sheen;",
    "uniform float u_transmission;",
    "uniform float u_iridescence;",
    "uniform float u_anisotropy;",
    "uniform float u_clearcoatRoughness;",
    "uniform float u_clearcoatNormalScale;",
    "uniform vec3 u_sheenColor;",
    "uniform float u_sheenRoughness;",
    "uniform float u_iridescenceIOR;",
    "uniform float u_iridescenceThicknessMin;",
    "uniform float u_iridescenceThicknessMax;",
    "uniform float u_anisotropyRotation;",
    "uniform mat4 u_modelMatrix;",
    "uniform vec3 u_specularF0;",
    "uniform float u_specularF90;",
    "uniform vec3 u_specularColorLog;",
    "uniform float u_emissive;",
    "uniform vec3 u_emissiveColor;",
    "uniform bool u_hasEmissiveColor;",
    "uniform float u_normalScale; uniform vec2 u_normalUVScale;",
    "uniform float u_occlusionStrength;",
    "uniform vec3 u_rimColor;",
    "uniform float u_rimPower;",
    "uniform float u_rimStrength;",
    "uniform float u_opacity;",
    "uniform float u_alphaCutoff;",
    // Vessel cutaway: planes in world space, a point with dot(n,p)+w>0 is cut. [0] decks above (dithered by u_cut[2].x, 0 hides), [1] hull section.
    "uniform vec4 u_cut[3];",
    "uniform bool u_unlit;",
    "",
    // Texture maps
    "uniform sampler2D u_albedoMap;",
    "uniform sampler2D u_normalMap;",
    "uniform sampler2D u_roughnessMap;",
    "uniform sampler2D u_metalnessMap;",
    "#if GOSX_HDR_IBL",
    "uniform sampler2D u_occlusionMap;",
    "#endif",
    "uniform sampler2D u_emissiveMap;",
    "uniform sampler2D u_specularIntensityMap;",
    "uniform sampler2D u_specularColorMap;",
    "uniform bool u_hasAlbedoMap;",
    "uniform bool u_hasNormalMap;",
    "uniform bool u_hasRoughnessMap;",
    "uniform vec2 u_specularAA;",
    "uniform bool u_hasMetalnessMap;",
    "#if GOSX_HDR_IBL",
    "uniform bool u_hasOcclusionMap;",
    "#endif",
    "uniform bool u_hasEmissiveMap;",
    "uniform bool u_hasSpecularIntensityMap;",
    "uniform bool u_hasSpecularColorMap;",
    "uniform int u_pbrLobeMapMask;",
    "uniform vec4 u_diffuseTransmission;",
    "",
    // Lights (max 8)
    "uniform int u_lightCount;",
    "uniform int u_lightTypes[8];",
    "uniform vec3 u_lightPositions[8];",
    "uniform vec3 u_lightDirections[8];",
    "uniform vec3 u_lightColors[8];",
    "uniform float u_lightIntensities[8];",
    "uniform float u_lightRanges[8];",
    "uniform float u_lightDecays[8];",
    "uniform float u_lightAngles[8];",
    "uniform float u_lightPenumbras[8];",
    "uniform vec3 u_lightGroundColors[8];",
    "",
    // Environment
    "uniform vec3 u_ambientColor; uniform int u_lightModel; uniform vec4 u_probeSH[7];",
    "uniform float u_ambientIntensity;",
    "uniform vec3 u_skyColor;",
    "uniform float u_skyIntensity;",
    "uniform vec3 u_groundColor;",
    "uniform float u_groundIntensity;",
    "uniform sampler2D u_envMap;",
    "uniform bool u_hasEnvMap;",
    "uniform float u_envMapMaxLod;",
    "#if GOSX_HDR_IBL == 1",
    "uniform samplerCube u_iblIrradiance;",
    "uniform samplerCube u_iblRadiance;",
    "uniform sampler2D u_iblBRDFLUT;",
    "uniform bool u_hasIBL;",
    "uniform float u_iblRadianceMaxLod;",
    "#endif",
    "uniform float u_envIntensity;",
    "uniform float u_envRotation;",
    "",
    // Two lights, each with up to four depth-array cascade layers.
    "uniform highp sampler2DArray u_shadowMap0;",
    "uniform mat4 u_lightSpaceMatrices0[4];",
    "uniform float u_shadowCascadeSplits0[4];",
    "uniform int u_shadowCascades0;",
    "uniform bool u_hasShadow0;",
    "uniform float u_shadowBias0[4];",
    "uniform float u_shadowSoftness0;",
    // Static layer (array layer u_shadowCascades0): x is 1 when it holds a map, y its depth bias.
    "uniform mat4 u_staticShadowMatrix0;",
    "uniform vec2 u_staticShadow0;",
    "",
    "uniform highp sampler2DArray u_shadowMap1;",
    "uniform mat4 u_lightSpaceMatrices1[4];",
    "uniform float u_shadowCascadeSplits1[4];",
    "uniform int u_shadowCascades1;",
    "uniform bool u_hasShadow1;",
    "uniform float u_shadowBias1[4];",
    "uniform float u_shadowSoftness1;",
    "uniform mat4 u_staticShadowMatrix1;",
    "uniform vec2 u_staticShadow1;",
    "",
    // Per-object shadow receive control
    "uniform bool u_receiveShadow;",
    "",
    // Shadow-casting light indices — maps shadow slot to light array index.
    "uniform int u_shadowLightIndex0;",
    "uniform int u_shadowLightIndex1;",
    "",
    // Exposure and tone mapping control.
    "uniform float u_exposure;",
    "uniform int u_toneMapMode;",
    "uniform int u_outputLinear;",
    "",
    // Fog
    "uniform int u_hasFog;",
    "uniform float u_fogDensity;",
    "uniform vec3 u_fogColor;",
    "",
    "layout(location=0) out vec4 fragColor;",
    "layout(location=1) out vec4 gosxSpecularOutput;",
    "",
    "const float PI = 3.14159265359;",
    "",
    "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}",
    "",
    // Poisson disk taps used for both the PCSS blocker search and the final
    // PCF filter. 8 taps provide a stable penumbra estimate without pushing
    // WebGL2 fragment register pressure too high.
    "const vec2 kPoissonDisk8[8] = vec2[](",
    "    vec2(-0.94201624, -0.39906216),",
    "    vec2( 0.94558609, -0.76890725),",
    "    vec2(-0.09418410, -0.92938870),",
    "    vec2( 0.34495938,  0.29387760),",
    "    vec2(-0.91588581,  0.45771432),",
    "    vec2(-0.81544232, -0.87912464),",
    "    vec2( 0.38277543,  0.27676845),",
    "    vec2( 0.97484398,  0.75648379)",
    ");",
    "",
    // PCSS (Percentage-Closer Soft Shadows) with PCF fallback.
    // The softness parameter is interpreted as a combined (light-size /
    // world-units) hint: when > 0 we do a blocker search, estimate the
    // penumbra from the receiver-to-blocker distance, and then PCF with a
    // filter radius scaled to the penumbra. When softness is 0 we skip the
    // search and take the four compared taps below.
    // Match WebGPU's linear comparison filter without a seventeenth sampler.
    // A receiver clamped to the far plane must pass against a cleared texel (1 <= 1).
    // Blend the four comparisons in each 2 by 2 footprint. Flip the WebGPU tap
    // offsets vertically to account for the different texture origin.
    "const vec2 kShadowHard4[4] = vec2[](vec2(0.85, -0.35), vec2(-0.85, 0.35), vec2(-0.35, -0.85), vec2(0.35, 0.85));",
    "float shadowLit(highp sampler2DArray shadowMap, ivec2 texel, int layer, ivec2 last, float reference) {",
    "    return reference <= texelFetch(shadowMap, ivec3(clamp(texel, ivec2(0), last), layer), 0).r ? 1.0 : 0.0;",
    "}",
    "float shadowTap(highp sampler2DArray shadowMap, vec2 uv, int layer, float reference) {",
    "    ivec2 size = textureSize(shadowMap, 0).xy;",
    "    vec2 at = clamp(uv, vec2(0.0), vec2(1.0)) * vec2(size) - 0.5;",
    "    ivec2 t = ivec2(floor(at));",
    "    vec2 f = at - vec2(t);",
    "    ivec2 last = size - ivec2(1);",
    "    return mix(mix(shadowLit(shadowMap, t, layer, last, reference), shadowLit(shadowMap, t + ivec2(1, 0), layer, last, reference), f.x),",
    "               mix(shadowLit(shadowMap, t + ivec2(0, 1), layer, last, reference), shadowLit(shadowMap, t + ivec2(1, 1), layer, last, reference), f.x), f.y);",
    "}",
    "",
    "float shadowIGN(vec2 pixel) {",
    "    return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));",
    "}",
    "",
    "float shadowFactor(highp sampler2DArray shadowMap, int layer, mat4 lightSpaceMatrix, float bias, float softness, bool clampDepth) {",
    "    vec4 lightSpacePos = lightSpaceMatrix * vec4(v_worldPosition, 1.0);",
    "    if (lightSpacePos.w <= 0.0) return 1.0;",
    "    vec3 projCoords = lightSpacePos.xyz / lightSpacePos.w;",
    "    if (projCoords.x < -1.0 || projCoords.x > 1.0 ||",
    "        projCoords.y < -1.0 || projCoords.y > 1.0) return 1.0;",
    // The static layer clamps depth: a receiver past its far plane lies behind every static caster.
    "    if (clampDepth) projCoords.z = clamp(projCoords.z, -1.0, 1.0);",
    "    else if (projCoords.z < -1.0 || projCoords.z > 1.0) return 1.0;",
    "    projCoords = projCoords * 0.5 + 0.5;",
    "",
    "    float receiverDepth = projCoords.z;",
    "    float texelSize = 1.0 / float(textureSize(shadowMap, 0).x);",
    "",
    // Hard-shadow fast path.
    "    if (softness <= 0.0001) {",
    "        float lit = 0.0;",
    "        for (int i = 0; i < 4; i++) lit += shadowTap(shadowMap, projCoords.xy + kShadowHard4[i] * texelSize, layer, clamp(receiverDepth - bias, 0.0, 1.0));",
    "        return lit * 0.25;",
    "    }",
    "",
    // --- Blocker search ---
    // Sample a disk sized by the light's shadow-space \"size\" (softness)
    // and average the depth of taps that are behind the receiver. These
    // are the occluders contributing to the penumbra.
    "    float noiseAngle = shadowIGN(gl_FragCoord.xy) * (2.0 * PI);",
    "    float noiseCos = cos(noiseAngle), noiseSin = sin(noiseAngle);",
    "    float blockerRadius = max(1.0, softness * 32.0);",
    "    float blockerDepthSum = 0.0;",
    "    float blockerCount = 0.0;",
    "    for (int i = 0; i < 8; i++) {",
    "        vec2 disk = kPoissonDisk8[i];",
    "        vec2 rotatedDisk = vec2(disk.x * noiseCos - disk.y * noiseSin, disk.x * noiseSin + disk.y * noiseCos);",
    "        vec2 offset = rotatedDisk * texelSize * blockerRadius;",
    "        float d = texture(shadowMap, vec3(projCoords.xy + offset, float(layer))).r;",
    "        if (receiverDepth - bias > d) {",
    "            blockerDepthSum += d;",
    "            blockerCount += 1.0;",
    "        }",
    "    }",
    "",
    // No blockers: fully lit.
    "    if (blockerCount < 0.5) {",
    "        return 1.0;",
    "    }",
    "",
    "    float avgBlockerDepth = blockerDepthSum / blockerCount;",
    "",
    // --- Penumbra estimate ---
    // penumbra = (receiver - blocker) / blocker * lightSize.
    // Guard blocker against zero to avoid division by near-plane epsilon.
    "    float penumbra = (receiverDepth - avgBlockerDepth) * softness / max(avgBlockerDepth, 1e-4);",
    "",
    // --- PCF with penumbra-scaled radius ---
    "    float filterRadius = max(1.0, clamp(penumbra * 128.0, 1.0, softness * 96.0));",
    "    int filterTapCount = filterRadius < 2.0 ? 4 : (filterRadius < 8.0 ? 6 : 8);",
    "    float shadow = 0.0;",
    "    for (int i = 0; i < 8; i++) {",
    "        if (i >= filterTapCount) break;",
    "        vec2 disk = kPoissonDisk8[i];",
    "        vec2 rotatedDisk = vec2(disk.x * noiseCos - disk.y * noiseSin, disk.x * noiseSin + disk.y * noiseCos);",
    "        vec2 offset = rotatedDisk * texelSize * filterRadius;",
    "        float d = texture(shadowMap, vec3(projCoords.xy + offset, float(layer))).r;",
    "        shadow += (receiverDepth - bias > d) ? 0.0 : 1.0;",
    "    }",
    "    return shadow / float(filterTapCount);",
    "}",
    "",
    // Cascaded-shadow dispatchers for up to 4 cascades per slot.
    // View-space positive depth is compared against u_shadowCascadeSplits*[c],
    // where split[c] is the far plane of cascade c. The array layer may
    // vary per fragment; the sampler itself is fixed for each light.
    "float shadowFactorSlot0(float viewDepth) {",
    "    int c = 0;",
    "    if (u_shadowCascades0 >= 2 && viewDepth >= u_shadowCascadeSplits0[0]) c = 1;",
    "    if (u_shadowCascades0 >= 3 && viewDepth >= u_shadowCascadeSplits0[1]) c = 2;",
    "    if (u_shadowCascades0 >= 4 && viewDepth >= u_shadowCascadeSplits0[2]) c = 3;",
    // One loop, one inlined shadowFactor: pass 0 is the cascade, pass 1 the static layer (array layer u_shadowCascades0).
    // Two inlined copies per light overran the D3D11 shader compile and drew a black frame.
    "    float lit = 1.0;",
    "    for (int k = 0; k < 2; k++) {",
    "        bool st = (k == 1);",
    "        if (st && u_staticShadow0.x <= 0.5) break;",
    "        int layer = st ? u_shadowCascades0 : c;",
    "        mat4 ls = st ? u_staticShadowMatrix0 : u_lightSpaceMatrices0[c];",
    "        float bias = st ? u_staticShadow0.y : u_shadowBias0[c];",
    "        lit = min(lit, shadowFactor(u_shadowMap0, layer, ls, bias, u_shadowSoftness0, st));",
    "    }",
    "    return lit;",
    "}",
    "",
    "float shadowFactorSlot1(float viewDepth) {",
    "    int c = 0;",
    "    if (u_shadowCascades1 >= 2 && viewDepth >= u_shadowCascadeSplits1[0]) c = 1;",
    "    if (u_shadowCascades1 >= 3 && viewDepth >= u_shadowCascadeSplits1[1]) c = 2;",
    "    if (u_shadowCascades1 >= 4 && viewDepth >= u_shadowCascadeSplits1[2]) c = 3;",
    // One loop, one inlined shadowFactor: pass 0 is the cascade, pass 1 the static layer (array layer u_shadowCascades1).
    // Two inlined copies per light overran the D3D11 shader compile and drew a black frame.
    "    float lit = 1.0;",
    "    for (int k = 0; k < 2; k++) {",
    "        bool st = (k == 1);",
    "        if (st && u_staticShadow1.x <= 0.5) break;",
    "        int layer = st ? u_shadowCascades1 : c;",
    "        mat4 ls = st ? u_staticShadowMatrix1 : u_lightSpaceMatrices1[c];",
    "        float bias = st ? u_staticShadow1.y : u_shadowBias1[c];",
    "        lit = min(lit, shadowFactor(u_shadowMap1, layer, ls, bias, u_shadowSoftness1, st));",
    "    }",
    "    return lit;",
    "}",
    "vec2 gosxHardTap(int i) { return kShadowHard4[i % 4]; }",
    SCENE_WEBGL_SHADOW_ATLAS_GLSL,
    "",
    "vec3 rotateEnvY(vec3 dir, float radians) {",
    "    float c = cos(radians);",
    "    float s = sin(radians);",
    "    return vec3(dir.x * c + dir.z * s, dir.y, -dir.x * s + dir.z * c);",
    "}",
    "",
    "vec2 envEquirectUV(vec3 dir) {",
    "    vec3 d = normalize(dir);",
    "    return vec2(atan(d.z, d.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI);",
    "}",
    "",
    // Point light distance attenuation.
    "float pointLightAttenuation(float distance, float range, float decay) {",
    "    if (range > 0.0) {",
    "        float ratio = clamp(1.0 - pow(distance / range, 4.0), 0.0, 1.0);",
    "        return ratio * ratio / max(pow(distance, decay), 0.0001);",
    "    }",
    "    return 1.0 / max(pow(distance, decay), 0.0001);",
    "}",
    "",
    "float gsxSpecularRoughness(vec3 n, float r, vec2 aa) {",
    "    vec3 dx = dFdx(n), dy = dFdy(n);",
    "    float kernel = min(2.0 * aa.x * (dot(dx, dx) + dot(dy, dy)), aa.y);",
    "    return kernel > 0.0 ? sqrt(sqrt(min(r*r*r*r + kernel, 1.0))) : r;",
    "}",
    "vec4 gosxLobeMap(int layer, vec2 uv) {",
    "#if defined(GOSX_PBR_LOBE_MAPS) && GOSX_PBR_LOBE_MAPS",
    "    return texture(u_pbrLobeMaps, vec3(uv, float(layer)));",
    "#else",
    "    return vec4(0.0);",
    "#endif",
    "}",
    GLSL_BRDF, GLSL_AREA_LIGHTS,
    GLSL_TRANSMISSION,
    "void main() {",
    "    if (dot(u_cut[1].xyz, v_worldPosition) + u_cut[1].w > 0.0) discard;",
    "    if (dot(u_cut[0].xyz, v_worldPosition) + u_cut[0].w > 0.0 && fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= u_cut[2].x) discard;",
    "    gosxSpecularOutput = vec4(0.0);",
    GLSL_RELIEF_INPUT,
    "    vec3 albedo = u_albedo;",
    "    albedo *= v_instanceColor.rgb;",
    "    float texAlpha = 1.0;",
    "    if (u_hasAlbedoMap) {",
    "        vec4 texAlbedo = texture(u_albedoMap, materialUV);",
    "        albedo *= texAlbedo.rgb;",
    "        texAlpha = texAlbedo.a;",
    "    }",
    "",
    "    vec3 orm = vec3(1.0); float roughness = u_roughness;",
    "    if (u_hasRoughnessMap) {",
    "        orm = texture(u_roughnessMap, materialUV).rgb; roughness *= orm.g;",
    "    }",
    "    roughness = clamp(roughness, 0.04, 1.0);",
    "    float volumePathLength = volumeThickness(materialUV) * volumeThicknessScale(u_modelMatrix);",
    "",
    "    float metalness = u_metalness;",
    "    if (packedORM) { metalness *= orm.b; } else if (u_hasMetalnessMap) {",
    "        metalness *= texture(u_metalnessMap, materialUV).b;",
    "    }",
    "    metalness = clamp(metalness, 0.0, 1.0);",
    "",
    // Alpha-mask coverage: material opacity * clamped instance/vertex alpha
    // * base-color texel alpha (texel alpha defaults to 1 with no map).
    // Negative cutoff is the disabled sentinel; an exact match survives.
    // v_instanceColor is flat-interpolated: perspective-correct smooth
    // interpolation can drift alpha below an exact cutoff mid-triangle.
    "    float coverage = u_opacity * clamp(v_instanceColor.a, 0.0, 1.0) * texAlpha;",
    "    bool masked = u_alphaCutoff >= 0.0;",
    "    float blendTexAlpha = u_alphaCutoff < -1.5 ? texAlpha : 1.0;",
    "    if (masked && coverage < u_alphaCutoff) {",
    "        discard;",
    "    }",
    "",
    "    float ambientOcclusion = packedORM ? mix(1.0, orm.r, clamp(u_occlusionStrength, 0.0, 1.0)) : 1.0;",
    "#if GOSX_HDR_IBL",
    "    if (u_hasOcclusionMap) {",
    // KHR occlusion contract: occludedColor = mix(color, color * sample,
    // strength) — i.e. the sampled AO blends toward full strength rather
    // than always applying at 100%.
    "        float occlusionSample = clamp(texture(u_occlusionMap, materialUV).r, 0.0, 1.0);",
    "        ambientOcclusion = mix(1.0, occlusionSample, clamp(u_occlusionStrength, 0.0, 1.0));",
    "    }",
    "#endif",
    "",
    // Emission: when the material carries an authored emissive colour
    // factor (u_hasEmissiveColor — every glTF-imported material sets this,
    // even to black) emission is emissiveFactor * emissiveTexture(if any),
    // times the KHR_materials_emissive_strength multiplier (u_emissive) —
    // NEVER albedo. Hand-authored materials that only ever set the scalar
    // `emissive` glow knob and never an emissive colour keep their
    // pre-existing albedo-tinted glow (u_hasEmissiveColor == false), so
    // this fix changes nothing for that authoring style.
    "    float emissiveStrength = u_emissive;",
    "    vec3 emissiveColor;",
    "    if (u_hasEmissiveColor) {",
    "        emissiveColor = u_emissiveColor;",
    "        if (u_hasEmissiveMap) {",
    "            emissiveColor *= texture(u_emissiveMap, materialUV).rgb;",
    "        }",
    "    } else if (u_hasEmissiveMap) {",
    "        emissiveColor = texture(u_emissiveMap, materialUV).rgb;",
    "    } else {",
    "        emissiveColor = albedo;",
    "    }",
    "",
    // Unlit path: output albedo directly.
    "    if (u_unlit) {",
    "        vec3 color = albedo + emissiveColor * emissiveStrength;",
    "        float opacity = u_opacity;",
    "        gosxApplyCustomFragment(color, opacity, normalize(v_normal), v_worldPosition, materialUV);",
    "        fragColor = vec4(min(u_outputLinear == 0 ? gosxEncodeSRGB(color) : color, 65000.0), masked ? 1.0 : opacity * v_instanceColor.a * blendTexAlpha);",
    "        gosxSpecularOutput = vec4(0.0, 0.0, 0.0, fragColor.a);",
    "        return;",
    "    }",
    "",
    // Resolve per-pixel normal via TBN matrix.
    "    vec3 N = normalize(v_normal);",
    "    if (!gl_FrontFacing) {",
    "        N = -N;",
    "    }",
    "    if (u_hasNormalMap) {",
    "        vec3 T = normalize(v_tangent);",
    "        vec3 B = normalize(v_bitangent) * (gl_FrontFacing ? 1.0 : -1.0);",
    "        mat3 TBN = mat3(T, B, N);",
    "        vec3 mapNormal = texture(u_normalMap, materialUV * u_normalUVScale).rgb * 2.0 - 1.0;",
    "        mapNormal.xy *= u_normalScale;",
    "        N = normalize(TBN * mapNormal);",
    "    }",
    "    roughness = gsxSpecularRoughness(N, roughness, u_specularAA);",
    "    float surfaceClearcoat = u_clearcoat, surfaceClearcoatRoughness = u_clearcoatRoughness, surfaceSheen = u_sheen, surfaceTransmission = u_transmission;",
    "    vec3 V = normalize(u_cameraPosition - v_worldPosition);",
    "    float NoV = max(dot(N, V), 0.0);",
    "",
    // Fresnel reflectance at normal incidence — the material's authored
    // dielectric F0 = ((ior-1)/(ior+1))^2 blended with metallic albedo.
    // The authored KHR specular factors refine the dielectric lane:
    // u_specularF0 is min(IOR F0 * linear specularColor, 1) * intensity and
    // u_specularF90 is the intensity itself, both prepared CPU-side so the
    // upload is always finite and bounded to [0, 1]. Shading consumes only
    // these effective uniforms. The metallic mix keeps its exact
    // fully-metal branch so a metal never reads the dielectric lane.
    "    vec3 specF0 = u_specularF0;",
    "    float specF90 = u_specularF90;",
    // The specular-intensity texture scales the whole authored dielectric
    // lobe: alpha-only sample, multiplying BOTH shared factors before the
    // metallic mix so direct light, the diffuse weight and split-sum IBL all
    // honour it while the fully-metal branch stays independent.
    "    if (u_hasSpecularIntensityMap) {",
    "        float specTex = texture(u_specularIntensityMap, materialUV).a;",
    "        specF0 *= specTex;",
    "        specF90 *= specTex;",
    "    }",
    // The specular-colour texture multiplies the authored HDR linear colour
    // into the dielectric F0 BEFORE the metallic mix, reconstructing
    // min(IOR F0 * authored colour, 1) * combined intensity per channel in
    // log space so a finite HDR coefficient never overflows float32. The
    // sample reads linear RGB from the sRGB-decoded texture and ignores
    // alpha. An exactly-1 texel keeps the untextured result bit-for-bit, an
    // exact-zero texel yields exact-zero F0, and the -1e30 sentinel maps to
    // exact zero. specF90 already carries the intensity-map alpha.
    "    if (u_hasSpecularColorMap) {",
    "        vec3 texColor = texture(u_specularColorMap, materialUV).rgb;",
    "        vec3 texF0 = vec3(0.0);",
    "        if (texColor.r == 1.0) { texF0.r = specF0.r; }",
    "        else if (texColor.r > 0.0 && u_specularColorLog.r > -1e29) { texF0.r = exp2(min(u_specularColorLog.r + log2(texColor.r), 0.0)) * specF90; }",
    "        if (texColor.g == 1.0) { texF0.g = specF0.g; }",
    "        else if (texColor.g > 0.0 && u_specularColorLog.g > -1e29) { texF0.g = exp2(min(u_specularColorLog.g + log2(texColor.g), 0.0)) * specF90; }",
    "        if (texColor.b == 1.0) { texF0.b = specF0.b; }",
    "        else if (texColor.b > 0.0 && u_specularColorLog.b > -1e29) { texF0.b = exp2(min(u_specularColorLog.b + log2(texColor.b), 0.0)) * specF90; }",
    "        specF0 = texF0;",
    "    }",
    "    vec3 F0 = mix(specF0, albedo, metalness);",
    "    float F90 = mix(specF90, 1.0, metalness);",
    "    if (metalness >= 1.0) {",
    "        F0 = albedo;",
    "        F90 = 1.0;",
    "    }",
    "",
    // Accumulate direct lighting.
    "    vec3 geoN = gl_FrontFacing ? normalize(v_normal) : -normalize(v_normal);",
    "    vec3 baseT = normalize(v_tangent);",
    "    vec3 baseB = normalize(v_bitangent);",
    "    vec3 gosxLobeResult = gosxSetupLobes(geoN, N, baseT, baseB, materialUV, surfaceClearcoatRoughness, u_clearcoatNormalScale, u_sheenRoughness, u_sheenColor, surfaceSheen, u_iridescenceThicknessMin, u_iridescenceThicknessMax, u_anisotropy, u_anisotropyRotation, surfaceTransmission, u_pbrLobeMapMask);",
    "    surfaceClearcoatRoughness = gosxLobeResult.x;",
    "    float transmission = gosxLobeResult.y * (1.0 - metalness);",
    "    vec4 thin = gosxDiffuseTransmission(materialUV, u_diffuseTransmission, u_pbrLobeMapMask);",
    "    vec3 frontAlbedo = albedo * (1.0 - thin.a), tint = thin.rgb * thin.a, envAlbedo = frontAlbedo + tint;",
    "    vec3 back = tint * (1.0 - metalness) * (1.0 - transmission) * (1.0 - max(specF0.x, max(specF0.y, specF0.z)));",
    "    float iridescence = clamp(u_iridescence, 0.0, 1.0);",
    "    if (iridescence > 0.0001) { F0 = mix(F0, gosxThinFilm(mix(1.0, 1.5, clamp(surfaceClearcoat, 0.0, 1.0)), u_iridescenceIOR, gosxLobeResult.z, F0, NoV), iridescence); }",
    "    GosxLayer gosxLayer = gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness);",
    "    vec3 Lo = vec3(0.0); vec3 indirectLight = vec3(0.0);",
    "    if (u_probeSH[6].w > 0.0) {",
    "        vec4 linearSH = vec4(N, 1.0); vec4 quadraticSH = N.xyzz * N.yzzx;",
    "        vec3 probeDiffuse = max(vec3(0.0), vec3(dot(u_probeSH[0], linearSH), dot(u_probeSH[1], linearSH), dot(u_probeSH[2], linearSH)) + vec3(dot(u_probeSH[3], quadraticSH), dot(u_probeSH[4], quadraticSH), dot(u_probeSH[5], quadraticSH)) + u_probeSH[6].rgb * (N.x * N.x - N.y * N.y));",
    "        if (u_lightModel == 1) { indirectLight += probeDiffuse; } else { Lo += envAlbedo * probeDiffuse; }",
    "    }",
    "    vec3 specularRadiance = vec3(0.0);",
    "    vec3 specularEnvironment = vec3(0.0);",
    "",
    // View-space positive depth of this fragment — used to pick a cascade
    // in shadowFactorSlot*(). Light-space transforms already happen per
    // cascade inside shadowFactor(); this extra multiply per fragment is
    // cheap and isolates CSM logic to the fragment shader.
    "    float viewDepth = -(u_viewMatrix * vec4(v_worldPosition, 1.0)).z;",
    "",
    "    for (int i = 0; i < 8; i++) {",
    "        if (i >= u_lightCount) break;",
    "",
    "        int lightType = u_lightTypes[i];",
    "        vec3 lightColor = u_lightColors[i];",
    "        float intensity = u_lightIntensities[i];",
    "",
    // Ambient light (type 0): add flat contribution, no BRDF.
    "        if (lightType == 0) {",
    "            if ((int(u_probeSH[6].w) & (1 << i)) != 0) continue;",
    "            if (u_lightModel == 1) { indirectLight += lightColor * intensity; } else { Lo += envAlbedo * lightColor * intensity; }",
    "            continue;",
    "        }",
    "",
    // Hemisphere light (type 4): sky/ground blend based on normal Y.
    "        if (lightType == 4) {",
    "            float hBlend = N.y * 0.5 + 0.5;",
    "            vec3 hemiColor = mix(u_lightGroundColors[i], lightColor, hBlend);",
    "            Lo += (mix(lightColor, u_lightGroundColors[i], hBlend) - hemiColor) * intensity * tint * (1.0 - metalness) * (1.0 - transmission);",
    "            if (u_lightModel == 1) { indirectLight += hemiColor * intensity; } else { Lo += envAlbedo * hemiColor * intensity; }",
    "            continue;",
    "        }",
    "",
    "        vec3 L;",
    "        float attenuation = 1.0;",
    "",
    "        if (lightType == 5) {",
    "            vec3 panelSpecular;",
    "            vec3 panel = gosxRectLight(u_lightPositions[i] - v_worldPosition, u_lightDirections[i],",
    "                vec2(u_lightAngles[i],u_lightPenumbras[i]), N, V, frontAlbedo * (1.0 - metalness), back,",
    "                roughness, F0, F90, panelSpecular);",
    "            vec3 faded = lightColor * intensity * gosxRectFade(length(u_lightPositions[i] - v_worldPosition), u_lightRanges[i], u_lightDecays[i]);",
    "            Lo += panel * faded; specularRadiance += panelSpecular * faded;",
    "            continue;",
    "        }",
    "        if (lightType == 1) {",
    // Directional light.
    "            L = normalize(-u_lightDirections[i]);",
    "        } else if (lightType == 3) {",
    // Spot light.
    "            vec3 toLight = u_lightPositions[i] - v_worldPosition;",
    "            float dist = length(toLight);",
    "            L = toLight / max(dist, 0.0001);",
    "",
    // Cone attenuation.
    "            float cosAngle = dot(L, -normalize(u_lightDirections[i]));",
    "            float outerCos = cos(u_lightAngles[i]);",
    "            float innerCos = cos(u_lightAngles[i] * (1.0 - u_lightPenumbras[i]));",
    "            float spotAtten = clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0);",
    "",
    // Distance attenuation (same as point light).
    "            attenuation = pointLightAttenuation(dist, u_lightRanges[i], u_lightDecays[i]) * spotAtten;",
    "        } else {",
    // Point light (type 2).
    "            vec3 toLight = u_lightPositions[i] - v_worldPosition;",
    "            float dist = length(toLight);",
    "            L = toLight / max(dist, 0.0001);",
    "            attenuation = pointLightAttenuation(dist, u_lightRanges[i], u_lightDecays[i]);",
    "        }",
    "",
    "        float NdotL = dot(N, L);",
    "        if (NdotL <= 0.0 && thin.a == 0.0) continue;",
    // Shadow attenuation follows the light associated with each slot.
    "        float shadow = 1.0;",
    "        if (u_receiveShadow && (lightType == 1 || lightType == 3)) {",
    "            if (u_hasShadow0 && i == u_shadowLightIndex0) {",
    "                shadow = shadowFactorSlot0(viewDepth);",
    "            } else if (u_hasShadow1 && i == u_shadowLightIndex1) {",
    "                shadow = shadowFactorSlot1(viewDepth);",
    "            } else {",
    "                shadow = gosxShadowAtlas(i, viewDepth);",
    "            }",
    "        } else if (u_receiveShadow) {",
    "            shadow = gosxShadowAtlas(i, viewDepth);",
    "        }",
    "        if (NdotL <= 0.0) { Lo += back * lightColor * intensity * attenuation * shadow * (-NdotL / PI); continue; }",
    "        vec3 specular;",
    "        vec3 brdf = gosxDirectBRDF(N, V, L, frontAlbedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer, specular);",
    GLSL_RELIEF_SHADOW, "        vec3 radiance = lightColor * intensity * attenuation;",
    "        Lo += brdf * radiance * NdotL * shadow;",
    "        specularRadiance += specular * radiance * NdotL * shadow;",
    "    }", "    if (u_areaCount > 0) { vec3 areaSpecular; Lo += gosxAreaLights(v_worldPosition, N, V, frontAlbedo * (1.0 - metalness), back, roughness, F0, F90, viewDepth, areaSpecular); specularRadiance += areaSpecular; }",
    "",
    // Environment lighting: assetpipe split-sum IBL, legacy equirectangular
    // reflection, then the hemisphere fallback. All inputs here are linear;
    // base-color/emissive transfer functions are resolved by texture formats.
    "    vec3 ambient;",
    "#if GOSX_HDR_IBL == 1",
    "    if (u_hasIBL) {",
    "        ambient = gosxImageLight(N, V, NoV, envAlbedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer, specularEnvironment) * u_envIntensity;",
    "        specularEnvironment *= u_envIntensity;",
    "    } else",
    "#endif",
    "    if (u_hasEnvMap) {",
    "        vec3 Nr = rotateEnvY(N, u_envRotation);",
    "        vec3 Rbent = reflect(-V, gosxAnisoBentNormal(N, V, gosxAnisoB, roughness, gosxAnisoStrength));",
    "        vec3 Rr = rotateEnvY(Rbent, u_envRotation);",
    // Diffuse irradiance stand-in: the loader mipmaps this equirect on
    // upload, so the heaviest mip already averages the whole sphere into a
    // few texels — a cheap substitute for a proper convolved irradiance map,
    // instead of resampling the sharp, unblurred radiance at the normal.
    "        vec3 envIrrad = textureLod(u_envMap, envEquirectUV(Nr), u_envMapMaxLod).rgb;",
    "        vec3 envDiffuse = envIrrad * frontAlbedo;",
    "        if (thin.a > 0.0) envDiffuse += textureLod(u_envMap, envEquirectUV(-Nr), u_envMapMaxLod).rgb * tint;",
    // Specular reflection: walk the mip chain by roughness so rough
    // surfaces blur into the environment instead of mirror-sampling it.
    "        vec3 envSpecular = textureLod(u_envMap, envEquirectUV(Rr), roughness * u_envMapMaxLod).rgb;",
    "        vec3 Fenv = fresnelSchlickRoughness(max(dot(N, V), 0.0), F0, F90, roughness);",
    "        vec3 FdielEnv = fresnelSchlickRoughness(max(dot(N, V), 0.0), specF0, specF90, roughness);",
    "        float kDenv = (1.0 - max(FdielEnv.x, max(FdielEnv.y, FdielEnv.z))) * (1.0 - metalness);",
    "        specularEnvironment = envSpecular * Fenv * (1.0 - roughness * 0.65) * u_envIntensity;",
    "        vec3 envBase = kDenv * envDiffuse * (1.0 - transmission) * u_envIntensity + specularEnvironment;",
    "        float envSheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));",
    "        if (envSheenPeak > 0.0001) {",
    "            float envSheenE = gosxSheenAlbedo(NoV, gosxSheenRoughness);",
    "            float envSheenScale = 1.0 - envSheenPeak * envSheenE;",
    "            vec3 envSheenIBL = gosxSheenColor * envSheenE * envIrrad * u_envIntensity;",
    "            envBase = envBase * envSheenScale + envSheenIBL;",
    "            specularEnvironment = specularEnvironment * envSheenScale + envSheenIBL;",
    "        }",
    "        vec3 Rc = rotateEnvY(reflect(-V, gosxCoatNormal), u_envRotation);",
    "        float NcDotV = max(dot(gosxCoatNormal, V), 0.0);",
    "        ambient = gosxCoatOver(envBase, textureLod(u_envMap, envEquirectUV(Rc), gosxLayer.coatRoughness * u_envMapMaxLod).rgb * u_envIntensity, NcDotV, gosxLayer, specularEnvironment);",
    "    } else {",
    "        float hemi = N.y * 0.5 + 0.5;",
    "        vec3 envDiffuse = u_ambientColor * u_ambientIntensity",
    "                        + u_skyColor * u_skyIntensity * hemi",
    "                        + u_groundColor * u_groundIntensity * (1.0 - hemi);",
    "        vec3 hemiBase = (envDiffuse * frontAlbedo + (u_ambientColor * u_ambientIntensity + u_skyColor * u_skyIntensity * (1.0 - hemi) + u_groundColor * u_groundIntensity * hemi) * tint) * (1.0 - transmission) * (u_lightModel == 1 ? 1.0 - metalness : 1.0);",
    "        if (u_lightModel == 1) {",
    "            float r = clamp(reflect(-V, N).y * 0.5 + 0.5, 0.0, 1.0);",
    "            vec3 skyReflection = u_ambientColor * u_ambientIntensity + mix(u_groundColor * u_groundIntensity, u_skyColor * u_skyIntensity, r);",
    "            specularEnvironment = skyReflection * fresnelSchlickRoughness(NoV, F0, F90, roughness) * (1.0 - roughness * 0.65);",
    "            hemiBase += specularEnvironment;",
    "        }",
    "        float hemiSheenPeak = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z));",
    "        if (hemiSheenPeak > 0.0001) {",
    "            float hemiSheenE = gosxSheenAlbedo(NoV, gosxSheenRoughness);",
    "            float hemiSheenScale = 1.0 - hemiSheenPeak * hemiSheenE;",
    "            vec3 hemiSheenIBL = gosxSheenColor * hemiSheenE * envDiffuse;",
    "            hemiBase = hemiBase * hemiSheenScale + hemiSheenIBL;",
    "            specularEnvironment = specularEnvironment * hemiSheenScale + hemiSheenIBL;",
    "        }",
    "        ambient = gosxCoatOver(hemiBase, envDiffuse, max(dot(gosxCoatNormal, V), 0.0), gosxLayer, specularEnvironment);",
    "    }",
    "    if (!u_hasEnvMap) {",
    "#if GOSX_HDR_IBL == 1",
    "        if (!u_hasIBL) {",
    "#endif",
    "        vec3 reflectedTransmission = transmission * transmissionEnvironment(reflect(-V, N), roughness) * fresnelSchlickRoughness(NoV, specF0, specF90, roughness);",
    "        ambient += reflectedTransmission;",
    "        specularEnvironment += reflectedTransmission;",
    "#if GOSX_HDR_IBL == 1",
    "        }",
    "#endif",
    "    }",
    "    if (u_lightModel == 1) { ambient += indirectLight * envAlbedo * (1.0 - metalness) * (1.0 - transmission); }",
    "#if GOSX_HDR_IBL",
    "    ambient *= ambientOcclusion;",
    "    specularEnvironment *= ambientOcclusion;",
    "#endif",
    "",
    // Emissive contribution.
    "    vec3 emission = emissiveColor * emissiveStrength;",
    "",
    "    vec3 color = ambient + Lo + emission;",
    "    specularRadiance += specularEnvironment;",
    "",
    // Rim light: a fresnel-style glancing-angle highlight, off by default
    // (u_rimStrength == 0 skips the pow() entirely). Additive, so it never
    // darkens the base shading and composites the same way under any tone
    // mapping mode.
    "    if (u_rimStrength > 0.0001) {",
    "        float rim = pow(clamp(1.0 - NoV, 0.0, 1.0), max(u_rimPower, 0.0001)) * u_rimStrength;",
    "        color += u_rimColor * rim;",
    "    }",
    "",
    "    if (transmission > 0.0001) {",
    "        vec3 Ft = fresnelSchlickRoughness(NoV, specF0, specF90, roughness);",
    "        color += transmission * ( vec3(1.0) - Ft) * volumeTransmission(v_worldPosition, N, V, roughness, volumePathLength);",
    "    }",
    "",
    // Exponential fog.
    // Physical atmosphere tints distant opaque geometry toward the sky near the horizon.
    "    if (u_lightModel == 1 && u_opacity >= 0.999) {",
    "        float viewDistance = length(v_worldPosition - u_cameraPosition);",
    "        float horizonWeight = 1.0 - smoothstep(0.0, 0.3, abs(V.y));",
    "        float aerialBlend = horizonWeight * (1.0 - exp(-viewDistance * 0.00015));",
    "        vec3 physicalSkyRadiance = u_skyColor * u_skyIntensity;",
    "        color = mix(color, physicalSkyRadiance, aerialBlend);",
    "        specularRadiance = mix(specularRadiance, physicalSkyRadiance, aerialBlend);",
    "    }",
    "",
    "    if (u_hasFog != 0) {",
    "        float fogDist = length(v_worldPosition - u_cameraPosition);",
    "        float fogFactor = exp(-u_fogDensity * u_fogDensity * fogDist * fogDist);",
    "        fogFactor = clamp(fogFactor, 0.0, 1.0);",
    "        color = mix(u_fogColor, color, fogFactor);",
    "        specularRadiance *= fogFactor;",
    "    }",
    "",
    // Apply exposure exactly once. u_outputLinear == 0 means this shader
    // owns the final display encode (no post-processing tone-mapping pass
    // is active), so it applies exposure itself, right before its own
    // tone-mapping curve below. u_outputLinear == 1 means a post-processing
    // pass owns the encode instead (see applyToneMapping / applyColorGrade
    // in the post-processing pipeline), which applies exposure on the
    // resolved HDR buffer — applying it again here used to multiply the
    // image by exposure^2 whenever a toneMapping post effect was active.
    "    if (u_outputLinear == 0) {",
    "        color *= u_exposure;",
    "    }",
    "",
    // The Hejl-Burgess-Dawson filmic curve already returns display values.
    "    if (u_outputLinear == 0 && u_toneMapMode == 3) {",
    "        vec3 hejl = max(vec3(0.0), color - vec3(0.004));",
    "        color = clamp((hejl * (6.2 * hejl + 0.5)) / (hejl * (6.2 * hejl + 1.7) + 0.06), 0.0, 1.0);",
    "    } else if (u_outputLinear == 0) {",
    "        if (u_toneMapMode == 1) {",
    // ACES filmic.
    "            color = (color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14);",
    "        } else if (u_toneMapMode == 2) {",
    // Reinhard.
    "            color = color / (color + vec3(1.0));",
    "        }",
    // else: mode 0, no curve. The draw target is 8-bit, so it clamps on write;
    // an explicit clamp here would also clamp the post chain, which forces mode
    // 0 and needs values above one for bloom. Half floats end at 65504: more turns black.
    "        color = gosxEncodeSRGB(color);",
    "    }",
    "",
    "    float opacity = u_opacity;",
    "    gosxApplyCustomFragment(color, opacity, N, v_worldPosition, v_uv);",
    "    fragColor = vec4(min(color, 65000.0), masked ? 1.0 : opacity * v_instanceColor.a * blendTexAlpha);",
    "    gosxSpecularOutput = vec4(clamp(specularRadiance, 0.0, 65000.0), fragColor.a);",
    "}",
  ].join("\n");

  // --- Shadow Depth Shader Sources ---

  // Cutaway planes are off when every value is zero.
  const SCENE_NO_CUT = new Float32Array(12); function sceneWebGLWindUpload(gl: any, ip: any, wind: any) { if (ip.uniforms.wind === undefined) ip.uniforms.wind = gl.getUniformLocation(ip.program, "u_wind[0]"); if (ip.uniforms.wind) gl.uniform4fv(ip.uniforms.wind, window.__gosx_scene3d_terrain_api ? window.__gosx_scene3d_terrain_api.windFor(wind) : SCENE_NO_CUT); } // Environment.Wind for any program that declares u_wind; wind is the batch sway (terrain.ts sceneWindFor)
  const SCENE_SHADOW_VERTEX_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec3 a_position;",
    "uniform mat4 u_lightViewProjection;",
    // Retained geometry casts from model-space vertices, so the shadow
    // pass must apply the caster's own transform. Soup casters pass identity.
    "uniform mat4 u_modelMatrix;",
    "void main() {",
    "gl_Position = u_lightViewProjection * (u_modelMatrix * vec4(a_position, 1.0));",
    "}",
  ].join("\n");

  const SCENE_SHADOW_FRAGMENT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "void main() {}",
  ].join("\n");

  // --- Instanced PBR Vertex Shader ---
  //
  // Variant of the PBR vertex shader for instanced rendering.
  // Reads a per-instance mat4 transform from attributes 4-7 (with divisor 1).
  // Attribute layout:
  //   0: a_position  (vec3)
  //   1: a_normal    (vec3)
  //   2: a_uv        (vec2)
  //   3: a_tangent   (vec4)
  //   4-7: a_instanceMatrix (mat4, 4 × vec4 with divisor 1)
  //   8: a_instanceColor (vec4 with divisor 1, optional)

	  const SCENE_PBR_INSTANCED_VERTEX_SOURCE = [
	    "#version 300 es",
	    "precision highp float;",
	    "precision highp int;",
	    "",
    SCENE_GLSL_PBR_VIN,
    "in mat4 a_instanceMatrix;",
    "in vec4 a_instanceColor;",
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform bool u_hasInstanceColor;", "uniform vec4 u_wind[3];", "vec3 gosxWindOffset(mat4 m, vec3 p) { vec4 s = u_wind[2]; if (s.x <= 0.0) return vec3(0.0); vec4 a = u_wind[0]; vec4 b = u_wind[1]; vec2 o = m[3].xz; float ph = (dot(o, a.xy) - b.z * a.w) * 6.2831853 / b.y + 0.35 * sin(dot(o, vec2(a.y, -a.x)) * 6.2831853 / (b.y * 1.7)); float k = clamp(p.y / s.y, 0.0, 1.0); float f = s.x * a.z * 0.1 * (1.0 + b.x * sin(ph)) * (0.75 + 0.25 * sin(6.2831853 * b.w * a.w + o.x * 0.37 + o.y * 0.53)) * k * k * s.y * length(m[1].xyz); return vec3(a.x * f, -0.3 * abs(f) * k, a.y * f); }",
    "",
    SCENE_GLSL_PBR_VOUT,
    "",
    SCENE_GLSL_AFFINE_NORMAL,
    "",
    "void main() {",
    "vec4 worldPos = a_instanceMatrix * vec4(a_position, 1.0); worldPos.xyz += gosxWindOffset(a_instanceMatrix, a_position);",
    "v_worldPosition = worldPos.xyz;",
    "mat3 m=mat3(a_instanceMatrix);vec4 q=gosxAffineNormal(m,a_normal);v_normal=q.xyz;",
    "v_uv = a_uv;",
    SCENE_GLSL_TANGENT_FRAME,
    "v_bitangent=cross(N,T)*a_tangent.w*q.w;",
    "v_tangent = T;",
    "v_instanceColor = u_hasInstanceColor ? a_instanceColor : vec4(1.0);",
    "gl_Position = u_projectionMatrix * u_viewMatrix * worldPos;",
    "}",
  ].join("\n");

  // Shared deformation source: color and depth consume identical sampled rows.
  const SCENE_CROWD_SKIN_GLSL = [
    "in vec4 a_joints; in vec4 a_weights; in vec3 a_pose;",
    "uniform highp sampler2D u_crowdAtlas;",
    "uniform mat4 u_crowdParent;",
    "uniform vec4 u_crowdCut[2];",
    SCENE_GLSL_CROWD_CULLED,
    SCENE_GLSL_CROWD_JOINT,
    "mat4 gosxCrowdSkin(){mat4 m=mat4(0.0);float total=0.0;for(int i=0;i<4;i++){float w=a_weights[i];if(w>0.0){mat4 a=gosxCrowdJoint(int(a_joints[i]),int(a_pose.x));mat4 b=gosxCrowdJoint(int(a_joints[i]),int(a_pose.y));m+=(a*(1.0-a_pose.z)+b*a_pose.z)*w;total+=w;}}return total>0.0?m:mat4(1.0);}",
  ].join("\n");
  const SCENE_PBR_CROWD_VERTEX_SOURCE = SCENE_PBR_INSTANCED_VERTEX_SOURCE
    .replace("void main() {", SCENE_CROWD_SKIN_GLSL + "\nvoid main() {\nmat4 crowdModel=u_crowdParent*a_instanceMatrix*gosxCrowdSkin();if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}")
    .replace("a_instanceMatrix * vec4(a_position", "crowdModel * vec4(a_position")
    .replace("mat3(a_instanceMatrix)", "mat3(crowdModel)");

  // --- GPU-driven crowd motion (color pass) ---
  //
  // The CPU-computed `a_instanceMatrix` (per-instance transform) and `a_pose`
  // (precomputed atlas rows) of SCENE_PBR_CROWD_VERTEX_SOURCE are replaced by
  // a motion KEY (a previous and a next transform with scene-clock
  // timestamps) and animation STATE (a clip row, its start time, loop flag,
  // and playback rate). The vertex shader derives both the transform and the
  // atlas rows from a single per-frame `u_now` uniform, so steady-state
  // frames (no new MotionFrame) upload nothing per instance -- see
  // uploadCrowdMotionRecords. animation.ts's sceneCrowdMotion* functions
  // mirror every line of SCENE_CROWD_SKIN_MOTION_GLSL below in JS, and
  // scene3d-crowd-motion.test.mjs pins the two together; a change to one
  // requires the other.
  //
  // Attribute layout (beyond a_position/a_normal/a_uv/a_tangent/a_joints/
  // a_weights, unchanged from the legacy crowd shader):
  //   a_motionPrevPos/Rot/Scale (vec3 each) then a_tPrev (float), then
  //     a_motionNextPos/Rot/Scale (vec3 each) then a_tNext (float) --
  //     mirroring MeshInstanceIR's X/Y/Z + Rotation*/Scale* fields, once per
  //     key, each key followed immediately by its own timestamp. This
  //     matches the field order MotionInstanceIR (scene/motion_frame.go)
  //     and object._crowdMotion.record (animation.ts) both use, so decoding
  //     a wire instance into the per-instance buffer is a straight
  //     sequential copy at every layer -- tPrev/tNext are two float
  //     attributes rather than one vec2 for exactly this reason.
  //   a_animState (vec4: clip row, clip start time, loop flag, playback
  //     rate) -- the clip row indexes u_crowdClipTable, NOT the wire
  //     dictionary index (see sceneCrowdMotionClipIndex).
  //
  // The clip table (start row, segments, duration per clip) is a small
  // uniform array, not a texture: a crowd asset has a handful of named
  // clips, not the thousands of atlas rows the joint palette needs, and a
  // uniform array needs no texture-unit budget, capability check, or
  // upload/cache bookkeeping -- one gl.uniform4fv call per bound batch (see
  // bindCrowdMotionBatch) is enough. SCENE_CROWD_MOTION_MAX_CLIPS bounds it
  // well under GLSL ES 3.00's guaranteed minimum 256 vertex uniform vec4s;
  // an atlas with more clips than this fails closed (see
  // bindCrowdMotionBatch), not silently truncated.
  const SCENE_CROWD_MOTION_MAX_CLIPS = 32;
  const SCENE_CROWD_MOTION_ATTRIBUTES_GLSL = [
    "in vec4 a_joints; in vec4 a_weights;",
    "in vec3 a_motionPrevPos; in vec3 a_motionPrevRot; in vec3 a_motionPrevScale; in float a_tPrev;",
    "in vec3 a_motionNextPos; in vec3 a_motionNextRot; in vec3 a_motionNextScale; in float a_tNext;",
    "in vec4 a_animState;",
    "uniform highp sampler2D u_crowdAtlas;",
    "uniform vec4 u_crowdClipTable[" + SCENE_CROWD_MOTION_MAX_CLIPS + "];",
    "uniform float u_now;",
    "uniform float u_motionExtrapolationSeconds;",
    "uniform mat4 u_crowdParent;",
    "uniform vec4 u_crowdCut[2];",
    SCENE_GLSL_CROWD_CULLED,
  ].join("\n");

  // Functions only -- no declarations -- so both the color and shadow motion
  // shaders can share this block after each declares
  // SCENE_CROWD_MOTION_ATTRIBUTES_GLSL for itself.
  const SCENE_CROWD_SKIN_MOTION_GLSL = [
    "const float GOSX_TWO_PI=6.283185307179586;const float GOSX_PI=3.141592653589793;",
    "float gosxWrapAngleLerp(float a,float b,float t){float d=b-a;d=d-GOSX_TWO_PI*floor((d+GOSX_PI)/GOSX_TWO_PI);return a+d*t;}",
    "float gosxMotionFactor(){float tPrev=a_tPrev,tNext=a_tNext;float span=max(tNext-tPrev,1e-6);if(u_now<=tPrev)return 0.0;if(u_now<tNext)return(u_now-tPrev)/span;return 1.0+min(u_now-tNext,u_motionExtrapolationSeconds)/span;}",
    "mat4 gosxMotionModel(){float t=gosxMotionFactor();vec3 pos=mix(a_motionPrevPos,a_motionNextPos,t);vec3 rot=vec3(gosxWrapAngleLerp(a_motionPrevRot.x,a_motionNextRot.x,t),gosxWrapAngleLerp(a_motionPrevRot.y,a_motionNextRot.y,t),gosxWrapAngleLerp(a_motionPrevRot.z,a_motionNextRot.z,t));vec3 scale=mix(a_motionPrevScale,a_motionNextScale,t);float cx=cos(rot.x),sx=sin(rot.x),cy=cos(rot.y),sy=sin(rot.y),cz=cos(rot.z),sz=sin(rot.z);mat4 m;m[0]=vec4(cy*cz*scale.x,cy*sz*scale.x,-sy*scale.x,0.0);m[1]=vec4((sx*sy*cz-cx*sz)*scale.y,(sx*sy*sz+cx*cz)*scale.y,sx*cy*scale.y,0.0);m[2]=vec4((cx*sy*cz+sx*sz)*scale.z,(cx*sy*sz-sx*cz)*scale.z,cx*cy*scale.z,0.0);m[3]=vec4(pos,1.0);return m;}",
    SCENE_GLSL_CROWD_JOINT,
    "vec3 gosxCrowdMotionPoseRows(){int clipRow=clamp(int(a_animState.x),0," + (SCENE_CROWD_MOTION_MAX_CLIPS - 1) + ");vec4 clip=u_crowdClipTable[clipRow];float duration=clip.z;float elapsed=(u_now-a_animState.y)*a_animState.w;if(!(elapsed>=0.0))elapsed=0.0;float t=duration>0.0?(a_animState.z>0.5?mod(elapsed,duration):min(elapsed,duration)):0.0;float segments=clip.y;float frame=duration>0.0?t/duration*segments:0.0;float a=min(segments,floor(frame));return vec3(clip.x+a,clip.x+min(segments,a+1.0),frame-a);}",
    "mat4 gosxCrowdSkinFromPose(vec3 pose){mat4 m=mat4(0.0);float total=0.0;for(int i=0;i<4;i++){float w=a_weights[i];if(w>0.0){mat4 a=gosxCrowdJoint(int(a_joints[i]),int(pose.x));mat4 b=gosxCrowdJoint(int(a_joints[i]),int(pose.y));m+=(a*(1.0-pose.z)+b*pose.z)*w;total+=w;}}return total>0.0?m:mat4(1.0);}",
  ].join("\n");

  const SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "",
    SCENE_GLSL_PBR_VIN,
    "in vec4 a_instanceColor;",
    SCENE_CROWD_MOTION_ATTRIBUTES_GLSL,
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform bool u_hasInstanceColor;",
    "",
    SCENE_GLSL_PBR_VOUT,
    "",
    SCENE_GLSL_AFFINE_NORMAL,
    SCENE_CROWD_SKIN_MOTION_GLSL,
    "",
    "void main() {",
    "mat4 crowdModel = u_crowdParent * gosxMotionModel() * gosxCrowdSkinFromPose(gosxCrowdMotionPoseRows());",
    "if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}",
    "vec4 worldPos = crowdModel * vec4(a_position, 1.0);",
    "v_worldPosition = worldPos.xyz;",
    "mat3 m=mat3(crowdModel);vec4 q=gosxAffineNormal(m,a_normal);v_normal=q.xyz;",
    "v_uv = a_uv;",
    SCENE_GLSL_TANGENT_FRAME,
    "v_bitangent=cross(N,T)*a_tangent.w*q.w;",
    "v_tangent = T;",
    "v_instanceColor = u_hasInstanceColor ? a_instanceColor : vec4(1.0);",
    "gl_Position = u_projectionMatrix * u_viewMatrix * worldPos;",
    "}",
  ].join("\n");

  // --- Skinned PBR Vertex Shader ---
  //
  // Variant of the PBR vertex shader with skeletal animation (vertex skinning).
  // Adds a_joints / a_weights attributes and u_jointMatrices uniform array.
  // When u_hasSkin is false, the shader behaves identically to the static PBR
  // vertex shader so it can be used as a universal fallback.

	  const SCENE_PBR_SKINNED_VERTEX_SOURCE = [
	    "#version 300 es",
	    "precision highp float;",
	    "precision highp int;",
	    "",
    SCENE_GLSL_PBR_VIN,
    "in vec4 a_joints;",
    "in vec4 a_weights;",
    "",
	    "uniform mat4 u_viewMatrix;",
	    "uniform mat4 u_projectionMatrix;",
	    "uniform mat4 u_modelMatrix;",
	    SCENE_GLSL_JOINT_PALETTE,
	    "uniform bool u_hasSkin;",
    "",
    SCENE_GLSL_PBR_VOUT,
    "",
    SCENE_GLSL_AFFINE_NORMAL,
    "",
    "void main() {",
    "mat4 skinMatrix = mat4(1.0);",
    "",
    "if (u_hasSkin) {",
    "skinMatrix =",
    "a_weights.x * gosxJointMatrix(int(a_joints.x)) +",
    "a_weights.y * gosxJointMatrix(int(a_joints.y)) +",
    "a_weights.z * gosxJointMatrix(int(a_joints.z)) +",
    "a_weights.w * gosxJointMatrix(int(a_joints.w));",
    "",
    "}",
    "",
	    "mat4 model=u_modelMatrix*skinMatrix;vec4 worldPos=model*vec4(a_position,1.0);",
	    "mat3 m=mat3(model);vec4 q=gosxAffineNormal(m,a_normal);",
	    "v_worldPosition = worldPos.xyz;",
	    "v_normal=q.xyz;",
	    "v_uv = a_uv;",
	    "",
	    "vec3 t=m*a_tangent.xyz;vec3 N=v_normal;vec3 tangentFrame=t-N*dot(N,t);vec3 tangentAxis=abs(N.x)<0.8?vec3(1,0,0):vec3(0,1,0);vec3 T=normalize(dot(tangentFrame,tangentFrame)>1e-12?tangentFrame:tangentAxis-N*dot(N,tangentAxis));",
    "vec3 B=cross(N,T)*a_tangent.w*q.w;",
    "v_tangent = T;",
    "v_bitangent = B;",
    "v_instanceColor = vec4(1.0);",
    "",
	    "gl_Position = u_projectionMatrix * u_viewMatrix * worldPos;",
    "}",
  ].join("\n");
