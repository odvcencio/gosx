  // The passes of one WebGPU frame: shadows, prepass, transparency, post and extra views.
  function wgpuArrayContentsMatch(a: ArrayLike<unknown> | null | undefined, b: ArrayLike<unknown> | null | undefined): boolean {
    if (!a || !b) return !a && !b;
    if (a.length !== b.length) return false;
    if (!a.length) return true;
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && a.byteLength === b.byteLength && !(a.byteLength % 4 || a.byteOffset % 4 || b.byteOffset % 4)) {
      a = new Uint32Array(a.buffer, a.byteOffset, a.byteLength / 4);
      b = new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    }
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function wgpuShadowFrameBindGroup(device: any, groups: any[], layout: any, buffer: any) {
    var cached = groups[0];
    if (!cached || cached.buffer !== buffer) {
      cached = groups[0] = { buffer: buffer, group: device.createBindGroup({
        layout: layout, entries: [{ binding: 0, resource: { buffer: buffer, offset: 0, size: 64 } }],
      }) };
    }
    return cached.group;
  }

  function wgpuBindWorldMeshBuffers(pass: any, buffers: any): boolean {
    if (!buffers) return false;
    var attributes = [buffers.positions, buffers.normals, buffers.uvs, buffers.tangents];
    for (var slot = 0; slot < 4; slot++) {
      var record = attributes[slot];
      if (!record || !record.buffer) return false;
      pass.setVertexBuffer(slot, record.buffer, 0);
    }
    return true;
  }

  function wgpuUpdateFrameProof(stats: any, proof: any) {
    for (const k of ["frameSeq", "frameAt", "waterSystems", "waterComputeDispatches", "waterDrawCalls", "waterSimulationTickSeq", "waterSolverSubstepSeq", "waterDroppedTicks", "waterNormalDispatchSeq", "waterSampledStateSyncSeq", "waterAtRestSystems", "waterQualityRevision", "waterSurfaceResolution"]) proof[k] = stats[k] || 0;
    for (const k of ["CausticsResolution", "ObjectShadowResolution", "ObjectTextureWidth", "ObjectTextureHeight", "ObjectTexturePixelBudget"]) proof["water" + k] = stats["waterActive" + k] || 0;
    proof.waterQualityAllocationPending = stats.waterQualityAllocationPending || 0;
    proof.waterQualityAllocationFailures = stats.waterQualityAllocationFailures || 0;
    proof.waterQualityAllocationRetryFrame = stats.waterQualityAllocationRetryFrame || 0;
    proof.waterQualityTier = stats.waterQualityTier || "full";
    proof.waterDPRCap = stats.waterQualityDPRCap || 1;
    proof.waterExpensivePassCadence = stats.waterExpensivePassCadence || 1;
    proof.shadowCasterCount = stats.shadowCasterCount || 0;
    proof.shadowCasterDraws = stats.shadowCasterDraws || 0;
    proof.clusteredLightCount = stats.clusteredLightCount || 0;
    proof.shadersCreated = stats.shadersCreated || 0;
    proof.pipelinesCreated = stats.pipelinesCreated || 0;
    proof.frameShadersCreated = stats.frameShadersCreated || 0;
    proof.framePipelinesCreated = stats.framePipelinesCreated || 0;
    proof.executedPasses = Array.isArray(stats.executedPasses) ? stats.executedPasses.slice() : [];
    proof.volumetricGridDims = Array.isArray(stats.volumetricGridDims) ? stats.volumetricGridDims.slice() : [0, 0, 0];
  }

  function wgpuResetFrameStats(stats: any, proof: any) {
    for (var key in stats) stats[key] = undefined;
    // Pending pipelines retain the last submitted frame's progress.
    stats.frameSeq = proof.frameSeq || 0;
    stats.frameAt = proof.frameAt;
  }

  function webGPUPerformanceTelemetry() {
    var config = typeof window !== "undefined" && window.__gosx_telemetry_config;
    return typeof window !== "undefined" && (window.__gosx_scene3d_webgpu_telemetry === true ||
      (config && (config.scene3dDiagnostics === true || config.scene3dPerfTelemetry === true)));
  }

  function webGPUVerboseTelemetry() {
    return webGPUPerformanceTelemetry() || (typeof window !== "undefined" && window.__gosx_scene3d_cull_telemetry === true);
  }

  // An instanced PBR batch draws with the plain program, the detail variant
  // (detail === true) or a Selena surface variant (an object). These helpers
  // keep that choice out of the renderer closure.
  function wgpuInstancedSurface(variant: any) { return variant && variant !== true ? variant : null; }
  function wgpuPBRTarget(target: any, doubleSided: boolean) {
    return {
      format: typeof target === "string" ? target : target.format,
      specular: typeof target !== "string" && !!target.specular,
      doubleSided: Boolean(doubleSided),
      pbrShader: true,
    };
  }
  function wgpuInstancedPipelineParts(detail: any, plainLayout: any, detailResources: any, pbrFragment: any, base = "pbr-instanced") {
    const surface = wgpuInstancedSurface(detail);
    if (surface) return { name: surface.key + ":" + base, layout: surface.pipelineLayout, fragment: surface.fragment, vertex: base === "pbr-instanced-cull" ? surface.instancedCullVertex : surface.instancedVertex };
    if (detail) return { name: base + "-detail", layout: detailResources.pipelineLayout, fragment: pbrFragment(true) };
    return { name: base, layout: plainLayout, fragment: pbrFragment(false) };
  }
  function wgpuBindInstancedSurfaceGroup(pass: any, device: any, resources: any, material: any, surface: any, frame: any) {
    if (surface && surface.groupLayout) pass.setBindGroup(surface.paramsSlot || 2, sceneWebGPUMaterialParams(device, resources, material, surface, frame));
  }
  function wgpuInstancedCullReady(cullSys: any, _surface: any) { return Boolean(cullSys && cullSys.isReady()); }

  // wgpuStaticShadowBounds is the bounding box of the bundle's static casters for
  // a directional light, computed once per frame, or null when there are none.
  function wgpuStaticShadowBounds(frame: any, light: any) {
    if (!light || typeof light.kind !== "string" || light.kind.toLowerCase() !== "directional") return null;
    if (frame.staticBounds === undefined) frame.staticBounds = sceneShadowComputeBounds(frame.bundle, true);
    return frame.staticBounds;
  }
  // renderLightShadowCascades fills one shadow slot (webgpu-shadows module)
  // and renders every cascade layer. Casters cull once per light against its
  // full-scene fit, a superset of every cascade; each cascade writes its own
  // shadow-matrix arena slot, so no pass overwrites another's matrix.
  function renderLightShadowCascades(s: any, encoder: any, light: any, lightIndex: number, slot: number, rawLightMatrix: any, bounds: any, frame: any) { var uniformState = s.uniformState, drawState = s.drawState; drawState.terrainResources = s.terrainResources; drawState.terrainView = { camera: frame.camera, height: frame.height };
    var cascades = sceneWebGPUShadowCascadeCount(light, frame.camera);
    var size = Math.max(256, Math.min(4096, sceneNumber(light.shadowSize, 256)));
    // A directional light with static casters gets one more layer for them.
    var staticBounds = wgpuStaticShadowBounds(frame, light);
    // The authored memory cap covers every layer of the light, the static layer too.
    size = resolveShadowSize(size, frame.maxPixels, cascades + (staticBounds ? 1 : 0));
    var shadowSlot = drawState.shadowSlots[slot] = wgpuEnsureShadowSlot(s.device, drawState.shadowSlots[slot], size, cascades, destroyRendererGPUResource, Boolean(staticBounds));
    frame.indices[slot] = lightIndex;
    // A quality rung may keep the map, with the matrices it was drawn with.
    if (wgpuHoldShadowSlot(s, shadowSlot, slot, light.id + ":" + lightIndex + JSON.stringify(frame.bundle.worldOrigin), frame)) return;
    wgpuFitShadowSlot(shadowSlot, light, rawLightMatrix, { view: uniformState.scratchViewMatrix, camera: frame.camera, aspect: frame.aspect, bounds: bounds });
    var staticDrawn = 0, casterDraws = 0;
    if (shadowSlot.hasStatic && wgpuFitStaticShadow(shadowSlot, light, rawLightMatrix, staticBounds)) {
      // Drawn again only when the light direction, the size or a static caster changes.
      var staticKey = (sceneShadowStaticKey(frame.bundle, light, size) ^ sceneShadowMaskKey(frame.bundle, uniformState.materialFrame?.textureRevision)) >>> 0;
      if (shadowSlot.staticKey !== staticKey) {
        // Pipeline validation can submit an interrupted pass with only its clear.
        shadowSlot.staticKey = null;
        var draws = renderShadowPass(drawState, s.device, encoder, shadowSlot.staticMatrix, frame.bundle, { view: shadowSlot.staticView, lightSlot: slot, arenaSlot: 8, arenaSlots: 10, staticLayer: true }, frame.buffers);
        shadowSlot.staticReady = draws! > 0;
        if (shadowSlot.staticReady) {
          staticDrawn = 1;
          frame.submitted.push(() => { shadowSlot.staticKey = staticKey; });
        }
      }
    }
    var lightMatrix = frame.matrices[slot] = shadowSlot.sceneMatrix = sceneWebGPUShadowDepthMatrix(rawLightMatrix);
    // Both cullers write distinct view slots. Keep their work together on
    // the unstamped encoder submitted ahead of the shadow render passes.
    frame.gpuDriven.lightView(frame.crowdEncoder, lightMatrix, slot);
    frame.crowd.lightView(frame.crowdEncoder, lightMatrix, slot);
    for (var c = 0; c < cascades; c++) {
      casterDraws += renderShadowPass(drawState, s.device, encoder, shadowSlot.cascades[c].lightMatrix, frame.bundle, { view: shadowSlot.layerViews[c], lightSlot: slot, arenaSlot: c * 2 + slot, arenaSlots: 10, skipStatic: shadowSlot.staticReady, bundleOwner: s }, frame.buffers)!;
    }
    // Static layer passes drawn since mount (it is drawn only when its key changes), and the lights that hold one now.
    s.telemetryState.staticShadowPassesTotal = (s.telemetryState.staticShadowPassesTotal || 0) + staticDrawn;
    s.telemetryState.staticShadowLayers = (slot === 0 ? 0 : s.telemetryState.staticShadowLayers || 0) + (shadowSlot.staticReady ? 1 : 0);
    // Caster draws of this frame's shadow passes, over every cascade and light. The passes are encoded before
    // the frame's stats are reset, so the count waits on the telemetry state until the frame is published.
    s.telemetryState.shadowCasterDraws = (slot === 0 ? 0 : s.telemetryState.shadowCasterDraws || 0) + casterDraws;
  }
  // Post-processing, then the frame-end marker: it loads the view post-processing presented (on replay of a frame recorded until its
  // pipelines were ready, the canvas view is patched in as post-processing does); it is frame work, so the caller ends the frame timer after it.
  function wgpuSafeDispose(fn: () => void) { try { fn(); } catch (_err) {} }
  function wgpuHasEnvAny(env: any, keys: string[]): boolean {
    return Boolean(env && keys.some((k) => wgpuLazyFlag(env[k])));
  }
  function wgpuEnvUsesHDR(env: any): boolean {
    return wgpuHasEnvAny(env, ["taau", "gi", "pathTracer", "hairSSS", "elioVFX", "wboit", "visBuffer", "swRaster", "radianceCascades", "selenaPostChain", "optics"]) || Boolean(env?.areaLights?.length);
  }
  // A device that rejected the tone-mapping pipeline keeps the chain as the scene lists it, unless glass needs the step.
  function wgpuConvertedEffects(effects: any[], bundle: any, screen: boolean, disabled: Set<string>): any[] {
    return !screen && disabled.has(SCENE_POST_TONE_MAPPING) ? effects : sceneTransmissionEffects(effects, bundle.environment, screen || wgpuEnvUsesHDR(bundle.environment) ? null : bundle);
  }
  function wgpuLazyOutputEffects(effects: any[], env: any, extended = false): any[] {
    // An AgX atmosphere pass already tone-maps and encodes; treat it as the
    // output transform so lazy HDR frames are not tone-mapped twice.
    if (effects.some(e => e.enabled !== false && (e.kind === SCENE_POST_TONE_MAPPING || (e.kind === "atmosphere" && e.agx)))) return effects;
    // Light above standard white leaves through the tone-mapping pass, so an extended-range canvas needs one.
    return extended || wgpuEnvUsesHDR(env) ? effects.concat(sceneTransmissionEffects([], env)) : effects;
  }
  function wgpuComputeFrameScaling(s: any, bundle: any, postEffects: any[], width: number, height: number) {
    var env = bundle && bundle.environment;
    var hasPostFX = postEffects.length > 0 || wgpuEnvUsesHDR(env);
    var usePost = hasPostFX && !s.postFXForceDisabled && !s.pipelineGuard.disabled.has("post");
    var taauCfg = s.viewTarget ? null : env?.taau?.enabled ? env.taau : postEffects.find((e: any) => e && e.kind === "taau" && e.enabled !== false);
    var notOrtho = bundle.camera?.kind !== "orthographic" && bundle.camera?.mode !== "ortho2d";
    // Temporal upscaling needs a perspective camera; any other draws at full size.
    var rs = notOrtho && taauCfg && typeof taauCfg.renderScale === "number" && Number.isFinite(taauCfg.renderScale) && taauCfg.renderScale > 0 ? Math.max(0.5, Math.min(1, taauCfg.renderScale)) : 1;
    var postFXMaxPixels = typeof bundle.postFXMaxPixels === "number" ? bundle.postFXMaxPixels : 0;
    var postfxFactor = usePost ? resolvePostFXFactor(postFXMaxPixels, width * height) * rs : 1;
    var scaledW = Math.max(1, Math.floor(width * postfxFactor)), scaledH = Math.max(1, Math.floor(height * postfxFactor));
    var taaUpscale = postEffects.some((e: any) => e && e.kind === "taa" && e.upscale === true) && postEffects.every(wgpuPostSupportsTemporalUpscale);
    var temporalUpscale = usePost && (scaledW < width || scaledH < height) && notOrtho && (Boolean(taauCfg) || taaUpscale);
    return { usePostProcessing: usePost, scaledW, scaledH, temporalUpscale };
  }
  function wgpuSyncLeanFrameState(s: any, frameBindGroup: any) {
    var lean = s.pipeState._lp;
    s.uniformState._ffg = frameBindGroup;
    s.uniformState._lfg = lean ? wgpuReducedFrameGroup(s.uniformState, s.gpuRes, s.device, s.gpuRes._lfb, "_lfc") : null;
  }
  function wgpuDrawTerrain(s: any, pass: any, context: any) {
    var terrain = window.__gosx_scene3d_terrain_api;
    if (!terrain) return;
    var o = { ...context, time: s.selenaState.frame.time, frameBuffer: s.gpuRes.frameUniformBuffer, textureCache: s.gpuRes.textureCache, load: wgpuLoadTexture };
    if (context.environment?.terrain) {
      o.frameLayout = s.gpuRes.terrainFrameLayout;
      o.frameGroup = wgpuReducedFrameGroup(s.uniformState, s.gpuRes, s.device, o.frameLayout, "_tfc");
      o.fragment = s.pipeState.terrainFragment ||= wgpuPBRWithoutScreenTransmission(WGSL_PBR_FRAGMENT);
    }
    terrain.webgpu(s.terrainResources, pass, o);
  }
  function wgpuResolveFrameDepth(s: any, encoder: any, f: any) {
    f.resolvedDepthView = f.depthView;
    if (f.samples > 1 && s.postProcessor?.resolveSceneDepth) {
      var env = f.bundle?.environment;
      var force = wgpuHasEnvAny(env, ["gi", "hairSSS", "elioVFX", "wboit", "visBuffer", "swRaster", "selenaPostChain", "taau"]) || Boolean(env?.areaLights?.length);
      f.resolvedDepthView = s.postProcessor.resolveSceneDepth(encoder, f.depthView, f.postEffects, f.samples, force) || f.depthView;
    }
  }
  function wgpuEnsureNormalTargets(s: any, f: any, ps: any, wantSSS: boolean, wantAlb: boolean) {
    if (!ps.nrT || ps.nrW !== f.scaledW || ps.nrH !== f.scaledH) {
      ps.nrT?.destroy(); ps.nrD?.destroy(); ps.sssT?.destroy(); ps.sssT = ps.sssV = null; ps.albT?.destroy(); ps.albT = ps.albV = null;
      const mkNR = (format: string, usage: number) => s.device.createTexture({ size: [f.scaledW, f.scaledH, 1], format, usage });
      ps.nrT = mkNR("rgba16float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING); ps.nrV = ps.nrT.createView();
      ps.nrD = mkNR("depth24plus", GPUTextureUsage.RENDER_ATTACHMENT); ps.nrDV = ps.nrD.createView(); ps.nrW = f.scaledW; ps.nrH = f.scaledH; ps._nrDrawn = false;
    }
    if (wantSSS && !ps.sssT) {
      ps.sssT = s.device.createTexture({ label: "gosx-sss-mask", size: [f.scaledW, f.scaledH, 1], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      ps.sssV = ps.sssT.createView(); ps._sssDrawn = false;
    }
    if (!wantAlb && ps.albT) { ps.albT.destroy?.(); ps.albT = ps.albV = null; }
    if (wantAlb && !ps.albT) {
      ps.albT = s.device.createTexture({ label: "gosx-diffuse-albedo", size: [f.scaledW, f.scaledH, 1], format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      ps.albV = ps.albT.createView(); ps._albDrawn = false;
    }
  }
  function wgpuRenderNormalRoughnessPass(s: any, encoder: any, f: any) {
    var env = f.bundle?.environment, ps = s.pipeState;
    var targets = wgpuPrepassTargets(env), wantSSS = targets.sss;
    var view = f.meta?.inspectBuffer?.view, inspect = view === "normal" || view === "rough" || view === "albedo" || view === "sss";
    var wantAlb = view === "albedo" || targets.albedo;
    var needNR = inspect || f.postEffects.some(wgpuEffectReadsNormals) ||
      wgpuHasEnvAny(env, ["gi", "hairSSS"]) || Boolean(env?.areaLights?.length);
    if (!needNR || (!f.drawList?.opaque.length && !f.instancedDrawList?.opaque?.length && !wgpuPrepassDraws(s, f.bundle, wantAlb))) { f.normalRoughnessView = null; f.diffuseAlbedoView = null; return; }
    wgpuEnsureNormalTargets(s, f, ps, wantSSS, wantAlb);
    // Retained prepass targets can skip frames once each has been drawn.
    var nrNeverDrawn = inspect || !ps._nrDrawn || (wantSSS && !ps._sssDrawn) || (wantAlb && !ps._albDrawn);
    if (!wgpuExpensivePassDue(s.timingState ? s.timingState.gpuTimingFrameSeq : 0, s.viewTarget ? 1 : wgpuActiveExpensivePassCadence(s.drawState, f.bundle), nrNeverDrawn)) { f.normalRoughnessView = ps.nrV; f.sssMaskView = wantSSS ? ps.sssV : null; f.diffuseAlbedoView = wantAlb ? ps.albV : null; return; }
    var colorAttachments = [{ view: ps.nrV, loadOp: "clear", storeOp: "store", clearValue: { r: 0.5, g: 0.5, b: 1, a: 0.5 } }];
    if (wantSSS) colorAttachments.push({ view: ps.sssV, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } });
    if (wantAlb) colorAttachments.push({ view: ps.albV, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } });
    var pass = encoder.beginRenderPass({ label: "gosx-normal-roughness", colorAttachments,
      depthStencilAttachment: { view: ps.nrDV, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "discard" } });
    ps._nrP = true; ps._sssP = wantSSS; ps._albP = wantAlb;
    try {
      wgpuDrawOpaqueRun(s, pass, "gosx-normal-opaque", f.drawList.opaque.length + (f.instancedDrawList?.opaque?.length || 0),
        wantSSS || wantAlb ? "" : "rgba16float", (target: any) => {
          if (f.drawList.opaque.length) drawPBRObjects(s.drawState, s.device, target, f.drawList.opaque, f.bundle, f.materials, f.frameGroup, "opaque", true, f.pbrBuffers, null);
          if (f.instancedDrawList?.opaque?.length) { target.setBindGroup(0, f.frameGroup); drawInstancedMeshes(s.drawState, s.device, target, f.instancedDrawList.opaque, f.materials, "opaque", true); }
        }); if (wantAlb) wgpuPrepassEnvironment(s, pass, f, wantSSS);
    } finally {
      ps._nrP = ps._sssP = ps._albP = false; pass.end();
    }
    ps._nrDrawn = true; if (wantSSS) ps._sssDrawn = true; if (wantAlb) ps._albDrawn = true;
    f.normalRoughnessView = ps.nrV;
    f.sssMaskView = wantSSS ? ps.sssV : null;
    f.diffuseAlbedoView = wantAlb ? ps.albV : null;
  }
  function wgpuShadowAtlasInstancedHash(bundle: any, mix: any, sc: number, dc: number, sh: number, dh: number) {
    var j = 0;
    for (var m of bundle?.instancedMeshes || []) { j++; if (!m?.castShadow) continue; sh = mix(sh, wgpuShadowAuthoredStamp(bundle.materials?.[m.materialIndex | 0])); // An authored shape may move.
      var rev = m._instanceStreamRevision;
      if (typeof rev === "number" && Number.isFinite(rev)) { sc++; sh = mix(sh, (j + 12) * 2654435761 ^ Math.imul(rev | 0, 40503)); continue; }
      if ((m._cachedTransforms || m.transforms) && typeof (m._cachedTransforms || m.transforms).length === "number") {
        // No reliable revision: hash the instance transforms themselves so a
        // moved instance changes the static signature (WebGL hash parity).
        sc++; sh = mix(sh, (j + 12) * 2654435761 ^ (sceneNumber(m.instanceCount, sceneNumber(m.count, 0)) | 0));
        var tr = m._cachedTransforms || m.transforms;
        for (var ti = 0; ti < tr.length; ti++) sh = mix(sh, Math.imul((sceneNumber(tr[ti], 0) * 10000) | 0, 2654435761) ^ ti);
      } else { dc++; dh = mix(dh, j + 12); }
    }
    return { sc, dc, sh, dh };
  }
  function wgpuShadowAtlasCastersHash(bundle: any) {
    var mix = (h: number, v: number) => Math.imul(h ^ v, 16777619) >>> 0, sc = 0, dc = 0, sh = 0, dh = 0;
    for (var o of bundle?.meshObjects || []) if (o?.castShadow) {
      var h = (o.id ? String(o.id).length : 1) + (o.vertexOffset | 0) * 31 + (o.vertexCount | 0) * 7;
      h += wgpuShadowAuthoredStamp(bundle.materials?.[o.materialIndex | 0]);
      // A moved caster keeps its id and counts, so its place joins the hash.
      for (var k = 0; k < 16; k++) h = mix(h, Math.round(sceneNumber(o.modelMatrix?.[k], 0) * 10000) | 0);
      h = mix(mix(h, Math.round(sceneNumber(o.depthNear, 0) * 10000) | 0), Math.round(sceneNumber(o.depthFar, 0) * 10000) | 0);
      if (o.isDynamic || o.skin || o.computedMorph || o.dynamic || o._crowdBatch) { dc++; dh = mix(dh, h); } else { sc++; sh = mix(sh, h); }
    }
    var inst = wgpuShadowAtlasInstancedHash(bundle, mix, sc, dc, sh, dh);
    sc = inst.sc; dc = inst.dc; sh = inst.sh; dh = inst.dh;
    return { staticHash: sc + ":" + sh, dynamicHash: dc + ":" + dh, hasDynamicCasters: dc > 0 };
  }
  function wgpuCompositeFrameTransparency(post: any, encoder: any, colorView: any, f: any) {
    if (!f.wboitAccumulated) return colorView;
    var effect = f.postEffects.find((e: any) => e.kind === "wboit" && e.enabled !== false);
    var output = post.nextColorTarget?.(colorView, f.scaledW, f.scaledH) ?? post.wboitPass.ensureCompositeView(f.scaledW, f.scaledH, f.targetFormat);
    return post.wboitPass.resolve(encoder, colorView, output, effect, f.scaledW, f.scaledH, f.targetFormat) ? output : colorView;
  }
  function encodeWebGPUPostAndFrameEnd(s: any, encoder: any, usePostProcessing: any, f: any) {
    var screenView: any = null, b = f.bundle, pp = s.postProcessor, ta = s.temporalAA;
    if (usePostProcessing && pp) {
      wgpuResolveFrameDepth(s, encoder, f);
      wgpuRenderNormalRoughnessPass(s, encoder, f);
      // The Selena chain filters the finished scene, so it asks for the transparent surfaces first.
      f.compositeTransparency = (view: any) => { const out = wgpuCompositeFrameTransparency(pp, encoder, view, f); f.wboitAccumulated = false; return out; };
      var lazyColor = wgpuLazyPostFrame(s, encoder, f) || f.postTarget.colorView;
      var rdv = f.resolvedDepthView, dr = f.samples === 1 || rdv !== f.depthView;
      var hdrColor = wgpuCompositeFrameTransparency(pp, encoder, lazyColor, f);
      screenView = wgpuDeferredCanvasView(s.pipelineGuard, s.viewTarget || s.gpuCtx);
      var effects = f.postEffects.filter((e: any) => e.kind !== "wboit"); hdrColor = wgpuPostBeforeTAA(s, encoder, effects, hdrColor, f);
      var chain = ta.resolve(encoder, effects, { colorView: hdrColor, colorFormat: f.targetFormat, depthView: f.depthView, resolvedDepthView: dr ? rdv : null, samples: f.samples, objects: b.meshObjects, drawList: f.drawList, instancedDrawList: f.instancedDrawList, particles: f.particles, frameGroup: f.frameGroup, bundle: b, viewProjection: f.viewProj, view: f.viewMatrix, deformableHost: s.deformableHost });
      if (chain !== effects || ta.stats?.()?.taaActive) wgpuRecordPass(s.telemetryState, "taa");
      var rec = ta.reconstructedView();
      // Upscaled TAA history stays in its own texture. Native TAA already
      // copied history into HDR, which exposure can multiply in place.
      var expT = { colorView: rec || hdrColor, outputColorView: rec && b.environment?.autoExposure ? pp.nextColorTarget(rec, f.width, f.height) : null };
      if (!s.pipelineGuard?.deferred?.has("autoExposure") && s.autoExposure.apply(encoder, b.environment, expT, f.cam, f.now)) {
        wgpuRecordPass(s.telemetryState, "auto-exposure");
        if (expT.outputColorView) rec = expT.outputColorView;
      }
      var inlineTiming = Boolean(s.timingState?.gpuTiming && !s.timingState.gpuFrameTimerUnusable), sr = s.skyResources?.renderer;
      var postStats = pp.apply(encoder, chain, f.scaledW, f.scaledH, f.width, f.height, screenView, s.viewTarget ? f.cam : b.camera, { lights: b.lights, environment: b.environment, presentation: Object.assign({ edrHeadroom: b.environment?.optics?.edrHeadroom }, s.activePresentation), optics: typeof wgpuLazyOpticsStep === "function" ? wgpuLazyOpticsStep(s, b.environment) : null, camera: f.cam, proj: s.uniformState.scratchProjMatrix, viewMatrix: f.viewMatrix, viewProj: f.viewProj, depthView: rdv, depthResolved: dr, samples: f.samples, meta: f.meta, normalRoughnessView: f.normalRoughnessView, sceneColorView: hdrColor, shadowView: f.shadowView, shadowSampler: f.shadowSampler, shadowMatrix: f.shadowMatrix, shadowSlotData: s.uniformState._shadowUniformF, shadowAtlas: s.shadowAtlasBinding, skyTransmittanceLUT: sr?.transmittanceView?.(), skyViewLUT: sr?.skyViewLUT?.(), reconstructedColor: rec, reconstructedTexture: rec && ta.reconstructedTexture?.(), canvasTexture: s.pipelineGuard?.canvasTexture, motion: { velocityView: ta.velocityView() }, inlineTiming, computeBudgetScale: typeof b.computeBudgetScale === "number" ? b.computeBudgetScale : 1 });
      if (postStats && Array.isArray(postStats.postExecutedPasses)) {
        if (Array.isArray(s.telemetryState?.executedPasses)) Array.prototype.push.apply(s.telemetryState.executedPasses, postStats.postExecutedPasses);
        delete postStats.postExecutedPasses; for (var k in f.early) postStats[k] += f.early[k];
      }
      Object.assign(s.telemetryState.frameStats, postStats, ta.stats(), s.autoExposure.stats());
    }
    if (f.meta?.inspectBuffer?.view) {
      if (!screenView) wgpuRenderNormalRoughnessPass(s, encoder, f);
      wgpuInspectBuffer(s, encoder, f, screenView || f.baseColor);
    }
    endGPUPassTimingFrame(s.timingState, encoder, screenView);
  }
  // The main-pass hook of the lazy features (webgpu-lazy-feature-dispatch.ts),
  // called once per frame after opaque and instanced draws, before transparent ones.
  function wgpuRunLazyMainPass(s: any, pass: any, frame: any, target: any) {
    if (typeof wgpuLazyMainPass === "function") wgpuLazyMainPass(s, pass, frame, target);
  }
  // Particles write no depth, so this is the last draw of the main pass, after water, glass and points.
  function wgpuRunLazyParticlePass(s: any, pass: any, frame: any, target: any) {
    if (typeof wgpuLazyParticlePass === "function") wgpuLazyParticlePass(s, pass, frame, target);
  }
  // Scene time and frame delta for the lazy passes. A mount that supplies no
  // delta gets the time since the last encoded frame, at most a quarter second.
  function wgpuFrameDelta(s: any, frameMeta: any, time: number): number {
    var given = frameMeta?.deltaSeconds ?? frameMeta?.dt;
    var last = s.lastSceneTime;
    s.lastSceneTime = time;
    if (Number.isFinite(given)) return given;
    return Number.isFinite(last) ? Math.max(0, Math.min(0.25, time - last)) : 0;
  }
  // The cascaded shadow map of the first directional light, after its passes are
  // encoded, for lazy passes that shade outside the forward PBR program.
  function wgpuDirectionalShadow(slots: any[], lightIndices: number[], lights: any[]): any {
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i], lightIndex = lightIndices[i], light = lightIndex >= 0 ? lights[lightIndex] : null;
      if (!slot || String(light?.kind || "").toLowerCase() !== "directional") continue;
      var cascades = slot.cascades.slice(0, slot.numCascades);
      return {
        view: slot.view, matrices: cascades.map((c: any) => c.lightMatrix), splits: cascades.map((c: any) => c.splitFar),
        count: slot.numCascades, mapSize: slot.size, bias: sceneNumber(light.shadowBias, 0.005), lightIndex,
      };
    }
    return null;
  }
  function wgpuSceneShadowBounds(drawState: any, device: any, bundle: any) {
    // The visibility buffer sets meshletBounds for the copies that it casts.
    const extra = [drawState.proceduralGeometry?.shadowBounds, drawState.meshletBounds].filter(Boolean);
    let bounds = webGPUShadowComputeBounds(drawState, device, bundle, extra.length ? null : undefined);
    for (const box of extra) {
      bounds = expandBoundsPoint(expandBoundsPoint(bounds, box.minX, box.minY, box.minZ), box.maxX, box.maxY, box.maxZ);
    }
    return bounds;
  }
  function wgpuRenderShadowAtlasTiles(s: any, drawState: any, encoder: any, bundle: any, cam: any, sceneBounds: any, opts: any) {
    drawState.terrainResources = s.terrainResources; drawState.terrainView = { camera: cam, height: opts.height };
    const us = s.uniformState; s.shadowAtlasActive = false; s.shadowSlotLimit = 2; s.shadowAtlasBinding = null; s.shadowAtlasOwnedLights = new Set();
    if (us) us.shadowAtlasView = us.shadowAtlasUniformBuffer = null;
    var lightArray = window.__gosx_scene3d_shadows_api?.sceneShadowAtlasLights(bundle);
    if (!lightArray) return sceneBounds;
    if (!sceneBounds) sceneBounds = wgpuSceneShadowBounds(drawState, s.device, bundle);
    var shadowAtlasSize = window.__gosx_scene3d_shadows_api.sceneShadowAtlasSize(bundle.shadowAtlasSize || 4096);
    if (!s.shadowAtlas) s.shadowAtlas = wgpuCreateShadowAtlasRenderer(s.device, shadowAtlasSize);
    var atlasPlan = wgpuPlanShadowAtlas(lightArray, cam, opts.viewMatrix, sceneBounds, opts.aspect, shadowAtlasSize, sceneNumber(bundle.shadowAtlasMaxPixels, 0), sceneNumber(bundle.shadowMaxPixels, 0));
    const casters = wgpuShadowAtlasCastersHash(bundle);
    const masks = sceneShadowMaskKey(bundle, us?.materialFrame?.textureRevision);
    if (masks) { casters.staticHash += ":" + masks; casters.dynamicHash += ":" + masks; }
    casters.staticHash += ":" + (wgpuShadowGround(drawState, s.device, bundle)?.key || 0);
    casters.hasDynamicCasters ||= typeof drawState.proceduralGeometry?.drawShadow === "function";
    s.shadowAtlas.renderTiles(encoder, atlasPlan, (tile: any, atlasView: any, idx: number) => renderShadowPass(drawState, s.device, encoder, tile.matrix, bundle, { view: atlasView, viewport: { x: tile.x, y: tile.y, width: tile.size, height: tile.size, loadOp: "load" }, arenaSlot: 10 + idx, arenaSlots: 10 + atlasPlan.tiles.length }, opts.pbrSceneBuffers), casters);
    if (atlasPlan?.tiles?.length) {
      s.shadowAtlasOwnedLights = new Set((atlasPlan?.lights || []).map((l: any) => l.lightIndex));
      s.shadowAtlasActive = true; s.shadowSlotLimit = 1; s.shadowAtlasBinding = s.shadowAtlas;
      wgpuRecordPass(s.telemetryState, "shadows");
      if (s.telemetryState) s.telemetryState.shadowCasterCount = (s.telemetryState.shadowCasterCount || 0) + atlasPlan.tiles.length;
      if (us) { us.shadowAtlasView = s.shadowAtlas.atlasView?.() || null; us.shadowAtlasUniformBuffer = s.shadowAtlas.uniformBuffer?.() || null; }
    }
    return sceneBounds;
  }
  function wgpuInitMaterialFrameExtra(uniformState: any) {
    uniformState.materialFrame.uniformState = uniformState;
    wgpuPackPBRMaterialExtra(uniformState, null);
  }
  function encodeWebGPUWBOITAlphaDraws(s: any, o: any) {
    if (!o.wboitEnabled || !s.postProcessor || !s.postProcessor.wboitPass) return null;
    if (o.drawList.alpha.length === 0 && o.instancedDrawList.alpha.length === 0) return null;
    o.mainPass.end();
    var depthView = o.mainDepthTargetView;
    if (o.sampleCount > 1 && typeof s.postProcessor.resolveSceneDepth === "function") {
      s.postProcessor.resolveSceneDepth(o.encoder, o.mainDepthTargetView, o.postEffects, o.sampleCount);
      var sceneTarget = s.postProcessor.getSceneTarget(o.scaledW, o.scaledH);
      if (sceneTarget && sceneTarget.depthView) depthView = sceneTarget.depthView;
    }
    var accumPass = s.postProcessor.wboitPass.beginAccumulationPass(o.encoder, depthView, o.scaledW, o.scaledH);
    if (accumPass) {
      var prevTargets = s.pipeState.wboitTargets;
      var prevWBOITWeightPower = s.pipeState.wboitWeightPower, prevWBOITDepthScale = s.pipeState.wboitDepthScale;
      var wboitEffect = (o.postEffects || []).find((e: any) => e && e.kind === "wboit" && e.enabled !== false);
      s.pipeState.wboitWeightPower = Math.max(0.5, Math.min(8, sceneNumber(wboitEffect && wboitEffect.weightPower, 3.0)));
      s.pipeState.wboitDepthScale = Math.max(0.001, sceneNumber(wboitEffect && wboitEffect.depthScale, 1.0));
      s.pipeState.wboitActive = true;
      try {
        s.pipeState.wboitTargets = typeof s.postProcessor.wboitPass.pipelineTargets === "function" ? s.postProcessor.wboitPass.pipelineTargets() : prevTargets;
        if (o.drawList.alpha.length > 0) drawPBRObjects(s.drawState, s.device, accumPass, o.drawList.alpha, o.bundle, o.materials, o.frameBindGroup, "alpha", false, o.pbrSceneBuffers, s.telemetryState.frameStats, o.frameRequest);
        if (o.instancedDrawList.alpha.length > 0) { accumPass.setBindGroup(0, o.frameBindGroup); drawInstancedMeshes(s.drawState, s.device, accumPass, o.instancedDrawList.alpha, o.materials, "alpha", false); }
        accumPass.end();
        wgpuRecordPass(s.telemetryState, "wboit");
      } finally {
        s.pipeState.wboitActive = false;
        s.pipeState.wboitTargets = prevTargets;
        s.pipeState.wboitWeightPower = prevWBOITWeightPower;
        s.pipeState.wboitDepthScale = prevWBOITDepthScale;
      }
    }
    o.gpuDriven.resumeMainPass(o.mainPassDescriptor); o.crowd.resumeMainPass(o.mainPassDescriptor);
    o.mainColorAttachment.loadOp = "load"; if (o.specularAttachment) o.specularAttachment.loadOp = "load";
    o.mainPassDescriptor.depthStencilAttachment.depthLoadOp = "load"; delete o.mainPassDescriptor["timestampWrites"];
    return { pass: o.encoder.beginRenderPass(o.mainPassDescriptor), handledPBRAlpha: Boolean(accumPass) };
  }
  // Run a pipeline-requesting step as optional work named key. A step already
  // inside optional work (warm-up) keeps the outer name.
  function wgpuDeferPipelines(guard: any, key: string, request: () => void): void {
    if (!guard?.deferred) return request();
    var outer = guard.deferKey;
    guard.deferKey = outer || key;
    try { request(); } finally { guard.deferKey = outer; }
  }
  function wgpuEffectDeferred(guard: any, effect: any): boolean {
    var kind = effect?.kind, has = (key: string) => guard.deferred.has(key);
    // Temporal AA also draws with the FXAA program and feeds motion blur.
    return has(kind) || (kind === "taa" && has("fxaa")) || (kind === "motionBlur" && has("taa"));
  }
  // Performance marks for the startup benchmark, each written once per renderer.
  function wgpuMarkOnce(s: any, name: string, reached: boolean): void {
    var marks = s.startupMarks || (s.startupMarks = new Set());
    if (!reached || marks.has(name)) return;
    marks.add(name);
    if (typeof performance !== "undefined" && typeof performance.mark === "function") performance.mark("gosx:scene3d:webgpu:" + name);
  }
  // The sky, cloud and ocean passes build their pipelines when first drawn.
  // Ask for them with the others, so one wait covers all of them.
  function wgpuPrepareEnvPipelines(s: any, bundle: any, frameMeta: any, linear: boolean, samples: number): void {
    var env = bundle.environment;
    if (!env || (!env.sky && !env.ocean)) return;
    var opts = { environment: env, meta: frameMeta, format: s.pipeState.targetFormat, samples, specular: s.pipeState.selectiveBloom, textureCache: s.gpuRes.textureCache };
    if (env.sky) {
      if (!s.skyResources.renderer) s.skyResources.renderer = wgpuCreateSkyRenderer(s.device, s.gpuRes.textureCache, s.gpuRes.placeholderView, s.gpuRes.placeholderCubeView);
      s.skyResources.renderer.prepare(opts);
    }
    sceneCloudWebGPUPrepare(s.skyResources, s.device, opts);
    wgpuOceanPrepare(s.oceanResources, s.device, opts);
  }
  // Reports what water shader source the bundle carried, then fills each water
  // entry's shaders from it.
  function wgpuAdoptWaterShaders(telemetryState: any, pNode: any, bundle: any, incomingWaterShaderSourcesByID: any, sceneHydrateWaterEntriesFromSources: any): void {
    if (pNode?.setAttribute) {
      var wMax = 0, wEnt = Array.isArray(bundle?.waterSystems) ? bundle.waterSystems : [];
      for (var iwe = 0; iwe < wEnt.length; iwe++) wMax = Math.max(wMax, typeof wEnt[iwe]?.causticsWGSL === "string" ? wEnt[iwe].causticsWGSL.trim().length : 0);
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-water-incoming-entry-caustic-source-bytes", String(wMax));
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-water-incoming-shader-systems", String(incomingWaterShaderSourcesByID && typeof incomingWaterShaderSourcesByID === "object" ? Object.keys(incomingWaterShaderSourcesByID).length : 0));
    }
    if (bundle && Array.isArray(bundle.waterSystems)) {
      bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
      if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
    }
  }
  // The frame's wall time and adaptive-quality settings, read from frameMeta.
  function wgpuFrameClock(frameMeta: any) {
    var frameNowMS = Number.isFinite(frameMeta?.nowMS) ? frameMeta.nowMS : performance.now();
    var frameActive = frameMeta?.active !== false, frameQualityEnabled = frameMeta?.qualityEnabled === true;
    var frameQualityProfile = frameQualityEnabled && frameMeta.qualityProfile ? frameMeta.qualityProfile : null;
    var frameQualityRevision = frameQualityEnabled ? (Number.isFinite(frameMeta.qualityRevision) ? frameMeta.qualityRevision : (Number.isFinite(frameQualityProfile?.revision) ? frameQualityProfile.revision : (Number.isFinite(frameMeta.revision) ? frameMeta.revision : 0))) : 0;
    var frameTimeSeconds = frameNowMS / 1000;
    return { frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, frameTimeSeconds };
  }
  // render draws one frame. With s.prepareOnly it stops once every pipeline of the
  // bundle is requested, which a mount does before its first frame.
  // TAA and motion blur keep one history, so two eyes would smear into each other.
  function wgpuViewEffects(s: any, effects: any[], env: any): any[] {
    var dropped: string[] = [], kept = effects.filter(function(effect: any) {
      var drop = s.viewTarget && (effect.kind === "taa" || effect.kind === "taau" || effect.kind === "motionBlur");
      if (drop) dropped.push(effect.kind);
      return !drop;
    });
    if (s.viewTarget && wgpuLazyFlag(env?.taau) && !dropped.includes("taau")) dropped.push("taau");
    // Written when it changes, not once a frame. webgl-frame.ts keeps the same note.
    var value = dropped.join(","), canvas = s.canvas;
    if (value !== (canvas._gosxViewsDropped || "")) {
      canvas._gosxViewsDropped = value;
      if (value) canvas.parentNode?.setAttribute?.("data-gosx-scene3d-views-dropped", value);
      else canvas.parentNode?.removeAttribute?.("data-gosx-scene3d-views-dropped");
    }
    return kept;
  }

  // Screen widths are CSS pixels. In a view, scale the displayed height so a
  // ribbon keeps the apparent width it had on the page.
  function wgpuRibbonHeight(s: any, camera: any, renderHeight: number): number {
    var eye = s.viewTarget?.view;
    if (!eye) return s.canvas.clientHeight || renderHeight;
    var fov = eye.pageFov || Number(camera?.fov) || 75;
    return (s.canvas.clientHeight || s.viewTarget.height) / (Math.tan(fov * Math.PI / 360) * Math.abs(eye.projectionMatrix[5]));
  }

  // Contract C5: one full render per view into an intermediate of the viewport's
  // size, then a copy into that view's target. No existing pass sees the view
  // target's size or format.
  function wgpuViewRenderer(s: any, renderOne: any): any {
    return function(bundle: any, viewport: any, frameMeta: any) {
      return frameMeta?.views?.length ? wgpuRenderViews(s, renderOne, bundle, viewport, frameMeta) : renderOne(bundle, viewport, frameMeta);
    };
  }

  function wgpuRenderViews(s: any, renderOne: any, bundle: any, viewport: any, frameMeta: any): string {
    var result = "submitted", nowMS = Number.isFinite(frameMeta.nowMS) ? frameMeta.nowMS : performance.now();
    for (var i = 0; i < frameMeta.views.length; i++) {
      var view = frameMeta.views[i];
      var width = Math.max(1, Math.floor(view.viewport.width)), height = Math.max(1, Math.floor(view.viewport.height));
      var held = s.viewColor;
      if (!held || held.width !== width || held.height !== height) {
        held?.texture.destroy();
        held = s.viewColor = { width, height, texture: s.device.createTexture({ label: "gosx-view-color", size: [width, height, 1], format: s.presentationFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC }) };
      }
      // Later views share the first one's clock, so nothing simulates twice.
      var meta = Object.assign({}, frameMeta, { views: undefined, nowMS }, i ? { deltaSeconds: 0, dt: 0, sceneViewRepeat: true } : null);
      var target: any = s.viewTarget = { view, width, height, depth: null, getCurrentTexture: () => s.viewColor.texture };
      try {
        var state = renderOne(bundle, viewport, meta);
      } finally {
        s.viewTarget = null;
      }
      if (state !== "submitted") result = state;
      else wgpuCopyView(s, target);
    }
    return result;
  }

  function wgpuViewCopyShader(depth: boolean, multisampled: boolean): string {
    return "@group(0) @binding(0) var color: texture_2d<f32>;\n" +
      (depth ? "@group(0) @binding(1) var depth: texture_depth_" + (multisampled ? "multisampled_2d" : "2d") + ";\n" : "") +
      "struct V { @builtin(position) position: vec4f, @location(0) uv: vec2f };\n" +
      "@vertex fn vs(@builtin(vertex_index) i: u32) -> V { let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return V(vec4f(uv * 2.0 - 1.0, 0.0, 1.0), vec2f(uv.x, 1.0 - uv.y)); }\n" +
      "struct O { @location(0) color: vec4f" + (depth ? ", @builtin(frag_depth) depth: f32" : "") + " };\n" +
      "@fragment fn fs(v: V) -> O { return O(textureLoad(color, vec2i(v.uv * vec2f(textureDimensions(color))), 0)" +
      (depth ? ", textureLoad(depth, vec2i(v.uv * vec2f(textureDimensions(depth))), 0)" : "") + "); }\n";
  }

  function wgpuCopyView(s: any, source: any): void {
    var output = source.view.target, depth = output.depthView ? source.depth : null;
    var multisampled = !!depth && depth.samples > 1;
    var key = output.format + (depth ? (multisampled ? ":msdepth" : ":depth") : "");
    var pipelines = s.viewCopyPipelines || (s.viewCopyPipelines = new Map()), pipeline = pipelines.get(key);
    if (!pipeline) {
      var module = s.device.createShaderModule({ label: "gosx-view-copy", code: wgpuViewCopyShader(!!depth, multisampled) });
      pipeline = s.device.createRenderPipeline({ label: "gosx-view-copy", layout: "auto", vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format: output.format }] }, primitive: { topology: "triangle-list" },
        depthStencil: depth ? { format: "depth24plus", depthWriteEnabled: true, depthCompare: "always" } : undefined });
      pipelines.set(key, pipeline);
    }
    var entries: any[] = [{ binding: 0, resource: s.viewColor.texture.createView() }];
    if (depth) entries.push({ binding: 1, resource: depth.view });
    var encoder = s.device.createCommandEncoder({ label: "gosx-view-copy" });
    // Load, not clear: two views may share one texture, and a clear covers all of it.
    var pass = encoder.beginRenderPass({ label: "gosx-view-copy",
      colorAttachments: [{ view: output.colorView, loadOp: "load", storeOp: "store" }],
      depthStencilAttachment: depth ? { view: output.depthView, depthLoadOp: "load", depthStoreOp: "store" } : undefined });
    var box = source.view.viewport;
    pass.setViewport(box.x, box.y, source.width, source.height, 0, 1);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, s.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.draw(3);
    pass.end();
    s.device.queue.submit([encoder.finish()]);
  }
