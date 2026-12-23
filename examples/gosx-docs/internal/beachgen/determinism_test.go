package beachgen

import (
	"math"
	"testing"
)

func TestBakedArithmeticBits(t *testing.T) {
	_, scale, translation := encodePositions([]float64{-1.25, 0, 0, 1.83, 1, 1})
	tests := []struct {
		name string
		got  float64
		want uint64
	}{
		{"pier color", srgbLinear(.27), 0x3fae567a3ebe3a35},
		{"wreck color", srgbLinear(83.0 / 255), 0x3fb624e4ef892ed4},
		{"handheld terrain", TerrainHeight(12.45, 7, Seed), 0x3fd65cb9f8c04ffc},
		{"bounds scale", scale, 0x3ff8a3d70a3d70a4},
		{"bounds translation", translation[0], 0x3fd28f5c28f5c290},
	}
	for _, tt := range tests {
		if got := math.Float64bits(tt.got); got != tt.want {
			t.Errorf("%s: bits %016x, want %016x", tt.name, got, tt.want)
		}
	}
}
