package animgraph

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"
)

func TestInertializerSnapshotBinaryReplayParity(t *testing.T) {
	skel, err := NewSkeleton([]BoneDef{
		{Name: "root", Parent: -1},
		{Name: "child", Parent: 0, Translation: [3]float64{0, 1, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}

	prevT := [][3]float64{{0.1, 0.9, -0.2}, {0.2, 0.1, 0.0}}
	currT := [][3]float64{{0.2, 1.0, -0.1}, {0.25, 0.15, 0.05}}
	incomingT := [][3]float64{{-0.1, 1.1, 0.2}, {-0.2, 0.05, 0.1}}
	nextT := [][3]float64{{-0.05, 1.15, 0.25}, {-0.15, 0.0, 0.15}}
	rotation := func(angle float64) [4]float64 {
		return quatAxisAngle([3]float64{0, 1, 0}, angle)
	}
	prevR := [][4]float64{rotation(-0.2), rotation(0.1)}
	currR := [][4]float64{rotation(-0.1), rotation(0.2)}
	incomingR := [][4]float64{rotation(0.3), rotation(-0.15)}
	nextR := [][4]float64{rotation(0.4), rotation(-0.25)}

	original := NewInertializer(len(currT))
	original.TriggerTransition(prevT, currT, incomingT, nextT, prevR, currR, incomingR, nextR, 0.1, 0.12, 0.45)
	originalPose := NewWorldPose(skel)
	original.Apply(originalPose, incomingT, incomingR, 0.025)
	original.Apply(originalPose, incomingT, incomingR, 0.035)

	snapshot := original.Snapshot()
	encoded, err := snapshot.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	encodedAgain, err := snapshot.MarshalBinary()
	if err != nil {
		t.Fatalf("second MarshalBinary: %v", err)
	}
	if !bytes.Equal(encoded, encodedAgain) {
		t.Fatal("marshaling the same snapshot produced different bytes")
	}

	var decoded InertializerSnapshot
	if err := decoded.UnmarshalBinary(encoded); err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}
	reencoded, err := decoded.MarshalBinary()
	if err != nil {
		t.Fatalf("re-marshal decoded snapshot: %v", err)
	}
	if !bytes.Equal(encoded, reencoded) {
		t.Fatal("binary snapshot round trip changed its bytes")
	}

	restored := NewInertializer(len(currT))
	if err := restored.Restore(decoded); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	restoredPose := NewWorldPose(skel)
	frames := []struct {
		translation [][3]float64
		rotation    [][4]float64
	}{
		{[][3]float64{{-0.08, 1.12, 0.23}, {-0.17, 0.04, 0.12}}, [][4]float64{rotation(0.32), rotation(-0.17)}},
		{[][3]float64{{-0.06, 1.14, 0.26}, {-0.14, 0.03, 0.16}}, [][4]float64{rotation(0.35), rotation(-0.2)}},
		{[][3]float64{{-0.04, 1.16, 0.29}, {-0.11, 0.02, 0.2}}, [][4]float64{rotation(0.38), rotation(-0.23)}},
		{[][3]float64{{-0.02, 1.18, 0.32}, {-0.08, 0.01, 0.24}}, [][4]float64{rotation(0.41), rotation(-0.26)}},
		{[][3]float64{{0, 1.2, 0.35}, {-0.05, 0, 0.28}}, [][4]float64{rotation(0.44), rotation(-0.29)}},
	}
	for frameIndex, frame := range frames {
		original.Apply(originalPose, frame.translation, frame.rotation, 0.037)
		restored.Apply(restoredPose, frame.translation, frame.rotation, 0.037)
		assertInertializerPoseBitsEqual(t, frameIndex, originalPose, restoredPose)
	}
}

func TestInertializerSnapshotValidatesVersionAndBoneCount(t *testing.T) {
	in := NewInertializer(2)
	encoded, err := in.Snapshot().MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}

	wrongVersion := append([]byte(nil), encoded...)
	binary.LittleEndian.PutUint16(wrongVersion[4:6], 2)
	var decoded InertializerSnapshot
	if err := decoded.UnmarshalBinary(wrongVersion); err == nil {
		t.Fatal("UnmarshalBinary accepted an unsupported version")
	}

	wrongCount := append([]byte(nil), encoded...)
	binary.LittleEndian.PutUint32(wrongCount[6:10], 3)
	if err := decoded.UnmarshalBinary(wrongCount); err == nil {
		t.Fatal("UnmarshalBinary accepted a payload with a mismatched bone count")
	}
	if err := NewInertializer(1).Restore(in.Snapshot()); err == nil {
		t.Fatal("Restore accepted a snapshot with a mismatched bone count")
	}
}

func assertInertializerPoseBitsEqual(t *testing.T, frame int, a, b *WorldPose) {
	t.Helper()
	for bone := range a.localT {
		for axis := 0; axis < 3; axis++ {
			assertInertializerFloatBitsEqual(t, frame, "local translation", bone, axis, a.localT[bone][axis], b.localT[bone][axis])
		}
		for axis := 0; axis < 4; axis++ {
			assertInertializerFloatBitsEqual(t, frame, "local rotation", bone, axis, a.localR[bone][axis], b.localR[bone][axis])
			assertInertializerFloatBitsEqual(t, frame, "world rotation", bone, axis, a.worldRot[bone][axis], b.worldRot[bone][axis])
		}
		for element := 0; element < 16; element++ {
			assertInertializerFloatBitsEqual(t, frame, "world matrix", bone, element, a.world[bone][element], b.world[bone][element])
		}
	}
}

func assertInertializerFloatBitsEqual(t *testing.T, frame int, field string, bone, element int, a, b float64) {
	t.Helper()
	if math.Float64bits(a) != math.Float64bits(b) {
		t.Fatalf("frame %d bone %d %s[%d] differs: %v versus %v", frame, bone, field, element, a, b)
	}
}
