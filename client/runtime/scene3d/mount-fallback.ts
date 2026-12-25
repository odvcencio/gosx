// mount-fallback.ts — what a mount draws with after its renderer failed.

// What the fallback and the recovery code need from their mount. Read the
// renderer and the canvas again after each swap.
interface SceneRendererHost extends SceneMountHost {
  capability: any;
  renderer(): any;
  // A canvas sized like the current one, for a renderer that cannot use that one.
  newCanvas(): any;
  // Puts the canvas in the page in place of the current one. Does nothing for the current one.
  useCanvas(canvas: any, reason: string): boolean;
  swap(renderer: any, reason: string): boolean;
  // Draws the last bundle with the new renderer and asks for a measured frame.
  redraw(reason: string): void;
}

// createSceneRendererFallback steps a mount down from WebGPU to WebGL to
// Canvas2D, as far as the scene and its backend caps allow. ended runs after
// the last step failed and the authored fallback is on the page.
function createSceneRendererFallback(host: SceneRendererHost, authored: { element: any; show(): void }, ended: (reason: string) => void) {
  const { mount, props, capability, sceneState } = host;
  // WebGL fallback owner: null = idle, 0 = settled, false = terminal, or the
  // renderer generation owning a pending fetch (so stale completions lose).
  let owner: object | 0 | false | null = sceneWebGLRendererFactory() ? 0 : null;

  // "ended" for good, "loading" while this renderer waits for the WebGL chunk,
  // else "". A mount draws only while this is "".
  function state(): "ended" | "loading" | "" {
    return owner === false ? "ended" : owner === host.renderer() ? "loading" : "";
  }

  function end(reason: string) {
    owner = false;
    applySceneRendererState(mount, { kind: "unsupported" }, sceneDebugAttr(mount, sceneAttr("renderer-fallback")) || reason, []);
    setAttrValue(mount, sceneAttr("ready"), "false");
    if (authored.element) { authored.show(); host.canvas().hidden = true; }
    ended(reason);
  }

  function settle(reason: string, pending: object, error?: Error) {
    if (host.disposed() || pending !== host.renderer() || owner !== pending) return;
    owner = 0;
    if (error) {
      gosxSceneEmit("warn", "webgl-fallback-chunk-failed", {
        reason: reason || "", error: error && error.message ? String(error.message) : String(error || ""),
      });
    }
    if (fallbackSceneRenderer(reason)) {
      host.redraw(reason);
      return;
    }
    end(reason);
    if (!error) gosxSceneEmit("warn", "webgl-fallback-chunk-unusable", { reason: reason || "" });
  }

  // Lazily load the WebGL rung without reviving the condemned WebGPU renderer.
  // The generation owner makes stale completions inert and bounds the fetch.
  function defer(reason: string) {
    if (owner !== null) {
      return false;
    }
    const pending = owner = host.renderer();
    gosxSceneEmit("info", "webgl-fallback-chunk-fetch", { reason: reason || "" });
    ensureWebGLFeatureLoaded().then(function() { settle(reason, pending); })
      .catch(function(error: any) { settle(reason, pending, error); });
    return true;
  }

  // Runs make on the current canvas, unless that one is ruled out, and then on
  // a new canvas. Returns the canvas with what make gave for it.
  function onCanvas(replace: boolean, make: (canvas: any) => any) {
    let canvas = host.canvas();
    let made = replace ? null : make(canvas);
    if (!made) made = make(canvas = host.newCanvas());
    return made ? { canvas, made } : null;
  }

  // A WebGL renderer and its canvas, neither of them in use yet, or null.
  function createWebGL(reason: string, fallbackProps = props, replace = sceneFallbackRequiresReplacementCanvas(reason)) {
    const webgl = onCanvas(replace, (canvas) => createSceneWebGLResult(canvas, fallbackProps, capability, reason || "webgl-fallback")?.renderer);
    return webgl && { canvas: webgl.canvas, renderer: webgl.made };
  }

  function refuse(event: string, detail: object, reason: string) {
    gosxSceneEmit("warn", event, detail);
    applySceneRendererState(mount, host.renderer(), reason, []);
    return false;
  }

  function fallbackSceneRenderer(reason: string): boolean {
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
      if (!sceneWebGLRendererFactory() && defer(fallbackReason)) {
        return false;
      }
      const webgl = createWebGL(fallbackReason, fallbackProps);
      if (webgl) {
        host.useCanvas(webgl.canvas, fallbackReason);
        return host.swap(webgl.renderer, fallbackReason);
      }
    }
    if (sceneFirstWaterEntry(fallbackProps)) {
      // Canvas2D and generic WebGL cannot represent the water
      // simulation. Expose the backend failure instead of swapping
      // to a renderer that would produce a plausible-but-blank demo.
      const waterReason = "water-webgl2-unavailable";
      applySceneRendererState(mount, host.renderer(), waterReason, []);
      publishSceneWaterRendererState(mount, sceneState, null, waterReason);
      gosxSceneEmit("warn", "water-renderer-fallback-unavailable", {
        reason: fallbackReason,
      });
      return false;
    }
    const capable = backendCaps && Array.isArray(backendCaps.capable) ? backendCaps.capable.slice() : [];
    if (!allowWebGLFallback && !allowCanvasFallback) {
      return refuse("renderer-fallback-disallowed", { reason: fallbackReason, capable }, fallbackReason);
    }
    if (sceneRequiresWebGL(props)) {
      return refuse("renderer-fallback-disabled", { reason: reason || "" }, reason || "webgl-required");
    }
    if (!allowCanvasFallback) {
      return refuse("renderer-canvas-fallback-disallowed", { reason: fallbackReason, capable }, fallbackReason);
    }
    const flat = onCanvas(sceneFallbackRequiresReplacementCanvas(fallbackReason),
      (canvas) => typeof canvas.getContext === "function" ? canvas.getContext("2d") : null);
    if (!flat) {
      gosxSceneEmit("warn", "renderer-fallback-unavailable", { reason: fallbackReason });
      return false;
    }
    host.useCanvas(flat.canvas, fallbackReason);
    return host.swap(createSceneCanvasRenderer(flat.made, flat.canvas), fallbackReason);
  }

  return { state, end, createWebGL, run: fallbackSceneRenderer };
}
