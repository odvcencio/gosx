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

  function sceneRigidMembershipScopeKey() {
    const api = window.__gosx_scene3d_model_live_api;
    return api ? api.sceneRigidMembershipScopeKey.apply(null, arguments) : "";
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

  function sceneCommitCrowdPoseUpdates() {
    const api = window.__gosx_scene3d_model_live_api;
    if (api) api.sceneCommitCrowdPoseUpdates.apply(null, arguments);
  }

  // What the motion chunk uses (26w-feature-scene3d-motion-prefix.ts).
  if (typeof sceneLoadMotion !== "undefined") Object.assign(window.__gosx_scene3d_api || (window.__gosx_scene3d_api = {}), {
    loadMotion: sceneLoadMotion, loadMotionFor: sceneLoadMotionFor, sceneApplyModelLivePatch, sceneApplyRigidModelPose, sceneApplyTransitionPatch, sceneCancelEntryTransition, sceneCloneData, sceneCloneTransitionData,
    sceneDefaultTransitionPatch, sceneFindById, sceneMaterialLookup, sceneModelRecords, sceneNormalizeEntryByKind, sceneQuatToEulerXYZ,
    sceneRehydrateModelsAfterCommand, sceneStartEntryTransition, sceneTransitionBuildDelta, sceneTransitionKey,
    sceneTransitionStatePatch, sceneTransitionTimingForPhase,
  });

  Object.assign(window.__gosx_scene3d_api || (window.__gosx_scene3d_api = {}), {
    chooseSceneBackend: typeof chooseSceneBackend === "undefined" ? undefined : chooseSceneBackend,
    createSceneRenderer: typeof createSceneRenderer === "undefined" ? undefined : createSceneRenderer,
    ensurePreferredWebGPUBackend: typeof ensurePreferredWebGPUBackend === "undefined" ? undefined : ensurePreferredWebGPUBackend,
    ensureWebGLFeatureLoaded: typeof ensureWebGLFeatureLoaded === "undefined" ? undefined : ensureWebGLFeatureLoaded,
    requestSceneComputeFeatureIfNeeded: typeof requestSceneComputeFeatureIfNeeded === "undefined" ? undefined : requestSceneComputeFeatureIfNeeded,
    resolveSceneSubFeatureURL: typeof resolveSceneSubFeatureURL === "undefined" ? undefined : resolveSceneSubFeatureURL,
    sceneBackendCapsOf: typeof sceneBackendCapsOf === "undefined" ? undefined : sceneBackendCapsOf,
    sceneCapabilityWebGPUPreference: typeof sceneCapabilityWebGPUPreference === "undefined" ? undefined : sceneCapabilityWebGPUPreference,
    sceneEnvironmentChunkLoader: typeof sceneEnvironmentChunkLoader === "undefined" ? undefined : sceneEnvironmentChunkLoader,
    sceneForcesWebGL: typeof sceneForcesWebGL === "undefined" ? undefined : sceneForcesWebGL,
    sceneHasNavigatorWebGPU: typeof sceneHasNavigatorWebGPU === "undefined" ? undefined : sceneHasNavigatorWebGPU,
    sceneLoadLazyChunks: typeof sceneLoadLazyChunks === "undefined" ? undefined : sceneLoadLazyChunks,
    sceneLoadRendererFeatures: typeof sceneLoadRendererFeatures === "undefined" ? undefined : sceneLoadRendererFeatures,
    sceneNeedsWebGLForWebGPUCoverage: typeof sceneNeedsWebGLForWebGPUCoverage === "undefined" ? undefined : sceneNeedsWebGLForWebGPUCoverage,
    scenePostEffects: typeof scenePostEffects === "undefined" ? undefined : scenePostEffects,
    sceneRenderWithTiming: typeof sceneRenderWithTiming === "undefined" ? undefined : sceneRenderWithTiming,
    sceneRequiresWebGL: typeof sceneRequiresWebGL === "undefined" ? undefined : sceneRequiresWebGL,
    sceneResourceReadings: typeof sceneResourceReadings === "undefined" ? undefined : sceneResourceReadings,
    sceneShaderWarmupSettle: typeof sceneShaderWarmupSettle === "undefined" ? undefined : sceneShaderWarmupSettle,
    settleSceneComputeFeature: typeof settleSceneComputeFeature === "undefined" ? undefined : settleSceneComputeFeature,
    settleSceneDecompressFeature: typeof settleSceneDecompressFeature === "undefined" ? undefined : settleSceneDecompressFeature,
    settleSceneIBLFeature: typeof settleSceneIBLFeature === "undefined" ? undefined : settleSceneIBLFeature,
    applySceneObjectPatch: typeof applySceneObjectPatch === "undefined" ? undefined : applySceneObjectPatch,
    gosxSubscribeSharedSignal: typeof gosxSubscribeSharedSignal === "undefined" ? undefined : gosxSubscribeSharedSignal,
    normalizeSceneControlsMode: typeof normalizeSceneControlsMode === "undefined" ? undefined : normalizeSceneControlsMode,
    normalizeSceneObject: typeof normalizeSceneObject === "undefined" ? undefined : normalizeSceneObject,
    publishPointerSignals: typeof publishPointerSignals === "undefined" ? undefined : publishPointerSignals,
    queueInputSignal: typeof queueInputSignal === "undefined" ? undefined : queueInputSignal,
    sceneBool: typeof sceneBool === "undefined" ? undefined : sceneBool,
    sceneBoundsSize: typeof sceneBoundsSize === "undefined" ? undefined : sceneBoundsSize,
    sceneBundlePointerTarget: typeof sceneBundlePointerTarget === "undefined" ? undefined : sceneBundlePointerTarget,
    sceneCameraMoveStop: typeof sceneCameraMoveStop === "undefined" ? undefined : sceneCameraMoveStop,
    sceneClamp: typeof sceneClamp === "undefined" ? undefined : sceneClamp,
    sceneControlsTarget: typeof sceneControlsTarget === "undefined" ? undefined : sceneControlsTarget,
    sceneCurrentControlCamera: typeof sceneCurrentControlCamera === "undefined" ? undefined : sceneCurrentControlCamera,
    sceneDragViewportMetrics: typeof sceneDragViewportMetrics === "undefined" ? undefined : sceneDragViewportMetrics,
    sceneEventSignalNamespace: typeof sceneEventSignalNamespace === "undefined" ? undefined : sceneEventSignalNamespace,
    sceneIsPlainObject: typeof sceneIsPlainObject === "undefined" ? undefined : sceneIsPlainObject,
    sceneLocalPointerPoint: typeof sceneLocalPointerPoint === "undefined" ? undefined : sceneLocalPointerPoint,
    sceneLowHardware: typeof sceneLowHardware === "undefined" ? undefined : sceneLowHardware,
    sceneMotionRequestFrame: typeof sceneMotionRequestFrame === "undefined" ? undefined : sceneMotionRequestFrame,
    sceneNowMilliseconds: typeof sceneNowMilliseconds === "undefined" ? undefined : sceneNowMilliseconds,
    sceneNumber: typeof sceneNumber === "undefined" ? undefined : sceneNumber,
    scenePickSignalNamespace: typeof scenePickSignalNamespace === "undefined" ? undefined : scenePickSignalNamespace,
    scenePickTargetAtEvent: typeof scenePickTargetAtEvent === "undefined" ? undefined : scenePickTargetAtEvent,
    sceneRaycastPickGroup: typeof sceneRaycastPickGroup === "undefined" ? undefined : sceneRaycastPickGroup,
    sceneRaycastPickBatches: typeof sceneRaycastPickBatches === "undefined" ? undefined : sceneRaycastPickBatches,
    sceneRenderCamera: typeof sceneRenderCamera === "undefined" ? undefined : sceneRenderCamera,
    sceneScreenToRay: typeof sceneScreenToRay === "undefined" ? undefined : sceneScreenToRay,
    sceneTargetInt: typeof sceneTargetInt === "undefined" ? undefined : sceneTargetInt,
    sceneVesselEnabled: typeof sceneVesselEnabled === "undefined" ? undefined : sceneVesselEnabled,
    sceneViewportCamera: typeof sceneViewportCamera === "undefined" ? undefined : sceneViewportCamera,
    sceneViewportValue: typeof sceneViewportValue === "undefined" ? undefined : sceneViewportValue,
    sceneWalkEnabled: typeof sceneWalkEnabled === "undefined" ? undefined : sceneWalkEnabled,
    setSharedSignalValue: typeof setSharedSignalValue === "undefined" ? undefined : setSharedSignalValue,
    appendSceneObjectToBundle: typeof appendSceneObjectToBundle === "undefined" ? undefined : appendSceneObjectToBundle,
    sceneBoundsDepthMetrics: typeof sceneBoundsDepthMetrics === "undefined" ? undefined : sceneBoundsDepthMetrics,
    sceneBundleMaterialIndex: typeof sceneBundleMaterialIndex === "undefined" ? undefined : sceneBundleMaterialIndex,
    sceneCrowdBatchParentObject: typeof sceneCrowdBatchParentObject === "undefined" ? undefined : sceneCrowdBatchParentObject,
    sceneMat4Multiply: typeof sceneMat4Multiply === "undefined" ? undefined : sceneMat4Multiply,
    sceneMeshObjectEffectivelyInvisible: typeof sceneMeshObjectEffectivelyInvisible === "undefined" ? undefined : sceneMeshObjectEffectivelyInvisible,
    sceneObjectMaterialProfile: typeof sceneObjectMaterialProfile === "undefined" ? undefined : sceneObjectMaterialProfile,
    sceneObjectModelMatrix: typeof sceneObjectModelMatrix === "undefined" ? undefined : sceneObjectModelMatrix,
    sceneStampRetainedMeshCSSInput: typeof sceneStampRetainedMeshCSSInput === "undefined" ? undefined : sceneStampRetainedMeshCSSInput,
    sceneTransformMeshBounds: typeof sceneTransformMeshBounds === "undefined" ? undefined : sceneTransformMeshBounds,
    sceneWorldObjectRenderPass: typeof sceneWorldObjectRenderPass === "undefined" ? undefined : sceneWorldObjectRenderPass,
    ensureAnimationFeatureLoaded: typeof ensureAnimationFeatureLoaded === "undefined" ? undefined : ensureAnimationFeatureLoaded,
    gosxSceneEmit: typeof gosxSceneEmit === "undefined" ? undefined : gosxSceneEmit,
    hydrateSceneStateModels: typeof hydrateSceneStateModels === "undefined" ? undefined : hydrateSceneStateModels,
    publishSceneModelHydrationStatus: typeof publishSceneModelHydrationStatus === "undefined" ? undefined : publishSceneModelHydrationStatus,
    sceneAffineDeterminant: typeof sceneAffineDeterminant === "undefined" ? undefined : sceneAffineDeterminant,
    sceneAffineNormalMatrix: typeof sceneAffineNormalMatrix === "undefined" ? undefined : sceneAffineNormalMatrix,
    sceneApplyModelObjectHiddenState: typeof sceneApplyModelObjectHiddenState === "undefined" ? undefined : sceneApplyModelObjectHiddenState,
    sceneCloneHydrationModel: typeof sceneCloneHydrationModel === "undefined" ? undefined : sceneCloneHydrationModel,
    sceneCloneModelAnimations: typeof sceneCloneModelAnimations === "undefined" ? undefined : sceneCloneModelAnimations,
    sceneCloneModelMeshIndices: typeof sceneCloneModelMeshIndices === "undefined" ? undefined : sceneCloneModelMeshIndices,
    sceneCommitImportedModelPose: typeof sceneCommitImportedModelPose === "undefined" ? undefined : sceneCommitImportedModelPose,
    sceneCrowdBatchTouch: typeof sceneCrowdBatchTouch === "undefined" ? undefined : sceneCrowdBatchTouch,
    sceneDestroyStagedModelHydrations: typeof sceneDestroyStagedModelHydrations === "undefined" ? undefined : sceneDestroyStagedModelHydrations,
    sceneGetRetainedBinaryPoseBindings: typeof sceneGetRetainedBinaryPoseBindings === "undefined" ? undefined : sceneGetRetainedBinaryPoseBindings,
    sceneHydrationModels: typeof sceneHydrationModels === "undefined" ? undefined : sceneHydrationModels,
    sceneInstancedGLBHydrationTemplates: typeof sceneInstancedGLBHydrationTemplates === "undefined" ? undefined : sceneInstancedGLBHydrationTemplates,
    sceneInstancedGLBMeshToModels: typeof sceneInstancedGLBMeshToModels === "undefined" ? undefined : sceneInstancedGLBMeshToModels,
    sceneInstancedGLBTints: typeof sceneInstancedGLBTints === "undefined" ? undefined : sceneInstancedGLBTints,
    sceneMatrixTransformInto: typeof sceneMatrixTransformInto === "undefined" ? undefined : sceneMatrixTransformInto,
    sceneModelHasNodeAnimations: typeof sceneModelHasNodeAnimations === "undefined" ? undefined : sceneModelHasNodeAnimations,
    sceneModelHasOwnMorphs: typeof sceneModelHasOwnMorphs === "undefined" ? undefined : sceneModelHasOwnMorphs,
    sceneModelHasSkins: typeof sceneModelHasSkins === "undefined" ? undefined : sceneModelHasSkins,
    sceneModelHasWeightAnimations: typeof sceneModelHasWeightAnimations === "undefined" ? undefined : sceneModelHasWeightAnimations,
    sceneModelHydrationAPI: typeof sceneModelHydrationAPI === "undefined" ? undefined : sceneModelHydrationAPI,
    sceneModelHydrationCounts: typeof sceneModelHydrationCounts === "undefined" ? undefined : sceneModelHydrationCounts,
    sceneModelHydrationIsCurrent: typeof sceneModelHydrationIsCurrent === "undefined" ? undefined : sceneModelHydrationIsCurrent,
    sceneModelHydrationOutcome: typeof sceneModelHydrationOutcome === "undefined" ? undefined : sceneModelHydrationOutcome,
    sceneModelJointScales: typeof sceneModelJointScales === "undefined" ? undefined : sceneModelJointScales,
    sceneModelTransform: typeof sceneModelTransform === "undefined" ? undefined : sceneModelTransform,
    sceneModelTransformMatrix: typeof sceneModelTransformMatrix === "undefined" ? undefined : sceneModelTransformMatrix,
    sceneModelTransformMeshFloats: typeof sceneModelTransformMeshFloats === "undefined" ? undefined : sceneModelTransformMeshFloats,
    sceneModelTransformTangents: typeof sceneModelTransformTangents === "undefined" ? undefined : sceneModelTransformTangents,
    sceneNormalizeDirection: typeof sceneNormalizeDirection === "undefined" ? undefined : sceneNormalizeDirection,
    sceneObjectTransformNormal: typeof sceneObjectTransformNormal === "undefined" ? undefined : sceneObjectTransformNormal,
    sceneOwns: typeof sceneOwns === "undefined" ? undefined : sceneOwns,
  });
