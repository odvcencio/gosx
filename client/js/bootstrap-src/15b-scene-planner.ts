  // Scene planner — backend-agnostic preparation of render bundles into pass
  // buckets, cache keys, and shared upload-cache helpers.

  var scenePlannerTelemetryState = {
    plans: 0,
    cacheHits: 0,
    rebuilds: 0,
    fullVertexHashScans: 0,
    retainedHashFastPaths: 0,
    cssRecordHashes: 0,
    plannerCPUms: 0,
    lastPlannerCPUms: 0,
  };
  // The planner's live counters, for tests and tools: plans, cache hits, rebuilds,
  // full vertex hashes and records hashed key by key.
  (window.__gosx_scene3d_counters = window.__gosx_scene3d_counters || {}).planner = scenePlannerTelemetryState;

  function scenePlannerNow() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function scenePlannerTelemetrySnapshot(fullVertexHashScansBefore) {
    // The renderer publishes fullVertexHashScans on its own mount. Preserve
    // the page-wide diagnostic total under an explicit name, while the
    // historical field reports only work performed by this prepare call so
    // one Scene3D mount cannot inherit another mount's hash scans.
    return {
      plans: scenePlannerTelemetryState.plans,
      cacheHits: scenePlannerTelemetryState.cacheHits,
      rebuilds: scenePlannerTelemetryState.rebuilds,
      fullVertexHashScans: Math.max(
        0,
        scenePlannerTelemetryState.fullVertexHashScans -
          sceneNumber(fullVertexHashScansBefore, scenePlannerTelemetryState.fullVertexHashScans),
      ),
      fullVertexHashScansTotal: scenePlannerTelemetryState.fullVertexHashScans,
      retainedHashFastPaths: scenePlannerTelemetryState.retainedHashFastPaths,
      cssRecordHashes: scenePlannerTelemetryState.cssRecordHashes,
      plannerCPUms: scenePlannerTelemetryState.plannerCPUms,
      lastPlannerCPUms: scenePlannerTelemetryState.lastPlannerCPUms,
    };
  }

  function sceneCSSDebugLog() {
    if (typeof window === "undefined" || window.__gosx_scene3d_css_debug !== true) {
      return;
    }
    if (typeof console !== "undefined" && typeof console.debug === "function") {
      console.debug.apply(console, arguments);
    }
  }

  // A producer reusing a fixed array of static draw records can stamp it with
  // a positive revision. It must advance the revision before editing any mesh
  // fields, including matrices, visibility, bounds, or vertex storage. Keep the
  // normal content hashes so a stamp never changes deterministic plan output.
  function sceneStaticMeshCache(source, previous) {
    const revision = source.staticMeshRevision;
    if (!Number.isSafeInteger(revision) || revision <= 0) return null;
    const rows = source.meshObjects;
    if (!Array.isArray(rows) || !rows.length) return null;
    if (previous && previous.revision === revision && previous.rows === rows &&
        previous.count === rows.length) return previous;
    for (const row of rows) if (!sceneStaticMeshRow(row)) return null;
    return { revision, rows, count: rows.length, cssSeed: -1, planSeed: -1 };
  }

  function prepareScene(ir, camera, viewport, lastPrepared, cssContext) {
    const plannerStartedAt = scenePlannerNow();
    const fullVertexHashScansBefore = scenePlannerTelemetryState.fullVertexHashScans;
    scenePlannerTelemetryState.plans += 1;
    const initialSource = ir && typeof ir === "object" ? ir : {};
    const css = sceneCSSResolverContext(cssContext);
    css.nowMs = typeof cssContext === "object" && cssContext && cssContext.nowMs ? cssContext.nowMs : Date.now();
    const meshCache = sceneStaticMeshCache(initialSource, lastPrepared && lastPrepared.staticMeshes);
    const cssInputSignature = sceneCSSInputSignature(initialSource, meshCache);
    const cssCache = lastPrepared && lastPrepared.cssCache;
    // Pass previous cache so var transitions can interpolate from old values
    css.prevCache = cssCache || null;
    const hasActiveVarTransitions = cssCache && Array.isArray(cssCache.varTransitions) && cssCache.varTransitions.length > 0;
    const cssResolved = cssCache
      && cssCache.inputSignature === cssInputSignature
      && cssCache.revision === css.revision
      && cssCache.transitionFrame === css.transitionFrame
      && !hasActiveVarTransitions
        ? sceneCSSApplyCachedResolution(initialSource, cssCache)
        : sceneResolveCSSBundleWithContext(initialSource, css, cssInputSignature);
    const source = cssResolved.ir;
    const resolvedCamera = camera || source.camera || {};
    const staticMeshes = !cssResolved.dynamic && source.meshObjects === initialSource.meshObjects ? meshCache : null;
    const signature = scenePreparedSignature(source, resolvedCamera, viewport, staticMeshes);
    if (lastPrepared && lastPrepared.signature === signature) {
      scenePlannerTelemetryState.cacheHits += 1;
      lastPrepared.ir = source;
      // Equal render content can arrive in fresh per-frame mesh objects. The
      // renderer keys crowd/rigid batches by those identities, so cached pass
      // buckets must follow this bundle even when their ordering is unchanged.
      if (!staticMeshes || staticMeshes !== lastPrepared.staticMeshes) {
        lastPrepared.pbrPasses = refreshScenePBRPasses(source, lastPrepared.pbrPasses);
      }
      lastPrepared.staticMeshes = staticMeshes;
      lastPrepared.camera = resolvedCamera;
      lastPrepared.viewport = viewport;
      lastPrepared.resolvedEnv = source.environment || {};
      lastPrepared.cssDynamic = Boolean(cssResolved.dynamic);
      lastPrepared.cssCache = cssResolved.cache;
      const elapsed = Math.max(0, scenePlannerNow() - plannerStartedAt);
      scenePlannerTelemetryState.lastPlannerCPUms = elapsed;
      scenePlannerTelemetryState.plannerCPUms += elapsed;
      lastPrepared.telemetry = scenePlannerTelemetrySnapshot(fullVertexHashScansBefore);
      source.plannerTelemetry = lastPrepared.telemetry;
      return lastPrepared;
    }

    const worldDrawScratch = lastPrepared && lastPrepared.worldDrawScratch
      ? lastPrepared.worldDrawScratch
      : createSceneWorldDrawScratch();
    const worldDrawPlan = buildSceneWorldDrawPlan(source, worldDrawScratch);
    const pbrPasses = prepareScenePBRPasses(source);
    const prepared = {
      ir: source,
      camera: resolvedCamera,
      viewport,
      signature,
      staticMeshes,
      passes: scenePreparedPassList(worldDrawPlan, pbrPasses),
      pbrPasses,
      worldDrawPlan,
      worldDrawScratch,
      caches: lastPrepared && lastPrepared.caches ? lastPrepared.caches : new Map(),
      shadowPassHash: scenePlannerShadowHash(source),
      materialsHash: scenePlannerMaterialsHash(source),
      pipelineVariantHash: pbrPasses.pipelineVariantHash,
      resolvedEnv: source.environment || {},
      cssDynamic: Boolean(cssResolved.dynamic),
      cssCache: cssResolved.cache,
      rebuilds: lastPrepared ? lastPrepared.rebuilds + 1 : 1,
    };
    scenePlannerTelemetryState.rebuilds += 1;
    const elapsed = Math.max(0, scenePlannerNow() - plannerStartedAt);
    scenePlannerTelemetryState.lastPlannerCPUms = elapsed;
    scenePlannerTelemetryState.plannerCPUms += elapsed;
    prepared.telemetry = scenePlannerTelemetrySnapshot(fullVertexHashScansBefore);
    source.plannerTelemetry = prepared.telemetry;
    return prepared;
  }

  function sceneResolveCSSBundleWithContext(source, css, inputSignature) {
    sceneCSSDebugLog("[gosx:css-transition] FRESH RESOLVE revision=" + css.revision + " prevCache=" + Boolean(css.prevCache));
    const prevCache = css.prevCache || null;
    const prevResolved = prevCache && prevCache.resolvedVars ? prevCache.resolvedVars : null;
    const prevTransitions = prevCache && Array.isArray(prevCache.varTransitions) ? prevCache.varTransitions : [];
    const state = {
      source,
      out: source,
      dynamic: false,
      patches: [],
      resolvedVars: {},
      varTransitions: [],
      prevResolved,
      prevTransitions,
      nowMs: css.nowMs || Date.now(),
      _cssMount: css.mount || null,
    };
    sceneCSSResolveExplicitVars(state, css);
    sceneCSSApplyComputedDefaults(state, css);
    // Advance any in-flight CSS var transitions
    sceneCSSAdvanceVarTransitions(state);
    const cache = {
      inputSignature,
      revision: css.revision,
      transitionFrame: css.transitionFrame,
      dynamic: state.dynamic || state.varTransitions.length > 0,
      patches: state.patches,
      resolvedVars: state.resolvedVars,
      varTransitions: state.varTransitions,
    };
    return {
      ir: state.out,
      dynamic: state.dynamic || state.varTransitions.length > 0,
      cache,
    };
  }

  // sceneCSSVarTransitionKey builds a stable cache key for a resolved var.
  function sceneCSSVarTransitionKey(kind, collectionKey, index, key) {
    if (kind === "topObject") {
      return collectionKey + ":" + key;
    }
    return collectionKey + ":" + index + ":" + key;
  }

  // sceneCSSRecordTransitionTiming extracts the update transition config from
  // a material, environment, or points record. Falls back to any material
  // with a transition config as a scene-wide default.
  function sceneCSSRecordTransitionTiming(state, kind, collectionKey, index) {
    var record = null;
    if (kind === "topObject") {
      var bundle = state.out || state.source || {};
      record = bundle[collectionKey];
    } else {
      var collection = sceneCSSCurrentCollection(state, collectionKey);
      record = Array.isArray(collection) ? collection[index] : null;
    }
    if (record && sceneIsPlainObject(record.transition)) {
      // Record has its own transition config.
    } else {
      // Fall back to scene-wide default from any material with a transition.
      var fallback = sceneCSSDefaultTransitionTiming(state);
      if (fallback) {
        record = { transition: { update: fallback } };
      } else {
        return null;
      }
    }
    var update = record.transition.update || record.transition;
    var duration = sceneCSSParseDuration(update.duration);
    if (duration <= 0) {
      return null;
    }
    return {
      duration: duration,
      easing: typeof update.easing === "string" ? update.easing : "ease-in-out",
    };
  }

  // sceneCSSDefaultTransitionTiming returns the transition timing stashed
  // on the mount element by the scene mount init. The mount extracts this
  // from the original props (materials/environment) before they get merged
  // into the render bundle.
  function sceneCSSDefaultTransitionTiming(state) {
    if (state._defaultTransitionTiming !== undefined) {
      return state._defaultTransitionTiming;
    }
    // Read from the mount element where scene init stashed it
    var mount = state._cssMount;
    var timing = mount && mount.__gosxScene3DCSSVarTransition;
    if (timing && typeof timing.duration === "number" && timing.duration > 0) {
      state._defaultTransitionTiming = timing;
      return timing;
    }
    state._defaultTransitionTiming = null;
    return null;
  }

  // sceneCSSParseDuration parses a duration value — accepts milliseconds
  // (number) or CSS-style strings ("4s", "400ms", "2.5s").
  function sceneCSSParseDuration(value) {
    if (typeof value === "number") {
      return value;
    }
    if (typeof value !== "string") {
      return 0;
    }
    var text = value.trim().toLowerCase();
    if (text.endsWith("ms")) {
      return parseFloat(text) || 0;
    }
    if (text.endsWith("s")) {
      return (parseFloat(text) || 0) * 1000;
    }
    return parseFloat(text) || 0;
  }

  // sceneCSSMaybeTransitionValue checks if a var value should transition.
  // Returns true if a transition was created (caller should skip the slam).
  function sceneCSSMaybeTransitionValue(state, kind, collectionKey, index, key, newValue) {
    var cacheKey = sceneCSSVarTransitionKey(kind, collectionKey, index, key);
    // Record the resolved value for next pass
    state.resolvedVars[cacheKey] = newValue;
    // Check if there's a previous value to transition from
    if (!state.prevResolved || !Object.prototype.hasOwnProperty.call(state.prevResolved, cacheKey)) {
      sceneCSSDebugLog("[gosx:css-transition] no prev for", cacheKey, "value=", newValue);
      return false;
    }
    var oldValue = state.prevResolved[cacheKey];
    if (sceneCSSSameValue(oldValue, newValue)) {
      return false;
    }
    // Check if this record has a transition config
    var timing = sceneCSSRecordTransitionTiming(state, kind, collectionKey, index);
    if (!timing) {
      sceneCSSDebugLog("[gosx:css-transition] no timing for", cacheKey, "old=", oldValue, "new=", newValue);
      return false;
    }
    sceneCSSDebugLog("[gosx:css-transition] CREATING transition", cacheKey, oldValue, "->", newValue, "duration=", timing.duration);
    // Cancel any existing transition for this key
    for (var i = state.varTransitions.length - 1; i >= 0; i--) {
      if (state.varTransitions[i].cacheKey === cacheKey) {
        state.varTransitions.splice(i, 1);
      }
    }
    // Also cancel carried-over transitions for this key
    for (var j = state.prevTransitions.length - 1; j >= 0; j--) {
      if (state.prevTransitions[j].cacheKey === cacheKey) {
        // Use current interpolated value as the new "from"
        var active = state.prevTransitions[j];
        var elapsed = Math.max(0, state.nowMs - active.startTime);
        var t = Math.min(1, elapsed / Math.max(1, active.duration));
        oldValue = sceneTransitionLeafValue(active.from, active.to, sceneTransitionEase(active.easing, t), key);
        state.prevTransitions.splice(j, 1);
      }
    }
    // Create the transition
    state.varTransitions.push({
      cacheKey: cacheKey,
      kind: kind,
      collectionKey: collectionKey,
      index: index,
      key: key,
      from: sceneCloneData(oldValue),
      to: sceneCloneData(newValue),
      startTime: state.nowMs,
      duration: timing.duration,
      easing: timing.easing,
    });
    // Apply the old value for now — the transition will animate toward new
    return true;
  }

  // sceneCSSAdvanceVarTransitions processes all active var transitions,
  // applying interpolated values to the current bundle.
  function sceneCSSAdvanceVarTransitions(state) {
    // Carry over active transitions from the previous pass
    var carried = state.prevTransitions;
    var all = carried.concat(state.varTransitions);
    var active = [];
    for (var i = 0; i < all.length; i++) {
      var transition = all[i];
      var elapsed = Math.max(0, state.nowMs - transition.startTime);
      var rawT = Math.min(1, elapsed / Math.max(1, transition.duration));
      var eased = sceneTransitionEase(transition.easing, rawT);
      var value = sceneTransitionLeafValue(transition.from, transition.to, eased, transition.key);
      // Apply the interpolated value
      if (transition.kind === "topObject") {
        sceneCSSSetTopObjectKey(state, transition.collectionKey, transition.key, value);
      } else if (transition.kind === "nested") {
        sceneCSSSetNestedKey(state, transition.collectionKey, transition.index, transition.childKey || "", transition.key, value);
      } else {
        sceneCSSSetRecordKey(state, transition.collectionKey, transition.index, transition.key, value);
      }
      if (rawT < 1) {
        active.push(transition);
      }
      // Update resolved cache with the target so next diff is correct
      state.resolvedVars[transition.cacheKey] = transition.to;
    }
    state.varTransitions = active;
    if (active.length > 0) {
      state.dynamic = true;
    }
  }

  function sceneCSSResolverContext(input) {
    const context = input && typeof input === "object" ? input : {};
    const mount = context.mount && typeof context.mount === "object" ? context.mount : null;
    const sentinels = context.sentinels || (mount && mount.__gosxScene3DSentinels) || null;
    const win = typeof window !== "undefined" ? window : null;
    const revision = sceneCSSContextRevision(context, mount);
    const animationUntil = sceneCSSContextAnimationUntil(context, mount);
    const now = typeof Date !== "undefined" && typeof Date.now === "function" ? Date.now() : 0;
    return {
      mount,
      sentinels,
      styles: typeof Map === "function" ? new Map() : null,
      properties: typeof Map === "function" ? new Map() : null,
      hasComputedStyle: Boolean(win && typeof win.getComputedStyle === "function"),
      revision,
      transitionFrame: animationUntil > now ? Math.floor(now / 16) : 0,
    };
  }

  function sceneCSSContextRevision(context, mount) {
    const raw = context.revision != null
      ? context.revision
      : context.cssRevision != null
        ? context.cssRevision
        : mount && mount.__gosxScene3DCSSRevision;
    const revision = Number(raw);
    return Number.isFinite(revision) ? revision : 0;
  }

  function sceneCSSContextAnimationUntil(context, mount) {
    const raw = context.animationUntil != null
      ? context.animationUntil
      : context.cssAnimationUntil != null
        ? context.cssAnimationUntil
        : mount && mount.__gosxScene3DCSSAnimationUntil;
    const until = Number(raw);
    return Number.isFinite(until) ? until : 0;
  }

  const sceneCSSMeshInputKeys = [
    "id", "kind", "material", "materialIndex", "depthCenter", "vertexOffset",
    "vertexCount", "color", "opacity", "roughness", "metalness", "ior", "alphaCutoff",
    "specularIntensity", "specularColor", "blendMode", "renderPass", "_blendModeDerived", "_renderPassDerived",
    "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "diffuseTransmission",
  ];
  const sceneCSSMaterialInputKeys = [
    "id", "name", "kind", "color", "opacity", "emissive", "roughness", "metalness", "ior",
    "specularIntensity", "specularColor", "alphaCutoff",
    "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "blendMode",
    "renderPass", "_blendModeDerived", "_renderPassDerived",
    "depthWrite", "style", "size", "attenuation", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "diffuseTransmission",
  ];
  const sceneCSSLightInputKeys = [
    "id", "kind", "color", "groundColor", "intensity", "x", "y", "z",
    "directionX", "directionY", "directionZ", "angle", "penumbra",
    "range", "decay", "shadowBias", "shadowSize",
  ];
  const sceneCSSObjectInputKeys = [
    "id", "kind", "material", "materialIndex", "color", "opacity", "emissive",
    "roughness", "metalness", "ior", "specularIntensity", "specularColor", "alphaCutoff", "lineWidth", "x", "y", "z", "rotationX",
    "rotationY", "rotationZ", "spinX", "spinY", "spinZ",
    "blendMode", "renderPass", "_blendModeDerived", "_renderPassDerived",
    "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "diffuseTransmission",
  ];
  const sceneCSSPointsInputKeys = [
    "id", "material", "materialIndex", "count", "color", "size", "opacity",
    "blendMode", "depthWrite", "x", "y", "z", "rotationX", "rotationY",
    "rotationZ", "spinX", "spinY", "spinZ",
  ];
  const sceneCSSInstancedInputKeys = [
    "id", "kind", "material", "materialIndex", "count", "color", "roughness",
    "metalness", "ior", "specularIntensity", "specularColor", "alphaCutoff", "width", "height", "depth", "radius",
    "blendMode", "renderPass", "_blendModeDerived", "_renderPassDerived",
    "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "diffuseTransmission",
  ];
  const sceneCSSLabelInputKeys = ["id", "color", "background", "borderColor", "offsetX", "offsetY", "opacity"];
  const sceneCSSSpriteInputKeys = ["id", "width", "height", "scale", "opacity", "offsetX", "offsetY"];
  const sceneCSSWaterInputKeys = [
    "id", "resolution", "surfaceResolution", "poolShape", "poolWidth", "poolHeight", "poolLength",
    "cornerRadius", "waveSpeed", "damping", "normalScale", "seedDrops",
    "dropRadius", "dropStrength", "dropEventID", "dropX", "dropZ",
    "dropEventRadius", "dropEventStrength", "tileTexture", "cubeMap", "shallowColor", "deepColor",
    "aboveWaterColorR", "aboveWaterColorG", "aboveWaterColorB", "caustics",
    "reflection", "refraction", "followCamera", "activeObject",
    "objectKind", "objectX", "objectY", "objectZ", "objectRadius",
    "objectHalfSizeX", "objectHalfSizeY", "objectHalfSizeZ",
    "objectPreviousX", "objectPreviousY", "objectPreviousZ",
    "objectDriftX", "objectDriftY", "objectDriftZ",
    "objectBobAmplitude", "objectBobSpeed", "objectDisplacementScale",
    "computeBackend", "materialBackend",
  ];
  const sceneCSSPostEffectInputKeys = [
    "kind", "threshold", "intensity", "radius", "scale", "bias", "saturation", "contrast", "exposure",
  ];

  function sceneCSSInputSignature(bundle, meshCache = null) {
    let hash = 2166136261 >>> 0;
    hash = scenePlannerHashString(hash, "css");
    hash = scenePlannerHashAny(hash, bundle && bundle.environment, 0);
    hash = sceneCSSHashCollection(hash, bundle && bundle.materials, sceneCSSMaterialInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.lights, sceneCSSLightInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.objects, sceneCSSObjectInputKeys);
    if (meshCache && meshCache.cssSeed === hash) hash = meshCache.cssHash;
    else {
      if (meshCache) meshCache.cssSeed = hash;
      hash = sceneCSSHashCollection(hash, bundle && bundle.meshObjects, sceneCSSMeshInputKeys);
      if (meshCache) meshCache.cssHash = hash;
    }
    hash = sceneCSSHashCollection(hash, bundle && bundle.points, sceneCSSPointsInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.instancedMeshes, sceneCSSInstancedInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.labels, sceneCSSLabelInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.sprites, sceneCSSSpriteInputKeys);
    hash = sceneCSSHashComputeParticles(hash, bundle && bundle.computeParticles);
    hash = sceneCSSHashCollection(hash, bundle && bundle.waterSystems, sceneCSSWaterInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.postEffects, sceneCSSPostEffectInputKeys);
    hash = sceneCSSHashCollection(hash, bundle && bundle.postFX, sceneCSSPostEffectInputKeys);
    return String(hash);
  }

  // Hash each row independently. A change to an earlier row must affect
  // the collection signature without invalidating the rest of the cache.
  // Compare values because each frame can supply new wrappers.
  const sceneCSSSlots = new Map([
    [sceneCSSMaterialInputKeys, []], [sceneCSSInstancedInputKeys, []], [sceneCSSMeshInputKeys, []],
  ]);

  function sceneCSSSlotMatches(record, keys, values) {
    if (keys === sceneCSSMaterialInputKeys) {
      return Object.is(record.id, values[0]) &&
        Object.is(record.name, values[1]) &&
        Object.is(record.kind, values[2]) &&
        Object.is(record.color, values[3]) &&
        Object.is(record.opacity, values[4]) &&
        Object.is(record.emissive, values[5]) &&
        Object.is(record.roughness, values[6]) &&
        Object.is(record.metalness, values[7]) &&
        Object.is(record.ior, values[8]) &&
        Object.is(record.specularIntensity, values[9]) &&
        sceneCSSColorMatches(record.specularColor, values[10]) &&
        Object.is(record.alphaCutoff, values[11]) &&
        Object.is(record.normalMap, values[12]) &&
        Object.is(record.roughnessMap, values[13]) &&
        Object.is(record.metalnessMap, values[14]) &&
        Object.is(record.emissiveMap, values[15]) &&
        Object.is(record.blendMode, values[16]) &&
        Object.is(record.renderPass, values[17]) &&
        Object.is(record._blendModeDerived, values[18]) &&
        Object.is(record._renderPassDerived, values[19]) &&
        Object.is(record.depthWrite, values[20]) &&
        Object.is(record.style, values[21]) &&
        Object.is(record.size, values[22]) &&
        Object.is(record.attenuation, values[23]) &&
        Object.is(record.ormMap, values[24]) &&
        Object.is(record.heightMap, values[25]) &&
        Object.is(record.parallaxScale, values[26]) &&
        Object.is(record.neuralBRDF, values[27]) &&
        Object.is(record.diffuseTransmission, values[28]);
    }
    if (keys === sceneCSSInstancedInputKeys) {
      return Object.is(record.id, values[0]) &&
        Object.is(record.kind, values[1]) &&
        Object.is(record.material, values[2]) &&
        Object.is(record.materialIndex, values[3]) &&
        Object.is(record.count, values[4]) &&
        Object.is(record.color, values[5]) &&
        Object.is(record.roughness, values[6]) &&
        Object.is(record.metalness, values[7]) &&
        Object.is(record.ior, values[8]) &&
        Object.is(record.specularIntensity, values[9]) &&
        sceneCSSColorMatches(record.specularColor, values[10]) &&
        Object.is(record.alphaCutoff, values[11]) &&
        Object.is(record.width, values[12]) &&
        Object.is(record.height, values[13]) &&
        Object.is(record.depth, values[14]) &&
        Object.is(record.radius, values[15]) &&
        Object.is(record.blendMode, values[16]) &&
        Object.is(record.renderPass, values[17]) &&
        Object.is(record._blendModeDerived, values[18]) &&
        Object.is(record._renderPassDerived, values[19]) &&
        Object.is(record.ormMap, values[20]) &&
        Object.is(record.heightMap, values[21]) &&
        Object.is(record.parallaxScale, values[22]) &&
        Object.is(record.neuralBRDF, values[23]) &&
        Object.is(record.diffuseTransmission, values[24]);
    }
    if (keys === sceneCSSMeshInputKeys) {
      return Object.is(record.id, values[0]) &&
        Object.is(record.kind, values[1]) &&
        Object.is(record.material, values[2]) &&
        Object.is(record.materialIndex, values[3]) &&
        Object.is(record.depthCenter, values[4]) &&
        Object.is(record.vertexOffset, values[5]) &&
        Object.is(record.vertexCount, values[6]) &&
        Object.is(record.color, values[7]) &&
        Object.is(record.opacity, values[8]) &&
        Object.is(record.roughness, values[9]) &&
        Object.is(record.metalness, values[10]) &&
        Object.is(record.ior, values[11]) &&
        Object.is(record.alphaCutoff, values[12]) &&
        Object.is(record.specularIntensity, values[13]) &&
        sceneCSSColorMatches(record.specularColor, values[14]) &&
        Object.is(record.blendMode, values[15]) &&
        Object.is(record.renderPass, values[16]) &&
        Object.is(record._blendModeDerived, values[17]) &&
        Object.is(record._renderPassDerived, values[18]) &&
        Object.is(record.ormMap, values[19]) &&
        Object.is(record.heightMap, values[20]) &&
        Object.is(record.parallaxScale, values[21]) &&
        Object.is(record.neuralBRDF, values[22]) &&
        Object.is(record.diffuseTransmission, values[23]);
    }

    return false;
  }

  function sceneCSSColorMatches(value, previous) {
    return Object.is(value, previous) || (Array.isArray(previous) && Array.isArray(value) &&
      value.length === 3 && Object.is(value[0], previous[0]) &&
      Object.is(value[1], previous[1]) && Object.is(value[2], previous[2]));
  }

  function sceneCSSMixRow(hash, row) {
    return Math.imul(hash ^ row, 16777619) >>> 0;
  }

  function sceneCSSHashSlot(hash, record, keys, slots, index) {
    // Dense projects often have thousands of unique materials. Keep a
    // bounded working set and use the same row hash for the overflow.
    if (!record || typeof record !== "object") return sceneCSSHashRecordKeys(hash, record, keys);
    if (keys === sceneCSSMeshInputKeys) {
      const fingerprint = sceneRetainedMeshCSSInputFingerprint(record);
      if (fingerprint > 0) return sceneCSSMixRow(hash, scenePlannerHashNumber(2166136261, fingerprint));
    }
    if (index >= (keys === sceneCSSMaterialInputKeys ? 16384 : 512)) return sceneCSSHashRecordKeys(hash, record, keys);
    const slot = slots[index] ??= { values: [], result: undefined };
    const values = slot.values;
    if (slot.result !== undefined && sceneCSSSlotMatches(record, keys, values)) {
      return sceneCSSMixRow(hash, slot.result);
    }
    slot.result = undefined;
    return sceneCSSMixRow(hash, sceneCSSHashFields(2166136261, record, keys, slot));
  }

  // Save only bounded scalar values and a private copy of the RGB tuple.
  // Other nested objects need a fresh hash even when their identity is stable.
  function sceneCSSRememberInput(values, index, key, value) {
    if (value !== null && typeof value === "object") {
      if (key !== "specularColor" || !Array.isArray(value) || value.length !== 3 ||
          typeof value[0] !== "number" || typeof value[1] !== "number" || typeof value[2] !== "number") {
        return false;
      }
      const color = Array.isArray(values[index]) ? values[index] : (values[index] = []);
      color[0] = value[0];
      color[1] = value[1];
      color[2] = value[2];
    } else {
      if (typeof value === "function" || (typeof value === "string" && value.length > 1024)) return false;
      values[index] = value;
    }
    return true;
  }

  function sceneCSSHashCollection(hash, collection, keys) {
    if (!Array.isArray(collection)) {
      return scenePlannerHashNumber(hash, 0);
    }
    hash = scenePlannerHashNumber(hash, collection.length);
    const slots = sceneCSSSlots.get(keys);
    if (slots && slots.length > 512 && slots.length > collection.length * 2) slots.length = Math.max(collection.length, 512);
    for (let index = 0; index < collection.length; index += 1) {
      hash = slots
        ? sceneCSSHashSlot(hash, collection[index], keys, slots, index)
        : sceneCSSHashRecordKeys(hash, collection[index], keys);
    }
    return hash;
  }

  function scenePlannerAlphaCutoffRawText(value) {
    // Type-aware raw scalar text for CSS input hashing of alphaCutoff:
    // undefined (absence / inheritance), explicit null (disabled) and 0
    // must stay distinct, and numbers keep full precision (no *1000
    // quantization, which would collapse close cutoffs).
    if (value === undefined) {
      return "undefined";
    }
    if (value === null) {
      return "null";
    }
    if (typeof value === "number") {
      return String(value);
    }
    if (typeof value === "string") {
      return "s:" + value;
    }
    return String(value);
  }

  function scenePlannerAlphaCutoffText(value) {
    // Exact text for the already-normalized cutoff: omitted and explicit
    // null both normalize to the disabled state, while any valid number
    // serializes at full precision so .3 and .3000001 stay distinct.
    if (value === null || value === undefined) {
      return "null";
    }
    return String(value);
  }
  // Numeric poses and draw ranges are consumed by the render planner, not
  // CSS resolution. Keep authored var(...) strings in this signature so a
  // binding being added, replaced or removed still invalidates its patches.
  const sceneCSSPoseInputKeys = new Set([
    "x", "y", "z", "rotationX", "rotationY", "rotationZ", "spinX", "spinY", "spinZ",
    "depthCenter", "vertexOffset", "vertexCount",
  ]);

  // These fixed schemas account for most of the field names hashed on
  // every frame. Mix one tag per present field instead of walking each
  // name again. Values (including mutable inputs) still use the live record.
  const sceneCSSFieldHashes = new Map(
    [sceneCSSInstancedInputKeys, sceneCSSMaterialInputKeys, sceneCSSMeshInputKeys].map(
      keys => [keys, keys.map(key => scenePlannerHashString(2166136261, key))]
    )
  );

  function sceneCSSHashRecordKeys(hash, record, keys) {
    return sceneCSSSlots.has(keys)
      ? sceneCSSMixRow(hash, sceneCSSHashFields(2166136261, record, keys))
      : sceneCSSHashFields(hash, record, keys);
  }

  function sceneCSSHashFields(hash, record, keys, slot) {
    if (!record || typeof record !== "object") {
      return scenePlannerHashString(hash, "null");
    }
    if (!slot && keys === sceneCSSMeshInputKeys) {
      const fingerprint = sceneRetainedMeshCSSInputFingerprint(record);
      if (fingerprint > 0) return scenePlannerHashNumber(hash, fingerprint);
    }
    scenePlannerTelemetryState.cssRecordHashes += 1;
    let values = slot && slot.values;
    const fields = sceneCSSFieldHashes.get(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const value = record[key];
      if (values && !sceneCSSRememberInput(values, index, key, value)) values = null;
      // Absent properties have no CSS input to invalidate. Most retained
      // mesh records only supply a few fields in this shared schema.
      if (value === undefined) continue;
      if (typeof value === "number" && sceneCSSPoseInputKeys.has(key)) continue;
      hash = fields ? Math.imul(hash ^ fields[index], 16777619) >>> 0 : scenePlannerHashString(hash, key);
      if (key === "specularIntensity" || key === "specularColor") {
        // Full-precision factor hashing: the shared *1000 number
        // quantization would collapse close specular factors, so these
        // fields hash their exact normalized serialization instead. This
        // keeps CSS-resolved rewrites invalidating across materials,
        // objects, meshObjects and instancedMeshes without changing hash
        // semantics for any other field.
        hash = scenePlannerHashString(hash, scenePlannerSpecularFactorText(value));
        continue;
      }
      if (key === "alphaCutoff") {
        // Full-precision, type-aware hashing for the alpha cutoff only:
        // absence, explicit null and 0 are distinct CSS inputs, and close
        // numeric values must not collapse. No other field's hashing
        // changes.
        hash = scenePlannerHashString(hash, scenePlannerAlphaCutoffRawText(value));
        continue;
      }
      hash = scenePlannerHashAny(hash, value, 0);
    }
    if (values) slot.result = hash;
    return hash;
  }

  function sceneCSSHashComputeParticles(hash, collection) {
    if (!Array.isArray(collection)) {
      return scenePlannerHashNumber(hash, 0);
    }
    hash = scenePlannerHashNumber(hash, collection.length);
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index] || {};
      hash = sceneCSSHashRecordKeys(hash, record, ["id", "kind", "count"]);
      hash = sceneCSSHashRecordKeys(hash, record.emitter, [
        "x", "y", "z", "rotationX", "rotationY", "rotationZ", "spinX", "spinY",
        "spinZ", "radius", "rate", "lifetime", "arms", "wind", "scatter",
      ]);
      hash = sceneCSSHashRecordKeys(hash, record.material, [
        "color", "colorEnd", "size", "sizeEnd", "opacity", "opacityEnd",
      ]);
    }
    return hash;
  }

  function sceneCSSApplyCachedResolution(source, cache) {
    const patches = cache && Array.isArray(cache.patches) ? cache.patches : [];
    if (!patches.length) {
      return {
        ir: source,
        dynamic: Boolean(cache && cache.dynamic),
        cache,
      };
    }
    const state = {
      source,
      out: source,
      dynamic: Boolean(cache.dynamic),
    };
    const recordGroups = typeof Map === "function" ? new Map() : null;
    for (let index = 0; index < patches.length; index += 1) {
      const patch = patches[index];
      if (patch && patch.kind === "record" && recordGroups) {
        const key = String(patch.collectionKey) + ":" + String(patch.index);
        if (!recordGroups.has(key)) {
          recordGroups.set(key, []);
        }
        recordGroups.get(key).push(patch);
      } else {
        sceneCSSApplyPatch(state, patch);
      }
    }
    if (recordGroups) {
      recordGroups.forEach(function(group) {
        sceneCSSApplyRecordPatchGroup(state, group, cache);
      });
    }
    return {
      ir: state.out,
      dynamic: Boolean(cache.dynamic),
      cache,
    };
  }

  function sceneCSSApplyRecordPatchGroup(state, patches, cache) {
    if (!Array.isArray(patches) || patches.length === 0) {
      return;
    }
    const first = patches[0];
    const collectionKey = first.collectionKey;
    const index = first.index;
    const sourceList = Array.isArray(state.source[collectionKey]) ? state.source[collectionKey] : [];
    const sourceRecord = sourceList[index];
    if (!sceneIsPlainObject(sourceRecord)) {
      for (let patchIndex = 0; patchIndex < patches.length; patchIndex += 1) {
        sceneCSSApplyPatch(state, patches[patchIndex]);
      }
      return;
    }
    // Routing provenance (derived vs authored) participates in the patch
    // cache signature so a cached resolution can never restore a stale
    // route onto a record whose authoredness changed.
    const signature = sceneCSSRecordPatchSignature(patches) +
      "|routing:" + String(sourceRecord._blendModeDerived === true) +
      String(sourceRecord._renderPassDerived === true);
    const existingCache = sourceRecord._sceneCSSPatchCache;
    if (
      existingCache &&
      existingCache.inputSignature === cache.inputSignature &&
      existingCache.revision === cache.revision &&
      existingCache.transitionFrame === cache.transitionFrame &&
      existingCache.signature === signature &&
      existingCache.value
    ) {
      const list = sceneCSSMutableArray(state, collectionKey);
      list[index] = existingCache.value;
      return;
    }
    const list = sceneCSSMutableArray(state, collectionKey);
    const next = Object.assign({}, sourceRecord);
    for (let patchIndex = 0; patchIndex < patches.length; patchIndex += 1) {
      const patch = patches[patchIndex];
      next[patch.key] = sceneCSSClonePatchValue(patch.value);
    }
    list[index] = next;
    sourceRecord._sceneCSSPatchCache = {
      inputSignature: cache.inputSignature,
      revision: cache.revision,
      transitionFrame: cache.transitionFrame,
      signature,
      value: next,
    };
  }

  function sceneCSSRecordPatchSignature(patches) {
    let signature = "";
    for (let index = 0; index < patches.length; index += 1) {
      const patch = patches[index];
      signature += String(patch.key) + "=" + String(patch.value) + ";";
    }
    return signature;
  }

  function sceneCSSApplyPatch(state, patch) {
    if (!patch || typeof patch !== "object") {
      return;
    }
    const value = sceneCSSClonePatchValue(patch.value);
    switch (patch.kind) {
      case "topObject":
        sceneCSSSetTopObjectKey(state, patch.objectKey, patch.key, value);
        break;
      case "topValue":
        sceneCSSSetTopValue(state, patch.key, value);
        break;
      case "record":
        sceneCSSSetRecordKey(state, patch.collectionKey, patch.index, patch.key, value);
        break;
      case "nested":
        sceneCSSSetNestedKey(state, patch.collectionKey, patch.index, patch.childKey, patch.key, value);
        break;
      default:
        break;
    }
  }

  function sceneCSSClonePatchValue(value) {
    if (Array.isArray(value)) {
      return value.map(sceneCSSClonePatchValue);
    }
    if (sceneIsPlainObject(value)) {
      return Object.assign({}, value);
    }
    return value;
  }

  function sceneCSSResolveExplicitVars(state, css) {
    sceneCSSResolveTopObjectKeys(state, css, "environment", [
      "ambientColor", "ambientIntensity", "skyColor", "skyIntensity",
      "groundColor", "groundIntensity", "exposure", "fogColor", "fogDensity",
    ], css.mount);
    sceneCSSResolveCollectionKeys(state, css, "materials", [
      "color", "opacity", "emissive", "roughness", "metalness", "ior",
      "specularIntensity", "specularColor",
      "alphaCutoff",
      "clearcoat", "sheen", "transmission", "diffuseTransmission", "iridescence", "anisotropy",
      "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "ormMap", "heightMap",
    ], null);
    sceneCSSResolveCollectionKeys(state, css, "lights", [
      "color", "groundColor", "intensity", "x", "y", "z",
      "directionX", "directionY", "directionZ", "angle", "penumbra",
      "range", "decay", "width", "height", "shadowBias", "shadowSize",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "objects", [
      "color", "opacity", "emissive", "roughness", "metalness", "ior",
      "specularIntensity", "specularColor",
      "alphaCutoff",
      "clearcoat", "sheen", "transmission", "diffuseTransmission", "iridescence", "anisotropy", "lineWidth",
      "x", "y", "z", "rotationX", "rotationY", "rotationZ",
      "spinX", "spinY", "spinZ",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "meshObjects", [
      "depthCenter", "vertexOffset", "vertexCount", "ior", "specularIntensity", "specularColor",
      "diffuseTransmission", "alphaCutoff",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "points", [
      "color", "size", "opacity", "x", "y", "z",
      "rotationX", "rotationY", "rotationZ", "spinX", "spinY", "spinZ",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "instancedMeshes", [
      "color", "roughness", "metalness", "ior", "specularIntensity", "specularColor",
      "diffuseTransmission", "alphaCutoff", "width", "height", "depth", "radius",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "labels", [
      "color", "background", "borderColor", "offsetX", "offsetY", "opacity",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "sprites", [
      "width", "height", "scale", "opacity", "offsetX", "offsetY",
    ], sceneCSSRecordElement);
    sceneCSSResolveCollectionKeys(state, css, "postEffects", [
      "threshold", "intensity", "radius", "scale", "bias", "saturation", "contrast", "exposure", "focusDistance", "aperture", "maxBlur",
    ], null);
    sceneCSSResolveCollectionKeys(state, css, "postFX", [
      "threshold", "intensity", "radius", "scale", "bias", "saturation", "contrast", "exposure", "focusDistance", "aperture", "maxBlur",
    ], null);
    sceneCSSResolveComputeParticleVars(state, css);
  }

  function sceneCSSResolveTopObjectKeys(state, css, objectKey, keys, element) {
    const bundle = state.out || state.source || {};
    const target = bundle && bundle[objectKey];
    if (!sceneIsPlainObject(target)) {
      return;
    }
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const resolved = sceneCSSResolveVarValue(target[key], element || css.mount, css);
      if (!resolved.matched) {
        continue;
      }
      state.dynamic = true;
      if (resolved.hasValue) {
        if (sceneCSSMaybeTransitionValue(state, "topObject", objectKey, 0, key, resolved.value)) {
          continue;
        }
        sceneCSSSetTopObjectKey(state, objectKey, key, resolved.value);
      }
    }
  }

  function sceneCSSResolveCollectionKeys(state, css, collectionKey, keys, elementFn) {
    const collection = sceneCSSCurrentCollection(state, collectionKey);
    if (!Array.isArray(collection)) {
      return;
    }
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      const element = typeof elementFn === "function" ? elementFn(css, record) : css.mount;
      for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        const key = keys[keyIndex];
        const resolved = sceneCSSResolveVarValue(record[key], element, css);
        if (!resolved.matched) {
          continue;
        }
        state.dynamic = true;
        if (resolved.hasValue) {
          const value = key === "specularColor"
            ? sceneCSSCoerceSpecularColorValue(resolved.value)
            : resolved.value;
          if (sceneCSSMaybeTransitionValue(state, "record", collectionKey, index, key, value)) {
            continue;
          }
          sceneCSSSetRecordKey(state, collectionKey, index, key, value);
        }
      }
    }
  }

  function sceneCSSResolveComputeParticleVars(state, css) {
    const collection = sceneCSSCurrentCollection(state, "computeParticles");
    if (!Array.isArray(collection)) {
      return;
    }
    const nested = [
      ["emitter", ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "spinX", "spinY", "spinZ", "radius", "rate", "lifetime", "arms", "wind", "scatter"]],
      ["material", ["color", "colorEnd", "size", "sizeEnd", "opacity", "opacityEnd"]],
    ];
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      const element = sceneCSSRecordElement(css, record);
      for (let nestedIndex = 0; nestedIndex < nested.length; nestedIndex += 1) {
        const childKey = nested[nestedIndex][0];
        const keys = nested[nestedIndex][1];
        const child = sceneIsPlainObject(record[childKey]) ? record[childKey] : null;
        if (!child) {
          continue;
        }
        for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
          const key = keys[keyIndex];
          const resolved = sceneCSSResolveVarValue(child[key], element, css);
          if (!resolved.matched) {
            continue;
          }
          state.dynamic = true;
          if (resolved.hasValue) {
            sceneCSSSetNestedKey(state, "computeParticles", index, childKey, key, resolved.value);
          }
        }
      }
    }
  }

  function sceneCSSApplyComputedDefaults(state, css) {
    if (!css.hasComputedStyle || !css.mount) {
      return;
    }
    sceneCSSApplyEnvironmentDefaults(state, css);
    sceneCSSApplySceneFilter(state, css);
    sceneCSSApplyLightDefaults(state, css);
    sceneCSSApplyNodeDefaults(state, css);
  }

  function sceneCSSApplyEnvironmentDefaults(state, css) {
    const mappings = [
      ["ambientColor", ["--scene-ambient-color"]],
      ["ambientIntensity", ["--scene-ambient-intensity"]],
      ["fogColor", ["--scene-fog-color"]],
      ["fogDensity", ["--scene-fog-density"]],
      ["skyColor", ["--scene-sky-color"]],
      ["skyIntensity", ["--scene-sky-intensity"]],
      ["groundColor", ["--scene-ground-color"]],
      ["groundIntensity", ["--scene-ground-intensity"]],
      ["exposure", ["--scene-exposure"]],
      ["toneMapping", ["--scene-tone-mapping"]],
    ];
    for (let index = 0; index < mappings.length; index += 1) {
      const key = mappings[index][0];
      const value = sceneCSSReadFirstProperty(css, css.mount, mappings[index][1]);
      if (value == null) {
        continue;
      }
      sceneCSSSetTopObjectKey(state, "environment", key, sceneCSSCoerceValue(value));
      state.dynamic = true;
    }
  }

  function sceneCSSApplySceneFilter(state, css) {
    const value = sceneCSSReadFirstProperty(css, css.mount, ["--scene-filter", "scene-filter"]);
    if (value == null) {
      return;
    }
    const effects = sceneParseSceneFilter(value);
    if (!effects || effects.length === 0) {
      return;
    }
    sceneCSSSetTopValue(state, "postEffects", effects);
    state.dynamic = true;
  }

  function sceneCSSApplyLightDefaults(state, css) {
    const lights = sceneCSSCurrentCollection(state, "lights");
    if (!Array.isArray(lights)) {
      return;
    }
    for (let index = 0; index < lights.length; index += 1) {
      const light = lights[index];
      if (!sceneIsPlainObject(light)) {
        continue;
      }
      const element = sceneCSSRecordElement(css, light);
      const directional = String(light.kind || "").toLowerCase() === "directional";
      const colorNames = directional
        ? ["--sun-color", "--scene-sun-color", "--light-color", "--scene-light-color"]
        : ["--light-color", "--scene-light-color"];
      const intensityNames = directional
        ? ["--sun-intensity", "--scene-sun-intensity", "--light-intensity", "--scene-light-intensity"]
        : ["--light-intensity", "--scene-light-intensity"];
      const color = sceneCSSReadFirstProperty(css, element, colorNames);
      if (color != null) {
        sceneCSSSetRecordKey(state, "lights", index, "color", color);
        state.dynamic = true;
      }
      const intensity = sceneCSSReadFirstProperty(css, element, intensityNames);
      if (intensity != null) {
        sceneCSSSetRecordKey(state, "lights", index, "intensity", sceneCSSCoerceValue(intensity));
        state.dynamic = true;
      }
    }
  }

  function sceneCSSApplyNodeDefaults(state, css) {
    sceneCSSApplyMeshCollectionDefaults(state, css, "meshObjects");
    sceneCSSApplyMeshCollectionDefaults(state, css, "objects");
    sceneCSSApplyPointDefaults(state, css);
    sceneCSSApplyInstancedDefaults(state, css);
    sceneCSSApplyComputeDefaults(state, css);
  }

  function sceneCSSApplyMeshCollectionDefaults(state, css, collectionKey) {
    const collection = sceneCSSCurrentCollection(state, collectionKey);
    if (!Array.isArray(collection)) {
      return;
    }
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      sceneCSSApplyMeshDefaults(state, css, collectionKey, index, record);
    }
  }

  function sceneCSSApplyMeshDefaults(state, css, collectionKey, index, record) {
    const element = sceneCSSRecordElement(css, record);
    const color = sceneCSSReadFirstProperty(css, element, ["--mesh-color"]);
    const roughness = sceneCSSReadFirstProperty(css, element, ["--mesh-roughness"]);
    const metalness = sceneCSSReadFirstProperty(css, element, ["--mesh-metalness"]);
    const opacity = sceneCSSReadFirstProperty(css, element, ["--mesh-opacity", "--material-opacity"]);
    if (color != null || roughness != null || metalness != null || opacity != null) {
      const material = sceneCSSMutableMaterialForRecord(state, record);
      if (material) {
        const materialIndex = sceneCSSMaterialIndexForRecord(record);
        if (color != null) sceneCSSSetRecordKey(state, "materials", materialIndex, "color", color);
        if (roughness != null) sceneCSSSetRecordKey(state, "materials", materialIndex, "roughness", sceneCSSCoerceValue(roughness));
        if (metalness != null) sceneCSSSetRecordKey(state, "materials", materialIndex, "metalness", sceneCSSCoerceValue(metalness));
        if (opacity != null) sceneCSSSetRecordKey(state, "materials", materialIndex, "opacity", sceneCSSCoerceValue(opacity));
      } else {
        if (color != null) sceneCSSSetRecordKey(state, collectionKey, index, "color", color);
        if (roughness != null) sceneCSSSetRecordKey(state, collectionKey, index, "roughness", sceneCSSCoerceValue(roughness));
        if (metalness != null) sceneCSSSetRecordKey(state, collectionKey, index, "metalness", sceneCSSCoerceValue(metalness));
        if (opacity != null) sceneCSSSetRecordKey(state, collectionKey, index, "opacity", sceneCSSCoerceValue(opacity));
      }
      state.dynamic = true;
    }
  }

  function sceneCSSApplyPointDefaults(state, css) {
    const collection = sceneCSSCurrentCollection(state, "points");
    if (!Array.isArray(collection)) {
      return;
    }
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      const element = sceneCSSRecordElement(css, record);
      const color = sceneCSSReadFirstProperty(css, element, ["--point-color", "--mesh-color"]);
      const size = sceneCSSReadFirstProperty(css, element, ["--point-size"]);
      const opacity = sceneCSSReadFirstProperty(css, element, ["--point-opacity"]);
      if (color != null) {
        sceneCSSSetRecordKey(state, "points", index, "color", color);
        state.dynamic = true;
      }
      if (size != null) {
        sceneCSSSetRecordKey(state, "points", index, "size", sceneCSSCoerceValue(size));
        state.dynamic = true;
      }
      if (opacity != null) {
        sceneCSSSetRecordKey(state, "points", index, "opacity", sceneCSSCoerceValue(opacity));
        state.dynamic = true;
      }
    }
  }

  function sceneCSSApplyInstancedDefaults(state, css) {
    const collection = sceneCSSCurrentCollection(state, "instancedMeshes");
    if (!Array.isArray(collection)) {
      return;
    }
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      // Batched meshes take the same defaults as meshes drawn one by one.
      if (record._gosxObjectBatch) {
        sceneCSSApplyMeshDefaults(state, css, "instancedMeshes", index, record);
        continue;
      }
      const element = sceneCSSRecordElement(css, record);
      const color = sceneCSSReadFirstProperty(css, element, ["--mesh-color"]);
      const roughness = sceneCSSReadFirstProperty(css, element, ["--mesh-roughness"]);
      const metalness = sceneCSSReadFirstProperty(css, element, ["--mesh-metalness"]);
      if (color != null) {
        sceneCSSSetRecordKey(state, "instancedMeshes", index, "color", color);
        state.dynamic = true;
      }
      if (roughness != null) {
        sceneCSSSetRecordKey(state, "instancedMeshes", index, "roughness", sceneCSSCoerceValue(roughness));
        state.dynamic = true;
      }
      if (metalness != null) {
        sceneCSSSetRecordKey(state, "instancedMeshes", index, "metalness", sceneCSSCoerceValue(metalness));
        state.dynamic = true;
      }
    }
  }

  function sceneCSSApplyComputeDefaults(state, css) {
    const collection = sceneCSSCurrentCollection(state, "computeParticles");
    if (!Array.isArray(collection)) {
      return;
    }
    for (let index = 0; index < collection.length; index += 1) {
      const record = collection[index];
      if (!sceneIsPlainObject(record)) {
        continue;
      }
      const element = sceneCSSRecordElement(css, record);
      const wind = sceneCSSReadFirstProperty(css, element, ["--scene-particle-wind"]);
      if (wind != null) {
        sceneCSSSetNestedKey(state, "computeParticles", index, "emitter", "wind", sceneCSSCoerceValue(wind));
        state.dynamic = true;
      }
      const color = sceneCSSReadFirstProperty(css, element, ["--point-color", "--mesh-color"]);
      const size = sceneCSSReadFirstProperty(css, element, ["--point-size"]);
      const opacity = sceneCSSReadFirstProperty(css, element, ["--point-opacity"]);
      if (color != null || size != null || opacity != null) {
        if (color != null) sceneCSSSetNestedKey(state, "computeParticles", index, "material", "color", color);
        if (size != null) sceneCSSSetNestedKey(state, "computeParticles", index, "material", "size", sceneCSSCoerceValue(size));
        if (opacity != null) sceneCSSSetNestedKey(state, "computeParticles", index, "material", "opacity", sceneCSSCoerceValue(opacity));
        state.dynamic = true;
      }
    }
  }

  function sceneCSSCurrentCollection(state, key) {
    const bundle = state.out || state.source || {};
    return bundle[key];
  }

  function sceneCSSRecordElement(css, record) {
    if (!record || !record.id) {
      return css.mount;
    }
    const id = String(record.id);
    const sentinels = css.sentinels;
    if (!sentinels) {
      return css.mount;
    }
    if (typeof sentinels.get === "function") {
      return sentinels.get(id) || css.mount;
    }
    return sentinels[id] || css.mount;
  }

  function sceneCSSResolveVarValue(value, element, css) {
    if (typeof value !== "string") {
      return { matched: false, hasValue: false, value };
    }
    const parsed = sceneCSSParseVarExpression(value);
    if (!parsed) {
      return { matched: false, hasValue: false, value };
    }
    const computed = sceneCSSReadProperty(css, element, parsed.name);
    const text = computed != null && computed !== "" ? computed : parsed.fallback;
    if (text == null || String(text).trim() === "") {
      return { matched: true, hasValue: false, value };
    }
    return {
      matched: true,
      hasValue: true,
      value: sceneCSSCoerceValue(text),
    };
  }

  function sceneCSSParseVarExpression(value) {
    const text = String(value || "").trim();
    const match = /^var\(\s*(--[-_a-zA-Z0-9]+)\s*(?:,\s*([\s\S]*?))?\s*\)$/.exec(text);
    if (!match) {
      return null;
    }
    return {
      name: match[1],
      fallback: match[2] == null ? null : match[2].trim(),
    };
  }

  function sceneCSSReadFirstProperty(css, element, names) {
    for (let index = 0; index < names.length; index += 1) {
      const value = sceneCSSReadProperty(css, element, names[index]);
      if (value != null && value !== "") {
        return value;
      }
    }
    return null;
  }

  function sceneCSSReadProperty(css, element, name) {
    if (!css || !css.hasComputedStyle || !name) {
      return null;
    }
    const primary = sceneCSSReadPropertyOnElement(css, element || css.mount, name);
    if (primary != null && primary !== "") {
      return primary;
    }
    if (element && element !== css.mount) {
      return sceneCSSReadPropertyOnElement(css, css.mount, name);
    }
    return primary;
  }

  function sceneCSSReadPropertyOnElement(css, element, name) {
    let properties = css && css.properties && css.properties.get(element);
    if (properties && properties.has(name)) return properties.get(name);
    const style = sceneCSSComputedStyle(css, element);
    if (!style) {
      return null;
    }
    let value = "";
    if (typeof style.getPropertyValue === "function") {
      value = style.getPropertyValue(name);
    } else if (Object.prototype.hasOwnProperty.call(style, name)) {
      value = style[name];
    }
    const text = String(value == null ? "" : value).trim();
    const result = text === "" ? null : text;
    // Computed style is stable for this synchronous resolution pass. Cache
    // reads as well as the style object; a thousand objects can inherit the
    // same defaults without a thousand DOM calls for each property.
    if (css && css.properties) {
      if (!properties) { properties = new Map(); css.properties.set(element, properties); }
      properties.set(name, result);
    }
    return result;
  }

  function sceneCSSComputedStyle(css, element) {
    if (!element || !css.hasComputedStyle) {
      return null;
    }
    if (css.styles && css.styles.has(element)) {
      return css.styles.get(element);
    }
    let style = null;
    try {
      style = window.getComputedStyle(element);
    } catch (_error) {
      style = null;
    }
    if (css.styles) {
      css.styles.set(element, style);
    }
    return style;
  }

  function sceneCSSCoerceValue(value) {
    const text = String(value == null ? "" : value).trim();
    if (text === "") {
      return "";
    }
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(text)) {
      const number = Number(text);
      if (Number.isFinite(number)) {
        return number;
      }
    }
    return text;
  }

  // Resolved specular tint text ("0.5 0.5 0.5" / "0.5,0.5,0.5") becomes a
  // real LINEAR triple so material profiles and rendering consume a valid
  // color instead of leftover CSS text. Var references and junk text pass
  // through untouched; the downstream color normalizer owns rejection.
  function sceneCSSCoerceSpecularColorValue(value) {
    if (typeof value !== "string" || sceneCSSVarReference(value)) {
      return value;
    }
    return sceneParseSpecularColorText(value) || value;
  }

  function sceneCSSSameValue(left, right) {
    return left === right || String(left) === String(right);
  }

  function sceneCSSMutableBundle(state) {
    if (state.out === state.source) {
      state.out = Object.assign({}, state.source);
    }
    return state.out;
  }

  function sceneCSSMutableTopObject(state, key) {
    const bundle = sceneCSSMutableBundle(state);
    const current = sceneIsPlainObject(bundle[key]) ? bundle[key] : {};
    if (current === state.source[key]) {
      bundle[key] = Object.assign({}, current);
    } else if (!sceneIsPlainObject(bundle[key])) {
      bundle[key] = {};
    }
    return bundle[key];
  }

  function sceneCSSSetTopObjectKey(state, objectKey, key, value) {
    const current = state.out && state.out[objectKey];
    const oldValue = current && current[key];
    if (sceneCSSSameValue(oldValue, value)) {
      return false;
    }
    const object = sceneCSSMutableTopObject(state, objectKey);
    object[key] = value;
    sceneCSSRecordPatch(state, { kind: "topObject", objectKey, key, value });
    return true;
  }

  function sceneCSSSetTopValue(state, key, value) {
    const bundle = state.out || state.source || {};
    if (bundle[key] === value) {
      return false;
    }
    const mutable = sceneCSSMutableBundle(state);
    mutable[key] = value;
    sceneCSSRecordPatch(state, { kind: "topValue", key, value });
    return true;
  }

  function sceneCSSMutableArray(state, key) {
    const bundle = sceneCSSMutableBundle(state);
    const current = Array.isArray(bundle[key]) ? bundle[key] : [];
    if (current === state.source[key]) {
      bundle[key] = current.slice();
    } else if (!Array.isArray(bundle[key])) {
      bundle[key] = [];
    }
    return bundle[key];
  }

  function sceneCSSMutableRecord(state, key, index) {
    const list = sceneCSSMutableArray(state, key);
    const current = sceneIsPlainObject(list[index]) ? list[index] : {};
    const sourceList = Array.isArray(state.source[key]) ? state.source[key] : [];
    if (current === sourceList[index]) {
      list[index] = Object.assign({}, current);
    } else if (!sceneIsPlainObject(list[index])) {
      list[index] = {};
    }
    return list[index];
  }

  function sceneCSSSetRecordKey(state, collectionKey, index, key, value) {
    const list = sceneCSSCurrentCollection(state, collectionKey);
    const record = Array.isArray(list) ? list[index] : null;
    if (record && sceneCSSSameValue(record[key], value)) {
      return false;
    }
    const mutable = sceneCSSMutableRecord(state, collectionKey, index);
    mutable[key] = value;
    sceneCSSRecordPatch(state, { kind: "record", collectionKey, index, key, value });
    return true;
  }

  function sceneCSSSetNestedKey(state, collectionKey, index, childKey, key, value) {
    const list = sceneCSSCurrentCollection(state, collectionKey);
    const record = Array.isArray(list) ? list[index] : null;
    const child = record && sceneIsPlainObject(record[childKey]) ? record[childKey] : null;
    if (child && sceneCSSSameValue(child[key], value)) {
      return false;
    }
    const mutable = sceneCSSMutableNestedObject(state, collectionKey, index, childKey);
    mutable[key] = value;
    sceneCSSRecordPatch(state, { kind: "nested", collectionKey, index, childKey, key, value });
    return true;
  }

  function sceneCSSMutableNestedObject(state, collectionKey, index, childKey) {
    const record = sceneCSSMutableRecord(state, collectionKey, index);
    const current = sceneIsPlainObject(record[childKey]) ? record[childKey] : {};
    const sourceList = Array.isArray(state.source[collectionKey]) ? state.source[collectionKey] : [];
    const sourceRecord = sourceList[index];
    if (sourceRecord && current === sourceRecord[childKey]) {
      record[childKey] = Object.assign({}, current);
    } else if (!sceneIsPlainObject(record[childKey])) {
      record[childKey] = {};
    }
    return record[childKey];
  }

  function sceneCSSMutableMaterialForRecord(state, record) {
    const materialIndex = sceneCSSMaterialIndexForRecord(record);
    const materials = sceneCSSCurrentCollection(state, "materials");
    if (!Array.isArray(materials) || materialIndex < 0 || materialIndex >= materials.length) {
      return null;
    }
    return sceneCSSMutableRecord(state, "materials", materialIndex);
  }

  function sceneCSSMaterialIndexForRecord(record) {
    return Math.floor(sceneNumber(record && record.materialIndex, -1));
  }

  function sceneCSSRecordPatch(state, patch) {
    if (!state || !Array.isArray(state.patches) || !patch) {
      return;
    }
    state.patches.push(Object.assign({}, patch, {
      value: sceneCSSClonePatchValue(patch.value),
    }));
  }

  function sceneParseSceneFilter(value) {
    const text = String(value || "").trim();
    if (!text || text === "none") {
      return [];
    }
    const effects = [];
    const fnPattern = /([a-zA-Z][-_a-zA-Z0-9]*)\s*\(([^)]*)\)/g;
    let match;
    while ((match = fnPattern.exec(text))) {
      const kind = sceneNormalizeSceneFilterKind(match[1]);
      if (!kind) {
        continue;
      }
      const effect = { kind };
      const body = String(match[2] || "").replace(/[,:=]/g, " ");
      const parts = body.split(/\s+/).filter(Boolean);
      for (let index = 0; index + 1 < parts.length; index += 2) {
        const key = sceneNormalizeSceneFilterKey(parts[index]);
        const valueText = parts[index + 1];
        if (!key) {
          continue;
        }
        const number = Number(valueText);
        if (Number.isFinite(number)) {
          effect[key] = number;
        }
      }
      effects.push(effect);
    }
    return effects;
  }

  function sceneNormalizeSceneFilterKind(kind) {
    const text = String(kind || "").trim().toLowerCase();
    if (text === "bloom" || text === "vignette") {
      return text;
    }
    if (text === "color-grade" || text === "color-grading" || text === "colorgrade") {
      // Return the spelling both backends dispatch on (SCENE_POST_COLOR_GRADE).
      // The CSS --scene-filter path writes straight into state.postEffects
      // without passing through normalizeScenePostEffect, so emitting the
      // hyphenated form here left the pass permanently unmatched by the
      // `switch (effect.kind)` chains in 16a-scene-webgpu.js / 16-scene-webgl.js.
      return "colorGrade";
    }
    return "";
  }

  function sceneNormalizeSceneFilterKey(key) {
    const text = String(key || "").trim().toLowerCase();
    switch (text) {
      case "threshold":
      case "intensity":
      case "radius":
      case "scale":
      case "saturation":
      case "contrast":
      case "exposure":
        return text;
      default:
        return "";
    }
  }

  function scenePlannerSortOpaqueSpan(opaque, start, end) {
    let sorted = true;
    for (let k = start + 1; k < end; k += 1) {
      if (opaque[k].depthCenter < opaque[k - 1].depthCenter) { sorted = false; break; }
    }
    if (sorted) return;
    if (end - start <= 32) {
      for (let i = start + 1; i < end; i += 1) {
        const cur = opaque[i];
        let j = i - 1;
        while (j >= start && opaque[j].depthCenter > cur.depthCenter) {
          opaque[j + 1] = opaque[j];
          j -= 1;
        }
        opaque[j + 1] = cur;
      }
      return;
    }
    const slice = opaque.slice(start, end).sort(function(a, b) { return a.depthCenter - b.depthCenter; });
    for (let i = 0; i < slice.length; i += 1) opaque[start + i] = slice[i];
  }

  function refreshScenePBRPasses(bundle, cached) {
    const objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    const plan = cached && cached._cachePlan;
    if (!plan || plan.meshCount !== objects.length) {
      return prepareScenePBRPasses(bundle, cached);
    }
    const opaque = cached.opaque, alpha = cached.alpha, additive = cached.additive, overlay = cached.overlay;
    const oi = plan.opaqueIndices, ai = plan.alphaIndices, di = plan.additiveIndices, vi = plan.overlayIndices;
    opaque.length = oi.length;
    alpha.length = ai.length;
    additive.length = di.length;
    overlay.length = vi.length;
    for (let i = 0; i < vi.length; i += 1) overlay[i] = objects[vi[i]];
    for (let i = 0; i < oi.length; i += 1) opaque[i] = objects[oi[i]];
    for (let i = 0; i < ai.length; i += 1) alpha[i] = objects[ai[i]];
    for (let i = 0; i < di.length; i += 1) additive[i] = objects[di[i]];
    const spans = plan.opaqueSpans;
    if (spans.length > 0 && scenePlannerAllFiniteDepth(opaque)) {
      for (let s = 0; s < spans.length; s += 2) {
        scenePlannerSortOpaqueSpan(opaque, spans[s], spans[s + 1]);
      }
    }
    const sortFn = typeof scenePBRDepthSort === "function" ? scenePBRDepthSort : scenePlannerDepthSort;
    if (alpha.length > 1) alpha.sort(sortFn);
    if (additive.length > 1) additive.sort(sortFn);
    return cached;
  }

  function scenePlannerAllFiniteDepth(list) {
    for (let i = 0; i < list.length; i += 1) {
      if (!Number.isFinite(list[i].depthCenter)) return false;
    }
    return true;
  }

  function prepareScenePBRPasses(bundle, reuse) {
    const objects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
    const materials = Array.isArray(bundle && bundle.materials) ? bundle.materials : [];
    const passes = reuse || { opaque: [], alpha: [], additive: [], overlay: [] };
    const opaque = passes.opaque;
    const alpha = passes.alpha;
    const additive = passes.additive;
    const overlay = passes.overlay;
    opaque.length = alpha.length = additive.length = overlay.length = 0;
    let pipelineVariants = 0;
    const pipelineMaterials = new Set();
    const indexByObject = new Map();
    const reflectedByObject = new Map();

    for (let index = 0; index < objects.length; index += 1) {
      const object = objects[index];
      if (!scenePlannerRenderableObject(object)) {
        continue;
      }
      indexByObject.set(object, index);
      const material = materials[object.materialIndex] || null;
      const pass = typeof scenePBRObjectRenderPass === "function"
        ? scenePBRObjectRenderPass(object, material)
        : scenePlannerObjectRenderPass(object, material);
      const reflected = Boolean(object.directVertices && sceneAffineDeterminant(object.modelMatrix, 0) < 0);
      // The sort key below needs the same answer; do not recompute the determinant.
      reflectedByObject.set(object, reflected);
      const depthWrite = typeof sceneTransmissionDepthWrite === "function" ? sceneTransmissionDepthWrite(object, material, pass === "opaque") : pass === "opaque";
      const variant = (reflected ? 1 : 0) | (depthWrite ? 2 : 0) | (material && material.detail ? 4 : 0);
      pipelineVariants |= 1 << ((pass === "alpha" ? 8 : pass === "additive" ? 16 : 0) + variant);
      if (object.skin) pipelineVariants |= 1 << 24;
      if (object.computedMorph) pipelineVariants |= 1 << 25;
      if (object.doubleSided) pipelineVariants |= 1 << 26;
      pipelineMaterials.add(object.materialIndex || 0);
      if (pass === "alpha") {
        alpha.push(object);
      } else if (pass === "additive") {
        additive.push(object);
      } else if (pass === "overlay") {
        overlay.push(object);
      } else {
        opaque.push(object);
      }
    }

    // Stable sorting preserves authored order within a pipeline/material group
    // when depths match, orders front-to-back within each bucket, and keeps
    // explicit depth-mask draws last in authored order.
    const pipelineKey = function(object) {
      const material = materials[object.materialIndex] || {};
      const reflected = reflectedByObject.get(object);
      return (material.shaderBackend || "pbr") + ":" + (material.detail ? "1" : "0") + ":" +
        (object.skin ? "1" : "0") + ":" + (object.doubleSided ? "1" : "0") + ":" + (reflected ? "1" : "0") + ":" +
        (material.customVertex || material.customVertexWGSL || "") + ":" +
        (material.customFragment || material.customFragmentWGSL || "");
    };
    const isDepthOverride = function(object) {
      return object.depthWrite != null || sceneNumber((materials[object.materialIndex] || {}).transmission, 0) > 0;
    };
    const keys = new Map();
    for (const object of opaque) keys.set(object, pipelineKey(object));
    // Keep the material/pipeline grouping stable; depth ordering is needed only
    // when an explicit depth center exists, otherwise preserve authored order.
    if (scenePlannerAllFiniteDepth(opaque)) opaque.sort(function(a, b) {
      const aOverride = isDepthOverride(a);
      const bOverride = isDepthOverride(b);
      if (aOverride || bOverride) return Number(aOverride) - Number(bOverride);
      const aKey = keys.get(a), bKey = keys.get(b);
      if (aKey !== bKey) return aKey < bKey ? -1 : 1;
      const ma = a.materialIndex || 0, mb = b.materialIndex || 0;
      if (ma !== mb) return ma - mb;
      return a.depthCenter - b.depthCenter;
    });

    if (typeof scenePBRDepthSort === "function") {
      alpha.sort(scenePBRDepthSort);
      additive.sort(scenePBRDepthSort);
    } else {
      alpha.sort(scenePlannerDepthSort);
      additive.sort(scenePlannerDepthSort);
    }

    const opaqueSpans = [];
    for (let i = 0; i < opaque.length;) {
      if (isDepthOverride(opaque[i])) { i += 1; continue; }
      const k = keys.get(opaque[i]), m = opaque[i].materialIndex || 0;
      let j = i + 1;
      while (j < opaque.length && !isDepthOverride(opaque[j]) && keys.get(opaque[j]) === k && (opaque[j].materialIndex || 0) === m) j += 1;
      if (j - i > 1) opaqueSpans.push(i, j);
      i = j;
    }
    passes._cachePlan = {
      meshCount: objects.length,
      opaqueIndices: opaque.map(function(o) { return indexByObject.get(o); }),
      opaqueSpans,
      alphaIndices: alpha.map(function(o) { return indexByObject.get(o); }),
      additiveIndices: additive.map(function(o) { return indexByObject.get(o); }),
      overlayIndices: overlay.map(function(o) { return indexByObject.get(o); }),
    };

    return Object.assign(passes, { pipelineVariantHash: pipelineVariants + ":" + Array.from(pipelineMaterials).sort().join(",") });
  }

  function scenePreparedPassList(worldDrawPlan, pbrPasses) {
    const passes = [];
    if (worldDrawPlan) {
      if (worldDrawPlan.staticOpaqueVertexCount > 0) {
        passes.push({ name: "staticOpaque", kind: "lines", blend: "opaque", depth: "opaque", vertexCount: worldDrawPlan.staticOpaqueVertexCount });
      }
      if (worldDrawPlan.dynamicOpaqueVertexCount > 0) {
        passes.push({ name: "dynamicOpaque", kind: "lines", blend: "opaque", depth: "opaque", vertexCount: worldDrawPlan.dynamicOpaqueVertexCount });
      }
      if (worldDrawPlan.alphaVertexCount > 0) {
        passes.push({ name: "alpha", kind: "lines", blend: "alpha", depth: "translucent", vertexCount: worldDrawPlan.alphaVertexCount });
      }
      if (worldDrawPlan.additiveVertexCount > 0) {
        passes.push({ name: "additive", kind: "lines", blend: "additive", depth: "translucent", vertexCount: worldDrawPlan.additiveVertexCount });
      }
    }
    if (pbrPasses) {
      if (pbrPasses.opaque.length > 0) {
        passes.push({ name: "pbrOpaque", kind: "mesh", blend: "opaque", depth: "opaque", count: pbrPasses.opaque.length });
      }
      if (pbrPasses.alpha.length > 0) {
        passes.push({ name: "pbrAlpha", kind: "mesh", blend: "alpha", depth: "translucent", count: pbrPasses.alpha.length });
      }
      if (pbrPasses.additive.length > 0) {
        passes.push({ name: "pbrAdditive", kind: "mesh", blend: "additive", depth: "translucent", count: pbrPasses.additive.length });
      }
    }
    return passes;
  }

  function sceneCachedBuffer(cacheOwner, typedArray, allocFn, uploadFn, options) {
    if (!typedArray) {
      return null;
    }
    const opts = options || {};
    if (opts.slot) {
      return sceneCachedSlotBuffer(cacheOwner, opts.slot, typedArray, allocFn, uploadFn, opts);
    }
    if (!cacheOwner || typeof cacheOwner.get !== "function" || typeof cacheOwner.set !== "function") {
      return sceneCachedSlotBuffer(cacheOwner || {}, "_sceneCachedBuffer", typedArray, allocFn, uploadFn, opts);
    }
    let handle = cacheOwner.get(typedArray);
    if (handle) {
      return handle;
    }
    handle = allocFn(typedArray);
    uploadFn(handle, typedArray, null);
    cacheOwner.set(typedArray, handle);
    return handle;
  }

  function scenePreparedCommandSequence(prepared) {
    const scene = prepared && prepared.ir ? prepared.ir : {};
    const commands = [];
    const pbrPasses = prepared && prepared.pbrPasses;
    if (pbrPasses) {
      sceneAppendPreparedMeshCommands(commands, "opaque", pbrPasses.opaque);
      sceneAppendPreparedMeshCommands(commands, "alpha", pbrPasses.alpha);
      sceneAppendPreparedMeshCommands(commands, "additive", pbrPasses.additive);
    }
    if (prepared && prepared.worldDrawPlan) {
      sceneAppendPreparedLineCommand(commands, "staticOpaque", prepared.worldDrawPlan.staticOpaqueVertexCount);
      sceneAppendPreparedLineCommand(commands, "dynamicOpaque", prepared.worldDrawPlan.dynamicOpaqueVertexCount);
      sceneAppendPreparedLineCommand(commands, "alpha", prepared.worldDrawPlan.alphaVertexCount);
      sceneAppendPreparedLineCommand(commands, "additive", prepared.worldDrawPlan.additiveVertexCount);
    }
    const points = Array.isArray(scene.points) ? scene.points : [];
    for (let index = 0; index < points.length; index += 1) {
      const entry = points[index];
      commands.push({
        op: "drawPoints",
        id: entry && entry.id || "",
        count: Math.max(0, Math.floor(sceneNumber(entry && entry.count, 0))),
      });
    }
    const instanced = Array.isArray(scene.instancedMeshes) ? scene.instancedMeshes : [];
    for (let index = 0; index < instanced.length; index += 1) {
      const entry = instanced[index];
      commands.push({
        op: "drawInstancedMesh",
        id: entry && entry.id || "",
        kind: entry && entry.kind || "",
        count: Math.max(0, Math.floor(sceneNumber(entry && entry.count, 0))),
      });
    }
    return commands;
  }

  function sceneAppendPreparedMeshCommands(commands, pass, objects) {
    const list = Array.isArray(objects) ? objects : [];
    for (let index = 0; index < list.length; index += 1) {
      const object = list[index];
      commands.push({
        op: "drawMesh",
        pass,
        id: object && object.id || "",
        kind: object && object.kind || "",
        vertexOffset: Math.max(0, Math.floor(sceneNumber(object && object.vertexOffset, 0))),
        vertexCount: Math.max(0, Math.floor(sceneNumber(object && object.vertexCount, 0))),
      });
    }
  }

  function sceneAppendPreparedLineCommand(commands, pass, vertexCount) {
    const count = Math.max(0, Math.floor(sceneNumber(vertexCount, 0)));
    if (count > 0) {
      commands.push({ op: "drawLines", pass, vertexCount: count });
    }
  }

  function sceneCachedSlotBuffer(owner, slot, typedArray, allocFn, uploadFn, options) {
    if (!owner) {
      return null;
    }
    const bytesKey = slot + "Bytes";
    const sourceKey = slot + "Source";
    let handle = owner[slot];
    if (!handle) {
      handle = allocFn(typedArray);
      owner[slot] = handle;
      owner[bytesKey] = 0;
      owner[sourceKey] = null;
    }
    const sourceChanged = owner[sourceKey] !== typedArray;
    const bytesChanged = owner[bytesKey] !== typedArray.byteLength;
    if (options && options.dynamic || sourceChanged || bytesChanged) {
      const replacement = uploadFn(handle, typedArray, {
        sourceChanged,
        bytesChanged,
        previousBytes: owner[bytesKey] || 0,
      });
      if (replacement && replacement !== handle) {
        handle = replacement;
        owner[slot] = handle;
      }
      owner[bytesKey] = typedArray.byteLength;
      owner[sourceKey] = typedArray;
    }
    return handle;
  }

  function scenePreparedSignature(bundle, camera, viewport, meshCache = null) {
    let hash = 2166136261 >>> 0;
    hash = scenePlannerHashString(hash, "v");
    hash = scenePlannerHashNumber(hash, sceneNumber(bundle && (bundle.bundleVersion != null ? bundle.bundleVersion : bundle.version), 0));
    // The camera and viewport are deliberately not hashed. The plan holds
    // pass buckets and counts. A cache hit refreshes the buckets and re-sorts
    // the translucent ones from the current records, and the renderer reads the
    // camera and viewport from the bundle for its uniforms. Hashing them
    // rebuilt the plan on every camera move.
    if (meshCache && meshCache.planSeed === hash) hash = meshCache.planHash;
    else {
      if (meshCache) meshCache.planSeed = hash;
      hash = scenePlannerHashCollection(hash, bundle && bundle.meshObjects, scenePlannerHashMeshObject);
      if (meshCache) meshCache.planHash = hash;
    }
    hash = scenePlannerHashCollection(hash, bundle && bundle.objects, scenePlannerHashLineObject);
    hash = scenePlannerHashCollection(hash, bundle && bundle.materials, scenePlannerHashMaterial);
    hash = scenePlannerHashCollection(hash, bundle && bundle.lights, scenePlannerHashLight);
    hash = scenePlannerHashCollection(hash, bundle && bundle.points, scenePlannerHashPointsEntry);
    hash = scenePlannerHashCollection(hash, bundle && bundle.instancedMeshes, scenePlannerHashInstancedEntry);
    hash = scenePlannerHashCollection(hash, bundle && bundle.computeParticles, scenePlannerHashComputeEntry);
    hash = scenePlannerHashCollection(hash, bundle && bundle.waterSystems, scenePlannerHashWaterSystemEntry);
    hash = scenePlannerHashNumber(hash, arrayLength(bundle && bundle.worldPositions));
    hash = scenePlannerHashNumber(hash, arrayLength(bundle && bundle.worldColors));
    hash = scenePlannerHashArrayShape(hash, bundle && bundle.worldLineWidths);
    hash = scenePlannerHashArrayShape(hash, bundle && bundle.worldLinePasses);
    hash = scenePlannerHashNumber(hash, arrayLength(bundle && bundle.worldMeshPositions));
    hash = scenePlannerHashNumber(hash, arrayLength(bundle && bundle.worldMeshNormals));
    return String(hash);
  }

  function scenePlannerMaterialsHash(bundle) {
    let hash = 2166136261 >>> 0;
    return String(scenePlannerHashCollection(hash, bundle && bundle.materials, scenePlannerHashMaterial));
  }

  function scenePlannerHashWaterSystemEntry(hash, water) {
    return scenePlannerHashAny(hash, water || null, 0);
  }

  function scenePlannerHashShadowMesh(next, object) {
    if (!object || !object.castShadow) return next;
    return scenePlannerHashMeshObject(next, object);
  }

  function scenePlannerShadowHash(bundle) {
    let hash = 2166136261 >>> 0;
    hash = scenePlannerHashCollection(hash, bundle && bundle.lights, scenePlannerHashLight);
    hash = scenePlannerHashCollection(hash, bundle && bundle.meshObjects, scenePlannerHashShadowMesh);
    return String(hash);
  }

  function scenePlannerRenderableObject(object) {
    return Boolean(
      object &&
      !object.viewCulled &&
      Number.isFinite(object.vertexOffset) &&
      Number.isFinite(object.vertexCount) &&
      object.vertexCount > 0
    );
  }

  function scenePlannerObjectRenderPass(object, material) {
    // Derived object passes are cached computed defaults; freshly evaluated
    // material routing (e.g. after real CSS substitution) wins. Raw and
    // explicit object passes keep precedence.
    const objectPass = object && object._renderPassDerived === true
      ? ""
      : (object && typeof object.renderPass === "string" ? object.renderPass.toLowerCase() : "");
    if (objectPass === "opaque" || objectPass === "alpha" || objectPass === "additive") {
      return objectPass;
    }
    // Computed (derived-marker) material routes re-evaluate from the
    // effective fields — so a material whose CSS var alphaCutoff has just
    // been resolved re-routes here. Raw unmarked values keep the legacy
    // thresholds (opacity < 1) instead of the generic < 0.999 split.
    if (material && (material._renderPassDerived === true ||
        material._blendModeDerived === true)) {
      return sceneMaterialRenderPass(material);
    }
    const rawRenderPass = material && typeof material.renderPass === "string"
      ? material.renderPass.toLowerCase() : "";
    if (rawRenderPass === "opaque" || rawRenderPass === "alpha" || rawRenderPass === "additive") {
      return rawRenderPass;
    }
    const rawBlend = material && typeof material.blendMode === "string"
      ? material.blendMode.toLowerCase() : "";
    if (rawBlend === "additive") {
      return "additive";
    }
    if (rawBlend === "alpha") {
      return "alpha";
    }
    if (sceneMaterialMaskOpaqueRouting(material)) {
      return "opaque";
    }
    if (material && sceneNumber(material.opacity, 1) < 1) {
      return "alpha";
    }
    return "opaque";
  }

  function scenePlannerDepthSort(a, b) {
    const da = sceneNumber(a && a.depthCenter, 0);
    const db = sceneNumber(b && b.depthCenter, 0);
    if (da !== db) {
      return db - da;
    }
    return String(a && a.id || "").localeCompare(String(b && b.id || ""));
  }

  function scenePlannerHashCollection(hash, collection, itemFn) {
    if (!Array.isArray(collection)) {
      return scenePlannerHashNumber(hash, 0);
    }
    hash = scenePlannerHashNumber(hash, collection.length);
    for (let index = 0; index < collection.length; index += 1) {
      hash = itemFn(hash, collection[index]);
    }
    return hash;
  }

  // A retained record is rebuilt every frame, but most of its signature is the
  // same as last frame's. Fold one digest per record into the rolling hash
  // instead of re-hashing every field, and keep that digest with the record's
  // resource owner. The digest depends only on the fields kept in the entry,
  // and each use compares them first, so an edit cannot reuse a stale digest.
  // The planner calls this twice per frame for shadow casters (the plan
  // signature and the shadow hash) and the second call hits.
  const scenePlannerMeshDigests = new WeakMap();

  // A retained mesh's model matrix reaches the passes only through the sign of
  // its determinant (mirrored meshes flip their winding), so a move reuses the
  // plan. A cache hit re-sorts the depth-ordered buckets from current records.
  function scenePlannerMeshMirrored(object) {
    const matrix = object.modelMatrix;
    return matrix && matrix.length >= 16 && sceneAffineDeterminant(matrix, 0) < 0 ? 1 : 0;
  }

  function scenePlannerOverlayBiasSlope(object) {
    return object && object.overlay === "bias" && object.overlayBias && typeof object.overlayBias === "object"
      ? sceneNumber(object.overlayBias.slope, -2) : NaN;
  }

  function scenePlannerOverlayBiasUnits(object) {
    return object && object.overlay === "bias" && object.overlayBias && typeof object.overlayBias === "object"
      ? sceneNumber(object.overlayBias.units, -2000) : NaN;
  }

  function scenePlannerMeshDigestFresh(entry, object) {
    const biasSlope = scenePlannerOverlayBiasSlope(object);
    const biasUnits = scenePlannerOverlayBiasUnits(object);
    return entry.id === object.id && entry.kind === object.kind &&
      entry.materialIndex === object.materialIndex && entry.vertexOffset === object.vertexOffset &&
      entry.vertexCount === object.vertexCount && entry.viewCulled === object.viewCulled &&
      entry.castShadow === object.castShadow && entry.receiveShadow === object.receiveShadow &&
      entry.staticShadow === object.staticShadow &&
      entry.overlay === object.overlay && entry.overlayOrder === object.overlayOrder &&
      Object.is(entry.overlayBiasSlope, biasSlope) && Object.is(entry.overlayBiasUnits, biasUnits) &&
      entry.renderPass === object.renderPass && entry.derived === object._renderPassDerived &&
      entry.geometryRevision === object.geometryRevision && entry.rigid === object._rigidImportedBatch &&
      entry.crowd === object._crowdBatch && entry.crowdMotion === object.crowdMotion &&
      entry.instanceCount === object.instanceCount && entry.retained === object.retainedGeometry &&
      entry.mirrored === scenePlannerMeshMirrored(object);
  }

  function scenePlannerMeshDigest(object) {
    const owner = object.resourceOwner;
    if (!owner || typeof owner !== "object") {
      return scenePlannerHashMeshObjectFields(2166136261 >>> 0, object);
    }
    let entry = scenePlannerMeshDigests.get(owner);
    if (entry !== undefined && scenePlannerMeshDigestFresh(entry, object)) {
      scenePlannerTelemetryState.retainedHashFastPaths += 1;
      return entry.digest;
    }
    const digest = scenePlannerHashMeshObjectFields(2166136261 >>> 0, object);
    if (entry === undefined) {
      entry = {};
      scenePlannerMeshDigests.set(owner, entry);
    }
    entry.id = object.id; entry.kind = object.kind; entry.materialIndex = object.materialIndex;
    entry.vertexOffset = object.vertexOffset; entry.vertexCount = object.vertexCount;
    entry.viewCulled = object.viewCulled; entry.castShadow = object.castShadow;
    entry.receiveShadow = object.receiveShadow; entry.renderPass = object.renderPass;
    entry.staticShadow = object.staticShadow;
    entry.overlay = object.overlay; entry.overlayOrder = object.overlayOrder;
    entry.overlayBiasSlope = scenePlannerOverlayBiasSlope(object);
    entry.overlayBiasUnits = scenePlannerOverlayBiasUnits(object);
    entry.derived = object._renderPassDerived; entry.geometryRevision = object.geometryRevision;
    entry.rigid = object._rigidImportedBatch; entry.crowd = object._crowdBatch;
    entry.crowdMotion = object.crowdMotion; entry.instanceCount = object.instanceCount;
    entry.retained = object.retainedGeometry;
    entry.mirrored = scenePlannerMeshMirrored(object);
    entry.digest = digest;
    return digest;
  }

  function scenePlannerHashMeshObject(hash, object) {
    if (object && object.retainedGeometry) {
      return scenePlannerHashNumber(hash, scenePlannerMeshDigest(object));
    }
    return scenePlannerHashMeshObjectFields(hash, object);
  }

  function scenePlannerHashMeshObjectFields(hash, object) {
    hash = scenePlannerHashString(hash, object && object.id || "");
    hash = scenePlannerHashString(hash, object && object.kind || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.materialIndex, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.vertexOffset, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.vertexCount, 0));
    // depthCenter is not hashed: only the translucent passes read it, and a
    // cache hit re-sorts them from the current records (see
    // prepareScenePBRPasses). viewCulled still is, because it decides which
    // records the passes contain.
    hash = scenePlannerHashNumber(hash, object && object.viewCulled ? 1 : 0);
    hash = scenePlannerHashNumber(hash, object && object.castShadow ? 1 : 0);
    hash = scenePlannerHashNumber(hash, object && object.receiveShadow ? 1 : 0);
    hash = scenePlannerHashNumber(hash, object && object.staticShadow ? 1 : 0);
    hash = scenePlannerHashString(hash, object && typeof object.overlay === "string" ? object.overlay : "");
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.overlayOrder, 0));
    if (object && object.overlay === "bias" && object.overlayBias && typeof object.overlayBias === "object") {
      hash = scenePlannerHashNumber(hash, sceneNumber(object.overlayBias.slope, -2));
      hash = scenePlannerHashNumber(hash, sceneNumber(object.overlayBias.units, -2000));
    }
    // Pass routing and derived provenance participate in the signature so a
    // raw/derived override toggle on an unchanged material cannot reuse a
    // stale prepared bucket — before the retained fast-path return.
    hash = scenePlannerHashString(hash, object && typeof object.renderPass === "string" ? object.renderPass : "");
    hash = scenePlannerHashNumber(hash, object && object._renderPassDerived === true ? 1 : 0);
    if (object && object.retainedGeometry) {
      scenePlannerTelemetryState.retainedHashFastPaths += 1;
      hash = scenePlannerHashString(hash, String(object.geometryRevision == null ? 0 : object.geometryRevision));
      // Early rigid cohorts keep opaque pass membership stable while their
      // current transform stream changes. The cache-hit path refreshes PBR
      // buckets with records from the current bundle, so hashing every row
      // would only recreate the per-instance planner work batching removes.
      if (object._rigidImportedBatch === true) {
        return scenePlannerHashNumber(hash, sceneNumber(object.instanceCount, 0));
      }
      // A crowd batch record is stable while agents move. Its membership
      // count and draw mode shape the passes; its revision changes whenever an
      // agent's pose or motion does and only the renderer reads it.
      if (object._crowdBatch === true) {
        hash = scenePlannerHashNumber(hash, object.crowdMotion === true ? 1 : 0);
        return scenePlannerHashNumber(hash, sceneNumber(object.instanceCount, 0));
      }
      // Retained geometry is immutable between explicit revisions, so hashing
      // every position/normal/UV on every animated frame would recreate the
      // exact O(vertices) cost the retained path removes. Whether the model
      // matrix mirrors the mesh is the only geometry state the passes use.
      return scenePlannerHashNumber(hash, scenePlannerMeshMirrored(object));
    }
    return scenePlannerHashMeshVertices(hash, object && object.vertices);
  }

  function scenePlannerHashLineObject(hash, object) {
    hash = scenePlannerHashString(hash, object && object.id || "");
    hash = scenePlannerHashString(hash, object && object.kind || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.materialIndex, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.vertexOffset, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.vertexCount, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(object && object.depthCenter, 0));
    hash = scenePlannerHashNumber(hash, object && object.static ? 1 : 0);
    hash = scenePlannerHashNumber(hash, object && object.viewCulled ? 1 : 0);
    // Line passes follow the same derived-marker routing; hash the pass and
    // marker so toggling the override invalidates prepared buckets.
    hash = scenePlannerHashString(hash, object && typeof object.renderPass === "string" ? object.renderPass : "");
    return scenePlannerHashNumber(hash, object && object._renderPassDerived === true ? 1 : 0);
  }

  function scenePlannerDetailSnapshot(value, depth) {
    if (value === null || typeof value !== "object" || depth >= 8) return value;
    if (Array.isArray(value)) {
      const copy = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) copy[i] = scenePlannerDetailSnapshot(value[i], depth + 1);
      return copy;
    }
    const copy = {};
    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) copy[key] = scenePlannerDetailSnapshot(value[key], depth + 1);
    }
    return copy;
  }

  function scenePlannerDetailMatchesSnapshot(value, snapshot, depth) {
    if (value === null || typeof value !== "object" || depth >= 8) return value === snapshot;
    if (Array.isArray(value)) {
      if (!Array.isArray(snapshot) || value.length !== snapshot.length) return false;
      for (let i = 0; i < value.length; i += 1) {
        if (!scenePlannerDetailMatchesSnapshot(value[i], snapshot[i], depth + 1)) return false;
      }
      return true;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    let count = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      count += 1;
      if (!Object.prototype.hasOwnProperty.call(snapshot, key) || !scenePlannerDetailMatchesSnapshot(value[key], snapshot[key], depth + 1)) return false;
    }
    let snapshotCount = 0;
    for (const key in snapshot) if (Object.prototype.hasOwnProperty.call(snapshot, key)) snapshotCount += 1;
    return count === snapshotCount;
  }

  function scenePlannerHashDetailValue(hash, value, depth) {
    if (depth >= 12) return scenePlannerHashString(hash, "depth");
    if (value === null) return scenePlannerHashString(hash, "null");
    if (value === undefined) return scenePlannerHashString(hash, "undefined");
    if (typeof value === "number") return scenePlannerHashNumber(hash, value);
    if (typeof value === "string") return scenePlannerHashString(hash, value);
    if (typeof value === "boolean") return scenePlannerHashNumber(hash, value ? 1 : 0);
    if (Array.isArray(value)) {
      hash = scenePlannerHashNumber(hash, value.length);
      for (let i = 0; i < value.length; i += 1) hash = scenePlannerHashDetailValue(hash, value[i], depth + 1);
      return hash;
    }
    if (typeof value === "object") {
      const keys = Object.keys(value).sort();
      hash = scenePlannerHashNumber(hash, keys.length);
      for (const key of keys) {
        hash = scenePlannerHashString(hash, key);
        hash = scenePlannerHashDetailValue(hash, value[key], depth + 1);
      }
      return hash;
    }
    return scenePlannerHashString(hash, String(value));
  }

  const scenePlannerDetailFingerprintCache = new WeakMap();

  function scenePlannerDetailFingerprint(detail) {
    if (!detail || typeof detail !== "object") return 0;
    const cached = scenePlannerDetailFingerprintCache.get(detail);
    if (cached && scenePlannerDetailMatchesSnapshot(detail, cached.snapshot, 0)) return cached.hash;
    const hash = scenePlannerHashDetailValue(2166136261 >>> 0, detail, 0);
    scenePlannerDetailFingerprintCache.set(detail, { snapshot: scenePlannerDetailSnapshot(detail, 0), hash });
    return hash;
  }

  function scenePlannerHashMaterial(hash, material) {
    if (material && material.detail) hash = scenePlannerHashNumber(hash, scenePlannerDetailFingerprint(material.detail));
    if (material && material.neuralBRDF) hash = scenePlannerHashString(hash, material.neuralBRDF);
    if (material && (material.diffuseTransmission || material.diffuseTransmissionColor || material.diffuseTransmissionMap || material.diffuseTransmissionColorMap)) {
      hash = scenePlannerHashString(hash, String(material.diffuseTransmission ?? 0));
      hash = scenePlannerHashAny(hash, material.diffuseTransmissionColor, 0);
      hash = scenePlannerHashString(hash, material.diffuseTransmissionMap || "");
      hash = scenePlannerHashString(hash, material.diffuseTransmissionColorMap || "");
    }
    if (material && (material.ormMap || material.heightMap || material.parallaxScale)) {
      hash = scenePlannerHashString(hash, material.ormMap || "");
      hash = scenePlannerHashString(hash, material.heightMap || "");
      hash = scenePlannerHashNumber(hash, sceneNumber(material.parallaxScale, 0));
    }
    // Historical shortcut: if a material has a stable `key`, hash only the key
    // to avoid churn on unrelated fields. But that also excluded `color`/
    // `opacity`/`emissive`/`roughness`/`metalness`/`texture` from the hash —
    // which is wrong when CSS var resolution rewrites those fields per-bucket
    // (m31labs palette swap: every 30 min, new hex colors resolved from
    // --galaxy-* vars). Downstream the prepared-scene signature matched and
    // `lastPrepared.passes` was reused with the previous bucket's baked
    // colors, leaving the canvas visually frozen despite the IR updating.
    // Hash the identity prefix AND the resolved appearance so signature
    // invalidation catches palette rewrites on keyed materials too.
    if (material && material.key) {
      hash = scenePlannerHashString(hash, material.key);
    }
    hash = scenePlannerHashString(hash, material && material.kind || "");
    hash = scenePlannerHashString(hash, material && material.color || "");
    hash = scenePlannerHashString(hash, material && material.texture || "");
    hash = scenePlannerHashString(hash, material && material.blendMode || "");
    hash = scenePlannerHashString(hash, material && material.renderPass || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(material && material.opacity, 1));
    hash = scenePlannerHashNumber(hash, sceneNumber(material && material.emissive, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(material && material.roughness, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(material && material.metalness, 0));
    hash = scenePlannerHashString(hash, String(sceneBool(material && material.unlit, false)));
    // Authored ior drives the dielectric F0 uniform; hash it explicitly so
    // material records without a stable profile key still invalidate the
    // prepared-scene signature when it changes.
    hash = scenePlannerHashNumber(hash, sceneNumber(material && material.ior, 1.5));
    // Authored specular factors drive the specular F0/F90 uniforms; hash
    // them normalized (so omitted values hash identically to their hard
    // defaults) and at full precision — the shared *1000 number
    // quantization would collapse close factors like .5 vs .500001 — so
    // material records, with or without a stable profile key, invalidate
    // the prepared-scene signature when they change.
    hash = scenePlannerHashString(hash, scenePlannerSpecularFactorText(sceneNormalizeMaterialSpecularIntensity(material && material.specularIntensity, 1)));
    hash = scenePlannerHashString(hash, scenePlannerSpecularFactorText(sceneNormalizeMaterialSpecularColor(material && material.specularColor, null)));
    // Normalized alpha cutoff feeds planner profile preparation; hash it
    // via the existing normalizer so omitted and explicit null both hash
    // as the disabled state (matching at the finalized profile level),
    // disabled stays distinct from an explicit 0, and the exact string
    // serialization keeps .3 and .3000001 distinct even when the material
    // has a stable key. The shared *1000 quantization would collapse
    // these cases.
    hash = scenePlannerHashString(hash, scenePlannerAlphaCutoffText(sceneNormalizeMaterialAlphaCutoff(material && material.alphaCutoff)));
    // Derived-vs-authored routing provenance changes pass routing
    // behavior; include it so otherwise-identical profiles never share a
    // prepared-scene signature.
    hash = scenePlannerHashString(hash, String(material && material._blendModeDerived === true));
    hash = scenePlannerHashString(hash, String(material && material._renderPassDerived === true));
    return scenePlannerHashNumber(hash, material && material.wireframe ? 1 : 0);
  }

  function scenePlannerHashLight(hash, light) {
    hash = scenePlannerHashString(hash, light && light.id || "");
    hash = scenePlannerHashString(hash, light && light.kind || "");
    hash = scenePlannerHashString(hash, light && light.color || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.intensity, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.x, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.y, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.z, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.directionX, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.directionY, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.directionZ, 0));
    hash = scenePlannerHashNumber(hash, light && light.castShadow ? 1 : 0);
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.shadowSize, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.range, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.decay, 2));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.angle, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.penumbra, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.width, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.height, 0));
    hash = scenePlannerHashString(hash, light && light.groundColor || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.shadowBias, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(light && light.shadowCascades, 0));
    return scenePlannerHashNumber(hash, sceneNumber(light && light.shadowSoftness, 0));
  }

  function scenePlannerHashFloatArray(hash, values, maxItems) {
    if (!values || typeof values.length !== "number") {
      return scenePlannerHashNumber(hash, 0);
    }
    const length = Math.max(0, Math.floor(sceneNumber(values.length, 0)));
    hash = scenePlannerHashNumber(hash, length);
    const limit = maxItems && maxItems > 0 ? Math.min(length, maxItems) : length;
    for (let i = 0; i < limit; i += 1) {
      hash = scenePlannerHashNumber(hash, sceneNumber(values[i], 0));
    }
    if (limit < length) {
      hash = scenePlannerHashNumber(hash, sceneNumber(values[length - 1], 0));
    }
    return hash;
  }

  // Per-vertices-object memo of the content-only hash computed below,
  // independent of any caller's rolling hash seed. normalizeSceneObject's
  // sceneNormalizeMeshVertexDataCached (10-runtime-scene-core.ts) hands
  // back the exact same normalized `vertices` object across ticks whenever
  // the raw authored payload is unchanged, so most non-retained meshes
  // present the same object reference frame after frame while only their
  // transform or pose moves. Without this memo, scenePlannerHashMeshVertices
  // re-walked every position/normal/UV float on every one of those frames,
  // even though the geometry itself never changed.
  //
  // Only immutable, revisioned geometry promises unchanged content.
  // Mutable arrays and dynamic geometry always need a fresh scan.

  const sceneVertexContentHashCache = new WeakMap();
  const SCENE_VERTEX_CONTENT_HASH_SEED = 2166136261 >>> 0;

  function sceneVertexContentHash(vertices) {
    const reusable = vertices.immutable === true && vertices.dynamic !== true &&
      Number.isSafeInteger(vertices.revision) && vertices.revision >= 0;
    const cached = reusable ? sceneVertexContentHashCache.get(vertices) : null;
    if (cached && cached.revision === vertices.revision) {
      return cached.value;
    }
    scenePlannerTelemetryState.fullVertexHashScans += 1;
    let contentHash = SCENE_VERTEX_CONTENT_HASH_SEED;
    contentHash = scenePlannerHashNumber(contentHash, sceneNumber(vertices.count, 0));
    contentHash = scenePlannerHashFloatArray(contentHash, vertices.positions, 0);
    contentHash = scenePlannerHashFloatArray(contentHash, vertices.normals, 0);
    contentHash = scenePlannerHashFloatArray(contentHash, vertices.uvs, 0);
    // The authored index stream is part of the geometry identity: swapping
    // topology without touching attributes must still invalidate the hash.
    const indices = vertices.indices;
    if (indices instanceof Uint32Array && indices.length > 0) {
      contentHash = scenePlannerHashNumber(contentHash, indices.length);
      for (let i = 0; i < indices.length; i += 1) {
        contentHash = scenePlannerHashNumber(contentHash, indices[i]);
      }
    } else {
      contentHash = scenePlannerHashNumber(contentHash, 0);
    }
    if (reusable) {
      sceneVertexContentHashCache.set(vertices, { revision: vertices.revision, value: contentHash });
    }
    return contentHash;
  }

  function scenePlannerHashMeshVertices(hash, vertices) {
    if (!vertices || typeof vertices !== "object") {
      return scenePlannerHashNumber(hash, 0);
    }
    // Custom attribute streams are deliberately NOT hashed per-value here.
    // sceneNormalizeCustomAttributes only accepts custom streams when the
    // geometry is immutable, non-dynamic, and revision-pinned, and
    // scenePlannerHashMeshObject already hashes object.geometryRevision.
    // Any change to a custom stream must therefore bump the revision, so
    // scanning every name/itemSize/data value here would duplicate identity
    // work already covered by the contract.
    return scenePlannerHashNumber(hash, sceneVertexContentHash(vertices));
  }

  function scenePlannerHashPointsEntry(hash, entry) {
    hash = scenePlannerHashString(hash, entry && entry.id || "");
    hash = scenePlannerHashString(hash, entry && entry.material || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.count, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.materialIndex, 0));
    hash = scenePlannerHashString(hash, entry && entry.blendMode || "");
    hash = scenePlannerHashNumber(hash, entry && entry.depthWrite === false ? 0 : 1);
    return scenePlannerHashNumber(hash, entry && entry.viewCulled ? 1 : 0);
  }

  function scenePlannerHashInstancedEntry(hash, entry) {
    hash = scenePlannerHashString(hash, entry && entry.id || "");
    hash = scenePlannerHashString(hash, entry && entry.kind || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.size, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.width, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.height, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.depth, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.radius, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.radiusTop, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.radiusBottom, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.tube, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.segments, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.radialSegments, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.tubularSegments, 0));
    hash = scenePlannerHashString(hash, entry && entry.material || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.count, 0));
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.materialIndex, 0));
    hash = scenePlannerHashString(hash, entry && entry.blendMode || "");
    hash = scenePlannerHashString(hash, entry && entry.overlay || "");
    if (entry && entry.vertices) {
      hash = scenePlannerHashMeshVertices(hash, entry.vertices);
    }
    return scenePlannerHashNumber(hash, entry && entry.depthWrite === false ? 0 : 1);
  }

  function scenePlannerHashComputeEntry(hash, entry) {
    hash = scenePlannerHashString(hash, entry && entry.id || "");
    hash = scenePlannerHashNumber(hash, sceneNumber(entry && entry.count, 0));
    hash = scenePlannerHashString(hash, entry && entry.kind || "");
    return scenePlannerHashString(hash, entry && entry.material && entry.material.blendMode || "");
  }

  function scenePlannerHashArrayShape(hash, value) {
    hash = scenePlannerHashNumber(hash, arrayLength(value));
    if (value && typeof value === "object") {
      hash = scenePlannerHashString(hash, Array.isArray(value) ? "array" : "typed");
    }
    return hash;
  }

  function scenePlannerHashAny(hash, value, depth) {
    if (value == null) {
      return scenePlannerHashString(hash, "null");
    }
    const valueType = typeof value;
    if (valueType === "number") {
      return scenePlannerHashNumber(hash, value);
    }
    if (valueType === "string" || valueType === "boolean") {
      return scenePlannerHashString(hash, String(value));
    }
    if (valueType !== "object" || depth > 5) {
      return scenePlannerHashString(hash, valueType);
    }
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      return scenePlannerHashArraySample(hash, value);
    }
    if (Array.isArray(value)) {
      hash = scenePlannerHashString(hash, "array");
      hash = scenePlannerHashNumber(hash, value.length);
      const length = value.length;
      if (length <= 64) {
        for (let index = 0; index < length; index += 1) {
          hash = scenePlannerHashAny(hash, value[index], depth + 1);
        }
      } else {
        for (let index = 0; index < 16; index += 1) {
          hash = scenePlannerHashAny(hash, value[index], depth + 1);
        }
        hash = scenePlannerHashAny(hash, value[Math.floor(length / 2)], depth + 1);
        for (let index = Math.max(16, length - 16); index < length; index += 1) {
          hash = scenePlannerHashAny(hash, value[index], depth + 1);
        }
      }
      return hash;
    }
    const keys = Object.keys(value).filter(function(key) {
      return key && key.charAt(0) !== "_" && typeof value[key] !== "function";
    }).sort();
    hash = scenePlannerHashString(hash, "object");
    hash = scenePlannerHashNumber(hash, keys.length);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      hash = scenePlannerHashString(hash, key);
      hash = scenePlannerHashAny(hash, value[key], depth + 1);
    }
    return hash;
  }

  function scenePlannerHashArraySample(hash, value) {
    const length = arrayLength(value);
    hash = scenePlannerHashString(hash, "typed");
    hash = scenePlannerHashNumber(hash, length);
    if (length === 0) {
      return hash;
    }
    const step = Math.max(1, Math.floor(length / 32));
    for (let index = 0; index < length; index += step) {
      hash = scenePlannerHashNumber(hash, sceneNumber(value[index], 0));
    }
    if ((length - 1) % step !== 0) {
      hash = scenePlannerHashNumber(hash, sceneNumber(value[length - 1], 0));
    }
    return hash;
  }

  function scenePlannerHashNumber(hash, value) {
    // A finite number is the hot case: skip the Number() coercion.
    const scaled = Math.round((typeof value === "number" && value - value === 0 ? value : sceneNumber(value, 0)) * 1000);
    hash ^= scaled;
    return Math.imul(hash, 16777619) >>> 0;
  }

  function scenePlannerHashString(hash, value) {
    return sceneContentHashString(hash, value);
  }

  // Exact serialization for specular factor fields: numbers serialize
  // losslessly via String(), so close values (.5 vs .500001, per-channel
  // 1 vs 1.0000001) always produce different hash input. Color triples
  // serialize component-wise; CSS var text and other strings hash as-is;
  // anything non-numeric hashes as invalid.
  function scenePlannerExactNumberText(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value === "string" && value.trim() !== "") {
      const number = Number(value);
      if (Number.isFinite(number)) {
        return String(number);
      }
    }
    return "invalid";
  }

  function scenePlannerSpecularFactorText(value) {
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value) || (
      typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value)
    )) {
      let text = "";
      for (let index = 0; index < value.length; index += 1) {
        text += (index ? ":" : "") + scenePlannerExactNumberText(value[index]);
      }
      return text;
    }
    return scenePlannerExactNumberText(value);
  }

  function arrayLength(value) {
    return value && typeof value.length === "number" ? value.length : 0;
  }
