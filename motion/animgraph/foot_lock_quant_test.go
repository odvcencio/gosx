package animgraph

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestQuantizedMotionDatabaseRoundTrip(t *testing.T) {
	db := rawMotionFixture(24, true, func(i int) float64 { return float64(float64(i) * 0.01) }, true)
	if err := db.ComputeFeatureStats(); err != nil {
		t.Fatal(err)
	}
	encoded, err := MarshalQuantizedMotionDatabase(db)
	if err != nil {
		t.Fatal(err)
	}
	if got := binary.LittleEndian.Uint32(encoded[4:8]); got != motionDBQuantizedVersion {
		t.Fatalf("quantized version = %d, want %d", got, motionDBQuantizedVersion)
	}
	decoded, err := UnmarshalQuantizedMotionDatabase(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.SampleRate != db.SampleRate || len(decoded.Frames) != len(db.Frames) || len(decoded.Clips) != len(db.Clips) {
		t.Fatalf("round-trip metadata mismatch: %#v", decoded)
	}
	if decoded.Clips[0].Name != db.Clips[0].Name || decoded.Clips[0].Loop != db.Clips[0].Loop || decoded.Clips[0].FrameCount != db.Clips[0].FrameCount {
		t.Fatalf("round-trip clip mismatch: got %#v, want %#v", decoded.Clips[0], db.Clips[0])
	}
	for i, want := range db.TrajectoryHorizons {
		assertQuantizedNear(t, "horizon", i, decoded.TrajectoryHorizons[i], want)
	}
	for i, want := range db.FeatureMean {
		assertQuantizedNear(t, "feature mean", i, decoded.FeatureMean[i], want)
	}
	for i, want := range db.FeatureInvStd {
		assertQuantizedNear(t, "feature inverse std", i, decoded.FeatureInvStd[i], want)
	}
	for i, want := range db.Features {
		assertQuantizedNear(t, "feature", i, decoded.Features[i], want)
	}
	for i := range db.Frames {
		want, got := db.Frames[i], decoded.Frames[i]
		if got.ClipIndex != want.ClipIndex {
			t.Fatalf("frame %d clip index = %d, want %d", i, got.ClipIndex, want.ClipIndex)
		}
		assertQuantizedNear(t, "frame time", i, got.Time, want.Time)
		assertQuantizedNear(t, "root yaw", i, got.RootDeltaYaw, want.RootDeltaYaw)
		for k := range want.RootDeltaPos {
			assertQuantizedNear(t, "root delta position", i*3+k, got.RootDeltaPos[k], want.RootDeltaPos[k])
		}
		for j := range want.TrajPos {
			for k := range want.TrajPos[j] {
				assertQuantizedNear(t, "trajectory position", i*4+j*2+k, got.TrajPos[j][k], want.TrajPos[j][k])
				assertQuantizedNear(t, "trajectory direction", i*4+j*2+k, got.TrajDir[j][k], want.TrajDir[j][k])
			}
		}
		for j := range want.BonePos {
			for k := range want.BonePos[j] {
				assertQuantizedNear(t, "bone position", i*3+k, got.BonePos[j][k], want.BonePos[j][k])
				assertQuantizedNear(t, "bone velocity", i*3+k, got.BoneVel[j][k], want.BoneVel[j][k])
			}
		}
		for j := range want.LocalT {
			for k := range want.LocalT[j] {
				assertQuantizedNear(t, "local translation", i*3+k, got.LocalT[j][k], want.LocalT[j][k])
			}
			for k := range want.LocalR[j] {
				assertQuantizedNear(t, "local rotation", i*4+k, got.LocalR[j][k], want.LocalR[j][k])
			}
		}
	}

	floatEncoded, err := db.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	if got := binary.LittleEndian.Uint32(floatEncoded[4:8]); got != motionDBVersion {
		t.Fatalf("existing codec version changed to %d", got)
	}
	if _, err := UnmarshalQuantizedMotionDatabase(floatEncoded); err == nil {
		t.Fatal("quantized decoder accepted the float64 codec")
	}
	if _, err := UnmarshalMotionDatabase(encoded); err == nil {
		t.Fatal("float64 decoder accepted the quantized codec")
	}
}

func TestQuantizedMotionDatabaseRejectsMalformedData(t *testing.T) {
	db := rawMotionFixture(2, false, func(i int) float64 { return float64(i) }, false)
	encoded, err := MarshalQuantizedMotionDatabase(db)
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{nil, encoded[:len(encoded)-1], append(append([]byte(nil), encoded...), 0)} {
		if _, err := UnmarshalQuantizedMotionDatabase(data); err == nil {
			t.Fatal("decoder accepted malformed quantized data")
		}
	}
	badVersion := append([]byte(nil), encoded...)
	binary.LittleEndian.PutUint32(badVersion[4:8], motionDBVersion)
	if _, err := UnmarshalQuantizedMotionDatabase(badVersion); err == nil {
		t.Fatal("decoder accepted the float64 format version")
	}
	badRange := append([]byte(nil), encoded...)
	// Header counts are followed by the one-value SampleRate range.
	binary.LittleEndian.PutUint64(badRange[32:40], math.Float64bits(4))
	binary.LittleEndian.PutUint64(badRange[40:48], math.Float64bits(2))
	if _, err := UnmarshalQuantizedMotionDatabase(badRange); err == nil {
		t.Fatal("decoder accepted an inverted quantization range")
	}
}

func assertQuantizedNear(t *testing.T, field string, index int, got, want float64) {
	t.Helper()
	if math.Abs(got-want) > 0.0005 {
		t.Fatalf("%s[%d] = %.9g, want %.9g (error %.9g)", field, index, got, want, math.Abs(got-want))
	}
}

func TestFootLockerPinsStanceAndSmoothlyReleases(t *testing.T) {
	locker := NewFootLocker(FootLockConfig{ContactThreshold: 0.5, ReleaseDuration: 1, MaxStride: 10})
	anchor := [3]float64{1, 2, 3}
	if got := locker.Update(anchor, 1, 0.016); got != anchor {
		t.Fatalf("initial contact output = %v, want %v", got, anchor)
	}
	moved := [3]float64{1.2, 2, 3}
	if got := locker.Update(moved, 1, 0.016); got != anchor {
		t.Fatalf("stance output = %v, want pinned anchor %v", got, anchor)
	}
	if !locker.Locked() || locker.Anchor() != anchor {
		t.Fatalf("expected active anchor %v", anchor)
	}
	if got := locker.Update([3]float64{2, 2, 3}, 0, 0); got != anchor {
		t.Fatalf("release start jumped to %v, want %v", got, anchor)
	}
	mid := locker.Update([3]float64{2, 2, 3}, 0, 0.5)
	if mid != ([3]float64{1.5, 2, 3}) {
		t.Fatalf("halfway release = %v, want [1.5 2 3]", mid)
	}
	end := locker.Update([3]float64{2, 2, 3}, 0, 0.5)
	if end != ([3]float64{2, 2, 3}) || locker.Locked() {
		t.Fatalf("completed release = %v, locked=%v", end, locker.Locked())
	}
}

func TestFootLockerStrideClampAndRecontact(t *testing.T) {
	locker := NewFootLocker(FootLockConfig{ContactThreshold: 0.5, ReleaseDuration: 1, MaxStride: 0.25})
	locker.Update([3]float64{}, 1, 0)
	clamped := locker.Update([3]float64{1, 0, 0}, 1, 0)
	if clamped != ([3]float64{0.75, 0, 0}) {
		t.Fatalf("stride-clamped position = %v, want [0.75 0 0]", clamped)
	}
	if correction := 1 - clamped[0]; correction > 0.2500000001 {
		t.Fatalf("anchor correction %g exceeds max stride", correction)
	}
	locker.Update([3]float64{1, 0, 0}, 0, 0.25)
	beforeRecontact := locker.lastOutput
	afterRecontact := locker.Update([3]float64{1, 0, 0}, 1, 0)
	if afterRecontact != beforeRecontact {
		t.Fatalf("recontact jumped from %v to %v", beforeRecontact, afterRecontact)
	}
	if !locker.Locked() || locker.Anchor() != beforeRecontact {
		t.Fatalf("recontact did not capture current output: anchor %v, want %v", locker.Anchor(), beforeRecontact)
	}
}

func TestFootLockerResetAndDeterministicReplay(t *testing.T) {
	config := FootLockConfig{ContactThreshold: 0.4, ReleaseDuration: 0.3, MaxStride: 0.5}
	first, second := NewFootLocker(config), NewFootLocker(config)
	positions := [][3]float64{{0, 0, 0}, {0.1, 0, 0}, {0.2, 0, 0}, {0.4, 0, 0}, {0.5, 0, 0}}
	contacts := []float64{0.8, 0.8, 0.1, 0.1, 0.1}
	for i := range positions {
		a := first.Update(positions[i], contacts[i], 0.1)
		b := second.Update(positions[i], contacts[i], 0.1)
		if a != b {
			t.Fatalf("replay diverged at %d: %v != %v", i, a, b)
		}
	}
	first.Reset()
	if first.Locked() || first.Anchor() != ([3]float64{}) {
		t.Fatalf("Reset left stale lock state: locked=%v anchor=%v", first.Locked(), first.Anchor())
	}
}
