// What the WebGPU renderer calls for an open ocean (wgpuOceanLoaded).
// bootstrap.js carries it beside the renderer.
window.__gosx_scene3d_webgpu_ocean_api = {
  create: function(helpers: any) {
    if (typeof bindOceanWebGPU === "function") bindOceanWebGPU(helpers);
    return { createRenderer: wgpuOceanCreate, draw: wgpuOceanDraw, reflect: sceneReflectWebGPU };
  },
};
