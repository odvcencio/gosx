package det

import (
	"math"
	"testing"
)

func TestSincosMatchesSinAndCosBits(t *testing.T) {
	inputs := []float64{
		0,
		math.Copysign(0, -1),
		1e-9,
		-1e-9,
		math.Pi / 6,
		math.Pi / 4,
		math.Pi / 2,
		-math.Pi / 4,
		math.Pi,
		-math.Pi,
		10,
		-10,
		1e6,
		math.NaN(),
		math.Inf(1),
		math.Inf(-1),
	}
	for _, x := range inputs {
		s, c := Sincos(x)
		wantS, wantC := Sin(x), Cos(x)
		if math.IsNaN(wantS) {
			if !math.IsNaN(s) {
				t.Fatalf("Sincos(%v) sin = %v, want NaN", x, s)
			}
		} else if math.Float64bits(s) != math.Float64bits(wantS) {
			t.Fatalf("Sincos(%v) sin = %x (%v), want %x (%v)", x, math.Float64bits(s), s, math.Float64bits(wantS), wantS)
		}
		if math.IsNaN(wantC) {
			if !math.IsNaN(c) {
				t.Fatalf("Sincos(%v) cos = %v, want NaN", x, c)
			}
		} else if math.Float64bits(c) != math.Float64bits(wantC) {
			t.Fatalf("Sincos(%v) cos = %x (%v), want %x (%v)", x, math.Float64bits(c), c, math.Float64bits(wantC), wantC)
		}
	}
}
