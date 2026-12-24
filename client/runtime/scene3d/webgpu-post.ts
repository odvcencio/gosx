// WebGPU post chain: effect pipelines, targets and the passes that draw them.
  function wgpuCreateExtendedPostHandlers(device: any) {
    const res = () => ({ device });
    return { gtaoPost: wgpuPostfxGTAO(res), ssrPost: wgpuPostfxSSR(res), wboitPass: wgpuPostfxWBOIT(res) };
  }
  function wgpuPrepareExtendedPostEffect(effect: any, getPipeline: any, getPostParamsLayout: any) {
    if (effect && effect.kind === "sharpen") getPipeline("sharpen", wgpuPostfxRCASFragment(), getPostParamsLayout());
  }
  function wgpuPostfxApplySSAOOrGTAO(ext: any, effect: any, encoder: any, currentTexView: any, outputView: any, depthTexView: any, opts: any) {
    var ac = opts.atmosphereContext || {};
    var applyOpts = { width: opts.scaledW, height: opts.scaledH, projMatrix: (opts.lights && opts.lights.proj) || ac.proj, viewMatrix: ac.viewMatrix, normalRoughnessView: ac.normalRoughnessView, environment: ac.environment, outputFormat: opts.outputFormat };
    if (ext.gtaoPost.apply(encoder, currentTexView, outputView, depthTexView, effect, opts.camera, applyOpts)) {
      opts.stats.postSSAOPasses += 1;
      return outputView;
    }
    var ssaoPipeline = opts.getPipeline("ssao", WGSL_POST_SSAO_FRAGMENT, opts.getSSAOLayout());
    var ssaoBuf = opts.getParamBuffer("ssao:" + (opts.index ?? 0), 96);
    const sd = sceneWebGPUSSAOUniforms(effect, opts.camera, opts.scaledW, opts.scaledH);
    opts.device.queue.writeBuffer(ssaoBuf, 0, sd);
    // SSAOParams declares 96 bytes (projection mat4x4f + settings + texel).
    // Matches WGSL_POST_SSAO_FRAGMENT binding 3 layout.
    var ssaoEntries = [{ binding: 0, resource: currentTexView }, { binding: 1, resource: opts.linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: { buffer: ssaoBuf } }];
    var ssaoBG = opts.postCachedBindGroup && opts.bindGroupOwner ? opts.postCachedBindGroup(opts.bindGroupOwner, opts.getSSAOLayout(), ssaoEntries) : opts.device.createBindGroup({ layout: opts.getSSAOLayout(), entries: ssaoEntries });
    opts.fullscreenPass(encoder, ssaoPipeline, ssaoBG, outputView);
    opts.stats.postSSAOPasses += 1;
    return outputView;
  }
  function wgpuPostfxExtendedOrDepthPass(ext: any, effect: any, i: number, encoder: any, currentTexView: any, outputView: any, opts: any) {
    var ac = opts.atmosphereContext || {};
    var applyOpts = { width: opts.scaledW, height: opts.scaledH, projMatrix: (opts.lights && opts.lights.proj) || ac.proj, viewMatrix: ac.viewMatrix, normalRoughnessView: ac.normalRoughnessView, environment: ac.environment, outputFormat: opts.outputFormat };
    if (effect.kind === "gtao" || effect.kind === SCENE_POST_SSAO) {
      return wgpuPostfxApplySSAOOrGTAO(ext, effect, encoder, currentTexView, outputView, opts.depthTexView, opts);
    }
    if (effect.kind === "ssr") {
      return ext.ssrPost.apply(encoder, currentTexView, outputView, opts.depthTexView, effect, opts.camera, applyOpts) ? outputView : currentTexView;
    }
    if (effect.kind === "sharpen") {
      var spPipe = opts.getPipeline("sharpen", wgpuPostfxRCASFragment(), opts.getPostParamsLayout(), opts.outputFormat);
      var spBuf = opts.getParamBuffer("sharpen:" + i, 16);
      opts.device.queue.writeBuffer(spBuf, 0, wgpuPostfxRCASParams(effect, opts.scaledW, opts.scaledH));
      var spBG = opts.postCachedBindGroup(opts.bindGroupOwner, opts.getPostParamsLayout(), [{ binding: 0, resource: currentTexView }, { binding: 1, resource: opts.linearSampler }, { binding: 2, resource: { buffer: spBuf } }]);
      opts.fullscreenPass(encoder, spPipe, spBG, outputView);
      return outputView;
    }
    return wgpuDepthFxPass(opts.depthFx, effect, i, encoder, currentTexView, outputView, opts.outputFormat, opts.depthTexView, opts.scaledW, opts.scaledH, opts.atmosphereContext, opts.postChain);
  }

  function wgpuNeedsDepthResolve(effects: any[], samples: number, force = false): boolean {
    return samples > 1 && (force || effects.some(e => e && ([SCENE_POST_SSAO, "gtao", "ssr", "wboit", SCENE_POST_DOF, "contactShadows", SCENE_POST_CUSTOM_POST, "decals", "motionBlur", "taa", "taau"].includes(e.kind) || wgpuIsVolumetricEffect(e))));
  }
  function wgpuPostAtmosphereVolumetrics(atmospherePost: any, volumetricsPost: any, postRG: any, nextColorTarget: any, encoder: any, currentTexView: any, depthTexView: any, outputView: any, effect: any, width: number, height: number, ctx: any, outputFormat: string, rgActive: boolean) {
    var afterAtmos = atmospherePost.apply({ encoder: encoder, input: currentTexView, effect: effect, output: outputView, width: width, height: height, context: ctx });
    if (!wgpuIsVolumetricEffect(effect, ctx && ctx.environment)) return afterAtmos;
    var volOut = (rgActive ? postRG.otherColorView(afterAtmos) : null) || nextColorTarget(afterAtmos, width, height);
    if (volOut && volumetricsPost.apply(encoder, afterAtmos, depthTexView, volOut, effect, ctx ? ctx.camera : null, ctx, outputFormat)) {
      return volOut;
    }
    return afterAtmos;
  }

  function canSkipSceneDepth(effects: any[] | undefined, samples: number | undefined, force: boolean) {
    if (samples == null || samples <= 1 || force || !effects || effects.length === 0) return false;
    var found = false;
    for (var i = 0; i < effects.length; i++) {
      var effect = effects[i];
      if (!effect) continue;
      found = true;
      if (effect.kind !== "sharpen") return false;
    }
    return found;
  }

  function wgpuCreatePostProcessor(device: any, presentationFormat: any, onAllocationError: any, packSelenaUniforms: any) {
    var targetFormat = "rgba16float";
    let specularSource: any = null;
    // Resolve the precision variant once per post processor, not per frame.
    var postPrecisionMode = sceneWebGPUPostPrecisionMode(device);
    var postUsesF16 = postPrecisionMode === "f16";
    var disposed = false;
    var sceneTex: any = null, sceneTexView: any = null;
    const texUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const postColors = wgpuCreatePostColors(createPostColor);
    var pingPongA: any = null, pingPongAView: any = null;
    var pingPongB: any = null, pingPongBView: any = null;
    var pingPongWidth = 0, pingPongHeight = 0;
    var depthTex: any = null, depthTexView: any = null, depthResolvePipeline: any = null, depthResolveLayout: any = null;
    var currentWidth = 0, currentHeight = 0, depthFx: any = { device: device }; // decals and motion blur: see depthfx.ts
    var linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    var pointSampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
    var builtinSelenaPost = wgpuCreateBuiltinSelenaPost({ device, sampler: linearSampler, getPipeline, getParamBuffer, fullscreenPass });
    var atmospherePost = createSceneAtmospherePostWebGPU({ device, format: targetFormat, sampler: linearSampler, getPipeline, getParamBuffer, fullscreenPass });
    var mipBloom = createSceneWebGPUMipBloom({ device: device, format: targetFormat, sampler: linearSampler, getPipeline: getPipeline, getParamBuffer: getParamBuffer, paramsLayout: getPostParamsLayout, compositeLayout: getBloomCompositeLayout, fullscreenPass: fullscreenPass, compositeSource: WGSL_POST_BLOOM_COMPOSITE_FRAGMENT }), extPost = wgpuCreateExtendedPostHandlers(device);
    var gtaoPost = extPost.gtaoPost, ssrPost = extPost.ssrPost, wboitPass = extPost.wboitPass;
    var volumetricsPost = wgpuPostfxVolumetrics(function() { return { device: device }; }), postRG = wgpuCreatePostRenderGraphManager(device, presentationFormat, targetFormat);
    // Same memoization pattern as the renderer's wgpuCachedBindGroup: a bind
    // group stays valid while the layout and every bound resource identity
    // are unchanged, and per-frame recreation churns GPU wrapper objects.
    // The device is fixed for this processor's lifetime, so it needs no
    // check. Resize replaces the texture views, which invalidates naturally.
    var postBindGroupOwners: { blit: any; depthResolve: any; effects: Map<string, any> } = { blit: {}, depthResolve: {}, effects: new Map() };
    var postBlitBGCache = new WeakMap<object, any>(), postParamScratchBufs: Record<string, Float32Array> = Object.create(null);
    var postParamScratch = (key: string, data: any) => wgpuPostParamScratch(postParamScratchBufs, key, data);
    var postKeyOwner = (key: string) => wgpuPostKeyOwner(postBindGroupOwners.effects, key);
    var postCachedBindGroup = (owner: any, layout: any, entries: any) => wgpuPostCachedBindGroup(device, owner, layout, entries);
    var postEffectBindGroupOwner = (effect: any, index?: number) => postKeyOwner((typeof effect.name === "string" && effect.name) ? effect.name : ((typeof effect?.kind === "string" && effect.kind) ? effect.kind : "custom") + ":" + (index ?? 0));
    // Render-truth chain state, owned by apply() but hoisted here so
    // fullscreenPass -- the ONE function every post pass funnels through --
    // can attribute its dispatch to the effect currently being processed.
    // Counting at the funnel instead of in each switch case means bloom's four
    // internal passes are counted honestly (dispatched=4), and it is impossible
    // to add a new effect case that forgets to report itself.
    var activePostChain: any = null, activePostIndex = -1;
    // Lazily compiled pipelines and layouts.
    var pipelines: Record<string, any> = {};
    var postParamsLayout: any = null, bloomCompositeLayout: any = null, postBlitLayout: any = null, ssaoLayout: any = null;
    // Uniform buffers for post params (reused each frame).
    var postParamBuffers: Record<string, any> = {};

    // ---- Custom post (Selena kind:"post") ----
    // Per-name async pipeline cache. Keys are "<name>:<wgslPrefix>".
    // Values: { pending: true } | { pipeline, bgl } | { failed: true }
    var customPostPipelineCache = new Map();
    // Per-name failure flag to emit console.warn only once.
    var customPostFailed = new Set();

    // wgpuCreateSelenaPostBGL: @group(0) for the Selena post contract.
    //   binding(0) texture_2d<f32> sceneColor
    //   binding(1) sampler
    //   binding(2) texture_depth_2d sceneDepth
    //   binding(3) sampler
    //   binding(4) uniform UserUniforms  (always present — placeholder 16 bytes when no params)
    var selenaPostBGL: any = null;
    function getSelenaPostBGL() {
      if (!selenaPostBGL) {
        selenaPostBGL = wgpuBGL(device, "gosx-selena-post", [[_fT, 3], [_s, 3], [{ texture: { sampleType: "depth" } }], [_s], [_uB, 3]]);




      }
      return selenaPostBGL;
    }

    // depthSampler: non-comparison sampler for sceneDepth (binding 3).
    var depthSampler: any = null;
    function getDepthSampler() {
      if (!depthSampler) depthSampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
      return depthSampler;
    }

    // buildCustomPostPipelineAsync: async-validates + caches a Selena post pipeline.
    function customPostWGSLModuleSource(effect: any) {
      var fragment = wgpuTrim(effect.fragmentWGSL);
      var vertex = wgpuTrim(effect.vertexWGSL);
      if (fragment && vertex && fragment === vertex) {
        return fragment;
      }
      if (fragment && vertex) {
        return (fragment + "\n" + vertex).trim();
      }
      return (fragment || vertex).trim();
    }

    function buildCustomPostPipelineAsync(effect: any) {
      var wgsl = customPostWGSLModuleSource(effect);
      if (!wgsl) return null;
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom";
      var cacheKey = name + "\x00" + wgsl;
      var cached = customPostPipelineCache.get(cacheKey);
      if (cached) return cached.failed ? null : cached;

      var pending = { pending: true };
      customPostPipelineCache.set(cacheKey, pending);

      var scopedDevice = device;
      if (!scopedDevice) {
        customPostPipelineCache.delete(cacheKey);
        return null;
      }
      var module = scopedDevice.createShaderModule({ label: "selena-post-" + name, code: wgsl });
      renderTruth().captureShaderInfo(module, "selena-post-" + name);
      var bgl = wgpuResolveSelenaPostBGL(scopedDevice, getSelenaPostBGL(), effect);
      var pipelineLayout = scopedDevice.createPipelineLayout({ bindGroupLayouts: [bgl] });

      function markFailed(reason: any) {
        sceneReportPipelineFailure("post", name, reason);
        if (!customPostFailed.has(name)) {
          console.warn("[gosx] custom post pass '" + name + "' failed validation.", reason);
          customPostFailed.add(name);
        }
        customPostPipelineCache.set(cacheKey, { failed: true });
      }

      // Validated per object: the promise is the verdict, getCompilationInfo
      // the reason. No device error scope — it would be popped by whichever
      // other async build settled first. See wgpuPopScopedErrorScope.
      scopedDevice.createRenderPipelineAsync({
        label: "gosx-selena-post-" + name,
        layout: pipelineLayout,
        vertex: { module: module, entryPoint: "vertexMain", buffers: [] },
        fragment: {
          module: module,
          entryPoint: "fragmentMain",
          targets: [{ format: targetFormat }],
        },
        primitive: { topology: "triangle-list" },
      }).then(function(pipeline: any) {
        return sceneShaderModuleError([module]).then(function(compileErr) {
          if (disposed) return;
          if (compileErr) {
            markFailed(compileErr);
            return;
          }
          customPostPipelineCache.set(cacheKey, { pipeline: pipeline, bgl: bgl });
        });
      }).catch(function(err: any) {
        return sceneShaderModuleError([module]).then(function(compileErr) {
          if (disposed) return;
          markFailed(compileErr || err);
        });
      });
      return null; // pending this frame
    }

    var customPostUniformBuffers = new Map(); // passKey → buffer
    function ensureCustomPostUniformBuffer(effect: any, passIndex = 0) {
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom", key = passIndex + ":" + name;
      var uniformData = typeof packSelenaUniforms === "function" ? packSelenaUniforms({ customUniforms: effect.uniforms, shaderLayout: effect.shaderLayout }) : null;
      if (!uniformData || uniformData.byteLength === 0) uniformData = new Float32Array(4);
      var existing = customPostUniformBuffers.get(key);
      if (!existing || existing.size < uniformData.byteLength) {
        if (existing) existing.destroy();
        existing = device.createBuffer({ size: Math.max(16, uniformData.byteLength), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "gosx-selena-post-uniforms-" + name });
        customPostUniformBuffers.set(key, existing);
      }
      device.queue.writeBuffer(existing, 0, uniformData);
      return existing;
    }

    function getPostParamsLayout() { return postParamsLayout || (postParamsLayout = wgpuCreatePostWithParamsBindGroupLayout(device)); }
    function getBloomCompositeLayout() { return bloomCompositeLayout || (bloomCompositeLayout = wgpuCreateBloomCompositeBindGroupLayout(device)); }
    function getPostBlitLayout() { return postBlitLayout || (postBlitLayout = wgpuCreatePostBindGroupLayout(device)); }
    function getSSAOLayout() { return ssaoLayout || (ssaoLayout = wgpuCreateSSAOBindGroupLayout(device)); }

    function getPipeline(name: string, fragmentSource: string, layout: any, outputFormat: string = targetFormat) {
      if (name === "present") { outputFormat = presentationFormat; layout = getPostBlitLayout(); }
      var cacheKey = name + ":" + outputFormat;
      if (pipelines[cacheKey]) return pipelines[cacheKey];
      var shader = wgpuCanvasPostShader(name, fragmentSource, outputFormat, targetFormat);
      var fragModule = device.createShaderModule({ label: "post-" + name, code: shader });
      var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      var canvasVariant = outputFormat !== targetFormat;
      var pipeline = wgpuCreatePostPipeline(device, pipelineLayout, fragModule, outputFormat, wgpuPostPipelineName(name, canvasVariant), wgpuIsBuiltinSelenaPost(name));
      pipelines[cacheKey] = pipeline;
      wgpuWarmPostOutputs(name, fragmentSource, layout, canvasVariant, presentationFormat, targetFormat, getPipeline);
      return pipeline;
    }

    function getParamBuffer(name: string, byteSize: number) {
      if (postParamBuffers[name] && postParamBuffers[name].size >= byteSize) {
        return postParamBuffers[name];
      }
      if (postParamBuffers[name]) postParamBuffers[name].destroy();
      postParamBuffers[name] = device.createBuffer({
        size: wgpuAlignUp(byteSize, 16),
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      return postParamBuffers[name];
    }

    function createPostColor(width: number, height: number) {
      const texture = device.createTexture({ label: "gosx-post-color", size: [width, height, 1], format: targetFormat,
        usage: texUsage });
      return { texture, view: texture.createView() };
    }

    // Where pass i draws: the screen, the render graph's target, or a spare one.
    function passOutput(directPresent: boolean, rgActive: any, i: number, current: any, finalView: any, width: number, height: number) {
      return directPresent ? finalView : rgActive ? postRG.outputViewForPass(i, current, finalView, directPresent) : nextColorTarget(current, width, height);
    }

    function nextColorTarget(source: any, width: number, height: number) {
      const nativeSize = width === currentWidth && height === currentHeight;
      return postColors.next(source, width, height, nativeSize ? sceneTexView : null);
    }


    function ensureFBOs(width: any, height: any, needDepth = true) {
      var sameSize = width === currentWidth && height === currentHeight && sceneTex;
      if (sameSize && Boolean(depthTex) === Boolean(needDepth)) return;
      if (sameSize && !needDepth) {
        depthTex.destroy(); depthTex = depthTexView = null;
        return;
      }
      if (!sameSize) {
        // Destroy old size-dependent targets. Depth can also be toggled in-place
        // when sample count/effects change without a resize.
        mipBloom.dispose(); atmospherePost.dispose();
        if (sceneTex) sceneTex.destroy();
        postColors.release();
        if (depthTex) depthTex.destroy();
        sceneTex = sceneTexView = depthTex = depthTexView = null;
      }

      // A failed allocation returns an invalid texture. Catch OOM separately
      // from frame validation so the next frame can invalidate it and retry.
      var scopedAlloc = !!(device && typeof device.pushErrorScope === "function");
      if (scopedAlloc) {
        try { device.pushErrorScope("out-of-memory"); } catch (_err) { scopedAlloc = false; }
      }

      if (!sameSize) {
        sceneTex = device.createTexture({ size: [width, height, 1], format: targetFormat, usage: texUsage });
        sceneTexView = sceneTex.createView();
      }
      if (needDepth) {
        depthTex = device.createTexture({
          size: [width, height, 1],
          format: "depth24plus",
          usage: texUsage,
        });
        depthTexView = depthTex.createView();
      }

      currentWidth = width;
      currentHeight = height;

      if (scopedAlloc) {
        wgpuPopScopedErrorScope(device).then(function(error: any) {
          if (!error || disposed) return;
          // Invalidate so the NEXT ensureFBOs call retries allocation
          // instead of reusing the poisoned textures forever — this frame's
          // views are already handed out and may still render garbage, but
          // every subsequent frame gets a fresh attempt.
          currentWidth = -1;
          currentHeight = -1;
          if (typeof onAllocationError === "function") {
            onAllocationError(error.message || String(error));
          }
        });
      }
    }

    // Lazily (re)allocate the bloom ping-pong pair at a specific resolution.
    // Called from inside the bloom effect case with dims derived from
    // effect.scale, so Bloom.Scale reaches the WebGPU backend at parity with
    // the WebGL backend. Keeps the textures cached across frames and only
    // tears them down when the target resolution changes.
    function ensureBloomPingPong(w: any, h: any) {
      if (w === pingPongWidth && h === pingPongHeight && pingPongA) return;
      releaseBloomPingPong();

      // These are fallback attachments. The graph pools its own bloom pair.
      pingPongA = device.createTexture({ size: [w, h, 1], format: targetFormat, usage: texUsage });
      pingPongAView = pingPongA.createView();
      pingPongB = device.createTexture({ size: [w, h, 1], format: targetFormat, usage: texUsage });
      pingPongBView = pingPongB.createView();
      pingPongWidth = w;
      pingPongHeight = h;
    }
    function releaseBloomPingPong() {
      pingPongA?.destroy(); pingPongB?.destroy();
      pingPongA = pingPongAView = pingPongB = pingPongBView = null; pingPongWidth = pingPongHeight = 0;
    }

    function fullscreenPass(encoder: any, pipeline: any, bindGroup: any, targetView: any, options?: any) {
      var opts = options && typeof options === "object" ? options : {};
      // Throws while the pipeline compiles, so it must run before a pass opens.
      var readyPipeline = wgpuRequirePipeline(pipeline);
      var pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: targetView,
          loadOp: opts.loadOp === "load" ? "load" : "clear",
          storeOp: "store",
          clearValue: opts.clearValue || { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      if (opts.scissor && opts.scissor.width > 0 && opts.scissor.height > 0 && typeof pass.setScissorRect === "function") {
        pass.setScissorRect(opts.scissor.x, opts.scissor.y, opts.scissor.width, opts.scissor.height);
      }
      pass.setPipeline(readyPipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(opts.vertexCount || 4);
      pass.end();
      // Render truth: this is a real, encoded, submitted draw -- the only
      // point in the post chain where "the pixels were written" becomes true.
      if (opts.markTruth !== false && activePostChain && activePostIndex >= 0) {
        renderTruth().mark(activePostChain, activePostIndex, "ok", 1);
      }
    }

    function copyPostTexture(encoder: any, pipeline: any, inputView: any, outputView: any) {
      fullscreenPass(encoder, pipeline, wgpuPostBlitBindGroup(device, postBlitBGCache, postBindGroupOwners.blit, getPostBlitLayout(), linearSampler, inputView), outputView, { markTruth: false });
    }

    // Resolve covered MSAA depth before a depth-reading post pass.
    function prepareSceneDepth(effects: any[], samples: number, force = false) {
      if (!wgpuNeedsDepthResolve(effects, samples, force)) return false;
      if (!depthResolvePipeline) {
        depthResolveLayout = wgpuBGL(device, "", [[{ texture: { sampleType: "depth", multisampled: true } }]]);
        const WGSL_POST_DEPTH_RESOLVE = `@group(0) @binding(0) var source: texture_depth_multisampled_2d;
@fragment fn fragmentMain(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  var depth = 1.0; for (var sample = 0; sample < 4; sample++) { depth = min(depth, textureLoad(source, vec2i(pos.xy), sample)); } return depth;
}`; var module = device.createShaderModule({ label: "post-depth-resolve", code: WGSL_POST_DEPTH_RESOLVE });
        depthResolvePipeline = wgpuCreateValidatedPipeline(device, "render", { label: "gosx-post-depth-resolve", layout: device.createPipelineLayout({ bindGroupLayouts: [depthResolveLayout] }),
          vertex: { module: device.createShaderModule({ code: WGSL_POST_VERTEX }), entryPoint: "vertexMain" }, fragment: { module: module, entryPoint: "fragmentMain", targets: [] },
          primitive: { topology: "triangle-strip" }, depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "always" } });
      }
      return true;
    }
    function resolveSceneDepth(encoder: any, sourceView: any, effects: any[], samples: number, force = false) {
      if (!prepareSceneDepth(effects, samples, force)) return null;
      // The caller may request depth after switching to a color-only target.
      if (!depthTexView && currentWidth > 0 && currentHeight > 0) ensureFBOs(currentWidth, currentHeight, true);
      if (!depthTexView) return null;
      var group = postCachedBindGroup(postBindGroupOwners.depthResolve, depthResolveLayout, [{ binding: 0, resource: sourceView }]);
      const readyPipeline = wgpuRequirePipeline(depthResolvePipeline);
      var pass = encoder.beginRenderPass({ label: "gosx-post-depth-resolve", colorAttachments: [], depthStencilAttachment: { view: depthTexView, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "store" } });
      pass.setPipeline(readyPipeline); pass.setBindGroup(0, group); pass.draw(4); pass.end();
      return depthTexView;
    }
    function preparePipelines(effects: any[], samples: number) {
      prepareSceneDepth(effects, samples);
      var pb = getPostBlitLayout(), pp = getPostParamsLayout(), sl = getSSAOLayout();
      for (const n of ["blit", "present"]) getPipeline(n, WGSL_POST_BLIT_FRAGMENT, pb);
      // Tone mapping (also the AgX atmosphere pass) is part of the picture, so
      // the first frame waits for it; every other effect may arrive later.
      for (var effect of effects) wgpuDeferPipelines(device.__gosxPipelineGuard, effect.kind === SCENE_POST_TONE_MAPPING || (effect.kind === "atmosphere" && effect.agx) ? "" : effect.kind === "taa" ? "fxaa" : effect.kind, () => prepareEffect(effect, pb, pp, sl, wgpuNeedsDepthResolve(effects, samples) ? 1 : samples));
    }
    function prepareEffect(effect: any, pb: any, pp: any, sl: any, depthSamples: number) { for (var fx of [window.__gosx_scene3d_smaa_api, window.__gosx_scene3d_depthfx_api]) fx?.prepare?.(depthFx, effect, [targetFormat, presentationFormat]);
        if (wgpuIsVolumetricEffect(effect)) volumetricsPost.prepare(targetFormat);
        // Built here so that a pass still compiling sits the frame out.
        if (effect.kind === "gtao" || effect.kind === SCENE_POST_SSAO) gtaoPost?.prepare?.(); else if (effect.kind === "ssr") ssrPost?.prepare?.();
        if (effect.kind === "wboit") wboitPass.prepare(0, 0, targetFormat); if (effect.kind === "atmosphere") atmospherePost.prepare?.(effect, depthSamples);
        if (effect.kind === SCENE_POST_BLOOM) {
          if (effect.mode === "mip") mipBloom.preparePipelines();
          else { getPipeline("bloomBright", WGSL_POST_BLOOM_BRIGHT_FRAGMENT, builtinSelenaPost.layout(false)); getPipeline("blur", postUsesF16 ? WGSL_POST_BLUR_FRAGMENT_F16 : WGSL_POST_BLUR_FRAGMENT, pp); getPipeline("bloomComposite", WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, getBloomCompositeLayout()); }
        } else if (effect.kind === SCENE_POST_CUSTOM_POST) buildCustomPostPipelineAsync(effect);
        else {
          var hit = ([
            [SCENE_POST_TONE_MAPPING, "toneMapping", WGSL_POST_TONEMAPPING_FRAGMENT, builtinSelenaPost.layout(true)], ["contactShadows", "contactShadows", WGSL_POST_CONTACT_SHADOWS_FRAGMENT, sl],
            [SCENE_POST_SSAO, "ssao", WGSL_POST_SSAO_FRAGMENT, sl], [SCENE_POST_DOF, "dof", wgpuPostfxDOFFragment(), sl],
            ["taa", "fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, pb], [SCENE_POST_FXAA, "fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, pb],
            [SCENE_POST_VIGNETTE, "vignette", WGSL_POST_VIGNETTE_FRAGMENT, pp], [SCENE_POST_COLOR_GRADE, "colorGrade", WGSL_POST_COLORGRADE_FRAGMENT, pp],
          ] as any[]).find((r) => r[0] === effect.kind);
          if (hit) getPipeline(hit[1], hit[2], hit[3]); else wgpuPrepareExtendedPostEffect(effect, getPipeline, getPostParamsLayout);
        }
    }
    function preparePostGraph(effects: any, scaledW: number, scaledH: number, canvasW: number, canvasH: number, atmosphereContext: any, currentTexView: any, finalView: any) {
      try {
        if (!postRG.ensure(effects, scaledW, scaledH, canvasW, canvasH, Boolean(atmosphereContext.inlineTiming), device.__gosxPipelineGuard.disabled.has("directOutput"))) return false;
        const input = postColors.graphInput(currentTexView);
        const texture = currentTexView === sceneTexView ? sceneTex : input ?? atmosphereContext.reconstructedTexture;
        postRG.setExternals(currentTexView, finalView, texture, atmosphereContext.canvasTexture);
        releaseBloomPingPong();
        return true;
      } catch (error) {
        onAllocationError?.(String(error));
        throw error;
      }
    }

    return {
      preparePipelines: preparePipelines,
      nextColorTarget: nextColorTarget,
      copySceneColor: (encoder: any, input: any, output: any) =>
        copyPostTexture(encoder, getPipeline("blit", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout()), input, output),
      resolveSceneDepth: resolveSceneDepth,
      wboitPass: wboitPass,
      volumetricsPost: volumetricsPost,
      renderGraphStats: function() { return postRG.stats(); },
      setSpecularSource: function(view: any) { specularSource = view; },
      getSceneTarget: function(width: any, height: any, effects?: any[], samples?: number, force = false) {
        var needDepth = !canSkipSceneDepth(effects, samples, force);
        ensureFBOs(width, height, needDepth);
        return { colorView: sceneTexView, depthView: depthTexView, colorFormat: targetFormat };
      },

      apply: function(encoder: any, effects: any, scaledW: any, scaledH: any, canvasW: any, canvasH: any, finalView: any, camera: any, lights: any) {
        var atmosphereContext = sceneWebGPUPostFrameContext(lights); lights = atmosphereContext.lights; atmospherePost.begin(effects);
        var forceDepth = wgpuPostRequiresDepth(atmosphereContext.environment);
        var needDepth = atmosphereContext.depthResolved || !canSkipSceneDepth(effects, atmosphereContext.samples, forceDepth);
        ensureFBOs(scaledW, scaledH, needDepth);
        var didDepthResolve = !atmosphereContext.depthResolved && Boolean(resolveSceneDepth(encoder, atmosphereContext.depthView, effects, atmosphereContext.samples, forceDepth));

        var currentTexView = atmosphereContext.reconstructedColor || atmosphereContext.sceneColorView || sceneTexView;
        if (atmosphereContext.reconstructedColor) { scaledW = canvasW; scaledH = canvasH; }
        var rgActive = preparePostGraph(effects, scaledW, scaledH, canvasW, canvasH, atmosphereContext, currentTexView, finalView);
        var blitPipeline = getPipeline("blit", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout());
        var truth = renderTruth(), postTruthOn = truth.enabled(), postChain = postTruthOn ? truth.chain(effects) : null;
        var stats: any = wgpuMakePostStats(effects.length, { postPrecision: postPrecisionMode, postColorFormat: targetFormat }, postChain, didDepthResolve);
        activePostChain = postChain;

        const runPostParamPass = (name: string, src: string, data: any, inV: any, outV: any, outF?: any, key = name) => {
          var pl = getPostParamsLayout(), buf = getParamBuffer(key, 16);
          device.queue.writeBuffer(buf, 0, postParamScratch(key, data));
          fullscreenPass(encoder, getPipeline(name, src, pl, outF), postCachedBindGroup(postKeyOwner("param:" + key), pl, [{ binding: 0, resource: inV }, { binding: 1, resource: linearSampler }, { binding: 2, resource: { buffer: buf } }]), outV, null);
        };
        const runPostDepthPass = (name: string, src: string, data: any, outV: any, key = name + ":" + activePostIndex, sz = 32) => {
          var sl = getSSAOLayout(), buf = getParamBuffer(key, Math.max(sz, data?.byteLength || 0));
          device.queue.writeBuffer(buf, 0, postParamScratch(key, data));
          fullscreenPass(encoder, getPipeline(name, src, sl), postCachedBindGroup(postKeyOwner("depth:" + key), sl, [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: { buffer: buf } }]), outV, null);
          currentTexView = outV;
        };

        for (var i = 0; i < effects.length; i++) {
          var effect = effects[i], beforeTexView = currentTexView;
          var directPresent = wgpuPostCanPresent(effect.kind, scaledW, scaledH, canvasW, canvasH, presentationFormat, i === effects.length - 1, device.__gosxPipelineGuard.disabled.has("directOutput"));
          var outputView = passOutput(directPresent, rgActive, i, currentTexView, finalView, scaledW, scaledH);
          var outputFormat = wgpuPostOutput(directPresent, presentationFormat, targetFormat);
          var passW = scaledW, passH = scaledH;
          activePostIndex = i;
          switch (effect.kind) {
            case "atmosphere":
              // Optics replaces the built-in AgX curve too.
              if (effect.agx && atmosphereContext.optics?.(encoder, currentTexView, outputView, outputFormat, effect)) { currentTexView = outputView; break; }
              currentTexView = wgpuPostAtmosphereVolumetrics(atmospherePost, volumetricsPost, postRG, nextColorTarget, encoder, currentTexView, depthTexView, outputView, effect, scaledW, scaledH, atmosphereContext, outputFormat, rgActive); wgpuTrackVolumetricDims(stats, effect, atmosphereContext.environment, volumetricsPost); break;
            case "volumetrics": case "volumetricFog": case "volumetricClouds": case "volumetric":
              if (volumetricsPost.apply(encoder, currentTexView, depthTexView, outputView, effect, camera, atmosphereContext, outputFormat)) { currentTexView = outputView; stats.volumetricGridDims = volumetricsPost.gridSize(); }
              break;
            case SCENE_POST_TONE_MAPPING:
              if (!atmosphereContext.optics?.(encoder, currentTexView, outputView, outputFormat, effect)) builtinSelenaPost.run(encoder, "toneMapping", WGSL_POST_TONEMAPPING_FRAGMENT, wgpuPostfxPresent([0, 0, 0, 0, sceneWebGPUToneMapMode(effect.mode), sceneNumber(effect.exposure, 1.0), sceneNumber(effect.contrast, 1.0), 0, 1, 0, 0, 0], effect, atmosphereContext.presentation), currentTexView, outputView, outputFormat, "toneMapping:" + i);
              currentTexView = outputView;
              break;
            case SCENE_POST_BLOOM: {
              const bloomSource = effect.source === "specular" ? specularSource : currentTexView;
              if (!bloomSource) break;
              if (effect.mode === "mip") { currentTexView = mipBloom.apply({ encoder: encoder, input: currentTexView, source: bloomSource, effect: effect, output: outputView, width: scaledW, height: scaledH, index: i }); break; }
              var bloomScale = wgpuPostBloomScale(effect.scale);
              var halfW = Math.max(1, Math.floor(scaledW * bloomScale)), halfH = Math.max(1, Math.floor(scaledH * bloomScale));
              var rgBloom = rgActive ? postRG.bloomTargets(i) : null;
              if (!rgBloom) ensureBloomPingPong(halfW, halfH);
              var bloomA = rgBloom ? rgBloom.aView : pingPongAView, bloomB = rgBloom ? rgBloom.bView : pingPongBView;
              var threshold = sceneNumber(effect.threshold, 0.8), [step, sigma, weight] = sceneBloomBlur(effect.radius), intensity = sceneNumber(effect.intensity, 0.5);
              var blurSrc = postUsesF16 ? WGSL_POST_BLUR_FRAGMENT_F16 : WGSL_POST_BLUR_FRAGMENT;
              builtinSelenaPost.run(encoder, "bloomBright", WGSL_POST_BLOOM_BRIGHT_FRAGMENT, [threshold, 0, 0, 0], bloomSource, bloomA, undefined, "bloomBright:" + i);
              runPostParamPass("blur", blurSrc, [step, 0, sigma, weight], bloomA, bloomB, undefined, "bloomBlurH:" + i);
              runPostParamPass("blur", blurSrc, [0, step, sigma, weight], bloomB, bloomA, undefined, "bloomBlurV:" + i);
              var ck = "bloomComposite:" + i, bl = getBloomCompositeLayout(), compBuf = getParamBuffer(ck, 16);
              var compScratch = postParamScratch(ck, [intensity, 0, 0, 0]);
              device.queue.writeBuffer(compBuf, 0, compScratch);
              fullscreenPass(encoder, getPipeline("bloomComposite", WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, bl), postCachedBindGroup(postKeyOwner(ck), bl, [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: bloomA }, { binding: 3, resource: linearSampler }, { binding: 4, resource: { buffer: compBuf } }]), outputView, null);
              currentTexView = outputView;
              break;
            }
            case "contactShadows":
              runPostDepthPass("contactShadows", WGSL_POST_CONTACT_SHADOWS_FRAGMENT, sceneWebGPUContactUniforms(effect, camera, canvasW, canvasH, lights), outputView, "contactShadows:" + activePostIndex, 96);
              break;
            case SCENE_POST_DOF:
              runPostDepthPass("dof", wgpuPostfxDOFFragment(), wgpuPostfxDOFParams(effect, camera, scaledW, scaledH), outputView);
              stats.postDOFPasses += 1; break;
            case "taa":
            case SCENE_POST_FXAA: {
              fullscreenPass(encoder, getPipeline("fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, getPostBlitLayout(), outputFormat), postCachedBindGroup(postKeyOwner("fxaa:" + i), getPostBlitLayout(), [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }]), outputView, null);
              currentTexView = outputView; break;
            }
            case SCENE_POST_VIGNETTE:
              runPostParamPass("vignette", WGSL_POST_VIGNETTE_FRAGMENT, [sceneNumber(effect.intensity, 1.0), 0, 0, 0], currentTexView, outputView, outputFormat, "vignette:" + i);
              currentTexView = outputView; break;
            case SCENE_POST_COLOR_GRADE:
              runPostParamPass("colorGrade", WGSL_POST_COLORGRADE_FRAGMENT, [sceneNumber(effect.exposure, 1.0), sceneNumber(effect.contrast, 1.0), sceneNumber(effect.saturation, 1.0), 0], currentTexView, outputView, outputFormat, "colorGrade:" + i);
              currentTexView = outputView; break;
            case SCENE_POST_CUSTOM_POST: {
              // Selena post contract: WGSL fullscreen triangle, vertexMain/fragmentMain,
              // @group(0) bindings: 0=sceneColor, 1=sceneColorSampler, 2=sceneDepth,
              //   3=sceneDepthSampler, 4=UserUniforms (16-byte placeholder when absent).
              var cpRes = buildCustomPostPipelineAsync(effect);
              if (!cpRes || cpRes.pending || cpRes.failed) {
                // Not yet compiled (first frame) or failed → identity passthrough.
                // currentTexView is unchanged; the output falls through to the blit.
                //
                // Distinguish missing source, pending compilation and browser
                // rejection even if the shader passed offline validation.
                if (postChain) {
                  const cpState = wgpuPostCustomPipelineState(cpRes, effect, customPostFailed, truth, customPostWGSLModuleSource);
                  truth.mark(postChain, i, cpState, 0);
                }
                break;
              }
              var cpUniformBuf = ensureCustomPostUniformBuffer(effect, i);
              var roi = scenePostDOMRegionPixelBounds(effect, passW, passH);
              if (wgpuPostDOMRegionHasNoBounds(roi)) {
                stats.postDOMRegionBoundedSkips += 1;
                if (postChain) truth.mark(postChain, i, "skipped", 0);
                break;
              }
              var cpBG = postCachedBindGroup(postEffectBindGroupOwner(effect, i), cpRes.bgl, wgpuBuildSelenaPostEntries([{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: getDepthSampler() }, { binding: 4, resource: { buffer: cpUniformBuf } }], effect, packSelenaUniforms));
              if (roi.mode === "union") {
                copyPostTexture(encoder, blitPipeline, currentTexView, outputView);
                fullscreenPass(encoder, cpRes.pipeline, cpBG, outputView, { loadOp: "load", scissor: roi.bounds });
                stats.postDOMRegionBoundedPasses += 1;
                stats.postDOMRegionBoundedPixels += roi.bounds.width * roi.bounds.height;
              } else {
                fullscreenPass(encoder, cpRes.pipeline, cpBG, outputView);
              }
              currentTexView = outputView;
              break;
            }
            case SCENE_POST_SSAO: // drawn by the GTAO passes
            default: currentTexView = wgpuPostfxExtendedOrDepthPass(extPost, effect, i, encoder, currentTexView, outputView, { scaledW, scaledH, camera, lights, outputFormat, stats, depthTexView, getPipeline, getParamBuffer, getSSAOLayout, getPostParamsLayout, postCachedBindGroup, bindGroupOwner: postEffectBindGroupOwner(effect, i), linearSampler, fullscreenPass, device, depthFx, atmosphereContext, postChain, index: i }); break;
          }
          wgpuTrackPostPassEffect(stats, currentTexView !== beforeTexView, effect.kind);
        }
        activePostIndex = -1;

        // If no effects matched or we need a final blit.
        if (currentTexView !== finalView) {
          var blitBG = postCachedBindGroup(postBindGroupOwners.blit, getPostBlitLayout(), [
            { binding: 0, resource: currentTexView },
            { binding: 1, resource: scaledW === canvasW && scaledH === canvasH ? pointSampler : linearSampler },
          ]);
          fullscreenPass(encoder, getPipeline("present", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout()), blitBG, finalView);
          stats.postExecutedPasses.push("post-present");
        }
        activePostChain = null;
        var rgStats = postRG.stats(); if (rgStats) Object.assign(stats, { renderGraphSlots: rgStats.slotCount, renderGraphTextures: rgStats.textureCount, renderGraphSavedBytes: rgStats.savedBytes });
        return stats;
      },

      trimTargets: function() { postColors.release(); releaseBloomPingPong(); mipBloom.dispose(); postRG.dispose(); for (const r of [sceneTex, depthTex]) r?.destroy?.(); sceneTex = sceneTexView = depthTex = depthTexView = null; currentWidth = currentHeight = 0; },
      dispose: function() {
        wgpuDepthFxDispose(depthFx); disposed = true; this.trimTargets();
        for (const r of [atmospherePost, gtaoPost, ssrPost, wboitPass, volumetricsPost]) r?.dispose?.();
        for (var key in postParamBuffers) postParamBuffers[key]?.destroy();
        customPostUniformBuffers.forEach(buf => buf?.destroy());
        customPostUniformBuffers.clear(); customPostPipelineCache.clear(); customPostFailed.clear();
        selenaPostBGL = depthSampler = null;
      },
    };
  }
