package animgraph_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/internal/humanoidtest"
	"m31labs.dev/gosx/motion/animgraph"
	"m31labs.dev/gosx/motion/animgraph/gltfclip"
)

func TestRootMotionDeltaLoopWrapAndClamp(t *testing.T) {
	prog := (animgraph.Graph{
		Params: []animgraph.Param{
			{Name: "looping", Kind: animgraph.Bool, Default: 1},
		},
		Clips: []animgraph.Clip{
			{
				Name:     "WalkLoop",
				Duration: 1.0,
				Loop:     true,
				RootMotion: []animgraph.RootMotionKey{
					{T: 0.0, X: 0, Y: 0, Z: 0, Yaw: 0},
					{T: 0.5, X: 0.5, Y: 0.2, Z: 2.0, Yaw: 0.5},
					{T: 1.0, X: 1.0, Y: 0.0, Z: 4.0, Yaw: 1.0},
				},
			},
			{
				Name:     "LungeOnce",
				Duration: 1.0,
				Loop:     false,
				RootMotion: []animgraph.RootMotionKey{
					{T: 0.0, X: 0, Y: 0, Z: 0, Yaw: 0},
					{T: 1.0, X: 0, Y: 0, Z: 3.0, Yaw: 0},
				},
			},
		},
		Layers: []animgraph.Layer{{
			Machine: animgraph.StateMachine{
				States: []animgraph.State{
					{
						Name: "Walk",
						Clip: "WalkLoop",
						Transitions: []animgraph.Transition{
							{To: "Lunge", When: []animgraph.Condition{animgraph.WhenFalse("looping")}},
						},
					},
					{Name: "Lunge", Clip: "LungeOnce"},
				},
			},
		}},
	}).MustCompile()

	in := prog.New("runner")
	var totX, totY, totZ, totYaw float64
	// Step 10 times of 0.25s = 2.5 full loops of WalkLoop!
	// Even across the exact 1.0 and 2.0 loop boundaries, deltas must never go negative.
	for i := 0; i < 10; i++ {
		in.Step(0.25)
		dx, dy, dz, dyaw := in.RootMotionDelta()
		if dz <= 0 || dx <= 0 || dyaw <= 0 {
			t.Fatalf("step %d unexpected delta: dx=%v dy=%v dz=%v dyaw=%v", i, dx, dy, dz, dyaw)
		}
		totX += float64(dx)
		totY += float64(dy)
		totZ += float64(dz)
		totYaw += float64(dyaw)
	}
	if math.Abs(totX-2.5) > 1e-5 || math.Abs(totY-0.2) > 1e-5 || math.Abs(totZ-10.0) > 1e-5 || math.Abs(totYaw-2.5) > 1e-5 {
		t.Fatalf("2.5 loops total = (%v, %v, %v, %v), want (2.5, 0.2, 10, 2.5)", totX, totY, totZ, totYaw)
	}

	// Single huge dt spanning > 1 loop (1.35s) wraps cleanly.
	in.Reset()
	in.Step(1.35)
	dx, _, dz, dyaw := in.RootMotionDelta()
	if math.Abs(float64(dx)-1.35) > 1e-5 || math.Abs(float64(dz)-5.4) > 1e-5 || math.Abs(float64(dyaw)-1.35) > 1e-5 {
		t.Fatalf("multi-loop jump delta = (%v, %v, %v), want (1.35, 5.4, 1.35)", dx, dz, dyaw)
	}

	// Non-looping clip stops producing delta after reaching duration.
	in.Reset()
	in.SetBool("looping", false)
	in.Step(0) // trigger instant transition to Lunge
	in.Step(0.6)
	_, _, dz, _ = in.RootMotionDelta()
	if math.Abs(float64(dz)-1.8) > 1e-5 {
		t.Fatalf("non-loop step 1 dz = %v, want 1.8", dz)
	}
	in.Step(0.8)
	_, _, dz, _ = in.RootMotionDelta()
	if math.Abs(float64(dz)-1.2) > 1e-5 {
		t.Fatalf("non-loop step 2 (clamped) dz = %v, want 1.2", dz)
	}
	in.Step(0.5)
	dx, dy, dz, dyaw := in.RootMotionDelta()
	if dx != 0 || dy != 0 || dz != 0 || dyaw != 0 {
		t.Fatalf("post-end non-loop delta = (%v, %v, %v, %v), want zero", dx, dy, dz, dyaw)
	}
}

func TestRootMotionBlendAndGLTFClipExtraction(t *testing.T) {
	data, err := humanoidtest.Build(humanoidtest.Options{Scheme: humanoidtest.Mixamo, ArmatureScale: 0.01})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := gltfclip.RootMotion(data, "PairA", "", 30)
	if err != nil {
		t.Fatalf("gltfclip.RootMotion: %v", err)
	}
	if len(keys) != 37 || math.Abs(keys[36].Z-1.6) > 1e-4 {
		t.Fatalf("unexpected GLB RootMotion keys: len=%d last=%+v", len(keys), keys[len(keys)-1])
	}

	prog := (animgraph.Graph{
		Params: []animgraph.Param{{Name: "speed", Kind: animgraph.Float, Default: 0.5}},
		Clips: []animgraph.Clip{
			{
				Name: "Slow", Duration: 1, Loop: true,
				RootMotion: []animgraph.RootMotionKey{{T: 0, Z: 0}, {T: 1, Z: 2}},
			},
			{
				Name: "Fast", Duration: 1, Loop: true,
				RootMotion: []animgraph.RootMotionKey{{T: 0, Z: 0}, {T: 1, Z: 6}},
			},
		},
		Layers: []animgraph.Layer{{
			Machine: animgraph.StateMachine{
				States: []animgraph.State{{
					Name: "Move",
					Blend1D: &animgraph.BlendSpace1D{
						Param:  "speed",
						Points: []animgraph.BlendPoint1D{{Clip: "Slow", At: 0}, {Clip: "Fast", At: 1}},
					},
				}},
			},
		}},
	}).MustCompile()
	in := prog.New("b")
	in.Step(0.5)
	// 50/50 blend of 2 m/s and 6 m/s over 0.5s = 2.0 m.
	_, _, dz, _ := in.RootMotionDelta()
	if math.Abs(float64(dz)-2.0) > 1e-5 {
		t.Fatalf("Blend1D root delta dz = %v, want 2.0", dz)
	}
}
