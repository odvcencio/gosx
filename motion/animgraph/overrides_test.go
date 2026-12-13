package animgraph

import (
	"math"
	"sync"
	"testing"
)

func TestBonePoseOverridesZeroAllocAndEncodeDecode(t *testing.T) {
	g := locomotion()
	p := mustProgram(t, g)
	in := p.New("qb")
	enc := new(FrameEncoder)

	in.SetBoneOverride("spine", [4]float64{0, 0, math.Sin(0.25), math.Cos(0.25)}, 0.85)
	in.SetBonePoseOverride(BonePoseOverride{
		Bone:           "pelvis",
		Translation:    [3]float64{0, -0.18, 0.04},
		HasTranslation: true,
		Rotation:       [4]float64{math.Sin(0.15), 0, 0, math.Cos(0.15)},
		HasRotation:    true,
		WorldSpace:     true,
		Weight:         1.0,
	})
	if len(in.BonePoseOverrides()) != 2 {
		t.Fatalf("got %d overrides, want 2", len(in.BonePoseOverrides()))
	}

	// Verify SetBonePoseOverride updates in-place & Weight<=0 removes.
	in.SetBoneOverride("spine", [4]float64{0, 0, 0, 1}, 0)
	if len(in.BonePoseOverrides()) != 1 || in.BonePoseOverrides()[0].Bone != "pelvis" {
		t.Fatalf("after weight=0 remove: %+v", in.BonePoseOverrides())
	}

	in.SetBonePoseOverrides(
		BonePoseOverride{Bone: "pelvis", Translation: [3]float64{0, -0.2, 0}, HasTranslation: true, Rotation: [4]float64{0, 0, 0, 1}, HasRotation: true, Weight: 1},
		BonePoseOverride{Bone: "armr", Rotation: [4]float64{0, 0, math.Sin(0.4), math.Cos(0.4)}, HasRotation: true, Weight: 0.9},
	)
	in.ResetSprings()
	step := 0
	run := func() {
		step++
		in.SetBonePoseOverrides(
			BonePoseOverride{Bone: "pelvis", Translation: [3]float64{0, -0.2, 0}, HasTranslation: true, Rotation: [4]float64{0, 0, 0, 1}, HasRotation: true, Weight: 1},
			BonePoseOverride{Bone: "armr", Rotation: [4]float64{0, 0, math.Sin(0.4), math.Cos(0.4)}, HasRotation: true, Weight: 0.9},
		)
		in.Step(frameDT)
		if _, err := enc.Encode(in); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 64; i++ {
		run()
	}
	if allocs := testing.AllocsPerRun(100, run); allocs != 0 {
		t.Fatalf("SetBonePoseOverrides+Step+Encode allocates %.2f times per frame", allocs)
	}
	in.ClearBoneOverrides()
	if len(in.BonePoseOverrides()) != 0 {
		t.Fatal("ClearBoneOverrides did not clear")
	}
}

func TestSpringSolverResetsOnSeekZeroDtAndTeleport(t *testing.T) {
	skel, err := NewSkeleton([]BoneDef{
		{Name: "pelvis", Parent: -1, Translation: [3]float64{0, 1, 0}},
		{Name: "towelr", Parent: 0, Translation: [3]float64{-0.12, 0, -0.14}},
		{Name: "toweltipr", Parent: 1, Translation: [3]float64{0, -0.2, 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	solver, err := NewSpringSolver(skel, []SpringChain{{
		Name:         "towel-right",
		Bones:        []string{"towelr", "toweltipr"},
		Stiffness:    0.5,
		Drag:         0.35,
		GravityPower: 1.0,
		GravityDir:   [3]float64{0, -1, 0},
	}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	prog := (Graph{
		Clips:  []Clip{{Name: "Idle", Duration: 1, Loop: true}},
		Layers: []Layer{{Machine: StateMachine{States: []State{{Name: "Idle", Clip: "Idle"}}}}},
	}).MustCompile()
	in := prog.New("qb")
	in.SetRoot(Pose{X: 0, Y: 0, Z: 0, Yaw: 0})
	pose := EvalWorldPose(skel, in, nil)
	solver.Step(pose, 1.0/60.0)

	// Simulate paused replay seek (dt=0, player moved 12 yards downfield!).
	in.SetRoot(Pose{X: 12, Y: 0, Z: 0, Yaw: 0})
	_ = EvalWorldPoseInto(pose, skel, in, nil)
	solver.Step(pose, 0)

	// Solved tail direction must stay vertical (toweltipr directly below towelr),
	// NOT rotated horizontally toward old x=0 position!
	pRoot, _ := pose.BoneWorldPosition("towelr")
	pTip, _ := pose.BoneWorldPosition("toweltipr")
	dx := pTip[0] - pRoot[0]
	dy := pTip[1] - pRoot[1]
	dz := pTip[2] - pRoot[2]
	dist := math.Sqrt(dx*dx + dy*dy + dz*dz)
	if dist < 0.15 || (-dy/dist) < 0.95 {
		t.Fatalf("after paused replay seek, spring bone rotated away from vertical (dir=[%.3f, %.3f, %.3f])", dx/dist, dy/dist, dz/dist)
	}
}

func TestBonePoseOverridesGetterReturnsCopyAndConcurrentEncode(t *testing.T) {
	prog := mustProgram(t, locomotion())
	in := prog.New("hero")
	in.Step(frameDT)
	in.SetBoneOverride("pelvis", [4]float64{0, 0, 0, 1}, 0.75)

	got := in.BonePoseOverrides()
	if len(got) != 1 {
		t.Fatalf("got %d overrides, want 1", len(got))
	}
	got[0].Weight = 0.125
	got[0].Bone = "mutated"
	again := in.BonePoseOverrides()
	if len(again) != 1 || again[0].Bone != "pelvis" || again[0].Weight != 0.75 {
		t.Fatalf("getter result aliases instance state: %+v", again)
	}

	var wg sync.WaitGroup
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			enc := new(FrameEncoder)
			for i := 0; i < 100; i++ {
				if _, err := enc.Encode(in); err != nil {
					t.Errorf("Encode: %v", err)
					return
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			in.SetBoneOverride("pelvis", [4]float64{0, 0, 0, 1}, 0.5)
			in.SetBonePoseOverrides(BonePoseOverride{Bone: "spine", Rotation: [4]float64{0, 0, 0, 1}, HasRotation: true, Weight: 0.5})
			_ = in.BonePoseOverrides()
			in.ResetSprings()
			in.ClearBoneOverrides()
		}
	}()
	wg.Wait()
}
