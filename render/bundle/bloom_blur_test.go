package bundle

import (
	"math"
	"testing"
)

// The reads of the blur must add up to 1, cover every texel and spread further
// with every larger radius.
func TestBloomBlurGrowsWithTheRadius(t *testing.T) {
	widest := 0.0
	for _, radius := range []float64{1, 2.5, 5, 12, 24, 38, 60, 200} {
		step, sigma, weight := bloomBlur(radius)
		pairs := int(math.Ceil(float64(sigma * 1.25)))
		if pairs < 1 || pairs > 30 {
			t.Errorf("radius %g reads %d pairs", radius, pairs)
		}
		total := 1.0
		for i := 1; i <= 2*pairs; i++ {
			total += 2 * math.Exp(-float64(i*i)/(2*float64(sigma)*float64(sigma)))
		}
		if sum := total * float64(weight); math.Abs(sum-1) > 1e-6 {
			t.Errorf("radius %g: the reads add up to %g", radius, sum)
		}
		if (step > 1) != (radius > 38.1) {
			t.Errorf("radius %g has a step of %g texels", radius, step)
		}
		if spread := float64(step * sigma); spread <= widest {
			t.Errorf("radius %g spreads by %g texels, no more than the radius before it (%g)", radius, spread, widest)
		} else {
			widest = spread
		}
	}
	if step, sigma, _ := bloomBlur(defaultBloomRadius); math.Abs(float64(step*sigma)-3.15) > 1e-5 {
		t.Errorf("the default radius spreads by %g texels, want 3.15 as in the browser", step*sigma)
	}
}
