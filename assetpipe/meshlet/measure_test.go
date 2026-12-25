package meshlet

import (
	"math"
	"math/rand/v2"
	"testing"
)

// The renderer draws the coarsest level whose error is too small to see. So an
// error that is too small shows, and one that is too large costs triangles.
func TestBuildDAGErrorIsTheRealDistance(t *testing.T) {
	m, _ := bumpySphere(48, 1)
	m.UVs = nil
	m.Normals = make([]float32, len(m.Positions)) // no direction, so light doesn't count
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	place := func(v uint32) texel {
		return texel{float64(m.Positions[v*3]), float64(m.Positions[v*3+1]), float64(m.Positions[v*3+2])}
	}
	coarse := 0
	for _, g := range d.Groups {
		cut := triangles(d, SelectDAGCut(d, g.Error))
		if len(cut) > 1500 {
			continue // this test compares everything with everything
		}
		var far float64
		for v := range uint32(m.VertexCount()) {
			best := math.Inf(1)
			for _, tri := range cut {
				p, corners := place(v), [3]texel{place(tri[0]), place(tri[1]), place(tri[2])}
				best = min(best, away(&p, &corners, nearestOnTriangle(&p, &corners)))
			}
			far = max(far, best)
		}
		if claimed := float64(g.Error); far > claimed*1.02 || far < claimed*0.9 {
			t.Errorf("%d triangles with an error of %.4f are really %.4f away", len(cut), claimed, far)
		}
		if coarse++; coarse == 8 {
			break
		}
	}
	if coarse < 5 {
		t.Fatalf("only %d levels tested", coarse)
	}
}

func away(p *texel, c *[3]texel, w [3]float64) float64 {
	var sum float64
	for k := range p {
		d := w[0]*c[0][k] + w[1]*c[1][k] + w[2]*c[2][k] - p[k]
		sum += d * d
	}
	return math.Sqrt(sum)
}

func TestNearestOnTriangle(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	point := func() (p texel) {
		for k := range p {
			p[k] = 2*r.Float64() - 1
		}
		return p
	}
	const steps = 60
	for n := range 400 {
		p, c := point(), [3]texel{point(), point(), point()}
		if n%4 == 0 { // no area, or not even a length
			c[n/4%3] = c[(n/4+1)%3]
		}
		w := nearestOnTriangle(&p, &c)
		if !(w[0] >= 0 && w[1] >= 0 && w[2] >= 0) || math.Abs(w[0]+w[1]+w[2]-1) > 1e-12 {
			t.Fatalf("the weights %v are not a place on the triangle", w)
		}
		best := math.Inf(1)
		for i := range steps + 1 {
			for j := range steps + 1 - i {
				a, b := float64(i)/steps, float64(j)/steps
				best = min(best, away(&p, &c, [3]float64{a, b, 1 - a - b}))
			}
		}
		if got := away(&p, &c, w); got > best+1e-12 || got < best-0.05 {
			t.Fatalf("%g away, but a place at %g was found", got, best)
		}
	}
}
