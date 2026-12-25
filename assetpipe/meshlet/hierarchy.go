package meshlet

import (
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"math"
	"slices"
)

const (
	// HierarchyHeaderBytes is the size of the GSD3 file header.
	HierarchyHeaderBytes = 48
	// HierarchyNodeStrideBytes is the size of one packed HierarchyNode.
	HierarchyNodeStrideBytes = 32
	// HierarchyWidth is the largest number of nodes below one node.
	HierarchyWidth = 8
	// HierarchyPageVertices and HierarchyPageIndices are what one page of
	// geometry has room for: about 40 clusters.
	HierarchyPageVertices = 2048
	HierarchyPageIndices  = 11264

	hierarchyVersion uint32 = 3
	// What a file needs from its reader beyond the version. A page refuses a file
	// that needs something it doesn't know. Whatever would show the wrong picture
	// on an older page must have a number here.
	hierarchyNeedsFlatNormals uint32 = 1 << 0 // flatNormal
	hierarchyNeedsFirstPages  uint32 = 1 << 1 // the coarsest clusters are in several pages

	hierarchyLeaf      uint32 = 1 << 31
	hierarchyNotLoaded uint32 = 1 << 31
	hierarchyPageBytes        = 16
)

// HierarchyNode bounds a part of a mesh at some of its levels of detail. A
// renderer that finds MaxParentError small enough on screen, measured from
// Bounds, can skip everything below: the parents of those clusters will do.
type HierarchyNode struct {
	Bounds         Bounds
	MaxParentError float32
	// First and Count are clusters in a leaf and nodes elsewhere.
	First, Count uint32
	Leaf         bool
	// Page holds the clusters of a leaf.
	Page uint32
}

// HierarchyPage is a run of clusters whose geometry loads together. The clusters
// that stand for a part of the mesh come in the same page as that part or an
// earlier one, so the pages that have arrived always show the whole mesh.
type HierarchyPage struct {
	First, Count uint32
	// Vertices are the vertices that the page's clusters use, by their number in
	// the mesh.
	Vertices []uint32
	// Indices are three numbers in Vertices for each triangle.
	Indices []uint16
}

// PackedHierarchy is a cluster DAG in the order a GPU walks it. Clusters that
// share a parent group are next to each other, in one leaf.
type PackedHierarchy struct {
	PackedGPUBuffers
	// LODBounds is a vec4 for each cluster: the bounds its own error is
	// measured from.
	LODBounds []byte
	// Nodes holds the tree. Node 0 is the root.
	Nodes []HierarchyNode
	// Depth is the number of steps from the root to the deepest leaf.
	Depth int
	// Order gives the DAG node ID of each cluster.
	Order []uint32
	// Sources gives the leaf that each cluster was simplified from, or 0 for a
	// cluster of the mesh itself.
	Sources []uint32
	Pages   []HierarchyPage
	Bounds  Bounds

	needs uint32
}

// PackHierarchy orders a DAG's clusters and builds the tree over them.
func PackHierarchy(dag DAGResult) (PackedHierarchy, error) {
	if len(dag.Nodes) == 0 {
		return PackedHierarchy{}, fmt.Errorf("meshlet: DAG has no clusters")
	}
	var out PackedHierarchy
	byLevel := make([][]hierarchyTree, dag.LevelCount+1)
	addLeaf := func(level int, clusters []uint32, bounds Bounds, err float32) {
		byLevel[level] = append(byLevel[level], hierarchyTree{node: HierarchyNode{
			Bounds: bounds, MaxParentError: err,
			First: uint32(len(out.Order)), Count: uint32(len(clusters)), Leaf: true,
		}})
		out.Order = append(out.Order, clusters...)
	}
	// The coarsest clusters have no parent to replace them.
	for _, roots := range rootLeaves(dag) {
		bounds := make([]Bounds, len(roots))
		for i, id := range roots {
			bounds[i] = dag.Nodes[id].LODBounds
		}
		addLeaf(dag.LevelCount, roots, enclose(bounds), math.MaxFloat32)
	}
	for _, g := range loadOrder(dag.Groups) {
		addLeaf(int(g.Level), g.ChildClusterIDs, g.Bounds, g.Error)
	}
	if len(out.Order) != len(dag.Nodes) {
		return PackedHierarchy{}, fmt.Errorf("meshlet: groups hold %d of %d clusters", len(out.Order), len(dag.Nodes))
	}

	ordered := dag
	ordered.Nodes = make([]ClusterNode, len(dag.Nodes))
	place := make([]uint32, len(dag.Nodes))
	for at, id := range out.Order {
		place[id] = uint32(at)
	}
	moved := func(ids []uint32) []uint32 {
		to := make([]uint32, len(ids))
		for i, id := range ids {
			to[i] = place[id]
		}
		return to
	}
	for at, id := range out.Order {
		n := dag.Nodes[id]
		n.ID, n.Meshlet.ID = uint32(at), uint32(at)
		n.ChildIDs, n.ParentIDs = moved(n.ChildIDs), moved(n.ParentIDs)
		ordered.Nodes[at] = n
	}
	ordered.Groups = nil
	var err error
	if out.PackedGPUBuffers, err = PackDAG(ordered); err != nil {
		return PackedHierarchy{}, err
	}
	packVertices(out.VertexPool, dag)
	out.LODBounds = make([]byte, len(ordered.Nodes)*16)
	for i, n := range ordered.Nodes {
		putSphere(out.LODBounds[i*16:], n.LODBounds)
	}
	// The leaves of byLevel are still in cluster order. Joining moves them.
	pageOf, err := out.cutPages(byLevel)
	if err != nil {
		return PackedHierarchy{}, err
	}
	if out.hasFlatNormals() {
		out.needs |= hierarchyNeedsFlatNormals
	}

	// A tree for each level, then one over their tops, so that a view which
	// needs coarse levels never enters the fine ones.
	var tops []hierarchyTree
	for _, leaves := range byLevel {
		if len(leaves) > 0 {
			tops = append(tops, joinTrees(leaves))
		}
	}
	root := joinTrees(tops)
	if root.node.Leaf {
		root = parentTree([]hierarchyTree{root})
	}
	out.Bounds = root.node.Bounds
	// Breadth first, so that the nodes below one node are next to each other.
	out.Nodes = []HierarchyNode{root.node}
	level := []hierarchyTree{root}
	at := 0
	for len(level) > 0 {
		out.Depth++
		var next []hierarchyTree
		for _, t := range level {
			if !t.node.Leaf {
				out.Nodes[at].First = uint32(len(out.Nodes))
				for _, c := range t.children {
					out.Nodes = append(out.Nodes, c.node)
				}
				next = append(next, t.children...)
			}
			at++
		}
		level = next
	}
	leafOf := make([]uint32, len(out.Order))
	for i := range out.Nodes {
		if n := &out.Nodes[i]; n.Leaf {
			n.Page = pageOf[n.First]
			if n.Page > 0 && n.MaxParentError >= math.MaxFloat32 {
				out.needs |= hierarchyNeedsFirstPages
			}
			for c := n.First; c < n.First+n.Count; c++ {
				leafOf[c] = uint32(i)
			}
		}
	}
	out.Sources = make([]uint32, len(out.Order))
	for i, n := range ordered.Nodes {
		if len(n.ChildIDs) > 0 {
			out.Sources[i] = leafOf[n.ChildIDs[0]]
		}
	}
	return out, nil
}

// flatNormal stands for a normal of zero: the shader takes the triangle's own.
// No direction packs to it.
const flatNormal uint32 = 0x80008000

func packNormal(x, y, z float32) uint32 {
	if x == 0 && y == 0 && z == 0 {
		return flatNormal
	}
	return packOctNormalU32(x, y, z)
}

// packVertices writes what a material's maps need over two words that no shader
// reads, the color and the material: the UVs as full floats, because half floats
// miss texels of a map with more than 2048 across. A mesh without tangents gets
// zeros for them, and the shader takes them from its triangles.
func packVertices(vertices []byte, dag DAGResult) {
	n := len(vertices) / GPUVertexStrideBytes
	put := binary.LittleEndian.PutUint32
	for v := range n {
		words := vertices[v*GPUVertexStrideBytes:][:GPUVertexStrideBytes]
		if len(dag.Normals) >= n*3 {
			put(words[12:], packNormal(dag.Normals[v*3], dag.Normals[v*3+1], dag.Normals[v*3+2]))
		}
		if len(dag.Tangents) < n*4 {
			put(words[20:], 0)
		}
		var uv [2]float32
		if len(dag.UVs) >= n*2 {
			uv = [2]float32(dag.UVs[v*2:])
		}
		put(words[24:], math.Float32bits(uv[0]))
		put(words[28:], math.Float32bits(uv[1]))
	}
}

// hasFlatNormals reports whether a vertex that a page uses has a normal of zero.
func (p *PackedHierarchy) hasFlatNormals() bool {
	return slices.ContainsFunc(p.Pages, func(page HierarchyPage) bool {
		return slices.ContainsFunc(page.Vertices, func(v uint32) bool {
			return binary.LittleEndian.Uint32(p.VertexPool[v*GPUVertexStrideBytes+12:]) == flatNormal
		})
	})
}

// rootLeaves groups the coarsest clusters. They are one leaf if a page has room
// for them all. A mesh of many separate pieces has more, and then neighbours
// share a leaf.
func rootLeaves(dag DAGResult) [][]uint32 {
	vertices, indices := map[uint32]bool{}, 0
	trees := make([]hierarchyTree, len(dag.RootIDs))
	for i, id := range dag.RootIDs {
		m := &dag.Nodes[id].Meshlet
		for _, v := range m.Vertices {
			vertices[v] = true
		}
		indices += 3 * int(m.TriangleCount)
		trees[i].node = HierarchyNode{Bounds: dag.Nodes[id].LODBounds, First: id}
	}
	if len(vertices) <= HierarchyPageVertices && indices <= HierarchyPageIndices {
		return [][]uint32{dag.RootIDs}
	}
	spatialOrder(trees)
	var out [][]uint32
	for group := range slices.Chunk(trees, 16) {
		ids := make([]uint32, len(group))
		for i, t := range group {
			ids[i] = t.node.First
		}
		out = append(out, ids)
	}
	return out
}

// loadOrder puts coarse groups first, and neighbours next to each other.
func loadOrder(groups []ClusterGroup) []ClusterGroup {
	levels := map[uint32][]hierarchyTree{}
	for i, g := range groups {
		levels[g.Level] = append(levels[g.Level], hierarchyTree{node: HierarchyNode{Bounds: g.Bounds, First: uint32(i)}})
	}
	out := make([]ClusterGroup, 0, len(groups))
	for _, level := range slices.Backward(slices.Sorted(maps.Keys(levels))) {
		spatialOrder(levels[level])
		for _, t := range levels[level] {
			out = append(out, groups[t.node.First])
		}
	}
	return out
}

// cutPages fills pages with whole leaves, in cluster order, and returns the page
// of each cluster.
func (p *PackedHierarchy) cutPages(byLevel [][]hierarchyTree) ([]uint32, error) {
	var leaves []HierarchyNode
	for _, level := range byLevel {
		for _, t := range level {
			leaves = append(leaves, t.node)
		}
	}
	slices.SortFunc(leaves, func(a, b HierarchyNode) int { return int(a.First) - int(b.First) })
	pageOf := make([]uint32, len(p.Order))
	var page HierarchyPage
	at := map[uint32]uint16{}
	for _, leaf := range leaves {
		indices := p.clusterIndices(leaf.First, leaf.Count)
		fresh := map[uint32]bool{}
		for _, v := range indices {
			if _, ok := at[v]; !ok {
				fresh[v] = true
			}
		}
		if page.Count > 0 && (len(page.Vertices)+len(fresh) > HierarchyPageVertices || len(page.Indices)+len(indices) > HierarchyPageIndices) {
			p.Pages = append(p.Pages, page)
			page = HierarchyPage{First: leaf.First}
			clear(at)
		}
		for _, v := range indices {
			local, ok := at[v]
			if !ok {
				if len(page.Vertices) > math.MaxUint16 {
					return nil, fmt.Errorf("meshlet: a group of %d clusters has too many vertices for a page; the mesh may have too many places where three or more materials or texture seams meet", leaf.Count)
				}
				local = uint16(len(page.Vertices))
				at[v] = local
				page.Vertices = append(page.Vertices, v)
			}
			page.Indices = append(page.Indices, local)
		}
		page.Count += leaf.Count
		for c := leaf.First; c < leaf.First+leaf.Count; c++ {
			pageOf[c] = uint32(len(p.Pages))
		}
	}
	p.Pages = append(p.Pages, page)
	return pageOf, nil
}

// clusterIndices reads the triangles of clusters from the index pool.
func (p *PackedHierarchy) clusterIndices(first, count uint32) []uint32 {
	u := binary.LittleEndian.Uint32
	desc := func(c uint32) []byte { return p.MeshletDescs[c*GPUMeshletStrideBytes:] }
	last := desc(first + count - 1)
	start, end := u(desc(first)[24:]), u(last[24:])+3*uint32(binary.LittleEndian.Uint16(last[28:]))
	out := make([]uint32, end-start)
	for i := range out {
		out[i] = u(p.IndexPool[(int(start)+i)*4:])
	}
	return out
}

type hierarchyTree struct {
	node     HierarchyNode
	children []hierarchyTree
}

func parentTree(children []hierarchyTree) hierarchyTree {
	bounds := make([]Bounds, len(children))
	out := hierarchyTree{children: children}
	for i, c := range children {
		bounds[i] = c.node.Bounds
		out.node.MaxParentError = max(out.node.MaxParentError, c.node.MaxParentError)
	}
	out.node.Bounds = enclose(bounds)
	out.node.Count = uint32(len(children))
	return out
}

// joinTrees builds a tree over trees from the bottom up. Neighbours in space
// share a parent.
func joinTrees(trees []hierarchyTree) hierarchyTree {
	for len(trees) > 1 {
		spatialOrder(trees)
		next := make([]hierarchyTree, 0, (len(trees)+HierarchyWidth-1)/HierarchyWidth)
		for group := range slices.Chunk(trees, HierarchyWidth) {
			if len(group) == 1 {
				next = append(next, group[0])
				continue
			}
			next = append(next, parentTree(slices.Clone(group)))
		}
		trees = next
	}
	return trees[0]
}

func spatialOrder(trees []hierarchyTree) {
	lo := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	hi := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for _, t := range trees {
		for k, v := range t.node.Bounds.Center {
			lo[k], hi[k] = math.Min(lo[k], float64(v)), math.Max(hi[k], float64(v))
		}
	}
	code := func(t hierarchyTree) uint32 {
		var cell [3]uint32
		for k, v := range t.node.Bounds.Center {
			cell[k] = uint32(clamp01((float64(v)-lo[k])/math.Max(hi[k]-lo[k], 1e-12)) * 1023)
		}
		return morton3D(cell[0], cell[1], cell[2])
	}
	slices.SortStableFunc(trees, func(a, b hierarchyTree) int {
		ca, cb := code(a), code(b)
		switch {
		case ca < cb:
			return -1
		case ca > cb:
			return 1
		}
		return 0
	})
}

func putSphere(dst []byte, b Bounds) {
	for k, v := range b.Center {
		binary.LittleEndian.PutUint32(dst[k*4:], math.Float32bits(v))
	}
	binary.LittleEndian.PutUint32(dst[12:], math.Float32bits(b.Radius))
}

// WriteHierarchy writes a GSD3 asset for Scene3D: a 48-byte header, then the
// clusters, the bounds of each cluster's own error, the tree, the leaf that each
// cluster was simplified from, a list of pages, and the geometry of each page.
// The coarsest clusters come first, in one page or a few, so a reader can draw the
// whole mesh from the start of the file and sharpen it as the rest arrives.
//
// The header's tenth word says what the file needs from its reader. Its last two
// words are zero. A later version may put there, or after the last page, what an
// older page can do without: every page ignores both.
//
// The file says that nothing has loaded: the leaves are marked, and each cluster
// has no error of its own, so that it is drawn until its finer version is there.
func WriteHierarchy(w io.Writer, dag DAGResult) error {
	p, err := PackHierarchy(dag)
	if err != nil {
		return err
	}
	put := binary.LittleEndian.PutUint32
	roomVertices, roomIndices := HierarchyPageVertices, HierarchyPageIndices
	pages := make([]byte, len(p.Pages)*hierarchyPageBytes)
	for i, page := range p.Pages {
		roomVertices, roomIndices = max(roomVertices, len(page.Vertices)), max(roomIndices, len(page.Indices))
		for k, v := range []uint32{page.First, page.Count, uint32(len(page.Vertices)), uint32(len(page.Indices))} {
			put(pages[i*hierarchyPageBytes+k*4:], v)
		}
	}
	header := make([]byte, HierarchyHeaderBytes)
	copy(header, "GSD3")
	for i, v := range []uint32{hierarchyVersion, p.MeshletCount, p.IndexCount, uint32(len(p.Nodes)), uint32(p.Depth), uint32(len(p.Pages)), uint32(roomVertices), uint32(roomIndices), p.needs} {
		put(header[4+i*4:], v)
	}
	clusters := slices.Clone(p.MeshletDescs)
	for at := 0; at < len(clusters); at += GPUMeshletStrideBytes {
		put(clusters[at+32:], 0)
	}
	nodes := make([]byte, len(p.Nodes)*HierarchyNodeStrideBytes)
	for i, n := range p.Nodes {
		at := nodes[i*HierarchyNodeStrideBytes:]
		putSphere(at, n.Bounds)
		count, page := n.Count, uint32(0)
		if n.Leaf {
			count, page = count|hierarchyLeaf, n.Page|hierarchyNotLoaded
		}
		put(at[16:], math.Float32bits(n.MaxParentError))
		put(at[20:], n.First)
		put(at[24:], count)
		put(at[28:], page)
	}
	sources := make([]byte, len(p.Sources)*4)
	for i, leaf := range p.Sources {
		put(sources[i*4:], leaf)
	}
	write := func(block []byte) error {
		n, err := w.Write(block)
		if err == nil && n != len(block) {
			err = io.ErrShortWrite
		}
		return err
	}
	for _, block := range [][]byte{header, clusters, p.LODBounds, nodes, sources, pages} {
		if err := write(block); err != nil {
			return err
		}
	}
	for _, page := range p.Pages {
		if err := write(p.pageBytes(page)); err != nil {
			return err
		}
	}
	return nil
}

// pageBytes is a page as the file has it: its vertices, then its indices, filled
// up to a multiple of four bytes.
func (p *PackedHierarchy) pageBytes(page HierarchyPage) []byte {
	out := make([]byte, 0, len(page.Vertices)*GPUVertexStrideBytes+len(page.Indices)*2+2)
	for _, v := range page.Vertices {
		out = append(out, p.VertexPool[int(v)*GPUVertexStrideBytes:][:GPUVertexStrideBytes]...)
	}
	for _, v := range page.Indices {
		out = binary.LittleEndian.AppendUint16(out, v)
	}
	if len(page.Indices)%2 == 1 {
		out = append(out, 0, 0)
	}
	return out
}
