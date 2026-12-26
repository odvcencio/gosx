package physics

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestActiveRagdollCaptureStateIntoMatchesIndependentSnapshots(t *testing.T) {
	rag := newCaptureStateIntoRagdoll(t, len(HumanoidRagdollSpec(Vec3{Y: 2}).Bones))
	populateCaptureStateIntoRagdoll(rag)

	retained := rag.CaptureState()
	retainedBits := ragdollStateBits(t, retained)
	var first, second RagdollState
	rag.CaptureStateInto(&first)
	rag.CaptureStateInto(&second)
	assertRagdollStateBitsEqual(t, first, retained)
	assertRagdollStateBitsEqual(t, second, retained)
	if &first.Bodies[0] == &second.Bodies[0] || &first.Joints[0] == &second.Joints[0] {
		t.Fatal("distinct destinations share backing storage")
	}

	first.Bodies[0].Position.X++
	first.Joints[0].LastTorque.Y++
	assertRagdollStateBitsEqual(t, second, retained)
	if !bytes.Equal(ragdollStateBits(t, retained), retainedBits) {
		t.Fatal("destination mutation changed retained CaptureState snapshot")
	}

	bodyStorage, jointStorage := &second.Bodies[0], &second.Joints[0]
	rag.Strength = 0.37
	rag.Bones[0].Position = Vec3{X: -12.5, Y: 8.25, Z: 0.125}
	rag.Bones[0].force = Vec3{X: 1, Y: -2, Z: 3}
	rag.Joints[0].TargetLocal = Quat{X: 0.1, Y: -0.2, Z: 0.3, W: 0.9}
	rag.Joints[0].LastTorque = Vec3{X: -4, Y: 5, Z: -6}
	rag.CaptureStateInto(&second)
	assertRagdollStateBitsEqual(t, second, rag.CaptureState())
	if &second.Bodies[0] != bodyStorage || &second.Joints[0] != jointStorage {
		t.Fatal("same-sized capture did not reuse destination backing storage")
	}
	if !bytes.Equal(ragdollStateBits(t, retained), retainedBits) {
		t.Fatal("source mutation changed retained CaptureState snapshot")
	}
}

func TestActiveRagdollCaptureStateIntoResizesAndClearsMissingBodies(t *testing.T) {
	fullCount := len(HumanoidRagdollSpec(Vec3{Y: 2}).Bones)
	full := newCaptureStateIntoRagdoll(t, fullCount)
	populateCaptureStateIntoRagdoll(full)
	short := newCaptureStateIntoRagdoll(t, 1)
	populateCaptureStateIntoRagdoll(short)

	var dst RagdollState
	full.CaptureStateInto(&dst)
	fullBodyStorage := &dst.Bodies[0]
	full.Joints[0].LastTorque = Vec3{X: 91, Y: 92, Z: 93}
	short.CaptureStateInto(&dst)
	assertRagdollStateBitsEqual(t, dst, short.CaptureState())
	if len(dst.Bodies) != 1 || len(dst.Joints) != len(short.Joints) {
		t.Fatalf("short capture has %d bodies and %d joints, want %d and %d", len(dst.Bodies), len(dst.Joints), len(short.Bones), len(short.Joints))
	}

	full.Bones[1] = nil
	full.CaptureStateInto(&dst)
	wantMissing := full.CaptureState()
	assertRagdollStateBitsEqual(t, dst, wantMissing)
	if wantMissing.Bodies[1] != (RagdollBodyState{}) {
		t.Fatalf("missing body retained stale state: %+v", wantMissing.Bodies[1])
	}
	if len(dst.Bodies) != fullCount || &dst.Bodies[0] != fullBodyStorage {
		t.Fatalf("long capture did not restore full-sized reusable body storage: len=%d", len(dst.Bodies))
	}
}

func TestActiveRagdollCaptureStateIntoNilAndNoAllocations(t *testing.T) {
	rag := newCaptureStateIntoRagdoll(t, len(HumanoidRagdollSpec(Vec3{Y: 2}).Bones))
	populateCaptureStateIntoRagdoll(rag)
	var dst RagdollState
	rag.CaptureStateInto(&dst)

	var nilRagdoll *ActiveRagdoll
	nilRagdoll.CaptureStateInto(&dst)
	if dst.Strength != 0 || len(dst.Bodies) != 0 || len(dst.Joints) != 0 {
		t.Fatalf("nil ragdoll did not empty destination: %+v", dst)
	}
	rag.CaptureStateInto(nil)
	nilRagdoll.CaptureStateInto(nil)

	rag.CaptureStateInto(&dst)
	if allocs := testing.AllocsPerRun(100, func() { rag.CaptureStateInto(&dst) }); allocs != 0 {
		t.Fatalf("steady-state CaptureStateInto allocated %.1f times per call", allocs)
	}
}

func newCaptureStateIntoRagdoll(t *testing.T, boneCount int) *ActiveRagdoll {
	t.Helper()
	spec := HumanoidRagdollSpec(Vec3{Y: 2})
	if boneCount < 0 || boneCount > len(spec.Bones) {
		t.Fatalf("invalid test ragdoll bone count %d", boneCount)
	}
	spec.Bones = spec.Bones[:boneCount]
	world := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
	rag, err := NewActiveRagdoll(world, spec)
	if err != nil {
		t.Fatalf("NewActiveRagdoll: %v", err)
	}
	return rag
}

func populateCaptureStateIntoRagdoll(rag *ActiveRagdoll) {
	rag.Strength = 0.73
	for i, body := range rag.Bones {
		if body == nil {
			continue
		}
		n := float64(i + 1)
		body.Position = Vec3{X: n + 0.1, Y: n + 0.2, Z: n + 0.3}
		body.Rotation = Quat{X: n + 0.4, Y: n + 0.5, Z: n + 0.6, W: n + 0.7}
		body.Velocity = Vec3{X: n + 0.8, Y: n + 0.9, Z: n + 1.0}
		body.AngularVelocity = Vec3{X: n + 1.1, Y: n + 1.2, Z: n + 1.3}
		body.force = Vec3{X: n + 1.4, Y: n + 1.5, Z: n + 1.6}
		body.torque = Vec3{X: n + 1.7, Y: n + 1.8, Z: n + 1.9}
		body.sleepTimer = n + 2.0
		body.sleeping = i%2 == 0
	}
	for i, joint := range rag.Joints {
		n := float64(i + 1)
		joint.TargetLocal = Quat{X: n + 0.1, Y: n + 0.2, Z: n + 0.3, W: n + 0.4}
		joint.TargetAngularVel = Vec3{X: n + 0.5, Y: n + 0.6, Z: n + 0.7}
		joint.Stiffness = n + 0.8
		joint.Damping = n + 0.9
		joint.MaxTorque = n + 1.0
		joint.Weight = n + 1.1
		joint.LastTorque = Vec3{X: n + 1.2, Y: n + 1.3, Z: n + 1.4}
	}
}

func assertRagdollStateBitsEqual(t *testing.T, got, want RagdollState) {
	t.Helper()
	gotBits, wantBits := ragdollStateBits(t, got), ragdollStateBits(t, want)
	if !bytes.Equal(gotBits, wantBits) {
		t.Fatalf("ragdoll state differs bitwise:\n got %x\nwant %x", gotBits, wantBits)
	}
}

func ragdollStateBits(t *testing.T, state RagdollState) []byte {
	t.Helper()
	var encoded bytes.Buffer
	write := func(value any) {
		t.Helper()
		if err := binary.Write(&encoded, binary.LittleEndian, value); err != nil {
			t.Fatalf("encode ragdoll state: %v", err)
		}
	}
	write(state.Strength)
	write(uint64(len(state.Bodies)))
	for _, body := range state.Bodies {
		write(body)
	}
	write(uint64(len(state.Joints)))
	for _, joint := range state.Joints {
		write(joint)
	}
	return encoded.Bytes()
}
