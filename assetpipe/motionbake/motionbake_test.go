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
