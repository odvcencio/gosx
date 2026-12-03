package animgraph_test

import (
	"math"
	"sync"
	"testing"

	"m31labs.dev/gosx/motion/animgraph"
)

func TestQuaternionNormalizationCrossfadeAndBlendTrees(t *testing.T) {
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1, 0}},
		{Name: "spine", Parent: 0, Translation: [3]float64{0, 0.4, 0}},
		{Name: "head", Parent: 1, Translation: [3]float64{0, 0.3, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}

	// Intentionally supply non-unit and negated-hemisphere rotation keyframes.
	clips := []animgraph.SkeletonClip{
		{
			Name:     "Idle",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "spine",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 3.0, 0, 1.5, 0, 1.5},
				},
			},
		},
		{
			Name:     "Run",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "spine",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					// Opposing hemisphere (-q) and scaled norm (!= 1).
					Values: []float64{0, -2.0, 0, -2.0, -1.2, 0.5, 0.3, -2.1},
				},
				{
					Bone:          "head",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 0.25, 0.4, 0.2, 0.1, 0.8},
				},
			},
		},
		{
			Name:     "AddTilt",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "head",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 2.0, 0.6, 0, 0, 1.8},
				},
			},
		},
	}

	prog := (animgraph.Graph{
		Params: []animgraph.Param{
			{Name: "speed", Kind: animgraph.Float, Default: 0},
			{Name: "move", Kind: animgraph.Bool, Default: 0},
		},
		Clips: []animgraph.Clip{
			{Name: "Idle", Duration: 1.0, Loop: true},
			{Name: "Run", Duration: 1.0, Loop: true},
			{Name: "AddTilt", Duration: 1.0, Loop: true},
		},
		Layers: []animgraph.Layer{
			{
				Machine: animgraph.StateMachine{
					States: []animgraph.State{
						{
							Name: "Idle",
							Clip: "Idle",
							Transitions: []animgraph.Transition{
								{To: "Move", When: []animgraph.Condition{animgraph.WhenTrue("move")}, Duration: 0.4},
							},
						},
						{
							Name: "Move",
							Blend1D: &animgraph.BlendSpace1D{
								Param: "speed",
								Points: []animgraph.BlendPoint1D{
									{Clip: "Idle", At: 0},
									{Clip: "Run", At: 1},
								},
							},
						},
					},
				},
			},
			{
				Additive: true,
				Machine: animgraph.StateMachine{
					States: []animgraph.State{{Name: "Tilt", Clip: "AddTilt"}},
				},
			},
		},
	}).MustCompile()

	in := prog.New("unit-check")
	pose := animgraph.NewWorldPose(skel)
	in.SetLayerWeight(1, 0.7)
	in.SetBool("move", true)
	in.SetFloat("speed", 0.5)

	checkUnit := func(step int) {
		t.Helper()
		if err := animgraph.EvalWorldPoseInto(pose, skel, in, clips); err != nil {
			t.Fatalf("step %d: EvalWorldPoseInto: %v", step, err)
		}
		for _, bone := range []string{"hips", "spine", "head"} {
			q, ok := pose.BoneWorldRotation(bone)
			if !ok {
				t.Fatalf("missing bone %q", bone)
			}
			norm := math.Sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3])
			if math.IsNaN(norm) || math.Abs(norm-1) > 1e-6 {
				t.Fatalf("step %d bone %s rotation not normalized: norm=%.8f q=%v", step, bone, norm, q)
			}
		}
	}

	for step := 0; step < 30; step++ {
		in.Step(1.0 / 30.0)
		in.SetFloat("speed", math.Mod(float64(step)*0.13, 1.0))
		checkUnit(step)
	}

	allocs := testing.AllocsPerRun(50, func() {
		if err := animgraph.EvalWorldPoseInto(pose, skel, in, clips); err != nil {
			t.Fatal(err)
		}
	})
	if allocs != 0 {
		t.Fatalf("EvalWorldPoseInto allocated %.2f times", allocs)
	}
}

func TestConcurrentInstanceEvaluationAndEncodingRaceFree(t *testing.T) {
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1, 0}},
		{Name: "spine", Parent: 0, Translation: [3]float64{0, 0.4, 0}},
		{Name: "head", Parent: 1, Translation: [3]float64{0, 0.3, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	clips := []animgraph.SkeletonClip{
		{
			Name:     "Idle",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "spine",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 1, 0, 0.2, 0, 0.98},
				},
			},
		},
		{
			Name:     "Wave",
			Duration: 0.5,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "head",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 0.5},
					Values:        []float64{0, 0, 0, 1, 0.2, 0, 0, 0.98},
				},
			},
		},
	}

	prog := (animgraph.Graph{
		Params: []animgraph.Param{{Name: "speed", Kind: animgraph.Float, Default: 0.5}},
		Clips: []animgraph.Clip{
			{Name: "Idle", Duration: 1.0, Loop: true},
			{Name: "Wave", Duration: 0.5, Loop: false},
		},
		LookAt: []animgraph.LookAt{{Name: "head", Bones: []string{"spine", "head"}}},
		Layers: []animgraph.Layer{{
			Machine: animgraph.StateMachine{
				States: []animgraph.State{{Name: "Idle", Clip: "Idle"}},
			},
		}},
	}).MustCompile()

	a := prog.New("actor-a")
	b := prog.New("actor-b")
	a.SetRoot(animgraph.Pose{X: 1, Y: 0, Z: 2, Yaw: 0.3})
	b.SetRoot(animgraph.Pose{X: -1, Y: 0, Z: 0, Yaw: -0.5})

	// Warm FrameEncoder and verify zero steady-state allocations with locking.
	var encWarm animgraph.FrameEncoder
	if _, err := encWarm.Encode(a, b); err != nil {
		t.Fatalf("warm Encode: %v", err)
	}
	encAllocs := testing.AllocsPerRun(100, func() {
		if _, err := encWarm.Encode(a, b); err != nil {
			t.Fatal(err)
		}
	})
	if encAllocs != 0 {
		t.Fatalf("FrameEncoder.Encode allocated %.2f times", encAllocs)
	}

	const iters = 80
	var wg sync.WaitGroup
	wg.Add(5)

	go func() {
		defer wg.Done()
		for i := 0; i < iters; i++ {
			a.SetFloat("speed", float64(i%10)*0.1)
			a.SetLookAt(0, [3]float64{float64(i) * 0.05, 1.5, 2.0}, 0.8)
			if i%10 == 0 {
				a.PlayAction("Wave", animgraph.ActionOptions{Layer: 0, BlendIn: 0.05, BlendOut: 0.05})
			}
			a.Step(1.0 / 60.0)
			b.Step(1.0 / 60.0)
		}
	}()

	go func() {
		defer wg.Done()
		pose := animgraph.NewWorldPose(skel)
		for i := 0; i < iters; i++ {
			if err := animgraph.EvalWorldPoseInto(pose, skel, a, clips); err != nil {
				t.Errorf("EvalWorldPoseInto: %v", err)
				return
			}
			_ = a.Float("speed")
			_ = a.State(0)
			_, _ = a.Root()
		}
	}()

	go func() {
		defer wg.Done()
		var enc animgraph.FrameEncoder
		for i := 0; i < iters; i++ {
			if _, err := enc.Encode(a, b); err != nil {
				t.Errorf("Encode(a,b): %v", err)
				return
			}
		}
	}()

	go func() {
		defer wg.Done()
		var enc animgraph.FrameEncoder
		for i := 0; i < iters; i++ {
			// Reverse argument order concurrently with Encode(a, b).
			if _, err := enc.Encode(b, a); err != nil {
				t.Errorf("Encode(b,a): %v", err)
				return
			}
		}
	}()

	go func() {
		defer wg.Done()
		sched := &animgraph.LODScheduler{}
		cam := animgraph.LODCamera{Position: [3]float64{0, 1.6, 5}, ViewportHeight: 1080}
		targets := []animgraph.LODTarget{
			{Inst: a, Position: [3]float64{1, 0, 2}, Height: 1.8},
			{Inst: b, Position: [3]float64{-1, 0, 0}, Height: 1.8},
		}
		for i := 0; i < iters; i++ {
			_ = sched.Update(1.0/60.0, cam, targets)
			_ = a.Snapshot()
			_, _ = a.LOD()
		}
	}()

	wg.Wait()
}

func TestInstanceDefensiveCopiesAndEvalUnlock(t *testing.T) {
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "root", Parent: -1, Translation: [3]float64{0, 0, 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	clips := []animgraph.SkeletonClip{
		{
			Name:     "Idle",
			Duration: 1.0,
			Channels: []animgraph.BoneChannel{
				{
					Bone:          "root",
					Property:      animgraph.TrackRotation,
					Interpolation: "LINEAR",
					Times:         []float64{0, 1},
					Values:        []float64{0, 0, 0, 1, 0, 0, 0, 1},
				},
			},
		},
	}
	prog := (animgraph.Graph{
		Clips: []animgraph.Clip{{
			Name: "Idle", Duration: 1.0, Loop: true,
			Events: []animgraph.Event{{Name: "step", Time: 0.25}},
		}},
		Layers: []animgraph.Layer{{
			Machine: animgraph.StateMachine{
				States: []animgraph.State{{Name: "Idle", Clip: "Idle"}},
			},
		}},
	}).MustCompile()

	inst := prog.New("defensive-copy")
	inst.Step(0.3)

	// Events() returns a defensive copy: mutating it must not alter internal state.
	evs := inst.Events()
	if len(evs) != 1 || evs[0].Name != "step" {
		t.Fatalf("Events = %+v, want 1 'step' event", evs)
	}
	evs[0].Name = "corrupted"
	evs2 := inst.Events()
	if len(evs2) != 1 || evs2[0].Name != "step" {
		t.Fatalf("Events mutated internal buffer: got %+v", evs2)
	}

	// Samples() returns a defensive copy: mutating it must not alter internal state.
	samps := inst.Samples(0)
	if len(samps) != 1 {
		t.Fatalf("Samples(0) len = %d, want 1", len(samps))
	}
	origWeight := samps[0].Weight
	samps[0].Weight = 999
	samps2 := inst.Samples(0)
	if len(samps2) != 1 || samps2[0].Weight != origWeight {
		t.Fatalf("Samples mutated internal slice: got %v, want %v", samps2[0].Weight, origWeight)
	}

	// Feedback() returns a snapshot copy without aliasing internal struct.
	fb := inst.Feedback()
	fb.Valid = true
	if inst.Feedback().Valid {
		t.Fatal("Feedback() returned aliased pointer to internal struct")
	}

	// Concurrent Step / Events / Samples / Feedback / EvalWorldPoseInto must stay race-free.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 60; i++ {
			inst.Step(1.0 / 60.0)
		}
	}()
	go func() {
		defer wg.Done()
		pose := animgraph.NewWorldPose(skel)
		for i := 0; i < 60; i++ {
			_ = animgraph.EvalWorldPoseInto(pose, skel, inst, clips)
			_ = inst.Events()
			_ = inst.Samples(0)
			_ = inst.Feedback()
		}
	}()
	wg.Wait()
}
