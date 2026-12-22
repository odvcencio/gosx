// Scene3D offscreen rendering host: the page's route to a worker-owned canvas
// and the host the worker draws with. Loaded only by scenes that set
// OffscreenWorker. Core publishes the helpers below
// (26d1-feature-scene3d-parts-bridge.ts).

(function() {
  "use strict";

  const {
    chooseSceneBackend,
    createSceneRenderer,
    ensurePreferredWebGPUBackend,
    ensureWebGLFeatureLoaded,
    requestSceneComputeFeatureIfNeeded,
    resolveSceneSubFeatureURL,
    sceneBackendCapsOf,
    sceneBool,
    sceneCapabilityWebGPUPreference,
    sceneEnvironmentChunkLoader,
    sceneForcesWebGL,
    sceneHasNavigatorWebGPU,
    sceneLoadLazyChunks,
    sceneLoadRendererFeatures,
    sceneNeedsWebGLForWebGPUCoverage,
    scenePostEffects,
    sceneRenderWithTiming,
    sceneRequiresWebGL,
    sceneResourceReadings,
    sceneShaderWarmupSettle,
    settleSceneComputeFeature,
    settleSceneDecompressFeature,
    settleSceneIBLFeature,
  } = window.__gosx_scene3d_api;
