  // The WebGL2 post-processing chain itself.
  // Post-processing manager — orchestrates an effect chain between the
  // scene render and the final screen blit.
  // resolveSelenaUniform: the renderer's Selena uniform resolver
  // (selenaUniformValue), injected the same way the WebGPU post processor
  // takes sceneSelenaUniformData. It is what supplies RESERVED auto-uniforms
  // (time, mvp, modelMatrix, normalMatrix, and the context-class names) that
  // never appear in an effect's author-supplied uniform map. Without it a
  // custom post pass silently reads 0 for every reserved uniform.
  var SCENE_POST_BLIT_SOURCE = [
    "#version 300 es",
    "precision highp float;",
    "in vec2 v_uv;",
    "uniform sampler2D u_texture;",
    "out vec4 fragColor;",
    "void main() {",
    "    fragColor = texture(u_texture, v_uv);",
    "}",
  ].join("\n");

  const SCENE_WEBGL_RENDER_TRUTH_NOOP = {
    enabled: function() { return false; }, chain: function(): any[] { return []; },
    mark: function() {}, publish: function() {}, record: function() {},
    PIPELINE_MISSING: "missing", PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed", PIPELINE_OK: "ok",
  };
  function scenePBRRenderTruth() {
    return typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api || SCENE_WEBGL_RENDER_TRUTH_NOOP;
  }

  // screen-fx.ts: occlusion, reflections, transparency and glare; absent until a scene uses one.
  function sceneWebGLScreenFX() { return typeof window !== "undefined" ? (window as any).__gosx_scene3d_screen_fx_api : undefined; }
  function sceneWebGLDepthFxPass(state: any, effect: any, i: number, ...rest: any[]) { var api = effect.kind === "smaa" ? window.__gosx_scene3d_smaa_api : window.__gosx_scene3d_depthfx_api; var screen = sceneWebGLScreenFX(); if (screen?.handles(effect.kind)) api = screen; return api ? api.webglRun(state, effect, i, ...rest) : rest[0]; } // decals, motion blur (depthfx.ts) and SMAA (smaa.ts)
  // Weighted transparency while the alpha meshes draw; null when it is off.
  function sceneWebGLScreenOIT(gl: any, on: boolean, views: any, effects: any[], target: any, w: number, h: number) { return on && !views ? sceneWebGLScreenFX()?.oit(gl, effects, target, w, h) : null; }
  // TAA jitters the projection; the line pass needs the same shift in clip space.
  function sceneWebGLPrepareTemporal(post: any, effects: any[], projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any, clipJitter: number[]) {
    const x = projection[12]! - projection[8]!, y = projection[13]! - projection[9]!;
    const active = post.prepareTemporal(effects, projection, view, canJitter, lights);
    clipJitter[0] = projection[12]! - projection[8]! - x; clipJitter[1] = projection[13]! - projection[9]! - y;
    return active;
  }
  function sceneWebGLScreenChain(effects: any[], environment: any): any[] { return sceneWebGLScreenFX()?.chain(effects, environment) ?? effects; }
  function sceneWebGLDepthFxDispose(state: any) { window.__gosx_scene3d_smaa_api?.dispose(state); sceneWebGLScreenFX()?.dispose(state); window.__gosx_scene3d_depthfx_api?.dispose(state); }
  // The WebGL2 post chain's tone mapping name to u_toneMapMode (no closure state).
  function scenePostToneMapMode(mode: any) {
    if (typeof mode === "string") {
      var normalized = mode.trim().toLowerCase();
      if (normalized === "linear" || normalized === "none") return 0;
      if (normalized === "reinhard") return 2;
      if (normalized === "filmic") return 3;
      if (normalized === "gt") return 5;
      if (normalized === "agx") return 6;
    }
    return 1;
  }
  function createScenePostProcessor(gl: any, resolveSelenaUniform: any) {

    var quad = createSceneFullscreenQuad(gl);
    var temporal: any = null;
    var temporalEnabled = false;
    var sceneFBO: any = null;
    var auxFBO: any = null;
    var scratchFBO: any = null;
    var pingPong: any = null;
    // The canvas cannot antialias a scene drawn offscreen, so the scene draws into multisampled buffers that resolve into sceneFBO.
    var msaa = createSceneWebGLMSAAResolveHelper(gl);
    const resolveScene = () => { msaa.resolve(sceneFBO, true, false); return sceneFBO.fbo; };
    var atmospherePost = createSceneAtmospherePostWebGL({ gl, quad, getProgram, beginPostPass });
    var mipBloom = createSceneWebGLMipBloom({ gl: gl, quad: quad, getProgram: getProgram, beginPostPass: beginPostPass, compositeSource: SCENE_POST_BLOOM_COMPOSITE_SOURCE });
    function postFrameContext(projection: any, view: any, lights: any) { return projection && projection.projection ? projection : { projection: projection, view: view, lights: lights }; }
    var currentLinearInput = true;
    var currentWidth = 0, depthFx: any = { gl: gl, viewGLSL: SCENE_POST_VIEW_POSITION_GLSL };
    var currentHeight = 0;
    var hdrDegradationReported = false;
    // Lazily compiled shader programs, keyed by effect name.
    var programs = {};
    // Custom post program cache: name → program | null (null = failed, skip).
    var customPostPrograms: any = {};
    // Failed custom post names (to warn once only).
    var customPostFailed: Record<string, boolean> = {};

    // Get or compile a post-processing program.
    function getProgram(name: any, fragmentSource: any) {
      return scenePBRGetPostProgram(gl, programs, name, fragmentSource);
    }

    // --- Render truth -------------------------------------------------------
    // createScenePostProcessor lives at module scope, a SIBLING of the renderer
    // closure, so it cannot see webglRenderTruth(). Resolve the shared helpers
    // from the global the same way.
    function postProcessorRenderTruth() { return scenePBRRenderTruth(); }

    // postEffectPipelineState explains WHY an effect that did not draw did not
    // draw. WebGL compiles synchronously, so there is no "pending" state here:
    // either the GLSL was never supplied (missing), the compile/link was
    // rejected (failed), or a built-in program failed to build (failed).
    // Distinguishing these matters because a customPost that fails to compile
    // in Chrome but not Firefox is a translator disagreement, not a bad shader.
    function postEffectPipelineState(effect: any) {
      var api = postProcessorRenderTruth();
      if (!effect) return api.PIPELINE_MISSING;
      if (effect.kind === SCENE_POST_CUSTOM_POST) {
        var vertSrc = (typeof effect.vertexGLSL === "string") ? effect.vertexGLSL.trim() : "";
        var fragSrc = (typeof effect.fragmentGLSL === "string") ? effect.fragmentGLSL.trim() : "";
        // Absent GLSL is missing; supplied GLSL that did not draw failed compile/link.
        // Keeping exact line count preserves downstream Canopy function anchors.
        if (!vertSrc || !fragSrc) return api.PIPELINE_MISSING;
        return api.PIPELINE_FAILED;
      }
      return api.PIPELINE_MISSING;
    }

    // Clear all five temporal texture units before rebinding a previous output.
    function clearPostTextureBindings() {
      for (var unit = 0; unit < 5; unit++) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
    }

    function bindPostTexture(prog: any, unit: number, name: string, texture: any) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(location(prog, name), unit);
    }

    function finishPostPass(targetFBO: any) {
      drawSceneFullscreenQuad(gl, quad.vao);
      return targetFBO ? targetFBO.colorTex : null;
    }

    function location(prog: any, name: string) {
      return sceneWaterUniformLocation(gl, prog.program, name);
    }

    function scalar(prog: any, name: string, value: number) {
      gl.uniform1f(location(prog, name), value);
    }

    function beginPostPass(
      prog: any, inputTex: any, targetFBO: any, w: any, h: any, depth?: any,
      colorSampler = "u_texture",
      depthSampler = "u_depthTexture",
    ) {
      if (targetFBO && "fbo" in targetFBO) targetFBO = targetFBO.fbo;
      if (targetFBO) clearPostTextureBindings();
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO || null);
      gl.drawBuffers(targetFBO ? [gl.COLOR_ATTACHMENT0] : [gl.BACK]);
      gl.viewport(0, 0, w, h);
      gl.useProgram(prog.program);
      bindPostTexture(prog, 0, colorSampler, inputTex);
      if (depth) bindPostTexture(prog, 1, depthSampler, depth);
    }

    // Run a complete fullscreen pass and return the resulting color texture
    // (or null when rendering to screen).
    function postPass(prog: any, inputTex: any, targetFBO: any, w: any, h: any) {
      if (!scenePBRPassReady(gl, prog)) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      return finishPostPass(targetFBO);
    }

    function withScenePostScissor(w: any, h: any, bounds: any, draw: any) {
      if (!bounds) {
        draw();
        return;
      }
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds.x, Math.max(0, h - bounds.y - bounds.height), bounds.width, bounds.height);
      try {
        draw();
      } finally {
        gl.disable(gl.SCISSOR_TEST);
      }
    }

    // applyCustomPost: runs a Selena-emitted GLSL post pass.
    // Selena post contract (WebGL2 variant):
    //   vertex: attribute vec2 a_position (Selena-emitted vert); v_uv = a_position*0.5+0.5
    //   fragment: uniform sampler2D _sceneColor, sampler2D _sceneDepth + user params by name
    // On compile/link failure: skip once-warned, identity passthrough.
    function customPostCompileFailed(name: string) {
      scenePBRReportCustomPostFailure(name, customPostFailed, postProcessorRenderTruth());
    }

    function applyCustomPost(inputTex: any, depthTex: any, effect: any, targetFBO: any, w: any, h: any, bounds?: any) {
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom";
      var vertSrc = (typeof effect.vertexGLSL === "string") ? effect.vertexGLSL.trim() : "", fragSrc = (typeof effect.fragmentGLSL === "string") ? effect.fragmentGLSL.trim() : "";
      if (!vertSrc || !fragSrc) return inputTex;
      var cacheKey = name + "\x00" + vertSrc + "\x00" + fragSrc;
      if (customPostFailed[cacheKey]) return inputTex;
      if (!(cacheKey in customPostPrograms)) {
        var prog = createSceneCustomPostProgram(gl, vertSrc, fragSrc);
        if (!prog) {
          customPostCompileFailed(cacheKey);
          customPostPrograms[cacheKey] = null;
          return inputTex;
        }
        customPostPrograms[cacheKey] = prog;
      }
      var p = customPostPrograms[cacheKey];
      if (!scenePBRCustomPostPassReady(gl, p, cacheKey, customPostCompileFailed)) return inputTex;

      // A custom shader can read the same scene inputs as the built-in
      // depth passes, but declares its own sampler names.
      beginPostPass(
        p, inputTex, targetFBO, w, h, depthTex,
        "_sceneColor", "_sceneDepth");

      // Upload uniforms by name from shaderLayout. Every declared field is
      // resolved through the SAME resolver the mesh path and the WebGPU post
      // path use, so reserved auto-uniforms (time, mvp, modelMatrix,
      // normalMatrix, context-class names) get live engine values and
      // compiled layout defaults apply to fields the author did not set.
      // Reserved names deliberately win over the author map — that is the
      // resolver's own precedence (see selenaUniformValue), which exists so a
      // declared `param time`, whose compiled default of 0 ships inside
      // customUniforms, cannot shadow the clock.
      sceneWebGLUploadCustomPost(gl, p, effect, resolveSelenaUniform);

      withScenePostScissor(w, h, bounds, function() {
        drawSceneFullscreenQuad(gl, quad.vao);
      });
      return targetFBO ? targetFBO.colorTex : null;
    }

    // Apply the authored tone mapping curve.
    function applyToneMapping(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("toneMapping", SCENE_POST_TONEMAPPING_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_exposure", sceneNumber(effect.exposure, 1.0));
      gl.uniform1i(location(prog, "u_toneMapMode"), scenePostToneMapMode(effect.mode));
      gl.uniform1f(location(prog, "u_toneContrast"), sceneNumber(effect.contrast, 1.0));
      gl.uniform4fv(location(prog, "u_background"), effect.background || [0, 0, 0, -1]);
      return finishPostPass(targetFBO);
    }

    // Apply bloom: bright pass, horizontal blur, vertical blur, composite.
    // The bloom ping-pong buffers are allocated based on scaled scene dims
    // (not the pass dims, which flip to canvas dims on the last pass when
    // the composite writes directly to the screen).
    function applyBloom(inputTex: any, effect: any, targetFBO: any, passW: any, passH: any, scaledW: any, scaledH: any) {

      const bloomSource = effect.source === "specular" ? sceneFBO.specularTex : inputTex;
      if (!bloomSource) return inputTex;
      if (effect.mode === "mip") return mipBloom.apply({ input: inputTex, source: bloomSource, effect: effect, target: targetFBO, passWidth: passW, passHeight: passH, width: scaledW, height: scaledH });
      var brightProg = getProgram("bloomBright", SCENE_POST_BLOOM_BRIGHT_SOURCE);
      var blurProg = getProgram("bloomBlur", SCENE_POST_BLUR_SOURCE);
      var compositeProg = getProgram("bloomComposite", SCENE_POST_BLOOM_COMPOSITE_SOURCE);
      if (!brightProg || !blurProg || !compositeProg) return inputTex;

      // bloomScale is the bloom-internal downscale applied on top of the
      // main PostFX scaling. Defaults to 0.5 (v0.14.0 behavior). Out-of-range
      // values silently fall back to 0.5.
      var bloomScale = (effect.scale > 0 && effect.scale <= 1) ? effect.scale : 0.5;
      var halfW = Math.max(1, Math.floor(scaledW * bloomScale));
      var halfH = Math.max(1, Math.floor(scaledH * bloomScale));

      // Ensure ping-pong FBOs match the bloom target resolution.
      if (!pingPong || pingPong.a.width !== halfW || pingPong.a.height !== halfH) {
        if (pingPong) {
          disposeScenePostFBO(gl, pingPong.a);
          disposeScenePostFBO(gl, pingPong.b);
        }
        pingPong = createScenePostPingPong(gl, halfW, halfH);
      }

      var threshold = sceneNumber(effect.threshold, 0.8);
      const [step, sigma, weight] = sceneBloomBlur(effect.radius);
      var intensity = sceneNumber(effect.intensity, 0.5);

      beginPostPass(brightProg, bloomSource, pingPong.a.fbo, halfW, halfH);
      scalar(brightProg, "u_threshold", threshold);
      drawSceneFullscreenQuad(gl, quad.vao);

      // The vertical blur restores the result to A for compositing.
      for (let axis = 0; axis < 2; ++axis) {
        const from = axis ? pingPong.b : pingPong.a;
        const to = axis ? pingPong.a : pingPong.b;
        beginPostPass(blurProg, from.colorTex, to.fbo, halfW, halfH);
        gl.uniform2f(location(blurProg, "u_direction"), step * (1 - axis), step * axis);
        gl.uniform2f(location(blurProg, "u_blur"), sigma, weight);
        drawSceneFullscreenQuad(gl, quad.vao);
      }

      beginPostPass(compositeProg, inputTex, targetFBO, passW, passH);
      bindPostTexture(compositeProg, 1, "u_bloomTexture", pingPong.a.colorTex);
      scalar(compositeProg, "u_intensity", intensity);
      return finishPostPass(targetFBO);
    }

    // Apply vignette darkening.
    function applyVignette(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("vignette", SCENE_POST_VIGNETTE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_intensity", sceneNumber(effect.intensity, 1.0));
      return finishPostPass(targetFBO);
    }

    // Apply color grading.
    function applyColorGrade(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("colorGrade", SCENE_POST_COLORGRADE_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      scalar(prog, "u_exposure", sceneNumber(effect.exposure, 1.0));
      scalar(prog, "u_contrast", sceneNumber(effect.contrast, 1.0));
      scalar(prog, "u_saturation", sceneNumber(effect.saturation, 1.0));
      return finishPostPass(targetFBO);
    }

    // Apply FXAA edge anti-aliasing. Chain-end pass — no ping-pong FBOs, no
    // uniforms, single fullscreen draw (see SCENE_POST_FXAA_SOURCE).
    function applyFXAA(inputTex: any, effect: any, targetFBO: any, w: any, h: any) {
      var prog = getProgram("fxaa", SCENE_POST_FXAA_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h);
      return finishPostPass(targetFBO);
    }

    function applySSAO(inputTex: WebGLTexture | null, effect: any, targetFBO: any, w: any, h: any, projection: Float32Array) {
      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("ssao", SCENE_POST_SSAO_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      gl.uniformMatrix4fv(location(prog, "u_projection"), false, projection);
      scalar(prog, "u_bias", Math.max(0, sceneNumber(effect.bias, 0.01)));
      scalar(prog, "u_radius", sceneNumber(effect.radius, 4.0));
      scalar(prog, "u_intensity", sceneNumber(effect.intensity, 0.55));
      return finishPostPass(targetFBO);
    }

    function applyContactShadows(inputTex: any, effect: any, targetFBO: any, w: number, h: number, frame: any) {
      if (!sceneFBO || !sceneFBO.depthTex || !frame) return inputTex;
      var prog = getProgram("contactShadows", SCENE_POST_CONTACT_SHADOWS_SOURCE);
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      gl.uniformMatrix4fv(location(prog, "u_projection"), false, frame.projection);
      var light = sceneContactShadowLight(effect, frame.lights, frame.view);
      gl.uniform3f(location(prog, "u_lightDirection"), light[0], light[1], light[2]);
      gl.uniform4fv(location(prog, "u_contactParams"), sceneContactShadowParams(effect));
      return finishPostPass(targetFBO);
    }

    function applyDOF(inputTex: any, effect: any, targetFBO: any, w: any, h: any, camera: any) {
      if (!sceneFBO || !sceneFBO.depthTex) return inputTex;
      var prog = getProgram("dof", sceneWebGLPostfxDOFSource());
      if (!prog) return inputTex;
      beginPostPass(prog, inputTex, targetFBO, w, h, sceneFBO.depthTex);

      scalar(prog, "u_focusDistance", sceneNumber(effect.focusDistance, 8.0));
      scalar(prog, "u_aperture", sceneNumber(effect.aperture, 0.04));
      scalar(prog, "u_maxBlur", sceneNumber(effect.maxBlur, 8.0));
      scalar(prog, "u_blades", Math.max(0, Math.min(12, sceneNumber(effect.blades, 6))));
      scalar(prog, "u_near", Math.max(0.0001, sceneNumber(camera && camera.near, 0.05)));
      scalar(prog, "u_far", Math.max(0.1, sceneNumber(camera && camera.far, 128)));
      return finishPostPass(targetFBO);
    }

    // Simple blit — copy a texture to the screen without any processing.
    var blitProg: any = null;

    function blitToScreen(inputTex: any, w: any, h: any) {
      if (!blitProg) {
        blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
      }
      // postPass checks program readiness before binding the framebuffer.
      postPass(blitProg, inputTex, null, w, h);
    }

    return {
      preparePrograms: function(effects: any) {
        blitProg = scenePBRPreparePostPrograms(gl, effects, programs, customPostPrograms, customPostCompileFailed, blitProg); sceneWebGLWarmPost(gl, effects, programs, depthFx);
      },
      // Prepare the offscreen FBO for the main scene render. Takes the canvas
      // backing-store dimensions and the postfx maxPixels cap from the bundle.
      // Returns { width, height, factor } — the scaled render target dims plus
      // the scale factor applied. Callers must use these dims for gl.viewport,
      // uniforms like u_viewportHeight, and the apply() call.
	      begin: function(canvasW: any, canvasH: any, maxPixels: any, selective = false, linearInput = true, samples = 1, meta?: any) {
        currentLinearInput = linearInput;
        var factor = resolvePostFXFactor(maxPixels, canvasW * canvasH);
        var sw = Math.max(1, Math.floor(canvasW * factor));
        var sh = Math.max(1, Math.floor(canvasH * factor));

        // Invalidation key is scaled dims so both canvas resize and maxPixels
        // change trigger reallocation.
        if (sw !== currentWidth || sh !== currentHeight) {
          mipBloom.dispose(); atmospherePost.dispose();
          if (sceneFBO) disposeScenePostFBO(gl, sceneFBO);
          sceneFBO = createScenePostFBO(gl, sw, sh, true);
          if (!sceneFBO.hdrSupported && !hdrDegradationReported) {
            hdrDegradationReported = true;
            console.warn("[gosx] WebGL post uses an RGBA8 LDR intermediate.");
            postProcessorRenderTruth().record("post-hdr-degraded", "rgba8-no-ext-color-buffer-float");
          }
          if (auxFBO) disposeScenePostFBO(gl, auxFBO);
          auxFBO = null;
          if (scratchFBO) disposeScenePostFBO(gl, scratchFBO);
          scratchFBO = null;
          currentWidth = sw;
          currentHeight = sh; depthFx.width = sw; depthFx.height = sh; // the chain size SMAA reads
        }
          sceneWebGLSpecularTarget(gl, sceneFBO, selective && sceneFBO.hdrSupported);
	        clearPostTextureBindings();
	        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
            gl.drawBuffers(sceneFBO.specularTex ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0]);
        const multi = msaa.ensure(sw, sh, samples, sceneFBO.hdrSupported, selective, meta?.qualityOptions);
        if (multi) gl.bindFramebuffer(gl.FRAMEBUFFER, multi.framebuffer);
	        return {
            framebuffer: multi ? multi.framebuffer : sceneFBO.fbo, resolve: multi ? resolveScene : null, resolved: sceneFBO.fbo, colorTexture: sceneFBO.colorTex, width: sw,
            height: sh,
            factor: factor,
            hdrSupported: sceneFBO.hdrSupported,
            colorFormat: sceneFBO.colorFormat,
          };
	      },

      releaseSpecular: function() { if (sceneFBO) sceneWebGLSpecularTarget(gl, sceneFBO, false); },
      prepareTemporal: function(effects: any[], projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any) {
        if (!canJitter) { if (temporal) temporal.reset(); temporalEnabled = false; return false; }
        if (!temporal) temporal = sceneWebGLPostfxTemporal(gl, { vao: quad.vao, getProgram, beginPostPass, bindPostTexture, clearPostTextureBindings });
        temporalEnabled = temporal.prepare(effects, { width: currentWidth, height: currentHeight }, projection, view, canJitter, lights);
        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
        return temporalEnabled;
      },
      resetTemporal: function() { if (temporal) { temporal.dispose(); temporal = null; } temporalEnabled = false; }, temporalMotion: function(bundle: any, helpers: any) { resolveScene(); return temporal?.motion(bundle, helpers, sceneFBO); },
      diagnostics: function() {
        var hdrSupported = Boolean(sceneFBO && sceneFBO.hdrSupported);
        return {
          linearSceneInput: currentLinearInput,
          hdrIntermediate: hdrSupported,
          intermediateFormat: sceneFBO ? sceneFBO.colorFormat : "unallocated",
          degraded: Boolean(sceneFBO && !hdrSupported),
          degradationReason: sceneFBO && !hdrSupported ? "missing-ext-color-buffer-float" : "", taaHistoryValid: temporal?.valid() ?? false, taaResets: temporal?.resetCount() ?? 0, taaResetReason: temporal?.resetReason() ?? "",
        };
      },

      // Process the effect chain and output to the screen. Takes the scaled
      // dims (for intermediate FBO writes) and the canvas dims (for the final
      // blit to the default framebuffer).
      apply: function(effects: any, scaledW: any, scaledH: any, canvasW: any, canvasH: any, camera: any, projection: any, view: any, lights: any) {
        var atmosphereContext = postFrameContext(projection, view, lights); projection = atmosphereContext.projection; view = atmosphereContext.view; lights = atmosphereContext.lights;
        atmospherePost.begin(effects);
        if (sceneFBO.specularTex) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFBO.fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
          gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); // Replace retained pixels after additive geometry.

        // Per-effect render truth. Built only under the diagnostics tier.
        // Each apply* helper returns the INPUT texture unchanged when it takes
        // its identity/failure path, so "output !== input" is a reliable proxy
        // for "this effect actually rendered" -- and a null return means the
        // pass wrote straight to the default framebuffer, which is also a real
        // dispatch. Both are counted; anything else is a dead pass.
        var truthApi = postProcessorRenderTruth();
        var postChain = truthApi.enabled() ? truthApi.chain(effects) : null;
        var currentTexture = sceneFBO.colorTex;
        var stats = {
          postDOMRegionBoundedPasses: 0,
          postDOMRegionBoundedSkips: 0,
          postDOMRegionBoundedPixels: 0,
        };

        // Multi-effect chains need an auxiliary full-res FBO for intermediate
        // results. Allocated at SCALED dims, not canvas dims.
        if (effects.length > 1 && !auxFBO) {
          auxFBO = createScenePostFBO(gl, scaledW, scaledH);
        }

        for (var i = 0; i < effects.length; i++) {
          var effect = effects[i];
          var isLast = (i === effects.length - 1);

          var targetFBO = null;
          if (!isLast) {
            var readsDepth = sceneWebGLPostReadsDepth(effect.kind);
            if (readsDepth && auxFBO && currentTexture === auxFBO.colorTex && (!scratchFBO || scratchFBO.width !== scaledW || scratchFBO.height !== scaledH)) {
              if (scratchFBO) disposeScenePostFBO(gl, scratchFBO);
              scratchFBO = createScenePostFBO(gl, scaledW, scaledH);
            }
            // History textures are protected destinations (see the selector):
            // they hold last frame's resolve, never ordinary ping-pong targets.
            targetFBO = sceneWebGLPostSelectTarget(currentTexture, sceneFBO, auxFBO, scratchFBO, readsDepth, temporal?.protectedTextures());
          }

          // Intermediate passes run at scaled dims; the final pass targets
          // the default framebuffer at canvas dims.
          var passW = isLast ? canvasW : scaledW;
          var passH = isLast ? canvasH : scaledH;
          var inputTexture = currentTexture;
          var forcedPipelineState = "";
          var forcedDispatch = null;

          switch (effect.kind) {
            //
            case "atmosphere": currentTexture = atmospherePost.apply({input: currentTexture, effect, target: targetFBO, width: scaledW, height: scaledH, passWidth: passW, passHeight: passH, depth: sceneFBO.depthTex, context: atmosphereContext}); break;
            case "volumetricFog": case "volumetrics": case "volumetric": case "volumetricClouds": currentTexture = atmospherePost.fog({input: currentTexture, effect, target: targetFBO, width: passW, height: passH, depth: sceneFBO.depthTex, context: atmosphereContext}); break;
            case SCENE_POST_TONE_MAPPING:
              currentTexture = applyToneMapping(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_BLOOM:
              currentTexture = applyBloom(currentTexture, effect, targetFBO, passW, passH, scaledW, scaledH);
              break;
            case SCENE_POST_VIGNETTE:
              currentTexture = applyVignette(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_COLOR_GRADE:
              currentTexture = applyColorGrade(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_SSAO:
              projection = projection || scenePBRProjectionMatrixForCamera(camera, canvasW / Math.max(1, canvasH));
              currentTexture = sceneWebGLScreenFX() ? sceneWebGLDepthFxPass(depthFx, effect, i, currentTexture, targetFBO, passW, passH, sceneFBO.depthTex, atmosphereContext) : applySSAO(currentTexture, effect, targetFBO, passW, passH, projection);
              break;
            case "contactShadows":
              currentTexture = applyContactShadows(currentTexture, effect, targetFBO, passW, passH, { projection: projection, view: view, lights: lights });
              break;
            case SCENE_POST_DOF:
              currentTexture = applyDOF(currentTexture, effect, targetFBO, passW, passH, camera);
              break;
            case "taa":
              if (temporal && temporal.ready()) currentTexture = temporal.resolve(currentTexture, sceneFBO, effect, { projection: projection, view: view });
              if (!temporalEnabled) currentTexture = applyFXAA(currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_FXAA:
              currentTexture = applyFXAA(currentTexture, effect, targetFBO, passW, passH);
              break;
            case "sharpen":
              currentTexture = sceneWebGLApplySharpen(gl, { vao: quad.vao, prog: getProgram("sharpen", sceneWebGLPostfxRCASSource()), begin: beginPostPass }, currentTexture, effect, targetFBO, passW, passH);
              break;
            case SCENE_POST_CUSTOM_POST: {
              // Selena post contract (WebGL2): use provided GLSL pair.
              // On failure the pass is skipped (identity passthrough).
              //
              // Assign UNCONDITIONALLY, exactly like every built-in pass above.
              // Every apply* helper shares one return protocol:
              //   targetFBO present -> the texture it rendered into
              //   targetFBO null    -> null, meaning "this was the LAST pass and
              //                        it already drew to the default framebuffer"
              // and the identity/failure paths return the INPUT texture, never
              // null. This case used to guard the assignment with
              // `if (next !== null)`, which swallowed the "already on screen"
              // signal: currentTexture stayed pointing at the raw scene color,
              // so the `blitToScreen(currentTexture)` below then painted the
              // un-post-processed scene straight over the pass's own output. A
              // trailing custom pass therefore produced zero visible pixels even
              // when it compiled, bound and drew correctly.
              var depthTex = sceneFBO && sceneFBO.depthTex ? sceneFBO.depthTex : null;
              var roi = scenePostDOMRegionPixelBounds(effect, passW, passH);
              if (roi.mode === "union" && !roi.bounds) {
                stats.postDOMRegionBoundedSkips += 1;
                forcedPipelineState = "skipped";
                forcedDispatch = 0;
                break;
              }
              if (roi.mode === "union") {
                if (!blitProg) {
                  blitProg = createScenePostProgram(gl, SCENE_POST_BLIT_SOURCE);
                }
                if (scenePBRPassReady(gl, blitProg)) {
                  if (targetFBO) {
                    postPass(blitProg, currentTexture, targetFBO, passW, passH);
                  } else {
                    blitToScreen(currentTexture, passW, passH);
                  }
                }
                currentTexture = applyCustomPost(currentTexture, depthTex, effect, targetFBO, passW, passH, roi.bounds);
                stats.postDOMRegionBoundedPasses += 1;
                stats.postDOMRegionBoundedPixels += roi.bounds.width * roi.bounds.height;
              } else {
                currentTexture = applyCustomPost(currentTexture, depthTex, effect, targetFBO, passW, passH);
              }
              break;
            }
            default: currentTexture = sceneWebGLDepthFxPass(depthFx, effect, i, currentTexture, targetFBO, passW, passH, sceneFBO.depthTex, atmosphereContext); break; // decals and motion blur; any other kind never draws
          }

          if (postChain) {
            var drew = (currentTexture !== inputTexture);
            truthApi.mark(
              postChain,
              i,
              forcedPipelineState || (drew ? truthApi.PIPELINE_OK : postEffectPipelineState(effect)),
              forcedDispatch !== null ? forcedDispatch : (drew ? 1 : 0)
            );
          }

          if (isLast && currentTexture === null) break;
        }

        if (currentTexture !== null && effects.length > 0) {
          blitToScreen(currentTexture, canvasW, canvasH);
        } else if (effects.length === 0) {
          blitToScreen(sceneFBO.colorTex, canvasW, canvasH);
        }

        gl.enable(gl.DEPTH_TEST);
        return Object.assign({ postChain: postChain }, stats);
      },

      // Release all post-processing GPU resources.
      dispose: function() {
        mipBloom.dispose(); atmospherePost.dispose(); sceneWebGLDepthFxDispose(depthFx); msaa.dispose();
        if (temporal) temporal.dispose();
        for (const f of [sceneFBO, auxFBO, scratchFBO, pingPong?.a, pingPong?.b]) if (f) disposeScenePostFBO(gl, f);
        sceneFBO = auxFBO = scratchFBO = pingPong = null;
        const delProg = (p: any) => { if (p) { gl.deleteShader(p.vertexShader); gl.deleteShader(p.fragmentShader); gl.deleteProgram(p.program); } };
        for (const map of [programs, customPostPrograms]) for (const k in map) delProg((map as any)[k]);
        programs = {}; customPostPrograms = {};
        customPostFailed = {};
        delProg(blitProg); blitProg = null;
        if (quad) {
          gl.deleteBuffer(quad.vbo);
          gl.deleteVertexArray(quad.vao);
        }
        currentWidth = 0;
        currentHeight = 0;
      },
    };
  }
