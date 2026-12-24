  // Core side of the parts that load on demand. Only the split chunk has this
  // file: bootstrap.js keeps every part inline. The mount awaits the parts a
  // scene uses (mount-parts.ts) before it calls any of these.
  var sceneSplitParts = true;

  function setupSceneBuiltInControls() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.setupSceneBuiltInControls.apply(null, arguments) : { controller: null, dispose() {} };
  }

  function applySceneControlsCamera() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.applySceneControlsCamera.apply(null, arguments) : undefined;
  }

  function sceneControlsApplyOrbit() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.sceneControlsApplyOrbit.apply(null, arguments) : false;
  }

  function sceneFlyCamera() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.sceneFlyCamera.apply(null, arguments) : arguments[1];
  }

  function sceneOrbitCamera() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.sceneOrbitCamera.apply(null, arguments) : arguments[1];
  }

  function sceneOrbitStateFromCamera() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.sceneOrbitStateFromCamera.apply(null, arguments) : null;
  }

  function syncSceneControlsFromCamera() {
    const api = window.__gosx_scene3d_controls_api;
    return api ? api.syncSceneControlsFromCamera.apply(null, arguments) : undefined;
  }

  function setupScenePickInteractions() {
    const api = window.__gosx_scene3d_input_api;
    return api ? api.setupScenePickInteractions.apply(null, arguments) : { getSnapshot() { return null; }, dispose() {} };
  }

  function setupSceneDragInteractions() {
    const api = window.__gosx_scene3d_input_api;
    return api ? api.setupSceneDragInteractions.apply(null, arguments) : { dispose() {} };
  }

  function setupSceneGizmoDragInteractions() {
    const api = window.__gosx_scene3d_input_api;
    return api ? api.setupSceneGizmoDragInteractions.apply(null, arguments) : { dispose() {} };
  }

  function createSceneStatsOverlay() {
    const api = window.__gosx_scene3d_overlays_api;
    return api ? api.createSceneStatsOverlay.apply(null, arguments) : null;
  }

  function sceneMountInspector() {
    const api = window.__gosx_scene3d_overlays_api;
    return api ? api.sceneMountInspector.apply(null, arguments) : null;
  }

  // Without the host chunk the page keeps the canvas and reports why.
  async function sceneOffscreenWorkerPlan() {
    const api = window.__gosx_scene3d_offscreen_host_api;
    return api ? api.sceneOffscreenWorkerPlan.apply(null, arguments) : { backend: "", url: "", fallbackReason: "offscreen-worker-unavailable" };
  }

  function sceneCreateOffscreenWorkerRoute(canvas, plan) {
    const api = window.__gosx_scene3d_offscreen_host_api;
    return api ? api.sceneCreateOffscreenWorkerRoute.apply(null, arguments)
      : { canvas, worker: null, backend: "main-thread", fallbackReason: (plan && plan.fallbackReason) || "", ownsCanvas: false, failed: false, ready: Promise.resolve(false) };
  }

  function sceneDisposeOffscreenWorkerRoute() {
    const api = window.__gosx_scene3d_offscreen_host_api;
    return api ? api.sceneDisposeOffscreenWorkerRoute.apply(null, arguments) : Promise.resolve();
  }

  // The mount calls these only for a canvas that a worker owns.
  function sceneForwardWorkerInput() {
    return window.__gosx_scene3d_offscreen_host_api.sceneForwardWorkerInput.apply(null, arguments);
  }

  function sceneOffscreenRendererStandIn() {
    return window.__gosx_scene3d_offscreen_host_api.sceneOffscreenRendererStandIn.apply(null, arguments);
  }

  function sceneWorkerWarmupSettle() {
    return window.__gosx_scene3d_offscreen_host_api.sceneWorkerWarmupSettle.apply(null, arguments);
  }

  // Model records exist only after hydration has loaded the model chunk, so
  // without it each of these has nothing to work on.
  function sceneApplyModelSkinPose() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneApplyModelSkinPose.apply(null, arguments) : undefined;
  }

  function sceneRegisterStaticModelLiveRecord() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneRegisterStaticModelLiveRecord.apply(null, arguments) : undefined;
  }

  function scenePrepareModelSkinPlayback() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.scenePrepareModelSkinPlayback.apply(null, arguments) : undefined;
  }

  function sceneHasActiveModelAnimations() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneHasActiveModelAnimations.apply(null, arguments) : false;
  }

  function sceneAdvanceModelAnimations() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneAdvanceModelAnimations.apply(null, arguments) : false;
  }

  function sceneApplyModelLivePatch() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneApplyModelLivePatch.apply(null, arguments) : false;
  }

  function sceneApplyModelLiveEvent() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneApplyModelLiveEvent.apply(null, arguments) : false;
  }

  function sceneStaticModelHydrationKey() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneStaticModelHydrationKey.apply(null, arguments) : "";
  }

  function sceneReusableStaticModelHydration() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneReusableStaticModelHydration.apply(null, arguments) : null;
  }

  function sceneRigidInstanceHydrationEligible() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneRigidInstanceHydrationEligible.apply(null, arguments) : false;
  }

  function sceneRigidInstanceHydrationKey() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneRigidInstanceHydrationKey.apply(null, arguments) : "";
  }

  function sceneReusableRigidInstance() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneReusableRigidInstance.apply(null, arguments) : null;
  }

  function scenePrepareRigidInstancePatch() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.scenePrepareRigidInstancePatch.apply(null, arguments) : null;
  }

  function sceneCommitRigidInstancePatch() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneCommitRigidInstancePatch.apply(null, arguments) : undefined;
  }

  function sceneUpdateRigidInstancePoses() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneUpdateRigidInstancePoses.apply(null, arguments) : false;
  }

  function sceneUpdateRigidInstanceMotion() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneUpdateRigidInstanceMotion.apply(null, arguments) : false;
  }

  function sceneRigidMembershipDescriptor() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneRigidMembershipDescriptor.apply(null, arguments) : null;
  }

  function sceneReconcileRigidInstanceMembership() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneReconcileRigidInstanceMembership.apply(null, arguments) : null;
  }

  // Crowd agents are hydrated model objects too, so the same chunk batches them.
  function sceneCrowdBatchPartition() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneCrowdBatchPartition.apply(null, arguments) : arguments[1];
  }

  function sceneAppendCrowdBatchRecords() {
    const api = window.__gosx_scene3d_model_live_api;
    if (api) api.sceneAppendCrowdBatchRecords.apply(null, arguments);
  }

  function sceneCrowdBatchTouch() {
    const api = window.__gosx_scene3d_model_live_api;
    if (api) api.sceneCrowdBatchTouch.apply(null, arguments);
  }

  function scenePrepareCrowdColors() {
    const api = window.__gosx_scene3d_model_live_api;
    if (api) api.scenePrepareCrowdColors.apply(null, arguments);
  }

  // What the motion chunk uses (26w-feature-scene3d-motion-prefix.ts).
  if (typeof sceneLoadMotion !== "undefined") Object.assign(window.__gosx_scene3d_api || (window.__gosx_scene3d_api = {}), {
    loadMotion: sceneLoadMotion, loadMotionFor: sceneLoadMotionFor, sceneApplyModelLivePatch, sceneApplyRigidModelPose, sceneApplyTransitionPatch, sceneCancelEntryTransition, sceneCloneData, sceneCloneTransitionData,
    sceneDefaultTransitionPatch, sceneFindById, sceneMaterialLookup, sceneModelRecords, sceneNormalizeEntryByKind, sceneQuatToEulerXYZ,
    sceneRehydrateModelsAfterCommand, sceneStartEntryTransition, sceneTransitionBuildDelta, sceneTransitionKey,
    sceneTransitionStatePatch, sceneTransitionTimingForPhase,
  });

  if (typeof chooseSceneBackend !== "undefined") Object.assign(window.__gosx_scene3d_api || (window.__gosx_scene3d_api = {}), {
    chooseSceneBackend,
    createSceneRenderer,
    ensurePreferredWebGPUBackend,
    ensureWebGLFeatureLoaded,
    requestSceneComputeFeatureIfNeeded,
    resolveSceneSubFeatureURL,
    sceneBackendCapsOf,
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
    applySceneObjectPatch,
    gosxSubscribeSharedSignal,
    normalizeSceneControlsMode,
    normalizeSceneObject,
    publishPointerSignals,
    queueInputSignal,
    sceneBool,
    sceneBoundsSize,
    sceneBundlePointerTarget,
    sceneCameraMoveStop,
    sceneClamp,
    sceneControlsTarget,
    sceneCurrentControlCamera,
    sceneDragViewportMetrics,
    sceneEventSignalNamespace,
    sceneIsPlainObject,
    sceneLocalPointerPoint,
    sceneLowHardware,
    sceneMotionRequestFrame,
    sceneNowMilliseconds,
    sceneNumber,
    scenePickSignalNamespace,
    scenePickTargetAtEvent,
    sceneRaycastPickGroup,
    sceneRaycastPickBatches,
    sceneRenderCamera,
    sceneScreenToRay,
    sceneTargetInt,
    sceneVesselEnabled,
    sceneViewportCamera,
    sceneViewportValue,
    sceneWalkEnabled,
    setSharedSignalValue,
    appendSceneObjectToBundle,
    sceneBoundsDepthMetrics,
    sceneBundleMaterialIndex,
    sceneCrowdBatchParentObject,
    sceneMat4Multiply,
    sceneMeshObjectEffectivelyInvisible,
    sceneObjectMaterialProfile,
    sceneObjectModelMatrix,
    sceneStampRetainedMeshCSSInput,
    sceneTransformMeshBounds,
    sceneWorldObjectRenderPass,
    ensureAnimationFeatureLoaded,
    gosxSceneEmit,
    hydrateSceneStateModels,
    publishSceneModelHydrationStatus,
    sceneAffineDeterminant,
    sceneAffineNormalMatrix,
    sceneApplyModelObjectHiddenState,
    sceneCloneHydrationModel,
    sceneCloneModelAnimations,
    sceneCloneModelMeshIndices,
    sceneCrowdBatchTouch,
    sceneDestroyStagedModelHydrations,
    sceneHydrationModels,
    sceneInstancedGLBHydrationTemplates,
    sceneInstancedGLBMeshToModels,
    sceneInstancedGLBTints,
    sceneMatrixTransformInto,
    sceneModelHasNodeAnimations,
    sceneModelHasOwnMorphs,
    sceneModelHasSkins,
    sceneModelHasWeightAnimations,
    sceneModelHydrationAPI,
    sceneModelHydrationCounts,
    sceneModelHydrationIsCurrent,
    sceneModelHydrationOutcome,
    sceneModelJointScales,
    sceneModelTransform,
    sceneModelTransformMatrix,
    sceneModelTransformMeshFloats,
    sceneModelTransformTangents,
    sceneNormalizeDirection,
    sceneObjectTransformNormal,
    sceneOwns,
  });
