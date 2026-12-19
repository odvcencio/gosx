package meshlet

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os"
	"testing"
)

func TestDAGAsset(t *testing.T) {
	m := Mesh{Positions: []float32{-.8, -.8, .25, .8, -.8, .25, .8, .8, .25, -.8, .8, .25}, Indices: []uint32{0, 1, 2, 0, 2, 3}}
	dag, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := WriteDAG(&buf, dag); err != nil {
		t.Fatal(err)
	}
	// The browser reads this exact file without an intermediate JSON mesh.
	want, err := os.ReadFile("testdata/quad.gsd")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(want, buf.Bytes()) {
		t.Fatalf("GSD1 wire layout changed: %x", buf.Bytes())
	}
	if err := WriteDAG(shortDAGWriter{}, dag); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
}

type shortDAGWriter struct{}

func (shortDAGWriter) Write(data []byte) (int, error) { return len(data) - 1, nil }

func TestPackedDAGCut(t *testing.T) {
	m := makeGridMesh(28, 24)
	m.MaterialID = 7
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Groups) == 0 {
		t.Fatal("need a multilevel DAG")
	}
	p, err := PackDAG(d)
	if err != nil {
		t.Fatal(err)
	}
	if int(p.MeshletCount) != len(d.Nodes) || int(p.VertexCount)*3 != len(d.Positions) {
		t.Fatal("incomplete pools")
	}
	roots := map[uint32]bool{}
	for _, i := range d.RootIDs {
		roots[i] = true
	}
	var next uint32
	for i, n := range d.Nodes {
		if roots[n.ID] != (len(n.ParentIDs) == 0) {
			t.Fatalf("stale frontier at %d", i)
		}
		desc := p.MeshletDescs[i*GPUMeshletStrideBytes:]
		u := binary.LittleEndian.Uint32
		if u(desc[24:]) != next || u(desc[32:]) != math.Float32bits(n.LODError) || u(desc[36:]) != math.Float32bits(n.ParentError) || u(desc[40:]) != 7 || u(desc[44:]) != n.Level {
			t.Fatalf("descriptor %d disagrees with cut", i)
		}
		for _, local := range n.Meshlet.Indices {
			if u(p.IndexPool[next*4:]) != n.Meshlet.Vertices[local] {
				t.Fatalf("node %d index %d", i, next)
			}
			next++
		}
	}
	if next != p.IndexCount {
		t.Fatal("incomplete index pool")
	}
}

func TestPackDAGRejectsBrokenReferences(t *testing.T) {
	m := makeGridMesh(16, 16)
	for name, mutate := range map[string]func(*DAGResult){
		"vertex":   func(d *DAGResult) { d.Nodes[0].Meshlet.Vertices[0] = math.MaxUint32 },
		"local":    func(d *DAGResult) { d.Nodes[0].Meshlet.Indices[0] = 255 },
		"counts":   func(d *DAGResult) { d.Nodes[0].Meshlet.TriangleCount = 0 },
		"error":    func(d *DAGResult) { d.Nodes[0].ParentError = float32(math.NaN()) },
		"child":    func(d *DAGResult) { d.Groups[0].ChildClusterIDs[0] = math.MaxUint32 },
		"parent":   func(d *DAGResult) { d.Groups[0].ParentClusterIDs[0] = math.MaxUint32 },
		"position": func(d *DAGResult) { d.Positions[2] = float32(math.Inf(1)) },
	} {
		t.Run(name, func(t *testing.T) {
			d, err := BuildDAG(m, DAGOptions{})
			if err != nil {
				t.Fatal(err)
			}
			mutate(&d)
			var b bytes.Buffer
			if err := WriteDAG(&b, d); err == nil || b.Len() != 0 {
				t.Fatalf("bad DAG wrote %d bytes: %v", b.Len(), err)
			}
		})
	}
}

func BenchmarkBuildClusterDAG(b *testing.B) {
	m := makeGridMesh(96, 96)
	b.ReportAllocs()
	for b.Loop() {
		if _, err := BuildDAG(m, DAGOptions{}); err != nil {
			b.Fatal(err)
		}
	}
}
