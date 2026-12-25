// mount-viewport.ts — viewport, motion and lifecycle observers.
// @ts-check
//
// Resolves the device pixel ratio and the canvas size, watches the mount for
// resize, watches the reduced-motion preference, and pauses a scene that
// scrolls out of view. Every scene needs this.
/**
 * @typedef {object} GoSXSceneViewportState
 * @property {number} cssWidth
 * @property {number} cssHeight
 * @property {number} drawWidth
 * @property {number} drawHeight
 */
  function scenePhoneDevicePixelRatioCap(capability: any) {
    const environment = sceneEnvironmentState() || {};
    const coarse = Boolean(capability && capability.coarsePointer) || sceneMediaQueryMatches("(pointer: coarse)");
    const display = typeof window !== "undefined" && window.screen;
    const width = sceneNumber(display && display.width, sceneNumber(environment.viewportWidth, 0));
    const height = sceneNumber(display && display.height, sceneNumber(environment.viewportHeight, 0));
    const shortSide = width > 0 && height > 0 ? Math.min(width, height) : width;
    return coarse && shortSide > 0 && shortSide <= 600 ? 1.5 : Infinity;
  }

  function sceneViewportDevicePixelRatio(props: any, maxDevicePixelRatio: any, minDevicePixelRatio: any) {
    const environment = sceneEnvironmentState();
    const preferred = sceneNumber(
      props && (props.devicePixelRatio || props.pixelRatio),
      sceneNumber(window && window.devicePixelRatio, sceneNumber(environment && environment.devicePixelRatio, 1)),
    );
    const cap = Math.max(1, sceneNumber(maxDevicePixelRatio, 1));
    return Math.max(Math.max(1, Math.min(cap, sceneNumber(minDevicePixelRatio, 1))), Math.min(cap, preferred));
  }

  function sceneViewportFromMount(mount: any, props: any, base: any, canvas: any, capability: any, adaptiveQuality: any) {
    let cssWidth = base.baseWidth;
    let cssHeight = base.baseHeight;
    const useMeasuredHeight = sceneBool(props && (props.fillHeight || props.responsiveHeight), false);
    if (base.responsive) {
      const mountRect = mount && typeof mount.getBoundingClientRect === "function"
        ? mount.getBoundingClientRect()
        : null;
      const canvasRect = canvas && typeof canvas.getBoundingClientRect === "function"
        ? canvas.getBoundingClientRect()
        : null;
      // Canvas backing size and projected overlays share local CSS coordinates.
      // Bounding rectangles include ancestor transforms (e.g. a fitted slide).
      const measuredCanvasWidth = canvas && canvas.clientWidth || sceneNumber(canvasRect && canvasRect.width, 0);
      const measuredMountWidth = mount && mount.clientWidth || sceneNumber(mountRect && mountRect.width, 0);
      const measuredCanvasHeight = canvas && canvas.clientHeight || sceneNumber(canvasRect && canvasRect.height, 0);
      let measuredMountHeight = sceneNumber(mountRect && mountRect.height, 0);
      const mountClientHeight = sceneNumber(mount && mount.clientHeight, 0);
      if (mountClientHeight > 0 && typeof window !== "undefined" && window && typeof window.getComputedStyle === "function") {
        let mountStyle = null;
        try {
          mountStyle = window.getComputedStyle(mount);
        } catch (_error) {}
        const paddingTop = Math.max(0, sceneNumber(parseFloat((mountStyle && mountStyle.paddingTop)!), 0));
        const paddingBottom = Math.max(0, sceneNumber(parseFloat((mountStyle && mountStyle.paddingBottom)!), 0));
        // clientHeight excludes borders; subtract padding to match the content box
        // used by the canvas's width:100% sizing.
        measuredMountHeight = Math.max(0, mountClientHeight - paddingTop - paddingBottom);
      }
      if (measuredCanvasWidth > 0 && (measuredMountWidth <= 0 || measuredCanvasWidth <= measuredMountWidth * 1.5)) {
        cssWidth = measuredCanvasWidth;
      } else if (measuredMountWidth > 0) {
        cssWidth = measuredMountWidth;
      }
      // A fill-bound scene uses the mount's content-box height, not the
      // canvas's replaced-element aspect ratio. The canvas is block-level and
      // the label layer is absolute, so a content-sized mount feeds back only
      // the canvas height and cannot add line-box, padding, or overlay height.
      // Use the canvas only when the mount has not acquired a real box yet.
      const measuredHeight = useMeasuredHeight && measuredMountHeight > 0
        ? measuredMountHeight
        : measuredCanvasWidth > 0 && (measuredMountWidth <= 0 || measuredCanvasWidth <= measuredMountWidth * 1.5)
          ? measuredCanvasHeight
          : measuredMountHeight;
      if (useMeasuredHeight && measuredHeight > 0) {
        cssHeight = measuredHeight;
      } else if (cssWidth > 0) {
        cssHeight = cssWidth / Math.max(0.0001, base.aspectRatio);
      }
    }
    cssWidth = Math.max(1, Math.round(cssWidth));
    cssHeight = Math.max(1, Math.round(cssHeight));
    const capabilityMaxDevicePixelRatio = defaultSceneMaxDevicePixelRatio(capability);
    const minDevicePixelRatio = Math.max(1, Math.min(2, sceneNumber(
      props && (props.minDevicePixelRatio != null ? props.minDevicePixelRatio : props.minPixelRatio),
      1,
    )));
    let maxDevicePixelRatio = Math.max(
      1,
      base.explicitMaxDevicePixelRatio > 0
        ? Math.min(base.explicitMaxDevicePixelRatio, capabilityMaxDevicePixelRatio)
        : capabilityMaxDevicePixelRatio,
    );
    if (adaptiveQuality && adaptiveQuality.enabled && adaptiveQuality.currentMaxDevicePixelRatio > 0) {
      maxDevicePixelRatio = Math.max(
        1,
        Math.min(maxDevicePixelRatio, adaptiveQuality.currentMaxDevicePixelRatio),
      );
    }
    maxDevicePixelRatio = Math.max(maxDevicePixelRatio, minDevicePixelRatio);
    if (base.explicitMaxDevicePixelRatio > 0) {
      maxDevicePixelRatio = Math.min(maxDevicePixelRatio, base.explicitMaxDevicePixelRatio);
    }
    // maxPixels caps the render target by TOTAL backing pixels, which
    // maxDevicePixelRatio cannot: a ratio knows nothing about how large the
    // display is. The same props that push ~2 MP on a 1080p/DPR-1 screen push
    // ~6 MP on a Retina laptop, so any fill-bound scene (large soft sprites,
    // a big water surface, a multi-pass post-FX chain) silently costs 3x more
    // there and falls off a cliff. Deriving the ratio from a pixel budget makes
    // the cap resolution-aware. Zero uses 1080p; -1 explicitly opts out.
    const pixelBudget = sceneNumber(props && (props.maxPixels != null ? props.maxPixels : props.maxRenderPixels), 0);
    const authoredMinRatio = Math.max(0, sceneNumber(props && props.minDevicePixelRatio, 0));
    const maxPixels = pixelBudget === -1 ? 0 : pixelBudget > 0 ? pixelBudget
      : Math.max(2073600, cssWidth * cssHeight * authoredMinRatio * authoredMinRatio);
    if (maxPixels > 0) {
      const cssPixels = Math.max(1, cssWidth * cssHeight);
      const budgetRatio = Math.sqrt(maxPixels / cssPixels);
      maxDevicePixelRatio = Math.max(1, Math.min(maxDevicePixelRatio, budgetRatio));
    }
    // An authored maximum overrides the automatic phone cap. Quality and
    // total-pixel budgets still apply, and the canvas keeps its CSS dimensions.
    if (!(base.explicitMaxDevicePixelRatio > 0)) {
      maxDevicePixelRatio = Math.min(maxDevicePixelRatio, scenePhoneDevicePixelRatioCap(capability));
    }
    let devicePixelRatio = sceneViewportDevicePixelRatio(props, maxDevicePixelRatio, minDevicePixelRatio);
    let pixelWidth = Math.max(1, Math.round(cssWidth * devicePixelRatio));
    let pixelHeight = Math.max(1, Math.round(cssHeight * devicePixelRatio));
    if (maxPixels > 0 && pixelWidth * pixelHeight > maxPixels) {
      const budgetRatio = Math.sqrt(maxPixels / Math.max(1, cssWidth * cssHeight));
      devicePixelRatio = Math.min(devicePixelRatio, budgetRatio);
      pixelWidth = Math.max(1, Math.floor(cssWidth * devicePixelRatio));
      pixelHeight = Math.max(1, Math.floor(cssHeight * devicePixelRatio));
    }
    return {
      cssWidth,
      cssHeight,
      devicePixelRatio,
      pixelWidth,
      pixelHeight,
    };
  }

  function sceneViewportEnvironmentSignature(environment: any) {
    if (!environment || typeof environment !== "object") {
      return "";
    }
    return [
      sceneNumber(environment.devicePixelRatio, 1).toFixed(3),
      Math.round(sceneNumber(environment.viewportWidth, 0)),
      Math.round(sceneNumber(environment.viewportHeight, 0)),
      Math.round(sceneNumber(environment.visualViewportWidth, 0)),
      Math.round(sceneNumber(environment.visualViewportHeight, 0)),
      environment.visualViewportActive ? "1" : "0",
    ].join("|");
  }

  function applySceneViewport(mount: any, canvas: any, labelLayer: any, viewport: any, base: any) {
    if (!mount || !canvas || !viewport) {
      return viewport;
    }
    const canvasOffsetLeft = sceneNumber(canvas.offsetLeft, 0);
    const canvasOffsetTop = sceneNumber(canvas.offsetTop, 0);
    setAttrValue(mount, "data-gosx-scene3d-css-width", viewport.cssWidth);
    setAttrValue(mount, "data-gosx-scene3d-css-height", viewport.cssHeight);
    setAttrValue(mount, "data-gosx-scene3d-pixel-ratio", viewport.devicePixelRatio);
    setStyleValue(mount.style, "--gosx-scene-css-width", viewport.cssWidth + "px");
    setStyleValue(mount.style, "--gosx-scene-css-height", viewport.cssHeight + "px");
    setStyleValue(mount.style, "--gosx-scene-pixel-ratio", String(viewport.devicePixelRatio));
    // A canvas transferred to the offscreen worker is sized there.
    if (!canvas.__gosxOffscreen) {
      if (canvas.width !== viewport.pixelWidth) { canvas.width = viewport.pixelWidth; canvas.setAttribute("width", String(viewport.pixelWidth)); }
      if (canvas.height !== viewport.pixelHeight) { canvas.height = viewport.pixelHeight; canvas.setAttribute("height", String(viewport.pixelHeight)); }
    }
    if (labelLayer) {
      // The canvas is a direct child of the positioned mount. Its offsets
      // share the absolute label layer's local CSS coordinate system.
      const left = canvasOffsetLeft;
      const top = canvasOffsetTop;
      labelLayer.style.position = "absolute";
      labelLayer.style.left = left + "px";
      labelLayer.style.top = top + "px";
      labelLayer.style.right = "auto";
      labelLayer.style.bottom = "auto";
      labelLayer.style.width = viewport.cssWidth + "px";
      labelLayer.style.height = viewport.cssHeight + "px";
    }
    if (base && !base.responsive) {
      canvas.style.width = viewport.cssWidth + "px";
      canvas.style.height = viewport.cssHeight + "px";
    } else {
      canvas.style.width = "100%";
      canvas.style.height = "auto";
      // A responsive Scene3D canvas is a block so it does not add an inline
      // baseline gap to a content-sized mount. The label layer is an absolute
      // overlay above, so neither child can add another viewport height.
      canvas.style.display = "block";
    }
    return viewport;
  }

  function observeSceneViewport(mount: any, refresh: any) {
    if (!mount || typeof refresh !== "function") {
      return function() {};
    }
    let resizeObserver: any = null;
    let windowResizeListener: any = null;
    let stopEnvironment: any = null;

    // Coalesce ResizeObserver / window.resize fires via a microtask flag so
    // rapid-fire events (e.g., Firefox subpixel canvas dim fluctuations during
    // scroll) collapse into at most one refresh per synchronous burst. Without
    // this guard, each fire calls scheduleRender unconditionally and piles
    // renders on top of the already-running rAF loop — observed as progressive
    // scroll jank on Firefox. A microtask-based flag is used rather than rAF
    // so the dedup doesn't leak a pending rAF across viewport activation
    // transitions (see runtime.test.js offscreen-rerender deferral test).
    var resizeRefreshPending = false;
    function scheduleResizeRefresh() {
      if (resizeRefreshPending) {
        return;
      }
      resizeRefreshPending = true;
      Promise.resolve().then(() => { resizeRefreshPending = false; refresh("resize"); });
    }

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(scheduleResizeRefresh);
      resizeObserver.observe?.(mount);
    } else {
      windowResizeListener = scheduleResizeRefresh;
      window.addEventListener?.("resize", windowResizeListener);
    }

    let environmentSignature = sceneViewportEnvironmentSignature(sceneEnvironmentState());
    stopEnvironment = window.__gosx.environment?.observe?.(function(environment: any) {
      const nextSignature = sceneViewportEnvironmentSignature(environment);
      if (environmentSignature === nextSignature) {
        return;
      }
      environmentSignature = nextSignature;
      refresh("environment");
    }, { immediate: false });

    return function() {
      resizeObserver?.disconnect?.();
      if (windowResizeListener) window.removeEventListener?.("resize", windowResizeListener);
      stopEnvironment?.();
    };
  }

  function initialSceneLifecycleState() {
    const environment = sceneEnvironmentState();
    return {
      pageVisible: environment ? Boolean(environment.pageVisible) : String(document && document.visibilityState || "visible").toLowerCase() !== "hidden",
      inViewport: true,
    };
  }

  function initialSceneMotionState(props: any) {
    const respectReducedMotion = sceneBool(props && props.respectReducedMotion, true);
    const environment = sceneEnvironmentState();
    return {
      respectReducedMotion,
      reducedMotion: respectReducedMotion && environment
        ? Boolean(environment.reducedMotion)
        : sceneMediaQueryMatches("(prefers-reduced-motion: reduce)"),
    };
  }

  function applySceneMotionState(mount: any, motion: any) {
    if (!mount || !motion) {
      return;
    }
    setAttrValue(mount, "data-gosx-scene3d-reduced-motion", motion.reducedMotion ? "true" : "false");
  }

  function observeSceneMotion(mount: any, motion: any, onChange: any) {
    if (!mount || !motion || typeof onChange !== "function") {
      return function() {};
    }

    applySceneMotionState(mount, motion);
    const observeEnv = motion.respectReducedMotion && window.__gosx.environment?.observe;
    if (!observeEnv) return function() {};
    return observeEnv(function(environment: any) {
      const next = Boolean(environment && environment.reducedMotion);
      if (motion.reducedMotion === next) {
        return;
      }
      motion.reducedMotion = next;
      applySceneMotionState(mount, motion);
      onChange("motion");
    }, { immediate: false });
  }

  function applySceneLifecycleState(mount: any, lifecycle: any) {
    if (!mount || !lifecycle) {
      return;
    }
    setAttrValue(mount, "data-gosx-scene3d-page-visible", lifecycle.pageVisible ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-in-viewport", lifecycle.inViewport ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-active", lifecycle.pageVisible && lifecycle.inViewport ? "true" : "false");
  }

  function sceneLifecyclePinnedToViewport(mount: any) {
    if (!mount || typeof window.getComputedStyle !== "function") {
      return false;
    }
    try {
      const position = String(window.getComputedStyle(mount).position || "").toLowerCase();
      return position === "fixed";
    } catch (_error) {
      return false;
    }
  }

  function observeSceneLifecycle(mount: any, lifecycle: any, onChange: any) {
    if (!mount || !lifecycle || typeof onChange !== "function") {
      return function() {};
    }

    let stopIntersection: any = null;
    let stopEnvironment: any = null;

    if (sceneLifecyclePinnedToViewport(mount)) {
      lifecycle.inViewport = true;
    } else if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(function(entries) {
        for (const entry of entries || []) {
          if (!entry || entry.target !== mount) {
            continue;
          }
          const next = entry.isIntersecting !== false && sceneNumber(entry.intersectionRatio, 1) > 0;
          if (lifecycle.inViewport === next) {
            continue;
          }
          lifecycle.inViewport = next;
          applySceneLifecycleState(mount, lifecycle);
          onChange("intersection");
        }
      }, { threshold: [0, 0.01, 0.25] });
      observer.observe?.(mount);
      stopIntersection = () => observer.disconnect?.();
    }

    stopEnvironment = window.__gosx.environment?.observe?.(function(environment: any) {
      const next = Boolean(environment?.pageVisible);
      if (lifecycle.pageVisible === next) return;
      lifecycle.pageVisible = next;
      applySceneLifecycleState(mount, lifecycle);
      onChange("visibility");
    }, { immediate: false });

    applySceneLifecycleState(mount, lifecycle);
    return function() {
      stopIntersection?.();
      stopEnvironment?.();
    };
  }

// The canvas a mount draws into, at its base size before the first layout.
function createSceneViewportCanvas(props: any, viewportBase: any, attr: string) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute(attr, "true");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", props.label || "Interactive GoSX 3D scene");
  canvas.style.maxWidth = "100%";
  canvas.style.borderRadius = "inherit";
  canvas.width = viewportBase.baseWidth;
  canvas.height = viewportBase.baseHeight;
  canvas.setAttribute("width", String(viewportBase.baseWidth));
  canvas.setAttribute("height", String(viewportBase.baseHeight));
  return canvas;
}

// Swaps point and instance data by camera distance before a render bundle is built.
// sceneApplyLOD lives in the lazily fetched decompress chunk. Resolve it
// through the API object each frame; the mount awaited the chunk before it
// built the state, so this lookup finds it.
function applySceneFrameLOD(props: any, sceneState: any, controlHandle: any, timeSeconds: number) {
  const applyLOD = sceneDecompressAPIFunction("sceneApplyLOD");
  if (!applyLOD || !props.compression || !props.compression.lod) return;
  const cam = sceneCurrentControlCamera(controlHandle.controller, sceneState.camera, sceneState._scrollCamera);
  const groups = sceneState.groups?.length ? (window as any).__gosx_scene3d_hierarchy_api?.matrices(sceneState, timeSeconds) : null;
  for (const entries of [sceneState.points, sceneState.instancedMeshes || []]) {
    for (const entry of entries) applyLOD(entry, cam.x || 0, cam.y || 0, cam.z || 0, groups?.get(entry.parentNode));
  }
}

// One hidden element per scene node in the frame, so that tools and tests can
// find a node in the DOM.
function sceneSyncNodeSentinelLayer(sentinelLayer: any, sentinels: Map<string, any>, bundle: any) {
  const next = new Set<string>();
  const collect = function(entries: any) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const id = entry?.id;
      if (id != null && String(id).trim() !== "") next.add(String(id));
    }
  };
  for (const key of ["meshObjects", "objects", "points", "instancedMeshes", "computeParticles", "lights", "labels", "sprites", "html"]) {
    collect(bundle && bundle[key]);
  }
  for (const batch of (bundle && bundle.instancedMeshes) || []) {
    if (batch._gosxObjectBatch) for (const id of batch.sourceObjectIds) if (id) next.add(id);
  }
  next.forEach(function(id) {
    if (sentinels.has(id)) return;
    const sentinel = document.createElement("div");
    sentinel.setAttribute("data-gosx-scene-node", id);
    sentinel.setAttribute("aria-hidden", "true");
    sentinel.style.position = "absolute";
    sentinel.style.left = "0";
    sentinel.style.top = "0";
    sentinel.style.width = "1px";
    sentinel.style.height = "1px";
    sentinel.style.opacity = "0";
    sentinel.style.pointerEvents = "auto";
    sentinelLayer.appendChild(sentinel);
    sentinels.set(id, sentinel);
  });
  sentinels.forEach(function(sentinel, id) {
    if (next.has(id)) return;
    if (sentinel.parentNode === sentinelLayer) sentinelLayer.removeChild(sentinel);
    sentinels.delete(id);
  });
}

// Scroll-driven camera: scroll input should be visible immediately even
// when an animated scene already has a frame loop running. The returned
// function stops listening.
function observeSceneScrollCamera(sceneState: any, scheduleRender: (reason: string) => void): () => void {
  if (!sceneState._scrollCamera) return () => {};
  sceneState._scrollCamera._progress = 0;
  sceneState._scrollCamera._smoothProgress = 0;
  sceneUpdateScrollCameraMetrics(sceneState._scrollCamera, true);
  const scrollHandler = function() {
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
  const isTouchDevice =
    (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0) ||
    ("ontouchstart" in window);
  let visualViewportScrollHandler: any = null;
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
  return function() {
    window.removeEventListener("scroll", scrollHandler);
    if (visualViewportScrollHandler && window.visualViewport && typeof window.visualViewport.removeEventListener === "function") {
      window.visualViewport.removeEventListener("scroll", visualViewportScrollHandler);
      window.visualViewport.removeEventListener("resize", visualViewportScrollHandler);
    }
  };
}

// sceneUpdateMountProps merges a partial props object into the mount's
// live props in place. Most Scene3D state (models, points, postFX,
// camera, ...) is already reachable through applyCommands(), which
// re-derives sceneState from the command payload. A handful of
// fields are instead read once at mount time into closure-captured
// derived state — currently just maxDevicePixelRatio/maxPixelRatio,
// baked into viewportBase — so patching props alone would not take
// effect. This is the minimal escape hatch for those: it mutates the
// live props object and, for viewport-affecting keys, recomputes
// viewportBase and returns true for a re-measured render. Used by progressive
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
function sceneUpdateMountProps(partial: any, props: any, mount: any, sceneState: any, viewportBase: any, adaptiveQuality: any, domRegionTracker: ReturnType<typeof sceneLazyDOMRegionTracker>): boolean {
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
  }
  sceneUpdateGovernorSettings(adaptiveQuality, props, partial);
  const bindings = sceneDOMRegionBindings(partial);
  if (bindings !== undefined) domRegionTracker.configureBindings(bindings);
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
  if (Object.prototype.hasOwnProperty.call(partial, "postEffects")) {
    domRegionTracker.configure(sceneState.postEffects);
  }
  if (touchedViewport) Object.assign(viewportBase, sceneViewportBase(props));
  return touchedViewport;
}
