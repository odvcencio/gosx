//go:build e2e

package e2e

import (
	"bytes"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// resolveBoneMLL defaults to the Eos NeDO v4 32-wide Q8 checkpoint
// (eos-nedo-v4-32-q8.mll) shipped in
// examples/gosx-docs/public/models (served via the /models/ route by
// openDeformablePage). When GOSX_DEFORMABLE_MLL_DIR is set explicitly,
// the shared resolveDeformableMLL path is retained unchanged.
func resolveBoneMLL(t *testing.T) (dir, url, arch string) {
	t.Helper()
	if strings.TrimSpace(os.Getenv("GOSX_DEFORMABLE_MLL_DIR")) != "" {
		return resolveDeformableMLL(t)
	}
	dir = filepath.Join("..", "examples", "gosx-docs", "public", "models")
	filename := "eos-nedo-v4-32-q8.mll"
	if _, err := os.Stat(filepath.Join(dir, filename)); err != nil {
		t.Fatalf("bone-pin deformable optimizer model: %v", err)
	}
	return dir, "/models/" + filename, "nedo_v4"
}

// TestDeformableBonePinsOnTheGPU checks that a deformable vertex pinned to
// joint 120 follows that joint, while an identical statically pinned twin
// stays put. Joint 120 loops between +2 Y plateaus and 0, and the model
// has a -0.5 Y actor translation, so the bone marker should sit alternately
// 1.5 units above and 0.5 units below the static one in the same live page.
// Requiring both states catches stale first-frame pin uploads that freeze
// the marker at its initial pose.
func TestDeformableBonePinsOnTheGPU(t *testing.T) {
	mllDir, mllURL, modelArch := resolveBoneMLL(t)
	t.Logf("bone pins using deformable optimizer weights: %s (arch %s, dir %s)", mllURL, modelArch, mllDir)

	// Continuously looping lift on joint 120: long plateaus at +2 and at 0.
	glb := skinnedRigGLBWithLift(t, 120, []float32{0, 0.65, 1, 1.65, 2}, []float32{2, 2, 0, 0, 2})

	no, yes := false, true
	const modelY = -0.5

	quad := func(cx float64) scene.BufferGeometry {
		return scene.BufferGeometry{
			Positions: []float64{
				cx - 0.3, 0.7, 0.2,
				cx + 0.3, 0.7, 0.2,
				cx + 0.3, 1.3, 0.2,
				cx - 0.3, 1.3, 0.2,
			},
			Normals: []float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1},
			UVs:     []float64{0, 0, 1, 0, 1, 1, 0, 1},
			Indices: []int{0, 1, 2, 0, 2, 3},
		}
	}
	red := scene.StandardMaterial{Color: "#ff1010", Roughness: 0.85, Emissive: 0.25}
	solver := scene.DeformableSolverConfig{
		CollisionMode:  scene.DeformableCollisionDAT,
		Substeps:       2,
		Iterations:     10,
		ContactRadius:  0.018,
		QueryRadius:    0.055,
		DATRelaxation:  0.84,
		OptimizerModel: mllURL,
	}
	deformMat := scene.DeformableMaterial{Density: 180, Mu: 1600, Lambda: 950, BendingStiffness: 0.09, Friction: 0.45, Damping: 0.35}

	// Bind points are in the model's local (bind-pose) frame; the actor
	// translation is applied by the scene, so it is not subtracted here.
	bind := func(cx, y float64) [3]float64 { return [3]float64{cx, y, 0.2} }
	bonePins := []scene.DeformableBonePin{
		{Vertex: 0, Joint: 120, Bind: bind(0.5, 0.7)},
		{Vertex: 1, Joint: 120, Bind: bind(1.1, 0.7)},
		{Vertex: 2, Joint: 120, Bind: bind(1.1, 1.3)},
		{Vertex: 3, Joint: 120, Bind: bind(0.5, 1.3)},
	}

	props := scene.Props{
		Width:               960,
		Height:              540,
		Background:          "#020306",
		Controls:            "none",
		AutoRotate:          &no,
		Responsive:          &no,
		DragToRotate:        &no,
		AdaptiveQuality:     &no,
		PreferWebGPU:        &yes,
		MaxDevicePixelRatio: 1,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 1, 7),
			FOV:      44,
			Near:     0.1,
			Far:      100,
		},
		Environment: scene.Environment{
			AmbientColor:     "#cad8f0",
			AmbientIntensity: 0.25,
			Wind:             &scene.Wind{Direction: 75, Speed: 0},
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:        "key",
				Color:     "#fff4e0",
				Intensity: 2.5,
				Direction: scene.Vec3(0, -0.4, -1),
			},
			scene.HemisphereLight{
				ID:          "hemi-fill",
				SkyColor:    "#d9e6ff",
				GroundColor: "#302a24",
				Intensity:   0.7,
			},
			scene.Model{
				ID:        "rig",
				Src:       "/rig.glb",
				Animation: "lift",
				Loop:      &yes,
				Position:  scene.Vector3{Y: modelY},
			},
			scene.Mesh{
				ID:            "static-marker",
				Geometry:      quad(-0.8),
				CastShadow:    false,
				ReceiveShadow: false,
				Material:      red,
			},
			scene.Mesh{
				ID:            "bone-marker",
				Geometry:      quad(0.8),
				CastShadow:    false,
				ReceiveShadow: false,
				Material:      red,
			},
		),
		Deformables: []scene.Deformable{
			{
				ID:             "static-cloth",
				TargetObjectID: "static-marker",
				Kind:           scene.DeformableCloth,
				PinnedVertices: []int{0, 1, 2, 3},
				Solver:         solver,
				Material:       deformMat,
			},
			{
				ID:             "bone-cloth",
				TargetObjectID: "bone-marker",
				Kind:           scene.DeformableCloth,
				SkinnedBodyID:  "rig",
				BonePins:       bonePins,
				Solver:         solver,
				Material:       deformMat,
			},
		},
	}

	browser := openDeformablePage(t, props, mllDir, map[string][]byte{"/rig.glb": glb}, 2, 10)

	// Net +1.5 Y at 7-0.2 distance, 44-degree FOV; tolerate +-8px at 540p.
	const (
		fovDeg       = 44.0
		cameraDist   = 7.0 - 0.2
		highNet      = 1.5
		lowNet       = -0.5
		tolAt540     = 8.0
		stripeAt540  = 145.0
		minRedPixels = 800
	)
	// expectedSep projects a net Y offset (bone minus static) to pixels;
	// used for both the high (+1.5) and low (-0.5) states.
	expectedSep := func(net, h float64) float64 {
		return h * net / (2 * cameraDist * math.Tan(fovDeg*math.Pi/360))
	}
	measure := func(raw []byte) (staticN, boneN int, staticY, boneY, sep, tol, expHigh, expLow float64, high, low bool) {
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			return
		}
		b := img.Bounds()
		h := float64(b.Dy())
		tol = tolAt540 * h / 540
		expHigh = expectedSep(highNet, h)
		expLow = expectedSep(lowNet, h)
		// Central stripe only; rig quads at |x| >= 2 stay outside it.
		stripe := stripeAt540 * h / 540
		centerX := float64(b.Min.X) + float64(b.Dx())/2
		var staticSum, boneSum float64
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				if math.Abs(float64(x)-centerX) > stripe {
					continue
				}
				r32, g32, b32, _ := img.At(x, y).RGBA()
				r, g, bl := int(r32>>8), int(g32>>8), int(b32>>8)
				if r < 120 || r < g+70 || r < bl+70 {
					continue
				}
				if float64(x) < centerX {
					staticN++
					staticSum += float64(y)
				} else {
					boneN++
					boneSum += float64(y)
				}
			}
		}
		if staticN == 0 || boneN == 0 {
			return
		}
		staticY = staticSum / float64(staticN)
		boneY = boneSum / float64(boneN)
		sep = staticY - boneY
		if staticN < minRedPixels || boneN < minRedPixels {
			return
		}
		high = math.Abs(sep-expHigh) <= tol
		low = math.Abs(sep-expLow) <= tol
		return
	}

	// Joint 120 loops between +2 and 0 plateaus; poll the same live page
	// (no reload) until both states are seen. Accept only samples meeting
	// the stats criteria, and require the second state to arrive with
	// further step/draw progress and an unchanged SystemsCreated count
	// (no rebuild between states), so a frozen pose or stale first-frame
	// pin upload cannot pass.
	deadline := time.Now().Add(12 * time.Second)
	var lastRaw []byte
	var staticN, boneN int
	var staticY, boneY, sep, tol, expHigh, expLow, highSep, lowSep float64
	var highSeen, lowSeen bool
	var firstSteps, firstDraws, firstSystemsCreated, highSteps, lowSteps int
	for time.Now().Before(deadline) {
		raw := browser.screenshotElement(t, "#s canvas")
		if len(raw) > 0 {
			lastRaw = raw
		}
		var high, low bool
		staticN, boneN, staticY, boneY, sep, tol, expHigh, expLow, high, low = measure(raw)
		if high || low {
			stats := readDeformableStats(t, browser)
			ready := stats.ActiveCount == 2 && stats.SystemsCreated == 2 && stats.Steps >= 10 && stats.Draws >= 10 && stats.WeightsLoaded >= 1 && stats.WeightsFailed == 0 && stats.LastModelArch == modelArch
			// No rebuild between samples is measured by SystemsCreated
			// staying fixed, not by WeightsLoaded equality: a second
			// asynchronous weight load can complete late without
			// rebuilding a system.
			progressed := firstSystemsCreated != 0 && stats.SystemsCreated == firstSystemsCreated && stats.Steps > firstSteps && stats.Draws > firstDraws
			if ready && (!highSeen && !lowSeen || progressed) {
				if !highSeen && !lowSeen {
					firstSteps, firstDraws, firstSystemsCreated = stats.Steps, stats.Draws, stats.SystemsCreated
				}
				if high && !highSeen {
					highSeen, highSep, highSteps = true, sep, stats.Steps
					decodeAndSavePNG(t, raw, "bonepins-lifted.png")
				} else if low && !lowSeen {
					lowSeen, lowSep, lowSteps = true, sep, stats.Steps
					decodeAndSavePNG(t, raw, "bonepins-lowered.png")
				}
			}
			if highSeen && lowSeen {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("bone pins: highSeen=%v separationPx=%.1f want %.1f±%.1f steps=%d lowSeen=%v separationPx=%.1f want %.1f±%.1f steps=%d staticRed=%d boneRed=%d staticCenterY=%.1f boneCenterY=%.1f", highSeen, highSep, expHigh, tol, highSteps, lowSeen, lowSep, expLow, tol, lowSteps, staticN, boneN, staticY, boneY)
	if !highSeen || !lowSeen {
		if len(lastRaw) > 0 {
			decodeAndSavePNG(t, lastRaw, "bonepins-failure.png")
		}
		stDiag := readDeformableStats(t, browser)
		t.Logf("deformable bone-pin stats on failure: %+v", stDiag)
		t.Fatalf("bone-pinned marker did not show both looped states in the same live page within 12s (frozen pose, stale first-frame pin upload, or no step progress between states): highSeen=%v highSepPx=%.1f want %.1f±%.1f highSteps=%d lowSeen=%v lowSepPx=%.1f want %.1f±%.1f lowSteps=%d firstSteps=%d staticRed=%d boneRed=%d staticCenterY=%.1f boneCenterY=%.1f deformableStats=%+v\nconsole=%s", highSeen, highSep, expHigh, tol, highSteps, lowSeen, lowSep, expLow, tol, lowSteps, firstSteps, staticN, boneN, staticY, boneY, stDiag, browser.Console())
	}

	st := readDeformableStats(t, browser)
	t.Logf("deformable bone-pin stats: %+v", st)
	if st.ActiveCount != 2 || st.SystemsCreated != 2 || st.Steps < 10 || st.Draws < 10 {
		t.Fatalf("expected 2 created and active deformables with steps/draws progressing, got %+v", st)
	}
	if st.WeightsLoaded < 1 || st.WeightsFailed != 0 || st.LastModelArch != modelArch {
		t.Fatalf("expected successful model load with architecture %q, got %+v", modelArch, st)
	}
	assertNoDeformableGPUErrors(t, browser)
}

// Pin-cycle staging.
