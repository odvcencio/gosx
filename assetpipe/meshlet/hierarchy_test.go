package meshlet

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"slices"
	"testing"
)

// walk visits the tree as the GPU does, with the first pages loaded, and returns
// the clusters it draws and the number of nodes and clusters it had to test.
func walk(p PackedHierarchy, d DAGResult, eye [3]float32, budget float32, pages int) (cut []uint32, tested int) {
	fine := func(err float32, b Bounds) bool {
		if err >= math.MaxFloat32 {
			return false
		}
		return float64(err) <= float64(budget)*math.Max(0, sphereReach(eye, b)-2*float64(b.Radius))
	}
	queue := []uint32{0}
	for len(queue) > 0 {
		n := p.Nodes[queue[0]]
		queue = queue[1:]
		for i := n.First; i < n.First+n.Count; i++ {
			tested++
			if n.Leaf {
				own := d.Nodes[p.Order[i]]
				if own.LODError == 0 || p.Nodes[p.Sources[i]].Page >= uint32(pages) || fine(own.LODError, own.LODBounds) {
					cut = append(cut, p.Order[i])
				}
			} else if below := p.Nodes[i]; !(below.Leaf && below.Page >= uint32(pages)) && !fine(below.MaxParentError, below.Bounds) {
				queue = append(queue, i)
			}
		}
	}
	slices.Sort(cut)
	return cut, tested
}

func TestHierarchyWalkFindsTheCut(t *testing.T) {
	m, _ := bumpySphere(192, 1)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := PackHierarchy(d)
	if err != nil {
		t.Fatal(err)
	}
	if p.Depth > 8 {
		t.Fatalf("%d steps to the deepest leaf of %d clusters", p.Depth, len(d.Nodes))
	}
	for _, eye := range [][3]float32{{0, 0, 1.05}, {1.2, 0, 0}, {2, 2, 2}, {0, 0, 10}, {0, 0, 1000}, {0, 0, 0}} {
		for _, budget := range []float32{0, 0.001, 0.01} {
			want := SelectDAGCutAt(d, eye, budget)
			got, _ := walk(p, d, eye, budget, len(p.Pages))
			if !slices.Equal(got, want) {
				t.Fatalf("eye %v budget %g: the walk draws %d clusters, the cut has %d", eye, budget, len(got), len(want))
			}
		}
	}
	// What a far view costs must not depend on the detail it does not show.
	if cut, tested := walk(p, d, [3]float32{0, 0, 1000}, 0.001, len(p.Pages)); len(cut) != 1 || tested > 40 {
		t.Fatalf("a distant mesh draws %d clusters after %d tests, of %d", len(cut), tested, len(d.Nodes))
	}
}

// A half-loaded mesh is coarser, never open.
func TestHierarchyPagesAlwaysShowTheWholeMesh(t *testing.T) {
	m, _ := bumpySphere(96, 1)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := PackHierarchy(d)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Pages) < 12 {
		t.Fatalf("%d clusters in %d pages", p.MeshletCount, len(p.Pages))
	}
	point := weldPositions(d.Positions, m.Indices)
	for _, eye := range [][3]float32{{0, 0, 1.05}, {1.5, 0.5, 0}} {
		before := 0
		for pages := 1; pages <= len(p.Pages); pages++ {
			cut, _ := walk(p, d, eye, 0.001, pages)
			tris := triangles(d, cut)
			if e := looseEdge(tris, point); e != nil {
				t.Fatalf("eye %v, %d of %d pages: edge %v is open or doubled", eye, pages, len(p.Pages), *e)
			}
			if len(tris) < before {
				t.Fatalf("eye %v: page %d takes detail away, %d triangles after %d", eye, pages, len(tris), before)
			}
			before = len(tris)
		}
		if first, _ := walk(p, d, eye, 0.001, 1); len(triangles(d, first))*4 > before {
			t.Fatalf("eye %v: the first page has %d of %d triangles", eye, len(triangles(d, first)), before)
		}
	}
}

// separateRocks makes a mesh of many small pieces, side by side.
func separateRocks(wide int) Mesh {
	rock, _ := bumpySphere(4, 0.4)
	var m Mesh
	for i := range wide * wide {
		at := [3]float32{float32(i % wide), float32(i / wide), float32(i%7) / 7}
		first := uint32(m.VertexCount())
		for v, x := range rock.Positions {
			m.Positions = append(m.Positions, x+at[v%3])
		}
		m.Normals, m.UVs = append(m.Normals, rock.Normals...), append(m.UVs, rock.UVs...)
		for _, v := range rock.Indices {
			m.Indices = append(m.Indices, first+v)
		}
	}
	return m
}

// Separate pieces never become one, so the coarsest clusters of a mesh of
// thousands need more than one page. Those come first, and are always drawn.
func TestHierarchyOfManyPieces(t *testing.T) {
	m := separateRocks(36)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := PackHierarchy(d)
	if err != nil {
		t.Fatal(err)
	}
	base, roots := 0, 0
	for _, n := range p.Nodes {
		if n.Leaf && n.MaxParentError >= math.MaxFloat32 {
			base, roots = max(base, int(n.Page)+1), roots+int(n.Count)
		}
	}
	if base < 2 || roots != len(d.RootIDs) || int(p.Pages[base-1].First) >= roots || base > len(p.Pages)/2 {
		t.Fatalf("%d of %d coarsest clusters are in the first %d of %d pages", roots, len(d.RootIDs), base, len(p.Pages))
	}
	point := weldPositions(d.Positions, m.Indices)
	for _, eye := range [][3]float32{{18, 18, 1.5}, {18, 18, 1e5}} {
		for pages := base; pages <= len(p.Pages); pages++ {
			cut, _ := walk(p, d, eye, 0.001, pages)
			if e := looseEdge(triangles(d, cut), point); e != nil {
				t.Fatalf("eye %v, %d of %d pages: edge %v is open or doubled", eye, pages, len(p.Pages), *e)
			}
			pieces := map[uint32]bool{}
			for _, tri := range triangles(d, cut) {
				pieces[tri[0]/uint32(m.VertexCount()/(36*36))] = true
			}
			if len(pieces) != 36*36 {
				t.Fatalf("eye %v, %d of %d pages: %d pieces are there", eye, pages, len(p.Pages), len(pieces))
			}
		}
		cut, _ := walk(p, d, eye, 0.001, len(p.Pages))
		if want := SelectDAGCutAt(d, eye, 0.001); !slices.Equal(cut, want) {
			t.Fatalf("eye %v: the walk draws %d clusters, the cut has %d", eye, len(cut), len(want))
		}
	}
	if got := needs(t, d); got != hierarchyNeedsFirstPages {
		t.Errorf("the file needs %b", got)
	}
}

// needs returns what the file asks of its reader.
func needs(t *testing.T, d DAGResult) uint32 {
	t.Helper()
	var b bytes.Buffer
	if err := WriteHierarchy(&b, d); err != nil {
		t.Fatal(err)
	}
	return binary.LittleEndian.Uint32(b.Bytes()[36:])
}

// Zeros for normals light each triangle on its own. The file says so for each
// vertex, and a level that turns its triangles away has an error for it.
func TestHierarchyLightsTrianglesOnTheirOwn(t *testing.T) {
	m, _ := bumpySphere(48, 1)
	m.UVs = nil
	cut := map[bool]int{}
	for _, flat := range []bool{false, true} {
		for v := range m.VertexCount() {
			up := []float32{0, 1, 0} // one direction everywhere, so light doesn't count
			if flat {
				up[1] = 0
			}
			copy(m.Normals[v*3:], up)
		}
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		cut[flat] = len(triangles(d, SelectDAGCut(d, 0.01)))
		p, err := PackHierarchy(d)
		if err != nil {
			t.Fatal(err)
		}
		for v := range int(p.VertexCount) {
			if n := binary.LittleEndian.Uint32(p.VertexPool[v*GPUVertexStrideBytes+12:]); (n == flatNormal) != flat {
				t.Fatalf("vertex %d has the normal %#x, and flat is %t", v, n, flat)
			}
		}
		if want := map[bool]uint32{true: hierarchyNeedsFlatNormals}[flat]; needs(t, d) != want {
			t.Errorf("the file needs %b, want %b", needs(t, d), want)
		}
	}
	// A vertex that no triangle uses isn't in the file, so it needs nothing.
	m.Positions, m.Normals = append(m.Positions, 9, 9, 9), append(m.Normals, 0, 0, 0)
	for v := range m.VertexCount() - 1 {
		m.Normals[v*3+1] = 1
	}
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := needs(t, d); got != 0 {
		t.Errorf("with an unused vertex, the file needs %b", got)
	}
	if cut[true] < cut[false]*3/2 {
		t.Errorf("%d triangles where each is lit on its own, and %d where light doesn't count", cut[true], cut[false])
	}
}

func TestNoDirectionPacksToTheFlatNormal(t *testing.T) {
	for _, x := range []float32{-1, 0, 1, float32(math.Copysign(0, -1)), 1e-20, -1e-20} {
		for _, y := range []float32{-1, 0, 1, 1e-20} {
			for _, z := range []float32{-1, 0, 1, -1e-20} {
				if packNormal(x, y, z) == flatNormal != (x == 0 && y == 0 && z == 0) {
					t.Errorf("(%v, %v, %v) packs to %#x", x, y, z, packNormal(x, y, z))
				}
			}
		}
	}
}

func TestHierarchyVerticesCarryMaps(t *testing.T) {
	m, _ := bumpySphere(16, 1)
	m.UVs = nil
	for i := range len(m.Positions) / 3 {
		// 1 + 1/8192 is no half float.
		m.UVs = append(m.UVs, 1+float32(i)/8192, -float32(i))
	}
	for _, tangents := range []bool{false, true} {
		m.Tangents = nil
		if tangents {
			for range len(m.Positions) / 3 {
				m.Tangents = append(m.Tangents, 0, 1, 0, -1)
			}
		}
		d, err := BuildDAG(m, DAGOptions{})
		if err != nil {
			t.Fatal(err)
		}
		p, err := PackHierarchy(d)
		if err != nil {
			t.Fatal(err)
		}
		want := map[bool]uint32{true: packSnorm4x8(0, 1, 0, -1)}[tangents]
		for v := range int(p.VertexCount) {
			at := p.VertexPool[v*GPUVertexStrideBytes:]
			u, w := binary.LittleEndian.Uint32, math.Float32frombits
			if u(at[20:]) != want || w(u(at[24:])) != m.UVs[v*2] || w(u(at[28:])) != m.UVs[v*2+1] {
				t.Fatalf("tangents %t, vertex %d: %x", tangents, v, at[:GPUVertexStrideBytes])
			}
		}
	}
}

func TestWriteHierarchyLayout(t *testing.T) {
	m, _ := bumpySphere(48, 1)
	m.MaterialID = 3
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	p, err := PackHierarchy(d)
	if err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := WriteHierarchy(&b, d); err != nil {
		t.Fatal(err)
	}
	raw, u, f := b.Bytes(), binary.LittleEndian.Uint32, func(b []byte) float32 { return math.Float32frombits(binary.LittleEndian.Uint32(b)) }
	clusters, nodes, pages := int(p.MeshletCount), len(p.Nodes), len(p.Pages)
	if string(raw[:4]) != "GSD3" {
		t.Fatalf("magic %q", raw[:4])
	}
	for i, want := range []int{3, clusters, int(p.IndexCount), nodes, p.Depth, pages, HierarchyPageVertices, HierarchyPageIndices, 0, 0, 0} {
		if got := u(raw[4+i*4:]); got != uint32(want) {
			t.Fatalf("header word %d is %d, want %d", i+1, got, want)
		}
	}
	descs := raw[HierarchyHeaderBytes:]
	tree := descs[clusters*(GPUMeshletStrideBytes+16):]
	sources := tree[nodes*HierarchyNodeStrideBytes:]
	table := sources[clusters*4:]
	geometry := table[pages*16:]

	leafOf := make([]int, clusters)
	for i, n := range p.Nodes {
		at := tree[i*HierarchyNodeStrideBytes:]
		if f(at[16:]) != n.MaxParentError || u(at[20:]) != n.First || u(at[24:])&^hierarchyLeaf != n.Count || (u(at[24:])&hierarchyLeaf != 0) != n.Leaf {
			t.Fatalf("node %d: %x", i, at[:HierarchyNodeStrideBytes])
		}
		if !n.Leaf {
			if u(at[28:]) != 0 {
				t.Fatalf("node %d has page %x", i, u(at[28:]))
			}
			continue
		}
		page := p.Pages[n.Page]
		if u(at[28:]) != n.Page|hierarchyNotLoaded || n.First < page.First || n.First+n.Count > page.First+page.Count {
			t.Fatalf("leaf %d is in page %x", i, u(at[28:]))
		}
		for c := n.First; c < n.First+n.Count; c++ {
			desc := descs[int(c)*GPUMeshletStrideBytes:]
			if leafOf[c] != 0 || f(desc[36:]) != n.MaxParentError || f(desc[32:]) != 0 || u(desc[40:]) != 3 {
				t.Fatalf("cluster %d of leaf %d: %x", c, i, desc[:GPUMeshletStrideBytes])
			}
			leafOf[c] = i
		}
	}
	if slices.Contains(leafOf, 0) {
		t.Fatal("a cluster is in no leaf")
	}
	for c := range clusters {
		own, source := d.Nodes[p.Order[c]], u(sources[c*4:])
		if source == 0 {
			if own.LODError != 0 {
				t.Fatalf("cluster %d has error %g and no source", c, own.LODError)
			}
			continue
		}
		leaf := p.Nodes[source]
		if !leaf.Leaf || leaf.MaxParentError != own.LODError || leaf.Bounds != own.LODBounds || leaf.Page < p.Nodes[leafOf[c]].Page {
			t.Fatalf("cluster %d comes from node %d: %+v", c, source, leaf)
		}
	}
	var tri uint32
	for i, page := range p.Pages {
		at := table[i*16:]
		if u(at) != page.First || u(at[4:]) != page.Count || u(at[8:]) != uint32(len(page.Vertices)) || u(at[12:]) != uint32(len(page.Indices)) {
			t.Fatalf("page %d: %x", i, at[:16])
		}
		vertices := geometry
		indices := geometry[len(page.Vertices)*GPUVertexStrideBytes:]
		for k := range page.Indices {
			local := int(binary.LittleEndian.Uint16(indices[k*2:]))
			whole := int(u(p.IndexPool[tri*4:]))
			if !bytes.Equal(vertices[local*GPUVertexStrideBytes:][:GPUVertexStrideBytes], p.VertexPool[whole*GPUVertexStrideBytes:][:GPUVertexStrideBytes]) {
				t.Fatalf("page %d index %d is not vertex %d", i, k, whole)
			}
			tri++
		}
		geometry = indices[(len(page.Indices)*2+3)&^3:]
	}
	if tri != p.IndexCount || len(geometry) != 0 {
		t.Fatalf("%d of %d indices, %d bytes left", tri, p.IndexCount, len(geometry))
	}
	if err := WriteHierarchy(shortDAGWriter{}, d); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
	if err := WriteHierarchy(io.Discard, DAGResult{}); err == nil {
		t.Fatal("wrote a hierarchy of nothing")
	}
}
