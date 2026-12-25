  // Shaders of the WebGPU post-processing passes.
  // Post-processing shaders (WGSL)

  var WGSL_POST_VERTEX = `struct VertexOutput { @builtin(position) position: vec4f, @location(0) uv: vec2f, };
const positions = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
const uvs = array<vec2f, 4>(vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0), vec2f(1.0, 0.0));
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> VertexOutput { return VertexOutput(vec4f(positions[vi], 0.0, 1.0), uvs[vi]); }`;
  var WGSL_POST_BLIT_FRAGMENT = "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;\n@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSample(inputTex, inputSamp, uv); }";
  // Complete Selena emissions, shared byte for byte with the native embeds.
  var WGSL_POST_TONEMAPPING_FRAGMENT = SCENE_SELENA_COMPOSE_PRESENT_WGSL;
  var WGSL_POST_BLOOM_BRIGHT_FRAGMENT = SCENE_SELENA_BLOOM_BRIGHT_WGSL;
  // Only use shader-f16 when the probe negotiated it on this device.
  function sceneWebGPUDeviceHasF16(device: any) {
    var features = device && device.features;
    if (!features) return false;
    if (typeof features.has === "function") return features.has("shader-f16");
    return false;
  }

  // sceneWebGPUPostPrecisionMode names which post variant a device gets.
  // A page can force f32 with window.__gosx_scene3d_webgpu_post_f16 = false,
  // which is the first thing to try if a blur ever looks banded.
  function sceneWebGPUPostPrecisionMode(device: any) {
    if (typeof window !== "undefined" && window.__gosx_scene3d_webgpu_post_f16 === false) return "f32-forced";
    return sceneWebGPUDeviceHasF16(device) ? "f16" : "f32";
  }

  // Blur and FXAA use bounded weights and can run in f16. Exposure, depth
  // reconstruction and GGX stay in f32 for HDR range and precision. A single
  // preamble switches arithmetic aliases only when shader-f16 is enabled.
  function sceneWebGPUPostPrecisionPreamble(useF16: any) {
    if (!useF16) {
      return ["alias pf = f32;", "alias pf3 = vec3f;", ""];
    }
    return ["enable f16;", "alias pf = f16;", "alias pf3 = vec3h;", ""];
  }
  function sceneWebGPUPostShaderSource(bodyLines: any, useF16: any) {
    return sceneWebGPUPostPrecisionPreamble(useF16).concat(bodyLines).join("\n");
  }

  var WGSL_POST_BLUR_BODY = [
    "struct BlurParams { direction: vec2f, sigma: f32, weight: f32, };",
    "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: BlurParams;",
    "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
    "let texelSize = params.direction / vec2f(textureDimensions(inputTex)); var result = pf3(textureSampleLevel(inputTex, inputSamp, uv, 0.0).rgb) * pf(params.weight);",
    "let pairs = i32(ceil(params.sigma * 1.25)); for (var i = 0; i < pairs; i = i + 1) { let at = f32(2 * i) + vec2f(1.0, 2.0);",
    "let weights = exp(at * at / (-2.0 * params.sigma * params.sigma)); let weight = weights.x + weights.y; let offset = texelSize * (at.x + weights.y / weight);",
    "result = result + pf3(textureSampleLevel(inputTex, inputSamp, uv + offset, 0.0).rgb) * pf(weight * params.weight) + pf3(textureSampleLevel(inputTex, inputSamp, uv - offset, 0.0).rgb) * pf(weight * params.weight); }",
    "return vec4f(vec3f(result), 1.0); }",
  ];

  var WGSL_POST_BLUR_FRAGMENT = sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, false);
  var WGSL_POST_BLUR_FRAGMENT_F16 = sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, true);

  var WGSL_POST_BLOOM_COMPOSITE_FRAGMENT = `struct BloomCompositeParams { intensity: f32, _pad0: f32, _pad1: f32, _pad2: f32, };
@group(0) @binding(0) var sceneTex: texture_2d<f32>; @group(0) @binding(1) var sceneSamp: sampler; @group(0) @binding(2) var bloomTex: texture_2d<f32>; @group(0) @binding(3) var bloomSamp: sampler; @group(0) @binding(4) var<uniform> params: BloomCompositeParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return vec4f(min(textureSample(sceneTex, sceneSamp, uv).rgb + textureSample(bloomTex, bloomSamp, uv).rgb * params.intensity, vec3f(65000.0)), 1.0); }`;
  var WGSL_POST_VIGNETTE_FRAGMENT = `struct VignetteParams { intensity: f32, _pad0: f32, _pad1: f32, _pad2: f32, };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: VignetteParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { let sampled = textureSample(inputTex, inputSamp, uv); return vec4f(sampled.rgb * (1.0 - smoothstep(0.3, 0.7, length(uv - 0.5) * params.intensity)), sampled.a); }`;
  var WGSL_POST_COLORGRADE_FRAGMENT = `struct ColorGradeParams { exposure: f32, contrast: f32, saturation: f32, _pad0: f32, };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: ColorGradeParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { let sampled = textureSample(inputTex, inputSamp, uv); var color = mix(vec3f(0.5), sampled.rgb * params.exposure, params.contrast); let gray = dot(color, vec3f(0.2126, 0.7152, 0.0722)); return vec4f(max(mix(vec3f(gray), color, params.saturation), vec3f(0.0)), sampled.a); }`;

  // FXAA 3.11 matches render/bundle/postfx.go and reuses the blit layout.
  // Half precision suffices for normalized taps and weights. Keep the edge
  // direction in f32 since a divisor as small as 1/128 magnifies offset errors.
  var WGSL_POST_FXAA_BODY = [
    "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
    "fn greenLuma(c: pf3) -> pf { return c.g; }",
    "fn fxaaTap(uv: vec2f, o: vec2f, t: vec2f) -> pf3 { return pf3(textureSample(inputTex, inputSamp, uv + o * t).rgb); }",
    "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
    "let ts = 1.0 / vec2f(textureDimensions(inputTex));",
    "let nw = fxaaTap(uv, vec2f(-1.0, -1.0), ts); let ne = fxaaTap(uv, vec2f(1.0, -1.0), ts); let sw = fxaaTap(uv, vec2f(-1.0, 1.0), ts); let se = fxaaTap(uv, vec2f(1.0, 1.0), ts); let rgbM = fxaaTap(uv, vec2f(0.0), ts);",
    "let lNW = greenLuma(nw); let lNE = greenLuma(ne); let lSW = greenLuma(sw); let lSE = greenLuma(se); let lM = greenLuma(rgbM);",
    "let lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE))); let lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));",
    "var dir = vec2f(-f32((lNW + lNE) - (lSW + lSE)), f32((lNW + lSW) - (lNE + lSE)));",
    "let dr = max(f32(lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);",
    "dir = clamp(dir * (1.0 / (min(abs(dir.x), abs(dir.y)) + dr)), vec2f(-8.0), vec2f(8.0)) * ts;",
    "let rgbA = pf(0.5) * (fxaaTap(uv, dir, vec2f(1.0 / 3.0 - 0.5)) + fxaaTap(uv, dir, vec2f(2.0 / 3.0 - 0.5)));",
    "let rgbB = rgbA * pf(0.5) + pf(0.25) * (fxaaTap(uv, dir, vec2f(-0.5)) + fxaaTap(uv, dir, vec2f(0.5)));",
    "let lB = greenLuma(rgbB); return vec4f(vec3f(select(rgbB, rgbA, lB < lMin || lB > lMax)), 1.0); }",
  ];

  var WGSL_POST_FXAA_FRAGMENT = sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, false);
  var WGSL_POST_FXAA_FRAGMENT_F16 = sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, true);

  var POST_DEPTH_VIEW_WGSL = "\n@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var depthTex: texture_depth_2d;\nfn depthAt(uv: vec2f) -> f32 { let dims = vec2f(textureDimensions(depthTex)); let p = vec2i(clamp(uv * dims, vec2f(0), dims - vec2f(1))); return textureLoad(depthTex, p, 0); }\nfn viewAt(uv: vec2f, d: f32) -> vec3f { let m = params.projection; let ndc = vec3f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d * 2.0 - 1.0); let z = (m[3].z - ndc.z * m[3].w) / (ndc.z * m[2].w - m[2].z); let w = m[2].w * z + m[3].w; return vec3f((ndc.xy * w - m[2].xy * z - m[3].xy) / vec2f(m[0].x, m[1].y), z); }\nfn stepAt(uv: vec2f, t: vec2f, p: vec3f) -> vec3f { let a = uv - t; let b = uv + t; let d = depthAt(uv); let da = depthAt(a); let db = depthAt(b); let ba = abs(2.0 * da - depthAt(a - t) - d); let bb = abs(2.0 * db - depthAt(b + t) - d); let ahead = min(a.x, a.y) < 0.0 || (max(b.x, b.y) < 1.0 && select(bb < ba, abs(db - d) < abs(da - d), abs(ba - bb) <= 0.2 * max(ba, bb))); if (ahead) { return viewAt(b, db) - p; } return p - viewAt(a, da); }\nfn normalAt(uv: vec2f, p: vec3f) -> vec3f { let t = 1.0 / vec2f(textureDimensions(depthTex)); var n = cross(stepAt(uv, vec2f(0, t.y), p), stepAt(uv, vec2f(t.x, 0), p)); n = n / max(length(n), 0.000001); let viewRay = select(p, vec3f(0, 0, -1), params.projection[2].w == 0.0); return select(n, -n, dot(n, viewRay) > 0.0); }";
  var WGSL_POST_SSAO_FRAGMENT = [
    "struct SSAOParams { projection: mat4x4f, settings: vec4f, texel: vec4f, };\n@group(0) @binding(3) var<uniform> params: SSAOParams;",
    POST_DEPTH_VIEW_WGSL,
    "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
    "let src = textureSample(inputTex, inputSamp, uv); let centerDepth = depthAt(uv); if (centerDepth >= 0.9999) { return src; }",
    "let p = viewAt(uv, centerDepth); let n = normalAt(uv, p); let pxRadius = clamp(params.settings.x, 1.0, 64.0); let bias = max(params.settings.z, 0.005);",
    "let ang0 = fract(52.9829189 * fract(dot(pos.xy, vec2f(0.06711056, 0.00583715)))) * 6.2831853; let maxR = max(0.08, pxRadius * max(abs(p.z), 0.5) * params.texel.x * 2.0);",
    "var occlusion = 0.0; for (var i = 0u; i < 8u; i = i + 1u) { let a = ang0 + f32(i) * 2.3999632; let suv = uv + vec2f(cos(a), sin(a)) * params.texel.xy * (pxRadius * (f32(i) + 0.5) * 0.125); let sd = depthAt(suv); if (sd < 0.9999) { let diff = viewAt(suv, sd) - p; let dist = length(diff); if (dist > 1e-4) { occlusion += clamp(dot(n, diff / dist) - bias, 0.0, 1.0) * (1.0 - smoothstep(0.0, maxR, dist)); } } }",
    "return vec4f(src.rgb * (1.0 - clamp((occlusion * 0.2) * clamp(params.settings.y, 0.0, 2.0), 0.0, 0.92)), src.a); }",
  ].join("\n");
