package animgraph

import (
	"encoding/binary"
	"math"
	"testing"
)

func testMatcherSkeleton(t *testing.T) *Skeleton {
	t.Helper()
	skel, err := NewSkeleton([]BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1.0, 0}},
		{Name: "leftFoot", Parent: 0, Translation: [3]float64{-0.15, -1.0, 0}},
		{Name: "rightFoot", Parent: 0, Translation: [3]float64{0.15, -1.0, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	return skel
}

func makeTestMotionDB(t *testing.T, skel *Skeleton) *MotionDatabase {
	t.Helper()
	horizons := []float64{0.2, 0.4, 0.6}
	db := &MotionDatabase{
		SampleRate:         30,
		BoneNames:          []string{"hips", "leftFoot", "rightFoot"},
		FeatureBones:       []string{"hips", "leftFoot", "rightFoot"},
		TrajectoryHorizons: horizons,
	}

	buildClip := func(name string, speed, yawRate float64) {
		start := len(db.Frames)
		clipIdx := len(db.Clips)
		dt := 1.0 / 30.0
		count := 30
		for i := 0; i < count; i++ {
			tm := float64(i) * dt
			tPos, tDir := BuildDesiredTrajectory(horizons, [2]float64{0, speed}, yawRate)
			ang := 0.25 * math.Sin(tm*2*math.Pi) * (speed / 4.0)
			qL := quatAxisAngle([3]float64{1, 0, 0}, ang)
			qR := quatAxisAngle([3]float64{1, 0, 0}, -ang)
			db.Frames = append(db.Frames, MotionDBFrame{
				ClipIndex:    clipIdx,
				Time:         tm,
				RootDeltaPos: [3]float64{0, 0, speed * dt},
				RootDeltaYaw: yawRate * dt,
				TrajPos:      tPos,
				TrajDir:      tDir,
				BonePos: [][3]float64{
					{0, 1.0, 0},
					{-0.15, 0, 0.2 * math.Sin(tm*2*math.Pi)},
					{0.15, 0, -0.2 * math.Sin(tm*2*math.Pi)},
				},
				BoneVel: [][3]float64{
					{0, 0, speed},
					{0, 0, speed + 0.3*math.Cos(tm*2*math.Pi)},
					{0, 0, speed - 0.3*math.Cos(tm*2*math.Pi)},
				},
				LocalT: [][3]float64{{0, 1.0, 0}, {-0.15, -1.0, 0}, {0.15, -1.0, 0}},
				LocalR: [][4]float64{quatIdentity, qL, qR},
			})
		}
		db.Clips = append(db.Clips, MotionClipMeta{
			Name:       name,
			Duration:   1.0,
			StartFrame: start,
			FrameCount: count,
			Loop:       true,
		})
	}

	buildClip("idle", 0.0, 0.0)
	buildClip("walk", 1.5, 0.0)
	buildClip("sprint", 5.0, 0.0)
	buildClip("turnLeft", 1.5, 1.2)

	if err := db.ComputeFeatureStats(); err != nil {
		t.Fatalf("ComputeFeatureStats: %v", err)
	}
	return db
}

func TestMotionMatcherSelectsDesiredLocomotionClipAndBinaryRoundTrip(t *testing.T) {
	skel := testMatcherSkeleton(t)
	db := makeTestMotionDB(t, skel)

	bin, err := db.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	decoded, err := UnmarshalMotionDatabase(bin)
	if err != nil {
		t.Fatalf("UnmarshalMotionDatabase: %v", err)
	}
	if decoded.Digest() != db.Digest() {
		t.Fatalf("roundtrip digest mismatch")
	}

	matcher, err := NewMotionMatcher(decoded, skel)
	if err != nil {
		t.Fatalf("NewMotionMatcher: %v", err)
	}

	// Query sprint trajectory -> must pick "sprint".
	sPos, sDir := BuildDesiredTrajectory(decoded.TrajectoryHorizons, [2]float64{0, 5.0}, 0)
	resSprint := matcher.Search(MotionQuery{
		TrajPos:      sPos,
		TrajDir:      sDir,
		BonePos:      decoded.Frames[60].BonePos,
		BoneVel:      decoded.Frames[60].BoneVel,
		CurrentFrame: -1,
	})
	if resSprint.ClipName != "sprint" {
		t.Fatalf("expected sprint clip, got %q (cost=%v)", resSprint.ClipName, resSprint.TotalCost)
	}

	// Query turning trajectory -> must pick "turnLeft".
	tPos, tDir := BuildDesiredTrajectory(decoded.TrajectoryHorizons, [2]float64{0, 1.5}, 1.2)
	resTurn := matcher.Search(MotionQuery{
		TrajPos:      tPos,
		TrajDir:      tDir,
		BonePos:      decoded.Frames[90].BonePos,
		BoneVel:      decoded.Frames[90].BoneVel,
		CurrentFrame: -1,
	})
	if resTurn.ClipName != "turnLeft" {
		t.Fatalf("expected turnLeft clip, got %q", resTurn.ClipName)
	}
}

func TestInertializerSmoothDecayAndContinuity(t *testing.T) {
	if got := InertializeScalar(1.0, 2.0, 0.0, 0.25); math.Abs(got-1.0) > 1e-12 {
		t.Fatalf("t=0 value = %v, want 1.0", got)
	}
	if got := InertializeScalar(1.0, 2.0, 0.25, 0.25); got != 0 {
		t.Fatalf("t=duration value = %v, want 0", got)
	}
	// Check initial slope matches v0 = 2.0.
	eps := 1e-6
	x0 := InertializeScalar(1.0, 2.0, 0.0, 0.25)
	xEps := InertializeScalar(1.0, 2.0, eps, 0.25)
	slope := (xEps - x0) / eps
	if math.Abs(slope-2.0) > 1e-3 {
		t.Fatalf("initial slope = %v, want 2.0", slope)
	}

	// Step MotionMatcher across an idle -> sprint switch and verify smooth pose + deterministic replay.
	skel := testMatcherSkeleton(t)
	db := makeTestMotionDB(t, skel)
	run := func() ([3]float64, [4]float64, bool) {
		m, _ := NewMotionMatcher(db, skel)
		pose := NewWorldPose(skel)
		iPos, iDir := BuildDesiredTrajectory(db.TrajectoryHorizons, [2]float64{0, 0}, 0)
		for i := 0; i < 6; i++ {
			m.Step(1.0/30.0, iPos, iDir, pose)
		}
		sPos, sDir := BuildDesiredTrajectory(db.TrajectoryHorizons, [2]float64{0, 5.0}, 0)
		res := m.Step(1.0/30.0, sPos, sDir, pose)
		sawActive := m.inertial.Active()
		for i := 0; i < 10; i++ {
			m.Step(1.0/30.0, sPos, sDir, pose)
		}
		_ = res
		return m.RootPos, pose.localR[1], sawActive
	}
	r1, q1, act1 := run()
	r2, q2, act2 := run()
	if !act1 {
		t.Fatalf("expected inertializer to activate on idle->sprint switch")
	}
	if r1 != r2 || q1 != q2 || act1 != act2 {
		t.Fatalf("motion matcher replay diverged: (%v,%v) vs (%v,%v)", r1, q1, r2, q2)
	}
	if r1[2] <= 0.5 {
		t.Fatalf("expected character root to advance forward during sprint, got z=%v", r1[2])
	}
}

// rawMotionFixture builds a database without derived feature statistics.
func rawMotionFixture(frameCount int, loop bool, delta func(i int) float64, varyLocal bool) *MotionDatabase {
	horizons := []float64{0.3}
	db := &MotionDatabase{
		SampleRate:         30,
		BoneNames:          []string{"hips", "leftFoot", "rightFoot"},
		FeatureBones:       []string{"leftFoot"},
		TrajectoryHorizons: horizons,
	}
	for i := 0; i < frameCount; i++ {
		tp, td := BuildDesiredTrajectory(horizons, [2]float64{0, 1}, 0)
		hipsY := 1.0
		if varyLocal {
			hipsY += float64(i) * 0.01
		}
		db.Frames = append(db.Frames, MotionDBFrame{
			ClipIndex:    0,
			Time:         float64(i) / 30,
			RootDeltaPos: [3]float64{0, 0, delta(i)},
			TrajPos:      tp,
			TrajDir:      td,
			BonePos:      [][3]float64{{0, 0, 0}},
			BoneVel:      [][3]float64{{0, 0, 1}},
			LocalT:       [][3]float64{{0, hipsY, 0}, {-0.15, -1, 0}, {0.15, -1, 0}},
			LocalR:       [][4]float64{quatIdentity, quatIdentity, quatIdentity},
		})
	}
	dur := 0.0
	if frameCount > 1 {
		dur = float64(frameCount-1) / 30
	}
	db.Clips = []MotionClipMeta{{Name: "move", Duration: dur, StartFrame: 0, FrameCount: frameCount, Loop: loop}}
	return db
}

func TestUnmarshalMotionDatabaseRejectsOversizedFrameCount(t *testing.T) {
	skel := testMatcherSkeleton(t)
	db := makeTestMotionDB(t, skel)
	bin, err := db.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	mutated := append([]byte(nil), bin...)
	// nFrames lives at offset 32 in the header.
	binary.LittleEndian.PutUint32(mutated[32:36], 0xffffffff)
	if _, err := UnmarshalMotionDatabase(mutated); err == nil {
		t.Fatal("database declaring 0xffffffff frames was accepted")
	}
}

func TestMotionDatabaseRejectsInvalidClipRefs(t *testing.T) {
	skel := testMatcherSkeleton(t)
	zero := func(int) float64 { return 0 }

	db := rawMotionFixture(2, false, zero, false)
	db.Frames[0].ClipIndex = 1
	if _, err := NewMotionMatcher(db, skel); err == nil {
		t.Fatal("frame referencing missing clip 1 was accepted by NewMotionMatcher")
	}

	db = rawMotionFixture(2, false, zero, false)
	db.Clips[0].FrameCount = 3
	if _, err := NewMotionMatcher(db, skel); err == nil {
		t.Fatal("clip range extending past the frames was accepted by NewMotionMatcher")
	}

	db = rawMotionFixture(2, false, zero, false)
	if err := db.ComputeFeatureStats(); err != nil {
		t.Fatalf("ComputeFeatureStats: %v", err)
	}
	db.Frames[0].ClipIndex = 1
	bin, err := db.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	if _, err := UnmarshalMotionDatabase(bin); err == nil {
		t.Fatal("decoded frame referencing missing clip 1 was accepted")
	}

	db = rawMotionFixture(2, false, zero, false)
	if err := db.ComputeFeatureStats(); err != nil {
		t.Fatalf("ComputeFeatureStats: %v", err)
	}
	db.Clips[0].FrameCount = 99
	bin, err = db.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	if _, err := UnmarshalMotionDatabase(bin); err == nil {
		t.Fatal("decoded clip range extending past the frames was accepted")
	}
}

func TestMotionMatcherStepAppliesDepartingRootDelta(t *testing.T) {
	skel := testMatcherSkeleton(t)
	db := rawMotionFixture(2, false, func(i int) float64 {
		if i == 0 {
			return 1
		}
		return 0
	}, false)
	m, err := NewMotionMatcher(db, skel)
	if err != nil {
		t.Fatalf("NewMotionMatcher: %v", err)
	}
	pose := NewWorldPose(skel)
	m.Step(1.0/30, nil, nil, pose)
	if got := m.RootPos[2]; math.Abs(got-1) > 1e-9 {
		t.Fatalf("root z after one advance = %v, want 1", got)
	}
	// Holding the terminal frame adds no further movement.
	m.Step(1.0/30, nil, nil, pose)
	m.Step(1.0/30, nil, nil, pose)
	if got := m.RootPos[2]; math.Abs(got-1) > 1e-9 {
		t.Fatalf("root z after holding terminal frame = %v, want 1", got)
	}
}

func TestMotionMatcherStepRateIndependent(t *testing.T) {
	skel := testMatcherSkeleton(t)
	newMatcher := func() (*MotionMatcher, *WorldPose) {
		db := rawMotionFixture(90, true, func(int) float64 { return 1 }, true)
		m, err := NewMotionMatcher(db, skel)
		if err != nil {
			t.Fatalf("NewMotionMatcher: %v", err)
		}
		m.SearchInterval = 1000
		return m, NewWorldPose(skel)
	}
	ma, poseA := newMatcher()
	for i := 0; i < 30; i++ {
		ma.Step(1.0/30, nil, nil, poseA)
	}
	mb, poseB := newMatcher()
	for i := 0; i < 60; i++ {
		mb.Step(1.0/60, nil, nil, poseB)
	}
	if ma.CurrentFrame != 30 || mb.CurrentFrame != 30 {
		t.Fatalf("frames after 1s: 30Hz partition %d, 60Hz partition %d, want 30 each", ma.CurrentFrame, mb.CurrentFrame)
	}
	if ma.RootPos != mb.RootPos {
		t.Fatalf("root after 1s: %v vs %v", ma.RootPos, mb.RootPos)
	}
	for i := range poseA.localT {
		if poseA.localT[i] != poseB.localT[i] {
			t.Fatalf("bone %d localT differs: %v vs %v", i, poseA.localT[i], poseB.localT[i])
		}
	}
}

func TestNewMotionMatcherComputesMissingFeatureStats(t *testing.T) {
	skel := testMatcherSkeleton(t)
	zero := func(int) float64 { return 0 }

	raw := rawMotionFixture(3, true, zero, false)
	m1, err := NewMotionMatcher(raw, skel)
	if err != nil {
		t.Fatalf("NewMotionMatcher from raw frames: %v", err)
	}

	explicit := rawMotionFixture(3, true, zero, false)
	if err := explicit.ComputeFeatureStats(); err != nil {
		t.Fatalf("ComputeFeatureStats: %v", err)
	}
	m2, err := NewMotionMatcher(explicit, skel)
	if err != nil {
		t.Fatalf("NewMotionMatcher from computed stats: %v", err)
	}

	tp, td := BuildDesiredTrajectory(raw.TrajectoryHorizons, [2]float64{0, 1}, 0)
	q := MotionQuery{TrajPos: tp, TrajDir: td, BonePos: raw.Frames[0].BonePos, BoneVel: raw.Frames[0].BoneVel, CurrentFrame: -1}
	r1 := m1.Search(q)
	r2 := m2.Search(q)
	if r1.FrameIndex != r2.FrameIndex || math.Abs(r1.TotalCost-r2.TotalCost) > 1e-12 {
		t.Fatalf("raw-built matcher search %+v, computed-stats matcher %+v", r1, r2)
	}
}
