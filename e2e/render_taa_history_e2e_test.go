//go:build e2e

package e2e

import (
	_ "embed"
	"testing"

	"m31labs.dev/gosx/internal/toolscript"
	"m31labs.dev/gosx/scene"
)

//go:embed testdata/scene3d-taa-history.ts
var taaHistoryTestScript string

func TestWebGPUTAAReconstructsSubpixelDetail(t *testing.T) {
	requireRenderGPU(t)
	props := scene.Props{
		Width: 320, Height: 180, Background: "#202020",
		RequiredCapabilities: scene.RequireWebGPU(), PreferWebGPU: scene.Bool(true),
		AutoRotate: scene.Bool(false), AdaptivePostFX: scene.Bool(false), MSAASamples: 1,
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 3), FOV: 55},
		PostFX: scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}, scene.TAA{HistoryWeight: .88, ClampGamma: 1.2}}},
		Graph: scene.NewGraph(scene.Mesh{
			ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
			Material: scene.StandardMaterial{Color: "#efbc8d", Roughness: 0.75},
		}),
	}
	root := e2eRepoRoot(t)
	url := renderUpgradeServer(t, root, renderUpgradePage(t, "taa-history", 320, 180, props))
	browser := renderUpgradeBrowser(t, "webgpu", 320, 180, toolscript.Compile(taaHistoryTestScript, "testdata/scene3d-taa-history.ts"))
	browser.navigate(t, url+"/")
	type confidencePixel struct{ Color, Alpha, Confidence int }
	var result struct {
		SampledFrames int
		Metrics       map[string]struct {
			RMS      float64
			MaxError int
			Count    int
		}
		Rejection  map[string]int
		Dilation   map[string]int
		Phases     [][2]int
		Confidence struct {
			Ramp                                                       []confidencePixel
			Revealed, Rebuilding, Established, ShadingCut, Reprojected confidencePixel
			BorrowedConfidence, ReactiveConfidence                     int
			MovingPhases                                               [][2]int
		}
	}
	browser.eval(t, `(async () => {
		for (let i = 0; i < 240; i++) {
			if (window.__gosxHasTAAResolve()) return window.__gosxExerciseHistory();
			await new Promise(requestAnimationFrame);
		}
		throw Error("the renderer did not compile the TAA resolve");
	})()`, &result)
	if result.SampledFrames != 8 || len(result.Metrics) != 3 {
		t.Fatalf("incomplete history measurements %+v", result)
	}
	t.Logf("8-bit error after translated history %v", result.Metrics)
	constant := result.Metrics["constant"]
	horizontal := result.Metrics["horizontal"]
	diagonal := result.Metrics["diagonal"]
	if constant.Count == 0 || constant.MaxError != 0 {
		t.Fatalf("history changed a constant input %+v", constant)
	}
	if horizontal.Count == 0 || horizontal.RMS > 11.5 || diagonal.Count == 0 || diagonal.RMS > 9.5 {
		t.Fatalf("history lost detail on repeated subpixel translation %+v", result.Metrics)
	}
	t.Logf("8-bit edge samples %v", result.Rejection)
	if len(result.Rejection) != 7 || result.Rejection["current"] != 104 {
		t.Fatalf("incomplete depth measurements %v", result.Rejection)
	}
	for _, name := range []string{"staticMatch", "moverMatch"} {
		if result.Rejection[name] <= result.Rejection["current"] {
			t.Errorf("%s rejected matching history %v", name, result.Rejection)
		}
	}
	for _, name := range []string{"disocclusion", "sky", "moverMismatch", "hiddenMover"} {
		if result.Rejection[name] != result.Rejection["current"] {
			t.Errorf("%s accepted stale history %v", name, result.Rejection)
		}
	}
	t.Logf("8-bit dilation samples %v, low and high jitter phases %v", result.Dilation, result.Phases)
	if len(result.Dilation) != 9 || len(result.Phases) != 2 {
		t.Fatalf("incomplete dilation measurements %v, %v", result.Dilation, result.Phases)
	}
	current := result.Rejection["current"]
	for _, name := range []string{"borrowed", "oldSilhouette"} {
		if v := result.Dilation[name]; v <= current || v >= result.Rejection["staticMatch"] {
			t.Errorf("%s did not recover history at reduced weight: %v", name, result.Dilation)
		}
	}
	for _, name := range []string{"original", "differentLayer", "hiddenDonor", "mismatchedHistory", "conflictingMotion"} {
		if result.Dilation[name] != current {
			t.Errorf("%s accepted stale history: %v", name, result.Dilation)
		}
	}
	if result.Dilation["reactiveOriginal"] != result.Dilation["reactive"] {
		t.Errorf("dilation changed a reactive pixel: %v", result.Dilation)
	}
	before := result.Phases[1][0] - result.Phases[0][0]
	after := result.Phases[1][1] - result.Phases[0][1]
	if before != 16 || after <= 0 || after*5 > before*4 {
		t.Errorf("dilation did not reduce brightness variation: %d -> %d codes", before, after)
	}
	c := result.Confidence
	t.Logf("confidence ramp %v, revealed %+v, rebuilding %+v, established %+v, shading cut %+v, reprojected %+v, borrowed %d, reactive %d, moving phases %v",
		c.Ramp, c.Revealed, c.Rebuilding, c.Established, c.ShadingCut, c.Reprojected, c.BorrowedConfidence, c.ReactiveConfidence, c.MovingPhases)
	wantRamp := []int{0, 64, 128, 192, 255}
	if len(c.Ramp) != len(wantRamp) || len(c.MovingPhases) != 2 {
		t.Fatalf("incomplete confidence measurements %+v", c)
	}
	for i, want := range wantRamp {
		if c.Ramp[i] != (confidencePixel{Color: current, Alpha: 128, Confidence: want}) {
			t.Errorf("incorrect confidence after %d stable frames: %+v", i, c.Ramp)
		}
	}
	fresh := confidencePixel{Color: current, Alpha: 128}
	if c.Revealed != fresh || c.ShadingCut != fresh {
		t.Errorf("depth or shading break retained stale history: revealed %+v, shading cut %+v", c.Revealed, c.ShadingCut)
	}
	if c.Rebuilding.Confidence != 64 || c.Established.Confidence != 255 ||
		c.Rebuilding.Color <= current || c.Rebuilding.Color >= c.Established.Color || c.Reprojected.Confidence != 255 {
		t.Errorf("confidence did not limit history during recovery or follow the mover: %+v", c)
	}
	if c.ReactiveConfidence != 0 || c.BorrowedConfidence != 191 {
		t.Errorf("reactive or borrowed history wrote excessive confidence: %+v", c)
	}
	fixedSwing := c.MovingPhases[1][0] - c.MovingPhases[0][0]
	confidentSwing := c.MovingPhases[1][1] - c.MovingPhases[0][1]
	if confidentSwing <= 0 || confidentSwing >= fixedSwing {
		t.Errorf("trusted reprojected edge did not reduce the jitter swing: %d -> %d", fixedSwing, confidentSwing)
	}
}
