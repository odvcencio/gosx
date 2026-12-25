  // Canvas configuration, published statistics and error reports of the WebGPU renderer.
  var WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS = 250;
  function sceneWebGPUCanvasConfiguration(telemetryState: any) {
    var config: any = {
      device: telemetryState.rawDevice,
      format: telemetryState.presentationFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      alphaMode: telemetryState.activePresentation.alphaMode,
      colorSpace: telemetryState.activePresentation.colorSpace,
    };
    if (telemetryState.activePresentation.toneMappingMode) {
      config.toneMapping = { mode: telemetryState.activePresentation.toneMappingMode };
    }
    return config;
  }

  function sceneWebGPUSurfaceKey(telemetryState: any, device: any, canvas: any) {
    var p = telemetryState.activePresentation || {};
    return [
      canvas ? canvas.width : 0,
      canvas ? canvas.height : 0,
      telemetryState.presentationFormat,
      p.alphaMode,
      p.colorSpace,
      p.toneMappingMode || "",
      device ? "d" : "",
    ].join("|");
  }

  // configure() reallocates the swapchain and can synchronize the driver
  // on Metal. Key all surface parameters, including device and tone mapping.
  function configureWebGPUCanvas(telemetryState: any, device: any, canvas?: any) {
    var target = canvas || (telemetryState.gpuCtx && telemetryState.gpuCtx.canvas) || null;
    var key = sceneWebGPUSurfaceKey(telemetryState, device, target);
    if (key === telemetryState.configuredSurfaceKey) return false;
    telemetryState.gpuCtx.configure(sceneWebGPUCanvasConfiguration(telemetryState));
    telemetryState.configuredSurfaceKey = key;
    return true;
  }

  function queueWebGPUAttribute(telemetryState: any, name: any, value: any) {
    if (telemetryState.webGPUPendingAttributes[name] === value) return;
    telemetryState.webGPUPendingAttributes[name] = value;
    if (!telemetryState.webGPUAttributeFormatting) scheduleWebGPUAttributeMirror(telemetryState);
  }

  function wgpuNowMS() { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); }
  function scheduleWebGPUAttributeMirror(telemetryState: any) {
    if (telemetryState.rendererResourcesDisposed || telemetryState.webGPUAttributeTimer !== null || typeof setTimeout !== "function") return;
    var now = wgpuNowMS();
    var delay = webGPUVerboseTelemetry() || telemetryState.lastWebGPUDiagnosticAttributeAt == null ? 0 :
      Math.max(0, WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS - (now - telemetryState.lastWebGPUDiagnosticAttributeAt));
    telemetryState.webGPUAttributeTimer = setTimeout(function() {
      telemetryState.webGPUAttributeTimer = null;
      if (!telemetryState.rendererResourcesDisposed) mirrorWebGPUFrameAttributes(telemetryState);
    }, delay);
    // Node harness timers should not retain disposed or static test contexts.
    telemetryState.webGPUAttributeTimer?.unref?.();
  }

  function mirrorWebGPUAttributes(telemetryState: any, mount: any) {
    if (telemetryState.webGPUAttributeTimer !== null) clearTimeout(telemetryState.webGPUAttributeTimer);
    telemetryState.webGPUAttributeTimer = null;
    if (telemetryState.webGPUAttributeMount !== mount) {
      telemetryState.webGPUAttributeMount = mount;
      telemetryState.webGPUEssentialAttributeCache = Object.create(null);
    }
    for (var name in telemetryState.webGPUPendingAttributes) {
      var value = telemetryState.webGPUPendingAttributes[name];
      if (telemetryState.webGPUEssentialAttributeCache[name] === value) continue;
      telemetryState.webGPUEssentialAttributeCache[name] = value;
      if (value === null) mount.removeAttribute(name);
      else mount.setAttribute(name, value);
    }
  }

  // takeStaticShadowStats copies the static shadow layer's pass total and this frame's layer count into the published stats.
  function takeStaticShadowStats(telemetryState: any, published: any) {
    published.staticShadowPasses = telemetryState.staticShadowPassesTotal || 0;
    published.staticShadowLayers = telemetryState.staticShadowLayers || 0;
    telemetryState.staticShadowLayers = 0;
  }

  function publishWebGPUFrameStats(telemetryState: any, stats: any) {
    var mount = telemetryState.canvas && telemetryState.canvas.parentNode;
    if (!mount) return;
    telemetryState.timing.webGPUFrameSeq += 1;
    var published = stats;
    wgpuPopulatePublishedPassStats(published, telemetryState);
    takeStaticShadowStats(telemetryState, published);
    // Render only into the unpublished buffer, including frames that abort.
    telemetryState.frameStats = telemetryState.lastWebGPUFrameStats || telemetryState.spareFrameStats;
    published.lastError = telemetryState.webGPULastError || undefined; published.frameErrorStreak = telemetryState.webGPUConsecutiveFrameErrors || undefined;
    published.frameSeq = telemetryState.timing.webGPUFrameSeq; published.frameAt = wgpuNowMS();
    telemetryState.lastWebGPUFrameStats = published; mount.__gosxScene3DWebGPUStats = published;
    wgpuUpdateFrameProof(published, telemetryState.webGPUFrameProof); mount.__gosxScene3DWebGPUProof = telemetryState.webGPUFrameProof;
    mirrorWebGPUFrameAttributes(telemetryState);
  }
  function wgpuPopulatePublishedPassStats(published: any, telemetryState: any) {
    var guard = telemetryState.pipelineGuard;
    published.shadowCasterDraws = telemetryState.shadowCasterDraws || 0; telemetryState.shadowCasterDraws = 0;
    published.shadowCasterCount = telemetryState.shadowCasterCount || 0; telemetryState.shadowCasterCount = 0;
    published.clusteredLightCount = telemetryState.clusteredLightCount || 0;
    published.shadersCreated = guard ? (guard.shadersCreated || 0) : 0; published.pipelinesCreated = guard ? (guard.pipelinesCreated || 0) : 0;
    published.frameShadersCreated = guard ? Math.max(0, (guard.shadersCreated || 0) - (guard.frameShadersStart || 0)) : 0; published.framePipelinesCreated = guard ? Math.max(0, (guard.pipelinesCreated || 0) - (guard.framePipelinesStart || 0)) : 0;
    published.executedPasses = Array.isArray(telemetryState.executedPasses) ? telemetryState.executedPasses.slice() : []; published.volumetricGridDims = Array.isArray(published.volumetricGridDims) ? published.volumetricGridDims.slice() : [0, 0, 0];
  }
  function mirrorWebGPUSkinAttributes(telemetryState: any, published: any) {
    if (published.sampleCount) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-sample-count", String(published.sampleCount));
    if (published.targetFormat) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-target-format", String(published.targetFormat));
    for (const [a, p, d] of [
      ["data-gosx-scene3d-webgpu-skinned-mesh-objects", "skinnedMeshObjects", 0], ["data-gosx-scene3d-webgpu-shadow-caster-draws", "shadowCasterDraws", 0], ["data-gosx-scene3d-webgpu-static-shadow-passes", "staticShadowPasses", 0], ["data-gosx-scene3d-webgpu-static-shadow-layers", "staticShadowLayers", 0],
      ["data-gosx-scene3d-webgpu-shadow-casters", "shadowCasterCount", 0], ["data-gosx-scene3d-webgpu-clustered-lights", "clusteredLightCount", 0],
      ["data-gosx-scene3d-webgpu-shaders-created", "shadersCreated", 0], ["data-gosx-scene3d-webgpu-pipelines-created", "pipelinesCreated", 0],
      ["data-gosx-scene3d-webgpu-frame-shaders-created", "frameShadersCreated", 0], ["data-gosx-scene3d-webgpu-frame-pipelines-created", "framePipelinesCreated", 0],
      ["data-gosx-scene3d-webgpu-computed-morph-dispatches", "computedMorphDispatches", 0], ["data-gosx-scene3d-webgpu-computed-morph-vertices", "computedMorphVertices", 0],
      ["data-gosx-scene3d-webgpu-computed-morph-kernel", "computedMorphKernel", ""], ["data-gosx-scene3d-webgpu-elio-skinning-dispatches", "elioSkinningDispatches", 0],
      ["data-gosx-scene3d-webgpu-elio-skinning-vertices", "elioSkinningVertices", 0], ["data-gosx-scene3d-webgpu-elio-skinning-output-bytes", "elioSkinningOutputBytes", 0],
      ["data-gosx-scene3d-webgpu-elio-skinning-kernel", "elioSkinningKernel", ""],
    ] as [string, string, any][]) {
      queueWebGPUAttribute(telemetryState, a, String(published[p] || d));
    }
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-executed-passes", Array.isArray(published.executedPasses) ? published.executedPasses.join(",") : "");
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-volumetric-grid", Array.isArray(published.volumetricGridDims) ? published.volumetricGridDims.join("x") : "0x0x0");
  }

  function mirrorWebGPUFrameAttributes(telemetryState: any) {
    var mount = telemetryState.canvas && telemetryState.canvas.parentNode;
    if (!mount || typeof mount.setAttribute !== "function") return;
    var published = telemetryState.lastWebGPUFrameStats;
    var now = wgpuNowMS();
    var verboseTelemetry = webGPUVerboseTelemetry();
    var diagnosticElapsed = (published && !telemetryState.webGPUFrameAttributesSeeded) || telemetryState.lastWebGPUDiagnosticAttributeAt == null
      ? Infinity : now - telemetryState.lastWebGPUDiagnosticAttributeAt;
    var mirrorDiagnostics = verboseTelemetry || telemetryState.webGPUAttributeMount !== mount || diagnosticElapsed < 0 || diagnosticElapsed >= WEBGPU_DIAGNOSTIC_ATTRIBUTE_INTERVAL_MS;
    if (!mirrorDiagnostics) { scheduleWebGPUAttributeMirror(telemetryState); return; }
    telemetryState.lastWebGPUDiagnosticAttributeAt = now;
    if (!published) { mirrorWebGPUAttributes(telemetryState, mount); return; }
    telemetryState.webGPUFrameAttributesSeeded = true;
    telemetryState.webGPUAttributeFormatting = true;
    try {
    // Exact progress and simulation proof live in JS. Mirror existing
    // attributes at the diagnostic cadence for probes and E2E checks.
    const emit = (attrs: string, def: any = 0) => {
      for (const pair of attrs.split(",")) {
        const [attr, p] = pair.split(":");
        queueWebGPUAttribute(telemetryState, attr, String(published[p || attr.replace(/^data-gosx-scene3d-(?:webgpu-)?/, "").replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase())] || def));
      }
    };
    emit("data-gosx-scene3d-webgpu-frame-seq,data-gosx-scene3d-webgpu-frame-at,data-gosx-scene3d-webgpu-water-systems,data-gosx-scene3d-webgpu-water-compute-dispatches,data-gosx-scene3d-webgpu-water-draw-calls,data-gosx-scene3d-webgpu-water-tick-seq:waterSimulationTickSeq,data-gosx-scene3d-webgpu-water-substep-seq:waterSolverSubstepSeq,data-gosx-scene3d-webgpu-water-dropped-ticks,data-gosx-scene3d-webgpu-water-normal-seq:waterNormalDispatchSeq,data-gosx-scene3d-webgpu-water-state-sync-seq:waterSampledStateSyncSeq,data-gosx-scene3d-webgpu-water-at-rest-systems");
    emit("data-gosx-scene3d-webgpu-bundle-state", "direct"); emit("data-gosx-scene3d-webgpu-bundle-reason", "");
    emit("data-gosx-scene3d-webgpu-bundle-encodes,data-gosx-scene3d-webgpu-bundle-replays,data-gosx-scene3d-webgpu-bundle-draws,data-gosx-scene3d-retained-mesh-objects,data-gosx-scene3d-retained-mesh-vertices,data-gosx-scene3d-world-baked-mesh-objects,data-gosx-scene3d-world-baked-mesh-vertices,data-gosx-scene3d-retained-cache-entries,data-gosx-scene3d-retained-cache-hits,data-gosx-scene3d-retained-cache-misses,data-gosx-scene3d-retained-upload-bytes,data-gosx-scene3d-retained-allocations,data-gosx-scene3d-retained-rebuilds,data-gosx-scene3d-retained-retirements,data-gosx-scene3d-retained-live-bytes,data-gosx-scene3d-bundle-build-cpu-ms:bundleBuildCPUms,data-gosx-scene3d-planner-cpu-ms:plannerCPUms,data-gosx-scene3d-planner-full-vertex-hash-scans,data-gosx-scene3d-webgpu-cull-dispatches,data-gosx-scene3d-webgpu-cull-skipped-dispatches,data-gosx-scene3d-webgpu-cull-builtin-systems");
    emit("data-gosx-scene3d-webgpu-post-precision", "none");
    emit("data-gosx-scene3d-webgpu-post-dom-region-bounded-passes:postDOMRegionBoundedPasses,data-gosx-scene3d-webgpu-post-dom-region-bounded-skips:postDOMRegionBoundedSkips,data-gosx-scene3d-webgpu-post-dom-region-bounded-pixels:postDOMRegionBoundedPixels");
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-last-error", telemetryState.webGPULastError || null);
    emit("data-gosx-scene3d-webgpu-point-entries,data-gosx-scene3d-webgpu-point-instances,data-gosx-scene3d-webgpu-point-draw-entries,data-gosx-scene3d-webgpu-point-draw-instances,data-gosx-scene3d-webgpu-point-draw-calls,data-gosx-scene3d-webgpu-point-authored-draw-entries,data-gosx-scene3d-webgpu-point-authored-draw-instances,data-gosx-scene3d-webgpu-point-authored-draw-calls,data-gosx-scene3d-webgpu-point-skipped-empty,data-gosx-scene3d-webgpu-point-skipped-no-positions,data-gosx-scene3d-webgpu-compute-particle-entries,data-gosx-scene3d-webgpu-compute-particle-instances,data-gosx-scene3d-webgpu-compute-particle-draw-entries,data-gosx-scene3d-webgpu-compute-particle-draw-instances,data-gosx-scene3d-webgpu-compute-particle-draw-calls,data-gosx-scene3d-webgpu-compute-particle-authored-draw-entries,data-gosx-scene3d-webgpu-compute-particle-authored-draw-instances,data-gosx-scene3d-webgpu-compute-particle-authored-draw-calls,data-gosx-scene3d-webgpu-compute-particle-authored-candidate-entries,data-gosx-scene3d-webgpu-compute-particle-authored-pending-entries,data-gosx-scene3d-webgpu-compute-particle-authored-failed-entries,data-gosx-scene3d-webgpu-compute-particle-skipped-empty,data-gosx-scene3d-webgpu-compute-particle-skipped-not-ready,data-gosx-scene3d-webgpu-water-cells,data-gosx-scene3d-webgpu-water-vertices,data-gosx-scene3d-webgpu-water-authored-compute-systems,data-gosx-scene3d-webgpu-water-authored-compute-dispatches,data-gosx-scene3d-webgpu-water-authored-compute-fallbacks,data-gosx-scene3d-webgpu-water-selena-compute-systems,data-gosx-scene3d-webgpu-water-selena-compute-dispatches,data-gosx-scene3d-webgpu-water-selena-compute-fallbacks,data-gosx-scene3d-webgpu-water-drop-dispatches,data-gosx-scene3d-webgpu-water-drop-dispatch-total,data-gosx-scene3d-webgpu-water-drop-event:waterLastDropEventID,data-gosx-scene3d-webgpu-water-object-systems,data-gosx-scene3d-webgpu-water-object-dispatches,data-gosx-scene3d-webgpu-water-object-event-dispatches,data-gosx-scene3d-webgpu-water-object-event:waterLastObjectDisplacementEventID,data-gosx-scene3d-webgpu-water-object-spheres,data-gosx-scene3d-webgpu-water-rounded-systems,data-gosx-scene3d-webgpu-water-corner-radius,data-gosx-scene3d-webgpu-water-light-dir-x,data-gosx-scene3d-webgpu-water-light-dir-y,data-gosx-scene3d-webgpu-water-light-dir-z,data-gosx-scene3d-webgpu-water-rest-substeps-skipped,data-gosx-scene3d-webgpu-water-uniform-uploads,data-gosx-scene3d-webgpu-water-uniform-uploads-skipped,data-gosx-scene3d-webgpu-water-caustic-systems,data-gosx-scene3d-webgpu-water-caustic-passes,data-gosx-scene3d-webgpu-water-caustic-texture-pixels,data-gosx-scene3d-webgpu-water-authored-caustic-systems,data-gosx-scene3d-webgpu-water-authored-caustic-passes,data-gosx-scene3d-webgpu-water-authored-caustic-fallbacks");
    emit("data-gosx-scene3d-webgpu-water-authored-caustic-fallback-reason", "");
    emit("data-gosx-scene3d-webgpu-water-authored-caustic-source-bytes,data-gosx-scene3d-webgpu-water-entry-caustic-source-bytes,data-gosx-scene3d-webgpu-water-resolved-caustic-source-bytes,data-gosx-scene3d-webgpu-water-authored-surface-source-bytes,data-gosx-scene3d-webgpu-water-entry-surface-source-bytes,data-gosx-scene3d-webgpu-water-resolved-surface-source-bytes,data-gosx-scene3d-webgpu-water-manifest-shader-systems,data-gosx-scene3d-webgpu-water-manifest-shader-fields,data-gosx-scene3d-webgpu-water-manifest-caustic-source-bytes,data-gosx-scene3d-webgpu-water-manifest-surface-source-bytes,data-gosx-scene3d-webgpu-water-bundle-shader-systems,data-gosx-scene3d-webgpu-water-bundle-caustic-source-bytes,data-gosx-scene3d-webgpu-water-bundle-surface-source-bytes,data-gosx-scene3d-webgpu-water-object-texture-passes,data-gosx-scene3d-webgpu-water-object-texture-targets,data-gosx-scene3d-webgpu-water-object-texture-pixels,data-gosx-scene3d-webgpu-water-object-texture-width,data-gosx-scene3d-webgpu-water-object-texture-height,data-gosx-scene3d-webgpu-water-object-texture-pixel-budget");
    emit("data-gosx-scene3d-webgpu-water-expensive-pass-cadence", 1);
    emit("data-gosx-scene3d-webgpu-water-quality-allocation-pending,data-gosx-scene3d-webgpu-water-quality-allocation-failures,data-gosx-scene3d-webgpu-water-quality-allocation-retry-frame,data-gosx-scene3d-webgpu-water-object-texture-mesh-passes,data-gosx-scene3d-webgpu-water-object-texture-mesh-draw-calls,data-gosx-scene3d-webgpu-water-object-texture-selena-draw-calls,data-gosx-scene3d-webgpu-water-object-texture-fallback-passes,data-gosx-scene3d-webgpu-water-object-texture-candidate-objects,data-gosx-scene3d-webgpu-water-object-texture-selected-objects,data-gosx-scene3d-webgpu-water-object-texture-fallback-missing-objects,data-gosx-scene3d-webgpu-water-object-texture-fallback-missing-resources");
    emit("data-gosx-scene3d-webgpu-water-object-texture-candidate-profile", "");
    emit("data-gosx-scene3d-webgpu-water-object-shadow-passes,data-gosx-scene3d-webgpu-water-object-shadow-texture-pixels,data-gosx-scene3d-webgpu-water-object-shadow-mesh-passes,data-gosx-scene3d-webgpu-water-object-shadow-mesh-draw-calls,data-gosx-scene3d-webgpu-water-authored-object-shadow-passes,data-gosx-scene3d-webgpu-water-authored-object-shadow-fallbacks,data-gosx-scene3d-webgpu-water-authored-object-mesh-shadow-passes,data-gosx-scene3d-webgpu-water-authored-object-mesh-shadow-fallbacks,data-gosx-scene3d-webgpu-water-object-shadow-fallback-passes,data-gosx-scene3d-webgpu-water-object-shadow-fallback-missing-objects,data-gosx-scene3d-webgpu-water-object-shadow-fallback-missing-resources,data-gosx-scene3d-webgpu-water-reflection-systems,data-gosx-scene3d-webgpu-water-refraction-systems,data-gosx-scene3d-webgpu-water-object-optics-systems,data-gosx-scene3d-webgpu-water-pool-passes,data-gosx-scene3d-webgpu-water-pool-draw-calls,data-gosx-scene3d-webgpu-water-pool-draw-vertices,data-gosx-scene3d-webgpu-water-pool-tile-texture-loaded,data-gosx-scene3d-webgpu-water-pool-tile-texture-fallbacks,data-gosx-scene3d-webgpu-water-pool-tile-texture-pending,data-gosx-scene3d-webgpu-water-pool-tile-texture-failed,data-gosx-scene3d-webgpu-water-authored-pool-passes,data-gosx-scene3d-webgpu-water-authored-pool-vertex-passes,data-gosx-scene3d-webgpu-water-authored-pool-fragment-passes,data-gosx-scene3d-webgpu-water-authored-pool-fallbacks,data-gosx-scene3d-webgpu-water-selena-pool-passes,data-gosx-scene3d-webgpu-water-selena-pool-fallbacks,data-gosx-scene3d-webgpu-water-selena-surface-passes,data-gosx-scene3d-webgpu-water-selena-surface-fallbacks,data-gosx-scene3d-webgpu-water-selena-caustic-passes,data-gosx-scene3d-webgpu-water-selena-caustic-fallbacks,data-gosx-scene3d-webgpu-water-selena-object-shadow-passes,data-gosx-scene3d-webgpu-water-selena-object-shadow-fallbacks,data-gosx-scene3d-webgpu-water-selena-object-mesh-shadow-passes,data-gosx-scene3d-webgpu-water-selena-object-mesh-shadow-fallbacks,data-gosx-scene3d-webgpu-water-draw-entries,data-gosx-scene3d-webgpu-water-draw-vertices,data-gosx-scene3d-webgpu-water-surface-mesh-resolution,data-gosx-scene3d-webgpu-water-surface-above-draw-calls,data-gosx-scene3d-webgpu-water-surface-above-draw-vertices,data-gosx-scene3d-webgpu-water-surface-below-draw-calls,data-gosx-scene3d-webgpu-water-surface-below-draw-vertices,data-gosx-scene3d-webgpu-water-authored-surface-systems,data-gosx-scene3d-webgpu-water-authored-surface-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-vertex-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-pending-draw-calls,data-gosx-scene3d-webgpu-water-authored-surface-fallbacks");
    emit("data-gosx-scene3d-webgpu-water-authored-surface-fallback-reason", "");
    emit("data-gosx-scene3d-webgpu-water-sky-cube-texture-loaded,data-gosx-scene3d-webgpu-water-sky-cube-texture-fallbacks,data-gosx-scene3d-webgpu-water-sky-cube-texture-pending,data-gosx-scene3d-webgpu-water-sky-cube-texture-failed,data-gosx-scene3d-webgpu-mesh-objects,data-gosx-scene3d-webgpu-mesh-draw-calls,data-gosx-scene3d-webgpu-mesh-view-culled");
    mirrorWebGPUSkinAttributes(telemetryState, published);
    emit("data-gosx-scene3d-webgpu-instanced-meshes,data-gosx-scene3d-webgpu-instanced-instances,data-gosx-scene3d-webgpu-line-entries,data-gosx-scene3d-webgpu-surface-entries,data-gosx-scene3d-webgpu-post-effects,data-gosx-scene3d-webgpu-post-ssao-passes:postSSAOPasses,data-gosx-scene3d-webgpu-post-dof-passes:postDOFPasses,data-gosx-scene3d-webgpu-custom-material-fallbacks,data-gosx-scene3d-webgpu-custom-wgsl-fallbacks:customWGSLFallbacks,data-gosx-scene3d-webgpu-custom-uniform-fallbacks");
    if (published.customMaterialFallbacks > 0) {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-custom-material-fallback-reason", "custom-wgsl-hooks-unsupported");
    } else {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-custom-material-fallback-reason", null);
    }
    // Render-truth surface: backend-neutral attribute names both renderers
    // write, so probes and deploy gates never branch on which backend won.
    // Gated on the diagnostics tier -- when it is off nothing here runs and
    // production pays a single boolean read per diagnostic interval.
    var truthApi = renderTruth();
    if (truthApi.enabled()) {
      truthApi.publish(telemetryState.sink, {
        backend: "webgpu",
        postChain: published.postChain,
        meshSubmitted: published.meshObjects || 0,
        meshDrawn: published.meshDrawCalls || 0,
        meshViewCulled: published.meshViewCulled || 0,
        meshUndrawable: published.meshUndrawable || 0,
        pointsSubmitted: published.pointEntries || 0,
        pointsDrawn: published.pointDrawEntries || 0,
        pointInstancesSubmitted: published.pointInstances || 0,
        pointInstancesDrawn: published.pointDrawInstances || 0,
        uniformTime: telemetryState.draw.selenaState.frame.time,
        adapterInfo: webGPUAdapterInfoSnapshot(),
      });
    }
    // Cull survivor telemetry: written when __gosx_scene3d_cull_telemetry is
    // enabled; removed otherwise so the attribute is absent in production.
    if (telemetryState.draw.lastCullSurvivors !== null) {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-cull-survivors", telemetryState.draw.lastCullSurvivors);
    } else {
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-cull-survivors", null);
    }
    mirrorWebGPUAttributes(telemetryState, mount);      } finally { telemetryState.webGPUAttributeFormatting = false; }
  }

  function reportWebGPUFrameError(telemetryState: any, message: any) {
    var text = String(message || "").slice(0, 500);
    if (!text) return;
    // Unlike webGPUErrorReportCount below (capped at 3 lifetime emits so a
    // persistently-erroring session doesn't spam window.__gosx_emit
    // forever), webGPUConsecutiveFrameErrors is UNCAPPED and reset to 0 on
    // the next clean frame (see endWebGPUErrorScope) — it's what the
    // mount-level resilience watchdog polls via diagnostics().frameErrorStreak
    // to decide when to demote (tear down post-FX) and, if that doesn't
    // help, fall back to WebGL.
    telemetryState.webGPUConsecutiveFrameErrors += 1;
    // Any error frame breaks a clean streak, however long — the mount
    // must not restore post-FX on a scene that is still failing.
    telemetryState.webGPUConsecutiveCleanFrames = 0;
    telemetryState.webGPULastError = text;
    var stats = telemetryState.lastWebGPUFrameStats || telemetryState.spareFrameStats;
    stats.lastError = text;
    stats.frameErrorStreak = telemetryState.webGPUConsecutiveFrameErrors;
    queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-last-error", text);
    mirrorWebGPUFrameAttributes(telemetryState);
    if (telemetryState.webGPUErrorReportCount >= 3) return;
    telemetryState.webGPUErrorReportCount += 1;
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_emit === "function") {
        window.__gosx_emit("error", "scene3d-webgpu", "render-error", {
          error: text,
          pointEntries: stats.pointEntries || 0,
          pointInstances: stats.pointInstances || 0,
          pointDrawEntries: stats.pointDrawEntries || 0,
          pointDrawInstances: stats.pointDrawInstances || 0,
          computeParticleDrawInstances: stats.computeParticleDrawInstances || 0,
        });
      }
    } catch (_err) {}
  }

  function beginWebGPUErrorScope(telemetryState: any, device: any) {
    if (!device || telemetryState.pendingWebGPUErrorScope || typeof device.pushErrorScope !== "function") return false;
    try {
      device.pushErrorScope("validation");
      telemetryState.pendingWebGPUErrorScope = true;
      return true;
    } catch (_err) {
      telemetryState.pendingWebGPUErrorScope = false;
      return false;
    }
  }

  function endWebGPUErrorScope(telemetryState: any, device: any, submitted: boolean = false) {
    if (!device || !telemetryState.pendingWebGPUErrorScope || typeof device.popErrorScope !== "function") return;
    telemetryState.pendingWebGPUErrorScope = false;
    try {
      device.popErrorScope().then(function(error: any) {
        if (error) {
          telemetryState.pipelineGuard.uncaptured({ error: error });
        } else if (submitted) {
          telemetryState.webGPUConsecutiveFrameErrors = 0;
          telemetryState.webGPUConsecutiveCleanFrames += 1;
          telemetryState.webGPULastError = "";
          if (telemetryState.lastWebGPUFrameStats && telemetryState.lastWebGPUFrameStats.lastError) {
            telemetryState.lastWebGPUFrameStats.lastError = undefined;
            telemetryState.lastWebGPUFrameStats.frameErrorStreak = undefined;
            mirrorWebGPUFrameAttributes(telemetryState);
          }
        }
      }).catch(function(error: any) {
        var message = error && error.message ? error.message : String(error);
        if (isWebGPUErrorScopeLifecycleMessage(message)) return;
        reportWebGPUFrameError(telemetryState, message);
      });
    } catch (error) {
      var message = error && (error as Error).message ? (error as Error).message : String(error);
      if (isWebGPUErrorScopeLifecycleMessage(message)) return;
      reportWebGPUFrameError(telemetryState, message);
    }
  }
  function sceneWebGPUFactoryFailure(canvas: any, reason: any): any {
    var text = String(reason || "unknown");
    try {
      if (typeof window !== "undefined") {
        var rect = canvas?.getBoundingClientRect?.() ?? null;
        window.__gosx_scene3d_webgpu_factory_error = text;
        window.__gosx_scene3d_webgpu_factory_context = {
          reason: text,
          canvasChildren: canvas && canvas.childNodes ? canvas.childNodes.length : -1,
          canvasParent: canvas && canvas.parentNode && canvas.parentNode.tagName ? canvas.parentNode.tagName : "",
          canvasWidth: canvas && Number(canvas.width) || 0,
          canvasHeight: canvas && Number(canvas.height) || 0,
          canvasConnected: !!(canvas && canvas.isConnected),
          canvasRectWidth: rect ? Number(rect.width) || 0 : 0,
          canvasRectHeight: rect ? Number(rect.height) || 0 : 0,
        };
      }
    } catch (_err) {}
    console.warn("[gosx] WebGPU factory unavailable:", text);
    return null;
  }
  function rendererDeviceStillActive(device: any, scopedDevice: any) {
    return !!device && device === scopedDevice;
  }
  function sceneWebGPUWaterDebugMode(canvas: any) {
    var raw = "";
    try {
      if (typeof window !== "undefined" && window.location && window.location.search && typeof URLSearchParams === "function") {
        raw = new URLSearchParams(window.location.search).get("gosx-water-debug") || "";
      }
    } catch (_err) {}
    if (!raw) raw = canvas?.getAttribute?.("data-gosx-scene3d-water-debug") || "";
    return String(raw || "").trim().toLowerCase();
  }
  function startInit() { /* no-op: device already initialized */ }
  // The draws one warm-up batch can change: its own, and the scene's present
  // ones when a listed material moves every draw to the full layouts or a listed
  // effect moves them to the post chain's target.
  function wgpuWarmupSets(s: any, live: any, warmup: any, retargeted: boolean): any[] {
    wgpuWarmTextureMips(s, warmup.listedMaterials || []);
    if ((warmup.instancedMeshes || []).some(webGPUBuiltinCullEligible)) window.__gosx_scene3d_api?.sceneWarmupInstancedCull?.(s.device);
    var listed = warmup.listedMaterials || [], withListed = function(bundle: any) { return Object.assign({}, bundle, { materials: (bundle.materials || []).concat(listed) }); };
    var full = wgpuBundleNeedsFullLayouts({ materials: listed }, s.pipeState);
    var moved = (full && s.pipeState._lp) || retargeted;
    if (!full) return moved ? [Object.assign({}, live, { prepared: null }), warmup] : [warmup];
    var batch = Object.assign(withListed(warmup), { prepared: warmup.prepared });
    return moved ? [Object.assign(withListed(live), { prepared: null }), batch] : [batch];
  }
  // A listed material's textures build their mips with these pipelines.
  function wgpuWarmTextureMips(s: any, materials: any[]) {
    if (!materials.some(function(m: any) { return Object.keys(m).some(function(key) { return /texture|Map$/.test(key) && m[key]; }); })) return;
    for (var format of ["rgba8unorm", "rgba8unorm-srgb"]) wgpuTextureMipResources(s.device, format, s);
  }
  function wgpuPrewarmParticles(s: any, device: any, particles: any[], effects: any[]) {
    if (!Array.isArray(particles) || particles.length === 0) return;
    var api = typeof window !== "undefined" ? (window as any).__gosx_scene3d_api : null;
    var softBlends: string[] = [], maskNeeded = false;
    for (var i = 0; i < particles.length; i++) {
      var p = particles[i] || {}, blend = typeof p.blend === "string" && p.blend ? p.blend.toLowerCase() : "alpha";
      getPointsPipeline(s.pipeState, device, blend, false);
      if (p.soft && softBlends.indexOf(blend) < 0) softBlends.push(blend);
      if (p.compute) api?.sceneWarmupComputeParticleBuiltin?.(device);
      if (p.particleMask) maskNeeded = true;
    }
    if (softBlends.length) s.softParticles?.prepare?.(softBlends);
    if (maskNeeded) s.temporalAA?.prepare?.(effects, true, s.pipeState.activeSampleCount, false, true);
  }
  // Demote post-FX after sustained frame errors, clearing resources until restore.
  function disablePostProcessing(s: any) {
    if (s.postFXForceDisabled) return false;
    s.postFXForceDisabled = true;
    if (s.postProcessor) { try { s.postProcessor.dispose(); s.specularTarget.dispose(); } catch (_err) {} s.postProcessor = null; }
    s.telemetryState.webGPUConsecutiveFrameErrors = 0;
    return true;
  }
  // Restore post-FX once enough consecutive clean frames have completed.
  function enablePostProcessing(s: any) {
    if (!s.postFXForceDisabled || s.pipelineGuard.disabled.has("post")) return false;
    s.postFXForceDisabled = false;
    return true;
  }
