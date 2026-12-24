// GoSX Scene3D GPU-driven host, fetched only by scenes that turn GPU-driven
// drawing on (Props.GPUDriven or environment.gpuDriven.enabled). See
// sceneGPUDrivenHostFeature, which the mount calls.

(function() {
  "use strict";

  if (!window.__gosx_scene3d_api) {
    console.warn("[gosx] scene3d-gpu-driven-host chunk loaded without main scene3d bundle");
    return;
  }

  // The shader checks belong to the compute chunk, which may land later or not
  // at all, so both resolve at call time.
  function sceneShaderModuleError(modules: any) {
    var api = window.__gosx_scene3d_api;
    return api && typeof api.sceneShaderModuleError === "function"
      ? api.sceneShaderModuleError(modules) : Promise.resolve(null);
  }

  function sceneReportPipelineFailure(stage: any, id: any, reason: any) {
    var api = window.__gosx_scene3d_api;
    if (api && typeof api.sceneReportPipelineFailure === "function") {
      api.sceneReportPipelineFailure(stage, id, reason);
    } else {
      console.error("[gosx] Scene3D " + stage + " pipeline " + id + " failed: " + reason);
    }
  }
