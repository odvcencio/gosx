package meshlet

import (
	"encoding/binary"
	"fmt"
	"io"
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

	hierarchyVersion uint32 = 1
	hierarchyLeaf    uint32 = 1 << 31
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
	Order  []uint32
	Bounds Bounds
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
	for _, g := range dag.Groups {
		addLeaf(int(g.Level), g.ChildClusterIDs, g.Bounds, g.Error)
	}
	// The coarsest clusters have no parent to replace them.
	roots := make([]Bounds, len(dag.RootIDs))
	for i, id := range dag.RootIDs {
		roots[i] = dag.Nodes[id].LODBounds
	}
	addLeaf(dag.LevelCount, dag.RootIDs, enclose(roots), math.MaxFloat32)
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
	out.LODBounds = make([]byte, len(ordered.Nodes)*16)
	for i, n := range ordered.Nodes {
		putSphere(out.LODBounds[i*16:], n.LODBounds)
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
	return out, nil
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
// vertices, indices and clusters of WriteDAG, the bounds of each cluster's own
// error, and the tree.
func WriteHierarchy(w io.Writer, dag DAGResult) error {
	p, err := PackHierarchy(dag)
	if err != nil {
		return err
	}
	header := make([]byte, HierarchyHeaderBytes)
	copy(header, "GSD3")
	for i, v := range []uint32{hierarchyVersion, p.VertexCount, p.IndexCount, p.MeshletCount, uint32(len(p.Nodes)), uint32(p.Depth), 0} {
		binary.LittleEndian.PutUint32(header[4+i*4:], v)
	}
	putSphere(header[32:], p.Bounds)
	nodes := make([]byte, len(p.Nodes)*HierarchyNodeStrideBytes)
	for i, n := range p.Nodes {
		at := nodes[i*HierarchyNodeStrideBytes:]
		putSphere(at, n.Bounds)
		count := n.Count
		if n.Leaf {
			count |= hierarchyLeaf
		}
		binary.LittleEndian.PutUint32(at[16:], math.Float32bits(n.MaxParentError))
		binary.LittleEndian.PutUint32(at[20:], n.First)
		binary.LittleEndian.PutUint32(at[24:], count)
	}
	for _, block := range [][]byte{header, p.VertexPool, p.IndexPool, p.MeshletDescs, p.LODBounds, nodes} {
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
