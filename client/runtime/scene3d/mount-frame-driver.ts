// External frame driver for a mount (handle.setFrameDriver).
//
// A driver owns the frame loop in place of the mount's requestAnimationFrame,
// for example a WebXR session. Contract:
//
//   requestFrame(callback) -> handle   call callback(nowMS, {views, camera}) once
//   cancelFrame(handle)                drop a requested frame
//   onEnd(listener) -> unsubscribe     optional: the driver stopped by itself
//   released(reason)                   optional: the mount let the driver go
//
// views is the renderer contract frameMeta.views: [{viewMatrix,
// projectionMatrix, viewport: {x,y,width,height}, target}]. While a driver is
// installed every frame it delivers is drawn: the mount's frame cap, pacing
// and page visibility do not apply, and scene changes wait for the next driver
// frame. A paused scene still draws each frame with its clock frozen. camera is
// an optional scene camera covering every view; without one the mount derives it
// from the views. The bundle is built and culled with it for that frame only,
// and the page's camera outputs never report it.
//
// reason is "cleared" (setFrameDriver(null) or the remover), "replaced",
// "ended" (onEnd), "failed" (requestFrame threw), "renderer-changed" or
// "disposed".

function createSceneFrameDriverHost(mountHooks: {
  takeOver: () => void;
  render: (nowMS: number, views: any[] | null) => void;
  handBack: () => void;
  coveringCamera?: (views: any[]) => any;
}) {
  let driver: any = null;
  let request: any = null;
  let unsubscribe: any = null;
  let views: any[] | null = null;
  let camera: any = null;

  function release(reason: string) {
    const previous = driver;
    if (!previous) return false;
    driver = null;
    views = null;
    camera = null;
    if (request !== null) {
      // A driver that ended already dropped its frames.
      try { previous.cancelFrame(request.handle); } catch (_) {}
      request = null;
    }
    const stop = unsubscribe;
    unsubscribe = null;
    if (typeof stop === "function") { try { stop(); } catch (_) {} }
    try { previous.released?.(reason); } catch (error) { console.error("[gosx] scene3d frame driver release failed", error); }
    return true;
  }

  function end(owner: any, reason: string) {
    if (driver !== owner || !release(reason)) return;
    mountHooks.handBack();
  }

  function requestNext(owner: any) {
    if (driver !== owner || request !== null) return;
    const pending: any = { handle: null };
    request = pending;
    try {
      pending.handle = owner.requestFrame(function(now: any, frame?: any) {
        if (driver !== owner || request !== pending) return;
        request = null;
        views = frame && Array.isArray(frame.views) && frame.views.length ? frame.views : null;
        camera = frame?.camera || null;
        try {
          if (views && !camera && mountHooks.coveringCamera) {
            camera = mountHooks.coveringCamera(views);
            // Culling with the page camera would drop what the views see.
            if (camera === null) return;
          }
          mountHooks.render(typeof now === "number" ? now : 0, views);
        } catch (error) {
          console.error("[gosx] scene3d driven frame failed", error);
        } finally {
          views = null;
          camera = null;
          requestNext(owner);
        }
      });
    } catch (error) {
      console.error("[gosx] scene3d frame driver requestFrame failed", error);
      request = null;
      end(owner, "failed");
    }
  }

  return {
    active: () => driver !== null,
    views: () => views,
    camera: () => camera,
    set(next: any) {
      if (next != null && (typeof next.requestFrame !== "function" || typeof next.cancelFrame !== "function")) {
        throw new TypeError("frame driver needs requestFrame and cancelFrame");
      }
      if (!next) {
        if (release("cleared")) mountHooks.handBack();
        return function() {};
      }
      if (driver !== next) {
        release("replaced");
        driver = next;
        mountHooks.takeOver();
        if (typeof next.onEnd === "function") {
          const stop = next.onEnd(function() { end(next, "ended"); });
          if (driver === next) unsubscribe = stop;
        }
        requestNext(next);
      }
      return function() { end(next, "cleared"); };
    },
    rendererChanged() { if (driver) end(driver, "renderer-changed"); },
    dispose() { release("disposed"); },
  };
}

// One camera that sees what every view sees, for a driver that sends none. The
// math ships with the WebGL and XR session chunks. null means it is loading, and
// undefined means draw with the page camera.
function sceneViewsCoveringCamera(pageCamera: () => any) {
  let failed = false;
  return function(views: any[]) {
    const api = (window as any).__gosx_scene3d_views;
    if (api) {
      try { return api.cullCamera(views, pageCamera()); } catch (_e) { return undefined; }
    }
    if (failed) return undefined;
    void Promise.resolve(ensureSceneGatedFeatureLoaded("xr-session", "gosxScene3dXrSessionUrl", ""))
      .then(() => { if (!(window as any).__gosx_scene3d_views) failed = true; }, () => { failed = true; });
    return null;
  };
}
