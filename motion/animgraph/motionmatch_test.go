package animgraph

import (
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
