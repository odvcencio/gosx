package meshlet

import (
	"math"
	"slices"
	"testing"
)

// The sine of pi isn't quite zero, so the points at the pole of a sphere are not
// quite one. The levels must be as light as those of a sphere that is closed.
func TestBuildDAGClosesThePolesOfASphere(t *testing.T) {
	const rings, wide = 40, 81
	ball := func(up float64, tidy func(x float64) float64) Mesh {
		var m Mesh
		for j := range rings + 1 {
			for i := range wide {
				theta, phi := math.Pi*float64(j)/rings, 2*math.Pi*float64(i)/(wide-1)
				for _, x := range []float64{math.Sin(theta) * math.Cos(phi), up + math.Cos(theta), math.Sin(theta) * math.Sin(phi)} {
					m.Positions = append(m.Positions, float32(tidy(x)))
				}
				a, b := uint32(j*wide+i), uint32((j+1)*wide+i)
				if i < wide-1 && j > 0 && j < rings {
					m.Indices = append(m.Indices, a, a+1, b)
				}
				if i < wide-1 && j < rings-1 {
					m.Indices = append(m.Indices, a+1, b+1, b)
				}
			}
		}
		return m
	}
	count := func(m Mesh) (n []int) {
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		for _, far := range []float32{0.01, 0.03, 0.1} {
			n = append(n, len(triangles(d, SelectDAGCut(d, far))))
		}
		return n
	}
	// The second one stands on the ground.
	for _, up := range []float64{0, 1} {
		got := count(ball(up, func(x float64) float64 { return x }))
		want := count(ball(up, func(x float64) float64 {
			if math.Abs(x) < 1e-12 {
				return 0
			}
			return x
		}))
		if !slices.Equal(got, want) {
			t.Errorf("%v triangles, %v if the sphere is closed", got, want)
		}
	}
}

// A low kerb in a mesh with map coordinates is nearly nothing beside them.
func TestWeldPositionsKeepsKerbs(t *testing.T) {
	const x, y = 500000, 5000000
	class := weldPositions([]float32{x, y, 0, x, y, 0.12, x, y, -0.12, x, y, 0}, []uint32{0, 1, 2, 3})
	if want := []uint32{0, 1, 2, 0}; !slices.Equal(class, want) {
		t.Errorf("points %v, want %v", class, want)
	}
}

// Exporters leave vertices behind that nothing uses, and some are far away.
func TestBuildDAGIgnoresUnusedVertices(t *testing.T) {
	m, _ := bumpySphere(32, 1)
	m.Normals, m.Tangents = nil, nil
	clean, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	m.Positions = append(m.Positions, 1e13, 0, 0)
	if m.UVs != nil {
		m.UVs = append(m.UVs, 0, 0)
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if d.LevelCount != clean.LevelCount {
		t.Errorf("%d levels with an unused vertex, %d without", d.LevelCount, clean.LevelCount)
	}
}
