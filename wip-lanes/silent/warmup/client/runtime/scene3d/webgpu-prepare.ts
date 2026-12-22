// Requests the pipelines a bundle needs before its frame is encoded.
  function prepareBundlePipelines(s: any, device: any, bundle: any, prepared: any, effects: any[], post: boolean, warmup?: any) {
    // The frame's own pipelines go first, so warm-up never claims one of them.
    prepareBundleSet(s, device, bundle, prepared, effects, post);
    if (warmup) wgpuDeferPipelines(s.pipelineGuard, "warmup", () => prepareWarmupPipelines(s, device, warmup, bundle, effects, post));
  }
  // Warm-up variants compile beside the frame and leave its prepared state alone.
  function prepareWarmupPipelines(s: any, device: any, warmup: any, live: any, effects: any[], post: boolean) { warmup.taken = true;
    var frame = { lean: s.pipeState._lp, shadows: s.pipeState.pbrShadowsActive, key: s.preparedPipelineKey, warm: s.warmPipelineKey };
    var wfx = sceneAtmosphereEffects(warmup.postEffects || [], live.environment); // the passes the post chain draws them with
    window.__gosx_scene3d_warmup_api?.pipelines?.(device, warmup.pipelines);
    s.preparedPipelineKey = s.warmupPipelineKey || "";
    for (var set of wgpuWarmupSets(s, live, warmup, post, wfx.length > 0)) prepareBundleSet(s, device, set, set.prepared, wfx.length ? wfx : effects, post || wfx.length > 0);
    wgpuPrewarmParticles(s, device, warmup.warmupParticles, wfx);
    if (wfx.length && s.temporalAA) s.temporalAA.prepare(wfx, true, s.pipeState.activeSampleCount, false, Array.isArray(warmup.warmupParticles) && warmup.warmupParticles.some((p: any) => p && p.particleMask));
    s.warmupPipelineKey = s.preparedPipelineKey;
    s.pipeState._lp = frame.lean; s.pipeState.pbrShadowsActive = frame.shadows; s.preparedPipelineKey = frame.key; s.warmPipelineKey = frame.warm;
  }
  function prepareBundleSet(s: any, device: any, bundle: any, prepared: any, effects: any[], post: boolean) {
    s.pipeState._lp = !wgpuBundleNeedsFullLayouts(bundle, s.pipeState);
    var materials = bundle.materials || [];
    var isDS = function(o: any, m: any) { return Boolean((o && (o.doubleSided || o.kind === "sprite")) || (m && (m.doubleSided || m.kind === "sprite"))); };
    var instancedVariants = (bundle.instancedMeshes || []).map(function(mesh: any) {
      var material = instancedMeshMaterial(mesh, materials), blend = scenePBRObjectRenderPass(mesh, material);
      return [blend, sceneTransmissionDepthWrite(mesh, material, blend === "opaque"), Boolean(material && material.detail), typeof mesh.cullKernelWGSL === "string" && !!mesh.cullKernelWGSL.trim(), isDS(mesh, material)].join(":");
    }).sort().join(",");
    var key = prepared ? [prepared.pipelineVariantHash, prepared.materialsHash, prepared.shadowPassHash, bundle.shadowAtlas, bundle.shadowAtlasSize, bundle.shadowAtlasMaxPixels, bundle.shadowMaxPixels, instancedVariants, (bundle.instancedMeshes || []).length, wgpuPointVariantKey(bundle.points, false), wgpuPointVariantKey(bundle.computeParticles, true), (bundle.waterSystems || []).length, s.pipeState.targetFormat, s.pipeState.activeSampleCount, s.pipeState._lp, s.pipeState.selectiveBloom, post, effects.map(function(effect: any) { return effect.kind + ":" + effect.mode; }).join(",")].join("|") : "";
    if (key && key === s.preparedPipelineKey) return;
    s.warmPipelineKey = "";
    var passes = prepared && prepared.pbrPasses || buildDrawList(bundle);
    var shadows = Array.isArray(bundle.lights) && bundle.lights.some(function(light: any) { return light.castShadow; });
    s.pipeState.pbrShadowsActive = shadows && bundle.lights.some(bundle.shadowAtlas ? wgpuShadowCasterIncludesPoint : wgpuShadowCaster);
    if (shadows) getShadowPipeline(s.pipeState, device, false);
    for (var blend of ["opaque", "alpha", "additive", "overlay"]) {
      var objects = passes[blend] || [];
      var depth = blend === "opaque";
      for (var object of objects) prepareBundleMeshPipeline(s, device, object, materials[object.materialIndex], blend === "overlay" ? scenePBRObjectBlendPass(object, materials[object.materialIndex]) : blend, depth, shadows);
    }
    for (var mesh of bundle.instancedMeshes || []) prepareBundleInstancedPipeline(s, device, mesh, materials, shadows);
    if ((bundle.instancedMeshes || []).some(webGPUBuiltinCullEligible)) window.__gosx_scene3d_api?.sceneWarmupInstancedCull?.(device);
    prepareBundlePointPipelines(s, device, bundle);
    if (bundle.waterSystems && bundle.waterSystems.length) sceneWebGPUWaterAPI()?.ensureWaterPipelines(s.waterState, s.pipeState, device);
    if (post) {
      if (!s.postProcessor) s.postProcessor = wgpuCreatePostChain(device, s.telemetryState.presentationFormat, function(message: any) { reportWebGPUFrameError(s.telemetryState, message); }, function(material: any, owner: any, context: any) {
        return sceneSelenaUniformData(material, owner, context, s.selenaState.frame);
      });
      s.postProcessor.preparePipelines(effects, s.pipeState.activeSampleCount);
    }
    s.initialPipelinesPrepared = true;
    s.preparedPipelineKey = key;
  }
  function prepareBundleMeshPipeline(s: any, device: any, object: any, material: any, blend: string, depth: boolean, shadows: boolean) {
    var reflected = sceneWebGPUObjectReflected(object);
    if (!getObjectSelenaPipeline(function(m: any, b: any, d: any, o: any) { return getSelenaPipeline(s.pipeState, s.selenaState, device, m, b, d, o); }, object, material, blend, sceneOverlayDepthState(object, depth))) {
      var ds = wgpuObjectIsDoubleSided(object, material);
      var objDepth = sceneOverlayDepthState(object, sceneTransmissionDepthWrite(object, material, depth)), objVar = pbrVariant(s.pipeState, s.gpuRes, device, material);
      var uv1 = window.__gosx_scene3d_asset_ext.uv1.gpuWanted(object, material);
      getPBRPipeline(s.pipeState, device, blend, objDepth, reflected ? "cw" : "ccw", objVar, uv1, ds);
    }
    if (shadows && object.castShadow) {
      getShadowPipeline(s.pipeState, device, reflected);
      if (material && typeof wgpuShadowMaterialAlphaCutoff === "function" && wgpuShadowMaterialAlphaCutoff(material) > 0) getShadowAlphaCutoutPipeline(s.pipeState, device, reflected);
    }
    if (webGPUObjectIsSkinned(object)) ensureElioSkinPipeline(s.pipeState, s.meshState, device);
    if (object.computedMorph) ensureComputedMorphPipeline(s.pipeState, s.meshState, device);
  }
  function prepareBundleInstancedPipeline(s: any, device: any, mesh: any, materials: any, shadows: boolean) {
    var material = instancedMeshMaterial(mesh, materials), meshBlend = scenePBRObjectBlendPass(mesh, material);
    var meshDepth = sceneOverlayDepthState(mesh, sceneTransmissionDepthWrite(mesh, material, meshBlend === "opaque")), meshDetail = pbrVariant(s.pipeState, s.gpuRes, device, material);
    var meshDS = Boolean((mesh && (mesh.doubleSided || mesh.kind === "sprite")) || (material && (material.doubleSided || material.kind === "sprite")));
    const solid = wgpuSolidInstance(s.pipeState, mesh, material, meshDetail, meshBlend, meshDepth, meshDS);
    if (solid)
      wgpuSolidInstancePipeline(s.pipeState, device, wgpuPBRUsesLean(s.pipeState, meshDetail));
    else getPBRInstancedPipeline(s.pipeState, device, meshBlend, meshDepth, meshDetail, meshDS);
    // The built-in kernel draws lit meshes with the plain instanced pipeline.
    if (solid && instancedMeshUsesCull(mesh)) wgpuSolidInstancePipeline(s.pipeState, device, wgpuPBRUsesLean(s.pipeState, meshDetail), true);
    else if (typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim()) getPBRInstancedCullPipeline(s.pipeState, device, meshBlend, meshDepth, meshDetail, meshDS);
    if (shadows && mesh.castShadow) getShadowInstancedPipeline(s.pipeState, device);
  }
  function wgpuAuthoredShaderModules(device: any, tag: string, vertWGSL: string, fragWGSL: string) {
    var v = device.createShaderModule({ label: tag + "vert", code: vertWGSL }); renderTruth().captureShaderInfo(v, tag + "vert");
    var f = vertWGSL === fragWGSL ? v : device.createShaderModule({ label: tag + "frag", code: fragWGSL }); if (f !== v) renderTruth().captureShaderInfo(f, tag + "frag");
    return { v, f, c: f === v ? [v] : [v, f] };
  }
  function wgpuPointBlendMode(b: any) { var v = typeof b === "string" ? b.toLowerCase() : ""; return v === "additive" || v === "alpha" ? v : "opaque"; }
  function wgpuPointEntrySpec(e: any, cp: boolean) {
    var b = wgpuPointBlendMode(cp ? e?.material?.blendMode : e?.blendMode);
    return { b, dw: cp ? (e?.depthWrite === true || (b === "opaque" && e?.depthWrite !== false)) : e?.depthWrite !== false, authored: Boolean(cp ? (e?.renderVertexWGSL && e?.renderFragmentWGSL) : (e?.customVertexWGSL && e?.customFragmentWGSL)) };
  }
  function wgpuPointVariantKey(list: any[], cp: boolean) { return (list || []).filter(function(e: any) { return e && sceneNumber(e.count, 0) > 0; }).map(function(e: any) { var p = wgpuPointEntrySpec(e, cp); return p.b + (p.dw ? 1 : 0) + (p.authored ? "a" : ""); }).sort().join(","); }
  function prepareBundlePointList(s: any, device: any, list: any[], cp: boolean) {
    for (var i = 0; list && i < list.length; i++) {
      var e = list[i]; if (!e || !(sceneNumber(e.count, 0) > 0)) continue;
      var p = wgpuPointEntrySpec(e, cp), id = (typeof e.id === "string" && e.id) ? e.id : (cp ? "cp-" : "points-") + i;
      if (p.authored && !s.drawState.pointsAuthoredLayerFailed.get(id)) buildAuthoredParticleOrPointsPipelineAsync(s.drawState, device, e, p.b, p.dw, id, cp);
      (cp ? getPointsPipeline : getPointsVertexPipeline)(s.pipeState, device, p.b, p.dw);
    }
  }
  function prepareBundlePointPipelines(s: any, device: any, bundle: any) {
    if (!s.drawState) return;
    prepareBundlePointList(s, device, bundle.points, false); prepareBundlePointList(s, device, bundle.computeParticles, true);
    if (s.drawState.computeParticleSystems && bundle.computeParticles && bundle.computeParticles.length) syncComputeParticleSystems(s.drawState, device, bundle.computeParticles);
  }
  function supportsBundle(bundle: any) { return !webGPUUnsupportedLineStyles(bundle) && webGPUCanUseThickWorldLines(bundle); }

// wgpuOceanEnsure returns the renderer for the environment's ocean features,
// rebuilding it when they change. null when it cannot be built.
function wgpuOceanEnsure(resources: any, device: any, env: any, textureCache: any) {
  const featureKey = (sceneOceanReflections(env.ocean.reflections) ? 1 : 0) + (env.sky && env.sky.mode === "physical" && env.sky.clouds ? 2 : 0) + (resources.fft?.ready && env.ocean.spectrum ? 4 : 0);
  if ((resources.renderer || resources.failed) && resources.featureKey !== featureKey) { if (resources.renderer) resources.renderer.dispose(); resources.renderer = null; resources.failed = false; }
  if (!resources.renderer && !resources.failed) {
    resources.featureKey = featureKey;
    resources.renderer = wgpuOceanCreate(resources, { device, textureCache }, featureKey);
    resources.failed = !resources.renderer;
  }
  return resources.renderer;
}

// wgpuOceanPrepare requests the ocean pipeline before the first draw.
function wgpuOceanPrepare(resources: any, device: any, opts: any) {
  if (opts.environment?.ocean) wgpuOceanEnsure(resources, device, opts.environment, opts.textureCache)?.prepare(opts);
}

// sceneCloudWebGPUPrepare requests the cloud pipeline before the first draw.
function sceneCloudWebGPUPrepare(resources: any,device: any,opts: any) {
 if(!sceneWebGPUCloudsEnabled(opts.environment,opts.meta))return;
 if(!resources.clouds)resources.clouds=createSceneCloudWebGPU(device);
 resources.clouds.prepare(opts);
}
