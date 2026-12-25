  // Shaders, targets and programs of the WebGL2 post-processing chain.
  // --- Post-Processing Infrastructure ---

  // Shared vertex shader for all fullscreen post-processing passes.
  const SCENE_POST_VERTEX_SOURCE = [
    "#version 300 es",
    "in vec2 a_position;",
    "in vec2 a_uv;",
    "out vec2 v_uv;",
    "void main() {",
    "v_uv = a_uv;",
    "gl_Position = vec4(a_position, 0.0, 1.0);",
    "}",
  ].join("\n");

  const SCENE_POST_TONEMAPPING_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    SCENE_GLSL_ENCODE_SRGB,
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_exposure;",
    "uniform vec4 u_background;",
    "uniform int u_toneMapMode;",
    "uniform float u_toneContrast;",
    "out vec4 fragColor;",
    "",
    "vec3 aces(vec3 x) {",
    "float a = 2.51;",
    "float b = 0.03;",
    "float c = 2.43;",
    "float d = 0.59;",
    "float e = 0.14;",
    "return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);",
    "}",
    "",
    "vec3 reinhard(vec3 x) {",
    "return x / (x + vec3(1.0));",
    "}",
    "",
    "vec3 filmic(vec3 x) {",
    "x = max(vec3(0.0), x - vec3(0.004));",
    "return clamp((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06), 0.0, 1.0);",
    "}",
    "",
    // Uchimura's tone curve, as in the WebGPU pass (webgpu-post-programs.ts gtCurve).
    "vec3 gtCurve(vec3 x, float a) {",
    "vec3 cx = clamp(mix(x, vec3(0.0), isnan(x)), vec3(0.0), vec3(1024.0)); float l0 = 0.78 * 0.4 / a; float s0 = 0.22 + l0; float s1 = 0.22 + a * l0;",
    "vec3 w0 = vec3(1.0) - smoothstep(0.0, 0.22, cx); vec3 w2 = step(vec3(s0), cx); vec3 w1 = vec3(1.0) - w0 - w2;",
    "vec3 toe = 0.22 * pow(cx / 0.22, vec3(1.33)); vec3 shoulder = vec3(1.0) - (1.0 - s1) * exp(-a / (1.0 - s1) * (cx - vec3(s0)));",
    "return clamp(toe * w0 + (vec3(0.22) + a * (cx - vec3(0.22))) * w1 + shoulder * w2, 0.0, 1.0);",
    "}",
    "",
    // As compose-present.sel agxCurve.
    "vec3 agx(vec3 color) {",
    "vec3 a = max(color, vec3(0.0)); vec3 c = vec3(dot(vec3(0.8425, 0.0784, 0.0792), a), dot(vec3(0.0423, 0.8785, 0.0792), a), dot(vec3(0.0424, 0.0784, 0.8791), a));",
    "vec3 x = clamp((log2(max(c, vec3(1e-4))) + 12.47393) / 16.5, 0.0, 1.0); vec3 y = ((((15.5 * x - 40.14) * x + 31.96) * x - 6.868) * x + 0.4298) * x * x + 0.1191 * x - 0.0023;",
    "vec3 o = vec3(dot(vec3(1.1969, -0.0980, -0.0990), y), dot(vec3(-0.0529, 1.1519, -0.0990), y), dot(vec3(-0.0530, -0.0980, 1.1511), y)); return pow(max(o, vec3(0.0)), vec3(2.2));",
    "}",
    "",
    "void main() {",
    "vec4 texColor = texture(u_texture, v_uv);",
    "if (u_background.a >= 0.0 && texColor.a == 0.0) { fragColor = u_background; return; }",
    "vec3 color = texColor.rgb;",
    "color *= u_exposure;",
    "if (u_toneMapMode == 0) {",
    "color = clamp(color, 0.0, 1.0);",
    "} else if (u_toneMapMode == 2) {",
    "color = reinhard(color);",
    "} else if (u_toneMapMode == 3) {",
    "color = filmic(color);",
    "} else if (u_toneMapMode == 6) {",
    "color = agx(color);",
    "} else if (u_toneMapMode == 5) {",
    "color = gtCurve(color, max(u_toneContrast, 0.01));",
    "color = gosxEncodeSRGB(color);",
    "fragColor = vec4(color + vec3(fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0, texColor.a);",
    "return;",
    "} else {",
    "color = aces(color);",
    "}",
    "if (u_toneMapMode != 3) {",
    "color = gosxEncodeSRGB(color);",
    "}",
    "fragColor = vec4(color, texColor.a);",
    "}",
  ].join("\n");

  // Bloom bright pass. As in post/bloom-bright.sel, a pixel's glow grows from zero at the threshold.
  const SCENE_POST_BLOOM_BRIGHT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform float u_threshold;",
    "out vec4 fragColor;",
    "void main() {",
    "vec3 color = texture(u_texture, v_uv).rgb;",
    "float excess = max(dot(color, vec3(0.2126, 0.7152, 0.0722)) - u_threshold, 0.0);",
    "fragColor = vec4(color * (excess / (excess + 1.0)), 1.0);",
    "}",
  ].join("\n");

  // Gaussian blur — direction uniform selects horizontal or vertical pass.
  const SCENE_POST_BLUR_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "uniform vec2 u_direction;",
    "uniform vec2 u_blur;",
    "out vec4 fragColor;",
    "void main() {",
    "vec2 texelSize = u_direction / vec2(textureSize(u_texture, 0));",
    "vec3 result = texture(u_texture, v_uv).rgb * u_blur.y;",
    "int pairs = int(ceil(u_blur.x * 1.25));",
    "for (int i = 0; i < pairs; i++) {",
    "vec2 at = float(2 * i) + vec2(1.0, 2.0);",
    "vec2 weights = exp(at * at / (-2.0 * u_blur.x * u_blur.x));",
    "float weight = weights.x + weights.y;",
    "vec2 offset = texelSize * (at.x + weights.y / weight);",
    "result += (texture(u_texture, v_uv + offset).rgb + texture(u_texture, v_uv - offset).rgb) * (weight * u_blur.y);",
    "}",
    "fragColor = vec4(result, 1.0);",
    "}",
  ].join("\n");

  const SCENE_POST_HDR = "#version 300 es\nprecision highp float;\nin vec2 v_uv;\nuniform sampler2D u_texture;\n";
  const SCENE_POST_BLOOM_COMPOSITE_SOURCE = SCENE_POST_HDR + "uniform sampler2D u_bloomTexture;\nuniform float u_intensity;\nout vec4 fragColor;\nvoid main() {\nvec4 base = texture(u_texture, v_uv);\nvec3 scene = base.rgb;\nvec3 bloom = texture(u_bloomTexture, v_uv).rgb;\nfragColor = vec4(min(scene + bloom * u_intensity, 65000.0), base.a);\n}";
  const SCENE_POST_VIGNETTE_SOURCE = SCENE_POST_HDR + "uniform float u_intensity;\nout vec4 fragColor;\nvoid main() {\nvec4 sampleColor = texture(u_texture, v_uv);\nfloat vignette = 1.0 - smoothstep(0.3, 0.7, length(v_uv - 0.5) * u_intensity);\nfragColor = vec4(sampleColor.rgb * vignette, sampleColor.a);\n}";
  const SCENE_POST_COLORGRADE_SOURCE = SCENE_POST_HDR + "uniform float u_exposure;\nuniform float u_contrast;\nuniform float u_saturation;\nout vec4 fragColor;\nvoid main() {\nvec4 sampleColor = texture(u_texture, v_uv);\nvec3 color = mix(vec3(0.5), sampleColor.rgb * u_exposure, u_contrast);\ncolor = mix(vec3(dot(color, vec3(0.2126, 0.7152, 0.0722))), color, u_saturation);\nfragColor = vec4(clamp(color, 0.0, 1.0), sampleColor.a);\n}";
  const SCENE_POST_FXAA_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "out vec4 fragColor;",
    "",
    "float greenLuma(vec3 c) { return c.g; }",
    "",
    "void main() {",
    "vec2 texelSize = 1.0 / vec2(textureSize(u_texture, 0));",
    "vec3 rgbNW = texture(u_texture, v_uv + vec2(-1.0, -1.0) * texelSize).rgb;",
    "vec3 rgbNE = texture(u_texture, v_uv + vec2( 1.0, -1.0) * texelSize).rgb;",
    "vec3 rgbSW = texture(u_texture, v_uv + vec2(-1.0,  1.0) * texelSize).rgb;",
    "vec3 rgbSE = texture(u_texture, v_uv + vec2( 1.0,  1.0) * texelSize).rgb;",
    "vec3 rgbM  = texture(u_texture, v_uv).rgb;",
    "",
    "float lumaNW = greenLuma(rgbNW);",
    "float lumaNE = greenLuma(rgbNE);",
    "float lumaSW = greenLuma(rgbSW);",
    "float lumaSE = greenLuma(rgbSE);",
    "float lumaM  = greenLuma(rgbM);",
    "",
    "float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));",
    "float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));",
    "",
    "vec2 dir;",
    "dir.x = -((lumaNW + lumaNE) - (lumaSW + lumaSE));",
    "dir.y =  ((lumaNW + lumaSW) - (lumaNE + lumaSE));",
    "",
    "float reduceMul = 1.0 / 8.0;",
    "float reduceMin = 1.0 / 128.0;",
    "float spanMax = 8.0;",
    "float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * (0.25 * reduceMul), reduceMin);",
    "float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);",
    "dir = clamp(dir * rcpDirMin, vec2(-spanMax), vec2(spanMax)) * texelSize;",
    "",
    "vec4 rgbaA = 0.5 * (",
    "texture(u_texture, v_uv + dir * (1.0 / 3.0 - 0.5)) +",
    "texture(u_texture, v_uv + dir * (2.0 / 3.0 - 0.5)));",
    "vec4 rgbaB = rgbaA * 0.5 + 0.25 * (",
    "texture(u_texture, v_uv + dir * -0.5) +",
    "texture(u_texture, v_uv + dir *  0.5));",
    "",
    "float lumaB = greenLuma(rgbaB.rgb);",
    "fragColor = (lumaB < lumaMin || lumaB > lumaMax) ? rgbaA : rgbaB;",
    "}",
  ].join("\n");

  // Create an offscreen framebuffer with HDR color texture and optional depth texture.
  // Uses RGBA16F when EXT_color_buffer_float is available, RGBA8 otherwise.
//
  function sceneWebGLRenderTarget(canvas: any, frameMeta: any) {
    return frameMeta && frameMeta.renderTarget || {
      framebuffer: null, width: canvas.width || 1, height: canvas.height || 1, linear: false,
    };
  }

//
  function scenePBRHasComposite(frameMeta: any) {
    return Boolean(frameMeta && typeof frameMeta.compositeBeforePost === "function");
  }

//
  function scenePBRHasFrameData(mesh: any, points: any, instances: any, lines: any, frameMeta: any, oceanResources: any) {
    return mesh || points || instances || lines || scenePBRHasComposite(frameMeta) || Boolean(oceanResources && oceanResources.renderer);
  }

//
  function scenePBRCompositePass(gl: any, frameMeta: any, target: any) {
    if (scenePBRHasComposite(frameMeta)) frameMeta.compositeBeforePost(target);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

//
  function scenePBRLineBundle(bundle: any, target: any, frameMeta: any) {
    return Object.assign({}, bundle, {
      outputLinear: target.linear,
      surfaces: scenePBRHasComposite(frameMeta) ? [] : bundle.surfaces,
    });
  }

  // The tide writes depth before these surfaces. A submerged panel stays hidden.
//
  function renderScenePBRSurfaces(gl: any, bundle: any, canvas: any, resources: any, target: any) {
    if (!bundle || !resources || !Array.isArray(bundle.surfaces) || bundle.surfaces.length === 0) return;
    target = target || sceneWebGLRenderTarget(canvas, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    // A view target projects from its own camera into its own rectangle.
    const eye = target.eye;
    if (eye) {
      bundle = Object.assign({}, bundle, { camera: eye.camera });
      gl.viewport(eye.viewport.x, eye.viewport.y, eye.viewport.width, eye.viewport.height);
    } else gl.viewport(0, 0, target.width, target.height);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
    var surfaceBundle = Object.assign({}, bundle, { outputLinear: target.linear });
    const surfaceSize = eye ? eye.viewport : target;
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "opaque");
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "alpha");
    renderSceneWebGLSurfaces(gl, surfaceBundle, surfaceSize, resources, "additive");
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    resources.stateCache.blendMode = "";
    resources.stateCache.depthMode = "";
  }

  function createScenePostFBO(gl: any, width: any, height: any, depthTexture?: any) {
    const hdr = Boolean(gl.getExtension("EXT_color_buffer_float")), fbo = gl.createFramebuffer();
    const mkTex = (intFmt: number, fmt: number, ty: number, filt: number, att: number) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, width, height, 0, fmt, ty, null);
      scenePBRTextureParameters(gl, filt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, att, gl.TEXTURE_2D, t, 0);
      return t;
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const colorTex = mkTex(hdr ? gl.RGBA16F : gl.RGBA8, gl.RGBA, hdr ? gl.FLOAT : gl.UNSIGNED_BYTE, gl.LINEAR, gl.COLOR_ATTACHMENT0);
    const depthTex = depthTexture ? mkTex(gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST, gl.DEPTH_ATTACHMENT) : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, colorTex, depthRB: null as any, depthTex, width, height, hdrSupported: hdr, colorFormat: hdr ? "rgba16f" : "rgba8" };
  }

  // Create a ping-pong FBO pair for multi-pass effect processing.
  function createScenePostPingPong(gl: any, width: any, height: any) {
    return {
      a: createScenePostFBO(gl, width, height),
      b: createScenePostFBO(gl, width, height),
    };
  }

  // Fullscreen quad geometry — two-triangle strip with position + UV.
  function createSceneFullscreenQuad(gl: any) {
    var vao = gl.createVertexArray();
    var vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    // Fullscreen quad: position(xy) + uv, 4 vertices as triangle strip.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,  0, 0,
       1, -1,  1, 0,
      -1,  1,  0, 1,
       1,  1,  1, 1,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    return { vao: vao, vbo: vbo };
  }

  // Draw a fullscreen quad using the bound shader program.
  function drawSceneFullscreenQuad(gl: any, quadVAO: any) {
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  // Compile and link a post-processing shader program from the shared
  // vertex shader and a specific fragment shader source.
  function createScenePostProgram(gl: any, fragmentSource: any) {
    return scenePBRCreateProgramInfo(gl, SCENE_POST_VERTEX_SOURCE, fragmentSource, "Post-process shader", function() { return {}; });
  }

  function sceneWebGLNormalizeCustomShaderSource(source: any) {
    if (typeof source !== "string" || source.length === 0) {
      return source;
    }
    if (/^\s*#version\s+300\s+es\b/.test(source)) {
      source = source.replace(/\bprecision\s+(lowp|mediump|highp)\s+int\s*;/g, "precision highp int;");
      return /\bprecision\s+highp\s+int\s*;/.test(source) ? source
        : source.replace(/^(\s*#version[^\r\n]*)(\r?\n|$)/, "$1\nprecision highp int;\n");
    }
    let out = source.replace(/\bprecision\s+(lowp|mediump|highp)\s+float\s*;/g, "precision highp float;");
    out = out.replace(/\bprecision\s+(lowp|mediump|highp)\s+int\s*;/g, "precision highp int;");
    out = /\bprecision\s+highp\s+float\s*;/.test(out) ? out
      : "precision highp float;\n" + out;
    out = /\bprecision\s+highp\s+int\s*;/.test(out) ? out
      : out.replace(/precision\s+highp\s+float\s*;/, "precision highp float;\nprecision highp int;");
    return out;
  }

  // createSceneCustomPostProgram: links a Selena post program using the
  // caller-supplied vertex source (Selena emits its own vertex GLSL).
  function createSceneCustomPostProgram(gl: any, vertexSource: any, fragmentSource: any) {
    vertexSource = sceneWebGLNormalizeCustomShaderSource(vertexSource);
    fragmentSource = sceneWebGLNormalizeCustomShaderSource(fragmentSource);
    return scenePBRCreateProgramInfo(gl, vertexSource, fragmentSource, "Custom post shader", function() { return {}; });
  }

  // Dispose an FBO and its attachments.
  function disposeScenePostFBO(gl: any, fboObj: any) {
    if (!fboObj) return;
    if (fboObj.specularTex) gl.deleteTexture(fboObj.specularTex);
    if (fboObj.colorTex) gl.deleteTexture(fboObj.colorTex);
    if (fboObj.depthTex) gl.deleteTexture(fboObj.depthTex);
    if (fboObj.depthRB) gl.deleteRenderbuffer(fboObj.depthRB);
    if (fboObj.fbo) gl.deleteFramebuffer(fboObj.fbo);
  }
