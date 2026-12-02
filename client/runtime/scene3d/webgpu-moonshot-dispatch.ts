// Thin WebGPU frame hooks for opt-in Moonshot passes.
function wgpuMoonshotFlag(val: any): boolean { return val === true || Boolean(val && typeof val === "object" && val.enabled === true); }
function wgpuMoonshotGlobal(name: string): any { return typeof window !== "undefined" ? (window as any)["__gosx_scene3d_" + name] : null; }
function wgpuMoonshotWarmIDB(s: any, env: any): void {
  if (s._gosxMoonshotIDBWarmed || !wgpuMoonshotFlag(env.pipelineIDBCache)) return;
  const api = wgpuMoonshotGlobal("pipeline_idb_cache_api");
  if (!api || typeof api.warmFromCache !== "function") return;
  s._gosxMoonshotIDBWarmed = true;
  const key = (typeof env.pipelineIDBCache === "object" && env.pipelineIDBCache.cacheKey) || "gosx-scene3d-default";
  try { api.warmFromCache(s.device, key, { owner: s })?.catch?.((): null => null); } catch (_err) {}
}
function wgpuMoonshotWorldOrigin(s: any, bundle: any, env: any, frame: any): void {
  if (!wgpuMoonshotFlag(env.floatingOrigin) && !wgpuMoonshotFlag(env.worldStream)) return;
  const foApi = wgpuMoonshotGlobal("floating_origin_api"), wsApi = wgpuMoonshotGlobal("world_stream_api");
  const ctx = { owner: s, config: env.floatingOrigin, floatingOrigin: env.floatingOrigin, worldStream: env.worldStream, bundle: bundle, camera: frame?.cam, dt: frame?.dt };
  (foApi?.rebaseFrame ? foApi : wsApi)?.rebaseFrame?.(ctx);
}
function wgpuMoonshotSynth(s: any, encoder: any, bundle: any, env: any): void {
  if (!wgpuMoonshotFlag(env.elioSynth)) return;
  wgpuMoonshotGlobal("elio_synth_api")?.ensureSynthesizedMaterials?.({ owner: s, device: s.device, encoder, bundle, environment: env, config: env.elioSynth });
}

function wgpuMoonshotVisVSM(s: any, encoder: any, bundle: any, env: any, frame: any): any {
  const wantVSM = wgpuMoonshotFlag(env.vsm), wantVis = wgpuMoonshotFlag(env.visBuffer);
  if (!wantVSM && !wantVis) return null;
  const base = wgpuMoonshotCtx(s, encoder, env, frame, null, { bundle, lights: bundle.lights });
  let vsmBindings: any = null;
  if (wantVSM) {
    const vsmApi = wgpuMoonshotGlobal("vsm_wgpu_api");
    if (vsmApi && vsmApi.renderVSMFrame) {
      const shadow = vsmApi.rendererFrameInputs(base, frame.pbrBuffers, {
        computeBounds: webGPUShadowComputeBounds, castsShadow: wgpuShadowCaster, fitLight: sceneShadowLightSpaceMatrix,
        depthMatrix: sceneWebGPUShadowDepthMatrix, drawCasters: wgpuDrawShadowCasters,
      });
      vsmApi.renderVSMFrame({
        ...base, ...shadow, options: shadow?.options || env.vsm,
        visiblePages: shadow?.bounds && ((lights: any, stats: any) => vsmApi.visiblePageRequests(base.invViewProj, shadow.bounds, lights, stats)),
      });
      vsmBindings = vsmApi.getBindings?.(s);
    }
  }
  if (!wantVis || frame.usePostProcessing === false) return null;
  const vb = wgpuMoonshotGlobal("visbuffer_wgpu_api")?.renderVisBufferFrame?.({ ...base, options: env.visBuffer, vsm: vsmBindings });
  return vb && vb.rendered !== false && (vb.outputView || vb.colorView) && vb.depthView ? vb : null;
}

function wgpuMoonshotCtx(s: any, encoder: any, env: any, f: any, colorView: any, extra?: any): any {
  return Object.assign({
    owner: s, device: s.device, encoder, bundle: f.bundle, environment: env, camera: f.cam,
    lights: f.bundle?.lights, width: f.scaledW || f.width, height: f.scaledH || f.height,
    depthView: f.resolvedDepthView || f.depthView, normalRoughnessView: f.normalRoughnessView, sssMaskView: f.sssMaskView,
    viewProj: f.viewProj, invViewProj: f.invViewProj, viewProjInv: f.invViewProj, cameraPos: f.cameraPos, colorView,
  }, extra);
}
function wgpuMoonshotPreFrame(s: any, encoder: any, bundle: any, frame: any): any {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return null;
  wgpuMoonshotWarmIDB(s, env); wgpuMoonshotWorldOrigin(s, bundle, env, frame); wgpuMoonshotSynth(s, encoder, bundle, env);
  return wgpuMoonshotVisVSM(s, encoder, bundle, env, frame);
}
function wgpuMoonshotPostFrame(s: any, encoder: any, f: any): any {
  const env = f && f.bundle && f.bundle.environment;
  const hdr = f?.postTarget?.colorView;
  if (!s || !s.device || !env || !hdr) return null;
  let active = hdr;
  const step = (g: string, m: string, extra?: any) => {
    const r = wgpuMoonshotGlobal(g)?.[m]?.(wgpuMoonshotCtx(s, encoder, env, f, active, extra));
    if (r && r.rendered !== false && (r.outputView || r.colorView)) active = r.outputView || r.colorView;
  };
  if ((wgpuMoonshotFlag(env.wboit) || f.bundle.wboit === true) && !s.postProcessor?.wboitPass) step("wboit_wgpu_api", "renderTransparentPass");
  if (wgpuMoonshotFlag(env.hairSSS) || (env.areaLights && env.areaLights.length)) step("hair_sss_wgpu_api", "renderHairSSSFrame", { config: env.hairSSS, areaLights: env.areaLights });
  if (wgpuMoonshotFlag(env.gi)) step("gi_wgpu_api", "renderGIFrame", { config: env.gi });
  if (wgpuMoonshotFlag(env.pathTracer)) step("pathtracer_wgpu_api", "renderPathTracerFrame", { config: env.pathTracer, historyViewProj: f.historyViewProj });
  // Producers may own storage-only views or progressive history. All
  // subsequent raster writes happen on the renderer's HDR attachment.
  if (active !== hdr) s.postProcessor.copySceneColor(encoder, active, hdr);
  if (wgpuMoonshotFlag(env.elioVFX)) {
    const depth = f.samples <= 1 ? f.depthView : f.resolvedDepthView !== f.depthView ? f.resolvedDepthView : null;
    wgpuMoonshotGlobal("elio_vfx_api")?.stepAndRenderVFX?.(wgpuMoonshotCtx(s, encoder, env, f, hdr, {
      config: env.elioVFX, dt: f.dt, time: f.time, targetFormat: f.targetFormat, sampleCount: 1,
      depthView: depth, depthAttachmentView: depth,
    }));
  }
  return hdr;
}

function wgpuMoonshotCameraBeforeJitter(env: any, uniforms: any): any {
  if (!env || !(wgpuEnvUsesHDR(env) || wgpuMoonshotFlag(env.vsm))) return null;
  const viewProj: Float32Array = uniforms.scratchSelenaViewProjection;
  const data = uniforms._frameUniformF;
  return { viewProj, historyViewProj: wgpuMoonshotFlag(env.pathTracer) ? viewProj.slice() : null,
    cameraPos: [data[32], data[33], data[34]] };
}

function wgpuMoonshotCameraAfterJitter(camera: any): void {
  if (camera) camera.invViewProj = sceneAtmosphereInverse(camera.viewProj);
}

function wgpuMoonshotDispose(owner: any): void {
  if (!owner) return;
  const call = (sub: string, m: string, a: any) => { try { wgpuMoonshotGlobal(sub)?.[m]?.(a); } catch (_e) {} };
  for (const s of ["visbuffer", "vsm", "wboit"]) call(s + "_wgpu_api", "dispose", owner);
  for (const [s, m] of [["gi", "GI"], ["pathtracer", "PathTracer"]]) call(s + "_wgpu_api", "dispose" + m + "Resources", owner);
  call("taau_wgpu_api", "disposeTAAUResources", owner);
  call("hair_sss_wgpu_api", "disposeHairSSSResources", owner);
  call("pipeline_idb_cache_api", "dispose", owner);
  for (const [s, m] of [["elio_vfx_api", "disposeDevice"], ["elio_synth_api", "disposeDevice"]]) call(s, m, owner);
  call("floating_origin_api", "rebaseFrame", { owner, dispose: true });
  call("world_stream_api", "disposeOwner", owner);
}
