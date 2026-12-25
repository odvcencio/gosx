// WebGPU water. All of it is inside this function, up to the water suffix, so it uses the helpers that the renderer
// passes in. In bootstrap.js too: its own helpers have the same names, but the renderer that asks for water is the
// one in bootstrap-feature-scene3d-webgpu.js.
if (typeof window !== "undefined") (window as any).__gosx_scene3d_webgpu_water_api = { create: createSceneWebGPUWater };

function createSceneWebGPUWater(...args: any[]) {
  // Tuple contract (order locked by scene3d-webgpu-water-contract.test):
  // producer passes the 45 host values positionally. A single legacy named
  // host object is still accepted here (lazy side only): map its keys
  // explicitly by name (any key order, partial hosts yield undefined).
  const legacyHost: any = args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : null;
  const vals: any[] = legacyHost ? [
    legacyHost.sceneMat4MultiplyInto, legacyHost.scenePBRProjectionMatrix, legacyHost.scenePBRProjectionMatrixForCamera,
    legacyHost.wgpuCreatePBRPipeline, legacyHost.wgpuPipelineKey,
    legacyHost.WGPU_PBR_VERTEX_LAYOUT, legacyHost.WGSL_COMMON_CONSTANTS, legacyHost.WGSL_FRAME_STRUCTS, legacyHost.WGSL_MATERIAL_STRUCT,
    legacyHost.WGSL_PBR_VOUT, legacyHost.createMaterialBindGroup, legacyHost.createSelenaBindGroup,
    legacyHost.createSelenaComputeBindGroup, legacyHost.createSelenaPostBindGroup, legacyHost.getSelenaComputePipeline,
    legacyHost.getSelenaPipeline, legacyHost.getSelenaPostPipeline, legacyHost.sceneBool,
    legacyHost.sceneColorRGBA, legacyHost.sceneEmptyRenderWaterObjectSceneTexturePassesStats,
    legacyHost.sceneEmptyUpdateWaterSystemsStats, legacyHost.sceneNumber, legacyHost.scenePBRObjectRenderPass,
    legacyHost.sceneRenderCamera, legacyHost.sceneSelenaResourceRef, legacyHost.sceneWebGPUIsSelenaMaterial,
    legacyHost.uploadFrameUniforms, legacyHost.uploadLights,
    legacyHost.webGPUBindComputedMorphBuffer, legacyHost.webGPUBindElioSelenaAttribute, legacyHost.webGPUBindElioSkinnedBuffers,
    legacyHost.webGPUBindRetainedMeshAttribute, legacyHost.webGPUBindSceneMeshVertexBuffer,
    legacyHost.webGPUObjectComputedMorphDrawRecord, legacyHost.webGPUObjectIsSkinned, legacyHost.wgpuBlendState,
    legacyHost.wgpuBundlePhysicalLights, legacyHost.wgpuCreateTrackedBuffer, legacyHost.wgpuCreateValidatedPipeline,
    legacyHost.wgpuLoadCubeTexture, legacyHost.wgpuLoadTexture, legacyHost.wgpuRequirePipeline, legacyHost.wgpuBGL,
    legacyHost.wgpuSceneSelenaTextureDescriptors, legacyHost.wgpuSceneSelenaTextureURL,
  ] : args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  const [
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
  ] = vals;
