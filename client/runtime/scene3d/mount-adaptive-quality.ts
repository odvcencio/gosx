  // Adapts resolution and post effects to the measured frame time.
  function createSceneAdaptiveQualityState(props: any, base: any, capability: any) {
    const adaptiveValue = props && (props.adaptiveQuality != null
      ? props.adaptiveQuality
      : (props.adaptivePerformance != null ? props.adaptivePerformance : props.dynamicQuality));
    const adaptiveConfig = adaptiveValue && typeof adaptiveValue === "object" ? adaptiveValue : {};
    const enabled = adaptiveValue && typeof adaptiveValue === "object"
      ? adaptiveValue.enabled !== false
      : sceneBool(adaptiveValue, true);
    const minProp = props && (props.minDevicePixelRatio != null ? props.minDevicePixelRatio : props.minPixelRatio);
    const minDevicePixelRatio = Math.max(1, Math.min(2, sceneNumber(minProp, 1)));
    const warmupFrames = Math.max(0, Math.floor(sceneNumber(props && props.adaptiveWarmupFrames, 24)));
    const adaptivePostFX = sceneBool(props && props.adaptivePostFX, true);
    const gpuBudget = String((props && props.adaptiveBudget) || adaptiveConfig.budget || "").trim().toLowerCase() === "gpu"; // "gpu": govern by GPU time alone, so a CPU-bound frame keeps its resolution and effects.
    const authoredFrameIntervalMS = Math.max(0, sceneNumber(props && props.frameIntervalMS, 0));
    // Key precedence MUST mirror sceneFrameIntervalMS in mount-frame-pacing.ts:
    // frameIntervalMS, then maxFrameRate, then maxFPS. This read once skipped
    // maxFrameRate, so a scene capped at 30fps (authored intervals ~33.3ms)
    // was judged against its 28ms adaptive target: every rAF-measured frame
    // "missed budget" by construction, badFrames hit 20 within a second, and
    // the quality ladder walked itself to the floor rung — re-partitioning
    // point layers on every step. On the m31labs galaxy that replayed after
    // every rung reset and read as the gas bodies flickering; it survived
    // three shader-side fixes because it was never the shader.
    const authoredMaxFPS = Math.max(0, sceneNumber(
      props && (props.maxFrameRate != null ? props.maxFrameRate : props.maxFPS),
      0,
    ));
    const frameCapMS = authoredFrameIntervalMS > 0 ? authoredFrameIntervalMS : (authoredMaxFPS > 0 ? 1000 / authoredMaxFPS : 1000 / 60);
    const profileOverrides = (props && (props.qualityProfiles || props.adaptiveQualityProfiles)) || adaptiveConfig.profiles || {};
    const defaults: Record<string, any> = {
      full: { dprCap: defaultSceneMaxDevicePixelRatio(capability), surfaceResolution: 160, causticsResolution: 512, objectShadowResolution: 512, objectTextureMaxSide: 512, objectTexturePixelBudget: 786432, expensivePassCadence: 1 },
      balanced: { dprCap: 1.25, surfaceResolution: 128, causticsResolution: 384, objectShadowResolution: 384, objectTextureMaxSide: 384, objectTexturePixelBudget: 442368, expensivePassCadence: 2 },
      survival: { dprCap: 1.0, surfaceResolution: 96, causticsResolution: 256, objectShadowResolution: 256, objectTextureMaxSide: 256, objectTexturePixelBudget: 196608, expensivePassCadence: 3 },
    };
    const profiles: Record<string, any> = {};
    ["full", "balanced", "survival"].forEach(function(tier) {
      const source = profileOverrides && profileOverrides[tier] && typeof profileOverrides[tier] === "object"
        ? profileOverrides[tier]
        : {};
      const fallback = defaults[tier];
      profiles[tier] = {
        tier,
        detail: sceneBool(source.detail, tier !== "survival"),
        dprCap: Math.max(1, Math.min(3, sceneNumber(source.dprCap, fallback.dprCap))),
        surfaceResolution: Math.max(32, Math.floor(sceneNumber(source.surfaceResolution, fallback.surfaceResolution))),
        causticsResolution: Math.max(64, Math.floor(sceneNumber(source.causticsResolution, fallback.causticsResolution))),
        objectShadowResolution: Math.max(64, Math.floor(sceneNumber(source.objectShadowResolution, fallback.objectShadowResolution))),
        objectTextureMaxSide: Math.max(64, Math.floor(sceneNumber(source.objectTextureMaxSide, fallback.objectTextureMaxSide))),
        objectTexturePixelBudget: Math.max(65536, Math.floor(sceneNumber(source.objectTexturePixelBudget, fallback.objectTexturePixelBudget))),
        expensivePassCadence: Math.max(1, Math.floor(sceneNumber(source.expensivePassCadence, fallback.expensivePassCadence))),
      };
    });
    const requestedValue = (props && (props.requestedQualityTier || props.adaptiveQualityTier || props.qualityTier)) || adaptiveConfig.tier;
    const requestedTier = requestedValue === "low" ? "survival" : requestedValue === "balanced" || requestedValue === "survival" ? requestedValue : "full";
    // G2: QualityLadder, when authored, supersedes the dprCap-tier governor
    // built above entirely — see sceneUpdateQualityLadder/
    // applySceneQualityLadderState. `tierEnabled` (NOT `enabled`) gates every
    // dprCap-tier field below so a ladder-governed mount reads as "tier
    // disabled" throughout (in particular sceneViewportFromMount's DPR clamp
    // at `adaptiveQuality.enabled`, which must stay false so a ladder NEVER
    // touches DPR — the PRIME DIRECTIVE's resolution axis is forbidden for
    // ladder degradation). No ladder authored: tierEnabled === enabled,
    // zero behavior change (back-compat).
    const ladder = sceneQualityLadder(props);
    const hasLadder = ladder.rungs.length > 0;
    const tierEnabled = hasLadder ? false : enabled;
    // hasExplicitAdaptiveTierConfig: true only when the author configured
    // actual dprCap-tier substance beyond the plain `adaptiveQuality: true`
    // opt-in every scene carries as its framework default (adaptiveQuality
    // defaults to enabled with the built-in full/balanced/survival presets —
    // see `defaults` above). A bare boolean toggle strands nothing worth
    // warning about since there is no author-authored tier config to lose;
    // only a non-default profile override or an explicit requested tier
    // means AdaptiveQuality's tier/profile behavior is actually superseded.
    const hasExplicitAdaptiveTierConfig = Object.keys(profileOverrides).length > 0 || Boolean(requestedValue);
    if (hasLadder && enabled && hasExplicitAdaptiveTierConfig && typeof console !== "undefined" && console.warn) {
      // Go-side authors get the equivalent Props.QualityLadderWarnings()
      // warning at build time; this covers directly JS-authored scenes too.
      console.warn("[gosx] QualityLadder overrides adaptiveQuality.");
    }
    const state: any = {
      enabled: tierEnabled,
      defaultTargetFrameMS: capability && capability.tier === "constrained" ? 20 : 16.7,
      frameCapMS, gpuBudget,
      minDevicePixelRatio,
      warmupFrames,
      adaptivePostFX,
      profiles,
      requestedTier,
      activeTier: requestedTier,
      // Resolve once: desktop GPU timing on an emulated phone cannot prove
      // mobile post-effect headroom. Explicit ladder admission is the opt-in.
      postFXMobile: typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || ""),
      activeProfile: profiles[requestedTier],
      frameCount: 0,
      validSamples: 0,
      badFrames: 0,
      goodFrames: 0,
      severeFrames: 0,
      ewmaFrameMS: 0,
      p95FrameMS: 0,
      lastFrameMS: 0,
      measurement: "none",
      lastMeasurement: null as any,
      sampleWindow: [] as any,
      sampleCursor: 0,
      sampleScratch: new Array(120),
      lastRAFNowMS: null as any,
      ...sceneAdaptiveCadenceFields(),
      missingRendererSamples: 0,
      rendererTimingFallbackFrames: Math.max(2, Math.floor(sceneNumber(props && props.adaptiveRendererTimingFallbackFrames, 8))),
      resumePending: true,
      cooldownUntilMS: 0,
      severeCooldownUntilMS: 0,
      transitionReason: tierEnabled ? "initial" : "disabled",
      currentMaxDevicePixelRatio: profiles[requestedTier].dprCap,
      renderDevicePixelRatio: 0,
      postFXSuppressed: false,
      tier: tierEnabled ? requestedTier : "fixed",
      qualityRevision: 0,
      lastPublishedAtMS: 0,
      lastPublishedRevision: -1,
      baseExplicitMaxDevicePixelRatio: sceneNumber(base && base.explicitMaxDevicePixelRatio, 0),
      mode: hasLadder ? "ladder" : "tier",
    };
    if (hasLadder) {
      state.ladder = ladder.rungs;
      state.rungIndex = ladder.startRung;
      state.rungRevision = 0;
      state.rungReason = "initial";
      // PROMOTE after N (default 120) consecutive frames with headroom below
      // promoteThreshold (default 0.7) × the frame budget. DEMOTE reuses the
      // dprCap-tier governor's sustained-miss condition verbatim (badFrames
      // >= 20 || severeFrames >= 3) — see sceneUpdateQualityLadder.
      // rungPromoteRule: which promotion rule the last measurement used —
      // "gpu-headroom" (real GPU timing) or "raf-cadence" (cpu-raf fallback,
      // no timestamp-query support). Set fresh every sampled frame in
      // sceneUpdateQualityLadder; this is just the pre-first-sample default.
      state.rungPromoteRule = "gpu-headroom";
    }
    sceneApplyGovernorSettings(state, props);
    return state;
  }

  // Post effects a reduced or mobile tier leaves out. TAA and SMAA become FXAA.
  const SCENE_REDUCED_TIER_SKIPS = /^(ssao|gtao|ssr|contactShadows|taa|smaa|wboit|sharpen|volumetric\w*)$/;

  function sceneAdaptivePostFXSource(sceneState: any) {
    const source = sceneState && sceneState._adaptiveSourcePostEffects;
    return Array.isArray(source) ? source : [];
  }

  function applySceneAdaptiveQualityState(mount: any, state: any, nowMS: any, force: any) {
    if (!mount || !state) {
      return;
    }
    if (state.mode === "ladder") {
      applySceneQualityLadderState(mount, state, nowMS, force);
      return;
    }
    const profile = state.activeProfile || (state.profiles && state.profiles.full) || {};
    const dprCap = state.renderDevicePixelRatio > 0 ? state.renderDevicePixelRatio : state.currentMaxDevicePixelRatio;
    const now = Number.isFinite(Number(nowMS)) ? Number(nowMS) : (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
    const changed = state.lastPublishedRevision !== state.qualityRevision;
    if (!force && !changed && now - state.lastPublishedAtMS < 250) return;
    mount.__gosxScene3DQualityState = {
      enabled: Boolean(state.enabled),
      requestedTier: state.requestedTier,
      activeTier: state.activeTier,
      qualityRevision: state.qualityRevision,
      reason: state.transitionReason,
      cooldownUntilMS: state.cooldownUntilMS,
      validSamples: state.validSamples,
      ewmaFrameMS: state.ewmaFrameMS,
      p95FrameMS: state.p95FrameMS,
      measurement: state.measurement,
      missingRendererSamples: state.missingRendererSamples,
      lastMeasurement: state.lastMeasurement,
      profile,
      dprCap,
      postFXSuppressed: Boolean(state.postFXSuppressed),
    };
    state.lastPublishedAtMS = now;
    state.lastPublishedRevision = state.qualityRevision;
    setAttrValue(mount, "data-gosx-scene3d-adaptive-quality", state.enabled ? "true" : "false");
    setAttrValue(mount, "data-gosx-scene3d-quality-tier", state.tier || (state.enabled ? "full" : "fixed"));
    setAttrValue(mount, "data-gosx-scene3d-quality-requested", state.requestedTier || "full");
    setAttrValue(mount, "data-gosx-scene3d-quality-active", state.activeTier || "full");
    setAttrValue(mount, "data-gosx-scene3d-quality-revision", String(Math.max(0, state.qualityRevision || 0)));
    setAttrValue(mount, "data-gosx-scene3d-quality-reason", state.transitionReason || "");
    setAttrValue(mount, "data-gosx-scene3d-quality-measurement", state.measurement || "none");
    setAttrValue(mount, "data-gosx-scene3d-quality-renderer-timing-misses", String(Math.max(0, state.missingRendererSamples || 0)));
    setAttrValue(mount, "data-gosx-scene3d-quality-dpr-cap", dprCap > 0 ? dprCap.toFixed(3) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-frame-ms", state.lastFrameMS > 0 ? state.lastFrameMS.toFixed(1) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-ewma-ms", state.ewmaFrameMS > 0 ? state.ewmaFrameMS.toFixed(2) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-p95-ms", state.p95FrameMS > 0 ? state.p95FrameMS.toFixed(2) : "");
    setAttrValue(mount, "data-gosx-scene3d-quality-surface-resolution", String(profile.surfaceResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-caustics-resolution", String(profile.causticsResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-shadow-resolution", String(profile.objectShadowResolution || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-texture-max-side", String(profile.objectTextureMaxSide || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-object-texture-pixel-budget", String(profile.objectTexturePixelBudget || 0));
    setAttrValue(mount, "data-gosx-scene3d-quality-expensive-pass-cadence", String(profile.expensivePassCadence || 1));
    setAttrValue(mount, "data-gosx-scene3d-quality-postfx-suppressed", state.postFXSuppressed ? "true" : "false");
    sceneSyncStatusBindings(mount);
  }

  function scenePrimeAdaptiveQuality(state: any, viewport: any, mount: any, sceneState: any) {
    if (state && viewport && viewport.devicePixelRatio > 0) state.renderDevicePixelRatio = viewport.devicePixelRatio;
    if (state && state.mode === "ladder") {
      // Prime the STARTING rung's postEffects admitted-set before the first
      // render — without this, the scene would render with the author's
      // full postEffects list (whatever createSceneState built from props)
      // until the governor's first promote/demote transition, ignoring
      // QualityStartRung entirely.
      sceneApplyQualityLadderRung(sceneState, state);
    } else {
      sceneApplyAdaptivePostFX(sceneState, state);
      if (state && state.enabled) {
        state.currentMaxDevicePixelRatio = Math.max(state.minDevicePixelRatio, sceneNumber(state.activeProfile && state.activeProfile.dprCap, 1));
      }
    }
    applyScenePostFXState(mount, sceneState);
    applySceneAdaptiveQualityState(mount, state, 0, true);
  }

  function sceneApplyAdaptivePostFX(sceneState: any, adaptiveQuality: any) {
    if (!sceneState || !adaptiveQuality) {
      return false;
    }
    const source = sceneAdaptivePostFXSource(sceneState);
    if (Array.isArray(sceneState._deferredPostEffects) && sceneState._deferredPostEffects.length > 0) {
      sceneState.postEffects = [];
      return false;
    }
    if (adaptiveQuality.mode === "ladder") {
      return sceneApplyQualityLadderRung(sceneState, adaptiveQuality);
    }
    const suppress = adaptiveQuality.adaptivePostFX && adaptiveQuality.postFXSuppressed && source.length > 0;
    const limited = adaptiveQuality.postFXMobile || adaptiveQuality.activeTier !== "full";
    // Suppression keeps tone mapping and FXAA, so the sky does not clip to white and edges stay smooth. A denied TAA never enters history. See sceneAdaptivePostFXKept.
    const next = suppress ? sceneAdaptivePostFXKept(source) : limited ? source.filter(function(effect) { return !SCENE_REDUCED_TIER_SKIPS.test(effect.kind); }) : source;
    if (limited && !suppress && source.some(function(effect) { return effect.kind === "taa" || effect.kind === "smaa"; }) && !next.some(function(effect) { return effect.kind === "fxaa"; })) next.push({ kind: "fxaa" });
    const current = Array.isArray(sceneState.postEffects) ? sceneState.postEffects : [];
    if (current.length === next.length && current.every(function(effect: any, index: any) { return effect === next[index]; })) {
      return false;
    }
    sceneState.postEffects = next;
    return true;
  }

  function sceneAdaptiveP95(state: any) {
    const count = state.sampleWindow.length;
    if (count === 0) return 0;
    const scratch = state.sampleScratch;
    for (let i = 0; i < count; i++) scratch[i] = state.sampleWindow[i];
    for (let i = 1; i < count; i++) {
      const value = scratch[i];
      let j = i - 1;
      while (j >= 0 && scratch[j] > value) {
        scratch[j + 1] = scratch[j];
        j -= 1;
      }
      scratch[j + 1] = value;
    }
    return scratch[Math.max(0, Math.ceil(count * 0.95) - 1)];
  }

  function sceneAdaptiveRendererSample(renderer: any, nowMS: any, cpuDurationMS = 0, gpuBudget = false) {
    if (!renderer || typeof renderer.pollPerformanceSample !== "function") return null;
    let sample = null;
    try { sample = renderer.pollPerformanceSample(); } catch (e) { return null; }
    if (sample && typeof sample.then === "function") return null;
    if (typeof sample === "number") sample = { durationMS: sample, source: "renderer" };
    if (!sample || typeof sample !== "object") return null;
    const durationMS = sceneNumber(sample.durationMS != null ? sample.durationMS : (sample.frameMS != null ? sample.frameMS : sample.gpuMS), 0);
    if (!(durationMS > 0) || !Number.isFinite(durationMS)) return null;
    const cpuMS = Math.max(0, sceneNumber(cpuDurationMS, 0));
    const source = String(sample.source || sample.measurement || "renderer");
    const gpuOnly = gpuBudget === true && source.indexOf("gpu") === 0;
    return {
      // CPU and GPU work overlap. Govern by the slower stage, preserving the
      // renderer duration separately so a CPU-bound frame is never called GPU time.
      durationMS: gpuOnly ? durationMS : Math.max(durationMS, cpuMS),
      rendererDurationMS: durationMS,
      source: !gpuOnly && cpuMS > durationMS ? "cpu-work+" + source : source,
      atMS: sceneNumber(sample.atMS, nowMS),
      rafIntervalMS: 0,
      cpuDurationMS: cpuMS,
    };
  }

  function sceneAdaptiveRendererTimingStatus(renderer: any) {
    if (!renderer || typeof renderer.getPerformanceTimingStatus !== "function") return null;
    try {
      const status = renderer.getPerformanceTimingStatus();
      return status && typeof status === "object" ? status : null;
    } catch (e) {
      return null;
    }
  }

  // sceneMirrorIBLState publishes what the renderer did with Environment.IBL
  // (not what was asked) for page checks, every 30th frame: ibl-state is
  // not-requested, validating, loading, active, unsupported or failed; ibl-reason
  // names a failure; ibl-radiance-mips is the bound radiance level count.
  function sceneMirrorIBLState(mount: any, renderer: any) {
    if (!mount || !renderer || typeof renderer.iblStatus !== "function") return;
    mount.__gosxIBLMirrorFrame = ((mount.__gosxIBLMirrorFrame || 0) + 1) % 30;
    if (mount.__gosxIBLMirrorFrame !== 1) return;
    let ibl = null;
    try { ibl = renderer.iblStatus(); } catch (_iblStatusError) { return; }
    setAttrValue(mount, "data-gosx-scene3d-ibl-state", ibl && ibl.state ? String(ibl.state) : "not-requested");
    setAttrValue(mount, "data-gosx-scene3d-ibl-reason", ibl && ibl.reason ? String(ibl.reason) : "");
    setAttrValue(mount, "data-gosx-scene3d-ibl-radiance-mips", String(ibl && ibl.active ? (ibl.radianceMipLevels || 0) : 0));
  }

  function sceneUpdateAdaptiveQuality(state: any, mount: any, sceneState: any, viewport: any, frameStart: any, frameNowMS: any, renderer: any, onDemand?: boolean) {
    sceneMirrorIBLState(mount, renderer);
    if (state && viewport && viewport.devicePixelRatio > 0 && state.renderDevicePixelRatio !== viewport.devicePixelRatio) {
      state.renderDevicePixelRatio = viewport.devicePixelRatio;
      applySceneAdaptiveQualityState(mount, state, frameNowMS, true);
    }
    if (state && state.mode === "ladder") {
      return sceneUpdateQualityLadder(state, mount, sceneState, viewport, frameStart, frameNowMS, renderer, onDemand);
    }
    if (!state || !state.enabled) {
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
    if (sceneAdaptiveStallSample(state, isRAFMeasured, rafIntervalMS) || sceneAdaptiveScrollHeld(state, isRAFMeasured, sceneState, now)) { applySceneAdaptiveQualityState(mount, state, now, false); return false; }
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
    state.p95FrameMS = sceneAdaptiveP95(state); // every sample (GOSX-01): no 10-sample p95 lag

    const cpuMeasured = isRAFMeasured || sample.source.indexOf("cpu-work+") === 0;
    const target = sceneAdaptiveTarget(state, cpuMeasured);
    const missesBudget = state.ewmaFrameMS > target * 1.15 || state.p95FrameMS > target * 1.35;
    const severeMiss = sceneAdaptiveSevereMiss(state, frameMS, target);
    if (missesBudget) {
      state.badFrames += 1;
      state.goodFrames = 0;
    // rAF timing has a display-cadence floor, so it cannot show GPU headroom.
    // Match the ladder governor: recover after sustained clean cadence.
    } else if (isRAFMeasured ? sceneAdaptiveHealthyRAFCadence(state, target) : frameMS < target * (state.promoteThreshold || 0.72)) {
      state.goodFrames += 1;
      state.badFrames = 0;
    } else {
      state.badFrames = 0;
      state.goodFrames = 0;
    }
    state.severeFrames = severeMiss ? state.severeFrames + 1 : 0;

    let changed = false;
    const order = ["full", "balanced", "survival"];
    const activeIndex = Math.max(0, order.indexOf(state.activeTier));
    const requestedIndex = Math.max(0, order.indexOf(state.requestedTier));
    // Demotion (GOSX-01): sustained misses keep badFrames>=20 on the
    // sustained cooldown; severe misses bypass it on the 750 ms severe
    // clock, and an egregious miss drops two tiers at once. Promotion
    // keeps its 300-frame + cooldown hysteresis.
    const severeReady = state.severeFrames >= state.severeFramesNeeded && now >= sceneNumber(state.severeCooldownUntilMS, 0);
    const sustainedReady = state.badFrames >= state.badFramesNeeded && now >= state.cooldownUntilMS;
    if (severeReady || sustainedReady) {
      if (activeIndex < order.length - 1) {
        const steps = severeReady && frameMS >= 50 && state.ewmaFrameMS > target * 1.6 ? 2 : 1;
        const nextIndex = Math.min(order.length - 1, activeIndex + steps);
        changed = sceneAdaptiveSetTier(state, order[nextIndex], severeReady ? "severe" : "sustained", now);
      } else if (state.adaptivePostFX && !state.postFXSuppressed && sceneAdaptivePostFXSheds(sceneState, renderer)) {
        state.postFXSuppressed = true;
        state.badFrames = 0;
        state.goodFrames = 0;
        state.severeFrames = 0;
        state.promotionBackoff = 1;
        state.qualityRevision += 1;
        state.transitionReason = "postfx";
        state.cooldownUntilMS = now + sceneAdaptiveTransitionCooldownMS(state, severeReady ? "severe" : "sustained");
        state.severeCooldownUntilMS = now + state.severeCooldownMS;
        changed = true;
      }
    } else if (now >= state.cooldownUntilMS && state.validSamples >= sceneAdaptivePromotionFrames(state, state.tierPromoteFrames) && state.goodFrames >= sceneAdaptivePromotionFrames(state, state.tierPromoteFrames)) {
      if (state.postFXSuppressed) {
        state.postFXSuppressed = false;
        state.badFrames = 0;
        state.goodFrames = 0;
        state.severeFrames = 0;
        state.promotionBackoff = 1;
        state.qualityRevision += 1;
        state.transitionReason = "postfx-restore";
        state.cooldownUntilMS = now + state.cooldownMS;
        state.severeCooldownUntilMS = now + state.severeCooldownMS;
        changed = true;
      } else if (activeIndex > requestedIndex) {
        changed = sceneAdaptiveSetTier(state, order[activeIndex - 1], "recovered", now);
      }
    }
    if (!changed && activeIndex <= requestedIndex && state.goodFrames >= state.tierPromoteFrames) state.promotionBackoff = 1;
    if (changed) {
      sceneApplyAdaptivePostFX(sceneState, state);
      applyScenePostFXState(mount, sceneState);
      applySceneAdaptiveQualityState(mount, state, now, true);
      gosxSceneEmit("warn", "adaptive-quality-transition", {
        reason: state.transitionReason,
        requestedTier: state.requestedTier,
        activeTier: state.activeTier,
        frameMS,
        ewmaFrameMS: state.ewmaFrameMS,
        p95FrameMS: state.p95FrameMS,
        targetFrameMS: state.targetFrameMS,
        dprCap: state.currentMaxDevicePixelRatio,
        postFXSuppressed: state.postFXSuppressed,
      });
      return true;
    }
    applySceneAdaptiveQualityState(mount, state, now, false);
    return false;
  }
