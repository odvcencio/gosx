// TAA, DoF and auto exposure ship in bootstrap-feature-scene3d-postfx-webgpu.js; stand-ins delegate once loaded.
function wgpuPostfxHelpers() {
  return { wgpuCreateValidatedPipeline: wgpuCreateValidatedPipeline, wgpuRequirePipeline: wgpuRequirePipeline,
    WGSL_FRAME_STRUCTS: WGSL_FRAME_STRUCTS, WGSL_POINTS_SHADE: WGSL_POINTS_SHADE, WGSL_POINTS_UNIFORM_FIELDS: WGSL_POINTS_UNIFORM_FIELDS };
}
// Build the real module lazily on first non-dispose call after the chunk lands.
function wgpuPostfxModule(name: string, inert: any, resources: () => any) {
  var impl: any = null, out: any = {};
  Object.keys(inert).forEach(function(method: string) {
    if (method === "dispose") { out[method] = function() { var t = impl; impl = null; return t && t.dispose ? t.dispose() : undefined; }; return; }
    out[method] = function() {
      var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
      if (!impl && api && api[name]) impl = api[name](resources, wgpuPostfxHelpers());
      return (impl || inert)[method].apply(impl || inert, arguments);
    };
  });
  return out;
}
function wgpuPostfxTemporalAA(resources: () => any) {
  return wgpuPostfxModule("temporalAA", { prepare: function() {}, beginFrame: function() { return false; },
    resolve: function(_encoder: any, effects: any[]) { return effects; }, capturePreviousSkins: function() {}, velocityView: function(): any { return null; },
    reconstructedView: function(): any { return null; },
    selectDepthView: function(main: any) { return main; },
    stats: function() { return { taaActive: 0, taaHistoryValid: 0, taaMovers: 0, taaResets: 0 }; }, dispose: function() {} }, resources);
}
function wgpuPostfxAutoExposure(resources: () => any) {
  return wgpuPostfxModule("autoExposure", { prepare: function() {}, apply: function() { return false; },
    stats: function() { return { autoExposure: 0, autoExposureLuminance: 0 }; }, dispose: function() {} }, resources);
}
// Without the chunk a "dof" effect copies its input.
var WGSL_POST_DOF_PASSTHROUGH = "@group(0) @binding(0) var inputTex: texture_2d<f32>;\n@group(0) @binding(1) var inputSamp: sampler;\n" +
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSampleLevel(inputTex, inputSamp, uv, 0.0); }";
function wgpuPostfxDOFFragment(): string {
  var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
  return api && api.dofFragment || WGSL_POST_DOF_PASSTHROUGH;
}
function wgpuPostfxDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
  return api && api.dofParams ? api.dofParams(effect, camera, width, height) : new Float32Array(8);
}
