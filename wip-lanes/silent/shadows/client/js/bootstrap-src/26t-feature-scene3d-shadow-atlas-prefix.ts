// GoSX Scene3D shadow atlas planner — fetched on demand for a scene with a
// shadow atlas, a casting point light or volumetric fog. Both renderers call it
// through window.__gosx_scene3d_shadow_atlas_api, so it ships once.

(function() {
  "use strict";

  if (!window.__gosx_scene3d_api) {
    console.warn("[gosx] scene3d-shadow-atlas chunk loaded without main scene3d bundle");
    return;
  }

  var sceneApi = window.__gosx_scene3d_api;
  var sceneNumber = sceneApi.sceneNumber;
  var sceneColorRGBA = sceneApi.sceneColorRGBA;
  var sceneMat4MultiplyInto = sceneApi.sceneMat4MultiplyInto;
  var resolveShadowSize = sceneApi.resolveShadowSize;

  // --- file 15a2 (scene-shadow-atlas-plan.ts) is concatenated next ---
