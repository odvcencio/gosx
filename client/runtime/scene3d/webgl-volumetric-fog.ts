// What WebGL2 volumetric fog (volumetric-fog-gl.ts, in the shadow atlas chunk)
// takes from the renderer.
// The fog draws once its chunk has arrived.
function createSceneVolumetricFogLoaderWebGL(host: any) {
  let fog: any = null;
  return {
    draw(args: any) {
      const create = window.__gosx_scene3d_shadows_api?.createSceneVolumetricFogWebGL;
      if (!create) return args.input;
      fog ||= create(host, [scenePBRBindTexture, drawSceneFullscreenQuad, sceneWebGLShadowAtlasBlock, sceneWebGLShadowAtlasBind, sceneAtmospherePostUniforms]);
      return fog.draw(args);
    },
    dispose() {
      fog?.dispose();
    },
  };
}
