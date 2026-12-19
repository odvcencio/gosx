package animgraph_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/motion/animgraph"
)

func TestEvalWorldPoseAndBoneWorldMatrix(t *testing.T) {
	// Deliberately list child ("hand", "forearm") BEFORE parent ("upperArm") to
	// verify topological evaluation works regardless of declaration order.
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "hand", Parent: 1, Translation: [3]float64{0.25, 0, 0}},
		{Name: "forearm", Parent: 2, Translation: [3]float64{0.3, 0, 0}},
		{Name: "upperArm", Parent: 3, Translation: [3]float64{0.2, 0.4, 0}},
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1.0, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}

	s45 := math.Sin(math.Pi / 4)
	c45 := math.Cos(math.Pi / 4)
	clips := []animgraph.SkeletonClip{
		{
			Name:     "Armature|Raise",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				// Rotate upperArm 90 degrees around +Z at t=1 (pointing straight +Y).
				{
					Bone:          "upperArm",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 1, 0, 0, s45, c45},
				},
				// Non-root translation on forearm (ignored when KeepProportions is true).
				{
					Bone:          "forearm",
					Property:      animgraph.TrackTranslation,
					Interpolation: "STEP",
					Times:         []float64{0},
					Values:        []float64{0.9, 0, 0},
				},
			},
		},
	}

	prog := (animgraph.Graph{
		Clips: []animgraph.Clip{{Name: "Raise", Duration: 1.0}},
		Rig: animgraph.Rig{
			KeepProportions: true,
			BoneScale:       map[string]float64{"forearm": 2.0},
		},
		Layers: []animgraph.Layer{{
			Machine: animgraph.StateMachine{
				States: []animgraph.State{{Name: "Raise", Clip: "Raise"}},
			},
		}},
	}).MustCompile()

	in := prog.New("hero")
	in.SetRoot(animgraph.Pose{X: 3, Y: 0, Z: -1, Yaw: math.Pi / 2})
	in.Step(1.0)

	pose := animgraph.EvalWorldPose(skel, in, clips)
	mat, ok := animgraph.BoneWorldMatrix(pose, "hand")
	if !ok {
		t.Fatal("BoneWorldMatrix(hand) returned false")
	}
	// Root yaw = +pi/2 turns model +X -> -Z, model +Y -> +Y:
	// upperArm at model (0.2, 1.4, 0) -> world (3, 1.4, -1.2).
	// upperArm rotated +90° around Z lifts +X along +Y; forearm has BoneScale 2.0:
	// hand local offset (0.25*2 = 0.5) + forearm offset (0.3) = 0.8 along +Y!
	// So hand world = (3, 1.4 + 0.8, -1.2) = (3, 2.2, -1.2).
	want := [3]float64{3.0, 2.2, -1.2}
	for i, w := range want {
		if math.Abs(mat[12+i]-w) > 1e-6 {
			t.Fatalf("hand world[%d] = %v, want %v (full pos=%v)", i, mat[12+i], w, mat[12:15])
		}
	}

	// Reuse EvalWorldPoseInto with zero steady-state allocations.
	allocs := testing.AllocsPerRun(100, func() {
		if err := animgraph.EvalWorldPoseInto(pose, skel, in, clips); err != nil {
			t.Fatal(err)
		}
	})
	if allocs != 0 {
		t.Fatalf("EvalWorldPoseInto allocated %.2f times", allocs)
	}
}

func TestFKStepRotationKeysNormalizeAtKeys(t *testing.T) {
	const scale = 1.0001
	s45 := math.Sqrt(0.5) * scale
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "root", Parent: -1, Translation: [3]float64{1, 2, 3}},
		{Name: "tip", Parent: 0, Translation: [3]float64{1, 0, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	prog := (animgraph.Graph{
		Clips: []animgraph.Clip{{Name: "turn", Duration: 1}},
		Layers: []animgraph.Layer{{Machine: animgraph.StateMachine{States: []animgraph.State{
			{Name: "turn", Clip: "turn", Loop: animgraph.LoopOff},
		}}}},
	}).MustCompile()
	in := prog.New("step-rotation")
	clips := []animgraph.SkeletonClip{{
		Name:     "turn",
		Duration: 1,
		Channels: []animgraph.BoneChannel{{
			Bone:          "root",
			Property:      animgraph.TrackRotation,
			Interpolation: "STEP",
			Times:         []float64{0, 0.5, 1},
			Values:        []float64{0, 0, 0, scale, 0, 0, s45, s45, 0, 0, scale, 0},
		}},
	}}

	// Each key is deliberately slightly non-unit. Check the evaluated child
	// world transform at the first key, the exact STEP boundary, and the last
	// key, exercising normalization through the public graph and FK APIs.
	cases := []struct {
		step float64
		want [16]float64
	}{
		{0, [16]float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 2, 3, 1}},
		{0.5, [16]float64{0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 3, 3, 1}},
		{0.5, [16]float64{-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 2, 3, 1}},
	}
	for key, tc := range cases {
		if tc.step > 0 {
			in.Step(tc.step)
		}
		mat, ok := animgraph.BoneWorldMatrix(animgraph.EvalWorldPose(skel, in, clips), "tip")
		if !ok {
			t.Fatal("BoneWorldMatrix(tip) returned false")
		}
		for i, want := range tc.want {
			if math.Abs(mat[i]-want) > 1e-12 {
				t.Fatalf("key %d world matrix[%d] = %.16g, want %.16g", key, i, mat[i], want)
			}
		}
	}
}

func TestSkeletonValidationRejectsCycles(t *testing.T) {
	if _, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "a", Parent: 1},
		{Name: "b", Parent: 0},
	}); err == nil {
		t.Fatal("expected cycle error")
	}
}
