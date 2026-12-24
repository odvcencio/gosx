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
      console.warn("[gosx] Scene3D requires a mount element");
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
    const sceneAttr = (name: any) => "data-gosx-scene3d-" + name;
    const clusters = scenePrefersWebGPU(props) && (props.scene || props).environment?.clusteredLighting === true ? loadSceneClusteredLights().catch(() => null as any) : null;
    const capability = { ...sceneCapabilityProfile(props), webgpuWaterReady: true };
    const viewportBase = sceneViewportBase(props);
    const adaptiveQuality = createSceneAdaptiveQualityState(props, viewportBase, capability);
    // Independent downloads run side by side: the renderer chunk, the
    // decompressor, the shared glTF/KTX2 IBL reader and external geometry.
    // All but the renderer settle before state/resource creation.
    const workerRequested = props.offscreenWorker === true || props.scene?.offscreenWorker === true;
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
      const message = error && error.message ? error.message : error;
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
    // WASM motion seam (P2.4b). Opt-in via window.__gosx_motion_wasm; all state
    // stays inert when the flag is unset. wasmMotionState: 0=unloaded, 1=loaded,
    // -1=disabled (load failed or no program, never retried).
    let wasmMotionState = 0;
    let wasmMotionHandle = 0;
    let wasmMotionTargetRefs: any = null;
    let wasmMotionPropRefs: any = null;
    let wasmMotionF64: any = null;
    let wasmMotionU8: any = null;
    // Go-declared material motion owns a kernel handle: 0=unloaded, -1=disabled.
    let wasmMatMotionSource = "";
    let wasmMatMotionHandle = 0;
    let wasmMatMotionTargetRefs: any = null;
    let wasmMatMotionPropRefs: any = null;
    let wasmMatMotionF64: any = null;
    let wasmMatMotionU8: any = null;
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
    let animationToggle: any = null;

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
      if (sceneState.animations?.some((clip: any) => clip.channels.some((channel: any) => ["translation", "rotation", "scale"].includes(channel.property) && (clip.duration > 0 || clockSeconds < channel.times.at(-1))))) {
        return { wants: true, reason: "translation" };
      }
      const materialProgram = sceneMotionProgram("materialMotionProgram");
      if (materialProgram && (wasmMatMotionHandle >= 0 || materialProgram !== wasmMatMotionSource)) {
        return { wants: true, reason: "material-motion" };
      }
      if (Array.isArray(sceneState.computeParticles) && sceneState.computeParticles.length > 0) {
        return { wants: true, reason: "compute-particles" };
      }
      const foliage = sceneState.environment?.foliage; // grass sways on the scene clock
      if (renderer?.kind === "webgpu" && foliage && foliage.enabled === true && foliage.density !== 0 && (foliage.windStrength !== 0 && foliage.windSpeed !== 0 || foliage.trampleEnabled !== false && foliage.trampleNodes?.length)) return { wants: true, reason: "foliage" };
      const particles = sceneState.environment?.selenaEffect; // particles move on the scene clock
      if (renderer?.kind === "webgpu" && particles && particles.enabled === true && particles.speed !== 0) return { wants: true, reason: "selena-effect" };
      if (Array.isArray(sceneState.deformables) && sceneState.deformables.some((d: any) => d && d.enabled !== false)) return { wants: true, reason: "deformable" }; if (sceneState.environment && sceneState.environment.ocean) return { wants: true, reason: "ocean" };
      if (sceneState.environment?.crowds?.length) return { wants: true, reason: "crowd" }; // crowd fans animate on the scene clock (crowd*.ts)
      if (renderer?.kind === "webgpu" && sceneState.environment?.elioVFX?.enabled) return { wants: true, reason: "elio-vfx" };
      if (Array.isArray(sceneState.waterSystems) && sceneState.waterSystems.length > 0) {
        if (sceneWaterSystemsPaused(sceneState)) {
          return { wants: false, reason: "water-paused" };
        }
        return { wants: true, reason: "water-simulation" };
      }
      if (sceneHasActiveModelAnimations(sceneState)) {
        return { wants: true, reason: "model-animation" };
      }
      const sky = sceneState.environment && sceneState.environment.sky;
      const clouds = sky && sky.mode === "physical" && sky.clouds;
      if (clouds && clouds.coverage > 0 && clouds.opacity > 0 && clouds.speed > 0 && sceneAtmosphereQuality({ atmosphereTier: sceneAtmosphereTier(adaptiveQuality, capability.tier), qualityEnabled: adaptiveQuality.enabled, qualityProfile: adaptiveQuality.activeProfile }).clouds) return { wants: true, reason: "clouds" };
      if (sceneBool(props.autoRotate, false)) {
        return { wants: true, reason: "auto-rotate" };
      }
      if (Array.isArray(sceneState.points) && sceneState.points.some(function(p: any) {
        return sceneNumber(p.spinX, 0) !== 0 || sceneNumber(p.spinY, 0) !== 0 || sceneNumber(p.spinZ, 0) !== 0;
      })) {
        return { wants: true, reason: "point-spin" };
      }
      if (sceneHasTimeDrivenMaterials(sceneState)) {
        return { wants: true, reason: "material-clock" };
      }
      if (sceneStateObjects(sceneState).some(sceneObjectAnimated) || sceneState.groups?.some(sceneObjectAnimated)) {
        return { wants: true, reason: "object-animation" };
      }
      if (sceneStateLabels(sceneState).some(sceneLabelAnimated)) {
        return { wants: true, reason: "label-animation" };
      }
      if (sceneStateSprites(sceneState).some(sceneSpriteAnimated)) {
        return { wants: true, reason: "sprite-animation" };
      }
      if (sceneStateHTML(sceneState).some(sceneHTMLAnimated)) {
        return { wants: true, reason: "html-animation" };
      }
      return { wants: false, reason: "static" };
    }

    // A material that declares a `time` uniform is animated by the per-frame
    // clock the renderer feeds (WGSL user.time / GLSL uniform float time /
    // selena `param time`), even when nothing else in the scene moves. The
    // content starfields are the canonical case: their layer spin was removed
    // and every twinkle and depth-wrap cycle lives in the shader clock, so
    // without this source the loop reported "static" after one frame and the
    // whole field froze. Detection is structural — a customUniforms map or a
    // shaderLayout uniform field named "time" — never a source-text scan.
    function sceneEntryDeclaresTimeUniform(entry: any) {
      if (!entry || typeof entry !== "object") {
        return false;
      }
      const uniforms = entry.customUniforms || entry.uniforms;
      if (uniforms && typeof uniforms === "object" && Object.prototype.hasOwnProperty.call(uniforms, "time")) {
        return true;
      }
      const layout = entry.shaderLayout;
      const fields = layout?.uniformBlock?.fields || layout?.uniformBlock?.Fields;
      return Array.isArray(fields) && fields.some(field => field && (field.name === "time" || field.Name === "time"));
    }

    function scenePoolDeclaresTimeUniform(pool: any) {
      return Array.isArray(pool) && pool.some(sceneEntryDeclaresTimeUniform);
    }

    function sceneHasTimeDrivenMaterials(state: any) {
      // Check authored declarations first. Only materialize normalized objects
      // when needed; clocked scenes need no per-frame pool-array allocation.
      const raw = props?.scene;
      return scenePoolDeclaresTimeUniform(raw?.points) ||
        scenePoolDeclaresTimeUniform(raw?.materials) ||
        scenePoolDeclaresTimeUniform(raw?.objects) ||
        scenePoolDeclaresTimeUniform(raw?.models) ||
        scenePoolDeclaresTimeUniform(state?.points) ||
        scenePoolDeclaresTimeUniform(state?.materials) ||
        scenePoolDeclaresTimeUniform(state && sceneStateObjects(state));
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
    // Declarative controls and shared transports drive one scene clock.
    // Mirror its state for semantic controls, respect reduced motion, and
    // sleep the render loop while paused.
    function publishSceneAnimationState() {
      const mode = motion.reducedMotion ? "reduced-motion" : (animationPaused ? "paused" : "playing");
      setAttrValue(mount, sceneAttr("animation-state"), mode);
      if (!animationToggle) return;
      setAttrValue(animationToggle, sceneAttr("animation-state"), mode);
      if (motion.reducedMotion) {
        animationToggle.setAttribute("disabled", "disabled");
      } else {
        animationToggle.removeAttribute("disabled");
      }
      animationToggle.setAttribute("aria-pressed", animationPaused ? "true" : "false");
    }
    function onSceneAnimationToggleClick() {
      if (motion.reducedMotion) return;
      handle.setAnimationClock({timeSeconds: clockSeconds, paused: !animationPaused});
    }
    function bindSceneAnimationToggle() {
      if (typeof document === "undefined" || !mount.closest) return;
      const scope = mount.closest("[" + sceneAttr("control-scope") + "]");
      if (!scope || typeof scope.querySelectorAll !== "function") return;
      const toggles = scope.querySelectorAll("[" + sceneAttr("animation-toggle") + "]");
      for (let i = 0; i < toggles.length; i += 1) {
        const candidate = toggles[i];
        const owner = candidate.__gosxScene3DOwner;
        if (owner && owner.m !== mount) continue;
        candidate.__gosxScene3DOwner = sceneMountOwner;
        animationToggle = candidate;
        break;
      }
      if (animationToggle && typeof animationToggle.addEventListener === "function") {
        animationToggle.addEventListener("click", onSceneAnimationToggleClick);
      }
      publishSceneAnimationState();
    }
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
      console.warn("[gosx] Scene3D initial renderer creation failed:", error && error.message ? error.message : error);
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
      console.warn("[gosx] Scene3D could not acquire a renderer");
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
        else fallbackSceneRenderer(reason);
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

    function sceneFrameNowMS(value?: unknown) {
      const now = value == null ? NaN : Number(value);
      if (Number.isFinite(now) && now >= 0) return now;
      return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    }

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
    const SCENE_RENDER_WATCHDOG_INTERVAL_MS = 2000;
    const SCENE_RENDER_STALL_MS = 6500, SCENE_RENDER_PENDING_PIPELINE_STALL_MS = 20000;
    const SCENE_RENDER_FALLBACK_STALL_MS = 12000;
    // SCENE_WEBGPU_FRAME_ERROR_STREAK_THRESHOLD: consecutive erroring WebGPU
    // frames (see 16a-scene-webgpu.js's reportWebGPUFrameError /
    // diagnostics().frameErrorStreak) before checkSceneWebGPUFrameErrorResilience
    // acts. A genuinely persistent failure (memory-tight browser, poisoned
    // post-FX target) blows past this on the very first SCENE_RENDER_WATCHDOG_INTERVAL_MS
    // poll (2s of frames at any real frame rate); the threshold exists to
    // ignore a single transient validation blip, not to add meaningful delay.
    const SCENE_WEBGPU_FRAME_ERROR_STREAK_THRESHOLD = 30;
    // SCENE_WEBGPU_FRAME_ERROR_RESTORE_STREAK_THRESHOLD: consecutive CLEAN
    // WebGPU frames (diagnostics().frameCleanStreak, the complement of
    // frameErrorStreak above) required before checkSceneWebGPUPostFXRestore
    // re-enables a demoted post-FX chain. Deliberately ten times the trip
    // threshold: the trip fires on the FIRST 30-frame bad streak, so a
    // restore threshold anywhere near that would let a borderline scene
    // flap demote/restore every couple of seconds. Requiring 10x the clean
    // frames the trip needed to fail makes oscillation structurally
    // impossible — reaching restore proves the renderer ran clean for ten
    // times longer than it ran broken.
    const SCENE_WEBGPU_FRAME_ERROR_RESTORE_STREAK_THRESHOLD = 300;
    // SCENE_WEBGPU_POSTFX_MAX_DEMOTIONS: after this many demote/restore
    // cycles in one mount's session, stop attempting automatic restore and
    // leave post-FX off for the rest of the session (see
    // checkSceneWebGPUPostFXRestore). A scene that keeps tripping the
    // ladder despite the 10x clean-streak margin above has a problem the
    // ladder cannot fix — a driver bug, or a resource that gets reallocated
    // the same broken way every time — and further cycles would only burn
    // GPU work repeating a fight it keeps losing. Each restore attempt
    // below this cap also requires a progressively longer clean streak
    // (postFXDemotionCount x the base threshold), so a scene has to prove
    // increasing stability to earn each additional restore.
    const SCENE_WEBGPU_POSTFX_MAX_DEMOTIONS = 3;
    let renderWatchdogTimer: any = null;
    let renderWatchdogLastSeq = -1;
    let renderWatchdogLastAt = 0;
    let renderWatchdogLastAdvanceAt = 0;
    let renderWatchdogShaderProgramsRenderer: any = null;
    let renderWatchdogShaderProgramsHighWater: number | null = null;
    let renderWatchdogShaderProgressStopped = false;
    let renderWatchdogRecoveries = 0;
    let renderWatchdogFallbacks = 0, renderWatchdogStallRetries = 0;
    let renderWatchdogSawHidden = false;
    // renderWatchdogDeviceLostInfo: { reason, message, adapterInfo } read off
    // the OLD renderer's diagnostics().deviceLostInfo (see 16a-scene-webgpu.js's
    // lastDeviceLostInfo) the moment recoverSceneWebGPURenderer decides to
    // act. destroy/driver-reset/OOM/internal-error/local-dispose used to all
    // collapse into the single reason string "webgpu-device-lost" with no
    // way to tell them apart in production — this is the detail that lets
    // gosxSceneEmit("render-watchdog-recovery", ...) and the DOM attribute
    // below actually distinguish them.
    let renderWatchdogDeviceLostInfo: any = null;
    // postFXDemotionCount: how many times THIS mount has demoted post-FX
    // this session (see checkSceneWebGPUFrameErrorResilience /
    // checkSceneWebGPUPostFXRestore below). Persists across a WebGPU
    // renderer swap within the same mount (recoverSceneWebGPURenderer
    // constructs a fresh renderer closure whose own postFXForceDisabled
    // starts false, but the SESSION's demotion history — and therefore how
    // hard it has to work to earn the next restore — should not reset with
    // it).
    let postFXDemotionCount = 0;
    let webgpuProbeReadyListener: any = null;

    // Do not voluntarily lose WebGL while the page is hidden/offscreen.
    // A canvas that has owned WebGL generally cannot switch to a 2D context,
    // so forced loss leaves no useful fallback and some browsers restore late.
    let idleContextTimer: any = null;
    let contextVoluntarilyLost = false;
    let voluntaryLoseContextExtension: any = null;
    const graphicsRecovery = createSceneGraphicsRecovery();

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

    function readSceneWebGPUProgress() {
      const progress = renderer && typeof renderer.getFrameProgress === "function" ? renderer.getFrameProgress() : null;
      return { seq: progress?.frameSeq || 0, at: progress?.frameAt || 0 };
    }

    function publishSceneRenderWatchdogState(reason: any, stalledFor: any) {
      setAttrValue(mount, sceneAttr("render-watchdog"), sceneWebGLFallbackOwner === false ? "terminal" : (reason ? "recovering" : "ok"));
      setAttrValue(mount, sceneAttr("render-watchdog-reason"), reason || "");
      setAttrValue(mount, sceneAttr("render-watchdog-stalled-ms"), stalledFor > 0 ? Math.round(stalledFor) : "");
      setAttrValue(mount, sceneAttr("render-watchdog-recoveries"), renderWatchdogRecoveries || "");
      setAttrValue(mount, sceneAttr("render-watchdog-fallbacks"), renderWatchdogFallbacks || "");
      // Published only alongside an active reason (mirrors -reason above) so
      // a screenshot harness can read WHY a webgpu-device-lost recovery
      // happened without needing telemetry — see renderWatchdogDeviceLostInfo.
      setAttrValue(mount, sceneAttr("webgpu-device-lost-reason"),
        reason && renderWatchdogDeviceLostInfo ? renderWatchdogDeviceLostInfo.reason || "" : "");
    }
    function rendererReportsWebGPUFailure(diagnostics: any) {
      if (!diagnostics) return "";
      if (diagnostics.pipelineCoreError) return "webgpu-pipeline-failed";
      if (diagnostics.deviceLost) {
        return "webgpu-device-lost";
      }
      if (diagnostics.initFailed) {
        return "webgpu-init-failed";
      }
      if (diagnostics.ready === false) {
        return "webgpu-not-ready";
      }
      return "";
    }

    function terminalSceneWebGPURecovery(reason: any) {
      sceneWebGLFallbackOwner = false;
      applySceneRendererState(mount, { kind: "unsupported" }, sceneDebugAttr(mount, sceneAttr("renderer-fallback")) || reason, []);
      setAttrValue(mount, readyAttr, "false");
      if (authoredFallback.element) { authoredFallback.show(); canvas.hidden = true; }
      publishSceneRenderWatchdogState(reason, 0);
    }

    function recoverSceneWebGPURenderer(reason: any, stalledFor: any, forceFallback: any, nativeOnly?: any) {
      renderWatchdogRecoveries += 1;
      const recoveryReason = reason || "webgpu-render-stall";
      // Read the OLD renderer's loss detail before it gets swapped away
      // below (see 16a-scene-webgpu.js's lastDeviceLostInfo / diagnostics()
      // .deviceLostInfo, and adapterInfo, which diagnostics() already
      // carries through from the shared probe snapshot).
      const priorDiagnostics = renderer && typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
      const priorLostInfo = priorDiagnostics?.deviceLostInfo;
      renderWatchdogDeviceLostInfo = priorLostInfo ? {
        reason: priorLostInfo.reason || "",
        message: priorLostInfo.message || "",
        adapterInfo: (priorDiagnostics && priorDiagnostics.adapterInfo) || null,
      } : null;
      publishSceneRenderWatchdogState(recoveryReason, stalledFor || 0);
      if (recoveryReason === "webgpu-device-lost") sceneDispatchGraphicsReset(mount, graphicsRecovery, "lost", "webgpu", recoveryReason, renderWatchdogDeviceLostInfo ? renderWatchdogDeviceLostInfo.reason : "");
      gosxSceneEmit("warn", "render-watchdog-recovery", {
        rendererKind: renderer?.kind || "",
        reason: recoveryReason,
        stalledForMS: Math.round(stalledFor || 0),
        recoveryCount: renderWatchdogRecoveries,
        forceFallback: !!forceFallback,
        deviceLostReason: renderWatchdogDeviceLostInfo ? renderWatchdogDeviceLostInfo.reason : "",
        deviceLostMessage: renderWatchdogDeviceLostInfo ? renderWatchdogDeviceLostInfo.message : "",
        adapterInfo: renderWatchdogDeviceLostInfo ? renderWatchdogDeviceLostInfo.adapterInfo : null,
      });
      cancelFrame();
      cancelScheduledRender();
      viewportDirty = true;
      if (!forceFallback && renderer && renderer.kind === "webgpu") {
        const recreated = createSceneRenderer(canvas, props, capability);
        const nextRenderer = recreated?.renderer;
        if (nextRenderer && nextRenderer.kind === "webgpu" && nextRenderer !== renderer) {
          if (swapRenderer(nextRenderer, recoveryReason)) {
            if (nativeOnly) {
              sceneWebGLFallbackOwner = !sceneWebGLFallbackOwner ? 0 : null;
              setAttrValue(mount, readyAttr, "true");
              publishSceneRenderWatchdogState("", 0);
            }
            renderLatestSceneBundle(recoveryReason);
            scheduleRenderWithViewport(recoveryReason);
            return true;
          }
        } else if (nextRenderer && nextRenderer !== renderer && typeof nextRenderer.dispose === "function") {
          nextRenderer.dispose();
        }
      }
      if (nativeOnly) {
        if (sceneWebGLFallbackOwner === false) publishSceneRenderWatchdogState("webgpu-device-lost", 0);
        return false;
      }
	    renderWatchdogFallbacks += 1;
	    publishSceneRenderWatchdogState(recoveryReason, stalledFor || 0);
	    if (fallbackSceneRenderer(recoveryReason)) {
        renderLatestSceneBundle(recoveryReason);
        scheduleRenderWithViewport(recoveryReason);
        return true;
      }
      if (sceneWebGLFallbackOwner === renderer) return false;
      terminalSceneWebGPURecovery(recoveryReason);
      return false;
    }

    // Persistent frame errors may retry WebGPU on a fresh canvas. Explicit
    // device loss is sticky for this mount; dispose/remount creates the next
    // generation that may use a newly probed device.
    function recoverSceneWebGPUFromWebGLFallback(reason: any) {
      if (disposed || !renderer || renderer.kind !== "webgl") {
        return false;
      }
      // Read the PERSISTENT data-gosx-scene3d-renderer-fallback attribute
      // (set by applySceneRendererState inside swapRenderer), not the
      // sceneRendererLastSwapReason variable that also records this --
      // maybeEmitRenderEmpty reads-and-clears that variable on the very
      // next rendered frame after ANY swap (it needs a one-shot signal for
      // its own render-empty check), so by the time a LATER probe-ready
      // event fires, that variable already reads "" even though this is
      // still, right now, a WebGPU-failure fallback.
      const fallbackReason = sceneDebugAttr(mount, sceneAttr("renderer-fallback"));
      if (fallbackReason === "webgpu-device-lost" ? !sceneWebGPULossReturnAllowed(graphicsRecovery, sceneFrameNowMS(), graphicsRecovery.lossReason) : !sceneFallbackRequiresReplacementCanvas(fallbackReason)) {
        return false;
      }
      const trialCanvas = prepareSceneReplacementCanvas();
      const nextRenderer = createSceneWebGPURendererOrFallback(trialCanvas, sceneWebGPUOptions(props, capability));
      if (!nextRenderer || nextRenderer.kind !== "webgpu") {
        if (nextRenderer && typeof nextRenderer.dispose === "function") {
          nextRenderer.dispose();
        }
        return false;
      }
      const swapReason = reason || "webgpu-probe-recovered";
      commitSceneCanvasReplacement(trialCanvas, swapReason);
      if (!swapRenderer(nextRenderer, swapReason)) {
        return false;
      }
      renderWatchdogRecoveries += 1;
      gosxSceneEmit("warn", "render-watchdog-recovery", {
        rendererKind: "webgl",
        reason: swapReason,
        stalledForMS: 0,
        recoveryCount: renderWatchdogRecoveries,
        forceFallback: false,
      });
      viewportDirty = true;
      renderLatestSceneBundle(swapReason);
      scheduleRenderWithViewport(swapReason);
      return true;
    }

    function handleSceneWebGPUProbeReady() {
      if (disposed || !renderer) {
        return;
      }
      if (renderer.kind === "webgl") {
        recoverSceneWebGPUFromWebGLFallback("webgpu-probe-recovered");
        return;
      }
      if (renderer.kind !== "webgpu") {
        return;
      }
      const diagnostics = typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
      const reason = rendererReportsWebGPUFailure(diagnostics);
      if (!reason) {
        return;
      }
      if (reason === "webgpu-device-lost") {
        if (sceneWebGLFallbackOwner === false || sceneWebGLFallbackOwner === renderer) return;
        recoverSceneWebGPURenderer(reason, 0, !sceneWebGPULossReturnAllowed(graphicsRecovery, sceneFrameNowMS(), diagnostics && diagnostics.deviceLostInfo ? diagnostics.deviceLostInfo.reason : ""));
        return;
      }
      recoverSceneWebGPURenderer("webgpu-probe-recovered", 0, false);
    }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      webgpuProbeReadyListener = handleSceneWebGPUProbeReady;
      window.addEventListener("gosx:scene3d:webgpu-probe-ready", webgpuProbeReadyListener);
    }

    // escalateSceneWebGPUToFallback swaps to the WebGL backend at runtime
    // via the existing fallbackSceneRenderer machinery (same path
    // webgl-context-lost and webgpu-device-lost already use) — a full
    // engine re-mount on the same canvas/mount, no page reload required.
    // Shared by both callers below: a demoted (post-FX already torn down)
    // renderer that is STILL erroring persistently, either read from a
    // fresh diagnostics snapshot or discovered synchronously when
    // disablePostProcessing() itself declines to act.
    function escalateSceneWebGPUToFallback(streak: any, diagnostics: any) {
      gosxSceneEmit("warn", "webgpu-persistent-frame-error-fallback", {
        frameErrorStreak: streak,
        lastError: (diagnostics && diagnostics.lastError) || "",
      });
      if (fallbackSceneRenderer("webgpu-persistent-frame-error")) {
        renderLatestSceneBundle("webgpu-persistent-frame-error");
        scheduleRenderWithViewport("webgpu-persistent-frame-error");
      }
      return true;
    }

    // checkSceneWebGPUPostFXRestore is the RESTORE step of the resilience
    // ladder (see checkSceneWebGPUFrameErrorResilience below) — the way
    // back that disablePostProcessing never had before this change. Called
    // only while diagnostics.postFXDisabled is true and the error streak
    // has NOT crossed the trip threshold this poll (the caller handles that
    // escalation case itself). Re-enables post-FX once the renderer has
    // produced enough consecutive CLEAN frames in a row — see
    // SCENE_WEBGPU_FRAME_ERROR_RESTORE_STREAK_THRESHOLD and
    // SCENE_WEBGPU_POSTFX_MAX_DEMOTIONS above for why the threshold scales
    // with postFXDemotionCount and why restore attempts are capped.
    function checkSceneWebGPUPostFXRestore(diagnostics: any) {
      if (postFXDemotionCount <= 0 || postFXDemotionCount > SCENE_WEBGPU_POSTFX_MAX_DEMOTIONS) {
        return false;
      }
      const cleanStreak = Math.max(0, Math.floor(sceneNumber(diagnostics.frameCleanStreak, 0)));
      const restoreThreshold = SCENE_WEBGPU_FRAME_ERROR_RESTORE_STREAK_THRESHOLD * postFXDemotionCount;
      if (cleanStreak < restoreThreshold) {
        return false;
      }
      if (typeof renderer.enablePostProcessing !== "function" || !renderer.enablePostProcessing()) {
        return false;
      }
      setAttrValue(mount, sceneAttr("webgpu-postfx-demoted"), "");
      gosxSceneEmit("info", "webgpu-postfx-restored", {
        cleanStreak: cleanStreak,
        restoreThreshold: restoreThreshold,
        demotionCount: postFXDemotionCount,
      });
      viewportDirty = true;
      renderLatestSceneBundle("webgpu-postfx-restored");
      scheduleRenderWithViewport("webgpu-postfx-restored");
      return true;
    }

    // checkSceneWebGPUFrameErrorResilience reacts to PERSISTENT per-frame
    // WebGPU validation/OOM errors — the failure mode a stalled-frame-seq
    // watchdog (checkSceneRenderWatchdog below) cannot see, because the
    // render loop keeps completing and advancing frame-seq every frame even
    // though every frame is invalid (a memory-tight browser session that
    // failed to allocate a post-FX/HDR target once and then reused the
    // poisoned resource forever — "Buffer with '' label is invalid" on
    // every frame, black canvas, no recovery).
    //
    // Three-step ladder, cheapest/least-disruptive first:
    //   1. DEMOTE: tear down the post-FX chain (disablePostProcessing) and
    //      retry raw rendering — the base scene without post-FX was fine for
    //      the whole session up to the point post-FX's allocation failed, so
    //      this alone recovers the common case.
    //   2. RESTORE: once a demoted scene runs clean for long enough (see
    //      checkSceneWebGPUPostFXRestore above), re-enable post-FX. This is
    //      the additive "way back" — DEMOTE alone left a scene permanently
    //      without post effects for the rest of the session.
    //   3. FALLBACK: if raw rendering (post-FX already torn down) STILL
    //      errors persistently instead of settling into a clean streak,
    //      escalate to the WebGL backend (escalateSceneWebGPUToFallback).
    // Returns true when it took an action this poll (caller should skip the
    // rest of the stall-detection logic for this cycle).
    function checkSceneWebGPUFrameErrorResilience(diagnostics: any) {
      if (!diagnostics || !renderer || renderer.kind !== "webgpu") {
        return false;
      }
      const streak = Math.max(0, Math.floor(sceneNumber(diagnostics.frameErrorStreak, 0)));
      if (diagnostics.postFXDisabled) {
        if (streak >= SCENE_WEBGPU_FRAME_ERROR_STREAK_THRESHOLD) {
          // Already demoted (post-FX torn down) and STILL erroring
          // persistently — post-FX was not the (sole) problem. Escalate.
          return escalateSceneWebGPUToFallback(streak, diagnostics);
        }
        return checkSceneWebGPUPostFXRestore(diagnostics);
      }
      if (streak < SCENE_WEBGPU_FRAME_ERROR_STREAK_THRESHOLD) {
        return false;
      }
      if (typeof renderer.disablePostProcessing === "function" && renderer.disablePostProcessing()) {
        postFXDemotionCount += 1;
        setAttrValue(mount, sceneAttr("webgpu-postfx-demoted"), "true");
        gosxSceneEmit("warn", "webgpu-postfx-demoted", {
          frameErrorStreak: streak,
          lastError: diagnostics.lastError || "",
          demotionCount: postFXDemotionCount,
        });
        viewportDirty = true;
        renderLatestSceneBundle("webgpu-postfx-demoted");
        scheduleRenderWithViewport("webgpu-postfx-demoted");
        return true;
      }
      // disablePostProcessing() declined even though this diagnostics
      // snapshot read postFXDisabled === false — the renderer's state
      // changed between the read and the call. Treat it the same as the
      // already-demoted-and-still-erroring case above.
      return escalateSceneWebGPUToFallback(streak, diagnostics);
    }

    function checkSceneRenderWatchdog() {
      if (frameDriver.active() || sceneWorkerRoute.ownsCanvas) { renderWatchdogLastAdvanceAt = sceneFrameNowMS(); return; }
      if (disposed || !mount || !renderer) {
        return;
      }
      if (renderer.kind !== "webgpu") {
        checkSceneWebGLLossRecovery();
        return;
      }
      if (sceneWebGLFallbackOwner === false || sceneWebGLFallbackOwner === renderer) return;
      const animation = sceneAnimationState();
      if (!animation.wants || !sceneCanRender()) {
        renderWatchdogLastSeq = -1;
        renderWatchdogLastAt = 0;
        renderWatchdogLastAdvanceAt = 0;
        renderWatchdogShaderProgramsHighWater = null;
        publishSceneRenderWatchdogState("", 0);
        return;
      }
      const now = sceneFrameNowMS();
      // A hidden tab stalls requestAnimationFrame BY DESIGN, and the interval
      // that drives this check is itself throttled while hidden. Counting
      // that time as a stall meant every tab return could fire the watchdog
      // before the first resumed frame presented — swapping in a fresh
      // renderer and replaying the whole scene reveal (entry fades from
      // opacity zero), which read as the page cyclically re-loading. Hidden
      // time resets the baseline instead; a real stall must accumulate its
      // 6.5 seconds entirely while the tab is visible.
      const watchdogHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (watchdogHidden || renderWatchdogSawHidden) {
        renderWatchdogSawHidden = watchdogHidden;
        const hiddenProgress = readSceneWebGPUProgress();
        renderWatchdogLastSeq = hiddenProgress.seq;
        renderWatchdogLastAt = hiddenProgress.at;
        renderWatchdogLastAdvanceAt = now; renderWatchdogStallRetries = 0;
        renderWatchdogShaderProgramsHighWater = null;
        publishSceneRenderWatchdogState("", 0);
        return;
      }
      const progress = readSceneWebGPUProgress();
      const diagnostics = typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
      const failureReason = rendererReportsWebGPUFailure(diagnostics);
      if (failureReason) {
        if (!sceneWebGPULossAwaitsReprobe(graphicsRecovery, failureReason, now)) recoverSceneWebGPURenderer(failureReason, 0, true);
        return;
      }
      if (checkSceneWebGPUFrameErrorResilience(diagnostics)) {
        return;
      }
      if (renderWatchdogShaderProgramsRenderer !== renderer) {
        renderWatchdogShaderProgramsRenderer = renderer;
        renderWatchdogShaderProgramsHighWater = null;
        renderWatchdogShaderProgressStopped = false;
      }
      if (progress.seq !== 0 || progress.at !== 0) {
        renderWatchdogShaderProgressStopped = true;
      } else if (!renderWatchdogShaderProgressStopped && typeof renderer.shaderPrograms === "function") {
        let total = NaN, pending = NaN;
        try {
          const counts = renderer.shaderPrograms();
          total = Number(counts?.total);
          pending = Number(counts?.pending);
        } catch (_e) {}
        const completed = total - pending;
        if (Number.isFinite(completed)) {
          if (renderWatchdogShaderProgramsHighWater === null) {
            renderWatchdogShaderProgramsHighWater = completed;
          } else if (completed > renderWatchdogShaderProgramsHighWater) {
            renderWatchdogShaderProgramsHighWater = completed;
            renderWatchdogLastAdvanceAt = now;
            publishSceneRenderWatchdogState("", 0);
            return;
          }
        }
      }
      if (progress.seq > renderWatchdogLastSeq || progress.at > renderWatchdogLastAt) {
        renderWatchdogLastSeq = progress.seq;
        renderWatchdogLastAt = progress.at;
        renderWatchdogLastAdvanceAt = now; if (progress.seq > 0) renderWatchdogStallRetries = 0;
        renderWatchdogDeviceLostInfo = null;
        publishSceneRenderWatchdogState("", 0);
        return;
      }
      if (renderWatchdogLastAdvanceAt <= 0) {
        renderWatchdogLastAdvanceAt = now;
        renderWatchdogLastSeq = progress.seq;
        renderWatchdogLastAt = progress.at;
        return;
      }
      const stalledFor = now - renderWatchdogLastAdvanceAt;
      if (stalledFor < (progress.seq === 0 && Number(diagnostics?.pipelinePending || 0) > 0 ? SCENE_RENDER_PENDING_PIPELINE_STALL_MS : SCENE_RENDER_STALL_MS)) return;
      const reason = progress.seq > 0 || progress.at > 0 ? "webgpu-render-stall" : "webgpu-render-not-started";
      const forceFallback = stalledFor >= SCENE_RENDER_FALLBACK_STALL_MS || renderWatchdogStallRetries++ >= 1;
      if (recoverSceneWebGPURenderer(reason, stalledFor, forceFallback, false)) {
        renderWatchdogLastAdvanceAt = now;
      }
    }

    function startSceneRenderWatchdog() {
      if (renderWatchdogTimer != null || typeof setInterval !== "function") {
        return;
      }
      const now = sceneFrameNowMS();
      const progress = readSceneWebGPUProgress();
      renderWatchdogLastSeq = progress.seq;
      renderWatchdogLastAt = progress.at;
      renderWatchdogLastAdvanceAt = now;
      publishSceneRenderWatchdogState("", 0);
      renderWatchdogTimer = setInterval(checkSceneRenderWatchdog, SCENE_RENDER_WATCHDOG_INTERVAL_MS);
    }

    function stopSceneRenderWatchdog() {
      if (renderWatchdogTimer != null) {
        clearInterval(renderWatchdogTimer);
        renderWatchdogTimer = null;
      }
    }

    function scheduleIdleContextRelease() {
      clearIdleContextRelease();
      if (disposed || contextVoluntarilyLost || !renderer || typeof renderer.setLifecycle !== "function") return;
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

    // Watchdog for voluntary-restore: Chrome does NOT always fire
    // `webglcontextrestored` after a voluntary `ext.restoreContext()` call,
    // particularly when the tab was foregrounded but the scene was briefly
    // off-viewport when the idle timer fired. The restore event never lands,
    // the lost stub stays installed, and the canvas is permanently black
    // until navigation. This watchdog force-invokes the restore path if the
    // browser event hasn't fired within WEBGL_VOLUNTARY_RESTORE_WATCHDOG_MS.
    const WEBGL_VOLUNTARY_RESTORE_WATCHDOG_MS = 2000;
    let voluntaryRestoreWatchdogTimer: any = null;
    let voluntaryRestorePending = false;

    function clearVoluntaryRestoreWatchdog() {
      if (voluntaryRestoreWatchdogTimer != null) {
        clearTimeout(voluntaryRestoreWatchdogTimer);
        voluntaryRestoreWatchdogTimer = null;
      }
      voluntaryRestorePending = false;
    }

    function restoreVoluntarilyLostContext() {
      if (!contextVoluntarilyLost) return;
      contextVoluntarilyLost = false;
      voluntaryRestorePending = true;
      let requested = false;
      let restoreExt = voluntaryLoseContextExtension;
      voluntaryLoseContextExtension = null;
      try {
        if (!restoreExt) {
          const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
          restoreExt = gl && typeof gl.getExtension === "function"
            ? gl.getExtension("WEBGL_lose_context")
            : null;
        }
        if (restoreExt && typeof restoreExt.restoreContext === "function") {
          restoreExt.restoreContext();
          requested = true;
        }
      } catch (_e) { /* let the browser handle it */ }
      gosxSceneEmit("info", "webgl-voluntary-restore-requested", {
        requested: requested,
      });
      if (voluntaryRestoreWatchdogTimer != null) {
        clearTimeout(voluntaryRestoreWatchdogTimer);
      }
      voluntaryRestoreWatchdogTimer = setTimeout(function () {
        voluntaryRestoreWatchdogTimer = null;
        if (!voluntaryRestorePending || disposed) {
          return;
        }
        voluntaryRestorePending = false;
        gosxSceneEmit("warn", "webgl-voluntary-restore-watchdog", {
          rendererKind: renderer?.kind || "",
          forcing: true,
        });
        if (!renderer || renderer.kind === "webgl") {
          // Either the event already fired and wired things up, or we lost
          // the mount — either way, nothing to force.
          return;
        }
        // Event didn't land. Force the restore path directly. Mirrors
        // onWebGLContextRestored without touching contextVoluntarilyLost
        // (already cleared above).
        const swapped = restoreSceneWebGLRenderer("webgl-voluntary-restore-forced");
        if (swapped) {
          viewportDirty = true;
          scheduleRender("webgl-voluntary-restore-forced");
        }
        gosxSceneEmit(swapped ? "info" : "error", "webgl-voluntary-restore-forced", {
          swapped: swapped,
        });
      }, WEBGL_VOLUNTARY_RESTORE_WATCHDOG_MS);
    }

    // Watchdog-driven recovery for a WebGL-preferring scene stuck without
    // its GPU backend. Two ways to get stuck for good, both real on content
    // routes (fixed-position ForceWebGL starfields):
    //   - An involuntary context loss installs the "lost" stub and recovery
    //     then waits on `webglcontextrestored` — an event Chrome only
    //     guarantees when IT chooses to restore. After a GPU process crash
    //     the page is expected to rebuild on its own; nothing here did.
    //   - The loss ladder swapped in the Canvas2D stand-in. In a real
    //     browser the original canvas is context-tainted, so the stand-in
    //     lives on a REPLACEMENT canvas and commitSceneCanvasReplacement
    //     detached the original's listeners — a later restored event on the
    //     original canvas has no audience, and nothing retries WebGL.
    // The poll retries a real WebGL renderer with capped, backed-off
    // attempts whenever such a scene is visible: first on the current
    // canvas, then on a fresh replacement canvas (a 2d-tainted stand-in can
    // never hand back a webgl context). Also covers a transient failure of
    // the INITIAL WebGL context creation, which used to settle on Canvas2D
    // permanently.
    const SCENE_WEBGL_RECOVERY_BASE_DELAY_MS = 4000;
    const SCENE_WEBGL_RECOVERY_MAX_DELAY_MS = 32000;
    const SCENE_WEBGL_RECOVERY_MAX_ATTEMPTS = 4;
    let webglRecoveryEligibleSince = 0;
    let webglRecoveryAttempts = 0;
    let webglRecoveryNextDelayMS = SCENE_WEBGL_RECOVERY_BASE_DELAY_MS;

    function sceneWebGLLossRecoveryWanted() {
      if (!renderer || (renderer.kind !== "lost" && renderer.kind !== "canvas")) {
        return false;
      }
      const webglPreference = sceneCapabilityWebGLPreference(props, capability);
      if (!(webglPreference === "prefer" || webglPreference === "force")) {
        return false;
      }
      if (!sceneBackendCapsAllowsKind(sceneBackendCapsOf(props), "webgl")) {
        return false;
      }
      // The chunk-loading ladder owns the not-yet-fetched case.
      return !!sceneWebGLRendererFactory();
    }

    function checkSceneWebGLLossRecovery() {
      if (!sceneWebGLLossRecoveryWanted()) {
        webglRecoveryEligibleSince = 0;
        webglRecoveryAttempts = 0;
        webglRecoveryNextDelayMS = SCENE_WEBGL_RECOVERY_BASE_DELAY_MS;
        return;
      }
      // Mirror the WebGPU stall watchdog's hidden-tab rule: attempts spend
      // only while the tab is visible and the scene can render, so a long
      // background stay cannot exhaust the attempt budget unseen.
      const recoveryHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (recoveryHidden || !sceneCanRender()) {
        webglRecoveryEligibleSince = 0;
        return;
      }
      if (webglRecoveryAttempts >= SCENE_WEBGL_RECOVERY_MAX_ATTEMPTS) {
        return;
      }
      const now = sceneFrameNowMS();
      if (webglRecoveryEligibleSince <= 0) {
        webglRecoveryEligibleSince = now;
        return;
      }
      if (now - webglRecoveryEligibleSince < webglRecoveryNextDelayMS) {
        return;
      }
      webglRecoveryEligibleSince = now;
      webglRecoveryAttempts += 1;
      webglRecoveryNextDelayMS = Math.min(webglRecoveryNextDelayMS * 2, SCENE_WEBGL_RECOVERY_MAX_DELAY_MS);
      // A canvas whose context is still lost hands back the SAME lost
      // context from getContext — building on it would "succeed" into a
      // renderer that draws nothing and disarm this watchdog. Probe first;
      // a dead or foreign-typed context forces the replacement-canvas path.
      let currentCanvasUsable = true;
      try {
        const currentGL = canvas && typeof canvas.getContext === "function"
          ? (canvas.getContext("webgl2") || canvas.getContext("webgl"))
          : null;
        currentCanvasUsable = !!currentGL
          && !(typeof currentGL.isContextLost === "function" && currentGL.isContextLost());
      } catch (_e) {
        currentCanvasUsable = false;
      }
      let recovered = null;
      if (currentCanvasUsable) {
        recovered = createFallbackSceneWebGLRenderer("webgl-loss-recovery");
      } else {
        const nextCanvas = prepareSceneReplacementCanvas();
        const result = createSceneWebGLResult(nextCanvas, props, capability, "webgl-loss-recovery");
        recovered = result && result.renderer ? { canvas: nextCanvas, result: result } : null;
      }
      const webglRenderer = recovered && recovered.result ? recovered.result.renderer : null;
      if (webglRenderer) {
        if (recovered.canvas !== canvas) {
          commitSceneCanvasReplacement(recovered.canvas, "webgl-loss-recovery");
        }
        if (swapRenderer(webglRenderer, "")) {
          gosxSceneEmit("info", "webgl-loss-recovered", {
            attempts: webglRecoveryAttempts,
          });
          webglRecoveryEligibleSince = 0;
          webglRecoveryAttempts = 0;
          webglRecoveryNextDelayMS = SCENE_WEBGL_RECOVERY_BASE_DELAY_MS;
          viewportDirty = true;
          renderLatestSceneBundle("webgl-loss-recovery");
          scheduleRenderWithViewport("webgl-loss-recovery");
          return;
        }
        if (typeof webglRenderer.dispose === "function") {
          webglRenderer.dispose();
        }
      }
      gosxSceneEmit("warn", "webgl-loss-recovery-attempt-failed", {
        attempt: webglRecoveryAttempts,
        max: SCENE_WEBGL_RECOVERY_MAX_ATTEMPTS,
      });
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

    // Adaptive frame pacing ("vsync-divisor", opt-in via props.framePacing).
    // See the sceneFramePacing* pure helpers defined after this factory
    // closure for the actual decision math; everything here is mutable
    // per-mount state plus the glue that feeds real rAF ticks and render
    // costs into them. framePacingEnabled is resolved once at mount time
    // from the authored prop and never changes for this mount's lifetime,
    // so a scene that never sets the prop pays one string comparison and
    // then never touches any of the rest -- scheduleNextAnimationFrame's
    // default frame-cap gate below handles the clock phase.
    const framePacingMode = typeof (props && props.framePacing) === "string" ? props.framePacing.trim() : "";
    const framePacingEnabled = framePacingMode === "vsync-divisor";
    let framePacingTick1 = 0;
    let framePacingTick2 = 0;
    let framePacingTick3 = 0;
    let framePacingVsyncMS = 0;
    let framePacingCostMS = 0;
    let framePacingActiveK = 1;
    let framePacingPendingK = 1;
    let framePacingPendingStreak = 0;
    let framePacingTicksSinceRender = 0;

    // publishSceneFramePacingState mirrors the governor's own state onto the
    // mount as data-gosx-scene3d-frame-pacing* attributes -- the QA/telemetry
    // surface window.__gosx_scene3d_telemetry reads (see mount-telemetry.ts).
    // A disabled mount (the default) never calls this, so it never gains
    // these attributes.
    function publishSceneFramePacingState() {
      setAttrValue(mount, sceneAttr("frame-pacing"), framePacingMode);
      setAttrValue(mount, sceneAttr("frame-pacing-k"), String(framePacingActiveK));
      setAttrValue(mount, sceneAttr("frame-pacing-vsync-ms"), framePacingVsyncMS > 0 ? framePacingVsyncMS.toFixed(2) : "");
      setAttrValue(mount, sceneAttr("frame-pacing-cost-ms"), framePacingCostMS > 0 ? framePacingCostMS.toFixed(2) : "");
    }

    let sceneActiveInputUntil = 0;
    function sceneAnimationFrameIntervalMS(reason: any) {
      var interval = sceneNumber(props && props.frameIntervalMS, 0);
      if (!(interval > 0)) {
        var fps = sceneNumber(props && props.maxFrameRate, 0);
        if (!(fps > 0)) {
          fps = sceneNumber(props && props.maxFPS, 0);
        }
        if (fps > 0) {
          interval = 1000 / Math.min(240, Math.max(1, fps));
        }
      }
      // The default cap applies only to ambient work. Interactive simulation,
      // transitions and the shared input window keep the display cadence.
      if (!(interval > 0)) {
        var activeUntil = Math.max(sceneActiveInputUntil, sceneNumber(sceneState._scrollCamera?._activeInputUntil, 0));
        var ambient = /^(auto-rotate|clouds|point-spin|material-clock|material-motion|(?:object|label|sprite|html)-animation)$/.test(reason);
        if (ambient && activeUntil < sceneNowMilliseconds() && !(sceneState._gosxMotionController && sceneState._gosxMotionController.active)) interval = 1000 / 60;
      }
      // Scroll-driven camera scenes need to track the display while input is
      // active even when their idle animation is intentionally capped (for
      // example, the galaxy runs at 30fps between interactions). The scroll
      // cadence is opt-in so existing scenes retain their authored budget;
      // after the runtime's short active-input window expires, the normal
      // interval is restored automatically. This keeps the GPU quiet at rest
      // without letting a wheel/trackpad outrun the camera between frames.
      var scrollCamera = sceneState && sceneState._scrollCamera;
      var scrollFrameRate = sceneNumber(props && props.scrollFrameRate, 0);
      var activeInputUntil = sceneNumber(scrollCamera && scrollCamera._activeInputUntil, 0);
      if (scrollFrameRate > 0 && activeInputUntil >= sceneNowMilliseconds()) {
        var scrollInterval = 1000 / Math.min(240, Math.max(1, scrollFrameRate));
        if (!(interval > 0) || scrollInterval < interval) {
          interval = scrollInterval;
        }
      }
      return interval > 0 ? Math.max(1, interval) : 0;
    }

    // Guarded animation-chain scheduler. Eager refreshes may still render
    // promptly; the continuous chain stays single-owner and honors maxFrameRate.
    function scheduleNextAnimationFrame() {
      if (disposed || frameDriver.active()) return;
      if (sceneWebGLFallbackOwner === false || sceneWebGLFallbackOwner === renderer) { cancelFrame(); return; }
      const animation = sceneAnimationState();
      if (!animation.wants || !sceneCanRender()) { if (sceneFrameRegistration) sceneFrameRegistration.setActive(false); if (frameHandle === -1) frameHandle = 0; applySceneRenderLoopState(animation.reason); return; }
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
        if (scheduledRender && !passiveScheduled && animation.reason === "frame-hook" && sceneWebGPUInFlightBusy(renderer)) { renderHandle = -1; scheduleNextAnimationFrame(); return; }

        if (scheduledRender && !passiveScheduled) { if (typeof now === "number") lastAnimationFrameAt = now; renderFrame(now, lastRenderReason || "refresh"); return; }
        if (sceneWebGPUInFlightBusy(renderer)) { scheduleNextAnimationFrame(); return; }
        if (animation.wants && framePacingEnabled) {
          var rawTickDeltaMS = lastAnimationFrameAt > 0 && typeof now === "number" ? Math.max(0, now - lastAnimationFrameAt) : 0;
          if (typeof now === "number") {
            lastAnimationFrameAt = now;
          }
          framePacingTick3 = framePacingTick2;
          framePacingTick2 = framePacingTick1;
          framePacingTick1 = rawTickDeltaMS;
          var vsyncSampleMS = sceneFramePacingMedianOf3(framePacingTick1, framePacingTick2, framePacingTick3);
          var advanced = sceneFramePacingAdvanceOnTick(vsyncSampleMS, framePacingVsyncMS, framePacingCostMS, framePacingActiveK, framePacingPendingK, framePacingPendingStreak, framePacingTicksSinceRender, sceneAnimationFrameIntervalMS(""));
          framePacingVsyncMS = advanced.vsyncEstimateMS;
          framePacingActiveK = advanced.activeK;
          framePacingPendingK = advanced.pendingK;
          framePacingPendingStreak = advanced.pendingStreak;
          framePacingTicksSinceRender = advanced.ticksSinceRender;
          publishSceneFramePacingState();
          if (!advanced.shouldRender) {
            scheduleNextAnimationFrame();
            return;
          }
          var framePacingRenderStartMS = typeof performance !== "undefined" && performance.now ? performance.now() : now;
          renderFrame(now, "frame-pacing");
          var framePacingRenderEndMS = typeof performance !== "undefined" && performance.now ? performance.now() : framePacingRenderStartMS;
          framePacingCostMS = sceneFramePacingBlendCost(framePacingCostMS, Math.max(0, framePacingRenderEndMS - framePacingRenderStartMS));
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
	    let sceneRendererRecentlySwapped = false;
	    let sceneRendererLastSwapReason = "";
	    let sceneControlHandle: any = null;
	    let dragHandle: any = null;
	    let gizmoDragHandle: any = null;
	    let pickHandle: any = null;
        let releaseControllerPickBridge: any = null;
	    let latestScenePickDetail: any = null;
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
      renderWatchdogLastSeq = -1;
      renderWatchdogLastAt = 0;
      renderWatchdogLastAdvanceAt = sceneFrameNowMS();
      sceneGraphicsRecoverySwap(mount, adaptiveQuality, graphicsRecovery, nextRenderer.kind, fallbackReason || "");
      if (previous && previous !== renderer && typeof previous.dispose === "function") {
        previous.dispose();
      }
      sceneRendererRecentlySwapped = true;
      sceneRendererLastSwapReason = fallbackReason || "";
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
	      if (domRegionTracker) domRegionTracker.schedule();
	      renderSceneLayers(); reinstallSceneCanvasInteractionHandles(reason || "canvas-replaced");
	      gosxSceneEmit("info", "renderer-canvas-replaced", { reason: reason || "" });
	      return true;
	    }

    // WebGL fallback owner: null = idle, 0 = settled, false = terminal, or the
    // renderer generation owning a pending fetch (so stale completions lose).
    let sceneWebGLFallbackOwner: object | 0 | false | null = sceneWebGLRendererFactory() ? 0 : null;

    function settleSceneWebGLFallback(reason: string, owner: typeof renderer, error?: Error) {
      if (disposed || owner !== renderer || sceneWebGLFallbackOwner !== owner) return;
      sceneWebGLFallbackOwner = 0;
      if (error) {
        gosxSceneEmit("warn", "webgl-fallback-chunk-failed", {
          reason: reason || "", error: error && error.message ? String(error.message) : String(error || ""),
        });
      }
      if (fallbackSceneRenderer(reason)) {
        renderLatestSceneBundle(reason); scheduleRenderWithViewport(reason);
        return;
      }
      terminalSceneWebGPURecovery(reason);
      if (!error) gosxSceneEmit("warn", "webgl-fallback-chunk-unusable", { reason: reason || "" });
    }

    // Lazily load the WebGL rung without reviving the condemned WebGPU renderer.
    // The generation owner makes stale completions inert and bounds the fetch.
    function deferSceneWebGLFallback(reason: any) {
      if (sceneWebGLFallbackOwner !== null) {
        return false;
      }
      const owner = sceneWebGLFallbackOwner = renderer;
      gosxSceneEmit("info", "webgl-fallback-chunk-fetch", { reason: reason || "" });
      ensureWebGLFeatureLoaded().then(function() { settleSceneWebGLFallback(reason, owner); })
        .catch(function(error: any) { settleSceneWebGLFallback(reason, owner, error); });
      return true;
    }

	    function createFallbackSceneWebGLRenderer(reason: string, fallbackProps = props) {
	      const useReplacementCanvas = sceneFallbackRequiresReplacementCanvas(reason);
	      if (!useReplacementCanvas) {
	        const currentResult = createSceneWebGLResult(canvas, fallbackProps, capability, reason || "webgl-fallback");
	        if (currentResult && currentResult.renderer) {
	          return {
	            canvas: canvas,
	            result: currentResult,
	          };
	        }
	      }
	      const nextCanvas = prepareSceneReplacementCanvas();
	      const result = createSceneWebGLResult(nextCanvas, fallbackProps, capability, reason || "webgl-fallback");
	      if (!result || !result.renderer) {
	        return null;
	      }
	      return {
	        canvas: nextCanvas,
	        result: result,
	      };
	    }

	    function getFallbackCanvas2D(reason: any) {
	      const useReplacementCanvas = sceneFallbackRequiresReplacementCanvas(reason);
	      if (!useReplacementCanvas) {
	        const current2d = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
	        if (current2d) {
	          return {
	            canvas: canvas,
	            ctx2d: current2d,
	          };
	        }
	      }
	      const nextCanvas = prepareSceneReplacementCanvas();
	      const ctx2d = typeof nextCanvas.getContext === "function" ? nextCanvas.getContext("2d") : null;
	      if (!ctx2d) {
	        gosxSceneEmit("warn", "renderer-fallback-unavailable", { reason: reason || "" });
	        return null;
	      }
	      return {
	        canvas: nextCanvas,
	        ctx2d: ctx2d,
	      };
	    }

            function fallbackSceneRenderer(reason: any) {
              const fallbackReason = reason || "webgl-unavailable";
              const fallbackProps = sceneFallbackProps(props, sceneState, fallbackReason);
              const backendCaps = sceneBackendCapsOf(props);
              const allowWebGLFallback = sceneBackendCapsAllowsKind(backendCaps, "webgl");
              // __gosx_scene3d_require_gpu (see /docs/debugging-scene3d on the
              // gosx-docs site) lets a capture harness refuse the Canvas2D swap
              // outright, without touching the production DefaultPolicy. It only
              // removes the Canvas2D fallback below -- the WebGL fallback attempt
              // right after this block still runs, because WebGL is a real GPU
              // backend too.
              const requireGPUOnly = typeof window !== "undefined" && window.__gosx_scene3d_require_gpu === true;
              const allowCanvasFallback = sceneBackendCapsAllowsKind(backendCaps, "canvas2d") && !requireGPUOnly;
              const preferCanvasFallback = fallbackReason === "environment-constrained" || fallbackReason === "webgl-context-lost";
              if (!preferCanvasFallback && allowWebGLFallback) {
                // WebGL ships as a lazily fetched chunk. Fetch it before the
                // ladder gives up on this rung, otherwise a WebGPU device loss
                // would drop straight to canvas2d.
                if (!sceneWebGLRendererFactory() && deferSceneWebGLFallback(fallbackReason)) {
                  return false;
                }
                const webglFallback = createFallbackSceneWebGLRenderer(fallbackReason, fallbackProps);
                if (webglFallback && webglFallback.result && webglFallback.result.renderer) {
                  if (webglFallback.canvas !== canvas) {
                    commitSceneCanvasReplacement(webglFallback.canvas, fallbackReason);
                  }
                  return swapRenderer(webglFallback.result.renderer, fallbackReason);
                }
              }
              if (sceneFirstWaterEntry(fallbackProps)) {
                // Canvas2D and generic WebGL cannot represent the water
                // simulation. Expose the backend failure instead of swapping
                // to a renderer that would produce a plausible-but-blank demo.
                const waterReason = "water-webgl2-unavailable";
                applySceneRendererState(mount, renderer, waterReason, []);
                publishSceneWaterRendererState(mount, sceneState, null, waterReason);
                gosxSceneEmit("warn", "water-renderer-fallback-unavailable", {
                  reason: fallbackReason,
                });
                return false;
              }
              if (!allowWebGLFallback && !allowCanvasFallback) {
                gosxSceneEmit("warn", "renderer-fallback-disallowed", {
                  reason: fallbackReason,
                  capable: backendCaps && Array.isArray(backendCaps.capable) ? backendCaps.capable.slice() : [],
                });
                applySceneRendererState(mount, renderer, fallbackReason || "no-capable-backend", []);
                return false;
              }
              if (sceneRequiresWebGL(props)) {
                gosxSceneEmit("warn", "renderer-fallback-disabled", { reason: reason || "" });
                applySceneRendererState(mount, renderer, reason || "webgl-required", []);
                return false;
              }
              if (!allowCanvasFallback) {
                gosxSceneEmit("warn", "renderer-canvas-fallback-disallowed", {
                  reason: fallbackReason,
                  capable: backendCaps && Array.isArray(backendCaps.capable) ? backendCaps.capable.slice() : [],
                });
                applySceneRendererState(mount, renderer, fallbackReason || "no-capable-backend", []);
                return false;
              }
              const canvas2dFallback = getFallbackCanvas2D(fallbackReason);
              if (!canvas2dFallback) {
                return false;
              }
              if (canvas2dFallback.canvas !== canvas) {
                commitSceneCanvasReplacement(canvas2dFallback.canvas, fallbackReason);
              }
              return swapRenderer(createSceneCanvasRenderer(canvas2dFallback.ctx2d, canvas2dFallback.canvas), fallbackReason);
            }

    function ensureRendererCanCoverBundle(bundle: any) {
      if (!renderer || !bundle) {
        return true;
      }
      if (sceneWebGLFallbackOwner === false || sceneWebGLFallbackOwner === renderer) return false;
      const failureReason = typeof renderer.getFailureReason === "function" ? renderer.getFailureReason() : "";
      if (failureReason) {
        if (renderer.isWaterForced) {
          sceneRequiredShaderFailure = failureReason;
          cancelFrame(); cancelScheduledRender();
          publishSceneWaterRendererState(mount, sceneState, null, failureReason);
          applySceneRendererState(mount, { kind: "unsupported" }, failureReason, []);
          terminalSceneWebGPURecovery(failureReason);
          return false;
        }
        if (fallbackSceneRenderer(failureReason)) scheduleRenderWithViewport(failureReason);
        else if (renderer.kind === "webgpu" && sceneWebGLFallbackOwner !== renderer) terminalSceneWebGPURecovery(failureReason);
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
      return fallbackSceneRenderer("webgpu-feature-gap");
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
      emitRendererWarmup(reason, latestBundle);
      maybeEmitRenderEmpty(latestBundle);
      renderSceneLayers();
      return true;
    }

    // emitRendererWarmup: called once per renderer-swap, after the first
    // render on the new renderer. Reports the bundle inventory the fresh
    // renderer just had to deal with so a silent post-restore black canvas
    // can be narrowed down to a specific resource class (PBR mesh count,
    // instanced mesh count, lights, post-fx, etc.) in the server slog.
    function emitRendererWarmup(reason: any, bundle: any) {
      gosxSceneEmit("info", "renderer-warmup", {
        rendererKind: renderer?.kind || "",
        reason: reason || "",
        bundleMeshObjects: Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0,
        bundleInstancedMeshes: Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes.length : 0,
        bundlePoints: Array.isArray(bundle && bundle.points) ? bundle.points.length : 0,
        bundleLights: Array.isArray(bundle && bundle.lights) ? bundle.lights.length : 0,
        bundleLabels: Array.isArray(bundle && bundle.labels) ? bundle.labels.length : 0,
        bundleSprites: Array.isArray(bundle && bundle.sprites) ? bundle.sprites.length : 0,
        bundleSurfaces: Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces.length : 0,
        bundleComputeParticles: Array.isArray(bundle && bundle.computeParticles) ? bundle.computeParticles.length : 0,
        bundleWorldVertexCount: Number((bundle && bundle.worldVertexCount) || 0),
        bundleVertexCount: Number((bundle && bundle.vertexCount) || 0),
        bundleHasPostFX: Boolean(bundle && bundle.postEffects && Object.keys(bundle.postEffects).length > 0),
      });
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
        voluntary: contextVoluntarilyLost === true,
      });
      sceneDispatchGraphicsReset(mount, graphicsRecovery, "lost", "webgl", "webgl-context-lost");
      // Dispose the live WebGL renderer immediately so its closures release
      // every handle (programs, FBOs, cascade textures, IBL cubemaps,
      // post-fx pipeline) before the browser can re-attach a fresh context
      // to the same canvas. Bypass swapRenderer/fallbackSceneRenderer's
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
      const swapped = fallbackSceneRenderer("webgl-context-lost");
      scheduleRender("webgl-context-lost");
      if (!swapped) {
        const variantScopeChange = replaceSceneModelTextureVariantScope(sceneState, sceneRendererLostStub);
        publishSceneModelTextureVariantContext(mount, variantScopeChange.scope);
        gosxSceneEmit("warn", "webgl-context-lost-no-fallback", {});
      }
    }

    function onWebGLContextRestored() {
      const voluntary = contextVoluntarilyLost === true;
      const watchdogPending = voluntaryRestorePending === true;
      contextVoluntarilyLost = false;
      // Natural event landed — cancel any outstanding voluntary-restore
      // watchdog so we don't force-restore on top of the browser's own work.
      clearVoluntaryRestoreWatchdog();
      const swapped = restoreSceneWebGLRenderer("");
      gosxSceneEmit(swapped ? "info" : "warn", "webgl-context-restored", {
        swapped: swapped,
        voluntary: voluntary,
        watchdogPending: watchdogPending,
      });
      if (swapped) {
        viewportDirty = true;
        scheduleRender("webgl-context-restored");
      }
    }

	    attachSceneCanvasContextListeners(canvas);
    startSceneRenderWatchdog();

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
      if (disposed || sceneWebGLFallbackOwner === false || sceneWebGLFallbackOwner === renderer) {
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
      // The synchronous owner hook is already inside the frame that will draw
      // these writes. Keep its serial/reason bookkeeping above, but do not
      // invalidate the scheduler or schedule a redundant render for this frame.
      if (frameOwner.running) return;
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

    function sceneCSSTransitionWindowMillis(element: any) {
      if (!element || typeof window.getComputedStyle !== "function") {
        return 0;
      }
      let style = null;
      try {
        style = window.getComputedStyle(element);
      } catch (_error) {
        style = null;
      }
      if (!style) {
        return 0;
      }
      const durations = sceneCSSParseTimeList(style.transitionDuration || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("transition-duration") : ""));
      const delays = sceneCSSParseTimeList(style.transitionDelay || (typeof style.getPropertyValue === "function" ? style.getPropertyValue("transition-delay") : ""));
      const length = Math.max(durations.length, delays.length);
      let max = 0;
      for (let index = 0; index < length; index += 1) {
        const duration = durations[index % Math.max(1, durations.length)] || 0;
        const delay = delays[index % Math.max(1, delays.length)] || 0;
        max = Math.max(max, duration + delay);
      }
      return max > 0 ? max + 80 : 0;
    }

    function sceneCSSParseTimeList(value: any) {
      return String(value || "").split(",").map(function(part) {
        const text = part.trim().toLowerCase();
        if (!text) {
          return 0;
        }
        const number = Number.parseFloat(text);
        if (!Number.isFinite(number)) {
          return 0;
        }
        return text.endsWith("ms") ? number : number * 1000;
      });
    }

    function sceneCSSExternalStyleSignatureFromText(value: any) {
      const items = [];
      const parts = String(value || "").split(";");
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const colon = part.indexOf(":");
        if (colon < 0) {
          continue;
        }
        const name = part.slice(0, colon).trim();
        if (!name || name.indexOf("--gosx-") === 0) {
          continue;
        }
        items.push(name + ":" + part.slice(colon + 1).trim());
      }
      items.sort();
      return items.join(";");
    }

    function sceneCSSExternalStyleSignature(element: any) {
      const style = element?.style;
      if (!style) {
        return "";
      }
      const items = [];
      if (typeof style.length === "number" && typeof style.getPropertyValue === "function") {
        for (let index = 0; index < style.length; index += 1) {
          const name = style[index];
          if (!name || String(name).indexOf("--gosx-") === 0) {
            continue;
          }
          items.push(String(name) + ":" + String(style.getPropertyValue(name) || "").trim());
        }
        items.sort();
        return items.join(";");
      }
      return sceneCSSExternalStyleSignatureFromText(style.cssText || "");
    }

    function sceneCSSMutationShouldInvalidate(records: any) {
      let sawRecord = false;
      for (let index = 0; index < (records || []).length; index += 1) {
        const record = records[index];
        if (!record || record.type !== "attributes") {
          continue;
        }
        sawRecord = true;
        const attributeName = String(record.attributeName || "");
        if (attributeName === "class") {
          return true;
        }
        if (attributeName !== "style") {
          return true;
        }
        const previous = sceneCSSExternalStyleSignatureFromText(record.oldValue || "");
        const current = sceneCSSExternalStyleSignature(record.target);
        if (previous !== current) {
          return true;
        }
      }
      return !sawRecord;
    }

    function observeSceneCSSInvalidation() {
      const releases: any[] = [];
      if (typeof MutationObserver === "function") {
        const observer = new MutationObserver(function(records) {
          if (!sceneCSSMutationShouldInvalidate(records)) {
            return;
          }
          markSceneCSSInvalidated("css");
        });
        observer.observe(mount, {
          attributes: true,
          attributeFilter: ["class", "style"],
          attributeOldValue: true,
          subtree: false,
        });
        if (document && document.documentElement && document.documentElement !== mount) {
          observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["class", "style"],
            attributeOldValue: true,
            subtree: false,
          });
        }
        releases.push(function() { observer.disconnect(); });
      }
      if (typeof window.matchMedia === "function") {
        const queries = [
          "(prefers-color-scheme: dark)",
          "(prefers-reduced-motion: reduce)",
          "(prefers-contrast: more)",
          "(prefers-reduced-data: reduce)",
        ];
        for (let index = 0; index < queries.length; index += 1) {
          const query = window.matchMedia(queries[index]);
          const listener = function() {
            markSceneCSSInvalidated("css-media");
          };
          if (query && typeof query.addEventListener === "function") {
            query.addEventListener("change", listener);
            releases.push(function(q, l) {
              return function() { q.removeEventListener("change", l); };
            }(query, listener));
          } else if (query && typeof query.addListener === "function") {
            query.addListener(listener);
            releases.push(function(q, l) {
              return function() { q.removeListener(l); };
            }(query, listener));
          }
        }
      }
      return function releaseSceneCSSInvalidation() {
        for (let index = 0; index < releases.length; index += 1) {
          releases[index]();
        }
      };
    }
    function readSceneSourceCamera() {
      if (latestBundle && latestBundle.driverCamera) {
        return sceneState.camera; // the driver's camera is not the page's
      }
      if (latestBundle && latestBundle.sourceCamera) {
        return latestBundle.sourceCamera;
      }
      if (latestBundle && latestBundle.camera) {
        return latestBundle.camera;
      }
      return sceneState.camera;
    }
	    function disposeSceneCanvasInteractionHandles() {
          if (releaseControllerPickBridge) releaseControllerPickBridge();
          releaseControllerPickBridge = null;
	      if (dragHandle && typeof dragHandle.dispose === "function") {
	        dragHandle.dispose();
	      }
	      if (pickHandle && typeof pickHandle.dispose === "function") {
	        pickHandle.dispose();
	      }
	      if (sceneControlHandle && typeof sceneControlHandle.dispose === "function") {
	        sceneControlHandle.dispose();
	      }
	      sceneControlHandle = null;
	      dragHandle = null;
	      if (gizmoDragHandle && typeof gizmoDragHandle.dispose === "function") {
	        gizmoDragHandle.dispose();
	      }
	      gizmoDragHandle = null;
	      pickHandle = null;
	    }
	    function installSceneCanvasInteractionHandles() {
          releaseControllerPickBridge = setupSceneControllerPickBridge(mount, canvas, () => viewport, () => latestBundle);
	      pickHandle = setupScenePickInteractions(canvas, props, function() {
	        return viewport;
	      }, function() {
	        return latestBundle;
	      }, function(detail: any) {
	        latestScenePickDetail = detail ? sceneDebugClone(detail, 4, undefined) : null;
	        overlay.pointer(latestBundle, detail);
	        ctx.emit("scene-interaction", detail);
	        if (mount && typeof mount.dispatchEvent === "function") {
	          const inputDetail = { kind: "pick", input: detail ? sceneDebugClone(detail, 4, undefined) : null };
	          const inputEvent = typeof CustomEvent === "function"
	            ? new CustomEvent("gosx:scene3d:input", { detail: inputDetail, bubbles: true })
	            : { type: "gosx:scene3d:input", detail: inputDetail };
	          mount.dispatchEvent(inputEvent);
	        }
	      }, sceneFocusEnabled.call(null, sceneState), sceneFocusPointerHandler.call(null, sceneFocusProxies));
	      // Gizmo drags own pointer-down near an active TransformControls form.
	      // Registered before the camera controls so stopImmediatePropagation can
	      // reserve the gesture; presses away from the gizmo fall through.
	      gizmoDragHandle = setupSceneGizmoDragInteractions(canvas, props, function() {
	        return viewport;
	      }, function() {
	        return latestBundle;
	      }, function() {
	        if (!lastAppliedSelectionID || !lastAppliedGizmoMode) return null;
	        const objects = sceneStateObjects(sceneState);
	        let target = null;
	        for (let i = 0; i < objects.length; i++) {
	          if (objects[i].id === lastAppliedSelectionID) { target = objects[i]; break; }
	        }
	        if (!target) return null;
	        const anchor = sceneGizmoTargetAnchor(target);
	        return { targetID: lastAppliedSelectionID, mode: lastAppliedGizmoMode, anchor: anchor };
	      }, function(payload: any) {
	        if (payload && payload.phase !== "start" && payload.mode === "translate" && payload.position) {
	          applySceneObjectPatch(sceneState, payload.target, { x: payload.position.x, y: payload.position.y, z: payload.position.z });
	          syncMountedSceneGizmoHelpers();
	          scheduleRender("gizmo-drag");
	        }
	        if (typeof props.gizmoOutputSignal === "string" && props.gizmoOutputSignal) {
	          queueInputSignal(props.gizmoOutputSignal, payload);
	        }
	        if (mount && typeof mount.dispatchEvent === "function") {
	          const gizmoDetail = { kind: "gizmo-commit", input: payload };
	          const gizmoEvent = typeof CustomEvent === "function"
	            ? new CustomEvent("gosx:scene3d:input", { detail: gizmoDetail, bubbles: true })
	            : { type: "gosx:scene3d:input", detail: gizmoDetail };
	          mount.dispatchEvent(gizmoEvent);
	        }
	      });
	      // Picking owns pointer-down on authored targets. Register it before
	      // orbit controls so preventDefault can reserve the gesture; background
	      // drags still fall through to camera navigation.
	      sceneControlHandle = setupSceneBuiltInControls(canvas, props, function() {
	        return viewport;
	      }, readSceneSourceCamera, scheduleRender, sceneState);
	      dragHandle = sceneControlHandle.controller
	        ? { dispose() {} }
	        : setupSceneDragInteractions(canvas, props, function() {
	          return viewport;
	        }, function() {
	          return latestBundle;
	        });
	    }

	    function reinstallSceneCanvasInteractionHandles(reason: any) {
	      disposeSceneCanvasInteractionHandles();
	      installSceneCanvasInteractionHandles();
	      if (reason) {
	        gosxSceneEmit("info", "scene-canvas-interactions-rebound", {
	          reason: reason || "",
	        });
	      }
	    }

	    installSceneCanvasInteractionHandles();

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
	    let lastPublishedCamera: any = null;
    // A camera with TransitionMS eases to its pose; any other camera cuts (sceneCameraMover, mount-controls.ts).
    const cameraMover = sceneCameraMover({ state: sceneState, current: currentMountedSceneCamera, cut: setMountedSceneCamera, reduced: () => motion.reducedMotion, alive: () => !disposed });
    // ControlZoom handles its wheel, zoom keys, pinch and pan before the controls do and stops those events, so each announces itself with this event; any of them ends a move.
    if (mount && typeof mount.addEventListener === "function") mount.addEventListener("gosx:scene3d:navigation", cameraMover.stop);
    let lastAppliedSelectionID: any = null;
    let applyingSignalSelection = false;
    let lastAppliedGizmoMode: any = null;
    let applyingSignalGizmoMode = false;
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
    // syncMountedSceneGizmoHelpers is the shared live-update pass for
    // TransformControls helper meshes (Mesh.GizmoHelper / gizmoHelper:true;
    // see scene.go's lowerTransformControls). Re-run after either the
    // selection signal or the gizmo-mode signal changes, so the two signals
    // together drive every GizmoHelper mesh: hidden while nothing is
    // selected, repositioned onto the selected object's live world
    // transform otherwise, and — of the three baked forms (translate axes
    // triad / rotate ring / scale handle cubes) — only the one whose
    // gizmoFormMode matches the active mode signal shown. No page
    // navigation / SSR round-trip needed for any of it.
    //
    // Also preserves the legacy selection-independent mode-only toggle (P6)
    // for any plain Mesh.GizmoRing=true object that doesn't opt into the
    // full gizmoHelper group.
    function syncMountedSceneGizmoHelpers() {
      const objects = sceneStateObjects(sceneState);
      const mode = lastAppliedGizmoMode || "translate";
      const selID = lastAppliedSelectionID || "";
      let target = null;
      if (selID) {
        for (let i = 0; i < objects.length; i++) {
          if (objects[i].id === selID) {
            target = objects[i];
            break;
          }
        }
      }
      const anchor = target ? sceneGizmoTargetAnchor(target) : null;
      for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];
        if (obj.gizmoHelper) {
          const visible = Boolean(target) && obj.gizmoFormMode === mode;
          const patch: any = { visible: visible };
          if (anchor) {
            patch.x = anchor.x;
            patch.y = anchor.y;
            patch.z = anchor.z;
            patch.rotationX = anchor.rotationX;
            patch.rotationY = anchor.rotationY;
            patch.rotationZ = anchor.rotationZ;
          }
          applySceneObjectPatch(sceneState, obj.id, patch);
        } else if (obj.gizmoRing) {
          applySceneObjectPatch(sceneState, obj.id, { visible: mode === "rotate" });
        }
      }
    }
    function applyMountedSceneSelection(selectedID: any) {
      const id = typeof selectedID === "string" ? selectedID : "";
      if (id === lastAppliedSelectionID) return;
      applyingSignalSelection = true;
      const objects = sceneStateObjects(sceneState);
      for (let i = 0; i < objects.length; i++) {
        applySceneObjectPatch(sceneState, objects[i].id, { selected: objects[i].id === id });
      }
      lastAppliedSelectionID = id;
      applyingSignalSelection = false;
      syncMountedSceneGizmoHelpers();
      scheduleRender("signal-selection");
    }
    // applyMountedSceneGizmoMode drives the TransformControls gizmo live off
    // Props.GizmoInputSignal, delegating to syncMountedSceneGizmoHelpers
    // (which also accounts for the current selection) for the actual
    // visibility + reposition work. Mirrors applyMountedSceneSelection
    // above: patch already-mounted objects in place, no server round-trip.
    function applyMountedSceneGizmoMode(mode: any) {
      const nextMode = typeof mode === "string" ? mode : "";
      if (nextMode === lastAppliedGizmoMode) return;
      applyingSignalGizmoMode = true;
      lastAppliedGizmoMode = nextMode;
      syncMountedSceneGizmoHelpers();
      applyingSignalGizmoMode = false;
      scheduleRender("signal-gizmo-mode");
    }
    function mountedSceneController(): any { return sceneControlHandle && sceneControlHandle.controller; }
    function currentMountedSceneCamera(sourceCamera?: any) {
      return sceneRenderCamera(sceneViewportCamera(sceneCurrentControlCamera(
        mountedSceneController(), sourceCamera || readSceneSourceCamera(), sceneState._scrollCamera), sceneState.camera, viewport));
    }
    function currentMountedSceneOrbitState() {
      const controller = sceneControlHandle?.controller;
      if (!controller || controller.mode !== "orbit") {
        return null;
      }
      const sourceCamera = readSceneSourceCamera();
      syncSceneControlsFromCamera(controller, sourceCamera);
      const orbit = controller.orbit || sceneOrbitStateFromCamera(sourceCamera, controller.target, controller);
      if (!orbit) {
        return null;
      }
      const target = orbit.target || controller.target || { x: 0, y: 0, z: 0 };
      return {
        target: {
          x: sceneNumber(target.x, 0),
          y: sceneNumber(target.y, 0),
          z: sceneNumber(target.z, 0),
        },
        radius: sceneNumber(orbit.radius, 0),
        yaw: sceneNumber(orbit.yaw, 0),
        pitch: sceneNumber(orbit.pitch, 0),
      };
    }
    function publishMountedSceneCamera(camera: any, reason: any) {
      const nextCamera = sceneRenderCamera(camera);
      if (lastPublishedCamera && sceneCameraEquivalent(lastPublishedCamera, nextCamera)) {
        return;
      }
      lastPublishedCamera = nextCamera;
      ctx.emit("scene-camera", {
        camera: nextCamera,
        reason: reason || "render",
      });
      // The input signal's cut and each step of its move share one reason, and the output stays quiet for it.
      if (typeof props.cameraOutputSignal === "string" && props.cameraOutputSignal && reason !== "signal-camera") {
        queueInputSignal(props.cameraOutputSignal, nextCamera);
      }
    }
    function applyMountedSceneCamera(camera: any, reason?: string) { return sceneIsPlainObject(camera) && cameraMover.apply(camera, reason); }
    function setMountedSceneCamera(camera: any, reason: any) {
      if (!sceneIsPlainObject(camera)) {
        return false;
      }
	      const currentCamera = currentMountedSceneCamera();
	      const nextCamera = normalizeSceneCamera(camera, currentCamera);
	      // The orbit target and limits change first, so the orbit continues from the new target.
	      if (!sceneControlsApplyOrbit(mountedSceneController(), camera.orbit) && sceneCameraEquivalent(currentCamera, nextCamera)) return false;
	      sceneState.camera = nextCamera;
	      applySceneControlsCamera(mountedSceneController(), nextCamera);
	      scheduleRender(reason || "camera");
	      publishMountedSceneCamera(nextCamera, reason || "camera");
	      return true;
	    }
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
        lastPick: latestScenePickDetail || (pickHandle && typeof pickHandle.getSnapshot === "function" ? pickHandle.getSnapshot() : null),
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
      () => renderer, () => latestScenePickDetail, () => scheduleRender("inspector"),
      () => sceneFrameMeterStats(frameOwner, mount.__gosxScene3DRenderBackendTruth, mount.__gosxScene3DQualityState, viewport)) : null;
    let pendingMotionData: any = null;
    let pendingMotionHandle: any = null;
    // De-dupes the "audio" hub event below by AudioCue.Seq (scene/audio.go),
    // mirroring the fight demo's own lastFeedbackSeq check in 30-tail.js's
    // onHubMessage — a cue redelivered on an unchanged seq is a no-op here.
    let lastSceneAudioSeq = 0;
    const sceneLoadEnvironmentChunks = sceneEnvironmentChunkLoader(sceneState, mount, () => { if (!disposed) scheduleRender("lazy-chunks"); });
    const sceneDrawnEffects = () => inspectorOverlay ? inspectorOverlay.effects(sceneState.postEffects) : sceneState.postEffects, sceneAskForStillFrames = sceneStillFrames(sceneState, sceneDrawnEffects, () => !sceneAnimationState().wants, scheduleRender);
    const sceneLoadScreenFX = sceneScreenFXLoader(sceneState, () => renderer, () => {
      if (disposed) return;
      // Both use one context: disposing the old renderer later would cancel the new one's shader links.
      renderer.dispose(); renderer = sceneRendererLostStub;
      const made = createSceneWebGLResult(canvas, props, capability, "");
      if (made?.renderer ? swapRenderer(made.renderer, mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "") : fallbackSceneRenderer("webgl-shader-failed")) scheduleRender("screen-fx");
    });

    function applySceneHubEvent(eventName: any, data: any, reason: any) {
      const cameraChanged = sceneApplyCameraLiveEvent(sceneState, data);
      if (cameraChanged) {
        cameraMover.stop();
        applySceneControlsCamera(sceneControlHandle.controller, sceneState.camera);
      }
      const modelChanged = sceneApplyModelLiveEvent(sceneState, eventName, data);
      const liveChanged = sceneApplyLiveEvent(sceneState, eventName, data, motion.reducedMotion, sceneNowMilliseconds());
      if (liveChanged) sceneLoadEnvironmentChunks();
      if ((cameraChanged || modelChanged || liveChanged) && !animationPaused) {
        scheduleRender(reason || "hub-event");
      }
    }
    // applySceneAudioCue is the dedicated "audio" hub-event delivery path
    // documented on scene.AudioCue (scene/audio.go): it lets any
    // server-driven scene fire a sample-clip or synth cue independent of
    // the fight-specific hub input controller's own hard-coded tick
    // parsing (createHubInputController.onHubMessage, 30-tail.js), which
    // remains untouched. window.__gosx.audio and window.__gosx.arcadeAudio
    // are looked up dynamically (not imported) because this file is also
    // compiled standalone into bootstrap-feature-scene3d.js, which does not
    // itself carry either engine's source — both are expected to already
    // be installed on window by whatever base runtime bundle loaded first,
    // same as the pre-existing props.audio manifest wiring below.
    function applySceneAudioCue(data: any) {
      const cue = data && typeof data === "object" ? data : null;
      if (!cue) {
        return;
      }
      const seq = Math.floor(sceneNumber(cue.seq, 0));
      if (seq > 0) {
        if (seq === lastSceneAudioSeq) {
          return;
        }
        lastSceneAudioSeq = seq;
      }
      const clip = typeof cue.clip === "string" ? cue.clip.trim() : "";
      const gosxAudio = window.__gosx && window.__gosx.audio;
      if (clip && gosxAudio && typeof gosxAudio.play === "function") {
        gosxAudio.play(clip, {
          volume: cue.volume,
          rate: cue.rate,
          loop: cue.loop,
          bus: cue.bus,
          pan: cue.pan,
          position: cue.position,
          handle: cue.handle,
        });
        return;
      }
      const arcadeAudio = window.__gosx && window.__gosx.arcadeAudio;
      if (!arcadeAudio) {
        return;
      }
      const synthOptions = { intensity: cue.intensity, pan: cue.pan, depth: cue.depth, rate: cue.rate, bus: cue.bus };
      if (cue.patch && typeof cue.patch === "object" && typeof arcadeAudio.playPatch === "function") {
        arcadeAudio.playPatch(cue.patch, synthOptions);
        return;
      }
      const name = typeof cue.cue === "string" ? cue.cue.trim() : "";
      if (name && name !== "none" && typeof arcadeAudio.play === "function") {
        arcadeAudio.play(name, synthOptions);
      }
    }
    function flushPendingMotionEvent() {
      pendingMotionHandle = null;
      if (disposed || !pendingMotionData) {
        pendingMotionData = null;
        return;
      }
      const data = pendingMotionData;
      pendingMotionData = null;
      applySceneHubEvent("motion", data, "hub-motion");
    }
    const sceneHubListener = function(event: any) {
      if (disposed) {
        return;
      }
      const detail = event && event.detail && typeof event.detail === "object" ? event.detail : null;
      if (!detail || typeof detail.event !== "string") {
        return;
      }
      if (detail.event === "motion") {
        pendingMotionData = detail.data;
        if (pendingMotionHandle == null) {
          pendingMotionHandle = engineFrame(flushPendingMotionEvent);
        }
        return;
      }
      if (detail.event === "audio") {
        applySceneAudioCue(detail.data);
        return;
      }
      applySceneHubEvent(detail.event, detail.data, "hub-event");
    };
    document.addEventListener("gosx:hub:event", sceneHubListener);
    let unsubCameraSignal: any = null;
    if (typeof props.cameraInputSignal === "string" && props.cameraInputSignal) {
      unsubCameraSignal = gosxSubscribeSharedSignal(props.cameraInputSignal, function(value: any) {
        if (disposed) return;
        const cam = (sceneIsPlainObject(value) && sceneIsPlainObject(value.camera)) ? value.camera : value;
        applyMountedSceneCamera(cam, "signal-camera");
      }, { immediate: false });
    }
    let unsubSelectionSignal: any = null;
    if (typeof props.selectionInputSignal === "string" && props.selectionInputSignal) {
      unsubSelectionSignal = gosxSubscribeSharedSignal(props.selectionInputSignal, function(value: any) {
        if (disposed) return;
        const id = typeof value === "string" ? value : (value && value.selectedID);
        applyMountedSceneSelection(id || "");
      }, { immediate: false });
    }
    let unsubGizmoSignal: any = null;
    if (typeof props.gizmoInputSignal === "string" && props.gizmoInputSignal) {
      unsubGizmoSignal = gosxSubscribeSharedSignal(props.gizmoInputSignal, function(value: any) {
        if (disposed) return;
        const mode = typeof value === "string" ? value : (value && value.mode);
        applyMountedSceneGizmoMode(mode || "");
      }, { immediate: false });
    }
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
        fallbackSceneRenderer(desiredFallback || "environment-constrained");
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
      if (contextVoluntarilyLost) {
        restoreVoluntarilyLostContext();
        // The webglcontextrestored event handler will call
        // restoreSceneWebGLRenderer + scheduleRender once the
        // browser finishes restoring the context.
        return;
      }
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
      publishSceneAnimationState();
      cancelFrame();
      cancelScheduledRender();
      // Reduced-motion transition resets render state; safer to re-
      // measure than risk stale canvas dimensions.
      scheduleRenderWithViewport(reason || "motion");
    });
    const releaseSceneCSSObserver = observeSceneCSSInvalidation();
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
            if (!sceneControlHandle || typeof sceneControlHandle.stopInertia !== "function") {
              return false;
            }
            return sceneControlHandle.stopInertia();
          },
          getBundle: function() {
            return latestBundle;
          },
        })
      : function() {};
    // Transform motion remains opt-in on the JS scene-state path. Shared engine
    // bundles already include transforms evaluated by client/vm and return earlier.
    function applyWasmMotionFrame(timeSeconds: any) {
      if (wasmMotionState < 0) return;
      if (typeof window === "undefined" || !window.__gosx_motion_wasm
          || typeof window.__gosx_motion_load !== "function") {
        return;
      }
      if (wasmMotionState === 0) {
        const b64 = sceneMotionProgram("motionProgram");
        const handle = b64 ? window.__gosx_motion_load(sceneBase64Decode(b64)) : 0;
        const refs = handle >= 1 ? window.__gosx_motion_refs?.(handle) : null;
        if (!refs) { wasmMotionState = -1; return; }
        wasmMotionHandle = handle;
        wasmMotionTargetRefs = refs.target || [];
        wasmMotionPropRefs = refs.prop || [];
        wasmMotionF64 = new Float64Array(256);
        wasmMotionU8 = new Uint8Array(wasmMotionF64.buffer);
        wasmMotionState = 1;
      }
      const reduced = motion.reducedMotion === true;
      let count = window.__gosx_motion_tick(wasmMotionHandle, timeSeconds, reduced, wasmMotionU8);
      if (count > wasmMotionF64.length) {
        wasmMotionF64 = new Float64Array(count);
        wasmMotionU8 = new Uint8Array(wasmMotionF64.buffer);
        count = window.__gosx_motion_tick(wasmMotionHandle, timeSeconds, reduced, wasmMotionU8);
        count = Math.min(count, wasmMotionF64.length);
      }
      const f = wasmMotionF64;
      const cmds = [];
      for (let i = 0; i + 3 <= count;) {
        const arity = f[i + 2];
        // motion.ValueArity width: 0 scalar=1,1 vec2=2,2 vec3=3,3+ (vec4/quat/color)=4.
        const width = arity === 0 ? 1 : (arity >= 3 ? 4 : arity + 1);
        const ref = wasmMotionTargetRefs[f[i]];
        const prop = wasmMotionPropRefs[f[i + 1]];
        const c = i + 3;
        if (c + width > count) break;
        i = c + width;
        if (ref == null || prop == null || prop === "rotation" && arity === 4 && window.__gosx_scene3d_hierarchy_api?.spin(sceneState, ref, timeSeconds, f, c)) continue;
        let data = null;
        if (prop === "position" && width >= 3) {
          data = { x: f[c], y: f[c + 1], z: f[c + 2] };
        } else if (prop === "scale" && width >= 3) {
          data = { scaleX: f[c], scaleY: f[c + 1], scaleZ: f[c + 2] };
        } else if (prop === "rotation" && arity === 4) {
          const e = sceneQuatToEulerXYZ(f[c], f[c + 1], f[c + 2], f[c + 3]);
          data = { rotationX: e.x, rotationY: e.y, rotationZ: e.z };
        }
        if (data) cmds.push({ kind: SCENE_CMD_SET_TRANSFORM, objectId: ref, data });
      }
      if (cmds.length > 0) applySceneCommands(sceneState, cmds);
    }
    function sceneMotionProgram(name: any) {
      const value = (props.scene || props)[name];
      return typeof value === "string" ? value.trim() : "";
    }
    function releaseMaterialMotion(nextHandle = 0) {
      if (wasmMatMotionHandle >= 1) window.__gosx_motion_unload?.(wasmMatMotionHandle);
      wasmMatMotionHandle = nextHandle;
      wasmMatMotionTargetRefs = wasmMatMotionPropRefs = wasmMatMotionF64 = wasmMatMotionU8 = null;
    }
    // Sample native material tracks before bundle creation so Selena sees the
    // current uniforms. Absolute-time sampling permits a buffer grow and retick.
    function applyWasmMaterialMotionFrame(timeSeconds: any) {
      const source = sceneMotionProgram("materialMotionProgram");
      if (source !== wasmMatMotionSource) {
        releaseMaterialMotion();
        wasmMatMotionSource = source;
      }
      if (!source || wasmMatMotionHandle < 0 || typeof window.__gosx_motion_load !== "function") {
        return;
      }
      if (wasmMatMotionHandle === 0) {
        try {
          wasmMatMotionHandle = window.__gosx_motion_load(sceneBase64Decode(source));
          const refs = wasmMatMotionHandle >= 1 ? window.__gosx_motion_refs?.(wasmMatMotionHandle) : null;
          if (!refs) return releaseMaterialMotion(-1);
          wasmMatMotionTargetRefs = refs.target || [];
          wasmMatMotionPropRefs = refs.prop || [];
          wasmMatMotionF64 = new Float64Array(256);
          wasmMatMotionU8 = new Uint8Array(wasmMatMotionF64.buffer);
        } catch (_error) {
          releaseMaterialMotion(-1);
          return;
        }
      }
      const reduced = motion.reducedMotion === true;
      let count = window.__gosx_motion_tick(wasmMatMotionHandle, timeSeconds, reduced, wasmMatMotionU8);
      if (count > wasmMatMotionF64.length) {
        wasmMatMotionF64 = new Float64Array(count);
        wasmMatMotionU8 = new Uint8Array(wasmMatMotionF64.buffer);
        count = window.__gosx_motion_tick(wasmMatMotionHandle, timeSeconds, reduced, wasmMatMotionU8);
        count = Math.min(count, wasmMatMotionF64.length);
      }
      if (!(count > 0)) {
        releaseMaterialMotion(-1);
        return;
      }
      const f = wasmMatMotionF64;
      for (let i = 0; i + 3 <= count;) {
        const arity = f[i + 2];
        // arity ENUM ordinal → component width: Scalar=0→1, Vec2=1→2, Vec3=2→3,
        // Vec4=3→4, Quat=4→4, Color=5→4.
        const width = arity <= 0 ? 1 : (arity >= 3 ? 4 : arity + 1);
        const meshId = wasmMatMotionTargetRefs[f[i]];
        const uniformName = wasmMatMotionPropRefs[f[i + 1]];
        const c = i + 3;
        if (c + width > count) break;
        i = c + width;
        if (meshId == null || uniformName == null) continue;
        const value = width === 1 ? f[c] : Array.prototype.slice.call(f, c, c + width);
        if (window.__gosx_scene3d_motion_api?.material(sceneState, String(meshId), uniformName, value)) continue;
        const uniforms = sceneResolveMaterialUniforms(sceneState, meshId);
        if (uniforms) uniforms[uniformName] = value;
      }
    }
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
    // sceneFrameHasContent mirrors maybeEmitRenderEmpty's notion of a
    // drawable frame: legacy verts, surfaces, or a modern PBR mesh/instance
    // list on the bundle, else declared points/objects on sceneState (the
    // points path draws from state, not the bundle lists).
    function sceneFrameHasContent(bundle: any) {
      if (bundle) {
        if ((bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.selenaEffect?.enabled === true)) || Number(bundle.vertexCount || 0) > 0 || Number(bundle.worldVertexCount || 0) > 0) {
          return true;
        }
        if ((Array.isArray(bundle.surfaces) && bundle.surfaces.length > 0)
            || (Array.isArray(bundle.meshObjects) && bundle.meshObjects.length > 0)
            || (Array.isArray(bundle.instancedMeshes) && bundle.instancedMeshes.length > 0) || (Array.isArray(bundle.splats) && bundle.splats.length > 0)) {
          return true;
        }
      }
      if (Array.isArray(sceneState.points) && sceneState.points.length > 0) {
        return true;
      }
      if (sceneState.meshObjects && sceneState.meshObjects.length > 0) {
        return true;
      }
      return Array.isArray(sceneState.objects) && sceneState.objects.length > 0;
    }
    function publishRevealed(bundle: any) {
      if (revealSent || disposed || !sceneFrameHasContent(bundle)) {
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
      if (checkEmpty) maybeEmitRenderEmpty(bundle);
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
      return frameDriver.camera() || sceneCurrentControlCamera(sceneControlController(sceneControlHandle), sourceCamera, sceneState._scrollCamera);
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
      const advanceVessel = sceneControlHandle?.advance;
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
          effectiveBundle.splats = sceneStateSplats(sceneState, timeSeconds); effectiveBundle.deformables = Array.isArray(sceneState.deformables) ? sceneState.deformables : []; effectiveBundle.cameraProximity = sceneCameraProximityValue(sceneState._scrollCamera); effectiveBundle.waterShaderSourcesByID = mountedWaterShaderSources; effectiveBundle.gpuDriven = sceneState.gpuDriven; effectiveBundle.simAlpha = frameOwner.alpha;
          sceneHydrateBundleWaterShaderSources(effectiveBundle, effectiveBundle.waterShaderSourcesByID);
          effectiveBundle.driverCamera = Boolean(frameDriver.camera());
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
      applyWasmMotionFrame(timeSeconds);
      // C3: write motion-evaluated material uniforms into customUniforms BEFORE
      // the bundle build below, so the next createSceneRenderBundle (and the
      // selena per-frame re-pack) observes them.
      applyWasmMaterialMotionFrame(timeSeconds);
      if (sceneAdvanceTransitions(sceneState, now)) sceneLoadEnvironmentChunks(); sceneLoadScreenFX(); sceneState._stillFrames = sceneAskForStillFrames(reason);
      applySceneFrameLOD(props, sceneState, sceneControlHandle, timeSeconds);
      const pose = sceneMotionPose(sceneState, timeSeconds);
      if (perfEnabled) performance.mark("scene3d-bundle-start");
      const activeCamera = frameDriver.camera() || sceneViewportCamera(sceneCurrentControlCamera(sceneControlHandle.controller, sceneState.camera, sceneState._scrollCamera), sceneState.camera, viewport), bundleSerial = frameOwner.serial; const audioMixer = window.__gosx && window.__gosx.audioMixer; if (audioMixer && audioMixer.updateCamera) audioMixer.updateCamera(activeCamera); const expensivePassCadence = sceneAdaptiveExpensivePassCadence(adaptiveQuality);
      if (sceneFrameOwnerCanReuse(frameOwner, latestBundle, renderer, viewport, activeCamera, () => sceneState._scrollCamera || sceneState._gosxMotionController?.active || sceneControlHandle?.advance || sceneOwnAnimationState().wants)) {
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
      latestBundle.driverCamera = Boolean(frameDriver.camera());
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
    function maybeEmitRenderEmpty(bundle: any) {
      if (!sceneRendererRecentlySwapped) {
        return;
      }
      sceneRendererRecentlySwapped = false;
      const reason = sceneRendererLastSwapReason;
      sceneRendererLastSwapReason = "";
      const bundleVerts = Number((bundle && bundle.vertexCount) || 0);
      const worldVerts = Number((bundle && bundle.worldVertexCount) || 0);
      const surfaceCount = Array.isArray(bundle && bundle.surfaces) ? bundle.surfaces.length : 0;
      const bundleMeshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects.length : 0;
      const bundleInstancedMeshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes.length : 0;
      // A bundle with legacy verts, surfaces, OR a modern PBR mesh/instance list
      // means the renderer had something to draw. Only if ALL paths are empty
      // and sceneState itself has drawable content do we call it render-empty.
      if (bundleVerts > 0 || worldVerts > 0 || surfaceCount > 0
          || bundleMeshObjects > 0 || bundleInstancedMeshes > 0) {
        // Bundle had geometry — schedule a canvas-pixel check next tick to
        // confirm something actually landed on the drawing buffer. Gated by
        // GOSX_TELEMETRY feature flag on the client config so we don't probe
        // on every swap in production unless requested.
        scheduleCanvasBlankProbe(reason, {
          bundleMeshObjects,
          bundleInstancedMeshes,
          bundleVerts: bundleVerts + worldVerts,
        });
        return;
      }
      const pointCount = Array.isArray(sceneState.points) ? sceneState.points.length : 0;
      const objectCount = (sceneState.meshObjects ? sceneState.meshObjects.length : 0)
        + (Array.isArray(sceneState.objects) ? sceneState.objects.length : 0);
      const instanceCount = Array.isArray(sceneState.instancedMeshes) ? sceneState.instancedMeshes.length : 0;
      if (pointCount + objectCount + instanceCount === 0) {
        return;
      }
      gosxSceneEmit("error", "render-empty", {
        rendererKind: renderer?.kind || "",
        lastSwapReason: reason,
        scenePoints: pointCount,
        sceneObjects: objectCount,
        sceneInstances: instanceCount,
      });
    }
    // scheduleCanvasBlankProbe: readback-based blank-canvas diagnostics are
    // deliberately opt-in. Canvas serialization/readPixels can force GPU
    // synchronization and has caused context loss in active scenes.
    function scheduleCanvasBlankProbe(reason: any, stats: any) {
      if (typeof window === "undefined" || !window.__gosx_telemetry_config
          || window.__gosx_telemetry_config.probeCanvasBlank !== true
          || window.__gosx_telemetry_config.allowCanvasReadbackProbe !== true) {
        return;
      }
      if (typeof engineFrame !== "function") {
        return;
      }
      engineFrame(function () {
        engineFrame(function () {
          if (disposed || !renderer || renderer.kind !== "webgl") {
            return;
          }
          if (typeof canvas.toBlob !== "function") {
            return;
          }
          canvas.toBlob(function (blob) {
            if (disposed || !renderer || renderer.kind !== "webgl") {
              return;
            }
            // PNG threshold: a uniform-color 800x461 PNG is ~400-900 bytes;
            // set the floor generously to avoid false positives on sparse scenes.
            const kCanvasBlankPNGBytesThreshold = 1800;
            const byteSize = blob && typeof blob.size === "number" ? blob.size : 0;
            if (byteSize > kCanvasBlankPNGBytesThreshold) {
              return;
            }
            const gl = typeof canvas.getContext === "function"
              ? (canvas.getContext("webgl2") || canvas.getContext("webgl"))
              : null;
            gosxSceneEmit("error", "render-canvas-blank", {
              rendererKind: renderer?.kind || "",
              lastSwapReason: reason || "",
              bundleMeshObjects: stats ? stats.bundleMeshObjects : 0,
              bundleInstancedMeshes: stats ? stats.bundleInstancedMeshes : 0,
              bundleVerts: stats ? stats.bundleVerts : 0,
              canvasPngBytes: byteSize,
              canvasPngThreshold: kCanvasBlankPNGBytesThreshold,
              glError: gl && typeof gl.getError === "function" ? gl.getError() : 0,
            });
          }, "image/png");
        });
      });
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
        if (domRegionTracker) {
          domRegionTracker.configure(sceneState.postEffects);
        }
        if ((sceneAnimationState().wants && sceneCanRender())) {
          // Animation loop will render the upgraded chain.
        } else {
          scheduleRender("deferred-postfx");
        }
      }, sceneDeferredPostFXDelay(props));
    }
    // Scroll-driven camera: scroll input should be visible immediately even
    // when an animated scene already has a frame loop running.
    var scrollHandler: any = null;
    var visualViewportScrollHandler: any = null;
    if (sceneState._scrollCamera) {
      sceneState._scrollCamera._progress = 0;
      sceneState._scrollCamera._smoothProgress = 0;
      sceneUpdateScrollCameraMetrics(sceneState._scrollCamera, true);
      scrollHandler = function() {
        sceneUpdateScrollCameraMetrics(sceneState._scrollCamera, false, true);
        scheduleRender("scroll");
      };
      window.addEventListener("scroll", scrollHandler, { passive: true });
      // visualViewport listeners are only meaningful on touch devices where
      // the visual viewport can differ from the layout viewport (mobile URL
      // bar animations, virtual keyboard, pinch-zoom). On desktop browsers
      // the visual viewport tracks the window 1:1 and the listeners just
      // add event-handler overhead — on Firefox specifically they've been
      // observed to contribute to sustained-scroll jank because each fire
      // re-wakes the render loop.
      var isTouchDevice =
        (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0) ||
        ("ontouchstart" in window);
      if (
        isTouchDevice &&
        window.visualViewport &&
        typeof window.visualViewport.addEventListener === "function"
      ) {
        visualViewportScrollHandler = function() {
          sceneUpdateScrollCameraMetrics(sceneState._scrollCamera, true, true);
          scheduleRender("visual-viewport");
        };
        window.visualViewport.addEventListener("scroll", visualViewportScrollHandler, { passive: true });
        window.visualViewport.addEventListener("resize", visualViewportScrollHandler, { passive: true });
      }
      sceneAdvanceScrollCamera(sceneState._scrollCamera);
    }
    function applyProgressiveSceneModels(models: any) {
      const result = applySceneCommands(sceneState, [{ kind: 10, data: { models } }]);
      applyScenePostFXState(mount, sceneState);
      if (domRegionTracker) {
        domRegionTracker.configure(sceneState.postEffects);
      }
      publishSceneWaterStateSnapshot(ctx.mount, sceneState);
      publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
      notifySceneRendererLifecycle("progressive-models", false, false);
      if (result && typeof result.then === "function") {
        scheduleRender("progressive-models");
        return result.then(function(outcome: any) {
          scheduleRender("progressive-models-hydrated");
          return sceneModelHydrationOutcomeDetail(outcome) || outcome;
        });
      }
      scheduleRender("progressive-models");
      return Promise.resolve({
        generation: Math.max(0, Math.floor(sceneNumber(sceneState && sceneState._modelHydrationGeneration, 0))),
        committed: true,
        stale: false,
      });
    }
    function sceneCommandsSetModels(commands: any) {
      if (!Array.isArray(commands)) return false;
      for (let index = 0; index < commands.length; index += 1) {
        const command = commands[index];
        if (!command || typeof command !== "object") continue;
        if (command.kind === 10) return true;
      }
      return false;
    }
    function scheduleMountedProgressiveModelLifecycle(initialHydration: any) {
      return scheduleSceneProgressiveModelLifecycle(sceneState, mount, initialHydration, applyProgressiveSceneModels, {
        canRender: sceneCanRender,
        renderTimeoutMS: sceneNumber(props && props.progressiveModelRenderTimeoutMS, 2000),
        restorePreview(models: any) {
          sceneState.models = models;
          applySceneCommands(sceneState, [{ kind: 10, data: { models } }]);
          scheduleRender("progressive-models-restore-preview");
        },
      });
    }
    function applyMountedSceneCommands(commands: any, reason: any) {
      const setModelsCommands = sceneCommandsSetModels(commands);
      if (setModelsCommands) {
        cancelSceneProgressiveModelLifecycle(sceneState);
      }
      // A camera command that carries TransitionMS eases; the rest of the batch applies as usual.
      const eased = sceneSplitEasedCamera(commands);
      if (eased) commands = eased.rest;
      const postSource = sceneState._adaptiveSourcePostEffects;
      const result = applySceneCommands(sceneState, commands);
      if (sceneControlsFollowCameraCommands(mountedSceneController(), sceneState, commands)) { cameraMover.stop(); publishMountedSceneCamera(sceneState.camera, reason || "commands"); }
      if (eased) applyMountedSceneCamera(eased.camera, reason || "commands");
      if (postSource !== sceneState._adaptiveSourcePostEffects) sceneApplyAdaptivePostFX(sceneState, adaptiveQuality);
      applyScenePostFXState(mount, sceneState);
      if (domRegionTracker) {
        domRegionTracker.configure(sceneState.postEffects);
      }
      publishSceneWaterStateSnapshot(ctx.mount, sceneState);
      publishSceneWaterLifecycleState(mount, sceneState, lifecycle, false);
      notifySceneRendererLifecycle(reason || "commands", false, false);
      if (result && typeof result.then === "function") {
        scheduleRender(reason || "commands");
        return result.then(function() {
          scheduleRender((reason || "commands") + "-async");
          if (setModelsCommands) {
            scheduleMountedProgressiveModelLifecycle(result);
          }
          return { applied: true };
        });
      }
      scheduleRender(reason || "commands");
      if (setModelsCommands) {
        scheduleMountedProgressiveModelLifecycle(Promise.resolve({
          generation: Math.max(0, Math.floor(sceneNumber(sceneState && sceneState._modelHydrationGeneration, 0))),
          committed: true,
          stale: false,
        }));
      }
      return Promise.resolve({ applied: true });
    }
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
        publishSceneAnimationState(); scheduleRender("animation-clock");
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
        const made = createFallbackSceneWebGLRenderer(reason);
        if (made?.result.renderer?.kind !== "webgl") return false;
        if (made.canvas !== canvas) commitSceneCanvasReplacement(made.canvas, reason);
        swapRenderer(made.result.renderer, reason);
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
          selectionID: lastAppliedSelectionID || "",
          lastPick: latestScenePickDetail || (pickHandle && typeof pickHandle.getSnapshot === "function" ? pickHandle.getSnapshot() : null),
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
      // updateSceneProps merges a partial props object into the mount's
      // live props in place. Most Scene3D state (models, points, postFX,
      // camera, ...) is already reachable through applyCommands(), which
      // re-derives sceneState from the command payload. A handful of
      // fields are instead read once at mount time into closure-captured
      // derived state — currently just maxDevicePixelRatio/maxPixelRatio,
      // baked into viewportBase — so patching props alone would not take
      // effect. This is the minimal escape hatch for those: it mutates the
      // live props object and, for viewport-affecting keys, recomputes
      // viewportBase and forces a re-measured render. Used by progressive
      // single-engine upgrades (preview -> full in place, no re-mount) to
      // restore the full-quality device pixel ratio after the preview
      // phase intentionally capped it for a cheap first paint.
      //
      // G1: postFXMaxPixels is a second escape-hatch key, live-patched
      // WITHOUT going through applyCommands()'s CommandSetPostEffects path
      // (applyScenePostEffectsCommand in 10-runtime-scene-core.js) — that
      // command rebuilds sceneState.postEffects from a caller-supplied raw
      // effects array, and when the caller only wants to change the pixel
      // cap (no effects payload in hand) it destructively rebuilds an EMPTY
      // effects list, dropping any compiled custom Selena pass source.
      // Writing sceneState.postFXMaxPixels directly, here, leaves
      // sceneState.postEffects completely untouched — non-destructive by
      // construction — and is sufficient on its own: both postfx backends
      // already read sceneState.postFXMaxPixels fresh off the render bundle
      // every frame and resize their offscreen targets when the scaled dims
      // change (createScenePostProcessor.begin in 16-scene-webgl.js;
      // ensureFBOs/getSceneTarget in 16a-scene-webgpu.js).
      updateSceneProps(partial: any) {
        if (disposed || !partial || typeof partial !== "object") {
          return;
        }
        let touchedViewport = false;
        let touchedPostFXMaxPixels = false;
        for (const key in partial) {
          if (!Object.prototype.hasOwnProperty.call(partial, key)) {
            continue;
          }
          props[key] = partial[key];
          if (key === "maxDevicePixelRatio" || key === "maxPixelRatio") {
            touchedViewport = true;
          } else if (key === "postFXMaxPixels") {
            touchedPostFXMaxPixels = true;
          }
        }
        if (touchedPostFXMaxPixels) {
          const nextPostFXMaxPixels = Math.max(0, Math.floor(sceneNumber(partial.postFXMaxPixels, sceneState.postFXMaxPixels)));
          if (nextPostFXMaxPixels !== sceneState.postFXMaxPixels) {
            sceneState.postFXMaxPixels = nextPostFXMaxPixels;
            applyScenePostFXState(mount, sceneState);
          }
        } if (Object.keys(partial).some(key => /^(autoQualityGovernor|adaptive(Severe)?CooldownMS)$/.test(key))) sceneApplyGovernorSettings(adaptiveQuality, props);
        const bindings = sceneDOMRegionBindings(partial);
        if (bindings !== undefined) domRegionTracker.configureBindings(bindings);
        if (Object.prototype.hasOwnProperty.call(partial, "holdQualityPromotion") && adaptiveQuality.mode === "ladder") {
          adaptiveQuality.holdQualityPromotion = partial.holdQualityPromotion === true;
        }
        if (Object.prototype.hasOwnProperty.call(partial, "qualityRung") && adaptiveQuality.mode === "ladder") {
          const rung = Math.floor(sceneNumber(partial.qualityRung, -1));
          const now = sceneNowMilliseconds();
          Object.assign(adaptiveQuality, { rungPinned: rung >= 0 });
          if (rung >= 0) {
            sceneQualityLadderSetRung(adaptiveQuality, rung, "manual", now);
          } else {
            adaptiveQuality.resumePending = true;
            adaptiveQuality.badFrames = adaptiveQuality.goodFrames = adaptiveQuality.severeFrames = 0;
          }
          if (sceneApplyQualityLadderRung(sceneState, adaptiveQuality)) applyScenePostFXState(mount, sceneState);
          applySceneAdaptiveQualityState(mount, adaptiveQuality, now, true);
        }
        if (Object.prototype.hasOwnProperty.call(partial, "postEffects") && domRegionTracker) {
          domRegionTracker.configure(sceneState.postEffects);
        }
        if (touchedViewport) {
          const nextBase = sceneViewportBase(props);
          viewportBase.baseWidth = nextBase.baseWidth;
          viewportBase.baseHeight = nextBase.baseHeight;
          viewportBase.aspectRatio = nextBase.aspectRatio;
          viewportBase.responsive = nextBase.responsive;
          viewportBase.explicitMaxDevicePixelRatio = nextBase.explicitMaxDevicePixelRatio;
          scheduleRenderWithViewport("update-props");
        } else {
          scheduleRender("update-props");
        }
      },
      //
      resetCamera() { return sceneControlHandle && sceneControlHandle.reset ? (sceneControlHandle.reset(), true) : false; },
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
      // Stop frame submissions before worker teardown can yield.
      frameDriver.dispose();
      const workerDispose = sceneDisposeOffscreenWorker();
      pendingFrameRequest = null;
      const ownsMount = mount.__gosxScene3DOwner === sceneMountOwner;
      sceneFrameOwnerDispose(frameOwner, sceneNowMilliseconds());
      disposePresentation();
      if (dayCycle) dayCycle.dispose();
      if (exploration) exploration.dispose();
      if (sceneFrameRegistration) sceneFrameRegistration.dispose(); detachMotionScene(); detachMotionScene = function() {};
      if (animationToggle) {
        if (typeof animationToggle.removeEventListener === "function") {
          animationToggle.removeEventListener("click", onSceneAnimationToggleClick);
        }
        if (animationToggle.__gosxScene3DOwner === sceneMountOwner) {
          delete animationToggle.__gosxScene3DOwner;
        }
      }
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
        mount.removeEventListener("gosx:scene3d:navigation", cameraMover.stop);
      }
      if (handle) handle.__gosxScene3DCommandReady = false;
      if (ownsMount) {
        publishSceneWaterLifecycleState(mount, sceneState, lifecycle, true);
        notifySceneRendererLifecycle("dispose", true, true);
      }
      clearIdleContextRelease();
      clearVoluntaryRestoreWatchdog();
      stopSceneRenderWatchdog();
      if (webgpuProbeReadyListener && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("gosx:scene3d:webgpu-probe-ready", webgpuProbeReadyListener);
        webgpuProbeReadyListener = null;
      }
      if (scrollHandler) {
        window.removeEventListener("scroll", scrollHandler);
      }
      if (visualViewportScrollHandler && window.visualViewport && typeof window.visualViewport.removeEventListener === "function") {
        window.visualViewport.removeEventListener("scroll", visualViewportScrollHandler);
        window.visualViewport.removeEventListener("resize", visualViewportScrollHandler);
      }
      detachSceneCanvasContextListeners(canvas);
      document.removeEventListener("gosx:hub:event", sceneHubListener);
      if (unsubCameraSignal) unsubCameraSignal();
      if (unsubSelectionSignal) unsubSelectionSignal();
      if (unsubGizmoSignal) unsubGizmoSignal();
      releaseViewportObserver();
      releaseCapabilityObserver();
      releaseLifecycleObserver();
      releaseMotionObserver();
      releaseSceneCSSObserver();
      if (domRegionTracker) domRegionTracker.dispose();
      releaseManagedControlForms();
      releaseTextLayoutListener();
      releaseSceneDebugSurface();
      dragHandle.dispose(); gizmoDragHandle?.dispose(); pickHandle.dispose();
      if (typeof disposeSceneNodeFocusProxies === "function") disposeSceneNodeFocusProxies(sceneFocusProxies);
      (window as any).__gosx_scene3d_splat_api?.dispose?.(mount?.id || canvas?.id || "");
      pickHandle.dispose();
      if (releaseControllerPickBridge) releaseControllerPickBridge();
      sceneControlHandle.dispose();
      if (typeof mount.removeEventListener === "function") mount.removeEventListener("gosx:scene3d:program-ready", onSceneProgramsReady);
      renderer.dispose();
      if (typeof (sceneReleaseTextAtlases as any) === "function") sceneReleaseTextAtlases(mount);
      retireSceneModelTextureVariantScopes(sceneState);
      overlay.dispose();
      if (typeof releaseTextureLoadListener === "function") releaseTextureLoadListener();
      if (wasmMotionState === 1 && typeof window !== "undefined"
          && typeof window.__gosx_motion_unload === "function") {
        window.__gosx_motion_unload(wasmMotionHandle);
      }
      wasmMotionState = -1;
      wasmMotionHandle = 0;
      releaseMaterialMotion(-1);
      // P4-M3: free any per-model WASM motion mixers created behind the flag.
      sceneDestroyModelWasmMixers(sceneState && sceneState._modelSkins);
      cancelFrame();
      cancelScheduledRender();
      if (pendingMotionHandle != null) {
        cancelEngineFrame(pendingMotionHandle);
        pendingMotionHandle = null;
      }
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
    bindSceneAnimationToggle();
    return handle;
  });
// -----------------------------------------------------------------------
// Adaptive frame pacing ("vsync-divisor") — pure decision helpers.
// This opt-in policy chooses an integer display-tick divisor for even pacing.
// The default cap above preserves time remainder for rates such as 60/100 Hz.
// The divisor policy instead favors uniform presentation intervals and may
// run below the cap. Render cost selects k in [1,4]; an authored cap can
// require a larger divisor. The mount owns all mutable state.
// sceneFramePacingMedianOf3 is a robust median of the three most recent
// raw requestAnimationFrame tick deltas (milliseconds). A single implausible
// delta -- a dropped frame, a GC pause, or the one big gap a hidden tab
// produces on resume -- is outvoted by the other two, so it never skews the
// vsync estimate the way a plain average would.
function sceneFramePacingMedianOf3(a = 0, b = 0, c = 0) {
  var lo = Math.min(a, b, c);
  var hi = Math.max(a, b, c);
  return a + b + c - lo - hi;
}
// sceneFramePacingBlendVsync folds one new median-sampled tick delta into
// the running vsync-interval estimate. The estimate snaps directly to the
// first real sample (no data yet), then blends slowly afterward so a
// sustained refresh-rate change (a window dragged to a different monitor)
// still visibly re-estimates within a handful of ticks while single-tick
// jitter barely moves it. A non-positive sample (not enough history yet,
// see sceneFramePacingMedianOf3) leaves the estimate unchanged.
function sceneFramePacingBlendVsync(estimateMS = 0, sampleMS = 0) {
  if (!(sampleMS > 0)) return estimateMS;
  if (!(estimateMS > 0)) return sampleMS;
  return estimateMS * 0.85 + sampleMS * 0.15;
}
// sceneFramePacingBlendCost folds one measured renderFrame wall-clock
// sample (milliseconds) into the running render-cost estimate (an EWMA).
// Only a caller that actually rendered this tick has a sample to offer.
function sceneFramePacingBlendCost(estimateMS = 0, sampleMS = 0) {
  if (!(sampleMS >= 0)) return estimateMS;
  if (!(estimateMS > 0)) return sampleMS;
  return estimateMS * 0.75 + sampleMS * 0.25;
}
// sceneFramePacingCandidateK returns the smallest integer k in [1,4] such
// that k display intervals cover the measured render cost with a 10%
// margin (k * vsyncMS >= costMS * 1.1). Either measurement missing (not
// yet warmed up) returns 1: render every tick until real data exists.
function sceneFramePacingCandidateK(vsyncMS = 0, costMS = 0) {
  if (!(vsyncMS > 0) || !(costMS > 0)) return 1;
  var budget = costMS * 1.1;
  if (vsyncMS >= budget) return 1;
  if (vsyncMS * 2 >= budget) return 2;
  if (vsyncMS * 3 >= budget) return 3;
  return 4;
}
// sceneFramePacingMinKForInterval returns the smallest k whose resulting
// frame interval (k display ticks) is at or above minIntervalMS -- the
// floor that keeps the paced rate at or below an authored
// frameIntervalMS/MaxFrameRate/MaxFPS cap (see sceneAnimationFrameIntervalMS).
// Returns 1 when no such cap applies.
//
// Unlike sceneFramePacingCandidateK, this is NOT bounded to 4: the [1,4]
// range in the spec covers the render-cost decision, not an authored cap.
// The pre-existing fixed-interval gate this feature replaces has no such
// bound either (a low MaxFrameRate can skip arbitrarily many ticks), so
// capping this floor at 4 would let a scene render FASTER than its
// authored maximum -- for example MaxFrameRate 10 on a 60 Hz display
// needs six ticks per render; a k=4 cap would render at 15 fps instead.
function sceneFramePacingMinKForInterval(vsyncMS = 0, minIntervalMS = 0) {
  if (!(vsyncMS > 0) || !(minIntervalMS > 0)) return 1;
  return Math.max(1, Math.ceil(minIntervalMS / vsyncMS));
}
// sceneFramePacingObserveCandidate tracks how many consecutive ticks the
// raw candidate k (see sceneFramePacingCandidateK/MinKForInterval) has held
// the SAME value. Any change resets the streak to 1, so a candidate that
// alternates near a boundary (for example 1/2/1/2...) never accumulates
// enough streak to commit -- see sceneFramePacingCommitK.
function sceneFramePacingObserveCandidate(pendingK = 1, pendingStreak = 0, candidateK = 1) {
  if (candidateK === pendingK) {
    return { pendingK: pendingK, pendingStreak: pendingStreak + 1 };
  }
  return { pendingK: candidateK, pendingStreak: 1 };
}
// sceneFramePacingCommitK is the hysteresis gate: the active k only moves
// to a new candidate once that candidate has been the stable raw proposal
// for commitStreak consecutive ticks (default 12, about a fifth of a
// second at 60Hz). This is what keeps a cost estimate that hovers exactly
// on a k boundary from visibly flapping the paced frame rate.
function sceneFramePacingCommitK(activeK = 1, pendingK = 1, pendingStreak = 0, commitStreak = 12) {
  if (pendingK === activeK) return activeK;
  return pendingStreak >= commitStreak ? pendingK : activeK;
}
// sceneFramePacingObserveTickGate is the TICK COUNTER render gate: it
// counts real rAF ticks since the last render and fires once that count
// reaches the active k, then resets to zero. Because the comparison always
// uses the CURRENT k, a k change taking effect mid-count self-corrects on
// the very next tick instead of needing a manual reset.
function sceneFramePacingObserveTickGate(ticksSinceRender = 0, activeK = 1) {
  var next = ticksSinceRender + 1;
  return { shouldRender: next >= activeK, ticksSinceRender: next >= activeK ? 0 : next };
}
// sceneFramePacingAdvanceOnTick composes the helpers above into the one
// call scheduleNextAnimationFrame's rAF callback makes per tick. Every
// argument is the governor's OWN state going in (see the framePacing*
// closure variables); the caller destructures every field of the return
// value back into its own state. vsyncSampleMS is this tick's raw delta
// already reduced by sceneFramePacingMedianOf3; minIntervalMS is
// sceneAnimationFrameIntervalMS()'s result (0 when the scene authored no
// frameIntervalMS/MaxFrameRate/MaxFPS cap).
function sceneFramePacingAdvanceOnTick(vsyncSampleMS = 0, vsyncEstimateMS = 0, costEstimateMS = 0, activeK = 1, pendingK = 1, pendingStreak = 0, ticksSinceRender = 0, minIntervalMS = 0, commitStreak = 12) {
  var nextVsyncEstimateMS = sceneFramePacingBlendVsync(vsyncEstimateMS, vsyncSampleMS);
  var costCandidateK = sceneFramePacingCandidateK(nextVsyncEstimateMS, costEstimateMS);
  var boundCandidateK = sceneFramePacingMinKForInterval(nextVsyncEstimateMS, minIntervalMS);
  var observed = sceneFramePacingObserveCandidate(pendingK, pendingStreak, Math.max(costCandidateK, boundCandidateK));
  var nextActiveK = sceneFramePacingCommitK(activeK, observed.pendingK, observed.pendingStreak, commitStreak);
  var gate = sceneFramePacingObserveTickGate(ticksSinceRender, nextActiveK);
  return { vsyncEstimateMS: nextVsyncEstimateMS, activeK: nextActiveK, pendingK: observed.pendingK, pendingStreak: observed.pendingStreak, ticksSinceRender: gate.ticksSinceRender, shouldRender: gate.shouldRender };
}
function sceneWebGPUInFlightBusy(r: any): boolean {
  const fp = r && typeof r.getFrameProgress === "function" ? r.getFrameProgress() : null;
  const busy = Boolean(fp && fp.inFlight >= 2);
  if (busy) fp.busyTicks = (fp.busyTicks || 0) + 1;
  return busy;
}
