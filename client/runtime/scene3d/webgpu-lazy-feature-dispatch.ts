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
  }, extra);
}
function wgpuLazyPreFrame(s: any, encoder: any, bundle: any, frame: any): any {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return null;
  wgpuLazyWarmIDB(s, env, frame?.pipelineManifest || bundle?.pipelineWarmupManifest || env?.pipelineIDBCache?.manifest || s._gosxPipelineManifestForWarmup); wgpuLazyWorldOrigin(s, bundle, env, frame); wgpuLazySynth(s, encoder, bundle, env);
  return wgpuLazyVisVSM(s, encoder, bundle, env, frame);
}
function wgpuLazyPostFrame(s: any, encoder: any, f: any): any {
  const env = f && f.bundle && f.bundle.environment;
  const hdr = f?.postTarget?.colorView;
  if (!s || !s.device || !env || !hdr) return null;
  let active = hdr;
  const step = (g: string, m: string, extra?: any) => {
    const r = wgpuLazyGlobal(g)?.[m]?.(wgpuLazyCtx(s, encoder, env, f, active, extra));
    if (r?.irradianceAtlasView && f.meta?.inspectBuffer?.view === "ddgi") f.irradianceView = r.irradianceAtlasView;
    if (r && r.rendered !== false && (r.outputView || r.colorView)) active = r.outputView || r.colorView;
  };
  if ((wgpuLazyFlag(env.wboit) || f.bundle.wboit === true) && !s.postProcessor?.wboitPass) step("wboit_wgpu_api", "renderTransparentPass");
  if (wgpuLazyFlag(env.hairSSS) || (env.areaLights && env.areaLights.length)) step("hair_sss_wgpu_api", "renderHairSSSFrame", { config: env.hairSSS, areaLights: env.areaLights });
  if (wgpuLazyFlag(env.gi)) {
    const postSSR = s.postProcessor?.ssrPost || f?.ssrPost;
    const info = postSSR?.hizInfo?.() || f?.ssrHiZInfo || null;
    const dims = info || postSSR;
    const mipCount = info?.mipCount || f?.sharedHiZMipCount || dims?.hizMipCount?.();
    const width = info?.width || f?.sharedHiZWidth || dims?.hizDims?.()?.[0];
    const height = info?.height || f?.sharedHiZHeight || dims?.hizDims?.()?.[1];
    step("gi_wgpu_api", "renderGIFrame", { config: env.gi, sharedHiZView: info?.view || f?.sharedHiZView || dims?.hizView?.(),
      sharedHiZMipCount: mipCount, sharedHiZWidth: width, sharedHiZHeight: height });
  }
  if (wgpuLazyFlag(env.pathTracer)) step("pathtracer_wgpu_api", "renderPathTracerFrame", { config: env.pathTracer, historyViewProj: f.historyViewProj });
  const elioVFX = wgpuLazyFlag(env.elioVFX);
  // Producers may own storage-only views or progressive history. Copy back
  // only when the VFX pass needs the renderer's HDR attachment as its input.
  if (active !== hdr && elioVFX) s.postProcessor.copySceneColor(encoder, active, hdr);
  if (elioVFX) {
    const depth = f.samples <= 1 ? f.depthView : f.resolvedDepthView !== f.depthView ? f.resolvedDepthView : null;
    wgpuLazyGlobal("elio_vfx_api")?.stepAndRenderVFX?.(wgpuLazyCtx(s, encoder, env, f, hdr, {
      config: env.elioVFX, dt: f.dt, time: f.time, targetFormat: f.targetFormat, sampleCount: 1,
      depthView: depth, depthAttachmentView: depth,
    }));
  }
  return elioVFX ? hdr : active;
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
  call("taau_wgpu_api", "disposeTAAUResources", owner);
  call("hair_sss_wgpu_api", "disposeHairSSSResources", owner);
  call("pipeline_idb_cache_api", "dispose", owner);
  for (const [s, m] of [["elio_vfx_api", "disposeDevice"], ["elio_synth_api", "disposeDevice"]]) call(s, m, owner);
  call("floating_origin_api", "rebaseFrame", { owner, dispose: true });
  call("world_stream_api", "disposeOwner", owner);
}
