  // The WebGPU renderer. Its shaders, pipelines and passes are in the other webgpu-*.ts files of the chunk.
  function render(s: any, bundle: any, viewport: any, frameMeta?: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, pipelineGuard = s.pipelineGuard;
    if (typeof inflateSceneShaderLib === "function") {
      inflateSceneShaderLib(bundle);
    }
    adaptOrtho2DBoardBundle(bundle);
    if (!s.device) {
      startInit();
      return "pending";
    }
    if (s.initFailed || sceneWebGPUFailureReason(s)) return "failed";
    if (pipelineGuard.pending > pipelineGuard.deferredCount) return "pending";
    if (!bundle) return "empty";
    // Client-side producers own GPU resources and record commands into the
    // active frame. Scene3D owns pass lifetimes and submission. Shadow and
    // velocity hooks return draw counts for telemetry.
    const layer = frameMeta?.proceduralGeometry;
    const procedural = drawState.proceduralGeometry = typeof layer?.prepare === "function" && typeof layer?.drawColor === "function" ? layer : null;
    pipelineGuard.frameShadersStart = pipelineGuard.shadersCreated; pipelineGuard.framePipelinesStart = pipelineGuard.pipelinesCreated;
    telemetryState.executedPasses = []; telemetryState.shadowCasterCount = 0; telemetryState.clusteredLightCount = 0;

    const sceneFlags = (b: any) => ({
      hasPBRData: Boolean(b.worldMeshPositions && b.worldMeshNormals && Array.isArray(b.meshObjects) && b.meshObjects.length > 0),
      hasPointsData: (Array.isArray(b.points) && b.points.length > 0) || (Array.isArray(b.computeParticles) && b.computeParticles.length > 0),
      hasInstancedData: Array.isArray(b.instancedMeshes) && b.instancedMeshes.length > 0,
      hasWorldLines: hasWorldLineData(b), hasScreenLines: hasScreenLineData(b), hasSurfaces: hasSurfaceData(b), hasLabels: hasLabelData(b),
      hasWaterData: Array.isArray(b.waterSystems) && b.waterSystems.length > 0,
    });
    var { hasPBRData, hasPointsData, hasInstancedData, hasWorldLines, hasScreenLines, hasSurfaces, hasLabels, hasWaterData } = sceneFlags(bundle);
    if (hasWaterData && !(window as any).__gosx_scene3d_webgpu_water_api) {
      return sceneWebGPURequestLeaf(s, "webgpu-water");
    }
    if (!(window as any).__gosx_scene3d_webgpu_crowd_api && bundle.meshObjects?.some((o: any) => o?._crowdBatch || o?._crowdSkin)) {
      return sceneWebGPURequestLeaf(s, "webgpu-crowd");
    }
    if (!wgpuOceanReady(s, bundle.environment)) return "pending";
    const { updateWaterSystems, renderWaterObjectSceneTexturePasses, drawWaterPoolEntries, drawWaterSystemEntries,
      sceneWaterShaderSourcesFromEntries, sceneHydrateWaterEntriesFromSources } = sceneWebGPUWaterAPI() || sceneIdleWater;
    var incomingWaterShaderSourcesByID = bundle?.waterShaderSourcesByID && typeof bundle.waterShaderSourcesByID === "object" && Object.keys(bundle.waterShaderSourcesByID).length > 0 ? bundle.waterShaderSourcesByID : sceneWaterShaderSourcesFromEntries(bundle?.waterSystems);
    var pNode = s.canvas?.parentNode;
    wgpuAdoptWaterShaders(telemetryState, pNode, bundle, incomingWaterShaderSourcesByID, sceneHydrateWaterEntriesFromSources);
    var preparedScene = typeof prepareScene === "function" ? prepareScene(bundle, bundle.camera, viewport, s.lastPreparedScene, { mount: pNode || null, sentinels: pNode?.__gosxScene3DSentinels || null }) : null;
    if (preparedScene) {
      s.lastPreparedScene = preparedScene;
      bundle = preparedScene.ir || bundle;
      if (bundle && Array.isArray(bundle.waterSystems)) {
        bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
        if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
      }
      if (pNode) pNode.__gosxScene3DCSSDynamic = Boolean(preparedScene.cssDynamic);
      ({ hasPBRData, hasPointsData, hasInstancedData, hasWorldLines, hasScreenLines, hasSurfaces, hasLabels, hasWaterData } = sceneFlags(bundle));
    }
    webGPUReflectSerial++; webGPUBeginRetainedMeshFrame(meshState, bundle, preparedScene?.staticMeshes);
    webGPUPrepareMaterialFrame(uniformState.materialFrame, s.device, bundle, meshState.retainedMeshAttributeEpoch, function(usage: any, size: any) { return wgpuCreateTrackedBuffer(meshState, s.device, usage, size); }, meshState.pointsEntryGPUBuffers, preparedScene?.staticMeshes);
    meshState.instancedCacheOwnerEpoch += 1;
    webGPUSweepInstancedCacheOwners(drawState, s.device);
    if (!procedural && !hasPBRData && !hasPointsData && !(Array.isArray(bundle.ribbons) && bundle.ribbons.length > 0) && !(Array.isArray(bundle.deformables) && bundle.deformables.length > 0) && !(Array.isArray(bundle.splats) && bundle.splats.length > 0) && !hasInstancedData && !hasWorldLines && !hasScreenLines && !hasSurfaces && !hasLabels && !hasWaterData && !(bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.terrain || wgpuHasEnvAny(bundle.environment, ["foliage", "waterWakes", "selenaEffect"]))) && !s.skyResources.renderer && !s.oceanResources.renderer) {
      webGPUSweepMaterialFrame(uniformState.materialFrame, meshState.pointsEntryGPUBuffers);
      webGPUSweepRetainedMeshBuffers(meshState);
      return "empty";
    }

    var width = s.viewTarget ? s.viewTarget.width : s.canvas.width;
    var height = s.viewTarget ? s.viewTarget.height : s.canvas.height;
    if (width <= 0 || height <= 0) return "empty";

    // Opt-in perf instrumentation. Mirrors the WebGL renderer: when
    // window.__gosx_scene3d_perf is truthy, emit performance.mark +
    // measure pairs so a PerformanceObserver (installed by gosx perf's
    // instrument.js) can collect per-frame wall-clock durations.
    var perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
    if (perfEnabled) {
      performance.mark("scene3d-render-start");
    }

    // Determine post-processing. postFXForceDisabled (set by
    // disablePostProcessing(), the frame-error resilience "demote" step)
    // permanently overrides the authored post-FX chain for this renderer
    // instance — a scene that persistently fails post-FX allocation/
    // validation retries RAW rendering instead of drawing dead frames
    // forever with a poisoned post-FX target.
    bundle = sceneAtmosphereBundle(bundle, frameMeta);
    var postEffects = (Array.isArray(bundle.postEffects) ? bundle.postEffects : []).filter(function(effect: any) { return !pipelineGuard.disabled.has(effect.kind); });
    postEffects = sceneSpecularBloomEffects(bundle, postEffects, "webgpu", hasWorldLines || hasScreenLines || hasSurfaces || bundle.points?.length > 0 || hasWaterData || !!(bundle.environment && bundle.environment.ocean) || sceneWebGPUCloudsEnabled(bundle.environment, frameMeta), s.canvas.parentNode);
    var hasTransmission = sceneTransmissionPresent(bundle);
    var transmissionSettings = sceneTransmissionSettings(frameMeta, s.canvas.parentNode);
    transmissionSettings.screen = transmissionSettings.screen && hasTransmission && !s.postFXForceDisabled && !pipelineGuard.disabled.has("post");
    postEffects = wgpuConvertedEffects(postEffects, bundle, transmissionSettings.screen, pipelineGuard.disabled);
    postEffects = wgpuLazyOutputEffects(postEffects, bundle.environment, s.activePresentation.toneMappingMode === "extended");
    postEffects = wgpuViewEffects(s, postEffects, bundle.environment);
    var scaleRes = wgpuComputeFrameScaling(s, bundle, postEffects, width, height);
    var usePostProcessing = scaleRes.usePostProcessing, scaledW = scaleRes.scaledW, scaledH = scaleRes.scaledH, temporalUpscale = scaleRes.temporalUpscale;
    s.activePresentation.colorSpace = sceneWebGPUFrameColorSpace(s.colorSpace, usePostProcessing, postEffects);
    // Reconfigure the context ONLY if the surface actually changed (see
    // configureWebGPUCanvas: an unconditional configure() here was a per-frame
    // swapchain re-creation and a hard stall on Metal).
    configureWebGPUCanvas(telemetryState, s.device, s.canvas);
    // Nothing is submitted without the pass the scene needs.
    if (usePostProcessing && !s.postProcessor && !wgpuPostChainReady()) return sceneWebGPURequestLeaf(s, "webgpu-post");
    pipeState.targetFormat = usePostProcessing ? "rgba16float" : s.presentationFormat;
    pipeState.selectiveBloom = usePostProcessing && sceneSpecularBloomRequested(postEffects);
    var sampleCount = resolveWebGPUSampleCount(drawState, bundle);
    pipeState.activeSampleCount = sampleCount;
    pipeState.detailResources = sceneWebGPUEnsureDetailResources(s.device, pipeState.detailResources, bundle.materials, gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, WGSL_PBR_FRAGMENT, gpuRes);
    pipeState.detailEnabled = frameMeta?.detailEnabled !== false;
    if (pipeState.detailEnabled && pipeState.detailResources) sceneWebGPUDetailBakeResources(s.device, pipeState.detailResources, gpuRes.placeholderView);
    if (drawState.scenePicker && drawState.scenePicker.hasPending()) drawState.scenePicker.preparePipelines();
    prepareBundlePipelines(s, s.device, bundle, preparedScene, postEffects, usePostProcessing, frameMeta?.warmup);
    if (!pipeState._lp && !gpuRes.lobes?.bake) wgpuWarmLobeStack(s.device, gpuRes, bundle.materials);
    wgpuDeferPipelines(pipelineGuard, "taa", () => s.temporalAA.prepare(postEffects, usePostProcessing, sampleCount, temporalUpscale, bundle));
    wgpuDeferPipelines(pipelineGuard, "autoExposure", () => s.autoExposure.prepare(bundle.environment, usePostProcessing, temporalUpscale));
    wgpuPrepareEnvPipelines(s, bundle, frameMeta, usePostProcessing, sampleCount);
    if (pipelineGuard.coreError) return "failed";
    wgpuMarkOnce(s, "first-pipeline-request", pipelineGuard.created > 0);
    if (pipelineGuard.pending > pipelineGuard.deferredCount) return "pending";
    wgpuMarkOnce(s, "required-pipelines-ready", true);
    if (s.prepareOnly) return "prepared";
    // Optional passes whose pipelines are still compiling sit this frame out.
    if (pipelineGuard.deferredCount) postEffects = postEffects.filter(function(effect: any) { return !wgpuEffectDeferred(pipelineGuard, effect); });
    // Rigs drawn for the first time upload in budgeted batches over a few frames, not in one stall.
    if (webGPUStageSkinFirstUse(meshState, s.device, bundle, meshState.skinFirstUseBudget)) { pipelineGuard.changed(); return "pending"; }
    var wboitEnabled = usePostProcessing && Boolean(s.postProcessor?.wboitPass) && postEffects.some((e: any) => e?.kind === "wboit" && e.enabled !== false);
    var startPipeCount = pipelineGuard.pipelinesCreated;
    pipelineGuard.framePipelinesReady = wgpuFrameReady(
      s, drawState, pipelineGuard, bundle, postEffects,
      !!window.__gosx_scene3d_shadows_api?.sceneShadowAtlasLights(bundle) || hasInstancedData || hasWorldLines || hasScreenLines || hasSurfaces || hasLabels || hasWaterData || hasTransmission || wboitEnabled,
      hasPointsData, startPipeCount) && !pipelineGuard.pending;

    const frameLinear = usePostProcessing && sceneFrameLinear(postEffects); // else the shaders write display colors, as on the canvas
    // The render target sizes point sprites. The board projection shares
    // the logical viewport with the DOM overlays and pointer events.
    var cam = uploadFrameUniforms(uniformState, gpuRes, s.device,
      bundle.camera,
      scaledW, scaledH,
      wgpuToneMapMode(bundle.environment, frameLinear),
      { viewport, view: s.viewTarget?.view });
    uploadLights(uniformState, gpuRes, s.device, bundle.lights, wgpuPhysicalLights(bundle.environment));
    uploadFogUniforms(uniformState, gpuRes, s.device, bundle.environment);

    var lazyCamera = wgpuLazyCameraBeforeJitter(bundle.environment, uniformState);
    if (s.temporalAA.beginFrame(postEffects, { views: s.viewTarget, postProcessing: usePostProcessing, perspective: !!cam && cam.kind !== "orthographic" && !(bundle.camera && bundle.camera.mode === "ortho2d"), width: scaledW, height: scaledH,
      outputWidth: temporalUpscale ? width : scaledW, outputHeight: temporalUpscale ? height : scaledH, bundle: bundle, samples: sampleCount,
      view: uniformState.scratchViewMatrix, projection: uniformState._frameUniformF, projectionOffset: 16, viewProjection: uniformState.scratchSelenaViewProjection, now: performance.now() })) { s.device.queue.writeBuffer(gpuRes.frameUniformBuffer, 64, uniformState._frameUniformF, 16, 16); sceneMat4MultiplyInto(uniformState.scratchSelenaViewProjection, uniformState._frameUniformF.subarray(16, 32), uniformState.scratchViewMatrix); }

    // --- Shadow Pass ---
    var shadowLightMatrices: any = [null, null];
    var shadowLightIndices = [-1, -1];
    var activeShadowCount = 0;

    var encoder = s.device.createCommandEncoder({ label: "gosx-frame" }), crowdEncoder = encoder;
    timingState.gpuTimingFrameSeq += 1;
    drainDeferredGPUResources(timingState, false);
    var gpuTimingToken = beginGPUFrameTiming(timingState, s.device, encoder);
    // Per-pass stamps ride on the render-pass descriptors, so the slot must be
    // chosen before the shadow pass opens.
    pollGPUPassTimingReadback(timingState);
    beginGPUPassTimingFrame(timingState, s.device); pipelineGuard.frameCleanup = function() { if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; } endGPUPassTimingFrame(timingState, encoder); endGPUFrameTiming(timingState, encoder, gpuTimingToken); wgpuFinishGPUDrivenEncoding(gpuDriven, encoder); };
    uploadEnvUniforms(uniformState, gpuRes, s.device, selenaState.frame, bundle.environment, encoder);
    wgpuMirrorProbeStatus(telemetryState, uniformState.localProbes);
    var scopedFrameErrors = beginWebGPUErrorScope(telemetryState, s.device); wgpuUpdateLightGrid(s, bundle.environment?.clusteredLighting === true, scaledW, scaledH, cam, encoder); wgpuRecordClusteredPass(telemetryState);
    // Retain ownership before an atlas bake can suspend this frame for pipeline validation.
    sceneWebGPUSelenaSurfaceFrame(pipeState.selenaSurfaces);
    pipeState.detailResources = sceneWebGPUPrepareDetailFrame(s.device, pipeState.detailResources, bundle.materials, gpuRes.textureCache, {
      placeholderView: gpuRes.placeholderView, enabled: pipeState.detailEnabled,
    });
    // Reuse uniforms when color or detail controls change; retire buffers and
    // atlases that no longer belong to the active draw set.

    const { frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, frameTimeSeconds } = wgpuFrameClock(frameMeta);
    // Shader time is seekable; telemetry and compute retain wall time.
    selenaState.frame.time = frameMeta?.sceneTime ?? frameTimeSeconds; selenaState.frame.cameraProximity = Math.max(0, Math.min(1, sceneNumber(bundle.cameraProximity, 0))); wgpuSyncSelenaFrameState(selenaState, s.autoExposure, bundle, null, null, null);
    var computeParticleRecords = updateComputeParticleSystems(drawState, s.device, bundle.computeParticles, encoder, frameTimeSeconds);
    var computedMorphStats = updateComputedMorphMeshes(meshState, s.device, bundle, encoder);
    s.temporalAA.capturePreviousSkins(encoder, bundle.meshObjects); var deltaSeconds = wgpuFrameDelta(s, frameMeta, selenaState.frame.time); wgpuLazyWaterWakes(s, encoder, bundle, selenaState.frame.time, deltaSeconds, cam); var elioSkinStats = updateElioSkinnedMeshes(meshState, s.device, bundle, encoder, function() { return gpuPassTimestampWrites(timingState, "skin"); }); wgpuSyncElioSceneGraphs(s, encoder, bundle, cam, selenaState.frame.time, frameMeta, selenaState, false);
    var pbrSceneBuffers = hasPBRData ? ensurePBRSceneAttributeBuffers(meshState, s.device, bundle) : null;
    drawState.activePickMeshPositions = pbrSceneBuffers;
    if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) {
      bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
      bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
    }
    var waterDebugMode = sceneWebGPUWaterDebugMode(s.canvas);
    var waterUpdateStats = sceneWebGPUWaterDebugSkipsUpdate(waterDebugMode)
      ? updateWaterSystems([], encoder, frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, bundle, pbrSceneBuffers, scaledW, scaledH, waterState, s.device)
      : updateWaterSystems(bundle.waterSystems, encoder, frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, bundle, pbrSceneBuffers, scaledW, scaledH, waterState, s.device);
    // After frame uniform upload, cull before render passes.
    // Meshes without a cull kernel retain draw-all behavior.
    var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    var instancedDrawList = hasInstancedData
      ? buildInstancedDrawList(drawState, s.device, bundle, materials)
      : { opaque: [] as any[], alpha: [] as any[], additive: [] as any[], overlay: [] as any[] };
    // The culler copies the matrix into its own staging buffer before jitter.
    var gpuDriven = webGPUGPUDrivenHost(drawState, s.device);
    gpuDriven.beginFrame(bundle, encoder, { inlineCull: s.inlineCull, viewProjection: uniformState.scratchSelenaViewProjection, camera: cam, width: scaledW,
      height: scaledH, sampleCount: sampleCount, targetFormat: pipeState.targetFormat, specular: pipeState.selectiveBloom,
      opaque: instancedDrawList.opaque, materials: materials });
    var crowd = webGPUCrowdHost(drawState, s.device);
    crowdEncoder = wgpuEarlyCullEncoder(s, bundle, encoder);
    crowd.beginFrame(bundle, crowdEncoder, { now: selenaState.frame.time, viewProjection: uniformState.scratchSelenaViewProjection, width: scaledW, height: scaledH, sampleCount: sampleCount, targetFormat: pipeState.targetFormat, specular: pipeState.selectiveBloom });
    drawState.cullMaterials = materials; // the draw gate reads the same list
    updateInstancedCullSystems(drawState, s.device, bundle.instancedMeshes, encoder, uniformState.scratchSelenaViewProjection);
    var webGPUCullTotals = webGPUSummarizeCullSystems(drawState, s.device);

    var lightArray = wgpuShadowLights(bundle), sceneBounds = null, shadowMaxPixels = (typeof bundle.shadowMaxPixels === "number") ? bundle.shadowMaxPixels : 0;
    var shadowFrame = { submitted: [] as Array<() => void>, bundle: bundle, camera: cam, maxPixels: shadowMaxPixels, gpuDriven: gpuDriven, crowd: crowd, crowdEncoder: crowdEncoder, aspect: scaledW / scaledH, height: scaledH, buffers: pbrSceneBuffers, matrices: shadowLightMatrices, indices: shadowLightIndices };
    wgpuLazyCameraAfterJitter(lazyCamera);
    procedural?.prepare(encoder, { device: s.device, time: selenaState.frame.time, viewProjection: uniformState.scratchSelenaViewProjection, width: scaledW, height: scaledH });
    if (bundle.deformables?.length || s.deformableHost) (s.deformableHost || (window as any).__gosx_scene3d_deformable_api?.createDeformableHost?.({ s, createValidatedPipeline: wgpuCreateValidatedPipeline, requirePipeline: wgpuRequirePipeline, shadowInfo: () => ({ bgl: pipeState?.shadowBindGroupLayout }) }))?.syncAndStep(encoder, bundle, frameMeta); sceneBounds = wgpuRenderShadowAtlasTiles(s, drawState, encoder, bundle, cam, sceneBounds, { viewMatrix: uniformState.scratchViewMatrix, aspect: scaledW / scaledH, height: scaledH, pbrSceneBuffers });

    for (var li = 0; li < lightArray.length && activeShadowCount < s.shadowSlotLimit; li++) {
      if (s.shadowAtlasOwnedLights && s.shadowAtlasOwnedLights.has(li) && !(lightArray[li].areaLight >= 0)) continue;
      var light = lightArray[li];
      if (!wgpuShadowCaster(light)) continue;

      if (!sceneBounds) sceneBounds = wgpuSceneShadowBounds(drawState, s.device, bundle);

      // Projection validation happens before authored-order slot selection.
      // A malformed or unsupported spot consumes no slot and cannot crowd
      // out a later eligible light.
      var rawLightMatrix = sceneShadowLightSpaceMatrix(light, sceneBounds);
      if (!rawLightMatrix) continue;

      renderLightShadowCascades(s, encoder, light, li, activeShadowCount, rawLightMatrix, sceneBounds, shadowFrame);
      wgpuRecordShadowCasterPass(telemetryState, drawState.shadowSlots[activeShadowCount].held);
      activeShadowCount++;
    }
    if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; }

    // A light removal or newly invalid spot releases its no-longer-active
    // texture immediately. This mirrors WebGL slot retirement instead of
    // retaining stale GPU allocations until whole-renderer disposal.
    for (var staleShadowSlot = activeShadowCount; staleShadowSlot < drawState.shadowSlots.length; staleShadowSlot++) {
      if (drawState.shadowSlots[staleShadowSlot]) {
        destroyRendererGPUResource(drawState.shadowSlots[staleShadowSlot].texture);
        drawState.shadowSlots[staleShadowSlot] = null;
      }
    }

    pipeState.pbrShadowsActive = activeShadowCount > 0 || Boolean(s.shadowAtlasActive);
    uploadShadowUniforms(uniformState, gpuRes, s.device, drawState.shadowSlots, shadowLightMatrices, shadowLightIndices, lightArray); sceneSelenaFrameLighting(selenaState.frame, cam, uniformState.scratchViewMatrix, bundle, drawState.shadowSlots, shadowLightIndices, shadowLightMatrices, "gpu");

    var cameraData = uniformState._frameUniformF;
    var lazyFrame: any = { cameraPos: [cameraData[32], cameraData[33], cameraData[34]], viewProj: uniformState.scratchSelenaViewProjection, ...lazyCamera,
      bundle, cam, width: scaledW, height: scaledH, samples: sampleCount, time: selenaState.frame.time, dt: deltaSeconds, deltaSeconds, usePostProcessing, linear: frameLinear,
      pbrBuffers: pbrSceneBuffers,
      swRaster: bundle.swRaster, visBufferTile: bundle.visBufferTile, frameGraph: bundle.frameGraph || s.frameGraphTelemetry,
      directionalShadow: wgpuDirectionalShadow(drawState.shadowSlots, shadowLightIndices, lightArray), areaShadows: wgpuAreaShadows(drawState.shadowSlots, shadowLightIndices, lightArray),
    };
    // A pre-frame feature (the planar mirror) may draw with the frame bind group,
    // which holds the transmission texture, so size that texture first.
    if (!uniformState.transmissionResources) uniformState.transmissionResources = wgpuCreateTransmissionResources(s.device);
    uniformState.transmissionView = uniformState.transmissionResources.prepare(scaledW, scaledH, pipeState.targetFormat, transmissionSettings);
    if (!uniformState.transmissionView) uniformState.transmissionResources.fallback();
    var vis = wgpuLazyPreFrame(s, encoder, bundle, lazyFrame);

    // Create frame bind group.
    var shadowView0 = drawState.shadowSlots[0] ? drawState.shadowSlots[0].view : null;
    var shadowView1 = drawState.shadowSlots[1] ? drawState.shadowSlots[1].view : null;
    sceneTransmissionPublish(s.canvas.parentNode, hasTransmission ? uniformState.transmissionView ? "screen" : "environment" : "none");
    var frameBindGroup = createFrameBindGroup(uniformState, gpuRes, s.device, shadowView0, shadowView1, s.shadowAtlasBinding); wgpuSyncLeanFrameState(s, frameBindGroup);
    waterState.view = s.viewTarget?.view;
    var wots = renderWaterObjectSceneTexturePasses(sceneWebGPUWaterDebugSkipsDraw(waterDebugMode) ? [] : waterUpdateStats.records, encoder, bundle, materials, frameBindGroup, pbrSceneBuffers, scaledW, scaledH, !frameLinear, waterState, s.device);
    for (const k of ["Passes", "Targets", "Pixels", "MeshPasses", "MeshDrawCalls", "SelenaDrawCalls", "FallbackPasses", "CandidateObjects", "SelectedObjects", "FallbackMissingObjects", "FallbackMissingResources"]) {
      const f = "waterObjectTexture" + k; waterUpdateStats[f] += wots[f];
    }
    for (const k of ["Width", "Height", "PixelBudget"]) {
      const f = "waterObjectTexture" + k; waterUpdateStats[f] = Math.max(waterUpdateStats[f] || 0, wots[f] || 0);
    }
    waterUpdateStats.waterObjectTextureCandidateProfile = wots.waterObjectTextureCandidateProfile || waterUpdateStats.waterObjectTextureCandidateProfile;
    var mainColorView: any, mainResolveView: any = null, mainDepthTargetView: any, postTarget: any = null;
    if (usePostProcessing && !s.postProcessor) {
      s.postProcessor = wgpuCreatePostChain(s.device, s.presentationFormat, (msg: any) => reportWebGPUFrameError(telemetryState, msg), wgpuCreateSelenaPostBridge(selenaState));
    }
    var tw = usePostProcessing ? scaledW : width, th = usePostProcessing ? scaledH : height;
    var baseColor = usePostProcessing ? (postTarget = s.postProcessor.getSceneTarget(scaledW, scaledH), wgpuSyncSelenaFrameState(selenaState, null, null, postTarget, null, null), postTarget.colorView) : wgpuDeferredCanvasView(pipelineGuard, s.viewTarget || s.gpuCtx);
    if (sampleCount > 1) {
      mainColorView = ensureMSAAColor(pipeState, s.device, pipeState.targetFormat, tw, th, sampleCount); mainResolveView = baseColor;
      ensureMainDepth(pipeState, s.device, tw, th, sampleCount); mainDepthTargetView = pipeState.mainDepthView;
    } else {
      mainColorView = baseColor;
      if (usePostProcessing) mainDepthTargetView = postTarget.depthView;
      else { ensureMainDepth(pipeState, s.device, width, height, sampleCount); mainDepthTargetView = pipeState.mainDepthView; }
    }
    mainDepthTargetView = s.temporalAA.selectDepthView(mainDepthTargetView);
    if (s.viewTarget) s.viewTarget.depth = { view: mainDepthTargetView, samples: sampleCount };

    // Clear color.
    var toneStep = usePostProcessing && postEffects.find((effect: any) => effect.implicit);
    var bg = (typeof wgpuLazyOpticsClear === "function" && wgpuLazyOpticsClear(s, bundle, usePostProcessing ? postEffects : [])) || sceneRenderBackground(bundle.background, toneStep);


    var mainColorAttachment: any = {
      view: mainColorView,
      loadOp: "clear",
      storeOp: sampleCount > 1 && mainResolveView ? "discard" : "store",
      clearValue: { r: bg[0], g: bg[1], b: bg[2], a: bg[3] },
    };
    if (mainResolveView) {
      mainColorAttachment.resolveTarget = mainResolveView;
    }

    const specularAttachment = s.specularTarget.prepare(scaledW, scaledH, sampleCount, pipeState.selectiveBloom);
    if (s.postProcessor) s.postProcessor.setSpecularSource(s.specularTarget.view());
    var mainPassDescriptor: any = {
      colorAttachments: specularAttachment ? [mainColorAttachment, specularAttachment] : [mainColorAttachment],
      depthStencilAttachment: {
        view: mainDepthTargetView,
        depthLoadOp: "clear",
        depthClearValue: 1.0,
        depthStoreOp: "store",
      },
    };
    wgpuStoreContinuationColors(mainPassDescriptor, uniformState.transmissionView, wboitEnabled, computeParticleRecords);
    var mainStamps = gpuPassTimestampWrites(timingState, "main");
    if (mainStamps) mainPassDescriptor.timestampWrites = mainStamps;
    var occlusionSplitCtx = wgpuPrepareOcclusionMainPass(mainPassDescriptor, gpuDriven, crowd); (window as any).__gosx_scene3d_splat_api?.prepareWebGPU?.(encoder, { owner: s, canvas: s.canvas, device: s.device, bundle, camera: cam, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, viewProj: uniformState.scratchSelenaViewProjection, width: tw, height: th, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, depthFormat: "depth24plus", deformableHost: s.deformableHost, frameMeta });
    var mainPass = encoder.beginRenderPass(wgpuCloneRenderPassDescriptor(mainPassDescriptor));
    var skyState = "none";
    if (bundle.environment && bundle.environment.sky) {
      if (!s.skyResources.renderer) s.skyResources.renderer = wgpuCreateSkyRenderer(s.device, gpuRes.textureCache, gpuRes.placeholderView, gpuRes.placeholderCubeView);
      skyState = s.skyResources.renderer.draw(mainPass, { environment: bundle.environment, view: uniformState.scratchViewMatrix, camera: cam, aspect: scaledW / scaledH, linear: frameLinear, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom });
    }
    sceneCloudWebGPUDraw(s.skyResources, s.device, mainPass, { environment: bundle.environment, meta: frameMeta, view: uniformState.scratchViewMatrix, camera: cam, aspect: scaledW/scaledH, linear: frameLinear, format: pipeState.targetFormat, samples: sampleCount, timeSeconds: frameTimeSeconds });
    var visAPI = vis && wgpuLazyGlobal("visbuffer_wgpu_api");
    visAPI?.seedForwardPass({ owner: s, device: s.device, pass: mainPass, vis, samples: sampleCount, specular: pipeState.selectiveBloom,
      createPipeline: wgpuCreateValidatedPipeline, requirePipeline: wgpuRequirePipeline });
    if (s.canvas.parentNode) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-sky", skyState);


    var drawList = hasPBRData
      ? (preparedScene && preparedScene.pbrPasses ? preparedScene.pbrPasses : buildDrawList(bundle))
      : { opaque: [], alpha: [], additive: [] };
    var thickLineRecord = hasWorldLines ? webGPUThickLineRecord(drawState, bundle, s.canvas) : null;
    var worldLineEntries = hasWorldLines && !thickLineRecord ? webGPUWorldLinePasses(drawState, bundle) : [];
    var pointStats = webGPUPlannedPointStats(bundle, computeParticleRecords);
    var customMaterialStats = webGPUCustomMaterialStats(materials);
    wgpuResetFrameStats(telemetryState.frameStats, telemetryState.webGPUFrameProof);
    Object.assign(telemetryState.frameStats, {
      renderer: "webgpu", sampleCount, targetFormat: pipeState.targetFormat,
      meshObjects: Array.isArray(bundle.meshObjects) ? bundle.meshObjects.length : 0,
      retainedMeshObjects: sceneNumber(bundle.retainedMeshObjectCount, 0), retainedMeshVertices: sceneNumber(bundle.retainedMeshVertexCount, 0),
      worldBakedMeshObjects: sceneNumber(bundle.worldBakedMeshObjectCount, 0), worldBakedMeshVertices: sceneNumber(bundle.worldBakedMeshVertexCount, 0),
      bundleBuildCPUms: sceneNumber(bundle.bundleBuildCPUms, 0),
      plannerCPUms: sceneNumber(bundle.plannerTelemetry?.lastPlannerCPUms, 0),
      plannerFullVertexHashScans: sceneNumber(bundle.plannerTelemetry?.fullVertexHashScans, 0),
      meshDrawCalls: 0, meshViewCulled: webGPUCountViewCulledMeshObjects(bundle), meshUndrawable: webGPUCountUndrawableMeshObjects(bundle),
      skinnedMeshObjects: webGPUCountSkinnedMeshes(bundle),
      instancedMeshes: Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes.length : 0,
      instancedInstances: webGPUPlannedInstanceCount(bundle.instancedMeshes),
      cullDispatches: webGPUCullTotals.dispatches, cullSkippedDispatches: webGPUCullTotals.skipped, cullBuiltinSystems: webGPUCullTotals.builtin,
      lineEntries: thickLineRecord ? 1 : worldLineEntries.length, surfaceEntries: Array.isArray(bundle.surfaces) ? bundle.surfaces.length : 0,
    }, pointStats, computedMorphStats, elioSkinStats, customMaterialStats);
    telemetryState.frameStats.customMaterialFallbacks = customMaterialStats.customMaterialFallbacks;
    for (const k in waterUpdateStats) if (k !== "records") telemetryState.frameStats[k] = waterUpdateStats[k];
    telemetryState.frameStats.waterLightDirX = waterUpdateStats.waterLightDirX;
    telemetryState.frameStats.waterAuthoredCausticSourceBytes = waterUpdateStats.waterAuthoredCausticSourceBytes;
    telemetryState.frameStats.waterResolvedCausticSourceBytes = waterUpdateStats.waterResolvedCausticSourceBytes;
    telemetryState.frameStats.waterBundleCausticSourceBytes = waterUpdateStats.waterBundleCausticSourceBytes;

    // --- Render bundle decision ---
    //
    // Non-bundleable paths retain the direct encoder.
    var bundleableDraws = (hasPBRData && (drawList.opaque.length + drawList.alpha.length + drawList.additive.length) > 0) ||
      (hasInstancedData && (instancedDrawList.opaque.length + instancedDrawList.alpha.length + instancedDrawList.additive.length) > 0);
    var bundleReason = sceneWebGPUBundleIneligibleReason({
      // Both halves must exist. An implementation that can build a bundle but
      // not replay one would leave the frame blank.
      disabled: wgpuHasEnvAny(bundle.environment, ["foliage", "planarReflector", "waterWakes"]) && drawList.alpha.length + drawList.additive.length + instancedDrawList.alpha.length + instancedDrawList.additive.length > 0 ||
        Boolean(frameMeta?.frameRequest) || Boolean(bundle.splats?.length) || pipeState.selectiveBloom || hasTransmission || !!s.deformableHost?.hasActive() || (wboitEnabled && (drawList.alpha.length > 0 || instancedDrawList.alpha.length > 0)) || !webGPURenderBundlesEnabled() || Boolean(bundle.environment && bundle.environment.wind) ||
        typeof s.device.createRenderBundleEncoder !== "function" ||
        typeof mainPass.executeBundles !== "function",
      gpuDrivenSplit: gpuDriven.splitsMainPass(),
      hasWater: hasWaterData || Boolean(bundle.environment && bundle.environment.ocean),
      hasPoints: hasPointsData,
      hasLabels: hasLabels,
      hasScreenLines: hasScreenLines,
      hasSurfaces: hasSurfaces,
      hasWorldLines: hasWorldLines,
      hasDynamicMeshes: sceneWebGPUDrawListHasDynamicMesh(drawList, function(obj: any) {
        return webGPUObjectBlocksBundle(obj, materials);
      }),
      hasBundleableDraws: bundleableDraws,
    });
    var lazyMainPassRan = false;
    const runLazyMainPass = () => {
      if (lazyMainPassRan) return;
      lazyMainPassRan = true;
      wgpuRunLazyMainPass(s, mainPass, Object.assign(lazyFrame, { depthView: mainDepthTargetView, targetFormat: pipeState.targetFormat }),
        { colorFormats: specularAttachment ? [pipeState.targetFormat, "rgba16float"] : [pipeState.targetFormat], depthFormat: "depth24plus", sampleCount });
      mainPass.setBindGroup(0, frameBindGroup);
    };
    telemetryState.frameStats.bundleState = "direct";
    telemetryState.frameStats.bundleReason = bundleReason;
    telemetryState.frameStats.bundleEncodes = 0;
    telemetryState.frameStats.bundleReplays = 0;
    telemetryState.frameStats.bundleDraws = 0;
    telemetryState.frameStats.bundleStaticReplays = 0;

    if (bundleReason === "" && !vis) {
      if (!s.webGPUBundleCache) s.webGPUBundleCache = createSceneWebGPUBundleCache();
      var bundleLayoutKey = sceneWebGPUBundleLayoutKey(pipeState.targetFormat, "depth24plus", sampleCount);
      var bundleContext = { drawList, instancedDrawList, bundle, materials, frameBindGroup, pbrBuffers: pbrSceneBuffers };
      var verdict = s.webGPUBundleCache.plan(bundleLayoutKey, function(recorder: any) {
        encodeBundleableSceneDraws(drawState, s.device, recorder, bundleContext);
      }, wgpuStaticBundleGuard(s, preparedScene, bundleContext));
      if (!verdict.eligible) {
        bundleReason = verdict.reason;
        telemetryState.frameStats.bundleReason = bundleReason;
      } else if (verdict.reusable) {
        mainPass.executeBundles([s.webGPUBundleCache.bundle()]);
        s.webGPUBundleCache.markReplayed();
        telemetryState.frameStats.bundleState = "replayed";
      } else {
        var bundleEncoder = s.device.createRenderBundleEncoder({
          label: "gosx-scene-bundle",
          colorFormats: [pipeState.targetFormat],
          depthStencilFormat: "depth24plus",
          sampleCount: sampleCount,
        });
        encodeBundleableSceneDraws(drawState, s.device, bundleEncoder, bundleContext);
        var finishedBundle = bundleEncoder.finish({ label: "gosx-scene-bundle" });
        s.webGPUBundleCache.adopt(bundleLayoutKey, finishedBundle);
        mainPass.executeBundles([finishedBundle]);
        telemetryState.frameStats.bundleState = "encoded";
      }
      if (telemetryState.frameStats.bundleState !== "direct") { drawSurfacesAndLines("opaque"); drawSurfacesAndLines("alpha"); drawSurfacesAndLines("additive");
        var bundleStats = s.webGPUBundleCache.stats();
        telemetryState.frameStats.bundleEncodes = bundleStats.encodes;
        telemetryState.frameStats.bundleReplays = bundleStats.replays;
        telemetryState.frameStats.bundleDraws = bundleStats.draws;
        telemetryState.frameStats.bundleStaticReplays = bundleStats.staticReplays;
      }
    }

    // Draw PBR meshes, WebGPU-native instanced meshes, world lines, and textured surfaces.
    var waterDrawnBeforeAlpha = false, oceanOpts = wgpuBuildOceanOpts(s, bundle, cam, frameMeta, scaledW/scaledH, frameLinear, sampleCount, frameBindGroup);
    //
    wgpuDrawActiveEnv(s, mainPass, bundle, cam, scaledH, sampleCount, frameBindGroup);
    //
    const prepareOceanReflection = () => { const ocean = wgpuOceanLoaded(); if (!oceanOpts || !ocean || pipelineGuard.disabled.has("reflections")) return; const r = ocean.reflect(s.oceanResources, s.device, { environment: bundle.environment, meta: frameMeta, pass: mainPass, encoder, descriptor: mainPassDescriptor, width: scaledW, height: scaledH, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, camera: cam, linear: usePostProcessing, format: pipeState.targetFormat, samples: sampleCount, colorView: mainResolveView || mainColorView, depthView: mainDepthTargetView, frameData: uniformState._frameUniformF, frameGroup: (buffer = false) => _createFrameBindGroupUncached(uniformState, gpuRes, s.device, [shadowView0, shadowView1], buffer), draw: (pass = mainPass,group = frameBindGroup) => { pass.setPipeline(wgpuRequirePipeline(getPBRPipeline(pipeState, s.device, "opaque", true, "cw"))); pass.setBindGroup(0,group); drawPBRObjects(drawState, s.device, pass, sceneReflectOpaqueList(drawList.opaque, materials), bundle, materials, group, "opaque", true, pbrSceneBuffers, null); } }); mainPass = r.pass; oceanOpts.reflection = r.record; };
    //
    procedural?.drawColor(mainPass, { format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, viewProjection: uniformState.scratchSelenaViewProjection });
    function drawSurfacesAndLines(mode: string) {
      if (hasSurfaces) drawSurfaceEntries(drawState, s.device, mainPass, bundle, materials, mode, frameBindGroup);
      if (thickLineRecord) drawThickWorldLineEntries(drawState, s.device, mainPass, thickLineRecord, mode, frameBindGroup);
      else if (worldLineEntries.length > 0) drawWorldLineEntries(drawState, s.device, mainPass, worldLineEntries, mode, frameBindGroup);
    }
    if (telemetryState.frameStats.bundleState === "direct" && (hasPBRData || hasInstancedData || hasWorldLines || hasSurfaces)) {
      var opaque = visAPI ? visAPI.forwardOpaque(vis, drawList.opaque) : drawList.opaque;
      const runFormat = sampleCount === 1 && !specularAttachment && !vis && !frameMeta?.frameRequest &&
        !hasTransmission && !gpuDriven.splitsMainPass() && !hasSurfaces && !hasWorldLines ? pipeState.targetFormat : "";
      if (opaque.length > 0) {
        wgpuDrawOpaqueRun(s, mainPass, "gosx-main-opaque", opaque.length, runFormat, (target: any) =>
          drawPBRObjects(drawState, s.device, target, opaque, bundle, materials, frameBindGroup, "opaque", true, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest));
        telemetryState.executedPasses.push("main-pbr");
      }
      telemetryState.frameStats.meshDrawCalls += crowd.drawColor(mainPass, frameBindGroup, materials);
      if (instancedDrawList.opaque.length > 0) {
        wgpuDrawOpaqueRun(s, mainPass, "gosx-instanced-opaque", instancedDrawList.opaque.length, runFormat, (target: any) => {
          target.setBindGroup(0, frameBindGroup);
          drawInstancedMeshes(drawState, s.device, target, instancedDrawList.opaque, materials, "opaque", true);
        });
        telemetryState.executedPasses.push("instanced-pbr");
      }
      drawSurfacesAndLines("opaque");

      // Two-phase occlusion: end the early pass, cull against its depth, and
      // draw the newly visible instances in a late pass that loads it.
      mainPass = wgpuExecuteOcclusionMainPassSplit(encoder, mainPass, mainPassDescriptor, occlusionSplitCtx, frameBindGroup, materials, instancedDrawList.opaque);

      runLazyMainPass();
      prepareOceanReflection(); wgpuSyncSelenaFrameState(selenaState, null, null, null, oceanOpts?.reflection, null);
      if (hasWaterData && !sceneWebGPUWaterDebugSkipsDraw(waterDebugMode)) {
        Object.assign(telemetryState.frameStats, drawWaterPoolEntries(mainPass, waterUpdateStats.records, frameBindGroup, waterState, s.device));
        Object.assign(telemetryState.frameStats, drawWaterSystemEntries(mainPass, waterUpdateStats.records, frameBindGroup, cam, waterState, s.device));
        waterDrawnBeforeAlpha = true;
      }
      wgpuOceanStep(s.oceanResources, mainPass, oceanOpts);
      if (uniformState.transmissionView && postTarget) {
        mainPass.end();
        uniformState.transmissionResources.capture(encoder, postTarget.colorView); wgpuSyncSelenaFrameState(selenaState, null, null, postTarget, null, uniformState.transmissionView);
        gpuDriven.resumeMainPass(mainPassDescriptor); crowd.resumeMainPass(mainPassDescriptor);
        mainColorAttachment.loadOp = "load";
        if (specularAttachment) specularAttachment.loadOp = "load";
        mainPassDescriptor.depthStencilAttachment.depthLoadOp = "load";
        delete mainPassDescriptor["timestampWrites"];
        mainPass = encoder.beginRenderPass(mainPassDescriptor);
      }

      var wboitAlphaRes: ReturnType<typeof encodeWebGPUWBOITAlphaDraws> | undefined = encodeWebGPUWBOITAlphaDraws(s, { wboitEnabled, drawList, instancedDrawList, mainPass, mainPassDescriptor, mainColorAttachment, specularAttachment, mainDepthTargetView, encoder, scaledW, scaledH, sampleCount, postEffects, bundle, materials, frameBindGroup, pbrSceneBuffers, gpuDriven, crowd, frameRequest: frameMeta?.frameRequest });
      if (wboitAlphaRes) mainPass = wboitAlphaRes.pass;
      if (!wboitAlphaRes || !wboitAlphaRes.handledPBRAlpha) {
        if (drawList.alpha.length > 0) drawPBRObjects(drawState, s.device, mainPass, drawList.alpha, bundle, materials, frameBindGroup, "alpha", false, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest);
        if (instancedDrawList.alpha.length > 0) { mainPass.setBindGroup(0, frameBindGroup); drawInstancedMeshes(drawState, s.device, mainPass, instancedDrawList.alpha, materials, "alpha", false); }
      }
      drawSurfacesAndLines("alpha");

      // Additive pass.
      if (drawList.additive.length > 0) drawPBRObjects(drawState, s.device, mainPass, drawList.additive, bundle, materials, frameBindGroup, "additive", false, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest);
      if (instancedDrawList.additive.length > 0) { mainPass.setBindGroup(0, frameBindGroup); drawInstancedMeshes(drawState, s.device, mainPass, instancedDrawList.additive, materials, "additive", false); }
      drawSurfacesAndLines("additive");
    }

    runLazyMainPass();
    if (hasWaterData && !waterDrawnBeforeAlpha && !sceneWebGPUWaterDebugSkipsDraw(waterDebugMode)) {
      Object.assign(telemetryState.frameStats, drawWaterPoolEntries(mainPass, waterUpdateStats.records, frameBindGroup, waterState, s.device), drawWaterSystemEntries(mainPass, waterUpdateStats.records, frameBindGroup, cam, waterState, s.device));
    }
    wgpuOceanStep(s.oceanResources, mainPass, oceanOpts, prepareOceanReflection); wgpuDrawOverlayPass({ drawState, device: s.device, frameBindGroup, buffers: pbrSceneBuffers, stats: telemetryState.frameStats, frameRequest: frameMeta?.frameRequest }, mainPass, drawList, instancedDrawList, bundle, materials);

    // Board label glyphs (M1 GPU-text slice 2). Drawn after the opaque/alpha
    // board fills so the alpha-blended glyphs composite over the rects. Lives
    // outside the (hasPBRData || …) block above so a labels-only board still
    // paints text. blendMode "alpha", depthWriteEnabled false.
    if (hasLabels) {
      drawBoardLabels(drawState, s.device, mainPass, bundle, "alpha", false);
    }

    if (hasScreenLines) {
      drawScreenLines(drawState, s.device, mainPass, bundle, frameBindGroup);
    }

    // Draw points.
    if (hasPointsData) {
      mainPass.setBindGroup(0, frameBindGroup);
      wgpuPackPBRMaterialExtra(uniformState, null);
      // Create a dummy material bind group for group 1 (points pipeline layout requires it).
      var dummyMatBG = createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner);
      mainPass.setBindGroup(1, dummyMatBG, [0]);
      Object.assign(telemetryState.frameStats, drawPointsEntries(drawState, s.device, mainPass, bundle, cam, selenaState.frame.time));
      mainPass = s.drawComputeParticlePasses(encoder, mainPass, mainPassDescriptor, frameBindGroup, computeParticleRecords, bundle.environment, frameTimeSeconds, mainDepthTargetView);
    }

    if (bundle.ribbons?.length) window.__gosx_scene3d_ribbon_api?.webgpu(mainPass, { owner: s, device: s.device, create: wgpuCreateValidatedPipeline, require: wgpuRequirePipeline, format: pipeState.targetFormat, samples: pipeState.activeSampleCount, specular: pipeState.selectiveBloom, ribbons: bundle.ribbons, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, height: wgpuRibbonHeight(s, bundle.camera, scaledH) }); (window as any).__gosx_scene3d_splat_api?.drawWebGPU?.(mainPass, { owner: s, canvas: s.canvas, bundle, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, depthFormat: "depth24plus" }); wgpuRunLazyParticlePass(s, mainPass, Object.assign(lazyFrame, { depthView: mainDepthTargetView, targetFormat: pipeState.targetFormat }), { colorFormats: specularAttachment ? [pipeState.targetFormat, "rgba16float"] : [pipeState.targetFormat], depthFormat: "depth24plus", sampleCount }); mainPass.end(); // Ribbons (ribbon.ts); screen widths are CSS pixels, so the height is the displayed canvas height, not the render target's draw just before the main pass ends

    // GPU pick pass. Records only when a pick waits, and only ever touches
    // its own ID and depth textures. Runs after the main pass so every vertex
    // and instance-transform buffer the pick draws from already exists.
    // Pick coordinates map onto the main render target, so use the same
    // width/height the main pass used: scaled dimensions under post-FX,
    // canvas dimensions otherwise.
    if (drawState.scenePicker && drawState.scenePicker.hasPending()) {
      drawState.scenePicker.recordPickPass(encoder, bundle, usePostProcessing ? scaledW : width, usePostProcessing ? scaledH : height);
    }

    encodeWebGPUPostAndFrameEnd(s, encoder, usePostProcessing, { ...lazyCamera, vis, baseColor, postEffects: postEffects, wboitAccumulated: wboitAlphaRes?.handledPBRAlpha, postTarget: postTarget, depthView: mainDepthTargetView, samples: sampleCount, particles: computeParticleRecords, frameGroup: frameBindGroup, bundle: bundle, cam: cam, now: frameNowMS, dt: deltaSeconds, deltaSeconds, time: selenaState.frame.time, directionalShadow: lazyFrame.directionalShadow, areaShadows: lazyFrame.areaShadows, scaledW: scaledW, scaledH: scaledH, width: width, height: height, meta: frameMeta, targetFormat: pipeState.targetFormat, drawList: drawList, instancedDrawList: instancedDrawList, materials: materials, pbrBuffers: pbrSceneBuffers, viewMatrix: uniformState.scratchViewMatrix, viewProj: uniformState.scratchSelenaViewProjection, shadowView: shadowView0, shadowSampler: gpuRes.comparisonSampler, shadowMatrix: drawState.shadowSlots[0]?.cascades?.[0]?.lightMatrix || shadowLightMatrices[0] });
    endGPUFrameTiming(timingState, encoder, gpuTimingToken);
    gpuDriven.finishEncoding(encoder);
    crowd.finishEncoding(encoder);
    if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; }
    s.device.queue.submit([encoder.finish()]);
    shadowFrame.submitted.forEach((done) => done());
    wgpuTrackInFlight(telemetryState, s.device);
    if (gpuRes.lobes) wgpuReleaseLobeStacks(gpuRes, bundle.materials || []);
    wgpuReleaseRetiredTextures(gpuRes.textureCache._gosxGeneration); if (gpuRes.neuralTables) wgpuReleaseBRDFTables(gpuRes, false, bundle.materials);
    webGPUSweepMaterialFrame(uniformState.materialFrame, meshState.pointsEntryGPUBuffers);
    Object.assign(telemetryState.frameStats, gpuDriven.endFrame(s.webGPUAttributeSink), crowd.endFrame());
    pollGPUTimingReadback(timingState, s.device);
    // Pick readback starts after submit and does not wait in this frame.
    if (drawState.scenePicker) drawState.scenePicker.finishReadback();
    webGPUSweepRetainedMeshBuffers(meshState);
    Object.assign(telemetryState.frameStats, webGPURetainedMeshFrameStats(meshState));
    publishWebGPUFrameStats(telemetryState, telemetryState.frameStats);
    if (scopedFrameErrors) endWebGPUErrorScope(telemetryState, s.device, true);

    if (perfEnabled) {
      performance.mark("scene3d-render-end");
      performance.measure("scene3d-render", "scene3d-render-start", "scene3d-render-end");
      performance.clearMarks("scene3d-render-start");
      performance.clearMarks("scene3d-render-end");
    }
    s.initialPipelinesReady = true; wgpuFrameSettled(pipelineGuard, startPipeCount);
    if (s.preparedPipelineKey && !pipelineGuard.pending) s.warmPipelineKey = s.preparedPipelineKey;
    wgpuMarkOnce(s, "first-frame-submitted", true);
    return "submitted";
  }
  function dispose(s: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, ext = typeof window !== "undefined" ? window.__gosx_scene3d_asset_ext : null; s.pipelineGuard.release(s.rawDevice); s.viewColor?.texture.destroy(); window.__gosx_scene3d_splat_api?.dispose?.(s); window.__gosx_scene3d_splat_api?.dispose?.(s.canvas?.parentNode?.id || s.canvas?.id || "");
    if (telemetryState.rendererResourcesDisposed) return;
    s.opaqueRuns = null;
    telemetryState.rendererResourcesDisposed = true; clearTimeout(telemetryState.webGPUAttributeTimer); telemetryState.webGPUAttributeTimer = null; if (telemetryState.webGPUFrameProof) telemetryState.webGPUFrameProof.inFlight = 0;
    for (const fn of [
      () => s.skyResources.renderer?.dispose(), () => s.terrainResources.dispose?.(), () => sceneCloudDispose(s.skyResources),
      () => s.oceanResources.renderer?.dispose(), () => s.oceanResources.fft?.dispose(), () => sceneReflectDispose(s.oceanResources),
      () => wgpuSyncElioSceneGraphs(s, null, null, null, 0, null, selenaState, true), () => uniformState.transmissionResources?.dispose(),
      () => window.__gosx_scene3d_data_texture_api?.release?.(s.device),
      () => s.inspectState?.buffer.destroy(), () => s.shadowAtlas?.dispose(), () => destroyGPUTimingResources(timingState.gpuTiming), () => destroyGPUPassTimingResources(timingState),
      () => s.webGPUBundleCache?.invalidate(), () => wgpuReleaseBRDFTables(gpuRes, true), () => wgpuReleaseNeuralSky(gpuRes), () => wgpuReleaseLobeStacks(gpuRes), () => drawState.scenePicker?.dispose(), () => pipeState.nrT?.destroy(), () => pipeState.nrD?.destroy(), () => pipeState.sssT?.destroy(), () => pipeState.albT?.destroy(),
      () => ext?.uv1?.gpuDispose?.(s), () => ext?.color0?.gpuDispose?.(s), () => window.__gosx_scene3d_crowd_api?.dispose?.(s), () => window.__gosx_scene3d_crowd_api?.dispose(s.device), () => window.__gosx_scene3d_ribbon_api?.dispose(s), () => { s.deformableHost?.dispose(); s.deformableHost = drawState.deformableHost = null; },
      () => destroyRendererGPUResource(s.vsmCasterState?.shadowFrameBuffer), () => wgpuLazyDispose(s),
    ]) wgpuSafeDispose(fn);
    uniformState.transmissionResources = uniformState.transmissionView = s.shadowAtlas = s.skyResources.renderer = s.webGPUBundleCache = timingState.gpuTiming = drawState.scenePicker = drawState.activePickMeshPositions = pipeState.nrT = pipeState.nrV = pipeState.nrD = pipeState.nrDV = pipeState.sssT = pipeState.sssV = pipeState.albT = pipeState.albV = uniformState._ffg = uniformState._lfg = uniformState._lfc = uniformState._tfc = null;
    s.vsmCasterState = null;
    wgpuMaterialSamplerCache.delete(s); wgpuTextureMipCaches.delete(s);
    timingState.gpuTimingDisposed = true; timingState.lastGPUCompletionSample = timingState.lastGPUPerformanceSample = null;
    for (const ft of timingState.failedGPUTimings) wgpuSafeDispose(() => destroyGPUTimingResources(ft.timing));
    timingState.failedGPUTimings.length = 0;
    wgpuSafeDispose(() => drainDeferredGPUResources(timingState, true));
    timingState.deferredWaterTextureRetirements.length = timingState.deferredWaterSystemRetirements.length = 0;
    meshState.retainedMeshAttributeCache.forEach((v: any, k: any) => webGPURetireRetainedMeshEntry(meshState, k, v));
    for (const buffer of [gpuRes.frameUniformBuffer, gpuRes.lightStorageBuffer, gpuRes.rectLTCBuffer, gpuRes.fogUniformBuffer, gpuRes.envUniformBuffer, gpuRes.shadowUniformBuffer, gpuRes.dummyShadowAtlasUniformBuffer]) destroyRendererGPUResource(buffer);
    gpuRes.frameUniformBuffer = gpuRes.lightStorageBuffer = gpuRes.rectLTCBuffer = gpuRes.fogUniformBuffer = gpuRes.envUniformBuffer = gpuRes.shadowUniformBuffer = gpuRes.dummyShadowAtlasUniformBuffer = null;
    wgpuReleaseLightGrid(gpuRes);
    for (const rb of uniformState._retiredLightBuffers) destroyRendererGPUResource(rb);
    uniformState._retiredLightBuffers.length = 0;
    for (const resource of [meshState.positionBuffer, meshState.normalBuffer, meshState.tangentBuffer, s.uvBuffer, s.shadowPositionBuffer, drawState.shadowFrameBuffer, pipeState.mainDepthTexture, pipeState.mainMSAATexture]) destroyRendererGPUResource(resource);
    meshState.positionBuffer = meshState.normalBuffer = meshState.tangentBuffer = s.uvBuffer = s.shadowPositionBuffer = drawState.shadowFrameBuffer = null;
    pipeState.mainDepthTexture = pipeState.mainMSAATexture = null;
    s.startupTextures.forEach(destroyRendererGPUResource); s.startupTextures.length = 0;
    drawState.shadowFrameBindGroups.length = 0;
    meshState.pointsEntryGPUBuffers.forEach(destroyRendererGPUResource);
    uniformState.materialFrame.groups = []; uniformState.materialFrame.buffer = uniformState.materialFrame.data = null;
    drawState.boardGlyphAtlases.forEach((a: any) => { if (a) destroyRendererGPUResource(a.texture); });
    disposeComputeParticleSystems(drawState); sceneWebGPUWaterAPI()?.disposeWaterSystems(waterState);
    for (const r of drawState.instancedCullSystems.values()) wgpuSafeDispose(() => r?.system?.dispose?.());
    drawState.gpuDrivenHosts.forEach((h: any) => h.dispose());
    waterState.waterPoolPipelineCache = {}; pipeState.waterObjectMeshPipelineCache = {};
    pipeState.mainDepthView = pipeState.mainMSAAView = gpuRes.dummyShadowView = gpuRes.dummyShadowArrayView = gpuRes.placeholderView = gpuRes.placeholderCubeView = gpuRes.placeholderCubeArrayView = null;
    wgpuReleaseProbeArrays(uniformState.localProbes);
    for (var si = 0; si < drawState.shadowSlots.length; si++) { destroyRendererGPUResource(drawState.shadowSlots[si]?.texture); drawState.shadowSlots[si] = null; }
    s.shadowAtlasActive = false;
    var gen = gpuRes.textureCache._gosxGeneration;
    gen.disposed = true; gen.onResourceReady(); wgpuStartTextureRefinements(gen); wgpuReleaseRetiredTextures(gen);
    for (var record of gpuRes.textureCache.values()) if (record) {
      record.disposed = true; record.mipStreamRequest?.abort(); typeof wgpuRevokeBasisFallbackURL === "function" && wgpuRevokeBasisFallbackURL(record); record.basisFallbackURL = null;
      if (record.image) record.image.onload = record.image.onerror = null;
      destroyRendererGPUResource(record.texture);
    }
    wgpuSafeDispose(() => { sceneWebGPUDisposeDetail(pipeState.detailResources); sceneWebGPUDisposeSelenaSurfaces(pipeState.selenaSurfaces); }); pipeState.detailResources = null;
    for (const c of [meshState.pointsEntryGPUBuffers, uniformState.materialFrame.resources, drawState.boardGlyphAtlases, drawState.boardTextOwners, drawState.instancedCullSystems, drawState.instancedCacheOwners, drawState.gpuDrivenHosts, waterState.waterRenderPipelineCache, drawState.pointsAuthoredPipelineCache, drawState.pointsAuthoredLayerFailed, gpuRes.textureCache, selenaState.pipelineCache, selenaState.computePipelineCache, selenaState.postPipelineCache]) c.clear();
    pipeState.pipelineCache = {}; drawState.instancedGeometryCache = {}; meshState.pbrSceneAttributeCache = {};
    telemetryState.webGPUEssentialAttributeCache = Object.create(null);
    wgpuSafeDispose(() => { if (typeof wgpuDisposeShadowAlphaCutoutCache === "function") wgpuDisposeShadowAlphaCutoutCache(gpuRes); });
    gpuRes.defaultMaterialOwner = {}; drawState.thickLineOwner = {}; drawState.screenLineOwner = {};
    uniformState._frameBindGroupCache = s.lastPreparedScene = telemetryState.lastWebGPUFrameStats = null;
    s.preparedPipelineKey = s.warmPipelineKey = "";
    waterState.waterManifestShaderSourcesByID = null; waterState.activeWaterShaderSourcesByID = null;
    for (const r of [s.temporalAA, s.autoExposure, s.specularTarget, s.postProcessor]) wgpuSafeDispose(() => r?.dispose());
    s.postProcessor = s.device = null; telemetryState.configuredSurfaceKey = ""; s.postFXForceDisabled = false;
  }
  function wgpuMakePostStats(postEffects: number, { postPrecision, postColorFormat }: { postPrecision: string; postColorFormat: string }, postChain: any, didDepthResolve: boolean) {
    return { postEffects, postSSAOPasses: 0, postDOFPasses: 0, postDOMRegionBoundedPasses: 0, postDOMRegionBoundedSkips: 0, postDOMRegionBoundedPixels: 0, postPrecision, postColorFormat, postChain, postExecutedPasses: didDepthResolve ? ["post-depth-resolve"] : [], volumetricGridDims: [0, 0, 0] };
  }
  function wgpuTrackVolumetricDims(stats: any, effect: any, env: any, volumetricsPost: any) { if (wgpuIsVolumetricEffect(effect, env)) stats.volumetricGridDims = volumetricsPost.gridSize(); }
  function wgpuTrackPostPassEffect(stats: any, changed: boolean, kind: string) { if (changed) stats.postExecutedPasses.push("post-" + kind); }
  function wgpuRecordPass(t: any, name: string) { if (t && Array.isArray(t.executedPasses)) t.executedPasses.push(name); }
  function wgpuRecordClusteredPass(t: any) { if (t && t.clusteredLightCount > 0) wgpuRecordPass(t, "clustered-lights"); }
  function wgpuRecordComputeParticlePass(t: any, s: any) { if (s && s.computeParticleDrawCalls > 0) wgpuRecordPass(t, "compute-particles"); }
  function wgpuRecordShadowCasterPass(t: any, held: boolean) { if (t) { t.shadowCasterCount += 1; if (!held && !t.executedPasses?.includes("shadow")) wgpuRecordPass(t, "shadow"); } }
  function wgpuBuildOceanOpts(s: any, b: any, cam: any, meta: any, aspect: number, linear: boolean, samples: number, fbg: any): any { if (!b.environment?.ocean) { queueWebGPUAttribute(s.telemetryState, "data-gosx-scene3d-ocean", "none"); return null; } var u = s.uniformState; return { publishAttribute: (n: any, v: any) => queueWebGPUAttribute(s.telemetryState, n, v), device: s.device, environment: b.environment, camera: cam, meta, view: u.scratchViewMatrix, aspect, viewProj: u.scratchSelenaViewProjection, timeSeconds: s.selenaState.frame.time, quality: meta?.oceanTier, linear, format: s.pipeState.targetFormat, samples, textureCache: s.gpuRes.textureCache, frameBindGroup: fbg, mount: s.canvas.parentNode, drawn: false, reflection: {} }; }
  function wgpuDrawActiveEnv(s: any, pass: any, b: any, cam: any, h: number, samples: number, fbg: any, stage?: any): void { var t = Boolean(b.environment?.terrain && window.__gosx_scene3d_terrain_api), c = window.__gosx_scene3d_crowd_api; if (!t && !c) return; var u = s.uniformState, g = s.gpuRes, p = s.pipeState, ctx = { device: s.device, environment: b.environment, camera: cam, viewProj: u.scratchSelenaViewProjection, height: h, frameGroup: fbg, frameLayout: g.frameBindGroupLayout, materialLayout: g.materialBindGroupLayout, fragment: WGSL_PBR_FRAGMENT, frameStructs: WGSL_FRAME_STRUCTS, material: (m: any, r: any) => { var d = materialUniformData(u, m, r); wgpuPackPBRMaterialExtra(u, m); return d; }, format: stage ? "rgba16float" : p.targetFormat, samples, specular: !stage && p.selectiveBloom, stage, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation }; if (t) wgpuDrawTerrain(s, pass, { ...ctx, attr: (n: any, v: any) => queueWebGPUAttribute(s.telemetryState, n, v) }); if (c) c.webgpu(pass, { ...ctx, owner: s, proj: u.scratchProjMatrix, time: b.timeSeconds, mount: s.canvas.parentNode }); }
  function wgpuOceanStep(r: any, pass: any, o: any, prep?: () => void): void { if (!o) return; if (prep) { if (!o.drawn) { prep(); wgpuOceanFrame(r, pass, o); } } else o.drawn = wgpuOceanFrame(r, pass, o); }
  function wgpuAssignDiagnosticsPassMetrics(out: any, stats: any, pipelineGuard: any) {
    out.postChain = stats?.postChain || null;
    out.executedPasses = Array.isArray(stats?.executedPasses) ? stats.executedPasses.slice() : [];
    for (const key of ["clusteredLightCount", "shadowCasterCount", "shadowCasterDraws", "bundleEncodes", "bundleReplays", "bundleStaticReplays", "bundleDraws", "frameShadersCreated", "framePipelinesCreated"]) out[key] = stats?.[key] || 0;
    out.bundleReason = stats?.bundleReason || "";
    out.bundleState = stats?.bundleState || "direct";
    out.volumetricGridDims = Array.isArray(stats?.volumetricGridDims) ? stats.volumetricGridDims.slice() : [0, 0, 0];
    out.shadersCreated = pipelineGuard.shadersCreated || 0; out.pipelinesCreated = pipelineGuard.pipelinesCreated || 0;
  }
  function diagnostics(s: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, pipelineGuard = s.pipelineGuard;
    var base = typeof sceneWebGPUDiagnostics === "function" ? sceneWebGPUDiagnostics() : {};
    var out: any = Object.assign({}, base);
    var ls: any = telemetryState.lastWebGPUFrameStats || {}, truthApi = renderTruth();
    var resourceCacheEntries = drawState.pointsAuthoredPipelineCache.size + drawState.pointsAuthoredLayerFailed.size + drawState.computeParticleSystems.size +
      waterState.waterSystems.size + drawState.instancedCullSystems.size + gpuRes.textureCache.size + selenaState.pipelineCache.size +
      selenaState.computePipelineCache.size + selenaState.postPipelineCache.size + Object.keys(pipeState.pipelineCache).length +
      Object.keys(waterState.waterPoolPipelineCache).length + Object.keys(pipeState.waterObjectMeshPipelineCache).length;
    Object.assign(out, {
      renderer: "webgpu", targetFormat: pipeState.targetFormat, activeSampleCount: pipeState.activeSampleCount,
      presentationAlphaMode: s.activePresentation.alphaMode, presentationColorSpace: s.activePresentation.colorSpace,
      presentationToneMappingMode: s.activePresentation.toneMappingMode, powerPreference: s.activePowerPreference,
      ready: !!s.device && !s.initFailed, initFailed: !!s.initFailed, initError: s.initError || "",
      resourcesDisposed: telemetryState.rendererResourcesDisposed, resourceCacheEntries,
      deviceLost: !!s.lastDeviceLostInfo || !!(base && base.lost),
      deviceLostInfo: s.lastDeviceLostInfo || (base && base.lost ? base.lost : null),
      frameSeq: timingState.webGPUFrameSeq,
      customMaterialFallbackReason: (ls.customMaterialFallbacks || 0) > 0 ? "custom-wgsl-hooks-unsupported" : "",
      computedMorphKernel: ls.computedMorphKernel || "", elioSkinningKernel: ls.elioSkinningKernel || "",
      postProcessing: !!s.postProcessor, initialPipelinesReady: s.initialPipelinesReady,
      lastError: telemetryState.webGPULastError, frameErrorStreak: telemetryState.webGPUConsecutiveFrameErrors, frameCleanStreak: telemetryState.webGPUConsecutiveCleanFrames,
      postFXDisabled: s.postFXForceDisabled, gpuPicking: true,
    });
    for (const k of ["frameAt", "waterSimulationTickSeq", "waterSolverSubstepSeq", "waterDroppedTicks", "waterNormalDispatchSeq", "waterSampledStateSyncSeq", "customMaterialFallbacks", "skinnedMeshObjects", "computedMorphDispatches", "computedMorphVertices", "elioSkinningDispatches", "elioSkinningVertices"]) out[k] = ls[k] || 0;
    pipelineGuard.snapshot(out);
    if (drawState.scenePicker) Object.assign(out, drawState.scenePicker.diagnostics());
    Object.assign(out, {
      implementation: truthApi.implementation(out.adapterInfo || {}),
      browserEngine: truthApi.browserEngine?.() ?? "",
      renderTruthEvents: truthApi.events?.() ?? [],
      shaderDiagnostics: truthApi.shaderCounts?.() ?? { messages: 0, errors: 0 },
      uniformTime: selenaState.frame.time,
      textureVariantContext: { backend: s.textureVariantContext.backend, uploadReady: s.textureVariantContext.uploadReady, tokens: s.textureVariantContext.tokens.slice() },
      retainedGeometry: webGPURetainedMeshBufferStats(meshState), selenaSurfaceStats: sceneWebGPUSelenaSurfaceStats(pipeState.selenaSurfaces),
    });
    wgpuAssignDiagnosticsPassMetrics(out, telemetryState.lastWebGPUFrameStats, pipelineGuard);
    out.ibl = Object.assign({}, uniformState.iblResources.diagnostics);
    return out;
  }
  function createSceneWebGPURenderer(canvas: any, options?: any) {
    if (typeof navigator === "undefined" || !navigator.gpu) return sceneWebGPUFactoryFailure(canvas, "navigator-gpu-unavailable");
    if (!canvas || typeof canvas.getContext !== "function") return sceneWebGPUFactoryFailure(canvas, "canvas-context-unavailable");
    var telemetryMount = canvas.parentNode && typeof canvas.parentNode.setAttribute === "function" ? canvas.parentNode : null;

    // Device + adapter come from the main-bundle probe (16z). The
    // probe has already verified BOTH requestAdapter AND requestDevice
    // succeed — if we're here, WebGPU is genuinely usable. Reusing the
    // probed device (instead of requesting another) sidesteps a subtle
    // failure mode where requestAdapter works twice but requestDevice
    // fails on the second call (seen on some mobile GPUs).
    var probe = _externalProbe();
    if (!probe || !probe.ready || !probe.adapter || !probe.device) {
      var probeError = probe && probe.error ? ": " + probe.error : "";
      return sceneWebGPUFactoryFailure(canvas, "probe-not-ready" + probeError);
    }
    var adapter = probe.adapter;
    var rawDevice = probe.device;
    var pipelineGuard = wgpuCreatePipelineGuard(canvas);
    var s: any = { device: wgpuGuardDevice(rawDevice, pipelineGuard), lastDeviceLostInfo: null, canvas: canvas, rawDevice: rawDevice, inlineCull: wgpuInlineCulling(probe), pipelineGuard: pipelineGuard };
    var rendererOptions = options && typeof options === "object" ? options : {};
    var gpuCtx = canvas.getContext("webgpu");
    if (!gpuCtx) return sceneWebGPUFactoryFailure(canvas, "canvas-webgpu-context-unavailable");
    var presentationFormat = navigator.gpu.getPreferredCanvasFormat();
    Object.assign(s, { drawComputeParticlePasses: drawComputeParticlePasses, initFailed: false, initError: "", gpuCtx: gpuCtx, presentationFormat: presentationFormat, specularTarget: sceneWebGPUSpecularTarget(s.device), postProcessor: null, shadowAtlas: null, postFXForceDisabled: false, initialPipelinesPrepared: false, initialPipelinesReady: false, preparedPipelineKey: "" });
    var presentationOptions = rendererOptions.presentation && typeof rendererOptions.presentation === "object" ? rendererOptions.presentation : {};
    var probeOptions = probe.probeOptions && typeof probe.probeOptions === "object" ? probe.probeOptions : {};
    s.activePowerPreference = sceneWebGPUCanvasPowerPreference(probeOptions.powerPreference);
    s.activePresentation = { alphaMode: sceneWebGPUCanvasAlphaMode(presentationOptions.alphaMode), colorSpace: sceneWebGPUCanvasColorSpace(presentationOptions.colorSpace), toneMappingMode: sceneWebGPUDisplayToneMappingMode(presentationOptions.toneMappingMode) };
    s.colorSpace = s.activePresentation.colorSpace;
    // Values above 1 need a float canvas.
    if (s.activePresentation.toneMappingMode === "extended") s.presentationFormat = presentationFormat = "rgba16float";

    // GPU resources (initialized after device is ready).
    var gpuRes: any = { frameBindGroupLayout: undefined, materialBindGroupLayout: undefined, frameUniformBuffer: null, lightStorageBuffer: null, fogUniformBuffer: null, envUniformBuffer: null, shadowUniformBuffer: null, linearSampler: null, comparisonSampler: null, envMapSampler: null, dummyShadowArrayView: null, dummyShadowView: null, placeholderView: undefined, placeholderCubeView: null, defaultMaterialOwner: {}, textureCache: new Map() };
    var pipeState: any = {
      mainDepthTexture: null, mainDepthView: null, mainDepthWidth: 0, mainDepthHeight: 0, mainDepthSampleCount: 1,
      mainMSAATexture: null, mainMSAAView: null, mainMSAAWidth: 0, mainMSAAHeight: 0, mainMSAAFormat: "", mainMSAASampleCount: 1,
      shadowPipeline: null, shadowReflectedPipeline: null, shadowInstancedPipeline: null,
      elioSkinShaderModule: null, computedMorphShaderModule: null,
      targetFormat: presentationFormat, selectiveBloom: false, activeSampleCount: 1,
      pipelineCache: {}, waterObjectMeshPipelineCache: {},
      pbrUnshadowedFragmentModule: null, pbrShadowsActive: false,
      waterObjectMeshRefractionFragmentModule: null, waterObjectMeshClippedFragmentModule: null,
      detailResources: undefined, detailEnabled: true, selenaSurfaces: sceneWebGPUSelenaSurfaceResources(),
    };
    // Keep legacy manifest and error fields for diagnostics. Water pipelines
    // select Selena first and fall back to the built-in shaders.

    if (typeof window !== "undefined") { window.__gosx_scene3d_asset_ext = window.__gosx_scene3d_asset_ext || {}; window.__gosx_scene3d_asset_ext.uv1 = Object.assign({ gpuWanted() { return ""; }, gpuModules(): any { return null; }, gpuDraw() {}, gpuDispose() {} }, window.__gosx_scene3d_asset_ext.uv1); }

    // Pipeline cache.

    // Shadow resources.

    // GPU picking (drawState.scenePicker) is created on the first queuePick call, so a scene that never
    // picks pays nothing — no textures, no pipelines, no extra pass.

    // Persistent GPU buffers.
    s.uvBuffer = null;

    // Points buffers.
    //
    // Each points entry owns its uniform/storage buffers. Uniform data can
    // move every frame (spin/fog/opacity), so it reuses per-entry GPUBuffer
    // storage with writeBuffer. Particle storage is keyed by the stable
    // typed-array payload and uploads only when source/count/color inputs
    // change.
    // Retained geometry buffers belong to this renderer/device, never to the
    // shared vertex object; enumerable map supports epoch sweeping.
    var meshState: any = {
      pointsEntryGPUBuffers: new Set(), pbrSceneAttributeCache: {},
      retainedMeshAttributeCache: new Map(), retainedMeshAttributeEpoch: 0, instancedCacheOwnerEpoch: 0,
      retainedMeshBufferStats: { liveBytes: 0, hits: 0, misses: 0, uploadCalls: 0, uploadBytes: 0, allocations: 0, rebuilds: 0, revisionInvalidations: 0, retirements: 0 },
      scratchPositions: null, scratchNormals: null, scratchUVs: null, scratchTangents: null,
      positionBuffer: null, normalBuffer: null, tangentBuffer: null,
      elioSkinBindGroupLayout: null, computedMorphBindGroupLayout: null,
      elioSkinPipeline: null, computedMorphPipeline: null,
      ensureElioSkinPipeline: function() { return ensureElioSkinPipeline(pipeState, meshState, s.device); }, ensureComputedMorphPipeline: function() { return ensureComputedMorphPipeline(pipeState, meshState, s.device); },
    };
    // Hoisted scratches so uniform uploads don't allocate fresh 128-byte
    // ArrayBuffers per entry per frame. The WGSL PointsUniforms layout is
    // vec4-aligned: mat4 + vec4 color/size + vec4 flags + vec4 params +
    // vec4 fog color. Wrapped Float32Array / Uint32Array views are created
    // once for the same underlying storage.
    var pointsUniformScratch = new ArrayBuffer(128);
    s.temporalAA = wgpuPostfxTemporalAA(function() {
      return { device: s.device, linearSampler: gpuRes.linearSampler, frameLayout: gpuRes.frameBindGroupLayout, materialLayout: gpuRes.materialBindGroupLayout, pointsLayout: drawState.pointsBindGroupLayout, pointsVertex: pipeState.pointsVertexModule,
        materialGroup: function() { return createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner); }, previousSkin: function(obj: any) { return webGPUObjectResourceOwner(obj)._gosxTAAPreviousSkin || null; },
        // The owner's buffer, so the capture before this frame's dispatch sees last frame's skin.
        skinRecord: function(obj: any) { return webGPUObjectIsSkinned(obj) && webGPUObjectSkinOutputRecord(meshState, obj) || null; },
        bindPositions: function(pass: any, slot: number, obj: any) { return webGPUBindRetainedMeshAttribute(meshState, s.device, pass, slot, obj, "positions", 3); },
        bindIndices: function(pass: any, obj: any) { return webGPUBindRetainedMeshIndexBuffer(meshState, s.device, pass, obj); }, canvas: function() { return s.canvas; }, instanced: { count: instancedMeshCount, data: function(mesh: any, count: any) { return instancedMeshTransformData(drawState, s.device, mesh, count); }, geometry: function(mesh: any) { return getInstancedGeometry(drawState, s.device, mesh); }, positions: function(geom: any) { return ensureInstancedGeometryGPUBuffer(drawState, s.device, geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions); } } };
    });
    s.autoExposure = wgpuPostfxAutoExposure(function() { return { device: s.device }; });
    s.softParticles = wgpuCreateSoftParticles(function() {
      return { device: s.device, frame: gpuRes.frameBindGroupLayout, material: gpuRes.materialBindGroupLayout, points: drawState.pointsBindGroupLayout, vertex: pipeState.pointsVertexModule,
        scratchF: drawState.pointsUniformScratchF, scratchU: drawState.pointsUniformScratchU, format: pipeState.targetFormat, specular: pipeState.selectiveBloom, samples: pipeState.activeSampleCount, bindGroup: function(owner: any, slot: string, layout: any, entries: any) { return wgpuCachedBindGroup(s.device, owner, slot, layout, entries); },
        buffer: function(owner: any, data: Float32Array) { return wgpuCachedTrackedBuffer(meshState, s.device, owner, "_gosxWGPUSoftPointsUniformBuffer", data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, true); },
        materialGroup: function() { return createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner); } };
    });
    s.lastPreparedScene = null;
    // gpuTimingEncodingAvailable: standard pass timestamp writes bracket all commands in the frame encoder.
    var timingState: any = {
      gpuTiming: null, gpuTimingFailed: false, gpuTimingEncodingAvailable: null,
      failedGPUTimings: [], lastGPUPerformanceSample: null, lastGPUCompletionSample: null,
      gpuTimingDisposed: false, gpuTimingFrameSeq: 0, webGPUFrameSeq: 0,
      deferredWaterTextureRetirements: [], deferredWaterSystemRetirements: [],
      gpuPassTiming: null, gpuPassTimingSlot: null, gpuPassTimingShadowUsed: false,
      lastGPUPassSample: null, gpuFrameTimerZeroReads: 0, gpuFrameTimerUnusable: false, mount: telemetryMount, queue: function(name: any, value: any) { queueWebGPUAttribute(telemetryState, name, value); },
    };
    // Helper renderers publish through the same queue as the main renderer.
    var telemetryState: any = {
      canvas: canvas, timing: timingState, sink: null, draw: null, rawDevice: rawDevice, gpuCtx: gpuCtx, presentationFormat: presentationFormat, activePresentation: s.activePresentation, pipelineGuard: pipelineGuard,
      configuredSurfaceKey: "", rendererResourcesDisposed: false, webGPUEssentialAttributeCache: Object.create(null), webGPUPendingAttributes: Object.create(null), webGPUAttributeMount: null,
      lastWebGPUDiagnosticAttributeAt: null, webGPUAttributeTimer: null, webGPUAttributeFormatting: false, webGPUFrameAttributesSeeded: false,
      frameStats: {}, lastWebGPUFrameStats: null, spareFrameStats: {}, webGPULastError: "", webGPUFrameProof: {},
      pendingWebGPUErrorScope: false, webGPUErrorReportCount: 0, webGPUConsecutiveFrameErrors: 0, webGPUConsecutiveCleanFrames: 0,
    };
    s.webGPUAttributeSink = { setAttribute: function(name: any, value: any) { queueWebGPUAttribute(telemetryState, name, value); } };
    telemetryState.sink = s.webGPUAttributeSink;

    // Throttle visibility readback to one frame in 30. The mount uses
    // consecutive failures and clean frames to demote and recover post FX.
    // The bundle cache is allocated on the first eligible frame.
    s.webGPUBundleCache = null;
    s.opaqueRuns = null;

    // Shadow pass buffer.
    s.shadowPositionBuffer = null;

    // 1x1 dummy depth texture for shadow map bind group when no shadows.
    s.startupTextures = [];

    // Water simulation resources.
    var _waterUniformBuf = new ArrayBuffer(256);
    var waterState: any = {
      waterSystems: new Map(), waterManifestScanKey: [], waterManifestShaderSourcesByID: null, activeWaterShaderSourcesByID: null,
      waterSystemRetireSerial: 0, lastWaterTimeSeconds: null, waterAuthoredCausticsPipelineLastError: "", waterAuthoredSurfacePipelineLastError: "",
      waterUniformScratch: _waterUniformBuf, waterUniformScratchF: new Float32Array(_waterUniformBuf), waterUniformScratchU: new Uint32Array(_waterUniformBuf),
      waterObjectSphereScratch: new Float32Array(32 * 4), waterObjectMeshShadowUniformScratch: new Float32Array(8), waterObjectTextureMatrixScratch: new Float32Array(32),
      gpuRes, pipeState, meshState, selenaState: null, uniformState: null, sceneWaterKnotArrayCache: undefined, waterPoolPipelineCache: {}, waterRenderPipelineCache: new Map(),
      waterClockAPI: (typeof window !== "undefined" && window.__gosx_scene3d_api) ? window.__gosx_scene3d_api : null, timingState, canvas,
    };

    var _frameUniformBuf = new ArrayBuffer(160), _fogUniformBuf = new ArrayBuffer(32), _shadowUniformBuf = new ArrayBuffer(SCENE_WEBGPU_SHADOW_UNIFORM_BYTES), _envUniformBuf = new ArrayBuffer(80), _materialUniformBuf = new ArrayBuffer(336);
    var uniformState: any = {
      scratchViewMatrix: new Float32Array(16), scratchProjMatrix: new Float32Array(16), scratchSelenaViewProjection: new Float32Array(16),
      _frameUniformF: new Float32Array(_frameUniformBuf), _frameUniformU: new Uint32Array(_frameUniformBuf),
      _fogUniformF: new Float32Array(_fogUniformBuf), _fogUniformU: new Uint32Array(_fogUniformBuf),
      _shadowUniformF: new Float32Array(_shadowUniformBuf), _shadowUniformI: new Int32Array(_shadowUniformBuf),
      _envUniformF: new Float32Array(_envUniformBuf), _envUniformU: new Uint32Array(_envUniformBuf),
      _lightCountBuf: new Uint32Array(1), _lightColorCache: {}, _retiredLightBuffers: [], _lightIssuesReported: Object.create(null),
      _materialUniformF: new Float32Array(_materialUniformBuf), _materialUniformU: new Uint32Array(_materialUniformBuf),
      iblResources: { key: "", irradiance: null, radiance: null, brdfLUT: null, active: false, diagnostics: { requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 } },
      envMapResources: { key: "", record: null, active: false },
      materialFrame: { resources: new Map(), groups: [], signatures: [], textureRevision: 0, buffer: null, capacity: 0, data: null, words: null, offsets: new WeakMap(), uniformState: null },
      _lightCapacity: SCENE_WEBGPU_LIGHT_CAPACITY_MIN, _lightDataF: new Float32Array(SCENE_WEBGPU_LIGHT_CAPACITY_MIN * SCENE_WEBGPU_LIGHT_FLOATS),
      _frameBindGroupCache: null, transmissionResources: null, transmissionView: null,
    };
    wgpuInitMaterialFrameExtra(uniformState);
    gpuRes.owner = s; pipeState._owner = s;
    gpuRes.textureCache._gosxGeneration = {
      _owner: s, disposed: false, textureRefinements: new Set(), retiredTextures: [],
      onResourceReady: function() {
        uniformState.materialFrame.textureRevision++;
        if (typeof canvas.dispatchEvent === "function") {
          var event = typeof CustomEvent === "function" ? new CustomEvent("gosx:scene3d:resource-ready") : { type: "gosx:scene3d:resource-ready" };
          canvas.dispatchEvent(event);
        }
      },
    };
    s.skyResources = { renderer: null as any }; s.oceanResources = { renderer: null as any, failed: false }; s.terrainResources = {};
    var selenaState: any = { pipelineCache: new Map(), computePipelineCache: new Map(), postPipelineCache: new Map(), frame: { viewProjection: uniformState.scratchSelenaViewProjection, time: 0, cameraProximity: 0, environmentInfo: [0, 0, 0, 0] }, textureContext: null, waterPostBGL: null, waterPostDepthSampler: null, waterSystems: waterState.waterSystems, gpuRes: gpuRes, instancedCacheOwner: function(meshId?: any, fallback?: any, namespace?: any) { return webGPUInstancedCacheOwner(drawState, s.device, meshId, fallback, namespace); } }; waterState.selenaState = selenaState; waterState.uniformState = uniformState;
    var drawState: any = {
      meshState: meshState, pipeState: pipeState, uniformState: uniformState, gpuRes: gpuRes, selenaState: selenaState, timingState: timingState, pipelineGuard: pipelineGuard,
      shadowSlots: [null, null], shadowFrameBindGroups: [], instancedGeometryCache: {}, modelDynamicOffsets: [0],
      instancedCullSystems: new Map(), // meshId → { system, signature }
      instancedCacheOwners: new Map(), // meshId → owner of that mesh's cached GPU buffers and bind groups
      gpuDrivenHosts: new Map(), // "host" → GPU-driven instancing host; a Map keeps it typed any
      shadowFrameBuffer: null, shadowFrameBufferStride: 256, shadowFrameBufferCapacity: 0,
      _shadowCombinedMatrixScratch: null, // per-caster combined (lightVP × model) matrix for retained casters; allocated lazily, reused every frame
      cullTelemetryFrameCount: 0, lastCullSurvivors: null, // null | string (JSON)
      pointsBindGroupLayout: null, pointsUniformBindGroupLayout: null, pointsAuthoredUserUniformBGL: null, // the user-uniform BGL is a minimal @group(1) @binding(0) uniform layout for authored Points and ComputeParticle uniforms
      pointsAuthoredVertexPipelineLayout: null, /* [frame, userUniform, pointsUniform] for Points layers */ pointsAuthoredStoragePipelineLayout: null, /* [frame, userUniform, pointsStorage] for ComputeParticle render */
      pointsAuthoredPipelineCache: new Map(), /* keyed by "wgsl|blend|depth|format|samples" */ pointsAuthoredLayerFailed: new Map(), /* layerID → true: the authored pipeline failed; fall back to builtin and warn once */
      worldDrawScratch: typeof createSceneWorldDrawScratch === "function" ? createSceneWorldDrawScratch() : null, thickLineScratch: typeof createSceneThickLineScratch === "function" ? createSceneThickLineScratch() : null, thickLineOwner: {}, screenLineOwner: {},
      pointsUniformScratchF: new Float32Array(pointsUniformScratch), pointsUniformScratchU: new Uint32Array(pointsUniformScratch), computeParticleSystems: new Map(), lastComputeParticleTimeSeconds: null,
      boardGlyphAtlases: new Map(), boardTextOwners: new Map(), scenePicker: null, activePickMeshPositions: null, rendererOptions: rendererOptions, deviceStillActive: function(scopedDevice: any) { return rendererDeviceStillActive(s.device, scopedDevice); },
    }; telemetryState.draw = drawState; Object.assign(s, { timingState, pipeState, meshState, gpuRes, selenaState, telemetryState, waterState, drawState, uniformState });

    // Everything below used to be inside the .then() chain after
    // requestDevice resolved. It's now run synchronously so the
    // returned renderer is fully ready before the factory call returns.
    (function initGPUResources() {
      try {
        // Record this loss and release local resources. Only the shared
        // probe may count it or a single event would consume two retries.
        s.device.lost.then(function(info: any) {
          console.warn("[gosx] WebGPU device lost:", info && info.message);
          // Journal the loss with a timestamp. A device that mounts healthy and
          // dies seconds later (observed on Firefox under GPU-memory pressure)
          // is indistinguishable from "never had WebGPU" in any single sample;
          // only an ordered timeline separates the two.
          renderTruth().record("device-lost", (info && info.reason ? info.reason + " " : "") + String(info && info.message || ""));
          s.lastDeviceLostInfo = {
            reason: (info && info.reason) || "",
            message: (info && info.message) || "",
          };
          s.initFailed = true;
          // Eagerly free every renderer-owned resource and logical cache. The
          // probe-based recovery path
          // (gosx:scene3d:webgpu-probe-ready → recoverSceneWebGPURenderer in
          // 20-scene-mount.js) creates a fresh renderer whose first render()
          // call rebuilds resources on the new device. dispose() shares this
          // idempotent path, so mount teardown after the loss is a safe no-op.
          dispose(s);
        }).catch(function() {});

        if (typeof rawDevice.addEventListener === "function") {
          rawDevice.addEventListener("uncapturederror", pipelineGuard.uncaptured);
        } else {
          rawDevice.onuncapturederror = pipelineGuard.uncaptured;
        }
        renderTruth().record("webgpu-device-ready", renderTruth().implementation(webGPUAdapterInfoSnapshot()));
//
        (configureWebGPUCanvas as any)(telemetryState, s.device);

        // Create bind group layouts.
        gpuRes.frameBindGroupLayout = wgpuCreateFrameBindGroupLayout(s.device);
        gpuRes._lfb = wgpuCreateFrameBindGroupLayout(s.device, "gosx-frame-lean");
        gpuRes.terrainFrameLayout = wgpuCreateFrameBindGroupLayout(s.device, "gosx-frame-terrain");
        gpuRes.materialBindGroupLayout = wgpuCreateMaterialBindGroupLayout(s.device, true);
        gpuRes._lmb = wgpuCreateMaterialBindGroupLayout(s.device, true, 6);
        const mkPL = (...bindGroupLayouts: any[]) => s.device.createPipelineLayout({ bindGroupLayouts });
        const ros = { buffer: { type: "read-only-storage" } }, st = { buffer: { type: "storage" } };
        meshState.elioSkinBindGroupLayout = wgpuBGL(s.device, "gosx-elio-skin-lbs", [[ros, 4], [ros, 4], [st, 4]]);
        meshState.computedMorphBindGroupLayout = wgpuBGL(s.device, "gosx-computed-morph", [[ros, 4], [ros, 4], [st, 4], [st, 4], [st, 4], [_uB, 4]]);
        waterState._frameBindGroupLayout = gpuRes.frameBindGroupLayout;
        drawState.pointsBindGroupLayout = wgpuCreatePointsBindGroupLayout(s.device);
        drawState.pointsUniformBindGroupLayout = wgpuCreatePointsUniformBindGroupLayout(s.device);
        drawState.pointsAuthoredUserUniformBGL = wgpuBGL(s.device, "gosx-points-authored-user", [[_uB, 3]]);
        drawState.pointsAuthoredVertexPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, drawState.pointsAuthoredUserUniformBGL, drawState.pointsUniformBindGroupLayout);
        drawState.pointsAuthoredStoragePipelineLayout = mkPL(gpuRes.frameBindGroupLayout, drawState.pointsAuthoredUserUniformBGL, drawState.pointsBindGroupLayout);
        pipeState.shadowBindGroupLayout = wgpuCreateShadowBindGroupLayout(s.device);
        pipeState.pbrPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout);
        pipeState._lpL = mkPL(gpuRes._lfb, gpuRes._lmb);
        pipeState.elioSkinPipelineLayout = mkPL(meshState.elioSkinBindGroupLayout);
        pipeState.computedMorphPipelineLayout = mkPL(meshState.computedMorphBindGroupLayout);
        pipeState.pointsPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, drawState.pointsBindGroupLayout);
        pipeState.pointsVertexPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, drawState.pointsUniformBindGroupLayout);

        wgpuInstallLazyShaderModules(pipeState, s);

        const bu = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
        const mkBuf = (size: number, usage: number = bu, label?: string) => s.device.createBuffer(label ? { label, size, usage } : { size, usage });
        gpuRes.frameUniformBuffer = mkBuf(256);
        gpuRes.lightStorageBuffer = mkBuf(uniformState._lightCapacity * SCENE_WEBGPU_LIGHT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, "gosx-lights");
        gpuRes.fogUniformBuffer = mkBuf(32); gpuRes.envUniformBuffer = mkBuf(SCENE_WEBGPU_PROBE_BUFFER_BYTES);
        gpuRes.shadowUniformBuffer = mkBuf(SCENE_WEBGPU_SHADOW_UNIFORM_BYTES);
        gpuRes.dummyShadowAtlasUniformBuffer = mkBuf(6672);
        drawState.shadowFrameBufferStride = Math.max(256, Math.floor(sceneNumber(s.device?.limits?.minUniformBufferOffsetAlignment, 256)));
        drawState.shadowFrameBufferCapacity = 1;
        drawState.shadowFrameBuffer = mkBuf(drawState.shadowFrameBufferStride);

        const lin = (addressModeU: string, addressModeV: string = addressModeU) => s.device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU, addressModeV });
        gpuRes.linearSampler = lin("clamp-to-edge");
        gpuRes.comparisonSampler = s.device.createSampler({ compare: "less-equal", magFilter: "linear", minFilter: "linear" });
        gpuRes.envMapSampler = lin("repeat", "clamp-to-edge");
        const dummyShadowTexture = s.device.createTexture({ size: [1, 1, 1], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        s.startupTextures.push(dummyShadowTexture);
        gpuRes.dummyShadowView = dummyShadowTexture.createView(); gpuRes.dummyShadowArrayView = dummyShadowTexture.createView({ dimension: "2d-array" });
        var initEncoder = s.device.createCommandEncoder();
        initEncoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: gpuRes.dummyShadowView, depthLoadOp: "clear", depthClearValue: 1.0, depthStoreOp: "store" } }).end();
        s.device.queue.submit([initEncoder.finish()]);
        const placeholderTexture = s.device.createTexture({ size: [1, 1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        s.startupTextures.push(placeholderTexture);
        s.device.queue.writeTexture({ texture: placeholderTexture }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1, 1]);
        gpuRes.placeholderView = placeholderTexture.createView();
        const placeholderCubeTexture = wgpuCreatePlaceholderCubeTexture(s.device);
        s.startupTextures.push(placeholderCubeTexture);
        gpuRes.placeholderCubeView = placeholderCubeTexture.createView({ dimension: "cube" }); gpuRes.placeholderCubeArrayView = placeholderCubeTexture.createView({ dimension: "cube-array" });
      } catch (err) {
        // Synchronous GPU resource setup failed — the probe said the
        // device was good, but something in the texture/buffer/shader
        // creation path failed anyway. Mark the renderer broken so
        // render() no-ops. The canvas is tainted at this point (we
        // already called getContext("webgpu") above), so the mount
        // code can't fall back to WebGL — but at least we log loudly
        // and stop doing broken work.
        s.initError = String(err && ((err as Error).message || err) || "unknown error");
        console.warn("[gosx] WebGPU sync init failed:", err);
        s.initFailed = true;
      }
    })();

    selenaState.textureContext = {
      device: s.device, textureCache: gpuRes.textureCache, iblResources: uniformState.iblResources, placeholderCubeView: gpuRes.placeholderCubeView, placeholderView: gpuRes.placeholderView,
      envMapSampler: gpuRes.envMapSampler, linearSampler: gpuRes.linearSampler, liveView: function(m: any, t: any) { return sceneSelenaLiveTextureView(selenaState, m, t); }, url: wgpuSceneSelenaTextureURL, frame: selenaState.frame, ownedTextures: s.startupTextures,
    };

    // Water RENDER passes route through generic Selena WebGPU render/post paths; feedback compute kernels are out of scope.


    // -----------------------------------------------------------------------
    // drawComputeParticlePasses draws hard systems in the main pass, then soft
    // systems in the read-only depth continuation pass when any exist.
    function drawComputeParticlePasses(encoder: any, pass: any, descriptor: any, frameGroup: any, records: any[], environment: any, timeSeconds: number, depthView: any) {
      var soft = s.softParticles.plan(records, depthView);
      var cpStats = drawComputeParticleEntries(drawState, s.device, pass, soft ? s.softParticles.hard(records) : records, environment, timeSeconds);
      Object.assign(telemetryState.frameStats, cpStats);
      wgpuRecordComputeParticlePass(telemetryState, cpStats);
      if (!soft) return pass;
      pass = s.softParticles.beginPass(encoder, pass, descriptor);
      pass.setBindGroup(0, frameGroup);
      wgpuSoftParticleMergeStats(telemetryState.frameStats, s.softParticles.draw(pass, records, environment, timeSeconds, depthView));
      wgpuRecordPass(telemetryState, "soft-particles");
      return pass;
    }
    if (s.initFailed && !pipelineGuard.coreError && !pipelineGuard.pending) return sceneWebGPUFactoryFailure(canvas, "init-failed: " + s.initError);

    var textureVariantTokens = [];
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_scene3d_texture_tokens === "function") {
        textureVariantTokens = window.__gosx_scene3d_texture_tokens(
          "webgpu",
          s.device && s.device.features ? Array.from(s.device.features) : []
        );
      }
    } catch (_textureVariantError) {
      textureVariantTokens = [];
    }
    s.textureVariantContext = {
      backend: "webgpu",
      // wgpuUploadKTX2Texture is this renderer's concrete upload path. The
      // reader/parser module may load later with glTF, so construction must not
      // freeze a false result from a page-global readiness gate.
      uploadReady: typeof wgpuUploadKTX2Texture === "function",
      tokens: Array.isArray(textureVariantTokens) ? textureVariantTokens.slice().sort() : [],
    };


    return {
      kind: "webgpu",
      type: "webgpu",
      supportsRetainedGeometry: true,
      supportsBundle: supportsBundle,
      prepareCrowdAtlas: function(atlas: any, ownsRenderer?: () => boolean) { return webGPUPrepareCrowdAtlas(s, atlas, ownsRenderer); },
      prepareCrowdMotionShaders: function() { return webGPUActiveCrowdHost(s, s.device).prepareCrowdMotionShaders(); }, texturePreparation: { generation: gpuRes.textureCache["_gosxGeneration"], load: (url: any, descriptor: any, role: any, colorSpace: any, retryFailed = false) => wgpuLoadTexture(s.device, url, gpuRes.textureCache, descriptor, role, colorSpace, retryFailed) },
      queuePick: function(x: any, y: any, width: any, height: any, callback: any) { return queuePick(drawState, s.device, x, y, width, height, callback); },
      setLifecycle: function(state: any) { return wgpuSetLifecycle(s, state); },
      pollPerformanceSample: function() { return pollPerformanceSample(timingState, s.device); },
      getPerformanceTimingStatus: function() { return getPerformanceTimingStatus(timingState, s.device); },
      getGPUPassTiming: function() { return timingState.lastGPUPassSample; },
      getFrameTiming: function() { return getFrameTiming(timingState, s.device, s.lastDeviceLostInfo); },
      diagnostics: function() { return diagnostics(s); }, iblStatus: function() { return wgpuIBLStatus(s); },
      textureReadiness: function() { return wgpuSceneTextureReadiness(gpuRes); }, getFrameProgress: function() { return telemetryState.webGPUFrameProof; }, shaderPrograms: function() { return { total: pipelineGuard.created, pending: pipelineGuard.pending, failed: pipelineGuard.failures.length, shaders: pipelineGuard.shadersCreated, pipelines: pipelineGuard.pipelinesCreated }; },
      startTextureRefinements: function() { wgpuStartTextureRefinements(gpuRes.textureCache._gosxGeneration); },
      render: wgpuViewRenderer(s, pipelineGuard.wrapFrame(function(bundle: any, viewport: any, frameMeta: any) { return render(s, bundle, viewport, frameMeta); }, function() { wgpuFinishWrappedFrame(s); })),
      // Request the first frame's pipelines before that frame. A mount calls this
      // right after it creates the renderer, with the bundle it will draw.
      prepareFirstFrame: pipelineGuard.wrapFrame(function(bundle: any, viewport: any, frameMeta: any) { s.prepareOnly = true; try { return render(s, bundle, viewport, frameMeta); } finally { s.prepareOnly = false; } }, function() { wgpuFinishWrappedFrame(s); }),
      getFailureReason: function() { return sceneWebGPUFailureReason(s); },
      dispose: function() { return dispose(s); },
      disablePostProcessing: function() { return disablePostProcessing(s); },
      enablePostProcessing: function() { return enablePostProcessing(s); },
      textureVariantContext: s.textureVariantContext,
    };
  }

  function sceneWebGPUCommandSequence(bundle: any, viewport: any, previousPrepared?: any) {
    return scenePreparedCommandSequence(prepareScene(bundle || {}, bundle && bundle.camera || {}, viewport || {}, previousPrepared || null));
  }

  // The bootstrap adapter probe can complete after this chunk loads.
  function sceneWebGPUAvailable() {
    var probe = _externalProbe();
    return probe.ready && probe.adapter !== false && probe.adapter !== null;
  }

  function sceneWebGPUUsesSharedMeshStreams(obj: any) { return obj && !obj.directVertices; }

  // Allow glTF to select block variants only after the uploader is installed.
  if (typeof window !== "undefined") {
    window.__gosx_scene3d_ktx2_texture_loader = wgpuUploadKTX2Texture;
  }
