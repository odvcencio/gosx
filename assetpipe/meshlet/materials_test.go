package meshlet

import (
	"bytes"
	"math"
	"slices"
	"testing"
)

func build(t *testing.T, m Mesh) DAGResult {
	t.Helper()
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateDAG(d); err != nil {
		t.Fatal(err)
	}
	return d
}

// paint gives each triangle the material that its middle has.
func paint(m Mesh, material func(p [3]float64) uint32) Mesh {
	m.Materials = nil
	for t := range m.TriangleCount() {
		var at [3]float64
		for _, v := range m.Indices[t*3 : t*3+3] {
			for k := range at {
				at[k] += float64(m.Positions[int(v)*3+k]) / 3
			}
		}
		m.Materials = append(m.Materials, material(at))
	}
	return m
}

// areasOf adds up the area of each material on a cut.
func areasOf(d DAGResult, cut []uint32) map[uint32]float64 {
	sum := map[uint32]float64{}
	for _, id := range cut {
		m := Mesh{Positions: d.Positions}
		for _, area := range areas(m, triangles(d, []uint32{id}), make([]int, len(d.Positions)/3)) {
			sum[d.Nodes[id].Meshlet.MaterialID] += area
		}
	}
	return sum
}

// A ball of four materials, one of them on a small spot. Where they meet it must
// stay closed, however the levels mix, and each must keep its place.
func TestBuildDAGKeepsMaterialsApart(t *testing.T) {
	ball, _ := bumpySphere(80, 1)
	for v := range ball.VertexCount() {
		ball.Tangents = append(ball.Tangents, ball.Positions[v*3+1], float32(v%3), 0, 1)
	}
	material := func(p [3]float64) uint32 {
		switch {
		case p[0] > 0.96:
			return 40
		case p[1] > 0.3*math.Sin(4*math.Atan2(p[2], p[0])):
			return 7
		case p[2] > 0:
			return 2
		}
		return 9
	}
	for name, m := range map[string]Mesh{"textured": ball, "plain": {Positions: ball.Positions, Normals: ball.Normals, Indices: ball.Indices}} {
		m = paint(m, material)
		d := build(t, m)
		of := map[uint32]uint32{}
		for _, n := range d.Nodes {
			for _, v := range n.Meshlet.Vertices {
				if other, ok := of[v]; ok && other != n.Meshlet.MaterialID {
					t.Fatalf("%s: vertex %d has materials %d and %d", name, v, other, n.Meshlet.MaterialID)
				}
				of[v] = n.Meshlet.MaterialID
			}
		}
		// The twins of the vertices on the borders have all that those have.
		type vertex struct {
			at, normal [3]float32
			uv         [2]float32
			tangent    [4]float32
		}
		vertices := map[vertex]bool{}
		for v := range len(d.Positions) / 3 {
			at := vertex{at: [3]float32(d.Positions[v*3:]), normal: [3]float32(d.Normals[v*3:]), uv: [2]float32(d.UVs[v*2:])}
			if d.Tangents != nil {
				at.tangent = [4]float32(d.Tangents[v*4:])
			}
			if v < m.VertexCount() {
				vertices[at] = true
			} else if !vertices[at] {
				t.Fatalf("%s: vertex %d is like none of the mesh's", name, v)
			}
		}
		point := weldPositions(d.Positions, m.Indices)
		for _, eye := range [][3]float32{{0, 0, 1.05}, {1.2, 0, 0}, {2, 2, 2}, {0, 0, 40}} {
			for _, budget := range []float32{0, 0.001, 0.01, 0.1} {
				if e := looseEdge(triangles(d, SelectDAGCutAt(d, eye, budget)), point); e != nil {
					t.Fatalf("%s: eye %v budget %g: edge %v is open or doubled", name, eye, budget, *e)
				}
			}
		}
		whole := areasOf(d, SelectDAGCut(d, 0))
		if len(whole) != 4 {
			t.Fatalf("%s: materials %v", name, whole)
		}
		// A border of length l that is off by e everywhere takes l times e.
		for _, off := range []float32{0.001, 0.003, 0.01, 0.03} {
			cut := areasOf(d, SelectDAGCut(d, off))
			for id, area := range whole {
				if math.Abs(cut[id]-area) > 12*float64(off) {
					t.Errorf("%s: material %d covers %.3f instead of %.3f at an error of %g", name, id, cut[id], area, off)
				}
			}
		}
		if n := len(d.RootIDs); n > 8 {
			t.Errorf("%s: %d clusters are left at the end", name, n)
		}
	}
}

// sheet is a flat square of side 1.
func sheet(cells int, uv func(x, y float64) [2]float64) (m Mesh) {
	for j := range cells + 1 {
		for i := range cells + 1 {
			x, y := float64(i)/float64(cells), float64(j)/float64(cells)
			m.Positions = append(m.Positions, float32(x), float32(y), 0)
			if uv != nil {
				at := uv(x, y)
				m.UVs = append(m.UVs, float32(at[0]), float32(at[1]))
			}
			if i < cells && j < cells {
				a := uint32(j*(cells+1) + i)
				b := a + uint32(cells) + 1
				m.Indices = append(m.Indices, a, a+1, b+1, a, b+1, b)
			}
		}
	}
	return m
}

// materialAt is the material of a sheet at a place on it.
func materialAt(d DAGResult, cut []uint32, x, y float64) (uint32, bool) {
	for _, id := range cut {
		for _, tri := range triangles(d, []uint32{id}) {
			inside := true
			for k := range tri {
				a, b := tri[k], tri[(k+1)%3]
				ax, ay := float64(d.Positions[a*3]), float64(d.Positions[a*3+1])
				bx, by := float64(d.Positions[b*3]), float64(d.Positions[b*3+1])
				inside = inside && (bx-ax)*(y-ay)-(by-ay)*(x-ax) >= 0
			}
			if inside {
				return d.Nodes[id].Meshlet.MaterialID, true
			}
		}
	}
	return 0, false
}

// The error must cover how far the border between two materials has moved, also
// where neither the shape nor the texture shows it.
func TestBuildDAGErrorCoversMaterialBorders(t *testing.T) {
	const steps = 100
	even := func(x, y float64) [2]float64 { return [2]float64{x, y} }
	for name, uv := range map[string]func(x, y float64) [2]float64{"plain": nil, "textured": even} {
		d := build(t, paint(sheet(48, uv), func(p [3]float64) uint32 {
			if p[1] > 0.5+0.2*math.Sin(9*p[0]) {
				return 1
			}
			return 0
		}))
		places := map[uint32][][2]float64{}
		full := SelectDAGCut(d, 0)
		for i := range steps * steps {
			p := [2]float64{(float64(i%steps) + 0.5) / steps, (float64(i/steps) + 0.503) / steps}
			if id, ok := materialAt(d, full, p[0], p[1]); ok {
				places[id] = append(places[id], p)
			}
		}
		for _, off := range []float32{0.001, 0.01, 0.02, 0.03, 0.05, 0.3} {
			cut := SelectDAGCut(d, off)
			if n := len(triangles(d, cut)); off == 0.03 && n > 100 {
				t.Errorf("%s: %d triangles at an error of %g", name, n, off)
			}
			for was, list := range places {
				for _, p := range list {
					id, ok := materialAt(d, cut, p[0], p[1])
					if !ok || id == was {
						continue
					}
					near := math.Inf(1)
					for _, q := range places[id] {
						near = min(near, math.Hypot(p[0]-q[0], p[1]-q[1]))
					}
					if near > float64(off)+1.0/steps {
						t.Fatalf("%s: material %d is %.3f from its place at an error of %g", name, id, near, off)
					}
				}
			}
		}
	}
}

// A small part with a material of its own is what people see, so it must not go
// before the error is as big as it is.
func TestBuildDAGKeepsSmallMaterials(t *testing.T) {
	const cells = 42
	for name, c := range map[string]struct {
		special func(i, j int) bool
		side    float64
		most    int // triangles
	}{
		"sign":   {func(i, j int) bool { return i/2 == 9 && j/2 == 11 }, 2, 60},
		"window": {func(i, j int) bool { return i%7 > 2 && j%7 > 2 }, 4 * 6, 500},
	} {
		m := paint(sheet(cells, nil), func(p [3]float64) uint32 {
			if c.special(int(p[0]*cells), int(p[1]*cells)) {
				return 5
			}
			return 3
		})
		for i := range m.Positions {
			m.Positions[i] *= cells
		}
		d := build(t, m)
		if n := len(triangles(d, SelectDAGCut(d, 0.1))); n > c.most {
			t.Errorf("%s: %d triangles at an error of 0.1, want at most %d", name, n, c.most)
		}
		for _, g := range d.Groups {
			if areasOf(d, SelectDAGCut(d, g.Error))[5] == 0 && float64(g.Error) < 0.8*c.side {
				t.Fatalf("%s: a material with a side of %g is gone at an error of %.3g", name, c.side, g.Error)
			}
		}
	}
}

// One material for each triangle, always the same, is one material.
func TestBuildDAGWithOneMaterialTwice(t *testing.T) {
	m, _ := bumpySphere(24, 1)
	files := [2]bytes.Buffer{}
	for i := range files {
		m.MaterialID, m.Materials = 6, nil
		if i > 0 {
			m = paint(m, func([3]float64) uint32 { return 6 })
			m.MaterialID = 1
		}
		if err := WriteHierarchy(&files[i], build(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	if !bytes.Equal(files[0].Bytes(), files[1].Bytes()) {
		t.Fatal("the files differ")
	}
}

// The parts of a model come with vertices of their own. The joined mesh must be
// closed at every level, and what a part lacks must not be taken from another.
func TestJoinClosesTheBorders(t *testing.T) {
	ball, _ := bumpySphere(48, 1)
	part := func(id uint32, keep func(y float32) bool) Mesh {
		out := Mesh{MaterialID: id}
		at := map[uint32]uint32{}
		for i := 0; i < len(ball.Indices); i += 3 {
			tri := ball.Indices[i : i+3]
			if !keep((ball.Positions[tri[0]*3+1] + ball.Positions[tri[1]*3+1] + ball.Positions[tri[2]*3+1]) / 3) {
				continue
			}
			for _, v := range tri {
				if _, ok := at[v]; !ok {
					at[v] = uint32(out.VertexCount())
					out.Positions = append(out.Positions, ball.Positions[v*3:v*3+3]...)
					out.Normals = append(out.Normals, ball.Normals[v*3:v*3+3]...)
					out.UVs = append(out.UVs, ball.UVs[v*2:v*2+2]...)
					out.Tangents = append(out.Tangents, 1, 0, 0, -1)
				}
				out.Indices = append(out.Indices, at[v])
			}
		}
		return out
	}
	top, belt, bottom := part(4, func(y float32) bool { return y > 0.3 }), part(8, func(y float32) bool { return y <= 0.3 && y > -0.2 }), part(4, func(y float32) bool { return y <= -0.2 })
	belt.UVs, belt.Tangents, belt.Normals = nil, nil, nil
	m, err := Join(top, belt, Mesh{}, bottom)
	if err != nil {
		t.Fatal(err)
	}
	if m.TriangleCount() != ball.TriangleCount() || len(m.Materials) != m.TriangleCount() {
		t.Fatalf("%d triangles and %d materials of %d triangles", m.TriangleCount(), len(m.Materials), ball.TriangleCount())
	}
	first, n := top.VertexCount(), belt.VertexCount()
	if !slices.Equal(m.Normals[:first*3], top.Normals) || !slices.Equal(m.UVs[(first+n)*2:], bottom.UVs) || !slices.Equal(m.Tangents[:first*4], top.Tangents) {
		t.Error("a part has lost an attribute")
	}
	if slices.Max(m.UVs[first*2:(first+n)*2]) != 0 || m.Tangents[first*4+3] != 0 || m.Normals[first*3]*belt.Positions[0] <= 0 {
		t.Error("the part without attributes has wrong ones")
	}
	d := build(t, m)
	point := weldPositions(d.Positions, m.Indices)
	for _, off := range []float32{0, 0.002, 0.01, 0.03, 0.1} {
		if e := looseEdge(triangles(d, SelectDAGCut(d, off)), point); e != nil {
			t.Fatalf("edge %v is open or doubled at an error of %g", *e, off)
		}
	}

	again, err := Join(m, belt)
	if err != nil || !slices.Equal(again.Materials[:len(m.Materials)], m.Materials) || again.Materials[len(m.Materials)] != 8 {
		t.Errorf("a joined mesh lost its materials when it was joined again (%v)", err)
	}

	bare, err := Join(Mesh{Positions: ball.Positions, Indices: ball.Indices}, Mesh{})
	if err != nil || bare.UVs != nil || bare.Tangents != nil {
		t.Errorf("a mesh without a texture got %d UVs and %d tangents (%v)", len(bare.UVs), len(bare.Tangents), err)
	}
	if _, err := Join(top, Mesh{Positions: []float32{1}}); err == nil {
		t.Error("a broken part was joined")
	}
}

// How long a unit of UV is matters for each material on its own. A part next to
// a big one whose texture repeats 300 times, or that has none at all, must not
// lose its own texture.
func TestEachMaterialHasItsOwnTextureScale(t *testing.T) {
	waves, at := wavySheet(40)
	waves.MaterialID = 1
	for name, uv := range map[string]func(x, y float64) [2]float64{
		"tiled": func(x, y float64) [2]float64 { return [2]float64{300 * x, 300 * y} },
		"plain": nil,
	} {
		t.Run(name, func(t *testing.T) {
			wall := sheet(120, uv)
			for i := range wall.Positions {
				wall.Positions[i] = wall.Positions[i]*4 + 5
			}
			m, err := Join(wall, waves)
			if err != nil {
				t.Fatal(err)
			}
			d, levels := build(t, m), uint32(0)
			for _, n := range d.Nodes {
				if n.Meshlet.MaterialID == 1 {
					checkSlide(t, d, n, at)
					levels = max(levels, n.Level)
				}
			}
			if levels < 4 {
				t.Errorf("the part has only %d levels", levels)
			}
		})
	}
}

// The parts of a glTF model often share one list of vertices, so each of them
// brings those of all the others. They must not count for its texture.
func TestUnusedVerticesDoNotChangeTheTextureScale(t *testing.T) {
	palette := sheet(10, func(x, y float64) [2]float64 { return [2]float64{0.3, 0.4} })
	palette.UVs[0] = 0.8
	floor := sheet(10, func(x, y float64) [2]float64 { return [2]float64{300 * x, 300 * y} })
	floor.MaterialID = 1
	units := func(parts ...Mesh) []float64 {
		m, err := Join(parts...)
		if err != nil {
			t.Fatal(err)
		}
		_, look := splitMaterials(m)
		return look.unit
	}
	want := units(palette, floor)
	shared := palette
	shared.Positions = append(slices.Clone(palette.Positions), floor.Positions...)
	shared.UVs = append(slices.Clone(palette.UVs), floor.UVs...)
	if got := units(shared, floor); !slices.Equal(got, want) {
		t.Errorf("a unit of UV has a length of %v, want %v as without the unused vertices", got, want)
	}
}

// A search that begins on another material compares its place with nothing, and
// goes through most of the mesh.
func TestSearchBeginsOnItsMaterial(t *testing.T) {
	const cells = 12
	m := paint(sheet(cells, nil), func(p [3]float64) uint32 { return uint32(p[0]*cells) % 2 })
	m.Normals, m.UVs = m.normals(), make([]float32, m.VertexCount()*2)
	m, look := splitMaterials(m)
	point := weldPositions(m.Positions, m.Indices)
	o := newOriginal(m, point, splitMesh(m, point, Options{}.normalized()), look)
	all := make([]int32, len(o.pos))
	for i := range all {
		all[i] = int32(i)
	}
	for i := range all {
		for material := range int32(2) {
			last := int32(slices.IndexFunc(o.surface.tris, func(tri [3]uint32) bool { return look.at(tri[0]) == material }))
			at := o.begin(all, &query{p: o.pos[i], part: -1, material: material}, last)
			if o.surface.material(at) != material {
				t.Fatalf("the search for material %d at %v begins on the other one", material, o.pos[i])
			}
		}
	}
	at := o.pos[len(all)-1]
	if d, _ := o.surface.nearest(&query{p: at, part: -1, material: -1}, o.begin(all, &query{p: at, part: -1, material: -1}, 0)); d > 1e-9 {
		t.Errorf("the middle of a triangle is %g away from the mesh", d)
	}
}

// A flat triangle may span a place that has another material. Its shape and its
// texture are right there, and what belongs there may still be there as well.
func TestMeasureKnowsMaterials(t *testing.T) {
	const cells = 5
	for name, c := range map[string]struct {
		other       func(i, j int) bool
		least, most float64
	}{
		// The place is as deep as half of its width.
		"notch": {func(i, j int) bool { return i > 0 && i < cells-1 && j > 0 }, 0.2, 0.31},
		"strip": {func(i, j int) bool { return i > 0 && i < cells-1 }, 0.2, 0.31},
	} {
		m := paint(sheet(cells, nil), func(p [3]float64) uint32 {
			if c.other(int(p[0]*cells), int(p[1]*cells)) {
				return 1
			}
			return 0
		})
		m.Normals, m.UVs = m.normals(), make([]float32, m.VertexCount()*2)
		m, look := splitMaterials(m)
		finest := splitMesh(m, weldPositions(m.Positions, m.Indices), Options{}.normalized())
		from := newOriginal(m, weldPositions(m.Positions, m.Indices), finest, look)
		all := []uint32{0, 1}
		if d, _ := from.measure(all, finest, 0); d > 1e-6 {
			t.Errorf("%s: the mesh is %g away from itself", name, d)
		}
		corner := func(x, y float32) uint32 {
			for v, material := range look.of {
				if material == 0 && m.Positions[v*3] == x && m.Positions[v*3+1] == y {
					return uint32(v)
				}
			}
			t.Fatalf("%s: there is no vertex at (%g, %g)", name, x, y)
			return 0
		}
		cover := Meshlet{Vertices: []uint32{corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)}, Indices: []uint8{0, 1, 2, 0, 2, 3}, TriangleCount: 2}
		level := append(slices.Clone(finest), cover)
		if d, _ := from.measure(all, level, 0); d < c.least || d > c.most {
			t.Errorf("%s: a triangle over another material is %.3f away, want %g to %g", name, d, c.least, c.most)
		}
		near := newSurface(from.pos, from.normal, from.uv, level, look)
		from.nameParts(near)
		for i, part := range near.part {
			if from.surface.material(part) != near.material(int32(i)) {
				t.Errorf("%s: triangle %d belongs to a part of another material", name, i)
			}
		}
	}
}

func TestMeshletsHaveOneMaterial(t *testing.T) {
	m := paint(sheet(30, nil), func(p [3]float64) uint32 { return uint32(3*p[0]) + 10 })
	built, err := Build(m, Options{})
	if err != nil {
		t.Fatal(err)
	}
	count := map[uint32]int{}
	if !slices.IsSortedFunc(built.Meshlets, func(a, b Meshlet) int { return int(a.MaterialID) - int(b.MaterialID) }) {
		t.Error("the meshlets don't come material by material")
	}
	for _, c := range built.Meshlets {
		count[c.MaterialID] += int(c.TriangleCount)
		for t3 := range int(c.TriangleCount) {
			var x float32
			for _, local := range c.Indices[t3*3 : t3*3+3] {
				x += m.Positions[c.Vertices[local]*3] / 3
			}
			if uint32(3*x)+10 != c.MaterialID {
				t.Fatalf("a triangle at %.2f is in a meshlet of material %d", x, c.MaterialID)
			}
		}
	}
	if count[10] != 600 || count[11] != 600 || count[12] != 600 {
		t.Errorf("triangles for each material: %v", count)
	}
	m.Materials = m.Materials[1:]
	if _, err := Build(m, Options{}); err == nil {
		t.Error("Build took too few materials")
	}
	if _, err := BuildDAG(m, DAGOptions{}); err == nil {
		t.Error("BuildDAG took too few materials")
	}
}
