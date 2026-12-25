// mount-frame-pacing.ts — when a mount's animation loop draws.
//
// Adaptive frame pacing ("vsync-divisor") — pure decision helpers.
// This opt-in policy chooses an integer display-tick divisor for even pacing.
// The default cap (sceneAnimationFrameGate) preserves time remainder for rates
// such as 60/100 Hz.
// The divisor policy instead favors uniform presentation intervals and may
// run below the cap. Render cost selects k in [1,4]; an authored cap can
// require a larger divisor. createSceneFramePacing owns the mutable state.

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
// frameIntervalMS/MaxFrameRate/MaxFPS cap (see sceneFrameIntervalMS).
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
// call createSceneFramePacing makes per tick. Every argument is the governor's
// OWN state going in; the caller takes every field of the return value back
// into its own state. vsyncSampleMS is this tick's raw delta
// already reduced by sceneFramePacingMedianOf3; minIntervalMS is
// sceneFrameIntervalMS()'s result (0 when the scene authored no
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
// createSceneFramePacing holds one mount's governor state. A mount without the
// opt-in never calls it. The state is mirrored onto the mount as
// data-gosx-scene3d-frame-pacing* attributes -- the QA/telemetry surface
// window.__gosx_scene3d_telemetry reads (see mount-telemetry.ts).
function createSceneFramePacing(mount: any, mode: string) {
  let tick1 = 0, tick2 = 0, tick3 = 0, costMS = 0;
  let state = { vsyncEstimateMS: 0, activeK: 1, pendingK: 1, pendingStreak: 0, ticksSinceRender: 0, shouldRender: false };
  function publish(suffix: string, value: string) {
    setAttrValue(mount, sceneAttr("frame-pacing" + suffix), value);
  }
  return {
    // Takes in one display tick, and says whether the mount draws on it.
    tick(deltaMS: number, minIntervalMS: number): boolean {
      tick3 = tick2;
      tick2 = tick1;
      tick1 = deltaMS;
      state = sceneFramePacingAdvanceOnTick(sceneFramePacingMedianOf3(tick1, tick2, tick3), state.vsyncEstimateMS, costMS,
        state.activeK, state.pendingK, state.pendingStreak, state.ticksSinceRender, minIntervalMS);
      publish("", mode);
      publish("-k", String(state.activeK));
      publish("-vsync-ms", state.vsyncEstimateMS > 0 ? state.vsyncEstimateMS.toFixed(2) : "");
      publish("-cost-ms", costMS > 0 ? costMS.toFixed(2) : "");
      return state.shouldRender;
    },
    // Takes in what drawing that frame cost.
    rendered(sampleMS: number) { costMS = sceneFramePacingBlendCost(costMS, sampleMS); },
  };
}

// The shortest time between two animation frames that the scene allows for this
// reason to animate; 0 follows the display. activeInputEndMS is the end of the
// mount's shared input window.
function sceneFrameIntervalMS(props: any, sceneState: any, reason: string, activeInputEndMS: number): number {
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
    var activeUntil = Math.max(activeInputEndMS, sceneNumber(sceneState._scrollCamera?._activeInputUntil, 0));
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

// What in the scene moves by itself and so keeps the animation loop running.
// "static" draws only when something schedules a frame.
function sceneContentAnimation(props: any, sceneState: any, clockSeconds: number, renderer: any, wasmMotion: ReturnType<typeof createSceneWasmMotion>, adaptiveQuality: any, capability: any): { wants: boolean; reason: string } {
  if (sceneState.animations?.some((clip: any) => clip.channels.some((channel: any) => ["translation", "rotation", "scale"].includes(channel.property) && (clip.duration > 0 || clockSeconds < channel.times.at(-1))))) {
    return { wants: true, reason: "translation" };
  }
  if (wasmMotion.materialsMove()) {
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
  if (sceneHasTimeDrivenMaterials(props, sceneState)) {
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

function sceneHasTimeDrivenMaterials(props: any, state: any) {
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

function sceneWebGPUInFlightBusy(r: any): boolean {
  const fp = r && typeof r.getFrameProgress === "function" ? r.getFrameProgress() : null;
  return Boolean(fp && fp.inFlight >= 2 && (Date.now() - fp.inFlightAt) < 1500);
}
