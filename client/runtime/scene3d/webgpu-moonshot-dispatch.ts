// Thin WebGPU frame hooks for opt-in Moonshot passes.
function wgpuMoonshotFlag(val: any): boolean { return val === true || Boolean(val && typeof val === "object" && val.enabled === true); }
function wgpuMoonshotGlobal(name: string): any { return typeof window !== "undefined" ? (window as any)["__gosx_scene3d_" + name] : null; }
function wgpuMoonshotWarmIDB(s: any, env: any): void {
  if (s._gosxMoonshotIDBWarmed || !wgpuMoonshotFlag(env.pipelineIDBCache)) return;
  const api = wgpuMoonshotGlobal("pipeline_idb_cache_api");
  if (!api || typeof api.warmFromCache !== "function") return;
  s._gosxMoonshotIDBWarmed = true;
  const key = (typeof env.pipelineIDBCache === "object" && env.pipelineIDBCache.cacheKey) || "gosx-scene3d-default";
  try { const res = api.warmFromCache(s.device, key); if (res && typeof res.catch === "function") res.catch(function(): null { return null; }); } catch (_err) {}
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

function wgpuMoonshotVisVSM(s: any, encoder: any, bundle: any, env: any, frame: any): void {
  const wantVSM = wgpuMoonshotFlag(env.vsm), wantVis = wgpuMoonshotFlag(env.visBuffer);
  if (!wantVSM && !wantVis) return;
  const base = { device: s.device, encoder, bundle, lights: bundle.lights, camera: frame && frame.cam, width: frame && frame.width, height: frame && frame.height };
  let vsmBindings: any = null;
  if (wantVSM) {
    const vsmApi = wgpuMoonshotGlobal("vsm_wgpu_api");
    if (vsmApi && vsmApi.renderVSMFrame) {
      vsmApi.renderVSMFrame(Object.assign({ options: env.vsm }, base));
      vsmBindings = vsmApi.getBindings ? vsmApi.getBindings(s.device) : null;
    }
  }
  s._moonshotVisColor = null;
  if (wantVis) {
    const vbApi = wgpuMoonshotGlobal("visbuffer_wgpu_api");
    const vb = vbApi && vbApi.renderVisBufferFrame ? vbApi.renderVisBufferFrame(Object.assign({ owner: s, environment: env, vsm: vsmBindings }, base)) : null;
    if (vb && vb.rendered !== false && (vb.outputView || vb.colorView)) s._moonshotVisColor = vb.outputView || vb.colorView;
  }
}

function wgpuMoonshotCtx(s: any, encoder: any, env: any, f: any, colorView: any, extra?: any): any {
  return Object.assign({
    owner: s, device: s.device, encoder, bundle: f.bundle, environment: env, camera: f.cam,
    lights: f.bundle?.lights, width: f.scaledW || f.width, height: f.scaledH || f.height,
    depthView: f.resolvedDepthView || f.depthView, normalRoughnessView: f.normalRoughnessView, viewProj: f.viewProj, colorView,
  }, extra);
}
function wgpuMoonshotPreFrame(s: any, encoder: any, bundle: any, frame: any): void {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return;
  wgpuMoonshotWarmIDB(s, env); wgpuMoonshotWorldOrigin(s, bundle, env, frame); wgpuMoonshotSynth(s, encoder, bundle, env); wgpuMoonshotVisVSM(s, encoder, bundle, env, frame);
}
function wgpuMoonshotPostFrame(s: any, encoder: any, f: any): any {
  const env = f && f.bundle && f.bundle.environment;
  if (!s || !s.device || !env) return null;
  const hdr = f.postTarget && f.postTarget.colorView;
  let active = s._moonshotVisColor || hdr;
  s._moonshotVisColor = null;
  const step = (g: string, m: string, extra?: any) => {
    const r = wgpuMoonshotGlobal(g)?.[m]?.(wgpuMoonshotCtx(s, encoder, env, f, active, extra));
    if (r && r.rendered !== false && (r.outputView || r.colorView)) active = r.outputView || r.colorView;
  };
  if ((wgpuMoonshotFlag(env.wboit) || f.bundle.wboit === true) && !s.postProcessor?.wboitPass) step("wboit_wgpu_api", "renderTransparentPass");
  if (wgpuMoonshotFlag(env.hairSSS) || (env.areaLights && env.areaLights.length)) step("hair_sss_wgpu_api", "renderHairSSSFrame", { config: env.hairSSS, areaLights: env.areaLights });
  if (wgpuMoonshotFlag(env.gi)) step("gi_wgpu_api", "renderGIFrame", { config: env.gi, invViewProj: f.invViewProj });
  if (wgpuMoonshotFlag(env.pathTracer)) step("pathtracer_wgpu_api", "renderPathTracerFrame", { config: env.pathTracer });
  if (wgpuMoonshotFlag(env.elioVFX)) wgpuMoonshotGlobal("elio_vfx_api")?.stepAndRenderVFX?.(wgpuMoonshotCtx(s, encoder, env, f, active, { config: env.elioVFX, dt: f.dt, time: f.time, targetFormat: f.targetFormat || (s.pipeState && s.pipeState.targetFormat) || "rgba16float", sampleCount: 1 }));
  return active !== hdr ? active : null;
}

function wgpuMoonshotDispose(device: any, owner: any): void {
  if (!device && !owner) return;
  const call = (sub: string, m: string, a: any) => { try { wgpuMoonshotGlobal(sub)?.[m]?.(a); } catch (_e) {} };
  for (const s of ["visbuffer", "vsm", "wboit"]) call(s + "_wgpu_api", "dispose", device);
  for (const [s, m] of [["gi", "GI"], ["pathtracer", "PathTracer"]]) call(s + "_wgpu_api", "dispose" + m + "Resources", device);
  call("taau_wgpu_api", "disposeTAAUResources", owner || device);
  call("hair_sss_wgpu_api", "disposeHairSSSResources", device);
  for (const [s, m] of [["elio_vfx_api", "disposeDevice"], ["elio_synth_api", "disposeDevice"]]) call(s, m, owner || device);
  call("floating_origin_api", "rebaseFrame", { owner, dispose: true });
  call("world_stream_api", "disposeOwner", owner || device);
}
