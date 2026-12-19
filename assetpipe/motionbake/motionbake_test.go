package motionbake_test

import (
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/assetpipe/motionbake"
	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/motion/animgraph"
)

func buildTestSkeleton(t *testing.T) *animgraph.Skeleton {
	t.Helper()
	skel, err := animgraph.NewSkeleton([]animgraph.BoneDef{
		{Name: "hips", Parent: -1, Translation: [3]float64{0, 1.0, 0}},
		{Name: "leftUpperLeg", Parent: 0, Translation: [3]float64{-0.1, -0.1, 0}},
		{Name: "leftFoot", Parent: 1, Translation: [3]float64{0, -0.8, 0}},
		{Name: "rightUpperLeg", Parent: 0, Translation: [3]float64{0.1, -0.1, 0}},
		{Name: "rightFoot", Parent: 3, Translation: [3]float64{0, -0.8, 0}},
	})
	if err != nil {
		t.Fatalf("NewSkeleton: %v", err)
	}
	return skel
}

func TestMotionBakeRoundTripAndDeterminism(t *testing.T) {
	skel := buildTestSkeleton(t)
	s, c := det.Sincos(0.4 * 0.5)
	cfg := motionbake.BakeConfig{
		Skeleton:           skel,
		SampleRate:         30,
		TrajectoryHorizons: []float64{0.2, 0.4, 0.6},
		FeatureBones:       []string{"hips", "leftFoot", "rightFoot"},
		Clips: []motionbake.ClipSpec{
			{
				Loop: true,
				Clip: animgraph.SkeletonClip{
					Name:     "idle",
					Duration: 1.0,
					Channels: []animgraph.BoneChannel{
						{Bone: "leftUpperLeg", Property: animgraph.TrackRotation, Times: []float64{0, 1}, Values: []float64{0, 0, 0, 1, 0, 0, 0, 1}},
					},
				},
				RootMotion: []animgraph.RootMotionKey{
					{T: 0, X: 0, Y: 0, Z: 0, Yaw: 0},
					{T: 1, X: 0, Y: 0, Z: 0, Yaw: 0},
				},
			},
			{
				Loop: true,
				Clip: animgraph.SkeletonClip{
					Name:     "run",
					Duration: 1.0,
					Channels: []animgraph.BoneChannel{
						{Bone: "leftUpperLeg", Property: animgraph.TrackRotation, Times: []float64{0, 0.5, 1}, Values: []float64{
							s, 0, 0, c,
							-s, 0, 0, c,
							s, 0, 0, c,
						}},
					},
				},
				RootMotion: []animgraph.RootMotionKey{
					{T: 0, X: 0, Y: 0, Z: 0, Yaw: 0},
					{T: 1, X: 0, Y: 0, Z: 4.0, Yaw: 0},
				},
			},
		},
	}

	db1, bin1, err := motionbake.BakeBinary(cfg)
	if err != nil {
		t.Fatalf("BakeBinary: %v", err)
	}
	db2, bin2, err := motionbake.BakeBinary(cfg)
	if err != nil {
		t.Fatalf("BakeBinary 2: %v", err)
	}
	if db1.Digest() != db2.Digest() || len(bin1) != len(bin2) {
		t.Fatalf("non-deterministic bake: digest %x != %x", db1.Digest(), db2.Digest())
	}

	decoded, err := animgraph.UnmarshalMotionDatabase(bin1)
	if err != nil {
		t.Fatalf("UnmarshalMotionDatabase: %v", err)
	}
	if decoded.Digest() != db1.Digest() {
		t.Fatalf("decoded digest %x != original %x", decoded.Digest(), db1.Digest())
	}
	if len(decoded.Clips) != 2 || len(decoded.Frames) != 62 {
		t.Fatalf("unexpected counts: clips=%d frames=%d", len(decoded.Clips), len(decoded.Frames))
	}

	// Test file baking + stamp skipping.
	outPath := filepath.Join(t.TempDir(), "locomotion.gsmm")
	res1, err := motionbake.BakeFile(outPath, cfg)
	if err != nil {
		t.Fatalf("BakeFile: %v", err)
	}
	if res1.Skipped || res1.Bytes == 0 {
		t.Fatalf("expected fresh write, got %+v", res1)
	}
	res2, err := motionbake.BakeFile(outPath, cfg)
	if err != nil {
		t.Fatalf("BakeFile 2: %v", err)
	}
	if !res2.Skipped || res2.Digest != res1.Digest {
		t.Fatalf("expected cached skip with matching digest, got %+v", res2)
	}
}

func TestBakeCubicTranslationChannel(t *testing.T) {
	skel := buildTestSkeleton(t)
	// CUBICSPLINE keys store incoming tangent, value, outgoing tangent.
	values := []float64{
		0, 0, 0, 2, 0, 0, 0, 0, 0,
		0, 0, 0, 4, 0, 0, 0, 0, 0,
	}
	db, err := motionbake.Bake(motionbake.BakeConfig{
		Skeleton:   skel,
		SampleRate: 2,
		Clips: []motionbake.ClipSpec{{
			Clip: animgraph.SkeletonClip{
				Name:     "cubic",
				Duration: 1,
				Channels: []animgraph.BoneChannel{{
					Bone:          "leftUpperLeg",
					Property:      animgraph.TrackTranslation,
					Interpolation: "CUBICSPLINE",
					Times:         []float64{0, 1},
					Values:        values,
				}},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []float64{2, 3, 4}
	for i, w := range want {
		if len(db.Frames) != 3 {
			t.Fatalf("frames = %d, want 3", len(db.Frames))
		}
		got := db.Frames[i].LocalT[1][0]
		if got < w-1e-9 || got > w+1e-9 {
			t.Fatalf("frame %d x = %v, want %v", i, got, w)
		}
	}
}

func TestBakeNonIntegralDurationSamplesEndpoint(t *testing.T) {
	skel := buildTestSkeleton(t)
	db, err := motionbake.Bake(motionbake.BakeConfig{
		Skeleton:           skel,
		SampleRate:         2,
		TrajectoryHorizons: []float64{2.5},
		Clips: []motionbake.ClipSpec{{
			Loop: true,
			Clip: animgraph.SkeletonClip{Name: "walk", Duration: 1.25},
			RootMotion: []animgraph.RootMotionKey{
				{T: 0, X: 0},
				{T: 1.25, X: 1.25},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if db.Clips[0].FrameCount != 4 {
		t.Fatalf("frame count = %d, want 4 (endpoint sampled)", db.Clips[0].FrameCount)
	}
	total := 0.0
	for i := 0; i < 3; i++ {
		total += db.Frames[i].RootDeltaPos[0]
	}
	if total < 1.24 || total > 1.26 {
		t.Fatalf("endpoint displacement = %v, want 1.25", total)
	}
	traj := db.Frames[0].TrajPos[0]
	if traj[0] < 2.49 || traj[0] > 2.51 {
		t.Fatalf("two-cycle trajectory x = %v, want 2.5", traj)
	}
}

func TestBakeLoopingTrajectoryRotatesRemainder(t *testing.T) {
	skel := buildTestSkeleton(t)
	db, err := motionbake.Bake(motionbake.BakeConfig{
		Skeleton:           skel,
		SampleRate:         2,
		TrajectoryHorizons: []float64{1.5},
		Clips: []motionbake.ClipSpec{{
			Loop: true,
			Clip: animgraph.SkeletonClip{Name: "turn", Duration: 1},
			RootMotion: []animgraph.RootMotionKey{
				{T: 0, X: 0, Z: 0, Yaw: 0},
				{T: 1, X: 0, Z: 1, Yaw: det.Pi / 2},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	traj := db.Frames[0].TrajPos[0]
	// At 1.5s the second cycle's half-second runs along +X after the
	// 90-degree turn, on top of the first cycle's +Z step: (0.5, 1).
	if traj[0] < 0.49 || traj[0] > 0.51 || traj[1] < 0.99 || traj[1] > 1.01 {
		t.Fatalf("trajectory at 1.5s = %v, want [0.5 1]", traj)
	}
}

func TestBakeLoopEndpointDoesNotAdvanceIntoNextCycle(t *testing.T) {
	skel := buildTestSkeleton(t)
	db, err := motionbake.Bake(motionbake.BakeConfig{
		Skeleton:           skel,
		SampleRate:         2,
		TrajectoryHorizons: []float64{0.5},
		Clips: []motionbake.ClipSpec{{
			Loop: true,
			Clip: animgraph.SkeletonClip{Name: "endpoint", Duration: 1.1},
			RootMotion: []animgraph.RootMotionKey{
				{T: 0, X: 0},
				{T: 1.1, X: 1.1},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(db.Frames) != 4 || db.Frames[len(db.Frames)-1].Time != 1.1 {
		t.Fatalf("want 4 frames ending at 1.1, got %+v", db.Frames)
	}
	total := 0.0
	for _, frame := range db.Frames {
		total += frame.RootDeltaPos[0]
	}
	if total < 1.099999999 || total > 1.100000001 {
		t.Fatalf("loop root displacement = %v, want 1.1", total)
	}
}
