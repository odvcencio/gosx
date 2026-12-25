package meshlet

import (
	"math"
	"testing"
)

// bumpySphere is a closed surface with a texture seam from pole to pole. The
// second result is the distance from a point to the true surface.
func bumpySphere(rings int, scale float64) (Mesh, func(p [3]float64) float64) {
	height := func(x, y, z float64) float64 {
		return scale * (1 + 0.02*math.Sin(9*x)*math.Sin(11*y)*math.Sin(7*z))
	}
	var m Mesh
	wide := 2*rings + 1
	for j := 0; j <= rings; j++ {
		for i := 0; i < wide; i++ {
			theta, phi := math.Pi*float64(j)/float64(rings), math.Pi*float64(i%(2*rings))/float64(rings)
			x, y, z := math.Sin(theta)*math.Cos(phi), math.Cos(theta), math.Sin(theta)*math.Sin(phi)
			if j == 0 || j == rings { // the poles are one point each
				x, y, z = 0, math.Copysign(1, y), 0
			}
			r := height(x, y, z)
			m.Positions = append(m.Positions, float32(x*r), float32(y*r), float32(z*r))
			m.Normals = append(m.Normals, float32(x), float32(y), float32(z))
			m.UVs = append(m.UVs, float32(i)/float32(2*rings), float32(j)/float32(rings))
		}
	}
	for j := 0; j < rings; j++ {
		for i := 0; i < 2*rings; i++ {
			a, b := uint32(j*wide+i), uint32((j+1)*wide+i)
			if j > 0 {
				m.Indices = append(m.Indices, a, a+1, b)
			}
			if j < rings-1 {
				m.Indices = append(m.Indices, a+1, b+1, b)
			}
		}
	}
	return m, func(p [3]float64) float64 {
		l := math.Sqrt(dot3(p, p))
		return math.Abs(l - height(p[0]/l, p[1]/l, p[2]/l))
	}
}

func triangles(d DAGResult, ids []uint32) [][3]uint32 {
	var out [][3]uint32
	for _, id := range ids {
		m := d.Nodes[id].Meshlet
		for t := 0; t < int(m.TriangleCount); t++ {
			out = append(out, [3]uint32{m.Vertices[m.Indices[t*3]], m.Vertices[m.Indices[t*3+1]], m.Vertices[m.Indices[t*3+2]]})
		}
	}
	return out
}

// looseEdge returns an edge that does not have exactly one triangle on each side.
func looseEdge(tris [][3]uint32, point []uint32) *[2]uint32 {
	edges := map[[2]uint32]int{}
	for _, tri := range tris {
		for k := range tri {
			edges[[2]uint32{point[tri[k]], point[tri[(k+1)%3]]}]++
		}
	}
	for e, n := range edges {
		if n != 1 || edges[[2]uint32{e[1], e[0]}] != 1 {
			return &e
		}
	}
	return nil
}

// A closed surface must get as coarse as the screen needs, or distant objects
// cost as much as near ones.
func TestBuildDAGReachesOneCluster(t *testing.T) {
	m, _ := bumpySphere(96, 1)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateDAG(d); err != nil {
		t.Fatal(err)
	}
	if coarse := triangles(d, d.RootIDs); len(d.RootIDs) != 1 || len(coarse) > MaxTriangles {
		t.Fatalf("%d triangles end as %d in %d clusters, want one cluster", m.TriangleCount(), len(coarse), len(d.RootIDs))
	}
	if len(d.Positions) != len(m.Positions) {
		t.Fatalf("the hierarchy holds %d vertices for a mesh of %d", len(d.Positions)/3, m.VertexCount())
	}
	if len(d.Nodes) > 3*len(SelectDAGCut(d, 0)) {
		t.Fatalf("%d clusters for %d at full detail", len(d.Nodes), len(SelectDAGCut(d, 0)))
	}
}

// The renderer compares LODError with a pixel, so it has to be a length.
func TestBuildDAGErrorIsADistance(t *testing.T) {
	for _, scale := range []float64{0.01, 1, 100} {
		m, distance := bumpySphere(64, scale)
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		claimed, measured := make([]float64, d.LevelCount), make([]float64, d.LevelCount)
		for _, n := range d.Nodes {
			claimed[n.Level] = math.Max(claimed[n.Level], float64(n.LODError))
			for _, tri := range triangles(d, []uint32{n.ID}) {
				var mid [3]float64
				for _, v := range tri {
					for k := range mid {
						mid[k] += float64(d.Positions[int(v)*3+k]) / 3
					}
				}
				measured[n.Level] = math.Max(measured[n.Level], distance(mid))
			}
		}
		for l := 1; l < d.LevelCount; l++ {
			// The first level also inherits the tessellation of the input.
			if off := measured[l] - measured[0]; off > 1.5*claimed[l] || claimed[l] > 4*measured[l] {
				t.Errorf("scale %g level %d: error %.3g, measured %.3g", scale, l, claimed[l], measured[l])
			}
		}
	}
}

// Detail differs across one mesh. Wherever two levels meet, every edge must
// still have its other side.
func TestSelectDAGCutAtHasNoCracks(t *testing.T) {
	m, _ := bumpySphere(96, 1)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	point := weldPositions(d.Positions, m.Indices)
	full := len(SelectDAGCut(d, 0))
	mixed := 0
	for _, eye := range [][3]float32{{0, 0, 1.05}, {1.2, 0, 0}, {0, 1.5, 0}, {2, 2, 2}, {0, 0, 40}, {0, 0, 0}} {
		for _, budget := range []float32{0, 0.001, 0.01, 0.1} {
			cut := SelectDAGCutAt(d, eye, budget)
			if e := looseEdge(triangles(d, cut), point); e != nil {
				t.Fatalf("eye %v budget %g: edge %v is open or doubled", eye, budget, *e)
			}
			if budget == 0 && len(cut) != full {
				t.Fatalf("eye %v: %d of %d clusters without an error budget", eye, len(cut), full)
			}
			levels := map[uint32]bool{}
			for _, id := range cut {
				levels[d.Nodes[id].Level] = true
			}
			if len(levels) > 1 {
				mixed++
			}
		}
	}
	if mixed < 6 {
		t.Fatalf("only %d views mix levels, so seams between levels were hardly tested", mixed)
	}
}

// Vertices on both sides of a texture seam share a position. A triangle that
// took one from each side would show the whole texture squeezed into it.
func TestBuildDAGKeepsTextureSeams(t *testing.T) {
	m, _ := bumpySphere(64, 1)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range d.Nodes {
		if n.Level > 5 {
			continue // too coarse to tell a wide triangle from a torn one
		}
		for _, tri := range triangles(d, []uint32{n.ID}) {
			lo, hi := float32(2), float32(-1)
			for _, v := range tri {
				if y := d.Positions[v*3+1]; math.Abs(float64(y)) > 0.9 {
					lo, hi = 0, 0 // every u meets at a pole
					break
				}
				lo, hi = min(lo, d.UVs[v*2]), max(hi, d.UVs[v*2])
			}
			if hi-lo > 0.5 {
				t.Fatalf("level %d triangle %v spans %.2f of the texture", n.Level, tri, hi-lo)
			}
		}
	}
}
