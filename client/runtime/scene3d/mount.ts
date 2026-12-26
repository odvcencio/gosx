// mount.ts — the GoSXScene3D engine factory.
// @ts-check
// Mount closure: canvas, render loop, live updates, teardown, and gateable authorities.

  // The first PBR draw may wait for model hydration. Decode an authored
  // environment image during that wait, using only the page's existing
  // anonymous image preload. Compressed textures stay with their loader.
  function sceneDecodePreloadedEnvironment(url: any, doc: any, ImageClass: any) {
    if (!url || typeof url !== "string" || !ImageClass?.prototype?.decode || !doc?.head?.querySelectorAll) return;
    for (const link of doc.head.querySelectorAll('link[rel="preload"][as="image"]')) {
      if (link.crossOrigin !== "anonymous" || link.getAttribute("href") !== url) continue;
      const image = new ImageClass();
      image.crossOrigin = "anonymous";
      image.src = link.href;
      // Loading errors and retries remain owned by the renderer.
      void image.decode().catch(() => {});
      return;
    }
  }

  window.__gosx_register_engine_factory("GoSXScene3D", async function(ctx: any) {
    const mount = ctx.mount;
    if (!mount || typeof document.createElement !== "function") {
      console.warn("[gosx] Scene3D mount missing");
      return {};
    }
    sceneMarkStartup("mount-start");

    let props=ctx.props||{};
    const needsExperience=props.experienceRef||props.presentation||props.dayCycle||props.exploration||props.metricsSignal;
    if(needsExperience&&!window.__gosx_runtime_api.scene3DExperience)await ensureSceneGatedFeatureLoaded("experience","gosxScene3dExperienceUrl","");
    const experience=window.__gosx_runtime_api.scene3DExperience;
    if(needsExperience)props=await experience.load(props,ctx.signal);
    if (!scene3DFactoryCurrent()) return {};
    sceneDecodePreloadedEnvironment((props.scene?.environment || props.environment)?.envMap, document, window.Image);
    const renderBeforeModels = props.renderBeforeModels === true;
    let handle: any = null;
    if (props.controlZoom === true || props.optics) {
      await ensureSceneGatedFeatureLoaded("zoom", "gosxScene3dZoomUrl", "");
      if (!scene3DFactoryCurrent()) return {};
    }
    if (sceneWalkEnabled(props)) {
      await ensureSceneGatedFeatureLoaded("walk", "gosxScene3dWalkUrl", "");
      if (!scene3DFactoryCurrent()) return {};
    }
    if (sceneVesselEnabled(props)) {
      await ensureSceneGatedFeatureLoaded("ocean-query", "gosxScene3dOceanQueryUrl", "");
      await ensureSceneGatedFeatureLoaded("vessel", "gosxScene3dVesselUrl", "");
      if (!scene3DFactoryCurrent()) return {};
    }
    for (const [on, kind, key] of [[sceneShaderWarmupSpec(props), "warmup", "gosxScene3dWarmupUrl"], [props.textAtlases, "text-atlas", "gosxScene3dTextAtlasUrl"], [(props.scene?.deformables || props.deformables)?.some((d: any) => d && d.enabled !== false), "deformable", "gosxScene3dDeformableUrl"]]) if (on) { try { await ensureSceneGatedFeatureLoaded(kind, key, ""); } catch (_e) {} if (!scene3DFactoryCurrent()) return {}; } // opt-in chunks (optional-chunks.ts); a scene draws without them
    await sceneLoadRendererFeatures(props);
    if (!scene3DFactoryCurrent()) return {};
    await sceneLoadLazyChunks(props, { mount });
    const runtimeScene = ctx.runtimeMode === "shared" && Boolean(ctx.programRef);
    function scene3DFactoryCurrent() { return !ctx.isCurrent || ctx.isCurrent(); }
    let initialRuntimeCommands = null;
    if (runtimeScene) {
      ctx._ssr = true;
      const hydrateInitial = window.__gosx_runtime_api &&
        window.__gosx_runtime_api.scene3DHydrateInitialProgram;
      if (typeof hydrateInitial !== "function") {
        throw new Error("invalid Scene3D hydrate envelope");
      }
      initialRuntimeCommands = await hydrateInitial(ctx);
      if (!scene3DFactoryCurrent()) return {};
    }
    const clusters = scenePrefersWebGPU(props) && (props.scene || props).environment?.clusteredLighting === true ? loadSceneClusteredLights().catch(() => null as any) : null;
    const workerRequested = props.offscreenWorker === true || props.scene?.offscreenWorker === true; if (!workerRequested) { await sceneYieldForPosterPaint(mount, props); if (!scene3DFactoryCurrent()) return {}; }
    const capability = { ...sceneCapabilityProfile(props), webgpuWaterReady: true };
    const viewportBase = sceneViewportBase(props);
    const adaptiveQuality = createSceneAdaptiveQualityState(props, viewportBase, capability);
    // Independent downloads run side by side: the renderer chunk, the
    // decompressor, the shared glTF/KTX2 IBL reader and external geometry.
    // All but the renderer settle before state/resource creation.
    if (!workerRequested) preloadSceneWebGPUBackend(props, capability);
    const mountGeometry = sceneResolveMountGeometry(props, initialRuntimeCommands);
    const [, , resolved] = await Promise.all([settleSceneDecompressFeature(props), settleSceneIBLFeature(props), mountGeometry, clusters, sceneLoadMountParts(props)]);
    if (!scene3DFactoryCurrent()) return {};
    if (resolved) {
      props = resolved.props;
      initialRuntimeCommands = resolved.commands;
    }
    const sceneState = await scenePrepareGroups(createSceneState(props, capability));
    sceneState._textureDeliveryProfile = String(props.textureDeliveryProfile || "").trim().toLowerCase();
    if (!["", "auto", "low", "standard", "high"].includes(sceneState._textureDeliveryProfile)) {
      throw new TypeError("invalid Scene3D texture delivery profile");
    }
    // Allocate model texture variants while state remains private.
    sceneState._modelTextureVariantScope = createSceneModelTextureVariantScope(undefined);
    rememberSceneModelTextureVariantScope(sceneState, sceneState._modelTextureVariantScope);
    // The page loads no renderer chunk when a worker takes the canvas. A
    // worker that fails calls this before the page draws instead.
    async function loadSceneMainBackends() {
      const webgpuReady = await ensurePreferredWebGPUBackend(props, capability);
      capability.webgpuWaterReady = !(props.scene || props).waterSystems?.length || webgpuReady;
      if (scene3DFactoryCurrent()) await settlePreferredWebGLBackend(props, capability);
    }
    const workerPlan = workerRequested ? await sceneOffscreenWorkerPlan(props, capability) : null;
    if (!scene3DFactoryCurrent()) { retireSceneModelTextureVariantScopes(sceneState); return {}; }
    // Settle lazy WebGL and compute before first renderer creation/fallback.
    // The backend choice is ordered (WebGPU probe first); compute is not.
    await Promise.all([
      workerPlan?.url ? null : loadSceneMainBackends(),
      settleSceneComputeFeature(sceneState, props),
    ]);
    if (!scene3DFactoryCurrent()) { retireSceneModelTextureVariantScopes(sceneState); return {}; }
    if (initialRuntimeCommands) {
      await applySceneCommands(sceneState, initialRuntimeCommands);
      if (!scene3DFactoryCurrent()) { retireSceneModelTextureVariantScopes(sceneState); return {}; }
    }
    await sceneLoadMountParts(props, sceneState); // parts the state asks for: focusable nodes, motion
    if (!scene3DFactoryCurrent()) { retireSceneModelTextureVariantScopes(sceneState); return {}; }

    const sceneMountOwner = { m: mount };
    mount.__gosxScene3DOwner = sceneMountOwner;
    function scene3DFactoryOwned() {
      // The pending factory token retires when the handle is published.
      const mounted = renderBeforeModels && handle && mount.__gosxScene3DHandle === handle;
      return (mounted || scene3DFactoryCurrent()) && mount.__gosxScene3DOwner === sceneMountOwner;
    }
    sceneState._modelOwner = scene3DFactoryOwned;
    sceneState._modelStatusMount = mount;
    sceneState._crowdWebGLRequested = sceneForcesWebGL(props) || sceneRequiresWebGL(props) || scenePrefersWebGPU(props);
    sceneState._crowdWaiters = sceneState._crowdWebGLRequested ? [] : null; // crowds whose file arrives before the renderer
    // Parse the immutable inline shader manifest once per mount.
    const mountedWaterShaderSources = typeof window !== "undefined" &&
      window.__gosx_scene3d_water_shader_sources_by_id &&
      typeof window.__gosx_scene3d_water_shader_sources_by_id === "object"
      ? window.__gosx_scene3d_water_shader_sources_by_id
      : sceneMountedWaterShaderSources();
    if (mount && typeof window !== "undefined" && window.__gosx_scene3d_water_shader_sources_by_id) {
      mount.__gosxScene3DWaterShaderSources = window.__gosx_scene3d_water_shader_sources_by_id;
    }
    // Attach the terminal rejection handler at creation time. Most hydration
    // failures are returned as structured transactional outcomes, but this
    // guard also covers an unexpected producer/listener exception without
    // leaving a long gap in which the browser can report unhandledrejection.
    const sceneModelHydration = Promise.resolve(hydrateSceneStateModels(sceneState, props)).catch(function(error) {
      const message = error?.message || error;
      console.warn("[gosx] Scene3D model hydration failed; mounting without the affected model(s):",
        message);
      const generation = Math.max(0, Math.floor(sceneNumber(sceneState._modelHydrationGeneration, 0)));
      gosxSceneEmit("warn", "model-hydration-failed", {
        generation,
        committed: false,
        stale: false,
        stage: "unexpected",
        error: String(message),
      });
      return {
        generation,
        outcome: "failed",
        committed: false,
        stale: false,
        failureStage: "unexpected",
      };
    });
    const lifecycle = initialSceneLifecycleState();
    const motion = initialSceneMotionState(props);
    let sceneCSSAnimationUntil = 0;
    let lastModelAnimationTimeSeconds: any = null;
    const wasmMotion = createSceneWasmMotion(sceneState, props, motion);
    // Pausable scene clock for declarative choreography (graph AnimationClips,
    // motion/material programs, spin/drift). It accumulates clamped per-frame
    // deltas ONLY while playing, so pausing freezes every declared animation
    // exactly and resuming continues from the frozen pose — never a wall-clock
    // jump (no discontinuity, no runaway catch-up delta after a backgrounded
    // tab). While paused the loop itself stops (see sceneAnimationState), and
    // the toggle drops clockLastFrameMS so neither the pause settle frame
    // nor the first resumed frame can credit paused wall time. Camera controls
    // keep their own wall-clock paths.
    let clockSeconds = 0;
    const clockSubmission = { requested: 0, submitted: -1 };
    let dayCycle: any = null;
    let exploration: any = null;
    let disposePresentation = () => {};
    let releaseScrollCamera = () => {};
    let publishMetrics = () => {};
    let clockLastFrameMS = NaN;
    const frameOwner = createSceneFrameOwner(); // the engine frame hook and the retained bundle (frame-owner.ts)
    sceneReadinessReset(frameOwner, sceneFrameNowMS());
    const frameDriver = createSceneFrameDriverHost({
      takeOver() {
        if (initHandle != null) { cancelEngineFrame(initHandle); initHandle = null; }
        initPending = false;
        cancelFrame();
        cancelScheduledRender();
        clearIdleContextRelease();
        resetSceneFrameClocks();
        notifySceneRendererLifecycle("frame-driver", false, false);
        applySceneRenderLoopState("frame-driver");
      },
      render(now: number) { renderFrame(now, "frame-driver"); },
      coveringCamera: sceneViewsCoveringCamera(() => sceneState.camera),
      handBack() {
        resetSceneFrameClocks();
        notifySceneRendererLifecycle("frame-driver-released", false, false);
        if (!sceneCanRender()) { scheduleIdleContextRelease(); applySceneRenderLoopState(""); return; }
        scheduleRenderWithViewport("frame-driver-released");
      },
    });

    let animationPaused = false;
    const animationToggle = createSceneAnimationToggle({
      mount, motion,
      owner: sceneMountOwner,
      paused: () => animationPaused,
      toggle() { handle.setAnimationClock({timeSeconds: clockSeconds, paused: !animationPaused}); },
    });

    function onSceneProgramsReady() { scheduleRender("shader-ready"); }
    let sceneRequiredShaderFailure = "";

    function sceneAnimationState() {
      if (sceneRequiredShaderFailure) return { wants: false, reason: sceneRequiredShaderFailure };
      return frameOwner.hook ? { wants: true, reason: "frame-hook" } : sceneOwnAnimationState(); // the hook's engine pauses its own time
    }
    function sceneOwnAnimationState() { // what the scene needs without a hook: "static" moves only on scheduleRender
      // Sailing is user-controlled motion; the vessel separately suppresses camera bob.
      if (motion.reducedMotion) return { wants: !animationPaused && sceneVesselEnabled(props) && Boolean(sceneState._gosxMotionController?.active), reason: "reduced-motion" };
      // A user-paused declarative scene stops the loop outright: wants
      // flips false with reason "paused", so the settle render scheduled by
      // the toggle is the last frame until resume and the mount reports
      // render-loop=stopped / reason=paused / wants-animation=false instead
      // of burning requestAnimationFrame work at a frozen clock.
      if (!animationPaused && exploration?.active) return {wants:true,reason:"inspection"};
      if (!animationPaused && props.dayCycle) return { wants: true, reason: "day-cycle" };
      if (animationPaused) {
        return { wants: false, reason: "paused" };
      }
      if (mount && mount.__gosxScene3DCSSDynamic && Date.now() < sceneCSSAnimationUntil) {
        return { wants: true, reason: "css-transition" };
      }
      if (sceneHasActiveTransitions(sceneState)) { return { wants: true, reason: "scene-transition" }; }
      if ((window as any).__gosx_scene3d_splat_api?.isAnimating?.(mount?.id || canvas?.id || "")) { return { wants: true, reason: "splat-deformation" }; }
      if (runtimeScene) {
        return { wants: true, reason: "runtime-program" };
      }
      return sceneContentAnimation(props, sceneState, clockSeconds, renderer, wasmMotion, adaptiveQuality, capability);
    }

    // Extract CSS var transition timing from materials/environment so the
    // planner can interpolate when resolved var values change. The planner
    // runs on the render bundle which no longer has the original materials
    // array, so we stash the timing on the mount element.
    mount.__gosxScene3DCSSVarTransition = sceneExtractCSSVarTransitionTiming(props);

    // Retain the authored fallback in the mounted subtree. Native companions
    // may update it while graphics are healthy, so renderer loss can reveal
    // the latest accessible view without reconstructing application markup.
    const authoredFallback = sceneRetainFallback(mount, sceneMountOwner);
    clearChildren(mount);
    const readyAttr = sceneAttr("ready");
    const mountedAttr = sceneAttr("mounted");
    // Opt-in first-content reveal: when the mount declares
    // data-gosx-scene3d-reveal-class, the runtime adds that class to the
    // document element (and stamps revealedAttr on the mount) after the
    // first frame that had drawable content — so pure CSS can fade out a
    // static boot placeholder without any app-authored JS. The class is
    // removed again on dispose so soft navigation starts clean.
    const revealedAttr = sceneAttr("revealed");
    const revealClass = String(mount.getAttribute(sceneAttr("reveal-class")) || "").trim();
    mount.setAttribute("aria-label", props.ariaLabel || props.label || "Interactive GoSX 3D scene");
    setAttrValue(mount, sceneAttr("ready"), "false");
    setAttrValue(mount, sceneAttr("revealed"), "false");
    setAttrValue(mount, sceneAttr("controls"), normalizeSceneControlsMode(props.controls));
    setAttrValue(mount, sceneAttr("pick-signals"), scenePickSignalNamespace(props));
    setAttrValue(mount, sceneAttr("event-signals"), sceneEventSignalNamespace(props));
    applySceneCapabilityState(mount, props, capability);
    if (!mount.style.position) {
      mount.style.position = "relative";
    }
    function sceneDisposeOffscreenWorker(): Promise<void> {
      return sceneDisposeOffscreenWorkerRoute(sceneWorkerRoute, mount);
    }
    function createSceneMountCanvas() {
      return createSceneViewportCanvas(props, viewportBase, sceneAttr("canvas"));
    }

    let canvas = createSceneMountCanvas();
    const sceneWorkerRoute = sceneCreateOffscreenWorkerRoute(canvas, workerPlan, props, capability, createSceneMountCanvas);
    canvas = sceneWorkerRoute.canvas;
    if (sceneWorkerRoute.worker && !await sceneWorkerRoute.ready) {
      await sceneDisposeOffscreenWorker();
      canvas = createSceneMountCanvas();
      sceneWorkerRoute.canvas = canvas;
    }
    if (workerPlan?.url && !sceneWorkerRoute.ownsCanvas) await loadSceneMainBackends();
    setAttrValue(mount, sceneAttr("offscreen"), sceneWorkerRoute.ownsCanvas ? "worker" : "");
    setAttrValue(mount, sceneAttr("offscreen-fallback"), sceneWorkerRoute.fallbackReason);
    if (sceneWorkerRoute.worker) mount.__gosxScene3DOffscreenWorker = sceneWorkerRoute.worker;
    if (sceneWorkerRoute.ownsCanvas) sceneForwardWorkerInput(canvas, sceneWorkerRoute);
    canvas.addEventListener("click", (ev: any) => { if (latestBundle?.splats?.length) (window as any).__gosx_scene3d_splat_api?.handleCanvasClick?.(mount?.id || canvas?.id || "", ev, canvas); });
    // Submit the two measured cold-start programs on the final canvas/context
    // while the initial GLB hydration above continues. Do this before attaching
    // mount layers so a superseded factory has only private state to release.
    const initialShaderPreparation = sceneWorkerRoute.ownsCanvas ? null : await prepareSceneInitialWebGLRenderer(
      canvas,
      props,
      capability,
      sceneState,
      scene3DFactoryOwned,
    );
    if (!scene3DFactoryOwned()) {
      discardSceneInitialWebGLRenderer(initialShaderPreparation);
      invalidateSceneModelHydration(sceneState);
      settleSceneModelTextureVariantScope(
        sceneState._modelTextureVariantScope,
        sceneModelTextureVariantContextForRenderer(null, sceneState._textureDeliveryProfile),
      );
      retireSceneModelTextureVariantScopes(sceneState);
      void sceneDisposeOffscreenWorker(); // no handle exists to stop it later
      if (mount.__gosxScene3DOwner === sceneMountOwner) delete mount.__gosxScene3DOwner;
      return {};
    }
    mount.appendChild(canvas);
    sceneShowSplatPoster(mount, sceneState.splats);
    scenePublishWaterShaderSourcesToMount(mount, canvas, mountedWaterShaderSources);
    setAttrValue(mount, sceneAttr("water-frame-seq"),
      Array.isArray(sceneState.waterSystems) && sceneState.waterSystems.length ? "0" : "");
    setAttrValue(mount, sceneAttr("water-simulation-seq"),
      Array.isArray(sceneState.waterSystems) && sceneState.waterSystems.length ? "0" : "");

    const labelLayer = document.createElement("div");
    labelLayer.setAttribute(sceneAttr("label-layer"), "true");
    labelLayer.setAttribute("aria-hidden", "true");
    labelLayer.style.pointerEvents = "none";
    mount.appendChild(labelLayer);
    if (authoredFallback.element) mount.appendChild(authoredFallback.element);
    const sceneFocusProxies = setupSceneNodeFocusProxies(mount);
    const statsOverlay = createSceneStatsOverlay(mount, sceneBool(props.stats, false));
    let inspectorOverlay: any = null;

    const sentinelLayer = document.createElement("div");
    sentinelLayer.setAttribute("data-gosx-scene-node-layer", "true");
    sentinelLayer.setAttribute("aria-hidden", "true");
    sentinelLayer.style.position = "absolute";
    sentinelLayer.style.inset = "0";
    sentinelLayer.style.width = "0";
    sentinelLayer.style.height = "0";
    sentinelLayer.style.overflow = "visible";
    sentinelLayer.style.pointerEvents = "none";

    const sceneNodeSentinels = new Map();
    mount.__gosxScene3DSentinels = sceneNodeSentinels;
    publishSceneWaterStateSnapshot(ctx.mount, sceneState);
    mount.__gosxScene3DCSSDynamic = false;
    mount.__gosxScene3DCSSRevision = 1;
    mount.__gosxScene3DCSSAnimationUntil = 0;
    applyScenePostFXState(mount, sceneState);

    let viewport = applySceneViewport(mount, canvas, labelLayer, sceneViewportFromMount(mount, props, viewportBase, canvas, capability, adaptiveQuality), viewportBase);
    if (sceneWorkerRoute.ownsCanvas) sceneWorkerRoute.sendResize?.(viewport.cssWidth, viewport.cssHeight, viewport.devicePixelRatio);
    scenePrimeAdaptiveQuality(adaptiveQuality, viewport, mount, sceneState);

    let initialRenderer = null;
    if (sceneWorkerRoute.ownsCanvas) {
      initialRenderer = { renderer: sceneOffscreenRendererStandIn(sceneWorkerRoute), fallbackReason: "" } as any;
    } else try {
      initialRenderer = createSceneRenderer(canvas, props, capability);
    } catch (error) {
      discardSceneInitialWebGLRenderer(initialShaderPreparation);
      console.warn("[gosx] Scene3D init failed:", (error as Error)?.message || error);
    }
    if (!initialRenderer || !initialRenderer.renderer || initialRenderer.renderer.type !== "webgl-pbr") {
      discardSceneInitialWebGLRenderer(initialShaderPreparation);
    }
    if (!initialRenderer || !initialRenderer.renderer) {
      await sceneDisposeOffscreenWorker();
      // Fence model hydration before returning the unsupported handle so a late
      // asset can only finish as stale and release its staged resources.
      invalidateSceneModelHydration(sceneState);
      settleSceneModelTextureVariantScope(
        sceneState._modelTextureVariantScope,
        sceneModelTextureVariantContextForRenderer(null, sceneState._textureDeliveryProfile)
      );
      publishSceneModelTextureVariantContext(mount, sceneState._modelTextureVariantScope);
      console.warn("[gosx] Scene3D no renderer");
      const unsupportedReason = initialRenderer && (initialRenderer as any).unsupportedReason
        ? (initialRenderer as any).unsupportedReason
        : (sceneRequiresWebGL(props) ? "webgl-required" : "renderer-unavailable");
      applySceneRendererState(mount, { kind: "unsupported" }, unsupportedReason, []);
      publishSceneWaterRendererState(mount, sceneState, null, unsupportedReason);
      publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
      setAttrValue(mount, readyAttr, "false");
      if (canvas.parentNode === mount) {
        mount.removeChild(canvas);
      }
      if (labelLayer.parentNode === mount) {
        mount.removeChild(labelLayer);
      }
      disposeSceneNodeFocusProxies(sceneFocusProxies);
      if (statsOverlay) {
        statsOverlay.dispose();
      }
      if (sentinelLayer.parentNode) {
        sentinelLayer.parentNode.removeChild(sentinelLayer);
      }
      delete mount.__gosxScene3DSentinels;
      delete mount.__gosxScene3DTextureVariantContext;
      delete mount.__gosxScene3DCSSDynamic;
      delete mount.__gosxScene3DCSSRevision;
      delete mount.__gosxScene3DCSSAnimationUntil;
      if (authoredFallback.element) authoredFallback.show();
      else showSceneRequiredRendererMessage(mount, props, unsupportedReason);
      return {
        dispose() {
          (window as any).__gosx_scene3d_splat_api?.dispose?.(mount?.id || canvas?.id || "");
          if (mount.__gosxScene3DOwner !== sceneMountOwner) return;
          const unsupported = mount.querySelector("[" + sceneAttr("unsupported") + "]");
          if (unsupported && unsupported.parentNode === mount) {
            mount.removeChild(unsupported);
          }
          authoredFallback?.restore();
          delete mount.__gosxScene3DOwner;
        },
      };
    }
    if (!sentinelLayer.parentNode) {
      canvas.appendChild(sentinelLayer);
    }
    let renderer = initialRenderer.renderer;
    const softwareFrames = sceneSoftwareFrameBackpressure();
    if (sceneWorkerRoute.ownsCanvas) {
      sceneWorkerRoute.onFailure = async (): Promise<void> => {
        if (!sceneWorkerRoute.ownsCanvas || disposed) return;
        const reason = sceneWorkerRoute.fallbackReason || "offscreen-worker-error";
        await loadSceneMainBackends();
        if (!sceneWorkerRoute.ownsCanvas || disposed) return;
        const replacementCanvas = prepareSceneReplacementCanvas();
        const fallback = createSceneRenderer(replacementCanvas, props, capability);
        if (!commitSceneCanvasReplacement(replacementCanvas, reason)) return;
        sceneWorkerRoute.ownsCanvas = false;
        if (fallback?.renderer) swapRenderer(fallback.renderer, reason);
        else rendererFallback.run(reason);
        void sceneDisposeOffscreenWorker();
        setAttrValue(mount, sceneAttr("offscreen"), "");
        setAttrValue(mount, sceneAttr("offscreen-fallback"), reason);
        scheduleRender("offscreen-worker-fallback");
      };
      // Readiness comes from what the worker reports for a frame.
      sceneWorkerRoute.onResult = (result: any, frame: any): void => {
        if (disposed) return;
        sceneWorkerRoute.programs = result.programs;
        for (const id of result.drawn || []) frame.meta.frameRequest?.record(id);
        if (sceneWorkerWarmupSettle(frame.meta, result.outcome)) scheduleRender("shader-warmup");
        if (!finishSceneSubmission(result.outcome, frame.meta)) return;
        const local = sceneResourceReadings(null, sceneState);
        sceneReadinessRecord(frameOwner, sceneFrameNowMS(), { pending: local.pending + (result.pending || 0), failed: local.failed + (result.failed || 0), refinements: result.refinements || 0 },
          (detail: any) => sceneReadinessAnnounce(mount, detail), (detail: any) => sceneReadinessAnnounce(mount, detail, true));
        publishMetrics();
        publishReady();
        publishRevealed(frame.bundle);
        notifySceneProgressiveModelRenderCommitted(sceneState);
      };
      if (sceneWorkerRoute.failed) void sceneWorkerRoute.onFailure();
    }
    let textureProfileApplyGeneration = 0;
    sceneState._crowdRenderer = renderer;
    sceneReleaseCrowdWaiters(sceneState, true);
    settleSceneModelTextureVariantScope(
      sceneState._modelTextureVariantScope,
      sceneModelTextureVariantContextForRenderer(renderer, sceneState._textureDeliveryProfile)
    );
    rememberSceneModelTextureVariantScope(sceneState, sceneState._modelTextureVariantScope);
    publishSceneModelTextureVariantContext(mount, sceneState._modelTextureVariantScope);
    applySceneRendererState(mount, renderer, initialRenderer.fallbackReason || "", (initialRenderer as any).degraded || []);
    publishSceneWaterRendererState(mount, sceneState, renderer, "");
    publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
    let latestBundle: any = null;
    let lastSceneRenderNowMS: any = null;
    let rendererLifecycleActive: any = null;
    let rendererLifecyclePaused: any = null;

    function notifySceneRendererLifecycle(reason: any, force: any, disposing: any, trim?: boolean) {
      const active = !disposing && sceneCanRender();
      const paused = sceneWaterSystemsPaused(sceneState);
      if (!force && !trim && rendererLifecycleActive === active && rendererLifecyclePaused === paused) return;
      if (active && !paused && (rendererLifecycleActive !== true || rendererLifecyclePaused === true)) {
        adaptiveQuality.resumePending = true;
        adaptiveQuality.lastRAFNowMS = null;
      }
      rendererLifecycleActive = active;
      rendererLifecyclePaused = paused;
      if (!active || paused || disposing) lastSceneRenderNowMS = null;
      if (renderer && typeof renderer.setLifecycle === "function") {
        renderer.setLifecycle({
          nowMS: sceneFrameNowMS(),
          active: active,
          paused: paused,
          disposed: Boolean(disposing),
          reason: reason || "lifecycle",
          trim: Boolean(trim),
        });
      }
    }

    let lastMountCommandRevision = 0;
    let pendingFrameRequest: ReturnType<typeof sceneCreateFrameRequest> = null;
    let submittedFrameSerial = 0;
    function finishSceneSubmission(outcome: unknown, meta: ReturnType<typeof createSceneRenderFrameMeta>) {
      if (disposed || meta.frameRenderer !== renderer ||
          meta.commandRevision !== lastMountCommandRevision ||
          meta.hydrationGeneration !== sceneState._modelHydrationGeneration) return false;
      // An initialized empty renderer is mounted even when its model failed
      // to load. It has no submitted visuals and cannot admit readiness.
      if (outcome === "empty") publishMounted();
      if (outcome !== "submitted") return false;
      if (capability.softwareWebGL && renderer.kind === "webgl" && !sceneWorkerRoute.ownsCanvas) {
        softwareFrames.submit(sceneFrameNowMS());
      }
      submittedFrameSerial++;
      clockSubmission.submitted = meta.clockRevision;
      const request = meta?.frameRequest;
      if (request && pendingFrameRequest === request &&
          sceneFrameRequestSubmitted(request, sceneState, lastMountCommandRevision, outcome)) {
        pendingFrameRequest = null;
        mount.dispatchEvent(new CustomEvent("gosx:scene3d:frame-submitted", { bubbles: true, detail: {
          requestID: request.id, revision: request.revision, commandRevision: request.commandRevision,
          hydrationGeneration: request.generation, frameSerial: submittedFrameSerial,
          renderer: renderer.kind, modelIDs: request.modelIDs, objectIDs: Array.from(request.expected),
        } }));
      }
      return true;
    }
    function cancelSceneFrameRequest(event: CustomEvent<{ id?: string }>) {
      const id = event && event.detail && event.detail.id;
      if (event.target === mount && id && pendingFrameRequest && pendingFrameRequest.id === id) pendingFrameRequest = null;
    }
    function createSceneRenderFrameMeta(now: any) {
      const nowMS = sceneFrameNowMS(now);
      const active = sceneCanRender();
      const displayDeltaMS = active && lastSceneRenderNowMS != null && nowMS >= lastSceneRenderNowMS
        ? nowMS - lastSceneRenderNowMS
        : 0;
      lastSceneRenderNowMS = active ? nowMS : null;
      const qualityEnabled = Boolean(adaptiveQuality.enabled);
      const qualityProfile = qualityEnabled && adaptiveQuality.activeProfile
        ? adaptiveQuality.activeProfile
        : null;
      const views = frameDriver.views();
      return {
        ...(views ? { views } : null),
        frameRenderer: renderer, commandRevision: lastMountCommandRevision,
        proceduralGeometry: props.proceduralGeometry,
        hydrationGeneration: sceneState._modelHydrationGeneration,
        frameRequest: pendingFrameRequest ? scenePrepareFrameRequest(pendingFrameRequest, sceneState, lastMountCommandRevision) : null,
        nowMS: nowMS,
        // Declarative scene seconds; telemetry retains the separate wall clock.
        sceneTime: clockSeconds,
        inspectBuffer: inspectorOverlay?.inspectBuffer,
        oceanTier: sceneLowHardware() ? "low" : "high", warmup: sceneShaderWarmupFrame(mount, props, renderer), textAtlases: sceneRegisterTextAtlases(props, mount),
        clockRevision: clockSubmission.requested,
        displayDeltaMS: displayDeltaMS,
        active: active, qualityOptions: sceneState.webglQualityOptions,
        qualityEnabled: qualityEnabled,
        qualityTier: adaptiveQuality.tier || "fixed",
        qualityRevision: Math.max(0, Math.floor(sceneNumber(adaptiveQuality.qualityRevision, 0))),
        postFXSuppressed: Boolean(adaptiveQuality.postFXSuppressed),
        qualityProfile: qualityProfile,
        detailEnabled: sceneDetailQualityEnabled(adaptiveQuality),
        atmosphereTier: sceneAtmosphereTier(adaptiveQuality, capability.tier),
        qualityRequestedTier: adaptiveQuality.requestedTier,
        qualityActiveTier: adaptiveQuality.activeTier,
        performanceMeasurement: adaptiveQuality.lastMeasurement,
      };
    }

    notifySceneRendererLifecycle("initial", true, false);
    const overlay = sceneMountOverlay(labelLayer, scheduleRender);
    const releaseTextureLoadListener = typeof onSceneTextureLoaded === "function"
      ? onSceneTextureLoaded(function(src: any, loaded: any) {
        overlay.settleUpload(src, loaded);
        scheduleRender(loaded === false ? "texture-failed" : "texture-loaded");
      })
      : null;
    let labelRefreshHandle: any = null;

    function syncSceneNodeSentinels(bundle: any) {
      sceneSyncNodeSentinelLayer(sentinelLayer, sceneNodeSentinels, bundle);
    }

    function renderSceneLayers(bundle: any = latestBundle) {
      if (bundle?.splats) (window as any).__gosx_scene3d_splat_api?.syncMount?.(mount, canvas, renderer, bundle, () => scheduleRender("splat-ready"));
      syncSceneNodeFocusProxies.call(null, sceneFocusProxies, bundle, sceneState);
      overlay.render(bundle, viewport.cssWidth, viewport.cssHeight);
    }

    const releaseTextLayoutListener = onTextLayoutInvalidated(function() {
      if (disposed || !latestBundle || !sceneCanRender()) {
        return;
      }
      if (labelRefreshHandle != null) {
        return;
      }
      labelRefreshHandle = engineFrame(function() {
        labelRefreshHandle = null;
        if (disposed || !latestBundle) {
          return;
        }
        renderSceneLayers();
      });
    });

    let frameHandle = 0;
    let renderHandle: any = null;
    let initHandle: any = null;
    const motionScheduler = window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler; const sceneFrameRegistration = motionScheduler && typeof motionScheduler.registerScene === "function" ? motionScheduler.registerScene(runSceneFrame) : null;
    let detachMotionScene = function() {};
    let initPending = true;
    let initReason = "";
    let readySent = false;
    let mountedSent = false;
    let revealSent = false;
    let disposed = false;
    if (typeof mount.addEventListener === "function") {
      mount.addEventListener("gosx:scene3d:program-ready", onSceneProgramsReady);
    }

    let lastRenderReason = "";
    let lastRenderLoopReason = "initializing";
    // Do not voluntarily lose WebGL while the page is hidden/offscreen.
    // A canvas that has owned WebGL generally cannot switch to a 2D context,
    // so forced loss leaves no useful fallback and some browsers restore late.
    let idleContextTimer: any = null;
    const graphicsRecovery = createSceneGraphicsRecovery();
    const sceneHost: SceneMountHost = {
      mount, props, sceneState, scheduleRender,
      canvas: () => canvas,
      viewport: () => viewport,
      bundle: () => latestBundle,
      disposed: () => disposed,
      emit: (name, detail) => ctx.emit(name, detail),
    };
    const rendererHost: SceneRendererHost = {
      ...sceneHost, capability,
      renderer: () => renderer,
      newCanvas: prepareSceneReplacementCanvas,
      useCanvas: commitSceneCanvasReplacement,
      swap: swapRenderer,
      redraw(reason) {
        renderLatestSceneBundle(reason);
        scheduleRenderWithViewport(reason);
      },
    };
    const renderReport = createSceneRenderReport(rendererHost);
    const rendererFallback = createSceneRendererFallback(rendererHost, authoredFallback, (reason) => rendererRecovery.publish(reason, 0));
    const rendererRecovery = createSceneRendererRecovery(rendererHost, rendererFallback, graphicsRecovery, {
      external: () => frameDriver.active() || sceneWorkerRoute.ownsCanvas,
      canRender: sceneCanRender,
      wants: () => sceneAnimationState().wants,
      stop() {
        cancelFrame();
        cancelScheduledRender();
        viewportDirty = true;
      },
    });

    function sceneRenderLoopSnapshot(reason: any) {
      const animation = sceneAnimationState();
      let active = frameHandle !== 0 || renderHandle != null;
      let loopReason = reason || lastRenderLoopReason || animation.reason || "unknown";
      if (frameDriver.active()) {
        active = true;
        loopReason = "frame-driver";
      } else if (!sceneCanRender()) {
        active = false;
        loopReason = lifecycle.pageVisible ? "offscreen" : "page-hidden";
      } else if (renderHandle != null) {
        loopReason = lastRenderReason || loopReason || "scheduled-render";
      } else if (frameHandle !== 0) {
        loopReason = animation.reason || loopReason || "animation";
      } else if (!animation.wants) {
        loopReason = animation.reason || "static";
      }
      return {
        active,
        wantsAnimation: animation.wants,
        reason: loopReason,
        scheduled: renderHandle != null,
        animationFrame: frameHandle !== 0,
      };
    }

    function applySceneRenderLoopState(reason: any) {
      const state = sceneRenderLoopSnapshot(reason);
      lastRenderLoopReason = state.reason || "";
      setAttrValue(mount, sceneAttr("render-loop"), state.active ? "active" : "stopped");
      setAttrValue(mount, sceneAttr("render-loop-reason"), state.reason || "");
      setAttrValue(mount, sceneAttr("render-loop-wants-animation"), state.wantsAnimation ? "true" : "false");
      return state;
    }

    function scheduleIdleContextRelease() {
      clearIdleContextRelease();
      if (disposed || !renderer || typeof renderer.setLifecycle !== "function") return;
      const t: any = setTimeout(function() { idleContextTimer = null; if (!disposed && (!sceneCanRender() || animationPaused)) notifySceneRendererLifecycle("idle-trim", false, false, true); }, 8000);
      if (t && typeof t.unref === "function") t.unref();
      idleContextTimer = t;
    }

    function clearIdleContextRelease() {
      if (idleContextTimer != null) {
        clearTimeout(idleContextTimer);
        idleContextTimer = null;
      }
    }

    // Viewport-dirty flag: when false, renderFrame skips the per-frame
    // sceneViewportFromMount + applySceneViewport calls and reuses the
    // cached `viewport` object. Both helpers are layout-flushing — they
    // call mount/canvas.getBoundingClientRect(), forcing the browser to
    // recompute layout synchronously. Doing that every frame burns 1-3 ms
    // on a busy page where no DOM has actually changed. The dirty flag
    // is set to true on:
    //   - initial mount (first frame must measure)
    //   - ResizeObserver fire (canvas or mount size changed)
    //   - window resize fallback
    //   - environment / capability change (DPR update)
    //   - lifecycle / motion observer refresh (safer to re-measure)
    //   - visibility transitions
    // Scroll events do NOT mark the viewport dirty — scrolling doesn't
    // change a fixed-positioned canvas's rect, and non-fixed scenes
    // also don't care about scroll-time position unless the consumer
    // explicitly schedules a refresh.
    let viewportDirty = true;
    let lastAnimationFrameAt = 0;
    let animationIntervalMS = 0;

    // Adaptive frame pacing ("vsync-divisor", opt-in via props.framePacing;
    // see mount-frame-pacing.ts). framePacingEnabled is resolved once at mount
    // time from the authored prop and never changes for this mount's lifetime,
    // so a scene that never sets the prop pays one string comparison and then
    // never touches any of the rest -- scheduleNextAnimationFrame's default
    // frame-cap gate below handles the clock phase.
    const framePacingMode = typeof (props && props.framePacing) === "string" ? props.framePacing.trim() : "";
    const framePacingEnabled = framePacingMode === "vsync-divisor";
    const framePacing = createSceneFramePacing(mount, framePacingMode);

    let sceneActiveInputUntil = 0;
    function sceneAnimationFrameIntervalMS(reason: string) {
      return sceneFrameIntervalMS(props, sceneState, reason, sceneActiveInputUntil);
    }

    // Guarded animation-chain scheduler. Eager refreshes may still render
    // promptly; the continuous chain stays single-owner and honors maxFrameRate.
    function scheduleNextAnimationFrame() {
      if (disposed || frameDriver.active()) return;
      if (rendererFallback.state()) { cancelFrame(); return; }
      const animation = sceneAnimationState();
      if (!animation.wants || !sceneCanRender()) { if (sceneFrameRegistration) sceneFrameRegistration.setActive(false); if (frameHandle === -1) frameHandle = 0; applySceneRenderLoopState(animation.reason); if (renderHandle == null && !animation.wants && sceneCanRender() && sceneFrameBehind(sceneState, adaptiveQuality, latestBundle)) scheduleRender("temporal-settle"); return; }
      if (frameHandle !== 0) return;
      if (sceneFrameRegistration) { frameHandle = -1; sceneFrameRegistration.setActive(true); applySceneRenderLoopState(animation.reason); return; }
      frameHandle = engineFrame(runSceneFrame);
      applySceneRenderLoopState(animation.reason);
    }

    function runSceneFrame() { return sceneRunFrameGuard(runSceneFrameInner, arguments, function() { return frameHandle === -1; }, function() { frameHandle = 0; }); }
    function runSceneFrameInner() {
        const now = motionScheduler && typeof motionScheduler.now === "function" ? motionScheduler.now() : arguments[0];
        sceneObserveAdaptiveQualityRAF(adaptiveQuality, now);
        if (frameHandle !== -1) frameHandle = 0;
        const scheduledRender = renderHandle === -1;
        if (scheduledRender) renderHandle = null;
        if (disposed || frameDriver.active()) return;
        const animation = sceneAnimationState();
        if (initPending || (!animation.wants && !scheduledRender) || !sceneCanRender()) { if (sceneFrameRegistration) sceneFrameRegistration.setActive(false); if (frameHandle === -1) frameHandle = 0; applySceneRenderLoopState(animation.reason); return; }
        const passiveScheduled = scheduledRender && animation.wants && (lastRenderReason === "hub-event" || lastRenderReason === "hub-motion" || lastRenderReason === "css" ||
          // A pose submitted inside the frame hook commits asynchronously.
          // Let the next capped tick draw it, without forcing an extra draw.
          (lastRenderReason === "pose-frame" && frameOwner.hook && sceneAnimationFrameIntervalMS(animation.reason) > 0));
        if (scheduledRender && !passiveScheduled) { if (typeof now === "number") lastAnimationFrameAt = now; renderFrame(now, lastRenderReason || "refresh"); return; }
        if (sceneWebGPUInFlightBusy(renderer)) { scheduleNextAnimationFrame(); return; }
        if (animation.wants && framePacingEnabled) {
          var rawTickDeltaMS = lastAnimationFrameAt > 0 && typeof now === "number" ? Math.max(0, now - lastAnimationFrameAt) : 0;
          if (typeof now === "number") {
            lastAnimationFrameAt = now;
          }
          if (!framePacing.tick(rawTickDeltaMS, sceneAnimationFrameIntervalMS(""))) {
            scheduleNextAnimationFrame();
            return;
          }
          var framePacingRenderStartMS = sceneFrameNowMS();
          renderFrame(now, "frame-pacing");
          framePacing.rendered(Math.max(0, sceneFrameNowMS() - framePacingRenderStartMS));
          return;
        }
        if (animation.wants) {
          var interval = sceneAnimationFrameIntervalMS(animation.reason);
          // Keep the fractional display tick after a capped frame. Resetting
          // the clock to `now` turns a 60 FPS cap on a 100 Hz display into 50 FPS.
          // A changed cap starts a new phase; it must not inherit old time debt.
          var gate = sceneAnimationFrameGate(now, lastAnimationFrameAt, interval, animationIntervalMS, Boolean(frameOwner.hook));
          animationIntervalMS = interval;
          if (!gate.shouldRender) {
            scheduleNextAnimationFrame();
            return;
          }
          if (typeof now === "number") {
            lastAnimationFrameAt = gate.atMS;
          }
          renderFrame(now, undefined);
          return;
        }
        renderFrame(now, lastRenderReason || "refresh");
    }
	    function swapRenderer(nextRenderer: any, fallbackReason: any) {
	      if (!nextRenderer) {
	        return false;
	      }
      frameDriver.rendererChanged(); // its layer belongs to the old context
      const previous = renderer;
      pendingFrameRequest = null;
      softwareFrames.reset();
      renderer = nextRenderer;
      sceneState._crowdRenderer = renderer;
      sceneReadinessReset(frameOwner, sceneFrameNowMS()); // another renderer starts the count again
      const variantScopeChange = replaceSceneModelTextureVariantScope(sceneState, renderer);
      publishSceneModelTextureVariantContext(mount, variantScopeChange.scope);
      applySceneRendererState(mount, renderer, renderer.kind === "webgpu" ? "" : fallbackReason, []);
      authoredFallback?.hide(); canvas.hidden = false;
      publishSceneWaterRendererState(mount, sceneState, renderer, "");
      notifySceneRendererLifecycle(fallbackReason || "renderer-swap", true, false);
      rendererRecovery.swapped();
      sceneGraphicsRecoverySwap(mount, adaptiveQuality, graphicsRecovery, nextRenderer.kind, fallbackReason || "");
      if (previous && previous !== renderer && typeof previous.dispose === "function") {
        previous.dispose();
      }
      renderReport.swapped(fallbackReason || "");
      gosxSceneEmit("info", "renderer-swap", {
        from: previous?.kind || "",
        to: nextRenderer.kind || "",
        reason: fallbackReason || "",
		      });
      if (variantScopeChange.changed && sceneHydrationModels(sceneState, null).length > 0) {
        const variantHydration = sceneRehydrateModelsAfterCommand(sceneState);
        if (variantHydration && typeof variantHydration.then === "function") {
          variantHydration.then(function(result: any) {
            if (!disposed && result && result.committed) {
              scheduleRender("renderer-texture-variants");
            }
          }, function(error: any) {
            gosxSceneEmit("warn", "model-variant-rehydrate-failed", {
              backend: variantScopeChange.scope && variantScopeChange.scope.context
                ? variantScopeChange.scope.context.backend
                : "",
              error: error && error.message ? String(error.message) : String(error || ""),
            });
          });
        }
      }
		      return true;
	    }

	    function detachSceneCanvasContextListeners(target: any) {
	      if (!target || typeof target.removeEventListener !== "function") {
	        return;
	      }
	      target.removeEventListener("webglcontextlost", onWebGLContextLost);
	      target.removeEventListener("webglcontextrestored", onWebGLContextRestored);
	      target.removeEventListener("gosx:scene3d:resource-ready", onSceneResourceReady);
	    }

	    function attachSceneCanvasContextListeners(target: any) {
	      if (!target || typeof target.addEventListener !== "function") {
	        return;
	      }
	      target.addEventListener("webglcontextlost", onWebGLContextLost);
	      target.addEventListener("webglcontextrestored", onWebGLContextRestored);
	      target.addEventListener("gosx:scene3d:resource-ready", onSceneResourceReady);
	    }

	    function onSceneResourceReady(event?: any) {
	      if (!disposed) {
	        scheduleRender(event?.detail === "converging" ? "temporal-settle" : "resource-ready");
	      }
	    }

	    function prepareSceneReplacementCanvas() {
	      const nextCanvas = createSceneMountCanvas();
	      nextCanvas.width = canvas && canvas.width ? canvas.width : viewportBase.baseWidth;
	      nextCanvas.height = canvas && canvas.height ? canvas.height : viewportBase.baseHeight;
	      nextCanvas.setAttribute("width", String(nextCanvas.width));
	      nextCanvas.setAttribute("height", String(nextCanvas.height));
	      if (canvas && canvas.style) {
	        nextCanvas.style.width = canvas.style.width || "";
	        nextCanvas.style.height = canvas.style.height || "";
	        nextCanvas.style.maxWidth = canvas.style.maxWidth || nextCanvas.style.maxWidth;
	        nextCanvas.style.borderRadius = canvas.style.borderRadius || nextCanvas.style.borderRadius;
	      }
	      return nextCanvas;
	    }

	    function commitSceneCanvasReplacement(nextCanvas: any, reason: any) {
	      if (!nextCanvas || nextCanvas === canvas || !mount) {
	        return false;
	      }
	      const previousCanvas = canvas;
	      detachSceneCanvasContextListeners(previousCanvas);
	      if (sentinelLayer && sentinelLayer.parentNode === previousCanvas) {
	        nextCanvas.appendChild(sentinelLayer);
	      }
	      if (previousCanvas && previousCanvas.parentNode === mount) {
	        mount.insertBefore(nextCanvas, previousCanvas);
	        mount.removeChild(previousCanvas);
	      } else if (labelLayer && labelLayer.parentNode === mount) {
	        mount.insertBefore(nextCanvas, labelLayer);
	      } else {
	        mount.appendChild(nextCanvas);
	      }
	      canvas = nextCanvas;
	      attachSceneCanvasContextListeners(canvas);
	      viewportDirty = true;
	      domRegionTracker.schedule();
	      renderSceneLayers(); interactions.reinstall(reason || "canvas-replaced");
	      gosxSceneEmit("info", "renderer-canvas-replaced", { reason: reason || "" });
	      return true;
	    }

    function ensureRendererCanCoverBundle(bundle: any) {
      if (!renderer || !bundle) {
        return true;
      }
      if (rendererFallback.state()) return false;
      const failureReason = typeof renderer.getFailureReason === "function" ? renderer.getFailureReason() : "";
      if (failureReason) {
        if (renderer.isWaterForced) {
          sceneRequiredShaderFailure = failureReason;
          cancelFrame(); cancelScheduledRender();
          publishSceneWaterRendererState(mount, sceneState, null, failureReason);
          applySceneRendererState(mount, { kind: "unsupported" }, failureReason, []);
          rendererFallback.end(failureReason);
          return false;
        }
        if (rendererFallback.run(failureReason)) scheduleRenderWithViewport(failureReason);
        else if (renderer.kind === "webgpu" && rendererFallback.state() !== "loading") rendererFallback.end(failureReason);
        return false;
      }
      let feature = "";
      if (typeof renderer.supportsBundle === "function" && renderer.supportsBundle(bundle) === false) {
        feature = "backend-declared";
      }
      if (!feature) {
        return true;
      }
      gosxSceneEmit("warn", "renderer-feature-gap", {
        rendererKind: renderer.kind || "",
        feature,
      });
      return rendererFallback.run("webgpu-feature-gap");
    }

    function renderLatestSceneBundle(reason: any) {
      if (frameDriver.active()) return false;
      if (disposed || !latestBundle || !renderer || typeof renderer.render !== "function" || !sceneCanRender()) {
        return false;
      }
      // A retained bundle is backend-specific. Never replay it after a
      // renderer/context/device swap onto a renderer that cannot consume local
      // geometry (or vice versa); the scheduled render below rebuilds the
      // bundle with the new renderer's capability.
      if (
        Boolean(latestBundle.retainedGeometryEnabled) !==
        Boolean(renderer.supportsRetainedGeometry === true)
      ) {
        scheduleRenderWithViewport(reason || "retained-geometry-capability-change");
        return false;
      }
      if (!ensureRendererCanCoverBundle(latestBundle)) {
        return false;
      }
      recordScenePerfCounter("render:" + (reason || "restore"));
      syncSceneNodeSentinels(latestBundle);
      const frameMeta = createSceneRenderFrameMeta(null);
      if (!readySent) renderer.prepareFirstFrame?.(latestBundle, viewport, frameMeta); // compile pipelines before the first submit
      const frameOutcome = sceneRenderWithTiming(renderer, latestBundle, viewport, frameMeta, renderTiming);
      finishSceneSubmission(frameOutcome, frameMeta);
      recordSceneWaterFrame(mount, latestBundle, frameMeta.sceneTime, frameOutcome);
      renderReport.warmup(reason, latestBundle);
      renderReport.empty(latestBundle);
      renderSceneLayers();
      return true;
    }

    function restoreSceneWebGLRenderer(reason: any) {
      const webglPreference = sceneCapabilityWebGLPreference(props, capability);
      if (!(webglPreference === "prefer" || webglPreference === "force")
          || !sceneBackendCapsAllowsKind(sceneBackendCapsOf(props), "webgl")) {
        return false;
      }
      const restoredRenderer = createSceneRenderer(canvas, props, capability);
      const webglRenderer = restoredRenderer?.renderer;
      if (!webglRenderer || webglRenderer.kind !== "webgl") {
        if (webglRenderer && typeof webglRenderer.dispose === "function") {
          webglRenderer.dispose();
        }
        return false;
      }
      if (!swapRenderer(webglRenderer, reason || restoredRenderer.fallbackReason || "")) {
        return false;
      }
      renderLatestSceneBundle(reason || "webgl-restore");
      return true;
    }

    // Renderer stub used between context-lost and context-restored. Any
    // scheduleRender / rAF callbacks queued before the loss keep calling
    // `renderer.render(...)` — if that still points at the old WebGL
    // renderer, its cached program/buffer handles become stale the instant
    // the browser restores the context (same `gl` object, but all resources
    // invalidated), and every call raises GL_INVALID_OPERATION (1282),
    // silently blacking the canvas. Swapping in this stub before the fallback
    // runs means those queued callbacks harmlessly no-op instead.
    const sceneRendererLostStub = {
      kind: "lost",
      render: function () { return "pending"; },
      dispose: function () {},
    };

    function onWebGLContextLost(event: any) {
      if (!renderer || renderer.kind !== "webgl") {
        return;
      }
      if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      gosxSceneEmit("warn", "webgl-context-lost", {
        voluntary: false,
      });
      sceneDispatchGraphicsReset(mount, graphicsRecovery, "lost", "webgl", "webgl-context-lost");
      // Dispose the live WebGL renderer immediately so its closures release
      // every handle (programs, FBOs, cascade textures, IBL cubemaps,
      // post-fx pipeline) before the browser can re-attach a fresh context
      // to the same canvas. Bypass swapRenderer/rendererFallback.run's
      // telemetry so we don't emit a spurious renderer-swap to the stub.
      try {
        if (typeof renderer.dispose === "function") {
          renderer.dispose();
        }
      } catch (_err) {
        /* dispose errors on a lost context are expected */
      }
      renderer = sceneRendererLostStub;
      sceneState._crowdRenderer = renderer;
      frameDriver.rendererChanged();
      applySceneRendererState(mount, renderer, "webgl-context-lost", []);
      const swapped = rendererFallback.run("webgl-context-lost");
      scheduleRender("webgl-context-lost");
      if (!swapped) {
        const variantScopeChange = replaceSceneModelTextureVariantScope(sceneState, sceneRendererLostStub);
        publishSceneModelTextureVariantContext(mount, variantScopeChange.scope);
        gosxSceneEmit("warn", "webgl-context-lost-no-fallback", {});
      }
    }

    function onWebGLContextRestored() {
      const swapped = restoreSceneWebGLRenderer("");
      gosxSceneEmit(swapped ? "info" : "warn", "webgl-context-restored", {
        swapped: swapped,
        voluntary: false,
        watchdogPending: false,
      });
      if (swapped) {
        viewportDirty = true;
        scheduleRender("webgl-context-restored");
      }
    }

	    attachSceneCanvasContextListeners(canvas);
    rendererRecovery.start();

    // A frame driver presents on its own surface: page visibility and the
    // mount's place in the viewport do not apply while it owns the frames.
    function sceneCanRender() {
      return frameDriver.active() || (lifecycle.pageVisible && lifecycle.inViewport);
    }

    // Frames from the two loops use different time bases.
    function resetSceneFrameClocks() {
      clockLastFrameMS = NaN;
      frameOwner.lastMS = NaN;
      lastSceneRenderNowMS = null;
      lastModelAnimationTimeSeconds = null;
      lastAnimationFrameAt = 0;
      animationIntervalMS = 0;
      adaptiveQuality.lastRAFNowMS = null;
      softwareFrames.reset();
    }
    detachMotionScene = attachSceneMotionBridge.call(null, mount, sceneState, scheduleRender);
    function cancelFrame() {
      if (frameHandle !== 0) { if (frameHandle === -1 && sceneFrameRegistration) sceneFrameRegistration.setActive(false); else cancelEngineFrame(frameHandle); frameHandle = 0; }
      applySceneRenderLoopState("");
    }

    function cancelScheduledRender() {
      if (renderHandle != null) { if (renderHandle === -1 && sceneFrameRegistration) sceneFrameRegistration.clearPending(); else cancelEngineFrame(renderHandle); renderHandle = null; }
      applySceneRenderLoopState("");
    }

    function recordScenePerfCounter(name: any) {
      if (!(typeof window !== "undefined" && window.__gosx_scene3d_perf === true)) return;
      const key = String(name || "unknown");
      const counters = mount.__gosxScene3DScheduleCounts || Object.create(null);
      counters[key] = (counters[key] || 0) + 1;
      mount.__gosxScene3DScheduleCounts = counters;
    }

    function scheduleRender(reason: any) {
      if (disposed || rendererFallback.state()) {
        return;
      }
      sceneFrameOwnerScheduled(frameOwner, reason);
      if (/^(controls|controls-inertia|controls-reset|controls-keyboard|controls-pan|controls-zoom|camera|signal-camera|scroll|gizmo-drag|vessel-helm|vessel-camera|vessel-look|vessel-reset|vessel-command)$/.test(reason || "")) sceneActiveInputUntil = sceneNowMilliseconds() + 180;
      // Each instance stream invalidates the retained bundle. Consecutive
      // writes for the same pending draw only change instance data, so the
      // loop attributes already describe it. Avoid rescanning every actor
      // for time-driven shaders and animation once per particle batch.
      const sameStream = reason === "instance-stream" && lastRenderReason === reason;
      lastRenderReason = reason || "refresh";
      recordScenePerfCounter("schedule:" + (reason || "refresh"));
      // A runtime program or a scene command can add a particle system or an
      // instanced mesh after the mount settled. Ask for the compute chunk
      // again here; ensureComputeFeatureLoaded caches, so a scene that already
      // has it, or never needs it, pays two array checks.
      requestSceneComputeFeatureIfNeeded(sceneState, scheduleRender, latestBundle?.materials);
      if (frameDriver.active()) return; // the driver's next frame draws it
      if (initPending) {
        initReason = lastRenderReason;
        applySceneRenderLoopState(lastRenderReason);
        return;
      }
      if (renderHandle != null) {
        recordScenePerfCounter("coalesced:" + (reason || "refresh"));
        if (!sameStream) applySceneRenderLoopState(lastRenderReason);
        return;
      }
      if (sceneFrameRegistration) { renderHandle = -1; sceneFrameRegistration.invalidate(); applySceneRenderLoopState(lastRenderReason); return; }
      // Defer the viewport read+write into the RAF callback. The old
      // code called sceneViewportFromMount / applySceneViewport
      // synchronously, which meant every scroll event forced two
      // layout flushes (one read pair before the write, one read pair
      // after, because applySceneViewport both mutates canvas size and
      // reads bounding rects for the label layer). Firefox coalesces
      // scroll events at 30Hz during active touch-scroll, so the
      // flushes stacked up and the browser had to reflow mid-scroll —
      // visible as jank and a frame of stale canvas content after the
      // scroll stopped. iOS Safari has the same symptom.
      //
      // Inside RAF the browser is already in a read phase (style+
      // layout has been resolved), so rect reads are cheap and the
      // subsequent canvas writes batch naturally into the following
      // compositor pass.
      renderHandle = engineFrame(function(now: any) {
        renderHandle = null;
        if (disposed) {
          return;
        }
        if (!sceneCanRender()) {
          cancelFrame();
          applySceneRenderLoopState("");
          return;
        }
        // Keep eager refreshes from overlapping an in-flight animation tick.
        cancelFrame();
        lastAnimationFrameAt = typeof now === "number" ? now : 0;
        renderFrame(typeof now === "number" ? now : 0, lastRenderReason || reason || "refresh");
      });
      applySceneRenderLoopState(lastRenderReason);
    }

    // Wraps scheduleRender so the caller can opt into marking the
    // viewport dirty. Used by the observers whose triggers imply a
    // physical viewport change (resize, visibility, capability /
    // environment, motion). Other scheduleRender callers (live
    // events, hub events, controls) don't need to force re-measurement
    // and should call scheduleRender directly.
    function scheduleRenderWithViewport(reason: any) {
      viewportDirty = true;
      scheduleRender(reason);
    }

    const domRegionTracker = sceneLazyDOMRegionTracker(ctx.mount, () => canvas, sceneState, scheduleRender, props);

    function markSceneCSSInvalidated(reason: any) {
      const revision = Number(mount && mount.__gosxScene3DCSSRevision);
      mount.__gosxScene3DCSSRevision = Number.isFinite(revision) ? revision + 1 : 1;
      const transitionWindow = Math.max(
        sceneCSSTransitionWindowMillis(mount),
        sceneCSSTransitionWindowMillis(document && document.documentElement)
      );
      if (transitionWindow > 0) {
        sceneCSSAnimationUntil = Date.now() + transitionWindow;
      }
      mount.__gosxScene3DCSSAnimationUntil = sceneCSSAnimationUntil;
      if (!animationPaused) scheduleRender(reason || "css");
    }

    const sceneCamera = createSceneMountCamera({
      ...sceneHost, motion,
      controller: mountedSceneController,
    });
    const {
      source: readSceneSourceCamera,
      current: currentMountedSceneCamera,
      orbit: currentMountedSceneOrbitState,
      publish: publishMountedSceneCamera,
      set: setMountedSceneCamera,
      move: applyMountedSceneCamera,
      stop: stopMountedSceneCamera,
    } = sceneCamera;
    const { apply: applyMountedSceneCommands, followModels: scheduleMountedProgressiveModelLifecycle } = createSceneCommands({
      ...sceneHost, adaptiveQuality,
      camera: sceneCamera,
      controller: mountedSceneController,
      canRender: sceneCanRender,
      // The page, the DOM regions and the renderer hear of the changed records.
      changed(reason) {
        applyScenePostFXState(mount, sceneState);
        domRegionTracker.configure(sceneState.postEffects);
        publishSceneWaterStateSnapshot(ctx.mount, sceneState);
        publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
        notifySceneRendererLifecycle(reason, false, false);
      },
    });
    const interactions = createSceneInteractions({
      ...sceneHost, overlay,
      focusProxies: sceneFocusProxies,
      sourceCamera: readSceneSourceCamera,
    });

	    // Page-owned simulation/engine programs use this mount-scoped event seam
	    // to apply typed Scene3D diffs. A monotonic revision rejects late async
	    // search results and replayed batches without exposing renderer internals.
	    function emitMountCommandsApplied(revision: any, commandCount: any) {
	      if (!mount || typeof mount.dispatchEvent !== "function") return;
	      const detail = { revision, commandCount };
	      const event = typeof CustomEvent === "function"
	        ? new CustomEvent("gosx:scene3d:commands-applied", { detail, bubbles: true })
	        : { type: "gosx:scene3d:commands-applied", detail };
	      mount.dispatchEvent(event);
	    }
	    function onMountCommands(event: any) {
	      const detail = event && event.detail && typeof event.detail === "object" ? event.detail : {};
	      const revision = Number(detail.revision);
	      const commands = Array.isArray(detail.commands) ? detail.commands : null;
	      if (!Number.isSafeInteger(revision) || revision <= 0 || revision <= lastMountCommandRevision || !commands) return;
	      lastMountCommandRevision = revision;
      const frameRequest = detail.frameRequest ? sceneCreateFrameRequest(detail.frameRequest, revision) : null;
      if (detail.frameRequest) pendingFrameRequest = frameRequest;
	      // applyMountedSceneCommands always returns a Promise, so the async
	      // dispatch below always applies; there is no synchronous fallback.
	      applyMountedSceneCommands(commands, "mount-commands").then(function() {
	        if (frameRequest && pendingFrameRequest === frameRequest && !disposed) {
          frameRequest.accepted = true;
          scheduleRender("frame-request");
        }
        emitMountCommandsApplied(revision, commands.length);
	      });
	    }
	    if (mount && typeof mount.addEventListener === "function") {
	      mount.addEventListener("gosx:scene3d:commands", onMountCommands);
      mount.addEventListener("gosx:scene3d:frame-cancel", cancelSceneFrameRequest);
	    }
    // ControlZoom handles its wheel, zoom keys, pinch and pan before the controls do and stops those events, so each announces itself with this event; any of them ends a move.
    if (mount && typeof mount.addEventListener === "function") mount.addEventListener("gosx:scene3d:navigation", stopMountedSceneCamera);
    // Per-mount memory of the last string this render loop itself wrote to
    // a given `data-gosx-scene3d-*` telemetry attribute. setAttrValue()
    // already skips the DOM write when the value is unchanged, but it still
    // pays for an element.getAttribute() read and a string compare on every
    // one of these calls, every frame, even while the scene is idle. Since
    // this closure is the sole writer of the attribute names it uses this
    // cache for, an in-memory compare is equivalent and cheaper. A remount
    // creates a fresh closure (and therefore a fresh, empty cache), so the
    // first publish after mount or remount always re-syncs the DOM.
    const lastPublishedFrameAttrs = Object.create(null);
    //
    function publishSceneFrameAttr(name: any, value: any) {
      if (lastPublishedFrameAttrs[name] === value) return;
      lastPublishedFrameAttrs[name] = value;
      setAttrValue(mount, name, value);
    }
    function mountedSceneController(): any { return interactions.controls().controller; }
    const renderTiming = { cpuSubmitMS: 0, frameIntervalMS: 0, submitAtMS: 0 };
    function buildSceneDebugSnapshot(mode: any) {
      const rendererKind = renderer?.kind || "";
      const rendererDiagnostics = renderer && typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
      const surfaceID = sceneDebugMountID(mount, ctx.id);
      const counts = sceneDebugBundleCounts(latestBundle, sceneState);
      const features = sceneDebugFeatureMatrix(latestBundle, sceneState, rendererKind);
      const snapshot: any = {
        schema: SCENE3D_DEBUG_SCHEMA,
        id: surfaceID,
        mountID: mount?.id ? String(mount.id) : "",
        engineID: String(ctx.id || ""),
        component: String(ctx.component || ""),
        renderer: rendererKind,
        frameTiming: sceneRendererFrameTiming(renderer, renderTiming),
        fallbackReason: sceneDebugAttr(mount, sceneAttr("renderer-fallback")),
        ready: sceneDebugAttr(mount, readyAttr) === "true",
        active: sceneDebugAttr(mount, sceneAttr("active")) !== "false",
        renderLoop: sceneRenderLoopSnapshot(""),
        controls: normalizeSceneControlsMode(props.controls),
        viewport: {
          cssWidth: sceneNumber(viewport && viewport.cssWidth, 0),
          cssHeight: sceneNumber(viewport && viewport.cssHeight, 0),
          devicePixelRatio: sceneNumber(viewport && viewport.devicePixelRatio, 1),
        },
        counts,
        features,
        diagnostics: sceneDebugDiagnostics(mount, rendererKind, rendererDiagnostics),
        lastPick: interactions.lastPick(),
      };
      if (mode !== "summary") {
        if (renderer?.getGPUPassTiming) snapshot.gpuPasses = sceneDebugClone(renderer.getGPUPassTiming(), 1);
        snapshot.camera = currentMountedSceneCamera();
        snapshot.gpuResources = sceneDebugGPUResources(mount, canvas, renderer, latestBundle, viewport, labelLayer, rendererDiagnostics);
        snapshot.webgpuStats = sceneDebugClone(mount && mount.__gosxScene3DWebGPUStats, 3);
        snapshot.waterShaderSources = { sceneState: [], bundle: [] };
        snapshot.rendererDiagnostics = sceneDebugClone(rendererDiagnostics, 3);
      }
      return snapshot;
    }
    const releaseSceneDebugSurface = sceneDebugRegisterSurface({
      id: sceneDebugMountID(mount, ctx.id),
      mountID: mount?.id ? String(mount.id) : "",
      engineID: String(ctx.id || ""),
      component: String(ctx.component || ""),
      mount: mount,
      snapshot: buildSceneDebugSnapshot,
      captureFrame() {
        const surfaceID = sceneDebugMountID(mount, ctx.id);
        if (!canvas || typeof canvas.toDataURL !== "function") {
          return { surfaceID, dataURL: null as any, reason: "capture-unavailable" };
        }
        return {
          surfaceID,
          mimeType: "image/png",
          dataURL: canvas.toDataURL("image/png"),
        };
      },
    });
    const inspectorEnabled = sceneBool(
      props.inspector,
      typeof window !== "undefined" && window.__gosx_scene3d_inspector === true,
    );
    inspectorOverlay = inspectorEnabled ? sceneMountInspector(mount, sceneState, () => buildSceneDebugSnapshot("full"),
      () => renderer, interactions.pickDetail, () => scheduleRender("inspector"),
      () => sceneFrameMeterStats(frameOwner, mount.__gosxScene3DRenderBackendTruth, mount.__gosxScene3DQualityState, viewport)) : null;
    const sceneLoadEnvironmentChunks = sceneEnvironmentChunkLoader(sceneState, mount, () => { if (!disposed) scheduleRender("lazy-chunks"); });
    const sceneDrawnEffects = () => inspectorOverlay ? inspectorOverlay.effects(sceneState.postEffects) : sceneState.postEffects, sceneAskForStillFrames = sceneStillFrames(sceneState, sceneDrawnEffects, () => !sceneAnimationState().wants, scheduleRender);
    const sceneLoadScreenFX = sceneScreenFXLoader(sceneState, () => renderer, () => {
      if (disposed) return;
      // Both use one context: disposing the old renderer later would cancel the new one's shader links.
      renderer.dispose(); renderer = sceneRendererLostStub;
      const made = createSceneWebGLResult(canvas, props, capability, "");
      if (made?.renderer ? swapRenderer(made.renderer, mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "") : rendererFallback.run("webgl-shader-failed")) scheduleRender("screen-fx");
    });

    function applySceneHubEvent(eventName: any, data: any, reason: any) {
      const cameraChanged = sceneApplyCameraLiveEvent(sceneState, data);
      if (cameraChanged) {
        stopMountedSceneCamera();
        applySceneControlsCamera(mountedSceneController(), sceneState.camera);
      }
      const modelChanged = sceneApplyModelLiveEvent(sceneState, eventName, data);
      const liveChanged = sceneApplyLiveEvent(sceneState, eventName, data, motion.reducedMotion, sceneNowMilliseconds());
      if (liveChanged) sceneLoadEnvironmentChunks();
      if ((cameraChanged || modelChanged || liveChanged) && !animationPaused) {
        scheduleRender(reason || "hub-event");
      }
    }
    const applySceneAudioCue = createSceneAudioCues();
    const releaseSceneHubEvents = observeSceneHubEvents(() => disposed, applySceneAudioCue, applySceneHubEvent);
    // Input signals: a value that is there before the mount does not count.
    const releaseInputSignals = [
      [props.cameraInputSignal, (value: any) => applyMountedSceneCamera(sceneIsPlainObject(value) && sceneIsPlainObject(value.camera) ? value.camera : value, "signal-camera")],
      [props.selectionInputSignal, (value: any) => interactions.select(typeof value === "string" ? value : value && value.selectedID)],
      [props.gizmoInputSignal, (value: any) => interactions.setGizmoMode(typeof value === "string" ? value : value && value.mode)],
    ].map(([signal, apply]) => typeof signal === "string" && signal
      ? gosxSubscribeSharedSignal(signal, (value: any) => { if (!disposed) apply(value); }, { immediate: false })
      : null);
    // Viewport observer fires on canvas/mount resize. Mark dirty so
    // renderFrame re-measures the rect on the next tick — this is the
    // one place we genuinely need a fresh getBoundingClientRect.
    const releaseViewportObserver = observeSceneViewport(mount, function(reason: any) {
      sceneUpdateScrollCameraMetrics(sceneState._scrollCamera, true);
      scheduleRenderWithViewport(reason);
    });
    const releaseCapabilityObserver = observeSceneCapability(mount, props, capability, function(reason: any) {
      // Capability change (DPR / WebGL availability shift) invalidates
      // the viewport — mark dirty so the next renderFrame re-measures.
      viewportDirty = true;
      sceneState.capability = capability;
      sceneState.materials = sceneNormalizeMaterialList(sceneState._materialSource, capability);
      const desiredFallback = sceneRendererFallbackReason(props, capability, renderer && renderer.kind);
      const webglPreference = sceneCapabilityWebGLPreference(props, capability);
      if (sceneWorkerRoute.ownsCanvas) {
        // The worker's renderer is fixed for the life of its canvas.
      } else if (renderer && renderer.kind === "webgl" && !(webglPreference === "prefer" || webglPreference === "force")) {
        rendererFallback.run(desiredFallback || "environment-constrained");
      } else if (renderer && renderer.kind !== "webgl" && (webglPreference === "prefer" || webglPreference === "force")) {
        if (!restoreSceneWebGLRenderer("")) {
          applySceneRendererState(mount, renderer, desiredFallback);
        }
      } else {
        applySceneRendererState(mount, renderer, desiredFallback);
      }
      scheduleRender(reason || "capability");
    });
    const releaseLifecycleObserver = observeSceneLifecycle(mount, lifecycle, function(reason: any) {
      softwareFrames.reset();
      publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
      notifySceneRendererLifecycle(reason || "lifecycle", false, false);
      if (!sceneCanRender()) {
        cancelFrame();
        cancelScheduledRender();
        if (labelRefreshHandle != null) {
          cancelEngineFrame(labelRefreshHandle);
          labelRefreshHandle = null;
        }
        scheduleIdleContextRelease();
        return;
      }
      // Visibility/viewport presence transition — the mount may have
      // been offscreen, so force a re-measure on resume.
      clearIdleContextRelease();
      scheduleRenderWithViewport(reason || "lifecycle");
    });
    const releaseMotionObserver = observeSceneMotion(mount, motion, function(reason: any) {
      // A preference transition changes both the loop decision and the
      // control's public state. Keep the generic pause contract truthful in
      // both directions, while preserving animationPaused so a user
      // pause survives a temporary reduced-motion preference. Reset the
      // timestamp before the next render so a preference transition can
      // never credit its wall-time gap to the declarative scene clock.
      clockLastFrameMS = NaN;
      animationToggle.publish();
      cancelFrame();
      cancelScheduledRender();
      // Reduced-motion transition resets render state; safer to re-
      // measure than risk stale canvas dimensions.
      scheduleRenderWithViewport(reason || "motion");
    });
    const releaseSceneCSSObserver = observeSceneCSSInvalidation(mount, markSceneCSSInvalidated);
    const releaseManagedControlForms = typeof bindSceneManagedControlForms === "function"
      ? bindSceneManagedControlForms(ctx.mount, sceneState, function(commands: any) {
          const result = applySceneCommands(sceneState, commands);
          publishSceneWaterStateSnapshot(ctx.mount, sceneState);
          publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
          notifySceneRendererLifecycle("managed-control-forms", false, false);
          if (result && typeof result.then === "function") {
            result.then(function() {
              scheduleRender("managed-control-forms-models");
            });
          }
          scheduleRender("managed-control-forms");
        }, {
          getCamera: currentMountedSceneCamera,
            getOrbitState: currentMountedSceneOrbitState,
          setCamera: function(camera: any) {
            return applyMountedSceneCamera(camera, "managed-control-forms-camera");
          },
          getControlTarget: function() {
            return sceneControlsCurrentTarget(mountedSceneController(), props);
          },
          stopCameraInertia: function() {
            const controls = interactions.controls();
            return typeof controls.stopInertia === "function" ? controls.stopInertia() : false;
          },
          getBundle: function() {
            return latestBundle;
          },
        })
      : function() {};
    function publishReady() {
      if (readySent || disposed) {
        return;
      }
      readySent = true;
      sceneMarkStartup("mount-ready", { backend: renderer?.kind });
      setAttrValue(mount, readyAttr, "true");
      publishMounted();
    }
    function publishMounted() {
      if (mountedSent || disposed) return;
      mountedSent = true;
      setAttrValue(mount, mountedAttr, "true");
      ctx.emit("mounted", {
        width: viewport.cssWidth,
        height: viewport.cssHeight,
        objects: sceneStateObjects(sceneState).length,
        labels: sceneStateLabels(sceneState).length,
        sprites: sceneStateSprites(sceneState).length,
        html: sceneStateHTML(sceneState).length,
        lights: sceneStateLights(sceneState).length,
        models: sceneModels(props).length,
      });
    }
    function publishRevealed(bundle: any) {
      if (revealSent || disposed || !sceneFrameHasContent(bundle, sceneState)) {
        return;
      }
      revealSent = true;
      setAttrValue(mount, revealedAttr, "true");
      if (revealClass && document.documentElement) {
        document.documentElement.classList.add(revealClass);
      }
    }
    function finishScenePerfMeasure(name: string) {
      const start = name + "-start", end = name + "-end";
      performance.mark(end);
      performance.measure(name, start, end);
      performance.clearMarks(start);
      performance.clearMarks(end);
    }
    function renderMountedFrame(bundle: any, now: number, frameStart: number, checkEmpty = false) {
      bundle.stillFrames = sceneState._stillFrames;
      if (sceneWorkerRoute.ownsCanvas) {
        // DOM layers stay here; the worker draws the canvas.
        sceneWorkerRoute.sendFrame?.({ bundle, viewport, timestamp: now, meta: createSceneRenderFrameMeta(now) });
        syncSceneNodeSentinels(bundle);
        renderSceneLayers(bundle);
        sceneFrameMeterRecord(frameOwner, now, frameStart, sceneFrameNowMS(), adaptiveQuality);
        scheduleNextAnimationFrame();
        return;
      }
      if (!ensureRendererCanCoverBundle(bundle)) {
        scheduleNextAnimationFrame();
        return;
      }
      syncSceneNodeSentinels(bundle);
      const frameMeta = createSceneRenderFrameMeta(now);
      if (!readySent) renderer.prepareFirstFrame?.(bundle, viewport, frameMeta); // compile pipelines before the first submit
      const frameOutcome = sceneRenderWithTiming(renderer, bundle, viewport, frameMeta, renderTiming);
      recordSceneWaterFrame(mount, bundle, frameMeta.sceneTime, frameOutcome);
      if (checkEmpty) renderReport.empty(bundle);
      renderSceneLayers(bundle);
      if (statsOverlay) statsOverlay.update(bundle, frameStart, renderer, viewport);
      if (inspectorOverlay) inspectorOverlay.update();
      if (frameOutcome !== "pending" && sceneUpdateAdaptiveQuality(adaptiveQuality, mount, sceneState, viewport, frameStart, now, renderer, typeof lastRenderReason === "string" && lastRenderReason !== "animation" && adaptiveQuality.lastTickNowMS !== now)) {
        viewportDirty = true;
        scheduleRender("quality-transition");
      }
      sceneFrameMeterRecord(frameOwner, now, frameStart, sceneFrameNowMS(), adaptiveQuality);
      if (finishSceneSubmission(frameOutcome, frameMeta)) {
        const readings = sceneResourceReadings(renderer, sceneState);
        sceneReadinessRecord(frameOwner, sceneFrameNowMS(), readings, (detail: any) => sceneReadinessAnnounce(mount, detail),
          (detail: any) => sceneReadinessAnnounce(mount, detail, true));
        if (readings.refinements && readings.pending === readings.refinements) renderer?.startTextureRefinements?.();
        publishMetrics();
        publishReady();
        publishRevealed(bundle);
        notifySceneProgressiveModelRenderCommitted(sceneState);
      }
      scheduleNextAnimationFrame();
    }
    function syncMountedViewport() {
      if (!viewportDirty) return;
      const nextViewport = sceneViewportFromMount(mount, props, viewportBase, canvas, capability, adaptiveQuality);
      viewport = applySceneViewport(mount, canvas, labelLayer, nextViewport, viewportBase);
      if (sceneWorkerRoute.ownsCanvas && sceneWorkerRoute.sendResize) sceneWorkerRoute.sendResize(viewport.cssWidth, viewport.cssHeight, viewport.devicePixelRatio);
      viewportDirty = false;
    }
    // A frame driver supplies the camera for its own frame only.
    function sceneFrameCamera(sourceCamera: any) {
      return frameDriver.camera() || sceneCurrentControlCamera(sceneControlController(interactions.controls()), sourceCamera, sceneState._scrollCamera);
    }
    function publishSceneFrameCamera(camera: any, reason: any) {
      if (!frameDriver.camera()) publishMountedSceneCamera(camera, reason);
    }
    function renderFrame(now: any, reason?: any) {
      if (initPending) {
        initReason = reason || initReason || "refresh";
        applySceneRenderLoopState(initReason);
        return;
      }
      if (disposed || sceneState._hierarchyPending) return;
      const frameStart = sceneFrameNowMS();
      if (capability.softwareWebGL && renderer.kind === "webgl" && sceneCanRender() && !frameDriver.active() && softwareFrames.defer(frameStart)) {
        // Coalesce pending changes into the next complete frame, including
        // a one-shot refresh for scenes with no continuous animation. Only
        // drawing waits: an engine's hook still steps its simulation.
        sceneFrameOwnerRun(frameOwner, now, sceneNowMilliseconds());
        scheduleRender(reason || "software-pending"); return;
      }
      const perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
      recordScenePerfCounter("render:" + (reason || "animation"));
      syncMountedViewport();
      if (!sceneCanRender()) {
        frameOwner.lastMS = NaN; cancelFrame();
        return;
      }
      if (sceneFrameOwnerRun(frameOwner, now, sceneNowMilliseconds()) && renderHandle != null) cancelScheduledRender(); // the hook's writes draw now
      sceneAdvanceScrollCamera(sceneState._scrollCamera);
      // Advance the pausable scene clock. Deltas clamp at 250 ms so a
      // backgrounded tab cannot fast-forward the choreography on return;
      // while paused (or under reduced motion) the clock simply stops, and
      // every declared-animation consumer below samples the frozen time.
      const frameDeltaSeconds = !Number.isFinite(clockLastFrameMS) ? 0 : Math.max(0, Math.min(0.25, (now - clockLastFrameMS) / 1000));
      clockLastFrameMS = now;
      // The deformable host can advance at most three 60 Hz ticks per frame.
      // Keep driven colliders on that clock after a stall or a cold GPU start.
      if (!animationPaused && !motion.reducedMotion) {
        clockSeconds += sceneState.deformables?.length ? (readySent ? Math.min(frameDeltaSeconds, 3 / 60) : 0) : frameDeltaSeconds;
      }
      const timeSeconds = clockSeconds;
      if (dayCycle) dayCycle.advance(timeSeconds);
      if (exploration) exploration.advance(timeSeconds);
      //
      const sceneControlHandle = interactions.controls();
      const advanceVessel = sceneControlHandle.advance;
      if (advanceVessel) advanceVessel(frameDeltaSeconds, frameStart / 1000, sceneQualityLadderPointBudgetScale(adaptiveQuality), animationPaused, timeSeconds);
      // Publish the scene clock for tests, QA diffing, and honest telemetry:
      // both render paths (wasm runtime bundle and JS fall-through) sample it,
      // so a frozen value proves the pause contract observably.
      publishSceneFrameAttr(sceneAttr("animation-clock"), timeSeconds.toFixed(3));
      const modelAnimationDelta = lastModelAnimationTimeSeconds == null ? 0 : Math.max(0, Math.min(0.1, timeSeconds - lastModelAnimationTimeSeconds));
      lastModelAnimationTimeSeconds = timeSeconds;
      if (perfEnabled) performance.mark("scene3d-model-animations-start");
      sceneAdvanceModelAnimations(sceneState, modelAnimationDelta, motion.reducedMotion);
      if (perfEnabled) finishScenePerfMeasure("scene3d-model-animations");
      if (runtimeScene && ctx.runtime && typeof ctx.runtime.renderFrame === "function") {
        const runtimeBundle = ctx.runtime.renderFrame(timeSeconds, viewport.cssWidth, viewport.cssHeight);
        if (runtimeBundle) {
          const effectiveBundle = sceneBundleWithCameraOverride(
            applySceneMotionBindings(runtimeBundle, sceneState, sceneControlHandle),
            sceneFrameCamera(runtimeBundle.camera || sceneState.camera),
          );
          effectiveBundle.splats = sceneStateSplats(sceneState, timeSeconds); effectiveBundle.deformables = Array.isArray(sceneState.deformables) ? sceneState.deformables : []; effectiveBundle.cameraProximity = sceneCameraProximityValue(sceneState._scrollCamera); effectiveBundle.waterShaderSourcesByID = mountedWaterShaderSources; effectiveBundle.gpuDriven = sceneState.gpuDriven; effectiveBundle.simAlpha = frameOwner.alpha; sceneState._settling = reason === "temporal-settle"; effectiveBundle.expensivePassCadence = sceneFrameCadence(sceneState, adaptiveQuality);
          sceneHydrateBundleWaterShaderSources(effectiveBundle, effectiveBundle.waterShaderSourcesByID);
          effectiveBundle.pageCamera = Boolean(frameDriver.camera());
          latestBundle = effectiveBundle;
          publishSceneFrameCamera(effectiveBundle.camera, reason);
          renderMountedFrame(effectiveBundle, now, frameStart);
          return;
        }
      }
      if (runtimeScene && ctx.runtime) {
        const commandResult = applySceneCommands(sceneState, ctx.runtime.tick());
        notifySceneRendererLifecycle("runtime-tick", false, false);
        if (commandResult && typeof commandResult.then === "function") commandResult.then(function() { scheduleRender("runtime-model-commands"); });
      }
      wasmMotion.applyTransforms(timeSeconds);
      // C3: write motion-evaluated material uniforms into customUniforms BEFORE
      // the bundle build below, so the next createSceneRenderBundle (and the
      // selena per-frame re-pack) observes them.
      wasmMotion.applyMaterials(timeSeconds);
      if (sceneAdvanceTransitions(sceneState, now)) sceneLoadEnvironmentChunks(); sceneLoadScreenFX(); sceneState._stillFrames = sceneAskForStillFrames(reason);
      applySceneFrameLOD(props, sceneState, sceneControlHandle, timeSeconds);
      const pose = sceneMotionPose(sceneState, timeSeconds);
      if (perfEnabled) performance.mark("scene3d-bundle-start");
      const activeCamera = frameDriver.camera() || sceneViewportCamera(sceneCurrentControlCamera(sceneControlHandle.controller, sceneState.camera, sceneState._scrollCamera), sceneState.camera, viewport), bundleSerial = frameOwner.serial; const audioMixer = window.__gosx && window.__gosx.audioMixer; if (audioMixer && audioMixer.updateCamera) audioMixer.updateCamera(activeCamera); const expensivePassCadence = sceneFrameCadence(sceneState, adaptiveQuality);
      if (sceneFrameOwnerCanReuse(frameOwner, latestBundle, renderer, viewport, activeCamera, () => sceneState._scrollCamera || sceneState._gosxMotionController?.active || sceneControlHandle.advance || sceneOwnAnimationState().wants)) {
        publishSceneFrameCamera(latestBundle.sourceCamera || latestBundle.camera, reason);
        if (perfEnabled) finishScenePerfMeasure("scene3d-bundle");
        return renderMountedFrame(Object.assign(latestBundle, { timeSeconds, simAlpha: frameOwner.alpha, expensivePassCadence }), now, frameStart, true);
      }
      overlay.applyTextures(sceneState);
      const pointQualityGroups = sceneQualityLadderAdmittedGroups(adaptiveQuality);
      const pointBudgetScale = sceneQualityLadderPointBudgetScale(adaptiveQuality);
      const budgetedPoints = sceneApplyPointBudgetScale(
        sceneFilterPointsByQualityGroups(sceneStatePointsWithMaterials(sceneState), pointQualityGroups, sceneState.pointQualityGroups),
        pointBudgetScale,
      );
      const qualityScaledComputeParticles = sceneScaleComputeParticlesByQualityRung(sceneState.computeParticles, adaptiveQuality);
      const computeQualityScale = sceneQualityLadderComputeBudgetScale(adaptiveQuality);
      const computeQualitySourceInstances = sceneComputeParticlesInstanceCount(sceneState.computeParticles);
      const computeQualityActiveInstances = sceneComputeParticlesInstanceCount(qualityScaledComputeParticles);
      latestBundle = applySceneMotionBindings(createSceneRenderBundle(
        viewport.cssWidth,
        viewport.cssHeight,
        sceneState.background,
        activeCamera,
        sceneFilterObjectsByQualityGroups(sceneMotionObjects.call(null, sceneStateObjectsWithMaterials(sceneState), sceneState, timeSeconds, pose), sceneQualityLadderAdmittedGroups(adaptiveQuality)),
        pose("label", sceneStateLabels(sceneState)),
        pose("sprite", sceneStateSprites(sceneState)),
        pose("html", sceneStateHTML(sceneState)),
        pose("light", sceneStateLights(sceneState)),
        sceneState.environment,
        timeSeconds,
        pose("points", budgetedPoints),
        pose("instanced", sceneStateInstancedMeshesWithMaterials(sceneState)),
        pose("compute", qualityScaledComputeParticles),
        sceneState.waterSystems,
        sceneDrawnEffects(),
        sceneState.postFXMaxPixels,
        sceneBool(props && Object.prototype.hasOwnProperty.call(props, "showGrid") ? props.showGrid : (props && props.debugGrid), false),
        {
          retainedGeometry: renderer?.supportsRetainedGeometry === true,
          worldBakedAttributeViews: renderer?.supportsWorldBakedAttributeViews === true,
          rigidImportedBatches: renderer?.supportsRigidImportedBatches === true,
          // A WebGL renderer that cannot instance keeps a draw per object.
          objectBatches: renderer?.kind !== "webgl" || renderer.supportsRigidImportedBatches === true,
          // Only the PBR WebGL renderer can draw a crowd batch record.
          crowdBatches: Boolean(renderer && typeof renderer.prepareCrowdMotionShaders === "function"),
          meshWireframeFallback: renderer?.kind === "canvas",
          // The main camera is not the only one when a frame brings its own views.
          batchViewCulling: !frameDriver.views(),
        }, sceneState, frameOwner.arrays, sceneState.splats,
      ), sceneState, sceneControlHandle);
      sceneFrameOwnerRetain(frameOwner, bundleSerial, renderer, viewport, activeCamera);
      latestBundle.ribbons = sceneStateRibbons(sceneState); if (latestBundle.worldOrigin) latestBundle.ribbons = (window as any).__gosx_scene3d_world_stream_api.host.ribbons(sceneState, latestBundle.ribbons, latestBundle.worldOrigin);
      latestBundle.deformables = Array.isArray(sceneState.deformables) ? sceneState.deformables : [];
      latestBundle.simAlpha = frameOwner.alpha; latestBundle.cameraProximity = sceneCameraProximityValue(sceneState._scrollCamera); latestBundle.waterShaderSourcesByID = mountedWaterShaderSources; latestBundle.gpuDriven = sceneState.gpuDriven; latestBundle.computeBudgetScale = computeQualityScale; latestBundle.expensivePassCadence = expensivePassCadence; latestBundle.computeGraphs = Array.isArray(sceneState.computeGraphs) ? sceneState.computeGraphs : []; sceneHydrateBundleWaterShaderSources(latestBundle, latestBundle.waterShaderSourcesByID);
      latestBundle.pageCamera = !latestBundle.cameraBound || Boolean(frameDriver.camera());
      publishSceneFrameCamera(latestBundle.sourceCamera || latestBundle.camera, reason);
      // Both renderers report point admission after the quality filter.
      const qualityPoints = Array.isArray(latestBundle.points) ? latestBundle.points : {};
      publishSceneFrameAttr(sceneAttr("point-quality-skipped"), String(qualityPoints.qualitySkippedCount || 0));
      publishSceneFrameAttr(sceneAttr("point-budget-scale"), String(qualityPoints.qualityPointBudgetScale || 1));
      publishSceneFrameAttr(sceneAttr("point-budget-authored-instances"), String(Math.max(0, qualityPoints.qualityPointAuthoredInstances || 0)));
      publishSceneFrameAttr(sceneAttr("point-budget-draw-instances"), String(Math.max(0, qualityPoints.qualityPointDrawInstances || 0)));
      publishSceneFrameAttr(sceneAttr("point-budget-scaled-entries"), String(Math.max(0, qualityPoints.qualityPointBudgetScaledEntries || 0)));
      publishSceneFrameAttr(sceneAttr("compute-quality-scale"), String(computeQualityScale));
      publishSceneFrameAttr(sceneAttr("compute-quality-source-instances"), String(computeQualitySourceInstances));
      publishSceneFrameAttr(sceneAttr("compute-quality-active-instances"), String(computeQualityActiveInstances));
      publishSceneFrameAttr(sceneAttr("compute-quality-reduced-instances"),
        String(Math.max(0, computeQualitySourceInstances - computeQualityActiveInstances)));
      if (perfEnabled) finishScenePerfMeasure("scene3d-bundle");
      renderMountedFrame(latestBundle, now, frameStart, true);
    }
    // The handler above is attached at Promise creation, so awaiting here is
    // safe even when loading, instantiation, skin setup, or status listeners
    // fail. The mount continues with the prior committed generation (or no
    // model-derived records on initial hydration).
    if (!renderBeforeModels) {
      await sceneModelHydration;
      if (!scene3DFactoryOwned()) {
        disposeMountedScene();
        return {};
      }
      scenePrimeInitialTransitions(sceneState, motion.reducedMotion, 0);
    }
    setAttrValue(mount, sceneAttr("first-frame"), renderBeforeModels ? "before-models" : "after-models");
    // Defer the first Scene3D render until after a first-paint boundary. Both
    // waits are needed: the first callback runs before the browser paints, so
    // only the second is known to follow a paint of the page, its fallback and
    // the mount's layers. The second draws at once instead of asking for a
    // third frame (the motion scheduler, when present, owns its own tick).
    function scheduleInitialRender() {
      if (disposed) return;
      initHandle = engineFrame(function() {
        initHandle = null;
        if (disposed) return;
        initHandle = engineFrame(function(now: any) {
          initHandle = null;
          if (disposed) return;
          initPending = false;
          if (sceneFrameRegistration || !sceneCanRender()) { scheduleRender(initReason || "initial"); return; }
          sceneFrameOwnerScheduled(frameOwner, initReason || "initial");
          lastRenderReason = initReason || "initial";
          lastAnimationFrameAt = typeof now === "number" ? now : 0;
          renderFrame(typeof now === "number" ? now : 0, lastRenderReason);
        });
      });
    }
    scheduleInitialRender();
    // Progressive: upgrade from preview to full resolution after first paint.
    if (sceneDecompressAPIFunction("sceneUpgradeProgressive") && props.compression && props.compression.progressive) {
      scheduleSceneIdleTask(function() {
        var upgrade = sceneDecompressAPIFunction("sceneUpgradeProgressive");
        if (!upgrade) return;
        upgrade(props, sceneState);
        // Force a re-render with upgraded data
        if ((sceneAnimationState().wants && sceneCanRender())) {
          // Animation loop will pick it up
        } else {
          scheduleRender("progressive-upgrade");
        }
      }, sceneCompressionProgressiveDelay(props));
    }
    if (Array.isArray(sceneState._deferredPostEffects) && sceneState._deferredPostEffects.length > 0) {
      scheduleSceneIdleTask(function() {
        sceneState.postEffects = sceneState._deferredPostEffects;
        sceneState._deferredPostEffects = null;
        sceneApplyAdaptivePostFX(sceneState, adaptiveQuality);
        applyScenePostFXState(mount, sceneState);
        domRegionTracker.configure(sceneState.postEffects);
        if ((sceneAnimationState().wants && sceneCanRender())) {
          // Animation loop will render the upgraded chain.
        } else {
          scheduleRender("deferred-postfx");
        }
      }, sceneDeferredPostFXDelay(props));
    }
    releaseScrollCamera = observeSceneScrollCamera(sceneState, scheduleRender);
    handle = {
      getAnimationClock() { return {timeSeconds: clockSeconds, paused: animationPaused, pending: clockSubmission.submitted !== clockSubmission.requested}; },
      setAnimationClock(c: any) {
        if (disposed) throw new Error("disposed");
        const seconds = c?.timeSeconds;
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new RangeError("timeSeconds");
        if (c.paused !== undefined && typeof c.paused !== "boolean") throw new TypeError("paused");
        clockSeconds = seconds; animationPaused = c.paused !== false;
        clockSubmission.requested++;
        clockLastFrameMS = NaN; lastModelAnimationTimeSeconds = null;
        if (animationPaused) scheduleIdleContextRelease(); else clearIdleContextRelease();
        animationToggle.publish(); scheduleRender("animation-clock");
      },
      applyCommands(commands: any) {
        return applyMountedSceneCommands(commands, "commands");
      },
      // applyLive feeds one named Live event through the same path the
      // gosx:hub:event listener uses, so an engine can drive scene.Live nodes
      // without a hub or a synthetic document event.
      applyLive(eventName: any, data: any) {
        if (disposed) throw new Error("disposed");
        if (typeof eventName !== "string" || !eventName) throw new TypeError("Scene3D Live event name is required");
        if (eventName === "audio") applySceneAudioCue(data);
        else applySceneHubEvent(eventName, data, "engine-live");
        return Promise.resolve({ applied: true });
      },
      applyPoseFrame(batches: any) { return window.__gosx_scene3d_command_bridge.applyMountedPoseFrame(sceneState, batches, sceneUpdateRigidInstancePoses, scheduleRender, handle); },
      get applyPendingPoseFrame() {
        return sceneState._modelHydrationPromise ? this.applyPoseFrame : null;
      },
      // applyMotionFrame: the GSP3 sibling of applyPoseFrame above -- see
      // command-runtime.ts's "GPU-driven crowd motion" section and
      // sceneUpdateRigidInstanceMotion's doc comment (mount-webgl.ts) for
      // the full design. A mount whose backend has no GPU-motion crowd path
      // (see prepareCrowdMotionShaders) rejects every frame through the
      // same "retained-motion-unavailable" path applyMountedMotionFrame
      // reports, so a caller's options.fallbackPoseFrame/fallbackCommands
      // still render that crowd.
      //
      applyMotionFrame(batches: any) { return window.__gosx_scene3d_command_bridge.applyMountedMotionFrame(sceneState, batches, sceneUpdateRigidInstanceMotion, scheduleRender, handle); },
      // applyClipFrame: the GSP4 sampled-animation channel (docs/scene3d-clip-frames.md).
      applyClipFrame(models: any) { return window.__gosx_scene3d_command_bridge.applyMountedClipFrame(sceneState, models, window.__gosx_scene3d_animation_api, sceneApplyModelSkinPose, scheduleRender, handle, sceneApplyModelLivePatch); },
      // applyInstanceStream: opt-in fast path; the bridge (instance-stream-
      // bridge.ts) lazy-loads the chunk on first use, queues an in-flight
      // frame, and reports a load failure -- never a silent drop.
      applyInstanceStream(bytes: any) {
        return window.__gosx_scene3d_apply_instance_stream_frame(sceneState, bytes, scheduleRender, mount);
      },
      applyDataTexture(bytes: any) { const api = window.__gosx_scene3d_data_texture_api, copy = api ? bytes : bytes.slice(); return api ? api.apply(copy, scheduleRender, mount) : ensureSceneGatedFeatureLoaded("data-texture", "gosxScene3dDataTextureUrl", "").then((loaded: any) => loaded.apply(copy, scheduleRender, mount)); },
      setDeformableTimeScale(scale: any) { if (disposed) throw new Error("disposed"); const n = Number(scale); if (!Number.isFinite(n) || n < 0 || n > 4) throw new RangeError("deformableTimeScale"); mount.__gosxScene3DDeformableTimeScale = n; if (n > 0) scheduleRender("deformable-time-scale"); }, setDeformableWind(x: any, y: any, z: any) { if (disposed) throw new Error("disposed"); const wx = Number(x), wy = Number(y), wz = Number(z); if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) throw new RangeError("deformableWind"); mount.__gosxScene3DDeformableWind = [wx, wy, wz]; scheduleRender("deformable-wind"); },
      // setFrameDriver(driver | null) lets an external loop own the frames
      // (mount-frame-driver.ts) and returns a function that hands them back.
      setFrameDriver(driver: any) {
        if (disposed) throw new Error("disposed");
        if (driver && sceneWorkerRoute.ownsCanvas) throw new Error("a frame driver needs the main-thread renderer; turn OffscreenWorker off");
        return frameDriver.set(driver);
      },
      // useWebGL(reason) moves a WebGPU mount to WebGL2, for a caller that needs it: a WebXR session in a
      // browser with no WebGPU binding for XR. It resolves false, and changes nothing, where WebGL2 cannot draw.
      async useWebGL(reason: string) {
        await ensureWebGLFeatureLoaded();
        if (disposed || sceneWorkerRoute.ownsCanvas) return false;
        if (renderer.kind !== "webgpu") return renderer.kind === "webgl";
        const webgl = rendererFallback.createWebGL(reason);
        if (webgl?.renderer.kind !== "webgl") return false;
        commitSceneCanvasReplacement(webgl.canvas, reason);
        swapRenderer(webgl.renderer, reason);
        scheduleRenderWithViewport(reason);
        return true;
      },
      // setFrameHook(fn) installs the one engine frame callback and returns its remover (frame-owner.ts).
      setFrameHook(fn: any) { if (disposed) throw new Error("disposed"); return sceneFrameOwnerSet(frameOwner, fn, sceneNowMilliseconds(), (on: boolean) => on ? scheduleRender("frame-hook") : applySceneRenderLoopState("frame-hook")); },
      getCamera() {
        return currentMountedSceneCamera();
      },
      // getFrameStats() is the frame meter's window (frame-owner.ts): what a player's own readout shows.
      getFrameStats() { return sceneFrameMeterStats(frameOwner, mount.__gosxScene3DRenderBackendTruth, mount.__gosxScene3DQualityState, viewport); },
      getFrameDiagnostics() {
        const gpu = renderer?.kind === "webgpu" ? mount.__gosxScene3DWebGPUStats : null;
        return {
          executedPasses: gpu?.executedPasses?.slice() || [],
          shadersCreated: gpu?.shadersCreated || 0,
          pipelinesCreated: gpu?.pipelinesCreated || 0,
          computeBudgetScale: sceneQualityLadderComputeBudgetScale(adaptiveQuality), expensivePassCadence: sceneAdaptiveExpensivePassCadence(adaptiveQuality),
        };
      },
      getTelemetry() {
        return {
          camera: currentMountedSceneCamera(),
          orbit: currentMountedSceneOrbitState(),
          selectionID: interactions.selectionID(),
          lastPick: interactions.lastPick(),
          rendererStats: renderer && typeof renderer.getStats === "function" ? renderer.getStats() : null,
          poseFrames: handle.__gosxPoseFrameStats || null, ...sceneFrameOwnerTelemetry(frameOwner),
          //
          motionFrames: handle.__gosxMotionFrameStats || null,
        };
      },
      setCamera(camera: any) {
        return applyMountedSceneCamera(camera, "handle-camera");
      },
      // The orbit is not a camera move: a running ease carries on around the new target.
      setOrbit(orbit: any) { return setMountedSceneCamera(Object.assign({}, currentMountedSceneCamera(null), { orbit }), "handle-orbit"); },
      async applyTextureProfile(requests: any[], profile: string, signal: AbortSignal, module: any) {
        return sceneApplyMountedTextureProfile(sceneState, mount, requests, profile, signal, module, {
          disposed: () => disposed,
          renderer: () => renderer,
          nextGeneration: () => ++textureProfileApplyGeneration,
          current: (generation: number) => generation === textureProfileApplyGeneration,
          rehydrate: () => sceneRehydrateModelsAfterCommand(sceneState, true),
          invalidate: () => invalidateSceneModelHydration(sceneState),
          commit: (nextProfile: string, candidate: any) => {
            props.textureDeliveryProfile = nextProfile;
            publishSceneModelTextureVariantContext(mount, candidate);
            scheduleRender("texture-profile");
          },
        });
      },
      // Patches the props that this mount reads live (sceneUpdateMountProps, mount-viewport.ts).
      updateSceneProps(partial: any) {
        if (disposed || !partial || typeof partial !== "object") {
          return;
        }
        if (sceneUpdateMountProps(partial, props, mount, sceneState, viewportBase, adaptiveQuality, domRegionTracker)) scheduleRenderWithViewport("update-props");
        else scheduleRender("update-props");
      },
      //
      resetCamera() { const controls = interactions.controls(); return controls.reset ? (controls.reset(), true) : false; },
      dispose: disposeMountedScene,
    };
    if(experience){
      publishMetrics=experience.metrics(props.metricsSignal,()=>sceneRendererFrameTiming(renderer,renderTiming));
      dayCycle=experience.cycle(props.dayCycle,sceneState,{light:hashLightContent,environment:hashEnvironmentContent,color:sceneColorRGBA});
      exploration=experience.exploration(mount,props,sceneState,handle,scheduleRender,applySceneAudioCue,(commands: any)=>applySceneCommands(sceneState,commands));
    }
    (handle as any).setDayHour = (hour: number) => { if (dayCycle) {dayCycle.seek(hour);scheduleRender("day-cycle-seek");} };
    disposePresentation=experience?experience.presentation(mount,props,handle,scheduleRender):()=>{};
    function disposeMountedScene(): Promise<void> { if (disposed) return Promise.resolve();
      disposed = true;
      frameDriver.dispose();
      const workerDispose = sceneDisposeOffscreenWorker();
      pendingFrameRequest = null;
      const ownsMount = mount.__gosxScene3DOwner === sceneMountOwner;
      sceneFrameOwnerDispose(frameOwner, sceneNowMilliseconds());
      disposePresentation();
      if (dayCycle) dayCycle.dispose();
      if (exploration) exploration.dispose();
      if (sceneFrameRegistration) sceneFrameRegistration.dispose(); detachMotionScene(); detachMotionScene = function() {};
      animationToggle.dispose();
      if (ownsMount && revealSent && revealClass && document.documentElement) {
        document.documentElement.classList.remove(revealClass);
      }
      cancelSceneProgressiveModelLifecycle(sceneState);
      // Supersede any SetModels/initial staging still waiting on I/O before
      // releasing committed records. Its terminal generation check will
      // dispose staged mixers and refuse all late status/scene mutation.
      invalidateSceneModelHydration(sceneState);
      initPending = false;
      if (initHandle != null) {
        cancelEngineFrame(initHandle);
        initHandle = null;
      }
      if (mount && typeof mount.removeEventListener === "function") {
        mount.removeEventListener("gosx:scene3d:commands", onMountCommands);
        mount.removeEventListener("gosx:scene3d:frame-cancel", cancelSceneFrameRequest);
        mount.removeEventListener("gosx:scene3d:navigation", stopMountedSceneCamera);
      }
      if (handle) handle.__gosxScene3DCommandReady = false;
      if (ownsMount) {
        publishSceneWaterLifecycleState(mount, sceneState, lifecycle, true);
        notifySceneRendererLifecycle("dispose", true, true);
      }
      clearIdleContextRelease();
      rendererRecovery.dispose();
      releaseScrollCamera();
      detachSceneCanvasContextListeners(canvas);
      releaseSceneHubEvents();
      for (const release of releaseInputSignals) release?.();
      releaseViewportObserver();
      releaseCapabilityObserver();
      releaseLifecycleObserver();
      releaseMotionObserver();
      releaseSceneCSSObserver();
      domRegionTracker.dispose();
      releaseManagedControlForms();
      releaseTextLayoutListener();
      releaseSceneDebugSurface();
      interactions.dispose();
      if (typeof disposeSceneNodeFocusProxies === "function") disposeSceneNodeFocusProxies(sceneFocusProxies);
      (window as any).__gosx_scene3d_splat_api?.dispose?.(mount?.id || canvas?.id || "");
      if (typeof mount.removeEventListener === "function") mount.removeEventListener("gosx:scene3d:program-ready", onSceneProgramsReady);
      renderer.dispose();
      if (typeof (sceneReleaseTextAtlases as any) === "function") sceneReleaseTextAtlases(mount);
      retireSceneModelTextureVariantScopes(sceneState);
      overlay.dispose();
      if (typeof releaseTextureLoadListener === "function") releaseTextureLoadListener();
      wasmMotion.dispose();
      // P4-M3: free any per-model WASM motion mixers created behind the flag.
      sceneDestroyModelWasmMixers(sceneState && sceneState._modelSkins);
      cancelFrame();
      cancelScheduledRender();
      if (labelRefreshHandle != null) cancelEngineFrame(labelRefreshHandle);
      if (canvas.parentNode === mount) mount.removeChild(canvas);
      if (labelLayer.parentNode === mount) mount.removeChild(labelLayer);
      if (statsOverlay) statsOverlay.dispose();
      if (inspectorOverlay) inspectorOverlay.dispose();
      if (sentinelLayer.parentNode) sentinelLayer.parentNode.removeChild(sentinelLayer);
      if (mount.__gosxScene3DSentinels === sceneNodeSentinels) delete mount.__gosxScene3DSentinels;
      if (ownsMount) {
        authoredFallback?.restore();
        delete mount.__gosxScene3DState;
        delete mount.__gosxScene3DTextureVariantContext;
        delete mount.__gosxScene3DCSSDynamic;
        delete mount.__gosxScene3DCSSRevision;
        delete mount.__gosxScene3DCSSAnimationUntil;
        delete mount.__gosxScene3DHandle;
        delete mount.__gosxScene3DOwner;
        if (typeof mount.removeAttribute === "function") {
          mount.removeAttribute(sceneAttr("inspector-enabled"));
          mount.removeAttribute(sceneAttr("paced-pose-frames"));
          mount.removeAttribute(sceneAttr("command-ready"));
          mount.removeAttribute(sceneAttr("command-revision"));
          mount.removeAttribute(sceneAttr("command-applied-revision"));
        }
      }
      return workerDispose;
    }
    // Mirror the returned handle directly on the mount element. The
    // window.__gosx.engines registry entry for this engine is written by the
    // GENERIC declarative-engine mounting path AFTER this factory's promise
    // resolves (a separate module, loaded/initialized independently of this
    // Scene3D chunk) — under some load-order timings that registration can
    // lag well behind (or, rarely, never observe) this factory's own
    // completion. Callers that need the handle as soon as this mount is
    // interactive (e.g. an app-level progressive-upgrade script) should
    // prefer reading it from here over window.__gosx.engines.get(id).handle.
    if (!scene3DFactoryOwned()) {
      disposeMountedScene();
      return {};
    }
    mount.__gosxScene3DState = sceneState;
    (handle as any).__gosxScene3DCommandReady = true;
    mount.__gosxScene3DHandle = handle;
    if (typeof mount.setAttribute === "function") {
      mount.setAttribute(sceneAttr("paced-pose-frames"), "true");
      mount.setAttribute(sceneAttr("command-ready"), "true");
    }
    if (renderBeforeModels) {
      // Hydration commits transactionally; retain ownership until it settles.
      sceneModelHydration.then(function() {
        if (disposed) return;
        if (!scene3DFactoryOwned()) { disposeMountedScene(); return; }
        scenePrimeInitialTransitions(sceneState, motion.reducedMotion, 0);
        scheduleMountedProgressiveModelLifecycle(sceneModelHydration);
        sceneState._modelOwner = null;
        scheduleRender("models");
      });
    } else {
      scheduleMountedProgressiveModelLifecycle(sceneModelHydration);
      sceneState._modelOwner = null;
    }
    animationToggle.bind();
    return handle;
  });
