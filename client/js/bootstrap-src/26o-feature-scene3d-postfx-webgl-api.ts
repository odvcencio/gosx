// The WebGL renderer's post-effect stand-ins call these factories with
// the renderer's helper bag last; postfxBind keeps it for the modules above.
// Velocity programs compiled by warm-up wait here for the temporal pass; null
// once it has them.
const sceneWebGLWarmMotion = new WeakMap<object, any>();
function sceneWebGLPrepareMotion(gl: any) {
  if (sceneWebGLWarmMotion.has(gl)) return;
  const st = { gl, programs: {} };
  sceneWebGLMotionProgram(st, false);
  sceneWebGLMotionProgram(st, true);
  sceneWebGLMotionInstancedProgram(st, "velocity");
  sceneWebGLMotionInstancedProgram(st, "mask");
  sceneWebGLWarmMotion.set(gl, st.programs);
}
window.__gosx_scene3d_postfx_webgl_api = {
  temporal: function(gl, quad, helpers) {
    postfxBind(helpers);
    const programs = sceneWebGLWarmMotion.get(gl);
    sceneWebGLWarmMotion.set(gl, null);
    return createSceneTemporalHistory(gl, quad, programs);
  },
  warmMotion: function(gl, helpers) { postfxBind(helpers); sceneWebGLPrepareMotion(gl); },
  taaSource: function() { return sceneWebGLTAAResolveSource(); },
  autoExposure: function(gl, helpers) { postfxBind(helpers); return createSceneWebGLAutoExposure(gl); },
  dofSource: SCENE_POST_DOF_SOURCE,
};
})();
