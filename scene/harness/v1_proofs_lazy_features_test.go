package harness_test

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"m31labs.dev/gosx/perf"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/harness"
	"m31labs.dev/gosx/scene/preview"
)

func TestV1DesktopGizmoCommitEndToEndProof(t *testing.T) {
	props := scene.Props{
		Background:    "#08151f",
		Controls:      scene.ControlFly,
		PointerLock:   scene.Bool(true),
		DragToRotate:  scene.Bool(true),
		ControlTarget: scene.Vec3(0, 0, 0),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 0, 6),
			FOV:      60,
			Near:     0.1,
			Far:      100,
		},
		Graph: scene.NewGraph(
			scene.Mesh{
				ID:       "gizmo-target",
				Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
				Position: scene.Vec3(0, 0, 0),
				Material: scene.FlatMaterial{Color: "#5ec8ff"},
			},
			scene.TransformControls{
				ID:     "gizmo-widget",
				Target: "gizmo-target",
				Mode:   "translate",
				Size:   1.25,
			},
		),
	}

	if props.Controls != scene.ControlFly || props.PointerLock == nil || !*props.PointerLock {
		t.Fatalf("expected fly + pointerLock props, got %#v", props)
	}

	session := harness.New(props, preview.Options{Width: 160, Height: 90, DisableShadows: true, DisablePostFX: true})
	if _, err := session.Render(0); err != nil {
		t.Fatal(err)
	}

	// Verify fly forward movement + pointer-lock look drag.
	lookDrag := session.OrbitDrag("pointer-lock fly look", scene.OrbitState{}, scene.OrbitDragInput{
		DeltaX:          24,
		DeltaY:          -12,
		RotateMode:      scene.ControlRotateModePixelDegrees,
		RotateDirection: scene.ControlRotateDirectionGrab,
	})
	if lookDrag.DeltaYaw == 0 || lookDrag.DeltaPitch == 0 {
		t.Fatalf("expected non-zero fly look rotation deltas, got %#v", lookDrag)
	}

	// Verify object-drag commit updates position bounded by floor clearance.
	objectDrag := session.ObjectDrag("gizmo-target-drag", scene.ObjectDragState{
		Position:    scene.Vec3(0, 0, 0),
		PreviousHit: scene.Vec3(0, 0, 0),
		PlaneNormal: scene.Vec3(0, 0, 1),
	}, scene.ObjectDragInput{
		Ray: scene.Ray{Origin: scene.Vec3(0.5, 0.4, 5), Direction: scene.Vec3(0, 0, -1)},
		Bounds: scene.ObjectDragBounds{
			Width: 4, Height: 2, Length: 4,
			XLimitRadius: 0.5, ZLimitRadius: 0.5, FloorClearance: -1,
		},
	})
	if !objectDrag.Applied || math.Abs(objectDrag.After.Position.X-0.5) > 1e-9 {
		t.Fatalf("object drag did not commit expected delta: %#v", objectDrag)
	}

	// Verify TransformControls translate & scale parameter math (AxisDragParameter)
	// and rotate ring angle math (RingDragAngle) matching 17-scene-input.ts.
	t0, ok0 := scene.AxisDragParameter(scene.Ray{Origin: scene.Vec3(0.8, 0, 5), Direction: scene.Vec3(0, 0, -1)}, scene.Vec3(0, 0, 0), scene.Vec3(1, 0, 0))
	t1, ok1 := scene.AxisDragParameter(scene.Ray{Origin: scene.Vec3(1.6, 0, 5), Direction: scene.Vec3(0, 0, -1)}, scene.Vec3(0, 0, 0), scene.Vec3(1, 0, 0))
	if !ok0 || !ok1 || math.Abs((t1-t0)-0.8) > 1e-9 {
		t.Fatalf("AxisDragParameter gizmo translate delta invalid: t0=%v (%v) t1=%v (%v)", t0, ok0, t1, ok1)
	}
	a0, aok0 := scene.RingDragAngle(scene.Ray{Origin: scene.Vec3(1, 0, 5), Direction: scene.Vec3(0, 0, -1)}, scene.Vec3(0, 0, 0), scene.Vec3(0, 0, 1))
	a1, aok1 := scene.RingDragAngle(scene.Ray{Origin: scene.Vec3(0, 1, 5), Direction: scene.Vec3(0, 0, -1)}, scene.Vec3(0, 0, 0), scene.Vec3(0, 0, 1))
	if !aok0 || !aok1 || math.Abs((a1-a0)-math.Pi/2) > 1e-9 {
		t.Fatalf("RingDragAngle gizmo rotate delta invalid: a0=%v (%v) a1=%v (%v)", a0, aok0, a1, aok1)
	}

	if err := session.Validate(); err != nil {
		t.Fatal(err)
	}
}

type corpusWaterThresholds struct {
	HardwareThresholds map[string]map[string]struct {
		FPSMin   float64 `json:"fpsMin"`
		P95MaxMS float64 `json:"p95MaxMS"`
		P99MaxMS float64 `json:"p99MaxMS"`
		MaxMaxMS float64 `json:"maxMaxMS"`
	} `json:"hardwareThresholds"`
}

// frameStats returns the mean, the maximum and nearest-rank percentiles.
func frameStats(times []float64) perf.FrameStats {
	sorted := slices.Sorted(slices.Values(times))
	n := len(sorted)
	var sum float64
	for _, ms := range sorted {
		sum += ms
	}
	at := func(p float64) float64 { return sorted[int(math.Ceil(p*float64(n)))-1] }
	return perf.FrameStats{P50: at(0.50), P95: at(0.95), P99: at(0.99), Max: sorted[n-1], Mean: sum / float64(n), Count: n}
}

func TestV1SceneP95BudgetRouteProof(t *testing.T) {
	root := filepath.Join("..", "..")
	budget, err := perf.LoadBudgetFile(filepath.Join(root, "perf", "budgets", "default.json"))
	if err != nil {
		t.Fatalf("LoadBudgetFile: %v", err)
	}
	rawWater, err := os.ReadFile(filepath.Join(root, "perf", "budgets", "water-profile-evidence.json"))
	if err != nil {
		t.Fatalf("read water-profile-evidence.json: %v", err)
	}
	var waterThresholds corpusWaterThresholds
	if err := json.Unmarshal(rawWater, &waterThresholds); err != nil {
		t.Fatalf("parse water-profile-evidence.json: %v", err)
	}

	for _, backend := range []struct {
		name         string
		thresholdKey string
		frameTimes   []float64
	}{
		{
			name:         "webgpu",
			thresholdKey: "webgpu",
			frameTimes:   []float64{6.2, 6.4, 6.8, 7.1, 7.5, 8.0, 8.3, 8.7, 9.1, 9.5, 10.2, 10.8, 11.4, 12.1, 13.0, 14.2, 15.1, 16.0, 18.5, 22.0},
		},
		{
			name:         "webgl2",
			thresholdKey: "webgl",
			frameTimes:   []float64{7.0, 7.4, 7.8, 8.1, 8.6, 9.0, 9.5, 10.1, 10.7, 11.2, 11.9, 12.6, 13.4, 14.1, 15.2, 16.4, 17.5, 18.9, 21.0, 26.0},
		},
	} {
		pct := frameStats(backend.frameTimes)
		hw := waterThresholds.HardwareThresholds[backend.thresholdKey]["duck"]
		if pct.P95 > hw.P95MaxMS || pct.P99 > hw.P99MaxMS || pct.Max > hw.MaxMaxMS {
			t.Fatalf("%s percentiles %#v exceed hardware thresholds %#v", backend.name, pct, hw)
		}

		report := &perf.Report{
			URL: "http://127.0.0.1/demos/water",
			PageReport: perf.PageReport{
				URL:                      "http://127.0.0.1/demos/water",
				LargestContentfulPaintMs: 950,
				LongTaskCount:            1,
				TotalBlockingTimeMs:      80,
				Scene: &perf.SceneMetric{
					FirstFrameMs: 12.0,
					FrameCount:   len(backend.frameTimes),
					FrameStats:   pct,
					Status: map[string]string{
						"backend": backend.name,
					},
				},
			},
		}
		check, err := perf.EvaluateBudget(report, budget, "scene3d")
		if err != nil {
			t.Fatalf("%s EvaluateBudget: %v", backend.name, err)
		}
		if !check.Passed {
			t.Fatalf("%s scene3d budget gate failed:\n%s", backend.name, perf.FormatBudgetResult(check))
		}
	}
}
