//
  function sceneWebGLTimerSampleIsNew(ns: any, frameSeq: any, latest: any) {
    return Number.isFinite(ns) && ns > 0 && (!latest || frameSeq > latest.frameSeq);
  }
  function sceneWebGLNow() { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); }
  // One elapsed query covers the complete frame, including composite callbacks.
  // Results are read only after availability; this path never waits on the GPU.
//
  function createSceneWebGLFrameTimer(gl: any) {
    const clock = () => performance.now();
    let extension: any = null, status = "unavailable", frameSeq = 0, latest: any = null, pendingSample: any = null, activeSlot: any = null;
    const slots: any[] = [];
    const clear = () => { for (const s of slots) if (s.query) gl.deleteQuery(s.query); slots.length = 0; latest = pendingSample = activeSlot = null; };
    const fail = () => { clear(); status = "failed"; extension = null; };
    const guard = (fn: () => any, fb: any = undefined) => { try { return fn(); } catch (_) { fail(); return fb; } };
    guard(() => {
      extension = gl.getExtension("EXT_disjoint_timer_query_webgl2");
      if (extension && typeof gl.createQuery === "function") {
        for (let i = 0; i < 3; i++) {
          const query = gl.createQuery();
          if (!query) throw 0;
          slots.push({ query, pending: false, frameSeq: 0 });
        }
        status = "pending";
      } else extension = null;
    });
    function poll() {
      if (!extension || activeSlot) return;
      guard(() => {
        if (gl.isContextLost?.()) { fail(); return; }
        if (gl.getParameter(extension.GPU_DISJOINT_EXT)) {
          latest = pendingSample = null; status = "disjoint";
          for (const s of slots) { gl.deleteQuery(s.query); if (!(s.query = gl.createQuery())) throw 0; s.pending = false; }
          return;
        }
        for (const s of slots) {
          if (!s.pending || !gl.getQueryParameter(s.query, gl.QUERY_RESULT_AVAILABLE)) continue;
          const ns = Number(gl.getQueryParameter(s.query, gl.QUERY_RESULT));
          s.pending = false;
          if (sceneWebGLTimerSampleIsNew(ns, s.frameSeq, latest)) latest = pendingSample = { source: "webgl-timer", scope: "frame", gpuMS: ns / 1e6, frameSeq: s.frameSeq, atMS: clock() }, status = "measured";
        }
      });
    }
    return {
      begin() {
        frameSeq++; poll();
        if (!extension || activeSlot || (typeof gl.getQuery === "function" && gl.getQuery(extension.TIME_ELAPSED_EXT, gl.CURRENT_QUERY))) return null;
        const slot = slots.find(s => !s.pending);
        return slot ? guard(() => { gl.beginQuery(extension.TIME_ELAPSED_EXT, slot.query); slot.frameSeq = frameSeq; return activeSlot = slot; }, null) : null;
      },
      end(slot: any) { if (slot && activeSlot === slot && extension) guard(() => { gl.endQuery(extension.TIME_ELAPSED_EXT); slot.pending = true; activeSlot = null; }); },
      poll,
      sample() { poll(); const s = pendingSample; pendingSample = null; return s; },
      snapshot() {
        poll();
        const state = latest && clock() - latest.atMS > 1000 ? "stale" : status;
        return Object.assign({ status: state, source: "webgl-timer", scope: "frame", gpuMS: null, frameSeq: 0, atMS: 0 }, state === "measured" ? latest : {});
      },
      timingStatus() { return { available: !!extension, active: !!extension, pending: !!activeSlot || slots.some(s => s.pending), failed: status === "failed", source: "webgl-timer" }; },
      dispose() { clear(); extension = null; status = "disposed"; },
    };
  }

  // webgl.ts — PBR WebGL2 rendering backend for GoSX Scene3D.
  // @ts-check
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
    "        fragColor = vec4(u_outputLinear == 0 ? gosxEncodeSRGB(color) : color, masked ? 1.0 : opacity * v_instanceColor.a * blendTexAlpha);",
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
    // 0 and needs values above one to feed the bloom bright pass.
    "        color = gosxEncodeSRGB(color);",
    "    }",
    "",
    "    float opacity = u_opacity;",
    "    gosxApplyCustomFragment(color, opacity, N, v_worldPosition, v_uv);",
    "    fragColor = vec4(color, masked ? 1.0 : opacity * v_instanceColor.a * blendTexAlpha);",
    "    gosxSpecularOutput = vec4(max(specularRadiance, vec3(0.0)), fragColor.a);",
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

  // --- Matrix Helpers ---

  // Each light owns one depth array. A framebuffer selects one cascade layer.
  // Eight cascades therefore need two samplers, not eight.
  // withStatic adds one layer after the cascades for the static shadow layer
  // (see sceneShadowStaticKey in 16c-scene-shared-pbr.ts).
  function createSceneShadowSlot(gl: any, size: any, numCascades: any, withStatic?: boolean) {
    var n = Math.max(1, Math.min(4, numCascades | 0));
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, size, size, n + (withStatic ? 1 : 0), 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var cascades = [];
    for (var i = 0; i < n; i++) {
      var framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, i);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      cascades.push({ framebuffer: framebuffer, depthTexture: texture, size: size,
        cascadeIndex: i, splitNear: 0, splitFar: 0, lightMatrix: null as any, _lastPassHash: null as any });
    }
    var staticCascade: any = null;
    if (withStatic) {
      var staticFramebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, staticFramebuffer);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, n);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      staticCascade = { framebuffer: staticFramebuffer, depthTexture: texture, size: size, cascadeIndex: n, staticLayer: true,
        splitNear: 0, splitFar: 0, lightMatrix: null as any, biasScale: 1, _lastPassHash: null as any };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { size: size, numCascades: n, depthTexture: texture, cascades: cascades, hasStatic: Boolean(withStatic), staticCascade: staticCascade, staticReady: false };
  }

  // A directional light with static casters gets one more layer, which counts against the pixel cap.
  function sceneShadowStaticLayerCount(candidate: any, effectiveCascades: number) {
    return candidate.staticBounds && effectiveCascades > 0 ? 1 : 0;
  }

  // A slot is stale when the budget, the cascade count or the static layer no longer matches it.
  function sceneShadowSlotStale(slot: any, size: number, effectiveCascades: number, staticLayers: number) {
    return effectiveCascades <= 0 || slot.size !== size || slot.numCascades !== effectiveCascades ||
      Boolean(slot.hasStatic) !== (staticLayers === 1);
  }

  function disposeShadowSlot(gl: any, slot: any) {
    if (!slot || slot.external) return; // The atlas helper owns its own texture.
    for (var i = 0; i < slot.cascades.length; i++) {
      gl.deleteFramebuffer(slot.cascades[i].framebuffer);
    }
    if (slot.staticCascade) gl.deleteFramebuffer(slot.staticCascade.framebuffer);
    gl.deleteTexture(slot.depthTexture);
  }

  // Inactive sampler arrays still need a distinct, complete texture target.
  // The renderer's texture cache owns and disposes this one-pixel placeholder.
  function scenePBRPlaceholderShadow(gl: any, textureCache: any) {
    var key = "\u0000gosx-shadow-placeholder-array";
    var record = textureCache.get(key);
    if (record) return record.texture;
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, 1, 1, 1, 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, new Uint32Array([0xffffffff]));
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    textureCache.set(key, { texture: texture, placeholder: true, loaded: true });
    return texture;
  }

  // Compute per-cascade light-space matrices and split-far view-space depths
  // for the given shadow slot. A one-map directional light keeps the legacy
  // full-scene orthographic fit; a one-map spot light receives the shared
  // perspective matrix selected by sceneShadowLightSpaceMatrix.
  function computeShadowSlotCascadeMatrices(light: any, slot: any, sceneBounds: any, viewMatrix: any, fovDeg: any, aspect: any, camNear: any, camFar: any) {
    var n = slot.numCascades;
    if (n <= 1) {
      var m = sceneShadowLightSpaceMatrix(light, sceneBounds);
      slot.cascades[0].lightMatrix = m;
      slot.cascades[0].splitNear = 0;
      slot.cascades[0].splitFar = camFar || 100; slot.cascades[0].biasScale = 1;
      return;
    }

    var lambda = sceneNumber(light.shadowCascadeLambda, 0.5), reach = sceneNumber(light.shadowDistance, 0);
    var splits = sceneShadowComputeCascadeSplits(camNear || 0.1, reach > 0 ? Math.min(reach, camFar || reach) : camFar || 100, n, lambda);

    // Light direction (normalized) — matches sceneShadowLightSpaceMatrix.
    var dx = sceneNumber(light.directionX, 0);
    var dy = sceneNumber(light.directionY, -1);
    var dz = sceneNumber(light.directionZ, 0);
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.0001) { dx = 0; dy = -1; dz = 0; len = 1; }
    dx /= len; dy /= len; dz /= len;

    // Scene radius for extending each cascade's far plane along the light
    // axis so casters outside the camera frustum still contribute.
    var ex = (sceneBounds.maxX - sceneBounds.minX) * 0.5;
    var ey = (sceneBounds.maxY - sceneBounds.minY) * 0.5;
    var ez = (sceneBounds.maxZ - sceneBounds.minZ) * 0.5;
    var sceneRadius = Math.sqrt(ex * ex + ey * ey + ez * ez);

    var prevSplit = camNear || 0.1, reference = sceneShadowLightSpaceMatrix(light, sceneBounds); // bias reference: the one-map fit
    for (var i = 0; i < n; i++) {
      var splitFar = splits[i];
      var corners = sceneShadowFrustumSubCorners(viewMatrix, fovDeg, aspect, prevSplit, splitFar);
      var matrix = sceneShadowFitLightSpaceOrtho([dx, dy, dz], corners, sceneRadius, slot.size);
      slot.cascades[i].lightMatrix = matrix; slot.cascades[i].biasScale = sceneShadowCascadeBiasScale(reference, matrix);
      slot.cascades[i].splitNear = prevSplit;
      slot.cascades[i].splitFar = splitFar;
      prevSplit = splitFar;
    }
  }

  // --- Cascaded Shadow Map helpers ---
  //
  // Pure (GL-independent) math for splitting the view frustum into cascades
  // and fitting each cascade's orthographic light-space box. Exposed via
  // __gosx_scene3d_resource_api for unit tests; renderer orchestration below
  // consumes the same helpers.

  // Compute cascade far distances (view-space positive z) using the Parallel
  // Split Shadow Maps practical scheme: lambda * log-distribution + (1 - lambda)
  // * uniform-distribution. Returns an array of length numCascades where the
  // last element equals far.
  //
  // lambda=0 → uniform splits (more coverage far away, less near-detail).
  // lambda=1 → logarithmic splits (more near-detail, less far coverage).
  // lambda=0.5 is the practical default that works well for most scenes.
  function sceneShadowComputeCascadeSplits(near: any, far: any, numCascades: any, lambda: any) {
    var n = Math.max(0.0001, near || 0.1);
    var f = Math.max(n + 0.0001, far || 100);
    var count = Math.max(1, Math.min(4, numCascades | 0));
    var lam = Math.max(0, Math.min(1, typeof lambda === "number" ? lambda : 0.5));
    var ratio = f / n;
    var splits = new Array(count);
    for (var i = 0; i < count; i++) {
      var p = (i + 1) / count;
      var logSplit = n * Math.pow(ratio, p);
      var uniSplit = n + (f - n) * p;
      splits[i] = lam * logSplit + (1 - lam) * uniSplit;
    }
    return splits;
  }

  // Compute the 8 corners of a sub-frustum (in world space) bounded by
  // splitNear and splitFar (positive view-space depths). The projection is a
  // standard perspective with fovY in degrees, aspect = width/height. The
  // view matrix is column-major (same convention as scenePBRViewMatrix).
  //
  // Returns a flat Float32Array of 24 floats (8 corners × 3 components).
  function sceneShadowFrustumSubCorners(viewMatrix: any, fovDeg: any, aspect: any, splitNear: any, splitFar: any) {
    var tanY = Math.tan(fovDeg * Math.PI / 360), tanX = tanY * (aspect || 1), invView = sceneInvertOrthonormalView(viewMatrix), corners = new Float32Array(24);
    for (var i = 0; i < 8; i++) {
      var d = i & 4 ? splitFar : splitNear, x = (i & 1 ? d : -d) * tanX, y = (i & 2 ? -d : d) * tanY, z = -d;
      for (var r = 0; r < 3; r++) corners[i * 3 + r] = invView[r] * x + invView[4 + r] * y + invView[8 + r] * z + invView[12 + r];
    }
    return corners;
  }

  // Invert an orthonormal view matrix (columns 0,1,2 are unit, orthogonal).
  // Handles the view matrices scenePBRViewMatrix produces.
  function sceneInvertOrthonormalView(view: any) {
    var out = new Float32Array(16);
    // R^T: transpose the 3x3 rotation block.
    out[0]  = view[0];  out[1]  = view[4];  out[2]  = view[8];   out[3]  = 0;
    out[4]  = view[1];  out[5]  = view[5];  out[6]  = view[9];   out[7]  = 0;
    out[8]  = view[2];  out[9]  = view[6];  out[10] = view[10];  out[11] = 0;
    // t' = -R^T * t
    var tx = view[12], ty = view[13], tz = view[14];
    out[12] = -(out[0]  * tx + out[4]  * ty + out[8]  * tz);
    out[13] = -(out[1]  * tx + out[5]  * ty + out[9]  * tz);
    out[14] = -(out[2]  * tx + out[6]  * ty + out[10] * tz);
    out[15] = 1;
    return out;
  }

  // Fit a tight orthographic light-space matrix that encloses the given
  // world-space corners (24 floats = 8 points × xyz). The light direction
  // must be normalized. Returns a column-major Float32Array(16) = proj * view
  // suitable for use as u_lightSpaceMatrix.
  //
  // sceneBoundsRadius extends the far plane so shadow casters outside the
  // frustum (but between the light and the frustum) still contribute.
  function sceneShadowFitLightSpaceOrtho(lightDir: any, worldCorners: any, sceneBoundsRadius: any, shadowMapSize: any) {
    var dx = lightDir[0], dy = lightDir[1], dz = lightDir[2];
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 0.0001) { dx = 0; dy = -1; dz = 0; len = 1; }
    dx /= len; dy /= len; dz /= len;

    // Centroid of the frustum corners — use as the light's lookAt target so
    // the bounding box stays centered.
    var cx = 0, cy = 0, cz = 0;
    for (var i = 0; i < 8; i++) {
      cx += worldCorners[i * 3];
      cy += worldCorners[i * 3 + 1];
      cz += worldCorners[i * 3 + 2];
    }
    cx /= 8; cy /= 8; cz /= 8;

    // Build a lookAt view from an "eye" offset back along -lightDir.
    // offset magnitude will be tightened by the ortho near plane; initial
    // guess is the distance to the farthest corner along the light axis.
    var fx = dx, fy = dy, fz = dz; // forward in view = lightDir

    var upX = 0, upY = 1, upZ = 0;
    if (Math.abs(fy) > 0.99) { upX = 0; upY = 0; upZ = 1; }

    // right = forward × up
    var rx = fy * upZ - fz * upY;
    var ry = fz * upX - fx * upZ;
    var rz = fx * upY - fy * upX;
    var rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rLen < 0.0001) rLen = 1;
    rx /= rLen; ry /= rLen; rz /= rLen;
    // up = right × forward (re-orthonormalize)
    upX = ry * fz - rz * fy;
    upY = rz * fx - rx * fz;
    upZ = rx * fy - ry * fx;

    // Project each corner into light-space axes (right, up, forward) to find
    // min/max extents.
    var minR = Infinity, maxR = -Infinity;
    var minU = Infinity, maxU = -Infinity;
    var minF = Infinity, maxF = -Infinity;
    for (var j = 0; j < 8; j++) {
      var px = worldCorners[j * 3] - cx;
      var py = worldCorners[j * 3 + 1] - cy;
      var pz = worldCorners[j * 3 + 2] - cz;
      var pr = rx * px + ry * py + rz * pz;
      var pu = upX * px + upY * py + upZ * pz;
      var pf = fx * px + fy * py + fz * pz;
      if (pr < minR) minR = pr; if (pr > maxR) maxR = pr;
      if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
      if (pf < minF) minF = pf; if (pf > maxF) maxF = pf;
    }

    // Snap the orthographic bounds to the shadow-map texel grid. Without this,
    // tiny camera movements move the cascade projection by sub-texel amounts,
    // which produces visible CSM shimmer. Snap in world light-space rather
    // than local-to-centroid space so small camera translations cancel out in
    // the final proj*view matrix until they cross a texel boundary.
    var snapSize = Math.max(0, shadowMapSize | 0);
    if (snapSize > 0 && isFinite(minR) && isFinite(maxR) && isFinite(minU) && isFinite(maxU)) {
      var width = maxR - minR;
      var height = maxU - minU;
      if (width > 0.000001 && height > 0.000001) {
        var texelR = width / snapSize;
        var texelU = height / snapSize;
        var centerWorldR = rx * cx + ry * cy + rz * cz;
        var centerWorldU = upX * cx + upY * cy + upZ * cz;
        var centerR = (minR + maxR) * 0.5;
        var centerU = (minU + maxU) * 0.5;
        var snappedCenterR = Math.round((centerWorldR + centerR) / texelR) * texelR;
        var snappedCenterU = Math.round((centerWorldU + centerU) / texelU) * texelU;
        var halfR = width * 0.5 + texelR;
        var halfU = height * 0.5 + texelU;
        centerR = snappedCenterR - centerWorldR;
        centerU = snappedCenterU - centerWorldU;
        minR = centerR - halfR;
        maxR = centerR + halfR;
        minU = centerU - halfU;
        maxU = centerU + halfU;
      }
    }

    // Expand the far plane outward along the light direction so shadow
    // casters behind the frustum (relative to the light) still render into
    // the shadow map.
    var extend = Math.max(0.0, sceneBoundsRadius || 0.0);
    minF -= extend;

    // Eye = centroid shifted back along -forward by (maxF - minF) so that the
    // frustum box sits entirely in front of the eye along the light axis.
    // With the standard GL view convention (+forward becomes the *negative*
    // Z row in the view matrix), points inside the box have view_z in
    // [-(maxF-minF), 0], which matches what the ortho proj below expects.
    var eyeX = cx + fx * minF;
    var eyeY = cy + fy * minF;
    var eyeZ = cz + fz * minF;

    // View matrix rows: right, up, -forward. The negative-forward row is the
    // standard GL lookAt convention that makes view_z negative for points in
    // front of the eye — required for the ortho proj below to map them into
    // NDC [-1, 1] correctly.
    var tx = -(rx * eyeX + ry * eyeY + rz * eyeZ);
    var ty = -(upX * eyeX + upY * eyeY + upZ * eyeZ);
    var tz = -(-fx * eyeX + -fy * eyeY + -fz * eyeZ);

    var view = new Float32Array([
      rx,  upX, -fx, 0,
      ry,  upY, -fy, 0,
      rz,  upZ, -fz, 0,
      tx,  ty,   tz, 1,
    ]);

    // Ortho projection: right/left/top/bottom derived from min/max in light-
    // space right/up axes. Near/Far in standard GL convention: near is the
    // plane at view_z = -(0) = eye, far is view_z = -(maxF-minF).
    var l = minR, rr = maxR, b = minU, t = maxU;
    var near = 0.0;
    var far = (maxF - minF);
    if (far <= near) far = near + 1;

    var proj = new Float32Array([
      2 / (rr - l),            0,                       0,                            0,
      0,                       2 / (t - b),             0,                            0,
      0,                       0,                       -2 / (far - near),            0,
      -(rr + l) / (rr - l),   -(t + b) / (t - b),       -(far + near) / (far - near), 1,
    ]);

    return sceneMat4Multiply(proj, view);
  }

  // An instanced caster's instances move its shadow without touching a mesh object: its count and its matrices
  // (rewritten each frame by an instance stream) belong in the pass hash. Scenes with no instanced caster add 0.
  function sceneShadowInstancedHash(instanced: any, geometryGeneration?: any) {
    var h = 0;
    if (!instanced) return h;
    for (var im = 0; im < instanced.length; im++) {
      var ic = instanced[im];
      if (!ic || !ic.castShadow || (ic.shadowCulled !== undefined ? ic.shadowCulled : ic.viewCulled)) continue;
      var icount = sceneNumber(ic.instanceCount, sceneNumber(ic.count, 0));
      var itf = ic._cachedTransforms || ic.transforms;
      h += icount * 19.0 + im * 23.0 + (geometryGeneration ? geometryGeneration(ic) * 7919.0 * ((im % 7) + 1) : 0); // a custom mesh's silhouette also changes with its vertices or indices
      if (itf) for (var iq = 0, ilen = Math.min(itf.length, icount * 16); iq < ilen; iq++) h += (itf[iq] || 0) * ((iq % 61) + 1);
    }
    return h;
  }

  // Scene InstancedMesh casters (static or stream-driven) are not mesh objects: the renderer's callback draws them as
  // WebGPU does. It returns false while a caster could not draw yet (its depth program is still compiling): the pass
  // is then not remembered, so the next frame draws it instead of being skipped as unchanged.
  function sceneDrawInstancedShadowCasters(shadowResources: any, shadowState: any, bundle: any, lightMatrix: any) {
    if (shadowState.drawInstancedMeshCasters && shadowState.drawInstancedMeshCasters(bundle, lightMatrix) === false) shadowResources._lastPassHash = null;
  }

  // Computes a cheap change-detector hash for a shadow pass. When the
  // hash matches the last rendered pass for this light, the previously
  // drawn shadow map is still valid and the whole pass can be skipped.
  //
  // Inputs that move the hash:
  //   - lightMatrix (16 floats) — summed
  //   - For each shadow-casting mesh: vertexOffset + vertexCount +
  //     depthNear + depthFar. depthNear/Far is the transform-sensitive
  //     signal (recomputed by the cached sceneBoundsDepthMetrics), so
  //     moving a caster or camera invalidates the hash. vertexOffset/
  //     Count pick up topology changes (skinning, geometry swaps).
  //
  // Not hashed but acceptable:
  //   - Position values themselves (too expensive). We rely on depthNear/
  //     Far changing when vertices move, which is a reliable proxy for
  //     any transform but misses pure topology edits that keep the AABB
  //     constant (rare, and visually imperceptible because the shadow
  //     silhouette is unchanged).
  function sceneShadowPassHash(lightMatrix: any, meshObjects: any, options?: any) {
    var opts = options || {};
    // Hash quantized float values byte-by-byte with FNV-1a. Unlike the old
    // additive hash, this is sensitive to both values and caster ordering.
    var h = 0x811c9dc5;
    function mix(value: any) {
      var n = Number(value);
      if (!Number.isFinite(n)) n = 0;
      var word = Math.round(n * 10000) | 0;
      h = Math.imul(h ^ (word & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 8) & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 16) & 255), 0x01000193);
      h = Math.imul(h ^ ((word >>> 24) & 255), 0x01000193);
    }
    if (lightMatrix) {
      for (var i = 0; i < 16; i++) mix(lightMatrix[i]);
    }
    mix(opts.cascadeIndex); mix(opts.splitNear); mix(opts.splitFar); mix(opts.shadowSize);
    var casterCount = 0;
    for (var j = 0; j < meshObjects.length; j++) {
      var o = meshObjects[j];
      if (!o || !o.castShadow || (o.shadowCulled !== undefined ? o.shadowCulled : o.viewCulled)) continue;
      if (opts.skipStatic && sceneShadowIsStaticCaster(o)) continue;
      mix(o.vertexOffset); mix(o.vertexCount); mix(o.depthNear); mix(o.depthFar);
      if (o.retainedGeometry && o.modelMatrix) {
        // Retained casters draw from model-space vertices, so their
        // transform belongs in the pass hash: a spin that keeps the bounds and
        // depth metrics constant must still invalidate the shadow map.
        for (var k = 0; k < 16; k++) mix(o.modelMatrix[k]);
      }
      // A skinned caster's pose moves its shadow without moving its bounds.
      if (o.skin && o.skin.jointMatrices) mix(sceneShadowSkinHash(o.skin.jointMatrices));
      // A crowd batch record holds one matrix; its revision tracks every agent.
      if (o._crowdBatch === true) {
        mix(o.crowdRevision); mix(o.instanceCount);
        // The parent matrix moves every agent without changing the revision.
        if (o.crowdParentMatrix) for (var p = 0; p < 16; p++) mix((o.crowdParentMatrix[p] || 0) * (p + 3));
        if (o.crowdCut) for (var c = 0; c < 8; c++) mix((o.crowdCut[c] || 0) * (c + 5));
      }
      casterCount++;
    }
    mix(casterCount);
    mix(sceneShadowInstancedHash(opts.instancedMeshes, opts.geometryGeneration));
    return h >>> 0;
  }

  function sceneShadowSkinHash(m: any) {
    var h = 0;
    for (var i = 0; i < m.length; i++) h += (m[i] || 0) * ((i % 61) + 1);
    return h;
  }

  // Render a depth-only shadow pass into the shadow framebuffer.
  // shadowState holds a persistent GL buffer and scratch typed array
  // to avoid per-object per-light per-frame allocations.
  //
  // Skips the entire pass when the content hash matches the previous
  // frame — on a static scene with static lights this reclaims every
  // bit of the shadow pipeline (clear, N×bufferData, N×drawArrays)
  // and lets the existing depth texture be sampled as-is.
  // Identity model matrix for soup casters. This lives beside the shadow pass
  // because the pass is defined outside the PBR renderer closure that owns
  // identityModelMatrix; retained casters overwrite it per draw via the
  // caller-supplied bind hook.
  var SHADOW_IDENTITY_MODEL_MATRIX = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function sceneShadowLayerKey(state: any, layer: any, matrix: any, objects: any[], instances: any) {
    // Every cascade uses the same scratch options. The hash mixes absent values as zero.
    const opts = state.hashOptions ||= {};
    opts.cascadeIndex = layer.cascadeIndex;
    opts.splitNear = layer.splitNear;
    opts.splitFar = layer.splitFar;
    opts.shadowSize = layer.size;
    opts.skipStatic = layer.skipStatic === true;
    opts.instancedMeshes = instances;
    opts.geometryGeneration = sceneShadowGeometryGeneration(state);
    const hash = sceneShadowPassHash(matrix, objects, opts);
    opts.instancedMeshes = null;
    return (hash ^ state.maskKey) >>> 0;
  }

  function renderSceneShadowPass(gl: any, shadowProgram: any, shadowResources: any, lightMatrix: any, bundle: any, shadowState: any, bindDirectCaster: any, drawInstancedCaster: any) {
    if (!scenePBRPassReady(gl, shadowProgram)) return;
    // A static map is camera-independent. The cascades skip its casters.
    const objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    const staticLayer = shadowResources.staticLayer === true, skipStatic = shadowResources.skipStatic === true;
    const passHash = staticLayer ? shadowResources.staticKey :
      sceneShadowLayerKey(shadowState, shadowResources, lightMatrix, objects, bundle.instancedMeshes);
    shadowState.pendingMask = false;
    const ground = staticLayer ? null : shadowState.authored?.ground(bundle.environment);
    if (shadowResources._ground !== ground?.key) { shadowResources._ground = ground?.key; shadowResources._lastPassHash = null; }
    if (shadowResources._lastPassHash === passHash) {
      return;
    }
    shadowResources._lastPassHash = staticLayer ? null : passHash;

    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowResources.framebuffer);
    gl.viewport(shadowResources.x || 0, shadowResources.y || 0, shadowResources.size, shadowResources.size);
    gl.depthMask(true); // Before the clear: it obeys the mask, and a frame that ends on a blended draw leaves writes off, so the map would keep every earlier caster.
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(shadowProgram.program);
    gl.uniformMatrix4fv(shadowProgram.uniforms.lightViewProjection, false, lightMatrix);
    // Soup casters bake world-space positions, so they project through identity;
    // retained casters overwrite this with their model matrix per draw.
    if (shadowProgram.uniforms.modelMatrix) {
      gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false, SHADOW_IDENTITY_MODEL_MATRIX);
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);

    // The depth-only pass records the back wall of outward CCW meshes.
    // The cutout shader below also handles single, two-sided sheets.
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (staticLayer) { if (!sceneShadowIsStaticCaster(obj)) continue; }
      else {
        if (!obj || (obj.shadowCulled !== undefined ? obj.shadowCulled : obj.viewCulled)) continue;
        if (!obj.castShadow) continue;
        if (skipStatic && sceneShadowIsStaticCaster(obj)) continue;
      }
      // An authored shape may move every frame, so its map is never reused.
      if (shadowState.authored?.object(obj, bundle, lightMatrix)) { shadowState.pendingMask = true; gl.useProgram(shadowProgram.program); continue; }
      if (shadowState.maskKey && sceneDrawShadowCutout(gl, shadowState, obj, bundle, lightMatrix, shadowProgram, bindDirectCaster)) continue;
      if (objectIsSkinned(obj) && drawSceneSkinnedShadowCaster(gl, shadowState, obj, lightMatrix, shadowProgram)) continue;
      if (typeof drawInstancedCaster === "function" && drawInstancedCaster(obj, lightMatrix)) continue;

      if (obj.directVertices || (obj._worldBakedUpload && obj._worldBakedUpload.resident === true)) {
        // Both local retained meshes and baked snapshots reuse position buffers.
        // Local meshes preserve authored indices; baked snapshots already have
        // expanded triangles. The PBR renderer owns these shared buffers.
        if (typeof bindDirectCaster !== "function") continue;
        var casterDraw = bindDirectCaster(obj, shadowProgram);
        if (!casterDraw || !(casterDraw.count > 0)) continue;
        // Baked snapshots already contain world transforms and corrected winding.
        gl.frontFace(obj.directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0 ? gl.CW : gl.CCW);
        if (casterDraw.indexed) {
          gl.drawElements(gl.TRIANGLES, casterDraw.count, gl.UNSIGNED_INT, 0);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, casterDraw.count);
        }
        gl.frontFace(gl.CCW);
        continue;
      }

      if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) continue;

      var offset = obj.vertexOffset;
      var count = obj.vertexCount;

      // Upload positions, reusing scratch typed array.
      var length = count * 3;
      var start = offset * 3;
      if (!shadowState.scratch || shadowState.scratch.length < length) {
        shadowState.scratch = new Float32Array(length);
      }
      var positions = shadowState.scratch;
      for (var vi = 0; vi < length; vi++) {
        positions[vi] = bundle.worldMeshPositions[start + vi] || 0;
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, shadowState.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, positions.subarray(0, length), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(shadowProgram.attributes.position);
      gl.vertexAttribPointer(shadowProgram.attributes.position, 3, gl.FLOAT, false, 0, 0);

      if (shadowProgram.uniforms.modelMatrix) {
        gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false, SHADOW_IDENTITY_MODEL_MATRIX);
      }
      gl.drawArrays(gl.TRIANGLES, 0, count);
    }

    if (!staticLayer) sceneDrawInstancedShadowCasters(shadowResources, shadowState, bundle, lightMatrix);
    ground?.draw(lightMatrix);

    // Restore cull state.
    gl.cullFace(gl.BACK);
    gl.disable(gl.CULL_FACE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (staticLayer) shadowResources._lastPassHash = passHash;
    if (shadowState.pendingMask) shadowResources._lastPassHash = null;
  }

  // Skinned casters draw their animated pose: the depth program applies the colour pass's joint palette to the
  // caster's own streams, bound through the renderer's direct-mesh helpers that shadowState carries. False keeps the
  // ordinary caster path.
  function drawSceneSkinnedShadowCaster(gl: any, shadowState: any, obj: any, lightMatrix: any, shadowProgram: any) {
    if (shadowState.skinnedProgram === undefined) shadowState.skinnedProgram = createSceneSkinnedShadowProgram(gl) || null;
    var sp = shadowState.skinnedProgram, count = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
    if (!sp || !scenePBRPassReady(gl, sp) || count <= 0 || typeof shadowState.attribute !== "function") return false;
    gl.useProgram(sp.program);
    gl.uniformMatrix4fv(sp.uniforms.lightViewProjection, false, lightMatrix);
    gl.uniformMatrix4fv(sp.uniforms.modelMatrix, false, obj.modelMatrix || SHADOW_IDENTITY_MODEL_MATRIX);
    sceneUploadSkinJoints(gl, sp.uniforms, obj.skin);
    var streams: any[] = [["position", "positions", 3], ["joints", "joints", 4], ["weights", "weights", 4]];
    var bound = streams.every(function(stream: any) {
      return shadowState.attribute(obj, stream[1], sp.attributes[stream[0]], stream[2], shadowState.data(obj.vertices, stream[1], count, stream[2]));
    });
    if (bound) {
      var indexCount = shadowState.indices(obj);
      gl.frontFace(sceneWebGLObjectReflected(obj, true) ? gl.CW : gl.CCW);
      if (indexCount > 0) gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
      else gl.drawArrays(gl.TRIANGLES, 0, count);
      gl.frontFace(gl.CCW);
    }
    if (sp.attributes.joints >= 0) gl.disableVertexAttribArray(sp.attributes.joints);
    if (sp.attributes.weights >= 0) gl.disableVertexAttribArray(sp.attributes.weights);
    gl.useProgram(shadowProgram.program);
    return bound;
  }

  // The depth program of skinned casters: the shadow vertex shader with the joint palette.
  function sceneSkinnedShadowVertexSource() {
    var skin = "(a_weights.x * gosxJointMatrix(int(a_joints.x)) + a_weights.y * gosxJointMatrix(int(a_joints.y)) + a_weights.z * gosxJointMatrix(int(a_joints.z)) + a_weights.w * gosxJointMatrix(int(a_joints.w)))";
    return SCENE_SHADOW_VERTEX_SOURCE.replace("void main() {", "in vec4 a_joints;\nin vec4 a_weights;\n" + SCENE_GLSL_JOINT_PALETTE + "\nvoid main() {")
      .replace("(u_modelMatrix * vec4", "(u_modelMatrix * " + skin + " * vec4");
  }
  function createSceneSkinnedShadowProgram(gl: any) {
    const source = sceneSkinnedShadowVertexSource();
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Skinned shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var uniforms = scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix jointTexture jointTexCount");
      uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
      return { program, vertexShader, fragmentShader, attributes: scenePBRProgramLocations(gl, program, "position joints weights", true), uniforms };
    });
  }

  // Compile the shadow depth shader program.
  function createSceneShadowProgram(gl: any, instanced?: any, crowd?: any) {
    let source = instanced ? SCENE_SHADOW_VERTEX_SOURCE
      .replace("uniform mat4 u_modelMatrix;", "in mat4 a_instanceMatrix;")
      .replace("u_modelMatrix *", "a_instanceMatrix *") : SCENE_SHADOW_VERTEX_SOURCE;
    if (crowd) source = source.replace("void main() {", SCENE_CROWD_SKIN_GLSL + "\nvoid main() {\nmat4 crowdModel=u_crowdParent*a_instanceMatrix*gosxCrowdSkin();if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}")
      .replace("a_instanceMatrix *", "crowdModel *");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Shadow shader", (program: any, vertexShader: any, fragmentShader: any) => ({
      program, vertexShader, fragmentShader,
      attributes: scenePBRProgramLocations(gl, program, "position" + (instanced ? " instanceMatrix" : "") + (crowd ? " joints weights pose" : ""), true),
      uniforms: scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix" + (crowd ? " crowdAtlas crowdParent crowdCut" : "")),
    }));
  }

  // Compile the GPU-motion crowd shadow depth shader: color-pass parity, so
  // a moving/animated crowd's shadow tracks the SAME interpolated
  // motion+animation state the color pass draws, not a stale CPU pose. A
  // dedicated function rather than a third createSceneShadowProgram mode:
  // the attribute/uniform set has no overlap with that function's existing
  // instanced/crowd branches (no a_instanceMatrix, no a_pose), so sharing it
  // would add branches without sharing any code.
//
  function createSceneShadowMotionProgram(gl: any) {
    var source = [
      "#version 300 es",
      "precision highp float;",
      "precision highp int;",
      "in vec3 a_position;",
      SCENE_CROWD_MOTION_ATTRIBUTES_GLSL,
      "uniform mat4 u_lightViewProjection;",
      SCENE_CROWD_SKIN_MOTION_GLSL,
      "void main() {",
      "    mat4 crowdModel = u_crowdParent * gosxMotionModel() * gosxCrowdSkinFromPose(gosxCrowdMotionPoseRows());",
      "    if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}",
      "    gl_Position = u_lightViewProjection * (crowdModel * vec4(a_position, 1.0));",
      "}",
    ].join("\n");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Crowd motion shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {

      return {
        program: program,
        vertexShader: vertexShader,
        fragmentShader: fragmentShader,
        attributes: scenePBRAttributeLocations(gl, program, "position joints weights motionPrevPos motionPrevRot motionPrevScale tPrev motionNextPos motionNextRot motionNextScale tNext animState"),
        uniforms: scenePBRUniformLocations(gl, program, "crowdAtlas crowdClipTable now motionExtrapolationSeconds crowdParent crowdCut lightViewProjection"),
      };
    });
  }

  // --- Post-Processing Infrastructure ---

  // Shared vertex shader for all fullscreen post-processing passes.
  const SCENE_POST_VERTEX_SOURCE = [
    "#version 300 es",
    "in vec2 a_position;",
    "in vec2 a_uv;",
    "out vec2 v_uv;",
    "void main() {",
    "v_uv = a_uv;",
    "gl_Position = vec4(a_position, 0.0, 1.0);",
    "}",
  ].join("\n");

  const SCENE_POST_TONEMAPPING_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    SCENE_GLSL_ENCODE_SRGB,
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_exposure;",
    "uniform vec4 u_background;",
    "uniform int u_toneMapMode;",
    "uniform float u_toneContrast;",
    "out vec4 fragColor;",
    "",
    "vec3 aces(vec3 x) {",
    "float a = 2.51;",
    "float b = 0.03;",
    "float c = 2.43;",
    "float d = 0.59;",
    "float e = 0.14;",
    "return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);",
    "}",
    "",
    "vec3 reinhard(vec3 x) {",
    "return x / (x + vec3(1.0));",
    "}",
    "",
    "vec3 filmic(vec3 x) {",
    "x = max(vec3(0.0), x - vec3(0.004));",
    "return clamp((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06), 0.0, 1.0);",
    "}",
    "",
    // Uchimura's tone curve, as in the WebGPU pass (webgpu.ts gtCurve).
    "vec3 gtCurve(vec3 x, float a) {",
    "vec3 cx = clamp(mix(x, vec3(0.0), isnan(x)), vec3(0.0), vec3(1024.0)); float l0 = 0.78 * 0.4 / a; float s0 = 0.22 + l0; float s1 = 0.22 + a * l0;",
    "vec3 w0 = vec3(1.0) - smoothstep(0.0, 0.22, cx); vec3 w2 = step(vec3(s0), cx); vec3 w1 = vec3(1.0) - w0 - w2;",
    "vec3 toe = 0.22 * pow(cx / 0.22, vec3(1.33)); vec3 shoulder = vec3(1.0) - (1.0 - s1) * exp(-a / (1.0 - s1) * (cx - vec3(s0)));",
    "return clamp(toe * w0 + (vec3(0.22) + a * (cx - vec3(0.22))) * w1 + shoulder * w2, 0.0, 1.0);",
    "}",
    "",
    // As compose-present.sel agxCurve.
    "vec3 agx(vec3 color) {",
    "vec3 a = max(color, vec3(0.0)); vec3 c = vec3(dot(vec3(0.8425, 0.0784, 0.0792), a), dot(vec3(0.0423, 0.8785, 0.0792), a), dot(vec3(0.0424, 0.0784, 0.8791), a));",
    "vec3 x = clamp((log2(max(c, vec3(1e-4))) + 12.47393) / 16.5, 0.0, 1.0); vec3 y = ((((15.5 * x - 40.14) * x + 31.96) * x - 6.868) * x + 0.4298) * x * x + 0.1191 * x - 0.0023;",
    "vec3 o = vec3(dot(vec3(1.1969, -0.0980, -0.0990), y), dot(vec3(-0.0529, 1.1519, -0.0990), y), dot(vec3(-0.0530, -0.0980, 1.1511), y)); return pow(max(o, vec3(0.0)), vec3(2.2));",
    "}",
    "",
    "void main() {",
    "vec4 texColor = texture(u_texture, v_uv);",
    "if (u_background.a >= 0.0 && texColor.a == 0.0) { fragColor = u_background; return; }",
    "vec3 color = texColor.rgb;",
    "color *= u_exposure;",
    "if (u_toneMapMode == 0) {",
    "color = clamp(color, 0.0, 1.0);",
    "} else if (u_toneMapMode == 2) {",
    "color = reinhard(color);",
    "} else if (u_toneMapMode == 3) {",
    "color = filmic(color);",
    "} else if (u_toneMapMode == 6) {",
    "color = agx(color);",
    "} else if (u_toneMapMode == 5) {",
    "color = gtCurve(color, max(u_toneContrast, 0.01));",
    "color = gosxEncodeSRGB(color);",
    "fragColor = vec4(color + vec3(fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0, texColor.a);",
    "return;",
    "} else {",
    "color = aces(color);",
    "}",
    "if (u_toneMapMode != 3) {",
    "color = gosxEncodeSRGB(color);",
    "}",
    "fragColor = vec4(color, texColor.a);",
    "}",
  ].join("\n");

  // Bloom bright pass — extracts pixels above luminance threshold.
  const SCENE_POST_BLOOM_BRIGHT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_threshold;",
    "out vec4 fragColor;",
    "void main() {",
    "vec3 color = texture(u_texture, v_uv).rgb;",
    "float brightness = dot(color, vec3(0.2126, 0.7152, 0.0722));",
    "fragColor = vec4(brightness > u_threshold ? color : vec3(0.0), 1.0);",
    "}",
  ].join("\n");

  // Gaussian blur — direction uniform selects horizontal or vertical pass.
  const SCENE_POST_BLUR_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform vec2 u_direction;",
    "uniform vec2 u_blur;",
    "out vec4 fragColor;",
    "void main() {",
    "vec2 texelSize = u_direction / vec2(textureSize(u_texture, 0));",
    "vec3 result = texture(u_texture, v_uv).rgb * u_blur.y;",
    "int pairs = int(ceil(u_blur.x * 1.25));",
    "for (int i = 0; i < pairs; i++) {",
    "vec2 at = float(2 * i) + vec2(1.0, 2.0);",
    "vec2 weights = exp(at * at / (-2.0 * u_blur.x * u_blur.x));",
    "float weight = weights.x + weights.y;",
    "vec2 offset = texelSize * (at.x + weights.y / weight);",
    "result += (texture(u_texture, v_uv + offset).rgb + texture(u_texture, v_uv - offset).rgb) * (weight * u_blur.y);",
    "}",
    "fragColor = vec4(result, 1.0);",
    "}",
  ].join("\n");

  const SCENE_POST_HDR = "#version 300 es\nprecision highp float;\nin vec2 v_uv;\nuniform sampler2D u_texture;\n";
  const SCENE_POST_BLOOM_COMPOSITE_SOURCE = SCENE_POST_HDR + "uniform sampler2D u_bloomTexture;\nuniform float u_intensity;\nout vec4 fragColor;\nvoid main() {\nvec4 base = texture(u_texture, v_uv);\nvec3 scene = base.rgb;\nvec3 bloom = texture(u_bloomTexture, v_uv).rgb;\nfragColor = vec4(scene + bloom * u_intensity, base.a);\n}";
  const SCENE_POST_VIGNETTE_SOURCE = SCENE_POST_HDR + "uniform float u_intensity;\nout vec4 fragColor;\nvoid main() {\nvec4 sampleColor = texture(u_texture, v_uv);\nfloat vignette = 1.0 - smoothstep(0.3, 0.7, length(v_uv - 0.5) * u_intensity);\nfragColor = vec4(sampleColor.rgb * vignette, sampleColor.a);\n}";
  const SCENE_POST_COLORGRADE_SOURCE = SCENE_POST_HDR + "uniform float u_exposure;\nuniform float u_contrast;\nuniform float u_saturation;\nout vec4 fragColor;\nvoid main() {\nvec4 sampleColor = texture(u_texture, v_uv);\nvec3 color = mix(vec3(0.5), sampleColor.rgb * u_exposure, u_contrast);\ncolor = mix(vec3(dot(color, vec3(0.2126, 0.7152, 0.0722))), color, u_saturation);\nfragColor = vec4(clamp(color, 0.0, 1.0), sampleColor.a);\n}";
  const SCENE_POST_FXAA_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "out vec4 fragColor;",
    "",
    "float greenLuma(vec3 c) { return c.g; }",
    "",
    "void main() {",
    "vec2 texelSize = 1.0 / vec2(textureSize(u_texture, 0));",
    "vec3 rgbNW = texture(u_texture, v_uv + vec2(-1.0, -1.0) * texelSize).rgb;",
    "vec3 rgbNE = texture(u_texture, v_uv + vec2( 1.0, -1.0) * texelSize).rgb;",
    "vec3 rgbSW = texture(u_texture, v_uv + vec2(-1.0,  1.0) * texelSize).rgb;",
    "vec3 rgbSE = texture(u_texture, v_uv + vec2( 1.0,  1.0) * texelSize).rgb;",
    "vec3 rgbM  = texture(u_texture, v_uv).rgb;",
    "",
    "float lumaNW = greenLuma(rgbNW);",
    "float lumaNE = greenLuma(rgbNE);",
    "float lumaSW = greenLuma(rgbSW);",
    "float lumaSE = greenLuma(rgbSE);",
    "float lumaM  = greenLuma(rgbM);",
    "",
    "float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));",
    "float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));",
    "",
    "vec2 dir;",
    "dir.x = -((lumaNW + lumaNE) - (lumaSW + lumaSE));",
    "dir.y =  ((lumaNW + lumaSW) - (lumaNE + lumaSE));",
    "",
    "float reduceMul = 1.0 / 8.0;",
    "float reduceMin = 1.0 / 128.0;",
    "float spanMax = 8.0;",
    "float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * (0.25 * reduceMul), reduceMin);",
    "float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);",
    "dir = clamp(dir * rcpDirMin, vec2(-spanMax), vec2(spanMax)) * texelSize;",
    "",
    "vec4 rgbaA = 0.5 * (",
    "texture(u_texture, v_uv + dir * (1.0 / 3.0 - 0.5)) +",
    "texture(u_texture, v_uv + dir * (2.0 / 3.0 - 0.5)));",
    "vec4 rgbaB = rgbaA * 0.5 + 0.25 * (",
    "texture(u_texture, v_uv + dir * -0.5) +",
    "texture(u_texture, v_uv + dir *  0.5));",
    "",
    "float lumaB = greenLuma(rgbaB.rgb);",
    "fragColor = (lumaB < lumaMin || lumaB > lumaMax) ? rgbaA : rgbaB;",
    "}",
  ].join("\n");

  // Create an offscreen framebuffer with HDR color texture and optional depth texture.
  // Uses RGBA16F when EXT_color_buffer_float is available, RGBA8 otherwise.
//
  function sceneWebGLRenderTarget(canvas: any, frameMeta: any) {
    return frameMeta && frameMeta.renderTarget || {
      framebuffer: null, width: canvas.width || 1, height: canvas.height || 1, linear: false,
    };
  }

//
  function scenePBRHasComposite(frameMeta: any) {
    return Boolean(frameMeta && typeof frameMeta.compositeBeforePost === "function");
  }

//
  function scenePBRHasFrameData(mesh: any, points: any, instances: any, lines: any, frameMeta: any, oceanResources: any) {
    return mesh || points || instances || lines || scenePBRHasComposite(frameMeta) || Boolean(oceanResources && oceanResources.renderer);
  }

//
  function scenePBRCompositePass(gl: any, frameMeta: any, target: any) {
    if (scenePBRHasComposite(frameMeta)) frameMeta.compositeBeforePost(target);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

//
  function scenePBRLineBundle(bundle: any, target: any, frameMeta: any) {
    return Object.assign({}, bundle, {
      outputLinear: target.linear,
      surfaces: scenePBRHasComposite(frameMeta) ? [] : bundle.surfaces,
    });
  }

  // The tide writes depth before these surfaces. A submerged panel stays hidden.
//
  function renderScenePBRSurfaces(gl: any, bundle: any, canvas: any, resources: any, target: any) {
    if (!bundle || !resources || !Array.isArray(bundle.surfaces) || bundle.surfaces.length === 0) return;
    target = target || sceneWebGLRenderTarget(canvas, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    // A view target projects from its own camera into its own rectangle.
    const eye = target.eye;
    if (eye) {
      bundle = Object.assign({}, bundle, { camera: eye.camera });
      gl.viewport(eye.viewport.x, eye.viewport.y, eye.viewport.width, eye.viewport.height);
    } else gl.viewport(0, 0, target.width, target.height);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
    var surfaceBundle = Object.assign({}, bundle, { outputLinear: target.linear });
    const surfaceSize = eye ? eye.viewport : target;
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "opaque");
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "alpha");
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "additive");
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
  }

  function createScenePostFBO(gl: any, width: any, height: any, depthTexture?: any) {
    const hdr = Boolean(gl.getExtension("EXT_color_buffer_float")), fbo = gl.createFramebuffer();
    const mkTex = (intFmt: number, fmt: number, ty: number, filt: number, att: number) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, width, height, 0, fmt, ty, null);
      scenePBRTextureParameters(gl, filt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, att, gl.TEXTURE_2D, t, 0);
      return t;
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const colorTex = mkTex(hdr ? gl.RGBA16F : gl.RGBA8, gl.RGBA, hdr ? gl.FLOAT : gl.UNSIGNED_BYTE, gl.LINEAR, gl.COLOR_ATTACHMENT0);
    const depthTex = depthTexture ? mkTex(gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST, gl.DEPTH_ATTACHMENT) : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, colorTex, depthRB: null as any, depthTex, width, height, hdrSupported: hdr, colorFormat: hdr ? "rgba16f" : "rgba8" };
  }

  // Create a ping-pong FBO pair for multi-pass effect processing.
  function createScenePostPingPong(gl: any, width: any, height: any) {
    return {
      a: createScenePostFBO(gl, width, height),
      b: createScenePostFBO(gl, width, height),
    };
  }

  // Fullscreen quad geometry — two-triangle strip with position + UV.
  function createSceneFullscreenQuad(gl: any) {
    var vao = gl.createVertexArray();
    var vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    // Fullscreen quad: position(xy) + uv, 4 vertices as triangle strip.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,  0, 0,
       1, -1,  1, 0,
      -1,  1,  0, 1,
       1,  1,  1, 1,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    return { vao: vao, vbo: vbo };
  }

  // Draw a fullscreen quad using the bound shader program.
  function drawSceneFullscreenQuad(gl: any, quadVAO: any) {
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  // Compile and link a post-processing shader program from the shared
  // vertex shader and a specific fragment shader source.
  function createScenePostProgram(gl: any, fragmentSource: any) {
    return scenePBRCreateProgramInfo(gl, SCENE_POST_VERTEX_SOURCE, fragmentSource, "Post-process shader", function() { return {}; });
  }

  function sceneWebGLNormalizeCustomShaderSource(source: any) {
    if (typeof source !== "string" || source.length === 0) {
      return source;
    }
    if (/^\s*#version\s+300\s+es\b/.test(source)) {
      source = source.replace(/\bprecision\s+(lowp|mediump|highp)\s+int\s*;/g, "precision highp int;");
      return /\bprecision\s+highp\s+int\s*;/.test(source) ? source
        : source.replace(/^(\s*#version[^\r\n]*)(\r?\n|$)/, "$1\nprecision highp int;\n");
    }
    let out = source.replace(/\bprecision\s+(lowp|mediump|highp)\s+float\s*;/g, "precision highp float;");
    out = out.replace(/\bprecision\s+(lowp|mediump|highp)\s+int\s*;/g, "precision highp int;");
    out = /\bprecision\s+highp\s+float\s*;/.test(out) ? out
      : "precision highp float;\n" + out;
    out = /\bprecision\s+highp\s+int\s*;/.test(out) ? out
      : out.replace(/precision\s+highp\s+float\s*;/, "precision highp float;\nprecision highp int;");
    return out;
  }

  // createSceneCustomPostProgram: links a Selena post program using the
  // caller-supplied vertex source (Selena emits its own vertex GLSL).
  function createSceneCustomPostProgram(gl: any, vertexSource: any, fragmentSource: any) {
    vertexSource = sceneWebGLNormalizeCustomShaderSource(vertexSource);
    fragmentSource = sceneWebGLNormalizeCustomShaderSource(fragmentSource);
    return scenePBRCreateProgramInfo(gl, vertexSource, fragmentSource, "Custom post shader", function() { return {}; });
  }

  // Dispose an FBO and its attachments.
  function disposeScenePostFBO(gl: any, fboObj: any) {
    if (!fboObj) return;
    if (fboObj.specularTex) gl.deleteTexture(fboObj.specularTex);
    if (fboObj.colorTex) gl.deleteTexture(fboObj.colorTex);
    if (fboObj.depthTex) gl.deleteTexture(fboObj.depthTex);
    if (fboObj.depthRB) gl.deleteRenderbuffer(fboObj.depthRB);
    if (fboObj.fbo) gl.deleteFramebuffer(fboObj.fbo);
  }

  // ==========================================================================
  // WebGL2 water heightfield simulation (selena GLES sim shaders).
  //
  // A fragment-shader ping-pong driver that runs the selena-compiled GLES water
  // simulation kernels (seed / drop / displacement / simulation / normal) as
  // fullscreen passes over a pair of float state textures. This is the WebGL2
  // fallback for the WebGPU compute water path (16a); the WebGPU path is
  // untouched and still consumes the *WGSL slots. Self-contained + WebGL2-only.
  //
  // State texture layout (RGBA, one texel per grid cell):
  //   x = height, y = velocity, z = surface normal X, w = surface normal Z.
  // The render passes (A2) reconstruct normalY = sqrt(max(0, 1 - z*z - w*w))
  // and use surface normal = vec3(z, normalY, w).
  // ==========================================================================

  // Local numeric coercion (kept independent of the scene-core helpers so the
  // water driver stays self-contained).
  function sceneWaterNum(value: any, fallback: any) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function sceneWaterClamp(value: any, lo: any, hi: any) {
    if (value < lo) return lo;
    if (value > hi) return hi;
    return value;
  }

  function sceneWaterAdvanceRendererClock(clock: any, nowMS: any, active: any, paused: any, options: any) {
    return sceneWaterAdvanceClock(clock, nowMS, active, paused, options);
  }

  // Grid resolution for the heightfield, matching the WebGPU clamp.
  function sceneWaterSimResolution(value: any) {
    var raw = Math.floor(sceneWaterNum(value, 256));
    if (!Number.isFinite(raw) || raw <= 0) raw = 256;
    return Math.max(16, Math.min(512, raw));
  }

  // Detect float render-target capabilities for the water state textures.
  // EXT_color_buffer_float makes RGBA32F (and RGBA16F) color-renderable in
  // WebGL2; EXT_color_buffer_half_float covers only the 16F formats. NEAREST
  // sampling is used unless OES_texture_float_linear is present.
  function sceneWaterGLFloatCaps(gl: any) {
    var colorBufferFloat = Boolean(gl.getExtension("EXT_color_buffer_float"));
    var colorBufferHalfFloat = colorBufferFloat || Boolean(gl.getExtension("EXT_color_buffer_half_float"));
    var floatLinear = Boolean(gl.getExtension("OES_texture_float_linear"));
    return {
      colorBufferFloat: colorBufferFloat,
      colorBufferHalfFloat: colorBufferHalfFloat,
      floatLinear: floatLinear,
    };
  }

  // Allocate one square float state texture wrapped in a framebuffer. Returns
  // null (and cleans up) when the FBO is not framebuffer-complete, so callers
  // can fall back to a lower-precision format.
  function sceneWaterCreateStateTarget(gl: any, size: any, internalFormat: any, dataType: any, filter: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, size, size, 0, gl.RGBA, dataType, null);
    scenePBRTextureParameters(gl, filter);
    var fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    var status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex: tex, fbo: fbo, size: size };
  }

  // Parse a Selena bindings.Layout descriptor (raw JSON string or parsed object).
  function sceneWaterParseDescriptor(raw: any) {
    if (!raw) return null;
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    if (typeof raw === "object") return raw;
    return null;
  }

  function sceneWaterTypeWidth(type: any) { return type === "vec4" ? 4 : type === "vec3" ? 3 : type === "vec2" ? 2 : 1; }
  var sceneWaterUniformLocations = new WeakMap();
  function sceneWaterUniformLocation(gl: any, program: any, name: any) {
    if (!program || !name) return null;
    var locations = sceneWaterUniformLocations.get(program);
    if (!locations) sceneWaterUniformLocations.set(program, locations = new Map());
    if (locations.has(name)) return locations.get(name);
    var loc = gl.getUniformLocation(program, name);
    locations.set(name, loc);
    return loc;
  }
  function sceneWaterForgetUniformLocations(program: any) { if (program) sceneWaterUniformLocations.delete(program); }
  function sceneWaterSetScalarUniform(gl: any, loc: any, type: any, v: any, b = 0) {
    if (type === "float") gl.uniform1f(loc, +v[b]);
    else if (type === "vec2") gl.uniform2f(loc, v[b], v[b + 1]);
    else if (type === "vec3") gl.uniform3f(loc, v[b], v[b + 1], v[b + 2]);
    else if (type === "vec4") gl.uniform4f(loc, v[b], v[b + 1], v[b + 2], v[b + 3]);
  }
  function sceneWaterSetArrayUniform(gl: any, program: any, field: any, value: any, count: any) {
    if (!value?.length) return;
    var w = sceneWaterTypeWidth(field.type), activeCount = Math.min(count, Math.floor(value.length / w));
    for (var i = 0; i < activeCount; i++) {
      var loc = sceneWaterUniformLocation(gl, program, field.name + "[" + i + "]");
      if (loc) sceneWaterSetScalarUniform(gl, loc, field.type, value, i * w);
    }
  }

  // Shared uniform-block field loop. Pass path (includeMissingArrays) must
  // route absent arrays to sceneWaterSetArrayUniform (which no-ops on them)
  // and tolerates a null values map; render path skips null/missing first.
  function sceneWaterSetBlockFields(gl: WebGL2RenderingContext, program: WebGLProgram, descriptor: any, values: any, includeMissingArrays: boolean) {
    var block = descriptor && descriptor.uniformBlock;
    var fields = block && Array.isArray(block.fields) ? block.fields : [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || !field.name) continue;
      var v = includeMissingArrays ? (values ? values[field.name] : undefined) : values[field.name];
      var count = field.count && field.count > 1 ? field.count : 0;
      if (count > 0) {
        if (includeMissingArrays || (v !== undefined && v !== null)) sceneWaterSetArrayUniform(gl, program, field, v, count);
        continue;
      }
      if (v === undefined || v === null) continue;
      var loc = sceneWaterUniformLocation(gl, program, field.name);
      if (!loc) continue;
      if (field.type === "mat4") gl.uniformMatrix4fv(loc, false, v);
      else if (field.type === "mat3") gl.uniformMatrix3fv(loc, false, v);
      else if (field.type === "float") gl.uniform1f(loc, +v);
      else sceneWaterSetScalarUniform(gl, loc, field.type, v, 0);
    }
  }

  // Apply the state sampler unit, texelSize (= 1/resolution), and every
  // uniform-block field of one sim-pass descriptor. `values` maps each field
  // name to a number (scalar) or a flat numeric array (vector/array). Array
  // fields (count > 1) are uploaded per element by name. The previous-state
  // texture must already be bound to the state unit by the caller.
  function sceneWaterApplyPassUniforms(gl: any, program: any, descriptor: any, resolution: any, values: any) {
    if (!descriptor) return;
    var states = Array.isArray(descriptor.states) ? descriptor.states : [];
    for (var s = 0; s < states.length; s++) {
      var glState = states[s] && states[s].gl;
      if (glState && glState.uniform) {
        var sLoc = sceneWaterUniformLocation(gl, program, glState.uniform);
        if (sLoc) gl.uniform1i(sLoc, glState.unit || 0);
      }
    }
    var texelName = descriptor.grid && descriptor.grid.glTexelUniform;
    if (texelName) {
      var texLoc = sceneWaterUniformLocation(gl, program, texelName);
      if (texLoc) gl.uniform2f(texLoc, 1 / resolution, 1 / resolution);
    }
    sceneWaterSetBlockFields(gl, program, descriptor, values, true);
  }

  // GPU-faithful hash mirroring the WebGPU seed kernel's hash01(n)=fract(sin(n)*k).
  function sceneWaterHash01(n: any) {
    var v = Math.sin(n) * 43758.5453123;
    return v - Math.floor(v);
  }

  // Build the seed `drops[64]` uniform array (vec4: xy=uv center, w=signed
  // strength) replicating the WebGPU seedDrops kernel: per-drop hashed centers
  // and alternating polarity so a reset produces the same spread of ripples.
  function sceneWaterBuildSeedDrops(count: any, seedSalt: any, dropStrength: any) {
    count = Math.max(0, Math.min(64, Math.floor(count)));
    var out = new Float32Array(count * 4);
    for (var j = 0; j < count; j++) {
      var jf = j + 1;
      out[j * 4 + 0] = sceneWaterHash01(jf * 12.9898 + seedSalt + 0.173);
      out[j * 4 + 1] = sceneWaterHash01(jf * 78.233 + seedSalt * 1.371 + 0.719);
      out[j * 4 + 2] = 0;
      out[j * 4 + 3] = dropStrength * ((j & 1) === 0 ? -1 : 1);
    }
    return out;
  }

  // createSceneWaterSimWebGL: build a WebGL2 ping-pong heightfield water sim
  // driver from a lowered WaterSystemIR entry (camelCase JSON shape carrying the
  // *FragmentGLES / *VertexGLES sim shaders and shaderDescriptors). Returns a
  // driver object exposing per-event passes (drop / seed / displace), the
  // per-frame step (simulation + normal), the current state texture for the
  // render passes (A2), and dispose(). Returns null when float render targets
  // are unavailable or the required simulation/normal programs fail to compile.
  function sceneWaterFreeStates(gl: any, states: any): any {
    if (states) { for (var i = 0; i < states.length; i++) { gl.deleteTexture(states[i].tex); gl.deleteFramebuffer(states[i].fbo); } }
    return null;
  }

  function createSceneWaterSimWebGL(gl: any, entry: any) {
    if (!gl || !entry || typeof entry !== "object") return null;

    var resolution = sceneWaterSimResolution(entry.resolution);
    var caps = sceneWaterGLFloatCaps(gl);
    if (!caps.colorBufferFloat && !caps.colorBufferHalfFloat) return null;
    var filter = caps.floatLinear ? gl.LINEAR : gl.NEAREST;

    // Prefer RGBA32F; fall back to RGBA16F when 32F is not renderable.
    var formats = [];
    if (caps.colorBufferFloat) formats.push({ internal: gl.RGBA32F, type: gl.FLOAT });
    formats.push({ internal: gl.RGBA16F, type: gl.HALF_FLOAT });

    var states: any = null;
    for (var fi = 0; fi < formats.length; fi++) {
      var a = sceneWaterCreateStateTarget(gl, resolution, formats[fi].internal, formats[fi].type, filter);
      if (!a) continue;
      var b = sceneWaterCreateStateTarget(gl, resolution, formats[fi].internal, formats[fi].type, filter);
      if (!b) { gl.deleteTexture(a.tex); gl.deleteFramebuffer(a.fbo); continue; }
      states = [a, b];
      break;
    }
    if (!states) return null;

    // Shared fullscreen-triangle vertex (every sim shader emits the same one).
    var sharedVertex = entry.simulationVertexGLES || entry.normalVertexGLES ||
      entry.dropVertexGLES || entry.seedVertexGLES || entry.displacementVertexGLES || "";

    var descriptors = entry.shaderDescriptors && typeof entry.shaderDescriptors === "object"
      ? entry.shaderDescriptors : {};

    var passSpecs: Record<string, any> = {
      simulation: { vertex: entry.simulationVertexGLES, fragment: entry.simulationFragmentGLES, desc: "simulation" },
      normal: { vertex: entry.normalVertexGLES, fragment: entry.normalFragmentGLES, desc: "normal" },
      seed: { vertex: entry.seedVertexGLES, fragment: entry.seedFragmentGLES, desc: "seed" },
      drop: { vertex: entry.dropVertexGLES, fragment: entry.dropFragmentGLES, desc: "drop" },
      displacement: { vertex: entry.displacementVertexGLES, fragment: entry.displacementFragmentGLES, desc: "displacement" },
    };

    var programs: Record<string, any> = {};
    var compiledShaders: any[] = [];
    function compilePass(name: any) {
      var spec = passSpecs[name];
      if (!spec || !spec.fragment) return null;
      var vsSrc = spec.vertex || sharedVertex;
      if (!vsSrc) return null;
      var compiled = scenePBRBuildProgram(gl, vsSrc, spec.fragment, "Water sim (" + name + ")");
      if (!compiled) return null;
      gl.deleteShader(compiled.vertexShader); gl.deleteShader(compiled.fragmentShader);
      var prog = compiled.program;
      compiledShaders.push(prog);
      return {
        program: prog,
        descriptor: sceneWaterParseDescriptor(descriptors[spec.desc]),
      };
    }
//
    programs.simulation = compilePass("simulation");
    programs.normal = compilePass("normal");
    if (!programs.simulation || !programs.normal) {
      for (var ci = 0; ci < compiledShaders.length; ci++) gl.deleteProgram(compiledShaders[ci]);
      states = sceneWaterFreeStates(gl, states);
      return null;
    }
    programs.seed = compilePass("seed");
    programs.drop = compilePass("drop");
    programs.displacement = compilePass("displacement");

    // Empty VAO: the sim vertex shaders are attribute-less (gl_VertexID drives a
    // fullscreen triangle), but WebGL2 draws still need a VAO bound so leftover
    // attribute state from PBR draws does not bleed in.
    var emptyVAO = gl.createVertexArray();

    var current = 0; // index of the state holding the latest valid frame.

    // Resting-surface defaults, mirroring the WebGPU runtime clamps.
    var waveSpeed = sceneWaterClamp(sceneWaterNum(entry.waveSpeed, 1.0), 0, 2);
    var damping = sceneWaterClamp(sceneWaterNum(entry.damping, 0.995), 0, 1);
    var normalCellSizeX = 2 * Math.max(0.0001, sceneWaterNum(entry.poolWidth, 1)) / resolution;
    var normalCellSizeZ = 2 * Math.max(0.0001, sceneWaterNum(entry.poolLength, 1)) / resolution;
    var dropRadius = sceneWaterClamp(sceneWaterNum(entry.dropRadius, 0.05), 0.0001, 0.5);
    var dropStrength = sceneWaterClamp(sceneWaterNum(entry.dropStrength, 0.05), -1, 1);
    var seedSalt = sceneWaterNum(entry.seedSalt, (Math.random() * 4096) | 0);

    function clearState() {
      for (var k = 0; k < 2; k++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, states[k].fbo);
        gl.viewport(0, 0, resolution, resolution);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      current = 0;
    }
    clearState();

    // Run one fullscreen pass: read the current state, write the other FBO, swap.
    function runPass(name: any, values: any) {
      var pass = programs[name];
      if (!scenePBRPassReady(gl, pass)) return false;
      var read = states[current];
      var write = states[current ^ 1];
      var unit = 0;
      var descStates = pass.descriptor && Array.isArray(pass.descriptor.states) ? pass.descriptor.states : null;
      if (descStates && descStates[0] && descStates[0].gl) unit = descStates[0].gl.unit || 0;

      gl.bindFramebuffer(gl.FRAMEBUFFER, write.fbo);
      gl.viewport(0, 0, resolution, resolution);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.useProgram(pass.program);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, read.tex);
      sceneWaterApplyPassUniforms(gl, pass.program, pass.descriptor, resolution, values);
      // Normal reconstruction is a physical WaterSystem contract, not an
      // optional shader-layout hint. Bind the cell spacing explicitly as a
      // compatibility backstop for Selena descriptors produced before those
      // params were added (or for hosts that intentionally omit a descriptor).
      // Zero spacing collapses both tangents and normalize(0), poisoning the
      // state texture with NaNs; explicit binding keeps fallback rendering,
      // caustics, picking, and native/browser certification deterministic.
      if (name === "normal") {
        var cellXLoc = sceneWaterUniformLocation(gl, pass.program, "cellSizeX");
        var cellZLoc = sceneWaterUniformLocation(gl, pass.program, "cellSizeZ");
        if (cellXLoc !== null) gl.uniform1f(cellXLoc, normalCellSizeX);
        if (cellZLoc !== null) gl.uniform1f(cellZLoc, normalCellSizeZ);
      }
      gl.bindVertexArray(emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
      current ^= 1;
      return true;
    }

    var normalDirty = false;
    var simulationPassCount = 0;
    var normalPassCount = 0;

    // Run solver passes independently from normal reconstruction so catch-up
    // ticks can batch 2*N solver passes followed by exactly one normal pass.
    function simulate(substeps: any) {
      substeps = Math.max(0, Math.floor(sceneWaterNum(substeps, 0)));
      if (substeps <= 0) return 0;
      var simValues = { waveSpeed: waveSpeed, damping: damping };
      for (var i = 0; i < substeps; i++) runPass("simulation", simValues);
      simulationPassCount += substeps;
      normalDirty = true;
      return substeps;
    }

    function recomputeNormal() {
      if (!normalDirty) return false;
      if (!runPass("normal", { cellSizeX: normalCellSizeX, cellSizeZ: normalCellSizeZ })) return false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      normalDirty = false;
      normalPassCount++;
      return true;
    }

    function drop(opts: any) {
      if (!programs.drop) return false;
      var x = opts && opts.x != null ? +opts.x : sceneWaterNum(entry.dropX, 0);
      var z = opts && opts.z != null ? +opts.z : sceneWaterNum(entry.dropZ, 0);
      var applied = runPass("drop", { dropCenter: [sceneWaterClamp(x, -1, 1), sceneWaterClamp(z, -1, 1)], dropRadius: sceneWaterClamp(opts && opts.radius != null ? +opts.radius : dropRadius, 0.0001, 0.5), dropStrength: opts && opts.strength != null ? +opts.strength : dropStrength });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function seed(opts?: any) {
      if (!programs.seed) return false;
      var count = Math.max(0, Math.min(64, Math.floor(opts && opts.count != null ? opts.count : sceneWaterNum(entry.seedDrops, 7))));
      if (count <= 0) return false;
      var radius = opts && opts.radius != null ? +opts.radius : dropRadius;
      var strength = opts && opts.strength != null ? +opts.strength : dropStrength;
      var salt = opts && opts.seedSalt != null ? +opts.seedSalt : seedSalt;
      var applied = runPass("seed", { dropCount: count, dropRadius: sceneWaterClamp(radius, 0.0001, 0.5), drops: sceneWaterBuildSeedDrops(count, salt, strength) });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function displace(source: any) {
      if (!programs.displacement) return false;
      source = source || entry;
      var center = [sceneWaterNum(source.objectX, 0), sceneWaterNum(source.objectY, 0), sceneWaterNum(source.objectZ, 0)];
      var prev = source.objectPreviousSet ? [sceneWaterNum(source.objectPreviousX, center[0]), sceneWaterNum(source.objectPreviousY, center[1]), sceneWaterNum(source.objectPreviousZ, center[2])] : center;
      var spheres = null;
      if (Array.isArray(source.objectDisplacementSpheres)) {
        spheres = new Float32Array(source.objectDisplacementSpheres.length * 4);
        for (var si = 0; si < source.objectDisplacementSpheres.length; si++) {
          var sp = source.objectDisplacementSpheres[si] || {};
          spheres[si * 4] = sceneWaterNum(sp.offsetX, 0);
          spheres[si * 4 + 1] = sceneWaterNum(sp.offsetY, 0);
          spheres[si * 4 + 2] = sceneWaterNum(sp.offsetZ, 0);
          spheres[si * 4 + 3] = Math.max(0.0001, sceneWaterNum(sp.radius, 0));
        }
      }
      var applied = runPass("displacement", {
        objectKind: sceneWaterRenderObjectKind(source),
        displacementScale: Math.max(0, sceneWaterNum(source.objectDisplacementScale, 1)),
        objectCenter: center, objectPrevCenter: prev, objectRadius: sceneWaterNum(source.objectRadius, 0.1),
        objectHalfSize: [sceneWaterNum(source.objectHalfSizeX, 0.1), sceneWaterNum(source.objectHalfSizeY, 0.1), sceneWaterNum(source.objectHalfSizeZ, 0.1)],
        sphereCount: spheres ? Math.floor(spheres.length / 4) : 0, spheres: spheres,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }
    function dispose() {
      for (var ci = 0; ci < compiledShaders.length; ci++) if (compiledShaders[ci]) { sceneWaterForgetUniformLocations(compiledShaders[ci]); gl.deleteProgram(compiledShaders[ci]); }
      compiledShaders.length = 0; programs = {}; states = sceneWaterFreeStates(gl, states);
      if (emptyVAO) { gl.deleteVertexArray(emptyVAO); emptyVAO = null; }
    }

    return {
      resolution: resolution,
      // The texture render passes (A2) sample the heightfield from this handle.
      currentStateTexture: function() { return states ? states[current].tex : null; },
      simulate: simulate,
      recomputeNormal: recomputeNormal,
      drop: drop,
      seed: seed,
      displace: displace,
      getStats: function() {
        return {
          simulationPasses: simulationPassCount,
          normalPasses: normalPassCount,
          normalDirty: normalDirty,
        };
      },
      dispose: dispose,
    };
  }

  // ===========================================================================
  // A2: WebGL2 water RENDER passes (pool + object + surface).
  //
  // Companion to the A1 sim driver above. Given a lowered WaterSystemIR entry
  // (carrying the selena *GLES render shaders + shaderDescriptors) and a live
  // sim driver, this draws a depth-tested water scene each frame:
  //   1. pool  — procedural box (floor + 4 walls), tile + caustic + shadow.
  //   2. object — analytic floating sphere/cube via the object-material program.
  //   3. surface (above) — procedural grid VTF-displaced by the state height,
  //      Fresnel reflection (sky cube) + refraction + water tint.
  // The WebGPU render path (16a-scene-webgpu.js) is the behavioral reference for
  // draw order (pool -> object -> surface, depthCompare less-equal) and camera.
  // ===========================================================================

  // Parse a "#rrggbb" / "#rgb" hex string to a normalized [r,g,b] triple.
  function sceneWaterRenderHexColor(value: any, fallback: any) {
    var fb = fallback || [0.5, 0.7, 0.9];
    if (typeof value !== "string") return fb.slice();
    var s = value.trim();
    if (s.charAt(0) === "#") s = s.slice(1);
    if (s.length === 3) s = s.replace(/./g, "$&$&");
    if (s.length < 6) return fb.slice();
    var rgb = [0, 2, 4].map(function(offset) { return parseInt(s.slice(offset, offset + 2), 16) / 255; });
    return rgb.every(Number.isFinite) ? rgb : fb.slice();
  }

  // A 1x1 RGBA texture (used for the caustic + shadow stubs and as the
  // image-load placeholder for the tile texture).
  function sceneWaterRenderSolidTexture(gl: any, r: any, g: any, b: any, a: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([r & 255, g & 255, b & 255, a & 255]));
    scenePBRTextureParameters(gl, gl.LINEAR, gl.REPEAT);
    return tex;
  }

  // Allocate an RGBA8 color render target (texture + FBO) for the caustics and
  // object-shadow render-to-texture passes. LINEAR/CLAMP so the pool + surface
  // can project-sample it without wrap artifacts. Returns null when the FBO is
  // incomplete so the caller can fall back to the solid stub.
  function sceneWaterRenderCreateColorTarget(gl: any, size: any) {
    return sceneWaterCreateStateTarget(gl, size, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
  }
  function sceneWaterRenderCreateColorDepthTarget(gl: any, size: any) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    scenePBRTextureParameters(gl, gl.LINEAR);
    var depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
    var fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    var status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(tex);
      gl.deleteRenderbuffer(depth);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex: tex, depth: depth, fbo: fbo, size: size };
  }

  // Find the live world-space mesh for the active water object inside a render
  // bundle. The scene core bakes every mesh object's world-space triangle soup
  // into bundle.worldMeshPositions / worldMeshUVs (non-indexed), with each
  // bundle.meshObjects entry carrying a vertexOffset / vertexCount window into
  // them. We match the active object by id (float-duck / float-torus), falling
  // back to the first visible mesh carrying a model material. Returns
  // { positions, uvs, count, id, texture } (typed sub-arrays) or null.
  function sceneWaterRenderFindBundleMesh(bundle: any, targetID: any) {
    if (!bundle) return null;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : null;
    var worldPos = bundle.worldMeshPositions;
    var worldUV = bundle.worldMeshUVs;
    var worldNormal = bundle.worldMeshNormals;
    if (!objects || !objects.length || !worldPos || !worldUV) return null;
    var chosen = null;
    for (var i = 0; i < objects.length; i++) {
      var o = objects[i];
      if (!o) continue;
      var count = Math.floor(sceneWaterNum(o.vertexCount, 0));
      var offset = Math.floor(sceneWaterNum(o.vertexOffset, 0));
      if (count <= 0 || offset < 0) continue;
      var id = String(o.id || "");
      if (targetID && (id === targetID || id.indexOf(targetID + ":") === 0 || id.indexOf(targetID + "-prim") === 0)) {
        chosen = { obj: o, offset: offset, count: count, id: id };
        break;
      }
      if (!chosen) chosen = { obj: o, offset: offset, count: count, id: id };
    }
    if (!chosen) return null;
    var start = chosen.offset * 3;
    var endP = start + chosen.count * 3;
    var startUV = chosen.offset * 2;
    var endUV = startUV + chosen.count * 2;
    if (endP > worldPos.length || endUV > worldUV.length) return null;
    var positions = worldPos instanceof Float32Array
      ? worldPos.subarray(start, endP)
      : new Float32Array(worldPos.slice(start, endP));
    var uvs = worldUV instanceof Float32Array
      ? worldUV.subarray(startUV, endUV)
      : new Float32Array(worldUV.slice(startUV, endUV));
    // Normals are baked world-space, same order/stride as positions (see
    // 10-runtime-scene-core.js: worldMeshPositions/worldMeshNormals/worldMeshUVs
    // are pushed together per vertex). Optional/defensive: a bundle lacking
    // worldMeshNormals (or a length mismatch) falls back to null and the
    // caller (refreshMeshUpload) uses a safe non-NaN default normal.
    var normals = null;
    if (worldNormal && endP <= worldNormal.length) {
      normals = worldNormal instanceof Float32Array
        ? worldNormal.subarray(start, endP)
        : new Float32Array(worldNormal.slice(start, endP));
    }
    return {
      positions: positions, normals: normals, uvs: uvs, count: chosen.count,
      id: chosen.id, texture: chosen.obj && chosen.obj.texture || "",
    };
  }

  function sceneWaterRenderObjectColor(bundle: any, targetID: any, fallback: any) {
    var objects = bundle && bundle.meshObjects || [];
    for (var i = 0; i < objects.length; i++) {
      var object = objects[i], id = String(object && object.id || "");
      if (!targetID || !(id === targetID || id.indexOf(targetID + ":") === 0 || id.indexOf(targetID + "-prim") === 0)) continue;
      var material = bundle.materials && bundle.materials[object.materialIndex];
      var color = material && material.customUniforms && material.customUniforms.baseColor;
      if (Array.isArray(color) && color.length >= 4) return color;
    }
    return fallback;
  }
  // Map the active water object to its bundle mesh id (WebGPU parity).
  function sceneWaterRenderActiveMeshID(activeObject: any, objectSubtype: any, objectKind: any) {
    var a = String(activeObject || "").trim().toLowerCase();
    var s = String(objectSubtype || "").trim().toLowerCase();
    if (s.indexOf("duck") >= 0 || a.indexOf("duck") >= 0) return "float-duck";
    if (s.indexOf("torus") >= 0 || a.indexOf("torus") >= 0) return "float-torus";
    if (a.indexOf("sphere") >= 0) return "float-sphere";
    if (a.indexOf("cube") >= 0 || a.indexOf("box") >= 0) return "float-cube";
    return "";
  }

  // Load a 2D texture from a URL. Returns a texture immediately (1x1 grey
  // placeholder) and uploads the decoded image when it arrives.
  function sceneWaterRenderLoad2D(gl: any, url: any) {
    var tex = sceneWaterRenderSolidTexture(gl, 128, 128, 128, 255);
    if (!url || typeof Image === "undefined") return tex;
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function() {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      var w = img.width, h = img.height;
      if ((w & (w - 1)) === 0 && (h & (h - 1)) === 0) {
        gl.generateMipmap(gl.TEXTURE_2D);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
    };
    img.src = url;
    return tex;
  }

  // Resolve the 6 cube-map face URLs from a base, mirroring the WebGPU path's
  // convention (no -Y image; +Y is reused for both poles).
  function sceneWaterRenderCubeFaceURLs(value: any) {
    var base = typeof value === "string" ? value.trim() : "";
    if (!base) return null;
    if (base.indexOf("{face}") >= 0) {
      return ["xpos", "xneg", "ypos", "ypos", "zpos", "zneg"].map(function(f) { return base.replace("{face}", f); });
    }
    if (base.charAt(base.length - 1) !== "/") base += "/";
    return ["xpos.jpg", "xneg.jpg", "ypos.jpg", "ypos.jpg", "zpos.jpg", "zneg.jpg"].map(function(f) { return base + f; });
  }

  // Load a cube texture from a base URL. Returns a texture immediately (a
  // bluish 1x1-per-face placeholder) and uploads each decoded face as it loads.
  function sceneWaterRenderLoadCube(gl: any, value: any) {
    var faceTargets = [
      gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_X,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y,
      gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
    ];
    var placeholders = [
      [150, 190, 210], [110, 155, 180], [190, 220, 232],
      [190, 220, 232], [125, 170, 195], [90, 135, 165],
    ];
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
    for (var i = 0; i < 6; i++) {
      var c = placeholders[i];
      gl.texImage2D(faceTargets[i], 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
        new Uint8Array([c[0], c[1], c[2], 255]));
    }
    scenePBRTextureParameters(gl, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.TEXTURE_CUBE_MAP);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    var urls = sceneWaterRenderCubeFaceURLs(value);
    if (!urls || typeof Image === "undefined") return tex;
    for (var f = 0; f < 6; f++) {
      (function(target, url) {
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function() {
          gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        };
        img.src = url;
      })(faceTargets[f], urls[f]);
    }
    return tex;
  }

  // Set every uniform-block field named in a render descriptor from a values
  // map. Handles mat4/mat3, float, vec2/3/4, and fixed-size vec arrays.
  function sceneWaterRenderSetUniforms(gl: any, program: any, descriptor: any, values: any) {
    sceneWaterSetBlockFields(gl, program, descriptor, values, false);
  }

  // The 65-point trefoil torus-knot polyline surface.sel's SDF sphere-trace
  // reads via `context { knot : array<vec4,65> }`. Pure constant (function of
  // the loop index only — the shader used to rebuild it per FRAGMENT, ~260
  // transcendentals plus a 1040-byte dynamically indexed private array), so it
  // is computed once and cached module-level; the renderer uploads it a single
  // time per linked surface program (GL uniform values persist per program).
  // Formula is byte-identical to the old in-shader loop.
  var sceneWaterKnotUniformCache: any;
  function sceneWaterKnotUniformArray() {
    var out = sceneWaterKnotUniformCache;
    if (!out) {
      // .w of every element stays 0 (Float32Array zero-init), matching the
      // old vec4f(..., 0.0) fourth component.
      sceneWaterKnotUniformCache = out = new Float32Array(65 * 4);
      for (var ki = 0; ki <= 64; ki++) {
        var theta = ki / 64.0 * 6.283185307;
        var rad = 0.17 * (2.0 + Math.cos(3.0 * theta)) * 0.5;
        var offset = ki * 4;
        out[offset] = rad * Math.cos(2.0 * theta);
        out[offset + 1] = -0.17 * Math.sin(3.0 * theta) * 0.5;
        out[offset + 2] = rad * Math.sin(2.0 * theta);
      }
    }
    return out;
  }

  // Bind an ordered list of samplers to sequential texture units and point each
  // GLSL sampler uniform at its unit. list entries: {name, target, tex}.
  function sceneWaterRenderBindSamplers(gl: any, program: any, list: any) {
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(b.target, b.tex);
      var loc = sceneWaterUniformLocation(gl, program, b.name);
      if (loc) gl.uniform1i(loc, i);
    }
  }

  // The sampler-uniform name carrying the ping-pong state for one render pass.
  // A constant (0,1,0) normal repeated `count` times: the safe fallback used
  // when a mesh soup lookup can't produce real per-vertex normals (see
  // refreshMeshUpload). Matches the pre-fix flat-shading "up" vector so a
  // missing-data edge case degrades to the old flat look instead of NaN.
  function sceneWaterRenderConstantUpNormals(count: any) {
    var out = new Float32Array(Math.max(0, count) * 3);
    for (var i = 0; i < out.length; i += 3) {
      out[i] = 0; out[i + 1] = 1; out[i + 2] = 0;
    }
    return out;
  }

  function sceneWaterRenderStateUniform(descriptor: any) {
    var states = descriptor && Array.isArray(descriptor.states) ? descriptor.states : [];
    if (states[0] && states[0].gl && states[0].gl.uniform) return states[0].gl.uniform;
    return "stateTex";
  }

  // The object-material GLES fragment samples the live heightfield via the `uv`
  // varying (stateAt(vUv)) and decides "submerged" from worldPos.y. The WebGPU
  // sibling samples the water at the fragment's WORLD xz instead, so we bake the
  // mesh uv as the pool's water-UV (worldXZ -> [0,1]) — this aligns the caustic
  // boost + submerged test with the object's actual footprint instead of the raw
  // parametric uv, which is what makes the object read as a lit solid (not a flat
  // cyan blob sampling the wrong cell).
  function sceneWaterRenderWaterUV(x: any, z: any, poolWidth: any, poolLength: any) {
    var duw = Math.max(poolWidth * 2, 0.001);
    var dul = Math.max(poolLength * 2, 0.001);
    var u = (x / duw) + 0.5;
    var v = (z / dul) + 0.5;
    return [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
  }

  function sceneWaterBindMeshAttr(gl: any, program: any, name: any, size: any, buf: any, data: any, usage: any) {
    var loc = gl.getAttribLocation(program, name);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); }
    return buf;
  }

  // Upload a baked position(vec3)+uv(vec2) indexed mesh and return its VAO.
  function sceneWaterRenderUploadMesh(gl: any, program: any, positions: any, normals: any, uvs: any, indices: any) {
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    var posBuf = sceneWaterBindMeshAttr(gl, program, "position", 3, gl.createBuffer(), new Float32Array(positions), gl.STATIC_DRAW);
    var normalBuf = sceneWaterBindMeshAttr(gl, program, "normal", 3, gl.createBuffer(), new Float32Array(normals), gl.STATIC_DRAW);
    var uvBuf = sceneWaterBindMeshAttr(gl, program, "uv", 2, gl.createBuffer(), new Float32Array(uvs), gl.STATIC_DRAW);
    var idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao: vao, count: indices.length, buffers: [posBuf, normalBuf, uvBuf, idxBuf] };
  }

  // Generate a UV-sphere mesh with world-space positions baked in (center +
  // radius * unit). The object-material vertex shader passes `position` straight
  // through as worldPos, so positions must already be in world space. A sphere's
  // normal is just the normalized center->vertex direction, i.e. the same unit
  // vector (nx, ny, nz) used to place the vertex, so it is baked world-space too
  // (mirrors the WebGPU/generic-PBR convention: normalMatrix is always identity
  // there because normals reach the shader already in world space).
  function sceneWaterRenderBuildSphere(gl: any, program: any, center: any, radius: any, poolWidth: any, poolLength: any, segments: any, rings: any) {
    segments = segments || 32;
    rings = rings || 24;
    var positions = [];
    var normals = [];
    var uvs = [];
    for (var y = 0; y <= rings; y++) {
      var v = y / rings;
      var phi = v * Math.PI;
      for (var x = 0; x <= segments; x++) {
        var u = x / segments;
        var theta = u * Math.PI * 2;
        var nx = Math.sin(phi) * Math.cos(theta);
        var ny = Math.cos(phi);
        var nz = Math.sin(phi) * Math.sin(theta);
        var wx = center[0] + nx * radius;
        var wy = center[1] + ny * radius;
        var wz = center[2] + nz * radius;
        positions.push(wx, wy, wz);
        normals.push(nx, ny, nz);
        var wuv = sceneWaterRenderWaterUV(wx, wz, poolWidth, poolLength);
        uvs.push(wuv[0], wuv[1]);
      }
    }
    var indices = [];
    var stride = segments + 1;
    for (var ry = 0; ry < rings; ry++) {
      for (var rx = 0; rx < segments; rx++) {
        var a = ry * stride + rx;
        var b = a + stride;
        indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    return sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices);
  }

  // Generate an axis-aligned box mesh with world-space positions baked in
  // (center +/- half on each axis). Used for objectKind == cube so the floating
  // object is a real box, not the sphere approximation. uv is baked as the pool
  // water-UV like the sphere so the submerged + caustic logic matches.
  function sceneWaterRenderBuildBox(gl: any, program: any, center: any, half: any, poolWidth: any, poolLength: any) {
    var hx = Math.max(half[0], 0.001), hy = Math.max(half[1], 0.001), hz = Math.max(half[2], 0.001);
    var cx = center[0], cy = center[1], cz = center[2];
    var faces = [[0, 2, 3, 1, 0, 0, -1], [4, 5, 7, 6, 0, 0, 1], [0, 4, 6, 2, -1, 0, 0], [1, 3, 7, 5, 1, 0, 0], [2, 6, 7, 3, 0, 1, 0], [0, 1, 5, 4, 0, -1, 0]];
    var positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
    for (const f of faces) {
      var base = positions.length / 3;
      for (var k = 0; k < 4; k++) {
        var ci = f[k], px = cx + (ci & 1 ? hx : -hx), py = cy + (ci & 2 ? hy : -hy), pz = cz + (ci & 4 ? hz : -hz);
        positions.push(px, py, pz); normals.push(f[4], f[5], f[6]);
        var wuv = sceneWaterRenderWaterUV(px, pz, poolWidth, poolLength); uvs.push(wuv[0], wuv[1]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices);
  }

  // Map an objectKind string to the float the render shaders expect:
  // none=0, sphere=1, cube=2, compound=3 (mirrors the WebGPU path).
  function sceneWaterRenderObjectKind(entry: any) {
    var raw = entry && (entry.objectKind || entry.activeObject) || "";
    var v = String(raw).trim().toLowerCase();
    if (!v || v === "none") return 0;
    if (v.indexOf("sphere") >= 0 || v.indexOf("ball") >= 0) return 1;
    if (v.indexOf("cube") >= 0 || v.indexOf("box") >= 0) return 2;
    return 3;
  }

  // Mirrors sceneWaterPoolShapeRounded in 16a-scene-webgpu.js verbatim: true
  // iff entry.poolShape selects the rounded-corner pool variant that pool.sel's
  // `if (poolShape > 0.5 && cornerRadius > 0.0001)` vertex() branch models.
  function sceneWaterPoolShapeRounded(entry: any) {
    if (!entry || typeof entry.poolShape !== "string") return false;
    var value = entry.poolShape.trim().toLowerCase();
    return value === "rounded box" || value === "rounded" || value === "roundbox";
  }

  // createSceneWaterRendererWebGL: a self-contained WebGL2 renderer for the
  // water demo, used only by the temporary force-WebGL verification hook (A2).
  // It owns the sim driver, render programs, textures and a sphere mesh, and
  // exposes the standard renderer interface (kind/render/dispose) the mount
  // drives. Returns null when the float sim or required render programs are
  // unavailable, so the caller can fall back to the normal renderer path.
  function sceneWaterDeletePrograms(gl: any, progs: any) {
    for (var i = 0; i < progs.length; i++) if (progs[i]) gl.deleteProgram(progs[i]);
  }

  function createSceneWaterRendererWebGL(gl: any, canvas: any, entry: any) {
    if (!gl || !entry) return null;
    var sim = createSceneWaterSimWebGL(gl, entry)!; // the functions below run only past this null check
    if (!sim) return null;

    var descriptors = entry.shaderDescriptors && typeof entry.shaderDescriptors === "object"
      ? entry.shaderDescriptors : {};

    function compile(vsSrc: any, fsSrc: any, label: any) {
      if (!vsSrc || !fsSrc) return null;
      // selena's GLES emitter now declares `precision highp float;` for fragment
      // stages, matching the ES 3.00 vertex default (highp), so the shared
      // uniforms (mvp, poolWidth, ...) agree in precision across stages and the
      // program links without the earlier mediump->highp fragment rewrite.
      var compiled = scenePBRBuildProgram(gl, vsSrc, fsSrc, label);
      if (!compiled) return null;
      gl.deleteShader(compiled.vertexShader); gl.deleteShader(compiled.fragmentShader);
      return compiled.program;
    }

    const [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram] = [
      ["poolVertexGLES", "poolFragmentGLES", "Water pool"],
      ["surfaceVertexGLES", "surfaceFragmentGLES", "Water surface"],
      ["objectMaterialVertexGLES", "objectMaterialFragmentGLES", "Water object"],
      ["duckMaterialVertexGLES", "duckMaterialFragmentGLES", "Water duck"],
      ["causticsVertexGLES", "causticsFragmentGLES", "Water caustics"],
      ["objectShadowVertexGLES", "objectShadowFragmentGLES", "Water object shadow"],
    ].map(([vk, fk, lbl]) => compile(entry[vk], entry[fk], lbl));
    var compoundShadowProgram = compile(entry.compoundShadowVertexGLES, entry.compoundShadowFragmentGLES, "Water compound shadow");
    if (!poolProgram || !surfaceProgram) {
      sim.dispose();
      if (compoundShadowProgram) gl.deleteProgram(compoundShadowProgram);
      sceneWaterDeletePrograms(gl, [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram]);
      return null;
    }

    const [poolDesc, surfaceDesc, objectDesc, duckDesc, causticsDesc, shadowDesc, compoundShadowDesc] =
      ["pool", "surface", "objectMaterial", "duckMaterial", "caustics", "objectShadow", "compoundShadow"].map(function(k) { return sceneWaterParseDescriptor(descriptors[k]); });

    // The torus-knot polyline context array is a pure constant, so upload it
    // ONCE per linked surface program instead of per frame (uniform values
    // persist on the program object; sceneWaterRenderSetUniforms skips every
    // field the values map doesn't name, so only knot[0..64] is written here).
    scenePBRWhenProgramReady(gl, surfaceProgram, function() {
      gl.useProgram(surfaceProgram);
      sceneWaterRenderSetUniforms(gl, surfaceProgram, surfaceDesc, { knot: sceneWaterKnotUniformArray() });
      gl.useProgram(null);
    });

    // Pool dims / optics from the entry.
    var poolWidth = sceneWaterNum(entry.poolWidth, 1);
    var poolLength = sceneWaterNum(entry.poolLength, 1);
    var poolHeight = sceneWaterNum(entry.poolHeight, 1);

    // Rounded-corner pool wiring: mirrors 16a-scene-webgpu.js's
    // sceneWaterUniformData/drawWaterPoolEntries pairing exactly.
    // The maximum radius derives from the live pool dimensions in drawFrame,
    // matching the WebGPU path's system.waterCornerRadius derivation.
    //
    // The rounded flag / clamped uniform value / draw-call vertex count are
    // deliberately NOT captured here from `entry` -- they are recomputed
    // every drawFrame() from the live bundle entry (see the live* locals
    // near liveEntry below), because `entry` is only a renderer-creation-time
    // snapshot: a runtime poolShape/cornerRadius change from the control form
    // (e.g. switching to "Rounded Box") lands in the bundle's
    // waterSystems[0], never mutates this captured object in place. This
    // mirrors drawFrame's pre-existing liveEntry/liveKindNum pattern used for
    // runtime object-selection changes, and WebGPU's drawWaterPoolEntries,
    // which reads `system.entry` fresh every pass for the identical reason.
    // Geometry sizes. The box pool is 5 faces (floor + 4 walls) * 6 vertices;
    // the rounded pool is pool.sel's 44*3 floor-fan + 44*6 wall-strip = 44*9
    // (see livePoolVertexCount in drawFrame for the live per-frame pick).
    var authoredSurfaceResolution = Math.max(2, Math.min(512,
      Math.floor(sceneWaterNum(entry.surfaceResolution, sim.resolution)) || sim.resolution));
    function waterSurfaceGridProfile(cap: any) {
      var resolution = Math.max(2, Math.min(cap, authoredSurfaceResolution));
      var cells = resolution - 1;
      return { resolution: resolution, vertexCount: cells * cells * 6 };
    }
    // Surface grids are procedural (gl_VertexID), so caching is just the exact
    // resolution/count pair; quality changes allocate no geometry buffers.
    var surfaceGridProfiles = Object.create(null);
    function cachedWaterSurfaceGrid(cap: any) {
      var requested = Math.max(2, Math.min(authoredSurfaceResolution,
        Math.floor(sceneWaterNum(cap, authoredSurfaceResolution))));
      var key = String(requested);
      if (!surfaceGridProfiles[key]) surfaceGridProfiles[key] = waterSurfaceGridProfile(requested);
      return surfaceGridProfiles[key];
    }
    var activeSurfaceGrid = cachedWaterSurfaceGrid(authoredSurfaceResolution);
    var gridResolution = activeSurfaceGrid.resolution;
    var surfaceVertexCount = activeSurfaceGrid.vertexCount;
    var emptyVAO = gl.createVertexArray();

    var objectCenter = [sceneWaterNum(entry.objectX, 0), sceneWaterNum(entry.objectY, -0.5), sceneWaterNum(entry.objectZ, 0)];
    var objectHalf = [sceneWaterNum(entry.objectHalfSizeX, 0), sceneWaterNum(entry.objectHalfSizeY, 0), sceneWaterNum(entry.objectHalfSizeZ, 0)];
    var objectRadius = sceneWaterNum(entry.objectRadius, 0.25);
    var identity3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    var identity4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // Textures: real tile + sky cube. Caustics + object-shadow are rendered to
    // their own RTTs each frame (sizes mirror the WebGPU path: caustics =
    // causticsResolution, shadow = objectShadowResolution). The solid stubs
    // remain as the fallback when the RTT or its program is unavailable.
    var tileTex = sceneWaterRenderLoad2D(gl, entry.tileTexture);
    var skyTex = sceneWaterRenderLoadCube(gl, entry.cubeMap);
    var causticStub = sceneWaterRenderSolidTexture(gl, 14, 16, 18, 255); // ~0.06 grey
    var shadowStub = sceneWaterRenderSolidTexture(gl, 0, 0, 0, 255);     // 0 => no shadow

    // Authored values are the immutable upper bound for every adaptive tier.
    const clampRes = (v: any, minV = 64, maxV = 2048, def = 512) => Math.max(minV, Math.min(maxV, Math.floor(sceneWaterNum(v, def)) || def));
    var authoredCausticsSize = clampRes(entry.causticsResolution);
    var authoredShadowSize = clampRes(entry.objectShadowResolution);
    var authoredObjectTextureSize = clampRes(entry.objectTextureResolution);
    var authoredObjectTexturePixelBudget = clampRes(entry.objectTexturePixelBudget, 3, 1e9, authoredObjectTextureSize * authoredObjectTextureSize * 3);
    var waterQuality = "full";
    var causticsSize = authoredCausticsSize;
    var shadowSize = authoredShadowSize;
    // Defer quality-dependent RTT allocation until the first frame supplies its
    // quality contract. This avoids allocating authored/full targets only to
    // replace them immediately when the initial requested tier is balanced.
    var causticsTarget: any = null;
    // One shared shadow RTT: either shadowProgram (sphere/cube) or
    // compoundShadowProgram (compound) renders into it per frame — the pool
    // pass only ever samples the single "shadowTexture" result.
    var shadowTarget: any = null;
    // Compound-shadow proxy-sphere uniform scratch: vec4(offsetX, offsetY,
    // offsetZ, radius) per sphere, raw world units matching the objectCenterX/Z
    // convention this renderer already uses for the analytic shadow pass (see
    // liveCenter below) — NOT the WebGPU path's poolWidth/poolLength-normalized
    // storage-buffer convention. Capped to the compound-shadow.sel array<vec4,32>.
    var COMPOUND_SHADOW_MAX_SPHERES = 32;
    var compoundShadowSpheres = new Float32Array(COMPOUND_SHADOW_MAX_SPHERES * 4);
    // Fills compoundShadowSpheres from a live entry's objectDisplacementSpheres
    // ({offsetX, offsetY, offsetZ, radius} objects, per WaterDemoData's
    // duckDisplacementSpheres()/torusKnotDisplacementSpheres()) and returns the
    // active sphere count. Zero-radius / missing entries are skipped, mirroring
    // sceneWaterDisplacementSpheres' skip-non-positive-radius rule.
    function fillCompoundShadowSpheres(list: any) {
      var count = 0;
      if (Array.isArray(list)) {
        for (var i = 0; i < list.length && count < COMPOUND_SHADOW_MAX_SPHERES; i++) {
          var s = list[i];
          var radius = s ? +s.radius : 0;
          if (!(radius > 0)) continue;
          var base = count * 4;
          compoundShadowSpheres[base] = sceneWaterNum(s.offsetX, 0);
          compoundShadowSpheres[base + 1] = sceneWaterNum(s.offsetY, 0);
          compoundShadowSpheres[base + 2] = sceneWaterNum(s.offsetZ, 0);
          compoundShadowSpheres[base + 3] = radius;
          count++;
        }
      }
      for (var z = count * 4; z < compoundShadowSpheres.length; z++) compoundShadowSpheres[z] = 0;
      return count;
    }

    function waterShadowSignature(kind: any, meshID: any, center: any, radius: any, half: any, lightDir: any, width: any, length: any, useCompound: any, sphereCount: any) {
      var parts = [kind, meshID, center[0], center[2], radius, half[0], half[2],
        lightDir[0], lightDir[1], lightDir[2], width, length, useCompound ? 1 : 0];
      if (useCompound) {
        // Compound shadow position includes object height and every authored
        // proxy sphere. Rebuild only when the exact footprint inputs change.
        parts.push(center[1], half[1], sphereCount);
        for (var i = 0; i < sphereCount * 4; i++) parts.push(compoundShadowSpheres[i]);
      }
      return parts.join(":");
    }
    // Live caustic/shadow textures the pool + surface sample; fall back to stubs.
    var causticTex = causticsTarget ? causticsTarget.tex : causticStub;
    var shadowTex = shadowTarget ? shadowTarget.tex : shadowStub;

    // A2-refine-2: object-texture pre-pass targets. For MESH objects (duck /
    // torus-knot) the surface can't raytrace the real geometry, so — mirroring
    // the WebGPU path — we render the mesh to three offscreen color targets each
    // frame (refraction = normal camera, reflection = camera mirrored across the
    // water plane, clipped-reflection = reflection that discards submerged
    // fragments) and the surface projectively samples them where its refraction /
    // reflection rays hit the mesh's bounds sphere. Capped at 512² to match the
    // capped WebGPU object-texture size. Each carries a depth renderbuffer so the
    // duck self-occludes correctly. An empty transparent stub backs the surface
    // sampler when the mesh path is inactive.
    var objectTextureSize = authoredObjectTextureSize;
    var objectRefractionTarget: any = null;
    var objectReflectionTarget: any = null;
    var objectClippedTarget: any = null;
    var objectTextureSlotsReady = [false, false, false];
    var objectTextureSubject = "";
    var objectTextureMVP = new Float32Array(16);
    var objectTextureTargetsRequired = false;
    function disposeWaterColorTarget(target: any) {
      if (!target) return;
      gl.deleteTexture(target.tex);
      if (target.depth) gl.deleteRenderbuffer(target.depth);
      gl.deleteFramebuffer(target.fbo);
    }
    function createObjectTextureTargetSet(size: any) {
      if (!duckProgram && !objectProgram) return null;
      const arr = [0, 1, 2].map(() => sceneWaterRenderCreateColorDepthTarget(gl, size));
      if (arr.some(t => !t)) { arr.forEach(disposeWaterColorTarget); return null; }
      arr.forEach(t => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t!.fbo); gl.viewport(0, 0, t!.size, t!.size);
        gl.clearColor(0, 0, 0, 0); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { refraction: arr[0], reflection: arr[1], clipped: arr[2] };
    }
    function installObjectTextureTargetSet(targets: any, size: any) {
      var previous = [objectRefractionTarget, objectReflectionTarget, objectClippedTarget];
      objectRefractionTarget = targets.refraction;
      objectReflectionTarget = targets.reflection;
      objectClippedTarget = targets.clipped;
      objectTextureSize = size;
      objectRefractionTex = objectRefractionTarget.tex;
      objectReflectionTex = objectReflectionTarget.tex;
      objectClippedTex = objectClippedTarget.tex;
      previous.forEach(disposeWaterColorTarget);
      objectTextureSlotsReady.fill(false);
      meshTexturePassCursor = 0;
    }
    function ensureObjectTextureTargets() {
      objectTextureTargetsRequired = true;
      if (objectRefractionTarget && objectReflectionTarget && objectClippedTarget) return true;
      prepareQualityRetry(qualityRetryState.object, objectTextureSize);
      if (waitForQualityRetry(qualityRetryState.object)) {
        if (qualityAdaptiveEnabled) activeQualityRevision = -1;
        return false;
      }
      var targets = createObjectTextureTargetSet(objectTextureSize);
      if (!targets) {
        failQualityAllocation(qualityRetryState.object);
        if (qualityAdaptiveEnabled) activeQualityRevision = -1;
        return false;
      }
      installObjectTextureTargetSet(targets, objectTextureSize);
      finishQualityAllocation(qualityRetryState.object);
      qualityAllocationPending = qualityRetryState.caustics.pending ||
        qualityRetryState.shadow.pending || qualityRetryState.object.pending;
      if (qualityAdaptiveEnabled && !qualityAllocationPending) {
        activeQualityRevision = requestedQualityRevision;
      }
      return true;
    }
    var objectTextureStub = sceneWaterRenderSolidTexture(gl, 0, 0, 0, 0); // transparent => no mesh
    var objectRefractionTex = objectRefractionTarget ? objectRefractionTarget.tex : objectTextureStub;
    var objectReflectionTex = objectReflectionTarget ? objectReflectionTarget.tex : objectTextureStub;
    var objectClippedTex = objectClippedTarget ? objectClippedTarget.tex : objectTextureStub;

    // Persistent mesh upload (rebuilt each frame from the live bundle's
    // world-space mesh vertices for the active object) + its model texture.
    var meshUpload: any = null;       // { vao, posBuf, normBuf, uvBuf, count }
    var meshUploadKey = "";
    var meshUploadSource: any = null;
    var meshUploadProgram: any = null;
    var meshModelTex: any = null;     // glTF albedo texture for the active mesh
    var meshModelTexURL = "";
    // Projection matrices the surface uses to sample the object-texture targets.
    // refraction = current mvp; reflection = mvp * reflectAcrossWaterPlane.
    var objectRefractionMatrix = new Float32Array(16);
    var objectReflectionMatrix = new Float32Array(16);
    var reflectAcrossWater = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // Analytic object geometry is baked in world space by the authored shader
    // contract. Rebuild only when its live transform, dimensions, or pool UV
    // projection changes; delete the superseded buffers immediately.
    var sphereMesh: any = null;
    var boxMesh: any = null;
    var analyticMeshSignature = "";
    function deleteAnalyticMesh(mesh: any) {
      if (!mesh) return;
      gl.deleteVertexArray(mesh.vao);
      for (var i = 0; i < mesh.buffers.length; i++) gl.deleteBuffer(mesh.buffers[i]);
    }
    function refreshAnalyticMesh(kind: any, center: any, radius: any, half: any, livePoolWidth: any, livePoolLength: any) {
      if (!objectProgram || (kind !== 1 && kind !== 2)) return null;
      var signature = [kind, center[0], center[1], center[2], radius,
        half[0], half[1], half[2], livePoolWidth, livePoolLength].join(":");
      if (signature !== analyticMeshSignature) {
        deleteAnalyticMesh(sphereMesh);
        deleteAnalyticMesh(boxMesh);
        sphereMesh = null;
        boxMesh = null;
        if (kind === 2) {
          boxMesh = sceneWaterRenderBuildBox(gl, objectProgram, center, half, livePoolWidth, livePoolLength);
        } else {
          sphereMesh = sceneWaterRenderBuildSphere(gl, objectProgram, center, Math.max(radius, 0.001), livePoolWidth, livePoolLength, 32, 24);
        }
        analyticMeshSignature = signature;
      }
      return kind === 2 ? boxMesh : sphereMesh;
    }
    var objectMesh: any = null;

    // Frame clock for the caustic shimmer term (time uniform), in seconds.
    var causticsStart = sceneWebGLNow();

    // Seed the authored initial surface once. Keep WebGL in lockstep with the
    // WebGPU path: screenshots and verification must not override scene physics
    // with stronger, backend-specific ripples.
    var seeded = false;
    var lastDropEventID = 0;
    var lastObjectDisplacementEventID = 0;
    var pendingDropEvents = new Map();
    var pendingObjectDisplacementEvents = new Map();
    var queuedWaterEventCount = 1; // authored seed is queued until the first tick
    var drainedWaterEventCount = 0;
    function primeRipples() {
      if (seeded) return true;
      if (!sim.seed()) return false;
      seeded = true;
      drainedWaterEventCount++;
      return true;
    }
    function queueWaterEvents(liveEntry: any) {
      var queuedDropEvents = Array.isArray(liveEntry && liveEntry.dropEvents) ? liveEntry.dropEvents : null;
      if (queuedDropEvents && queuedDropEvents.length > 0) {
        for (var queueIndex = 0; queueIndex < queuedDropEvents.length; queueIndex++) {
          var queuedDrop = queuedDropEvents[queueIndex];
          var queuedDropID = Math.max(0, Math.floor(sceneWaterNum(queuedDrop && queuedDrop.id, 0)));
          if (!queuedDrop || queuedDropID <= lastDropEventID) continue;
          if (!pendingDropEvents.has(queuedDropID)) queuedWaterEventCount++;
          pendingDropEvents.set(queuedDropID, {
            x: sceneWaterNum(queuedDrop.x, 0), z: sceneWaterNum(queuedDrop.z, 0),
            radius: sceneWaterNum(queuedDrop.radius, sceneWaterNum(liveEntry.dropRadius, 0.05)),
            strength: sceneWaterNum(queuedDrop.strength, sceneWaterNum(liveEntry.dropStrength, 0.05)),
          });
        }
      } else {
        var dropEventID = Math.max(0, Math.floor(sceneWaterNum(liveEntry && liveEntry.dropEventID, 0)));
        if (dropEventID > lastDropEventID) {
          if (!pendingDropEvents.has(dropEventID)) queuedWaterEventCount++;
          pendingDropEvents.set(dropEventID, {
            x: sceneWaterNum(liveEntry.dropX, 0), z: sceneWaterNum(liveEntry.dropZ, 0),
            radius: sceneWaterNum(liveEntry.dropEventRadius, sceneWaterNum(liveEntry.dropRadius, 0.05)),
            strength: sceneWaterNum(liveEntry.dropEventStrength, sceneWaterNum(liveEntry.dropStrength, 0.05)),
          });
        }
      }
      var displacementEvents = Array.isArray(liveEntry && liveEntry.objectDisplacementEvents)
        ? liveEntry.objectDisplacementEvents : [];
      for (var eventIndex = 0; eventIndex < displacementEvents.length; eventIndex++) {
        var displacementEvent = displacementEvents[eventIndex];
        var displacementEventID = Math.max(0, Math.floor(sceneWaterNum(displacementEvent && displacementEvent.id, 0)));
        if (!displacementEvent || displacementEventID <= lastObjectDisplacementEventID) continue;
        if (!pendingObjectDisplacementEvents.has(displacementEventID)) queuedWaterEventCount++;
        var queuedEvent = Object.assign({}, displacementEvent);
        if (Array.isArray(displacementEvent.objectDisplacementSpheres)) {
          queuedEvent.objectDisplacementSpheres = displacementEvent.objectDisplacementSpheres.map(function(sphere: any) {
            return sphere && typeof sphere === "object" ? Object.assign({}, sphere) : sphere;
          });
        }
        pendingObjectDisplacementEvents.set(displacementEventID, queuedEvent);
      }
    }
    function drainPendingEvents<T>(map: Map<number, T>, apply: (value: T) => boolean, setLast: (id: number) => void) {
      var ids = Array.from(map.keys()).sort(function(a, b) { return a - b; });
      for (var i = 0; i < ids.length; i++) {
        if (!apply(map.get(ids[i])!)) break;
        map.delete(ids[i]); setLast(ids[i]); drainedWaterEventCount++;
      }
    }
    function drainWaterEvents() {
      primeRipples();
      if (pendingDropEvents.size) drainPendingEvents(pendingDropEvents, function(v) { return sim.drop(v); }, function(id) { lastDropEventID = id; });
      if (pendingObjectDisplacementEvents.size) drainPendingEvents(pendingObjectDisplacementEvents, function(v) { return sim.displace(v); }, function(id) { lastObjectDisplacementEventID = id; });
    }

    var disposed = false;
    var lastBundle: any = null;
    var frameCount = 0;
    var waterClock: any = {};
    var waterClockOptions = {
      simulationHz: 60,
      // Match the authored water model: each presented frame may advance one
      // logical tick, made of two solver passes. Slow frames report skipped
      // ticks instead of multiplying GPU work and causing a catch-up spiral.
      maxCatchUpTicks: 1,
      solverSubsteps: 2,
    };
    var lifecycleActive = true;
    var lifecyclePaused = false;
    var activeQualityTier = "full";
    var activeQualityRevision = -1;
    var activeQualityDPRCap = 0;
    var activeExpensivePassCadence = 1;
    var activeObjectTexturePixelBudget = authoredObjectTexturePixelBudget;
    var lastCausticsTickSeq = -1;
    var causticsRefreshCount = 0;
    var lastShadowSignature: any = null;
    var shadowRefreshCount = 0;
    var meshTexturePassCursor = 0;
    var meshTexturePassCount = 0;
    var qualityAllocationFailureCount = 0;
    var qualityAllocationPending = false;
    var qualityRetryState = {
      caustics: { desired: 0, failures: 0, nextFrame: 0, pending: false },
      shadow: { desired: 0, failures: 0, nextFrame: 0, pending: false },
      object: { desired: 0, failures: 0, nextFrame: 0, pending: false },
    };
    var frameTimer = createSceneWebGLFrameTimer(gl);
    // The shared timer supplies snapshots and public samples directly.
















    function selectWaterSurfaceGrid(requested: any) {
      return cachedWaterSurfaceGrid(requested);
    }

    var qualityAdaptiveEnabled = false;
    var requestedQualityRevision = -1;

    function prepareQualityRetry(state: any, desired: any) {
      if (state.desired === desired) return;
      state.desired = desired;
      state.failures = 0;
      state.nextFrame = frameCount;
      state.pending = false;
    }

    function failQualityAllocation(state: any) {
      state.failures += 1;
      state.pending = true;
      state.nextFrame = frameCount + Math.min(60, Math.pow(2, Math.min(6, state.failures - 1)));
      qualityAllocationFailureCount += 1;
      qualityAllocationPending = true;
    }

    function finishQualityAllocation(state: any) {
      state.failures = 0;
      state.nextFrame = 0;
      state.pending = false;
    }

    function waitForQualityRetry(state: any) {
      if (frameCount >= state.nextFrame) return false;
      state.pending = true;
      qualityAllocationPending = true;
      return true;
    }

    function resizeQualityColorTarget(state: typeof qualityRetryState.caustics, size: number, active: boolean, current: ReturnType<typeof sceneWaterRenderCreateColorTarget>, swap: (next: NonNullable<ReturnType<typeof sceneWaterRenderCreateColorTarget>>, previous: ReturnType<typeof sceneWaterRenderCreateColorTarget>) => void) {
      prepareQualityRetry(state, size);
      if (active && (!current || current.size !== size)) {
        if (waitForQualityRetry(state)) return;
        var next = sceneWaterRenderCreateColorTarget(gl, size);
        if (next) { swap(next, current); finishQualityAllocation(state); }
        else failQualityAllocation(state);
      } else finishQualityAllocation(state);
    }
    function profileClampedSize(value: unknown, fallback: number, lo: number, hi: number) {
      return Math.max(lo, Math.min(hi, Math.floor(sceneWaterNum(value, fallback)) || fallback));
    }
    function applyWaterQualityProfile(frameMeta: any) {
      var adaptiveEnabled = Boolean(frameMeta && frameMeta.qualityEnabled === true);
      var profile = adaptiveEnabled && frameMeta && frameMeta.qualityProfile;
      var revision = adaptiveEnabled
        ? Math.floor(sceneWaterNum(frameMeta && frameMeta.qualityRevision, profile && profile.revision))
        : -1;
      if (adaptiveEnabled && (!profile || !Number.isFinite(revision))) return;
      if (adaptiveEnabled && revision === activeQualityRevision && !qualityAllocationPending) return;

      qualityAdaptiveEnabled = adaptiveEnabled;
      requestedQualityRevision = revision;
      qualityAllocationPending = false;
      var source = profile || {};
      var tier = adaptiveEnabled ? String(source.tier || "full").toLowerCase() : "full";
      if (tier !== "balanced" && tier !== "survival") tier = "full";
      activeQualityTier = tier;
      waterQuality = tier;
      activeQualityDPRCap = adaptiveEnabled ? Math.max(0, sceneWaterNum(source.dprCap, 0)) : 0;
      activeExpensivePassCadence = adaptiveEnabled ? Math.max(1, Math.min(8,
        Math.floor(sceneWaterNum(source.expensivePassCadence, 1)) || 1)) : 1;

      activeSurfaceGrid = selectWaterSurfaceGrid(adaptiveEnabled
        ? Math.min(authoredSurfaceResolution, sceneWaterNum(source.surfaceResolution, authoredSurfaceResolution))
        : authoredSurfaceResolution);
      gridResolution = activeSurfaceGrid.resolution;
      surfaceVertexCount = activeSurfaceGrid.vertexCount;

      var nextCausticsSize = adaptiveEnabled ? profileClampedSize(source.causticsResolution, authoredCausticsSize, 64, authoredCausticsSize) : authoredCausticsSize;
      resizeQualityColorTarget(qualityRetryState.caustics, nextCausticsSize, Boolean(causticsProgram), causticsTarget, function(next, previous) {
        causticsTarget = next; causticTex = next.tex; causticsSize = nextCausticsSize;
        disposeWaterColorTarget(previous); causticsRefreshCount = 0; lastCausticsTickSeq = -1;
      });

      var nextShadowSize = adaptiveEnabled ? profileClampedSize(source.objectShadowResolution, authoredShadowSize, 64, authoredShadowSize) : authoredShadowSize;
      resizeQualityColorTarget(qualityRetryState.shadow, nextShadowSize, Boolean(shadowProgram || compoundShadowProgram), shadowTarget, function(next, previous) {
        shadowTarget = next; shadowTex = next.tex; shadowSize = nextShadowSize;
        disposeWaterColorTarget(previous); lastShadowSignature = null;
      });

      var objectMaxSide = adaptiveEnabled ? Math.max(1, Math.min(authoredObjectTextureSize,
        Math.floor(sceneWaterNum(source.objectTextureMaxSide, authoredObjectTextureSize)) || authoredObjectTextureSize)) : authoredObjectTextureSize;
      var objectPixelBudget = adaptiveEnabled ? Math.max(3, Math.min(authoredObjectTexturePixelBudget,
        Math.floor(sceneWaterNum(source.objectTexturePixelBudget, authoredObjectTexturePixelBudget)) || authoredObjectTexturePixelBudget)) : authoredObjectTexturePixelBudget;
      var objectBudgetSide = Math.max(1, Math.floor(Math.sqrt(objectPixelBudget / 3)));
      var nextObjectTextureSize = Math.max(1, Math.min(objectMaxSide, objectBudgetSide));
      prepareQualityRetry(qualityRetryState.object, nextObjectTextureSize);
      if (nextObjectTextureSize !== objectTextureSize && objectRefractionTarget && objectReflectionTarget && objectClippedTarget) {
        if (!waitForQualityRetry(qualityRetryState.object)) {
          var nextObjectTargets = createObjectTextureTargetSet(nextObjectTextureSize);
          if (nextObjectTargets) {
            installObjectTextureTargetSet(nextObjectTargets, nextObjectTextureSize);
            finishQualityAllocation(qualityRetryState.object);
          } else {
            failQualityAllocation(qualityRetryState.object);
          }
        }
      } else {
        if (!objectRefractionTarget || !objectReflectionTarget || !objectClippedTarget) {
          objectTextureSize = nextObjectTextureSize;
        }
        if (objectTextureTargetsRequired && (!objectRefractionTarget || !objectReflectionTarget || !objectClippedTarget)) {
          qualityRetryState.object.pending = true;
          qualityAllocationPending = true;
        } else {
          finishQualityAllocation(qualityRetryState.object);
        }
      }

      activeObjectTexturePixelBudget = objectTextureSize * objectTextureSize * 3;
      qualityAllocationPending = qualityRetryState.caustics.pending ||
        qualityRetryState.shadow.pending || qualityRetryState.object.pending;
      activeQualityRevision = adaptiveEnabled && !qualityAllocationPending ? revision : -1;
    }

    // (Re)upload the live world-space mesh soup into a persistent VAO and point
    // `position`/`normal`/`uv` at the active program's attribute locations. The
    // duck bobs each frame, so positions (and normals) are streamed
    // (DYNAMIC_DRAW) every call.
    function refreshMeshUpload(prog: any, mesh: any) {
      if (!prog || !mesh || !mesh.count) return;
      // drawFrame uses the same mesh for its projected and direct passes. Avoid
      // uploading all three streams twice in that frame; a new bundle mesh
      // object still invalidates this guard when animation changes geometry.
      var nextKey = mesh.id + ":" + mesh.count;
      if ((meshUpload as any) && meshUploadSource === mesh && meshUploadProgram === prog && meshUploadKey === nextKey) return;
      if (!(meshUpload as any)) {
        meshUpload = {
          vao: gl.createVertexArray(),
          posBuf: gl.createBuffer(),
          normBuf: gl.createBuffer(),
          uvBuf: gl.createBuffer(),
          count: 0,
        };
      }
      gl.bindVertexArray((meshUpload as any).vao);
      sceneWaterBindMeshAttr(gl, prog, "position", 3, (meshUpload as any).posBuf, mesh.positions, gl.DYNAMIC_DRAW);
      var normalData = mesh.normals && mesh.normals.length === mesh.count * 3
        ? mesh.normals
        : sceneWaterRenderConstantUpNormals(mesh.count);
      sceneWaterBindMeshAttr(gl, prog, "normal", 3, (meshUpload as any).normBuf, normalData, gl.DYNAMIC_DRAW);
      sceneWaterBindMeshAttr(gl, prog, "uv", 2, (meshUpload as any).uvBuf, mesh.uvs, gl.DYNAMIC_DRAW);
      (meshUpload as any).count = mesh.count;
      meshUploadKey = nextKey;
      meshUploadSource = mesh;
      meshUploadProgram = prog;
      gl.bindVertexArray(null);
    }

    // Render the active mesh into one object-texture target with the given
    // view-projection + texture-pass mode (1 = refraction/reflection, 2 = clipped
    // reflection: discards submerged fragments). Mirrors the WebGPU
    function samp2(name: string, tex: WebGLTexture | null) { return { name: name, target: gl.TEXTURE_2D, tex: tex }; }
    // renderWaterObjectMeshTargetPass: clear transparent, depth-test on, no cull.
    function renderMeshTextureTarget(prog: any, desc: any, target: any, vpMatrix: any, mode: any, modelTex: any, stateTex: any, frameCausticTex: any, frameLightDir: any, framePoolWidth: any, framePoolLength: any, framePoolHeight: any, frameObjectCenter: any, frameObjectRadius: any, frameObjectKind: any, frameBaseColor: any) {
      if (!scenePBRProgramReady(gl, prog) || !target || !(meshUpload as any) || !(meshUpload as any).count) return false;
      // surface.sel samples top-origin projected textures; GL FBOs are bottom-origin.
      objectTextureMVP.set(vpMatrix);
      for (var rowY = 1; rowY < 16; rowY += 4) objectTextureMVP[rowY] = -objectTextureMVP[rowY];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.size, target.size);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(prog);
      gl.bindVertexArray((meshUpload as any).vao);
      var samplers = [samp2(sceneWaterRenderStateUniform(desc), stateTex), samp2("causticTexture", frameCausticTex)];
      if (modelTex) samplers.push(samp2("modelTexture", modelTex));
      sceneWaterRenderBindSamplers(gl, prog, samplers);
      sceneWaterRenderSetUniforms(gl, prog, desc, {
        mvp: objectTextureMVP, modelMatrix: identity4, normalMatrix: identity3,
        lightDir: frameLightDir, poolWidth: framePoolWidth, poolLength: framePoolLength, poolHeight: framePoolHeight,
        objectCenter: frameObjectCenter, objectRadius: frameObjectRadius, objectKind: frameObjectKind,
        baseColor: frameBaseColor, isTexturePass: 1, texturePassMode: mode,
      });
      gl.drawArrays(gl.TRIANGLES, 0, (meshUpload as any).count);
      gl.bindVertexArray(null);
      return true;
    }

    function drawFrame(frameMeta: any) {
      if (scenePBRWaterDrawUnavailable(gl, disposed, poolProgram, surfaceProgram)) return "pending";
      var target = sceneWebGLRenderTarget(canvas, frameMeta);
      if (target.eye) gl.disable(gl.SCISSOR_TEST);
      var width = target.width, height = target.height;
      var aspect = canvas.width / Math.max(1, canvas.height);
      var liveEntry = (lastBundle && Array.isArray(lastBundle.waterSystems) && lastBundle.waterSystems[0]) || entry;
      applyWaterQualityProfile(frameMeta);
      var nowMS = frameMeta && Number.isFinite(Number(frameMeta.nowMS))
        ? Number(frameMeta.nowMS)
        : (sceneWebGLNow());
      var active = lifecycleActive && (frameMeta?.active !== false);
      var paused = lifecyclePaused || sceneBool(liveEntry.paused, false);
      var clockFrame = sceneViewsWaterClock(target, waterClock, nowMS, active, paused, waterClockOptions);

      // Capture event payloads on every submitted display frame, but never
      // mutate the simulation unless the fixed clock produced a real tick.
      // Paused/inactive frames therefore retain their queued IDs and data.
      queueWaterEvents(liveEntry);
      if (clockFrame.ticks > 0) {
        drainWaterEvents();
        sim.simulate(clockFrame.substeps);
        sim.recomputeNormal();
      }
      var stateTex = sim.currentStateTexture();
      if (!stateTex) return;

      var { camera, view, proj } = sceneViewsWaterCamera(frameMeta, target, lastBundle, aspect);
      var cam = sceneRenderCamera(camera);
      var mvp = sceneMat4Multiply(proj, view);
      var cameraPos = [cam.x, cam.y, cam.z];
      var timeSec = ((sceneWebGLNow()) - causticsStart) / 1000;

      // ---- live object selection (A2-refine-2) ----
      // Read the live water entry from the bundle so object switches (e.g. the
      // control selecting "Rubber Duck") drive the render even though the
      // renderer + its analytic mesh were built once. The MESH objects
      // (duck / torus-knot) come straight from the bundle's world-space mesh
      // soup; the analytic sphere/cube keep their construction-time mesh.
      var livePoolWidth = sceneWaterNum(liveEntry.poolWidth, poolWidth);
      var livePoolLength = sceneWaterNum(liveEntry.poolLength, poolLength);
      var livePoolHeight = sceneWaterNum(liveEntry.poolHeight, poolHeight);
      var livePoolMaxCornerRadius = Math.max(0, Math.min(livePoolWidth, livePoolLength) - 0.001);
      var liveNormalScale = sceneWaterNum(liveEntry.normalScale, 1);
      var liveLightDir = [sceneWaterNum(liveEntry.lightDirectionX, 2), sceneWaterNum(liveEntry.lightDirectionY, 2), sceneWaterNum(liveEntry.lightDirectionZ, -1)];
      var fallbackWaterColor = sceneWaterRenderHexColor(liveEntry.shallowColor, [0.48, 0.82, 0.92]);
      var hasHDRWaterColor = sceneWaterNum(liveEntry.aboveWaterColorR, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorG, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorB, 0) !== 0;
      var liveWaterColor = hasHDRWaterColor ? [sceneWaterNum(liveEntry.aboveWaterColorR, 0.25), sceneWaterNum(liveEntry.aboveWaterColorG, 1), sceneWaterNum(liveEntry.aboveWaterColorB, 1.25)] : fallbackWaterColor;
      var liveOpticsEnable = (liveEntry.reflection || liveEntry.refraction) ? 1 : 0;
      var liveOpticsCaustic = liveEntry.caustics ? 1 : 0;
      var livePoolShapeRounded = sceneWaterPoolShapeRounded(liveEntry);
      var livePoolCornerRadius = livePoolShapeRounded
        ? Math.max(0, Math.min(livePoolMaxCornerRadius, sceneWaterNum(liveEntry.cornerRadius, 0)))
        : 0;
      var livePoolRounded = livePoolShapeRounded && sceneWaterNum(liveEntry.cornerRadius, 0) > 0.0001;
      var livePoolVertexCount = livePoolRounded ? 44 * 9 : 30;
      var liveActiveObject = liveEntry.activeObject || liveEntry.objectKind || "", liveSubtype = liveEntry.objectSubtype || "";
      var liveKindNum = sceneWaterRenderObjectKind(liveEntry), liveMeshID = sceneWaterRenderActiveMeshID(liveActiveObject, liveSubtype, liveEntry.objectKind);
      var isMeshObject = liveMeshID === "float-duck" || liveMeshID === "float-torus";
      var liveCenter = [sceneWaterNum(liveEntry.objectX, objectCenter[0]), sceneWaterNum(liveEntry.objectY, objectCenter[1]), sceneWaterNum(liveEntry.objectZ, objectCenter[2])];
      var liveRadius = sceneWaterNum(liveEntry.objectRadius, objectRadius);
      var liveHalfX = sceneWaterNum(liveEntry.objectHalfSizeX, 0), liveHalfY = sceneWaterNum(liveEntry.objectHalfSizeY, 0), liveHalfZ = sceneWaterNum(liveEntry.objectHalfSizeZ, 0);
      var liveHalf = [
        liveHalfX > 0 ? liveHalfX : (objectHalf[0] > 0 ? objectHalf[0] : liveRadius),
        liveHalfY > 0 ? liveHalfY : (objectHalf[1] > 0 ? objectHalf[1] : liveRadius),
        liveHalfZ > 0 ? liveHalfZ : (objectHalf[2] > 0 ? objectHalf[2] : liveRadius),
      ];
      // vec4(halfX, halfY, halfZ, radius) for caustics uniform (mirrors objectHalfRadius).
      var liveHalfRadius = [liveHalf[0], liveHalf[1], liveHalf[2], liveRadius];
      objectMesh = refreshAnalyticMesh(liveKindNum, liveCenter, liveRadius, liveHalf, livePoolWidth, livePoolLength);
      // The mesh program: textured duck-material for the duck, plain
      // object-material for the torus (its <Mesh> uses water-object-material).
      var meshProgram = liveMeshID === "float-duck" && duckProgram ? duckProgram : objectProgram;
      var meshUsesModelTex = meshProgram === duckProgram;
      var liveBaseColor = sceneWaterRenderObjectColor((lastBundle as any), liveMeshID, meshUsesModelTex ? [1, 1, 1, 1] : [0.52, 0.54, 0.56, 1]);
      var meshData = isMeshObject && meshProgram ? sceneWaterRenderFindBundleMesh((lastBundle as any), liveMeshID) : null;
      if (meshData) refreshMeshUpload(meshProgram, meshData);

      // Object-texture projection matrices (WebGL clip convention, no WebGPU
      // depth remap — the surface only uses ndc.xy). refraction = current camera
      // view-projection; reflection = the same, pre-multiplied by a mirror across
      // the water plane y=0 (renders the mesh as seen in the surface mirror).
      objectRefractionMatrix.set(mvp);
      objectReflectionMatrix.set(sceneMat4Multiply(mvp, reflectAcrossWater));
      // The duck's albedo texture (lazy-loaded on first duck selection).
      if (liveMeshID === "float-duck" && meshUsesModelTex) {
        var wantTexURL = (meshData && meshData.texture) || "/water/models/duck/DuckCM.png";
        if (!(meshModelTex as any) || meshModelTexURL !== wantTexURL) {
          if ((meshModelTex as any) && (meshModelTex as any) !== objectTextureStub) gl.deleteTexture((meshModelTex as any));
          meshModelTex = sceneWaterRenderLoad2D(gl, wantTexURL);
          meshModelTexURL = wantTexURL;
        }
      }

      // ---- pre-pass A: caustics RTT ----
      // Fullscreen pass over the live sim state -> the caustic light pattern the
      // pool + surface project onto the wet floor. Mirrors the WebGPU caustics
      // setup (causticsResolution target, state at unit 0, resolution = sim grid).
      var expensivePassCadence = activeExpensivePassCadence;
      // Solver work is bounded, but retained-pass cadence follows logical wall
      // time even when a very low authored frame rate forces solver ticks to be
      // dropped beyond the bounded catch-up capacity.
      var logicalCausticsTickSeq = clockFrame.tickSeq + ((waterClock as any).droppedTicks || 0);
      var causticsCadenceDue = clockFrame.ticks > 0 &&
        Math.floor(logicalCausticsTickSeq / expensivePassCadence) >
          Math.floor(Math.max(0, lastCausticsTickSeq) / expensivePassCadence);
      var refreshExpensivePasses = active && (
        causticsRefreshCount === 0 ||
        causticsCadenceDue
      );
      const beginRTTPass = (t: any) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, t.size, t.size);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindVertexArray(emptyVAO);
      };
      if (scenePBRProgramReady(gl, causticsProgram) && (causticsTarget as any) && refreshExpensivePasses) {
        beginRTTPass((causticsTarget as any));
        gl.useProgram(causticsProgram);
        sceneWaterRenderBindSamplers(gl, causticsProgram, [samp2(sceneWaterRenderStateUniform(causticsDesc), stateTex), samp2("objectShadowTexture", shadowTex)]);
        sceneWaterRenderSetUniforms(gl, causticsProgram, causticsDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          normalScale: liveNormalScale, gridResolution: gridResolution, resolution: sim.resolution, time: timeSec,
          objectKind: liveKindNum, objectCount: 0, opticsEnable: liveOpticsEnable,
          lightDir: liveLightDir, objectCenter: liveCenter, objectHalfRadius: liveHalfRadius,
          causticIntensity: sceneWaterNum(liveEntry.causticIntensity, 0.2),
          objectShadowTexelSize: 1 / Math.max(1, shadowTarget ? shadowTarget.size : authoredShadowSize),
        });
        gl.drawArrays(gl.TRIANGLES, 0, surfaceVertexCount);
        lastCausticsTickSeq = logicalCausticsTickSeq;
        causticsRefreshCount++;
      }

      var compoundSphereCount = isMeshObject && scenePBRProgramReady(gl, compoundShadowProgram)
        ? fillCompoundShadowSpheres(liveEntry.objectDisplacementSpheres)
        : 0;
      var useCompoundShadow = compoundSphereCount > 0;
      var shadowSignature = waterShadowSignature(
        liveKindNum, liveMeshID, liveCenter, liveRadius, liveHalf, liveLightDir,
        livePoolWidth, livePoolLength, useCompoundShadow, compoundSphereCount
      );
      var refreshShadowPass = shadowSignature !== lastShadowSignature;
      if (shadowTarget && refreshShadowPass && (liveKindNum === 0 || scenePBRProgramReady(gl, useCompoundShadow ? compoundShadowProgram : shadowProgram))) {
        beginRTTPass((shadowTarget as any));
        if (liveKindNum > 0) {
          if (useCompoundShadow) {
            // objectTop mirrors the raw-WGSL oracle's
            // objectCenter.y + max(halfSizeRadius.y, halfSizeRadius.w) (the
            // topmost Y of the object's bounding volume), gating the shadow off
            // once the object has been lifted clear of the pool.
            var shadowObjectTop = liveCenter[1] + Math.max(liveHalf[1], liveRadius);
            gl.useProgram(compoundShadowProgram);
            sceneWaterRenderSetUniforms(gl, compoundShadowProgram, compoundShadowDesc, {
              spheres: compoundShadowSpheres, sphereCount: compoundSphereCount,
              objectEnabled: 1, objectTop: shadowObjectTop, lightDir: liveLightDir,
              poolWidth: livePoolWidth, poolLength: livePoolLength,
              objectCenterX: liveCenter[0], objectCenterZ: liveCenter[2],
            });
          } else {
            gl.useProgram(shadowProgram);
            sceneWaterRenderSetUniforms(gl, shadowProgram, shadowDesc, {
              objectKind: liveKindNum, objectEnabled: 1, lightDir: liveLightDir,
              poolWidth: livePoolWidth, poolLength: livePoolLength,
              objectCenterX: liveCenter[0], objectCenterZ: liveCenter[2],
              objectRadius: liveRadius, objectHalfX: liveHalf[0], objectHalfZ: liveHalf[2],
            });
          }
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        lastShadowSignature = shadowSignature;
        shadowRefreshCount++;
      }

      // ---- pre-pass C: object-texture targets (mesh duck / torus) ----
      // Render the live mesh into the refraction / reflection / clipped targets
      // the surface projectively samples. Only runs when a mesh object is active
      // and its geometry resolved from the bundle; otherwise the surface's mesh
      // sampling is disabled (meshTextureEnable = 0) and the transparent stub
      // backs the samplers. Mirrors the WebGPU object-texture pass (capped 512²).
      var meshTextureReady = false;
      if (objectTextureSubject !== liveMeshID) {
        objectTextureSubject = liveMeshID;
        objectTextureSlotsReady.fill(false);
        meshTexturePassCursor = 0;
      }
      if (isMeshObject && meshData && scenePBRProgramReady(gl, meshProgram) && ensureObjectTextureTargets()) {
        var meshDescActive = meshUsesModelTex ? duckDesc : objectDesc;
        var meshModel = meshUsesModelTex ? (meshModelTex as any) : null;
        if (!objectTextureSlotsReady[0] || !objectTextureSlotsReady[1] || !objectTextureSlotsReady[2]) {
          objectTextureSlotsReady[0] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectRefractionTarget as any), objectRefractionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[1] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectReflectionTarget as any), objectReflectionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[2] = renderMeshTextureTarget(meshProgram, meshDescActive, (objectClippedTarget as any), objectReflectionMatrix, 2, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = 0;
          meshTexturePassCount += Number(objectTextureSlotsReady[0]) + Number(objectTextureSlotsReady[1]) + Number(objectTextureSlotsReady[2]);
        } else {
          var meshTexturePassSlot = meshTexturePassCursor % 3;
          var meshTarget = meshTexturePassSlot === 0 ? objectRefractionTarget : meshTexturePassSlot === 1 ? objectReflectionTarget : objectClippedTarget;
          objectTextureSlotsReady[meshTexturePassSlot] = renderMeshTextureTarget(meshProgram, meshDescActive, meshTarget,
            meshTexturePassSlot === 0 ? objectRefractionMatrix : objectReflectionMatrix, meshTexturePassSlot === 2 ? 2 : 1,
            meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = (meshTexturePassCursor + 1) % 3;
          if (objectTextureSlotsReady[meshTexturePassSlot]) meshTexturePassCount++;
        }
        meshTextureReady = objectTextureSlotsReady[0] && objectTextureSlotsReady[1] && objectTextureSlotsReady[2];
      }

      // The offscreen water passes above ran unclipped; a view's rectangle clips from here.
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      sceneViewsSetRect(gl, target, width, height);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      var compositeWorld = frameMeta?.compositeWorld === true;
      if (!compositeWorld || frameMeta.clearComposite === true) {
        var bg = compositeWorld
          ? sceneWaterRenderHexColor(frameMeta.background, [0.03, 0.08, 0.12])
          : sceneWaterRenderHexColor(liveEntry.deepColor, [0.03, 0.08, 0.12]);
        gl.clearColor(compositeWorld ? bg[0] : bg[0] * 0.4,
          compositeWorld ? bg[1] : bg[1] * 0.4,
          compositeWorld ? bg[2] : bg[2] * 0.4, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }

      // ---- 1. pool ----
      // The pool quads carry inward-facing normals (jeantimex-style tank: the
      // tiles line the INSIDE of the box). Cull the camera-facing front faces so
      // the near walls drop out and the camera looks INTO the pool — this is what
      // puts the caustic pattern on the FLOOR (not the outer walls) and lets the
      // submerged object + its floor shadow read. Restored to no-cull afterward so
      // the analytic object + double-sided surface keep their existing behavior.
      if (!compositeWorld && liveEntry.renderPool !== false) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.FRONT);
        gl.useProgram(poolProgram);
        gl.bindVertexArray(emptyVAO);
        sceneWaterRenderBindSamplers(gl, poolProgram, [samp2(sceneWaterRenderStateUniform(poolDesc), stateTex), samp2("tileTexture", tileTex), samp2("causticTexture", causticTex), samp2("shadowTexture", shadowTex)]);
        sceneWaterRenderSetUniforms(gl, poolProgram, poolDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          lightDir: liveLightDir,
          cornerRadius: livePoolCornerRadius, poolShape: livePoolShapeRounded ? 1 : 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, livePoolVertexCount);
        gl.disable(gl.CULL_FACE); gl.cullFace(gl.BACK);
      }

      if (isMeshObject && meshData && scenePBRProgramReady(gl, meshProgram) && (meshUpload as any) && (meshUpload as any).count) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(meshProgram);
        refreshMeshUpload(meshProgram, meshData);
        gl.bindVertexArray((meshUpload as any).vao);
        var directDesc = meshUsesModelTex ? duckDesc : objectDesc;
        var directSamplers = [samp2(sceneWaterRenderStateUniform(directDesc), stateTex), samp2("causticTexture", causticTex)];
        if (meshUsesModelTex && (meshModelTex as any)) directSamplers.push(samp2("modelTexture", (meshModelTex as any)));
        sceneWaterRenderBindSamplers(gl, meshProgram, directSamplers);
        sceneWaterRenderSetUniforms(gl, meshProgram, directDesc, {
          mvp: mvp, modelMatrix: identity4, normalMatrix: identity3,
          lightDir: liveLightDir, poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          objectCenter: liveCenter, objectRadius: liveRadius, objectKind: liveKindNum,
          baseColor: liveBaseColor,
          isTexturePass: 0, texturePassMode: 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, (meshUpload as any).count);
      } else if (scenePBRProgramReady(gl, objectProgram) && objectMesh && liveKindNum > 0 && liveKindNum < 3) {
        gl.useProgram(objectProgram);
        gl.bindVertexArray(objectMesh.vao);
        sceneWaterRenderBindSamplers(gl, objectProgram, [samp2(sceneWaterRenderStateUniform(objectDesc), stateTex), samp2("causticTexture", causticTex)]);
        sceneWaterRenderSetUniforms(gl, objectProgram, objectDesc, {
          mvp: mvp, modelMatrix: identity4, normalMatrix: identity3,
          lightDir: liveLightDir, poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          objectCenter: liveCenter, objectRadius: liveRadius, objectKind: liveKindNum,
          baseColor: liveBaseColor, isTexturePass: 0, texturePassMode: 0,
        });
        gl.drawElements(gl.TRIANGLES, objectMesh.count, gl.UNSIGNED_SHORT, 0);
      }

      // ---- 3. surface (above) ----
      gl.useProgram(surfaceProgram);
      gl.bindVertexArray(emptyVAO);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(compositeWorld);
      sceneWaterRenderBindSamplers(gl, surfaceProgram, [samp2(sceneWaterRenderStateUniform(surfaceDesc), stateTex), samp2("tileTexture", tileTex), samp2("causticTexture", causticTex), { name: "sky", target: gl.TEXTURE_CUBE_MAP, tex: skyTex }, samp2("objectRefractionTex", meshTextureReady ? objectRefractionTex : objectTextureStub), samp2("objectReflectionTex", meshTextureReady ? objectReflectionTex : objectTextureStub), samp2("objectClippedReflectionTex", meshTextureReady ? objectClippedTex : objectTextureStub)]);
      // All objects (analytic and mesh) use live center/radius/half so that
      // selection changes (sphere ↔ cube) propagate to the surface shader.
      var surfCenter = liveCenter;
      var surfRadius = liveRadius;
      sceneWaterRenderSetUniforms(gl, surfaceProgram, surfaceDesc, {
        mvp: mvp, normalMatrix: identity3,
        poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
        normalScale: liveNormalScale, gridResolution: gridResolution,
        objectKind: isMeshObject ? 3 : liveKindNum, objectSubtype: liveMeshID === "float-torus" ? 1 : 0,
        objectCount: 0, objectRadius: surfRadius,
        opticsEnable: liveOpticsEnable, opticsCaustic: liveOpticsCaustic,
        lightDir: liveLightDir, cameraPos: cameraPos, waterColor: liveWaterColor,
        objectCenter: surfCenter, objectHalf: liveHalf,
        // Projected mesh object-texture sampling.
        meshTextureEnable: meshTextureReady ? 1 : 0,
        refractionMatrix: objectRefractionMatrix,
        reflectionMatrix: objectReflectionMatrix,
      });
      gl.drawArrays(gl.TRIANGLES, 0, surfaceVertexCount);

      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
      frameCount++;
      return "submitted";
    }

    function render(bundle: any, viewport: any, frameMeta: any) {
      if (disposed) return "failed";
      if (bundle) lastBundle = bundle;
      // drawFrame advances the water clock using frameMeta.
      // Timing measures submitted GPU work independently of that clock.

      var timerRecord = frameTimer.begin();
      try {
        const views = !frameMeta?.renderTarget && sceneViewsFromMeta(frameMeta);
        if (views) return drawViews(bundle, frameMeta, views);
        return drawFrame(frameMeta);
      } finally {
        frameTimer.end(timerRecord);
      }
    }

    // Water drawn on its own (no world renderer above it) walks the views itself.
    function drawViews(bundle: any, frameMeta: any, views: any[]) {
      const cull = sceneViewsCullCamera(views, bundle?.camera || lastBundle?.camera);
      return sceneViewsKeepTarget(gl, () => {
        let outcome: any = "submitted";
        sceneViewsEach(views, (viewIndex) => {
          const view = views[viewIndex];
          outcome = drawFrame(Object.assign({}, frameMeta, { views, renderTarget: sceneViewsTarget(view, sceneViewsEye(view, cull.near, cull.far), viewIndex) }));
        });
        return outcome;
      });
    }

    function setLifecycle(next: any) {
      next = next || {};
      var nextActive = next.disposed === true ? false : next.active !== false;
      var nextPaused = next.paused === true;
      if (nextActive === lifecycleActive && nextPaused === lifecyclePaused && next.disposed !== true) return;
      lifecycleActive = nextActive;
      lifecyclePaused = nextPaused;
      sceneWaterResetClock(waterClock, next.nowMS, lifecycleActive, lifecyclePaused);
    }

    function dispose() {
      scenePBRDisposeProgramQueue(gl);
      if (disposed) return;
      disposed = true;
      frameTimer.dispose();
      try { sim.dispose(); } catch (e) {}
      [poolProgram, surfaceProgram, objectProgram, duckProgram, causticsProgram, shadowProgram, compoundShadowProgram].forEach(function(program) {
        if (!program) return;
        sceneWaterForgetUniformLocations(program);
        gl.deleteProgram(program);
      });
      if (emptyVAO) gl.deleteVertexArray(emptyVAO);
      deleteAnalyticMesh((sphereMesh as any));
      deleteAnalyticMesh((boxMesh as any));
      if ((meshUpload as any)) {
        gl.deleteVertexArray((meshUpload as any).vao);
        gl.deleteBuffer((meshUpload as any).posBuf);
        gl.deleteBuffer((meshUpload as any).normBuf);
        gl.deleteBuffer((meshUpload as any).uvBuf);
        meshUpload = null;
      }
      [(objectRefractionTarget as any), (objectReflectionTarget as any), (objectClippedTarget as any), (causticsTarget as any), (shadowTarget as any)].forEach(disposeWaterColorTarget);
      [tileTex, skyTex, causticStub, shadowStub, objectTextureStub].forEach(function(t) { if (t) gl.deleteTexture(t); });
      if ((meshModelTex as any) && (meshModelTex as any) !== objectTextureStub) gl.deleteTexture((meshModelTex as any));
    }

    return {
      kind: "webgl",
      supportsRetainedGeometry: false,
      isWaterForced: true, getFailureReason: function() { return scenePBRShaderFailureReason(poolProgram, surfaceProgram); },
      render: render,
      getStats: function() {
        var lastPerformanceSample = frameTimer.snapshot(), timingStatus = frameTimer.timingStatus();
        var simulationStats = sim.getStats();
        return {
          waterFrames: frameCount,
          waterQuality: waterQuality,
          waterSimulationResolution: sim.resolution,
          waterSurfaceGridResolution: gridResolution,
          waterSurfaceVertices: surfaceVertexCount,
          waterCausticsRefreshes: causticsRefreshCount,
          waterShadowRefreshes: shadowRefreshCount,
          waterObjectTexturePasses: meshTexturePassCount,
          waterSimulationTickSeq: (waterClock as any).tickSeq || 0,
          waterSolverSubstepSeq: (waterClock as any).solverSubstepSeq || 0,
          waterDroppedSimulationTicks: (waterClock as any).droppedTicks || 0,
          waterDroppedSimulationTicksLastFrame: (waterClock as any).dropped || 0,
          waterSimulationCatchUpCap: waterClockOptions.maxCatchUpTicks,
          waterSimulationTicksLastFrame: (waterClock as any).ticks || 0,
          waterSolverSubstepsLastFrame: (waterClock as any).substeps || 0,
          waterSimulationClockReset: (waterClock as any).reset === true,
          waterSimulationPasses: simulationStats.simulationPasses,
          waterNormalPasses: simulationStats.normalPasses,
          waterNormalDirty: simulationStats.normalDirty,
          waterLastDropEventID: lastDropEventID,
          waterLastObjectDisplacementEventID: lastObjectDisplacementEventID,
          waterSeedEventPending: !seeded,
          waterDropEventsPending: pendingDropEvents.size,
          waterObjectDisplacementEventsPending: pendingObjectDisplacementEvents.size,
          waterEventsPending: (seeded ? 0 : 1) + pendingDropEvents.size + pendingObjectDisplacementEvents.size,
          waterEventsQueued: queuedWaterEventCount,
          waterEventsDrained: drainedWaterEventCount,
          waterQualityTier: activeQualityTier,
          waterQualityAdaptiveEnabled: qualityAdaptiveEnabled,
          waterQualityRevision: activeQualityRevision,
          waterQualityRequestedRevision: requestedQualityRevision,
          waterQualityDPRCap: activeQualityDPRCap,
          waterCausticsResolution: (causticsTarget as any) ? (causticsTarget as any).size : 0,
          waterObjectShadowResolution: (shadowTarget as any) ? (shadowTarget as any).size : 0,
          waterObjectTextureResolution: objectTextureSize,
          waterObjectTexturePixelBudget: activeObjectTexturePixelBudget,
          waterObjectTextureReady: objectTextureSlotsReady[0] && objectTextureSlotsReady[1] && objectTextureSlotsReady[2],
          waterExpensivePassCadence: activeExpensivePassCadence,
          waterQualityAllocationPending: qualityAllocationPending,
          waterQualityAllocationFailures: qualityAllocationFailureCount,
          waterQualityCausticsRetryFrame: qualityRetryState.caustics.nextFrame,
          waterQualityShadowRetryFrame: qualityRetryState.shadow.nextFrame,
          waterQualityObjectRetryFrame: qualityRetryState.object.nextFrame,
          waterPerformanceTimingAvailable: timingStatus.available,
          waterPerformanceTimingPending: timingStatus.pending,
          waterLastGPUMS: lastPerformanceSample.gpuMS || 0,
          waterLastGPUTimingAtMS: lastPerformanceSample.atMS || 0,
        };
      },
      pollPerformanceSample: frameTimer.sample,
      getPerformanceTimingStatus: frameTimer.timingStatus,
      getFrameTiming: frameTimer.snapshot,
      setLifecycle: setLifecycle,
      dispose: dispose,
      resize: function() {},
      supportsBundle: function() { return true; },
    };
  }
  // Post-processing manager — orchestrates an effect chain between the
  // scene render and the final screen blit.
  // resolveSelenaUniform: the renderer's Selena uniform resolver
  // (selenaUniformValue), injected the same way the WebGPU post processor
  // takes sceneSelenaUniformData. It is what supplies RESERVED auto-uniforms
  // (time, mvp, modelMatrix, normalMatrix, and the context-class names) that
  // never appear in an effect's author-supplied uniform map. Without it a
  // custom post pass silently reads 0 for every reserved uniform.
  var SCENE_POST_BLIT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "out vec4 fragColor;",
    "void main() {",
    "    fragColor = texture(u_texture, v_uv);",
    "}",
  ].join("\n");

  const SCENE_WEBGL_RENDER_TRUTH_NOOP = {
    enabled: function() { return false; }, chain: function(): any[] { return []; },
    mark: function() {}, publish: function() {}, record: function() {},
    PIPELINE_MISSING: "missing", PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed", PIPELINE_OK: "ok",
  };
  function scenePBRRenderTruth() {
    return typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api || SCENE_WEBGL_RENDER_TRUTH_NOOP;
  }

  // screen-fx.ts: occlusion, reflections, transparency and glare; absent until a scene uses one.
  function sceneWebGLScreenFX() { return typeof window !== "undefined" ? (window as any).__gosx_scene3d_screen_fx_api : undefined; }
  function sceneWebGLDepthFxPass(state: any, effect: any, i: number, ...rest: any[]) { var api = effect.kind === "smaa" ? window.__gosx_scene3d_smaa_api : window.__gosx_scene3d_depthfx_api; var screen = sceneWebGLScreenFX(); if (screen?.handles(effect.kind)) api = screen; return api ? api.webglRun(state, effect, i, ...rest) : rest[0]; } // decals, motion blur (depthfx.ts) and SMAA (smaa.ts)
  // Weighted transparency while the alpha meshes draw; null when it is off.
  function sceneWebGLScreenOIT(gl: any, on: boolean, views: any, effects: any[], target: any, w: number, h: number) { return on && !views ? sceneWebGLScreenFX()?.oit(gl, effects, target, w, h) : null; }
  // TAA jitters the projection; the line pass needs the same shift in clip space.
  function sceneWebGLPrepareTemporal(post: any, effects: any[], projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any, clipJitter: number[]) {
    const x = projection[12]! - projection[8]!, y = projection[13]! - projection[9]!;
    const active = post.prepareTemporal(effects, projection, view, canJitter, lights);
    clipJitter[0] = projection[12]! - projection[8]! - x; clipJitter[1] = projection[13]! - projection[9]! - y;
    return active;
  }
  function sceneWebGLScreenChain(effects: any[], environment: any): any[] { return sceneWebGLScreenFX()?.chain(effects, environment) ?? effects; }
  function sceneWebGLDepthFxDispose(state: any) { window.__gosx_scene3d_smaa_api?.dispose(state); sceneWebGLScreenFX()?.dispose(state); window.__gosx_scene3d_depthfx_api?.dispose(state); }
  // The WebGL2 post chain's tone mapping name to u_toneMapMode (no closure state).
  function scenePostToneMapMode(mode: any) {
    if (typeof mode === "string") {
      var normalized = mode.trim().toLowerCase();
      if (normalized === "linear" || normalized === "none") return 0;
      if (normalized === "reinhard") return 2;
      if (normalized === "filmic") return 3;
      if (normalized === "gt") return 5;
      if (normalized === "agx") return 6;
    }
    return 1;
  }
  function createScenePostProcessor(gl: any, resolveSelenaUniform: any) {

    var quad = createSceneFullscreenQuad(gl);
    var temporal: any = null;
    var temporalEnabled = false;
    var sceneFBO: any = null;
    var auxFBO: any = null;
    var scratchFBO: any = null;
    var pingPong: any = null;
    // The canvas cannot antialias a scene drawn offscreen, so the scene draws into multisampled buffers that resolve into sceneFBO.
    var msaa = createSceneWebGLMSAAResolveHelper(gl);
    const resolveScene = () => { msaa.resolve(sceneFBO, true, false); return sceneFBO.fbo; };
    var atmospherePost = createSceneAtmospherePostWebGL({ gl, quad, getProgram, beginPostPass });
    var mipBloom = createSceneWebGLMipBloom({ gl: gl, quad: quad, getProgram: getProgram, beginPostPass: beginPostPass, compositeSource: SCENE_POST_BLOOM_COMPOSITE_SOURCE });
    function postFrameContext(projection: any, view: any, lights: any) { return projection && projection.projection ? projection : { projection: projection, view: view, lights: lights }; }
    var currentLinearInput = true;
    var currentWidth = 0, depthFx: any = { gl: gl, viewGLSL: SCENE_POST_VIEW_POSITION_GLSL };
    var currentHeight = 0;
    var hdrDegradationReported = false;
    // Lazily compiled shader programs, keyed by effect name.
    var programs = {};
    // Custom post program cache: name → program | null (null = failed, skip).
    var customPostPrograms: any = {};
    // Failed custom post names (to warn once only).
    var customPostFailed: Record<string, boolean> = {};

    // Get or compile a post-processing program.
    function getProgram(name: any, fragmentSource: any) {
      return scenePBRGetPostProgram(gl, programs, name, fragmentSource);
    }

    // --- Render truth -------------------------------------------------------
    // createScenePostProcessor lives at module scope, a SIBLING of the renderer
    // closure, so it cannot see webglRenderTruth(). Resolve the shared helpers
    // from the global the same way.
    function postProcessorRenderTruth() { return scenePBRRenderTruth(); }

    // postEffectPipelineState explains WHY an effect that did not draw did not
    // draw. WebGL compiles synchronously, so there is no "pending" state here:
    // either the GLSL was never supplied (missing), the compile/link was
    // rejected (failed), or a built-in program failed to build (failed).
    // Distinguishing these matters because a customPost that fails to compile
    // in Chrome but not Firefox is a translator disagreement, not a bad shader.
    function postEffectPipelineState(effect: any) {
      var api = postProcessorRenderTruth();
      if (!effect) return api.PIPELINE_MISSING;
      if (effect.kind === SCENE_POST_CUSTOM_POST) {
        var vertSrc = (typeof effect.vertexGLSL === "string") ? effect.vertexGLSL.trim() : "";
        var fragSrc = (typeof effect.fragmentGLSL === "string") ? effect.fragmentGLSL.trim() : "";
        // Absent GLSL is missing; supplied GLSL that did not draw failed compile/link.
        // Keeping exact line count preserves downstream Canopy function anchors.
        if (!vertSrc || !fragSrc) return api.PIPELINE_MISSING;
        return api.PIPELINE_FAILED;
      }
      return api.PIPELINE_MISSING;
    }

    // Clear all five temporal texture units before rebinding a previous output.
    function clearPostTextureBindings() {
      for (var unit = 0; unit < 5; unit++) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
    }

    function bindPostTexture(prog: any, unit: number, name: string, texture: any) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(location(prog, name), unit);
    }

    function finishPostPass(targetFBO: any) {
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function location(prog: any, name: string) {
      return sceneWaterUniformLocation(gl, prog.program, name);
    }

    function scalar(prog: any, name: string, value: number) {
      gl.uniform1f(location(prog, name), value);
    }

    function beginPostPass(
      prog: any, inputTex: any, targetFBO: any, w: any, h: any, depth?: any,
      colorSampler = "u_texture",
      depthSampler = "u_depthTexture",
    ) {
      if (targetFBO && "fbo" in targetFBO) targetFBO = targetFBO.fbo;
      if (targetFBO) clearPostTextureBindings();
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO || null);
      gl.drawBuffers(targetFBO ? [gl.COLOR_ATTACHMENT0] : [gl.BACK]);
      gl.viewport(0, 0, w, h);
      gl.useProgram(prog.program);
      bindPostTexture(prog, 0, colorSampler, inputTex);
      if (depth) bindPostTexture(prog, 1, depthSampler, depth);
    }

    // Run a complete fullscreen pass and return the resulting color texture
    // (or null when rendering to screen).
    function postPass(prog: any, inputTex: any, targetFBO: any, w: any, h: any) {
      if (!scenePBRPassReady(gl, prog)) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      return finishPostPass(targetFBO);
    }

    function withScenePostScissor(w: any, h: any, bounds: any, draw: any) {
      if (!bounds) {
        draw();
        return;
      }
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds.x, Math.max(0, h - bounds.y - bounds.height), bounds.width, bounds.height);
      try {
        draw();
      } finally {
        gl.disable(gl.SCISSOR_TEST);
      }
    }

    // applyCustomPost: runs a Selena-emitted GLSL post pass.
    // Selena post contract (WebGL2 variant):
    //   vertex: attribute vec2 a_position (Selena-emitted vert); v_uv = a_position*0.5+0.5
    //   fragment: uniform sampler2D _sceneColor, sampler2D _sceneDepth + user params by name
    // On compile/link failure: skip once-warned, identity passthrough.
    function customPostCompileFailed(name: string) {
      scenePBRReportCustomPostFailure(name, customPostFailed, postProcessorRenderTruth());
    }

    function applyCustomPost(inputTex: any, depthTex: any, effect: any, targetFBO: any, w: any, h: any, bounds?: any) {
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom";
      var vertSrc = (typeof effect.vertexGLSL === "string") ? effect.vertexGLSL.trim() : "", fragSrc = (typeof effect.fragmentGLSL === "string") ? effect.fragmentGLSL.trim() : "";
      if (!vertSrc || !fragSrc) return inputTex;
      var cacheKey = name + "\x00" + vertSrc + "\x00" + fragSrc;
      if (customPostFailed[cacheKey]) return inputTex;
      if (!(cacheKey in customPostPrograms)) {
        var prog = createSceneCustomPostProgram(gl, vertSrc, fragSrc);
        if (!prog) {
          customPostCompileFailed(cacheKey);
          customPostPrograms[cacheKey] = null;
          return inputTex;
        }
        customPostPrograms[cacheKey] = prog;
      }
      var p = customPostPrograms[cacheKey];
      if (!scenePBRCustomPostPassReady(gl, p, cacheKey, customPostCompileFailed)) return inputTex;

      // A custom shader can read the same scene inputs as the built-in
      // depth passes, but declares its own sampler names.
      beginPostPass(
        p, inputTex, targetFBO, w, h, depthTex,
        "_sceneColor", "_sceneDepth");

      // Upload uniforms by name from shaderLayout. Every declared field is
      // resolved through the SAME resolver the mesh path and the WebGPU post
      // path use, so reserved auto-uniforms (time, mvp, modelMatrix,
      // normalMatrix, context-class names) get live engine values and
      // compiled layout defaults apply to fields the author did not set.
      // Reserved names deliberately win over the author map — that is the
      // resolver's own precedence (see selenaUniformValue), which exists so a
      // declared `param time`, whose compiled default of 0 ships inside
      // customUniforms, cannot shadow the clock.
      sceneWebGLUploadCustomPost(gl, p, effect, resolveSelenaUniform);

      withScenePostScissor(w, h, bounds, function() {
        drawSceneFullscreenQuad(gl, quad.vao);
      });
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply the authored tone mapping curve.
    function applyToneMapping(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("toneMapping", SCENE_POST_TONEMAPPING_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_exposure", sceneNumber(effect.exposure, 1.0));
      gl.uniform1i(location(prog, "u_toneMapMode"), scenePostToneMapMode(effect.mode));
      gl.uniform1f(location(prog, "u_toneContrast"), sceneNumber(effect.contrast, 1.0));
      gl.uniform4fv(location(prog, "u_background"), effect.background || [0, 0, 0, -1]);
      return finishPostPass(targetFBO);
    }

    // Apply bloom: bright pass, horizontal blur, vertical blur, composite.
    // The bloom ping-pong buffers are allocated based on scaled scene dims
    // (not the pass dims, which flip to canvas dims on the last pass when
    // the composite writes directly to the screen).
    function applyBloom(inputTex: any, effect: any, targetFBO: any, passW: any, passH: any, scaledW: any, scaledH: any) {

      const bloomSource = effect.source === "specular" ? sceneFBO.specularTex : inputTex;
      if (!bloomSource) return inputTex;
      if (effect.mode === "mip") return mipBloom.apply({ input: inputTex, source: bloomSource, effect: effect, target: targetFBO, passWidth: passW, passHeight: passH, width: scaledW, height: scaledH });
      var brightProg = getProgram("bloomBright", SCENE_POST_BLOOM_BRIGHT_SOURCE);
      var blurProg = getProgram("bloomBlur", SCENE_POST_BLUR_SOURCE);
      var compositeProg = getProgram("bloomComposite", SCENE_POST_BLOOM_COMPOSITE_SOURCE);
      if (!brightProg || !blurProg || !compositeProg) return inputTex;

      // bloomScale is the bloom-internal downscale applied on top of the
      // main PostFX scaling. Defaults to 0.5 (v0.14.0 behavior). Out-of-range
      // values silently fall back to 0.5.
      var bloomScale = (effect.scale > 0 && effect.scale <= 1) ? effect.scale : 0.5;
      var halfW = Math.max(1, Math.floor(scaledW * bloomScale));
      var halfH = Math.max(1, Math.floor(scaledH * bloomScale));

      // Ensure ping-pong FBOs match the bloom target resolution.
      if (!pingPong || pingPong.a.width !== halfW || pingPong.a.height !== halfH) {
        if (pingPong) {
          disposeScenePostFBO(gl, pingPong.a);
          disposeScenePostFBO(gl, pingPong.b);
        }
        pingPong = createScenePostPingPong(gl, halfW, halfH);
      }

      var threshold = sceneNumber(effect.threshold, 0.8);
      const [step, sigma, weight] = sceneBloomBlur(effect.radius);
      var intensity = sceneNumber(effect.intensity, 0.5);

      beginPostPass(brightProg, bloomSource, pingPong.a.fbo, halfW, halfH);
      scalar(brightProg, "u_threshold", threshold);
      drawSceneFullscreenQuad(gl, quad.vao);

      // The vertical blur restores the result to A for compositing.
      for (let axis = 0; axis < 2; ++axis) {
        const from = axis ? pingPong.b : pingPong.a;
        const to = axis ? pingPong.a : pingPong.b;
        beginPostPass(blurProg, from.colorTex, to.fbo, halfW, halfH);
        gl.uniform2f(location(blurProg, "u_direction"), step * (1 - axis), step * axis);
        gl.uniform2f(location(blurProg, "u_blur"), sigma, weight);
        drawSceneFullscreenQuad(gl, quad.vao);
      }

      beginPostPass(compositeProg, inputTex, targetFBO, passW, passH);
      bindPostTexture(compositeProg, 1, "u_bloomTexture", pingPong.a.colorTex);
      scalar(compositeProg, "u_intensity", intensity);
      return finishPostPass(targetFBO);
    }

    // Apply vignette darkening.
    function applyVignette(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("vignette", SCENE_POST_VIGNETTE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_intensity", sceneNumber(effect.intensity, 1.0));
      return finishPostPass(targetFBO);
    }

    // Apply color grading.
    function applyColorGrade(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("colorGrade", SCENE_POST_COLORGRADE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_exposure", sceneNumber(effect.exposure, 1.0));
      scalar(prog, "u_contrast", sceneNumber(effect.contrast, 1.0));
      scalar(prog, "u_saturation", sceneNumber(effect.saturation, 1.0));
      return finishPostPass(targetFBO);
    }

    // Apply FXAA edge anti-aliasing. Chain-end pass — no ping-pong FBOs, no
    // uniforms, single fullscreen draw (see SCENE_POST_FXAA_SOURCE).
    function applyFXAA(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("fxaa", SCENE_POST_FXAA_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      return finishPostPass(targetFBO);
    }

    function applySSAO(inputTex: WebGLTexture | null, effect: any, targetFBO: any, w: any, h: any, projection: Float32Array) {
      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("ssao", SCENE_POST_SSAO_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      gl.uniformMatrix4fv(location(prog, "u_projection"), false, projection);
      scalar(prog, "u_bias", Math.max(0, sceneNumber(effect.bias, 0.01)));
      scalar(prog, "u_radius", sceneNumber(effect.radius, 4.0));
      scalar(prog, "u_intensity", sceneNumber(effect.intensity, 0.55));
      return finishPostPass(targetFBO);
    }

    function applyContactShadows(inputTex: any, effect: any, targetFBO: any, w: number, h: number, frame: any) {
      if (!sceneFBO || !sceneFBO.depthTex || !frame) return inputTex;
      var prog = getProgram("contactShadows", SCENE_POST_CONTACT_SHADOWS_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      gl.uniformMatrix4fv(location(prog, "u_projection"), false, frame.projection);
      var light = sceneContactShadowLight(effect, frame.lights, frame.view);
      gl.uniform3f(location(prog, "u_lightDirection"), light[0], light[1], light[2]);
      gl.uniform4fv(location(prog, "u_contactParams"), sceneContactShadowParams(effect));
      return finishPostPass(targetFBO);
    }

    function applyDOF(inputTex: any, effect: any, targetFBO: any, w: any, h: any, camera: any) {
      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("dof", sceneWebGLPostfxDOFSource());
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      scalar(prog, "u_focusDistance", sceneNumber(effect.focusDistance, 8.0));
      scalar(prog, "u_aperture", sceneNumber(effect.aperture, 0.04));
      scalar(prog, "u_maxBlur", sceneNumber(effect.maxBlur, 8.0));
      scalar(prog, "u_blades", Math.max(0, Math.min(12, sceneNumber(effect.blades, 6))));
      scalar(prog, "u_near", Math.max(0.0001, sceneNumber(camera && camera.near, 0.05)));
      scalar(prog, "u_far", Math.max(0.1, sceneNumber(camera && camera.far, 128)));
      return finishPostPass(targetFBO);
    }

    // Simple blit — copy a texture to the screen without any processing.
    var blitProg: any = null;

    function blitToScreen(inputTex: any, w: any, h: any) {
      if (!blitProg) {
        blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
      }
      // postPass checks program readiness before binding the framebuffer.
      postPass(blitProg, inputTex, null, w, h);
    }

    return {
      preparePrograms: function(effects: any) {
        blitProg = scenePBRPreparePostPrograms(gl, effects, programs, customPostPrograms, customPostCompileFailed, blitProg); sceneWebGLWarmPost(gl, effects, programs, depthFx);
      },
      // Prepare the offscreen FBO for the main scene render. Takes the canvas
      // backing-store dimensions and the postfx maxPixels cap from the bundle.
      // Returns { width, height, factor } — the scaled render target dims plus
      // the scale factor applied. Callers must use these dims for gl.viewport,
      // uniforms like u_viewportHeight, and the apply() call.
	      begin: function(canvasW: any, canvasH: any, maxPixels: any, selective = false, linearInput = true, samples = 1, meta?: any) {
        currentLinearInput = linearInput;
        var factor = resolvePostFXFactor(maxPixels, canvasW * canvasH);
        var sw = Math.max(1, Math.floor(canvasW * factor));
        var sh = Math.max(1, Math.floor(canvasH * factor));

        // Invalidation key is scaled dims so both canvas resize and maxPixels
        // change trigger reallocation.
        if (sw !== currentWidth || sh !== currentHeight) {
          mipBloom.dispose(); atmospherePost.dispose();
          if (sceneFBO) disposeScenePostFBO(gl, sceneFBO);
          sceneFBO = createScenePostFBO(gl, sw, sh, true);
          if (!sceneFBO.hdrSupported && !hdrDegradationReported) {
            hdrDegradationReported = true;
            console.warn("[gosx] WebGL post uses an RGBA8 LDR intermediate.");
            postProcessorRenderTruth().record("post-hdr-degraded", "rgba8-no-ext-color-buffer-float");
          }
          if (auxFBO) disposeScenePostFBO(gl, auxFBO);
          auxFBO = null;
          if (scratchFBO) disposeScenePostFBO(gl, scratchFBO);
          scratchFBO = null;
          currentWidth = sw;
          currentHeight = sh; depthFx.width = sw; depthFx.height = sh; // the chain size SMAA reads
        }
          sceneWebGLSpecularTarget(gl, sceneFBO, selective && sceneFBO.hdrSupported);
	        clearPostTextureBindings();
	        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
            gl.drawBuffers(sceneFBO.specularTex ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0]);
        const multi = msaa.ensure(sw, sh, samples, sceneFBO.hdrSupported, selective, meta?.qualityOptions);
        if (multi) gl.bindFramebuffer(gl.FRAMEBUFFER, multi.framebuffer);
	        return {
            framebuffer: multi ? multi.framebuffer : sceneFBO.fbo, resolve: multi ? resolveScene : null, resolved: sceneFBO.fbo, colorTexture: sceneFBO.colorTex, width: sw,
            height: sh,
            factor: factor,
            hdrSupported: sceneFBO.hdrSupported,
            colorFormat: sceneFBO.colorFormat,
          };
	      },

      releaseSpecular: function() { if (sceneFBO) sceneWebGLSpecularTarget(gl, sceneFBO, false); },
      prepareTemporal: function(effects: any[], projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any) {
        if (!canJitter) { if (temporal) temporal.reset(); temporalEnabled = false; return false; }
        if (!temporal) temporal = sceneWebGLPostfxTemporal(gl, { vao: quad.vao, getProgram, beginPostPass, bindPostTexture, clearPostTextureBindings });
        temporalEnabled = temporal.prepare(effects, { width: currentWidth, height: currentHeight }, projection, view, canJitter, lights);
        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
        return temporalEnabled;
      },
      resetTemporal: function() { if (temporal) { temporal.dispose(); temporal = null; } temporalEnabled = false; }, temporalMotion: function(bundle: any, helpers: any) { resolveScene(); return temporal?.motion(bundle, helpers, sceneFBO); },
      diagnostics: function() {
        var hdrSupported = Boolean(sceneFBO && sceneFBO.hdrSupported);
        return {
          linearSceneInput: currentLinearInput,
          hdrIntermediate: hdrSupported,
          intermediateFormat: sceneFBO ? sceneFBO.colorFormat : "unallocated",
          degraded: Boolean(sceneFBO && !hdrSupported),
          degradationReason: sceneFBO && !hdrSupported ? "missing-ext-color-buffer-float" : "", taaHistoryValid: temporal?.valid() ?? false, taaResets: temporal?.resetCount() ?? 0, taaResetReason: temporal?.resetReason() ?? "",
        };
      },

      // Process the effect chain and output to the screen. Takes the scaled
      // dims (for intermediate FBO writes) and the canvas dims (for the final
      // blit to the default framebuffer).
      apply: function(effects: any, scaledW: any, scaledH: any, canvasW: any, canvasH: any, camera: any, projection: any, view: any, lights: any) {
        var atmosphereContext = postFrameContext(projection, view, lights); projection = atmosphereContext.projection; view = atmosphereContext.view; lights = atmosphereContext.lights;
        atmospherePost.begin(effects);
        if (sceneFBO.specularTex) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
          gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); // Replace retained pixels after additive geometry.

        // Per-effect render truth. Built only under the diagnostics tier.
        // Each apply* helper returns the INPUT texture unchanged when it takes
        // its identity/failure path, so "output !== input" is a reliable proxy
        // for "this effect actually rendered" -- and a null return means the
        // pass wrote straight to the default framebuffer, which is also a real
        // dispatch. Both are counted; anything else is a dead pass.
        var truthApi = postProcessorRenderTruth();
        var postChain = truthApi.enabled() ? truthApi.chain(effects) : null;
        var currentTexture = sceneFBO.colorTex;
        var stats = {
          postDOMRegionBoundedPasses: 0,
          postDOMRegionBoundedSkips: 0,
          postDOMRegionBoundedPixels: 0,
        };

        // Multi-effect chains need an auxiliary full-res FBO for intermediate
        // results. Allocated at SCALED dims, not canvas dims.
        if (effects.length > 1 && !auxFBO) {
          auxFBO = createScenePostFBO(gl, scaledW, scaledH);
        }

        for (var i = 0; i < effects.length; i++) {
          var effect = effects[i];
          var isLast = (i === effects.length - 1);

          var targetFBO = null;
          if (!isLast) {
            var readsDepth = sceneWebGLPostReadsDepth(effect.kind);
            if (readsDepth && auxFBO && currentTexture === auxFBO.colorTex && (!scratchFBO || scratchFBO.width !== scaledW || scratchFBO.height !== scaledH)) {
              if (scratchFBO) disposeScenePostFBO(gl, scratchFBO);
              scratchFBO = createScenePostFBO(gl, scaledW, scaledH);
            }
            // History textures are protected destinations (see the selector):
            // they hold last frame's resolve, never ordinary ping-pong targets.
            targetFBO = sceneWebGLPostSelectTarget(currentTexture, sceneFBO, auxFBO, scratchFBO, readsDepth, temporal?.protectedTextures());
          }

          // Intermediate passes run at scaled dims; the final pass targets
          // the default framebuffer at canvas dims.
          var passW = isLast ? canvasW : scaledW;
          var passH = isLast ? canvasH : scaledH;
          var inputTexture = currentTexture;
          var forcedPipelineState = "";
          var forcedDispatch = null;

          switch (effect.kind) {
            //
            case "atmosphere": currentTexture = atmospherePost.apply({input: currentTexture, effect, target: targetFBO, width: scaledW, height: scaledH, passWidth: passW, passHeight: passH, depth: sceneFBO.depthTex, context: atmosphereContext}); break;
            case "volumetricFog": case "volumetrics": case "volumetric": case "volumetricClouds": currentTexture = atmospherePost.fog({input: currentTexture, effect, target: targetFBO, width: passW, height: passH, depth: sceneFBO.depthTex, context: atmosphereContext}); break;
            case SCENE_POST_TONE_MAPPING:
              currentTexture = applyToneMapping(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_BLOOM:
              currentTexture = applyBloom(currentTexture, effect, targetFBO, passW, passH, scaledW, scaledH);
              break;
            case SCENE_POST_VIGNETTE:
              currentTexture = applyVignette(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_COLOR_GRADE:
              currentTexture = applyColorGrade(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_SSAO:
              projection = projection || scenePBRProjectionMatrixForCamera(camera, canvasW / Math.max(1, canvasH));
              currentTexture = sceneWebGLScreenFX() ? sceneWebGLDepthFxPass(depthFx, effect, i, currentTexture, targetFBO, passW, passH, sceneFBO.depthTex, atmosphereContext) : applySSAO(currentTexture, effect, targetFBO, passW, passH, projection);
              break;
            case "contactShadows":
              currentTexture = applyContactShadows(currentTexture, effect, targetFBO, passW, passH, { projection: projection, view: view, lights: lights });
              break;
            case SCENE_POST_DOF:
              currentTexture = applyDOF(currentTexture, effect, targetFBO, passW, passH, camera);
              break;
            case "taa":
              if (temporal && temporal.ready()) currentTexture = temporal.resolve(currentTexture, sceneFBO, effect, { projection: projection, view: view });
              if (!temporalEnabled) currentTexture = applyFXAA(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_FXAA:
              currentTexture = applyFXAA(currentTexture, effect, targetFBO, passW, passH);
              break;
            case "sharpen":
              currentTexture = sceneWebGLApplySharpen(gl, { vao: quad.vao, prog: getProgram("sharpen", sceneWebGLPostfxRCASSource()), begin: beginPostPass }, currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_CUSTOM_POST: {
              // Selena post contract (WebGL2): use provided GLSL pair.
              // On failure the pass is skipped (identity passthrough).
              //
              // Assign UNCONDITIONALLY, exactly like every built-in pass above.
              // Every apply* helper shares one return protocol:
              //   targetFBO present -> the texture it rendered into
              //   targetFBO null    -> null, meaning "this was the LAST pass and
              //                        it already drew to the default framebuffer"
              // and the identity/failure paths return the INPUT texture, never
              // null. This case used to guard the assignment with
              // `if (next !== null)`, which swallowed the "already on screen"
              // signal: currentTexture stayed pointing at the raw scene color,
              // so the `blitToScreen(currentTexture)` below then painted the
              // un-post-processed scene straight over the pass's own output. A
              // trailing custom pass therefore produced zero visible pixels even
              // when it compiled, bound and drew correctly.
              var depthTex = sceneFBO && sceneFBO.depthTex ? sceneFBO.depthTex : null;
              var roi = scenePostDOMRegionPixelBounds(effect, passW, passH);
              if (roi.mode === "union" && !roi.bounds) {
                stats.postDOMRegionBoundedSkips += 1;
                forcedPipelineState = "skipped";
                forcedDispatch = 0;
                break;
              }
              if (roi.mode === "union") {
                if (!blitProg) {
                  blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
                }
                if (scenePBRPassReady(gl, blitProg)) {
                  if (targetFBO) {
                    postPass(blitProg, currentTexture, targetFBO, passW, passH);
                  } else {
                    blitToScreen(currentTexture, passW, passH);
                  }
                }
                currentTexture = applyCustomPost(currentTexture, depthTex, effect, targetFBO, passW, passH, roi.bounds);
                stats.postDOMRegionBoundedPasses += 1;
                stats.postDOMRegionBoundedPixels += roi.bounds.width * roi.bounds.height;
              } else {
                currentTexture = applyCustomPost(currentTexture, depthTex, effect, targetFBO, passW, passH);
              }
              break;
            }
            default: currentTexture = sceneWebGLDepthFxPass(depthFx, effect, i, currentTexture, targetFBO, passW, passH, sceneFBO.depthTex, atmosphereContext); break; // decals and motion blur; any other kind never draws
          }

          if (postChain) {
            var drew = (currentTexture !== inputTexture);
            truthApi.mark(
              postChain,
              i,
              forcedPipelineState || (drew ? truthApi.PIPELINE_OK : postEffectPipelineState(effect)),
              forcedDispatch !== null ? forcedDispatch : (drew ? 1 : 0)
            );
          }

          if (isLast && currentTexture === null) break;
        }

        if (currentTexture !== null && effects.length > 0) {
          blitToScreen(currentTexture, canvasW, canvasH);
        } else if (effects.length === 0) {
          blitToScreen(sceneFBO.colorTex, canvasW, canvasH);
        }

        gl.enable(gl.DEPTH_TEST);
        return Object.assign({ postChain: postChain }, stats);
      },

      // Release all post-processing GPU resources.
      dispose: function() {
        mipBloom.dispose(); atmospherePost.dispose(); sceneWebGLDepthFxDispose(depthFx); msaa.dispose();
        if (temporal) temporal.dispose();
        for (const f of [sceneFBO, auxFBO, scratchFBO, pingPong?.a, pingPong?.b]) if (f) disposeScenePostFBO(gl, f);
        sceneFBO = auxFBO = scratchFBO = pingPong = null;
        const delProg = (p: any) => { if (p) { gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); gl.deleteProgram(p.program); } };
        for (const map of [programs, customPostPrograms]) for (const k in map) delProg((map as any)[k]);
        programs = {}; customPostPrograms = {};
        customPostFailed = {};
        delProg(blitProg); blitProg = null;
        if (quad) {
          gl.deleteBuffer(quad.vbo);
          gl.deleteVertexArray(quad.vao);
        }
        currentWidth = 0;
        currentHeight = 0;
      },
    };
  }

  // --- Shader Program ---

  // Effective dielectric specular factors from the authored KHR-style
  // specularIntensity / specularColor factors. The intensity contract is a
  // finite number in [0, 1] — an explicit 0 is valid, an omitted value means
  // 1 — and the color contract is exactly three finite non-negative LINEAR
  // components, omitted meaning white. The effective F0 is
  // min(IOR F0 * color, 1) * intensity with the clamp applied BEFORE the
  // intensity so a finite HDR tint above 1 clamps to 1 rather than scaling
  // past it, and F90 is the intensity itself. Every returned component is
  // finite and non-negative, so the GL upload can never see NaN or Infinity,
  // and the result is bounded to [0, 1]. A future specular texture must
  // multiply its colour into `color` BEFORE this clamp, never into an
  // already-clamped F0.
  function scenePBRTextureParameters(gl: WebGL2RenderingContext, minimum: number, wrapS = gl.CLAMP_TO_EDGE, target = gl.TEXTURE_2D, maximum = minimum, wrapT = wrapS) {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, minimum);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, maximum);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, wrapS);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, wrapT);
  }

  function scenePBRTextureMap(row: any) {
    const prop = row[0], base = prop === "texture", descriptor = base ? "baseColor" : prop.slice(0, -3);
    return Object.assign({ prop, descriptor,
      role: descriptor === "occlusion" ? "ambient-occlusion" : descriptor.replace(/([A-Z])/g, "-$1").toLowerCase(),
      colorSpace: ["baseColor", "emissive", "specularColor"].includes(descriptor) ? "srgb" : "linear",
      has: base ? "hasAlbedoMap" : "has" + prop[0].toUpperCase() + prop.slice(1),
      sampler: base ? "albedoMap" : prop,
    }, row[1]);
  }

  function scenePBRValidRGB(color: any) {
    if (!(color && typeof color.length === "number" && color.length === 3)) return false;
    for (var i = 0; i < 3; i++) {
      var c = color[i];
      if (!(typeof c === "number" && Number.isFinite(c) && c >= 0)) return false;
    }
    return true;
  }

  function scenePBRSpecularFactors(material: any) {
    var mat = material || {}, intensity = mat.specularIntensity;
    if (!(typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1)) intensity = 1;
    var color = scenePBRValidRGB(mat.specularColor) ? mat.specularColor : [1, 1, 1];
    var iorF0 = sceneDielectricF0(mat.ior);
    return {
      f0: [Math.min(iorF0 * color[0], 1) * intensity, Math.min(iorF0 * color[1], 1) * intensity, Math.min(iorF0 * color[2], 1) * intensity],
      f90: intensity,
    };
  }

  // Log-space coefficients for the optional specular-colour texture:
  // log2(IOR F0) + log2(authored colour) per channel, so the shader can add
  // log2 of the sampled texel and exp2 back the unclamped HDR product
  // without ever forming a float32 overflow on the CPU. Exact-zero channels
  // (IOR F0 or colour component 0) use a finite sentinel far below any real
  // log2 value; the shader maps the sentinel to zero. Invalid or omitted
  // colour arrays fall back to white, matching scenePBRSpecularFactors.
  function scenePBRSpecularColorLogs(material: any) {
    var mat = material || {}, color = mat.specularColor, valid = scenePBRValidRGB(color);
    var iorF0 = sceneDielectricF0(mat.ior), out = [0, 0, 0];
    for (var j = 0; j < 3; j++) {
      var c = valid ? color[j] : 1;
      out[j] = (iorF0 > 0 && c > 0) ? Math.log2(iorF0) + Math.log2(c) : -1e30;
    }
    return out;
  }

  // Whether the material carries a valid authored emissive colour factor:
  // exactly three finite, non-negative components, matching the glTF
  // emissiveFactor triple. The gltf.ts loader always sets this (even to
  // [0, 0, 0] for a non-emissive material); hand-authored materials that
  // only set the scalar `emissive` glow knob never set it, which keeps
  // their pre-existing albedo-tinted glow — see u_hasEmissiveColor in the
  // fragment shader.
  function scenePBRHasEmissiveColor(material: any) { return Boolean(material && scenePBRValidRGB(material.emissiveColor)); }

  // Effective emissive colour factor for upload; only meaningful when
  // scenePBRHasEmissiveColor(material) is true, but always returns a finite
  // triple so the uniform upload can never see NaN/undefined.
  function scenePBREmissiveColor(material: any) {
    var mat = material || {};
    return scenePBRHasEmissiveColor(mat) ? mat.emissiveColor : [0, 0, 0];
  }

  // Rim highlight tint. Off by default (rimStrength 0 in uploadMaterial, so
  // this colour is inert unless an author opts in). Contract matches
  // scenePBRSpecularFactors: a valid three-component finite non-negative
  // triple passes through, anything else falls back to white.
  function scenePBRRimColor(material: any) {
    return (material && scenePBRValidRGB(material.rimColor)) ? material.rimColor : [1, 1, 1];
  }

  function scenePBRTagUBOs(gl: any, program: any, uniforms: any) {
    const h = (b: string) => typeof sceneWebGLProgramHasUBO === "function" && sceneWebGLProgramHasUBO(gl, program, "Scene" + b + "UBO");
    uniforms._hasFrameUBO = h("Frame");
    uniforms._hasLightsUBO = h("Lights");
    uniforms._hasMaterialUBO = h("Material");
    return uniforms;
  }

  // Cache the base uniform locations shared between the static and skinned
  // PBR programs. Returns a uniforms object with per-light arrays populated.
  function scenePBRCacheBaseUniforms(gl: any, program: any) {
    const sh = (s: number) => "shadowMap shadowLightIndex shadowCascades hasShadow shadowSoftness lightSpaceMatrices shadowCascadeSplits shadowBias staticShadowMatrix staticShadow".replace(/\S+/g, k => k + s);
    const lt = "*lightTypes *lightPositions *lightDirections *lightColors *lightIntensities *lightRanges *lightDecays *lightAngles *lightPenumbras *lightGroundColors";
    var uniforms: any = scenePBRTagUBOs(gl, program, scenePBRProgramLocations(gl, program, "viewMatrix projectionMatrix modelMatrix cameraPosition relief diffuseTransmission albedo roughness specularAA thicknessMap hasThicknessMap metalness clearcoat clearcoatRoughness clearcoatNormalScale sheen sheenColor sheenRoughness transmission volume attenuationColor transmissionScene transmissionCapture iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation dispersion pbrLobeMaps pbrLobeMapMask emissive emissiveColor hasEmissiveColor normalScale normalUVScale occlusionStrength rimColor rimPower rimStrength opacity unlit albedoMap normalMap roughnessMap metalnessMap occlusionMap emissiveMap hasAlbedoMap hasNormalMap hasRoughnessMap hasMetalnessMap hasOcclusionMap hasEmissiveMap lightCount lightModel probeSH ambientColor ambientIntensity skyColor skyIntensity groundColor groundIntensity envMap hasEnvMap envMapMaxLod iblIrradiance iblRadiance iblBRDFLUT hasIBL iblRadianceMaxLod envIntensity envRotation receiveShadow exposure toneMapMode outputLinear hasFog fogDensity fogColor cut alphaCutoff specularF0 specularF90 specularColorLog specularIntensityMap hasSpecularIntensityMap specularColorMap hasSpecularColorMap areaCount area " + sh(0) + " " + sh(1) + " " + lt));
    sceneWebGLShadowAtlasBlock(gl, program);
    return uniforms;
  }

  function scenePBRCustomUniformName(name: any) {
    const value = typeof name === "string" ? name.trim() : "";
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : "";
  }

  function scenePBRCustomUniformDeclaration(name: any, value: any) {
    const uniformName = scenePBRCustomUniformName(name);
    if (!uniformName) {
      return "";
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return "uniform float " + uniformName + ";";
    }
    if (Array.isArray(value) || (value && typeof value.length === "number")) {
      const len = Math.max(0, Math.floor(sceneNumber(value.length, 0)));
      if (len >= 4) return "uniform vec4 " + uniformName + ";";
      if (len === 3) return "uniform vec3 " + uniformName + ";";
      if (len === 2) return "uniform vec2 " + uniformName + ";";
    }
    return "";
  }

  function scenePBRCustomUniformDeclarations(uniforms: any) {
    if (!uniforms || typeof uniforms !== "object") {
      return "";
    }
    const lines = [];
    const names = Object.keys(uniforms).sort();
    for (var i = 0; i < names.length; i++) {
      const declaration = scenePBRCustomUniformDeclaration(names[i], uniforms[names[i]]);
      if (declaration) {
        lines.push(declaration);
      }
    }
    return lines.join("\n");
  }

  function scenePBRCustomHookSource(source: any, functionName: any, signature: any) {
    const body = typeof source === "string" ? source.trim() : "";
    if (!body) {
      return "";
    }
    if (body.indexOf(functionName) >= 0) {
      return body;
    }
    return "void " + functionName + signature + " {\n" + body + "\n}";
  }

  function scenePBRBuildCustomVertexSource(material: any) {
    const declarations = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const hook = scenePBRCustomHookSource(material && material.customVertex, "gosxApplyCustomVertex", "(inout vec3 position, inout vec3 normal, inout vec2 uv)");
    if (!declarations && !hook) return SCENE_PBR_VERTEX_SOURCE;
    const replacement = [declarations, hook || "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}"].filter(Boolean).join("\n\n");
    return SCENE_PBR_VERTEX_SOURCE.replace("void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}", replacement);
  }

  function scenePBRBuildCustomFragmentSource(material: any) {
    const declarations = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const hook = scenePBRCustomHookSource(material && material.customFragment, "gosxApplyCustomFragment", "(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv)");
    if (!declarations && !hook) return SCENE_PBR_FRAGMENT_SOURCE;
    const replacement = [declarations, hook || "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}"].filter(Boolean).join("\n\n");
    return SCENE_PBR_FRAGMENT_SOURCE.replace("void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}", replacement);
  }

  function scenePBRCustomUniformLocations(gl: any, program: any, values: any) {
    const out: Record<string, any> = {};
    if (!values || typeof values !== "object") {
      return out;
    }
    const names = Object.keys(values);
    for (var i = 0; i < names.length; i++) {
      const name = scenePBRCustomUniformName(names[i]);
      if (!name) {
        continue;
      }
      const location = gl.getUniformLocation(program, name);
      if (location) {
        out[name] = location;
      }
    }
    return out;
  }

  function scenePBRHasCustomHooks(material: any) {
    return Boolean(
      material &&
      normalizeSceneMaterialKind(material.kind) === "custom" &&
      material.shaderBackend !== "selena" &&
      (
        (typeof material.customVertex === "string" && material.customVertex.trim()) ||
        (typeof material.customFragment === "string" && material.customFragment.trim()) ||
        (material.customUniforms && typeof material.customUniforms === "object" && Object.keys(material.customUniforms).length > 0)
      )
    );
  }

  // Per-context cache for WebGL capability constants that never change for
  // the life of a context (MAX_TEXTURE_IMAGE_UNITS, MAX_VERTEX_ATTRIBS, and
  // similar GL_MAX_* queries below). getParameter() is a synchronous round
  // trip to the driver on some browsers/backends, and the PBR draw path
  // re-queries the same constants on every draw call in dense scenes. Cache
  // per WebGLRenderingContext/WebGL2RenderingContext instance and drop the
  // entry from createScenePBRRenderer's dispose() (covers both context loss
  // and normal renderer teardown), so a restored context re-queries fresh
  // values instead of reusing stale ones.
  var sceneGLConstantCache = new WeakMap();

  //
  function sceneCachedGLParameter(gl: any, pname: any) {
    if (!gl) return undefined;
    var cached = sceneGLConstantCache.get(gl);
    if (cached && cached.has(pname)) {
      return cached.get(pname);
    }
    var value;
    try {
      value = gl.getParameter(pname);
    } catch (_error) {
      return undefined;
    }
    if (!cached) {
      cached = new Map();
      sceneGLConstantCache.set(gl, cached);
    }
    cached.set(pname, value);
    return value;
  }

  //
  function sceneInvalidateGLConstantCache(gl: any) {
    if (gl) {
      sceneGLConstantCache.delete(gl);
    }
  }

  // prepareRigidMeshBatches (createScenePBRRenderer's rigid-batch grouping
  // path, below) groups rigid mesh records into shared-VBO batches keyed
  // by everything that must match for a group to share one draw: material,
  // vertex layout/revision, shadow flags, sidedness, view visibility and
  // (for crowd-skinned rigids) the shared atlas. Building that key by
  // joining an array into a string allocates on every one of these
  // bundle-local mesh records, every frame, even though the record itself
  // is rebuilt fresh each frame while the fields it is built from
  // (materialIndex, vertexCount, geometryRevision, shadow/sidedness flags,
  // the crowd atlas and motion mode) usually do not change frame to frame for a given
  // mesh. `resourceOwner` (set by appendSceneMeshObjectToBundle) is the one
  // thing that IS stable across frames for the same logical mesh, so the
  // memo is keyed by that owner rather than the ephemeral record.
  var sceneRigidBatchKeyCache = new WeakMap();

  //
  function sceneRigidBatchKey(obj: any, visible: any) {
    const atlasKey = obj._crowdMotion ? "crowd-motion:" + obj._crowdMotion.atlas.id :
      obj._crowdSkin ? "crowd:" + obj._crowdSkin.atlas.id : "rigid";
    const receiveShadow = obj.receiveShadow === true;
    const castShadow = obj.castShadow === true;
    const owner = obj.resourceOwner;
    const cached = owner && (owner._rigidBatchKeyCache || sceneRigidBatchKeyCache.get(owner));
    if (cached &&
        cached.materialIndex === obj.materialIndex &&
        cached.vertexCount === obj.vertexCount &&
        cached.geometryRevision === obj.geometryRevision &&
        cached.receiveShadow === receiveShadow &&
        cached.castShadow === castShadow &&
        cached.depthWrite === obj.depthWrite &&
        cached.doubleSided === obj.doubleSided &&
        cached.visible === visible &&
        cached.atlasKey === atlasKey) {
      return cached.key;
    }
    const key = [obj.materialIndex, obj.vertexCount, obj.geometryRevision,
      receiveShadow, castShadow, obj.depthWrite,
      obj.doubleSided, visible, atlasKey].join(":");
    if (owner) {
      const record = {
        key: key,
        materialIndex: obj.materialIndex,
        vertexCount: obj.vertexCount,
        geometryRevision: obj.geometryRevision,
        receiveShadow: receiveShadow,
        castShadow: castShadow,
        depthWrite: obj.depthWrite,
        doubleSided: obj.doubleSided,
        visible: visible,
        atlasKey: atlasKey,
      };
      if (Object.isExtensible(owner)) owner._rigidBatchKeyCache = record;
      else sceneRigidBatchKeyCache.set(owner, record);
    }
    return key;
  }

  function scenePBRHDRIBLTextureMinimum(detail: any) { return detail ? 17 : 16; }
  function scenePBRHDRIBLAvailable(gl: any, detail = false) {
    var maxUnits = 0;
    try {
      maxUnits = gl && typeof gl.getParameter === "function"
        ? Math.floor(sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0))
        : 0;
    } catch (_error) {
      maxUnits = 0;
    }
    return maxUnits >= scenePBRHDRIBLTextureMinimum(detail);
  }

  function scenePBRHDRIBLTextureMinimumWithLobes(detail: any = false, lobeMaps: any = false) {
    return scenePBRHDRIBLTextureMinimum(detail) + (lobeMaps ? 1 : 0);
  }

  function scenePBRFragmentSourceForContext(gl: any, source: any) {
    const raw = String(source || SCENE_PBR_FRAGMENT_SOURCE);
    const hasDetail = raw.includes("u_detailAtlas");
    const hasLobes = raw.includes("#define GOSX_PBR_LOBE_MAPS 1");
    const hdrOK = scenePBRHDRIBLAvailable(gl, hasDetail) && (!hasLobes || scenePBRMaxTextureUnits(gl) >= scenePBRHDRIBLTextureMinimumWithLobes(hasDetail, true));
    return (typeof sceneWebGLAreaLightSource === "function" ? sceneWebGLAreaLightSource : (_gl: any, s: string) => s)(gl, raw.replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL " + (hdrOK ? "1" : "0")));
  }

  function sceneWebGLClusteredPBRFragment(source: any) {
    if (typeof gosxWebGLClusteredLightingGLSL !== "function") return "";
    var fragment = gosxWebGLClusteredLightingGLSL(String(source || "").replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL 2")); // frees two units for the light data
    const loop = /for ?\(int i ?= ?0; ?i ?< ?8; ?i\+\+\) ?\{\n[ \t]*if ?\(i ?>= ?u_lightCount\) ?break;/; // bundling drops spaces
    const clusteredLoop = "int clusterId = sceneClusterId(ivec3(0));\n    for (int clusterOrdinal = 0; clusterOrdinal < sceneClusterLightCount(clusterId); clusterOrdinal++) {\n        int i = sceneClusterLightIndex(clusterId, clusterOrdinal);\n        if (i < 0) continue;";
    if (!loop.test(fragment)) return "";
    fragment = fragment.replace(loop, clusteredLoop)
      .replaceAll("u_lightTypes[i]", "int(sceneLightDirectionType(i).w + 0.5)")
      .replaceAll("u_lightColors[i]", "sceneLightColorIntensity(i).rgb")
      .replaceAll("u_lightIntensities[i]", "sceneLightColorIntensity(i).a")
      .replaceAll("u_lightPositions[i]", "sceneLightPositionRange(i).xyz")
      .replaceAll("u_lightDirections[i]", "sceneLightDirectionType(i).xyz")
      .replaceAll("u_lightRanges[i]", "sceneLightPositionRange(i).w")
      .replaceAll("u_lightDecays[i]", "sceneLightShadowParams(i).z")
      .replaceAll("u_lightAngles[i]", "sceneLightShadowParams(i).x")
      .replaceAll("u_lightPenumbras[i]", "sceneLightShadowParams(i).y");
    return fragment;
  }

  function sceneWebGLSelectClusterLights(gl: any, lights: any, environment: any = null) {
    if (!Array.isArray(lights) || lights.length <= 8 || environment?.ibl || typeof gosxSelectWebGLLightingMode !== "function") return null;
    if (lights.some(function(light: any) { const kind = String(light && light.kind || "point").toLowerCase(); return !["point", "spot", "directional"].includes(kind); })) return null;
    const selection = gosxSelectWebGLLightingMode(lights, { gl });
    if (selection.mode !== "clustered") return null;
    const maxTextureSize = gl && typeof gl.getParameter === "function" ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0;
    const maxFragmentUnits = gl && typeof gl.getParameter === "function" ? gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) : 0;
    return selection.lights.length <= maxTextureSize && maxFragmentUnits >= 16 ? selection : null;
  }

  function sceneWebGLPackClusterLights(lights: any, physical: boolean) {
    const count = lights.length, lightData = new Float32Array(count * 16);
    const colorCache: any = {};
    for (let i = 0; i < count; i++) {
      const light = lights[i] || {}, base = i * 16, kind = String(light.kind || "point").toLowerCase();
      const type = kind === "directional" ? 1 : kind === "spot" ? 3 : 2;
      const color = scenePBRLightColor(colorCache, light && light.color, [1, 1, 1, 1], physical);
      lightData.set([sceneNumber(light.x, 0), sceneNumber(light.y, 0), sceneNumber(light.z, 0), sceneNumber(light.range, 0)], base);
      lightData.set([color[0], color[1], color[2], sceneNumber(light.intensity, 1)], base + 4);
      lightData.set([sceneNumber(light.directionX, 0), sceneNumber(light.directionY, -1), sceneNumber(light.directionZ, 0), type], base + 8);
      lightData.set([sceneNumber(light.angle, 0), sceneNumber(light.penumbra, 0), sceneNumber(light.decay, 2), i], base + 12);
    }
    const clusterData = new Float32Array((1 + Math.ceil(count / 4)) * 4);
    clusterData[1] = count;
    for (let i = 0; i < count; i++) clusterData[4 + i] = i;
    return { lightData, clusterData, lightCount: count, clusterHeight: 1 + Math.ceil(count / 4) };
  }

  function sceneWebGLBindClusterLights(gl: any, uniforms: any, resources: any, lights: any, environment: any) {
    const physical = String(environment && environment.lightModel || "").trim().toLowerCase() === "physical";
    const packed = sceneWebGLPackClusterLights(lights, physical);
    const lightTexture = resources.clusterLightTexture || (resources.clusterLightTexture = gl.createTexture());
    const clusterTexture = resources.clusterDataTexture || (resources.clusterDataTexture = gl.createTexture());
    const free = scenePBRTextureLayoutForFrame([], [], null, null).ibl, units = [free.irradiance, free.radiance]; // no image lighting here
    gl.activeTexture(gl.TEXTURE0 + units[0]);
    gl.bindTexture(gl.TEXTURE_2D, lightTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 4, packed.lightCount, 0, gl.RGBA, gl.FLOAT, packed.lightData);
    gl.activeTexture(gl.TEXTURE0 + units[1]);
    gl.bindTexture(gl.TEXTURE_2D, clusterTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, packed.clusterHeight, 0, gl.RGBA, gl.FLOAT, packed.clusterData);
    gl.uniform1i(uniforms.clusterLightData, units[0]);
    gl.uniform1i(uniforms.clusterData, units[1]);
    gl.uniform3i(uniforms.clusterGrid, 1, 1, 1);
    gl.activeTexture(gl.TEXTURE0);
  }

  // Compile PBR vertex + fragment shaders and return a program object with
  // cached uniform locations. Returns null on compile/link failure so the
  // caller can fall back to the legacy renderer.
  function createScenePBRProgram(gl: any, detail = false, variant: any = null, lobeMaps = false, lightingMode: any = null) {
    const warmed = detail || variant || lobeMaps || lightingMode ? null : scenePBRTakeInitialProgram(gl, "base");
    if (warmed === false) return null;
    if (warmed) return scenePBRFinalizeBaseProgram(gl, warmed);
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE;
    const contextFragment = scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag);
    const fragment = lightingMode === "clustered" ? sceneWebGLClusteredPBRFragment(contextFragment) : contextFragment;
    if (!fragment) return null;
    const compiled = scenePBRBuildProgram(gl, variant ? variant.vertex(SCENE_PBR_VERTEX_SOURCE) : SCENE_PBR_VERTEX_SOURCE, fragment, "PBR shader");
    if (!compiled) return null;
    return scenePBRFinalizeBaseProgram(gl, compiled, lightingMode === "clustered");
  }

  function scenePBRFinalizeBaseProgram(gl: any, linked: any, clustered = false) {
    return scenePBRDeferredProgramInfo(gl, linked.program, function() {
      // Cache locations only after KHR_parallel_shader_compile reports the
      // program complete. Location queries are allowed to synchronize an
      // unfinished link just like LINK_STATUS, so moving only the status check
      // would merely move the cold-frame stall.
      const attributes = scenePBRAttributeLocations(gl, linked.program, "position normal uv tangent");

      // Cache uniform locations.
      const uniforms = scenePBRCacheBaseUniforms(gl, linked.program);
      if (clustered) {
        uniforms.clusterLightData = gl.getUniformLocation(linked.program, "u_sceneLightData");
        uniforms.clusterData = gl.getUniformLocation(linked.program, "u_sceneClusterData");
        uniforms.clusterGrid = gl.getUniformLocation(linked.program, "u_sceneClusterGrid");
        uniforms._clusteredLighting = true;
      }

      return {
        program: linked.program,
        vertexShader: linked.vertexShader,
        fragmentShader: linked.fragmentShader,
        attributes: attributes,
        uniforms: uniforms,
        initialProgramOwner: linked.initialProgramOwner || null,
      };
    }, linked);
  }

  function sceneSelenaMaterialLayout(material: any) {
    var layout = material && material.shaderLayout;
    if (!layout || typeof layout !== "object") return null;
    if (!layout.uniformBlock || typeof layout.uniformBlock !== "object") return null;
    if (!Array.isArray(layout.uniformBlock.fields)) return null;
    return layout;
  }

  function sceneSelenaIsMaterial(material: any) {
    return Boolean(
      material &&
      material.shaderBackend === "selena" &&
      sceneSelenaMaterialLayout(material) &&
      typeof material.customVertex === "string" &&
      material.customVertex.trim() &&
      typeof material.customFragment === "string" &&
      material.customFragment.trim()
    );
  }

  function sceneSelenaFloatCount(type: any) { return ({ float: 1, vec2: 2, vec3: 3, vec4: 4, mat3: 9, mat4: 16 } as any)[String(type || "")] || 1; }
// webgpu.ts carries an identical copy of this helper; each renderer backend chunk loads on its own, so this file must not depend on the other for a small pure function
  function sceneWebGLSelenaAttributeComponents(type: any) { return ({ float: 1, vec2: 2, vec3: 3, vec4: 4 } as any)[String(type || "")] || 0; }

  function sceneSelenaUniformDefault(layout: any, name: any) {
    var defaults = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.defaults)
      ? layout.uniformBlock.defaults
      : [];
    for (var i = 0; i < defaults.length; i++) {
      if (defaults[i] && defaults[i].name === name) {
        return defaults[i].values;
      }
    }
    return undefined;
  }

  // Upload one resolved Selena uniform value by its DECLARED type (not by the
  // JS shape of the value): a `vec3` param given a bare number must still go
  // out as a vec3. Shared by the mesh path (uploadSelenaUniforms) and the
  // custom post path (createScenePostProcessor.applyCustomPost) so the two
  // cannot drift apart again — WebGL customPost previously carried its own
  // shape-driven copy that skipped reserved uniforms entirely.
  function sceneSelenaUploadScalar(value: any) {
    if (Array.isArray(value) || (value && typeof value.length === "number")) {
      return sceneNumber(value[0], 0);
    }
    return sceneNumber(value, 0);
  }

  function sceneSelenaUploadUniformArray(gl: any, loc: any, type: any, value: any, count: number) {
    sceneWebGLSelenaUploadUniformArrayImpl(gl, loc, type, value, count);
  }

  function sceneSelenaUploadUniform(gl: any, loc: any, type: any, value: any, count: number = 0) {
    // count > 1: flat array value; declared type drives upload (see helpers below line 9850).
    if (count > 1) { sceneSelenaUploadUniformArray(gl, loc, type, value, count); return; }
    const t: string = String(type || ""), n = (i: number) => sceneNumber(value && value[i], 0);
    if (t === "int" || t === "bool") return sceneWebGLSelenaUploadIntScalar(gl, loc, t, value);
    if (t === "uint") return sceneWebGLSelenaUploadUintScalar(gl, loc, value);
    if ((t === "vec3" || t === "vec4") && (typeof value === "string" || (Array.isArray(value) && typeof value[0] === "string"))) return sceneWebGLSelenaUploadHexColor(gl, loc, t, typeof value === "string" ? value : value[0]);
    if (t === "mat4") return gl.uniformMatrix4fv(loc, false, value);
    if (t === "mat3") return gl.uniformMatrix3fv(loc, false, value);
    if (t === "vec4") return gl.uniform4f(loc, n(0), n(1), n(2), n(3));
    if (t === "vec3") return gl.uniform3f(loc, n(0), n(1), n(2));
    if (t === "vec2") return gl.uniform2f(loc, n(0), n(1));
    gl.uniform1f(loc, sceneSelenaUploadScalar(value));
  }

  // Degraded resolver used only when a post processor is built without the
  // renderer's resolver injected. It applies author values and compiled
  // layout defaults, but it CANNOT supply live reserved uniforms such as
  // time, because the per-frame clock lives in the renderer closure.
  function selenaPostFallbackUniformValue(material: any, layout: any, field: any) {
    var name = field && field.name;
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && Object.prototype.hasOwnProperty.call(values, name)) {
      return values[name];
    }
    var def = sceneSelenaUniformDefault(layout, name);
    if (def !== undefined) return def;
    var count = sceneSelenaFloatCount(field && field.type);
    if (count === 16) return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    if (count === 9) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return 0;
  }

  function sceneSelenaTextureURL(material: any, texture: any, index: any) {
    var name = texture && texture.name;
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && name && typeof values[name] === "string" && values[name].trim()) {
      return values[name].trim().startsWith("gosx:") ? "" : values[name].trim();
    }
    // A texture map entry under the name binds the param too.
    const own = (material && name && typeof material[name] === "string" && material[name].trim()) || material?.textureDescriptors?.data?.[name]?.uri;
    if (own) return own.trim();
    if (index === 0 && material && typeof material.texture === "string" && material.texture.trim()) {
      return material.texture.trim();
    }
    return "";
  }

  function sceneSelenaTextureDescriptors(layout: any) {
    return layout && Array.isArray(layout.textures) ? layout.textures : [];
  }

  function sceneSelenaUniformLocations(gl: any, program: any, layout: any) {
    var fields = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)
      ? layout.uniformBlock.fields
      : [];
    var uniforms: any = {};
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || typeof field.name !== "string") continue;
      uniforms[field.name] = gl.getUniformLocation(program, field.name);
    }
    return scenePBRTagUBOs(gl, program, uniforms);
  }

  // Augment a Selena mesh material's compiled vertex GLSL so it can drive a
  // GPU-skinned draw (rigged glTF fighters). Selena's default (no vertex())
  // mesh materials emit `gl_Position = mvp * vec4(position, 1.0)` with `mvp`
  // already model-free (view*proj) and `normalMatrix` hardcoded to identity —
  // the established convention is that `position`/`normal` arrive PRE-BAKED
  // to world space (see appendSceneMeshObjectToBundle's CPU bake loop for
  // static meshes in 10-runtime-scene-core.js). Skinned objects skip that
  // CPU bake (object.skin branch) and hand the raw bind-pose attributes
  // straight through instead, so a Selena material bound as-is on a skinned
  // draw would render the frozen bind pose with no model placement at all.
  //
  // This rewrites the attribute declarations for `position`/`normal` to
  // `a_position`/`a_normal` (raw, local-space) and injects a small preamble
  // at the top of main() that: (1) computes the per-vertex joint skin
  // matrix from a_joints/a_weights/u_jointMatrices exactly like
  // SCENE_PBR_SKINNED_VERTEX_SOURCE does, (2) applies u_modelMatrix, and
  // (3) rebinds `position`/`normal` as fresh locals holding the resulting
  // WORLD-SPACE values — satisfying the same "already world-space" contract
  // the rest of the compiled Selena body (and normalMatrix=identity) expect,
  // with zero changes to the generated body itself. Returns null when the
  // material doesn't declare a `position` attribute in the expected form
  // (the caller then leaves the skinned draw on the standard PBR fallback).
  function scenePBRSelenaSkinAugmentVertex(source: any) {
    if (typeof source !== "string" || !source) return null;
    var posMatch = /\b(attribute|in)\s+vec3\s+position\s*;/.exec(source);
    if (!posMatch) return null;
    var qualifier = posMatch[1];
    var out = source.replace(posMatch[0], qualifier + " vec3 a_position;");

    var hasNormal = false;
    var normMatch = /\b(attribute|in)\s+vec3\s+normal\s*;/.exec(out);
    if (normMatch) {
      hasNormal = true;
      out = out.replace(normMatch[0], normMatch[1] + " vec3 a_normal;");
    }

    var mainMarker = "void main() {";
    var mainIdx = out.indexOf(mainMarker);
    if (mainIdx < 0) return null;

    var extraDecls =
      "\n" + qualifier + " vec4 a_joints;" +
      "\n" + qualifier + " vec4 a_weights;" +
      "\nuniform mat4 u_modelMatrix;" +
      "\n" + (/#version\s+300\s+es/.test(source) ? SCENE_GLSL_JOINT_PALETTE : SCENE_GLSL_JOINT_PALETTE_LEGACY) +
      "\nuniform bool u_hasSkin;\n" + SCENE_GLSL_AFFINE_NORMAL + "\n";
    out = out.slice(0, mainIdx) + extraDecls + out.slice(mainIdx);

    mainIdx = out.indexOf(mainMarker);
    var bodyStart = mainIdx + mainMarker.length;
    var skinBlock =
      "\n  mat4 selenaSkinMatrix = u_hasSkin ? (" +
      "\n      a_weights.x * gosxJointMatrix(int(a_joints.x)) +" +
      "\n      a_weights.y * gosxJointMatrix(int(a_joints.y)) +" +
      "\n      a_weights.z * gosxJointMatrix(int(a_joints.z)) +" +
      "\n      a_weights.w * gosxJointMatrix(int(a_joints.w))" +
      "\n  ) : mat4(1.0);" +
      "\n  vec4 selenaSkinWorldPos4 = u_modelMatrix * (selenaSkinMatrix * vec4(a_position, 1.0));" +
      "\n  vec3 position = selenaSkinWorldPos4.xyz;";
    if (hasNormal) {
      skinBlock += "\n  vec3 normal = gosxAffineNormal(mat3(u_modelMatrix * selenaSkinMatrix), a_normal).xyz;";
    }
    out = out.slice(0, bodyStart) + skinBlock + out.slice(bodyStart);
    return { source: out, hasNormal: hasNormal };
  }

  // Fixed Selena vertex-layout built-ins that never participate in the
  // custom-stream record (their binding is owned by the builtin path).
  var SCENE_WEBGL_RESERVED_ATTRIBUTES = "position positions normal normals uv uvs uv1 tangent tangents index indices skin skinIndex joints weights".split(" ");

  // sceneSelenaDiscardProgram releases a compiled Selena program whose
  // attribute descriptor failed validation, so a failed compile path never
  // leaks GPU programs across repeated material rejections.
  function sceneSelenaDiscardProgram(gl: any, info: any) {
    if (!info) return;
    if (info.program) gl.deleteProgram(info.program);
    if (info.vertexShader) gl.deleteShader(info.vertexShader);
    if (info.fragmentShader) gl.deleteShader(info.fragmentShader);
  }

  function createSceneSelenaProgram(gl: any, material: any, skinned: any, selective = false) {
    var layout = sceneSelenaMaterialLayout(material);
    if (!layout || (layout.requires && layout.requires.glVertexTextureUnits > sceneCachedGLParameter(gl, gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS))) return null; // device has too few vertex texture units
    var vertexSource = sceneWebGLNormalizeCustomShaderSource(material.customVertex);
    var fragmentSource = sceneWebGLNormalizeCustomShaderSource(selective ? material.specularFragmentGLSL : material.customFragment);
    var skinInfo: any = null;
    if (skinned) {
      skinInfo = scenePBRSelenaSkinAugmentVertex(vertexSource);
      if (!skinInfo) return null;
      vertexSource = skinInfo.source;
    } if (material.shadowVertex) vertexSource = material.shadowVertex(vertexSource);
    return scenePBRCreateShaderProgram(gl, vertexSource, fragmentSource, skinned ? "Selena shader (skinned)" : "Selena shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var attrs: any = {};
      var layoutAttrs = Array.isArray(layout.attributes) ? layout.attributes : [];
      var result: any = {
        program: program,
        vertexShader: vertexShader,
        fragmentShader: fragmentShader,
        attributes: attrs,
        uniforms: sceneSelenaUniformLocations(gl, program, layout),
        layout: layout,
        skinned: Boolean(skinned),
        // Validated Selena custom descriptors as one compact ordered flat
        // array: [name, compiledLocation, componentWidth, ...].
        customAttributes: [],
      };
      var seenCustomLocations: any = {};
      for (var i = 0; i < layoutAttrs.length; i++) {
        var attr = layoutAttrs[i] || {};
        var attrName = attr.name;
        // Reserved built-in layout entries are part of the fixed Selena vertex
        // layout; their binding is owned by the builtin path, so they are
        // excluded from the custom-stream record.
        var isReserved = SCENE_WEBGL_RESERVED_ATTRIBUTES.indexOf(attrName) >= 0;
        if (typeof attrName !== "string") {
          sceneSelenaDiscardProgram(gl, result);
          return null;
        }
        var glName = attrName;
        if (skinned && attrName === "position") glName = "a_position";
        else if (skinned && attrName === "normal" && skinInfo.hasNormal) glName = "a_normal";
        var size = sceneWebGLSelenaAttributeComponents(attr.type);
        var loc = gl.getAttribLocation(program, glName);
        attrs[attrName] = { loc: loc, size: size };
        if (!isReserved && (size < 1 || loc < 0 || seenCustomLocations[loc])) {
          // Fail closed unless the descriptor has a known tuple width and the
          // vertex shader exposes it at a unique compiled location; anything else
          // discards the program so the object takes the journaled builtin-PBR
          // fallback.
          sceneSelenaDiscardProgram(gl, result);
          return null;
        }
        seenCustomLocations[loc] = true;
        if (!isReserved) result.customAttributes.push(attrName, loc, size);
      }
      if (skinned) {
        result.skinUniforms = Object.assign(scenePBRUniformLocations(gl, program, "modelMatrix jointTexture jointTexCount hasSkin"), {
          jointMatrices: gl.getUniformLocation(program, "u_jointMatrices[0]"),
        });
        result.skinAttributes = scenePBRProgramLocations(gl, program, "joints weights", true);
      }
      return result;
    });
  }

  function createScenePBRCustomProgram(gl: any, material: any) {
    const vertexSource = scenePBRBuildCustomVertexSource(material);
    const detail = Boolean(material?.detail), fragmentSource = scenePBRFragmentSourceForContext(gl, sceneWebGLSelenaSurfaceExtras(scenePBRBuildCustomFragmentSource(material), detail, material));
    return scenePBRCreateProgramInfo(gl, vertexSource, fragmentSource, "Custom PBR shader", function(program: any) {
      const attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent");
      const uniforms = scenePBRCacheBaseUniforms(gl, program);
      uniforms.customUniforms = scenePBRCustomUniformLocations(gl, program, material && material.customUniforms);
      return {
        attributes: attributes,
        uniforms: detail ? Object.assign(uniforms, { detail: gl.getUniformLocation(program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(program, "u_detailAtlas") }) : uniforms,
      };
    });
  }

  // Compile the skinned PBR vertex shader with the same PBR fragment shader.
  // Returns a program object with cached attribute/uniform locations including
  // the joint matrix array and skin flag, or null on failure.
  function createScenePBRSkinnedProgram(gl: any, detail = false, variant: any = null) {
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE;
    return scenePBRCreateProgramInfo(gl, variant ? variant.vertex(SCENE_PBR_SKINNED_VERTEX_SOURCE) : SCENE_PBR_SKINNED_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, baseFrag), "Skinned PBR shader", function(program: any) {
      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights");
      var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, program), scenePBRUniformLocations(gl, program, "hasSkin jointTexture jointTexCount"), {
        jointMatrices: gl.getUniformLocation(program, "u_jointMatrices[0]"),
      });
      return { attributes, uniforms };
    });
  }

  // Compile the points vertex + fragment shaders and return a program object
  // with cached attribute/uniform locations, or null on failure.
  function createScenePointsProgram(gl: any) {
    return scenePBRCreateShaderProgram(gl, SCENE_POINTS_VERTEX_SOURCE, SCENE_POINTS_FRAGMENT_SOURCE, "Points shader", function(program: any, vertexShader: any, fragmentShader: any) {
      return scenePointsProgramInfo(gl, program, vertexShader, fragmentShader);
    });
  }

  function scenePointsProgramInfo(gl: WebGL2RenderingContext, program: WebGLProgram, vertexShader: WebGLShader, fragmentShader: WebGLShader) {

    var attributes = scenePBRProgramLocations(gl, program, "position size color", true);

    var uniforms = scenePBRUniformLocations(gl, program, "viewMatrix projectionMatrix modelMatrix defaultSize defaultColor hasPerVertexColor hasPerVertexSize sizeAttenuation pointStyle viewportHeight minPixelSize maxPixelSize opacity hasFog fogDensity fogColor");

    return {
      program: program,
      vertexShader: vertexShader,
      fragmentShader: fragmentShader,
      attributes: attributes,
      uniforms: uniforms,
    };
  }

  // Compile the instanced PBR vertex shader with the shared PBR fragment shader.
  // Returns a program object with cached attribute/uniform locations, or null.
  function createScenePBRInstancedProgram(gl: any, crowd = false, detail = false, lobeMaps = false) {
    var warmed = crowd && !detail && !lobeMaps ? scenePBRTakeInitialProgram(gl, "crowd") : null;
    if (warmed === false) return null;
    if (warmed) return scenePBRFinalizeInstancedProgram(gl, warmed, true);
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    const frag = scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag);
    return scenePBRCreateShaderProgram(gl, crowd ? SCENE_PBR_CROWD_VERTEX_SOURCE : SCENE_PBR_INSTANCED_VERTEX_SOURCE, frag, "Instanced PBR shader", (program: any, vertexShader: any, fragmentShader: any) =>
      scenePBRFinalizeInstancedProgram(gl, { program, vertexShader, fragmentShader }, crowd));
  }

  function scenePBRFinalizeInstancedProgram(gl: any, linked: any, crowd: any) {
    var g = (n: string) => gl.getAttribLocation(linked.program, n);
    var attributes = { ...scenePBRProgramLocations(gl, linked.program, "position normal uv tangent instanceMatrix", true), joints: crowd ? g("a_joints") : -1, weights: crowd ? g("a_weights") : -1, pose: crowd ? g("a_pose") : -1, instanceColor: g("a_instanceColor") };
    var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, linked.program), crowd ? scenePBRUniformLocations(gl, linked.program, "crowdAtlas crowdParent crowdCut") : { crowdAtlas: null, crowdParent: null, crowdCut: null }, { hasInstanceColor: gl.getUniformLocation(linked.program, "u_hasInstanceColor") });
    return { program: linked.program, vertexShader: linked.vertexShader, fragmentShader: linked.fragmentShader, attributes, uniforms };
  }

  // Crowd-motion shaders join the shared parallel queue on first use.
  //
  function createScenePBRCrowdMotionProgram(gl: any, detail = false, lobeMaps = false) {
    const baseFrag = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    const frag = scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(baseFrag, lobeMaps) : baseFrag);
    return scenePBRCreateProgramInfo(gl, SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE, frag, "Crowd motion PBR shader", function(program: any) {
      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights motionPrevPos motionPrevRot motionPrevScale tPrev motionNextPos motionNextRot motionNextScale tNext animState instanceColor");
      var uniforms = Object.assign(scenePBRCacheBaseUniforms(gl, program), scenePBRUniformLocations(gl, program, "hasInstanceColor crowdAtlas crowdClipTable now motionExtrapolationSeconds crowdParent crowdCut"));
      return { attributes, uniforms };
    });
  }

  // Initial WebGL2 programs are submitted together while model assets are
  // already hydrating. KHR_parallel_shader_compile lets the driver work
  // without a synchronous LINK_STATUS fence on the main thread. The existing
  // factories consume these records after completion, preserving their
  // renderer and disposal contracts. Browsers without the extension keep
  // the synchronous path.
  const scenePBRInitialPrograms = new WeakMap();

  function scenePBRCreateShaderProgram(gl: any, vertex: string, fragment: string, label: string, initialize: any) {
    const vertexShader = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertex);
    if (!vertexShader) return null;
    const fragmentShader = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fragment);
    if (!fragmentShader) { gl.deleteShader(vertexShader); return null; }
    const program = scenePBRLinkProgram(gl, vertexShader, fragmentShader, label);
    if (!program) return null;
    return scenePBRDeferredProgramInfo(gl, program, function() {
      return initialize(program, vertexShader, fragmentShader);
    }, { vertexShader, fragmentShader });
  }

  // Joint palette texture shared by every skinned draw on this context.
  // Rigs above SCENE_UNIFORM_SKIN_JOINTS joints upload their matrices here
  // (4 RGBA32F texels per matrix on one row) instead of the uniform array.
  var sceneJointPalettes = new WeakMap(); if (typeof window !== "undefined") { window.__gosx_scene3d_asset_ext = window.__gosx_scene3d_asset_ext || {}; window.__gosx_scene3d_asset_ext.uv1 = window.__gosx_scene3d_asset_ext.uv1 || {}; }
  function sceneUploadJointPalette(gl: any, locs: any, matrices: any, jointCount: any) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (!locs.jointTexture || !locs.jointTexCount) return false;
    if (jointCount > SCENE_MAX_SKIN_JOINTS) {
      if (!jointPalette || !jointPalette.warned) {
        jointPalette = jointPalette || { texture: null, width: 0, unit: 0, warned: false };
        sceneJointPalettes.set(gl, jointPalette);
        jointPalette.warned = true;
        console.warn("[gosx] skin>" + SCENE_MAX_SKIN_JOINTS + " joints (" + jointCount + ")");
      }
      jointCount = SCENE_MAX_SKIN_JOINTS;
    }
    var width = jointCount * 4;
    if (!jointPalette) { jointPalette = { texture: null, width: 0, unit: 0, warned: false }; sceneJointPalettes.set(gl, jointPalette); }
    var unit = jointPalette.maxUnit !== undefined ? jointPalette.maxUnit : (jointPalette.maxUnit = Math.floor(sceneNumber(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), 0)) - 1);
    var fragmentUnits = jointPalette.fragUnits !== undefined ? jointPalette.fragUnits : (jointPalette.fragUnits = Math.floor(sceneNumber(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), 0)));
    if (unit < fragmentUnits || unit < 1 || width > (jointPalette.maxTexSize !== undefined ? jointPalette.maxTexSize : (jointPalette.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)))) return false;
    var previousActive = gl.TEXTURE0;
    var previousFlip = false;
    gl.activeTexture(gl.TEXTURE0 + unit);
    try {
      if (!jointPalette.texture) {
        jointPalette.texture = gl.createTexture();
        if (!jointPalette.texture) return false;
        gl.bindTexture(gl.TEXTURE_2D, jointPalette.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, jointPalette.texture);
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      var data = matrices.length === jointCount * 16 ? matrices : matrices.subarray(0, jointCount * 16);
      if (jointPalette.width < width) {
        // Grow to the largest palette seen; smaller rigs reuse the texture.
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, 1, 0, gl.RGBA, gl.FLOAT, data);
        jointPalette.width = width;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, 1, gl.RGBA, gl.FLOAT, data);
      }
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, Boolean(previousFlip));
      gl.activeTexture(previousActive);
    }
    gl.uniform1i(locs.jointTexture, unit);
    gl.uniform1i(locs.jointTexCount, jointCount);
    return true;
  }

  function sceneDisposeJointPalette(gl: any) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (jointPalette && jointPalette.texture) gl.deleteTexture(jointPalette.texture);
    sceneJointPalettes.delete(gl);
  }

  // locs carries the program's cached skin uniform locations:
  // jointMatrices (array), jointTexture and jointTexCount.
  function sceneUploadSkinJoints(gl: any, locs: any, skin: any) {
    var matrices = skin && skin.jointMatrices;
    var location = locs && locs.jointMatrices;
    var total = matrices ? Math.floor(matrices.length / 16) : 0;
    if (!location || !total) return;
    if (total > SCENE_UNIFORM_SKIN_JOINTS && sceneUploadJointPalette(gl, locs, matrices, total)) return;
    if (locs.jointTexCount) gl.uniform1i(locs.jointTexCount, 0);
    var length = Math.min(total, SCENE_UNIFORM_SKIN_JOINTS) * 16;
    var upload = matrices;
    if (matrices.length !== length) {
      var views = skin._jointMatrixUploadViews || (skin._jointMatrixUploadViews = Object.create(null));
      var cached = views[length];
      if (!cached || cached.source !== matrices) cached = views[length] = { source: matrices, view: matrices.subarray(0, length) };
      upload = cached.view;
    }
    gl.uniformMatrix4fv(location, false, upload);
  }

  function scenePBRAttributeLocations(gl: any, program: any, names: string) { return scenePBRProgramLocations(gl, program, names, true); }
  function scenePBRUniformLocations(gl: any, program: any, specs: string) { return scenePBRProgramLocations(gl, program, specs); }

  function scenePBRSubmitInitialProgram(gl: any, vertexSource: any, fragmentSource: any, label: any) {
    let vertexShader = null;
    let fragmentShader = null;
    let program = null;
    try {
      vertexShader = gl.createShader(gl.VERTEX_SHADER);
      fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
      if (!vertexShader || !fragmentShader) throw new Error("shader allocation failed");
      gl.shaderSource(vertexShader, vertexSource);
      const screen = (globalThis as any).__gosx_scene3d_screen_fx_api;
      gl.shaderSource(fragmentShader, screen?.source(fragmentSource) ?? fragmentSource);
      gl.compileShader(vertexShader);
      gl.compileShader(fragmentShader);
      program = gl.createProgram();
      if (!program) throw new Error("program allocation failed");
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      screen?.track(gl, program);
      return { program, vertexShader, fragmentShader, label, disposed: false, screen };
    } catch (_error) {
      if (program) gl.deleteProgram(program);
      if (vertexShader) gl.deleteShader(vertexShader);
      if (fragmentShader) gl.deleteShader(fragmentShader);
      return null;
    }
  }

  function scenePBRDisposeInitialProgram(gl: any, record: any) {
    if (!record || record.disposed) return;
    record.disposed = true;
    try { gl.deleteProgram(record.program); } catch (_error) {}
    try { gl.deleteShader(record.vertexShader); } catch (_error) {}
    try { gl.deleteShader(record.fragmentShader); } catch (_error) {}
  }

  function scenePBRValidateInitialProgram(gl: any, record: any) {
    if (!record || record.disposed) return false;
    try {
      if (gl.getProgramParameter(record.program, gl.LINK_STATUS)) return true;
      const vertexOK = gl.getShaderParameter(record.vertexShader, gl.COMPILE_STATUS);
      const fragmentOK = gl.getShaderParameter(record.fragmentShader, gl.COMPILE_STATUS);
      console.warn("[gosx] " + record.label + " link fail:", gl.getProgramInfoLog(record.program));
      if (!vertexOK) console.warn("[gosx] PBR VS compile fail:", gl.getShaderInfoLog(record.vertexShader));
      if (!fragmentOK) console.warn("[gosx] PBR FS compile fail:", gl.getShaderInfoLog(record.fragmentShader));
    } catch (_error) {
      // Context loss and driver exceptions are handled like a failed link. The
      // established synchronous factory will retry on a current context.
    }
    scenePBRDisposeInitialProgram(gl, record);
    return false;
  }

  function scenePBRInitialOwnerCurrent(gl: any, state: any) {
    try { return state.isCurrent() && !(typeof gl.isContextLost === "function" && gl.isContextLost()); }
    catch (_error) { return false; }
  }

  function scenePBRTakeInitialProgram(gl: any, key: any) {
    const state = scenePBRInitialPrograms.get(gl);
    if (!state || state.status !== "ready" || !state[key]) return null;
    if (!scenePBRInitialOwnerCurrent(gl, state)) {
      discardScenePBRInitialPrograms(gl, state);
      return false;
    }
    const record = state[key];
    state[key] = null;
    if (!state.base && !state.crowd) scenePBRInitialPrograms.delete(gl);
    // screen-fx.ts arrived after this program was built: build one with its outputs.
    if (record.screen !== (globalThis as any).__gosx_scene3d_screen_fx_api) { scenePBRDisposeInitialProgram(gl, record); return null; }
    return record;
  }

  function scenePBRInitialProgramOwner(gl: any) {
    const state = scenePBRInitialPrograms.get(gl);
    return state && state.status === "ready" ? state : null;
  }

  function scenePBRRequestFrame(callback: FrameRequestCallback) {
    const motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
    if (motionScheduler && typeof motionScheduler.request === "function" && typeof motionScheduler.cancel === "function") {
      const id = motionScheduler.request(callback);
      return { cancel: function() { motionScheduler.cancel(id); } };
    }
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(callback);
      return { cancel: function() { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id); } };
    }
    return null;
  }

  function scenePBRClearInitialPoll(state: any) {
    if (!state) return;
    if (state.frame != null) state.frame.cancel();
    if (state.timer != null && typeof clearTimeout === "function") {
      clearTimeout(state.timer);
    }
    state.frame = null;
    state.timer = null;
  }

  function scenePBRFinishInitialPrograms(gl: any, state: any, value: any) {
    if (!state || state.settled) return;
    state.settled = true;
    scenePBRClearInitialPoll(state);
    if (!value) {
      if (scenePBRInitialPrograms.get(gl) === state) scenePBRInitialPrograms.delete(gl);
      scenePBRDisposeInitialProgram(gl, state.base); scenePBRDisposeInitialProgram(gl, state.crowd); state.base = state.crowd = null;
    }
    state.resolve(value ? state : null);
  }

  function discardScenePBRInitialPrograms(gl: any, expectedOwner?: any) {
    const state = scenePBRInitialPrograms.get(gl);
    // Omitted owner is the one intentional unconditional operation used when a
    // new preparation supersedes the current generation. A supplied null or
    // stale owner must never erase another renderer's newer preparation.
    if (!state || arguments.length > 1 && (!expectedOwner || state !== expectedOwner)) return;
    scenePBRInitialPrograms.delete(gl);
    if (state.status === "pending") {
      scenePBRFinishInitialPrograms(gl, state, false);
      return;
    }
    scenePBRClearInitialPoll(state);
    scenePBRDisposeInitialProgram(gl, state.base); scenePBRDisposeInitialProgram(gl, state.crowd); state.base = state.crowd = null;
  }

  function scenePBRDisposeInitialOwner(gl: any, owner: any) {
    if (!owner) return;
    discardScenePBRInitialPrograms(gl, owner);
    const records = Array.isArray(owner.records) ? owner.records : [];
    for (const record of records) scenePBRDisposeInitialProgram(gl, record);
    owner.records = [];
  }

  function prepareScenePBRInitialPrograms(gl: any, options: any) {
    let extension: any = null;
    try {
      extension = gl && typeof gl.getExtension === "function"
        ? gl.getExtension("KHR_parallel_shader_compile")
        : null;
    } catch (_error) {
      extension = null;
    }
    if (!extension || typeof extension.COMPLETION_STATUS_KHR !== "number") {
      return Promise.resolve(false);
    }
    const opts = options || {};
    const isCurrent = typeof opts.isCurrent === "function" ? opts.isCurrent : function() { return true; };
    // One preparation owns one context generation. Superseding it immediately
    // settles and releases both pending and completed-but-unconsumed records.
    discardScenePBRInitialPrograms(gl);
    let fragmentSource = "";
    try {
      fragmentSource = scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE);
    } catch (_error) {
      return Promise.resolve(false);
    }
    const base = scenePBRSubmitInitialProgram(
      gl,
      SCENE_PBR_VERTEX_SOURCE,
      fragmentSource,
      "PBR shader",
    );
    const crowd = opts.crowd === true
      ? scenePBRSubmitInitialProgram(
          gl,
          SCENE_PBR_CROWD_VERTEX_SOURCE,
          fragmentSource,
          "Crowd PBR shader",
        )
      : null;
    const records = [base, crowd].filter(Boolean);
    if (!base || opts.crowd === true && !crowd) {
      for (const record of records) scenePBRDisposeInitialProgram(gl, record);
      return Promise.resolve(false);
    }
    const startedAt = sceneWebGLNow();
    return new Promise(function(resolve) {
      const state: any = {
        status: "pending",
        base,
        crowd,
        isCurrent,
        frame: null,
        timer: null,
        settled: false,
        resolve,
      };
      state.records = records;
      (base as any).initialProgramOwner = state;
      if (crowd) (crowd as any).initialProgramOwner = state;
      scenePBRInitialPrograms.set(gl, state);
      function cancel() {
        scenePBRFinishInitialPrograms(gl, state, false);
      }
      function schedulePoll() {
        // Hidden documents may stop delivering animation frames. Keep a short
        // timeout sibling so owner cancellation and the bounded deadline still
        // release GL objects even when rendering is throttled.
        let fired = false;
        function run() {
          if (fired || state.settled) return;
          fired = true;
          scenePBRClearInitialPoll(state);
          poll();
        }
        state.frame = scenePBRRequestFrame(run);
        if (typeof setTimeout === "function") state.timer = setTimeout(run, 50);
        if (state.frame == null && state.timer == null) cancel();
      }
      function poll() {
        if (state.settled || scenePBRInitialPrograms.get(gl) !== state) return;
        if (!scenePBRInitialOwnerCurrent(gl, state)) {
          cancel();
          return;
        }
        const now = sceneWebGLNow();
        if (now - startedAt > 8000) {
          cancel();
          return;
        }
        try {
          for (const record of records) {
            if (!gl.getProgramParameter(record!.program, extension.COMPLETION_STATUS_KHR)) {
              schedulePoll();
              return;
            }
          }
        } catch (_error) {
          cancel();
          return;
        }
        const validBase = scenePBRValidateInitialProgram(gl, base);
        const validCrowd = crowd ? scenePBRValidateInitialProgram(gl, crowd) : false;
        if (!scenePBRInitialOwnerCurrent(gl, state) || !validBase || scenePBRInitialPrograms.get(gl) !== state) {
          cancel();
          return;
        }
        if (crowd && !validCrowd) state.crowd = null;
        state.status = "ready";
        scenePBRFinishInitialPrograms(gl, state, true);
      }
      poll();
    });
  }

  // Index keys by their source strings before encoding them. A frame may build
  // fresh material profiles, so material identity cannot guard this cache.
  // The weak owner is the renderer's program cache, not a global shader registry.
  var scenePBRAuthoredProgramKeys = new WeakMap();
  function scenePBRAuthoredProgramKey(programCache: any, vertex: any, fragment: any, layoutKey: string, skinned = false) {
    let vertices = scenePBRAuthoredProgramKeys.get(programCache);
    if (!vertices || programCache.size === 0) {
      vertices = new Map();
      scenePBRAuthoredProgramKeys.set(programCache, vertices);
    }
    let fragments = vertices.get(vertex);
    if (!fragments) vertices.set(vertex, fragments = new Map());
    let layouts = fragments.get(fragment);
    if (!layouts) fragments.set(fragment, layouts = new Map());
    const variant = skinned ? layoutKey + "::skinned" : layoutKey;
    let key = layouts.get(variant);
    if (key === undefined) {
      const sources = JSON.stringify([vertex, fragment]);
      key = sources.slice(0, -1) + "," + layoutKey + "]" + (skinned ? "::skinned" : "");
      layouts.set(variant, key);
    }
    return key;
  }

  function scenePBREnsureCustomProgram(gl: WebGL2RenderingContext, customProgramCache: any, material: any) {
    if (!scenePBRHasCustomHooks(material)) {
      return null;
    }
    // Programs depend on authored code and uniform declarations, not values.
    // Dynamic uniforms are uploaded for each draw without recompilation.
    const key = scenePBRAuthoredProgramKey(customProgramCache, material.customVertex || "", material.customFragment || "",
      JSON.stringify(scenePBRCustomUniformDeclarations(material.customUniforms)) + Boolean(material.detail) + (typeof sceneWebGLMaterialHasPBRLobeMaps === "function" && sceneWebGLMaterialHasPBRLobeMaps(material)));
    const cached = customProgramCache.get(key);
    if (cached) {
      return cached.failed || scenePBRProgramFailed(cached.program.program) ? null : cached.program;
    }
    const customProgram = createScenePBRCustomProgram(gl, material);
    customProgramCache.set(key, customProgram ? { program: customProgram } : { failed: true });
    // The console warning and the render-truth counter both live at the DRAW
    // site (drawPBRObjectList) rather than here. A cached failure returns
    // early on every later frame, so counting here would report the
    // substitution once and then read a healthy zero for the rest of the
    // session while the wrong material kept reaching the framebuffer.
    return customProgram;
  }

  function scenePBREnsureSelenaProgram(gl: WebGL2RenderingContext, selenaProgramCache: any, material: any, skinned: any, selective = false) {
    if (!sceneSelenaIsMaterial(material)) {
      return null;
    }
    // Match the WebGPU path: uniform values belong to per-draw bindings.
    // The material key includes values and would leak a program per frame.
    // Skinned draws compile a distinct program variant (augmented vertex
    // source — see scenePBRSelenaSkinAugmentVertex), so it's cached under
    // its own key: the same material can back both static and skinned
    // objects across a scene.
    const key = scenePBRAuthoredProgramKey(selenaProgramCache, material.customVertex || "",
      selective ? material.specularFragmentGLSL : material.customFragment || "",
      JSON.stringify(sceneSelenaMaterialLayout(material)), !!skinned);
    const cached = selenaProgramCache.get(key);
    if (cached) {
      return cached.failed || scenePBRProgramFailed(cached.program.program) ? null : cached.program;
    }
    const selenaProgram = createSceneSelenaProgram(gl, material, skinned, selective);
    selenaProgramCache.set(key, selenaProgram ? { program: selenaProgram } : { failed: true });
    // Reported at the draw site — see ensureCustomProgram's note.
    return selenaProgram;
  }

  type ScenePBRPreparationHooks = {
    [key: string]: any;
    textureCache: Map<any, any> | null;
    placeholder: WebGLTexture | null;
    postProcessor: any;
  };

  function scenePBRPreparationBundle(bundle: any, frameMeta: any, mount: any) {
    // The chain the frame will draw: screen transmission and lens glare add passes the scene does not list.
    const authored = bundle.postEffects || [], transmits = sceneTransmissionSettings(frameMeta, mount).screen && sceneTransmissionPresent(bundle);
    const effects = sceneWebGLScreenChain(sceneTransmissionEffects(authored, bundle.environment, transmits ? null : bundle), bundle.environment);
    return effects === authored ? bundle : Object.create(bundle, { postEffects: { value: effects } }); // every frame: do not copy the bundle
  }

  function scenePBRPrepareBundlePrograms(gl: WebGL2RenderingContext, bundle: any, hooks: any) {
    const materialsToPrepare = bundle.materials || [];
    for (const obj of bundle.meshObjects || []) {
      if (!obj) continue;
      const material = materialsToPrepare[obj.materialIndex] || null, skinned = objectIsSkinned(obj);
      const selena = hooks.ensureSelenaProgram(material, skinned);
      if (!selena) { hooks.ensureSelenaSurface?.(material, skinned); if (skinned) hooks.ensureSkinnedProgram(); else hooks.ensureCustomProgram(material); }
    }
    if ((bundle.instancedMeshes || []).length) { hooks.ensureInstancedProgram(); if (hooks.ensureSelenaSurface) for (const inst of bundle.instancedMeshes) if (inst && materialsToPrepare[inst.materialIndex]) hooks.ensureSelenaSurface(materialsToPrepare[inst.materialIndex], "instanced"); }
    for (const [i, entry] of (bundle.points || []).entries()) {
      const authored = hooks.ensurePointsAuthoredGLProgram(entry, entry.id || "points-" + i);
      if (!authored) hooks.ensurePointsProgram();
    }
    for (const [i, entry] of (bundle.computeParticles || []).entries()) {
      if (!entry || typeof entry !== "object") continue;
      const authored = hooks.ensurePointsAuthoredGLProgram({
        customVertex: entry.renderVertex,
        customFragment: entry.renderFragment,
      }, entry.id || "scene-compute-points-" + i);
      if (!authored) hooks.ensurePointsProgram();
    }
    if (bundle.environment && bundle.environment.sky && !hooks.skyResources.renderer) {
      hooks.skyResources.renderer = createSceneSkyWebGLRenderer(gl, hooks.textureCache, hooks.placeholder);
    }
    if (bundle.postEffects?.length || scenePBRPostCanvasAntialiasFallback.has(gl)) {
      if (!hooks.postProcessor) {
        hooks.postProcessor = sceneWebGLInitPostProcessor(gl, hooks, createScenePostProcessor);
        // A suppressed frame may draw FXAA, and the first one comes when the device is already over budget.
        if (scenePBRSuppressedFXAA(gl, true)) hooks.postProcessor.preparePrograms(scenePBRCanvasFXAAEffects);
      }
      if (bundle.postEffects?.length) hooks.postProcessor.preparePrograms(bundle.postEffects);
    }
  }

  function scenePBRPrepareBatchPrograms(gl: WebGL2RenderingContext, batches: any, programs: any) {
    for (const batch of batches.values()) {
      if (batch.motion) { programs.prepareCrowdMotionShaders(); continue; }
      if (batch.atlas) {
        if (!programs.crowdProgram) programs.crowdProgram = createScenePBRInstancedProgram(gl, true);
        if (!programs.crowdShadowProgram) programs.crowdShadowProgram = createSceneShadowProgram(gl, true, true);
        continue;
      }
      if (batch.count <= 1) continue;
      programs.ensureInstancedProgram();
      if (!programs.rigidShadowProgram && !programs.rigidShadowProgramFailed) programs.rigidShadowProgram = createSceneShadowProgram(gl, true, false);
    }
    return programs;
  }

  function scenePBRPreparePostPrograms(gl: WebGL2RenderingContext, effects: any, programs: any, customPostPrograms: any, reportFailure: any, blitProg: any) {
    for (const effect of effects || []) {
      switch (effect.kind) {
        case SCENE_POST_TONE_MAPPING: scenePBRGetPostProgram(gl, programs, "toneMapping", SCENE_POST_TONEMAPPING_SOURCE); break;
        case SCENE_POST_BLOOM:
          scenePBRGetPostProgram(gl, programs, "bloomBright", SCENE_POST_BLOOM_BRIGHT_SOURCE);
          scenePBRGetPostProgram(gl, programs, "bloomBlur", SCENE_POST_BLUR_SOURCE);
          scenePBRGetPostProgram(gl, programs, "bloomComposite", SCENE_POST_BLOOM_COMPOSITE_SOURCE); break;
        case SCENE_POST_VIGNETTE: scenePBRGetPostProgram(gl, programs, "vignette", SCENE_POST_VIGNETTE_SOURCE); break;
        case SCENE_POST_COLOR_GRADE: scenePBRGetPostProgram(gl, programs, "colorGrade", SCENE_POST_COLORGRADE_SOURCE); break;
        case SCENE_POST_SSAO: scenePBRGetPostProgram(gl, programs, "ssao", SCENE_POST_SSAO_SOURCE); break;
        case "sharpen": scenePBRGetPostProgram(gl, programs, "sharpen", sceneWebGLPostfxRCASSource()); break;
        case SCENE_POST_DOF: scenePBRGetPostProgram(gl, programs, "dof", sceneWebGLPostfxDOFSource()); break;
        case SCENE_POST_FXAA: scenePBRGetPostProgram(gl, programs, "fxaa", SCENE_POST_FXAA_SOURCE); break;
        case SCENE_POST_CUSTOM_POST: {
          const name = effect.name || "custom", vertex = typeof effect.vertexGLSL === "string" ? effect.vertexGLSL.trim() : "", fragment = typeof effect.fragmentGLSL === "string" ? effect.fragmentGLSL.trim() : "";
          const cacheKey = name + "\x00" + vertex + "\x00" + fragment;
          if (!(cacheKey in customPostPrograms) && vertex && fragment && !(customPostPrograms[cacheKey] = createSceneCustomPostProgram(gl, vertex, fragment))) reportFailure(cacheKey);
          break;
        }
      }
    }
    return effects?.length && !blitProg ? createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE) : blitProg;
  }

  function scenePBRGetPostProgram(gl: WebGL2RenderingContext, programs: any, name: any, fragmentSource: any) {
    if (programs[name]) return scenePBRUsableProgramInfo(programs[name]);
    const program = createScenePostProgram(gl, fragmentSource);
    if (program) programs[name] = program;
    return program;
  }

  function scenePBRUsableProgramInfo(info: any) {
    return info && !scenePBRProgramFailed(info.program) ? info : null;
  }

  function scenePBRFrameProgramsReady(gl: WebGL2RenderingContext, program: WebGLProgram) {
    return !scenePBRProgramsPending(gl) && scenePBRProgramReady(gl, program);
  }

  function scenePBRWaterDrawUnavailable(gl: WebGL2RenderingContext, disposed: boolean, pool: any, surface: any) {
    return disposed || scenePBRProgramsPending(gl) || !scenePBRProgramReady(gl, pool) || !scenePBRProgramReady(gl, surface);
  }

  function scenePBRPassReady(gl: WebGL2RenderingContext, pass: any) {
    return Boolean(pass && scenePBRProgramReady(gl, pass.program));
  }

  function scenePBRReportCustomPostFailure(name: string, failures: Record<string, boolean>, truth: any) {
    if (failures[name]) return;
    console.warn("[gosx] custom post pass '" + name + "' (WebGL2) compile/link failed; falling back to identity.");
    truth.record("post-compile-failed", "webgl customPost " + name);
    failures[name] = true;
  }

  function scenePBRCustomPostPassReady(gl: WebGL2RenderingContext, pass: any, name: string, reportFailure: (name: string) => void) {
    if (pass && scenePBRProgramFailed(pass.program)) reportFailure(name);
    return scenePBRPassReady(gl, pass);
  }

  function scenePBRShaderFailureReason(program: any, other?: any) { return scenePBRProgramFailed(program) || scenePBRProgramFailed(other) ? "webgl-shader-failed" : ""; }
  // Location queries wait for completion to avoid synchronizing the driver.
  const scenePBRCompileContexts = new WeakMap();
  const scenePBRProgramStates = new WeakMap();

  function scenePBRCompileContext(gl: WebGL2RenderingContext) {
    let state = scenePBRCompileContexts.get(gl);
    if (state) return state;
    let extension = null;
    try { extension = gl.getExtension("KHR_parallel_shader_compile"); } catch (_error) {}
    state = { extension: extension && typeof extension.COMPLETION_STATUS_KHR === "number" ? extension : null,
      pending: new Set(), frame: null, disposed: false, total: 0, failed: 0 };
    scenePBRCompileContexts.set(gl, state);
    return state;
  }

  function scenePBRProgramReady(gl: WebGL2RenderingContext, program: WebGLProgram | null) {
    if (!program) return false;
    const record = scenePBRProgramStates.get(program);
    return !record || record.status === "ready";
  }

  function scenePBRProgramFailed(program: WebGLProgram) {
    const record = program && scenePBRProgramStates.get(program);
    return Boolean(record && record.status === "failed");
  }

  function scenePBRProgramsPending(gl: WebGL2RenderingContext) {
    const state = scenePBRCompileContexts.get(gl);
    return Boolean(state && state.pending.size);
  }

  function scenePBRWhenProgramReady(gl: WebGL2RenderingContext, program: WebGLProgram, initialize: any) {
    const record = scenePBRProgramStates.get(program);
    if (!record || record.status === "ready") { initialize(); return; }
    if (record.status === "pending") record.programInitializers.push(initialize);
  }

  function scenePBRDeferredProgramInfo(gl: WebGL2RenderingContext, program: WebGLProgram, initialize: any, shaders: any) {
    if (scenePBRProgramReady(gl, program)) return initialize();
    const result = Object.assign({ program: program, attributes: {}, uniforms: {} }, shaders || {});
    scenePBRWhenProgramReady(gl, program, function() {
      const info = initialize();
      if (!info) { scenePBRProgramStates.get(program).status = "failed"; return; }
      // Preserve objects captured by the renderer before linking completed.
      if (info.attributes) Object.assign(result.attributes, info.attributes);
      if (info.uniforms) Object.assign(result.uniforms, info.uniforms);
      Object.assign(result, info, { attributes: result.attributes, uniforms: result.uniforms });
    });
    return result;
  }

  function scenePBRPollPrograms(gl: WebGL2RenderingContext, state: any) {
    state.frame = null;
    if (state.disposed) return;
    const lost = typeof gl.isContextLost === "function" && gl.isContextLost();
    for (const record of state.pending) {
      try {
        if (!lost && !gl.getProgramParameter(record.program, state.extension.COMPLETION_STATUS_KHR)) continue;
        record.status = !lost && gl.getProgramParameter(record.program, gl.LINK_STATUS) ? "ready" : "failed";
        if (record.status === "failed") state.failed++;
        if (record.status === "ready") {
          for (const initialize of record.programInitializers) initialize();
        } else {
          if (!lost) console.warn("[gosx] " + record.label + " program link failed:", gl.getProgramInfoLog(record.program));
          gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
        }
      } catch (_) {
        record.status = "failed";
        gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
      }
      record.programInitializers = [];
      state.pending.delete(record);
    }
    if (state.pending.size) scenePBRScheduleProgramPoll(gl, state);
    else if (gl.canvas && typeof gl.canvas.dispatchEvent === "function" && typeof Event === "function") gl.canvas.dispatchEvent(new Event("gosx:scene3d:program-ready", { bubbles: true }));
  }

  function scenePBRScheduleProgramPoll(gl: WebGL2RenderingContext, state: any) {
    if (state.frame || state.disposed) return;
    state.frame = scenePBRRequestFrame(() => scenePBRPollPrograms(gl, state));
    if (!state.frame && typeof setTimeout === "function") {
      const timer = setTimeout(() => scenePBRPollPrograms(gl, state), 16);
      state.frame = { cancel: () => clearTimeout(timer) };
    }
  }

  function scenePBRDisposeProgramQueue(gl: WebGL2RenderingContext) {
    const state = scenePBRCompileContexts.get(gl);
    if (!state) return;
    state.disposed = true;
    state.frame?.cancel();
    for (const record of state.pending) {
      record.status = "failed"; record.programInitializers = [];
      gl.deleteProgram(record.program); gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
    }
    state.pending.clear();
    scenePBRCompileContexts.delete(gl);
  }

  function scenePBRProgramLocations(gl: WebGL2RenderingContext, program: WebGLProgram, names: string, attributes = false): Record<string, any> {
    const locations: Record<string, any> = {};
    const arrays: string[] = [];
    for (const name of names.split(" ")) {
      if (name[0] === "*") { const key = name.slice(1); locations[key] = []; arrays.push(key); }
      else locations[name] = attributes ? gl.getAttribLocation(program, "a_" + name) : gl.getUniformLocation(program, "u_" + name);
    }
    for (let i = 0; i < 8 && arrays.length; i++) {
      for (const name of arrays) locations[name].push(gl.getUniformLocation(program, "u_" + name + "[" + i + "]"));
    }
    return locations;
  }

  function scenePBRBuildProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string, label: string) {
    const ubo: any = typeof sceneWebGLInjectUBOSources === "function" ? (sceneWebGLInjectUBOSources as any)(gl, vertexSource, fragmentSource) : null; if (ubo) { vertexSource = ubo.vertexSource; fragmentSource = ubo.fragmentSource; } const vertexShader = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertexSource);
    if (!vertexShader) return null;
    const fragmentShader = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    if (!fragmentShader) { gl.deleteShader(vertexShader); return null; }
    const program = scenePBRLinkProgram(gl, vertexShader, fragmentShader, label);
    return program ? { program, vertexShader, fragmentShader } : null;
  }

  function scenePBRCreateProgramInfo(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string, label: string, initialize: (program: WebGLProgram, shaders: { vertexShader: WebGLShader; fragmentShader: WebGLShader }) => any) {
    const compiled = scenePBRBuildProgram(gl, vertexSource, fragmentSource, label);
    if (!compiled) return null;
    function finishProgram() {
      const info = initialize(compiled!.program, compiled!);
      return info ? Object.assign({}, compiled, info) : null;
    }
    return scenePBRDeferredProgramInfo(gl, compiled.program, finishProgram, compiled);
  }

  function scenePBRCompileShader(gl: WebGL2RenderingContext, type: number, source: string) {
    const shader = gl.createShader(type); if (!shader) return null; // the context is lost
    gl.shaderSource(shader, type === gl.FRAGMENT_SHADER ? (globalThis as any).__gosx_scene3d_screen_fx_api?.source(source) ?? source : source);
    gl.compileShader(shader);
    if (!scenePBRCompileContext(gl).extension && !gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const label = type === gl.VERTEX_SHADER ? "vertex" : "fragment";
      console.warn("[gosx] PBR " + label + " shader compile failed:", gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  // Link a vertex and fragment shader into a program, with error logging.
  // Returns the linked program or null on failure (cleans up shaders on error).
  function scenePBRLinkProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader | null, fragmentShader: WebGLShader | null, label: string) {
    const program = vertexShader && fragmentShader && gl.createProgram(); if (!program) return null;
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program); (globalThis as any).__gosx_scene3d_screen_fx_api?.track(gl, program);
    const queue = scenePBRCompileContext(gl); queue.total++; // shaderPrograms() counts every link
    if (queue.extension) {
      const record = { program, vertexShader, fragmentShader, label, status: "pending", programInitializers: [] as Array<() => void> };
      scenePBRProgramStates.set(program, record);
      queue.pending.add(record);
      scenePBRScheduleProgramPoll(gl, queue);
      return program;
    }
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      queue.failed++; console.warn("[gosx] " + label + " program link failed:", gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      return null;
    }
    return program;
  }

  // --- Light Uniform Upload ---

  // scenePBRLightsHash combines per-light and per-environment cached
  // sub-hashes into a 32-bit frame hash. Called once per frame (hoisted
  // at the top of render()). Previously walked every field of every
  // light + environment on every call, which cost ~13µs per invocation
  // on a 3-light fixture — more than the mock upload it was gating!
  // Now reads the cached _lightHash from each light (stamped at
  // normalize time) and _envHash from the environment, mixing them
  // with the light count. Total cost: ~100ns for typical scenes, down
  // from 13µs. A 130× speedup on the dirty-tracking fast path.
  //
  // Falls back to the full hashLightContent / hashEnvironmentContent
  // walk when a light or environment lacks a cached stamp — keeps the
  // function correct for callers that construct raw objects outside
  // the normalize path (e.g. the bench harness).
  function scenePBRLightsHash(lights: any, environment: any) {
    var h = 2166136261;
    var lightArray = Array.isArray(lights) ? lights : [];
    var count = Math.min(lightArray.length, 8);
    h = Math.imul((h ^ count) >>> 0, 16777619) >>> 0;
    for (var i = 0; i < count; i++) {
      var l = lightArray[i];
      var sub = (l && typeof l._lightHash === "number" && l.kind !== "light-probe") ? l._lightHash : hashLightContent(l);
      h = Math.imul((h ^ (sub >>> 0)) >>> 0, 16777619) >>> 0;
    }
    var envSub = (environment && typeof environment._envHash === "number")
      ? environment._envHash
      : hashEnvironmentContent(environment);
    h = Math.imul((h ^ (envSub >>> 0)) >>> 0, 16777619) >>> 0;
    return h;
  }

  // Upload the light array and environment uniforms for the current frame.
  // Dirty-tracked per uniforms object via a stamp on the uniforms itself —
  // each program (main, skinned, instanced) has its own uniforms struct
  // and therefore its own stamp. On a static scene the 3 per-frame calls
  // (one per program that needs the data) all early-out after the first
  // frame, saving roughly 90 gl.uniform* calls per frame.
  //
  // The optional `precomputedHash` parameter lets the caller hoist the
  // hash out of the per-upload path when a single frame does multiple
  // uploads (typical: main + skinned + instanced programs each call this
  // once). The bench harness at client/js/runtime.bench.js confirmed the
  // hash itself takes ~13µs on a 3-light fixture — cheaper than a real
  // WebGL upload but not free, so computing it once per frame and
  // sharing across the 3 call sites drops per-frame overhead from ~39µs
  // to ~13µs even in the worst case (full miss every frame).
  function scenePBRCachedLightColor(cache: any, color: any, fallback: any) {
    var cached = typeof color === "string" && cache[color];
    if (cached) return cached;
    var result = sceneColorRGBA(color, fallback);
    if (typeof color === "string") cache[color] = result;
    return result;
  }

  // Environment.LightModel "physical": light and environment colours decode from sRGB to linear.
  function scenePBRLightColor(cache: any, color: any, fallback: any, physical: any) { var c = scenePBRCachedLightColor(cache, color, fallback); return physical ? [sceneSRGBChannelToLinear(c[0]), sceneSRGBChannelToLinear(c[1]), sceneSRGBChannelToLinear(c[2]), c[3]] : c; }
  function scenePBRUploadLightModel(gl: any, uniforms: any, environment: any) { const physical = String((environment && environment.lightModel) || "").trim().toLowerCase() === "physical"; if (uniforms.lightModel && !uniforms._hasFrameUBO && !uniforms._hasLightsUBO) gl.uniform1i(uniforms.lightModel, physical ? 1 : 0); return physical; }

  function scenePBRUploadLights(gl: any, uniforms: any, lights: any, environment: any, precomputedHash: any) {

    const contentHash = (typeof precomputedHash === "number")
      ? precomputedHash
      : scenePBRLightsHash(lights, environment);
    if (uniforms._lastLightsHash === contentHash) {
      return;
    }
    uniforms._lastLightsHash = contentHash;

    const lightArray = Array.isArray(lights) ? lights : [];
    const count = Math.min(lightArray.length, 8);

    if (!uniforms._hasLightsUBO && !uniforms._hasFrameUBO) gl.uniform1i(uniforms.lightCount, count);
    const physical = scenePBRUploadLightModel(gl, uniforms, environment);
    if (uniforms.probeSH != null) {
      const sh = scenePackProbeSH(uniforms._probeSH, lightArray, count, physical);
      if (sh) gl.uniform4fv(uniforms.probeSH, sh);
      uniforms._probeSH = sh?.[27] ? sh : undefined;
    }
    if (uniforms._hasLightsUBO) return;
    // Share parsed colors among lights within this upload.
    var colorCache = {};
    for (var i = 0; i < 8; i++) scenePBRUploadLegacyLight(gl, uniforms, lightArray[i] || null, i, colorCache, physical);
    scenePBRUploadLegacyAmbient(gl, uniforms, environment, colorCache, physical);
  }

  const scenePBRLegacyLightTypes = new Map([["ambient", 0], ["light-probe", 0], ["directional", 1], ["spot", 3], ["hemisphere", 4], ["rect-area", 5]]);
  function scenePBRUploadLegacyLight(gl: any, uniforms: any, light: any, i: number, colorCache: any, physical: boolean) {
    var kind = light && typeof light.kind === "string" ? light.kind.toLowerCase() : "";
    const lightType = light ? scenePBRLegacyLightTypes.get(kind) ?? 2 : 0;
    gl.uniform1i(uniforms.lightTypes[i], lightType);
    gl.uniform3f(uniforms.lightPositions[i], light ? sceneNumber(light.x, 0) : 0, light ? sceneNumber(light.y, 0) : 0, light ? sceneNumber(light.z, 0) : 0);
    gl.uniform3f(uniforms.lightDirections[i], light ? sceneNumber(light.directionX, 0) : 0, light ? sceneNumber(light.directionY, -1) : -1, light ? sceneNumber(light.directionZ, 0) : 0);
    var lc = light ? scenePBRLightColor(colorCache, light.color, [1, 1, 1, 1], physical) : [0, 0, 0];
    gl.uniform3f(uniforms.lightColors[i], lc[0], lc[1], lc[2]);
    gl.uniform1f(uniforms.lightIntensities[i], light ? sceneNumber(light.intensity, 1) : 0);
    gl.uniform1f(uniforms.lightRanges[i], light ? sceneNumber(light.range, 0) : 0);
    gl.uniform1f(uniforms.lightDecays[i], light ? sceneNumber(light.decay, 2) : 2);
    gl.uniform1f(uniforms.lightAngles[i], lightType === 5 ? sceneNumber(light.width, 1) : light ? sceneNumber(light.angle, 0) : 0);
    gl.uniform1f(uniforms.lightPenumbras[i], lightType === 5 ? sceneNumber(light.height, 1) : light ? sceneNumber(light.penumbra, 0) : 0);
    var gc = light ? scenePBRLightColor(colorCache, light.groundColor, [0, 0, 0, 1], physical) : [0, 0, 0];
    gl.uniform3f(uniforms.lightGroundColors[i], gc[0], gc[1], gc[2]);
  }

  function scenePBRUploadLegacyAmbient(gl: any, uniforms: any, environment: any, colorCache: any, physical: boolean) {
    var env = environment || {};
    var ac = scenePBRLightColor(colorCache, env.ambientColor, [1, 1, 1, 1], physical);
    gl.uniform3f(uniforms.ambientColor, ac[0], ac[1], ac[2]);
    gl.uniform1f(uniforms.ambientIntensity, sceneNumber(env.ambientIntensity, 0));
    var sc = scenePBRLightColor(colorCache, env.skyColor, [0.88, 0.94, 1, 1], physical);
    gl.uniform3f(uniforms.skyColor, sc[0], sc[1], sc[2]);
    gl.uniform1f(uniforms.skyIntensity, sceneNumber(env.skyIntensity, 0));
    var gnd = scenePBRLightColor(colorCache, env.groundColor, [0.12, 0.16, 0.22, 1], physical);
    gl.uniform3f(uniforms.groundColor, gnd[0], gnd[1], gnd[2]);
    gl.uniform1f(uniforms.groundIntensity, sceneNumber(env.groundIntensity, 0));
    var fogDensity = sceneNumber(env.fogDensity, 0), fc = scenePBRLightColor(colorCache, env.fogColor, [0.5, 0.5, 0.5, 1], physical);
    gl.uniform1i(uniforms.hasFog, fogDensity > 0 ? 1 : 0); gl.uniform1f(uniforms.fogDensity, fogDensity); gl.uniform3f(uniforms.fogColor, fc[0], fc[1], fc[2]);
  }

  // Convert a tone mapping string to the shader int mode, for the MATERIAL
  // shader that runs when the page carries no post chain.
  //
  // 0 = no curve, 1 = ACES filmic, 2 = Reinhard, 3 = Hejl filmic. An unknown
  // name and the empty string both take ACES.
  //
  // This table must match scenePostToneMapMode above and sceneWebGPUToneMapMode
  // in 16a-scene-webgpu.js. It did not until 2026-07-27: it mapped neither
  // "none" nor "filmic", so both fell through to ACES. An author who wrote
  // either name got ACES on a page with no post effect and the correct curve on
  // a page that happened to carry one, so the image depended on an unrelated
  // authoring choice. It also skipped the trim the other two apply, so a name
  // with a stray space took the default.
  //
  // render/bundle/postfx_drift_test.go pins all four names across all four
  // tables.
  function sceneToneMapMode(str: any) {
    if (typeof str === "string") {
      var s = str.trim().toLowerCase();
      if (s === "linear" || s === "none") return 0;
      if (s === "reinhard") return 2;
      if (s === "filmic") return 3;
    }
    return 1; // default: ACES
  }

  // Upload exposure and tone mapping mode uniforms. Dirty-tracked per
  // uniforms object via direct field stamps — only 2 uniforms to compare
  // (exposure, toneMapMode), so a hash is overkill; cached primitives +
  // strict equality are allocation-free and unambiguous. Called 3 times
  // per frame alongside scenePBRUploadLights; same early-return pattern
  // saves 6 redundant gl.uniform* calls per frame on static scenes.
  //
  // _lastExposure sentinel is NaN-initialized via undefined so the first
  // frame always uploads (undefined !== any finite exposure).
  function scenePBRUploadExposure(gl: any, uniforms: any, environment: any, usePostProcessing: any) {
    var env = environment || {};
    var exposure = sceneNumber(env.exposure, 0);
    if (exposure <= 0) exposure = 1.0;
    var toneMapMode = usePostProcessing ? 0 : sceneToneMapMode(env.toneMapping);
    var outputLinear = usePostProcessing ? 1 : 0;
    if (
      uniforms._lastExposure === exposure &&
      uniforms._lastToneMapMode === toneMapMode &&
      uniforms._lastOutputLinear === outputLinear
    ) {
      return;
    }
    uniforms._lastExposure = exposure;
    uniforms._lastToneMapMode = toneMapMode;
    uniforms._lastOutputLinear = outputLinear;
    if (!uniforms._hasFrameUBO) {
      gl.uniform1f(uniforms.exposure, exposure);
      gl.uniform1i(uniforms.toneMapMode, toneMapMode);
      gl.uniform1i(uniforms.outputLinear, outputLinear);
    }
  }

  // Scratch buffers for cascade matrix / split uploads — 4 cascades × 16 =
  // 64 floats for matrices, 4 floats for splits. Reused across both slots
  // and across frames to avoid per-upload allocations.
  var _scenePBRCascadeMatScratch = new Float32Array(64);
  var _scenePBRCascadeSplitScratch = new Float32Array(4);

  // Guarded fragment texture-unit query for the shared allocator. Falls
  // back to the allocator default when the context cannot be queried so a
  // lost or sandboxed context still gets the conservative 16-unit layout.
  function scenePBRMaxTextureUnits(gl: any) {
    try {
      var units = gl && typeof gl.getParameter === "function"
        ? Math.floor(sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0))
        : 0;
      return units > 0 ? units : SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    } catch (_error) {
      return SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    }
  }

  function scenePBRTextureLayoutForFrame(shadowSlots: any, shadowLightIndices: any, environment: any, maxUnits: any) {
    // Reserve array and cube units even while their feature is inactive.
    // Active sampler types must not alias material sampler2D units.
    return sceneAllocateTextureUnits({ shadowCount: 2, ibl: true,
      maxUnits: maxUnits == null ? SCENE_TEXTURE_UNIT_DEFAULT_MAX : maxUnits });
  }

  // The sampler budget limits LIGHTS; layers no longer consume texture units.
  function scenePBRNegotiateShadowCascades(requestedPerLight: any, environment: any, maxUnits: any) {
    var requested = Array.isArray(requestedPerLight) ? requestedPerLight : [];
    var layout = scenePBRTextureLayoutForFrame([], [], environment, maxUnits);
    var counts = [];
    for (var i = 0; i < requested.length; i++) {
      counts.push(i < layout.shadows.length ? Math.max(1, Math.min(4, requested[i] | 0)) : 0);
    }
    return counts;
  }

  // Upload both array samplers before any draw, including inactive slots.
  function scenePBRUploadShadowUniforms(gl: any, uniforms: any, shadowSlots: any, shadowLightIndices: any, lights: any, environment: any, textureCache: any) {
    var lightArray = Array.isArray(lights) ? lights : [];
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, environment,
      scenePBRMaxTextureUnits(gl));
    var placeholder = scenePBRPlaceholderShadow(gl, textureCache);
    sceneWebGLShadowAtlasBind(gl);
    for (var i = 0; i < 2; i++) {
      var slot = shadowSlots[i];
      var texture = slot ? slot.depthTexture : placeholder;
      scenePBRBindTexture(gl, layout.shadows[i], texture, gl.TEXTURE_2D_ARRAY);
      gl.uniform1i(uniforms["shadowMap" + i], layout.shadows[i]);
      uploadCascadedSlot(gl, uniforms, i, slot, shadowLightIndices[i], lightArray, layout.shadows, i);
    }
  }

    function uploadCascadedSlot(gl: any, uniforms: any, slotIndex: any, slot: any, lightIndex: any, lightArray: any, shadowUnits: any, unitBase: any) {
      var s = slotIndex === 0 ? "0" : "1", base = Math.max(0, unitBase | 0);
      var numCascades = slot ? Math.max(0, Math.min(4, slot.numCascades | 0)) : 0;
      var primaryUnit = numCascades > 0 && shadowUnits.length > base ? shadowUnits[base] : null;
      if (!slot || lightIndex < 0 || numCascades <= 0 || primaryUnit == null) {
        gl.uniform1i(uniforms["hasShadow" + s], 0);
        gl.uniform1f(uniforms["shadowSoftness" + s], 0);
        gl.uniform1i(uniforms["shadowLightIndex" + s], -1);
        gl.uniform1i(uniforms["shadowCascades" + s], 0);
        return;
      }
      var light = lightArray[lightIndex] || {};
      for (var mi = 0; mi < 4; mi++) {
        var src = (mi < numCascades ? slot.cascades[mi] : slot.cascades[0]).lightMatrix;
        for (var k = 0; k < 16; k++) _scenePBRCascadeMatScratch[mi * 16 + k] = src ? src[k] : 0;
      }
      gl.uniformMatrix4fv(uniforms["lightSpaceMatrices" + s], false, _scenePBRCascadeMatScratch);
      for (var si = 0; si < 4; si++) _scenePBRCascadeSplitScratch[si] = si < numCascades ? (slot.cascades[si].splitFar || 0) : Infinity;
      gl.uniform1fv(uniforms["shadowCascadeSplits" + s], _scenePBRCascadeSplitScratch);
      for (var bi = 0; bi < 4; bi++) _scenePBRCascadeSplitScratch[bi] = sceneNumber(light.shadowBias, 0.005) * sceneNumber(slot.cascades[bi < numCascades ? bi : 0].biasScale, 1);
      gl.uniform1fv(uniforms["shadowBias" + s], _scenePBRCascadeSplitScratch);
      gl.uniform1i(uniforms["shadowCascades" + s], numCascades);
      var staticLayer = slot.staticCascade && slot.staticCascade.lightMatrix && slot.staticReady ? slot.staticCascade : null;
      if (staticLayer) {
        gl.uniformMatrix4fv(uniforms["staticShadowMatrix" + s], false, staticLayer.lightMatrix);
        gl.uniform2f(uniforms["staticShadow" + s], 1, sceneNumber(light.shadowBias, 0.005) * sceneNumber(staticLayer.biasScale, 1));
      } else {
        gl.uniform2f(uniforms["staticShadow" + s], 0, 0);
      }
      gl.uniform1i(uniforms["hasShadow" + s], 1);
      gl.uniform1f(uniforms["shadowSoftness" + s], Math.max(0, sceneNumber(light.shadowSoftness, 0)));
      gl.uniform1i(uniforms["shadowLightIndex" + s], lightIndex);
    }

  var SCENE_IBL_BRDF_MODEL = "ggx-split-sum/smith-schlick-k=alpha-over-2/schlick-fresnel";
  var scenePBRIBLWarnings = new Set();

  function scenePBRWarnIBLOnce(code: any, detail: any) {
    var key = code + ":" + detail;
    if (scenePBRIBLWarnings.has(key)) return;
    scenePBRIBLWarnings.add(key);
    try {
      console.warn("[gosx] IBL " + code + ": " + detail);
    } catch (_error) {}
  }

  function scenePBRIBLProductDescriptor(ibl: any, name: any, role: any, view: any, format: any) {
    var source = ibl && ibl[name] && typeof ibl[name] === "object" ? ibl[name] : null;
    if (!source || typeof source.uri !== "string" || !source.uri.trim()) return null;
    var descriptor = scenePBRTextureDescriptor(source, source.uri, role, "linear");
    if (descriptor.role !== role || descriptor.colorSpace !== "linear" || descriptor.view !== view) {
      return null;
    }
    if (format && descriptor.format && descriptor.format !== format) return null;
    return descriptor;
  }

  function scenePBRIBLRecordValid(record: any, descriptor: any, brdfModel: any) {
    if (!record || !record.loaded || record.failed) return false;
    if (!descriptor || descriptor.width <= 0 || descriptor.height <= 0 || descriptor.faces <= 0 || descriptor.mipLevels <= 0) return false;
    var metadata = record.keyValues || {};
    if (metadata.GoSXiblRole !== descriptor.role) return false;
    if (metadata.GoSXColorSpace !== "linear") return false;
    if (brdfModel && metadata.GoSXiblModel !== brdfModel) return false;
    var expectedVKFormat = descriptor.format === "rgba16f" ? 97 : (descriptor.format === "rg16f" ? 83 : 0);
    if (!expectedVKFormat || record.vkFormat !== expectedVKFormat) return false;
    if (record.width !== descriptor.width || record.height !== descriptor.height) return false;
    if (record.faces !== descriptor.faces || record.levels !== descriptor.mipLevels) return false;
    return true;
  }

  function scenePBRIBLRoughnessMappingValid(ibl: any, mipLevels: any) {
    var mapping = ibl && Array.isArray(ibl.roughnessPerLevel) ? ibl.roughnessPerLevel : [];
    if (mipLevels <= 0 || mapping.length !== mipLevels) return false;
    for (var i = 0; i < mapping.length; i++) {
      var expected = mipLevels <= 1 ? 0 : i / (mipLevels - 1);
      if (!Number.isFinite(mapping[i]) || Math.abs(mapping[i] - expected) > 0.000001) return false;
    }
    return true;
  }

  function sceneWebGLSelenaEnvironmentSlot(material: any, texture: any) {
    const values = material && material.customUniforms;
    let ref = values && texture && values[texture.name];
    if (ref && typeof ref === "object") ref = ref.resource || ref.ref || ref.sceneResource;
    const slot = typeof ref === "string" && ref.trim().startsWith("gosx:environment:") ? ref.trim().slice(17) : "";
    if (slot === "brdf-lut" && texture.dimension !== "cube") return slot;
    if ((slot === "radiance" || slot === "irradiance") && texture.dimension === "cube") return slot;
    return "";
  }

  function scenePBRPlaceholderCube(gl: any, textureCache: any) {
    var key = "\u0000gosx-ibl-placeholder-cube";
    if (textureCache.has(key)) return textureCache.get(key);
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, texture);
    var pixel = new Uint8Array([0, 0, 0, 255]);
    for (var face = 0; face < 6; face++) {
      gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
    scenePBRTextureParameters(gl, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.TEXTURE_CUBE_MAP);
    var record = { texture: texture, target: gl.TEXTURE_CUBE_MAP, loaded: true, placeholder: true };
    textureCache.set(key, record);
    return record;
  }

  function scenePBRPublishEnvironmentIBL(textureCache: any, env: any, radiance: any, irradiance: any, brdf: any, mipLevels: any, status: any) {
    status.active = true;
    status.state = "active";
    status.radianceMipLevels = mipLevels;
    textureCache._gosxSelenaEnvironment = {
      radiance, irradiance, "brdf-lut": brdf,
      info: [1, Math.max(0, sceneNumber(env.envIntensity, 1)), sceneNumber(env.envRotation, 0), mipLevels - 1],
    };
  }

  function scenePBRBindPlaceholderIBL(gl: any, uniforms: any, textureCache: any, shadowSlots: any, shadowLightIndices: any, maxUnits: number) {
    // An active samplerCube may not alias a sampler2D unit in WebGL even when
    // a branch flag is false. Assign both cube samplers to a real black cube
    // on a dedicated unit before considering authored products.
    var safeLayout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, { ibl: { radiance: {}, irradiance: {}, brdfLUT: {} } }, maxUnits);
    if (safeLayout && safeLayout.ibl) {
      var cubePlaceholder = scenePBRPlaceholderCube(gl, textureCache);
      scenePBRBindTexture(gl, safeLayout.ibl.radiance, cubePlaceholder.texture, gl.TEXTURE_CUBE_MAP);
      gl.uniform1i(uniforms.iblIrradiance, safeLayout.ibl.radiance);
      gl.uniform1i(uniforms.iblRadiance, safeLayout.ibl.radiance);
    }
  }

  function scenePBREnvironmentTextureReady(record: any) {
    return Boolean(record && record.texture && record.loaded && !record.failed);
  }

  function scenePBRUploadEnvironmentMap(gl: any, uniforms: any, environment: any, textureCache: any, shadowSlots: any, shadowLightIndices: any) {

    var env = environment || {};
    var ibl = env.ibl && typeof env.ibl === "object" ? env.ibl : null;
    var envMap = typeof env.envMap === "string" ? env.envMap.trim() : "";
    var hdrIBLAvailable = scenePBRHDRIBLAvailable(gl, Boolean(uniforms.detail));
    var maxUnits = scenePBRMaxTextureUnits(gl);
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, env, maxUnits);
    var unit = layout && layout.ibl ? layout.ibl.brdfLUT : null;
    if (hdrIBLAvailable) scenePBRBindPlaceholderIBL(gl, uniforms, textureCache, shadowSlots, shadowLightIndices, maxUnits);
    textureCache._gosxSelenaEnvironment = null;
    var hasIBLDescriptor = Boolean(ibl);
    var iblStatus = {
      requested: hasIBLDescriptor,
      active: false,
      state: hasIBLDescriptor ? "validating" : "not-requested",
      reason: "",
      radianceMipLevels: 0,
    };
    gl.uniform1i(uniforms.envMap, Number(unit));
    gl.uniform1i(uniforms.iblBRDFLUT, Number(unit));
    uniforms._uboEnv = { hasIBL: 0, iblRadianceMaxLod: 0, hasEnvMap: 0, envIntensity: 0, envRotation: 0, envMapMaxLod: 0 };
    if (!uniforms._hasFrameUBO) { gl.uniform1i(uniforms.hasIBL, 0); gl.uniform1f(uniforms.iblRadianceMaxLod, 0); }

    if (hasIBLDescriptor) {
      var radianceDescriptor = scenePBRIBLProductDescriptor(ibl, "radiance", "environment-radiance", "cube", "rgba16f");
      var irradianceDescriptor = scenePBRIBLProductDescriptor(ibl, "irradiance", "environment-irradiance", "cube", "rgba16f");
      var brdfDescriptor = scenePBRIBLProductDescriptor(ibl, "brdfLUT", "brdf-lut", "2d", "rg16f");
      var model = typeof ibl.brdfModel === "string" ? ibl.brdfModel.trim() : "";
      if (!hdrIBLAvailable) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "fragment-texture-units<" + scenePBRHDRIBLTextureMinimum(Boolean(uniforms.detail));
      } else if (!radianceDescriptor || !irradianceDescriptor || !brdfDescriptor) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "descriptor-role-color-view-format";
      } else if (model !== SCENE_IBL_BRDF_MODEL) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "brdf-model:" + (model || "missing");
      } else if (!scenePBRIBLRoughnessMappingValid(ibl, radianceDescriptor.mipLevels)) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "roughness-mip-mapping";
      } else if (!layout || !layout.ibl) {
        iblStatus.state = "unsupported";
        iblStatus.reason = "texture-unit-budget";
      } else {
        var radianceRecord = scenePBRLoadTexture(gl, radianceDescriptor.uri, textureCache, radianceDescriptor);
        var irradianceRecord = scenePBRLoadTexture(gl, irradianceDescriptor.uri, textureCache, irradianceDescriptor);
        var brdfRecord = scenePBRLoadTexture(gl, brdfDescriptor.uri, textureCache, brdfDescriptor);
        var failed = [radianceRecord, irradianceRecord, brdfRecord].some(function(record) { return record && record.failed; });
        var active = scenePBRIBLRecordValid(radianceRecord, radianceDescriptor, model) &&
          scenePBRIBLRecordValid(irradianceRecord, irradianceDescriptor, "lambert-sh9") &&
          scenePBRIBLRecordValid(brdfRecord, brdfDescriptor, model) &&
          radianceRecord.target === gl.TEXTURE_CUBE_MAP &&
          irradianceRecord.target === gl.TEXTURE_CUBE_MAP &&
          brdfRecord.target === gl.TEXTURE_2D;
        if (active) {
          scenePBRBindTexture(gl, layout.ibl.irradiance, irradianceRecord.texture, gl.TEXTURE_CUBE_MAP);
          gl.uniform1i(uniforms.iblIrradiance, layout.ibl.irradiance);
          scenePBRBindTexture(gl, layout.ibl.radiance, radianceRecord.texture, gl.TEXTURE_CUBE_MAP);
          gl.uniform1i(uniforms.iblRadiance, layout.ibl.radiance);
          scenePBRBindTexture(gl, layout.ibl.brdfLUT, brdfRecord.texture, gl.TEXTURE_2D);
          gl.uniform1i(uniforms.iblBRDFLUT, layout.ibl.brdfLUT);
          var mipLevels = Math.max(1, radianceRecord.levels || radianceDescriptor.mipLevels || 1);
          uniforms._uboEnv.hasIBL = 1; uniforms._uboEnv.iblRadianceMaxLod = mipLevels - 1;
          if (!uniforms._hasFrameUBO) { gl.uniform1f(uniforms.iblRadianceMaxLod, mipLevels - 1); gl.uniform1i(uniforms.hasIBL, 1); }
          scenePBRPublishEnvironmentIBL(textureCache, env, radianceRecord, irradianceRecord, brdfRecord, mipLevels, iblStatus);
        } else {
          var allLoaded = [radianceRecord, irradianceRecord, brdfRecord].every(function(record) { return record && record.loaded; });
          iblStatus.state = failed || allLoaded ? "failed" : "loading";
          iblStatus.reason = failed ? "product-upload" : (allLoaded ? "product-container-metadata" : "product-pending");
        }
      }
      if (iblStatus.state === "unsupported" || iblStatus.state === "failed") scenePBRWarnIBLOnce(iblStatus.state, iblStatus.reason);
    }

    uniforms._gosxIBLDiagnostics = iblStatus;
    scenePBRUploadLegacyEnvironmentMap(gl, uniforms, env, textureCache, envMap, unit, iblStatus);
  }

  function scenePBRUploadLegacyEnvironmentMap(gl: any, uniforms: any, env: any, textureCache: any, envMap: string, unit: number | null, iblStatus: any) {
    var defInt = Math.max(0, sceneNumber(env.envIntensity, 1));
    var rot = sceneNumber(env.envRotation, 0);
    var hasE = 0, intV = iblStatus.requested ? defInt : 0, maxLod = 0;
    var available = false, record = null;
    if (envMap && !iblStatus.active) {
      record = scenePBRLoadTexture(gl, envMap, textureCache, null, "environment-radiance", "srgb");
      available = scenePBREnvironmentTextureReady(record);
      hasE = available ? 1 : 0;
      intV = Object.prototype.hasOwnProperty.call(env, "envIntensity") ? defInt : 1;
      maxLod = available && record.width && record.height ? Math.max(0, Math.floor(Math.log2(Math.max(record.width, record.height)))) : 0;
    }
    uniforms._uboEnv.hasEnvMap = hasE; uniforms._uboEnv.envIntensity = intV; uniforms._uboEnv.envRotation = rot; uniforms._uboEnv.envMapMaxLod = maxLod;
    if (!uniforms._hasFrameUBO) { gl.uniform1i(uniforms.hasEnvMap, hasE); gl.uniform1f(uniforms.envIntensity, intV); gl.uniform1f(uniforms.envRotation, rot); gl.uniform1f(uniforms.envMapMaxLod, maxLod); }
    if (!envMap || iblStatus.active) { return; }
    if (available && unit != null) {
      scenePBRBindTexture(gl, unit, record.texture, gl.TEXTURE_2D); gl.uniform1i(uniforms.envMap, unit);
    }
  }

  // --- Renderer ---

  function scenePBRUploadLegacyMaterial(gl: any, uniforms: any, mat: any) {
    const albedoRGBA = sceneColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
    const specularFactors = scenePBRSpecularFactors(mat), specularColorLogs = scenePBRSpecularColorLogs(mat), em = scenePBREmissiveColor(mat), rim = scenePBRRimColor(mat), aa = mat.specularAA || {};
    const alphaCutoff = sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null);
    const cutoffValue = (typeof alphaCutoff === "number" && Number.isFinite(alphaCutoff) && alphaCutoff >= 0) ? (alphaCutoff <= 1 ? Math.fround(alphaCutoff) : 2) : (["alpha", "additive"].includes(mat.renderPass || mat.blendMode) ? -2 : -1);
    gl.uniform3f(uniforms.albedo, sceneSRGBChannelToLinear(albedoRGBA[0]), sceneSRGBChannelToLinear(albedoRGBA[1]), sceneSRGBChannelToLinear(albedoRGBA[2]));
    gl.uniform1f(uniforms.roughness, sceneNumber(mat.roughness, 0.5));
    gl.uniform1f(uniforms.metalness, sceneNumber(mat.metalness, 0));
    gl.uniform1f(uniforms.clearcoat, clamp01(sceneNumber(mat.clearcoat, 0)));
    gl.uniform1f(uniforms.sheen, clamp01(sceneNumber(mat.sheen, 0)));
    gl.uniform1f(uniforms.transmission, clamp01(sceneNumber(mat.transmission, 0)));
    gl.uniform1f(uniforms.iridescence, clamp01(sceneNumber(mat.iridescence, 0)));
    gl.uniform1f(uniforms.anisotropy, Math.max(-1, Math.min(1, sceneNumber(mat.anisotropy, 0))));
    gl.uniform3f(uniforms.specularF0, specularFactors.f0[0], specularFactors.f0[1], specularFactors.f0[2]);
    gl.uniform1f(uniforms.specularF90, specularFactors.f90);
    gl.uniform3f(uniforms.specularColorLog, specularColorLogs[0], specularColorLogs[1], specularColorLogs[2]);
    gl.uniform1f(uniforms.emissive, sceneNumber(mat.emissive, 0));
    gl.uniform3f(uniforms.emissiveColor, em[0], em[1], em[2]);
    gl.uniform1f(uniforms.normalScale, sceneNumber(mat.normalScale, 1));
    gl.uniform1f(uniforms.occlusionStrength, clamp01(sceneNumber(mat.occlusionStrength, 1)));
    gl.uniform3f(uniforms.rimColor, rim[0], rim[1], rim[2]);
    gl.uniform1f(uniforms.rimPower, Math.max(0.0001, sceneNumber(mat.rimPower, 2)));
    gl.uniform1f(uniforms.rimStrength, Math.max(0, sceneNumber(mat.rimStrength, 0)));
    gl.uniform1f(uniforms.opacity, clamp01(sceneNumber(mat.opacity, 1)));
    gl.uniform1f(uniforms.alphaCutoff, cutoffValue);
    gl.uniform2f(uniforms.specularAA, clamp01(sceneNumber(aa.variance, 0)), clamp01(sceneNumber(aa.threshold, 0)));
    if (uniforms.normalUVScale) gl.uniform2f(uniforms.normalUVScale, mat.normalUVScale ? sceneNumber(mat.normalUVScale[0], 1) : 1, mat.normalUVScale ? sceneNumber(mat.normalUVScale[1], 1) : 1);
    gl.uniform1i(uniforms.hasEmissiveColor, scenePBRHasEmissiveColor(mat) ? 1 : 0);
    gl.uniform1i(uniforms.unlit, mat.unlit ? 1 : 0);
  }

  function sceneWebGLObjectReflected(obj: any, directVertices: any) {
    var reflectedDirect = directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0;
    return directVertices && obj.skin && sceneAffineDeterminant(obj.skin.jointMatrices, 0) < 0 ? !reflectedDirect : reflectedDirect; // joints carry a skinned model's transform
  }

  function sceneWebGLBeginReflectedFrontFace(gl: any, reflectedDirect: any) {
    if (reflectedDirect) gl.frontFace(gl.CW);
  }

  function sceneWebGLEndReflectedFrontFace(gl: any, reflectedDirect: any) {
    if (reflectedDirect) gl.frontFace(gl.CCW);
  }

  function sceneWebGLUploadPointModelMatrix(gl: any, pp: any, entry: any, _pointsTilt: any, _pointsModelMat: any) {
    if (entry.parentMatrix) {
      sceneMat4MultiplyInto(_pointsTilt, entry.parentMatrix, _pointsModelMat);
    }
    gl.uniformMatrix4fv(pp.uniforms.modelMatrix, false, entry.parentMatrix ? _pointsTilt : _pointsModelMat);
  }

  // Check if an object has skinning data attached.
  function objectIsSkinned(obj: any) {
    return Boolean(
      obj && obj.skin &&
      obj.vertices && obj.vertices.joints && obj.vertices.weights
    );
  }

  // Night layer (Sky.Night): seeded stars on a cube-face grid, a moon disc with phase and its halo. px is the pixel angle in radians.
  const SCENE_SKY_NIGHT_GLSL = [
    "precision highp int;",
    "uint gosxNightHash(uint x) { x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; return x ^ (x >> 16u); }",
    "float gosxNightRand(uint x) { return float(gosxNightHash(x) >> 8u) / 16777216.; }",
    "vec3 gosxNightSky(vec3 ray, vec4 moon, vec4 star, vec4 ph, float px) {",
    " vec3 c = vec3(0.); float ct = dot(ray, moon.xyz), edge = 0.;",
    " if (ph.z > 0. && ct > 0.) {",
    "float sinR = sqrt(max(1. - moon.w * moon.w, 1e-8));",
    "vec3 right = normalize(cross(moon.xyz, vec3(0., 1., 0.)) + vec3(1e-6, 0., 0.));",
    "vec2 d = vec2(dot(ray, right), dot(ray, cross(right, moon.xyz))) / sinR;",
    "float r = length(d), aa = max(px / sinR, 1e-4);",
    "edge = 1. - smoothstep(1. - aa, 1. + aa, r);",
    "float lit = smoothstep(-0.03, 0.06, dot(vec3(d, sqrt(max(1. - r * r, 0.))), vec3(ph.x, 0., -ph.y)));",
    "c += edge * ph.z * 1.5 * vec3(1., 0.97, 0.9) * (0.82 + 0.18 * sin(d.x * 5.3 + d.y * 2.1) * sin(d.y * 4.7 - d.x * 1.3)) * (0.006 + 0.994 * lit);",
    " }",
    " float ang = sqrt(max(2. * (1. - ct), 0.));",
    " c += ph.w * vec3(0.5, 0.65, 1.) * (0.5 * exp(-ang * 18.) + 0.05 * exp(-ang * 4.));",
    " if (star.x > 0.) {",
    "vec3 a = abs(ray); vec2 uv; float fid;",
    "if (a.x >= a.y && a.x >= a.z) { uv = ray.yz / a.x; fid = ray.x > 0. ? 0. : 1.; }",
    "else if (a.y >= a.z) { uv = ray.xz / a.y; fid = ray.y > 0. ? 2. : 3.; }",
    "else { uv = ray.xy / a.z; fid = ray.z > 0. ? 4. : 5.; }",
    "vec2 g = (uv * 0.5 + 0.5) * 64., cell = clamp(floor(g), vec2(0.), vec2(63.)), f = g - cell, cc = (cell + 0.5) / 32. - 1.;",
    "float k = 1. + dot(cc, cc);",
    "uint key = uint(cell.x) + 64u * uint(cell.y) + 4096u * uint(fid) + 24576u * uint(star.z);",
    "if (gosxNightRand(key) < star.y / (k * sqrt(k))) {",
    "vec2 pos = 0.2 + 0.6 * vec2(gosxNightRand(key ^ 0x68bc21ebu), gosxNightRand(key ^ 0x02e5be93u));",
    "float mag = gosxNightRand(key ^ 0x9e3779b9u); mag *= mag; mag *= mag;",
    "float dist = length(f - pos) / (32. * k), rad = px * (1.1 + 0.8 * mag);",
    "c += star.x * (1. - edge) * smoothstep(0., 0.1, ray.y) * exp(-1.5 * dist * dist / (rad * rad)) * (0.12 + 0.88 * mag) * mix(vec3(1., 0.82, 0.66), vec3(0.7, 0.82, 1.), gosxNightRand(key ^ 0x85ebca6bu));",
    "}",
    " }",
    " return c + star.w * vec3(0.004, 0.007, 0.014) * (1.2 - 0.6 * clamp(ray.y, 0., 1.));",
    "}",
  ].join("\n");

  const SCENE_SKY_FRAGMENT = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv; layout(location=0) out vec4 fragColor; layout(location=1) out vec4 gosxSpecularOutput;",
    "uniform vec4 u_sky[14]; uniform sampler2D u_skyImage; uniform samplerCube u_skyCube;",
    "//GOSX_SKY_PHYSICAL",
    "void main() {",
    "gosxSpecularOutput = vec4(0);",
    "vec2 ndc = v_uv*2.-1.;",
    "vec3 ray = normalize(u_sky[2].xyz + u_sky[0].xyz*ndc.x*u_sky[0].w + u_sky[1].xyz*ndc.y*u_sky[1].w); float px = length(dFdx(ray));",
    "vec3 color = mix(u_sky[4].xyz, ray.y >= 0. ? u_sky[3].xyz : u_sky[5].xyz, abs(ray.y));",
    "float c = cos(u_sky[2].w), s = sin(u_sky[2].w);",
    "vec3 d = vec3(ray.x*c+ray.z*s, ray.y, -ray.x*s+ray.z*c);",
    "if (u_sky[5].w == 1.) {",
    "vec2 uv = vec2(atan(d.z,d.x)/6.28318530718+.5, 0.5-asin(clamp(d.y,-1.,1.))/3.14159265359);",
    "color = textureLod(u_skyImage, uv, u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 2.) { color = textureLod(u_skyCube,d,u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 3.) { color = u_sky[4].xyz;",
    "} else if (u_sky[5].w == 4.) { color = gosxPhysicalSky(ray, u_sky[7], u_sky[8], u_sky[9], u_sky[10].x, u_sky[10].yzw); if (u_sky[12].x > 0. || u_sky[12].w > 0. || u_sky[13].z > 0.) color = color * (1. - 0.85 * u_sky[12].w) + gosxNightSky(ray, u_sky[11], u_sky[12], u_sky[13], px) / max(u_sky[3].w, 0.001); }",
    "color = max(color*u_sky[3].w,vec3(0));",
    "if (u_sky[6].x == 0.) { color = mix(1.055*pow(color,vec3(1./2.4))-.055,color*12.92,lessThanEqual(color,vec3(.0031308))); }",
    "fragColor = vec4(color,1);",
    "}",
  ].join("\n");

  //
  function createSceneSkyWebGLRenderer(gl: any, textureCache: any, imagePlaceholder: any) {
    var program = createScenePostProgram(gl, SCENE_SKY_FRAGMENT.replace("//GOSX_SKY_PHYSICAL", sceneSkyPhysicalSource("glsl") + "\n" + SCENE_SKY_NIGHT_GLSL));
    if (!program) return null;
    var quad = createSceneFullscreenQuad(gl), data = new Float32Array(56);
    var uniforms: any = null, imageUniform: any = null, cubeUniform: any = null;
    scenePBRWhenProgramReady(gl, program.program, function() {
      uniforms = gl.getUniformLocation(program.program, "u_sky[0]");
      imageUniform = gl.getUniformLocation(program.program, "u_skyImage");
      cubeUniform = gl.getUniformLocation(program.program, "u_skyCube");
    });
    var imageSampler = gl.createSampler();
    gl.samplerParameteri(imageSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.samplerParameteri(imageSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return {
      //
      draw: function(opts: any) {
        if (!scenePBRPassReady(gl, program)) return "none";
        var env = opts.environment, sky = env.sky;
        sceneSkyUniformData(data, env, opts.view, opts.camera, opts.aspect, opts.linear, true);
        var image = { texture: imagePlaceholder }, cube = scenePBRPlaceholderCube(gl, textureCache);
        var state = sky.mode === "physical" ? "physical" : "gradient";
        if (sky.mode === "environment") {
          var desc = env.ibl && env.ibl.radiance;
          var record = desc && desc.view === "cube" && desc.uri
            ? scenePBRLoadTexture(gl, desc.uri, textureCache, desc, "environment-radiance", "linear") : null;
          if (record && record.loaded && !record.failed) { cube = record; data[23] = 2; state = "environment-cube"; }
          else {
            record = env.envMap ? scenePBRLoadTexture(gl, env.envMap, textureCache, null, "environment-radiance", "srgb") : record;
            if (record && record.loaded && !record.failed) { image = record; data[23] = 1; state = "environment-map"; }
            else state = record && !record.failed ? "environment-pending" : "environment-unavailable";
          }
          data[19] = Math.max(0, sceneNumber(record && record.levels, 1) - 1) * Math.max(0, Math.min(1, sceneNumber(sky.blur, 0)));
        }
        var cull = gl.isEnabled(gl.CULL_FACE);
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.useProgram(program.program); gl.uniform4fv(uniforms, data);
        scenePBRBindTexture(gl, 0, image.texture, gl.TEXTURE_2D); gl.uniform1i(imageUniform, 0);
        scenePBRBindTexture(gl, 1, cube.texture, gl.TEXTURE_CUBE_MAP); gl.uniform1i(cubeUniform, 1);
        gl.bindSampler(0, imageSampler);
        drawSceneFullscreenQuad(gl, quad.vao);
        gl.bindSampler(0, null);
        gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
        if (cull) gl.enable(gl.CULL_FACE);
        return state;
      },
      dispose: function() {
        gl.deleteSampler(imageSampler);
        gl.deleteVertexArray(quad.vao); gl.deleteBuffer(quad.vbo);
        gl.deleteProgram(program.program); gl.deleteShader(program.vertexShader); gl.deleteShader(program.fragmentShader);
      },
    };
  }

  function sceneWebGLBindSelenaTextures(gl: any, info: any, material: any, textureCache: any, selenaPlaceholderTexture: any) {
    var textures = sceneSelenaTextureDescriptors(info && info.layout);
    // Selena descriptors own their texture units. A subsequent PBR draw
    // must rebind its maps even if that material was already uploaded.
    if (textures.length) textureCache._sceneTextureEpoch++;
    var texLocs = info._selenaTexLocs || (info._selenaTexLocs = Object.create(null));
    var engineTextures = textureCache && textureCache._gosxSelenaEngineTextures;
    for (var i = 0; i < textures.length; i++) {
      var tex = textures[i] || {};
      var glBinding = tex.gl || {};
      var texKey = glBinding.uniform || tex.name;
      var loc = texKey in texLocs ? texLocs[texKey] : (texLocs[texKey] = gl.getUniformLocation(info.program, texKey));
      if (!loc) continue;
      var unit = Math.max(0, Math.floor(sceneNumber(glBinding.unit, i)));
      const bindUnit = (t: any, tgt = gl.TEXTURE_2D) => { scenePBRBindTexture(gl, unit, t, tgt); gl.uniform1i(loc, unit); };
      const shadowSlot = sceneSelenaShadowMapSlot(textureCache._gosxSelenaLighting, tex);
      if (shadowSlot !== undefined) { bindUnit(shadowSlot ? shadowSlot.depthTexture : scenePBRPlaceholderShadow(gl, textureCache), gl.TEXTURE_2D_ARRAY); continue; }
      if (tex.engine === "planarReflection" || tex.engine === "opaqueColor" || tex.engine === "opaqueDepth") {
        bindUnit((engineTextures && engineTextures[tex.engine]) || selenaPlaceholderTexture); continue;
      }
      if (sceneWebGLBindElioTexture(gl, unit, loc, material, tex, textureCache, selenaPlaceholderTexture) || sceneDataTextureBind(gl, info, unit, loc, material, tex, selenaPlaceholderTexture)) continue;
      const environmentSlot = sceneWebGLSelenaEnvironmentSlot(material, tex);
      if (environmentSlot) {
        const record = textureCache._gosxSelenaEnvironment?.[environmentSlot], cube = environmentSlot !== "brdf-lut";
        bindUnit(record ? record.texture : (cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture), cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
        continue;
      }
      var url = sceneSelenaTextureURL(material, tex, i), record = url ? scenePBRLoadTexture(gl, url, textureCache, null, undefined, tex.colorSpace) : null, cube = tex.dimension === "cube";
      bindUnit(record?.texture || (cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture), cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
    }
  }

  function scenePBRVertexSlice(source: any, offset: number, count: number, stride: number, scratch: Float32Array) {
    const length = count * stride;
    const start = offset * stride;
    // Float32 draw streams can reach WebGL directly. Views retain their
    // exact bits, including UVs and normals, without a per-vertex copy.
    if (source instanceof Float32Array && Number.isInteger(start) && Number.isInteger(length) &&
        start >= 0 && length >= 0 && start + length <= source.length) {
      return source.subarray(start, start + length);
    }
    for (let i = 0; i < length; i++) {
      scratch[i] = source && source[start + i] !== undefined ? +source[start + i] : 0;
    }
    return scratch.subarray(0, length);
  }

  function sceneWebGLSafeCreatePBRLobeResources(): any {
    return typeof sceneWebGLCreatePBRLobeResources === "function"
      ? sceneWebGLCreatePBRLobeResources()
      : { atlases: new Map(), bake: null, placeholder: null, programs: new Map() };
  }
  function sceneWebGLSafeUploadPBRLobeUniforms(gl: any, uniforms: any, mat: any, textureCache: any, lobeReady: any): number {
    return typeof sceneWebGLUploadPBRLobeUniforms === "function" ? sceneWebGLUploadPBRLobeUniforms(gl, uniforms, mat, textureCache, lobeReady) : 0;
  }

  function createScenePBRRenderer(gl: any, canvas: any) {
    let selectiveBloom = false, lastPostEffects: any[] | null = null;

    const pbrProgram = createScenePBRProgram(gl);
    if (!pbrProgram) {
      return null;
    }

    const program = pbrProgram.program;
    const attribs = pbrProgram.attributes;
    const uniforms = pbrProgram.uniforms;
    const lineProgram = createSceneWebGLProgram(gl);
    const surfaceProgram = createSceneWebGLSurfaceProgram(gl);
    const lineResources = lineProgram && typeof createSceneWebGLResources === "function"
      ? createSceneWebGLResources(gl, lineProgram, surfaceProgram)
      : null;

	    // Skinned PBR program — compiled lazily on first skinned object.
	    var skinnedProgram: any = null;
	    var skinnedProgramFailed = false;
    var detailResources: any = { programs: new Map(), atlases: new Map(), materials: new Map(), bake: null }, lobeResources = sceneWebGLSafeCreatePBRLobeResources();
    var clusteredPBRProgram: any = null, clusteredPBRProgramFailed = false;
    var clusterLightingResources: any = { clusterLightTexture: null, clusterDataTexture: null };
    var detailEnabled = true;
    var customProgramCache = new Map(), selenaSurfacePrograms = new Map();
    var selenaProgramCache = new Map();

    // Shadow program (depth-only shader for shadow pass).
    const shadowProgram = createSceneShadowProgram(gl, false, false);

    // Shadow resources — up to 2 directional light shadow maps.
    // Created lazily on first use, reused across frames.
    var shadowSlots: any[] = [null, null];
    var shadowAtlas = createSceneWebGLShadowAtlas(gl);
    // Static shadow layer passes drawn since mount: the layer is drawn only when its key changes.
    var shadowStaticPassCount = 0;

    // Post-processing pipeline — created lazily when postEffects are present.
    var postProcessor: any = null;
    //
    var skyResources: any = { renderer: null }, oceanResources: any = { renderer: null, failed: false }, terrainResources: any = {};
    var transmissionResources = sceneCreateTransmissionWebGL(gl);
    var frameLinear = false;
    const programPreparation: ScenePBRPreparationHooks = { ensureSelenaProgram, ensureSelenaSurface: (m: any, s: any) => sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, m, s),
      ensureSkinnedProgram, ensureCustomProgram, ensureInstancedProgram, ensurePointsAuthoredGLProgram, ensurePointsProgram, skyResources,
      textureCache: null, placeholder: null, resolveUniform: selenaUniformValue, postProcessor: null, ensureDetail: selectDetailLobeProgram, ensureInstancedDetail: selectInstancedDetailLobeProgram, ensureSoftParticles: () => softParticles.prepare(), ensureShadow: (m: any, kind: string) => { if (kind === "instanced") rigidShadowProgram ||= createSceneShadowProgram(gl, true, false); sceneWebGLWarmShadow(gl, shadowState, m, kind); } };

    // Per-frame shadow state, shared between render() and drawPBRObjectList().
    // Light matrices now live on the per-cascade objects in shadowSlots[s];
    // only the light-index lookup table remains renderer-scoped.
    var shadowLightIndices = [-1, -1];

    // Persistent GPU buffers.
    const positionBuffer = gl.createBuffer();
    const normalBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    const tangentBuffer = gl.createBuffer();
    const jointsBuffer = gl.createBuffer();
    const weightsBuffer = gl.createBuffer();
    const selenaPlaceholderTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, selenaPlaceholderTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    scenePBRTextureParameters(gl, gl.LINEAR);

    // Points program — compiled lazily on first points entry.
    var pointsProgram: any = null;
    // Per-layer authored GLSL program cache: layerID → {program, attrs, uniforms} | {failed:true}
    var pointsAuthoredGLPrograms = new Map();

    // Keep GPU storage at renderer scope: repeated static uploads previously
    // caused particle-heavy scenes to hit Firefox's script watchdog.
    // Geometry uses a typed-array WeakMap and uploads once with STATIC_DRAW.
    // Points use stable IDs plus attribute slots: fresh wrappers reuse VBOs,
    // while replaced arrays delete the old VBO before allocating its successor.
    // Dynamic particles reuse per-entry DYNAMIC_DRAW storage with bufferSubData.
    // Instanced streams retain bit-exact snapshots and upload changed spans.
    // Every owned buffer registers in pointsEntryBuffers for unmount cleanup.
    const staticMeshArrayVBOs = new WeakMap();
    const pointsEntryBuffers = new Set();
    const instancedStreamRecords = new Map();
    var instancedStreamEpoch = 0;
    const crowdAtlasTextures = new Map();
    let crowdProgram: any = null, crowdShadowProgram: any = null, crowdFrame = 0;
    let crowdPaletteUploads = 0, crowdPaletteBytes = 0;
    let crowdCapabilities: any = null, crowdCapabilityError: any = null;
    function prepareCrowdAtlas(atlas: any) {
      let record = crowdAtlasTextures.get(atlas);
      if (record) { record.lastUsed = crowdFrame; return record; }
      if (crowdPaletteBytes + atlas.data.byteLength > 32 * 1024 * 1024) throw new Error("crowd palette residency budget exceeded");
      if (crowdCapabilityError) throw crowdCapabilityError;
      if (!crowdCapabilities) {
        const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        const unit = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) - 1;
        if (gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS) < 1 || unit < gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)) {
          crowdCapabilityError = new Error("crowd palette capability unavailable"); throw crowdCapabilityError;
        }
        crowdCapabilities = { maxSize, unit };
      }
      const { maxSize, unit } = crowdCapabilities;
      if (atlas.width > maxSize || atlas.height > maxSize) throw new Error("crowd palette capability unavailable: texture dimensions");
      try {
        if (!crowdProgram) crowdProgram = createScenePBRInstancedProgram(gl, true);
        if (!crowdShadowProgram) crowdShadowProgram = createSceneShadowProgram(gl, true, true);
        if (!crowdProgram || !crowdShadowProgram) throw new Error("crowd palette shader unavailable");
      } catch (error) {
        crowdCapabilityError = error; throw error;
      }
      const previousActive = gl.getParameter(gl.ACTIVE_TEXTURE);
      const previousFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
      gl.activeTexture(gl.TEXTURE0 + unit);
      const previousBinding = gl.getParameter(gl.TEXTURE_BINDING_2D);
      let texture = null;
      try {
        texture = gl.createTexture();
        if (!texture) throw new Error("crowd palette texture allocation failed");
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, atlas.width, atlas.height, 0, gl.RGBA, gl.FLOAT, atlas.data);
        if (gl.getError() !== gl.NO_ERROR) throw new Error("crowd palette upload failed");
        record = { texture, unit, lastUsed: crowdFrame };
        crowdAtlasTextures.set(atlas, record); crowdPaletteUploads++; crowdPaletteBytes += atlas.data.byteLength;
      } catch (error) {
        if (texture) gl.deleteTexture(texture);
        crowdCapabilityError = error;
        throw error;
      } finally {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, previousBinding);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, Boolean(previousFlip));
        gl.activeTexture(previousActive);
      }
      record.lastUsed = crowdFrame;
      return record;
    }
    function disposeOwnedProgram(record: any) {
      if (!record) return;
      gl.deleteShader(record.vertexShader);
      gl.deleteShader(record.fragmentShader);
      gl.deleteProgram(record.program);
    }
    function disposeCrowdResources() {
      for (const record of crowdAtlasTextures.values()) gl.deleteTexture(record.texture);
      crowdAtlasTextures.clear();
      crowdPaletteBytes = 0;
      for (const cp of [crowdProgram, crowdShadowProgram, crowdMotionProgram, crowdMotionShadowProgram]) {
        disposeOwnedProgram(cp);
      }
      crowdProgram = crowdShadowProgram = null;
      crowdCapabilities = crowdCapabilityError = null;
      crowdMotionProgram = crowdMotionShadowProgram = crowdMotionShaderError = null;
    }
    function bindCrowdJointAttributes(obj: any, attributes: any, allowed: Record<number, boolean>) {
      for (const name of ["joints", "weights"]) {
        const location = attributes[name]; allowed[location] = true;
        bindScenePBRDirectAttribute(obj, name, location, 4, obj.vertices[name]);
      }
    }
    function bindCrowdAtlasAndJoints(batch: any, ip: any, allowed: Record<number, boolean>) {
      const record = prepareCrowdAtlas(batch.atlas);
      gl.activeTexture(gl.TEXTURE0 + record.unit); gl.bindTexture(gl.TEXTURE_2D, record.texture);
      gl.uniform1i(ip.uniforms.crowdAtlas, record.unit); gl.activeTexture(gl.TEXTURE0);
      gl.uniformMatrix4fv(ip.uniforms.crowdParent, false, batch.parent || SHADOW_IDENTITY_MODEL_MATRIX);
      gl.uniform4fv(ip.uniforms.crowdCut, batch.cut || SCENE_NO_CUT);
      bindCrowdJointAttributes(batch.objects[0], ip.attributes, allowed);
    }
    function bindCrowdBatch(batch: any, ip: any, allowed: any) {
      if (!batch.atlas) return;
      bindCrowdAtlasAndJoints(batch, ip, allowed);
      const location = ip.attributes.pose; allowed[location] = true;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "poses", batch.poses));
      gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 12, 0); gl.vertexAttribDivisor(location, 1);
      bindCrowdBatchColors(batch, ip, allowed);
    }
    function finishCrowdBatch(batch: any, ip: any) {
      if (batch.atlas) { gl.vertexAttribDivisor(ip.attributes.pose, 0); gl.disableVertexAttribArray(ip.attributes.pose); }
      finishCrowdBatchColors(ip);
    }

    // Per-agent tints (linear RGBA, 4 floats per agent) as an instance-rate attribute.
    // They upload when the record's colour generation changes, not with every pose revision.
    // The shadow programs have no a_instanceColor and skip this.
    function bindCrowdBatchColors(batch: any, ip: any, allowed: Record<number, boolean>) {
      const location = ip.attributes.instanceColor;
      if (!(location >= 0)) return;
      // The program keeps its uniforms between draws: say "no tint" whenever this batch has none.
      if (!batch.colors || batch.colors.length < batch.count * 4) { gl.uniform1i(ip.uniforms.hasInstanceColor, 0); return; }
      allowed[location] = true;
      const retained = batch._colorUploaded === undefined ? null : touchInstancedStream(batch, 0, "colors");
      let buffer = retained;
      if (!retained || batch._colorUploaded !== batch._colorGeneration) {
        batch._colorUploaded = batch._colorGeneration;
        buffer = uploadInstancedStream(batch, 0, "colors", batch.colors, batch.count * 4);
      }
      bindInstanceColors(ip, buffer);
      gl.uniform1i(ip.uniforms.hasInstanceColor, 1);
    }
    function bindInstanceColors(ip: any, buffer: WebGLBuffer | null, bindings?: SceneWebGLVAOAttributeSpec[]) {
      const location = ip.attributes.instanceColor;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(location, 1);
      bindings?.push({ location, buffer, size: 4, type: gl.FLOAT, divisor: 1 });
    }
    function finishCrowdBatchColors(ip: any) {
      const location = ip.attributes.instanceColor;
      if (!(location >= 0)) return;
      gl.vertexAttribDivisor(location, 0);
      gl.disableVertexAttribArray(location);
    }

    // --- GPU-driven crowd motion batch binding ---
    //
    // Reuses prepareCrowdAtlas for the joint palette texture (identical
    // format to the legacy crowd path); the clip table is a small uniform
    // array (see SCENE_CROWD_MOTION_ATTRIBUTES_GLSL's doc comment), so it
    // needs no texture-unit budget or cache of its own -- just one
    // gl.uniform4fv call per bound batch.
    //
    // SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS and
    // SCENE_CROWD_MOTION_RECORD_FLOATS mirror the same-named constants in
    // animation.ts (a JS-side module this chunk cannot import directly --
    // see that file's "GPU-driven crowd motion" section for why the two
    // chunks share no module graph). scene3d-crowd-motion-glsl-constants.
    // test.mjs asserts the literals stay equal.
    const SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS = 0.25;
    const SCENE_CROWD_MOTION_RECORD_FLOATS = 24;
    // JSON.parse returns the null value with a dynamic type. This keeps the
    // source parseable by the JavaScript-only Scene3D test harness.
    let crowdMotionProgram = JSON.parse("null"), crowdMotionShadowProgram = JSON.parse("null"), crowdMotionShaderError = JSON.parse("null");
    let crowdMotionNow = 0;
    function prepareCrowdMotionShaders() {
      if (crowdMotionProgram && crowdMotionShadowProgram) return true;
      if (crowdMotionShaderError) throw crowdMotionShaderError;
      try {
        if (!crowdMotionProgram) crowdMotionProgram = createScenePBRCrowdMotionProgram(gl);
        if (!crowdMotionShadowProgram) crowdMotionShadowProgram = createSceneShadowMotionProgram(gl);
        if (!crowdMotionProgram || !crowdMotionShadowProgram) throw new Error("crowd motion shader unavailable");
      } catch (error) {
        crowdMotionShaderError = error;
        crowdMotionProgram = crowdMotionShadowProgram = null;
        throw error;
      }
      return true;
    }
    // setCrowdMotionNow is called once per render() (see render()'s top),
    // not per batch or per instance -- the entire point of the GPU-motion
    // path is that advancing time costs one uniform write regardless of how
    // many crowd instances are on screen.
    //
    function setCrowdMotionNow(now: any) { crowdMotionNow = now; }

    // prepareCrowdMotionRecords grows batch.motion to fit batch.count
    // (geometric growth/shrink, matching the legacy transforms/poses buffers
    // above), then copies each instance's _crowdMotion.record into its slot
    // ONLY when that instance was marked dirty since the last call (a new
    // MotionFrame touched it) or the batch's membership/order changed (a
    // JSON scene command added, removed, or reordered an instance --
    // MotionFrame application itself always rejects a membership change, so
    // this is the only other way batch.objects can differ between calls).
    // Dirty flags persist until the next GPU upload. They let a later bind
    // upload only changed instance ranges, even if several snapshots arrive
    // before rendering. batch._motionGeneration advances only on a copy.
    //
    function prepareCrowdMotionRecords(batch: any, ranges: any = null) {
      prepareCrowdAtlas(batch.atlas);
      const stride = SCENE_CROWD_MOTION_RECORD_FLOATS;
      const needed = batch.count * stride;
      let resync = false;
      if (!batch.motion || batch.motion.length < needed || batch.motion.length > Math.max(stride * 8, needed * 4)) {
        let capacity = stride * 8;
        while (capacity < needed) capacity *= 2;
        batch.motion = new Float32Array(capacity);
        batch._motionDirtyFlags = new Uint8Array(capacity / stride);
        resync = true;
      }
      // A crowd batch record lists its agents in batch.members, edited in place
      // by its owner; batch.shape changes when they or their motion records do.
      const members = batch.members || batch.objects;
      if (batch.members) {
        resync = resync || batch._motionShape !== batch.shape || batch._motionCount !== batch.count;
        batch._motionShape = batch.shape; batch._motionCount = batch.count;
      } else {
        if (!resync && (!batch._motionMembers || batch._motionMembers.length !== batch.count)) resync = true;
        if (!resync) for (let i = 0; i < batch.count; i++) if (batch._motionMembers[i] !== members[i]) { resync = true; break; }
      }
      let touched = resync;
      if (resync) batch._motionDirtyFlags.fill(1, 0, batch.count);
      // A caller that knows which slots changed passes [start, end) pairs and
      // the scan skips every other slot.
      const scans = !resync && ranges ? ranges.length : 2;
      for (let r = 0; r < scans; r += 2) {
        const from = !resync && ranges ? Math.max(0, ranges[r]) : 0;
        const to = !resync && ranges ? Math.min(batch.count, ranges[r + 1]) : batch.count;
        for (let i = from; i < to; i++) {
          const motion = members[i]._crowdMotion;
          if (resync || motion.dirty) {
            batch.motion.set(motion.record, i * stride);
            batch._motionDirtyFlags[i] = 1;
            motion.dirty = false;
            touched = true;
          }
        }
      }
      if (touched) {
        batch._motionGeneration = (batch._motionGeneration || 0) + 1;
        if (!batch.members) batch._motionMembers = members.slice();
      }
    }

    // A steady-state bind only touches the stream's retirement epoch. Changed
    // instances form contiguous dirty runs. Keep at most 16 upload calls; for
    // more scattered changes, one covering range costs less CPU call time.
    //
    function crowdMotionStreamBuffer(batch: any) {
      const retained = touchInstancedStream(batch, 0, "motion");
      if (batch._motionUploadedGeneration !== batch._motionGeneration || !retained) {
        const ranges = batch._motionDirtyRanges || (batch._motionDirtyRanges = []);
        ranges.length = 0;
        const flags = batch._motionDirtyFlags;
        for (let i = 0; i < batch.count; i++) {
          if (!flags[i]) continue;
          const start = i;
          while (i + 1 < batch.count && flags[i + 1]) i++;
          ranges.push(start * SCENE_CROWD_MOTION_RECORD_FLOATS, (i + 1) * SCENE_CROWD_MOTION_RECORD_FLOATS);
        }
        if (!retained && !ranges.length) ranges.push(0, batch.count * SCENE_CROWD_MOTION_RECORD_FLOATS);
        if (ranges.length > 32) {
          ranges[1] = ranges[ranges.length - 1];
          ranges.length = 2;
        }
        batch._motionBuffer = uploadInstancedStream(batch, 0, "motion", batch.motion,
          batch.count * SCENE_CROWD_MOTION_RECORD_FLOATS, ranges);
        batch._motionUploadedGeneration = batch._motionGeneration;
        flags.fill(0, 0, batch.count);
      }
      return retained || batch._motionBuffer;
    }

    //
    function bindCrowdMotionBatch(batch: any, ip: any, allowed: any) {
      if (!batch.atlas) return;
      if (batch.clipTable.count > SCENE_CROWD_MOTION_MAX_CLIPS) {
        throw new Error("crowd motion clip table budget exceeded: " + batch.clipTable.count + " > " + SCENE_CROWD_MOTION_MAX_CLIPS);
      }
      bindCrowdAtlasAndJoints(batch, ip, allowed);
      gl.uniform4fv(ip.uniforms.crowdClipTable, batch.clipTable.data);
      gl.uniform1f(ip.uniforms.now, crowdMotionNow);
      gl.uniform1f(ip.uniforms.motionExtrapolationSeconds, SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS);
      const buffer = crowdMotionStreamBuffer(batch);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const stride = SCENE_CROWD_MOTION_RECORD_FLOATS * 4;
      const layout = [
        ["motionPrevPos", 3, 0], ["motionPrevRot", 3, 12], ["motionPrevScale", 3, 24], ["tPrev", 1, 36],
        ["motionNextPos", 3, 40], ["motionNextRot", 3, 52], ["motionNextScale", 3, 64], ["tNext", 1, 76],
        ["animState", 4, 80],
      ];
      (batch._motionAttrs = layout).forEach(([name, components, byteOffset]: any) => {
        const location = ip.attributes[name]; allowed[location] = true;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, components, gl.FLOAT, false, stride, byteOffset);
        gl.vertexAttribDivisor(location, 1);
      });
      bindCrowdBatchColors(batch, ip, allowed);
    }
    //
    function finishCrowdMotionBatch(batch: any, ip: any) {
      if (!batch.atlas) return;
      finishCrowdBatchColors(ip);
      for (const [name] of batch._motionAttrs || []) {
        gl.vertexAttribDivisor(ip.attributes[name], 0);
        gl.disableVertexAttribArray(ip.attributes[name]);
      }
    }

    const rigidBatchRecords = new Map();
    const rigidObjectBatches = new Map();
    const prebuiltRigidBatchRecords = new Map();
    let prebuiltRigidBatchEpoch = 0;
    const meshColorVisibility = new Map();
    var rigidBatchSequence = 0;
    var rigidShadowProgram: any = null;
    var rigidShadowProgramFailed = false;
    var rigidFrameDraws = 0;
    var rigidFrameInstances = 0;
    var rigidFrameShadowDraws = 0;
    // Direct mesh buffers are renderer-owned. GPU handles must never live on
    // shared vertex objects: simultaneous renderers may use different
    // contexts, and context recovery may reuse the same JS `gl` identity
    // after all old handles have been deleted.
    const directMeshAttributeCache = new Map();
    var directMeshAttributeEpoch = 0;
    var retainedMeshBufferStats = {
      liveBytes: 0,
      hits: 0,
      misses: 0,
      uploadCalls: 0,
      uploadBytes: 0,
      allocations: 0,
      rebuilds: 0,
      revisionInvalidations: 0,
      retirements: 0,
    };
    var webGLTelemetryAttributeCache = Object.create(null);
    const staticPointEntries = new Set();
    const activeStaticPointEntries = new Set();
    const staticPointKeyedVBOs = new Map();
    const activeStaticPointKeys = new Set();
    const computeParticles = createSceneWebGLComputePoints(releaseStaticPointEntryBuffers);
    var softParticles = createSceneWebGLSoftParticles(gl), exposureGL = sceneWebGLPostfxAutoExposure(gl), motionHelpers = { attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer, instanced: { geometry: getInstancedGeometry, owner: instancedStreamOwner, prepare: scenePrepareInstancedTransforms, capacity: sceneInstancedAttributeCapacity, renderPass: scenePBRObjectRenderPass, bindPositions: bindInstancedVertexAttribute, upload: uploadInstancedStream, bindMatrices: bindInstanceMatrixAttributes, finish: finishRigidBatchMatrices } };
    var lastPreparedScene: any = null; const frameInput: any = {}, skyDraw: any = {}; // reused each frame
    var webglComputeParticleDrawStats = {
      drawEntries: 0,
      drawInstances: 0,
      drawCalls: 0,
      authoredDrawEntries: 0,
      authoredDrawInstances: 0,
      authoredDrawCalls: 0,
      softDrawCalls: 0,
    };
    // Last string this renderer wrote per compute-particle-stats attribute,
    // so an unchanged 0-valued scene stops re-calling setAttribute every
    // frame. Renderer recreation rebuilds this cache from scratch.
    var lastPublishedComputeParticleAttrs = Object.create(null);
    //
    var lastPublishedComputeParticleMount: any = null;

    // webglRenderTruthStats accumulates OBSERVED GPU actions for one frame.
    // Every field counts something that either happened or provably did not;
    // none of it reflects configuration. Reset at the top of each render() so a
    // stalled renderer publishes zeros instead of a stale healthy-looking
    // snapshot -- a frozen counter that still reads "3 meshes" is exactly the
    // failure mode this module exists to remove.
    var webglRenderTruthStats: any = {
      meshDrawn: 0,
      meshViewCulled: 0,
      meshUndrawable: 0,
      meshMaterialFallback: 0,
      materialFallbacks: [],
      // Retained Selena draws skipped because a declared custom attribute had
      // no matching stream, or a component-count mismatch (see
      // bindSelenaCustomAttributes). Fail-closed, so this counts real misses,
      // never partial draws.
      selenaCustomAttributeSkips: 0,
      pointsSubmitted: 0,
      pointsDrawn: 0,
      pointInstancesSubmitted: 0,
      pointInstancesDrawn: 0,
      postChain: null,
      postDOMRegionBoundedPasses: 0,
      postDOMRegionBoundedSkips: 0,
      postDOMRegionBoundedPixels: 0,
    };

    function resetNumericStats(stats: any) {
      for (const key of Object.keys(stats)) if (typeof stats[key] === "number") stats[key] = 0;
    }
    function resetWebGLRenderTruthStats() {
      resetNumericStats(webglRenderTruthStats);
      webglRenderTruthStats.materialFallbacks.length = 0;
      webglRenderTruthStats.postChain = null;
    }

    // Material keys already reported this renderer's lifetime. A substitution is
    // a per-material fact, not a per-frame one: warning once keeps the console
    // readable at 60fps while still making the FIRST occurrence loud.
    var webglMaterialFallbackWarned = new Set();

    // noteWebGLMaterialFallback records that a mesh drew with a DIFFERENT
    // material than the one the author declared.
    //
    // Silence is the defect here, not the substitution. A renderer that
    // quietly swaps a material reports success and draws the wrong thing, and
    // the only way anyone finds out is by looking at the pixels. Every
    // fallback path therefore lands in the render-truth surface
    // (data-gosx-scene3d-render-mesh-material-fallback plus a decoded detail
    // string) and in the render-truth event journal, and warns once on the
    // console.
    //
    // reason values:
    //   selena-not-usable   material declares shaderBackend "selena" but the
    //                       renderer cannot build a program from it (missing
    //                       GLSL sources, or no shaderLayout.uniformBlock.fields)
    //   selena-compile      the Selena GLSL failed to compile or link
    //   selena-skin-augment the skinned Selena variant could not be augmented
    //   custom-compile      a CustomMaterial shader failed to compile or link
    //   custom-skinned-unsupported  a CustomMaterial on a skinned mesh, which
    //                       has no skinned program variant
    //
    // message is emitted through console.warn once per (reason, material), in
    // the wording style of the existing compile-failure warning.
    function noteWebGLMaterialFallback(reason: any, material: any, message: any) {
      webglRenderTruthStats.meshMaterialFallback += 1;
      var layout = material && material.shaderLayout;
      var label = (layout && typeof layout.material === "string" && layout.material) || (material && material.kind) || "";
      var detail = label ? reason + "@" + label : reason;
      var list = webglRenderTruthStats.materialFallbacks;
      if (list.length < 8 && list.indexOf(detail) < 0) {
        list.push(detail);
      }
      var key = detail + "|" + (material && material.key || "");
      if (webglMaterialFallbackWarned.has(key)) {
        return;
      }
      webglMaterialFallbackWarned.add(key);
      webglRenderTruth().record("material-fallback", detail);
      console.warn(message);
    }

    // webglRenderTruth resolves the shared helpers from 15a-scene-postfx-shared.ts
    // through the global, matching how the WebGPU chunk reaches them, so both
    // renderers publish the SAME attribute names from the same code.
    function webglRenderTruth() { return scenePBRRenderTruth(); }

    function publishWebGLRenderTruth(bundle: any) {
      var mount = canvas && canvas.parentNode ? canvas.parentNode : null;
      if (!mount) return;
      function setTelemetryAttribute(name: string, value: string) {
        if (webGLTelemetryAttributeCache[name] === value) return;
        webGLTelemetryAttributeCache[name] = value;
        mount.setAttribute(name, value);
      }
      setTelemetryAttribute("data-gosx-scene3d-retained-mesh-objects", String(sceneNumber(bundle && bundle.retainedMeshObjectCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-retained-mesh-vertices", String(sceneNumber(bundle && bundle.retainedMeshVertexCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-world-baked-mesh-objects", String(sceneNumber(bundle && bundle.worldBakedMeshObjectCount, 0)));
      setTelemetryAttribute("data-gosx-scene3d-world-baked-mesh-vertices", String(sceneNumber(bundle && bundle.worldBakedMeshVertexCount, 0)));
      var retainedStats = webGLRetainedMeshBufferStats();
      mount.__gosxScene3DRetainedGeometryStats = retainedStats;
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-entries", String(retainedStats.cacheEntries));
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-hits", String(retainedStats.hits));
      setTelemetryAttribute("data-gosx-scene3d-retained-cache-misses", String(retainedStats.misses));
      setTelemetryAttribute("data-gosx-scene3d-retained-upload-bytes", String(retainedStats.uploadBytes));
      setTelemetryAttribute("data-gosx-scene3d-retained-allocations", String(retainedStats.allocations));
      setTelemetryAttribute("data-gosx-scene3d-retained-rebuilds", String(retainedStats.rebuilds));
      setTelemetryAttribute("data-gosx-scene3d-retained-retirements", String(retainedStats.retirements));
      setTelemetryAttribute("data-gosx-scene3d-retained-live-bytes", String(retainedStats.liveBytes));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-draws", String(rigidFrameDraws));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-meshes", String(rigidFrameInstances));
      setTelemetryAttribute("data-gosx-scene3d-rigid-instanced-shadow-draws", String(rigidFrameShadowDraws));
      setTelemetryAttribute("data-gosx-scene3d-webgl-static-shadow-passes", String(shadowStaticPassCount));
      setTelemetryAttribute("data-gosx-scene3d-webgl-static-shadow-layers", String(shadowSlots.filter(function (slot: any) { return slot && slot.staticReady; }).length));
      setTelemetryAttribute("data-gosx-scene3d-bundle-build-cpu-ms", String(sceneNumber(bundle && bundle.bundleBuildCPUms, 0)));
      setTelemetryAttribute("data-gosx-scene3d-planner-cpu-ms", String(sceneNumber(bundle && bundle.plannerTelemetry && bundle.plannerTelemetry.lastPlannerCPUms, 0)));
      setTelemetryAttribute("data-gosx-scene3d-planner-full-vertex-hash-scans", String(sceneNumber(bundle && bundle.plannerTelemetry && bundle.plannerTelemetry.fullVertexHashScans, 0)));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-passes", String(webglRenderTruthStats.postDOMRegionBoundedPasses || 0));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-skips", String(webglRenderTruthStats.postDOMRegionBoundedSkips || 0));
      setTelemetryAttribute("data-gosx-scene3d-webgl-post-dom-region-bounded-pixels", String(webglRenderTruthStats.postDOMRegionBoundedPixels || 0));
      var api = webglRenderTruth();
      if (!api.enabled()) return;
      var meshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0;
      api.publish(mount, {
        backend: "webgl",
        postChain: webglRenderTruthStats.postChain,
        meshSubmitted: meshObjects,
        meshDrawn: webglRenderTruthStats.meshDrawn,
        meshViewCulled: webglRenderTruthStats.meshViewCulled,
        meshUndrawable: webglRenderTruthStats.meshUndrawable,
        meshMaterialFallback: webglRenderTruthStats.meshMaterialFallback,
        materialFallbacks: webglRenderTruthStats.materialFallbacks,
        pointsSubmitted: webglRenderTruthStats.pointsSubmitted,
        pointsDrawn: webglRenderTruthStats.pointsDrawn,
        pointInstancesSubmitted: webglRenderTruthStats.pointInstancesSubmitted,
        pointInstancesDrawn: webglRenderTruthStats.pointInstancesDrawn,
        retainedMeshObjects: sceneNumber(bundle && bundle.retainedMeshObjectCount, 0),
        retainedMeshVertices: sceneNumber(bundle && bundle.retainedMeshVertexCount, 0),
        worldBakedMeshObjects: sceneNumber(bundle && bundle.worldBakedMeshObjectCount, 0),
        worldBakedMeshVertices: sceneNumber(bundle && bundle.worldBakedMeshVertexCount, 0),
        uniformTime: sceneSelenaFrameTime,
      });
    }

    function resetWebGLComputeParticleDrawStats() {
      resetNumericStats(webglComputeParticleDrawStats);
    }

    //
    function publishWebGLComputeParticleStatAttr(mount: any, name: any, value: any) {
      //
      if (mount !== lastPublishedComputeParticleMount) {
        lastPublishedComputeParticleMount = mount;
        lastPublishedComputeParticleAttrs = Object.create(null);
      }
      if (lastPublishedComputeParticleAttrs[name] === value) {
        return;
      }
      lastPublishedComputeParticleAttrs[name] = value;
      mount.setAttribute(name, value);
    }

    function publishWebGLComputeParticleDrawStats() {
      var mount = canvas?.parentNode;
      if (!mount?.setAttribute) return;
      const st = webglComputeParticleDrawStats;
      mount.__gosxScene3DWebGLStats = Object.assign({}, st);
      const p = (k: string, v: number) => publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-" + k, String(v));
      p("draw-entries", st.drawEntries); p("draw-instances", st.drawInstances); p("draw-calls", st.drawCalls);
      p("authored-draw-entries", st.authoredDrawEntries); p("authored-draw-instances", st.authoredDrawInstances); p("authored-draw-calls", st.authoredDrawCalls);
    }

    function ensureStaticArrayVBO(cache: any, typedArray: any) {
      return sceneCachedBuffer(cache, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf: any, data: any) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      });
    }

    function sceneInstancedAttributeCapacity(data: any, components: any) {
      if (!data || typeof data.length !== "number" || components <= 0) {
        return 0;
      }
      return Math.floor(data.length / components);
    }

    // Commands replace JS arrays; own mutable streams by batch ID and revision.
    function uploadInstancedStream(mesh: any, index: any, slot: any, data: any, activeLength = data.length, dirtyRanges: any = null) {
      const record = instancedStreamOwner(mesh, index);
      let stream = record[slot];
      if (!stream) {
        stream = { buffer: gl.createBuffer(), bytes: 0, epoch: 0 };
        record[slot] = stream;
        pointsEntryBuffers.add(stream.buffer);
      }
      stream.epoch = instancedStreamEpoch;
      // A change names instance rows of the stream it describes, not of a culled scratch copy of it.
      const change = data?.buffer === (slot === "colors" ? mesh?._cpuCullScratchColors : mesh?._cpuCullScratchTransforms)?.buffer ? null : slot === "transforms" ? mesh?._gosxTransformChange : slot === "colors" ? mesh?._gosxColorChange : null;
      const sourceIdentity = slot === "transforms" ? mesh?.transforms : slot === "colors" ? mesh?.colors : data;
      return webglUploadInstancedStream(gl, stream, data, activeLength, dirtyRanges, webglInstancedOwnedRevision(mesh, slot, data), uploadChangedInstancedStream, { sourceChange: change, sourceIdentity, stride: slot === "colors" ? 4 : 16 });
    }
    function webglInstancedOwnedRevision(mesh: any, slot: any, data: any): string | null {
      if (!mesh || !data || (slot !== "transforms" && slot !== "colors")) return null;
      const isT = slot === "transforms", r = mesh._instanceStreamRevision;
      if (r > 0 && (isT ? mesh._instanceStreamBuffer : mesh._instanceStreamColorStorage?.colorView) === data) return "i" + r + ":" + data.length;
      const rev = isT ? mesh.transformRevision : mesh.colorRevision;
      return Number.isFinite(rev) && rev > 0 && (isT ? mesh.transforms : mesh.colors) === data ? "r" + rev + ":" + data.length : null;
    }
    function webglUploadInstancedStream(gl: any, stream: any, data: any, activeLength: any, dirtyRanges: any, ownedRev: any, uploadChangedFn: any, sourceOpt?: any): any {
      return sceneWebGLUploadStreamImpl(gl, stream, data, activeLength, dirtyRanges, ownedRev, uploadChangedFn, sourceOpt);
    }
    //
    //

    // Own bit-exact snapshots: fresh equal arrays and camera-only frames skip
    // uploads, while in-place edits submit only the first-to-last changed span.
    //
    function uploadChangedInstancedStream(stream: any, data: any, length: any, allocated: any) {
      let words = stream.words;
      if (!words || words.buffer !== data.buffer || words.byteOffset !== data.byteOffset || words.length !== data.length) {
        words = stream.words = new Uint32Array(data.buffer, data.byteOffset, data.length);
      }
      if (!stream.snapshot) {
        stream.snapshot = new Uint32Array(words.length);
        stream.validLength = 0;
      }
      const snapshot = stream.snapshot;
      if (allocated) {
        snapshot.set(words);
        stream.validLength = words.length;
        return;
      }
      let start = 0, end = length;
      const valid = stream.validLength;
      while (start < end && start < valid && words[start] === snapshot[start]) start++;
      while (end > start && end <= valid && words[end - 1] === snapshot[end - 1]) end--;
      if (end > start) {
        sceneWebGLStreamSubData(gl, start * 4, data, start, end - start);
        for (let i = start; i < end; i++) snapshot[i] = words[i];
      }
      stream.validLength = Math.max(valid, length);
    }

    function instancedStreamOwner(mesh: any, index: number) {
      const key = mesh.id ? "id:" + mesh.id : "index:" + index;
      let owner = instancedStreamRecords.get(key);
      if (!owner) { owner = {}; instancedStreamRecords.set(key, owner); }
      return owner;
    }

    // Crowd batches repack only when their revision changes (_packGeneration),
    // so they upload only then, or when the GPU copy was retired.
    //
    function uploadPackedStream(batch: any, slot: any, data: any, activeLength?: any) {
      const retained = batch._packGeneration === undefined ? null : touchInstancedStream(batch, 0, slot);
      const uploaded = batch._streamUploaded || (batch._streamUploaded = {});
      if (retained && uploaded[slot] === batch._packGeneration) return retained;
      uploaded[slot] = batch._packGeneration;
      return uploadInstancedStream(batch, 0, slot, data, activeLength);
    }

    function touchInstancedStream(mesh: any, index: any, slot: any) {
      const key = mesh.id ? "id:" + mesh.id : "index:" + index;
      const record = instancedStreamRecords.get(key);
      if (record && record[slot]) {
        record[slot].epoch = instancedStreamEpoch;
        return record[slot].buffer;
      }
      return null;
    }

    function retireInstancedStreams() {
      for (const [key, record] of instancedStreamRecords) {
        for (const slot of Object.keys(record)) {
          const stream = record[slot];
          if (stream.epoch !== instancedStreamEpoch) {
            gl.deleteBuffer(stream.buffer);
            pointsEntryBuffers.delete(stream.buffer);
            delete record[slot];
          }
        }
        if (!Object.keys(record).length) instancedStreamRecords.delete(key);
      }
    }

    function bindInstancedVertexAttribute(location: any, data: any, components: any, fallback: any, bindings?: SceneWebGLVAOAttributeSpec[]) {
      if (location < 0) {
        return 0;
      }
      var capacity = sceneInstancedAttributeCapacity(data, components);
      if (capacity <= 0) {
        gl.disableVertexAttribArray(location);
        gl.vertexAttrib4f(location, fallback[0] || 0, fallback[1] || 0, fallback[2] || 0, fallback.length > 3 ? fallback[3] : 1);
        return 0;
      }
      const buffer = ensureStaticArrayVBO(staticMeshArrayVBOs, data);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, components, gl.FLOAT, false, 0, 0);
      bindings?.push({ location, buffer, size: components, type: gl.FLOAT });
      return capacity;
    }

    function sceneDisableUnownedVertexAttribArrays(allowed: any) {
      var maxAttribs = Math.max(0, sceneNumber(sceneCachedGLParameter(gl, gl.MAX_VERTEX_ATTRIBS), 0));
      for (var i = 0; i < maxAttribs; i++) {
        if (allowed && allowed[i]) {
          continue;
        }
        gl.vertexAttribDivisor(i, 0);
        gl.disableVertexAttribArray(i);
      }
    }

    function releaseEntryBufferSlot(entry: any, bufferSlot: any, keySlot: any) {
      if (!entry) return;
      var buf = entry[bufferSlot];
      if (buf) {
        gl.deleteBuffer(buf);
        pointsEntryBuffers.delete(buf);
        entry[bufferSlot] = null;
      }
      if (keySlot) {
        entry[keySlot] = null;
      }
    }

    function releaseStaticPointEntryBuffers(entry: any) {
      if (!entry) return;
      for (const s of ["Pos", "Sizes", "Colors"]) releaseEntryBufferSlot(entry, "_vbo" + s, "_vbo" + s + "Source");
      staticPointEntries.delete(entry);
    }

    function staticPointVBOKey(entry: any, bufferSlot: any) {
      var id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
      return id ? id + ":" + String(bufferSlot || "") : "";
    }

    function staticPointSourceToken(entry: any, keySlot: any, typedArray: any) {
      if (!entry) return typedArray;
      if (keySlot === "_vboPosSource" && entry.positions) return entry.positions;
      if (keySlot === "_vboSizesSource" && entry.sizes) return entry.sizes;
      if (keySlot === "_vboColorsSource" && entry.colors) return entry.colors;
      return typedArray;
    }

    function releaseStaticPointKeyedBuffer(key: any, record: any) {
      if (record && record.buffer) {
        gl.deleteBuffer(record.buffer);
        pointsEntryBuffers.delete(record.buffer);
      }
      if (key) {
        staticPointKeyedVBOs.delete(key);
      }
    }

    function allocStaticPointVBO(typedArray: any) {
      var buf = gl.createBuffer();
      pointsEntryBuffers.add(buf);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, typedArray, gl.STATIC_DRAW);
      return buf;
    }

    function ensureKeyedStaticPointVBO(entry: any, bufferSlot: any, keySlot: any, typedArray: any) {
      var key = staticPointVBOKey(entry, bufferSlot);
      if (!key) return null;
      activeStaticPointKeys.add(key);
      var source = staticPointSourceToken(entry, keySlot, typedArray);
      var byteLength = typedArray && Number.isFinite(typedArray.byteLength) ? typedArray.byteLength : 0;
      var record = staticPointKeyedVBOs.get(key);
      if (!record || !record.buffer || record.source !== source || record.byteLength !== byteLength) {
        releaseStaticPointKeyedBuffer(key, record);
        record = { buffer: allocStaticPointVBO(typedArray), source: source, byteLength: byteLength };
        staticPointKeyedVBOs.set(key, record);
      }
      return record.buffer;
    }

    function ensureStaticPointVBO(entry: any, bufferSlot: any, keySlot: any, typedArray: any) {
      if (!entry || !typedArray) return null;
      var keyed = ensureKeyedStaticPointVBO(entry, bufferSlot, keySlot, typedArray);
      if (keyed) return keyed;
      staticPointEntries.add(entry);
      activeStaticPointEntries.add(entry);
      if (entry[keySlot] !== typedArray || !entry[bufferSlot]) {
        releaseEntryBufferSlot(entry, bufferSlot, keySlot);
        entry[bufferSlot] = allocStaticPointVBO(typedArray);
        entry[keySlot] = typedArray;
      }
      return entry[bufferSlot];
    }

    function releaseInactiveStaticPointBuffers() {
      for (const entry of Array.from(staticPointEntries)) {
        if (!activeStaticPointEntries.has(entry)) {
          releaseStaticPointEntryBuffers(entry);
        }
      }
      activeStaticPointEntries.clear();
      for (const key of Array.from(staticPointKeyedVBOs.keys())) {
        if (!activeStaticPointKeys.has(key)) {
          releaseStaticPointKeyedBuffer(key, staticPointKeyedVBOs.get(key));
        }
      }
      activeStaticPointKeys.clear();
    }

    // Dynamic path: used by compute particle systems whose backing
    // Float32Array is stable in identity but whose contents change every
    // frame. sceneWebGLComputePointsEntries attaches a stable per-record entry
    // shell so entry[slot] persists across calls.
    var pointsViewRepeat = false;
    var viewsPageFov = 0; // the page camera's fov while drawing views

    function ensureDynamicPointsVBO(entry: any, slot: any, typedArray: any) {
      return sceneCachedBuffer(entry, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf: any, data: any, state: any) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        if (!state || state.bytesChanged) {
          gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        } else {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
        }
      }, { slot: slot, dynamic: true });
    }

	    // Instanced PBR program — compiled lazily on first instanced mesh.
	    var instancedProgram: any = null;
	    var instancedProgramFailed = false;

    // Geometry cache: maps "kind:w:h:d:r:s" to generated geometry data.
    var instancedGeometryCache: any = {};

    // Local texture cache for this renderer instance.
    const textureCache: any = Object.assign(new Map(), { _gosxPBRLobeAtlasRes: lobeResources, _gosxSelenaEnvironment: null as { info: number[]; [slot: string]: any } | null, _gosxSelenaLighting: null as any, _gosxSelenaLightingInput: null as any, _sceneTextureEpoch: 0, _gosxGeneration: {
      disposed: false, shadowRevision: 0,
      onResourceReady: function() {
        textureCache._gosxGeneration.shadowRevision++;
        textureCache._sceneTextureEpoch++;
        if (canvas && typeof canvas.dispatchEvent === "function") {
          const event = typeof CustomEvent === "function"
            ? new CustomEvent("gosx:scene3d:resource-ready")
            : { type: "gosx:scene3d:resource-ready" };
          canvas.dispatchEvent(event);
        }
      },
    } });
    function pbrDetailLobeProgram(mat: any, kind: string, builder: () => any) {
      const hasLobes = sceneWebGLMaterialHasPBRLobeMaps(mat);
      if (!hasLobes && !(mat && mat.detail)) return null;
      if (!hasLobes) return sceneWebGLDetailProgram(gl, detailResources, kind); sceneWebGLPBRLobeBakeResources(gl, lobeResources);
      const prog = sceneWebGLPBRLobeProgram(gl, lobeResources, (mat && mat.detail ? "detail:" : "") + kind, builder);
      if (prog && mat && mat.detail && !prog._detailUniformsBound) {
        prog._detailUniformsBound = true;
        Object.assign(prog.uniforms, { detail: gl.getUniformLocation(prog.program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(prog.program, "u_detailAtlas") });
      }
      return prog;
    }

    // Persistent shadow pass state — reuses one GL buffer and one scratch
    // Float32Array across all objects and lights, grown as needed.
    var shadowState: any = {
      buffer: gl.createBuffer(), scratch: null, attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute,
      indices: bindScenePBRDirectIndexBuffer, drawInstancedMeshCasters: drawInstancedShadowCasters, instancedGeometry: getInstancedGeometry,
      batches: rigidObjectBatches, textures: textureCache, drawBatch(batch: any, shader: any, allowed: any) {
        bindAndDrawRigidBatch(batch, shader, allowed); rigidFrameShadowDraws++;
      },
    };
    var shadowHost = {
      pending() { shadowState.pendingMask = true; },
      textures: textureCache, terrain: terrainResources, view: () => ({ camera: _frameCam, height: canvas.height }), dispose: disposeOwnedProgram, attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer,
      surfaceValue: selenaUniformValue, isSelena: sceneSelenaIsMaterial, hasHooks: scenePBRHasCustomHooks, customVertex: scenePBRBuildCustomVertexSource,
      customUniforms(info: any, material: any) {
        info.custom ||= scenePBRCustomUniformLocations(gl, info.program, material.customUniforms);
        uploadCustomUniforms(gl, { customUniforms: info.custom }, material.customUniforms);
      },
      selenaProgram: (material: any, skinned: boolean) => createSceneSelenaProgram(gl, material, skinned),
      // In the order sceneWebGLShadowSelenaBind (shadow-authored-gl.ts) reads.
      selena: () => [scratchSelenaViewProjection, uploadSelenaUniforms, sceneWebGLBindSelenaTextures, selenaPlaceholderTexture, uploadSelenaSkinUniforms, bindSelenaMeshAttribute, bindSelenaSkinAttributes, bindSelenaCustomAttributes],
    };

	    // Pre-allocated scratch buffers for view/projection matrices (Fix 8).
	    var scratchViewMatrix = new Float32Array(16);
	    var scratchProjMatrix = new Float32Array(16);
	    var scratchSelenaViewProjection = new Float32Array(16);
	    // Per-frame clock (seconds) fed to selena materials that declare `param time : float`.
	    // Set once per frame before any selena draw; explicit customUniforms.time still overrides.
	    var sceneSelenaFrameTime = 0, sceneSelenaFrameProximity = 0;

	    // Live per-frame values for Selena `context { ... }` engine inputs: the
	    // camera, key light, ambient, fog, packed lights and both shadow slots
	    // (sceneSelenaFillLighting in 16c2-scene-selena-lighting). Unknown context
	    // names fall through to the material's values; `time` is resolved first.
	    var sceneSelenaFrameContext: any = null;

    function sceneSelenaFrameContextUpdate(cam: any, bundle: any, view: any) { sceneWebGLSyncFrameMeta(textureCache, sceneSelenaFrameTime, bundle); sceneSelenaFrameContext = sceneSelenaFrameLighting(textureCache, cam, view, bundle, shadowSlots, shadowLightIndices, null, "gl"); }
    var identityModelMatrix = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);

    // Per-frame camera cache — set once in render(), reused in
    // drawPBRObjectList and drawInstancedMeshes. Pre-allocated so
    // sceneRenderCamera can mutate in place instead of returning a fresh
    // object each frame. Owned exclusively by this renderer — no other
    // code writes to this reference.
    var _frameCam = {
      x: 0, y: 0, z: 0,
      rotationX: 0, rotationY: 0, rotationZ: 0,
      fov: 0, near: 0, far: 0,
    };
    // Per-frame lights+environment content hash. Computed once at the top
    // of render() and reused by every scenePBRUploadLights call (main,
    // skinned, instanced) so the ~13µs hash cost is paid once per frame
    // instead of three times. Each uniforms struct still keeps its own
    // _lastLightsHash stamp so per-program dirty tracking works.
    var _frameLightsHash = 0, sceneZeroClear4 = new Float32Array(4);

    var scratchBuffers: Record<string, Float32Array> = {};
    function ensureScratch(name: any, length: any) {
      var b = scratchBuffers[name];
      if (!b || b.length < length) b = scratchBuffers[name] = new Float32Array(length);
      return b;
    }

    // Convert a slice of a Float64Array source to Float32Array, reusing scratch.
    function sliceToFloat32(source: any, offset: any, count: any, stride: any, scratchName: any) {
      return scenePBRVertexSlice(source, offset, count, stride, ensureScratch(scratchName, count * stride));
    }

    function uploadCustomUniforms(gl: any, uniforms: any, values: any) {
      const locations = uniforms && uniforms.customUniforms;
      if (!locations || !values || typeof values !== "object") {
        return;
      }
      const names = Object.keys(locations);
      for (var i = 0; i < names.length; i++) {
        const name = names[i];
        const loc = locations[name];
        if (!loc) {
          continue;
        }
        const value = values[name];
        const len = Array.isArray(value) || (value && typeof value.length === "number") ? value.length : 0;
        if (typeof value === "number" || typeof value === "boolean") gl.uniform1f(loc, sceneNumber(value, 0));
        else if (len >= 4) gl.uniform4f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0), sceneNumber(value[3], 0));
        else if (len === 3) gl.uniform3f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0));
        else if (len === 2) gl.uniform2f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0));
      }
    }

    function uploadPBRMaterial(program: any, uniforms: any, material: any, materialIndex: number) {
      uploadMaterial(uniforms, material);
      sceneWebGLSafeSyncMaterialUBO(gl, program, material, materialIndex, textureCache, uniforms._uboLobeMapMask);
    }

    function uploadMaterial(uniforms: any, material: any) {

      const mat = material || {};
      const textureEpoch = textureCache && textureCache._sceneTextureEpoch || 0;
      if (uniforms.transmissionScene) transmissionResources.upload(uniforms, mat, scratchViewMatrix, scratchProjMatrix, selenaPlaceholderTexture);
      // Reuse consecutive material uploads while their texture bindings
      // remain valid. Materials are stable bundle objects; post passes
      // advance the epoch whenever they replace the shared texture units.
      if (uniforms._lastMaterial === material && uniforms._lastMaterialTexturesReady && uniforms._lastMaterialTextureEpoch === textureEpoch) {
        if (textureCache) textureCache._gosxLoadedMask = uniforms._uboLoadedMask;
        uploadCustomUniforms(gl, uniforms, mat.customUniforms);
        return;
      }
      uniforms._lastMaterial = material;
      uniforms._lastMaterialTexturesReady = true;
      uniforms._lastMaterialTextureEpoch = textureEpoch;
      if (!uniforms._hasMaterialUBO) scenePBRUploadLegacyMaterial(gl, uniforms, mat);

      scenePBRBindMaterialTextures(gl, uniforms, mat, textureCache, selenaPlaceholderTexture);
      uploadCustomUniforms(gl, uniforms, mat.customUniforms);
    }

    var screenOIT: any = null; // order-independent transparency while the alpha meshes draw
    function endScreenOIT(pass: string, effects: any[]) {
      if (pass !== "additive" || !screenOIT) return effects;
      const chain = screenOIT.end(effects);
      screenOIT = null;
      return chain;
    }
    // The roughness picture reflections read: the opaque meshes drawn once more.
    function screenSurfaces(on: boolean, effects: any[], w: number, h: number, frame: any) {
      if (on) sceneWebGLScreenFX()?.surfaces(gl, effects, w, h, () => {
        gl.useProgram(program);
        if (frame.drawList) drawPBRObjectList(frame.drawList.opaque, frame.bundle, frame.materials);
        drawInstancedMeshes(gl, frame.bundle, frame.view, frame.projection, "opaque");
      });
    }
    function applyBlendMode(gl: any, renderPass: any) {
      if (renderPass === "overlay") return; // drawOverlayPass owns blend and depth state
      if (renderPass === "alpha" && screenOIT) return screenOIT.blend();
      if (renderPass === "alpha") {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else if (renderPass === "additive") {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      } else {
        gl.disable(gl.BLEND);
      }
    }

    function applyDepthMode(gl: any, renderPass: any) {
      if (renderPass === "overlay") return;
      gl.enable(gl.DEPTH_TEST);
      if (renderPass === "opaque") {
        gl.depthMask(true);
        gl.depthFunc(gl.LEQUAL);
      } else {
        gl.depthMask(false);
        gl.depthFunc(gl.LEQUAL);
      }
    }

    // Renderer-scoped scratch arrays for the per-frame draw list so each
    // render() call doesn't allocate three plain arrays + a result object
    // and then throw them all into the GC nursery. Sort in-place on the
    // persistent arrays; reset length to 0 at the top of each build.
    const _drawListOpaque: any[] = [];
    const _drawListAlpha: any[] = [];
    const _drawListAdditive: any[] = [];
    const _drawListOverlay: any[] = [];
    const _drawListResult = { opaque: _drawListOpaque, alpha: _drawListAlpha, additive: _drawListAdditive, overlay: _drawListOverlay };
    let overlayOnly: any = null; // the one overlay batch drawInstancedMeshes may draw

    // Collect objects into render-pass groups and sort translucent objects
    // by depth (back-to-front). Returns a renderer-scoped scratch object —
    // callers MUST NOT retain the reference across another buildPBRDrawList
    // invocation because the underlying arrays are reused in place.
    function buildPBRDrawList(bundle: any) {
      const objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      _drawListOpaque.length = 0;
      _drawListAlpha.length = 0;
      _drawListAdditive.length = 0;
      _drawListOverlay.length = 0;

      for (var i = 0; i < objects.length; i++) {
        const obj = objects[i];
        // Render truth: split the two reasons an authored mesh never draws.
        // "in the bundle" and "on screen" are different numbers, and conflating
        // them is what let three Selena planes read healthy for two weeks.
        if (!obj || obj.viewCulled) {
          webglRenderTruthStats.meshViewCulled += 1;
          continue;
        }
        if (!Number.isFinite(obj.vertexOffset) || !Number.isFinite(obj.vertexCount) || obj.vertexCount <= 0) {
          webglRenderTruthStats.meshUndrawable += 1;
          continue;
        }
        const mat = materials[obj.materialIndex] || null;
        const pass = scenePBRObjectRenderPass(obj, mat);
        if (pass === "alpha") {
          _drawListAlpha.push(obj);
        } else if (pass === "additive") {
          _drawListAdditive.push(obj);
        } else if (pass === "overlay") {
          _drawListOverlay.push(obj);
        } else {
          _drawListOpaque.push(obj);
        }
      }

      // Sort opaque (coarse depth band + material) and translucent passes.
      if (_drawListOpaque.length > 1) _drawListOpaque.sort(scenePBRDepthMatSort);
      _drawListAlpha.sort(scenePBRDepthSort); _drawListAdditive.sort(scenePBRDepthSort);

      return _drawListResult;
    }

    function uploadSceneFrameTo(u: any, bundle: any, view = scratchViewMatrix, proj = scratchProjMatrix, skipCam?: boolean) {
      if (!skipCam && !u._hasFrameUBO) { gl.uniformMatrix4fv(u.viewMatrix, false, view); gl.uniformMatrix4fv(u.projectionMatrix, false, proj); gl.uniform3f(u.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z); }
      scenePBRUploadExposure(gl, u, bundle.environment, frameLinear);
      scenePBRUploadLights(gl, u, bundle.lights, bundle.environment, _frameLightsHash);
      scenePBRUploadEnvironmentMap(gl, u, bundle.environment, textureCache, shadowSlots, shadowLightIndices); scenePBRUploadEnvironmentSH(gl, u, bundle.lights, bundle.environment);
      const shadowLights = sceneWebGLShadowLights(bundle); scenePBRUploadShadowUniforms(gl, u, shadowSlots, shadowLightIndices, shadowLights, bundle.environment, textureCache); sceneWebGLUploadAreaLights(gl, u, bundle.environment, shadowLightIndices, shadowLights);
    }
    // The upload finds out which environment images have arrived, so it comes
    // before the frame block that reports them: a still scene has no next frame.
    function uploadMeshFrame(bundle: any, view: any, proj: any, hasMeshes: boolean) {
      if (!hasMeshes && !uniforms._uboEnv && !bundle.environment?.ibl && !bundle.environment?.envMap) return;
      gl.useProgram(program);
      uploadSceneFrameTo(uniforms, bundle, view, proj, true);
    }

    function render(bundle: any, viewport: any, frameMeta: any) {
      if (!bundle) {
        return "empty";
      }

      // Several views (a headset's eyes) share one frame: everything that is
      // chosen by camera is chosen by a camera that covers all of them.
      const views = sceneViewsFromMeta(frameMeta);
      viewsPageFov = views ? (views[0] as any).pageFov || sceneRenderCamera(bundle.camera).fov : 0;
      if (views) bundle = Object.assign({}, bundle, { camera: sceneViewsCullCamera(views, bundle.camera) });

      const preparedScene = typeof prepareScene === "function"
        ? prepareScene(bundle, bundle.camera, viewport, lastPreparedScene as any, {
          mount: canvas && canvas.parentNode || null,
          sentinels: canvas && canvas.parentNode && canvas.parentNode.__gosxScene3DSentinels || null,
        })
        : null;
      if (preparedScene) {
        lastPreparedScene = preparedScene;
        bundle = preparedScene.ir || bundle;
        if (canvas && canvas.parentNode) {
          canvas.parentNode.__gosxScene3DCSSDynamic = Boolean(preparedScene.cssDynamic);
        }
      }
      bundle = sceneAtmosphereBundle(bundle, frameMeta);
      detailEnabled = frameMeta?.detailEnabled !== false;
      sceneWebGLPrepareDetailFrame(gl, detailResources, bundle.materials, textureCache);

      programPreparation.textureCache = textureCache; programPreparation.placeholder = selenaPlaceholderTexture; window.__gosx_scene3d_pipeline_idb_cache_api?.watchGL?.(gl, bundle.environment?.pipelineIDBCache);
      scenePBRPrepareBundlePrograms(gl, scenePBRPreparationBundle(bundle, frameMeta, canvas.parentNode), programPreparation); if (frameMeta?.warmup && (frameMeta.warmup.taken = true)) sceneWebGLPrepareWarmup(gl, scenePBRPreparationBundle(Object.assign({}, frameMeta.warmup, { postEffects: sceneWebGLWarmupEffects(frameMeta.warmup.postEffects || [], bundle.environment, frameMeta) }), frameMeta, canvas.parentNode), programPreparation);
      postProcessor = programPreparation.postProcessor;
      if (!scenePBRFrameProgramsReady(gl, program)) return "pending";
      frameInput.preparedScene = preparedScene; frameInput.views = views;
      if (views) return sceneViewsKeepTarget(gl, () => renderFrame(bundle, viewport, frameMeta, frameInput));
      sceneViewsPublishDropped(canvas, []);
      return renderFrame(bundle, viewport, frameMeta, frameInput);
    }

    // renderStaticShadowLayer fits and draws a directional light's static shadow layer, and says whether it drew one. The layer
    // is skipped (the pass hash matches) until the light direction, the map size or a static caster changes. It leaves
    // slot.staticReady true only while the layer holds a map the cascades may leave their static casters out for.
    function renderStaticShadowLayer(bundle: any, shadowProgram: any, slot: any, candidate: any, size: number, sceneBounds: any) {
      var layer = slot.staticCascade;
      slot.staticReady = false;
      if (!layer || !candidate.staticBounds) return 0;
      var raw = sceneShadowStaticLightSpaceMatrix(candidate.light, candidate.staticBounds);
      if (!raw) return 0;
      layer.lightMatrix = raw;
      layer.biasScale = sceneShadowCascadeBiasScale(sceneShadowLightSpaceMatrix(candidate.light, sceneBounds), raw);
      layer.staticLayer = true;
      layer.staticKey = (sceneShadowStaticKey(bundle, candidate.light, size) ^ shadowState.maskKey) >>> 0;
      var before = layer._lastPassHash;
      renderSceneShadowPass(gl, shadowProgram, layer, raw, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch);
      slot.staticReady = layer._lastPassHash === layer.staticKey;
      return slot.staticReady && layer._lastPassHash !== before ? 1 : 0;
    }

    function renderFrame(bundle: any, viewport: any, frameMeta: any, { preparedScene, views }: any) {
      // Optional browser-bench instrumentation brackets complete frame draws.
      resetWebGLRenderTruthStats();
      var perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
      if (perfEnabled) {
        performance.mark("scene3d-render-start");
      }
      resetWebGLComputeParticleDrawStats();

      // Check that this bundle has PBR-compatible data or points.
      const hasPBRData = Boolean(
        bundle.worldMeshPositions &&
        bundle.worldMeshNormals &&
        Array.isArray(bundle.meshObjects) &&
        bundle.meshObjects.length > 0
      );
      const hasPointsData = (Array.isArray(bundle.points) && bundle.points.length > 0) ||
        (Array.isArray(bundle.computeParticles) && bundle.computeParticles.length > 0) || bundle.ribbons?.length > 0;
      const hasInstancedData = Array.isArray(bundle.instancedMeshes) && bundle.instancedMeshes.length > 0, clipJitter = [0, 0];
      const hasLineData = bundle.worldVertexCount > 0 ||
        (Array.isArray(bundle.surfaces) && bundle.surfaces.some(function(surface: any) {
          return surface && !(surface.sourceKind === "html" && !surface.textureReady);
        }));
      beginWebGLDirectMeshBufferFrame(bundle);
      if (!scenePBRHasFrameData(hasPBRData, hasPointsData, hasInstancedData, hasLineData, frameMeta, oceanResources) && !(bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.terrain)) && !skyResources.renderer && !bundle.splats?.length) {
        sweepWebGLDirectMeshBuffers();
        retireInstancedStreams();
        return "empty";
      }

      // --- Camera Matrices ---
      // Hoisted above the shadow pass because CSM cascade-frustum fitting
      // needs the inverse view matrix to reconstruct world-space frustum
      // corners per cascade.
      sceneRenderCamera(bundle.camera, _frameCam);
      const cam = _frameCam;
      const aspect = views ? bundle.camera.aspect : Math.max(0.0001, canvas.width / Math.max(1, canvas.height));
      const viewMatrix = scenePBRViewMatrix(cam, scratchViewMatrix);
      const projMatrix = scenePBRProjectionMatrixForCamera(cam, aspect, scratchProjMatrix);
      sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
      prepareRigidMeshBatches(bundle);
      // Shader and crowd time follow the scene; stateful compute retains wall time.
      sceneSelenaFrameTime = frameMeta?.sceneTime ?? performance.now() / 1000;
      sceneSelenaFrameProximity = Math.max(0, Math.min(1, sceneNumber(bundle.cameraProximity, 0))); window.__gosx_scene3d_terrain_api?.windUpdate(bundle.environment, sceneSelenaFrameTime);
      const batchPrograms = scenePBRPrepareBatchPrograms(gl, rigidObjectBatches, {
        crowdProgram: crowdProgram as any, crowdShadowProgram: crowdShadowProgram as any, rigidShadowProgram, rigidShadowProgramFailed,
        prepareCrowdMotionShaders, ensureInstancedProgram });
      crowdProgram = batchPrograms.crowdProgram; crowdShadowProgram = batchPrograms.crowdShadowProgram;
      rigidShadowProgram = batchPrograms.rigidShadowProgram;
      if (scenePBRProgramsPending(gl)) return "pending";
      // GPU crowd motion uploads this shared clock once per frame.
      setCrowdMotionNow(sceneSelenaFrameTime);

      // --- Shadow Pass ---
      // Identify shadow-casting directional and spot lights (max 2 authored-
      // order slots) and render their depth maps. Reset per-frame shadow state
      // (closure-scoped for drawPBRObjectList access).
      shadowLightIndices[0] = -1; shadowLightIndices[1] = -1;

      if (scenePBRPassReady(gl, shadowProgram)) {
        var lightArray = sceneWebGLShadowLights(bundle);
        // The box that every shadow map of this frame must cover: ordinary
        // meshes, terrain and each instance of an instanced mesh. It reads all
        // instance matrices, so the first map that is drawn fits it, and a
        // frame that draws no map does not.
        const sceneBounds = sceneWebGLShadowFit(bundle);
        var shadowMaxPixels = (typeof bundle.shadowMaxPixels === "number") ? bundle.shadowMaxPixels : 0;
        shadowState.authored ||= window.__gosx_scene3d_shadows_api?.createSceneWebGLAuthoredShadows(gl, shadowHost, sceneWebGLAuthoredShadowKit());

        // Collect eligible lights (max 2) first, then negotiate effective
        // cascade counts against the shared texture budget BEFORE creating
        // slots, fitting matrices, or rendering depth passes. Authored lights
        // are never modified; light.shadowCascades is only a request.
        var shadowCandidates = [], atlasLights = window.__gosx_scene3d_shadows_api?.sceneShadowAtlasLights(bundle) || null;
        for (var li = 0; li < lightArray.length && shadowCandidates.length < sceneWebGLShadowSlotCount(atlasLights); li++) {
          var light = lightArray[li]; if (!sceneWebGLOwnsShadowSlot(light, atlasLights, li)) continue;
          var kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "", isSpot = kind === "spot";
          if (kind !== "directional" && !isSpot) continue;

          // Validate a spot's one-map projection before it can consume either
          // an authored-order slot or texture budget. Unsupported wide cones
          // and malformed projections therefore cannot crowd out a later
          // valid light.
          var validatedMatrix = null;
          if (isSpot) {
            validatedMatrix = sceneShadowLightSpaceMatrix(light, sceneBounds());
            if (!validatedMatrix) continue;
          }
          shadowCandidates.push({
            lightIndex: li,
            light: light,
            staticBounds: isSpot ? null : sceneShadowComputeBounds(bundle, true),
            requestedCascades: isSpot
              ? 1
              : Math.max(1, Math.min(4, (light.shadowCascades | 0) || 1)),
            requestedSize: Math.max(256, Math.min(4096, sceneNumber(light.shadowSize, 256))),
          });
        }

        shadowState.maskKey = sceneShadowMaskKey(bundle, textureCache._gosxGeneration.shadowRevision, shadowCandidates.length + Number(!!atlasLights) > 0);
        var negotiatedCounts = shadowCandidates.length > 0
          ? scenePBRNegotiateShadowCascades(
              shadowCandidates.map(function (c) { return c.requestedCascades; }),
              bundle.environment,
              scenePBRMaxTextureUnits(gl))
          : [];

        for (var candIdx = 0; candIdx < shadowCandidates.length; candIdx++) {
          var candidate = shadowCandidates[candIdx];
          var effectiveCascades = negotiatedCounts[candIdx] | 0;
          var staticLayers = sceneShadowStaticLayerCount(candidate, effectiveCascades);
          var candidateSize = resolveShadowSize(candidate.requestedSize, shadowMaxPixels, effectiveCascades + staticLayers);

          // Reallocate per-cascade resources whenever the budget or the
          // authored request changes the effective count. A zero effective
          // count disposes the slot and disables it — no stale resources,
          // no depth passes, no advertised-but-unbindable cascade count.
          if (shadowSlots[candIdx] && sceneShadowSlotStale(shadowSlots[candIdx], candidateSize, effectiveCascades, staticLayers)) {
            disposeShadowSlot(gl, shadowSlots[candIdx]);
            shadowSlots[candIdx] = null;
          }
          if (effectiveCascades <= 0) {
            shadowLightIndices[candIdx] = -1;
            continue;
          }
          shadowSlots[candIdx] = sceneWebGLShadowSlot(gl, shadowSlots[candIdx], candidateSize, effectiveCascades, staticLayers);

          shadowLightIndices[candIdx] = candidate.lightIndex;
          if (sceneWebGLShadowHeld(shadowSlots[candIdx], bundle.expensivePassCadence, canvas)) continue;

          // Fit per-cascade matrices for the EFFECTIVE count: the full
          // camera range (near..far) is re-split into N ranges, and a single
          // remaining cascade uses the legacy full-scene fit, so reduced
          // counts never truncate far coverage.
          computeShadowSlotCascadeMatrices(candidate.light, shadowSlots[candIdx], sceneBounds(),
            viewMatrix, cam.fov, aspect, cam.near, cam.far);

          // The static layer first: drawn only when its key (light direction, size, static casters) changed.
          var staticSlot = shadowSlots[candIdx];
          shadowStaticPassCount += renderStaticShadowLayer(bundle, shadowProgram, staticSlot, candidate, candidateSize, sceneBounds());
          // One depth pass per EFFECTIVE cascade; unbudgeted cascades are
          // never drawn.
          for (var ci2 = 0; ci2 < shadowSlots[candIdx].numCascades; ci2++) {
            var cascade = shadowSlots[candIdx].cascades[ci2];
            cascade.skipStatic = staticSlot.staticReady;
            renderSceneShadowPass(gl, shadowProgram, cascade, cascade.lightMatrix, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch);
          }
        }

        // Dispose slots whose light disappeared this frame so GPU resources
        // follow the effective allocation.
        for (var staleSlot = shadowCandidates.length; staleSlot < shadowSlots.length; staleSlot++) {
          if (shadowSlots[staleSlot]) {
            disposeShadowSlot(gl, shadowSlots[staleSlot]);
            shadowSlots[staleSlot] = null;
          }
          shadowLightIndices[staleSlot] = -1;
        }
        shadowAtlas.pass(atlasLights, shadowSlots, bundle, shadowMaxPixels, { camera: cam, view: viewMatrix, aspect, fit: sceneBounds, spotMatrix: sceneShadowLightSpaceMatrix, cascadeMatrices: computeShadowSlotCascadeMatrices }, function (record: any, matrix: any) { renderSceneShadowPass(gl, shadowProgram, record, matrix, bundle, shadowState, bindScenePBRDirectShadowCaster, drawRigidShadowBatch); });
      }

      // --- Main Render Pass ---

      var postEffects = Array.isArray(bundle.postEffects) ? bundle.postEffects : [];
      postEffects = sceneSpecularBloomEffects(bundle, postEffects, "webgl", hasLineData || bundle.points?.length > 0 || !!(bundle.waterSystems && bundle.waterSystems.length) || !!(bundle.environment && (bundle.environment.ocean || bundle.environment.clouds)) || sceneWebGLSpecularUnsupported(gl, frameMeta), canvas.parentNode); postEffects = sceneTransmissionEffects(postEffects, bundle.environment, bundle);
      var hasTransmission = sceneTransmissionPresent(bundle);
      var transmissionSettings = sceneTransmissionSettings(frameMeta, canvas.parentNode);
      if (views) postEffects = sceneViewsKeepPost(canvas, bundle, sceneWebGLScreenChain(postEffects, bundle.environment), hasTransmission && transmissionSettings.screen);
      lastPostEffects = postEffects; selectiveBloom = sceneSpecularBloomRequested(postEffects);
      var postFXMaxPixels = typeof bundle.postFXMaxPixels === "number" ? bundle.postFXMaxPixels : 0;
      transmissionSettings.screen = transmissionSettings.screen && hasTransmission && !views;
      postEffects = scenePBRSuppressedEdgeEffects(gl, frameMeta, transmissionSettings.screen ? sceneTransmissionEffects(postEffects, bundle.environment) : postEffects); if (!views) postEffects = sceneWebGLScreenChain(postEffects, bundle.environment);
      const canvasFXAAFallback = !views && scenePBRPostCanvasAntialiasFallback.has(gl) && postEffects.length === 0;
      if (canvasFXAAFallback) {
        postEffects = scenePBRCanvasFXAAEffects;
        postFXMaxPixels = canvas.width * canvas.height;
      }
      var usePostProcessing = postEffects.length > 0;
      frameLinear = usePostProcessing && sceneFrameLinear(postEffects);

      // renderW/renderH reflect the actual render target. When postfx is
      // active with a cap, these may be smaller than canvas dims. All
      // viewport-dependent shader uniforms (u_viewportHeight, etc.) and
      // the main gl.viewport call must use render dims, not canvas dims.
      var renderW = canvas.width;
      var renderH = canvas.height;
      var renderTarget = sceneWebGLRenderTarget(canvas, null);

      if (usePostProcessing) {
        textureCache._sceneTextureEpoch++;
        var scaled = postProcessor.begin(canvas.width, canvas.height, postFXMaxPixels, selectiveBloom, frameLinear, sceneWebGLPostSamples(gl, views, canvasFXAAFallback, frameMeta), frameMeta);
        renderW = scaled.width;
        renderH = scaled.height;
        renderTarget = Object.assign({}, scaled, { linear: frameLinear });
        var requestedPostAA = sceneWebGLRequestedPostAA(postEffects, frameMeta);
        var temporalRequested = requestedPostAA.temporalRequested, spatialRequested = requestedPostAA.spatialRequested;
        var temporalActive = false;
        if (temporalRequested || requestedPostAA.motionRequested) {
          temporalActive = sceneWebGLPrepareTemporal(postProcessor, postEffects, projMatrix, viewMatrix, frameMeta?.compositeOverWater !== true, bundle.lights, clipJitter);
          if (temporalActive) sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
        } else postProcessor.resetTemporal();
        var antialiasing = temporalActive ? "taa" : temporalRequested || spatialRequested ? "fxaa" : "none";
        if (canvas.parentNode && canvas.parentNode.getAttribute("data-gosx-scene3d-antialiasing") !== antialiasing) canvas.parentNode.setAttribute("data-gosx-scene3d-antialiasing", antialiasing);
      } else if (postProcessor) {
        postProcessor.releaseSpecular();
        postProcessor.resetTemporal();
      }

      sceneWebGLSyncElioGraphs(gl, oceanResources, bundle, cam, textureCache, sceneSelenaFrameTime, false); sceneWebGLInitEngineTextures(textureCache);
      // Planar and screen reflections copy a full-canvas capture, and soft particles sample its depth; views have neither.
      if (!views) renderTarget = sceneOceanWebGLBegin(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, target: renderTarget, width: renderW, height: renderH });
      transmissionSettings.screen = transmissionResources.prepare(renderW, renderH, Boolean(renderTarget.hdrSupported), transmissionSettings);
      // Compute the lights+environment content hash ONCE per frame and
      // reuse it across every scenePBRUploadLights call (main program,
      // skinned program on switch, instanced program). The hash is ~13µs
      // per call on typical fixtures; computing it 3× per frame was
      // burning ~26µs of overhead relative to a single-shot hoist.
      // Per-program dirty tracking is still preserved via the uniforms
      // stamp — the shared hash just tells each call site whether the
      // content changed since the last time THAT program was uploaded.
      //
      // Lives outside the `if (hasPBRData)` block below because
      // drawInstancedMeshes also uses _frameLightsHash and must see a
      // correct value even on scenes that have no PBR mesh data.
      _frameLightsHash = scenePBRLightsHash(bundle.lights, bundle.environment);

      const drawList = hasPBRData ? (preparedScene && preparedScene.pbrPasses
        ? preparedScene.pbrPasses : buildPBRDrawList(bundle)) : null;
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      // Particle simulation steps once per frame; each view draws the same result.
      var frameTimeSeconds = performance.now() / 1000;
      const computePoints = sceneWebGLComputePointsEntries(computeParticles, bundle.computeParticles, frameTimeSeconds);
      // The camera the frame was planned with; a view replaces it while it draws.
      const near = cam.near, far = cam.far;
      sceneViewsEach(views, (viewIndex) => {
        pointsViewRepeat = viewIndex > 0;
      if (views) {
        renderTarget = sceneViewsBeginEye(views[viewIndex], viewIndex, near, far, viewMatrix, projMatrix, cam);
        renderW = renderTarget.width; renderH = renderTarget.height;
      }
      const eye: any = renderTarget.eye;
      // Resize viewport to the render target (scaled when postfx caps are active).
      gl.bindFramebuffer(gl.FRAMEBUFFER, renderTarget.framebuffer); sceneViewsSetRect(gl, renderTarget, renderW, renderH);

      // Clear — "transparent" clears to fully transparent for alpha compositing.
      const implicitOutput = frameLinear && postEffects.find((effect: any) => effect.implicit);
      var bg = sceneRenderBackground(bundle.background, renderTarget.hdrSupported ? implicitOutput : null);
      // RGBA8 cannot store the inverse HDR clear. Mark untouched pixels with
      // zero alpha and restore the authored background in the output pass.
      if (implicitOutput && !renderTarget.hdrSupported) {
        implicitOutput.background = bg.slice();
        bg[3] = 0;
      }

      if (frameMeta?.compositeOverWater !== true) {
        // Fullscreen post passes disable depth writes. Clear must restore the
        // write mask first, or last frame's glass occludes this frame's opaque
        // transmission capture even though the color attachment was cleared.
        gl.depthMask(true);
        gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        if (selectiveBloom) gl.clearBufferfv(gl.COLOR, 1, sceneZeroClear4);
      }

      skyDraw.canvas = canvas; skyDraw.textureCache = textureCache; skyDraw.placeholder = selenaPlaceholderTexture; skyDraw.environment = bundle.environment; skyDraw.meta = frameMeta; skyDraw.view = viewMatrix; skyDraw.target = renderTarget; skyDraw.camera = cam; skyDraw.aspect = aspect; skyDraw.linear = frameLinear;
      sceneViewsSymmetric(gl, renderTarget, renderW, renderH, () => sceneWebGLDrawSky(gl, skyResources, skyDraw));

      // Refresh the Selena context-injection state (cameraPos/sunDir/
      // sunColor/ambient) — also outside `if (hasPBRData)`, so scenes whose
      // meshes are ALL Selena-dressed still get live context.
      sceneSelenaFrameContextUpdate(cam, bundle, viewMatrix);

      const viewProjMatrix = sceneMat4Multiply(projMatrix, viewMatrix, scratchSelenaViewProjection);
      uploadMeshFrame(bundle, viewMatrix, projMatrix, hasPBRData);
      // UBO synchronization also serves instanced, terrain, and crowd-only frames.
      bundle._gosxUBOFrameMeta = Object.assign({ exposure: uniforms._lastExposure, toneMapMode: uniforms._lastToneMapMode }, uniforms._uboEnv);
      sceneWebGLSafeSyncFrameUBO(gl, program, viewMatrix, projMatrix, cam, bundle, frameLinear);
      sceneWebGLSafeSyncLightsUBO(gl, program, bundle.lights, bundle.environment);
      // Only activate PBR mesh program if there are mesh objects to draw.
      if (hasPBRData) {
      if (!uniforms._hasFrameUBO) { gl.uniformMatrix4fv(uniforms.viewMatrix, false, viewMatrix); gl.uniformMatrix4fv(uniforms.projectionMatrix, false, projMatrix); gl.uniform3f(uniforms.cameraPosition, cam.x, cam.y, cam.z); }
      applyBlendMode(gl, "opaque");
      applyDepthMode(gl, "opaque");
      drawPBRObjectList(drawList.opaque, bundle, materials, frameMeta?.frameRequest, true);
      } // end if (hasPBRData)
      const extraCfg = { environment: bundle.environment, camera: cam, viewProj: viewProjMatrix, height: renderH, uniforms: scenePBRCacheBaseUniforms, fragment: () => scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE), program, mount: canvas.parentNode, textureCache, prepare: (u: any, m: any) => { uploadSceneFrameTo(u, bundle, viewMatrix, projMatrix); uploadMaterial(u, m); } };
      drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "opaque"); window.__gosx_scene3d_terrain_api?.webgl(terrainResources, gl, Object.assign({ time: sceneSelenaFrameTime, load: scenePBRLoadTexture }, extraCfg)); screenSurfaces(usePostProcessing && !views, postEffects, renderW, renderH, { drawList, bundle, materials, view: viewMatrix, projection: projMatrix });
      const oceanReflection = views ? null : sceneOceanWebGLCapture(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, width: renderW, height: renderH, view: viewMatrix, proj: projMatrix, linear: frameLinear, resolve: renderTarget.resolve, draw: (v = viewMatrix,p = projMatrix) => sceneOceanWebGLLoaded().drawOpaque(gl, { program, uniforms, bundle, materials, camera: cam, linear: frameLinear, view: viewMatrix, proj: projMatrix, list: drawList || {opaque: []}, visibility: meshColorVisibility, batches: rigidObjectBatches, draw: (list: any[] = []) => { sceneWebGLCullOff = true; drawPBRObjectList(list, bundle, materials); sceneWebGLCullOff = false; } }, v, p) });
      sceneWebGLSyncEngineTextures(textureCache, oceanReflection, null);
      sceneOceanWebGLFrame(oceanResources, gl, { reflection: oceanReflection, environment: bundle.environment, camera: cam, view: viewMatrix, proj: projMatrix, timeSeconds: sceneSelenaFrameTime, quality: frameMeta?.oceanTier,
        meta: frameMeta, aspect, linear: frameLinear, reuseSimulation: viewIndex > 0, textureCache: textureCache, placeholder: selenaPlaceholderTexture, mount: canvas.parentNode });
      // Shared water must be present in the opaque capture sampled by glass.
      scenePBRCompositePass(gl, frameMeta, renderTarget);
      // Crowds and translucent meshes select their own programs. Water and
      // the composite pass may have overwritten the material texture units.
      window.__gosx_scene3d_crowd_api?.webgl(gl, Object.assign({ proj: projMatrix, time: bundle.timeSeconds }, extraCfg)); window.__gosx_scene3d_hair_sss_wgpu_api?.drawHairWebGL?.(gl, { config: bundle.environment?.hairSSS, lights: bundle.lights, viewProj: viewProjMatrix, eye: cam, linear: frameLinear, frame: bundle._gosxUBOFrameMeta, program });
      if (bundle.environment && bundle.environment.ocean || scenePBRHasComposite(frameMeta)) textureCache._sceneTextureEpoch++;

      if (transmissionSettings.screen) { transmissionResources.capture(renderTarget); sceneWebGLSyncEngineTextures(textureCache, null, transmissionResources); }
      sceneTransmissionPublish(canvas.parentNode, hasTransmission ? transmissionSettings.screen ? "screen" : "environment" : "none");

      screenOIT = sceneWebGLScreenOIT(gl, usePostProcessing, views, postEffects, renderTarget, renderW, renderH); for (const pass of ["alpha", "additive"]) {
        postEffects = endScreenOIT(pass, postEffects); if (drawList && drawList[pass].length > 0) {
          applyBlendMode(gl, pass); applyDepthMode(gl, pass);
          drawPBRObjectList(drawList[pass], bundle, materials, frameMeta?.frameRequest);
        }
        drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, pass);
      }

      if (lineResources && hasLineData) {
        // meshObjects:false — drawPBRObjectList above already drew every mesh
        // with its OWN program (PBR, CustomMaterial or Selena). The legacy
        // world path is used here only for line segments and HTML surfaces.
        // Without this scope it re-drew each untextured mesh with the flat
        // world program on top of the correct draw, silently replacing an
        // authored Selena surface with its companion material's base color.
        // PBR passes changed GL state without updating the legacy cache.
        lineResources.stateCache.blendMode = "";
        lineResources.stateCache.depthMode = "";
        // The legacy line and surface programs project from a camera too.
        const lineBundle = scenePBRLineBundle(bundle, renderTarget, frameMeta);
        sceneViewsDrawLines(gl, Object.assign(renderTarget, { clipJitter }), renderW, renderH, lineBundle, lineResources);
      }

      // Draw points entries (after meshes, before post-processing).
      drawOverlayPass(gl, drawList, bundle, viewMatrix, projMatrix, materials, frameMeta);
      activeStaticPointEntries.clear();
      activeStaticPointKeys.clear();
      drawPointsEntries(gl, Array.isArray(bundle.points) ? bundle.points : [], bundle.environment, viewMatrix, projMatrix, sceneSelenaFrameTime, renderH);
      softParticles.beginFrame(views ? null : renderTarget, renderW, renderH); drawPointsEntries(gl, computePoints, bundle.environment, viewMatrix, projMatrix, frameTimeSeconds, renderH);
      releaseInactiveStaticPointBuffers(); window.__gosx_scene3d_ribbon_api?.webgl(gl, { ribbons: bundle.ribbons, view: viewMatrix, proj: projMatrix, height: canvas.clientHeight && !eye ? canvas.clientHeight : sceneViewsRibbonFallback(canvas, eye, renderH, viewsPageFov, projMatrix), program }); (window as any).__gosx_scene3d_splat_api?.drawWebGL?.(gl, { owner: gl, canvas, bundle, camera: cam, view: viewMatrix, proj: projMatrix, width: renderW, height: renderH, program, frameMeta: sceneViewsRepeatMeta(frameMeta, viewIndex) }); // Ribbons (ribbon.ts); screen widths are CSS pixels, so the height is the displayed canvas height, not the render target's; it skips an empty list and rebinds program
      }); // every view

      publishWebGLComputeParticleDrawStats();

      if (!views) sceneOceanWebGLLoaded()?.end(oceanResources, renderW, renderH);

      // Apply post-processing chain if active.
      if (usePostProcessing && postProcessor) {
        var velocityView = postProcessor.temporalMotion(bundle, motionHelpers);
        exposureGL.apply(renderTarget, renderW, renderH, bundle.environment, cam);
        var postResult = postProcessor.apply(postEffects, renderW, renderH, canvas.width, canvas.height, cam, { projection: projMatrix, view: viewMatrix, lights: bundle.lights, environment: bundle.environment, camera: cam, viewProj: scratchSelenaViewProjection, meta: frameMeta, velocityView, ...window.__gosx_scene3d_shadows_api?.sceneWebGLFogShadows(shadowSlots, shadowLightIndices, bundle) });
        // Post passes replace material texture bindings, including unit zero.
        textureCache._sceneTextureEpoch++;
        if (postResult && postResult.postChain) {
          webglRenderTruthStats.postChain = postResult.postChain;
        }
        if (postResult) {
          webglRenderTruthStats.postDOMRegionBoundedPasses = sceneNumber(postResult.postDOMRegionBoundedPasses, 0);
          webglRenderTruthStats.postDOMRegionBoundedSkips = sceneNumber(postResult.postDOMRegionBoundedSkips, 0);
          webglRenderTruthStats.postDOMRegionBoundedPixels = sceneNumber(postResult.postDOMRegionBoundedPixels, 0);
        }
        // The next frame selects its program before uploading mesh uniforms.
      } else if (webglRenderTruth().enabled()) {
        // A scene with NO authored post effects publishes an empty chain, not
        // a stale one from a previous bundle. "post-authored=0" and
        // "post-authored=1, post-dispatched=0" must never look alike.
        webglRenderTruthStats.postChain = [];
      }
      sweepWebGLDirectMeshBuffers(); window.__gosx_scene3d_elio_synth_api?.fillTextures(gl, textureCache, bundle.environment?.elioSynth);
      publishWebGLRenderTruth(bundle);

      if (perfEnabled) {
        performance.mark("scene3d-render-end");
        performance.measure("scene3d-render", "scene3d-render-start", "scene3d-render-end");
        // Clean up marks so they don't accumulate across frames. Measures
        // are consumed by the page's PerformanceObserver; leaving a short
        // tail of unconsumed measures is fine — the browser caps the buffer.
        performance.clearMarks("scene3d-render-start");
        performance.clearMarks("scene3d-render-end");
      }
      return "submitted";
    }

	    // Ensure the skinned PBR program is compiled (lazy init).
	    function ensureSkinnedProgram() {
	      if (skinnedProgram) return scenePBRUsableProgramInfo(skinnedProgram);
	      if (skinnedProgramFailed) return null;
	      skinnedProgram = createScenePBRSkinnedProgram(gl);
	      if (!skinnedProgram) {
	        skinnedProgramFailed = true;
	        console.warn("[gosx] Skinned PBR failed.");
	      }
	      return skinnedProgram;
	    }

    function ensureCustomProgram(material: any, skinned = false) {
      return skinned ? null : scenePBREnsureCustomProgram(gl, customProgramCache, material);
    }

    function ensureSelenaProgram(material: any, skinned: any) {
      return scenePBREnsureSelenaProgram(gl, selenaProgramCache, material, skinned, selectiveBloom);
    }

    // reportWebGLMeshMaterialFallback classifies why an authored shader material
    // is about to draw with the built-in PBR shader, and routes that fact into
    // the render-truth surface plus one console warning per material.
    //
    // Called on EVERY frame that draws through a fallback, not only on the frame
    // that first discovered it: ensureSelenaProgram / ensureCustomProgram cache
    // their failures, so a compile-time-only counter reads zero forever after
    // the first frame while the framebuffer keeps showing the wrong material.
    function reportWebGLMeshMaterialFallback(material: any, skinned: any) {
      // Cheap gate first. Most materials declare no authored shader at all and
      // must not pay for the classification below on every object of every
      // frame; all four fields are empty strings or null on a plain PBR
      // material, so this short-circuits on the first read.
      if (!material || (!material.shaderBackend && !material.customVertex && !material.customFragment && !material.customUniforms)) {
        return;
      }
      var tail = skinned
        ? "; object will use the standard skinned PBR shader."
        : "; object will use the standard PBR shader.";
      if (material.shaderBackend === "selena") {
        if (!sceneSelenaIsMaterial(material)) {
          // The material DECLARES Selena but the renderer cannot build a
          // program from it: no GLSL sources, or no shaderLayout with a
          // uniformBlock.fields array. Nothing failed to compile, so the
          // compile warning never fired and this substitution was completely
          // silent.
          noteWebGLMaterialFallback("selena-not-usable", material,
            "[gosx] Selena material is incomplete for the WebGL backend" + tail);
          return;
        }
        if (skinned) {
          noteWebGLMaterialFallback("selena-skin-augment", material,
            "[gosx] Skinned Selena shader compile/augment failed" + tail);
          return;
        }
        noteWebGLMaterialFallback("selena-compile", material,
          "[gosx] Selena shader compilation failed" + tail);
        return;
      }
      if (!scenePBRHasCustomHooks(material)) {
        return;
      }
      if (skinned) {
        // ensureCustomProgram is never consulted for skinned draws: there is no
        // skinned variant of the CustomMaterial program. The object still draws
        // with a material the author did not write.
        noteWebGLMaterialFallback("custom-skinned-unsupported", material,
          "[gosx] CustomMaterial has no skinned variant" + tail);
        return;
      }
      noteWebGLMaterialFallback("custom-compile", material,
        "[gosx] CustomMaterial shader compilation failed" + tail);
    }

    function webGLSelenaObjectModelMatrix(obj: any) {
      if (obj && obj.directVertices === true) {
        return obj.modelMatrix || identityModelMatrix;
      }
      return identityModelMatrix;
    }

    function selenaUniformValue(material: any, layout: any, field: any, owner: any) {
      var name = field && field.name;
      if (name === "mvp") return scratchSelenaViewProjection;
      if (name === "modelMatrix") return webGLSelenaObjectModelMatrix(owner);
      if (name === "normalMatrix") return owner && owner.directVertices === true
        ? sceneAffineNormalMatrix(webGLSelenaObjectModelMatrix(owner))
        : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // time is a reserved auto-uniform (like mvp/normalMatrix): forced BEFORE
      // customUniforms so a declared `param time` — whose compiled default ships
      // in customUniforms via selenaDefaultUniforms — can't shadow the clock.
      var autoUniform = sceneSelenaAutoUniformValue(name, sceneSelenaFrameTime, sceneSelenaFrameProximity); if (autoUniform !== undefined) return autoUniform;
      // Engine context fields resolve to live per-frame scene state (see
      // sceneSelenaFrameContextUpdate); other names fall through below.
      var lightingValue = sceneSelenaLightingValue(sceneSelenaFrameContext, field); if (lightingValue !== undefined) return lightingValue;
      if (field && field.class === "context" && name === "environmentInfo") {
        const environment = textureCache._gosxSelenaEnvironment;
        return environment ? environment.info : [0, 0, 0, 0];
      }
      var values = material && material.customUniforms;
      if (values && typeof values === "object" && Object.prototype.hasOwnProperty.call(values, name)) {
        return values[name];
      }
      return selenaPostFallbackUniformValue(material, layout, field);
    }

    function uploadSelenaUniforms(gl: any, info: any, material: any, owner: any) {
      var layout = info && info.layout;
      var fields = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)
        ? layout.uniformBlock.fields
        : [];
      for (var i = 0; i < fields.length; i++) {
        var field = fields[i] || {};
        var loc = info.uniforms && info.uniforms[field.name];
        if (!loc) continue;
        var value = selenaUniformValue(material, layout, field, owner);
        sceneSelenaUploadUniform(gl, loc, field.type, value, field.count);
      }
    }


    function bindMeshStream(buffer: any, location: any, size: any, data: any) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data instanceof Float32Array ? data : new Float32Array(data), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    }

    function bindSelenaMeshAttribute(gl: any, info: any, name: any, obj: any, bundle: any, offset: any, count: any, directVertices: any) {
      var attr = info && info.attributes && info.attributes[name];
      if (!attr || attr.loc < 0) return;
      var directKey = sceneWebGLDirectAttrKey(name);
      var direct = directVertices ? scenePBRDirectAttribute(obj.vertices, directKey, count, attr.size) : null;
      if (bindScenePBRDirectAttribute(obj, directKey, attr.loc, attr.size, direct)) {
        return;
      }
      if (name === "position") {
        var positions = sliceToFloat32(bundle.worldMeshPositions, offset, count, 3, "positions");
        bindMeshStream(positionBuffer, attr.loc, 3, positions);
        return;
      }
      if (name === "normal") {
        var normals = sliceToFloat32(bundle.worldMeshNormals, offset, count, 3, "normals");
        bindMeshStream(normalBuffer, attr.loc, 3, normals);
        return;
      }
      if (name === "uv" && bundle.worldMeshUVs && !directVertices) {
        var uvs = sliceToFloat32(bundle.worldMeshUVs, offset, count, 2, "uvs");
        bindMeshStream(uvBuffer, attr.loc, 2, uvs);
        return;
      }
      if (sceneWebGLBindTangents(name, bundle, directVertices, function() { bindMeshStream(tangentBuffer, attr.loc, 4, sliceToFloat32(bundle.worldMeshTangents, offset, count, 4, "tangents")); })) return;
      gl.disableVertexAttribArray(attr.loc);
      sceneWebGLSetDefaultSelenaAttr(gl, attr.loc, name);
    }

    // Upload the per-draw skin uniforms (u_hasSkin/u_modelMatrix/
    // u_jointMatrices) for a skinned Selena program — the mirror of the
    // built-in skinned-PBR upload a few lines below (isSkinned branch of
    // drawPBRObjectList), reused verbatim here since both paths share the
    // exact same joint-matrix contract (SCENE_PBR_SKINNED_VERTEX_SOURCE).
    function uploadSelenaSkinUniforms(gl: any, info: any, obj: any) {
      var skinUniforms = info && info.skinUniforms;
      if (!skinUniforms) return;
      if (skinUniforms.hasSkin) gl.uniform1i(skinUniforms.hasSkin, 1);
      if (skinUniforms.modelMatrix) {
        gl.uniformMatrix4fv(skinUniforms.modelMatrix, false, obj.modelMatrix || identityModelMatrix);
      }
      sceneUploadSkinJoints(gl, skinUniforms, obj.skin);
    }

    // Bind the a_joints/a_weights attributes for a skinned Selena draw.
    function bindSelenaSkinAttributes(gl: any, info: any, obj: any) {
      var skinAttrs = info && info.skinAttributes;
      if (!skinAttrs) return;
      var vertices = obj && obj.vertices;
      var joints = vertices && vertices.joints;
      var weights = vertices && vertices.weights;
      if (skinAttrs.joints >= 0 && joints) {
        bindMeshStream(jointsBuffer, skinAttrs.joints, 4, joints);
      }
      if (skinAttrs.weights >= 0 && weights) {
        bindMeshStream(weightsBuffer, skinAttrs.weights, 4, weights);
      }
    }

	    function scenePBRDirectAttribute(vertices: any, key: any, count: any, tupleSize: any) {
	      const data = vertices && vertices[key];
	      const required = Math.max(0, Math.floor(sceneNumber(count, 0))) * tupleSize;
	      if (!(data instanceof Float32Array) || data.length < required) {
	        return null;
	      }
	      if (data.length === required) {
	        return data;
	      }
	      let views = vertices._pbrAttributeViews;
	      if (!views) {
	        views = Object.create(null);
	        vertices._pbrAttributeViews = views;
	      }
	      let record = views[key];
	      if (!record || record.source !== data || record.length !== required) {
	        record = {
	          source: data,
	          length: required,
	          view: data.subarray(0, required),
	        };
	        views[key] = record;
	      }
	      return record.view;
	    }

    // bindScenePBRDirectIndexBuffer uploads (once) and binds the optional
    // authored index stream of a direct-vertex mesh as a UNSIGNED_INT element
    // buffer, returning its triangle-index count. Retained geometry reuses its
    // cached buffer until the geometry revision changes; non-retained geometry
    // reuses while the Uint32Array identity is stable and otherwise streams.
    // Returns 0 when there are no valid indices so callers keep drawArrays.
    function bindScenePBRDirectIndexBuffer(obj: any) {
      var vertices = obj && obj.vertices;
      if (!vertices) return 0;
      var data = vertices.indices;
      if (!(data instanceof Uint32Array) || data.length < 3 || data.length % 3 !== 0) {
        return 0;
      }
      var retained = obj.retainedGeometry === true;
      var revision = retained ? obj.geometryRevision : null;
      var entry = webGLDirectMeshEntry(vertices, retained, revision);
      bindWebGLDirectMeshBuffer(entry, "indices", data, 1, gl.ELEMENT_ARRAY_BUFFER);
      return data.length;
    }

    function retireWebGLDirectMeshAttribute(entry: any, key: any) {
      var record = entry && entry.attributes && entry.attributes[key];
      if (!record) return;
      if (record.buffer) {
        sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer); gl.deleteBuffer(record.buffer);
        pointsEntryBuffers.delete(record.buffer);
      }
      if (entry.retained) {
        retainedMeshBufferStats.liveBytes = Math.max(0, retainedMeshBufferStats.liveBytes - record.byteLength);
        retainedMeshBufferStats.retirements += 1;
      }
      delete entry.attributes[key];
    }

    function retireWebGLDirectMeshEntry(vertices: any, entry: any) {
      if (!entry) return;
      var keys = Object.keys(entry.attributes || {});
      for (var i = 0; i < keys.length; i++) {
        retireWebGLDirectMeshAttribute(entry, keys[i]);
      }
      directMeshAttributeCache.delete(vertices);
    }

    function webGLDirectMeshEntry(vertices: any, retained: boolean, revision: unknown) {
      let entry = directMeshAttributeCache.get(vertices);
      if (
        entry &&
        (entry.retained !== retained || (retained && entry.revision !== revision))
      ) {
        retainedMeshBufferStats.rebuilds += 1;
        if (entry.revision !== revision) retainedMeshBufferStats.revisionInvalidations += 1;
        retireWebGLDirectMeshEntry(vertices, entry);
        entry = null;
      }
      if (!entry) {
        entry = {
          retained,
          revision,
          lastSeenEpoch: directMeshAttributeEpoch,
          attributes: Object.create(null),
        };
        directMeshAttributeCache.set(vertices, entry);
      }
      entry.lastSeenEpoch = directMeshAttributeEpoch;
      return entry;
    }

    function bindWebGLDirectMeshBuffer(entry: any, key: string, data: Float32Array | Uint32Array, size: number, target: number) {
      const retained = entry.retained;
      let record = entry.attributes[key];
      if (!record || record.data !== data || record.size !== size) {
        if (record) {
          if (retained) retainedMeshBufferStats.rebuilds += 1;
          retireWebGLDirectMeshAttribute(entry, key);
        }
        record = { data, size, byteLength: data.byteLength, buffer: gl.createBuffer() };
        pointsEntryBuffers.add(record.buffer);
        entry.attributes[key] = record;
        if (retained) {
          retainedMeshBufferStats.misses += 1;
          retainedMeshBufferStats.allocations += 1;
          retainedMeshBufferStats.liveBytes += data.byteLength;
        }
        gl.bindBuffer(target, record.buffer);
        gl.bufferData(target, data, retained ? gl.STATIC_DRAW : gl.DYNAMIC_DRAW); sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer, data.byteLength);
        if (retained) {
          retainedMeshBufferStats.uploadCalls += 1;
          retainedMeshBufferStats.uploadBytes += data.byteLength;
        }
      } else {
        gl.bindBuffer(target, record.buffer);
        if (retained) retainedMeshBufferStats.hits += 1;
        else if (target === gl.ARRAY_BUFFER) { gl.bufferData(target, data, gl.DYNAMIC_DRAW); sceneWebGLSafeInvalidateVAOBuffer(gl, record.buffer, data.byteLength); }
      }
    }

    function beginWebGLDirectMeshBufferFrame(bundle: any) {
      directMeshAttributeEpoch += 1;
      instancedStreamEpoch += 1;
      var objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      for (var i = 0; i < objects.length; i++) {
        var obj = objects[i];
        if (!obj || !obj.directVertices || !obj.vertices) continue;
        var entry = directMeshAttributeCache.get(obj.vertices);
        if (entry) entry.lastSeenEpoch = directMeshAttributeEpoch;
      }
    }

    function sweepWebGLDirectMeshBuffers() {
      let idleBytes = 0, idleEntries = 0;
      // Only explicitly shared rigid GLB streams enter this pool. Ordinary
      // meshes and dynamic buffers retain immediate retirement semantics.
      // Keep at most 48 MiB / 64 primitives for 120 rendered frames; dispose
      // still destroys every handle immediately on unmount/context loss.
      for (const [vertices, entry] of directMeshAttributeCache) {
        if (entry.lastSeenEpoch === directMeshAttributeEpoch) continue;
        let bytes = 0;
        for (const attribute of Object.values(entry.attributes || {})) bytes += (attribute as any).byteLength || 0;
        if (!entry.retained || vertices._rigidPool !== true ||
            directMeshAttributeEpoch - entry.lastSeenEpoch > 120 ||
            idleEntries >= 64 || idleBytes + bytes > 48 * 1024 * 1024) {
          retireWebGLDirectMeshEntry(vertices, entry);
        } else {
          idleBytes += bytes; idleEntries++;
        }
      }
      (retainedMeshBufferStats as any).idleBytes = idleBytes;
      (retainedMeshBufferStats as any).idleEntries = idleEntries;
    }

    function webGLRetainedMeshBufferStats() {
      var retainedEntries = 0;
      for (const entry of directMeshAttributeCache.values()) {
        if (entry.retained) retainedEntries += 1;
      }
      return Object.assign({}, retainedMeshBufferStats, {
        cacheEntries: retainedEntries,
        epoch: directMeshAttributeEpoch,
      });
    }

    function bindScenePBRDirectAttribute(obj: any, key: any, attrib: any, size: any, data: any) {
      // World-baked immutable attributes already have the exact Float32
      // representation uploaded by the streaming path. Reuse that snapshot
      // without changing the draw object's world-space/shader semantics.
      var upload = obj && !obj.directVertices && obj._worldBakedUpload;
      if (upload && upload.resident === true) {
        data = scenePBRDirectAttribute(upload.vertices, key, obj.vertexCount, size);
        obj = upload;
      }
      var vertices = obj && obj.vertices;
      if (!vertices || !Number.isFinite(attrib) || attrib < 0 || !(data instanceof Float32Array)) {
        return false;
      }
      var retained = obj.retainedGeometry === true &&
        (!obj._worldBakedUpload || obj._worldBakedUpload.resident === true);
      var revision = retained ? obj.geometryRevision : null;
      var entry = webGLDirectMeshEntry(vertices, retained, revision);
      bindWebGLDirectMeshBuffer(entry, key, data, size, gl.ARRAY_BUFFER);
      gl.enableVertexAttribArray(attrib);
      gl.vertexAttribPointer(attrib, size, gl.FLOAT, false, 0, 0);
      return true;
    }

    // True when the box lies outside any of the four side frustum planes.
    //
    function boundsOutsideSidePlanes(b: any, planes: any) {
      for (let i = 0; i < 4; i++) {
        const p = planes[i];
        if (p[0] * (p[0] >= 0 ? b.maxX : b.minX) + p[1] * (p[1] >= 0 ? b.maxY : b.minY) +
            p[2] * (p[2] >= 0 ? b.maxZ : b.minZ) + p[3] < -.0001) return true;
      }
      return false;
    }

    // A crowd batch record (_crowdBatch) stands for all of a batch's agents and
    // stays the same object while they move. Keep one batch per record id and
    // refresh its streams only when the record's revision changes. The color
    // pass culls a whole batch whose union bounds leave the view; agents are
    // not culled one by one on the CPU, and all of them cast shadows.
    //
    function prepareCrowdBatchRecord(obj: any, planes: any) {
      let batch = prebuiltRigidBatchRecords.get(obj.id);
      if (!batch) {
        batch = { id: obj.id, objects: [obj], count: 0, motion: null, prebuilt: true, epoch: 0, _packGeneration: 0, _packedRevision: -1 };
        prebuiltRigidBatchRecords.set(obj.id, batch);
      }
      batch.epoch = prebuiltRigidBatchEpoch;
      batch.objects[0] = obj;
      const motion = obj.crowdMotion === true;
      if (motion !== (batch.motion !== null) || batch.atlas !== obj.crowdAtlas) {
        batch.motion = motion ? new Float32Array(0) : null;
        batch._packedRevision = -1;
      }
      batch.atlas = obj.crowdAtlas; batch.clipTable = obj.crowdClipTable;
      batch.members = obj.crowdMembers; batch.shape = obj.crowdShape; batch.count = obj.instanceCount;
      batch.transforms = obj.crowdTransforms; batch.poses = obj.crowdPoses; batch.parent = obj.crowdParentMatrix || null; batch.cut = obj.crowdCut || null;
      batch.colors = obj.crowdColors || null; batch._colorGeneration = obj.crowdColorGen;
      if (batch._packedRevision !== obj.crowdRevision) {
        // Dirty slot ranges describe one revision. Use them only when this
        // batch packed the revision just before it.
        const ranges = obj.crowdDirtyRanges && batch._packedRevision === obj.crowdDirtyBase ? obj.crowdDirtyRanges : null;
        batch._packedRevision = obj.crowdRevision;
        batch._packGeneration++;
        if (motion) prepareCrowdMotionRecords(batch, ranges); else prepareCrowdAtlas(batch.atlas);
      }
      meshColorVisibility.set(obj, batch.count > 0 && !(obj.bounds && boundsOutsideSidePlanes(obj.bounds, planes)));
      if (batch.count > 0) rigidObjectBatches.set(obj, batch);
    }

    function prepareRigidMeshBatches(bundle: any) {
      crowdFrame++;
      prebuiltRigidBatchEpoch++;
      // Small prewarmed palettes stay resident under the hard aggregate cap.
      // Expiring by render-frame age would reintroduce later-wave upload hitches.
      rigidObjectBatches.clear();
      meshColorVisibility.clear();
      rigidFrameDraws = rigidFrameInstances = rigidFrameShadowDraws = 0;
      const materials = bundle.materials || [];
      const planes = extractFrustumPlanesJS(scratchSelenaViewProjection, true);
      for (const groups of rigidBatchRecords.values()) {
        for (const batch of groups.values()) batch.objects.length = 0;
      }
      const growTransforms = (b: any, needed: number) => {
        if (!b.transforms || b.transforms.length < needed || b.transforms.length > Math.max(64, needed * 4)) {
          let cap = 32; while (cap < needed) cap *= 2;
          b.transforms = new Float32Array(cap);
        }
      };
      for (const obj of bundle.meshObjects || []) {
        const mat = materials[obj && obj.materialIndex] || null;
        if (obj && obj._crowdBatch === true) {
          prepareCrowdBatchRecord(obj, planes);
          continue;
        }
        if (obj && obj._rigidImportedBatch === true) {
          const authoredCount = Math.max(0, Math.min(Math.floor(sceneNumber(obj.instanceCount, 0)),
            Array.isArray(obj.instanceMatrices) ? obj.instanceMatrices.length : 0));
          let batch = prebuiltRigidBatchRecords.get(obj.id);
          if (!batch) {
            batch = { id: obj.id, objects: [obj], transforms: null, count: 0, atlas: null,
              prebuilt: true, epoch: 0 };
            prebuiltRigidBatchRecords.set(obj.id, batch);
          }
          batch.epoch = prebuiltRigidBatchEpoch;
          batch.objects[0] = obj;
          growTransforms(batch, authoredCount * 16);
          let count = 0;
          const boundsRows = obj.instanceBounds;
          for (let index = 0; index < authoredCount; index++) {
            const bounds = Array.isArray(boundsRows) ? boundsRows[index] : null;
            if (!bounds || boundsOutsideSidePlanes(bounds, planes)) continue;
            const matrix = obj.instanceMatrices[index];
            if (!matrix || matrix.length < 16) continue;
            batch.transforms.set(matrix, count * 16);
            count++;
          }
          batch.count = count;
          if (count === 1) touchInstancedStream(batch, 0, "transforms");
          meshColorVisibility.set(obj, count > 0);
          if (count > 0 && obj.directVertices && obj.retainedGeometry && obj.vertices &&
              obj.vertexCount > 0 && scenePBRObjectRenderPass(obj, mat) === "opaque" &&
              !sceneSelenaIsMaterial(mat) && !scenePBRHasCustomHooks(mat) && !sceneWebGLSelenaSurfaceHook(mat)) {
            if (count === 1) obj.modelMatrix = batch.transforms.subarray(0, 16);
            rigidObjectBatches.set(obj, batch);
          }
          continue;
        }
        let visible = true;
        const bounds = obj && obj.bounds;
        if (bounds && !objectIsSkinned(obj) && !sceneSelenaIsMaterial(mat) && !scenePBRHasCustomHooks(mat)) {
          // Cull the color pass against the four side planes using the
          // positive AABB vertex. Keep off-camera casters in shadow batches:
          // their shadows can still fall onto visible ground.
          visible = !boundsOutsideSidePlanes(bounds, planes);
        }
        meshColorVisibility.set(obj, visible);
        // Only immutable, direct, opaque PBR geometry can share this shader.
        // Keep animation, custom vertex behavior and sorted alpha draws intact.
        if (!obj || obj.viewCulled || !obj.directVertices || !obj.retainedGeometry ||
            !obj.vertices || !(obj.vertexCount > 0) ||
            !(obj.vertices.positions instanceof Float32Array) || obj.vertices.positions.length < obj.vertexCount * 3 ||
            objectIsSkinned(obj) ||
            !obj.modelMatrix || !(sceneAffineDeterminant(obj.modelMatrix, 0) > 0.000001) ||
            scenePBRObjectRenderPass(obj, mat) !== "opaque" ||
            sceneSelenaIsMaterial(mat) || scenePBRHasCustomHooks(mat) || sceneWebGLSelenaSurfaceHook(mat) || window.__gosx_scene3d_rigid_batches === false) continue;
        let groups = rigidBatchRecords.get(obj.vertices);
        if (!groups) {
          groups = new Map();
          rigidBatchRecords.set(obj.vertices, groups);
        }
        const key = sceneRigidBatchKey(obj, visible);
        let batch = groups.get(key);
        if (!batch) {
          batch = {
            id: "rigid-geometry-" + (++rigidBatchSequence), objects: [], transforms: null, count: 0,
            atlas: obj._crowdMotion ? obj._crowdMotion.atlas : (obj._crowdSkin ? obj._crowdSkin.atlas : null),
            motion: obj._crowdMotion ? new Float32Array(0) : null,
            clipTable: obj._crowdMotion ? obj._crowdMotion.clipTable : null,
          };
          groups.set(key, batch);
        }
        batch.objects.push(obj);
        rigidObjectBatches.set(obj, batch);
      }
      for (const [vertices, groups] of rigidBatchRecords) {
        for (const [key, batch] of groups) {
          batch.count = batch.objects.length;
          if (!batch.count) {
            groups.delete(key);
            continue;
          }
          if (batch.count < 2 && !batch.atlas) {
            batch.transforms = null;
            continue;
          }
          if (batch.atlas) scenePrepareCrowdColors(batch);
          if (batch.motion) {
            // GPU-motion crowd batch: no CPU transform/pose math here at all,
            // and prepareCrowdMotionRecords re-copies/re-uploads only when an
            // instance's motion state actually changed since the last frame.
            prepareCrowdMotionRecords(batch);
            continue;
          }
          const needed = batch.count * 16;
          // Geometric growth avoids reallocating when a swarm gains one actor.
          // Shrink after a large decline so a small surviving group cannot
          // retain the entire high-water mark of a long expedition.
          if (!batch.transforms || batch.transforms.length < needed || batch.transforms.length > Math.max(64, needed * 4)) {
            let capacity = 32;
            while (capacity < needed) capacity *= 2;
            batch.transforms = new Float32Array(capacity);
          }
          for (let i = 0; i < batch.count; i++) batch.transforms.set(batch.objects[i].modelMatrix, i * 16);
          if (batch.atlas) {
            prepareCrowdAtlas(batch.atlas);
            if (!batch.poses || batch.poses.length < batch.count * 3 || batch.poses.length > Math.max(12, batch.count * 12)) batch.poses = new Float32Array(batch.transforms.length / 16 * 3);
            for (let i = 0; i < batch.count; i++) batch.poses.set(batch.objects[i]._crowdSkin.rows, i * 3);
          }
        }
        if (!groups.size) rigidBatchRecords.delete(vertices);
      }
      for (const [id, batch] of prebuiltRigidBatchRecords) {
        if (batch.epoch !== prebuiltRigidBatchEpoch) prebuiltRigidBatchRecords.delete(id);
      }
    }

    function bindRigidBatchMatrices(batch: any, attributes: any) {
      const base = attributes.instanceMatrix;
      if (!(base >= 0)) return false;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "transforms", batch.transforms, batch.count * 16));
      bindInstanceMatrixAttributes(base);
      return true;
    }

    function bindInstanceMatrixAttributes(base: number, bindings?: SceneWebGLVAOAttributeSpec[], buffer?: WebGLBuffer, byteLength?: number) {
      for (let col = 0; col < 4; col++) {
        gl.enableVertexAttribArray(base + col);
        gl.vertexAttribPointer(base + col, 4, gl.FLOAT, false, 64, col * 16);
        gl.vertexAttribDivisor(base + col, 1);
        if (buffer) bindings?.push({ location: base + col, buffer, size: 4, type: gl.FLOAT, stride: 64, offset: col * 16, divisor: 1, byteLength });
      }
    }

    function finishRigidBatchMatrices(attributes: any) {
      for (let col = 0; col < 4; col++) {
        gl.vertexAttribDivisor(attributes.instanceMatrix + col, 0);
        gl.disableVertexAttribArray(attributes.instanceMatrix + col);
      }
    }

    function drawRigidBatchGeometry(batch: any) {
      const obj = batch.objects[0];
      const indices = bindScenePBRDirectIndexBuffer(obj);
      sceneWebGLSafeDrawInstancedBatch(gl, indices, obj.vertexCount, batch.count, batch);
      // Delegated to webgl-vao-ubo indexed/multi-draw helper when loaded.
    }

    function allowMat4(allowed: any, base: number) { for (let c = 0; c < 4; c++) allowed[base + c] = true; }
    function bindAndDrawRigidBatch(batch: any, ip: any, allowed: any) {
      if (batch.motion) bindCrowdMotionBatch(batch, ip, allowed);
      else { allowMat4(allowed, ip.attributes.instanceMatrix); bindCrowdBatch(batch, ip, allowed); }
      sceneDisableUnownedVertexAttribArrays(allowed);
      if (!batch.motion) bindRigidBatchMatrices(batch, ip.attributes);
      const reflected = batch.parent && sceneAffineDeterminant(batch.parent, 0) < 0; if (reflected) gl.frontFace(gl.CW); drawRigidBatchGeometry(batch); if (reflected) gl.frontFace(gl.CCW);
      if (!batch.motion) finishRigidBatchMatrices(ip.attributes);
      if (batch.motion) finishCrowdMotionBatch(batch, ip); else finishCrowdBatch(batch, ip);
    }

    function drawRigidShadowBatch(obj: any, lightMatrix: any) {
      const batch = rigidObjectBatches.get(obj);
      if (!batch || batch.count < 2 && !batch.atlas || rigidShadowProgramFailed && !batch.atlas) return false;
      if (!batch.atlas && !rigidShadowProgram) {
        rigidShadowProgram = createSceneShadowProgram(gl, true, false);
        if (!rigidShadowProgram || rigidShadowProgram.attributes.instanceMatrix < 0) {
          rigidShadowProgramFailed = true;
          return false;
        }
      }
      if (obj !== batch.objects[0]) return true;
      if (batch.motion) prepareCrowdMotionShaders();
      const ip = batch.motion ? crowdMotionShadowProgram : batch.atlas ? (crowdShadowProgram as any) : rigidShadowProgram;
      if (!scenePBRPassReady(gl, ip)) return false;
      gl.useProgram(ip.program);
      gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
      const allowed: any = {};
      allowed[ip.attributes.position] = true;
      bindScenePBRDirectAttribute(obj, "positions", ip.attributes.position, 3,
        scenePBRDirectAttribute(obj.vertices, "positions", obj.vertexCount, 3));
      bindAndDrawRigidBatch(batch, ip, allowed);
      rigidFrameShadowDraws++;
      gl.useProgram(shadowProgram.program);
      return true;
    }

    function prepareInstancedTransformsClamped(mesh: any, i: number, count: number) {
      const owner = instancedStreamOwner(mesh, i);
      if (!mesh._cachedTransforms) mesh._cachedTransforms = scenePrepareInstancedTransforms(owner, mesh.transforms);
      const transformData = mesh._cachedTransforms;
      if (!transformData) return null;
      const clamped = Math.min(count, sceneInstancedAttributeCapacity(transformData, 16));
      return clamped > 0 ? { owner, transformData, instanceCount: clamped } : null;
    }

    // drawInstancedShadowCasters draws every scene InstancedMesh that casts a shadow into the bound shadow map, through
    // the instanced depth program and the same retained transform streams the colour pass uploads. It draws all
    // instances (a culling kernel's survivors are a subset of them).
    function drawInstancedShadowCasters(bundle: any, lightMatrix: any) {
      const meshes = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      let complete = true, bound = false;
      for (let i = 0; i < meshes.length; i++) {
        const mesh = meshes[i];
        if (!mesh || !mesh.castShadow || (mesh.shadowCulled !== undefined ? mesh.shadowCulled : mesh.viewCulled) || !mesh.transforms || rigidShadowProgramFailed) continue;
        let instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
        if (instanceCount <= 0) continue;
        const geom = getInstancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        if (!rigidShadowProgram) {
          rigidShadowProgram = createSceneShadowProgram(gl, true, false);
          if (!rigidShadowProgram || rigidShadowProgram.attributes.instanceMatrix < 0) { rigidShadowProgramFailed = true; continue; }
        }
        const material = bundle.materials?.[mesh.materialIndex || 0];
        const authored = shadowState.authored?.instanced(material);
        const mask = !authored && shadowState.maskKey ? sceneShadowCutout(gl, shadowState, material, "instanced") : null;
        if (mask === false) continue;
        const ip = authored || (mask ? mask.shader : rigidShadowProgram);
        if (!scenePBRPassReady(gl, ip)) { complete = false; continue; }
        const prep = prepareInstancedTransformsClamped(mesh, i, instanceCount);
        if (!prep) continue;
        const transformData = prep.transformData;
        instanceCount = prep.instanceCount;
        const allowed: any = { [ip.attributes.position]: true };
        allowMat4(allowed, ip.attributes.instanceMatrix);
        const positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0]);
        if (positionCapacity <= 0) continue;
        const colors = mask && sceneInstancedColorBuffer(mesh, instanceCount, prep.owner);
        if (mask) {
          allowed[ip.attributes.uv] = true;
          bindInstancedVertexAttribute(ip.attributes.uv, geom.uvs, 2, [0, 0]);
          if (colors) allowed[ip.attributes.instanceColor] = true;
          else { gl.disableVertexAttribArray(ip.attributes.instanceColor); gl.vertexAttrib4f(ip.attributes.instanceColor, 1, 1, 1, 1); }
          sceneBindShadowCutout(gl, shadowState, mask, lightMatrix);
        } else if (authored) {
          shadowState.authored.use(authored, material, lightMatrix, geom, bindInstancedVertexAttribute, allowed);
          shadowState.pendingMask = true;
        } else {
          gl.useProgram(ip.program);
          gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
        }
        bound = true;
        sceneDisableUnownedVertexAttribArrays(allowed);
        gl.bindBuffer(gl.ARRAY_BUFFER, uploadInstancedStream(mesh, i, "transforms", transformData));
        bindInstanceMatrixAttributes(ip.attributes.instanceMatrix);
        if (colors) bindInstanceColors(ip, uploadInstancedStream(mesh, i, "colors", colors));
        sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, Math.min(geom.vertexCount, positionCapacity), instanceCount, sceneCachedBuffer);
        if (colors) finishCrowdBatchColors(ip);
        finishRigidBatchMatrices(ip.attributes);
        if (mask || authored?.cutout) gl.enable(gl.CULL_FACE);
      }
      if (bound) gl.useProgram(shadowProgram.program);
      return complete;
    }

    function drawRigidPBRBatch(batch: any, mat: any, switchPBRProgram: any, frameRequest: any) {
      if (batch.motion) prepareCrowdMotionShaders();
      const ip = pbrDetailLobeProgram(mat, batch.motion ? "motion" : batch.atlas ? "crowd" : "instanced", function() {
        return batch.motion ? createScenePBRCrowdMotionProgram(gl, Boolean(mat && mat.detail), true) : createScenePBRInstancedProgram(gl, Boolean(batch.atlas), Boolean(mat && mat.detail), true);
      }) || (batch.motion ? crowdMotionProgram : batch.atlas ? (crowdProgram as any) : ensureInstancedProgram());
      if (!scenePBRPassReady(gl, ip) || !batch.motion && ip.attributes.instanceMatrix < 0) return false;
      const obj = batch.objects[0];
      switchPBRProgram(ip, true);
      uploadPBRMaterial(ip.program, ip.uniforms, mat, obj.materialIndex);
      if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, ip.uniforms, mat, detailEnabled);
      gl.uniform1i(ip.uniforms.receiveShadow, obj.receiveShadow ? 1 : 0);
      gl.uniform1i(ip.uniforms.hasInstanceColor, 0); sceneWebGLWindUpload(gl, ip, null);
      gl.depthMask(sceneTransmissionDepthWrite(obj, mat, scenePBRObjectRenderPass(obj, mat) === "opaque"));
      const allowed: any = {};
      for (const [name, size, fallback] of ([
        ["position", 3, [0, 0, 0]], ["normal", 3, [0, 1, 0]],
        ["uv", 2, [0, 0]], ["tangent", 4, [1, 0, 0, 1]],
      ] as any[])) {
        const location = (ip.attributes as any)[name];
        if (!(location >= 0)) continue;
        allowed[location] = true;
        const key = ({ position: "positions", normal: "normals", uv: "uvs", tangent: "tangents" } as any)[name];
        if (!bindScenePBRDirectAttribute(obj, key, location, size,
          scenePBRDirectAttribute(obj.vertices, key, obj.vertexCount, size))) {
          gl.disableVertexAttribArray(location);
          if (size === 2) gl.vertexAttrib2f(location, fallback[0], fallback[1]);
          if (size === 3) gl.vertexAttrib3f(location, fallback[0], fallback[1], fallback[2]);
          if (size === 4) gl.vertexAttrib4f(location, fallback[0], fallback[1], fallback[2], fallback[3]);
        }
      }
      sceneWebGLWithDoubleSided(gl, obj, mat, () => bindAndDrawRigidBatch(batch, ip, allowed));
      if (frameRequest) for (const object of batch.members || batch.objects) frameRequest.record(object.id);
      rigidFrameDraws++;
      rigidFrameInstances += batch.count;
      webglRenderTruthStats.meshDrawn += batch.count;
      gl.depthMask(true);
      return true;
    }

    function bindSelenaCustomAttributes(gl: any, selenaProgram: any, obj: any) {
      // Trusted ordered flat [name, compiledLocation, width] record; missing or
      // width-mismatched per-object stream fails the draw before binding.
      var custom = selenaProgram.customAttributes;
      var declared = obj && obj.vertices && obj.vertices.attributes;
      for (var i = 0; i < custom.length; i += 3) {
        var entry = declared ? declared[custom[i]] : null;
        if (!entry || entry.itemSize !== custom[i + 2]) return false;
        bindScenePBRDirectAttribute(obj, "custom:" + custom[i], custom[i + 1], custom[i + 2], entry.data);
      }
      return true;
    }

    function selectDetailLobeProgram(mat: any, isSkinned: any) {
      return pbrDetailLobeProgram(mat, isSkinned ? "skinned" : "base", function() {
        return isSkinned
          ? createScenePBRSkinnedProgram(gl, false, {
              vertex: function(v: any) { return v; },
              fragment: function(f: any) { return sceneWebGLPBRLobeFragment(mat.detail ? sceneWebGLDetailFragment(f, true) : f, true); },
            })
          : createScenePBRProgram(gl, Boolean(mat.detail), null, true);
      });
    }

    function bindSkinStreams(obj: any, directVertices: any, count: any, isSkinned: any, a: any) {
      if (isSkinned && a.joints >= 0 && a.weights >= 0) {
        for (const [k, loc, buf] of [["joints", a.joints, jointsBuffer], ["weights", a.weights, weightsBuffer]] as const) {
          const d = directVertices ? scenePBRDirectAttribute(obj.vertices, k, count, 4) : null;
          if (!bindScenePBRDirectAttribute(obj, k, loc, 4, d)) { bindMeshStream(buf, loc, 4, obj.vertices[k]); }
        }
        return;
      }
      if (!(a.joints >= 0)) return; // The base shader omits skin attributes.
      gl.disableVertexAttribArray(a.joints); gl.vertexAttrib4f(a.joints, 0, 0, 0, 0);
      if (a.weights >= 0) { gl.disableVertexAttribArray(a.weights); gl.vertexAttrib4f(a.weights, 0, 0, 0, 0); }
    }

    function resolveClusteredDrawState(bundle: any, staticBound: boolean) {
      const clusteredSelection = sceneWebGLSelectClusterLights(gl, bundle && bundle.lights, bundle && bundle.environment);
      const clusteredInfo = clusteredSelection ? ensureClusteredPBRProgram() : null;
      const drawInfo = clusteredInfo || pbrProgram;
      if (!staticBound || clusteredInfo) gl.useProgram(drawInfo.program);
      return { clusteredSelection, clusteredInfo, drawInfo };
    }

    function disposeClusteredLightingResources() {
      if (clusterLightingResources.clusterLightTexture) gl.deleteTexture(clusterLightingResources.clusterLightTexture);
      if (clusterLightingResources.clusterDataTexture) gl.deleteTexture(clusterLightingResources.clusterDataTexture);
      if (clusteredPBRProgram) {
        if (clusteredPBRProgram.program) gl.deleteProgram(clusteredPBRProgram.program);
        if (clusteredPBRProgram.vertexShader) gl.deleteShader(clusteredPBRProgram.vertexShader);
        if (clusteredPBRProgram.fragmentShader) gl.deleteShader(clusteredPBRProgram.fragmentShader);
      }
    }

    function drawPBRObjectList(objectList: any, bundle: any, materials: any, frameRequest: any = null, staticBound = false) {
      const { clusteredSelection, clusteredInfo, drawInfo } = resolveClusteredDrawState(bundle, staticBound);
      var lastMaterialIndex = -1;
      // Track which program is currently bound so we can switch between
      // the static PBR program and the skinned variant per object.
      var currentProgram = drawInfo.program;
      var currentAttribs = drawInfo.attributes;
      var currentUniforms = drawInfo.uniforms;

      function uploadFrameUniformsForProgram(targetUniforms: any) {
        if (!targetUniforms._hasFrameUBO) gl.uniform3f(targetUniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z);
        uploadSceneFrameTo(targetUniforms, bundle);
        if (targetUniforms._clusteredLighting) sceneWebGLBindClusterLights(gl, targetUniforms, clusterLightingResources, clusteredSelection.lights, bundle.environment);
      }
      if (clusteredInfo) {
        uploadFrameUniformsForProgram(currentUniforms);
        sceneWebGLSafeBindProgramUBOs(gl, currentProgram);
      }

      // Keep adjacent batches on their instanced program. The next direct
      // draw switches back through this same state, as does the pass exit.
      function switchPBRProgram(p: any, syncFrame: any) {
        if (currentProgram === p.program) return;
        gl.useProgram(p.program); currentProgram = p.program; currentAttribs = p.attributes; currentUniforms = p.uniforms;
        if (syncFrame) { uploadFrameUniformsForProgram(currentUniforms); sceneWebGLSafeBindProgramUBOs(gl, currentProgram); }
        lastMaterialIndex = -1;
      }

      for (var i = 0; i < objectList.length; i++) {
        const obj = objectList[i];
        if (meshColorVisibility.get(obj) === false) {
          webglRenderTruthStats.meshViewCulled++;
          continue;
        }
        const matIndex = sceneNumber(obj.materialIndex, 0);
        const mat = materials[matIndex] || null;
        const rigidBatch = rigidObjectBatches.get(obj);
        const rigidProgram = rigidBatch ? (rigidBatch.motion ? crowdMotionProgram : rigidBatch.atlas ? (crowdProgram as any) : rigidBatch.count > 1 ? ensureInstancedProgram() : null) : null;
        if (rigidProgram && (rigidBatch.motion || rigidProgram.attributes.instanceMatrix >= 0)) {
          if (obj !== rigidBatch.objects[0]) continue;
          if (drawRigidPBRBatch(rigidBatch, mat, switchPBRProgram, frameRequest)) {
            lastMaterialIndex = -1;
            continue;
          }
        }
        var isSkinned = objectIsSkinned(obj);
        // Selena is now reachable on skinned draws too (ensureSelenaProgram
        // compiles+caches the joint-skinning variant of the material's
        // vertex shader — see scenePBRSelenaSkinAugmentVertex). If the
        // material can't be safely augmented (e.g. no `position` attribute
        // in the expected form) this returns null and the object falls
        // through to the standard skinned PBR program below, exactly as
        // before.
        var selenaProgram = ensureSelenaProgram(mat, isSkinned);
        if (selenaProgram) {
          // A late variant publishes its layout only after parallel linking
          // and attribute initialization complete.
          if (!selenaProgram.layout) continue;
          if (currentProgram !== selenaProgram.program) {
            gl.useProgram(selenaProgram.program);
            currentProgram = selenaProgram.program;
            currentAttribs = selenaProgram.attributes;
            currentUniforms = selenaProgram.uniforms;
            lastMaterialIndex = -1;
          }

          var selenaDepthWriteOverride = obj.depthWrite !== undefined && obj.depthWrite !== null;
          if (selenaDepthWriteOverride) {
            gl.depthMask(obj.depthWrite !== false);
          }

          uploadSelenaUniforms(gl, selenaProgram, mat, obj);
          sceneWebGLWindUpload(gl, selenaProgram, null);
          sceneWebGLBindSelenaTextures(gl, selenaProgram, mat, textureCache, selenaPlaceholderTexture);

          if (selenaProgram.skinned && obj.skin) {
            uploadSelenaSkinUniforms(gl, selenaProgram, obj);
          }

          const selenaOffset = obj.vertexOffset;
          const selenaCount = obj.vertexCount;
          const selenaDirectVertices = Boolean(obj.directVertices && obj.vertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "position", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "normal", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "uv", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          bindSelenaMeshAttribute(gl, selenaProgram, "tangent", obj, bundle, selenaOffset, selenaCount, selenaDirectVertices);
          if (selenaProgram.skinned && obj.skin) {
            bindSelenaSkinAttributes(gl, selenaProgram, obj);
          }
          // Custom descriptor attributes resolve only against the mesh's own
          // declared custom streams. A declared custom attribute with no
          // matching stream (missing data or a component-count mismatch)
          // fails the authored draw safely: the object is skipped this frame
          // and the miss is journaled — no later location shifts, no
          // substitution of unrelated data, no partial draws.
          if (!bindSelenaCustomAttributes(gl, selenaProgram, obj)) {
            webglRenderTruthStats.selenaCustomAttributeSkips += 1;
            continue;
          }
          const selenaIndexCount = bindScenePBRDirectIndexBuffer(selenaDirectVertices ? obj : null);
          sceneWebGLDrawSelenaTriangles(gl, obj, mat, sceneWebGLObjectReflected(obj, selenaDirectVertices), selenaIndexCount, selenaCount);
          webglRenderTruthStats.meshDrawn += 1;
          if (frameRequest) frameRequest.record(obj.id);

          if (selenaDepthWriteOverride) {
            var selenaPass = scenePBRObjectRenderPass(obj, mat);
            gl.depthMask(selenaPass === "opaque");
          }
          continue;
        }

        var customProgram = sceneWebGLAuthoredProgram(gl, selenaSurfacePrograms, mat, isSkinned, ensureCustomProgram, obj, { base: createScenePBRProgram, skinned: createScenePBRSkinnedProgram, usable: scenePBRUsableProgramInfo });
        if (customProgram === false) continue;

        // Reaching this line means the object is about to draw with the
        // built-in PBR shader. If it authored a Selena or CustomMaterial
        // surface, that is a material substitution and must be visible.
        if (!customProgram) {
          reportWebGLMeshMaterialFallback(mat, isSkinned);
        }

        // Switch to skinned program if this object has skin data.
        if (customProgram) {
          switchPBRProgram(customProgram, true);
          sceneWebGLWindUpload(gl, customProgram, null);
        } else if (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) {
          var dp = selectDetailLobeProgram(mat, isSkinned);
          if (!dp || !scenePBRProgramReady(gl, dp.program)) continue;
          switchPBRProgram(dp, true);
        } else if (isSkinned) {
          var sp = ensureSkinnedProgram();
          if (sp) switchPBRProgram(sp, true);
          else { isSkinned = false; switchPBRProgram(pbrProgram, false); }
        } else {
          switchPBRProgram(drawInfo, Boolean(clusteredInfo));
        }

        // Upload material uniforms only when the material changes.
        if (matIndex !== lastMaterialIndex) {
          uploadPBRMaterial(currentProgram, currentUniforms, mat, matIndex);
          lastMaterialIndex = matIndex;
        }

        if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, currentUniforms, mat, detailEnabled);
        sceneWebGLUploadSelenaSurface(gl, customProgram, mat, selenaUniformValue);

        // Per-object shadow receive control.
        gl.uniform1i(currentUniforms.receiveShadow, obj.receiveShadow ? 1 : 0);
        if (obj.cut) { gl.uniform4fv(currentUniforms.cut, obj.cut); currentUniforms.cutLive = true; }
        else if (currentUniforms.cutLive) { gl.uniform4fv(currentUniforms.cut, SCENE_NO_CUT); currentUniforms.cutLive = false; }

        // Per-object depth write control.
        var objDepthWriteOverride = obj.depthWrite !== undefined && obj.depthWrite !== null || sceneTransmissionMaterial(mat);
        if (objDepthWriteOverride) {
          gl.depthMask(sceneTransmissionDepthWrite(obj, mat, scenePBRObjectRenderPass(obj, mat) === "opaque"));
        }

	        // Skinning: upload joint matrices and enable skin flag.
	        if (currentUniforms.modelMatrix) {
	          gl.uniformMatrix4fv(
	            currentUniforms.modelMatrix,
	            false,
	            obj.directVertices && obj.modelMatrix ? obj.modelMatrix : identityModelMatrix
	          );
	        }
	        if (isSkinned) {
	          gl.uniform1i(currentUniforms.hasSkin, 1);

          sceneUploadSkinJoints(gl, currentUniforms, obj.skin);
        } else if (currentUniforms.hasSkin) {
          gl.uniform1i(currentUniforms.hasSkin, 0);
        }

        // Upload vertex data for this object.
        const offset = obj.vertexOffset;
        const count = obj.vertexCount;
        const directVertices = Boolean(obj.directVertices && obj.vertices);
        const uv1Ext = window.__gosx_scene3d_asset_ext.uv1, uv1Want = Boolean(uv1Ext?.wanted?.(obj, mat));
        const uv1Loc = uv1Want ? (currentAttribs.uv1 >= 0 ? currentAttribs.uv1 : (currentAttribs.uv1 = gl.getAttribLocation(currentProgram, "a_uv1"))) : -1;
        const cachedDirect = directVertices ? directMeshAttributeCache.get(obj.vertices) : null;
        let boundDirectVAO = Boolean(cachedDirect?.retained && obj.retainedGeometry === true && cachedDirect.revision === obj.geometryRevision && (!uv1Want || uv1Loc < 0 || cachedDirect.attributes?.uvs1)) && sceneWebGLSafeBindDirectVAO(gl, currentProgram, obj, currentAttribs, directMeshAttributeCache);
        if (boundDirectVAO) retainedMeshBufferStats.hits += 1;
        let directIndexCount = 0;
        const setUV1Flags = () => {
          const set1i = sceneWebGLSetCached1i;
          set1i(gl, currentProgram, currentAttribs, "u_occlusionUV1", mat?.occlusionTexCoord === 1 ? 1 : 0);
          set1i(gl, currentProgram, currentAttribs, "u_emissiveUV1", mat?.emissiveTexCoord === 1 ? 1 : 0);
        };
        if (!boundDirectVAO) {
          const bindStream = (nm: string, loc: number, buf: any, n: number, wArr?: any, def?: number[]) => {
            const d = directVertices ? scenePBRDirectAttribute(obj.vertices, nm, count, n) : null;
            if (!bindScenePBRDirectAttribute(obj, nm, loc, n, d)) {
              if (wArr && !directVertices) bindMeshStream(buf, loc, n, sliceToFloat32(wArr, offset, count, n, nm));
              else if (def && loc >= 0) { gl.disableVertexAttribArray(loc); gl.vertexAttrib4f(loc, def[0], def[1], def[2], def[3]); }
            }
          };
          bindStream("positions", currentAttribs.position, positionBuffer, 3, bundle.worldMeshPositions);
          bindStream("normals", currentAttribs.normal, normalBuffer, 3, bundle.worldMeshNormals);
          bindStream("uvs", currentAttribs.uv, uvBuffer, 2, bundle.worldMeshUVs, [0, 0, 0, 1]);
          bindStream("tangents", currentAttribs.tangent, tangentBuffer, 4, bundle.worldMeshTangents, [1, 0, 0, 1]);
          const dUV1 = directVertices && uv1Want && uv1Loc >= 0 ? scenePBRDirectAttribute(obj.vertices, "uvs1", count, 2) : null;
          if (!bindScenePBRDirectAttribute(obj, "uvs1", uv1Loc, 2, dUV1)) uv1Ext?.bind?.(gl, currentProgram, obj, mat);
          else setUV1Flags();
          bindSkinStreams(obj, directVertices, count, isSkinned, currentAttribs);
          directIndexCount = bindScenePBRDirectIndexBuffer(directVertices ? obj : null);
          boundDirectVAO = sceneWebGLSafeBindDirectVAO(gl, currentProgram, obj, currentAttribs, directMeshAttributeCache);
        } else {
          if (uv1Want) setUV1Flags();
          directIndexCount = (cachedDirect.attributes.indices?.byteLength || 0) / Uint32Array.BYTES_PER_ELEMENT;
        }
        var reflectedDirect = sceneWebGLObjectReflected(obj, directVertices);
        sceneWebGLDrawPBRMesh(gl, obj, mat, [reflectedDirect, directIndexCount, count]); sceneWebGLSafeResetVAO(gl);
        webglRenderTruthStats.meshDrawn += 1;
          if (frameRequest) frameRequest.record(obj.id);
        if (objDepthWriteOverride) {
          var mat2 = materials[sceneNumber(obj.materialIndex, 0)] || null;
          gl.depthMask(scenePBRObjectRenderPass(obj, mat2) === "opaque");
        }
      }

      // Ensure we leave the static PBR program active for subsequent passes.
      if (currentProgram !== program) {
        gl.useProgram(program);
      }
    }

    // Reused because the shadow path calls the binder once per caster per
    // cascade. A mutable record is safe: renderSceneShadowPass consumes it
    // synchronously before asking for the next caster.
    var directShadowCasterDraw = { indexed: false, count: 0 };

    // Retained casters use local positions, authored indices and a model matrix.
    // Cached world snapshots share their expanded position buffer with the color
    // pass, with identity transform and no second application of authored indices.
    // Returns the exact draw shape so indexed and expanded triangle lists share
    // one retained shadow path.
    function bindScenePBRDirectShadowCaster(obj: any, shadowProgram: any) {
      if (
        !obj ||
        (obj.retainedGeometry !== true && !(obj._worldBakedUpload && obj._worldBakedUpload.resident === true))
      ) {
        return null;
      }
      var count = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
      if (count <= 0) return null;
      var positions = obj.directVertices ? scenePBRDirectAttribute(obj.vertices, "positions", count, 3) : null;
      if (!bindScenePBRDirectAttribute(obj, "positions", shadowProgram.attributes.position, 3, positions)) {
        return null;
      }
      var indexCount = obj.directVertices ? bindScenePBRDirectIndexBuffer(obj) : 0;
      if (shadowProgram.uniforms.modelMatrix) {
        gl.uniformMatrix4fv(shadowProgram.uniforms.modelMatrix, false,
          obj.directVertices && obj.modelMatrix || identityModelMatrix);
      }
      directShadowCasterDraw.indexed = indexCount > 0;
      directShadowCasterDraw.count = indexCount > 0 ? indexCount : count;
      return directShadowCasterDraw;
    }

    // Ensure the points program is compiled (lazy init).
    function ensurePointsProgram() {
      if (pointsProgram) return scenePBRUsableProgramInfo(pointsProgram);
      pointsProgram = createScenePointsProgram(gl);
      if (!pointsProgram) {
        console.warn("[gosx] Points shader failed.");
      }
      return pointsProgram;
    }

    // ensurePointsAuthoredGLProgram: compile+link a per-layer GLSL program from
    // entry.customVertex/customFragment. Locations are cached after link completion.
    // Returns the program record or null (fallback to builtin with one console.warn).
    function failPointsAuthoredGLProgram(layerID: string, stage: string): any {
      console.warn("[gosx] Points authored " + stage + " failed for layer '" + layerID + "'; falling back to builtin.");
      pointsAuthoredGLPrograms.set(layerID, { failed: true });
      return null;
    }

    function ensurePointsAuthoredGLProgram(entry: any, layerID: any) {
      var vertSrc = typeof entry.customVertex === "string" ? entry.customVertex.trim() : "";
      var fragSrc = typeof entry.customFragment === "string" ? entry.customFragment.trim() : ""; var specular = entry.specularFragment && selectiveBloom ? entry.specularFragment : ""; if (specular) fragSrc = String(specular).trim();
      if (!vertSrc || !fragSrc) return null; var cacheKey = layerID + "\x00" + vertSrc + "\x00" + fragSrc, cached = pointsAuthoredGLPrograms.get(cacheKey);
      if (cached) { var usable = cached.failed ? null : scenePBRUsableProgramInfo(cached); if (!usable && specular) sceneSpecularBloomEffects.failed.add(specular); return usable; } // a broken specular variant turns its bloom off
      var vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, sceneWebGLNormalizeCustomShaderSource(vertSrc));
      if (!vs) return failPointsAuthoredGLProgram(cacheKey, "vertex shader");
      var fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, sceneWebGLNormalizeCustomShaderSource(fragSrc));
      if (!fs) { gl.deleteShader(vs); return failPointsAuthoredGLProgram(cacheKey, "fragment shader"); }
      var prog = scenePBRLinkProgram(gl, vs, fs, "Points authored '" + layerID + "'");
      if (!prog) return failPointsAuthoredGLProgram(cacheKey, "program link");
      var deferred = scenePBRDeferredProgramInfo(gl, prog, () => scenePointsProgramInfo(gl, prog!, vs!, fs!), { vertexShader: vs, fragmentShader: fs });
      pointsAuthoredGLPrograms.set(cacheKey, deferred);
      return deferred;
    }

    // applyPointsAuthoredCustomUniforms: uploads entry.customUniforms to the
    // authored program. Uses the shaderLayout fields to determine byte count;
    // caches uniform locations on the program info object.
    function applyPointsAuthoredCustomUniforms(prog: any, uniforms: any, frameTimeSeconds: any) {
      if (uniforms && typeof uniforms === "object") {
        for (const name of Object.keys(uniforms)) {
          if (name === "time") continue;
          const value = uniforms[name], loc = sceneWebGLCachedUniformLocation(gl, prog, name);
          if (loc == null) continue;
          const k = typeof value === "number" ? "float" : (Array.isArray(value) || value?.buffer instanceof ArrayBuffer) ? (({ 1: "float", 2: "vec2", 3: "vec3", 4: "vec4", 9: "mat3", 16: "mat4" } as any)[value.length] || "") : "";
          if (k) sceneSelenaUploadUniform(gl, loc, k, k[0] === "m" ? new Float32Array(value) : value);
        }
      }
      // Reserved clock values override authored placeholders on every draw.
      const timeLoc = sceneWebGLCachedUniformLocation(gl, prog, "time");
      if (timeLoc != null && typeof frameTimeSeconds === "number") gl.uniform1f(timeLoc, frameTimeSeconds);
    }

    // Draw all points entries from the render bundle.
    function drawPointsEntries(gl: any, pointsArray: any, environment: any, viewMatrix: any, projMatrix: any, timeSeconds: any, renderH: any) {

      if (pointsArray.length === 0) {
        return;
      }

      // Compile the builtin only for layers needing a fallback, so its
      // failure cannot prevent valid authored layers from rendering.

      // Upload fog uniforms once (shared by all entries in this call).
      var env = environment || {};
      var fogDensity = sceneNumber(env.fogDensity, 0);
      var fogColorRGBA = sceneColorRGBA(env.fogColor, [0.5, 0.5, 0.5, 1]);

      // Enable point sprite rendering.
      gl.enable(gl.DEPTH_TEST);
      var _pointsModelMat = new Float32Array(16);
      var _pointsTilt = new Float32Array(16);
      var _pointsSpin = new Float32Array(16);
      var currentProgram = null; // track active program to avoid redundant useProgram calls

      for (var i = 0; i < pointsArray.length; i++) {
        var entry = pointsArray[i];
        webglRenderTruthStats.pointsSubmitted += 1;
        // Select program: authored (GLSL) when customVertex/Fragment present, else builtin.
        var layerID = (typeof entry.id === "string" && entry.id) ? entry.id : ("points-" + i);
        var pp = ensurePointsAuthoredGLProgram(entry, layerID);
        var usedAuthored = !!pp;
        var softPP = usedAuthored ? null : softParticles.program(entry);
        if (!pp) pp = softPP || ensurePointsProgram();
        // Neither an authored program nor the builtin fallback compiled for
        // this layer (e.g. the builtin failed to compile in this
        // environment) — skip only this entry rather than aborting the rest
        // of the points pass.
        if (!scenePBRPassReady(gl, pp)) continue;
        if (currentProgram !== pp.program) {
          gl.useProgram(pp.program);
          currentProgram = pp.program;
          // Re-upload frame-level uniforms for the new program.
          gl.uniformMatrix4fv(pp.uniforms.viewMatrix, false, viewMatrix);
          gl.uniformMatrix4fv(pp.uniforms.projectionMatrix, false, projMatrix);
          gl.uniform1f(pp.uniforms.viewportHeight, renderH);
          if (pp.uniforms.hasFog != null) gl.uniform1i(pp.uniforms.hasFog, fogDensity > 0 ? 1 : 0);
          if (pp.uniforms.fogDensity != null) gl.uniform1f(pp.uniforms.fogDensity, fogDensity);
          if (pp.uniforms.fogColor != null) gl.uniform3f(pp.uniforms.fogColor, fogColorRGBA[0], fogColorRGBA[1], fogColorRGBA[2]);
        }
        // Upload authored custom uniforms if using an authored program.
        if (usedAuthored) {
          applyPointsAuthoredCustomUniforms(pp, entry.customUniforms, timeSeconds);
        }

        const nE = (k: string, d = 0) => sceneNumber(entry[k], d);
        if (nE("spinX") !== 0 || nE("spinY") !== 0 || nE("spinZ") !== 0) {
          sceneEulerMatrixInto(_pointsSpin, nE("spinX") * timeSeconds, nE("spinY") * timeSeconds, nE("spinZ") * timeSeconds, 0, 0, 0);
          sceneEulerMatrixInto(_pointsTilt, nE("rotationX"), nE("rotationY"), nE("rotationZ"), nE("x"), nE("y"), nE("z"));
          sceneMat4MultiplyInto(_pointsModelMat, _pointsTilt, _pointsSpin);
        } else {
          sceneEulerMatrixInto(_pointsModelMat, nE("rotationX"), nE("rotationY"), nE("rotationZ"), nE("x"), nE("y"), nE("z"));
        }
        sceneWebGLUploadPointModelMatrix(gl, pp, entry, _pointsTilt, _pointsModelMat);
        var count = nE("count");
        webglRenderTruthStats.pointInstancesSubmitted += Math.max(0, count);
        if (count <= 0) continue;

        var blendMode = typeof entry.blendMode === "string" ? entry.blendMode.toLowerCase() : "";
        if (blendMode === "additive") {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        } else if (blendMode === "alpha") {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        } else {
          gl.disable(gl.BLEND);
        }
        gl.depthMask(entry.depthWrite !== false && !softPP);
        gl.depthFunc(gl.LEQUAL);

        gl.uniform1f(pp.uniforms.opacity, clamp01(nE("opacity", 1)));
        var defaultColorRGBA = sceneColorRGBA(entry.color, [1, 1, 1, 1]);
        gl.uniform4f(pp.uniforms.defaultColor, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1);
        gl.uniform1f(pp.uniforms.defaultSize, nE("size", 1));
        gl.uniform1i(pp.uniforms.sizeAttenuation, entry.attenuation ? 1 : 0);
        gl.uniform1i(pp.uniforms.pointStyle, scenePointStyleCode(entry.style));
        gl.uniform1f(pp.uniforms.minPixelSize, Math.max(0, sceneNumber(entry.minPixelSize, 0)));
        gl.uniform1f(pp.uniforms.maxPixelSize, Math.max(0, sceneNumber(entry.maxPixelSize, 0)));
        if (softPP) softParticles.bind(softPP, entry);

        sceneWebGLCachePointArrays(entry, count);
        if (!entry._cachedPos) continue;
        const bindPtAttr = (slot: string, srcKey: string, loc: number, sz: number, data: any) => {
          // A later view of the same frame draws what the first one uploaded.
          const uploaded = entry._gosxViewVBO || (entry._gosxViewVBO = {});
          var b = entry._dynamic ? (pointsViewRepeat && uploaded[slot]) || (uploaded[slot] = ensureDynamicPointsVBO(entry, slot, data)) : ensureStaticPointVBO(entry, slot, srcKey, data);
          gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, 0, 0);
        };
        const setPtOpt = (has: boolean, uName: string, slot: string, srcKey: string, loc: number, sz: number, data: any, defVal: () => void) => {
          gl.uniform1i(pp.uniforms[uName], has ? 1 : 0);
          if (loc >= 0) { if (has) bindPtAttr(slot, srcKey, loc, sz, data); else { gl.disableVertexAttribArray(loc); defVal(); } }
        };
        bindPtAttr("_vboPos", "_vboPosSource", pp.attributes.position, 3, entry._cachedPos);
        setPtOpt(!!entry._cachedSizes, "hasPerVertexSize", "_vboSizes", "_vboSizesSource", pp.attributes.size, 1, entry._cachedSizes, () => gl.vertexAttrib1f(pp.attributes.size, nE("size", 1)));
        setPtOpt(!!entry._cachedColors, "hasPerVertexColor", "_vboColors", "_vboColorsSource", pp.attributes.color, 4, entry._cachedColors, () => gl.vertexAttrib4f(pp.attributes.color, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1));

        gl.drawArrays(gl.POINTS, 0, count);
        webglRenderTruthStats.pointsDrawn++;
        webglRenderTruthStats.pointInstancesDrawn += count;
        if (entry._computeParticlesSynthetic) {
          const st = webglComputeParticleDrawStats;
          st.drawEntries++; st.drawInstances += count; st.drawCalls++;
          if (softPP) st.softDrawCalls++;
          if (usedAuthored) { st.authoredDrawEntries++; st.authoredDrawInstances += count; st.authoredDrawCalls++; }
        }
      }

      // Restore state.
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      if (softParticles.used()) textureCache._sceneTextureEpoch++;

      // Switch back to PBR program.
      gl.useProgram(program);
    }

    function ensureClusteredPBRProgram() {
      if (clusteredPBRProgramFailed) return null;
      if (!clusteredPBRProgram) clusteredPBRProgram = createScenePBRProgram(gl, false, null, false, "clustered");
      if (!clusteredPBRProgram) { clusteredPBRProgramFailed = true; return null; }
      return scenePBRUsableProgramInfo(clusteredPBRProgram);
    }

    // Ensure the instanced PBR program is compiled (lazy init).
	    function ensureInstancedProgram() {
	      if (instancedProgram) return scenePBRUsableProgramInfo(instancedProgram);
	      if (instancedProgramFailed) return null;
	      instancedProgram = createScenePBRInstancedProgram(gl);
	      if (!instancedProgram) {
	        instancedProgramFailed = true;
	        console.warn("[gosx] Instanced PBR failed.");
	      }
	      return instancedProgram;
	    }

    // Look up or generate geometry for an instanced mesh entry.
    function getInstancedGeometry(mesh: any) { var custom = sceneWebGLResolveInstancedBufferGeometry(instancedGeometryCache, mesh, generateInstancedGeometry, gl, staticMeshArrayVBOs, pointsEntryBuffers); if (custom) return custom;
      var kind = normalizeInstancedGeometryKind(mesh && mesh.kind), r = sceneNumber(mesh && mesh.radius, 0.5);
      var spec: Record<string, any> = { size: sceneNumber(mesh && mesh.size, 0), width: sceneNumber(mesh.width, 1), height: sceneNumber(mesh.height, 1), depth: sceneNumber(mesh.depth, 1), radius: r, radiusTop: sceneNumber(mesh.radiusTop, r), radiusBottom: sceneNumber(mesh.radiusBottom, r), tube: sceneNumber(mesh.tube, 0.3), segments: sceneNumber(mesh.segments, 32), radialSegments: sceneNumber(mesh.radialSegments, 32), tubularSegments: sceneNumber(mesh.tubularSegments, 16) };
      var key = kind + ":" + Object.values(spec).join(":");
      return instancedGeometryCache[key] || (instancedGeometryCache[key] = generateInstancedGeometry(kind, spec));
    }

    function sceneInstancedColorBuffer(mesh: any, count: number, owner: object) {
      if (!mesh || count <= 0) return null;
      if (mesh._cachedInstanceColors && mesh._cachedInstanceColors.length >= count * 4) return mesh._cachedInstanceColors;
      return mesh._cachedInstanceColors = scenePrepareInstancedColors(owner, mesh.colors, count);
    }

    // Overlay phase: runs after the alpha and additive passes and before
    // points and post-processing, so tone mapping and bloom treat overlays like
    // the rest of the scene. Overlays never write depth. "always" skips the
    // depth test; "bias" keeps it and pulls the draw toward the camera.
    function drawOverlayPass(gl: any, drawList: any, bundle: any, viewMatrix: any, projMatrix: any, materials: any, frameMeta: any) {
      const steps = sceneOverlaySteps(drawList && drawList.overlay, bundle.instancedMeshes, materials);
      for (const step of steps) {
        applyBlendMode(gl, step.blend);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(false);
        gl.depthFunc(step.mode === "always" ? gl.ALWAYS : gl.LEQUAL);
        gl.polygonOffset(sceneOverlayBias().slope, sceneOverlayBias().units);
        if (step.mode === "bias") gl.enable(gl.POLYGON_OFFSET_FILL);
        if (step.mesh) { overlayOnly = step.mesh; drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "overlay"); overlayOnly = null; }
        else drawPBRObjectList(step.objects, bundle, materials, frameMeta?.frameRequest);
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }
      if (steps.length > 0) gl.depthFunc(gl.LEQUAL);
    }

    function drawInstancedMeshes(gl: any, bundle: any, viewMatrix: any, projMatrix: any, renderPass: any) {
      var meshes = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      if (!sceneWebGLAnyInstanced(meshes, bundle.materials || [], renderPass, overlayOnly)) {
        if (renderPass === "additive") retireInstancedStreams();
        return;
      }

      var ip = ensureInstancedProgram();
      if (!ip) return;
      var instancedProgram: any = undefined;
      function useInstancedProgram(next: any) {
        if (instancedProgram !== next) gl.useProgram(next);
        instancedProgram = next;
        const state = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
        if (state) state.activeProgram = next;
      }
      useInstancedProgram(ip.program);
      applyBlendMode(gl, renderPass);
      applyDepthMode(gl, renderPass);

      function uploadInstancedFrame(ip: any) { if (!ip.uniforms._hasFrameUBO) gl.uniform3f(ip.uniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z); uploadSceneFrameTo(ip.uniforms, bundle, viewMatrix, projMatrix); }
      var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      const uploads = { viewProjection: scratchSelenaViewProjection, selena: uploadSelenaUniforms, pbr: uploadPBRMaterial, custom: uploadCustomUniforms, value: selenaUniformValue, textureCache, placeholder: selenaPlaceholderTexture, detail: detailResources, detailEnabled };
      for (var i = 0; i < meshes.length; i++) {
        var mesh = meshes[i];
        if (!mesh.transforms || mesh.viewCulled) continue;
        var instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
        if (instanceCount <= 0) continue;
        var geom = getInstancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        var mat = materials[sceneNumber(mesh.materialIndex, 0)] || null;
        if (!mat && mesh.color) mat = { color: mesh.color, roughness: sceneNumber(mesh.roughness, 0.5), metalness: sceneNumber(mesh.metalness, 0) };
        if (!sceneInstancedPassMatches(mesh, mat, renderPass, overlayOnly)) continue;
        var surfaceIP = sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, mat, "instanced");
        if (surfaceIP === false) continue;
        var authored = surfaceIP ? null : sceneWebGLInstancedAuthoredProgram(gl, selenaProgramCache, mat, selectiveBloom);
        if (authored === false) continue;
        ip = authored || surfaceIP || selectInstancedDetailLobeProgram(mat);
        if (!ip) continue;
        useInstancedProgram(ip.program);
        if (!ip.selena) uploadInstancedFrame(ip);
        sceneWebGLBindInstancedMaterial(gl, ip, surfaceIP, mesh, mat, renderPass, uploads);

        const vaoState = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
        if (vaoState && typeof sceneWebGLResetVAOBinding === "function") sceneWebGLResetVAOBinding(gl, vaoState.vaoCache);
        // Record exactly what this pass binds. Reading the VAO back from the
        // driver for every instance batch can stall the entire command queue.
        const bindings: SceneWebGLVAOAttributeSpec[] | undefined = vaoState ? [] : undefined;
        var positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0], bindings);
        if (positionCapacity <= 0) continue;
        var drawVertexCount = Math.min(geom.vertexCount, positionCapacity);
        bindInstancedVertexAttribute(ip.attributes.normal, geom.normals, 3, [0, 1, 0], bindings);
        bindInstancedVertexAttribute(ip.attributes.uv, geom.uvs, 2, [0, 0], bindings);
        bindInstancedVertexAttribute(ip.attributes.tangent, geom.tangents, 4, [1, 0, 0, 1], bindings);

        const prep = prepareInstancedTransformsClamped(mesh, i, instanceCount);
        if (!prep) continue;
        const preparationOwner = prep.owner;
        var transformData = prep.transformData;
        instanceCount = Math.min(prep.instanceCount, instanceCount);
        instanceCount = Math.min(instanceCount, sceneInstancedAttributeCapacity(transformData, 16));
        var hasCullConfig = sceneWebGLInstancedCpuCulls(mesh);
        var instanceColorData = sceneInstancedColorBuffer(mesh, instanceCount, preparationOwner);
        if (hasCullConfig) {
          const culled = sceneWebGLCpuCullSurvivors(mesh, transformData, instanceColorData, instanceCount, extractFrustumPlanesJS(scratchSelenaViewProjection, true), sceneWebGLInstancedCullRadius(mesh, geom));
          if (culled.skip) continue;
          instanceCount = culled.instanceCount; transformData = culled.transformData; instanceColorData = culled.instanceColorData;
        }

        var hasInstanceColor = !!(instanceColorData && ip.attributes.instanceColor >= 0);
        if (ip.uniforms.hasInstanceColor) gl.uniform1i(ip.uniforms.hasInstanceColor, hasInstanceColor ? 1 : 0);
        var baseLoc = ip.attributes.instanceMatrix;
        if (baseLoc < 0) continue;
        var instancedAllowedAttribs: any = {};
        for (const a of [ip.attributes.position, ip.attributes.normal, ip.attributes.uv, ip.attributes.tangent]) if (a >= 0) instancedAllowedAttribs[a] = true;
        allowMat4(instancedAllowedAttribs, baseLoc);
        if (hasInstanceColor) instancedAllowedAttribs[ip.attributes.instanceColor] = true;
        sceneDisableUnownedVertexAttribArrays(instancedAllowedAttribs);
        const matrixBuffer = uploadInstancedStream(mesh, i, "transforms", transformData, instanceCount * 16);
        gl.bindBuffer(gl.ARRAY_BUFFER, matrixBuffer);
        bindInstanceMatrixAttributes(baseLoc, bindings, matrixBuffer, instanceCount * 64);
        const colorBuffer = hasInstanceColor ? uploadInstancedStream(mesh, i, "colors", instanceColorData, instanceCount * 4) : null;
        if (hasInstanceColor) bindInstanceColors(ip, colorBuffer, bindings);
        const streams = !authored ? [] : window.__gosx_scene3d_instanced_shaders_api.bindGL(gl, authored, mesh, geom, instanceCount, bindInstancedVertexAttribute, bindings);
        if (!streams) { finishCrowdBatchColors(ip); finishRigidBatchMatrices(ip.attributes); continue; }
        if (vaoState) vaoState.instancedDrawInfo = { program: ip.program, bindings };
        try {
          sceneWebGLWithDoubleSided(gl, mesh, mat, () => {
            sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, drawVertexCount, instanceCount, sceneCachedBuffer);
            if (vaoState && typeof sceneWebGLResetVAOBinding === "function") sceneWebGLResetVAOBinding(gl, vaoState.vaoCache);
          });
        } finally {
          if (vaoState) vaoState.instancedDrawInfo = null;
        }
        if (hasInstanceColor) finishCrowdBatchColors(ip);
        finishRigidBatchMatrices(ip.attributes);
        if (authored) window.__gosx_scene3d_instanced_shaders_api.releaseGL(gl, streams);
      }
      useInstancedProgram(program);
      if (renderPass === "additive") retireInstancedStreams();
    }
    function selectInstancedDetailLobeProgram(mat: any) {
      return (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) ? scenePBRUsableProgramInfo(pbrDetailLobeProgram(mat, "instanced", function() { return createScenePBRInstancedProgram(gl, false, Boolean(mat.detail), true); })) : ensureInstancedProgram();
    }

    function dispose() {
      window.__gosx_scene3d_data_texture_api?.release?.(gl);
      sceneWebGLDisposeDetail(gl, detailResources);
      sceneWebGLDisposePBRLobeResources(gl, lobeResources);
      if (skyResources.renderer) skyResources.renderer.dispose(); sceneCloudDispose(skyResources);
      if (oceanResources.renderer) oceanResources.renderer.dispose(); terrainResources.dispose?.(); window.__gosx_scene3d_elio_synth_api?.disposeDevice(gl); if (oceanResources.fft) oceanResources.fft.dispose(); sceneReflectDispose(oceanResources); sceneWebGLSyncElioGraphs(gl, oceanResources, null, null, textureCache, 0, true);
      skyResources.renderer = null; oceanResources.renderer = null; oceanResources.failed = false;
      transmissionResources.dispose(); window.__gosx_scene3d_hair_sss_wgpu_api?.disposeHairWebGL?.(gl); window.__gosx_scene3d_crowd_api?.dispose(gl); window.__gosx_scene3d_ribbon_api?.dispose(gl); window.__gosx_scene3d_splat_api?.dispose?.(canvas?.parentNode?.id || canvas?.id || "");
      softParticles.dispose(); exposureGL.dispose();
      scenePBRDisposeProgramQueue(gl);

      // Drop cached GL_MAX_* constants: covers context loss (mount.ts calls
      // dispose() first) and normal teardown alike.
      sceneInvalidateGLConstantCache(gl);
      // The base warm record is consumed during construction. A crowd record
      // can remain unused when the requested rig is ineligible; keep that GL
      // ownership renderer-local and release it with the renderer.
      if (pbrProgram.initialProgramOwner) {
        discardScenePBRInitialPrograms(gl, pbrProgram.initialProgramOwner);
      }
      for (const pair of Array.from(directMeshAttributeCache.entries())) {
        retireWebGLDirectMeshEntry(pair[0], pair[1]);
      }
      webGLTelemetryAttributeCache = Object.create(null);
      for (const b of [positionBuffer, normalBuffer, uvBuffer, tangentBuffer, jointsBuffer, weightsBuffer, shadowState.buffer, shadowState.maskUV]) if (b) gl.deleteBuffer(b);
      gl.deleteTexture(selenaPlaceholderTexture);
      disposeClusteredLightingResources();
      for (const buf of pointsEntryBuffers) gl.deleteBuffer(buf);
      for (const c of [pointsEntryBuffers, instancedStreamRecords, rigidBatchRecords, meshColorVisibility, rigidObjectBatches, staticPointEntries, activeStaticPointEntries, staticPointKeyedVBOs, activeStaticPointKeys]) c.clear();
      sceneWebGLSafeDisposeTurbo(gl); disposeCrowdResources(); sceneDisposeJointPalette(gl);
      const safeDispose = (fn: any) => { if (typeof fn === "function") { try { fn(); } catch (_e) {} } };
      for (const k of ["uv1", "color0"]) safeDispose(() => window.__gosx_scene3d_asset_ext[k]?.dispose?.(gl));
      computeParticles.dispose();
      textureCache._gosxGeneration.disposed = true; textureCache._gosxGeneration.onResourceReady();
      for (const record of textureCache.values()) {
        if (record) { record.disposed = true; if (typeof scenePBRRevokeBasisFallbackURL === "function") scenePBRRevokeBasisFallbackURL(record); if (record.image) record.image.onload = record.image.onerror = null; if (record.texture) gl.deleteTexture(record.texture); }
      }
      textureCache.clear();
      disposeOwnedProgram(shadowState.skinnedProgram);
      for (const p of Object.values(shadowState.masks || {})) disposeOwnedProgram(p);
      shadowState.masks = shadowState.skinnedProgram = null;
      for (var si = 0; si < shadowSlots.length; si++) { disposeShadowSlot(gl, shadowSlots[si]); shadowSlots[si] = null; }
      shadowAtlas.dispose(); shadowState.authored?.dispose();
      if (postProcessor) { postProcessor.dispose(); postProcessor = null; }
      for (const p of [rigidShadowProgram, shadowProgram, skinnedProgram, pointsProgram, instancedProgram]) disposeOwnedProgram(p);
      skinnedProgram = pointsProgram = instancedProgram = null;
      for (const r of pointsAuthoredGLPrograms.values()) if (r && !r.failed) disposeOwnedProgram(r);
      pointsAuthoredGLPrograms.clear();
      instancedGeometryCache = {};
      for (const map of [customProgramCache, selenaProgramCache]) {
        for (const r of map.values()) disposeOwnedProgram(r && r.program);
        map.clear(); scenePBRAuthoredProgramKeys.delete(map);
      }
      sceneWebGLDisposeSelenaSurfaces(selenaSurfacePrograms, disposeOwnedProgram);

      if (lineProgram && lineResources) {
        disposeSceneWebGLRenderer(gl, lineProgram, lineResources);
      }

      disposeOwnedProgram(pbrProgram);
    }

    var textureVariantTokens = [];
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_scene3d_texture_tokens === "function") {
        textureVariantTokens = window.__gosx_scene3d_texture_tokens("webgl", gl);
      }
    } catch (_textureVariantError) {
      textureVariantTokens = [];
    }
    var textureVariantContext = {
      backend: "webgl",
      // This renderer owns scenePBRUploadKTX2Texture. Do not consult the
      // page-global KTX2 reader here: the glTF sub-feature may load after the
      // renderer, and sceneLoadGLTFModel settles that reader before selection.
      uploadReady: typeof scenePBRUploadKTX2Texture === "function",
      tokens: Array.isArray(textureVariantTokens) ? textureVariantTokens.slice().sort() : [],
    };

    function diagnostics() {
      var failedTextures = 0, loadedTextures = 0;
      for (const r of textureCache.values()) { if (r?.failed) failedTextures++; if (r?.loaded && !r.placeholder) loadedTextures++; }
      return {
        renderer: "webgl", crowdPaletteUploads, crowdPaletteBytes, crowdPaletteTextures: crowdAtlasTextures.size,
        fragmentTextureUnits: sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0),
        textureCacheEntries: textureCache.size, loadedTextures, failedTextures,
        ibl: Object.assign({ requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 }, uniforms._gosxIBLDiagnostics || {}),
        textureVariantContext: { backend: textureVariantContext.backend, uploadReady: textureVariantContext.uploadReady, tokens: textureVariantContext.tokens.slice() },
        retainedGeometry: webGLRetainedMeshBufferStats(), selenaSurfaceStats: sceneWebGLSelenaSurfaceStats(selenaSurfacePrograms),
        postProcessing: postProcessor?.diagnostics?.() || { linearSceneInput: true, hdrIntermediate: false, intermediateFormat: "unallocated", degraded: false, degradationReason: "" },
      };
    }

    //
    function renderSurfaces(bundle: any, target: any) {
      renderScenePBRSurfaces(gl, bundle, canvas, lineResources, target);
    }

    ensureInstancedProgram();

    var frameTimer = createSceneWebGLFrameTimer(gl);
    return {
      kind: "webgl",
      supportsRetainedGeometry: true,
      supportsWorldBakedAttributeViews: true,
      getFailureReason: function() { return scenePBRShaderFailureReason(program); },
      get supportsRigidImportedBatches() {
        return scenePBRPassReady(gl, instancedProgram) && instancedProgram.attributes.instanceMatrix >= 0;
      },
      prepareCrowdAtlas, texturePreparation: { generation: textureCache._gosxGeneration, load: (url: any, descriptor: any, role: any, colorSpace: any, retryFailed = false) => scenePBRLoadTexture(gl, url, textureCache, descriptor, role, colorSpace, retryFailed) },
      // prepareCrowdMotionShaders: call eagerly at hydration time, exactly
      // like prepareCrowdAtlas -- the color/shadow-pass draw dispatch reads
      // crowdMotionProgram directly (see drawPBRObjectList's rigidProgram
      // selection), so a page whose first crowd-motion batch reaches
      // render() before this has ever run would silently skip drawing it.
      prepareCrowdMotionShaders,
  //
      render: function(bundle: any, viewport: any, frameMeta: any) {
        var token = frameTimer.begin();
        try { return render(bundle, viewport, frameMeta); }
        finally { frameTimer.end(token); }
      },
      getFrameTiming: frameTimer.snapshot,
      pollPerformanceSample: frameTimer.sample,
      getPerformanceTimingStatus: frameTimer.timingStatus,
      suppressedPostFXAddsFXAA: function(kept: boolean) { return scenePBRSuppressedFXAA(gl, kept === true); }, screenFX: Boolean((globalThis as any).__gosx_scene3d_screen_fx_api), // whether the mesh shaders were built with its outputs
      // The chain the last frame drew from the author's effects, after the atmosphere tier and the draw path dropped what they cannot run.
      // The mount weighs it, not its own chain, to decide whether suppression takes work off the frame. Null before the first frame.
      drawnPostEffects: function() { return lastPostEffects; },
      renderSurfaces: renderSurfaces,
      dispose: function() { frameTimer.dispose(); dispose(); },
      textureReadiness: function() { return scenePBRTextureReadiness(textureCache); }, diagnostics: diagnostics, iblStatus: function() { return uniforms._gosxIBLDiagnostics || null; }, shaderPrograms: function() { const q = scenePBRCompileContext(gl); return { total: q.total, pending: q.pending.size + (oceanResources.loading ? 1 : 0), failed: q.failed }; },
      type: "webgl-pbr",
      textureVariantContext: textureVariantContext,
    };
  }

  function sceneWebGLCommandSequence(bundle: any, viewport: any, previousPrepared: any) {
    const prepared = prepareScene(
      bundle || {},
      bundle && bundle.camera || {},
      viewport || {},
      previousPrepared || null
    );
    return scenePreparedCommandSequence(prepared);
  }

  // --- Integration ---

  var scenePBRPostCanvasAntialiasFallback = new WeakSet();
  var scenePBRMultisampleCanvas = new WeakSet();
  // The samples per pixel of the post chain's scene target, where the scene is antialiased.
  var scenePBRPostSamples = new WeakMap<object, number>();
  const scenePBRCanvasFXAAEffects = [{ kind: "fxaa" }];
  // One sample where FXAA stands in for the canvas, or the governor has kept only its cheaper FXAA pass.
  function sceneWebGLPostSamples(gl: any, views: any, fxaaFallback: any, meta: any) {
    return views || fxaaFallback || meta?.postFXSuppressed || meta?.compositeOverWater ? 1 : scenePBRPostSamples.get(gl) || 1;
  }
  function sceneWebGLSpecularUnsupported(gl: any, meta: any) {
    return !gl.getExtension("EXT_color_buffer_float") || meta?.qualityOptions?.selectiveSpecular === false;
  }
  function sceneWebGLShadowSlot(gl: any, slot: any, size: number, cascades: number, staticLayers: number) {
    return slot || createSceneShadowSlot(gl, size, cascades, staticLayers === 1);
  }
  // A quality rung may redraw shadow maps every Nth frame only. A kept map keeps the matrices it was drawn with.
  // A still scene draws no further frame by itself, so ask for one until the map is due, or it stays behind its casters.
  function sceneWebGLShadowHeld(slot: any, cadence: number, canvas: any) {
    slot.frame = (slot.frame | 0) + 1;
    const held = slot.frame > 1 && (slot.frame - 1) % Math.max(1, Math.min(8, Math.floor(cadence || 1))) !== 0;
    if (held && canvas.parentNode?.getAttribute("data-gosx-scene3d-render-loop-wants-animation") === "false") canvas.dispatchEvent(new Event("gosx:scene3d:program-ready", { bubbles: true }));
    return held;
  }
  function scenePBRCanvasAntialias(props: any, capability: any, ignorePost = false) {
    const caps = capability || {};
    const requestedSamples = Math.max(0, Math.floor(sceneNumber(props && props.msaaSamples, 0)));
    if (requestedSamples > 1) return true;
    if (requestedSamples === 1) return false;
    const tierDefault = caps.tier === "full" && !caps.lowPower && !caps.reducedData;
    const scene = props && props.scene || {};
    const effects = scene.postEffects || scene.postFX || props && (props.postEffects || props.postFX);
    if (!ignorePost && Array.isArray(effects) && effects.length && !sceneBool(props && props.deferPostFX, sceneBool(props && props.progressivePostFX, false))) return false;
    return sceneBool(props && props.antialias, tierDefault);
  }

  // Adaptive suppression can leave a chain of tone mapping, which draws into the single-sample post target.
  // A canvas that would be antialiased without post effects (its own MSAA, or the private FXAA fallback) then gets FXAA appended.
  // The fallback also draws FXAA alone for an empty chain; a canvas with its own MSAA draws an empty chain directly.
  // `kept` says the chain suppression leaves is not empty. The mount asks through suppressedPostFXAddsFXAA before it
  // suppresses, so it never trades an effect for an FXAA pass that costs more.
  function scenePBRSuppressedFXAA(gl: WebGL2RenderingContext, kept: boolean): boolean {
    return scenePBRPostCanvasAntialiasFallback.has(gl) || (kept && scenePBRMultisampleCanvas.has(gl));
  }

  function scenePBRSuppressedEdgeEffects(gl: WebGL2RenderingContext, frameMeta: any, effects: any[]): any[] {
    if (!effects.length || !frameMeta?.postFXSuppressed || !scenePBRSuppressedFXAA(gl, true)) return effects;
    return effects.some(function(effect) { return effect.kind === "fxaa"; }) ? effects : effects.concat(scenePBRCanvasFXAAEffects);
  }

  function createScenePBRContext(canvas: any, props: any, capability: any, canvasAlpha: any = null, ignorePost = false) {
    if (!canvas || typeof canvas.getContext !== "function") return null;
    const caps = capability || {};
    try {
      const useCanvasAlpha = canvasAlpha == null ? sceneCanvasAlpha(props) : canvasAlpha;
      const antialias = scenePBRCanvasAntialias(props, caps, ignorePost);
      const gl = canvas.getContext("webgl2", {
        alpha: useCanvasAlpha,
        premultipliedAlpha: useCanvasAlpha,
        antialias,
        depth: true,
        powerPreference: caps.lowPower || caps.tier === "constrained" ? "low-power" : "high-performance",
        // Made for the headset's GPU from the start, so entering XR never has to lose the context.
        ...(props?.xr ? { xrCompatible: true } : null),
      });
      if (gl && scenePBRCanvasAntialias(props, caps, true)) {
        (antialias ? scenePBRMultisampleCanvas : scenePBRPostCanvasAntialiasFallback).add(gl);
        scenePBRPostSamples.set(gl, Math.floor(sceneNumber(props && props.msaaSamples, 0)) || 4);
      }
      return gl;
    } catch (_error) {
      return null;
    }
  }

  function scenePBRInitialRequestsCrowd(props: any, state: any) {
    const rawScene = props && props.scene && typeof props.scene === "object" ? props.scene : null;
    const batches = state && Array.isArray(state.instancedGLBMeshes)
      ? state.instancedGLBMeshes
      : (rawScene && Array.isArray(rawScene.instancedGLBMeshes) ? rawScene.instancedGLBMeshes : []);
    return batches.some(function(batch: any) {
      return batch && typeof batch.src === "string" && batch.src.trim() &&
        Array.isArray(batch.instances) && batch.instances.some(function(instance: any) {
          return instance && typeof instance.animation === "string" && instance.animation.trim();
        });
    });
  }

  async function prepareScenePBRInitialRenderer(canvas: any, props: any, capability: any, options: any) {
    const gl = createScenePBRContext(canvas, props, capability);
    if (!gl) return { gl: null as any, prepared: false };
    const opts = options || {};
    const owner = await prepareScenePBRInitialPrograms(gl, Object.assign({}, opts, {
      crowd: scenePBRInitialRequestsCrowd(props, opts.state),
    }));
    return { gl, prepared: Boolean(owner), owner };
  }

  // Try to create a PBR renderer. If PBR shader compilation fails,
  // returns null so the caller can use the legacy renderer.
  function createScenePBRRendererOrFallback(gl: any, canvas: any, options: any) {
    if (!gl || !canvas) {
      return null;
    }
    // Require WebGL2 context for GLSL ES 3.0 features.
    if (typeof WebGL2RenderingContext === "undefined" || !(gl instanceof WebGL2RenderingContext)) {
      return null;
    }
    var renderer = null;
    const initialProgramOwner = scenePBRInitialProgramOwner(gl);
    try {
      renderer = createScenePBRRenderer(gl, canvas);
    } catch (e) {
      scenePBRDisposeInitialOwner(gl, initialProgramOwner);
      console.warn("[gosx] PBR renderer creation failed:", e);
      return null;
    }
    if (!renderer) scenePBRDisposeInitialOwner(gl, initialProgramOwner);
    return renderer;
  }

  if (typeof window !== "undefined") {
    window.__gosx_scene3d_resource_api = Object.assign(window.__gosx_scene3d_resource_api || {}, {
      shadowPassHash: sceneShadowPassHash,
      computeCascadeSplits: sceneShadowComputeCascadeSplits,
      frustumSubCorners: sceneShadowFrustumSubCorners,
      fitLightSpaceOrtho: sceneShadowFitLightSpaceOrtho,
    });
  }

  if (typeof sceneBackendRegistry !== "undefined" && sceneBackendRegistry) {
    sceneBackendRegistry.register("webgl", {
      capabilities: ["webgl", "webgl2", "shaders", "instancing", "shadows"],
      create: function(canvas: any, props: any, capability: any) {
        const caps = capability || {};
        if (typeof createScenePBRRendererOrFallback === "function") {
          const gl = createScenePBRContext(canvas, props, caps);
          if (gl) {
            const pbrRenderer = createScenePBRRendererOrFallback(gl, canvas, {});
            if (pbrRenderer) {
              return pbrRenderer;
            }
          }
        }
        return createSceneWebGLRenderer(canvas, {
          antialias: caps.tier === "full" && !caps.lowPower && !caps.reducedData,
          powerPreference: caps.lowPower || caps.tier === "constrained" ? "low-power" : "high-performance",
        });
      },
    });
  }

  // Open the KTX2 variant-swap gate for a WebGL2 page.
  //
  // Same contract as the WebGPU renderer: 19-scene-gltf.js reads
  // sceneKTX2UploadPathReady(), which tests this global, before it swaps an
  // image URI for a block variant. Assign only when this chunk really runs, so
  // a page with no WebGL2 renderer never claims an upload path it lacks.
  //
  // A WebGPU page loads its own renderer chunk and assigns its own uploader.
  // Whichever chunk lands last wins the global, and both uploaders are correct
  // for the renderer that owns them, because scenePBRTextureRecord and
  // wgpuLoadTexture each call their own function directly. The global is the
  // gate flag, not the dispatch table.
  if (typeof window !== "undefined" && window.__gosx_scene3d_ktx2_texture_loader == null) {
    window.__gosx_scene3d_ktx2_texture_loader = scenePBRUploadKTX2Texture;
  }

  function sceneSelenaAutoUniformValue(name: any, time: any, proximity: any) {
    if (name === "time") return time;
    if (name === "cameraProximity") return proximity;
    return undefined;
  }
  function sceneWebGLSyncFrameMeta(tc: any, t: any, b: any) { tc.time = t; tc.exposure = sceneNumber(b && b.environment && b.environment.exposure, 1); }
  function sceneWebGLInitEngineTextures(tc: any) { if (tc) tc._gosxSelenaEngineTextures = { planarReflection: null, opaqueColor: null, opaqueDepth: null }; }
  function sceneWebGLSyncEngineTextures(tc: any, ref: any, tr: any) { var e = tc && tc._gosxSelenaEngineTextures; if (!e) return; if (ref) Object.assign(e, { planarReflection: ref.planar || null, opaqueColor: ref.color || null, opaqueDepth: ref.depth || null }); var tt = tr && tr.texture && tr.texture(); if (tt) e.opaqueColor = tt; }
  function sceneWebGLDirectAttrKey(n: any) { return n === "position" ? "positions" : n === "normal" ? "normals" : n === "uv" ? "uvs" : n === "tangent" ? "tangents" : ""; }
  function sceneWebGLBindTangents(n: any, b: any, dv: any, run: any) { if (n !== "tangent" || !b.worldMeshTangents || dv) return false; run(); return true; }
  function sceneWebGLSetDefaultSelenaAttr(gl: any, loc: any, n: any) { if (n === "uv") gl.vertexAttrib2f(loc, 0, 0); else if (n === "tangent") gl.vertexAttrib4f(loc, 1, 0, 0, 1); else gl.vertexAttrib3f(loc, 0, 0, n === "normal" ? 1 : 0); }
  function sceneWebGLDrawSelenaTriangles(gl: any, obj: any, mat: any, ref: any, idx: any, cnt: any) { sceneWebGLWithDoubleSided(gl, obj, mat, () => { sceneWebGLBeginReflectedFrontFace(gl, ref); if (idx > 0) gl.drawElements(gl.TRIANGLES, idx, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, cnt); sceneWebGLEndReflectedFrontFace(gl, ref); }); }
  // Back faces are culled for each mesh draw unless the mesh, its material or a
  // sprite asks for both. The mirrored reflection pass flips every winding, so it
  // culls nothing.
  var sceneWebGLCullOff = false;
  function sceneWebGLWithDoubleSided(gl: WebGL2RenderingContext, mesh: any, mat: any, run: () => void) { var cull = !(sceneWebGLCullOff || mesh?.doubleSided || mat?.doubleSided || mesh?.kind === "sprite" || mat?.kind === "sprite"); var restore = cull && !gl.isEnabled?.(gl.CULL_FACE); if (cull) gl.enable(gl.CULL_FACE); try { run(); } finally { if (restore) gl.disable(gl.CULL_FACE); } }
  function sceneWebGLDrawPBRMesh(gl: WebGL2RenderingContext, obj: any, mat: any, draw: any) { var ref = draw[0], idx = draw[1], cnt = draw[2]; sceneWebGLWithDoubleSided(gl, obj, mat, () => { sceneWebGLBeginReflectedFrontFace(gl, ref); if (idx > 0) gl.drawElements(gl.TRIANGLES, idx, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, cnt); sceneWebGLEndReflectedFrontFace(gl, ref); }); }
  function sceneWebGLInitPostProcessor(gl: WebGL2RenderingContext, hooks: any, create: any) { hooks.resolveUniform._bindPostTextures = (p: any, layout: any, mat: any) => sceneWebGLBindSelenaTextures(gl, { program: p, layout }, mat, hooks.textureCache, hooks.placeholder); return create(gl, hooks.resolveUniform); }
  function sceneWebGLSelenaDecodeHexColor(value: any): number[] | null { var fn: any = sceneWebGLSelenaDecodeHexColor; var cache: Map<string, number[]> = fn._cache || (fn._cache = new Map<string, number[]>());
    if (typeof value !== "string") return null; var key: string = value.trim(); var cached: number[] | undefined = cache.get(key); if (cached) return cached.slice();
    var m: any = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(key);
    if (!m) return null;
    var h: string = m[1], out: number[] = [];
    if (h.length <= 4) { for (var i: number = 0; i < h.length; i++) out.push(parseInt(h.charAt(i) + h.charAt(i), 16) / 255); }
    else { for (var j: number = 0; j < h.length; j += 2) out.push(parseInt(h.substring(j, j + 2), 16) / 255); }
    if (cache.size >= 256) { var oldest: string | undefined = cache.keys().next().value; if (oldest !== undefined) cache.delete(oldest); else cache.clear(); } cache.set(key, out.slice()); return out;
  }
  function sceneWebGLSelenaColorComponents(value: any, size: number): number[] {
    var c: number[] | null = sceneWebGLSelenaDecodeHexColor(value);
    if (!c) return Array(size).fill(0);
    while (c.length < size) c.push(size === 4 ? 1 : 0);
    return c.slice(0, size);
  }
  function sceneWebGLSelenaElementComponents(value: any, size: number): number[] {
    if (typeof value === "string") return sceneWebGLSelenaColorComponents(value, size);
    var nested = Boolean(value && typeof value !== "string" && typeof value.length === "number"), out: number[] = [];
    for (var i: number = 0; i < size; i++) out.push(sceneNumber(nested ? value[i] : (i === 0 ? value : 0), 0));
    return out;
  }
  function sceneWebGLSelenaIntValue(value: any, type: any): number {
    var raw: any = value && typeof value !== "string" && typeof value.length === "number" ? value[0] : value;
    if (String(type || "") === "bool") return raw === true || raw === "true" || (typeof raw === "number" && raw !== 0) ? 1 : 0;
    return Math.trunc(sceneNumber(raw, 0)) | 0;
  }
  function sceneWebGLSelenaUploadIntScalar(gl: any, loc: any, type: any, value: any): void { gl.uniform1i(loc, sceneWebGLSelenaIntValue(value, type)); }
  function sceneWebGLSelenaUploadUintScalar(gl: any, loc: any, value: any): void { gl.uniform1ui(loc, Math.trunc(sceneNumber(value && typeof value !== "string" && typeof value.length === "number" ? value[0] : value, 0)) >>> 0); }
  function sceneWebGLSelenaUploadHexColor(gl: any, loc: any, type: any, value: any): void {
    var size: number = String(type || "") === "vec4" ? 4 : 3, c = sceneWebGLSelenaColorComponents(value, size);
    if (size === 4) gl.uniform4f(loc, c[0], c[1], c[2], c[3]); else gl.uniform3f(loc, c[0], c[1], c[2]);
  }
  function sceneWebGLSelenaUploadUniformArrayImpl(gl: any, loc: any, type: any, value: any, count: number): void {
    var isSeq = (v: any) => Boolean(v && typeof v !== "string" && typeof v.length === "number");
    var t: string = String(type || ""), size: number = sceneSelenaFloatCount(type), seq = isSeq(value);
    if (t === "int" || t === "bool") { var ints = new Int32Array(count); for (var ii = 0; ii < count; ii++) ints[ii] = sceneWebGLSelenaIntValue(seq ? value[ii] : (ii === 0 ? value : 0), t); gl.uniform1iv(loc, ints); return; }
    if (t === "uint") { var uints = new Uint32Array(count); for (var ui = 0; ui < count; ui++) uints[ui] = Math.trunc(sceneNumber(seq ? value[ui] : (ui === 0 ? value : 0), 0)) >>> 0; gl.uniform1uiv(loc, uints); return; }
    var nested: boolean = (t === "vec3" || t === "vec4") && (typeof value === "string" || (seq && count > 0 && (typeof value[0] === "string" || isSeq(value[0]))));
    if (nested) { var packed = new Float32Array(size * count); for (var ni = 0; ni < count; ni++) { var comps = sceneWebGLSelenaElementComponents(typeof value === "string" ? value : value[ni], size); for (var nc = 0; nc < size; nc++) packed[ni * size + nc] = comps[nc]; } if (size === 4) gl.uniform4fv(loc, packed); else gl.uniform3fv(loc, packed); return; }
    var flat: any = seq ? value : [], data: Float32Array;
    if (flat instanceof Float32Array && flat.length >= size * count) data = flat.subarray(0, size * count);
    else { data = new Float32Array(size * count); for (var fi: number = 0; fi < data.length; fi++) data[fi] = sceneNumber(flat[fi], 0); }
    if (size === 4) gl.uniform4fv(loc, data); else if (size === 3) gl.uniform3fv(loc, data); else if (size === 2) gl.uniform2fv(loc, data); else gl.uniform1fv(loc, data);
  }
  function sceneWebGLCachedUniformLocation(gl: any, p: any, n: any) { var l = p._customUniformLocs || (p._customUniformLocs = Object.create(null)); return n in l ? l[n] : (l[n] = gl.getUniformLocation(p.program, n)); }
  function sceneWebGLSyncElioGraphs(gl: any, owner: any, bundle: any, cam: any, tc: any, time: any, disposeOnly: any) { var bag = tc ? (tc._gosxElioExports = Object.create(null)) : null, api = window.__gosx_elio_graph; if (disposeOnly || !api?.syncSceneGraphs) { if (owner) owner._gosxElioLastTime = null; api?.syncSceneGraphs?.(owner, null, "webgl2", null, null, true); return; } var prev = owner && owner._gosxElioLastTime, clock = typeof prev === "number" ? Math.max(0, time - prev) : 0, dt = Math.min(0.25, clock); if (owner) owner._gosxElioLastTime = time; var nodePose = function(id: any) { var reg = window.__gosx_scene3d_node_poses; return reg && reg[id] ? reg[id] : null; }; if (bag) Object.assign(bag, api.syncSceneGraphs(owner, bundle?.computeGraphs, "webgl2", { gl: gl, caps: typeof sceneWaterGLFloatCaps !== "undefined" ? sceneWaterGLFloatCaps : null, textureCache: tc, nodePose: nodePose }, { computeBudgetScale: bundle?.computeBudgetScale, time: time, dt: dt, accumulateDt: clock, cameraX: cam ? Number(cam.x) || 0 : 0, cameraY: cam ? Number(cam.y) || 0 : 0, cameraZ: cam ? Number(cam.z) || 0 : 0, nodePose: nodePose }) || {}, owner?.fft?.exports?.() ? { ocean: owner.fft.exports() } : {}); }
  function sceneWebGLBindElioUrl(gl: any, unit: any, samplerLoc: any, hasLoc: any, url: any, tc: any, ph: any, status = false) { var trimmed = typeof url === "string" ? url.trim() : "", parts = trimmed.startsWith("gosx:elio:") ? trimmed.slice(10).split(":") : trimmed.startsWith("elio:") ? trimmed.slice(5).split(":") : null; if (!parts || parts.length < 2) return false; var exp = tc?._gosxElioExports?.[parts[0]]?.[parts.slice(1).join(":")]; if (hasLoc != null) gl.uniform1i(hasLoc, exp && exp.tex ? 1 : 0); scenePBRBindTexture(gl, unit, (exp && exp.tex) || ph, gl.TEXTURE_2D); if (samplerLoc != null) gl.uniform1i(samplerLoc, unit); return status ? (exp && exp.tex ? 1 : -1) : true; }
  function sceneWebGLBindElioTexture(gl: any, unit: any, loc: any, mat: any, tex: any, tc: any, ph: any) { var n = tex && tex.name, val = typeof sceneSelenaMaterialValue === "function" ? sceneSelenaMaterialValue(mat, n) : (mat?.customUniforms?.[n] ?? mat?.[n]), raw = typeof val === "string" ? val : val && (val.resource || val.ref || val.sceneResource); return sceneWebGLBindElioUrl(gl, unit, loc, null, raw, tc, ph); }
  function sceneWebGLSafeInvalidateVAOBuffer(gl: WebGL2RenderingContext, buffer: WebGLBuffer | null, byteLength?: number): void {
    //
    if (typeof sceneWebGLInvalidateContextVAOBuffer === "function") sceneWebGLInvalidateContextVAOBuffer(gl, buffer, byteLength);
  }
  function sceneWebGLSafeSyncFrameUBO(gl: WebGL2RenderingContext, program: WebGLProgram, view: Float32Array, proj: Float32Array, cam: any, bundle: any, linear: boolean): void {
    //
    if (typeof sceneWebGLSyncFrameUBO === "function") sceneWebGLSyncFrameUBO(gl, program, view, proj, cam, bundle, linear);
  }
  function sceneWebGLSafeSyncLightsUBO(gl: WebGL2RenderingContext, program: WebGLProgram, lights: any, environment: any): void {
    //
    if (typeof sceneWebGLSyncLightsUBO === "function") sceneWebGLSyncLightsUBO(gl, program, lights, environment);
  }
  function sceneWebGLSafeSyncMaterialUBO(gl: WebGL2RenderingContext, program: WebGLProgram, mat: any, matIndex: number, textureCache: any, lobeMapMask: number): void {
    //
    if (typeof sceneWebGLSyncMaterialUBO === "function") sceneWebGLSyncMaterialUBO(gl, program, mat, matIndex, textureCache, lobeMapMask);
  }
  function sceneWebGLSafeBindProgramUBOs(gl: WebGL2RenderingContext, program: WebGLProgram): void {
    //
    if (typeof sceneWebGLBindProgramUBOs === "function") sceneWebGLBindProgramUBOs(gl, program);
  }
  function sceneWebGLSafeBindDirectVAO(gl: WebGL2RenderingContext, program: WebGLProgram, obj: any, attribs: any, directMeshCache: WeakMap<object, any>): boolean {
    //
    return typeof sceneWebGLBindDirectVAO === "function" ? Boolean(sceneWebGLBindDirectVAO(gl, program, obj, attribs, directMeshCache)) : false;
  }
  function sceneWebGLSafeResetVAO(gl: WebGL2RenderingContext): void {
    //
    if (typeof sceneWebGLResetVAO === "function") sceneWebGLResetVAO(gl);
  }
  function sceneWebGLSafeDrawInstancedBatch(gl: WebGL2RenderingContext, indexCount: number, vertexCount: number, instanceCount: number, batch?: any): void {
    //
    if (typeof sceneWebGLDrawInstancedBatch === "function") { sceneWebGLDrawInstancedBatch(gl, indexCount, vertexCount, instanceCount, batch); return; }
    if (indexCount > 0) gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
  }
  function sceneWebGLSafeDisposeTurbo(gl: WebGL2RenderingContext): void {
    //
    if (typeof sceneWebGLDisposeTurboState === "function") sceneWebGLDisposeTurboState(gl);
  }
  function sceneWebGLInstancedVertsMatch(a: any, b: any): boolean {
    return a.count === b.count && sceneInstancedTypedArrayEqual(a.positions, b.positions) &&
      sceneInstancedTypedArrayEqual(a.normals, b.normals) && sceneInstancedTypedArrayEqual(a.uvs, b.uvs) &&
      sceneInstancedTypedArrayEqual(a.tangents, b.tangents) && sceneInstancedTypedArrayEqual(a.indices, b.indices);
  }
  // Streams are retained by reference only for immutable geometry at one revision (the
  // snapshot contract). Mutable or dynamic streams can change in place, so a record keeps a
  // private copy ("snap") and compares against it before it reuses the derived geometry.
  function sceneWebGLInstancedRetainsContent(v: any): boolean {
    return v.immutable === true && v.dynamic !== true && Number.isSafeInteger(v.revision) && v.revision >= 0;
  }
  function sceneWebGLInstancedStreamCopy(a: any): any {
    return a && typeof a.slice === "function" ? a.slice() : a;
  }
  function sceneWebGLInstancedSnapshot(v: any): any {
    return { count: v.count, positions: sceneWebGLInstancedStreamCopy(v.positions), normals: sceneWebGLInstancedStreamCopy(v.normals), uvs: sceneWebGLInstancedStreamCopy(v.uvs), tangents: sceneWebGLInstancedStreamCopy(v.tangents), indices: sceneWebGLInstancedStreamCopy(v.indices) };
  }
  // sameObject: the record was found by this exact vertices object, so unchanged streams and
  // revision prove unchanged content; otherwise (lookup by mesh id) equal content is enough.
  function sceneWebGLInstancedRecordMatches(rec: any, v: any, retained: boolean, sameObject: boolean): boolean {
    if (!rec || rec.retired) return false;
    if (!retained) return !!rec.snap && sceneWebGLInstancedVertsMatch(rec.snap, v);
    if (rec.snap) return false;
    if (sameObject) return rec.revision === v.revision && rec.count === v.count && rec.positions === v.positions && rec.normals === v.normals && rec.uvs === v.uvs && rec.tangents === v.tangents && rec.indices === v.indices;
    return sceneWebGLInstancedVertsMatch(rec, v);
  }
  // A replaced record's vertex and index buffers are dropped from the GPU with it.
  function sceneWebGLRetireInstancedRecord(rec: any, gl?: WebGL2RenderingContext, cacheOwner?: any, ownedBuffers?: Set<any>): void {
    if (!rec || rec.retired === true) return;
    rec.retired = true;
    const drop = (m: any, k: any) => { const b = k && m?.get?.(k); if (b) { m.delete?.(k); ownedBuffers?.delete?.(b); gl?.deleteBuffer?.(b); } };
    for (const owner of [rec.geom, rec.geom?._unindexed]) {
      if (!owner) continue;
      for (const array of [owner.positions, owner.normals, owner.uvs, owner.tangents]) drop(cacheOwner, array);
      drop(cacheOwner?._elem, owner.indices);
    }
  }
  // sceneShadowGeometryGeneration reads the generation of a custom caster's resolved geometry; it rises each
  // time the mesh's vertices or indices are rebuilt, so the shadow pass hash sees an edit that moves no matrix.
  function sceneShadowGeometryGeneration(shadowState: any): any {
    const resolve = shadowState?.instancedGeometry;
    return resolve ? function(mesh: any) { const geom = mesh?.vertices ? resolve(mesh) : null; return geom?.generation ? geom.generation : 0; } : undefined;
  }
  function sceneWebGLResolveInstancedBufferGeometry(cache: any, mesh: any, gen: any, gl?: WebGL2RenderingContext, cacheOwner?: any, ownedBuffers?: Set<any>): any {
    const v = mesh?.vertices;
    if (!v?.positions || !(v.count > 0)) return null;
    const retained = sceneWebGLInstancedRetainsContent(v), bufCache = cache._buffers || (cache._buffers = new WeakMap()), cached = bufCache.get(v);
    if (sceneWebGLInstancedRecordMatches(cached, v, retained, true)) return cached.geom;
    const byId = mesh.id ? (cache._byId || (cache._byId = new Map())) : null, prev = byId ? byId.get(mesh.id) : null;
    if (sceneWebGLInstancedRecordMatches(prev, v, retained, false)) { bufCache.set(v, prev); return prev.geom; }
    // The geometry changed: retire what it replaces, then build from the current streams.
    sceneWebGLRetireInstancedRecord(cached, gl, cacheOwner, ownedBuffers);
    if (prev !== cached) sceneWebGLRetireInstancedRecord(prev, gl, cacheOwner, ownedBuffers);
    // Mutable streams are built from the private copy: the generated geometry can alias its
    // input arrays, and GPU buffers are cached by array identity, so aliasing the caller's
    // array would keep serving the old upload after the next in-place edit.
    const snap = retained ? null : sceneWebGLInstancedSnapshot(v);
    const geom = gen("gltf-mesh", { vertices: snap ? Object.assign({}, v, snap) : v });
    if (geom && typeof geom === "object") geom._webglGeomRev = retained ? (v.revision || 0) : 0;
    const rec: any = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, tangents: v.tangents, indices: v.indices, revision: retained ? v.revision : null, snap, retired: false, geom };
    if (geom && typeof geom === "object") geom.generation = cache._generation = (cache._generation | 0) + 1;
    bufCache.set(v, rec);
    if (byId) byId.set(mesh.id, rec);
    return geom;
  }
  function sceneWebGLInstancedIndicesValid(indices: any, count: number, vertexCount: number, geom?: any): boolean {
    if (!indices || !(count > 0) || !(vertexCount > 0) || indices.length < count) return false;
    const rev = geom ? (geom._webglGeomRev || 0) : -1, c = geom && geom._webglValidIdx;
    if (c && c.indices === indices && c.count === count && c.vertexCount === vertexCount && c.rev === rev) return c.ok;
    let ok = true;
    for (let i = 0; i < count; i++) if (!Number.isInteger(indices[i]) || indices[i] < 0 || indices[i] >= vertexCount) { ok = false; break; }
    if (geom) geom._webglValidIdx = { indices, count, vertexCount, rev, ok };
    return ok;
  }
  function sceneWebGLStreamSubData(gl: any, byteOffset: number, data: any, sourceOffset: number, length: number) { if (length <= 0) return; if (gl.bufferSubData.length >= 5) gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, data, sourceOffset, length); else gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, sourceOffset === 0 && length === data.length ? data : data.subarray(sourceOffset, sourceOffset + length)); }
  function sceneWebGLUploadStreamImpl(gl: any, stream: any, data: any, activeLength: any, dirtyRanges: any, ownedRev: any, uploadChangedFn: any, sourceOpt?: any): any {
    const sc = sourceOpt?.sourceChange ?? null, sid = sourceOpt?.sourceIdentity ?? data, n = data.length, clamp = (v: number) => Math.max(0, Math.min(n, v)), len = Number.isFinite(activeLength) ? clamp(Math.floor(activeLength)) : n, resized = stream.bytes !== data.byteLength;
    const rev = sc && Number.isFinite(sc.baseRevision) && Number.isFinite(sc.revision) && Array.isArray(sc.ranges), match = rev && !resized && stream.changeSource === sid && stream.changeCapacity === data.byteLength && stream.changeLength === len;
    if (match && !sc.full && stream.changeRevision === sc.revision) return stream.buffer;
    if (match && !sc.full && stream.changeRevision === sc.baseRevision) {
      gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
      for (let i = 0, w = sourceOpt?.stride || 16; i + 1 < sc.ranges.length; i += 2) { const s = clamp(Math.floor(sc.ranges[i]) * w), e = Math.max(s, Math.min(len, Math.floor(sc.ranges[i + 1]) * w)); if (e > s) sceneWebGLStreamSubData(gl, s * data.BYTES_PER_ELEMENT, data, s, e - s); }
      stream.changeRevision = sc.revision; stream.ownedRev = null; stream.snapshot = null; return stream.buffer;
    }
    if (ownedRev && !dirtyRanges && !resized && stream.ownedRev === ownedRev && stream.ownedData === data && stream.ownedLen === len) return stream.buffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
    if (resized) { gl.bufferData(gl.ARRAY_BUFFER, dirtyRanges ? data.byteLength : data, gl.DYNAMIC_DRAW); stream.bytes = data.byteLength; stream.snapshot = null; }
    if (dirtyRanges) { stream.ownedRev = stream.snapshot = stream.words = null; for (let i = 0; i < dirtyRanges.length; i += 2) { const s = clamp(dirtyRanges[i]), e = Math.max(s, clamp(dirtyRanges[i + 1])); if (e > s) sceneWebGLStreamSubData(gl, s * data.BYTES_PER_ELEMENT, data, s, e - s); } return stream.buffer; }
    if (rev) { if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); Object.assign(stream, { changeSource: sid, changeCapacity: data.byteLength, changeLength: len, changeRevision: sc.revision, ownedRev: null, ownedData: data, ownedLen: len, snapshot: null }); return stream.buffer; }
    if (ownedRev) { if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); stream.ownedRev = ownedRev; stream.ownedData = data; stream.ownedLen = len; stream.snapshot = null; return stream.buffer; }
    stream.changeSource = null; stream.ownedRev = null;
    if (data.BYTES_PER_ELEMENT === 4) { uploadChangedFn(stream, data, len, resized); return stream.buffer; }
    stream.snapshot = stream.words = null; if (!resized) sceneWebGLStreamSubData(gl, 0, data, 0, len); return stream.buffer;
  }
  function sceneWebGLDrawInstancedMeshGeometry(gl: WebGL2RenderingContext, cacheOwner: WeakMap<object, any>, ownedBuffers: Set<any>, geom: any, vertexCount: number, instanceCount: number, cachedBufferFn: any): void {
    if (!(vertexCount > 0) || !(instanceCount > 0)) return;
    if (Array.isArray(geom?.multiDrawItems) && geom.multiDrawItems.length && typeof sceneWebGLTurboDrawInstancedMesh === "function" && sceneWebGLTurboDrawInstancedMesh(gl, cacheOwner, ownedBuffers, geom, vertexCount, instanceCount, cachedBufferFn)) return;
    const st = typeof sceneWebGLGetTurboState === "function" ? sceneWebGLGetTurboState(gl) : null;
    const resolvedDrawInfo = st?.instancedDrawInfo || null;
    const indexBuffer = geom?.indices && geom.indexCount > 0
      ? cachedBufferFn((cacheOwner as any)._elem || ((cacheOwner as any)._elem = new WeakMap()), geom.indices, () => { const b = gl.createBuffer(); ownedBuffers.add(b); return b; }, (b: any, d: Uint32Array) => { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, d, gl.STATIC_DRAW); })
      : null;
    if (indexBuffer && (vertexCount < geom.vertexCount || (typeof sceneWebGLInstancedIndicesValid === "function" && !sceneWebGLInstancedIndicesValid(geom.indices, geom.indexCount, vertexCount, geom)))) return;
    const attributes = resolvedDrawInfo?.bindings || [];
    const acq = attributes.length && st ? sceneWebGLAcquireVAO(gl, st.vaoCache, attributes, indexBuffer, indexBuffer ? geom.indices.byteLength : undefined, false, resolvedDrawInfo?.program || st.activeProgram) : null;
    if (!acq && indexBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    if (indexBuffer) gl.drawElementsInstanced(gl.TRIANGLES, geom.indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
    if (!acq && indexBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
  function sceneWebGLSetCached1i(gl: WebGL2RenderingContext, prog: any, cache: any, name: string, val: number): void { const l = name in cache ? cache[name] : (cache[name] = gl.getUniformLocation(prog, name)); if (l) gl.uniform1i(l, val); }
  function scenePBRDepthMatSort(a: any, b: any): number {
    const da = sceneNumber(a && a.depthCenter, 0), db = sceneNumber(b && b.depthCenter, 0);
    const ba = Math.floor(da * 0.25), bb = Math.floor(db * 0.25);
    if (ba !== bb) return bb - ba;
    const ma = ((a && a.materialIndex) | 0) - ((b && b.materialIndex) | 0);
    return ma !== 0 ? ma : db - da;
  }
  function sceneWebGLRequestedPostAA(postEffects: any, frameMeta: any): any {
    var temporalRequested = false, spatialRequested = false, motionRequested = false;
    for (var postIndex = 0; postIndex < postEffects.length; postIndex++) {
      temporalRequested = temporalRequested || postEffects[postIndex].kind === "taa";
      spatialRequested = spatialRequested || postEffects[postIndex].kind === "fxaa";
      const effect = postEffects[postIndex];
      if (effect.kind === "motionBlur") {
        const fx = window.__gosx_scene3d_depthfx_api;
        motionRequested = !!fx?.motionBlurPlan && !fx.motionBlurPlan(effect, { meta: frameMeta }, 1080).skip;
      }
    }
    return { temporalRequested, spatialRequested, motionRequested };
  }
  // Environment.IBL.SphericalHarmonics lights the scene while neither image
  // lighting nor an environment map does. It shares the light probes' uniform.
  function scenePBRUploadEnvironmentSH(gl: any, uniforms: any, lights: any, environment: any) {
    const want = !uniforms._uboEnv?.hasIBL && !uniforms._uboEnv?.hasEnvMap && environment?.ibl?.sphericalHarmonics?.length >= 9;
    if (uniforms.probeSH == null || (!want && !uniforms._envSH)) return;
    uniforms._envSH = want;
    const physical = String(environment?.lightModel || "").trim().toLowerCase() === "physical";
    const count = Array.isArray(lights) ? Math.min(lights.length, 8) : 0;
    gl.uniform4fv(uniforms.probeSH, sceneEnvironmentSH(lights, count, physical, want ? environment : null));
  }
