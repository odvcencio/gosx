package capability

import "testing"

// The traced features bind a triangle tree as storage buffers and walk it in
// compute passes. WebGL2 has neither, which is why its cells read false.
func TestTracedRendererEvidence(t *testing.T) {
	webgl := readRenderer(t, webglRendererPath)
	for feature, module := range map[Feature]string{
		FeaturePathTracing:        "../../client/runtime/scene3d/pathtracer-wgpu.ts",
		FeatureGlobalIllumination: "../../client/runtime/scene3d/gi-wgpu.ts",
		FeatureGPUBVH:             "../../client/runtime/scene3d/gpu-bvh-wgpu.ts",
	} {
		needs := "createComputePipeline"
		if feature == FeatureGPUBVH {
			needs = "GPUBufferUsage.STORAGE"
		}
		evidenceFor(t, feature, BackendWebGPU).
			needs(module, readRenderer(t, module), needs).
			assertAgrees("the module must build its GPU resources for compute")
		evidenceFor(t, feature, BackendWebGL).
			refutedBy(webglRendererPath, webgl, "createComputePipeline", "beginComputePass").
			assertAgrees("WebGL2 has no compute stage")
		if DefaultPolicy().Required[feature] {
			t.Errorf("%s must degrade WebGL2, which still draws the rasterized scene", feature)
		}
	}
}
