// mount-quality.ts — the G2 QualityLadder governor: bidirectional work-based adaptive
// @ts-check
// quality.
//
// Raises and lowers the render rung from measured frame work, filters objects
// and points by admitted quality group, and applies the post-effects state
// each rung allows.
//
// A scene that declares no AdaptiveQuality never leaves rung zero. This file
// is a gate candidate: the server knows at lowering time whether the scene
// declares a ladder.

/**
 * @typedef {object} GoSXSceneQualityState
 * @property {string} mode
 * @property {number} rung
 * @property {boolean} enabled
 */
  // --------------------------------------------------------------------------
  // G2 QualityLadder governor — bidirectional work-based ABR.
  //
  // Runs INSTEAD of the dprCap-tier body above whenever state.mode ===
  // "ladder" (see createSceneAdaptiveQualityState, which sets state.enabled
  // = false in that case so every dprCap-tier-gated code path elsewhere —
  // sceneViewportFromMount's DPR clamp in particular — goes inert; a ladder
  // NEVER touches DPR/resolution, per the PRIME DIRECTIVE).
  //
  // The frame-sampling block below is a deliberate near-duplicate of the
  // dprCap-tier body's sampling block (same helpers: sceneAdaptiveRendererSample,
  // sceneAdaptiveRendererTimingStatus, sceneAdaptiveP95; same warmup/resume/
  // renderer-timing-fallback handling) rather than a shared extraction, so
  // this milestone cannot regress the existing, heavily-tested dprCap-tier
  // controller by construction — the two bodies are fully independent code
  // paths that happen to read/write the same state fields (mutually
  // exclusive per mount: a mount is either in "tier" or "ladder" mode, never
  // both), reusing the "honest gpu-ms/interval sampling" the spec calls for.
  // --------------------------------------------------------------------------

  function sceneUpdateQualityLadder(state: any, mount: any, sceneState: any, viewport: any, frameStart: any, frameNowMS: any, renderer: any, onDemand?: boolean) {
    if (!state || state.mode !== "ladder" || !Array.isArray(state.ladder) || state.ladder.length === 0) {
      return false;
    }
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    const rafNow = Number.isFinite(Number(frameNowMS)) ? Number(frameNowMS) : now;
    const cpuDurationMS = Math.max(0, now - sceneNumber(frameStart, now));
    const rafIntervalMS = sceneAdaptiveCadence(state, rafNow, cpuDurationMS);
    if (!sceneState._settling) state.frameCount += 1; // warm-up is for frames that count
    const timingStatus = sceneAdaptiveRendererTimingStatus(renderer);
    const rendererTimingLocked = Boolean(timingStatus && (timingStatus.available === true || timingStatus.active === true));
    let sample = state.rendererSample = sceneAdaptiveRendererSample(renderer, now, cpuDurationMS, state.gpuBudget === true); // the frame meter takes it (frame-owner.ts)
    if (sample) state.missingRendererSamples = 0;
    else if (rendererTimingLocked) state.missingRendererSamples += 1;
    else state.missingRendererSamples = 0;
    if (state.rungPinned) return false;
    const rendererTimingStale = rendererTimingLocked && state.missingRendererSamples >= state.rendererTimingFallbackFrames;
    if (!sample && !onDemand && (!rendererTimingLocked || (rendererTimingStale && state.gpuBudget !== true)) && rafIntervalMS > 0 && cpuDurationMS >= 0) {
      sample = {
        durationMS: Math.max(rafIntervalMS, cpuDurationMS),
        rendererDurationMS: 0,
        source: rendererTimingStale ? "cpu-raf-stale-renderer-timing" : "cpu-raf",
        atMS: now,
        rafIntervalMS,
        cpuDurationMS,
      };
    }
    if (sceneState._settling || state.resumePending || state.frameCount <= state.warmupFrames || !sample) {
      state.resumePending = false;
      applySceneAdaptiveQualityState(mount, state, now, false);
      return false;
    }
    const frameMS = sample.durationMS;
    const isRAFMeasured = sample.source.indexOf("cpu-raf") === 0;
    if (sceneAdaptiveStallSample(state, isRAFMeasured, rafIntervalMS)) {
      applySceneAdaptiveQualityState(mount, state, now, false);
      return false;
    }
    if (isRAFMeasured && sceneQualityLadderScrollInputActive(sceneState, now)) {
      state.lastFrameMS = frameMS;
      state.measurement = sample.source + "-scroll-interaction";
      state.lastMeasurement = sample;
      state.badFrames = 0;
      state.goodFrames = 0;
      state.severeFrames = 0;
      state.rungPromoteRule = "scroll-interaction-held";
      applySceneAdaptiveQualityState(mount, state, now, false);
      return false;
    }
    state.lastFrameMS = frameMS;
    state.measurement = sample.source;
    state.lastMeasurement = sample;
    state.validSamples += 1;
    state.ewmaFrameMS = state.ewmaFrameMS > 0
      ? state.ewmaFrameMS * 0.65 + frameMS * 0.35
      : frameMS;
    if (state.sampleWindow.length < 120) state.sampleWindow.push(frameMS);
    else {
      state.sampleWindow[state.sampleCursor] = frameMS;
      state.sampleCursor = (state.sampleCursor + 1) % 120;
    }
    // p95 recomputed on EVERY sample (GOSX-01): the old every-10th-sample
    // cadence over a 120-sample window let stale pre-transition frames
    // keep the governor miss-classifying long after the scene changed.
    state.p95FrameMS = sceneAdaptiveP95(state);

    const cpuMeasured = isRAFMeasured || sample.source.indexOf("cpu-work+") === 0;
    const target = sceneAdaptiveTarget(state, cpuMeasured);
    const missesBudget = state.ewmaFrameMS > target * 1.15 || state.p95FrameMS > target * 1.35;
    // Severe (GOSX-01): a >2x-budget frame OR an absolute >50 ms stall.
    // At a 33.3 ms Auto target the 50 ms arm fires well before 2x (66 ms).
    const severeMiss = sceneAdaptiveSevereMiss(state, frameMS, target);
    // rungPromoteRule: which promotion rule this frame's measurement source
    // uses — published on data-gosx-scene3d-quality-promote-rule below.
    state.rungPromoteRule = isRAFMeasured ? "raf-cadence" : "gpu-headroom";
    // Promote-eligible check differs by measurement source:
    //   - GPU-measured (real timestamp-query): frameMS has actual headroom
    //     below state.rungPromoteThreshold (default 0.7) × target — the
    //     original rule.
    //   - cpu-raf fallback: rAF interval on a vsync-locked display floors at
    //     ~1/refreshRate (~16.7ms @60Hz) even on a perfectly healthy page,
    //     so it can NEVER read below 0.7×target — that condition would keep
    //     every real session (no GPU timing) stuck at the boot rung forever
    //     (observed in production: webgpuPostEffects stayed 0 after 13k+
    //     frames at a locked 60fps). Promote instead on sustained
    //     vsync-CLEAN cadence: window EWMA not exceeding target by more than a
    //     small (6%) margin, for rungPromoteFrames consecutive frames — "not
    //     missing cadence" rather than "has spare headroom", since rAF alone
    //     cannot observe spare headroom past the display's refresh floor.
    //     Demotion (below) is unchanged for either source.
    const promoteEligible = isRAFMeasured
      ? sceneAdaptiveHealthyRAFCadence(state, target)
      : frameMS < target * state.rungPromoteThreshold;
    if (missesBudget) {
      state.badFrames += 1;
      state.goodFrames = 0;
    } else if (promoteEligible) {
      state.goodFrames += 1;
      state.badFrames = 0;
    } else {
      state.badFrames = 0;
      state.goodFrames = 0;
    }
    state.severeFrames = severeMiss ? state.severeFrames + 1 : 0;

    let changed = false;
    // Demotion (GOSX-01): sustained misses keep the badFrames>=20 rule on
    // the (now 1500 ms default) cooldown, but severe misses run on their
    // own 750 ms clock and bypass that cooldown, and an egregious miss
    // (>=50 ms while the EWMA already exceeds 1.6x target) drops two
    // rungs at once. Promotion below keeps its long hysteresis untouched.
    const severeReady = state.severeFrames >= state.severeFramesNeeded && now >= sceneNumber(state.severeCooldownUntilMS, 0);
    const sustainedReady = state.badFrames >= state.badFramesNeeded && now >= state.cooldownUntilMS;
    if (severeReady || sustainedReady) {
      const steps = severeReady && frameMS >= 50 && state.ewmaFrameMS > target * 1.6 ? 2 : 1;
      changed = sceneQualityLadderSetRung(state, state.rungIndex - steps, severeReady ? "severe" : "sustained", now);
    } else if (now >= state.cooldownUntilMS && state.goodFrames >= sceneAdaptivePromotionFrames(state, state.rungPromoteFrames)) {
      // PROMOTE: N (default ~120) consecutive headroom frames — NOT gated on
      // a 300-sample floor like the dprCap-tier controller, since the ladder
      // has no postFX-suppression secondary shed step to reserve budget for.
      // A clean window on the top rung clears the promotion backoff.
      changed = sceneQualityLadderSetRung(state, state.rungIndex + 1, "recovered", now);
    }
    if (!changed && state.rungIndex === state.ladder.length - 1 && state.goodFrames >= state.rungPromoteFrames) state.promotionBackoff = 1;
    if (changed) {
      sceneApplyQualityLadderRung(sceneState, state);
      applyScenePostFXState(mount, sceneState);
      applySceneAdaptiveQualityState(mount, state, now, true);
      const rung = state.ladder[state.rungIndex];
      // "quality-rung-transition" mirrors the existing
      // "adaptive-quality-transition" event pattern above verbatim (same
      // gosxSceneEmit("warn", ...) call shape).
      gosxSceneEmit("warn", "quality-rung-transition", {
        reason: state.rungReason,
        rungIndex: state.rungIndex,
        rungName: rung ? rung.name : "",
        rungRevision: state.rungRevision,
        frameMS,
        ewmaFrameMS: state.ewmaFrameMS,
        p95FrameMS: state.p95FrameMS,
        targetFrameMS: target,
      });
      return true;
    }
    applySceneAdaptiveQualityState(mount, state, now, false);
    return false;
  }

  // sceneQualityLadderSetRung clamps to [0, ladder.length-1] and mirrors
  // sceneAdaptiveSetTier's shape/semantics: a genuine rung change resets the
  // hysteresis counters and starts a cooldown window; a no-op at either
  // boundary (promote past the top rung, demote past rung 0) leaves
  // everything untouched and returns false, exactly like
  // sceneAdaptiveSetTier's `state.activeTier === tier` guard — so a
  // saturated ladder at the floor doesn't spam cooldown/counter resets every
  // frame.
  // sceneAdaptiveTransitionCooldownMS: severe transitions cool down on the
  // short severe clock (default 750 ms); every other transition uses the
  // sustained cooldown (default 1500 ms, authored props.adaptiveCooldownMS
  // wins — never a hard 5000 ms floor, GOSX-01).
  function sceneAdaptiveTransitionCooldownMS(state: any, reason: any) {
    if (reason === "severe") return sceneNumber(state && state.severeCooldownMS, 750);
    return sceneNumber(state && state.cooldownMS, 1500);
  }

  function sceneQualityLadderSetRung(state: any, nextIndexRaw: any, reason: any, nowMS: any) {
    const nextIndex = Math.max(0, Math.min(state.ladder.length - 1, nextIndexRaw));
    if (nextIndex === state.rungIndex) {
      return false;
    }
    sceneAdaptivePromotionBackoff(state, state.rungIndex, nextIndex, reason);
    state.rungIndex = nextIndex;
    state.rungRevision += 1;
    state.rungReason = reason;
    state.cooldownUntilMS = nowMS + sceneAdaptiveTransitionCooldownMS(state, reason);
    state.severeCooldownUntilMS = nowMS + sceneNumber(state.severeCooldownMS, 750);
    state.badFrames = 0;
    state.goodFrames = 0;
    state.severeFrames = 0;
    // The rung change changed the cost model: discard the timing window so
    // stale samples from the old rung cannot force overshoot demotions to
    // the floor (or block promotion) for the next 120 samples (GOSX-01).
    if (Array.isArray(state.sampleWindow)) state.sampleWindow.length = 0;
    state.sampleCursor = 0;
    state.ewmaFrameMS = 0;
    state.p95FrameMS = 0;
    return true;
  }

  // sceneApplyQualityLadderRung composes with G1's non-destructive
  // postFXMaxPixels mechanism: it swaps sceneState.postEffects between
  // subsets of the AUTHOR'S FULL postEffects list
  // (sceneAdaptivePostFXSource(sceneState) — the same source-of-truth field
  // the dprCap-tier controller's postFX suppression reads) based on which
  // effect kinds/names the active rung admits. An effect is either present
  // at full postFX resolution or entirely ABSENT — never resolution-scaled
  // (PRIME DIRECTIVE) — so this never touches sceneState.postFXMaxPixels.
  // Returns true when sceneState.postEffects actually changed.
  function sceneApplyQualityLadderRung(sceneState: any, ladderState: any) {
    if (!sceneState || !ladderState || !Array.isArray(ladderState.ladder)) {
      return false;
    }
    const rung = ladderState.ladder[ladderState.rungIndex];
    if (!rung) {
      return false;
    }
    sceneState.webglQualityOptions = Object.assign({}, sceneState.webglQualityOptions || {}, {
      auxiliaryScale: sceneQualityLadderAuxiliaryScale(ladderState),
      msaaSampleCap: rung.msaaSampleCap,
      selectiveSpecular: rung.selectiveSpecular,
    });
    sceneState.postToneMappingDenied = !sceneQualityLadderEffectAdmitted({ kind: "toneMapping" }, rung.postEffects);
    const source = sceneAdaptivePostFXSource(sceneState);
    const admitted = source.length > 0 && Array.isArray(rung.postEffects) && rung.postEffects.length > 0
      ? source.filter(function(effect: any) { return sceneQualityLadderEffectAdmitted(effect, rung.postEffects); })
      : [];
    const current = Array.isArray(sceneState.postEffects) ? sceneState.postEffects : [];
    const same = current.length === admitted.length && current.every(function(effect: any, index: any) { return effect === admitted[index]; });
    if (same) {
      return false;
    }
    sceneState.postEffects = admitted;
    return true;
  }

  // sceneQualityLadderEffectAdmitted matches a post-effect against a rung's
  // admitted list by "kind" (built-in effect kinds like "bloom",
  // "toneMapping" — case-insensitive) or by "name"/"id" (CustomPost passes,
  // matched case-sensitively since author-chosen names are opaque
  // identifiers, unlike the built-in kinds).
  function sceneQualityLadderEffectAdmitted(effect: any, admittedList: any) {
    if (!effect || !Array.isArray(admittedList) || admittedList.length === 0) {
      return false;
    }
    const kind = typeof effect.kind === "string" ? effect.kind.trim().toLowerCase() : "";
    const name = typeof effect.name === "string" ? effect.name.trim() : "";
    const id = typeof effect.id === "string" ? effect.id.trim() : "";
    for (let i = 0; i < admittedList.length; i += 1) {
      const admitted = admittedList[i];
      if (!admitted) continue;
      if (kind && admitted.toLowerCase() === kind) return true;
      if (name && admitted === name) return true;
      if (id && admitted === id) return true;
    }
    return false;
  }

  // sceneAdaptivePostFXKept lists what adaptive suppression leaves of the
  // author's post chain: tone mapping and FXAA. A frame drawn with a post
  // chain is linear light that only the tone-mapping pass maps to the display,
  // so an HDR sky clips to white without it. The chain draws into a
  // single-sample target, so FXAA keeps the edges the canvas would have had.
  // With no tone mapping nothing needs the chain, and it empties: the scene then
  // draws straight to the canvas in display colors. A denied TAA or SMAA becomes FXAA, like the
  // survival tier and the chunk-load fallback of SMAA. The kinds compared here are the ones normalizeScenePostEffect
  // writes and both renderers dispatch on with ===.
  function sceneAdaptivePostFXKept(source: any[]): any[] {
    const kept: any[] = [];
    let tone = false, fxaa = false, taa = false, smaa = false;
    for (let i = 0; i < source.length; i += 1) {
      const kind = source[i] && source[i].kind;
      if (kind === "toneMapping") tone = true;
      else if (kind === "fxaa") fxaa = true;
      else if (kind === "taa") taa = true;
      else if (kind === "smaa") smaa = true;
      if (kind === "toneMapping" || kind === "fxaa" || kind === "decals") kept.push(source[i]); // decals are scene content, not polish
    }
    if (tone && (taa || smaa) && !fxaa) kept.push({ kind: "fxaa" });
    return tone ? kept : [];
  }

  // sceneAdaptivePostFXCost weighs one post effect, for deciding whether
  // suppression takes work off the frame. The unit is a full-screen pass that
  // reads one texel per pixel: tone mapping, vignette, color grade and film
  // grain. FXAA is one pass that reads nine texels; on an integrated GPU it
  // measured about twice a vignette or a color grade, so it weighs two. Bloom
  // runs four draws: three at the square of its scale of the post resolution and
  // the composite at full size. At the default scale of 0.5 it measured about 1.2
  // times the FXAA pass, so it weighs three. Below that the small passes shrink:
  // at 0.35 it measured about 0.9 times the FXAA pass, so it weighs two, and
  // swapping it for FXAA saves nothing. Mip bloom ignores the scale and weighs
  // three. Occlusion, reflections, depth of field and contact shadows take many
  // samples, god rays and volumetric fog march a ray, weighted transparency adds
  // targets and a resolve, and a custom pass is unknown, so each weighs three.
  // Sharpening is one small pass, and SMAA three. Lens glare weighs three.
  // A kind the renderers do not dispatch on is never drawn, so it weighs nothing.
  // The WebGL2 renderer fuses haze, god rays, grain and AgX tone mapping into one
  // "atmosphere" effect. Haze comes from the environment and stays under
  // suppression, so only the rest of that effect weighs.
  function sceneAdaptivePostFXCost(effect: any): number {
    const kind = effect && effect.kind;
    if (kind === "toneMapping" || kind === "vignette" || kind === "colorGrade" || kind === "grain") return 1;
    if (kind === "fxaa") return 2;
    if (kind === "sharpen") return 1;
    if (kind === "bloom") return effect.mode !== "mip" && effect.scale > 0 && effect.scale < 0.5 ? 2 : 3;
    if (kind === "atmosphere") return (effect.rays ? 3 : 0) + (effect.grain > 0 ? 1 : 0) + (effect.agx ? 1 : 0);
    return /^(ssao|gtao|ssr|contactShadows|dof|godRays|taa|smaa|wboit|customPost|motionBlur|volumetric\w*)$/.test(kind) ? 3 : 0;
  }

  const sceneAdaptiveFXAAEffect = { kind: "fxaa" };

  // sceneAdaptivePostFXSheds is true when suppression would take work off the
  // frame: the effects it removes cost more than the passes it adds.
  //
  // The cost of the running frame is that of the chain the renderer drew last
  // (renderer.drawnPostEffects), because the renderer drops effects the mount's
  // chain still holds: god rays and film grain at the survival tier, god rays
  // with no physical sky, specular bloom a scene cannot draw, and any kind it
  // does not know. Weighing the mount's chain would count passes that are not
  // drawn, so the controller would spend its last step to trade the author's
  // vignette for an FXAA pass. A renderer without the method (WebGPU) leaves the
  // mount's chain, where only the unknown kinds weigh nothing.
  //
  // On a canvas that was antialiased without post effects (its own MSAA, or the
  // private FXAA fallback) the WebGL2 renderer draws an FXAA pass after the kept
  // chain, and renderer.suppressedPostFXAddsFXAA says so. Counting effects alone
  // would trade a vignette for that pass, spend the last quality step and leave
  // the frame costlier. An FXAA pass the kept chain already holds is not added,
  // and a chain of only tone mapping and FXAA sheds nothing.
  //
  // This runs on every frame a scene keeps missing its budget at the last tier,
  // so it adds up costs in loops and builds no array or string.
  function sceneAdaptivePostFXSheds(sceneState: any, renderer?: any): boolean {
    const drawn = !!renderer && typeof renderer.drawnPostEffects === "function" ? renderer.drawnPostEffects() : null;
    const running = Array.isArray(drawn) ? drawn : sceneState && sceneState.postEffects;
    const count = Array.isArray(running) ? running.length : 0;
    let before = 0, haze = false, added = 0;
    for (let i = 0; i < count; i += 1) {
      before += sceneAdaptivePostFXCost(running[i]);
      if (running[i] && running[i].kind === "atmosphere" && running[i].haze) haze = true;
      if (running[i] && running[i].implicit) added = 1; // the renderer's own tone mapping, for a chain without one
    }
    // Suppression also drops lens glare, which the renderers add from the environment.
    const optics = sceneState?.environment?.optics;
    if (optics?.glare === true && optics.enabled === true) before += 3;
    const source = sceneAdaptivePostFXSource(sceneState);
    let tone = false, fxaa = false, taa = false, smaa = false, after = 0;
    for (let i = 0; i < source.length; i += 1) {
      const kind = source[i] && source[i].kind;
      if (kind === "toneMapping") tone = true;
      else if (kind === "fxaa") fxaa = true;
      else if (kind === "taa") taa = true;
      else if (kind === "smaa") smaa = true;
      if (kind === "toneMapping" || kind === "fxaa") after += sceneAdaptivePostFXCost(source[i]);
    }
    // What the frame draws after suppression: the kept chain (see
    // sceneAdaptivePostFXKept), plus an FXAA pass if the renderer appends one.
    if (!tone) after = haze ? added : 0;
    else if ((taa || smaa) && !fxaa) after += sceneAdaptivePostFXCost(sceneAdaptiveFXAAEffect);
    const keptFXAA = tone && (fxaa || taa || smaa);
    // The haze pass stays under suppression, so the renderer's chain is not empty even when the kept chain is.
    if (!keptFXAA && !!renderer && typeof renderer.suppressedPostFXAddsFXAA === "function" && renderer.suppressedPostFXAddsFXAA(tone || haze) === true) {
      after += sceneAdaptivePostFXCost(sceneAdaptiveFXAAEffect);
    }
    return after < before;
  }

  // sceneQualityLadderAdmittedGroups reads the CURRENT rung's LayerGroups
  // straight off the governor state — no cached/applied step needed (unlike
  // postEffects, layer-group visibility has no sceneState.* field to mutate;
  // the render loop just re-reads the active rung fresh every frame, which
  // is "instant, no transitions" by construction). Returns null when no
  // ladder governs OR the active rung has no LayerGroups authored (back-
  // compat: sceneFilterObjectsByQualityGroups/sceneFilterPointsByQualityGroups
  // both treat null as "no filtering, admit everything").
  //
  // v0.33.1 fix: normalizeSceneQualityRung always materializes `layerGroups`
  // as an array — `[]` for a rung with no LayerGroups authored, never
  // undefined. An empty array is truthy in JS, so returning it verbatim (as
  // this function used to) made the filter functions' `!admittedGroups`
  // back-compat check false — they'd proceed to filter, and since
  // `[].indexOf(anything)` is always -1, EVERY tagged (non-empty
  // qualityGroup) entry got rejected instead of admitted. This reproduced
  // on ANY frame the active rung had empty/absent LayerGroups — most
  // visibly when QualityStartRung pointed straight at such a rung, so
  // authored-but-tagged points vanished from frame one. Explicitly
  // collapsing an empty layerGroups array to null here fixes it uniformly
  // for every rung regardless of whether it's reached via QualityStartRung
  // (init) or promotion/demotion (transition) — same function, same value,
  // every frame.
  function sceneQualityLadderAdmittedGroups(adaptiveQuality: any) {
    if (!adaptiveQuality || adaptiveQuality.mode !== "ladder" || !Array.isArray(adaptiveQuality.ladder)) {
      return null;
    }
    const rung = adaptiveQuality.ladder[adaptiveQuality.rungIndex];
    if (!rung || !Array.isArray(rung.layerGroups) || rung.layerGroups.length === 0) {
      return null;
    }
    return rung.layerGroups;
  }

  // sceneFilterObjectsByQualityGroups drops objects tagged with a
  // Mesh.QualityGroup (see normalizeSceneObject's qualityGroup field) that
  // the active rung does not admit. Untagged objects (qualityGroup === "")
  // are unconditionally visible — a ladder only gates objects that opted
  // in. Avoids allocating when nothing is actually filtered (hot per-frame
  // path).
  function sceneFilterObjectsByQualityGroups(objects: any, admittedGroups: any) {
    if (!admittedGroups || !Array.isArray(objects) || objects.length === 0) {
      return objects;
    }
    let filtered = null;
    for (let i = 0; i < objects.length; i += 1) {
      const object = objects[i];
      const group = object && typeof object.qualityGroup === "string" ? object.qualityGroup : "";
      const admitted = !group || admittedGroups.indexOf(group) !== -1;
      if (!admitted) {
        if (!filtered) filtered = objects.slice(0, i);
      } else if (filtered) {
        filtered.push(object);
      }
    }
    return filtered || objects;
  }

  // sceneEffectivePointQualityGroup resolves the QualityRung.LayerGroups tag
  // a points entry gates on: the entry's own authored qualityGroup (see
  // normalizeScenePointsEntry) when non-empty, else a scene-level name-based
  // fallback via Props.PointQualityGroups (scene.pointQualityGroups) keyed
  // by the SAME `material` field the named-material binding path already
  // matches by (sceneNamedMaterialForRecord / sceneApplyNamedMaterialToPoints)
  // — this is how GLB-baked point layers extracted at runtime by layer name
  // (which cannot carry Points.QualityGroup directly) opt into ladder
  // gating. Returns "" when neither source tags the entry (unconditionally
  // visible).
  function sceneEffectivePointQualityGroup(point: any, pointQualityGroups: any) {
    const own = point && typeof point.qualityGroup === "string" ? point.qualityGroup : "";
    if (own) {
      return own;
    }
    if (!pointQualityGroups || typeof pointQualityGroups.get !== "function") {
      return "";
    }
    const name = point && typeof point.material === "string" ? point.material : "";
    if (!name) {
      return "";
    }
    const mapped = pointQualityGroups.get(name);
    return typeof mapped === "string" ? mapped : "";
  }

  // sceneFilterPointsByQualityGroups is sceneFilterObjectsByQualityGroups's
  // Points counterpart — same admitted-groups semantics (untagged always
  // visible; no ladder / rung with no layerGroups draws everything;
  // per-frame, no remount needed for a rung transition to take effect), plus
  // the pointQualityGroups name-based fallback for GLB-extracted layers (see
  // sceneEffectivePointQualityGroup). The returned array carries a
  // `qualitySkippedCount` own property (0 when nothing was authored/no
  // ladder active) so callers can surface a point-quality-skipped stat
  // without a second pass over the array.
  function sceneFilterPointsByQualityGroups(points: any, admittedGroups: any, pointQualityGroups: any) {
    if (!admittedGroups || !Array.isArray(points) || points.length === 0) {
      if (Array.isArray(points) && points.qualitySkippedCount == null) {
        points.qualitySkippedCount = 0;
      }
      return points;
    }
    let filtered = null;
    let skipped = 0;
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      const group = sceneEffectivePointQualityGroup(point, pointQualityGroups);
      const admitted = !group || admittedGroups.indexOf(group) !== -1;
      if (!admitted) {
        skipped += 1;
        if (!filtered) filtered = points.slice(0, i);
      } else if (filtered) {
        filtered.push(point);
      }
    }
    const result = filtered || points;
    result.qualitySkippedCount = skipped;
    return result;
  }

  function sceneQualityLadderAuxiliaryScale(adaptiveQuality: any): number {
    if (!adaptiveQuality || adaptiveQuality.mode !== "ladder" || !Array.isArray(adaptiveQuality.ladder)) return 1;
    const rung = adaptiveQuality.ladder[adaptiveQuality.rungIndex];
    return Math.max(0, Math.min(1, sceneNumber(rung && rung.auxiliaryScale, 1)));
  }

  function sceneQualityLadderPointBudgetScale(adaptiveQuality: any) {
    if (!adaptiveQuality || adaptiveQuality.mode !== "ladder" || !Array.isArray(adaptiveQuality.ladder)) {
      return 1;
    }
    const rung = adaptiveQuality.ladder[adaptiveQuality.rungIndex];
    return Math.max(0, Math.min(1, sceneNumber(rung && rung.pointBudgetScale, 1)));
  }

  function scenePointSampleOutput(raw: any, length: any, previous: any) {
    if (previous && previous.length === length) {
      const rawIsFloat32 = raw instanceof Float32Array;
      if ((rawIsFloat32 && previous instanceof Float32Array) || (!rawIsFloat32 && Array.isArray(previous))) {
        return previous;
      }
    }
    return raw instanceof Float32Array ? new Float32Array(length) : new Array(length);
  }

  function sceneSamplePointField(raw: any, authoredCount: any, drawCount: any, components: any, previous: any) {
    if (!raw || authoredCount <= 0 || drawCount <= 0 || components <= 0 || typeof raw.length !== "number") {
      return null;
    }
    if (raw.length < authoredCount * components) {
      return null;
    }
    const out = scenePointSampleOutput(raw, drawCount * components, previous);
    for (let i = 0; i < drawCount; i += 1) {
      const src = Math.min(authoredCount - 1, Math.floor(((i + 0.5) * authoredCount) / drawCount));
      for (let c = 0; c < components; c += 1) {
        out[i * components + c] = raw[src * components + c];
      }
    }
    return out;
  }

  function sceneSamplePointScalarField(raw: any, authoredCount: any, drawCount: any, previous: any) {
    if (!raw || authoredCount <= 0 || drawCount <= 0 || typeof raw.length !== "number" || raw.length < authoredCount) {
      return null;
    }
    const out = scenePointSampleOutput(raw, drawCount, previous);
    for (let i = 0; i < drawCount; i += 1) {
      const src = Math.min(authoredCount - 1, Math.floor(((i + 0.5) * authoredCount) / drawCount));
      out[i] = raw[src];
    }
    return out;
  }

  function sceneScalePointEntryBudget(entry: any, drawCount: any, scale: any, index: any) {
    if (!entry || scale >= 1) {
      return entry;
    }
    if (drawCount <= 0) {
      return Object.assign({}, entry, { count: 0 });
    }
    const authoredCount = Math.max(0, Math.floor(sceneNumber(entry.count, 0)));
    const rawPositions = entry._cachedPos || entry.positions;
    const rawSizes = entry._cachedSizes || entry.sizes;
    const rawColors = entry._cachedColors || entry.colors;
    const cacheKey = String(authoredCount) + ":" + String(drawCount) + ":" + String(scale);
    const cache = entry._qualityPointBudgetCache;
    const canReuse = cache && cache.key === cacheKey && cache.entry;
    const next = canReuse ? Object.assign(cache.entry, entry) : Object.assign({}, entry);
    next.count = drawCount;
    next._qualityPointBudgetScale = scale;
    next._qualityPointAuthoredCount = authoredCount;
    next._qualityPointBudgetIndex = index;
    const sampledPositions = sceneSamplePointField(rawPositions, authoredCount, drawCount, 3, canReuse ? cache.sampledPositions : null);
    if (sampledPositions) {
      next.positions = sampledPositions;
      next._cachedPos = sampledPositions;
    } else {
      delete next._cachedPos;
    }
    const sampledSizes = sceneSamplePointScalarField(rawSizes, authoredCount, drawCount, canReuse ? cache.sampledSizes : null);
    if (sampledSizes) {
      next.sizes = sampledSizes;
      next._cachedSizes = sampledSizes;
    } else {
      delete next._cachedSizes;
    }
    let sampledColors = null;
    if (rawColors && typeof rawColors.length === "number") {
      if (Array.isArray(rawColors) && typeof rawColors[0] === "string" && rawColors.length >= authoredCount) {
        sampledColors = sceneSamplePointScalarField(rawColors, authoredCount, drawCount, canReuse ? cache.sampledColors : null);
      } else if (rawColors.length >= authoredCount * 4) {
        sampledColors = sceneSamplePointField(rawColors, authoredCount, drawCount, 4, canReuse ? cache.sampledColors : null);
      } else if (rawColors.length >= authoredCount * 3) {
        sampledColors = sceneSamplePointField(rawColors, authoredCount, drawCount, 3, canReuse ? cache.sampledColors : null);
      }
    }
    if (sampledColors) {
      next.colors = sampledColors;
      next._cachedColors = sampledColors;
    } else {
      delete next._cachedColors;
    }
    entry._qualityPointBudgetCache = {
      key: cacheKey,
      entry: next,
      sampledPositions,
      sampledSizes,
      sampledColors,
    };
    return next;
  }

  function sceneApplyPointBudgetScale(points: any, scale: any) {
    if (!Array.isArray(points) || points.length === 0) {
      return points;
    }
    const pointScale = Math.max(0, Math.min(1, sceneNumber(scale, 1)));
    let scaled = null;
    let authoredInstances = 0;
    let drawInstances = 0;
    let scaledEntries = 0;
    for (let i = 0; i < points.length; i += 1) {
      const entry = points[i];
      const authored = Math.max(0, Math.floor(sceneNumber(entry && entry.count, 0)));
      authoredInstances += authored;
      let drawCount = authored;
      if (pointScale < 1 && authored > 0) {
        drawCount = pointScale < 1e-9 ? 0 : Math.max(1, Math.floor(authored * pointScale));
      }
      drawInstances += drawCount;
      if (drawCount !== authored) {
        scaledEntries += 1;
        if (!scaled) scaled = points.slice(0, i);
        scaled.push(sceneScalePointEntryBudget(entry, drawCount, pointScale, i));
      } else if (scaled) {
        scaled.push(entry);
      }
    }
    const result: any = scaled || points;
    result.qualityPointBudgetScale = pointScale;
    result.qualityPointAuthoredInstances = authoredInstances;
    result.qualityPointDrawInstances = drawInstances;
    result.qualityPointBudgetScaledEntries = scaledEntries;
    return result;
  }

  function sceneQualityLadderScrollInputActive(sceneState: any, nowMS: any) {
    const scrollCamera = sceneState && sceneState._scrollCamera;
    if (!scrollCamera) {
      return false;
    }
    const activeUntil = sceneNumber(scrollCamera._activeInputUntil, 0);
    return activeUntil > 0 && activeUntil + 1500 >= nowMS;
  }

  function sceneQualityLadderActiveRung(adaptiveQuality: any) {
    if (!adaptiveQuality || adaptiveQuality.mode !== "ladder" || !Array.isArray(adaptiveQuality.ladder)) {
      return null;
    }
    return adaptiveQuality.ladder[adaptiveQuality.rungIndex] || null;
  }

  function sceneQualityLadderComputeBudgetScale(adaptiveQuality: any) {
    const rung = sceneQualityLadderActiveRung(adaptiveQuality);
    if (!rung) {
      return 1;
    }
    return Math.max(0, Math.min(1, sceneNumber(rung.computeBudgetScale, 1)));
  }

  // sceneAdaptiveExpensivePassCadence resolves the cadence the WebGPU
  // renderer throttles shadow / AO-SSR prepasses by (GOSX-01): the active
  // ladder rung's expensivePassCadence wins; in tier mode the active
  // profile's cadence applies. Clamped to [1, 8]; 1 = every frame.
  function sceneAdaptiveExpensivePassCadence(adaptiveQuality: any) {
    if (!adaptiveQuality) return 1;
    const rung = sceneQualityLadderActiveRung(adaptiveQuality);
    if (rung) return Math.max(1, Math.min(8, Math.floor(sceneNumber(rung.expensivePassCadence, 1))));
    const profile = adaptiveQuality.activeProfile;
    return Math.max(1, Math.min(8, Math.floor(sceneNumber(profile && profile.expensivePassCadence, 1))));
  }

  // sceneFrameCadence is the cadence of the frame being drawn. A settling frame draws every pass.
  function sceneFrameCadence(sceneState: any, adaptiveQuality: any) {
    return sceneState._settling ? 1 : sceneAdaptiveExpensivePassCadence(adaptiveQuality);
  }

  // sceneFrameBehind reports whether a scene that stops moving needs a settling
  // frame: the last one may have kept a shadow map or a prepass from before the
  // last move.
  function sceneFrameBehind(sceneState: any, adaptiveQuality: any, bundle: any) {
    return sceneFrameCadence(sceneState, adaptiveQuality) > 1 &&
      Boolean(bundle?.postEffects?.length || bundle?.lights?.some((light: any) => light.castShadow));
  }

  function sceneComputeParticlesInstanceCount(computeParticles: any) {
    if (!Array.isArray(computeParticles) || computeParticles.length === 0) {
      return 0;
    }
    let count = 0;
    for (let i = 0; i < computeParticles.length; i += 1) {
      count += Math.max(0, Math.floor(sceneNumber(computeParticles[i] && computeParticles[i].count, 0)));
    }
    return count;
  }

  function sceneScaleComputeParticlesByQualityRung(computeParticles: any, adaptiveQuality: any) {
    if (!Array.isArray(computeParticles) || computeParticles.length === 0) {
      return computeParticles;
    }
    const rung = sceneQualityLadderActiveRung(adaptiveQuality);
    if (!rung) {
      return computeParticles;
    }
    const scale = sceneQualityLadderComputeBudgetScale(adaptiveQuality);
    if (scale >= 1) {
      return computeParticles;
    }
    const scaled = [];
    let changed = false;
    for (let i = 0; i < computeParticles.length; i += 1) {
      const entry = computeParticles[i];
      const authoredCount = Math.max(0, Math.floor(sceneNumber(entry && entry.count, 0)));
      const nextCount = Math.max(0, Math.floor(authoredCount * scale));
      if (nextCount <= 0) {
        changed = true;
        continue;
      }
      if (nextCount !== authoredCount) {
        scaled.push(Object.assign({}, entry, { count: nextCount }));
        changed = true;
      } else {
        scaled.push(entry);
      }
    }
    return changed ? scaled : computeParticles;
  }

  // applySceneQualityLadderState is applySceneAdaptiveQualityState's ladder
  // counterpart — same publish-throttle shape (force / 250ms / revision-
  // changed gate via lastPublishedAtMS/lastPublishedRevision, reused
  // directly from the shared state object), different attribute set.
  function applySceneQualityLadderState(mount: any, state: any, nowMS: any, force: any) {
    if (!mount || !state) {
      return;
    }
    const rung = (state.ladder && state.ladder[state.rungIndex]) || null;
    mount.__gosxScene3DQualityState = {
      enabled: !state.rungPinned,
      mode: "ladder",
      rungIndex: state.rungIndex,
      rungName: rung ? rung.name : "",
      rungCount: state.ladder ? state.ladder.length : 0,
      rungRevision: state.rungRevision,
      reason: state.rungReason,
      cooldownUntilMS: state.cooldownUntilMS,
      validSamples: state.validSamples,
      ewmaFrameMS: state.ewmaFrameMS,
      p95FrameMS: state.p95FrameMS,
      measurement: state.measurement,
      missingRendererSamples: state.missingRendererSamples,
      lastMeasurement: state.lastMeasurement,
      promoteRule: state.rungPromoteRule,
      rung,
    };
    const now = Number.isFinite(Number(nowMS)) ? Number(nowMS) : (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
    const changed = state.lastPublishedRevision !== state.rungRevision;
    if (!force && !changed && now - state.lastPublishedAtMS < 250) return;
    state.lastPublishedAtMS = now;
    state.lastPublishedRevision = state.rungRevision;
    setAttrValue(mount, "data-gosx-scene3d-quality-ladder", "true");
    // Essential tier, per the G2 spec.
    setAttrValue(mount, "data-gosx-scene3d-quality-rung", String(state.rungIndex));
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-name", rung ? rung.name : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-reason", state.rungReason || "");
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-revision", String(Math.max(0, state.rungRevision || 0)));
    // Bonus telemetry, mirroring the dprCap-tier controller's richer
    // attribute set (data-gosx-scene3d-quality-frame-ms et al).
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-count", String(state.ladder ? state.ladder.length : 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-measurement", state.measurement || "none");
    // promote-rule: which promotion condition the last sample evaluated
    // under — "gpu-headroom" (real GPU timing, the original 0.7×-target
    // headroom rule) or "raf-cadence" (cpu-raf fallback: sustained
    // not-missing-cadence, since rAF alone floors at the display refresh
    // interval and can never show headroom below 0.7×target). See
    // sceneUpdateQualityLadder's promoteEligible branch.
    setAttrValue(mount, "data-gosx-scene3d-quality-promote-rule", state.rungPromoteRule || "gpu-headroom");
    setAttrValue(mount, "data-gosx-scene3d-quality-frame-ms", state.lastFrameMS > 0 ? state.lastFrameMS.toFixed(1) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-ewma-ms", state.ewmaFrameMS > 0 ? state.ewmaFrameMS.toFixed(2) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-p95-ms", state.p95FrameMS > 0 ? state.p95FrameMS.toFixed(2) : "");
    // ExpensivePassCadence and ComputeBudgetScale also reach the renderers on
    // the render bundle.
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-compute-budget-scale", rung ? String(rung.computeBudgetScale) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-point-budget-scale", rung ? String(rung.pointBudgetScale) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-rung-cadence", rung ? String(rung.expensivePassCadence) : "");
  }

  // --------------------------------------------------------------------------
  // Shared cadence model for both governors (tier and ladder).
  //
  // 1. sceneObserveAdaptiveQualityRAF sees every scheduled display tick,
  //    including ticks a frame cap skips, so a capped scene is judged by the
  //    display interval rather than its own render interval.
  // 2. sceneAdaptiveCadence estimates the display interval only from light
  //    frames (CPU work under half the interval). A CPU stall cannot raise its
  //    own budget, and a refresh-rate change (a 60 to 120 Hz switch, or a
  //    window moved between monitors) moves the estimate within a few dozen
  //    light frames. The estimate counts as a display interval only within 3%
  //    of a common refresh rate, because a GPU-bound frame also arrives late
  //    with little CPU work; a steady 25 ms (40 Hz) cadence is therefore still
  //    a miss. Both governors floor their budget at that interval, so a 30 Hz
  //    display does not read every frame as a miss.
  // 3. A gap of SCENE_ADAPTIVE_STALL_MS or more is a stall or a resume (tab
  //    switch, GC, shader compile, context restore). It resets the sampling
  //    window and never counts as a miss, so quality returns once it clears.
  // 4. A level that drops again right after a promotion doubles the frames
  //    the next promotion needs, up to 64x (300 to 19,200 tier frames). A full
  //    promotion window of clean frames at the requested level clears it.
  // --------------------------------------------------------------------------
  const SCENE_ADAPTIVE_STALL_MS = 250;
  const SCENE_ADAPTIVE_MAX_BACKOFF = 64;

  function sceneObserveAdaptiveQualityRAF(state: any, nowMS: number) {
    if (!state || !(state.enabled || state.mode === "ladder") || !Number.isFinite(nowMS)) return;
    const interval = state.lastTickNowMS == null ? 0 : nowMS - state.lastTickNowMS;
    state.lastTickNowMS = nowMS;
    state.rafTickIntervalMS = interval > 0 && interval < SCENE_ADAPTIVE_STALL_MS ? interval : 0;
    if (interval >= SCENE_ADAPTIVE_STALL_MS) sceneAdaptiveResumeSampling(state);
  }

  function sceneAdaptiveSetTier(state: any, tier: string, reason: string, nowMS: number) {
    if (!state.profiles[tier] || state.activeTier === tier) return false;
    sceneAdaptivePromotionBackoff(state, state.activeTier, tier, reason);
    state.activeTier = tier;
    state.activeProfile = state.profiles[tier];
    state.tier = tier;
    state.currentMaxDevicePixelRatio = Math.max(state.minDevicePixelRatio, state.activeProfile.dprCap);
    state.qualityRevision += 1;
    state.transitionReason = reason;
    state.cooldownUntilMS = nowMS + sceneAdaptiveTransitionCooldownMS(state, reason);
    state.severeCooldownUntilMS = nowMS + sceneNumber(state.severeCooldownMS, 750);
    state.badFrames = 0;
    state.goodFrames = 0;
    state.severeFrames = 0;
    if (Array.isArray(state.sampleWindow)) state.sampleWindow.length = 0;
    state.sampleCursor = 0;
    state.ewmaFrameMS = 0;
    state.p95FrameMS = 0;
    return true;
  }

  // Frame caps quantize rAF intervals on displays such as 90 and 144 Hz.
  // Judge sustained cadence from the existing timing window so isolated long
  // intervals do not strand either governor below its requested quality.
  /** @param {{ewmaFrameMS:number,p95FrameMS:number}} state @param {number} target */
  function sceneAdaptiveHealthyRAFCadence(state: { ewmaFrameMS: number, p95FrameMS: number }, target: number) {
    return state.ewmaFrameMS <= target * 1.06 && state.p95FrameMS <= target * 1.35;
  }

  // sceneAdaptiveCadenceFields seeds the shared cadence model's state.
  function sceneAdaptiveCadenceFields() {
    return { lastTickNowMS: null as number | null, rafTickIntervalMS: 0, lightIntervalMS: 0, vsyncIntervalMS: 0, promotionBackoff: 1, promotedLevel: null as unknown, stallSamples: 0 };
  }

  // sceneAdaptiveResumeSampling discards the timing window. Renderer swaps,
  // context restores and long gaps call it so their stall is never sampled.
  function sceneAdaptiveResumeSampling(state: any) {
    if (!state || !Array.isArray(state.sampleWindow)) return;
    state.resumePending = true;
    state.lastRAFNowMS = null;
    state.sampleWindow.length = 0;
    state.sampleCursor = 0;
    state.ewmaFrameMS = 0;
    state.p95FrameMS = 0;
    state.badFrames = state.goodFrames = state.severeFrames = 0;
  }

  // sceneAdaptiveCadence returns the interval that judges this frame and
  // refreshes the display-interval estimate from light frames.
  function sceneAdaptiveCadence(state: any, rafNow: number, cpuDurationMS: number): number {
    const renderIntervalMS = state.lastRAFNowMS != null && rafNow >= state.lastRAFNowMS ? rafNow - state.lastRAFNowMS : 0;
    const rafIntervalMS = state.lastTickNowMS === rafNow ? state.rafTickIntervalMS : renderIntervalMS;
    state.lastRAFNowMS = rafNow;
    if (rafIntervalMS > 0 && rafIntervalMS < SCENE_ADAPTIVE_STALL_MS && cpuDurationMS < rafIntervalMS * 0.5) {
      const light = Math.min(50, rafIntervalMS);
      state.lightIntervalMS = state.lightIntervalMS > 0 ? state.lightIntervalMS * 0.9 + light * 0.1 : light;
      state.vsyncIntervalMS = sceneAdaptiveDisplayInterval(state.lightIntervalMS);
    }
    return rafIntervalMS;
  }

  const SCENE_ADAPTIVE_DISPLAY_HZ = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];

  // sceneAdaptiveDisplayInterval snaps a light-frame interval to a common
  // display refresh interval, or returns 0 when none is within 3%.
  function sceneAdaptiveDisplayInterval(intervalMS: number): number {
    for (const hz of SCENE_ADAPTIVE_DISPLAY_HZ) {
      if (Math.abs(intervalMS * hz / 1000 - 1) <= 0.03) return 1000 / hz;
    }
    return 0;
  }

  // sceneAdaptiveTarget is the budget both governors judge a sample against.
  // Writes Props.AutoQualityGovernor and the Adaptive* cooldowns into a running
  // governor, at mount and on a live update. A missing or zero value keeps the
  // default. The limits are those of AutoQualityGovernor.Resolve in Go.
  function sceneApplyGovernorSettings(state: any, props: any) {
    const g = (props && props.autoQualityGovernor) || {};
    const pick = (value: unknown, fallback: number) => sceneNumber(value, 0) > 0 ? sceneNumber(value, 0) : fallback;
    state.cooldownMS = Math.max(100, Math.min(10000, pick(props && props.adaptiveCooldownMS, pick(g.cooldownMS, 1500))));
    state.severeCooldownMS = Math.min(state.cooldownMS, Math.max(50, pick(props && props.adaptiveSevereCooldownMS, pick(g.severeCooldownMS, 750))));
    const target = pick(g.targetFrameMS, pick(props && (props.adaptiveTargetFrameMS ?? props.targetFrameMS), 0));
    state.targetFrameMS = target > 0 ? Math.max(1, Math.min(1000, target)) : state.defaultTargetFrameMS || 16.7;
    state.cpuRAFBudgetMS = Math.max(state.targetFrameMS, state.frameCapMS || 1000 / 60);
    state.severeFrameMS = pick(g.severeFrameMS, 0);
    state.badFramesNeeded = Math.max(1, Math.floor(pick(g.badFrames, 20)));
    state.severeFramesNeeded = Math.max(1, Math.floor(pick(g.severeFrames, 3)));
    state.tierPromoteFrames = Math.max(1, Math.floor(pick(g.promoteFrames, 300)));
    state.rungPromoteFrames = Math.max(1, Math.floor(pick(g.promoteFrames, pick(props && props.qualityLadderPromoteFrames, 120))));
    state.promoteThreshold = Math.min(0.95, pick(g.promoteThreshold, 0));
    state.rungPromoteThreshold = Math.max(0.05, Math.min(0.95, pick(g.promoteThreshold, pick(props && props.qualityLadderPromoteThreshold, 0.7))));
  }

  // A live update. A target on its own replaces the one in the governor's
  // settings, where scene.Props puts a copy of it.
  function sceneUpdateGovernorSettings(state: any, props: any, partial: any) {
    const target = partial.autoQualityGovernor ? undefined : partial.adaptiveTargetFrameMS ?? partial.targetFrameMS;
    if (target !== undefined) Object.assign(props, { adaptiveTargetFrameMS: target, autoQualityGovernor: { ...props.autoQualityGovernor, targetFrameMS: 0 } });
    if (/autoQualityGovernor|adaptive(Severe)?CooldownMS|argetFrameMS/.test(Object.keys(partial).join())) sceneApplyGovernorSettings(state, props);
  }

  // A severe miss is a frame at twice the target or over SevereFrameMS (50 ms).
  function sceneAdaptiveSevereMiss(state: any, frameMS: number, target: number): boolean {
    if (!state.severeFrameMS) return frameMS > target * 2 || (target < 50 && frameMS >= 50);
    const limit = Math.min(state.severeFrameMS, target * 2);
    return frameMS >= (limit > target ? limit : target * 1.5);
  }

  function sceneAdaptiveTarget(state: any, cpuMeasured: boolean): number {
    return Math.max(1, sceneNumber(cpuMeasured ? state.cpuRAFBudgetMS : state.targetFrameMS, 16.7), sceneNumber(state.vsyncIntervalMS, 0));
  }

  // sceneAdaptiveStallSample drops a rAF-measured stall frame. It returns true
  // when the caller must skip the sample.
  function sceneAdaptiveStallSample(state: any, isRAFMeasured: boolean, rafIntervalMS: number): boolean {
    if (!isRAFMeasured || rafIntervalMS < SCENE_ADAPTIVE_STALL_MS) return false;
    state.badFrames = state.goodFrames = state.severeFrames = 0;
    state.stallSamples = (state.stallSamples || 0) + 1;
    return true;
  }

  // sceneAdaptiveScrollHeld holds rAF-measured decisions while the page
  // scrolls the camera: scroll handlers share the main thread with the frame.
  function sceneAdaptiveScrollHeld(state: any, isRAFMeasured: boolean, sceneState: any, now: number): boolean {
    if (!isRAFMeasured || !sceneQualityLadderScrollInputActive(sceneState, now)) return false;
    state.badFrames = state.goodFrames = state.severeFrames = 0;
    return true;
  }

  // sceneAdaptivePromotionBackoff records a level change for oscillation
  // damping. Levels are tier names or ladder rung indices.
  function sceneAdaptivePromotionBackoff(state: any, fromLevel: any, toLevel: any, reason: string) {
    if (reason === "recovered") { state.promotedLevel = toLevel; return; }
    if (state.promotedLevel !== fromLevel) return;
    state.promotionBackoff = Math.min(SCENE_ADAPTIVE_MAX_BACKOFF, Math.max(1, state.promotionBackoff || 1) * 2);
    state.promotedLevel = null;
  }

  function sceneAdaptivePromotionFrames(state: any, base: number): number {
    return base * Math.max(1, state.promotionBackoff || 1);
  }

  // --------------------------------------------------------------------------
  // Graphics resets. The mount rebuilds its renderer after a WebGL context
  // loss or a WebGPU device loss without reloading the page. Each transition
  // dispatches "gosx:scene3d:graphics-reset" on the mount, so a game can pause
  // play or show a notice (scene.Surface.OnGraphicsReset in Go):
  //   detail.phase   "lost" | "restored"
  //   detail.backend renderer kind after the transition ("webgpu", "webgl", ...)
  //   detail.reason  the loss or recovery reason
  //   detail.count   resets observed by this mount
  // After a WebGPU device loss the mount waits for the shared probe to
  // re-probe (sceneWebGPULossAwaitsReprobe). When the probe acquires a new
  // device after a genuine loss (not a page's own device.destroy()), the mount
  // returns to WebGPU at most SCENE_WEBGPU_LOSS_RETURNS times per
  // SCENE_WEBGPU_LOSS_WINDOW_MS, without fetching the WebGL chunk. A destroyed
  // device, a spent budget, or a re-probe that fails or stalls falls back to
  // WebGL, and the mount stays there until a later return or a remount.
  // --------------------------------------------------------------------------
  const SCENE_WEBGPU_LOSS_RETURNS = 2;
  const SCENE_WEBGPU_LOSS_WINDOW_MS = 300000;
  // SCENE_WEBGPU_REPROBE_WAIT_MS bounds how long the render watchdog waits for
  // the re-probe a device loss started before it falls back to WebGL. On the
  // hosted SwiftShader runner a lost device was back on WebGPU about 1.3 s after
  // the loss (run 42651847893), so 3 s covers a normal re-probe with margin. A
  // hung re-probe then leaves the canvas blank for at most this wait plus one
  // 2-second watchdog tick, where the 6.5-second render-stall limit allowed
  // about 10 s.
  const SCENE_WEBGPU_REPROBE_WAIT_MS = 3000;

  function createSceneGraphicsRecovery() {
    return { resets: 0, active: false, lossReason: "", returns: [] as number[], reprobeLoss: null as any, reprobeSince: 0 };
  }

  // sceneWebGPULossReturnAllowed spends one WebGPU return when the budget
  // allows it. A device the page destroyed on purpose (reason "destroyed")
  // never returns; only a genuine loss does.
  function sceneWebGPULossReturnAllowed(recovery: any, nowMS: number, reason?: string): boolean {
    if (reason === "destroyed") return false;
    recovery.returns = recovery.returns.filter(function(at: number) { return nowMS - at < SCENE_WEBGPU_LOSS_WINDOW_MS; });
    if (recovery.returns.length >= SCENE_WEBGPU_LOSS_RETURNS) return false;
    recovery.returns.push(nowMS);
    return true;
  }

  // sceneWebGPULossAwaitsReprobe tells the render watchdog to wait while the
  // re-probe that this device loss started in the shared probe (16z) has not
  // settled (probe.reprobePending). A successful re-probe dispatches
  // "gosx:scene3d:webgpu-probe-ready", whose handler applies the policy above.
  // A failed re-probe, or one still pending after
  // SCENE_WEBGPU_REPROBE_WAIT_MS, lets the watchdog fall back to WebGL. Without
  // the wait the 2-second watchdog tick raced the re-probe, so the same loss
  // fetched the WebGL chunk on some page loads and not on others.
  function sceneWebGPULossAwaitsReprobe(recovery: any, reason: string, nowMS: number): boolean {
    const probeState = (window as any).__gosx_scene3d_webgpu_probe;
    const probe = reason === "webgpu-device-lost" && typeof probeState === "function" ? probeState() : null;
    if (!probe || !probe.lost || !probe.reprobePending) return false;
    if (recovery.reprobeLoss !== probe.lost) {
      recovery.reprobeLoss = probe.lost;
      recovery.reprobeSince = nowMS;
    }
    return nowMS - recovery.reprobeSince < SCENE_WEBGPU_REPROBE_WAIT_MS;
  }

  function sceneFallbackRequiresReplacementCanvas(reason: string) {
    // A canvas that already had getContext("webgpu") called on it is
    // permanently tainted to that context type — getContext("webgl2")
    // on the SAME canvas returns null regardless of whether the WebGPU
    // device itself is still alive. webgpu-persistent-frame-error's
    // canvas was claimed by the (still-alive-but-broken) WebGPU
    // renderer exactly like webgpu-device-lost's was, so it needs the
    // same fresh-canvas treatment. Failed PBR shaders also need a fresh
    // context so their teardown cannot cancel the legacy shader queue.
    return reason === "webgpu-pipeline-failed" || reason === "webgpu-device-lost" || reason === "webgpu-persistent-frame-error" || reason === "webgl-shader-failed";
  }

  // sceneGraphicsRecoverySwap runs on every renderer swap: the new renderer's
  // first frames are a resume, not load, and a swap after a loss restores.
  function sceneGraphicsRecoverySwap(mount: any, adaptive: any, recovery: any, kind: string, reason: string) {
    sceneAdaptiveResumeSampling(adaptive);
    sceneGraphicsResetSwap(mount, recovery, kind, reason);
  }

  // sceneGraphicsResetSwap reports "restored" when a GPU renderer replaces one
  // that lost its context or device. A Canvas2D stand-in is not a restore. A
  // return to WebGPU from the WebGL fallback reports a second "restored".
  function sceneGraphicsResetSwap(mount: any, recovery: any, kind: string, reason: string) {
    if (kind !== "webgl" && kind !== "webgpu") return;
    if (!recovery.active && !(kind === "webgpu" && reason === "webgpu-probe-recovered" && recovery.resets > 0)) return;
    sceneDispatchGraphicsReset(mount, recovery, "restored", kind, reason);
  }

  // lossReason is the WebGPU device-lost reason ("destroyed", "unknown") that
  // decides whether this loss may return to WebGPU.
  function sceneDispatchGraphicsReset(mount: any, recovery: any, phase: string, backend: string, reason: string, lossReason?: string) {
    if (phase === "lost") { recovery.resets += 1; recovery.lossReason = lossReason || ""; }
    recovery.active = phase === "lost";
    if (!mount || typeof mount.dispatchEvent !== "function") return;
    const detail = { phase: phase, backend: backend || "", reason: reason || "", count: recovery.resets };
    try {
      mount.dispatchEvent(typeof CustomEvent === "function"
        ? new CustomEvent("gosx:scene3d:graphics-reset", { detail: detail })
        : { type: "gosx:scene3d:graphics-reset", detail: detail });
    } catch (_err) { /* a listener error must not stop recovery */ }
  }


  function applyScenePostFXState(mount: any, state: any) {
    if (!mount || !state) {
      return;
    }
    const deferred = Array.isArray(state._deferredPostEffects) && state._deferredPostEffects.length > 0;
    const enabled = Array.isArray(state.postEffects) && state.postEffects.length > 0;
    const dropped = String(mount.getAttribute("data-gosx-scene3d-dropped") || "").split(",").indexOf("postfx") >= 0;
    setAttrValue(mount, "data-gosx-scene3d-postfx", dropped ? "dropped" : (deferred ? "deferred" : (enabled ? "enabled" : "none")));
    // G1: live confirmation of the postFXMaxPixels cap actually driving the
    // postfx render targets this frame. Both backends read
    // sceneState.postFXMaxPixels fresh off the render bundle every frame and
    // resize their offscreen targets accordingly (createScenePostProcessor.
    // begin in 16-scene-webgl.js; ensureFBOs/getSceneTarget in
    // 16a-scene-webgpu.js) — this attribute is this frame's live value, not
    // whatever was true at mount time. See handle.updateSceneProps's
    // postFXMaxPixels branch, the only non-mount/non-command mutator.
    setAttrValue(mount, "data-gosx-scene3d-postfx-max-pixels", String(Math.max(0, Math.floor(sceneNumber(state.postFXMaxPixels, 0)))));
    // post-uniform-patches / post-uniform-patch-misses: cumulative counts
    // from SCENE_CMD_SET_POST_UNIFORMS (see applyScenePostUniformsCommand in
    // 10-runtime-scene-core.js) — how many named-pass uniform patches have
    // applied vs. targeted a name with no matching CustomPost pass.
    setAttrValue(mount, "data-gosx-scene3d-post-uniform-patches", String(Math.max(0, Math.floor(sceneNumber(state.postUniformPatches, 0)))));
    setAttrValue(mount, "data-gosx-scene3d-post-uniform-patch-misses", String(Math.max(0, Math.floor(sceneNumber(state.postUniformPatchMisses, 0)))));
    // post-effect-patches / post-effect-patch-misses: the same counts for
    // SCENE_CMD_SET_POST_EFFECT_PARAMS (applyScenePostEffectParamsCommand).
    setAttrValue(mount, "data-gosx-scene3d-post-effect-patches", String(Math.max(0, Math.floor(sceneNumber(state.postEffectPatches, 0)))));
    setAttrValue(mount, "data-gosx-scene3d-post-effect-patch-misses", String(Math.max(0, Math.floor(sceneNumber(state.postEffectPatchMisses, 0)))));
  }
