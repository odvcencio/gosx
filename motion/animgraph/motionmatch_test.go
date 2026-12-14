package animgraph

import (
	"encoding/binary"
	"fmt"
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

func testNextRand64(state *uint64) uint64 {
	x := *state
	x ^= x << 13
	x ^= x >> 7
	x ^= x << 17
	*state = x
	return x
}

func testRandFloat(state *uint64, lo, hi float64) float64 {
	u := float64(testNextRand64(state)>>11) / float64(uint64(1)<<53)
	return lo + u*(hi-lo)
}

func buildRandomMotionDB(frameCount int, seed uint64, duplicateMod int) (*Skeleton, *MotionDatabase, error) {
	skel, err := NewSkeleton([]BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1.0, 0}},
		{Name: "leftFoot", Parent: 0, Translation: [3]float64{-0.15, -1.0, 0}},
		{Name: "rightFoot", Parent: 0, Translation: [3]float64{0.15, -1.0, 0}},
	})
	if err != nil {
		return nil, nil, err
	}
	horizons := []float64{0.2, 0.4, 0.6}
	db := &MotionDatabase{
		SampleRate:         30,
		BoneNames:          []string{"hips", "leftFoot", "rightFoot"},
		FeatureBones:       []string{"hips", "leftFoot", "rightFoot"},
		TrajectoryHorizons: horizons,
		Clips: []MotionClipMeta{{
			Name:       "loco",
			Duration:   float64(frameCount) / 30.0,
			StartFrame: 0,
			FrameCount: frameCount,
			Loop:       true,
		}},
		Frames: make([]MotionDBFrame, frameCount),
	}
	s := seed
	for i := 0; i < frameCount; i++ {
		if duplicateMod > 0 && i >= duplicateMod && i%duplicateMod == 0 {
			db.Frames[i] = db.Frames[i-duplicateMod]
			db.Frames[i].Time = float64(i) / 30.0
			continue
		}
		speed := testRandFloat(&s, -1.0, 6.0)
		yaw := testRandFloat(&s, -2.0, 2.0)
		tp, td := BuildDesiredTrajectory(horizons, [2]float64{testRandFloat(&s, -0.5, 0.5), speed}, yaw)
		bp := make([][3]float64, 3)
		bv := make([][3]float64, 3)
		for b := 0; b < 3; b++ {
			bp[b] = [3]float64{testRandFloat(&s, -1, 1), testRandFloat(&s, 0, 2), testRandFloat(&s, -1, 1)}
			bv[b] = [3]float64{testRandFloat(&s, -2, 2), testRandFloat(&s, -2, 2), testRandFloat(&s, -2, 2)}
		}
		db.Frames[i] = MotionDBFrame{
			ClipIndex: 0,
			Time:      float64(i) / 30.0,
			TrajPos:   tp,
			TrajDir:   td,
			BonePos:   bp,
			BoneVel:   bv,
			LocalT:    [][3]float64{{0, 1.0, 0}, {-0.15, -1.0, 0}, {0.15, -1.0, 0}},
			LocalR:    [][4]float64{quatIdentity, quatIdentity, quatIdentity},
		}
	}
	if err := db.ComputeFeatureStats(); err != nil {
		return nil, nil, err
	}
	return skel, db, nil
}

func TestMotionMatcherAcceleratedEqualsExhaustive(t *testing.T) {
	weightSets := []MotionMatchWeights{
		DefaultMotionMatchWeights(),
		{TrajectoryPos: 0, TrajectoryDir: 0, BonePos: 1.0, BoneVel: 0.5, ContinuityBonus: 0},
		{TrajectoryPos: 2.0, TrajectoryDir: 1.0, BonePos: 0, BoneVel: 0, ContinuityBonus: 50.0},
		{TrajectoryPos: 1.5, TrajectoryDir: 1.0, BonePos: 1.0, BoneVel: 0.75, ContinuityBonus: -0.25},
		{TrajectoryPos: 1.5, TrajectoryDir: 1.0, BonePos: -0.5, BoneVel: 0.75, ContinuityBonus: 0.05},
	}
	rng := uint64(0x9e3779b97f4a7c15)
	for _, n := range []int{1, 31, 32, 33, 257, 1024} {
		skel, db, err := buildRandomMotionDB(n, 0x1234567+uint64(n), 37)
		if err != nil {
			t.Fatalf("buildRandomMotionDB(%d): %v", n, err)
		}
		matcher, err := NewMotionMatcher(db, skel)
		if err != nil {
			t.Fatalf("NewMotionMatcher(%d): %v", n, err)
		}
		currentCandidates := []int{-1, 0, n / 2, n - 1}
		for wi, w := range weightSets {
			matcher.Weights = w
			for qi := 0; qi < 6; qi++ {
				tp, td := BuildDesiredTrajectory(db.TrajectoryHorizons, [2]float64{testRandFloat(&rng, -0.5, 0.5), testRandFloat(&rng, 0, 6)}, testRandFloat(&rng, -2, 2))
				src := &db.Frames[int(testNextRand64(&rng)%uint64(n))]
				for _, cur := range currentCandidates {
					q := MotionQuery{
						TrajPos:      tp,
						TrajDir:      td,
						BonePos:      src.BonePos,
						BoneVel:      src.BoneVel,
						CurrentFrame: cur,
					}
					want := matcher.SearchExhaustive(q)
					got := matcher.Search(q)
					if got != want {
						t.Fatalf("n=%d weights=%d qi=%d cur=%d: Search=%+v, SearchExhaustive=%+v", n, wi, qi, cur, got, want)
					}
				}
			}
		}
	}
}

func TestMotionMatcherAcceleratedPrunesBlocks(t *testing.T) {
	skel, db, err := buildRandomMotionDB(4096, 0xcafebabe01020304, 0)
	if err != nil {
		t.Fatalf("buildRandomMotionDB: %v", err)
	}
	for i := 0; i < len(db.Frames); i++ {
		clip := i / 256
		frameInClip := i % 256
		vel := float64(clip) * 0.6
		yaw := (float64(clip%5) - 2.0) * 0.5
		phase := float64(frameInClip) * 0.12
		tp, td := BuildDesiredTrajectory(db.TrajectoryHorizons, [2]float64{0, vel}, yaw)
		db.Frames[i].TrajPos = tp
		db.Frames[i].TrajDir = td
		for b := 0; b < len(db.Frames[i].BonePos); b++ {
			off := float64(b) * 0.4
			amp := 0.15 * float64(clip+1)
			db.Frames[i].BonePos[b] = [3]float64{off * math.Cos(phase), 0.5 + 0.1*float64(clip), amp * math.Sin(phase)}
			db.Frames[i].BoneVel[b] = [3]float64{-off * math.Sin(phase), 0.2 * float64(clip), vel + amp*math.Cos(phase)}
		}
	}
	if err := db.ComputeFeatureStats(); err != nil {
		t.Fatalf("ComputeFeatureStats: %v", err)
	}
	matcher, err := NewMotionMatcher(db, skel)
	if err != nil {
		t.Fatalf("NewMotionMatcher: %v", err)
	}
	for _, clip := range []int{0, 5, 11, 15} {
		idx := clip*256 + 100
		fr := &db.Frames[idx]
		q := MotionQuery{
			TrajPos:      fr.TrajPos,
			TrajDir:      fr.TrajDir,
			BonePos:      fr.BonePos,
			BoneVel:      fr.BoneVel,
			CurrentFrame: -1,
		}
		want := matcher.SearchExhaustive(q)
		got := matcher.Search(q)
		if got != want {
			t.Fatalf("clip=%d: Search=%+v, SearchExhaustive=%+v", clip, got, want)
		}
		if matcher.LastSearchExaminedFrames() >= len(db.Frames)/4 {
			t.Fatalf("clip=%d: examined %d of %d frames, want < %d", clip, matcher.LastSearchExaminedFrames(), len(db.Frames), len(db.Frames)/4)
		}
	}
}

func BenchmarkMotionMatcherSearch(b *testing.B) {
	for _, n := range []int{1000, 10000, 100000} {
		skel, db, err := buildRandomMotionDB(n, 0xfeedface0000+uint64(n), 0)
		if err != nil {
			b.Fatalf("buildRandomMotionDB(%d): %v", n, err)
		}
		matcher, err := NewMotionMatcher(db, skel)
		if err != nil {
			b.Fatalf("NewMotionMatcher(%d): %v", n, err)
		}
		queries := make([]MotionQuery, 16)
		for i := range queries {
			fr := &db.Frames[(i*n)/len(queries)]
			queries[i] = MotionQuery{
				TrajPos:      fr.TrajPos,
				TrajDir:      fr.TrajDir,
				BonePos:      fr.BonePos,
				BoneVel:      fr.BoneVel,
				CurrentFrame: (i * 97) % n,
			}
		}
		b.Run(fmt.Sprintf("Accelerated/frames=%d", n), func(b *testing.B) {
			var examined int64
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = matcher.Search(queries[i&15])
				examined += int64(matcher.LastSearchExaminedFrames())
			}
			b.ReportMetric(float64(examined)/float64(b.N), "examined/op")
		})
		b.Run(fmt.Sprintf("Exhaustive/frames=%d", n), func(b *testing.B) {
			var examined int64
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = matcher.SearchExhaustive(queries[i&15])
				examined += int64(matcher.LastSearchExaminedFrames())
			}
			b.ReportMetric(float64(examined)/float64(b.N), "examined/op")
		})
		for i := range db.Frames {
			clip := i / 256
			phase := float64(i%256) * 0.12
			vel := float64(clip%16) * 0.6
			yaw := (float64(clip%5) - 2.0) * 0.5
			tp, td := BuildDesiredTrajectory(db.TrajectoryHorizons, [2]float64{0, vel}, yaw)
			db.Frames[i].TrajPos = tp
			db.Frames[i].TrajDir = td
			for bi := 0; bi < len(db.Frames[i].BonePos); bi++ {
				off := float64(bi) * 0.4
				amp := 0.15 * float64((clip%16)+1)
				db.Frames[i].BonePos[bi] = [3]float64{off * math.Cos(phase), 0.5 + 0.1*float64(clip%16), amp * math.Sin(phase)}
				db.Frames[i].BoneVel[bi] = [3]float64{-off * math.Sin(phase), 0.2 * float64(clip%16), vel + amp*math.Cos(phase)}
			}
		}
		if err := db.ComputeFeatureStats(); err != nil {
			b.Fatalf("ComputeFeatureStats(%d): %v", n, err)
		}
		for i := range queries {
			fr := &db.Frames[(i*n)/len(queries)]
			queries[i] = MotionQuery{
				TrajPos:      fr.TrajPos,
				TrajDir:      fr.TrajDir,
				BonePos:      fr.BonePos,
				BoneVel:      fr.BoneVel,
				CurrentFrame: (i * 97) % n,
			}
		}
		b.Run(fmt.Sprintf("CoherentAccelerated/frames=%d", n), func(b *testing.B) {
			var examined int64
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = matcher.Search(queries[i&15])
				examined += int64(matcher.LastSearchExaminedFrames())
			}
			b.ReportMetric(float64(examined)/float64(b.N), "examined/op")
		})
	}
}
