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
function wgpuPostfxTemporalAA(resources: () => any) {
  return wgpuPostfxModule("temporalAA", { prepare: function() {}, beginFrame: function() { return false; },
    resolve: function(_encoder: any, effects: any[]) { return effects; }, capturePreviousSkins: function() {}, velocityView: function(): any { return null; },
    reconstructedView: function(): any { return null; },
    selectDepthView: function(main: any) { return main; },
    stats: function() { return { taaActive: 0, taaHistoryValid: 0, taaMovers: 0, taaResets: 0 }; }, dispose: function() {} }, resources);
}
function wgpuPostfxAutoExposure(resources: () => any) {
  return wgpuPostfxModule("autoExposure", { prepare: function() {}, apply: function() { return false; },
    stats: function() { return { autoExposure: 0, autoExposureLuminance: 0 }; }, dispose: function() {} }, resources);
}
function wgpuPostfxGTAO(resources: () => any) {
  return wgpuPostfxModule("gtao", { prepare: function() {}, aoView: function(): any { return null; },
    apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxSSR(resources: () => any) {
  return wgpuPostfxModule("ssr", { prepare: function() {}, apply: function() { return false; }, dispose: function() {} }, resources);
}
function wgpuPostfxWBOIT(resources: () => any) {
  return wgpuPostfxModule("wboit", { prepare: function() {}, pipelineTargets: function(): any[] { return []; },
    beginAccumulationPass: function(): any { return null; }, resolve: function() { return false; },
    views: function() { return { accumView: null as any, revealView: null as any }; }, dispose: function() {} }, resources);
}
function wgpuIsVolumetricEffect(effect: any, _env?: any): boolean {
  if (!effect || typeof effect !== "object") return false;
  var kind = effect.kind;
  if (kind === "volumetrics" || kind === "volumetricFog" || kind === "volumetricClouds" || kind === "volumetric") return true;
  if (kind === "atmosphere") {
    return Boolean(effect.volumetric || effect.volumetricFog || effect.volumetrics || effect.volumetricClouds);
  }
  return false;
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
    out.push({
      kind: kind,
      position: [sceneNumber(l.x, 0), sceneNumber(l.y, 0), sceneNumber(l.z, 0)],
      direction: [sceneNumber(l.directionX, 0), sceneNumber(l.directionY, -1), sceneNumber(l.directionZ, 0)],
      color: wgpuClampColorVec3(l.color, [1, 1, 1]),
      intensity: Math.min(1000, Math.max(0, sceneNumber(l.intensity, 1))),
      range: Math.min(2000, Math.max(0.1, sceneNumber(l.range, 25))),
      spotAngle: Math.min(Math.PI, Math.max(0.05, sceneNumber(l.angle, Math.PI * 0.25))),
    });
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
  var impl: any = null;
  var prevViewProj: Float32Array | null = null;
  return {
    prepare: function(outputFormat: string = "rgba16float") {
      var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_volumetrics_wgpu_api : null;
      if (!impl && api && typeof api.createVolumetrics === "function") impl = api.createVolumetrics(resources, {});
      if (impl && typeof impl.prepare === "function") impl.prepare(outputFormat);
    },
    apply: function(encoder: any, inputView: any, depthView: any, outputView: any, effect: any, camera: any, ctx: any, outputFormat: string = "rgba16float"): boolean {
      var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_volumetrics_wgpu_api : null;
      if (!impl && api && typeof api.createVolumetrics === "function") {
        impl = api.createVolumetrics(resources, { host: { inlineTiming: Boolean(ctx && ctx.inlineTiming) } });
      }
      if (!impl) return false;
      var vp = ctx && ctx.viewProj ? new Float32Array(ctx.viewProj) : null;
      var invFn = typeof sceneAtmosphereInverse === "function"
        ? sceneAtmosphereInverse
        : (typeof window !== "undefined" && typeof (window as any).sceneAtmosphereInverse === "function" ? (window as any).sceneAtmosphereInverse : null);
      var invVP = vp && invFn ? invFn(vp) : null;
      var updated = impl.update(encoder, {
        host: { inlineTiming: Boolean(ctx && ctx.inlineTiming) },
        config: wgpuBuildVolumetricConfig(effect, ctx),
        invViewProj: invVP || undefined,
        prevViewProj: (prevViewProj || vp) || undefined,
        cameraPos: camera ? [sceneNumber(camera.x, 0), sceneNumber(camera.y, 0), sceneNumber(camera.z, 0)] : [0, 0, 0],
      });
      if (vp) prevViewProj = vp;
      if (!updated) return false;
      return Boolean(impl.composite(encoder, inputView, depthView, outputView, { outputFormat: outputFormat }));
    },
    gridSize: function(): [number, number, number] { return impl && typeof impl.gridSize === "function" ? impl.gridSize() : [0, 0, 0]; },
    dispose: function() {
      if (impl && typeof impl.dispose === "function") impl.dispose();
      impl = null;
      prevViewProj = null;
    },
  };
}

function wgpuBuildPostRenderGraphSpec(effects: any[], opts: { targetFormat: string; presentationFormat: string; scaledW: number; scaledH: number; canvasW: number; canvasH: number; directDisabled: boolean }): { key: string; spec: any } {
  var targets: any[] = [
    { name: "scene-input", format: opts.targetFormat, lifetime: "external", scale: 1 },
    { name: "final-output", format: opts.presentationFormat, lifetime: "external", width: opts.canvasW, height: opts.canvasH },
  ];
  var passes: any[] = [];
  var keyParts: string[] = [opts.targetFormat, opts.presentationFormat];
  var currentName = "scene-input";
  var wroteFinal = false;

  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i] || {};
    var direct = wgpuPostCanPresent(eff.kind, opts.scaledW, opts.scaledH, opts.canvasW, opts.canvasH, opts.presentationFormat, i === effects.length - 1, opts.directDisabled);
    var outName = direct ? "final-output" : "post-step-" + i;
    if (!direct) {
      targets.push({ name: outName, format: opts.targetFormat, lifetime: "transient", scale: 1 });
    }
    var isLegacyBloom = eff.kind === "bloom" && eff.mode !== "mip";
    var bloomScale = isLegacyBloom ? ((eff.scale > 0 && eff.scale <= 1) ? eff.scale : 0.5) : 0;
    keyParts.push((eff.kind || "") + ":" + (eff.mode || "") + ":" + (direct ? 1 : 0) + ":" + bloomScale);
    if (isLegacyBloom) {
      var ba = "bloom-a-" + i, bb = "bloom-b-" + i;
      targets.push({ name: ba, format: opts.targetFormat, lifetime: "transient", scale: bloomScale });
      targets.push({ name: bb, format: opts.targetFormat, lifetime: "transient", scale: bloomScale });
      passes.push({ name: "bloom-" + i + "-bright", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: ba, access: "write" }] });
      passes.push({ name: "bloom-" + i + "-blur-h", kind: "copy", edges: [{ target: ba, access: "read" }, { target: bb, access: "write" }] });
      passes.push({ name: "bloom-" + i + "-blur-v", kind: "copy", edges: [{ target: bb, access: "read" }, { target: ba, access: "write" }] });
      passes.push({ name: "bloom-" + i + "-composite", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: ba, access: "read" }, { target: outName, access: "write" }] });
    } else {
      passes.push({ name: "post-pass-" + i, kind: "copy", edges: [{ target: currentName, access: "read" }, { target: outName, access: "write" }] });
    }
    currentName = outName;
    if (direct) wroteFinal = true;
  }
  if (!wroteFinal && effects.length > 0) {
    passes.push({ name: "post-present", kind: "copy", edges: [{ target: currentName, access: "read" }, { target: "final-output", access: "write" }] });
  }
  return { key: keyParts.join("|"), spec: { targets: targets, passes: passes, outputs: ["final-output"] } };
}

function wgpuCreatePostRenderGraphManager(device: any, presentationFormat: string, targetFormat: string) {
  var executor: any = null;
  var planKey = "";
  var stepCount = 0;

  function dispose() {
    if (executor && typeof executor.dispose === "function") executor.dispose();
    executor = null;
    planKey = "";
    stepCount = 0;
  }

  return {
    ensure: function(effects: any[], scaledW: number, scaledH: number, canvasW: number, canvasH: number, inlineTiming: boolean, directDisabled: boolean): boolean {
      var rgApi = typeof window !== "undefined" ? (window as any).__gosx_scene3d_rendergraph_wgpu_api : null;
      if (!rgApi || typeof rgApi.compile !== "function" || typeof rgApi.createExecutor !== "function" || !effects || effects.length === 0) {
        dispose();
        return false;
      }
      var built = wgpuBuildPostRenderGraphSpec(effects, { targetFormat: targetFormat, presentationFormat: presentationFormat, scaledW: scaledW, scaledH: scaledH, canvasW: canvasW, canvasH: canvasH, directDisabled: directDisabled });
      if (!executor || executor.isDisposed() || planKey !== built.key) {
        dispose();
        var plan = rgApi.compile(built.spec, scaledW, scaledH);
        executor = rgApi.createExecutor(device, plan, { host: { inlineTiming: inlineTiming }, labelPrefix: "gosx-post-rg-" });
        planKey = built.key;
        stepCount = effects.length;
      } else {
        executor.resize(scaledW, scaledH);
      }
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
      var view = executor.getView("post-step-" + passIndex);
      if (view && view !== currentTexView) return view;
      for (var k = 0; k < stepCount; k++) {
        var alt = executor.getView("post-step-" + k);
        if (alt && alt !== currentTexView) return alt;
      }
      return view;
    },
    otherColorView: function(sourceView: any): any {
      if (!executor) return null;
      for (var k = 0; k < stepCount; k++) {
        var view = executor.getView("post-step-" + k);
        if (view && view !== sourceView) return view;
      }
      return null;
    },
    bloomTargets: function(passIndex: number): { aView: any; bView: any } | null {
      if (!executor) return null;
      var aView = executor.getView("bloom-a-" + passIndex);
      var bView = executor.getView("bloom-b-" + passIndex);
      return aView && bView ? { aView: aView, bView: bView } : null;
    },
    stats: function() { return executor ? executor.getSlotStats() : null; },
    dispose: dispose,
  };
}

// AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) for WebGPU postfx.
// Matches getPostParamsLayout(): binding 0 inputTex, binding 1 inputSamp, binding 2 params.
var WGSL_POST_RCAS_FRAGMENT = [
  "struct RCASParams { strength: f32, clampLimit: f32, texelX: f32, texelY: f32 };",
  "@group(0) @binding(0) var inputTex: texture_2d<f32>;",
  "@group(0) @binding(1) var inputSamp: sampler;",
  "@group(0) @binding(2) var<uniform> params: RCASParams;",
  "fn rcasCompress(c: vec3f) -> vec3f {",
  "    let l = max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0);",
  "    return c / (1.0 + max(0.0, l - 1.0));",
  "}",
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "    let dims = vec2i(textureDimensions(inputTex));",
  "    let px = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - vec2i(1));",
  "    let cRaw = textureLoad(inputTex, px, 0);",
  "    let c = clamp(rcasCompress(cRaw.rgb), vec3f(0.0), vec3f(1.0));",
  "    let n = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0, -1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let s = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(0,  1), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let w = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i(-1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let e = clamp(rcasCompress(textureLoad(inputTex, clamp(px + vec2i( 1, 0), vec2i(0), dims - vec2i(1)), 0).rgb), vec3f(0.0), vec3f(1.0));",
  "    let min4 = min(min(n, s), min(w, e));",
  "    let max4 = max(max(n, s), max(w, e));",
  "    let min5 = min(min4, c);",
  "    let max5 = max(max4, c);",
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

function wgpuPostfxRCASFragment(): string {
  return WGSL_POST_RCAS_FRAGMENT;
}
function wgpuPostfxRCASParams(effect: any, width: number, height: number): Float32Array {
  var s = typeof sceneNumber === "function" ? sceneNumber(effect && effect.strength, 0.5) : 0.5;
  var c = typeof sceneNumber === "function" ? sceneNumber(effect && effect.clamp, 0.25) : 0.25;
  return new Float32Array([
    Math.max(0, Math.min(1, s)),
    Math.max(0, Math.min(1, c)),
    1 / Math.max(1, width || 1),
    1 / Math.max(1, height || 1),
  ]);
}
// Without the chunk a "dof" effect copies its input.
var WGSL_POST_DOF_PASSTHROUGH = "@group(0) @binding(0) var inputTex: texture_2d<f32>;\n@group(0) @binding(1) var inputSamp: sampler;\n" +
  "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSampleLevel(inputTex, inputSamp, uv, 0.0); }";
function wgpuPostfxDOFFragment(): string {
  var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
  return api && api.dofFragment || WGSL_POST_DOF_PASSTHROUGH;
}
function wgpuPostfxDOFParams(effect: any, camera: any, width: number, height: number): Float32Array {
  var api = (window as any).__gosx_scene3d_postfx_webgpu_api;
  return api && api.dofParams ? api.dofParams(effect, camera, width, height) : new Float32Array(8);
}
