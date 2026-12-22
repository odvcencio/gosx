// Scene3D picking, object drag and gizmo drag, loaded on demand by scenes that use it.
// Core publishes the helpers below (26d1-feature-scene3d-parts-bridge.ts).

(function() {
  "use strict";

  const {
    sceneBool, sceneBoundsSize, sceneBundlePointerTarget, sceneClamp, sceneDragViewportMetrics,
    sceneEventSignalNamespace, sceneLocalPointerPoint, scenePickSignalNamespace,
    scenePickTargetAtEvent, sceneRaycastPickBatches, sceneRaycastPickGroup, sceneScreenToRay, sceneTargetInt, sceneNumber, sceneGizmoAxes,
    publishPointerSignals, queueInputSignal,
  } = window.__gosx_scene3d_api;
  const {
    sceneDragMatchesActivePointer, sceneLocalPointerSample, scenePointerCanStartDrag,
  } = window.__gosx_scene3d_controls_api;
