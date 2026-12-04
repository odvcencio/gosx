//go:build e2e

package e2e

import (
	_ "embed"
	"testing"

	"m31labs.dev/gosx/internal/toolscript"
	"m31labs.dev/gosx/scene"
)

//go:embed testdata/scene3d-taa-upscale.ts
var taaUpscaleTestScript string

func TestWebGPUTemporalUpscale(t *testing.T) {
	requireRenderGPU(t)
	props := scene.Props{
		Width: 384, Height: 216, MSAASamples: 1, MaxDevicePixelRatio: 1,
		Background: "#303030", RequiredCapabilities: scene.RequireWebGPU(), PreferWebGPU: scene.Bool(true),
		AutoRotate: scene.Bool(false), AdaptivePostFX: scene.Bool(false), Responsive: scene.Bool(false),
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 3), FOV: 55},
		Environment: scene.Environment{AutoExposure: &scene.AutoExposure{MinExposure: 0.5, MaxExposure: 2}},
		PostFX: scene.PostFX{MaxPixels: 256 * 144, Effects: []scene.PostEffect{
			scene.Tonemap{}, scene.TAA{Upscale: true},
		}},
		Graph: scene.NewGraph(scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.StandardMaterial{Color: "#efbc8d"}}),
	}
	root := e2eRepoRoot(t)
	url := renderUpgradeServer(t, root, renderUpgradePage(t, "taa-upscale", 384, 216, props))
	browser := renderUpgradeBrowser(t, "webgpu", 384, 216, toolscript.Compile(taaUpscaleTestScript, "testdata/scene3d-taa-upscale.ts"))
	browser.navigate(t, url+"/")
	type sampledFrame struct {
		RMS                              float64
		ConstantError, AlphaError, Count int
	}
	type attachment struct {
		Label         string
		Width, Height int
		Format        string
	}
	var result struct {
		Accumulated, Spatial []sampledFrame
		RendererPasses       map[string][]attachment
		Wires                struct {
			Accumulated, Spatial                struct{ RMS, Shimmer float64 }
			PanAccumulated, PanSpatial          struct{ RMS, Shimmer float64 }
			BeforeReveal, AfterReveal, NewLayer int
			MissedCoverage                      []int
			ObservedEmpty, ForegroundOccluded   int
		}
	}
	browser.eval(t, `(async () => {
		for (let i = 0; i < 240; i++) {
			if (window.__gosxUpscaleReady()) return window.__gosxExerciseUpscale();
			await new Promise(requestAnimationFrame);
		}
		throw Error("the renderer did not encode temporal upsampling and exposure");
	})()`, &result)
	resolve, velocity, exposure := result.RendererPasses["gosx-taa-resolve"], result.RendererPasses["gosx-taa-velocity"], result.RendererPasses["gosx-exposure-apply"]
	if len(resolve) != 2 || resolve[0] != (attachment{"gosx-taa-history", 384, 216, "rgba16float"}) ||
		resolve[1] != (attachment{"gosx-taa-confidence", 384, 216, "rgba8unorm"}) ||
		len(velocity) != 1 || velocity[0] != (attachment{"gosx-taa-velocity", 256, 144, "rgba16float"}) || len(result.RendererPasses["gosx-taa-copy"]) != 0 ||
		len(exposure) != 1 || exposure[0] != (attachment{"gosx-post-color", 384, 216, "rgba16float"}) {
		t.Fatalf("incorrect render, history, or exposure boundary: %+v", result.RendererPasses)
	}
	if len(result.Accumulated) != 4 || len(result.Spatial) != 4 {
		t.Fatalf("incomplete reconstruction measurements %+v", result)
	}
	var temporalError, spatialError float64
	for i, temporal := range result.Accumulated {
		spatial := result.Spatial[i]
		if temporal.Count == 0 || temporal.Count != spatial.Count || temporal.ConstantError != 0 || temporal.AlphaError != 0 {
			t.Errorf("temporal output changed a constant or lost alpha: %+v", temporal)
		}
		temporalError += temporal.RMS
		spatialError += spatial.RMS
	}
	t.Logf("RMS error over four jitter phases, spatial %.3f and temporal %.3f 8-bit codes", spatialError/4, temporalError/4)
	if temporalError >= spatialError*0.90 {
		t.Errorf("accumulation failed to improve over the matched spatial reconstruction: %.3f -> %.3f", spatialError/4, temporalError/4)
	}
	wires := result.Wires
	t.Logf("8-bit thin-wire error spatial/temporal %.3f/%.3f, shimmer %.3f/%.3f, moving wire reveal %d -> %d",
		wires.Spatial.RMS, wires.Accumulated.RMS, wires.Spatial.Shimmer, wires.Accumulated.Shimmer, wires.BeforeReveal, wires.AfterReveal)
	if wires.Spatial.RMS == 0 || wires.Accumulated.RMS >= wires.Spatial.RMS*0.8 || wires.Accumulated.Shimmer >= wires.Spatial.Shimmer*0.65 {
		t.Errorf("depth-discontinuous wire coverage did not converge across jitter phases: %+v", wires)
	}
	t.Logf("8-bit wire pan error spatial/temporal %.3f/%.3f, shimmer %.3f/%.3f",
		wires.PanSpatial.RMS, wires.PanAccumulated.RMS, wires.PanSpatial.Shimmer, wires.PanAccumulated.Shimmer)
	if wires.PanSpatial.RMS == 0 || wires.PanAccumulated.RMS >= wires.PanSpatial.RMS*0.90 || wires.PanAccumulated.Shimmer >= wires.PanSpatial.Shimmer*0.90 {
		t.Errorf("wire coverage did not converge across the camera pan: %+v", wires)
	}
	// The old wire can differ by one 8-bit code after history filtering.
	if wires.BeforeReveal < 31 || wires.BeforeReveal > 33 || wires.AfterReveal != 216 {
		t.Errorf("moving wire retained old color on reveal: %+v", wires)
	}
	if wires.NewLayer != 216 {
		t.Errorf("coverage survived a change to an unrelated depth layer: %+v", wires)
	}
	t.Logf("missed wire 8-bit luma %v, sampled empty %d, occluded %d (background 216)",
		wires.MissedCoverage, wires.ObservedEmpty, wires.ForegroundOccluded)
	if m := wires.MissedCoverage; len(m) != 3 || m[0] >= 175 || m[1] <= m[0] || m[1] >= 200 || m[2] != 216 {
		t.Errorf("wire coverage failed to decay over two missed samples: %v", m)
	}
	if wires.ObservedEmpty != 216 || wires.ForegroundOccluded != 216 {
		t.Errorf("wire coverage survived a sampled absence or new occluder: %+v", wires)
	}
}
