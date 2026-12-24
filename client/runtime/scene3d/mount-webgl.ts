// mount-webgl.ts — WebGL renderer factory resolution and the lazy WebGL chunk loader.
// @ts-check
//
// A WebGPU-capable browser never runs the loader. It fetches
// bootstrap-feature-scene3d-webgl.js when the selection order in 20a puts
// WebGL first, and again when the WebGPU fallback ladder steps down to WebGL
// after a device loss.
//
// Depends on 20a for the selection verdict.

/**
 * @typedef {object} GoSXSceneWebGLMountHost
 * @property {(canvas: HTMLCanvasElement, props: object, capability: object) => object|null} create
 * @property {() => Promise<object|null>} load
 */


  // --------------------------------------------------------------------------
  // WebGL renderer factory resolution
  // --------------------------------------------------------------------------
  //
  // 16-scene-webgl.js moved into the lazily fetched
  // bootstrap-feature-scene3d-webgl.js chunk, so its factories are no longer
  // lexically in scope here. Two resolutions exist, and both must keep
  // working:
  //
  //   1. bootstrap.js (the monolith) keeps 16-scene-webgl.js inline, so the
  //      lexical binding is present and wins.
  //   2. The split scene3d chunk reads the factory the WebGL chunk published
  //      on window.__gosx_scene3d_webgl_api. It is null until the chunk lands.
  //
  // Use sceneWebGLRendererFactory as the readiness test. Never test
  // sceneLegacyWebGLRendererFactory: that returns the legacy vertex-colour
  // renderer, and treating it as "WebGL is ready" would silently downgrade a
  // PBR scene.
  function sceneWebGLChunkAPI() {
    return typeof window !== "undefined" && window.__gosx_scene3d_webgl_api
      ? window.__gosx_scene3d_webgl_api
      : null;
  }

  function sceneWebGLChunkFunction(name: string) {
    const api = sceneWebGLChunkAPI();
    return api && typeof api[name] === "function" ? api[name] : null;
  }

  // sceneLegacyWebGLRendererFactory resolves the legacy vertex-colour
  // renderer. It lived in 10-runtime-scene-core.js, so this file used to call
  // it lexically. It now ships in 16e-scene-webgl-legacy.ts inside the WebGL
  // chunk, which lands after this file, so the lookup must happen at call
  // time. 16e assigns the function onto window.__gosx_scene3d_api when it
  // runs; bootstrap.js keeps the lexical binding and wins first.
  function sceneLegacyWebGLRendererFactory() {
    if (typeof createSceneWebGLRenderer === "function") {
      return createSceneWebGLRenderer;
    }
    const api = typeof window !== "undefined" ? window.__gosx_scene3d_api : null;
    return api && typeof api.createSceneWebGLRenderer === "function"
      ? api.createSceneWebGLRenderer
      : null;
  }

  function sceneWebGLRendererFactory() {
    if (typeof createScenePBRRendererOrFallback === "function") {
      return createScenePBRRendererOrFallback;
    }
    return sceneWebGLChunkFunction("createScenePBRRendererOrFallback");
  }

  function sceneWaterWebGLRendererFactory() {
    if (typeof createSceneWaterRendererWebGL === "function") {
      return createSceneWaterRendererWebGL;
    }
    return sceneWebGLChunkFunction("createSceneWaterRendererWebGL");
  }

  function sceneWebGLInitialProgramAPI() {
    return {
      createContext: typeof createScenePBRContext === "function"
        ? createScenePBRContext
        : sceneWebGLChunkFunction("createScenePBRContext"),
      prepare: typeof prepareScenePBRInitialRenderer === "function"
        ? prepareScenePBRInitialRenderer
        : sceneWebGLChunkFunction("prepareScenePBRInitialRenderer"),
      discard: typeof discardScenePBRInitialPrograms === "function"
        ? discardScenePBRInitialPrograms
        : sceneWebGLChunkFunction("discardScenePBRInitialPrograms"),
    };
  }

  function createSceneWebGLResult(canvas: any, props: any, capability: any, fallbackReason: any) {
    // Water scenes that land on WebGL (e.g. after a WebGPU device loss /
    // watchdog fallback, or any inline webgl selection) must render via the
    // WebGL2 water runtime, not the generic PBR path which cannot draw the
    // simulation.
    if (sceneFirstWaterEntry(props)) {
      var waterResult = createSceneWaterWebGLResult(canvas, props, capability, fallbackReason);
      if (waterResult) {
        return waterResult;
      }
      // A generic PBR/WebGL renderer cannot draw the water simulation. Return
      // an explicit unsupported result so callers never mistake a valid GL
      // context and a blank generic scene for a working water backend.
      return {
        renderer: null as any,
        fallbackReason: fallbackReason || "",
        unsupportedReason: "water-webgl2-unavailable",
      };
    }
    const pbrFactory = fallbackReason === "webgl-shader-failed" ? null : sceneWebGLRendererFactory();
    if (pbrFactory) {
      const initialAPI = sceneWebGLInitialProgramAPI();
      const gl = initialAPI.createContext
        ? initialAPI.createContext(canvas, props, capability)
        : (typeof canvas.getContext === "function" ? canvas.getContext("webgl2", {
            alpha: sceneCanvasAlpha(props),
            premultipliedAlpha: sceneCanvasAlpha(props),
            antialias: sceneWebGLAntialias(props, capability),
            depth: true,
            powerPreference: capability.lowPower || capability.tier === "constrained" ? "low-power" : "high-performance",
          }) : null);
      if (gl) {
        const pbrRenderer = pbrFactory(gl, canvas, {});
        if (pbrRenderer) { return { renderer: pbrRenderer, fallbackReason: fallbackReason, degraded: [] as any }; }
      }
    }
    const legacyFactory = sceneLegacyWebGLRendererFactory();
    if (!legacyFactory) {
      return null;
    }
    const webglRenderer = legacyFactory(canvas, {
      antialias: sceneWebGLAntialias(props, capability, true),
      powerPreference: capability.lowPower || capability.tier === "constrained" ? "low-power" : "high-performance",
    });
    return webglRenderer ? { renderer: webglRenderer, fallbackReason: fallbackReason, degraded: [] } : null;
  }

  function sceneFirstWaterEntry(props: any) {
    var scene = props?.scene || props;
    var systems = scene && Array.isArray(scene.waterSystems) ? scene.waterSystems : null;
    if (!systems || !systems.length) return null;
    return systems[0] || null;
  }

  function sceneFallbackProps(props: any, state: any, reason: string) {
    if (reason !== "webgpu-water-chunk-failed") return props;
    return { ...props, scene: { ...(props.scene || props), waterSystems: state.waterSystems } };
  }

  async function prepareSceneInitialWebGLRenderer(canvas: any, props: any, capability: any, state: any, isCurrent: any) {
    if (sceneFirstWaterEntry(props) || !sceneMountWantsWebGLFirst(props, capability)) return null;
    const api = sceneWebGLInitialProgramAPI();
    if (!api.prepare) return null;
    try {
      return await api.prepare(canvas, props, capability, {
        state,
        isCurrent,
      });
    } catch (error) {
      console.warn("[gosx] failed to prepare initial Scene3D shaders:", error && (error as Error).message ? (error as Error).message : error);
      return null;
    }
  }

  function discardSceneInitialWebGLRenderer(preparation: any) {
    if (!preparation || !preparation.gl || !preparation.owner) return;
    const api = sceneWebGLInitialProgramAPI();
    if (api.discard) api.discard(preparation.gl, preparation.owner);
  }

  function sceneWebGLAntialias(props: any, capability: any, ignorePost: any = false) {
    var caps = capability || {};
    var requestedSamples = Math.max(0, Math.floor(sceneNumber(props && props.msaaSamples, 0)));
    if (requestedSamples > 1) return true;
    if (requestedSamples === 1) return false;
    var tierDefault = caps.tier === "full" && !caps.lowPower && !caps.reducedData;
    var scene = props && props.scene || {};
    var effects = scene.postEffects || scene.postFX || props && (props.postEffects || props.postFX);
    if (!ignorePost && Array.isArray(effects) && effects.length && !sceneBool(props && props.deferPostFX, sceneBool(props && props.progressivePostFX, false))) return false;
    return sceneBool(props && props.antialias, tierDefault);
  }

  // Build water after capability fallback or device loss.
  function createSceneWaterWebGLResult(canvas: any, props: any, capability: any, fallbackReason: any) {
    var waterFactory = sceneWaterWebGLRendererFactory();
    if (!waterFactory) return null;
    var entry = sceneFirstWaterEntry(props);
    if (!entry) return null;
    var initialAPI = sceneWebGLInitialProgramAPI();
    var sceneDoc = props?.scene || props;
    var environment = sceneDoc?.environment || props?.environment;
    var waterOnly = !(Array.isArray(sceneDoc?.models) && sceneDoc.models.length || environment && (environment.sky || environment.ocean));
    var gl = initialAPI.createContext ? initialAPI.createContext(canvas, props, capability, props?.canvasAlpha === true, waterOnly) : typeof canvas.getContext === "function" ? canvas.getContext("webgl2", {
      alpha: props?.canvasAlpha === true, premultipliedAlpha: props?.canvasAlpha === true, antialias: sceneWebGLAntialias(props, capability, waterOnly), depth: true,
      powerPreference: capability && (capability.lowPower || capability.tier === "constrained") ? "low-power" : "high-performance",
    }) : null;
    if (!gl) return null;
    var renderer = null;
    try {
      renderer = waterFactory(gl, canvas, entry);
    } catch (e) {
      try { console.warn("[gosx] WebGL water renderer failed:", e); } catch (_e) {}
      return null;
    }
    if (!renderer) return null;
    // Create the shared world target when either initial or live scene state
    // needs it. Keeping the water renderer alone is sufficient until then.
    var waterRenderer = renderer, worldRenderer: any = null, worldFailed = false;
    function ensureWorld() {
      if (worldRenderer || worldFailed) return;
      worldRenderer = sceneWebGLRendererFactory()?.(gl, canvas, {});
      if (!worldRenderer || typeof worldRenderer.renderSurfaces !== "function") {
        if (worldRenderer) worldRenderer.dispose();
        worldRenderer = null; worldFailed = true;
        return;
      }
      Object.assign(waterRenderer, {
        pollPerformanceSample: worldRenderer.pollPerformanceSample, getPerformanceTimingStatus: worldRenderer.getPerformanceTimingStatus,
        getFrameTiming: worldRenderer.getFrameTiming, suppressedPostFXAddsFXAA: worldRenderer.suppressedPostFXAddsFXAA,
        drawnPostEffects: worldRenderer.drawnPostEffects, screenFX: worldRenderer.screenFX,
      });
    }
    if (Array.isArray(sceneDoc?.models) && sceneDoc.models.length || environment && (environment.sky || environment.ocean)) ensureWorld();
    var compositeMS = 0;
    renderer = {
      __proto__: waterRenderer,
      get isWaterWorldComposite() { return Boolean(worldRenderer); },
      getFailureReason: function() {
        return worldFailed ? "webgl-unavailable" : waterRenderer.getFailureReason?.() || worldRenderer?.getFailureReason?.() || "";
      },
      //
      render: function(bundle: any, viewport: any, frameMeta: any) {
        if (bundle.environment && (bundle.environment.sky || bundle.environment.ocean)) ensureWorld();
        if (!worldRenderer) return worldFailed ? "failed" : waterRenderer.render(bundle, viewport, frameMeta);
        var started = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
        var waterOutcome = "pending";
        var worldOutcome = worldRenderer.render(bundle, viewport, Object.assign({}, frameMeta, {
          compositeOverWater: false,
          //
          compositeBeforePost: function(target: any) {
            waterOutcome = waterRenderer.render(bundle, viewport, Object.assign({}, frameMeta, {
              compositeWorld: true, clearComposite: false, background: bundle.background, renderTarget: target,
            }));
            worldRenderer.renderSurfaces(bundle, target);
          },
        }));
        compositeMS = Math.max(0.01, (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - started);
        // The outer renderer owns the complete composition. A submitted world
        // pass cannot acknowledge a missing/pending water pass, nor vice versa.
        return worldOutcome === "submitted" ? waterOutcome : worldOutcome;
      },
      diagnostics: function() {
        var world = worldRenderer?.diagnostics?.() || {};
        return Object.assign({}, waterRenderer.diagnostics?.() || {}, {
          world: world, ibl: world.ibl || null, compositeCPUFrameMS: compositeMS,
        });
      },
      iblStatus: function() { return worldRenderer?.iblStatus?.() || null; },
      prepareFirstFrame: function(bundle: any, viewport: any, frameMeta: any) { worldRenderer?.prepareFirstFrame?.(bundle, viewport, frameMeta); waterRenderer.prepareFirstFrame?.(bundle, viewport, frameMeta); },
      resize: function(viewport: any) {
        worldRenderer?.resize?.(viewport);
        waterRenderer.resize?.(viewport);
      },
      dispose: function() { waterRenderer.dispose(); worldRenderer?.dispose(); },
    };
    try {
      if (typeof window !== "undefined") {
        window.__gosx_scene3d_webgl_water = true;
      }
    } catch (_e) {}
    //
    return { renderer: renderer, fallbackReason: fallbackReason || "", degraded: [] as any };
  }

  // sceneWaterWebGLAutoResult is the real A3 capability-gate selection: for a
  // water scene whose active backend resolves to WebGL (because WebGPU is
  // unavailable, failed the probe, or its device was lost), render the water on
  // the WebGL2 water runtime instead of the generic PBR path (which cannot draw
  // the simulation). Returns null when WebGPU will render the scene — WebGPU
  // stays primary — or when this is not a water scene.
  function sceneMountWebGPUAvailable(capability: any) {
    return capability?.webgpuWaterReady !== false && typeof sceneWebGPUAvailable === "function" && sceneWebGPUAvailable();
  }

  function sceneWaterWebGLAutoResult(canvas: any, props: any, capability: any) {
    if (!sceneFirstWaterEntry(props)) return null;
    var webgpuAvail = sceneMountWebGPUAvailable(capability);
    var backendCaps = sceneBackendCapsOf(props);
    var verdict = chooseSceneBackend(backendCaps, {
      requireWebGL: sceneRequiresWebGL(props),
      forceWebGL: sceneForcesWebGL(props),
      preferCanvas: sceneBool(props && props.preferCanvas, false),
      preferWebGPU: sceneCapabilityWebGPUPreference(props, capability) === "prefer",
    }, { webgpu: webgpuAvail, webgl: true });
    if (!verdict) return null;
    // WebGPU stays primary: defer to the normal path when WebGPU is the
    // resolved + available backend.
    if (verdict.backend === "webgpu" && webgpuAvail) return null;
    // Only intercept when WebGL2 is the active backend for this water scene.
    if (verdict.backend !== "webgl") return null;
    var result = createSceneWaterWebGLResult(canvas, props, capability, verdict.fallbackReason || "webgpu-unavailable");
    if (result) {
      result.degraded = (verdict.degraded || []).concat(result.degraded || []);
      return result;
    }
    return {
      renderer: null as any,
      fallbackReason: verdict.fallbackReason || "webgpu-unavailable",
      unsupportedReason: "water-webgl2-unavailable",
    };
  }

  function createSceneRenderer(canvas: any, props: any, capability: any) {
    // A3: real capability-gate fallback. For a water scene whose backend
    // resolves to WebGL (WebGPU unavailable / probe-failed / device lost), use
    // the WebGL2 water runtime up front so the registry/inline paths don't grab
    // the generic PBR renderer. WebGPU-capable sessions skip this (returns null)
    // and keep WebGPU primary.
    const autoWater = sceneWaterWebGLAutoResult(canvas, props, capability);
    if (autoWater) {
      return autoWater;
    }
    const registryResult = createSceneRendererFromRegistry(canvas, props, capability);
    if (registryResult) {
      return registryResult;
    }

    const webglPreference = sceneCapabilityWebGLPreference(props, capability);
    const webgpuPreference = sceneCapabilityWebGPUPreference(props, capability);
    const webgpuAvail = sceneMountWebGPUAvailable(capability);
    const prefs = {
      requireWebGL: sceneRequiresWebGL(props),
      forceWebGL: sceneForcesWebGL(props),
      preferCanvas: sceneBool(props && props.preferCanvas, false),
      preferWebGPU: webgpuPreference === "prefer",
    };
    const backendCaps = sceneBackendCapsOf(props);
    const verdict = chooseSceneBackend(backendCaps, prefs, { webgpu: webgpuAvail, webgl: true });
    if (verdict) {
      if (verdict.backend === "webgpu" && webgpuAvail && typeof createSceneWebGPURendererOrFallback === "function") {
        const gpuRenderer = createSceneWebGPURendererOrFallback(canvas, sceneWebGPUOptions(props, capability));
        if (gpuRenderer) {
          return { renderer: gpuRenderer, fallbackReason: verdict.fallbackReason || "", degraded: verdict.degraded || [] };
        }
      }
      if (verdict.backend === "webgl" || (verdict.backend === "webgpu" && !webgpuAvail)) {
        const fallback = verdict.backend === "webgpu" ? "webgpu-unavailable" : (verdict.fallbackReason || "");
        const result = createSceneWebGLResult(canvas, props, capability, fallback);
        return result ? Object.assign({}, result, { degraded: verdict.degraded || [] }) : null;
      }
      if (verdict.backend === "canvas2d") {
        if (sceneRequiresWebGL(props)) { return null; }
        const ctx2d = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!ctx2d) { return null; }
        return { renderer: createSceneCanvasRenderer(ctx2d, canvas), fallbackReason: sceneRendererFallbackReason(props, capability, "canvas"), degraded: [] };
      }
      return null;
    }
    const webgpuFeatureGap = sceneNeedsWebGLForWebGPUCoverage(props);
    if (webgpuPreference === "prefer" && !webgpuFeatureGap && webgpuAvail && typeof createSceneWebGPURendererOrFallback === "function") {
      var gpuRenderer = createSceneWebGPURendererOrFallback(canvas, sceneWebGPUOptions(props, capability));
      if (gpuRenderer) {
        return {
          renderer: gpuRenderer,
          fallbackReason: "",
        };
      }
    }
    if (webglPreference === "prefer" || webglPreference === "force") {
      const webglResult = createSceneWebGLResult(canvas, props, capability, webgpuFeatureGap ? "webgpu-feature-gap" : "");
      if (webglResult) { return webglResult; }
    }
    if (sceneRequiresWebGL(props)) {
      return null;
    }
    const ctx2d = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx2d) {
      return null;
    }
    return {
      renderer: createSceneCanvasRenderer(ctx2d, canvas),
      fallbackReason: sceneRendererFallbackReason(props, capability, "canvas"),
    };
  }

  function createSceneRendererFromRegistry(canvas: any, props: any, capability: any) {
    if (typeof sceneBackendRegistry === "undefined" || !sceneBackendRegistry || typeof sceneBackendRegistry.candidates !== "function") {
      return null;
    }
    const webglPreference = sceneCapabilityWebGLPreference(props, capability);
    const webgpuPreference = sceneCapabilityWebGPUPreference(props, capability);
    const requireWebGL = sceneRequiresWebGL(props);
    const webgpuFeatureGap = sceneNeedsWebGLForWebGPUCoverage(props);
    const backendCaps = sceneBackendCapsOf(props);
    const webgpuAvail = sceneMountWebGPUAvailable(capability);
    const verdict = chooseSceneBackend(backendCaps, {
      requireWebGL, forceWebGL: sceneForcesWebGL(props),
      preferCanvas: sceneBool(props && props.preferCanvas, false), preferWebGPU: webgpuPreference === "prefer",
    }, { webgpu: webgpuAvail, webgl: true });
    const preferWebGPU = capability?.webgpuWaterReady !== false && (verdict ? verdict.backend === "webgpu" : (webgpuPreference === "prefer" && !webgpuFeatureGap));
    const verdictFallback = verdict ? verdict.fallbackReason : "";
    // Same fix as sceneWebGLBackendRequest above: trust the verdict over the
    // raw avoid/prefer/force preference when backendCaps gave chooseSceneBackend
    // enough to resolve one. See that function for the full incident note.
    const wantsWebGL = verdict
      ? verdict.backend === "webgl"
      : (webglPreference === "prefer" || webglPreference === "force");
    const allowWebGL = wantsWebGL && sceneBackendCapsAllowsKind(backendCaps, "webgl");
    const request = {
      props,
      capability,
      webgpu: preferWebGPU && sceneBackendCapsAllowsKind(backendCaps, "webgpu"),
      webgl: allowWebGL,
      webgl2: allowWebGL,
      canvas2d: !requireWebGL && sceneBackendCapsAllowsKind(backendCaps, "canvas2d"),
      preferWebGPU: preferWebGPU && sceneBackendCapsAllowsKind(backendCaps, "webgpu"),
      forceWebGL: webglPreference === "force" && sceneBackendCapsAllowsKind(backendCaps, "webgl"),
    };
    const candidates = sceneBackendRegistry.candidates(request);
    for (const entry of candidates) {
      if (!entry || typeof entry.create !== "function") {
        continue;
      }
      try {
        if (typeof window !== "undefined") {
          window.__gosx_scene3d_backend_attempts = window.__gosx_scene3d_backend_attempts || [];
          window.__gosx_scene3d_backend_attempts.push({
            kind: String(entry.kind || ""),
            webgpuAvailable: webgpuAvail,
            preferWebGPU: preferWebGPU,
            webglPreference: webglPreference,
            webgpuFactoryErrorBefore: String(window.__gosx_scene3d_webgpu_factory_error || ""),
          });
          if (window.__gosx_scene3d_backend_attempts.length > 100) {
            window.__gosx_scene3d_backend_attempts.splice(0, window.__gosx_scene3d_backend_attempts.length - 100);
          }
        }
      } catch (_err) {}
      const renderer = entry.create(canvas, props, capability);
      try {
        if (typeof window !== "undefined" && Array.isArray(window.__gosx_scene3d_backend_attempts)) {
          const last = window.__gosx_scene3d_backend_attempts[window.__gosx_scene3d_backend_attempts.length - 1];
          if (last) {
            last.result = renderer ? String(renderer.kind || renderer.type || "renderer") : "";
            last.webgpuFactoryErrorAfter = String(window.__gosx_scene3d_webgpu_factory_error || "");
          }
        }
      } catch (_err) {}
      if (renderer) {
        const isCanvas = entry.kind === "canvas2d" || renderer.kind === "canvas";
        let fallbackReason = isCanvas
          ? sceneRendererFallbackReason(props, capability, "canvas")
          : (verdictFallback || (webgpuFeatureGap && renderer.kind === "webgl" ? "webgpu-feature-gap" : ""));
        return {
          renderer,
          fallbackReason,
          degraded: verdict ? (verdict.degraded || []) : [],
        };
      }
    }
    return null;
  }

  const sceneModelAssetCache = new Map();
  const sceneModelAssetReady = new Set();
  let sceneModelTextureVariantScopeSequence = 0;

  function normalizeSceneModelTextureVariantContext(value: any, fallbackBackend: any) {
    const source = value && typeof value === "object" ? value : {};
    const backend = String(source.backend || fallbackBackend || "").trim().toLowerCase();
    const seen: Record<string, any> = {};
    const tokens = [];
    const input = Array.isArray(source.tokens) ? source.tokens : [];
    for (let index = 0; index < input.length; index += 1) {
      const token = String(input[index] || "").trim().toLowerCase();
      if (!token || seen[token]) continue;
      seen[token] = true;
      tokens.push(token);
    }
    tokens.sort();
    return {
      backend: backend === "canvas" ? "canvas2d" : backend,
      uploadReady: source.uploadReady === true,
      tokens,
      profile: String(source.profile || "").trim().toLowerCase(),
    };
  }

  function sceneModelTextureVariantFingerprint(context: any) {
    const normalized = normalizeSceneModelTextureVariantContext(context, "");
    return [
      normalized.backend,
      normalized.uploadReady ? "ready" : "authored",
      normalized.tokens.join(","),
      normalized.profile,
    ].join("|");
  }

  function sceneModelTextureVariantContextForRenderer(renderer: any, profile: any = "") {
    const kind = renderer && renderer.kind ? renderer.kind : "";
    const context = normalizeSceneModelTextureVariantContext(
      renderer && renderer.textureVariantContext,
      kind === "canvas" ? "canvas2d" : kind
    );
    context.profile = String(profile || "").trim().toLowerCase();
    return context;
  }

  function createSceneModelTextureVariantScope(context?: any) {
    const scope = {
      key: "scene-model-variant-" + String(++sceneModelTextureVariantScopeSequence),
      manifest: typeof loadManifest === "function" ? loadManifest() : null,
      modelCacheKeys: new Set(),
      retired: false,
      context: null as any,
      fingerprint: "",
      settled: false,
      ready: null as any,
      _resolve: null as any,
    };
    scope.ready = new Promise(function(resolve) {
      scope._resolve = resolve;
    });
    if (arguments.length > 0) {
      settleSceneModelTextureVariantScope(scope, context);
    }
    return scope;
  }

  function settleSceneModelTextureVariantScope(scope: any, context: any) {
    if (!scope || scope.settled) {
      return scope && scope.context;
    }
    const normalized = normalizeSceneModelTextureVariantContext(context, "");
    scope.context = normalized;
    scope.fingerprint = sceneModelTextureVariantFingerprint(normalized);
    scope.settled = true;
    const resolve = scope._resolve;
    scope._resolve = null;
    if (typeof resolve === "function") {
      resolve(normalized);
    }
    return normalized;
  }

  function retireSceneModelTextureVariantScope(scope: any) {
    if (!scope || scope.retired) return;
    if (!scope.settled) settleSceneModelTextureVariantScope(scope, null);
    scope.retired = true;
    const state = scope.ownerState;
    state?._modelTextureOwnedScopes?.delete(scope);
    const registry = state?._modelTextureScopeRegistry;
    if (registry?.scopes.get(scope.fingerprint) === scope) registry.scopes.delete(scope.fingerprint);
    scope.ownerState = null;
    for (const key of scope.modelCacheKeys) {
      sceneModelAssetCache.delete(key);
      sceneModelAssetReady.delete(key);
    }
    scope.modelCacheKeys.clear();
  }

  function retireSceneModelTextureVariantScopes(state: any) {
    if (!state) return;
    for (const scope of state._modelTextureOwnedScopes || []) retireSceneModelTextureVariantScope(scope);
    state._modelTextureOwnedScopes?.clear();
    state._modelTextureScopeRegistry = null;
  }

  function sceneModelTextureVariantRegistry(state: any) {
    const manifest = typeof loadManifest === "function" ? loadManifest() : null;
    let registry = state._modelTextureScopeRegistry;
    if (!registry || registry.manifest !== manifest) {
      if (registry) {
        for (const scope of state._modelTextureOwnedScopes || []) {
          if (scope !== state._modelTextureVariantScope && scope !== state._modelTextureProfileStage?.previousScope)
            retireSceneModelTextureVariantScope(scope);
        }
      }
      registry = { manifest, scopes: new Map() };
      state._modelTextureScopeRegistry = registry;
    }
    return registry;
  }

  function rememberSceneModelTextureVariantScope(state: any, scope: any) {
    if (!state || !scope) return scope;
    if (!state._modelTextureOwnedScopes) state._modelTextureOwnedScopes = new Set();
    scope.ownerState = state;
    state._modelTextureOwnedScopes.add(scope);
    const registry = sceneModelTextureVariantRegistry(state);
    if (scope.settled && scope.manifest === registry.manifest && !scope.retired)
      registry.scopes.set(scope.fingerprint, scope);
    return scope;
  }

  function sceneModelTextureVariantScopeForState(state: any, context: any) {
    const registry = sceneModelTextureVariantRegistry(state);
    const fingerprint = sceneModelTextureVariantFingerprint(context);
    const cached = registry.scopes.get(fingerprint);
    if (cached && !cached.retired) return cached;
    return rememberSceneModelTextureVariantScope(state, createSceneModelTextureVariantScope(context));
  }

  function replaceSceneModelTextureVariantScope(state: any, renderer: any) {
    if (!state) {
      return { changed: false, scope: null };
    }
    const context = sceneModelTextureVariantContextForRenderer(renderer, state._textureDeliveryProfile);
    const fingerprint = sceneModelTextureVariantFingerprint(context);
    const current = state._modelTextureVariantScope;
    const registry = sceneModelTextureVariantRegistry(state);
    if (current && current.settled && !current.retired && current.manifest === registry.manifest &&
        current.fingerprint === fingerprint) {
      return { changed: false, scope: current };
    }
    const scope = sceneModelTextureVariantScopeForState(state, context);
    state._modelTextureVariantScope = scope;
    // Renderer swaps do not roll back this scope. Release the obsolete manifest
    // cache while the drawn model records retain any assets still in use.
    if (current && current.manifest !== scope.manifest && current !== state._modelTextureProfileStage?.previousScope)
      retireSceneModelTextureVariantScope(current);
    return { changed: true, scope };
  }

  function publishSceneModelTextureVariantContext(mount: any, scope: any) {
    if (!mount) return;
    const context = scope && scope.context
      ? normalizeSceneModelTextureVariantContext(scope.context, "")
      : normalizeSceneModelTextureVariantContext(null, "");
    const snapshot = {
      scope: scope && scope.key ? String(scope.key) : "",
      fingerprint: scope && scope.fingerprint ? String(scope.fingerprint) : "",
      backend: context.backend,
      uploadReady: context.uploadReady,
      tokens: context.tokens.slice(),
    };
    mount.__gosxScene3DTextureVariantContext = snapshot;
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-backend", snapshot.backend);
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-upload-ready", snapshot.uploadReady ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-token-count", String(snapshot.tokens.length));
    setAttrValue(mount, "data-gosx-scene3d-texture-variant-scope", snapshot.scope);
  }

  async function sceneApplyMountedTextureProfile(state: any, mount: any, requests: any[], profile: string,
      signal: AbortSignal, module: any, hooks: any) {
    const nextProfile = String(profile || "").trim().toLowerCase();
    if (!["auto", "low", "standard", "high"].includes(nextProfile)) throw new TypeError("invalid Scene3D texture delivery profile");
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > 256) throw new TypeError("Scene3D texture profile requires 1–256 models");
    if (hooks.disposed() || !module || typeof module.prepare !== "function") throw new Error("Scene3D preparation unavailable");
    if (state._modelTextureProfileStage) throw new Error("Scene3D texture profile commit already staged");
    const requested = new Set(requests.map(request => String(request.src || "").trim()));
    const activeModels = sceneHydrationModels(state, null).map((model: any) => ({ id: String(model?.id || ""), src: String(model?.src || "") }));
    for (const model of activeModels) {
      if (model && model.src && !requested.has(String(model.src).trim())) {
        throw new Error("Scene3D texture profile requires every active model: " + model.src);
      }
    }
    const generation = hooks.nextGeneration();
    const activeRenderer = hooks.renderer();
    const previousScope = state._modelTextureVariantScope;
    const context = sceneModelTextureVariantContextForRenderer(activeRenderer, nextProfile);
    const candidate = sceneModelTextureVariantScopeForState(state, context);
    const nativeRecords = new Set();
    let preparedTextures = 0;
    for (let offset = 0; offset < requests.length; offset += 32) {
      const batch = await module.prepare(mount, requests.slice(offset, offset + 32), signal, candidate);
      if (Array.isArray(batch?.records)) for (const record of batch.records) nativeRecords.add(record);
      else preparedTextures += Number(batch?.textures) || 0;
    }
    if (signal?.aborted) throw new DOMException("Scene3D texture profile canceled", "AbortError");
    if (candidate.retired || candidate.manifest !== (typeof loadManifest === "function" ? loadManifest() : null) ||
        hooks.disposed() || hooks.renderer() !== activeRenderer || !hooks.current(generation) ||
        state._modelTextureVariantScope !== previousScope) throw new Error("Scene3D texture profile preparation became stale");
    const currentModels = sceneHydrationModels(state, null);
    if (currentModels.length !== activeModels.length || currentModels.some((model: any, index: any) =>
        String(model.id || "") !== String(activeModels[index].id || "") || String(model.src || "") !== String(activeModels[index].src || "")))
      throw new Error("Scene3D texture profile active models changed during preparation");
    state._modelTextureProfileStage = { candidate, previousScope };
    state._modelTextureVariantScope = candidate;
    try {
      const abortHydration = () => {
        if (state._modelTextureVariantScope === candidate && state._modelHydrationUncommitted) hooks.invalidate();
      };
      signal?.addEventListener("abort", abortHydration, { once: true });
      let hydration;
      try {
        hydration = sceneHydrationModels(state, null).length ? await hooks.rehydrate() : { committed: true };
      } finally {
        signal?.removeEventListener("abort", abortHydration);
      }
      if (!hydration || !hydration.committed || hydration.stale || hooks.renderer() !== activeRenderer ||
          state._modelTextureVariantScope !== candidate) throw new Error("Scene3D texture profile hydration did not commit");
      // Once the staged hydration committed, a late abort cannot restore the
      // old scope: those old material records are no longer the drawn scene.
      // The next profile request may supersede this one after this commit.
      state._textureDeliveryProfile = nextProfile;
      hooks.commit(nextProfile, candidate);
      if (previousScope && previousScope.manifest !== candidate.manifest)
        retireSceneModelTextureVariantScope(previousScope);
      return { models: requests.length, textures: nativeRecords.size + preparedTextures, profile: nextProfile };
    } catch (error) {
      if (state._modelTextureVariantScope === candidate) state._modelTextureVariantScope = previousScope;
      throw error;
    } finally {
      if (state._modelTextureProfileStage?.candidate === candidate) state._modelTextureProfileStage = null;
    }
  }

  function sceneModelTransform(point: any, model: any, mode?: any) {
    const local = point && typeof point === "object" ? point : { x: 0, y: 0, z: 0 };
    const matrix = sceneModelTransformMatrix(model);
    const out = sceneMatrixTransformInto({}, matrix, local.x, local.y, local.z, 4, false);
    if (!mode) {
      out.x += matrix[12]; out.y += matrix[13]; out.z += matrix[14];
    }
    return out;
  }

  function sceneModelMaxScale(model: any) {
    const sx = Math.abs(sceneNumber(model && model.scaleX, 1)), sy = Math.abs(sceneNumber(model && model.scaleY, 1)), sz = Math.abs(sceneNumber(model && model.scaleZ, 1));
    return Math.max(sx, sy, sz);
  }

  function sceneModelZeroOpacityHidesObject(model: any, object: any) {
    const opacity = object && Object.prototype.hasOwnProperty.call(object, "opacity")
      ? sceneNumber(object.opacity, sceneNumber(model && model.opacity, 1))
      : sceneNumber(model && model.opacity, 1);
    if (opacity > 0.0001) {
      return false;
    }
    const material = sceneObjectMaterialProfile(object);
    // Zero authored opacity only hides the draw when the material cannot
    // mask its own fill: authored mesh shaders and materials carrying an
    // enabled numeric alpha cutoff (0 included) keep rendering the masked
    // fill, so the hide gate spares them alongside the shader exemption.
    return !sceneMaterialUsesAuthoredMeshShader(material) &&
      !sceneMaterialHasEnabledNumericAlphaCutoff(material);
  }

  function sceneModelEffectivelyHidden(model: any, object: any) {
    return Boolean(model && model.visible === false)
      || Boolean(model && model.attachments && sceneModelAttachmentHidden(model, object))
      || sceneModelMaxScale(model) <= 0.0015
      || sceneModelZeroOpacityHidesObject(model, object);
  }

  function sceneApplyModelObjectHiddenState(object: any, model: any) {
    if (!object) {
      return;
    }
    object._modelHidden = sceneModelEffectivelyHidden(model, object);
  }

  function sceneModelTransformMatrix(model: any) {
    return sceneObjectModelMatrix(model, 0);
  }

  function sceneCloneModelAnimations(animations: any) {
    if (!Array.isArray(animations)) {
      return [];
    }
    return animations.map(function(clip, index) {
      const source = clip && typeof clip === "object" ? clip : {};
      const channels = Array.isArray(source.channels) ? source.channels.map(function(channel: any) {
        const ch = channel && typeof channel === "object" ? channel : {};
        return {
          targetID: ch.targetID != null ? ch.targetID : ch.targetNode,
          targetNode: ch.targetNode != null ? ch.targetNode : ch.targetID,
          property: typeof ch.property === "string" ? ch.property : "translation",
          componentCount: sceneNumber(ch.componentCount, 0),
          interpolation: typeof ch.interpolation === "string" && ch.interpolation ? ch.interpolation : "LINEAR",
          times: ch.times instanceof Float32Array ? new Float32Array(ch.times) : sceneTypedFloatArray(ch.times),
          values: ch.values instanceof Float32Array ? new Float32Array(ch.values) : sceneTypedFloatArray(ch.values),
        };
      }) : [];
      return {
        name: typeof source.name === "string" && source.name ? source.name : ("clip-" + index),
        duration: sceneNumber(source.duration, 0),
        channels,
      };
    });
  }

  function sceneModelTransformMeshFloats(values: any, tupleSize: any, mapper: any) {
    const source = values instanceof Float32Array ? values : sceneTypedFloatArray(values);
    const typed = new Float32Array(source.length);
    const safeTupleSize = Math.max(1, Math.floor(sceneNumber(tupleSize, 1)));
    for (let index = 0; index + safeTupleSize - 1 < source.length; index += safeTupleSize) {
      const mapped = mapper(
        sceneNumber(source[index], 0),
        sceneNumber(source[index + 1], 0),
        sceneNumber(source[index + 2], 0),
        safeTupleSize > 3 ? sceneNumber(source[index + 3], 1) : undefined
      );
      typed[index] = sceneNumber(mapped && mapped.x, 0);
      typed[index + 1] = sceneNumber(mapped && mapped.y, 0);
      typed[index + 2] = sceneNumber(mapped && mapped.z, 0);
      if (safeTupleSize > 3) {
        typed[index + 3] = sceneNumber(mapped && mapped.w, 1);
      }
    }
    return typed;
  }

  function sceneCloneModelMeshIndices(indices: any, reverseTriangles?: any, count?: any) {
    let out = indices instanceof Uint32Array ? new Uint32Array(indices) : null;
    if (!out && reverseTriangles) {
      out = new Uint32Array(count);
      for (let i = 0; i < out.length; i += 1) out[i] = i;
    }
    if (out && reverseTriangles) for (let i = 0; i + 2 < out.length; i += 3) {
      const swap = out[i + 1]; out[i + 1] = out[i + 2]; out[i + 2] = swap;
    }
    return out;
  }

  function sceneModelTransformTangents(values: any, normals: any, model: any, orientation?: any) {
    const modelMatrix = sceneModelTransformMatrix(model);
    const out = sceneModelTransformMeshFloats(values, 4, function(x: any, y: any, z: any, w: any) {
      const tangent = sceneMatrixTransformInto({}, modelMatrix, x, y, z, 4, false);
      return { x: tangent.x, y: tangent.y, z: tangent.z, w: sceneNumber(w, 1) * orientation };
    });
    for (let i = 0; i + 3 < out.length; i += 4) {
      const n = i / 4 * 3;
      const dot = out[i] * normals[n] + out[i + 1] * normals[n + 1] + out[i + 2] * normals[n + 2];
      const tangent = sceneNormalizeDirection({ x: out[i] - normals[n] * dot, y: out[i + 1] - normals[n + 1] * dot, z: out[i + 2] - normals[n + 2] * dot });
      out[i] = tangent.x; out[i + 1] = tangent.y; out[i + 2] = tangent.z;
    }
    return out;
  }

  // Cached promise for the WebGPU sub-feature chunk. Scene3D now treats
  // WebGPU as the default accelerated backend when the browser exposes it,
  // so the first mount awaits this before choosing its renderer. Failed or
  // unsupported probes still fall through to WebGL/canvas.

  function sceneHasNavigatorWebGPU() {
    return typeof navigator !== "undefined"
      && navigator.gpu
      && typeof navigator.gpu.requestAdapter === "function";
  }

  // Startup marks (performance.mark) read by the startup benchmark. The chunk
  // marks are recorded once per page and backend, at the first request.
  const sceneStartupChunkMarks: Record<string, boolean> = Object.create(null);
  function sceneMarkStartup(name: string, detail?: any) {
    try { performance.mark("scene3d-" + name, detail ? { detail } : undefined); } catch (_e) {}
  }
  function sceneMarkRendererChunk(phase: "requested" | "ready", backend: string) {
    if (sceneStartupChunkMarks[phase + backend]) return;
    sceneStartupChunkMarks[phase + backend] = true;
    sceneMarkStartup("renderer-chunk-" + phase, { backend });
  }

  function ensureWebGPUFeatureLoaded() {
    if (!sceneHasNavigatorWebGPU()) {
      return Promise.resolve(null);
    }
    sceneMarkRendererChunk("requested", "webgpu");
    return sceneWithRendererParts(ensureSceneGatedFeatureLoaded("webgpu", "gosxScene3dWebgpuUrl", "/gosx/bootstrap-feature-scene3d-webgpu.js"), "webgpu")
      .then(function(api: any) { sceneMarkRendererChunk("ready", "webgpu"); return api; });
  }

  // preloadSceneWebGPUBackend starts the WebGPU chunk downloads while the
  // adapter probe runs, so the two overlap. It only fetches: a preload link
  // runs nothing, so a failed probe leaves WebGL free to load and execute
  // without waiting for this download.
  function preloadSceneWebGPUBackend(props: any, capability: any) {
    if (!sceneHasNavigatorWebGPU() || window.__gosx_scene3d_webgpu_api ||
        sceneCapabilityWebGPUPreference(props, capability) !== "prefer" ||
        sceneNeedsWebGLForWebGPUCoverage(props)) return;
    const probe = typeof window.__gosx_scene3d_webgpu_probe === "function" ? window.__gosx_scene3d_webgpu_probe() : null;
    if (probe && (probe.adapter === false || probe.device === false)) return;
    for (const [key, fallback] of [
      ["gosxScene3dWebgpu", "/gosx/bootstrap-feature-scene3d-webgpu.js"],
      ["gosxScene3dPostfxWebgpu", ""],
      ...(sceneNeedsWebGPUPost(props) ? [["gosxScene3dWebgpuPost", ""]] : []),
    ]) {
      const url = resolveSceneSubFeatureURL(key + "Url", fallback);
      if (!url || !document.head) continue;
      sceneMarkRendererChunk("requested", "webgpu");
      // The server's preload hint, or an earlier mount, may have asked already.
      const links: any = typeof document.querySelectorAll === "function" ? document.querySelectorAll('link[rel="preload"]') : [];
      if (Array.from(links as any[]).some((link: any) => link.getAttribute("href") === url)) continue;
      const link: any = document.createElement("link");
      link.setAttribute("rel", "preload");
      link.setAttribute("as", "script");
      // Match the script element's request mode, or the browser fetches twice.
      link.setAttribute("crossorigin", "anonymous");
      link.setAttribute("referrerpolicy", "no-referrer");
      const integrity = resolveSceneSubFeatureURL(key + "Integrity", "");
      if (integrity) link.setAttribute("integrity", integrity);
      if (typeof gosxApplyCurrentScriptNonce === "function") gosxApplyCurrentScriptNonce(link);
      link.setAttribute("href", url);
      document.head.appendChild(link);
    }
  }

  // TAA, depth of field and auto exposure ship per backend in a chunk the page
  // advertises only for scenes that declare them, and so does the open ocean.
  // Both load with the renderer chunk; with no URL they settle at once.
  function sceneWithRendererParts(renderer: Promise<any>, backend: "webgl" | "webgpu") {
    const name = backend === "webgl" ? "Webgl" : "Webgpu";
    const listed = (kind: string, key: string) => ensureSceneGatedFeatureLoaded(kind, key, "", false, true).catch((): any => null);
    return Promise.all([renderer, listed("postfx-" + backend, "gosxScene3dPostfx" + name + "Url"), listed(backend + "-ocean", "gosxScene3d" + name + "OceanUrl"),
      listed("smaa", "gosxScene3dSmaaUrl"), backend === "webgl" ? listed("screen-fx", "gosxScene3dScreenFxUrl") : null]).then((loaded: any[]) => loaded[0]); // SMAA and screen-fx: advertised only when a scene uses one
  }

  // sceneNeedsWebGPUPost mirrors sceneprobe's NeedsWebGPUPost for the mount.
  function sceneNeedsWebGPUPost(props: any): boolean {
    const scene = props.scene || props, env = scene.environment || {};
    return [props, scene].some((s) => s.postEffects?.length > 0 || s.postFX?.length > 0 || s.shaderWarmup?.postEffects?.length > 0)
      || Boolean(env.autoExposure || env.volumetricFog)
      || sceneDetectLazyChunks(props).some((key) => ["taau", "gi", "pathtracer", "hair-sss", "elio-vfx", "wboit", "visbuffer", "sw-raster", "radiance-cascades", "selena-effect", "optics"].includes(key));
  }

  async function ensurePreferredWebGPUBackend(props: any, capability: any) {
    if (sceneCapabilityWebGPUPreference(props, capability) !== "prefer") {
      return false;
    }
    if (sceneNeedsWebGLForWebGPUCoverage(props)) {
      return false;
    }
    try {
      // The mount has already started the download beside the probe
      // (preloadSceneWebGPUBackend). The chunk executes only after the probe
      // passes, so a failed adapter, device or context check falls back
      // without waiting for it.
      if (typeof window.__gosx_scene3d_webgpu_probe_ready === "function"
        && !(await window.__gosx_scene3d_webgpu_probe_ready())) {
        return false;
      }
      // The post chain is fetched beside the renderer so that the first frame
      // does not wait for it in turn; the renderer asks again if this fails.
      // bootstrap.js carries the chain inside the renderer.
      const post = typeof wgpuCreatePostProcessor !== "function" && sceneNeedsWebGPUPost(props) ? sceneEnsureLazyChunkLoaded("webgpu-post").catch((): any => null) : null;
      await ensureWebGPUFeatureLoaded();
      await post;
      if (capability && (props.scene || props).waterSystems?.length) await sceneEnsureLazyChunkLoaded("webgpu-water");
      return sceneWebGPUAvailable();
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D WebGPU backend:", error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // --------------------------------------------------------------------------
  // WebGL sub-feature chunk
  // --------------------------------------------------------------------------
  //
  // Cached promise for the WebGL sub-feature chunk. A WebGPU-capable browser
  // never fetches it, which is the whole point of the split: it used to ride
  // in the base scene3d chunk and cost a Chromium page 160_835 minified bytes
  // it never executed. See 26j-feature-scene3d-webgl-prefix.js.

  function ensureWebGLFeatureLoaded() {
    // The monolith keeps 16-scene-webgl.js inline, and a loaded chunk stays
    // loaded; then only the post-effect chunk can be left to fetch.
    const ready = typeof createScenePBRRendererOrFallback === "function" ? sceneWebGLChunkAPI() || { inline: true } : window.__gosx_scene3d_webgl_api;
    if (!ready && window.__gosx_scene3d_webgl_feature_promise) {
      return window.__gosx_scene3d_webgl_feature_promise;
    }
    const promise = sceneWithRendererParts(ready ? Promise.resolve(ready) : ensureSceneGatedFeatureLoaded("webgl", "gosxScene3dWebglUrl", "/gosx/bootstrap-feature-scene3d-webgl.js"), "webgl");
    if (ready) return promise;
    sceneMarkRendererChunk("requested", "webgl");
    return window.__gosx_scene3d_webgl_feature_promise = promise.then(function(api: any) { sceneMarkRendererChunk("ready", "webgl"); return api; });
  }

  // sceneWebGLBackendRequest builds the same registry request
  // createSceneRendererFromRegistry builds, with one difference: it drops a
  // WebGPU backend the probe could not deliver. That lets backendSelectionOrder
  // rank only the backends this page can really use.
  //
  // There is exactly ONE backend selection policy — backendSelectionOrder in
  // 15c-scene-backend-registry.ts. This function only feeds it. Do not add a
  // second ordering rule here.
  function sceneWebGLBackendRequest(props: any, capability: any) {
    const webglPreference = sceneCapabilityWebGLPreference(props, capability);
    const webgpuPreference = sceneCapabilityWebGPUPreference(props, capability);
    const requireWebGL = sceneRequiresWebGL(props);
    const backendCaps = sceneBackendCapsOf(props);
    const webgpuAvail = sceneMountWebGPUAvailable(capability);
    const verdict = chooseSceneBackend(backendCaps, {
      requireWebGL,
      forceWebGL: sceneForcesWebGL(props),
      preferCanvas: sceneBool(props && props.preferCanvas, false),
      preferWebGPU: webgpuPreference === "prefer",
    }, { webgpu: webgpuAvail, webgl: true });
    const wantsWebGPU = verdict
      ? verdict.backend === "webgpu"
      : (webgpuPreference === "prefer" && !sceneNeedsWebGLForWebGPUCoverage(props));
    const preferWebGPU = wantsWebGPU && webgpuAvail && sceneBackendCapsAllowsKind(backendCaps, "webgpu");
    // Trust the verdict the same way wantsWebGPU does above. Without this, a
    // scene whose backendCaps exclude canvas2d (skinning, water) and whose
    // capability tier marks WebGL "avoid" (low-power/reduced-data) computed
    // allowWebGL=false even when verdict.backend was "webgl" — the ONLY real
    // backend chooseSceneBackend could pick once WebGPU was unavailable. That
    // starved settlePreferredWebGLBackend of a reason to fetch the WebGL
    // chunk, so createSceneRenderer ran with no factory loaded and reported
    // "could not acquire a renderer" even though WebGL was the correct and
    // only viable backend.
    const wantsWebGL = verdict
      ? verdict.backend === "webgl"
      : (webglPreference === "prefer" || webglPreference === "force");
    const allowWebGL = wantsWebGL && sceneBackendCapsAllowsKind(backendCaps, "webgl");
    return {
      props,
      capability,
      webgpu: preferWebGPU,
      webgl: allowWebGL,
      webgl2: allowWebGL,
      canvas2d: !requireWebGL && sceneBackendCapsAllowsKind(backendCaps, "canvas2d"),
      preferWebGPU: preferWebGPU,
      forceWebGL: webglPreference === "force" && sceneBackendCapsAllowsKind(backendCaps, "webgl"),
    };
  }

  // sceneMountWantsWebGLFirst reports whether WebGL is the backend this mount
  // will actually draw with. It reads the head of the shared selection order,
  // so forceWebGL, requireWebGL, preferWebGL and preferCanvas keep exactly the
  // meaning 15c gives them.
  function sceneMountWantsWebGLFirst(props: any, capability: any) {
    const order = backendSelectionOrder(sceneWebGLBackendRequest(props, capability));
    return order.length > 0 && order[0] === "webgl";
  }

  // settlePreferredWebGLBackend is the WebGL sibling of
  // ensurePreferredWebGPUBackend. Await it before createSceneRenderer so a
  // page that draws with WebGL has the chunk, the registry entry and the water
  // runtime in place on the very first render.
  //
  // A WebGPU page does NOT wait here. It reaches WebGL only through a device
  // loss, and deferSceneWebGLFallback below fetches the chunk at that point.
  // A WebGL mount waits here even when the renderer is in place (the monolith,
  // or an earlier mount), for the post-effect chunk its page advertises.
  async function settlePreferredWebGLBackend(props: any, capability: any) {
    if (!sceneMountWantsWebGLFirst(props, capability)) {
      return !!sceneWebGLRendererFactory();
    }
    try {
      return !!(await ensureWebGLFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D WebGL backend:", error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // Warm start for the WebGL chunk. A browser with no navigator.gpu can draw a
  // Scene3D only with WebGL, so the fetch may begin while the base chunk still
  // evaluates instead of waiting for the first mount. First paint then costs
  // the same one round trip it cost before the split. The same holds when the
  // page asked for WebGL through window.__gosx_scene3d_force_webgl.
  //
  // This is a warm start, not a policy decision. settlePreferredWebGLBackend
  // still asks backendSelectionOrder which backend the mount uses, and
  // ensureWebGLFeatureLoaded caches its promise, so the fetch happens once.
  //
  // bootstrap.js keeps 16-scene-webgl.js inline, so the guard below sees the
  // lexical factory and fetches nothing.
  if (typeof createScenePBRRendererOrFallback !== "function"
    && typeof document !== "undefined"
    && document.head
    && (!sceneHasNavigatorWebGPU() || sceneForcesWebGL(null))) {
    try {
      ensureWebGLFeatureLoaded().catch(function() {});
    } catch (_error) {}
  }

  // Cached promise for the GLTF sub-feature chunk. First call starts the
  // fetch; subsequent calls await the same promise. See 26f-feature-
  // scene3d-gltf-prefix.js for the split rationale.

  function ensureGLTFFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("gltf", "gosxScene3dGltfUrl", "/gosx/bootstrap-feature-scene3d-gltf.js");
  }

  function scenePropsHasKTX2Textures(props: any) {
    const scene = props && props.scene && typeof props.scene === "object" ? props.scene : props;
    if (!scene) return false;
    const isKTX2 = (src: any) => typeof src === "string" && /\.ktx2(?:[?#]|$)/i.test(src.trim());
    if (isKTX2(scene.environment && scene.environment.envMap)) return true;
    for (const list of [scene.objects, scene.models, scene.instancedMeshes, scene.points, scene.sprites]) {
      for (const node of Array.isArray(list) ? list : []) {
        if (!node) continue;
        for (const key of ["texture", "normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "ormMap", "heightMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "thicknessMap"]) {
          if (isKTX2(node[key])) return true;
        }
        const descriptors: any[] = Object.values(node.textureDescriptors || {});
        if (descriptors.some(descriptor => descriptor && isKTX2(descriptor.uri))) return true;
        const surfaceTextures = node.shaderLayout?.surfaceTextures;
        if (Array.isArray(surfaceTextures) && surfaceTextures.some(texture => isKTX2(texture?.uri))) return true;
      }
    }
    return false;
  }

  function scenePropsHasIBLProducts(props: any) {
    var scene = props && props.scene && typeof props.scene === "object" ? props.scene : props;
    var environment = scene && scene.environment && typeof scene.environment === "object"
      ? scene.environment
      : null;
    var ibl = environment && environment.ibl && typeof environment.ibl === "object"
      ? environment.ibl
      : null;
    return Boolean(
      ibl &&
      ibl.radiance && typeof ibl.radiance.uri === "string" && ibl.radiance.uri.trim() &&
      ibl.irradiance && typeof ibl.irradiance.uri === "string" && ibl.irradiance.uri.trim() &&
      ibl.brdfLUT && typeof ibl.brdfLUT.uri === "string" && ibl.brdfLUT.uri.trim()
    );
  }

  // IBL products and authored KTX2 textures use the reader that ships with the
  // glTF parser in the glTF sub-feature. Settle it before renderer creation so
  // WebGPU cannot silently construct a frame layout that ignores an authored
  // Environment.IBL descriptor. The parser chunk is cached page-wide.
  async function settleSceneIBLFeature(props: any) {
    if (!scenePropsHasIBLProducts(props) && !scenePropsHasKTX2Textures(props)) return true;
    try {
      await ensureGLTFFeatureLoaded();
      var ready = Boolean(window.__gosx_scene3d_ktx2);
      if (!ready) {
        gosxSceneEmit("warn", "ibl-loader-unavailable", {
          reason: "ktx2-api-not-published",
        });
      }
      return ready;
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D IBL products:", error && (error as Error).message ? (error as Error).message : error);
      gosxSceneEmit("warn", "ibl-loader-unavailable", {
        reason: "ktx2-feature-load-failed",
        error: error && (error as Error).message ? String((error as Error).message) : String(error),
      });
      return false;
    }
  }

  // Cached promise for the animation sub-feature chunk. Consumers that
  // want to drive keyframe or skeletal animations can await this helper
  // and then use window.__gosx_scene3d_animation_api.

  function ensureAnimationFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("animation", "gosxScene3dAnimationUrl", "/gosx/bootstrap-feature-scene3d-animation.js");
  }

  // Expose the animation lazy-loader for consumers that need to drive
  // keyframe or skeletal clips from outside the main scene mount.
  window.__gosx_ensure_scene3d_animation_loaded = ensureAnimationFeatureLoaded;

  // Cached promise for the compute sub-feature chunk. It carries the GPU
  // particle simulation, the CPU particle fallback, the particle force
  // registry and the GPU instanced-cull system. A scene with one cube and one
  // directional light runs none of them, and used to pay 8_772 gzip bytes for
  // all of them. See 26k-feature-scene3d-compute-prefix.js.

  function ensureComputeFeatureLoaded() {
    const api = sceneComputeAPI();
    return api ? Promise.resolve(api) : ensureSceneGatedFeatureLoaded("compute", "gosxScene3dComputeUrl", "");
  }

  // bootstrap.js keeps 16b-scene-compute.js inline, so there the API object
  // already carries the factory and no fetch is needed.
  function sceneComputeAPI(): any {
    const inline = window.__gosx_scene3d_api;
    return window.__gosx_scene3d_compute_api || (typeof inline?.createSceneParticleSystem === "function" ? inline : null);
  }

  // Expose the compute lazy-loader so a runtime program that adds particles
  // after mount can await the chunk instead of dropping the first frames.
  window.__gosx_ensure_scene3d_compute_loaded = ensureComputeFeatureLoaded;

  // sceneNeedsComputeFeature reports whether a scene state reaches the compute
  // chunk. Two paths do:
  //
  //   1. A compute particle system. Both renderers call
  //      createSceneParticleSystem for each entry.
  //   2. An instanced mesh. The WebGPU renderer runs the GPU frustum cull for
  //      instanced meshes, and that lives in the same file.
  //
  // Be permissive on purpose. A chunk that is needed and not fetched is a
  // dropped particle system; a chunk fetched and unused costs one request the
  // page would otherwise not make.
  function sceneNeedsComputeFeature(state: any) {
    if (!state) return false;
    if (Array.isArray(state.computeParticles) && state.computeParticles.length > 0) {
      return true;
    }
    return Array.isArray(state.instancedMeshes) && state.instancedMeshes.length > 0;
  }

  // A scene command can add a wave spectrum after mount. Ask for the FFT chunk once; until it lands the renderer keeps
  // drawing Gerstner waves, and a failed fetch is not retried on every schedule.
  var sceneOceanFFTLoad: any = null, sceneTerrainLoad: any = null; function sceneTerrainFeature(state: any) { /* terrain, wind and scatter bands (terrain.ts); one load per page, so a failed fetch is reported once and not retried on every schedule */ return (state?.environment?.terrain || state?.environment?.wind || ["instancedMeshes", "points", "computeParticles", "labels", "sprites", "html", "lights"].some((field: any): any => Array.from<any>(state?.[field]?.values?.() || []).some((record: any): any => record?.lodGroup))) && !window.__gosx_scene3d_terrain_api ? (sceneTerrainLoad = sceneTerrainLoad || ensureSceneGatedFeatureLoaded("terrain", "gosxScene3dTerrainUrl", "", true).catch((): any => null)) : null; }
  // Shadows beyond the renderers' own maps, and fog shafts. A sun or a spot over
  // plain meshes needs none of it; a point light, a shadow atlas, terrain and
  // materials that move their vertices do. One load per page, as for terrain.
  var sceneShadowsLoad: any = null;
  function sceneShadowsFeature(state: any, materials?: any[]) {
    if (window.__gosx_scene3d_shadows_api || !state) return null;
    const effects = state._adaptiveSourcePostEffects || state.postEffects, list = (table: any): any[] => Array.from(table?.values?.() || []);
    if (!state.shadowAtlas && !state.environment?.volumetricFog && !effects?.some((effect: any) => /volumetric/i.test(effect?.kind))) {
      const casting = list(state.lights).filter((light: any) => light?.castShadow);
      if (!casting.length || !(state.environment?.terrain || casting.some((light: any) => light.kind === "point") ||
        (materials || [state.objects, state.instancedMeshes, state.models, state.materials].flatMap(list)).some(sceneMovesVertices))) return null;
    }
    return sceneShadowsLoad = sceneShadowsLoad || ensureSceneGatedFeatureLoaded("shadows", "gosxScene3dShadowsUrl", "/gosx/bootstrap-feature-scene3d-shadows.js", true).catch((): any => null);
  }

  // A Selena shader or a custom vertex hook can move vertices.
  function sceneMovesVertices(record: any): boolean {
    return Boolean(record && (record.shaderLayout || String(record.customVertex || "").trim() || sceneMovesVertices(record.materialOverride)));
  }

  function requestSceneOceanFFTIfNeeded(state: any) {
    if (window.__gosx_scene3d_ocean_fft_api || (!state?.environment?.ocean?.spectrum && !state?.computeGraphs?.length)) return null;
    return sceneOceanFFTLoad = sceneOceanFFTLoad || ensureSceneGatedFeatureLoaded("ocean-fft", "gosxScene3dOceanFftUrl", "").catch((): any => null);
  }

  // The GPU-driven host draws for both settings. One load per page: a failure is
  // reported once, and the renderer keeps drawing the ordinary way.
  var sceneGPUDrivenHostLoad: any = null;
  function sceneGPUDrivenHostFeature(state: any) {
    if (!(state?.gpuDriven || state?.environment?.gpuDriven?.enabled) || window.__gosx_scene3d_api?.createSceneGPUDrivenHost) return null;
    return sceneGPUDrivenHostLoad = sceneGPUDrivenHostLoad || ensureSceneGatedFeatureLoaded("gpu-driven-host", "gosxScene3dGpuDrivenHostUrl", "/gosx/bootstrap-feature-scene3d-gpu-driven-host.js", true).catch((): any => null);
  }

  // An authored shader on an instanced mesh is rewritten to read the instances
  // (instanced-shaders.ts). One load per page: a failure is reported once, and
  // the renderers then draw the standard shader.
  var sceneInstancedShadersLoad: any = null;
  function sceneInstancedShadersFeature(state: any, materials?: any[], props?: any) {
    if (window.__gosx_scene3d_instanced_shaders_api) return null;
    const authored = (m: any): boolean => Boolean(m && (m.shaderLayout || m.customVertex || m.customFragment || Object.keys(m.customUniforms || {}).length || authored(m.materialOverride)));
    // A warm-up compiles the shader before a mesh that uses it arrives.
    const warm = props && sceneShaderWarmupSpec(props)?.materials?.filter?.((m: any) => m?.instances > 0).map((m: any) => m.material);
    if (![warm].concat(state?.instancedMeshes?.length ? [state.instancedMeshes, state.materials, materials] : []).some((list: any) => Array.from<any>(list?.values?.() || []).some(authored))) return null;
    return sceneInstancedShadersLoad = sceneInstancedShadersLoad || ensureSceneGatedFeatureLoaded("instanced-shaders", "gosxScene3dInstancedShadersUrl", "/gosx/bootstrap-feature-scene3d-instanced-shaders.js", true)
      .catch((): any => window.__gosx_scene3d_instanced_shaders_api = { failed: true });
  }

  // requestSceneComputeFeatureIfNeeded starts the fetch without awaiting it.
  // A runtime program or a scene command can add a particle system after the
  // mount settled, and the renderer bridges return null until the chunk lands.
  // The scene then draws its particles one or two frames later instead of
  // throwing. The same goes for terrain, a wave spectrum, a light's shadow and
  // GPU-driven batches. A still scene draws no such later frame by itself, so
  // it is asked for one when a file lands; asked remembers which were.
  function requestSceneComputeFeatureIfNeeded(state: any, redraw?: (reason: string) => void, materials?: any[], asked: any = state) {
    const redrawAfter = (load: any, reason: string) => {
      const waits = load && redraw && (asked._gosxFileWaits ||= {});
      if (!waits || waits[reason]) return;
      waits[reason] = true;
      load.then(() => redraw!(reason));
    };
    redrawAfter(sceneTerrainFeature(state), "terrain-ready");
    redrawAfter(requestSceneOceanFFTIfNeeded(state), "ocean-fft-ready");
    redrawAfter(sceneShadowsFeature(state, materials), "shadows-ready");
    redrawAfter(sceneGPUDrivenHostFeature(state), "gpu-driven-host-ready");
    redrawAfter(sceneInstancedShadersFeature(state, materials), "instanced-shaders-ready");
    if (!sceneNeedsComputeFeature(state) || sceneComputeAPI()) return;
    redrawAfter(ensureComputeFeatureLoaded().catch((): any => null), "compute-ready");
  }

  // Props.shaderWarmup can list a compute particle variant the live scene does not draw yet; the
  // renderer builds it from this chunk at boot (wgpuPrewarmParticles), so it counts as a need.
  function warmupNeedsComputeFeature(props: Parameters<typeof sceneShaderWarmupSpec>[0]) {
    const spec = sceneShaderWarmupSpec(props);
    const particles = spec?.particles;
    // 256: SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES, from where the cull kernel runs.
    return (Array.isArray(particles) && particles.some((p) => Boolean(p && p.compute))) || Boolean(spec?.materials?.some?.((m: any) => m && m.instances >= 256));
  }

  // settleSceneComputeFeature awaits the compute chunk before the first
  // render when the scene needs it. Await it next to settlePreferredWebGLBackend
  // so the first frame draws the particles instead of skipping them.
  async function settleSceneComputeFeature(state: any, props: Parameters<typeof warmupNeedsComputeFeature>[0]) { const host = sceneGPUDrivenHostFeature(state), shaders = sceneInstancedShadersFeature(state, undefined, props); await sceneTerrainFeature(state); await sceneShadowsFeature(state); await host; await shaders;
    if (!sceneNeedsComputeFeature(state) && !warmupNeedsComputeFeature(props)) {
      return false;
    }
    try {
      return !!(await ensureComputeFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D compute systems:",
        error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  // Cached promise for the decompress sub-feature chunk. It carries the
  // quantized-array decoder, the progressive and level-of-detail ladders, and
  // the procedural point generators. See
  // 26l-feature-scene3d-decompress-prefix.js.

  // sceneDecompressAPIFunction resolves one decompress entry point. The
  // monolith keeps 11a and 11b inline, so the lookup finds the function on the
  // API object either way: 10-runtime-scene-core.js publishes the inline copy
  // there, and the chunk suffix publishes the fetched copy to the same place.
  function sceneDecompressAPIFunction(name: any) {
    var api = typeof window !== "undefined" ? window.__gosx_scene3d_api : null;
    return api && typeof api[name] === "function" ? api[name] : null;
  }

  function ensureDecompressFeatureLoaded() {
    return ensureSceneGatedFeatureLoaded("decompress", "gosxScene3dDecompressUrl", "");
  }

  window.__gosx_ensure_scene3d_decompress_loaded = ensureDecompressFeatureLoaded;

  // Share the URL, CSP, caching and retry path for content-gated authorities.
  // No fallback URL: pages that do not advertise a feature cannot fetch it.



  // sceneEntryNeedsDecompress reports whether one points, instanced-mesh or
  // animation-channel record carries something only the decompress chunk can
  // read. The field names match the writers in 11a-scene-decompress.ts.
  function sceneEntryNeedsDecompress(entry: any) {
    if (!entry || typeof entry !== "object") return false;
    return Boolean(entry.generator
      || entry.compressedPositions
      || entry.compressedSizes
      || entry.compressedTransforms
      || entry.compressedTimes
      || entry.compressedValues
      || entry.previewPositions
      || entry.previewSizes
      || entry.previewTransforms
      || entry.previewTimes
      || entry.previewValues);
  }

  function sceneListNeedsDecompress(list: any) {
    if (!Array.isArray(list)) return false;
    for (var i = 0; i < list.length; i += 1) {
      if (sceneEntryNeedsDecompress(list[i])) return true;
    }
    return false;
  }

  // sceneNeedsDecompressFeature inspects the RAW props, not the scene state,
  // because createSceneState calls sceneDecompressProps before it builds the
  // state. A compression policy alone is enough: progressive and
  // level-of-detail mode both drive the chunk on every frame.
  function sceneNeedsDecompressFeature(props: any) {
    if (!props || typeof props !== "object") return false;
    if (props.compression) return true;
    var scene = props.scene && typeof props.scene === "object" ? props.scene : null;
    var points = (scene && scene.points) || props.points;
    if (sceneListNeedsDecompress(points)) return true;
    var meshes = (scene && scene.instancedMeshes) || props.instancedMeshes;
    if (sceneListNeedsDecompress(meshes)) return true;
    var animations = (scene && scene.animations) || props.animations;
    if (!Array.isArray(animations)) return false;
    for (var i = 0; i < animations.length; i += 1) {
      var clip = animations[i];
      if (clip && sceneListNeedsDecompress(clip.channels)) return true;
    }
    return false;
  }

  // settleSceneDecompressFeature awaits the decompress chunk BEFORE
  // createSceneState runs. createSceneState calls sceneDecompressProps as its
  // first statement, so a late chunk would leave every compressed array
  // undecoded and the scene would draw nothing.
  async function settleSceneDecompressFeature(props: any) {
    if (!sceneNeedsDecompressFeature(props)) {
      return false;
    }
    try {
      return !!(await ensureDecompressFeatureLoaded());
    } catch (error) {
      console.warn("[gosx] failed to prepare Scene3D compressed data:",
        error && (error as Error).message ? (error as Error).message : error);
      return false;
    }
  }

  function sceneModelHydrationIsCurrent(meta: any) {
    const state = meta && meta.state;
    return !state || Number(state._modelHydrationGeneration) === Number(meta.generation) &&
      (!state._modelOwner || state._modelOwner());
  }

  function invalidateSceneModelHydration(state: any) {
    if (!state) return 0;
    const generation = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0))) + 1;
    state._modelHydrationGeneration = generation;
    sceneReleaseCrowdWaiters(state, false);
    return generation;
  }

  // The renderer keeps the pose palette of a crowd, and a cached or small file
  // can be ready before the renderer is. Such a model waits, because without a
  // palette its instances become separate figures without their own colours.
  // Later models need not wait once the renderer exists (done).
  function sceneReleaseCrowdWaiters(state: any, done: boolean) {
    const waiting = state._crowdWaiters;
    if (!waiting) return;
    state._crowdWaiters = done ? null : [];
    for (const go of waiting) go();
  }

  function publishSceneModelAssetStatus(mount: any, status: any, asset: any, cached: any, error: any, meta?: any) {
    if (!mount) return;
    const context = meta && typeof meta === "object" ? meta : {};
    const variantScope = context.variantScope;
    const variantContext = variantScope && variantScope.context
      ? normalizeSceneModelTextureVariantContext(variantScope.context, "")
      : normalizeSceneModelTextureVariantContext(null, "");
    const detail = {
      status: String(status || ""),
      asset: String(asset || ""),
      cached: Boolean(cached),
      error: error ? String(error) : "",
      generation: Math.max(0, Math.floor(sceneNumber(context.generation, 0))),
      modelID: String(context.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(context.modelIndex, 0))),
      stage: String(context.stage || "load"),
      stale: Boolean(context.stale),
      committed: Boolean(context.committed),
      variantScope: variantScope && variantScope.key ? String(variantScope.key) : "",
      variantBackend: variantContext.backend,
      variantUploadReady: variantContext.uploadReady,
      variantTokenCount: variantContext.tokens.length,
    };
    setAttrValue(mount, "data-gosx-scene3d-model-status", detail.status);
    setAttrValue(mount, "data-gosx-scene3d-model-asset", detail.asset);
    setAttrValue(mount, "data-gosx-scene3d-model-cache", detail.cached ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-error", detail.error);
    setAttrValue(mount, "data-gosx-scene3d-model-generation", String(detail.generation));
    setAttrValue(mount, "data-gosx-scene3d-model-id", detail.modelID);
    setAttrValue(mount, "data-gosx-scene3d-model-stage", detail.stage);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-scope", detail.variantScope);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-backend", detail.variantBackend);
    setAttrValue(mount, "data-gosx-scene3d-model-variant-upload-ready", detail.variantUploadReady ? "true" : "false");
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:model-status", { detail, bubbles: true }));
    }
  }

  function publishSceneModelHydrationStatus(mount: any, status: any, detail?: any) {
    if (!mount) return;
    const source = detail && typeof detail === "object" ? detail : {};
    const counts = source.counts && typeof source.counts === "object" ? source.counts : {};
    const eventDetail = {
      status: String(status || ""),
      generation: Math.max(0, Math.floor(sceneNumber(source.generation, 0))),
      currentGeneration: Math.max(0, Math.floor(sceneNumber(source.currentGeneration, source.generation))),
      stale: Boolean(source.stale),
      committed: Boolean(source.committed),
      stage: String(source.stage || ""),
      modelID: String(source.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(source.modelIndex, 0))),
      asset: String(source.asset || ""),
      error: source.error ? String(source.error) : "",
      counts,
    };
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-status", eventDetail.status);
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-generation", String(eventDetail.generation));
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-current-generation", String(eventDetail.currentGeneration));
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-stale", eventDetail.stale ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-committed", eventDetail.committed ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-failure-stage", eventDetail.stage);
    setAttrValue(mount, "data-gosx-scene3d-model-hydration-error", eventDetail.error);
    try {
      setAttrValue(mount, "data-gosx-scene3d-model-hydration-counts", JSON.stringify(counts));
    } catch (_error) {
      setAttrValue(mount, "data-gosx-scene3d-model-hydration-counts", "{}");
    }
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:model-hydration-status", { detail: eventDetail, bubbles: true }));
    }
  }

  function publishSceneProgressiveModelStatus(mount: any, status: any, detail?: any) {
    if (!mount) return;
    const source = detail && typeof detail === "object" ? detail : {};
    const eventDetail = {
      status: String(status || ""),
      modelID: String(source.modelID || ""),
      modelIndex: Math.max(0, Math.floor(sceneNumber(source.modelIndex, 0))),
      previewSrc: String(source.previewSrc || ""),
      fullSrc: String(source.fullSrc || ""),
      error: source.error ? String(source.error) : "",
    };
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-status", eventDetail.status);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-id", eventDetail.modelID);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-preview-src", eventDetail.previewSrc);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-full-src", eventDetail.fullSrc);
    setAttrValue(mount, "data-gosx-scene3d-progressive-model-error", eventDetail.error);
    if (typeof CustomEvent === "function" && typeof mount.dispatchEvent === "function") {
      mount.dispatchEvent(new CustomEvent("gosx:scene3d:progressive-model", { detail: eventDetail, bubbles: true }));
    }
  }

  function sceneProgressiveModelEntries(models: any) {
    const entries = [];
    const source = Array.isArray(models) ? models : [];
    for (let index = 0; index < source.length; index += 1) {
      const model = source[index];
      if (!model || model.progressive !== true || !model.previewSrc || !model.fullSrc) {
        continue;
      }
      entries.push({ model, index });
    }
    return entries;
  }

  function sceneFullModelFromProgressive(model: any) {
    const next = Object.assign({}, model);
    next.src = String(model.fullSrc || "").trim();
    next.progressive = false;
    return next;
  }

  function sceneModelAssetHasContent(asset: any) {
    if (!asset || typeof asset !== "object") return false;
    return (Array.isArray(asset.objects) && asset.objects.length > 0)
      || (Array.isArray(asset.points) && asset.points.length > 0)
      || (Array.isArray(asset.labels) && asset.labels.length > 0)
      || (Array.isArray(asset.sprites) && asset.sprites.length > 0)
      || (Array.isArray(asset.html) && asset.html.length > 0)
      || (Array.isArray(asset.lights) && asset.lights.length > 0)
      || (Array.isArray(asset.animations) && asset.animations.length > 0)
      || (Array.isArray(asset.skins) && asset.skins.length > 0)
      || (Array.isArray(asset.nodes) && asset.nodes.length > 0);
  }

  function sceneModelHydrationOutcomeDetail(outcome: any, expectedGeneration?: any) {
    if (Array.isArray(outcome)) {
      const entries = outcome.filter(function(entry) { return entry && typeof entry === "object"; });
      const expected = Math.max(0, Math.floor(sceneNumber(expectedGeneration, 0)));
      const committed = entries.filter(function(entry) {
        return entry.committed === true && entry.stale !== true && (expected <= 0 || Number(entry.generation) === expected);
      });
      const source = committed.length ? committed : entries;
      return source.sort(function(a, b) {
        return Math.max(0, Math.floor(sceneNumber(b.generation, 0))) - Math.max(0, Math.floor(sceneNumber(a.generation, 0)));
      })[0] || null;
    }
    return outcome && typeof outcome === "object" ? outcome : null;
  }

  function sceneCreateProgressiveModelToken(state: any, models: any, previewGeneration?: any) {
    if (!state) return null;
    const token = {
      id: Math.max(0, Math.floor(sceneNumber(state._modelProgressiveTokenID, 0))) + 1,
      models,
      previewGeneration: Math.max(0, Math.floor(sceneNumber(previewGeneration, state._modelHydrationGeneration))),
      fullGeneration: 0,
      cancelled: false,
      resolveRender: null as any,
      renderTimeout: null as any,
    };
    state._modelProgressiveTokenID = token.id;
    state._modelProgressiveToken = token;
    return token;
  }

  function sceneProgressiveModelTokenCurrent(state: any, token: any) {
    return Boolean(state && token && state._modelProgressiveToken === token && token.cancelled !== true);
  }

  function cancelSceneProgressiveModelLifecycle(state: any) {
    if (!state || !state._modelProgressiveToken) return;
    state._modelProgressiveToken.cancelled = true;
    if (typeof state._modelProgressiveToken.resolveRender === "function") {
      state._modelProgressiveToken.resolveRender(false);
    }
    if (state._modelProgressiveToken.renderTimeout != null) {
      clearTimeout(state._modelProgressiveToken.renderTimeout);
      state._modelProgressiveToken.renderTimeout = null;
    }
    state._modelProgressiveToken = null;
  }

  function notifySceneProgressiveModelRenderCommitted(state: any) {
    const token = state && state._modelProgressiveToken;
    if (!token || typeof token.resolveRender !== "function") return;
    const resolve = token.resolveRender;
    token.resolveRender = null;
    if (token.renderTimeout != null) {
      clearTimeout(token.renderTimeout);
      token.renderTimeout = null;
    }
    resolve(sceneProgressiveModelTokenCurrent(state, token));
  }

  function sceneProgressiveModelWaitForRender(state: any, token: any, mount: any, entry: any, canRender: any, timeoutMS?: any) {
    return new Promise(function(resolve) {
      if (!sceneProgressiveModelTokenCurrent(state, token)) {
        resolve(false);
        return;
      }
      token.resolveRender = resolve;
      if (typeof canRender === "function" && !canRender()) {
        publishSceneProgressiveModelStatus(mount, "full-pending-render", {
          modelID: entry && entry.model ? entry.model.id : "",
          modelIndex: entry ? entry.index : 0,
          previewSrc: entry && entry.model ? entry.model.previewSrc : "",
          fullSrc: entry && entry.model ? entry.model.fullSrc : "",
          error: "render paused",
        });
        return;
      }
      token.renderTimeout = setTimeout(function() {
        if (token.resolveRender !== resolve) return;
        token.renderTimeout = null;
        token.resolveRender = null;
        if (state && state._modelProgressiveToken === token) {
          state._modelProgressiveToken = null;
        }
        token.cancelled = true;
        publishSceneProgressiveModelStatus(mount, "full-render-timeout", {
          modelID: entry && entry.model ? entry.model.id : "",
          modelIndex: entry ? entry.index : 0,
          previewSrc: entry && entry.model ? entry.model.previewSrc : "",
          fullSrc: entry && entry.model ? entry.model.fullSrc : "",
          error: "render wait timed out",
        });
      }, Math.max(1, Math.floor(sceneNumber(timeoutMS, 2000))));
    });
  }

  function scheduleSceneProgressiveModelLifecycle(state: any, mount: any, initialHydration: any, applyModels: any, options?: any) {
    if (!state || typeof applyModels !== "function") return null;
    const opts = options && typeof options === "object" ? options : {};
    const canRender = typeof opts.canRender === "function" ? opts.canRender : null;
    const renderTimeoutMS = Math.max(1, Math.floor(sceneNumber(opts.renderTimeoutMS, 2000)));
    const restorePreview = typeof opts.restorePreview === "function" ? opts.restorePreview : null;
    const models = Array.isArray(opts.models) ? opts.models : (Array.isArray(state.models) ? state.models : []);
    const entries = sceneProgressiveModelEntries(models);
    if (!entries.length) return null;
    const previewGeneration = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0)));
    const variantScope = state._modelTextureVariantScope;
    let token: any = null;
    const lifecycle = Promise.resolve(initialHydration).then(function(outcome) {
      const hydration = sceneModelHydrationOutcomeDetail(outcome, previewGeneration);
      if (!hydration || hydration.committed !== true || hydration.stale === true || Number(hydration.generation) !== previewGeneration || state.models !== models) {
        return null;
      }
      token = sceneCreateProgressiveModelToken(state, models, previewGeneration);
      if (!sceneProgressiveModelTokenCurrent(state, token)) {
        return null;
      }
      entries.forEach(function(entry) {
        publishSceneProgressiveModelStatus(mount, "preview-ready", {
          modelID: entry.model.id,
          modelIndex: entry.index,
          previewSrc: entry.model.previewSrc,
          fullSrc: entry.model.fullSrc,
        });
      });
      return Promise.all(entries.map(function(entry) {
        return loadSceneModelAsset(entry.model.fullSrc, mount, {
          state,
          generation: previewGeneration,
          modelID: entry.model.id || "",
          modelIndex: entry.index,
          morphWeights: entry.model.morphWeights || null,
          stage: "progressive-preload",
          variantScope,
        }).then(function(asset) {
          if (!sceneModelAssetHasContent(asset)) {
            publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
              modelID: entry.model.id,
              modelIndex: entry.index,
              previewSrc: entry.model.previewSrc,
              fullSrc: entry.model.fullSrc,
              error: "empty model asset",
            });
            return { ok: false, entry, error: "empty model asset" };
          }
          return { ok: true, entry, asset };
        }, function(error) {
          publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
            modelID: entry.model.id,
            modelIndex: entry.index,
            previewSrc: entry.model.previewSrc,
            fullSrc: entry.model.fullSrc,
            error: error && error.message ? error.message : error,
          });
          return { ok: false, entry, error };
        });
      }));
    }).then(function(results) {
      if (!sceneProgressiveModelTokenCurrent(state, token) || !Array.isArray(results) || !results.some(function(result) { return result && result.ok; })) {
        return null;
      }
      const nextModels = models.map(function(model: any, index: any) {
        const matched = results.find(function(result) {
          return result && result.ok && result.entry && result.entry.index === index;
        });
        return matched ? sceneFullModelFromProgressive(model) : model;
      });
      const firstOK = results.find(function(result) { return result && result.ok; })!;
      publishSceneProgressiveModelStatus(mount, "swap-issued", {
        modelID: firstOK.entry.model.id,
        modelIndex: firstOK.entry.index,
        previewSrc: firstOK.entry.model.previewSrc,
        fullSrc: firstOK.entry.model.fullSrc,
      });
      if (!sceneProgressiveModelTokenCurrent(state, token) || state.models !== models) {
        return null;
      }
      const swapResult = applyModels(nextModels);
      token.fullGeneration = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0)));
      return Promise.resolve(swapResult).then(function(outcome) {
        const hydration = sceneModelHydrationOutcomeDetail(outcome, token.fullGeneration);
        if (!sceneProgressiveModelTokenCurrent(state, token) || !hydration || hydration.committed !== true || hydration.stale === true || Number(hydration.generation) !== Number(token.fullGeneration)) {
          if (restorePreview) {
            restorePreview(models);
          }
          publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
            modelID: firstOK.entry.model.id,
            modelIndex: firstOK.entry.index,
            previewSrc: firstOK.entry.model.previewSrc,
            fullSrc: firstOK.entry.model.fullSrc,
            error: hydration && hydration.failureStage ? hydration.failureStage : "full hydration failed",
          });
          return null;
        }
        return sceneProgressiveModelWaitForRender(state, token, mount, firstOK.entry, canRender, renderTimeoutMS).then(function(rendered) {
          if (!rendered || !sceneProgressiveModelTokenCurrent(state, token)) {
            return null;
          }
          const settled = firstOK;
          state._modelProgressiveToken = null;
          state._modelProgressiveLastSettledGeneration = token.fullGeneration;
          token.cancelled = true;
          token.resolveRender = null;
          return settled;
        });
      }).then((settled: any): any => {
        if (!settled) return null;
        publishSceneProgressiveModelStatus(mount, "full-settled", {
          modelID: settled.entry.model.id,
          modelIndex: settled.entry.index,
          previewSrc: settled.entry.model.previewSrc,
          fullSrc: settled.entry.model.fullSrc,
        });
        return null;
      });
    }).catch(function(error) {
      if (sceneProgressiveModelTokenCurrent(state, token)) {
        publishSceneProgressiveModelStatus(mount, "full-preload-failed", {
          error: error && error.message ? error.message : error,
        });
      }
    });
    return lifecycle;
  }


  // Public prewarm hook for progressive single-engine upgrades (e.g. a boot
  // script that swaps a preview mount from a small preview GLB to the full
  // model without tearing down/re-mounting the engine). Fetching + parsing a
  // model asset ahead of the actual swap lands the parsed result in the
  // module-level asset cache. JSON assets remain reusable by a later mount.
  // GLB/glTF preloads are intentionally neutral and do not populate a
  // renderer-scoped parsed cache: guessing a backend here would let one mount
  // choose texture URIs for another. Safe to call with no mounted engine;
  // resolves to the parsed asset ({objects, points, labels, sprites, html,
  // lights, ...}, all empty arrays on failure) so callers can verify the load
  // actually produced content before committing to a swap.
  window.__gosx_scene3d_preload_model = function(src: any, meta: any = null) {
    return loadSceneModelAsset(String(src || "").trim(), null, meta);
  };
  if (typeof window !== "undefined") {
    window.__gosx_runtime_payload_normalizers = window.__gosx_runtime_payload_normalizers || {};
    window.__gosx_runtime_payload_normalizers.GoSXScene3D = function(props: any, _entry: any, helpers: any) {
      if (props && props.scene) helpers.inflateSceneShaderLib(props.scene);
      return props || null;
    };
    window.__gosx = window.__gosx || {};
    window.__gosx.scene3d = window.__gosx.scene3d || {};
    window.__gosx.scene3d.preloadModel = function(src: any) {
      return window.__gosx_scene3d_preload_model(src);
    };
    window.__gosx.scene3d.setPerformanceTelemetry = function(enabled: any) {
      window.__gosx_scene3d_perf = enabled === true;
      return window.__gosx_scene3d_perf;
    };
    window.__gosx.scene3d.isPerformanceTelemetryEnabled = function() {
      return window.__gosx_scene3d_perf === true;
    };
  }
  let modelHydration: any;
  function sceneModelHydrationAPI() {
    return modelHydration ||= window.__gosx_scene3d_model_hydration_api.create(
      { get hashLightContent() { return typeof hashLightContent !== "undefined" ? hashLightContent : undefined; } },
      sceneBool, normalizeSceneMaterialKind, sceneObjectMaterialKindValue, sceneObjectMaterialValue, ensureAnimationFeatureLoaded, ensureGLTFFeatureLoaded, gosxSceneEmit,
      normalizeSceneHTML, normalizeSceneLabel, normalizeSceneLight, normalizeSceneObject,
      normalizeScenePointsEntry, normalizeSceneSprite, publishSceneModelAssetStatus,
      publishSceneModelHydrationStatus, sceneAffineDeterminant, sceneAffineNormalMatrix,
      sceneApplyModelObjectHiddenState, sceneApplyModelSkinPose,
      sceneClearHydratedModelRecords, sceneCloneModelMeshIndices,
      sceneCrowdBatchTouch, sceneDestroyModelWasmMixers,
      sceneDestroyStagedModelHydrations, sceneInstancedGLBBatchIDs,
      sceneInstancedGLBBatchParents, sceneInstancedGLBTints, sceneMergeModelGear,
      sceneMatrixTransformInto, sceneModelAssetCache, sceneModelAssetReady,
      sceneModelHasNodeAnimations,
      sceneModelHasOwnMorphs, sceneModelHasSkins, sceneModelHasWeightAnimations,
      sceneModelHydrationIsCurrent, sceneModelHydrationOutcome, sceneModelMaxScale,
      sceneModelTransform, sceneModelTransformMatrix,
      sceneModelTransformMeshFloats, sceneModelTransformTangents,
      sceneNormalizeDirection, sceneNumber, scenePrepareModelSkinPlayback,
      sceneRegisterStaticModelLiveRecord, sceneReusableRigidInstance,
      sceneReusableStaticModelHydration, sceneRigidInstanceHydrationKey,
      sceneRigidMembershipDescriptor, sceneRigidPrimitiveGeometry, sceneRotatePoint,
      sceneStaticModelHydrationKey, sceneTypedFloatArray,
    );
  }
  async function sceneLoadModelHydration() {
    if (!window.__gosx_scene3d_model_hydration_api) await sceneEnsureLazyChunkLoaded("model-hydration");
    return sceneModelHydrationAPI();
  }
  async function loadSceneModelAsset(src: string, mount: any, meta: any) {
    return (await sceneLoadModelHydration()).loadSceneModelAsset(src, mount, meta);
  }
  function sceneModelHasSkins(skins: any) {
    return Array.isArray(skins) && skins.some(function(skin) {
      return Boolean(skin && Array.isArray(skin.joints) && skin.joints.length > 0 && skin.inverseBindMatrices);
    });
  }

  // True when any parsed animation channel drives morph weights, so a model
  // without skins still needs a mixer record and per-frame pose ticks.
  // Parsed channels carry `property` — no tolerant aliases.
  function sceneModelHasWeightAnimations(asset: any) {
    const animations = asset && Array.isArray(asset.animations) ? asset.animations : [];
    for (let index = 0; index < animations.length; index += 1) {
      const channels = animations[index] && Array.isArray(animations[index].channels)
        ? animations[index].channels
        : [];
      for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
        const channel = channels[channelIndex];
        if (channel && channel.property === "weights") {
          return true;
        }
      }
    }
    return false;
  }

  // True when any parsed animation channel drives rigid node TRS, so a
  // non-skinned, weights-free model still needs a mixer record and per-frame
  // pose ticks (one record per model, shared with skins/morphs).
  // True when the model sets its own morph weights and the asset kept morph
  // targets for them: the model needs a record that folds its weights.
  function sceneModelHasOwnMorphs(asset: any, model: any) {
    return Boolean(model && model.morphWeights && asset && Array.isArray(asset.objects) && asset.objects.some((o: any) => o && o._morphAnim));
  }

  function sceneModelHasNodeAnimations(asset: any) {
    const animations = asset && Array.isArray(asset.animations) ? asset.animations : [];
    for (let index = 0; index < animations.length; index += 1) {
      const channels = animations[index] && Array.isArray(animations[index].channels)
        ? animations[index].channels
        : [];
      for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
        const channel = channels[channelIndex];
        if (channel && (channel.property === "translation"
          || channel.property === "rotation"
          || channel.property === "scale")) {
          return true;
        }
      }
    }
    return false;
  }

  function sceneOwns(source: any, key: any) {
    return Boolean(source && Object.prototype.hasOwnProperty.call(source, key));
  }


  function sceneApplyCameraLiveEvent(state: any, payload: any) {
    if (!state || !sceneIsPlainObject(payload) || !sceneIsPlainObject(payload.camera)) {
      return false;
    }
    const nextCamera = normalizeSceneCamera(payload.camera, state.camera);
    if (sceneCameraEquivalent(state.camera, nextCamera)) {
      return false;
    }
    state.camera = nextCamera;
    return true;
  }

  function sceneHydrationModels(state: any, props: any) {
    const models = Array.isArray(state && state.models) ? state.models : sceneModels(props);
    const instancedGLBMeshes = Array.isArray(state && state.instancedGLBMeshes)
      ? state.instancedGLBMeshes
      : sceneInstancedGLBMeshes(props);
    // _worldModels are the models of the resident world cells (world-host.ts).
    return models.concat(sceneInstancedGLBModelsFromBatches(instancedGLBMeshes), state?._worldModels || []);
  }

  function sceneClearHydratedModelRecords(state: any) {
    if (!state || !state._hydratedModelRecords) {
      return;
    }
    const records = state._hydratedModelRecords;
    for (const id of (Array.isArray(records.objects) ? records.objects : [])) {
      state.objects.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.labels) ? records.labels : [])) {
      state.labels.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.sprites) ? records.sprites : [])) {
      state.sprites.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.html) ? records.html : [])) {
      state.html.delete(sceneObjectKey(id));
    }
    for (const id of (Array.isArray(records.lights) ? records.lights : [])) {
      state.lights.delete(sceneObjectKey(id));
    }
    if (Array.isArray(records.points) && records.points.length > 0 && Array.isArray(state.points)) {
      const pointIDs = new Set(records.points.map(function(id: any) { return sceneObjectKey(id); }));
      state.points = state.points.filter(function(point: any) {
        return !pointIDs.has(sceneObjectKey(point && point.id));
      });
    }
    state._hydratedModelRecords = null;
  }

  // Free motion mixers attached to model records before they are dropped
  // (re-hydration, failed staging, supersession or teardown). The name is kept
  // for compatibility with source-level consumers from the original WASM-only
  // cleanup, but JS mixers are resources too and must follow the same lifetime.
  function sceneDestroyModelWasmMixers(records: any) {
    if (!Array.isArray(records)) {
      return;
    }
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) {
        continue;
      }
      if (record.wasmMixer && typeof window !== "undefined" && typeof window.__gosx_motion_mixer_destroy === "function") {
        window.__gosx_motion_mixer_destroy(record.wasmMixer);
        record.wasmMixer = 0;
        record.wasmMixerActive = false;
      }
      if (record.mixer && typeof record.mixer.dispose === "function") {
        record.mixer.dispose();
        record.mixer = null;
      }
    }
  }

  function sceneModelHydrationCounts(modelCount: any) {
    return {
      models: Math.max(0, Math.floor(sceneNumber(modelCount, 0))),
      objects: 0,
      points: 0,
      labels: 0,
      sprites: 0,
      html: 0,
      lights: 0,
    };
  }

  function sceneModelHydrationOutcome(counts: any, generation: any, outcome: any, committed: any, stale: any, failureStage: any) {
    return Object.assign({}, counts, {
      generation,
      outcome: String(outcome || ""),
      committed: Boolean(committed),
      stale: Boolean(stale),
      failureStage: String(failureStage || ""),
    });
  }

  // Identity-root rigid stages share immutable primitive streams from the same
  // decoded asset. The asset's vertex identity also scopes texture variants and
  // node transforms; animated/morph/live stages never enter this cache.
  const sceneRigidPrimitiveGeometry = new WeakMap();

  const sceneRigidPreparationModel = { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0,
    scaleX: 1, scaleY: 1, scaleZ: 1, _shareRigidGeometry: true };
  window.__gosx_scene3d_api.modelGeometry = { skin: sceneModelHasSkins, weights: sceneModelHasWeightAnimations, nodes: sceneModelHasNodeAnimations, prepare: function(raw: any) {
    return sceneRigidPrimitiveGeometry.get(raw.vertices) || sceneModelHydrationAPI().instantiateObject(raw, sceneRigidPreparationModel, "", 0, null)?.vertices;
  } };

  function sceneDestroyStagedModelHydrations(results: any) {
    for (let index = 0; index < results.length; index += 1) {
      const staged = results[index] && results[index].staged;
      if (staged) {
        sceneDestroyModelWasmMixers(staged.modelSkins);
      }
    }
  }


  async function hydrateSceneStateModels(state: any, props: any) {
    if (!state) {
      return sceneModelHydrationOutcome(sceneModelHydrationCounts(0), 0, "failed", false, false, "state");
    }
    const generation = Math.max(0, Math.floor(sceneNumber(state._modelHydrationGeneration, 0))) + 1;
    state._modelHydrationGeneration = generation;
    // A failed replacement leaves these declarations uncommitted. Compatible binary poses may still
    // advance the last committed generation afterward. _modelHydrationFailed ends a motion frame's wait for it.
    state._modelHydrationUncommitted = true; state._modelHydrationFailed = false;
    // An exception that escapes before the commit will not commit the generation either, so it ends that wait too, unless a newer generation has begun.
    try { return await sceneHydrateModelGeneration(state, props, generation); } catch (error) { if (state._modelHydrationUncommitted && sceneModelHydrationIsCurrent({ state, generation })) state._modelHydrationFailed = true; throw error; }
  }

  async function sceneHydrateModelGeneration(state: any, props: any, generation: number) {
    let models;
    try {
      // Commands can replace the declaration arrays while their assets are in
      // flight. Clone the fully-expanded list once so this generation has an
      // immutable, deterministic declaration order.
      models = sceneHydrationModels(state, props).map(sceneCloneHydrationModel);
    } catch (error) {
      const counts = sceneModelHydrationCounts(0); state._modelHydrationFailed = true;
      publishSceneModelHydrationStatus(state._modelStatusMount, "failed", {
        generation,
        currentGeneration: state._modelHydrationGeneration,
        committed: false,
        stage: "declarations",
        error: error && (error as Error).message ? (error as Error).message : error,
        counts,
      });
      return sceneModelHydrationOutcome(counts, generation, "failed", false, false, "declarations");
    }

    const counts = sceneModelHydrationCounts(models.length);
    publishSceneModelHydrationStatus(state._modelStatusMount, "loading", {
      generation,
      currentGeneration: generation,
      committed: false,
      counts,
    });
    if (!models.length) {
      sceneDestroyModelWasmMixers(state._modelSkins);
      sceneClearHydratedModelRecords(state);
      state._modelAnimations = [];
      state._modelSkins = [];
      state._modelHydrationUncommitted = false;
      publishSceneModelHydrationStatus(state._modelStatusMount, "committed", {
        generation,
        currentGeneration: generation,
        committed: true,
        counts,
      });
      gosxSceneEmit("info", "model-hydration-committed", {
        generation,
        committed: true,
        stale: false,
        models: 0,
      });
      return sceneModelHydrationOutcome(counts, generation, "committed", true, false, "");
    }

    const api = window.__gosx_scene3d_model_hydration_api ? sceneModelHydrationAPI() : await sceneLoadModelHydration();
    if (!sceneModelHydrationIsCurrent({state, generation})) {
      return sceneModelHydrationOutcome(counts, generation, "stale", false, true, "");
    }
    return api.hydrateGeneration(state, generation, models, counts);
  }

  function normalizeSceneCapabilityTier(value: any) {
    switch (String(value || "").trim().toLowerCase()) {
      case "constrained":
      case "balanced":
      case "full":
        return String(value).trim().toLowerCase();
      default:
        return "";
    }
  }

  function sceneMediaQueryMatches(query: any) {
    if (!query || typeof window.matchMedia !== "function") {
      return false;
    }
    try {
      return Boolean(window.matchMedia(query).matches);
    } catch (_error) {
      return false;
    }
  }

  function sceneEnvironmentState() {
    if (window.__gosx
      && window.__gosx.environment
      && typeof window.__gosx.environment.get === "function") {
      return window.__gosx.environment.get();
    }
    return null;
  }

  // sceneExtractCSSVarTransitionTiming scans the original props for materials
  // or environment with a transition config and returns the first timing found.
  // This is stashed on the mount element so the planner can use it as a default
  // when CSS var values change.
  function sceneExtractCSSVarTransitionTiming(props: any) {
    var scene = props && props.scene;
    if (!scene || typeof scene !== "object") return null;
    var materials = Array.isArray(scene.materials) ? scene.materials : [];
    for (var i = 0; i < materials.length; i++) {
      var m = materials[i];
      if (m && m.transition && typeof m.transition === "object") {
        var update = m.transition.update || m.transition;
        var duration = typeof update.duration === "number" ? update.duration
          : typeof update.duration === "string" ? parseFloat(update.duration) * (update.duration.indexOf("ms") >= 0 ? 1 : 1000)
          : 0;
        if (duration > 0) {
          return { duration: duration, easing: update.easing || "ease-in-out" };
        }
      }
    }
    var env = scene.environment;
    if (env && env.transition && typeof env.transition === "object") {
      var envUpdate = env.transition.update || env.transition;
      var envDuration = typeof envUpdate.duration === "number" ? envUpdate.duration : 0;
      if (envDuration > 0) {
        return { duration: envDuration, easing: envUpdate.easing || "ease-in-out" };
      }
    }
    return null;
  }

  function sceneCapabilityProfile(props: any) {
    const requestedTier = normalizeSceneCapabilityTier(props && props.capabilityTier);
    const environment: any = sceneEnvironmentState();
    const navigatorRef: any = window && window.navigator ? window.navigator : {};
    // Reuse the selected adapter's classification; unknown metadata still needs
    // the legacy probe so capability and fallback policy remain unchanged.
    const gpuPreferred = scenePrefersWebGPU(props) && !sceneRequiresWebGL(props) && !sceneForcesWebGL(props)
      && !sceneBool(props && props.preferCanvas, false) && !sceneNeedsWebGLForWebGPUCoverage(props)
      && typeof sceneWebGPUAvailable === "function" && sceneWebGPUAvailable();
    const verdict = gpuPreferred ? chooseSceneBackend(sceneBackendCapsOf(props), { preferWebGPU: true }, { webgpu: true, webgl: true }) : null;
    const gpuSelected = gpuPreferred && (!verdict || verdict.backend === "webgpu");
    const gpuProbe = gpuSelected && typeof window.__gosx_scene3d_webgpu_probe === "function" ? window.__gosx_scene3d_webgpu_probe() : null;
    const adapter = gpuProbe && gpuProbe.adapter;
    const info = gpuProbe && gpuProbe.adapterInfo || adapter && adapter.info || {};
    const gpuMetadata = { vendor: String(info.vendor || ""), renderer: [info.architecture, info.description].filter(Boolean).join(" ") };
    // Browsers moved the flag from the adapter to its info.
    const gpuFallback = Boolean(adapter && (adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter));
    const gpuClassified = gpuFallback || Boolean(adapter && (gpuMetadata.vendor + gpuMetadata.renderer).trim());
    const webglProbe = !gpuClassified && sceneBool(props && props.preferWebGL, true) ? sceneProbeWebGLRenderer() : null;
    const softwareWebGL = gpuClassified ? gpuFallback || sceneWebGLRendererLooksSoftware(gpuMetadata) : Boolean(webglProbe && webglProbe.available && webglProbe.software);
    const coarsePointer = environment ? Boolean(environment.coarsePointer) : (sceneMediaQueryMatches("(pointer: coarse)") || sceneMediaQueryMatches("(any-pointer: coarse)"));
    const hover = environment ? Boolean(environment.hover) : (sceneMediaQueryMatches("(hover: hover)") || sceneMediaQueryMatches("(any-hover: hover)"));
    const reducedData = environment ? Boolean(environment.reducedData) : sceneMediaQueryMatches("(prefers-reduced-data: reduce)");
    const lowPower = (environment ? Boolean(environment.lowPower) : false) || softwareWebGL;
    const visualViewportActive = environment ? Boolean(environment.visualViewportActive) : Boolean(window.visualViewport);
    const deviceMemory = sceneNumber(environment && environment.deviceMemory, sceneNumber(navigatorRef && navigatorRef.deviceMemory, 0));
    const hardwareConcurrency = Math.max(0, Math.floor(sceneNumber(environment && environment.hardwareConcurrency, sceneNumber(navigatorRef && navigatorRef.hardwareConcurrency, 0))));
    // Device-capability gate via the single source of truth gosxLowEndHardware
    // (05-document-env), preferring the value already computed in the environment
    // snapshot. This is what previously drifted (OR vs AND) and throttled capable
    // phones to the low-power GPU; deriving it from one helper prevents recurrence.
    const lowEndHardware = environment && typeof environment.lowEndHardware === "boolean"
      ? environment.lowEndHardware
      : gosxLowEndHardware(deviceMemory, hardwareConcurrency);
    const constrainedHardware = lowPower || reducedData || lowEndHardware;

    let tier = requestedTier;
    if (!tier) {
      if ((coarsePointer && constrainedHardware) || reducedData || lowPower) {
        tier = "constrained";
      } else if (coarsePointer) {
        tier = "balanced";
      } else {
        tier = "full";
      }
    }

    return {
      tier,
      coarsePointer,
      hover,
      reducedData,
      lowPower,
      softwareWebGL,
      visualViewportActive,
      deviceMemory,
      hardwareConcurrency,
    };
  }

  function sceneCapabilityWebGLPreference(props: any, capability: any) {
    if (sceneRequiresWebGL(props) || sceneForcesWebGL(props)) {
      return "force";
    }
    if (!sceneBool(props && props.preferWebGL, true)) {
      return "disabled";
    }
    if (sceneBool(props && props.preferCanvas, false)) {
      return "avoid";
    }
    if (!capability) {
      return "prefer";
    }
    if (capability.reducedData || capability.lowPower) {
      return "avoid";
    }
    if (capability.tier === "constrained" && capability.coarsePointer) {
      return "avoid";
    }
    return "prefer";
  }

  function sceneCapabilityWebGPUPreference(props: any, capability: any) {
    if (sceneRequiresWebGL(props) || sceneForcesWebGL(props) || sceneBool(props && props.preferCanvas, false)) {
      return "disabled";
    }
    if (scenePrefersWebGPU(props)) {
      return "prefer";
    }
    return sceneCapabilityWebGLPreference(props, capability) === "prefer" ? "prefer" : "avoid";
  }

  function sceneRendererFallbackReason(props: any, capability: any, rendererKind: any) {
    if (rendererKind === "webgl") {
      return "";
    }
    if (sceneCapabilityWebGPUPreference(props, capability) === "prefer") {
      return sceneNeedsWebGLForWebGPUCoverage(props) ? "webgpu-feature-gap" : "webgpu-unavailable";
    }
    switch (sceneCapabilityWebGLPreference(props, capability)) {
      case "disabled":
        return "webgl-disabled";
      case "avoid":
        return "environment-constrained";
      default:
        return sceneBool(props && props.preferWebGL, true) ? "webgl-unavailable" : "";
    }
  }

  function sceneCapabilityChanged(prev: any, next: any) {
    if (!prev || !next) {
      return true;
    }
    return prev.tier !== next.tier
      || prev.coarsePointer !== next.coarsePointer
      || prev.hover !== next.hover
      || prev.reducedData !== next.reducedData
      || prev.lowPower !== next.lowPower
      || prev.softwareWebGL !== next.softwareWebGL
      || prev.visualViewportActive !== next.visualViewportActive
      || prev.deviceMemory !== next.deviceMemory
      || prev.hardwareConcurrency !== next.hardwareConcurrency;
  }

  function defaultSceneMaxDevicePixelRatio(capability: any) {
    if (capability && (capability.reducedData || capability.lowPower)) {
      switch (capability.tier) {
        case "constrained":
          return 1.25;
        case "balanced":
          return 1.5;
        default:
          return 1.75;
      }
    }
    switch (capability && capability.tier) {
      case "constrained":
        return 1.5;
      case "balanced":
        return 1.75;
      default:
        return 2;
    }
  }

  function applySceneCapabilityState(mount: any, props: any, capability: any) {
    if (!mount || !capability) {
      return;
    }
    setAttrValue(mount, "data-gosx-scene3d-capability-tier", capability.tier);
    setAttrValue(mount, "data-gosx-scene3d-coarse-pointer", capability.coarsePointer ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-hover", capability.hover ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-reduced-data", capability.reducedData ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-low-power", capability.lowPower ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-software-webgl", capability.softwareWebGL ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-require-webgl", sceneRequiresWebGL(props) ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-visual-viewport", capability.visualViewportActive ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-webgl-preference", sceneCapabilityWebGLPreference(props, capability));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-preference", sceneCapabilityWebGPUPreference(props, capability));
    setAttrValue(mount, "data-gosx-scene3d-device-memory", capability.deviceMemory > 0 ? capability.deviceMemory : "");
    setAttrValue(mount, "data-gosx-scene3d-hardware-concurrency", capability.hardwareConcurrency > 0 ? capability.hardwareConcurrency : "");
  }

  function sceneWebGPULimitKey(name: any) {
    return String(name || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function sceneWebGPULimitValue(limits: any, name: any) {
    if (!limits || typeof limits !== "object") {
      return "";
    }
    const wanted = sceneWebGPULimitKey(name);
    for (const key of Object.keys(limits)) {
      if (sceneWebGPULimitKey(key) !== wanted) {
        continue;
      }
      const value = Number(limits[key]);
      return Number.isFinite(value) ? value : "";
    }
    return "";
  }

  function sceneWebGPULimitList(limits: any) {
    if (!limits || typeof limits !== "object") {
      return "";
    }
    return Object.keys(limits).sort().map(function(key) {
      const value = Number(limits[key]);
      return Number.isFinite(value) ? key + "=" + value : "";
    }).filter(Boolean).join(",");
  }

  // sceneRenderTruthAPI resolves the shared render-truth helpers. Returns null
  // when 15a-scene-postfx-shared.ts is absent, and every caller null-checks.
  function sceneRenderTruthAPI() {
    if (typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api) {
      return window.__gosx_scene3d_render_truth_api;
    }
    return null;
  }

  // Publish the actual backend, adapter, implementation and fallback as one
  // machine-readable record. The journal preserves backend transitions that
  // the final selection alone cannot explain after a recovered device loss.
  function sceneRenderBackendTruth(mount: any, renderer: any, fallbackReason: any, degraded: any) {
    const api = sceneRenderTruthAPI();
    const kind = renderer && renderer.kind ? renderer.kind : "";
    const diag = renderer && typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
    let adapterInfo = diag && diag.adapterInfo ? diag.adapterInfo : {}; const probe = typeof window !== "undefined" && window.__gosx && window.__gosx.scene3dWebGLProbe; if (kind === "webgl" && probe) adapterInfo = Object.assign({}, adapterInfo, { vendor: adapterInfo.vendor || probe.vendor || "", device: adapterInfo.device || probe.renderer || "", description: adapterInfo.description || probe.renderer || "" });
    const truth = {
      backend: kind,
      // This identifies shader-backed APIs; draw and frame evidence is separate.
      gpu: kind === "webgpu" || kind === "webgl",
      fallbackReason: fallbackReason || "",
      dropped: Array.isArray(degraded) ? degraded.slice() : [],
      implementation: api ? api.implementation(adapterInfo) : "",
      browserEngine: api && typeof api.browserEngine === "function" ? api.browserEngine() : "",
      adapter: api && typeof api.adapterLabel === "function" ? api.adapterLabel(adapterInfo) : "",
      adapterInfo: {
        vendor: adapterInfo.vendor || "",
        architecture: adapterInfo.architecture || "",
        device: adapterInfo.device || "",
        description: adapterInfo.description || "",
      },
      deviceLost: !!(diag && diag.deviceLost),
      initError: (diag && diag.initError) || "",
      lastError: (diag && diag.lastError) || "",
      shaderDiagnostics: (diag && diag.shaderDiagnostics) || { messages: 0, errors: 0 },
      events: api && typeof api.events === "function" ? api.events() : [],
    };
    if (mount && typeof mount.setAttribute === "function") {
      let encoded = "";
      try {
        encoded = JSON.stringify(truth);
      } catch (_err) {
        encoded = "";
      }
      setAttrValue(mount, "data-gosx-scene3d-render-backend-truth", encoded);
      setAttrValue(mount, "data-gosx-scene3d-render-gpu", truth.gpu ? "true" : "false");
      setAttrValue(mount, "data-gosx-scene3d-render-implementation", truth.implementation);
      mount.__gosxScene3DRenderBackendTruth = truth;
    }
    return truth;
  }

  function applySceneRendererState(mount: any, renderer: any, fallbackReason?: any, degraded?: any) {
    if (!mount) {
      return;
    }
    const chosenBackend = renderer && renderer.kind ? renderer.kind : "";
    setAttrValue(mount, "data-gosx-scene3d-renderer", chosenBackend);
    setAttrValue(mount, "data-gosx-scene3d-renderer-fallback", fallbackReason || "");
    // data-gosx-scene3d-backend mirrors the renderer kind (canonical chosen backend name).
    setAttrValue(mount, "data-gosx-scene3d-backend", chosenBackend);
    // Journal every backend selection and swap with a timestamp. A final-state
    // attribute cannot describe "mounted on WebGPU, device died at t=8.2s,
    // continued on WebGL"; an ordered log can, and that sequence is the shape
    // of the intermittent, environment-specific defects that cost the most time.
    const truthAPI = sceneRenderTruthAPI();
    if (truthAPI && typeof truthAPI.record === "function") {
      truthAPI.record("backend", chosenBackend + (fallbackReason ? " fallback=" + fallbackReason : ""));
    }
    sceneRenderBackendTruth(mount, renderer, fallbackReason, degraded);
    // data-gosx-scene3d-dropped lists features skipped per the backendCaps degraded verdict.
    setAttrValue(mount, "data-gosx-scene3d-dropped",
      Array.isArray(degraded) && degraded.length > 0 ? degraded.join(",") : "");
    if (Array.isArray(degraded) && degraded.indexOf("postfx") >= 0) {
      setAttrValue(mount, "data-gosx-scene3d-postfx", "dropped");
    }
    const webgpuDiagnostics = renderer && renderer.kind === "webgpu" && typeof renderer.diagnostics === "function"
      ? renderer.diagnostics()
      : null;
    const webgpuAdapterLimits = webgpuDiagnostics && webgpuDiagnostics.adapterLimits ? webgpuDiagnostics.adapterLimits : null;
    const webgpuDeviceLimits = webgpuDiagnostics && webgpuDiagnostics.deviceLimits ? webgpuDiagnostics.deviceLimits : null;
    const webgpuRequiredLimits = webgpuDiagnostics && webgpuDiagnostics.requiredLimits ? webgpuDiagnostics.requiredLimits : null;
    setAttrValue(mount, "data-gosx-scene3d-webgpu-features", webgpuDiagnostics && Array.isArray(webgpuDiagnostics.requestedFeatures) ? webgpuDiagnostics.requestedFeatures.join(",") : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-required-features", webgpuDiagnostics && Array.isArray(webgpuDiagnostics.requiredFeatures) ? webgpuDiagnostics.requiredFeatures.join(",") : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-features", webgpuDiagnostics && Array.isArray(webgpuDiagnostics.deviceFeatures) ? webgpuDiagnostics.deviceFeatures.join(",") : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-required-limits", sceneWebGPULimitList(webgpuRequiredLimits));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-sample-count", webgpuDiagnostics && webgpuDiagnostics.activeSampleCount > 0 ? webgpuDiagnostics.activeSampleCount : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-target-format", webgpuDiagnostics && webgpuDiagnostics.targetFormat ? webgpuDiagnostics.targetFormat : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-presentation-alpha-mode", webgpuDiagnostics && webgpuDiagnostics.presentationAlphaMode ? webgpuDiagnostics.presentationAlphaMode : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-presentation-color-space", webgpuDiagnostics && webgpuDiagnostics.presentationColorSpace ? webgpuDiagnostics.presentationColorSpace : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-presentation-tone-mapping", webgpuDiagnostics && webgpuDiagnostics.presentationToneMappingMode ? webgpuDiagnostics.presentationToneMappingMode : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-power-preference", webgpuDiagnostics && webgpuDiagnostics.powerPreference ? webgpuDiagnostics.powerPreference : "");
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter-limits", sceneWebGPULimitList(webgpuAdapterLimits));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-limits", sceneWebGPULimitList(webgpuDeviceLimits));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter-max-texture-2d", sceneWebGPULimitValue(webgpuAdapterLimits, "maxTextureDimension2D"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-max-texture-2d", sceneWebGPULimitValue(webgpuDeviceLimits, "maxTextureDimension2D"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter-max-buffer-size", sceneWebGPULimitValue(webgpuAdapterLimits, "maxBufferSize"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-max-buffer-size", sceneWebGPULimitValue(webgpuDeviceLimits, "maxBufferSize"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter-max-compute-workgroup-size-x", sceneWebGPULimitValue(webgpuAdapterLimits, "maxComputeWorkgroupSizeX"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-max-compute-workgroup-size-x", sceneWebGPULimitValue(webgpuDeviceLimits, "maxComputeWorkgroupSizeX"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter-max-compute-workgroups-per-dimension", sceneWebGPULimitValue(webgpuAdapterLimits, "maxComputeWorkgroupsPerDimension"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-device-max-compute-workgroups-per-dimension", sceneWebGPULimitValue(webgpuDeviceLimits, "maxComputeWorkgroupsPerDimension"));
    setAttrValue(mount, "data-gosx-scene3d-webgpu-adapter", webgpuDiagnostics && webgpuDiagnostics.adapterInfo ? [
      webgpuDiagnostics.adapterInfo.vendor || "",
      webgpuDiagnostics.adapterInfo.architecture || "",
      webgpuDiagnostics.adapterInfo.device || "",
    ].filter(Boolean).join(" ") : "");
    sceneSyncStatusBindings(mount);
  }

  function showSceneRequiredRendererMessage(mount: any, props: any, reason: any) {
    if (!mount || typeof document === "undefined" || !document || typeof document.createElement !== "function") {
      return;
    }
    const defaultMessage = sceneRequiresWebGL(props)
      ? "Accelerated WebGL is required. Update your browser or enable hardware acceleration."
      : "Scene rendering is unavailable in this browser.";
    const message = String(
      props && props.unsupportedMessage
        ? props.unsupportedMessage
        : defaultMessage
    );
    const wrapper = document.createElement("div");
    wrapper.setAttribute("class", "gosx-scene3d-unsupported");
    wrapper.setAttribute("data-gosx-scene3d-unsupported", "true");
    wrapper.setAttribute("data-gosx-scene3d-unsupported-reason", reason || "webgl-required");
    wrapper.setAttribute("role", "status");
    const text = document.createElement("p");
    text.textContent = message;
    wrapper.appendChild(text);
    mount.appendChild(wrapper);
  }

  function observeSceneCapability(mount: any, props: any, capability: any, onChange: any) {
    if (!mount || !capability || typeof onChange !== "function") {
      return function() {};
    }
    applySceneCapabilityState(mount, props, capability);
    if (!(window.__gosx.environment && typeof window.__gosx.environment.observe === "function")) {
      return function() {};
    }
    return window.__gosx.environment.observe(function() {
      const next = sceneCapabilityProfile(props);
      if (!sceneCapabilityChanged(capability, next)) {
        return;
      }
      capability.tier = next.tier;
      capability.coarsePointer = next.coarsePointer;
      capability.hover = next.hover;
      capability.reducedData = next.reducedData;
      capability.lowPower = next.lowPower;
      capability.softwareWebGL = next.softwareWebGL;
      capability.visualViewportActive = next.visualViewportActive;
      capability.deviceMemory = next.deviceMemory;
      capability.hardwareConcurrency = next.hardwareConcurrency;
      applySceneCapabilityState(mount, props, capability);
      onChange("capability");
    }, { immediate: false });
  }

  function sceneViewportBase(props: any) {
    const width = Math.max(240, sceneNumber(props && props.width, 720));
    const height = Math.max(180, sceneNumber(props && props.height, 420));
    const explicitMaxDevicePixelRatio = sceneNumber(props && (props.maxDevicePixelRatio || props.maxPixelRatio), 0);
    return {
      baseWidth: width,
      baseHeight: height,
      aspectRatio: width / Math.max(1, height),
      responsive: sceneBool(props && props.responsive, true),
      explicitMaxDevicePixelRatio,
    };
  }

  function scheduleSceneIdleTask(callback: any, delayMS: any) {
    if (typeof callback !== "function") {
      return () => {};
    }
    const delay = Math.max(0, sceneNumber(delayMS, 0));
    let cancelled = false;
    let delayTimer: any = null;
    let idleTimer: any = null;
    let idleHandle: any = null;
    const cancel = function() {
      if (cancelled) return;
      cancelled = true;
      if (delayTimer !== null) clearTimeout(delayTimer);
      if (idleTimer !== null) clearTimeout(idleTimer);
      if (idleHandle !== null && typeof cancelIdleCallback === "function") cancelIdleCallback(idleHandle);
    };
    const runIdle = function() {
      if (cancelled) return;
      if (typeof requestIdleCallback === "function") {
        let fired = false;
        const invoke = function(deadline: any) {
          if (fired || cancelled) {
            return;
          }
          fired = true;
          if (idleTimer !== null) clearTimeout(idleTimer);
          callback(deadline);
        };
        idleHandle = requestIdleCallback(invoke, { timeout: 1000 });
        idleTimer = setTimeout(invoke, 1200);
      } else {
        idleTimer = setTimeout(() => { if (!cancelled) callback(); }, 0);
      }
    };
    if (delay > 0) {
      delayTimer = setTimeout(runIdle, delay);
    } else {
      runIdle();
    }
    return cancel;
  }

  function sceneCompressionProgressiveDelay(props: any) {
    const comp = props && props.compression && typeof props.compression === "object" ? props.compression : null;
    if (!comp) {
      return 0;
    }
    return Math.max(0, sceneNumber(
      comp.progressiveDelayMS != null ? comp.progressiveDelayMS : comp.upgradeDelayMS,
      0,
    ));
  }

  function sceneDeferredPostFXDelay(props: any) {
    return Math.max(0, sceneNumber(
      props && (props.deferPostFXDelayMS != null ? props.deferPostFXDelayMS : props.postFXDelayMS),
      0,
    ));
  }

  function sceneStatusBindingLabel(value: any) {
    const normalized = String(value || "");
    const branded = normalized.replace(/^webgpu(?=-|$)/, "WebGPU").replace(/^webgl2?(?=-|$)/, "WebGL2");
    return branded.replace(/(^|-)([a-z])/g, function(_match, dash, letter) {
      return (dash ? " " : "") + letter.toUpperCase();
    });
  }
  // Declarative status bindings keep Scene3D diagnostics visible without
  // requiring demo-specific scripts or CSS parent selectors. A status scope
  // owns one scene mount and any number of renderer/fallback/quality outputs.
  function sceneSyncStatusBindings(mount: any) {
    if (!mount) return;
    let scope = mount;
    while (scope && (!scope.hasAttribute || !scope.hasAttribute("data-gosx-scene3d-status-scope"))) {
      scope = scope.parentNode;
    }
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    const bindings = scope.querySelectorAll("[data-gosx-scene3d-status]");
    const backend = mount.getAttribute("data-gosx-scene3d-renderer") || "starting";
    const fallback = mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "";
    const quality = mount.getAttribute("data-gosx-scene3d-quality-active") || "measuring";
    const frameP95 = Number(mount.getAttribute("data-gosx-scene3d-quality-p95-ms"));
    for (let i = 0; i < bindings.length; i++) {
      const output = bindings[i];
      const kind = output.getAttribute("data-gosx-scene3d-status") || "";
      let value = "";
      if (kind === "renderer") {
        value = backend === "starting" ? "starting…" : sceneStatusBindingLabel(backend);
        output.hidden = false;
        setAttrValue(output, "data-state", backend);
      } else if (kind === "adapter") {
        const truth = mount.__gosxScene3DRenderBackendTruth;
        if (!truth) continue;
        const info = truth.adapterInfo || {};
        const adapter = truth.adapter || [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
        value = adapter || "adapter details unavailable";
        output.hidden = false;
        setAttrValue(output, "data-state", adapter ? "ready" : "unavailable");
      } else if (kind === "fallback") {
        value = fallback ? "· fallback: " + sceneStatusBindingLabel(fallback) : "";
        output.hidden = !fallback;
        setAttrValue(output, "data-state", fallback ? "active" : "none");
      } else if (kind === "quality") {
        value = quality === "measuring" ? "measuring…" : sceneStatusBindingLabel(quality);
        output.hidden = false;
        setAttrValue(output, "data-state", quality);
      } else if (kind === "frame-p95") {
        value = Number.isFinite(frameP95) && frameP95 > 0 ? frameP95.toFixed(1) + " ms" : "measuring…";
        output.hidden = false;
        setAttrValue(output, "data-state", value === "measuring…" ? "measuring" : "ready");
      } else {
        continue;
      }
      if (output.textContent !== value) {
        output.textContent = value;
        // A texture-mode HTML surface holds a raster of this DOM mirror.
        // Status changes must invalidate that raster, or its renderer and
        // quality text remains frozen at the first frame.
        let parent = output.parentNode;
        while (parent && (!parent.hasAttribute || !parent.hasAttribute("data-gosx-scene-html"))) {
          parent = parent.parentNode;
        }
        if (parent && typeof window !== "undefined" && window.__gosx_scene3d_html &&
            typeof window.__gosx_scene3d_html.invalidate === "function") {
          window.__gosx_scene3d_html.invalidate(parent.getAttribute("data-gosx-scene-html"));
        }
      }
    }
  }

  function createSceneAdaptiveQualityState(props: any, base: any, capability: any) {
    const adaptiveValue = props && (props.adaptiveQuality != null
      ? props.adaptiveQuality
      : (props.adaptivePerformance != null ? props.adaptivePerformance : props.dynamicQuality));
    const adaptiveConfig = adaptiveValue && typeof adaptiveValue === "object" ? adaptiveValue : {};
    const enabled = adaptiveValue && typeof adaptiveValue === "object"
      ? adaptiveValue.enabled !== false
      : sceneBool(adaptiveValue, true);
    const minProp = props && (props.minDevicePixelRatio != null ? props.minDevicePixelRatio : props.minPixelRatio);
    const minDevicePixelRatio = Math.max(1, Math.min(2, sceneNumber(minProp, 1)));
    const warmupFrames = Math.max(0, Math.floor(sceneNumber(props && props.adaptiveWarmupFrames, 24)));
    const adaptivePostFX = sceneBool(props && props.adaptivePostFX, true);
    const gpuBudget = String((props && props.adaptiveBudget) || adaptiveConfig.budget || "").trim().toLowerCase() === "gpu"; // "gpu": govern by GPU time alone, so a CPU-bound frame keeps its resolution and effects.
    const authoredFrameIntervalMS = Math.max(0, sceneNumber(props && props.frameIntervalMS, 0));
    // Key precedence MUST mirror sceneAnimationFrameIntervalMS in mount.ts:
    // frameIntervalMS, then maxFrameRate, then maxFPS. This read once skipped
    // maxFrameRate, so a scene capped at 30fps (authored intervals ~33.3ms)
    // was judged against its 28ms adaptive target: every rAF-measured frame
    // "missed budget" by construction, badFrames hit 20 within a second, and
    // the quality ladder walked itself to the floor rung — re-partitioning
    // point layers on every step. On the m31labs galaxy that replayed after
    // every rung reset and read as the gas bodies flickering; it survived
    // three shader-side fixes because it was never the shader.
    const authoredMaxFPS = Math.max(0, sceneNumber(
      props && (props.maxFrameRate != null ? props.maxFrameRate : props.maxFPS),
      0,
    ));
    const frameCapMS = authoredFrameIntervalMS > 0 ? authoredFrameIntervalMS : (authoredMaxFPS > 0 ? 1000 / authoredMaxFPS : 1000 / 60);
    const profileOverrides = (props && (props.qualityProfiles || props.adaptiveQualityProfiles)) || adaptiveConfig.profiles || {};
    const defaults: Record<string, any> = {
      full: { dprCap: defaultSceneMaxDevicePixelRatio(capability), surfaceResolution: 160, causticsResolution: 512, objectShadowResolution: 512, objectTextureMaxSide: 512, objectTexturePixelBudget: 786432, expensivePassCadence: 1 },
      balanced: { dprCap: 1.25, surfaceResolution: 128, causticsResolution: 384, objectShadowResolution: 384, objectTextureMaxSide: 384, objectTexturePixelBudget: 442368, expensivePassCadence: 2 },
      survival: { dprCap: 1.0, surfaceResolution: 96, causticsResolution: 256, objectShadowResolution: 256, objectTextureMaxSide: 256, objectTexturePixelBudget: 196608, expensivePassCadence: 3 },
    };
    const profiles: Record<string, any> = {};
    ["full", "balanced", "survival"].forEach(function(tier) {
      const source = profileOverrides && profileOverrides[tier] && typeof profileOverrides[tier] === "object"
        ? profileOverrides[tier]
        : {};
      const fallback = defaults[tier];
      profiles[tier] = {
        tier,
        detail: sceneBool(source.detail, tier !== "survival"),
        dprCap: Math.max(1, Math.min(3, sceneNumber(source.dprCap, fallback.dprCap))),
        surfaceResolution: Math.max(32, Math.floor(sceneNumber(source.surfaceResolution, fallback.surfaceResolution))),
        causticsResolution: Math.max(64, Math.floor(sceneNumber(source.causticsResolution, fallback.causticsResolution))),
        objectShadowResolution: Math.max(64, Math.floor(sceneNumber(source.objectShadowResolution, fallback.objectShadowResolution))),
        objectTextureMaxSide: Math.max(64, Math.floor(sceneNumber(source.objectTextureMaxSide, fallback.objectTextureMaxSide))),
        objectTexturePixelBudget: Math.max(65536, Math.floor(sceneNumber(source.objectTexturePixelBudget, fallback.objectTexturePixelBudget))),
        expensivePassCadence: Math.max(1, Math.floor(sceneNumber(source.expensivePassCadence, fallback.expensivePassCadence))),
      };
    });
    const requestedValue = (props && (props.requestedQualityTier || props.adaptiveQualityTier || props.qualityTier)) || adaptiveConfig.tier;
    const requestedTier = requestedValue === "low" ? "survival" : requestedValue === "balanced" || requestedValue === "survival" ? requestedValue : "full";
    // G2: QualityLadder, when authored, supersedes the dprCap-tier governor
    // built above entirely — see sceneUpdateQualityLadder/
    // applySceneQualityLadderState. `tierEnabled` (NOT `enabled`) gates every
    // dprCap-tier field below so a ladder-governed mount reads as "tier
    // disabled" throughout (in particular sceneViewportFromMount's DPR clamp
    // at `adaptiveQuality.enabled`, which must stay false so a ladder NEVER
    // touches DPR — the PRIME DIRECTIVE's resolution axis is forbidden for
    // ladder degradation). No ladder authored: tierEnabled === enabled,
    // zero behavior change (back-compat).
    const ladder = sceneQualityLadder(props);
    const hasLadder = ladder.rungs.length > 0;
    const tierEnabled = hasLadder ? false : enabled;
    // hasExplicitAdaptiveTierConfig: true only when the author configured
    // actual dprCap-tier substance beyond the plain `adaptiveQuality: true`
    // opt-in every scene carries as its framework default (adaptiveQuality
    // defaults to enabled with the built-in full/balanced/survival presets —
    // see `defaults` above). A bare boolean toggle strands nothing worth
    // warning about since there is no author-authored tier config to lose;
    // only a non-default profile override or an explicit requested tier
    // means AdaptiveQuality's tier/profile behavior is actually superseded.
    const hasExplicitAdaptiveTierConfig = Object.keys(profileOverrides).length > 0 || Boolean(requestedValue);
    if (hasLadder && enabled && hasExplicitAdaptiveTierConfig && typeof console !== "undefined" && console.warn) {
      // Go-side authors get the equivalent Props.QualityLadderWarnings()
      // warning at build time; this covers directly JS-authored scenes too.
      console.warn("[gosx] QualityLadder overrides adaptiveQuality.");
    }
    const state: any = {
      enabled: tierEnabled,
      defaultTargetFrameMS: capability && capability.tier === "constrained" ? 20 : 16.7,
      frameCapMS, gpuBudget,
      minDevicePixelRatio,
      warmupFrames,
      adaptivePostFX,
      profiles,
      requestedTier,
      activeTier: requestedTier,
      // Resolve once: desktop GPU timing on an emulated phone cannot prove
      // mobile post-effect headroom. Explicit ladder admission is the opt-in.
      postFXMobile: typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || ""),
      activeProfile: profiles[requestedTier],
      frameCount: 0,
      validSamples: 0,
      badFrames: 0,
      goodFrames: 0,
      severeFrames: 0,
      ewmaFrameMS: 0,
      p95FrameMS: 0,
      lastFrameMS: 0,
      measurement: "none",
      lastMeasurement: null as any,
      sampleWindow: [] as any,
      sampleCursor: 0,
      sampleScratch: new Array(120),
      lastRAFNowMS: null as any,
      ...sceneAdaptiveCadenceFields(),
      missingRendererSamples: 0,
      rendererTimingFallbackFrames: Math.max(2, Math.floor(sceneNumber(props && props.adaptiveRendererTimingFallbackFrames, 8))),
      resumePending: true,
      cooldownUntilMS: 0,
      severeCooldownUntilMS: 0,
      transitionReason: tierEnabled ? "initial" : "disabled",
      currentMaxDevicePixelRatio: profiles[requestedTier].dprCap,
      renderDevicePixelRatio: 0,
      postFXSuppressed: false,
      tier: tierEnabled ? requestedTier : "fixed",
      qualityRevision: 0,
      lastPublishedAtMS: 0,
      lastPublishedRevision: -1,
      baseExplicitMaxDevicePixelRatio: sceneNumber(base && base.explicitMaxDevicePixelRatio, 0),
      mode: hasLadder ? "ladder" : "tier",
    };
    if (hasLadder) {
      state.ladder = ladder.rungs;
      state.rungIndex = ladder.startRung;
      state.rungRevision = 0;
      state.rungReason = "initial";
      // PROMOTE after N (default 120) consecutive frames with headroom below
      // promoteThreshold (default 0.7) × the frame budget. DEMOTE reuses the
      // dprCap-tier governor's sustained-miss condition verbatim (badFrames
      // >= 20 || severeFrames >= 3) — see sceneUpdateQualityLadder.
      // rungPromoteRule: which promotion rule the last measurement used —
      // "gpu-headroom" (real GPU timing) or "raf-cadence" (cpu-raf fallback,
      // no timestamp-query support). Set fresh every sampled frame in
      // sceneUpdateQualityLadder; this is just the pre-first-sample default.
      state.rungPromoteRule = "gpu-headroom";
    }
    sceneApplyGovernorSettings(state, props);
    return state;
  }

  // Post effects a reduced or mobile tier leaves out. TAA and SMAA become FXAA.
  const SCENE_REDUCED_TIER_SKIPS = /^(ssao|gtao|ssr|contactShadows|taa|smaa|wboit|sharpen|volumetric\w*)$/;

  function sceneAdaptivePostFXSource(sceneState: any) {
    const source = sceneState && sceneState._adaptiveSourcePostEffects;
    return Array.isArray(source) ? source : [];
  }

  function applySceneAdaptiveQualityState(mount: any, state: any, nowMS: any, force: any) {
    if (!mount || !state) {
      return;
    }
    if (state.mode === "ladder") {
      applySceneQualityLadderState(mount, state, nowMS, force);
      return;
    }
    const profile = state.activeProfile || (state.profiles && state.profiles.full) || {};
    const dprCap = state.renderDevicePixelRatio > 0 ? state.renderDevicePixelRatio : state.currentMaxDevicePixelRatio;
    const now = Number.isFinite(Number(nowMS)) ? Number(nowMS) : (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
    const changed = state.lastPublishedRevision !== state.qualityRevision;
    if (!force && !changed && now - state.lastPublishedAtMS < 250) return;
    mount.__gosxScene3DQualityState = {
      enabled: Boolean(state.enabled),
      requestedTier: state.requestedTier,
      activeTier: state.activeTier,
      qualityRevision: state.qualityRevision,
      reason: state.transitionReason,
      cooldownUntilMS: state.cooldownUntilMS,
      validSamples: state.validSamples,
      ewmaFrameMS: state.ewmaFrameMS,
      p95FrameMS: state.p95FrameMS,
      measurement: state.measurement,
      missingRendererSamples: state.missingRendererSamples,
      lastMeasurement: state.lastMeasurement,
      profile,
      dprCap,
      postFXSuppressed: Boolean(state.postFXSuppressed),
    };
    state.lastPublishedAtMS = now;
    state.lastPublishedRevision = state.qualityRevision;
    setAttrValue(mount, "data-gosx-scene3d-adaptive-quality", state.enabled ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-quality-tier", state.tier || (state.enabled ? "full" : "fixed"));
    setAttrValue(mount, "data-gosx-scene3d-quality-requested", state.requestedTier || "full");
    setAttrValue(mount, "data-gosx-scene3d-quality-active", state.activeTier || "full");
    setAttrValue(mount, "data-gosx-scene3d-quality-revision", String(Math.max(0, state.qualityRevision || 0)));
    setAttrValue(mount, "data-gosx-scene3d-quality-reason", state.transitionReason || "");
    setAttrValue(mount, "data-gosx-scene3d-quality-measurement", state.measurement || "none");
    setAttrValue(mount, "data-gosx-scene3d-quality-renderer-timing-misses", String(Math.max(0, state.missingRendererSamples || 0)));
    setAttrValue(mount, "data-gosx-scene3d-quality-dpr-cap", dprCap > 0 ? dprCap.toFixed(3) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-frame-ms", state.lastFrameMS > 0 ? state.lastFrameMS.toFixed(1) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-ewma-ms", state.ewmaFrameMS > 0 ? state.ewmaFrameMS.toFixed(2) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-p95-ms", state.p95FrameMS > 0 ? state.p95FrameMS.toFixed(2) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-surface-resolution", String(profile.surfaceResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-caustics-resolution", String(profile.causticsResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-shadow-resolution", String(profile.objectShadowResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-texture-max-side", String(profile.objectTextureMaxSide || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-texture-pixel-budget", String(profile.objectTexturePixelBudget || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-expensive-pass-cadence", String(profile.expensivePassCadence || 1));
    setAttrValue(mount, "data-gosx-scene3d-quality-postfx-suppressed", state.postFXSuppressed ? "true" : "false");
    sceneSyncStatusBindings(mount);
  }

  function scenePrimeAdaptiveQuality(state: any, viewport: any, mount: any, sceneState: any) {
    if (state && viewport && viewport.devicePixelRatio > 0) state.renderDevicePixelRatio = viewport.devicePixelRatio;
    if (state && state.mode === "ladder") {
      // Prime the STARTING rung's postEffects admitted-set before the first
      // render — without this, the scene would render with the author's
      // full postEffects list (whatever createSceneState built from props)
      // until the governor's first promote/demote transition, ignoring
      // QualityStartRung entirely.
      sceneApplyQualityLadderRung(sceneState, state);
    } else {
      sceneApplyAdaptivePostFX(sceneState, state);
      if (state && state.enabled) {
        state.currentMaxDevicePixelRatio = Math.max(state.minDevicePixelRatio, sceneNumber(state.activeProfile && state.activeProfile.dprCap, 1));
      }
    }
    applyScenePostFXState(mount, sceneState);
    applySceneAdaptiveQualityState(mount, state, 0, true);
  }

  function sceneApplyAdaptivePostFX(sceneState: any, adaptiveQuality: any) {
    if (!sceneState || !adaptiveQuality) {
      return false;
    }
    const source = sceneAdaptivePostFXSource(sceneState);
    if (Array.isArray(sceneState._deferredPostEffects) && sceneState._deferredPostEffects.length > 0) {
      sceneState.postEffects = [];
      return false;
    }
    if (adaptiveQuality.mode === "ladder") {
      return sceneApplyQualityLadderRung(sceneState, adaptiveQuality);
    }
    const suppress = adaptiveQuality.adaptivePostFX && adaptiveQuality.postFXSuppressed && source.length > 0;
    const limited = adaptiveQuality.postFXMobile || adaptiveQuality.activeTier !== "full";
    // Suppression keeps tone mapping and FXAA, so the sky does not clip to white and edges stay smooth. A denied TAA never enters history. See sceneAdaptivePostFXKept.
    const next = suppress ? sceneAdaptivePostFXKept(source) : limited ? source.filter(function(effect) { return !SCENE_REDUCED_TIER_SKIPS.test(effect.kind); }) : source;
    if (limited && !suppress && source.some(function(effect) { return effect.kind === "taa" || effect.kind === "smaa"; }) && !next.some(function(effect) { return effect.kind === "fxaa"; })) next.push({ kind: "fxaa" });
    const current = Array.isArray(sceneState.postEffects) ? sceneState.postEffects : [];
    if (current.length === next.length && current.every(function(effect: any, index: any) { return effect === next[index]; })) {
      return false;
    }
    sceneState.postEffects = next;
    return true;
  }

  function sceneAdaptiveP95(state: any) {
    const count = state.sampleWindow.length;
    if (count === 0) return 0;
    const scratch = state.sampleScratch;
    for (let i = 0; i < count; i++) scratch[i] = state.sampleWindow[i];
    for (let i = 1; i < count; i++) {
      const value = scratch[i];
      let j = i - 1;
      while (j >= 0 && scratch[j] > value) {
        scratch[j + 1] = scratch[j];
        j -= 1;
      }
      scratch[j + 1] = value;
    }
    return scratch[Math.max(0, Math.ceil(count * 0.95) - 1)];
  }

  function sceneAdaptiveRendererSample(renderer: any, nowMS: any, cpuDurationMS = 0, gpuBudget = false) {
    if (!renderer || typeof renderer.pollPerformanceSample !== "function") return null;
    let sample = null;
    try { sample = renderer.pollPerformanceSample(); } catch (e) { return null; }
    if (sample && typeof sample.then === "function") return null;
    if (typeof sample === "number") sample = { durationMS: sample, source: "renderer" };
    if (!sample || typeof sample !== "object") return null;
    const durationMS = sceneNumber(sample.durationMS != null ? sample.durationMS : (sample.frameMS != null ? sample.frameMS : sample.gpuMS), 0);
    if (!(durationMS > 0) || !Number.isFinite(durationMS)) return null;
    const cpuMS = Math.max(0, sceneNumber(cpuDurationMS, 0));
    const source = String(sample.source || sample.measurement || "renderer");
    const gpuOnly = gpuBudget === true && source.indexOf("gpu") === 0;
    return {
      // CPU and GPU work overlap. Govern by the slower stage, preserving the
      // renderer duration separately so a CPU-bound frame is never called GPU time.
      durationMS: gpuOnly ? durationMS : Math.max(durationMS, cpuMS),
      rendererDurationMS: durationMS,
      source: !gpuOnly && cpuMS > durationMS ? "cpu-work+" + source : source,
      atMS: sceneNumber(sample.atMS, nowMS),
      rafIntervalMS: 0,
      cpuDurationMS: cpuMS,
    };
  }

  function sceneAdaptiveRendererTimingStatus(renderer: any) {
    if (!renderer || typeof renderer.getPerformanceTimingStatus !== "function") return null;
    try {
      const status = renderer.getPerformanceTimingStatus();
      return status && typeof status === "object" ? status : null;
    } catch (e) {
      return null;
    }
  }

  // sceneMirrorIBLState publishes what the renderer did with Environment.IBL
  // (not what was asked) for page checks, every 30th frame: ibl-state is
  // not-requested, validating, loading, active, unsupported or failed; ibl-reason
  // names a failure; ibl-radiance-mips is the bound radiance level count.
  function sceneMirrorIBLState(mount: any, renderer: any) {
    if (!mount || !renderer || typeof renderer.iblStatus !== "function") return;
    mount.__gosxIBLMirrorFrame = ((mount.__gosxIBLMirrorFrame || 0) + 1) % 30;
    if (mount.__gosxIBLMirrorFrame !== 1) return;
    let ibl = null;
    try { ibl = renderer.iblStatus(); } catch (_iblStatusError) { return; }
    setAttrValue(mount, "data-gosx-scene3d-ibl-state", ibl && ibl.state ? String(ibl.state) : "not-requested");
    setAttrValue(mount, "data-gosx-scene3d-ibl-reason", ibl && ibl.reason ? String(ibl.reason) : "");
    setAttrValue(mount, "data-gosx-scene3d-ibl-radiance-mips", String(ibl && ibl.active ? (ibl.radianceMipLevels || 0) : 0));
  }

  function sceneUpdateAdaptiveQuality(state: any, mount: any, sceneState: any, viewport: any, frameStart: any, frameNowMS: any, renderer: any, onDemand?: boolean) {
    sceneMirrorIBLState(mount, renderer);
    if (state && viewport && viewport.devicePixelRatio > 0 && state.renderDevicePixelRatio !== viewport.devicePixelRatio) {
      state.renderDevicePixelRatio = viewport.devicePixelRatio;
      applySceneAdaptiveQualityState(mount, state, frameNowMS, true);
    }
    if (state && state.mode === "ladder") {
      return sceneUpdateQualityLadder(state, mount, sceneState, viewport, frameStart, frameNowMS, renderer, onDemand);
    }
    if (!state || !state.enabled) {
      return false;
    }
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    const rafNow = Number.isFinite(Number(frameNowMS)) ? Number(frameNowMS) : now;
    const cpuDurationMS = Math.max(0, now - sceneNumber(frameStart, now));
    const rafIntervalMS = sceneAdaptiveCadence(state, rafNow, cpuDurationMS);
    if (!sceneState._settling) state.frameCount += 1; // warm-up is for frames that count
    const timingStatus = sceneAdaptiveRendererTimingStatus(renderer);
    const rendererTimingLocked = Boolean(timingStatus && (timingStatus.available === true || timingStatus.active === true));
    let sample = state.rendererSample = sceneAdaptiveRendererSample(renderer, now, cpuDurationMS, state.gpuBudget === true); // the frame meter takes it (frame-owner.ts)
    if (sample) state.missingRendererSamples = 0;
    else if (rendererTimingLocked) state.missingRendererSamples += 1;
    else state.missingRendererSamples = 0;
    const rendererTimingStale = rendererTimingLocked && state.missingRendererSamples >= state.rendererTimingFallbackFrames;
    if (!sample && !onDemand && (!rendererTimingLocked || (rendererTimingStale && state.gpuBudget !== true)) && rafIntervalMS > 0 && cpuDurationMS >= 0) {
      sample = {
        durationMS: Math.max(rafIntervalMS, cpuDurationMS),
        rendererDurationMS: 0,
        source: rendererTimingStale ? "cpu-raf-stale-renderer-timing" : "cpu-raf",
        atMS: now,
        rafIntervalMS,
        cpuDurationMS,
      };
    }
    if (sceneState._settling || state.resumePending || state.frameCount <= state.warmupFrames || !sample) {
      state.resumePending = false;
      applySceneAdaptiveQualityState(mount, state, now, false);
      return false;
    }
    const frameMS = sample.durationMS;
    const isRAFMeasured = sample.source.indexOf("cpu-raf") === 0;
    if (sceneAdaptiveStallSample(state, isRAFMeasured, rafIntervalMS) || sceneAdaptiveScrollHeld(state, isRAFMeasured, sceneState, now)) { applySceneAdaptiveQualityState(mount, state, now, false); return false; }
    state.lastFrameMS = frameMS;
    state.measurement = sample.source;
    state.lastMeasurement = sample;
    state.validSamples += 1;
    state.ewmaFrameMS = state.ewmaFrameMS > 0
      ? state.ewmaFrameMS * 0.65 + frameMS * 0.35
      : frameMS;
    if (state.sampleWindow.length < 120) state.sampleWindow.push(frameMS);
    else {
      state.sampleWindow[state.sampleCursor] = frameMS;
      state.sampleCursor = (state.sampleCursor + 1) % 120;
    }
    state.p95FrameMS = sceneAdaptiveP95(state); // every sample (GOSX-01): no 10-sample p95 lag

    const cpuMeasured = isRAFMeasured || sample.source.indexOf("cpu-work+") === 0;
    const target = sceneAdaptiveTarget(state, cpuMeasured);
    const missesBudget = state.ewmaFrameMS > target * 1.15 || state.p95FrameMS > target * 1.35;
    const severeMiss = sceneAdaptiveSevereMiss(state, frameMS, target);
    if (missesBudget) {
      state.badFrames += 1;
      state.goodFrames = 0;
    // rAF timing has a display-cadence floor, so it cannot show GPU headroom.
    // Match the ladder governor: recover after sustained clean cadence.
    } else if (isRAFMeasured ? sceneAdaptiveHealthyRAFCadence(state, target) : frameMS < target * (state.promoteThreshold || 0.72)) {
      state.goodFrames += 1;
      state.badFrames = 0;
    } else {
      state.badFrames = 0;
      state.goodFrames = 0;
    }
    state.severeFrames = severeMiss ? state.severeFrames + 1 : 0;

    let changed = false;
    const order = ["full", "balanced", "survival"];
    const activeIndex = Math.max(0, order.indexOf(state.activeTier));
    const requestedIndex = Math.max(0, order.indexOf(state.requestedTier));
    // Demotion (GOSX-01): sustained misses keep badFrames>=20 on the
    // sustained cooldown; severe misses bypass it on the 750 ms severe
    // clock, and an egregious miss drops two tiers at once. Promotion
    // keeps its 300-frame + cooldown hysteresis.
    const severeReady = state.severeFrames >= state.severeFramesNeeded && now >= sceneNumber(state.severeCooldownUntilMS, 0);
    const sustainedReady = state.badFrames >= state.badFramesNeeded && now >= state.cooldownUntilMS;
    if (severeReady || sustainedReady) {
      if (activeIndex < order.length - 1) {
        const steps = severeReady && frameMS >= 50 && state.ewmaFrameMS > target * 1.6 ? 2 : 1;
        const nextIndex = Math.min(order.length - 1, activeIndex + steps);
        changed = sceneAdaptiveSetTier(state, order[nextIndex], severeReady ? "severe" : "sustained", now);
      } else if (state.adaptivePostFX && !state.postFXSuppressed && sceneAdaptivePostFXSheds(sceneState, renderer)) {
        state.postFXSuppressed = true;
        state.badFrames = 0;
        state.goodFrames = 0;
        state.severeFrames = 0;
        state.promotionBackoff = 1;
        state.qualityRevision += 1;
        state.transitionReason = "postfx";
        state.cooldownUntilMS = now + sceneAdaptiveTransitionCooldownMS(state, severeReady ? "severe" : "sustained");
        state.severeCooldownUntilMS = now + state.severeCooldownMS;
        changed = true;
      }
    } else if (now >= state.cooldownUntilMS && state.validSamples >= sceneAdaptivePromotionFrames(state, state.tierPromoteFrames) && state.goodFrames >= sceneAdaptivePromotionFrames(state, state.tierPromoteFrames)) {
      if (state.postFXSuppressed) {
        state.postFXSuppressed = false;
        state.badFrames = 0;
        state.goodFrames = 0;
        state.severeFrames = 0;
        state.promotionBackoff = 1;
        state.qualityRevision += 1;
        state.transitionReason = "postfx-restore";
        state.cooldownUntilMS = now + state.cooldownMS;
        state.severeCooldownUntilMS = now + state.severeCooldownMS;
        changed = true;
      } else if (activeIndex > requestedIndex) {
        changed = sceneAdaptiveSetTier(state, order[activeIndex - 1], "recovered", now);
      }
    }
    if (!changed && activeIndex <= requestedIndex && state.goodFrames >= state.tierPromoteFrames) state.promotionBackoff = 1;
    if (changed) {
      sceneApplyAdaptivePostFX(sceneState, state);
      applyScenePostFXState(mount, sceneState);
      applySceneAdaptiveQualityState(mount, state, now, true);
      gosxSceneEmit("warn", "adaptive-quality-transition", {
        reason: state.transitionReason,
        requestedTier: state.requestedTier,
        activeTier: state.activeTier,
        frameMS,
        ewmaFrameMS: state.ewmaFrameMS,
        p95FrameMS: state.p95FrameMS,
        targetFrameMS: state.targetFrameMS,
        dprCap: state.currentMaxDevicePixelRatio,
        postFXSuppressed: state.postFXSuppressed,
      });
      return true;
    }
    applySceneAdaptiveQualityState(mount, state, now, false);
    return false;
  }
