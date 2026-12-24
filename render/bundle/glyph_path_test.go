//go:build !js || !wasm

package bundle

import (
	"math"
	"math/rand/v2"
	"testing"
	"time"
)

func TestGlyphPathCoversTheExactShare(t *testing.T) {
	near := func(name string, got []float64, want ...float64) {
		t.Helper()
		for i := range want {
			if math.Abs(got[i]-want[i]) > 1e-9 {
				t.Errorf("%s: pixel %d is covered by %v, want %v", name, i, got[i], want[i])
			}
		}
	}
	box := func(p *glyphPath, left, top, right, bottom float64) {
		p.moveTo(left, top)
		p.lineTo(right, top)
		p.lineTo(right, bottom)
		p.lineTo(left, bottom)
		p.close()
	}
	p := newGlyphPath(3, 2)
	box(p, 0.25, 0.5, 2.5, 2)
	near("a box between the pixels", p.coverage(), 0.375, 0.5, 0.25, 0.75, 1, 0.5)

	p = newGlyphPath(3, 1)
	box(p, -40, -40, 40, 40)
	near("a box around the picture", p.coverage(), 1, 1, 1)
	box(p, 2, -40, 1, 40)
	near("a hole", p.coverage(), 1, 0, 1)

	p = newGlyphPath(3, 1)
	box(p, 0, 0, 2, 1)
	box(p, 1, 0, 3, 1)
	near("two boxes, one over the other", p.coverage(), 1, 1, 1)

	p = newGlyphPath(2, 2)
	p.moveTo(0, 0)
	p.lineTo(2, 2)
	p.lineTo(0, 2)
	p.close()
	near("a triangle", p.coverage(), 0.5, 0, 1, 0.5)

	p = newGlyphPath(4, 1)
	p.moveTo(0, 0)
	p.lineTo(4, 0)
	p.lineTo(0, 1)
	p.close()
	near("a flat edge", p.coverage(), 0.875, 0.625, 0.375, 0.125)
}

// Outlines at random against a count of 16 by 16 samples in each pixel.
func TestGlyphPathAgreesWithSamples(t *testing.T) {
	const size, samples = 12, 16
	random := rand.New(rand.NewPCG(1, 2))
	at := func() (float64, float64) { return random.Float64()*18 - 3, random.Float64()*18 - 3 }
	worst := 0.0
	for range 40 {
		path, outline := newGlyphPath(size, size), [][2]float64{}
		x, y := at()
		path.moveTo(x, y)
		outline = append(outline, [2]float64{x, y})
		for range 5 {
			fromX, fromY := path.x, path.y
			x, y := at()
			if random.IntN(2) == 0 {
				path.lineTo(x, y)
				outline = append(outline, [2]float64{x, y})
				continue
			}
			cx, cy := at()
			path.quadTo(cx, cy, x, y)
			for i := 1.0; i <= 50; i++ {
				u := i / 50
				a, b, c := (1-u)*(1-u), 2*u*(1-u), u*u
				outline = append(outline, [2]float64{a*fromX + b*cx + c*x, a*fromY + b*cy + c*y})
			}
		}
		path.close()
		for i, got := range path.coverage() {
			winding := 0
			for sample := range samples * samples {
				px := float64(i%size) + (float64(sample%samples)+0.5)/samples
				py := float64(i/size) + (float64(sample/samples)+0.5)/samples
				for k, a := range outline {
					b := outline[(k+1)%len(outline)]
					if (a[1] <= py) == (b[1] <= py) || a[0]+(py-a[1])/(b[1]-a[1])*(b[0]-a[0]) >= px {
						continue
					}
					if a[1] < b[1] {
						winding++
					} else {
						winding--
					}
				}
			}
			worst = max(worst, math.Abs(got-min(math.Abs(float64(winding))/(samples*samples), 1)))
		}
	}
	if worst > 0.05 {
		t.Errorf("a pixel is off by %.3f", worst)
	}
}

// Sizes and outlines come from outside, so none may crash or take long.
func TestGlyphPathTakesAnyNumbers(t *testing.T) {
	values := []float64{0, -1, 3.5, 1e9, -1e9, 1e40, -1e300, math.MaxFloat64, math.Inf(1), math.Inf(-1), math.NaN(), 5e-324}
	started := time.Now()
	for _, size := range [][2]int{{0, 0}, {0, 5}, {5, 0}, {8, 8}} {
		for _, a := range values {
			for _, b := range values {
				for _, c := range values {
					p := newGlyphPath(size[0], size[1])
					p.moveTo(a, b)
					p.lineTo(c, a)
					p.quadTo(b, c, a, c)
					p.quadTo(1, a, 4, b)
					p.close()
					for i, covered := range p.coverage() {
						if !(covered >= 0 && covered <= 1) {
							t.Fatalf("%v %v %v: pixel %d is covered by %v", a, b, c, i, covered)
						}
					}
				}
			}
		}
	}
	if took := time.Since(started); took > 20*time.Second {
		t.Errorf("took %v", took)
	}
}
