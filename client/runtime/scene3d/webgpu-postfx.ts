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
function wgpuPostfxGTAO(resources: () => any) {
  return wgpuPostfxModule("gtao", { prepare: function() {}, aoView: function(): any { return null; },
    apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxSSR(resources: () => any) {
  return wgpuPostfxModule("ssr", { prepare: function() {}, apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxWBOIT(resources: () => any) {
  return wgpuPostfxModule("wboit", { prepare: function() {}, pipelineTargets: function(): any[] { return []; },
    beginAccumulationPass: function(): any { return null; }, resolve: function() { return false; },
    views: function() { return { accumView: null as any, revealView: null as any }; }, dispose: function() {} }, resources);
}

// AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) for WebGPU postfx.
// Matches getPostParamsLayout(): binding 0 inputTex, binding 1 inputSamp, binding 2 params.
var WGSL_POST_RCAS_FRAGMENT = [
  "struct RCASParams { strength: f32, clampLimit: f32, texelX: f32, texelY: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var<uniform> params: RCASParams;",
  "fn rcasCompress(c: vec3f) -> vec3f {",
  "    let l = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0);",
  "    return c / (1.0 + max(0.0, l - 1.0));",
  "}",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(inputTex));",
  "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "    let cRaw = textureLoad(inputTex, px, 0);",
  "    let c = clamp(rcasCompress(cRaw.rgb), vec3f(0.0), vec3f(1.0));",
  "    let n = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let s = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0,  1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let w = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let e = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i( 1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let min4 = min(min(n, s), min(w, e));",
  "    let max4 = max(max(n, s), max(w, e));",
  "    let min5 = min(min4, c);",
  "    let max5 = max(max4, c);",
  "    let hitMin = min5 / max(4.0 * max4, vec3f(1e-4));",
  "    let hitMax = (vec3f(1.0) - max5) / max(4.0 * (vec3f(1.0) - min4), vec3f(1e-4));",
  "    let lobe3 = min(hitMin, hitMax);",
  "    let limit = clamp(0.25 - 0.18 * clamp(params.clampLimit, 0.0, 1.0), 0.04, 0.25);",
  "    let lobe = max(-limit, -min(lobe3.r, min(lobe3.g, lobe3.b)));",
  "    let weight = clamp(lobe * clamp(params.strength, 0.0, 1.0), -0.24, 0.0);",
  "    let sharpened = (c + weight * (n + s + w + e)) / (1.0 + 4.0 * weight);",
  "    let scale = max(dot(cRaw.rgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0);",
  "    let restore = 1.0 + max(0.0, scale - 1.0);",
  "    return vec4f(max(sharpened * restore, vec3f(0.0)), cRaw.a);",
  "}",
].join("\n");

function wgpuPostfxRCASFragment(): string {
  return WGSL_POST_RCAS_FRAGMENT;
}
function wgpuPostfxRCASParams(effect: any, width: number, height: number): Float32Array {
  var s = typeof sceneNumber === "function" ? sceneNumber(effect && effect.strength, 0.5) : 0.5;
  var c = typeof sceneNumber === "function" ? sceneNumber(effect && effect.clamp, 0.25) : 0.25;
  return new Float32Array([
    Math.max(0, Math.min(1, s)),
    Math.max(0, Math.min(1, c)),
    1 / Math.max(1, width || 1),
    1 / Math.max(1, height || 1),
  ]);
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
