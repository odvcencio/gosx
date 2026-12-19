// GoSX Scene3D WebGL Sub-Feature — loaded on demand
//
// Pulled out of bootstrap-feature-scene3d.js so a WebGPU-capable browser
// never downloads the WebGL2 renderer it will never run. A Chromium Scene3D
// page used to fetch BOTH backends and draw with one of them.
//
// 20-scene-mount.js fetches this chunk in three cases:
//   1. The mount path resolves WebGL as the chosen backend. Safari and
//      Firefox on most platforms land here, and so does any page that sets
//      ForceWebGL, RequireWebGL or PreferWebGL.
//   2. A WebGPU page loses its GPU device, or hits a persistent frame error,
//      and the fallback ladder steps down to WebGL.
//   3. A water scene needs the WebGL2 water runtime.
// See ensureWebGLFeatureLoaded and settlePreferredWebGLBackend in
// 20-scene-mount.js.
//
// All cross-IIFE dependencies are bridged below, the same way
// 26e-feature-scene3d-webgpu-prefix.js bridges the WebGPU chunk. Two window
// namespaces carry them:
//   - window.__gosx_scene3d_api           (base scene3d chunk)
//
// This chunk always loads AFTER the base scene3d chunk, so that namespace is
// populated by the time this IIFE runs.
//
// Adding a new reference from 16-scene-webgl.js to a base symbol REQUIRES a
// new bridge line here. Without it the browser throws ReferenceError on the
// first WebGL frame, and no test in this repo can see that without a real
// GPU. Verify with the free-identifier scan described in
// 16c-scene-shared-pbr.js.

(function() {
  "use strict";

  // Bail early if the base scene3d chunk did not run. Someone loaded this
  // chunk in isolation, and none of the bridges below can resolve.
  if (!window.__gosx_scene3d_api) {
    console.warn("[gosx] scene3d-webgl chunk loaded without main scene3d bundle");
    return;
  }

  var sceneApi = window.__gosx_scene3d_api;
  var sceneSpecularBloomRequested = sceneApi.sceneSpecularBloomRequested;
  var sceneSpecularBloomEffects = sceneApi.sceneSpecularBloomEffects;
  var sceneDetailVariantKey = sceneApi.sceneDetailVariantKey;
  var sceneDetailUniformData = sceneApi.sceneDetailUniformData;
  var sceneDetailTextureRecords = sceneApi.sceneDetailTextureRecords;
  var sceneDetailShaderSource = sceneApi.sceneDetailShaderSource;

  // --- Primitives and scalar helpers (10-runtime-primitives.js,
  // 10-runtime-scene-core.js, 11-scene-math.js, 15a-scene-postfx-shared.js).
  var sceneBool = sceneApi.sceneBool || function(v, d) { return v == null ? d : !!v; };
  var sceneNumber = sceneApi.sceneNumber || function(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; };
  var sceneTextAtlasURL = sceneApi.sceneTextAtlasURL || function(url) { return url; };
  var scenePostDOMRegionPixelBounds = sceneApi.scenePostDOMRegionPixelBounds || function() { return { mode: "off", bounds: null }; };
  var clamp01 = sceneApi.clamp01 || function(v) { return Math.max(0, Math.min(1, Number(v) || 0)); };
  var sceneFiniteNumber = sceneApi.sceneFiniteNumber || function(v, d) {
    return typeof v === "number" && isFinite(v) ? v : d;
  };
  var scenePrepareInstancedTransforms = sceneApi.scenePrepareInstancedTransforms;
  var scenePrepareInstancedColors = sceneApi.scenePrepareInstancedColors;
  var scenePrepareCrowdColors = sceneApi.scenePrepareCrowdColors;
  var sceneReliefBindings = sceneApi.sceneReliefBindings;
  var scenePackProbeSH = sceneApi.scenePackProbeSH;
  var sceneColorRGBA = sceneApi.sceneColorRGBA || function() { return [0, 0, 0, 1]; };
  var sceneMat4Multiply = sceneApi.sceneMat4Multiply;
  var sceneMat4MultiplyInto = sceneApi.sceneMat4MultiplyInto;
  var sceneAffineDeterminant = sceneApi.sceneAffineDeterminant || function() { return 1; };
  var sceneAffineNormalMatrix = sceneApi.sceneAffineNormalMatrix;
  var sceneEulerMatrixInto = sceneApi.sceneEulerMatrixInto;
  var sceneRenderCamera = sceneApi.sceneRenderCamera || function(c) { return c; };
  var scenePointStyleCode = sceneApi.scenePointStyleCode || function() { return 0; };
  var sceneIsNumericTypedArray = sceneApi.sceneIsNumericTypedArray || function(value) {
    return value != null &&
      typeof value === "object" &&
      typeof value.length === "number" &&
      typeof ArrayBuffer !== "undefined" &&
      typeof ArrayBuffer.isView === "function" &&
      ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) !== "[object DataView]";
  };
  var sceneCanvasAlpha = sceneApi.sceneCanvasAlpha || function() { return true; };
  var notifySceneTextureLoaded = sceneApi.notifySceneTextureLoaded;

  // --- Culling (11-scene-math.js). The WebGL2 CPU-cull fallback calls both.
  var extractFrustumPlanesJS = sceneApi.extractFrustumPlanesJS;
  var instancePassesCullTest = sceneApi.instancePassesCullTest;

  // --- Material identity (13-scene-material.js).
  var normalizeSceneMaterialKind = sceneApi.normalizeSceneMaterialKind;
  var sceneMaterialProfileKey = sceneApi.sceneMaterialProfileKey;

  // --- Draw planning (15b-scene-planner.js).
  var prepareScene = sceneApi.prepareScene || function(ir) { return { ir: ir, pbrPasses: null }; };
  var scenePreparedCommandSequence = sceneApi.scenePreparedCommandSequence || function() { return []; };
  var sceneCachedBuffer = sceneApi.sceneCachedBuffer;

  // --- Backend registry (15c-scene-backend-registry.js). The tail of
  // 16-scene-webgl.js registers the "webgl" backend on it when this chunk
  // finishes loading.
  var sceneBackendRegistry = sceneApi.sceneBackendRegistry;

  // --- Legacy vertex-color WebGL renderer. It no longer needs a bridge:
  // 16e-scene-webgl-legacy.js now ships in this chunk, so createSceneWebGLRenderer,
  // createSceneWebGLProgram, createSceneWebGLResources, disposeSceneWebGLRenderer
  // and renderSceneWebGLWorldBundle are lexical here. Re-declaring them as
  // `var x = sceneApi.x` would overwrite the hoisted function declarations with
  // undefined, because both live in this one IIFE scope.

  // --- Typed float coercion (10-runtime-scene-core.js). Mesh and animation
  // normalization call it on every backend, so it stayed in the base chunk
  // while the renderer that also calls it moved here.
  var sceneTypedFloatArray = sceneApi.sceneTypedFloatArray;

  // --- Camera helpers (10-runtime-scene-core.js) and draw planning
  // (15-scene-draw-plan.js, 13-scene-material.js). The legacy renderer in
  // 16e reads all of these; they had no consumer outside the base IIFE
  // until 16e moved into this chunk.
  var sceneCameraEquivalent = sceneApi.sceneCameraEquivalent;
  var sceneOrthographicBounds = sceneApi.sceneOrthographicBounds;
  var buildSceneWorldDrawPlan = sceneApi.buildSceneWorldDrawPlan;
  var createSceneWorldDrawScratch = sceneApi.createSceneWorldDrawScratch;
  var createSceneThickLineScratch = sceneApi.createSceneThickLineScratch;
  var expandSceneThickLineIntoScratch = sceneApi.expandSceneThickLineIntoScratch;
  var compareSceneWorldPassEntries = sceneApi.compareSceneWorldPassEntries;
  var sceneWorldObjectRenderPass = sceneApi.sceneWorldObjectRenderPass;
  var sceneWorldObjectRenderable = sceneApi.sceneWorldObjectRenderable;
  var sceneFallbackMaterialData = sceneApi.sceneFallbackMaterialData;
  var sceneMaterialEmissive = sceneApi.sceneMaterialEmissive;
  var sceneMaterialOpacity = sceneApi.sceneMaterialOpacity;
  // --- Alpha-mask cutoff (13-scene-material.js). uploadMaterial normalizes
  // mat.alphaCutoff on every upload; without this bridge line the WebGL
  // chunk fails on the first material it uploads.
  var sceneNormalizeMaterialAlphaCutoff = sceneApi.sceneNormalizeMaterialAlphaCutoff;
  var sceneMaterialShaderData = sceneApi.sceneMaterialShaderData;

  // --- Water clock (10-runtime-scene-core.js). The WebGL2 water runtime
  // shares the fixed clock with the WebGPU runtime.
  var sceneWaterAdvanceClock = sceneApi.sceneWaterAdvanceClock;
  var sceneWaterResetClock = sceneApi.sceneWaterResetClock;

  // --- Compute particles. WebGL drives the CPU particle path through the same
  // system objects WebGPU uses. 16b-scene-compute.js now ships in
  // bootstrap-feature-scene3d-compute.js, which the mount fetches only for a
  // scene that declares particles or instanced meshes, and which can land
  // after this chunk. Resolve at CALL time: a load-time snapshot would freeze
  // `undefined` and the first particle frame would throw.
  function createSceneParticleSystem(device, entry) {
    var api = window.__gosx_scene3d_api;
    if (!api || typeof api.createSceneParticleSystem !== "function") {
      return null;
    }
    return api.createSceneParticleSystem(device, entry);
  }

  function sceneComputeSystemSignature(entry) {
    var api = window.__gosx_scene3d_api;
    if (!api || typeof api.sceneComputeSystemSignature !== "function") {
      return "";
    }
    return api.sceneComputeSystemSignature(entry);
  }

  // --- Post-FX scalars (15a-scene-postfx-shared.js). The texture-unit table
  // and the Radiance HDR decoder are lexical in this chunk now: 15a1 and 16b-
  // scene-hdr.js ship here, beside the only renderer that reads them.
  var resolvePostFXFactor = sceneApi.resolvePostFXFactor || function() { return 1; };
  var resolveShadowSize = sceneApi.resolveShadowSize || function(s) { return s; };

  // --- Backend-agnostic PBR helpers (16c-scene-shared-pbr.js). These stayed
  // in the base chunk because 15b, 10-runtime-scene-core and the WebGPU chunk
  // read them too.
  var SCENE_POST_TONE_MAPPING = sceneApi.SCENE_POST_TONE_MAPPING || "toneMapping";
  var SCENE_POST_BLOOM = sceneApi.SCENE_POST_BLOOM || "bloom";
  var SCENE_POST_VIGNETTE = sceneApi.SCENE_POST_VIGNETTE || "vignette";
  var SCENE_POST_COLOR_GRADE = sceneApi.SCENE_POST_COLOR_GRADE || "colorGrade";
  var SCENE_POST_SSAO = sceneApi.SCENE_POST_SSAO || "ssao";
  var SCENE_POST_DOF = sceneApi.SCENE_POST_DOF || "dof";
  var SCENE_POST_CUSTOM_POST = sceneApi.SCENE_POST_CUSTOM_POST || "customPost";
  var SCENE_POST_FXAA = sceneApi.SCENE_POST_FXAA || "fxaa";
  var scenePBRViewMatrix = sceneApi.scenePBRViewMatrix;
  var sceneSkyUniformData = sceneApi.sceneSkyUniformData;
  // Selena scene lighting (16c2-scene-selena-lighting) ships in the gated
  // scene3d-selena-lighting chunk, advertised only when a Selena material
  // reads lights, shadows or fog. Until it loads, and on every other page,
  // WebGL keeps supplying the classic context inputs itself: cameraPos, sunDir
  // (toward the first directional light), its color times intensity, ambient.
  var sceneSelenaLightingRequested = false;
  function sceneSelenaLightingAPI() {
    var api = window.__gosx_scene3d_selena_lighting_api;
    if (!api && !sceneSelenaLightingRequested && typeof sceneApi.loadPresentation === "function") {
      sceneSelenaLightingRequested = true;
      sceneApi.loadPresentation("selena-lighting", "gosxScene3dSelenaLightingUrl", "").catch(function() {});
    }
    return api;
  }
  function sceneSelenaFrameLighting(holder, cam, view, bundle, slots, lightIndices, matrices, clip) {
    var api = sceneSelenaLightingAPI();
    if (api) return api.frame(holder, cam, view, bundle, slots, lightIndices, matrices, clip);
    var out = holder._gosxSelenaClassic || (holder._gosxSelenaClassic = { cameraPos: [0, 0, 0], sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0, 0, 0] });
    var lights = bundle && Array.isArray(bundle.lights) ? bundle.lights : [], env = (bundle && bundle.environment) || {};
    var physical = String(env.lightModel || "").trim().toLowerCase() === "physical";
    var ch = function(c) { return !physical ? c : c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    out.cameraPos[0] = sceneNumber(cam && cam.x, 0); out.cameraPos[1] = sceneNumber(cam && cam.y, 0); out.cameraPos[2] = sceneNumber(cam && cam.z, 0);
    out.sunDir[0] = 0; out.sunDir[1] = 1; out.sunDir[2] = 0; out.sunColor[0] = 1; out.sunColor[1] = 1; out.sunColor[2] = 1;
    for (var i = 0; i < lights.length; i++) {
      var light = lights[i] || {};
      if (String(light.kind || "").toLowerCase() !== "directional") continue;
      var dx = sceneNumber(light.directionX, 0), dy = sceneNumber(light.directionY, -1), dz = sceneNumber(light.directionZ, 0);
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1, rgba = sceneColorRGBA(light.color, [1, 1, 1, 1]), intensity = sceneNumber(light.intensity, 1);
      out.sunDir[0] = -dx / len; out.sunDir[1] = -dy / len; out.sunDir[2] = -dz / len;
      out.sunColor[0] = ch(rgba[0]) * intensity; out.sunColor[1] = ch(rgba[1]) * intensity; out.sunColor[2] = ch(rgba[2]) * intensity;
      break;
    }
    var ambient = sceneColorRGBA(env.ambientColor, [1, 1, 1, 1]), ambientIntensity = sceneNumber(env.ambientIntensity, 0);
    out.ambient[0] = ch(ambient[0]) * ambientIntensity; out.ambient[1] = ch(ambient[1]) * ambientIntensity; out.ambient[2] = ch(ambient[2]) * ambientIntensity;
    holder._gosxSelenaLighting = null;
    return out;
  }
  function sceneSelenaLightingValue(lighting, field) {
    var api = window.__gosx_scene3d_selena_lighting_api, name = field && field.name;
    if (api) return api.value(lighting, field);
    return lighting && field.class === "context" && (name === "cameraPos" || name === "sunDir" || name === "sunColor" || name === "ambient") ? lighting[name] : undefined;
  }
  function sceneSelenaShadowMapSlot(lighting, texture) {
    var api = window.__gosx_scene3d_selena_lighting_api, engine = texture && texture.engine;
    if (api) return api.shadowSlot(lighting, texture);
    return engine === "shadowMap0" || engine === "shadowMap1" ? null : undefined;
  }
  var sceneSkyPhysicalParams = sceneApi.sceneSkyPhysicalParams;
  var sceneSkyPhysicalShaderSource = sceneApi.sceneSkyPhysicalShaderSource;
  var sceneAtmosphereQuality = sceneApi.sceneAtmosphereQuality;
  var sceneOceanReflections = sceneApi.sceneOceanReflections;
  var sceneReflectDispose = sceneApi.sceneReflectDispose;
  var sceneReflectOpaqueList = sceneApi.sceneReflectOpaqueList;
  var sceneReflectionMatrices = sceneApi.sceneReflectionMatrices;
  var sceneSkyClouds = sceneApi.sceneSkyClouds;
  var sceneCloudDispose = sceneApi.sceneCloudDispose;
  var sceneCloudUniformData = sceneApi.sceneCloudUniformData;
  var sceneAtmosphereBundle = sceneApi.sceneAtmosphereBundle;
  var sceneAtmosphereEffects = sceneApi.sceneAtmosphereEffects;
  var sceneAtmospherePostUniforms = sceneApi.sceneAtmospherePostUniforms;
  var sceneAgXSource = sceneApi.sceneAgXSource;
  var sceneAtmospherePostKey = sceneApi.sceneAtmospherePostKey;
  var sceneOceanUniformData = sceneApi.sceneOceanUniformData;
  var sceneSkyPhysicalSource = sceneApi.sceneSkyPhysicalSource || function(kind) { return typeof sceneSkyPhysicalShaderSource === "function" ? sceneSkyPhysicalShaderSource(kind) : ""; };
  var scenePBRProjectionMatrixForCamera = sceneApi.scenePBRProjectionMatrixForCamera;
  var sceneShadowLightSpaceMatrix = sceneApi.sceneShadowLightSpaceMatrix;
  var sceneShadowCascadeBiasScale = sceneApi.sceneShadowCascadeBiasScale || function() { return 1; };
  var sceneShadowComputeBounds = sceneApi.sceneShadowComputeBounds;
  var sceneShadowIsStaticCaster = sceneApi.sceneShadowIsStaticCaster || function() { return false; };
  var sceneShadowStaticLightSpaceMatrix = sceneApi.sceneShadowStaticLightSpaceMatrix || function() { return null; };
  var sceneShadowMaskKey = sceneApi.sceneShadowMaskKey || function() { return 0; };
  var sceneShadowStaticKey = sceneApi.sceneShadowStaticKey || function() { return 0; };
  var scenePBRObjectRenderPass = sceneApi.scenePBRObjectRenderPass;
  var scenePBRObjectBlendPass = sceneApi.scenePBRObjectBlendPass;
  var sceneOverlayMode = sceneApi.sceneOverlayMode;
  var sceneOverlaySteps = sceneApi.sceneOverlaySteps;
  var sceneOverlayBias = sceneApi.sceneOverlayBias;
  var sceneInstancedPassMatches = sceneApi.sceneInstancedPassMatches;
  var sceneTransmissionPublish = sceneApi.sceneTransmissionPublish;
  var sceneTransmissionMaterial = sceneApi.sceneTransmissionMaterial;
  var sceneTransmissionPresent = sceneApi.sceneTransmissionPresent;
  var sceneTransmissionDepthWrite = sceneApi.sceneTransmissionDepthWrite;
  var sceneTransmissionSettings = sceneApi.sceneTransmissionSettings;
  var sceneTransmissionVolume = sceneApi.sceneTransmissionVolume;
  var sceneTransmissionEffects = sceneApi.sceneTransmissionEffects;
  var sceneRenderBackground = sceneApi.sceneRenderBackground;
  var scenePBRDepthSort = sceneApi.scenePBRDepthSort;
  var generateInstancedGeometry = sceneApi.generateInstancedGeometry;
  var normalizeInstancedGeometryKind = sceneApi.normalizeInstancedGeometryKind;
  var hashLightContent = sceneApi.hashLightContent;
  var hashEnvironmentContent = sceneApi.hashEnvironmentContent;

  // --- file 16 (scene-webgl.js) is concatenated next.
