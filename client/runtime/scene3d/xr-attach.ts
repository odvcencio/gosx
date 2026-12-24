// The part of WebXR that every scene.XR page needs: the support check and the
// enter button. The session itself (xr-session.ts) is a second chunk, loaded
// only where the device supports a session, so visitors without a headset do not
// download it.

export interface SceneXRAttachEnv {
  xr?: any;
  // Passed on to the session.
  session?: Record<string, any>;
  // Loads the session chunk.
  load?: () => Promise<any>;
}

function sceneXRLoadSession(): Promise<any> {
  return (window as any).__gosx_scene3d_api.ensureLazyChunkLoaded("xr-session").then((result: any) => result.api);
}

const sceneXRMounts = new WeakMap<object, () => void>();

// attachSceneXR adds the enter control for scene.XR to a mount. It returns the
// function that removes it, and does nothing on a mount that already has one.
export function attachSceneXR(mount: any, props: any, env: SceneXRAttachEnv = {}) {
  const config = props?.xr;
  const existing = sceneXRMounts.get(mount);
  if (existing || !config || !mount) return existing || (() => {});
  const xr = env.xr ?? (globalThis.navigator as any)?.xr;
  let session: any = null, button: any = null, active: any = null, busy = false, removed = false;
  const label = config.enterLabel || (config.mode === "immersive-ar" ? "Enter AR" : "Enter VR");
  const show = () => { if (button) button.textContent = active ? config.exitLabel || "Exit XR" : label; };
  const failed = (error: any) => mount.setAttribute("data-gosx-scene3d-xr-error", String(error?.message || error));
  const webgpu = () => mount.getAttribute("data-gosx-scene3d-renderer") === "webgpu";
  // A WebGPU mount needs the browser's WebGPU binding for XR; without it the
  // mount moves to WebGL2, which every WebXR browser can present.
  const useWebGL = async () => {
    for (let tries = 0; !mount.__gosxScene3DHandle && !removed && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    return Boolean(await mount.__gosxScene3DHandle?.useWebGL?.("webxr"));
  };
  const drawable = async () => !webgpu() || Boolean(env.session?.gpuBindingFactory) || typeof (globalThis as any).XRGPUBinding === "function" || useWebGL();
  const onClick = () => {
    if (busy) return;
    if (active) { void active.end(); return; }
    busy = true;
    mount.removeAttribute("data-gosx-scene3d-xr-error");
    // No await before this call: the session request needs the click's activation.
    session.enter(mount, config, { xr, ...env.session, onEnd: () => { active = null; show(); } }).then(
      (started: any) => { busy = false; active = started; if (removed) void started.end(); show(); },
      (error: any) => {
        busy = false;
        failed(error);
        // The browser has the binding but refuses a WebGPU session: the next click uses WebGL2.
        if (error?.name === "NotSupportedError" && webgpu()) void useWebGL();
        (window as any)?.__gosx_emit?.("warn", "scene3d", "xr-start-failed", { error: String(error?.message || error) });
      });
  };
  const check = async () => {
    let supported = false;
    try { supported = Boolean(await xr?.isSessionSupported?.(config.mode || "immersive-vr")); } catch (_) {}
    // The session chunk is here before the button, so a click never waits for it.
    // The loader reports a failure; the next devicechange tries again.
    if (supported && !removed && !session) {
      try { session = await (env.load || sceneXRLoadSession)(); mount.removeAttribute("data-gosx-scene3d-xr-error"); }
      catch (error) { failed(error); return; }
    }
    try { supported = supported && await drawable(); } catch (_) { supported = false; }
    if (removed) return;
    if (supported && !button) {
      button = mount.ownerDocument.createElement("button");
      button.setAttribute("type", "button");
      button.setAttribute("data-gosx-scene3d-xr-enter", "");
      button.setAttribute("style", "position:absolute;bottom:16px;left:50%;transform:translateX(-50%);z-index:10;" +
        "min-height:44px;padding:8px 20px;font:600 16px system-ui,sans-serif;color:#fff;background:#111;border:2px solid #fff;border-radius:8px;cursor:pointer");
      button.addEventListener("click", onClick);
      show();
      mount.appendChild(button);
      mount.setAttribute("data-gosx-scene3d-xr", "ready");
    } else if (!supported && button && !active) {
      button.remove();
      button = null;
      mount.removeAttribute("data-gosx-scene3d-xr");
    }
  };
  xr?.addEventListener?.("devicechange", check);
  void check();
  const detach = () => {
    if (removed) return;
    removed = true;
    sceneXRMounts.delete(mount);
    xr?.removeEventListener?.("devicechange", check);
    button?.remove();
    mount.removeAttribute?.("data-gosx-scene3d-xr");
    if (active) void active.end();
  };
  sceneXRMounts.set(mount, detach);
  return detach;
}

function detachSceneXR(mount: any) { sceneXRMounts.get(mount)?.(); }

// A direct caller may arrive before the session chunk: load it, then run.
function sceneXRSessionCall(name: "startSession" | "enter") {
  return (...args: any[]) => {
    const api = (window as any).__gosx_scene3d_xr_session_api;
    return api ? api[name](...args) : sceneXRLoadSession().then(loaded => loaded[name](...args));
  };
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_xr_api = { attach: attachSceneXR, detach: detachSceneXR,
    startSession: sceneXRSessionCall("startSession"), enter: sceneXRSessionCall("enter") };
}
