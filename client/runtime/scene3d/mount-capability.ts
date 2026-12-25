  // Device capability, the renderer choice it allows, and the state shown on the mount.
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
