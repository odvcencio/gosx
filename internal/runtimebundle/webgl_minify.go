package runtimebundle

// These fields belong to WebGL shader records or renderer-owned caches, and
// esbuild renames them in bootstrap-feature-scene3d-webgl.js only. Public IR
// fields, GL methods, telemetry, shared detail records and dynamically
// selected VBO slots retain their names.
//
// A name belongs here only while no other chunk uses it as a property name:
// the other chunk keeps the authored name, so the two would stop meeting.
// TestWebGLRenamedPropertiesStayInsideTheWebGLChunk enforces that. Six names
// left the list for it:
//
//   - frame: the Selena lighting chunk publishes {frame, value, shadowSlot},
//     and the renamed call threw on every frame once that chunk loaded.
//   - vertexShader, fragmentShader: the glTF and WebGL post-effect chunks
//     delete the shaders of a program record this chunk creates.
//   - extension: sceneResolveIBLRenderTargetMode returns it through
//     window.__gosx_scene3d_resource_api.
//   - settled, timer: other chunks have unrelated properties of these names.
//     They did not collide, and nothing but the reader's care kept it so.
//
// Keep this allowlist explicit: a blanket underscore pattern would rename
// fields the base chunk creates, or strings used as dynamic property keys.
const webGLPrivatePropertyPattern = "^(_bindPostTextures|_colorUploaded|_cpuCullScratchColors|_cpuCullScratchTransforms|_customUniformLocs|_detailUniformsBound|_elem|_generation|_gosxAniso|_gosxLoadedMask|_gosxPBRLobeAtlasRes|_gosxSelenaClassic|_gosxStats|_gosxUBOFrameMeta|_hasFrameUBO|_hasLightsUBO|_hasMaterialUBO|_jointMatrixUploadViews|_lastExposure|_lastLightsHash|_lastMaterial|_lastMaterialTextureEpoch|_lastMaterialTexturesReady|_lastOutputLinear|_lastPassHash|_lastToneMapMode|_motionAttrs|_motionBuffer|_motionCount|_motionDirtyFlags|_motionDirtyRanges|_motionGeneration|_motionMembers|_motionShape|_motionUploadedGeneration|_packGeneration|_packedRevision|_pbrAttributeViews|_pbrTextureMaps|_rigidBatchKeyCache|_selenaTexLocs|_streamUploaded|_uboEnv|_uboLoadedMask|_uboLobeMapMask|_webglGeomRev|_webglValidIdx|activeProgram|aspectLocation|boundRanges|brdfBytesPerPixel|brdfSize|bufferMeta|bufferToKeys|cacheSlot|cameraLocation|cameraModeLocation|cameraRotationLocation|colorBufferBit|colorByteLength|colorLocation|cutLive|depthMode|depthRB|dynamicDraw|ensureSelenaSurface|floatType|hdrSupported|initialProgramOwner|irradianceFaceSize|isUint|lastUsed|lightsScratch|linesMode|materialByteLength|materialLocation|materialScratch|multiDrawChecked|multiDrawScratch|nextBufferId|nextProgramId|orthoLocation|ownedData|ownedLen|ownedRev|passHeight|passWidth|perspectiveLocation|positionLocation|preparePrograms|prepareTemporal|programBindings|programIds|programInitializers|radianceFaceSize|releaseSpecular|resetTemporal|skinAttributes|skinUniforms|skinnedProgram|sourceEntry|stateCache|staticCascade|staticDraw|surfaceAspectLocation|surfaceCameraLocation|surfaceCameraModeLocation|surfaceCameraRotationLocation|surfaceEmissiveLocation|surfaceOrthoLocation|surfaceOutputLinearLocation|surfacePositionLocation|surfaceTextureLocation|surfaceTintLocation|surfaceUVLocation|temporalMotion|trianglesMode|uboMaterial|usePerspective|validLength|viewProjScratch|viewportLocation)$"
