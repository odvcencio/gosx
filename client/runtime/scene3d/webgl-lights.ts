  // Light, exposure and shadow uniforms for WebGL2.
  // --- Light Uniform Upload ---

  // scenePBRLightsHash combines per-light and per-environment cached
  // sub-hashes into a 32-bit frame hash. Called once per frame (hoisted
  // at the top of render()). Previously walked every field of every
  // light + environment on every call, which cost ~13µs per invocation
  // on a 3-light fixture — more than the mock upload it was gating!
  // Now reads the cached _lightHash from each light (stamped at
  // normalize time) and _envHash from the environment, mixing them
  // with the light count. Total cost: ~100ns for typical scenes, down
  // from 13µs. A 130× speedup on the dirty-tracking fast path.
  //
  // Falls back to the full hashLightContent / hashEnvironmentContent
  // walk when a light or environment lacks a cached stamp — keeps the
  // function correct for callers that construct raw objects outside
  // the normalize path (e.g. the bench harness).
  function scenePBRLightsHash(lights: any, environment: any) {
    var h = 2166136261;
    var lightArray = Array.isArray(lights) ? lights : [];
    var count = Math.min(lightArray.length, 8);
    h = Math.imul((h ^ count) >>> 0, 16777619) >>> 0;
    for (var i = 0; i < count; i++) {
      var l = lightArray[i];
      var sub = (l && typeof l._lightHash === "number" && l.kind !== "light-probe") ? l._lightHash : hashLightContent(l);
      h = Math.imul((h ^ (sub >>> 0)) >>> 0, 16777619) >>> 0;
    }
    var envSub = (environment && typeof environment._envHash === "number")
      ? environment._envHash
      : hashEnvironmentContent(environment);
    h = Math.imul((h ^ (envSub >>> 0)) >>> 0, 16777619) >>> 0;
    return h;
  }

  // Upload the light array and environment uniforms for the current frame.
  // Dirty-tracked per uniforms object via a stamp on the uniforms itself —
  // each program (main, skinned, instanced) has its own uniforms struct
  // and therefore its own stamp. On a static scene the 3 per-frame calls
  // (one per program that needs the data) all early-out after the first
  // frame, saving roughly 90 gl.uniform* calls per frame.
  //
  // The optional `precomputedHash` parameter lets the caller hoist the
  // hash out of the per-upload path when a single frame does multiple
  // uploads (typical: main + skinned + instanced programs each call this
  // once). The bench harness at client/js/runtime.bench.js confirmed the
  // hash itself takes ~13µs on a 3-light fixture — cheaper than a real
  // WebGL upload but not free, so computing it once per frame and
  // sharing across the 3 call sites drops per-frame overhead from ~39µs
  // to ~13µs even in the worst case (full miss every frame).
  function scenePBRCachedLightColor(cache: any, color: any, fallback: any) {
    var cached = typeof color === "string" && cache[color];
    if (cached) return cached;
    var result = sceneColorRGBA(color, fallback);
    if (typeof color === "string") cache[color] = result;
    return result;
  }

  // Environment.LightModel "physical": light and environment colours decode from sRGB to linear.
  function scenePBRLightColor(cache: any, color: any, fallback: any, physical: any) { var c = scenePBRCachedLightColor(cache, color, fallback); return physical ? [sceneSRGBChannelToLinear(c[0]), sceneSRGBChannelToLinear(c[1]), sceneSRGBChannelToLinear(c[2]), c[3]] : c; }
  function scenePBRUploadLightModel(gl: any, uniforms: any, environment: any) { const physical = String((environment && environment.lightModel) || "").trim().toLowerCase() === "physical"; if (uniforms.lightModel && !uniforms._hasFrameUBO && !uniforms._hasLightsUBO) gl.uniform1i(uniforms.lightModel, physical ? 1 : 0); return physical; }

  function scenePBRUploadLights(gl: any, uniforms: any, lights: any, environment: any, precomputedHash: any) {

    const contentHash = (typeof precomputedHash === "number")
      ? precomputedHash
      : scenePBRLightsHash(lights, environment);
    if (uniforms._lastLightsHash === contentHash) {
      return;
    }
    uniforms._lastLightsHash = contentHash;

    const lightArray = Array.isArray(lights) ? lights : [];
    const count = Math.min(lightArray.length, 8);

    if (!uniforms._hasLightsUBO && !uniforms._hasFrameUBO) gl.uniform1i(uniforms.lightCount, count);
    const physical = scenePBRUploadLightModel(gl, uniforms, environment);
    if (uniforms.probeSH != null) {
      const sh = scenePackProbeSH(uniforms._probeSH, lightArray, count, physical);
      if (sh) gl.uniform4fv(uniforms.probeSH, sh);
      uniforms._probeSH = sh?.[27] ? sh : undefined;
    }
    if (uniforms._hasLightsUBO) return;
    // Share parsed colors among lights within this upload.
    var colorCache = {};
    for (var i = 0; i < 8; i++) scenePBRUploadLegacyLight(gl, uniforms, lightArray[i] || null, i, colorCache, physical);
    scenePBRUploadLegacyAmbient(gl, uniforms, environment, colorCache, physical);
  }

  const scenePBRLegacyLightTypes = new Map([["ambient", 0], ["light-probe", 0], ["directional", 1], ["spot", 3], ["hemisphere", 4], ["rect-area", 5]]);
  function scenePBRUploadLegacyLight(gl: any, uniforms: any, light: any, i: number, colorCache: any, physical: boolean) {
    var kind = light && typeof light.kind === "string" ? light.kind.toLowerCase() : "";
    const lightType = light ? scenePBRLegacyLightTypes.get(kind) ?? 2 : 0;
    gl.uniform1i(uniforms.lightTypes[i], lightType);
    gl.uniform3f(uniforms.lightPositions[i], light ? sceneNumber(light.x, 0) : 0, light ? sceneNumber(light.y, 0) : 0, light ? sceneNumber(light.z, 0) : 0);
    gl.uniform3f(uniforms.lightDirections[i], light ? sceneNumber(light.directionX, 0) : 0, light ? sceneNumber(light.directionY, -1) : -1, light ? sceneNumber(light.directionZ, 0) : 0);
    var lc = light ? scenePBRLightColor(colorCache, light.color, [1, 1, 1, 1], physical) : [0, 0, 0];
    gl.uniform3f(uniforms.lightColors[i], lc[0], lc[1], lc[2]);
    gl.uniform1f(uniforms.lightIntensities[i], light ? sceneNumber(light.intensity, 1) : 0);
    gl.uniform1f(uniforms.lightRanges[i], light ? sceneNumber(light.range, 0) : 0);
    gl.uniform1f(uniforms.lightDecays[i], light ? sceneNumber(light.decay, 2) : 2);
    gl.uniform1f(uniforms.lightAngles[i], lightType === 5 ? sceneNumber(light.width, 1) : light ? sceneNumber(light.angle, 0) : 0);
    gl.uniform1f(uniforms.lightPenumbras[i], lightType === 5 ? sceneNumber(light.height, 1) : light ? sceneNumber(light.penumbra, 0) : 0);
    var gc = light ? scenePBRLightColor(colorCache, light.groundColor, [0, 0, 0, 1], physical) : [0, 0, 0];
    gl.uniform3f(uniforms.lightGroundColors[i], gc[0], gc[1], gc[2]);
  }

  function scenePBRUploadLegacyAmbient(gl: any, uniforms: any, environment: any, colorCache: any, physical: boolean) {
    var env = environment || {};
    var ac = scenePBRLightColor(colorCache, env.ambientColor, [1, 1, 1, 1], physical);
    gl.uniform3f(uniforms.ambientColor, ac[0], ac[1], ac[2]);
    gl.uniform1f(uniforms.ambientIntensity, sceneNumber(env.ambientIntensity, 0));
    var sc = scenePBRLightColor(colorCache, env.skyColor, [0.88, 0.94, 1, 1], physical);
    gl.uniform3f(uniforms.skyColor, sc[0], sc[1], sc[2]);
    gl.uniform1f(uniforms.skyIntensity, sceneNumber(env.skyIntensity, 0));
    var gnd = scenePBRLightColor(colorCache, env.groundColor, [0.12, 0.16, 0.22, 1], physical);
    gl.uniform3f(uniforms.groundColor, gnd[0], gnd[1], gnd[2]);
    gl.uniform1f(uniforms.groundIntensity, sceneNumber(env.groundIntensity, 0));
    var fogDensity = sceneNumber(env.fogDensity, 0), fc = scenePBRLightColor(colorCache, env.fogColor, [0.5, 0.5, 0.5, 1], physical);
    gl.uniform1i(uniforms.hasFog, fogDensity > 0 ? 1 : 0); gl.uniform1f(uniforms.fogDensity, fogDensity); gl.uniform3f(uniforms.fogColor, fc[0], fc[1], fc[2]);
  }

  // Convert a tone mapping string to the shader int mode, for the MATERIAL
  // shader that runs when the page carries no post chain.
  //
  // 0 = no curve, 1 = ACES filmic, 2 = Reinhard, 3 = Hejl filmic. An unknown
  // name and the empty string both take ACES.
  //
  // This table must match scenePostToneMapMode above and sceneWebGPUToneMapMode
  // in 16a-scene-webgpu.js. It did not until 2026-07-27: it mapped neither
  // "none" nor "filmic", so both fell through to ACES. An author who wrote
  // either name got ACES on a page with no post effect and the correct curve on
  // a page that happened to carry one, so the image depended on an unrelated
  // authoring choice. It also skipped the trim the other two apply, so a name
  // with a stray space took the default.
  //
  // render/bundle/postfx_drift_test.go pins all four names across all four
  // tables.
  function sceneToneMapMode(str: any) {
    if (typeof str === "string") {
      var s = str.trim().toLowerCase();
      if (s === "linear" || s === "none") return 0;
      if (s === "reinhard") return 2;
      if (s === "filmic") return 3;
    }
    return 1; // default: ACES
  }

  // Upload exposure and tone mapping mode uniforms. Dirty-tracked per
  // uniforms object via direct field stamps — only 2 uniforms to compare
  // (exposure, toneMapMode), so a hash is overkill; cached primitives +
  // strict equality are allocation-free and unambiguous. Called 3 times
  // per frame alongside scenePBRUploadLights; same early-return pattern
  // saves 6 redundant gl.uniform* calls per frame on static scenes.
  //
  // _lastExposure sentinel is NaN-initialized via undefined so the first
  // frame always uploads (undefined !== any finite exposure).
  function scenePBRUploadExposure(gl: any, uniforms: any, environment: any, usePostProcessing: any) {
    var env = environment || {};
    var exposure = sceneNumber(env.exposure, 0);
    if (exposure <= 0) exposure = 1.0;
    var toneMapMode = usePostProcessing ? 0 : sceneToneMapMode(env.toneMapping);
    var outputLinear = usePostProcessing ? 1 : 0;
    if (
      uniforms._lastExposure === exposure &&
      uniforms._lastToneMapMode === toneMapMode &&
      uniforms._lastOutputLinear === outputLinear
    ) {
      return;
    }
    uniforms._lastExposure = exposure;
    uniforms._lastToneMapMode = toneMapMode;
    uniforms._lastOutputLinear = outputLinear;
    if (!uniforms._hasFrameUBO) {
      gl.uniform1f(uniforms.exposure, exposure);
      gl.uniform1i(uniforms.toneMapMode, toneMapMode);
      gl.uniform1i(uniforms.outputLinear, outputLinear);
    }
  }

  // Scratch buffers for cascade matrix / split uploads — 4 cascades × 16 =
  // 64 floats for matrices, 4 floats for splits. Reused across both slots
  // and across frames to avoid per-upload allocations.
  var _scenePBRCascadeMatScratch = new Float32Array(64);
  var _scenePBRCascadeSplitScratch = new Float32Array(4);

  // Guarded fragment texture-unit query for the shared allocator. Falls
  // back to the allocator default when the context cannot be queried so a
  // lost or sandboxed context still gets the conservative 16-unit layout.
  function scenePBRMaxTextureUnits(gl: any) {
    try {
      var units = gl && typeof gl.getParameter === "function"
        ? Math.floor(sceneNumber(sceneCachedGLParameter(gl, gl.MAX_TEXTURE_IMAGE_UNITS), 0))
        : 0;
      return units > 0 ? units : SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    } catch (_error) {
      return SCENE_TEXTURE_UNIT_DEFAULT_MAX;
    }
  }

  function scenePBRTextureLayoutForFrame(shadowSlots: any, shadowLightIndices: any, environment: any, maxUnits: any) {
    // Reserve array and cube units even while their feature is inactive.
    // Active sampler types must not alias material sampler2D units.
    return sceneAllocateTextureUnits({ shadowCount: 2, ibl: true,
      maxUnits: maxUnits == null ? SCENE_TEXTURE_UNIT_DEFAULT_MAX : maxUnits });
  }

  // The sampler budget limits LIGHTS; layers no longer consume texture units.
  function scenePBRNegotiateShadowCascades(requestedPerLight: any, environment: any, maxUnits: any) {
    var requested = Array.isArray(requestedPerLight) ? requestedPerLight : [];
    var layout = scenePBRTextureLayoutForFrame([], [], environment, maxUnits);
    var counts = [];
    for (var i = 0; i < requested.length; i++) {
      counts.push(i < layout.shadows.length ? Math.max(1, Math.min(4, requested[i] | 0)) : 0);
    }
    return counts;
  }

  // Upload both array samplers before any draw, including inactive slots.
  function scenePBRUploadShadowUniforms(gl: any, uniforms: any, shadowSlots: any, shadowLightIndices: any, lights: any, environment: any, textureCache: any) {
    var lightArray = Array.isArray(lights) ? lights : [];
    var layout = scenePBRTextureLayoutForFrame(shadowSlots, shadowLightIndices, environment,
      scenePBRMaxTextureUnits(gl));
    var placeholder = scenePBRPlaceholderShadow(gl, textureCache);
    sceneWebGLShadowAtlasBind(gl);
    for (var i = 0; i < 2; i++) {
      var slot = shadowSlots[i];
      var texture = slot ? slot.depthTexture : placeholder;
      scenePBRBindTexture(gl, layout.shadows[i], texture, gl.TEXTURE_2D_ARRAY);
      gl.uniform1i(uniforms["shadowMap" + i], layout.shadows[i]);
      uploadCascadedSlot(gl, uniforms, i, slot, shadowLightIndices[i], lightArray, layout.shadows, i);
    }
  }

    function uploadCascadedSlot(gl: any, uniforms: any, slotIndex: any, slot: any, lightIndex: any, lightArray: any, shadowUnits: any, unitBase: any) {
      var s = slotIndex === 0 ? "0" : "1", base = Math.max(0, unitBase | 0);
      var numCascades = slot ? Math.max(0, Math.min(4, slot.numCascades | 0)) : 0;
      var primaryUnit = numCascades > 0 && shadowUnits.length > base ? shadowUnits[base] : null;
      if (!slot || lightIndex < 0 || numCascades <= 0 || primaryUnit == null) {
        gl.uniform1i(uniforms["hasShadow" + s], 0);
        gl.uniform1f(uniforms["shadowSoftness" + s], 0);
        gl.uniform1i(uniforms["shadowLightIndex" + s], -1);
        gl.uniform1i(uniforms["shadowCascades" + s], 0);
        return;
      }
      var light = lightArray[lightIndex] || {};
      for (var mi = 0; mi < 4; mi++) {
        var src = (mi < numCascades ? slot.cascades[mi] : slot.cascades[0]).lightMatrix;
        for (var k = 0; k < 16; k++) _scenePBRCascadeMatScratch[mi * 16 + k] = src ? src[k] : 0;
      }
      gl.uniformMatrix4fv(uniforms["lightSpaceMatrices" + s], false, _scenePBRCascadeMatScratch);
      for (var si = 0; si < 4; si++) _scenePBRCascadeSplitScratch[si] = si < numCascades ? (slot.cascades[si].splitFar || 0) : Infinity;
      gl.uniform1fv(uniforms["shadowCascadeSplits" + s], _scenePBRCascadeSplitScratch);
      for (var bi = 0; bi < 4; bi++) _scenePBRCascadeSplitScratch[bi] = sceneNumber(light.shadowBias, 0.005) * sceneNumber(slot.cascades[bi < numCascades ? bi : 0].biasScale, 1);
      gl.uniform1fv(uniforms["shadowBias" + s], _scenePBRCascadeSplitScratch);
      gl.uniform1i(uniforms["shadowCascades" + s], numCascades);
      var staticLayer = slot.staticCascade && slot.staticCascade.lightMatrix && slot.staticReady ? slot.staticCascade : null;
      if (staticLayer) {
        gl.uniformMatrix4fv(uniforms["staticShadowMatrix" + s], false, staticLayer.lightMatrix);
        gl.uniform2f(uniforms["staticShadow" + s], 1, sceneNumber(light.shadowBias, 0.005) * sceneNumber(staticLayer.biasScale, 1));
      } else {
        gl.uniform2f(uniforms["staticShadow" + s], 0, 0);
      }
      gl.uniform1i(uniforms["hasShadow" + s], 1);
      gl.uniform1f(uniforms["shadowSoftness" + s], Math.max(0, sceneNumber(light.shadowSoftness, 0)));
      gl.uniform1i(uniforms["shadowLightIndex" + s], lightIndex);
    }
