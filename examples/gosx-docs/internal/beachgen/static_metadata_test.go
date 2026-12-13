package beachgen

import (
	"math"
	"testing"
)

// srgbLinearStable must collapse 1-ULP math.Pow differences between
// ARM64 and AMD64 and stay clamped and 12-decimal rounded.
func TestSrgbLinearStableRoundsAndClamps(t *testing.T) {
	for _, c := range []float64{0, .19, .24, .27, .5, 1} {
		v := srgbLinearStable(c)
		if v < 0 || v > 1 {
			t.Fatalf("srgbLinearStable(%v)=%v out of [0,1]", c, v)
		}
		if got := math.Round(v * 1e12); got != v*1e12 {
			t.Fatalf("srgbLinearStable(%v)=%v not rounded to 12 decimals", c, v)
		}
		// Tiny (sub-ULP-at-12-decimals) input noise must not move the result.
		if near := srgbLinearStable(c + 1e-15); math.Abs(near-v) > 1e-12 {
			t.Fatalf("srgbLinearStable unstable under tiny noise at %v: %v vs %v", c, v, near)
		}
	}
	if srgbLinearStable(-1) != 0 || srgbLinearStable(2) != 1 {
		t.Fatalf("clamp failed: %v %v", srgbLinearStable(-1), srgbLinearStable(2))
	}
}

// Golden: the reported FMA drift pair was 5.525 (rounded product) vs
// 5.5249999999999995 (fused). Here low=0, so scale is that value.
func TestEncodePositionsTranslationIsStable(t *testing.T) {
	_, scale, translation := encodePositions([]float64{0, 0, 0, 11.05, 0, 0})
	if scale != 5.525 || translation[0] != 5.525 {
		t.Fatalf("scale=%v translation[0]=%v, want golden 5.525", scale, translation[0])
	}
}
