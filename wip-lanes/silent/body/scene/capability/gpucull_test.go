package capability

import (
	"strings"
	"testing"
)

// webgpuComputePath is the compute module that owns the cull system.
// webgpuRendererPath and webglRendererPath come from lights_test.go, and
// readRenderer with them.
const webgpuComputePath = "../../client/runtime/scene3d/compute.ts"
const instancedCullKernelPath = "../../client/runtime/scene3d/kernels/instanced-cull.elio"
const gpuDrivenBridgePath = "../../client/runtime/scene3d/gpu-driven-bridge.ts"

// TestGPUCullRendererEvidence ties the gpu-cull Matrix cell to the shipped
// renderer source, the way TestGPUPickingRendererEvidence does for picking. The
// drift guard only proves the manifests agree with Matrix, and a manifest is one
// boolean anyone can edit. That exact failure already happened with gpu-picking:
// both cells were wrong and the drift guard stayed green.
//
// The named symbols are the load-bearing parts of the implementation:
//   - createSceneInstancedCullSystem: owns the buffers, the bind group and the
//     compute pipeline
//   - drawArgsBuf with INDIRECT usage: the indirect-draw argument buffer
//   - atomicAdd:                       compaction of survivors
//   - drawIndirect:                    the draw that reads the compacted count
//
// The test reads the renderer FIRST and then demands the cell match, so it fails
// whichever way the cell is wrong. It used to skip when the cell read false,
// which made flipping the cell to a lie also delete the check. See cellEvidence
// in evidence_test.go.
func TestGPUCullRendererEvidence(t *testing.T) {
	compute := readRenderer(t, webgpuComputePath)
	renderer := readRenderer(t, webgpuRendererPath)

	evidenceFor(t, FeatureGPUCull, BackendWebGPU).
		needs(webgpuComputePath, compute,
			"function createSceneInstancedCullSystem(",
			"GPUBufferUsage.INDIRECT",
			"beginComputePass(",
		).
		needs(instancedCullKernelPath, readRenderer(t, instancedCullKernelPath),
			"atomicAdd(&drawArgs[1], 1u)",
		).
		needs(webgpuRendererPath, renderer,
			"pass.drawIndirect(cullSys.drawArgsBuf, 0)",
			"updateInstancedCullSystems(",
		).
		assertAgrees("a GPU cull needs a compute pass that compacts survivors with atomicAdd, " +
			"an INDIRECT argument buffer, and a draw that reads the compacted count")
}

// TestGPUCullScalesRadiusPerInstance locates the shared authored kernel and
// the browser CPU oracle. The Elio interpreter tests execute scaling, shear,
// zero scale and live-count cases; the GPU e2e checks the emitted shader.
func TestGPUCullScalesRadiusPerInstance(t *testing.T) {
	compute := readRenderer(t, webgpuComputePath)
	if !strings.Contains(compute, "SCENE_INSTANCED_CULL_BUILTIN_WGSL") {
		t.Error("the browser cull system must use the generated shared kernel")
	}

	// The CPU oracle must exist too, so a test or a headless path can predict
	// what the kernel will do.
	for _, symbol := range []string{
		"function sceneInstanceColumnScale(",
		"function sceneInstanceCullRadius(",
		"function sceneInstancedMaxTransformScale(",
	} {
		if !strings.Contains(compute, symbol) {
			t.Errorf("16b-scene-compute.js must export %q as the CPU oracle for the kernel", symbol)
		}
	}

	// An AUTHORED kernel is the author's code and may ignore scale entirely, so
	// the JS side inflates the uniform radius by the largest instance scale
	// instead. Over-including is safe; dropping a visible instance is not.
	if !strings.Contains(compute, "maxInstanceScale") {
		t.Error("an authored cull kernel must receive the conservative radius bound")
	}
}

// TestGPUCullAbsentOnWebGL corroborates the FALSE half of the row. A false cell
// is a claim too, and it degrades a scene onto a backend that cannot cull. The
// WebGL2 renderer has no compute stage at all, so it must carry no compute cull.
//
// The three symbols are the ones a compute cull cannot do without. Their absence
// IS the evidence for the false cell, so any of them appearing must flip it. The
// test used to skip when the cell read true, which is exactly the case worth
// catching.
func TestGPUCullAbsentOnWebGL(t *testing.T) {
	webgl := readRenderer(t, webglRendererPath)

	evidenceFor(t, FeatureGPUCull, BackendWebGL).
		refutedBy(webglRendererPath, webgl,
			"beginComputePass",
			"drawIndirect",
			"createComputePipeline",
		).
		assertAgrees("WebGL2 has no compute stage, so a compute cull would need one of these three " +
			"WebGPU-only calls; their absence is why the cell reads false")
}

// TestGPUDrivenBatchesRendererEvidence ties the gpu-driven-batches row to the
// compute controller: only WebGPU can run it.
func TestGPUDrivenBatchesRendererEvidence(t *testing.T) {
	bridge := readRenderer(t, gpuDrivenBridgePath)
	evidenceFor(t, FeatureGPUDrivenBatches, BackendWebGPU).
		needs(gpuDrivenBridgePath, bridge, "createGPUDrivenSubgroupController(", "beginComputePass(", "host.setLOD(").
		assertAgrees("batch levels are culled by a compute pass")
	evidenceFor(t, FeatureGPUDrivenBatches, BackendWebGL).
		refutedBy(webglRendererPath, readRenderer(t, webglRendererPath), "setLOD(", "gpuDriven.batches").
		assertAgrees("WebGL2 has no compute stage, and no code reads the batches")
}

// TestGPUCullDegradesRatherThanExcludes keeps gpu-cull out of the required set.
// Every feature in DefaultPolicy().Required is WebGPU-true today, so no
// wire-detectable feature can exclude WebGPU. gpu-cull is a WebGPU-only
// optimisation: making it required would exclude WebGL2 from any scene that uses
// an instanced mesh, which is the opposite of an honest fallback.
func TestGPUCullDegradesRatherThanExcludes(t *testing.T) {
	if DefaultPolicy().Required[FeatureGPUCull] {
		t.Fatal("gpu-cull must not be required: it would exclude WebGL2 instead of degrading it")
	}
	caps := Verdict([]Feature{FeatureGPUCull}, nil, DefaultPolicy())
	capable := map[Backend]bool{}
	for _, b := range caps.Capable {
		capable[b] = true
	}
	if !capable[BackendWebGPU] {
		t.Errorf("WebGPU must stay capable; Capable=%v", caps.Capable)
	}
	if !capable[BackendWebGL] {
		t.Errorf("WebGL must stay capable and merely degraded; Capable=%v", caps.Capable)
	}
	if len(caps.Degraded[BackendWebGL]) != 1 || caps.Degraded[BackendWebGL][0] != FeatureGPUCull {
		t.Errorf("WebGL must be degraded by gpu-cull alone; Degraded=%v", caps.Degraded)
	}
	if len(caps.Degraded[BackendWebGPU]) != 0 {
		t.Errorf("WebGPU must not be degraded; Degraded=%v", caps.Degraded)
	}
}

// TestRenderBundlesAreNotACapabilityCell records a deliberate NON-decision, so a
// later reader does not add the cell and quietly degrade WebGL2.
//
// Render bundles, shader-f16 and timestamp queries are performance features. The
// Matrix records which backend produces a FAITHFUL IMAGE. WebGL2 draws the same
// image without any of the three, so giving them cells would mark WebGL2
// degraded for a scene it renders correctly, and the degrade list is author-
// facing. Keep them out of the Matrix and report them through the
// data-gosx-scene3d-webgpu-* diagnostics instead.
func TestRenderBundlesAreNotACapabilityCell(t *testing.T) {
	for _, name := range []string{"render-bundles", "shader-f16", "timestamp-query", "gpu-timing"} {
		if _, exists := Matrix[Feature(name)]; exists {
			t.Errorf("%q is a performance feature, not an image feature; it must not have a Matrix cell", name)
		}
	}
	// And the renderer must publish them, or a tool has no way to see them.
	renderer := readRenderer(t, webgpuRendererPath)
	for _, attr := range []string{
		"data-gosx-scene3d-webgpu-bundle-state",
		"data-gosx-scene3d-webgpu-post-precision",
		"data-gosx-scene3d-webgpu-gpu-pass-main-ms",
	} {
		if !strings.Contains(renderer, attr) {
			t.Errorf("the renderer must publish %q so tooling can observe the optimisation", attr)
		}
	}
}

// TestDeformablesRendererEvidence ties the deformables row to the solver: only
// the WebGPU renderer runs it.
func TestDeformablesRendererEvidence(t *testing.T) {
	evidenceFor(t, FeatureDeformables, BackendWebGPU).
		needs(webgpuRendererPath, readRenderer(t, webgpuRendererPath), "createDeformableHost?.(", "syncAndStep(").
		assertAgrees("the deformable host steps in compute passes")
	evidenceFor(t, FeatureDeformables, BackendWebGL).
		refutedBy(webglRendererPath, readRenderer(t, webglRendererPath), "createDeformableHost", "syncAndStep(").
		assertAgrees("WebGL2 has no compute stage and no code runs the solver")
}
