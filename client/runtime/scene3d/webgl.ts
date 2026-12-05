  // @ts-ignore TS7006 -- raw-source renderer tests use JavaScript signatures.
  function sceneWebGLTimerSampleIsNew(ns, frameSeq, latest) {
    return Number.isFinite(ns) && ns > 0 && (!latest || frameSeq > latest.frameSeq);
  }
  function sceneWebGLNow() { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); }
  // One elapsed query covers the complete frame, including composite callbacks.
  // Results are read only after availability; this path never waits on the GPU.
  // @ts-ignore TS7006 -- raw-source renderer tests use JavaScript signatures.
  function createSceneWebGLFrameTimer(gl) {
    const clock = () => performance.now();
    let extension: any = null;
    let status = "unavailable";
    let frameSeq = 0;
    let latest: any = null;
    let pendingSample: any = null;
    let active: any = null;
    const slots: any[] = [];
    function clear() {
      for (const slot of slots) if (slot.query) gl.deleteQuery(slot.query);
      slots.length = 0;
      latest = pendingSample = active = null;
    }
    function fail() { clear(); status = "failed"; extension = null; }
    try {
      extension = gl.getExtension("EXT_disjoint_timer_query_webgl2");
      if (extension && typeof gl.createQuery === "function") {
        for (let i = 0; i < 3; i++) {
          const query = gl.createQuery();
          if (!query) throw new Error("timer query allocation failed");
          slots.push({ query, pending: false, frameSeq: 0 });
        }
        status = "pending";
      } else extension = null;
    } catch (_) { fail(); }
    function poll() {
      if (!extension || active) return;
      try {
        if (gl.isContextLost && gl.isContextLost()) { fail(); return; }
        if (gl.getParameter(extension.GPU_DISJOINT_EXT)) {
          // Every outstanding result is invalid after a clock discontinuity.
          latest = pendingSample = null;
          status = "disjoint";
          for (const slot of slots) {
            gl.deleteQuery(slot.query);
            slot.query = gl.createQuery();
            slot.pending = false;
            if (!slot.query) throw new Error("timer query allocation failed");
          }
          return;
        }
        for (const slot of slots) {
          if (!slot.pending || !gl.getQueryParameter(slot.query, gl.QUERY_RESULT_AVAILABLE)) continue;
          const ns = Number(gl.getQueryParameter(slot.query, gl.QUERY_RESULT));
          slot.pending = false;
          if (sceneWebGLTimerSampleIsNew(ns, slot.frameSeq, latest)) {
            latest = { source: "webgl-timer", scope: "frame", gpuMS: ns / 1e6,
              frameSeq: slot.frameSeq, atMS: clock() };
            pendingSample = latest;
            status = "measured";
          }
        }
      } catch (_) { fail(); }
    }
    return {
      begin() {
        frameSeq++;
        poll();
        if (!extension || active) return null;
        // Composite water uses the world's query; elapsed queries cannot nest.
        if (typeof gl.getQuery === "function" && gl.getQuery(extension.TIME_ELAPSED_EXT, gl.CURRENT_QUERY)) return null;
        const slot = slots.find(s => !s.pending);
        if (!slot) return null;
        try {
          gl.beginQuery(extension.TIME_ELAPSED_EXT, slot.query);
          slot.frameSeq = frameSeq;
          active = slot;
          return slot;
        } catch (_) { fail(); return null; }
      },
      end(slot: any) {
        if (!slot || active !== slot || !extension) return;
        try {
          gl.endQuery(extension.TIME_ELAPSED_EXT);
          slot.pending = true;
          active = null;
        } catch (_) { fail(); }
      },
      poll,
      sample() { poll(); const sample = pendingSample; pendingSample = null; return sample; },
      snapshot() {
        poll();
        const state = latest && clock() - latest.atMS > 1000 ? "stale" : status;
        return Object.assign({ status: state, source: "webgl-timer", scope: "frame",
          gpuMS: null, frameSeq: 0, atMS: 0 }, state === "measured" ? latest : {});
      },
      timingStatus() {
        return { available: !!extension, active: !!extension,
          pending: !!active || slots.some(s => s.pending), failed: status === "failed", source: "webgl-timer" };
      },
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

  function scenePBRSRGBChannelToLinear(value) {
    var channel = Math.max(0, Math.min(1, sceneNumber(value, 0)));
    return channel <= 0.04045
      ? channel / 12.92
      : Math.pow((channel + 0.055) / 1.055, 2.4);
  }

  // Joint palette for skinned vertex shaders. Rigs of up to 64 joints use the
  // u_jointMatrices uniform array. Larger rigs (up to SCENE_MAX_SKIN_JOINTS)
  // set u_jointTexCount > 0 and read the palette from a float texture, four
  // RGBA32F texels per matrix on row 0, so the uniform-vector budget stays flat.
  const SCENE_UNIFORM_SKIN_JOINTS = 64;
  const SCENE_MAX_SKIN_JOINTS = 256;
  const SCENE_GLSL_JOINT_PALETTE = "uniform mat4 u_jointMatrices[64];\nuniform highp sampler2D u_jointTexture;\nuniform int u_jointTexCount;\nmat4 gosxJointMatrix(int j){if(u_jointTexCount>0){int x=j*4;return mat4(texelFetch(u_jointTexture,ivec2(x,0),0),texelFetch(u_jointTexture,ivec2(x+1,0),0),texelFetch(u_jointTexture,ivec2(x+2,0),0),texelFetch(u_jointTexture,ivec2(x+3,0),0));}return u_jointMatrices[j];}";
  // GLSL ES 1.00 sources (no texelFetch) keep the 64-joint uniform array only.
  const SCENE_GLSL_JOINT_PALETTE_LEGACY = "uniform mat4 u_jointMatrices[64];\nmat4 gosxJointMatrix(int j){return u_jointMatrices[j];}";
  const SCENE_GLSL_AFFINE_NORMAL = "vec4 gosxAffineNormal(mat3 m,vec3 n){vec3 e=max(max(abs(m[0]),abs(m[1])),abs(m[2]));float s=max(e.x,max(e.y,e.z));mat3 a=m/s;vec3 x=cross(a[1],a[2]),y=cross(a[2],a[0]),z=cross(a[0],a[1]);float d=dot(a[0],x);if(!(s>0.)||abs(d)<=1e-12)return vec4(normalize(n),1.);float o=sign(d);return vec4(normalize(mat3(x,y,z)*n*o),o);}";

  const SCENE_PBR_VERTEX_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "",
    "in vec3 a_position;",
    "in vec3 a_normal;",
    "in vec2 a_uv;",
    "in vec4 a_tangent;",
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform mat4 u_modelMatrix;",
    "",
    "out vec3 v_worldPosition;",
    "out vec3 v_normal;",
    "out vec2 v_uv;",
    "out vec3 v_tangent;",
    "out vec3 v_bitangent;",
    "flat out vec4 v_instanceColor;",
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
    "vec3 t=m*a_tangent.xyz;vec3 N=v_normal;vec3 tangentFrame=t-N*dot(N,t);vec3 tangentAxis=abs(N.x)<0.8?vec3(1,0,0):vec3(0,1,0);vec3 T=normalize(dot(tangentFrame,tangentFrame)>1e-12?tangentFrame:tangentAxis-N*dot(N,tangentAxis));",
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
    "#define GOSX_HDR_IBL 1",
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
    "uniform vec3 u_ambientColor; uniform int u_lightModel;",
    "uniform float u_ambientIntensity;",
    "uniform vec3 u_skyColor;",
    "uniform float u_skyIntensity;",
    "uniform vec3 u_groundColor;",
    "uniform float u_groundIntensity;",
    "uniform sampler2D u_envMap;",
    "uniform bool u_hasEnvMap;",
    "uniform float u_envMapMaxLod;",
    "#if GOSX_HDR_IBL",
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
    "",
    "uniform highp sampler2DArray u_shadowMap1;",
    "uniform mat4 u_lightSpaceMatrices1[4];",
    "uniform float u_shadowCascadeSplits1[4];",
    "uniform int u_shadowCascades1;",
    "uniform bool u_hasShadow1;",
    "uniform float u_shadowBias1[4];",
    "uniform float u_shadowSoftness1;",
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
    // The no-softness shadow does by hand what WebGPU's linear comparison sampler does, with no extra sampler (this
    // program already declares 16, the WebGL2 minimum): each tap compares the 2 by 2 texels around it with the
    // reference depth (lit when the reference is nearer, WebGPU's "less") and blends the four 0-or-1 results by the
    // bilinear weights. Four taps are WebGPU's kShadowHard4 (webgpu-shadows.ts) with y turned over (t = ndc.y * 0.5 + 0.5 here).
    "const vec2 kShadowHard4[4] = vec2[](vec2(0.85, -0.35), vec2(-0.85, 0.35), vec2(-0.35, -0.85), vec2(0.35, 0.85));",
    "float shadowLit(highp sampler2DArray shadowMap, ivec2 texel, int layer, ivec2 last, float reference) {",
    "    return reference < texelFetch(shadowMap, ivec3(clamp(texel, ivec2(0), last), layer), 0).r ? 1.0 : 0.0;",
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
    "float shadowFactor(highp sampler2DArray shadowMap, int layer, mat4 lightSpaceMatrix, float bias, float softness) {",
    "    vec4 lightSpacePos = lightSpaceMatrix * vec4(v_worldPosition, 1.0);",
    "    if (lightSpacePos.w <= 0.0) return 1.0;",
    "    vec3 projCoords = lightSpacePos.xyz / lightSpacePos.w;",
    "    if (projCoords.x < -1.0 || projCoords.x > 1.0 ||",
    "        projCoords.y < -1.0 || projCoords.y > 1.0 ||",
    "        projCoords.z < -1.0 || projCoords.z > 1.0) return 1.0;",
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
    "    float blockerRadius = max(1.0, softness * 32.0);",
    "    float blockerDepthSum = 0.0;",
    "    float blockerCount = 0.0;",
    "    for (int i = 0; i < 8; i++) {",
    "        vec2 offset = kPoissonDisk8[i] * texelSize * blockerRadius;",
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
    "    float shadow = 0.0;",
    "    for (int i = 0; i < 8; i++) {",
    "        vec2 offset = kPoissonDisk8[i] * texelSize * filterRadius;",
    "        float d = texture(shadowMap, vec3(projCoords.xy + offset, float(layer))).r;",
    "        shadow += (receiverDepth - bias > d) ? 0.0 : 1.0;",
    "    }",
    "    return shadow / 8.0;",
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
    "    mat4 ls = u_lightSpaceMatrices0[c];",
    "    return shadowFactor(u_shadowMap0, c, ls, u_shadowBias0[c], u_shadowSoftness0);",
    "}",
    "",
    "float shadowFactorSlot1(float viewDepth) {",
    "    int c = 0;",
    "    if (u_shadowCascades1 >= 2 && viewDepth >= u_shadowCascadeSplits1[0]) c = 1;",
    "    if (u_shadowCascades1 >= 3 && viewDepth >= u_shadowCascadeSplits1[1]) c = 2;",
    "    if (u_shadowCascades1 >= 4 && viewDepth >= u_shadowCascadeSplits1[2]) c = 3;",
    "    mat4 ls = u_lightSpaceMatrices1[c];",
    "    return shadowFactor(u_shadowMap1, c, ls, u_shadowBias1[c], u_shadowSoftness1);",
    "}",
    "",
    "vec3 rotateEnvY(vec3 dir, float radians) {",
    "    float c = cos(radians);",
    "    float s = sin(radians);",
    "    return vec3(dir.x * c + dir.z * s, dir.y, -dir.x * s + dir.z * c);",
    "}",
    "",
    "vec2 envEquirectUV(vec3 dir) {",
    "    vec3 d = normalize(dir);",
    "    return vec2(atan(d.z, d.x) / (2.0 * PI) + 0.5, asin(clamp(d.y, -1.0, 1.0)) / PI + 0.5);",
    "}",
    "",
    // Point light distance attenuation.
    "float pointLightAttenuation(float distance, float range, float decay) {",
    "    if (range > 0.0) {",
    "        float ratio = clamp(1.0 - pow(distance / range, 4.0), 0.0, 1.0);",
    "        return ratio * ratio / max(distance * distance, 0.0001);",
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
    GLSL_BRDF,
    GLSL_TRANSMISSION,
    "void main() {",
    "    if (dot(u_cut[1].xyz, v_worldPosition) + u_cut[1].w > 0.0) discard;",
    "    if (dot(u_cut[0].xyz, v_worldPosition) + u_cut[0].w > 0.0 && fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= u_cut[2].x) discard;",
    "    gosxSpecularOutput = vec4(0.0);",
    // Resolve material properties, sampling textures when available.
    "    vec3 albedo = u_albedo;",
    "    albedo *= v_instanceColor.rgb;",
    "    float texAlpha = 1.0;",
    "    if (u_hasAlbedoMap) {",
    "        vec4 texAlbedo = texture(u_albedoMap, v_uv);",
    "        albedo *= texAlbedo.rgb;",
    "        texAlpha = texAlbedo.a;",
    "    }",
    "",
    "    float roughness = u_roughness;",
    "    if (u_hasRoughnessMap) {",
    "        roughness *= texture(u_roughnessMap, v_uv).g;",
    "    }",
    "    roughness = clamp(roughness, 0.04, 1.0);",
    "    roughness = gsxSpecularRoughness(normalize(v_normal), roughness, u_specularAA);",
    "    float volumePathLength = volumeThickness(v_uv) * volumeThicknessScale(u_modelMatrix);",
    "",
    "    float metalness = u_metalness;",
    "    if (u_hasMetalnessMap) {",
    "        metalness *= texture(u_metalnessMap, v_uv).b;",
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
    "    float ambientOcclusion = 1.0;",
    "#if GOSX_HDR_IBL",
    "    if (u_hasOcclusionMap) {",
    // KHR occlusion contract: occludedColor = mix(color, color * sample,
    // strength) — i.e. the sampled AO blends toward full strength rather
    // than always applying at 100%.
    "        float occlusionSample = clamp(texture(u_occlusionMap, v_uv).r, 0.0, 1.0);",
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
    "            emissiveColor *= texture(u_emissiveMap, v_uv).rgb;",
    "        }",
    "    } else if (u_hasEmissiveMap) {",
    "        emissiveColor = texture(u_emissiveMap, v_uv).rgb;",
    "    } else {",
    "        emissiveColor = albedo;",
    "    }",
    "",
    // Unlit path: output albedo directly.
    "    if (u_unlit) {",
    "        vec3 color = albedo + emissiveColor * emissiveStrength;",
    "        float opacity = u_opacity;",
    "        gosxApplyCustomFragment(color, opacity, normalize(v_normal), v_worldPosition, v_uv);",
    "        fragColor = vec4(color, masked ? 1.0 : opacity * v_instanceColor.a * blendTexAlpha);",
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
    "        vec3 B = normalize(v_bitangent);",
    "        mat3 TBN = mat3(T, B, N);",
    "        vec3 mapNormal = texture(u_normalMap, v_uv * u_normalUVScale).rgb * 2.0 - 1.0;",
    "        mapNormal.xy *= u_normalScale;",
    "        N = normalize(TBN * mapNormal);",
    "    }",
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
    "        float specTex = texture(u_specularIntensityMap, v_uv).a;",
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
    "        vec3 texColor = texture(u_specularColorMap, v_uv).rgb;",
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
    "    vec3 gosxLobeResult = gosxSetupLobes(geoN, N, baseT, baseB, v_uv, surfaceClearcoatRoughness, u_clearcoatNormalScale, u_sheenRoughness, u_sheenColor, surfaceSheen, u_iridescenceThicknessMin, u_iridescenceThicknessMax, u_anisotropy, u_anisotropyRotation, surfaceTransmission, u_pbrLobeMapMask);",
    "    surfaceClearcoatRoughness = gosxLobeResult.x;",
    "    float transmission = gosxLobeResult.y * (1.0 - metalness);",
    "    float iridescence = clamp(u_iridescence, 0.0, 1.0);",
    "    if (iridescence > 0.0001) { F0 = mix(F0, gosxThinFilm(mix(1.0, 1.5, clamp(surfaceClearcoat, 0.0, 1.0)), u_iridescenceIOR, gosxLobeResult.z, F0, NoV), iridescence); }",
    "    GosxLayer gosxLayer = gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness);",
    "    vec3 Lo = vec3(0.0); vec3 indirectLight = vec3(0.0);",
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
    "            if (u_lightModel == 1) { indirectLight += lightColor * intensity; } else { Lo += albedo * lightColor * intensity; }",
    "            continue;",
    "        }",
    "",
    // Hemisphere light (type 4): sky/ground blend based on normal Y.
    "        if (lightType == 4) {",
    "            float hBlend = N.y * 0.5 + 0.5;",
    "            vec3 hemiColor = mix(u_lightGroundColors[i], lightColor, hBlend);",
    "            if (u_lightModel == 1) { indirectLight += hemiColor * intensity; } else { Lo += albedo * hemiColor * intensity; }",
    "            continue;",
    "        }",
    "",
    "        vec3 L;",
    "        float attenuation = 1.0;",
    "",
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
    "        float NdotL = max(dot(N, L), 0.0);",
    // Cook-Torrance GGX with multiscatter energy and the clear-coat layer;
    // the diffuse weight is (1 - maxRGB(dielectric Fresnel)) * (1 - metalness).
    "        vec3 specular;",
    "        vec3 brdf = gosxDirectBRDF(N, V, L, albedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer, specular);",
    // Shadow attenuation follows the light associated with each slot.
    "        float shadow = 1.0;",
    "        if (u_receiveShadow && (lightType == 1 || lightType == 3)) {",
    "            if (u_hasShadow0 && i == u_shadowLightIndex0) {",
    "                shadow = shadowFactorSlot0(viewDepth);",
    "            } else if (u_hasShadow1 && i == u_shadowLightIndex1) {",
    "                shadow = shadowFactorSlot1(viewDepth);",
    "            }",
    "        }",
    "",
    "        vec3 radiance = lightColor * intensity * attenuation;",
    "        Lo += brdf * radiance * NdotL * shadow;",
    "        specularRadiance += specular * radiance * NdotL * shadow;",
    "    }",
    "",
    // Environment lighting: assetpipe split-sum IBL, legacy equirectangular
    // reflection, then the hemisphere fallback. All inputs here are linear;
    // base-color/emissive transfer functions are resolved by texture formats.
    "    vec3 ambient;",
    "#if GOSX_HDR_IBL",
    "    if (u_hasIBL) {",
    "        ambient = gosxImageLight(N, V, NoV, albedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer, specularEnvironment) * u_envIntensity;",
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
    "        vec3 envDiffuse = envIrrad * albedo;",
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
    "        vec3 hemiBase = envDiffuse * albedo * (1.0 - transmission) * (u_lightModel == 1 ? 1.0 - metalness : 1.0);",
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
    "#if GOSX_HDR_IBL",
    "        if (!u_hasIBL) {",
    "#endif",
    "        vec3 reflectedTransmission = transmission * transmissionEnvironment(reflect(-V, N), roughness) * fresnelSchlickRoughness(NoV, specF0, specF90, roughness);",
    "        ambient += reflectedTransmission;",
    "        specularEnvironment += reflectedTransmission;",
    "#if GOSX_HDR_IBL",
    "        }",
    "#endif",
    "    }",
    "    if (u_lightModel == 1) { ambient += indirectLight * albedo * (1.0 - metalness) * (1.0 - transmission); }",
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
  const SCENE_NO_CUT = new Float32Array(12); function sceneWebGLWindUpload(gl: any, ip: any, wind: any) { if (ip.uniforms.wind === undefined) ip.uniforms.wind = gl.getUniformLocation(ip.program, "u_wind[0]"); if (ip.uniforms.wind) gl.uniform4fv(ip.uniforms.wind, wind && window.__gosx_scene3d_terrain_api ? window.__gosx_scene3d_terrain_api.windFor(wind) : SCENE_NO_CUT); } // Environment.Wind sway for instanced batches (terrain.ts sceneWindFor)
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
    "in vec3 a_position;",
    "in vec3 a_normal;",
    "in vec2 a_uv;",
    "in vec4 a_tangent;",
    "in mat4 a_instanceMatrix;",
    "in vec4 a_instanceColor;",
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform bool u_hasInstanceColor;", "uniform vec4 u_wind[3];", "vec3 gosxWindOffset(mat4 m, vec3 p) { vec4 s = u_wind[2]; if (s.x <= 0.0) return vec3(0.0); vec4 a = u_wind[0]; vec4 b = u_wind[1]; vec2 o = m[3].xz; float ph = (dot(o, a.xy) - b.z * a.w) * 6.2831853 / b.y + 0.35 * sin(dot(o, vec2(a.y, -a.x)) * 6.2831853 / (b.y * 1.7)); float k = clamp(p.y / s.y, 0.0, 1.0); float f = s.x * a.z * 0.1 * (1.0 + b.x * sin(ph)) * (0.75 + 0.25 * sin(6.2831853 * b.w * a.w + o.x * 0.37 + o.y * 0.53)) * k * k * s.y * length(m[1].xyz); return vec3(a.x * f, -0.3 * abs(f) * k, a.y * f); }",
    "",
    "out vec3 v_worldPosition;",
    "out vec3 v_normal;",
    "out vec2 v_uv;",
    "out vec3 v_tangent;",
    "out vec3 v_bitangent;",
    "flat out vec4 v_instanceColor;",
    "",
    SCENE_GLSL_AFFINE_NORMAL,
    "",
    "void main() {",
    "vec4 worldPos = a_instanceMatrix * vec4(a_position, 1.0); worldPos.xyz += gosxWindOffset(a_instanceMatrix, a_position);",
    "v_worldPosition = worldPos.xyz;",
    "mat3 m=mat3(a_instanceMatrix);vec4 q=gosxAffineNormal(m,a_normal);v_normal=q.xyz;",
    "v_uv = a_uv;",
    "vec3 t=m*a_tangent.xyz;vec3 N=v_normal;vec3 tangentFrame=t-N*dot(N,t);vec3 tangentAxis=abs(N.x)<0.8?vec3(1,0,0):vec3(0,1,0);vec3 T=normalize(dot(tangentFrame,tangentFrame)>1e-12?tangentFrame:tangentAxis-N*dot(N,tangentAxis));",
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
    "bool gosxCrowdCulled(mat4 m){vec3 p=m[3].xyz;return dot(u_crowdCut[0].xyz,p)+u_crowdCut[0].w>0.0||dot(u_crowdCut[1].xyz,p)+u_crowdCut[1].w>0.0;}",
    "mat4 gosxCrowdJoint(int joint,int row){int x=joint*4;return mat4(texelFetch(u_crowdAtlas,ivec2(x,row),0),texelFetch(u_crowdAtlas,ivec2(x+1,row),0),texelFetch(u_crowdAtlas,ivec2(x+2,row),0),texelFetch(u_crowdAtlas,ivec2(x+3,row),0));}",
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
    "bool gosxCrowdCulled(mat4 m){vec3 p=m[3].xyz;return dot(u_crowdCut[0].xyz,p)+u_crowdCut[0].w>0.0||dot(u_crowdCut[1].xyz,p)+u_crowdCut[1].w>0.0;}",
  ].join("\n");

  // Functions only -- no declarations -- so both the color and shadow motion
  // shaders can share this block after each declares
  // SCENE_CROWD_MOTION_ATTRIBUTES_GLSL for itself.
  const SCENE_CROWD_SKIN_MOTION_GLSL = [
    "const float GOSX_TWO_PI=6.283185307179586;const float GOSX_PI=3.141592653589793;",
    "float gosxWrapAngleLerp(float a,float b,float t){float d=b-a;d=d-GOSX_TWO_PI*floor((d+GOSX_PI)/GOSX_TWO_PI);return a+d*t;}",
    "float gosxMotionFactor(){float tPrev=a_tPrev,tNext=a_tNext;float span=max(tNext-tPrev,1e-6);if(u_now<=tPrev)return 0.0;if(u_now<tNext)return(u_now-tPrev)/span;return 1.0+min(u_now-tNext,u_motionExtrapolationSeconds)/span;}",
    "mat4 gosxMotionModel(){float t=gosxMotionFactor();vec3 pos=mix(a_motionPrevPos,a_motionNextPos,t);vec3 rot=vec3(gosxWrapAngleLerp(a_motionPrevRot.x,a_motionNextRot.x,t),gosxWrapAngleLerp(a_motionPrevRot.y,a_motionNextRot.y,t),gosxWrapAngleLerp(a_motionPrevRot.z,a_motionNextRot.z,t));vec3 scale=mix(a_motionPrevScale,a_motionNextScale,t);float cx=cos(rot.x),sx=sin(rot.x),cy=cos(rot.y),sy=sin(rot.y),cz=cos(rot.z),sz=sin(rot.z);mat4 m;m[0]=vec4(cy*cz*scale.x,cy*sz*scale.x,-sy*scale.x,0.0);m[1]=vec4((sx*sy*cz-cx*sz)*scale.y,(sx*sy*sz+cx*cz)*scale.y,sx*cy*scale.y,0.0);m[2]=vec4((cx*sy*cz+sx*sz)*scale.z,(cx*sy*sz-sx*cz)*scale.z,cx*cy*scale.z,0.0);m[3]=vec4(pos,1.0);return m;}",
    "mat4 gosxCrowdJoint(int joint,int row){int x=joint*4;return mat4(texelFetch(u_crowdAtlas,ivec2(x,row),0),texelFetch(u_crowdAtlas,ivec2(x+1,row),0),texelFetch(u_crowdAtlas,ivec2(x+2,row),0),texelFetch(u_crowdAtlas,ivec2(x+3,row),0));}",
    "vec3 gosxCrowdMotionPoseRows(){int clipRow=clamp(int(a_animState.x),0," + (SCENE_CROWD_MOTION_MAX_CLIPS - 1) + ");vec4 clip=u_crowdClipTable[clipRow];float duration=clip.z;float elapsed=(u_now-a_animState.y)*a_animState.w;if(!(elapsed>=0.0))elapsed=0.0;float t=duration>0.0?(a_animState.z>0.5?mod(elapsed,duration):min(elapsed,duration)):0.0;float segments=clip.y;float frame=duration>0.0?t/duration*segments:0.0;float a=min(segments,floor(frame));return vec3(clip.x+a,clip.x+min(segments,a+1.0),frame-a);}",
    "mat4 gosxCrowdSkinFromPose(vec3 pose){mat4 m=mat4(0.0);float total=0.0;for(int i=0;i<4;i++){float w=a_weights[i];if(w>0.0){mat4 a=gosxCrowdJoint(int(a_joints[i]),int(pose.x));mat4 b=gosxCrowdJoint(int(a_joints[i]),int(pose.y));m+=(a*(1.0-pose.z)+b*pose.z)*w;total+=w;}}return total>0.0?m:mat4(1.0);}",
  ].join("\n");

  const SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "precision highp int;",
    "",
    "in vec3 a_position;",
    "in vec3 a_normal;",
    "in vec2 a_uv;",
    "in vec4 a_tangent;",
    "in vec4 a_instanceColor;",
    SCENE_CROWD_MOTION_ATTRIBUTES_GLSL,
    "",
    "uniform mat4 u_viewMatrix;",
    "uniform mat4 u_projectionMatrix;",
    "uniform bool u_hasInstanceColor;",
    "",
    "out vec3 v_worldPosition;",
    "out vec3 v_normal;",
    "out vec2 v_uv;",
    "out vec3 v_tangent;",
    "out vec3 v_bitangent;",
    "flat out vec4 v_instanceColor;",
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
    "vec3 t=m*a_tangent.xyz;vec3 N=v_normal;vec3 tangentFrame=t-N*dot(N,t);vec3 tangentAxis=abs(N.x)<0.8?vec3(1,0,0):vec3(0,1,0);vec3 T=normalize(dot(tangentFrame,tangentFrame)>1e-12?tangentFrame:tangentAxis-N*dot(N,tangentAxis));",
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
    "in vec3 a_position;",
    "in vec3 a_normal;",
    "in vec2 a_uv;",
    "in vec4 a_tangent;",
    "in vec4 a_joints;",
    "in vec4 a_weights;",
    "",
	    "uniform mat4 u_viewMatrix;",
	    "uniform mat4 u_projectionMatrix;",
	    "uniform mat4 u_modelMatrix;",
	    SCENE_GLSL_JOINT_PALETTE,
	    "uniform bool u_hasSkin;",
    "",
    "out vec3 v_worldPosition;",
    "out vec3 v_normal;",
    "out vec2 v_uv;",
    "out vec3 v_tangent;",
    "out vec3 v_bitangent;",
    "flat out vec4 v_instanceColor;",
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
  function createSceneShadowSlot(gl: any, size: any, numCascades: any) {
    var n = Math.max(1, Math.min(4, numCascades | 0));
    var texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, size, size, n, 0,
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
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { size: size, numCascades: n, depthTexture: texture, cascades: cascades };
  }

  function disposeShadowSlot(gl: any, slot: any) {
    if (!slot) return;
    for (var i = 0; i < slot.cascades.length; i++) {
      gl.deleteFramebuffer(slot.cascades[i].framebuffer);
    }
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
    var fovY = (fovDeg * Math.PI) / 180;
    var tanY = Math.tan(fovY * 0.5);
    var tanX = tanY * (aspect || 1);

    var hNearY = splitNear * tanY;
    var hNearX = splitNear * tanX;
    var hFarY = splitFar * tanY;
    var hFarX = splitFar * tanX;

    // Corners in view space (camera looks down -Z). Order: near TL, TR, BL, BR,
    // far TL, TR, BL, BR.
    var viewCorners = [
      -hNearX,  hNearY, -splitNear,
       hNearX,  hNearY, -splitNear,
      -hNearX, -hNearY, -splitNear,
       hNearX, -hNearY, -splitNear,
      -hFarX,   hFarY,  -splitFar,
       hFarX,   hFarY,  -splitFar,
      -hFarX,  -hFarY,  -splitFar,
       hFarX,  -hFarY,  -splitFar,
    ];

    // Inverse view matrix: view is orthonormal (rotation) + translation, so
    // inverse is R^T + -R^T * t. For simplicity we invert analytically by
    // recognizing view = [R t; 0 1] where R is orthonormal.
    var invView = sceneInvertOrthonormalView(viewMatrix);

    var corners = new Float32Array(24);
    for (var i = 0; i < 8; i++) {
      var x = viewCorners[i * 3];
      var y = viewCorners[i * 3 + 1];
      var z = viewCorners[i * 3 + 2];
      // Apply inverse view (column-major mat4 * vec4(x,y,z,1)).
      corners[i * 3]     = invView[0] * x + invView[4] * y + invView[8]  * z + invView[12];
      corners[i * 3 + 1] = invView[1] * x + invView[5] * y + invView[9]  * z + invView[13];
      corners[i * 3 + 2] = invView[2] * x + invView[6] * y + invView[10] * z + invView[14];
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
    var eyeX = cx - fx * maxF;
    var eyeY = cy - fy * maxF;
    var eyeZ = cz - fz * maxF;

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
    var h = 0;
    if (lightMatrix) {
      for (var i = 0; i < 16; i++) h += lightMatrix[i] || 0;
    }
    h += sceneFiniteNumber(opts.cascadeIndex, 0) * 101.0;
    h += sceneFiniteNumber(opts.splitNear, 0) * 103.0;
    h += sceneFiniteNumber(opts.splitFar, 0) * 107.0;
    h += sceneFiniteNumber(opts.shadowSize, 0) * 109.0;
    var casterCount = 0;
    for (var j = 0; j < meshObjects.length; j++) {
      var o = meshObjects[j];
      if (!o || !o.castShadow || (o.shadowCulled !== undefined ? o.shadowCulled : o.viewCulled)) continue;
      h += (o.vertexOffset || 0) + (o.vertexCount || 0)
         + (o.depthNear || 0) + (o.depthFar || 0);
      if (o.retainedGeometry && o.modelMatrix) {
        // Retained casters draw from model-space vertices, so their
        // transform belongs in the pass hash: a spin that keeps the bounds and
        // depth metrics constant must still invalidate the shadow map.
        for (var k = 0; k < 16; k++) h += o.modelMatrix[k] || 0;
      }
      // A skinned caster's pose moves its shadow without moving its bounds.
      if (o.skin && o.skin.jointMatrices) h += sceneShadowSkinHash(o.skin.jointMatrices);
      // A crowd batch record holds one matrix; its revision tracks every agent.
      if (o._crowdBatch === true) {
        h += (o.crowdRevision || 0) * 13.0 + (o.instanceCount || 0) * 7.0;
        // The parent matrix moves every agent without changing the revision.
        if (o.crowdParentMatrix) for (var p = 0; p < 16; p++) h += (o.crowdParentMatrix[p] || 0) * (p + 3);
        if (o.crowdCut) for (var c = 0; c < 8; c++) h += (o.crowdCut[c] || 0) * (c + 5);
      }
      casterCount++;
    }
    h += casterCount * 17.0;
    h += sceneShadowInstancedHash(opts.instancedMeshes, opts.geometryGeneration);
    return h;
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

  function renderSceneShadowPass(gl: any, shadowProgram: any, shadowResources: any, lightMatrix: any, bundle: any, shadowState: any, bindDirectCaster: any, drawInstancedCaster: any) {
    if (!scenePBRPassReady(gl, shadowProgram)) return;
    var meshObjectsForHash = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    var passHash = sceneShadowPassHash(lightMatrix, meshObjectsForHash, {
      cascadeIndex: shadowResources && typeof shadowResources.cascadeIndex === "number" ? shadowResources.cascadeIndex : 0,
      splitNear: shadowResources && typeof shadowResources.splitNear === "number" ? shadowResources.splitNear : 0,
      splitFar: shadowResources && typeof shadowResources.splitFar === "number" ? shadowResources.splitFar : 0,
      shadowSize: shadowResources && typeof shadowResources.size === "number" ? shadowResources.size : 0,
      instancedMeshes: bundle.instancedMeshes, geometryGeneration: sceneShadowGeometryGeneration(shadowState),
    });
    if (shadowResources._lastPassHash === passHash) {
      return;
    }
    shadowResources._lastPassHash = passHash;

    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowResources.framebuffer);
    gl.viewport(0, 0, shadowResources.size, shadowResources.size);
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

    // Cull the LIT face and keep the face that points away from the light.
    //
    // The call below discards front-facing triangles, so the map records the far
    // wall of a caster instead of the near one. The recorded depth then sits a
    // caster thickness beyond the receiver, which is the standard mitigation for
    // peter-panning. The earlier comment here said "cull back faces", which
    // names the opposite operation; the call was always right and the words were
    // wrong.
    //
    // This only works because 12-scene-geometry.ts winds its solids
    // counter-clockwise as seen from outside, and WebGL treats
    // counter-clockwise as front-facing by default. This file sets no
    // frontFace, so that default is load-bearing. render/bundle keeps the
    // OPPOSITE face; render/bundle/shadow_drift_test.go pins both and states
    // why they differ.
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);

    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj || (obj.shadowCulled !== undefined ? obj.shadowCulled : obj.viewCulled)) continue;
      if (!obj.castShadow) continue;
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

    sceneDrawInstancedShadowCasters(shadowResources, shadowState, bundle, lightMatrix);

    // Restore cull state.
    gl.cullFace(gl.BACK);
    gl.disable(gl.CULL_FACE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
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
      gl.frontFace(sceneAffineDeterminant(obj.modelMatrix, 0) < 0 ? gl.CW : gl.CCW);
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
  function createSceneSkinnedShadowProgram(gl: any) {
    var skin = "(a_weights.x * gosxJointMatrix(int(a_joints.x)) + a_weights.y * gosxJointMatrix(int(a_joints.y)) + a_weights.z * gosxJointMatrix(int(a_joints.z)) + a_weights.w * gosxJointMatrix(int(a_joints.w)))";
    var source = SCENE_SHADOW_VERTEX_SOURCE.replace("void main() {", "in vec4 a_joints;\nin vec4 a_weights;\n" + SCENE_GLSL_JOINT_PALETTE + "\nvoid main() {")
      .replace("(u_modelMatrix * vec4", "(u_modelMatrix * " + skin + " * vec4");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Skinned shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var uniforms = scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix jointTexture jointTexCount");
      uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
      return { program, vertexShader, fragmentShader, attributes: scenePBRProgramLocations(gl, program, "position joints weights", true), uniforms };
    });
  }

  // Compile the shadow depth shader program.
  function createSceneShadowProgram(gl, instanced, crowd) {
    let source = instanced ? SCENE_SHADOW_VERTEX_SOURCE
      .replace("uniform mat4 u_modelMatrix;", "in mat4 a_instanceMatrix;")
      .replace("u_modelMatrix *", "a_instanceMatrix *") : SCENE_SHADOW_VERTEX_SOURCE;
    if (crowd) source = source.replace("void main() {", SCENE_CROWD_SKIN_GLSL + "\nvoid main() {\nmat4 crowdModel=u_crowdParent*a_instanceMatrix*gosxCrowdSkin();if(gosxCrowdCulled(crowdModel)){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}")
      .replace("a_instanceMatrix *", "crowdModel *");
    return scenePBRCreateShaderProgram(gl, source, SCENE_SHADOW_FRAGMENT_SOURCE, "Shadow shader", function(program: any, vertexShader: any, fragmentShader: any) {
      return {
        program: program, vertexShader: vertexShader, fragmentShader: fragmentShader,
        attributes: {
          position: gl.getAttribLocation(program, "a_position"),
          instanceMatrix: instanced ? gl.getAttribLocation(program, "a_instanceMatrix") : -1,
          joints: crowd ? gl.getAttribLocation(program, "a_joints") : -1,
          weights: crowd ? gl.getAttribLocation(program, "a_weights") : -1,
          pose: crowd ? gl.getAttribLocation(program, "a_pose") : -1,
        },
        uniforms: {
          crowdAtlas: crowd ? gl.getUniformLocation(program, "u_crowdAtlas") : null,
          crowdParent: crowd ? gl.getUniformLocation(program, "u_crowdParent") : null,
          crowdCut: crowd ? gl.getUniformLocation(program, "u_crowdCut") : null,
          ...scenePBRProgramLocations(gl, program, "lightViewProjection modelMatrix"),
        },
      };
    });
  }

  // Compile the GPU-motion crowd shadow depth shader: color-pass parity, so
  // a moving/animated crowd's shadow tracks the SAME interpolated
  // motion+animation state the color pass draws, not a stale CPU pose. A
  // dedicated function rather than a third createSceneShadowProgram mode:
  // the attribute/uniform set has no overlap with that function's existing
  // instanced/crowd branches (no a_instanceMatrix, no a_pose), so sharing it
  // would add branches without sharing any code.
  // @ts-ignore TS7006 -- this file is also parsed as JavaScript by the raw-source Scene3D tests.
  function createSceneShadowMotionProgram(gl) {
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
    "",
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
    "uniform float u_radius;",
    "out vec4 fragColor;",
    "",
    "void main() {",
    "vec2 texelSize = 1.0 / vec2(textureSize(u_texture, 0));",
    "vec3 result = texture(u_texture, v_uv).rgb * 0.227027;",
    "",
    "float offsets[4] = float[](1.0, 2.0, 3.0, 4.0);",
    "float weights[4] = float[](0.1945946, 0.1216216, 0.054054, 0.016216);",
    "",
    "for (int i = 0; i < 4; i++) {",
    "vec2 offset = u_direction * texelSize * offsets[i] * u_radius;",
    "result += texture(u_texture, v_uv + offset).rgb * weights[i];",
    "result += texture(u_texture, v_uv - offset).rgb * weights[i];",
    "}",
    "fragColor = vec4(result, 1.0);",
    "}",
  ].join("\n");

  // Bloom composite — additive blend of bloom texture onto scene.
  const SCENE_POST_BLOOM_COMPOSITE_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform sampler2D u_bloomTexture;",
    "uniform float u_intensity;",
    "out vec4 fragColor;",
    "",
    "void main() {",
    "vec3 scene = texture(u_texture, v_uv).rgb;",
    "vec3 bloom = texture(u_bloomTexture, v_uv).rgb;",
    "fragColor = vec4(scene + bloom * u_intensity, 1.0);",
    "}",
  ].join("\n");

  // Vignette darkening toward screen edges.
  const SCENE_POST_VIGNETTE_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_intensity;",
    "out vec4 fragColor;",
    "",
    "void main() {",
    "vec3 color = texture(u_texture, v_uv).rgb;",
    "vec2 center = v_uv - 0.5;",
    "float dist = length(center);",
    "float vignette = 1.0 - smoothstep(0.3, 0.7, dist * u_intensity);",
    "fragColor = vec4(color * vignette, 1.0);",
    "}",
  ].join("\n");

  // Color grading — exposure, contrast, and saturation adjustments.
  const SCENE_POST_COLORGRADE_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_exposure;",
    "uniform float u_contrast;",
    "uniform float u_saturation;",
    "out vec4 fragColor;",
    "",
    "void main() {",
    "vec3 color = texture(u_texture, v_uv).rgb;",
    "color *= u_exposure;",
    "color = mix(vec3(0.5), color, u_contrast);",
    "float gray = dot(color, vec3(0.2126, 0.7152, 0.0722));",
    "color = mix(vec3(gray), color, u_saturation);",
    "fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);",
    "}",
  ].join("\n");

  // FXAA 3.11 quality-preset edge anti-aliasing — the chain-end pass. Runs
  // at full pass resolution (a single 5-tap-plus-subpixel-blend pass is
  // cheap) because the offscreen HDR post-FX pipeline defeats hardware
  // MSAA; this restores edge smoothing for scenes that enable any PostFX.
  // Algorithm mirrors the native render/bundle FXAA pass
  // (render/bundle/postfx.go, fxaa311WGSLTemplate) for cross-backend
  // parity: green-channel luma edge detection, local contrast search, and a
  // 2-tap + 2-tap subpixel blend.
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
  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function sceneWebGLRenderTarget(canvas, frameMeta) {
    return frameMeta && frameMeta.renderTarget || {
      framebuffer: null, width: canvas.width || 1, height: canvas.height || 1, linear: false,
    };
  }

  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function scenePBRHasComposite(frameMeta) {
    return Boolean(frameMeta && typeof frameMeta.compositeBeforePost === "function");
  }

  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function scenePBRHasFrameData(mesh, points, instances, lines, frameMeta, oceanResources) {
    return mesh || points || instances || lines || scenePBRHasComposite(frameMeta) || Boolean(oceanResources && oceanResources.renderer);
  }

  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function scenePBRCompositePass(gl, frameMeta, target) {
    if (scenePBRHasComposite(frameMeta)) frameMeta.compositeBeforePost(target);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function scenePBRLineBundle(bundle, target, frameMeta) {
    return Object.assign({}, bundle, {
      outputLinear: target.linear,
      surfaces: scenePBRHasComposite(frameMeta) ? [] : bundle.surfaces,
    });
  }

  // The tide writes depth before these surfaces. A submerged panel stays hidden.
  // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
  function renderScenePBRSurfaces(gl, bundle, canvas, resources, target) {
    if (!bundle || !resources || !Array.isArray(bundle.surfaces) || bundle.surfaces.length === 0) return;
    target = target || sceneWebGLRenderTarget(canvas, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
    var surfaceBundle = Object.assign({}, bundle, { outputLinear: target.linear });
    renderSceneWebGLSurfaces(gl, surfaceBundle, target, resources, "opaque");
    renderSceneWebGLSurfaces(gl, surfaceBundle, target, resources, "alpha");
    renderSceneWebGLSurfaces(gl, surfaceBundle, target, resources, "additive");
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
  }

  function createScenePostFBO(gl: any, width: any, height: any, depthTexture?: any) {
    var hdrSupported = Boolean(gl.getExtension("EXT_color_buffer_float"));
    var internalFormat = hdrSupported ? gl.RGBA16F : gl.RGBA8;
    var dataType = hdrSupported ? gl.FLOAT : gl.UNSIGNED_BYTE;

    var fbo = gl.createFramebuffer();
    var colorTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, colorTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, dataType, null);
    scenePBRTextureParameters(gl, gl.LINEAR);

    var depthRB: any = null;
    var depthTex: any = null;
    if (depthTexture) {
      depthTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, depthTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, width, height, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      scenePBRTextureParameters(gl, gl.NEAREST);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);
    if (depthTex) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    return {
      fbo: fbo,
      colorTex: colorTex,
      depthRB: depthRB,
      depthTex: depthTex,
      width: width,
      height: height,
      hdrSupported: hdrSupported,
      colorFormat: hdrSupported ? "rgba16f" : "rgba8",
    };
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

  function sceneWebGLNormalizeCustomShaderSource(source) {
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
  function sceneWaterNum(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function sceneWaterClamp(value, lo, hi) {
    if (value < lo) return lo;
    if (value > hi) return hi;
    return value;
  }

  function sceneWaterAdvanceRendererClock(clock, nowMS, active, paused, options) {
    return sceneWaterAdvanceClock(clock, nowMS, active, paused, options);
  }

  // Grid resolution for the heightfield, matching the WebGPU clamp.
  function sceneWaterSimResolution(value) {
    var raw = Math.floor(sceneWaterNum(value, 256));
    if (!Number.isFinite(raw) || raw <= 0) raw = 256;
    return Math.max(16, Math.min(512, raw));
  }

  // Detect float render-target capabilities for the water state textures.
  // EXT_color_buffer_float makes RGBA32F (and RGBA16F) color-renderable in
  // WebGL2; EXT_color_buffer_half_float covers only the 16F formats. NEAREST
  // sampling is used unless OES_texture_float_linear is present.
  function sceneWaterGLFloatCaps(gl) {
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
  function sceneWaterCreateStateTarget(gl, size, internalFormat, dataType, filter) {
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
  function sceneWaterParseDescriptor(raw) {
    if (!raw) return null;
    if (typeof raw === "string") {
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    if (typeof raw === "object") return raw;
    return null;
  }

  // Component width for a Selena scalar/vector uniform type.
  function sceneWaterTypeWidth(type) {
    switch (type) {
      case "vec4": return 4;
      case "vec3": return 3;
      case "vec2": return 2;
      default: return 1;
    }
  }

  // Water descriptors reuse the same programs and uniform names for every
  // simulation/render pass. Cache both hits and misses so steady-state frames
  // do not repeatedly cross the WebGL API boundary. Weak program keys avoid
  // retaining deleted programs; dispose paths also evict eagerly.
  var sceneWaterUniformLocations = new WeakMap();

  function sceneWaterUniformLocation(gl, program, name) {
    if (!program || !name) return null;
    var locations = sceneWaterUniformLocations.get(program);
    if (!locations) {
      locations = new Map();
      sceneWaterUniformLocations.set(program, locations);
    }
    if (locations.has(name)) return locations.get(name);
    var location = gl.getUniformLocation(program, name);
    locations.set(name, location);
    return location;
  }

  function sceneWaterForgetUniformLocations(program) {
    if (program) sceneWaterUniformLocations.delete(program);
  }

  // Set one scalar/vector uniform from a flat numeric value/array.
  function sceneWaterSetScalarUniform(gl, loc, type, value, base) {
    base = base || 0;
    switch (type) {
      case "float": gl.uniform1f(loc, +value[base]); break;
      case "vec2": gl.uniform2f(loc, value[base], value[base + 1]); break;
      case "vec3": gl.uniform3f(loc, value[base], value[base + 1], value[base + 2]); break;
      case "vec4": gl.uniform4f(loc, value[base], value[base + 1], value[base + 2], value[base + 3]); break;
      default: break;
    }
  }

  // Set a fixed-size array uniform element-by-element using the `name[i]`
  // location per the descriptor count. value is a flat numeric array packed at
  // the type's component width (e.g. vec4 array → 4 floats per element).
  function sceneWaterSetArrayUniform(gl, program, field, value, count) {
    if (!value || !value.length) return;
    var width = sceneWaterTypeWidth(field.type);
    var active = Math.min(count, Math.floor(value.length / width));
    for (var i = 0; i < active; i++) {
      var loc = sceneWaterUniformLocation(gl, program, field.name + "[" + i + "]");
      if (!loc) continue;
      sceneWaterSetScalarUniform(gl, loc, field.type, value, i * width);
    }
  }

  // Apply the state sampler unit, texelSize (= 1/resolution), and every
  // uniform-block field of one sim-pass descriptor. `values` maps each field
  // name to a number (scalar) or a flat numeric array (vector/array). Array
  // fields (count > 1) are uploaded per element by name. The previous-state
  // texture must already be bound to the state unit by the caller.
  function sceneWaterApplyPassUniforms(gl, program, descriptor, resolution, values) {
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
    var block = descriptor.uniformBlock;
    var fields = block && Array.isArray(block.fields) ? block.fields : [];
    for (var f = 0; f < fields.length; f++) {
      var field = fields[f];
      if (!field || !field.name) continue;
      var value = values ? values[field.name] : undefined;
      var count = field.count && field.count > 1 ? field.count : 0;
      if (count > 0) {
        sceneWaterSetArrayUniform(gl, program, field, value, count);
        continue;
      }
      if (value === undefined || value === null) continue;
      var loc = sceneWaterUniformLocation(gl, program, field.name);
      if (!loc) continue;
      if (field.type === "float") {
        gl.uniform1f(loc, +value);
      } else {
        sceneWaterSetScalarUniform(gl, loc, field.type, value, 0);
      }
    }
  }

  // GPU-faithful hash mirroring the WebGPU seed kernel's hash01(n)=fract(sin(n)*k).
  function sceneWaterHash01(n) {
    var v = Math.sin(n) * 43758.5453123;
    return v - Math.floor(v);
  }

  // Build the seed `drops[64]` uniform array (vec4: xy=uv center, w=signed
  // strength) replicating the WebGPU seedDrops kernel: per-drop hashed centers
  // and alternating polarity so a reset produces the same spread of ripples.
  function sceneWaterBuildSeedDrops(count, seedSalt, dropStrength) {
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
  function createSceneWaterSimWebGL(gl, entry) {
    if (!gl || !entry || typeof entry !== "object") return null;

    var resolution = sceneWaterSimResolution(entry.resolution);
    var caps = sceneWaterGLFloatCaps(gl);
    if (!caps.colorBufferFloat && !caps.colorBufferHalfFloat) return null;
    var filter = caps.floatLinear ? gl.LINEAR : gl.NEAREST;

    // Prefer RGBA32F; fall back to RGBA16F when 32F is not renderable.
    var formats = [];
    if (caps.colorBufferFloat) formats.push({ internal: gl.RGBA32F, type: gl.FLOAT });
    formats.push({ internal: gl.RGBA16F, type: gl.HALF_FLOAT });

    var states = null;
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

    var passSpecs = {
      simulation: { vertex: entry.simulationVertexGLES, fragment: entry.simulationFragmentGLES, desc: "simulation" },
      normal: { vertex: entry.normalVertexGLES, fragment: entry.normalFragmentGLES, desc: "normal" },
      seed: { vertex: entry.seedVertexGLES, fragment: entry.seedFragmentGLES, desc: "seed" },
      drop: { vertex: entry.dropVertexGLES, fragment: entry.dropFragmentGLES, desc: "drop" },
      displacement: { vertex: entry.displacementVertexGLES, fragment: entry.displacementFragmentGLES, desc: "displacement" },
    };

    var programs = {};
    var compiledShaders = [];
    function compilePass(name) {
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
/* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ programs.simulation = compilePass("simulation");
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ programs.normal = compilePass("normal");
    if (!programs.simulation || !programs.normal) {
      // Required passes missing — tear down and signal unavailability.
      for (var ci = 0; ci < compiledShaders.length; ci++) gl.deleteProgram(compiledShaders[ci]);
      gl.deleteTexture(states[0].tex); gl.deleteFramebuffer(states[0].fbo);
      gl.deleteTexture(states[1].tex); gl.deleteFramebuffer(states[1].fbo);
      return null;
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ }
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ programs.seed = compilePass("seed");
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ programs.drop = compilePass("drop");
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
    function runPass(name, values) {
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
    function simulate(substeps) {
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

    // Pointer-draw event: add a Gaussian-cosine bump at an NDC center [-1,1].
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ function drop(opts) {
      if (!programs.drop) return false;
      var x = opts && opts.x != null ? +opts.x : sceneWaterNum(entry.dropX, 0);
      var z = opts && opts.z != null ? +opts.z : sceneWaterNum(entry.dropZ, 0);
      var radius = opts && opts.radius != null ? +opts.radius : dropRadius;
      var strength = opts && opts.strength != null ? +opts.strength : dropStrength;
      var applied = runPass("drop", {
        dropCenter: [sceneWaterClamp(x, -1, 1), sceneWaterClamp(z, -1, 1)],
        dropRadius: sceneWaterClamp(radius, 0.0001, 0.5),
        dropStrength: strength,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }

    // Reset event: stamp the procedural seed drops onto the resting surface.
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ function seed(opts) {
      if (!programs.seed) return false;
      var count = Math.max(0, Math.min(64, Math.floor(
        opts && opts.count != null ? opts.count : sceneWaterNum(entry.seedDrops, 7))));
      if (count <= 0) return false;
      var radius = opts && opts.radius != null ? +opts.radius : dropRadius;
      var strength = opts && opts.strength != null ? +opts.strength : dropStrength;
      var salt = opts && opts.seedSalt != null ? +opts.seedSalt : seedSalt;
      var applied = runPass("seed", {
        dropCount: count,
        dropRadius: sceneWaterClamp(radius, 0.0001, 0.5),
        drops: sceneWaterBuildSeedDrops(count, salt, strength),
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }

    // Object-move event: displace water by an object volume sweeping from its
    // previous to current center (sphere kind=1, cube kind=2, compound kind=3).
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ function displace(source) {
      if (!programs.displacement) return false;
      source = source || entry;
      var center = [sceneWaterNum(source.objectX, 0), sceneWaterNum(source.objectY, 0), sceneWaterNum(source.objectZ, 0)];
      var prev = source.objectPreviousSet
        ? [sceneWaterNum(source.objectPreviousX, center[0]), sceneWaterNum(source.objectPreviousY, center[1]), sceneWaterNum(source.objectPreviousZ, center[2])]
        : center;
      var halfSize = [
        sceneWaterNum(source.objectHalfSizeX, 0.1),
        sceneWaterNum(source.objectHalfSizeY, 0.1),
        sceneWaterNum(source.objectHalfSizeZ, 0.1),
      ];
      var spheres = null;
      if (Array.isArray(source.objectDisplacementSpheres)) {
        spheres = new Float32Array(source.objectDisplacementSpheres.length * 4);
        for (var si = 0; si < source.objectDisplacementSpheres.length; si++) {
          var sphere = source.objectDisplacementSpheres[si] || {};
          spheres[si * 4] = sceneWaterNum(sphere.offsetX, 0);
          spheres[si * 4 + 1] = sceneWaterNum(sphere.offsetY, 0);
          spheres[si * 4 + 2] = sceneWaterNum(sphere.offsetZ, 0);
          spheres[si * 4 + 3] = Math.max(0.0001, sceneWaterNum(sphere.radius, 0));
        }
      }
      var applied = runPass("displacement", {
        objectKind: sceneWaterRenderObjectKind(source),
        displacementScale: Math.max(0, sceneWaterNum(source.objectDisplacementScale, 1)),
        objectCenter: center,
        objectPrevCenter: prev,
        objectRadius: sceneWaterNum(source.objectRadius, 0.1),
        objectHalfSize: halfSize,
        sphereCount: spheres ? Math.floor(spheres.length / 4) : 0,
        spheres: spheres,
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (applied) normalDirty = true;
      return applied;
    }

    function dispose() {
      for (var ci = 0; ci < compiledShaders.length; ci++) {
        if (compiledShaders[ci]) {
          sceneWaterForgetUniformLocations(compiledShaders[ci]);
          gl.deleteProgram(compiledShaders[ci]);
        }
      }
      compiledShaders.length = 0;
      programs = {};
      if (states) {
        gl.deleteTexture(states[0].tex); gl.deleteFramebuffer(states[0].fbo);
        gl.deleteTexture(states[1].tex); gl.deleteFramebuffer(states[1].fbo);
        states = null;
      }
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
  function sceneWaterRenderHexColor(value, fallback) {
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
  function sceneWaterRenderSolidTexture(gl, r, g, b, a) {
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
  function sceneWaterRenderCreateColorTarget(gl, size) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    scenePBRTextureParameters(gl, gl.LINEAR);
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

  // Allocate an RGBA8 color render target WITH a depth renderbuffer (texture +
  // depth + FBO) for the object-texture pre-passes (refraction / reflection /
  // clipped-reflection). The depth attachment lets the mesh self-occlude. The
  // color is LINEAR/CLAMP so the surface can projectively sample it. Returns
  // null when the FBO is incomplete.
  function sceneWaterRenderCreateColorDepthTarget(gl, size) {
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
  function sceneWaterRenderFindBundleMesh(bundle, targetID) {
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

  function sceneWaterRenderObjectColor(bundle, targetID, fallback) {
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
  function sceneWaterRenderActiveMeshID(activeObject, objectSubtype, objectKind) {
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
  function sceneWaterRenderLoad2D(gl, url) {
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
  function sceneWaterRenderCubeFaceURLs(value) {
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
  function sceneWaterRenderLoadCube(gl, value) {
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
  function sceneWaterRenderSetUniforms(gl, program, descriptor, values) {
    var block = descriptor && descriptor.uniformBlock;
    var fields = block && Array.isArray(block.fields) ? block.fields : [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || !field.name) continue;
      var v = values[field.name];
      if (v === undefined || v === null) continue;
      var count = field.count && field.count > 1 ? field.count : 0;
      if (count > 0) {
        sceneWaterSetArrayUniform(gl, program, field, v, count);
        continue;
      }
      var loc = sceneWaterUniformLocation(gl, program, field.name);
      if (!loc) continue;
      if (field.type === "mat4") gl.uniformMatrix4fv(loc, false, v);
      else if (field.type === "mat3") gl.uniformMatrix3fv(loc, false, v);
      else if (field.type === "float") gl.uniform1f(loc, +v);
      else sceneWaterSetScalarUniform(gl, loc, field.type, v, 0);
    }
  }

  // The 65-point trefoil torus-knot polyline surface.sel's SDF sphere-trace
  // reads via `context { knot : array<vec4,65> }`. Pure constant (function of
  // the loop index only — the shader used to rebuild it per FRAGMENT, ~260
  // transcendentals plus a 1040-byte dynamically indexed private array), so it
  // is computed once and cached module-level; the renderer uploads it a single
  // time per linked surface program (GL uniform values persist per program).
  // Formula is byte-identical to the old in-shader loop.
  var sceneWaterKnotUniformCache;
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
  function sceneWaterRenderBindSamplers(gl, program, list) {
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
  function sceneWaterRenderConstantUpNormals(count) {
    var out = new Float32Array(Math.max(0, count) * 3);
    for (var i = 0; i < out.length; i += 3) {
      out[i] = 0; out[i + 1] = 1; out[i + 2] = 0;
    }
    return out;
  }

  function sceneWaterRenderStateUniform(descriptor) {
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
  function sceneWaterRenderWaterUV(x, z, poolWidth, poolLength) {
    var duw = Math.max(poolWidth * 2, 0.001);
    var dul = Math.max(poolLength * 2, 0.001);
    var u = (x / duw) + 0.5;
    var v = (z / dul) + 0.5;
    return [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
  }

  // Upload a baked position(vec3)+uv(vec2) indexed mesh and return its VAO.
  function sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices) {
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    var posLoc = gl.getAttribLocation(program, "position");
    var normalLoc = gl.getAttribLocation(program, "normal");
    var uvLoc = gl.getAttribLocation(program, "uv");
    var posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
    if (posLoc >= 0) { gl.enableVertexAttribArray(posLoc); gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 0, 0); }
    var normalBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normalBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(normals), gl.STATIC_DRAW);
    if (normalLoc >= 0) { gl.enableVertexAttribArray(normalLoc); gl.vertexAttribPointer(normalLoc, 3, gl.FLOAT, false, 0, 0); }
    var uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);
    if (uvLoc >= 0) { gl.enableVertexAttribArray(uvLoc); gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0); }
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
  function sceneWaterRenderBuildSphere(gl, program, center, radius, poolWidth, poolLength, segments, rings) {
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
  function sceneWaterRenderBuildBox(gl, program, center, half, poolWidth, poolLength) {
    var hx = Math.max(half[0], 0.001), hy = Math.max(half[1], 0.001), hz = Math.max(half[2], 0.001);
    var cx = center[0], cy = center[1], cz = center[2];
    // 8 corners.
    var c = [
      [cx - hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz - hz],
      [cx + hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz - hz],
      [cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz],
      [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz],
    ];
    // 6 faces, each as two triangles over its 4 corner indices, with the
    // matching flat face normal (world-space, baked per-vertex like position).
    var faces = [
      [0, 3, 2, 1], // -z
      [4, 5, 6, 7], // +z
      [0, 4, 7, 3], // -x
      [1, 2, 6, 5], // +x
      [3, 7, 6, 2], // +y
      [0, 1, 5, 4], // -y
    ];
    var faceNormals = [
      [0, 0, -1],
      [0, 0, 1],
      [-1, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
    ];
    var positions = [];
    var normals = [];
    var uvs = [];
    var indices = [];
    for (var f = 0; f < faces.length; f++) {
      var q = faces[f];
      var n = faceNormals[f];
      var base = positions.length / 3;
      for (var k = 0; k < 4; k++) {
        var p = c[q[k]];
        positions.push(p[0], p[1], p[2]);
        normals.push(n[0], n[1], n[2]);
        var wuv = sceneWaterRenderWaterUV(p[0], p[2], poolWidth, poolLength);
        uvs.push(wuv[0], wuv[1]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return sceneWaterRenderUploadMesh(gl, program, positions, normals, uvs, indices);
  }

  // Map an objectKind string to the float the render shaders expect:
  // none=0, sphere=1, cube=2, compound=3 (mirrors the WebGPU path).
  function sceneWaterRenderObjectKind(entry) {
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
  function sceneWaterPoolShapeRounded(entry) {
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
  function createSceneWaterRendererWebGL(gl, canvas, entry) {
    if (!gl || !entry) return null;
    var sim = createSceneWaterSimWebGL(gl, entry);
    if (!sim) return null;

    var descriptors = entry.shaderDescriptors && typeof entry.shaderDescriptors === "object"
      ? entry.shaderDescriptors : {};

    function compile(vsSrc, fsSrc, label) {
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

    var poolProgram = compile(entry.poolVertexGLES, entry.poolFragmentGLES, "Water pool");
    var surfaceProgram = compile(entry.surfaceVertexGLES, entry.surfaceFragmentGLES, "Water surface");
    var objectProgram = compile(entry.objectMaterialVertexGLES, entry.objectMaterialFragmentGLES, "Water object");
    // A2-refine-2: the textured glTF duck mesh program (duck-material.sel GLES).
    // Samples a per-vertex modelTexture for albedo + the live stateTex for the
    // submerged tint/caustic. Drives both the direct duck draw and the
    // object-texture (refraction/reflection/clipped) pre-passes the surface
    // samples. Optional — when absent, the mesh path falls back to objectProgram.
    var duckProgram = compile(entry.duckMaterialVertexGLES, entry.duckMaterialFragmentGLES, "Water duck");
    // Caustics: a fullscreen pass that reads the live sim state and emits the
    // refracted-light caustic pattern into a dedicated RTT. Object shadow: an
    // analytic sphere/cube fullscreen pass written into a second RTT in water-UV
    // space. Both are optional — on compile failure the pool/surface fall back to
    // the solid stubs so the renderer still works.
    var causticsProgram = compile(entry.causticsVertexGLES, entry.causticsFragmentGLES, "Water caustics");
    var shadowProgram = compile(entry.objectShadowVertexGLES, entry.objectShadowFragmentGLES, "Water object shadow");
    // Compound-shadow: the WebGL2-only footprint shadow pass for COMPOUND
    // objects (TorusKnot / Duck; objectKind >= 2.5), which object-shadow.sel
    // cannot express (it only supports sphere/cube). Additive and optional —
    // when absent or when no proxy spheres are available the renderer falls
    // back to the analytic shadowProgram (a single bounding-sphere blob).
    var compoundShadowProgram = compile(entry.compoundShadowVertexGLES, entry.compoundShadowFragmentGLES, "Water compound shadow");
    if (!poolProgram || !surfaceProgram) {
      sim.dispose();
      if (poolProgram) gl.deleteProgram(poolProgram);
      if (surfaceProgram) gl.deleteProgram(surfaceProgram);
      if (objectProgram) gl.deleteProgram(objectProgram);
      if (duckProgram) gl.deleteProgram(duckProgram);
      if (causticsProgram) gl.deleteProgram(causticsProgram);
      if (shadowProgram) gl.deleteProgram(shadowProgram);
      if (compoundShadowProgram) gl.deleteProgram(compoundShadowProgram);
      return null;
    }

    var poolDesc = sceneWaterParseDescriptor(descriptors.pool);
    var surfaceDesc = sceneWaterParseDescriptor(descriptors.surface);
    var objectDesc = sceneWaterParseDescriptor(descriptors.objectMaterial);
    var duckDesc = sceneWaterParseDescriptor(descriptors.duckMaterial);
    var causticsDesc = sceneWaterParseDescriptor(descriptors.caustics);
    var shadowDesc = sceneWaterParseDescriptor(descriptors.objectShadow);
    var compoundShadowDesc = sceneWaterParseDescriptor(descriptors.compoundShadow);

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
    function waterSurfaceGridProfile(cap) {
      var resolution = Math.max(2, Math.min(cap, authoredSurfaceResolution));
      var cells = resolution - 1;
      return { resolution: resolution, vertexCount: cells * cells * 6 };
    }
    // Surface grids are procedural (gl_VertexID), so caching is just the exact
    // resolution/count pair; quality changes allocate no geometry buffers.
    var surfaceGridProfiles = Object.create(null);
    function cachedWaterSurfaceGrid(cap) {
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
    var authoredCausticsSize = Math.max(64, Math.min(2048,
      Math.floor(sceneWaterNum(entry.causticsResolution, 512)) || 512));
    var authoredShadowSize = Math.max(64, Math.min(2048,
      Math.floor(sceneWaterNum(entry.objectShadowResolution, 512)) || 512));
    var authoredObjectTextureSize = Math.max(64, Math.min(2048,
      Math.floor(sceneWaterNum(entry.objectTextureResolution, 512)) || 512));
    var authoredObjectTexturePixelBudget = Math.max(3,
      Math.floor(sceneWaterNum(entry.objectTexturePixelBudget,
        authoredObjectTextureSize * authoredObjectTextureSize * 3)) ||
        authoredObjectTextureSize * authoredObjectTextureSize * 3);
    var waterQuality = "full";
    var causticsSize = authoredCausticsSize;
    var shadowSize = authoredShadowSize;
    // Defer quality-dependent RTT allocation until the first frame supplies its
    // quality contract. This avoids allocating authored/full targets only to
    // replace them immediately when the initial requested tier is balanced.
    var causticsTarget = null;
    // One shared shadow RTT: either shadowProgram (sphere/cube) or
    // compoundShadowProgram (compound) renders into it per frame — the pool
    // pass only ever samples the single "shadowTexture" result.
    var shadowTarget = null;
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
    function fillCompoundShadowSpheres(list) {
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

    function waterShadowSignature(kind, meshID, center, radius, half, lightDir, width, length, useCompound, sphereCount) {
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
    var objectRefractionTarget = null;
    var objectReflectionTarget = null;
    var objectClippedTarget = null;
    var objectTextureSlotsReady = [false, false, false];
    var objectTextureSubject = "";
    var objectTextureMVP = new Float32Array(16);
    var objectTextureTargetsRequired = false;
    function disposeWaterColorTarget(target) {
      if (!target) return;
      gl.deleteTexture(target.tex);
      gl.deleteFramebuffer(target.fbo);
    }
    function disposeWaterColorDepthTarget(target) {
      if (!target) return;
      gl.deleteTexture(target.tex);
      gl.deleteRenderbuffer(target.depth);
      gl.deleteFramebuffer(target.fbo);
    }
    function createObjectTextureTargetSet(size) {
      if (!duckProgram && !objectProgram) return null;
      var refraction = sceneWaterRenderCreateColorDepthTarget(gl, size);
      var reflection = refraction ? sceneWaterRenderCreateColorDepthTarget(gl, size) : null;
      var clipped = reflection ? sceneWaterRenderCreateColorDepthTarget(gl, size) : null;
      if (!refraction || !reflection || !clipped) {
        [refraction, reflection, clipped].forEach(disposeWaterColorDepthTarget);
        return null;
      }
      // Retained targets that have not reached their round-robin slot yet must
      // sample as transparent, never undefined allocation contents.
      [refraction, reflection, clipped].forEach(function(target) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        gl.viewport(0, 0, target.size, target.size);
        gl.clearColor(0, 0, 0, 0);
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { refraction: refraction, reflection: reflection, clipped: clipped };
    }
    function installObjectTextureTargetSet(targets, size) {
      var previous = [objectRefractionTarget, objectReflectionTarget, objectClippedTarget];
      objectRefractionTarget = targets.refraction;
      objectReflectionTarget = targets.reflection;
      objectClippedTarget = targets.clipped;
      objectTextureSize = size;
      objectRefractionTex = objectRefractionTarget.tex;
      objectReflectionTex = objectReflectionTarget.tex;
      objectClippedTex = objectClippedTarget.tex;
      previous.forEach(disposeWaterColorDepthTarget);
      objectTextureSlotsReady[0] = false;
      objectTextureSlotsReady[1] = false;
      objectTextureSlotsReady[2] = false;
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
    var meshUpload = null;       // { vao, posBuf, normBuf, uvBuf, count }
    var meshUploadKey = "";
    var meshUploadSource = null;
    var meshUploadProgram = null;
    var meshModelTex = null;     // glTF albedo texture for the active mesh
    var meshModelTexURL = "";
    // Projection matrices the surface uses to sample the object-texture targets.
    // refraction = current mvp; reflection = mvp * reflectAcrossWaterPlane.
    var objectRefractionMatrix = new Float32Array(16);
    var objectReflectionMatrix = new Float32Array(16);
    var reflectAcrossWater = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    // Analytic object geometry is baked in world space by the authored shader
    // contract. Rebuild only when its live transform, dimensions, or pool UV
    // projection changes; delete the superseded buffers immediately.
    var sphereMesh = null;
    var boxMesh = null;
    var analyticMeshSignature = "";
    function deleteAnalyticMesh(mesh) {
      if (!mesh) return;
      gl.deleteVertexArray(mesh.vao);
      for (var i = 0; i < mesh.buffers.length; i++) gl.deleteBuffer(mesh.buffers[i]);
    }
    function refreshAnalyticMesh(kind, center, radius, half, livePoolWidth, livePoolLength) {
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
    var objectMesh = null;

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
      /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ if (seeded) return true;
      if (!sim.seed()) return false;
      seeded = true;
      drainedWaterEventCount++;
      return true;
    }
    function queueWaterEvents(liveEntry) {
      // Queued multi-drop trail: liveEntry.dropEvents carries every drop
      // queued since the last consumed id (see sceneManagedFluidObjectQueueDrop
      // in 19b-scene-control-forms.ts) -- a fast pointer stroke fires several
      // drops between two rendered frames, and the single-slot scalar fields
      // below (dropEventID/dropX/dropZ) only ever held the latest one. Queue
      // every entry into pendingDropEvents (same Map drainWaterEvents already
      // drains id-ascending, mirroring pendingObjectDisplacementEvents below)
      // so the whole burst survives into the sim instead of thinning to one
      // drop per frame.
      var queuedDropEvents = Array.isArray(liveEntry && liveEntry.dropEvents) ? liveEntry.dropEvents : null;
      if (queuedDropEvents && queuedDropEvents.length > 0) {
        for (var queueIndex = 0; queueIndex < queuedDropEvents.length; queueIndex++) {
          var queuedDrop = queuedDropEvents[queueIndex];
          var queuedDropID = Math.max(0, Math.floor(sceneWaterNum(queuedDrop && queuedDrop.id, 0)));
          if (!queuedDrop || queuedDropID <= lastDropEventID) continue;
          if (!pendingDropEvents.has(queuedDropID)) queuedWaterEventCount++;
          pendingDropEvents.set(queuedDropID, {
            x: sceneWaterNum(queuedDrop.x, 0),
            z: sceneWaterNum(queuedDrop.z, 0),
            radius: sceneWaterNum(queuedDrop.radius, sceneWaterNum(liveEntry.dropRadius, 0.05)),
            strength: sceneWaterNum(queuedDrop.strength, sceneWaterNum(liveEntry.dropStrength, 0.05)),
          });
        }
      } else {
        // Legacy single-shot fallback for any caller still only supplying
        // the scalar fields (no dropEvents array on the entry).
        var dropEventID = Math.max(0, Math.floor(sceneWaterNum(liveEntry && liveEntry.dropEventID, 0)));
        if (dropEventID > lastDropEventID) {
          if (!pendingDropEvents.has(dropEventID)) queuedWaterEventCount++;
          pendingDropEvents.set(dropEventID, {
            x: sceneWaterNum(liveEntry.dropX, 0),
            z: sceneWaterNum(liveEntry.dropZ, 0),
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
          queuedEvent.objectDisplacementSpheres = displacementEvent.objectDisplacementSpheres.map(function(sphere) {
            return sphere && typeof sphere === "object" ? Object.assign({}, sphere) : sphere;
          });
        }
        pendingObjectDisplacementEvents.set(displacementEventID, queuedEvent);
      }
    }
    function drainWaterEvents() {
      primeRipples();
      var dropIDs = Array.from(pendingDropEvents.keys()).sort(function(a, b) { return a - b; });
      for (var dropIndex = 0; dropIndex < dropIDs.length; dropIndex++) {
        var dropID = dropIDs[dropIndex];
        if (!sim.drop(pendingDropEvents.get(dropID))) break;
        pendingDropEvents.delete(dropID);
        lastDropEventID = dropID;
        drainedWaterEventCount++;
      }
      var displacementIDs = Array.from(pendingObjectDisplacementEvents.keys()).sort(function(a, b) { return a - b; });
      for (var displacementIndex = 0; displacementIndex < displacementIDs.length; displacementIndex++) {
        var displacementID = displacementIDs[displacementIndex];
        if (!sim.displace(pendingObjectDisplacementEvents.get(displacementID))) break;
        pendingObjectDisplacementEvents.delete(displacementID);
        lastObjectDisplacementEventID = displacementID;
        drainedWaterEventCount++;
      }
    }

    var disposed = false;
    var lastBundle = null;
    var frameCount = 0;
    var waterClock = {};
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
    var lastShadowSignature = null;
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
















    function selectWaterSurfaceGrid(requested) {
      return cachedWaterSurfaceGrid(requested);
    }

    var qualityAdaptiveEnabled = false;
    var requestedQualityRevision = -1;

    function prepareQualityRetry(state, desired) {
      if (state.desired === desired) return;
      state.desired = desired;
      state.failures = 0;
      state.nextFrame = frameCount;
      state.pending = false;
    }

    function failQualityAllocation(state) {
      state.failures += 1;
      state.pending = true;
      state.nextFrame = frameCount + Math.min(60, Math.pow(2, Math.min(6, state.failures - 1)));
      qualityAllocationFailureCount += 1;
      qualityAllocationPending = true;
    }

    function finishQualityAllocation(state) {
      state.failures = 0;
      state.nextFrame = 0;
      state.pending = false;
    }

    function waitForQualityRetry(state) {
      if (frameCount >= state.nextFrame) return false;
      state.pending = true;
      qualityAllocationPending = true;
      return true;
    }

    function applyWaterQualityProfile(frameMeta) {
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

      var nextCausticsSize = adaptiveEnabled ? Math.max(64, Math.min(authoredCausticsSize,
        Math.floor(sceneWaterNum(source.causticsResolution, authoredCausticsSize)) || authoredCausticsSize)) : authoredCausticsSize;
      prepareQualityRetry(qualityRetryState.caustics, nextCausticsSize);
      if (causticsProgram && (!causticsTarget || causticsTarget.size !== nextCausticsSize)) {
        if (!waitForQualityRetry(qualityRetryState.caustics)) {
          var nextCausticsTarget = sceneWaterRenderCreateColorTarget(gl, nextCausticsSize);
          if (nextCausticsTarget) {
            var previousCausticsTarget = causticsTarget;
            causticsTarget = nextCausticsTarget;
            causticTex = nextCausticsTarget.tex;
            causticsSize = nextCausticsSize;
            disposeWaterColorTarget(previousCausticsTarget);
            causticsRefreshCount = 0;
            lastCausticsTickSeq = -1;
            finishQualityAllocation(qualityRetryState.caustics);
          } else {
            failQualityAllocation(qualityRetryState.caustics);
          }
        }
      } else {
        finishQualityAllocation(qualityRetryState.caustics);
      }

      var nextShadowSize = adaptiveEnabled ? Math.max(64, Math.min(authoredShadowSize,
        Math.floor(sceneWaterNum(source.objectShadowResolution, authoredShadowSize)) || authoredShadowSize)) : authoredShadowSize;
      prepareQualityRetry(qualityRetryState.shadow, nextShadowSize);
      if ((shadowProgram || compoundShadowProgram) && (!shadowTarget || shadowTarget.size !== nextShadowSize)) {
        if (!waitForQualityRetry(qualityRetryState.shadow)) {
          var nextShadowTarget = sceneWaterRenderCreateColorTarget(gl, nextShadowSize);
          if (nextShadowTarget) {
            var previousShadowTarget = shadowTarget;
            shadowTarget = nextShadowTarget;
            shadowTex = nextShadowTarget.tex;
            shadowSize = nextShadowSize;
            disposeWaterColorTarget(previousShadowTarget);
            lastShadowSignature = null;
            finishQualityAllocation(qualityRetryState.shadow);
          } else {
            failQualityAllocation(qualityRetryState.shadow);
          }
        }
      } else {
        finishQualityAllocation(qualityRetryState.shadow);
      }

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
    function refreshMeshUpload(prog, mesh) {
      if (!prog || !mesh || !mesh.count) return;
      // drawFrame uses the same mesh for its projected and direct passes. Avoid
      // uploading all three streams twice in that frame; a new bundle mesh
      // object still invalidates this guard when animation changes geometry.
      var nextKey = mesh.id + ":" + mesh.count;
      if (meshUpload && meshUploadSource === mesh && meshUploadProgram === prog && meshUploadKey === nextKey) return;
      if (!meshUpload) {
        meshUpload = {
          vao: gl.createVertexArray(),
          posBuf: gl.createBuffer(),
          normBuf: gl.createBuffer(),
          uvBuf: gl.createBuffer(),
          count: 0,
        };
      }
      gl.bindVertexArray(meshUpload.vao);
      var posLoc = gl.getAttribLocation(prog, "position");
      gl.bindBuffer(gl.ARRAY_BUFFER, meshUpload.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.DYNAMIC_DRAW);
      if (posLoc >= 0) { gl.enableVertexAttribArray(posLoc); gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 0, 0); }
      var normalLoc = gl.getAttribLocation(prog, "normal");
      // mesh.normals is baked world-space (see sceneWaterRenderFindBundleMesh);
      // if a bundle is missing it (defensive), fall back to a constant up
      // normal for every vertex rather than leaving the attribute at its
      // WebGL default (0,0,0), which normalize()s to NaN in the shader.
      var normalData = mesh.normals && mesh.normals.length === mesh.count * 3
        ? mesh.normals
        : sceneWaterRenderConstantUpNormals(mesh.count);
      gl.bindBuffer(gl.ARRAY_BUFFER, meshUpload.normBuf);
      gl.bufferData(gl.ARRAY_BUFFER, normalData, gl.DYNAMIC_DRAW);
      if (normalLoc >= 0) { gl.enableVertexAttribArray(normalLoc); gl.vertexAttribPointer(normalLoc, 3, gl.FLOAT, false, 0, 0); }
      var uvLoc = gl.getAttribLocation(prog, "uv");
      gl.bindBuffer(gl.ARRAY_BUFFER, meshUpload.uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.uvs, gl.DYNAMIC_DRAW);
      if (uvLoc >= 0) { gl.enableVertexAttribArray(uvLoc); gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0); }
      meshUpload.count = mesh.count;
      meshUploadKey = nextKey;
      meshUploadSource = mesh;
      meshUploadProgram = prog;
      gl.bindVertexArray(null);
    }

    // Render the active mesh into one object-texture target with the given
    // view-projection + texture-pass mode (1 = refraction/reflection, 2 = clipped
    // reflection: discards submerged fragments). Mirrors the WebGPU
    // renderWaterObjectMeshTargetPass: clear transparent, depth-test on, no cull.
    function renderMeshTextureTarget(prog, desc, target, vpMatrix, mode, modelTex, stateTex, frameCausticTex, frameLightDir, framePoolWidth, framePoolLength, framePoolHeight, frameObjectCenter, frameObjectRadius, frameObjectKind, frameBaseColor) {
      if (!scenePBRProgramReady(gl, prog) || !target || !meshUpload || !meshUpload.count) return false;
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
      gl.bindVertexArray(meshUpload.vao);
      var samplers = [
        { name: sceneWaterRenderStateUniform(desc), target: gl.TEXTURE_2D, tex: stateTex },
        { name: "causticTexture", target: gl.TEXTURE_2D, tex: frameCausticTex },
      ];
      if (modelTex) samplers.push({ name: "modelTexture", target: gl.TEXTURE_2D, tex: modelTex });
      sceneWaterRenderBindSamplers(gl, prog, samplers);
      sceneWaterRenderSetUniforms(gl, prog, desc, {
        mvp: objectTextureMVP, modelMatrix: identity4, normalMatrix: identity3,
        lightDir: frameLightDir, poolWidth: framePoolWidth, poolLength: framePoolLength, poolHeight: framePoolHeight,
        objectCenter: frameObjectCenter, objectRadius: frameObjectRadius, objectKind: frameObjectKind,
        baseColor: frameBaseColor, isTexturePass: 1, texturePassMode: mode,
      });
      gl.drawArrays(gl.TRIANGLES, 0, meshUpload.count);
      gl.bindVertexArray(null);
      return true;
    }

    function drawFrame(frameMeta) {
      if (scenePBRWaterDrawUnavailable(gl, disposed, poolProgram, surfaceProgram)) return "pending";
      var target = sceneWebGLRenderTarget(canvas, frameMeta);
      var width = target.width, height = target.height;
      var aspect = canvas.width / Math.max(1, canvas.height);
      var liveEntry = (lastBundle && Array.isArray(lastBundle.waterSystems) && lastBundle.waterSystems[0]) || entry;
      applyWaterQualityProfile(frameMeta);
      var nowMS = frameMeta && Number.isFinite(Number(frameMeta.nowMS))
        ? Number(frameMeta.nowMS)
        : (sceneWebGLNow());
      var active = lifecycleActive && (frameMeta?.active !== false);
      var paused = lifecyclePaused || sceneBool(liveEntry.paused, false);
      var clockFrame = sceneWaterAdvanceRendererClock(waterClock, nowMS, active, paused, waterClockOptions);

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

      var camera = lastBundle && lastBundle.camera;
      var cam = sceneRenderCamera(camera);
      var view = scenePBRViewMatrix(camera);
      var proj = scenePBRProjectionMatrixForCamera(camera, aspect);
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
      var liveLightDir = [
        sceneWaterNum(liveEntry.lightDirectionX, 2),
        sceneWaterNum(liveEntry.lightDirectionY, 2),
        sceneWaterNum(liveEntry.lightDirectionZ, -1),
      ];
      var fallbackWaterColor = sceneWaterRenderHexColor(liveEntry.shallowColor, [0.48, 0.82, 0.92]);
      var hasHDRWaterColor = sceneWaterNum(liveEntry.aboveWaterColorR, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorG, 0) !== 0 || sceneWaterNum(liveEntry.aboveWaterColorB, 0) !== 0;
      var liveWaterColor = hasHDRWaterColor
        ? [sceneWaterNum(liveEntry.aboveWaterColorR, 0.25), sceneWaterNum(liveEntry.aboveWaterColorG, 1), sceneWaterNum(liveEntry.aboveWaterColorB, 1.25)]
        : fallbackWaterColor;
      var liveOpticsEnable = (liveEntry.reflection || liveEntry.refraction) ? 1 : 0;
      var liveOpticsCaustic = liveEntry.caustics ? 1 : 0;
      // ---- live rounded-corner pool (mirrors WebGPU's drawWaterPoolEntries,
      // which reads system.entry fresh every pass) ----
      // livePoolCornerRadius (the uniform value) is clamped to
      // [0, livePoolMaxCornerRadius], matching the WebGPU path's
      // system.waterCornerRadius derivation, and is only non-zero when
      // livePoolShapeRounded selects the rounded variant.
      // livePoolRounded (the draw-call vertex-count decision) reads the RAW,
      // unclamped liveEntry.cornerRadius > 0.0001 -- independent of the
      // clamped uniform value above -- so pool.sel's own
      // `poolShape > 0.5 && cornerRadius > 0.0001` gate stays the single
      // source of truth for whether the 396-vertex rounded branch is what
      // the shader actually executes (see WebGPU's identical comment at
      // sceneWaterPoolSelenaRenderContext). Reading liveEntry here (not the
      // construction-time `entry`) is the actual fix: without it, a runtime
      // "Rounded Box" switch updates the control-form state but the WebGL2
      // pool keeps drawing the 30-vertex box forever.
      var livePoolShapeRounded = sceneWaterPoolShapeRounded(liveEntry);
      var livePoolCornerRadius = livePoolShapeRounded
        ? Math.max(0, Math.min(livePoolMaxCornerRadius, sceneWaterNum(liveEntry.cornerRadius, 0)))
        : 0;
      var livePoolRounded = livePoolShapeRounded && sceneWaterNum(liveEntry.cornerRadius, 0) > 0.0001;
      var livePoolVertexCount = livePoolRounded ? 44 * 9 : 30;
      var liveActiveObject = liveEntry.activeObject || liveEntry.objectKind || "";
      var liveSubtype = liveEntry.objectSubtype || "";
      var liveKindNum = sceneWaterRenderObjectKind(liveEntry);
      var liveMeshID = sceneWaterRenderActiveMeshID(liveActiveObject, liveSubtype, liveEntry.objectKind);
      var isMeshObject = liveMeshID === "float-duck" || liveMeshID === "float-torus";
      var liveCenter = [
        sceneWaterNum(liveEntry.objectX, objectCenter[0]),
        sceneWaterNum(liveEntry.objectY, objectCenter[1]),
        sceneWaterNum(liveEntry.objectZ, objectCenter[2]),
      ];
      var liveRadius = sceneWaterNum(liveEntry.objectRadius, objectRadius);
      // Live half-extents: prefer values from the live entry, fall back to the
      // construction-time objectHalf, then to liveRadius (mirrors boxHalf above).
      var liveHalfX = sceneWaterNum(liveEntry.objectHalfSizeX, 0);
      var liveHalfY = sceneWaterNum(liveEntry.objectHalfSizeY, 0);
      var liveHalfZ = sceneWaterNum(liveEntry.objectHalfSizeZ, 0);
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
      var liveBaseColor = sceneWaterRenderObjectColor(lastBundle, liveMeshID, meshUsesModelTex ? [1, 1, 1, 1] : [0.52, 0.54, 0.56, 1]);
      var meshData = isMeshObject && meshProgram ? sceneWaterRenderFindBundleMesh(lastBundle, liveMeshID) : null;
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
        if (!meshModelTex || meshModelTexURL !== wantTexURL) {
          if (meshModelTex && meshModelTex !== objectTextureStub) gl.deleteTexture(meshModelTex);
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
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ // dropped beyond the bounded catch-up capacity.
      var logicalCausticsTickSeq = clockFrame.tickSeq + (waterClock.droppedTicks || 0);
      var causticsCadenceDue = clockFrame.ticks > 0 &&
        Math.floor(logicalCausticsTickSeq / expensivePassCadence) >
          Math.floor(Math.max(0, lastCausticsTickSeq) / expensivePassCadence);
      var refreshExpensivePasses = active && (
        causticsRefreshCount === 0 ||
        causticsCadenceDue
      );
      if (scenePBRProgramReady(gl, causticsProgram) && causticsTarget && refreshExpensivePasses) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, causticsTarget.fbo);
        gl.viewport(0, 0, causticsTarget.size, causticsTarget.size);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(causticsProgram);
        gl.bindVertexArray(emptyVAO);
        sceneWaterRenderBindSamplers(gl, causticsProgram, [
          { name: sceneWaterRenderStateUniform(causticsDesc), target: gl.TEXTURE_2D, tex: stateTex },
          { name: "objectShadowTexture", target: gl.TEXTURE_2D, tex: shadowTex },
        ]);
        sceneWaterRenderSetUniforms(gl, causticsProgram, causticsDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          normalScale: liveNormalScale, gridResolution: gridResolution, resolution: sim.resolution, time: timeSec,
          objectKind: liveKindNum, objectCount: 0, opticsEnable: liveOpticsEnable,
          lightDir: liveLightDir, objectCenter: liveCenter, objectHalfRadius: liveHalfRadius,
          // caustics.sel declares both as `param`s with compiled defaults
          // (causticIntensity=0.2, matching jeantimex/webgpu-water's tunable
          // water.causticIntensity) that WebGPU's generic Selena uniform
          // resolver (sceneSelenaUniformValue) falls back to automatically
          // when the render context omits them. WebGL2's hand-rolled
          // sceneWaterRenderSetUniforms has no such fallback -- any field not
          // present in this values map stays at the GL uniform's zero
          // link-time default. Leaving causticIntensity unset therefore
          // multiplied the ENTIRE caustic pattern (areaFocus = oldArea/
          // newArea*causticIntensity) by zero every frame, which in turn
          // zeroed the "wet" diffuse term surface.sel's wallShade/
          // objectColorSB add for every submerged surface -- the direct
          // cause of the washed-out, low-contrast "opaque lid" water this
          // milestone fixes. objectShadowTexelSize is a `context` field (no
          // compiled-default fallback even on WebGPU) that caustics.sel's
          // 9-tap soft shadow read needs to stay texel-correct; forward it
          // explicitly like the WebGPU render context does.
          causticIntensity: sceneWaterNum(liveEntry.causticIntensity, 0.2),
          objectShadowTexelSize: 1 / Math.max(1, shadowTarget ? shadowTarget.size : authoredShadowSize),
        });
        gl.drawArrays(gl.TRIANGLES, 0, surfaceVertexCount);
        lastCausticsTickSeq = logicalCausticsTickSeq;
        causticsRefreshCount++;
      }

      // ---- pre-pass B: object-shadow RTT ----
      // Footprint rendered into water-UV space; the pool + surface darken by
      // this where the object occludes the refracted sun. Sphere/cube use the
      // analytic shadowProgram (object-shadow.sel); COMPOUND objects (duck /
      // torus-knot, objectKind >= 2.5 / isMeshObject) use compoundShadowProgram
      // (compound-shadow.sel) over the live proxy displacement spheres, which
      // the analytic pass cannot express — it falls back to a single
      // bounding-sphere blob (or nothing) for those. Both write the SAME
      // shadowTarget RTT; only one runs per frame.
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
        gl.bindFramebuffer(gl.FRAMEBUFFER, shadowTarget.fbo);
        gl.viewport(0, 0, shadowTarget.size, shadowTarget.size);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindVertexArray(emptyVAO);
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
        var meshModel = meshUsesModelTex ? meshModelTex : null;
        if (!objectTextureSlotsReady[0] || !objectTextureSlotsReady[1] || !objectTextureSlotsReady[2]) {
          // A replacement set is not visible to the surface until all three
          // projective views contain the same-frame mesh. This is a one-time
          // transition cost and avoids two frames of transparent reflection.
          objectTextureSlotsReady[0] = renderMeshTextureTarget(meshProgram, meshDescActive, objectRefractionTarget, objectRefractionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[1] = renderMeshTextureTarget(meshProgram, meshDescActive, objectReflectionTarget, objectReflectionMatrix, 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          objectTextureSlotsReady[2] = renderMeshTextureTarget(meshProgram, meshDescActive, objectClippedTarget, objectReflectionMatrix, 2, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = 0;
          meshTexturePassCount += Number(objectTextureSlotsReady[0]) + Number(objectTextureSlotsReady[1]) + Number(objectTextureSlotsReady[2]);
        } else {
          // Steady state retains two views and refreshes one round-robin.
          var meshTexturePassSlot = meshTexturePassCursor % 3;
          var meshTarget = meshTexturePassSlot === 0 ? objectRefractionTarget : meshTexturePassSlot === 1 ? objectReflectionTarget : objectClippedTarget;
          objectTextureSlotsReady[meshTexturePassSlot] = renderMeshTextureTarget(meshProgram, meshDescActive, meshTarget, meshTexturePassSlot === 0 ? objectRefractionMatrix : objectReflectionMatrix, meshTexturePassSlot === 2 ? 2 : 1, meshModel, stateTex, causticTex, liveLightDir, livePoolWidth, livePoolLength, livePoolHeight, liveCenter, liveRadius, liveKindNum, liveBaseColor);
          meshTexturePassCursor = (meshTexturePassCursor + 1) % 3;
          if (objectTextureSlotsReady[meshTexturePassSlot]) meshTexturePassCount++;
        }
        meshTextureReady = objectTextureSlotsReady[0] && objectTextureSlotsReady[1] && objectTextureSlotsReady[2];
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, width, height);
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
        sceneWaterRenderBindSamplers(gl, poolProgram, [
          { name: sceneWaterRenderStateUniform(poolDesc), target: gl.TEXTURE_2D, tex: stateTex },
          { name: "tileTexture", target: gl.TEXTURE_2D, tex: tileTex },
          { name: "causticTexture", target: gl.TEXTURE_2D, tex: causticTex },
          { name: "shadowTexture", target: gl.TEXTURE_2D, tex: shadowTex },
        ]);
        sceneWaterRenderSetUniforms(gl, poolProgram, poolDesc, {
          mvp: mvp, normalMatrix: identity3,
          poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          lightDir: liveLightDir,
          cornerRadius: livePoolCornerRadius, poolShape: livePoolShapeRounded ? 1 : 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, livePoolVertexCount);
        gl.disable(gl.CULL_FACE);
      }

      // ---- 2. object ----
      // MESH objects (duck / torus): draw the live world-space mesh directly with
      // its material GLES (textured duck-material for the duck, object-material
      // for the torus), sampling the live stateTex for the submerged tint/caustic
      // + the duck's albedo. ANALYTIC objects (sphere / cube): the construction
      // -time UV-sphere / box, unchanged. A double-sided depth-tested draw so the
      // duck reads as a lit solid floating in the pool.
      if (isMeshObject && meshData && scenePBRProgramReady(gl, meshProgram) && meshUpload && meshUpload.count) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(meshProgram);
        // Re-point attributes for this program (object-texture passes may have
        // used a different program's locations on the shared VAO).
        refreshMeshUpload(meshProgram, meshData);
        gl.bindVertexArray(meshUpload.vao);
        var directDesc = meshUsesModelTex ? duckDesc : objectDesc;
        var directSamplers = [
          { name: sceneWaterRenderStateUniform(directDesc), target: gl.TEXTURE_2D, tex: stateTex },
          { name: "causticTexture", target: gl.TEXTURE_2D, tex: causticTex },
        ];
        if (meshUsesModelTex && meshModelTex) directSamplers.push({ name: "modelTexture", target: gl.TEXTURE_2D, tex: meshModelTex });
        sceneWaterRenderBindSamplers(gl, meshProgram, directSamplers);
        sceneWaterRenderSetUniforms(gl, meshProgram, directDesc, {
          mvp: mvp, modelMatrix: identity4, normalMatrix: identity3,
          lightDir: liveLightDir, poolWidth: livePoolWidth, poolLength: livePoolLength, poolHeight: livePoolHeight,
          objectCenter: liveCenter, objectRadius: liveRadius, objectKind: liveKindNum,
          baseColor: liveBaseColor,
          isTexturePass: 0, texturePassMode: 0,
        });
        gl.drawArrays(gl.TRIANGLES, 0, meshUpload.count);
      } else if (scenePBRProgramReady(gl, objectProgram) && objectMesh && liveKindNum > 0 && liveKindNum < 3) {
        gl.useProgram(objectProgram);
        gl.bindVertexArray(objectMesh.vao);
        sceneWaterRenderBindSamplers(gl, objectProgram, [
          { name: sceneWaterRenderStateUniform(objectDesc), target: gl.TEXTURE_2D, tex: stateTex },
          { name: "causticTexture", target: gl.TEXTURE_2D, tex: causticTex },
        ]);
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
      // In a shared world composite, the water is drawn after the opaque
      // world. Save its depth so the later diegetic surface pass can reject
      // panels behind the tide. Standalone water keeps its prior blend mode.
      gl.depthMask(compositeWorld);
      sceneWaterRenderBindSamplers(gl, surfaceProgram, [
        { name: sceneWaterRenderStateUniform(surfaceDesc), target: gl.TEXTURE_2D, tex: stateTex },
        { name: "tileTexture", target: gl.TEXTURE_2D, tex: tileTex },
        { name: "causticTexture", target: gl.TEXTURE_2D, tex: causticTex },
        { name: "sky", target: gl.TEXTURE_CUBE_MAP, tex: skyTex },
        // A2-refine-2: the projected mesh object-texture targets (refraction /
        // reflection / clipped-reflection). When no mesh is active these bind the
        // transparent stub and the surface's mesh sampling resolves to nothing.
        { name: "objectRefractionTex", target: gl.TEXTURE_2D, tex: meshTextureReady ? objectRefractionTex : objectTextureStub },
        { name: "objectReflectionTex", target: gl.TEXTURE_2D, tex: meshTextureReady ? objectReflectionTex : objectTextureStub },
        { name: "objectClippedReflectionTex", target: gl.TEXTURE_2D, tex: meshTextureReady ? objectClippedTex : objectTextureStub },
      ]);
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

    function render(bundle, viewport, frameMeta) {
      if (disposed) return "failed";
      if (bundle) lastBundle = bundle;
      // drawFrame advances the water clock using frameMeta.
      // Timing measures submitted GPU work independently of that clock.

      var timerRecord = frameTimer.begin();
      try {
        return drawFrame(frameMeta);
      } finally {
        frameTimer.end(timerRecord);
      }
    }

    function setLifecycle(next) {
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
      deleteAnalyticMesh(sphereMesh);
      deleteAnalyticMesh(boxMesh);
      if (meshUpload) {
        gl.deleteVertexArray(meshUpload.vao);
        gl.deleteBuffer(meshUpload.posBuf);
        gl.deleteBuffer(meshUpload.normBuf);
        gl.deleteBuffer(meshUpload.uvBuf);
        meshUpload = null;
      }
      [objectRefractionTarget, objectReflectionTarget, objectClippedTarget].forEach(function(t) {
        if (t) { gl.deleteTexture(t.tex); gl.deleteRenderbuffer(t.depth); gl.deleteFramebuffer(t.fbo); }
      });
      if (causticsTarget) { gl.deleteTexture(causticsTarget.tex); gl.deleteFramebuffer(causticsTarget.fbo); }
      if (shadowTarget) { gl.deleteTexture(shadowTarget.tex); gl.deleteFramebuffer(shadowTarget.fbo); }
      [tileTex, skyTex, causticStub, shadowStub, objectTextureStub].forEach(function(t) { if (t) gl.deleteTexture(t); });
      if (meshModelTex && meshModelTex !== objectTextureStub) gl.deleteTexture(meshModelTex);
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
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterObjectTexturePasses: meshTexturePassCount,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterSimulationTickSeq: waterClock.tickSeq || 0,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterSolverSubstepSeq: waterClock.solverSubstepSeq || 0,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterDroppedSimulationTicks: waterClock.droppedTicks || 0,
          waterDroppedSimulationTicksLastFrame: waterClock.dropped || 0,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterSimulationCatchUpCap: waterClockOptions.maxCatchUpTicks,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterSimulationTicksLastFrame: waterClock.ticks || 0,
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ waterSolverSubstepsLastFrame: waterClock.substeps || 0,
          waterSimulationClockReset: waterClock.reset === true,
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
          waterCausticsResolution: causticsTarget ? causticsTarget.size : 0,
          waterObjectShadowResolution: shadowTarget ? shadowTarget.size : 0,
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
    enabled: function() { return false; }, chain: function() { return []; },
    mark: function() {}, publish: function() {}, record: function() {},
    PIPELINE_MISSING: "missing", PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed", PIPELINE_OK: "ok",
  };
  function scenePBRRenderTruth() {
    return typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api || SCENE_WEBGL_RENDER_TRUTH_NOOP;
  }

  function sceneWebGLDepthFxPass(state: any, effect: any, i: number, ...rest: any[]) { var api = effect.kind === "smaa" ? window.__gosx_scene3d_smaa_api : window.__gosx_scene3d_depthfx_api; return api ? api.webglRun(state, effect, i, ...rest) : rest[0]; } // decals, motion blur (depthfx.ts) and SMAA (smaa.ts)
  function sceneWebGLDepthFxDispose(state: any) { window.__gosx_scene3d_smaa_api?.dispose(state); window.__gosx_scene3d_depthfx_api?.dispose(state); }
  // The WebGL2 post chain's tone mapping name to u_toneMapMode (no closure state).
  function scenePostToneMapMode(mode) {
    if (typeof mode === "string") {
      var normalized = mode.trim().toLowerCase();
      if (normalized === "linear" || normalized === "none") return 0;
      if (normalized === "reinhard") return 2;
      if (normalized === "filmic") return 3;
      if (normalized === "gt") return 5;
    }
    return 1;
  }
  function createScenePostProcessor(gl, resolveSelenaUniform) {

    var quad = createSceneFullscreenQuad(gl);
    var temporal: any = null;
    var temporalEnabled = false;
    var sceneFBO: any = null;
    var auxFBO: any = null;
    var scratchFBO: any = null;
    var pingPong: any = null;
    var atmospherePost = createSceneAtmospherePostWebGL({ gl, quad, getProgram, beginPostPass });
    var mipBloom = createSceneWebGLMipBloom({ gl: gl, quad: quad, getProgram: getProgram, beginPostPass: beginPostPass, compositeSource: SCENE_POST_BLOOM_COMPOSITE_SOURCE });
    function postFrameContext(projection, view, lights) { return projection && projection.projection ? projection : { projection: projection, view: view, lights: lights }; }
    var currentLinearInput = true;
    var currentWidth = 0, depthFx: any = { gl: gl };
    var currentHeight = 0;
    var hdrDegradationReported = false;
    // Lazily compiled shader programs, keyed by effect name.
    var programs = {};
    // Custom post program cache: name → program | null (null = failed, skip).
    var customPostPrograms = {};
    // Failed custom post names (to warn once only).
    var customPostFailed: Record<string, boolean> = {};

    // Get or compile a post-processing program.
    function getProgram(name, fragmentSource) {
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
    function postEffectPipelineState(effect) {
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

	    // Bind a target FBO, set viewport, activate a program, and bind the
	    // input texture to unit 0 as u_texture. Callers set effect-specific
	    // uniforms afterwards, then call drawSceneFullscreenQuad.
	    function clearPostTextureBindings() {
	      for (var unit = 0; unit < 4; unit++) {
	        gl.activeTexture(gl.TEXTURE0 + unit);
	        gl.bindTexture(gl.TEXTURE_2D, null);
	      }
	    }

	    function beginPostPass(prog, inputTex, targetFBO, w, h) {
	      if (targetFBO && "fbo" in targetFBO) targetFBO = targetFBO.fbo;
	      if (targetFBO) clearPostTextureBindings();
	      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO || null);
	      // Bind wrapper FBO, raw WebGLFramebuffer, or default framebuffer.
          gl.drawBuffers(targetFBO ? [gl.COLOR_ATTACHMENT0] : [gl.BACK]);
	      gl.viewport(0, 0, w, h);
	      gl.useProgram(prog.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, prog.program, "u_texture"), 0);
    }

    // Run a complete fullscreen pass and return the resulting color texture
    // (or null when rendering to screen).
    function postPass(prog, inputTex, targetFBO, w, h) {
      if (!scenePBRPassReady(gl, prog)) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function withScenePostScissor(w, h, bounds, draw) {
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
        if (!prog) { customPostCompileFailed(cacheKey); customPostPrograms[cacheKey] = null; return inputTex; }
        customPostPrograms[cacheKey] = prog;
      }
      var p = customPostPrograms[cacheKey];
      if (!scenePBRCustomPostPassReady(gl, p, cacheKey, customPostCompileFailed)) return inputTex;

      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO ? targetFBO.fbo : null);
      gl.viewport(0, 0, w, h);
      gl.useProgram(p.program);

      // Bind sceneColor to unit 0.
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, p.program, "_sceneColor"), 0);

      // Bind sceneDepth to unit 1 (if available).
      if (depthTex) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, depthTex);
        gl.uniform1i(sceneWaterUniformLocation(gl, p.program, "_sceneDepth"), 1);
      }

      // Upload uniforms by name from shaderLayout. Every declared field is
      // resolved through the SAME resolver the mesh path and the WebGPU post
      // path use, so reserved auto-uniforms (time, mvp, modelMatrix,
      // normalMatrix, context-class names) get live engine values and
      // compiled layout defaults apply to fields the author did not set.
      // Reserved names deliberately win over the author map — that is the
      // resolver's own precedence (see selenaUniformValue), which exists so a
      // declared `param time`, whose compiled default of 0 ships inside
      // customUniforms, cannot shadow the clock.
      var material = { customUniforms: effect.uniforms || {} };
      var layout = effect.shaderLayout;
      var fields = (layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields))
        ? layout.uniformBlock.fields : [];
      for (var fi = 0; fi < fields.length; fi++) {
        var field = fields[fi];
        if (!field || typeof field.name !== "string") continue;
        var loc = sceneWaterUniformLocation(gl, p.program, field.name);
        if (!loc) continue;
        var val = typeof resolveSelenaUniform === "function"
          ? resolveSelenaUniform(material, layout, field, null)
          : selenaPostFallbackUniformValue(material, layout, field);
        if (val == null) continue;
        sceneSelenaUploadUniform(gl, loc, field.type, val, field.count);
      }

      withScenePostScissor(w, h, bounds, function() {
        drawSceneFullscreenQuad(gl, quad.vao);
      });
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply the authored tone mapping curve.
    function applyToneMapping(inputTex, effect, targetFBO, w, h) {
      var prog = getProgram("toneMapping", SCENE_POST_TONEMAPPING_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_exposure"), sceneNumber(effect.exposure, 1.0));
      gl.uniform1i(sceneWaterUniformLocation(gl, prog.program, "u_toneMapMode"), scenePostToneMapMode(effect.mode));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_toneContrast"), sceneNumber(effect.contrast, 1.0));
      gl.uniform4fv(sceneWaterUniformLocation(gl, prog.program, "u_background"), effect.background || [0, 0, 0, -1]);
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply bloom: bright pass, horizontal blur, vertical blur, composite.
    // The bloom ping-pong buffers are allocated based on scaled scene dims
    // (not the pass dims, which flip to canvas dims on the last pass when
    // the composite writes directly to the screen).
    function applyBloom(inputTex, effect, targetFBO, passW, passH, scaledW, scaledH) {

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
      var radius = sceneNumber(effect.radius, 5.0);
      var intensity = sceneNumber(effect.intensity, 0.5);

      // 1. Bright pass: scene texture -> pingPong.a (bloom-res).
      beginPostPass(brightProg, bloomSource, pingPong.a.fbo, halfW, halfH);
      gl.uniform1f(sceneWaterUniformLocation(gl, brightProg.program, "u_threshold"), threshold);
      drawSceneFullscreenQuad(gl, quad.vao);

      // 2. Horizontal blur: pingPong.a -> pingPong.b.
      beginPostPass(blurProg, pingPong.a.colorTex, pingPong.b.fbo, halfW, halfH);
      gl.uniform2f(sceneWaterUniformLocation(gl, blurProg.program, "u_direction"), 1.0, 0.0);
      gl.uniform1f(sceneWaterUniformLocation(gl, blurProg.program, "u_radius"), radius);
      drawSceneFullscreenQuad(gl, quad.vao);

      // 3. Vertical blur: pingPong.b -> pingPong.a.
      beginPostPass(blurProg, pingPong.b.colorTex, pingPong.a.fbo, halfW, halfH);
      gl.uniform2f(sceneWaterUniformLocation(gl, blurProg.program, "u_direction"), 0.0, 1.0);
      gl.uniform1f(sceneWaterUniformLocation(gl, blurProg.program, "u_radius"), radius);
      drawSceneFullscreenQuad(gl, quad.vao);

      // 4. Composite: scene + bloom -> targetFBO (or screen on last pass).
      // Uses passW/passH which are scaled for intermediate, canvas for final.
      beginPostPass(compositeProg, inputTex, targetFBO, passW, passH);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, pingPong.a.colorTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, compositeProg.program, "u_bloomTexture"), 1);
      gl.uniform1f(sceneWaterUniformLocation(gl, compositeProg.program, "u_intensity"), intensity);
      drawSceneFullscreenQuad(gl, quad.vao);

      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply vignette darkening.
    function applyVignette(inputTex, effect, targetFBO, w, h) {
      var prog = getProgram("vignette", SCENE_POST_VIGNETTE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_intensity"), sceneNumber(effect.intensity, 1.0));
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply color grading.
    function applyColorGrade(inputTex, effect, targetFBO, w, h) {
      var prog = getProgram("colorGrade", SCENE_POST_COLORGRADE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_exposure"), sceneNumber(effect.exposure, 1.0));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_contrast"), sceneNumber(effect.contrast, 1.0));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_saturation"), sceneNumber(effect.saturation, 1.0));
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply FXAA edge anti-aliasing. Chain-end pass — no ping-pong FBOs, no
    // uniforms, single fullscreen draw (see SCENE_POST_FXAA_SOURCE).
    function applyFXAA(inputTex, effect, targetFBO, w, h) {
      var prog = getProgram("fxaa", SCENE_POST_FXAA_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function applySSAO(inputTex: WebGLTexture | null, effect, targetFBO, w, h, projection: Float32Array) {
      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("ssao", SCENE_POST_SSAO_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, sceneFBO.depthTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, prog.program, "u_depthTexture"), 1);
      gl.uniformMatrix4fv(sceneWaterUniformLocation(gl, prog.program, "u_projection"), false, projection);
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_bias"), Math.max(0, sceneNumber(effect.bias, 0.01)));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_radius"), sceneNumber(effect.radius, 4.0));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_intensity"), sceneNumber(effect.intensity, 0.55));
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function applyContactShadows(inputTex: any, effect: any, targetFBO: any, w: number, h: number, frame: any) {
      if (!sceneFBO || !sceneFBO.depthTex || !frame) return inputTex;
      var prog = getProgram("contactShadows", SCENE_POST_CONTACT_SHADOWS_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, sceneFBO.depthTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, prog.program, "u_depthTexture"), 1);
      gl.uniformMatrix4fv(sceneWaterUniformLocation(gl, prog.program, "u_projection"), false, frame.projection);
      var light = sceneContactShadowLight(effect, frame.lights, frame.view);
      gl.uniform3f(sceneWaterUniformLocation(gl, prog.program, "u_lightDirection"), light[0], light[1], light[2]);
      gl.uniform4fv(sceneWaterUniformLocation(gl, prog.program, "u_contactParams"), sceneContactShadowParams(effect));
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function applyDOF(inputTex, effect, targetFBO, w, h, camera) {

      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("dof", sceneWebGLPostfxDOFSource());
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, sceneFBO.depthTex);
      gl.uniform1i(sceneWaterUniformLocation(gl, prog.program, "u_depthTexture"), 1);
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_focusDistance"), sceneNumber(effect.focusDistance, 8.0));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_aperture"), sceneNumber(effect.aperture, 0.04));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_maxBlur"), sceneNumber(effect.maxBlur, 8.0));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_near"), Math.max(0.0001, sceneNumber(camera && camera.near, 0.05)));
      gl.uniform1f(sceneWaterUniformLocation(gl, prog.program, "u_far"), Math.max(0.1, sceneNumber(camera && camera.far, 128)));
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Simple blit — copy a texture to the screen without any processing.
    var blitProg = null;

    function blitToScreen(inputTex, w, h) {
      if (!blitProg) {
        blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
      }
      if (!scenePBRPassReady(gl, blitProg)) return;
      postPass(blitProg, inputTex, null, w, h);
    }

    return {
      preparePrograms: function(effects) {
        blitProg = scenePBRPreparePostPrograms(gl, effects, programs, customPostPrograms, customPostCompileFailed, blitProg);
      },
      // Prepare the offscreen FBO for the main scene render. Takes the canvas
      // backing-store dimensions and the postfx maxPixels cap from the bundle.
      // Returns { width, height, factor } — the scaled render target dims plus
      // the scale factor applied. Callers must use these dims for gl.viewport,
      // uniforms like u_viewportHeight, and the apply() call.
	      begin: function(canvasW, canvasH, maxPixels, selective = false, linearInput = true) {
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
            console.warn("[gosx] WebGL post processing degraded to an RGBA8 LDR intermediate: EXT_color_buffer_float is unavailable.");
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
	        return {
            framebuffer: sceneFBO.fbo, colorTexture: sceneFBO.colorTex, width: sw,
            height: sh,
            factor: factor,
            hdrSupported: sceneFBO.hdrSupported,
            colorFormat: sceneFBO.colorFormat,
          };
	      },

      releaseSpecular: function() { if (sceneFBO) sceneWebGLSpecularTarget(gl, sceneFBO, false); },
      prepareTemporal: function(effects: any[], projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any) {
        if (!canJitter) { if (temporal) temporal.reset(); temporalEnabled = false; return false; }
        if (!temporal) temporal = sceneWebGLPostfxTemporal(gl, quad);
        temporalEnabled = temporal.prepare(effects, { width: currentWidth, height: currentHeight }, projection, view, canJitter, lights);
        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
        return temporalEnabled;
      },
      resetTemporal: function() { if (temporal) { temporal.dispose(); temporal = null; } temporalEnabled = false; }, temporalMotion: function(bundle: any, helpers: any) { temporal.motion(bundle, helpers); },
      diagnostics: function() {
        var hdrSupported = Boolean(sceneFBO && sceneFBO.hdrSupported);
        return {
          linearSceneInput: currentLinearInput,
          hdrIntermediate: hdrSupported,
          intermediateFormat: sceneFBO ? sceneFBO.colorFormat : "unallocated",
          degraded: Boolean(sceneFBO && !hdrSupported),
          degradationReason: sceneFBO && !hdrSupported ? "missing-ext-color-buffer-float" : "",
        };
      },

      // Process the effect chain and output to the screen. Takes the scaled
      // dims (for intermediate FBO writes) and the canvas dims (for the final
      // blit to the default framebuffer).
      apply: function(effects, scaledW, scaledH, canvasW, canvasH, camera, projection: any, view: any, lights: any) {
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
            targetFBO = (currentTexture === sceneFBO.colorTex) ? auxFBO : sceneFBO;
            if (sceneWebGLPostReadsDepth(effect.kind)) {
              if (currentTexture === auxFBO.colorTex && (!scratchFBO || scratchFBO.width !== scaledW || scratchFBO.height !== scaledH)) {
                if (scratchFBO) disposeScenePostFBO(gl, scratchFBO);
                scratchFBO = createScenePostFBO(gl, scaledW, scaledH);
              }
              targetFBO = currentTexture === auxFBO.colorTex ? scratchFBO : auxFBO;
            }
          }

          // Intermediate passes run at scaled dims; the final pass targets
          // the default framebuffer at canvas dims.
          var passW = isLast ? canvasW : scaledW;
          var passH = isLast ? canvasH : scaledH;
          var inputTexture = currentTexture;
          var forcedPipelineState = "";
          var forcedDispatch = null;

          switch (effect.kind) {
            // @ts-ignore TS7005 -- the optional depth target is owned by the post processor; the pass bridge accepts its handle.
            case "atmosphere": currentTexture = atmospherePost.apply({input: currentTexture, effect, target: targetFBO, width: scaledW, height: scaledH, passWidth: passW, passHeight: passH, depth: sceneFBO.depthTex, context: atmosphereContext}); break;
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
              currentTexture = applySSAO(currentTexture, effect, targetFBO, passW, passH, projection);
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
        mipBloom.dispose(); atmospherePost.dispose(); sceneWebGLDepthFxDispose(depthFx);
        if (temporal) temporal.dispose();
        if (sceneFBO) {
          disposeScenePostFBO(gl, sceneFBO);
          sceneFBO = null;
        }
        if (auxFBO) {
          disposeScenePostFBO(gl, auxFBO);
          auxFBO = null;
        }
        if (scratchFBO) {
          disposeScenePostFBO(gl, scratchFBO);
          scratchFBO = null;
        }
        if (pingPong) {
          disposeScenePostFBO(gl, pingPong.a);
          disposeScenePostFBO(gl, pingPong.b);
          pingPong = null;
        }
        for (var key in programs) {
          if (programs[key]) {
            gl.deleteShader(programs[key].vertexShader);
            gl.deleteShader(programs[key].fragmentShader);
            gl.deleteProgram(programs[key].program);
          }
        }
        programs = {};
        // Custom post programs.
        for (var cpKey in customPostPrograms) {
          var cpProg = customPostPrograms[cpKey];
          if (cpProg) {
            gl.deleteShader(cpProg.vertexShader);
            gl.deleteShader(cpProg.fragmentShader);
            gl.deleteProgram(cpProg.program);
          }
        }
        customPostPrograms = {};
        customPostFailed = {};
        if (blitProg) {
          gl.deleteShader(blitProg.vertexShader);
          gl.deleteShader(blitProg.fragmentShader);
          gl.deleteProgram(blitProg.program);
          blitProg = null;
        }
        if (quad) {
          gl.deleteBuffer(quad.vbo);
          gl.deleteVertexArray(quad.vao);
        }
        currentWidth = 0;
        currentHeight = 0;
      },
    };
  }

  // --- Texture Management ---

  // Load and cache a WebGL2 texture from a URL. Returns a record
  // { texture, loaded, failed } that updates asynchronously.
  function scenePBRTextureLooksHDR(url) {
    var key = typeof url === "string" ? url.trim().toLowerCase() : "";
    return key.endsWith(".hdr") || key.indexOf(".hdr?") >= 0 || key.indexOf(".hdr#") >= 0;
  }

  // KTX2 block-texture path.
  //
  // 19a-scene-ktx2.ts publishes window.__gosx_scene3d_ktx2 and ships in the
  // lazily fetched glTF chunk, because only a model asset carries a .ktx2
  // texture. Resolve the reader at call time and fall back to the image path
  // when the chunk is absent.
  function scenePBRIsKTX2URL(url) {
    return typeof url === "string" && /\.ktx2(\?|#|$)/.test(url);
  }

  function scenePBRKTX2API() {
    return typeof window !== "undefined" && window.__gosx_scene3d_ktx2
      ? window.__gosx_scene3d_ktx2
      : null;
  }

  function scenePBRTextureLive(record) {
    return record && !record.disposed && !(record.generation && record.generation.disposed);
  }

  function scenePBRNotifyTextureSettled(record, key: string | undefined = undefined, error: any = undefined) {
    if (!scenePBRTextureLive(record)) return;
    if (key !== undefined) {
      record.failed = true;
      record.error = error && error.message || String(error);
      try { console.warn("[gosx] texture " + key + " failed: " + record.error); } catch (_error) {}
    }
    var generation = record.generation;
    if (generation && typeof generation.onResourceReady === "function") generation.onResourceReady();
  }

  // Loading a new placeholder and settling an image both happen while another
  // material may own the active unit. These uploads never change that unit;
  // restore its target binding even when upload fails.
  function scenePBRTextureUpload(gl: WebGL2RenderingContext, target: number, upload: () => void) {
    const binding = gl.getParameter(target === gl.TEXTURE_CUBE_MAP ? gl.TEXTURE_BINDING_CUBE_MAP : gl.TEXTURE_BINDING_2D);
    try {
      upload();
    } finally {
      gl.bindTexture(target, binding);
    }
  }

  // scenePBRUploadKTX2Texture fetches, decodes and uploads one KTX2 container
  // into an existing texture record.
  //
  // Every failure sets record.failed and warns. It never sets record.loaded
  // with the 1x1 white placeholder still bound, because a blank texture that
  // reports success hides the fault. Three failures reach here: a fetch that
  // does not return 200, a context without the compressed-format extension,
  // and a level whose byte length disagrees with its block arithmetic.
  // The signature is (context, url, record), the same shape the WebGPU
  // uploader uses, because both are published on the one gate global. The
  // texture object rides in record.texture.
  function scenePBRUploadKTX2Texture(gl, url, record) {
    var ktx2 = scenePBRKTX2API();
    if (!ktx2 || typeof ktx2.load !== "function" || typeof ktx2.uploadWebGL2 !== "function") {
      record.failed = true;
      return Promise.resolve(record);
    }
    return ktx2.load(url).then(function(image) {
      if (!scenePBRTextureLive(record)) {
        return record;
      }
      var target = image.faces === 6 ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
      scenePBRTextureUpload(gl, target, function() {
        ktx2.uploadWebGL2(gl, image, { texture: record.texture });
        // The decoder starts clamped; restore the material sampler and filters.
        var sampler = target === gl.TEXTURE_2D && record.descriptor || {};
        scenePBRTextureParameters(gl, image.levels.length > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR,
          sampler.wrapS, target, gl.LINEAR, sampler.wrapT);
      });
      if (scenePBRTextureLive(record)) {
        Object.assign(record, { width: image.width, height: image.height, faces: image.faces,
          levels: image.levels.length, vkFormat: image.vkFormat, target: target,
          keyValues: image.keyValues || {}, ktx2: true, loaded: true });
        scenePBRNotifyTextureSettled(record);
      }
      return record;
    }).catch(function(error) {
      scenePBRNotifyTextureSettled(record, url, error);
      return record;
    });
  }

  function scenePBRLinearHDRPixels(parsed) {
    var width = Math.max(1, Math.floor(sceneNumber(parsed && parsed.width, 1)));
    var height = Math.max(1, Math.floor(sceneNumber(parsed && parsed.height, 1)));
    var source = parsed && parsed.data;
    var pixels = new Float32Array(width * height * 4);
    for (var i = 0, j = 0; i < width * height; i++, j += 3) {
      var r = Math.max(0, sceneNumber(source && source[j], 0));
      var g = Math.max(0, sceneNumber(source && source[j + 1], 0));
      var b = Math.max(0, sceneNumber(source && source[j + 2], 0));
      pixels[i * 4] = r;
      pixels[i * 4 + 1] = g;
      pixels[i * 4 + 2] = b;
      pixels[i * 4 + 3] = 1;
    }
    return { width: width, height: height, pixels: pixels };
  }

  function scenePBRLoadHDRTexture(gl, key, texture, record) {
    if (typeof fetch !== "function" || typeof sceneParseRadianceHDR !== "function") {
      return false;
    }
    if (typeof gl.getExtension !== "function" || !gl.getExtension("OES_texture_float_linear")) {
      scenePBRNotifyTextureSettled(record, key, "this context cannot linearly filter half-float HDR textures");
      return true;
    }
    fetch(key)
      .then(function(response) {
        if (!response || response.ok === false) {
          throw new Error("failed to fetch HDR environment map");
        }
        return response.arrayBuffer();
      })
      .then(function(buffer) {
        if (!scenePBRTextureLive(record)) return;
        var parsed = sceneParseRadianceHDR(buffer);
        var linear = scenePBRLinearHDRPixels(parsed);
        scenePBRTextureUpload(gl, gl.TEXTURE_2D, function() {
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F || 0x881A, linear.width, linear.height, 0, gl.RGBA, gl.FLOAT, linear.pixels);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        });
        Object.assign(record, { loaded: true, width: linear.width, height: linear.height,
          hdr: true, colorSpace: "linear", format: "rgba16f" });
        scenePBRNotifyTextureSettled(record);
      })
      .catch(function(error) { scenePBRNotifyTextureSettled(record, key, error); });
    return true;
  }

  function scenePBRUploadImageTexture(gl, record, image) {
    if (!scenePBRTextureLive(record)) return;
    var srgb = record.descriptor.colorSpace === "srgb";
    try {
      scenePBRTextureUpload(gl, gl.TEXTURE_2D, function() {
        gl.bindTexture(gl.TEXTURE_2D, record.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? (gl.SRGB8_ALPHA8 || 0x8C43) : (gl.RGBA8 || 0x8058), gl.RGBA, gl.UNSIGNED_BYTE, image);
        // WebGL2 permits repeating and mipmapping NPOT images as well.
        if (typeof gl.generateMipmap === "function" && gl.LINEAR_MIPMAP_LINEAR !== undefined) {
          gl.generateMipmap(gl.TEXTURE_2D);
          record.levels = Math.floor(Math.log2(Math.max(1, image.width, image.height))) + 1;
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          // The extension is queried once per context; the cache key is an expando on gl.
          if (gl._gosxAniso === undefined) gl._gosxAniso = typeof gl.getExtension === "function" ? gl.getExtension("EXT_texture_filter_anisotropic") : null;
          var aniso = gl._gosxAniso;
          if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1));
        } else {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        }
      });
      Object.assign(record, { colorSpace: record.descriptor.colorSpace, format: srgb ? "srgb8-alpha8" : "rgba8",
        width: image.naturalWidth || image.width || 0, height: image.naturalHeight || image.height || 0, loaded: true });
    } catch (error) {
      scenePBRNotifyTextureSettled(record, record.src, error);
      return;
    }
    scenePBRNotifyTextureSettled(record);
  }

  function scenePBRTextureDescriptor(raw, url, fallbackRole, fallbackColorSpace) {
    var descriptor = raw && typeof raw === "object" ? raw : {}; const wrap = (value: any) => [33071, 33648, 10497].indexOf(value) >= 0 ? value : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071);
    return {
      uri: (typeof sceneTextAtlasURL === "function" ? sceneTextAtlasURL : String)(typeof descriptor.uri === "string" && descriptor.uri.trim() ? descriptor.uri.trim() : String(url || "").trim()),
      role: typeof descriptor.role === "string" ? descriptor.role.trim().toLowerCase() : String(fallbackRole || ""),
      colorSpace: typeof descriptor.colorSpace === "string" && descriptor.colorSpace.trim()
        ? descriptor.colorSpace.trim().toLowerCase()
        : String(fallbackColorSpace || "linear"),
      view: typeof descriptor.view === "string" && descriptor.view.trim() ? descriptor.view.trim().toLowerCase() : "2d",
      format: typeof descriptor.format === "string" ? descriptor.format.trim().toLowerCase() : "",
      mipLevels: Math.max(0, Math.floor(sceneNumber(descriptor.mipLevels, 0))),
      width: Math.max(0, Math.floor(sceneNumber(descriptor.width, 0))),
      height: Math.max(0, Math.floor(sceneNumber(descriptor.height, 0))),
      faces: Math.max(0, Math.floor(sceneNumber(descriptor.faces, 0))),
      wrapS: wrap(descriptor.wrapS),
      wrapT: wrap(descriptor.wrapT),
    };
  }

  function scenePBRTextureCacheKey(descriptor) {
    return [
      descriptor.uri,
      descriptor.role,
      descriptor.colorSpace,
      descriptor.view,
      descriptor.format,
      descriptor.width,
      descriptor.height,
      descriptor.faces,
      descriptor.mipLevels,
      descriptor.wrapS,
      descriptor.wrapT,
    ].join("\u0000");
  }

  function scenePBRStartTextureLoad(gl, record) {
    const key = record.src, target = record.target, texture = record.texture;
    if (scenePBRTextureLooksHDR(key) && scenePBRLoadHDRTexture(gl, key, texture, record)) return;
    if (scenePBRIsKTX2URL(key) && scenePBRKTX2API()) {
      scenePBRUploadKTX2Texture(gl, key, record);
      return;
    }
    if (target === gl.TEXTURE_CUBE_MAP) {
      Object.assign(record, { failed: true, error: "cube descriptors require a KTX2 upload path" });
    } else if (typeof Image === "function") {
      const image = new Image();
      record.image = image;
      image.onload = function() {
        if (record.image === image) scenePBRUploadImageTexture(gl, record, image);
      };
      image.onerror = function() {
        if (record.image !== image || !scenePBRTextureLive(record)) return;
        record.failed = true;
        scenePBRNotifyTextureSettled(record);
      };
      image.crossOrigin = "anonymous";
      image.src = key;
    }
  }

  function scenePBRLoadTexture(gl, url, cache, rawDescriptor, fallbackRole, fallbackColorSpace, retryFailed = false) {
    if (!cache) return null;
    const textureMap = cache;
    var descriptor = scenePBRTextureDescriptor(rawDescriptor, url, fallbackRole, fallbackColorSpace);
    const key = descriptor.uri;
    if (!key) {
      return null;
    }
    var cacheKey = scenePBRTextureCacheKey(descriptor);
    const cached = textureMap.get(cacheKey);
    if (cached) {
      if (retryFailed && cached.failed && scenePBRTextureLive(cached)) {
        cached.failed = false;
        cached.loaded = false;
        cached.error = undefined;
        scenePBRStartTextureLoad(gl, cached);
      }
      return cached;
    }

    const texture = gl.createTexture();
    var target = descriptor.view === "cube" ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
    const record = {
      texture: texture,
      src: key,
      descriptor: descriptor,
      target: target,
      loaded: false,
      levels: 1,
      failed: false,
      generation: textureMap._gosxGeneration || null,
      disposed: false,
    };
    textureMap.set(cacheKey, record);

    // Initialize without replacing any sampler belonging to a live material.
    scenePBRTextureUpload(gl, target, function() {
      gl.bindTexture(target, texture);
      var placeholder = new Uint8Array([255, 255, 255, 255]);
      if (target === gl.TEXTURE_CUBE_MAP) {
        for (var face = 0; face < 6; face++) {
          gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, placeholder);
        }
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, placeholder);
      }
      scenePBRTextureParameters(gl, gl.LINEAR, target === gl.TEXTURE_CUBE_MAP ? gl.CLAMP_TO_EDGE : descriptor.wrapS, target, gl.LINEAR, target === gl.TEXTURE_CUBE_MAP ? gl.CLAMP_TO_EDGE : descriptor.wrapT);
      if (target === gl.TEXTURE_CUBE_MAP && gl.TEXTURE_WRAP_R !== undefined) {
        gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      }
    });

    scenePBRStartTextureLoad(gl, record);
    return record;
  }

  // Bind a texture record to a specific sampler unit.
  function scenePBRBindTexture(gl, unit, texture, target) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target || gl.TEXTURE_2D, texture);
  }

  // --- Shader Program ---

  // Normal-incidence dielectric Fresnel for an authored material IOR:
  // F0 = ((ior-1)/(ior+1))^2. Total function — missing, null, invalid,
  // non-finite, negative and 0<ior<1 inputs fall back to the default ior
  // 1.5 (F0 0.04); the glTF explicit-zero compatibility mode maps to a
  // Fresnel of exactly 1. The (ior-1)/(ior+1) form stays stable for huge
  // finite inputs and the result always fits float32 for upload.
  function scenePBRDielectricF0(ior) {
    var value = typeof ior === "number"
      ? ior
      : (typeof ior === "string" && ior.trim() !== "" ? Number(ior) : NaN);
    if (!(Number.isFinite(value) && (value >= 1 || value === 0))) {
      value = 1.5;
    }
    if (value === 0) {
      return 1;
    }
    var t = (value - 1) / (value + 1);
    return t * t;
  }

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

  function scenePBRSpecularFactors(material) {
    var mat = material || {};
    var intensity = mat.specularIntensity;
    if (!(typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1)) {
      intensity = 1;
    }
    var color = mat.specularColor;
    var valid = Boolean(color) && typeof color.length === "number" && color.length === 3;
    if (valid) {
      for (var i = 0; i < 3; i++) {
        var component = color[i];
        if (!(typeof component === "number" && Number.isFinite(component) && component >= 0)) {
          valid = false;
          break;
        }
      }
    }
    if (!valid) {
      color = [1, 1, 1];
    }
    var iorF0 = scenePBRDielectricF0(mat.ior);
    return {
      f0: [
        Math.min(iorF0 * color[0], 1) * intensity,
        Math.min(iorF0 * color[1], 1) * intensity,
        Math.min(iorF0 * color[2], 1) * intensity,
      ],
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
  function scenePBRSpecularColorLogs(material) {
    var mat = material || {};
    var color = mat.specularColor;
    var valid = Boolean(color) && typeof color.length === "number" && color.length === 3;
    if (valid) {
      for (var i = 0; i < 3; i++) {
        var component = color[i];
        if (!(typeof component === "number" && Number.isFinite(component) && component >= 0)) {
          valid = false;
          break;
        }
      }
    }
    var iorF0 = scenePBRDielectricF0(mat.ior);
    var out = [0, 0, 0];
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
  function scenePBRHasEmissiveColor(material) {
    var color = material && material.emissiveColor;
    if (!(color && typeof color.length === "number" && color.length === 3)) {
      return false;
    }
    for (var i = 0; i < 3; i++) {
      var component = color[i];
      if (!(typeof component === "number" && Number.isFinite(component) && component >= 0)) {
        return false;
      }
    }
    return true;
  }

  // Effective emissive colour factor for upload; only meaningful when
  // scenePBRHasEmissiveColor(material) is true, but always returns a finite
  // triple so the uniform upload can never see NaN/undefined.
  function scenePBREmissiveColor(material) {
    var mat = material || {};
    return scenePBRHasEmissiveColor(mat) ? mat.emissiveColor : [0, 0, 0];
  }

  // Rim highlight tint. Off by default (rimStrength 0 in uploadMaterial, so
  // this colour is inert unless an author opts in). Contract matches
  // scenePBRSpecularFactors: a valid three-component finite non-negative
  // triple passes through, anything else falls back to white.
  function scenePBRRimColor(material) {
    var color = material && material.rimColor;
    var valid = Boolean(color) && typeof color.length === "number" && color.length === 3;
    if (valid) {
      for (var i = 0; i < 3; i++) {
        var component = color[i];
        if (!(typeof component === "number" && Number.isFinite(component) && component >= 0)) {
          valid = false;
          break;
        }
      }
    }
    return valid ? color : [1, 1, 1];
  }

  // Cache the base uniform locations shared between the static and skinned
  // PBR programs. Returns a uniforms object with per-light arrays populated.
  function scenePBRCacheBaseUniforms(gl, program) {

    var uniforms = Object.assign(scenePBRUniformLocations(gl, program, "viewMatrix projectionMatrix modelMatrix cameraPosition albedo roughness specularAA thicknessMap hasThicknessMap metalness clearcoat clearcoatRoughness clearcoatNormalScale sheen sheenColor sheenRoughness transmission volume attenuationColor transmissionScene transmissionCapture iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation dispersion pbrLobeMaps pbrLobeMapMask emissive emissiveColor hasEmissiveColor normalScale normalUVScale occlusionStrength rimColor rimPower rimStrength opacity unlit albedoMap normalMap roughnessMap metalnessMap occlusionMap emissiveMap hasAlbedoMap hasNormalMap hasRoughnessMap hasMetalnessMap hasOcclusionMap hasEmissiveMap lightCount lightModel ambientColor ambientIntensity skyColor skyIntensity groundColor groundIntensity envMap hasEnvMap envMapMaxLod iblIrradiance iblRadiance iblBRDFLUT hasIBL iblRadianceMaxLod envIntensity envRotation shadowMap0 lightSpaceMatrices0 shadowCascadeSplits0 shadowCascades0 hasShadow0 shadowBias0 shadowSoftness0 shadowLightIndex0 shadowMap1 lightSpaceMatrices1 shadowCascadeSplits1 shadowCascades1 hasShadow1 shadowBias1 shadowSoftness1 shadowLightIndex1 receiveShadow exposure toneMapMode outputLinear hasFog fogDensity fogColor"), {
      alphaCutoff: gl.getUniformLocation(program, "u_alphaCutoff"),
      cut: gl.getUniformLocation(program, "u_cut"),
      specularF0: gl.getUniformLocation(program, "u_specularF0"),
      specularF90: gl.getUniformLocation(program, "u_specularF90"),
      specularIntensityMap: gl.getUniformLocation(program, "u_specularIntensityMap"),
      hasSpecularIntensityMap: gl.getUniformLocation(program, "u_hasSpecularIntensityMap"),
      specularColorMap: gl.getUniformLocation(program, "u_specularColorMap"),
      hasSpecularColorMap: gl.getUniformLocation(program, "u_hasSpecularColorMap"),
      specularColorLog: gl.getUniformLocation(program, "u_specularColorLog"),
      lightTypes: [],lightPositions: [],lightDirections: [],lightColors: [],lightIntensities: [],lightRanges: [],lightDecays: [],lightAngles: [],lightPenumbras: [],lightGroundColors: []});

    for (const name of "lightTypes lightPositions lightDirections lightColors lightIntensities lightRanges lightDecays lightAngles lightPenumbras lightGroundColors".split(" ")) {
      for (let i = 0; i < 8; i++) uniforms[name].push(gl.getUniformLocation(program, "u_" + name + "[" + i + "]"));
    }

    return uniforms;
  }

  function scenePBRCustomUniformName(name) {
    const value = typeof name === "string" ? name.trim() : "";
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : "";
  }

  function scenePBRCustomUniformDeclaration(name, value) {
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

  function scenePBRCustomUniformDeclarations(uniforms) {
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

  function scenePBRCustomHookSource(source, functionName, signature) {
    const body = typeof source === "string" ? source.trim() : "";
    if (!body) {
      return "";
    }
    if (body.indexOf(functionName) >= 0) {
      return body;
    }
    return "void " + functionName + signature + " {\n" + body + "\n}";
  }

  function scenePBRBuildCustomVertexSource(material) {
    const uniforms = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const custom = scenePBRCustomHookSource(
      material && material.customVertex,
      "gosxApplyCustomVertex",
      "(inout vec3 position, inout vec3 normal, inout vec2 uv)",
    );
    if (!uniforms && !custom) {
      return SCENE_PBR_VERTEX_SOURCE;
    }
    const hook = custom || "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}";
    return SCENE_PBR_VERTEX_SOURCE.replace(
      "void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) {}",
      [uniforms, hook].filter(Boolean).join("\n\n"),
    );
  }

  function scenePBRBuildCustomFragmentSource(material) {
    const uniforms = scenePBRCustomUniformDeclarations(material && material.customUniforms);
    const custom = scenePBRCustomHookSource(
      material && material.customFragment,
      "gosxApplyCustomFragment",
      "(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv)",
    );
    if (!uniforms && !custom) {
      return SCENE_PBR_FRAGMENT_SOURCE;
    }
    const hook = custom || "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}";
    const replacement = [uniforms, hook].filter(Boolean).join("\n\n");
    return SCENE_PBR_FRAGMENT_SOURCE.replace(
      "void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv) {}",
      replacement,
    );
  }

  function scenePBRCustomUniformLocations(gl, program, values) {
    const out = {};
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

  function scenePBRHasCustomHooks(material) {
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

  // @ts-ignore TS7006 -- this runtime source ships as JavaScript.
  function sceneCachedGLParameter(gl, pname) {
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

  // @ts-ignore TS7006 -- this runtime source ships as JavaScript.
  function sceneInvalidateGLConstantCache(gl) {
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

  // @ts-ignore TS7006 -- this runtime source ships as JavaScript.
  function sceneRigidBatchKey(obj, visible) {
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

  function scenePBRHDRIBLTextureMinimum(detail) { return detail ? 17 : 16; }
  function scenePBRHDRIBLAvailable(gl, detail = false) {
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

  function scenePBRFragmentSourceForContext(gl, source) {
    const raw = String(source || SCENE_PBR_FRAGMENT_SOURCE);
    const hasDetail = raw.includes("u_detailAtlas");
    const hasLobes = raw.includes("#define GOSX_PBR_LOBE_MAPS 1");
    const hdrOK = scenePBRHDRIBLAvailable(gl, hasDetail) && (!hasLobes || scenePBRMaxTextureUnits(gl) >= scenePBRHDRIBLTextureMinimumWithLobes(hasDetail, true));
    return raw.replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL " + (hdrOK ? "1" : "0"));
  }

  // Compile PBR vertex + fragment shaders and return a program object with
  // cached uniform locations. Returns null on compile/link failure so the
  // caller can fall back to the legacy renderer.
  function createScenePBRProgram(gl, detail = false, variant: any = null, lobeMaps = false) {
    const warmed = detail || variant || lobeMaps ? null : scenePBRTakeInitialProgram(gl, "base");
    if (warmed === false) return null;
    if (warmed) {
      return scenePBRFinalizeBaseProgram(gl, warmed);
    }
    const fragSrc = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE;
    const compiled = scenePBRBuildProgram(gl, variant ? variant.vertex(SCENE_PBR_VERTEX_SOURCE) : SCENE_PBR_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(fragSrc, lobeMaps) : fragSrc), "PBR shader");
    if (!compiled) return null;
    const { program, vertexShader, fragmentShader } = compiled;

    return scenePBRFinalizeBaseProgram(gl, {
      program: program,
      vertexShader: vertexShader,
      fragmentShader: fragmentShader,
    });
  }

  function scenePBRFinalizeBaseProgram(gl, linked) {
    return scenePBRDeferredProgramInfo(gl, linked.program, function() {
      // Cache locations only after KHR_parallel_shader_compile reports the
      // program complete. Location queries are allowed to synchronize an
      // unfinished link just like LINK_STATUS, so moving only the status check
      // would merely move the cold-frame stall.
      const attributes = scenePBRAttributeLocations(gl, linked.program, "position normal uv tangent");

      // Cache uniform locations.
      const uniforms = scenePBRCacheBaseUniforms(gl, linked.program);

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

  function sceneSelenaMaterialLayout(material) {
    var layout = material && material.shaderLayout;
    if (!layout || typeof layout !== "object") return null;
    if (!layout.uniformBlock || typeof layout.uniformBlock !== "object") return null;
    if (!Array.isArray(layout.uniformBlock.fields)) return null;
    return layout;
  }

  function sceneSelenaIsMaterial(material) {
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

  function sceneSelenaFloatCount(type) {
    switch (String(type || "")) {
    case "float": return 1;
    case "vec2": return 2;
    case "vec3": return 3;
    case "vec4": return 4;
    case "mat3": return 9;
    case "mat4": return 16;
    default: return 1;
    }
  }
/* @ts-expect-error TS2393 -- webgpu.ts carries an identical copy of this helper; each renderer backend chunk loads on its own, so this file must not depend on the other for a small pure function */
  function sceneSelenaAttributeComponents(type) {
    switch (String(type || "")) {
    case "vec2": return 2;
    case "vec3": return 3;
    case "vec4": return 4;
    // float scalars bind one component. Unknown declared types are invalid
    // descriptor metadata: report 0 so program creation fails closed instead
    // of silently widening a scalar stream to a vec3 fetch.
    case "float": return 1;
    default: return 0;
    }
  }

  function sceneSelenaUniformDefault(layout, name) {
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
  function sceneSelenaUploadScalar(value) {
    if (Array.isArray(value) || (value && typeof value.length === "number")) {
      return sceneNumber(value[0], 0);
    }
    return sceneNumber(value, 0);
  }

  function sceneSelenaUploadUniform(gl, loc, type, value, count = 0) {
    // An array field (count > 1, e.g. the `lights` engine input) uploads every
    // element from one flat value: count times the type's components.
    if (count > 1) {
      var size = sceneSelenaFloatCount(type), flat = value && typeof value.length === "number" ? value : [];
      var data = flat instanceof Float32Array && flat.length >= size * count ? flat.subarray(0, size * count) : Float32Array.from({ length: size * count }, (_, k) => sceneNumber(flat[k], 0));
      if (size === 4) gl.uniform4fv(loc, data); else if (size === 3) gl.uniform3fv(loc, data); else if (size === 2) gl.uniform2fv(loc, data); else gl.uniform1fv(loc, data);
      return;
    }
    switch (String(type || "")) {
    case "mat4":
      gl.uniformMatrix4fv(loc, false, value);
      break;
    case "mat3":
      gl.uniformMatrix3fv(loc, false, value);
      break;
    case "vec4":
      gl.uniform4f(loc, sceneNumber(value && value[0], 0), sceneNumber(value && value[1], 0), sceneNumber(value && value[2], 0), sceneNumber(value && value[3], 0));
      break;
    case "vec3":
      gl.uniform3f(loc, sceneNumber(value && value[0], 0), sceneNumber(value && value[1], 0), sceneNumber(value && value[2], 0));
      break;
    case "vec2":
      gl.uniform2f(loc, sceneNumber(value && value[0], 0), sceneNumber(value && value[1], 0));
      break;
    default:
      gl.uniform1f(loc, sceneSelenaUploadScalar(value));
      break;
    }
  }

  // Degraded resolver used only when a post processor is built without the
  // renderer's resolver injected. It applies author values and compiled
  // layout defaults, but it CANNOT supply live reserved uniforms such as
  // time, because the per-frame clock lives in the renderer closure.
  function selenaPostFallbackUniformValue(material, layout, field) {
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

  function sceneSelenaTextureURL(material, texture, index) {
    var name = texture && texture.name;
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && name && typeof values[name] === "string" && values[name].trim()) {
      return values[name].trim().startsWith("gosx:") ? "" : values[name].trim();
    }
    if (material && name && typeof material[name] === "string" && material[name].trim()) {
      return material[name].trim();
    }
    if (index === 0 && material && typeof material.texture === "string" && material.texture.trim()) {
      return material.texture.trim();
    }
    return "";
  }

  function sceneSelenaTextureDescriptors(layout) {
    return layout && Array.isArray(layout.textures) ? layout.textures : [];
  }

  function sceneSelenaUniformLocations(gl, program, layout) {
    var fields = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)
      ? layout.uniformBlock.fields
      : [];
    var uniforms = {};
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || typeof field.name !== "string") continue;
      uniforms[field.name] = gl.getUniformLocation(program, field.name);
    }
    return uniforms;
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
  function scenePBRSelenaSkinAugmentVertex(source) {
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
  function sceneSelenaDiscardProgram(gl, info) {
    if (!info) return;
    if (info.program) gl.deleteProgram(info.program);
    if (info.vertexShader) gl.deleteShader(info.vertexShader);
    if (info.fragmentShader) gl.deleteShader(info.fragmentShader);
  }

  function createSceneSelenaProgram(gl, material, skinned, selective = false) {
    var layout = sceneSelenaMaterialLayout(material);
    if (!layout || (layout.requires && layout.requires.glVertexTextureUnits > sceneCachedGLParameter(gl, gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS))) return null; // device has too few vertex texture units
    var vertexSource = sceneWebGLNormalizeCustomShaderSource(material.customVertex);
    var fragmentSource = sceneWebGLNormalizeCustomShaderSource(selective ? material.specularFragmentGLSL : material.customFragment);
    var skinInfo = null;
    if (skinned) {
      skinInfo = scenePBRSelenaSkinAugmentVertex(vertexSource);
      if (!skinInfo) return null;
      vertexSource = skinInfo.source;
    }
    return scenePBRCreateShaderProgram(gl, vertexSource, fragmentSource, skinned ? "Selena shader (skinned)" : "Selena shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var attrs = {};
      var layoutAttrs = Array.isArray(layout.attributes) ? layout.attributes : [];
      var result = {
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
      var seenCustomLocations = {};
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
        var size = sceneSelenaAttributeComponents(attr.type);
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
      /* @ts-expect-error TS2551 -- skinUniforms is added to the program record only when skinned */ if (skinned) {
        result.skinUniforms = {
          modelMatrix: gl.getUniformLocation(program, "u_modelMatrix"),
          jointMatrices: gl.getUniformLocation(program, "u_jointMatrices[0]"),
          jointTexture: gl.getUniformLocation(program, "u_jointTexture"),
          jointTexCount: gl.getUniformLocation(program, "u_jointTexCount"),
          hasSkin: gl.getUniformLocation(program, "u_hasSkin"),
        /* @ts-expect-error TS2551 -- skinAttributes is added to the program record only when skinned */ };
        result.skinAttributes = {
          ...scenePBRProgramLocations(gl, program, "joints weights", true),
        };
      }
      return result;
    });
  }

  function createScenePBRCustomProgram(gl, material) {
    const vertexSource = scenePBRBuildCustomVertexSource(material);
    const fragmentSource = scenePBRFragmentSourceForContext(gl, scenePBRBuildCustomFragmentSource(material));
    return scenePBRCreateProgramInfo(gl, vertexSource, fragmentSource, "Custom PBR shader", function(program: any) {
      const attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent");
      const uniforms = scenePBRCacheBaseUniforms(gl, program);
      uniforms.customUniforms = scenePBRCustomUniformLocations(gl, program, material && material.customUniforms);
      return {
        attributes: attributes,
        uniforms: uniforms,
      };
    });
  }

  // Compile the skinned PBR vertex shader with the same PBR fragment shader.
  // Returns a program object with cached attribute/uniform locations including
  // the joint matrix array and skin flag, or null on failure.
  function createScenePBRSkinnedProgram(gl, detail = false, variant: any = null) {
    return scenePBRCreateProgramInfo(gl, variant ? variant.vertex(SCENE_PBR_SKINNED_VERTEX_SOURCE) : SCENE_PBR_SKINNED_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : variant ? variant.fragment(SCENE_PBR_FRAGMENT_SOURCE) : SCENE_PBR_FRAGMENT_SOURCE), "Skinned PBR shader", function(program: any) {

      // Cache attribute locations.
      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights");

      // Cache uniform locations — base set plus skinning extras. The joint
      // matrix array is uploaded from its first slot in one call per skinned
      // draw; caching 64 individual locations made every fighter pay 64
      // lookups at compile time and 64 uniform uploads per frame.
      var uniforms = scenePBRCacheBaseUniforms(gl, program);
      uniforms.modelMatrix = gl.getUniformLocation(program, "u_modelMatrix");
      uniforms.hasSkin = gl.getUniformLocation(program, "u_hasSkin");
      uniforms.jointMatrices = gl.getUniformLocation(program, "u_jointMatrices[0]");
      uniforms.jointTexture = gl.getUniformLocation(program, "u_jointTexture");
      uniforms.jointTexCount = gl.getUniformLocation(program, "u_jointTexCount");

      return {
        attributes: attributes,
        uniforms: uniforms,
      };
    });
  }

  // Compile the points vertex + fragment shaders and return a program object
  // with cached attribute/uniform locations, or null on failure.
  function createScenePointsProgram(gl) {
    return scenePBRCreateShaderProgram(gl, SCENE_POINTS_VERTEX_SOURCE, SCENE_POINTS_FRAGMENT_SOURCE, "Points shader", function(program: any, vertexShader: any, fragmentShader: any) {
      return scenePointsProgramInfo(gl, program, vertexShader, fragmentShader);
    });
  }

  function scenePointsProgramInfo(gl: WebGL2RenderingContext, program: WebGLProgram, vertexShader: WebGLShader, fragmentShader: WebGLShader) {

    var attributes = {
      ...scenePBRProgramLocations(gl, program, "position size color", true),
    };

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
  function createScenePBRInstancedProgram(gl, crowd = false, detail = false, lobeMaps = false) {
    var warmed = crowd && !detail && !lobeMaps ? scenePBRTakeInitialProgram(gl, "crowd") : null;
    if (warmed === false) return null;
    if (warmed) {
      return scenePBRFinalizeInstancedProgram(gl, warmed, true);
    }
    const fragSrc = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    return scenePBRCreateShaderProgram(gl, crowd ? SCENE_PBR_CROWD_VERTEX_SOURCE : SCENE_PBR_INSTANCED_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(fragSrc, lobeMaps) : fragSrc), "Instanced PBR shader", function(program: any, vertexShader: any, fragmentShader: any) {
      return scenePBRFinalizeInstancedProgram(gl, {
        program: program,
        vertexShader: vertexShader,
        fragmentShader: fragmentShader,
      }, crowd);
    });
  }

  function scenePBRFinalizeInstancedProgram(gl, linked, crowd) {

    var attributes = {
      ...scenePBRProgramLocations(gl, linked.program, "position normal uv tangent instanceMatrix", true),
      joints: crowd ? gl.getAttribLocation(linked.program, "a_joints") : -1,
      weights: crowd ? gl.getAttribLocation(linked.program, "a_weights") : -1,
      pose: crowd ? gl.getAttribLocation(linked.program, "a_pose") : -1,
      instanceColor: gl.getAttribLocation(linked.program, "a_instanceColor"),
    };

    var uniforms = scenePBRCacheBaseUniforms(gl, linked.program);
    uniforms.crowdAtlas = crowd ? gl.getUniformLocation(linked.program, "u_crowdAtlas") : null;
    uniforms.crowdParent = crowd ? gl.getUniformLocation(linked.program, "u_crowdParent") : null;
    uniforms.crowdCut = crowd ? gl.getUniformLocation(linked.program, "u_crowdCut") : null;
    uniforms.hasInstanceColor = gl.getUniformLocation(linked.program, "u_hasInstanceColor");

    return {
      program: linked.program,
      vertexShader: linked.vertexShader,
      fragmentShader: linked.fragmentShader,
      attributes: attributes,
      uniforms: uniforms,
    };
  }

  // Crowd-motion shaders join the shared parallel queue on first use.
  // @ts-ignore TS7006 -- this file is also parsed as JavaScript by the raw-source Scene3D tests.
  function createScenePBRCrowdMotionProgram(gl, detail = false, lobeMaps = false) {
    const fragSrc = detail ? sceneWebGLDetailFragment(SCENE_PBR_FRAGMENT_SOURCE, true) : SCENE_PBR_FRAGMENT_SOURCE;
    return scenePBRCreateProgramInfo(gl, SCENE_PBR_CROWD_MOTION_VERTEX_SOURCE, scenePBRFragmentSourceForContext(gl, typeof sceneWebGLPBRLobeFragment === "function" ? sceneWebGLPBRLobeFragment(fragSrc, lobeMaps) : fragSrc), "Crowd motion PBR shader", function(program: any) {

      var attributes = scenePBRAttributeLocations(gl, program, "position normal uv tangent joints weights motionPrevPos motionPrevRot motionPrevScale tPrev motionNextPos motionNextRot motionNextScale tNext animState instanceColor");
      var uniforms = scenePBRCacheBaseUniforms(gl, program);
      uniforms.hasInstanceColor = gl.getUniformLocation(program, "u_hasInstanceColor");
      uniforms.crowdAtlas = gl.getUniformLocation(program, "u_crowdAtlas");
      uniforms.crowdClipTable = gl.getUniformLocation(program, "u_crowdClipTable");
      uniforms.now = gl.getUniformLocation(program, "u_now");
      uniforms.motionExtrapolationSeconds = gl.getUniformLocation(program, "u_motionExtrapolationSeconds");
      uniforms.crowdParent = gl.getUniformLocation(program, "u_crowdParent");
      uniforms.crowdCut = gl.getUniformLocation(program, "u_crowdCut");
      return {
        attributes: attributes,
        uniforms: uniforms,
      };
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
  function sceneUploadJointPalette(gl, locs, matrices, jointCount) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (!locs.jointTexture || !locs.jointTexCount) return false;
    if (jointCount > SCENE_MAX_SKIN_JOINTS) {
      if (!jointPalette || !jointPalette.warned) {
        jointPalette = jointPalette || { texture: null, width: 0, unit: 0, warned: false };
        sceneJointPalettes.set(gl, jointPalette);
        jointPalette.warned = true;
        console.warn("[gosx] skin has " + jointCount + " joints; the WebGL2 backend supports at most " + SCENE_MAX_SKIN_JOINTS + ". Extra joints are ignored.");
      }
      jointCount = SCENE_MAX_SKIN_JOINTS;
    }
    var width = jointCount * 4;
    if (!jointPalette) { jointPalette = { texture: null, width: 0, unit: 0, warned: false }; sceneJointPalettes.set(gl, jointPalette); }
    var unit = Math.floor(sceneNumber(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), 0)) - 1;
    var fragmentUnits = Math.floor(sceneNumber(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), 0));
    if (unit < fragmentUnits || unit < 1 || width > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return false;
    var previousActive = gl.getParameter(gl.ACTIVE_TEXTURE);
    var previousFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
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

  function sceneDisposeJointPalette(gl) {
    var jointPalette = sceneJointPalettes.get(gl);
    if (jointPalette && jointPalette.texture) gl.deleteTexture(jointPalette.texture);
    sceneJointPalettes.delete(gl);
  }

  // locs carries the program's cached skin uniform locations:
  // jointMatrices (array), jointTexture and jointTexCount.
  function sceneUploadSkinJoints(gl, locs, skin) {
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

  function scenePBRAttributeLocations(gl: any, program: any, names: string) {
    const locations: any = {};
    for (const name of names.split(" ")) locations[name] = gl.getAttribLocation(program, "a_" + name);
    return locations;
  }

  function scenePBRUniformLocations(gl: any, program: any, specs: string) {
    const locations: any = {};
    for (const key of specs.split(" ")) {
      locations[key] = gl.getUniformLocation(program, "u_" + key);
    }
    return locations;
  }

  function scenePBRSubmitInitialProgram(gl, vertexSource, fragmentSource, label) {
    let vertexShader = null;
    let fragmentShader = null;
    let program = null;
    try {
      vertexShader = gl.createShader(gl.VERTEX_SHADER);
      fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
      if (!vertexShader || !fragmentShader) throw new Error("shader allocation failed");
      gl.shaderSource(vertexShader, vertexSource);
      gl.shaderSource(fragmentShader, fragmentSource);
      gl.compileShader(vertexShader);
      gl.compileShader(fragmentShader);
      program = gl.createProgram();
      if (!program) throw new Error("program allocation failed");
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      return { program, vertexShader, fragmentShader, label, disposed: false };
    } catch (_error) {
      if (program) gl.deleteProgram(program);
      if (vertexShader) gl.deleteShader(vertexShader);
      if (fragmentShader) gl.deleteShader(fragmentShader);
      return null;
    }
  }

  function scenePBRDisposeInitialProgram(gl, record) {
    if (!record || record.disposed) return;
    record.disposed = true;
    try { gl.deleteProgram(record.program); } catch (_error) {}
    try { gl.deleteShader(record.vertexShader); } catch (_error) {}
    try { gl.deleteShader(record.fragmentShader); } catch (_error) {}
  }

  function scenePBRValidateInitialProgram(gl, record) {
    if (!record || record.disposed) return false;
    try {
      if (gl.getProgramParameter(record.program, gl.LINK_STATUS)) return true;
      const vertexOK = gl.getShaderParameter(record.vertexShader, gl.COMPILE_STATUS);
      const fragmentOK = gl.getShaderParameter(record.fragmentShader, gl.COMPILE_STATUS);
      console.warn("[gosx] " + record.label + " program link failed:", gl.getProgramInfoLog(record.program));
      if (!vertexOK) console.warn("[gosx] PBR vertex shader compile failed:", gl.getShaderInfoLog(record.vertexShader));
      if (!fragmentOK) console.warn("[gosx] PBR fragment shader compile failed:", gl.getShaderInfoLog(record.fragmentShader));
    } catch (_error) {
      // Context loss and driver exceptions are handled like a failed link. The
      // established synchronous factory will retry on a current context.
    }
    scenePBRDisposeInitialProgram(gl, record);
    return false;
  }

  function scenePBRInitialOwnerCurrent(gl, state) {
    try { return state.isCurrent() && !(typeof gl.isContextLost === "function" && gl.isContextLost()); }
    catch (_error) { return false; }
  }

  function scenePBRTakeInitialProgram(gl, key) {
    const state = scenePBRInitialPrograms.get(gl);
    if (!state || state.status !== "ready" || !state[key]) return null;
    if (!scenePBRInitialOwnerCurrent(gl, state)) {
      discardScenePBRInitialPrograms(gl, state);
      return false;
    }
    const record = state[key];
    state[key] = null;
    if (!state.base && !state.crowd) scenePBRInitialPrograms.delete(gl);
    return record;
  }

  function scenePBRInitialProgramOwner(gl) {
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

  function scenePBRClearInitialPoll(state) {
    if (!state) return;
    if (state.frame != null) state.frame.cancel();
    if (state.timer != null && typeof clearTimeout === "function") {
      clearTimeout(state.timer);
    }
    state.frame = null;
    state.timer = null;
  }

  function scenePBRFinishInitialPrograms(gl, state, value) {
    if (!state || state.settled) return;
    state.settled = true;
    scenePBRClearInitialPoll(state);
    if (!value) {
      if (scenePBRInitialPrograms.get(gl) === state) scenePBRInitialPrograms.delete(gl);
      scenePBRDisposeInitialProgram(gl, state.base);
      scenePBRDisposeInitialProgram(gl, state.crowd);
      state.base = null;
      state.crowd = null;
    }
    state.resolve(value ? state : null);
  }

  function discardScenePBRInitialPrograms(gl, expectedOwner) {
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
    scenePBRDisposeInitialProgram(gl, state.base);
    scenePBRDisposeInitialProgram(gl, state.crowd);
    state.base = null;
    state.crowd = null;
  }

  function scenePBRDisposeInitialOwner(gl, owner) {
    if (!owner) return;
    discardScenePBRInitialPrograms(gl, owner);
    const records = Array.isArray(owner.records) ? owner.records : [];
    for (const record of records) scenePBRDisposeInitialProgram(gl, record);
    owner.records = [];
  }

  function prepareScenePBRInitialPrograms(gl, options: any) {
    let extension = null;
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
    /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ // settles and releases both pending and completed-but-unconsumed records.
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
      const state = {
        status: "pending",
        base,
        crowd,
        isCurrent,
        frame: null,
        timer: null,
        settled: false,
        resolve,
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ };
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ state.records = records;
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ base.initialProgramOwner = state;
      if (crowd) crowd.initialProgramOwner = state;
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
            if (!gl.getProgramParameter(record.program, extension.COMPLETION_STATUS_KHR)) {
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
      JSON.stringify(scenePBRCustomUniformDeclarations(material.customUniforms)));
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
    if (!sceneTransmissionSettings(frameMeta, mount).screen || !sceneTransmissionPresent(bundle)) return bundle;
    return Object.assign({}, bundle, { postEffects: sceneTransmissionEffects(bundle.postEffects || [], bundle.environment) });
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
        hooks.postProcessor = createScenePostProcessor(gl, hooks.resolveUniform);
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
          const name = effect.name || "custom";
          const vertex = typeof effect.vertexGLSL === "string" ? effect.vertexGLSL.trim() : "";
          const fragment = typeof effect.fragmentGLSL === "string" ? effect.fragmentGLSL.trim() : "";
          const cacheKey = name + "\x00" + vertex + "\x00" + fragment;
          if (!(cacheKey in customPostPrograms) && vertex && fragment) {
            if (!(customPostPrograms[cacheKey] = createSceneCustomPostProgram(gl, vertex, fragment))) reportFailure(cacheKey);
          }
          break;
        }
      }
    }
    if (effects && effects.length && !blitProg) blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
    return blitProg;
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

  function scenePBRProgramReady(gl: WebGL2RenderingContext, program: WebGLProgram) {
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
    if (record.status === "pending") record.initialize.push(initialize);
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
        record.status = !lost && gl.getProgramParameter(record.program, gl.LINK_STATUS) ? "ready" : "failed"; if (record.status === "failed") state.failed++;
        if (record.status === "ready") {
          for (const initialize of record.initialize) initialize();
        } else {
          if (!lost) console.warn("[gosx] " + record.label + " program link failed:", gl.getProgramInfoLog(record.program));
          gl.deleteProgram(record.program);
          gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
        }
      } catch (_error) {
        record.status = "failed";
        gl.deleteProgram(record.program);
        gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
      }
      record.initialize = [];
      state.pending.delete(record);
    }
    if (state.pending.size) scenePBRScheduleProgramPoll(gl, state);
    // Static scenes need a new render too; polling does not depend on animation.
    if (!state.pending.size && gl.canvas && typeof gl.canvas.dispatchEvent === "function" && typeof Event === "function") {
      gl.canvas.dispatchEvent(new Event("gosx:scene3d:program-ready", { bubbles: true }));
    }
  }

  function scenePBRScheduleProgramPoll(gl: WebGL2RenderingContext, state: any) {
    if (state.frame || state.disposed) return;
    state.frame = scenePBRRequestFrame(function() { scenePBRPollPrograms(gl, state); });
    if (!state.frame && typeof setTimeout === "function") {
      const timer = setTimeout(function() { scenePBRPollPrograms(gl, state); }, 16);
      state.frame = { cancel: function() { clearTimeout(timer); } };
    }
  }

  function scenePBRDisposeProgramQueue(gl: WebGL2RenderingContext) {
    const state = scenePBRCompileContexts.get(gl);
    if (!state) return;
    state.disposed = true;
    if (state.frame) state.frame.cancel();
    for (const record of state.pending) {
      record.status = "failed";
      record.initialize = [];
      gl.deleteProgram(record.program);
      gl.deleteShader(record.vertexShader); gl.deleteShader(record.fragmentShader);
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
    const vertexShader = scenePBRCompileShader(gl, gl.VERTEX_SHADER, vertexSource);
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
      const info = initialize(compiled.program, compiled);
      return info ? Object.assign({}, compiled, info) : null;
    }
    return scenePBRDeferredProgramInfo(gl, compiled.program, finishProgram, compiled);
  }

  function scenePBRCompileShader(gl: WebGL2RenderingContext, type: number, source: string) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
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
  function scenePBRLinkProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader, fragmentShader: WebGLShader, label: string) {
    var program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    const queue = scenePBRCompileContext(gl); queue.total++; // shaderPrograms() counts every link
    if (queue.extension) {
      const record = { program, vertexShader, fragmentShader, label, status: "pending", initialize: [] as Array<() => void> };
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
  function scenePBRLightsHash(lights, environment) {
    var h = 2166136261;
    var lightArray = Array.isArray(lights) ? lights : [];
    var count = Math.min(lightArray.length, 8);
    h = Math.imul((h ^ count) >>> 0, 16777619) >>> 0;
    for (var i = 0; i < count; i++) {
      var l = lightArray[i];
      var sub = (l && typeof l._lightHash === "number") ? l._lightHash : hashLightContent(l);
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
  function scenePBRCachedLightColor(cache, color, fallback) {
    var cached = typeof color === "string" && cache[color];
    if (cached) return cached;
    var result = sceneColorRGBA(color, fallback);
    if (typeof color === "string") cache[color] = result;
    return result;
  }

  // Environment.LightModel "physical": light and environment colours decode from sRGB to linear.
  function scenePBRLightColor(cache, color, fallback, physical) { var c = scenePBRCachedLightColor(cache, color, fallback); var lin = function(v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return physical ? [lin(c[0]), lin(c[1]), lin(c[2]), c[3]] : c; }
  function scenePBRUploadLightModel(gl, uniforms, environment) { const physical = String((environment && environment.lightModel) || "").trim().toLowerCase() === "physical"; if (uniforms.lightModel) gl.uniform1i(uniforms.lightModel, physical ? 1 : 0); return physical; }

  function scenePBRUploadLights(gl, uniforms, lights, environment, precomputedHash) {

    const contentHash = (typeof precomputedHash === "number")
      ? precomputedHash
      : scenePBRLightsHash(lights, environment);
    if (uniforms._lastLightsHash === contentHash) {
      return;
    }
    uniforms._lastLightsHash = contentHash;

    const lightArray = Array.isArray(lights) ? lights : [];
    const count = Math.min(lightArray.length, 8);

    // Per-call color cache: eliminates redundant sceneColorRGBA regex parsing
    // when multiple lights share the same color string within a single frame.
    var colorCache = {};

    gl.uniform1i(uniforms.lightCount, count); const physical = scenePBRUploadLightModel(gl, uniforms, environment);

    for (var i = 0; i < count; i++) {
      const light = lightArray[i];
      const kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "";

      var lightType = 2; // default: point
      if (kind === "ambient") {
        lightType = 0;
      } else if (kind === "directional") {
        lightType = 1;
      } else if (kind === "spot") {
        lightType = 3;
      } else if (kind === "hemisphere") {
        lightType = 4;
      } else if (kind === "rect-area") {
        lightType = 2;
      } else if (kind === "light-probe") {
        lightType = 0;
      }

      gl.uniform1i(uniforms.lightTypes[i], lightType);
      gl.uniform3f(
        uniforms.lightPositions[i],
        sceneNumber(light.x, 0),
        sceneNumber(light.y, 0),
        sceneNumber(light.z, 0)
      );
      gl.uniform3f(
        uniforms.lightDirections[i],
        sceneNumber(light.directionX, 0),
        sceneNumber(light.directionY, -1),
        sceneNumber(light.directionZ, 0)
      );

      var lightColorRGBA = scenePBRLightColor(colorCache, light.color, [1, 1, 1, 1], physical);
      gl.uniform3f(uniforms.lightColors[i], lightColorRGBA[0], lightColorRGBA[1], lightColorRGBA[2]);
      gl.uniform1f(uniforms.lightIntensities[i], sceneNumber(light.intensity, 1));
      gl.uniform1f(uniforms.lightRanges[i], sceneNumber(light.range, 0));
      gl.uniform1f(uniforms.lightDecays[i], sceneNumber(light.decay, 2));
      gl.uniform1f(uniforms.lightAngles[i], sceneNumber(light.angle, 0));
      gl.uniform1f(uniforms.lightPenumbras[i], sceneNumber(light.penumbra, 0));

      // Hemisphere ground color (uses color cache).
      var gcRGBA = scenePBRLightColor(colorCache, light.groundColor, [0, 0, 0, 1], physical);
      gl.uniform3f(uniforms.lightGroundColors[i], gcRGBA[0], gcRGBA[1], gcRGBA[2]);
    }

    // Zero out unused light slots so stale data does not contribute.
    for (var j = count; j < 8; j++) {
      gl.uniform1i(uniforms.lightTypes[j], 0);
      gl.uniform3f(uniforms.lightPositions[j], 0, 0, 0);
      gl.uniform3f(uniforms.lightDirections[j], 0, -1, 0);
      gl.uniform3f(uniforms.lightColors[j], 0, 0, 0);
      gl.uniform1f(uniforms.lightIntensities[j], 0);
      gl.uniform1f(uniforms.lightRanges[j], 0);
      gl.uniform1f(uniforms.lightDecays[j], 2);
      gl.uniform1f(uniforms.lightAngles[j], 0);
      gl.uniform1f(uniforms.lightPenumbras[j], 0);
      gl.uniform3f(uniforms.lightGroundColors[j], 0, 0, 0);
    }

    // Environment uniforms — also use the per-call cache.
    const env = environment || {};
    var ambientColorRGBA = scenePBRLightColor(colorCache, env.ambientColor, [1, 1, 1, 1], physical);
    gl.uniform3f(uniforms.ambientColor, ambientColorRGBA[0], ambientColorRGBA[1], ambientColorRGBA[2]);
    gl.uniform1f(uniforms.ambientIntensity, sceneNumber(env.ambientIntensity, 0));

    var skyColorRGBA = scenePBRLightColor(colorCache, env.skyColor, [0.88, 0.94, 1, 1], physical);
    gl.uniform3f(uniforms.skyColor, skyColorRGBA[0], skyColorRGBA[1], skyColorRGBA[2]);
    gl.uniform1f(uniforms.skyIntensity, sceneNumber(env.skyIntensity, 0));

    var groundColorRGBA = scenePBRLightColor(colorCache, env.groundColor, [0.12, 0.16, 0.22, 1], physical);
    gl.uniform3f(uniforms.groundColor, groundColorRGBA[0], groundColorRGBA[1], groundColorRGBA[2]);
    gl.uniform1f(uniforms.groundIntensity, sceneNumber(env.groundIntensity, 0));

    // Fog uniforms.
    var fogDensity = sceneNumber(env.fogDensity, 0);
    gl.uniform1i(uniforms.hasFog, fogDensity > 0 ? 1 : 0);
    gl.uniform1f(uniforms.fogDensity, fogDensity);
    var fogColorRGBA = scenePBRLightColor(colorCache, env.fogColor, [0.5, 0.5, 0.5, 1], physical);
    gl.uniform3f(uniforms.fogColor, fogColorRGBA[0], fogColorRGBA[1], fogColorRGBA[2]);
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
  function sceneToneMapMode(str) {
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
  function scenePBRUploadExposure(gl, uniforms, environment, usePostProcessing) {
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
    gl.uniform1f(uniforms.exposure, exposure);
    gl.uniform1i(uniforms.toneMapMode, toneMapMode);
    gl.uniform1i(uniforms.outputLinear, outputLinear);
  }

  // Scratch buffers for cascade matrix / split uploads — 4 cascades × 16 =
  // 64 floats for matrices, 4 floats for splits. Reused across both slots
  // and across frames to avoid per-upload allocations.
  var _scenePBRCascadeMatScratch = new Float32Array(64);
  var _scenePBRCascadeSplitScratch = new Float32Array(4);

  // Guarded fragment texture-unit query for the shared allocator. Falls
  // back to the allocator default when the context cannot be queried so a
  // lost or sandboxed context still gets the conservative 16-unit layout.
  function scenePBRMaxTextureUnits(gl) {
    try {
      var units = gl && typeof gl.getParameter === "function"
        ? Math.floor(sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0))
        : 0;
      return units > 0 ? units : SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    } catch (_error) {
      return SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    }
  }

  function scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, environment, maxUnits) {
    // Reserve array and cube units even while their feature is inactive.
    // Active sampler types must not alias material sampler2D units.
    return sceneAllocateTextureUnits({ shadowCount: 2, ibl: true,
      maxUnits: maxUnits == null ? SCENE_TEXTURE_UNIT_DEFAULT_MAX : maxUnits });
  }

  // The sampler budget limits LIGHTS; layers no longer consume texture units.
  function scenePBRNegotiateShadowCascades(requestedPerLight, environment, maxUnits) {
    var requested = Array.isArray(requestedPerLight) ? requestedPerLight : [];
    var layout = scenePBRTextureLayoutForFrame([], [], environment, maxUnits);
    var counts = [];
    for (var i = 0; i < requested.length; i++) {
      counts.push(i < layout.shadows.length ? Math.max(1, Math.min(4, requested[i] | 0)) : 0);
    }
    return counts;
  }

  // Upload both array samplers before any draw, including inactive slots.
  function scenePBRUploadShadowUniforms(gl, uniforms, shadowSlots, shadowLightIndices, lights, environment, textureCache) {
    var lightArray = Array.isArray(lights) ? lights : [];
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, environment,
      scenePBRMaxTextureUnits(gl));
    var placeholder = scenePBRPlaceholderShadow(gl, textureCache);
    for (var i = 0; i < 2; i++) {
      var slot = shadowSlots[i];
      var texture = slot ? slot.depthTexture : placeholder;
      scenePBRBindTexture(gl, layout.shadows[i], texture, gl.TEXTURE_2D_ARRAY);
      gl.uniform1i(uniforms["shadowMap" + i], layout.shadows[i]);
      uploadCascadedSlot(gl, uniforms, i, slot, shadowLightIndices[i], lightArray, layout.shadows, i);
    }
  }

  function uploadCascadedSlot(gl, uniforms, slotIndex, slot, lightIndex, lightArray, shadowUnits, unitBase) {

    var matricesKey = slotIndex === 0 ? "lightSpaceMatrices0" : "lightSpaceMatrices1";
    var splitsKey = slotIndex === 0 ? "shadowCascadeSplits0" : "shadowCascadeSplits1";
    var cascadesKey = slotIndex === 0 ? "shadowCascades0" : "shadowCascades1";
    var hasKey = slotIndex === 0 ? "hasShadow0" : "hasShadow1";
    var biasKey = slotIndex === 0 ? "shadowBias0" : "shadowBias1";
    var softKey = slotIndex === 0 ? "shadowSoftness0" : "shadowSoftness1";
    var indexKey = slotIndex === 0 ? "shadowLightIndex0" : "shadowLightIndex1";
    var base = Math.max(0, unitBase | 0);

    var numCascades = slot ? Math.max(0, Math.min(4, slot.numCascades | 0)) : 0;
    var primaryUnit = numCascades > 0 && shadowUnits.length > base ? shadowUnits[base] : null;

    if (!slot || lightIndex < 0 || numCascades <= 0 || primaryUnit == null) {
      gl.uniform1i(uniforms[hasKey], 0);
      gl.uniform1f(uniforms[softKey], 0);
      gl.uniform1i(uniforms[indexKey], -1);
      gl.uniform1i(uniforms[cascadesKey], 0);
      return;
    }
    var light = lightArray[lightIndex] || {};
    // Pack matrices and splits. Matrix array = 4*16 = 64 floats; cascades
    // beyond numCascades are filled with cascade 0's matrix as a safe
    // fallback (shader never selects them when numCascades is set correctly,
    // but we still want deterministic uniforms).
    for (var mi = 0; mi < 4; mi++) {
      var src = (mi < numCascades ? slot.cascades[mi] : slot.cascades[0]).lightMatrix;
      for (var k = 0; k < 16; k++) {
        _scenePBRCascadeMatScratch[mi * 16 + k] = src ? src[k] : 0;
      }
    }
    // Split array: split[c] is the view-space far plane of cascade c; the
    // shader compares viewDepth >= splits[c-1] to advance from cascade c-1
    // → c. splits[N-1] (last cascade) is still written for determinism.
    for (var si = 0; si < 4; si++) {
      _scenePBRCascadeSplitScratch[si] = si < numCascades
        ? (slot.cascades[si].splitFar || 0)
        : Infinity;
    }

    gl.uniformMatrix4fv(uniforms[matricesKey], false, _scenePBRCascadeMatScratch);
    gl.uniform1fv(uniforms[splitsKey], _scenePBRCascadeSplitScratch);
    for (var bi = 0; bi < 4; bi++) _scenePBRCascadeSplitScratch[bi] = sceneNumber(light.shadowBias, 0.005) * sceneNumber(slot.cascades[bi < numCascades ? bi : 0].biasScale, 1); gl.uniform1fv(uniforms[biasKey], _scenePBRCascadeSplitScratch); // per-cascade bias, reusing the uploaded split scratch
    gl.uniform1i(uniforms[cascadesKey], numCascades);
    gl.uniform1i(uniforms[hasKey], 1);
    gl.uniform1f(uniforms[softKey], Math.max(0, sceneNumber(light.shadowSoftness, 0)));
    gl.uniform1i(uniforms[indexKey], lightIndex);
  }

  var SCENE_IBL_BRDF_MODEL = "ggx-split-sum/smith-schlick-k=alpha-over-2/schlick-fresnel";
  var scenePBRIBLWarnings = new Set();

  function scenePBRWarnIBLOnce(code, detail) {
    var key = code + ":" + detail;
    if (scenePBRIBLWarnings.has(key)) return;
    scenePBRIBLWarnings.add(key);
    try {
      console.warn("[gosx] IBL " + code + ": " + detail);
    } catch (_error) {}
  }

  function scenePBRIBLProductDescriptor(ibl, name, role, view, format) {
    var source = ibl && ibl[name] && typeof ibl[name] === "object" ? ibl[name] : null;
    if (!source || typeof source.uri !== "string" || !source.uri.trim()) return null;
    var descriptor = scenePBRTextureDescriptor(source, source.uri, role, "linear");
    if (descriptor.role !== role || descriptor.colorSpace !== "linear" || descriptor.view !== view) {
      return null;
    }
    if (format && descriptor.format && descriptor.format !== format) return null;
    return descriptor;
  }

  function scenePBRIBLRecordValid(record, descriptor, brdfModel) {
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

  function scenePBRIBLRoughnessMappingValid(ibl, mipLevels) {
    var mapping = ibl && Array.isArray(ibl.roughnessPerLevel) ? ibl.roughnessPerLevel : [];
    if (mipLevels <= 0 || mapping.length !== mipLevels) return false;
    for (var i = 0; i < mapping.length; i++) {
      var expected = mipLevels <= 1 ? 0 : i / (mipLevels - 1);
      if (!Number.isFinite(mapping[i]) || Math.abs(mapping[i] - expected) > 0.000001) return false;
    }
    return true;
  }

  function sceneWebGLSelenaEnvironmentSlot(material, texture) {
    const values = material && material.customUniforms;
    let ref = values && texture && values[texture.name];
    if (ref && typeof ref === "object") ref = ref.resource || ref.ref || ref.sceneResource;
    const slot = typeof ref === "string" && ref.trim().startsWith("gosx:environment:") ? ref.trim().slice(17) : "";
    if (slot === "brdf-lut" && texture.dimension !== "cube") return slot;
    if ((slot === "radiance" || slot === "irradiance") && texture.dimension === "cube") return slot;
    return "";
  }

  function scenePBRPlaceholderCube(gl, textureCache) {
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

  function scenePBRPublishEnvironmentIBL(textureCache, env, radiance, irradiance, brdf, mipLevels, status) {
    status.active = true;
    status.state = "active";
    status.radianceMipLevels = mipLevels;
    textureCache._gosxSelenaEnvironment = {
      radiance, irradiance, "brdf-lut": brdf,
      info: [1, Math.max(0, sceneNumber(env.envIntensity, 1)), sceneNumber(env.envRotation, 0), mipLevels - 1],
    };
  }

  function scenePBRUploadEnvironmentMap(gl, uniforms, environment, textureCache, shadowSlots, shadowLightIndices) {

    var env = environment || {};
    var ibl = env.ibl && typeof env.ibl === "object" ? env.ibl : null;
    var envMap = typeof env.envMap === "string" ? env.envMap.trim() : "";
    var hdrIBLAvailable = scenePBRHDRIBLAvailable(gl, Boolean(uniforms.detail));
    var maxUnits = scenePBRMaxTextureUnits(gl);
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, env, maxUnits);
    var unit = layout && layout.ibl ? layout.ibl.brdfLUT : null;
    // An active samplerCube may not alias a sampler2D unit in WebGL even when
    // a branch flag is false. Assign both cube samplers to a real black cube
    // on a dedicated unit before considering authored products.
    if (hdrIBLAvailable) {
      var safeLayout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, { ibl: { radiance: {}, irradiance: {}, brdfLUT: {} } }, maxUnits);
      if (safeLayout && safeLayout.ibl) {
        var cubePlaceholder = scenePBRPlaceholderCube(gl, textureCache);
        scenePBRBindTexture(gl, safeLayout.ibl.radiance, cubePlaceholder.texture, gl.TEXTURE_CUBE_MAP);
        gl.uniform1i(uniforms.iblIrradiance, safeLayout.ibl.radiance);
        gl.uniform1i(uniforms.iblRadiance, safeLayout.ibl.radiance);
      }
    }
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
    gl.uniform1i(uniforms.hasIBL, 0);
    gl.uniform1f(uniforms.iblRadianceMaxLod, 0);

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
      /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ } else {
        /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ var radianceRecord = scenePBRLoadTexture(gl, radianceDescriptor.uri, textureCache, radianceDescriptor);
        /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ var irradianceRecord = scenePBRLoadTexture(gl, irradianceDescriptor.uri, textureCache, irradianceDescriptor);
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
          gl.uniform1f(uniforms.iblRadianceMaxLod, mipLevels - 1);
          gl.uniform1i(uniforms.hasIBL, 1);
          scenePBRPublishEnvironmentIBL(textureCache, env, radianceRecord, irradianceRecord, brdfRecord, mipLevels, iblStatus);
        } else {
          var allLoaded = [radianceRecord, irradianceRecord, brdfRecord].every(function(record) {
            return record && record.loaded;
          });
          iblStatus.state = failed || allLoaded ? "failed" : "loading";
          iblStatus.reason = failed ? "product-upload" : (allLoaded ? "product-container-metadata" : "product-pending");
        }
      }
      if (iblStatus.state === "unsupported" || iblStatus.state === "failed") {
        scenePBRWarnIBLOnce(iblStatus.state, iblStatus.reason);
      }
    }

    uniforms._gosxIBLDiagnostics = iblStatus;
    if (!envMap) {
      gl.uniform1i(uniforms.hasEnvMap, 0);
      gl.uniform1f(uniforms.envIntensity, hasIBLDescriptor ? Math.max(0, sceneNumber(env.envIntensity, 1)) : 0);
      gl.uniform1f(uniforms.envRotation, sceneNumber(env.envRotation, 0));
      return;
    }
    if (iblStatus.active) {
      gl.uniform1i(uniforms.hasEnvMap, 0);
      return;
    }

    // The legacy equirect environment map is an ordinary photographic/baked
    // PNG or JPEG — sRGB-encoded, same as a base-color texture — not a raw
    // linear radiance buffer. Loading it as "linear" skipped the SRGB8_ALPHA8
    // decode and left every sample ~2.2x too bright (linear-space math
    // applied to gamma-encoded texels). True HDR sources (.hdr) are
    // unaffected: scenePBRLoadTexture routes them through the Radiance HDR
    // path before this colour-space argument is even consulted.
    var record = scenePBRLoadTexture(gl, envMap, textureCache, null, "environment-radiance", "srgb");
    var available = Boolean(record && record.texture && record.loaded && !record.failed);
    gl.uniform1i(uniforms.hasEnvMap, available ? 1 : 0);
    var envIntensity = Object.prototype.hasOwnProperty.call(env, "envIntensity")
      ? sceneNumber(env.envIntensity, 1)
      : 1;
    gl.uniform1f(uniforms.envIntensity, Math.max(0, envIntensity));
    gl.uniform1f(uniforms.envRotation, sceneNumber(env.envRotation, 0));
    // Mip count the loader generated for this equirect (see scenePBRLoadTexture:
    // generateMipmap runs unconditionally on the 2D image-load path). The
    // shader uses the top LOD as a cheap diffuse-irradiance stand-in and
    var envMaxLod = available && record.width && record.height
      ? Math.max(0, Math.floor(Math.log2(Math.max(record.width, record.height))))
      : 0;
    gl.uniform1f(uniforms.envMapMaxLod, envMaxLod);
    /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ if (available && unit != null) {
      scenePBRBindTexture(gl, unit, record.texture);
      gl.uniform1i(uniforms.envMap, unit);
    }
  }

  // --- Renderer ---

  function sceneWebGLObjectReflected(obj, directVertices) {
    var reflectedDirect = directVertices && sceneAffineDeterminant(obj.modelMatrix, 0) < 0;
    return reflectedDirect;
  }

  function sceneWebGLBeginReflectedFrontFace(gl, reflectedDirect) {
    if (reflectedDirect) gl.frontFace(gl.CW);
  }

  function sceneWebGLEndReflectedFrontFace(gl, reflectedDirect) {
    if (reflectedDirect) gl.frontFace(gl.CCW);
  }

  function sceneWebGLUploadPointModelMatrix(gl, pp, entry, _pointsTilt, _pointsModelMat) {
    if (entry.parentMatrix) {
      sceneMat4MultiplyInto(_pointsTilt, entry.parentMatrix, _pointsModelMat);
    }
    gl.uniformMatrix4fv(pp.uniforms.modelMatrix, false, entry.parentMatrix ? _pointsTilt : _pointsModelMat);
  }

  // Check if an object has skinning data attached.
  function objectIsSkinned(obj) {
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
    "vec2 uv = vec2(atan(d.z,d.x)/6.28318530718+.5, asin(clamp(d.y,-1.,1.))/3.14159265359+.5);",
    "color = textureLod(u_skyImage, uv, u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 2.) { color = textureLod(u_skyCube,d,u_sky[4].w).rgb;",
    "} else if (u_sky[5].w == 3.) { color = u_sky[4].xyz;",
    "} else if (u_sky[5].w == 4.) { color = gosxPhysicalSky(ray, u_sky[7], u_sky[8], u_sky[9], u_sky[10].x); if (u_sky[12].x > 0. || u_sky[12].w > 0. || u_sky[13].z > 0.) color = color * (1. - 0.85 * u_sky[12].w) + gosxNightSky(ray, u_sky[11], u_sky[12], u_sky[13], px) / max(u_sky[3].w, 0.001); }",
    "color = max(color*u_sky[3].w,vec3(0));",
    "if (u_sky[6].x == 0.) { color = mix(1.055*pow(color,vec3(1./2.4))-.055,color*12.92,lessThanEqual(color,vec3(.0031308))); }",
    "fragColor = vec4(color,1);",
    "}",
  ].join("\n");

  // @ts-ignore TS7006 -- shared renderer resources are passed by the backend factory.
  function createSceneSkyWebGLRenderer(gl, textureCache, imagePlaceholder) {
    var program = createScenePostProgram(gl, SCENE_SKY_FRAGMENT.replace("//GOSX_SKY_PHYSICAL", sceneSkyPhysicalSource("glsl") + "\n" + SCENE_SKY_NIGHT_GLSL));
    if (!program) return null;
    var quad = createSceneFullscreenQuad(gl), data = new Float32Array(56);
    var uniforms = null, imageUniform = null, cubeUniform = null;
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
      // @ts-ignore TS7006 -- frame inputs follow the shared scene contract.
      draw: function(opts) {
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
      // Shadow maps bind the slot's depth array, or a lit placeholder array.
      const shadowSlot = sceneSelenaShadowMapSlot(textureCache._gosxSelenaLighting, tex);
      if (shadowSlot !== undefined) { scenePBRBindTexture(gl, unit, shadowSlot ? shadowSlot.depthTexture : scenePBRPlaceholderShadow(gl, textureCache), gl.TEXTURE_2D_ARRAY); gl.uniform1i(loc, unit); continue; }
      if (tex.engine === "planarReflection" || tex.engine === "opaqueColor" || tex.engine === "opaqueDepth") {
        scenePBRBindTexture(gl, unit, (engineTextures && engineTextures[tex.engine]) || selenaPlaceholderTexture, gl.TEXTURE_2D); gl.uniform1i(loc, unit); continue;
      }
      if (sceneWebGLBindElioTexture(gl, unit, loc, material, tex, textureCache, selenaPlaceholderTexture) || sceneDataTextureBind(gl, info, unit, loc, material, tex, selenaPlaceholderTexture)) continue;
      const environmentSlot = sceneWebGLSelenaEnvironmentSlot(material, tex);
      if (environmentSlot) {
        const environment = textureCache._gosxSelenaEnvironment;
        const record = environment && environment[environmentSlot];
        const cube = environmentSlot !== "brdf-lut";
        // A samplerCube must never receive a sampler2D placeholder or unit.
        const placeholder = cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture;
        scenePBRBindTexture(gl, unit, record ? record.texture : placeholder, cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
        gl.uniform1i(loc, unit);
        continue;
      }
      var url = sceneSelenaTextureURL(material, tex, i);
      var record = url ? scenePBRLoadTexture(gl, url, textureCache, null, undefined, undefined) : null;
      const cube = tex.dimension === "cube";
      const placeholder = cube ? scenePBRPlaceholderCube(gl, textureCache).texture : selenaPlaceholderTexture;
      scenePBRBindTexture(gl, unit, record && record.texture ? record.texture : placeholder, cube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D);
      gl.uniform1i(loc, unit);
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
  function sceneWebGLSafeUploadPBRLobeUniforms(gl: any, uniforms: any, mat: any, textureCache: any, lobeReady: any): void {
    if (typeof sceneWebGLUploadPBRLobeUniforms === "function") {
      sceneWebGLUploadPBRLobeUniforms(gl, uniforms, mat, textureCache, lobeReady);
    }
  }

  function createScenePBRRenderer(gl, canvas) {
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
	    var skinnedProgram = null;
	    var skinnedProgramFailed = false;
    var detailResources = { programs: new Map(), atlases: new Map(), materials: new Map(), bake: null }, lobeResources = sceneWebGLSafeCreatePBRLobeResources();
    var detailEnabled = true;
    var customProgramCache = new Map(), selenaSurfacePrograms = new Map();
    var selenaProgramCache = new Map();

    /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ // Shadow program (depth-only shader for shadow pass).
    const shadowProgram = createSceneShadowProgram(gl);

    // Shadow resources — up to 2 directional light shadow maps.
    // Created lazily on first use, reused across frames.
    var shadowSlots = [null, null];

    // Post-processing pipeline — created lazily when postEffects are present.
    var postProcessor: any = null;
    // @ts-ignore TS7018 -- lazily allocated backend sky resources.
    var skyResources = { renderer: null }, oceanResources: any = { renderer: null, failed: false }, terrainResources: any = {};
    var transmissionResources = sceneCreateTransmissionWebGL(gl);
    var frameLinear = false;
    const programPreparation: ScenePBRPreparationHooks = { ensureSelenaProgram, ensureSelenaSurface: (m: any, s: any) => sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, m, s),
      ensureSkinnedProgram, ensureCustomProgram, ensureInstancedProgram, ensurePointsAuthoredGLProgram, ensurePointsProgram, skyResources,
      textureCache: null, placeholder: null, resolveUniform: selenaUniformValue, postProcessor: null };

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
    var pointsProgram = null;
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
    let crowdProgram = null, crowdShadowProgram = null, crowdFrame = 0;
    let crowdPaletteUploads = 0, crowdPaletteBytes = 0;
    let crowdCapabilities = null, crowdCapabilityError = null;
    function prepareCrowdAtlas(atlas) {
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
    function bindCrowdBatch(batch, ip, allowed) {
      if (!batch.atlas) return;
      const record = prepareCrowdAtlas(batch.atlas);
      gl.activeTexture(gl.TEXTURE0 + record.unit); gl.bindTexture(gl.TEXTURE_2D, record.texture);
      gl.uniform1i(ip.uniforms.crowdAtlas, record.unit); gl.activeTexture(gl.TEXTURE0);
      gl.uniformMatrix4fv(ip.uniforms.crowdParent, false, batch.parent || SHADOW_IDENTITY_MODEL_MATRIX);
      gl.uniform4fv(ip.uniforms.crowdCut, batch.cut || SCENE_NO_CUT);
      bindCrowdJointAttributes(batch.objects[0], ip.attributes, allowed);
      /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ const location = ip.attributes.pose; allowed[location] = true;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "poses", batch.poses));
      gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 12, 0); gl.vertexAttribDivisor(location, 1);
      bindCrowdBatchColors(batch, ip, allowed);
    }
    function finishCrowdBatch(batch, ip) {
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
    function bindInstanceColors(ip: any, buffer: WebGLBuffer | null) {
      const location = ip.attributes.instanceColor;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(location, 1);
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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function setCrowdMotionNow(now) { crowdMotionNow = now; }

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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function prepareCrowdMotionRecords(batch, ranges = null) {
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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function crowdMotionStreamBuffer(batch) {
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

    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function bindCrowdMotionBatch(batch, ip, allowed) {
      if (!batch.atlas) return;
      if (batch.clipTable.count > SCENE_CROWD_MOTION_MAX_CLIPS) {
        throw new Error("crowd motion clip table budget exceeded: " + batch.clipTable.count + " > " + SCENE_CROWD_MOTION_MAX_CLIPS);
      }
      const record = prepareCrowdAtlas(batch.atlas);
      gl.activeTexture(gl.TEXTURE0 + record.unit); gl.bindTexture(gl.TEXTURE_2D, record.texture);
      gl.uniform1i(ip.uniforms.crowdAtlas, record.unit); gl.activeTexture(gl.TEXTURE0);
      gl.uniform4fv(ip.uniforms.crowdClipTable, batch.clipTable.data);
      gl.uniform1f(ip.uniforms.now, crowdMotionNow);
      gl.uniform1f(ip.uniforms.motionExtrapolationSeconds, SCENE_CROWD_MOTION_EXTRAPOLATION_SECONDS);
      gl.uniformMatrix4fv(ip.uniforms.crowdParent, false, batch.parent || SHADOW_IDENTITY_MODEL_MATRIX);
      gl.uniform4fv(ip.uniforms.crowdCut, batch.cut || SCENE_NO_CUT);
      bindCrowdJointAttributes(batch.objects[0], ip.attributes, allowed);
      const buffer = crowdMotionStreamBuffer(batch);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const stride = SCENE_CROWD_MOTION_RECORD_FLOATS * 4;
      // [name, components, byteOffset] -- byte offsets match
      // animation.ts's SCENE_CROWD_MOTION_* record layout exactly (four
      // bytes per float32).
      const layout = [
        ["motionPrevPos", 3, 0], ["motionPrevRot", 3, 12], ["motionPrevScale", 3, 24], ["tPrev", 1, 36],
        ["motionNextPos", 3, 40], ["motionNextRot", 3, 52], ["motionNextScale", 3, 64], ["tNext", 1, 76],
        ["animState", 4, 80],
      ];
      for (const [name, components, byteOffset] of layout) {
        const location = ip.attributes[name]; allowed[location] = true;
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, components, gl.FLOAT, false, stride, byteOffset);
        gl.vertexAttribDivisor(location, 1);
      }
      bindCrowdBatchColors(batch, ip, allowed);
    }
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function finishCrowdMotionBatch(batch, ip) {
      if (!batch.atlas) return;
      finishCrowdBatchColors(ip);
      for (const name of ["motionPrevPos", "motionPrevRot", "motionPrevScale", "tPrev", "motionNextPos", "motionNextRot", "motionNextScale", "tNext", "animState"]) {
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
    var computeParticleSystems = new Map();
    var lastComputeParticleTimeSeconds = null;
    var softParticles = createSceneWebGLSoftParticles(gl), exposureGL = sceneWebGLPostfxAutoExposure(gl), motionHelpers = { attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer };
    var lastPreparedScene = null;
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
    // @ts-ignore TS7034 -- this mount can change on remount.
    var lastPublishedComputeParticleMount = null;

    // webglRenderTruthStats accumulates OBSERVED GPU actions for one frame.
    // Every field counts something that either happened or provably did not;
    // none of it reflects configuration. Reset at the top of each render() so a
    // stalled renderer publishes zeros instead of a stale healthy-looking
    // snapshot -- a frozen counter that still reads "3 meshes" is exactly the
    // failure mode this module exists to remove.
    var webglRenderTruthStats = {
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

    function resetNumericStats(stats) {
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
    function noteWebGLMaterialFallback(reason, material, message) {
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

    function publishWebGLRenderTruth(bundle) {
      var mount = canvas && canvas.parentNode ? canvas.parentNode : null;
      if (!mount) return;
      function setTelemetryAttribute(name, value) {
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

    // @ts-ignore TS7006 -- this runtime source ships as JavaScript.
    function publishWebGLComputeParticleStatAttr(mount, name, value) {
      // @ts-ignore TS7005 -- this mount can change on remount.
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
      var mount = canvas && canvas.parentNode ? canvas.parentNode : null;
      if (!mount || typeof mount.setAttribute !== "function") {
        return;
      }
      mount.__gosxScene3DWebGLStats = Object.assign({}, webglComputeParticleDrawStats);
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-draw-entries", String(webglComputeParticleDrawStats.drawEntries));
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-draw-instances", String(webglComputeParticleDrawStats.drawInstances));
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-draw-calls", String(webglComputeParticleDrawStats.drawCalls));
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-authored-draw-entries", String(webglComputeParticleDrawStats.authoredDrawEntries));
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-authored-draw-instances", String(webglComputeParticleDrawStats.authoredDrawInstances));
      publishWebGLComputeParticleStatAttr(mount, "data-gosx-scene3d-webgl-compute-particle-authored-draw-calls", String(webglComputeParticleDrawStats.authoredDrawCalls));
    }

    function ensureStaticArrayVBO(cache, typedArray) {
      return sceneCachedBuffer(cache, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf, data) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      });
    }

    function sceneInstancedAttributeCapacity(data, components) {
      if (!data || typeof data.length !== "number" || components <= 0) {
        return 0;
      }
      return Math.floor(data.length / components);
    }

    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function uploadInstancedStream(mesh, index, slot, data, activeLength = data.length, dirtyRanges = null) {
      // Commands replace JS arrays frequently. Their identity is not a GPU
      // lifetime: own mutable streams by batch ID, with frame retirement.
      const record = instancedStreamOwner(mesh, index);
      let stream = record[slot];
      if (!stream) {
        stream = { buffer: gl.createBuffer(), bytes: 0, epoch: 0 };
        record[slot] = stream;
        pointsEntryBuffers.add(stream.buffer);
      }
      stream.epoch = instancedStreamEpoch;
      gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
      const resized = stream.bytes !== data.byteLength;
      if (resized) {
        gl.bufferData(gl.ARRAY_BUFFER, dirtyRanges ? data.byteLength : data, gl.DYNAMIC_DRAW);
        stream.bytes = data.byteLength;
        stream.snapshot = null;
      }
      if (dirtyRanges) {
        stream.snapshot = stream.words = null;
        for (let i = 0; i < dirtyRanges.length; i += 2) {
          const start = Math.max(0, Math.min(data.length, dirtyRanges[i]));
          const end = Math.max(start, Math.min(data.length, dirtyRanges[i + 1]));
          if (end > start) gl.bufferSubData(gl.ARRAY_BUFFER, start * data.BYTES_PER_ELEMENT, data.subarray(start, end));
        }
      } else {
        const length = Number.isFinite(activeLength)
          ? Math.max(0, Math.min(data.length, Math.floor(activeLength)))
          : data.length;
        if (data.BYTES_PER_ELEMENT === 4) {
          uploadChangedInstancedStream(stream, data, length, resized);
        } else {
          stream.snapshot = stream.words = null;
          if (!resized) gl.bufferSubData(gl.ARRAY_BUFFER, 0, length === data.length ? data : data.subarray(0, length));
        }
      }
      return stream.buffer;
    }

    // Own bit-exact snapshots: fresh equal arrays and camera-only frames skip
    // uploads, while in-place edits submit only the first-to-last changed span.
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function uploadChangedInstancedStream(stream, data, length, allocated) {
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
        gl.bufferSubData(gl.ARRAY_BUFFER, start * 4, start === 0 && end === data.length ? data : data.subarray(start, end));
        snapshot.set(start === 0 && end === words.length ? words : words.subarray(start, end), start);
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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function uploadPackedStream(batch, slot, data, activeLength) {
      const retained = batch._packGeneration === undefined ? null : touchInstancedStream(batch, 0, slot);
      const uploaded = batch._streamUploaded || (batch._streamUploaded = {});
      if (retained && uploaded[slot] === batch._packGeneration) return retained;
      uploaded[slot] = batch._packGeneration;
      return uploadInstancedStream(batch, 0, slot, data, activeLength);
    }

    function touchInstancedStream(mesh, index, slot) {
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

    function bindInstancedVertexAttribute(location, data, components, fallback) {
      if (location < 0) {
        return 0;
      }
      var capacity = sceneInstancedAttributeCapacity(data, components);
      if (capacity <= 0) {
        gl.disableVertexAttribArray(location);
        gl.vertexAttrib4f(location, fallback[0] || 0, fallback[1] || 0, fallback[2] || 0, fallback.length > 3 ? fallback[3] : 1);
        return 0;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, ensureStaticArrayVBO(staticMeshArrayVBOs, data));
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, components, gl.FLOAT, false, 0, 0);
      return capacity;
    }

    function sceneDisableUnownedVertexAttribArrays(allowed) {
      var maxAttribs = Math.max(0, sceneNumber(sceneCachedGLParameter(gl, gl.MAX_VERTEX_ATTRIBS), 0));
      for (var i = 0; i < maxAttribs; i++) {
        if (allowed && allowed[i]) {
          continue;
        }
        gl.vertexAttribDivisor(i, 0);
        gl.disableVertexAttribArray(i);
      }
    }

    function releaseEntryBufferSlot(entry, bufferSlot, keySlot) {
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

    function releaseStaticPointEntryBuffers(entry) {
      if (!entry) return;
      releaseEntryBufferSlot(entry, "_vboPos", "_vboPosSource");
      releaseEntryBufferSlot(entry, "_vboSizes", "_vboSizesSource");
      releaseEntryBufferSlot(entry, "_vboColors", "_vboColorsSource");
      staticPointEntries.delete(entry);
    }

    function staticPointVBOKey(entry, bufferSlot) {
      var id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
      return id ? id + ":" + String(bufferSlot || "") : "";
    }

    function staticPointSourceToken(entry, keySlot, typedArray) {
      if (!entry) return typedArray;
      if (keySlot === "_vboPosSource" && entry.positions) return entry.positions;
      if (keySlot === "_vboSizesSource" && entry.sizes) return entry.sizes;
      if (keySlot === "_vboColorsSource" && entry.colors) return entry.colors;
      return typedArray;
    }

    function releaseStaticPointKeyedBuffer(key, record) {
      if (record && record.buffer) {
        gl.deleteBuffer(record.buffer);
        pointsEntryBuffers.delete(record.buffer);
      }
      if (key) {
        staticPointKeyedVBOs.delete(key);
      }
    }

    function ensureKeyedStaticPointVBO(entry, bufferSlot, keySlot, typedArray) {
      var key = staticPointVBOKey(entry, bufferSlot);
      if (!key) return null;
      activeStaticPointKeys.add(key);
      var source = staticPointSourceToken(entry, keySlot, typedArray);
      var byteLength = typedArray && Number.isFinite(typedArray.byteLength) ? typedArray.byteLength : 0;
      var record = staticPointKeyedVBOs.get(key);
      if (
        !record ||
        !record.buffer ||
        record.source !== source ||
        record.byteLength !== byteLength
      ) {
        releaseStaticPointKeyedBuffer(key, record);
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, typedArray, gl.STATIC_DRAW);
        record = {
          buffer: buf,
          source: source,
          byteLength: byteLength,
        };
        staticPointKeyedVBOs.set(key, record);
      }
      return record.buffer;
    }

    function ensureStaticPointVBO(entry, bufferSlot, keySlot, typedArray) {
      if (!entry || !typedArray) return null;
      var keyed = ensureKeyedStaticPointVBO(entry, bufferSlot, keySlot, typedArray);
      if (keyed) return keyed;
      staticPointEntries.add(entry);
      activeStaticPointEntries.add(entry);
      if (entry[keySlot] !== typedArray || !entry[bufferSlot]) {
        releaseEntryBufferSlot(entry, bufferSlot, keySlot);
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, typedArray, gl.STATIC_DRAW);
        entry[bufferSlot] = buf;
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
    // frame. buildComputePointsEntries attaches a stable per-record entry
    // shell so entry[slot] persists across calls.
    function ensureDynamicPointsVBO(entry, slot, typedArray) {
      return sceneCachedBuffer(entry, typedArray, function() {
        var buf = gl.createBuffer();
        pointsEntryBuffers.add(buf);
        return buf;
      }, function(buf, data, state) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        if (!state || state.bytesChanged) {
          gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
        } else {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
        }
      }, { slot: slot, dynamic: true });
    }

	    // Instanced PBR program — compiled lazily on first instanced mesh.
	    var instancedProgram = null;
	    var instancedProgramFailed = false;

    // Geometry cache: maps "kind:w:h:d:r:s" to generated geometry data.
    var instancedGeometryCache: any = {};

    // Local texture cache for this renderer instance.
    const textureCache = Object.assign(new Map(), { _gosxPBRLobeAtlasRes: lobeResources, _gosxSelenaEnvironment: null as { info: number[]; [slot: string]: any } | null, _gosxSelenaLighting: null as any, _gosxSelenaLightingInput: null as any, _sceneTextureEpoch: 0, _gosxGeneration: {
      disposed: false,
      onResourceReady: function() {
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
      if (!hasLobes) return sceneWebGLDetailProgram(gl, detailResources, kind);
      const prog = sceneWebGLPBRLobeProgram(gl, lobeResources, (mat && mat.detail ? "detail:" : "") + kind, builder);
      if (prog && mat && mat.detail && !prog._detailUniformsBound) {
        prog._detailUniformsBound = true;
        Object.assign(prog.uniforms, { detail: gl.getUniformLocation(prog.program, "u_detail[0]"), detailAtlas: gl.getUniformLocation(prog.program, "u_detailAtlas") });
      }
      return prog;
    }

    // Persistent shadow pass state — reuses one GL buffer and one scratch
    // Float32Array across all objects and lights, grown as needed.
    var shadowState = { buffer: gl.createBuffer(), scratch: null, attribute: bindScenePBRDirectAttribute, data: scenePBRDirectAttribute, indices: bindScenePBRDirectIndexBuffer, drawInstancedMeshCasters: drawInstancedShadowCasters, instancedGeometry: getInstancedGeometry };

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
	    var sceneSelenaFrameContext = null;

    function sceneSelenaFrameContextUpdate(cam, bundle, view) { sceneWebGLSyncFrameMeta(textureCache, sceneSelenaFrameTime, bundle); sceneSelenaFrameContext = sceneSelenaFrameLighting(textureCache, cam, view, bundle, shadowSlots, shadowLightIndices, null, "gl"); }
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
    var _frameLightsHash = 0;

    // Scratch Float32Arrays to avoid per-frame allocation when sizes are stable.
    var scratchPositions = null;
    var scratchNormals = null;
    var scratchUVs = null;
    var scratchTangents = null;

    function ensureScratch(name, length) {
      if (name === "positions") {
        if (!scratchPositions || scratchPositions.length < length) {
          scratchPositions = new Float32Array(length);
        }
        return scratchPositions;
      }
      if (name === "normals") {
        if (!scratchNormals || scratchNormals.length < length) {
          scratchNormals = new Float32Array(length);
        }
        return scratchNormals;
      }
      if (name === "uvs") {
        if (!scratchUVs || scratchUVs.length < length) {
          scratchUVs = new Float32Array(length);
        }
        return scratchUVs;
      }
      if (name === "tangents") {
        if (!scratchTangents || scratchTangents.length < length) {
          scratchTangents = new Float32Array(length);
        }
        return scratchTangents;
      }
      return new Float32Array(length);
    }

    // Convert a slice of a Float64Array source to Float32Array, reusing scratch.
    function sliceToFloat32(source, offset, count, stride, scratchName) {
      return scenePBRVertexSlice(source, offset, count, stride, ensureScratch(scratchName, count * stride));
    }

    function uploadCustomUniforms(gl, uniforms, values) {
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
        if (typeof value === "number" || typeof value === "boolean") {
          gl.uniform1f(loc, sceneNumber(value, 0));
        } else if ((Array.isArray(value) || (value && typeof value.length === "number")) && value.length >= 4) {
          gl.uniform4f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0), sceneNumber(value[3], 0));
        } else if ((Array.isArray(value) || (value && typeof value.length === "number")) && value.length === 3) {
          gl.uniform3f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0), sceneNumber(value[2], 0));
        } else if ((Array.isArray(value) || (value && typeof value.length === "number")) && value.length === 2) {
          gl.uniform2f(loc, sceneNumber(value[0], 0), sceneNumber(value[1], 0));
        }
      }
    }

    function uploadMaterial(gl, uniforms, material, textureCache) {

      const mat = material || {};
      const textureEpoch = textureCache && textureCache._sceneTextureEpoch || 0;
      if (uniforms.transmissionScene) transmissionResources.upload(uniforms, mat, scratchViewMatrix, scratchProjMatrix, selenaPlaceholderTexture);
      // Reuse consecutive material uploads while their texture bindings
      // remain valid. Materials are stable bundle objects; post passes
      // advance the epoch whenever they replace the shared texture units.
      if (uniforms._lastMaterial === material && uniforms._lastMaterialTexturesReady && uniforms._lastMaterialTextureEpoch === textureEpoch) {
        uploadCustomUniforms(gl, uniforms, mat.customUniforms);
        return;
      }
      uniforms._lastMaterial = material;
      uniforms._lastMaterialTexturesReady = true;
      uniforms._lastMaterialTextureEpoch = textureEpoch;
      const albedoRGBA = sceneColorRGBA(mat.color, [0.8, 0.8, 0.8, 1]);
      gl.uniform3f(
        uniforms.albedo,
        scenePBRSRGBChannelToLinear(albedoRGBA[0]),
        scenePBRSRGBChannelToLinear(albedoRGBA[1]),
        scenePBRSRGBChannelToLinear(albedoRGBA[2]),
      );
      gl.uniform1f(uniforms.roughness, sceneNumber(mat.roughness, 0.5));
      var aa = mat.specularAA || {};
      gl.uniform2f(uniforms.specularAA, clamp01(sceneNumber(aa.variance, 0)), clamp01(sceneNumber(aa.threshold, 0)));
      gl.uniform1f(uniforms.metalness, sceneNumber(mat.metalness, 0));
      gl.uniform1f(uniforms.clearcoat, clamp01(sceneNumber(mat.clearcoat, 0)));
      gl.uniform1f(uniforms.sheen, clamp01(sceneNumber(mat.sheen, 0)));
      gl.uniform1f(uniforms.transmission, clamp01(sceneNumber(mat.transmission, 0)));
      gl.uniform1f(uniforms.iridescence, clamp01(sceneNumber(mat.iridescence, 0)));
      gl.uniform1f(uniforms.anisotropy, Math.max(-1, Math.min(1, sceneNumber(mat.anisotropy, 0))));
      const specularFactors = scenePBRSpecularFactors(mat);
      gl.uniform3f(uniforms.specularF0, specularFactors.f0[0], specularFactors.f0[1], specularFactors.f0[2]);
      gl.uniform1f(uniforms.specularF90, specularFactors.f90);
      const specularColorLogs = scenePBRSpecularColorLogs(mat);
      gl.uniform3f(uniforms.specularColorLog, specularColorLogs[0], specularColorLogs[1], specularColorLogs[2]);
      gl.uniform1f(uniforms.emissive, sceneNumber(mat.emissive, 0));
      var emissiveColor = scenePBREmissiveColor(mat);
      gl.uniform3f(uniforms.emissiveColor, emissiveColor[0], emissiveColor[1], emissiveColor[2]);
      gl.uniform1i(uniforms.hasEmissiveColor, scenePBRHasEmissiveColor(mat) ? 1 : 0);
      gl.uniform1f(uniforms.normalScale, sceneNumber(mat.normalScale, 1)); if (uniforms.normalUVScale) gl.uniform2f(uniforms.normalUVScale, mat.normalUVScale ? sceneNumber(mat.normalUVScale[0], 1) : 1, mat.normalUVScale ? sceneNumber(mat.normalUVScale[1], 1) : 1);
      gl.uniform1f(uniforms.occlusionStrength, clamp01(sceneNumber(mat.occlusionStrength, 1)));
      var rimColor = scenePBRRimColor(mat);
      gl.uniform3f(uniforms.rimColor, rimColor[0], rimColor[1], rimColor[2]);
      gl.uniform1f(uniforms.rimPower, Math.max(0.0001, sceneNumber(mat.rimPower, 2)));
      gl.uniform1f(uniforms.rimStrength, Math.max(0, sceneNumber(mat.rimStrength, 0)));
      gl.uniform1f(uniforms.opacity, clamp01(sceneNumber(mat.opacity, 1)));
      // Alpha-mask cutoff: the shared normalizer accepts finite numbers >= 0,
      // including numeric strings; unresolved CSS var text, invalid values and
      // null come back disabled at upload. Finite cutoffs above 1 can never
      // be beaten by coverage (<= 1), so a float32-exact 2 represents them
      // without rounding MAX_VALUE toward float32 Infinity.
      const alphaCutoff = sceneNormalizeMaterialAlphaCutoff(mat.alphaCutoff, null);
      const cutoffValue = (typeof alphaCutoff === "number" && Number.isFinite(alphaCutoff) && alphaCutoff >= 0)
        ? (alphaCutoff <= 1 ? Math.fround(alphaCutoff) : 2)
        : (["alpha", "additive"].includes(mat.renderPass || mat.blendMode) ? -2 : -1); // BLEND coverage marker; OPAQUE keeps -1.
      gl.uniform1f(uniforms.alphaCutoff, cutoffValue);
      gl.uniform1i(uniforms.unlit, mat.unlit ? 1 : 0);

      // Bind texture maps. Each map uses a dedicated texture unit.
      var textureMaps = textureCache && textureCache._pbrTextureMaps;
      if (!textureMaps) {
        textureMaps = [
          ["texture", { unit: 0 }], ["normalMap", { unit: 1 }],
          ["roughnessMap", { unit: 2 }], ["metalnessMap", { unit: 3 }],
          ["emissiveMap", { unit: 4 }], ["occlusionMap", { unit: 5, hdrOnly: true }],
          ["specularIntensityMap", { descriptor: "specularIntensity", role: "specular-intensity", unit: SCENE_TEXTURE_UNIT_MATERIALS.specularIntensity }],
          ["specularColorMap", { descriptor: "specularColor", role: "specular-color", unit: SCENE_TEXTURE_UNIT_MATERIALS.specularColor }],
          ["thicknessMap", { descriptor: "thickness", role: "data", colorSpace: "linear", unit: SCENE_TEXTURE_UNIT_MATERIALS.thickness }],
        ].map(scenePBRTextureMap);
        if (textureCache) textureCache._pbrTextureMaps = textureMaps;
      }
      for (var ti = 0; ti < textureMaps.length; ti++) {
        var tm = textureMaps[ti];
        if (tm.hdrOnly && !scenePBRHDRIBLAvailable(gl)) continue;
        var descriptor = mat.textureDescriptors && mat.textureDescriptors[tm.descriptor];
        var url = descriptor && typeof descriptor.uri === "string" && descriptor.uri.trim()
          ? descriptor.uri.trim()
          : mat[tm.prop];
        if (sceneWebGLBindDataTextureSlot(gl, mat, tm, descriptor, url, uniforms, selenaPlaceholderTexture, textureCache)) continue;
        var record = url ? scenePBRLoadTexture(gl, url, textureCache, descriptor, tm.role, tm.colorSpace) : null;
        var loaded = Boolean(record && record.texture && record.loaded);
        if (record && !record.loaded && !record.failed) {
          uniforms._lastMaterialTexturesReady = false;
        }
        gl.uniform1i(uniforms[tm.has], loaded ? 1 : 0);
        if (loaded) {
          scenePBRBindTexture(gl, tm.unit, record.texture, record.target);
          gl.uniform1i(uniforms[tm.sampler], tm.unit);
        }
      }
      const lobeReady = { ready: true };
      sceneWebGLSafeUploadPBRLobeUniforms(gl, uniforms, mat, textureCache, lobeReady);
      if (!lobeReady.ready) uniforms._lastMaterialTexturesReady = false;
      uploadCustomUniforms(gl, uniforms, mat.customUniforms);
    }

    function applyBlendMode(gl, renderPass) {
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

    function applyDepthMode(gl, renderPass) {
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
    const _drawListOpaque = [];
    const _drawListAlpha = [];
    const _drawListAdditive = [];
    const _drawListResult = { opaque: _drawListOpaque, alpha: _drawListAlpha, additive: _drawListAdditive };

    // Collect objects into render-pass groups and sort translucent objects
    // by depth (back-to-front). Returns a renderer-scoped scratch object —
    // callers MUST NOT retain the reference across another buildPBRDrawList
    // invocation because the underlying arrays are reused in place.
    function buildPBRDrawList(bundle) {
      const objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      _drawListOpaque.length = 0;
      _drawListAlpha.length = 0;
      _drawListAdditive.length = 0;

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
        } else {
          _drawListOpaque.push(obj);
        }
      }

      // Sort translucent passes back-to-front by depth center.
      _drawListAlpha.sort(scenePBRDepthSort);
      _drawListAdditive.sort(scenePBRDepthSort);

      return _drawListResult;
    }

    function render(bundle, viewport, frameMeta) {
      if (!bundle) {
        return "empty";
      }

      const preparedScene = typeof prepareScene === "function"
        ? prepareScene(bundle, bundle.camera, viewport, lastPreparedScene, {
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

      programPreparation.textureCache = textureCache; programPreparation.placeholder = selenaPlaceholderTexture;
      scenePBRPrepareBundlePrograms(gl, scenePBRPreparationBundle(bundle, frameMeta, canvas.parentNode), programPreparation); if (frameMeta?.warmup) scenePBRPrepareBundlePrograms(gl, scenePBRPreparationBundle(frameMeta.warmup, frameMeta, canvas.parentNode), programPreparation);
      postProcessor = programPreparation.postProcessor;
      if (!scenePBRFrameProgramsReady(gl, program)) return "pending";

      return renderFrame(bundle, viewport, frameMeta, preparedScene);
    }

    function renderFrame(bundle: any, viewport: any, frameMeta: any, preparedScene: any) {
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
        (Array.isArray(bundle.computeParticles) && bundle.computeParticles.length > 0);
      const hasInstancedData = Array.isArray(bundle.instancedMeshes) && bundle.instancedMeshes.length > 0;
      const hasLineData = bundle.worldVertexCount > 0 ||
        (Array.isArray(bundle.surfaces) && bundle.surfaces.some(function(surface) {
          return surface && !(surface.sourceKind === "html" && !surface.textureReady);
        }));
      beginWebGLDirectMeshBufferFrame(bundle);
      if (!scenePBRHasFrameData(hasPBRData, hasPointsData, hasInstancedData, hasLineData, frameMeta, oceanResources) && !(bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.terrain)) && !skyResources.renderer) {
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
      const aspect = Math.max(0.0001, canvas.width / Math.max(1, canvas.height));
      const viewMatrix = scenePBRViewMatrix(cam, scratchViewMatrix);
      const projMatrix = scenePBRProjectionMatrixForCamera(cam, aspect, scratchProjMatrix);
      sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
      prepareRigidMeshBatches(bundle);
      // Shader and crowd time follow the scene; stateful compute retains wall time.
      sceneSelenaFrameTime = frameMeta?.sceneTime ?? performance.now() / 1000;
      sceneSelenaFrameProximity = Math.max(0, Math.min(1, sceneNumber(bundle.cameraProximity, 0)));
      const batchPrograms = scenePBRPrepareBatchPrograms(gl, rigidObjectBatches, {
        crowdProgram, crowdShadowProgram, rigidShadowProgram, rigidShadowProgramFailed,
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
        var lightArray = Array.isArray(bundle.lights) ? bundle.lights : [];
        var sceneBounds = null;
        var shadowMaxPixels = (typeof bundle.shadowMaxPixels === "number") ? bundle.shadowMaxPixels : 0;

        // Collect eligible lights (max 2) first, then negotiate effective
        // cascade counts against the shared texture budget BEFORE creating
        // slots, fitting matrices, or rendering depth passes. Authored lights
        // are never modified; light.shadowCascades is only a request.
        var shadowCandidates = [];
        for (var li = 0; li < lightArray.length && shadowCandidates.length < 2; li++) {
          var light = lightArray[li];
          if (!light || !light.castShadow) continue;
          var kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "";
          var isSpot = kind === "spot";
          if (kind !== "directional" && !isSpot) continue;

          // Validate a spot's one-map projection before it can consume either
          // an authored-order slot or texture budget. Unsupported wide cones
          // and malformed projections therefore cannot crowd out a later
          // valid light.
          var validatedMatrix = null;
          if (isSpot) {
            if (!sceneBounds) sceneBounds = sceneShadowComputeBounds(bundle);
            validatedMatrix = sceneShadowLightSpaceMatrix(light, sceneBounds);
            if (!validatedMatrix) continue;
          }
          shadowCandidates.push({
            lightIndex: li,
            light: light,
            requestedCascades: isSpot
              ? 1
              : Math.max(1, Math.min(4, (light.shadowCascades | 0) || 1)),
            requestedSize: Math.max(256, Math.min(4096, sceneNumber(light.shadowSize, 1024))),
          });
        }

        var negotiatedCounts = shadowCandidates.length > 0
          ? scenePBRNegotiateShadowCascades(
              shadowCandidates.map(function (c) { return c.requestedCascades; }),
              bundle.environment,
              scenePBRMaxTextureUnits(gl))
          : [];

        for (var candIdx = 0; candIdx < shadowCandidates.length; candIdx++) {
          var candidate = shadowCandidates[candIdx];
          var effectiveCascades = negotiatedCounts[candIdx] | 0;
          var candidateSize = resolveShadowSize(candidate.requestedSize, shadowMaxPixels, effectiveCascades);

          // Reallocate per-cascade resources whenever the budget or the
          // authored request changes the effective count. A zero effective
          // count disposes the slot and disables it — no stale resources,
          // no depth passes, no advertised-but-unbindable cascade count.
          if (shadowSlots[candIdx] &&
              (effectiveCascades <= 0 ||
               shadowSlots[candIdx].size !== candidateSize ||
               shadowSlots[candIdx].numCascades !== effectiveCascades)) {
            disposeShadowSlot(gl, shadowSlots[candIdx]);
            shadowSlots[candIdx] = null;
          }
          if (effectiveCascades <= 0) {
            shadowLightIndices[candIdx] = -1;
            continue;
          }
          if (!shadowSlots[candIdx]) {
            shadowSlots[candIdx] = createSceneShadowSlot(gl, candidateSize, effectiveCascades);
          }

          shadowLightIndices[candIdx] = candidate.lightIndex;

          // Fit per-cascade matrices for the EFFECTIVE count: the full
          // camera range (near..far) is re-split into N ranges, and a single
          // remaining cascade uses the legacy full-scene fit, so reduced
          // counts never truncate far coverage.
          if (!sceneBounds) {
            sceneBounds = sceneShadowComputeBounds(bundle);
          }
          computeShadowSlotCascadeMatrices(candidate.light, shadowSlots[candIdx], sceneBounds,
            viewMatrix, cam.fov, aspect, cam.near, cam.far);

          // One depth pass per EFFECTIVE cascade; unbudgeted cascades are
          // never drawn.
          for (var ci2 = 0; ci2 < shadowSlots[candIdx].numCascades; ci2++) {
            var cascade = shadowSlots[candIdx].cascades[ci2];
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
      }

      // --- Main Render Pass ---

      var postEffects = Array.isArray(bundle.postEffects) ? bundle.postEffects : [];
      postEffects = sceneSpecularBloomEffects(bundle, postEffects, "webgl", hasLineData || hasPointsData || !!(bundle.waterSystems && bundle.waterSystems.length) || !!(bundle.environment && (bundle.environment.ocean || bundle.environment.clouds)) || !gl.getExtension("EXT_color_buffer_float"), canvas.parentNode);
      lastPostEffects = postEffects; selectiveBloom = sceneSpecularBloomRequested(postEffects);
      var authoredPostEffects = postEffects.length > 0;
      var postFXMaxPixels = typeof bundle.postFXMaxPixels === "number" ? bundle.postFXMaxPixels : 0;
      var hasTransmission = sceneTransmissionPresent(bundle);
      var transmissionSettings = sceneTransmissionSettings(frameMeta, canvas.parentNode);
      transmissionSettings.screen = transmissionSettings.screen && hasTransmission;
      postEffects = scenePBRSuppressedEdgeEffects(gl, frameMeta, transmissionSettings.screen ? sceneTransmissionEffects(postEffects, bundle.environment) : postEffects);
      const canvasFXAAFallback = scenePBRPostCanvasAntialiasFallback.has(gl) && postEffects.length === 0;
      if (canvasFXAAFallback) {
        postEffects = scenePBRCanvasFXAAEffects;
        postFXMaxPixels = canvas.width * canvas.height;
      }
      var usePostProcessing = postEffects.length > 0;
      frameLinear = usePostProcessing && !canvasFXAAFallback;

      // renderW/renderH reflect the actual render target. When postfx is
      // active with a cap, these may be smaller than canvas dims. All
      // viewport-dependent shader uniforms (u_viewportHeight, etc.) and
      // the main gl.viewport call must use render dims, not canvas dims.
      var renderW = canvas.width;
      var renderH = canvas.height;
      var renderTarget = sceneWebGLRenderTarget(canvas, null);

      if (usePostProcessing) {
        textureCache._sceneTextureEpoch++;
        var scaled = postProcessor.begin(canvas.width, canvas.height, postFXMaxPixels, selectiveBloom, frameLinear);
        renderW = scaled.width;
        renderH = scaled.height;
        renderTarget = Object.assign({}, scaled, { linear: frameLinear });
        var temporalRequested = false, spatialRequested = false;
        for (var postIndex = 0; postIndex < postEffects.length; postIndex++) {
          temporalRequested = temporalRequested || postEffects[postIndex].kind === "taa";
          spatialRequested = spatialRequested || postEffects[postIndex].kind === "fxaa";
        }
        var temporalActive = false;
        if (temporalRequested) {
          temporalActive = postProcessor.prepareTemporal(postEffects, projMatrix, viewMatrix, !hasLineData && (frameMeta?.compositeOverWater !== true), bundle.lights);
          if (temporalActive) sceneMat4MultiplyInto(scratchSelenaViewProjection, projMatrix, viewMatrix);
        } else postProcessor.resetTemporal();
        var antialiasing = temporalActive ? "taa" : temporalRequested || spatialRequested ? "fxaa" : "none";
        if (canvas.parentNode && canvas.parentNode.getAttribute("data-gosx-scene3d-antialiasing") !== antialiasing) canvas.parentNode.setAttribute("data-gosx-scene3d-antialiasing", antialiasing);
      } else if (postProcessor) {
        postProcessor.releaseSpecular();
        postProcessor.resetTemporal();
      }

      sceneWebGLSyncElioGraphs(gl, oceanResources, bundle, cam, textureCache, sceneSelenaFrameTime, false); sceneWebGLInitEngineTextures(textureCache); renderTarget = sceneReflectWebGLBegin(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, target: renderTarget, width: renderW, height: renderH });
      transmissionSettings.screen = transmissionResources.prepare(renderW, renderH, Boolean(renderTarget.hdrSupported), transmissionSettings);
      gl.bindFramebuffer(gl.FRAMEBUFFER, renderTarget.framebuffer);
      // Resize viewport to the render target (scaled when postfx caps are active).
      gl.viewport(0, 0, renderW, renderH);

      // Clear — "transparent" clears to fully transparent for alpha compositing.
      var implicitOutput = frameLinear && !authoredPostEffects;
      var bg = sceneRenderBackground(bundle.background, implicitOutput && renderTarget.hdrSupported ? postEffects[0] : null);
      // RGBA8 cannot store the inverse HDR clear. Mark untouched pixels with
      // zero alpha and restore the authored background in the output pass.
      if (implicitOutput && !renderTarget.hdrSupported) {
        postEffects[0].background = bg.slice();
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
        if (selectiveBloom) gl.clearBufferfv(gl.COLOR, 1, new Float32Array(4));
      }

      var skyState = "none";
      if (bundle.environment && bundle.environment.sky && (frameMeta?.compositeOverWater !== true)) {
        if (!skyResources.renderer) skyResources.renderer = createSceneSkyWebGLRenderer(gl, textureCache, selenaPlaceholderTexture);
        skyState = skyResources.renderer ? skyResources.renderer.draw({ environment: bundle.environment, view: viewMatrix,
          camera: cam, aspect: aspect, linear: frameLinear }) : "unavailable";
      }
      sceneCloudWebGLDraw(skyResources, gl, { environment: bundle.environment, meta: frameMeta, view: viewMatrix, camera: cam, aspect, linear: frameLinear, timeSeconds: performance.now()/1000 });
      if (canvas.parentNode) canvas.parentNode.setAttribute("data-gosx-scene3d-sky", skyState);

      // Camera matrices were already computed above the shadow pass so CSM
      // could build per-cascade frusta; `cam`, `viewMatrix`, `projMatrix`,
      // and `aspect` are still in scope here.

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

      // Refresh the Selena context-injection state (cameraPos/sunDir/
      // sunColor/ambient) — also outside `if (hasPBRData)`, so scenes whose
      // meshes are ALL Selena-dressed still get live context.
      sceneSelenaFrameContextUpdate(cam, bundle, viewMatrix);

      const drawList = hasPBRData ? (preparedScene && preparedScene.pbrPasses
        ? preparedScene.pbrPasses : buildPBRDrawList(bundle)) : null;
      const materials = Array.isArray(bundle.materials) ? bundle.materials : [];
      // Only activate PBR mesh program if there are mesh objects to draw.
      if (hasPBRData) {
      gl.useProgram(program);
      gl.uniformMatrix4fv(uniforms.viewMatrix, false, viewMatrix);
      gl.uniformMatrix4fv(uniforms.projectionMatrix, false, projMatrix);
      gl.uniform3f(uniforms.cameraPosition, cam.x, cam.y, cam.z);

      // Upload exposure and tone mapping mode (disabled when post-processing handles it).
      scenePBRUploadExposure(gl, uniforms, bundle.environment, frameLinear);

      // Upload lights and environment once per frame.
      scenePBRUploadLights(gl, uniforms, bundle.lights, bundle.environment, _frameLightsHash);
      scenePBRUploadEnvironmentMap(gl, uniforms, bundle.environment, textureCache, shadowSlots, shadowLightIndices);

      // Upload shadow map uniforms through the shared Scene3D texture-unit allocator.
      scenePBRUploadShadowUniforms(gl, uniforms, shadowSlots, shadowLightIndices, bundle.lights, bundle.environment, textureCache); sceneWebGLSafeSyncFrameUBO(gl, program, viewMatrix, projMatrix, cam, bundle, frameLinear);

      // Draw opaque pass.
      applyBlendMode(gl, "opaque");
      applyDepthMode(gl, "opaque");
      drawPBRObjectList(gl, drawList.opaque, bundle, materials, frameMeta?.frameRequest);
      } // end if (hasPBRData)
      drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "opaque"); window.__gosx_scene3d_terrain_api?.webgl(terrainResources, gl, { environment: bundle.environment, camera: cam, viewProj: sceneMat4Multiply(projMatrix, viewMatrix), height: renderH, textureCache: textureCache, time: sceneSelenaFrameTime, load: scenePBRLoadTexture, uniforms: scenePBRCacheBaseUniforms, fragment: () => scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE), program: program, mount: canvas.parentNode, prepare: (u, m) => { gl.uniformMatrix4fv(u.viewMatrix, false, viewMatrix); gl.uniformMatrix4fv(u.projectionMatrix, false, projMatrix); gl.uniform3f(u.cameraPosition, cam.x, cam.y, cam.z); scenePBRUploadExposure(gl, u, bundle.environment, frameLinear); scenePBRUploadLights(gl, u, bundle.lights, bundle.environment, _frameLightsHash); scenePBRUploadEnvironmentMap(gl, u, bundle.environment, textureCache, shadowSlots, shadowLightIndices); scenePBRUploadShadowUniforms(gl, u, shadowSlots, shadowLightIndices, bundle.lights, bundle.environment, textureCache); uploadMaterial(gl, u, m, textureCache); } });
      const oceanReflection = sceneReflectWebGL(oceanResources, gl, { environment: bundle.environment, meta: frameMeta, width: renderW, height: renderH, view: viewMatrix, proj: projMatrix, linear: frameLinear, draw: (v = viewMatrix,p = projMatrix) => sceneReflectWebGLDrawOpaque(gl, { program, uniforms, bundle, materials, camera: cam, view: viewMatrix, proj: projMatrix, list: drawList || {opaque: []}, visibility: meshColorVisibility, batches: rigidObjectBatches, draw: (list = []) => drawPBRObjectList(gl, list, bundle, materials) }, v, p) });
      sceneWebGLSyncEngineTextures(textureCache, oceanReflection, null);
      sceneOceanWebGLDraw(oceanResources, gl, { reflection: oceanReflection, environment: bundle.environment, camera: cam, view: viewMatrix, proj: projMatrix, timeSeconds: sceneSelenaFrameTime, quality: frameMeta?.oceanTier,
        meta: frameMeta, aspect, linear: frameLinear, textureCache: textureCache, placeholder: selenaPlaceholderTexture, mount: canvas.parentNode });
      // Shared water must be present in the opaque capture sampled by glass.
      scenePBRCompositePass(gl, frameMeta, renderTarget);
      // The ocean owns a program and texture unit zero. Restore the PBR pass
      // and invalidate material bindings before drawing glass against it.
      gl.useProgram(program); window.__gosx_scene3d_crowd_api?.webgl(gl, { environment: bundle.environment, camera: cam, proj: projMatrix, viewProj: sceneMat4Multiply(projMatrix, viewMatrix), height: renderH, time: bundle.timeSeconds, uniforms: scenePBRCacheBaseUniforms, fragment: () => scenePBRFragmentSourceForContext(gl, SCENE_PBR_FRAGMENT_SOURCE), program: program, mount: canvas.parentNode, textureCache: textureCache, prepare: (u: any, m: any) => { gl.uniformMatrix4fv(u.viewMatrix, false, viewMatrix); gl.uniformMatrix4fv(u.projectionMatrix, false, projMatrix); gl.uniform3f(u.cameraPosition, cam.x, cam.y, cam.z); scenePBRUploadExposure(gl, u, bundle.environment, frameLinear); scenePBRUploadLights(gl, u, bundle.lights, bundle.environment, _frameLightsHash); scenePBRUploadEnvironmentMap(gl, u, bundle.environment, textureCache, shadowSlots, shadowLightIndices); scenePBRUploadShadowUniforms(gl, u, shadowSlots, shadowLightIndices, bundle.lights, bundle.environment, textureCache); uploadMaterial(gl, u, m, textureCache); } }); // Environment.Crowds (crowd-glsl.ts)
      if (bundle.environment && bundle.environment.ocean || scenePBRHasComposite(frameMeta)) textureCache._sceneTextureEpoch++;

      if (transmissionSettings.screen) { transmissionResources.capture(renderTarget); sceneWebGLSyncEngineTextures(textureCache, null, transmissionResources); }
      sceneTransmissionPublish(canvas.parentNode, hasTransmission ? transmissionSettings.screen ? "screen" : "environment" : "none");

      // Draw alpha pass.
      if (drawList && drawList.alpha.length > 0) {
        applyBlendMode(gl, "alpha");
        applyDepthMode(gl, "alpha");
        drawPBRObjectList(gl, drawList.alpha, bundle, materials, frameMeta?.frameRequest);
      }
      drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "alpha");

      // Draw additive pass.
      if (drawList && drawList.additive.length > 0) {
        applyBlendMode(gl, "additive");
        applyDepthMode(gl, "additive");
        drawPBRObjectList(gl, drawList.additive, bundle, materials, frameMeta?.frameRequest);
      }
      drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, "additive");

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
        renderSceneWebGLWorldBundle(gl, scenePBRLineBundle(bundle, renderTarget, frameMeta), renderTarget, lineResources, { meshObjects: false });
      }

      // Draw points entries (after meshes, before post-processing).
      var frameTimeSeconds = performance.now() / 1000;
      activeStaticPointEntries.clear();
      activeStaticPointKeys.clear();
      drawPointsEntries(gl, Array.isArray(bundle.points) ? bundle.points : [], bundle.environment, viewMatrix, projMatrix, sceneSelenaFrameTime, renderH);
      softParticles.beginFrame(renderTarget, renderW, renderH); drawPointsEntries(gl, buildComputePointsEntries(bundle.computeParticles, frameTimeSeconds), bundle.environment, viewMatrix, projMatrix, frameTimeSeconds, renderH);
      releaseInactiveStaticPointBuffers();
      publishWebGLComputeParticleDrawStats();

      sceneReflectWebGLEnd(oceanResources, renderW, renderH);

      // Apply post-processing chain if active.
      if (usePostProcessing && postProcessor) {
        if (temporalActive) postProcessor.temporalMotion(bundle, motionHelpers); exposureGL.apply(renderTarget, renderW, renderH, bundle.environment, cam); var postResult = postProcessor.apply(postEffects, renderW, renderH, canvas.width, canvas.height, cam, { projection: projMatrix, view: viewMatrix, lights: bundle.lights, environment: bundle.environment, camera: cam, viewProj: sceneMat4Multiply(projMatrix,viewMatrix), meta: frameMeta });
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
        // Re-activate the PBR program for the next frame since post-processing
        // switches to its own shader programs.
        gl.useProgram(program);
      } else if (webglRenderTruth().enabled()) {
        // A scene with NO authored post effects publishes an empty chain, not
        // a stale one from a previous bundle. "post-authored=0" and
        // "post-authored=1, post-dispatched=0" must never look alike.
        webglRenderTruthStats.postChain = [];
      }
      sweepWebGLDirectMeshBuffers();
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
	        console.warn("[gosx] Skinned PBR shader compilation failed; skinned objects will use static path.");
	      }
	      return skinnedProgram;
	    }

    function ensureCustomProgram(material, skinned = false) {
      return skinned ? null : scenePBREnsureCustomProgram(gl, customProgramCache, material);
    }

    function ensureSelenaProgram(material, skinned) {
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
    function reportWebGLMeshMaterialFallback(material, skinned) {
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

    function webGLSelenaObjectModelMatrix(obj) {
      if (obj && obj.directVertices === true) {
        return obj.modelMatrix || identityModelMatrix;
      }
      return identityModelMatrix;
    }

    function selenaUniformValue(material, layout, field, owner) {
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
      var def = sceneSelenaUniformDefault(layout, name);
      if (def !== undefined) return def;
      var count = sceneSelenaFloatCount(field && field.type);
      if (count === 16) return identityModelMatrix;
      if (count === 9) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
      return 0;
    }

    function uploadSelenaUniforms(gl, info, material, owner) {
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


    function bindMeshStream(buffer, location, size, data) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    }

    function bindSelenaMeshAttribute(gl, info, name, obj, bundle, offset, count, directVertices) {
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
    function uploadSelenaSkinUniforms(gl, info, obj) {
      var skinUniforms = info && info.skinUniforms;
      if (!skinUniforms) return;
      if (skinUniforms.hasSkin) gl.uniform1i(skinUniforms.hasSkin, 1);
      if (skinUniforms.modelMatrix) {
        gl.uniformMatrix4fv(skinUniforms.modelMatrix, false, obj.modelMatrix || identityModelMatrix);
      }
      sceneUploadSkinJoints(gl, skinUniforms, obj.skin);
    }

    // Bind the a_joints/a_weights attributes for a skinned Selena draw.
    function bindSelenaSkinAttributes(gl, info, obj) {
      var skinAttrs = info && info.skinAttributes;
      if (!skinAttrs) return;
      var vertices = obj && obj.vertices;
      var joints = vertices && vertices.joints;
      var weights = vertices && vertices.weights;
      if (skinAttrs.joints >= 0 && joints) {
        bindMeshStream(jointsBuffer, skinAttrs.joints, 4, joints instanceof Float32Array ? joints : new Float32Array(joints));
      }
      if (skinAttrs.weights >= 0 && weights) {
        bindMeshStream(weightsBuffer, skinAttrs.weights, 4, weights instanceof Float32Array ? weights : new Float32Array(weights));
      }
    }

	    function scenePBRDirectAttribute(vertices, key, count, tupleSize) {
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
    function bindScenePBRDirectIndexBuffer(obj) {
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

    function retireWebGLDirectMeshAttribute(entry, key) {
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

    function retireWebGLDirectMeshEntry(vertices, entry) {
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

    function beginWebGLDirectMeshBufferFrame(bundle) {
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
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ let bytes = 0;
        for (const attribute of Object.values(entry.attributes || {})) bytes += attribute.byteLength || 0;
        if (!entry.retained || vertices._rigidPool !== true ||
            directMeshAttributeEpoch - entry.lastSeenEpoch > 120 ||
            idleEntries >= 64 || idleBytes + bytes > 48 * 1024 * 1024) {
          retireWebGLDirectMeshEntry(vertices, entry);
        } else {
          idleBytes += bytes; idleEntries++;
        }
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ }
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ retainedMeshBufferStats.idleBytes = idleBytes;
      retainedMeshBufferStats.idleEntries = idleEntries;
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

    function bindScenePBRDirectAttribute(obj, key, attrib, size, data) {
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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function boundsOutsideSidePlanes(b, planes) {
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
    // @ts-ignore TS7006 -- raw-source tests parse this as JavaScript.
    function prepareCrowdBatchRecord(obj, planes) {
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

    function prepareRigidMeshBatches(bundle) {
      crowdFrame++;
      prebuiltRigidBatchEpoch++;
      // Small prewarmed palettes stay resident under the hard aggregate cap.
      // Expiring by render-frame age would reintroduce later-wave upload hitches.
      rigidObjectBatches.clear();
      meshColorVisibility.clear();
      rigidFrameDraws = rigidFrameInstances = rigidFrameShadowDraws = 0;
      const materials = bundle.materials || [];
      const planes = extractFrustumPlanesJS(scratchSelenaViewProjection);
      for (const groups of rigidBatchRecords.values()) {
        for (const batch of groups.values()) batch.objects.length = 0;
      }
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
          const required = authoredCount * 16;
          if (!batch.transforms || batch.transforms.length < required ||
              batch.transforms.length > Math.max(64, required * 4)) {
            let capacity = 32;
            while (capacity < required) capacity *= 2;
            batch.transforms = new Float32Array(capacity);
          }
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
            sceneSelenaIsMaterial(mat) || scenePBRHasCustomHooks(mat) || sceneWebGLSelenaSurfaceHook(mat)) continue;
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

    function bindRigidBatchMatrices(batch, attributes) {
      const base = attributes.instanceMatrix;
      if (!(base >= 0)) return false;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploadPackedStream(batch, "transforms", batch.transforms, batch.count * 16));
      bindInstanceMatrixAttributes(base);
      return true;
    }

    function bindInstanceMatrixAttributes(base: number) {
      for (let col = 0; col < 4; col++) {
        gl.enableVertexAttribArray(base + col);
        gl.vertexAttribPointer(base + col, 4, gl.FLOAT, false, 64, col * 16);
        gl.vertexAttribDivisor(base + col, 1);
      }
    }

    function finishRigidBatchMatrices(attributes) {
      for (let col = 0; col < 4; col++) {
        gl.vertexAttribDivisor(attributes.instanceMatrix + col, 0);
        gl.disableVertexAttribArray(attributes.instanceMatrix + col);
      }
    }

    function drawRigidBatchGeometry(batch) {
      const obj = batch.objects[0];
      const indices = bindScenePBRDirectIndexBuffer(obj);
      sceneWebGLSafeDrawInstancedBatch(gl, indices, obj.vertexCount, batch.count);
      // Delegated to webgl-vao-ubo indexed/multi-draw helper when loaded.
    }

    function drawRigidShadowBatch(obj, lightMatrix) {
      const batch = rigidObjectBatches.get(obj);
      if (!batch || batch.count < 2 && !batch.atlas || rigidShadowProgramFailed && !batch.atlas) return false;
      /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ if (!batch.atlas && !rigidShadowProgram) {
        rigidShadowProgram = createSceneShadowProgram(gl, true);
        if (!rigidShadowProgram || rigidShadowProgram.attributes.instanceMatrix < 0) {
          rigidShadowProgramFailed = true;
          return false;
        }
      }
      if (obj !== batch.objects[0]) return true;
      if (batch.motion) prepareCrowdMotionShaders();
      const ip = batch.motion ? crowdMotionShadowProgram : batch.atlas ? crowdShadowProgram : rigidShadowProgram;
      if (!scenePBRPassReady(gl, ip)) return false;
      gl.useProgram(ip.program);
      gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
      const allowed = {};
      allowed[ip.attributes.position] = true;
      if (batch.motion) {
        bindCrowdMotionBatch(batch, ip, allowed);
      } else {
        for (let i = 0; i < 4; i++) allowed[ip.attributes.instanceMatrix + i] = true;
        bindCrowdBatch(batch, ip, allowed);
      }
      sceneDisableUnownedVertexAttribArrays(allowed);
      bindScenePBRDirectAttribute(obj, "positions", ip.attributes.position, 3,
        scenePBRDirectAttribute(obj.vertices, "positions", obj.vertexCount, 3));
      if (!batch.motion) bindRigidBatchMatrices(batch, ip.attributes);
      drawRigidBatchGeometry(batch);
      rigidFrameShadowDraws++;
      if (!batch.motion) finishRigidBatchMatrices(ip.attributes);
      if (batch.motion) finishCrowdMotionBatch(batch, ip); else finishCrowdBatch(batch, ip);
      gl.useProgram(shadowProgram.program);
      return true;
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
        const ip = rigidShadowProgram;
        if (!scenePBRPassReady(gl, ip)) { complete = false; continue; }
        if (!mesh._cachedTransforms) mesh._cachedTransforms = scenePrepareInstancedTransforms(instancedStreamOwner(mesh, i), mesh.transforms);
        const transformData = mesh._cachedTransforms;
        if (!transformData) continue;
        instanceCount = Math.min(instanceCount, sceneInstancedAttributeCapacity(transformData, 16));
        if (instanceCount <= 0) continue;
        gl.useProgram(ip.program); bound = true;
        gl.uniformMatrix4fv(ip.uniforms.lightViewProjection, false, lightMatrix);
        const allowed: any = {};
        allowed[ip.attributes.position] = true;
        for (let c = 0; c < 4; c++) allowed[ip.attributes.instanceMatrix + c] = true;
        const positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0]);
        if (positionCapacity <= 0) continue;
        sceneDisableUnownedVertexAttribArrays(allowed);
        gl.bindBuffer(gl.ARRAY_BUFFER, uploadInstancedStream(mesh, i, "transforms", transformData));
        bindInstanceMatrixAttributes(ip.attributes.instanceMatrix);
        sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, Math.min(geom.vertexCount, positionCapacity), instanceCount, sceneCachedBuffer);
        finishRigidBatchMatrices(ip.attributes);
      }
      if (bound) gl.useProgram(shadowProgram.program);
      return complete;
    }

    function drawRigidPBRBatch(batch, bundle, mat, uploadFrameUniforms, frameRequest) {
      if (batch.motion) prepareCrowdMotionShaders();
      const ip = pbrDetailLobeProgram(mat, batch.motion ? "motion" : batch.atlas ? "crowd" : "instanced", function() {
        return batch.motion ? createScenePBRCrowdMotionProgram(gl, Boolean(mat && mat.detail), true) : createScenePBRInstancedProgram(gl, Boolean(batch.atlas), Boolean(mat && mat.detail), true);
      }) || (batch.motion ? crowdMotionProgram : batch.atlas ? crowdProgram : ensureInstancedProgram());
      if (!scenePBRPassReady(gl, ip) || !batch.motion && ip.attributes.instanceMatrix < 0) return false;
      const obj = batch.objects[0];
      gl.useProgram(ip.program);
      uploadFrameUniforms(ip.uniforms);
      uploadMaterial(gl, ip.uniforms, mat, textureCache);
      if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, ip.uniforms, mat, detailEnabled);
      gl.uniform1i(ip.uniforms.receiveShadow, obj.receiveShadow ? 1 : 0);
      gl.uniform1i(ip.uniforms.hasInstanceColor, 0); sceneWebGLWindUpload(gl, ip, null);
      gl.depthMask(sceneTransmissionDepthWrite(obj, mat, scenePBRObjectRenderPass(obj, mat) === "opaque"));
      const allowed = {};
      for (const [name, size, fallback] of [
        ["position", 3, [0, 0, 0]], ["normal", 3, [0, 1, 0]],
        ["uv", 2, [0, 0]], ["tangent", 4, [1, 0, 0, 1]],
      /* @ts-expect-error TS2538 -- plain JS tuple rows infer a union for the attribute name; runtime checks the location before binding */ ]) {
        const location = ip.attributes[name];
        if (!(location >= 0)) continue;
        /* @ts-expect-error TS2538 -- the [name, size, fallback] row list loses its per-row literal types without `as const`, which is TypeScript-only syntax this plain-JS-executed file cannot use */ allowed[location] = true;
        const key = { position: "positions", normal: "normals", uv: "uvs", tangent: "tangents" }[name];
        if (!bindScenePBRDirectAttribute(obj, key, location, size,
          scenePBRDirectAttribute(obj.vertices, key, obj.vertexCount, size))) {
          gl.disableVertexAttribArray(location);
          if (size === 2) gl.vertexAttrib2f(location, fallback[0], fallback[1]);
          if (size === 3) gl.vertexAttrib3f(location, fallback[0], fallback[1], fallback[2]);
          if (size === 4) gl.vertexAttrib4f(location, fallback[0], fallback[1], fallback[2], fallback[3]);
        }
      }
      if (batch.motion) {
        bindCrowdMotionBatch(batch, ip, allowed);
      } else {
        for (let i = 0; i < 4; i++) allowed[ip.attributes.instanceMatrix + i] = true;
        bindCrowdBatch(batch, ip, allowed);
      }
      sceneDisableUnownedVertexAttribArrays(allowed);
      if (!batch.motion) bindRigidBatchMatrices(batch, ip.attributes);
      drawRigidBatchGeometry(batch);
      if (frameRequest) for (const object of batch.members || batch.objects) frameRequest.record(object.id);
      rigidFrameDraws++;
      rigidFrameInstances += batch.count;
      webglRenderTruthStats.meshDrawn += batch.count;
      if (!batch.motion) finishRigidBatchMatrices(ip.attributes);
      if (batch.motion) finishCrowdMotionBatch(batch, ip); else finishCrowdBatch(batch, ip);
      gl.depthMask(true);
      gl.useProgram(program);
      return true;
    }

    function bindSelenaCustomAttributes(gl, selenaProgram, obj) {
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

    function drawPBRObjectList(gl, objectList, bundle, materials, frameRequest = null) {

      gl.useProgram(program);
      var lastMaterialIndex = -1;
      // Track which program is currently bound so we can switch between
      // the static PBR program and the skinned variant per object.
      var currentProgram = program;       // the static PBR gl program
      var currentAttribs = attribs;
      var currentUniforms = uniforms;

      function uploadFrameUniformsForProgram(targetUniforms) {
        gl.uniformMatrix4fv(targetUniforms.viewMatrix, false, scratchViewMatrix);
        gl.uniformMatrix4fv(targetUniforms.projectionMatrix, false, scratchProjMatrix);
        gl.uniform3f(targetUniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z);

        scenePBRUploadExposure(gl, targetUniforms, bundle.environment, frameLinear);

        scenePBRUploadLights(gl, targetUniforms, bundle.lights, bundle.environment, _frameLightsHash);
        scenePBRUploadEnvironmentMap(gl, targetUniforms, bundle.environment, textureCache, shadowSlots, shadowLightIndices);
        scenePBRUploadShadowUniforms(gl, targetUniforms, shadowSlots, shadowLightIndices, bundle.lights, bundle.environment, textureCache);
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
        const rigidProgram = rigidBatch ? (rigidBatch.motion ? crowdMotionProgram : rigidBatch.atlas ? crowdProgram : rigidBatch.count > 1 ? ensureInstancedProgram() : null) : null;
        if (rigidProgram && (rigidBatch.motion || rigidProgram.attributes.instanceMatrix >= 0)) {
          if (obj !== rigidBatch.objects[0]) continue;
          if (drawRigidPBRBatch(rigidBatch, bundle, mat, uploadFrameUniformsForProgram, frameRequest)) {
            currentProgram = program;
            currentAttribs = attribs;
            currentUniforms = uniforms;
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
          sceneWebGLDrawSelenaTriangles(gl, mat, sceneWebGLObjectReflected(obj, selenaDirectVertices), selenaIndexCount, selenaCount);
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
          if (currentProgram !== customProgram.program) {
            gl.useProgram(customProgram.program);
            currentProgram = customProgram.program;
            currentAttribs = customProgram.attributes;
            currentUniforms = customProgram.uniforms;
            uploadFrameUniformsForProgram(currentUniforms);
            lastMaterialIndex = -1;
          }
        } else if (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) {
          var dp = selectDetailLobeProgram(mat, isSkinned);
          if (!dp || !scenePBRProgramReady(gl, dp.program)) continue;
          if (currentProgram !== dp.program) {
            gl.useProgram(dp.program); currentProgram = dp.program;
            currentAttribs = dp.attributes; currentUniforms = dp.uniforms;
            uploadFrameUniformsForProgram(currentUniforms); lastMaterialIndex = -1;
          }
        } else if (isSkinned) {
          var sp = ensureSkinnedProgram();
          if (sp && currentProgram !== sp.program) {
            gl.useProgram(sp.program);
            currentProgram = sp.program;
            currentAttribs = sp.attributes;
            currentUniforms = sp.uniforms;
            uploadFrameUniformsForProgram(currentUniforms);
            lastMaterialIndex = -1;
          }
          // Fall back to static if skinned program failed to compile.
          if (!sp) isSkinned = false;
        } else if (currentProgram !== program) {
          // Switch back to static PBR program.
          gl.useProgram(program);
          currentProgram = program;
          currentAttribs = attribs;
          currentUniforms = uniforms;
          lastMaterialIndex = -1;
        }

        // Upload material uniforms only when the material changes.
        if (matIndex !== lastMaterialIndex) {
          uploadMaterial(gl, currentUniforms, mat, textureCache); sceneWebGLSafeSyncMaterialUBO(gl, currentProgram, mat, matIndex, textureCache);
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
        const directPositions = directVertices ? scenePBRDirectAttribute(obj.vertices, "positions", count, 3) : null;
        const directNormals = directVertices ? scenePBRDirectAttribute(obj.vertices, "normals", count, 3) : null;
        const directUVs = directVertices ? scenePBRDirectAttribute(obj.vertices, "uvs", count, 2) : null;
        const directTangents = directVertices ? scenePBRDirectAttribute(obj.vertices, "tangents", count, 4) : null;

        // Positions (vec3).
        if (!bindScenePBRDirectAttribute(obj, "positions", currentAttribs.position, 3, directPositions)) {
          const positions = sliceToFloat32(bundle.worldMeshPositions, offset, count, 3, "positions");
          bindMeshStream(positionBuffer, currentAttribs.position, 3, positions);
        }

        // Normals (vec3).
        if (!bindScenePBRDirectAttribute(obj, "normals", currentAttribs.normal, 3, directNormals)) {
          const normals = sliceToFloat32(bundle.worldMeshNormals, offset, count, 3, "normals");
          bindMeshStream(normalBuffer, currentAttribs.normal, 3, normals);
        }

        // UVs (vec2).
        if (bindScenePBRDirectAttribute(obj, "uvs", currentAttribs.uv, 2, directUVs)) {
          // Cached direct attribute bound.
        } else if (bundle.worldMeshUVs && !directVertices) {
          const uvs = sliceToFloat32(bundle.worldMeshUVs, offset, count, 2, "uvs");
          bindMeshStream(uvBuffer, currentAttribs.uv, 2, uvs);
        } else if (currentAttribs.uv >= 0) {
          gl.disableVertexAttribArray(currentAttribs.uv);
          gl.vertexAttrib2f(currentAttribs.uv, 0, 0);
        }

        // Tangents (vec4).
        if (bindScenePBRDirectAttribute(obj, "tangents", currentAttribs.tangent, 4, directTangents)) {
          // Cached direct attribute bound.
        } else if (bundle.worldMeshTangents && !directVertices) {
          const tangents = sliceToFloat32(bundle.worldMeshTangents, offset, count, 4, "tangents");
          bindMeshStream(tangentBuffer, currentAttribs.tangent, 4, tangents);
        } else if (currentAttribs.tangent >= 0) {
          gl.disableVertexAttribArray(currentAttribs.tangent);
          gl.vertexAttrib4f(currentAttribs.tangent, 1, 0, 0, 1);
        }

        window.__gosx_scene3d_asset_ext.uv1.bind?.(gl, currentProgram, obj, mat);
        if (isSkinned && currentAttribs.joints >= 0 && currentAttribs.weights >= 0) {
          var joints = obj.vertices.joints;
          var weights = obj.vertices.weights;

          const directJoints = directVertices ? scenePBRDirectAttribute(obj.vertices, "joints", count, 4) : null;
          const directWeights = directVertices ? scenePBRDirectAttribute(obj.vertices, "weights", count, 4) : null;
          if (!bindScenePBRDirectAttribute(obj, "joints", currentAttribs.joints, 4, directJoints)) {
            bindMeshStream(jointsBuffer, currentAttribs.joints, 4, joints instanceof Float32Array ? joints : new Float32Array(joints));
          }

          if (!bindScenePBRDirectAttribute(obj, "weights", currentAttribs.weights, 4, directWeights)) {
            bindMeshStream(weightsBuffer, currentAttribs.weights, 4, weights instanceof Float32Array ? weights : new Float32Array(weights));
          }
        } else if (currentAttribs.joints >= 0) {
          gl.disableVertexAttribArray(currentAttribs.joints);
          gl.vertexAttrib4f(currentAttribs.joints, 0, 0, 0, 0);
          gl.disableVertexAttribArray(currentAttribs.weights);
          gl.vertexAttrib4f(currentAttribs.weights, 0, 0, 0, 0);
        }

        const directIndexCount = bindScenePBRDirectIndexBuffer(directVertices ? obj : null);
        var reflectedDirect = sceneWebGLObjectReflected(obj, directVertices);
        sceneWebGLBeginReflectedFrontFace(gl, reflectedDirect);
        if (directIndexCount > 0) {
          gl.drawElements(gl.TRIANGLES, directIndexCount, gl.UNSIGNED_INT, 0);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, count);
        }
        sceneWebGLEndReflectedFrontFace(gl, reflectedDirect);
        webglRenderTruthStats.meshDrawn += 1;
          if (frameRequest) frameRequest.record(obj.id);

        // Restore depth mask if overridden by per-object control.
        if (objDepthWriteOverride) {
          // Restore to pass default: opaque = true, others = false.
          var mat2 = materials[sceneNumber(obj.materialIndex, 0)] || null;
          var pass2 = scenePBRObjectRenderPass(obj, mat2);
          gl.depthMask(pass2 === "opaque");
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
    function bindScenePBRDirectShadowCaster(obj, shadowProgram) {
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
        console.warn("[gosx] Points shader compilation failed; points will not render.");
      }
      return pointsProgram;
    }

    // ensurePointsAuthoredGLProgram: compile+link a per-layer GLSL program from
    // entry.customVertex/customFragment. Locations are cached after link completion.
    // Returns the program record or null (fallback to builtin with one console.warn).
    function failPointsAuthoredGLProgram(layerID: string, stage: string) {
      console.warn("[gosx] Points authored " + stage + " failed for layer '" + layerID + "'; falling back to builtin.");
      pointsAuthoredGLPrograms.set(layerID, { failed: true });
      return null;
    }

    function ensurePointsAuthoredGLProgram(entry: any, layerID: any) {
      var vertSrc = typeof entry.customVertex === "string" ? entry.customVertex.trim() : "";
      var fragSrc = typeof entry.customFragment === "string" ? entry.customFragment.trim() : "";
      if (!vertSrc || !fragSrc) return null; var cacheKey = layerID + "\x00" + vertSrc + "\x00" + fragSrc, cached = pointsAuthoredGLPrograms.get(cacheKey);
      if (cached) return cached.failed ? null : scenePBRUsableProgramInfo(cached);
      var vs = scenePBRCompileShader(gl, gl.VERTEX_SHADER, sceneWebGLNormalizeCustomShaderSource(vertSrc));
      if (!vs) return failPointsAuthoredGLProgram(cacheKey, "vertex shader");
      var fs = scenePBRCompileShader(gl, gl.FRAGMENT_SHADER, sceneWebGLNormalizeCustomShaderSource(fragSrc));
      if (!fs) { gl.deleteShader(vs); return failPointsAuthoredGLProgram(cacheKey, "fragment shader"); }
      var prog = scenePBRLinkProgram(gl, vs, fs, "Points authored '" + layerID + "'");
      if (!prog) return failPointsAuthoredGLProgram(cacheKey, "program link");
      var deferred = scenePBRDeferredProgramInfo(gl, prog, () => scenePointsProgramInfo(gl, prog, vs, fs), { vertexShader: vs, fragmentShader: fs });
      pointsAuthoredGLPrograms.set(cacheKey, deferred);
      return deferred;
    }

    // applyPointsAuthoredCustomUniforms: uploads entry.customUniforms to the
    // authored program. Uses the shaderLayout fields to determine byte count;
    // caches uniform locations on the program info object.
    function applyPointsAuthoredCustomUniforms(prog, uniforms, frameTimeSeconds) {
      if (uniforms && typeof uniforms === "object") {
        for (const name of Object.keys(uniforms)) {
          if (name === "time") continue;
          const value = uniforms[name], loc = sceneWebGLCachedUniformLocation(gl, prog, name);
          if (loc == null) continue;
          if (typeof value === "number") sceneSelenaUploadUniform(gl, loc, "float", value);
          else if (Array.isArray(value) || (value && value.buffer instanceof ArrayBuffer)) {
            switch (value.length) {
            case 1: sceneSelenaUploadUniform(gl, loc, "float", value); break;
            case 2: case 3: case 4:
              sceneSelenaUploadUniform(gl, loc, "vec" + value.length, value); break;
            default:
              if (value.length === 9) sceneSelenaUploadUniform(gl, loc, "mat3", new Float32Array(value));
              else if (value.length === 16) sceneSelenaUploadUniform(gl, loc, "mat4", new Float32Array(value));
            }
          }
        }
      }
      // Reserved clock values override authored placeholders on every draw.
      const timeLoc = sceneWebGLCachedUniformLocation(gl, prog, "time");
      if (timeLoc != null && typeof frameTimeSeconds === "number") gl.uniform1f(timeLoc, frameTimeSeconds);
    }

    function disposeComputeParticleSystemRecord(record) {
      if (record && record.system && typeof record.system.dispose === "function") {
        record.system.dispose();
      }
      // Free any dynamic VBOs attached to the persistent compute entry
      // shell. Safe to run even if the entry never got drawn (all three
      // slots will just be undefined). pointsEntryBuffers is keyed by
      // buffer identity so remove there too to keep dispose() idempotent.
      if (record && record.pointsEntry) {
        var ce = record.pointsEntry;
        if (ce._vboPos) { gl.deleteBuffer(ce._vboPos); pointsEntryBuffers.delete(ce._vboPos); ce._vboPos = null; }
        if (ce._vboSizes) { gl.deleteBuffer(ce._vboSizes); pointsEntryBuffers.delete(ce._vboSizes); ce._vboSizes = null; }
        if (ce._vboColors) { gl.deleteBuffer(ce._vboColors); pointsEntryBuffers.delete(ce._vboColors); ce._vboColors = null; }
        record.pointsEntry = null;
      }
    }

    function syncComputeParticleSystems(entries) {
      var activeIds = new Set();
      var records = [];
      var sourceEntries = Array.isArray(entries) ? entries : [];
      for (var i = 0; i < sourceEntries.length; i++) {
        var entry = sourceEntries[i];
        if (!entry || typeof entry !== "object") continue;
        var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-particles-" + i);
        var signature = sceneComputeSystemSignature(entry);
        activeIds.add(id);
        var record = computeParticleSystems.get(id);
        if (!record || record.signature !== signature) {
          disposeComputeParticleSystemRecord(record);
          record = {
            signature: signature,
            system: createSceneParticleSystem(null, entry),
            sourceEntry: entry,
            colorBuffer: null,
          };
          computeParticleSystems.set(id, record);
        } else if (record.system) {
          record.system.entry = entry;
          record.sourceEntry = entry;
        }
        if (record && record.system) {
          records.push(record);
        }
      }
      for (const [id, record] of computeParticleSystems.entries()) {
        if (!activeIds.has(id)) {
          disposeComputeParticleSystemRecord(record);
          computeParticleSystems.delete(id);
        }
      }
      return records;
    }

    function buildComputePointsEntries(entries, timeSeconds) {
      var currentTime = Number.isFinite(timeSeconds) ? timeSeconds : 0;
      var deltaTime = lastComputeParticleTimeSeconds == null
        ? 0
        : Math.max(0, Math.min(0.1, currentTime - lastComputeParticleTimeSeconds));
      lastComputeParticleTimeSeconds = currentTime;
      var records = syncComputeParticleSystems(entries);
      var pointsEntries = [];
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        var system = record.system;
        if (!system) continue;
        system.update(deltaTime, currentTime);
        if (!record.colorBuffer || record.colorBuffer.length !== system.count * 4) {
          record.colorBuffer = new Float32Array(system.count * 4);
        }
        for (var pi = 0; pi < system.count; pi++) {
          var rgbBase = pi * 3;
          var rgbaBase = pi * 4;
          record.colorBuffer[rgbaBase] = system.colors[rgbBase];
          record.colorBuffer[rgbaBase + 1] = system.colors[rgbBase + 1];
          record.colorBuffer[rgbaBase + 2] = system.colors[rgbBase + 2];
          record.colorBuffer[rgbaBase + 3] = system.opacities[pi];
        }
        var material = system.entry && system.entry.material && typeof system.entry.material === "object"
          ? system.entry.material
          : {};
        var emitter = system.entry && system.entry.emitter && typeof system.entry.emitter === "object"
          ? system.entry.emitter
          : {};
        // Reuse the same synthetic entry object across frames. The
        // dynamic VBO helper keys its persistent GL buffers off entry
        // identity (_vboPos / _vboSizes / _vboColors on this object),
        // so rebuilding a fresh object each frame would allocate a new
        // buffer every tick and leak GPU memory. The record persists
        // in computeParticleSystems for the lifetime of the system;
        // stashing the entry on it gives us a stable handle.
        if (!record.pointsEntry) {
          record.pointsEntry = { _dynamic: true };
        }
        var computeEntry = record.pointsEntry;
        var sourceEntry = record.sourceEntry && typeof record.sourceEntry === "object"
          ? record.sourceEntry
          : (system.entry && typeof system.entry === "object" ? system.entry : {});
        computeEntry.id = sourceEntry.id ? sourceEntry.id : ("scene-compute-points-" + i);
        computeEntry.count = system.count;
        computeEntry.color = typeof material.color === "string" ? material.color : "#ffffff";
        computeEntry.style = material.style;
        computeEntry.size = sceneNumber(material.size, 1);
        computeEntry.opacity = 1;
        computeEntry.blendMode = material.blendMode;
        computeEntry.attenuation = !!material.attenuation;
        // Screen-space floor/cap for the synthetic points entry. Attenuation
        // sweeps a sprite's projected size as particles move, and a sprite
        // that dips under a pixel winks frame to frame; the floor is what
        // stops that scintillation without giving up the depth cue.
        computeEntry.minPixelSize = sceneNumber(material.minPixelSize, 0);
        computeEntry.maxPixelSize = sceneNumber(material.maxPixelSize, 0);
        computeEntry.softDistance = sceneNumber(material.softDistance, 0);
        computeEntry.customVertex = typeof sourceEntry.renderVertex === "string" ? sourceEntry.renderVertex : "";
        computeEntry.customFragment = typeof sourceEntry.renderFragment === "string" ? sourceEntry.renderFragment : "";
        computeEntry.customUniforms = sourceEntry.renderUniforms && typeof sourceEntry.renderUniforms === "object"
          ? sourceEntry.renderUniforms
          : null;
        computeEntry.renderShaderLayout = sourceEntry.renderShaderLayout && typeof sourceEntry.renderShaderLayout === "object"
          ? sourceEntry.renderShaderLayout
          : null;
        Object.assign(computeEntry, {_computeParticlesSynthetic: true, parentMatrix: sourceEntry.parentMatrix || null});
        // Model-matrix transform from the emitter: position, rotation, spin.
        // Particles are stored in LOCAL space so the renderer's model matrix
        // applies position + rotation + time-based spin uniformly.
        computeEntry.x = sceneNumber(emitter.x, 0);
        computeEntry.y = sceneNumber(emitter.y, 0);
        computeEntry.z = sceneNumber(emitter.z, 0);
        computeEntry.rotationX = sceneNumber(emitter.rotationX, 0);
        computeEntry.rotationY = sceneNumber(emitter.rotationY, 0);
        computeEntry.rotationZ = sceneNumber(emitter.rotationZ, 0);
        computeEntry.spinX = sceneNumber(emitter.spinX, 0);
        computeEntry.spinY = sceneNumber(emitter.spinY, 0);
        computeEntry.spinZ = sceneNumber(emitter.spinZ, 0);
        computeEntry._cachedPos = system.positions;
        computeEntry._cachedSizes = system.sizes;
        computeEntry._cachedColors = record.colorBuffer;
        pointsEntries.push(computeEntry);
      }
      return pointsEntries;
    }

    // Draw all points entries from the render bundle.
    function drawPointsEntries(gl, pointsArray, environment, viewMatrix, projMatrix, timeSeconds, renderH) {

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

        var px = sceneNumber(entry.x, 0);
        var py = sceneNumber(entry.y, 0);
        var pz = sceneNumber(entry.z, 0);
        var rx = sceneNumber(entry.rotationX, 0);
        var ry = sceneNumber(entry.rotationY, 0);
        var rz = sceneNumber(entry.rotationZ, 0);
        var hasSpin = sceneNumber(entry.spinX, 0) !== 0 || sceneNumber(entry.spinY, 0) !== 0 || sceneNumber(entry.spinZ, 0) !== 0;

        if (hasSpin) {
          // Pinwheel: model = T * R_tilt * R_spin
          // R_spin applied first (local space), then R_tilt orients it.

          // R_spin from spin Euler.
          var spx = sceneNumber(entry.spinX, 0) * timeSeconds;
          var spy = sceneNumber(entry.spinY, 0) * timeSeconds;
          var spz = sceneNumber(entry.spinZ, 0) * timeSeconds;
          sceneEulerMatrixInto(_pointsSpin, spx, spy, spz, 0, 0, 0);
          sceneEulerMatrixInto(_pointsTilt, rx, ry, rz, px, py, pz);
          // model = tilt * spin
          sceneMat4MultiplyInto(_pointsModelMat, _pointsTilt, _pointsSpin);
        } else {
          // No spin — just static rotation + translation.
          sceneEulerMatrixInto(_pointsModelMat, rx, ry, rz, px, py, pz);
        }
        sceneWebGLUploadPointModelMatrix(gl, pp, entry, _pointsTilt, _pointsModelMat);
        var count = sceneNumber(entry.count, 0);
        webglRenderTruthStats.pointInstancesSubmitted += Math.max(0, count);
        if (count <= 0) continue;

        // Blend mode.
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

        // Depth write control.
        var depthWrite = entry.depthWrite !== false && !softPP;
        gl.depthMask(depthWrite);
        gl.depthFunc(gl.LEQUAL);

        // Uniforms.
        gl.uniform1f(pp.uniforms.opacity, clamp01(sceneNumber(entry.opacity, 1)));

        var defaultColorRGBA = sceneColorRGBA(entry.color, [1, 1, 1, 1]);
        gl.uniform4f(pp.uniforms.defaultColor, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1);
        gl.uniform1f(pp.uniforms.defaultSize, sceneNumber(entry.size, 1));
        gl.uniform1i(pp.uniforms.sizeAttenuation, entry.attenuation ? 1 : 0);
        gl.uniform1i(pp.uniforms.pointStyle, scenePointStyleCode(entry.style));
        gl.uniform1f(pp.uniforms.minPixelSize, Math.max(0, sceneNumber(entry.minPixelSize, 0)));
        gl.uniform1f(pp.uniforms.maxPixelSize, Math.max(0, sceneNumber(entry.maxPixelSize, 0)));
        if (softPP) softParticles.bind(softPP, entry);

        sceneWebGLCachePointArrays(entry, count);
        // Positions (vec3) — bind the entry's cached VBO (uploaded once
        // per typed-array lifetime for static points, updated in-place
        // via bufferSubData for dynamic compute particle systems).
        if (!entry._cachedPos) continue;
        var posBuf = entry._dynamic
          ? ensureDynamicPointsVBO(entry, "_vboPos", entry._cachedPos)
          : ensureStaticPointVBO(entry, "_vboPos", "_vboPosSource", entry._cachedPos);
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.enableVertexAttribArray(pp.attributes.position);
        gl.vertexAttribPointer(pp.attributes.position, 3, gl.FLOAT, false, 0, 0);

        // Per-vertex sizes (float).
        var hasSizes = !!entry._cachedSizes;
        gl.uniform1i(pp.uniforms.hasPerVertexSize, hasSizes ? 1 : 0);
        if (hasSizes && pp.attributes.size >= 0) {
          var sizeBuf = entry._dynamic
            ? ensureDynamicPointsVBO(entry, "_vboSizes", entry._cachedSizes)
            : ensureStaticPointVBO(entry, "_vboSizes", "_vboSizesSource", entry._cachedSizes);
          gl.bindBuffer(gl.ARRAY_BUFFER, sizeBuf);
          gl.enableVertexAttribArray(pp.attributes.size);
          gl.vertexAttribPointer(pp.attributes.size, 1, gl.FLOAT, false, 0, 0);
        } else if (pp.attributes.size >= 0) {
          gl.disableVertexAttribArray(pp.attributes.size);
          gl.vertexAttrib1f(pp.attributes.size, sceneNumber(entry.size, 1));
        }

        // Per-vertex colors (vec4 rgba 0-1).
        var hasColors = !!entry._cachedColors;
        gl.uniform1i(pp.uniforms.hasPerVertexColor, hasColors ? 1 : 0);
        if (hasColors && pp.attributes.color >= 0) {
          var colorBuf = entry._dynamic
            ? ensureDynamicPointsVBO(entry, "_vboColors", entry._cachedColors)
            : ensureStaticPointVBO(entry, "_vboColors", "_vboColorsSource", entry._cachedColors);
          gl.bindBuffer(gl.ARRAY_BUFFER, colorBuf);
          gl.enableVertexAttribArray(pp.attributes.color);
          gl.vertexAttribPointer(pp.attributes.color, 4, gl.FLOAT, false, 0, 0);
        } else if (pp.attributes.color >= 0) {
          gl.disableVertexAttribArray(pp.attributes.color);
          gl.vertexAttrib4f(pp.attributes.color, defaultColorRGBA[0], defaultColorRGBA[1], defaultColorRGBA[2], 1);
        }

        gl.drawArrays(gl.POINTS, 0, count);
        // Render truth: an entry that reached this line DREW. Entries skipped
        // above (no compiled program, zero positions) are counted as submitted
        // but not drawn, so "submitted 3 / drawn 0" is readable at a glance.
        webglRenderTruthStats.pointsDrawn += 1;
        webglRenderTruthStats.pointInstancesDrawn += count;
        if (entry._computeParticlesSynthetic) {
          webglComputeParticleDrawStats.drawEntries += 1;
          webglComputeParticleDrawStats.drawInstances += count;
          webglComputeParticleDrawStats.drawCalls += 1;
          if (softPP) webglComputeParticleDrawStats.softDrawCalls += 1;
          if (usedAuthored) {
            webglComputeParticleDrawStats.authoredDrawEntries += 1;
            webglComputeParticleDrawStats.authoredDrawInstances += count;
            webglComputeParticleDrawStats.authoredDrawCalls += 1;
          }
        }
      }

      // Restore state.
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      if (softParticles.used()) textureCache._sceneTextureEpoch++;

      // Switch back to PBR program.
      gl.useProgram(program);
    }

	    // Ensure the instanced PBR program is compiled (lazy init).
	    function ensureInstancedProgram() {
	      if (instancedProgram) return scenePBRUsableProgramInfo(instancedProgram);
	      if (instancedProgramFailed) return null;
	      instancedProgram = createScenePBRInstancedProgram(gl);
	      if (!instancedProgram) {
	        instancedProgramFailed = true;
	        console.warn("[gosx] Instanced PBR shader compilation failed; instanced meshes will not render.");
	      }
	      return instancedProgram;
	    }

    // Look up or generate geometry for an instanced mesh entry.
    function getInstancedGeometry(mesh) {
      var custom = sceneWebGLResolveInstancedBufferGeometry(instancedGeometryCache, mesh, generateInstancedGeometry, { gl: gl, vbos: staticMeshArrayVBOs, owned: pointsEntryBuffers });
      if (custom) return custom;
      var kind = normalizeInstancedGeometryKind(mesh && mesh.kind);
      var size = sceneNumber(mesh && mesh.size, 0);
      var w = sceneNumber(mesh.width, 1);
      var h = sceneNumber(mesh.height, 1);
      var d = sceneNumber(mesh.depth, 1);
      var r = sceneNumber(mesh.radius, 0.5);
      var rt = sceneNumber(mesh.radiusTop, r);
      var rb = sceneNumber(mesh.radiusBottom, r);
      var tube = sceneNumber(mesh.tube, 0.3);
      var s = sceneNumber(mesh.segments, 32);
      var radial = sceneNumber(mesh.radialSegments, 32);
      var tubular = sceneNumber(mesh.tubularSegments, 16);
      var key = kind + ":" + size + ":" + w + ":" + h + ":" + d + ":" + r + ":" + rt + ":" + rb + ":" + tube + ":" + s + ":" + radial + ":" + tubular;
      if (instancedGeometryCache[key]) return instancedGeometryCache[key];
      var geom = generateInstancedGeometry(kind, {
        size: size,
        width: w,
        height: h,
        depth: d,
        radius: r,
        radiusTop: rt,
        radiusBottom: rb,
        tube: tube,
        segments: s,
        radialSegments: radial,
        tubularSegments: tubular,
      });
      instancedGeometryCache[key] = geom;
      return geom;
    }

    function sceneInstancedColorBuffer(mesh: any, count: number, owner: object) {
      if (!mesh || count <= 0) return null;
      if (mesh._cachedInstanceColors && mesh._cachedInstanceColors.length >= count * 4) return mesh._cachedInstanceColors;
      return mesh._cachedInstanceColors = scenePrepareInstancedColors(owner, mesh.colors, count);
    }

    function drawInstancedMeshes(gl, bundle, viewMatrix, projMatrix, renderPass) {
      var meshes = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      if (meshes.length === 0) {
        if (renderPass === "additive") retireInstancedStreams();
        return;
      }

      var ip = ensureInstancedProgram();
      if (!ip) return;

      gl.useProgram(ip.program);

      // Instanced effects obey the same blend/depth passes as ordinary meshes.
      // Previously every batch forced opaque state, hiding actors behind
      // translucent shields and stamping solid disks for contact shadows.
      applyBlendMode(gl, renderPass);
      applyDepthMode(gl, renderPass);

      function uploadInstancedFrame(ip) {
      // Upload per-frame uniforms (camera, lights, fog, shadows).
      gl.uniformMatrix4fv(ip.uniforms.viewMatrix, false, viewMatrix);
      gl.uniformMatrix4fv(ip.uniforms.projectionMatrix, false, projMatrix);
      gl.uniform3f(ip.uniforms.cameraPosition, _frameCam.x, _frameCam.y, _frameCam.z);

      scenePBRUploadExposure(gl, ip.uniforms, bundle.environment, frameLinear);

      scenePBRUploadLights(gl, ip.uniforms, bundle.lights, bundle.environment, _frameLightsHash);
      scenePBRUploadEnvironmentMap(gl, ip.uniforms, bundle.environment, textureCache, shadowSlots, shadowLightIndices);
      scenePBRUploadShadowUniforms(gl, ip.uniforms, shadowSlots, shadowLightIndices, bundle.lights, bundle.environment, textureCache);

      }
      uploadInstancedFrame(ip);
      var materials = Array.isArray(bundle.materials) ? bundle.materials : [];

      for (var i = 0; i < meshes.length; i++) {
        var mesh = meshes[i];
        if (!mesh.transforms) continue;

        // Count is serialized as `count` (legacyProps); `instanceCount` is often
        // absent. Resolve instanceCount→count→0 or the WebGL2 ring renders zero
        // instances.
        var instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
        if (instanceCount <= 0) continue;

        // Generate or retrieve cached geometry for this mesh kind.
        var geom = getInstancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;

        // Upload material uniforms.
        // Engine-VM path uses materialIndex into bundle.materials.
        // Legacy path may have inline color/roughness/metalness.
        var mat = materials[sceneNumber(mesh.materialIndex, 0)] || null;
        if (!mat && mesh.color) {
          // Build an inline material from legacy properties.
          mat = {
            color: mesh.color,
            roughness: sceneNumber(mesh.roughness, 0.5),
            metalness: sceneNumber(mesh.metalness, 0),
          };
        }
        if (scenePBRObjectRenderPass(mesh, mat) !== renderPass) continue;
        var surfaceIP = sceneWebGLSelenaSurfaceProgram(gl, selenaSurfacePrograms, mat, "instanced");
        if (surfaceIP === false) continue;
        ip = surfaceIP || selectInstancedDetailLobeProgram(mat);
        if (!ip) continue;
        gl.useProgram(ip.program); uploadInstancedFrame(ip);
        gl.depthMask(sceneTransmissionDepthWrite(mesh, mat, renderPass === "opaque"));
        uploadMaterial(gl, ip.uniforms, mat, textureCache); sceneWebGLWindUpload(gl, ip, mesh.wind);
        sceneWebGLUploadSelenaSurface(gl, surfaceIP, mat, selenaUniformValue);
        if (mat && mat.detail) sceneWebGLUploadDetail(gl, detailResources, ip.uniforms, mat, detailEnabled);

        // Per-object shadow receive control.
        gl.uniform1i(ip.uniforms.receiveShadow, mesh.receiveShadow ? 1 : 0);

        // Bind per-geometry cached VBOs. Firefox validates all enabled
        // attributes on instanced draws. If an optional generated stream is
        // absent or short, use a constant attribute instead of a zero-length
        // VBO so drawArraysInstanced does not spam vertex-fetch warnings.
        var positionCapacity = bindInstancedVertexAttribute(ip.attributes.position, geom.positions, 3, [0, 0, 0]);
        if (positionCapacity <= 0) continue;
        var drawVertexCount = Math.min(geom.vertexCount, positionCapacity);
        bindInstancedVertexAttribute(ip.attributes.normal, geom.normals, 3, [0, 1, 0]);
        bindInstancedVertexAttribute(ip.attributes.uv, geom.uvs, 2, [0, 0]);
        bindInstancedVertexAttribute(ip.attributes.tangent, geom.tangents, 4, [1, 0, 0, 1]);

        const preparationOwner = instancedStreamOwner(mesh, i);
        if (!mesh._cachedTransforms) mesh._cachedTransforms = scenePrepareInstancedTransforms(preparationOwner, mesh.transforms);
        var transformData = mesh._cachedTransforms;
        if (!transformData) continue;
        instanceCount = Math.min(instanceCount, sceneInstancedAttributeCapacity(transformData, 16));
        if (instanceCount <= 0) continue;

        // WebGL2 culls configured instances by sphere against the CPU frustum.
        // Compact survivors into reusable scratch arrays, then upload through
        // the same retained instance streams. Unconfigured meshes draw all.
        var hasCullConfig = (typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim().length > 0);
        // Fetch full color buffer (indexed by original instance) before compaction.
        var instanceColorData = sceneInstancedColorBuffer(mesh, instanceCount, preparationOwner);
        if (hasCullConfig) {
          var cullRadius = (typeof mesh.cullRadius === "number" && mesh.cullRadius > 0) ? mesh.cullRadius : 2.0;
          var planes = extractFrustumPlanesJS(scratchSelenaViewProjection);
          // Allocate or reuse scratch Float32Arrays.
          var maxTFloats = instanceCount * 16;
          if (!mesh._cpuCullScratchTransforms || mesh._cpuCullScratchTransforms.length < maxTFloats) {
            mesh._cpuCullScratchTransforms = new Float32Array(maxTFloats);
          }
          var scratchT = mesh._cpuCullScratchTransforms;
          var scratchC = null;
          if (instanceColorData) {
            var maxCFloats = instanceCount * 4;
            if (!mesh._cpuCullScratchColors || mesh._cpuCullScratchColors.length < maxCFloats) {
              mesh._cpuCullScratchColors = new Float32Array(maxCFloats);
            }
            scratchC = mesh._cpuCullScratchColors;
          }
          var survivorCount = 0;
          for (var ci = 0; ci < instanceCount; ci++) {
            if (instancePassesCullTest(transformData, ci, planes, cullRadius)) {
              var srcT = ci * 16;
              var dstT = survivorCount * 16;
              for (var fi = 0; fi < 16; fi++) scratchT[dstT + fi] = transformData[srcT + fi];
              if (scratchC) {
                var srcC = ci * 4;
                var dstC = survivorCount * 4;
                scratchC[dstC]     = instanceColorData[srcC];
                scratchC[dstC + 1] = instanceColorData[srcC + 1];
                scratchC[dstC + 2] = instanceColorData[srcC + 2];
                scratchC[dstC + 3] = instanceColorData[srcC + 3];
              }
              survivorCount++;
            }
          }
          instanceCount = survivorCount;
          // If nothing survives, skip the draw entirely.
          if (instanceCount <= 0) continue;

          // The same batch-owned streams serve culled and unculled draws.
          transformData = scratchT.subarray(0, instanceCount * 16);
          instanceColorData = scratchC ? scratchC.subarray(0, instanceCount * 4) : null;
        }

        var hasInstanceColor = !!(instanceColorData && ip.attributes.instanceColor >= 0);
        if (ip.uniforms.hasInstanceColor) {
          gl.uniform1i(ip.uniforms.hasInstanceColor, hasInstanceColor ? 1 : 0);
        }

        var baseLoc = ip.attributes.instanceMatrix;
        if (baseLoc < 0) continue;
        var instancedAllowedAttribs = {};
        if (ip.attributes.position >= 0) instancedAllowedAttribs[ip.attributes.position] = true;
        if (ip.attributes.normal >= 0) instancedAllowedAttribs[ip.attributes.normal] = true;
        if (ip.attributes.uv >= 0) instancedAllowedAttribs[ip.attributes.uv] = true;
        if (ip.attributes.tangent >= 0) instancedAllowedAttribs[ip.attributes.tangent] = true;
        for (var allowedCol = 0; allowedCol < 4; allowedCol++) {
          instancedAllowedAttribs[baseLoc + allowedCol] = true;
        }
        if (hasInstanceColor) {
          instancedAllowedAttribs[ip.attributes.instanceColor] = true;
        }
        sceneDisableUnownedVertexAttribArrays(instancedAllowedAttribs);
        gl.bindBuffer(gl.ARRAY_BUFFER, uploadInstancedStream(mesh, i, "transforms", transformData));

        bindInstanceMatrixAttributes(baseLoc);

        if (hasInstanceColor) bindInstanceColors(ip, uploadInstancedStream(mesh, i, "colors", instanceColorData));

        // Draw instanced.
        sceneWebGLDrawInstancedMeshGeometry(gl, staticMeshArrayVBOs, pointsEntryBuffers, geom, drawVertexCount, instanceCount, sceneCachedBuffer);

        if (hasInstanceColor) finishCrowdBatchColors(ip);
        finishRigidBatchMatrices(ip.attributes);
      }

      // Switch back to regular PBR program.
      gl.useProgram(program);
      if (renderPass === "additive") retireInstancedStreams();
    }
    function selectInstancedDetailLobeProgram(mat: any) {
      return (mat && (mat.detail || sceneWebGLMaterialHasPBRLobeMaps(mat))) ? scenePBRUsableProgramInfo(pbrDetailLobeProgram(mat, "instanced", function() { return createScenePBRInstancedProgram(gl, false, Boolean(mat.detail), true); })) : ensureInstancedProgram();
    }

    function dispose() {
      sceneWebGLDisposeDetail(gl, detailResources);
      sceneWebGLDisposePBRLobeResources(gl, lobeResources);
      if (skyResources.renderer) skyResources.renderer.dispose(); sceneCloudDispose(skyResources);
      if (oceanResources.renderer) oceanResources.renderer.dispose(); terrainResources.dispose?.(); if (oceanResources.fft) oceanResources.fft.dispose(); sceneReflectDispose(oceanResources); sceneWebGLSyncElioGraphs(gl, oceanResources, null, null, textureCache, 0, true);
      skyResources.renderer = null; oceanResources.renderer = null; oceanResources.failed = false;
      transmissionResources.dispose(); window.__gosx_scene3d_crowd_api?.dispose(gl);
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
      gl.deleteBuffer(positionBuffer);
      gl.deleteBuffer(normalBuffer);
      gl.deleteBuffer(uvBuffer);
      gl.deleteBuffer(tangentBuffer);
      gl.deleteBuffer(jointsBuffer);
      gl.deleteBuffer(weightsBuffer);
      gl.deleteTexture(selenaPlaceholderTexture);
      // Free all per-entry points / mesh VBOs allocated by the lazy
      // cache (static + dynamic paths both register here). WeakMap
      // entries for the static caches get GC'd alongside their typed
      // arrays — we just need to free the GL buffers explicitly since
      // WebGLBuffer has no GC hook.
      for (const buf of pointsEntryBuffers) {
        gl.deleteBuffer(buf);
      }
      pointsEntryBuffers.clear();
      instancedStreamRecords.clear();
      rigidBatchRecords.clear(); sceneWebGLSafeDisposeTurbo(gl);
      disposeCrowdResources();
      sceneDisposeJointPalette(gl); window.__gosx_scene3d_asset_ext.uv1.dispose?.(gl);
      meshColorVisibility.clear();
      rigidObjectBatches.clear();
      disposeOwnedProgram(rigidShadowProgram);
      staticPointEntries.clear();
      activeStaticPointEntries.clear();
      staticPointKeyedVBOs.clear();
      activeStaticPointKeys.clear();
      for (const record of computeParticleSystems.values()) {
        disposeComputeParticleSystemRecord(record);
      }
      computeParticleSystems.clear();
      lastComputeParticleTimeSeconds = null;
      if (shadowState.buffer) gl.deleteBuffer(shadowState.buffer);
      textureCache._gosxGeneration.disposed = true; textureCache._gosxGeneration.onResourceReady();
      for (const record of textureCache.values()) {
        if (record) {
          record.disposed = true;
          if (record.image) {
            record.image.onload = null;
            record.image.onerror = null;
          }
        }
        if (record && record.texture) {
          gl.deleteTexture(record.texture);
        }
      }
      textureCache.clear();

      // Clean up shadow resources (all cascades per slot).
      for (var si = 0; si < shadowSlots.length; si++) {
        disposeShadowSlot(gl, shadowSlots[si]);
        shadowSlots[si] = null;
      }

      // Clean up post-processing resources.
      if (postProcessor) {
        postProcessor.dispose();
        postProcessor = null;
      }

      disposeOwnedProgram(shadowProgram);

      // Clean up skinned PBR program.
      disposeOwnedProgram(skinnedProgram);
      skinnedProgram = null;

      // Clean up points program.
      disposeOwnedProgram(pointsProgram);
      pointsProgram = null;
      // Authored points programs own their shader objects independently of the
      // builtin points program. Clear both maps so repeated disposal cannot
      // delete the same GL objects twice or retain failed layer IDs.
      for (const authoredRecord of pointsAuthoredGLPrograms.values()) {
        if (!authoredRecord || authoredRecord.failed) continue;
        disposeOwnedProgram(authoredRecord);
      }
      pointsAuthoredGLPrograms.clear();

      // Clean up instanced PBR program.
      disposeOwnedProgram(instancedProgram);
      instancedProgram = null;
      instancedGeometryCache = {};

      for (const record of customProgramCache.values()) {
        const cp = record && record.program;
        disposeOwnedProgram(cp);
      }
      customProgramCache.clear();
      sceneWebGLDisposeSelenaSurfaces(selenaSurfacePrograms, disposeOwnedProgram);
      scenePBRAuthoredProgramKeys.delete(customProgramCache);

      for (const record of selenaProgramCache.values()) {
        const sp = record && record.program;
        disposeOwnedProgram(sp);
      }
      selenaProgramCache.clear();
      scenePBRAuthoredProgramKeys.delete(selenaProgramCache);

      if (lineProgram && lineResources) {
        disposeSceneWebGLRenderer(gl, lineProgram, lineResources);
      }

      gl.deleteShader(pbrProgram.vertexShader);
      gl.deleteShader(pbrProgram.fragmentShader);
      gl.deleteProgram(program);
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
      var failedTextures = 0;
      var loadedTextures = 0;
      for (const record of textureCache.values()) {
        if (record && record.failed) failedTextures++;
        if (record && record.loaded && !record.placeholder) loadedTextures++;
      }
      return {
        renderer: "webgl",
        crowdPaletteUploads, crowdPaletteBytes, crowdPaletteTextures: crowdAtlasTextures.size,
        fragmentTextureUnits: typeof gl.getParameter === "function"
          ? sceneNumber(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS), 0)
          : 0,
        textureCacheEntries: textureCache.size,
        loadedTextures: loadedTextures,
        failedTextures: failedTextures,
        ibl: Object.assign({
          requested: false,
          active: false,
          state: "not-requested",
          reason: "",
          radianceMipLevels: 0,
        }, uniforms._gosxIBLDiagnostics || {}),
        textureVariantContext: {
          backend: textureVariantContext.backend,
          uploadReady: textureVariantContext.uploadReady,
          tokens: textureVariantContext.tokens.slice(),
        },
        retainedGeometry: webGLRetainedMeshBufferStats(),
        postProcessing: postProcessor && typeof postProcessor.diagnostics === "function"
          ? postProcessor.diagnostics()
          : {
            linearSceneInput: true,
            hdrIntermediate: false,
            intermediateFormat: "unallocated",
            degraded: false,
            degradationReason: "",
          },
      };
    }

    // @ts-ignore TS7006 -- raw-source renderer tests parse this signature as JavaScript.
    function renderSurfaces(bundle, target) {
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
  // @ts-ignore TS7006 -- raw-source renderer tests use JavaScript signatures.
      render: function(bundle, viewport, frameMeta) {
        var token = frameTimer.begin();
        try { return render(bundle, viewport, frameMeta); }
        finally { frameTimer.end(token); }
      },
      getFrameTiming: frameTimer.snapshot,
      pollPerformanceSample: frameTimer.sample,
      getPerformanceTimingStatus: frameTimer.timingStatus,
      suppressedPostFXAddsFXAA: function(kept: boolean) { return scenePBRSuppressedFXAA(gl, kept === true); },
      // The chain the last frame drew from the author's effects, after the atmosphere tier and the draw path dropped what they cannot run.
      // The mount weighs it, not its own chain, to decide whether suppression takes work off the frame. Null before the first frame.
      drawnPostEffects: function() { return lastPostEffects; },
      renderSurfaces: renderSurfaces,
      dispose: function() { frameTimer.dispose(); dispose(); },
      textureReadiness: function() { var pending = 0, failed = 0; textureCache.forEach(function(record: any) { if (record && typeof record === "object") { if (record.failed) failed++; else if (record.loaded === false) pending++; } }); return { pending: pending, failed: failed }; }, diagnostics: diagnostics, iblStatus: function() { return uniforms._gosxIBLDiagnostics || null; }, shaderPrograms: function() { const q = scenePBRCompileContext(gl); return { total: q.total, pending: q.pending.size, failed: q.failed }; },
      type: "webgl-pbr",
      textureVariantContext: textureVariantContext,
    };
  }

  function sceneWebGLCommandSequence(bundle, viewport, previousPrepared) {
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
  const scenePBRCanvasFXAAEffects = [{ kind: "fxaa" }];
  function scenePBRCanvasAntialias(props, capability, ignorePost = false) {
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

  function createScenePBRContext(canvas, props, capability, canvasAlpha = null, ignorePost = false) {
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
      });
      if (gl && scenePBRCanvasAntialias(props, caps, true)) (antialias ? scenePBRMultisampleCanvas : scenePBRPostCanvasAntialiasFallback).add(gl);
      return gl;
    } catch (_error) {
      return null;
    }
  }

  function scenePBRInitialRequestsCrowd(props, state) {
    const rawScene = props && props.scene && typeof props.scene === "object" ? props.scene : null;
    const batches = state && Array.isArray(state.instancedGLBMeshes)
      ? state.instancedGLBMeshes
      : (rawScene && Array.isArray(rawScene.instancedGLBMeshes) ? rawScene.instancedGLBMeshes : []);
    return batches.some(function(batch) {
      return batch && typeof batch.src === "string" && batch.src.trim() &&
        Array.isArray(batch.instances) && batch.instances.some(function(instance) {
          return instance && typeof instance.animation === "string" && instance.animation.trim();
        });
    });
  }

  async function prepareScenePBRInitialRenderer(canvas, props, capability, options) {
    const gl = createScenePBRContext(canvas, props, capability);
    if (!gl) return { gl: null, prepared: false };
    const opts = options || {};
    const owner = await prepareScenePBRInitialPrograms(gl, Object.assign({}, opts, {
      crowd: scenePBRInitialRequestsCrowd(props, opts.state),
    }));
    return { gl, prepared: Boolean(owner), owner };
  }

  // Try to create a PBR renderer. If PBR shader compilation fails,
  // returns null so the caller can use the legacy renderer.
  function createScenePBRRendererOrFallback(gl, canvas, options) {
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
      create: function(canvas, props, capability) {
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

  function sceneSelenaAutoUniformValue(name, time, proximity) {
    if (name === "time") return time;
    if (name === "cameraProximity") return proximity;
    return undefined;
  }
  function sceneWebGLSyncFrameMeta(tc, t, b) { tc.time = t; tc.exposure = sceneNumber(b && b.environment && b.environment.exposure, 1); }
  function sceneWebGLInitEngineTextures(tc) { if (tc) tc._gosxSelenaEngineTextures = { planarReflection: null, opaqueColor: null, opaqueDepth: null }; }
  function sceneWebGLSyncEngineTextures(tc, ref, tr) { var e = tc && tc._gosxSelenaEngineTextures; if (!e) return; if (ref) Object.assign(e, { planarReflection: ref.planar || null, opaqueColor: ref.color || null, opaqueDepth: ref.depth || null }); var tt = tr && tr.texture && tr.texture(); if (tt) e.opaqueColor = tt; }
  function sceneWebGLBindDataTextureSlot(gl, mat, tm, desc, url, uniforms, ph, tc) { if (!url || typeof url !== "string") return false; if (url.indexOf("gosx:data:") === 0) { gl.uniform1i(uniforms[tm.has], typeof sceneDataTextureBind === "function" && sceneDataTextureBind(gl, null, tm.unit, uniforms[tm.sampler], mat, Object.assign({ name: tm.descriptor }, desc), ph) ? 1 : 0); return true; } return sceneWebGLBindElioUrl(gl, tm.unit, uniforms[tm.sampler], uniforms[tm.has], url, tc, ph); }
  function sceneWebGLDirectAttrKey(n) { return n === "position" ? "positions" : n === "normal" ? "normals" : n === "uv" ? "uvs" : n === "tangent" ? "tangents" : ""; }
  function sceneWebGLBindTangents(n, b, dv, run) { if (n !== "tangent" || !b.worldMeshTangents || dv) return false; run(); return true; }
  function sceneWebGLSetDefaultSelenaAttr(gl, loc, n) { if (n === "uv") gl.vertexAttrib2f(loc, 0, 0); else if (n === "tangent") gl.vertexAttrib4f(loc, 1, 0, 0, 1); else gl.vertexAttrib3f(loc, 0, 0, n === "normal" ? 1 : 0); }
  function sceneWebGLDrawSelenaTriangles(gl, mat, ref, idx, cnt) { var rc = Boolean(mat && mat.doubleSided && gl.isEnabled(gl.CULL_FACE)); if (rc) gl.disable(gl.CULL_FACE); sceneWebGLBeginReflectedFrontFace(gl, ref); if (idx > 0) gl.drawElements(gl.TRIANGLES, idx, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, cnt); sceneWebGLEndReflectedFrontFace(gl, ref); if (rc) gl.enable(gl.CULL_FACE); }
  function sceneWebGLCachedUniformLocation(gl, p, n) { var l = p._customUniformLocs || (p._customUniformLocs = Object.create(null)); return n in l ? l[n] : (l[n] = gl.getUniformLocation(p.program, n)); }
  function sceneWebGLSyncElioGraphs(gl, owner, bundle, cam, tc, time, disposeOnly) { var bag = tc ? (tc._gosxElioExports = Object.create(null)) : null, api = window.__gosx_elio_graph; if (disposeOnly || !api?.syncSceneGraphs) { if (owner) owner._gosxElioLastTime = null; api?.syncSceneGraphs?.(owner, null, "webgl2", null, null, true); return; } var prev = owner && owner._gosxElioLastTime, clock = typeof prev === "number" ? Math.max(0, time - prev) : 0, dt = Math.min(0.25, clock); if (owner) owner._gosxElioLastTime = time; var nodePose = function(id: any) { var reg = window.__gosx_scene3d_node_poses; return reg && reg[id] ? reg[id] : null; }; if (bag) Object.assign(bag, api.syncSceneGraphs(owner, bundle?.computeGraphs, "webgl2", { gl: gl, caps: typeof sceneWaterGLFloatCaps !== "undefined" ? sceneWaterGLFloatCaps : null, textureCache: tc, nodePose: nodePose }, { time: time, dt: dt, accumulateDt: clock, cameraX: cam ? Number(cam.x) || 0 : 0, cameraY: cam ? Number(cam.y) || 0 : 0, cameraZ: cam ? Number(cam.z) || 0 : 0, nodePose: nodePose }) || {}, owner?.fft?.exports?.() ? { ocean: owner.fft.exports() } : {}); }
  function sceneWebGLBindElioUrl(gl, unit, samplerLoc, hasLoc, url, tc, ph) { var trimmed = typeof url === "string" ? url.trim() : "", parts = trimmed.startsWith("gosx:elio:") ? trimmed.slice(10).split(":") : trimmed.startsWith("elio:") ? trimmed.slice(5).split(":") : null; if (!parts || parts.length < 2) return false; var exp = tc?._gosxElioExports?.[parts[0]]?.[parts.slice(1).join(":")]; if (hasLoc != null) gl.uniform1i(hasLoc, exp && exp.tex ? 1 : 0); scenePBRBindTexture(gl, unit, (exp && exp.tex) || ph, gl.TEXTURE_2D); if (samplerLoc != null) gl.uniform1i(samplerLoc, unit); return true; }
  function sceneWebGLBindElioTexture(gl, unit, loc, mat, tex, tc, ph) { var n = tex && tex.name, val = typeof sceneSelenaMaterialValue === "function" ? sceneSelenaMaterialValue(mat, n) : (mat?.customUniforms?.[n] ?? mat?.[n]), raw = typeof val === "string" ? val : val && (val.resource || val.ref || val.sceneResource); return sceneWebGLBindElioUrl(gl, unit, loc, null, raw, tc, ph); }
  function sceneWebGLSafeInvalidateVAOBuffer(gl: WebGL2RenderingContext, buffer: WebGLBuffer | null, byteLength?: number): void {
    // @ts-ignore -- resolved from sibling webgl-vao-ubo.ts when bundled.
    if (typeof sceneWebGLInvalidateContextVAOBuffer === "function") sceneWebGLInvalidateContextVAOBuffer(gl, buffer, byteLength);
  }
  function sceneWebGLSafeSyncFrameUBO(gl: WebGL2RenderingContext, program: WebGLProgram, view: Float32Array, proj: Float32Array, cam: any, bundle: any, linear: boolean): void {
    // @ts-ignore -- resolved from sibling webgl-vao-ubo.ts when bundled.
    if (typeof sceneWebGLSyncFrameUBO === "function") sceneWebGLSyncFrameUBO(gl, program, view, proj, cam, bundle, linear);
  }
  function sceneWebGLSafeSyncMaterialUBO(gl: WebGL2RenderingContext, program: WebGLProgram, mat: any, matIndex: number, textureCache: any): void {
    // @ts-ignore -- resolved from sibling webgl-vao-ubo.ts when bundled.
    if (typeof sceneWebGLSyncMaterialUBO === "function") sceneWebGLSyncMaterialUBO(gl, program, mat, matIndex, textureCache);
  }
  function sceneWebGLSafeDrawInstancedBatch(gl: WebGL2RenderingContext, indexCount: number, vertexCount: number, instanceCount: number): void {
    // @ts-ignore -- resolved from sibling webgl-vao-ubo.ts when bundled.
    if (typeof sceneWebGLDrawInstancedBatch === "function") { sceneWebGLDrawInstancedBatch(gl, indexCount, vertexCount, instanceCount); return; }
    if (indexCount > 0) gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
  }
  function sceneWebGLSafeDisposeTurbo(gl: WebGL2RenderingContext): void {
    // @ts-ignore -- resolved from sibling webgl-vao-ubo.ts when bundled.
    if (typeof sceneWebGLDisposeTurboState === "function") sceneWebGLDisposeTurboState(gl);
  }
  function sceneWebGLInstancedTypedArrayEqual(a: any, b: any): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function sceneWebGLInstancedVertsMatch(a: any, b: any): boolean {
    return a.count === b.count && sceneWebGLInstancedTypedArrayEqual(a.positions, b.positions) &&
      sceneWebGLInstancedTypedArrayEqual(a.normals, b.normals) && sceneWebGLInstancedTypedArrayEqual(a.uvs, b.uvs) &&
      sceneWebGLInstancedTypedArrayEqual(a.tangents, b.tangents) && sceneWebGLInstancedTypedArrayEqual(a.indices, b.indices);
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
  // sceneShadowGeometryGeneration reads the generation of a custom caster's resolved geometry; it rises each
  // time the mesh's vertices or indices are rebuilt, so the shadow pass hash sees an edit that moves no matrix.
  function sceneShadowGeometryGeneration(shadowState: any): any {
    var resolve = shadowState && shadowState.instancedGeometry;
    return resolve ? function(mesh: any) { var geom = mesh && mesh.vertices ? resolve(mesh) : null; return geom && geom.generation ? geom.generation : 0; } : undefined;
  }
  // sceneWebGLReleaseInstancedGeometry frees the GL buffers of a custom geometry record that a rebuild replaced.
  function sceneWebGLReleaseInstancedGeometry(rec: any, ctx: any): void {
    var geom = rec && rec.geom, owners = [geom, geom && geom._unindexed];
    for (var oi = 0; oi < owners.length; oi++) {
      var owner = owners[oi];
      if (!owner) continue;
      var arrays = [owner.positions, owner.normals, owner.uvs, owner.tangents];
      for (var ai = 0; ai < arrays.length; ai++) {
        var buf = arrays[ai] && ctx.vbos.get(arrays[ai]);
        if (!buf) continue;
        ctx.gl.deleteBuffer(buf); ctx.owned.delete(buf); ctx.vbos.delete(arrays[ai]);
      }
      var elems = ctx.vbos._elem, elem = owner.indices && elems && elems.get(owner.indices);
      if (elem) { ctx.gl.deleteBuffer(elem); ctx.owned.delete(elem); elems.delete(owner.indices); }
    }
  }
  function sceneWebGLResolveInstancedBufferGeometry(cache: any, mesh: any, gen: any, ctx?: any): any {
    if (!mesh || !mesh.vertices || !mesh.vertices.positions || !(mesh.vertices.count > 0)) return null;
    var v = mesh.vertices, retained = sceneWebGLInstancedRetainsContent(v), epoch = 0;
    var cache = cache, bufCache = cache._buffers || (cache._buffers = new WeakMap()), cached = bufCache.get(v);
    if (sceneWebGLInstancedRecordMatches(cached, v, retained, true)) { cached.seenEpoch = epoch; return cached.geom; }
    var byId = mesh.id ? (cache._byId || (cache._byId = new Map())) : null, prev = byId ? byId.get(mesh.id) : null;
    if (sceneWebGLInstancedRecordMatches(prev, v, retained, false)) { prev.seenEpoch = epoch; bufCache.set(v, prev); return prev.geom; }
    // The geometry changed: retire what it replaces, then build from the current streams.
    if (cached && cached.retired !== true) { cached.retired = true; if (ctx) sceneWebGLReleaseInstancedGeometry(cached, ctx); }
    if (prev && prev !== cached && prev.retired !== true) { prev.retired = true; if (ctx) sceneWebGLReleaseInstancedGeometry(prev, ctx); }
    // Mutable streams are built from the private copy: the generated geometry can alias its
    // input arrays, and GPU buffers are cached by array identity, so aliasing the caller's
    // array would keep serving the old upload after the next in-place edit.
    var snap = retained ? null : sceneWebGLInstancedSnapshot(v);
    var bufGeom = gen("gltf-mesh", { vertices: snap ? Object.assign({}, v, { positions: snap.positions, normals: snap.normals, uvs: snap.uvs, tangents: snap.tangents, indices: snap.indices }) : v });
    var rec: any = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, tangents: v.tangents, indices: v.indices, revision: retained ? v.revision : null, snap: snap, seenEpoch: epoch, retired: false, geom: bufGeom };
    if (bufGeom && typeof bufGeom === "object") bufGeom.generation = cache._generation = (cache._generation | 0) + 1;
    bufCache.set(v, rec);
    if (byId) byId.set(mesh.id, rec);
    return bufGeom;
  }
  function sceneWebGLDrawInstancedMeshGeometry(gl: WebGL2RenderingContext, cacheOwner: WeakMap<object, any>, ownedBuffers: Set<any>, geom: any, vertexCount: number, instanceCount: number, cachedBufferFn: any): void {
    if (geom.indices && geom.indexCount > 0) {
      var elemCache = (cacheOwner as any)._elem || ((cacheOwner as any)._elem = new WeakMap());
      var elemBuf = cachedBufferFn(elemCache, geom.indices, function() { var buf = gl.createBuffer(); ownedBuffers.add(buf); return buf; }, function(buf: any, data: Uint32Array) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, gl.STATIC_DRAW); });
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemBuf);
      gl.drawElementsInstanced(gl.TRIANGLES, geom.indexCount, gl.UNSIGNED_INT, 0, instanceCount);
      return;
    }
    gl.drawArraysInstanced(gl.TRIANGLES, 0, vertexCount, instanceCount);
  }
