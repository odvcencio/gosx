// Thin WebGPU frame hooks for opt-in Lazy passes.
function wgpuLazyFlag(val: any): boolean { return val === true || Boolean(val && typeof val === "object" && val.enabled === true); }
function wgpuLazyGlobal(name: string): any { return typeof window !== "undefined" ? (window as any)["__gosx_scene3d_" + name] : null; }
function wgpuLazyWarmIDB(s: any, env: any, manifest?: any[]): void {
  const setting = env.pipelineIDBCache;
  if (s._gosxLazyIDBWarmed || !wgpuLazyFlag(setting)) return;
  const api = wgpuLazyGlobal("pipeline_idb_cache_api");
  if (!api || typeof api.warmFromCache !== "function") return;
  s._gosxLazyIDBWarmed = true;
  const configured = setting && typeof setting === "object" ? setting : {};
  const descriptors = Array.isArray(manifest) ? manifest : Array.isArray(configured.manifest) ? configured.manifest : [];
  const cacheKey = typeof configured.cacheKey === "string" && configured.cacheKey.trim()
    ? configured.cacheKey
    : descriptors.length > 0 ? undefined : "gosx-scene3d-default";
  const needsKey = typeof api.prewarmKey === "function" && !cacheKey;
  const publish = (result: any) => {
    const telemetry = {
      key: result?.key || cacheKey || "gosx-scene3d-default",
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
    s._gosxPipelineIDBCacheTelemetry = { key: cacheKey || "gosx-scene3d-default", hit: false, miss: true, warmed: 0, backend: "error" };
  };
  try {
    if (needsKey) {
      Promise.resolve(api.prewarmKey(cacheKey, descriptors, configured.adapterTag))
        .then((key: string) => api.warmFromCache(s.device, key, { owner: s }))
        .then(publish)
        .catch(fail);
      return;
    }
    api.warmFromCache(s.device, cacheKey || "gosx-scene3d-default", { owner: s })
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
  wgpuLazyGlobal("elio_synth_api")?.ensureSynthesizedMaterials?.({ owner: s, device: s.device, encoder, bundle, environment: env, config: env.elioSynth });
}

function wgpuLazyVisVSM(s: any, encoder: any, bundle: any, env: any, frame: any): any {
  const wantVSM = wgpuLazyFlag(env.vsm), wantVis = wgpuLazyFlag(env.visBuffer);
  if (!wantVis && s.dagActive) {
    wgpuLazyGlobal("visbuffer_wgpu_api")?.releaseDAG?.(s);
    s.dagActive = false;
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
      });
      // Wait for an eligible light so the controller uses the renderer's depth24plus pools.
      if (Array.isArray(shadow?.vsmLights) && shadow.vsmLights.length === 0) {
        vsmBindings = vsmApi.getBindings?.(s);
      } else vsmApi.renderVSMFrame({
        ...base, ...shadow, options: shadow?.options || env.vsm,
        visiblePages: shadow?.bounds && ((lights: any, stats: any) => vsmApi.visiblePageRequests(base.invViewProj, shadow.bounds, lights, stats)),
      });
      vsmBindings = vsmApi.getBindings?.(s);
    }
  }
  if (!wantVis || frame.usePostProcessing === false) return null;
  s.dagActive = Boolean(env.visBuffer?.dagURL);
  const vb = wgpuLazyGlobal("visbuffer_wgpu_api")?.renderVisBufferFrame?.({ ...base, options: env.visBuffer, vsm: vsmBindings,
    onDAGReady: s.gpuRes?.textureCache?._gosxGeneration?.onResourceReady });
  return vb && vb.rendered !== false && (vb.outputView || vb.colorView) && vb.depthView ? vb : null;
}

function wgpuLazyCtx(s: any, encoder: any, env: any, f: any, colorView: any, extra?: any): any {
  return Object.assign({
    owner: s, device: s.device, encoder, bundle: f.bundle, environment: env, camera: f.cam,
    lights: f.bundle?.lights, width: f.scaledW || f.width, height: f.scaledH || f.height,
    depthView: f.resolvedDepthView || f.depthView, normalRoughnessView: f.normalRoughnessView, sssMaskView: f.sssMaskView, albedoView: f.diffuseAlbedoView || null,
    viewProj: f.viewProj, invViewProj: f.invViewProj, viewProjInv: f.invViewProj, cameraPos: f.cameraPos, colorView,
    hdrOutputView: f.hdrOutputView || f.outputView || f.postTarget?.colorView || colorView,
    outputView: f.outputView || f.postTarget?.colorView || colorView,
    pbrBuffers: f.pbrBuffers, frame: f,
  }, extra);
}
function wgpuLazySWRasterPreFrame(s: any, encoder: any, bundle: any, env: any, frame: any): any {
  const enabled = wgpuLazyFlag(env?.visBuffer?.hybridSW) || wgpuLazyFlag(env?.swRaster);
  if (!enabled) return null;
  const api = wgpuLazyGlobal("sw_raster_wgpu_api");
  const supplied = frame?.swRaster || bundle?.swRaster || env?.swRaster || env?.visBuffer?.hybridSW;
  const options = supplied?.options || supplied;
  const context = wgpuLazyCtx(s, encoder, env, frame, null, { config: env.swRaster, hybrid: env.visBuffer?.hybridSW, options });
  if (typeof api?.renderSWRasterFrame === "function") return api.renderSWRasterFrame(context);
  if (!api?.createSWRasterWGPUController || !options?.triangleBuffer || !options?.visBuffer || !options?.indirectArgsBuffer || !encoder?.beginComputePass) return null;
  try {
    const cached = s._gosxSWRasterController;
    const changed = !cached || cached.triangleBuffer !== options.triangleBuffer || cached.visBuffer !== options.visBuffer || cached.indirectArgsBuffer !== options.indirectArgsBuffer || cached.width !== options.width || cached.height !== options.height;
    const controller = changed ? api.createSWRasterWGPUController(s.device, options) : cached.controller;
    if (changed) s._gosxSWRasterController = { controller, triangleBuffer: options.triangleBuffer, visBuffer: options.visBuffer, indirectArgsBuffer: options.indirectArgsBuffer, width: options.width, height: options.height };
    controller.updateTriangleCount?.(options.triangleCount);
    const pass = encoder.beginComputePass({ label: "gosx-sw-raster" });
    controller.dispatch(pass, options.indirectArgsBuffer);
    pass.end();
    return { rendered: true, visBuffer: options.visBuffer, outputView: options.outputView || null };
  } catch (_error) { return null; }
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
      width: context.width, height: context.height, materialCount: context.materialCount,
    });
  } catch (_error) {}
  return vis;
}
function wgpuLazyRadianceCascades(s: any, encoder: any, f: any, env: any, sourceView: any): any {
  const setting = wgpuLazyFlag(env?.radianceCascades) ? env.radianceCascades : env?.gi?.radianceCascades;
  if (!wgpuLazyFlag(env?.radianceCascades) && !wgpuLazyFlag(env?.gi?.radianceCascades)) return null;
  const api = wgpuLazyGlobal("radiance_cascades_api");
  const config = Object.assign({}, setting && typeof setting === "object" ? setting : {}, { enabled: true,
    width: setting?.width || f.scaledW || f.width, height: setting?.height || f.scaledH || f.height });
  const context = wgpuLazyCtx(s, encoder, env, f, sourceView, { config, sourceView });
  if (typeof api?.renderRadianceCascadesFrame === "function") {
    try { const result = api.renderRadianceCascadesFrame(context); return result?.outputView || result?.colorView || result || null; } catch (_error) { return null; }
  }
  if (!api?.createRadianceCascadesController || !sourceView || !encoder?.beginComputePass) return null;
  try {
    let cached = s._gosxRadianceCascadesController;
    if (!cached) {
      cached = { controller: api.createRadianceCascadesController(s.device, { config }), width: config.width, height: config.height };
      s._gosxRadianceCascadesController = cached;
    } else if (cached.width !== config.width || cached.height !== config.height) {
      cached.controller.resize(config.width, config.height);
      cached.width = config.width; cached.height = config.height;
    }
    if (!cached.controller.render(encoder, { sourceView })) return null;
    return cached.controller.outputView() || null;
  } catch (_error) { return null; }
}
function wgpuLazyOpticsPipeline(s: any, api: any, config: any, format: string): any {
  const mapper = config.mapper === "pbr-neutral" ? "pbr-neutral" : "agx";
  const gamut = config.gamut === "srgb" ? "srgb" : "display-p3";
  const key = mapper + ":" + gamut + ":" + format;
  if (s._gosxOpticsTonemapPipeline?.key === key) return s._gosxOpticsTonemapPipeline;
  try { s._gosxOpticsTonemapPipeline?.uniforms?.destroy?.(); } catch (_error) {}
  const device = s.device;
  const fragment = device.createShaderModule({ label: "gosx-optics-tonemap", code: api.createOpticsTonemapWGSL({ mapper, gamut }) });
  const vertex = device.createShaderModule({ label: "gosx-optics-fullscreen", code: "struct VertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f }; @vertex fn vertexMain(@builtin(vertex_index) i: u32) -> VertexOut { var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); var uv = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0)); var out: VertexOut; out.position = vec4f(p[i], 0.0, 1.0); out.uv = uv[i]; return out; }" });
  const pipeline = device.createRenderPipeline({ layout: "auto", vertex: { module: vertex, entryPoint: "vertexMain" },
    fragment: { module: fragment, entryPoint: "fragmentMain", targets: [{ format }] }, primitive: { topology: "triangle-list" } });
  const result = { key, pipeline, sampler: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
    uniforms: device.createBuffer({ size: 32, usage: 64 | 8 }) };
  s._gosxOpticsTonemapPipeline = result;
  return result;
}
function wgpuLazyOpticsTonemap(s: any, encoder: any, f: any, sourceView: any, outputView: any): any {
  const env = f?.bundle?.environment;
  const setting = env?.optics;
  const toneMapping = env?.toneMapping;
  if (!wgpuLazyFlag(setting) && toneMapping !== "agx" && toneMapping !== "pbr-neutral") return null;
  const api = wgpuLazyGlobal("optics_tonemap_api");
  const config = Object.assign({}, setting && typeof setting === "object" ? setting : {}, {
    mapper: toneMapping === "pbr-neutral" ? "pbr-neutral" : toneMapping === "agx" ? "agx" : setting?.mapper,
  });
  const context = wgpuLazyCtx(s, encoder, env, f, sourceView, { config, sourceView, outputView });
  if (typeof api?.renderOpticsTonemapFrame === "function") {
    try { const result = api.renderOpticsTonemapFrame(context); return result?.outputView || result?.colorView || result || null; } catch (_error) { return null; }
  }
  if (!api?.createOpticsTonemapWGSL || !api?.opticsTonemapParams || !sourceView || !outputView || sourceView === outputView || !encoder?.beginRenderPass) return null;
  try {
    const format = f.opticsTargetFormat || f.canvasFormat || f.targetFormat;
    const cached = wgpuLazyOpticsPipeline(s, api, config, format);
    const params = api.opticsTonemapParams(config);
    s.device.queue.writeBuffer(cached.uniforms, 0, params);
    let group = cached.sourceView === sourceView ? cached.bindGroup : null;
    if (!group) {
      group = s.device.createBindGroup({ layout: cached.pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: sourceView }, { binding: 1, resource: cached.sampler }, { binding: 2, resource: { buffer: cached.uniforms } },
      ] });
      cached.sourceView = sourceView; cached.bindGroup = group;
    }
    const pass = encoder.beginRenderPass({ label: "gosx-optics-tonemap", colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(cached.pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
    return outputView;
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
function wgpuLazyPreFrame(s: any, encoder: any, bundle: any, frame: any): any {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return null;
  wgpuLazyWarmIDB(s, env, frame?.pipelineManifest || bundle?.pipelineWarmupManifest || env?.pipelineIDBCache?.manifest || s._gosxPipelineManifestForWarmup); wgpuLazyWorldOrigin(s, bundle, env, frame); wgpuLazySynth(s, encoder, bundle, env);
  wgpuLazySWRasterPreFrame(s, encoder, bundle, env, frame); if (wgpuLazyFlag(env.studioIBL)) wgpuLazyGlobal("studio_ibl_api")?.renderStudioIBLFrame?.(wgpuLazyCtx(s, encoder, env, frame, null)); if (wgpuLazyFlag(env.planarReflector)) wgpuLazyGlobal("planar_reflector_api")?.renderPlanarReflectorFrame?.(wgpuLazyCtx(s, encoder, env, frame, null)); if (wgpuLazyFlag(env.gpuDriven)) wgpuLazyGlobal("gpu_driven_api")?.renderGPUDrivenFrame?.(wgpuLazyCtx(s, encoder, env, frame, null));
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
function wgpuLazyElioVFX(s: any, encoder: any, f: any, env: any, hdr: any, active: any): void {
  if (active !== hdr) s.postProcessor.copySceneColor(encoder, active, hdr);
  const depth = f.samples <= 1 ? f.depthView : f.resolvedDepthView !== f.depthView ? f.resolvedDepthView : null;
  wgpuLazyGlobal("elio_vfx_api")?.stepAndRenderVFX?.(wgpuLazyCtx(s, encoder, env, f, hdr, {
    config: env.elioVFX, dt: f.dt, time: f.time, targetFormat: f.targetFormat, sampleCount: 1,
    depthView: depth, depthAttachmentView: depth,
  }));
}
function wgpuLazyPostFrame(s: any, encoder: any, f: any): any {
  const env = f && f.bundle && f.bundle.environment;
  const hdr = f?.postTarget?.colorView;
  if (!s || !s.device || !env || !hdr) return null;
  let active = hdr;
  const radianceCascadeView = wgpuLazyRadianceCascades(s, encoder, f, env, active);
  if (radianceCascadeView) f.radianceCascadeView = radianceCascadeView;
  const step = (g: string, m: string, extra?: any) => {
    const r = wgpuLazyGlobal(g)?.[m]?.(wgpuLazyCtx(s, encoder, env, f, active, Object.assign({ radianceCascadeView }, extra)));
    if (r?.irradianceAtlasView && f.meta?.inspectBuffer?.view === "ddgi") f.irradianceView = r.irradianceAtlasView;
    if (r && r.rendered !== false && (r.outputView || r.colorView)) active = r.outputView || r.colorView;
  };
  if ((wgpuLazyFlag(env.wboit) || f.bundle.wboit === true) && !s.postProcessor?.wboitPass) step("wboit_wgpu_api", "renderTransparentPass");
  if (wgpuLazyFlag(env.hairSSS) || (env.areaLights && env.areaLights.length)) step("hair_sss_wgpu_api", "renderHairSSSFrame", { config: env.hairSSS, areaLights: env.areaLights });
  if (wgpuLazyFlag(env.gi)) step("gi_wgpu_api", "renderGIFrame", Object.assign({ config: env.gi }, wgpuLazyGISharedHiZ(s, f, radianceCascadeView)));
  if (wgpuLazyFlag(env.pathTracer)) step("pathtracer_wgpu_api", "renderPathTracerFrame", { config: env.pathTracer, radianceCascadeView, historyViewProj: f.historyViewProj });
  const elioVFX = wgpuLazyFlag(env.elioVFX);
  if (elioVFX) wgpuLazyElioVFX(s, encoder, f, env, hdr, active);
  const opticsOutput = f.opticsOutputView ? wgpuLazyOpticsTonemap(s, encoder, f, active, f.opticsOutputView) : null;
  if (opticsOutput) active = opticsOutput;
  if (wgpuLazyFlag(env.selenaEffect) || wgpuLazyFlag(env.selenaPostChain)) wgpuLazyGlobal("selena_effect_api")?.renderSelenaFrame?.(wgpuLazyCtx(s, encoder, env, f, active)); if (wgpuLazyFlag(env.frameGraph)) wgpuLazyGlobal("frame_graph_api")?.runAliasedFrame?.(wgpuLazyCtx(s, encoder, env, f, active)); if (wgpuLazyFlag(env.foliage)) wgpuLazyGlobal("foliage_api")?.renderFoliageFrame?.(wgpuLazyCtx(s, encoder, env, f, active)); if (wgpuLazyFlag(env.waterWakes)) wgpuLazyGlobal("water_wakes_api")?.renderWaterWakesFrame?.(wgpuLazyCtx(s, encoder, env, f, active)); wgpuLazyFrameGraphTelemetry(s, f, env);
  return elioVFX ? (opticsOutput || hdr) : active;
}
function wgpuLazyTAAUFrame(s: any, encoder: any, f: any, colorView: any, velocityView: any): any {
  const env = f?.bundle?.environment;
  if (!wgpuLazyFlag(env?.taau)) return null;
  const api = wgpuLazyGlobal("taau_wgpu_api");
  if (!api || typeof api.renderTAAUFrame !== "function") return null;
  try {
    return api.renderTAAUFrame(wgpuLazyCtx(s, encoder, env, f, colorView, {
      config: env.taau, renderWidth: f.scaledW || f.width, renderHeight: f.scaledH || f.height,
      outputWidth: f.width, outputHeight: f.height, velocityView, applyJitter: false,
    }));
  } catch (_err) { return null; }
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
  for (const s of ["visbuffer", "vsm", "wboit"]) call(s + "_wgpu_api", "dispose", owner);
  for (const [s, m] of [["gi", "GI"], ["pathtracer", "PathTracer"]]) call(s + "_wgpu_api", "dispose" + m + "Resources", owner);
  call("taau_wgpu_api", "disposeTAAUResources", owner); call("hair_sss_wgpu_api", "disposeHairSSSResources", owner);
  call("pipeline_idb_cache_api", "dispose", owner); call("studio_ibl_api", "disposeStudioIBL", owner); call("planar_reflector_api", "disposePlanarReflector", owner); call("selena_effect_api", "disposeSelenaEffect", owner); call("gpu_driven_api", "disposeGPUDriven", owner); call("foliage_api", "disposeFoliage", owner); call("water_wakes_api", "disposeWaterWakes", owner);
  for (const [s, m] of [["elio_vfx_api", "disposeDevice"], ["elio_synth_api", "disposeDevice"]]) call(s, m, owner);
  call("floating_origin_api", "rebaseFrame", { owner, dispose: true }); call("world_stream_api", "disposeOwner", owner);
  for (const f of ["_gosxSWRasterController", "_gosxRadianceCascadesController"]) {
    const c = owner[f]?.controller;
    try { (f === "_gosxSWRasterController" ? c?.destroy || c?.dispose : c?.dispose || c?.destroy)?.call(c); } catch (_e) {}
    owner[f] = null;
  }
  try { owner._gosxOpticsTonemapPipeline?.uniforms?.destroy?.(); } catch (_e) {}
  owner._gosxOpticsTonemapPipeline = null;
}
