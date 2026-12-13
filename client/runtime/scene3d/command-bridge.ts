// command-bridge.ts — Scene3D browser command loading and recovery host.
// @ts-check

/**
 * @typedef {object} GoSXScene3DCommandBridge
 * @property {(target: unknown, commands: unknown[], options?: object) => Promise<unknown>} dispatchCommands
 * @property {(target: unknown, event: string, data: unknown, options?: object) => Promise<unknown>} live
 * @property {(target: unknown, frame: ArrayBuffer|Uint8Array, options?: object) => Promise<unknown>} dispatchPoseFrame
 * @property {(target: unknown, frame: ArrayBuffer|Uint8Array, options?: object) => Promise<unknown>} dispatchMotionFrame
 * @property {(target: unknown, frame: ArrayBuffer|Uint8Array, options?: object) => Promise<unknown>} dispatchClipFrame
 * @property {(root: ParentNode) => unknown} applyCommandScripts
 */

(function() {
  if (typeof window === "undefined" || window.__gosxScene3DBridge) return;
  window.__gosxScene3DBridge = true;
  var r = (window.__gosx = window.__gosx || {}).scene3d = window.__gosx.scene3d || {},
    k = "gosx:scene3d:force-webgl-next",
    L = () => ensureSceneGatedFeatureLoaded("command", "gosxScene3dCommandUrl", "/gosx/bootstrap-feature-scene3d-command.js"),
    C = () => window.__gosx_scene3d_command_bridge;
  window.__gosx_load_pose_interp = () => ensureSceneGatedFeatureLoaded("pose-interp", "gosxScene3dPoseInterpUrl", "/gosx/bootstrap-feature-scene3d-pose-interp.js", true);
  window.__gosx_scene3d_apply_command_scripts = (e: any) => L().then((t: any) => t?.applyCommandScripts(e));
  "getCamera oceanWater dispatchClipFrame decodeCommandRing applyCommandRing dispatchCommands live dispatchPoseFrame dispatchMotionFrame playTimeline burstParticles setCamera setOrbit whenReady setAnimationClock".split(" ").map((m, j, b) => {
    r[m] = (...e: any[]) => (j < 5 ? C()?.[m](...e) : null) ?? (j < 2 ? null : j === 2 || j > 4 ? L().then((n: any) => n[m](...e)) : (L(), j === 4 && (b = e[2]?.fallbackCommands || !e[1]?.byteLength && e[1]) ? r.dispatchCommands(e[0], b, e[2]) : -1));
  });
  r.dispatchCrowdFrame = (e: any, t: any) => ensureSceneGatedFeatureLoaded("crowd", "gosxScene3dCrowdUrl", "", true).then(() => window.__gosx_scene3d_crowd_api.apply(e, t));
  function f() {
    if (window.__gosx_scene3d_force_webgl === true) return true;
    try { var s = window.sessionStorage; return s?.getItem(k) !== "1" ? false : (s.removeItem(k), window.__gosx_scene3d_force_webgl = true); } catch { return false; }
  }
  function q(e: any) {
    window.__gosx_scene3d_force_webgl = true;
    try { window.sessionStorage?.setItem(k, "1"); } catch {}
    return (e = e?.reload === true) && window.location?.reload?.(), { forceWebGL: true, reload: e };
  }
  function z() {
    window.__gosx_scene3d_force_webgl = false;
    try { window.sessionStorage?.removeItem(k); } catch {}
    return { forceWebGL: false };
  }
  r.forceWebGLRequested = r.isWebGLRecoveryActive = f;
  r.requestWebGLRecovery = q;
  r.clearWebGLRecovery = z;
  window.__gosx_scene3d_force_webgl_requested = window.__gosx_scene3d_is_webgl_recovery_active = f;
  window.__gosx_scene3d_request_webgl_recovery = q;
  window.__gosx_scene3d_clear_webgl_recovery = z;
  window.__gosx_scene3d = r;
  f();
})();
