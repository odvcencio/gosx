// Scene3D camera controls, loaded on demand by scenes that use it.
// Core publishes the helpers below (26d1-feature-scene3d-parts-bridge.ts).

(function() {
  "use strict";

  const {
    normalizeSceneControlsMode, normalizeSceneObject, sceneBool, sceneCameraMoveStop, sceneClamp,
    sceneControlsTarget, sceneCurrentControlCamera, sceneIsPlainObject, sceneLocalPointerPoint,
    sceneLowHardware, sceneMotionRequestFrame, sceneNowMilliseconds, sceneNumber,
    sceneRenderCamera, sceneVesselEnabled, sceneViewportCamera, sceneViewportValue,
    sceneWalkEnabled, gosxSubscribeSharedSignal, setSharedSignalValue,
  } = window.__gosx_scene3d_api;

