  // Materials and uniform contexts of the Selena water shaders.
  function addWaterObjectTextureStats(stats: any, system: any, passCount?: any, targetCount?: any, meshDrawCalls?: any, fallbackPasses?: any, selenaDrawCalls?: any) {
    var targetWidth = Math.max(0, system && (system.objectTextureWidth || system.objectTextureResolution) || 0);
    var targetHeight = Math.max(0, system && (system.objectTextureHeight || system.objectTextureResolution) || 0);
    stats.waterObjectTexturePasses += Math.max(0, passCount || 0);
    stats.waterObjectTextureTargets += Math.max(0, targetCount || 0);
    stats.waterObjectTexturePixels += Math.max(0, targetCount || 0) * targetWidth * targetHeight;
    stats.waterObjectTextureWidth = Math.max(stats.waterObjectTextureWidth || 0, targetWidth);
    stats.waterObjectTextureHeight = Math.max(stats.waterObjectTextureHeight || 0, targetHeight);
    stats.waterObjectTexturePixelBudget = Math.max(stats.waterObjectTexturePixelBudget || 0, Math.max(0, system && system.objectTexturePixelBudget || 0));
    stats.waterObjectTextureMeshPasses += Math.max(0, passCount || 0) - Math.max(0, fallbackPasses || 0);
    stats.waterObjectTextureMeshDrawCalls += Math.max(0, meshDrawCalls || 0);
    stats.waterObjectTextureSelenaDrawCalls += Math.max(0, selenaDrawCalls || 0);
    stats.waterObjectTextureFallbackPasses += Math.max(0, fallbackPasses || 0);
  }

  // sceneWaterSelenaResourceRef builds a "gosx:water:<id>:<slot>" reference
  // string, the resource-ref convention sceneSelenaResourceRef/
  // sceneSelenaLiveTextureView/sceneSelenaLiveBuffer already parse for the
  // water-object custom materials AND for every water-system-owned Selena
  // pass below (pool, surface, surface-below, caustics, ...).
  function sceneWaterSelenaResourceRef(system: any, slot: any) {
    var id = String((system && system.id) || (system && system.entry && system.entry.id) || "water-main");
    return "gosx:water:" + id + ":" + slot;
  }

  // sceneWaterSpheresContextArray packs system.waterObjectSpheres (cached by
  // sceneWaterObjectState, the SAME array sceneWaterWriteObjectSphereBuffer
  // uploads to the hand-written objectSpheres SSBO) into the flat
  // Float32Array(WATER_MAX_DISPLACEMENT_SPHERES*4) shape the G1 array-uniform
  // packer (sceneSelenaWriteArrayUniformField) expects for a
  // `context { spheres : array<vec4,32> }` field -- used by surface/
  // surface-below/caustics/compound-shadow. Mirrors
  // sceneWaterWriteObjectSphereBuffer's per-sphere (x,y,z,radius) packing
  // exactly, so the Selena context array and the hand-written SSBO carry
  // byte-identical sphere data for the same frame.
  function sceneWaterSpheresContextArray(system: any) {
    var spheres = (system && Array.isArray(system.waterObjectSpheres)) ? system.waterObjectSpheres : [];
    var out = new Float32Array(WATER_MAX_DISPLACEMENT_SPHERES * 4);
    for (var i = 0; i < spheres.length && i < WATER_MAX_DISPLACEMENT_SPHERES; i++) {
      var sphere = spheres[i] || {};
      var offset = i * 4;
      out[offset] = sceneNumber(sphere.x, 0);
      out[offset + 1] = sceneNumber(sphere.y, 0);
      out[offset + 2] = sceneNumber(sphere.z, 0);
      out[offset + 3] = Math.max(0.0001, sceneNumber(sphere.radius, 0));
    }
    return out;
  }

  // sceneWaterSelenaUsesPass gates a pass on its Selena WGSL+descriptor both
  // being present (a pass-specific caller may AND in additional conditions,
  // e.g. sceneWaterPoolUsesSelena's "not rounded" check below).
  function sceneWaterSelenaUsesPass(entry: any, wgslField: any, descKey: any) {
    var wgsl = entry && typeof entry[wgslField] === "string" ? entry[wgslField].trim() : "";
    if (!wgsl) return false;
    var descriptors = entry && entry.shaderDescriptors;
    var layout = descriptors && typeof descriptors === "object" ? descriptors[descKey] : null;
    return !!(layout && typeof layout === "object" && layout.uniformBlock);
  }

  // sceneWaterSelenaMaterial resolves+memoizes the Selena "material"
  // envelope the generic getSelenaPipeline/createSelenaBindGroup (mesh kind)
  // and getSelenaPostPipeline/createSelenaPostBindGroup (post kind) paths
  // expect: a single combined vertex+fragment WGSL module (every Selena
  // water shader emits one module with both entry points, unlike the
  // hand-written contract which often splits vertex/fragment into two WGSL
  // sources) plus its host binding descriptor (entry.shaderDescriptors[descKey],
  // already compiled for the WebGL2 path -- Selena's bindings.Layout is
  // backend-agnostic, see selena_glsl.go / selena_wgsl_binding_test.go
  // TestWaterSelenaWGSLDescriptorMatchesBindings). Returns null when either
  // the WGSL or descriptor is missing, so the caller falls back to the
  // hand-written path. The resolved material is memoized on
  // `system[memoSlot]` (one stable object per pass per system, so
  // getSelenaPipeline's per-material pipeline memo and
  // createSelenaBindGroup's per-owner bind-group pool stay warm across
  // frames); callers still assign a FRESH customUniforms object every call
  // (uniform VALUES are per-frame, only the WGSL/layout identity is stable).
  function sceneWaterSelenaMaterial(system: any, entry: any, wgslField: any, descKey: any, memoSlot: any) {
    if (!system) return null;
    var wgsl = entry && typeof entry[wgslField] === "string" ? entry[wgslField].trim() : "";
    if (!wgsl) return null;
    var descriptors = entry && entry.shaderDescriptors;
    var layout = descriptors && typeof descriptors === "object" ? descriptors[descKey] : null;
    if (!layout || typeof layout !== "object" || !layout.uniformBlock) return null;

    var material = system[memoSlot];
    if (!material || material._gosxSelenaWGSLSrc !== wgsl || material._gosxSelenaLayoutRef !== layout) {
      material = { shaderBackend: "selena", customVertexWGSL: wgsl, customFragmentWGSL: wgsl, shaderLayout: layout };
      material._gosxSelenaWGSLSrc = wgsl;
      material._gosxSelenaLayoutRef = layout;
      system[memoSlot] = material;
    }
    return material;
  }

  // sceneWaterPoolSelenaRenderContext builds the per-frame name→value
  // uniform map (renderContext.uniforms) plus the StateGrid size
  // (renderContext.grid) for the pool pass. It reads the ALREADY-COMPUTED
  // per-frame derivations sceneWaterUniformData stamps onto the system
  // (waterPoolWidth/Height/Length, waterLightDir, waterResolution) rather
  // than recomputing them, so the Selena path and the hand-written path see
  // byte-identical pool geometry/lighting inputs for the same entry config.
  // mvp/normalMatrix are NOT included here: sceneSelenaUniformValue already
  // supplies those automatically (reserved auto-uniforms, priority before
  // renderContext.uniforms) from scratchSelenaViewProjection.
  // sceneWaterPoolSelenaRenderContext builds the per-frame name→value
  // uniform map (renderContext.uniforms) plus the StateGrid size
  // (renderContext.grid) for the pool pass. It reads the ALREADY-COMPUTED
  // per-frame derivations sceneWaterUniformData stamps onto the system
  // (waterPoolWidth/Height/Length, waterCornerRadius, waterLightDir,
  // waterResolution) rather than recomputing them, so the Selena path and
  // the hand-written path see byte-identical pool geometry/lighting inputs
  // for the same entry config. cornerRadius/poolShape feed pool.sel's own
  // `poolShape > 0.5 && cornerRadius > 0.0001` gate (mirroring the
  // hand-written pool.vertex.sel contract exactly): poolShape is derived
  // straight from entry.poolShape (wgpuSceneWaterPoolShapeRounded), independent
  // of whatever radius clamping sceneWaterUniformData already applied to
  // waterCornerRadius, so the shader's own gate is the single source of
  // truth for whether the rounded geometry is actually active.
  function sceneWaterPoolSelenaRenderContext(system: any) {
    var light = (system && system.waterLightDir) || { x: 0.3, y: 0.9, z: 0.45 };
    var entry = (system && system.entry) || {};
    return {
      uniformSlotSuffix: "water-pool-" + String((system && system.id) || "water"),
      uniforms: {
        poolWidth: sceneNumber(system && system.waterPoolWidth, 1),
        poolLength: sceneNumber(system && system.waterPoolLength, 1),
        poolHeight: sceneNumber(system && system.waterPoolHeight, 1),
        cornerRadius: sceneNumber(system && system.waterCornerRadius, 0),
        poolShape: wgpuSceneWaterPoolShapeRounded(entry) ? 1 : 0,
        lightDir: [sceneNumber(light.x, 0.3), sceneNumber(light.y, 0.9), sceneNumber(light.z, 0.45)],
      },
      grid: sceneNumber(system && system.waterResolution, 256),
    };
  }

  // sceneWaterPoolUsesSelena gates the new path: the Selena WGSL+descriptor
  // must both be present. pool.sel now ports the rounded-corner geometry
  // (see pool.sel's header comment), so both the box and rounded shapes
  // route through the Selena path; `rounded` is accepted for call-site
  // symmetry with sceneWaterSelenaUsesPass callers but no longer used to
  // force a fallback.
  function sceneWaterPoolUsesSelena(entry: any, rounded: any) {
    return sceneWaterSelenaUsesPass(entry, "poolSelenaWGSL", "pool");
  }

  // sceneWaterCameraPosFromCam extracts the water shaders' "cameraPos"
  // convention from the normalized camera object. It matches the
  // world-space eye position in FrameUniforms.cameraPos.
  function sceneWaterCameraPosFromCam(cam: any) {
    if (!cam) return { x: 0, y: 0, z: 0 };
    return {
      x: sceneNumber(cam.x, 0),
      y: sceneNumber(cam.y, 0),
      z: cam.mode === "ortho2d" ? 0 : sceneNumber(cam.z, 0),
    };
  }

  function sceneWaterSurfaceUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "surfaceSelenaWGSL", "surface");
  }

  function sceneWaterSurfaceBelowUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "surfaceBelowSelenaWGSL", "surfaceBelow");
  }

  function sceneWaterCausticsSelenaMaterial(system: any, entry: any) {
    var material = sceneWaterSelenaMaterial(system, entry, "causticsSelenaWGSL", "caustics", "_selenaCausticsMaterial");
    if (!material) return null;
    // objectShadowTexture: the SAME "gosx:water:<id>:shadow" resource-ref
    // slot water-pool.sel already binds as `shadowTexture` (resolves to
    // system.objectShadowView, sceneSelenaLiveTextureView's "shadow"/
    // "objectShadow" case). Closes M2's meshShadowTextureOcclusion gap --
    // see caustics.sel's header RESOLVED note.
    material.customUniforms = {
      height: sceneWaterSelenaResourceRef(system, "state"),
      objectShadowTexture: sceneWaterSelenaResourceRef(system, "shadow"),
    };
    return material;
  }

  function sceneWaterCausticsUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "causticsSelenaWGSL", "caustics");
  }

  // objectCenterY joined the shared context base for object-shadow.sel's P2
  // (water-parity-campaign) analytic rewrite, which reconstructs a 3D
  // world-space floor point and needs the object's full 3D center (not just
  // X/Z) for the sphereSoftShadow/cubeOcclusion terms. compound-shadow.sel's
  // compiled layout has no "objectCenterY" uniform field, so sharing this
  // base with sceneWaterCompoundShadowSelenaRenderContext is harmless --
  // sceneSelenaUniformData only reads uniforms.* keys that are actually
  // present in the COMPILED layout's fields (extra keys are ignored).
  function sceneWaterObjectShadowSelenaContextBase(system: any) {
    var light = (system && system.waterLightDir) || { x: 0.3, y: 0.9, z: 0.45 };
    var center = (system && system.waterObjectCenter) || { x: 0, y: 0, z: 0 };
    return {
      lightDir: [sceneNumber(light.x, 0.3), sceneNumber(light.y, 0.9), sceneNumber(light.z, 0.45)],
      objectCenterX: sceneNumber(center.x, 0),
      objectCenterY: sceneNumber(center.y, 0),
      objectCenterZ: sceneNumber(center.z, 0),
    };
  }

  function sceneWaterObjectShadowSelenaMaterial(system: any, entry: any) {
    var material = sceneWaterSelenaMaterial(system, entry, "objectShadowSelenaWGSL", "objectShadow", "_selenaObjectShadowMaterial");
    if (!material) return null;
    var half = (system && system.waterObjectHalfSize) || { x: 0, y: 0, z: 0 };
    material.customUniforms = {
      objectKind: sceneNumber(system && system.waterObjectKind, 0),
      objectEnabled: (system && system.waterObjectActive) ? 1 : 0,
      poolWidth: sceneNumber(system && system.waterPoolWidth, 1.5),
      poolLength: sceneNumber(system && system.waterPoolLength, 1.5),
      // poolHeight: the P2 analytic rewrite reconstructs a 3D floor point at
      // y = -poolHeight (matching caustics.sel's own floor-plane convention,
      // including its identical sceneNumber(...,1) fallback -- see
      // sceneWaterCausticsSelenaRenderContext above) instead of working
      // purely in UV space, so the live pool depth must reach the shader
      // instead of pinning to the compiled default.
      poolHeight: sceneNumber(system && system.waterPoolHeight, 1),
      objectRadius: sceneNumber(system && system.waterObjectRadius, 0.1),
      objectHalfX: sceneNumber(half.x, 0.1),
      objectHalfY: sceneNumber(half.y, 0.1),
      objectHalfZ: sceneNumber(half.z, 0.1),
    };
    return material;
  }

  function sceneWaterObjectShadowSelenaRenderContext(system: any) {
    return {
      uniformSlotSuffix: "water-object-shadow-" + String((system && system.id) || "water"),
      uniforms: sceneWaterObjectShadowSelenaContextBase(system),
    };
  }

  function sceneWaterCompoundShadowSelenaMaterial(system: any, entry: any) {
    var material = sceneWaterSelenaMaterial(system, entry, "compoundShadowSelenaWGSL", "compoundShadow", "_selenaCompoundShadowMaterial");
    if (!material) return null;
    material.customUniforms = {
      sphereCount: sceneNumber(system && system.waterObjectSphereCount, 0),
      objectEnabled: (system && system.waterObjectActive) ? 1 : 0,
      objectTop: sceneNumber(system && system.waterObjectCenter && system.waterObjectCenter.y, 0) + Math.max(
        sceneNumber(system && system.waterObjectHalfSize && system.waterObjectHalfSize.y, 0),
        sceneNumber(system && system.waterObjectRadius, 0)
      ),
      poolWidth: sceneNumber(system && system.waterPoolWidth, 1.5),
      poolLength: sceneNumber(system && system.waterPoolLength, 1.5),
    };
    return material;
  }

  function sceneWaterObjectShadowUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "objectShadowSelenaWGSL", "objectShadow");
  }

  function sceneWaterCompoundShadowUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "compoundShadowSelenaWGSL", "compoundShadow");
  }

  function sceneWaterObjectMeshShadowSelenaMaterial(system: any, entry: any) {
    var material = sceneWaterSelenaMaterial(system, entry, "objectMeshShadowSelenaWGSL", "objectMeshShadow", "_selenaObjectMeshShadowMaterial");
    if (!material) return null;
    material.customUniforms = {
      poolHalfW: sceneNumber(system && system.waterPoolWidth, 1.5),
      poolHalfL: sceneNumber(system && system.waterPoolLength, 1.5),
    };
    return material;
  }

  function sceneWaterObjectMeshShadowSelenaRenderContext(system: any) {
    var light = (system && system.waterLightDir) || { x: 0.3, y: 0.9, z: 0.45 };
    return {
      uniformSlotSuffix: "water-object-mesh-shadow-" + String((system && system.id) || "water"),
      uniforms: {
        lightDir: [sceneNumber(light.x, 0.3), sceneNumber(light.y, 0.9), sceneNumber(light.z, 0.45)],
      },
    };
  }

  function sceneWaterObjectMeshShadowUsesSelena(entry: any) {
    return sceneWaterSelenaUsesPass(entry, "objectMeshShadowSelenaWGSL", "objectMeshShadow");
  }

  // GPU-faithful hash mirroring the WebGPU/WebGL seedDrops kernel's
  // hash01(n)=fract(sin(n)*k) (see 16-scene-webgl.js's identical
  // sceneWaterHash01/sceneWaterBuildSeedDrops -- duplicated here rather than
  // shared because bootstrap-feature-scene3d-webgpu.js's build bundles
  // 16a-scene-webgpu.js WITHOUT 16-scene-webgl.js, see build-bootstrap.mjs).
  function sceneWaterSelenaHash01(n: any) {
    var v = Math.sin(n) * 43758.5453123;
    return v - Math.floor(v);
  }

  // sceneWaterSelenaSeedDropsContextArray builds the seed kernel's
  // `context { drops : array<vec4,64> }` value: per-drop hashed UV centers
  // (host-side, since seed.sel's context contract carries pre-computed drops
  // rather than a loop-local RNG) with the polarity folded into a signed
  // strength component, replicating the hardcoded seedDrops kernel's
  // hash01(jf*12.9898+seedSalt+0.173)/hash01(jf*78.233+seedSalt*1.371+0.719)
  // + select(1,-1,(j&1u)==0u) math exactly (SCENE_WATER_COMPUTE_SOURCE
  // above). `.z` is unused by seed.sel's body (only `.xy`/`.w` are read) but
  // packed as 0 for a well-formed vec4.
  function sceneWaterSelenaSeedDropsContextArray(count: any, seedSalt: any, dropStrength: any) {
    var n = Math.max(0, Math.min(64, Math.floor(count)));
    var out = new Float32Array(64 * 4);
    for (var j = 0; j < n; j++) {
      var jf = j + 1;
      out[j * 4 + 0] = sceneWaterSelenaHash01(jf * 12.9898 + seedSalt + 0.173);
      out[j * 4 + 1] = sceneWaterSelenaHash01(jf * 78.233 + seedSalt * 1.371 + 0.719);
      out[j * 4 + 2] = 0;
      out[j * 4 + 3] = dropStrength * ((j & 1) === 0 ? -1 : 1);
    }
    return out;
  }

  // sceneWaterDisplacementSpheresContextArray packs a plain JS sphere list
  // ({x,y,z,radius}[]) into the flat Float32Array(WATER_MAX_DISPLACEMENT_
  // SPHERES*4) shape the G1 array-uniform packer expects for the
  // displacement kernel's `context { spheres : array<vec4,32> }` field.
  // Deliberately separate from sceneWaterSpheresContextArray (which reads
  // system.waterObjectSpheres): the displacement kernel's per-dispatch
  // spheres come from system._waterComputeObjectState.spheres (see
  // sceneWaterDisplacementSelenaRenderContext below), which stays correct
  // for the one-shot objectDisplacementEvents path where
  // system.waterObjectSpheres is NOT refreshed (sceneWaterObjectState skips
  // all system-field mutation when called with transientObject:true).
  function sceneWaterDisplacementSpheresContextArray(list: any) {
    var spheres = Array.isArray(list) ? list : [];
    var out = new Float32Array(WATER_MAX_DISPLACEMENT_SPHERES * 4);
    for (var i = 0; i < spheres.length && i < WATER_MAX_DISPLACEMENT_SPHERES; i++) {
      var sphere = spheres[i] || {};
      var offset = i * 4;
      out[offset] = sceneNumber(sphere.x, 0);
      out[offset + 1] = sceneNumber(sphere.y, 0);
      out[offset + 2] = sceneNumber(sphere.z, 0);
      out[offset + 3] = Math.max(0.0001, sceneNumber(sphere.radius, 0));
    }
    return out;
  }

  // sceneWaterComputeStageFields maps a compute stage name to its additive
  // WaterSystem entry slots: wgslField is the entry-level field name (e.g.
  // "seedSelenaWGSL", matching WaterSystemIR's json tag / page.gsx's prop
  // name -- NOT the Go-side WaterDemoData top-level key, which carries a
  // "water" prefix, e.g. data.waterSeedSelenaWGSL, see selena_glsl.go's
  // waterSelenaComputeWGSLData/page.gsx's seedSelenaWGSL={data.waterSeedSelenaWGSL}),
  // descKey matching shaderDescriptors.
  function sceneWaterComputeStageFields(stage: any) {
    switch (stage) {
    case "seed": return { wgslField: "seedSelenaWGSL", descKey: "seed", memoSlot: "_selenaSeedMaterial" };
    case "drop": return { wgslField: "dropSelenaWGSL", descKey: "drop", memoSlot: "_selenaDropMaterial" };
    case "displacement": return { wgslField: "displacementSelenaWGSL", descKey: "displacement", memoSlot: "_selenaDisplacementMaterial" };
    case "simulation": return { wgslField: "simulationSelenaWGSL", descKey: "simulation", memoSlot: "_selenaSimulationMaterial" };
    case "normal": return { wgslField: "normalSelenaWGSL", descKey: "normal", memoSlot: "_selenaNormalMaterial" };
    default: return null;
    }
  }

  function sceneWaterComputeStageUsesSelena(entry: any, stage: any) {
    var fields = sceneWaterComputeStageFields(stage);
    if (!fields) return false;
    return sceneWaterSelenaUsesPass(entry, fields.wgslField, fields.descKey);
  }

  // sceneWaterSeedSelenaRenderContext: seed kernel context = P{dropRadius} +
  // C{dropCount,drops[64]} (design doc 3.5). dropCount/dropStrength/
  // dropRadius derivations mirror sceneWaterUniformData's byte-packed
  // seedDrops/dropStrength/dropRadius clamps exactly (waterUniformScratchU[2],
  // waterUniformScratchF[8]/[9]) so the Selena path reproduces the SAME
  // per-drop values as the hardcoded seedDrops kernel for a given seedSalt.
  function sceneWaterSeedSelenaRenderContext(system: any, entry: any) {
    var count = Math.max(0, Math.min(64, Math.floor(sceneNumber(entry && entry.seedDrops, 7))));
    var dropStrength = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropStrength, 0.01)));
    var dropRadius = Math.max(0.0001, Math.min(0.5, sceneNumber(entry && entry.dropRadius, 0.03)));
    var seedSalt = Math.max(0, sceneNumber(system && system.seedSalt, 0));
    return {
      uniformSlotSuffix: "water-seed-" + String((system && system.id) || "water"),
      uniforms: {
        dropRadius: dropRadius,
        dropCount: count,
        drops: sceneWaterSelenaSeedDropsContextArray(count, seedSalt, dropStrength),
      },
    };
  }

  // sceneWaterDropSelenaRenderContext: drop kernel context = C{dropCenter,
  // dropRadius,dropStrength}, sourced from the SAME entry.dropX/dropZ/
  // dropEventRadius/dropEventStrength fields (with dropRadius/dropStrength
  // fallback) sceneWaterUniformData packs into interactiveDrop.xyzw
  // (waterUniformScratchF[48]-[51]).
  function sceneWaterDropSelenaRenderContext(system: any, entry: any) {
    var dropX = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropX, 0)));
    var dropZ = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropZ, 0)));
    var dropRadius = Math.max(0.0001, Math.min(0.5, sceneNumber(entry && entry.dropEventRadius, sceneNumber(entry && entry.dropRadius, 0.03))));
    var dropStrength = Math.max(-1, Math.min(1, sceneNumber(entry && entry.dropEventStrength, sceneNumber(entry && entry.dropStrength, 0.01))));
    return {
      uniformSlotSuffix: "water-drop-" + String((system && system.id) || "water") + (entry && entry._waterEventSlot !== undefined ? "-" + entry._waterEventSlot : ""),
      uniforms: {
        dropCenter: [dropX, dropZ],
        dropRadius: dropRadius,
        dropStrength: dropStrength,
      },
    };
  }

  // sceneWaterDisplacementSelenaRenderContext: displacement kernel context =
  // C{objectKind,displacementScale,objectCenter,objectPrevCenter,
  // objectRadius,objectHalfSize,sphereCount,spheres[32]}. Reads
  // system._waterComputeObjectState (stashed by sceneWaterUniformData every
  // call, including transientObject:true event calls) rather than the
  // system.waterObject* fields the render passes use, because those fields
  // are NOT refreshed during a one-shot objectDisplacementEvents dispatch
  // (sceneWaterObjectState skips system mutation when system is null) --
  // the stashed objectState is always the exact object the immediately-
  // preceding sceneWaterUniformData call computed, for both the continuous
  // per-frame dispatch and each individual event dispatch.
  function sceneWaterDisplacementSelenaRenderContext(system: any) {
    var state = (system && system._waterComputeObjectState) || {};
    var center = state.center || { x: 0, y: 0, z: 0 };
    var previous = state.previous || center;
    var half = state.halfSize || { x: 0, y: 0, z: 0 };
    var spheres = Array.isArray(state.spheres) ? state.spheres : [];
    return {
      uniformSlotSuffix: "water-displacement-" + String((system && system.id) || "water") + (system && system._waterEventSlotCurrent !== undefined ? "-" + system._waterEventSlotCurrent : ""),
      uniforms: {
        objectKind: sceneNumber(state.kind, 0),
        displacementScale: sceneNumber(state.displacementScale, 0),
        objectCenter: [sceneNumber(center.x, 0), sceneNumber(center.y, 0), sceneNumber(center.z, 0)],
        objectPrevCenter: [sceneNumber(previous.x, 0), sceneNumber(previous.y, 0), sceneNumber(previous.z, 0)],
        objectRadius: Math.max(0.0001, sceneNumber(state.radius, 0.0001)),
        objectHalfSize: [sceneNumber(half.x, 0), sceneNumber(half.y, 0), sceneNumber(half.z, 0)],
        sphereCount: Math.min(WATER_MAX_DISPLACEMENT_SPHERES, spheres.length),
        spheres: sceneWaterDisplacementSpheresContextArray(spheres),
      },
    };
  }

  // sceneWaterSimulationSelenaRenderContext: simulation kernel has no
  // context fields, only params waveSpeed/damping (simulation.sel:5-6) --
  // still supplied via renderContext.uniforms (the packer doesn't
  // distinguish param vs context provenance, see sceneSelenaUniformValue),
  // clamped exactly like the hardcoded path's waterUniformScratchF[6]/[7].
  function sceneWaterSimulationSelenaRenderContext(system: any, entry: any) {
    return {
      uniformSlotSuffix: "water-simulation-" + String((system && system.id) || "water"),
      uniforms: {
        waveSpeed: Math.max(0, Math.min(2, sceneNumber(entry && entry.waveSpeed, 1.0))),
        damping: Math.max(0, Math.min(1, sceneNumber(entry && entry.damping, 0.995))),
      },
    };
  }

  // Physical cell spacing is part of the normal contract: height deltas are
  // world-space values, so unit-length X/Z tangents would flatten the water
  // by resolution/(2*poolExtent) and suppress both optics and caustics.
  function sceneWaterNormalSelenaRenderContext(system: any) {
    var resolution = Math.max(1, sceneNumber(system && system.resolution, 256));
    var poolWidth = Math.max(0.0001, sceneNumber(system && system.waterPoolWidth, 1));
    var poolLength = Math.max(0.0001, sceneNumber(system && system.waterPoolLength, 1));
    return {
      uniformSlotSuffix: "water-normal-" + String((system && system.id) || "water"),
      uniforms: {
        cellSizeX: 2 * poolWidth / resolution,
        cellSizeZ: 2 * poolLength / resolution,
      },
    };
  }

  function sceneWaterComputeStageRenderContext(system: any, entry: any, stage: any) {
    switch (stage) {
    case "seed": return sceneWaterSeedSelenaRenderContext(system, entry);
    case "drop": return sceneWaterDropSelenaRenderContext(system, entry);
    case "displacement": return sceneWaterDisplacementSelenaRenderContext(system);
    case "simulation": return sceneWaterSimulationSelenaRenderContext(system, entry);
    case "normal": return sceneWaterNormalSelenaRenderContext(system);
    default: return null;
    }
  }

  // dispatchWaterPassSelena mirrors dispatchWaterPass's dispatch math and
  // ping-pong swap exactly (Math.ceil(system.cellCount/64) workgroups,
  // system.activeIndex toggling 0<->1 after the pass), but binds an
  // explicit {pipeline,bindGroup} pair (built fresh per kernel per frame from
  // the live renderContext) instead of the hardcoded
  // system.computeBindGroups[system.activeIndex] pair. sharedPass mirrors
  // dispatchWaterPass's sharedPass parameter -- see its comment.
  function dispatchWaterPassSelena(encoder: any, system: any, draw: any, sharedPass: any) {
    if (!system || !draw || !draw.pipeline || !draw.bindGroup) return 0;
    var pass = sharedPass || (encoder && encoder.beginComputePass({ label: "gosx-water-selena-compute-pass" }));
    if (!pass) return 0;
    pass.setPipeline(wgpuRequirePipeline(draw.pipeline));
    pass.setBindGroup(0, draw.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(system.cellCount / 64));
    if (!sharedPass) pass.end();
    system.activeIndex = system.activeIndex === 0 ? 1 : 0;
    return 1;
  }

  // Selena render materials lower stateAt(uv) to textureLoad so vertex and
  // fragment reads share the texture cache. The simulation itself remains a
  // storage-buffer compute pipeline. Refresh the sampled mirror after the
  // final normal pass, in the same command encoder, so all following
  // caustic/pool/surface passes observe the exact active ping-pong state.
  function syncWaterSampledState(encoder: any, system: any) {
    if (!encoder || typeof encoder.copyBufferToTexture !== "function" || !system) return 0;
    var resolution = Math.max(16, Math.floor(sceneNumber(system.resolution, 16)));
    var source = system.wake ? system.wake.buffer : system.activeIndex === 0 ? system.bufferA : system.bufferB;
    var destination = system.activeIndex === 0 ? system.stateTextureA : system.stateTextureB;
    if (!source || !destination) return 0;
    encoder.copyBufferToTexture(
      { buffer: source, bytesPerRow: resolution * 16, rowsPerImage: resolution },
      { texture: destination },
      [resolution, resolution, 1]
    );
    system.stateTextureSyncSeq = Math.max(0, Math.floor(sceneNumber(system.stateTextureSyncSeq, 0))) + 1;
    return 1;
  }
