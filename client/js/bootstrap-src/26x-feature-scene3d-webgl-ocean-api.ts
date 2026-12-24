// What the WebGL2 renderer calls each frame for an open ocean
// (sceneOceanWebGLLoaded).
window.__gosx_scene3d_webgl_ocean_api = {
  create: function(helpers: any) {
    bindOceanWebGL(helpers);
    return { begin: sceneReflectWebGLBegin, capture: sceneReflectWebGL, drawOpaque: sceneReflectWebGLDrawOpaque,
      draw: sceneOceanWebGLDraw, end: sceneReflectWebGLEnd };
  },
};
