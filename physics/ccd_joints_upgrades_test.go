package physics

import (
	"math"
	"sync"
	"testing"
)

func TestSweptSphereAndCapsulePreventThinWallTunneling(t *testing.T) {
	// Thin wall (0.02 m thick) at X = 0. Fast sphere and tall thin capsule
	// move laterally along +X at 180 m/s (3.0 m per 60 Hz step = 150x wall thickness).
	for _, shape := range []string{"sphere", "capsule-lateral", "capsule-axial"} {
		t.Run(shape, func(t *testing.T) {
			w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
			wall := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{X: 0, Y: 0, Z: 0}, Restitution: 0.5})
			wall.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.02, Height: 6, Depth: 6})

			proj := w.AddBody(BodyConfig{
				Mass:        1,
				Position:    Vec3{X: -1.5, Y: 0, Z: 0},
				Velocity:    Vec3{X: 180, Y: 0, Z: 0},
				Restitution: 0.5,
			})
			switch shape {
			case "sphere":
				proj.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.12})
			case "capsule-lateral":
				// Tall vertical capsule moving laterally (perpendicular to its long axis).
				proj.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.12, Height: 2.4})
			case "capsule-axial":
				// Capsule aligned along X moving axially.
				proj.AddCollider(ColliderConfig{
					Shape:    ShapeCapsule,
					Radius:   0.12,
					Height:   1.2,
					Rotation: QuatFromAxisAngle(Vec3{Z: 1}, math.Pi*0.5),
				})
			}

			for i := 0; i < 4; i++ {
				w.StepFixed()
			}
			if proj.Position.X >= 0 {
				t.Fatalf("%s tunneled past thin wall: pos=%+v vel=%+v", shape, proj.Position, proj.Velocity)
			}
			if proj.Velocity.X >= 0 {
				t.Fatalf("%s did not bounce off thin wall: vel=%+v", shape, proj.Velocity)
			}
		})
	}
}

func TestSweepSphereAndCapsuleTOIAgainstTargets(t *testing.T) {
	// Sphere swept into stationary capsule.
	targetCap := NewCollider(ColliderConfig{Shape: ShapeCapsule, Offset: Vec3{X: 5}, Radius: 0.5, Height: 2.0})
	res, ok := SweepSphereTOI(Vec3{X: 0}, 0.5, Vec3{X: 10}, targetCap)
	if !ok || !res.Hit {
		t.Fatalf("expected SweepSphereTOI hit against capsule")
	}
	// Distance from X=0 to X=5 is 5; combined radius = 1.0 -> hit at X=4.0 => TOI = 0.4.
	if math.Abs(res.TOI-0.4) > 1e-6 {
		t.Fatalf("SweepSphereTOI capsule TOI = %v, want 0.4", res.TOI)
	}
	if res.Normal.X > -0.999 {
		t.Fatalf("expected normal along -X, got %+v", res.Normal)
	}

	// Capsule swept into stationary sphere.
	targetSphere := NewCollider(ColliderConfig{Shape: ShapeSphere, Offset: Vec3{X: 6}, Radius: 0.5})
	capRes, ok := SweepCapsuleTOI(Vec3{X: 0, Y: -0.5}, Vec3{X: 0, Y: 0.5}, 0.5, Vec3{X: 10}, targetSphere)
	if !ok || !capRes.Hit {
		t.Fatalf("expected SweepCapsuleTOI hit against sphere")
	}
	// Combined radius = 1.0 -> hit at X=5.0 => TOI = 0.5.
	if math.Abs(capRes.TOI-0.5) > 1e-6 {
		t.Fatalf("SweepCapsuleTOI sphere TOI = %v, want 0.5", capRes.TOI)
	}
	if capRes.Normal.X > -0.999 {
		t.Fatalf("expected normal along -X, got %+v", capRes.Normal)
	}

	// Capsule swept into plane.
	floor := NewCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}, Distance: 0})
	planeRes, ok := SweepCapsuleTOI(Vec3{Y: 3.0}, Vec3{Y: 4.0}, 0.5, Vec3{Y: -5.0}, floor)
	if !ok || !planeRes.Hit {
		t.Fatalf("expected SweepCapsuleTOI hit against plane")
	}
	// Bottom cap center at Y=3.0, radius 0.5 -> touches Y=0 after moving 2.5 => TOI = 0.5.
	if math.Abs(planeRes.TOI-0.5) > 1e-6 {
		t.Fatalf("SweepCapsuleTOI plane TOI = %v, want 0.5", planeRes.TOI)
	}
}

func TestWorldSweepColliderTOIAndDynamicCCDFlag(t *testing.T) {
	w := NewWorld(WorldConfig{
		Gravity:          Vec3{},
		FixedTimestep:    1.0 / 60.0,
		SolverIterations: 8,
	})
	w.SetDynamicCCD(true)
	a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -2}, Velocity: Vec3{X: 240}, Restitution: 1})
	ca := a.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.15, Height: 0.8})

	b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 2}, Velocity: Vec3{X: -240}, Restitution: 1})
	b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.15})

	toi, ok := w.SweepColliderTOI(ca, Vec3{X: 5})
	if !ok || !toi.Hit || toi.ColliderB == nil {
		t.Fatalf("expected World.SweepColliderTOI hit")
	}
	// Gap = 4 - 0.3 = 3.7; 3.7 / 5 = 0.74.
	if math.Abs(toi.TOI-0.74) > 1e-3 {
		t.Fatalf("World.SweepColliderTOI TOI = %v, want ~0.74", toi.TOI)
	}

	// Step() with DynamicCCD=true must prevent high-speed capsule-vs-sphere tunneling.
	for i := 0; i < 3; i++ {
		w.Step(1.0 / 60.0)
	}
	if a.Position.X >= b.Position.X || a.Velocity.X >= 0 || b.Velocity.X <= 0 {
		t.Fatalf("DynamicCCD Step tunneled: posA=%v posB=%v velA=%v velB=%v", a.Position.X, b.Position.X, a.Velocity.X, b.Velocity.X)
	}
}

func TestSpringConstraintSuspensionEquilibriumAndDamping(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 120.0, SolverIterations: 12})
	chassis := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{Y: 5}})
	wheel := w.AddBody(BodyConfig{Mass: 2, Position: Vec3{Y: 3}})
	wheel.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})

	// Weight = m*g = 20 N, Stiffness = 200 N/m -> equilibrium sag = 0.1 m below RestLength (2.0).
	spring := &SpringConstraint{
		BodyA:        chassis,
		BodyB:        wheel,
		RestLength:   2.0,
		Stiffness:    200.0,
		Damping:      28.0,
		LimitEnabled: true,
		MinLength:    0.5,
		MaxLength:    2.8,
	}
	w.AddConstraint(spring)

	for i := 0; i < 600; i++ {
		w.StepFixed()
	}
	dist := chassis.Position.Sub(wheel.Position).Len()
	want := 2.1
	if math.Abs(dist-want) > 0.015 {
		t.Fatalf("suspension settled length = %v, want near %v (vel=%+v)", dist, want, wheel.Velocity)
	}
	if math.Abs(wheel.Velocity.Y) > 0.05 {
		t.Fatalf("damped spring failed to settle, vy=%v", wheel.Velocity.Y)
	}

	// Verify binary snapshot & restore preserves spring state deterministically.
	snap, err := w.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	posAfter := wheel.Position
	if err := w.UnmarshalBinary(snap); err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	if !wheel.Position.Near(posAfter, 1e-12) {
		t.Fatalf("spring binary restore diverged: got %+v want %+v", wheel.Position, posAfter)
	}
}

func TestBallSocketAndHarmonicSpringAndHingeLimits(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 120.0, SolverIterations: 16})
	ceiling := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{Y: 6}})
	arm := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 1, Y: 6}})
	arm.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 2, Height: 0.2, Depth: 0.2})

	ball := &BallSocketConstraint{
		BodyA:   ceiling,
		BodyB:   arm,
		AttachA: Vec3{},
		AttachB: Vec3{X: -1},
	}
	w.AddConstraint(ball)

	// Attach a stretch-only elastic tether to a lower weight.
	weight := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 2, Y: 4.5}})
	weight.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})
	tether := &SpringConstraint{
		BodyA:        arm,
		BodyB:        weight,
		AttachA:      Vec3{X: 1},
		RestLength:   -1, // auto-capture initial distance (1.5 m)
		FrequencyHz:  4.0,
		DampingRatio: 0.85,
		StretchOnly:  true,
		LimitEnabled: true,
		MinLength:    0.4,
		MaxLength:    2.2,
	}
	w.AddConstraint(tether)

	for i := 0; i < 360; i++ {
		w.StepFixed()
	}
	anchorWorld := arm.Position.Add(arm.Rotation.Rotate(Vec3{X: -1}))
	if anchorWorld.Distance(ceiling.Position) > 0.05 {
		t.Fatalf("BallSocketConstraint drifted: anchor=%+v ceiling=%+v", anchorWorld, ceiling.Position)
	}
	tipWorld := arm.Position.Add(arm.Rotation.Rotate(Vec3{X: 1}))
	tetherLen := tipWorld.Distance(weight.Position)
	if tetherLen > 2.25 {
		t.Fatalf("SpringConstraint exceeded MaxLength 2.2: got %v", tetherLen)
	}
}

func TestParallelIndependentWorldsRaceSafe(t *testing.T) {
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(seed int) {
			defer wg.Done()
			w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
			w.SetDynamicCCD(true)
			floor := w.AddBody(BodyConfig{Mass: 0})
			floor.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}, Distance: 0})
			a := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 3 + float64(seed)*0.1}, Velocity: Vec3{Y: -40}})
			a.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.2, Height: 0.6})
			b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 5 + float64(seed)*0.1}})
			b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.2})
			w.AddConstraint(&SpringConstraint{BodyA: a, BodyB: b, RestLength: 2.0, Stiffness: 80, Damping: 10})
			for i := 0; i < 60; i++ {
				w.StepFixed()
			}
			if a.Position.Y < 0 {
				t.Errorf("capsule tunneled through floor: %v", a.Position.Y)
			}
		}(g)
	}
	wg.Wait()
}

func BenchmarkSweepCapsuleTOI(b *testing.B) {
	target := NewCollider(ColliderConfig{Shape: ShapeSphere, Offset: Vec3{X: 8}, Radius: 0.5})
	capA := Vec3{Y: -0.5}
	capB := Vec3{Y: 0.5}
	disp := Vec3{X: 12}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ok := SweepCapsuleTOI(capA, capB, 0.35, disp, target); !ok {
			b.Fatal("expected hit")
		}
	}
}

func BenchmarkSpringAndHingeWorldStep(b *testing.B) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
	anchor := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{Y: 10}})
	prev := anchor
	for i := 0; i < 12; i++ {
		link := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 9 - float64(i)}})
		if i%2 == 0 {
			w.AddConstraint(&HingeConstraint{
				BodyA:        prev,
				BodyB:        link,
				AttachA:      Vec3{Y: -0.5},
				AttachB:      Vec3{Y: 0.5},
				AxisA:        Vec3{Z: 1},
				AxisB:        Vec3{Z: 1},
				LimitEnabled: true,
				LowerLimit:   -0.6,
				UpperLimit:   0.6,
			})
		} else {
			w.AddConstraint(&SpringConstraint{
				BodyA:       prev,
				BodyB:       link,
				AttachA:     Vec3{Y: -0.5},
				AttachB:     Vec3{Y: 0.5},
				RestLength:  0.1,
				Stiffness:   120,
				Damping:     12,
				StretchOnly: true,
			})
		}
		prev = link
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w.StepFixed()
	}
}
