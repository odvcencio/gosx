package physics

import (
	"math"
	"testing"
)

func TestWorldFixedTimestepAccumulator(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 0.1, SolverIter: 1})
	body := world.AddBody(BodyConfig{Mass: 1, Velocity: Vec3{X: 1}})

	if steps := world.Step(0.05); steps != 0 {
		t.Fatalf("Step(0.05) = %d", steps)
	}
	if !body.Position.Near(Vec3{}, 1e-12) {
		t.Fatalf("body moved before fixed step: %+v", body.Position)
	}

	if steps := world.Step(0.05); steps != 1 {
		t.Fatalf("second Step(0.05) = %d", steps)
	}
	if !body.Position.Near(Vec3{X: 0.1}, 1e-12) {
		t.Fatalf("body position = %+v", body.Position)
	}
}

func TestWorldIntegratesGravitySemiImplicit(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(BodyConfig{Mass: 2})

	if steps := world.Step(0.5); steps != 1 {
		t.Fatalf("Step() = %d", steps)
	}
	if !body.Velocity.Near(Vec3{Y: -5}, 1e-12) {
		t.Fatalf("velocity = %+v", body.Velocity)
	}
	if !body.Position.Near(Vec3{Y: -2.5}, 1e-12) {
		t.Fatalf("position = %+v", body.Position)
	}
}

func TestWorldSphereRestsOnPlane(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 60.0, SolverIter: 8})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	sphere := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 2}, Restitution: 0})
	sphere.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})

	for i := 0; i < 180; i++ {
		world.Step(1.0 / 60.0)
	}

	if sphere.Position.Y < 0.499 {
		t.Fatalf("sphere penetrated plane: y=%v", sphere.Position.Y)
	}
	if math.Abs(sphere.Velocity.Y) > 0.25 {
		t.Fatalf("sphere should be near rest, velocity=%+v", sphere.Velocity)
	}
}

func TestWorldSeparatesOverlappingSpheres(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIter: 4})
	a := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -0.45}})
	a.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
	b := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0.45}})
	b.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})

	for i := 0; i < 8; i++ {
		world.Step(1.0 / 60.0)
	}

	distance := a.Position.Distance(b.Position)
	if distance < 0.995 {
		t.Fatalf("spheres still overlap too much: distance=%v a=%+v b=%+v", distance, a.Position, b.Position)
	}
}

func TestWorldSeparatesSphereFromBox(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIter: 4})
	box := world.AddBody(BodyConfig{Mass: 0})
	box.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 2, Height: 2, Depth: 2})
	sphere := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 1.4}})
	sphere.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})

	for i := 0; i < 8; i++ {
		world.Step(1.0 / 60.0)
	}

	if sphere.Position.Y < 1.495 {
		t.Fatalf("sphere was not pushed out of box: y=%v", sphere.Position.Y)
	}
}

func TestWorldBoxStacksOnPlane(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 60.0, SolverIter: 8})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	box := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 3}, Restitution: 0})
	box.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	for i := 0; i < 240; i++ {
		world.Step(1.0 / 60.0)
	}

	if box.Position.Y < 0.45 || box.Position.Y > 0.55 {
		t.Fatalf("box should rest with center near y=0.5, got y=%v", box.Position.Y)
	}
	if math.Abs(box.Velocity.Y) > 0.2 {
		t.Fatalf("box should be near rest, velocity=%+v", box.Velocity)
	}
}

func TestWorldThreeBoxStackWarmStarts(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 60.0, SolverIter: 10})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})

	heights := []float64{3, 5, 7}
	boxes := make([]*RigidBody, 3)
	for i, y := range heights {
		body := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: y}, Restitution: 0, Friction: 0.5})
		body.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
		boxes[i] = body
	}

	for i := 0; i < 600; i++ {
		world.Step(1.0 / 60.0)
	}

	// Stack settles with 1-unit spacing; some residual compression is accepted.
	want := []float64{0.5, 1.5, 2.5}
	for i, box := range boxes {
		if box.Position.Y < want[i]-0.15 || box.Position.Y > want[i]+0.15 {
			t.Fatalf("box[%d] Y = %v, want near %v", i, box.Position.Y, want[i])
		}
		if math.Abs(box.Velocity.Y) > 0.4 {
			t.Fatalf("box[%d] should be near rest, velocity=%+v", i, box.Velocity)
		}
	}

	// Warm-start cache should have at least one entry per stacked contact.
	if len(world.contactCache) < 2 {
		t.Fatalf("expected warm-start cache to retain stack contacts, got %d entries", len(world.contactCache))
	}
	var nonZero int
	for _, cm := range world.contactCache {
		for i := 0; i < cm.Count; i++ {
			if cm.Points[i].NormalImpulse > 0 {
				nonZero++
			}
		}
	}
	if nonZero == 0 {
		t.Fatal("expected warm-start cache to carry nonzero normal impulses")
	}
}

func TestWorldWarmStartDisabledSkipsCache(t *testing.T) {
	world := NewWorld(WorldConfig{
		Gravity:          Vec3{Y: -10},
		FixedTimestep:    1.0 / 60.0,
		SolverIter:       8,
		DisableWarmStart: true,
	})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	box := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 2}})
	box.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	for i := 0; i < 180; i++ {
		world.Step(1.0 / 60.0)
	}

	if world.contactCache != nil && len(world.contactCache) != 0 {
		t.Fatalf("expected empty cache when warm-start disabled, got %d entries", len(world.contactCache))
	}
}

func TestWorldTwoBoxesStackOnPlane(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 60.0, SolverIter: 10})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})

	bottom := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 3}, Restitution: 0, Friction: 0.5})
	bottom.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	top := world.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 5}, Restitution: 0, Friction: 0.5})
	top.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	for i := 0; i < 480; i++ {
		world.Step(1.0 / 60.0)
	}

	if bottom.Position.Y < 0.45 || bottom.Position.Y > 0.6 {
		t.Fatalf("bottom box should rest near y=0.5, got y=%v", bottom.Position.Y)
	}
	if top.Position.Y < 1.4 || top.Position.Y > 1.65 {
		t.Fatalf("top box should stack near y=1.5, got y=%v", top.Position.Y)
	}
	if math.Abs(top.Velocity.Y) > 0.3 {
		t.Fatalf("top box should approach rest, got velocity=%+v", top.Velocity)
	}
}

func TestWorldContinuousCollisionPreventsSphereTunnelingThroughPlane(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIter: 8})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	bullet := world.AddBody(BodyConfig{
		Mass:        1,
		Position:    Vec3{Y: 1},
		Velocity:    Vec3{Y: -240},
		Restitution: 0,
	})
	bullet.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.05})

	world.Step(1.0 / 60.0)

	if bullet.Position.Y < 0.049 {
		t.Fatalf("ccd failed: bullet tunneled through plane to y=%v", bullet.Position.Y)
	}
	if bullet.Velocity.Y < -epsilon {
		t.Fatalf("ccd failed to remove inward velocity: %+v", bullet.Velocity)
	}
}

func TestWorldContinuousCollisionCanBeDisabledForColdSolverTests(t *testing.T) {
	world := NewWorld(WorldConfig{
		Gravity:       Vec3{},
		FixedTimestep: 1.0 / 60.0,
		SolverIter:    1,
		DisableCCD:    true,
	})
	world.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}})
	bullet := world.AddBody(BodyConfig{
		Mass:     1,
		Position: Vec3{Y: 1},
		Velocity: Vec3{Y: -240},
	})
	bullet.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.05})

	world.Step(1.0 / 60.0)

	if bullet.Position.Y >= 0 {
		t.Fatalf("expected disabled CCD to expose discrete tunneling baseline, got y=%v", bullet.Position.Y)
	}
}

func TestWorldRaycastFindsClosestColliderAtScale(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60.0})
	for i := 0; i < 10000; i++ {
		world.AddCollider(ColliderConfig{
			Shape:  ShapeBox,
			Offset: Vec3{X: 10 + float64(i%100), Y: float64(i / 100), Z: 0},
			Width:  0.5,
			Height: 0.5,
			Depth:  0.5,
		})
	}
	closest := world.AddCollider(ColliderConfig{
		Shape:  ShapeSphere,
		Offset: Vec3{X: 2, Y: 0, Z: 0},
		Radius: 0.25,
	})

	hit, ok := world.Raycast(Ray{Origin: Vec3{}, Direction: Vec3{X: 1}}, 0)
	if !ok {
		t.Fatal("expected ray hit")
	}
	if hit.Collider != closest {
		t.Fatalf("raycast hit collider index %d, want closest index %d", colliderIndex(hit.Collider), colliderIndex(closest))
	}
	if hit.Distance < 1.74 || hit.Distance > 1.76 {
		t.Fatalf("raycast distance = %v, want near 1.75", hit.Distance)
	}
}

func TestWorldTickRateFollowsFixedTimestep(t *testing.T) {
	cases := []struct {
		timestep float64
		want     int
	}{
		{timestep: 0.25, want: 4},
		{timestep: 1.0 / 60.0, want: 60},
		{timestep: 1.0 / 144.0, want: 144},
	}
	for _, tc := range cases {
		world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: tc.timestep, SolverIter: 1})
		if got := world.TickRate(); got != tc.want {
			t.Fatalf("TickRate() for timestep %v = %d, want %d", tc.timestep, got, tc.want)
		}
	}
	var nilWorld *World
	if got := nilWorld.TickRate(); got != 60 {
		t.Fatalf("nil World TickRate() = %d, want 60", got)
	}
}

func TestWorldTickAndSnapshotRestore(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(BodyConfig{ID: "ball", Mass: 1, Velocity: Vec3{X: 2}})

	world.Tick(nil)
	if !body.Position.Near(Vec3{X: 1}, 1e-12) {
		t.Fatalf("position after Tick = %+v", body.Position)
	}

	snapshot := world.Snapshot()
	body.Position = Vec3{X: 42}
	body.Velocity = Vec3{}
	world.Restore(snapshot)

	if !body.Position.Near(Vec3{X: 1}, 1e-12) {
		t.Fatalf("restored position = %+v", body.Position)
	}
	if !body.Velocity.Near(Vec3{X: 2}, 1e-12) {
		t.Fatalf("restored velocity = %+v", body.Velocity)
	}
}

func TestWorldTickAppliesRunnerInputCommands(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 0.5, SolverIter: 1})
	body := world.AddBody(BodyConfig{ID: "ball", Mass: 2})

	world.Tick(map[string]Input{
		"player-1": {Data: []byte(`{"type":"impulse","bodyID":"ball","impulse":{"x":4}}`)},
	})

	if !body.Velocity.Near(Vec3{X: 2}, 1e-12) {
		t.Fatalf("velocity after impulse = %+v", body.Velocity)
	}
	if !body.Position.Near(Vec3{X: 1}, 1e-12) {
		t.Fatalf("position after impulse tick = %+v", body.Position)
	}

	world.Tick(map[string]Input{
		"player-1": {Data: []byte(`[{"type":"force","bodyID":"ball","force":[4,0,0]},{"type":"torque","bodyID":"ball","torque":{"z":2}}]`)},
	})

	if !body.Velocity.Near(Vec3{X: 3}, 1e-12) {
		t.Fatalf("velocity after force = %+v", body.Velocity)
	}
	if body.AngularVelocity.Z <= 0 {
		t.Fatalf("expected torque input to affect angular velocity, got %+v", body.AngularVelocity)
	}
}

// buildRestingSpheresOnStaticFloor returns a world with count spheres resting,
// motionless, on a grid of static box colliders. Unlike the sliding scenes in
// bench_test.go, nothing here keeps moving once the stack settles, so it is
// representative of the steady state a long-running simulation spends most of
// its time in.
func buildRestingSpheresOnStaticFloor(count int) *World {
	world := NewWorld(WorldConfig{
		Gravity:          Vec3{Y: -9.81},
		FixedTimestep:    1.0 / 60.0,
		SolverIterations: 8,
		BroadPhaseCell:   2,
	})
	side := int(math.Ceil(math.Sqrt(float64(count))))
	for x := 0; x < side; x++ {
		for z := 0; z < side; z++ {
			world.AddCollider(ColliderConfig{
				Shape:  ShapeBox,
				Offset: Vec3{X: float64(x) * 1.5, Y: -0.5, Z: float64(z) * 1.5},
				Width:  1.5, Height: 1, Depth: 1.5,
			})
		}
	}
	for i := 0; i < count; i++ {
		x := float64(i%side) * 1.5
		z := float64(i/side) * 1.5
		body := world.AddBody(BodyConfig{
			Mass: 1, Position: Vec3{X: x, Y: 0.55, Z: z}, Friction: 0.6,
		})
		body.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
	}
	return world
}

// TestStepFixedIsAllocFreeInSteadyState pins the zero-allocation contract for
// World.StepFixed: once a scene has settled into a repeating contact set, a
// further step must not allocate. This guards the contact-cache pool and
// broadphase scratch buffers against a regression back to the old per-body,
// per-step allocation.
func TestStepFixedIsAllocFreeInSteadyState(t *testing.T) {
	world := buildRestingSpheresOnStaticFloor(200)
	// Settle the stack: warm the contact cache, fill the broadphase grid, and
	// let every body come to rest.
	for i := 0; i < 180; i++ {
		world.StepFixed()
	}

	allocs := testing.AllocsPerRun(50, func() {
		world.StepFixed()
	})
	if allocs != 0 {
		t.Fatalf("StepFixed allocated %.2f allocs/op once the scene settled, want 0", allocs)
	}
}

func TestWorldStepTerminatesAtTinyFixedTimestep(t *testing.T) {
	world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1e-9})
	if steps := world.Step(1e-9); steps != 1 {
		t.Fatalf("Step(1e-9) at dt=1e-9 ran %d steps, want 1", steps)
	}
	if steps := world.Step(0); steps != 0 {
		t.Fatalf("Step(0) ran %d steps, want 0", steps)
	}
	if steps := world.Step(1e-9); steps != 1 {
		t.Fatalf("second Step(1e-9) ran %d steps, want 1", steps)
	}

	half := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1e-9})
	if steps := half.Step(5e-10); steps != 0 {
		t.Fatalf("first half-period ran %d steps, want 0", steps)
	}
	if steps := half.Step(5e-10); steps != 1 {
		t.Fatalf("second half-period ran %d steps, want 1 total", steps)
	}
}
