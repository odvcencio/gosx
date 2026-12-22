// GoSX Scene3D WebGPU Sub-Feature — loaded via <script defer>
//
// Pulled out of bootstrap-feature-scene3d.js so pages that only use the
// WebGL renderer (Safari, Firefox on most platforms, any page with
// ForceWebGL) don't have to parse ~108KB of WebGPU code they'll never run.
//
// This sub-feature is loaded by the Go renderer ONLY when navigator.gpu
// is likely to exist (see island renderer emit). It publishes its
// factory to window.__gosx_scene3d_webgpu_api, which the main scene3d
// bundle's stub probe picks up on the next render tick.
//
// All cross-IIFE dependencies are bridged via:
//   - window.__gosx_scene3d_api  (set by main scene3d bundle)
//   - window.__gosx_runtime_api  (set by runtime bundle)
//
// Because this chunk loads AFTER the main scene3d bundle, both APIs are
// guaranteed to be populated by the time this IIFE runs.

(function() {
  "use strict";

  // Bail early if the main scene3d bundle didn't run (e.g., someone
  // loaded this chunk in isolation).
  if (!window.__gosx_scene3d_api) {
    console.warn("[gosx] scene3d-webgpu chunk loaded without main scene3d bundle");
    return;
  }

  var sceneApi = window.__gosx_scene3d_api;
  var sceneSpecularBloomRequested = sceneApi.sceneSpecularBloomRequested;
  var sceneSpecularBloomEffects = sceneApi.sceneSpecularBloomEffects;
  var sceneDetailVariantKey = sceneApi.sceneDetailVariantKey;
  var sceneDetailUniformData = sceneApi.sceneDetailUniformData;
  var sceneDetailTextureRecords = sceneApi.sceneDetailTextureRecords;
  var sceneDetailShaderSource = sceneApi.sceneDetailShaderSource;
  var runtimeApi = window.__gosx_runtime_api || {};

  // --- Scene math / geometry / material helpers used by 16a + 16b.
  // Pulled from window.__gosx_scene3d_api (main bundle export). If any
  // of these are undefined the webgpu renderer will fail at runtime
  // and fall back to webgl — that's the intended failure mode.
  var sceneBool = sceneApi.sceneBool || function(v, d) { return v == null ? d : !!v; };
  var sceneNumber = sceneApi.sceneNumber || function(v, d) { var n = Number(v); return Number.isFinite(n) ? n : d; };
  var sceneTextAtlasURL = sceneApi.sceneTextAtlasURL || function(url) { return url; };
  // Shared material alpha-cutoff normalization used by the WebGPU pack path.
  var sceneNormalizeMaterialAlphaCutoff = sceneApi.sceneNormalizeMaterialAlphaCutoff;
  var scenePostDOMRegionPixelBounds = sceneApi.scenePostDOMRegionPixelBounds || function() { return { mode: "off", bounds: null }; };
  var clamp01 = sceneApi.clamp01 || function(v) { return Math.max(0, Math.min(1, Number(v) || 0)); };
  var SCENE_POST_TONE_MAPPING = sceneApi.SCENE_POST_TONE_MAPPING || "toneMapping";
  var SCENE_POST_BLOOM = sceneApi.SCENE_POST_BLOOM || "bloom";
  var SCENE_POST_VIGNETTE = sceneApi.SCENE_POST_VIGNETTE || "vignette";
  var SCENE_POST_COLOR_GRADE = sceneApi.SCENE_POST_COLOR_GRADE || "colorGrade";
  var SCENE_POST_SSAO = sceneApi.SCENE_POST_SSAO || "ssao";
  var SCENE_POST_DOF = sceneApi.SCENE_POST_DOF || "dof";
  var SCENE_POST_CUSTOM_POST = sceneApi.SCENE_POST_CUSTOM_POST || "customPost";
  var SCENE_POST_FXAA = sceneApi.SCENE_POST_FXAA || "fxaa";
  var scenePrepareInstancedTransforms = sceneApi.scenePrepareInstancedTransforms;
  var scenePrepareInstancedColors = sceneApi.scenePrepareInstancedColors;
  var sceneReliefBindings = sceneApi.sceneReliefBindings;
  var scenePackProbeSH = sceneApi.scenePackProbeSH;
  var sceneColorRGBA = sceneApi.sceneColorRGBA || function() { return [0, 0, 0, 1]; };
  var sceneMat4MultiplyInto = sceneApi.sceneMat4MultiplyInto || function(out, a, b) {
    for (var col = 0; col < 4; col++) {
      for (var row = 0; row < 4; row++) {
        out[col * 4 + row] =
          a[row]      * b[col * 4] +
          a[4 + row]  * b[col * 4 + 1] +
          a[8 + row]  * b[col * 4 + 2] +
          a[12 + row] * b[col * 4 + 3];
      }
    }
    return out;
  };
  var sceneAffineDeterminant = sceneApi.sceneAffineDeterminant || function() { return 1; };
  var sceneAffineNormalMatrix = sceneApi.sceneAffineNormalMatrix;
  var sceneEulerMatrixInto = sceneApi.sceneEulerMatrixInto;
  var scenePointStyleCode = sceneApi.scenePointStyleCode || function() { return 0; };
  var sceneRenderCamera = sceneApi.sceneRenderCamera || function(c) { return c; };
  var sceneMat4Ortho2DView = sceneApi.sceneMat4Ortho2DView;
  var sceneMat4Ortho2DProj = sceneApi.sceneMat4Ortho2DProj;
  var sceneMat4Ortho2DViewProj = sceneApi.sceneMat4Ortho2DViewProj;
  var buildSceneWorldDrawPlan = sceneApi.buildSceneWorldDrawPlan;
  // Frustum-plane extractor lives in 11-scene-math.js (base scene3d bundle);
  // 16a's instanced GPU cull (updateInstancedCullSystems) calls it. Bridge it
  // into this chunk's scope — it is NOT defined in the webgpu chunk itself.
  var extractFrustumPlanesJS = sceneApi.extractFrustumPlanesJS;
  var instancePassesCullTest = sceneApi.instancePassesCullTest;
  var createSceneWorldDrawScratch = sceneApi.createSceneWorldDrawScratch;
  var createSceneThickLineScratch = sceneApi.createSceneThickLineScratch;
  var expandSceneThickLineIntoScratch = sceneApi.expandSceneThickLineIntoScratch;
  var scenePBRDepthSort = sceneApi.scenePBRDepthSort;
  var scenePBRObjectRenderPass = sceneApi.scenePBRObjectRenderPass;
  var scenePBRObjectBlendPass = sceneApi.scenePBRObjectBlendPass;
  var sceneOverlayMode = sceneApi.sceneOverlayMode;
  var sceneOverlaySteps = sceneApi.sceneOverlaySteps;
  var sceneOverlayDepthState = sceneApi.sceneOverlayDepthState;
  var sceneOverlayBias = sceneApi.sceneOverlayBias;
  var sceneTransmissionPublish = sceneApi.sceneTransmissionPublish;
  var sceneTransmissionMaterial = sceneApi.sceneTransmissionMaterial;
  var sceneTransmissionPresent = sceneApi.sceneTransmissionPresent;
  var sceneTransmissionDepthWrite = sceneApi.sceneTransmissionDepthWrite;
  var sceneTransmissionSettings = sceneApi.sceneTransmissionSettings;
  var sceneTransmissionVolume = sceneApi.sceneTransmissionVolume;
  var sceneTransmissionEffects = sceneApi.sceneTransmissionEffects;
  var sceneRenderBackground = sceneApi.sceneRenderBackground;
  var prepareScene = sceneApi.prepareScene || function(ir) { return { ir: ir, pbrPasses: null }; };
  var scenePreparedCommandSequence = sceneApi.scenePreparedCommandSequence || function() { return []; };
  var sceneCachedBuffer = sceneApi.sceneCachedBuffer;
  var scenePBRProjectionMatrix = sceneApi.scenePBRProjectionMatrix;
  var scenePBRProjectionMatrixForCamera = sceneApi.scenePBRProjectionMatrixForCamera;
  var scenePBRViewMatrix = sceneApi.scenePBRViewMatrix;
  var sceneSkyUniformData = sceneApi.sceneSkyUniformData;
  // Selena scene lighting (16c2-scene-selena-lighting) ships in the gated
  // scene3d-selena-lighting chunk, advertised only when a Selena material
  // reads lights, shadows or fog. Until it loads WebGPU supplies none of it.
  var sceneSelenaLightingRequested = false;
  function sceneSelenaFrameLighting(holder, cam, view, bundle, slots, lightIndices, matrices, clip) {
    var api = window.__gosx_scene3d_selena_lighting_api;
    if (!api && !sceneSelenaLightingRequested && typeof sceneApi.loadPresentation === "function") {
      sceneSelenaLightingRequested = true;
      sceneApi.loadPresentation("selena-lighting", "gosxScene3dSelenaLightingUrl", "").catch(function() {});
    }
    return api ? api.frame(holder, cam, view, bundle, slots, lightIndices, matrices, clip) : null;
  }
  function sceneSelenaLightingValue(lighting, field) {
    var api = window.__gosx_scene3d_selena_lighting_api;
    return api ? api.value(lighting, field) : undefined;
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
  var sceneAtmosphereInverse = sceneApi.sceneAtmosphereInverse;
  var sceneAgXSource = sceneApi.sceneAgXSource;
  var sceneAtmospherePostKey = sceneApi.sceneAtmospherePostKey;
  var sceneOceanUniformData = sceneApi.sceneOceanUniformData;
  var sceneSkyPhysicalSource = sceneApi.sceneSkyPhysicalSource || function(kind) { return typeof sceneSkyPhysicalShaderSource === "function" ? sceneSkyPhysicalShaderSource(kind) : ""; };
  var sceneShadowLightSpaceMatrix = sceneApi.sceneShadowLightSpaceMatrix;
  var sceneShadowCascadeBiasScale = sceneApi.sceneShadowCascadeBiasScale || function() { return 1; };
  var sceneShadowComputeBounds = sceneApi.sceneShadowComputeBounds;
  var sceneShadowIsStaticCaster = sceneApi.sceneShadowIsStaticCaster || function() { return false; };
  var sceneShadowStaticLightSpaceMatrix = sceneApi.sceneShadowStaticLightSpaceMatrix || function() { return null; };
  var sceneShadowMaskKey = sceneApi.sceneShadowMaskKey || function() { return 0; };
  var sceneShadowStaticKey = sceneApi.sceneShadowStaticKey || function() { return 0; };
  var generateInstancedGeometry = sceneApi.generateInstancedGeometry;
  var normalizeInstancedGeometryKind = sceneApi.normalizeInstancedGeometryKind;
  var resolvePostFXFactor = sceneApi.resolvePostFXFactor || function() { return 1; };
  var resolveShadowSize = sceneApi.resolveShadowSize || function(s) { return s; };
  // sceneIsNumericTypedArray: typed-array guard used by drawPointsEntries in
  // 16a to validate entry.positions / sizes / colors before caching them.
  // Exported from __gosx_scene3d_api by 10-runtime-scene-core.js; fall back
  // to an ArrayBuffer.isView check if the main bundle is somehow older.
  var sceneIsNumericTypedArray = sceneApi.sceneIsNumericTypedArray || function(value) {
    return value != null &&
      typeof value === "object" &&
      typeof value.length === "number" &&
      typeof ArrayBuffer !== "undefined" &&
      typeof ArrayBuffer.isView === "function" &&
      ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) !== "[object DataView]";
  };
  var notifySceneTextureLoaded = sceneApi.notifySceneTextureLoaded;
  // createSceneParticleSystem + sceneComputeSystemSignature are defined
  // by 16b-scene-compute.js concatenated into this same IIFE below —
  // no bridge needed.

  // Adapter + device probe result shared with the main bundle. The
  // probe is asynchronous: when this chunk first runs, the probe may
  // still be pending. We re-call the function each time we need the
  // result so sceneWebGPUAvailable reflects the current probe state,
  // not a snapshot taken at chunk-load time.
  //
  // The probe owns the lifecycle of both the adapter AND the device
  // (see 16z-scene-webgpu-probe.js). The renderer in 16a reuses the
  // probed device instead of requesting its own, which is what lets
  // the factory be synchronous and guarantees we never taint the
  // canvas with a WebGPU context for a device that doesn't actually
  // work.
  function _externalProbe() {
    if (typeof window.__gosx_scene3d_webgpu_probe === "function") {
      return window.__gosx_scene3d_webgpu_probe();
    }
    return { adapter: null, device: null, ready: false };
  }

  function sceneWebGPUDiagnostics() {
    if (typeof window.__gosx_scene3d_webgpu_diagnostics === "function") {
      return window.__gosx_scene3d_webgpu_diagnostics();
    }
    var probe = _externalProbe();
    return {
      ready: !!(probe && probe.ready),
      adapterAvailable: !!(probe && probe.adapter),
      deviceAvailable: !!(probe && probe.device),
      supportedFeatures: Array.isArray(probe && probe.supportedFeatures) ? probe.supportedFeatures.slice() : [],
      requestedFeatures: Array.isArray(probe && probe.requestedFeatures) ? probe.requestedFeatures.slice() : [],
      requiredFeatures: Array.isArray(probe && probe.requiredFeatures) ? probe.requiredFeatures.slice() : [],
      requiredLimits: probe && probe.requiredLimits || {},
      adapterLimits: probe && probe.limits || {},
      deviceLimits: {},
      adapterInfo: probe && probe.adapterInfo || {},
      error: probe && probe.error || "",
      lost: probe && probe.lost || null,
      probeOptions: probe && probe.probeOptions || {},
    };
  }

  // --- file 16a (scene-webgpu.js) is concatenated next, followed by 16b.
