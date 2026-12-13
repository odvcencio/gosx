package runtimebundle

// These fields belong to the WebGPU renderer's state objects (timingState,
// meshState, uniformState, gpuRes, pipeState, selenaState, waterState,
// drawState, telemetryState and the root record), and esbuild renames them in
// bootstrap-feature-scene3d-webgpu.js only. esbuild shortens local variables
// but never properties, so the split that moved closure variables onto those
// objects grew the chunk until this list gave the bytes back.
//
// The list holds the names that the factory writes into those objects, and
// that no other code reads or writes by name. VSM inherits drawState and
// initializes its own shadow frame buffer, capacity and groups across chunks.
// A name stays off the list when:
//
//   - a quoted string of that name appears in the chunk's sources (a dynamic
//     or string key, such as canvas, draw, frame, waterState, waterSystems,
//     temporalAA, autoExposure and the three mesh buffers);
//   - a test reads it as a property of the running renderer, its stats or its
//     diagnostics (device, mount, queue, gpuRes, pipeState, selenaState,
//     uniformState, textureCache, the water pipelines and the like);
//   - it is short (under four letters), because a short name is likely to
//     meet an unrelated property of the same name;
//   - another chunk uses it as a property name.
//     TestWebGPURenamedPropertiesStayInsideTheWebGPUChunk enforces this rule,
//     as the WebGL test does for its chunk. Four names left the list for it:
//     initError and initFailed (the Scene3D mount reads them), skyResources
//     (the WebGL renderer has the same field) and thickLineScratch (the scene
//     math chunk has it).
//
// The renderer's public fields (kind, texturePreparation, textureVariantContext
// and the methods it returns) and the keys of diagnostics() are not on the
// list. Keep this allowlist explicit: a blanket pattern would rename fields
// that leave the chunk.
const webGPUPrivatePropertyPattern = "^(__gosxShadowLast|_cachedParticleColors|_cachedParticleCount|_cachedParticleData|_cachedParticleDefaultColor|_cachedParticlePositions|_cachedParticleSizes|_envUniformF|_envUniformU|_fogUniformF|_fogUniformU|_frameBindGroupCache|_gosxByteLength|_gosxSelenaUniformBuf|_gosxWGPUComputedMorphRecord|_gosxWGPUComputedMorphUniformData|_gosxWGPUElioBoneInputs|_gosxWGPUElioSkinOutputPaddedCount|_gosxWGPUFallbackMaterialData|_gosxWGPUReflectMatrix|_gosxWGPUReflectSerial|_gosxWGPUReflectValue|_gosxWGPUScreenLineCount|_gosxWGPUScreenLinePositions|_gosxWGPUScreenLineSource|_gosxWGPUSelenaComputeResource|_gosxWGPUSelenaPostResource|_gosxWGPUSkinnedCount|_gosxWGPUSkinnedJointLength|_gosxWGPUSkinnedJoints|_gosxWGPUSkinnedSerial|_gosxWGPUSkinnedValue|_gosxWGPUSurfaceVariant|_instancedBounds|_instancedBoundsPositions|_lightColorCache|_lightCountBuf|_lightUpload|_materialUniformF|_materialUniformU|_shadowArenaStage|_shadowCombinedMatrixScratch|_shadowUniformF|_shadowUniformI|activePickMeshPositions|activePowerPreference|boardGlyphAtlases|boardTextOwners|canvasGroups|comparisonSampler|computeParticleSystems|computePipelineCache|computedMorphBindGroupLayout|computedMorphPipeline|computedMorphPipelineLayout|computedMorphShaderModule|configuredSurfaceKey|cullTelemetryFrameCount|deviceStillActive|drawComputeParticlePasses|dummyShadowArrayView|elioSkinBindGroupLayout|elioSkinPipeline|elioSkinPipelineLayout|elioSkinShaderModule|ensureComputedMorphPipeline|ensureElioSkinPipeline|envMapResources|envMapSampler|envUniformBuffer|failedGPUTimings|fogUniformBuffer|gpuCtx|gpuDrivenHosts|gpuPassTiming|gpuPassTimingShadowUsed|gpuPassTimingSlot|gpuTimingDisposed|gpuTimingEncodingAvailable|initialPipelinesPrepared|instancedCacheOwner|instancedCacheOwners|instancedGeometryCache|lastComputeParticleTimeSeconds|lastCullSurvivors|lastDeviceLostInfo|lastGPUCompletionSample|lastGPUPassSample|lastGPUPerformanceSample|lastPreparedScene|lastWebGPUDiagnosticAttributeAt|lastWebGPUFrameStats|mainDepthHeight|mainDepthSampleCount|mainDepthTexture|mainDepthView|mainDepthWidth|mainMSAAFormat|mainMSAAHeight|mainMSAASampleCount|mainMSAATexture|mainMSAAView|mainMSAAWidth|modelDynamicOffsets|oceanResources|pbrFragmentModule|pbrInstancedCullVertexModule|pbrInstancedVertexModule|pbrSceneAttributeCache|pbrShadowsActive|pbrUnshadowedFragmentModule|pendingWebGPUErrorScope|pipelineCache|pipelineGuard|placeholderDepthArrayView|placeholderDepthView|pointsAuthoredLayerFailed|pointsAuthoredPipelineCache|pointsAuthoredStoragePipelineLayout|pointsAuthoredUserUniformBGL|pointsAuthoredVertexPipelineLayout|pointsBindGroupLayout|pointsFragmentModule|pointsInstancedVertexModule|pointsPipelineLayout|pointsUniformBindGroupLayout|pointsUniformScratchF|pointsUniformScratchU|pointsVertexModule|pointsVertexPipelineLayout|postFXForceDisabled|postPipelineCache|preparedPipelineKey|presentationFormat|rawDevice|recordScratch|rendererOptions|rendererResourcesDisposed|retainedMeshAttributeCache|retainedMeshAttributeEpoch|retainedMeshBufferStats|sceneClipColorVertexModule|sceneColorFragmentModule|scenePicker|sceneWorldColorVertexModule|scratchNormals|scratchPositions|scratchTangents|scratchUVs|screenLineOwner|selenaSurfaces|shadowAlphaCutoutCache|shadowAlphaCutoutData|shadowAlphaCutoutEntries|shadowAlphaCutoutFragMod|shadowAlphaCutoutPruneIter|shadowAlphaCutoutVertMod|shadowBindGroupLayout|shadowFragmentModule|shadowFrameBufferStride|shadowInstancedPipeline|shadowInstancedVertexModule|shadowPipeline|shadowPositionBuffer|shadowReflectedPipeline|shadowSlots|shadowUniformBuffer|shadowVertexModule|softParticles|spareFrameStats|specularTarget|surfaceFragmentModule|surfaceVertexModule|telemetryState|thickLineFragmentModule|thickLineOwner|thickLineVertexModule|transmissionResources|transmissionView|uvBuffer|waterPostBGL|waterPostDepthSampler|webGPUAttributeFormatting|webGPUAttributeSink|webGPUAttributeTimer|webGPUConsecutiveCleanFrames|webGPUConsecutiveFrameErrors|webGPUErrorReportCount|webGPUEssentialAttributeCache|webGPUFrameAttributesSeeded|webGPULastError|webGPUPendingAttributes)$"
