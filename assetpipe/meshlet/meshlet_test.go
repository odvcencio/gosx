package meshlet

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"
)

func makeGridMesh(nx, ny int) Mesh {
	var pos []float32
	var normals []float32
	var uvs []float32
	for y := 0; y <= ny; y++ {
		for x := 0; x <= nx; x++ {
			fx := float32(x) / float32(nx)
			fy := float32(y) / float32(ny)
			z := float32(0.1 * math.Sin(float64(fx)*math.Pi*2) * math.Cos(float64(fy)*math.Pi*2))
			pos = append(pos, fx*10.0-5.0, fy*10.0-5.0, z)
			normals = append(normals, 0, 0, 1)
			uvs = append(uvs, fx, fy)
		}
	}
	var idx []uint32
	stride := nx + 1
	for y := 0; y < ny; y++ {
		for x := 0; x < nx; x++ {
			v00 := uint32(y*stride + x)
			v10 := v00 + 1
			v01 := v00 + uint32(stride)
			v11 := v01 + 1
			idx = append(idx, v00, v10, v11, v00, v11, v01)
		}
	}
	return Mesh{
		Positions:  pos,
		Normals:    normals,
		UVs:        uvs,
		Indices:    idx,
		MaterialID: 7,
	}
}

func makeUVSphereMesh(stacks, slices int, radius float64) Mesh {
	var pos []float32
	var idx []uint32
	for i := 0; i <= stacks; i++ {
		phi := math.Pi * float64(i) / float64(stacks)
		sinPhi, cosPhi := math.Sin(phi), math.Cos(phi)
		for j := 0; j <= slices; j++ {
			theta := 2.0 * math.Pi * float64(j) / float64(slices)
			x := radius * sinPhi * math.Cos(theta)
			y := radius * cosPhi
			z := radius * sinPhi * math.Sin(theta)
			pos = append(pos, float32(x), float32(y), float32(z))
		}
	}
	stride := slices + 1
	for i := 0; i < stacks; i++ {
		for j := 0; j < slices; j++ {
			a := uint32(i*stride + j)
			b := a + uint32(stride)
			if i != 0 {
				idx = append(idx, a, b, a+1)
			}
			if i != stacks-1 {
				idx = append(idx, a+1, b, b+1)
			}
		}
	}
	return Mesh{Positions: pos, Indices: idx, MaterialID: 3}
}

func TestBuildLimitsAndTrianglePreservation(t *testing.T) {
	mesh := makeGridMesh(24, 24) // 24*24*2 = 1152 triangles
	res, err := Build(mesh, Options{})
	if err != nil {
		t.Fatalf("Build failed: %v", err)
	}
	if len(res.Meshlets) == 0 {
		t.Fatal("expected non-empty meshlets")
	}
	if res.TotalTriangles != mesh.TriangleCount() {
		t.Fatalf("triangle count mismatch: got %d, want %d", res.TotalTriangles, mesh.TriangleCount())
	}

	seenTris := make(map[[3]uint32]int)
	for i, m := range res.Meshlets {
		if int(m.VertexCount) > MaxVertices || int(m.VertexCount) == 0 {
			t.Fatalf("meshlet %d vertex count %d out of [1,%d]", i, m.VertexCount, MaxVertices)
		}
		if int(m.TriangleCount) > MaxTriangles || int(m.TriangleCount) == 0 {
			t.Fatalf("meshlet %d triangle count %d out of [1,%d]", i, m.TriangleCount, MaxTriangles)
		}
		if len(m.Indices) != int(m.TriangleCount)*3 {
			t.Fatalf("meshlet %d index length %d != %d", i, len(m.Indices), m.TriangleCount*3)
		}
		if m.Bounds.Radius <= 0 {
			t.Fatalf("meshlet %d invalid bounding sphere radius %v", i, m.Bounds.Radius)
		}
		// Verify every vertex in meshlet lies inside its bounding sphere.
		for _, gv := range m.Vertices {
			dx := mesh.Positions[gv*3+0] - m.Bounds.Center[0]
			dy := mesh.Positions[gv*3+1] - m.Bounds.Center[1]
			dz := mesh.Positions[gv*3+2] - m.Bounds.Center[2]
			dist := float32(math.Sqrt(float64(dx*dx + dy*dy + dz*dz)))
			if dist > m.Bounds.Radius+1e-4 {
				t.Fatalf("meshlet %d vertex %d outside sphere: dist=%v > radius=%v", i, gv, dist, m.Bounds.Radius)
			}
		}
		for tri := 0; tri < int(m.TriangleCount); tri++ {
			a := m.Vertices[m.Indices[tri*3+0]]
			b := m.Vertices[m.Indices[tri*3+1]]
			c := m.Vertices[m.Indices[tri*3+2]]
			seenTris[[3]uint32{a, b, c}]++
		}
	}

	if len(seenTris) != mesh.TriangleCount() {
		t.Fatalf("reconstructed unique triangles %d != %d", len(seenTris), mesh.TriangleCount())
	}
	for tri := 0; tri < mesh.TriangleCount(); tri++ {
		key := [3]uint32{mesh.Indices[tri*3+0], mesh.Indices[tri*3+1], mesh.Indices[tri*3+2]}
		if seenTris[key] != 1 {
			t.Fatalf("triangle %v count=%d, want 1", key, seenTris[key])
		}
	}
}

func TestCullConeCorrectness(t *testing.T) {
	// Flat patch facing +Z should never be culled from front (+Z eye),
	// and SHOULD be culled when viewed directly from behind (-Z eye).
	flat := makeGridMesh(6, 6)
	for v := 0; v < flat.VertexCount(); v++ {
		flat.Positions[v*3+2] = 0
	}
	res, err := Build(flat, Options{})
	if err != nil {
		t.Fatalf("Build flat failed: %v", err)
	}
	for i, m := range res.Meshlets {
		if m.Cone.Degenerate {
			t.Fatalf("flat meshlet %d should have non-degenerate cone", i)
		}
		// Front eye at z = +20: dir = normalize(center - eye) points toward -Z.
		frontEye := [3]float64{float64(m.Bounds.Center[0]), float64(m.Bounds.Center[1]), 20.0}
		dx := float64(m.Bounds.Center[0]) - frontEye[0]
		dy := float64(m.Bounds.Center[1]) - frontEye[1]
		dz := float64(m.Bounds.Center[2]) - frontEye[2]
		dl := math.Sqrt(dx*dx + dy*dy + dz*dz)
		frontDot := (dx/dl)*float64(m.Cone.Axis[0]) + (dy/dl)*float64(m.Cone.Axis[1]) + (dz/dl)*float64(m.Cone.Axis[2])
		if frontDot >= float64(m.Cone.Cutoff) {
			t.Fatalf("meshlet %d falsely culled from front: dot=%v >= cutoff=%v", i, frontDot, m.Cone.Cutoff)
		}

		// Back eye at z = -20: dir = normalize(center - eye) points toward +Z.
		backEye := [3]float64{float64(m.Bounds.Center[0]), float64(m.Bounds.Center[1]), -20.0}
		bdx := float64(m.Bounds.Center[0]) - backEye[0]
		bdy := float64(m.Bounds.Center[1]) - backEye[1]
		bdz := float64(m.Bounds.Center[2]) - backEye[2]
		bdl := math.Sqrt(bdx*bdx + bdy*bdy + bdz*bdz)
		backDot := (bdx/bdl)*float64(m.Cone.Axis[0]) + (bdy/bdl)*float64(m.Cone.Axis[1]) + (bdz/bdl)*float64(m.Cone.Axis[2])
		if backDot < float64(m.Cone.Cutoff) {
			t.Fatalf("meshlet %d failed backface cull from rear: dot=%v < cutoff=%v", i, backDot, m.Cone.Cutoff)
		}
	}
}

func TestBuildDeterminismAndGPUPacking(t *testing.T) {
	mesh := makeUVSphereMesh(20, 24, 3.0)
	r1, err := Build(mesh, Options{ConeWeight: 0.25})
	if err != nil {
		t.Fatalf("Build 1 failed: %v", err)
	}
	p1 := PackGPUBuffers(mesh, r1.Meshlets)

	for run := 0; run < 8; run++ {
		r2, err := Build(mesh, Options{ConeWeight: 0.25})
		if err != nil {
			t.Fatalf("Build run %d failed: %v", run, err)
		}
		p2 := PackGPUBuffers(mesh, r2.Meshlets)
		if !bytes.Equal(p1.VertexPool, p2.VertexPool) {
			t.Fatalf("run %d VertexPool diverged", run)
		}
		if !bytes.Equal(p1.IndexPool, p2.IndexPool) {
			t.Fatalf("run %d IndexPool diverged", run)
		}
		if !bytes.Equal(p1.MeshletDescs, p2.MeshletDescs) {
			t.Fatalf("run %d MeshletDescs diverged", run)
		}
	}

	if len(p1.MeshletDescs) != len(r1.Meshlets)*GPUMeshletStrideBytes {
		t.Fatalf("unexpected MeshletDescs size: %d", len(p1.MeshletDescs))
	}
	if len(p1.VertexPool) != mesh.VertexCount()*GPUVertexStrideBytes {
		t.Fatalf("unexpected VertexPool size: %d", len(p1.VertexPool))
	}
	// Verify packed counts in first MeshletDesc match Go struct.
	counts := binary.LittleEndian.Uint32(p1.MeshletDescs[28:32])
	vCount := counts >> 16
	tCount := counts & 0xffff
	if vCount != r1.Meshlets[0].VertexCount || tCount != r1.Meshlets[0].TriangleCount {
		t.Fatalf("packed counts mismatch: (%d,%d) vs (%d,%d)", vCount, tCount, r1.Meshlets[0].VertexCount, r1.Meshlets[0].TriangleCount)
	}
}

func TestBuildDAGHierarchyAndCutSelection(t *testing.T) {
	mesh := makeGridMesh(24, 24)
	dag1, err := BuildDAG(mesh, DAGOptions{GroupSize: 4, SimplifyRatio: 0.5})
	if err != nil {
		t.Fatalf("BuildDAG failed: %v", err)
	}
	if err := ValidateDAG(dag1); err != nil {
		t.Fatalf("ValidateDAG failed: %v", err)
	}
	if dag1.LevelCount < 2 {
		t.Fatalf("expected >= 2 DAG levels, got %d", dag1.LevelCount)
	}
	if len(dag1.Groups) == 0 {
		t.Fatal("expected non-empty DAG groups")
	}

	// Verify cut at error=0 selects level-0 leaves, and cut at huge error selects root(s).
	cutFine := SelectDAGCut(dag1, 0.0)
	if len(cutFine) == 0 {
		t.Fatal("expected non-empty fine DAG cut")
	}
	for _, cid := range cutFine {
		if dag1.Nodes[cid].Level != 0 {
			t.Fatalf("error=0 cut included non-leaf node %d level %d", cid, dag1.Nodes[cid].Level)
		}
	}

	cutCoarse := SelectDAGCut(dag1, 1e6)
	if len(cutCoarse) == 0 || len(cutCoarse) > len(cutFine) {
		t.Fatalf("coarse cut size %d invalid relative to fine cut %d", len(cutCoarse), len(cutFine))
	}

	// Verify intermediate cuts contain no ancestor/descendant overlap.
	for _, threshold := range []float32{0.001, 0.01, 0.05, 0.25, 1.0} {
		cut := SelectDAGCut(dag1, threshold)
		if len(cut) == 0 {
			t.Fatalf("empty cut at threshold %v", threshold)
		}
		inCut := make(map[uint32]bool, len(cut))
		for _, id := range cut {
			inCut[id] = true
		}
		for _, id := range cut {
			for _, pid := range dag1.Nodes[id].ParentIDs {
				if inCut[pid] {
					t.Fatalf("threshold %v cut contains both node %d and parent %d", threshold, id, pid)
				}
			}
		}
	}

	// Determinism check across repeated BuildDAG runs.
	dag2, err := BuildDAG(mesh, DAGOptions{GroupSize: 4, SimplifyRatio: 0.5})
	if err != nil {
		t.Fatalf("BuildDAG 2 failed: %v", err)
	}
	if len(dag1.Nodes) != len(dag2.Nodes) || len(dag1.Groups) != len(dag2.Groups) {
		t.Fatalf("DAG determinism mismatch: nodes %d/%d groups %d/%d", len(dag1.Nodes), len(dag2.Nodes), len(dag1.Groups), len(dag2.Groups))
	}
	for i := range dag1.Nodes {
		a, b := dag1.Nodes[i], dag2.Nodes[i]
		if a.Level != b.Level || a.LODError != b.LODError || a.ParentError != b.ParentError ||
			a.Meshlet.TriangleCount != b.Meshlet.TriangleCount || a.Meshlet.VertexCount != b.Meshlet.VertexCount {
			t.Fatalf("DAG node %d differed between runs", i)
		}
	}
}

func TestBuildInvalidInputs(t *testing.T) {
	if _, err := Build(Mesh{Positions: []float32{1, 2}}, Options{}); err == nil {
		t.Fatal("expected error for non-multiple-of-3 positions")
	}
	if _, err := Build(Mesh{Positions: []float32{0, 0, 0, 1, 0, 0, 0, 1, 0}, Indices: []uint32{0, 1}}, Options{}); err == nil {
		t.Fatal("expected error for non-multiple-of-3 indices")
	}
	if _, err := Build(Mesh{Positions: []float32{0, 0, 0, 1, 0, 0, 0, 1, 0}, Indices: []uint32{0, 1, 5}}, Options{}); err == nil {
		t.Fatal("expected error for out-of-range index")
	}
}

func TestPartitionFrontierDeterministicKeepsEveryCluster(t *testing.T) {
	nodes := make([]ClusterNode, 5)
	var frontier []uint32
	for i := range nodes {
		nodes[i].Meshlet.Bounds.Center = [3]float32{float32(i * 10), 0, 0}
		frontier = append(frontier, uint32(i))
	}
	groups := partitionFrontierDeterministic(nodes, frontier, 4)
	if len(groups) != 2 || len(groups[0]) != 3 || len(groups[1]) != 2 {
		t.Fatalf("group sizes = %v, want [3 2]", groups)
	}
	seen := map[uint32]int{}
	for _, g := range groups {
		for _, id := range g {
			seen[id]++
		}
	}
	for i := 0; i < 5; i++ {
		if seen[uint32(i)] != 1 {
			t.Fatalf("cluster %d appears %d times, want exactly once (groups %v)", i, seen[uint32(i)], groups)
		}
	}
}

func TestPackHalf2x16RoundsUpToTwo(t *testing.T) {
	mesh := Mesh{
		Positions: []float32{0, 0, 0},
		Normals:   []float32{0, 0, 1},
		UVs:       []float32{1.9999, 0},
		Indices:   []uint32{0, 0, 0},
	}
	packed := PackGPUBuffers(mesh, nil)
	if len(packed.VertexPool) < 20 {
		t.Fatalf("vertex pool too small: %d bytes", len(packed.VertexPool))
	}
	word := binary.LittleEndian.Uint32(packed.VertexPool[16:20])
	if got := uint16(word); got != 0x4000 {
		t.Fatalf("packed u half = %#04x, want 0x4000 (2.0)", got)
	}
}
