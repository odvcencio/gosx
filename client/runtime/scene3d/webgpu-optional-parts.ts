  // Access to the optional WebGPU chunks: water, crowds and their idle stand-ins.
  function sceneWebGPUWaterDebugSkipsUpdate(mode: any) {
    return mode === "no-water" || mode === "no-update";
  }

  function sceneWebGPUWaterDebugSkipsDraw(mode: any) {
    return mode === "compute-only" || mode === "no-draw" || sceneWebGPUWaterDebugSkipsUpdate(mode);
  }

  function sceneEmptyUpdateWaterSystemsStats(records: any[], waterState: any) {
    return {
      records: records,
      waterSystems: records.length,
      waterCells: 0,
      waterVertices: 0,
      waterComputeDispatches: 0,
      waterSimulationTicks: 0,
      waterSolverSubsteps: 0,
      waterDroppedTicks: 0,
      waterDroppedTicksThisFrame: 0,
      waterSimulationCatchUpCap: 1,
      waterSimulationTickSeq: 0,
      waterSolverSubstepSeq: 0,
      waterNormalDispatches: 0,
      waterNormalDispatchSeq: 0,
      waterSampledStateCopies: 0,
      waterSampledStateSyncSeq: 0,
      // Systems parked this frame and the cumulative solver steps saved.
      waterAtRestSystems: 0,
      waterRestSubstepsSkipped: 0,
      // Count writes and skips when only time or frame index changed.
      waterUniformUploads: 0,
      waterUniformUploadsSkipped: 0,
      waterQualityTier: "full",
      waterQualityRevision: 0,
      waterSurfaceResolution: 0,
      waterActiveCausticsResolution: 0,
      waterActiveObjectShadowResolution: 0,
      waterActiveObjectTextureWidth: 0,
      waterActiveObjectTextureHeight: 0,
      waterActiveObjectTexturePixelBudget: 0,
      waterQualityAllocationPending: 0,
      waterQualityAllocationFailures: 0,
      waterQualityAllocationRetryFrame: 0,
      waterQualityDPRCap: records.length ? Infinity : 1,
      waterExpensivePassCadence: 1,
      waterAuthoredComputeSystems: 0,
      waterAuthoredComputeDispatches: 0,
      waterAuthoredComputeFallbacks: 0,
      // Count a system once if any of its five kernels has a Selena descriptor
      // and shader. Count dispatches and fallbacks per call, including bursts.
      waterSelenaComputeSystems: 0,
      waterSelenaComputeDispatches: 0,
      waterSelenaComputeFallbacks: 0,
      waterDropDispatches: 0,
      waterDropDispatchTotal: 0,
      waterLastDropEventID: 0,
      waterObjectSystems: 0,
      waterObjectDispatches: 0,
      waterObjectEventDispatches: 0,
      waterLastObjectDisplacementEventID: 0,
      waterObjectSpheres: 0,
      waterRoundedSystems: 0,
      waterCornerRadius: 0,
      waterLightDirX: 0,
      waterLightDirY: 0,
      waterLightDirZ: 0,
      waterCausticSystems: 0,
      waterCausticPasses: 0,
      waterCausticTexturePixels: 0,
      waterAuthoredCausticSystems: 0,
      waterAuthoredCausticPasses: 0,
      waterAuthoredCausticFallbacks: 0,
      waterAuthoredCausticFallbackReason: "",
      waterAuthoredCausticSourceBytes: 0,
      waterEntryCausticSourceBytes: 0,
      waterResolvedCausticSourceBytes: 0,
      waterAuthoredSurfaceSourceBytes: 0,
      waterEntrySurfaceSourceBytes: 0,
      waterResolvedSurfaceSourceBytes: 0,
      waterManifestShaderSystems: 0,
      waterManifestShaderFields: 0,
      waterManifestCausticSourceBytes: 0,
      waterManifestSurfaceSourceBytes: 0,
      waterBundleShaderSystems: waterState.activeWaterShaderSourcesByID ? waterState.activeWaterShaderSourcesByID.size : 0,
      waterBundleCausticSourceBytes: 0,
      waterBundleSurfaceSourceBytes: 0,
      waterObjectTexturePasses: 0,
      waterObjectTextureTargets: 0,
      waterObjectTexturePixels: 0,
      waterObjectTextureWidth: 0,
      waterObjectTextureHeight: 0,
      waterObjectTexturePixelBudget: 0,
      waterObjectTextureMeshPasses: 0,
      waterObjectTextureMeshDrawCalls: 0,
      waterObjectTextureSelenaDrawCalls: 0,
      waterObjectTextureFallbackPasses: 0,
      waterObjectTextureCandidateObjects: 0,
      waterObjectTextureSelectedObjects: 0,
      waterObjectTextureFallbackMissingObjects: 0,
      waterObjectTextureFallbackMissingResources: 0,
      waterObjectTextureCandidateProfile: "",
      waterObjectShadowPasses: 0,
      waterObjectShadowTexturePixels: 0,
      waterObjectShadowMeshPasses: 0,
      waterObjectShadowMeshDrawCalls: 0,
      waterAuthoredObjectShadowPasses: 0,
      waterAuthoredObjectShadowFallbacks: 0,
      waterAuthoredObjectMeshShadowPasses: 0,
      waterAuthoredObjectMeshShadowFallbacks: 0,
      waterObjectShadowFallbackPasses: 0,
      waterObjectShadowFallbackMissingObjects: 0,
      waterObjectShadowFallbackMissingResources: 0,
      waterReflectionSystems: 0,
      waterRefractionSystems: 0,
      waterObjectOpticsSystems: 0,
      // Caustics/object-shadow/compound-shadow/object-mesh-shadow passes
      // routed through the generic descriptor-driven Selena WebGPU render
      // path. See sceneWaterCausticsUsesSelena/getWaterCausticsSelenaDraw,
      // getWaterObjectShadowSelenaDraw, getWaterObjectMeshShadowSelenaDraw
      // above (the surface/surface-below/pool equivalents are aggregated by
      // drawWaterSystemEntries/drawWaterPoolEntries instead).
      waterSelenaCausticPasses: 0,
      waterSelenaCausticFallbacks: 0,
      waterSelenaObjectShadowPasses: 0,
      waterSelenaObjectShadowFallbacks: 0,
      waterSelenaObjectMeshShadowPasses: 0,
      waterSelenaObjectMeshShadowFallbacks: 0,
    };
  }
  function sceneEmptyRenderWaterObjectSceneTexturePassesStats() {
    return {
      waterObjectTexturePasses: 0,
      waterObjectTextureTargets: 0,
      waterObjectTexturePixels: 0,
      waterObjectTextureWidth: 0,
      waterObjectTextureHeight: 0,
      waterObjectTexturePixelBudget: 0,
      waterObjectTextureMeshPasses: 0,
      waterObjectTextureMeshDrawCalls: 0,
      waterObjectTextureSelenaDrawCalls: 0,
      waterObjectTextureFallbackPasses: 0,
      waterObjectTextureCandidateObjects: 0,
      waterObjectTextureSelectedObjects: 0,
      waterObjectTextureFallbackMissingObjects: 0,
      waterObjectTextureFallbackMissingResources: 0,
      waterObjectTextureCandidateProfile: "",
    };
  }
  function webGPUActiveCrowdHost(state: any, device: any) {
    if (!device || device !== state.device || state.telemetryState.rendererResourcesDisposed || state.initFailed)
      throw new Error("crowd renderer device is no longer active");
    if (!(window as any).__gosx_scene3d_webgpu_crowd_api) throw new Error("crowd shaders unavailable");
    return webGPUCrowdHost(state.drawState, device);
  }
  function webGPUPrepareCrowdAtlas(state: any, atlas: any, ownsRenderer?: () => boolean) {
    const device = state.device;
    const prepare = () => {
      if (ownsRenderer && !ownsRenderer()) throw new Error("crowd renderer changed during hydration");
      return webGPUActiveCrowdHost(state, device).prepareCrowdAtlas(atlas);
    };
    if ((window as any).__gosx_scene3d_webgpu_crowd_api) return prepare();
    return window.__gosx_scene3d_api.ensureLazyChunkLoaded("webgpu-crowd").then(prepare);
  }

  function sceneWebGPUFailureReason(state: any) {
    return state.leafFailure || (state.pipelineGuard.coreError ? "webgpu-pipeline-failed" : "");
  }
  function sceneWebGPURequestLeaf(state: any, key: string, missing?: () => void) {
    const pending = state.pendingLeafLoads ||= new Set();
    if (!pending.has(key)) {
      pending.add(key);
      const settled = (failed: boolean) => {
        pending.delete(key);
        if (state.telemetryState.rendererResourcesDisposed) return;
        if (failed) { if (missing) missing(); else state.leafFailure = key + "-chunk-failed"; }
        state.canvas?.parentNode?.dispatchEvent?.(new CustomEvent("gosx:scene3d:program-ready"));
      };
      window.__gosx_scene3d_api.ensureLazyChunkLoaded(key).then(() => settled(false), () => settled(true));
    }
    return "pending";
  }
  let sceneWaterImplementation: any;
  function sceneWebGPUWaterAPI() {
    const api = (window as any).__gosx_scene3d_webgpu_water_api;
    if (api && !sceneWaterImplementation) sceneWaterImplementation = api.create(
      sceneMat4MultiplyInto, scenePBRProjectionMatrix, scenePBRProjectionMatrixForCamera,
      wgpuCreatePBRPipeline, wgpuPipelineKey,
      WGPU_PBR_VERTEX_LAYOUT, WGSL_COMMON_CONSTANTS, WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT,
      WGSL_PBR_VOUT, createMaterialBindGroup, createSelenaBindGroup,
      createSelenaComputeBindGroup, createSelenaPostBindGroup, getSelenaComputePipeline,
      getSelenaPipeline, getSelenaPostPipeline, sceneBool,
      sceneColorRGBA, sceneEmptyRenderWaterObjectSceneTexturePassesStats,
      sceneEmptyUpdateWaterSystemsStats, sceneNumber, scenePBRObjectRenderPass,
      sceneRenderCamera, sceneSelenaResourceRef, sceneWebGPUIsSelenaMaterial,
      uploadFrameUniforms, uploadLights,
      webGPUBindComputedMorphBuffer, webGPUBindElioSelenaAttribute, webGPUBindElioSkinnedBuffers,
      webGPUBindRetainedMeshAttribute, webGPUBindSceneMeshVertexBuffer,
      webGPUObjectComputedMorphDrawRecord, webGPUObjectIsSkinned, wgpuBlendState,
      wgpuBundlePhysicalLights, wgpuCreateTrackedBuffer, wgpuCreateValidatedPipeline,
      wgpuLoadCubeTexture, wgpuLoadTexture, wgpuRequirePipeline, wgpuBGL,
      wgpuSceneSelenaTextureDescriptors, wgpuSceneSelenaTextureURL,
    );
    return sceneWaterImplementation;
  }
  // The base renderer still publishes zero water counters while the optional leaf is absent.
  const sceneIdleWater = {
    updateWaterSystems(...args: any[]) { return sceneEmptyUpdateWaterSystemsStats([], args[10]); },
    renderWaterObjectSceneTexturePasses: sceneEmptyRenderWaterObjectSceneTexturePassesStats,
    drawWaterPoolEntries: () => ({}),
    drawWaterSystemEntries: () => ({}),
    sceneWaterShaderSourcesFromEntries: (): any => null,
    sceneHydrateWaterEntriesFromSources: (entries: any) => entries,
  };
