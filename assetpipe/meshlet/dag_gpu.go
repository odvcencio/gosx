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

const (
	// GPUDAGFormatVersion is the version of the GSD2 paged DAG record format.
	GPUDAGFormatVersion uint32 = 2
	// GPUDAGPageStrideBytes is the byte size of one packed GPUDAGPage record (32 bytes).
	GPUDAGPageStrideBytes = 32
	// GPUDAGNodeStrideBytes is the byte size of one packed GPUDAGNode record (64 bytes, 4 x vec4).
	GPUDAGNodeStrideBytes = 64
	// GPUDAGHeaderBytes is the byte size of the GSD2 file header.
	GPUDAGHeaderBytes = 32
	// GPUDAGDefaultNodesPerPage is the default page capacity when NodesPerPage <= 0.
	GPUDAGDefaultNodesPerPage = 64
	// GPUDAGInvalidIndex marks an absent fallback page or fallback node.
	GPUDAGInvalidIndex uint32 = math.MaxUint32

	// GPUDAGFlagResident marks a page or node as resident in GPU memory.
	GPUDAGFlagResident uint32 = 1 << 0
	// GPUDAGFlagRoot marks a root page or root node (no coarser parent).
	GPUDAGFlagRoot uint32 = 1 << 1
	// GPUDAGFlagLeaf marks a leaf node (no finer children).
	GPUDAGFlagLeaf uint32 = 1 << 2

	// GPUDAGHeaderFlagHasResidency indicates the GSD2 stream carries an explicit residency mask.
	GPUDAGHeaderFlagHasResidency uint32 = 1 << 0
)

// GPUDAGPackOptions configures versioned paged DAG packing and streaming residency metadata.
type GPUDAGPackOptions struct {
	NodesPerPage    int             // maximum nodes per contiguous level page (default 64)
	ResidentNodeIDs map[uint32]bool // optional residency mask; nil marks every node resident
}

// PackedGPUDAG holds deterministic little-endian GPU DAG page/node records matching
// client/runtime/scene3d/gpu-scene-wgpu.ts.
type PackedGPUDAG struct {
	Version      uint32
	Pages        []byte // GPUDAGPageStrideBytes (32B) per page
	Nodes        []byte // GPUDAGNodeStrideBytes (64B) per node in node ID order
	ChildIDs     []byte // uint32 LE child node IDs indexed by [firstChild, firstChild+childCount)
	PageCount    uint32
	NodeCount    uint32
	ChildIDCount uint32
	Flags        uint32
}

func isFiniteFloat32(v float32) bool {
	return v >= -math.MaxFloat32 && v <= math.MaxFloat32
}

func pickLowestID(ids []uint32) uint32 {
	best := GPUDAGInvalidIndex
	for _, id := range ids {
		if id < best {
			best = id
		}
	}
	return best
}

// PackDAGPages encodes a validated DAGResult into deterministic versioned page and
// node records with bounds, monotonic parent/child error metrics, child ranges, and
// streaming residency fallback links.
func PackDAGPages(dag DAGResult, opts GPUDAGPackOptions) (PackedGPUDAG, error) {
	var empty PackedGPUDAG
	if err := ValidateDAG(dag); err != nil {
		return empty, err
	}
	nodeCount := len(dag.Nodes)
	if nodeCount == 0 {
		return empty, fmt.Errorf("meshlet: DAG has no nodes")
	}
	if uint64(nodeCount) > math.MaxUint32 || nodeCount > math.MaxInt/GPUDAGNodeStrideBytes {
		return empty, fmt.Errorf("meshlet: DAG node table exceeds addressable storage")
	}
	perPage := opts.NodesPerPage
	if perPage <= 0 {
		perPage = GPUDAGDefaultNodesPerPage
	}

	var totalChildren uint64
	for i := range dag.Nodes {
		n := &dag.Nodes[i]
		if n.Level > math.MaxUint16 {
			return empty, fmt.Errorf("meshlet: node %d level %d exceeds uint16", i, n.Level)
		}
		for _, v := range n.Meshlet.Bounds.Center {
			if !isFiniteFloat32(v) {
				return empty, fmt.Errorf("meshlet: invalid node %d center", i)
			}
		}
		if !(n.Meshlet.Bounds.Radius >= 0 && n.Meshlet.Bounds.Radius <= math.MaxFloat32) {
			return empty, fmt.Errorf("meshlet: invalid node %d radius", i)
		}
		if n.ParentBounds.Radius > 0 {
			for _, v := range n.ParentBounds.Center {
				if !isFiniteFloat32(v) {
					return empty, fmt.Errorf("meshlet: invalid node %d parent center", i)
				}
			}
			if !isFiniteFloat32(n.ParentBounds.Radius) {
				return empty, fmt.Errorf("meshlet: invalid node %d parent radius", i)
			}
		} else if n.ParentBounds.Radius < 0 || !isFiniteFloat32(n.ParentBounds.Radius) {
			return empty, fmt.Errorf("meshlet: invalid node %d parent radius", i)
		}
		for _, cid := range n.ChildIDs {
			if uint64(cid) >= uint64(nodeCount) {
				return empty, fmt.Errorf("meshlet: node %d references missing child %d", i, cid)
			}
			if dag.Nodes[cid].Level >= n.Level {
				return empty, fmt.Errorf("meshlet: node %d (L%d) child %d (L%d) level inversion", i, n.Level, cid, dag.Nodes[cid].Level)
			}
		}
		totalChildren += uint64(len(n.ChildIDs))
		if totalChildren > math.MaxUint32 || totalChildren > math.MaxInt/4 {
			return empty, fmt.Errorf("meshlet: DAG child index pool too large")
		}
	}

	// Build deterministic contiguous pages grouped by level.
	type pageSpan struct {
		first uint32
		count uint32
		level uint32
	}
	var spans []pageSpan
	nodePage := make([]uint32, nodeCount)
	for i := 0; i < nodeCount; {
		lv := dag.Nodes[i].Level
		end := i + 1
		for end < nodeCount && end-i < perPage && dag.Nodes[end].Level == lv {
			end++
		}
		pid := uint32(len(spans))
		spans = append(spans, pageSpan{first: uint32(i), count: uint32(end - i), level: lv})
		for j := i; j < end; j++ {
			nodePage[j] = pid
		}
		i = end
	}

	var headerFlags uint32
	if opts.ResidentNodeIDs != nil {
		headerFlags |= GPUDAGHeaderFlagHasResidency
	}
	isResident := func(id uint32) bool {
		if opts.ResidentNodeIDs == nil {
			return true
		}
		return opts.ResidentNodeIDs[id]
	}

	nodesBuf := make([]byte, nodeCount*GPUDAGNodeStrideBytes)
	childBuf := make([]byte, totalChildren*4)
	fallbackNodes := make([]uint32, nodeCount)
	sortedChildren := make([]uint32, 0)
	childWrite := uint32(0)

	for i := range dag.Nodes {
		n := &dag.Nodes[i]
		pb := n.ParentBounds
		if pb.Radius <= 0 {
			pb = n.Meshlet.Bounds
		}

		// Copy and sort children deterministically without mutating dag.
		sortedChildren = sortedChildren[:0]
		sortedChildren = append(sortedChildren, n.ChildIDs...)
		for a := 1; a < len(sortedChildren); a++ {
			key := sortedChildren[a]
			b := a - 1
			for b >= 0 && sortedChildren[b] > key {
				sortedChildren[b+1] = sortedChildren[b]
				b--
			}
			sortedChildren[b+1] = key
		}
		firstChild := childWrite
		childCount := uint32(len(sortedChildren))
		for _, cid := range sortedChildren {
			binary.LittleEndian.PutUint32(childBuf[childWrite*4:], cid)
			childWrite++
		}

		fb := pickLowestID(n.ParentIDs)
		fallbackNodes[i] = fb

		var nFlags uint32
		if isResident(n.ID) {
			nFlags |= GPUDAGFlagResident
		}
		if len(n.ParentIDs) == 0 {
			nFlags |= GPUDAGFlagRoot
		}
		if len(n.ChildIDs) == 0 {
			nFlags |= GPUDAGFlagLeaf
		}
		levelAndFlags := (n.Level & 0xffff) | (nFlags << 16)

		off := i * GPUDAGNodeStrideBytes
		binary.LittleEndian.PutUint32(nodesBuf[off+0:], math.Float32bits(n.Meshlet.Bounds.Center[0]))
		binary.LittleEndian.PutUint32(nodesBuf[off+4:], math.Float32bits(n.Meshlet.Bounds.Center[1]))
		binary.LittleEndian.PutUint32(nodesBuf[off+8:], math.Float32bits(n.Meshlet.Bounds.Center[2]))
		binary.LittleEndian.PutUint32(nodesBuf[off+12:], math.Float32bits(n.Meshlet.Bounds.Radius))
		binary.LittleEndian.PutUint32(nodesBuf[off+16:], math.Float32bits(pb.Center[0]))
		binary.LittleEndian.PutUint32(nodesBuf[off+20:], math.Float32bits(pb.Center[1]))
		binary.LittleEndian.PutUint32(nodesBuf[off+24:], math.Float32bits(pb.Center[2]))
		binary.LittleEndian.PutUint32(nodesBuf[off+28:], math.Float32bits(pb.Radius))
		binary.LittleEndian.PutUint32(nodesBuf[off+32:], math.Float32bits(n.LODError))
		binary.LittleEndian.PutUint32(nodesBuf[off+36:], math.Float32bits(n.ParentError))
		binary.LittleEndian.PutUint32(nodesBuf[off+40:], firstChild)
		binary.LittleEndian.PutUint32(nodesBuf[off+44:], childCount)
		binary.LittleEndian.PutUint32(nodesBuf[off+48:], nodePage[i])
		binary.LittleEndian.PutUint32(nodesBuf[off+52:], fb)
		binary.LittleEndian.PutUint32(nodesBuf[off+56:], n.ID)
		binary.LittleEndian.PutUint32(nodesBuf[off+60:], levelAndFlags)
	}

	pagesBuf := make([]byte, len(spans)*GPUDAGPageStrideBytes)
	for pi, sp := range spans {
		allResident := true
		allRoot := true
		fbPage := GPUDAGInvalidIndex
		minLOD := float32(math.MaxFloat32)
		maxParent := float32(0)
		for j := sp.first; j < sp.first+sp.count; j++ {
			n := &dag.Nodes[j]
			if !isResident(n.ID) {
				allResident = false
			}
			if len(n.ParentIDs) != 0 {
				allRoot = false
			}
			if fb := fallbackNodes[j]; fb != GPUDAGInvalidIndex {
				p := nodePage[fb]
				if p < fbPage {
					fbPage = p
				}
			}
			if n.LODError < minLOD {
				minLOD = n.LODError
			}
			if n.ParentError > maxParent {
				maxParent = n.ParentError
			}
		}
		var pFlags uint32
		if allResident {
			pFlags |= GPUDAGFlagResident
		}
		if allRoot {
			pFlags |= GPUDAGFlagRoot
		}
		off := pi * GPUDAGPageStrideBytes
		binary.LittleEndian.PutUint32(pagesBuf[off+0:], sp.first)
		binary.LittleEndian.PutUint32(pagesBuf[off+4:], sp.count)
		binary.LittleEndian.PutUint32(pagesBuf[off+8:], sp.level)
		binary.LittleEndian.PutUint32(pagesBuf[off+12:], fbPage)
		binary.LittleEndian.PutUint32(pagesBuf[off+16:], pFlags)
		binary.LittleEndian.PutUint32(pagesBuf[off+20:], sp.first*GPUDAGNodeStrideBytes)
		binary.LittleEndian.PutUint32(pagesBuf[off+24:], math.Float32bits(minLOD))
		binary.LittleEndian.PutUint32(pagesBuf[off+28:], math.Float32bits(maxParent))
	}

	return PackedGPUDAG{
		Version:      GPUDAGFormatVersion,
		Pages:        pagesBuf,
		Nodes:        nodesBuf,
		ChildIDs:     childBuf,
		PageCount:    uint32(len(spans)),
		NodeCount:    uint32(nodeCount),
		ChildIDCount: childWrite,
		Flags:        headerFlags,
	}, nil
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

// WriteDAGV2 writes a versioned GSD2 asset containing the GSD1 geometry pools
// followed by deterministic GPU DAG page records, node records, and flat child IDs.
func WriteDAGV2(w io.Writer, dag DAGResult, opts GPUDAGPackOptions) error {
	p, err := PackDAG(dag)
	if err != nil {
		return err
	}
	g, err := PackDAGPages(dag, opts)
	if err != nil {
		return err
	}
	var h [GPUDAGHeaderBytes]byte
	copy(h[:], "GSD2")
	binary.LittleEndian.PutUint32(h[4:], g.Version)
	binary.LittleEndian.PutUint32(h[8:], p.VertexCount)
	binary.LittleEndian.PutUint32(h[12:], p.IndexCount)
	binary.LittleEndian.PutUint32(h[16:], p.MeshletCount)
	binary.LittleEndian.PutUint32(h[20:], g.PageCount)
	binary.LittleEndian.PutUint32(h[24:], g.ChildIDCount)
	binary.LittleEndian.PutUint32(h[28:], g.Flags)
	for _, block := range [][]byte{h[:], p.VertexPool, p.IndexPool, p.MeshletDescs, g.Pages, g.Nodes, g.ChildIDs} {
		if len(block) == 0 {
			continue
		}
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
