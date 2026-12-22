
  window.__gosx_scene3d_webgpu_post_api = {
    create: function(helpers: any, device: any, format: any, onAllocationError: any, packSelenaUniforms: any) {
      bindPostChain(helpers);
      return wgpuCreatePostProcessor(device, format, onAllocationError, packSelenaUniforms);
    },
  };
})();
