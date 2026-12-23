// GoSX Scene3D shadows chunk — fetched on demand for a scene with a casting
// light, a shadow atlas or volumetric fog: the atlas planner both renderers
// share, WebGL2's atlas, authored casters and fog shafts, and the terrain
// caster. Renderers call it through window.__gosx_scene3d_shadows_api.

(function() {
  "use strict";

  if (!window.__gosx_scene3d_api) {
    console.warn("[gosx] scene3d-shadows chunk loaded without main scene3d bundle");
    return;
  }

  var sceneApi = window.__gosx_scene3d_api;
  var sceneNumber = sceneApi.sceneNumber;
  var sceneColorRGBA = sceneApi.sceneColorRGBA;
  var sceneMat4MultiplyInto = sceneApi.sceneMat4MultiplyInto;
  var resolveShadowSize = sceneApi.resolveShadowSize;

  // --- file 15a2 (scene-shadow-atlas-plan.ts) is concatenated next ---
