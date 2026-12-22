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

  Object.assign(window.__gosx_scene3d_api || (window.__gosx_scene3d_api = {}), {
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
  });
