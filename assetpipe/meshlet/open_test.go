package meshlet

import (
	"math"
	"testing"
)

// plateWithHoles is a flat plate of side by side squares, each with a round hole.
func plateWithHoles(count, around int) Mesh {
	var m Mesh
	at := map[[2]float32]uint32{}
	vertex := func(x, y float64) uint32 {
		k := [2]float32{float32(math.Round(x*1e5) / 1e5), float32(math.Round(y*1e5) / 1e5)}
		i, ok := at[k]
		if !ok {
			i = uint32(len(at))
			at[k] = i
			m.Positions = append(m.Positions, k[0], k[1], 0)
			m.Normals = append(m.Normals, 0, 0, 1)
		}
		return i
	}
	const rings = 6
	for j := range count {
		for i := range count {
			place := func(ring, a int) uint32 {
				angle := 2 * math.Pi * float64(a%around) / float64(around)
				dx, dy := math.Cos(angle), math.Sin(angle)
				out := 0.5 / max(math.Abs(dx), math.Abs(dy))
				r := 0.3 + (out-0.3)*float64(ring)/rings
				return vertex(float64(i)+0.5+r*dx, float64(j)+0.5+r*dy)
			}
			for ring := range rings {
				for a := range around {
					p, q, r, s := place(ring, a), place(ring+1, a), place(ring+1, a+1), place(ring, a+1)
					m.Indices = append(m.Indices, p, q, r, p, r, s)
				}
			}
		}
	}
	return m
}

// A hole that gets smaller covers a place that was open. No vertex of the mesh
// is far from the surface then, but the picture is wrong all the same.
func TestBuildDAGErrorCoversHoles(t *testing.T) {
	m := plateWithHoles(6, 32)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	changed := 0
	for _, g := range d.Groups {
		cut := triangles(d, SelectDAGCut(d, g.Error))
		var far float64
		for _, tri := range cut {
			var c [3][2]float64
			for k, v := range tri {
				c[k] = [2]float64{float64(m.Positions[v*3]), float64(m.Positions[v*3+1])}
			}
			const steps = 12
			for i := range steps + 1 {
				for j := range steps + 1 - i {
					a, b := float64(i)/steps, float64(j)/steps
					x, y := c[0][0]*a+c[1][0]*b+c[2][0]*(1-a-b), c[0][1]*a+c[1][1]*b+c[2][1]*(1-a-b)
					far = max(far, 0.3-math.Hypot(x-math.Floor(x)-0.5, y-math.Floor(y)-0.5))
				}
			}
		}
		if far > 0.02 {
			changed++
		}
		if far > float64(g.Error)*1.05+0.002 { // the hole has corners
			t.Errorf("%d triangles with an error of %.4f reach %.4f into a hole", len(cut), g.Error, far)
		}
	}
	if changed == 0 {
		t.Fatal("no level changes a hole")
	}
}

// quads returns loose squares of a width whose lower corners are at the places.
func quads(width float32, places [][2]float32) Mesh {
	var m Mesh
	for _, p := range places {
		n := uint32(m.VertexCount())
		m.Positions = append(m.Positions, p[0], p[1], 0, p[0]+width, p[1], 0, p[0]+width, p[1]+width, 0, p[0], p[1]+width, 0)
		m.Indices = append(m.Indices, n, n+1, n+2, n, n+2, n+3)
	}
	return m
}

// A loose part that is gone is wrong by its own size, however far away the rest is.
func TestBuildDAGErrorOfLooseParts(t *testing.T) {
	m, _ := wavySheet(48)
	m.UVs = nil
	body := len(m.Indices)
	var places [][2]float32
	for i := range 20 {
		places = append(places, [2]float32{4 + float32(i), 7})
	}
	flakes := quads(0.01, places)
	first := uint32(m.VertexCount())
	m.Positions = append(m.Positions, flakes.Positions...)
	for _, v := range flakes.Indices {
		m.Indices = append(m.Indices, first+v)
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	fewest := body
	for _, g := range d.Groups {
		cut := triangles(d, SelectDAGCut(d, g.Error))
		fewest = min(fewest, len(cut))
		if g.Error > 0.1 {
			t.Errorf("%d triangles have an error of %g, but the flakes are only 0.01 wide", len(cut), g.Error)
		}
	}
	if fewest > 124 {
		t.Errorf("the coarsest level has %d triangles", fewest)
	}
}

// Many loose parts that are gone together leave a gap that is as wide as the way
// to the next one that is there.
func TestBuildDAGErrorOfAWallOfLooseParts(t *testing.T) {
	const side = 48
	var places [][2]float32
	for i := range side * side {
		places = append(places, [2]float32{float32(i % side), float32(i / side)})
	}
	m := quads(0.98, places)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range d.Groups {
		cut := triangles(d, SelectDAGCut(d, g.Error))
		var gap float64
		for _, p := range places {
			best := math.Inf(1)
			for _, tri := range cut {
				best = min(best, math.Hypot(float64(m.Positions[tri[0]*3]-p[0]), float64(m.Positions[tri[0]*3+1]-p[1])))
			}
			gap = max(gap, best)
		}
		if gap > 1.5*float64(g.Error)+1.5 {
			t.Errorf("%d triangles with an error of %g leave gaps of %g", len(cut), g.Error, gap)
		}
	}
}

// patches is a flat sheet of side 1 whose texture is cut into square patches,
// each with a place and a turn of its own in the texture.
func patches(cells, across int) Mesh {
	m := Mesh{}
	at := map[[4]int]uint32{}
	for j := range cells {
		for i := range cells {
			a, b := i*across/cells, j*across/cells
			var corner [4]uint32
			for k, c := range [][2]int{{0, 0}, {1, 0}, {1, 1}, {0, 1}} {
				key := [4]int{a, b, i + c[0], j + c[1]}
				v, ok := at[key]
				if !ok {
					v = uint32(len(at))
					at[key] = v
					x, y := float64(key[2])/float64(cells), float64(key[3])/float64(cells)
					u, w := x-float64(a)/float64(across), y-float64(b)/float64(across)
					turn := math.Pi / 2 * float64((a*5+b*3)%4)
					n := (a*7 + b*11) * (across + 1) % (across * across)
					m.Positions = append(m.Positions, float32(x), float32(y), 0)
					m.UVs = append(m.UVs, float32(float64(n%across)/float64(across)*2+u*math.Cos(turn)-w*math.Sin(turn)), float32(float64(n/across)/float64(across)*2+u*math.Sin(turn)+w*math.Cos(turn)))
				}
				corner[k] = v
			}
			m.Indices = append(m.Indices, corner[0], corner[1], corner[2], corner[0], corner[2], corner[3])
		}
	}
	return m
}

// Two patches that meet on the mesh can be far apart in the texture. That is no
// error.
func TestBuildDAGErrorWithManyPatches(t *testing.T) {
	d, err := BuildDAG(patches(96, 6), DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range d.Groups {
		if cut := triangles(d, SelectDAGCut(d, g.Error)); len(cut) > 200 && g.Error > 1e-5 {
			t.Errorf("%d triangles of a flat and even sheet have an error of %g", len(cut), g.Error)
		}
	}
}

// Where every face has one color of a palette, a window must not go before it is
// too small to see.
func TestBuildDAGErrorCoversAPalette(t *testing.T) {
	const cells, window = 64, 14
	var m Mesh
	at := map[[3]int]uint32{}
	for j := range cells {
		for i := range cells {
			x, y, in := i-cells/2, j-cells/2, 0
			if x*x+y*y < window*window {
				in = 1
			}
			var corner [4]uint32
			for k, c := range [][2]int{{0, 0}, {1, 0}, {1, 1}, {0, 1}} {
				key := [3]int{in, i + c[0], j + c[1]}
				v, ok := at[key]
				if !ok {
					v = uint32(len(at))
					at[key] = v
					m.Positions = append(m.Positions, float32(key[1]), float32(key[2]), 0)
					m.UVs = append(m.UVs, 0.1+0.8*float32(in), 0.5)
				}
				corner[k] = v
			}
			m.Indices = append(m.Indices, corner[0], corner[1], corner[2], corner[0], corner[2], corner[3])
		}
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range d.Groups {
		var glass float64
		for _, tri := range triangles(d, SelectDAGCut(d, g.Error)) {
			var p [3][3]float64
			for k, v := range tri {
				p[k] = [3]float64{float64(m.Positions[v*3]), float64(m.Positions[v*3+1])}
			}
			if n := triCross(p[0], p[1], p[2]); m.UVs[tri[0]*2] > 0.5 {
				glass += math.Sqrt(dot3(n, n)) / 2
			}
		}
		if whole := math.Pi * window * window; glass < whole/2 && g.Error < window/4 || glass == 0 && g.Error < window/2 {
			t.Errorf("%.0f of %.0f of the window are left, with an error of %g", glass, whole, g.Error)
		}
	}
}

// A triangle without area has no nearest place of its own, but it must not take
// the others along.
func TestBuildDAGWithEmptyTriangles(t *testing.T) {
	m, _ := bumpySphere(24, 1)
	var poles []uint32
	for i := range uint32(48) {
		poles = append(poles, i, i, i+49)
	}
	m.Indices = append(poles, m.Indices...)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range d.Groups {
		if !(g.Error < 1) {
			t.Fatalf("level %d has an error of %g", g.Level, g.Error)
		}
	}
}
