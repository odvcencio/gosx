// Thin WebGPU frame hooks for opt-in Lazy passes.
function wgpuLazyFlag(val: any): boolean { return val === true || Boolean(val && typeof val === "object" && val.enabled === true); }
function wgpuLazyGlobal(name: string): any { return typeof window !== "undefined" ? (window as any)["__gosx_scene3d_" + name] : null; }
// The passes that draw a warm-up batch's listed effects, with the tone curve
// that a chain without one gets. Null while the file that draws them loads.
function wgpuWarmupEffects(s: any, warmup: any, env: any): any[] | null {
  const fuse = (window as any).__gosx_scene3d_api?.sceneAtmosphereEffects;
  const effects = fuse ? fuse(warmup.postEffects || [], env) : warmup.postEffects || [];
  if (!effects.length) return effects;
  if (s.postProcessor || wgpuPostChainReady()) return sceneTransmissionEffects(effects, env);
  if (s.postChainMissing) return [];
  sceneWebGPURequestLeaf(s, "webgpu-post", () => { s.postChainMissing = true; });
  return null;
}

// Prepares a warm-up batch for the target the scene draws into now and, when a
// listed effect brings another, for that one too.
function wgpuPrepareWarmupSets(s: any, device: any, warmup: any, live: any, effects: any[], post: boolean, wfx: any[]): void {
  const specular = sceneSpecularBloomRequested(wfx), moves = wfx.length > 0 && (!post || (specular && !s.pipeState.selectiveBloom));
  for (const moved of moves ? [false, true] : [false]) {
    if (moved) Object.assign(s.pipeState, { targetFormat: "rgba16float", selectiveBloom: specular });
    const chain = post || moved;
    for (const set of wgpuWarmupSets(s, live, warmup, moved)) prepareBundleSet(s, device, set, set.prepared, chain && wfx.length ? wfx : effects, chain);
    wgpuPrewarmParticles(s, device, warmup.warmupParticles, wfx);
  }
}

function wgpuLazyWarmIDB(s: any, env: any): void {
  const setting = env.pipelineIDBCache;
  if (s._gosxLazyIDBWarmed || !wgpuLazyFlag(setting)) return;
  const api = wgpuLazyGlobal("pipeline_idb_cache_api");
  if (!api || typeof api.warmFromCache !== "function") return;
  s._gosxLazyIDBWarmed = true;
  const configured = setting && typeof setting === "object" ? setting : {};
  // Each page stores its own set, so one does not replace another's.
  const path = typeof location === "object" && location.pathname.length > 1 ? location.pathname : "";
  const cacheKey = String(configured.cacheKey || "").trim() || "gosx-scene3d-default" + path;
  const publish = (result: any) => {
    const telemetry = {
      key: result?.key || cacheKey,
      hit: result?.manifestHit === true || result?.cacheHit === true,
      miss: result?.manifestMiss === true || result?.found === false,
      warmed: Number(result?.warmed) || 0, backend: result?.backend || "noop",
    };
    s._gosxPipelineIDBCacheTelemetry = telemetry;
    if (typeof window !== "undefined" && typeof CustomEvent === "function") {
      window.dispatchEvent(new CustomEvent("gosx:scene3d:pipeline-cache", { detail: telemetry }));
    }
  };
  const fail = () => {
    s._gosxPipelineIDBCacheTelemetry = { key: cacheKey, hit: false, miss: true, warmed: 0, backend: "error" };
  };
  try {
    const cache = api.watch?.(s.rawDevice, configured, cacheKey);
    api.warmFromCache(s.device, cacheKey, { owner: s, cache })
      .then(publish)
      .catch(fail);
  } catch (_error) {
    fail();
  }
}
function wgpuLazyWorldOrigin(s: any, bundle: any, env: any, frame: any): void {
  if (!wgpuLazyFlag(env.floatingOrigin) && !wgpuLazyFlag(env.worldStream)) return;
  const foApi = wgpuLazyGlobal("floating_origin_api"), wsApi = wgpuLazyGlobal("world_stream_api");
  const ctx = { owner: s, config: env.floatingOrigin, floatingOrigin: env.floatingOrigin, worldStream: env.worldStream, bundle: bundle, camera: frame?.cam, dt: frame?.dt };
  (foApi?.rebaseFrame ? foApi : wsApi)?.rebaseFrame?.(ctx);
}
function wgpuLazySynth(s: any, encoder: any, bundle: any, env: any): void {
  if (!wgpuLazyFlag(env.elioSynth)) return;
  wgpuLazyGlobal("elio_synth_api")?.ensureSynthesizedMaterials?.({ owner: s, device: s.device, encoder, bundle, environment: env, config: env.elioSynth, textureCache: s.gpuRes?.textureCache });
}

function wgpuLazyVisVSM(s: any, encoder: any, bundle: any, env: any, frame: any): any {
  const wantVSM = wgpuLazyFlag(env.vsm), wantSW = wgpuLazyFlag(env.swRaster) || wgpuLazyFlag(env.visBuffer?.hybridSW);
  // The software rasterizer fills the visibility buffer, so it turns it on.
  const wantVis = wantSW || wgpuLazyFlag(env.visBuffer);
  // A feature that is off gives its GPU memory back.
  if (!wantVis && s.visActive) {
    wgpuLazyGlobal("visbuffer_wgpu_api")?.dispose?.(s);
    s.visActive = false;
  }
  if (!wantVSM && s.vsmActive) {
    wgpuLazyGlobal("vsm_wgpu_api")?.dispose?.(s);
    s.vsmActive = false;
    if (s.uniformState) s.uniformState.vsmForward = null;
  }
  if (!wantVSM && !wantVis) return null;
  const base = wgpuLazyCtx(s, encoder, env, frame, null, { bundle, lights: bundle.lights });
  let vsmBindings: any = null;
  if (wantVSM) {
    const vsmApi = wgpuLazyGlobal("vsm_wgpu_api");
    if (vsmApi && vsmApi.renderVSMFrame) {
      const shadow = vsmApi.rendererFrameInputs(base, frame.pbrBuffers, {
        computeBounds: webGPUShadowComputeBounds, castsShadow: wgpuShadowCaster, fitLight: sceneShadowLightSpaceMatrix,
        depthMatrix: sceneWebGPUShadowDepthMatrix, drawCasters: wgpuDrawShadowCasters,
        flushCasters: (state: any) => wgpuShadowArenaFlush(state, s.device),
        casterStamp: (scene: any) => wgpuShadowCasterStamp(s.drawState, s.device, scene),
      });
      // Wait for an eligible light so the controller uses the renderer's depth24plus pools.
      if (Array.isArray(shadow?.vsmLights) && shadow.vsmLights.length === 0) {
        vsmBindings = vsmApi.getBindings?.(s);
      } else s.vsmActive = true, vsmApi.renderVSMFrame({
        ...base, ...shadow, options: shadow?.options || env.vsm,
        visiblePages: shadow?.bounds && ((lights: any, stats: any) => vsmApi.visiblePageRequests(base.invViewProj, shadow.bounds, lights, stats)),
      });
      vsmBindings = vsmApi.getBindings?.(s);
      vsmApi.forward?.(s, encoder, shadow?.vsmLights?.length ? vsmApi.forwardData?.(s) : null, shadow?.vsmLights);
    }
  }
  if (!wantVis || frame.usePostProcessing === false) return null;
  s.visActive = true;
  const vb = wgpuLazyGlobal("visbuffer_wgpu_api")?.renderVisBufferFrame?.({ ...base, options: env.visBuffer, vsm: vsmBindings, lighting: wgpuLazyLighting(s),
    swRaster: wantSW ? env.swRaster || true : null, samples: frame.samples,
    onDAGReady: s.gpuRes?.textureCache?._gosxGeneration?.onResourceReady });
  return vb && vb.rendered !== false && (vb.outputView || vb.colorView) && vb.depthView ? vb : null;
}

// The forward renderer's own lighting buffers and shadow maps, so a feature
// that shades for itself matches it. Call after the shadow passes are encoded.
function wgpuLazyLighting(s: any): any {
  const res = s?.gpuRes, slots = s?.drawState?.shadowSlots || [];
  if (!res?.envUniformBuffer || !res.shadowUniformBuffer) return null;
  return {
    frameUniforms: res.frameUniformBuffer, envUniforms: res.envUniformBuffer, fogUniforms: res.fogUniformBuffer,
    shadowUniforms: res.shadowUniformBuffer, shadowViews: [slots[0]?.view || null, slots[1]?.view || null], shadowMaps: slots,
    sampler: res.comparisonSampler, physical: Boolean(s.uniformState?._envUniformU?.[18]),
    shadowWGSL: typeof WGSL_SHADOW_CASCADE_FNS === "string" ? WGSL_SHADOW_UNIFORMS_STRUCT + "\n" + WGSL_SHADOW_CASCADE_FNS : "",
  };
}
// The image light the forward pass bound this frame: global IBL, else the environment map.
function wgpuLazyImageLight(s: any): any {
  const u = s?.uniformState, deps = u?._frameBindGroupCache?.deps, kind = u?.iblResources?.active ? "ibl" : u?.envMapResources?.active ? "map" : "";
  return kind && deps ? { kind, view: deps[kind === "ibl" ? 5 : 8], radiance: deps[6], sampler: deps[kind === "ibl" ? 2 : 3] } : null;
}
function wgpuLazyMainPass(s: any, pass: any, f: any, target: any): void { // C2: in the main scene pass, after opaque draws; target = { colorFormats, depthFormat, sampleCount }.
  const env = f?.bundle?.environment; if (s?.device && pass && env && target) for (const [k, g, m] of [["planarReflector", "planar_reflector", "PlanarReflector"], ["foliage", "foliage", "Foliage"], ["waterWakes", "water_wakes", "WaterWakes"]]) if (wgpuLazyFlag(env[k])) wgpuLazyGlobal(g + "_api")?.["draw" + m + "MainPass"]?.(wgpuLazyCtx(s, null, env, f, null, { pass, target, frameUniforms: s.gpuRes?.frameUniformBuffer, lighting: wgpuLazyLighting(s), lightBuffer: s.gpuRes?.lightStorageBuffer, imageLight: wgpuLazyImageLight(s) }));
}
function wgpuLazyParticlePass(s: any, pass: any, f: any, target: any): void { // Late in the main pass, after everything that writes depth or blends over.
  const env = f?.bundle?.environment; // Materials drawn above may have asked for recipe textures.
  if (s?.device && pass && wgpuLazyFlag(env?.elioSynth)) wgpuLazyGlobal("elio_synth_api")?.fillTextures?.(s.device, s.gpuRes?.textureCache, env.elioSynth);
  if (s?.device && pass && wgpuLazyFlag(env?.selenaEffect)) wgpuLazyGlobal("selena_effect_api")?.drawSelenaEffectMainPass?.(wgpuLazyCtx(s, null, env, f, null, { pass, target }));
}
function wgpuLazyCtx(s: any, encoder: any, env: any, f: any, colorView: any, extra?: any): any {
  return Object.assign(wgpuLazyView(s, f), {
    owner: s, device: s.device, encoder, bundle: f.bundle, environment: env, camera: f.cam,
    lights: f.bundle?.lights, width: f.scaledW || f.width, height: f.scaledH || f.height,
    depthView: f.resolvedDepthView || f.depthView, normalRoughnessView: f.normalRoughnessView, sssMaskView: f.sssMaskView, albedoView: f.diffuseAlbedoView || null,
    viewProj: f.viewProj, invViewProj: f.invViewProj, viewProjInv: f.invViewProj, cameraPos: f.cameraPos, colorView,
    pbrBuffers: f.pbrBuffers, frame: f,
  }, extra);
}
function wgpuLazyVisBufferTileShade(s: any, encoder: any, bundle: any, env: any, frame: any, vis: any): any {
  if (!vis || !wgpuLazyFlag(env?.visBuffer?.tileClassify)) return vis;
  const api = wgpuLazyGlobal("visbuffer_tile_api");
  const resources = frame?.visBufferTile || bundle?.visBufferTile || env?.visBuffer?.tileResources || {};
  const context = Object.assign(wgpuLazyCtx(s, encoder, env, frame, vis.outputView || vis.colorView || null), resources, { visBuffer: vis });
  if (typeof api?.shadeVisBufferTiles === "function") {
    try { vis.tileClassification = api.shadeVisBufferTiles(context); } catch (_error) {}
    return vis;
  }
  if (typeof api?.encodeVisBufferTileClassifiedPass !== "function") return vis;
  try {
    vis.tileClassification = api.encodeVisBufferTileClassifiedPass({
      device: s.device, encoder, sceneStructsWGSL: context.sceneStructsWGSL, label: context.label || "visbuffer",
      cacheOwner: s, registry: context.registry || s.visBufferTileRegistry,
      viewUniforms: context.viewUniforms, visTexture: context.visTexture || vis.visTexture,
      meshlets: context.meshlets, instancesMaterials: context.instancesMaterials,
      width: context.width, height: context.height, materialCount: context.materialCount, samples: vis.samples,
    });
  } catch (_error) {}
  return vis;
}
function wgpuLazyRadianceCascades(s: any, encoder: any, f: any, env: any, sourceView: any): any {
  const setting = wgpuLazyFlag(env?.radianceCascades) ? env.radianceCascades : env?.gi?.radianceCascades;
  if (!wgpuLazyFlag(env?.radianceCascades) && !wgpuLazyFlag(env?.gi?.radianceCascades)) {
    s._gosxRadianceCascadesController?.controller.dispose?.();
    s._gosxRadianceCascadesController = null;
    return null;
  }
  const api = wgpuLazyGlobal("radiance_cascades_api");
  const config = Object.assign({}, setting && typeof setting === "object" ? setting : {}, { enabled: true,
    width: setting?.width || f.scaledW || f.width, height: setting?.height || f.scaledH || f.height });
  config.cascadeCount ||= env.gi?.cascadeCount;
  // Ray intervals in pixels: the default four cascades reach an eighth of the width.
  config.baseProbeSpacing = setting?.baseProbeSpacing || Math.max(1, config.width / 64);
  const context = wgpuLazyCtx(s, encoder, env, f, sourceView, { config, sourceView });
  if (typeof api?.renderRadianceCascadesFrame === "function") {
    try { const result = api.renderRadianceCascadesFrame(context); return result?.outputView || result?.colorView || result || null; } catch (_error) { return null; }
  }
  if (!api?.createRadianceCascadesController || !sourceView || !encoder?.beginComputePass) return null;
  try {
    let cached = s._gosxRadianceCascadesController;
    // A changed setting or size changes the ray ranges, so it needs a new controller.
    const key = JSON.stringify([setting, config.width, config.height, config.cascadeCount]);
    if (cached && cached.key !== key) { cached.controller.dispose?.(); cached = s._gosxRadianceCascadesController = null; }
    if (!cached) {
      cached = { controller: api.createRadianceCascadesController(s.device, { config }), key };
      s._gosxRadianceCascadesController = cached;
    }
    if (!cached.controller.render(encoder, { sourceView })) return null;
    return cached.controller.outputView() || null;
  } catch (_error) { return null; }
}
function wgpuLazyFrameGraphTelemetry(s: any, f: any, env: any): void {
  if (!wgpuLazyFlag(env?.frameGraph)) return;
  const source = f?.frameGraph || f?.renderGraph || s?.telemetryState?.frameGraph;
  if (!source) return;
  const telemetry = source.telemetry || source;
  s._gosxFrameGraphTelemetry = telemetry;
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("gosx:scene3d:frame-graph", { detail: telemetry }));
  }
}
// The wake step. It runs before anything that reads its textures and its window:
// the ocean and the pools.
function wgpuLazyWaterWakes(s: any, encoder: any, bundle: any, time: number, deltaSeconds: number, camera: any): void {
  const env = bundle && bundle.environment, api = wgpuLazyGlobal("water_wakes_api");
  if (wgpuLazyFlag(env?.waterWakes)) api?.renderWaterWakesFrame?.({ owner: s, device: s.device, encoder, bundle, environment: env, camera, time, deltaSeconds });
  else if (s._gosxWaterWakesState) api?.disposeWaterWakes?.(s); // turned off
}
function wgpuLazyPreFrame(s: any, encoder: any, bundle: any, frame: any): any {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return null;
  wgpuLazyWarmIDB(s, env); wgpuLazyWorldOrigin(s, bundle, env, frame); wgpuLazySynth(s, encoder, bundle, env);
  if (s._gosxElioVFX && !wgpuLazyFlag(env.elioVFX)) { s._gosxElioVFX = false; wgpuLazyGlobal("elio_vfx_api")?.disposeDevice?.(s); } // turned off
  for (const [k, g, m] of [["studioIBL", "studio_ibl", "StudioIBL"], ["planarReflector", "planar_reflector", "PlanarReflector"], ["gpuDriven", "gpu_driven", "GPUDriven"], ["foliage", "foliage", "Foliage"]]) // simulations run before what reads them is drawn
    if (wgpuLazyFlag(env[k])) wgpuLazyGlobal(g + "_api")?.["render" + m + "Frame"]?.(wgpuLazyFeatureCtx(s, k, frame, wgpuLazyCtx(s, encoder, env, frame, null)));
    else if ((k === "studioIBL" && s._gosxStudioIBL) || (k === "planarReflector" && s._gosxPlanarReflector) || (k === "foliage" && s._gosxFoliageState) || (k === "gpuDriven" && s._gosxGPUDrivenState)) wgpuLazyGlobal(g + "_api")?.["dispose" + m]?.(s); // turned off
  const selena = wgpuLazyGlobal("selena_effect_api"); // Also frees what a setting switched off.
  if (selena?.beginSelenaFrame) selena.beginSelenaFrame(wgpuLazyCtx(s, encoder, env, frame, null));
  s._gosxSharedBVH = wgpuLazyGlobal("bvh_wgpu_api")?.frame?.(s, bundle)?.handle;
  const vis = wgpuLazyVisVSM(s, encoder, bundle, env, frame);
  return wgpuLazyVisBufferTileShade(s, encoder, bundle, env, frame, vis);
}
function wgpuLazyGISharedHiZ(s: any, f: any, radianceCascadeView: any): any {
  const postSSR = s.postProcessor?.ssrPost || f?.ssrPost;
  const info = postSSR?.hizInfo?.() || f?.ssrHiZInfo || null;
  const dims = info || postSSR;
  return {
    radianceCascadeView,
    sharedHiZView: info?.view || f?.sharedHiZView || dims?.hizView?.(),
    sharedHiZMipCount: info?.mipCount || f?.sharedHiZMipCount || dims?.hizMipCount?.(),
    sharedHiZWidth: info?.width || f?.sharedHiZWidth || dims?.hizDims?.()?.[0],
    sharedHiZHeight: info?.height || f?.sharedHiZHeight || dims?.hizDims?.()?.[1],
  };
}
function wgpuLazyElioVFX(s: any, encoder: any, f: any, env: any, hdr: any): void {
  const depth = f.samples <= 1 ? f.depthView : f.resolvedDepthView !== f.depthView ? f.resolvedDepthView : null;
  s._gosxElioVFX = true;
  wgpuLazyGlobal("elio_vfx_api")?.stepAndRenderVFX?.(wgpuLazyCtx(s, encoder, env, f, hdr, {
    config: env.elioVFX, dt: f.dt, time: f.time, targetFormat: f.targetFormat, sampleCount: 1,
    depthView: depth, depthAttachmentView: depth,
  }));
}
function wgpuLazyPostFrame(s: any, encoder: any, f: any): any {
  const env = f && f.bundle && f.bundle.environment;
  const hdr = f?.postTarget?.colorView;
  if (!s || !s.device || !env || !hdr) return null;
  const radianceCascadeView = wgpuLazyRadianceCascades(s, encoder, f, env, hdr);
  if (radianceCascadeView) f.radianceCascadeView = radianceCascadeView;
  let active = (radianceCascadeView && s._gosxRadianceCascadesController?.controller.composite?.(encoder, hdr)) || hdr;
  const step = (g: string, m: string, extra?: any) => {
    const r = wgpuLazyGlobal(g)?.[m]?.(wgpuLazyCtx(s, encoder, env, f, active, Object.assign({ radianceCascadeView }, extra)));
    if (r?.irradianceAtlasView && f.meta?.inspectBuffer?.view === "ddgi") f.irradianceView = r.irradianceAtlasView;
    if (r && r.rendered !== false) active = r.outputView || r.colorView || active;
    // A still scene draws once, so a feature that builds up over frames asks for the next one.
    if (r?.rendered && r.converged === false) s.canvas?.dispatchEvent?.(new CustomEvent("gosx:scene3d:resource-ready", { detail: "converging" }));
  };
  if ((wgpuLazyFlag(env.wboit) || f.bundle.wboit === true) && !s.postProcessor?.wboitPass) step("wboit_wgpu_api", "renderTransparentPass");
  if (wgpuLazyFlag(env.hairSSS) || (env.areaLights && env.areaLights.length)) step("hair_sss_wgpu_api", "renderHairSSSFrame", { config: env.hairSSS, areaLights: env.areaLights, areaShadows: f.areaShadows });
  if (wgpuLazyFlag(env.gi)) step("gi_wgpu_api", "renderGIFrame", Object.assign({ config: env.gi, bvh: s._gosxSharedBVH, probeSH: s.uniformState?._probeSH?.data }, wgpuLazyGISharedHiZ(s, f, radianceCascadeView)));
  if (wgpuLazyFlag(env.pathTracer)) step("pathtracer_wgpu_api", "renderPathTracerFrame", { config: env.pathTracer, bvh: s._gosxSharedBVH, probeSH: s.uniformState?._probeSH?.data, imageLight: wgpuLazyImageLight(s), radianceCascadeView, historyViewProj: f.historyViewProj });
  // Later passes draw into the scene target and check its texture identity, so copy a feature's own output back.
  if (active !== hdr) { s.postProcessor.copySceneColor(encoder, active, hdr); active = hdr; }
  if (wgpuLazyFlag(env.elioVFX)) wgpuLazyElioVFX(s, encoder, f, env, hdr);
  const opticsOutput = f.opticsOutputView ? wgpuLazyOpticsTonemap(s, encoder, f, active, f.opticsOutputView) : null;
  if (opticsOutput) active = opticsOutput;
  if (f.compositeTransparency && wgpuLazyFlag(env.selenaPostChain)) {
    const composited = f.compositeTransparency(hdr);
    if (composited !== hdr) s.postProcessor.copySceneColor(encoder, composited, hdr);
  }
  const filtered = wgpuLazyFlag(env.selenaEffect) || wgpuLazyFlag(env.selenaPostChain) ? wgpuLazyGlobal("selena_effect_api")?.renderSelenaFrame?.(wgpuLazyCtx(s, encoder, env, f, active))?.outputView : null;
  // The chain's image becomes the scene image that is tone mapped and shown.
  if (filtered && filtered !== active) s.postProcessor.copySceneColor(encoder, filtered, active);
  if (wgpuLazyFlag(env.frameGraph)) wgpuLazyGlobal("frame_graph_api")?.runAliasedFrame?.(wgpuLazyCtx(s, encoder, env, f, active));
  wgpuLazyFrameGraphTelemetry(s, f, env);
  return active;
}
function wgpuLazyCameraBeforeJitter(env: any, uniforms: any): any {
  if (!env || !(wgpuEnvUsesHDR(env) || wgpuLazyFlag(env.vsm))) return null;
  const viewProj: Float32Array = uniforms.scratchSelenaViewProjection;
  const data = uniforms._frameUniformF;
  return { viewProj, historyViewProj: wgpuLazyFlag(env.pathTracer) ? viewProj.slice() : null,
    cameraPos: [data[32], data[33], data[34]] };
}
function wgpuLazyCameraAfterJitter(camera: any): void {
  if (camera) camera.invViewProj = sceneAtmosphereInverse(camera.viewProj);
}
function wgpuLazyDispose(owner: any): void {
  if (!owner) return;
  const call = (sub: string, m: string, a: any) => { try { wgpuLazyGlobal(sub)?.[m]?.(a); } catch (_e) {} };
  for (const [s, m] of [["visbuffer_wgpu", ""], ["vsm_wgpu", ""], ["wboit_wgpu", ""], ["gi_wgpu", "GIResources"], ["pathtracer_wgpu", "PathTracerResources"], ["taau_wgpu", "TAAUResources"], ["hair_sss_wgpu", "HairSSSResources"], ["pipeline_idb_cache", ""], ["studio_ibl", "StudioIBL"], ["planar_reflector", "PlanarReflector"], ["selena_effect", "SelenaEffect"], ["gpu_driven", "GPUDriven"], ["foliage", "Foliage"], ["water_wakes", "WaterWakes"], ["elio_vfx", "Device"], ["elio_synth", "Device"]]) call(s + "_api", "dispose" + m, owner);
  call("bvh_wgpu_api", "dispose", owner);
  call("floating_origin_api", "rebaseFrame", { owner, dispose: true }); call("world_stream_api", "disposeOwner", owner);
  if (owner._gosxOpticsBridgeState) call("optics_tonemap_api", "disposeOpticsTonemap", owner);
  owner._gosxMirrorGroups = null;
  for (const f of ["_gosxRadianceCascadesController"]) {
    const c = owner[f]?.controller;
    try { (c?.dispose || c?.destroy)?.call(c); } catch (_e) {}
    owner[f] = null;
  }
  try { owner._gosxOpticsTonemapPipeline?.uniforms?.destroy?.(); } catch (_e) {}
  owner._gosxOpticsTonemapPipeline = null;
}
