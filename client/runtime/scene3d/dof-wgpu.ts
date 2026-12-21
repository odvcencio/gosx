// WebGPU depth of field: the same single-pass circle-of-confusion gather as
// the WebGL2 pass, so one DOF{FocusDistance, Aperture, MaxBlur} looks the same
// on both backends. Depth is linearized from the [0, 1] depth buffer (WebGPU
// and remapped GL projections store the same value, f(1 - n/z)/(f - n)).
// DOFParams: focus / sampling, physical thin-lens CoC, and depth encoding.
// Kept as an array of lines like the other WebGPU post shaders.
var WGSL_POST_DOF_FRAGMENT = [
  "struct DOFParams {",
  "    focusDistance: f32, aperture: f32, maxBlur: f32, near: f32,",
  "    texelSize: vec2f, far: f32, blades: f32,",
  "    focalLength: f32, sensorWidth: f32, fStop: f32, physicalCoC: f32,",
  "    depthIsLinear: f32, _pad0: f32, _pad1: f32, _pad2: f32,",
  "};",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var depthTex: texture_depth_2d;",
  "@group(0) @binding(3) var<uniform> params: DOFParams;",
  "const GOLDEN_ANGLE: f32 = 2.39996323;",
  "fn linearDepthAt(uv: vec2f) -> f32 {",
  "let dims = vec2f(textureDimensions(depthTex));",
  "let d = textureLoad(depthTex, vec2i(clamp(uv * dims, vec2f(0.0), dims - vec2f(1.0))), 0);",
  "if (params.depthIsLinear > 0.5) { return max(d, 0.0001); }",
  "let z = d * 2.0 - 1.0;",
  "return (2.0 * params.near * params.far) / max(0.0001, params.far + params.near - z * (params.far - params.near));",
  "}",
  "fn cocOf(depth: f32, maxBlur: f32) -> f32 {",
  "if (params.physicalCoC > 0.5) {",
  "let focalLength = max(params.focalLength, 0.0001); let focus = max(params.focusDistance, focalLength + 0.0001); let subject = max(depth, focalLength + 0.0001);",
  "let sensorCoC = focalLength * focalLength * abs(subject - focus) / max(params.fStop * subject * (focus - focalLength), 0.000001);",
  "return clamp(sensorCoC / max(params.sensorWidth * params.texelSize.x, 0.000001), 0.0, maxBlur);",
  "}",
  "return clamp(abs(depth - params.focusDistance) * params.aperture * maxBlur, 0.0, maxBlur);",
  "}",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "let maxBlur = clamp(params.maxBlur, 0.0, 64.0);",
  "let centerSample = textureSampleLevel(inputTex, inputSamp, uv, 0.0);",
  "let rawCenter = centerSample.rgb;",
  "var color = clamp(select(vec3f(0.0), rawCenter, rawCenter == rawCenter), vec3f(0.0), vec3f(64.0));",
  "if (maxBlur < 0.5) { return vec4f(color, centerSample.a); }",
  "let centerDepth = linearDepthAt(uv);",
  "let centerCoC = cocOf(centerDepth, maxBlur);",
  "var weightSum = 1.0 + max(dot(color, vec3f(0.2126, 0.7152, 0.0722)) - 1.0, 0.0) * 1.5; var colorSum = color * weightSum; let tapCount = select(16, 48, centerCoC >= maxBlur * 0.15);",
  "let blades = params.blades; let n = clamp(blades, 3.0, 12.0); let sector = 6.2831853 / n;",
  "let inradius = cos(3.14159265 / n);",
  "let edge = clamp(1.0 - dot(uv - vec2f(0.5), uv - vec2f(0.5)) * 1.6, 0.45, 1.0);",
  "var dir = vec2f(1.0, 0.0);",
  "let turn = mat2x2f(cos(GOLDEN_ANGLE), sin(GOLDEN_ANGLE), -sin(GOLDEN_ANGLE), cos(GOLDEN_ANGLE));",
  "for (var i = 0; i < tapCount; i = i + 1) {",
  "let baseRadius = maxBlur * sqrt((f32(i) + 0.5) / f32(tapCount));",
  "let angle = f32(i) * GOLDEN_ANGLE;",
  "let sectorAngle = angle - floor(angle / sector + 0.5) * sector;",
  "let radius = select(baseRadius, baseRadius * inradius / cos(sectorAngle), blades >= 3.0);",
  "let tapUV = uv + dir * params.texelSize * radius; dir = turn * dir;",
  "let rawSample = textureSampleLevel(inputTex, inputSamp, tapUV, 0.0).rgb;",
  "let sampleColor = clamp(select(vec3f(0.0), rawSample, rawSample == rawSample), vec3f(0.0), vec3f(64.0));",
  "let sampleDepth = linearDepthAt(tapUV); let shift = select(0.0, clamp((sampleDepth - params.focusDistance) * 0.01, -0.04, 0.04), params.physicalCoC > 0.5);",
  "var sampleCoC = cocOf(sampleDepth, maxBlur);",
  "if (sampleDepth > centerDepth) { sampleCoC = min(sampleCoC, centerCoC * 2.0); }",
  "let bokW = 1.0 + max(dot(sampleColor, vec3f(0.2126, 0.7152, 0.0722)) - 1.0, 0.0) * 1.5;",
  "let catEye = mix(1.0, edge, clamp(radius / maxBlur, 0.0, 1.0));",
  "let depthReject = select(1.0, clamp((centerDepth - sampleDepth) / max(centerDepth * 0.02, 0.001), 0.0, 1.0), sampleDepth < centerDepth && centerCoC < sampleCoC);",
  "let contribution = smoothstep(radius - 0.5, radius + 0.5, sampleCoC) * bokW * catEye * depthReject; colorSum = colorSum + sampleColor * vec3f(1.0 + shift, 1.0, 1.0 - shift) * contribution; weightSum = weightSum + contribution;",
  "}",
  "return vec4f(colorSum / weightSum, centerSample.a);",
  "}",
].join("\n");

// VisBuffer variant reads the encoded depth channel from a sampled rgba buffer.
var WGSL_POST_DOF_STANDARD_FRAGMENT = WGSL_POST_DOF_FRAGMENT;
var WGSL_POST_DOF_VISBUFFER_FRAGMENT = WGSL_POST_DOF_STANDARD_FRAGMENT
  .replace("texture_depth_2d", "texture_2d<f32>")
  .replaceAll("depthTex", "visBufferTex")
  .replace("let d = textureLoad(visBufferTex, vec2i(clamp(uv * dims, vec2f(0.0), dims - vec2f(1.0))), 0);", "let d = textureLoad(visBufferTex, vec2i(clamp(uv * dims, vec2f(0.0), dims - vec2f(1.0))), 0).r;");

function wgpuDOFShader(effect: any): string {
  return effect && (effect.visBufferDepth === true || effect.visBuffer != null)
    ? WGSL_POST_DOF_VISBUFFER_FRAGMENT : WGSL_POST_DOF_STANDARD_FRAGMENT;
}

// wgpuDOFParams packs one frame of focus, lens, and depth settings.
var wgpuDOFParamsScratch = new Float32Array(16);
function wgpuDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  WGSL_POST_DOF_FRAGMENT = wgpuDOFShader(effect);
  var cam = camera || {}, s = wgpuDOFParamsScratch;
  s[0] = Math.max(0, sceneNumber(effect.focusDistance, 8)); s[1] = sceneNumber(effect.aperture, 0.04); s[2] = sceneNumber(effect.maxBlur, 8); s[3] = Math.max(0.0001, sceneNumber(cam.near, 0.1));
  s[4] = 1 / Math.max(1, width); s[5] = 1 / Math.max(1, height); s[6] = Math.max(0.1, sceneNumber(cam.far, 1000)); s[7] = Math.max(0, Math.min(12, sceneNumber(effect.blades, 6)));
  s[8] = Math.max(0.0001, sceneNumber(effect.focalLength, 0.05)); s[9] = Math.max(0.0001, sceneNumber(effect.sensorWidth, 0.036));
  s[10] = Math.max(0.7, sceneNumber(effect.fStop, 2.8)); s[11] = effect.physicalCoC === true ? 1 : 0;
  s[12] = effect.visBufferLinearDepth === true ? 1 : 0; s[13] = 0; s[14] = 0; s[15] = 0; return s;
}
