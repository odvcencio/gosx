package physics

import (
	"math"
	"testing"
)

func directorActor(id int, x float64, tracking bool) RagdollActorConfig {
	spec := HumanoidRagdollSpec(Vec3{X: x, Y: 1.1})
	spec.Strength = 0.72
	return RagdollActorConfig{
		ID:        id,
		Spec:      spec,
		Anchor:    Vec3{X: x},
		AnchorCap: 0.26,
		Tracking:  tracking,
		Hit: RagdollHit{
			Impulse: Vec3{X: 220, Y: -30, Z: 60},
			Bone:    1, Point: Vec3{X: x, Y: 1.2}, HasPoint: true, Spin: 0.18,
		},
	}
}

func newTestDirector(t *testing.T, ids ...int) *RagdollDirector {
	t.Helper()
	d := NewRagdollDirector(RagdollDirectorConfig{})
	for i, id := range ids {
		if err := d.AddActor(directorActor(id, float64(i)*1.5, false)); err != nil {
			t.Fatal(err)
		}
	}
	return d
}

func TestRagdollDirectorSnapshotRestoreIsBitExact(t *testing.T) {
	d := newTestDirector(t, 3, 7)
	for i := 0; i < 20; i++ {
		d.Step(1.0 / 30.0)
	}
	d.Record(20)
	saved := d.Digest()
	for i := 0; i < 30; i++ {
		d.Step(1.0 / 30.0)
	}
	want := d.Digest()
	if want == saved {
		t.Fatal("director did not advance")
	}
	if !d.RestoreKey(20) {
		t.Fatal("RestoreKey(20) failed")
	}
	if got := d.Digest(); got != saved {
		t.Fatalf("digest after restore = %x, want %x", got, saved)
	}
	for i := 0; i < 30; i++ {
		d.Step(1.0 / 30.0)
	}
	if got := d.Digest(); got != want {
		t.Fatalf("replayed digest = %x, want %x", got, want)
	}
}

func TestRagdollDirectorRestoreRebuildsActorSet(t *testing.T) {
	a := newTestDirector(t, 1, 2)
	for i := 0; i < 15; i++ {
		a.Step(1.0 / 30.0)
	}
	st := a.Capture()
	for i := 0; i < 10; i++ {
		a.Step(1.0 / 30.0)
	}
	want := a.Digest()

	b := newTestDirector(t, 9) // different actor set
	b.Step(1.0 / 30.0)
	if err := b.Restore(st); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		b.Step(1.0 / 30.0)
	}
	if got := b.Digest(); got != want {
		t.Fatalf("rebuilt director digest = %x, want %x", got, want)
	}
}

func TestRagdollDirectorTwoRunsMatch(t *testing.T) {
	run := func() uint64 {
		d := newTestDirector(t, 1, 2, 3)
		for i := 0; i < 40; i++ {
			d.Step(1.0 / 30.0)
		}
		return d.Digest()
	}
	if a, b := run(), run(); a != b {
		t.Fatalf("digests differ: %x vs %x", a, b)
	}
}

func TestRagdollBlendWeights(t *testing.T) {
	b := DefaultRagdollBlend()
	if got := b.Weight(0, false, 0); math.Abs(got-b.Floor) > 1e-12 {
		t.Fatalf("weight at hit = %v, want floor %v", got, b.Floor)
	}
	if got := b.Weight(b.RampIn, false, 0); math.Abs(got-b.Max) > 1e-12 {
		t.Fatalf("weight after ramp = %v, want max %v", got, b.Max)
	}
	mid := b.Weight(b.RampIn/2, false, 0)
	if mid <= b.Floor || mid >= b.Max {
		t.Fatalf("mid-ramp weight %v not between %v and %v", mid, b.Floor, b.Max)
	}
	half := b.Weight(1, true, b.RiseFade/2)
	if math.Abs(half-b.Max/2) > 1e-9 { // smoothstep(0.5) = 0.5
		t.Fatalf("half-recovery weight = %v, want %v", half, b.Max/2)
	}
	if got := b.Weight(1, true, b.RiseFade); got != 0 {
		t.Fatalf("recovered weight = %v, want 0", got)
	}
}

func TestRagdollToneStrength(t *testing.T) {
	tone := DefaultRagdollTone()
	if got := tone.Strength(0, false, 0, 0.25); math.Abs(got-0.72) > 1e-12 {
		t.Fatalf("brace strength = %v, want 0.72", got)
	}
	yield := tone.Strength(0.28, false, 0, 0.25)
	if math.Abs(yield-0.22) > 1e-12 {
		t.Fatalf("yield strength = %v, want 0.22", yield)
	}
	if got := tone.Strength(0.28, true, 0.25, 0.25); math.Abs(got-0.57) > 1e-12 {
		t.Fatalf("recovery strength = %v, want 0.57", got)
	}
	if got := tone.Strength(5, false, 0, 0.25); got < tone.Min || got > tone.Max {
		t.Fatalf("strength %v outside [%v, %v]", got, tone.Min, tone.Max)
	}
}

func TestRagdollDirectorTrackingThenHitThenRecovery(t *testing.T) {
	d := NewRagdollDirector(RagdollDirectorConfig{})
	if err := d.AddActor(directorActor(5, 0, true)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		d.Step(1.0 / 30.0)
	}
	if d.Physical(5) || d.Weight(5) != 0 || d.Age(5) != 0 {
		t.Fatalf("tracking actor: physical=%v weight=%v age=%v", d.Physical(5), d.Weight(5), d.Age(5))
	}
	if !d.Hit(5, directorActor(5, 0, false).Hit) || !d.Physical(5) {
		t.Fatal("Hit did not send the actor physical")
	}
	d.Step(1.0 / 30.0)
	if w := d.Weight(5); w <= 0.18 {
		t.Fatalf("weight after one step = %v, want above floor", w)
	}
	for i := 0; i < 20; i++ {
		d.Step(1.0 / 30.0)
	}
	if got, max := d.Weight(5), DefaultRagdollBlend().Max; math.Abs(got-max) > 1e-9 {
		t.Fatalf("settled weight = %v, want %v", got, max)
	}
	if d.Recovered(5) {
		t.Fatal("recovered before recovery began")
	}
	d.BeginRecovery(5)
	steps := 0
	for !d.Recovered(5) && steps < 100 {
		d.Step(1.0 / 60.0)
		steps++
	}
	// RiseFade is 0.25 s: 15 fixed steps of 1/60 s, one step of slack for rounding.
	if steps < 15 || steps > 16 {
		t.Fatalf("recovery took %d steps of 1/60 s, want 15 or 16", steps)
	}
}

func TestRagdollDirectorTetherHoldsAnchor(t *testing.T) {
	d := newTestDirector(t, 1)
	capM := directorActor(1, 0, false).AnchorCap
	worst := 0.0
	for i := 0; i < 90; i++ {
		d.Step(1.0 / 30.0)
		if dr := d.MeasureContact(1).AnchorDrift; dr > worst {
			worst = dr
		}
	}
	if worst > capM+1e-9 {
		t.Fatalf("anchor drift %v exceeded cap %v", worst, capM)
	}
	if worst == 0 {
		t.Fatal("actor never moved, test measures nothing")
	}
}

func TestRagdollDirectorMeasuresContactError(t *testing.T) {
	d := newTestDirector(t, 1)
	for i := 0; i < 150; i++ {
		d.Step(1.0 / 30.0)
	}
	rep := d.MeasureContact(1)
	t.Logf("contact report: %+v", rep)
	if rep.GroundContacts == 0 {
		t.Fatal("no ground contact after 5 s of falling")
	}
	if rep.MaxPenetration < 0 || rep.MaxPenetration > 0.05 {
		t.Fatalf("max penetration = %v m, want within [0, 0.05]", rep.MaxPenetration)
	}
	if rep.LowestBone < -0.05 {
		t.Fatalf("lowest bone bound %v m below the ground, want at most 0.05", -rep.LowestBone)
	}
}

func TestRagdollDirectorPoseError(t *testing.T) {
	d := NewRagdollDirector(RagdollDirectorConfig{})
	if err := d.AddActor(directorActor(1, 0, true)); err != nil {
		t.Fatal(err)
	}
	n := len(d.Rig(1).Bones)
	clip := make([]Quat, n)
	if mean, max := d.PoseError(1, clip); mean != 0 || max != 0 {
		t.Fatalf("empty clip error = %v, %v, want 0", mean, max)
	}
	local := make([]Quat, n)
	d.LocalRotations(1, local)
	if mean, max := d.PoseError(1, local); mean > 1e-6 || max > 1e-6 {
		t.Fatalf("error against own pose = %v, %v, want 0", mean, max)
	}
	// Turn bone 2 by a known 0.5 rad: max must read 0.5, mean 0.5 / 10.
	copy(clip, local)
	clip[2] = local[2].Mul(QuatFromAxisAngle(Vec3{Y: 1}, 0.5))
	mean, max := d.PoseError(1, clip)
	if math.Abs(max-0.5) > 1e-9 || math.Abs(mean-0.05) > 1e-9 {
		t.Fatalf("pose error mean=%v max=%v, want 0.05 and 0.5", mean, max)
	}
}

func TestRagdollDirectorBlendedRotations(t *testing.T) {
	d := newTestDirector(t, 1)
	d.Step(1.0 / 30.0)
	n := len(d.Rig(1).Bones)
	phys := make([]Quat, n)
	d.LocalRotations(1, phys)
	clip := make([]Quat, n)
	for i := range clip {
		clip[i] = IdentityQuat()
	}
	out := make([]Quat, n)
	w, got := d.BlendedRotations(1, clip, out)
	if got != n || w != d.Weight(1) {
		t.Fatalf("blend returned weight %v bones %d", w, got)
	}
	for i := 1; i < n; i++ {
		want := clip[i].Slerp(phys[i], w)
		if out[i] != want {
			t.Fatalf("bone %d blend = %v, want %v", i, out[i], want)
		}
	}
}

func TestRagdollDirectorPerBoneWeight(t *testing.T) {
	d := newTestDirector(t, 1)
	d.SetBoneWeight(1, 2, 0)
	for _, j := range d.Rig(1).Joints {
		if j.BoneIndex == 2 && j.Weight != 0 {
			t.Fatalf("bone 2 weight = %v, want 0", j.Weight)
		}
	}
}

func TestRagdollDirectorHalfStepsAdvanceAtPhysicsRate(t *testing.T) {
	half := newTestDirector(t, 1)
	for i := 0; i < 120; i++ {
		half.Step(1.0 / 120.0)
	}
	full := newTestDirector(t, 1)
	for i := 0; i < 60; i++ {
		full.Step(1.0 / 60.0)
	}
	if half.Digest() != full.Digest() {
		t.Fatal("120 half-period steps diverged from 60 full-period steps")
	}

	// Capture/restore after an odd half-period keeps the remainder.
	odd := newTestDirector(t, 1)
	odd.Step(1.0 / 120.0)
	saved := odd.Capture()
	if err := odd.Restore(saved); err != nil {
		t.Fatal(err)
	}
	odd.Step(1.0 / 120.0)
	one := newTestDirector(t, 1)
	one.Step(1.0 / 60.0)
	if odd.Digest() != one.Digest() {
		t.Fatal("capture/restore after odd half-period lost the fractional remainder")
	}
}
