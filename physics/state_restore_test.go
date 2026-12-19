package physics

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"math/rand"
	"testing"
)

// A restore must reproduce the world that wrote the snapshot bit for bit, or
// rollback netcode drifts. Tumbling bodies make the rotations non-trivial.
func TestRestoreIsBitExactForRotatingBodies(t *testing.T) {
	build := func() *World {
		w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60, DisableWarmStart: true})
		w.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 20, Height: 1, Depth: 20, Offset: Vec3{Y: -0.5}})
		for i := 0; i < 4; i++ {
			b := w.AddBody(BodyConfig{Mass: 1, Friction: 0.5, Position: Vec3{X: float64(i) * 0.3, Y: 0.6 + float64(i)*1.1},
				AngularVelocity: Vec3{X: 1, Z: float64(i)}})
			b.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
		}
		return w
	}
	original := build()
	var snapshot []byte
	for i := 0; i < 240; i++ {
		if i == 120 {
			snapshot = original.Snapshot()
		}
		original.StepFixed()
	}
	restored := build()
	restored.Restore(snapshot)
	for i := 120; i < 240; i++ {
		restored.StepFixed()
	}
	want, _ := json.Marshal(original.StateSnapshot())
	got, _ := json.Marshal(restored.StateSnapshot())
	if string(got) != string(want) {
		t.Fatalf("restored world drifted from the original:\n got %s\nwant %s", got, want)
	}

	// A hand-written, non-unit rotation is still normalized.
	restored.ApplyState(WorldState{Bodies: []BodyState{{Index: 1 + 1, Rotation: Quat{W: 2}}}})
	if r := restored.bodies[1].Rotation; r != IdentityQuat() {
		t.Fatalf("non-unit rotation restored as %+v", r)
	}
}

// ApplyState must hand back a snapshot rotation with the same bits.
// Renormalizing a unit quaternion changes its last bit about one time in
// thirty, so 200 random rotations catch a restore that renormalizes.
func TestApplyStateKeepsRotationBits(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60})
	state := WorldState{}
	for i := 0; i < 200; i++ {
		body := w.AddBody(BodyConfig{Mass: 1})
		q := QuatFromAxisAngle(Vec3{X: rng.Float64() - 0.5, Y: rng.Float64() - 0.5, Z: rng.Float64() - 0.5}, rng.Float64()*6)
		q = q.Mul(QuatFromAxisAngle(Vec3{X: 1}, 0.01)).Normalize()
		state.Bodies = append(state.Bodies, BodyState{Index: body.index, Rotation: q})
	}
	w.ApplyState(state)
	for i, item := range state.Bodies {
		got := w.bodies[i].Rotation
		if math.Float64bits(got.X) != math.Float64bits(item.Rotation.X) || math.Float64bits(got.Y) != math.Float64bits(item.Rotation.Y) ||
			math.Float64bits(got.Z) != math.Float64bits(item.Rotation.Z) || math.Float64bits(got.W) != math.Float64bits(item.Rotation.W) {
			t.Fatalf("body %d: restored rotation %+v, snapshot %+v", i, got, item.Rotation)
		}
	}
}

func TestRestoreIsBitExactWithWarmStartSleepAndConstraints(t *testing.T) {
	runScenario := func(disableSleep bool) (*World, []byte) {
		cfg := WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60}
		w := NewWorld(cfg)
		w.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 30, Height: 1, Depth: 30, Offset: Vec3{Y: -0.5}})

		b1 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.6, CanSleep: !disableSleep, Position: Vec3{X: 0, Y: 0.52, Z: 0}})
		b1.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
		b2 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.6, CanSleep: !disableSleep, Position: Vec3{X: 0.05, Y: 1.54, Z: 0}})
		b2.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
		b3 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.4, Position: Vec3{X: 3, Y: 4, Z: 0}, AngularVelocity: Vec3{Z: 0.4}})
		b3.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 0.8, Depth: 0.8})
		b4 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.4, Position: Vec3{X: 4.5, Y: 4, Z: 0}})
		b4.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 0.8, Depth: 0.8})
		b5 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.4, Position: Vec3{X: 6.0, Y: 4, Z: 0}})
		b5.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 0.8, Depth: 0.8})
		b6 := w.AddBody(BodyConfig{Mass: 1, Friction: 0.4, Position: Vec3{X: 7.2, Y: 4, Z: 0}})
		b6.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.8, Height: 0.8, Depth: 0.8})

		w.AddConstraint(&DistanceConstraint{BodyA: b3, BodyB: b4, TargetDistance: 1.5})
		w.AddConstraint(&PointConstraint{BodyA: b4, BodyB: b5, AttachA: Vec3{X: 0.75}, AttachB: Vec3{X: -0.75}})
		w.AddConstraint(&HingeConstraint{BodyA: b3, BodyB: b5, AttachA: Vec3{X: 1.5}, AttachB: Vec3{X: -1.5}, AxisA: Vec3{Z: 1}, AxisB: Vec3{Z: 1}, MotorEnabled: true, MotorSpeed: 1.5, LimitEnabled: true, LowerLimit: -0.8, UpperLimit: 0.8})
		w.AddConstraint(&FixedConstraint{BodyA: b5, BodyB: b6, AttachA: Vec3{X: 0.6}, AttachB: Vec3{X: -0.6}})
		return w, nil
	}

	// Build baseline world, advance past sleep + warm-start buildup, checkpoint, advance further,
	// THEN roll back in-place on the SAME World (the exact rollback netcode failure mode).
	w, _ := runScenario(false)
	var checkpoint []byte
	var expectedEnd []byte
	for i := 0; i < 240; i++ {
		if i == 120 {
			b2 := w.bodies[1]
			b2.ApplyForce(Vec3{X: 0.2, Y: 0.1})
			checkpoint = w.Snapshot()
		}
		w.StepFixed()
	}
	expectedEnd, _ = json.Marshal(w.StateSnapshot())

	// Perturb future steps on the same world and then roll back in-place.
	w.bodies[0].ApplyForce(Vec3{X: 500, Y: 800, Z: -300})
	for i := 0; i < 30; i++ {
		w.StepFixed()
	}
	w.Restore(checkpoint)
	for i := 120; i < 240; i++ {
		w.StepFixed()
	}
	gotEnd, _ := json.Marshal(w.StateSnapshot())
	if string(gotEnd) != string(expectedEnd) {
		t.Fatalf("in-place warm-start/sleep/constraint rollback drifted:\n got %s\nwant %s", gotEnd, expectedEnd)
	}
}

func TestDynamicCCDStateAndBinarySnapshots(t *testing.T) {
	for _, withBody := range []bool{false, true} {
		w := NewWorld(WorldConfig{})
		if withBody {
			w.AddBody(BodyConfig{Mass: 1})
		}
		for _, enabled := range []bool{false, true} {
			w.SetDynamicCCD(enabled)
			snapshot := w.Snapshot()
			raw, err := w.MarshalBinary()
			if err != nil || len(raw) != w.BinarySize() {
				t.Fatalf("binary length %d, want %d, err %v", len(raw), w.BinarySize(), err)
			}
			version := binary.LittleEndian.Uint32(raw[4:8])
			if enabled && version != 3 || !enabled && version != 2 {
				t.Fatalf("dynamicCCD=%t wrote v%d", enabled, version)
			}
			for _, data := range [][]byte{snapshot, raw} {
				w.SetDynamicCCD(!enabled)
				w.Restore(data)
				if w.DynamicCCD() != enabled {
					t.Fatalf("restoring %.4q with body=%t: want CCD %t", data, withBody, enabled)
				}
			}
			if enabled {
				raw[binaryHeaderSize] = 2
				if err := w.UnmarshalBinary(raw); err == nil {
					t.Fatal("unknown flags accepted")
				}
			}
		}
	}
}
