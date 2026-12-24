package capability

import "testing"

func TestGPUBackendsDrawTheOcean(t *testing.T) {
	webgpu := readRenderer(t, webgpuRendererPath)
	webgl := readRenderer(t, webglRendererPath)
	// The ocean of each renderer is a file of its own that the renderer loads.
	const webgpuOcean, webglOcean = "../../client/runtime/scene3d/webgpu-ocean.ts", "../../client/runtime/scene3d/webgl-ocean.ts"
	evidenceFor(t, FeatureOcean, BackendWebGPU).
		needs(webgpuOcean, readRenderer(t, webgpuOcean), "WGSL_SCENE_OCEAN", "wgpuCreateOceanRenderer").
		needs(webgpuRendererPath, webgpu, `sceneWebGPURequestLeaf(s, "webgpu-ocean"`, "wgpuOceanFrame(r, pass, o)", "wgpuOceanStep(s.oceanResources, mainPass, oceanOpts").
		assertAgrees("WebGPU draws the ocean in the main pass after opaque geometry")
	evidenceFor(t, FeatureOcean, BackendWebGL).
		needs(webglOcean, readRenderer(t, webglOcean), "SCENE_OCEAN_VERTEX_GLSL", "createSceneOceanWebGLRenderer").
		needs(webglRendererPath, webgl, `ensureLazyChunkLoaded("webgl-ocean")`, "sceneOceanWebGLFrame(oceanResources, gl,").
		assertAgrees("WebGL2 draws the ocean after opaque geometry")
	if DefaultPolicy().Required[FeatureOcean] || Supports(BackendCanvas2D, FeatureOcean) {
		t.Fatalf("%s must degrade to no ocean on Canvas2D and must not be required", FeatureOcean)
	}
}
