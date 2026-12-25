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
