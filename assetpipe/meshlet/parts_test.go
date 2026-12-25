package meshlet

import (
	"math"
	"testing"
)

// pieces is a wall of square cells of side 1. Each cell belongs to a piece of
// the texture, and pieces don't share vertices. It also returns the piece of
// each vertex.
func pieces(cells int, piece func(i, j int) int, uv func(piece int, x, y float64) [2]float64) (Mesh, []int) {
	var m Mesh
	var of []int
	at := map[[3]int]uint32{}
	vertex := func(piece, i, j int) uint32 {
		v, ok := at[[3]int{piece, i, j}]
		if !ok {
			v = uint32(len(of))
			at[[3]int{piece, i, j}] = v
			t := uv(piece, float64(i), float64(j))
			m.Positions = append(m.Positions, float32(i), float32(j), 0)
			m.UVs = append(m.UVs, float32(t[0]), float32(t[1]))
			of = append(of, piece)
		}
		return v
	}
	for j := range cells {
		for i := range cells {
			p := piece(i, j)
			a, b, c, d := vertex(p, i, j), vertex(p, i+1, j), vertex(p, i+1, j+1), vertex(p, i, j+1)
			m.Indices = append(m.Indices, a, b, c, a, c, d)
		}
	}
	return m, of
}

// areas adds up the area of each piece.
func areas(m Mesh, tris [][3]uint32, of []int) map[int]float64 {
	sum := map[int]float64{}
	for _, tri := range tris {
		var c [3][3]float64
		for k, v := range tri {
			c[k] = [3]float64{float64(m.Positions[v*3]), float64(m.Positions[v*3+1]), float64(m.Positions[v*3+2])}
		}
		n := triCross(c[0], c[1], c[2])
		sum[of[tri[0]]] += math.Sqrt(dot3(n, n)) / 2
	}
	return sum
}

// A sign on a flat wall, or a window, costs nothing to take away if only the
// surface counts, but it is what people see.
func TestBuildDAGKeepsSignsAndWindows(t *testing.T) {
	sign := func(i, j int) int {
		if i/2 == 9 && j/2 == 11 {
			return 1
		}
		return 0
	}
	window := func(i, j int) int {
		if i%7 > 2 && j%7 > 2 {
			return 1 + i/7 + 6*(j/7)
		}
		return 0
	}
	own := func(piece int, x, y float64) [2]float64 { return [2]float64{x/100 + float64(piece)*0.45, y / 100} }
	palette := func(piece int, _, _ float64) [2]float64 { return [2]float64{0.25 + 0.5*float64(min(piece, 1)), 0.5} }
	for name, c := range map[string]struct {
		piece func(i, j int) int
		uv    func(piece int, x, y float64) [2]float64
		most  int // triangles
	}{
		"sign":           {sign, own, 100},
		"palette sign":   {sign, palette, 100},
		"palette window": {window, palette, 700},
	} {
		m, of := pieces(42, c.piece, c.uv)
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		cut := triangles(d, SelectDAGCut(d, 0.1))
		if len(cut) > c.most {
			t.Errorf("%s: %d triangles at an error of 0.1, want at most %d", name, len(cut), c.most)
		}
		whole := areas(m, triangles(d, SelectDAGCut(d, 0)), of)
		for _, g := range d.Groups {
			left := areas(m, triangles(d, SelectDAGCut(d, g.Error)), of)
			for piece, area := range whole {
				if side := math.Sqrt(area); left[piece] == 0 && float64(g.Error) < side {
					t.Fatalf("%s: a piece with a side of %.2f is gone at an error of %.3g", name, side, g.Error)
				}
			}
		}
	}
}

// A poster is gone also if the wall just behind it is still there.
func TestBuildDAGErrorOfPostersOnAWall(t *testing.T) {
	const cells, across = 32, 4
	m, of := pieces(cells, func(int, int) int { return 0 }, func(_ int, x, y float64) [2]float64 { return [2]float64{x / 80, y / 80} })
	for p := range across * across {
		x, y, first := float32(p%across)*8+2, float32(p/across)*8+3, uint32(len(of))
		for k := range 4 {
			dx, dy := float32((k+1)/2%2), float32(k/2)
			m.Positions = append(m.Positions, x+3*dx, y+3*dy, 0.02)
			m.UVs = append(m.UVs, 0.5+(float32(p%across)+0.6*dx)/8, 0.5+(float32(p/across)+0.6*dy)/8)
			of = append(of, 1+p)
		}
		m.Indices = append(m.Indices, first, first+1, first+2, first, first+2, first+3)
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gone := 0
	for _, g := range d.Groups {
		if left := areas(m, triangles(d, SelectDAGCut(d, g.Error)), of); len(left) < 1+across*across {
			gone++
			if g.Error < 3 {
				t.Fatalf("%d of %d posters are gone at an error of %.3g", 1+across*across-len(left), across*across, g.Error)
			}
		}
	}
	if gone == 0 {
		t.Error("no level is without a poster, so this test shows nothing")
	}
}

// Where a texture turns back at every tile, the same texture is always close by.
// A level that shows a few tiles in place of many is wrong all the same.
func TestBuildDAGErrorOfMirroredTiles(t *testing.T) {
	const cells = 48
	var m Mesh
	for j := range cells + 1 {
		for i := range cells + 1 {
			m.Positions = append(m.Positions, float32(i), float32(j), 0)
			m.UVs = append(m.UVs, float32(i%2), float32(j%2))
			if a := uint32(j*(cells+1) + i); i < cells && j < cells {
				m.Indices = append(m.Indices, a, a+1, a+cells+2, a, a+cells+2, a+cells+1)
			}
		}
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range d.Groups {
		if n := len(triangles(d, SelectDAGCut(d, g.Error))); n < len(m.Indices)/3/4 && g.Error < 2 {
			t.Fatalf("%d of %d triangles are left at an error of %.3g", n, len(m.Indices)/3, g.Error)
		}
	}
}
