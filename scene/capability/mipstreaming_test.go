package capability

import "testing"

func TestMipStreamingEvidence(t *testing.T) {
	evidenceFor(t, FeatureMipStreaming, BackendWebGPU).
		needs(webgpuRendererPath, readRenderer(t, webgpuRendererPath),
			"function wgpuLoadMipStream(", "wgpuPublishMipStreamTexture(", "descriptor.refinementURI", "GoSXMipChain").
		assertAgrees("WebGPU loads preview BC7 coarse tails and refines asynchronously using GoSXMipChain")
	evidenceFor(t, FeatureMipStreaming, BackendWebGL).
		refutedBy(webglRendererPath, readRenderer(t, webglRendererPath),
			"wgpuLoadMipStream", "refinementURI", "GoSXMipChain").
		assertAgrees("WebGL2 has no preview/refinement BC7 mip streamer and uses the fallback URI")
}
