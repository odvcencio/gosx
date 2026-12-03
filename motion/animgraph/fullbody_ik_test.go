package animgraph

import "testing"

func buildFullBodyTestSkeleton(t *testing.T) *Skeleton {
	t.Helper()
	skel, err := NewSkeleton([]BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1.0, 0}},
		{Name: "spine", Parent: 0, Translation: [3]float64{0, 0.25, 0}},
		{Name: "chest", Parent: 1, Translation: [3]float64{0, 0.25, 0}},
		{Name: "head", Parent: 2, Translation: [3]float64{0, 0.25, 0}},
		{Name: "leftUpperArm", Parent: 2, Translation: [3]float64{-0.2, 0.15, 0}},
		{Name: "leftLowerArm", Parent: 4, Translation: [3]float64{-0.3, 0, 0}},
		{Name: "leftHand", Parent: 5, Translation: [3]float64{-0.28, 0, 0}},
		{Name: "rightUpperArm", Parent: 2, Translation: [3]float64{0.2, 0.15, 0}},
		{Name: "rightLowerArm", Parent: 7, Translation: [3]float64{0.3, 0, 0}},
		{Name: "rightHand", Parent: 8, Translation: [3]float64{0.28, 0, 0}},
		{Name: "leftUpperLeg", Parent: 0, Translation: [3]float64{-0.1, -0.05, 0}},
		{Name: "leftLowerLeg", Parent: 10, Translation: [3]float64{0, -0.45, 0}},
		{Name: "leftFoot", Parent: 11, Translation: [3]float64{0, -0.45, 0}},
		{Name: "rightUpperLeg", Parent: 0, Translation: [3]float64{0.1, -0.05, 0}},
		{Name: "rightLowerLeg", Parent: 13, Translation: [3]float64{0, -0.45, 0}},
		{Name: "rightFoot", Parent: 14, Translation: [3]float64{0, -0.45, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	return skel
}

func TestSolveTwoBoneIKAnalyticalReachAndPole(t *testing.T) {
	skel := buildFullBodyTestSkeleton(t)
	pose := NewWorldPose(skel)

	target := [3]float64{0.45, 1.55, 0.30}
	pole := [3]float64{0.35, 1.3, -0.5}
	err := SolveTwoBoneIK(pose, TwoBoneIKSpec{
		RootBone: "rightUpperArm",
		MidBone:  "rightLowerArm",
		EndBone:  "rightHand",
		Target:   target,
		Pole:     pole,
		HasPole:  true,
		Weight:   1.0,
	})
	if err != nil {
		t.Fatalf("SolveTwoBoneIK: %v", err)
	}

	handPos, ok := pose.BoneWorldPosition("rightHand")
	if !ok {
		t.Fatalf("BoneWorldPosition failed")
	}
	distErr := vecLen3(vecSub3(handPos, target))
	if distErr > 1e-4 {
		t.Fatalf("two-bone IK hand error = %v, want <= 1e-4 (got %v, want %v)", distErr, handPos, target)
	}

	// Elbow must lie on the pole side of the shoulder->target line.
	shoulderPos, _ := pose.BoneWorldPosition("rightUpperArm")
	elbowPos, _ := pose.BoneWorldPosition("rightLowerArm")
	reachDir := vecUnit(vecSub3(target, shoulderPos))
	elbowOff := vecSub3(elbowPos, shoulderPos)
	elbowPerp := vecSub3(elbowOff, vecScale3(reachDir, vecDot3(elbowOff, reachDir)))
	poleOff := vecSub3(pole, shoulderPos)
	if vecDot3(elbowPerp, poleOff) <= 0 {
		t.Fatalf("elbow bent away from pole: elbow=%v elbowPerp=%v poleOff=%v", elbowPos, elbowPerp, poleOff)
	}
}

func TestSolveFullBodyIKMultiEffectorAndDeterminism(t *testing.T) {
	skel := buildFullBodyTestSkeleton(t)

	run := func() (FullBodyIKResult, [3]float64, [3]float64, [3]float64) {
		pose := NewWorldPose(skel)
		targets := []EffectorTarget{
			{Bone: "leftHand", Position: [3]float64{-0.50, 1.75, 0.25}, Weight: 1.0},
			{Bone: "rightHand", Position: [3]float64{0.48, 1.45, 0.35}, Weight: 1.0},
			{Bone: "leftFoot", Position: [3]float64{-0.15, 0.12, 0.10}, Weight: 1.0, ChainRoot: "leftUpperLeg"},
			{Bone: "rightFoot", Position: [3]float64{0.15, 0.05, -0.05}, Weight: 1.0, ChainRoot: "rightUpperLeg"},
		}
		res, err := SolveFullBodyIK(pose, targets, FullBodyIKConfig{
			MaxIterations: 32,
			Tolerance:     1e-3,
			MaxRootOffset: 0.15,
			Constraints: []BoneConstraint{
				{Bone: "spine", MaxSwing: 0.6, Stiffness: 0.1},
				{Bone: "chest", MaxSwing: 0.6, Stiffness: 0.1},
			},
		})
		if err != nil {
			t.Fatalf("SolveFullBodyIK: %v", err)
		}
		lh, _ := pose.BoneWorldPosition("leftHand")
		rh, _ := pose.BoneWorldPosition("rightHand")
		lf, _ := pose.BoneWorldPosition("leftFoot")
		return res, lh, rh, lf
	}

	res1, lh1, rh1, lf1 := run()
	res2, lh2, rh2, lf2 := run()
	if res1 != res2 || lh1 != lh2 || rh1 != rh2 || lf1 != lf2 {
		t.Fatalf("non-deterministic FABRIK solve")
	}
	if vecLen3(vecSub3(lh1, [3]float64{-0.50, 1.75, 0.25})) > 0.03 {
		t.Fatalf("leftHand failed to reach near target: %v", lh1)
	}
	if vecLen3(vecSub3(rh1, [3]float64{0.48, 1.45, 0.35})) > 0.03 {
		t.Fatalf("rightHand failed to reach near target: %v", rh1)
	}
	if vecLen3(vecSub3(lf1, [3]float64{-0.15, 0.12, 0.10})) > 0.02 {
		t.Fatalf("leftFoot failed to reach near target: %v", lf1)
	}
}
