package capability

import "testing"

func TestTemporalUpscaleEvidence(t *testing.T) {
	const (
		taaWebGPU = "../../client/runtime/scene3d/taa-wgpu.ts"
		taaWebGL  = "../../client/runtime/scene3d/taa-gl.ts"
	)
	evidenceFor(t, FeatureTemporalUpscale, BackendWebGPU).
		needs(taaWebGPU, readRenderer(t, taaWebGPU),
			"TAA_UPSCALE", "effect?.upscale === true", `"taa-upscale-resolve"`).
		assertAgrees("WebGPU TAA renders scaled history/confidence targets and resolves to full output resolution when upscale is enabled")
	evidenceFor(t, FeatureTemporalUpscale, BackendWebGL).
		refutedBy(taaWebGL, readRenderer(t, taaWebGL), "upscale", "TAA_UPSCALE", "outputWidth").
		assertAgrees("WebGL2 TAA operates only at native target resolution and ignores upscale")
}
