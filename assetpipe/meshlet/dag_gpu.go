package meshlet

import (
	"encoding/binary"
	"fmt"
	"io"
	"math"
)

// PackDAG packs every level in node order. Culling the error intervals on
// the GPU selects a cut without rebuilding the index pool as the camera moves.
func PackDAG(dag DAGResult) (PackedGPUBuffers, error) {
	var empty PackedGPUBuffers
	if err := ValidateDAG(dag); err != nil {
		return empty, err
	}
	mesh := Mesh{Positions: dag.Positions, Normals: dag.Normals, UVs: dag.UVs, Tangents: dag.Tangents}
	n := mesh.VertexCount()
	if n == 0 || len(dag.Positions)%3 != 0 || len(dag.Nodes) == 0 || len(dag.Normals) != n*3 {
		return empty, fmt.Errorf("meshlet: DAG requires complete positions, normals and clusters")
	}
	if uint64(n) > math.MaxUint32 || n > math.MaxInt/GPUVertexStrideBytes || uint64(len(dag.Nodes)) > math.MaxUint32 || len(dag.Nodes) > math.MaxInt/GPUMeshletStrideBytes {
		return empty, fmt.Errorf("meshlet: DAG exceeds addressable storage")
	}
	for _, values := range [][]float32{dag.Positions, dag.Normals, dag.UVs, dag.Tangents} {
		for _, v := range values {
			if !(v >= -math.MaxFloat32 && v <= math.MaxFloat32) {
				return empty, fmt.Errorf("meshlet: non-finite DAG attribute")
			}
		}
	}
	var indices uint64
	meshlets := make([]Meshlet, len(dag.Nodes))
	for i := range dag.Nodes {
		node := &dag.Nodes[i]
		m := node.Meshlet
		if m.VertexCount == 0 || m.TriangleCount == 0 || len(m.Vertices) != int(m.VertexCount) || len(m.Indices) != int(m.TriangleCount)*3 {
			return empty, fmt.Errorf("meshlet: node %d count mismatch", i)
		}
		for _, v := range m.Vertices {
			if uint64(v) >= uint64(n) {
				return empty, fmt.Errorf("meshlet: node %d references missing vertex %d", i, v)
			}
		}
		for _, j := range m.Indices {
			if int(j) >= len(m.Vertices) {
				return empty, fmt.Errorf("meshlet: node %d has invalid local index %d", i, j)
			}
		}
		indices += uint64(len(m.Indices))
		if indices > math.MaxUint32 || indices > math.MaxInt/4 {
			return empty, fmt.Errorf("meshlet: DAG index pool too large")
		}
		for _, v := range m.Bounds.Center {
			if !(v >= -math.MaxFloat32 && v <= math.MaxFloat32) {
				return empty, fmt.Errorf("meshlet: invalid node %d center", i)
			}
		}
		if !(m.Bounds.Radius >= 0 && m.Bounds.Radius <= math.MaxFloat32) {
			return empty, fmt.Errorf("meshlet: invalid node %d radius", i)
		}
		m.LODError, m.ParentError, m.Level = node.LODError, node.ParentError, node.Level
		meshlets[i] = m
	}
	return PackGPUBuffers(mesh, meshlets), nil
}

// WriteDAG writes a GSD1 asset for Scene3D. The 16-byte header holds the
// magic and three little-endian uint32 counts. Vertices, expanded indices
// and meshlet descriptors follow in the same order as PackedGPUBuffers.
// The renderer can use byte views into the response for all three uploads.
func WriteDAG(w io.Writer, dag DAGResult) error {
	p, err := PackDAG(dag)
	if err != nil {
		return err
	}
	var h [16]byte
	copy(h[:], "GSD1")
	binary.LittleEndian.PutUint32(h[4:], p.VertexCount)
	binary.LittleEndian.PutUint32(h[8:], p.IndexCount)
	binary.LittleEndian.PutUint32(h[12:], p.MeshletCount)
	for _, block := range [][]byte{h[:], p.VertexPool, p.IndexPool, p.MeshletDescs} {
		n, err := w.Write(block)
		if err != nil {
			return err
		}
		if n != len(block) {
			return io.ErrShortWrite
		}
	}
	return nil
}
