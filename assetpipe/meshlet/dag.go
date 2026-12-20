package meshlet

import (
	"container/heap"
	"fmt"
	"math"
	"runtime"
	"sort"
	"sync"
)

// DAGOptions controls hierarchical LOD cluster DAG construction.
type DAGOptions struct {
	MeshletOptions Options
	GroupSize      int     // child clusters merged per group (default 4, min 2)
	SimplifyRatio  float64 // target triangle retention per LOD step (default 0.5)
	MaxLevels      int     // maximum DAG hierarchy levels (default 12)
}

func (o DAGOptions) normalized() DAGOptions {
	out := o
	out.MeshletOptions = o.MeshletOptions.normalized()
	if out.GroupSize < 2 {
		out.GroupSize = 4
	}
	if out.SimplifyRatio <= 0.1 || out.SimplifyRatio >= 0.95 {
		out.SimplifyRatio = 0.5
	}
	if out.MaxLevels <= 0 {
		out.MaxLevels = 12
	}
	return out
}

// ClusterNode is one cluster in the LOD DAG.
type ClusterNode struct {
	ID             uint32
	Level          uint32
	GroupID        int32 // group this cluster belongs to as a child (-1 for root)
	ChildGroupID   int32 // group whose simplification produced this cluster (-1 for level 0)
	Meshlet        Meshlet
	ChildIDs       []uint32
	ParentIDs      []uint32
	ParentBounds   Bounds
	LODError       float32
	ParentError    float32
	SourceVertices []float32 // positions used by this cluster (for self-contained inspection)
}

// ClusterGroup pairs child clusters that simplify together into parent clusters.
type ClusterGroup struct {
	ID               int32
	Level            uint32
	ChildClusterIDs  []uint32
	ParentClusterIDs []uint32
	Error            float32
	Bounds           Bounds
}

// DAGResult holds the full LOD cluster DAG across all levels.
type DAGResult struct {
	Nodes      []ClusterNode
	Groups     []ClusterGroup
	LevelCount int
	RootIDs    []uint32
	Positions  []float32 // deduplicated vertex positions across all LOD levels
	Normals    []float32
	UVs        []float32
	Tangents   []float32
}

// BuildDAG constructs a deterministic Nanite-style hierarchical LOD cluster DAG.
func BuildDAG(mesh Mesh, opts DAGOptions) (DAGResult, error) {
	o := opts.normalized()
	base, err := Build(mesh, o.MeshletOptions)
	if err != nil {
		return DAGResult{}, err
	}
	if len(base.Meshlets) == 0 {
		return DAGResult{}, nil
	}

	// Copy attributes into mutable DAG-wide vertex pool so coarser LODs can append optimal QEM vertices.
	dagPositions := append([]float32(nil), mesh.Positions...)
	vCount := mesh.VertexCount()
	var dagNormals []float32
	if len(mesh.Normals) < vCount*3 {
		dagNormals = computeSmoothNormals(dagPositions, mesh.Indices, vCount)
	} else {
		dagNormals = append([]float32(nil), mesh.Normals[:vCount*3]...)
	}
	dagUVs := make([]float32, vCount*2)
	if len(mesh.UVs) >= vCount*2 {
		copy(dagUVs, mesh.UVs[:vCount*2])
	}
	dagTangents := make([]float32, vCount*4)
	if len(mesh.Tangents) >= vCount*4 {
		copy(dagTangents, mesh.Tangents[:vCount*4])
	} else {
		for v := 0; v < vCount; v++ {
			dagTangents[v*4+0] = 1
			dagTangents[v*4+3] = 1
		}
	}

	nodes := make([]ClusterNode, 0, len(base.Meshlets)*2)
	var groups []ClusterGroup

	frontier := make([]uint32, 0, len(base.Meshlets))
	for _, m := range base.Meshlets {
		id := uint32(len(nodes))
		m.ID = id
		m.Level = 0
		m.LODError = 0
		m.ParentError = math.MaxFloat32
		nodes = append(nodes, ClusterNode{
			ID:           id,
			Level:        0,
			GroupID:      -1,
			ChildGroupID: -1,
			Meshlet:      m,
			LODError:     0,
			ParentError:  math.MaxFloat32,
		})
		frontier = append(frontier, id)
	}

	maxLevel := 0
	for level := 0; level < o.MaxLevels && len(frontier) > 1; level++ {
		// Partition frontier into deterministic spatial groups via 3D Morton code of cluster centers.
		grouped := partitionFrontierDeterministic(nodes, frontier, o.GroupSize)

		// Track global vertex usage across groups on this frontier level so shared group boundary vertices stay locked.
		currVertTotal := len(dagPositions) / 3
		vertGroupOwner := make([]int32, currVertTotal)
		for i := range vertGroupOwner {
			vertGroupOwner[i] = -1
		}
		vertSharedAcrossGroups := make([]bool, currVertTotal)
		for gIdx, gClusters := range grouped {
			gid := int32(gIdx)
			for _, cid := range gClusters {
				for _, gv := range nodes[cid].Meshlet.Vertices {
					if vertGroupOwner[gv] == -1 || vertGroupOwner[gv] == gid {
						vertGroupOwner[gv] = gid
					} else {
						vertSharedAcrossGroups[gv] = true
					}
				}
			}
		}

		// Reuse the ownership array after marking the boundary. Each group
		// touches only its own vertices, even in a very large hierarchy.
		globalToLocal := vertGroupOwner
		clear(globalToLocal)
		nextFrontier := make([]uint32, 0, len(frontier))
		levelTrisBefore := 0
		levelTrisAfter := 0

		type preparedGroup struct {
			clusters      []uint32
			groupID       int32
			localToGlobal []uint32
			mergedTris    []uint32
			maxChildErr   float32
			groupBounds   Bounds
			subPositions  []float32
			subLocked     []bool
			targetTris    int
		}
		type simplifiedGroup struct {
			mesh   Mesh
			err    float64
			blends []qemVertBlend
		}
		prepared := make([]preparedGroup, 0, len(grouped))
		for _, gClusters := range grouped {
			var maxVertices, indexCount int
			for _, cid := range gClusters {
				m := &nodes[cid].Meshlet
				maxVertices += len(m.Vertices)
				indexCount += len(m.Indices)
			}
			levelTrisBefore += indexCount / 3
			localToGlobal := make([]uint32, 0, maxVertices)
			mergedTris := make([]uint32, 0, indexCount)
			var maxChildErr float32

			for _, cid := range gClusters {
				cn := &nodes[cid]
				if cn.LODError > maxChildErr {
					maxChildErr = cn.LODError
				}
				m := cn.Meshlet
				tCount := int(m.TriangleCount)
				for t := 0; t < tCount; t++ {
					for k := 0; k < 3; k++ {
						gv := m.Vertices[m.Indices[t*3+k]]
						if globalToLocal[gv] == 0 {
							localToGlobal = append(localToGlobal, gv)
							globalToLocal[gv] = int32(len(localToGlobal))
						}
						mergedTris = append(mergedTris, uint32(globalToLocal[gv]-1))
					}
				}
			}

			subPositions := make([]float32, len(localToGlobal)*3)
			subLocked := make([]bool, len(localToGlobal))
			for li, gv := range localToGlobal {
				globalToLocal[gv] = 0
				copy(subPositions[li*3:], dagPositions[gv*3:gv*3+3])
				subLocked[li] = vertSharedAcrossGroups[gv]
			}
			targetTris := int(math.Floor(float64(len(mergedTris)/3) * o.SimplifyRatio))
			if targetTris < 1 {
				targetTris = 1
			}
			prepared = append(prepared, preparedGroup{
				clusters:      append([]uint32(nil), gClusters...),
				groupID:       int32(len(groups) + len(prepared)),
				localToGlobal: localToGlobal,
				mergedTris:    mergedTris,
				maxChildErr:   maxChildErr,
				groupBounds:   computeMeshletBounds(dagPositions, localToGlobal),
				subPositions:  subPositions,
				subLocked:     subLocked,
				targetTris:    targetTris,
			})
		}

		simplified := make([]simplifiedGroup, len(prepared))
		jobs := make(chan int)
		workers := runtime.GOMAXPROCS(0)
		if workers < 1 {
			workers = 1
		}
		if workers > len(prepared) {
			workers = len(prepared)
		}
		var wg sync.WaitGroup
		for worker := 0; worker < workers; worker++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range jobs {
					group := prepared[i]
					simplified[i].mesh, simplified[i].err, simplified[i].blends = simplifyDeterministicQEM(group.subPositions, group.mergedTris, group.subLocked, group.targetTris)
				}
			}()
		}
		for i := range prepared {
			jobs <- i
		}
		close(jobs)
		wg.Wait()

		for groupIndex, group := range prepared {
			gClusters := group.clusters
			groupID := group.groupID
			localToGlobal := group.localToGlobal
			mergedTris := group.mergedTris
			maxChildErr := group.maxChildErr
			groupBounds := group.groupBounds
			simpMesh := simplified[groupIndex].mesh
			simpErr := simplified[groupIndex].err
			vertBlends := simplified[groupIndex].blends

			// If simplification could not reduce any triangles and group has only 1 cluster, keep frontier leaf as-is.
			if len(gClusters) == 1 && simpMesh.TriangleCount() >= len(mergedTris)/3 {
				nextFrontier = append(nextFrontier, gClusters[0])
				levelTrisAfter += int(nodes[gClusters[0]].Meshlet.TriangleCount)
				continue
			}

			// Append simplified vertices into DAG vertex pool cleanly (interpolating normals/UVs/tangents).
			baseNewVert := uint32(len(dagPositions) / 3)
			newVCount := simpMesh.VertexCount()
			for nv := 0; nv < newVCount; nv++ {
				b := vertBlends[nv]
				ga := localToGlobal[b.a]
				gb := localToGlobal[b.b]
				t := float32(b.t)
				dagPositions = append(dagPositions, simpMesh.Positions[nv*3+0], simpMesh.Positions[nv*3+1], simpMesh.Positions[nv*3+2])

				nx := dagNormals[ga*3+0]*(1-t) + dagNormals[gb*3+0]*t
				ny := dagNormals[ga*3+1]*(1-t) + dagNormals[gb*3+1]*t
				nz := dagNormals[ga*3+2]*(1-t) + dagNormals[gb*3+2]*t
				nl := float32(math.Sqrt(float64(nx*nx + ny*ny + nz*nz)))
				if nl > 1e-6 {
					nx, ny, nz = nx/nl, ny/nl, nz/nl
				} else {
					nx, ny, nz = 0, 1, 0
				}
				dagNormals = append(dagNormals, nx, ny, nz)
				dagUVs = append(dagUVs,
					dagUVs[ga*2+0]*(1-t)+dagUVs[gb*2+0]*t,
					dagUVs[ga*2+1]*(1-t)+dagUVs[gb*2+1]*t,
				)
				dagTangents = append(dagTangents,
					dagTangents[ga*4+0]*(1-t)+dagTangents[gb*4+0]*t,
					dagTangents[ga*4+1]*(1-t)+dagTangents[gb*4+1]*t,
					dagTangents[ga*4+2]*(1-t)+dagTangents[gb*4+2]*t,
					dagTangents[ga*4+3],
				)
			}

			// Build adjacency over the simplified group only. Building over
			// dagPositions would scan the entire growing vertex pool per group.
			simpMesh.MaterialID = mesh.MaterialID
			parentRes, err := Build(simpMesh, o.MeshletOptions)
			if err != nil {
				return DAGResult{}, err
			}

			// Ensure strictly monotonic error across levels: groupError > maxChildErr.
			stepErr := float32(simpErr)
			minDelta := float32(1e-4)
			if maxChildErr > 1 {
				minDelta = maxChildErr * 1e-4
			}
			groupError := maxChildErr + stepErr
			if groupError <= maxChildErr {
				groupError = maxChildErr + minDelta
			}

			parentIDs := make([]uint32, 0, len(parentRes.Meshlets))
			for _, pm := range parentRes.Meshlets {
				for i := range pm.Vertices {
					pm.Vertices[i] += baseNewVert
				}
				pid := uint32(len(nodes))
				pm.ID = pid
				pm.Level = uint32(level + 1)
				pm.LODError = groupError
				pm.ParentError = math.MaxFloat32
				nodes = append(nodes, ClusterNode{
					ID:           pid,
					Level:        uint32(level + 1),
					GroupID:      -1,
					ChildGroupID: groupID,
					Meshlet:      pm,
					ChildIDs:     append([]uint32(nil), gClusters...),
					ParentBounds: groupBounds,
					LODError:     groupError,
					ParentError:  math.MaxFloat32,
				})
				parentIDs = append(parentIDs, pid)
				nextFrontier = append(nextFrontier, pid)
				levelTrisAfter += int(pm.TriangleCount)
			}

			for _, cid := range gClusters {
				nodes[cid].GroupID = groupID
				nodes[cid].ParentIDs = append([]uint32(nil), parentIDs...)
				nodes[cid].ParentBounds = groupBounds
				nodes[cid].ParentError = groupError
				nodes[cid].Meshlet.ParentError = groupError
			}

			groups = append(groups, ClusterGroup{
				ID:               groupID,
				Level:            uint32(level),
				ChildClusterIDs:  append([]uint32(nil), gClusters...),
				ParentClusterIDs: parentIDs,
				Error:            groupError,
				Bounds:           groupBounds,
			})
			maxLevel = level + 1
		}

		if len(nextFrontier) == 0 {
			break
		}
		stalled := len(nextFrontier) >= len(frontier) && levelTrisAfter >= levelTrisBefore
		frontier = nextFrontier
		if stalled {
			break
		}
	}

	return DAGResult{
		Nodes:      nodes,
		Groups:     groups,
		LevelCount: maxLevel + 1,
		RootIDs:    frontier,
		Positions:  dagPositions,
		Normals:    dagNormals,
		UVs:        dagUVs,
		Tangents:   dagTangents,
	}, nil
}

// ValidateDAG checks DAG invariants: hardware cluster limits, acyclicity,
// monotonic parent/child error progression, and shared group parent error consistency.
func ValidateDAG(dag DAGResult) error {
	if len(dag.Nodes) == 0 {
		return nil
	}
	for i, n := range dag.Nodes {
		if int(n.ID) != i {
			return fmt.Errorf("dag: node[%d] has mismatched ID %d", i, n.ID)
		}
		if int(n.Meshlet.VertexCount) > MaxVertices || int(n.Meshlet.TriangleCount) > MaxTriangles {
			return fmt.Errorf("dag: node %d exceeds limits (%d verts, %d tris)", n.ID, n.Meshlet.VertexCount, n.Meshlet.TriangleCount)
		}
		if !(n.LODError >= 0 && n.LODError < n.ParentError && n.ParentError <= math.MaxFloat32) {
			return fmt.Errorf("dag: node %d non-monotonic error lod=%v >= parent=%v", n.ID, n.LODError, n.ParentError)
		}
		for _, pid := range n.ParentIDs {
			if uint64(pid) >= uint64(len(dag.Nodes)) {
				return fmt.Errorf("dag: node %d invalid parent %d", n.ID, pid)
			}
			p := dag.Nodes[pid]
			if p.Level <= n.Level {
				return fmt.Errorf("dag: cycle/level inversion node %d (L%d) -> parent %d (L%d)", n.ID, n.Level, p.ID, p.Level)
			}
			if p.LODError != n.ParentError {
				return fmt.Errorf("dag: node %d parentError=%v != parent %d lodError=%v", n.ID, n.ParentError, p.ID, p.LODError)
			}
		}
	}
	for _, g := range dag.Groups {
		if len(g.ChildClusterIDs) == 0 || len(g.ParentClusterIDs) == 0 {
			return fmt.Errorf("dag: group %d empty children or parents", g.ID)
		}
		for _, pid := range g.ParentClusterIDs {
			if uint64(pid) >= uint64(len(dag.Nodes)) || dag.Nodes[pid].LODError != g.Error {
				return fmt.Errorf("dag: group %d invalid parent %d", g.ID, pid)
			}
		}
		for _, cid := range g.ChildClusterIDs {
			if uint64(cid) >= uint64(len(dag.Nodes)) || dag.Nodes[cid].ParentError != g.Error {
				return fmt.Errorf("dag: group %d child %d parentError mismatch", g.ID, cid)
			}
		}
	}
	return nil
}

// SelectDAGCut returns the deterministic LOD cut of ClusterNodes whose error interval
// [LODError, ParentError) contains maxError. A valid DAG guarantees every surface region
// is covered by exactly one node on the cut (zero cracks, zero duplicates).
func SelectDAGCut(dag DAGResult, maxError float32) []uint32 {
	var cut []uint32
	for _, n := range dag.Nodes {
		if n.LODError <= maxError && maxError < n.ParentError {
			cut = append(cut, n.ID)
		}
	}
	return cut
}

func partitionFrontierDeterministic(nodes []ClusterNode, frontier []uint32, groupSize int) [][]uint32 {
	if len(frontier) <= groupSize {
		out := make([][]uint32, 1)
		out[0] = append([]uint32(nil), frontier...)
		return out
	}

	minX, minY, minZ := math.Inf(1), math.Inf(1), math.Inf(1)
	maxX, maxY, maxZ := math.Inf(-1), math.Inf(-1), math.Inf(-1)
	for _, cid := range frontier {
		c := nodes[cid].Meshlet.Bounds.Center
		if float64(c[0]) < minX {
			minX = float64(c[0])
		}
		if float64(c[1]) < minY {
			minY = float64(c[1])
		}
		if float64(c[2]) < minZ {
			minZ = float64(c[2])
		}
		if float64(c[0]) > maxX {
			maxX = float64(c[0])
		}
		if float64(c[1]) > maxY {
			maxY = float64(c[1])
		}
		if float64(c[2]) > maxZ {
			maxZ = float64(c[2])
		}
	}
	extX := math.Max(maxX-minX, 1e-6)
	extY := math.Max(maxY-minY, 1e-6)
	extZ := math.Max(maxZ-minZ, 1e-6)

	type ranked struct {
		cid    uint32
		morton uint32
	}
	items := make([]ranked, len(frontier))
	for i, cid := range frontier {
		c := nodes[cid].Meshlet.Bounds.Center
		nx := clamp01((float64(c[0]) - minX) / extX)
		ny := clamp01((float64(c[1]) - minY) / extY)
		nz := clamp01((float64(c[2]) - minZ) / extZ)
		items[i] = ranked{
			cid:    cid,
			morton: morton3D(uint32(nx*1023.0), uint32(ny*1023.0), uint32(nz*1023.0)),
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].morton != items[j].morton {
			return items[i].morton < items[j].morton
		}
		return items[i].cid < items[j].cid
	})

	var groups [][]uint32
	for i := 0; i < len(items); {
		end := i + groupSize
		if end > len(items) {
			end = len(items)
		}
		// Avoid trailing singleton by balancing the final pair if >= 2 groups.
		if len(items)-end == 1 && end-i > 2 {
			end--
		}
		g := make([]uint32, 0, end-i)
		for k := i; k < end; k++ {
			g = append(g, items[k].cid)
		}
		groups = append(groups, g)
		i = end
	}
	return groups
}

// Deterministic, map-free QEM edge-collapse simplifier with explicit vertex locking.
type qemMatrix [10]float64

func (q qemMatrix) add(o qemMatrix) qemMatrix {
	var out qemMatrix
	for i := range q {
		out[i] = q[i] + o[i]
	}
	return out
}

func (q qemMatrix) eval(x, y, z float64) float64 {
	return q[0]*x*x + 2*q[1]*x*y + 2*q[2]*x*z + 2*q[3]*x +
		q[4]*y*y + 2*q[5]*y*z + 2*q[6]*y +
		q[7]*z*z + 2*q[8]*z +
		q[9]
}

func (q qemMatrix) optimum() (float64, float64, float64, bool) {
	a11, a12, a13 := q[0], q[1], q[2]
	a22, a23 := q[4], q[5]
	a33 := q[7]
	b1, b2, b3 := -q[3], -q[6], -q[8]
	det := a11*(a22*a33-a23*a23) - a12*(a12*a33-a23*a13) + a13*(a12*a23-a22*a13)
	scale := math.Abs(a11) + math.Abs(a22) + math.Abs(a33)
	if scale == 0 || math.Abs(det) < 1e-12*scale*scale*scale {
		return 0, 0, 0, false
	}
	inv := 1.0 / det
	x := (b1*(a22*a33-a23*a23) - a12*(b2*a33-a23*b3) + a13*(b2*a23-a22*b3)) * inv
	y := (a11*(b2*a33-a23*b3) - b1*(a12*a33-a23*a13) + a13*(a12*b3-b2*a13)) * inv
	z := (a11*(a22*b3-b2*a23) - a12*(a12*b3-b2*a13) + b1*(a12*a23-a22*a13)) * inv
	if math.IsNaN(x) || math.IsNaN(y) || math.IsNaN(z) {
		return 0, 0, 0, false
	}
	return x, y, z, true
}

func planeQEM(a, b, c, d, w float64) qemMatrix {
	return qemMatrix{
		w * a * a, w * a * b, w * a * c, w * a * d,
		w * b * b, w * b * c, w * b * d,
		w * c * c, w * c * d,
		w * d * d,
	}
}

type qemVertBlend struct {
	a, b int32
	t    float64
}

type qemCandidate struct {
	a, b   int32
	sa, sb uint32
	cost   float64
	x, y   float64
	z, t   float64
	seq    uint64
}

type qemHeap []*qemCandidate

func (h qemHeap) Len() int { return len(h) }
func (h qemHeap) Less(i, j int) bool {
	if h[i].cost != h[j].cost {
		return h[i].cost < h[j].cost
	}
	if h[i].a != h[j].a {
		return h[i].a < h[j].a
	}
	if h[i].b != h[j].b {
		return h[i].b < h[j].b
	}
	return h[i].seq < h[j].seq
}
func (h qemHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *qemHeap) Push(x any)   { *h = append(*h, x.(*qemCandidate)) }
func (h *qemHeap) Pop() any {
	old := *h
	n := len(old)
	it := old[n-1]
	*h = old[:n-1]
	return it
}

func simplifyDeterministicQEM(positions []float32, indices []uint32, locked []bool, targetTris int) (Mesh, float64, []qemVertBlend) {
	vCount := len(positions) / 3
	tCount := len(indices) / 3
	pos := make([]float64, len(positions))
	for i, v := range positions {
		pos[i] = float64(v)
	}
	tris := make([][3]int32, tCount)
	triAlive := make([]bool, tCount)
	adj := make([][]int32, vCount)
	for t := 0; t < tCount; t++ {
		tris[t] = [3]int32{int32(indices[t*3+0]), int32(indices[t*3+1]), int32(indices[t*3+2])}
		triAlive[t] = true
		for k := 0; k < 3; k++ {
			adj[tris[t][k]] = append(adj[tris[t][k]], int32(t))
		}
	}

	// Lock open border edges (count == 1) and duplicate positions without using unordered map iteration.
	type edgeRec struct{ a, b int32 }
	allEdges := make([]edgeRec, 0, tCount*3)
	for t := 0; t < tCount; t++ {
		for k := 0; k < 3; k++ {
			a, b := tris[t][k], tris[t][(k+1)%3]
			if a > b {
				a, b = b, a
			}
			allEdges = append(allEdges, edgeRec{a, b})
		}
	}
	sort.Slice(allEdges, func(i, j int) bool {
		if allEdges[i].a != allEdges[j].a {
			return allEdges[i].a < allEdges[j].a
		}
		return allEdges[i].b < allEdges[j].b
	})
	uniqueEdges := make([]edgeRec, 0, len(allEdges))
	for i := 0; i < len(allEdges); {
		j := i + 1
		for j < len(allEdges) && allEdges[j] == allEdges[i] {
			j++
		}
		if j-i == 1 {
			locked[allEdges[i].a] = true
			locked[allEdges[i].b] = true
		}
		uniqueEdges = append(uniqueEdges, allEdges[i])
		i = j
	}

	qems := make([]qemMatrix, vCount)
	for t := 0; t < tCount; t++ {
		a, b, c := tris[t][0], tris[t][1], tris[t][2]
		ux, uy, uz := pos[b*3]-pos[a*3], pos[b*3+1]-pos[a*3+1], pos[b*3+2]-pos[a*3+2]
		vx, vy, vz := pos[c*3]-pos[a*3], pos[c*3+1]-pos[a*3+1], pos[c*3+2]-pos[a*3+2]
		nx, ny, nz := uy*vz-uz*vy, uz*vx-ux*vz, ux*vy-uy*vx
		l := math.Sqrt(nx*nx + ny*ny + nz*nz)
		if l < 1e-18 {
			triAlive[t] = false
			continue
		}
		nx, ny, nz = nx/l, ny/l, nz/l
		d := -(nx*pos[a*3] + ny*pos[a*3+1] + nz*pos[a*3+2])
		q := planeQEM(nx, ny, nz, d, l*0.5)
		qems[a] = qems[a].add(q)
		qems[b] = qems[b].add(q)
		qems[c] = qems[c].add(q)
	}

	alive := make([]bool, vCount)
	stamps := make([]uint32, vCount)
	blends := make([]qemVertBlend, vCount)
	for v := 0; v < vCount; v++ {
		alive[v] = true
		blends[v] = qemVertBlend{a: int32(v), b: int32(v), t: 0}
	}

	var seq uint64
	buildCand := func(a, b int32) *qemCandidate {
		if a == b || !alive[a] || !alive[b] || (locked[a] && locked[b]) {
			return nil
		}
		if a > b && !locked[b] && !locked[a] {
			a, b = b, a
		}
		// Keep locked vertex as b (destination) when only one endpoint is locked.
		if locked[a] && !locked[b] {
			a, b = b, a
		}
		q := qems[a].add(qems[b])
		var x, y, z, t float64
		if locked[b] {
			x, y, z = pos[b*3], pos[b*3+1], pos[b*3+2]
			t = 1
		} else if ox, oy, oz, ok := q.optimum(); ok {
			x, y, z = ox, oy, oz
			t = 0.5
		} else {
			x = (pos[a*3] + pos[b*3]) * 0.5
			y = (pos[a*3+1] + pos[b*3+1]) * 0.5
			z = (pos[a*3+2] + pos[b*3+2]) * 0.5
			t = 0.5
		}
		cost := math.Max(0, q.eval(x, y, z))
		seq++
		return &qemCandidate{a: a, b: b, sa: stamps[a], sb: stamps[b], cost: cost, x: x, y: y, z: z, t: t, seq: seq}
	}

	pq := &qemHeap{}
	heap.Init(pq)
	for _, e := range uniqueEdges {
		if c := buildCand(e.a, e.b); c != nil {
			heap.Push(pq, c)
		}
	}

	liveTris := 0
	for _, ok := range triAlive {
		if ok {
			liveTris++
		}
	}

	var maxErr float64
	neighScratch := make([]int32, 0, 32)
	neighSeen := make([]int32, vCount)
	var neighStamp int32

	for liveTris > targetTris && pq.Len() > 0 {
		c := heap.Pop(pq).(*qemCandidate)
		if !alive[c.a] || !alive[c.b] || stamps[c.a] != c.sa || stamps[c.b] != c.sb {
			continue
		}
		// Check triangle inversion before collapsing a -> b.
		safe := true
		for _, tIdx := range adj[c.a] {
			if !triAlive[tIdx] {
				continue
			}
			tr := tris[tIdx]
			if tr[0] == c.b || tr[1] == c.b || tr[2] == c.b {
				continue
			}
			var oldN, newN [3]float64
			var pOld, pNew [3][3]float64
			for k := 0; k < 3; k++ {
				v := tr[k]
				pOld[k] = [3]float64{pos[v*3], pos[v*3+1], pos[v*3+2]}
				if v == c.a {
					pNew[k] = [3]float64{c.x, c.y, c.z}
				} else {
					pNew[k] = pOld[k]
				}
			}
			oldN = triCross(pOld[0], pOld[1], pOld[2])
			newN = triCross(pNew[0], pNew[1], pNew[2])
			if dot3(oldN, newN) <= 0 {
				safe = false
				break
			}
		}
		if !safe {
			continue
		}

		alive[c.a] = false
		pos[c.b*3], pos[c.b*3+1], pos[c.b*3+2] = c.x, c.y, c.z
		qems[c.b] = qems[c.b].add(qems[c.a])
		blends[c.b] = qemVertBlend{a: c.a, b: c.b, t: c.t}
		if locked[c.a] {
			locked[c.b] = true
		}

		for _, tIdx := range adj[c.a] {
			if !triAlive[tIdx] {
				continue
			}
			tr := tris[tIdx]
			hasB := false
			for k := 0; k < 3; k++ {
				if tr[k] == c.a {
					tr[k] = c.b
				}
				if tr[k] == c.b && k != 0 {
					// checked below
				}
			}
			if tr[0] == tr[1] || tr[1] == tr[2] || tr[2] == tr[0] {
				hasB = true
			}
			if hasB {
				triAlive[tIdx] = false
				liveTris--
			} else {
				tris[tIdx] = tr
				adj[c.b] = append(adj[c.b], tIdx)
			}
		}
		errDist := math.Sqrt(math.Max(0, c.cost))
		if errDist > maxErr {
			maxErr = errDist
		}

		neighStamp++
		neighScratch = neighScratch[:0]
		for _, tIdx := range adj[c.b] {
			if !triAlive[tIdx] {
				continue
			}
			for _, v := range tris[tIdx] {
				if v != c.b && alive[v] && neighSeen[v] != neighStamp {
					neighSeen[v] = neighStamp
					neighScratch = append(neighScratch, v)
				}
			}
		}
		sort.Slice(neighScratch, func(i, j int) bool { return neighScratch[i] < neighScratch[j] })
		stamps[c.b]++
		for _, nb := range neighScratch {
			stamps[nb]++
		}
		for _, nb := range neighScratch {
			if nc := buildCand(c.b, nb); nc != nil {
				heap.Push(pq, nc)
			}
		}
	}

	// Compact surviving triangles and vertices deterministically.
	remap := make([]int32, vCount)
	for i := range remap {
		remap[i] = -1
	}
	var outPos []float32
	var outIdx []uint32
	var outBlends []qemVertBlend
	for t := 0; t < tCount; t++ {
		if !triAlive[t] {
			continue
		}
		for k := 0; k < 3; k++ {
			v := tris[t][k]
			if remap[v] < 0 {
				remap[v] = int32(len(outPos) / 3)
				outPos = append(outPos, float32(pos[v*3]), float32(pos[v*3+1]), float32(pos[v*3+2]))
				outBlends = append(outBlends, blends[v])
			}
			outIdx = append(outIdx, uint32(remap[v]))
		}
	}
	return Mesh{Positions: outPos, Indices: outIdx}, maxErr, outBlends
}

func triCross(a, b, c [3]float64) [3]float64 {
	ux, uy, uz := b[0]-a[0], b[1]-a[1], b[2]-a[2]
	vx, vy, vz := c[0]-a[0], c[1]-a[1], c[2]-a[2]
	return [3]float64{uy*vz - uz*vy, uz*vx - ux*vz, ux*vy - uy*vx}
}

func dot3(a, b [3]float64) float64 {
	return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
}
