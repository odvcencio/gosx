  // Device capability, the renderer choice it allows, and the state shown on the mount.
  function normalizeSceneCapabilityTier(value: any) {
    const v = String(value || "").trim().toLowerCase();
    return v === "constrained" || v === "balanced" || v === "full" ? v : "";
  }

  function sceneMediaQueryMatches(query: any) {
    try { return Boolean(query && typeof window.matchMedia === "function" && window.matchMedia(query).matches); } catch (_error) { return false; }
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
    const s = props?.scene;
    if (!s || typeof s !== "object") return null;
    const timing = (cfg: any, parseStr: boolean) => {
      const tr = cfg?.transition;
      if (!tr || typeof tr !== "object") return null;
      const u = tr.update || tr;
      const d = typeof u.duration === "number" ? u.duration
        : parseStr && typeof u.duration === "string" ? parseFloat(u.duration) * (u.duration.indexOf("ms") >= 0 ? 1 : 1000) : 0;
      return d > 0 ? { duration: d, easing: u.easing || "ease-in-out" } : null;
    };
    const materials = Array.isArray(s.materials) ? s.materials : [];
    for (let i = 0; i < materials.length; i++) {
      const found = timing(materials[i], true);
      if (found) return found;
    }
    return timing(s.environment, false);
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
    const lowPower = Boolean(environment?.lowPower) || softwareWebGL;
    const visualViewportActive = environment ? Boolean(environment.visualViewportActive) : Boolean(window.visualViewport);
    const deviceMemory = sceneNumber(environment?.deviceMemory, sceneNumber(navigatorRef?.deviceMemory, 0));
    const hardwareConcurrency = Math.max(0, Math.floor(sceneNumber(environment?.hardwareConcurrency, sceneNumber(navigatorRef?.hardwareConcurrency, 0))));
    const lowEndHardware = typeof environment?.lowEndHardware === "boolean"
      ? environment.lowEndHardware
      : gosxLowEndHardware(deviceMemory, hardwareConcurrency);
    const constrainedHardware = lowPower || reducedData || lowEndHardware;
    const tier = requestedTier || ((coarsePointer && constrainedHardware) || reducedData || lowPower ? "constrained" : coarsePointer ? "balanced" : "full");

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
    if (sceneRequiresWebGL(props) || sceneForcesWebGL(props)) return "force";
    if (!sceneBool(props && props.preferWebGL, true)) return "disabled";
    if (sceneBool(props && props.preferCanvas, false) || capability?.reducedData || capability?.lowPower || (capability?.tier === "constrained" && capability?.coarsePointer)) return "avoid";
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
    return !prev || !next || ["tier", "coarsePointer", "hover", "reducedData", "lowPower", "softwareWebGL", "visualViewportActive", "deviceMemory", "hardwareConcurrency"].some((k) => prev[k] !== next[k]);
  }

  function defaultSceneMaxDevicePixelRatio(capability: any) {
    const base = capability?.tier === "constrained" ? 1.5 : capability?.tier === "balanced" ? 1.75 : 2;
    return capability && (capability.reducedData || capability.lowPower) ? base - 0.25 : base;
  }

  function applySceneCapabilityState(mount: any, props: any, capability: any) {
    if (!mount || !capability) {
      return;
    }
    for (const [k, v] of [["capability-tier", capability.tier], ["coarse-pointer", capability.coarsePointer ? "true" : "false"], ["hover", capability.hover ? "true" : "false"], ["reduced-data", capability.reducedData ? "true" : "false"], ["low-power", capability.lowPower ? "true" : "false"], ["software-webgl", capability.softwareWebGL ? "true" : "false"], ["require-webgl", sceneRequiresWebGL(props) ? "true" : "false"], ["visual-viewport", capability.visualViewportActive ? "true" : "false"], ["webgl-preference", sceneCapabilityWebGLPreference(props, capability)], ["webgpu-preference", sceneCapabilityWebGPUPreference(props, capability)], ["device-memory", capability.deviceMemory > 0 ? capability.deviceMemory : ""], ["hardware-concurrency", capability.hardwareConcurrency > 0 ? capability.hardwareConcurrency : ""]]) setAttrValue(mount, "data-gosx-scene3d-" + k, v);
  }

  function sceneWebGPULimitKey(name: any) {
    return String(name || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function sceneWebGPULimitValue(limits: any, name: any) {
    if (!limits || typeof limits !== "object") return "";
    const wanted = sceneWebGPULimitKey(name);
    for (const key of Object.keys(limits)) {
      if (sceneWebGPULimitKey(key) === wanted) { const v = Number(limits[key]); return Number.isFinite(v) ? v : ""; }
    }
    return "";
  }

  function sceneWebGPULimitList(limits: any) {
    return limits && typeof limits === "object"
      ? Object.keys(limits).sort().map((k) => { const v = Number(limits[k]); return Number.isFinite(v) ? k + "=" + v : ""; }).filter(Boolean).join(",")
      : "";
  }

  function sceneRenderTruthAPI() {
    return typeof window !== "undefined" && window?.__gosx_scene3d_render_truth_api || null;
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
    const gp = "data-gosx-scene3d-webgpu-", d = webgpuDiagnostics, j = (k: string) => d && Array.isArray(d[k]) ? d[k].join(",") : "";
    for (const [k, v] of [["features", j("requestedFeatures")], ["required-features", j("requiredFeatures")], ["device-features", j("deviceFeatures")], ["required-limits", sceneWebGPULimitList(webgpuRequiredLimits)], ["sample-count", d && d.activeSampleCount > 0 ? d.activeSampleCount : ""], ["target-format", d?.targetFormat || ""], ["presentation-alpha-mode", d?.presentationAlphaMode || ""], ["presentation-color-space", d?.presentationColorSpace || ""], ["presentation-tone-mapping", d?.presentationToneMappingMode || ""], ["power-preference", d?.powerPreference || ""], ["adapter-limits", sceneWebGPULimitList(webgpuAdapterLimits)], ["device-limits", sceneWebGPULimitList(webgpuDeviceLimits)]]) setAttrValue(mount, gp + k, v);
    for (const [side, lim] of [["adapter", webgpuAdapterLimits], ["device", webgpuDeviceLimits]] as const)
      for (const [attr, name] of [["-max-texture-2d", "maxTextureDimension2D"], ["-max-buffer-size", "maxBufferSize"], ["-max-compute-workgroup-size-x", "maxComputeWorkgroupSizeX"], ["-max-compute-workgroups-per-dimension", "maxComputeWorkgroupsPerDimension"]] as const) setAttrValue(mount, gp + side + attr, sceneWebGPULimitValue(lim, name));
    const ai = webgpuDiagnostics?.adapterInfo;
    setAttrValue(mount, gp + "adapter", ai ? [ai.vendor || "", ai.architecture || "", ai.device || ""].filter(Boolean).join(" ") : "");
    sceneSyncStatusBindings(mount);
  }

  function showSceneRequiredRendererMessage(mount: any, props: any, reason: any) {
    if (!mount || typeof document === "undefined" || !document || typeof document.createElement !== "function") {
      return;
    }
    const defaultMessage = sceneRequiresWebGL(props)
      ? "WebGL required."
      : "Scene unavailable.";
    const message = String(
      props && props.unsupportedMessage
        ? props.unsupportedMessage
        : defaultMessage
    );
    const wrapper = document.createElement("div");
    for (const [k, v] of [["class", "gosx-scene3d-unsupported"], ["data-gosx-scene3d-unsupported", "true"], ["data-gosx-scene3d-unsupported-reason", reason || "webgl-required"], ["role", "status"]]) wrapper.setAttribute(k, v);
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
      if (!sceneCapabilityChanged(capability, next)) return;
      Object.assign(capability, next);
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
    const c = props?.compression;
    return c && typeof c === "object" ? Math.max(0, sceneNumber(c.progressiveDelayMS ?? c.upgradeDelayMS, 0)) : 0;
  }

  function sceneDeferredPostFXDelay(props: any) {
    return Math.max(0, sceneNumber(props?.deferPostFXDelayMS ?? props?.postFXDelayMS, 0));
  }

  async function sceneYieldForPosterPaint(mount: any, props: any) {
    if (!(sceneForcesWebGL(props) || sceneRequiresWebGL(props) || !scenePrefersWebGPU(props) || !(typeof sceneWebGPUAvailable === "function" && sceneWebGPUAvailable()))) return;
    if (!(mount.getAttribute?.("data-gosx-scene3d-poster") || mount.closest?.("[data-gosx-scene3d-poster-stage]"))) return;
    if ((typeof document !== "undefined" && document.visibilityState === "hidden") || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(guard); resolve(); };
      const guard = setTimeout(finish, 1000);
      window.requestAnimationFrame(() => { window.requestAnimationFrame(finish); });
    });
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
      let value = "", state = "", hidden = false;
      if (kind === "renderer") {
        value = backend === "starting" ? "starting…" : sceneStatusBindingLabel(backend);
        state = backend;
      } else if (kind === "adapter") {
        const truth = mount.__gosxScene3DRenderBackendTruth;
        if (!truth) continue;
        const info = truth.adapterInfo || {};
        const adapter = truth.adapter || [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
        value = adapter || "adapter details unavailable";
        state = adapter ? "ready" : "unavailable";
      } else if (kind === "fallback") {
        value = fallback ? "· fallback: " + sceneStatusBindingLabel(fallback) : "";
        hidden = !fallback;
        state = fallback ? "active" : "none";
      } else if (kind === "quality") {
        value = quality === "measuring" ? "measuring…" : sceneStatusBindingLabel(quality);
        state = quality;
      } else if (kind === "frame-p95") {
        const ok = Number.isFinite(frameP95) && frameP95 > 0;
        value = ok ? frameP95.toFixed(1) + " ms" : "measuring…";
        state = ok ? "ready" : "measuring";
      } else {
        continue;
      }
      output.hidden = hidden;
      setAttrValue(output, "data-state", state);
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
