// Scene3D frame owner (docs/engine-frame-loop.md).
//
// An engine registers one frame hook per mount (handle.setFrameHook). The
// mount's own requestAnimationFrame calls it before the frame's render bundle
// is built, as hook(nowMS, deltaMS), and the hook returns the frame's
// interpolation alpha. hook(nowMS, 0, true) tells a hook that the mount let it
// go (a newer hook replaced it, or the mount was disposed). So a Go game steps
// its simulation and streams its poses inside the frame that draws them, and
// the page has one frame loop.
//
// The owner retains the render bundle for idle hook frames and camera-only
// pans or zooms of eligible static meshes. The serial counts the
// mount's scheduleRender calls, which every scene change goes through (a static
// scene would otherwise never show the change either). arrays is the bundle
// build's typed-array retention object (see sceneRetentionSlot).
//
function createSceneFrameOwner() {
  return {
    hook: null as any, lastMS: NaN, alpha: 0, running: false, serial: 0, contentSerial: 0, builds: 0, reuses: 0, arrays: {},
    retained: { serial: -1, renderer: null as any, width: 0, height: 0, camera: null as any },
    ready: { since: 0, complete: 0, firstMS: 0, usableMS: 0, pending: 0, failed: 0, fired: false }, // readiness (sceneReadinessRecord)
  };
}

// sceneFrameOwnerRun runs the hook for the frame at nowMS (fallbackMS when the
// frame has no timestamp). Delta is 0 on the first hook frame and after the
// mount could not render (the mount resets lastMS). It reports whether the
// hook ran.
function sceneFrameOwnerRun(owner: any, now: any, fallbackMS: any) {
  if (!owner.hook || owner.running) return false;
  const at = typeof now === "number" && Number.isFinite(now) ? now : fallbackMS;
  const delta = Number.isFinite(owner.lastMS) ? Math.max(0, at - owner.lastMS) : 0;
  const hook = owner.hook;
  let alpha = 0;
  owner.lastMS = at;
  owner.running = true;
  try {
    alpha = hook(at, delta);
  } catch (error) {
    console.error("[gosx] scene3d frame hook failed", error);
  } finally {
    owner.running = false;
  }
  owner.alpha = typeof alpha === "number" && Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;
  return true;
}

// sceneFrameOwnerSet installs fn as the hook (null removes it) and returns a
// function that removes it. onChange(active) lets the mount start or park its
// frame loop. A replaced hook is told it was let go.
function sceneFrameOwnerSet(owner: any, fn: any, now: any, onChange: any) {
  if (fn != null && typeof fn !== "function") throw new TypeError("frame hook must be a function");
  const previous = owner.hook;
  owner.hook = fn || null;
  owner.lastMS = NaN;
  owner.alpha = 0;
  if (previous && previous !== owner.hook) sceneFrameOwnerRelease(previous, now);
  onChange(Boolean(owner.hook));
  return function() {
    if (owner.hook !== fn) return;
    owner.hook = null;
    owner.lastMS = NaN;
    onChange(false);
  };
}

function sceneFrameOwnerRelease(hook: any, now: any) {
  try { hook(now, 0, true); } catch (_) { /* the engine is gone */ }
}

// sceneFrameOwnerDispose lets the hook go when the mount is disposed.
function sceneFrameOwnerDispose(owner: any, now: any) {
  const hook = owner.hook;
  owner.hook = null;
  if (hook) sceneFrameOwnerRelease(hook, now);
}

// Remember the last non-camera invalidation. A camera change may share an
// animation frame with a material or geometry update, in either order.
function sceneFrameOwnerScheduled(owner: any, reason: any) {
  owner.serial++;
  if (!/^(?:camera|handle-camera|signal-camera|controls|controls-pan|controls-zoom|controls-keyboard|controls-inertia|controls-reset)$/.test(reason))
    owner.contentSerial = owner.serial;
}

function sceneFrameOwnerCanReuse(owner: any, bundle: any, renderer: any, viewport: any, camera: any, dirty: any) {
  const r = owner.retained;
  if (!bundle || r.serial < owner.contentSerial || r.renderer !== renderer ||
      r.width !== viewport.cssWidth || r.height !== viewport.cssHeight) return false;
  if (r.serial === owner.serial) {
    if (!owner.hook || !sceneFrameOwnerSameRecord(r.camera, camera) || dirty()) return false;
  } else {
    if (dirty() || !(window as any).__gosx_scene3d_api?.sceneTryRetainedCamera?.(bundle, camera)) return false;
    r.serial = owner.serial;
    r.camera = Object.assign({}, camera);
  }
  owner.reuses++;
  return true;
}

// sceneFrameOwnerRetain(owner, serial, renderer, viewport, camera) records the
// inputs of the bundle just built.
function sceneFrameOwnerRetain(owner: any, serial: number, renderer: any, viewport: any, camera: any) {
  owner.builds++;
  owner.retained = { serial, renderer, width: viewport.cssWidth, height: viewport.cssHeight, camera: Object.assign({}, camera) };
}

// sceneFrameOwnerTelemetry returns the frameHook and bundle telemetry fields.
function sceneFrameOwnerTelemetry(owner: any) {
  return { frameHook: owner.hook ? { alpha: owner.alpha } : null, bundle: { builds: owner.builds, reuses: owner.reuses } };
}

// The frame meter: the mount's last SCENE_FRAME_METER_SIZE drawn frames, for a
// readout a player can turn on (handle.getFrameStats, Go
// scene.Surface.FrameStats). Each frame keeps its time, the main thread's
// work from the frame's start (the engine hook included) to its submission,
// and the GPU time when the renderer's timer reported one this frame. The
// governor polls that timer (sceneUpdateAdaptiveQuality keeps its sample on
// the quality state as rendererSample); the meter takes it from there and
// clears it. Recording is a few stores a frame; statistics are worked out
// only when read.
const SCENE_FRAME_METER_SIZE = 120;

// sceneFrameMeterRecord(owner, frameMS, startMS, endMS, qualityState).
function sceneFrameMeterRecord(owner: any, frameAt: any, start: any, end: any, quality: any) {
  const size = SCENE_FRAME_METER_SIZE;
  const m = owner.meter || (owner.meter = { at: new Float64Array(size), cpu: new Float64Array(size), gpu: new Float64Array(size), n: 0, next: 0, timer: "" });
  const sample = quality ? quality.rendererSample : null;
  if (quality) quality.rendererSample = null;
  const source = sample && typeof sample.source === "string" ? sample.source.replace("cpu-work+", "") : "";
  const gpu = sample && (source.indexOf("gpu") === 0 || source.indexOf("timer") >= 0) ? Number(sample.rendererDurationMS) : 0;
  m.at[m.next] = Number(frameAt);
  m.cpu[m.next] = Math.max(0, Number(end) - Number(start)) || 0;
  m.gpu[m.next] = gpu > 0 && Number.isFinite(gpu) ? gpu : 0;
  if (m.gpu[m.next] > 0) m.timer = source;
  m.next = (m.next + 1) % size;
  m.n = Math.min(size, m.n + 1);
}

// sceneFrameMeterStats(owner, backendTruth, qualityState, viewport) is what
// handle.getFrameStats returns: the window's frames a second, the mean and
// 95th percentile of the time between frames, of the main thread's work and
// of the GPU time, which renderer draws on which GPU, and the governor's tier.
function sceneFrameMeterStats(owner: any, truthArg: any, qualityArg: any, viewportArg: any) {
  const m = owner.meter, truth = truthArg || {}, quality = qualityArg || null, viewport = viewportArg || {};
  const size = SCENE_FRAME_METER_SIZE, n = m ? m.n : 0, first = m ? (m.next - n + size) % size : 0, ready = owner.ready;
  const gaps = [], cpu = [], gpu = [];
  for (let k = 0; k < n; k++) {
    const i = (first + k) % size;
    if (k > 0) gaps.push(m.at[i] - m.at[(i - 1 + size) % size]);
    cpu.push(m.cpu[i]);
    if (m.gpu[i] > 0) gpu.push(m.gpu[i]);
  }
  const span = sceneFrameMeterMean(gaps) * gaps.length;
  return {
    backend: String(truth.backend || ""), adapter: String(truth.adapter || ""), fallbackReason: String(truth.fallbackReason || ""),
    tier: quality ? String((quality.mode === "ladder" ? quality.rungName : quality.activeTier) || "") : "", governed: Boolean(quality && quality.enabled),
    frames: n, fps: span > 0 ? gaps.length * 1000 / span : 0, frameMS: sceneFrameMeterMean(gaps), frameP95MS: sceneFrameMeterP95(gaps),
    cpuMS: sceneFrameMeterMean(cpu), cpuP95MS: sceneFrameMeterP95(cpu),
    gpuMS: sceneFrameMeterMean(gpu), gpuP95MS: sceneFrameMeterP95(gpu), gpuSamples: gpu.length, gpuTimer: gpu.length > 0 ? m.timer : "",
    pixelRatio: Number(viewport.devicePixelRatio) || 0, width: Math.round(Number(viewport.cssWidth) || 0), height: Math.round(Number(viewport.cssHeight) || 0),
    pendingResources: ready.pending, failedResources: ready.failed, completeFrames: ready.complete,
    firstCompleteFrameMs: ready.firstMS, firstUsableFrameMs: ready.usableMS,
  };
}

// Readiness: has a frame been drawn with everything the scene declares usable?
// sceneResourceReadings counts what is still loading (PendingResources) and what
// has failed for good (FailedResources): textures (the renderer's texture cache,
// placeholders included until the image decodes), models (the mount's hydration),
// shader programs and pipelines (the renderer's own count, which includes opt-in
// warmup), and a run-time image-based light (built by a compute kernel). A
// frame is complete when it was submitted with nothing pending: settled, not
// necessarily with everything loaded (a missing file counts as failed). The
// count and the one-shot announcement live on the owner, not on a renderer, so
// a context loss or a fallback to another renderer starts them again.
function sceneResourceReadings(renderer: any, stateArg: any) {
  const state = stateArg || {};
  let pending = 0, failed = 0, refinements = 0;
  const add = function(r: any) { if (r) { pending += Number(r.pending) || 0; failed += Number(r.failed) || 0; } };
  try {
    const textures = renderer?.textureReadiness?.();
    add(textures);
    refinements = Number(textures?.refinements) || 0;
  } catch (_e) { pending += 1; }
  try { if (renderer && typeof renderer.shaderPrograms === "function") add(renderer.shaderPrograms()); } catch (_e) { pending += 1; }
  try {
    const ibl = renderer && typeof renderer.iblStatus === "function" ? renderer.iblStatus() : null;
    if (ibl && (ibl.state === "validating" || ibl.state === "loading")) pending += 1;
    else if (ibl && ibl.state === "failed") failed += 1;
    if (ibl && ibl.probes) {
      pending += ibl.probes.loaderPending || 0;
      failed += ibl.probes.invalid || 0; // Upload failures are counted by textureReadiness.
    }
  } catch (_e) { pending += 1; }
  if (state._modelHydrationFailed) failed += 1;
  else if (state._modelHydrationPromise || state._modelHydrationUncommitted) pending += Math.max(1, Array.isArray(state.models) ? state.models.length : 1);
  return refinements ? { pending, failed, refinements } : { pending, failed };
}

// sceneReadinessAnnounce(mount, detail, usable) emits the first usable or
// first complete frame. A usable frame can have pending texture refinements.
function sceneReadinessAnnounce(mount: any, detail: any, usable: any) {
  if (!mount || typeof mount.dispatchEvent !== "function") return;
  const type = usable ? "gosx:scene3d:first-usable-frame" : "gosx:scene3d:first-complete-frame";
  try {
    mount.dispatchEvent(typeof CustomEvent === "function" ? new CustomEvent(type, { detail }) : { type, detail });
  } catch (_err) { /* a listener error must not stop the frame */ }
}

// sceneReadinessReset(owner, nowMS) starts the count again: at mount, after a
// context loss and after a renderer swap.
function sceneReadinessReset(owner: any, now: any) {
  owner.ready = { since: Number(now) || 0, complete: 0, firstMS: 0, usableMS: 0, pending: 0, failed: 0, fired: false };
}

// sceneReadinessRecord(owner, nowMS, readings, announce) is called after a
// frame was submitted. announce({ firstCompleteFrameMs, failedResources }) is
// called once, on the first complete frame since the last reset.
function sceneReadinessRecord(owner: any, nowArg: any, readings: any, announce: any, usable: any) {
  const now = Number(nowArg) || 0;
  const ready = owner.ready;
  ready.pending = readings.pending; ready.failed = readings.failed;
  const refinements = readings.refinements || 0;

  if (!ready.usableMS && readings.pending === refinements && !readings.failed) {
    ready.usableMS = Math.max(0.001, now - ready.since);
    if (typeof usable === "function") usable({ firstUsableFrameMs: ready.usableMS, pendingTextureRefinements: refinements });
  }
  if (readings.pending !== 0) return;
  ready.complete++;
  if (ready.fired) return;
  ready.fired = true;
  ready.firstMS = Math.max(0.001, now - ready.since);
  if (typeof announce === "function") announce({ firstCompleteFrameMs: ready.firstMS, failedResources: ready.failed });
}

function sceneFrameMeterMean(values: any) {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  return values.length > 0 ? sum / values.length : 0;
}

function sceneFrameMeterP95(values: any) {
  const sorted = Float64Array.from(values).sort();
  return sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
}

// Shallow equality of two plain records. A rebuilt nested value counts as a
// change, which costs one bundle build.
function sceneFrameOwnerSameRecord(a: any, b: any) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (a[keys[i]] !== b[keys[i]]) return false;
  }
  return true;
}
