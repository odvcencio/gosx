// mount-recovery.ts — how a mount gets a working renderer back.

// The frame loop of the mount, as far as the recovery needs it.
interface SceneRendererLoop {
  // A frame driver or a worker draws the frames now.
  external(): boolean;
  canRender(): boolean;
  // The scene moves by itself, so frames must keep coming.
  wants(): boolean;
  // Drops the frames that are due and measures the viewport again for the next one.
  stop(): void;
}
type SceneRendererFallback = ReturnType<typeof createSceneRendererFallback>;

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
const SCENE_NO_FRAME_PROGRESS = { seq: -1, at: 0 };
const SCENE_NO_DEVICE_LOSS = { reason: "", message: "", adapterInfo: null as any };

// createSceneWebGPUPostFXLadder takes post effects away from a WebGPU renderer
// that keeps failing, and gives them back. It returns the watchdog's check.
function createSceneWebGPUPostFXLadder(host: SceneRendererHost, fallback: SceneRendererFallback) {
  // postFXDemotionCount: how many times THIS mount has demoted post-FX
  // this session (see checkSceneWebGPUFrameErrorResilience /
  // checkSceneWebGPUPostFXRestore below). Persists across a WebGPU
  // renderer swap within the same mount (recoverSceneWebGPURenderer
  // constructs a fresh renderer closure whose own postFXForceDisabled
  // starts false, but the SESSION's demotion history — and therefore how
  // hard it has to work to earn the next restore — should not reset with
  // it).
  let postFXDemotionCount = 0;

  // Reports the step and shows it. Always true: the check took an action.
  function changed(demoted: string, level: string, event: string, detail: object) {
    setAttrValue(host.mount, sceneAttr("webgpu-postfx-demoted"), demoted);
    gosxSceneEmit(level, event, detail);
    host.redraw(event);
    return true;
  }

  // escalateSceneWebGPUToFallback swaps to the WebGL backend at runtime
  // via the renderer fallback (the path webgl-context-lost and
  // webgpu-device-lost already use) — a full engine re-mount on the same
  // canvas/mount, no page reload required.
  // Shared by both callers below: a demoted (post-FX already torn down)
  // renderer that is STILL erroring persistently, either read from a
  // fresh diagnostics snapshot or discovered synchronously when
  // disablePostProcessing() itself declines to act.
  function escalateSceneWebGPUToFallback(streak: any, diagnostics: any) {
    gosxSceneEmit("warn", "webgpu-persistent-frame-error-fallback", {
      frameErrorStreak: streak,
      lastError: (diagnostics && diagnostics.lastError) || "",
    });
    if (fallback.run("webgpu-persistent-frame-error")) host.redraw("webgpu-persistent-frame-error");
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
    const renderer = host.renderer();
    if (typeof renderer.enablePostProcessing !== "function" || !renderer.enablePostProcessing()) {
      return false;
    }
    return changed("", "info", "webgpu-postfx-restored", {
      cleanStreak: cleanStreak,
      restoreThreshold: restoreThreshold,
      demotionCount: postFXDemotionCount,
    });
  }

  // checkSceneWebGPUFrameErrorResilience reacts to PERSISTENT per-frame
  // WebGPU validation/OOM errors — the failure mode a stalled-frame-seq
  // watchdog (createSceneRendererRecovery below) cannot see, because the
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
    const renderer = host.renderer();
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
      return changed("true", "warn", "webgpu-postfx-demoted", {
        frameErrorStreak: streak,
        lastError: diagnostics.lastError || "",
        demotionCount: postFXDemotionCount,
      });
    }
    // disablePostProcessing() declined even though this diagnostics
    // snapshot read postFXDisabled === false — the renderer's state
    // changed between the read and the call. Treat it the same as the
    // already-demoted-and-still-erroring case above.
    return escalateSceneWebGPUToFallback(streak, diagnostics);
  }

  return checkSceneWebGPUFrameErrorResilience;
}

// The WebGL context that a canvas has, or a new one.
function sceneCanvasWebGLContext(canvas: any) {
  return typeof canvas.getContext === "function" ? (canvas.getContext("webgl2") || canvas.getContext("webgl")) : null;
}

function sceneTabHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

const SCENE_WEBGL_RECOVERY_BASE_DELAY_MS = 4000;
const SCENE_WEBGL_RECOVERY_MAX_DELAY_MS = 32000;
const SCENE_WEBGL_RECOVERY_MAX_ATTEMPTS = 4;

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
// Returns the watchdog's check.
function createSceneWebGLLossRecovery(host: SceneRendererHost, fallback: SceneRendererFallback, canRender: () => boolean) {
  const { props, capability } = host;
  let webglRecoveryEligibleSince = 0;
  let webglRecoveryAttempts = 0;
  let webglRecoveryNextDelayMS = SCENE_WEBGL_RECOVERY_BASE_DELAY_MS;

  function startOver() {
    webglRecoveryEligibleSince = 0;
    webglRecoveryAttempts = 0;
    webglRecoveryNextDelayMS = SCENE_WEBGL_RECOVERY_BASE_DELAY_MS;
  }

  function sceneWebGLLossRecoveryWanted() {
    const renderer = host.renderer();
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
      startOver();
      return;
    }
    // Mirror the WebGPU stall watchdog's hidden-tab rule: attempts spend
    // only while the tab is visible and the scene can render, so a long
    // background stay cannot exhaust the attempt budget unseen.
    if (sceneTabHidden() || !canRender()) {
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
    const canvas = host.canvas();
    let currentCanvasUsable = true;
    try {
      const currentGL = sceneCanvasWebGLContext(canvas);
      currentCanvasUsable = !!currentGL
        && !(typeof currentGL.isContextLost === "function" && currentGL.isContextLost());
    } catch (_e) {
      currentCanvasUsable = false;
    }
    const webgl = fallback.createWebGL("webgl-loss-recovery", props, !currentCanvasUsable);
    if (webgl) {
      host.useCanvas(webgl.canvas, "webgl-loss-recovery");
      host.swap(webgl.renderer, "");
      gosxSceneEmit("info", "webgl-loss-recovered", {
        attempts: webglRecoveryAttempts,
      });
      startOver();
      host.redraw("webgl-loss-recovery");
      return;
    }
    gosxSceneEmit("warn", "webgl-loss-recovery-attempt-failed", {
      attempt: webglRecoveryAttempts,
      max: SCENE_WEBGL_RECOVERY_MAX_ATTEMPTS,
    });
  }

  return checkSceneWebGLLossRecovery;
}

// Why the renderer cannot draw with WebGPU any more, or "".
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

// createSceneRendererRecovery watches the renderer that draws a mount. Every
// two seconds, and when the shared WebGPU probe is ready again, it looks for a
// lost device, a lost context, failing frames or a loop that stopped, and
// replaces the renderer: by the same kind where that can work, else through the
// fallback. The state is mirrored onto the mount as data-gosx-scene3d-render-watchdog*.
function createSceneRendererRecovery(host: SceneRendererHost, fallback: SceneRendererFallback, graphicsRecovery: any, loop: SceneRendererLoop) {
  const { mount, props, capability } = host;
  const checkFrameErrors = createSceneWebGPUPostFXLadder(host, fallback);
  const checkSceneWebGLLossRecovery = createSceneWebGLLossRecovery(host, fallback, loop.canRender);
  let timer: any = null;
  let last = SCENE_NO_FRAME_PROGRESS;
  let advancedAt = 0;
  let recoveries = 0;
  let fallbacks = 0, stallRetries = 0;
  let sawHidden = false;
  // lostInfo is read off the OLD renderer's diagnostics().deviceLostInfo (see
  // 16a-scene-webgpu.js's lastDeviceLostInfo) the moment
  // recoverSceneWebGPURenderer decides to act. destroy/driver-reset/OOM/
  // internal-error/local-dispose used to all collapse into the single reason
  // string "webgpu-device-lost" with no way to tell them apart in production —
  // this is the detail that lets gosxSceneEmit("render-watchdog-recovery", ...)
  // and the DOM attribute below actually distinguish them.
  let lostInfo = SCENE_NO_DEVICE_LOSS;

  function readSceneWebGPUProgress() {
    const renderer = host.renderer();
    const progress = renderer && typeof renderer.getFrameProgress === "function" ? renderer.getFrameProgress() : null;
    return { seq: progress?.frameSeq || 0, at: progress?.frameAt || 0 };
  }

  function rendererDiagnostics() {
    const renderer = host.renderer();
    return renderer && typeof renderer.diagnostics === "function" ? renderer.diagnostics() : null;
  }

  function publishSceneRenderWatchdogState(reason: string, stalledFor: number) {
    setAttrValue(mount, sceneAttr("render-watchdog"), fallback.state() === "ended" ? "terminal" : (reason ? "recovering" : "ok"));
    setAttrValue(mount, sceneAttr("render-watchdog-reason"), reason);
    setAttrValue(mount, sceneAttr("render-watchdog-stalled-ms"), stalledFor > 0 ? Math.round(stalledFor) : "");
    setAttrValue(mount, sceneAttr("render-watchdog-recoveries"), recoveries || "");
    setAttrValue(mount, sceneAttr("render-watchdog-fallbacks"), fallbacks || "");
    // Published only alongside an active reason (mirrors -reason above) so
    // a screenshot harness can read WHY a webgpu-device-lost recovery
    // happened without needing telemetry — see lostInfo.
    setAttrValue(mount, sceneAttr("webgpu-device-lost-reason"), reason ? lostInfo.reason : "");
  }

  function recoverSceneWebGPURenderer(reason: string, stalledFor: number, forceFallback: boolean) {
    recoveries += 1;
    // Read the OLD renderer's loss detail before it gets swapped away
    // below (see 16a-scene-webgpu.js's lastDeviceLostInfo / diagnostics()
    // .deviceLostInfo, and adapterInfo, which diagnostics() already
    // carries through from the shared probe snapshot).
    const renderer = host.renderer();
    const priorDiagnostics = rendererDiagnostics();
    const priorLostInfo = priorDiagnostics?.deviceLostInfo;
    lostInfo = priorLostInfo ? {
      reason: priorLostInfo.reason || "",
      message: priorLostInfo.message || "",
      adapterInfo: priorDiagnostics.adapterInfo || null,
    } : SCENE_NO_DEVICE_LOSS;
    publishSceneRenderWatchdogState(reason, stalledFor);
    if (reason === "webgpu-device-lost") sceneDispatchGraphicsReset(mount, graphicsRecovery, "lost", "webgpu", reason, lostInfo.reason);
    gosxSceneEmit("warn", "render-watchdog-recovery", {
      rendererKind: renderer?.kind || "",
      reason,
      stalledForMS: Math.round(stalledFor),
      recoveryCount: recoveries,
      forceFallback,
      deviceLostReason: lostInfo.reason,
      deviceLostMessage: lostInfo.message,
      adapterInfo: lostInfo.adapterInfo,
    });
    loop.stop();
    if (!forceFallback && renderer && renderer.kind === "webgpu") {
      const nextRenderer = createSceneRenderer(host.canvas(), props, capability)?.renderer;
      if (nextRenderer && nextRenderer !== renderer) {
        if (nextRenderer.kind === "webgpu") {
          host.swap(nextRenderer, reason);
          host.redraw(reason);
          return true;
        }
        if (typeof nextRenderer.dispose === "function") nextRenderer.dispose();
      }
    }
    fallbacks += 1;
    publishSceneRenderWatchdogState(reason, stalledFor);
    if (fallback.run(reason)) {
      host.redraw(reason);
      return true;
    }
    if (fallback.state() !== "loading") fallback.end(reason);
    return false;
  }

  // Persistent frame errors may retry WebGPU on a fresh canvas. Explicit
  // device loss is sticky for this mount; dispose/remount creates the next
  // generation that may use a newly probed device.
  function recoverSceneWebGPUFromWebGLFallback() {
    // Read the PERSISTENT data-gosx-scene3d-renderer-fallback attribute
    // (set by applySceneRendererState inside swapRenderer), not the swap
    // reason that the render report also records -- it reads and clears that
    // reason on the very next rendered frame after ANY swap (it needs a
    // one-shot signal for its own render-empty check), so by the time a LATER
    // probe-ready event fires, the reason is gone even though this is still,
    // right now, a WebGPU-failure fallback.
    const fallbackReason = sceneDebugAttr(mount, sceneAttr("renderer-fallback"));
    if (fallbackReason === "webgpu-device-lost" ? !sceneWebGPULossReturnAllowed(graphicsRecovery, sceneFrameNowMS(), graphicsRecovery.lossReason) : !sceneFallbackRequiresReplacementCanvas(fallbackReason)) {
      return;
    }
    const trialCanvas = host.newCanvas();
    const nextRenderer = createSceneWebGPURendererOrFallback(trialCanvas, sceneWebGPUOptions(props, capability));
    if (!nextRenderer || nextRenderer.kind !== "webgpu") {
      if (nextRenderer && typeof nextRenderer.dispose === "function") {
        nextRenderer.dispose();
      }
      return;
    }
    const reason = "webgpu-probe-recovered";
    host.useCanvas(trialCanvas, reason);
    host.swap(nextRenderer, reason);
    recoveries += 1;
    gosxSceneEmit("warn", "render-watchdog-recovery", {
      rendererKind: "webgl",
      reason,
      stalledForMS: 0,
      recoveryCount: recoveries,
      forceFallback: false,
    });
    host.redraw(reason);
  }

  function handleSceneWebGPUProbeReady() {
    const renderer = host.renderer();
    if (host.disposed() || !renderer) {
      return;
    }
    if (renderer.kind === "webgl") {
      recoverSceneWebGPUFromWebGLFallback();
      return;
    }
    if (renderer.kind !== "webgpu") {
      return;
    }
    const diagnostics = rendererDiagnostics();
    const reason = rendererReportsWebGPUFailure(diagnostics);
    if (!reason) {
      return;
    }
    if (reason === "webgpu-device-lost") {
      if (fallback.state()) return;
      recoverSceneWebGPURenderer(reason, 0, !sceneWebGPULossReturnAllowed(graphicsRecovery, sceneFrameNowMS(), diagnostics.deviceLostInfo ? diagnostics.deviceLostInfo.reason : ""));
      return;
    }
    recoverSceneWebGPURenderer("webgpu-probe-recovered", 0, false);
  }

  // Starts the stall count again from this progress. at 0 waits for the next check.
  function rebase(progress: typeof last, at: number) {
    last = progress;
    advancedAt = at;
  }

  function checkSceneRenderWatchdog() {
    if (loop.external()) { advancedAt = sceneFrameNowMS(); return; }
    const renderer = host.renderer();
    if (host.disposed() || !renderer) {
      return;
    }
    if (renderer.kind !== "webgpu") {
      checkSceneWebGLLossRecovery();
      return;
    }
    if (fallback.state()) return;
    if (!loop.wants() || !loop.canRender()) {
      rebase(SCENE_NO_FRAME_PROGRESS, 0);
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
    const hidden = sceneTabHidden();
    if (hidden || sawHidden) {
      sawHidden = hidden;
      rebase(readSceneWebGPUProgress(), now);
      stallRetries = 0;
      publishSceneRenderWatchdogState("", 0);
      return;
    }
    const progress = readSceneWebGPUProgress();
    const diagnostics = rendererDiagnostics();
    const failureReason = rendererReportsWebGPUFailure(diagnostics);
    if (failureReason) {
      if (!sceneWebGPULossAwaitsReprobe(graphicsRecovery, failureReason, now)) recoverSceneWebGPURenderer(failureReason, 0, true);
      return;
    }
    if (checkFrameErrors(diagnostics)) {
      return;
    }
    if (progress.seq > last.seq || progress.at > last.at) {
      rebase(progress, now);
      if (progress.seq > 0) stallRetries = 0;
      lostInfo = SCENE_NO_DEVICE_LOSS;
      publishSceneRenderWatchdogState("", 0);
      return;
    }
    if (advancedAt <= 0) {
      rebase(progress, now);
      return;
    }
    const stalledFor = now - advancedAt;
    if (stalledFor < (progress.seq === 0 && Number(diagnostics?.pipelinePending || 0) > 0 ? SCENE_RENDER_PENDING_PIPELINE_STALL_MS : SCENE_RENDER_STALL_MS)) return;
    const reason = progress.seq > 0 || progress.at > 0 ? "webgpu-render-stall" : "webgpu-render-not-started";
    const forceFallback = stalledFor >= SCENE_RENDER_FALLBACK_STALL_MS || stallRetries++ >= 1;
    if (recoverSceneWebGPURenderer(reason, stalledFor, forceFallback)) {
      advancedAt = now;
    }
  }

  const watchesProbe = typeof window.addEventListener === "function";
  if (watchesProbe) window.addEventListener("gosx:scene3d:webgpu-probe-ready", handleSceneWebGPUProbeReady);

  return {
    publish: publishSceneRenderWatchdogState,
    // A new renderer counts its frames from the start.
    swapped() { rebase(SCENE_NO_FRAME_PROGRESS, sceneFrameNowMS()); },
    start() {
      if (timer != null || typeof setInterval !== "function") {
        return;
      }
      rebase(readSceneWebGPUProgress(), sceneFrameNowMS());
      publishSceneRenderWatchdogState("", 0);
      timer = setInterval(checkSceneRenderWatchdog, SCENE_RENDER_WATCHDOG_INTERVAL_MS);
    },
    dispose() {
      if (timer != null) clearInterval(timer);
      timer = null;
      if (watchesProbe) window.removeEventListener("gosx:scene3d:webgpu-probe-ready", handleSceneWebGPUProbeReady);
    },
  };
}
