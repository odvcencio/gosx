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

// walk visits the tree as the GPU does and returns the clusters it draws and
// the number of nodes and clusters it had to test.
func walk(p PackedHierarchy, d DAGResult, eye [3]float32, budget float32) (cut []uint32, tested int) {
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
				if own.LODError == 0 || fine(own.LODError, own.LODBounds) {
					cut = append(cut, p.Order[i])
				}
			} else if !fine(p.Nodes[i].MaxParentError, p.Nodes[i].Bounds) {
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
			got, _ := walk(p, d, eye, budget)
			if !slices.Equal(got, want) {
				t.Fatalf("eye %v budget %g: the walk draws %d clusters, the cut has %d", eye, budget, len(got), len(want))
			}
		}
	}
	// What a far view costs must not depend on the detail it does not show.
	if cut, tested := walk(p, d, [3]float32{0, 0, 1000}, 0.001); len(cut) != 1 || tested > 40 {
		t.Fatalf("a distant mesh draws %d clusters after %d tests, of %d", len(cut), tested, len(d.Nodes))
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
	raw, u := b.Bytes(), binary.LittleEndian.Uint32
	clusters := int(p.MeshletCount)
	if string(raw[:4]) != "GSD3" || u(raw[8:]) != p.VertexCount || u(raw[12:]) != p.IndexCount || u(raw[16:]) != p.MeshletCount || u(raw[20:]) != uint32(len(p.Nodes)) || u(raw[24:]) != uint32(p.Depth) {
		t.Fatalf("header %x", raw[:HierarchyHeaderBytes])
	}
	descs := HierarchyHeaderBytes + len(p.VertexPool) + len(p.IndexPool)
	nodes := descs + clusters*(GPUMeshletStrideBytes+16)
	if len(raw) != nodes+len(p.Nodes)*HierarchyNodeStrideBytes {
		t.Fatalf("%d bytes", len(raw))
	}
	seen := make([]bool, clusters)
	for i, n := range p.Nodes {
		at := raw[nodes+i*HierarchyNodeStrideBytes:]
		if u(at[20:]) != n.First || u(at[24:])&^hierarchyLeaf != n.Count || (u(at[24:])&hierarchyLeaf != 0) != n.Leaf {
			t.Fatalf("node %d: %x", i, at[:HierarchyNodeStrideBytes])
		}
		if !n.Leaf {
			continue
		}
		for c := n.First; c < n.First+n.Count; c++ {
			own := d.Nodes[p.Order[c]]
			desc := raw[descs+int(c)*GPUMeshletStrideBytes:]
			if seen[c] || math.Float32frombits(u(desc[36:])) != n.MaxParentError || math.Float32frombits(u(desc[32:])) != own.LODError || u(desc[40:]) != 3 {
				t.Fatalf("cluster %d of leaf %d: %x", c, i, desc[:GPUMeshletStrideBytes])
			}
			seen[c] = true
		}
	}
	if slices.Contains(seen, false) {
		t.Fatal("a cluster is in no leaf")
	}
	if err := WriteHierarchy(shortDAGWriter{}, d); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
	if err := WriteHierarchy(io.Discard, DAGResult{}); err == nil {
		t.Fatal("wrote a hierarchy of nothing")
	}
}
