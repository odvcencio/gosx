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

func TestPackDAGPagesDeterminism(t *testing.T) {
	m := makeGridMesh(28, 24)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	a, err := PackDAGPages(d, GPUDAGPackOptions{NodesPerPage: 4})
	if err != nil {
		t.Fatal(err)
	}
	// Reverse ChildIDs on every node to verify child-list packing is deterministic.
	for i := range d.Nodes {
		c := d.Nodes[i].ChildIDs
		for l, r := 0, len(c)-1; l < r; l, r = l+1, r-1 {
			c[l], c[r] = c[r], c[l]
		}
	}
	b, err := PackDAGPages(d, GPUDAGPackOptions{NodesPerPage: 4})
	if err != nil {
		t.Fatal(err)
	}
	if a.Version != GPUDAGFormatVersion || a.PageCount == 0 || int(a.NodeCount) != len(d.Nodes) {
		t.Fatalf("unexpected packed header: %+v", a)
	}
	if !bytes.Equal(a.Pages, b.Pages) || !bytes.Equal(a.Nodes, b.Nodes) || !bytes.Equal(a.ChildIDs, b.ChildIDs) {
		t.Fatal("PackDAGPages output is not deterministic")
	}
	if len(a.Pages) != int(a.PageCount)*GPUDAGPageStrideBytes || len(a.Nodes) != int(a.NodeCount)*GPUDAGNodeStrideBytes || len(a.ChildIDs) != int(a.ChildIDCount)*4 {
		t.Fatal("packed buffer lengths disagree with counts")
	}
}

func TestPackDAGPagesResidencyFallback(t *testing.T) {
	m := makeGridMesh(28, 24)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if d.LevelCount < 2 {
		t.Fatal("need multilevel DAG")
	}
	resident := make(map[uint32]bool, len(d.Nodes))
	evictedLeaf := uint32(math.MaxUint32)
	for _, n := range d.Nodes {
		if n.Level == 0 && evictedLeaf == math.MaxUint32 && len(n.ParentIDs) > 0 {
			evictedLeaf = n.ID
			resident[n.ID] = false
			continue
		}
		resident[n.ID] = true
	}
	if evictedLeaf == math.MaxUint32 {
		t.Fatal("could not find leaf with parent")
	}
	packed, err := PackDAGPages(d, GPUDAGPackOptions{NodesPerPage: 2, ResidentNodeIDs: resident})
	if err != nil {
		t.Fatal(err)
	}
	if packed.Flags&GPUDAGHeaderFlagHasResidency == 0 {
		t.Fatal("expected residency header flag")
	}
	u32 := binary.LittleEndian.Uint32
	f32 := func(b []byte) float32 { return math.Float32frombits(u32(b)) }

	for i, n := range d.Nodes {
		rec := packed.Nodes[i*GPUDAGNodeStrideBytes:]
		if f32(rec[0:]) != n.Meshlet.Bounds.Center[0] || f32(rec[12:]) != n.Meshlet.Bounds.Radius {
			t.Fatalf("node %d bounds mismatch", i)
		}
		if f32(rec[32:]) != n.LODError || f32(rec[36:]) != n.ParentError {
			t.Fatalf("node %d error interval mismatch", i)
		}
		firstChild, childCount := u32(rec[40:]), u32(rec[44:])
		if int(childCount) != len(n.ChildIDs) || firstChild+childCount > packed.ChildIDCount {
			t.Fatalf("node %d child range invalid: %d+%d", i, firstChild, childCount)
		}
		for k := uint32(1); k < childCount; k++ {
			prev := u32(packed.ChildIDs[(firstChild+k-1)*4:])
			curr := u32(packed.ChildIDs[(firstChild+k)*4:])
			if prev >= curr {
				t.Fatalf("node %d children not strictly sorted: %d >= %d", i, prev, curr)
			}
		}
		pageIdx := u32(rec[48:])
		if pageIdx >= packed.PageCount {
			t.Fatalf("node %d invalid page index %d", i, pageIdx)
		}
		pageRec := packed.Pages[pageIdx*GPUDAGPageStrideBytes:]
		fbNode := u32(rec[52:])
		levelAndFlags := u32(rec[60:])
		if (levelAndFlags & 0xffff) != n.Level {
			t.Fatalf("node %d level mismatch", i)
		}
		flags := levelAndFlags >> 16
		if n.ID == evictedLeaf {
			if flags&GPUDAGFlagResident != 0 {
				t.Fatalf("evicted leaf %d marked resident", n.ID)
			}
			if u32(pageRec[16:])&GPUDAGFlagResident != 0 {
				t.Fatalf("page %d containing evicted leaf %d marked resident", pageIdx, n.ID)
			}
			if fbNode == GPUDAGInvalidIndex || d.Nodes[fbNode].Level <= n.Level {
				t.Fatalf("evicted leaf %d missing coarser fallback node: %d", n.ID, fbNode)
			}
			if fbPage := u32(pageRec[12:]); fbPage == GPUDAGInvalidIndex || u32(packed.Pages[fbPage*GPUDAGPageStrideBytes+8:]) <= u32(pageRec[8:]) {
				t.Fatalf("page %d missing coarser fallback page: %d", pageIdx, fbPage)
			}
		} else {
			if flags&GPUDAGFlagResident == 0 {
				t.Fatalf("resident node %d missing resident flag", n.ID)
			}
		}
		if len(n.ParentIDs) == 0 {
			if flags&GPUDAGFlagRoot == 0 || fbNode != GPUDAGInvalidIndex {
				t.Fatalf("root node %d flags/fallback mismatch: %x %d", n.ID, flags, fbNode)
			}
		}
		if len(n.ChildIDs) == 0 && flags&GPUDAGFlagLeaf == 0 {
			t.Fatalf("leaf node %d missing leaf flag", n.ID)
		}
	}
}

func TestWriteDAGV2LayoutAndShortWrite(t *testing.T) {
	m := makeGridMesh(16, 16)
	d, err := BuildDAG(m, DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := WriteDAGV2(&buf, d, GPUDAGPackOptions{NodesPerPage: 8}); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	if string(raw[:4]) != "GSD2" {
		t.Fatalf("bad magic: %q", raw[:4])
	}
	u32 := binary.LittleEndian.Uint32
	if u32(raw[4:]) != GPUDAGFormatVersion {
		t.Fatalf("bad version: %d", u32(raw[4:]))
	}
	verts, idxs, clusters, pages, childIDs := u32(raw[8:]), u32(raw[12:]), u32(raw[16:]), u32(raw[20:]), u32(raw[24:])
	wantSize := GPUDAGHeaderBytes +
		int(verts)*GPUVertexStrideBytes +
		int(idxs)*4 +
		int(clusters)*GPUMeshletStrideBytes +
		int(pages)*GPUDAGPageStrideBytes +
		int(clusters)*GPUDAGNodeStrideBytes +
		int(childIDs)*4
	if len(raw) != wantSize {
		t.Fatalf("size=%d want=%d", len(raw), wantSize)
	}
	if err := WriteDAGV2(shortDAGWriter{}, d, GPUDAGPackOptions{}); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("short write: %v", err)
	}
}

func TestPackDAGPagesRejectsInvalid(t *testing.T) {
	if _, err := PackDAGPages(DAGResult{}, GPUDAGPackOptions{}); err == nil {
		t.Fatal("expected error for empty DAG")
	}
	m := makeGridMesh(16, 16)
	for name, mutate := range map[string]func(*DAGResult){
		"missingChild":   func(d *DAGResult) { d.Nodes[len(d.Nodes)-1].ChildIDs = []uint32{math.MaxUint32} },
		"childInversion": func(d *DAGResult) { d.Nodes[0].ChildIDs = []uint32{0} },
		"parentBounds":   func(d *DAGResult) { d.Nodes[0].ParentBounds.Radius = float32(math.NaN()) },
		"levelOverflow":  func(d *DAGResult) { d.Nodes[0].Level = math.MaxUint16 + 1 },
	} {
		t.Run(name, func(t *testing.T) {
			d, err := BuildDAG(m, DAGOptions{})
			if err != nil {
				t.Fatal(err)
			}
			mutate(&d)
			if _, err := PackDAGPages(d, GPUDAGPackOptions{}); err == nil {
				t.Fatalf("expected error for %s", name)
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
