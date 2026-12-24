package capability

import "testing"

func TestElioVFXEvidence(t *testing.T) {
	const vfx = "../../client/runtime/scene3d/elio-vfx.ts"
	source := readRenderer(t, vfx)
	evidenceFor(t, FeatureElioVFX, BackendWebGPU).
		needs(vfx, source, "WGSL_SPAWN", "dispatchWorkgroupsIndirect", "createComputePipeline").
		assertAgrees("WebGPU simulates the particles in compute passes")
	// The feature's one module is its only drawer, and it has no GL path.
	evidenceFor(t, FeatureElioVFX, BackendWebGL).
		refutedBy(vfx, source, "drawArrays", "createProgram", "WebGL2RenderingContext").
		assertAgrees("WebGL2 has no compute shaders and draws none of it")
}
