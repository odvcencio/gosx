package deformable

import (
	"math"
	"testing"
)

func TestBuildFoldGeometrySmoothDrape(t *testing.T) {
	geo, pins := buildFoldGeometry()

	const columns, rows = 17, 35
	vertCount := columns * rows
	if len(geo.Positions) != vertCount*3 || len(geo.Normals) != vertCount*3 || len(geo.UVs) != vertCount*2 {
		t.Fatalf("sizes: pos=%d normals=%d uvs=%d, want verts=%d", len(geo.Positions), len(geo.Normals), len(geo.UVs), vertCount)
	}
	if len(geo.Indices) != (columns-1)*(rows-1)*6 {
		t.Fatalf("indices=%d, want %d", len(geo.Indices), (columns-1)*(rows-1)*6)
	}

	// Endpoints and every original knot (even rows) preserved exactly;
	// all positions/normals finite, normals unit length.
	knots := [][2]float64{
		{-1.02, .56}, {-.77, .56}, {-.52, .56}, {-.27, .56}, {-.02, .56},
		{.23, .56}, {.48, .56}, {.73, .57}, {.94, .66}, {1.01, .86},
		{.85, 1.02}, {.62, 1.03}, {.38, 1.04}, {.14, 1.06}, {-.1, 1.1},
		{-.34, 1.18}, {-.58, 1.29}, {-.81, 1.44},
	}
	for i, p := range geo.Positions {
		if math.IsNaN(p) || math.IsInf(p, 0) {
			t.Fatalf("non-finite position at %d", i)
		}
	}
	for v := 0; v < vertCount; v++ {
		n := geo.Normals[v*3 : v*3+3]
		l := math.Sqrt(n[0]*n[0] + n[1]*n[1] + n[2]*n[2])
		if math.Abs(l-1) > 1e-9 {
			t.Fatalf("vertex %d normal length %v, want 1", v, l)
		}
		u, w := geo.UVs[v*2], geo.UVs[v*2+1]
		if u < 0 || u > 1 || w < 0 || w > 1 {
			t.Fatalf("vertex %d UV (%v,%v) out of [0,1]", v, u, w)
		}
	}
	for kr, k := range knots {
		r := 2 * kr // knot row in the 35-row grid
		for _, c := range []int{0, columns / 2, columns - 1} {
			i := (r*columns + c) * 3
			if geo.Positions[i] != k[0] || geo.Positions[i+1] != k[1] {
				t.Fatalf("knot %d col %d at (%v,%v), want (%v,%v)", kr, c, geo.Positions[i], geo.Positions[i+1], k[0], k[1])
			}
			if got, want := geo.UVs[(r*columns+c)*2+1], float64(kr)/float64(len(knots)-1); got != want {
				t.Fatalf("knot %d v=%v, want %v", kr, got, want)
			}
		}
	}
	// First/last rows are the original strip ends (full width in z).
	for _, v := range []int{0, (rows - 1) * columns} {
		if geo.Positions[v*3+2] != -0.575 || geo.Positions[(v+columns-1)*3+2] != 0.575 {
			t.Fatalf("endpoint row %d z span %v..%v, want -0.575..0.575", v/columns, geo.Positions[v*3+2], geo.Positions[(v+columns-1)*3+2])
		}
	}

	// Pins: exactly the span through authored row 6 inclusive = new rows 0..12.
	if len(pins) != 13*columns {
		t.Fatalf("pins=%d, want %d", len(pins), 13*columns)
	}
	pinned := make(map[int]bool, len(pins))
	for _, p := range pins {
		if p < 0 || p >= vertCount || pinned[p] {
			t.Fatalf("pin %d invalid or duplicate", p)
		}
		pinned[p] = true
		if row := p / columns; row > 12 {
			t.Fatalf("pin %d in row %d, beyond authored row 6 (new row 12)", p, row)
		}
	}
	for v := 0; v < 13*columns; v++ {
		if !pinned[v] {
			t.Fatalf("vertex %d (row %d) should be pinned", v, v/columns)
		}
	}

	// Indices reference valid vertices.
	for _, idx := range geo.Indices {
		if idx < 0 || idx >= vertCount {
			t.Fatalf("index %d out of range", idx)
		}
	}
}
