package runtimebundle

// This list must exclude public names, dynamic keys and names shared by other chunks.
// Tests check the chunk boundaries.
const (
	sceneInternalPropertyPattern = "^(_batchRemovedObjects|_blendModeSpecified|_colorSpecified|_depthWriteSpecified|_groupGeneration|_modelProgressiveTokenID|_namedMaterialCache|_opacitySpecified|_postEffectPatchWarned|_wasmMixerF64|_wasmMixerU8)$"
	graphInternalPropertyPattern = "^(detailSerial|hadMorphAnim|lastRoot|morphEntries|morphLayerHas|morphLayerW|morphOut|morphScratch|morphTargetNodes|morphTouched|posedRig|posedScales|posedSerial|refPoseClips|reskinRootCopy|rootInv|springSerial)$"
)
