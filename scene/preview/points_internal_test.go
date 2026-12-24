package preview

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestPointCloudsFollowTheirRecord covers what the lowering computes: the
// place, the spin, the recipe of a procedural cloud and a missing count.
func TestPointCloudsFollowTheirRecord(t *testing.T) {
	generator := &scene.PointsGenerator{Seed: 7, Stride: 5, OffsetX: 1, OffsetY: 2, OffsetZ: 3, OffsetSize: 4,
		Center: scene.Vec3(1, 2, 3), Extent: scene.Vec3(4, 5, 6), SizeMin: 1, SizeMax: 3, SizeExponent: 2}
	authored := scene.Points{ID: "dust", Count: 5, Generator: generator, Style: "glow", MinPixelSize: 2, MaxPixelSize: 8}
	frame := BundleIR(scene.Props{Graph: scene.NewGraph(authored)}.SceneIR(), Options{})
	if len(frame.Points) != 1 {
		t.Fatalf("%d clouds", len(frame.Points))
	}
	cloud, want := frame.Points[0], authored.Resolved()
	if cloud.Style != "glow" || cloud.MinPixelSize != 2 || cloud.MaxPixelSize != 8 {
		t.Errorf("the look of the cloud is lost: %+v", cloud)
	}
	for i, p := range want.Positions {
		if got := cloud.Positions[i*3 : i*3+3]; got[0] != p.X || got[1] != p.Y || got[2] != p.Z || cloud.Sizes[i] != want.Sizes[i] {
			t.Errorf("point %d = %v size %v, want %v size %v", i, got, cloud.Sizes[i], p, want.Sizes[i])
		}
	}

	quarter := math.Pi / 2
	for _, tc := range []struct {
		name   string
		record scene.PointsIR
		time   float64
		want   []float64
	}{
		{"still", scene.PointsIR{Positions: []float64{1, 0, 0}, X: 2}, 1, []float64{3, 0, 0}},
		{"spin", scene.PointsIR{Positions: []float64{1, 0, 0}, X: 2, SpinZ: quarter / 2}, 2, []float64{2, 1, 0}},
		// The spin comes first: +X turns to +Y, and the tilt then lifts +Y to +Z.
		{"spin before tilt", scene.PointsIR{Positions: []float64{1, 0, 0}, RotationX: quarter, SpinZ: quarter}, 1, []float64{0, 0, 1}},
	} {
		frame := BundleIR(scene.SceneIR{Points: []scene.PointsIR{tc.record}}, Options{Time: tc.time})
		if frame.Points[0].Count != 1 {
			t.Errorf("%s: count %d, want the number of positions", tc.name, frame.Points[0].Count)
		}
		for i, v := range tc.want {
			if math.Abs(frame.Points[0].Positions[i]-v) > 1e-9 {
				t.Errorf("%s: at %v, want %v", tc.name, frame.Points[0].Positions, tc.want)
				break
			}
		}
	}

	for name, record := range map[string]scene.PointsIR{
		"too few positions": {ID: "x", Count: 3, Positions: []float64{0, 0, 0}},
		"unknown recipe":    {ID: "x", Count: 3, Generator: &scene.PointsGeneratorIR{Kind: "spiral"}},
		"over the budget":   {ID: "x", Count: maxGeneratedPoints + 1, Generator: &scene.PointsGeneratorIR{Kind: "box-scatter"}},
	} {
		dropped := droppedRecords(BundleIR(scene.SceneIR{Points: []scene.PointsIR{record}}, Options{}).Diagnostics)
		if len(dropped) != 1 || dropped[0].Code != "scene.preview.unsupported_points" || dropped[0].Target != "x" {
			t.Errorf("%s: dropped = %+v, want one entry", name, dropped)
		}
	}
}
