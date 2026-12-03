// TAA, DoF and auto exposure ship in bootstrap-feature-scene3d-postfx-webgpu.js; stand-ins delegate once loaded.
function wgpuPostfxHelpers() {
  return { wgpuCreateValidatedPipeline: wgpuCreateValidatedPipeline, wgpuRequirePipeline: wgpuRequirePipeline,
    WGSL_FRAME_STRUCTS: WGSL_FRAME_STRUCTS, WGSL_POINTS_SHADE: WGSL_POINTS_SHADE, WGSL_POINTS_UNIFORM_FIELDS: WGSL_POINTS_UNIFORM_FIELDS };
}
// Build the real module lazily on first non-dispose call after the chunk lands.
function wgpuPostfxModule(name: string, inert: any, resources: () => any) {
  var impl: any = null, out: any = {};
  Object.keys(inert).forEach(function(method: string) {
    if (method === "dispose") { out[method] = function() { var t = impl; impl = null; return t && t.dispose ? t.dispose() : undefined; }; return; }
    out[method] = function() {
      var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
      if (!impl && api && api[name]) impl = api[name](resources, wgpuPostfxHelpers());
      return (impl || inert)[method].apply(impl || inert, arguments);
    };
  });
  return out;
}
function wgpuPostfxTAAUScaledSize(width: number, height: number, cfg?: any) {
  var api = (window as any).__gosx_scene3d_taau_wgpu_api, c = cfg && (cfg.TAAU || cfg.taau) ? (cfg.TAAU || cfg.taau) : cfg;
  var rs = c && (typeof c.renderScale === "number" ? c.renderScale : c.RenderScale);
  if (api && typeof api.computeScaledDimensions === "function") return api.computeScaledDimensions(width, height, rs);
  var ow = Math.max(1, width | 0), oh = Math.max(1, height | 0), raw = typeof rs === "number" && Number.isFinite(rs) && rs > 0 ? rs : 1;
  var s = Math.max(0.5, Math.min(1, raw)), rw = Math.max(1, Math.min(ow, Math.round(ow * s))), rh = Math.max(1, Math.min(oh, Math.round(oh * s)));
  return { renderWidth: rw, renderHeight: rh, outputWidth: ow, outputHeight: oh, renderScale: s, upscaled: ow > rw || oh > rh };
}
function wgpuPostfxFindTAAUConfig(effects: any[], frame?: any): any {
  var envCfg = frame && (frame.taau || (frame.bundle && frame.bundle.environment && frame.bundle.environment.taau));
  if (envCfg && envCfg.enabled) return envCfg;
  if (!Array.isArray(effects)) return null;
  for (var i = 0; i < effects.length; i++) {
    var e = effects[i];
    if (e && ((e.kind === "taau" && e.enabled !== false) || (e.kind === "taa" && e.taau === true))) return e;
  }
  return null;
}
function wgpuPostfxTAAUBegin(ctrl: any, frame: any, cfg: any) {
  var ow = Math.max(1, (frame.outputWidth || frame.width || 1) | 0), oh = Math.max(1, (frame.outputHeight || frame.height || 1) | 0);
  var dims = wgpuPostfxTAAUScaledSize(ow, oh, cfg || frame.taau);
  var rw = frame.renderWidth ? Math.max(1, frame.renderWidth | 0) : (frame.width && frame.width <= ow ? Math.max(1, frame.width | 0) : dims.renderWidth);
  var rh = frame.renderHeight ? Math.max(1, frame.renderHeight | 0) : (frame.height && frame.height <= oh ? Math.max(1, frame.height | 0) : dims.renderHeight);
  var info = ctrl.beginFrame({ renderWidth: rw, renderHeight: rh, outputWidth: ow, outputHeight: oh, colorView: frame.colorView, depthView: frame.depthView,
    velocityView: frame.velocityView, reactiveView: frame.reactiveView, viewProjection: frame.viewProjection, projection: frame.projection,
    projectionOffset: frame.projectionOffset || 0, applyJitter: frame.applyJitter !== false, view: frame.view, nowMs: frame.nowMs ?? frame.now });
  return { info: info, lastFrame: { rw: rw, rh: rh, ow: ow, oh: oh, viewProjection: frame.viewProjection, projection: frame.projection, view: frame.view, cfg: cfg || frame.taau }, scale: dims.renderScale };
}
function wgpuPostfxTAAUResolve(ctrl: any, encoder: any, lastFrame: any, frame: any) {
  return ctrl.resolve(encoder, { renderWidth: lastFrame.rw, renderHeight: lastFrame.rh, outputWidth: lastFrame.ow, outputHeight: lastFrame.oh,
    colorView: frame.colorView, depthView: frame.depthView, velocityView: frame.velocityView, reactiveView: frame.reactiveView,
    viewProjection: frame.viewProjection || lastFrame.viewProjection, projection: frame.projection || lastFrame.projection,
    view: frame.view || lastFrame.view, nowMs: frame.nowMs ?? frame.now, config: frame.config || lastFrame.cfg, inlineTiming: Boolean(frame.inlineTiming) });
}
function wgpuPostfxTAAU(resources: () => any) {
  var ctrl: any = null, lastFrame: any = null, lastJitter: [number, number] = [0, 0], lastPhases = 8;
  var api = function() { return (window as any).__gosx_scene3d_taau_wgpu_api; };
  function ensureCtrl() { if (!ctrl && api() && typeof api().createTAAUController === "function") ctrl = api().createTAAUController(resources); return ctrl; }
  return {
    scaledSize: wgpuPostfxTAAUScaledSize,
    jitter: function(frameIdx: number, phases: number, rw: number, rh: number): [number, number] { return api() && api().haltonJitter ? api().haltonJitter(frameIdx, phases, rw, rh) : [0, 0]; },
    prepare: function(rw: number, rh: number, ow: number, oh: number) { var c = ensureCtrl(); return c ? c.prepare(rw, rh, ow, oh) : false; },
    beginFrame: function(frame: any, cfg?: any) {
      var c = ensureCtrl(); if (!c || !frame) return null;
      var r = wgpuPostfxTAAUBegin(c, frame, cfg); lastJitter = r.info.jitter; lastPhases = r.info.jitterPhases; lastFrame = r.lastFrame;
      return Object.assign({}, r.info, { renderWidth: r.lastFrame.rw, renderHeight: r.lastFrame.rh, outputWidth: r.lastFrame.ow, outputHeight: r.lastFrame.oh, renderScale: r.scale });
    },
    resolve: function(encoder: any, frame: any) {
      var c = ensureCtrl(); return (c && lastFrame && frame && frame.colorView && frame.depthView) ? wgpuPostfxTAAUResolve(c, encoder, lastFrame, frame) : false;
    },
    outputView: function() { return ctrl ? ctrl.outputView() : null; },
    reactiveView: function() { return ctrl ? ctrl.reactiveView() : null; },
    dilatedVelocityView: function() { return ctrl ? ctrl.dilatedVelocityView() : null; },
    lastJitter: function() { return lastJitter; },
    stats: function() {
      var s = ctrl ? ctrl.stats() : {};
      return Object.assign({ taaActive: ctrl ? 1 : 0, taauActive: ctrl ? 1 : 0, taaHistoryValid: s.historyValid ? 1 : 0, taaResets: s.resets || 0, taaUpscaled: s.upscaled ? 1 : 0, taaJitterPhases: lastPhases }, s);
    },
    dispose: function() { if (ctrl && ctrl.dispose) ctrl.dispose(); ctrl = lastFrame = null; },
  };
}
function wgpuPostfxTemporalAA(resources: () => any) {
  var legacy = wgpuPostfxModule("temporalAA", { prepare: function() {}, beginFrame: function() { return false; },
    resolve: function(_encoder: any, effects: any[]) { return effects; }, capturePreviousSkins: function() {}, velocityView: function(): any { return null; },
    reconstructedView: function(): any { return null; }, selectDepthView: function(main: any) { return main; },
    stats: function() { return { taaActive: 0, taaHistoryValid: 0, taaMovers: 0, taaResets: 0 }; }, dispose: function() {} }, resources);
  var taau = wgpuPostfxTAAU(resources), taauActive = false;
  return {
    prepare: function(effects: any[], postProcessing: boolean, samples: number, upscale?: boolean) {
      var cfg = postProcessing ? wgpuPostfxFindTAAUConfig(effects) : null;
      if (cfg && (window as any).__gosx_scene3d_taau_wgpu_api) { taauActive = true; return; }
      taauActive = false; legacy.prepare(effects, postProcessing, samples, upscale);
    },
    beginFrame: function(effects: any[], frame: any) {
      var cfg = frame && frame.postProcessing && frame.perspective ? wgpuPostfxFindTAAUConfig(effects, frame) : null;
      if (cfg && (window as any).__gosx_scene3d_taau_wgpu_api) { taauActive = true; return Boolean(taau.beginFrame(frame, cfg)); }
      taauActive = false; return legacy.beginFrame(effects, frame);
    },
    resolve: function(encoder: any, effects: any[], frame: any) {
      var cfg = wgpuPostfxFindTAAUConfig(effects, frame);
      if ((taauActive || cfg) && (window as any).__gosx_scene3d_taau_wgpu_api && taau.resolve(encoder, Object.assign({}, frame, { config: cfg || undefined }))) {
        return Array.isArray(effects) ? effects.filter(function(e: any) { return !e || (e.kind !== "taa" && e.kind !== "taau"); }) : effects;
      }
      return legacy.resolve(encoder, effects, frame);
    },
    capturePreviousSkins: function(encoder: any, objs: any[]) { legacy.capturePreviousSkins(encoder, objs); },
    velocityView: function() { return taauActive ? taau.dilatedVelocityView() : legacy.velocityView(); },
    reconstructedView: function() { return taauActive ? taau.outputView() : legacy.reconstructedView(); },
    selectDepthView: function(main: any) { return legacy.selectDepthView(main); },
    taau: function() { return taau; },
    stats: function() { return taauActive ? taau.stats() : legacy.stats(); },
    dispose: function() { taauActive = false; taau.dispose(); legacy.dispose(); },
  };
}
function wgpuPostfxAutoExposure(resources: () => any) {
  return wgpuPostfxModule("autoExposure", { prepare: function() {}, apply: function() { return false; }, stats: function() { return { autoExposure: 0, autoExposureLuminance: 0 }; }, dispose: function() {} }, resources);
}
function wgpuPostfxGTAO(resources: () => any) {
  return wgpuPostfxModule("gtao", { prepare: function() {}, aoView: function(): any { return null; }, apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxSSR(resources: () => any) {
  return wgpuPostfxModule("ssr", { prepare: function() {}, apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxWBOIT(resources: () => any) {
  return wgpuPostfxModule("wboit", { prepare: function() {}, pipelineTargets: function(): any[] { return []; }, beginAccumulationPass: function(): any { return null; }, resolve: function() { return false; }, views: function() { return { accumView: null as any, revealView: null as any }; }, dispose: function() {} }, resources);
}

function wgpuIsVolumetricEffect(effect: any, _env?: any): boolean {
  if (!effect || typeof effect !== "object") return false;
  var k = effect.kind;
  if (k === "volumetrics" || k === "volumetricFog" || k === "volumetricClouds" || k === "volumetric") return true;
  return k === "atmosphere" && Boolean(effect.volumetric || effect.volumetricFog || effect.volumetrics || effect.volumetricClouds);
}
function wgpuClampColorVec3(raw: any, def: [number, number, number]): [number, number, number] {
  var isArr = Array.isArray(raw);
  var src = isArr ? raw : (typeof raw === "string" && typeof sceneColorRGBA === "function" ? sceneColorRGBA(raw, [def[0], def[1], def[2], 1]) : def);
  var out: [number, number, number] = [def[0], def[1], def[2]];
  for (var i = 0; i < 3; i++) {
    var n = Number(src[i]);
    if (!Number.isFinite(n)) { out[i] = def[i]; continue; }
    n = Math.min(100, Math.max(0, n));
    out[i] = !isArr && typeof raw === "string" && typeof wgpuLightChannel === "function" ? wgpuLightChannel(n, true) : n;
  }
  return out;
}
function wgpuMapVolumetricLights(lights: any): any[] {
  if (!Array.isArray(lights) || lights.length === 0) return [];
  var out: any[] = [];
  for (var i = 0; i < lights.length && out.length < 64; i++) {
    var l = lights[i];
    if (!l || typeof l !== "object") continue;
    var kind = typeof l.kind === "string" ? l.kind.toLowerCase() : "point";
    if (kind !== "point" && kind !== "spot" && kind !== "directional") continue;
    out.push({ kind: kind, position: [sceneNumber(l.x, 0), sceneNumber(l.y, 0), sceneNumber(l.z, 0)],
      direction: [sceneNumber(l.directionX, 0), sceneNumber(l.directionY, -1), sceneNumber(l.directionZ, 0)],
      color: wgpuClampColorVec3(l.color, [1, 1, 1]), intensity: Math.min(1000, Math.max(0, sceneNumber(l.intensity, 1))),
      range: Math.min(2000, Math.max(0.1, sceneNumber(l.range, 25))), spotAngle: Math.min(Math.PI, Math.max(0.05, sceneNumber(l.angle, Math.PI * 0.25))) });
  }
  return out;
}
function wgpuBuildVolumetricConfig(effect: any, ctx: any): Record<string, any> {
  var env = ctx && ctx.environment ? ctx.environment : null;
  var envVol = env && (env.volumetricFog || env.volumetrics) ? (env.volumetricFog || env.volumetrics) : null;
  var effCfg = effect && typeof effect.config === "object" && effect.config ? effect.config : effect;
  var cfg: Record<string, any> = Object.assign({}, envVol || {}, effCfg || {});
  if (cfg.godRaysIntensity === undefined && effect && effect.rays && typeof effect.rays.intensity === "number") cfg.godRaysIntensity = effect.rays.intensity;
  if (!cfg.sunDirection && env && env.sky && Array.isArray(env.sky.sunDirection)) cfg.sunDirection = env.sky.sunDirection;
  if (!cfg.lights && ctx && Array.isArray(ctx.lights)) cfg.lights = wgpuMapVolumetricLights(ctx.lights);
  if (effect && (effect.kind === "volumetricClouds" || effect.clouds) && cfg.baseHeight === undefined) {
    var clouds = effect.clouds || (env && env.sky && env.sky.clouds);
    if (clouds && typeof clouds === "object") {
      cfg.baseHeight = sceneNumber(clouds.altitude, 1500);
      if (cfg.baseDensity === undefined) cfg.baseDensity = sceneNumber(clouds.coverage, 0.45) * 0.04;
    }
  }
  return cfg;
}
function wgpuPostfxVolumetrics(resources: () => any) {
  var impl: any = null, prevViewProj: Float32Array | null = null;
  return {
    prepare: function(outputFormat: string = "rgba16float") {
      var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_volumetrics_wgpu_api : null;
      if (!impl && api && typeof api.createVolumetrics === "function") impl = api.createVolumetrics(resources, {});
      if (impl && typeof impl.prepare === "function") impl.prepare(outputFormat);
    },
    apply: function(encoder: any, inputView: any, depthView: any, outputView: any, effect: any, camera: any, ctx: any, outputFormat: string = "rgba16float"): boolean {
      var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_volumetrics_wgpu_api : null;
      if (!impl && api && typeof api.createVolumetrics === "function") impl = api.createVolumetrics(resources, { host: { inlineTiming: Boolean(ctx && ctx.inlineTiming) } });
      if (!impl) return false;
      var vp = ctx && ctx.viewProj ? new Float32Array(ctx.viewProj) : null;
      var invFn = typeof sceneAtmosphereInverse === "function" ? sceneAtmosphereInverse : (typeof window !== "undefined" && typeof (window as any).sceneAtmosphereInverse === "function" ? (window as any).sceneAtmosphereInverse : null);
      var invVP = vp && invFn ? invFn(vp) : null;
      var updated = impl.update(encoder, { host: { inlineTiming: Boolean(ctx && ctx.inlineTiming) }, config: wgpuBuildVolumetricConfig(effect, ctx),
        invViewProj: invVP || undefined, prevViewProj: (prevViewProj || vp) || undefined,
        cameraPos: camera ? [sceneNumber(camera.x, 0), sceneNumber(camera.y, 0), sceneNumber(camera.z, 0)] : [0, 0, 0] });
      if (vp) prevViewProj = vp;
      return updated ? Boolean(impl.composite(encoder, inputView, depthView, outputView, { outputFormat: outputFormat })) : false;
    },
    dispose: function() { if (impl && typeof impl.dispose === "function") impl.dispose(); impl = null; prevViewProj = null; },
  };
}
function wgpuBuildPostRenderGraphSpec(effects: any[], opts: { targetFormat: string; presentationFormat: string; scaledW: number; scaledH: number; canvasW: number; canvasH: number; directDisabled: boolean }): { key: string; spec: any } {
  var targets: any[] = [{ name: "scene-input", format: opts.targetFormat, lifetime: "external", scale: 1 },
    { name: "final-output", format: opts.presentationFormat, lifetime: "external", width: opts.canvasW, height: opts.canvasH }];
  var passes: any[] = [], keyParts: string[] = [opts.targetFormat, opts.presentationFormat], currentName = "scene-input", wroteFinal = false;
  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i] || {}, direct = wgpuPostCanPresent(eff.kind, opts.scaledW, opts.scaledH, opts.canvasW, opts.canvasH, opts.presentationFormat, i === effects.length - 1, opts.directDisabled);
    var outName = direct ? "final-output" : (currentName !== "scene-input" ? "scene-input" : "post-step-" + i);
    if (!direct && outName !== "scene-input") targets.push({ name: outName, format: opts.targetFormat, lifetime: "transient", scale: 1 });
    var isLegacyBloom = eff.kind === "bloom" && eff.mode !== "mip";
    var bloomScale = isLegacyBloom ? ((eff.scale > 0 && eff.scale <= 1) ? eff.scale : 0.5) : 0;
    keyParts.push((eff.kind || "") + ":" + (eff.mode || "") + ":" + (direct ? 1 : 0) + ":" + bloomScale);
    if (isLegacyBloom) {
      var ba = "bloom-a-" + i, bb = "bloom-b-" + i;
      targets.push({ name: ba, format: opts.targetFormat, lifetime: "transient", scale: bloomScale });
      targets.push({ name: bb, format: opts.targetFormat, lifetime: "transient", scale: bloomScale });
      passes.push({ name: "bloom-" + i + "-bright", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: ba, access: "write" }] },
        { name: "bloom-" + i + "-blur-h", kind: "copy", edges: [{ target: ba, access: "read" }, { target: bb, access: "write" }] },
        { name: "bloom-" + i + "-blur-v", kind: "copy", edges: [{ target: bb, access: "read" }, { target: ba, access: "write" }] },
        { name: "bloom-" + i + "-composite", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: ba, access: "read" }, { target: outName, access: "write" }] });
    } else {
      passes.push({ name: "post-pass-" + i, kind: "copy", edges: [{ target: currentName, access: "read" }, { target: outName, access: "write" }] });
    }
    currentName = outName; if (direct) wroteFinal = true;
  }
  if (!wroteFinal && effects.length > 0) passes.push({ name: "post-present", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: "final-output", access: "write" }] });
  return { key: keyParts.join("|"), spec: { targets: targets, passes: passes, outputs: ["final-output"] } };
}
function wgpuCreatePostRenderGraphManager(device: any, presentationFormat: string, targetFormat: string) {
  var executor: any = null, planKey = "", stepCount = 0;
  function dispose() { if (executor && typeof executor.dispose === "function") executor.dispose(); executor = null; planKey = ""; stepCount = 0; }
  return {
    ensure: function(effects: any[], scaledW: number, scaledH: number, canvasW: number, canvasH: number, inlineTiming: boolean, directDisabled: boolean): boolean {
      var rgApi = typeof window !== "undefined" ? (window as any).__gosx_scene3d_rendergraph_wgpu_api : null;
      if (!rgApi || typeof rgApi.compile !== "function" || typeof rgApi.createExecutor !== "function" || !effects || effects.length === 0) { dispose(); return false; }
      var built = wgpuBuildPostRenderGraphSpec(effects, { targetFormat: targetFormat, presentationFormat: presentationFormat, scaledW: scaledW, scaledH: scaledH, canvasW: canvasW, canvasH: canvasH, directDisabled: directDisabled });
      if (!executor || executor.isDisposed() || planKey !== built.key) {
        dispose();
        executor = rgApi.createExecutor(device, rgApi.compile(built.spec, scaledW, scaledH), { host: { inlineTiming: inlineTiming }, labelPrefix: "gosx-post-rg-" });
        planKey = built.key; stepCount = effects.length;
      } else { executor.resize(scaledW, scaledH); }
      return Boolean(executor);
    },
    setExternals: function(sceneInputView: any, finalView: any) {
      if (!executor) return;
      executor.setExternal("scene-input", sceneInputView ? { view: sceneInputView } : null);
      executor.setExternal("final-output", finalView ? { view: finalView } : null);
    },
    outputViewForPass: function(passIndex: number, currentTexView: any, finalView: any, directPresent: boolean): any {
      if (directPresent) return finalView;
      if (!executor) return null;
      var sceneView = executor.getView("scene-input"); if (sceneView && sceneView !== currentTexView) return sceneView;
      var view = executor.getView("post-step-" + passIndex); if (view && view !== currentTexView) return view;
      for (var k = 0; k < stepCount; k++) { var alt = executor.getView("post-step-" + k); if (alt && alt !== currentTexView) return alt; }
      return view;
    },
    otherColorView: function(sourceView: any): any {
      if (!executor) return null;
      var sceneView = executor.getView("scene-input"); if (sceneView && sceneView !== sourceView) return sceneView;
      for (var k = 0; k < stepCount; k++) { var view = executor.getView("post-step-" + k); if (view && view !== sourceView) return view; }
      return null;
    },
    bloomTargets: function(passIndex: number): { aView: any; bView: any } | null {
      if (!executor) return null;
      var aView = executor.getView("bloom-a-" + passIndex), bView = executor.getView("bloom-b-" + passIndex);
      return aView && bView ? { aView: aView, bView: bView } : null;
    },
    stats: function() { return executor ? executor.getSlotStats() : null; },
    dispose: dispose,
  };
}
// AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) for WebGPU postfx.
var WGSL_POST_RCAS_FRAGMENT = [
  "struct RCASParams { strength: f32, clampLimit: f32, texelX: f32, texelY: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var<uniform> params: RCASParams;",
  "fn rcasCompress(c: vec3f) -> vec3f { let l = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0); return c / (1.0 + max(0.0, l - 1.0)); }",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(inputTex));",
  "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "    let cRaw = textureLoad(inputTex, px, 0);",
  "    let c = clamp(rcasCompress(cRaw.rgb), vec3f(0.0), vec3f(1.0));",
  "    let n = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let s = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0,  1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let w = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let e = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i( 1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let min4 = min(min(n, s), min(w, e)); let max4 = max(max(n, s), max(w, e));",
  "    let min5 = min(min4, c); let max5 = max(max4, c);",
  "    let hitMin = min5 / max(4.0 * max4, vec3f(1e-4));",
  "    let hitMax = (vec3f(1.0) - max5) / max(4.0 * (vec3f(1.0) - min4), vec3f(1e-4));",
  "    let lobe3 = min(hitMin, hitMax);",
  "    let limit = clamp(0.25 - 0.18 * clamp(params.clampLimit, 0.0, 1.0), 0.04, 0.25);",
  "    let lobe = max(-limit, -min(lobe3.r, min(lobe3.g, lobe3.b)));",
  "    let weight = clamp(lobe * clamp(params.strength, 0.0, 1.0), -0.24, 0.0);",
  "    let sharpened = (c + weight * (n + s + w + e)) / (1.0 + 4.0 * weight);",
  "    let scale = max(dot(cRaw.rgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0);",
  "    let restore = 1.0 + max(0.0, scale - 1.0);",
  "    return vec4f(max(sharpened * restore, vec3f(0.0)), cRaw.a);",
  "}",
].join("\n");
function wgpuPostfxRCASFragment(): string { return WGSL_POST_RCAS_FRAGMENT; }
function wgpuPostfxRCASParams(effect: any, width: number, height: number): Float32Array {
  var s = typeof sceneNumber === "function" ? sceneNumber(effect && effect.strength, 0.5) : 0.5;
  var c = typeof sceneNumber === "function" ? sceneNumber(effect && effect.clamp, 0.25) : 0.25;
  return new Float32Array([Math.max(0, Math.min(1, s)), Math.max(0, Math.min(1, c)), 1 / Math.max(1, width || 1), 1 / Math.max(1, height || 1)]);
}
var WGSL_POST_DOF_PASSTHROUGH = "@group(0) @binding(0) var inputTex: texture_2d<f32>;\n@group(0) @binding(1) var inputSamp: sampler;\n" +
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSampleLevel(inputTex, inputSamp, uv, 0.0); }";
function wgpuPostfxDOFFragment(): string { var api = (window as any).__gosx_scene3d_postfx_webgpu_api; return api && api.dofFragment || WGSL_POST_DOF_PASSTHROUGH; }
function wgpuPostfxDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
  return api && api.dofParams ? api.dofParams(effect, camera, width, height) : new Float32Array(8);
}
