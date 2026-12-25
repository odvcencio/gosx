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
	for v := range m.VertexCount() { // one direction everywhere, so light doesn't count
		copy(m.Normals[v*3:], []float32{0, 1, 0})
	}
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

// The search leaves out boxes and triangles that are too far away. It has to
// find the same as a look at every triangle.
func TestNearestMissesNoTriangle(t *testing.T) {
	m, r := makeGridMesh(30, 30), rand.New(rand.NewPCG(3, 4))
	for i := range m.Positions {
		m.Positions[i] += r.Float32()
	}
	for i := range m.UVs {
		m.UVs[i] += r.Float32() / 20
	}
	point := weldPositions(m.Positions, m.Indices)
	s := newOriginal(m, point, splitMesh(m, point, Options{}.normalized()), &materials{unit: []float64{30}}).surface
	for n := range 2000 {
		q := query{part: -1, texture: n%2 == 0, uv: [2]float64{r.Float64(), r.Float64()}}
		for k := range q.p {
			q.p[k] = 14*r.Float64() - 7
		}
		if n%4 < 2 {
			q.p[2] = 1.2 * r.Float64()
		}
		if n%3 == 0 {
			q.light = unitVector([3]float64{r.Float64(), r.Float64(), 1})
		}
		want := math.Inf(1)
		for i := range s.tris {
			d, _ := s.from2(&q, int32(i), math.Inf(1))
			want = min(want, d)
		}
		_, found := s.nearest(&q, int32(r.IntN(len(s.tris))))
		if got, _ := s.from2(&q, found, math.Inf(1)); got != want {
			t.Fatalf("query %d: a triangle at %g was found, but one is at %g", n, math.Sqrt(got), math.Sqrt(want))
		}
	}
}

func TestFindPartsEndsAtSeams(t *testing.T) {
	// Two squares side by side. The second has its own vertices on the shared edge.
	pos := [][3]float64{{0, 0, 0}, {1, 0, 0}, {1, 1, 0}, {0, 1, 0}, {1, 0, 0}, {2, 0, 0}, {2, 1, 0}, {1, 1, 0}}
	tris := [][3]uint32{{0, 1, 2}, {0, 2, 3}, {4, 5, 6}, {4, 6, 7}}
	point := []uint32{0, 1, 2, 3, 1, 5, 6, 2}
	on := [][2]float64{{0, 0}, {1, 0}, {1, 1}, {0, 1}, {1, 0}, {2, 0}, {2, 1}, {1, 1}}
	seam := [][2]float64{{0, 0}, {1, 0}, {1, 1}, {0, 1}, {5, 0}, {6, 0}, {6, 1}, {5, 1}}
	back := [][2]float64{{0, 0}, {1, 0}, {1, 1}, {0, 1}, {1, 0}, {0, 0}, {0, 1}, {1, 1}}
	for _, c := range []struct {
		name string
		uv   [][2]float64
		one  bool
	}{{"without a texture", nil, true}, {"the texture goes on", on, true}, {"a seam", seam, false}, {"the texture turns back", back, false}} {
		parts := findParts(&surface{pos: pos, uv: c.uv, tris: tris}, point)
		if parts[0] != parts[1] || parts[2] != parts[3] || (parts[1] == parts[2]) != c.one {
			t.Errorf("%s: parts %v", c.name, parts)
		}
	}
}
