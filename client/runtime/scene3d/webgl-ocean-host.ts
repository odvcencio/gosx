// The open ocean and its reflections ship in
// bootstrap-feature-scene3d-webgl-ocean.js. The mount fetches that file with
// the renderer for a scene that declares an ocean. These stand-ins keep the
// renderer's calls in place: a scene that gains an ocean later draws without
// it until the file lands.
let sceneOceanWebGLParts: any = null;

// sceneOceanWebGLLoaded returns the ocean's functions, or null before the file.
function sceneOceanWebGLLoaded(): any {
  const api = window.__gosx_scene3d_webgl_ocean_api;
  if (!sceneOceanWebGLParts && api) {
    sceneOceanWebGLParts = api.create({ createScenePostFBO, disposeScenePostFBO, sceneOceanCloudGLSL, sceneOceanCloudWebGL,
      scenePBRBindTexture, scenePBRCompileShader, scenePBRLinkProgram, scenePBRLoadTexture, scenePBRUniformLocations,
      scenePBRWhenProgramReady, sceneViewsSimulateOnce, sceneWaterGLFloatCaps, sceneWebGLSafeSyncFrameUBO });
  }
  return sceneOceanWebGLParts;
}

function sceneOceanWebGLBegin(resources: any, gl: any, opts: any) {
  const ocean = sceneOceanWebGLLoaded();
  return ocean ? ocean.begin(resources, gl, opts) : opts.target;
}

function sceneOceanWebGLCapture(resources: any, gl: any, opts: any) {
  return sceneOceanWebGLLoaded()?.capture(resources, gl, opts) || null;
}

// sceneOceanWebGLFrame draws the ocean, or asks for its file and reports
// "loading". After a failed fetch the scene keeps drawing without its ocean.
function sceneOceanWebGLFrame(resources: any, gl: any, opts: any) {
  const ocean = sceneOceanWebGLLoaded(), wanted = Boolean(opts.environment?.ocean);
  if (ocean) { ocean.draw(resources, gl, opts); return; }
  if (wanted && !resources.loading && !resources.unavailable) {
    resources.loading = true;
    const settled = (failed: boolean) => {
      resources.loading = false; resources.unavailable = failed;
      opts.mount?.dispatchEvent?.(new CustomEvent("gosx:scene3d:program-ready"));
    };
    window.__gosx_scene3d_api.ensureLazyChunkLoaded("webgl-ocean").then(() => settled(false), () => settled(true));
  }
  opts.mount?.setAttribute?.("data-gosx-scene3d-ocean", !wanted ? "none" : resources.unavailable ? "unavailable" : "loading");
}
