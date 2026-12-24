// Scene3D WebGPU post chain, loaded on demand by scenes that draw through one
// (post effects or an HDR environment). The renderer chunk hands its helpers
// over with the first call (wgpuPostChainHelpers).

(function() {
  "use strict";

  var SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE, SCENE_POST_CUSTOM_POST, SCENE_POST_DOF, SCENE_POST_FXAA,
    SCENE_POST_SSAO, SCENE_POST_TONE_MAPPING, SCENE_POST_VIGNETTE, WGSL_POST_BLIT_FRAGMENT,
    WGSL_POST_BLOOM_BRIGHT_FRAGMENT, WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, WGSL_POST_BLUR_FRAGMENT,
    WGSL_POST_BLUR_FRAGMENT_F16, WGSL_POST_COLORGRADE_FRAGMENT, WGSL_POST_CONTACT_SHADOWS_FRAGMENT,
    WGSL_POST_FXAA_FRAGMENT, WGSL_POST_FXAA_FRAGMENT_F16, WGSL_POST_SSAO_FRAGMENT,
    WGSL_POST_TONEMAPPING_FRAGMENT, WGSL_POST_VERTEX, WGSL_POST_VIGNETTE_FRAGMENT, _fT, _s, _uB,
    createSceneAtmospherePostWebGPU, createSceneWebGPUMipBloom, renderTruth, sceneBloomBlur, sceneNumber,
    scenePostDOMRegionPixelBounds, sceneReportPipelineFailure, sceneShaderModuleError,
    sceneWebGPUContactUniforms, sceneWebGPUPostFrameContext, sceneWebGPUPostPrecisionMode,
    sceneWebGPUSSAOUniforms, sceneWebGPUToneMapMode, wgpuPostfxPresent, wgpuAlignUp, wgpuBGL, wgpuBuildSelenaPostEntries,
    wgpuCanvasPostShader, wgpuCreateBloomCompositeBindGroupLayout, wgpuCreateBuiltinSelenaPost,
    wgpuCreatePostBindGroupLayout, wgpuCreatePostColors, wgpuCreatePostPipeline,
    wgpuCreatePostRenderGraphManager, wgpuCreatePostWithParamsBindGroupLayout, wgpuCreateSSAOBindGroupLayout,
    wgpuCreateValidatedPipeline, wgpuDeferPipelines, wgpuDepthFxDispose, wgpuDepthFxPass,
    wgpuIsBuiltinSelenaPost, wgpuIsVolumetricEffect, wgpuMakePostStats, wgpuPopScopedErrorScope,
    wgpuPostBlitBindGroup, wgpuPostBloomScale, wgpuPostCachedBindGroup, wgpuPostCanPresent, wgpuPostKeyOwner,
    wgpuPostOutput, wgpuPostParamScratch, wgpuPostPipelineName, wgpuPostfxDOFFragment, wgpuPostfxDOFParams,
    wgpuPostfxGTAO, wgpuPostfxRCASFragment, wgpuPostfxRCASParams, wgpuPostfxSSR, wgpuPostfxVolumetrics,
    wgpuPostRequiresDepth, wgpuPostCustomPipelineState, wgpuPostDOMRegionHasNoBounds, wgpuPostfxWBOIT, wgpuRequirePipeline, wgpuResolveSelenaPostBGL, wgpuTrackPostPassEffect,
    wgpuTrackVolumetricDims, wgpuTrim, wgpuWarmPostOutputs;
  function bindPostChain(h: any) {
    ({
      SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE, SCENE_POST_CUSTOM_POST, SCENE_POST_DOF, SCENE_POST_FXAA,
      SCENE_POST_SSAO, SCENE_POST_TONE_MAPPING, SCENE_POST_VIGNETTE, WGSL_POST_BLIT_FRAGMENT,
      WGSL_POST_BLOOM_BRIGHT_FRAGMENT, WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, WGSL_POST_BLUR_FRAGMENT,
      WGSL_POST_BLUR_FRAGMENT_F16, WGSL_POST_COLORGRADE_FRAGMENT, WGSL_POST_CONTACT_SHADOWS_FRAGMENT,
      WGSL_POST_FXAA_FRAGMENT, WGSL_POST_FXAA_FRAGMENT_F16, WGSL_POST_SSAO_FRAGMENT,
      WGSL_POST_TONEMAPPING_FRAGMENT, WGSL_POST_VERTEX, WGSL_POST_VIGNETTE_FRAGMENT, _fT, _s, _uB,
      createSceneAtmospherePostWebGPU, createSceneWebGPUMipBloom, renderTruth, sceneBloomBlur, sceneNumber,
      scenePostDOMRegionPixelBounds, sceneReportPipelineFailure, sceneShaderModuleError,
      sceneWebGPUContactUniforms, sceneWebGPUPostFrameContext, sceneWebGPUPostPrecisionMode,
      sceneWebGPUSSAOUniforms, sceneWebGPUToneMapMode, wgpuPostfxPresent, wgpuAlignUp, wgpuBGL, wgpuBuildSelenaPostEntries,
      wgpuCanvasPostShader, wgpuCreateBloomCompositeBindGroupLayout, wgpuCreateBuiltinSelenaPost,
      wgpuCreatePostBindGroupLayout, wgpuCreatePostColors, wgpuCreatePostPipeline,
      wgpuCreatePostRenderGraphManager, wgpuCreatePostWithParamsBindGroupLayout, wgpuCreateSSAOBindGroupLayout,
      wgpuCreateValidatedPipeline, wgpuDeferPipelines, wgpuDepthFxDispose, wgpuDepthFxPass,
      wgpuIsBuiltinSelenaPost, wgpuIsVolumetricEffect, wgpuMakePostStats, wgpuPopScopedErrorScope,
      wgpuPostBlitBindGroup, wgpuPostBloomScale, wgpuPostCachedBindGroup, wgpuPostCanPresent, wgpuPostKeyOwner,
      wgpuPostOutput, wgpuPostParamScratch, wgpuPostPipelineName, wgpuPostfxDOFFragment, wgpuPostfxDOFParams,
      wgpuPostfxGTAO, wgpuPostfxRCASFragment, wgpuPostfxRCASParams, wgpuPostfxSSR, wgpuPostfxVolumetrics,
      wgpuPostRequiresDepth, wgpuPostCustomPipelineState, wgpuPostDOMRegionHasNoBounds, wgpuPostfxWBOIT, wgpuRequirePipeline, wgpuResolveSelenaPostBGL, wgpuTrackPostPassEffect,
      wgpuTrackVolumetricDims, wgpuTrim, wgpuWarmPostOutputs,
    } = h);
  }
