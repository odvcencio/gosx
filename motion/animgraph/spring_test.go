package animgraph_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/motion/animgraph"
)

func springSkeleton(t *testing.T) *animgraph.Skeleton {
	t.Helper()
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "head", Parent: -1, Translation: [3]float64{0, 1.5, 0}},
		{Name: "hair0", Parent: 0, Translation: [3]float64{0, 0.15, -0.20}},
		{Name: "hair1", Parent: 1, Translation: [3]float64{0, -0.25, 0}},
		{Name: "hair2", Parent: 2, Translation: [3]float64{0, -0.25, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	return skel
}

func TestSpringGravityStiffnessDragAndCollider(t *testing.T) {
	skel := springSkeleton(t)

	// 1. Gravity causes a horizontal/tilted chain to droop downward, while stiffness opposes gravity.
	prog := (animgraph.Graph{
		Clips:  []animgraph.Clip{{Name: "Idle", Duration: 1, Loop: true}},
		Layers: []animgraph.Layer{{Machine: animgraph.StateMachine{States: []animgraph.State{{Name: "Idle", Clip: "Idle"}}}}},
	}).MustCompile()
	in := prog.New("hero")

	// Chain pointing horizontally (+X) with zero gravity vs positive gravity.
	hSkel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "root", Parent: -1, Translation: [3]float64{0, 1, 0}},
		{Name: "tail0", Parent: 0, Translation: [3]float64{0, 0, 0}},
		{Name: "tail1", Parent: 1, Translation: [3]float64{0.3, 0, 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	poseGrav := animgraph.EvalWorldPose(hSkel, in, nil)
	solverGrav, err := animgraph.NewSpringSolver(hSkel, []animgraph.SpringChain{{
		Name:         "cape",
		Bones:        []string{"tail0", "tail1"},
		Stiffness:    1.0,
		Drag:         0.3,
		GravityPower: 3.0,
		GravityDir:   [3]float64{0, -1, 0},
	}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 30; i++ {
		_ = animgraph.EvalWorldPoseInto(poseGrav, hSkel, in, nil)
		solverGrav.Step(poseGrav, 1.0/60.0)
	}
	p0, _ := poseGrav.BoneWorldPosition("tail0")
	p1, _ := poseGrav.BoneWorldPosition("tail1")
	// Bone length 0.3 must be preserved, and tail1 must droop below tail0 (y < p0[1]).
	dist := math.Sqrt((p1[0]-p0[0])*(p1[0]-p0[0]) + (p1[1]-p0[1])*(p1[1]-p0[1]) + (p1[2]-p0[2])*(p1[2]-p0[2]))
	if math.Abs(dist-0.3) > 1e-6 {
		t.Fatalf("spring bone length drifted: %v, want 0.3", dist)
	}
	if p1[1] >= p0[1]-0.05 {
		t.Fatalf("expected gravity droop on tail1: tail0=%v tail1=%v", p0, p1)
	}

	// 2. Sphere collider attached to head pushes hair out of collision volume.
	poseCol := animgraph.EvalWorldPose(skel, in, nil)
	solverCol, err := animgraph.NewSpringSolver(skel,
		[]animgraph.SpringChain{{
			Name:         "hair",
			Bones:        []string{"hair0", "hair1", "hair2"},
			Stiffness:    0.5,
			Drag:         0.4,
			GravityPower: 4.0,
			HitRadius:    0.05,
			Colliders:    []string{"headSphere"},
		}},
		[]animgraph.SpringCollider{{
			Name:   "headSphere",
			Bone:   "head",
			Offset: [3]float64{0, -0.10, -0.10},
			Radius: 0.15,
		}},
	)
	if err != nil {
		t.Fatal(err)
	}
	// Move head backward (-Z) so hair swings forward into the collider, forcing push-out.
	for i := 0; i < 20; i++ {
		in.SetRoot(animgraph.Pose{Z: -float64(i) * 0.03})
		_ = animgraph.EvalWorldPoseInto(poseCol, skel, in, nil)
		solverCol.Step(poseCol, 1.0/60.0)
	}
	headPos, _ := poseCol.BoneWorldPosition("head")
	hair1Pos, _ := poseCol.BoneWorldPosition("hair1")
	colCenter := [3]float64{headPos[0], headPos[1] - 0.10, headPos[2] - 0.10}
	dCol := math.Sqrt((hair1Pos[0]-colCenter[0])*(hair1Pos[0]-colCenter[0]) + (hair1Pos[1]-colCenter[1])*(hair1Pos[1]-colCenter[1]) + (hair1Pos[2]-colCenter[2])*(hair1Pos[2]-colCenter[2]))
	if dCol < 0.20-1e-3 {
		t.Fatalf("hair1 penetrated sphere collider: dist=%v < minRadius=0.20", dCol)
	}

	// 3. Determinism: identical bit-exact results on replay.
	runOnce := func() [16]float64 {
		in2 := prog.New("hero")
		pose := animgraph.EvalWorldPose(skel, in2, nil)
		sv, _ := animgraph.NewSpringSolver(skel,
			[]animgraph.SpringChain{{
				Name: "hair", Bones: []string{"hair0", "hair1", "hair2"},
				Stiffness: 1.2, Drag: 0.35, GravityPower: 2.0, HitRadius: 0.04, Colliders: []string{"c"},
			}},
			[]animgraph.SpringCollider{{Name: "c", Bone: "head", Offset: [3]float64{0, 0, 0}, Radius: 0.15}},
		)
		for step := 0; step < 25; step++ {
			in2.SetRoot(animgraph.Pose{X: float64(step) * 0.02, Yaw: float64(step) * 0.05})
			_ = animgraph.EvalWorldPoseInto(pose, skel, in2, nil)
			sv.Step(pose, 1.0/60.0)
		}
		m, _ := pose.BoneWorldMatrix("hair2")
		return m
	}
	a, b := runOnce(), runOnce()
	for i := range a {
		if math.Float64bits(a[i]) != math.Float64bits(b[i]) {
			t.Fatalf("non-deterministic spring matrix[%d]: %v vs %v", i, a[i], b[i])
		}
	}
}
