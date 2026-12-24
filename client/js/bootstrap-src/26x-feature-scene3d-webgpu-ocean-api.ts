// What the WebGPU renderer calls for an open ocean (wgpuOceanLoaded).
window.__gosx_scene3d_webgpu_ocean_api = {
  create: function(helpers: any) {
    bindOceanWebGPU(helpers);
    return { createRenderer: wgpuOceanCreate, draw: wgpuOceanDraw, reflect: sceneReflectWebGPU };
  },
};
