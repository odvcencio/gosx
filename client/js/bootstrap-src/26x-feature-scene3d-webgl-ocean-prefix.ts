// GoSX Scene3D WebGL2 ocean sub-feature, loaded on demand.
//
// The open ocean (Environment.Ocean) and the reflections it draws. A page
// lists this chunk (data-gosx-scene3d-webgl-ocean-url) only for a scene that
// declares an ocean, and the mount fetches it beside the WebGL2 renderer. A
// scene that gains an ocean later loads it then.
//
// The renderer hands its helpers over with its first call (bindOceanWebGL),
// so load order does not matter.
(function() {
  "use strict";

  var sceneApi = window.__gosx_scene3d_api;
  if (!sceneApi) {
    console.warn("[gosx] scene3d-webgl-ocean chunk loaded without main scene3d bundle");
    return;
  }
  var { sceneAtmosphereQuality, sceneMat4MultiplyInto, sceneNumber, sceneOceanReflections, sceneOceanUniformData, sceneReflectDispose,
    sceneReflectionMatrices, sceneReflectOpaqueList, sceneSkyPhysicalSource } = sceneApi;
  var createScenePostFBO, disposeScenePostFBO, sceneOceanCloudGLSL, sceneOceanCloudWebGL, scenePBRBindTexture, scenePBRCompileShader,
    scenePBRLinkProgram, scenePBRLoadTexture, scenePBRUniformLocations, scenePBRWhenProgramReady, sceneViewsSimulateOnce,
    sceneWaterGLFloatCaps, sceneWebGLSafeSyncFrameUBO;
  function bindOceanWebGL(h: any) {
    ({ createScenePostFBO, disposeScenePostFBO, sceneOceanCloudGLSL, sceneOceanCloudWebGL, scenePBRBindTexture, scenePBRCompileShader,
      scenePBRLinkProgram, scenePBRLoadTexture, scenePBRUniformLocations, scenePBRWhenProgramReady, sceneViewsSimulateOnce,
      sceneWaterGLFloatCaps, sceneWebGLSafeSyncFrameUBO } = h);
  }
