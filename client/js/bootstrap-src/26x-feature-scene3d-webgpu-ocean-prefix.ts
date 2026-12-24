// GoSX Scene3D WebGPU ocean sub-feature, loaded on demand: the twin of the
// WebGL2 ocean chunk. The renderer hands its helpers over with its first call
// (bindOceanWebGPU).
(function() {
  "use strict";

  var sceneApi = window.__gosx_scene3d_api;
  if (!sceneApi) {
    console.warn("[gosx] scene3d-webgpu-ocean chunk loaded without main scene3d bundle");
    return;
  }
  var { sceneAtmosphereQuality, sceneCloudUniformData, sceneOceanReflections, sceneOceanUniformData, sceneReflectDispose,
    sceneReflectionMatrices, sceneSkyPhysicalSource } = sceneApi;
  var WGSL_ENCODE_SRGB, WGSL_POST_VERTEX, _fT, _uB, sceneOceanCloudWGSL, wgpuBGL, wgpuCachedBindGroup, wgpuCreateValidatedPipeline,
    wgpuLoadTexture, wgpuOceanEnsure, wgpuRequirePipeline;
  function bindOceanWebGPU(h: any) {
    ({ WGSL_ENCODE_SRGB, WGSL_POST_VERTEX, _fT, _uB, sceneOceanCloudWGSL, wgpuBGL, wgpuCachedBindGroup, wgpuCreateValidatedPipeline,
      wgpuLoadTexture, wgpuOceanEnsure, wgpuRequirePipeline } = h);
  }
