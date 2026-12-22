  function sceneFallbackString(source, base, key) {
    return typeof source[key] === "string" ? source[key] : (typeof base[key] === "string" ? base[key] : "");
  }

  function sceneFallbackNumber(source, base, key, fallback) {
    return sceneNumber(source[key], sceneNumber(base[key], fallback));
  }

  function sceneHasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function sceneBoolFallback(source, base, key, fallback) {
    return sceneBool(sceneHasOwn(source, key) ? source[key] : base[key], fallback);
  }

  function sceneCSSVarReference(value) {
    return typeof value === "string" && /^var\(\s*--[-_a-zA-Z0-9]+\s*(?:,|\))/.test(value.trim());
  }

  // Fixed-rate water clock shared by WebGL and WebGPU. Kept after the
  // runtime-utils extraction boundary so non-Scene3D routes do not download
  // water simulation policy.
  function sceneWaterResetClock(clock, nowMS, active, paused) {
    var state = clock && typeof clock === "object" ? clock : {};
    var now = Number(nowMS);
    state.lastNowMS = Number.isFinite(now) ? now : 0;
    state.accumulatorMS = 0;
    state.anchored = false;
    state.active = Boolean(active);
    state.paused = Boolean(paused);
    state.ticks = 0;
    state.substeps = 0;
    state.dropped = 0;
    state.deltaSeconds = 0;
    state.reset = true;
    if (!Number.isFinite(Number(state.tickSeq))) state.tickSeq = 0;
    if (!Number.isFinite(Number(state.solverSubstepSeq))) state.solverSubstepSeq = 0;
    if (!Number.isFinite(Number(state.droppedTicks))) state.droppedTicks = 0;
    return state;
  }

  function sceneWaterAdvanceClock(clock, nowMS, active, paused, options) {
    var state = clock && typeof clock === "object" ? clock : {};
    var opts = options && typeof options === "object" ? options : {};
    var simulationHz = Math.max(1, Math.min(240, sceneNumber(opts.simulationHz, 60)));
    var maxCatchUpTicks = Math.max(0, Math.min(8, Math.floor(sceneNumber(opts.maxCatchUpTicks, 2))));
    var solverSubsteps = Math.max(1, Math.min(8, Math.floor(sceneNumber(opts.solverSubsteps, 2))));
    var tickMS = 1000 / simulationHz;
    var now = Number(nowMS);

    state.simulationHz = simulationHz;
    state.maxCatchUpTicks = maxCatchUpTicks;
    state.solverSubstepsPerTick = solverSubsteps;
    state.tickMS = tickMS;
    state.tickSeconds = 1 / simulationHz;
    state.ticks = 0;
    state.substeps = 0;
    state.dropped = 0;
    state.deltaSeconds = 0;
    state.reset = false;
    if (!Number.isFinite(Number(state.tickSeq))) state.tickSeq = 0;
    if (!Number.isFinite(Number(state.solverSubstepSeq))) state.solverSubstepSeq = 0;
    if (!Number.isFinite(Number(state.droppedTicks))) state.droppedTicks = 0;

    var running = Boolean(active) && !Boolean(paused);
    if (!running || !Number.isFinite(now)) return sceneWaterResetClock(state, now, active, paused);
    var lastNow = Number(state.lastNowMS);
    if (!state.anchored || !Number.isFinite(lastNow) || state.active === false || state.paused === true) {
      sceneWaterResetClock(state, now, true, false);
      state.anchored = true;
      return state;
    }
    if (now < lastNow) {
      sceneWaterResetClock(state, now, true, false);
      state.anchored = true;
      return state;
    }

    var accumulatedMS = Math.max(0, sceneNumber(state.accumulatorMS, 0)) + Math.max(0, now - lastNow);
    state.lastNowMS = now;
    state.active = true;
    state.paused = false;
    var wholeTicks = Math.max(0, Math.floor((accumulatedMS + tickMS * 1e-9) / tickMS));
    var ticks = Math.min(wholeTicks, maxCatchUpTicks);
    var dropped = Math.max(0, wholeTicks - ticks);
    accumulatedMS -= wholeTicks * tickMS;
    if (!(accumulatedMS >= 0) || accumulatedMS >= tickMS) accumulatedMS = 0;

    state.accumulatorMS = accumulatedMS;
    state.ticks = ticks;
    state.substeps = ticks * solverSubsteps;
    state.dropped = dropped;
    state.deltaSeconds = ticks * state.tickSeconds;
    state.tickSeq += ticks;
    state.solverSubstepSeq += state.substeps;
    state.droppedTicks += dropped;
    return state;
  }

  function sceneNumberOrCSSVar(value, fallback) {
    return sceneCSSVarReference(value) ? value.trim() : sceneNumber(value, fallback);
  }

  function sceneFiniteNonnegative(value, fallback) {
    const parsed = typeof value === "number"
      ? value
      : (typeof value === "string" && value.trim() ? Number(value) : NaN);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    const inherited = typeof fallback === "number"
      ? fallback
      : (typeof fallback === "string" && fallback.trim() ? Number(fallback) : NaN);
    return Number.isFinite(inherited) && inherited >= 0 ? inherited : 0;
  }

  function sceneNonnegativeNumberOrCSSVar(value, fallback) {
    if (sceneCSSVarReference(value)) return value.trim();
    if (sceneCSSVarReference(fallback)) return fallback.trim();
    return sceneFiniteNonnegative(value, fallback);
  }

  function sceneClampNumberOrCSSVar(value, fallback, min, max) {
    if (sceneCSSVarReference(value)) {
      return value.trim();
    }
    return Math.max(min, Math.min(max, sceneNumber(value, fallback)));
  }

  function defaultSceneObjects() {
    return [
      {
        kind: "cube",
        size: 1.8,
        x: -1.1,
        y: 0.3,
        z: 0,
        color: "#8de1ff",
        spinX: 0.42,
        spinY: 0.74,
        spinZ: 0.16,
      },
      {
        kind: "cube",
        size: 1.1,
        x: 1.6,
        y: -0.7,
        z: 1.4,
        color: "#ffd48f",
        spinX: -0.24,
        spinY: 0.48,
        spinZ: 0.12,
      },
    ];
  }

  function rawSceneObjects(props) {
    const scene = sceneProps(props);
    if (scene && Array.isArray(scene.objects)) {
      return scene.objects;
    }
    if (props && Array.isArray(props.objects)) {
      return props.objects;
    }
    if (sceneHasAuthoredRenderableContent(props)) {
      return [];
    }
    return defaultSceneObjects();
  }

  function sceneHasAuthoredRenderableContent(props) {
    const scene = sceneProps(props);
    const sources = scene ? [scene, props] : [props];
    const keys = [
      "models",
      "points",
      "instancedMeshes",
      "instancedGLBMeshes",
      "computeParticles",
      "computeGraphs",
      "waterSystems",
      "lines",
      "surfaces",
      "labels",
      "sprites",
      "ribbons",
      "deformables",
      "splats",
      "html",
      "htmlOverlays",
      "lights",
    ];
    for (const source of sources) {
      if (!source || typeof source !== "object") {
        continue;
      }
      for (const key of keys) {
        if (Array.isArray(source[key]) && source[key].length > 0) {
          return true;
        }
      }
    }
    return false;
  }

  function rawSceneArray(props, key) {
    const scene = sceneProps(props);
    if (scene && Array.isArray(scene[key])) {
      return scene[key];
    }
    return props && Array.isArray(props[key]) ? props[key] : [];
  }

  function rawSceneLabels(props) {
    return rawSceneArray(props, "labels");
  }

  function rawSceneSprites(props) {
    return rawSceneArray(props, "sprites");
  }

  function rawSceneRibbons(props) {
    return rawSceneArray(props, "ribbons");
  }

  // A ribbon is a camera-facing trail whose points a command replaces each
  // frame (scene/ribbon.go). Points stay as the wire value (base64 float32 or
  // an array); the ribbon chunk decodes them into one reused buffer. rev counts
  // point replacements so the renderer uploads only when they changed.
  function normalizeSceneRibbon(raw, index, fallback) {
    const item = raw && typeof raw === "object" ? raw : {};
    const current = fallback || {};
    const pick = function(key, def) { return sceneHasOwn(item, key) ? item[key] : (current[key] !== undefined ? current[key] : def); };
    const id = typeof item.id === "string" && item.id ? item.id : (typeof current.id === "string" && current.id ? current.id : "scene-ribbon-" + index);
    const alpha = function(key, def) { return Math.max(0, Math.min(1, sceneNumber(pick(key, def), def))); };
    const color = pick("color", "#ffffff");
    return {
      id,
      capacity: Math.max(2, Math.min(256, Math.floor(sceneNumber(pick("capacity", 8), 8)))),
      points: pick("points", ""),
      count: Math.max(0, Math.floor(sceneNumber(pick("count", 0), 0))),
      headWidth: Math.max(0, sceneNumber(pick("headWidth", 0), 0)),
      tailWidth: Math.max(0, sceneNumber(pick("tailWidth", 0), 0)),
      widthMode: pick("widthMode", "world") === "screen" ? "screen" : "world",
      headAlpha: alpha("headAlpha", 1),
      tailAlpha: alpha("tailAlpha", 0),
      color: typeof color === "string" && color ? color : "#ffffff",
      blend: pick("blend", "alpha") === "additive" ? "additive" : "alpha",
      overlay: sceneOverlayMode({ overlay: pick("overlay", "") }),
      overlayOrder: Math.floor(sceneNumber(pick("overlayOrder", 0), 0)),
      rev: (current.rev | 0) + 1,
    };
  }

  function sceneRibbons(props) {
    const list = rawSceneRibbons(props).map(function(entry, index) { return normalizeSceneRibbon(entry, index, null); });
    // The ribbon chunk is fetched the first time a scene declares a ribbon.
    // Until it arrives the renderers draw no ribbon.
    if (list.length > 0 && typeof window !== "undefined" && !window.__gosx_scene3d_ribbon_api && typeof ensureSceneGatedFeatureLoaded === "function") {
      ensureSceneGatedFeatureLoaded("ribbon", "gosxScene3dRibbonUrl", "", true).catch(function() {});
    }
    return list;
  }

  function sceneStateRibbons(state) {
    return state && state.ribbons ? Array.from(state.ribbons.values()) : [];
  }

  function sceneSplats(props) {
    const scene = sceneProps(props);
    const authored = (scene && Array.isArray(scene.splats) ? scene.splats : []).concat(
      props && Array.isArray(props.splats) ? props.splats : []
    );
    const nodes = scene && Array.isArray(scene.nodes) ? scene.nodes : (props && Array.isArray(props.nodes) ? props.nodes : []);
    const out = authored.map(function(entry, index) {
      const item = entry && typeof entry === "object" ? entry : {};
      return Object.assign({id: item.id || "scene-splat-" + index, transform: {}}, sceneCloneData(item));
    });
    for (const node of nodes) {
      if (!node || node.kind !== "splat") continue;
      const splat = node.splat && typeof node.splat === "object" ? node.splat : {};
      out.push(Object.assign({}, sceneCloneData(splat), {
        id: node.id || splat.id || "",
        transform: sceneCloneData(node.transform || splat.transform || {}),
      }));
    }
    if (out.length > 0 && typeof window !== "undefined" && typeof ensureSceneGatedFeatureLoaded === "function") {
      ensureSceneGatedFeatureLoaded("splat", "gosxScene3dSplatUrl", "", true).catch(function() {});
      if (out.some(function(entry) { return entry && entry.relight; })) {
        ensureSceneGatedFeatureLoaded("neural-ml", "gosxScene3dNeuralMlUrl", "", true).catch(function() {});
      }
    }
    return out;
  }

  function sceneDeformables(props) { const s = sceneProps(props); return (s && Array.isArray(s.deformables) ? s.deformables : (props && Array.isArray(props.deformables) ? props.deformables : [])).map(sceneCloneData); }

  function applySceneRibbonPointsCommand(state, objectID, data) {
    const entry = state && state.ribbons && state.ribbons.get(sceneObjectKey(objectID));
    if (!entry || !data || typeof data !== "object") return;
    // Replace in place: no new object, no normalization, no allocation.
    entry.points = data.points === undefined ? "" : data.points;
    entry.count = Math.max(0, Math.floor(sceneNumber(data.count, 0)));
    entry.rev = (entry.rev | 0) + 1;
  }

  function rawSceneHTML(props) {
    const scene = sceneProps(props);
    if (scene && Array.isArray(scene.html)) {
      return scene.html;
    }
    if (scene && Array.isArray(scene.htmlOverlays)) {
      return scene.htmlOverlays;
    }
    if (scene && Array.isArray(scene.htmls)) {
      return scene.htmls;
    }
    if (props && Array.isArray(props.html)) {
      return props.html;
    }
    return props && Array.isArray(props.htmlOverlays) ? props.htmlOverlays : [];
  }

  function rawSceneLights(props) {
    return rawSceneArray(props, "lights");
  }

  function rawSceneEnvironment(props) {
    const scene = sceneProps(props);
    if (scene && scene.environment && typeof scene.environment === "object") {
      return scene.environment;
    }
    return props && props.environment && typeof props.environment === "object" ? props.environment : null;
  }

  function rawSceneModels(props) {
    return rawSceneArray(props, "models");
  }

  function rawSceneInstancedGLBMeshes(props) {
    return rawSceneArray(props, "instancedGLBMeshes");
  }

  function rawScenePoints(props) {
    return rawSceneArray(props, "points");
  }

  function rawSceneInstancedMeshes(props) {
    return rawSceneArray(props, "instancedMeshes");
  }

  function rawSceneComputeParticles(props) {
    return rawSceneArray(props, "computeParticles");
  }

  function rawSceneWaterSystems(props) {
    return rawSceneArray(props, "waterSystems");
  }

  function rawSceneComputeGraphs(props) {
    return rawSceneArray(props, "computeGraphs");
  }

  function rawSceneMaterials(props) {
    return rawSceneArray(props, "materials");
  }

  function rawScenePostEffects(props) {
    const scene = sceneProps(props);
    if (scene && Array.isArray(scene.postEffects)) {
      return scene.postEffects;
    }
    if (scene && Array.isArray(scene.postFX)) {
      return scene.postFX;
    }
    if (props && Array.isArray(props.postEffects)) {
      return props.postEffects;
    }
    return props && Array.isArray(props.postFX) ? props.postFX : [];
  }

  function rawSceneAnimations(props) {
    return rawSceneArray(props, "animations");
  }

  function sceneProps(props) {
    return props && props.scene && typeof props.scene === "object" ? props.scene : null;
  }

  function sceneCloneData(value) {
    if (Array.isArray(value)) {
      return value.map(sceneCloneData);
    }
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      return typeof value.slice === "function" ? value.slice() : value;
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    const clone = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      clone[key] = sceneCloneData(value[key]);
    }
    return clone;
  }

  function sceneIsPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView && ArrayBuffer.isView(value));
  }

  function normalizeSceneMaterialCapabilityTier(value) {
    switch (String(value || "").trim().toLowerCase()) {
      case "constrained":
      case "balanced":
      case "full":
        return String(value).trim().toLowerCase();
      default:
        return "";
    }
  }

  function normalizeSceneMaterialVariantName(value) {
    const normalized = String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    switch (normalized) {
      case "full":
      case "balanced":
      case "constrained":
        return normalized;
      case "lowpower":
        return "lowPower";
      case "reduceddata":
        return "reducedData";
      case "coarsepointer":
        return "coarsePointer";
      default:
        return normalized;
    }
  }

  function sceneMaterialCapabilityVariantKeys(capability) {
    const caps = sceneIsPlainObject(capability) ? capability : {};
    const keys = [];
    const tier = normalizeSceneMaterialCapabilityTier(caps.tier);
    if (tier) {
      keys.push(tier);
    }
    if (caps.lowPower) {
      keys.push("lowPower");
    }
    if (caps.reducedData) {
      keys.push("reducedData");
    }
    if (caps.coarsePointer) {
      keys.push("coarsePointer");
    }
    return keys;
  }

  function sceneMaterialVariantForKey(variants, key) {
    if (!sceneIsPlainObject(variants)) {
      return null;
    }
    if (sceneIsPlainObject(variants[key])) {
      return variants[key];
    }
    const normalized = normalizeSceneMaterialVariantName(key);
    const names = Object.keys(variants);
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index];
      if (normalizeSceneMaterialVariantName(name) === normalized && sceneIsPlainObject(variants[name])) {
        return variants[name];
      }
    }
    return null;
  }

  function sceneMaterialRecordForCapability(raw, capability) {
    const source = sceneIsPlainObject(raw) ? raw : {};
    if (!sceneIsPlainObject(source.variants)) {
      return source;
    }
    const out = Object.assign({}, source);
    delete out.variants;
    const selected = [];
    const keys = sceneMaterialCapabilityVariantKeys(capability);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const variant = sceneMaterialVariantForKey(source.variants, key);
      if (!variant) {
        continue;
      }
      Object.assign(out, variant);
      selected.push(key);
    }
    if (selected.length) {
      out._variantKey = selected.join(",");
    }
    return out;
  }

  function sceneTransitionMetadataKey(key) {
    return key === "transition" || key === "inState" || key === "outState" || key === "live" || (typeof key === "string" && key.charAt(0) === "_");
  }

  function normalizeSceneEasing(value) {
    switch (String(value || "").trim().toLowerCase()) {
      case "linear":
        return "linear";
      case "ease-in":
        return "ease-in";
      case "ease-out":
        return "ease-out";
      case "ease-in-out":
        return "ease-in-out";
      default:
        return "";
    }
  }

  function normalizeSceneTransitionTiming(raw, fallback) {
    const base = sceneIsPlainObject(fallback) ? fallback : {};
    const source = sceneIsPlainObject(raw) ? raw : {};
    return {
      duration: Math.max(0, Math.round(sceneFallbackNumber(source, base, "duration", 0))),
      easing: normalizeSceneEasing(source.easing || base.easing),
    };
  }

  function normalizeSceneTransition(raw, fallback) {
    const base = sceneIsPlainObject(fallback) ? fallback : {};
    const source = sceneIsPlainObject(raw) ? raw : {};
    return {
      in: normalizeSceneTransitionTiming(source.in, base.in),
      out: normalizeSceneTransitionTiming(source.out, base.out),
      update: normalizeSceneTransitionTiming(source.update, base.update),
    };
  }

  function sceneNormalizeLive(value, fallback) {
    const source = Array.isArray(value) ? value : (Array.isArray(fallback) ? fallback : []);
    if (!source.length) {
      return [];
    }
    const seen = new Set();
    const out = [];
    for (let i = 0; i < source.length; i += 1) {
      const next = typeof source[i] === "string" ? source[i].trim() : "";
      if (!next || seen.has(next)) {
        continue;
      }
      seen.add(next);
      out.push(next);
    }
    return out;
  }

  function sceneNormalizeLifecycle(item, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const source = sceneIsPlainObject(item) ? item : {};
    const hasInState = sceneHasOwn(source, "inState");
    const hasOutState = sceneHasOwn(source, "outState");
    const hasLive = sceneHasOwn(source, "live");
    const result = {
      _transition: normalizeSceneTransition(source.transition, current._transition),
      _inState: sceneCloneData(hasInState ? source.inState : current._inState),
      _outState: sceneCloneData(hasOutState ? source.outState : current._outState),
      _live: sceneNormalizeLive(hasLive ? source.live : undefined, current._live),
    };
    if (typeof source.parentNode === "string" || typeof current.parentNode === "string") {
      result["parentNode"] = sceneFallbackString(source,current,"parentNode").trim();
    }
    return result;
  }


  function sceneLinePoint(value) {
    if (Array.isArray(value)) {
      return {
        x: sceneNumber(value[0], 0),
        y: sceneNumber(value[1], 0),
        z: sceneNumber(value[2], 0),
      };
    }
    const item = value && typeof value === "object" ? value : {};
    return {
      x: sceneNumber(item.x, 0),
      y: sceneNumber(item.y, 0),
      z: sceneNumber(item.z, 0),
    };
  }

  function sceneLinePoints(value) {
    const list = Array.isArray(value) ? value : [];
    return list.map(sceneLinePoint);
  }

  function sceneLineSegmentValue(value) {
    function sceneLineIndex(entry) {
      const index = Math.floor(sceneNumber(entry, -1));
      return Number.isFinite(index) ? index : -1;
    }
    if (Array.isArray(value)) {
      return [sceneLineIndex(value[0]), sceneLineIndex(value[1])];
    }
    const item = value && typeof value === "object" ? value : {};
    return [
      sceneLineIndex(item.from !== undefined ? item.from : item.a),
      sceneLineIndex(item.to !== undefined ? item.to : item.b),
    ];
  }

  function sceneLineSegments(value, pointCount) {
    const list = Array.isArray(value) ? value : [];
    const out = [];
    for (const item of list) {
      const pair = sceneLineSegmentValue(item);
      if (!Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) {
        continue;
      }
      if (pair[0] < 0 || pair[1] < 0 || pair[0] === pair[1]) {
        continue;
      }
      if (pair[0] >= pointCount || pair[1] >= pointCount) {
        continue;
      }
      out.push(pair);
    }
    if (out.length === 0 && pointCount > 1) {
      for (let index = 0; index + 1 < pointCount; index += 1) {
        out.push([index, index + 1]);
      }
    }
    return out;
  }

  // Validates an optional authored triangle index stream over count unique
  // vertices. Absent input returns null; malformed input returns undefined
  // so callers fail closed; valid input returns a fresh Uint32Array copy,
  // normalized once here.
  function sceneNormalizeMeshIndices(value, count) {
    if (value === undefined || value === null) return null;
    const source = value;
    if (typeof source !== "object" || typeof source.length !== "number") {
      return undefined;
    }
    const total = Math.floor(source.length);
    if (total < 3 || total % 3 !== 0) {
      return undefined;
    }
    const out = source instanceof Uint32Array ? source.slice() : new Uint32Array(total);
    for (let i = 0; i < total; i += 1) {
      const entry = Number(source[i]);
      if (!Number.isInteger(entry) || entry < 0 || entry >= count) {
        return undefined;
      }
      out[i] = entry;
    }
    return out;
  }

  // sceneTypedFloatArray stays in the base chunk even though the legacy
  // vertex-colour renderer (16e-scene-webgl-legacy.js) also calls it.
  function sceneTypedFloatArray(values) {
    if (values instanceof Float32Array) {
      return values;
    }
    const list = Array.isArray(values) ? values : [];
    const typed = new Float32Array(list.length);
    for (let i = 0; i < list.length; i += 1) {
      typed[i] = sceneNumber(list[i], 0);
    }
    return typed;
  }

  // Material fields that name the UV set an occlusion or emissive map reads.
  // Only the second set (1) is carried; the default stays absent so materials
  // that never use it keep their exact shape.
  function sceneMaterialUVSets(occlusion, emissive) {
    const out = {};
    if (occlusion === 1) out.occlusionTexCoord = 1;
    if (emissive === 1) out.emissiveTexCoord = 1;
    return out;
  }

  function sceneNormalizeMeshFloatArray(value, tupleSize) {
    const typed = sceneTypedFloatArray(value);
    const safeTupleSize = Math.max(1, Math.floor(sceneNumber(tupleSize, 1)));
    const count = Math.floor(typed.length / safeTupleSize);
    if (!count) {
      return new Float32Array(0);
    }
    if (typed.length === count * safeTupleSize) {
      return typed;
    }
    return typed.slice(0, count * safeTupleSize);
  }

  // Mirrors Go scene.ValidBufferAttributeName: shader identifier, never a
  // built-in stream name.
  const SCENE_CUSTOM_ATTRIBUTE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const SCENE_RESERVED_ATTRIBUTE_NAMES =
    "position positions normal normals uv uvs uv1 tangent tangents index indices skin skinIndex joints weights".split(" ");

  function sceneValidCustomAttributeName(name) {
    return typeof name === "string" &&
      SCENE_CUSTOM_ATTRIBUTE_NAME_RE.test(name) &&
      SCENE_RESERVED_ATTRIBUTE_NAMES.indexOf(name) < 0;
  }

  // Validates/normalizes optional custom float streams against a mesh vertex
  // count. Returns fresh Float32Array snapshots in sorted-name order;
  // malformed input or meshes outside the immutable/revisioned snapshot
  // contract return undefined so callers fail closed.
  function sceneNormalizeCustomAttributes(value, count, immutable, revision, dynamic) {
    if (value === undefined || value === null) {
      return null;
    }
    if (!sceneIsPlainObject(value) || !(immutable === true && revision !== null && dynamic !== true)) {
      return undefined;
    }
    const names = Object.keys(value).sort();
    if (names.length === 0) {
      return null;
    }
    // Null prototype: assigning out["__proto__"] on a plain {} would hit the
    // Object.prototype accessor and silently drop the JSON-parsed own key.
    const out = Object.create(null);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      if (!sceneValidCustomAttributeName(name)) {
        return undefined;
      }
      const entry = value[name];
      const itemSize = Number(sceneIsPlainObject(entry) ? entry.itemSize : NaN);
      const source = sceneIsPlainObject(entry) ? entry.data : null;
      if (!Number.isInteger(itemSize) || itemSize < 1 || itemSize > 4 ||
        ((source instanceof Float32Array) === false && !Array.isArray(source)) ||
        source.length !== count * itemSize) {
        return undefined;
      }
      const typed = new Float32Array(source);
      for (let j = 0; j < typed.length; j += 1) {
        if (!Number.isFinite(typed[j])) {
          return undefined;
        }
      }
      out[name] = { data: typed, itemSize };
    }
    return out;
  }

  function sceneMeshSnapshotAttribute(data, count, fallback, snapshot) {
    const length = count * fallback.length;
    if (data.length >= length) return data.slice(0, length);
    if (!snapshot) return new Float32Array(0);
    // Match the baked path's missing-attribute defaults once per immutable
    // snapshot, so ordinary untextured meshes can keep their geometry on GPU.
    const out = new Float32Array(length);
    for (let i = 0; i < length; i += fallback.length) out.set(fallback, i);
    return out;
  }

  function sceneNormalizeMeshVertexData(value) {
    const item = value && typeof value === "object" ? value : {};
    const positions = sceneNormalizeMeshFloatArray(item.positions, 3);
    if (!positions.length) {
      return null;
    }
    const inferredCount = Math.floor(positions.length / 3);
    const count = Math.max(0, Math.min(
      inferredCount,
      Math.floor(sceneNumber(item.count, inferredCount)),
    ));
    if (!count) {
      return null;
    }
    const normals = sceneNormalizeMeshFloatArray(item.normals, 3);
    const uvs = sceneNormalizeMeshFloatArray(item.uvs, 2);
    const tangents = sceneNormalizeMeshFloatArray(item.tangents, 4);
    const joints = sceneNormalizeMeshFloatArray(item.joints, 4);
    const weights = sceneNormalizeMeshFloatArray(item.weights, 4);
    // Malformed indexed geometry fails closed: nothing partial is published.
    const indices = sceneNormalizeMeshIndices(item.indices, count);
    if (indices === undefined) {
      return null;
    }
    // Malformed streams and out-of-contract meshes fail closed like indices.
    const revision = sceneHasOwn(item, "revision") &&
      Number.isFinite(Number(item.revision)) && Number(item.revision) >= 0
        ? Math.floor(Number(item.revision))
        : null;
    const snapshot = item.immutable === true && revision !== null && item.dynamic !== true;
    const attributes = sceneNormalizeCustomAttributes(
      item.attributes,
      count,
      item.immutable === true,
      revision,
      item.dynamic === true,
    );
    if (attributes === undefined) {
      return null;
    }
    return {
      positions: count * 3 === positions.length ? positions : positions.slice(0, count * 3),
      normals: sceneMeshSnapshotAttribute(normals, count, [0, 1, 0], snapshot),
      uvs: sceneMeshSnapshotAttribute(uvs, count, [0, 0], snapshot),
      // Optional second UV set (TEXCOORD_1) for occlusion and emissive maps.
      uvs1: item.uvs1 && item.uvs1.length >= count * 2 ? sceneNormalizeMeshFloatArray(item.uvs1, 2).slice(0, count * 2) : null,
      tangents: sceneMeshSnapshotAttribute(tangents, count, [1, 0, 0, 1], snapshot),
      joints: joints.length >= count * 4 ? joints.slice(0, count * 4) : new Float32Array(0),
      weights: weights.length >= count * 4 ? weights.slice(0, count * 4) : new Float32Array(0),
      indices: indices || null,
      attributes: attributes || null,
      count,
      // Snapshot contract, never inferred from typed-array identity.
      immutable: item.immutable === true,
      revision,
      dynamic: item.dynamic === true,
    };
  }

  // sceneNormalizeMeshVertexData re-walks positions/normals/uvs/tangents/
  // joints/weights/indices/attributes on every call. normalizeSceneObject
  // below calls it on every rehydration tick for every mesh object, even
  // when the caller re-supplied the exact same vertices payload object it
  // supplied last tick (the common case for a mesh whose geometry is not
  // changing that frame, only its transform). Cache the normalized result
  // per raw-payload identity so an unchanged reference skips the rework.
  // Only immutable, revisioned payloads promise stable content. Mutable
  // arrays must be normalized again even when their containing object is
  // reused. A revision bump forces a fresh normalize.
  const sceneMeshVertexDataCache = new WeakMap();
  const sceneInstancedVertexDataCache = new WeakMap();

  function sceneNormalizeInstancedVertexDataCached(value) {
    if (!value || typeof value !== "object") return null;
    const rawNorm = value.normals;
    const rawTan = value.tangents;
    const hasNorm = !!(rawNorm && typeof rawNorm.length === "number" && rawNorm.length >= 3);
    const hasTan = !!(rawTan && typeof rawTan.length === "number" && rawTan.length >= 4);
    const normalized = sceneNormalizeMeshVertexDataCached(value);
    if (!normalized || (hasNorm && hasTan)) return normalized;
    const reusable = normalized.immutable === true && normalized.dynamic !== true && normalized.revision !== null;
    const cached = reusable ? sceneInstancedVertexDataCache.get(value) : null;
    if (cached && cached.revision === normalized.revision) return cached.normalized;
    const out = {
      ...normalized,
      normals: hasNorm ? normalized.normals : new Float32Array(0),
      tangents: hasTan ? normalized.tangents : new Float32Array(0),
    };
    if (reusable) sceneInstancedVertexDataCache.set(value, { revision: normalized.revision, normalized: out });
    return out;
  }

  function sceneNormalizeMeshVertexDataCached(value) {
    if (!value || typeof value !== "object" || value.dynamic === true ||
        value.immutable !== true || !Number.isSafeInteger(value.revision) || value.revision < 0) {
      return sceneNormalizeMeshVertexData(value);
    }
    const cached = sceneMeshVertexDataCache.get(value);
    if (cached && cached.revision === value.revision) {
      return cached.normalized;
    }
    const normalized = sceneNormalizeMeshVertexData(value);
    sceneMeshVertexDataCache.set(value, { revision: value.revision, normalized });
    return normalized;
  }

  function sceneLineGeometryMetrics(points) {
    if (!Array.isArray(points) || points.length === 0) {
      return null;
    }
    let minX = points[0].x;
    let minY = points[0].y;
    let minZ = points[0].z;
    let maxX = points[0].x;
    let maxY = points[0].y;
    let maxZ = points[0].z;
    for (let i = 1; i < points.length; i += 1) {
      const point = points[i];
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      minZ = Math.min(minZ, point.z);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
      maxZ = Math.max(maxZ, point.z);
    }
    return {
      width: Math.max(0.0001, maxX - minX),
      height: Math.max(0.0001, maxY - minY),
      depth: Math.max(0.0001, maxZ - minZ),
      radius: Math.max(0.0001, Math.max(maxX - minX, maxY - minY, maxZ - minZ) / 2),
    };
  }

  function sceneNormalizeParentMatrix(value, fallback) {
    const source = value === undefined ? fallback : value;
    return source && source.length === 16 && sceneAffineDeterminant(source, 0) ? Array.from(source) : null;
  }


  function sceneMaterialString(item, current, key, routed) {
    const value = routed ? sceneObjectMaterialValue(item, key) : item[key];
    return typeof value === "string" ? value.trim() : (typeof current[key] === "string" ? current[key] : "");
  }

  function sceneNormalizedShaderFields(item, current, routed) {
    const value = (key, format = "") => {
      const fieldValue = routed ? sceneObjectMaterialValue(item, key) : item[key];
      if (!format) return fieldValue;
      if (typeof fieldValue !== "string") return typeof current[key] === "string" ? current[key] : "";
      return format === "backend" ? fieldValue.trim().toLowerCase() : format === "trim" ? fieldValue.trim() : fieldValue;
    };
    return {
      customVertex: value("customVertex", "text"),
      customFragment: value("customFragment", "text"),
      customVertexWGSL: value("customVertexWGSL", "text"),
      customFragmentWGSL: value("customFragmentWGSL", "text"),
      specularFragmentGLSL: value("specularFragmentGLSL", "text"),
      specularFragmentWGSL: value("specularFragmentWGSL", "text"),
      customUniforms: sceneIsPlainObject(value("customUniforms")) ? Object.assign({}, value("customUniforms")) : (sceneIsPlainObject(current.customUniforms) ? Object.assign({}, current.customUniforms) : null),
      shaderBackend: value("shaderBackend", "backend"),
      shaderLayout: sceneIsPlainObject(value("shaderLayout")) ? sceneCloneData(value("shaderLayout")) : (sceneIsPlainObject(current.shaderLayout) ? sceneCloneData(current.shaderLayout) : null),
      shaderSource: value("shaderSource", "trim"),
      shaderSourceFiles: sceneIsPlainObject(value("shaderSourceFiles")) ? sceneCloneData(value("shaderSourceFiles")) : (sceneIsPlainObject(current.shaderSourceFiles) ? sceneCloneData(current.shaderSourceFiles) : null),
    };
  }

  function sceneNormalizeSpecularAA(value) {
    if (!value || typeof value !== "object") return null;
    return { variance: clamp01(sceneNumber(value.variance, 0)), threshold: clamp01(sceneNumber(value.threshold, 0)) };
  }

  function sceneNormalizeMaterialLobes(item, current) {
    const out = {};
    for (const key of ["clearcoat", "clearcoatRoughness", "sheen", "sheenRoughness", "transmission", "diffuseTransmission", "iridescence", "anisotropy", "subsurface"]) {
      const val = sceneObjectMaterialValue(item, key);
      if (key === "sheenRoughness" && val === undefined && current.sheenRoughness === undefined) continue;
      const fallback = key === "sheenRoughness" ? 0.5 : 0;
      out[key] = sceneClampNumberOrCSSVar(val, sceneNumber(current[key], fallback), key === "anisotropy" ? -1 : 0, 1);
    }
    for (const key of ["thickness", "attenuationDistance", "dispersion", "iridescenceThicknessMin", "iridescenceThicknessMax"]) {
      const def = key === "iridescenceThicknessMin" ? 100 : (key === "iridescenceThicknessMax" ? 400 : 0);
      out[key] = Math.max(0, sceneNumber(sceneObjectMaterialValue(item, key), sceneNumber(current[key], def)));
    }
    out.clearcoatNormalScale = sceneNumber(sceneObjectMaterialValue(item, "clearcoatNormalScale"), sceneNumber(current.clearcoatNormalScale, 1));
    out.iridescenceIOR = Math.max(1, sceneNumber(sceneObjectMaterialValue(item, "iridescenceIOR"), sceneNumber(current.iridescenceIOR, 1.3)));
    out.anisotropyRotation = sceneNumber(sceneObjectMaterialValue(item, "anisotropyRotation"), sceneNumber(current.anisotropyRotation, 0));
    const aa = sceneObjectMaterialValue(item, "specularAA");
    out.specularAA = sceneNormalizeSpecularAA(aa === undefined ? current.specularAA : aa);
    for (const mkey of ["thicknessMap", "clearcoatRoughnessMap", "clearcoatNormalMap", "sheenColorMap", "sheenRoughnessMap", "transmissionMap", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "iridescenceThicknessMap", "anisotropyMap"]) {
      out[mkey] = sceneMaterialString(item, current, mkey, true);
    }
    const sc = sceneObjectMaterialValue(item, "sheenColor");
    if (sc !== undefined || current.sheenColor !== undefined) out.sheenColor = sceneCopyFiniteRGB(sc, current.sheenColor || [1, 1, 1]);
    const tint = sceneObjectMaterialValue(item, "diffuseTransmissionColor");
    if (tint !== undefined || current.diffuseTransmissionColor !== undefined) out.diffuseTransmissionColor = sceneCopyFiniteRGB(tint, current.diffuseTransmissionColor);
    out.attenuationColor = sceneCopyFiniteRGB(sceneObjectMaterialValue(item, "attenuationColor"), current.attenuationColor || [1, 1, 1]);
    return out;
  }

  // Overlay mode of an object, or "" (see scene.OverlayMode and 16c).
  /** @param {*} obj */
  function sceneOverlayMode(obj) {
    const mode = obj && obj.overlay;
    return mode === "always" || mode === "bias" ? mode : "";
  }

  // Provenance for the color-only fast path; eligibility is checked at patch time.
  const sceneColorPatchProvenance = new WeakSet();

  function normalizeSceneObject(object, index, fallback, primitives) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(object) ? object : {};
    const scaleSource = sceneIsPlainObject(item.scale) ? item.scale : (sceneIsPlainObject(current.scale) ? current.scale : null);
    const vertices = sceneNormalizeMeshVertexDataCached(item.vertices);
    const kind = normalizeSceneKind(item.kind || current.kind);
    const size = sceneFallbackNumber(item, current, "size", 1.2);
    const points = kind === "lines"
      ? sceneLinePoints(sceneHasOwn(item, "points") ? item.points : current.points)
      : [];
    const lineMetrics = kind === "lines" ? sceneLineGeometryMetrics(points) : null;
    const materialKind = normalizeSceneMaterialKind(sceneObjectMaterialKindValue(item) || current.materialKind);
    const materialColor = sceneObjectMaterialHasValue(item, "color") ? sceneObjectMaterialValue(item, "color") : current.color;
    const textureValue = sceneObjectMaterialHasValue(item, "texture") ? sceneObjectMaterialValue(item, "texture") : current.texture;
    const texture = typeof textureValue === "string" ? textureValue.trim() : "";
    const unlit = sceneBool(sceneObjectMaterialValue(item, "unlit"), sceneBool(current.unlit, false));
    const opacity = sceneClampNumberOrCSSVar(sceneObjectMaterialValue(item, "opacity"), sceneNumber(current.opacity, sceneDefaultMaterialOpacity(materialKind)), 0, 1);
    const numericOpacity = sceneNumber(opacity, sceneNumber(current.opacity, sceneDefaultMaterialOpacity(materialKind)));
    const maskCutoff = sceneNormalizeMaterialAlphaCutoff(
      sceneObjectMaterialValue(item, "alphaCutoff"), current.alphaCutoff);
    const maskOpaque = sceneMaterialMaskActive(maskCutoff) &&
      !sceneMaterialHasDirectAuthoredShaderValues(
        sceneEffectiveShaderValues(item, current, false));
    const rawBlendMode = sceneObjectBlendModeHasValue(item)
      ? sceneObjectBlendModeValue(item) : current.blendMode;
    const blendExplicit = sceneMaterialProfileBlendMode(rawBlendMode) !== "" &&
      sceneRoutedBlendExplicit(item, current, sceneObjectBlendModeHasValue(item));
    const blendMode = normalizeSceneMaterialBlendMode(
      blendExplicit ? rawBlendMode : "",
      materialKind,
      numericOpacity,
      maskOpaque,
    );
    const rawRenderPass = sceneObjectMaterialHasValue(item, "renderPass")
      ? sceneObjectMaterialValue(item, "renderPass") : current.renderPass;
    const passExplicit = sceneMaterialProfileRenderPass(rawRenderPass) !== "" &&
      sceneRoutedPassExplicit(item, current,
        sceneObjectMaterialHasValue(item, "renderPass"));
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const segmentSource = sceneHasOwn(item, "segments") ? item.segments : current.segments;
    const radialSegmentSource = sceneHasOwn(item, "radialSegments") ? item.radialSegments : current.radialSegments;
    const tubularSegmentSource = sceneHasOwn(item, "tubularSegments") ? item.tubularSegments : current.tubularSegments;
    const radius = sceneNumber(item.radius, sceneNumber(current.radius, lineMetrics ? lineMetrics.radius : (kind === "torus" ? 0.7 : (size / 2))));
    const radiusTop = Math.max(0, sceneFallbackNumber(item, current, "radiusTop", radius));
    const radiusBottom = Math.max(0, sceneFallbackNumber(item, current, "radiusBottom", radius));
    const normalized = {
      id: item.id || current.id || ("scene-object-" + index),
      kind,
      material: typeof item.material === "string" && item.material.trim() ? item.material.trim() : (typeof current.material === "string" ? current.material : ""),
      size,
      width: sceneFallbackNumber(item, current, "width", lineMetrics ? lineMetrics.width : size),
      height: sceneFallbackNumber(item, current, "height", lineMetrics ? lineMetrics.height : size),
      depth: sceneNumber(item.depth, sceneNumber(current.depth, kind === "plane" ? sceneNumber(item.height, size) : (lineMetrics ? lineMetrics.depth : size))),
      radius,
      radiusTop,
      radiusBottom,
      tube: Math.max(0.0001, sceneFallbackNumber(item, current, "tube", 0.3)),
      segments: scenePrimitiveSegmentResolution(segmentSource, kind === "sphere" || kind === "cylinder" || kind === "cone" ? 32 : 12, 3, 256),
      radialSegments: scenePrimitiveSegmentResolution(radialSegmentSource, 32, 3, 256),
      tubularSegments: scenePrimitiveSegmentResolution(tubularSegmentSource, 16, 3, 128),
      points,
      lineSegments: kind === "lines" ? sceneLineSegments(Array.isArray(item.lineSegments) ? item.lineSegments : (Array.isArray(current.lineSegments) ? current.lineSegments : item.segments), points.length) : [],
      vertices: vertices || current.vertices || null,
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      materialKind,
      color: typeof materialColor === "string" && materialColor ? materialColor : (typeof current.color === "string" && current.color ? current.color : "#8de1ff"),
      texture,
      unlit,
      opacity,
      emissive: sceneNonnegativeNumberOrCSSVar(
        sceneObjectMaterialValue(item, "emissive"),
        sceneNonnegativeNumberOrCSSVar(current.emissive, sceneDefaultMaterialEmissive(materialKind)),
      ),
      emissiveColor: sceneCopyFiniteRGB(sceneObjectMaterialValue(item, "emissiveColor"), current.emissiveColor),
      roughness: sceneNumberOrCSSVar(sceneObjectMaterialValue(item, "roughness"), sceneNumber(current.roughness, 0.5)),
      metalness: sceneNumberOrCSSVar(sceneObjectMaterialValue(item, "metalness"), sceneNumber(current.metalness, 0)),
      ior: sceneNormalizeMaterialIor(sceneObjectMaterialValue(item, "ior"), current.ior),
      normalScale: sceneNumber(sceneObjectMaterialValue(item, "normalScale"), sceneNumber(current.normalScale, 1)),
      normalUVScale: sceneNormalUVScale(sceneObjectMaterialValue(item, "normalUVScale"), current.normalUVScale),
      occlusionStrength: clamp01(sceneNumber(sceneObjectMaterialValue(item, "occlusionStrength"), sceneNumber(current.occlusionStrength, 1))),
      ...sceneMaterialUVSets(sceneObjectMaterialValue(item, "occlusionTexCoord") ?? current.occlusionTexCoord, sceneObjectMaterialValue(item, "emissiveTexCoord") ?? current.emissiveTexCoord),
      specularIntensity: sceneNormalizeMaterialSpecularIntensity(sceneObjectMaterialValue(item, "specularIntensity"), current.specularIntensity),
      specularColor: sceneNormalizeMaterialSpecularColor(sceneObjectMaterialValue(item, "specularColor"), current.specularColor),
      ...sceneNormalizeMaterialLobes(item, current),
      alphaCutoff: sceneNormalizeMaterialAlphaCutoff(sceneObjectMaterialValue(item, "alphaCutoff"), current.alphaCutoff),
      detail: sceneNormalizeDetail(sceneObjectMaterialValue(item, "detail") === undefined ? current.detail : sceneObjectMaterialValue(item, "detail")),
      normalMap: sceneMaterialString(item, current, "normalMap", true),
      roughnessMap: sceneMaterialString(item, current, "roughnessMap", true),
      metalnessMap: sceneMaterialString(item, current, "metalnessMap", true),
      occlusionMap: sceneMaterialString(item, current, "occlusionMap", true),
      ormMap: sceneMaterialString(item, current, "ormMap", true),
      heightMap: sceneMaterialString(item, current, "heightMap", true),
      neuralBRDF: sceneMaterialString(item, current, "neuralBRDF", true),
      parallaxScale: Math.max(0, Math.min(0.15, sceneFallbackNumber(item, current, "parallaxScale", 0))),
      emissiveMap: sceneMaterialString(item, current, "emissiveMap", true),
      textureDescriptors: normalizeSceneMaterialTextureDescriptors(
        sceneObjectMaterialValue(item, "textureDescriptors"),
        current.textureDescriptors, item,
      ),
      lineDash: sceneBool(sceneObjectMaterialHasValue(item, "lineDash") ? sceneObjectMaterialValue(item, "lineDash") : current.lineDash, false),
      dashSize: sceneNumber(sceneObjectMaterialValue(item, "dashSize"), sceneNumber(current.dashSize, 0)),
      gapSize: sceneNumber(sceneObjectMaterialValue(item, "gapSize"), sceneNumber(current.gapSize, 0)),
      ...sceneNormalizedShaderFields(item, current, true),
      blendMode,
      _blendModeDerived: !blendExplicit,
      _renderPassDerived: !passExplicit,
      renderPass: normalizeSceneMaterialRenderPass(
        passExplicit ? rawRenderPass : "",
        blendMode,
        numericOpacity,
        materialKind,
        maskOpaque,
      ),
      wireframe: sceneBool(
        sceneObjectMaterialHasValue(item, "wireframe") ? sceneObjectMaterialValue(item, "wireframe") : current.wireframe,
        materialKind !== "standard" && texture === "",
      ),
      interactive: sceneBoolFallback(item, current, "interactive", false),
      label: typeof item.label === "string" ? item.label.trim() : (typeof current.label === "string" ? current.label.trim() : ""),
      interactiveOrder: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "interactiveOrder", 0))),
      pickable: sceneBoolFallback(item, current, "interactive", false)
        ? true
        : (item.pickable !== undefined && item.pickable !== null ? sceneBool(item.pickable, false) : current.pickable),
      visible: sceneHasOwn(item, "visible")
        ? sceneBool(item.visible, true)
        : (sceneHasOwn(current, "visible") ? sceneBool(current.visible, true) : true),
      rotationX: sceneFallbackNumber(item, current, "rotationX", 0),
      rotationY: sceneFallbackNumber(item, current, "rotationY", 0),
      rotationZ: sceneFallbackNumber(item, current, "rotationZ", 0),
      scaleX: sceneNumber(item.scaleX, sceneNumber(scaleSource ? scaleSource.x : undefined, sceneNumber(current.scaleX, 1))),
      scaleY: sceneNumber(item.scaleY, sceneNumber(scaleSource ? scaleSource.y : undefined, sceneNumber(current.scaleY, 1))),
      scaleZ: sceneNumber(item.scaleZ, sceneNumber(scaleSource ? scaleSource.z : undefined, sceneNumber(current.scaleZ, 1))),
      parentMatrix: sceneNormalizeParentMatrix(item.parentMatrix, current.parentMatrix),
      spinX: sceneFallbackNumber(item, current, "spinX", 0),
      spinY: sceneFallbackNumber(item, current, "spinY", 0),
      spinZ: sceneFallbackNumber(item, current, "spinZ", 0),
      shiftX: sceneFallbackNumber(item, current, "shiftX", 0),
      shiftY: sceneFallbackNumber(item, current, "shiftY", 0),
      shiftZ: sceneFallbackNumber(item, current, "shiftZ", 0),
      driftSpeed: sceneFallbackNumber(item, current, "driftSpeed", 0),
      driftPhase: sceneFallbackNumber(item, current, "driftPhase", 0),
      // lineWidth: 0 means "use renderer default" (1.8px on the canvas world
      // fallback). Non-zero values come from scene.LinesGeometry.Width on the
      // Go side and flow into per-segment width buffers at bundle build time.
      lineWidth: sceneFallbackNumber(item, current, "lineWidth", 0),
      selected: sceneBoolFallback(item, current, "selected", false),
      // gizmoRing marks a TransformControls rotate-mode ring helper; the mount
      // layer flips its `visible` off Props.GizmoInputSignal at runtime (see
      // applyMountedSceneGizmoMode in 20-scene-mount.js).
      gizmoRing: sceneBoolFallback(item, current, "gizmoRing", false),
      // gizmoHelper/gizmoFormMode: this object is one piece of a
      // TransformControls live helper group. The mount layer hides the whole
      // group when the selection signal is empty, repositions it onto the
      // selected object's world transform, and shows only the piece whose
      // gizmoFormMode matches the active gizmo-mode signal (see
      // syncMountedSceneGizmoHelpers in 20-scene-mount.js).
      gizmoHelper: sceneBoolFallback(item, current, "gizmoHelper", false),
      gizmoFormMode: typeof item.gizmoFormMode === "string" && item.gizmoFormMode
        ? item.gizmoFormMode
        : (typeof current.gizmoFormMode === "string" ? current.gizmoFormMode : ""),
      _modelHidden: sceneHasOwn(item, "_modelHidden")
        ? sceneBool(item._modelHidden, false)
        : sceneBool(current._modelHidden, false),
      // qualityGroup: G2 QualityLadder layer tagging (see scene.Mesh.QualityGroup
      // / QualityRung.LayerGroups). Empty means unconditionally visible at
      // every rung — a ladder only gates objects that opted in. Read by the
      // mount layer's per-frame object filter (sceneFilterObjectsByQualityGroups
      // in 20-scene-mount.js), never here — this normalizer only carries the
      // tag through.
      qualityGroup: typeof item.qualityGroup === "string" && item.qualityGroup.trim()
        ? item.qualityGroup.trim()
        : (typeof current.qualityGroup === "string" ? current.qualityGroup : ""),
      outlineColor: typeof item.outlineColor === "string" && item.outlineColor ? item.outlineColor : (typeof current.outlineColor === "string" ? current.outlineColor : ""),
      outlineWidth: sceneFallbackNumber(item, current, "outlineWidth", 0),
      viewCulled: sceneBoolFallback(item, current, "viewCulled", false),
      castShadow: sceneBoolFallback(item, current, "castShadow", false),
      receiveShadow: sceneBoolFallback(item, current, "receiveShadow", false),
      // staticShadow: true moves the shadow into the static shadow layer (scene.Mesh.StaticShadow).
      staticShadow: sceneBoolFallback(item, current, "staticShadow", false),
      // planarReflection: false keeps this mesh out of the ocean's planar mirror (scene.Mesh.PlanarReflection). Every other mesh reflects.
      planarReflection: sceneBoolFallback(item, current, "planarReflection", true),
      doubleSided: sceneBoolFallback(item, current, "doubleSided", false),
      depthWrite: item.depthWrite !== undefined && item.depthWrite !== null ? sceneBool(item.depthWrite, true) : current.depthWrite,
      overlay: sceneOverlayMode(sceneHasOwn(item, "overlay") ? item : current),
      overlayOrder: sceneFallbackNumber(item, current, "overlayOrder", 0),
      lodGroup: typeof item.lodGroup === "string" && item.lodGroup ? item.lodGroup : (typeof current.lodGroup === "string" ? current.lodGroup : ""),
      lodLevel: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "lodLevel", 0))),
      lodMinDistance: Math.max(0, sceneFallbackNumber(item, current, "lodMinDistance", 0)),
      lodMaxDistance: Math.max(0, sceneFallbackNumber(item, current, "lodMaxDistance", 0)),
      skin: item.skin && typeof item.skin === "object" ? item.skin : (current.skin && typeof current.skin === "object" ? current.skin : null),
      ...lifecycle,
    };
    normalized.static = sceneBool(
      sceneHasOwn(item, "static") ? item.static : current.static,
      !sceneObjectAnimated(normalized),
    );
    if (!normalized.vertices && normalized.wireframe === false && typeof scenePrimitiveTriangleMesh === "function") {
      normalized.vertices = scenePrimitiveTriangleMesh(normalized, primitives);
    }
    // Authored meshes normalize to kind "cube"; register only explicit vertex data, not generated primitive geometry.
    if (normalized.kind === "cube" && vertices) sceneColorPatchProvenance.add(normalized);
    return normalized;
  }

  function normalizeSceneLightKind(value) {
    const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (kind) {
      case "ambient":
        return "ambient";
      case "directional":
      case "sun":
        return "directional";
      case "point":
        return "point";
      case "spot":
      case "spotlight":
        return "spot";
      case "hemisphere":
      case "hemi":
      case "hemispherelight":
        return "hemisphere";
      case "rect":
      case "area":
      case "rectarea":
      case "rect-area":
      case "rectarealight":
      case "rect-area-light":
        return "rect-area";
      case "probe":
      case "lightprobe":
      case "light-probe":
        return "light-probe";
      default:
        return "";
    }
  }

  function sceneDefaultLightIntensity(kind) {
    switch (normalizeSceneLightKind(kind)) {
      case "ambient":
        return 0.28;
      case "directional":
        return 1;
      case "point":
        return 1.1;
      case "rect-area":
        return 1.4;
      case "light-probe":
        return 0.25;
      default:
        return 1;
    }
  }

  function normalizeSceneLight(light, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(light) ? light : {};
    const kind = normalizeSceneLightKind(item.kind || item.lightKind || current.kind);
    if (!kind) {
      return null;
    }
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const normalized = {
      id: (typeof item.id === "string" && item.id) || current.id || ("scene-light-" + index),
      kind,
      color: typeof item.color === "string" && item.color ? item.color : (typeof current.color === "string" && current.color ? current.color : "#f3fbff"),
      groundColor: typeof item.groundColor === "string" && item.groundColor ? item.groundColor : (typeof current.groundColor === "string" ? current.groundColor : ""),
      intensity: sceneClampNumberOrCSSVar(item.intensity, sceneNumber(current.intensity, sceneDefaultLightIntensity(kind)), 0, 6),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      directionX: sceneFallbackNumber(item, current, "directionX", 0),
      directionY: sceneFallbackNumber(item, current, "directionY", 0),
      directionZ: sceneFallbackNumber(item, current, "directionZ", 0),
      angle: Math.max(0, Math.min(Math.PI, sceneFallbackNumber(item, current, "angle", 0))),
      penumbra: sceneClamp(sceneFallbackNumber(item, current, "penumbra", 0), 0, 1),
      range: Math.max(0, Math.min(256, sceneNumber(item.range, sceneNumber(current.range, (kind === "point" || kind === "spot" || kind === "rect-area") ? 6.5 : 0)))),
      decay: Math.max(0.1, Math.min(8, sceneNumber(item.decay, sceneNumber(current.decay, (kind === "point" || kind === "spot" || kind === "rect-area") ? 1.35 : 1)))),
      width: Math.max(0, sceneFallbackNumber(item, current, "width", kind === "rect-area" ? 1 : 0)),
      height: Math.max(0, sceneFallbackNumber(item, current, "height", kind === "rect-area" ? 1 : 0)),
      coefficients: Array.isArray(item.coefficients) ? item.coefficients.slice() : (Array.isArray(current.coefficients) ? current.coefficients.slice() : []),
      castShadow: sceneBoolFallback(item, current, "castShadow", false),
      shadowBias: sceneFallbackNumber(item, current, "shadowBias", 0),
      shadowSize: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "shadowSize", 0))),
      shadowCascades: kind === "directional"
        ? Math.max(0, Math.min(4, Math.floor(sceneFallbackNumber(item, current, "shadowCascades", 0))))
        : (kind === "spot"
          ? Math.max(0, Math.min(1, Math.floor(sceneFallbackNumber(item, current, "shadowCascades", 0))))
          : 0),
      shadowSoftness: Math.max(0, sceneFallbackNumber(item, current, "shadowSoftness", 0)),
      shadowDistance: Math.max(0, sceneFallbackNumber(item, current, "shadowDistance", 0)),
      ...lifecycle,
    };
    if (normalized.kind === "directional" && normalized.directionX === 0 && normalized.directionY === 0 && normalized.directionZ === 0) {
      normalized.directionX = 0.35;
      normalized.directionY = -1;
      normalized.directionZ = -0.4;
    }
    if ((normalized.kind === "spot" || normalized.kind === "rect-area") && normalized.directionX === 0 && normalized.directionY === 0 && normalized.directionZ === 0) {
      normalized.directionY = -1;
    }
    // An unset SpotLight.Angle reaches the browser as 0, because Go's
    // setNumeric drops zero values from the IR. Both backends build the cone
    // from cos(angle), and cos(0) is 1, so a 0 angle admits no direction at all
    // and the light disappears. Give the author a 30 degree cone instead.
    //
    // The default belongs here, not in a renderer: normalizeSceneLight is the
    // one normalization point WebGL and WebGPU share, so both cones stay
    // identical. A per-renderer default would reintroduce the parity gap the
    // seven-light-type work just closed.
    if (normalized.kind === "spot" && !(normalized.angle > 0)) {
      normalized.angle = Math.PI / 6;
    }
    // Cache per-light content hash for scenePBRLightsHash dirty-tracking.
    // Paid here (once per mutation, rare) instead of per-frame inside
    // the hash function — ~13µs per call down to ~100ns in practice.
    if (typeof hashLightContent === "function") {
      normalized._lightHash = hashLightContent(normalized);
    }
    return normalized;
  }

  function normalizeSceneLabel(label, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(label) ? label : {};
    const lifecycle = sceneNormalizeLifecycle(item, current);
    return {
      id: item.id || current.id || ("scene-label-" + index),
      text: sceneFallbackString(item, current, "text"),
      className: sceneLabelClassName(item) || sceneLabelClassName(current),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      priority: sceneFallbackNumber(item, current, "priority", 0),
      shiftX: sceneFallbackNumber(item, current, "shiftX", 0),
      shiftY: sceneFallbackNumber(item, current, "shiftY", 0),
      shiftZ: sceneFallbackNumber(item, current, "shiftZ", 0),
      driftSpeed: sceneFallbackNumber(item, current, "driftSpeed", 0),
      driftPhase: sceneFallbackNumber(item, current, "driftPhase", 0),
      maxWidth: Math.max(48, sceneFallbackNumber(item, current, "maxWidth", 180)),
      maxLines: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "maxLines", 0))),
      overflow: normalizeTextLayoutOverflow(item.overflow || current.overflow),
      font: typeof item.font === "string" && item.font ? item.font : (typeof current.font === "string" && current.font ? current.font : '600 13px "IBM Plex Sans", "Segoe UI", sans-serif'),
      lineHeight: Math.max(12, sceneFallbackNumber(item, current, "lineHeight", 18)),
      color: typeof item.color === "string" && item.color ? item.color : (typeof current.color === "string" && current.color ? current.color : "#ecf7ff"),
      background: typeof item.background === "string" && item.background ? item.background : (typeof current.background === "string" && current.background ? current.background : "rgba(8, 21, 31, 0.82)"),
      borderColor: typeof item.borderColor === "string" && item.borderColor ? item.borderColor : (typeof current.borderColor === "string" && current.borderColor ? current.borderColor : "rgba(141, 225, 255, 0.24)"),
      offsetX: sceneFallbackNumber(item, current, "offsetX", 0),
      offsetY: sceneFallbackNumber(item, current, "offsetY", -14),
      anchorX: Math.max(0, Math.min(1, sceneFallbackNumber(item, current, "anchorX", 0.5))),
      anchorY: Math.max(0, Math.min(1, sceneFallbackNumber(item, current, "anchorY", 1))),
      collision: normalizeSceneLabelCollision(item.collision || current.collision),
      occlude: sceneBoolFallback(item, current, "occlude", false),
      whiteSpace: normalizeSceneLabelWhiteSpace(item.whiteSpace || current.whiteSpace),
      textAlign: normalizeSceneLabelAlign(item.textAlign || current.textAlign),
      ...lifecycle,
    };
  }

  function normalizeSceneSpriteFit(value) {
    const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (mode) {
      case "cover":
        return "cover";
      case "stretch":
      case "fill":
        return "fill";
      default:
        return "contain";
    }
  }

  function normalizeSceneSprite(sprite, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(sprite) ? sprite : {};
    const width = Math.max(0.05, sceneFallbackNumber(item, current, "width", 1.25));
    const height = Math.max(0.05, sceneFallbackNumber(item, current, "height", width));
    const scale = Math.max(0.05, sceneFallbackNumber(item, current, "scale", 1));
    const lifecycle = sceneNormalizeLifecycle(item, current);
    return {
      id: item.id || current.id || ("scene-sprite-" + index),
      src: typeof item.src === "string" ? item.src.trim() : (typeof current.src === "string" ? current.src : ""),
      className: sceneLabelClassName(item) || sceneLabelClassName(current),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      priority: sceneFallbackNumber(item, current, "priority", 0),
      shiftX: sceneFallbackNumber(item, current, "shiftX", 0),
      shiftY: sceneFallbackNumber(item, current, "shiftY", 0),
      shiftZ: sceneFallbackNumber(item, current, "shiftZ", 0),
      driftSpeed: sceneFallbackNumber(item, current, "driftSpeed", 0),
      driftPhase: sceneFallbackNumber(item, current, "driftPhase", 0),
      width: width,
      height: height,
      scale: scale,
      opacity: clamp01(sceneFallbackNumber(item, current, "opacity", 1)),
      offsetX: sceneFallbackNumber(item, current, "offsetX", 0),
      offsetY: sceneFallbackNumber(item, current, "offsetY", 0),
      anchorX: sceneClamp(sceneFallbackNumber(item, current, "anchorX", 0.5), 0, 1),
      anchorY: sceneClamp(sceneFallbackNumber(item, current, "anchorY", 0.5), 0, 1),
      occlude: sceneBoolFallback(item, current, "occlude", false),
      fit: normalizeSceneSpriteFit(item.fit || current.fit),
      ...lifecycle,
    };
  }

  function sceneHTMLMarkup(item, current) {
    for (const key of ["html", "markup", "content"]) {
      if (typeof item[key] === "string") {
        return item[key];
      }
    }
    for (const key of ["html", "markup", "content"]) {
      if (typeof current[key] === "string") {
        return current[key];
      }
    }
    return "";
  }

  function normalizeSceneHTMLPointerEvents(value, fallback) {
    const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (raw) {
      case "auto":
      case "true":
      case "interactive":
        return "auto";
      case "none":
      case "false":
        return "none";
      default:
        return fallback || "none";
    }
  }

  function normalizeSceneHTMLMode(value, fallback) {
    const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (raw) {
      case "texture":
      case "htmltexture":
        return "texture";
      case "dom":
      case "world":
      case "htmldom":
        return "dom";
      default:
        return fallback || "dom";
    }
  }

  function normalizeSceneHTML(entry, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(entry) ? entry : {};
    const width = Math.max(0.05, sceneFallbackNumber(item, current, "width", 1.8));
    const height = Math.max(0.05, sceneFallbackNumber(item, current, "height", 0.72));
    const scale = Math.max(0.05, sceneFallbackNumber(item, current, "scale", 1));
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const id = item.id || current.id || ("scene-html-" + index);
    const mode = normalizeSceneHTMLMode(item.mode, normalizeSceneHTMLMode(current.mode, "dom"));
    const perspective = sceneBoolFallback(item, current, "perspective", false);
    const fallbackMode = sceneHTMLStringField(item, current, ["fallback", "fallbackMode"]);
    const fallbackReason = sceneHTMLStringField(item, current, ["fallbackReason", "degradeReason", "degradationReason"]);
    const textureWidth = sceneHTMLTextureDimension(item.textureWidth, current.textureWidth, mode === "texture" ? 512 : 0);
    const textureHeight = sceneHTMLTextureDimension(item.textureHeight, current.textureHeight, mode === "texture" ? 320 : 0);
    const maxTexturePixels = Math.max(0, Math.floor(sceneFallbackNumber(item, current, "maxTexturePixels", mode === "texture" ? 1024 * 1024 : 0)));
    return {
      id,
      target: sceneHTMLStringField(item, current, ["target", "targetID"]),
      mode,
      perspective,
      html: sceneHTMLMarkup(item, current),
      className: sceneLabelClassName(item) || sceneLabelClassName(current),
      fallback: fallbackMode || (mode === "texture" ? "dom-overlay" : ""),
      fallbackReason: fallbackReason || (mode === "texture" ? "html-texture-manager-unavailable" : ""),
      textureKey: sceneHTMLStringField(item, current, ["textureKey", "texture", "src"]) || (mode === "texture" ? "gosx-html://" + id : ""),
      textureWidth,
      textureHeight,
      maxTexturePixels,
      textureReady: sceneBoolFallback(item, current, "textureReady", false),
      surfaceWidth: perspective ? sceneFallbackNumber(item, current, "surfaceWidth", 0) : Math.max(0.05, sceneFallbackNumber(item, current, "surfaceWidth", width)),
      surfaceHeight: perspective ? sceneFallbackNumber(item, current, "surfaceHeight", 0) : Math.max(0.05, sceneFallbackNumber(item, current, "surfaceHeight", height)),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      rotationX: sceneFallbackNumber(item, current, "rotationX", 0),
      rotationY: sceneFallbackNumber(item, current, "rotationY", 0),
      rotationZ: sceneFallbackNumber(item, current, "rotationZ", 0),
      spinX: sceneFallbackNumber(item, current, "spinX", 0),
      spinY: sceneFallbackNumber(item, current, "spinY", 0),
      spinZ: sceneFallbackNumber(item, current, "spinZ", 0),
      priority: sceneFallbackNumber(item, current, "priority", 0),
      shiftX: sceneFallbackNumber(item, current, "shiftX", 0),
      shiftY: sceneFallbackNumber(item, current, "shiftY", 0),
      shiftZ: sceneFallbackNumber(item, current, "shiftZ", 0),
      driftSpeed: sceneFallbackNumber(item, current, "driftSpeed", 0),
      driftPhase: sceneFallbackNumber(item, current, "driftPhase", 0),
      width,
      height,
      scale,
      opacity: clamp01(sceneFallbackNumber(item, current, "opacity", 1)),
      offsetX: sceneFallbackNumber(item, current, "offsetX", 0),
      offsetY: sceneFallbackNumber(item, current, "offsetY", 0),
      anchorX: sceneClamp(sceneFallbackNumber(item, current, "anchorX", 0.5), 0, 1),
      anchorY: sceneClamp(sceneFallbackNumber(item, current, "anchorY", 0.5), 0, 1),
      occlude: sceneBoolFallback(item, current, "occlude", false),
      pointerEvents: normalizeSceneHTMLPointerEvents(item.pointerEvents, normalizeSceneHTMLPointerEvents(current.pointerEvents, "none")),
      ...lifecycle,
    };
  }

  function sceneHTMLTextureDimension(value, fallback, defaultValue) {
    const number = sceneNumber(value, sceneNumber(fallback, defaultValue));
    if (number <= 0) {
      return 0;
    }
    return Math.max(1, Math.floor(number));
  }

  // Texture decodes are asynchronous. Static scenes need a frame scheduled
  // after a decoded surface replaces its placeholder, and multiple mounts may
  // be listening at once.
  const sceneTextureLoadListeners = new Set();

  function onSceneTextureLoaded(listener) {
    if (typeof listener !== "function") {
      return function() {};
    }
    sceneTextureLoadListeners.add(listener);
    return function() {
      sceneTextureLoadListeners.delete(listener);
    };
  }

  function notifySceneTextureLoaded(src, loaded) {
    sceneTextureLoadListeners.forEach(function(listener) {
      try {
        listener(src, loaded !== false);
      } catch (_err) {
        // One mount's scheduler must not stop another's.
      }
    });
  }

  function sceneHTMLStringField(item, current, keys) {
    for (const key of keys) {
      if (typeof item[key] === "string" && item[key].trim()) {
        return item[key].trim();
      }
    }
    for (const key of keys) {
      if (typeof current[key] === "string" && current[key].trim()) {
        return current[key].trim();
      }
    }
    return "";
  }

  function sceneLabelClassName(item) {
    if (!item || typeof item !== "object") {
      return "";
    }
    if (typeof item.className === "string" && item.className.trim()) {
      return item.className.trim();
    }
    if (typeof item.class === "string" && item.class.trim()) {
      return item.class.trim();
    }
    return "";
  }

  function normalizeSceneKind(value) {
    const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (kind) {
      case "boxgeometry":
        return "box";
      case "cubegeometry":
        return "cube";
      case "planegeometry":
      case "quad":
      case "quadgeometry":
        return "plane";
      case "pyramidgeometry":
        return "pyramid";
      case "spheregeometry":
      case "uvsphere":
      case "uvspheregeometry":
        return "sphere";
      case "cylindergeometry":
        return "cylinder";
      case "conegeometry":
        return "cone";
      case "torusgeometry":
        return "torus";
      case "torusknotgeometry":
      case "torus-knot":
        return "torusknot";
      case "box":
      case "cube":
      case "lines":
      case "plane":
      case "pyramid":
      case "sphere":
      case "cylinder":
      case "cone":
      case "torus":
      case "torusknot":
      case "gltf-mesh":
        return kind;
      default:
        return "cube";
    }
  }


  function sceneObjects(props) {
    const raw = rawSceneObjects(props);
    // Only the initial normalization pass shares generated, immutable streams.
    // After it returns, a scene retains exactly the geometry its objects use.
    const primitives = raw.length > 1 ? new Map() : null;
    return raw.map(function(object, index) {
      return normalizeSceneObject(object, index, null, primitives);
    });
  }

  // A model's attachments (scene.Attachment): plain records, each with
  // its own material as an override bag, as a model's material is.
  function sceneNormalizeModelAttachments(list) {
    if (!Array.isArray(list)) return null;
    const out = [];
    for (const entry of list) {
      if (!sceneIsPlainObject(entry) || typeof entry.name !== "string" || typeof entry.src !== "string" || typeof entry.joint !== "string") continue;
      const material = sceneIsPlainObject(entry.material) ? normalizeSceneModel(Object.assign({}, entry.material, { src: entry.src }), 0).materialOverride : null;
      out.push({ name: entry.name, src: entry.src.trim(), mesh: typeof entry.mesh === "string" ? entry.mesh : "", joint: entry.joint, hidden: entry.hidden === true, material });
    }
    return out.length ? out : null;
  }

  function normalizeSceneModel(item, index) {
    const current = item && typeof item === "object" ? item : {};
    const previewSrc = typeof current.previewSrc === "string" && current.previewSrc.trim() ? current.previewSrc.trim() : "";
    const fullSrc = typeof current.fullSrc === "string" && current.fullSrc.trim() ? current.fullSrc.trim() : "";
    const progressive = Boolean(current.progressive && previewSrc && fullSrc);
    const scaleSource = current.scale && typeof current.scale === "object" ? current.scale : null;
    const hasStatic = sceneHasOwn(current, "static");
    const hasPickable = sceneHasOwn(current, "pickable");
    const hasVisible = sceneHasOwn(current, "visible");
    const hasCastShadow = sceneHasOwn(current, "castShadow");
    const hasReceiveShadow = sceneHasOwn(current, "receiveShadow");
    const hasPlanarReflection = sceneHasOwn(current, "planarReflection");
    const hasStaticShadow = sceneHasOwn(current, "staticShadow");
    const hasAnimationSpeed = sceneHasOwn(current, "animationSpeed");
    const hasAnimationWeight = sceneHasOwn(current, "animationWeight");
    const hasAnimationFadeInMS = sceneHasOwn(current, "animationFadeInMS");
    const hasAnimationFadeOutMS = sceneHasOwn(current, "animationFadeOutMS");
    const override = {};
    const lifecycle = sceneNormalizeLifecycle(current, null);
    const materialKind = sceneObjectMaterialKindValue(current);
    if (materialKind) {
      override.materialKind = normalizeSceneMaterialKind(materialKind);
    }
    const materialName = typeof current.material === "string" && current.material.trim() ? current.material.trim() : "";
    if (sceneObjectMaterialHasValue(current, "color")) {
      override.color = sceneObjectMaterialValue(current, "color");
    }
    if (sceneObjectMaterialHasValue(current, "texture")) {
      override.texture = sceneObjectMaterialValue(current, "texture");
    }
    if (sceneObjectMaterialHasValue(current, "opacity")) {
      override.opacity = sceneObjectMaterialValue(current, "opacity");
    }
    if (sceneObjectMaterialHasValue(current, "emissive")) {
      override.emissive = sceneNonnegativeNumberOrCSSVar(
        sceneObjectMaterialValue(current, "emissive"),
        sceneNonnegativeNumberOrCSSVar(current.emissive, sceneDefaultMaterialEmissive(materialKind || "standard")),
      );
    }
    if (sceneObjectMaterialHasValue(current, "emissiveColor")) {
      const color = sceneCopyFiniteRGB(sceneObjectMaterialValue(current, "emissiveColor"), undefined);
      if (color) override.emissiveColor = color;
    }
    if (sceneObjectMaterialHasValue(current, "normalScale")) {
      override.normalScale = sceneNumber(sceneObjectMaterialValue(current, "normalScale"), 1);
    }
    if (sceneObjectMaterialHasValue(current, "occlusionStrength")) {
      override.occlusionStrength = clamp01(sceneNumber(sceneObjectMaterialValue(current, "occlusionStrength"), 1));
    }
    if (sceneObjectMaterialHasValue(current, "roughness")) {
      override.roughness = sceneObjectMaterialValue(current, "roughness");
    }
    if (sceneObjectMaterialHasValue(current, "metalness")) {
      override.metalness = sceneObjectMaterialValue(current, "metalness");
    }
    if (sceneObjectMaterialHasValue(current, "unlit")) {
      const rawUnlit = sceneObjectMaterialValue(current, "unlit");
      const unlit = sceneBool(rawUnlit, undefined);
      if (unlit !== undefined) {
        override.unlit = unlit;
      }
    }
    // Authored ior is normalized under the KHR contract (CSS var text
    // trimmed, explicit zero preserved) while genuine absence stays absent.
    if (sceneObjectMaterialHasValue(current, "ior")) {
      override.ior = sceneNormalizeMaterialIor(sceneObjectMaterialValue(current, "ior"), 1.5);
    }
    // Authored specular factors are normalized (CSS var text trimmed,
    // explicit zero/black preserved) while genuine absence stays absent from
    // the override bag.
    if (sceneObjectMaterialHasValue(current, "specularIntensity")) {
      override.specularIntensity = sceneNormalizeMaterialSpecularIntensity(sceneObjectMaterialValue(current, "specularIntensity"), 1);
    }
    if (sceneObjectMaterialHasValue(current, "specularColor")) {
      override.specularColor = sceneNormalizeMaterialSpecularColor(sceneObjectMaterialValue(current, "specularColor"), null);
    }
    // Authored alpha cutoffs follow the shared KHR mask contract: a defined
    // value is normalized (explicit null disables masking) while genuine
    // absence — including an own undefined field — must never erase imported
    // asset masking.
    if (sceneObjectMaterialValue(current, "alphaCutoff") !== undefined) {
      override.alphaCutoff = sceneNormalizeMaterialAlphaCutoff(sceneObjectMaterialValue(current, "alphaCutoff"), null);
    }
    if (sceneObjectMaterialHasValue(current, "detail")) override.detail = sceneNormalizeDetail(sceneObjectMaterialValue(current, "detail"));
    for (const key of ["normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "textureDescriptors",
      "clearcoat", "clearcoatRoughness", "clearcoatRoughnessMap", "clearcoatNormalMap", "clearcoatNormalScale", "sheen", "sheenColor", "sheenRoughness", "sheenColorMap", "sheenRoughnessMap", "transmission", "transmissionMap", "dispersion", "iridescence", "iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "iridescenceThicknessMap", "anisotropy", "anisotropyRotation", "anisotropyMap", "thickness", "thicknessMap", "specularAA", "attenuationDistance", "attenuationColor", "subsurface"]) {
      if (sceneObjectMaterialHasValue(current, key)) {
        override[key] = sceneObjectMaterialValue(current, key);
      }
    }
    if (sceneObjectBlendModeHasValue(current)) {
      override.blendMode = sceneObjectBlendModeValue(current);
    }
    if (sceneObjectMaterialHasValue(current, "renderPass")) {
      override.renderPass = sceneObjectMaterialValue(current, "renderPass");
    }
    if (sceneObjectMaterialHasValue(current, "wireframe")) {
      override.wireframe = sceneObjectMaterialValue(current, "wireframe");
    }
    for (const key of ["customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "specularFragmentGLSL", "specularFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout", "shaderSource", "shaderSourceFiles"]) {
      if (sceneObjectMaterialHasValue(current, key)) {
        override[key] = sceneObjectMaterialValue(current, key);
      }
    }
    const model = {
      id: typeof current.id === "string" && current.id.trim() ? current.id.trim() : ("scene-model-" + index),
      src: progressive ? previewSrc : (typeof current.src === "string" && current.src.trim() ? current.src.trim() : ""),
      previewSrc,
      fullSrc,
      progressive,
      material: materialName,
      x: sceneNumber(current.x, 0),
      y: sceneNumber(current.y, 0),
      z: sceneNumber(current.z, 0),
      rotationX: sceneNumber(current.rotationX, 0),
      rotationY: sceneNumber(current.rotationY, 0),
      rotationZ: sceneNumber(current.rotationZ, 0),
      scaleX: sceneNumber(current.scaleX, sceneNumber(scaleSource ? scaleSource.x : undefined, sceneNumber(current.scale, 1))),
      scaleY: sceneNumber(current.scaleY, sceneNumber(scaleSource ? scaleSource.y : undefined, sceneNumber(current.scale, 1))),
      scaleZ: sceneNumber(current.scaleZ, sceneNumber(scaleSource ? scaleSource.z : undefined, sceneNumber(current.scale, 1))),
      parentMatrix: sceneNormalizeParentMatrix(current.parentMatrix),
      bounds: Math.max(0, sceneNumber(current.bounds, 0)),
      fit: typeof current.fit === "string" ? current.fit.trim() : "",
      fitAlign: typeof current.fitAlign === "string" ? current.fitAlign.trim() : "",
      animation: typeof current.animation === "string" && current.animation.trim() ? current.animation.trim() : "",
      animationSeq: typeof current.animationSeq === "string" ? current.animationSeq : "",
      clipSampled: sceneBool(current.clipSampled, false),
      rootMotion: sceneBool(current.rootMotion, false),
      morphWeights: current.morphWeights && typeof current.morphWeights === "object" && !Array.isArray(current.morphWeights) ? current.morphWeights : null,
      attachments: sceneNormalizeModelAttachments(current.attachments),
      jointScales: current.jointScales && typeof current.jointScales === "object" && !Array.isArray(current.jointScales) ? current.jointScales : null,
      loop: sceneHasOwn(current, "loop") ? sceneBool(current.loop, true) : true,
      interactive: sceneBool(current.interactive, false),
      label: typeof current.label === "string" ? current.label.trim() : "",
      interactiveOrder: Math.max(0, Math.floor(sceneNumber(current.interactiveOrder, 0))),
      pickable: sceneBool(current.interactive, false)
        ? true
        : (hasPickable ? sceneBool(current.pickable, false) : undefined),
      visible: hasVisible ? sceneBool(current.visible, true) : true,
      static: hasStatic ? sceneBool(current.static, false) : null,
      castShadow: hasCastShadow ? sceneBool(current.castShadow, false) : undefined,
      receiveShadow: hasReceiveShadow ? sceneBool(current.receiveShadow, false) : undefined,
      planarReflection: hasPlanarReflection ? sceneBool(current.planarReflection, true) : undefined,
      staticShadow: hasStaticShadow ? sceneBool(current.staticShadow, false) : undefined,
      lodGroup: typeof current.lodGroup === "string" && current.lodGroup ? current.lodGroup : "",
      lodLevel: Math.max(0, Math.floor(sceneNumber(current.lodLevel, 0))),
      lodMinDistance: Math.max(0, sceneNumber(current.lodMinDistance, 0)),
      lodMaxDistance: Math.max(0, sceneNumber(current.lodMaxDistance, 0)),
      materialOverride: Object.keys(override).length > 0 ? override : null,
      ...lifecycle,
    };
    if (hasAnimationSpeed) {
      model.animationSpeed = Math.max(0, sceneNumber(current.animationSpeed, 1));
    }
    if (hasAnimationWeight) {
      model.animationWeight = Math.max(0, sceneNumber(current.animationWeight, 1));
    }
    if (hasAnimationFadeInMS) {
      model.animationFadeInMS = Math.max(0, sceneNumber(current.animationFadeInMS, 0));
    }
    if (hasAnimationFadeOutMS) {
      model.animationFadeOutMS = Math.max(0, sceneNumber(current.animationFadeOutMS, 0));
    }
    return model;
  }

  function normalizeSceneInstancedGLBInstance(item, index) {
    const current = item && typeof item === "object" ? item : {};
    const scaleSource = current.scale && typeof current.scale === "object" ? current.scale : null;
    const rawID = typeof current.id === "string" && current.id.trim() ? current.id.trim() : "";
    const instance = {
      id: rawID || ("instance-" + index),
      x: sceneNumber(current.x, 0),
      y: sceneNumber(current.y, 0),
      z: sceneNumber(current.z, 0),
      rotationX: sceneNumber(current.rotationX, 0),
      rotationY: sceneNumber(current.rotationY, 0),
      rotationZ: sceneNumber(current.rotationZ, 0),
      scaleX: sceneNumber(current.scaleX, sceneNumber(scaleSource ? scaleSource.x : undefined, sceneNumber(current.scale, 1))),
      scaleY: sceneNumber(current.scaleY, sceneNumber(scaleSource ? scaleSource.y : undefined, sceneNumber(current.scale, 1))),
      scaleZ: sceneNumber(current.scaleZ, sceneNumber(scaleSource ? scaleSource.z : undefined, sceneNumber(current.scale, 1))),
      parentMatrix: sceneNormalizeParentMatrix(current.parentMatrix),
    };
    // 1-based index into the batch palette; absent means untinted.
    const tint = Math.floor(sceneNumber(current.tint, 0));
    if (tint > 0) instance.tint = tint;
    // Preserve absence for legacy rigid declarations. Explicit empty clip is
    // still meaningful (bind pose), so check property presence, not truthiness.
    if (["animation", "animationTime", "animationLoop"].some(key => sceneHasOwn(current, key))) {
      instance.animation = typeof current.animation === "string" ? current.animation.trim() : "";
      instance.animationTime = Math.max(0, sceneNumber(current.animationTime, 0));
      instance.animationLoop = sceneBool(current.animationLoop, false);
    }
    return instance;
  }

  function normalizeSceneInstancedGLBMeshEntry(item, index, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const raw = item && typeof item === "object" ? item : {};
    const materialKind = sceneObjectMaterialKindValue(raw) || current.materialKind || "";
    const lifecycle = sceneNormalizeLifecycle(raw, current);
    const rawInstances = Array.isArray(raw.instances)
      ? raw.instances
      : (Array.isArray(current.instances) ? current.instances : []);
    const batch = {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : (typeof current.id === "string" && current.id ? current.id : ("scene-instanced-glb-" + index)),
      src: typeof raw.src === "string" && raw.src.trim() ? raw.src.trim() : (typeof current.src === "string" ? current.src : ""),
      material: typeof raw.material === "string" && raw.material ? raw.material : (typeof current.material === "string" ? current.material : ""),
      materialKind: materialKind ? normalizeSceneMaterialKind(materialKind) : "",
      color: sceneObjectMaterialHasValue(raw, "color") ? sceneObjectMaterialValue(raw, "color") : current.color,
      texture: typeof sceneObjectMaterialValue(raw, "texture") === "string" ? sceneObjectMaterialValue(raw, "texture").trim() : (typeof current.texture === "string" ? current.texture : ""),
      opacity: sceneObjectMaterialHasValue(raw, "opacity") ? sceneClampNumberOrCSSVar(sceneObjectMaterialValue(raw, "opacity"), sceneNumber(current.opacity, 1), 0, 1) : current.opacity,
      emissive: sceneObjectMaterialHasValue(raw, "emissive")
        ? sceneNonnegativeNumberOrCSSVar(sceneObjectMaterialValue(raw, "emissive"), sceneNonnegativeNumberOrCSSVar(current.emissive, 0))
        : (sceneHasOwn(current, "emissive")
          ? sceneNonnegativeNumberOrCSSVar(current.emissive, 0)
          : undefined),
      emissiveColor: sceneObjectMaterialHasValue(raw, "emissiveColor")
        ? sceneCopyFiniteRGB(sceneObjectMaterialValue(raw, "emissiveColor"), current.emissiveColor)
        : sceneCopyFiniteRGB(current.emissiveColor, undefined),
      normalUVScale: sceneNormalUVScale(sceneObjectMaterialValue(raw, "normalUVScale"), current.normalUVScale),
      normalScale: sceneObjectMaterialHasValue(raw, "normalScale")
        ? sceneNumber(sceneObjectMaterialValue(raw, "normalScale"), sceneNumber(current.normalScale, 1))
        : (sceneHasOwn(current, "normalScale") ? sceneNumber(current.normalScale, 1) : undefined),
      occlusionStrength: sceneObjectMaterialHasValue(raw, "occlusionStrength")
        ? clamp01(sceneNumber(sceneObjectMaterialValue(raw, "occlusionStrength"), sceneNumber(current.occlusionStrength, 1)))
        : (sceneHasOwn(current, "occlusionStrength")
          ? clamp01(sceneNumber(current.occlusionStrength, 1))
          : undefined),
      ...sceneMaterialUVSets(sceneObjectMaterialValue(raw, "occlusionTexCoord") ?? current.occlusionTexCoord, sceneObjectMaterialValue(raw, "emissiveTexCoord") ?? current.emissiveTexCoord),
      blendMode: normalizeSceneMaterialBlendMode(
        sceneObjectMaterialHasValue(raw, "blendMode") ? sceneObjectMaterialValue(raw, "blendMode") : current.blendMode,
        materialKind || current.materialKind || "flat",
        sceneNumber(sceneObjectMaterialValue(raw, "opacity"), sceneNumber(current.opacity, 1)),
      ),
      roughness: sceneObjectMaterialHasValue(raw, "roughness") ? sceneNumberOrCSSVar(sceneObjectMaterialValue(raw, "roughness"), sceneNumber(current.roughness, 0.5)) : current.roughness,
      metalness: sceneObjectMaterialHasValue(raw, "metalness") ? sceneNumberOrCSSVar(sceneObjectMaterialValue(raw, "metalness"), sceneNumber(current.metalness, 0)) : current.metalness,
      ior: sceneObjectMaterialHasValue(raw, "ior")
        ? sceneNormalizeMaterialIor(sceneObjectMaterialValue(raw, "ior"), current.ior)
        : (sceneHasOwn(current, "ior")
          ? sceneNormalizeMaterialIor(current.ior, 1.5)
          : undefined),
      specularIntensity: sceneObjectMaterialHasValue(raw, "specularIntensity")
        ? sceneNormalizeMaterialSpecularIntensity(sceneObjectMaterialValue(raw, "specularIntensity"), current.specularIntensity)
        : (sceneHasOwn(current, "specularIntensity")
          ? sceneNormalizeMaterialSpecularIntensity(current.specularIntensity, 1)
          : undefined),
      specularColor: sceneObjectMaterialHasValue(raw, "specularColor")
        ? sceneNormalizeMaterialSpecularColor(sceneObjectMaterialValue(raw, "specularColor"), current.specularColor)
        : (sceneHasOwn(current, "specularColor")
          ? sceneNormalizeMaterialSpecularColor(current.specularColor, null)
          : undefined),
      pickable: sceneHasOwn(raw, "pickable") ? sceneBool(raw.pickable, false) : current.pickable,
      visible: sceneHasOwn(raw, "visible")
        ? sceneBool(raw.visible, true)
        : (sceneHasOwn(current, "visible") ? sceneBool(current.visible, true) : true),
      static: sceneHasOwn(raw, "static") ? sceneBool(raw.static, false) : current.static,
      castShadow: "castShadow" in raw ? sceneBool(raw.castShadow, false) : current.castShadow,
      sharedAppearance: sceneHasOwn(raw, "sharedAppearance")
        ? sceneBool(raw.sharedAppearance, false)
        : sceneBool(current.sharedAppearance, false),
      // Scene node whose world matrix carries the whole crowd batch ("" for none).
      parentNode: sceneHasOwn(raw, "parentNode")
        ? (typeof raw.parentNode === "string" ? raw.parentNode.trim() : "")
        : (typeof current.parentNode === "string" ? current.parentNode : ""),
      instances: rawInstances.map(function(instance, instanceIndex) {
        return normalizeSceneInstancedGLBInstance(instance, instanceIndex);
      }),
      ...lifecycle,
    };
    // Instance colours ship once per batch; instance.tint indexes this list, 1-based.
    const rawPalette = Array.isArray(raw.palette) ? raw.palette : (Array.isArray(current.palette) ? current.palette : null);
    if (rawPalette && rawPalette.length) {
      batch.palette = rawPalette.map(function(color) { return typeof color === "string" ? color.trim() : ""; });
    }
    for (const key of ["customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "specularFragmentGLSL", "specularFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout", "shaderSource", "shaderSourceFiles"]) {
      if (sceneObjectMaterialHasValue(raw, key)) {
        batch[key] = sceneCloneData(sceneObjectMaterialValue(raw, key));
      } else if (sceneHasOwn(current, key)) {
        batch[key] = sceneCloneData(current[key]);
      }
    }
    // A genuinely omitted ior (no authored raw value and no inherited field)
    // stays absent so the override plumbing cannot erase an authored glTF
    // ior with a defaulted value; explicit/inherited fields are normalized.
    if (batch.ior === undefined) {
      delete batch.ior;
    }
    // A genuinely omitted specular factor (no authored raw value and no
    // inherited field) stays absent for the same reason: the override
    // plumbing must not erase asset-authored specular factors with
    // defaulted values.
    for (const key of ["normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "textureDescriptors"]) {
      const value = sceneObjectMaterialHasValue(raw, key) ? sceneObjectMaterialValue(raw, key) : current[key];
      if (value !== undefined) batch[key] = value;
    }
    if (batch.specularIntensity === undefined) {
      delete batch.specularIntensity;
    }
    if (batch.specularColor === undefined) {
      delete batch.specularColor;
    }
    // Unlit follows the raw-or-inherited contract: a defined raw or current
    // value is normalized through sceneBool, and the batch field is assigned
    // only when the boolean result is defined so plumbing never erases an
    // imported asset-authored true.
    const batchUnlit = sceneBool(
      sceneObjectMaterialValue(raw, "unlit"),
      sceneBool(current.unlit, undefined));
    if (batchUnlit !== undefined) {
      batch.unlit = batchUnlit;
    }
    // Alpha cutoff follows the shared mask contract: a defined raw (nested or
    // direct) or inherited current value is normalized with the inherited
    // fallback, explicit null disables, and genuine absence stays absent so
    // asset-authored masking is never erased by defaulted plumbing.
    const rawAlphaCutoff = sceneObjectMaterialValue(raw, "alphaCutoff");
    if (rawAlphaCutoff !== undefined) {
      batch.alphaCutoff = sceneNormalizeMaterialAlphaCutoff(
        rawAlphaCutoff,
        current.alphaCutoff !== undefined ? current.alphaCutoff : null);
    } else if (current.alphaCutoff !== undefined) {
      batch.alphaCutoff = sceneNormalizeMaterialAlphaCutoff(current.alphaCutoff, null);
    }
    return batch;
  }

  function sceneInstancedGLBMeshes(props) {
    return rawSceneInstancedGLBMeshes(props)
      .map(function(entry, index) {
        return normalizeSceneInstancedGLBMeshEntry(entry, index, null);
      })
      .filter(function(entry) {
        return Boolean(entry && entry.src && Array.isArray(entry.instances) && entry.instances.length > 0);
      });
  }

  // Only freshly expanded internal batch declarations enter this weak cache.
  // Their shared non-pose settings are re-normalized on every command; no
  // mutable authored Model declaration is trusted by identity.
  const sceneInstancedGLBHydrationTemplates = new WeakMap();
  const sceneInstancedGLBBatchIDs = new WeakMap();
  const sceneInstancedGLBBatchParents = new WeakMap();
  // The tint of an instance's crowd agents: a Float32Array(4) in linear light, set only for tinted instances.
  const sceneInstancedGLBTints = new WeakMap();

  function sceneSRGBChannelToLinear(value) {
    const channel = Math.max(0, Math.min(1, sceneNumber(value, 0)));
    return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  }

  // One Float32Array per palette entry per expansion, shared by its instances.
  function sceneInstancedGLBPaletteTints(palette) {
    if (!Array.isArray(palette) || !palette.length) return null;
    return palette.map(function(color) {
      if (typeof color !== "string" || !color) return null;
      const rgba = sceneColorRGBA(color, [1, 1, 1, 1]);
      return new Float32Array([sceneSRGBChannelToLinear(rgba[0]), sceneSRGBChannelToLinear(rgba[1]), sceneSRGBChannelToLinear(rgba[2]), rgba[3]]);
    });
  }

  function sceneCloneHydrationModel(model) {
    const copy = sceneCloneData(model);
    for (const metadata of [sceneInstancedGLBHydrationTemplates, sceneInstancedGLBBatchIDs, sceneInstancedGLBBatchParents, sceneInstancedGLBTints]) {
      const value = metadata.get(model);
      if (value !== undefined) metadata.set(copy, value);
    }
    return copy;
  }

  function sceneInstancedGLBMeshToModels(batch, batchIndex) {
    if (!batch || !batch.src || !Array.isArray(batch.instances)) {
      return [];
    }
    // Normalize the shared declaration once per submitted batch. Instance
    // records have already passed normalizeSceneInstancedGLBInstance; only
    // identity and pose vary here. Do not share these across command batches:
    // material/lifecycle changes must still participate in hydration.
    const raw = { src: batch.src };
    for (const key of ["material", "materialKind", "color", "texture", "opacity", "emissive", "emissiveColor", "normalScale", "occlusionStrength", "blendMode", "roughness", "metalness", "ior", "specularIntensity", "specularColor", "unlit", "normalMap", "roughnessMap", "metalnessMap", "occlusionMap", "emissiveMap", "specularIntensityMap", "specularColorMap", "diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap", "ormMap", "heightMap", "parallaxScale", "neuralBRDF", "textureDescriptors", "customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL", "specularFragmentGLSL", "specularFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout", "shaderSource", "shaderSourceFiles", "pickable", "visible", "static", "castShadow"]) {
      if (batch[key] !== undefined && batch[key] !== null && batch[key] !== "") raw[key] = batch[key];
    }
    // Preserve an explicit null, which disables masking, as well as a numeric
    // cutoff. The shared field loop intentionally filters null values.
    if (batch.alphaCutoff !== undefined) raw.alphaCutoff = batch.alphaCutoff;
    const template = normalizeSceneModel(raw, batchIndex);
    template._instancedGLB = true;
    template._instancedGLBSharedAppearance = batch.sharedAppearance === true;
    const declaration = Object.assign({}, template);
    for (const key of ["id", "x", "y", "z", "rotationX", "rotationY", "rotationZ", "scaleX", "scaleY", "scaleZ", "parentMatrix"]) delete declaration[key];
    const hydrationTemplate = JSON.stringify(declaration);
    const paletteTints = sceneInstancedGLBPaletteTints(batch.palette);
    const models = [];
    for (let index = 0; index < batch.instances.length; index += 1) {
      const instance = batch.instances[index];
      if (!instance) continue;
      const model = { ...template,
        id: batch.id + "/" + (instance.id || ("instance-" + index)),
        x: sceneNumber(instance.x, 0), y: sceneNumber(instance.y, 0), z: sceneNumber(instance.z, 0),
        rotationX: sceneNumber(instance.rotationX, 0), rotationY: sceneNumber(instance.rotationY, 0), rotationZ: sceneNumber(instance.rotationZ, 0),
        scaleX: sceneNumber(instance.scaleX, 1), scaleY: sceneNumber(instance.scaleY, 1), scaleZ: sceneNumber(instance.scaleZ, 1),
        parentMatrix: sceneNormalizeParentMatrix(instance.parentMatrix),
      };
      if (batch.parentNode) model.parentNode = batch.parentNode;
      if (["animation", "animationTime", "animationLoop"].some(key => sceneHasOwn(instance, key))) {
        model._crowdPose = { animation: instance.animation || "", animationTime: instance.animationTime || 0, animationLoop: instance.animationLoop === true };
      }
      sceneInstancedGLBHydrationTemplates.set(model, hydrationTemplate);
      // Not a hydration input, so kept out of the template: the batch id names
      // the crowd batch record this agent's render objects join.
      sceneInstancedGLBBatchIDs.set(model, batch.id);
      if (batch.parentNode) sceneInstancedGLBBatchParents.set(model, batch.parentNode);
      // Colour is not a hydration input either: it rides the agent's crowd record.
      const tint = paletteTints && instance.tint > 0 ? paletteTints[instance.tint - 1] : null;
      if (tint) sceneInstancedGLBTints.set(model, tint);
      models.push(model);
    }
    return models;
  }

  function sceneInstancedGLBModelsFromBatches(batches) {
    const models = [];
    const entries = Array.isArray(batches) ? batches : [];
    for (let index = 0; index < entries.length; index += 1) {
      const batchModels = sceneInstancedGLBMeshToModels(entries[index], index);
      for (let modelIndex = 0; modelIndex < batchModels.length; modelIndex += 1) {
        models.push(batchModels[modelIndex]);
      }
    }
    return models;
  }

  function normalizeSceneAnimationClip(item, index) {
    const raw = item && typeof item === "object" ? item : {};
    const channels = Array.isArray(raw.channels) ? raw.channels.map(function(channel) {
      const ch = channel && typeof channel === "object" ? channel : {};
      return {
        targetID: ch.targetID != null ? ch.targetID : ch.targetNode,
        targetNode: ch.targetNode != null ? ch.targetNode : ch.targetID,
        property: typeof ch.property === "string" && ch.property ? ch.property : "translation",
        interpolation: typeof ch.interpolation === "string" && ch.interpolation ? ch.interpolation : "LINEAR",
        times: ch.times instanceof Float32Array ? new Float32Array(ch.times) : sceneTypedFloatArray(ch.times),
        values: ch.values instanceof Float32Array ? new Float32Array(ch.values) : sceneTypedFloatArray(ch.values),
      };
    }) : [];
    return {
      name: typeof raw.name === "string" && raw.name ? raw.name : ("scene-animation-" + index),
      duration: sceneNumber(raw.duration, 0),
      channels,
    };
  }

  function sceneAnimations(props) {
    return rawSceneAnimations(props).map(function(entry, index) {
      return normalizeSceneAnimationClip(entry, index);
    });
  }

  function sceneModels(props) {
    return rawSceneModels(props)
      .map(function(model, index) {
        return normalizeSceneModel(model, index);
      })
      .filter(function(model) {
        return Boolean(model && model.src);
      });
  }

  function sceneLights(props) {
    return rawSceneLights(props)
      .map(function(light, index) {
        return normalizeSceneLight(light, index, null);
      })
      .filter(Boolean);
  }

  function normalizeSceneLabelWhiteSpace(value) {
    const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (mode) {
      case "pre-wrap":
        return "pre-wrap";
      case "pre":
        return "pre";
      default:
        return "normal";
    }
  }

  function normalizeSceneLabelAlign(value) {
    const align = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (align) {
      case "left":
      case "start":
        return "left";
      case "right":
      case "end":
        return "right";
      default:
        return "center";
    }
  }

  function normalizeSceneLabelCollision(value) {
    const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (mode) {
      case "allow":
      case "none":
      case "overlap":
        return "allow";
      default:
        return "avoid";
    }
  }

  function sceneLabels(props) {
    const raw = rawSceneLabels(props);
    return raw
      .map(function(label, index) {
        return normalizeSceneLabel(label, index, null);
      })
      .filter(function(label) {
        return label.text.trim() !== "";
      });
  }

  function sceneSprites(props) {
    return rawSceneSprites(props)
      .map(function(sprite, index) {
        return normalizeSceneSprite(sprite, index, null);
      })
      .filter(function(sprite) {
        return sprite.src !== "";
      });
  }

  function sceneHTML(props) {
    return rawSceneHTML(props)
      .map(function(entry, index) {
        return normalizeSceneHTML(entry, index, null);
      })
      .filter(function(entry) {
        return entry.html.trim() !== "";
      });
  }

  function normalizeScenePointStyle(value, fallback) {
    const current = typeof fallback === "string" && fallback ? fallback : "square";
    const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (raw) {
      case "focus":
      case "focused":
      case "focus-star":
        return "focus";
      case "glow":
      case "gas":
      case "cloud":
      case "nebula":
        return "glow";
      case "square":
      case "pixel":
      case "hard":
      case "block":
      case "blocky":
        return "square";
      default:
        return current;
    }
  }

  function scenePointStyleCode(value) {
    const style = normalizeScenePointStyle(value, "square");
    if (style === "focus") return 1;
    if (style === "glow") return 2;
    return 0;
  }

  function sceneIsNumericTypedArray(value) {
    return value &&
      typeof value === "object" &&
      typeof value.length === "number" &&
      typeof ArrayBuffer !== "undefined" &&
      typeof ArrayBuffer.isView === "function" &&
      ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) !== "[object DataView]";
  }

  function scenePointDataBuffer(value, cloneArrays) {
    if (Array.isArray(value)) {
      return cloneArrays ? value.slice() : value;
    }
    if (sceneIsNumericTypedArray(value)) {
      return value;
    }
    return null;
  }

  function scenePointDataLength(value) {
    return value && typeof value.length === "number" ? value.length : 0;
  }

  function sceneFloat32PointData(value) {
    if (!sceneIsNumericTypedArray(value)) {
      return null;
    }
    return value instanceof Float32Array ? value : new Float32Array(value);
  }

  function sceneRGBAFloat32PointColors(value, count) {
    if (!sceneIsNumericTypedArray(value)) {
      return null;
    }
    if (value.length >= count * 4) {
      return value instanceof Float32Array ? value : new Float32Array(value);
    }
    if (value.length < count * 3) {
      return null;
    }
    const colors = new Float32Array(count * 4);
    for (let i = 0; i < count; i += 1) {
      colors[i * 4] = value[i * 3];
      colors[i * 4 + 1] = value[i * 3 + 1];
      colors[i * 4 + 2] = value[i * 3 + 2];
      colors[i * 4 + 3] = 1;
    }
    return colors;
  }

  function normalizeScenePointsEntry(entry, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(entry) ? entry : {};
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const itemPositions = scenePointDataBuffer(item.positions, true);
    const currentPositions = scenePointDataBuffer(current.positions, false);
    const itemSizes = scenePointDataBuffer(item.sizes, true);
    const currentSizes = scenePointDataBuffer(current.sizes, false);
    const itemColors = scenePointDataBuffer(item.colors, true);
    const currentColors = scenePointDataBuffer(current.colors, false);
    const positions = itemPositions !== null ? itemPositions : (currentPositions !== null ? currentPositions : []);
    const sizes = itemSizes !== null ? itemSizes : (currentSizes !== null ? currentSizes : []);
    const colors = itemColors !== null ? itemColors : (currentColors !== null ? currentColors : []);
    const normalized = {
      id: item.id || current.id || ("scene-points-" + index),
      count: Math.max(0, Math.floor(sceneNumber(item.count, sceneNumber(current.count, scenePointDataLength(positions) >= 3 ? Math.floor(scenePointDataLength(positions) / 3) : 0)))),
      positions,
      sizes,
      colors,
      material: typeof item.material === "string" && item.material ? item.material : (typeof current.material === "string" ? current.material : ""),
      color: typeof item.color === "string" && item.color ? item.color : (typeof current.color === "string" ? current.color : "#ffffff"),
      style: normalizeScenePointStyle(item.style, current.style),
      size: sceneClampNumberOrCSSVar(item.size, sceneNumber(current.size, 1), 0, Number.POSITIVE_INFINITY),
      minPixelSize: sceneClampNumberOrCSSVar(item.minPixelSize, sceneNumber(current.minPixelSize, 0), 0, Number.POSITIVE_INFINITY),
      opacity: sceneClampNumberOrCSSVar(item.opacity, sceneNumber(current.opacity, 1), 0, 1),
      blendMode: normalizeSceneMaterialBlendMode(item.blendMode || current.blendMode, "flat", sceneFallbackNumber(item, current, "opacity", 1)),
      depthWrite: sceneHasOwn(item, "depthWrite") ? sceneBool(item.depthWrite, true) : current.depthWrite,
      attenuation: sceneBoolFallback(item, current, "attenuation", false),
      maxPixelSize: sceneClampNumberOrCSSVar(item.maxPixelSize, sceneNumber(current.maxPixelSize, 0), 0, Number.POSITIVE_INFINITY),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      rotationX: sceneFallbackNumber(item, current, "rotationX", 0),
      rotationY: sceneFallbackNumber(item, current, "rotationY", 0),
      rotationZ: sceneFallbackNumber(item, current, "rotationZ", 0),
      parentMatrix: sceneNormalizeParentMatrix(item.parentMatrix, current.parentMatrix),
      spinX: sceneFallbackNumber(item, current, "spinX", 0),
      spinY: sceneFallbackNumber(item, current, "spinY", 0),
      spinZ: sceneFallbackNumber(item, current, "spinZ", 0),
      // qualityGroup: G2 QualityLadder layer tagging (see scene.Points.QualityGroup
      // / QualityRung.LayerGroups). Empty means unconditionally visible at
      // every rung — a ladder only gates points layers that opted in. Read by
      // the mount layer's per-frame points filter (sceneFilterPointsByQualityGroups
      // in 20-scene-mount.js), never here — this normalizer only carries the
      // tag through. Same trim/default-"" pattern as the mesh normalizer's
      // qualityGroup field above.
      qualityGroup: typeof item.qualityGroup === "string" && item.qualityGroup.trim()
        ? item.qualityGroup.trim()
        : (typeof current.qualityGroup === "string" ? current.qualityGroup : ""),
      // Inline authored material. The mesh, instanced-mesh and model
      // normalizers all carry these fields through; points did not, and
      // sceneStatePointsWithMaterials only re-attaches NAMED materials
      // (state.materials, keyed by a string point.material). A points layer
      // that authored its own shader inline therefore reached the renderer
      // stripped down to this whitelist, so both backends fell through to
      // the BUILTIN points program: no twinkle, no depth wrap, no per-star
      // impulse. Nothing reported a failure either — the shader was never
      // handed to the GPU to fail — and the render loop still ran, because
      // sceneHasTimeDrivenMaterials reads the RAW props scene. The result
      // was a field that redrew an identical frame forever.
      customVertex: sceneFallbackString(item, current, "customVertex"),
      customFragment: sceneFallbackString(item, current, "customFragment"),
      customVertexWGSL: sceneFallbackString(item, current, "customVertexWGSL"),
      customFragmentWGSL: sceneFallbackString(item, current, "customFragmentWGSL"),
      specularFragmentGLSL: sceneFallbackString(item, current, "specularFragmentGLSL"),
      specularFragmentWGSL: sceneFallbackString(item, current, "specularFragmentWGSL"),
      shaderBackend: sceneFallbackString(item, current, "shaderBackend"),
      shaderSource: sceneFallbackString(item, current, "shaderSource"),
      customUniforms: sceneIsPlainObject(item.customUniforms)
        ? Object.assign({}, item.customUniforms)
        : (sceneIsPlainObject(current.customUniforms) ? Object.assign({}, current.customUniforms) : null),
      shaderLayout: sceneIsPlainObject(item.shaderLayout)
        ? sceneCloneData(item.shaderLayout)
        : (sceneIsPlainObject(current.shaderLayout) ? sceneCloneData(current.shaderLayout) : null),
      shaderSourceFiles: sceneIsPlainObject(item.shaderSourceFiles)
        ? sceneCloneData(item.shaderSourceFiles)
        : (sceneIsPlainObject(current.shaderSourceFiles) ? sceneCloneData(current.shaderSourceFiles) : null),
      ...lifecycle,
    };
    if (positions === current.positions && current._cachedPos) {
      normalized._cachedPos = current._cachedPos;
    }
    if (sizes === current.sizes && current._cachedSizes) {
      normalized._cachedSizes = current._cachedSizes;
    }
    if (colors === current.colors && current._cachedColors) {
      normalized._cachedColors = current._cachedColors;
    }
    if (!normalized._cachedPos && sceneIsNumericTypedArray(positions) && scenePointDataLength(positions) >= normalized.count * 3) {
      normalized._cachedPos = sceneFloat32PointData(positions);
    }
    if (!normalized._cachedSizes && sceneIsNumericTypedArray(sizes) && scenePointDataLength(sizes) >= normalized.count) {
      normalized._cachedSizes = sceneFloat32PointData(sizes);
    }
    if (!normalized._cachedColors && sceneIsNumericTypedArray(colors)) {
      normalized._cachedColors = sceneRGBAFloat32PointColors(colors, normalized.count);
    }
    if (Array.isArray(item.previewPositions)) {
      normalized.previewPositions = item.previewPositions.slice();
    } else if (Array.isArray(current.previewPositions)) {
      normalized.previewPositions = current.previewPositions;
    }
    if (Array.isArray(item.previewSizes)) {
      normalized.previewSizes = item.previewSizes.slice();
    } else if (Array.isArray(current.previewSizes)) {
      normalized.previewSizes = current.previewSizes;
    }
    // LOD (decompression): carry the decoded full/preview arrays and the
    // threshold into the normalized record so sceneApplyLOD can switch
    // it per frame. The active array must alias whichever decoded array
    // it came from, because sceneApplyLOD detects the active side by
    // identity; the other side is a copy.
    var lodFullSource = item._fullPositions != null ? item._fullPositions : current._fullPositions;
    var lodPreviewSource = item._previewPositions != null ? item._previewPositions : current._previewPositions;
    if (lodFullSource != null || lodPreviewSource != null) {
      var lodActiveSource = itemPositions !== null ? item.positions : current.positions;
      var lodFull = scenePointDataBuffer(lodFullSource, true);
      var lodPreview = scenePointDataBuffer(lodPreviewSource, true);
      if (lodActiveSource != null && lodActiveSource === lodFullSource) {
        lodFull = positions;
      } else if (lodActiveSource != null && lodActiveSource === lodPreviewSource) {
        lodPreview = positions;
      }
      if (lodFull) {
        normalized._fullPositions = lodFull;
      }
      if (lodPreview) {
        normalized._previewPositions = lodPreview;
      }
      var lodThresholdValue = sceneNumber(item._lodThreshold, sceneNumber(current._lodThreshold, 0));
      normalized._lodThreshold = lodThresholdValue > 0 ? lodThresholdValue : 20;
    }
    return normalized;
  }

  function scenePoints(props) {
    return rawScenePoints(props).map(function(entry, index) {
      return normalizeScenePointsEntry(entry, index, null);
    });
  }

  function normalizeSceneInstancedMeshEntry(entry, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(entry) ? entry : {};
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const transforms = Array.isArray(item.transforms) ? item.transforms.slice() : (ArrayBuffer.isView(item.transforms) ? item.transforms : (Array.isArray(current.transforms) || ArrayBuffer.isView(current.transforms) ? current.transforms : []));
    const colors = sceneHasOwn(item, "colors")
      ? sceneCloneData(item.colors)
      : (sceneHasOwn(current, "colors") ? current.colors : []);
    const attributes = sceneHasOwn(item, "attributes")
      ? sceneCloneData(item.attributes)
      : (sceneHasOwn(current, "attributes") ? current.attributes : undefined);
    const hasVertices = sceneHasOwn(item, "vertices");
    const vertices = hasVertices
      ? (item.vertices == null ? null : sceneNormalizeInstancedVertexDataCached(item.vertices))
      : (current.vertices || null);
    const kind = normalizeSceneKind(item.kind || current.kind);
    const size = Math.max(0.0001, sceneFallbackNumber(item, current, "size", 1.2));
    const radius = Math.max(0.0001, sceneNumber(item.radius, sceneNumber(current.radius, kind === "torus" ? 0.7 : (size * 0.5))));
    const segmentSource = sceneHasOwn(item, "segments") ? item.segments : current.segments;
    const radialSegmentSource = sceneHasOwn(item, "radialSegments") ? item.radialSegments : current.radialSegments;
    const tubularSegmentSource = sceneHasOwn(item, "tubularSegments") ? item.tubularSegments : current.tubularSegments;
    const mv = (k) => sceneObjectMaterialValue(item, k), mh = (k) => sceneObjectMaterialHasValue(item, k);
    const materialKind = normalizeSceneMaterialKind(sceneObjectMaterialKindValue(item) || current.materialKind);
    const opacity = sceneClampNumberOrCSSVar(mv("opacity"), sceneNumber(current.opacity, sceneDefaultMaterialOpacity(materialKind)), 0, 1);
    const unlit = sceneBool(mv("unlit"), sceneBool(current.unlit, false));
    const numericOpacity = sceneNumber(opacity, sceneNumber(current.opacity, sceneDefaultMaterialOpacity(materialKind)));
    const maskCutoff = sceneNormalizeMaterialAlphaCutoff(mv("alphaCutoff"), current.alphaCutoff);
    const maskOpaque = sceneMaterialMaskActive(maskCutoff) && !sceneMaterialHasDirectAuthoredShaderValues(sceneEffectiveShaderValues(item, current, false));
    const rawBlendMode = mh("blendMode") ? mv("blendMode") : current.blendMode;
    const blendExplicit = sceneMaterialProfileBlendMode(rawBlendMode) !== "" && sceneRoutedBlendExplicit(item, current, mh("blendMode"), "material");
    const blendMode = normalizeSceneMaterialBlendMode(blendExplicit ? rawBlendMode : "", materialKind, numericOpacity, maskOpaque);
    const rawRenderPass = mh("renderPass") ? mv("renderPass") : current.renderPass;
    const passExplicit = sceneMaterialProfileRenderPass(rawRenderPass) !== "" && sceneRoutedPassExplicit(item, current, mh("renderPass"));
    const normalized = {
      id: item.id || current.id || ("scene-instanced-" + index),
      count: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "count", 0))),
      kind,
      vertices,
      material: sceneHasOwn(item, "material")
        ? sceneCloneData(item.material)
        : (sceneHasOwn(current, "material") ? current.material : undefined),
      size,
      width: Math.max(0.0001, sceneFallbackNumber(item, current, "width", size)),
      height: Math.max(0.0001, sceneFallbackNumber(item, current, "height", size)),
      depth: Math.max(0.0001, sceneFallbackNumber(item, current, "depth", size)),
      radius,
      radiusTop: Math.max(0, sceneFallbackNumber(item, current, "radiusTop", radius)),
      radiusBottom: Math.max(0, sceneFallbackNumber(item, current, "radiusBottom", radius)),
      tube: Math.max(0.0001, sceneFallbackNumber(item, current, "tube", 0.3)),
      segments: scenePrimitiveSegmentResolution(segmentSource, 32, 3, 256),
      radialSegments: scenePrimitiveSegmentResolution(radialSegmentSource, 32, 3, 256),
      tubularSegments: scenePrimitiveSegmentResolution(tubularSegmentSource, 16, 3, 128),
      materialKind,
      color: typeof mv("color") === "string" && mv("color") ? mv("color") : (typeof current.color === "string" ? current.color : "#8de1ff"),
      texture: typeof mv("texture") === "string" ? mv("texture").trim() : (typeof current.texture === "string" ? current.texture : ""),
      opacity,
      unlit,
      emissive: sceneNonnegativeNumberOrCSSVar(mv("emissive"), sceneNonnegativeNumberOrCSSVar(current.emissive, sceneDefaultMaterialEmissive(materialKind))),
      emissiveColor: sceneCopyFiniteRGB(mv("emissiveColor"), current.emissiveColor),
      roughness: sceneNumberOrCSSVar(mv("roughness"), sceneNumber(current.roughness, 0.5)),
      metalness: sceneNumberOrCSSVar(mv("metalness"), sceneNumber(current.metalness, 0)),
      ior: sceneNormalizeMaterialIor(mv("ior"), current.ior),
      normalScale: sceneNumber(mv("normalScale"), sceneNumber(current.normalScale, 1)),
      normalUVScale: sceneNormalUVScale(mv("normalUVScale"), current.normalUVScale),
      occlusionStrength: clamp01(sceneNumber(mv("occlusionStrength"), sceneNumber(current.occlusionStrength, 1))),
      ...sceneMaterialUVSets(mv("occlusionTexCoord") ?? current.occlusionTexCoord, mv("emissiveTexCoord") ?? current.emissiveTexCoord),
      specularIntensity: sceneNormalizeMaterialSpecularIntensity(mv("specularIntensity"), current.specularIntensity),
      specularColor: sceneNormalizeMaterialSpecularColor(mv("specularColor"), current.specularColor),
      ...sceneNormalizeMaterialLobes(item, current),
      alphaCutoff: sceneNormalizeMaterialAlphaCutoff(mv("alphaCutoff"), current.alphaCutoff),
      detail: sceneNormalizeDetail(mv("detail") === undefined ? current.detail : mv("detail")),
      normalMap: sceneMaterialString(item, current, "normalMap", true),
      roughnessMap: sceneMaterialString(item, current, "roughnessMap", true),
      metalnessMap: sceneMaterialString(item, current, "metalnessMap", true),
      occlusionMap: sceneMaterialString(item, current, "occlusionMap", true),
      ormMap: sceneMaterialString(item, current, "ormMap", true),
      heightMap: sceneMaterialString(item, current, "heightMap", true),
      neuralBRDF: sceneMaterialString(item, current, "neuralBRDF", true),
      parallaxScale: Math.max(0, Math.min(0.15, sceneFallbackNumber(item, current, "parallaxScale", 0))),
      emissiveMap: sceneMaterialString(item, current, "emissiveMap", true),
      textureDescriptors: normalizeSceneMaterialTextureDescriptors(mv("textureDescriptors"), current.textureDescriptors, item),
      blendMode,
      _blendModeDerived: !blendExplicit,
      _renderPassDerived: !passExplicit,
      renderPass: normalizeSceneMaterialRenderPass(
        passExplicit ? rawRenderPass : "",
        blendMode,
        numericOpacity,
        materialKind,
        maskOpaque,
      ),
      wireframe: sceneBool(mh("wireframe") ? mv("wireframe") : current.wireframe, false),
      doubleSided: sceneBool(mh("doubleSided") ? mv("doubleSided") : current.doubleSided, false),
      depthWrite: mh("depthWrite") ? sceneBool(mv("depthWrite"), true) : current.depthWrite,
      overlay: sceneOverlayMode(sceneHasOwn(item, "overlay") ? item : current),
      overlayOrder: sceneFallbackNumber(item, current, "overlayOrder", 0),
      lineDash: sceneBool(mh("lineDash") ? mv("lineDash") : current.lineDash, false),
      dashSize: sceneNumber(mv("dashSize"), sceneNumber(current.dashSize, 0)),
      gapSize: sceneNumber(mv("gapSize"), sceneNumber(current.gapSize, 0)),
      ...sceneNormalizedShaderFields(item, current, true),
      cullKernelWGSL: typeof mv("cullKernelWGSL") === "string" ? mv("cullKernelWGSL").trim() : (typeof current.cullKernelWGSL === "string" ? current.cullKernelWGSL : ""),
      cullKernelEntry: typeof mv("cullKernelEntry") === "string" ? mv("cullKernelEntry").trim() : (typeof current.cullKernelEntry === "string" ? current.cullKernelEntry : ""),
      cullRadius: sceneNumber(mv("cullRadius"), sceneNumber(current.cullRadius, 0)),
      cullBackend: typeof mv("cullBackend") === "string" ? mv("cullBackend").trim().toLowerCase() : (typeof current.cullBackend === "string" ? current.cullBackend : ""),
      transforms,
      colors,
      attributes,
      pickable: sceneHasOwn(item, "pickable")
        ? sceneBool(item.pickable, true)
        : (sceneHasOwn(current, "pickable") ? sceneBool(current.pickable, true) : undefined),
      castShadow: sceneBoolFallback(item, current, "castShadow", false),
      receiveShadow: sceneBoolFallback(item, current, "receiveShadow", false),
      // Scatter (scene/scatter.go): the distance band, its cell centre and the wind sway; terrain.ts selects the bands.
      ...(({ lodGroup, lodLevel, lodMinDistance, lodMaxDistance, x, y, z, wind }) => ({ lodGroup, lodLevel, lodMinDistance, lodMaxDistance, x, y, z, wind }))(item.lodGroup || item.wind ? item : current),
      ...lifecycle,
    };
    if (transforms === current.transforms && current._cachedTransforms) {
      normalized._cachedTransforms = current._cachedTransforms;
    }
    if (colors === current.colors && current._cachedInstanceColors) {
      normalized._cachedInstanceColors = current._cachedInstanceColors;
    }
    for (const k of ["transformRevision", "colorRevision"]) if (item[k] > 0 || current[k] > 0) normalized[k] = item[k] > 0 ? item[k] : current[k];
    return normalized;
  }

  function sceneInstancedMeshes(props) {
    return rawSceneInstancedMeshes(props).map(function(entry, index) {
      return normalizeSceneInstancedMeshEntry(entry, index, null);
    });
  }

  function normalizeSceneComputeEmitter(raw, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(raw) ? raw : {};
    return {
      kind: typeof item.kind === "string" && item.kind ? item.kind : (typeof current.kind === "string" ? current.kind : "point"),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      rotationX: sceneFallbackNumber(item, current, "rotationX", 0),
      rotationY: sceneFallbackNumber(item, current, "rotationY", 0),
      rotationZ: sceneFallbackNumber(item, current, "rotationZ", 0),
      spinX: sceneFallbackNumber(item, current, "spinX", 0),
      spinY: sceneFallbackNumber(item, current, "spinY", 0),
      spinZ: sceneFallbackNumber(item, current, "spinZ", 0),
      radius: Math.max(0, sceneFallbackNumber(item, current, "radius", 0)),
      rate: Math.max(0, sceneFallbackNumber(item, current, "rate", 0)),
      lifetime: Math.max(0.01, sceneFallbackNumber(item, current, "lifetime", 1)),
      arms: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "arms", 0))),
      wind: sceneNumberOrCSSVar(item.wind, sceneNumber(current.wind, 0)),
      scatter: Math.max(0, sceneFallbackNumber(item, current, "scatter", 0)),
    };
  }

  function normalizeSceneComputeForce(raw, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(raw) ? raw : {};
    return {
      kind: typeof item.kind === "string" && item.kind ? item.kind : (typeof current.kind === "string" ? current.kind : ""),
      strength: sceneFallbackNumber(item, current, "strength", 0),
      x: sceneFallbackNumber(item, current, "x", 0),
      y: sceneFallbackNumber(item, current, "y", 0),
      z: sceneFallbackNumber(item, current, "z", 0),
      frequency: sceneFallbackNumber(item, current, "frequency", 0),
      id: current.id || ("scene-force-" + index),
    };
  }

  function normalizeSceneComputeMaterial(raw, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(raw) ? raw : {};
    return {
      color: typeof item.color === "string" && item.color ? item.color : (typeof current.color === "string" ? current.color : "#ffffff"),
      colorEnd: typeof item.colorEnd === "string" && item.colorEnd ? item.colorEnd : (typeof current.colorEnd === "string" ? current.colorEnd : ""),
      style: normalizeScenePointStyle(item.style, current.style),
      size: sceneClampNumberOrCSSVar(item.size, sceneNumber(current.size, 1), 0, Number.POSITIVE_INFINITY),
      sizeEnd: sceneClampNumberOrCSSVar(item.sizeEnd, sceneNumber(current.sizeEnd, sceneNumber(current.size, 1)), 0, Number.POSITIVE_INFINITY),
      opacity: sceneClampNumberOrCSSVar(item.opacity, sceneNumber(current.opacity, 1), 0, 1),
      opacityEnd: sceneClampNumberOrCSSVar(item.opacityEnd, sceneNumber(current.opacityEnd, sceneNumber(current.opacity, 1)), 0, 1),
      blendMode: normalizeSceneMaterialBlendMode(item.blendMode || current.blendMode, "flat", sceneFallbackNumber(item, current, "opacity", 1)),
      attenuation: sceneBoolFallback(item, current, "attenuation", false),
      minPixelSize: sceneClampNumberOrCSSVar(item.minPixelSize, sceneNumber(current.minPixelSize, 0), 0, Number.POSITIVE_INFINITY),
      maxPixelSize: sceneClampNumberOrCSSVar(item.maxPixelSize, sceneNumber(current.maxPixelSize, 0), 0, Number.POSITIVE_INFINITY),
      softDistance: sceneClampNumberOrCSSVar(item.softDistance, sceneNumber(current.softDistance, 0), 0, Number.POSITIVE_INFINITY),
    };
  }

  function normalizeSceneComputeParticlesEntry(entry, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(entry) ? entry : {};
    const lifecycle = sceneNormalizeLifecycle(item, current);
    const emitterSource = sceneHasOwn(item, "emitter") ? item.emitter : current.emitter;
    const materialSource = sceneHasOwn(item, "material") ? item.material : current.material;
    const forcesSource = Array.isArray(item.forces) ? item.forces : (Array.isArray(current.forces) ? current.forces : []);
    const normalized = {
      id: item.id || current.id || ("scene-particles-" + index),
      count: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "count", 0))),
      emitter: normalizeSceneComputeEmitter(emitterSource, current.emitter),
      forces: forcesSource.map(function(force, forceIndex) {
        return normalizeSceneComputeForce(force, forceIndex, Array.isArray(current.forces) ? current.forces[forceIndex] : null);
      }),
      material: normalizeSceneComputeMaterial(materialSource, current.material),
      bounds: Math.max(0, sceneFallbackNumber(item, current, "bounds", 0)),
      ...lifecycle,
    };
    [
      "computeWGSL", "computeEntry", "computeBackend", "computeWGSLRef",
      "renderVertex", "renderFragment", "renderVertexWGSL", "renderFragmentWGSL",
      "renderVertexRef", "renderFragmentRef", "renderVertexWGSLRef", "renderFragmentWGSLRef",
      "renderShaderBackend",
    ].forEach(function(field) {
      normalized[field] = typeof item[field] === "string" ? item[field] : (typeof current[field] === "string" ? current[field] : "");
    });
    normalized.renderUniforms = sceneIsPlainObject(item.renderUniforms)
      ? sceneCloneData(item.renderUniforms)
      : (sceneIsPlainObject(current.renderUniforms) ? sceneCloneData(current.renderUniforms) : null);
    normalized.renderShaderLayout = sceneIsPlainObject(item.renderShaderLayout)
      ? sceneCloneData(item.renderShaderLayout)
      : (sceneIsPlainObject(current.renderShaderLayout) ? sceneCloneData(current.renderShaderLayout) : null);
    return normalized;
  }

  function sceneComputeParticles(props) {
    return rawSceneComputeParticles(props).map(function(entry, index) {
      return normalizeSceneComputeParticlesEntry(entry, index, null);
    });
  }

  const SCENE_WATER_SOURCE_ID_FIELDS = ["computeSource", "materialSource"];
  const SCENE_WATER_SOURCE_FILE_MAP_FIELDS = ["computeSourceFiles", "materialSourceFiles"];

  const SCENE_WATER_SHADER_STRING_FIELDS = [
    "seedWGSL", "dropWGSL", "displacementWGSL", "simulationWGSL", "normalWGSL", "causticsWGSL",
    "poolVertexWGSL", "poolFragmentWGSL", "surfaceVertexWGSL", "surfaceFragmentWGSL", "surfaceBelowFragmentWGSL", "objectShadowWGSL",
    "objectMeshShadowVertexWGSL", "objectMeshShadowFragmentWGSL",
  ];
  SCENE_WATER_SHADER_STRING_FIELDS.push(...SCENE_WATER_SHADER_STRING_FIELDS.map(name => name + "Ref"));

  // Ordered so sceneMergeWaterShaderSources keeps the original assignment
  // order: string ID fields, file-map fields, then shader string fields
  // (including their *Ref variants).
  const SCENE_WATER_SOURCE_MERGE_FIELDS = [
    ...SCENE_WATER_SOURCE_ID_FIELDS,
    ...SCENE_WATER_SOURCE_FILE_MAP_FIELDS,
    ...SCENE_WATER_SHADER_STRING_FIELDS,
  ];

  const SCENE_WATER_SELENA_WGSL_STEMS = [
    "seed", "drop", "displacement", "simulation", "normal", "pool",
    "surface", "surfaceBelow", "caustics", "objectShadow", "compoundShadow", "objectMeshShadow",
  ];

  function sceneWaterSystemID(entry, index) {
    return entry && typeof entry.id === "string" && entry.id ? entry.id : ("scene-water-" + index);
  }

  function sceneMergeWaterShaderSources(sourceMap, entry, index) {
    if (!sourceMap || !entry || typeof entry !== "object") return;
    const id = sceneWaterSystemID(entry, index);
    const current = sourceMap.get(id) || { id: id };
    let changed = false;
    for (let i = 0; i < SCENE_WATER_SOURCE_MERGE_FIELDS.length; i += 1) {
      const name = SCENE_WATER_SOURCE_MERGE_FIELDS[i];
      if (name.endsWith("SourceFiles")) {
        if (sceneIsPlainObject(entry[name])) {
          current[name] = sceneCloneData(entry[name]);
          changed = true;
        }
      } else if (typeof entry[name] === "string" && entry[name].trim()) {
        current[name] = entry[name];
        changed = true;
      }
    }
    if (changed) sourceMap.set(id, current);
  }

  function sceneWaterShaderSourceMap(entries) {
    const sourceMap = new Map();
    const source = Array.isArray(entries) ? entries : [];
    for (let i = 0; i < source.length; i += 1) {
      sceneMergeWaterShaderSources(sourceMap, source[i], i);
    }
    return sourceMap;
  }

  function scenePublishWaterShaderSourceMap(sourceMap) {
    if (typeof window === "undefined" || !sourceMap || typeof sourceMap.forEach !== "function") return;
    const published = window.__gosx_scene3d_water_shader_sources_by_id || {};
    sourceMap.forEach(function(record, id) {
      if (!record || typeof record !== "object") return;
      published[id] = Object.assign({}, published[id] || {}, record);
    });
    window.__gosx_scene3d_water_shader_sources_by_id = published;
  }

  function normalizeSceneWaterSystemEntry(entry, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(entry) ? entry : {};
    const waterShaderString = function(name) {
      return typeof item[name] === "string" && item[name].trim()
        ? item[name]
        : (typeof current[name] === "string" ? current[name] : "");
    };
    const normalized = {
      id: item.id || current.id || ("scene-water-" + index),
      interactionProfile: typeof item.interactionProfile === "string" ? item.interactionProfile : (typeof current.interactionProfile === "string" ? current.interactionProfile : ""),
      interactionTarget: typeof item.interactionTarget === "string" ? item.interactionTarget : (typeof current.interactionTarget === "string" ? current.interactionTarget : ""),
      interactionObject: typeof item.interactionObject === "string" ? item.interactionObject : (typeof current.interactionObject === "string" ? current.interactionObject : ""),
      resolution: Math.max(1, Math.floor(sceneFallbackNumber(item, current, "resolution", 256))),
      surfaceResolution: Math.max(2, Math.floor(sceneNumber(item.surfaceResolution, sceneNumber(current.surfaceResolution, sceneFallbackNumber(item, current, "resolution", 256))))),
      poolShape: typeof item.poolShape === "string" && item.poolShape ? item.poolShape : (typeof current.poolShape === "string" ? current.poolShape : "Box"),
      poolWidth: Math.max(0.001, sceneFallbackNumber(item, current, "poolWidth", 1)),
      poolHeight: Math.max(0.001, sceneFallbackNumber(item, current, "poolHeight", 1)),
      poolLength: Math.max(0.001, sceneFallbackNumber(item, current, "poolLength", 1)),
      renderPool: sceneBoolFallback(item, current, "renderPool", true),
      cornerRadius: Math.max(0, sceneFallbackNumber(item, current, "cornerRadius", 0)),
      waveSpeed: sceneFallbackNumber(item, current, "waveSpeed", 1),
      damping: sceneFallbackNumber(item, current, "damping", 0.995),
      normalScale: sceneFallbackNumber(item, current, "normalScale", 1),
      seedDrops: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "seedDrops", 0))),
      dropRadius: Math.max(0, sceneFallbackNumber(item, current, "dropRadius", 0.03)),
      dropStrength: sceneFallbackNumber(item, current, "dropStrength", 0.01),
      dropEventID: Math.max(0, Math.floor(sceneFallbackNumber(item, current, "dropEventID", 0))),
      dropX: Math.max(-1, Math.min(1, sceneFallbackNumber(item, current, "dropX", 0))),
      dropZ: Math.max(-1, Math.min(1, sceneFallbackNumber(item, current, "dropZ", 0))),
      dropEventRadius: Math.max(0, sceneNumber(item.dropEventRadius, sceneNumber(current.dropEventRadius, sceneFallbackNumber(item, current, "dropRadius", 0.03)))),
      dropEventStrength: sceneNumber(item.dropEventStrength, sceneNumber(current.dropEventStrength, sceneFallbackNumber(item, current, "dropStrength", 0.01))),
      tileTexture: sceneFallbackString(item, current, "tileTexture"),
      cubeMap: sceneFallbackString(item, current, "cubeMap"),
      shallowColor: sceneFallbackString(item, current, "shallowColor"),
      deepColor: sceneFallbackString(item, current, "deepColor"),
      aboveWaterColorR: sceneFallbackNumber(item, current, "aboveWaterColorR", 0),
      aboveWaterColorG: sceneFallbackNumber(item, current, "aboveWaterColorG", 0),
      aboveWaterColorB: sceneFallbackNumber(item, current, "aboveWaterColorB", 0),
      causticsResolution: Math.max(0, Math.floor(sceneNumber(item.causticsResolution, sceneNumber(current.causticsResolution, 0)))),
      objectTextureResolution: Math.max(0, Math.floor(sceneNumber(item.objectTextureResolution, sceneNumber(current.objectTextureResolution, 0)))),
      objectTextureResolutionMode: typeof item.objectTextureResolutionMode === "string" ? item.objectTextureResolutionMode : (typeof current.objectTextureResolutionMode === "string" ? current.objectTextureResolutionMode : ""),
      objectTexturePixelBudget: Math.max(0, Math.floor(sceneNumber(item.objectTexturePixelBudget, sceneNumber(current.objectTexturePixelBudget, 0)))),
      objectShadowResolution: Math.max(0, Math.floor(sceneNumber(item.objectShadowResolution, sceneNumber(current.objectShadowResolution, 0)))),
      caustics: sceneBoolFallback(item, current, "caustics", true),
      reflection: sceneBoolFallback(item, current, "reflection", true),
      refraction: sceneBoolFallback(item, current, "refraction", true),
      paused: sceneBoolFallback(item, current, "paused", false),
      followCamera: sceneBoolFallback(item, current, "followCamera", false),
      lightDirectionX: sceneFallbackNumber(item, current, "lightDirectionX", 2),
      lightDirectionY: sceneFallbackNumber(item, current, "lightDirectionY", 3),
      lightDirectionZ: sceneFallbackNumber(item, current, "lightDirectionZ", -1),
      activeObject: sceneFallbackString(item, current, "activeObject"),
      objectKind: sceneFallbackString(item, current, "objectKind"),
      objectX: sceneFallbackNumber(item, current, "objectX", 0),
      objectY: sceneFallbackNumber(item, current, "objectY", 0),
      objectZ: sceneFallbackNumber(item, current, "objectZ", 0),
      objectPreviousSet: sceneBoolFallback(item, current, "objectPreviousSet", false),
      objectPreviousX: sceneNumber(item.objectPreviousX, sceneNumber(current.objectPreviousX, 0)),
      objectPreviousY: sceneFallbackNumber(item, current, "objectPreviousY", 0),
      objectPreviousZ: sceneFallbackNumber(item, current, "objectPreviousZ", 0),
      objectRadius: Math.max(0, sceneFallbackNumber(item, current, "objectRadius", 0)),
      objectHalfSizeX: Math.max(0, sceneFallbackNumber(item, current, "objectHalfSizeX", 0)),
      objectHalfSizeY: Math.max(0, sceneFallbackNumber(item, current, "objectHalfSizeY", 0)),
      objectHalfSizeZ: Math.max(0, sceneFallbackNumber(item, current, "objectHalfSizeZ", 0)),
      objectDriftX: sceneFallbackNumber(item, current, "objectDriftX", 0),
      objectDriftY: sceneFallbackNumber(item, current, "objectDriftY", 0),
      objectDriftZ: sceneFallbackNumber(item, current, "objectDriftZ", 0),
      objectBobAmplitude: Math.max(0, sceneFallbackNumber(item, current, "objectBobAmplitude", 0)),
      objectBobSpeed: Math.max(0, sceneFallbackNumber(item, current, "objectBobSpeed", 0)),
      objectDisplacementScale: Math.max(0, sceneFallbackNumber(item, current, "objectDisplacementScale", 1)),
      objectDisplacementSpheres: normalizeSceneWaterDisplacementSpheres(item.objectDisplacementSpheres, current.objectDisplacementSpheres),
      // objectDisplacementEvents/dropEvents: bounded one-shot event queues
      // (id-tagged) consumed by the WebGL/WebGPU water renderers to replay
      // every queued splash/swept-volume-wake this frame instead of only the
      // latest scalar. Passed through here (not just carried on the raw
      // SET_PARTICLES command payload) so they survive
      // applySceneParticlesCommand -> normalizeSceneWaterSystemEntry, the
      // path every managed-control-forms drop/object-switch command
      // actually takes at runtime.
      objectDisplacementEvents: normalizeSceneWaterOneShotEvents(item.objectDisplacementEvents, current.objectDisplacementEvents),
      dropEvents: normalizeSceneWaterOneShotEvents(item.dropEvents, current.dropEvents),
      computeBackend: typeof item.computeBackend === "string" && item.computeBackend ? item.computeBackend : (typeof current.computeBackend === "string" ? current.computeBackend : "elio"),
      materialBackend: typeof item.materialBackend === "string" && item.materialBackend ? item.materialBackend : (typeof current.materialBackend === "string" ? current.materialBackend : "selena"),
      computeSource: typeof item.computeSource === "string" ? item.computeSource : (typeof current.computeSource === "string" ? current.computeSource : ""),
      materialSource: typeof item.materialSource === "string" ? item.materialSource : (typeof current.materialSource === "string" ? current.materialSource : ""),
      computeSourceFiles: sceneIsPlainObject(item.computeSourceFiles) ? sceneCloneData(item.computeSourceFiles) : (sceneIsPlainObject(current.computeSourceFiles) ? sceneCloneData(current.computeSourceFiles) : null),
      materialSourceFiles: sceneIsPlainObject(item.materialSourceFiles) ? sceneCloneData(item.materialSourceFiles) : (sceneIsPlainObject(current.materialSourceFiles) ? sceneCloneData(current.materialSourceFiles) : null),
      // shaderDescriptors carries the per-shader Selena host binding descriptor
      // (bindings.Layout JSON), keyed by logical shader name (e.g. "pool").
      // Passed through unfiltered like *SourceFiles above so the generic
      // descriptor-driven Selena render path (16a-scene-webgpu.js) can read
      // shaderDescriptors.pool for the pool pass.
      shaderDescriptors: sceneIsPlainObject(item.shaderDescriptors) ? sceneCloneData(item.shaderDescriptors) : (sceneIsPlainObject(current.shaderDescriptors) ? sceneCloneData(current.shaderDescriptors) : null),
      // seedSelenaWGSL..objectMeshShadowSelenaWGSL are the Selena-emitted
      // WGSL modules for the feedback kernels and render passes, consumed by
      // the generic descriptor-driven Selena paths in 16a-scene-webgpu.js.
      // The hand-written *WGSL/*WGSLRef water slots have been retired now
      // that Selena is the sole primary WGSL source ahead of the builtin
      // SCENE_WATER_*_SOURCE runtime fallback (see 16a-scene-webgpu.js).
    };
    for (let i = 0; i < SCENE_WATER_SELENA_WGSL_STEMS.length; i += 1) {
      const name = SCENE_WATER_SELENA_WGSL_STEMS[i] + "SelenaWGSL";
      normalized[name] = waterShaderString(name);
    }
    return normalized;
  }

  function normalizeSceneWaterDisplacementSpheres(value, fallback) {
    const source = Array.isArray(value) ? value : (Array.isArray(fallback) ? fallback : []);
    const out = [];
    for (let i = 0; i < source.length && out.length < 64; i++) {
      const raw = source[i];
      let offsetX = 0;
      let offsetY = 0;
      let offsetZ = 0;
      let radius = 0;
      if (Array.isArray(raw)) {
        offsetX = sceneNumber(raw[0], 0);
        offsetY = sceneNumber(raw[1], 0);
        offsetZ = sceneNumber(raw[2], 0);
        radius = sceneNumber(raw[3], 0);
      } else if (sceneIsPlainObject(raw)) {
        const offset = sceneIsPlainObject(raw.offset) ? raw.offset : {};
        offsetX = sceneNumber(sceneHasOwn(raw, "offsetX") ? raw.offsetX : offset.x, 0);
        offsetY = sceneNumber(sceneHasOwn(raw, "offsetY") ? raw.offsetY : offset.y, 0);
        offsetZ = sceneNumber(sceneHasOwn(raw, "offsetZ") ? raw.offsetZ : offset.z, 0);
        radius = sceneNumber(raw.radius, 0);
      }
      if (radius <= 0) continue;
      out.push({
        offsetX: offsetX,
        offsetY: offsetY,
        offsetZ: offsetZ,
        radius: Math.max(0, radius),
      });
    }
    return out;
  }

  // normalizeSceneWaterOneShotEvents: clones a bounded id-tagged one-shot
  // event queue array (objectDisplacementEvents / dropEvents) through the
  // command pipeline. Prefers the incoming command's array when present
  // (even if empty -- an explicit [] means "nothing new queued this frame");
  // only falls back to the prior normalized entry's array when the field is
  // entirely absent from the command payload, matching how every other
  // optional water field here treats item vs. current. Consumers dedupe by
  // monotonic id (see dispatchWaterObjectDisplacementEvents/
  // dispatchWaterDropEvents and their WebGL queueWaterEvents counterpart),
  // so replaying already-consumed ids from the fallback is harmless.
  function normalizeSceneWaterOneShotEvents(value, fallback) {
    const source = Array.isArray(value) ? value : (Array.isArray(fallback) ? fallback : []);
    const out = [];
    for (let i = 0; i < source.length && out.length < 32; i++) {
      const raw = source[i];
      if (!sceneIsPlainObject(raw)) continue;
      out.push(sceneCloneData(raw));
    }
    return out;
  }

  function sceneWaterSystems(props) {
    return rawSceneWaterSystems(props).map(function(entry, index) {
      return normalizeSceneWaterSystemEntry(entry, index, null);
    });
  }

  function normalizeSceneMaterialRecord(raw, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(raw) ? raw : {};
    const kind = normalizeSceneMaterialKind(item.kind || item.materialKind || current.kind);
    const colorSpecified = typeof item.color === "string" && item.color !== "";
    const opacitySpecified = sceneHasOwn(item, "opacity");
    const blendModeSpecified = sceneHasOwn(item, "blendMode") && String(item.blendMode || "").trim() !== "";
    const depthWriteSpecified = sceneHasOwn(item, "depthWrite");
    const opacity = sceneClampNumberOrCSSVar(item.opacity, sceneNumber(current.opacity, sceneDefaultMaterialOpacity(kind)), 0, 1);
    const numericOpacity = sceneNumber(opacity, sceneNumber(current.opacity, sceneDefaultMaterialOpacity(kind)));
    const maskCutoff = sceneObjectMaterialValue(item, "alphaCutoff") !== undefined
      ? sceneNormalizeMaterialAlphaCutoff(
        sceneObjectMaterialValue(item, "alphaCutoff"),
        current.alphaCutoff !== undefined
          ? sceneNormalizeMaterialAlphaCutoff(current.alphaCutoff, null)
          : null)
      : (current.alphaCutoff !== undefined
        ? sceneNormalizeMaterialAlphaCutoff(current.alphaCutoff, null)
        : undefined);
    const maskOpaque = sceneMaterialMaskActive(maskCutoff) &&
      !sceneMaterialHasDirectAuthoredShaderValues(
        sceneEffectiveShaderValues(item, current, true));
    const rawBlendMode = item.blendMode || current.blendMode;
    const blendExplicit = sceneMaterialProfileBlendMode(rawBlendMode) !== "" &&
      sceneRoutedBlendExplicit(item, current, blendModeSpecified, "direct");
    const blendMode = normalizeSceneMaterialBlendMode(
      blendExplicit ? rawBlendMode : "",
      kind,
      numericOpacity,
      maskOpaque,
    );
    const rawRenderPass = item.renderPass || current.renderPass;
    const passExplicit = sceneMaterialProfileRenderPass(rawRenderPass) !== "" &&
      sceneRoutedPassExplicit(item, current, !!item.renderPass, "direct");
    const out = {
      id: typeof item.id === "string" && item.id ? item.id : (typeof current.id === "string" ? current.id : ""),
      name: typeof item.name === "string" && item.name ? item.name : (typeof current.name === "string" ? current.name : ("scene-material-" + index)),
      kind,
      color: typeof item.color === "string" && item.color ? item.color : (typeof current.color === "string" ? current.color : "#8de1ff"),
      texture: typeof item.texture === "string" ? item.texture.trim() : (typeof current.texture === "string" ? current.texture : ""),
      opacity,
      emissive: sceneNonnegativeNumberOrCSSVar(
        item.emissive,
        sceneNonnegativeNumberOrCSSVar(current.emissive, sceneDefaultMaterialEmissive(kind)),
      ),
      roughness: sceneNumberOrCSSVar(item.roughness, sceneNumber(current.roughness, 0.5)),
      metalness: sceneNumberOrCSSVar(item.metalness, sceneNumber(current.metalness, 0)),
      ior: sceneNormalizeMaterialIor(item.ior, current.ior),
      normalScale: sceneFallbackNumber(item, current, "normalScale", 1),
      normalUVScale: sceneNormalUVScale(item.normalUVScale, current.normalUVScale),
      occlusionStrength: clamp01(sceneFallbackNumber(item, current, "occlusionStrength", 1)),
      ...sceneMaterialUVSets(item.occlusionTexCoord ?? current.occlusionTexCoord, item.emissiveTexCoord ?? current.emissiveTexCoord),
      specularIntensity: sceneNormalizeMaterialSpecularIntensity(item.specularIntensity, current.specularIntensity),
      specularColor: sceneNormalizeMaterialSpecularColor(item.specularColor, current.specularColor),
      ...sceneNormalizeMaterialLobes(item, current),
      detail: sceneNormalizeDetail(item.detail === undefined ? current.detail : item.detail),
      normalMap: sceneMaterialString(item, current, "normalMap", false),
      roughnessMap: sceneMaterialString(item, current, "roughnessMap", false),
      metalnessMap: sceneMaterialString(item, current, "metalnessMap", false),
      occlusionMap: sceneMaterialString(item, current, "occlusionMap", false),
      ormMap: sceneMaterialString(item, current, "ormMap", false),
      heightMap: sceneMaterialString(item, current, "heightMap", false),
      neuralBRDF: sceneMaterialString(item, current, "neuralBRDF", false),
      parallaxScale: Math.max(0, Math.min(0.15, sceneNumber(item.parallaxScale, 0))),
      emissiveMap: sceneMaterialString(item, current, "emissiveMap", false),
      textureDescriptors: normalizeSceneMaterialTextureDescriptors(item.textureDescriptors, current.textureDescriptors, item),
      blendMode,
      _blendModeDerived: !blendExplicit,
      _renderPassDerived: !passExplicit,
      renderPass: normalizeSceneMaterialRenderPass(
        passExplicit ? rawRenderPass : "",
        blendMode,
        numericOpacity,
        kind,
        maskOpaque,
      ),
      wireframe: sceneBoolFallback(item, current, "wireframe", false),
      doubleSided: sceneHasOwn(item, "doubleSided") ? sceneBool(item.doubleSided, false) : current.doubleSided,
      lineDash: sceneBoolFallback(item, current, "lineDash", false),
      dashSize: sceneFallbackNumber(item, current, "dashSize", 0),
      gapSize: sceneFallbackNumber(item, current, "gapSize", 0),
      ...sceneNormalizedShaderFields(item, current, false),
      depthWrite: sceneHasOwn(item, "depthWrite") ? sceneBool(item.depthWrite, true) : current.depthWrite,
      // Screen-space floor/cap a named material may declare for the point
      // layers bound to it. A GLB-derived layer carries no Points struct of
      // its own, so the material is its only route to a pixel floor — and
      // without one an attenuated layer scintillates as it moves.
      minPixelSize: sceneFallbackNumber(item, current, "minPixelSize", 0),
      maxPixelSize: sceneFallbackNumber(item, current, "maxPixelSize", 0),
      variantKey: typeof item._variantKey === "string" ? item._variantKey : (typeof current.variantKey === "string" ? current.variantKey : ""),
      _colorSpecified: colorSpecified || current._colorSpecified === true,
      _opacitySpecified: opacitySpecified || current._opacitySpecified === true,
      _blendModeSpecified: blendModeSpecified || current._blendModeSpecified === true,
      _depthWriteSpecified: depthWriteSpecified || current._depthWriteSpecified === true,
    };
    const emissiveColor = sceneCopyFiniteRGB(item.emissiveColor, current.emissiveColor);
    if (emissiveColor) out.emissiveColor = emissiveColor;
    // Normalize unlit from the raw record value: omission and own undefined
    // inherit the current flag; malformed values fall back to it too, so a
    // bad override can neither erase the inherited flag nor define a new one.
    // Only a valid boolean (or inherited valid flag) reaches the output.
    const normalizedUnlit = sceneBool(
      sceneObjectMaterialValue(item, "unlit"),
      sceneBool(current.unlit, undefined),
    );
    if (normalizedUnlit !== undefined) {
      out.unlit = normalizedUnlit;
    }
    const rawAlphaCutoff = sceneObjectMaterialValue(item, "alphaCutoff");
    if (rawAlphaCutoff !== undefined) {
      out.alphaCutoff = sceneNormalizeMaterialAlphaCutoff(rawAlphaCutoff, sceneNormalizeMaterialAlphaCutoff(current.alphaCutoff, null));
    } else if (current.alphaCutoff !== undefined) {
      out.alphaCutoff = sceneNormalizeMaterialAlphaCutoff(current.alphaCutoff, null);
    }
    out.key = sceneMaterialProfileKey(out);
    out.shaderData = sceneMaterialShaderData(out);
    return out;
  }

  function sceneMaterials(props, capability) {
    return sceneNormalizeMaterialList(rawSceneMaterials(props), capability);
  }

  function sceneNormalizeMaterialList(materials, capability) {
    const entries = Array.isArray(materials) ? materials : [];
    return entries.map(function(entry, index) {
      return normalizeSceneMaterialRecord(sceneMaterialRecordForCapability(entry, capability), index, null);
    });
  }

  // SCENE_POST_KIND_CANONICAL maps a case-folded post-effect kind onto the EXACT
  // spelling both render backends dispatch on. The WebGPU (16a-scene-webgpu.js
  // `switch (effect.kind)`) and WebGL (16-scene-webgl.js, same switch) chains
  // compare against the SCENE_POST_* constants with ===, and three of those
  // constants are camelCase: "toneMapping", "colorGrade" and "customPost".
  //
  // This normalizer used to force kind through .toLowerCase(), which silently
  // rewrote those three to "tonemapping"/"colorgrade"/"custompost". They then
  // fell through both switches to `default: break;` — the effect stayed in
  // state.postEffects, still counted toward the post-effects mount attribute,
  // and the post chain still ran its final blit, so every health signal looked
  // green while the pass itself never rendered a single pixel. Only the kinds
  // that happen to be all-lowercase (bloom/ssao/dof/fxaa/vignette) survived.
  //
  // Fold case for MATCHING, then hand back the canonical spelling.
  const SCENE_POST_KIND_CANONICAL = {
    tonemapping: "toneMapping",
    tonemap: "toneMapping",
    bloom: "bloom",
    vignette: "vignette",
    colorgrade: "colorGrade",
    "color-grade": "colorGrade",
    "color-grading": "colorGrade",
    ssao: "ssao",
    contactshadows: "contactShadows",
    "contact-shadows": "contactShadows",
    dof: "dof",
    fxaa: "fxaa",
    godrays: "godRays",
    grain: "grain",
    decals: "decals",
    motionblur: "motionBlur",
    taa: "taa",
    custompost: "customPost",
    "custom-post": "customPost",
  };

  function sceneCanonicalPostEffectKind(raw) {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      return "";
    }
    // An unrecognized kind keeps the author's EXACT spelling. A kind this
    // runtime does not know may still be dispatched by a newer backend or a
    // downstream consumer, and case-folding it would break that pass the same
    // way folding "customPost" broke every Selena post effect.
    return SCENE_POST_KIND_CANONICAL[text.toLowerCase()] || text;
  }

  function normalizeScenePostEffect(raw, index, fallback) {
    const current = sceneIsPlainObject(fallback) ? fallback : {};
    const item = sceneIsPlainObject(raw) ? raw : {};
    const kind = typeof item.kind === "string" && item.kind ? sceneCanonicalPostEffectKind(item.kind) : sceneCanonicalPostEffectKind(current.kind);
    if (!kind) {
      return null;
    }
    // Custom (shader-authored) post passes carry fields this normalizer knows
    // nothing about: the shader source, its layout, stage, backend and uniforms.
    // createSceneState() stores post effects RAW, so those fields survive the
    // mount path — but rebuilding an effect from the built-in whitelist below
    // silently stripped them, so any custom pass re-applied through
    // applyCommands (a progressive post-FX upgrade, say) arrived at the renderer
    // with no shader and rendered nothing. Preserve everything the caller
    // supplied, then overlay the normalized built-in knobs.
    const normalized = { kind };
    for (const key of "threshold intensity radius scale bias saturation contrast exposure focusDistance aperture maxBlur".split(" ")) {
      Reflect.set(normalized, key, sceneNumberOrCSSVar(item[key], sceneNumber(current[key], 0)));
    }
    Object.assign(normalized, {
      mode: sceneFallbackString(item, current, "mode"),
      id: typeof item.id === "string" && item.id ? item.id : (typeof current.id === "string" ? current.id : ("scene-postfx-" + index)),
    });
    if (kind === SCENE_POST_BLOOM) normalized.mode = normalized.mode.trim().toLowerCase() === "mip" ? "mip" : "";
    if (kind === "godRays" || kind === "grain") return sceneAtmospherePostEffect(Object.assign({}, current, item, {kind}));
    return Object.assign({}, current, item, normalized);
  }

  function scenePostEffects(props) {
    const out = [];
    const raw = rawScenePostEffects(props);
    for (let index = 0; index < raw.length; index += 1) {
      const effect = normalizeScenePostEffect(raw[index], index, null);
      if (effect) {
        out.push(effect);
      }
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // G2 QualityLadder — bidirectional work-based ABR (see scene/quality_ladder.go
  // for the Go-side schema and the PRIME DIRECTIVE this shape enforces by
  // construction: no resolution/DPR/postFX-pixel-budget knob exists on a rung).
  // Mirrors the props.scene.* vs top-level props.* dual-path convention used by
  // rawScenePostEffects above, so both Go-authored (props.scene.qualityLadder,
  // lowered from Props.QualityLadder) and directly JS-authored scenes work.
  // --------------------------------------------------------------------------

  function rawSceneQualityLadder(props) {
    const scene = sceneProps(props);
    if (scene && Array.isArray(scene.qualityLadder)) {
      return scene.qualityLadder;
    }
    return props && Array.isArray(props.qualityLadder) ? props.qualityLadder : [];
  }

  function sceneQualityLadderStartRungRaw(props) {
    const scene = sceneProps(props);
    if (scene && scene.qualityStartRung != null) {
      return scene.qualityStartRung;
    }
    return props && props.qualityStartRung;
  }

  function normalizeSceneQualityRung(raw, index) {
    const item = sceneIsPlainObject(raw) ? raw : {};
    const strings = key => Array.isArray(item[key])
      ? item[key].filter(v => typeof v === "string" && v.trim() !== "").map(v => v.trim())
      : [];
    const postEffects = strings("postEffects"), layerGroups = strings("layerGroups");
    return {
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : ("rung-" + index),
      postEffects: postEffects,
      layerGroups: layerGroups,
      // Zero/unset means the full authored budget (1.0) — the same "zero
      // means unset, gets the sane default" idiom the Go IR uses (see
      // resolveQualityRung in scene/quality_ladder.go).
      computeBudgetScale: (function() {
        const scale = sceneNumber(item.computeBudgetScale, 0);
        if (scale === 0) return 1;
        return Math.max(0, Math.min(1, scale));
      })(),
      detail: item.detail == null ? undefined : sceneBool(item.detail, true),
      pointBudgetScale: (function() {
        const scale = sceneNumber(item.pointBudgetScale, 0);
        if (scale === 0) return 1;
        return Math.max(0, Math.min(1, scale));
      })(),
      expensivePassCadence: Math.max(1, Math.floor(sceneNumber(item.expensivePassCadence, 1))),
    };
  }

  // sceneQualityLadder normalizes Props.QualityLadder (scene.qualityLadder,
  // lowered from Go) or a directly-authored top-level qualityLadder prop
  // into { rungs, startRung }. An empty rungs array means "no ladder
  // authored" — callers MUST preserve legacy dprCap-tier adaptiveQuality
  // behavior unchanged (back-compat; see G2 spec).
  function sceneQualityLadder(props) {
    const raw = rawSceneQualityLadder(props);
    const rungs = raw.map(function(entry, index) { return normalizeSceneQualityRung(entry, index); });
    const startRung = rungs.length > 0
      ? Math.max(0, Math.min(rungs.length - 1, Math.floor(sceneNumber(sceneQualityLadderStartRungRaw(props), 0))))
      : 0;
    return { rungs: rungs, startRung: startRung };
  }

  // scenePointQualityGroups normalizes Props.PointQualityGroups
  // (scene.pointQualityGroups, lowered from Go) or a directly-authored
  // top-level pointQualityGroups prop into a plain layer-name -> group Map.
  // This is the scene-level fallback the points draw filter consults for
  // point entries that cannot carry Points.QualityGroup directly — most
  // notably GLB-baked point layers extracted at runtime, which expose their
  // layer name on the SAME `material` field the named-material binding path
  // (sceneApplyNamedMaterialToPoints / sceneNamedMaterialForRecord) already
  // matches by. Same props.scene.* vs top-level props.* dual-path convention
  // as sceneQualityLadder above.
  function rawScenePointQualityGroups(props) {
    const scene = sceneProps(props);
    if (scene && sceneIsPlainObject(scene.pointQualityGroups)) {
      return scene.pointQualityGroups;
    }
    return props && sceneIsPlainObject(props.pointQualityGroups) ? props.pointQualityGroups : null;
  }

  function scenePointQualityGroups(props) {
    const raw = rawScenePointQualityGroups(props);
    const out = new Map();
    if (!raw) {
      return out;
    }
    for (const key of Object.keys(raw)) {
      const name = typeof key === "string" ? key.trim() : "";
      const group = typeof raw[key] === "string" ? raw[key].trim() : "";
      if (!name || !group) {
        continue;
      }
      out.set(name, group);
    }
    return out;
  }

  // sceneGPUDrivenMode normalizes the optional GPU-driven instancing mode:
  // scene.gpuDriven (lowered from Go Props.GPUDriven) or a directly authored
  // top-level gpuDriven prop. It returns null when the scene does not opt in.
  // Only the WebGPU renderer reads it (client/runtime/scene3d/indirect-instancing.ts).
  function sceneGPUDrivenMode(props) {
    const scene = sceneProps(props);
    const raw = scene && sceneIsPlainObject(scene.gpuDriven)
      ? scene.gpuDriven
      : (props && sceneIsPlainObject(props.gpuDriven) ? props.gpuDriven : null);
    if (!raw) {
      return null;
    }
    return {
      occlusion: sceneBool(raw.occlusion, false),
      shadowCulling: sceneBool(raw.shadowCulling, true),
    };
  }

  function sceneCamera(props) {
    const raw = props && props.camera && typeof props.camera === "object" ? props.camera : {};
    return normalizeSceneCamera(raw, {
      kind: "perspective",
      x: 0,
      y: 0,
      z: 6,
      fov: 75,
      near: 0.05,
      far: 128,
    });
  }

  function normalizeSceneCameraKind(value, fallback) {
    const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (kind === "orthographic" || kind === "ortho") {
      return "orthographic";
    }
    if (kind === "perspective" || kind === "persp") {
      return "perspective";
    }
    return fallback === "orthographic" ? "orthographic" : "perspective";
  }

  function sceneCanvasAlpha(props) {
    if (props && typeof props.canvasAlpha === "boolean") {
      return props.canvasAlpha;
    }
    const background = props && typeof props.background === "string"
      ? props.background.trim().toLowerCase()
      : "";
    return background === "transparent" || background === "rgba(0,0,0,0)" || background === "rgba(0, 0, 0, 0)";
  }

  function normalizeSceneCamera(raw, fallback) {
    const base = fallback || {};
    const kind = normalizeSceneCameraKind(raw.kind, base.kind);
    return {
      kind,
      x: sceneFallbackNumber(raw, base, "x", 0),
      y: sceneFallbackNumber(raw, base, "y", 0),
      z: sceneFallbackNumber(raw, base, "z", 6),
      rotationX: sceneFallbackNumber(raw, base, "rotationX", 0),
      rotationY: sceneFallbackNumber(raw, base, "rotationY", 0),
      rotationZ: sceneFallbackNumber(raw, base, "rotationZ", 0),
      fov: sceneFallbackNumber(raw, base, "fov", 75),
      portraitFOV: sceneFallbackNumber(raw, base, "portraitFOV", 0),
      left: sceneFallbackNumber(raw, base, "left", 0),
      right: sceneFallbackNumber(raw, base, "right", 0),
      top: sceneFallbackNumber(raw, base, "top", 0),
      bottom: sceneFallbackNumber(raw, base, "bottom", 0),
      zoom: sceneFallbackNumber(raw, base, "zoom", 1),
      near: sceneFallbackNumber(raw, base, "near", 0.05),
      far: sceneFallbackNumber(raw, base, "far", 128),
      transitionMS: Math.max(0, sceneFallbackNumber(raw, base, "transitionMS", 0)),
    };
  }

  // Keep authored desktop composition while widening the vertical view on portrait screens.
  function sceneViewportCamera(camera, sourceCamera, viewport) {
    const portraitFOV = sceneNumber(sourceCamera && sourceCamera.portraitFOV, 0);
    return !camera._gosxZoomFOV && portraitFOV > 0 && viewport.cssWidth < viewport.cssHeight
      ? Object.assign({}, camera, { fov: Math.min(120, Math.max(1, portraitFOV)) })
      : camera;
  }

  function normalizeSceneTextureDescriptor(raw, fallback) {
    const source = sceneIsPlainObject(raw) ? raw : (sceneIsPlainObject(fallback) ? fallback : null);
    if (!source || typeof source.uri !== "string" || !source.uri.trim()) {
      return null;
    }
    const low = (k, d) => typeof source[k] === "string" ? source[k].trim().toLowerCase() : (d || "");
    const u32 = k => Math.max(0, Math.floor(sceneNumber(source[k], 0)));
    const wrap = k => [33071, 33648, 10497].indexOf(source[k]) >= 0 ? source[k] : 0;
    return {
      uri: source.uri.trim(),
      role: low("role"), colorSpace: low("colorSpace"), channels: low("channels"),
      view: low("view", "2d"), format: low("format"),
      mipLevels: u32("mipLevels"), width: u32("width"), height: u32("height"), faces: u32("faces"),
      wrapS: wrap("wrapS"),
      wrapT: wrap("wrapT"),
    };
  }

  function normalizeSceneMaterialTextureDescriptors(raw, fallback, item) {
    const nested = item && typeof item.material === "object" && item.material;
    const intensity = nested?.specularIntensityMap ?? item?.specularIntensityMap;
    const color = nested?.specularColorMap ?? item?.specularColorMap;
    if (!raw && !fallback && !intensity && !color) return null;
    const source = sceneIsPlainObject(raw) ? raw : {};
    const base = sceneIsPlainObject(fallback) ? fallback : {};
    const out = {};
    for (const name of ["baseColor", "normal", "roughness", "metalness", "occlusion", "emissive", "specularIntensity", "specularColor", "thickness",
      "orm", "height", "clearcoatRoughness", "clearcoatNormal", "sheenColor", "sheenRoughness", "iridescenceThickness", "anisotropy", "transmission", "diffuseTransmission", "diffuseTransmissionColor"]) {
      const url = name === "specularIntensity" ? intensity : name === "specularColor" ? color : undefined;
      const descriptor = normalizeSceneTextureDescriptor(source[name], typeof url === "string" ? { uri: url } : base[name]);
      if (descriptor) out[name] = descriptor;
    }
    if (sceneIsPlainObject(source.data) || sceneIsPlainObject(base.data)) {
      const dataSource = sceneIsPlainObject(source.data) ? source.data : base.data;
      const data = {};
      for (const name of Object.keys(dataSource)) {
        const descriptor = normalizeSceneTextureDescriptor(dataSource[name], null);
        if (descriptor) data[name] = descriptor;
      }
      if (Object.keys(data).length) out.data = data;
    }
    return Object.keys(out).length ? out : null;
  }

  function normalizeSceneEnvironmentIBL(raw, fallback) {
    const source = sceneIsPlainObject(raw) ? raw : (sceneIsPlainObject(fallback) ? fallback : null);
    if (!source) return null;
    const out = {
      schemaVersion: Math.max(0, Math.floor(sceneNumber(source.schemaVersion, 0))),
      source: typeof source.source === "string" ? source.source.trim() : "",
      radiance: normalizeSceneTextureDescriptor(source.radiance, null),
      irradiance: normalizeSceneTextureDescriptor(source.irradiance, null),
      brdfLUT: normalizeSceneTextureDescriptor(source.brdfLUT, null),
      brdfModel: typeof source.brdfModel === "string" ? source.brdfModel.trim() : "",
      roughnessPerLevel: Array.isArray(source.roughnessPerLevel)
        ? source.roughnessPerLevel.map(v => sceneNumber(v, 0))
        : [],
      sphericalHarmonics: Array.isArray(source.sphericalHarmonics)
        ? sceneCloneData(source.sphericalHarmonics)
        : [],
    };
    return out.radiance || out.irradiance || out.brdfLUT || out.source ? out : null;
  }

  function normalizeSceneSky(raw) {
    if (!sceneIsPlainObject(raw)) return null;
    const color = key => typeof raw[key] === "string" ? raw[key].trim() : "";
    const topColor = color("topColor"), horizonColor = color("horizonColor"), bottomColor = color("bottomColor");
    const mode = typeof raw.mode === "string" && raw.mode.trim()
      ? raw.mode.trim().toLowerCase() : (topColor || horizonColor || bottomColor ? "gradient" : "");
    if (mode !== "gradient" && mode !== "environment" && mode !== "physical") return null;
    const sky = { mode, topColor, horizonColor, bottomColor,
      blur: Math.max(0, Math.min(1, sceneNumber(raw.blur, 0))),
      intensity: Math.max(0, sceneNumber(raw.intensity, 1) || 1) };
    if (raw.clouds && mode === "physical") sky.clouds = sceneSkyClouds(raw.clouds);
    if (mode !== "physical") return sky;
    // Physical-sky parameters keep "zero means the default"; see scene/sky.go.
    const vec3 = o => { const g = sceneIsPlainObject(o) ? o : {}; return { x: sceneNumber(g.x, 0), y: sceneNumber(g.y, 0), z: sceneNumber(g.z, 0) }; };
    const clamp = (key, lo, hi) => { const v = sceneNumber(raw[key], 0); return v === 0 ? 0 : Math.max(lo, Math.min(hi, v)); };
    Object.assign(sky, {
      ...(color("neuralIBL") ? { neuralIBL: color("neuralIBL") } : {}),
      sunDirection: vec3(raw.sunDirection),
      turbidity: clamp("turbidity", 1, 20), rayleigh: clamp("rayleigh", 0, 8),
      mieCoefficient: clamp("mieCoefficient", 0, 0.1), mieDirectionalG: clamp("mieDirectionalG", 0, 0.999),
      sunDiskRadius: Math.min(5, sceneNumber(raw.sunDiskRadius, 0)),
      horizonTint: color("horizonTint"), horizonTintStrength: clamp("horizonTintStrength", 0, 1), zenithDarken: clamp("zenithDarken", 0, 1),
    });
    if (sceneIsPlainObject(raw.night)) { // Night layer (scene.SkyNight); zero keeps its documented default.
      const n = raw.night, num = key => sceneNumber(n[key], 0);
      sky.night = { starDensity: Math.min(1, num("starDensity")), starBrightness: Math.min(4, num("starBrightness")),
        starSeed: Math.max(0, Math.floor(num("starSeed"))) % 4294967296,
        moonDirection: vec3(n.moonDirection),
        moonPhase: num("moonPhase") - Math.floor(num("moonPhase")), moonRadius: Math.min(5, num("moonRadius")),
        moonIntensity: Math.min(4, num("moonIntensity")) };
    }
    return sky;
  }

  function normalizeSceneOcean(raw) {
    if (!sceneIsPlainObject(raw)) return null;
    const number = key => sceneNumber(raw[key], 0);
    const parameter = (key, fallback, minimum, maximum) => Math.max(minimum, Math.min(maximum, number(key) || fallback));
    const color = (key, fallback) => sceneEnvironmentText(raw, key).trim() || fallback;
    let windDirection = number("windDirection") % 360 || 0;
    if (windDirection < 0) windDirection += 360;
    const source = sceneIsPlainObject(raw.bathymetry) ? raw.bathymetry : null;
    // The fallback above canonicalizes negative zero before wrapping.
    let bathymetry = null;
    if (source) {
      const src = typeof source.src === "string" ? source.src.trim() : "";
      const [minX, minZ, maxX, maxZ, minHeight, maxHeight] = ["minX", "minZ", "maxX", "maxZ", "minHeight", "maxHeight"].map(k => sceneNumber(source[k], 0));
      if (src && maxX > minX && maxZ > minZ && maxHeight > minHeight) {
        const encoding = typeof source.encoding === "string" && source.encoding.trim().toLowerCase() === "signed-sqrt" ? "signed-sqrt" : "linear";
        bathymetry = { src, minX, minZ, maxX, maxZ, minHeight, maxHeight, encoding };
        // The baked shoreline (scene.OceanShoreline) also fills G with the signed waterline distance.
        if (source.shoreDistance > 0) Object.assign(bathymetry, { shoreDistance: source.shoreDistance, shoreFoam: source.shoreFoam, shoreTurbidity: source.shoreTurbidity });
      }
    }
    const out = {
      level: number("level"), windDirection,
      waveHeight: parameter("waveHeight", 0.8, 0.05, 6),
      waveLength: parameter("waveLength", 18, 2, 120),
      choppiness: parameter("choppiness", 0.6, 0, 1),
      speed: parameter("speed", 1, 0, 4),
      deepColor: color("deepColor", "#03141f"),
      shallowColor: color("shallowColor", "#1f6f78"),
      scatterColor: color("scatterColor", "#2fa58f"),
      foamColor: color("foamColor", "#e9eef0"),
      clarity: parameter("clarity", 4, 0.5, 40),
      roughness: parameter("roughness", 0.06, 0.01, 0.5),
      foam: parameter("foam", 0.6, 0, 1),
      surf: parameter("surf", 0.5, 0, 1),
      extent: parameter("extent", 4000, 100, 20000),
      bathymetry,
    };
    if (raw.reflections) out.reflections = sceneOceanReflections(raw.reflections);
    // Spectral ocean: Go normalizes the spectrum and computes the read-only swellWaves (scene.OceanSwellWaves).
    if (sceneIsPlainObject(raw.spectrum)) { out.spectrum = sceneCloneData(raw.spectrum); out.swellWaves = sceneCloneData(raw.swellWaves || []); }
    // The Elio ocean graph's value parameters and tween seconds, computed in Go (scene/ocean_graph.go); passed through unchanged.
    if (out.spectrum && sceneIsPlainObject(raw.graphParams)) { const gp = raw.graphParams, gn = raw.graphNodes; out.graphParams = {}; for (const key of Object.keys(gp)) if (Number.isFinite(gp[key])) out.graphParams[key] = gp[key]; if (Number.isFinite(raw.graphTween)) out.graphTween = raw.graphTween; if (sceneIsPlainObject(gn)) { out.graphNodes = {}; for (const key of Object.keys(gn)) if (typeof gn[key] === "string" && gn[key]) out.graphNodes[key] = gn[key]; } }
    if (sceneIsPlainObject(raw.wake)) out.wake = { nodeId: typeof raw.wake.nodeId === "string" ? raw.wake.nodeId : "", enabled: raw.wake.enabled === true, length: sceneNumber(raw.wake.length, 0), beam: sceneNumber(raw.wake.beam, 0), debug: raw.wake.debug === true };
    if (Array.isArray(raw.masks)) out.masks = raw.masks.filter(id => id && typeof id === "string");
    // Presentation (scene.OceanPresentation): the water's clock scale, drift in m/s and sea-state transition time.
    const view = sceneIsPlainObject(raw.presentation) ? raw.presentation : null;
    if (view) { const num = key => sceneNumber(view[key], 0); out.presentation = { timeScale: Math.max(0, Math.min(4, num("timeScale"))) || 1, waterDriftX: Math.max(-100, Math.min(100, num("waterDriftX"))), waterDriftZ: Math.max(-100, Math.min(100, num("waterDriftZ"))), transitionSeconds: Math.max(0.1, Math.min(600, num("transitionSeconds") || 20)) }; }
    return out;
  }

  // Environment.Crowds (scene/crowd.go) pass through unchanged; the crowd chunk
  // (crowd*.ts) expands and draws them, and is fetched the first time a scene
  // declares one. Until it arrives the renderers draw no crowd.
  function sceneEnvironmentCrowds(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    if (typeof window !== "undefined" && !window.__gosx_scene3d_crowd_api && typeof ensureSceneGatedFeatureLoaded === "function") {
      ensureSceneGatedFeatureLoaded("crowd", "gosxScene3dCrowdUrl", "", true).catch(function() {}); // the loader reports a failure
    }
    return list;
  }

  function sceneEnvironmentText(source, key) {
    return typeof source[key] === "string" ? source[key] : "";
  }

  // Environment settings copied through unchanged. A Go EnvironmentIR field
  // missing here is silently lost; scene3d-environment-fields.test.mts checks
  // every one.
  const LAZY_ENV_KEYS = "visBuffer,vsm,gi,pathTracer,taau,hairSSS,gpuBVH,elioVFX,elioSynth,floatingOrigin,worldStream,pipelineIDBCache,areaLights,wboit,gpuDriven,swRaster,radianceCascades,foliage,waterWakes,optics,studioIBL,planarReflector,selenaEffect,selenaPostChain,frameGraph".split(",");
  function sceneStampEnvHash(env) {
    if (typeof hashEnvironmentContent !== "function") return;
    let h = hashEnvironmentContent(env);
    for (let s = JSON.stringify(LAZY_ENV_KEYS.map(k => env[k])), j = 0; j < s.length; j++) h = Math.imul(h ^ s.charCodeAt(j), 16777619) >>> 0;
    env._envHash = h;
  }

  function normalizeSceneEnvironment(raw, fallback) {
    const base = sceneIsPlainObject(fallback) ? fallback : {}, src = sceneIsPlainObject(raw) ? raw : {};
    const has = k => Object.prototype.hasOwnProperty.call(src, k), pick = k => has(k) ? src[k] : base[k];
    const text = k => sceneEnvironmentText(src, k) || sceneEnvironmentText(base, k);
    const scalar = (k, mn, mx) => sceneClampNumberOrCSSVar(src[k], sceneNumber(base[k], 0), mn, mx);
    const hz = pick("haze"), ae = pick("autoExposure"), vf = pick("volumetricFog");
    const env = {
      ambientColor: text("ambientColor"), ambientIntensity: scalar("ambientIntensity", 0, 4),
      skyColor: text("skyColor"), skyIntensity: scalar("skyIntensity", 0, 4),
      groundColor: text("groundColor"), groundIntensity: scalar("groundIntensity", 0, 4),
      envMap: text("envMap"), ibl: normalizeSceneEnvironmentIBL(src.ibl, base.ibl),
      probes: pick("probes"), clusteredLighting: pick("clusteredLighting") === true,
      sky: normalizeSceneSky(pick("sky")), ocean: has("ocean") ? normalizeSceneOcean(src.ocean) : (base.ocean || null),
      terrain: pick("terrain") || null, wind: pick("wind") || null,
      haze: sceneIsPlainObject(hz) ? sceneHaze(hz) : null, volumetricFog: vf && typeof vf === "object" && vf.enabled !== false ? vf : null,
      envIntensity: sceneClampNumberOrCSSVar(src.envIntensity, sceneNumber(base.envIntensity, 1) || 1, 0, 8),
      envRotation: scalar("envRotation", -Infinity, Infinity),
      exposure: sceneClampNumberOrCSSVar(src.exposure, sceneNumber(base.exposure, 1) || 1, 0.05, 4),
      autoExposure: ae && typeof ae === "object" ? ae : null, toneMapping: text("toneMapping"), lightModel: text("lightModel"),
      fogColor: text("fogColor"), fogDensity: scalar("fogDensity", 0, Infinity),
      crowds: sceneEnvironmentCrowds(pick("crowds")), ...sceneNormalizeLifecycle(src, base), specified: false,
    };
    for (const k of LAZY_ENV_KEYS) {
      const v = pick(k);
      if (v !== undefined) env[k] = v;
    }
    // Of these settings only area lights are lights. The others must not remove the default light.
    const hm = Array.isArray(env.areaLights) && env.areaLights.length > 0;
    env.specified = Boolean((raw || base.specified) && (env.ambientColor || env.ambientIntensity || env.skyColor || env.skyIntensity ||
      env.groundColor || env.groundIntensity || env.envMap || env.ibl || (Array.isArray(env.probes) && env.probes.length) ||
      env.volumetricFog || hm || env.envIntensity !== 1 || env.envRotation || env.fogColor || env.fogDensity || env.toneMapping ||
      (has("specified") ? src.specified : base.specified || has("exposure") || has("ambientIntensity") || has("skyIntensity") || has("groundIntensity"))));
    sceneStampEnvHash(env);
    return env;
  }

  function sceneResolveLightingEnvironment(environment, hasLights) {
    const e = environment, base = normalizeSceneEnvironment(e, null);
    if (e && Object.prototype.hasOwnProperty.call(e, "specified")) {
      for (const k of "ocean,haze,volumetricFog,autoExposure,crowds".split(",")) base[k] = e[k] || null;
      base.clusteredLighting = e.clusteredLighting; base.specified = Boolean(e.specified || base.specified);
    }
    if (base.specified) return base;
    if (!hasLights) {
      // Use the existing physical hemisphere without occupying a light slot.
      // Keep a deliberate black setup and authored sky illumination intact.
      if (base.lightModel || base.sky?.mode === "physical" || base.autoExposure) return base;
      Object.assign(base, { lightModel: "physical", ambientColor: "#fff6ef", ambientIntensity: 0.14,
        skyColor: "#eef5ff", skyIntensity: 1.15, groundColor: "#ffdbbe", groundIntensity: 0.2 });
      sceneStampEnvHash(base);
      return base;
    }
    if (e?.specified === false) return base;
    return normalizeSceneEnvironment({
      ambientColor: "#f5fbff", ambientIntensity: 0.18, skyColor: "#d5ebff", skyIntensity: 0.12,
      groundColor: "#102030", groundIntensity: 0.04, exposure: base.exposure,
    }, base);
  }

  function sceneNormalizeGroups(raw) {
    if (!Array.isArray(raw) || !raw.length) return [];
    const api=window.__gosx_scene3d_hierarchy_api;
    return api ? api.normalize(raw) : raw;
  }
  function sceneGroupMatrices(state,time) {return window.__gosx_scene3d_hierarchy_api.matrices(state,time);}
  function sceneGroupRecords(records,matrices,mode,batchParents) {return window.__gosx_scene3d_hierarchy_api.records(records,matrices,mode,batchParents);}
  async function scenePrepareGroups(state,raw) {
    if (arguments.length<2) raw=state.groups;
    const generation=(state._groupGeneration || 0)+1;
    state._groupGeneration=generation;
    if (!Array.isArray(raw) || !raw.length) {state.groups=[];state._hierarchyPending=false;return state;}
    state._hierarchyPending=true;
    try {
      const api=window.__gosx_scene3d_hierarchy_api || await ensureSceneGatedFeatureLoaded("hierarchy","gosxScene3dHierarchyUrl","");
      const groups=api.normalize(raw);
      api.matrices({groups},0);
      if (state._groupGeneration===generation) state.groups=groups;
    } finally {
      if (state._groupGeneration===generation) state._hierarchyPending=false;
    }
    return state;
  }

  function createSceneState(props, capability) {
    // Decompress any TurboQuant-compressed vertex data before the render loop.
    // Progressive mode: decompress preview now, schedule the full-resolution
    // upgrade after the first frame.
    //
    // 11a-scene-decompress.ts now ships in the lazily fetched decompress
    // chunk, so resolve through the API object rather than lexically. The
    // mount awaits settleSceneDecompressFeature before it calls this function,
    // so the chunk has landed by now for any scene that needs it. A scene with
    // plain float arrays and no generator finds nothing here and needs
    // nothing. bootstrap.js keeps the file inline and wins on the first test.
    if (typeof sceneDecompressProps === "function") {
      sceneDecompressProps(props);
    } else if (typeof window !== "undefined"
      && window.__gosx_scene3d_api
      && typeof window.__gosx_scene3d_api.sceneDecompressProps === "function") {
      window.__gosx_scene3d_api.sceneDecompressProps(props);
    }
    const scene = sceneProps(props);
    const postEffects = scenePostEffects(props);
    const postFXMaxPixels = Math.max(0, Math.floor(sceneNumber(
      scene && scene.postFXMaxPixels,
      sceneNumber(props && props.postFXMaxPixels, 0),
    )));
    const deferPostFX = sceneBool(props && props.deferPostFX, sceneBool(props && props.progressivePostFX, false)) && postEffects.length > 0;
    const state = {
      background: typeof props.background === "string" && props.background ? props.background : "#08151f",
      camera: sceneCamera(props),
      objects: sceneObjectTable(),
      labels: new Map(),
      sprites: new Map(),
      ribbons: new Map(),
      html: new Map(),
      lights: new Map(),
      groups: sceneNormalizeGroups(scene && scene.groups || props.groups),
      models: sceneModels(props),
      points: scenePoints(props),
      pointQualityGroups: scenePointQualityGroups(props),
      instancedMeshes: sceneInstancedMeshes(props),
      instancedGLBMeshes: sceneInstancedGLBMeshes(props),
      computeParticles: sceneComputeParticles(props),
      waterSystems: sceneWaterSystems(props),
      computeGraphs: rawSceneComputeGraphs(props).map(sceneCloneData),
      splats: sceneSplats(props),
      deformables: sceneDeformables(props),
      animations: sceneAnimations(props),
      materials: sceneMaterials(props, capability),
      _materialSource: rawSceneMaterials(props).map(sceneCloneData),
      capability: capability || null,
      postEffects: deferPostFX ? [] : postEffects,
      postFXMaxPixels: postFXMaxPixels,
      // The shadow map cap is set once: a scene that changes it remounts.
      shadowMaxPixels: Math.max(0, Math.floor(sceneNumber(scene?.shadowMaxPixels ?? props.shadowMaxPixels, 0))),
      shadowAtlas: sceneBool(scene?.shadowAtlas ?? props.shadowAtlas, false),
      shadowAtlasSize: Math.max(0, Math.floor(sceneNumber(scene?.shadowAtlasSize ?? props.shadowAtlasSize, 0))),
      shadowAtlasMaxPixels: Math.max(0, Math.floor(sceneNumber(scene?.shadowAtlasMaxPixels ?? props.shadowAtlasMaxPixels, 0))),
      gpuDriven: sceneGPUDrivenMode(props),
      _deferredPostEffects: deferPostFX ? postEffects : null,
      _adaptiveSourcePostEffects: postEffects,
      _transitions: [],
      _scrollCamera: (
        sceneNumber(props.scrollCameraStart, 0) !== 0 ||
        sceneNumber(props.scrollCameraEnd, 0) !== 0 ||
        sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.x, 0) !== 0 ||
        sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.y, 0) !== 0 ||
        sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.z, 0) !== 0
      )
        ? {
            start: sceneNumber(props.scrollCameraStart, 0),
            end: sceneNumber(props.scrollCameraEnd, 0),
            offset: {
              x: sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.x, 0),
              y: sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.y, 0),
              z: sceneNumber(props.scrollCameraOffset && props.scrollCameraOffset.z, 0),
            },
          }
        : null,
      environment: normalizeSceneEnvironment(rawSceneEnvironment(props), null),
    };
    state._waterShaderSourceByID = sceneWaterShaderSourceMap(state.waterSystems);
    scenePublishWaterShaderSourceMap(state._waterShaderSourceByID);
    for (const object of sceneObjects(props)) {
      state.objects.set(object.id, object);
    }
    for (const label of sceneLabels(props)) {
      state.labels.set(label.id, label);
    }
    for (const sprite of sceneSprites(props)) {
      state.sprites.set(sprite.id, sprite);
    }
    for (const ribbon of sceneRibbons(props)) {
      state.ribbons.set(ribbon.id, ribbon);
    }
    for (const entry of sceneHTML(props)) {
      state.html.set(entry.id, entry);
    }
    for (const light of sceneLights(props)) {
      state.lights.set(light.id, light);
    }
    return state;
  }

  function sceneStateObjects(state) {
    return Array.from(state.objects.values());
  }

  // sceneObjectTable is the scene state's object map. Every write advances
  // table.revision, and a write that adds, replaces or removes an interactive
  // object also advances table.interactiveRevision. A record changes by being
  // replaced (normalization builds a new one), never by an in-place edit of its
  // interactive flag, so a reader can keep what it derived from the table while
  // the matching count stands: the focus proxies keep the interactive objects
  // (mount-scene-focus.ts) and the crowd partition its last walk.
  function sceneObjectTable() {
    const table = new Map(), get = Map.prototype.get, set = Map.prototype.set, remove = Map.prototype.delete, clear = Map.prototype.clear;
    const wrote = function(before, after) {
      table.revision += 1;
      if (before && before.interactive === true || after && after.interactive === true) table.interactiveRevision += 1;
    };
    table.revision = 0;
    table.interactiveRevision = 0;
    table.set = function(key, value) { wrote(get.call(table, key), value); return set.call(table, key, value); };
    table.delete = function(key) { wrote(get.call(table, key), null); return remove.call(table, key); };
    // clear may drop interactive objects, so it counts as an interactive write.
    table.clear = function() { wrote({ interactive: true }, null); return clear.call(table); };
    return table;
  }

  function sceneStateObjectsWithMaterials(state) {
    const objects = sceneStateObjects(state);
    const lookup = sceneMaterialLookup(state);
    if (!lookup.size) {
      return objects;
    }
    return objects.map(function(object) {
      const material = sceneNamedMaterialForRecord(lookup, object);
      if (!material) {
        return object;
      }
      return sceneApplyNamedMaterialToObject(object, material);
    });
  }

  function sceneStatePointsWithMaterials(state) {
    const points = Array.isArray(state && state.points) ? state.points : [];
    const lookup = sceneMaterialLookup(state);
    if (!lookup.size) {
      return points;
    }
    return points.map(function(point) {
      const material = sceneNamedMaterialForRecord(lookup, point);
      if (!material) {
        return point;
      }
      return sceneApplyNamedMaterialToPoints(point, material);
    });
  }

  function sceneStateInstancedMeshesWithMaterials(state) {
    const meshes = Array.isArray(state && state.instancedMeshes) ? state.instancedMeshes : [];
    const lookup = sceneMaterialLookup(state);
    if (!lookup.size) {
      return meshes;
    }
    return meshes.map(function(mesh) {
      const material = sceneNamedMaterialForRecord(lookup, mesh);
      if (!material) {
        return mesh;
      }
      return sceneApplyNamedMaterialToInstancedMesh(mesh, material);
    });
  }

  function sceneMaterialLookup(state) {
    const materials = Array.isArray(state && state.materials) ? state.materials : [];
    if (!materials.length) {
      return new Map();
    }
    const lookup = new Map();
    for (let index = 0; index < materials.length; index += 1) {
      const material = materials[index];
      if (!material) {
        continue;
      }
      if (material.name) {
        lookup.set(String(material.name), material);
      }
      if (material.id) {
        lookup.set(String(material.id), material);
      }
    }
    return lookup;
  }

  function sceneNamedMaterialForRecord(lookup, record) {
    const materialName = record && record.material ? String(record.material) : "";
    return materialName ? lookup.get(materialName) || null : null;
  }

  // C3: resolve the live customUniforms bag that sceneStateObjectsWithMaterials
  // reads each frame for the object keyed `meshId`. If the object references a
  // named material (state.materials), that material's customUniforms is the
  // source the per-frame Object.assign clones — so we return it (creating it if
  // absent). Otherwise the object carries customUniforms inline and we return
  // that. Returns null when no object exists. The returned object is mutated in
  // place by the caller, and the change is observed on the NEXT bundle build.
  function sceneResolveMaterialUniforms(state, meshId) {
    if (!state) {
      return null;
    }
    const targetId = String(meshId == null ? "" : meshId);
    const lookup = sceneMaterialLookup(state);
    const namedMaterialFor = function(record) {
      return lookup.size && record && typeof record.material === "string" && record.material
        ? lookup.get(record.material) || null
        : null;
    };
    const plainBag = function(holder, field) {
      return holder && sceneIsPlainObject(holder[field]) ? holder[field] : null;
    };
    const ensureBag = function(holder, field) {
      if (!sceneIsPlainObject(holder[field])) {
        holder[field] = {};
      }
      return holder[field];
    };
    const findIn = function(collection, suffix, fields) {
      let records = [];
      if (Array.isArray(collection)) {
        records = collection;
      } else if (collection && typeof collection.get === "function") {
        if (fields.indexOf("id") >= 0 && collection.has(suffix)) {
          return collection.get(suffix);
        }
        if (typeof collection.values === "function") {
          records = Array.from(collection.values());
        }
      }
      for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        if (!record) {
          continue;
        }
        for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
          const value = record[fields[fieldIndex]];
          if (value != null && String(value) === suffix) {
            return record;
          }
        }
      }
      return null;
    };
    const existingBag = function(record, fields) {
      for (let index = 0; index < fields.length; index += 1) {
        const bag = plainBag(record, fields[index]);
        if (bag) {
          return bag;
        }
      }
      return null;
    };
    // Named material (record.material naming state.materials) wins, just
    // like the plain mesh path; otherwise the type-specific create() below
    // returns/creates the record's own live uniforms bag.
    const resolveRecord = function(record, create) {
      if (!record) {
        return null;
      }
      const material = namedMaterialFor(record);
      if (material) {
        return ensureBag(material, "customUniforms");
      }
      const materialBag = plainBag(record.material, "customUniforms");
      if (materialBag) {
        return materialBag;
      }
      return create(record);
    };
    const resolveMeshLike = function(record) {
      return resolveRecord(record, function(target) {
        target._rigidMaterialProfileStable = false;
        return ensureBag(target, "customUniforms");
      });
    };
    const prefixed = ["post:", "instanced:", "points:", "particles:", "model:", "material:"];
    for (let index = 0; index < prefixed.length; index += 1) {
      const prefix = prefixed[index];
      if (targetId.lastIndexOf(prefix, 0) !== 0) {
        continue;
      }
      const suffix = targetId.slice(prefix.length);
      if (!suffix) {
        return null;
      }
      if (prefix === "post:") {
        // CustomPost entries live in state.postEffects, matched by name
        // (see applyScenePostUniformsCommand), with uniforms as the bag.
        // Deferred installs keep the same entries in _deferredPostEffects.
        const record = findIn(state.postEffects, suffix, ["name", "id"])
          || findIn(state._deferredPostEffects, suffix, ["name", "id"])
          || findIn(state._adaptiveSourcePostEffects, suffix, ["name", "id"]);
        if (!record) {
          return null;
        }
        return plainBag(record, "uniforms") || plainBag(record, "customUniforms") || ensureBag(record, "uniforms");
      }
      if (prefix === "material:") {
        const material = lookup.get(suffix) || null;
        return material ? ensureBag(material, "customUniforms") : null;
      }
      if (prefix === "instanced:") {
        return resolveMeshLike(findIn(state.instancedMeshes, suffix, ["id", "name"])
          || findIn(state.instancedGLBMeshes, suffix, ["id", "name"]));
      }
      if (prefix === "points:") {
        return resolveRecord(findIn(state.points, suffix, ["id", "name"]), function(target) {
          return ensureBag(target, "customUniforms");
        });
      }
      if (prefix === "particles:") {
        // Runtime field is state.computeParticles; its live bag is
        // renderUniforms on normalized records (customUniforms if authored).
        return resolveRecord(findIn(state.computeParticles, suffix, ["id", "name"])
          || findIn(state.particles, suffix, ["id", "name"]), function(target) {
          const bag = existingBag(target, ["customUniforms", "uniforms", "renderUniforms"]);
          if (bag) {
            return bag;
          }
          if (Object.prototype.hasOwnProperty.call(target, "renderUniforms") || sceneIsPlainObject(target.material)) {
            return ensureBag(target, "renderUniforms");
          }
          return ensureBag(target, "customUniforms");
        });
      }
      // model: state.models records; named material wins, then an authored
      // materialOverride.customUniforms, then the record's own bag.
      return resolveRecord(findIn(state.models, suffix, ["id", "name"]), function(target) {
        const overrideBag = plainBag(target.materialOverride, "customUniforms");
        if (overrideBag) {
          return overrideBag;
        }
        const bag = existingBag(target, ["customUniforms", "uniforms", "renderUniforms"]);
        if (bag) {
          return bag;
        }
        if (sceneIsPlainObject(target.materialOverride) || Object.prototype.hasOwnProperty.call(target, "materialOverride")) {
          if (!sceneIsPlainObject(target.materialOverride)) {
            target.materialOverride = {};
          }
          return ensureBag(target.materialOverride, "customUniforms");
        }
        return ensureBag(target, "customUniforms");
      });
    }
    if (!state.objects || typeof state.objects.get !== "function") {
      return null;
    }
    const record = state.objects.get(targetId);
    if (!record) {
      return null;
    }
    const material = namedMaterialFor(record);
    const target = material || record;
    if (!sceneIsPlainObject(target.customUniforms)) {
      target.customUniforms = {};
    }
    // Inline custom uniforms are intentionally handed to the motion runtime
    // as a live mutable bag. Once that escape hatch is used this wrapper no
    // longer satisfies the engine-owned immutable material contract.
    if (target === record) record._rigidMaterialProfileStable = false;
    return target.customUniforms;
  }

  const SCENE_NAMED_MATERIAL_COPY_KEYS = "normalScale normalUVScale occlusionStrength roughness metalness ior specularIntensity specularColor clearcoat clearcoatRoughness clearcoatRoughnessMap clearcoatNormalMap clearcoatNormalScale sheen sheenColor sheenRoughness sheenColorMap sheenRoughnessMap transmission transmissionMap diffuseTransmission diffuseTransmissionColor diffuseTransmissionMap diffuseTransmissionColorMap dispersion iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax iridescenceThicknessMap anisotropy anisotropyRotation anisotropyMap thickness thicknessMap subsurface specularAA attenuationDistance attenuationColor opacity emissive wireframe doubleSided depthWrite lineDash dashSize gapSize".split(" ");
  function sceneApplyNamedMaterialToObject(object, material) {
    const resolved = Object.assign({}, object, {
      resourceOwner: object.resourceOwner || object,
      // Named materials are public live state. A derived wrapper cannot keep
      // the engine-owned immutable material promise used by rigid batching.
      _rigidMaterialProfileStable: false,
      materialKind: material.kind || object.materialKind,
      color: material.color || object.color,
      texture: material.texture || object.texture,
      unlit: material.unlit !== undefined ? material.unlit : object.unlit,
      emissiveColor: sceneCopyFiniteRGB(material.emissiveColor, object.emissiveColor),
      alphaCutoff: material.alphaCutoff !== undefined ? material.alphaCutoff : object.alphaCutoff,
      detail: material.detail || object.detail,
      normalMap: material.normalMap || object.normalMap,
      roughnessMap: material.roughnessMap || object.roughnessMap,
      metalnessMap: material.metalnessMap || object.metalnessMap,
      occlusionMap: material.occlusionMap || object.occlusionMap,
      ormMap: material.ormMap || object.ormMap,
      heightMap: material.heightMap || object.heightMap,
      neuralBRDF: material.neuralBRDF || object.neuralBRDF,
      parallaxScale: material.parallaxScale !== undefined ? material.parallaxScale : object.parallaxScale,
      emissiveMap: material.emissiveMap || object.emissiveMap,
      textureDescriptors: material.textureDescriptors || object.textureDescriptors,
      blendMode: material.blendMode || object.blendMode,
      renderPass: material.renderPass || object.renderPass,
      // Provenance follows the same source chosen for the routed value:
      // a raw (unmarked) named material route is authored, not computed.
      _blendModeDerived: material.blendMode
        ? material._blendModeDerived === true
        : object._blendModeDerived,
      _renderPassDerived: material.renderPass
        ? material._renderPassDerived === true
        : object._renderPassDerived,
      customVertex: typeof material.customVertex === "string" ? material.customVertex : object.customVertex,
      customFragment: typeof material.customFragment === "string" ? material.customFragment : object.customFragment,
      customVertexWGSL: typeof material.customVertexWGSL === "string" ? material.customVertexWGSL : object.customVertexWGSL,
      customFragmentWGSL: typeof material.customFragmentWGSL === "string" ? material.customFragmentWGSL : object.customFragmentWGSL,
      specularFragmentGLSL: typeof material.specularFragmentGLSL === "string" ? material.specularFragmentGLSL : object.specularFragmentGLSL,
      specularFragmentWGSL: typeof material.specularFragmentWGSL === "string" ? material.specularFragmentWGSL : object.specularFragmentWGSL,
      customUniforms: sceneIsPlainObject(material.customUniforms) ? Object.assign({}, material.customUniforms) : object.customUniforms,
      shaderBackend: typeof material.shaderBackend === "string" ? material.shaderBackend : object.shaderBackend,
      shaderLayout: sceneIsPlainObject(material.shaderLayout) ? sceneCloneData(material.shaderLayout) : object.shaderLayout,
      shaderSource: typeof material.shaderSource === "string" ? material.shaderSource : object.shaderSource,
      shaderSourceFiles: sceneIsPlainObject(material.shaderSourceFiles) ? sceneCloneData(material.shaderSourceFiles) : object.shaderSourceFiles,
      variantKey: material.variantKey || object.variantKey,
    });
    for (const key of SCENE_NAMED_MATERIAL_COPY_KEYS) {
      if (material[key] != null) resolved[key] = material[key];
    }
    return resolved;
  }

  function sceneApplyNamedMaterialToInstancedMesh(mesh, material) {
    return sceneApplyNamedMaterialToObject(mesh, material);
  }

  function sceneApplyNamedMaterialToPoints(point, material) {
    const nextValues = {
      color: material._colorSpecified ? material.color : point.color,
      style: material.style || point.style,
      size: material.size != null ? material.size : point.size,
      opacity: material._opacitySpecified ? material.opacity : point.opacity,
      blendMode: material._blendModeSpecified ? material.blendMode : point.blendMode,
      depthWrite: material._depthWriteSpecified ? material.depthWrite : point.depthWrite,
      attenuation: material.attenuation != null ? material.attenuation : point.attenuation,
      // A named <Material> may declare a screen-space floor for the point
      // layers it is bound to. Without this a GLB-derived layer could not be
      // floored at all, because its render properties come from the material
      // rather than from a Points struct.
      minPixelSize: material.minPixelSize != null ? material.minPixelSize : point.minPixelSize,
      maxPixelSize: material.maxPixelSize != null ? material.maxPixelSize : point.maxPixelSize,
      // Authored-shader envelope: profile fields win over point defaults (empty string = not authored).
      customVertex: typeof material.customVertex === "string" && material.customVertex ? material.customVertex : (point.customVertex || ""),
      customFragment: typeof material.customFragment === "string" && material.customFragment ? material.customFragment : (point.customFragment || ""),
      customVertexWGSL: typeof material.customVertexWGSL === "string" && material.customVertexWGSL ? material.customVertexWGSL : (point.customVertexWGSL || ""),
      customFragmentWGSL: typeof material.customFragmentWGSL === "string" && material.customFragmentWGSL ? material.customFragmentWGSL : (point.customFragmentWGSL || ""),
      specularFragmentGLSL: typeof material.specularFragmentGLSL === "string" && material.specularFragmentGLSL ? material.specularFragmentGLSL : (point.specularFragmentGLSL || ""),
      specularFragmentWGSL: typeof material.specularFragmentWGSL === "string" && material.specularFragmentWGSL ? material.specularFragmentWGSL : (point.specularFragmentWGSL || ""),
      shaderBackend: typeof material.shaderBackend === "string" && material.shaderBackend ? material.shaderBackend : (point.shaderBackend || ""),
      shaderSource: typeof material.shaderSource === "string" && material.shaderSource ? material.shaderSource : (point.shaderSource || ""),
    };
    const cache = point._namedMaterialCache;
    if (
      cache &&
      cache.material === material &&
      cache.positions === point.positions &&
      cache.sizes === point.sizes &&
      cache.colors === point.colors &&
      cache.color === nextValues.color &&
      cache.style === nextValues.style &&
      cache.size === nextValues.size &&
      cache.opacity === nextValues.opacity &&
      cache.blendMode === nextValues.blendMode &&
      cache.depthWrite === nextValues.depthWrite &&
      cache.attenuation === nextValues.attenuation &&
      cache.customVertexWGSL === nextValues.customVertexWGSL &&
      cache.customFragmentWGSL === nextValues.customFragmentWGSL &&
      cache.specularFragmentGLSL === nextValues.specularFragmentGLSL &&
      cache.specularFragmentWGSL === nextValues.specularFragmentWGSL &&
      cache.customVertex === nextValues.customVertex &&
      cache.customFragment === nextValues.customFragment &&
      cache.shaderBackend === nextValues.shaderBackend &&
      cache.shaderSource === nextValues.shaderSource
    ) {
      return cache.value;
    }
    nextValues.customUniforms = sceneIsPlainObject(material.customUniforms) ? Object.assign({}, material.customUniforms) : (point.customUniforms || null);
    nextValues.shaderLayout = sceneIsPlainObject(material.shaderLayout) ? sceneCloneData(material.shaderLayout) : (point.shaderLayout || null);
    nextValues.shaderSourceFiles = sceneIsPlainObject(material.shaderSourceFiles) ? sceneCloneData(material.shaderSourceFiles) : (point.shaderSourceFiles || null);
    const previousValue = cache &&
      cache.positions === point.positions &&
      cache.sizes === point.sizes &&
      cache.colors === point.colors &&
      cache.value
        ? cache.value
        : null;
    const value = Object.assign({}, point, nextValues);
    if (previousValue) {
      if (previousValue._cachedPos) {
        value._cachedPos = previousValue._cachedPos;
      }
      if (previousValue._cachedSizes) {
        value._cachedSizes = previousValue._cachedSizes;
      }
      if (previousValue._cachedColors) {
        value._cachedColors = previousValue._cachedColors;
      }
    }
    point._namedMaterialCache = Object.assign({
      material,
      positions: point.positions,
      sizes: point.sizes,
      colors: point.colors,
      value,
    }, nextValues);
    return value;
  }

  function sceneStateLabels(state) {
    return Array.from(state.labels.values());
  }

  function sceneStateSprites(state) {
    return Array.from(state.sprites.values());
  }

  function sceneStateHTML(state) {
    return Array.from(state.html.values());
  }

  function sceneStateLights(state) {
    return Array.from(state.lights.values());
  }

  function sceneStateTransitions(state) {
    if (!state || !Array.isArray(state._transitions)) {
      return [];
    }
    return state._transitions;
  }

  function sceneHasActiveTransitions(state) {
    return sceneStateTransitions(state).length > 0;
  }

  function sceneNowMilliseconds() {
    if (typeof window !== "undefined" && window.performance && typeof window.performance.now === "function") {
      return window.performance.now();
    }
    return Date.now();
  }

  function sceneTransitionTimingForPhase(entry, phase) {
    const transition = sceneIsPlainObject(entry && entry._transition) ? entry._transition : null;
    const hasPhase = transition && Object.prototype.hasOwnProperty.call(transition, phase);
    const fallback = transition && phase === "update" && !hasPhase ? transition.in : null;
    const timing = transition && sceneIsPlainObject(transition[phase]) ? transition[phase] : null;
    const duration = Math.max(0, Math.round(sceneNumber(timing && timing.duration, sceneNumber(fallback && fallback.duration, 0))));
    const easing = normalizeSceneEasing((timing && timing.easing) || (fallback && fallback.easing));
    return { duration, easing };
  }

  function sceneTransitionEase(easing, t) {
    const clamped = sceneClamp(sceneNumber(t, 0), 0, 1);
    switch (normalizeSceneEasing(easing)) {
      case "ease-in":
        return clamped * clamped;
      case "ease-out":
        return clamped * (2 - clamped);
      case "ease-in-out":
        return clamped < 0.5 ? 2 * clamped * clamped : -1 + (4 - 2 * clamped) * clamped;
      default:
        return clamped;
    }
  }

  function sceneTransitionColorLike(key, from, to) {
    if (typeof from !== "string" || typeof to !== "string") {
      return false;
    }
    if (typeof key === "string" && key.toLowerCase().indexOf("color") >= 0) {
      return true;
    }
    return /^#|^rgba?\(/i.test(from.trim()) && /^#|^rgba?\(/i.test(to.trim());
  }

  function sceneRGBAToHSL(rgba) {
    const r = clamp01(sceneNumber(rgba && rgba[0], 0));
    const g = clamp01(sceneNumber(rgba && rgba[1], 0));
    const b = clamp01(sceneNumber(rgba && rgba[2], 0));
    const a = clamp01(sceneNumber(rgba && rgba[3], 1));
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    let h = 0;
    let s = 0;
    const l = (max + min) / 2;
    if (delta > 0.000001) {
      s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
      switch (max) {
        case r:
          h = ((g - b) / delta) + (g < b ? 6 : 0);
          break;
        case g:
          h = ((b - r) / delta) + 2;
          break;
        default:
          h = ((r - g) / delta) + 4;
          break;
      }
      h /= 6;
    }
    return [h, s, l, a];
  }

  function sceneHueToRGB(p, q, t) {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  }

  function sceneHSLToRGBA(hsla) {
    const h = sceneNumber(hsla && hsla[0], 0);
    const s = clamp01(sceneNumber(hsla && hsla[1], 0));
    const l = clamp01(sceneNumber(hsla && hsla[2], 0));
    const a = clamp01(sceneNumber(hsla && hsla[3], 1));
    if (s <= 0.000001) {
      return [l, l, l, a];
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - (l * s);
    const p = 2 * l - q;
    return [
      sceneHueToRGB(p, q, h + (1 / 3)),
      sceneHueToRGB(p, q, h),
      sceneHueToRGB(p, q, h - (1 / 3)),
      a,
    ];
  }

  function sceneLerpColorString(from, to, t) {
    const left = sceneColorRGBA(from, [0, 0, 0, 1]);
    const right = sceneColorRGBA(to, left);
    const leftHSL = sceneRGBAToHSL(left);
    const rightHSL = sceneRGBAToHSL(right);
    const achromatic = leftHSL[1] <= 0.0001 && rightHSL[1] <= 0.0001;
    let rgba;
    if (achromatic) {
      rgba = [
        left[0] + (right[0] - left[0]) * t,
        left[1] + (right[1] - left[1]) * t,
        left[2] + (right[2] - left[2]) * t,
        left[3] + (right[3] - left[3]) * t,
      ];
    } else {
      let hueDelta = rightHSL[0] - leftHSL[0];
      if (hueDelta > 0.5) hueDelta -= 1;
      if (hueDelta < -0.5) hueDelta += 1;
      rgba = sceneHSLToRGBA([
        (leftHSL[0] + hueDelta * t + 1) % 1,
        leftHSL[1] + (rightHSL[1] - leftHSL[1]) * t,
        leftHSL[2] + (rightHSL[2] - leftHSL[2]) * t,
        leftHSL[3] + (rightHSL[3] - leftHSL[3]) * t,
      ]);
    }
    return sceneRGBAString(rgba);
  }

  function sceneTransitionValuesEqual(left, right) {
    if (left === right) {
      return true;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
        return false;
      }
      for (let i = 0; i < left.length; i += 1) {
        if (!sceneTransitionValuesEqual(left[i], right[i])) {
          return false;
        }
      }
      return true;
    }
    if (sceneIsPlainObject(left) && sceneIsPlainObject(right)) {
      const keys = new Set(Object.keys(left).concat(Object.keys(right)));
      for (const key of keys) {
        if (sceneTransitionMetadataKey(key)) {
          continue;
        }
        if (!sceneTransitionValuesEqual(left[key], right[key])) {
          return false;
        }
      }
      return true;
    }
    return false;
  }

  function sceneTransitionBuildDelta(from, to, keyName) {
    if (sceneTransitionValuesEqual(from, to)) {
      return null;
    }
    if (sceneIsPlainObject(from) && sceneIsPlainObject(to)) {
      const delta = {};
      const keys = new Set(Object.keys(from).concat(Object.keys(to)));
      for (const key of keys) {
        if (sceneTransitionMetadataKey(key)) {
          continue;
        }
        const child = sceneTransitionBuildDelta(from[key], to[key], key);
        if (child !== null) {
          delta[key] = child;
        }
      }
      return Object.keys(delta).length > 0 ? delta : null;
    }
    return {
      __from: sceneCloneData(from),
      __to: sceneCloneData(to),
      __key: typeof keyName === "string" ? keyName : "",
    };
  }

  function sceneTransitionLeafValue(from, to, t, keyName) {
    // A new particle count means new buffers, so it must not step through the values between.
    if (keyName === "particleCount") return to;
    if (typeof from === "number" && typeof to === "number" && Number.isFinite(from) && Number.isFinite(to)) {
      const value = from + (to - from) * t;
      return Number.isInteger(from) && Number.isInteger(to) ? Math.round(value) : value;
    }
    if (sceneTransitionColorLike(keyName, from, to)) {
      return sceneLerpColorString(from, to, t);
    }
    return sceneCloneData(to);
  }

  function sceneTransitionPatchAt(delta, t) {
    if (!delta || typeof delta !== "object") {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(delta, "__from")) {
      return sceneTransitionLeafValue(delta.__from, delta.__to, t, delta.__key);
    }
    const patch = {};
    const keys = Object.keys(delta);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      patch[key] = sceneTransitionPatchAt(delta[key], t);
    }
    return patch;
  }

  function sceneApplyTransitionPatch(target, patch) {
    if (!sceneIsPlainObject(target) || patch == null) {
      return;
    }
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = patch[key];
      if (sceneIsPlainObject(value) && sceneIsPlainObject(target[key])) {
        sceneApplyTransitionPatch(target[key], value);
      } else {
        target[key] = sceneCloneData(value);
        // Invalidate paired GPU buffer caches when the source array is
        // replaced. Points entries cache the uploaded GPU buffer in
        // _cachedColors / _cachedPos / _cachedSizes (set by
        // normalizeScenePointsEntry), and the renderer keeps using the
        // cached buffer until it sees the field cleared. Without this,
        // any live event that updates `colors`, `positions`, or `sizes`
        // mutates the source array but leaves the renderer uploading
        // the stale GPU buffer forever — every frame after the live
        // event reads the wrong data and the visual is unchanged.
        // Discovered while debugging the m31labs.dev galaxy hub: the
        // server broadcasts new colors at every time-of-day boundary,
        // the client receives them via the gosx:hub:event chain, the
        // patch correctly mutates entry.colors — but the galaxy never
        // actually re-paints because _cachedColors is never invalidated.
        if (key === "colors") {
          if (Object.prototype.hasOwnProperty.call(target, "_cachedColors")) {
            target._cachedColors = null;
          }
          if (Object.prototype.hasOwnProperty.call(target, "_cachedInstanceColors")) {
            target._cachedInstanceColors = null;
          }
        } else if (key === "positions" && Object.prototype.hasOwnProperty.call(target, "_cachedPos")) {
          target._cachedPos = null;
        } else if (key === "sizes" && Object.prototype.hasOwnProperty.call(target, "_cachedSizes")) {
          target._cachedSizes = null;
        } else if (key === "transforms" && Object.prototype.hasOwnProperty.call(target, "_cachedTransforms")) {
          // Same pattern for instanced mesh transforms — without this,
          // live transition patches mutating mesh.transforms would
          // leave the renderer binding the stale cached typed array
          // (and the WeakMap-keyed VBO bound to it) forever.
          target._cachedTransforms = null;
        }
      }
    }
    // If the patched target is a light or environment with a cached
    // content sub-hash, re-stamp it to reflect the mutated fields.
    // Without this, scenePBRLightsHash would read a stale _lightHash
    // (or _envHash) and miss content changes coming from transitions,
    // causing stale uniform state on screen.
    //
    // Duck-typed on the presence of the stamp rather than an explicit
    // kind check so this helper stays generic across light / env /
    // object transitions — only entries that opted into the stamped
    // fast path get re-stamped.
    if (typeof target._lightHash === "number" && typeof hashLightContent === "function") {
      target._lightHash = hashLightContent(target);
    }
    if (typeof target._envHash === "number") {
      sceneStampEnvHash(target);
    }
  }

  function sceneInstantLiveBufferKeys(kind) {
    switch (kind) {
      case "points":
        return ["count", "positions", "sizes", "colors"];
      case "instanced":
        return ["count", "transforms"];
      default:
        return [];
    }
  }

  function sceneCloneTransitionData(kind, value) {
    if (!sceneIsPlainObject(value)) {
      return sceneCloneData(value);
    }
    const bufferKeys = sceneInstantLiveBufferKeys(kind);
    const clone = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (sceneTransitionMetadataKey(key) || bufferKeys.indexOf(key) >= 0) {
        continue;
      }
      clone[key] = sceneCloneData(value[key]);
    }
    return clone;
  }

  function sceneApplyInstantLiveBufferPatch(kind, entry, target, payload) {
    if (!sceneIsPlainObject(entry) || !sceneIsPlainObject(target) || !sceneIsPlainObject(payload)) {
      return false;
    }
    const keys = sceneInstantLiveBufferKeys(kind);
    if (!keys.length) {
      return false;
    }
    let changed = false;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!Object.prototype.hasOwnProperty.call(payload, key)) {
        continue;
      }
      if (!sceneTransitionValuesEqual(entry[key], target[key])) {
        const patch = {};
        patch[key] = target[key];
        sceneApplyTransitionPatch(entry, patch);
        changed = true;
      }
      // Keep the transition target aligned to the just-applied buffer so
      // sceneTransitionBuildDelta never captures large arrays into a tween.
      target[key] = entry[key];
    }
    return changed;
  }

  function sceneTransitionKey(kind, entry) {
    return String(kind || "scene") + ":" + String(entry && entry.id ? entry.id : "__singleton");
  }

  function sceneCancelEntryTransition(state, kind, entry) {
    if (!state || !Array.isArray(state._transitions)) {
      return;
    }
    const key = sceneTransitionKey(kind, entry);
    state._transitions = state._transitions.filter(function(item) {
      return item.key !== key;
    });
  }

  function sceneNormalizeEntryByKind(kind, raw, fallback) {
    switch (kind) {
      case "object":
        return normalizeSceneObject(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "label":
        return normalizeSceneLabel(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "sprite":
        return normalizeSceneSprite(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "html":
        return normalizeSceneHTML(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "light":
        return normalizeSceneLight(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "points":
        return normalizeScenePointsEntry(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "instanced":
        return normalizeSceneInstancedMeshEntry(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "compute":
        return normalizeSceneComputeParticlesEntry(raw, fallback && fallback.id ? fallback.id : 0, fallback);
      case "environment":
        return normalizeSceneEnvironment(raw, fallback);
      default:
        return sceneCloneData(fallback || raw);
    }
  }

  function sceneDefaultTransitionPatch(kind) {
    switch (kind) {
      case "object":
      case "points":
      case "sprite":
      case "html":
        return { opacity: 0 };
      case "light":
        return { intensity: 0 };
      case "compute":
        return { count: 0, material: { opacity: 0 } };
      case "environment":
        return { ambientIntensity: 0, skyIntensity: 0, groundIntensity: 0, fogDensity: 0 };
      default:
        return null;
    }
  }

  function sceneTransitionStatePatch(kind, entry, phase) {
    const statePatch = phase === "out" ? entry && entry._outState : entry && entry._inState;
    if (sceneIsPlainObject(statePatch) && Object.keys(statePatch).length > 0) {
      return sceneCloneData(statePatch);
    }
    return null;
  }

  function sceneStartEntryTransition(state, kind, entry, reducedMotion, nowMs) {
    if (!entry || !sceneIsPlainObject(entry)) {
      return false;
    }
    const timing = sceneTransitionTimingForPhase(entry, "in");
    let startPatch = sceneTransitionStatePatch(kind, entry, "in");
    if (!startPatch && timing.duration > 0) {
      startPatch = sceneCloneData(sceneDefaultTransitionPatch(kind));
    }
    if ((!startPatch || !Object.keys(startPatch).length) && timing.duration <= 0) {
      return false;
    }
    const fullTarget = sceneCloneData(entry);
    const fullStartState = sceneNormalizeEntryByKind(kind, startPatch || {}, fullTarget);
    const target = sceneCloneTransitionData(kind, fullTarget);
    const startState = sceneCloneTransitionData(kind, fullStartState);
    sceneApplyTransitionPatch(entry, startState);
    if (reducedMotion || timing.duration <= 0) {
      sceneApplyTransitionPatch(entry, target);
      return false;
    }
    const delta = sceneTransitionBuildDelta(startState, target, "");
    if (!delta) {
      sceneApplyTransitionPatch(entry, target);
      return false;
    }
    sceneCancelEntryTransition(state, kind, entry);
    sceneStateTransitions(state).push({
      key: sceneTransitionKey(kind, entry),
      entry,
      target,
      delta,
      startTime: nowMs,
      duration: Math.max(1, timing.duration),
      easing: timing.easing,
    });
    return true;
  }

  function scenePrimeInitialTransitions(state, reducedMotion, nowMs) {
    let started = false;
    if (state && sceneIsPlainObject(state.environment)) {
      started = sceneStartEntryTransition(state, "environment", state.environment, reducedMotion, nowMs) || started;
    }
    const collections = [
      ["object", sceneStateObjects(state)],
      ["label", sceneStateLabels(state)],
      ["sprite", sceneStateSprites(state)],
      ["html", sceneStateHTML(state)],
      ["light", sceneStateLights(state)],
      ["points", Array.isArray(state && state.points) ? state.points : []],
      ["instanced", Array.isArray(state && state.instancedMeshes) ? state.instancedMeshes : []],
      ["compute", Array.isArray(state && state.computeParticles) ? state.computeParticles : []],
    ];
    for (let ci = 0; ci < collections.length; ci += 1) {
      const kind = collections[ci][0];
      const entries = collections[ci][1];
      for (let i = 0; i < entries.length; i += 1) {
        started = sceneStartEntryTransition(state, kind, entries[i], reducedMotion, nowMs) || started;
      }
    }
    return started;
  }

  function sceneAdvanceTransitions(state, nowMs) {
    const active = sceneStateTransitions(state);
    if (!active.length) {
      return false;
    }
    const next = [];
    for (let i = 0; i < active.length; i += 1) {
      const transition = active[i];
      const elapsed = Math.max(0, nowMs - sceneNumber(transition.startTime, 0));
      const rawT = sceneClamp(elapsed / Math.max(1, sceneNumber(transition.duration, 1)), 0, 1);
      const eased = sceneTransitionEase(transition.easing, rawT);
      const patch = sceneTransitionPatchAt(transition.delta, eased);
      if (patch) {
        sceneApplyTransitionPatch(transition.entry, patch);
      }
      if (rawT >= 1) {
        sceneApplyTransitionPatch(transition.entry, transition.target);
      } else {
        next.push(transition);
      }
    }
    state._transitions = next;
    return true;
  }

  function sceneEntryListensToEvent(entry, eventName) {
    if (!entry || !Array.isArray(entry._live) || !eventName) {
      return false;
    }
    return entry._live.indexOf(eventName) >= 0;
  }

  function sceneApplyLiveTransition(state, kind, entry, eventName, payload, reducedMotion, nowMs) {
    if (!entry || !sceneEntryListensToEvent(entry, eventName)) {
      return false;
    }
    const target = sceneNormalizeEntryByKind(kind, payload, entry);
    const instantChanged = sceneApplyInstantLiveBufferPatch(kind, entry, target, payload);
    if (sceneTransitionValuesEqual(entry, target)) {
      return instantChanged;
    }
    const timing = sceneTransitionTimingForPhase(entry, "update");
    sceneCancelEntryTransition(state, kind, entry);
    const current = sceneCloneTransitionData(kind, entry);
    const transitionTarget = sceneCloneTransitionData(kind, target);
    if (reducedMotion || timing.duration <= 0) {
      sceneApplyTransitionPatch(entry, transitionTarget);
      return true;
    }
    const delta = sceneTransitionBuildDelta(current, transitionTarget, "");
    if (!delta) {
      return instantChanged;
    }
    sceneStateTransitions(state).push({
      key: sceneTransitionKey(kind, entry),
      entry,
      target: transitionTarget,
      delta,
      startTime: nowMs,
      duration: Math.max(1, timing.duration),
      easing: timing.easing,
    });
    return true;
  }

  function sceneApplyLiveEvent(state, eventName, payload, reducedMotion, nowMs) {
    const event = typeof eventName === "string" ? eventName.trim() : "";
    if (!event) {
      return false;
    }
    const rawPayload = sceneIsPlainObject(payload) ? payload : {};
    let changed = sceneApplyLiveTransition(state, "environment", state && state.environment, event, rawPayload, reducedMotion, nowMs);
    const collections = [
      ["object", sceneStateObjects(state)],
      ["label", sceneStateLabels(state)],
      ["sprite", sceneStateSprites(state)],
      ["html", sceneStateHTML(state)],
      ["light", sceneStateLights(state)],
      ["points", Array.isArray(state && state.points) ? state.points : []],
      ["instanced", Array.isArray(state && state.instancedMeshes) ? state.instancedMeshes : []],
      ["compute", Array.isArray(state && state.computeParticles) ? state.computeParticles : []],
    ];
    for (let ci = 0; ci < collections.length; ci += 1) {
      const kind = collections[ci][0];
      const entries = collections[ci][1];
      for (let i = 0; i < entries.length; i += 1) {
        changed = sceneApplyLiveTransition(state, kind, entries[i], event, rawPayload, reducedMotion, nowMs) || changed;
      }
    }
    return changed;
  }

  function sceneObjectAnimated(object) {
    if (!object || typeof object !== "object") {
      return false;
    }
    // Hidden helper geometry must not keep the shared mount scheduler awake.
    // This is especially important for water scenes, where an invisible
    // spinning placeholder previously masked the missing water animation reason.
    if (Object.prototype.hasOwnProperty.call(object, "visible") && !sceneBool(object.visible, true)) {
      return false;
    }
    if (sceneNumber(object.spinX, 0) !== 0 || sceneNumber(object.spinY, 0) !== 0 || sceneNumber(object.spinZ, 0) !== 0) {
      return true;
    }
    if (sceneNumber(object.driftSpeed, 0) === 0) {
      return false;
    }
    return sceneNumber(object.shiftX, 0) !== 0 || sceneNumber(object.shiftY, 0) !== 0 || sceneNumber(object.shiftZ, 0) !== 0;
  }

  function sceneLabelAnimated(label) {
    if (!label || typeof label !== "object") {
      return false;
    }
    if (sceneNumber(label.driftSpeed, 0) === 0) {
      return false;
    }
    return sceneNumber(label.shiftX, 0) !== 0 || sceneNumber(label.shiftY, 0) !== 0 || sceneNumber(label.shiftZ, 0) !== 0;
  }

  function sceneSpriteAnimated(sprite) {
    if (!sprite || typeof sprite !== "object") {
      return false;
    }
    if (sceneNumber(sprite.driftSpeed, 0) === 0) {
      return false;
    }
    return sceneNumber(sprite.shiftX, 0) !== 0 || sceneNumber(sprite.shiftY, 0) !== 0 || sceneNumber(sprite.shiftZ, 0) !== 0;
  }

  function sceneHTMLAnimated(entry) {
    if (!entry || typeof entry !== "object") {
      return false;
    }
    if (
      sceneNumber(entry.spinX, 0) !== 0 ||
      sceneNumber(entry.spinY, 0) !== 0 ||
      sceneNumber(entry.spinZ, 0) !== 0
    ) {
      return true;
    }
    if (sceneNumber(entry.driftSpeed, 0) === 0) {
      return false;
    }
    return sceneNumber(entry.shiftX, 0) !== 0 || sceneNumber(entry.shiftY, 0) !== 0 || sceneNumber(entry.shiftZ, 0) !== 0;
  }

  const SCENE_CMD_CREATE_OBJECT = 0;
  const SCENE_CMD_REMOVE_OBJECT = 1;
  const SCENE_CMD_SET_TRANSFORM = 2;
  const SCENE_CMD_SET_MATERIAL = 3;
  const SCENE_CMD_SET_LIGHT = 4;
  const SCENE_CMD_SET_CAMERA = 5;
  const SCENE_CMD_SET_PARTICLES = 6;
  const SCENE_CMD_SET_POST_EFFECTS = 7;
  const SCENE_CMD_SET_INSTANCED_MESHES = 8;
  const SCENE_CMD_SET_MATERIALS = 9;
  const SCENE_CMD_SET_MODELS = 10;
  const SCENE_CMD_SET_INSTANCED_GLB_MESHES = 11;
  const SCENE_CMD_SET_ANIMATIONS = 12;
  const SCENE_CMD_SET_ENVIRONMENT = 13;
  // SCENE_CMD_SET_POST_UNIFORMS: non-destructive per-frame uniform patching
  // for named CustomPost passes (see applyScenePostUniformsCommand below).
  // NOTE: 11 is already SCENE_CMD_SET_INSTANCED_GLB_MESHES and the run
  // continues unbroken through 13 — this intentionally does NOT reuse 11
  // despite older planning notes assuming SET_MODELS(10) was still the last
  // command; every existing value here is load-bearing wire protocol and
  // must never be renumbered.
  const SCENE_CMD_SET_POST_UNIFORMS = 14;
  const SCENE_CMD_SET_GROUPS = 15;
  const SCENE_CMD_PATCH_MODELS = 16;
  const SCENE_CMD_SET_POST_EFFECT_PARAMS = 17;
  // SCENE_CMD_SET_RIBBON_POINTS: one ribbon's points, replaced in place each frame.
  const SCENE_CMD_SET_RIBBON_POINTS = 18;
  const SCENE_CMD_PATCH_UNIFORMS = 19;
  const SCENE_CMD_PATCH_SPLAT = 20;

  function applySceneCommands(state, commands) {
    if (!state || !Array.isArray(commands) || commands.length === 0) return;
    const pending = [];
    for (let index = 0; index < commands.length; index++) {
      const command = commands[index];
      const result = applySceneCommand(state, command);
      if (result && typeof result.then === "function") {
        pending.push(result);
        // A newly loaded parent must exist before later commands target it.
        if (command.kind === SCENE_CMD_SET_GROUPS && state._hierarchyPending) {
          return Promise.all(pending).then(() => applySceneCommands(state, commands.slice(index + 1)));
        }
      }
    }
    if (pending.length > 0) {
      return Promise.all(pending);
    }
    return null;
  }

  // sceneCommandCounts tallies the commands a page applies, by kind, under
  // window.__gosx_scene3d_counters.commands, and the model hydrations they
  // start under .rehydrations. A scene that re-declares unchanged records every
  // frame shows up as a command or rehydration count that grows with the frame
  // count; a quiet scene's counts stay flat.
  function sceneCommandCounts() {
    if (typeof window === "undefined") return null;
    const counters = window.__gosx_scene3d_counters = window.__gosx_scene3d_counters || {};
    return counters.commands = counters.commands || { byKind: {}, total: 0, rehydrations: 0 };
  }

  function applySceneCommand(state, command) {
    if (!command || typeof command !== "object") return;
    const counts = sceneCommandCounts();
    if (counts) {
      counts.total += 1;
      counts.byKind[command.kind] = (counts.byKind[command.kind] || 0) + 1;
    }
    const settings = command.data;
    const giSettings = settings && (settings.gi || settings.GI || settings.pathTracer || settings.pathtracer);
    if (settings && (settings.neuralDenoise === true || settings.nrcEnabled === true || (giSettings && (giSettings.neuralDenoise === true || giSettings.nrcEnabled === true))) && typeof ensureSceneGatedFeatureLoaded === "function") {
      ensureSceneGatedFeatureLoaded("neural-ml", "gosxScene3dNeuralMlUrl", "", true).catch(function() {});
    }
    switch (command.kind) {
      case SCENE_CMD_CREATE_OBJECT:
        applySceneCreateCommand(state, command.objectId, command.data);
        return;
      case SCENE_CMD_REMOVE_OBJECT:
        state.objects.delete(sceneObjectKey(command.objectId));
        state.labels.delete(sceneObjectKey(command.objectId));
        state.sprites.delete(sceneObjectKey(command.objectId));
        state.html.delete(sceneObjectKey(command.objectId));
        state.lights.delete(sceneObjectKey(command.objectId));
        if (state.ribbons) state.ribbons.delete(sceneObjectKey(command.objectId));
        return;
      case SCENE_CMD_SET_GROUPS:
        return scenePrepareGroups(state,command.data && command.data.groups).then(function() {
          for (const group of state.groups) group._spinProgramInvalidated=true;
        });
      case SCENE_CMD_SET_TRANSFORM:
        if (window.__gosx_scene3d_hierarchy_api?.patch(state,command.objectId,command.data)) return;
        const modelResult = applySceneModelTransformCommand(state, command.objectId, command.data);
        if (modelResult !== false) return modelResult;
        applySceneObjectPatch(state, command.objectId, command.data);
        return;
      case SCENE_CMD_SET_MATERIAL:
        applySceneObjectPatch(state, command.objectId, command.data);
        return;
      case SCENE_CMD_SET_CAMERA:
        state.camera = normalizeSceneCamera(command.data || {}, state.camera);
        return;
      case SCENE_CMD_SET_LIGHT:
        applySceneLightPatch(state, command.objectId, command.data);
        return;
      case SCENE_CMD_SET_PARTICLES:
        applySceneParticlesCommand(state, command.data);
        return;
      case SCENE_CMD_SET_POST_EFFECTS:
        applyScenePostEffectsCommand(state, command.data);
        return;
      case SCENE_CMD_SET_INSTANCED_MESHES:
        applySceneInstancedMeshesCommand(state, command.data);
        return;
      case SCENE_CMD_SET_MATERIALS:
        applySceneMaterialsCommand(state, command.data);
        return;
      case SCENE_CMD_SET_MODELS:
        return applySceneModelsCommand(state, command.data);
      case SCENE_CMD_SET_INSTANCED_GLB_MESHES:
        return applySceneInstancedGLBMeshesCommand(state, command.data);
      case SCENE_CMD_SET_ANIMATIONS:
        applySceneAnimationsCommand(state, command.data);
        return;
      case SCENE_CMD_SET_ENVIRONMENT:
        return applySceneEnvironmentCommand(state, command.data);
        return;
      case SCENE_CMD_SET_POST_UNIFORMS:
        applyScenePostUniformsCommand(state, command.data);
        return;
      case SCENE_CMD_SET_POST_EFFECT_PARAMS:
        applyScenePostEffectParamsCommand(state, command.data);
        return;
      case SCENE_CMD_SET_RIBBON_POINTS:
        applySceneRibbonPointsCommand(state, command.objectId, command.data);
        return;
      case SCENE_CMD_PATCH_MODELS:
        return typeof applyScenePatchModelsCommand === "function" ? applyScenePatchModelsCommand(state, command.data) : null;
      case SCENE_CMD_PATCH_UNIFORMS:
        applyScenePatchUniformsCommand(state, command.data);
        return;
      case SCENE_CMD_PATCH_SPLAT:
        return window.__gosx_scene3d_splat_api?.patch?.(state, command.data);
      default:
        return;
    }
  }

  function applySceneMaterialsCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawMaterials = Array.isArray(data)
      ? data
      : (Array.isArray(payload.materials) ? payload.materials : []);
    state._materialSource = rawMaterials.map(sceneCloneData);
    state.materials = sceneNormalizeMaterialList(state._materialSource, state.capability);
  }

  function applySceneEnvironmentCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    let rawEnvironment = sceneIsPlainObject(payload.environment) ? payload.environment : payload;
    if (payload.shape === "sceneIR") {
      // Go drops a setting that is off. It has no wboit field, so that one is kept.
      rawEnvironment = Object.assign({}, rawEnvironment);
      for (const k of LAZY_ENV_KEYS) if (k !== "wboit" && !(k in rawEnvironment)) rawEnvironment[k] = null;
    }
    state.environment = normalizeSceneEnvironment(rawEnvironment, state.environment);
    const added = { environment: state.environment };
    if (typeof sceneDetectLazyChunks === "function" && sceneDetectLazyChunks(added).length) return sceneLoadLazyChunks(added);
  }

  function applySceneParticlesCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawPoints = Array.isArray(data)
      ? data
      : (Array.isArray(payload.points) ? payload.points : []);
    const rawCompute = Array.isArray(payload.computeParticles) ? payload.computeParticles : [];
    const rawWater = Array.isArray(payload.waterSystems) ? payload.waterSystems : [];
    state.points = rawPoints.map(function(entry, index) {
      return normalizeScenePointsEntry(entry, index, null);
    });
    state.computeParticles = rawCompute.map(function(entry, index) {
      return normalizeSceneComputeParticlesEntry(entry, index, null);
    });
    const currentWaterByID = new Map();
    const currentWater = Array.isArray(state.waterSystems) ? state.waterSystems : [];
    const waterShaderSourceByID = state._waterShaderSourceByID instanceof Map ? state._waterShaderSourceByID : new Map();
    currentWater.forEach(function(entry, index) {
      if (!entry || typeof entry !== "object") return;
      const id = sceneWaterSystemID(entry, index);
      currentWaterByID.set(id, entry);
      sceneMergeWaterShaderSources(waterShaderSourceByID, entry, index);
    });
    state.waterSystems = rawWater.map(function(entry, index) {
      const id = sceneWaterSystemID(entry, index);
      const currentFallback = currentWaterByID.get(id) || currentWater[index] || null;
      const sourceFallback = waterShaderSourceByID.get(id) || null;
      const fallback = sourceFallback ? Object.assign({}, currentFallback || {}, sourceFallback) : currentFallback;
      const normalized = normalizeSceneWaterSystemEntry(entry, index, fallback);
      sceneMergeWaterShaderSources(waterShaderSourceByID, normalized, index);
      return normalized;
    });
    state._waterShaderSourceByID = waterShaderSourceByID;
    scenePublishWaterShaderSourceMap(state._waterShaderSourceByID);
    if (Array.isArray(payload.computeGraphs)) {
      state.computeGraphs = payload.computeGraphs.map(sceneCloneData);
    }
  }

  function sceneInstancedMeshID(entry, index) {
    return entry && typeof entry.id === "string" && entry.id ? entry.id : ("scene-instanced-" + index);
  }

  function applySceneInstancedMeshesCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawMeshes = Array.isArray(data)
      ? data
      : (Array.isArray(payload.instancedMeshes) ? payload.instancedMeshes : []);
    // Match each incoming entry back to its own previous-tick entry by ID
    // (falling back to position), and thread that through as fallback
    // instead of null. normalizeSceneInstancedMeshEntry only carries its
    // cached Float32Array transforms/colors view forward when the fallback
    // it receives is the entry's real predecessor — passing null forced a
    // fresh Float32Array and VBO for every instanced mesh on every tick.
    const currentMeshes = Array.isArray(state.instancedMeshes) ? state.instancedMeshes : [];
    let currentByID = null;
    state.instancedMeshes = rawMeshes.map(function(entry, index) {
      const id = sceneInstancedMeshID(entry, index);
      const explicitID = entry && typeof entry.id === "string" && entry.id;
      const atIndex = currentMeshes[index];
      let fallback = atIndex && sceneInstancedMeshID(atIndex, index) === id ? atIndex : null;
      if (!fallback && explicitID) {
        if (!currentByID) {
          currentByID = new Map();
          currentMeshes.forEach(function(current, currentIndex) {
            if (current && typeof current === "object") {
              currentByID.set(sceneInstancedMeshID(current, currentIndex), current);
            }
          });
        }
        fallback = currentByID.get(id) || null;
      }
      if (!fallback && !explicitID) fallback = atIndex || null;
      return normalizeSceneInstancedMeshEntry(entry, index, fallback);
    });
  }

  function sceneTrackModelHydrationPromise(state, promise) {
    if (promise && typeof promise.then === "function") {
      state._modelHydrationPromise = promise;
      const clearCurrentPromise = function() {
        if (state._modelHydrationPromise === promise) {
          state._modelHydrationPromise = null;
        }
      };
      // Do not use an ignored finally() Promise here. When hydration rejects,
      // that derived Promise rejects too and can surface as unhandled even when
      // the command caller correctly awaits the original Promise.
      promise.then(clearCurrentPromise, clearCurrentPromise);
    }
    return promise;
  }

  function sceneRehydrateModelsAfterCommand(state, textureProfileOwned = false) {
    if (!state || typeof hydrateSceneStateModels !== "function") {
      return null;
    }
    // A normal scene/model command owns the next hydration. Restore the last
    // committed scope before it snapshots materials, invalidating any staged
    // profile switch without delaying gameplay commands.
    const staged = state._modelTextureProfileStage;
    if (staged && !textureProfileOwned) {
      if (state._modelTextureVariantScope === staged.candidate) state._modelTextureVariantScope = staged.previousScope;
      state._modelTextureProfileStage = null;
    }
    const counts = typeof sceneCommandCounts === "function" ? sceneCommandCounts() : null;
    if (counts) counts.rehydrations += 1;
    return sceneTrackModelHydrationPromise(state, hydrateSceneStateModels(state, null));
  }

  function applySceneModelTransformCommand(state, objectID, data) {
    const models = state && state.models;
    const index = Array.isArray(models) ? models.findIndex(function(model) {
      return model.id === sceneObjectKey(objectID);
    }) : -1;
    if (index < 0) return false;
    const current = models[index];
    const next = Object.assign({}, current);
    for (const key of ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "scaleX", "scaleY", "scaleZ", "parentMatrix"]) {
      if (!sceneOwns(data, key)) continue;
      next[key] = key === "parentMatrix" ? sceneNormalizeParentMatrix(data[key], current[key])
        : sceneNumber(data[key], current[key]);
    }
    const key = sceneRigidInstanceHydrationKey(state, current);
    const staged = state._hydratedModelRecords?.rigidInstances?.get(key);
    // A Model's children use root/primitive IDs, so a root command cannot go
    // through the ordinary object lookup. Retained rigid geometry needs only
    // a new parent matrix; preserve every material and resident vertex stream.
    const matrix = sceneModelTransformMatrix(next);
    const retained = !state._modelHydrationPromise && sceneRigidInstanceHydrationEligible(next, matrix)
      ? scenePrepareRigidInstancePatch(state, staged, next, matrix) : null;
    models[index] = next;
    if (retained) {
      sceneCommitRigidInstancePatch(retained);
      return null;
    }
    // Static, animated, mirrored, and in-flight models keep the established
    // hydration semantics. A new generation fences any older pending pose.
    return sceneRehydrateModelsAfterCommand(state);
  }

  function applySceneModelsCommand(state, data) {
    if (!state) return null;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawModels = Array.isArray(data)
      ? data
      : (Array.isArray(payload.models) ? payload.models : []);
    state.models = rawModels.map(function(entry, index) {
      return normalizeSceneModel(entry, index);
    }).filter(function(model) {
      return Boolean(model && model.src);
    });
    if (typeof sceneUpdateRigidInstancePoses === "function" && sceneUpdateRigidInstancePoses(state)) return null;
    return sceneRehydrateModelsAfterCommand(state);
  }

  function applySceneInstancedGLBMeshesCommand(state, data) {
    if (!state) return null;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawMeshes = Array.isArray(data)
      ? data
      : (Array.isArray(payload.instancedGLBMeshes) ? payload.instancedGLBMeshes : []);
    state.instancedGLBMeshes = rawMeshes.map(function(entry, index) {
      return normalizeSceneInstancedGLBMeshEntry(entry, index, null);
    }).filter(function(entry) {
      return Boolean(entry && entry.src && Array.isArray(entry.instances) && entry.instances.length > 0);
    });
    // Expand the freshly normalized, command-owned batch snapshot once. The
    // stable-pose check and a possible membership transaction must inspect
    // the same declaration set; expanding both independently doubled all
    // per-instance template/model work on every count change.
    const hydrationModels = typeof sceneHydrationModels === "function"
      ? sceneHydrationModels(state, null)
      : null;
    // Rigid actors retain their local vertex buffers. A pose update changes
    // only their model matrices; asset loading and geometry staging are for
    // membership/material changes, not every animation frame.
    if (typeof sceneUpdateRigidInstancePoses === "function" && sceneUpdateRigidInstancePoses(state, hydrationModels)) {
      return null;
    }
    if (typeof sceneReconcileRigidInstanceMembership === "function") {
      const promise = sceneReconcileRigidInstanceMembership(state, hydrationModels);
      if (promise && typeof promise.then === "function") {
        return sceneTrackModelHydrationPromise(state, promise);
      }
    }
    return sceneRehydrateModelsAfterCommand(state);
  }

  function applySceneAnimationsCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawAnimations = Array.isArray(data)
      ? data
      : (Array.isArray(payload.animations) ? payload.animations : []);
    state.animations = rawAnimations.map(function(entry, index) {
      return normalizeSceneAnimationClip(entry, index);
    });
  }

  function applyScenePostEffectsCommand(state, data) {
    if (!state) return;
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawEffects = Array.isArray(data)
      ? data
      : (Array.isArray(payload.postEffects) ? payload.postEffects : []);
    const postEffects = [];
    for (let index = 0; index < rawEffects.length; index += 1) {
      const effect = normalizeScenePostEffect(rawEffects[index], index, null);
      if (effect) {
        postEffects.push(effect);
      }
    }
    state.postEffects = postEffects;
    state._adaptiveSourcePostEffects = postEffects.slice();
    state._deferredPostEffects = null;
    if (Object.prototype.hasOwnProperty.call(payload, "postFXMaxPixels")) {
      state.postFXMaxPixels = Math.max(0, Math.floor(sceneNumber(payload.postFXMaxPixels, 0)));
    }
  }

  function sceneNormalizePostDOMRegionBounds(raw) {
    if (!sceneIsPlainObject(raw)) return null;
    const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
    if (mode !== "union") return null;
    const left = Math.max(0, Math.min(1, sceneNumber(raw.left, 0)));
    const top = Math.max(0, Math.min(1, sceneNumber(raw.top, 0)));
    const right = Math.max(0, Math.min(1, sceneNumber(raw.right, 0)));
    const bottom = Math.max(0, Math.min(1, sceneNumber(raw.bottom, 0)));
    return {
      mode: "union",
      active: raw.active === true,
      left: Math.min(left, right),
      top: Math.min(top, bottom),
      right: Math.max(left, right),
      bottom: Math.max(top, bottom),
      paddingPx: Math.max(0, Math.min(2048, sceneNumber(raw.paddingPx, 0))),
    };
  }

  function scenePostDOMRegionPixelBounds(effect, width, height) {
    const raw = effect && effect._domRegionBounds;
    if (!raw || raw.mode !== "union") return { mode: "off", bounds: null };
    if (raw.active !== true) return { mode: "union", bounds: null };
    const w = Math.max(1, Math.floor(sceneNumber(width, 1)));
    const h = Math.max(1, Math.floor(sceneNumber(height, 1)));
    const left = Math.max(0, Math.min(w, Math.floor(sceneNumber(raw.left, 0) * w)));
    const top = Math.max(0, Math.min(h, Math.floor(sceneNumber(raw.top, 0) * h)));
    const right = Math.max(0, Math.min(w, Math.ceil(sceneNumber(raw.right, 0) * w)));
    const bottom = Math.max(0, Math.min(h, Math.ceil(sceneNumber(raw.bottom, 0) * h)));
    const boundsWidth = right - left;
    const boundsHeight = bottom - top;
    if (boundsWidth <= 0 || boundsHeight <= 0) return { mode: "union", bounds: null };
    return { mode: "union", bounds: { x: left, y: top, width: boundsWidth, height: boundsHeight } };
  }

  // applyScenePostUniformsCommand (SCENE_CMD_SET_POST_UNIFORMS): patches
  // per-frame uniform overrides onto already-installed named CustomPost
  // passes WITHOUT rebuilding the post chain. This exists precisely because
  // SCENE_CMD_SET_POST_EFFECTS (applyScenePostEffectsCommand) replaces
  // state.postEffects wholesale — fine for built-in effects, but destructive
  // to a compiled custom pass's shader/pipeline identity (fragmentWGSL/
  // vertexWGSL/shaderLayout etc. all get re-normalized from scratch, and any
  // cached pipeline keyed by those fields has to recompile). A pure uniform
  // tweak (e.g. an app animating a shader param on a signal) should never
  // pay that cost or risk it.
  //
  // Payload shape: { effects: [{ name: "<CustomPost.Name>", uniforms: { key: value, ... } }] }
  //
  // For each entry, every state.postEffects item whose .name matches is
  // found and ONLY its .uniforms map is shallow-merged with the patch — the
  // pass object itself, its position in the array, and every other field
  // (fragmentWGSL/vertexWGSL/shaderBackend/shaderLayout/stage/...) are left
  // completely untouched. No pass is added, removed, or reordered.
  //
  // Uniform propagation needs no separate "mark dirty" step: both render
  // backends already re-read effect.uniforms and re-upload it fresh every
  // frame with no value-equality caching — ensureCustomPostUniformBuffer's
  // per-name GPUBuffer in 16a-scene-webgpu.js only caches the BUFFER
  // (reallocated on size growth) and unconditionally calls
  // device.queue.writeBuffer with the current uniforms on every call;
  // applyCustomPost's uniform upload loop in 16-scene-webgl.js reads
  // effect.uniforms directly every call. Mutating the SAME uniforms object
  // reference (or swapping it, since callers only ever read it) is
  // sufficient for a patch to reach the GPU next frame on both backends.
  //
  // Stats: bumps state.postUniformPatches once per matched pass, and
  // state.postUniformPatchMisses once per entry whose name matched nothing
  // — published as the post-uniform-patches / post-uniform-patch-misses
  // mount attributes by applyScenePostFXState in 20-scene-mount.js.
  function applyScenePostUniformsCommand(state, data) {
    if (!state) return;
    state.postUniformPatches = Math.max(0, Math.floor(sceneNumber(state.postUniformPatches, 0)));
    state.postUniformPatchMisses = Math.max(0, Math.floor(sceneNumber(state.postUniformPatchMisses, 0)));
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawEntries = Array.isArray(data)
      ? data
      : (Array.isArray(payload.effects) ? payload.effects : []);
    const postEffects = Array.isArray(state.postEffects) ? state.postEffects : [];
    for (let index = 0; index < rawEntries.length; index += 1) {
      const entry = rawEntries[index];
      if (!sceneIsPlainObject(entry)) continue;
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      const patch = sceneIsPlainObject(entry.uniforms) ? entry.uniforms : null;
      const ownsBounds = Object.prototype.hasOwnProperty.call(entry, "domRegionBounds");
      const bounds = ownsBounds && entry.domRegionBounds !== null
        ? sceneNormalizePostDOMRegionBounds(entry.domRegionBounds)
        : null;
      if (!name || (!patch && !ownsBounds)) continue;
      let matched = 0;
      for (let i = 0; i < postEffects.length; i += 1) {
        const pass = postEffects[i];
        if (!pass || typeof pass.name !== "string" || pass.name !== name) continue;
        if (patch) pass.uniforms = Object.assign({}, pass.uniforms, patch);
        if (ownsBounds) {
          if (bounds) pass._domRegionBounds = bounds;
          else delete pass._domRegionBounds;
        }
        matched += 1;
      }
      if (matched > 0) {
        state.postUniformPatches += matched;
      } else {
        state.postUniformPatchMisses += 1;
      }
    }
  }

  // applyScenePostEffectParamsCommand (SCENE_CMD_SET_POST_EFFECT_PARAMS):
  // changes the numbers of built-in post effects already in the chain without
  // replacing it. Payload: { effects: [{ kind: "dof", params: { focusDistance: 11 } }] }.
  // Only the parameters in SCENE_POST_EFFECT_PATCHABLE are written, and only
  // onto effects of that kind; every one is read from the effect on each frame
  // by both renderers (dof-gl.ts, dof-wgpu.ts, the tone-map uploads), so the
  // next frame draws with it and no pipeline, shader module or target is built.
  // A parameter outside the list (it would change shader text) or a value that
  // is not a finite number above zero is skipped. The patch reaches the effect
  // objects the quality ladder keeps, so a rung that drops and restores an
  // effect restores it with the patched numbers.
  // Stats: state.postEffectPatches counts effects patched, and
  // state.postEffectPatchMisses counts entries whose kind the chain does not
  // hold, each with one console warning naming the kind.
  const SCENE_POST_EFFECT_PATCHABLE = {
    dof: { params: ["aperture", "focusDistance", "maxBlur"], minExclusive: 0 },
    toneMapping: { params: ["exposure"], minExclusive: 0 },
    bloom: { params: ["threshold", "intensity", "strength", "radius"], min: 0, minExclusiveParams: ["radius"] },
    vignette: { params: ["intensity"], min: 0 },
    colorGrade: { params: ["exposure", "contrast", "saturation"], min: 0, minExclusiveParams: ["exposure"] },
    ssao: { params: ["radius", "intensity", "bias"], min: 0, minExclusiveParams: ["radius"] },
    sharpen: { params: ["strength", "clamp"], min: 0, minExclusiveParams: ["clamp"] },
    contactShadows: { params: ["distance", "thickness", "bias", "intensity"], min: 0, minExclusiveParams: ["distance", "thickness"] },
  };

  function scenePostEffectPatchWarn(state, key, message) {
    if (!state._postEffectPatchWarned) state._postEffectPatchWarned = new Set();
    if (state._postEffectPatchWarned.has(key)) return;
    state._postEffectPatchWarned.add(key);
    if (typeof console !== "undefined" && console.warn) console.warn(message);
  }

  function applyScenePostEffectParamsCommand(state, data) {
    if (!state) return;
    state.postEffectPatches = Math.max(0, Math.floor(sceneNumber(state.postEffectPatches, 0)));
    state.postEffectPatchMisses = Math.max(0, Math.floor(sceneNumber(state.postEffectPatchMisses, 0)));
    const payload = sceneIsPlainObject(data) ? data : {};
    const rawEntries = Array.isArray(data) ? data : (Array.isArray(payload.effects) ? payload.effects : []);
    const seen = new Set();
    const held = [];
    for (const list of [state.postEffects, state._adaptiveSourcePostEffects, state._deferredPostEffects]) {
      if (!Array.isArray(list)) continue;
      for (const effect of list) {
        if (effect && !seen.has(effect)) {
          seen.add(effect);
          held.push(effect);
        }
      }
    }
    for (let index = 0; index < rawEntries.length; index += 1) {
      const entry = rawEntries[index];
      if (!sceneIsPlainObject(entry) || !sceneIsPlainObject(entry.params)) continue;
      const kind = sceneCanonicalPostEffectKind(entry.kind);
      const spec = Object.prototype.hasOwnProperty.call(SCENE_POST_EFFECT_PATCHABLE, kind) ? SCENE_POST_EFFECT_PATCHABLE[kind] : null;
      const keys = Array.isArray(spec) ? spec : (spec && Array.isArray(spec.params) ? spec.params : null);
      if (!keys) {
        state.postEffectPatchMisses += 1;
        scenePostEffectPatchWarn(state, "kind:" + String(entry.kind), "scene3d: post effect patch for kind \"" + String(entry.kind) + "\" is not patchable");
        continue;
      }
      let matched = 0;
      for (const effect of held) {
        if (effect.kind !== kind) continue;
        for (const key of keys) {
          const value = entry.params[key];
          if (typeof value !== "number" || !Number.isFinite(value)) continue;
          const exclusiveParams = spec && Array.isArray(spec.minExclusiveParams) ? spec.minExclusiveParams : null;
          const isExclusive = exclusiveParams ? exclusiveParams.indexOf(key) !== -1 : (spec && typeof spec.minExclusive === "number" ? true : false);
          const threshold = isExclusive ? (exclusiveParams ? 0 : spec.minExclusive) : (spec && typeof spec.min === "number" ? spec.min : 0);
          if (isExclusive ? !(value > threshold) : !(value >= threshold)) continue;
          const writeKey = (kind === "bloom" && key === "strength") ? "intensity" : key;
          effect[writeKey] = value;
        }
        matched += 1;
      }
      if (matched > 0) {
        state.postEffectPatches += matched;
      } else {
        state.postEffectPatchMisses += 1;
        scenePostEffectPatchWarn(state, "miss:" + kind, "scene3d: post effect patch for kind \"" + kind + "\" found no such effect in the chain");
      }
    }
  }

  function sceneMergeUniforms(target, uniforms) {
    if (!target || typeof target !== "object") return target;
    if (!target.customUniforms || typeof target.customUniforms !== "object" || Array.isArray(target.customUniforms)) target.customUniforms = {};
    Object.assign(target.customUniforms, sceneIsPlainObject(uniforms) ? uniforms : {});
    return target.customUniforms;
  }
  function sceneMergeIntoUniformField(target, field, uniforms) {
    if (!target || typeof target !== "object") return;
    if (!target[field] || typeof target[field] !== "object" || Array.isArray(target[field])) target[field] = {};
    Object.assign(target[field], sceneIsPlainObject(uniforms) ? uniforms : {});
  }
  function sceneFindById(list, id) {
    if (!list) return null;
    if (typeof list.get === "function") {
      const direct = list.get(id) || (typeof sceneObjectKey === "function" ? list.get(sceneObjectKey(id)) : null);
      if (direct) return direct;
      for (const v of list.values()) { if (v && (v.id === id || v.name === id || v.key === id)) return v; }
      return null;
    }
    if (Array.isArray(list)) { for (const v of list) { if (v && (v.id === id || v.name === id || v.key === id)) return v; } return null; }
    if (typeof list === "object") { for (const k of Object.keys(list)) { const v = list[k]; if (v && typeof v === "object" && (v.id === id || v.name === id || v.key === id || k === id)) return v; } }
    return null;
  }
  function sceneAttachmentList(model) {
    if (!model || typeof model !== "object") return [];
    const raw = model._attachments || model.attachments;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (typeof raw.values === "function") return Array.from(raw.values());
    if (typeof raw === "object") return Object.keys(raw).map((k) => { const v = raw[k]; if (v && typeof v === "object" && !v.name && !v.id) v.name = k; return v; });
    return [];
  }
  function applyScenePatchUniformsCommand(state, data) {
    if (!state) return;
    state.uniformPatches = Math.max(0, Math.floor(sceneNumber(state.uniformPatches, 0)));
    state.uniformPatchMisses = Math.max(0, Math.floor(sceneNumber(state.uniformPatchMisses, 0)));
    const payload = sceneIsPlainObject(data) ? data : {};
    const patches = Array.isArray(data) ? data : (Array.isArray(payload.patches) ? payload.patches : []);
    for (const patch of patches) {
      if (!sceneIsPlainObject(patch)) { state.uniformPatchMisses += 1; continue; }
      const uniforms = sceneIsPlainObject(patch.uniforms) ? patch.uniforms : {};
      const target = String(patch.target || "");
      let matched = 0;
      if (target === "object") {
        const obj = state.objects && typeof state.objects.get === "function" ? (state.objects.get(sceneObjectKey(patch.id)) || sceneFindById(state.objects, patch.id)) : sceneFindById(state.objects, patch.id);
        if (obj) { sceneMergeUniforms(obj, uniforms); if (obj.material && sceneIsPlainObject(obj.material)) sceneMergeUniforms(obj.material, uniforms); matched += 1; }
      } else if (target === "material") {
        const mats = state.materials;
        let mat = null;
        if (Array.isArray(mats)) mat = mats.find((m) => m && (m.id === patch.id || m.name === patch.id)) || null;
        else mat = sceneFindById(mats, patch.id);
        if (mat) { sceneMergeUniforms(mat, uniforms); matched += 1; }
      } else if (target === "model") {
        let model = sceneFindById(state.models, patch.id) || sceneFindById(state._modelSkins, patch.id);
        if (!model && state.models && typeof state.models.get === "function") model = state.models.get(patch.id);
        if (model) {
          const attachmentName = typeof patch.attachment === "string" ? patch.attachment : "";
          if (attachmentName) {
            const atts = sceneAttachmentList(model);
            const att = atts.find((a) => a && (a.id === attachmentName || a.name === attachmentName || a.key === attachmentName)) || null;
            if (att) {
              let hit = false;
              if (att._attachmentMaterial && typeof att._attachmentMaterial === "object") { sceneMergeUniforms(att._attachmentMaterial, uniforms); hit = true; }
              if (att.materialOverride && typeof att.materialOverride === "object") { sceneMergeUniforms(att.materialOverride, uniforms); hit = true; }
              if (!hit) { sceneMergeUniforms(att, uniforms); hit = true; }
              if (hit) matched += 1;
            }
          } else {
            if (model.materialOverride && typeof model.materialOverride === "object") sceneMergeUniforms(model.materialOverride, uniforms);
            sceneMergeUniforms(model, uniforms);
            matched += 1;
          }
        }
      } else if (target === "instancedMesh" || target === "instancedGLB" || target === "points" || target === "computeParticles") {
        const listName = target === "instancedMesh" ? "instancedMeshes" : target === "instancedGLB" ? "instancedGLBMeshes" : target === "points" ? "points" : "computeParticles";
        const entry = sceneFindById(state[listName], patch.id);
        if (entry) {
          if (target === "computeParticles") { sceneMergeIntoUniformField(entry, "renderUniforms", uniforms); sceneMergeUniforms(entry, uniforms); }
          else { sceneMergeUniforms(entry, uniforms); if (entry.material && typeof entry.material === "object") sceneMergeUniforms(entry.material, uniforms); if (entry.materialOverride && typeof entry.materialOverride === "object") sceneMergeUniforms(entry.materialOverride, uniforms); }
          matched += 1;
        }
      } else if (target === "post") {
        const seen = new Set();
        for (const list of [state.postEffects, state._adaptiveSourcePostEffects, state._deferredPostEffects]) {
          if (!Array.isArray(list)) continue;
          for (const effect of list) {
            if (!effect || seen.has(effect)) continue;
            seen.add(effect);
            if (effect.kind === "customPost" && effect.name === patch.id) { sceneMergeIntoUniformField(effect, "uniforms", uniforms); matched += 1; }
          }
        }
      } else {
        matched = 0;
      }
      if (matched > 0) state.uniformPatches += matched; else state.uniformPatchMisses += 1;
    }
  }

  function applySceneCreateCommand(state, objectID, payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.kind === "camera") {
      state.camera = normalizeSceneCamera(payload.props || {}, state.camera);
      return;
    }
    if (payload.kind === "light") {
      const light = sceneLightFromPayload(objectID, payload, state.lights.get(sceneObjectKey(objectID)));
      if (light) {
        state.lights.set(sceneObjectKey(objectID), light);
      }
      return;
    }
    if (payload.kind === "particles") {
      return;
    }
    if (payload.kind === "splat") {
      if (typeof window !== "undefined" && !window.__gosx_scene3d_splat_api && typeof ensureSceneGatedFeatureLoaded === "function") {
        ensureSceneGatedFeatureLoaded("splat", "gosxScene3dSplatUrl", "", true).catch(function() {});
      }
      return window.__gosx_scene3d_splat_api?.create?.(state, objectID, payload);
    }
    if (payload.kind === "label") {
      const label = sceneLabelFromPayload(objectID, payload, state.labels.get(sceneObjectKey(objectID)));
      if (label) {
        state.labels.set(sceneObjectKey(objectID), label);
      }
      return;
    }
    if (payload.kind === "sprite") {
      const sprite = sceneSpriteFromPayload(objectID, payload, state.sprites.get(sceneObjectKey(objectID)));
      if (sprite) {
        state.sprites.set(sceneObjectKey(objectID), sprite);
      }
      return;
    }
    if (payload.kind === "ribbon") {
      const key = sceneObjectKey(objectID);
      const props = payload.props && typeof payload.props === "object" ? Object.assign({ id: key }, payload.props) : { id: key };
      state.ribbons.set(key, normalizeSceneRibbon(props, 0, state.ribbons.get(key)));
      if (typeof window !== "undefined" && !window.__gosx_scene3d_ribbon_api && typeof ensureSceneGatedFeatureLoaded === "function") {
        ensureSceneGatedFeatureLoaded("ribbon", "gosxScene3dRibbonUrl", "", true).catch(function() {});
      }
      return;
    }
    if (payload.kind === "html") {
      const entry = sceneHTMLFromPayload(objectID, payload, state.html.get(sceneObjectKey(objectID)));
      if (entry) {
        state.html.set(sceneObjectKey(objectID), entry);
      }
      return;
    }
    const key = sceneObjectKey(objectID);
    const next = sceneObjectFromPayload(objectID, payload, state.objects.get(key));
    if (next) {
      state.objects.set(key, next);
    }
  }

  // sceneGizmoTargetAnchor resolves the world-space anchor point (and, when
  // meaningful, rotation) that 20-scene-mount.js's syncMountedSceneGizmoHelpers
  // repositions the TransformControls gizmo helper group onto for a given
  // selected object. Most declaratively-authored objects carry their
  // transform in x/y/z/rotationX../rotationZ, which is directly the anchor.
  // Some callers (e.g. kiln's mesh objects — see editor_viewport.go's
  // sceneMeshNodes, which lowers BufferGeometry with world-baked vertex
  // positions) instead ship world-baked vertex data (object.vertices.positions)
  // with x/y/z left at 0 — reading x/y/z there would always anchor the gizmo
  // at the origin regardless of the object's real position. Detect that case
  // and fall back to the vertex bounding-box center instead.
  function sceneGizmoTargetAnchor(obj) {
    const vertices = obj && obj.vertices;
    const positions = vertices && vertices.positions;
    if (positions && positions.length >= 3) {
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i + 2 < positions.length; i += 3) {
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      // World-baked vertex data already has any rotation applied, so there's
      // no separate rotation left to extract — identity is the honest answer
      // here (matches the object's own rotationX/Y/Z, which callers baking
      // vertices this way leave at 0 for the same reason).
      return {
        x: (minX + maxX) / 2,
        y: (minY + maxY) / 2,
        z: (minZ + maxZ) / 2,
        rotationX: 0,
        rotationY: 0,
        rotationZ: 0,
      };
    }
    return {
      x: sceneNumber(obj && obj.x, 0),
      y: sceneNumber(obj && obj.y, 0),
      z: sceneNumber(obj && obj.z, 0),
      rotationX: sceneNumber(obj && obj.rotationX, 0),
      rotationY: sceneNumber(obj && obj.rotationY, 0),
      rotationZ: sceneNumber(obj && obj.rotationZ, 0),
    };
  }

  // Color-only patches skip full normalization only when patch-time guards pass.
  function sceneColorOnlyPatchColor(patch) {
    if (!patch || typeof patch.color !== "string") return null;
    if (!sceneIsPlainObject(patch)) return null;
    const keys = Object.keys(patch);
    if (keys.length !== 1 || keys[0] !== "color") return null;
    const color = patch.color;
    return typeof color === "string" && color.length > 0 ? color : null;
  }

  function sceneColorOnlyPatchEligible(current) {
    // Eligible only for provenance-registered explicit-vertex meshes, which normalize to kind "cube".
    const vertices = current && current.vertices;
    return sceneColorPatchProvenance.has(current) &&
      current.kind === "cube" && current.static === true &&
      current._matRev === undefined && current._rigidMaterialProfileStable !== true &&
      current.material === "" &&
      typeof current.id === "string" && current.id !== "" &&
      typeof current.color === "string" && current.color !== "" &&
      typeof current.materialKind === "string" && current.materialKind !== "" &&
      !current.skin && !current.src && !current.model && !current.animation &&
      !current.instances && !current.texture &&
      (!current.parentMatrix || Object.isFrozen(current.parentMatrix)) &&
      (!current.points || current.points.length === 0) &&
      (!current.lineSegments || current.lineSegments.length === 0) &&
      !current.textureDescriptors && !current.specularAA &&
      !current.customVertex && !current.customFragment &&
      !current.shaderLayout && !current.shaderSourceFiles &&
      !current.specularFragmentGLSL && !current.specularFragmentWGSL &&
      !current.customVertexWGSL && !current.customFragmentWGSL &&
      !current.shader && !current.shaderBackend && !current.uniforms && !current.customUniforms &&
      !current._crowdSkin && !current._crowdMotion && !current._gltf && !current._imported &&
      Array.isArray(current.specularColor) && Array.isArray(current.attenuationColor) &&
      typeof current.x === "number" && Number.isFinite(current.x) &&
      typeof current.y === "number" && Number.isFinite(current.y) &&
      typeof current.z === "number" && Number.isFinite(current.z) &&
      !current.spinX && !current.spinY && !current.spinZ &&
      !current.shiftX && !current.shiftY && !current.shiftZ && !current.driftSpeed &&
      !!vertices && vertices.immutable === true &&
      !!vertices.positions && vertices.positions.length >= 3 && vertices.positions.length % 3 === 0;
  }

  function applySceneObjectPatch(state, objectID, patch) {
    const key = sceneObjectKey(objectID);
    const current = state.objects.get(key);
    if (current) {
      const colorOnly = sceneColorOnlyPatchColor(patch);
      const colorFastPath = colorOnly !== null && sceneColorOnlyPatchEligible(current);
      const next = colorFastPath
        ? {
            ...current,
            ...sceneNormalizeLifecycle(current, current),
            color: colorOnly,
            points: [],
            lineSegments: [],
            specularColor: current.specularColor.slice(),
            attenuationColor: current.attenuationColor.slice(),
          }
        : sceneObjectFromPayload(objectID, {
            geometry: current.kind,
            props: patch || {},
          }, current);
      if (colorFastPath) sceneColorPatchProvenance.add(next);
      if (next.vertices === current.vertices) {
        // Normalization produces a new record even for a label/turn change.
        // Carry geometry-only caches forward; their own revision/matrix
        // checks still invalidate changed poses, topology and source buffers.
        for (const cache of [_sceneObjectModelMatrixCache, _sceneObjectMeshBakeLinearStateCache, _sceneWorldBakedGeometryCache]) {
          const record = cache.get(current);
          if (record) cache.set(next, record);
        }
      }
      if (next) {
        // The material profile cache validates itself against the object's
        // current inputs on every use, so the replacement can keep it. Without
        // this each patched object rebuilt its profile and key every frame.
        const profile = sceneObjectMaterialProfiles.get(current);
        if (profile !== undefined && !sceneObjectMaterialProfiles.has(next)) sceneObjectMaterialProfiles.set(next, profile);
        // A direct object/material command replaces an imported wrapper with
        // a public mutable record. Never carry the internal rigid snapshot
        // trust marker across that supported update route.
        next._rigidMaterialProfileStable = false;
        state.objects.set(key, next);
      }
      return;
    }
    const currentLabel = state.labels.get(key);
    if (currentLabel) {
      const nextLabel = sceneLabelFromPayload(objectID, {
        props: Object.assign({}, currentLabel, patch || {}),
      }, currentLabel);
      if (nextLabel) {
        state.labels.set(key, nextLabel);
      }
      return;
    }
    const currentSprite = state.sprites.get(key);
    if (currentSprite) {
      const nextSprite = sceneSpriteFromPayload(objectID, {
        props: Object.assign({}, currentSprite, patch || {}),
      }, currentSprite);
      if (nextSprite) {
        state.sprites.set(key, nextSprite);
      }
      return;
    }
    const currentHTML = state.html.get(key);
    if (currentHTML) {
      const nextHTML = sceneHTMLFromPayload(objectID, {
        props: Object.assign({}, currentHTML, patch || {}),
      }, currentHTML);
      if (nextHTML) {
        state.html.set(key, nextHTML);
      }
    }
  }

  function sceneObjectKey(objectID) {
    return String(objectID);
  }

  function sceneObjectFromPayload(objectID, payload, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const props = payload && payload.props && typeof payload.props === "object" ? payload.props : {};
    const geometry = payload && typeof payload.geometry === "string" && payload.geometry ? payload.geometry : current.kind;
    const merged = Object.assign({}, current, props);
    // The fallback already owns normalized streams. Passing those back as
    // authored input creates another snapshot (and another GPU buffer set) on
    // every transform/state patch. Geometry changes still normalize explicitly.
    if (!Object.prototype.hasOwnProperty.call(props, "vertices")) delete merged.vertices;
    merged.id = current.id || merged.id || ("scene-object-" + objectID);
    merged.kind = normalizeSceneKind(merged.kind || geometry);
    // Route provenance: a route value authored in the incoming props must
    // not inherit a stale derived marker merged in from the current object
    // (otherwise an explicit route equal to the derived text stays wrongly
    // marked as computed). Props that already carry their own derived
    // metadata keep it; unaffected fields retain the current markers so
    // defaults keep re-evaluating through the normal fallback.
    const passSource = sceneRoutedValueSource(props, "renderPass", "material");
    if (passSource && passSource._renderPassDerived !== true) {
      merged._renderPassDerived = false;
    }
    const blendSource = sceneRoutedValueSource(props, "blendMode", "blendAlias");
    if (blendSource && blendSource._blendModeDerived !== true) {
      merged._blendModeDerived = false;
    }
    return normalizeSceneObject(merged, objectID, current);
  }

  function sceneLabelFromPayload(objectID, payload, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const props = payload && payload.props && typeof payload.props === "object" ? payload.props : {};
    const merged = Object.assign({}, current, props);
    merged.id = current.id || merged.id || ("scene-label-" + objectID);
    const label = normalizeSceneLabel(merged, objectID, current);
    if (!label.text.trim()) {
      return null;
    }
    return label;
  }

  function sceneSpriteFromPayload(objectID, payload, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const props = payload && payload.props && typeof payload.props === "object" ? payload.props : {};
    const merged = Object.assign({}, current, props);
    merged.id = current.id || merged.id || ("scene-sprite-" + objectID);
    const sprite = normalizeSceneSprite(merged, objectID, current);
    if (!sprite.src) {
      return null;
    }
    return sprite;
  }

  function sceneHTMLFromPayload(objectID, payload, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const props = payload && payload.props && typeof payload.props === "object" ? payload.props : {};
    const merged = Object.assign({}, current, props);
    merged.id = current.id || merged.id || ("scene-html-" + objectID);
    const entry = normalizeSceneHTML(merged, objectID, current);
    if (!entry.html.trim()) {
      return null;
    }
    return entry;
  }

  function applySceneLightPatch(state, objectID, patch) {
    const key = sceneObjectKey(objectID);
    const current = state.lights.get(key);
    if (!current) {
      return;
    }
    const next = normalizeSceneLight(Object.assign({}, current, patch || {}), objectID, current);
    if (next) {
      state.lights.set(key, next);
    }
  }

  function sceneLightFromPayload(objectID, payload, fallback) {
    const current = fallback && typeof fallback === "object" ? fallback : {};
    const props = payload && payload.props && typeof payload.props === "object" ? payload.props : {};
    const merged = Object.assign({}, current, props);
    merged.id = current.id || merged.id || ("scene-light-" + objectID);
    return normalizeSceneLight(merged, objectID, current);
  }

  // sceneRenderCamera normalizes a raw camera (partial, may be missing
  // fields) into a full PBR camera struct. Hot callers that want to avoid
  // the per-call allocation can pass an `out` scratch they own — the
  // function writes into it and returns it. Callers that don't care (or
  // need a fresh result for lifetime reasons) omit the second argument
  // and get a newly allocated object.
  //
  // The PBR render path (createScenePBRRenderer.render) uses the out-param
  // form with a renderer-scoped _frameCam scratch so each frame reuses
  // the same object in place — confirmed safe because no code path
  // between render() entry and the drawPBRObjectList/drawInstancedMeshes
  // reads calls sceneRenderCamera with a DIFFERENT camera object that
  // would clobber the scratch.
  function sceneRenderCamera(camera, out) {
    const target = out || {
      kind: "perspective",
      x: 0, y: 0, z: 0,
      rotationX: 0, rotationY: 0, rotationZ: 0,
      fov: 0,
      left: 0, right: 0, top: 0, bottom: 0, zoom: 1,
      near: 0, far: 0,
    };
    target.kind = normalizeSceneCameraKind(camera && camera.kind, "perspective");
    target.x = sceneNumber(camera && camera.x, 0);
    target.y = sceneNumber(camera && camera.y, 0);
    target.z = sceneNumber(camera && camera.z, 6);
    target.rotationX = sceneNumber(camera && camera.rotationX, 0);
    target.rotationY = sceneNumber(camera && camera.rotationY, 0);
    target.rotationZ = sceneNumber(camera && camera.rotationZ, 0);
    target.fov = sceneNumber(camera && camera.fov, 75);
    target.left = sceneNumber(camera && camera.left, 0);
    target.right = sceneNumber(camera && camera.right, 0);
    target.top = sceneNumber(camera && camera.top, 0);
    target.bottom = sceneNumber(camera && camera.bottom, 0);
    target.zoom = Math.max(0.0001, sceneNumber(camera && camera.zoom, 1));
    target.near = sceneNumber(camera && camera.near, 0.05);
    target.far = sceneNumber(camera && camera.far, 128);
    return target;
  }

  function sceneOrthographicBounds(camera, width, height) {
    const cam = sceneRenderCamera(camera);
    const aspect = Math.max(0.0001, sceneNumber(width, 1) / Math.max(1, sceneNumber(height, 1)));
    let left = sceneNumber(cam.left, 0);
    let right = sceneNumber(cam.right, 0);
    let top = sceneNumber(cam.top, 0);
    let bottom = sceneNumber(cam.bottom, 0);
    if (Math.abs(right - left) <= 0.000001 || Math.abs(top - bottom) <= 0.000001) {
      const halfHeight = 3;
      const halfWidth = halfHeight * aspect;
      left = -halfWidth;
      right = halfWidth;
      top = halfHeight;
      bottom = -halfHeight;
    }
    const zoom = Math.max(0.0001, sceneNumber(cam.zoom, 1));
    const centerX = (left + right) * 0.5;
    const centerY = (top + bottom) * 0.5;
    const halfWidth = Math.max(0.000001, Math.abs(right - left) * 0.5 / zoom);
    const halfHeight = Math.max(0.000001, Math.abs(top - bottom) * 0.5 / zoom);
    return {
      left: centerX - halfWidth,
      right: centerX + halfWidth,
      top: centerY + halfHeight,
      bottom: centerY - halfHeight,
    };
  }

  function sceneCameraEquivalent(left, right) {
    const a = sceneRenderCamera(left);
    const b = sceneRenderCamera(right);
    return a.kind === b.kind &&
      Math.abs(a.x - b.x) <= 0.0001 &&
      Math.abs(a.y - b.y) <= 0.0001 &&
      Math.abs(a.z - b.z) <= 0.0001 &&
      Math.abs(a.rotationX - b.rotationX) <= 0.0001 &&
      Math.abs(a.rotationY - b.rotationY) <= 0.0001 &&
      Math.abs(a.rotationZ - b.rotationZ) <= 0.0001 &&
      Math.abs(a.fov - b.fov) <= 0.0001 &&
      Math.abs(a.left - b.left) <= 0.0001 &&
      Math.abs(a.right - b.right) <= 0.0001 &&
      Math.abs(a.top - b.top) <= 0.0001 &&
      Math.abs(a.bottom - b.bottom) <= 0.0001 &&
      Math.abs(a.zoom - b.zoom) <= 0.0001 &&
      Math.abs(a.near - b.near) <= 0.0001 &&
      Math.abs(a.far - b.far) <= 0.0001;
  }



  // Dedicated camera scratch for sceneBoundsDepthMetrics. Separate from
  // _sceneProjectCameraScratch in 11-scene-math.js so back-to-back calls
  // from the bundle builder (projection + bounds) don't clobber each
  // other even though both are single-threaded.
  const _sceneBoundsDepthCameraScratch = {
    kind: "perspective",
    x: 0, y: 0, z: 0,
    rotationX: 0, rotationY: 0, rotationZ: 0,
    left: 0, right: 0, top: 0, bottom: 0, zoom: 1,
    fov: 0, near: 0, far: 0,
  };

  // sceneBoundsDepthMetrics inlines the 8-corner depth computation. It uses
  // the same camera eye convention as scenePBRViewMatrix: camera.z is a world
  // eye coordinate, and forward depth is -viewZ after inverse rotation.
  //
  // The inverse rotation math matches sceneInverseRotatePoint's rotation
  // order. The final sign matches the renderer's positive forward depth.
  const sceneDepthCameraCache = new WeakMap();
  const SCENE_ZERO_BOUNDS = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
  const _sceneBoundsDepthScratch = { near: 0, far: 0, center: 0 };

  function sceneBoundsDepthMetrics(bounds, camera, cacheOwner, out) {
    if (!bounds) {
      const depth = sceneWorldPointDepth(0, camera);
      if (out) { out.near = out.far = out.center = depth; return out; }
      return { near: depth, far: depth, center: depth };
    }
    // The support function of an AABB gives exact near/far depth without
    // transforming eight corners. Cache the view's depth row once per camera
    // pose; never use a sum of coordinates as a cache identity.
    const owner = camera && typeof camera === "object" ? camera : null;
    let view = owner && sceneDepthCameraCache.get(owner);
    if (view && (owner.x !== view.ix || owner.y !== view.iy || owner.z !== view.iz || owner.rotationX !== view.irx || owner.rotationY !== view.iry || owner.rotationZ !== view.irz)) view = null;
    if (!view) {
      const cam = sceneRenderCamera(camera, _sceneBoundsDepthCameraScratch);
      const sx = Math.sin(-cam.rotationX), cx = Math.cos(-cam.rotationX);
      const sy = Math.sin(-cam.rotationY), cy = Math.cos(-cam.rotationY);
      const sz = Math.sin(-cam.rotationZ), cz = Math.cos(-cam.rotationZ);
      view = { x: cam.x, y: cam.y, z: cam.z,
        a: sx*sz-cx*sy*cz, b: sx*cz+cx*sy*sz, c: cx*cy,
        ix: owner ? owner.x : undefined, iy: owner ? owner.y : undefined, iz: owner ? owner.z : undefined,
        irx: owner ? owner.rotationX : undefined, iry: owner ? owner.rotationY : undefined, irz: owner ? owner.rotationZ : undefined };
      if (owner) sceneDepthCameraCache.set(owner, view);
    }
    const x = (bounds.minX + bounds.maxX) * .5, y = (bounds.minY + bounds.maxY) * .5, z = (bounds.minZ + bounds.maxZ) * .5;
    const center = -(view.a*(x-view.x) + view.b*(y-view.y) + view.c*(z-view.z));
    const radius = Math.abs(view.a)*(bounds.maxX-bounds.minX)*.5 + Math.abs(view.b)*(bounds.maxY-bounds.minY)*.5 + Math.abs(view.c)*(bounds.maxZ-bounds.minZ)*.5;
    if (out) { out.near = center - radius; out.far = center + radius; out.center = center; return out; }
    return { near: center-radius, far: center+radius, center };
  }

  function sceneBoundsViewCulled(bounds, camera, cacheOwner) {
    if (!bounds) {
      return false;
    }
    const depth = sceneBoundsDepthMetrics(bounds, camera, cacheOwner, _sceneBoundsDepthScratch);
    const near = sceneNumber(camera && camera.near, 0.05);
    const far = sceneNumber(camera && camera.far, 128);
    return depth.far <= near || depth.near >= far;
  }

  function sceneLODDistance(object, camera) {
    const dx = sceneNumber(object && object.x, 0) - sceneNumber(camera && camera.x, 0);
    const dy = sceneNumber(object && object.y, 0) - sceneNumber(camera && camera.y, 0);
    const dz = sceneNumber(object && object.z, 0) - sceneNumber(camera && camera.z, 0);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  function sceneLODLevelActive(entries, distance) {
    let best = null;
    let bestMin = -1;
    for (const entry of entries) {
      const minDistance = Math.max(0, sceneNumber(entry && entry.lodMinDistance, 0));
      const maxDistance = Math.max(0, sceneNumber(entry && entry.lodMaxDistance, 0));
      if (distance + 0.0001 < minDistance) {
        continue;
      }
      if (maxDistance > 0 && distance >= maxDistance) {
        continue;
      }
      if (minDistance >= bestMin) {
        best = entry;
        bestMin = minDistance;
      }
    }
    return best;
  }

  function sceneSelectLODObjects(objects, camera) {
    const source = Array.isArray(objects) ? objects : [];
    if (!source.length) {
      return source;
    }
    const plain = [];
    const groups = new Map();
    for (const object of source) {
      const group = object && typeof object.lodGroup === "string" ? object.lodGroup.trim() : "";
      if (!group) {
        plain.push(object);
        continue;
      }
      let levels = groups.get(group);
      if (!levels) {
        levels = new Map();
        groups.set(group, levels);
      }
      const level = Math.max(0, Math.floor(sceneNumber(object && object.lodLevel, 0)));
      let entries = levels.get(level);
      if (!entries) {
        entries = [];
        levels.set(level, entries);
      }
      entries.push(object);
    }
    if (!groups.size) {
      return source;
    }
    const selected = plain.slice();
    for (const levels of groups.values()) {
      const candidates = [];
      for (const entries of levels.values()) {
        if (entries.length) {
          candidates.push(entries[0]);
        }
      }
      const distance = sceneLODDistance(candidates[0], camera);
      const active = sceneLODLevelActive(candidates, distance) || candidates[0];
      const activeLevel = Math.max(0, Math.floor(sceneNumber(active && active.lodLevel, 0)));
      const activeEntries = levels.get(activeLevel);
      if (activeEntries && activeEntries.length) {
        selected.push.apply(selected, activeEntries);
      }
    }
    return selected;
  }

  function sceneCreateFloat32Builder(slot) {
    // World-baked attributes can be large. Write them directly into typed
    // bundle-owned storage instead of staging boxed numbers in JS arrays.
    // A retention slot (sceneRetentionSlot) lends the scratch storage that the
    // last build did not hand out, so an unchanged frame allocates nothing.
    return { buffer: slot && slot.scratch ? slot.scratch : null, length: 0, slot: slot || null };
  }

  // ---- Bundle array retention ---------------------------------------------
  //
  // A mount passes one retention object to every createSceneRenderBundle call.
  // When a frame produces the same values as the last one for a typed array,
  // the bundle gets last frame's array again: the build allocates nothing for
  // it, and a renderer that caches GPU uploads by array identity (the WebGL
  // staticMeshArrayVBOs WeakMap, for one) skips the upload. An array that a
  // bundle received is never written again, so identity still means content:
  // a frame with other values gets a new array, as before retention.
  function sceneRetentionSlot(retention, key) {
    if (!retention) return null;
    let slot = retention[key];
    if (!slot) {
      slot = { handed: null, scratch: null };
      retention[key] = slot;
    }
    return slot;
  }

  function sceneTypedPrefixEqual(a, b, length) {
    for (let i = 0; i < length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // sceneRetainTypedArray converts the JS array values to Ctor, reusing last
  // frame's array when the converted values are the same.
  function sceneRetainTypedArray(retention, key, values, Ctor) {
    const slot = sceneRetentionSlot(retention, key);
    if (!slot || !values || typeof values.length !== "number") return new Ctor(values || []);
    const length = values.length;
    let scratch = slot.scratch;
    if (!scratch || !(scratch instanceof Ctor) || scratch.length < length) scratch = new Ctor(length);
    for (let i = 0; i < length; i += 1) scratch[i] = values[i];
    const handed = slot.handed;
    if (handed && handed instanceof Ctor && handed.length === length && sceneTypedPrefixEqual(handed, scratch, length)) {
      slot.scratch = scratch;
      return handed;
    }
    const out = scratch.length === length ? scratch : scratch.subarray(0, length);
    slot.handed = out;
    slot.scratch = null;
    return out;
  }

  function sceneReserveFloat32Builder(builder, additionalLength) {
    const additional = Math.max(0, Math.floor(sceneNumber(additionalLength, 0)));
    const required = builder.length + additional;
    const current = builder.buffer;
    if (current && current.length >= required) return;
    const currentCapacity = current ? current.length : 0;
    const nextCapacity = currentCapacity > 0
      ? Math.max(required, builder.length * 2)
      : required;
    if (nextCapacity <= 0) return;
    const next = new Float32Array(nextCapacity);
    if (current && builder.length > 0) {
      next.set(current.subarray(0, builder.length));
    }
    builder.buffer = next;
  }

  function sceneAppendFloat32Pair(builder, first, second) {
    const offset = builder.length;
    builder.buffer[offset] = first;
    builder.buffer[offset + 1] = second;
    builder.length = offset + 2;
  }

  function sceneAppendFloat32Triple(builder, first, second, third) {
    const offset = builder.length;
    builder.buffer[offset] = first;
    builder.buffer[offset + 1] = second;
    builder.buffer[offset + 2] = third;
    builder.length = offset + 3;
  }

  function sceneAppendFloat32Quad(builder, first, second, third, fourth) {
    const offset = builder.length;
    builder.buffer[offset] = first;
    builder.buffer[offset + 1] = second;
    builder.buffer[offset + 2] = third;
    builder.buffer[offset + 3] = fourth;
    builder.length = offset + 4;
  }

  function sceneAppendFloat32RepeatedQuad(builder, vertexCount, first, second, third, fourth) {
    const length = Math.max(0, Math.floor(sceneNumber(vertexCount, 0))) * 4;
    if (length <= 0) return;
    const offset = builder.length;
    const buffer = builder.buffer;
    buffer[offset] = first;
    buffer[offset + 1] = second;
    buffer[offset + 2] = third;
    buffer[offset + 3] = fourth;
    // Seed one finalized Float32 tuple, then copy its repeated pattern in
    // native buffer operations. Each bundle still owns independent storage.
    let filled = 4;
    while (filled < length) {
      const count = Math.min(filled, length - filled);
      buffer.copyWithin(offset + filled, offset, offset + count);
      filled += count;
    }
    builder.length = offset + length;
  }

  function sceneAppendFloat32Stream(builder, values) {
    builder.buffer.set(values, builder.length);
    builder.length += values.length;
  }

  function sceneFinishFloat32Builder(builder) {
    const slot = builder && builder.slot;
    if (!builder || builder.length <= 0 || !builder.buffer) {
      if (!slot) return new Float32Array(0);
      if (builder && builder.buffer) slot.scratch = builder.buffer;
      if (builder) builder.buffer = null;
      if (slot.handed && slot.handed.length === 0) return slot.handed;
      slot.handed = new Float32Array(0);
      return slot.handed;
    }
    // Transfer this build's storage to the completed bundle. Its exact-length
    // view avoids copying large attribute streams at every animation frame.
    // Detach the builder so a later reserve/append cannot mutate that bundle.
    const buffer = builder.buffer;
    const length = builder.length;
    builder.buffer = null;
    builder.length = 0;
    if (slot) {
      const handed = slot.handed;
      if (handed && handed.length === length && sceneTypedPrefixEqual(handed, buffer, length)) {
        // The same values as last frame: keep last frame's array, and this
        // storage, never handed out, becomes the next build's scratch.
        slot.scratch = buffer;
        return handed;
      }
      const out = length === buffer.length ? buffer : buffer.subarray(0, length);
      slot.handed = out;
      slot.scratch = null;
      return out;
    }
    return length === buffer.length ? buffer : buffer.subarray(0, length);
  }

  function sceneReserveWorldMeshAttributes(bundle, vertexCount) {
    const count = Math.max(0, Math.floor(sceneNumber(vertexCount, 0)));
    if (count <= 0) return;
    sceneReserveFloat32Builder(bundle.worldMeshPositions, count * 3);
    sceneReserveFloat32Builder(bundle.worldMeshColors, count * 4);
    sceneReserveFloat32Builder(bundle.worldMeshNormals, count * 3);
    sceneReserveFloat32Builder(bundle.worldMeshUVs, count * 2);
    sceneReserveFloat32Builder(bundle.worldMeshTangents, count * 4);
  }

  function sceneReserveBakedObjectAttributes(bundle, objects) {
    let count = 0;
    for (const object of objects || []) {
      const vertices = object && object.vertices;
      if (!vertices || !vertices.count || object.visible === false || object.skin) continue;
      const wire = bundle.meshWireframeFallback || object.wireframe || object.selected;
      // Immutability alone does not put an authored shader on the retained
      // GPU path. Its transformed vertices may still need a world bake.
      // Inspect descriptors without invoking a registered material factory a
      // second time; unknown registered profiles conservatively reserve.
      const registered = sceneRegisteredMaterialProfile(
        normalizeSceneMaterialKind(sceneObjectMaterialKindValue(object)));
      if (!registered &&
          sceneMeshCanRetainLocalGeometry(bundle, object, object, vertices, wire, bundle.timeSeconds)) continue;
      if (bundle.worldBakedAttributeViewsEnabled && sceneWorldBakedGeometryCacheLookup(
          object, vertices, sceneMeshGeometryRevision(object, vertices),
          sceneObjectModelMatrix(object, bundle.timeSeconds))) continue;
      const indices = vertices.indices;
      const drawnCount = indices instanceof Uint32Array && indices.length >= 3 && indices.length % 3 === 0
        ? indices.length : vertices.count;
      count += drawnCount - drawnCount % 3;
    }
    // Reserve the complete dynamic payload once. Growing each of its five
    // attributes after every sail otherwise copies the earlier sails again.
    sceneReserveWorldMeshAttributes(bundle, count);
  }

  // retention, optional, is the mount's bundle array retention object (see
  // sceneRetentionSlot); pass the same object every frame.
  function sceneStaticMeshRow(row) {
    return row && row.static === true && row.retainedGeometry && row.directVertices &&
      row.vertices?.immutable === true && !row.skin && !row.computedMorph && !row.cut &&
      !row._crowdBatch && !row._crowdSkin && !row._rigidImportedBatch && !row.crowdMotion;
  }

  // A pan or lens change can share retained mesh records when it leaves
  // their view depths intact. Track only bundles built without LOD selection
  // or projected overlays. A new content frame owns a fresh bundle.
  const scenePanBundles = new WeakSet();
  function sceneTryRetainedCamera(bundle, camera) {
    // A batch with objects out of view was split for one camera.
    if (!scenePanBundles.has(bundle) || bundle.objectBatchesCulled || bundle.ribbons?.length || bundle.deformables?.length) return false;
    const prev = bundle.camera, next = sceneRenderCamera(camera);
    if (prev.kind !== next.kind || prev.near !== next.near || prev.far !== next.far ||
        prev.rotationX !== next.rotationX || prev.rotationY !== next.rotationY || prev.rotationZ !== next.rotationZ ||
        prev.z !== next.z || ((prev.x !== next.x || prev.y !== next.y) && (prev.rotationX || prev.rotationY || prev.rotationZ))) return false;
    bundle.camera = next;
    if (!bundle.staticMeshRevision) bundle.staticMeshRevision = 1;
    return true;
  }

  function createSceneRenderBundle(width, height, background, camera, objects, labels, sprites, html, lights, environment, timeSeconds, points, instancedMeshes, computeParticles, waterSystems, postEffects, postFXMaxPixels, showDebugGrid, rendererCapabilities, hierarchyState, retention, splats) {
    const bundleBuildStartedAt = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    let hierarchy = null;
    if (hierarchyState && hierarchyState.groups && hierarchyState.groups.length) {
      hierarchy = sceneGroupMatrices(hierarchyState, timeSeconds);
      objects = sceneGroupRecords(objects, hierarchy, "matrix", Boolean(rendererCapabilities && rendererCapabilities.crowdBatches));
      points = sceneGroupRecords(points, hierarchy, "matrix");
      computeParticles = sceneGroupRecords(computeParticles, hierarchy, "matrix");
      labels = sceneGroupRecords(labels, hierarchy, "position");
      sprites = sceneGroupRecords(sprites, hierarchy, "position");
      html = sceneGroupRecords(html, hierarchy, "position");
      lights = sceneGroupRecords(lights, hierarchy, "light");
    }
    sceneBeginWorldBakedGeometryCacheBundle();
    const resolvedEnvironment = sceneResolveLightingEnvironment(environment, Array.isArray(lights) && lights.length > 0);
    const renderCamera = sceneRenderCamera(camera);
    const bundle = {
      bundleVersion: 1,
      background: background,
      timeSeconds: sceneNumber(timeSeconds, 0),
      camera: renderCamera,
      lights: Array.isArray(lights) ? lights.slice() : [],
      environment: resolvedEnvironment,
      postEffects: Array.isArray(postEffects) ? postEffects.slice() : [],
      materials: [],
      objects: [],
      surfaces: [],
      labels: [],
      sprites: [],
      html: [],
      lines: [],
      points: Array.isArray(points) ? points : [],
      instancedMeshes: [],
      computeParticles: Array.isArray(computeParticles) ? computeParticles : [],
      waterSystems: Array.isArray(waterSystems) ? waterSystems : [],
      splats: Array.isArray(splats) ? splats : [],
      computeGraphs: Array.isArray(hierarchyState && hierarchyState.computeGraphs) ? hierarchyState.computeGraphs : [],
      positions: [],
      colors: [],
      worldPositions: [],
      worldColors: [],
      // One entry per world-projected line segment, in lockstep with
      // worldPositions (which holds two vertices = 6 floats per segment).
      // The canvas 2D world renderer reads bundle.worldLineWidths[segmentIndex]
      // to honor LinesGeometry.Width. Absent values fall back to the runtime
      // default (1.8px) at the read site.
      worldLineWidths: [],
      worldLineDashes: [],
      worldLineDashSizes: [],
      worldLineGapSizes: [],
      // Parallel to worldLineWidths: per-segment render-pass index mapping
      // to the draw plan's pass buckets (0=opaque, 1=alpha, 2=additive).
      // The WebGL thick-line path honors per-pass blend/depth state by
      // emitting a separate drawElements call per non-empty pass. Legacy
      // gl.LINES path ignores this field because its per-pass separation
      // already happens in the draw plan.
      worldLinePasses: [],
      meshObjects: [],
      worldMeshPositions: sceneCreateFloat32Builder(sceneRetentionSlot(retention, "worldMeshPositions")),
      worldMeshColors: sceneCreateFloat32Builder(sceneRetentionSlot(retention, "worldMeshColors")),
      worldMeshNormals: sceneCreateFloat32Builder(sceneRetentionSlot(retention, "worldMeshNormals")),
      worldMeshUVs: sceneCreateFloat32Builder(sceneRetentionSlot(retention, "worldMeshUVs")),
      worldMeshTangents: sceneCreateFloat32Builder(sceneRetentionSlot(retention, "worldMeshTangents")),
      vertexCount: 0,
      worldVertexCount: 0,
      worldMeshVertexCount: 0,
      retainedMeshObjectCount: 0,
      retainedMeshVertexCount: 0,
      worldBakedMeshObjectCount: 0,
      worldBakedMeshVertexCount: 0,
      objectCount: 0,
      // Fail closed: callers which do not identify a retained-capable
      // renderer receive a backend-neutral, fully baked bundle.
      retainedGeometryEnabled: Boolean(rendererCapabilities && rendererCapabilities.retainedGeometry === true),
      // WebGL can draw immutable world-space snapshots directly. Other
      // backends keep the complete aggregate streams until they opt in.
      worldBakedAttributeViewsEnabled: Boolean(rendererCapabilities && rendererCapabilities.worldBakedAttributeViews === true),
      // WebGL can consume immutable imported rigid primitives as one retained
      // geometry/material record plus a transform stream. Keep this internal
      // capability opt-in: WebGPU and Canvas continue receiving the ordinary
      // per-object records until they implement the same draw contract.
      rigidImportedBatchesEnabled: Boolean(rendererCapabilities && rendererCapabilities.rigidImportedBatches === true),
      // WebGL draws a crowd batch (palette-skinned or GPU-motion agents that
      // share one primitive) from one record plus per-agent pose streams.
      // Other backends keep receiving one record per agent.
      crowdBatchesEnabled: Boolean(rendererCapabilities && rendererCapabilities.crowdBatches === true),
      // Retained renderers draw ordinary objects in instanced batches; a
      // caller that needs one record per object sets objectBatches to false.
      // window.__gosx_scene3d_object_batches = false turns batching off for a page.
      objectBatchesEnabled: (!rendererCapabilities || rendererCapabilities.objectBatches !== false) &&
        !(typeof window !== "undefined" && window.__gosx_scene3d_object_batches === false),
      // A frame with several views culls for none of them.
      // A GPU-driven scene on WebGPU culls on the GPU. Splitting its batches by
      // view here would move and upload every instance again as the camera turns.
      objectBatchViewCullingEnabled: !rendererCapabilities || rendererCapabilities.batchViewCulling !== false &&
        !(hierarchyState && hierarchyState.gpuDriven && hierarchyState.gpuDriven.hostCulls === true && rendererCapabilities.retainedGeometry === true && rendererCapabilities.worldBakedAttributeViews !== true),
      // Canvas2D's final fallback draws projected edges, not PBR triangles.
      // Preserve recognizable imported assets when no GPU backend is usable.
      meshWireframeFallback: Boolean(rendererCapabilities && rendererCapabilities.meshWireframeFallback === true),
      retainedGeometryTelemetry: {
        eligible: 0,
        retained: 0,
        fallback: 0,
      },
    };
    const normalizedPostFXMaxPixels = Math.max(0, Math.floor(sceneNumber(postFXMaxPixels, 0)));
    if (normalizedPostFXMaxPixels > 0) {
      bundle.postFXMaxPixels = normalizedPostFXMaxPixels;
    }
    // The mount passes its scene state as hierarchyState. Both renderers read
    // the cap from the bundle and fall back to 1024 pixels a side without it,
    // so a scene's Shadows.MaxPixels had no effect until it was copied here.
    if (hierarchyState && hierarchyState.shadowMaxPixels > 0) {
      bundle.shadowMaxPixels = hierarchyState.shadowMaxPixels;
    }
    if (hierarchyState && hierarchyState.shadowAtlas) {
      bundle.shadowAtlas = true;
    }
    if (hierarchyState && hierarchyState.shadowAtlasSize > 0) {
      bundle.shadowAtlasSize = hierarchyState.shadowAtlasSize;
    }
    if (hierarchyState && hierarchyState.shadowAtlasMaxPixels > 0) {
      bundle.shadowAtlasMaxPixels = hierarchyState.shadowAtlasMaxPixels;
    }
    const materialLookup = new Map();
    if (sceneBool(showDebugGrid, false)) {
      appendSceneGridToBundle(bundle, width, height);
    }
    // Crowd agents leave the per-object walk here and return as one record
    // per batch after the ordinary objects.
    const sceneObjects = bundle.crowdBatchesEnabled ? sceneCrowdBatchPartition(bundle, objects, timeSeconds, hierarchy, hierarchyState && hierarchyState.objects) : objects;
    const selectedObjects = sceneSelectLODObjects(sceneObjects, renderCamera);
    // Ordinary opaque meshes that share geometry and material leave the
    // per-object walk here and return as instanced records below.
    const objectBatches = sceneObjectBatchPartition(bundle, materialLookup, selectedObjects, hierarchyState, retention, resolvedEnvironment, timeSeconds, camera, width, height);
    const drawObjects = objectBatches ? objectBatches.rest : selectedObjects;
    // Retained-only frames never need world-space vertex arrays. Delay the
    // sizing pass until a mesh actually needs to write those attributes.
    bundle.worldMeshPositions.pendingObjects = drawObjects;
    appendSceneObjectsToBundle(bundle, materialLookup, renderCamera, width, height,
      drawObjects, bundle.lights, resolvedEnvironment, timeSeconds);
    bundle.worldMeshPositions.pendingObjects = null;
    if (bundle.crowdBatchesEnabled) {
      sceneAppendCrowdBatchRecords(bundle, materialLookup, renderCamera, width, height,
        bundle.lights, resolvedEnvironment, timeSeconds);
    }
    for (const label of labels || []) {
      appendSceneLabelToBundle(bundle, camera, width, height, label, timeSeconds);
    }
    for (const sprite of sprites || []) {
      appendSceneSpriteToBundle(bundle, camera, width, height, sprite, timeSeconds);
    }
    for (const entry of html || []) {
      appendSceneHTMLToBundle(bundle, materialLookup, camera, width, height, entry, timeSeconds);
    }
    appendSceneInstancedMeshesToBundle(bundle, materialLookup, (window.__gosx_scene3d_terrain_api?.bands(instancedMeshes, renderCamera) || instancedMeshes), objects, timeSeconds, hierarchy);
    if (objectBatches) {
      for (const entry of objectBatches.entries) bundle.instancedMeshes.push(entry);
    }
    bundle.positions = sceneRetainTypedArray(retention, "positions", bundle.positions, Float32Array);
    bundle.colors = sceneRetainTypedArray(retention, "colors", bundle.colors, Float32Array);
    bundle.vertexCount = bundle.positions.length / 2;
    bundle.worldPositions = sceneRetainTypedArray(retention, "worldPositions", bundle.worldPositions, Float32Array);
    bundle.worldColors = sceneRetainTypedArray(retention, "worldColors", bundle.worldColors, Float32Array);
    bundle.worldVertexCount = bundle.worldPositions.length / 3;
    bundle.worldLineWidths = sceneRetainTypedArray(retention, "worldLineWidths", bundle.worldLineWidths, Float32Array);
    bundle.worldLinePasses = sceneRetainTypedArray(retention, "worldLinePasses", bundle.worldLinePasses, Uint8Array);
    bundle.worldMeshPositions = sceneFinishFloat32Builder(bundle.worldMeshPositions);
    bundle.worldMeshColors = sceneFinishFloat32Builder(bundle.worldMeshColors);
    bundle.worldMeshNormals = sceneFinishFloat32Builder(bundle.worldMeshNormals);
    bundle.worldMeshUVs = sceneFinishFloat32Builder(bundle.worldMeshUVs);
    bundle.worldMeshTangents = sceneFinishFloat32Builder(bundle.worldMeshTangents);
    bundle.worldMeshVertexCount = bundle.worldMeshPositions.length / 3;
    bundle.objectCount = bundle.objects.length;
    if (bundle.retainedMeshObjectCount && bundle.retainedMeshObjectCount === objects.length &&
        bundle.meshObjects.length === drawObjects.length && !hierarchy && selectedObjects === objects &&
        !showDebugGrid && !labels?.length && !sprites?.length && !html?.length &&
        !points?.length && !instancedMeshes?.length && !computeParticles?.length &&
        !waterSystems?.length && !splats?.length && !bundle.computeGraphs.length &&
        !bundle.objects.length && !bundle.lines.length && !bundle.surfaces.length &&
        !hierarchyState?.animations?.length && !hierarchyState?._gosxMotionRuntimeBindings?.size &&
        bundle.meshObjects.every((row) => sceneStaticMeshRow(row)) && !objects.some(sceneObjectAnimated)) {
      scenePanBundles.add(bundle);
    }
    bundle.bundleBuildCPUms = Math.max(0, (
      (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()) -
      bundleBuildStartedAt
    ));
    return bundle;
  }

  // ---- Ordinary object batches -------------------------------------------
  //
  // Opaque meshes that share one geometry, material and shadow setup draw as
  // bundle.instancedMeshes records. The instance stream holds only the objects
  // in view, with no gaps. An object keeps its slot while it can, so a move
  // rewrites only its own 64 bytes. sourceObjects, sourceObjectIds and
  // sourceObjectIndices map a slot back to its object. Objects out of view go
  // in a second record: it casts their shadows, or holds only their ids.
  const sceneObjectBatchStates = new WeakMap();
  const sceneObjectBatchMaterials = new WeakMap();
  let sceneObjectBatchSequence = 0;

  // These read per-object mesh records (or ray structures built from them), so
  // a scene using one keeps a draw per object.
  const sceneObjectBatchBlockers = ["gi", "pathTracer", "gpuBVH", "vsm", "visBuffer", "swRaster", "ocean"];

  function sceneObjectBatchingAllowed(bundle, hierarchyState, environment) {
    if (!bundle.retainedGeometryEnabled || !bundle.objectBatchesEnabled || bundle.meshWireframeFallback || bundle.waterSystems.length) return false;
    if (hierarchyState && hierarchyState.deformables && hierarchyState.deformables.length) return false;
    return !sceneObjectBatchBlockers.some(function(key) {
      const setting = environment && environment[key];
      return Boolean(setting) && setting.enabled !== false;
    });
  }

  // Motion bindings write onto the mesh record with the bound id.
  function sceneObjectBatchBoundIDs(hierarchyState) {
    const ids = new Set();
    const layers = hierarchyState && hierarchyState._gosxMotionRuntimeBindings;
    if (layers && layers.values) {
      for (const layer of layers.values()) {
        for (const item of layer.values()) {
          if (item.binding && item.binding.target === "sceneNode") ids.add(item.binding.node);
        }
      }
    }
    return ids;
  }

  function sceneObjectBatchMaterial(material) {
    let held = sceneObjectBatchMaterials.get(material);
    if (held === undefined) {
      const usesVar = Object.values(material).some(function(value) {
        return typeof value === "string" && value.indexOf("var(") >= 0;
      });
      held = !usesVar && !material.wireframe && !sceneMaterialUsesAuthoredMeshShader(material) &&
        String(material.shaderBackend || "").toLowerCase() !== "selena" &&
        !(sceneNumber(material.transmission, 0) > 0) &&
        sceneWorldObjectRenderPass({}, material) === "opaque";
      sceneObjectBatchMaterials.set(material, held);
    }
    return held;
  }

  function sceneObjectBatchCandidate(bundle, object, boundIDs, timeSeconds) {
    const vertices = object && object.vertices;
    if (!sceneObjectHasTriangleMesh(object) || typeof object.id !== "string" || !object.id || boundIDs.has(object.id)) return null;
    if (object.visible === false || object.viewCulled || object.selected || object.interactive || object._modelHidden ||
        object.skin || object._crowdSkin || object.computedMorph || object._morphAnim || object._nodeAnimLive ||
        object.cutaway || object.overlay || object.staticShadow || object.wind || object.outlineWidth > 0 ||
        object.depthWrite === false ||
        // Repeated imported parts belong to the rigid batch path and its capability.
        (object.parentMatrix && (bundle.rigidImportedBatchesEnabled || object._rigidSharedAppearance)) ||
        vertices.colors || vertices.uvs1 || vertices.joints || vertices.customAttributes) return null;
    const material = sceneObjectMaterialProfile(object);
    if (!material || !sceneObjectBatchMaterial(material) || sceneMeshObjectEffectivelyInvisible(object, material)) return null;
    // The instanced shadow pass draws whole triangles: a cut-out that casts
    // keeps its own draw, which discards the holes.
    if (object.castShadow && sceneMaterialMaskActive(material.alphaCutoff)) return null;
    if (!sceneMeshCanRetainLocalGeometry(bundle, object, material, vertices, false, timeSeconds)) return null;
    const matrix = sceneObjectModelMatrix(object, timeSeconds);
    // A mirrored object needs the opposite winding.
    if (!(sceneAffineDeterminant(matrix, 0) > 0.000001)) return null;
    return { object, material, vertices, matrix, revision: sceneMeshGeometryRevision(object, vertices) };
  }

  // Properties that make one mesh look different from another with its material.
  const sceneObjectBatchStyleProperties = ["--mesh-color", "--mesh-roughness", "--mesh-metalness", "--mesh-opacity", "--material-opacity"];

  function sceneObjectBatchStyleValues(element) {
    const style = window.getComputedStyle(element);
    return sceneObjectBatchStyleProperties.map(function(name) {
      return String(style && style.getPropertyValue && style.getPropertyValue(name) || "").trim();
    });
  }

  // sceneObjectBatchStyled drops the candidates that a stylesheet rule targets
  // on their own, so they keep their own draw. It returns false when a rule
  // makes every mesh translucent. Answers are kept until the styles can differ.
  function sceneObjectBatchStyled(state, hierarchyState, candidates) {
    const mount = hierarchyState && hierarchyState._modelStatusMount;
    if (!mount || typeof window === "undefined" || typeof window.getComputedStyle !== "function") return true;
    const shared = sceneObjectBatchStyleValues(mount);
    if (shared[3] || shared[4]) return false;
    const sentinels = mount.__gosxScene3DSentinels;
    const animating = sceneNumber(mount.__gosxScene3DCSSAnimationUntil, 0) > Date.now();
    const base = sceneNumber(mount.__gosxScene3DCSSRevision, 0) + "|" + shared.join("|") + "|";
    const pending = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (!candidate) continue;
      const element = sentinels && sentinels.get(candidate.object.id) || null;
      const stamp = base + (element ? element.getAttribute("class") + "|" + element.getAttribute("style") : "probe");
      const held = state.styles.get(candidate.object.id);
      if (!animating && held && held.stamp === stamp) candidate.style = held;
      else pending.push({ candidate, element, stamp });
    }
    // An object that has no element yet gets a temporary one, so that the
    // first frame already answers. All are added before any is read.
    const probes = [];
    if (typeof document !== "undefined" && document.createElement) {
      const layer = mount.querySelector && mount.querySelector("[data-gosx-scene-node-layer]") || mount;
      for (const item of pending) {
        if (item.element) continue;
        item.element = document.createElement("div");
        item.element.setAttribute("data-gosx-scene-node", item.candidate.object.id);
        layer.appendChild(item.element);
        probes.push(item.element);
      }
    }
    for (const item of pending) {
      const values = item.element ? sceneObjectBatchStyleValues(item.element) : shared;
      const own = values.some(function(value, i) { return value !== shared[i]; });
      item.candidate.style = { stamp: item.stamp, own, opacity: own && (values[3] !== "" || values[4] !== "") };
      state.styles.set(item.candidate.object.id, item.candidate.style);
    }
    for (const probe of probes) if (probe.parentNode) probe.parentNode.removeChild(probe);
    // A rule that changes the opacity of one object changes the draw pass of
    // its material, so that material is not batched at all.
    const translucent = new Set();
    for (const candidate of candidates) {
      if (candidate && candidate.style && candidate.style.opacity) translucent.add(candidate.materialKey);
    }
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (candidate && (candidate.style && candidate.style.own || translucent.has(candidate.materialKey))) candidates[index] = undefined;
    }
    return true;
  }

  // The camera that will draw the frame: a motion program writes its camera
  // values onto the finished bundle (mount-controls.ts), after the split here.
  function sceneObjectBatchCamera(camera, state) {
    const layers = state && state._gosxMotionRuntimeBindings;
    if (!layers || !layers.values) return camera;
    let driven = camera;
    for (const layer of layers.values()) {
      for (const item of layer.values()) {
        if (item.binding.target !== "camera") continue;
        const parts = String(item.binding.property || "").split(".");
        const last = parts[parts.length - 1];
        const field = parts.length > 1 && parts[0] === "rotation" ? "rotation" + last.toUpperCase() : last;
        if (driven === camera) driven = Object.assign({}, camera);
        driven[field] = item.value;
      }
    }
    return driven;
  }

  function sceneObjectBatchFrustum(bundle, camera, width, height) {
    if (!bundle.objectBatchViewCullingEnabled || typeof scenePBRViewMatrix !== "function" ||
        typeof scenePBRProjectionMatrixForCamera !== "function" || typeof extractFrustumPlanesJS !== "function") return null;
    const view = scenePBRViewMatrix(camera);
    // A camera that covers a headset's views has its own aspect, not the canvas's.
    const aspect = camera && camera.aspect > 0 ? camera.aspect : Math.max(1, width) / Math.max(1, height);
    const projection = scenePBRProjectionMatrixForCamera(camera, aspect);
    const product = new Float32Array(16);
    for (let column = 0; column < 4; column += 1) {
      for (let row = 0; row < 4; row += 1) {
        let sum = 0;
        for (let k = 0; k < 4; k += 1) sum += projection[k * 4 + row] * view[column * 4 + k];
        product[column * 4 + row] = sum;
      }
    }
    return extractFrustumPlanesJS(product, true);
  }

  function sceneObjectBatchInView(planes, bounds) {
    if (!planes) return true;
    for (let i = 0; i < 6; i += 1) {
      const p = planes[i];
      if (p[0] * (p[0] > 0 ? bounds.maxX : bounds.minX) + p[1] * (p[1] > 0 ? bounds.maxY : bounds.minY) +
          p[2] * (p[2] > 0 ? bounds.maxZ : bounds.minZ) + p[3] < 0) return false;
    }
    return true;
  }

  function sceneObjectBatchPartition(bundle, materialLookup, objects, hierarchyState, retention, environment, timeSeconds, camera, width, height) {
    const owner = hierarchyState || retention || objects;
    if (!sceneObjectBatchingAllowed(bundle, hierarchyState, environment)) {
      sceneObjectBatchStates.delete(owner);
      return null;
    }
    let state = sceneObjectBatchStates.get(owner);
    if (!state) sceneObjectBatchStates.set(owner, state = { groups: new Map(), styles: new Map(), bounds: new Map(), epoch: 0 });
    state.epoch += 1;
    const boundIDs = sceneObjectBatchBoundIDs(hierarchyState);
    const active = [];
    const candidates = new Array(objects.length);
    const seen = new Set();
    // A batch shares one mesh. Only a mesh used twice, or one that already has
    // a batch, is worth the material and matrix work below.
    const uses = new Map();
    for (const object of objects) {
      if (object && object.vertices) uses.set(object.vertices, (uses.get(object.vertices) || 0) + 1);
    }
    for (let index = 0; index < objects.length; index += 1) {
      const vertices = objects[index] && objects[index].vertices;
      if (!vertices || (uses.get(vertices) < 2 && !state.groups.has(vertices))) continue;
      const candidate = sceneObjectBatchCandidate(bundle, objects[index], boundIDs, timeSeconds);
      if (!candidate) continue;
      candidate.index = index;
      candidate.materialKey = candidate.material.key || sceneMaterialProfileKey(candidate.material);
      // A repeated id takes its own slot.
      const id = candidate.object.id;
      candidate.key = seen.has(id) ? id + "\u0000" + index : id;
      seen.add(id);
      candidates[index] = candidate;
    }
    if (!sceneObjectBatchStyled(state, hierarchyState, candidates)) {
      sceneObjectBatchStates.delete(owner);
      return null;
    }
    const bounds = new Map();
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (!candidate) continue;
      const object = candidate.object;
      // World bounds, kept while the object stays put.
      const matrix = candidate.matrix;
      let held = state.bounds.get(candidate.key);
      let same = Boolean(held) && held.vertices === candidate.vertices && held.revision === candidate.revision;
      for (let i = 0; same && i < 16; i += 1) same = held.matrix[i] === matrix[i];
      if (!same) {
        held = { vertices: candidate.vertices, revision: candidate.revision, matrix: Array.from(matrix),
          bounds: sceneTransformMeshBounds(sceneMeshLocalBounds(candidate.vertices, candidate.revision), matrix) };
      }
      bounds.set(candidate.key, held);
      candidate.bounds = held.bounds;
      // What a click may take, by the rule for an object drawn alone (planes and
      // very small objects let it through). One batch holds one answer.
      // The rule lives with scene input, which a build may leave out.
      candidate.pickable = typeof sceneObjectAllowsPointerPick === "function" ?
        sceneObjectAllowsPointerPick({ kind: object.kind, pickable: object.pickable, bounds: held.bounds }) : object.pickable !== false;
      let byKey = state.groups.get(candidate.vertices);
      if (!byKey) state.groups.set(candidate.vertices, byKey = new Map());
      const key = candidate.revision + ":" + (object.castShadow ? 1 : 0) + (object.receiveShadow ? 1 : 0) +
        (object.doubleSided ? 1 : 0) + (object.planarReflection === false ? 0 : 1) + (candidate.pickable ? 1 : 0) + ":" + candidate.materialKey;
      let group = byKey.get(key);
      if (!group) {
        byKey.set(key, group = { id: "gosx-object-batch-" + (++sceneObjectBatchSequence), epoch: 0, live: false,
          members: [], inView: sceneObjectBatchStream(), outOfView: sceneObjectBatchStream() });
      }
      if (group.epoch !== state.epoch) {
        group.epoch = state.epoch;
        group.members.length = 0;
        active.push(group);
      }
      candidate.group = group;
      group.members.push(candidate);
    }
    state.bounds = bounds;
    // One object is not worth a batch, but a batch that shrinks to one stays.
    for (const [vertices, byKey] of state.groups) {
      for (const [key, group] of byKey) {
        if (group.epoch !== state.epoch) byKey.delete(key);
        else group.live = group.live || group.members.length > 1;
      }
      if (!byKey.size) state.groups.delete(vertices);
    }
    const planes = sceneObjectBatchFrustum(bundle, sceneObjectBatchCamera(camera, hierarchyState), width, height);
    const entries = [];
    for (const group of active) {
      if (group.live) sceneObjectBatchEntries(bundle, materialLookup, group, planes, entries);
    }
    if (!entries.length) return null;
    return { rest: objects.filter(function(_object, index) { return !candidates[index] || !candidates[index].group.live; }), entries };
  }

  function sceneObjectBatchStream() {
    return { slots: new Map(), keys: [], sources: [], ids: [], indices: new Uint32Array(0),
      transforms: new Float32Array(0), bounds: null, change: { baseRevision: 0, revision: 0, full: true, ranges: [] } };
  }

  // sceneObjectBatchFill gives every member a slot below members.length. A
  // member keeps its slot when it can; only changed slots are marked for upload.
  function sceneObjectBatchFill(stream, members) {
    const count = members.length;
    const taken = new Uint8Array(count);
    const arrivals = [];
    for (const member of members) {
      const slot = stream.slots.get(member.key);
      if (slot === undefined || slot >= count || taken[slot]) arrivals.push(member);
      else {
        taken[slot] = 1;
        member.slot = slot;
      }
    }
    let free = 0;
    for (const member of arrivals) {
      while (taken[free]) free += 1;
      taken[free] = 1;
      member.slot = free;
    }
    const resized = stream.transforms.length !== count * 16;
    if (resized) {
      const transforms = new Float32Array(count * 16);
      transforms.set(stream.transforms.subarray(0, Math.min(stream.transforms.length, count * 16)));
      stream.transforms = transforms;
      stream.keys.length = stream.sources.length = stream.ids.length = count;
    }
    const transforms = stream.transforms;
    const dirty = new Uint8Array(count);
    for (const member of members) {
      const slot = member.slot, matrix = member.matrix, base = slot * 16;
      stream.sources[slot] = member.object;
      stream.ids[slot] = member.object.id;
      let same = stream.keys[slot] === member.key;
      stream.keys[slot] = member.key;
      for (let i = 0; same && i < 16; i += 1) same = transforms[base + i] === Math.fround(matrix[i]);
      if (same) continue;
      for (let i = 0; i < 16; i += 1) transforms[base + i] = matrix[i];
      dirty[slot] = 1;
    }
    const ranges = [];
    let changed = resized;
    for (let slot = 0; slot < count; slot += 1) {
      if (!dirty[slot]) continue;
      changed = true;
      if (ranges.length && ranges[ranges.length - 1] === slot) ranges[ranges.length - 1] = slot + 1;
      else ranges.push(slot, slot + 1);
    }
    if (changed) {
      const revision = stream.change.revision;
      // Many separate spans cost more than one upload of the whole stream.
      const full = resized || ranges.length > 64;
      stream.change = { baseRevision: revision, revision: revision + 1, full, ranges: full ? [] : ranges };
      stream.slots = new Map();
      stream.bounds = null;
      for (const member of members) {
        stream.slots.set(member.key, member.slot);
        stream.bounds = sceneRigidImportedBatchExpandBounds(stream.bounds, member.bounds);
      }
      stream.indices = new Uint32Array(count);
    } else if (stream.change.full) {
      // WebGL2 uploads a full change again for as long as it says full.
      const revision = stream.change.revision;
      stream.change = { baseRevision: revision, revision, full: false, ranges: [] };
    }
    for (const member of members) stream.indices[member.slot] = member.index;
  }

  function sceneObjectBatchEntries(bundle, materialLookup, group, planes, entries) {
    const first = group.members[0];
    const object = first.object;
    const localBounds = sceneMeshLocalBounds(first.vertices, first.revision);
    const inView = [], outOfView = [];
    for (const member of group.members) {
      (sceneObjectBatchInView(planes, member.bounds) ? inView : outOfView).push(member);
    }
    bundle.retainedMeshObjectCount += group.members.length;
    bundle.retainedMeshVertexCount += group.members.length * Math.floor(sceneNumber(first.vertices.count, 0));
    bundle.retainedGeometryTelemetry.eligible += group.members.length;
    bundle.retainedGeometryTelemetry.retained += group.members.length;

    const shared = {
      kind: object.kind,
      vertices: first.vertices,
      materialIndex: sceneBundleMaterialIndex(bundle, materialLookup, first.material),
      materialKind: first.material.kind,
      renderPass: "opaque",
      _renderPassDerived: true,
      castShadow: Boolean(object.castShadow),
      receiveShadow: Boolean(object.receiveShadow),
      doubleSided: Boolean(object.doubleSided),
      planarReflection: object.planarReflection !== false,
      localRadius: Math.hypot(
        Math.max(Math.abs(localBounds.minX), Math.abs(localBounds.maxX)),
        Math.max(Math.abs(localBounds.minY), Math.abs(localBounds.maxY)),
        Math.max(Math.abs(localBounds.minZ), Math.abs(localBounds.maxZ))),
      _gosxObjectBatch: true,
    };
    function record(id, stream, count) {
      return Object.assign({
        id,
        count,
        instanceCount: count,
        bounds: stream.bounds,
        pickable: first.pickable,
        transforms: stream.transforms,
        _cachedTransforms: stream.transforms,
        _instanceStreamBuffer: stream.transforms,
        _instanceStreamRevision: stream.change.revision,
        _gosxTransformChange: stream.change,
        sourceObjects: stream.sources,
        sourceObjectIds: stream.ids,
        sourceObjectIndices: stream.indices,
      }, shared);
    }
    sceneObjectBatchFill(group.inView, inView);
    const visible = record(group.id, group.inView, inView.length);
    visible.viewCulled = inView.length === 0;
    // A batch that neither casts nor receives stays out of the shadow fit.
    visible.shadowCulled = inView.length === 0 || !(shared.castShadow || shared.receiveShadow);
    entries.push(visible);
    if (!outOfView.length) return;
    bundle.objectBatchesCulled = true;
    sceneObjectBatchFill(group.outOfView, outOfView);
    // The main pass skips this record, and the shadow pass does too unless its
    // members cast. It keeps their count because a mirror draws them.
    const hidden = record(group.id + "-hidden", group.outOfView, outOfView.length);
    hidden.viewCulled = true;
    hidden.shadowCulled = !shared.castShadow;
    entries.push(hidden);
  }

  // ---- Instanced mesh parent ---------------------------------------------
  //
  // An InstancedMesh with a parentNode keeps its instance transforms in that
  // node's space. The bundle entry the renderers read carries them composed
  // with the node's current world matrix (the node's parentMatrix, which a
  // vessel pose writes every frame), so WebGL2 and WebGPU draw, cull, shadow
  // and pick the batch where the node is without a message and without a
  // renderer change. The source record keeps its local transforms.
  //
  // The composed array is rebuilt on every bundle build, because the node may
  // move and the local array may change in place. It keeps its identity while
  // its contents are unchanged and takes the other of two buffers when they
  // change, and the entry's _instanceStreamRevision advances with it, so the
  // GPU-driven instancing path (which re-uploads on a new array or revision)
  // sees the move.
  const sceneInstancedParentTransforms = new WeakMap();

  function sceneInstancedMeshParentTransforms(mesh, parent, entry) {
    const local = mesh.transforms;
    const count = Math.min(
      Math.max(0, Math.floor(sceneNumber(mesh.count, 0))),
      Math.floor((local && typeof local.length === "number" ? local.length : 0) / 16));
    if (count <= 0) return null;
    const owner = mesh.resourceOwner || mesh;
    let cache = sceneInstancedParentTransforms.get(owner);
    if (!cache || cache.buffers[0].length !== count * 16) {
      cache = { buffers: [new Float32Array(count * 16), new Float32Array(count * 16)], current: -1, generation: 0 };
      sceneInstancedParentTransforms.set(owner, cache);
    }
    const next = cache.buffers[cache.current === 0 ? 1 : 0];
    const p0 = parent[0], p1 = parent[1], p2 = parent[2], p3 = parent[3];
    const p4 = parent[4], p5 = parent[5], p6 = parent[6], p7 = parent[7];
    const p8 = parent[8], p9 = parent[9], p10 = parent[10], p11 = parent[11];
    const p12 = parent[12], p13 = parent[13], p14 = parent[14], p15 = parent[15];
    for (let i = 0, base = 0; i < count; i += 1, base += 16) {
      for (let c = 0; c < 16; c += 4) {
        const a = local[base + c], b = local[base + c + 1], d = local[base + c + 2], e = local[base + c + 3];
        next[base + c] = p0 * a + p4 * b + p8 * d + p12 * e;
        next[base + c + 1] = p1 * a + p5 * b + p9 * d + p13 * e;
        next[base + c + 2] = p2 * a + p6 * b + p10 * d + p14 * e;
        next[base + c + 3] = p3 * a + p7 * b + p11 * d + p15 * e;
      }
    }
    let changed = cache.current < 0;
    if (!changed) {
      const current = cache.buffers[cache.current];
      for (let k = 0; k < next.length; k += 1) {
        if (current[k] !== next[k]) { changed = true; break; }
      }
    }
    if (changed) {
      cache.current = cache.current === 0 ? 1 : 0;
      cache.generation += 1;
    }
    entry._instanceStreamRevision = sceneNumber(mesh._instanceStreamRevision, 0) + cache.generation;
    return cache.buffers[cache.current];
  }

  function appendSceneInstancedMeshesToBundle(bundle, materialLookup, instancedMeshes, objects, timeSeconds, hierarchy) {
    const meshes = Array.isArray(instancedMeshes) ? instancedMeshes : [];
    for (let index = 0; index < meshes.length; index += 1) {
      const mesh = meshes[index];
      if (!mesh || typeof mesh !== "object") {
        continue;
      }
      const material = sceneObjectMaterialProfile(mesh);
      const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
      // Keep a fresh snapshot for this bundle. Object spread can copy the
      // normalized mesh shape directly, including the shared stream views.
      const entry = {
        ...mesh,
        materialIndex,
        materialKind: material.kind || mesh.materialKind,
        renderPass: material.renderPass || mesh.renderPass,
        _renderPassDerived: (mesh && mesh._renderPassDerived) === true,
      };
      if (typeof mesh.parentNode === "string" && mesh.parentNode !== "") {
        const retained = hierarchy && hierarchy.get(mesh.parentNode);
        const node = retained ? null : sceneCrowdBatchParentObject(objects, mesh.parentNode, mesh.id);
        const world = retained || (node ? sceneObjectModelMatrix(node, timeSeconds) : null);
        const composed = world && world.length >= 16 ? sceneInstancedMeshParentTransforms(mesh, world, entry) : null;
        if (composed) {
          entry.transforms = composed;
          // Both renderers read _cachedTransforms before transforms.
          entry._cachedTransforms = composed;
          // A transform ring writes the source, in the node's space.
          entry._gosxLocalTransforms = mesh.transforms;
          entry._gosxParentWorld = world;
        }
      }
      bundle.instancedMeshes.push(entry);
    }
  }

  let sceneRigidImportedBatchSequence = 0;
  let sceneRigidImportedBatchEpoch = 0;
  const sceneRigidImportedBatchIDs = new WeakMap();
  const sceneRigidImportedBatchDescriptors = new WeakMap();
  let sceneRetainedMeshCSSFingerprintSequence = 0;
  const sceneRetainedMeshCSSOwnerFingerprints = new WeakMap();
  const sceneRetainedMeshCSSRecordFingerprint = Symbol("gosx-retained-mesh-css-fingerprint");
  function sceneRetainedMeshCSSFingerprintEligible(record) {
    if (!record || record.retainedGeometry !== true || typeof record.id !== "string" ||
        typeof record.kind !== "string" || !Number.isFinite(record.materialIndex) ||
        typeof record.renderPass !== "string" ||
        record._renderPassDerived !== undefined && typeof record._renderPassDerived !== "boolean") return false;
    return record.material === undefined && record.color === undefined &&
      record.opacity === undefined && record.roughness === undefined &&
      record.metalness === undefined && record.ior === undefined &&
      record.alphaCutoff === undefined && record.specularIntensity === undefined &&
      record.specularColor === undefined && record.blendMode === undefined &&
      record._blendModeDerived === undefined &&
      record.ormMap === undefined && record.heightMap === undefined &&
      record.parallaxScale === undefined && record.neuralBRDF === undefined && record.diffuseTransmission === undefined &&
      (record.depthCenter === undefined || typeof record.depthCenter === "number") &&
      (record.vertexOffset === undefined || typeof record.vertexOffset === "number") &&
      (record.vertexCount === undefined || typeof record.vertexCount === "number");
  }

  function sceneStampRetainedMeshCSSInput(record, owner) {
    // Validate once when the planner consumes the record. A caller can
    // still edit CSS inputs between bundle construction and that read.
    if (!owner || typeof owner !== "object") return;
    let cached = sceneRetainedMeshCSSOwnerFingerprints.get(owner);
    if (!cached || cached.id !== record.id || cached.kind !== record.kind ||
        cached.materialIndex !== record.materialIndex || cached.renderPass !== record.renderPass ||
        cached.renderPassDerived !== record._renderPassDerived) {
      cached = { id: record.id, kind: record.kind, materialIndex: record.materialIndex,
        renderPass: record.renderPass, renderPassDerived: record._renderPassDerived,
        fingerprint: ++sceneRetainedMeshCSSFingerprintSequence };
      sceneRetainedMeshCSSOwnerFingerprints.set(owner, cached);
    }
    // Bundle records are rebuilt every frame. Keeping them as WeakMap keys
    // creates hundreds of short-lived ephemerons in dense retained scenes;
    // a private symbol stays non-enumerable to Object.keys/JSON while letting
    // the record die without separate weak-key bookkeeping.
    record[sceneRetainedMeshCSSRecordFingerprint] = cached;
  }

  function sceneRetainedMeshCSSInputFingerprint(record) {
    const cached = record && record[sceneRetainedMeshCSSRecordFingerprint];
    return cached && sceneRetainedMeshCSSFingerprintEligible(record) &&
      cached.id === record.id && cached.kind === record.kind &&
      cached.materialIndex === record.materialIndex && cached.renderPass === record.renderPass &&
      cached.renderPassDerived === record._renderPassDerived ? cached.fingerprint : 0;
  }

  function sceneRigidImportedBatchRecord(vertices, key) {
    let records = sceneRigidImportedBatchIDs.get(vertices);
    if (!records) {
      records = new Map();
      sceneRigidImportedBatchIDs.set(vertices, records);
    }
    let record = records.get(key);
    if (!record) {
      record = { id: "rigid-imported-batch-" + (++sceneRigidImportedBatchSequence), epoch: 0 };
      records.set(key, record);
    }
    record.epoch = sceneRigidImportedBatchEpoch;
    // Appearance replacement can create new immutable material keys for one
    // shared primitive. Bound the stable-ID cache while preserving ordinary
    // wave disappearance/repopulation identity for the recent working set.
    if (records.size > 32) {
      let oldestKey = null;
      let oldestEpoch = Number.POSITIVE_INFINITY;
      for (const [candidateKey, candidate] of records) {
        if (candidateKey !== key && candidate.epoch < oldestEpoch) {
          oldestKey = candidateKey;
          oldestEpoch = candidate.epoch;
        }
      }
      if (oldestKey !== null) records.delete(oldestKey);
    }
    return record;
  }

  function sceneRigidImportedBatchID(vertices, key) {
    return sceneRigidImportedBatchRecord(vertices, key).id;
  }

  function sceneRigidImportedBatchCandidate(bundle, camera, object, timeSeconds) {
    const vertices = object && object.vertices;
    if (!bundle || bundle.rigidImportedBatchesEnabled !== true || !object ||
        object._rigidMaterialProfileStable !== true || object._rigidSharedAppearance !== true ||
        object.pickable !== false ||
        object.castShadow === true || object.visible === false || object.selected === true ||
        object.skin || object._crowdSkin || !vertices) return null;
    const registered = sceneRegisteredMaterialProfile(
      normalizeSceneMaterialKind(sceneObjectMaterialKindValue(object)));
    // Registered factories may read external state on every profile request.
    // They cannot enter an immutable descriptor even when the wrapper is
    // otherwise engine-owned.
    if (registered && typeof registered.shaderDataFactory === "function") return null;
    const currentRevision = sceneMeshGeometryRevision(object, vertices);
    let descriptor = sceneRigidImportedBatchDescriptors.get(object);
    if (!descriptor || descriptor.registryVersion !== sceneMaterialProfileRegistryVersion ||
        descriptor.vertices !== vertices || descriptor.revision !== currentRevision) {
      // CSS material inputs are resolved after bundle construction. Keep them
      // on the ordinary per-object path so a variable cannot change opacity or
      // pass routing after this early opaque-cohort decision. Engine-owned
      // wrappers are immutable, so this complete audit is cached per wrapper.
      for (const key of sceneObjectMaterialInputKeys) {
        if (sceneCSSVarReference(object[key])) return null;
      }
      const sourceMaterial = sceneObjectMaterialProfile(object);
      if (sceneMeshObjectEffectivelyInvisible(object, sourceMaterial) ||
          sceneMaterialUsesAuthoredMeshShader(sourceMaterial) ||
          sceneWorldObjectRenderPass(object, sourceMaterial) !== "opaque" || sceneOverlayMode(object) ||
          (!sceneMaterialSuppressesGeneratedWireSegments(sourceMaterial) && sourceMaterial.wireframe)) return null;
      const revision = currentRevision;
      const key = [sourceMaterial.key || sceneMaterialProfileKey(sourceMaterial), revision,
        object.receiveShadow === true, object.depthWrite,
        object.doubleSided === true, object.planarReflection !== false].join(":");
      descriptor = { vertices, sourceMaterial, revision, key,
        registryVersion: sceneMaterialProfileRegistryVersion };
      sceneRigidImportedBatchDescriptors.set(object, descriptor);
    }
    const sourceMaterial = descriptor.sourceMaterial;
    const revision = descriptor.revision;
    if (!sceneMeshCanRetainLocalGeometry(bundle, object, sourceMaterial, vertices, false, timeSeconds)) return null;
    const matrix = sceneObjectModelMatrix(object, timeSeconds);
    // The matrix can be updated in place. Compare its values against an
    // owned snapshot before reusing the bounds. Cull with the current camera
    // on every visit, including when an object has stayed still.
    const last = descriptor.lastMatrix;
    let unchanged = !!last;
    if (last) {
      for (let i = 0; i < 16; i++) {
        if (matrix[i] !== last[i]) { unchanged = false; break; }
      }
    }
    if (!unchanged) {
      if (!(sceneAffineDeterminant(matrix, 0) > 0.000001)) return null;
      const bounds = sceneTransformMeshBounds(sceneMeshLocalBounds(vertices, revision), matrix);
      if (!bounds) return null;
      const snapshot = last || (descriptor.lastMatrix = new Float64Array(16));
      snapshot.set(matrix);
      descriptor.bounds = bounds;
    }
    descriptor.matrix = matrix;
    descriptor.culled = object.viewCulled === true || sceneBoundsViewCulled(descriptor.bounds, camera, object);
    return descriptor;
  }

  function sceneRigidImportedBatchExpandBounds(target, source) {
    if (!target) return Object.assign({}, source);
    if (source.minX < target.minX) target.minX = source.minX;
    if (source.minY < target.minY) target.minY = source.minY;
    if (source.minZ < target.minZ) target.minZ = source.minZ;
    if (source.maxX > target.maxX) target.maxX = source.maxX;
    if (source.maxY > target.maxY) target.maxY = source.maxY;
    if (source.maxZ > target.maxZ) target.maxZ = source.maxZ;
    return target;
  }

  // ---- Crowd batch records ------------------------------------------------
  //
  // A hydrated InstancedGLB crowd holds one render object per agent per
  // primitive. Walking those objects, building a 30-field record for each and
  // hashing each record's matrix made the cost of every frame grow with the
  // agent count. sceneCrowdBatchPartition takes the agents out of the
  // per-object walk and sorts them into groups: one batch id, one shared
  // primitive and one set of draw flags. sceneAppendCrowdBatchRecords then
  // emits ONE meshObjects record per group.
  //
  // A group outlives the bundle. For each slot it remembers the identities that
  // decide what the renderer must upload: the agent's pose record, matrix,
  // motion record and pose revision (_crowdSkin.rev). A frame that finds every
  // slot unchanged leaves group.revision alone, so the renderer keeps its
  // packed streams and the planner sees the same record. Any difference bumps
  // group.revision once; the renderer repacks a batch when its packed revision
  // differs from the record's.
  //
  // Writers that change an agent's pose rows in place must bump
  // _crowdSkin.rev. Motion writers set _crowdMotion.dirty, which the renderer
  // clears after it uploads the record. Any writer that changes, in place, a
  // field the partition reads (matrix, motion record, pose rows, tint) also
  // calls sceneCrowdBatchTouch(object); see "Partition reuse". An agent's
  // visibility, selection and draw flags change by replacing it in its table.
  //
  // Two record fields carry batch-level knowledge to the renderer.
  // crowdDirtyRanges is a flat list of [start, end) slot pairs naming the
  // agents whose motion record changed in the revision the record carries.
  // The renderer may copy only those slots, but only if it last packed
  // revision crowdDirtyBase; any other renderer, or null, means "everything
  // may have changed". crowdParentMatrix is a matrix applied once to the
  // whole batch (see the parent section below); null means no batch
  // transform.
  const sceneCrowdBatchGroups = new Map();
  const sceneCrowdBatchStaleBundles = 8;
  const sceneCrowdBatchIdentity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  let sceneCrowdBatchSequence = 0;
  let sceneCrowdBatchEpoch = 0;
  let sceneCrowdBatchActive = [];

  // ---- Partition reuse ----------------------------------------------------
  //
  // Walking every agent each bundle to learn that almost none changed cost
  // about 3 ms per frame with 40,000 agents. A bundle reuses its scene's last
  // walk when all of these hold, and then re-walks only the groups whose agents
  // changed in place:
  //   - the object list holds the same objects in the same order (one identity
  //     test per entry), except that an entry that held a non-agent may now
  //     hold a different non-agent (a patched object); the reuse then follows
  //     the new object without visiting an agent. Transforms that keep identity
  //     pass (quality groups, cached hierarchy views); a named material wraps
  //     each object that uses it anew every bundle, so a scene with one walks
  //     in full, as before;
  //   - no other walk entered the groups since (groups are shared by key);
  //   - every in-place change since went through sceneCrowdBatchTouch.
  // A touch on an agent that holds no slot (hidden, or on its own record) is
  // untracked and makes the next bundle walk in full. A group holding an agent
  // whose pose record the hierarchy derives each bundle (skin.derived) is
  // re-walked every bundle.
  const sceneCrowdBatchLast = new WeakMap();

  // sceneObjectModelMatrix returns parentMatrix itself, with no per-agent
  // arithmetic, exactly when an agent is a plain hydrated crowd member. Batch
  // only those agents: the renderer reads the same matrix.
  function sceneCrowdMatrixPlain(object, parent) {
    return parent instanceof Float32Array && parent.length === 16 &&
      parent[3] === 0 && parent[7] === 0 && parent[11] === 0 && parent[15] === 1 &&
      object.x === 0 && object.y === 0 && object.z === 0 &&
      object.rotationX === 0 && object.rotationY === 0 && object.rotationZ === 0 &&
      !object.spinX && !object.spinY && !object.spinZ &&
      !object.shiftX && !object.shiftY && !object.shiftZ &&
      sceneNumber(object.scaleX, 1) === 1 && sceneNumber(object.scaleY, 1) === 1 &&
      sceneNumber(object.scaleZ, 1) === 1;
  }

  // The batch record carries one appearance. InstancedGLB agents of a batch
  // share theirs, so this only keeps a hand-built agent that differs from its
  // batch off the shared record.
  const sceneCrowdBatchAppearanceKeys = ["material", "materialKind", "color", "texture", "opacity", "emissive",
    "roughness", "metalness", "ior", "alphaCutoff", "specularIntensity", "specularColor", "blendMode", "renderPass"];

  function sceneCrowdBatchSameAppearance(first, object) {
    for (let i = 0; i < sceneCrowdBatchAppearanceKeys.length; i += 1) {
      const a = first[sceneCrowdBatchAppearanceKeys[i]], b = object[sceneCrowdBatchAppearanceKeys[i]];
      if (a === b) continue;
      // Each agent is normalized on its own, so a color array is a fresh copy.
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      const length = a.length;
      for (let j = 0; j < length; j += 1) {
        if (j in a && a[j] !== b[j]) return false;
      }
    }
    return true;
  }

  function sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode) {
    return group.vertices === vertices && group.batchID === skin.batchID && group.mode === mode &&
      group.parentNode === (skin.parent || "") &&
      group.cast === (object.castShadow === true) && group.recv === (object.receiveShadow === true) &&
      group.plan === (object.planarReflection !== false) &&
      group.dbl === (object.doubleSided === true) && group.depthWrite === object.depthWrite;
  }

  function sceneCrowdBatchGroup(object, skin, vertices, mode) {
    const cast = object.castShadow === true, recv = object.receiveShadow === true, dbl = object.doubleSided === true, plan = object.planarReflection !== false;
    const key = skin.batchID + "|" + mode + (cast ? "c" : "-") + (recv ? "r" : "-") + (dbl ? "d" : "-") + (plan ? "p" : "-") +
      ":" + String(object.depthWrite) + "@" + (skin.parent || "");
    let list = sceneCrowdBatchGroups.get(key);
    if (!list) {
      list = [];
      sceneCrowdBatchGroups.set(key, list);
    }
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].vertices === vertices) return list[i];
    }
    const group = {
      key, id: "crowd-batch-" + (++sceneCrowdBatchSequence), alive: true,
      batchID: skin.batchID, vertices, mode, cast, recv, dbl, plan, depthWrite: object.depthWrite,
      parentNode: skin.parent || "", parentMatrix: null, parentSeen: false, time: 0,
      localBounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 },
      epoch: 0, n: 0, count: 0, revision: 0, shape: 0, changed: false, reshaped: false,
      dirty: [], dirtyEpoch: 0, dirtyFull: true,
      objects: [], skins: [], matrices: [], motions: [], revs: [],
      transforms: null, poses: null,
      // Per-agent tints (linear RGBA, 4 floats per slot) or null when no agent has one.
      // tintRefs holds each slot's skin.tint to spot a recolour; colorGen advances on a repack.
      tintRefs: [], colors: null, colorsDirty: false, colorGen: 0,
      bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 },
      record: null,
    };
    list.push(group);
    return group;
  }

  function sceneCrowdBatchRefreshBounds(group) {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const count = group.count;
    if (group.mode === 1) {
      for (let i = 0; i < count; i += 1) {
        const b = group.motions[i].bounds;
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.minZ < minZ) minZ = b.minZ;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
        if (b.maxZ > maxZ) maxZ = b.maxZ;
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const b = group.skins[i].bounds, m = group.matrices[i];
        if (!b || !m) continue;
        const x = (b.minX + b.maxX) * .5, y = (b.minY + b.maxY) * .5, z = (b.minZ + b.maxZ) * .5;
        const ex = (b.maxX - b.minX) * .5, ey = (b.maxY - b.minY) * .5, ez = (b.maxZ - b.minZ) * .5;
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
        const rx = Math.abs(m[0]) * ex + Math.abs(m[4]) * ey + Math.abs(m[8]) * ez;
        const ry = Math.abs(m[1]) * ex + Math.abs(m[5]) * ey + Math.abs(m[9]) * ez;
        const rz = Math.abs(m[2]) * ex + Math.abs(m[6]) * ey + Math.abs(m[10]) * ez;
        if (wx - rx < minX) minX = wx - rx;
        if (wy - ry < minY) minY = wy - ry;
        if (wz - rz < minZ) minZ = wz - rz;
        if (wx + rx > maxX) maxX = wx + rx;
        if (wy + ry > maxY) maxY = wy + ry;
        if (wz + rz > maxZ) maxZ = wz + rz;
      }
    }
    const out = group.localBounds;
    if (Number.isFinite(minX + minY + minZ + maxX + maxY + maxZ) && minX <= maxX && minY <= maxY && minZ <= maxZ) {
      out.minX = minX; out.minY = minY; out.minZ = minZ; out.maxX = maxX; out.maxY = maxY; out.maxZ = maxZ;
    } else {
      out.minX = out.minY = out.minZ = out.maxX = out.maxY = out.maxZ = 0;
    }
  }

  // Pose-mode batches hand the renderer ready-made transform (16 floats per
  // agent) and pose-row (3 floats per agent) streams, which it uploads as
  // they are. Motion-mode batches pack their per-agent motion records in the
  // renderer, which owns their dirty flags.
  function sceneCrowdBatchPack(group) {
    const count = group.count;
    if (!group.transforms || group.transforms.length !== count * 16) {
      group.transforms = new Float32Array(count * 16);
      group.poses = new Float32Array(count * 3);
    }
    for (let i = 0; i < count; i += 1) {
      group.transforms.set(group.matrices[i], i * 16);
      group.poses.set(group.skins[i].rows, i * 3);
    }
  }

  // Packs each agent's tint (4 floats per slot, linear RGBA) into group.colors, or
  // clears it when no agent has one. colorGen tells the renderers to upload again.
  function sceneCrowdBatchPackColors(group) {
    const count = group.n;
    let any = false;
    for (let i = 0; i < count; i += 1) {
      if (group.tintRefs[i]) { any = true; break; }
    }
    if (!any) {
      if (group.colors !== null) { group.colors = null; group.colorGen += 1; }
      return;
    }
    if (!group.colors || group.colors.length !== count * 4) group.colors = new Float32Array(count * 4);
    const out = group.colors;
    for (let i = 0; i < count; i += 1) {
      const tint = group.tintRefs[i];
      if (tint) out.set(tint, i * 4);
      else { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = out[i * 4 + 3] = 1; }
    }
    group.colorGen += 1;
  }

  // An agent that left its crowd batch still draws on the crowd shader, as a batch
  // of its own; its tint comes from its own skin record.
  function scenePrepareCrowdColors(batch) {
    const objects = batch.objects;
    let any = false;
    for (let i = 0; i < batch.count; i++) {
      const skin = objects[i]._crowdSkin;
      if (skin && skin.tint) { any = true; break; }
    }
    if (!any) { batch.colors = null; return; }
    const need = batch.count * 4;
    let colors = batch.colors;
    let changed = false;
    if (!colors || colors.length !== need) { colors = batch.colors = new Float32Array(need); changed = true; }
    for (let i = 0; i < batch.count; i++) {
      const skin = objects[i]._crowdSkin, tint = skin && skin.tint;
      for (let k = 0; k < 4; k++) {
        const value = tint ? tint[k] : 1;
        if (colors[i * 4 + k] !== value) { colors[i * 4 + k] = value; changed = true; }
      }
    }
    if (changed) batch._colorGeneration = (batch._colorGeneration | 0) + 1;
  }

  // Pose commits preserve tint identity so animation never invalidates colors.
  function sceneCommitCrowdPoseUpdates(updates) {
    for (const update of updates) {
      const skin = update.object._crowdSkin;
      skin.rows.set(update.rows);
      skin.rev += 1;
      sceneCrowdBatchTouch(update.object);
      const tint = update.tint, held = skin.tint;
      if (tint !== held && !(tint && held && tint[0] === held[0] && tint[1] === held[1] && tint[2] === held[2] && tint[3] === held[3])) skin.tint = tint;
    }
  }

  // var, not let: tests run this section on its own and again with the whole file in one context.
  var sceneCrowdBatchUntracked = 0;

  // sceneCrowdBatchTouch marks the group of an agent whose matrix, motion
  // record, pose rows or tint a writer has just changed in place (see
  // "Partition reuse"). A touch on an agent that holds no slot is untracked.
  function sceneCrowdBatchTouch(object) {
    const skin = object && object._crowdSkin;
    if (!skin) return;
    const group = skin.group;
    if (group && group.alive === true && group.objects[skin.slot] === object) group.touched = true;
    else sceneCrowdBatchUntracked += 1;
  }

  // ---- Batch parent ------------------------------------------------------
  //
  // A group whose agents were declared with a parentNode draws with that
  // node's world matrix applied once on top of every agent's own transform, so
  // a crowd on a ship costs one matrix per frame while the ship moves. The node
  // is any non-crowd object whose id is the node id or starts with "<id>/": the
  // hydrated parts of a Model, a Vessel's hull and rigging, a plain object.
  // The matrix is the object's own model matrix, so a pose computed in JS (the
  // vessel writes its pose into parentMatrix every frame) is followed without
  // any message. While no such object exists the group draws in world space.
  // Only InstancedGLB agents carry a parent, and they share one appearance and
  // a plain matrix, so a parented agent has no reason to leave its batch. The
  // one exception is selection (see the partition): it keeps the agent in the
  // batch and drops its outline. A hand-built agent that differs from its batch
  // still draws on its own record, in world space.
  // group.localBounds holds the agents' union in the parent's space and
  // group.bounds the world-space box the renderer culls and sorts with.
  //
  // A crowd batch id may itself sit under the node's id ("ship/riders" on node
  // "ship"), so its own agents match the node's prefix. The search skips every
  // crowd agent and everything under the searching batch's own id, and an
  // object with exactly the node's id wins over a part.
  function sceneCrowdBatchParentObject(rest, id, ownBatchID) {
    if (!rest) return null;
    const prefix = id + "/";
    const ownPrefix = ownBatchID ? ownBatchID + "/" : "";
    let part = null;
    for (let i = 0; i < rest.length; i += 1) {
      const object = rest[i];
      const name = object && object.id;
      if (typeof name !== "string" || object._crowdSkin) continue;
      if (ownPrefix !== "" && name.startsWith(ownPrefix)) continue;
      if (name === id) return object;
      if (part === null && name.startsWith(prefix)) part = object;
    }
    return part;
  }

  // Returns true when the world matrix or its presence changed.
  function sceneCrowdBatchSetParent(group, matrix) {
    if (!matrix || matrix.length < 16) {
      if (group.parentMatrix === null) return false;
      group.parentMatrix = null;
      return true;
    }
    let changed = false;
    let target = group.parentMatrix;
    if (target === null) {
      target = group.parentMatrix = new Float32Array(16);
      changed = true;
    }
    for (let i = 0; i < 16; i += 1) {
      const value = matrix[i];
      if (target[i] !== value) {
        target[i] = value;
        changed = true;
      }
    }
    return changed;
  }

  // Copies the agents' union into group.bounds, through the parent when there is one.
  function sceneCrowdBatchWorldBounds(group) {
    const out = group.bounds, local = group.localBounds;
    const world = group.parentMatrix ? sceneTransformMeshBounds(local, group.parentMatrix) : local;
    const b = world || local;
    out.minX = b.minX; out.minY = b.minY; out.minZ = b.minZ;
    out.maxX = b.maxX; out.maxY = b.maxY; out.maxZ = b.maxZ;
  }

  // sceneCrowdBatchMark records that the agent in `slot` changed this bundle.
  // Slots arrive in ascending order within a bundle, so a run of neighbours
  // extends the last range. Past 64 ranges the last one stretches to cover the
  // gap; copying a clean slot again is harmless.
  function sceneCrowdBatchMark(group, slot, epoch) {
    const ranges = group.dirty;
    if (group.dirtyEpoch !== epoch) {
      group.dirtyEpoch = epoch;
      ranges.length = 0;
    }
    const n = ranges.length;
    if (n !== 0 && (ranges[n - 1] === slot || n >= 128)) ranges[n - 1] = slot + 1;
    else ranges.push(slot, slot + 1);
  }

  // sceneCrowdBatchResize keeps a group's first n slots.
  function sceneCrowdBatchResize(group, n) {
    group.objects.length = group.skins.length = group.motions.length = group.matrices.length =
      group.revs.length = group.tintRefs.length = n;
  }

  function sceneCrowdBatchEnter(group, epoch, active) {
    group.epoch = epoch;
    group.n = 0;
    group.changed = false;
    group.reshaped = false;
    group.derived = false;
    active.push(group);
  }

  // sceneCrowdBatchWalk sorts the agents of list into the groups entered at
  // epoch (appending each newly entered group to active) and returns the
  // objects that are not batched agents, or null when list holds no agent.
  function sceneCrowdBatchWalk(list, epoch, active) {
    let rest = null;
    let cur = null;
    for (let i = 0; i < list.length; i += 1) {
      const object = list[i];
      const skin = object && object._crowdSkin;
      // Common case: the same agent object in the slot it held last frame.
      // Only fields that change in place (visibility, selection, the
      // matrix, the motion record, the pose revision) are re-read; the draw
      // flags and geometry were checked when the agent took its slot.
      const known = skin && skin.group;
      if (known && known.alive === true) {
        if (known.epoch !== epoch) sceneCrowdBatchEnter(known, epoch, active);
        const slot = known.n;
        const knownMotion = object._crowdMotion || null;
        if (slot < known.count && known.objects[slot] === object && known.motions[slot] === knownMotion &&
            known.matrices[slot] === object.parentMatrix && object.visible !== false &&
            (object.selected !== true || Boolean(skin.parent)) && !object._modelHidden) {
          if (!rest) rest = list.slice(0, i);
          if (known.tintRefs[slot] !== (skin.tint || null)) {
            known.tintRefs[slot] = skin.tint || null;
            known.colorsDirty = true;
          }
          if (known.revs[slot] !== skin.rev) {
            known.revs[slot] = skin.rev;
            known.changed = true;
            sceneCrowdBatchMark(known, slot, epoch);
          } else if (knownMotion !== null && knownMotion.dirty === true) {
            known.changed = true;
            sceneCrowdBatchMark(known, slot, epoch);
          }
          if (skin.derived === true) known.derived = true;
          known.n = slot + 1;
          continue;
        }
      }
      const vertices = skin && object.vertices;
      // A selected agent normally leaves its batch to draw an outline on its own
      // record. A parented agent stays: that record would sit in world space,
      // away from the node the agent rides, so it draws without the outline.
      if (!skin || typeof skin.batchID !== "string" || !vertices ||
          object.selected === true && !skin.parent || object.skin || object.lodGroup) {
        if (rest) rest.push(object);
        continue;
      }
      if (!rest) rest = list.slice(0, i);
      // An invisible agent never produced a record.
      if (object.visible === false || object._modelHidden) continue;
      const motion = object._crowdMotion || null;
      const mode = motion ? 1 : 0;
      let group = cur;
      if (!group || !sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode)) {
        group = skin.group;
        if (!group || group.alive !== true || !sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode)) {
          group = sceneCrowdBatchGroup(object, skin, vertices, mode);
        }
        if (group.epoch !== epoch) sceneCrowdBatchEnter(group, epoch, active);
        cur = group;
      }
      skin.group = group;
      const parent = object.parentMatrix;
      const slot = group.n;
      if (slot < group.count && group.skins[slot] === skin && group.motions[slot] === motion &&
          group.matrices[slot] === parent) {
        if (group.revs[slot] !== skin.rev) {
          group.revs[slot] = skin.rev;
          group.changed = true;
          sceneCrowdBatchMark(group, slot, epoch);
        } else if (motion !== null && motion.dirty === true) {
          group.changed = true;
          sceneCrowdBatchMark(group, slot, epoch);
        }
      } else {
        if (mode === 0 && !sceneCrowdMatrixPlain(object, parent) ||
            slot > 0 && !sceneCrowdBatchSameAppearance(group.objects[0], object)) {
          rest.push(object);
          continue;
        }
        group.skins[slot] = skin;
        group.motions[slot] = motion;
        group.matrices[slot] = parent;
        group.revs[slot] = skin.rev;
        group.changed = true;
        group.reshaped = true;
      }
      if (group.tintRefs[slot] !== (skin.tint || null)) {
        group.tintRefs[slot] = skin.tint || null;
        group.colorsDirty = true;
      }
      group.objects[slot] = object;
      skin.slot = slot;
      if (skin.derived === true) group.derived = true;
      group.n = slot + 1;
    }
    return rest;
  }

  // sceneCrowdBatchReuse enters the groups of last, the scene's previous walk,
  // at epoch and re-walks the agents of each group that was touched or holds a
  // derived agent. It returns { rest } with the previous walk's other objects,
  // or null when the list must be walked in full: a condition of "Partition
  // reuse" fails, or a re-walked agent left its slot or group. The re-walked
  // groups are then emptied, so the full walk, at a new epoch, rebuilds them.
  function sceneCrowdBatchReuse(last, list, table, epoch, active) {
    const held = last.list, groups = last.groups;
    if (last.untracked !== sceneCrowdBatchUntracked || held.length !== list.length) return null;
    // A scene write replaces a record with a new one, so every object that a
    // write touched shows up here as a different identity; the revision stamp
    // of the table adds nothing the walk below does not check. A frame that
    // patches a few ordinary objects (a moving player, a flag) therefore
    // keeps the crowd's walk: only an entry that held a non-agent and still
    // holds a non-agent may change. Anything else, an agent that left or
    // arrived, walks in full.
    let swapped = false;
    const mask = last.restMask;
    for (let i = 0; i < list.length; i += 1) {
      const object = list[i];
      if (held[i] === object) continue;
      if (!mask || mask[i] !== 1 || object && object._crowdSkin) return null;
      swapped = true;
    }
    const again = [];
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      if (group.alive !== true || group.epoch !== last.epoch) return null;
      group.again = group.touched === true || group.derived === true;
      if (group.again) again.push(group);
    }
    for (let i = 0; i < groups.length; i += 1) {
      sceneCrowdBatchEnter(groups[i], epoch, active);
      if (!groups[i].again) groups[i].n = groups[i].count;
    }
    if (again.length) {
      const agents = [];
      for (let i = 0; i < again.length; i += 1) {
        for (let slot = 0; slot < again[i].count; slot += 1) agents.push(again[i].objects[slot]);
      }
      const strays = sceneCrowdBatchWalk(agents, epoch, active);
      let kept = !(strays && strays.length) && active.length === groups.length;
      for (let i = 0; kept && i < again.length; i += 1) kept = again[i].n === again[i].count;
      if (!kept) {
        for (let i = 0; i < again.length; i += 1) {
          again[i].count = 0;
          sceneCrowdBatchResize(again[i], 0);
        }
        active.length = 0;
        return null;
      }
    }
    last.epoch = epoch;
    last.revision = table.revision;
    if (swapped) {
      // Follow the new objects: the previous walk's rest, in list order.
      const rest = [];
      for (let i = 0; i < list.length; i += 1) if (mask[i] === 1) rest.push(list[i]);
      for (let i = 0; i < list.length; i += 1) held[i] = list[i];
      last.rest = rest;
    }
    return { rest: last.rest ? last.rest.slice() : null };
  }

  // sceneCrowdBatchRestMask flags the entries of list that the walk left in
  // rest, which is a subsequence of list in the same order.
  function sceneCrowdBatchRestMask(list, rest) {
    if (!rest) return null;
    const mask = new Uint8Array(list.length);
    let next = 0;
    for (let i = 0; i < list.length && next < rest.length; i += 1) {
      if (list[i] === rest[next]) {
        mask[i] = 1;
        next += 1;
      }
    }
    return next === rest.length ? mask : null;
  }

  // sceneCrowdBatchPartition returns the objects that are NOT batched crowd
  // agents. When the scene has no crowd agent it returns its input unchanged.
  // table is the scene state's object table; without one every bundle walks.
  function sceneCrowdBatchPartition(bundle, objects, timeSeconds, hierarchy, table) {
    const list = Array.isArray(objects) ? objects : [];
    const tracked = table && typeof table.revision === "number" ? table : null;
    const last = tracked ? sceneCrowdBatchLast.get(tracked) : null;
    let epoch = ++sceneCrowdBatchEpoch;
    const active = sceneCrowdBatchActive = [];
    const reused = last ? sceneCrowdBatchReuse(last, list, tracked, epoch, active) : null;
    // A failed reuse may have entered groups at this epoch; walk at a new one.
    if (last && !reused) epoch = ++sceneCrowdBatchEpoch;
    const rest = reused ? reused.rest : sceneCrowdBatchWalk(list, epoch, active);
    for (let i = 0; i < active.length; i += 1) {
      const group = active[i];
      group.touched = false;
      group.time = timeSeconds;
      // A parented group follows its node every bundle, even when no agent changed.
      let parentMoved = false;
      if (group.parentNode !== "") {
        const retained = hierarchy && hierarchy.get(group.parentNode);
        const node = retained ? null : sceneCrowdBatchParentObject(rest, group.parentNode, group.batchID);
        parentMoved = sceneCrowdBatchSetParent(group, retained || (node ? sceneObjectModelMatrix(node, timeSeconds) : null));
        group.cut = node && node.cutawayCrowd || null; // vessel cutaway: Float32Array(8) clip planes (see vessel-cutaway)
      }
      if (group.n !== group.count) {
        group.changed = true;
        group.reshaped = true;
        group.count = group.n;
        sceneCrowdBatchResize(group, group.n);
        group.colorsDirty = true;
      }
      if (group.colorsDirty || group.reshaped) {
        group.colorsDirty = false;
        sceneCrowdBatchPackColors(group);
      }
      if (parentMoved && !group.changed) sceneCrowdBatchWorldBounds(group);
      if (group.changed && group.count > 0) {
        group.revision += 1;
        // Slot ranges describe this revision only when no agent joined, left
        // or moved slot and the batch draws from motion records.
        group.dirtyFull = group.reshaped || group.mode !== 1 || group.dirtyEpoch !== epoch;
        sceneCrowdBatchRefreshBounds(group);
        sceneCrowdBatchWorldBounds(group);
        if (group.mode === 0) sceneCrowdBatchPack(group);
      }
      if (group.reshaped) group.shape += 1;
      group.changed = false;
      group.reshaped = false;
    }
    // Copies: the caller owns the arrays it was given and gets back.
    if (tracked && !reused && active.length) {
      sceneCrowdBatchLast.set(tracked, { revision: tracked.revision, untracked: sceneCrowdBatchUntracked, epoch,
        list: list.slice(), rest: rest ? rest.slice() : null, restMask: sceneCrowdBatchRestMask(list, rest), groups: active.slice() });
    } else if (tracked && !reused) sceneCrowdBatchLast.delete(tracked);
    for (const [key, groups] of sceneCrowdBatchGroups) {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        if (epoch - groups[i].epoch > sceneCrowdBatchStaleBundles) {
          const stale = groups[i];
          stale.alive = false;
          sceneCrowdBatchResize(stale, 0);
          groups.splice(i, 1);
        }
      }
      if (!groups.length) sceneCrowdBatchGroups.delete(key);
    }
    return rest || list;
  }

  // Pointer picking sees the batch as its agents: one transient record per
  // agent, built only when a ray test asks for them.
  // A motion agent's matrix is its latest motion key, interpolated at the
  // bundle time. object.parentMatrix still holds the pose it was declared with.
  function sceneCrowdBatchMotionMatrix(record, time) {
    const tPrev = record[9], tNext = record[19];
    const t = Math.min(1, Math.max(0, tNext > tPrev ? (time - tPrev) / (tNext - tPrev) : 1));
    const lerp = (a, b) => record[a] + (record[b] - record[a]) * t;
    const angle = (a, b) => {
      let d = record[b] - record[a];
      d -= 6.283185307179586 * Math.floor((d + Math.PI) / 6.283185307179586);
      return record[a] + d * t;
    };
    const rx = angle(3, 13), ry = angle(4, 14), rz = angle(5, 15);
    const sx = lerp(6, 16), sy = lerp(7, 17), sz = lerp(8, 18);
    const cx = Math.cos(rx), cy = Math.cos(ry), cz = Math.cos(rz), ex = Math.sin(rx), ey = Math.sin(ry), ez = Math.sin(rz);
    return new Float32Array([
      cy * cz * sx, cy * ez * sx, -ey * sx, 0,
      (ex * ey * cz - cx * ez) * sy, (ex * ey * ez + cx * cz) * sy, ex * cy * sy, 0,
      (cx * ey * cz + ex * ez) * sz, (cx * ey * ez - ex * cz) * sz, cx * cy * sz, 0,
      lerp(0, 10), lerp(1, 11), lerp(2, 12), 1,
    ]);
  }

  // Pointer picking sees the batch as its agents: one transient record per
  // agent, built only when a ray test asks for them. Agents sit in the parent's
  // space, so a parented group tests them through the parent's world matrix.
  function sceneCrowdBatchPickRecords(group) {
    const records = [];
    const parent = group.parentMatrix;
    for (let i = 0; i < group.count; i += 1) {
      const object = group.objects[i];
      const motion = group.motions[i];
      let matrix = motion ? sceneCrowdBatchMotionMatrix(motion.record, group.time) :
        (group.matrices[i] instanceof Float32Array ? group.matrices[i] : sceneObjectModelMatrix(object, 0));
      let bounds = motion ? motion.bounds : sceneTransformMeshBounds(group.skins[i].bounds, matrix);
      if (parent) {
        matrix = sceneMat4Multiply(parent, matrix);
        bounds = sceneTransformMeshBounds(bounds, parent);
      }
      records.push({
        id: object.id, kind: object.kind,
        pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
        bounds, vertices: group.vertices, directVertices: true, modelMatrix: matrix,
        vertexOffset: 0, vertexCount: group.vertices.count, viewCulled: false,
      });
    }
    return records;
  }

  function sceneAppendCrowdBatchRecords(bundle, materialLookup, camera, width, height, lights, environment, timeSeconds) {
    const active = sceneCrowdBatchActive;
    sceneCrowdBatchActive = [];
    for (let index = 0; index < active.length; index += 1) {
      const group = active[index];
      const count = group.count;
      if (!count) continue;
      const first = group.objects[0];
      const material = sceneObjectMaterialProfile(first);
      if (sceneMeshObjectEffectivelyInvisible(first, material)) continue;
      const renderPass = sceneWorldObjectRenderPass(first, material);
      if (renderPass !== "opaque") {
        // Blended agents sort back to front, one record each.
        for (let i = 0; i < count; i += 1) {
          appendSceneObjectToBundle(bundle, materialLookup, camera, width, height, group.objects[i], lights, environment, timeSeconds);
        }
        continue;
      }
      const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
      const depth = sceneBoundsDepthMetrics(group.bounds, camera, group);
      const vertices = group.vertices;
      const motion = group.mode === 1;
      let record = group.record;
      if (!record) {
        record = group.record = {
          id: group.id, kind: first.kind, retainedGeometry: true, directVertices: true, static: false,
          skin: null, viewCulled: false, resourceOwner: group, geometryRevision: 0,
          vertexOffset: 0, bounds: group.bounds, vertices,
          _crowdBatch: true,
          // crowdParentMatrix: batch-level parent transform, null for none.
          // crowdDirtyRanges: changed slot ranges, null for "all slots".
          crowdParentMatrix: null, crowdDirtyRanges: null, crowdDirtyBase: -1,
          crowdPickRecords: function() { return sceneCrowdBatchPickRecords(group); },
        };
      }
      record.materialIndex = materialIndex;
      record.renderPass = "opaque";
      record._renderPassDerived = first._renderPassDerived === true;
      record.pickable = typeof first.pickable === "boolean" ? first.pickable : undefined;
      record.castShadow = group.cast;
      record.receiveShadow = group.recv;
      record.planarReflection = group.plan;
      record.doubleSided = group.dbl;
      record.depthWrite = group.depthWrite;
      record.depthNear = depth.near;
      record.depthFar = depth.far;
      record.depthCenter = depth.center;
      record.vertexCount = vertices.count;
      record.modelMatrix = group.matrices[0] instanceof Float32Array ? group.matrices[0] : sceneCrowdBatchIdentity;
      record.instanceMatrices = group.matrices;
      record.instanceCount = count;
      record.crowdMembers = group.objects;
      record.crowdRevision = group.revision;
      record.crowdShape = group.shape;
      record.crowdTransforms = group.transforms;
      record.crowdPoses = group.poses;
      // Per-agent tints: linear RGBA per slot, null when none. crowdColorGen changes when they do.
      record.crowdColors = group.colors;
      record.crowdColorGen = group.colorGen;
      record.crowdMotion = motion;
      record.crowdParentMatrix = group.parentMatrix;
      record.crowdCut = group.cut || null;
      record.crowdDirtyRanges = group.dirtyFull ? null : group.dirty;
      record.crowdDirtyBase = group.revision - 1;
      record.crowdAtlas = motion ? first._crowdMotion.atlas : first._crowdSkin.atlas;
      record.crowdClipTable = motion ? first._crowdMotion.clipTable : null;
      sceneStampRetainedMeshCSSInput(record, group);
      bundle.meshObjects.push(record);
      bundle.retainedMeshObjectCount += count;
      bundle.retainedMeshVertexCount += vertices.count * count;
      bundle.retainedGeometryTelemetry.eligible += count;
      bundle.retainedGeometryTelemetry.retained += count;
    }
  }

  function appendSceneObjectsToBundle(bundle, materialLookup, camera, width, height, objects, lights, environment, timeSeconds) {
    if (!bundle || bundle.rigidImportedBatchesEnabled !== true) {
      for (const object of objects || []) {
        appendSceneObjectToBundle(bundle, materialLookup, camera, width, height, object, lights, environment, timeSeconds);
      }
      return;
    }
    sceneRigidImportedBatchEpoch += 1;
    const groupsByVertices = new Map();
    for (const object of objects || []) {
      const candidate = sceneObjectHasTriangleMesh(object)
        ? sceneRigidImportedBatchCandidate(bundle, camera, object, timeSeconds)
        : null;
      if (!candidate) {
        appendSceneObjectToBundle(bundle, materialLookup, camera, width, height, object, lights, environment, timeSeconds);
        continue;
      }
      if (bundle && bundle.retainedGeometryTelemetry) bundle.retainedGeometryTelemetry.eligible += 1;
      bundle.retainedMeshObjectCount += 1;
      bundle.retainedMeshVertexCount += Math.max(0, Math.floor(sceneNumber(candidate.vertices.count, 0)));
      if (bundle && bundle.retainedGeometryTelemetry) bundle.retainedGeometryTelemetry.retained += 1;
      if (candidate.culled) continue;
      let groups = groupsByVertices.get(candidate.vertices);
      if (!groups) {
        groups = new Map();
        groupsByVertices.set(candidate.vertices, groups);
      }
      let group = groups.get(candidate.key);
      if (!group) {
        group = { candidate, object, matrices: [], instanceBounds: [], bounds: null };
        groups.set(candidate.key, group);
      }
      group.matrices.push(candidate.matrix);
      group.instanceBounds.push(candidate.bounds);
      group.bounds = sceneRigidImportedBatchExpandBounds(group.bounds, candidate.bounds);
    }
    for (const groups of groupsByVertices.values()) {
      for (const group of groups.values()) {
        const candidate = group.candidate;
        const object = group.object;
        const count = group.matrices.length;
        if (!count) continue;
        const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, candidate.sourceMaterial);
        const depth = sceneBoundsDepthMetrics(group.bounds, camera, object);
        const batchRecord = sceneRigidImportedBatchRecord(candidate.vertices, candidate.key);
        const meshRecord = {
          id: batchRecord.id,
          kind: object.kind,
          pickable: false,
          materialIndex,
          renderPass: "opaque",
          _renderPassDerived: object._renderPassDerived === true,
          texture: candidate.sourceMaterial && typeof candidate.sourceMaterial.texture === "string" ? candidate.sourceMaterial.texture : "",
          static: false,
          castShadow: false,
          receiveShadow: object.receiveShadow === true,
          planarReflection: object.planarReflection !== false,
          depthWrite: object.depthWrite,
          bounds: group.bounds,
          depthNear: depth.near,
          depthFar: depth.far,
          depthCenter: depth.center,
          viewCulled: false,
          doubleSided: object.doubleSided === true,
          skin: null,
          vertices: candidate.vertices,
          directVertices: true,
          retainedGeometry: true,
          geometryRevision: candidate.revision,
          modelMatrix: group.matrices[0],
          instanceMatrices: group.matrices,
          instanceBounds: group.instanceBounds,
          instanceCount: count,
          _rigidImportedBatch: true,
          vertexOffset: 0,
          vertexCount: Math.max(0, Math.floor(sceneNumber(candidate.vertices.count, 0))),
        };
        sceneStampRetainedMeshCSSInput(meshRecord, batchRecord);
        bundle.meshObjects.push(meshRecord);
      }
    }
  }

  // translateScenePointInto is the alloc-free core of the scene-space
  // transform (scale → rotate → translate + drift offset). It writes the
  // result into a caller-provided `out` object, reads raw coordinates to
  // avoid an intermediate point object at the call site, and inlines the
  // rotation math so there's no sceneRotatePoint result allocation.
  //
  // Every caller in the tree uses a hoisted scratch `out` object (module-
  // level or above-loop), so translating a point at 60 fps costs zero
  // allocations after the initial scratch is wired up.
  function translateScenePointInto(out, px, py, pz, object, timeSeconds) {
    const scaleX = sceneNumber(object && object.scaleX, 1);
    const scaleY = sceneNumber(object && object.scaleY, 1);
    const scaleZ = sceneNumber(object && object.scaleZ, 1);
    let x = sceneNumber(px, 0) * scaleX;
    let y = sceneNumber(py, 0) * scaleY;
    let z = sceneNumber(pz, 0) * scaleZ;

    // Inlined XYZ Euler rotation (was sceneRotatePoint). Applies rotateX
    // then rotateY then rotateZ to match the original helper semantics.
    const rotX = object.rotationX + (object.spinX || 0) * timeSeconds;
    const rotY = object.rotationY + (object.spinY || 0) * timeSeconds;
    const rotZ = object.rotationZ + (object.spinZ || 0) * timeSeconds;

    const sinX = Math.sin(rotX);
    const cosX = Math.cos(rotX);
    let nextY = y * cosX - z * sinX;
    let nextZ = y * sinX + z * cosX;
    y = nextY;
    z = nextZ;

    const sinY = Math.sin(rotY);
    const cosY = Math.cos(rotY);
    let nextX = x * cosY + z * sinY;
    nextZ = -x * sinY + z * cosY;
    x = nextX;
    z = nextZ;

    const sinZ = Math.sin(rotZ);
    const cosZ = Math.cos(rotZ);
    nextX = x * cosZ - y * sinZ;
    nextY = x * sinZ + y * cosZ;
    x = nextX;
    y = nextY;

    // Inlined sceneMotionOffset. Short-circuits when no drift components
    // are set so static objects skip the sin/cos math entirely — the old
    // helper early-returned a fresh {0,0,0} per call, still allocating.
    if (object && (object.shiftX || object.shiftY || object.shiftZ)) {
      const driftPhase = sceneNumber(object.driftPhase, 0);
      const angle = driftPhase + timeSeconds * sceneNumber(object.driftSpeed, 0);
      x += Math.cos(angle) * sceneNumber(object.shiftX, 0);
      y += Math.sin(angle * 0.82 + driftPhase * 0.35) * sceneNumber(object.shiftY, 0);
      z += Math.sin(angle) * sceneNumber(object.shiftZ, 0);
    }

    x += object.x;
    y += object.y;
    z += object.z;
    const parentMatrix = object.parentMatrix;
    if (parentMatrix) {
      sceneMatrixTransformInto(out, parentMatrix, x, y, z, 4, true);
      return;
    }
    out.x = x;
    out.y = y;
    out.z = z;
  }

  // Module-level scratches used by the hot line-geometry and triangle-mesh
  // loops inside appendSceneObjectToBundle / appendSceneMeshObjectToBundle.
  // They live above the loops so each frame reuses the same objects in
  // place — no per-iteration allocations. Callers MUST NOT retain these
  // references across another translateScenePointInto call on the same
  // scratch; each iteration is expected to consume its scratch inline
  // before the next iteration's translate.
  const _lineSegmentFromScratch = { x: 0, y: 0, z: 0 };
  const _lineSegmentToScratch = { x: 0, y: 0, z: 0 };
	  const _meshTriangleP0Scratch = { x: 0, y: 0, z: 0 };
	  const _meshTriangleP1Scratch = { x: 0, y: 0, z: 0 };
	  const _meshTriangleP2Scratch = { x: 0, y: 0, z: 0 };
	  const _meshTrianglePoints = [_meshTriangleP0Scratch, _meshTriangleP1Scratch, _meshTriangleP2Scratch];
	  const _objectMatrixOriginScratch = { x: 0, y: 0, z: 0 };
	  const _objectMatrixXScratch = { x: 0, y: 0, z: 0 };
	  const _objectMatrixYScratch = { x: 0, y: 0, z: 0 };
	  const _objectMatrixZScratch = { x: 0, y: 0, z: 0 };
	  const _sceneObjectModelMatrixCache = new WeakMap();
	  const _sceneObjectMeshBakeLinearStateCache = new WeakMap();
	  const _sceneMeshLocalBoundsCache = new WeakMap();
	  const _sceneWorldBakedGeometryCache = new WeakMap();
	  const _sceneWorldBakedGeometryResidency = new Set();
	  // A baked attribute soup costs 48 bytes per vertex. Eight MiB covers a
	  // dense table's immutable meshes while keeping all interleaved scenes
	  // under one hard ceiling instead of multiplying storage per mount.
	  const sceneWorldBakedGeometryCacheMaxBytes = 8 * 1024 * 1024;
	  // Keep recently interleaved mounts warm, then clear records not observed
	  // for eight complete bundle builds. Admission never evicts a hot record,
	  // so an over-budget working set cannot turn into sequential LRU thrash.
	  const sceneWorldBakedGeometryCacheStaleBundles = 8;
	  let sceneWorldBakedGeometryCacheBytes = 0;
	  let sceneWorldBakedGeometryCacheEpoch = 0;

	  function sceneReleaseWorldBakedGeometryCacheRecord(record) {
	    if (!record || record.resident !== true) return;
	    record.resident = false;
	    if (record.upload) record.upload.resident = false;
	    record.upload = null;
	    _sceneWorldBakedGeometryResidency.delete(record);
	    sceneWorldBakedGeometryCacheBytes = Math.max(0,
	      sceneWorldBakedGeometryCacheBytes - Math.max(0, sceneNumber(record.byteLength, 0)));
	    // Residency records intentionally carry no owner reference. Clear both
	    // cached output and source identities so an owner collected between
	    // bundle builds cannot leave its vertex buffers alive until page exit.
	    record.vertices = null;
	    record.positionsSource = null;
	    record.normalsSource = null;
	    record.uvsSource = null;
	    record.tangentsSource = null;
	    record.indicesSource = null;
	    record.matrix = null;
	    record.positions = null;
	    record.normals = null;
	    record.uvs = null;
	    record.tangents = null;
	    record.bounds = null;
	    record.byteLength = 0;
	  }

	  function sceneBeginWorldBakedGeometryCacheBundle() {
	    sceneWorldBakedGeometryCacheEpoch += 1;
	    const oldestLiveEpoch = sceneWorldBakedGeometryCacheEpoch - sceneWorldBakedGeometryCacheStaleBundles;
	    for (const record of _sceneWorldBakedGeometryResidency) {
	      if (record.lastUsedEpoch < oldestLiveEpoch) {
	        sceneReleaseWorldBakedGeometryCacheRecord(record);
	      }
	    }
	  }

	  function sceneWorldBakedGeometryCacheMatrixMatches(cached, current) {
	    if (!cached || !current || cached.length !== 16 || current.length !== 16) return false;
	    for (let index = 0; index < 16; index += 1) {
	      if (!Object.is(cached[index], current[index])) return false;
	    }
	    return true;
	  }

	  function sceneWorldBakedGeometryCacheLookup(object, vertices, revision, modelMatrix) {
	    const record = object && typeof object === "object"
	      ? _sceneWorldBakedGeometryCache.get(object)
	      : null;
	    if (record && record.resident === true &&
	        record.vertices === vertices && record.count === vertices.count && record.revision === revision &&
	        record.positionsSource === vertices.positions && record.normalsSource === vertices.normals &&
	        record.uvsSource === vertices.uvs && record.tangentsSource === vertices.tangents &&
	        record.indicesSource === vertices.indices &&
	        sceneWorldBakedGeometryCacheMatrixMatches(record.matrix, modelMatrix)) {
	      record.lastUsedEpoch = sceneWorldBakedGeometryCacheEpoch;
	      return record;
	    }
	    sceneReleaseWorldBakedGeometryCacheRecord(record);
	    return null;
	  }

	  function sceneDropWorldBakedGeometryCache(object) {
	    const record = object && typeof object === "object"
	      ? _sceneWorldBakedGeometryCache.get(object)
	      : null;
	    sceneReleaseWorldBakedGeometryCacheRecord(record);
	  }

	  function sceneCanCaptureWorldBakedGeometry(vertexCount) {
	    const byteLength = Math.max(0, Math.floor(sceneNumber(vertexCount, 0))) * 12 * Float32Array.BYTES_PER_ELEMENT;
	    return byteLength > 0 && byteLength <= sceneWorldBakedGeometryCacheMaxBytes &&
	      sceneWorldBakedGeometryCacheBytes + byteLength <= sceneWorldBakedGeometryCacheMaxBytes;
	  }

	  function sceneStoreWorldBakedGeometryCache(object, vertices, revision, modelMatrix, payload, bounds) {
	    if (!object || typeof object !== "object" || !payload || !bounds) return null;
	    const byteLength = payload.positions.byteLength + payload.normals.byteLength +
	      payload.uvs.byteLength + payload.tangents.byteLength;
	    if (byteLength <= 0 || byteLength > sceneWorldBakedGeometryCacheMaxBytes ||
	        sceneWorldBakedGeometryCacheBytes + byteLength > sceneWorldBakedGeometryCacheMaxBytes) return null;
	    const record = {
	      resident: true,
	      byteLength,
	      lastUsedEpoch: sceneWorldBakedGeometryCacheEpoch,
	      vertices,
	      count: vertices.count,
	      revision,
	      positionsSource: vertices.positions,
	      normalsSource: vertices.normals,
	      uvsSource: vertices.uvs,
	      tangentsSource: vertices.tangents,
	      indicesSource: vertices.indices,
	      matrix: new Float32Array(modelMatrix),
	      positions: payload.positions,
	      normals: payload.normals,
	      uvs: payload.uvs,
	      tangents: payload.tangents,
	      vertexCount: payload.positions.length / 3,
	      bounds: {
	        minX: bounds.minX, minY: bounds.minY, minZ: bounds.minZ,
	        maxX: bounds.maxX, maxY: bounds.maxY, maxZ: bounds.maxZ,
	      },
	      // Share finalized attributes without adding vertex storage. The GPU
	      // view expires with this bounded CPU cache record's residency.
	      upload: {
	        resident: true,
	        retainedGeometry: true,
	        geometryRevision: 0,
	        vertices: Object.assign({ count: payload.positions.length / 3 }, payload),
	      },
	    };
	    _sceneWorldBakedGeometryCache.set(object, record);
	    _sceneWorldBakedGeometryResidency.add(record);
	    sceneWorldBakedGeometryCacheBytes += byteLength;
	    return record;
	  }

	  function sceneWorldBakedGeometryCacheDiagnostics() {
	    return {
	      entries: _sceneWorldBakedGeometryResidency.size,
	      bytes: sceneWorldBakedGeometryCacheBytes,
	      maxBytes: sceneWorldBakedGeometryCacheMaxBytes,
	      epoch: sceneWorldBakedGeometryCacheEpoch,
	    };
	  }

	  function sceneObjectModelMatrix(object, timeSeconds) {
	    const parent = object && object.parentMatrix;
	    if (parent instanceof Float32Array && parent.length === 16 &&
	        parent[3] === 0 && parent[7] === 0 && parent[11] === 0 && parent[15] === 1 &&
	        object.x === 0 && object.y === 0 && object.z === 0 &&
	        object.rotationX === 0 && object.rotationY === 0 && object.rotationZ === 0 &&
	        !object.spinX && !object.spinY && !object.spinZ &&
	        !object.shiftX && !object.shiftY && !object.shiftZ &&
	        sceneNumber(object.scaleX, 1) === 1 && sceneNumber(object.scaleY, 1) === 1 && sceneNumber(object.scaleZ, 1) === 1) {
	      // Rigid imported parts already share their actor's complete affine
	      // matrix. Do not reconstruct it from four transformed basis points.
	      return parent;
	    }
	    if (!parent) {
	      let out = _sceneObjectModelMatrixCache.get(object);
	      if (!out) { out = new Float32Array(16); _sceneObjectModelMatrixCache.set(object, out); }
	      // Compose Rz * Ry * Rx once. Transforming four basis points repeated
	      // all six trig evaluations (and drift) four times for every actor.
	      const rx = object.rotationX + (object.spinX || 0) * timeSeconds;
	      const ry = object.rotationY + (object.spinY || 0) * timeSeconds;
	      const rz = object.rotationZ + (object.spinZ || 0) * timeSeconds;
	      const sx = Math.sin(rx), cx = Math.cos(rx), sy = Math.sin(ry), cy = Math.cos(ry), sz = Math.sin(rz), cz = Math.cos(rz);
	      const x = sceneNumber(object.scaleX, 1), y = sceneNumber(object.scaleY, 1), z = sceneNumber(object.scaleZ, 1);
	      out[0] = cy * cz * x; out[1] = cy * sz * x; out[2] = -sy * x; out[3] = 0;
	      out[4] = (sx * sy * cz - cx * sz) * y; out[5] = (sx * sy * sz + cx * cz) * y; out[6] = sx * cy * y; out[7] = 0;
	      out[8] = (cx * sy * cz + sx * sz) * z; out[9] = (cx * sy * sz - sx * cz) * z; out[10] = cx * cy * z; out[11] = 0;
	      // The origin is invariant under the linear transform. Only drift can
	      // change its translation when this object has no parent.
	      if (object.shiftX || object.shiftY || object.shiftZ) {
	        const origin = _objectMatrixOriginScratch;
	        translateScenePointInto(origin, 0, 0, 0, object, timeSeconds);
	        out[12] = origin.x; out[13] = origin.y; out[14] = origin.z;
	      } else {
	        out[12] = object.x; out[13] = object.y; out[14] = object.z;
	      }
	      out[15] = 1;
	      return out;
	    }
	    const origin = _objectMatrixOriginScratch;
	    const axisX = _objectMatrixXScratch;
	    const axisY = _objectMatrixYScratch;
	    const axisZ = _objectMatrixZScratch;
	    translateScenePointInto(origin, 0, 0, 0, object, timeSeconds);
	    translateScenePointInto(axisX, 1, 0, 0, object, timeSeconds);
	    translateScenePointInto(axisY, 0, 1, 0, object, timeSeconds);
	    translateScenePointInto(axisZ, 0, 0, 1, object, timeSeconds);

	    let out = object && typeof object === "object"
	      ? _sceneObjectModelMatrixCache.get(object)
	      : null;
	    if (!out) {
	      out = new Float32Array(16);
	      if (object && typeof object === "object") {
	        _sceneObjectModelMatrixCache.set(object, out);
	      }
	    }
	    out[0] = axisX.x - origin.x;
	    out[1] = axisX.y - origin.y;
	    out[2] = axisX.z - origin.z;
	    out[3] = 0;
	    out[4] = axisY.x - origin.x;
	    out[5] = axisY.y - origin.y;
	    out[6] = axisY.z - origin.z;
	    out[7] = 0;
	    out[8] = axisZ.x - origin.x;
	    out[9] = axisZ.y - origin.y;
	    out[10] = axisZ.z - origin.z;
	    out[11] = 0;
	    out[12] = origin.x;
	    out[13] = origin.y;
	    out[14] = origin.z;
	    out[15] = 1;
	    return out;
	  }

	  // Build the exact inverse-transpose normal transform and orientation for
	  // the world-baked mesh fallback. Entry 9 carries the determinant sign for
	  // triangle winding and tangent-frame handedness.
	  function sceneObjectMeshBakeLinearState(object, modelMatrix) {
	    let out = object && typeof object === "object"
	      ? _sceneObjectMeshBakeLinearStateCache.get(object)
	      : null;
	    if (!out) {
	      out = new Float64Array(10);
	      if (object && typeof object === "object") {
	        _sceneObjectMeshBakeLinearStateCache.set(object, out);
	      }
	    }

	    const determinant = sceneAffineDeterminant(modelMatrix, 0);
	    sceneAffineNormalMatrix(modelMatrix, out);
	    out[9] = determinant < 0 ? -1 : 1;
	    return out;
	  }

	  function sceneObjectTransformNormal(object, normal, timeSeconds) {
	    const transform = sceneObjectMeshBakeLinearState(object, sceneObjectModelMatrix(object, timeSeconds));
	    return sceneMatrixTransformInto({}, transform, normal.x, normal.y, normal.z, 3, false);
	  }

	  function sceneMeshGeometryRevision(object, vertices) {
	    if (object && Object.prototype.hasOwnProperty.call(object, "geometryRevision") && object.geometryRevision != null) {
	      const revision = Number(object.geometryRevision);
	      return Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : null;
	    }
	    if (vertices && Object.prototype.hasOwnProperty.call(vertices, "revision") && vertices.revision != null) {
	      const revision = Number(vertices.revision);
	      return Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : null;
	    }
	    return null;
	  }

	  function sceneMeshLocalBounds(vertices, revision) {
	    const positions = vertices && vertices.positions;
	    const count = Math.max(0, Math.floor(sceneNumber(vertices && vertices.count, 0)));
	    if (!positions || typeof positions.length !== "number" || count <= 0) {
	      return null;
	    }
	    const cached = _sceneMeshLocalBoundsCache.get(vertices);
	    if (
	      cached &&
	      cached.positions === positions &&
	      cached.count === count &&
	      cached.revision === revision
	    ) {
	      return cached.bounds;
	    }
	    let bounds = null;
	    const limit = Math.min(count * 3, positions.length);
	    for (let offset = 0; offset + 2 < limit; offset += 3) {
	      const x = sceneNumber(positions[offset], 0);
	      const y = sceneNumber(positions[offset + 1], 0);
	      const z = sceneNumber(positions[offset + 2], 0);
	      if (!bounds) {
	        bounds = { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z };
	      } else {
	        if (x < bounds.minX) bounds.minX = x;
	        if (y < bounds.minY) bounds.minY = y;
	        if (z < bounds.minZ) bounds.minZ = z;
	        if (x > bounds.maxX) bounds.maxX = x;
	        if (y > bounds.maxY) bounds.maxY = y;
	        if (z > bounds.maxZ) bounds.maxZ = z;
	      }
	    }
	    if (bounds) {
	      _sceneMeshLocalBoundsCache.set(vertices, {
	        positions,
	        count,
	        revision,
	        bounds,
	      });
	    }
	    return bounds;
	  }

	  function sceneTransformMeshBounds(localBounds, modelMatrix) {
	    if (!localBounds || !modelMatrix || modelMatrix.length < 16) {
	      return null;
	    }
	    if (modelMatrix[3] === 0 && modelMatrix[7] === 0 && modelMatrix[11] === 0 && modelMatrix[15] === 1) {
	      const b = localBounds, m = modelMatrix;
	      const x=(b.minX+b.maxX)*.5, y=(b.minY+b.maxY)*.5, z=(b.minZ+b.maxZ)*.5;
	      const ex=(b.maxX-b.minX)*.5, ey=(b.maxY-b.minY)*.5, ez=(b.maxZ-b.minZ)*.5;
	      const wx=m[0]*x+m[4]*y+m[8]*z+m[12], wy=m[1]*x+m[5]*y+m[9]*z+m[13], wz=m[2]*x+m[6]*y+m[10]*z+m[14];
	      const rx=Math.abs(m[0])*ex+Math.abs(m[4])*ey+Math.abs(m[8])*ez;
	      const ry=Math.abs(m[1])*ex+Math.abs(m[5])*ey+Math.abs(m[9])*ez;
	      const rz=Math.abs(m[2])*ex+Math.abs(m[6])*ey+Math.abs(m[10])*ez;
	      return { minX:wx-rx, maxX:wx+rx, minY:wy-ry, maxY:wy+ry, minZ:wz-rz, maxZ:wz+rz };
	    }
	    let bounds = null;
	    const world = { x: 0, y: 0, z: 0 };
	    for (let corner = 0; corner < 8; corner += 1) {
	      const x = corner & 1 ? localBounds.maxX : localBounds.minX;
	      const y = corner & 2 ? localBounds.maxY : localBounds.minY;
	      const z = corner & 4 ? localBounds.maxZ : localBounds.minZ;
	      sceneMatrixTransformInto(world, modelMatrix, x, y, z, 4, true);
	      const wx = world.x, wy = world.y, wz = world.z;
	      if (!bounds) {
	        bounds = { minX: wx, minY: wy, minZ: wz, maxX: wx, maxY: wy, maxZ: wz };
	      } else {
	        if (wx < bounds.minX) bounds.minX = wx;
	        if (wy < bounds.minY) bounds.minY = wy;
	        if (wz < bounds.minZ) bounds.minZ = wz;
	        if (wx > bounds.maxX) bounds.maxX = wx;
	        if (wy > bounds.maxY) bounds.maxY = wy;
	        if (wz > bounds.maxZ) bounds.maxZ = wz;
	      }
	    }
	    return bounds;
	  }

  function appendSceneGridToBundle(bundle, width, height) {
    for (let x = 0; x <= width; x += 48) {
      appendSceneLine(bundle, width, height, { x: x, y: 0 }, { x: x, y: height }, "rgba(141, 225, 255, 0.14)", 1);
    }
    for (let y = 0; y <= height; y += 48) {
      appendSceneLine(bundle, width, height, { x: 0, y: y }, { x: width, y: y }, "rgba(141, 225, 255, 0.14)", 1);
    }
  }

  function appendSceneObjectToBundle(bundle, materialLookup, camera, width, height, object, lights, environment, timeSeconds) {
    if (sceneObjectHasTriangleMesh(object)) {
      appendSceneMeshObjectToBundle(bundle, materialLookup, camera, width, height, object, lights, environment, timeSeconds);
      return;
    }
    // Explicit visible:false always wins for the line/surface path too —
    // mirrors sceneMeshObjectEffectivelyInvisible's first check for the
    // triangle-mesh path above. Without this, line-kind objects (helpers,
    // TransformControls gizmo pieces, etc.) ignored `visible` entirely and
    // always rendered regardless of the flag (a latent gap the P7 live-
    // reactive gizmo helper feature depends on being fixed — see
    // syncMountedSceneGizmoHelpers in 20-scene-mount.js).
    if (object && object.visible === false) {
      return;
    }
    const sourceSegments = sceneObjectSegments(object);
    const vertexOffset = bundle.worldPositions.length / 3;
    const material = sceneObjectMaterialProfile(object);
    const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
    const includeLineGeometry = sceneWorldObjectUsesLinePass(object, material);
    let bounds = null;
    let vertexCount = 0;
    if (includeLineGeometry) {
      // Two widths in play here:
      //   - rawLineWidth: 0 when the user didn't set LinesGeometry.Width at
      //     all, positive when they did. Stored as-is in bundle.worldLineWidths
      //     so the WebGL thick-line dispatch only activates on explicit
      //     non-default widths (sceneBundleNeedsThickLines checks > 1) and
      //     legacy wireframe objects keep using gl.LINES.
      //   - objectLineWidth: resolved render width used by appendSceneLine's
      //     per-line record for the Canvas 2D non-world path, which still
      //     expects a positive width value. Falls back to the legacy 1.8px
      //     default when rawLineWidth is zero.
      const rawLineWidth = sceneNumber(object && object.lineWidth, 0);
      const objectLineWidth = rawLineWidth > 0 ? rawLineWidth : 1.8;
      // Map the object's render pass to the 0/1/2 bucket the thick-line
      // draw path uses to group segments by pass. Computed once per object
      // so downstream per-segment pushes are a single integer assignment.
      const objectPassString = sceneWorldObjectRenderPass(object, material);
      const objectPassIndex = objectPassString === "alpha" ? 1 : (objectPassString === "additive" ? 2 : 0);
      // Hoist segment world-space scratches above the loop. Both `fromWorld`
      // and `toWorld` are stable within a single iteration because all
      // downstream consumers (sceneLitColorRGBA, sceneExpandWorldBounds,
      // sceneProjectPoint) read fields inline rather than retaining refs,
      // and appendSceneLine stores the sceneProjectPoint *output* (fresh
      // per call) not the world scratch. Pre-restructure this path built
      // an intermediate worldSegments array with fresh pair objects per
      // segment — 4 allocs per segment × N segments × 60 fps = a lot of
      // GC churn on any line-heavy scene.
      const litPrepared = scenePrepareLitColorRGBA(material, lights, environment);
      const fromWorld = _lineSegmentFromScratch;
      const toWorld = _lineSegmentToScratch;
      for (let index = 0; index < sourceSegments.length; index += 1) {
        const sourceSegment = sourceSegments[index];
        translateScenePointInto(fromWorld, sourceSegment[0] && sourceSegment[0].x, sourceSegment[0] && sourceSegment[0].y, sourceSegment[0] && sourceSegment[0].z, object, timeSeconds);
        translateScenePointInto(toWorld, sourceSegment[1] && sourceSegment[1].x, sourceSegment[1] && sourceSegment[1].y, sourceSegment[1] && sourceSegment[1].z, object, timeSeconds);
        const fromLighting = sceneLitColorRGBAPrepared(litPrepared, fromWorld, sceneObjectWorldNormal(object, sourceSegment[0], timeSeconds));
        const toLighting = sceneLitColorRGBAPrepared(litPrepared, toWorld, sceneObjectWorldNormal(object, sourceSegment[1], timeSeconds));
        bundle.worldPositions.push(fromWorld.x, fromWorld.y, fromWorld.z, toWorld.x, toWorld.y, toWorld.z);
        bundle.worldColors.push(
          fromLighting[0], fromLighting[1], fromLighting[2], fromLighting[3],
          toLighting[0], toLighting[1], toLighting[2], toLighting[3],
        );
        // Keep worldLineWidths in lockstep with each segment pushed into
        // worldPositions. Store rawLineWidth (zero when unset) so the
        // canvas 2D world renderer and the WebGL thick-line dispatch can
        // distinguish "default width" (0 → fall back at read time) from
        // "user explicitly asked for width N" (N > 0 → honor on both paths).
        bundle.worldLineWidths.push(rawLineWidth);
        bundle.worldLineDashes.push(Boolean(material && material.lineDash));
        bundle.worldLineDashSizes.push(sceneNumber(material && material.dashSize, 0));
        bundle.worldLineGapSizes.push(sceneNumber(material && material.gapSize, 0));
        bundle.worldLinePasses.push(objectPassIndex);
        bounds = sceneExpandWorldBounds(bounds, fromWorld);
        bounds = sceneExpandWorldBounds(bounds, toWorld);
        vertexCount += 2;
        const from = sceneProjectPoint(fromWorld, camera, width, height);
        const to = sceneProjectPoint(toWorld, camera, width, height);
        if (!from || !to) continue;
        const stroke = sceneMixRGBA(fromLighting, toLighting);
        stroke[3] = clamp01(stroke[3] * sceneMaterialOpacity(material));
        appendSceneLine(bundle, width, height, from, to, sceneRGBAString(stroke), objectLineWidth, {
          dashed: Boolean(material && material.lineDash),
          dashSize: sceneNumber(material && material.dashSize, 0),
          gapSize: sceneNumber(material && material.gapSize, 0),
        });
      }
    } else if (sceneObjectHasTexturedSurface(object, material)) {
      const corners = scenePlaneSurfaceCorners(object, timeSeconds);
      for (const corner of corners) {
        bounds = sceneExpandWorldBounds(bounds, corner);
      }
    }
    if (vertexCount > 0 || bounds) {
      const depth = sceneBoundsDepthMetrics(bounds, camera, object);
      bundle.objects.push({
        id: object.id,
        kind: object.kind,
        pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
        materialIndex: materialIndex,
        renderPass: sceneWorldObjectRenderPass(object, material),
        _renderPassDerived: (object && object._renderPassDerived) === true,
        vertexOffset: vertexOffset,
        vertexCount: vertexCount,
        static: Boolean(object.static),
        castShadow: Boolean(object.castShadow),
        receiveShadow: Boolean(object.receiveShadow),
        depthWrite: object.depthWrite, overlay: object.overlay, overlayOrder: object.overlayOrder,
        bounds: bounds || SCENE_ZERO_BOUNDS,
        depthNear: depth.near,
        depthFar: depth.far,
        depthCenter: depth.center,
        viewCulled: Boolean(object.viewCulled) || (Boolean(bounds) && (depth.far <= sceneNumber(camera && camera.near, 0.05) || depth.near >= sceneNumber(camera && camera.far, 128))),
      });
      appendSceneSurfaceToBundle(bundle, camera, object, materialIndex, material, bounds, depth, timeSeconds);
    }
  }

  function sceneObjectHasTriangleMesh(object) {
    return Boolean(
      object &&
      object.vertices &&
      object.vertices.positions &&
      typeof object.vertices.count === "number" &&
      object.vertices.count >= 3
    );
  }

  function sceneMeshVertexNormal(vertices, index) {
    return sceneMeshVertexNormalInto({}, vertices, index);
  }

  function sceneMeshVertexNormalInto(out, vertices, index) {
    const offset = index * 3;
    if (!vertices || !vertices.normals || vertices.normals.length < offset + 3) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return out;
    }
    out.x = sceneNumber(vertices.normals[offset], 0);
    out.y = sceneNumber(vertices.normals[offset + 1], 1);
    out.z = sceneNumber(vertices.normals[offset + 2], 0);
    return out;
  }

  function sceneMeshVertexUV(vertices, index) {
    return sceneMeshVertexUVInto({}, vertices, index);
  }

  function sceneMeshVertexUVInto(out, vertices, index) {
    const offset = index * 2;
    if (!vertices || !vertices.uvs || vertices.uvs.length < offset + 2) {
      out.x = 0;
      out.y = 0;
      return out;
    }
    out.x = sceneNumber(vertices.uvs[offset], 0);
    out.y = sceneNumber(vertices.uvs[offset + 1], 0);
    return out;
  }

  function sceneMeshVertexTangent(vertices, index) {
    return sceneMeshVertexTangentInto({}, vertices, index);
  }

  function sceneMeshVertexTangentInto(out, vertices, index) {
    const offset = index * 4;
    if (!vertices || !vertices.tangents || vertices.tangents.length < offset + 4) {
      out.x = 1;
      out.y = 0;
      out.z = 0;
      out.w = 1;
      return out;
    }
    out.x = sceneNumber(vertices.tangents[offset], 1);
    out.y = sceneNumber(vertices.tangents[offset + 1], 0);
    out.z = sceneNumber(vertices.tangents[offset + 2], 0);
    out.w = sceneNumber(vertices.tangents[offset + 3], 1);
    return out;
  }

  function sceneMeshWorldNormal(vertices, index, normalTransform) {
    return sceneMeshWorldNormalInto({}, vertices, index, normalTransform);
  }

  function sceneMeshWorldNormalInto(out, vertices, index, normalTransform) {
    sceneMeshVertexNormalInto(out, vertices, index);
    sceneMatrixTransformInto(out, normalTransform, out.x, out.y, out.z, 3, false);
    return sceneNormalizeDirectionInto(out, out);
  }

  // One bounded scratch serves successive indexed bakes. Float64 preserves
  // the scalar path's precision until the final Float32 output; mesh epochs
  // prevent reuse across poses, source edits, objects or independent mounts.
  let sceneIndexedBakeValues = new Float64Array(0);
  let sceneIndexedBakeSeen = new Uint32Array(0);
  let sceneIndexedBakeEpoch = 0;

  function sceneIndexedMeshBakeScratch(vertices, indexCount) {
    const count = Math.floor(sceneNumber(vertices && vertices.count, 0));
    // Small soups and sparsely indexed meshes cost less on the scalar path.
    // The largest scratch is 8192 * (10 * 8 + 4) = 672 KiB, with no owners.
    if (count <= 0 || count > 8192 || indexCount < 96 || indexCount < count * 2) return null;
    if (sceneIndexedBakeSeen.length < count) {
      let capacity = 128;
      while (capacity < count) capacity *= 2;
      sceneIndexedBakeValues = new Float64Array(capacity * 10);
      sceneIndexedBakeSeen = new Uint32Array(capacity);
    }
    sceneIndexedBakeEpoch = (sceneIndexedBakeEpoch + 1) >>> 0;
    if (sceneIndexedBakeEpoch === 0) {
      sceneIndexedBakeSeen.fill(0);
      sceneIndexedBakeEpoch = 1;
    }
    return { values: sceneIndexedBakeValues, seen: sceneIndexedBakeSeen, epoch: sceneIndexedBakeEpoch, count };
  }

  function sceneMeshBakeIndexedVertexInto(point, normal, tangent, vertices, index, modelMatrix, linearState, scratch) {
    const cacheable = scratch && index < scratch.count;
    const offset = index * 10;
    if (cacheable && scratch.seen[index] === scratch.epoch) {
      const values = scratch.values;
      point.x = values[offset]; point.y = values[offset + 1]; point.z = values[offset + 2];
      normal.x = values[offset + 3]; normal.y = values[offset + 4]; normal.z = values[offset + 5];
      tangent.x = values[offset + 6]; tangent.y = values[offset + 7];
      tangent.z = values[offset + 8]; tangent.w = values[offset + 9];
      return;
    }
    const source = index * 3;
    sceneMatrixTransformInto(point, modelMatrix, vertices.positions[source], vertices.positions[source + 1], vertices.positions[source + 2], 4, true);
    sceneMeshWorldNormalInto(normal, vertices, index, linearState);
    sceneMeshWorldTangentInto(tangent, vertices, index, modelMatrix, normal, linearState[9]);
    if (cacheable) {
      const values = scratch.values;
      values[offset] = point.x; values[offset + 1] = point.y; values[offset + 2] = point.z;
      values[offset + 3] = normal.x; values[offset + 4] = normal.y; values[offset + 5] = normal.z;
      values[offset + 6] = tangent.x; values[offset + 7] = tangent.y;
      values[offset + 8] = tangent.z; values[offset + 9] = tangent.w;
      scratch.seen[index] = scratch.epoch;
    }
  }

  function sceneMeshWorldTangent(vertices, index, modelMatrix, normal, orientation) {
    return sceneMeshWorldTangentInto({}, vertices, index, modelMatrix, normal, orientation);
  }

  function sceneMeshWorldTangentInto(out, vertices, index, modelMatrix, normal, orientation) {
    sceneMeshVertexTangentInto(out, vertices, index);
    const handedness = out.w;
    sceneMatrixTransformInto(out, modelMatrix, out.x, out.y, out.z, 4, false);
    let x = out.x, y = out.y, z = out.z;

    const normalDot = x * normal.x + y * normal.y + z * normal.z;
    x -= normal.x * normalDot;
    y -= normal.y * normalDot;
    z -= normal.z * normalDot;
    let length = Math.sqrt(x * x + y * y + z * z);
    if (length <= 0.000001) {
      if (Math.abs(normal.x) <= Math.abs(normal.y) && Math.abs(normal.x) <= Math.abs(normal.z)) {
        x = 0;
        y = -normal.z;
        z = normal.y;
      } else if (Math.abs(normal.y) <= Math.abs(normal.z)) {
        x = normal.z;
        y = 0;
        z = -normal.x;
      } else {
        x = -normal.y;
        y = normal.x;
        z = 0;
      }
      length = Math.max(0.000001, Math.sqrt(x * x + y * y + z * z));
    }
    out.x = x / length;
    out.y = y / length;
    out.z = z / length;
    out.w = handedness * orientation;
    return out;
  }

  function sceneNormalizeDirection(point) {
    return sceneNormalizeDirectionInto({}, point);
  }

  function sceneNormalizeDirectionInto(out, point) {
    const x = sceneNumber(point && point.x, 0);
    const y = sceneNumber(point && point.y, 0);
    const z = sceneNumber(point && point.z, 0);
    const length = Math.sqrt(x * x + y * y + z * z);
    if (length <= 0.000001) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return out;
    }
    out.x = x / length;
    out.y = y / length;
    out.z = z / length;
    return out;
  }

  function appendSceneMeshWireSegment(bundle, camera, width, height, fromWorld, toWorld, fromLighting, toLighting, lineWidth, passIndex) {
    bundle.worldPositions.push(fromWorld.x, fromWorld.y, fromWorld.z, toWorld.x, toWorld.y, toWorld.z);
    bundle.worldColors.push(
      fromLighting[0], fromLighting[1], fromLighting[2], fromLighting[3],
      toLighting[0], toLighting[1], toLighting[2], toLighting[3],
    );
    bundle.worldLineWidths.push(lineWidth > 0 ? lineWidth : 0);
    bundle.worldLineDashes.push(false);
    bundle.worldLineDashSizes.push(0);
    bundle.worldLineGapSizes.push(0);
    bundle.worldLinePasses.push(passIndex || 0);
    const from = sceneProjectPoint(fromWorld, camera, width, height);
    const to = sceneProjectPoint(toWorld, camera, width, height);
    if (!from || !to) {
      return 2;
    }
    const stroke = sceneMixRGBA(fromLighting, toLighting);
    appendSceneLine(bundle, width, height, from, to, sceneRGBAString(stroke), lineWidth > 0 ? lineWidth : 1.6);
    return 2;
  }

  function sceneMeshObjectEffectivelyInvisible(object, material) {
    if (!object) {
      return false;
    }
    if (object.visible === false) {
      return true;
    }
    if (object.selected) {
      return false;
    }
    if (object._modelHidden) {
      return true;
    }
    if (material && sceneNumber(material.opacity, 1) <= 0.0001 &&
        !sceneMaterialUsesAuthoredMeshShader(material) &&
        !sceneMaterialHasEnabledNumericAlphaCutoff(material)) {
      return true;
    }
    const scaleX = Math.abs(sceneNumber(object.scaleX, sceneNumber(object.scale, 1)));
    const scaleY = Math.abs(sceneNumber(object.scaleY, sceneNumber(object.scale, 1)));
    const scaleZ = Math.abs(sceneNumber(object.scaleZ, sceneNumber(object.scale, 1)));
    return Math.max(scaleX, scaleY, scaleZ) <= 0.0015;
  }

  // sceneMaterialHasEnabledNumericAlphaCutoff reports whether the material
  // carries a normalized numeric alpha cutoff that is considered enabled:
  // finite numbers >= 0 qualify (0 included), while null, undefined, invalid
  // values and unresolved CSS var strings do not.
  function sceneMaterialHasEnabledNumericAlphaCutoff(material) {
    if (!material || typeof material !== "object") {
      return false;
    }
    const cutoff = sceneNormalizeMaterialAlphaCutoff(material.alphaCutoff, null);
    return typeof cutoff === "number" && Number.isFinite(cutoff);
  }

  function sceneMaterialIsSelenaSurface(material) {
    if (!material || typeof material !== "object") {
      return false;
    }
    if (String(material.shaderBackend || "").trim().toLowerCase() !== "selena") {
      return false;
    }
    const layout = material.shaderLayout;
    const abi = layout && layout.surface && layout.surface.abi;
    return Boolean(layout && layout.kind === "surface" && (abi === "selena.surface.v1" || abi === "selena.surface.v2" || abi === "selena.surface.v3"));
  }

  function sceneMaterialUsesAuthoredMeshShader(material) {
    if (!material || typeof material !== "object" || sceneMaterialIsSelenaSurface(material)) {
      return false;
    }
    if (String(material.shaderBackend || "").trim().toLowerCase() === "selena") {
      return true;
    }
    return Boolean(
      typeof material.customVertex === "string" && material.customVertex.trim() ||
      typeof material.customFragment === "string" && material.customFragment.trim() ||
      typeof material.customVertexWGSL === "string" && material.customVertexWGSL.trim() ||
      typeof material.customFragmentWGSL === "string" && material.customFragmentWGSL.trim() ||
      typeof material.shaderSource === "string" && material.shaderSource.trim()
    );
  }

  function sceneMaterialSuppressesGeneratedWireSegments(material) {
    return material && material.shaderBackend === "selena";
  }

  // A default selected mesh should keep looking like the material the author
  // chose. The historical fallback outlined selection by drawing every
  // triangle edge, which exposed cap fans and sphere tessellation as a dense
  // wire cage. Give ordinary PBR materials a restrained self-lit lift instead;
  // authors who explicitly set outlineColor or outlineWidth retain the legacy
  // edge overlay, and explicit wireframe materials remain wireframes.
  function sceneSelectedMaterialProfile(material, object, hasAuthoredOutline) {
    if (!material || !object || !object.selected || hasAuthoredOutline ||
        material.wireframe || sceneMaterialUsesAuthoredMeshShader(material)) {
      return material;
    }
    const currentEmissive = sceneCSSVarReference(material.emissive)
      ? 0
      : sceneFiniteNonnegative(material.emissive, 0);
    const selected = Object.assign({}, material, {
      emissive: sceneFiniteNonnegative(currentEmissive + 0.08, 0),
      shaderData: null,
    });
    selected.key = sceneMaterialProfileKey(selected);
    selected.shaderData = sceneMaterialShaderData(selected);
    return selected;
  }

  // sceneMeshObjectSupportsRetainedBackend reports whether an object may draw
  // from a retained local-space snapshot rather than the CPU world bake.
  // Materials without authored shaders always qualify — unchanged behavior.
  // Authored shaders stay excluded EXCEPT Selena: custom per-vertex float
  // BufferAttributes only survive on the retained immutable snapshot contract,
  // so a Selena material must be able to reach the retained draw path or its
  // declared custom streams could never bind. The static Selena vertex
  // convention feeds pre-baked WORLD-space positions (there is no
  // u_modelMatrix on the static Selena path), so Selena retention is gated to
  // an effectively-identity model transform where local == world and the
  // retained draw is numerically identical to the baked one. CustomMaterial /
  // raw shaderSource authors keep the historical baked fallback semantics.
  function sceneMeshObjectSupportsRetainedBackend(object, material, timeSeconds) {
    if (!sceneMaterialUsesAuthoredMeshShader(material)) {
      return true;
    }
    const backend = String((material && material.shaderBackend) || "").trim().toLowerCase();
    if (backend !== "selena") {
      return false;
    }
    const m = sceneObjectModelMatrix(object, timeSeconds);
    if (!m || m.length !== 16) {
      return false;
    }
    const EPSILON = 0.000001;
    for (let i = 0; i < 16; i += 1) {
      const expected = i % 5 === 0 ? 1 : 0;
      if (!(Math.abs(m[i] - expected) <= EPSILON)) {
        return false;
      }
    }
    return true;
  }

  function sceneMeshHasStableLocalGeometry(bundle, object, vertices, emitWireSegments) {
    const count = Math.max(0, Math.floor(sceneNumber(vertices && vertices.count, 0)));
    const scaleX = sceneNumber(object && object.scaleX, 1);
    const scaleY = sceneNumber(object && object.scaleY, 1);
    const scaleZ = sceneNumber(object && object.scaleZ, 1);
    function hasAttribute(name, tupleSize) {
      const data = vertices && vertices[name];
      return data instanceof Float32Array && data.length >= count * tupleSize;
    }
    return Boolean(
      count > 0 &&
      bundle && bundle.retainedGeometryEnabled === true &&
      vertices && vertices.immutable === true &&
      sceneMeshGeometryRevision(object, vertices) !== null &&
      vertices.dynamic !== true &&
      scaleX > 0.000001 && scaleY > 0.000001 && scaleZ > 0.000001 &&
      !emitWireSegments &&
      !(bundle && Array.isArray(bundle.waterSystems) && bundle.waterSystems.length) &&
      // Both GPU backends apply the full model matrix (and its affine normal
      // transform) to retained geometry. Positive non-uniform scale and
      // unindexed triangle lists therefore stay local for both the colour and
      // shadow passes instead of paying a world-space CPU bake per frame.
      !(object && object.skin) &&
      !(object && object.computedMorph) &&
      !(object && (object.dynamicGeometry || object.geometryDynamic || object.geometryDirty)) &&
      !(vertices && (vertices.dynamic || vertices.dirty || vertices.needsUpdate)) &&
      hasAttribute("positions", 3) &&
      hasAttribute("normals", 3) &&
      hasAttribute("uvs", 2) &&
      hasAttribute("tangents", 4)
    );
  }

  function sceneMeshCanRetainLocalGeometry(bundle, object, material, vertices, emitWireSegments, timeSeconds) {
    return sceneMeshHasStableLocalGeometry(bundle, object, vertices, emitWireSegments) &&
      sceneMeshObjectSupportsRetainedBackend(object, material, timeSeconds);
  }

  function sceneMeshCanCacheWorldBakedGeometry(bundle, object, material, vertices, emitWireSegments, timeSeconds) {
    // A second UV stream is baked per object below, outside the geometry cache.
    return !vertices.uvs1 && sceneMeshHasStableLocalGeometry(bundle, object, vertices, emitWireSegments) &&
      sceneMaterialUsesAuthoredMeshShader(material) &&
      !sceneMeshObjectSupportsRetainedBackend(object, material, timeSeconds);
  }

  function appendSceneMeshObjectToBundle(bundle, materialLookup, camera, width, height, object, lights, environment, timeSeconds) {
    // Explicit visibility wins even over selection. A hidden mesh needs
    // no material validation until it can contribute to the bundle again.
    if (object && object.visible === false) return;
    const vertices = object && object.vertices;
    if (!vertices || !vertices.positions || !vertices.count) {
      return;
    }
    const authoredOutlineColor = object && typeof object.outlineColor === "string"
      ? object.outlineColor.trim()
      : "";
    const authoredOutlineWidth = sceneNumber(object && object.outlineWidth, 0);
    const hasAuthoredOutline = Boolean(object && object.selected && (authoredOutlineColor || authoredOutlineWidth > 0));
    const sourceMaterial = sceneObjectMaterialProfile(object);
    // Custom shaders cannot safely accept the standard-material emissive lift.
    // Preserve their historical generated-edge selection fallback unless the
    // backend already owns its selection treatment (Selena does).
    const needsCustomShaderSelectionEdges = Boolean(
      object && object.selected && !hasAuthoredOutline &&
      sceneMaterialUsesAuthoredMeshShader(sourceMaterial) &&
      !sceneMaterialSuppressesGeneratedWireSegments(sourceMaterial)
    );
    const emitsSelectionEdges = hasAuthoredOutline || needsCustomShaderSelectionEdges;
    const material = sceneSelectedMaterialProfile(sourceMaterial, object, emitsSelectionEdges);
    if (sceneMeshObjectEffectivelyInvisible(object, material)) {
      return;
    }
    const resourceOwner = object.resourceOwner || object;
    const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
    const outlineColor = emitsSelectionEdges ? (authoredOutlineColor || "#facc15") : "";
    const outlineWidth = emitsSelectionEdges ? Math.max(2, authoredOutlineWidth || 3) : 0;
    const outlineLighting = outlineColor ? sceneColorRGBA(outlineColor, [1, 0.8, 0.15, 1]) : null;
    const objectPassString = sceneWorldObjectRenderPass(object, material);
    const objectPassIndex = objectPassString === "alpha" ? 1 : (objectPassString === "additive" ? 2 : 0);
    const emitWireSegments = !sceneMaterialSuppressesGeneratedWireSegments(material) && Boolean(material && material.wireframe || outlineWidth > 0 || bundle.meshWireframeFallback);
    const geometryRevision = sceneMeshGeometryRevision(object, vertices);
    if (bundle && bundle.retainedGeometryTelemetry) {
      bundle.retainedGeometryTelemetry.eligible += 1;
    }
    // bundle.worldMeshColors is a CPU-baked per-vertex LIT color (ambient +
    // sky/ground + every scene light, via sceneLitColorRGBA) that historically
    // fed the legacy immediate-mode WebGL mesh fallback
    // (renderSceneWebGLMeshObject, reached only through
    // renderSceneWebGLWorldBundle when the bundle also carries world LINE
    // segments -- e.g. a debug grid or gizmo helper -- AND the object's
    // material has no texture). Neither the modern WebGL2 PBR path
    // (drawPBRObjectList/buildPBRDrawList in 16-scene-webgl.js) nor the
    // WebGPU renderer (16a-scene-webgpu.js) ever reads worldMeshColors --
    // both compute lighting in the GPU fragment shader from
    // worldMeshPositions/Normals/UVs/Tangents instead (grep confirms zero
    // references in either file). Computing the full per-vertex analytic
    // light loop for every triangle corner of every mesh object, every
    // frame, was therefore pure waste for the overwhelming majority of
    // scenes: a duck/torus-class glTF or procedural mesh with 10k+ vertices
    // paid tens of milliseconds/frame in sceneLitColorRGBA (regex-based hex
    // color parsing + a light-array loop, repeated per triangle corner) for
    // an array nothing on the hot render path ever reads -- see the
    // water-parity/p5-duck PR description for the profiled evidence (~30%+
    // of total CPU time, capping a 12k-vertex glTF object's frame rate at
    // ~1/4 of an equivalent low-poly object's).
    //
    // The one case where the computed lighting genuinely matters: wire
    // segments (wireframe fill or an explicit/custom-shader selection outline,
    // appendSceneMeshWireSegment below) ARE drawn through the shared
    // world-line path both backends actually render, so `lighting` is still
    // computed with full fidelity whenever emitWireSegments is true. In the
    // (far more common) non-wireframe case, worldMeshColors gets the
    // material's flat base color instead -- computed ONCE per object here,
    // not per vertex corner -- which keeps the rare legacy fallback's output
    // plausible without paying per-vertex lighting cost nothing displays.
    if (object._crowdSkin) {
      const modelMatrix = sceneObjectModelMatrix(object, timeSeconds);
      const motion = object._crowdMotion;
      const bounds = motion ? motion.bounds : sceneTransformMeshBounds(object._crowdSkin.bounds, modelMatrix);
      const depth = sceneBoundsDepthMetrics(bounds, camera, object);
      const meshRecord = { id: object.id, kind: object.kind, materialIndex, renderPass: objectPassString,
        static: false, castShadow: Boolean(object.castShadow), receiveShadow: Boolean(object.receiveShadow),
        staticShadow: object.staticShadow === true,
        planarReflection: object.planarReflection !== false,
        depthWrite: object.depthWrite, bounds, depthNear: depth.near, depthFar: depth.far, depthCenter: depth.center,
        viewCulled: false, doubleSided: Boolean(object.doubleSided), skin: null, _crowdSkin: object._crowdSkin,
        _crowdMotion: motion || null,
        vertices, directVertices: true, retainedGeometry: true, resourceOwner, geometryRevision: 0,
        modelMatrix, vertexOffset: 0, vertexCount: vertices.count };
      sceneStampRetainedMeshCSSInput(meshRecord, resourceOwner);
      bundle.meshObjects.push(meshRecord);
      bundle.retainedMeshObjectCount += 1;
      bundle.retainedMeshVertexCount += vertices.count;
      bundle.retainedGeometryTelemetry.retained += 1;
      return;
    }
    if (object.skin && vertices.joints && vertices.weights) {
      const bounds = vertices._skinnedLocalBounds || object.bounds || { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 2, maxZ: 1 };
      // Joint uniforms animate a fixed bind snapshot. Retain only explicitly
      // immutable, revisioned streams; morph and authored mutable geometry
      // must still be hashed and uploaded after their contents change.
      const retained = Boolean(bundle.retainedGeometryEnabled && vertices.immutable === true &&
        geometryRevision !== null && vertices.dynamic !== true &&
        !object.computedMorph && !(object._morphAnim && !object._morphAnim.skinned) && !object._nodeAnimLive &&
        !(object.dynamicGeometry || object.geometryDynamic || object.geometryDirty) &&
        !(vertices.dirty || vertices.needsUpdate));
      const meshRecord = {
        id: object.id,
        kind: object.kind,
        pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
        materialIndex: materialIndex,
        renderPass: objectPassString,
        _renderPassDerived: (object && object._renderPassDerived) === true,
        texture: material && typeof material.texture === "string" ? material.texture : (typeof object.texture === "string" ? object.texture : ""),
        static: false,
        castShadow: Boolean(object.castShadow),
        receiveShadow: Boolean(object.receiveShadow),
        staticShadow: object.staticShadow === true,
        planarReflection: object.planarReflection !== false,
        depthWrite: object.depthWrite, overlay: object.overlay, overlayOrder: object.overlayOrder,
        bounds: bounds,
        depthNear: 0,
        depthFar: 0,
        depthCenter: 0,
        viewCulled: false,
        doubleSided: Boolean(object.doubleSided),
        skin: object.skin,
        vertices: vertices,
        directVertices: true,
        retainedGeometry: retained,
        // This record is rebuilt every frame; the scene object behind it is
        // not. Renderers key per-object GPU state (the skin output buffer and
        // its bind group, TAA history) on resourceOwner, retained or not.
        resourceOwner: resourceOwner,
        geometryRevision: retained ? geometryRevision : undefined,
        modelMatrix: sceneObjectModelMatrix(object, timeSeconds),
        vertexOffset: 0,
        vertexCount: Math.max(0, Math.floor(sceneNumber(vertices.count, 0))),
      };
      if (retained) {
        sceneStampRetainedMeshCSSInput(meshRecord, resourceOwner);
        bundle.retainedMeshObjectCount += 1;
        bundle.retainedMeshVertexCount += meshRecord.vertexCount;
        bundle.retainedGeometryTelemetry.retained += 1;
      }
      bundle.meshObjects.push(meshRecord);
      return;
    }
    if (sceneMeshCanRetainLocalGeometry(bundle, object, material, vertices, emitWireSegments, timeSeconds)) {
      const modelMatrix = sceneObjectModelMatrix(object, timeSeconds);
      const localBounds = sceneMeshLocalBounds(vertices, geometryRevision);
      const bounds = sceneTransformMeshBounds(localBounds, modelMatrix);
      if (bounds) {
        const vertexCount = Math.max(0, Math.floor(sceneNumber(vertices.count, 0)));
        const depth = sceneBoundsDepthMetrics(bounds, camera, object);
        const meshRecord = {
          id: object.id,
          kind: object.kind,
          pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
          materialIndex: materialIndex,
          renderPass: objectPassString,
          _renderPassDerived: (object && object._renderPassDerived) === true,
          texture: material && typeof material.texture === "string" ? material.texture : (typeof object.texture === "string" ? object.texture : ""),
          static: Boolean(object.static),
          cut: object.cutaway || null,
          castShadow: Boolean(object.castShadow),
          receiveShadow: Boolean(object.receiveShadow),
          staticShadow: object.staticShadow === true,
          planarReflection: object.planarReflection !== false,
          depthWrite: object.depthWrite, overlay: object.overlay, overlayOrder: object.overlayOrder,
          bounds,
          depthNear: depth.near,
          depthFar: depth.far,
          depthCenter: depth.center,
          viewCulled: Boolean(object.viewCulled) || sceneBoundsViewCulled(bounds, camera, object),
          shadowCulled: Boolean(object.viewCulled),
          doubleSided: Boolean(object.doubleSided),
          skin: null,
          vertices,
          directVertices: true,
          retainedGeometry: true,
          resourceOwner,
          geometryRevision,
          modelMatrix,
          vertexOffset: 0,
          vertexCount,
        };
        sceneStampRetainedMeshCSSInput(meshRecord, resourceOwner);
        bundle.meshObjects.push(meshRecord);
        bundle.retainedMeshObjectCount += 1;
        bundle.retainedMeshVertexCount += vertexCount;
        bundle.retainedGeometryTelemetry.retained += 1;
        return;
      }
    }
    if (bundle && bundle.retainedGeometryTelemetry) {
      bundle.retainedGeometryTelemetry.fallback += 1;
    }
    const flatMeshColor = emitWireSegments ? null : sceneColorRGBA(material && material.color, [0.55, 0.88, 1, 1]);
    const wireVertexOffset = bundle.worldPositions.length / 3;
    const meshVertexOffset = bundle.worldMeshPositions.length / 3;
    let wireVertexCount = 0;
    let meshVertexCount = 0;
    let bounds = null;

    const points = _meshTrianglePoints;
    const positions = vertices.positions;
    const modelMatrix = sceneObjectModelMatrix(object, timeSeconds);
    // Indexed geometry keeps its authored triangle order: dereference the index
    // list while baking so the world soup, wire segments, and picking all see
    // exactly the triangles the author wrote. Unindexed geometry iterates the
    // flat stream unchanged.
    const authoredIndices = vertices.indices instanceof Uint32Array &&
      vertices.indices.length >= 3 &&
      vertices.indices.length % 3 === 0
      ? vertices.indices
      : null;
    const drawnTriangleCount = authoredIndices ? authoredIndices.length : vertices.count;
    const bakedVertexCount = Math.floor(drawnTriangleCount / 3) * 3;
    const cacheEligible = sceneMeshCanCacheWorldBakedGeometry(
      bundle, object, material, vertices, emitWireSegments, timeSeconds);
    const cachedGeometry = cacheEligible
      ? sceneWorldBakedGeometryCacheLookup(object, vertices, geometryRevision, modelMatrix)
      : null;
    const cachedView = cachedGeometry && bundle.worldBakedAttributeViewsEnabled &&
      (!vertices.attributes || Object.keys(vertices.attributes).length === 0);
    if (!cachedView) {
      const pending = bundle.worldMeshPositions.pendingObjects;
      if (pending) {
        bundle.worldMeshPositions.pendingObjects = null;
        sceneReserveBakedObjectAttributes(bundle, pending);
      }
      sceneReserveWorldMeshAttributes(bundle, bakedVertexCount);
    }
    if (!cacheEligible) sceneDropWorldBakedGeometryCache(object);
    // Occlusion and emissive maps on TEXCOORD_1 read this per-object stream. It
    // follows the same corner order as the world stream: index dereference and
    // the mirrored-winding swap. The renderers bind it with the object.
    const uvs1Out = !cachedGeometry && vertices.uvs1 ? new Float32Array(bakedVertexCount * 2) : null;
    if (cachedGeometry) {
      // Cached attributes already have the final Float32 representation.
      // Backends without direct world views receive their own aggregate copy.
      // Direct views share only immutable snapshots, so later transforms
      // cannot mutate a previously completed frame.
      if (!cachedView) {
        sceneAppendFloat32Stream(bundle.worldMeshPositions, cachedGeometry.positions);
        sceneAppendFloat32Stream(bundle.worldMeshNormals, cachedGeometry.normals);
        sceneAppendFloat32Stream(bundle.worldMeshUVs, cachedGeometry.uvs);
        sceneAppendFloat32Stream(bundle.worldMeshTangents, cachedGeometry.tangents);
      }
      meshVertexCount = cachedGeometry.vertexCount;
      bounds = {
        minX: cachedGeometry.bounds.minX, minY: cachedGeometry.bounds.minY, minZ: cachedGeometry.bounds.minZ,
        maxX: cachedGeometry.bounds.maxX, maxY: cachedGeometry.bounds.maxY, maxZ: cachedGeometry.bounds.maxZ,
      };
    } else {
      // World-baked fallback attributes are consumed as scalars within this
      // invocation. Keep the scratch lifetime local to the mesh: twelve fixed
      // objects/arrays replace eighteen transient objects per triangle without
      // sharing mutable state between independent meshes or bundle builds.
      const normals = [{ x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 0 }];
      const uvs = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }];
      const tangents = [
        { x: 1, y: 0, z: 0, w: 1 },
        { x: 1, y: 0, z: 0, w: 1 },
        { x: 1, y: 0, z: 0, w: 1 },
      ];
      const bakeLinearState = sceneObjectMeshBakeLinearState(object, modelMatrix);
      const reverseWinding = bakeLinearState[9] < 0;
      const indexedScratch = authoredIndices ? sceneIndexedMeshBakeScratch(vertices, drawnTriangleCount) : null;
      const capture = cacheEligible && sceneCanCaptureWorldBakedGeometry(bakedVertexCount)
        ? {
          positions: new Float32Array(bakedVertexCount * 3),
          normals: new Float32Array(bakedVertexCount * 3),
          uvs: new Float32Array(bakedVertexCount * 2),
          tangents: new Float32Array(bakedVertexCount * 4),
        }
        : null;
      const litPrepared = emitWireSegments ? scenePrepareLitColorRGBA(material, lights, environment) : null;
      for (let tri = 0; tri + 2 < drawnTriangleCount; tri += 3) {
        // Translate the three triangle vertices directly from the raw
        // positions Float32Array into hoisted scratch points, skipping the
        // intermediate sceneMeshVertexPoint object allocation (was 3 extra
        // allocs per triangle). points[] itself is the shared
        // _meshTrianglePoints module scratch — all downstream consumers
        // (lighting computation, mesh buffer push loop, three wire segment
        // calls) read fields inline before the next iteration clobbers
        // them, so the scratch is stable within each triangle.
        // A negative determinant reverses the rasterizer's front-face sense.
        // Swap vertices 1 and 2 while baking so every backend can keep its fixed
        // CCW front-face contract. UVs, normals, and tangents use the same source
        // order below, preserving picking interpolation and triangle identity.
        const base0 = authoredIndices ? authoredIndices[tri] : tri;
        const base1 = authoredIndices ? authoredIndices[tri + 1] : tri + 1;
        const base2 = authoredIndices ? authoredIndices[tri + 2] : tri + 2;
        const source0 = base0;
        const source1 = reverseWinding ? base2 : base1;
        const source2 = reverseWinding ? base1 : base2;
        const tri0 = source0 * 3;
        const tri1 = source1 * 3;
        const tri2 = source2 * 3;
        if (indexedScratch) {
          sceneMeshBakeIndexedVertexInto(points[0], normals[0], tangents[0], vertices, source0, modelMatrix, bakeLinearState, indexedScratch);
          sceneMeshBakeIndexedVertexInto(points[1], normals[1], tangents[1], vertices, source1, modelMatrix, bakeLinearState, indexedScratch);
          sceneMeshBakeIndexedVertexInto(points[2], normals[2], tangents[2], vertices, source2, modelMatrix, bakeLinearState, indexedScratch);
        } else {
          sceneMatrixTransformInto(points[0], modelMatrix, positions[tri0], positions[tri0 + 1], positions[tri0 + 2], 4, true);
          sceneMatrixTransformInto(points[1], modelMatrix, positions[tri1], positions[tri1 + 1], positions[tri1 + 2], 4, true);
          sceneMatrixTransformInto(points[2], modelMatrix, positions[tri2], positions[tri2 + 1], positions[tri2 + 2], 4, true);
          sceneMeshWorldNormalInto(normals[0], vertices, source0, bakeLinearState);
          sceneMeshWorldNormalInto(normals[1], vertices, source1, bakeLinearState);
          sceneMeshWorldNormalInto(normals[2], vertices, source2, bakeLinearState);
          sceneMeshWorldTangentInto(tangents[0], vertices, source0, modelMatrix, normals[0], bakeLinearState[9]);
          sceneMeshWorldTangentInto(tangents[1], vertices, source1, modelMatrix, normals[1], bakeLinearState[9]);
          sceneMeshWorldTangentInto(tangents[2], vertices, source2, modelMatrix, normals[2], bakeLinearState[9]);
        }
        // Full per-vertex analytic lighting is only computed when its result
        // is actually visible (wire segments) -- see flatMeshColor's comment
        // above. Otherwise reuse the one flat base color computed once for
        // the whole object; worldMeshColors' only consumer (the legacy
        // untextured-WebGL fallback) doesn't need per-vertex fidelity.
        const lighting = emitWireSegments
          ? [
            sceneLitColorRGBAPrepared(litPrepared, points[0], normals[0]),
            sceneLitColorRGBAPrepared(litPrepared, points[1], normals[1]),
            sceneLitColorRGBAPrepared(litPrepared, points[2], normals[2]),
          ]
          : null;
        sceneMeshVertexUVInto(uvs[0], vertices, source0);
        sceneMeshVertexUVInto(uvs[1], vertices, source1);
        sceneMeshVertexUVInto(uvs[2], vertices, source2);
        if (uvs1Out) {
          const u1 = vertices.uvs1;
          const o1 = meshVertexCount * 2;
          uvs1Out[o1] = u1[source0 * 2]; uvs1Out[o1 + 1] = u1[source0 * 2 + 1];
          uvs1Out[o1 + 2] = u1[source1 * 2]; uvs1Out[o1 + 3] = u1[source1 * 2 + 1];
          uvs1Out[o1 + 4] = u1[source2 * 2]; uvs1Out[o1 + 5] = u1[source2 * 2 + 1];
        }

        for (let index = 0; index < 3; index += 1) {
          const point = points[index];
          const normal = normals[index];
          const uv = uvs[index];
          const tangent = tangents[index];
          const color = lighting ? lighting[index] : flatMeshColor;
          sceneAppendFloat32Triple(bundle.worldMeshPositions, point.x, point.y, point.z);
          if (lighting) sceneAppendFloat32Quad(bundle.worldMeshColors, color[0], color[1], color[2], color[3]);
          sceneAppendFloat32Triple(bundle.worldMeshNormals, normal.x, normal.y, normal.z);
          sceneAppendFloat32Pair(bundle.worldMeshUVs, uv.x, uv.y);
          sceneAppendFloat32Quad(bundle.worldMeshTangents, tangent.x, tangent.y, tangent.z, tangent.w);
          if (capture) {
            const positionOffset = meshVertexCount * 3;
            const uvOffset = meshVertexCount * 2;
            const tangentOffset = meshVertexCount * 4;
            capture.positions[positionOffset] = point.x;
            capture.positions[positionOffset + 1] = point.y;
            capture.positions[positionOffset + 2] = point.z;
            capture.normals[positionOffset] = normal.x;
            capture.normals[positionOffset + 1] = normal.y;
            capture.normals[positionOffset + 2] = normal.z;
            capture.uvs[uvOffset] = uv.x;
            capture.uvs[uvOffset + 1] = uv.y;
            capture.tangents[tangentOffset] = tangent.x;
            capture.tangents[tangentOffset + 1] = tangent.y;
            capture.tangents[tangentOffset + 2] = tangent.z;
            capture.tangents[tangentOffset + 3] = tangent.w;
          }
          bounds = sceneExpandWorldBounds(bounds, point);
          meshVertexCount += 1;
        }

        if (emitWireSegments) {
          const line0 = outlineLighting || lighting[0];
          const line1 = outlineLighting || lighting[1];
          const line2 = outlineLighting || lighting[2];
          wireVertexCount += appendSceneMeshWireSegment(bundle, camera, width, height, points[0], points[1], line0, line1, outlineWidth, objectPassIndex);
          wireVertexCount += appendSceneMeshWireSegment(bundle, camera, width, height, points[1], points[2], line1, line2, outlineWidth, objectPassIndex);
          wireVertexCount += appendSceneMeshWireSegment(bundle, camera, width, height, points[2], points[0], line2, line0, outlineWidth, objectPassIndex);
        }
      }
      if (capture && bounds && meshVertexCount === bakedVertexCount) {
        sceneStoreWorldBakedGeometryCache(
          object, vertices, geometryRevision, modelMatrix, capture, bounds);
      }
    }

    // Flat color follows the live material on both cold bakes and cache hits.
    // Wire lighting remains per vertex; ordinary fills need one repeated tuple.
    if (!emitWireSegments && !cachedView) {
      sceneAppendFloat32RepeatedQuad(bundle.worldMeshColors, meshVertexCount,
        flatMeshColor[0], flatMeshColor[1], flatMeshColor[2], flatMeshColor[3]);
    }
    if (!bounds || meshVertexCount <= 0) {
      return;
    }
    const depth = sceneBoundsDepthMetrics(bounds, camera, object);
    const shared = {
      id: object.id,
      kind: object.kind,
      pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
      materialIndex: materialIndex,
      renderPass: objectPassString,
      _renderPassDerived: (object && object._renderPassDerived) === true,
      texture: material && typeof material.texture === "string" ? material.texture : (typeof object.texture === "string" ? object.texture : ""),
      static: Boolean(object.static),
      cut: object.cutaway || null,
      castShadow: Boolean(object.castShadow),
      receiveShadow: Boolean(object.receiveShadow),
      staticShadow: object.staticShadow === true,
      planarReflection: object.planarReflection !== false,
      depthWrite: object.depthWrite, overlay: object.overlay, overlayOrder: object.overlayOrder,
      bounds: bounds,
      // These bounds cover the emitted world-space triangle soup. Consumers
      // can round its extrema to Float32 instead of rescanning every vertex.
      _worldBakedBounds: true,
      // Retain the transform for physics using the original indexed mesh.
      // modelMatrix itself would double-transform baked render vertices.
      _worldBakedMatrix: modelMatrix,
      depthNear: depth.near,
      depthFar: depth.far,
      depthCenter: depth.center,
      viewCulled: Boolean(object.viewCulled) || sceneBoundsViewCulled(bounds, camera, object),
      shadowCulled: Boolean(object.viewCulled),
      doubleSided: Boolean(object.doubleSided),
      skin: object.skin,
      vertices: vertices,
      computedMorph: object.computedMorph || null,
    };
    if (wireVertexCount > 0) {
      bundle.objects.push(Object.assign({}, shared, {
        vertexOffset: wireVertexOffset,
        vertexCount: wireVertexCount,
      }));
    }
    const meshRecord = Object.assign({}, shared, {
      vertexOffset: meshVertexOffset,
      vertexCount: meshVertexCount,
    });
    if (uvs1Out) meshRecord.uvs1 = meshVertexCount * 2 === uvs1Out.length ? uvs1Out : uvs1Out.subarray(0, meshVertexCount * 2);
    if (cachedView) {
      // These vertices already include the authored transform, index expansion
      // and mirrored winding. Use the ordinary direct draw contract with an
      // identity model matrix; do not copy them into this frame's streams.
      Object.assign(meshRecord, {
        vertices: cachedGeometry.upload.vertices,
        directVertices: true,
        retainedGeometry: true,
        geometryRevision: 0,
        resourceOwner: cachedGeometry.upload,
        modelMatrix: SCENE_IDENTITY_MAT4,
        vertexOffset: 0,
      });
      bundle.retainedMeshObjectCount += 1;
      bundle.retainedMeshVertexCount += meshVertexCount;
      bundle.retainedGeometryTelemetry.fallback -= 1;
      bundle.retainedGeometryTelemetry.retained += 1;
    }
    if (cachedGeometry && cachedGeometry.upload) {
      // A cold pose keeps streaming. Admit only an unchanged cache hit so
      // animated meshes do not allocate replacement GPU buffers each frame.
      // Keep GPU bookkeeping out of exported/serialized bundle snapshots.
      Object.defineProperty(meshRecord, "_worldBakedUpload", { value: cachedGeometry.upload });
    }
    bundle.meshObjects.push(meshRecord);
    bundle.worldBakedMeshObjectCount += 1;
    bundle.worldBakedMeshVertexCount += meshVertexCount;
  }

  function sceneObjectHasTexturedSurface(object, material) {
    return Boolean(
      object &&
      object.kind === "plane" &&
      material &&
      typeof material.texture === "string" &&
      material.texture.trim() !== "",
    );
  }


  function appendSceneSurfaceToBundle(bundle, camera, object, materialIndex, material, bounds, depthMetrics, timeSeconds) {
    if (!sceneObjectHasTexturedSurface(object, material)) {
      return;
    }
    bundle.surfaces.push({
      id: object.id,
      kind: object.kind,
      materialIndex: materialIndex,
      renderPass: sceneWorldObjectRenderPass(object, material),
      _renderPassDerived: (object && object._renderPassDerived) === true,
      static: Boolean(object.static),
      positions: scenePlaneSurfacePositions(scenePlaneSurfaceCorners(object, timeSeconds)),
      uv: scenePlaneSurfaceUVs(),
      vertexCount: 6,
      bounds: bounds,
      depthNear: depthMetrics.near,
      depthFar: depthMetrics.far,
      depthCenter: depthMetrics.center,
      viewCulled: Boolean(object.viewCulled) || sceneBoundsViewCulled(bounds, camera, object),
    });
  }

  function sceneLabelPoint(label, timeSeconds) {
    const offset = sceneLabelOffset(label, timeSeconds);
    const point = {
      x: label.x + offset.x,
      y: label.y + offset.y,
      z: label.z + offset.z,
    };
    if (label._groupParentMatrix) sceneMatrixTransformInto(point,label._groupParentMatrix,point.x,point.y,point.z,4,true);
    return point;
  }

  function sceneLabelOffset(label, timeSeconds) {
    if (!label || (!label.shiftX && !label.shiftY && !label.shiftZ)) {
      return { x: 0, y: 0, z: 0 };
    }
    const angle = sceneNumber(label.driftPhase, 0) + timeSeconds * sceneNumber(label.driftSpeed, 0);
    return {
      x: Math.cos(angle) * sceneNumber(label.shiftX, 0),
      y: Math.sin(angle * 0.82 + sceneNumber(label.driftPhase, 0) * 0.35) * sceneNumber(label.shiftY, 0),
      z: Math.sin(angle) * sceneNumber(label.shiftZ, 0),
    };
  }

  function sceneSpritePoint(sprite, timeSeconds) {
    const offset = sceneSpriteOffset(sprite, timeSeconds);
    const point = {
      x: sceneNumber(sprite && sprite.x, 0) + offset.x,
      y: sceneNumber(sprite && sprite.y, 0) + offset.y,
      z: sceneNumber(sprite && sprite.z, 0) + offset.z,
    };
    if (sprite._groupParentMatrix) sceneMatrixTransformInto(point,sprite._groupParentMatrix,point.x,point.y,point.z,4,true);
    return point;
  }

  function sceneSpriteOffset(sprite, timeSeconds) {
    if (!sprite || (!sprite.shiftX && !sprite.shiftY && !sprite.shiftZ)) {
      return { x: 0, y: 0, z: 0 };
    }
    const angle = sceneNumber(sprite.driftPhase, 0) + timeSeconds * sceneNumber(sprite.driftSpeed, 0);
    return {
      x: Math.cos(angle) * sceneNumber(sprite.shiftX, 0),
      y: Math.sin(angle * 0.82 + sceneNumber(sprite.driftPhase, 0) * 0.35) * sceneNumber(sprite.shiftY, 0),
      z: Math.sin(angle) * sceneNumber(sprite.shiftZ, 0),
    };
  }

  function sceneProjectedSpriteSize(camera, width, height, sprite, depth) {
    if (depth <= 0) {
      return { width: 0, height: 0 };
    }
    const normalizedCamera = sceneRenderCamera(camera);
    if (normalizedCamera.kind === "orthographic") {
      const bounds = sceneOrthographicBounds(normalizedCamera, width, height);
      const spanX = Math.max(0.000001, bounds.right - bounds.left);
      const spanY = Math.max(0.000001, bounds.top - bounds.bottom);
      const scale = Math.max(0.05, sceneNumber(sprite && sprite.scale, 1));
      const worldWidth = Math.max(0.05, sceneNumber(sprite && sprite.width, 1.25));
      const worldHeight = Math.max(0.05, sceneNumber(sprite && sprite.height, worldWidth));
      return {
        width: Math.max(1, worldWidth * scale * (width / spanX)),
        height: Math.max(1, worldHeight * scale * (height / spanY)),
      };
    }
    const focal = (Math.min(width, height) / 2) / Math.tan((normalizedCamera.fov * Math.PI) / 360);
    const scale = Math.max(0.05, sceneNumber(sprite && sprite.scale, 1));
    const worldWidth = Math.max(0.05, sceneNumber(sprite && sprite.width, 1.25));
    const worldHeight = Math.max(0.05, sceneNumber(sprite && sprite.height, worldWidth));
    return {
      width: Math.max(1, (worldWidth * scale * focal) / depth),
      height: Math.max(1, (worldHeight * scale * focal) / depth),
    };
  }

  function appendSceneLabelToBundle(bundle, camera, width, height, label, timeSeconds) {
    const point = sceneLabelPoint(label, timeSeconds);
    const projected = sceneProjectPoint(point, camera, width, height);
    if (!projected) {
      return;
    }

    const marginX = Math.max(24, sceneNumber(label.maxWidth, 180));
    const marginY = Math.max(24, sceneNumber(label.lineHeight, 18) * 2);
    if (projected.x < -marginX || projected.x > width + marginX || projected.y < -marginY || projected.y > height + marginY) {
      return;
    }

    bundle.labels.push({
      id: label.id,
      text: label.text,
      className: label.className,
      position: { x: projected.x, y: projected.y },
      depth: projected.depth,
      priority: sceneNumber(label.priority, 0),
      maxWidth: sceneNumber(label.maxWidth, 180),
      maxLines: Math.max(0, Math.floor(sceneNumber(label.maxLines, 0))),
      overflow: normalizeTextLayoutOverflow(label.overflow),
      font: label.font,
      lineHeight: sceneNumber(label.lineHeight, 18),
      color: label.color,
      background: label.background,
      borderColor: label.borderColor,
      offsetX: sceneNumber(label.offsetX, 0),
      offsetY: sceneNumber(label.offsetY, -14),
      anchorX: sceneNumber(label.anchorX, 0.5),
      anchorY: sceneNumber(label.anchorY, 1),
      collision: normalizeSceneLabelCollision(label.collision),
      occlude: Boolean(label.occlude),
      whiteSpace: normalizeSceneLabelWhiteSpace(label.whiteSpace),
      textAlign: normalizeSceneLabelAlign(label.textAlign),
    });
  }

  function appendSceneSpriteToBundle(bundle, camera, width, height, sprite, timeSeconds) {
    const point = sceneSpritePoint(sprite, timeSeconds);
    const projected = sceneProjectPoint(point, camera, width, height);
    if (!projected) {
      return;
    }
    const size = sceneProjectedSpriteSize(camera, width, height, sprite, projected.depth);
    if (size.width <= 0 || size.height <= 0) {
      return;
    }
    const marginX = Math.max(24, size.width);
    const marginY = Math.max(24, size.height);
    if (projected.x < -marginX || projected.x > width + marginX || projected.y < -marginY || projected.y > height + marginY) {
      return;
    }
    bundle.sprites.push({
      id: sprite.id,
      src: sprite.src,
      className: sprite.className,
      position: { x: projected.x, y: projected.y },
      // world and scale exist for the ray pick. sceneRaycastPickPoints in
      // 17-scene-input.js tests a sprite as a sphere at its world point, scaled
      // like spriteRadiusScale does in scene/raycast.go. `position` above is
      // already projected to screen pixels, so it cannot serve. `point` is the
      // object sceneSpritePoint just returned, so this stores it rather than
      // allocating a second one.
      world: point,
      scale: sceneNumber(sprite.scale, 1),
      depth: projected.depth,
      priority: sceneNumber(sprite.priority, 0),
      width: size.width,
      height: size.height,
      opacity: clamp01(sceneNumber(sprite.opacity, 1)),
      offsetX: sceneNumber(sprite.offsetX, 0),
      offsetY: sceneNumber(sprite.offsetY, 0),
      anchorX: sceneNumber(sprite.anchorX, 0.5),
      anchorY: sceneNumber(sprite.anchorY, 0.5),
      occlude: Boolean(sprite.occlude),
      fit: normalizeSceneSpriteFit(sprite.fit),
    });
  }

  function sceneHTMLPerspectiveCorners(entry, camera, width, height, timeSeconds, position) {
    const sw = sceneNumber(entry && entry.surfaceWidth, 0), sh = sceneNumber(entry && entry.surfaceHeight, 0);
    if (sw <= 0 || sh <= 0) return null;
    const t = sceneNumber(timeSeconds, 0), rx = sceneNumber(entry.rotationX, 0) + sceneNumber(entry.spinX, 0) * t;
    const ry = sceneNumber(entry.rotationY, 0) + sceneNumber(entry.spinY, 0) * t, rz = sceneNumber(entry.rotationZ, 0) + sceneNumber(entry.spinZ, 0) * t;
    const origin = position && typeof position === "object" ? position : { x: sceneNumber(entry.x, 0), y: sceneNumber(entry.y, 0), z: sceneNumber(entry.z, 0) };
    const hw = sw / 2, hh = sh / 2;
    return [
      { x: -hw, y: hh, z: 0 }, { x: hw, y: hh, z: 0 },
      { x: -hw, y: -hh, z: 0 }, { x: hw, y: -hh, z: 0 },
    ].map(function(local) {
      const rotated = sceneRotatePoint(local, rx, ry, rz);
      if (entry._groupParentMatrix) sceneMatrixTransformInto(rotated,entry._groupParentMatrix,rotated.x,rotated.y,rotated.z,4,false);
      return sceneProjectPoint({ x: origin.x + rotated.x, y: origin.y + rotated.y, z: origin.z + rotated.z }, camera, width, height);
    });
  }

  function appendSceneHTMLToBundle(bundle, materialLookup, camera, width, height, entry, timeSeconds) {
    const mode = normalizeSceneHTMLMode(entry.mode, "dom");
    const perspective = mode === "dom" && Boolean(entry.perspective);
    const point = sceneSpritePoint(entry, timeSeconds);
    const projected = sceneProjectPoint(point, camera, width, height);
    const perspectiveCorners = perspective ? sceneHTMLPerspectiveCorners(entry, camera, width, height, timeSeconds, point) : null;
    if (!perspective && !projected) {
      return;
    }
    const size = perspective ? { width: 0, height: 0 } : sceneProjectedSpriteSize(camera, width, height, entry, projected.depth);
    if (!perspective && (size.width <= 0 || size.height <= 0)) {
      return;
    }
    const marginX = Math.max(24, size.width);
    const marginY = Math.max(24, size.height);
    if (!perspective && (projected.x < -marginX || projected.x > width + marginX || projected.y < -marginY || projected.y > height + marginY)) {
      return;
    }
    const texture = sceneHTMLTextureMetadata(entry);
    appendSceneHTMLTextureSurfaceToBundle(bundle, materialLookup, camera, entry, point, texture, timeSeconds);
    bundle.html.push({
      id: entry.id,
      target: entry.target,
      mode,
      perspective: Boolean(entry.perspective),
      perspectiveCorners,
      perspectiveError: entry.perspective && mode !== "dom" ? "Perspective positioning applies only to DOM mode" : (perspective && !perspectiveCorners ? "perspective requires positive surfaceWidth and surfaceHeight" : ""),
      html: entry.html,
      className: entry.className,
      fallback: entry.fallback,
      fallbackReason: texture.overBudget ? "html-texture-memory-cap" : entry.fallbackReason,
      textureKey: texture.key,
      textureWidth: texture.width,
      textureHeight: texture.height,
      textureBytes: texture.bytes,
      textureMaxBytes: texture.maxBytes,
      textureOverBudget: texture.overBudget,
      textureReady: texture.ready,
      surfaceWidth: sceneNumber(entry.surfaceWidth, sceneNumber(entry.width, 1.8)),
      surfaceHeight: sceneNumber(entry.surfaceHeight, sceneNumber(entry.height, 0.72)),
      rotationX: sceneNumber(entry.rotationX, 0),
      rotationY: sceneNumber(entry.rotationY, 0),
      rotationZ: sceneNumber(entry.rotationZ, 0),
      spinX: sceneNumber(entry.spinX, 0),
      spinY: sceneNumber(entry.spinY, 0),
      spinZ: sceneNumber(entry.spinZ, 0),
      position: projected ? { x: projected.x, y: projected.y } : { x: 0, y: 0 },
      depth: projected ? projected.depth : 0,
      priority: sceneNumber(entry.priority, 0),
      width: size.width,
      height: size.height,
      opacity: clamp01(sceneNumber(entry.opacity, 1)),
      offsetX: sceneNumber(entry.offsetX, 0),
      offsetY: sceneNumber(entry.offsetY, 0),
      anchorX: sceneNumber(entry.anchorX, 0.5),
      anchorY: sceneNumber(entry.anchorY, 0.5),
      occlude: Boolean(entry.occlude),
      pointerEvents: normalizeSceneHTMLPointerEvents(entry.pointerEvents, "none"),
    });
  }

  function sceneHTMLTextureMetadata(entry) {
    const mode = normalizeSceneHTMLMode(entry && entry.mode, "dom");
    if (mode !== "texture") {
      return { key: "", width: 0, height: 0, bytes: 0, maxBytes: 0, overBudget: false, ready: false };
    }
    const width = Math.max(1, Math.floor(sceneNumber(entry.textureWidth, 512)));
    const height = Math.max(1, Math.floor(sceneNumber(entry.textureHeight, 320)));
    const maxPixels = Math.max(0, Math.floor(sceneNumber(entry.maxTexturePixels, 1024 * 1024)));
    const bytes = width * height * 4;
    const maxBytes = maxPixels > 0 ? maxPixels * 4 : 0;
    return {
      key: typeof entry.textureKey === "string" && entry.textureKey.trim() ? entry.textureKey.trim() : "gosx-html://" + (entry.id || "scene-html"),
      width,
      height,
      bytes,
      maxBytes,
      overBudget: maxBytes > 0 && bytes > maxBytes,
      ready: sceneBool(entry.textureReady, false),
    };
  }

  function sceneHTMLTextureSurfaceObject(entry, point) {
    const surface = {
      x: point.x,
      y: point.y,
      z: point.z,
      width: sceneNumber(entry.surfaceWidth, sceneNumber(entry.width, 1.8)),
      depth: sceneNumber(entry.surfaceHeight, sceneNumber(entry.height, 0.72)),
      height: 0,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
      rotationX: sceneNumber(entry.rotationX, 0),
      rotationY: sceneNumber(entry.rotationY, 0),
      rotationZ: sceneNumber(entry.rotationZ, 0),
      spinX: sceneNumber(entry.spinX, 0),
      spinY: sceneNumber(entry.spinY, 0),
      spinZ: sceneNumber(entry.spinZ, 0),
      shiftX: sceneNumber(entry.shiftX, 0),
      shiftY: sceneNumber(entry.shiftY, 0),
      shiftZ: sceneNumber(entry.shiftZ, 0),
      driftSpeed: sceneNumber(entry.driftSpeed, 0),
      driftPhase: sceneNumber(entry.driftPhase, 0),
    };
    return entry._groupParentMatrix ? window.__gosx_scene3d_hierarchy_api.surface(entry,point,surface) : surface;
  }

  function sceneHTMLTextureMaterialKey(entry, texture, opacity) {
    // Texture identities can include a full serialized HTML/SVG document.
    // Intern that immutable content before composing a per-frame lookup key;
    // retain the original texture key on the material for upload/invalidation.
    return ["html-texture", sceneMaterialIdentityAtom(String(entry.id || "")),
      sceneMaterialIdentityAtom(texture.key), texture.width + "x" + texture.height,
      opacity.toFixed(3)].join("|");
  }

  function appendSceneHTMLTextureSurfaceToBundle(bundle, materialLookup, camera, entry, point, texture, timeSeconds) {
    if (!texture || !texture.ready || texture.overBudget) {
      return;
    }
    const surfaceObject = sceneHTMLTextureSurfaceObject(entry, point);
    const corners = scenePlaneSurfaceCorners(surfaceObject, timeSeconds);
    const bounds = renderBoundsFromPoints(corners);
    if (!bounds) {
      return;
    }
    const material = {
      kind: "flat",
      color: "#ffffff",
      texture: texture.key,
      opacity: clamp01(sceneNumber(entry.opacity, 1)),
      wireframe: false,
      blendMode: "alpha",
      renderPass: "alpha",
      emissive: 1,
      unlit: true,
    };
    material.key = sceneHTMLTextureMaterialKey(entry, texture, material.opacity);
    material.shaderData = sceneMaterialShaderData(material);
    const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
    const depth = sceneBoundsDepthMetrics(bounds, camera, surfaceObject);
    bundle.surfaces.push({
      id: entry.id,
      kind: "html",
      sourceKind: "html",
      sourceID: entry.id,
      textureKey: texture.key,
      textureWidth: texture.width,
      textureHeight: texture.height,
      textureBytes: texture.bytes,
      textureMaxBytes: texture.maxBytes,
      textureReady: true,
      contentWidth: texture.width,
      contentHeight: texture.height,
      fallback: entry.fallback,
      fallbackReason: entry.fallbackReason,
      materialIndex,
      renderPass: "alpha",
      static: false,
      positions: scenePlaneSurfacePositions(corners),
      uv: scenePlaneSurfaceUVs(),
      vertexCount: 6,
      bounds,
      depthNear: depth.near,
      depthFar: depth.far,
      depthCenter: depth.center,
      viewCulled: sceneBoundsViewCulled(bounds, camera, surfaceObject),
    });
  }

  function renderBoundsFromPoints(points) {
    if (!Array.isArray(points) || points.length === 0) {
      return null;
    }
    let bounds = null;
    for (const point of points) {
      bounds = sceneExpandWorldBounds(bounds, point);
    }
    return bounds;
  }

  function sceneExpandWorldBounds(bounds, point) {
    const next = bounds || {
      minX: point.x,
      minY: point.y,
      minZ: point.z,
      maxX: point.x,
      maxY: point.y,
      maxZ: point.z,
    };
    next.minX = Math.min(next.minX, point.x);
    next.minY = Math.min(next.minY, point.y);
    next.minZ = Math.min(next.minZ, point.z);
    next.maxX = Math.max(next.maxX, point.x);
    next.maxY = Math.max(next.maxY, point.y);
    next.maxZ = Math.max(next.maxZ, point.z);
    return next;
  }

  function appendSceneLine(bundle, width, height, from, to, color, lineWidth, options) {
    if (!from || !to) return;
    const rgba = sceneColorRGBA(color, [0.55, 0.88, 1, 1]);
    const fromClip = sceneClipPoint(from, width, height);
    const toClip = sceneClipPoint(to, width, height);
    const dashOptions = options && typeof options === "object" ? options : null;
    bundle.lines.push({
      from: from,
      to: to,
      color: color,
      lineWidth: lineWidth,
      lineDash: Boolean(dashOptions && dashOptions.dashed),
      dashSize: sceneNumber(dashOptions && dashOptions.dashSize, 0),
      gapSize: sceneNumber(dashOptions && dashOptions.gapSize, 0),
    });
    bundle.positions.push(fromClip.x, fromClip.y, toClip.x, toClip.y);
    bundle.colors.push(rgba[0], rgba[1], rgba[2], rgba[3], rgba[0], rgba[1], rgba[2], rgba[3]);
  }






  if (typeof window !== "undefined" && window.__gosx_runtime_api) {
    window.__gosx_runtime_api.browserCapabilitySupported = browserCapabilitySupported;
    window.__gosx_runtime_api.runtimeCapabilityStatus = runtimeCapabilityStatus;
    window.__gosx_runtime_api.engineCapabilityStatus = engineCapabilityStatus;
    // Engine render-bundle normalizers (camera/label/html), consumed by
    // normalizeEngineRenderBundle in 30-tail.js's "engine mounting" section.
    // That function ships in bootstrap-feature-engines.js (see
    // 26b-feature-engines-prefix.js's registerFeature("engines", ...)), which
    // does NOT include this file — these live beyond the RUNTIME_UTILS
    // extraction bootstrap-runtime.js pulls from 10-runtime-scene-core.js (see
    // build-bootstrap.mjs). Bridged here so any page that already loaded a
    // chunk containing this file (monolithic bootstrap.js, or the Scene3D
    // feature chunk before "engines" reads runtimeApi) shares the canonical
    // implementation instead of the engines-prefix's local fallback copy.
    window.__gosx_runtime_api.normalizeSceneCameraKind = normalizeSceneCameraKind;
    window.__gosx_runtime_api.sceneRenderCamera = sceneRenderCamera;
    window.__gosx_runtime_api.sceneLabelClassName = sceneLabelClassName;
    window.__gosx_runtime_api.normalizeSceneLabelCollision = normalizeSceneLabelCollision;
    window.__gosx_runtime_api.normalizeSceneLabelWhiteSpace = normalizeSceneLabelWhiteSpace;
    window.__gosx_runtime_api.normalizeSceneLabelAlign = normalizeSceneLabelAlign;
    window.__gosx_runtime_api.normalizeSceneHTMLMode = normalizeSceneHTMLMode;
    window.__gosx_runtime_api.normalizeSceneHTMLPointerEvents = normalizeSceneHTMLPointerEvents;
  }

  // Scene3D shared API — exposed for the async bootstrap-feature-scene3d.js
  // chunk. Files 11-20 (scene-math through scene-mount) depend on these
  // functions via closure capture in the monolithic bootstrap.js. When
  // loaded as a separate feature chunk, they destructure from this
  // namespace instead.
  window.__gosx_scene3d_api = {
    loadPresentation: ensureSceneGatedFeatureLoaded,
    async loadHDR(key) { return Promise.all([fetch(key).then(response => { if (!response || response.ok === false) throw new Error('HDR fetch failed'); return response.arrayBuffer(); }), window.__gosx_scene3d_hdr_api || ensureSceneGatedFeatureLoaded('hdr', 'gosxScene3dHdrUrl', '/gosx/bootstrap-feature-scene3d-hdr.js', true)]); },
    loadClusteredLights: loadSceneClusteredLights,
    loadEnvironmentProbes: () => Promise.all([ensureGLTFFeatureLoaded(), ensureSceneGatedFeatureLoaded("environment-probes", "gosxScene3dEnvironmentProbesUrl", "/gosx/bootstrap-feature-scene3d-environment-probes.js", true)]),
    appendSceneObjectToBundle,
    appendSceneSurfaceToBundle,
    applySceneCommands,
    applyScenePatchUniformsCommand,
    applyScenePostEffectParamsCommand,
    cancelEngineFrame,
    clearChildren,
    sceneNormalizeParentMatrix,
    createSceneRenderBundle,
    sceneCrowdBatchTouch,
    sceneSelectLODObjects,
    SCENE_IR_VERSION: 1,
    SCENE_IR_SCHEMA: "gosx.scene3d.ir.v1",
    SCENE_RENDER_BUNDLE_VERSION: 1,
    SCENE_POST_TONE_MAPPING: "toneMapping",
    SCENE_POST_BLOOM: "bloom",
    SCENE_POST_VIGNETTE: "vignette",
    SCENE_POST_COLOR_GRADE: "colorGrade",
    SCENE_POST_SSAO: "ssao",
    SCENE_POST_DOF: "dof",
    SCENE_POST_CUSTOM_POST: "customPost",
    SCENE_POST_FXAA: "fxaa",
    validateSceneIR: typeof validateSceneIR === "function" ? validateSceneIR : undefined,
    prepareScene: typeof prepareScene === "function" ? prepareScene : undefined,
    scenePreparedCommandSequence: typeof scenePreparedCommandSequence === "function" ? scenePreparedCommandSequence : undefined,
    sceneCachedBuffer: typeof sceneCachedBuffer === "function" ? sceneCachedBuffer : undefined,
    sceneWebGLCommandSequence: typeof sceneWebGLCommandSequence === "function" ? sceneWebGLCommandSequence : undefined,
    sceneWebGPUCommandSequence: typeof sceneWebGPUCommandSequence === "function" ? sceneWebGPUCommandSequence : undefined,
    sceneBackendRegistry: undefined,
    createSceneState,
    createSceneParticleSystem: typeof createSceneParticleSystem === "function" ? createSceneParticleSystem : undefined,
    sceneStateObjectsWithMaterials,
    sceneStatePointsWithMaterials,
    sceneStateInstancedMeshesWithMaterials,
    scenePrepareInstancedTransforms,
    scenePrepareInstancedColors,
    scenePrepareCrowdColors,
    sceneResolveMaterialUniforms,
    // The legacy vertex-colour renderer moved to 16e-scene-webgl-legacy.js,
    // which ships only in bootstrap.js and in the WebGL chunk. Guard the read:
    // in the split base scene3d chunk the name does not exist, and an
    // unguarded shorthand would throw ReferenceError while this object builds.
    // 16e assigns the real function here when the WebGL chunk lands.
    createSceneWebGLRenderer: typeof createSceneWebGLRenderer === "function" ? createSceneWebGLRenderer : undefined,
    engineFrame,
    normalizeSceneEnvironment,
    normalizeSceneOcean,
    sceneSkyUniformData: typeof sceneSkyUniformData === "function" ? sceneSkyUniformData : undefined,
    sceneSkyPhysicalParams: typeof sceneSkyPhysicalParams === "function" ? sceneSkyPhysicalParams : undefined,
    sceneSkyPhysicalRadianceInto: typeof sceneSkyPhysicalRadianceInto === "function" ? sceneSkyPhysicalRadianceInto : undefined,
    sceneSkyPhysicalShaderSource: typeof sceneSkyPhysicalShaderSource === "function" ? sceneSkyPhysicalShaderSource : undefined,
    sceneSkyPhysicalSource: typeof sceneSkyPhysicalSource === "function" ? sceneSkyPhysicalSource : undefined,
    sceneAtmosphereQuality: typeof sceneAtmosphereQuality === "function" ? sceneAtmosphereQuality : undefined,
    sceneOceanReflections: typeof sceneOceanReflections === "function" ? sceneOceanReflections : undefined,
    sceneReflectDispose: typeof sceneReflectDispose === "function" ? sceneReflectDispose : undefined,
    sceneReflectOpaqueList: typeof sceneReflectOpaqueList === "function" ? sceneReflectOpaqueList : undefined,
    sceneReflectionMatrices: typeof sceneReflectionMatrices === "function" ? sceneReflectionMatrices : undefined,
    sceneSkyClouds: typeof sceneSkyClouds === "function" ? sceneSkyClouds : undefined,
    sceneCloudDispose: typeof sceneCloudDispose === "function" ? sceneCloudDispose : undefined,
    sceneCloudUniformData: typeof sceneCloudUniformData === "function" ? sceneCloudUniformData : undefined,
    sceneAtmosphereBundle: typeof sceneAtmosphereBundle === "function" ? sceneAtmosphereBundle : undefined,
    sceneAtmosphereEffects: typeof sceneAtmosphereEffects === "function" ? sceneAtmosphereEffects : undefined,
    sceneAtmospherePostUniforms: typeof sceneAtmospherePostUniforms === "function" ? sceneAtmospherePostUniforms : undefined,
    sceneAtmosphereInverse: typeof sceneAtmosphereInverse === "function" ? sceneAtmosphereInverse : undefined,
    sceneAgXSource: typeof sceneAgXSource === "function" ? sceneAgXSource : undefined,
    sceneAtmospherePostKey: typeof sceneAtmospherePostKey === "function" ? sceneAtmospherePostKey : undefined,
    sceneOceanUniformData: typeof sceneOceanUniformData === "function" ? sceneOceanUniformData : undefined,
    normalizeSceneHTML,
    normalizeSceneInstancedGLBMeshEntry,
    normalizeSceneInstancedMeshEntry,
    normalizeScenePointsEntry,
    normalizeSceneLabel,
    normalizeSceneLabelAlign,
    normalizeSceneLabelCollision,
    normalizeSceneLabelWhiteSpace,
    normalizeSceneLight,
    normalizeSceneObject,
    notifySceneTextureLoaded,
    sceneGizmoTargetAnchor,
    normalizeSceneSprite,
    normalizeSceneSpriteFit,
    listSceneMaterialProfiles: typeof listSceneMaterialProfiles === "function" ? listSceneMaterialProfiles : undefined,
    listSceneParticleForces: typeof listSceneParticleForces === "function" ? listSceneParticleForces : undefined,
    registerSceneMaterialProfile: typeof registerSceneMaterialProfile === "function" ? registerSceneMaterialProfile : undefined,
    registerSceneParticleForce: typeof registerSceneParticleForce === "function" ? registerSceneParticleForce : undefined,
    registerSceneParticleForceKind: typeof registerSceneParticleForceKind === "function" ? registerSceneParticleForceKind : undefined,
    sceneComputeSystemSignature: typeof sceneComputeSystemSignature === "function" ? sceneComputeSystemSignature : undefined,
    sceneMaterialIsSelenaSurface,
    sceneMaterialShaderData: typeof sceneMaterialShaderData === "function" ? sceneMaterialShaderData : undefined,
    unregisterSceneMaterialProfile: typeof unregisterSceneMaterialProfile === "function" ? unregisterSceneMaterialProfile : undefined,
    unregisterSceneParticleForce: typeof unregisterSceneParticleForce === "function" ? unregisterSceneParticleForce : undefined,
    publishPointerSignals,
    queueInputSignal,
    sceneAdvanceTransitions,
    sceneApplyLiveEvent,
    sceneBool,
    sceneBoundsDepthMetrics,
    sceneBoundsViewCulled,
    // Frustum-plane extractor — hoisted to 11-scene-math.js (base scene3d
    // bundle) by the WebGL2 cull slice. It MUST be exported here so the
    // separate scene3d-webgpu chunk (16a instanced GPU cull) can reach it;
    // without the bridge the webgpu render path throws
    // "extractFrustumPlanesJS is not defined".
    extractFrustumPlanesJS: typeof extractFrustumPlanesJS === "function" ? extractFrustumPlanesJS : undefined,
    buildSceneWorldDrawPlan: typeof buildSceneWorldDrawPlan === "function" ? buildSceneWorldDrawPlan : undefined,
    createSceneWorldDrawScratch: typeof createSceneWorldDrawScratch === "function" ? createSceneWorldDrawScratch : undefined,
    sceneWorldPointDepth: typeof sceneWorldPointDepth === "function" ? sceneWorldPointDepth : undefined,
    createSceneThickLineScratch: typeof createSceneThickLineScratch === "function" ? createSceneThickLineScratch : undefined,
    expandSceneThickLineIntoScratch: typeof expandSceneThickLineIntoScratch === "function" ? expandSceneThickLineIntoScratch : undefined,
    sceneBundleNeedsThickLines: typeof sceneBundleNeedsThickLines === "function" ? sceneBundleNeedsThickLines : undefined,
    sceneCameraEquivalent,
    sceneOrthographicBounds,
    clamp01,
    sceneHasActiveTransitions,
    sceneHTMLAnimated,
    sceneLabelAnimated,
    sceneMeshMaterialArray: typeof sceneMeshMaterialArray === "function" ? sceneMeshMaterialArray : undefined,
    sceneAnimations,
    sceneInstancedGLBMeshes,
    sceneInstancedGLBModelsFromBatches,
    sceneModels,
    sceneNormalizeDirection,
    sceneNowMilliseconds,
    sceneNumber,
    scenePostDOMRegionPixelBounds,
    sceneWaterAdvanceClock,
    sceneWaterResetClock,
    sceneObjectAnimated,
    scenePointStyleCode,
    scenePrimeInitialTransitions,
    sceneProps,
    // 11-scene-base64.js. The lazily fetched decompress chunk reads it, and so
    // does any caller that needs the raw bytes of a base64 payload.
    sceneBase64Decode: typeof sceneBase64Decode === "function" ? sceneBase64Decode : undefined,
    // 11a-scene-decompress.ts and 11b-scene-points-generate.js ship in the
    // lazily fetched decompress chunk. Guard the reads: in the base chunk the
    // names do not exist, and the chunk suffix assigns the real functions here
    // when it lands. bootstrap.js keeps both files inline, so these carry the
    // real functions from the start.
    sceneDecompressProps: typeof sceneDecompressProps === "function" ? sceneDecompressProps : undefined,
    sceneUpgradeProgressive: typeof sceneUpgradeProgressive === "function" ? sceneUpgradeProgressive : undefined,
    sceneApplyLOD: typeof sceneApplyLOD === "function" ? sceneApplyLOD : undefined,
    sceneGeneratePointsEntry: typeof sceneGeneratePointsEntry === "function" ? sceneGeneratePointsEntry : undefined,
    sceneRenderCamera,
    sceneTryRetainedCamera,
    sceneResolveLightingEnvironment,
    sceneSpriteAnimated,
    sceneStateLabels,
    sceneStateHTML,
    sceneStateLights,
    sceneStateObjects,
    sceneStateSprites,
    sceneStateRibbons,
    normalizeSceneRibbon,
    sceneTypedFloatArray,
    translateScenePointInto,

    // Typed-array guard used by 16a-scene-webgpu.js drawPointsEntries to test
    // whether entry.positions / sizes / colors are typed arrays. Exported here
    // so the webgpu sub-feature chunk can pull it from the scene3d API rather
    // than relying on a shared IIFE scope (which the sub-feature chunk doesn't
    // have when loaded as a separate <script defer>).
    sceneIsNumericTypedArray,

    // PBR + shadow helpers from 16-scene-webgl.js, re-exported for the
    // bootstrap-feature-scene3d-webgpu.js sub-feature chunk. These are
    // function declarations, hoisted to the enclosing IIFE scope, so
    // the literal captures them even though 16 lexically follows 10.
    scenePBRDepthSort: typeof scenePBRDepthSort === "function" ? scenePBRDepthSort : undefined,
    scenePBRObjectRenderPass: typeof scenePBRObjectRenderPass === "function" ? scenePBRObjectRenderPass : undefined,
    scenePBRObjectBlendPass: typeof scenePBRObjectBlendPass === "function" ? scenePBRObjectBlendPass : undefined,
    sceneOverlayMode: typeof sceneOverlayMode === "function" ? sceneOverlayMode : undefined,
    sceneOverlayDepthState: typeof sceneOverlayDepthState === "function" ? sceneOverlayDepthState : undefined,
    sceneOverlaySteps: typeof sceneOverlaySteps === "function" ? sceneOverlaySteps : undefined,
    sceneInstancedPassMatches: typeof sceneInstancedPassMatches === "function" ? sceneInstancedPassMatches : undefined,
    sceneOverlayBias: typeof sceneOverlayBias === "function" ? sceneOverlayBias : undefined,
    sceneTransmissionPublish: typeof sceneTransmissionPublish === "function" ? sceneTransmissionPublish : undefined,
    sceneTransmissionMaterial: typeof sceneTransmissionMaterial === "function" ? sceneTransmissionMaterial : undefined,
    sceneTransmissionPresent: typeof sceneTransmissionPresent === "function" ? sceneTransmissionPresent : undefined,
    sceneTransmissionDepthWrite: typeof sceneTransmissionDepthWrite === "function" ? sceneTransmissionDepthWrite : undefined,
    sceneTransmissionSettings: typeof sceneTransmissionSettings === "function" ? sceneTransmissionSettings : undefined,
    sceneTransmissionVolume: typeof sceneTransmissionVolume === "function" ? sceneTransmissionVolume : undefined,
    sceneRenderBackground: typeof sceneRenderBackground === "function" ? sceneRenderBackground : undefined,
    sceneSpecularBloomRequested: sceneSpecularBloomRequested,
    sceneSpecularBloomEffects: sceneSpecularBloomEffects,
    sceneTransmissionEffects: typeof sceneTransmissionEffects === "function" ? sceneTransmissionEffects : undefined,
    scenePBRProjectionMatrix: typeof scenePBRProjectionMatrix === "function" ? scenePBRProjectionMatrix : undefined,
    scenePBRProjectionMatrixForCamera: typeof scenePBRProjectionMatrixForCamera === "function" ? scenePBRProjectionMatrixForCamera : undefined,
    scenePBRViewMatrix: typeof scenePBRViewMatrix === "function" ? scenePBRViewMatrix : undefined,
    sceneShadowLightSpaceMatrix: typeof sceneShadowLightSpaceMatrix === "function" ? sceneShadowLightSpaceMatrix : undefined,
    sceneShadowCascadeBiasScale: typeof sceneShadowCascadeBiasScale === "function" ? sceneShadowCascadeBiasScale : undefined,
    sceneShadowComputeBounds: typeof sceneShadowComputeBounds === "function" ? sceneShadowComputeBounds : undefined,
    sceneShadowIsStaticCaster: typeof sceneShadowIsStaticCaster === "function" ? sceneShadowIsStaticCaster : undefined,
    sceneShadowStaticLightSpaceMatrix: typeof sceneShadowStaticLightSpaceMatrix === "function" ? sceneShadowStaticLightSpaceMatrix : undefined,
    sceneShadowMaskKey: typeof sceneShadowMaskKey === "function" ? sceneShadowMaskKey : undefined,
    sceneShadowStaticKey: typeof sceneShadowStaticKey === "function" ? sceneShadowStaticKey : undefined,
    generateInstancedGeometry: typeof generateInstancedGeometry === "function" ? generateInstancedGeometry : undefined,
    normalizeInstancedGeometryKind: typeof normalizeInstancedGeometryKind === "function" ? normalizeInstancedGeometryKind : undefined,

    // Post-fx helpers from 15a-scene-postfx-shared.js.
    resolvePostFXFactor: typeof resolvePostFXFactor === "function" ? resolvePostFXFactor : undefined,
    resolveShadowSize: typeof resolveShadowSize === "function" ? resolveShadowSize : undefined,

    // Color helper from 11-scene-math.js (already visible, re-exported
    // explicitly so the webgpu chunk has a stable lookup path).
    sceneColorRGBA: typeof sceneColorRGBA === "function" ? sceneColorRGBA : undefined,
    scenePackProbeSH: typeof scenePackProbeSH === "function" ? scenePackProbeSH : undefined,
    sceneReliefBindings: typeof sceneReliefBindings === "function" ? sceneReliefBindings : undefined,

    // Ortho-2D board camera helpers from 11-scene-math.js — the JS half of
    // the native computeOrthoCamera2DMVP golden contract, consumed by the
    // webgpu chunk's uploadFrameUniforms ortho2d branch.
    sceneMat4Ortho2DView: typeof sceneMat4Ortho2DView === "function" ? sceneMat4Ortho2DView : undefined,
    sceneMat4Ortho2DProj: typeof sceneMat4Ortho2DProj === "function" ? sceneMat4Ortho2DProj : undefined,
    sceneMat4Ortho2DViewProj: typeof sceneMat4Ortho2DViewProj === "function" ? sceneMat4Ortho2DViewProj : undefined,
  };
