package capability

import "testing"

func TestVirtualShadowMapEvidence(t *testing.T) {
	evidenceFor(t, FeatureVirtualShadowMaps, BackendWebGPU).
		needs(webgpuRendererPath, readRenderer(t, webgpuRendererPath),
			"wgpuVSMForward(").
		assertAgrees("WebGPU pages the directional shadow and samples it in the forward surface shader")
	evidenceFor(t, FeatureVirtualShadowMaps, BackendWebGL).
		refutedBy(webglRendererPath, readRenderer(t, webglRendererPath),
			"wgpuVSMForward", "vsmPageSize").
		assertAgrees("WebGL2 has no shadow page pool and draws ordinary shadow maps")
}
