// WebGPU water. The renderer passes the helpers below to create. In bootstrap.js too: its own helpers have the
// same names, but the renderer that asks for water is the one in bootstrap-feature-scene3d-webgpu.js.
(function() {
let sceneMat4MultiplyInto: any, scenePBRProjectionMatrix: any, scenePBRProjectionMatrixForCamera: any,
  wgpuCreatePBRPipeline: any, wgpuPipelineKey: any, WGPU_PBR_VERTEX_LAYOUT: any, WGSL_COMMON_CONSTANTS: any,
  WGSL_FRAME_STRUCTS: any, WGSL_MATERIAL_STRUCT: any, WGSL_PBR_VOUT: any, createMaterialBindGroup: any,
  createSelenaBindGroup: any, createSelenaComputeBindGroup: any, createSelenaPostBindGroup: any,
  getSelenaComputePipeline: any, getSelenaPipeline: any, getSelenaPostPipeline: any, sceneBool: any,
  sceneColorRGBA: any, sceneEmptyRenderWaterObjectSceneTexturePassesStats: any,
  sceneEmptyUpdateWaterSystemsStats: any, sceneNumber: any, scenePBRObjectRenderPass: any,
  sceneRenderCamera: any, sceneSelenaResourceRef: any, sceneWebGPUIsSelenaMaterial: any,
  uploadFrameUniforms: any, uploadLights: any, webGPUBindComputedMorphBuffer: any,
  webGPUBindElioSelenaAttribute: any, webGPUBindElioSkinnedBuffers: any,
  webGPUBindRetainedMeshAttribute: any, webGPUBindSceneMeshVertexBuffer: any,
  webGPUObjectComputedMorphDrawRecord: any, webGPUObjectIsSkinned: any, wgpuBlendState: any,
  wgpuBundlePhysicalLights: any, wgpuCreateTrackedBuffer: any, wgpuCreateValidatedPipeline: any,
  wgpuLoadCubeTexture: any, wgpuLoadTexture: any, wgpuRequirePipeline: any, wgpuBGL: any,
  wgpuSceneSelenaTextureDescriptors: any, wgpuSceneSelenaTextureURL: any;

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
  [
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
  return sceneStartWebGPUWater();
}
