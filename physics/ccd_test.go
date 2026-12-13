package physics

import (
	"math"
	"testing"
)

func TestSweepCollidersLinearSphereSphere(t *testing.T) {
	a := NewCollider(ColliderConfig{Shape: ShapeSphere, Offset: Vec3{X: -5}, Radius: 0.5})
	b := NewCollider(ColliderConfig{Shape: ShapeSphere, Offset: Vec3{X: 5}, Radius: 0.5})

	// Closing distance is 10 - (0.5 + 0.5) = 9.0.
	// Relative displacement is (+12, 0, 0) - (-6, 0, 0) = (+18, 0, 0), so TOI = 9 / 18 = 0.5.
	hit, ok := SweepCollidersLinear(a, b, Vec3{X: 12}, Vec3{X: -6})
	if !ok || !hit.Hit {
		t.Fatalf("expected dynamic sphere-sphere TOI hit, got ok=%v hit=%+v", ok, hit)
	}
	if math.Abs(hit.TOI-0.5) > 1e-6 {
		t.Fatalf("TOI = %v, want 0.5", hit.TOI)
	}
	if hit.Normal.X > -0.999 {
		t.Fatalf("expected normal pointing from B to A (-X), got %+v", hit.Normal)
	}
}

func TestSweepCollidersLinearConvexShapes(t *testing.T) {
	a := NewCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: -4}, Width: 1, Height: 1, Depth: 1})
	b := NewCollider(ColliderConfig{Shape: ShapeCapsule, Offset: Vec3{X: 4}, Radius: 0.5, Height: 1})

	// Box half-width 0.5 -> right face at -3.5. Capsule radius 0.5 -> left surface at 3.5.
	// Gap = 7.0. Combined displacement along closing axis = 10 + 4 = 14 -> TOI = 0.5.
	hit, ok := SweepCollidersLinear(a, b, Vec3{X: 10}, Vec3{X: -4})
	if !ok || !hit.Hit {
		t.Fatalf("expected dynamic box-capsule TOI hit, got ok=%v", ok)
	}
	if math.Abs(hit.TOI-0.5) > 1e-3 {
		t.Fatalf("box-capsule TOI = %v, want ~0.5", hit.TOI)
	}
	if hit.Normal.X > -0.99 {
		t.Fatalf("expected normal along -X, got %+v", hit.Normal)
	}
}

func TestConservativeAdvancementAndBinarySearchTOIRotatingBoxes(t *testing.T) {
	// Long thin bar spinning fast about Z approaches a stationary target box.
	bar := NewCollider(ColliderConfig{Shape: ShapeBox, Width: 2.0, Height: 0.2, Depth: 0.2})
	target := NewCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: 1.5, Y: 0.6}, Width: 0.4, Height: 0.4, Depth: 0.4})

	dt := 1.0 / 30.0
	motA := SweptTransform{
		Position:   Vec3{},
		Rotation:   IdentityQuat(),
		LinearVel:  Vec3{X: 25},
		AngularVel: Vec3{Z: 18},
	}
	motB := SweptTransform{
		Position:   Vec3{},
		Rotation:   IdentityQuat(),
		LinearVel:  Vec3{X: -10},
		AngularVel: Vec3{Y: -6},
	}

	ca, okCA := ConservativeAdvancementTOI(bar, target, motA, motB, dt)
	if !okCA || !ca.Hit {
		t.Fatalf("expected ConservativeAdvancementTOI hit for rotating boxes")
	}
	if ca.TOI <= 0 || ca.TOI >= 1 {
		t.Fatalf("unexpected CA TOI %v, want in (0, 1)", ca.TOI)
	}

	bin, okBin := BinarySearchTOI(bar, target, motA, motB, dt, 0, ca.TOI+0.05, 28)
	if !okBin || !bin.Hit {
		t.Fatalf("expected BinarySearchTOI hit inside CA bracket")
	}
	if math.Abs(ca.TOI-bin.TOI) > 2e-3 {
		t.Fatalf("CA TOI %v and BinarySearch TOI %v diverged", ca.TOI, bin.TOI)
	}
}

func TestDynamicCCDFastHeadOnCollisionNeverTunnels(t *testing.T) {
	for _, speed := range []float64{120, 400, 1000} {
		w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
		a := w.AddBody(BodyConfig{
			Mass:        1,
			Position:    Vec3{X: -3},
			Velocity:    Vec3{X: speed},
			Restitution: 1,
		})
		a.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.1})

		b := w.AddBody(BodyConfig{
			Mass:        1,
			Position:    Vec3{X: 3},
			Velocity:    Vec3{X: -speed},
			Restitution: 1,
		})
		b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.1})

		for i := 0; i < 5; i++ {
			w.StepDynamicCCD()
		}
		// Elastic equal-mass head-on collision must reverse both velocities and
		// keep A strictly left of B (never tunneling past each other).
		if a.Velocity.X >= 0 || b.Velocity.X <= 0 {
			t.Fatalf("speed=%v: projectiles tunneled without bouncing: velA=%+v velB=%+v", speed, a.Velocity, b.Velocity)
		}
		if a.Position.X >= b.Position.X {
			t.Fatalf("speed=%v: projectiles swapped sides (tunneled): posA=%v posB=%v", speed, a.Position.X, b.Position.X)
		}
	}
}

func TestDynamicCCDResolveDynamicCCDDeterministicReplay(t *testing.T) {
	run := func() [2]uint64 {
		w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
		a := w.AddBody(BodyConfig{Mass: 2, Position: Vec3{X: -4, Y: 0.1}, Velocity: Vec3{X: 300}, AngularVelocity: Vec3{Z: 5}, Restitution: 0.8})
		a.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.4, Height: 0.4, Depth: 0.4})
		b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 4}, Velocity: Vec3{X: -200}, AngularVelocity: Vec3{X: 4}, Restitution: 0.8})
		b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})
		c := w.AddBody(BodyConfig{Mass: 1.5, Position: Vec3{Y: 5}, Velocity: Vec3{Y: -180}, Restitution: 0.5})
		c.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.2, Height: 0.6})

		for step := 0; step < 12; step++ {
			w.StepDynamicCCD()
		}
		return [2]uint64{
			math.Float64bits(a.Position.X) ^ math.Float64bits(b.Velocity.X),
			math.Float64bits(a.Rotation.W) ^ math.Float64bits(c.Position.Y),
		}
	}
	first := run()
	for i := 0; i < 4; i++ {
		if got := run(); got != first {
			t.Fatalf("non-deterministic dynamic CCD replay: got %x want %x", got, first)
		}
	}
}

func TestResolveDynamicCCDStandalone(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -2}, Velocity: Vec3{X: 300}, Restitution: 1})
	a.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})
	b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 2}, Velocity: Vec3{X: -300}, Restitution: 1})
	b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})

	n := w.ResolveDynamicCCD(1.0 / 60.0)
	if n != 1 {
		t.Fatalf("ResolveDynamicCCD resolved %d impacts, want 1", n)
	}
	if a.Velocity.X >= 0 || b.Velocity.X <= 0 {
		t.Fatalf("expected velocity reversal, got velA=%+v velB=%+v", a.Velocity, b.Velocity)
	}
}

func TestDynamicCCDCatchesFastBodyThroughSleepingBody(t *testing.T) {
	run := func(asleep bool) (mover, target *RigidBody) {
		w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
		w.SetDynamicCCD(true)
		target = w.AddBody(BodyConfig{Mass: 1})
		target.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1})
		if asleep {
			target.sleeping = true
		}
		mover = w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -5}, Velocity: Vec3{X: 600}})
		mover.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1})
		w.StepFixed()
		return mover, target
	}
	for _, asleep := range []bool{false, true} {
		mover, target := run(asleep)
		if target.Velocity.X <= 100 {
			t.Fatalf("asleep=%v: target velocity = %+v, want momentum transfer", asleep, target.Velocity)
		}
		if mover.Position.X >= 5 {
			t.Fatalf("asleep=%v: mover tunneled to %v", asleep, mover.Position.X)
		}
		if target.IsSleeping() {
			t.Fatalf("asleep=%v: target still sleeping after impact", asleep)
		}
	}
}
