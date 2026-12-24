package headless

import (
	"math"
	"testing"
)

func TestTriangleBiasCountsUnitsAndSlope(t *testing.T) {
	pts := [3][2]float32{{0, 0}, {10, 0}, {0, 10}}
	area := edge(pts[0], pts[1], pts[2])
	for _, test := range []struct {
		name  string
		units int32
		slope float32
		depth [3]float32
		want  float64
	}{
		{"none", 0, 0, [3]float32{0, 0.5, 1}, 0},
		{"24-bit steps in the far half", -2000, 0, [3]float32{0.5, 0.5, 0.5}, -2000 * 2 * math.Pow(2, -24)},
		{"smaller steps nearer", -2000, 0, [3]float32{-0.4, -0.4, -0.4}, -2000 * 2 * math.Pow(2, -25)},
		// Clip depth grows by 0.05 a pixel along x and by 0.1 along y.
		{"the steeper slope", 0, -2, [3]float32{-1, -0.5, 0}, -0.2},
	} {
		target := rasterTarget{depthBias: test.units, depthSlope: test.slope}
		if got := float64(target.triangleBias(pts, test.depth, area)); math.Abs(got-test.want) > 1e-7 {
			t.Errorf("%s: bias %g, want %g", test.name, got, test.want)
		}
	}
}
