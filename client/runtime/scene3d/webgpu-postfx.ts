// The post chain ships in bootstrap-feature-scene3d-webgpu-post.js
// for split pages and beside the renderer in bootstrap.js.
function wgpuPostChainReady(): boolean {
  return Boolean((window as any).__gosx_scene3d_webgpu_post_api) || typeof wgpuCreatePostProcessor === "function";
}
function wgpuCreatePostChain(device: any, format: any, onAllocationError: any, packSelenaUniforms: any): any {
  const api = (window as any).__gosx_scene3d_webgpu_post_api;
  return api ? api.create(wgpuPostChainHelpers(), device, format, onAllocationError, packSelenaUniforms)
    : typeof wgpuCreatePostProcessor === "function" ? wgpuCreatePostProcessor(device, format, onAllocationError, packSelenaUniforms) : null;
}
function wgpuPostChainHelpers() {
  return {
    SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE, SCENE_POST_CUSTOM_POST, SCENE_POST_DOF, SCENE_POST_FXAA,
    SCENE_POST_SSAO, SCENE_POST_TONE_MAPPING, SCENE_POST_VIGNETTE, WGSL_POST_BLIT_FRAGMENT,
    WGSL_POST_BLOOM_BRIGHT_FRAGMENT, WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, WGSL_POST_BLUR_FRAGMENT,
    WGSL_POST_BLUR_FRAGMENT_F16, WGSL_POST_COLORGRADE_FRAGMENT, WGSL_POST_CONTACT_SHADOWS_FRAGMENT,
    WGSL_POST_FXAA_FRAGMENT, WGSL_POST_FXAA_FRAGMENT_F16, WGSL_POST_SSAO_FRAGMENT,
    WGSL_POST_TONEMAPPING_FRAGMENT, WGSL_POST_VERTEX, WGSL_POST_VIGNETTE_FRAGMENT, _fT, _s, _uB,
    createSceneAtmospherePostWebGPU, createSceneWebGPUMipBloom, renderTruth, sceneNumber,
    scenePostDOMRegionPixelBounds, sceneReportPipelineFailure, sceneShaderModuleError,
    sceneWebGPUContactUniforms, sceneWebGPUPostFrameContext, sceneWebGPUPostPrecisionMode,
    sceneWebGPUSSAOUniforms, sceneWebGPUToneMapMode, wgpuAlignUp, wgpuBGL, wgpuBuildSelenaPostEntries,
    wgpuCanvasPostShader, wgpuCreateBloomCompositeBindGroupLayout, wgpuCreateBuiltinSelenaPost,
    wgpuCreatePostBindGroupLayout, wgpuCreatePostColors, wgpuCreatePostPipeline,
    wgpuCreatePostRenderGraphManager, wgpuCreatePostWithParamsBindGroupLayout, wgpuCreateSSAOBindGroupLayout,
    wgpuCreateValidatedPipeline, wgpuDeferPipelines, wgpuDepthFxDispose, wgpuDepthFxPass,
    wgpuIsBuiltinSelenaPost, wgpuIsVolumetricEffect, wgpuMakePostStats, wgpuPopScopedErrorScope,
    wgpuPostBlitBindGroup, wgpuPostBloomScale, wgpuPostCachedBindGroup, wgpuPostCanPresent, wgpuPostKeyOwner,
    wgpuPostOutput, wgpuPostParamScratch, wgpuPostPipelineName, wgpuPostfxDOFFragment, wgpuPostfxDOFParams,
    wgpuPostfxGTAO, wgpuPostfxRCASFragment, wgpuPostfxRCASParams, wgpuPostfxSSR, wgpuPostfxVolumetrics,
    wgpuPostfxWBOIT, wgpuRequirePipeline, wgpuResolveSelenaPostBGL, wgpuTrackPostPassEffect,
    wgpuTrackVolumetricDims, wgpuTrim, wgpuWarmPostOutputs,
  };
}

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
      impl ||= (window as any).__gosx_scene3d_postfx_webgpu_api?.[name]?.(resources, wgpuPostfxHelpers());
      return (impl || inert)[method].apply(impl || inert, arguments);
    };
  });
  return out;
}
function wgpuPostfxTAAUScaledSize(width: number, height: number, cfg?: any) {
  const c = cfg?.TAAU || cfg?.taau || cfg;
  const api = (window as any).__gosx_scene3d_taau_wgpu_api;
  if (api?.computeScaledDimensions) return api.computeScaledDimensions(width, height, c?.renderScale ?? c?.RenderScale);
  return { renderWidth: width, renderHeight: height, outputWidth: width, outputHeight: height, renderScale: 1, upscaled: false };
}
function wgpuPostfxFindTAAUConfig(effects: any[], frame?: any): any {
  var envCfg = frame?.taau || frame?.bundle?.environment?.taau;
  return envCfg?.enabled ? envCfg : effects?.find(e =>
    (e?.kind === "taau" && e.enabled !== false) || (e?.kind === "taa" && e.taau === true));
}
function wgpuPostfxTAAU(resources: () => any) {
  let ctrl: any;
  return {
    beginFrame(frame: any, config = frame?.taau) {
      ctrl ||= (window as any).__gosx_scene3d_taau_wgpu_api?.createTAAUController?.(resources);
      return frame && ctrl ? ctrl.beginFrame({ ...frame, config, nowMs: frame.nowMs ?? frame.now, applyJitter: frame.applyJitter !== false }) : null;
    },
    resolve: (encoder: any, frame: any) => ctrl?.resolve(encoder, frame) ?? false,
    outputView: () => ctrl?.outputView() ?? null, outputTexture: () => ctrl?.outputTexture() ?? null,
    dilatedVelocityView: () => ctrl?.dilatedVelocityView() ?? null,
    stats: () => ctrl?.stats() ?? { taaActive: 0, taauActive: 0 },
    dispose() { ctrl?.dispose(); ctrl = null; },
  };
}
function wgpuPostfxTemporalAA(resources: () => any) {
  var legacy = wgpuPostfxModule("temporalAA", { prepare: function() {}, beginFrame: function() { return false; },
    resolve: function(_encoder: any, effects: any[]) { return effects; }, capturePreviousSkins: function() {}, velocityView: function(): any { return null; },
    reconstructedView: function(): any { return null; }, reconstructedTexture: (): any => null, selectDepthView: function(main: any) { return main; },
    stats: function() { return { taaActive: 0, taaHistoryValid: 0, taaMovers: 0, taaResets: 0 }; }, dispose: function() {} }, resources);
  const taau = wgpuPostfxTAAU(resources), plain = [{ kind: "motionBlur" }], tracked = [{ kind: "motionBlur", trackInstances: true }];
  const velocityOnly = (effects: any[]) => effects?.some(e => e?.kind === "taa" && e.trackInstances === true) ? tracked : plain;
  let taauActive = false, motion = plain;
  return {
    prepare: function(effects: any[], postProcessing: boolean, samples: number, upscale?: boolean, bundle?: any) {
      const compute = postProcessing && wgpuPostfxFindTAAUConfig(effects, { bundle }) &&
        (window as any).__gosx_scene3d_taau_wgpu_api && typeof resources()?.device?.createComputePipeline === "function";
      legacy.prepare(compute ? velocityOnly(effects) : effects, postProcessing, samples, compute ? false : upscale);
    },
    beginFrame: function(effects: any[], frame: any) {
      const cfg = frame?.postProcessing && frame.perspective && wgpuPostfxFindTAAUConfig(effects, frame);
      const res = cfg && taau.beginFrame(frame, cfg);
      taauActive = !!res;
      if (!res) return legacy.beginFrame(effects, frame);
      // Match color jitter when rasterizing movers. Velocities stay in unjittered UV space.
      motion = velocityOnly(effects);
      legacy.beginFrame(motion, { ...frame, width: res.renderWidth, height: res.renderHeight,
        velocityJitter: res.jitter && [res.jitter[0] / 2, -res.jitter[1] / 2] });
      return true;
    },
    resolve: function(encoder: any, effects: any[], frame: any) {
      if (!taauActive) return legacy.resolve(encoder, effects, frame);
      if (!frame.velocityView) legacy.resolve(encoder, motion, frame);
      taauActive = taau.resolve(encoder, { ...frame, depthView: frame.resolvedDepthView || frame.depthView,
        samples: frame.resolvedDepthView ? 1 : frame.samples, velocityView: frame.velocityView || legacy.velocityView() });
      return taauActive ? effects.filter(e => e?.kind !== "taa" && e?.kind !== "taau") : effects;
    },
    capturePreviousSkins: function(encoder: any, objs: any[]) { legacy.capturePreviousSkins(encoder, objs); },
    velocityView: function() { return (taauActive && taau.dilatedVelocityView()) || legacy.velocityView(); },
    reconstructedView: function() { return taauActive ? taau.outputView() : legacy.reconstructedView(); },
    reconstructedTexture: () => taauActive ? taau.outputTexture() : legacy.reconstructedTexture(),
    selectDepthView: function(main: any) { return legacy.selectDepthView(main); },
    taau: function() { return taau; },
    stats: function() { return taauActive ? taau.stats() : { ...legacy.stats(), taauActive: 0 }; },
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
        shadowLayer: c.shadowLayer, shadowBias: c.shadowBias, viewMatrix: c.viewMatrix, shadowSlotData: c.shadowSlotData,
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
  // scene-input is imported read-only: it may be the TAA/TAAU history
  // texture, and no post pass may ever write it. final-output is writable.
  var targets: any[] = [{ name: "scene-input", format: opts.targetFormat, lifetime: "external", externalAccess: "read-only", usage: ["texture-binding"], scale: 1 },
    { name: "final-output", format: opts.presentationFormat, lifetime: "external", externalAccess: "writable", usage: ["render-attachment"], width: opts.canvasW, height: opts.canvasH }];
  const passes: any[] = [], keyParts = [opts.targetFormat, opts.presentationFormat];
  let currentName = "scene-input";
  function transient(name: string, scale = 1, aliasGroup = "") {
    targets.push({ name, format: opts.targetFormat, lifetime: "transient", aliasGroup, scale });
    return name;
  }
  function pass(name: string, input: string, output: string, bloom?: string) {
    const edges = [{ target: input, access: "read" }];
    if (bloom) edges.push({ target: bloom, access: "read" });
    edges.push({ target: output, access: "write" });
    passes.push({ name, kind: "copy", edges });
  }
  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i] || {}, direct = wgpuPostCanPresent(eff.kind, opts.scaledW, opts.scaledH, opts.canvasW, opts.canvasH, opts.presentationFormat, i === effects.length - 1, opts.directDisabled);
    // Give each logical output its own lifetime. The allocator alternates
    // two color slots. Either can still be live after a skipped effect or
    // an extra volumetric composite, so bloom pools only with other bloom.
    const outName = direct ? "final-output" : transient("post-step-" + i);
    var isLegacyBloom = eff.kind === "bloom" && eff.mode !== "mip", bloomScale = isLegacyBloom ? ((eff.scale > 0 && eff.scale <= 1) ? eff.scale : 0.5) : 0;
    keyParts.push((eff.kind || "") + ":" + (eff.mode || "") + ":" + (direct ? 1 : 0) + ":" + bloomScale);
    if (isLegacyBloom) {
      const ba = transient("bloom-a-" + i, bloomScale, "bloom"), bb = transient("bloom-b-" + i, bloomScale, "bloom");
      const prefix = "bloom-" + i + "-";
      pass(prefix + "bright", currentName, ba);
      pass(prefix + "blur-h", ba, bb);
      pass(prefix + "blur-v", bb, ba);
      pass(prefix + "composite", currentName, outName, ba);
    } else pass("post-pass-" + i, currentName, outName);
    currentName = outName;
  }
  if (effects.length && currentName !== "final-output") pass("post-present", currentName, "final-output");
  return { key: keyParts.join("|"), spec: { targets: targets, passes: passes, outputs: ["final-output"] } };
}
function wgpuCreatePostColors(create: (width: number, height: number) => { texture: any; view: any }) {
  // TAAU can still reference the WBOIT composite when exposure resizes
  // the output pair or the graph takes over. Retire it with the scene.
  let composite: ReturnType<typeof create> | null = null;
  const outputs: ReturnType<typeof create>[] = [];
  let width = 0, height = 0;
  function releaseOutputs() {
    for (const color of outputs) color.texture.destroy();
    outputs.length = 0;
  }
  return {
    next(source: any, w: number, h: number, sceneView: any) {
      if (sceneView) {
        if (source !== sceneView) return sceneView;
        return (composite ??= create(w, h)).view;
      }
      if (w !== width || h !== height) {
        releaseOutputs();
        width = w;
        height = h;
      }
      const slot = source === outputs[0]?.view ? 1 : 0;
      return (outputs[slot] ??= create(w, h)).view;
    },
    graphInput(view: any) {
      const output = outputs.find(color => color.view === view);
      if (output) return output.texture;
      releaseOutputs();
      return composite?.view === view ? composite?.texture : null;
    },
    release() {
      releaseOutputs();
      composite?.texture.destroy();
      composite = null;
    },
  };
}
function wgpuCreatePostRenderGraphManager(device: any, presentationFormat: string, targetFormat: string) {
  var executor: any = null, planKey = "";
  function otherColorView(input: any) {
    const first = executor?.getView("post-step-0");
    return first === input ? executor.getView("post-step-1") : first;
  }
  function dispose() { executor?.dispose?.(); executor = null; planKey = ""; }
  return {
    ensure: function(effects: any[], scaledW: number, scaledH: number, canvasW: number, canvasH: number, inlineTiming: boolean, directDisabled: boolean): boolean {
      const rgApi = (globalThis as any).window?.__gosx_scene3d_rendergraph_wgpu_api;
      if (!effects?.length || typeof rgApi?.compile !== "function" || typeof rgApi.createExecutor !== "function") { dispose(); return false; }
      var built = wgpuBuildPostRenderGraphSpec(effects, { targetFormat: targetFormat, presentationFormat: presentationFormat, scaledW: scaledW, scaledH: scaledH, canvasW: canvasW, canvasH: canvasH, directDisabled: directDisabled });
      if (!executor || executor.isDisposed() || planKey !== built.key) {
        dispose(); executor = rgApi.createExecutor(device, rgApi.compile(built.spec, scaledW, scaledH), { host: { inlineTiming: inlineTiming }, labelPrefix: "gosx-post-rg-" });
        planKey = built.key;
      } else executor.resize(scaledW, scaledH);
      return Boolean(executor);
    },
    setExternals(sceneInputView: any, finalView: any, sceneTexture: any, finalTexture: any) {
      executor?.setExternal("scene-input", { view: sceneInputView, texture: sceneTexture });
      // The pipeline guard owns this placeholder until replay acquires the canvas.
      const deferred = finalView && finalView === device.__gosxPipelineGuard?.canvasView;
      executor?.setExternal("final-output", deferred ? null : { view: finalView, texture: finalTexture });
    },
    outputViewForPass: (_index: number, current: any, final: any, direct: boolean) =>
      direct ? final : otherColorView(current),
    otherColorView,
    bloomTargets: function(passIndex: number): { aView: any; bView: any } | null {
      if (!executor) return null;
      var aView = executor.getView("bloom-a-" + passIndex), bView = executor.getView("bloom-b-" + passIndex);
      return aView && bView ? { aView: aView, bView: bView } : null;
    },
    stats: () => executor?.getSlotStats() ?? null, dispose,
  };
}
// AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) for WebGPU postfx.
var WGSL_POST_RCAS_FRAGMENT = `struct RCASParams { strength: f32, clampLimit: f32, texelX: f32, texelY: f32 };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: RCASParams;
fn rcasScale(c: vec3f) -> f32 { return max(1.0, max(c.r, max(c.g, c.b))); }
fn rcasTap(p: vec2i, mx: vec2i, s: f32) -> vec3f { return clamp(textureLoad(inputTex, clamp(p, vec2i(0), mx), 0).rgb / s, vec3f(0.0), vec3f(1.0)); }
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {
let dm = vec2i(textureDimensions(inputTex)); let mx = dm - vec2i(1); let px = clamp(vec2i(uv * vec2f(dm)), vec2i(0), mx); let cR = textureLoad(inputTex, px, 0);
let s = rcasScale(cR.rgb);
let c = clamp(cR.rgb / s, vec3f(0.0), vec3f(1.0));
let n = rcasTap(px + vec2i(0, -1), mx, s); let south = rcasTap(px + vec2i(0, 1), mx, s); let w = rcasTap(px + vec2i(-1, 0), mx, s); let e = rcasTap(px + vec2i(1, 0), mx, s);
let mn4 = min(min(n, south), min(w, e)); let mx4 = max(max(n, south), max(w, e)); let mn5 = min(mn4, c); let mx5 = max(mx4, c);
let hitMin = mn5 / max(4.0 * mx4, vec3f(1e-4)); let hitMax = (vec3f(1.0) - mx5) / max(4.0 * (vec3f(1.0) - mn4), vec3f(1e-4)); let lobe3 = min(hitMin, hitMax);
let lm = clamp(0.25 - 0.18 * clamp(params.clampLimit, 0.0, 1.0), 0.04, 0.25); let lb = max(-lm, -min(lobe3.r, min(lobe3.g, lobe3.b)));
let wt = clamp(lb * clamp(params.strength, 0.0, 1.0), -0.24, 0.0); let sharpened = (c + wt * (n + south + w + e)) / (1.0 + 4.0 * wt);
return vec4f(max(sharpened * s, vec3f(0.0)), cR.a); }`;
function wgpuPostfxRCASFragment(): string { return WGSL_POST_RCAS_FRAGMENT; }
function wgpuPostfxRCASParams(effect: any, width: number, height: number): Float32Array {
  return new Float32Array([Math.max(0, Math.min(1, sceneNumber(effect?.strength, 0.5))), Math.max(0, Math.min(1, sceneNumber(effect?.clamp, 0.25))), 1 / Math.max(1, width || 1), 1 / Math.max(1, height || 1)]);
}
var WGSL_POST_DOF_PASSTHROUGH = "@group(0) @binding(0) var inputTex: texture_2d<f32>;\n@group(0) @binding(1) var inputSamp: sampler;\n" +
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSampleLevel(inputTex, inputSamp, uv, 0.0); }";
function wgpuPostfxDOFFragment(): string { return (window as any).__gosx_scene3d_postfx_webgpu_api?.dofFragment || WGSL_POST_DOF_PASSTHROUGH; }
function wgpuPostfxDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  return (window as any).__gosx_scene3d_postfx_webgpu_api?.dofParams?.(effect, camera, width, height) ?? new Float32Array(8);
}
function wgpuPostBloomScale(scale: number): number {
  return scale > 0 && scale <= 1 ? scale : 0.5;
}
interface WGPUPostfxComposePresentation {
  colorSpace?: string;
  toneMappingMode?: string;
  edrHeadroom?: number;
}
interface WGPUPostfxToneMappingEffect {
  mode?: unknown;
  exposure?: unknown;
  contrast?: unknown;
  colorSpace?: string;
  toneMappingMode?: string;
  edrHeadroom?: unknown;
  encodeSRGB?: unknown;
  clampNegative?: unknown;
  forceAlphaOne?: unknown;
}
function wgpuPostfxComposePresentUniforms(
  effect: WGPUPostfxToneMappingEffect | null | undefined,
  presentation?: WGPUPostfxComposePresentation | null,
): number[] {
  const mode = sceneWebGPUToneMapMode(effect?.mode);
  const exposure = sceneNumber(effect?.exposure, 1.0);
  const contrast = sceneNumber(effect?.contrast, 1.0);
  const colorSpace = sceneWebGPUCanvasColorSpace(presentation?.colorSpace ?? effect?.colorSpace);
  const toneMappingMode = sceneWebGPUCanvasToneMappingMode(presentation?.toneMappingMode ?? effect?.toneMappingMode);
  const rawHeadroom = effect?.edrHeadroom !== undefined ? effect.edrHeadroom : presentation?.edrHeadroom;
  const edrHeadroom = sceneWebGPUCanvasEDRHeadroom(toneMappingMode, rawHeadroom);
  const gamutMode = sceneWebGPUNormalizeGamutMode(colorSpace);
  const encodeSRGB = effect?.encodeSRGB === false || effect?.encodeSRGB === 0 ? 0 : 1;
  const clampNegative = effect?.clampNegative === true || effect?.clampNegative === 1 ? 1 : 0;
  const forceAlphaOne = effect?.forceAlphaOne === true || effect?.forceAlphaOne === 1 ? 1 : 0;
  return [
    0, 0, 0, 0,
    mode, exposure, contrast, edrHeadroom,
    encodeSRGB, clampNegative, forceAlphaOne, gamutMode,
  ];
}
