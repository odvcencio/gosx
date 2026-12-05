// TAA, DoF and auto exposure ship in bootstrap-feature-scene3d-postfx-webgpu.js; stand-ins delegate once loaded.
function wgpuPostfxHelpers() {
  return { wgpuCreateValidatedPipeline, wgpuRequirePipeline, WGSL_FRAME_STRUCTS, WGSL_POINTS_SHADE, WGSL_POINTS_UNIFORM_FIELDS };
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
function wgpuPostfxTAAU(resources: () => any) {
  var ctrl: any = null, lf: any = null, lp = 8;
  var ensureCtrl = () => { const a = (window as any).__gosx_scene3d_taau_wgpu_api; return !ctrl && a?.createTAAUController ? (ctrl = a.createTAAUController(resources)) : ctrl; };
  var mkFrame = (f: any, rw: number, rh: number, ow: number, oh: number, extra?: any) => Object.assign({
    renderWidth: rw, renderHeight: rh, outputWidth: ow, outputHeight: oh, colorView: f.colorView, depthView: f.depthView,
    velocityView: f.velocityView, reactiveView: f.reactiveView, viewProjection: f.viewProjection, projection: f.projection,
    view: f.view, bundle: f.bundle, samples: f.samples, depthResolved: f.depthResolved, nowMs: f.nowMs ?? f.now,
  }, extra);
  return {
    beginFrame: (frame: any, cfg?: any) => {
      var c = ensureCtrl(); if (!c || !frame) return null;
      var k = cfg || frame.taau, ow = Math.max(1, (frame.outputWidth || frame.width || 1) | 0), oh = Math.max(1, (frame.outputHeight || frame.height || 1) | 0);
      var dims = wgpuPostfxTAAUScaledSize(ow, oh, k), useScaled = k && typeof k.renderScale === "number" && k.renderScale < 1 && !frame.renderWidth && frame.width === ow;
      var rw = frame.renderWidth ? Math.max(1, frame.renderWidth | 0) : (!useScaled && frame.width && frame.width <= ow ? Math.max(1, frame.width | 0) : dims.renderWidth);
      var rh = frame.renderHeight ? Math.max(1, frame.renderHeight | 0) : (!useScaled && frame.height && frame.height <= oh ? Math.max(1, frame.height | 0) : dims.renderHeight);
      var info = c.beginFrame(mkFrame(frame, rw, rh, ow, oh, { projectionOffset: frame.projectionOffset || 0, applyJitter: frame.applyJitter !== false }));
      lp = info.jitterPhases; lf = { rw, rh, ow, oh, viewProjection: frame.viewProjection, projection: frame.projection, view: frame.view, cfg: k };
      return Object.assign({}, info, { renderWidth: rw, renderHeight: rh, outputWidth: ow, outputHeight: oh, renderScale: dims.renderScale });
    },
    resolve: (encoder: any, frame: any) => {
      var c = ensureCtrl();
      return c && lf && frame?.colorView && frame?.depthView ? c.resolve(encoder, mkFrame(frame, lf.rw, lf.rh, lf.ow, lf.oh, {
        viewProjection: frame.viewProjection || lf.viewProjection, projection: frame.projection || lf.projection,
        view: frame.view || lf.view, config: frame.config || lf.cfg, inlineTiming: Boolean(frame.inlineTiming),
      })) : false;
    },
    outputView: () => ctrl?.outputView() ?? null,
    dilatedVelocityView: () => ctrl?.dilatedVelocityView() ?? null,
    stats: () => { const st = ctrl?.stats(); return Object.assign({ taaActive: ctrl ? 1 : 0, taauActive: ctrl ? 1 : 0, taaHistoryValid: st?.historyValid ? 1 : 0, taaResets: st?.resets || 0, taaUpscaled: st?.upscaled ? 1 : 0, taaJitterPhases: lp }, st); },
    dispose: () => { ctrl?.dispose?.(); ctrl = lf = null; },
  };
}
function wgpuPostfxTemporalAA(resources: () => any) {
  var legacy = wgpuPostfxModule("temporalAA", { prepare: function() {}, beginFrame: function() { return false; },
    resolve: function(_encoder: any, effects: any[]) { return effects; }, capturePreviousSkins: function() {}, velocityView: function(): any { return null; },
    reconstructedView: function(): any { return null; }, selectDepthView: function(main: any) { return main; },
    stats: function() { return { taaActive: 0, taaHistoryValid: 0, taaMovers: 0, taaResets: 0 }; }, dispose: function() {} }, resources);
  var taau = wgpuPostfxTAAU(resources), taauActive = false, taauApi = () => (window as any).__gosx_scene3d_taau_wgpu_api;
  return {
    prepare: function(effects: any[], postProcessing: boolean, samples: number, upscale?: boolean, bundle?: any) {
      var cfg = postProcessing ? wgpuPostfxFindTAAUConfig(effects, bundle ? { bundle: bundle } : undefined) : null;
      if (cfg && taauApi()) { taauActive = true; legacy.prepare([{ kind: "motionBlur" }], postProcessing, samples, false); return; }
      taauActive = false; legacy.prepare(effects, postProcessing, samples, upscale);
    },
    beginFrame: function(effects: any[], frame: any) {
      var cfg = frame && frame.postProcessing && frame.perspective ? wgpuPostfxFindTAAUConfig(effects, frame) : null;
      if (cfg && taauApi()) {
        taauActive = true;
        var res = taau.beginFrame(frame, cfg);
        legacy.beginFrame([{ kind: "motionBlur" }], Object.assign({}, frame, { width: res ? res.renderWidth : frame.width, height: res ? res.renderHeight : frame.height }));
        return Boolean(res);
      }
      taauActive = false; return legacy.beginFrame(effects, frame);
    },
    resolve: function(encoder: any, effects: any[], frame: any) {
      var cfg = wgpuPostfxFindTAAUConfig(effects, frame);
      if ((taauActive || cfg) && taauApi()) {
        if (!frame.velocityView) legacy.resolve(encoder, [{ kind: "motionBlur" }], frame);
        var vel = frame.velocityView || legacy.velocityView();
        var depthView = frame.resolvedDepthView || frame.depthView;
        var samples = frame.resolvedDepthView ? 1 : frame.samples;
        if (taau.resolve(encoder, { ...frame, depthView, samples, config: cfg || undefined, velocityView: vel })) {
          return Array.isArray(effects) ? effects.filter(function(e: any) { return !e || (e.kind !== "taa" && e.kind !== "taau"); }) : effects;
        }
      }
      return legacy.resolve(encoder, effects, frame);
    },
    capturePreviousSkins: function(encoder: any, objs: any[]) { legacy.capturePreviousSkins(encoder, objs); },
    velocityView: function() { return (taauActive && taau.dilatedVelocityView()) || legacy.velocityView(); },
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
  return wgpuPostfxModule("wboit", { prepare: function() {}, pipelineTargets: function(): any[] { return []; }, beginAccumulationPass: function(): any { return null; }, ensureCompositeView: function(): any { return null; }, resolve: function() { return false; }, views: function() { return { accumView: null as any, revealView: null as any }; }, dispose: function() {} }, resources);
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
  var env = ctx?.environment, envVol = env?.volumetricFog || env?.volumetrics, effCfg = typeof effect?.config === "object" && effect.config ? effect.config : effect;
  var cfg: Record<string, any> = Object.assign({}, envVol || {}, effCfg || {});
  if (cfg.godRaysIntensity === undefined && typeof effect?.rays?.intensity === "number") cfg.godRaysIntensity = effect.rays.intensity;
  if (!cfg.sunDirection && Array.isArray(env?.sky?.sunDirection)) cfg.sunDirection = env.sky.sunDirection;
  if (!cfg.lights && Array.isArray(ctx?.lights)) cfg.lights = wgpuMapVolumetricLights(ctx.lights);
  if (effect && (effect.kind === "volumetricClouds" || effect.clouds) && cfg.baseHeight === undefined) {
    var clouds = effect.clouds || env?.sky?.clouds;
    if (clouds && typeof clouds === "object") {
      cfg.baseHeight = sceneNumber(clouds.altitude, 1500);
      if (cfg.baseDensity === undefined) cfg.baseDensity = sceneNumber(clouds.coverage, 0.45) * 0.04;
    }
  }
  var budget = ctx && typeof ctx.computeBudgetScale === "number" && Number.isFinite(ctx.computeBudgetScale) ? Math.max(0, Math.min(1, ctx.computeBudgetScale)) : 1;
  if (budget <= 0) cfg.enabled = false;
  else if (budget < 1) {
    var axisScale = Math.max(0.35, Math.sqrt(budget));
    cfg.gridWidth = Math.max(8, Math.round(sceneNumber(cfg.gridWidth, 160) * axisScale));
    cfg.gridHeight = Math.max(8, Math.round(sceneNumber(cfg.gridHeight, 90) * axisScale));
    cfg.gridDepth = Math.max(8, Math.round(sceneNumber(cfg.gridDepth, 64) * Math.max(0.5, axisScale)));
  }
  return cfg;
}
function wgpuPostfxVolumetrics(resources: () => any) {
  var impl: any = null, prevViewProj: Float32Array | null = null;
  var ensure = (inlineTiming?: boolean) => {
    var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_volumetrics_wgpu_api : null;
    return !impl && api?.createVolumetrics ? (impl = api.createVolumetrics(resources, inlineTiming === undefined ? {} : { host: { inlineTiming } })) : impl;
  };
  return {
    prepare: (outputFormat: string = "rgba16float") => { ensure()?.prepare?.(outputFormat); },
    apply: function(encoder: any, inputView: any, depthView: any, outputView: any, effect: any, camera: any, ctx: any, outputFormat: string = "rgba16float"): boolean {
      var c = ctx || {}, inlineTiming = Boolean(c.inlineTiming);
      if (!ensure(inlineTiming)) return false;
      var vp = c.viewProj ? new Float32Array(c.viewProj) : null;
      var invFn = typeof sceneAtmosphereInverse === "function" ? sceneAtmosphereInverse : (window as any)?.sceneAtmosphereInverse;
      var invVP = vp && invFn ? invFn(vp) : null;
      var updated = impl.update(encoder, { host: { inlineTiming }, config: wgpuBuildVolumetricConfig(effect, c),
        invViewProj: invVP || undefined, prevViewProj: (prevViewProj || vp) || undefined,
        shadowView: c.shadowView, shadowSampler: c.shadowSampler, shadowMatrix: c.shadowMatrix,
        shadowLayer: c.shadowLayer, shadowBias: c.shadowBias,
        skyTransmittanceLUT: c.skyTransmittanceLUT, skyViewLUT: c.skyViewLUT, skyLUTStrength: c.skyLUTStrength,
        cameraPos: camera ? [sceneNumber(camera.x, 0), sceneNumber(camera.y, 0), sceneNumber(camera.z, 0)] : [0, 0, 0] });
      if (vp) prevViewProj = vp;
      return updated ? Boolean(impl.composite(encoder, inputView, depthView, outputView, { outputFormat })) : false;
    },
    gridSize: (): [number, number, number] => typeof impl?.gridSize === "function" ? impl.gridSize() : [0, 0, 0],
    dispose: () => { impl?.dispose?.(); impl = prevViewProj = null; },
  };
}
function wgpuBuildPostRenderGraphSpec(effects: any[], opts: { targetFormat: string; presentationFormat: string; scaledW: number; scaledH: number; canvasW: number; canvasH: number; directDisabled: boolean }): { key: string; spec: any } {
  var targets: any[] = [{ name: "scene-input", format: opts.targetFormat, lifetime: "external", scale: 1 }, { name: "final-output", format: opts.presentationFormat, lifetime: "external", width: opts.canvasW, height: opts.canvasH }];
  var passes: any[] = [], keyParts: string[] = [opts.targetFormat, opts.presentationFormat], currentName = "scene-input", wroteFinal = false;
  const mkE = (t: string, a = "read") => ({ target: t, access: a });
  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i] || {}, direct = wgpuPostCanPresent(eff.kind, opts.scaledW, opts.scaledH, opts.canvasW, opts.canvasH, opts.presentationFormat, i === effects.length - 1, opts.directDisabled);
    var outName = direct ? "final-output" : (currentName !== "scene-input" ? "scene-input" : "post-step-" + i);
    if (!direct && outName !== "scene-input") targets.push({ name: outName, format: opts.targetFormat, lifetime: "transient", scale: 1 });
    var isLegacyBloom = eff.kind === "bloom" && eff.mode !== "mip", bloomScale = isLegacyBloom ? ((eff.scale > 0 && eff.scale <= 1) ? eff.scale : 0.5) : 0;
    keyParts.push((eff.kind || "") + ":" + (eff.mode || "") + ":" + (direct ? 1 : 0) + ":" + bloomScale);
    if (isLegacyBloom) {
      var ba = "bloom-a-" + i, bb = "bloom-b-" + i;
      targets.push({ name: ba, format: opts.targetFormat, lifetime: "transient", scale: bloomScale }, { name: bb, format: opts.targetFormat, lifetime: "transient", scale: bloomScale });
      passes.push({ name: "bloom-" + i + "-bright", kind: "copy", edges: [mkE(currentName), mkE(ba, "write")] },
        { name: "bloom-" + i + "-blur-h", kind: "copy", edges: [mkE(ba), mkE(bb, "write")] },
        { name: "bloom-" + i + "-blur-v", kind: "copy", edges: [mkE(bb), mkE(ba, "write")] },
        { name: "bloom-" + i + "-composite", kind: "copy", edges: [mkE(currentName), mkE(ba), mkE(outName, "write")] });
    } else passes.push({ name: "post-pass-" + i, kind: "copy", edges: [mkE(currentName), mkE(outName, "write")] });
    currentName = outName; if (direct) wroteFinal = true;
  }
  if (!wroteFinal && effects.length > 0) passes.push({ name: "post-present", kind: "copy", edges: [mkE(currentName), mkE("final-output", "write")] });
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
        dispose(); executor = rgApi.createExecutor(device, rgApi.compile(built.spec, scaledW, scaledH), { host: { inlineTiming: inlineTiming }, labelPrefix: "gosx-post-rg-" });
        planKey = built.key; stepCount = effects.length;
      } else executor.resize(scaledW, scaledH);
      return Boolean(executor);
    },
    setExternals: function(sceneInputView: any, finalView: any) { if (executor) { executor.setExternal("scene-input", sceneInputView ? { view: sceneInputView } : null); executor.setExternal("final-output", finalView ? { view: finalView } : null); } },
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
    stats: function() { return executor ? executor.getSlotStats() : null; }, dispose: dispose,
  };
}
// AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) for WebGPU postfx.
var WGSL_POST_RCAS_FRAGMENT = `struct RCASParams { strength: f32, clampLimit: f32, texelX: f32, texelY: f32 };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: RCASParams;
fn rcasCompress(c: vec3f) -> vec3f { let l = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0); return c / (1.0 + max(0.0, l - 1.0)); }
fn rcasTap(p: vec2i, mx: vec2i) -> vec3f { return clamp(rcasCompress(textureLoad(inputTex, clamp(p, vec2i(0), mx), 0).rgb), vec3f(0.0), vec3f(1.0)); }
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
let dm = vec2i(textureDimensions(inputTex)); let mx = dm - vec2i(1); let px = clamp(vec2i(uv * vec2f(dm)), vec2i(0), mx); let cR = textureLoad(inputTex, px, 0);
let c = clamp(rcasCompress(cR.rgb), vec3f(0.0), vec3f(1.0));
let n = rcasTap(px + vec2i(0, -1), mx); let s = rcasTap(px + vec2i(0, 1), mx); let w = rcasTap(px + vec2i(-1, 0), mx); let e = rcasTap(px + vec2i(1, 0), mx);
let mn4 = min(min(n, s), min(w, e)); let mx4 = max(max(n, s), max(w, e)); let mn5 = min(mn4, c); let mx5 = max(mx4, c);
let hitMin = mn5 / max(4.0 * mx4, vec3f(1e-4)); let hitMax = (vec3f(1.0) - mx5) / max(4.0 * (vec3f(1.0) - mn4), vec3f(1e-4)); let lobe3 = min(hitMin, hitMax);
let lm = clamp(0.25 - 0.18 * clamp(params.clampLimit, 0.0, 1.0), 0.04, 0.25); let lb = max(-lm, -min(lobe3.r, min(lobe3.g, lobe3.b)));
let wt = clamp(lb * clamp(params.strength, 0.0, 1.0), -0.24, 0.0); let sharpened = (c + wt * (n + s + w + e)) / (1.0 + 4.0 * wt);
let sc = max(dot(cR.rgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0);
return vec4f(max(sharpened * (1.0 + max(0.0, sc - 1.0)), vec3f(0.0)), cR.a); }`;
function wgpuPostfxRCASFragment(): string { return WGSL_POST_RCAS_FRAGMENT; }
function wgpuPostfxRCASParams(effect: any, width: number, height: number): Float32Array {
  return new Float32Array([Math.max(0, Math.min(1, sceneNumber(effect?.strength, 0.5))), Math.max(0, Math.min(1, sceneNumber(effect?.clamp, 0.25))), 1 / Math.max(1, width || 1), 1 / Math.max(1, height || 1)]);
}
var WGSL_POST_DOF_PASSTHROUGH = "@group(0) @binding(0) var inputTex: texture_2d<f32>;\n@group(0) @binding(1) var inputSamp: sampler;\n" +
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSampleLevel(inputTex, inputSamp, uv, 0.0); }";
function wgpuPostfxDOFFragment(): string { return (window as any).__gosx_scene3d_postfx_webgpu_api?.dofFragment || WGSL_POST_DOF_PASSTHROUGH; }
function wgpuPostfxDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  const fn = (window as any).__gosx_scene3d_postfx_webgpu_api?.dofParams;
  return fn ? fn(effect, camera, width, height) : new Float32Array(8);
}
