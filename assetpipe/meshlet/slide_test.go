package meshlet

import (
	"math"
	"testing"
)

// wavySheet is a flat square of cells by cells quads and side 1, with a texture
// that is squeezed and stretched over it. at is the UV that belongs to a place.
func wavySheet(cells int) (m Mesh, at func(x, y float64) [2]float64) {
	at = func(x, y float64) [2]float64 {
		return [2]float64{x + 0.03*math.Sin(9*x+4*y), y + 0.03*math.Cos(7*y-5*x)}
	}
	for j := 0; j <= cells; j++ {
		for i := 0; i <= cells; i++ {
			x, y := float64(i)/float64(cells), float64(j)/float64(cells)
			uv := at(x, y)
			m.Positions = append(m.Positions, float32(x), float32(y), 0)
			m.UVs = append(m.UVs, float32(uv[0]), float32(uv[1]))
			if i < cells && j < cells {
				a, b := uint32(j*(cells+1)+i), uint32((j+1)*(cells+1)+i)
				m.Indices = append(m.Indices, a, a+1, b, a+1, b+1, b)
			}
		}
	}
	return m, at
}

// checkSlide compares a cluster's texture with the UV that belongs to a place.
func checkSlide(t *testing.T, d DAGResult, n ClusterNode, at func(x, y float64) [2]float64) {
	t.Helper()
	if n.Level == 0 {
		return
	}
	for _, tri := range triangles(d, []uint32{n.ID}) {
		for _, w := range [][3]float64{{1. / 3, 1. / 3, 1. / 3}, {.5, .5, 0}, {0, .5, .5}, {.5, 0, .5}} {
			var x, y, u, v float64
			for k, i := range tri {
				x += w[k] * float64(d.Positions[i*3])
				y += w[k] * float64(d.Positions[i*3+1])
				u += w[k] * float64(d.UVs[i*2])
				v += w[k] * float64(d.UVs[i*2+1])
			}
			// The error is taken at some places of each triangle, and counts
			// a little less where the texture is stretched.
			uv := at(x, y)
			if slide := math.Hypot(u-uv[0], v-uv[1]); slide > 1.5*float64(n.LODError) {
				t.Fatalf("level %d: the texture is %g away at (%.2f, %.2f), with an error of %g", n.Level, slide, x, y, n.LODError)
			}
		}
	}
}

// The sheet stays flat, so all of the error is the texture's.
func TestBuildDAGErrorCoversTheTexture(t *testing.T) {
	m, at := wavySheet(96)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if d.LevelCount < 6 || len(triangles(d, d.RootIDs)) > 200 {
		t.Fatalf("%d levels, the last with %d triangles", d.LevelCount, len(triangles(d, d.RootIDs)))
	}
	for _, n := range d.Nodes {
		checkSlide(t, d, n, at)
	}
	for i, n := range d.Nodes {
		if n.Level == uint32(d.LevelCount)-1 && n.LODError > 0.05 {
			t.Fatalf("cluster %d has an error of %g", i, n.LODError)
		}
	}
}

func TestTextureErrorIgnoresTheScaleOfTheUVs(t *testing.T) {
	errors := func(scale float32) []float32 {
		m, _ := wavySheet(32)
		for i := range m.UVs {
			m.UVs[i] *= scale
		}
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		var out []float32
		for _, g := range d.Groups {
			out = append(out, g.Error)
		}
		return out
	}
	one, tiled := errors(1), errors(64)
	if len(one) == 0 || len(one) != len(tiled) {
		t.Fatalf("%d and %d groups", len(one), len(tiled))
	}
	for i := range one {
		if math.Abs(float64(one[i]-tiled[i])) > 1e-3*float64(one[i]) {
			t.Fatalf("group %d: error %g, and %g when the texture repeats 64 times", i, one[i], tiled[i])
		}
	}
}

func TestAnEvenTextureCostsNothing(t *testing.T) {
	m, _ := wavySheet(32)
	for v := range len(m.UVs) / 2 {
		m.UVs[v*2], m.UVs[v*2+1] = 3*m.Positions[v*3]+1, 2*m.Positions[v*3+1]
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range d.RootIDs {
		if e := d.Nodes[id].LODError; e > 1e-5 {
			t.Fatalf("cluster %d has an error of %g", id, e)
		}
	}
}

func TestOneBadTexturePointDoesNotSpoilTheMesh(t *testing.T) {
	for _, bad := range []float64{math.NaN(), math.Inf(1), math.Inf(-1), 3e38, 1e6} {
		m, _ := wavySheet(32)
		m.UVs[len(m.UVs)/2] = float32(bad)
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		for i, node := range d.Nodes {
			if e := float64(node.LODError); !(e < 1) {
				t.Fatalf("with a UV of %g, cluster %d has an error of %g", bad, i, e)
			}
		}
	}
}

func TestOneStretchedTriangleDoesNotSpoilTheTexture(t *testing.T) {
	m, _ := wavySheet(32)
	want := uvUnits(m, make([]int32, m.VertexCount()), 1)[0]
	first := uint32(m.VertexCount())
	m.Positions = append(m.Positions, 2, 0, 0, 2.02, 0, 0, 2, 0.02, 0)
	m.UVs = append(m.UVs, 0, 0, 1e4, 0, 0, 1)
	m.Indices = append(m.Indices, first, first+1, first+2)
	if got := uvUnits(m, make([]int32, m.VertexCount()), 1)[0]; math.Abs(got-want) > 0.05*want {
		t.Errorf("a unit of the texture is %g long, and %g with one stretched triangle", want, got)
	}
}
