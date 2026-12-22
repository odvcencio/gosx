// Temporal anti-aliasing with its motion vectors, depth of field and auto
// exposure ship in bootstrap-feature-scene3d-postfx-webgl.js, which a page
// fetches with the renderer chunk only when a scene declares them. These
// stand-ins keep the renderer's calls in place: each one delegates to the
// chunk once it has loaded and does nothing before that.
function sceneWebGLPostfxHelpers() {
  return { SCENE_POST_VIEW_POSITION_GLSL: SCENE_POST_VIEW_POSITION_GLSL, createSceneFullscreenQuad: createSceneFullscreenQuad,
    createScenePostFBO: createScenePostFBO, createScenePostProgram: createScenePostProgram, disposeScenePostFBO: disposeScenePostFBO,
    drawSceneFullscreenQuad: drawSceneFullscreenQuad, objectIsSkinned: objectIsSkinned, sceneInvertOrthonormalView: sceneInvertOrthonormalView,
    scenePBRCreateProgramInfo: sceneWebGLMotionProgramInfo, scenePBRProgramReady: scenePBRProgramReady, scenePBRRenderTruth: scenePBRRenderTruth,
    sceneWaterUniformLocation: sceneWaterUniformLocation,
    sceneWebGLLinearSRGBToDisplayP3: sceneWebGLLinearSRGBToDisplayP3,
    sceneWebGLLinearDisplayP3ToSRGB: sceneWebGLLinearDisplayP3ToSRGB,
    sceneWebGLMapLinearDisplayP3Gamut: sceneWebGLMapLinearDisplayP3Gamut,
    sceneWebGLPostfxColorVector: sceneWebGLPostfxColorVector };
}
// sceneWebGLPostfxModule returns an object with inert's methods. The first
// call after the chunk lands builds the real module from args.
function sceneWebGLPostfxModule(name: string, inert: any, args: any[]) {
  var impl: any = null, out: any = {};
  for (const method of Object.keys(inert)) {
    out[method] = (...values: any[]) => {
      if (!impl) impl = (window as any).__gosx_scene3d_postfx_webgl_api?.[name]?.call(null, ...args, sceneWebGLPostfxHelpers());
      return (impl || inert)[method](...values);
    };
  }
  return out;
}
// A temporal pass uses the same program cache and framebuffer bindings as
// the rest of post. Both history targets must support a depth blit.
function sceneWebGLTemporalHost(gl: any, post: any) {
  // Eight centred Halton samples (bases 2 and 3), with integer numerators.
  const xs = [0, -4, 4, -6, 2, -2, 6, -7], ys = [-3, 3, -7, -1, 5, -5, 1, 7];
  return {
    ...post,
    jitter(projection: Float32Array, uv: Float32Array, index: number, w: number, h: number) {
      const x = uv[0] = xs[index % 8]! / (16 * w);
      const y = uv[1] = ys[index % 8]! / (18 * h);
      for (let i = 0; i < 16; i += 4) {
        projection[i] += 2 * x * projection[i + 3];
        projection[i + 1] += 2 * y * projection[i + 3];
      }
    },
    targets(w: number, h: number) {
      if (!gl.getExtension("EXT_color_buffer_float") || !gl.blitFramebuffer || !gl.checkFramebufferStatus) return null;
      const pair = [createScenePostFBO(gl, w, h, true), createScenePostFBO(gl, w, h, true)];
      for (const target of pair) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          for (const fbo of pair) disposeScenePostFBO(gl, fbo);
          return null;
        }
      }
      return pair;
    },
    copyDepth(source: any, output: any, w: number, h: number) {
      post.clearPostTextureBindings();
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, output.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    },
  };
}
function sceneWebGLPostfxTemporal(gl: any, host: any) {
  return sceneWebGLPostfxModule("temporal", {
    prepare: () => false, motion() {}, resolve: (input: any) => input, reset() {}, ready: () => false, dispose() {},
    valid: () => false, resetReason: () => "", resetCount: () => 0, protectedTextures: (): any[] => [],
  }, [gl, sceneWebGLTemporalHost(gl, host)]);
}

// Never draw into a sampled image or into the FBO supplying scene depth.
function sceneWebGLPostSelectTarget(input: any, scene: any, aux: any, scratch: any, readsDepth: boolean, history: any[] = []) {
  function available(target: any) {
    return target && target.colorTex !== input && !history.includes(target) && !history.includes(target.colorTex);
  }
  if (available(aux)) return aux;
  if (!readsDepth && available(scene)) return scene;
  return available(scratch) ? scratch : null;
}
function sceneWebGLPostfxAutoExposure(gl: any) {
  return sceneWebGLPostfxModule("autoExposure", { apply: () => false, dispose() {} }, [gl]);
}
// Without the chunk a "dof" effect copies its input.
var SCENE_POST_DOF_PASSTHROUGH = "#version 300 es\nprecision highp float;\nin vec2 v_uv;\nuniform sampler2D u_texture;\nout vec4 fragColor;\n" +
  "void main() { fragColor = texture(u_texture, v_uv); }";
function sceneWebGLPostfxDOFSource(): string {
  var api = (window as any).__gosx_scene3d_postfx_webgl_api;
  return api && api.dofSource || SCENE_POST_DOF_PASSTHROUGH;
}

// Linear-light color helpers shared with the postfx shader. The matrix rows
// are normalized so neutral colors stay neutral despite rounded coefficients.
function sceneWebGLLinearSRGBToDisplayP3(rgb: ArrayLike<number>): [number, number, number] {
  const r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
  const g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
  const b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
  return [
    (0.82259287 * r + 0.17753395 * g) / 1.00012682,
    (0.03319951 * r + 0.96678350 * g) / 0.99998301,
    (0.01708535 * r + 0.07239572 * g + 0.91030148 * b) / 0.99978255,
  ];
}

function sceneWebGLLinearDisplayP3ToSRGB(rgb: ArrayLike<number>): [number, number, number] {
  const p3r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
  const p3g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
  const p3b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
  const a = 0.82259287 / 1.00012682, b = 0.17753395 / 1.00012682;
  const c = 0.03319951 / 0.99998301, d = 0.96678350 / 0.99998301;
  const e = 0.01708535 / 0.99978255, f = 0.07239572 / 0.99978255, g = 0.91030148 / 0.99978255;
  const determinant = a * d - b * c;
  const r = (d * p3r - b * p3g) / determinant;
  const green = (a * p3g - c * p3r) / determinant;
  return [r, green, (p3b - e * r - f * green) / g];
}

function sceneWebGLNormalizeGamutMode(mode: unknown): number {
  return mode === 1 || mode === true || mode === "p3" || mode === "display-p3" ? 1 : 0;
}

function sceneWebGLNormalizeEDRHeadroom(value: unknown): number {
  const headroom = Number(value);
  return Number.isFinite(headroom) ? Math.max(1, Math.min(16, headroom)) : 1;
}

function sceneWebGLMapLinearDisplayP3Gamut(rgb: ArrayLike<number>, edrHeadroom: number = 1): [number, number, number] {
  const r = Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0;
  const g = Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0;
  const b = Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0;
  const headroom = sceneWebGLNormalizeEDRHeadroom(edrHeadroom);
  if (r >= 0 && g >= 0 && b >= 0 && r <= headroom && g <= headroom && b <= headroom) return [r, g, b];

  const weightSum = 0.22897456 + 0.69173852 + 0.07928691;
  const luminance = Math.max(0, Math.min(headroom,
    (0.22897456 * r + 0.69173852 * g + 0.07928691 * b) / weightSum));
  const dr = r - luminance, dg = g - luminance, db = b - luminance;
  let low = 0, high = 1;
  for (let step = 0; step < 24; step++) {
    const chroma = (low + high) * 0.5;
    const candidateR = luminance + chroma * dr;
    const candidateG = luminance + chroma * dg;
    const candidateB = luminance + chroma * db;
    if (candidateR >= 0 && candidateG >= 0 && candidateB >= 0 &&
      candidateR <= headroom && candidateG <= headroom && candidateB <= headroom) low = chroma;
    else high = chroma;
  }
  return [
    Math.max(0, Math.min(headroom, luminance + low * dr)),
    Math.max(0, Math.min(headroom, luminance + low * dg)),
    Math.max(0, Math.min(headroom, luminance + low * db)),
  ];
}

// SDR sRGB remains an identity path; P3 conversion and gamut mapping are
// opt-in. Extended headroom is kept for either output mode.
function sceneWebGLPostfxColorVector(rgb: ArrayLike<number>, gamutMode: unknown = 0, edrHeadroom: number = 1): [number, number, number] {
  if (sceneWebGLNormalizeGamutMode(gamutMode) === 0) {
    return [
      Number.isFinite(Number(rgb[0])) ? Number(rgb[0]) : 0,
      Number.isFinite(Number(rgb[1])) ? Number(rgb[1]) : 0,
      Number.isFinite(Number(rgb[2])) ? Number(rgb[2]) : 0,
    ];
  }
  return sceneWebGLMapLinearDisplayP3Gamut(sceneWebGLLinearSRGBToDisplayP3(rgb), edrHeadroom);
}
var SCENE_POST_RCAS_SOURCE = [
  "#version 300 es",
  "precision highp float;",
  "in vec2 v_uv;",
  "uniform sampler2D u_texture;",
  "uniform float u_strength;",
  "uniform float u_clamp;",
  "uniform float u_gamutMode;",
  "uniform float u_edrHeadroom;",
  "out vec4 fragColor;",
  "vec3 linearSRGBToDisplayP3(vec3 c) {",
  "    return vec3(dot(c, vec3(0.82259287, 0.17753395, 0.0)) / 1.00012682,",
  "                dot(c, vec3(0.03319951, 0.96678350, 0.0)) / 0.99998301,",
  "                dot(c, vec3(0.01708535, 0.07239572, 0.91030148)) / 0.99978255);",
  "}",
  "vec3 mapDisplayP3Gamut(vec3 c, float headroom) {",
  "    for (int i = 0; i < 3; i++) { if (isnan(c[i]) || isinf(c[i])) c[i] = 0.0; }",
  "    if (all(greaterThanEqual(c, vec3(0.0))) && all(lessThanEqual(c, vec3(headroom)))) return c;",
  "    vec3 weights = vec3(0.22897456, 0.69173852, 0.07928691);",
  "    float y = clamp(dot(c, weights) / dot(vec3(1.0), weights), 0.0, headroom);",
  "    vec3 delta = c - vec3(y);",
  "    float low = 0.0, high = 1.0;",
  "    for (int i = 0; i < 24; i++) {",
  "        float chroma = (low + high) * 0.5;",
  "        vec3 candidate = vec3(y) + chroma * delta;",
  "        if (all(greaterThanEqual(candidate, vec3(0.0))) && all(lessThanEqual(candidate, vec3(headroom)))) low = chroma;",
  "        else high = chroma;",
  "    }",
  "    return clamp(vec3(y) + low * delta, vec3(0.0), vec3(headroom));",
  "}",
  "vec3 rcasCompress(vec3 c) {",
  "    float l = max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0);",
  "    return c / (1.0 + l);",
  "}",
  "void main() {",
  "    ivec2 dims = textureSize(u_texture, 0);",
  "    ivec2 px = clamp(ivec2(v_uv * vec2(dims)), ivec2(0), dims - ivec2(1));",
  "    vec4 cRaw = texelFetch(u_texture, px, 0);",
  "    vec3 c = max(rcasCompress(cRaw.rgb), 0.0);",
  "    vec3 n = max(rcasCompress(texelFetch(u_texture, clamp(px + ivec2(0, -1), ivec2(0), dims - ivec2(1)), 0).rgb), 0.0);",
  "    vec3 s = max(rcasCompress(texelFetch(u_texture, clamp(px + ivec2(0,  1), ivec2(0), dims - ivec2(1)), 0).rgb), 0.0);",
  "    vec3 w = max(rcasCompress(texelFetch(u_texture, clamp(px + ivec2(-1, 0), ivec2(0), dims - ivec2(1)), 0).rgb), 0.0);",
  "    vec3 e = max(rcasCompress(texelFetch(u_texture, clamp(px + ivec2( 1, 0), ivec2(0), dims - ivec2(1)), 0).rgb), 0.0);",
  "    vec3 min4 = min(min(n, s), min(w, e));",
  "    vec3 max4 = max(max(n, s), max(w, e));",
  "    vec3 hitMin = min(min4, c) / max(4.0 * max4, vec3(1e-4));",
  "    vec3 hitMax = (vec3(1.0) - max(max4, c)) / max(4.0 * (vec3(1.0) - min4), vec3(1e-4));",
  "    vec3 lobe3 = min(hitMin, hitMax);",
  "    float limit = clamp(0.25 - 0.18 * clamp(u_clamp, 0.0, 1.0), 0.04, 0.25);",
  "    float lobe = max(-limit, -min(lobe3.r, min(lobe3.g, lobe3.b)));",
  "    float weight = clamp(lobe * clamp(u_strength, 0.0, 1.0), -0.24, 0.0);",
  "    vec3 sharpened = (c + weight * (n + s + w + e)) / (1.0 + 4.0 * weight);",
  "    float scale = max(dot(cRaw.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0);",
  "    float restore = 1.0 + scale;",
  "    vec3 color = max(sharpened * restore, vec3(0.0));",
  "    if (u_gamutMode > 0.5) color = mapDisplayP3Gamut(linearSRGBToDisplayP3(color), clamp(u_edrHeadroom, 1.0, 16.0));",
  "    fragColor = vec4(color, cRaw.a);",
  "}",
].join("\n");

function sceneWebGLPostfxRCASSource(): string {
  return SCENE_POST_RCAS_SOURCE;
}

function sceneWebGLApplySharpen(gl: any, pass: any, inputTex: any, effect: any, targetFBO: any, w: number, h: number) {
  if (!pass || !pass.prog) return inputTex;
  pass.begin(pass.prog, inputTex, targetFBO, w, h);
  gl.uniform1f(sceneWaterUniformLocation(gl, pass.prog.program, "u_strength"), Math.max(0, Math.min(1, sceneNumber(effect && effect.strength, 0.5))));
  gl.uniform1f(sceneWaterUniformLocation(gl, pass.prog.program, "u_clamp"), Math.max(0, Math.min(1, sceneNumber(effect && effect.clamp, 0.25))));
  gl.uniform1f(sceneWaterUniformLocation(gl, pass.prog.program, "u_gamutMode"), sceneWebGLNormalizeGamutMode(effect && effect.gamutMode));
  gl.uniform1f(sceneWaterUniformLocation(gl, pass.prog.program, "u_edrHeadroom"), sceneWebGLNormalizeEDRHeadroom(effect && effect.edrHeadroom));
  drawSceneFullscreenQuad(gl, pass.vao);
  return targetFBO ? targetFBO.colorTex : null;
}

// MSAA renderbufferStorageMultisample + blitFramebuffer resolve helper for WebGL2 postfx.
function createSceneWebGLMSAAResolveHelper(gl: any) {
  var fbo: any = null, colorRB: any = null, specularRB: any = null, depthRB: any = null, curW = 0, curH = 0, curSamples = 0, curHDR = false, curSelective = false;

  function dispose() {
    if (fbo) gl.deleteFramebuffer(fbo);
    for (const rb of [colorRB, specularRB, depthRB]) if (rb) gl.deleteRenderbuffer(rb);
    fbo = colorRB = specularRB = depthRB = null;
    curW = curH = curSamples = 0;
  }

  // Returns null when the target should stay single-sample: one sample asked for,
  // or a device that cannot complete the multisampled framebuffer.
  function ensure(width: number, height: number, requestedSamples: number, hdrSupported: boolean, selective: boolean, qualityOptions: any = {}) {
    if (!(requestedSamples > 1)) {
      dispose();
      return null;
    }
    const maxSamples = Number(gl.getParameter(gl.MAX_SAMPLES)) || 1;
    const samples = Math.floor(Math.min(maxSamples, sceneNumber(qualityOptions.msaaSampleCap, maxSamples), sceneNumber(requestedSamples, 4)));
    selective = selective && qualityOptions.selectiveSpecular !== false;
    if (samples <= 1) {
      dispose();
      return null;
    }
    var w = Math.max(1, Math.floor(width));
    var h = Math.max(1, Math.floor(height));
    if (fbo && curW === w && curH === h && curSamples === samples && curHDR === hdrSupported && curSelective === selective) {
      return { framebuffer: fbo, width: curW, height: curH, samples: curSamples };
    }
    dispose();
    var colorFormat = hdrSupported ? gl.RGBA16F : gl.RGBA8;
    fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const attach = (attachment: number, format: number) => {
      const rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, rb);
      return rb;
    };
    colorRB = attach(gl.COLOR_ATTACHMENT0, colorFormat);
    if (selective && hdrSupported) specularRB = attach(gl.COLOR_ATTACHMENT1, colorFormat);
    depthRB = attach(gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24);
    gl.drawBuffers(specularRB ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0]);
    const complete = !gl.checkFramebufferStatus || gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete) {
      dispose();
      return null;
    }

    curW = w; curH = h; curSamples = samples; curHDR = hdrSupported; curSelective = selective;
    return { framebuffer: fbo, width: curW, height: curH, samples: curSamples };
  }

  function resolve(targetFBO: any, resolveDepth: boolean = true) {
    if (!fbo || !targetFBO || !targetFBO.fbo) return false;
    var w = Math.min(curW, Math.max(1, Math.floor(targetFBO.width || curW)));
    var h = Math.min(curH, Math.max(1, Math.floor(targetFBO.height || curH)));
    const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    try {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, targetFBO.fbo);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
      gl.blitFramebuffer(0, 0, curW, curH, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      if (specularRB && targetFBO.specularTex) {
        gl.readBuffer(gl.COLOR_ATTACHMENT1);
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, targetFBO.specularTex, 0);
        gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1]);
        gl.blitFramebuffer(0, 0, curW, curH, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
      }
      if (resolveDepth && targetFBO.depthTex) {
        gl.blitFramebuffer(0, 0, curW, curH, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      }
      return true;
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    }
  }

  return { ensure, resolve, samples: () => curSamples, dispose };
}

// A temporal chain can disappear while KHR_parallel_shader_compile still
// owns its programs. Retire those initializers before releasing GL objects.
function sceneWebGLMotionProgramInfo(...args: Parameters<typeof scenePBRCreateProgramInfo>) {
  const info = scenePBRCreateProgramInfo(...args), gl = args[0];
  if (!info) return null;
  info.dispose = function() {
    const pending = scenePBRProgramStates.get(info.program);
    if (pending?.status === "failed") return;
    if (pending?.status === "pending") {
      scenePBRCompileContexts.get(gl)?.pending.delete(pending);
      pending.programInitializers = [];
      pending.status = "failed";
    }
    gl.deleteProgram(info.program);
    gl.deleteShader(info.vertexShader);
    gl.deleteShader(info.fragmentShader);
  };
  return info;
}
