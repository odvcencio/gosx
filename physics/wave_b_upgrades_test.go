package physics

import (
	"math"
	"testing"
)

func TestConstraintIslandsPropagateSleepAndWake(t *testing.T) {
	w := NewWorld(WorldConfig{
		Gravity:           Vec3{Y: -10},
		FixedTimestep:     1.0 / 60.0,
		SolverIterations:  10,
		SleepTime:         0.25,
		SleepLinearSpeed:  0.08,
		SleepAngularSpeed: 0.15,
	})
	w.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})

	a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -1, Y: 0.5}, Friction: 0.6, CanSleep: true})
	a.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 1, Depth: 0.8})
	b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 1, Y: 0.5}, Friction: 0.6, CanSleep: true})
	b.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 1, Depth: 0.8})
	// Connect a and b solely via a constraint (no contact between them).
	w.AddConstraint(&DistanceConstraint{
		BodyA:          a,
		BodyB:          b,
		TargetDistance: 2.0,
	})

	for i := 0; i < 180; i++ {
		w.StepFixed()
	}
	if !a.IsSleeping() || !b.IsSleeping() {
		t.Fatalf("expected constrained island to sleep together: a=%v b=%v", a.IsSleeping(), b.IsSleeping())
	}

	// Strike only a; constraint island propagation must wake b on the same step.
	striker := w.AddBody(BodyConfig{Mass: 2, Position: Vec3{X: -4, Y: 0.5}, Velocity: Vec3{X: 8}})
	striker.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.4})

	wokeTogether := false
	for i := 0; i < 60; i++ {
		w.StepFixed()
		if !a.IsSleeping() {
			if b.IsSleeping() {
				t.Fatalf("step %d: a woke via strike, but constrained island partner b stayed asleep", i)
			}
			wokeTogether = true
			break
		}
	}
	if !wokeTogether {
		t.Fatal("striker never woke constrained island")
	}
}

func TestConstraintIslandSleepBlockedByNonSleepingPartner(t *testing.T) {
	w := NewWorld(WorldConfig{
		Gravity:           Vec3{},
		FixedTimestep:     1.0 / 60.0,
		SleepTime:         0.2,
		SleepLinearSpeed:  0.1,
		SleepAngularSpeed: 0.1,
	})
	a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -1}, CanSleep: true})
	b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 1}, CanSleep: false})
	w.AddConstraint(&DistanceConstraint{BodyA: a, BodyB: b, TargetDistance: 2.0})

	for i := 0; i < 120; i++ {
		w.StepFixed()
	}
	if a.IsSleeping() {
		t.Fatal("body a must not sleep while constrained to CanSleep=false body b")
	}
}

func TestSleepingConstraintSkipsSolvingAndPreservesAngularVelocity(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	anchor := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{Y: 2}})
	sleeper := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 1}, CanSleep: true})
	sleeper.sleeping = true

	hinge := &HingeConstraint{
		BodyA:        anchor,
		BodyB:        sleeper,
		AttachA:      Vec3{Y: -0.5},
		AttachB:      Vec3{Y: 0.5},
		AxisA:        Vec3{Z: 1},
		AxisB:        Vec3{Z: 1},
		MotorEnabled: true,
		MotorSpeed:   5,
	}
	w.AddConstraint(hinge)
	for i := 0; i < 10; i++ {
		w.StepFixed()
	}
	if !sleeper.IsSleeping() {
		t.Fatal("sleeper attached to static anchor should remain asleep")
	}
	if sleeper.AngularVelocity != (Vec3{}) || sleeper.Velocity != (Vec3{}) {
		t.Fatalf("sleeping constrained body mutated velocity=%+v angVel=%+v", sleeper.Velocity, sleeper.AngularVelocity)
	}
}

func TestIgnorePairAndRagdollPreservesUserLayerBits(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0}})
	ca := a.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1})
	b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0.5}})
	cb := b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1})

	w.IgnorePair(a, b)
	if !w.IsPairIgnored(b, a) {
		t.Fatal("IsPairIgnored should be symmetric")
	}
	if pairs := w.CandidatePairs(); len(pairs) != 0 {
		t.Fatalf("expected 0 broadphase pairs for ignored pair, got %d", len(pairs))
	}
	if _, ok := Collide(ca, cb); ok {
		t.Fatal("Collide should ignore pair registered via World.IgnorePair")
	}
	w.StepFixed()
	if len(w.Contacts()) != 0 {
		t.Fatalf("expected 0 contacts for ignored pair, got %d", len(w.Contacts()))
	}

	w.UnignorePair(a, b)
	if w.IsPairIgnored(a, b) {
		t.Fatal("UnignorePair should clear pair ignore state")
	}
	if _, ok := Collide(ca, cb); !ok {
		t.Fatal("Collide should detect overlap after UnignorePair")
	}

	// ActiveRagdoll with DisableAdjacentCollision must preserve user layers (no bit 30/31 hijack).
	const customLayer = uint32(1) << 4
	rag, err := NewActiveRagdoll(w, RagdollSpec{
		DisableAdjacentCollision: true,
		Bones: []RagdollBoneSpec{
			{
				Name:        "root",
				Parent:      -1,
				Body:        BodyConfig{Mass: 1, Position: Vec3{Y: 4}},
				Collider:    ColliderConfig{Shape: ShapeSphere, Radius: 0.3, Layer: customLayer, Mask: LayerAll},
				HasCollider: true,
			},
			{
				Name:        "child",
				Parent:      0,
				Body:        BodyConfig{Mass: 1, Position: Vec3{Y: 4.1}},
				Collider:    ColliderConfig{Shape: ShapeSphere, Radius: 0.3, Layer: customLayer, Mask: LayerAll},
				HasCollider: true,
			},
		},
	})
	if err != nil {
		t.Fatalf("NewActiveRagdoll: %v", err)
	}
	if rag.Bones[0].Colliders()[0].Layer() != customLayer || rag.Bones[1].Colliders()[0].Layer() != customLayer {
		t.Fatalf("ragdoll mutated user layers: got %#x and %#x, want %#x",
			rag.Bones[0].Colliders()[0].Layer(), rag.Bones[1].Colliders()[0].Layer(), customLayer)
	}
	if !w.IsPairIgnored(rag.Bones[0], rag.Bones[1]) {
		t.Fatal("expected adjacent ragdoll bones to be registered in IgnorePair set")
	}
}

func TestDynLargeBroadphaseViaDynTreeMatchesBruteForce(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, BroadPhaseCell: 1.0})
	// Large dynamic boxes exceed maxCellsPerAxis (128 cells -> 128 m) and enter dynLarge/dynTree.
	largeA := w.AddBody(BodyConfig{Mass: 10, Position: Vec3{X: 0, Y: 0, Z: 0}})
	largeA.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 200, Height: 2, Depth: 200})
	largeB := w.AddBody(BodyConfig{Mass: 10, Position: Vec3{X: 150, Y: 0.5, Z: 0}})
	largeB.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 200, Height: 2, Depth: 200})

	smallNear := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 50, Y: 1.0, Z: 0}})
	smallNear.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1.0})
	smallFar := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 400, Y: 0, Z: 0}})
	smallFar.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1.0})

	// Static small box overlapping largeA, and static large box overlapping largeB.
	w.AddCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: -60, Y: 0}, Width: 2, Height: 2, Depth: 2})
	w.AddCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: 200, Y: 0}, Width: 180, Height: 2, Depth: 180})

	got := w.CandidatePairs()
	want := bruteForcePairs(w.colliders, w.broadphase.skin)
	if len(got) != len(want) {
		t.Fatalf("dynLarge CandidatePairs = %d, bruteForce = %d", len(got), len(want))
	}
	wantSet := make(map[[2]int]bool, len(want))
	for _, p := range want {
		wantSet[pairSetKey(p)] = true
	}
	for _, p := range got {
		if !wantSet[pairSetKey(p)] {
			t.Fatalf("unexpected broadphase pair %v", pairSetKey(p))
		}
	}
}

func TestCCDAngularSweepMarginAndMultiBodyResolve(t *testing.T) {
	// 1. Offset collider spinning fast with zero linear velocity must still be caught by SweepDynamicPairs.
	wRot := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	spinner := wRot.AddBody(BodyConfig{Mass: 1, Position: Vec3{}, AngularVelocity: Vec3{Z: 100}})
	spinner.AddCollider(ColliderConfig{Shape: ShapeSphere, Offset: Vec3{X: 1.5}, Radius: 0.25})
	target := wRot.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0, Y: 1.5}})
	target.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})
	hits := wRot.SweepDynamicPairs(1.0 / 60.0)
	if len(hits) == 0 {
		t.Fatal("expected SweepDynamicPairs to catch rotating offset collider via angular sweep margin")
	}

	// 2. Multi-body ResolveDynamicCCD must not skip valid second pair involving same body or index >= len(bodies).
	wMulti := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	// Add and remove a dummy body so remaining body.index > len(w.bodies).
	dummy := wMulti.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 100}})
	wMulti.RemoveBody(dummy)

	bullet := wMulti.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -2}, Velocity: Vec3{X: 600}, Restitution: 1})
	bullet.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})

	heavyWall := wMulti.AddBody(BodyConfig{Mass: 1000, Position: Vec3{X: 0}, Velocity: Vec3{}, Restitution: 1})
	heavyWall.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})

	backStop := wMulti.AddBody(BodyConfig{Mass: 1000, Position: Vec3{X: -6}, Velocity: Vec3{}, Restitution: 1})
	backStop.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})

	resolved := wMulti.ResolveDynamicCCD(1.0 / 60.0)
	if resolved != 2 {
		t.Fatalf("ResolveDynamicCCD multi-body resolved = %d, want 2 (bullet bounces off heavyWall then backStop)", resolved)
	}
	if math.IsNaN(bullet.Position.X) || bullet.Velocity.X <= 0 {
		t.Fatalf("expected bullet to bounce forward again after hitting backStop, pos=%+v vel=%+v", bullet.Position, bullet.Velocity)
	}
}

func TestStepDynamicCCDDoesNotStallOnZeroTOIRestingOrSeparatingPair(t *testing.T) {
	w := NewWorld(WorldConfig{
		FixedTimestep: 1.0 / 60.0,
		Gravity:       Vec3{},
	})

	// Two resting spheres touching at TOI == 0 with separating/tangential angular motion
	// must NOT stall a fast bullet pair elsewhere in the world during StepDynamicCCD.
	restA := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 10, Z: 0}, AngularVelocity: Vec3{Z: 5}})
	restA.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
	restB := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 10.99, Z: 0}, Velocity: Vec3{Y: 0.01}, AngularVelocity: Vec3{Z: -5}})
	restB.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})

	bullet := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -2}, Velocity: Vec3{X: 300}, Restitution: 1})
	bullet.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})
	target := w.AddBody(BodyConfig{Mass: 1000, Position: Vec3{X: 0}, Restitution: 1})
	target.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})

	w.StepDynamicCCD()
	if bullet.Velocity.X >= 0 {
		t.Fatalf("expected bullet to impact target and bounce back despite zero-TOI resting pair, vel=%+v", bullet.Velocity)
	}
}

func TestIgnorePairWakesSleepingIsland(t *testing.T) {
	w := NewWorld(WorldConfig{
		FixedTimestep:     1.0 / 60.0,
		Gravity:           Vec3{Y: -9.81},
		SleepTime:         0.1,
		SleepLinearSpeed:  0.2,
		SleepAngularSpeed: 0.2,
	})
	floor := w.AddBody(BodyConfig{Position: Vec3{Y: -0.5}})
	floor.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 10, Height: 1, Depth: 10})

	lower := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 0.5}, CanSleep: true})
	lower.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	upper := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 1.5}, CanSleep: true})
	upper.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	for i := 0; i < 60 && (!lower.IsSleeping() || !upper.IsSleeping()); i++ {
		w.StepFixed()
	}
	if !lower.IsSleeping() || !upper.IsSleeping() {
		t.Fatalf("expected stacked boxes to sleep, lower=%v upper=%v", lower.IsSleeping(), upper.IsSleeping())
	}

	// Removing collision between floor and lower must wake both lower and upper.
	w.IgnorePair(floor, lower)
	if lower.IsSleeping() || upper.IsSleeping() {
		t.Fatalf("expected IgnorePair to wake sleeping stack island, lower=%v upper=%v", lower.IsSleeping(), upper.IsSleeping())
	}

	startY := upper.Position.Y
	for i := 0; i < 15; i++ {
		w.StepFixed()
	}
	if upper.Position.Y >= startY-0.1 {
		t.Fatalf("expected upper box to fall after IgnorePair(floor, lower), startY=%v now=%v", startY, upper.Position.Y)
	}
}

func TestIgnorePairRoundTripsInBinaryAndJSONSnapshots(t *testing.T) {
	w := NewWorld(WorldConfig{FixedTimestep: 1.0 / 60.0, Gravity: Vec3{}})
	a := w.AddBody(BodyConfig{ID: "a", Mass: 1, Position: Vec3{X: 0}})
	a.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
	b := w.AddBody(BodyConfig{ID: "b", Mass: 1, Position: Vec3{X: 0.2}})
	b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})

	// Capture pre-ignore GSXP and JSON baselines.
	preJSON := w.Snapshot()
	preBin, err := w.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary(pre): %v", err)
	}

	w.IgnorePair(a, b)
	postJSON := w.Snapshot()
	postBin, err := w.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary(post): %v", err)
	}

	// Rollback before IgnorePair must clear ignoredPairs, then restoring post must re-apply it.
	w.Restore(preBin)
	if w.IsPairIgnored(a, b) {
		t.Fatal("expected binary rollback before IgnorePair to clear ignored pair")
	}
	w.Restore(postBin)
	if !w.IsPairIgnored(a, b) {
		t.Fatal("expected binary restore to preserve ignored pair")
	}
	if _, hit := Collide(a.colliders[0], b.colliders[0]); hit {
		t.Fatal("expected Collide to stay suppressed after binary snapshot restore")
	}

	w.Restore(preJSON)
	if w.IsPairIgnored(a, b) {
		t.Fatal("expected JSON rollback before IgnorePair to clear ignored pair")
	}
	w.Restore(postJSON)
	if !w.IsPairIgnored(a, b) {
		t.Fatal("expected JSON restore to preserve ignored pair")
	}
}
