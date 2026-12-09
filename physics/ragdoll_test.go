package physics

import (
	"math"
	"testing"
)

func TestActiveRagdollPDControllerTracksTargetPose(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 120.0, SolverIterations: 16})
	spec := RagdollSpec{
		DisableAdjacentCollision: true,
		Strength:                 1.0,
		Bones: []RagdollBoneSpec{
			{
				Name:        "root",
				Parent:      -1,
				Body:        BodyConfig{Mass: 0, Position: Vec3{Y: 2}},
				Collider:    ColliderConfig{Shape: ShapeBox, Width: 0.3, Height: 0.3, Depth: 0.3},
				HasCollider: true,
			},
			{
				Name:         "arm",
				Parent:       0,
				Body:         BodyConfig{Mass: 1.0, Position: Vec3{Y: 1.5}, AngularDamping: 0.1},
				Collider:     ColliderConfig{Shape: ShapeCapsule, Radius: 0.08, Height: 0.6},
				HasCollider:  true,
				JointKind:    RagdollJointHinge,
				AttachParent: Vec3{Y: -0.15},
				AttachChild:  Vec3{Y: 0.35},
				AxisParent:   Vec3{Z: 1},
				AxisChild:    Vec3{Z: 1},
				LimitEnabled: true,
				LowerLimit:   -1.8,
				UpperLimit:   1.8,
				Stiffness:    90,
				Damping:      10,
				MaxTorque:    120,
			},
		},
	}

	ragdoll, err := NewActiveRagdoll(w, spec)
	if err != nil {
		t.Fatalf("NewActiveRagdoll failed: %v", err)
	}

	// Command arm to hold 1.0 rad against gravity.
	target := QuatFromAxisAngle(Vec3{Z: 1}, 1.0)
	if err := ragdoll.SetTargetRotationByName("arm", target); err != nil {
		t.Fatalf("SetTargetRotationByName: %v", err)
	}

	for i := 0; i < 240; i++ {
		ragdoll.Step()
	}

	_, _, hingeAngle := ragdoll.JointAngles(1)
	if math.Abs(hingeAngle-1.0) > 0.12 {
		t.Fatalf("PD hinge angle = %v rad, want near 1.0 rad", hingeAngle)
	}

	// Drop strength to 0 (limp ragdoll): arm must fall under gravity toward 0 rad.
	ragdoll.SetStrength(0)
	ragdoll.Bones[1].AngularDamping = 3.0
	ragdoll.Bones[1].LinearDamping = 3.0
	for i := 0; i < 360; i++ {
		ragdoll.Step()
	}
	_, _, limpAngle := ragdoll.JointAngles(1)
	if math.Abs(limpAngle) > 0.15 {
		t.Fatalf("limp ragdoll did not relax under gravity: angle = %v rad", limpAngle)
	}
}

func TestActiveRagdollRespectsJointLimits(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 120.0, SolverIterations: 20})
	spec := HumanoidRagdollSpec(Vec3{Y: 3.0})
	// Anchor pelvis so we isolate limb limit behavior under aggressive PD targets.
	spec.Bones[0].Body.Mass = 0

	ragdoll, err := NewActiveRagdoll(w, spec)
	if err != nil {
		t.Fatalf("NewActiveRagdoll(Humanoid) failed: %v", err)
	}

	// Command torso beyond its 0.45 rad swing limit and knee beyond hinge limit.
	_ = ragdoll.SetTargetRotationByName("torso", QuatFromAxisAngle(Vec3{X: 1}, 1.4))
	_ = ragdoll.SetTargetRotationByName("leftLowerLeg", QuatFromAxisAngle(Vec3{X: 1}, 1.2))

	for i := 0; i < 240; i++ {
		ragdoll.Step()
	}

	torsoSwing, torsoTwist, _ := ragdoll.JointAngles(ragdoll.BoneIndex("torso"))
	if torsoSwing > 0.62 {
		t.Fatalf("torso swing exceeded limit: %v rad", torsoSwing)
	}
	if math.Abs(torsoTwist) > 0.55 {
		t.Fatalf("torso twist exceeded limit: %v rad", torsoTwist)
	}

	_, _, kneeAngle := ragdoll.JointAngles(ragdoll.BoneIndex("leftLowerLeg"))
	if kneeAngle > 0.2 {
		t.Fatalf("knee hyperextended past upper limit: %v rad", kneeAngle)
	}
}

func TestActiveRagdollBitIdenticalReplayAndSnapshot(t *testing.T) {
	run := func(stepsBeforeSnap, stepsAfterSnap int) (uint64, []byte, uint64) {
		w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 12, DisableWarmStart: true})
		w.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
		spec := HumanoidRagdollSpec(Vec3{Y: 1.6})
		rag, err := NewActiveRagdoll(w, spec)
		if err != nil {
			t.Fatalf("NewActiveRagdoll: %v", err)
		}
		_ = rag.SetTargetRotationByName("torso", QuatFromAxisAngle(Vec3{Z: 1}, 0.2))
		_ = rag.SetTargetRotationByName("leftUpperArm", QuatFromAxisAngle(Vec3{X: 1}, 0.5))

		for i := 0; i < stepsBeforeSnap; i++ {
			rag.Step()
		}
		worldSnap, err := w.MarshalBinary()
		if err != nil {
			t.Fatalf("world.MarshalBinary: %v", err)
		}
		ragSnap, err := rag.MarshalBinary()
		if err != nil {
			t.Fatalf("rag.MarshalBinary: %v", err)
		}
		midDigest := rag.Digest()

		for i := 0; i < stepsAfterSnap; i++ {
			rag.Step()
		}
		return midDigest, append(worldSnap, ragSnap...), rag.Digest()
	}

	// Run continuous 90 steps.
	mid1, _, end1 := run(45, 45)
	mid2, _, end2 := run(45, 45)
	if mid1 != mid2 || end1 != end2 {
		t.Fatalf("repeated ragdoll run diverged: (%x,%x) vs (%x,%x)", mid1, end1, mid2, end2)
	}

	// Now build a second world, step 45, snapshot ragdoll + world, step 45,
	// then restore from binary snapshots and re-step 45 -> must be bit-identical!
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 12, DisableWarmStart: true})
	w.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	rag, err := NewActiveRagdoll(w, HumanoidRagdollSpec(Vec3{Y: 1.6}))
	if err != nil {
		t.Fatalf("NewActiveRagdoll: %v", err)
	}
	_ = rag.SetTargetRotationByName("torso", QuatFromAxisAngle(Vec3{Z: 1}, 0.2))
	_ = rag.SetTargetRotationByName("leftUpperArm", QuatFromAxisAngle(Vec3{X: 1}, 0.5))

	for i := 0; i < 45; i++ {
		rag.Step()
	}
	wBin, _ := w.MarshalBinary()
	rBin, _ := rag.MarshalBinary()
	for i := 0; i < 45; i++ {
		rag.Step()
	}
	firstEnd := rag.Digest()

	if err := w.UnmarshalBinary(wBin); err != nil {
		t.Fatalf("w.UnmarshalBinary: %v", err)
	}
	if err := rag.UnmarshalBinary(rBin); err != nil {
		t.Fatalf("rag.UnmarshalBinary: %v", err)
	}
	for i := 0; i < 45; i++ {
		rag.Step()
	}
	replayedEnd := rag.Digest()
	if replayedEnd != firstEnd {
		t.Fatalf("snapshot replay diverged: got %x want %x", replayedEnd, firstEnd)
	}
}

func BenchmarkActiveRagdoll22(b *testing.B) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
	w.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	rags := make([]*ActiveRagdoll, 22)
	for i := range rags {
		x := float64(i%11)*1.4 - 7.0
		z := float64(i/11)*1.8 - 0.9
		rag, err := NewActiveRagdoll(w, HumanoidRagdollSpec(Vec3{X: x, Y: 1.5, Z: z}))
		if err != nil {
			b.Fatalf("NewActiveRagdoll %d: %v", i, err)
		}
		_ = rag.SetTargetRotationByName("torso", QuatFromAxisAngle(Vec3{Z: 1}, 0.15))
		rags[i] = rag
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, rag := range rags {
			rag.StepPD(1.0 / 60.0)
		}
		w.Step(1.0 / 60.0)
	}
}
