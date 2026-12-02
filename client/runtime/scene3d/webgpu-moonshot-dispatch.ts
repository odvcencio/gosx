// Thin WebGPU frame hooks for opt-in Moonshot passes.
// Default scenes fast-exit immediately on `!bundle.environment` with zero allocations.

function wgpuMoonshotFlag(val: any): boolean {
  return val === true || Boolean(val && typeof val === "object" && val.enabled === true);
}

function wgpuMoonshotGlobal(name: string): any {
  return typeof window !== "undefined" ? (window as any)[name] : null;
}

function wgpuMoonshotWarmIDB(s: any, env: any): void {
  if (s._gosxMoonshotIDBWarmed || !wgpuMoonshotFlag(env.pipelineIDBCache)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_pipeline_idb_cache_api");
  if (!api || typeof api.warmFromCache !== "function") return;
  s._gosxMoonshotIDBWarmed = true;
  const key = (typeof env.pipelineIDBCache === "object" && env.pipelineIDBCache.cacheKey) || "gosx-scene3d-default";
  try {
    const res = api.warmFromCache(s.device, key);
    if (res && typeof res.catch === "function") res.catch(function(): null { return null; });
  } catch (_err) {}
}

function wgpuMoonshotWorldOrigin(s: any, bundle: any, env: any, frame: any): void {
  if (!wgpuMoonshotFlag(env.floatingOrigin) && !wgpuMoonshotFlag(env.worldStream)) return;
  const foApi = wgpuMoonshotGlobal("__gosx_scene3d_floating_origin_api");
  const wsApi = wgpuMoonshotGlobal("__gosx_scene3d_world_stream_api");
  const ctx = {
    owner: s,
    config: env.floatingOrigin,
    floatingOrigin: env.floatingOrigin,
    worldStream: env.worldStream,
    bundle: bundle,
    camera: frame && frame.cam,
    dt: frame && frame.dt,
  };
  if (foApi && typeof foApi.rebaseFrame === "function") foApi.rebaseFrame(ctx);
  else if (wsApi && typeof wsApi.rebaseFrame === "function") wsApi.rebaseFrame(ctx);
}

function wgpuMoonshotSynth(s: any, encoder: any, bundle: any, env: any): void {
  if (!wgpuMoonshotFlag(env.elioSynth)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_elio_synth_api");
  if (api && typeof api.ensureSynthesizedMaterials === "function") {
    api.ensureSynthesizedMaterials({ owner: s, device: s.device, encoder: encoder, bundle: bundle, environment: env, config: env.elioSynth });
  }
}

function wgpuMoonshotVisVSM(s: any, encoder: any, bundle: any, env: any, frame: any): void {
  const wantVSM = wgpuMoonshotFlag(env.vsm);
  const wantVis = wgpuMoonshotFlag(env.visBuffer);
  if (!wantVSM && !wantVis) return;
  let vsmBindings: any = null;
  if (wantVSM) {
    const vsmApi = wgpuMoonshotGlobal("__gosx_scene3d_vsm_wgpu_api");
    if (vsmApi && typeof vsmApi.renderVSMFrame === "function") {
      vsmApi.renderVSMFrame({ device: s.device, encoder: encoder, bundle: bundle, lights: bundle.lights, camera: frame && frame.cam, width: frame && frame.width, height: frame && frame.height, options: env.vsm });
      vsmBindings = typeof vsmApi.getBindings === "function" ? vsmApi.getBindings(s.device) : null;
    }
  }
  if (wantVis) {
    const vbApi = wgpuMoonshotGlobal("__gosx_scene3d_visbuffer_wgpu_api");
    if (vbApi && typeof vbApi.renderVisBufferFrame === "function") {
      vbApi.renderVisBufferFrame({ device: s.device, encoder: encoder, bundle: bundle, environment: env, camera: frame && frame.cam, lights: bundle.lights, width: frame && frame.width, height: frame && frame.height, vsm: vsmBindings });
    }
  }
}

function wgpuMoonshotElioVFX(s: any, encoder: any, bundle: any, env: any, frame: any): void {
  if (!wgpuMoonshotFlag(env.elioVFX)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_elio_vfx_api");
  if (api && typeof api.stepAndRenderVFX === "function") {
    api.stepAndRenderVFX({ owner: s, device: s.device, encoder: encoder, bundle: bundle, environment: env, config: env.elioVFX, dt: frame && frame.dt, time: frame && frame.time, camera: frame && frame.cam });
  }
}

function wgpuMoonshotPreFrame(s: any, encoder: any, bundle: any, frame: any): void {
  const env = bundle && bundle.environment;
  if (!s || !s.device || !env) return;
  wgpuMoonshotWarmIDB(s, env);
  wgpuMoonshotWorldOrigin(s, bundle, env, frame);
  wgpuMoonshotSynth(s, encoder, bundle, env);
  wgpuMoonshotVisVSM(s, encoder, bundle, env, frame);
  wgpuMoonshotElioVFX(s, encoder, bundle, env, frame);
}

function wgpuMoonshotWBOIT(s: any, encoder: any, env: any, f: any): void {
  const wantWBOIT = wgpuMoonshotFlag(env.wboit) || (f && f.bundle && f.bundle.wboit === true);
  if (!wantWBOIT || (s.postProcessor && s.postProcessor.wboitPass)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_wboit_wgpu_api");
  if (api && typeof api.renderTransparentPass === "function") {
    api.renderTransparentPass({ device: s.device, encoder: encoder, bundle: f.bundle, depthView: f.depthView, width: f.scaledW, height: f.scaledH });
  }
}

function wgpuMoonshotHairSSS(s: any, encoder: any, env: any, f: any): void {
  const hasAreaLights = Array.isArray(env.areaLights) && env.areaLights.length > 0;
  if (!wgpuMoonshotFlag(env.hairSSS) && !hasAreaLights) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_hair_sss_wgpu_api");
  if (api && typeof api.renderHairSSSFrame === "function") {
    api.renderHairSSSFrame({ device: s.device, encoder: encoder, bundle: f.bundle, environment: env, config: env.hairSSS, areaLights: env.areaLights, lights: f.bundle.lights, camera: f.cam, width: f.scaledW, height: f.scaledH, depthView: f.depthView, colorView: f.postTarget && f.postTarget.colorView });
  }
}

function wgpuMoonshotGI(s: any, encoder: any, env: any, f: any): void {
  if (!wgpuMoonshotFlag(env.gi)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_gi_wgpu_api");
  if (api && typeof api.renderGIFrame === "function") {
    api.renderGIFrame({ device: s.device, encoder: encoder, bundle: f.bundle, environment: env, config: env.gi, camera: f.cam, lights: f.bundle.lights, width: f.scaledW, height: f.scaledH, depthView: f.depthView, colorView: f.postTarget && f.postTarget.colorView });
  }
}

function wgpuMoonshotPathTracer(s: any, encoder: any, env: any, f: any): void {
  if (!wgpuMoonshotFlag(env.pathTracer)) return;
  const api = wgpuMoonshotGlobal("__gosx_scene3d_pathtracer_wgpu_api");
  if (api && typeof api.renderPathTracerFrame === "function") {
    api.renderPathTracerFrame({ device: s.device, encoder: encoder, bundle: f.bundle, environment: env, config: env.pathTracer, camera: f.cam, lights: f.bundle.lights, width: f.scaledW, height: f.scaledH, colorView: f.postTarget && f.postTarget.colorView });
  }
}

function wgpuMoonshotPostFrame(s: any, encoder: any, f: any): void {
  const env = f && f.bundle && f.bundle.environment;
  if (!s || !s.device || !env) return;
  wgpuMoonshotWBOIT(s, encoder, env, f);
  wgpuMoonshotHairSSS(s, encoder, env, f);
  wgpuMoonshotGI(s, encoder, env, f);
  wgpuMoonshotPathTracer(s, encoder, env, f);
}

function wgpuMoonshotDispose(device: any, owner: any): void {
  if (!device && !owner) return;
  const specs: Array<[string, string, string]> = [
    ["__gosx_scene3d_visbuffer_wgpu_api", "dispose", "device"],
    ["__gosx_scene3d_vsm_wgpu_api", "dispose", "device"],
    ["__gosx_scene3d_wboit_wgpu_api", "dispose", "device"],
    ["__gosx_scene3d_gi_wgpu_api", "disposeGIResources", "device"],
    ["__gosx_scene3d_pathtracer_wgpu_api", "disposePathTracerResources", "device"],
    ["__gosx_scene3d_taau_wgpu_api", "disposeTAAUResources", "device"],
    ["__gosx_scene3d_hair_sss_wgpu_api", "disposeHairSSSResources", "device"],
    ["__gosx_scene3d_elio_vfx_api", "disposeDevice", "device"],
    ["__gosx_scene3d_elio_synth_api", "disposeDevice", "device"],
    ["__gosx_scene3d_floating_origin_api", "rebaseFrame", "disposeCtx"],
    ["__gosx_scene3d_world_stream_api", "disposeOwner", "owner"],
  ];
  for (let i = 0; i < specs.length; i++) {
    const [globalName, methodName, argKind] = specs[i]!;
    const api = wgpuMoonshotGlobal(globalName);
    if (!api || typeof api[methodName] !== "function") continue;
    try {
      if (argKind === "disposeCtx") api[methodName]({ owner: owner, dispose: true });
      else if (argKind === "owner") api[methodName](owner);
      else api[methodName](device);
    } catch (_err) {}
  }
}
