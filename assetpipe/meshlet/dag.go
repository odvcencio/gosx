package meshlet

import (
	"fmt"
	"math"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"
)

// DAGOptions controls hierarchical LOD cluster DAG construction.
type DAGOptions struct {
	MeshletOptions Options
	GroupSize      int     // child clusters merged per group (default 16, min 2)
	SimplifyRatio  float64 // target triangle retention per LOD step (default 0.5)
	MaxLevels      int     // maximum DAG hierarchy levels (default 24)
}

func (o DAGOptions) normalized() DAGOptions {
	out := o
	out.MeshletOptions = o.MeshletOptions.normalized()
	if out.GroupSize < 2 {
		out.GroupSize = 16
	}
	if out.SimplifyRatio <= 0.1 || out.SimplifyRatio >= 0.95 {
		out.SimplifyRatio = 0.5
	}
	if out.MaxLevels <= 0 {
		out.MaxLevels = 24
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
	LODBounds      Bounds // where LODError is measured from; equal for a whole group
	ParentBounds   Bounds // where ParentError is measured from; contains LODBounds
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
	// Positions are the mesh's vertices, which every level indexes. A vertex
	// between two materials has a twin at the end, so that each has its own.
	Positions []float32
	Normals   []float32
	UVs       []float32
	Tangents  []float32 // nil when the mesh has none
}

// BuildDAG builds a deterministic Nanite-style hierarchy of LOD clusters.
//
// Each level joins neighbouring clusters into groups, halves the triangles of
// each group while its border with other groups stays exact, and splits the
// result into new clusters. The next level groups differently, so a border that
// was kept once can go later, and a closed surface ends as a handful of
// triangles. Every level reads the mesh's own vertices.
//
// A cluster has one material. The border between two materials holds as well as
// the surface does, but a point where three or more of them meet never goes, so a
// pattern of small patches in many materials should be a texture instead.
//
// LODError is a distance in the units of the mesh: how far the surface, or a
// material or texture on it, is from its place on the mesh as it came. Where the
// normals differ, so that the light does, a part of the triangle's size counts too. It is
// measured at the vertices, in the middle of the triangles and on the edges. A
// cluster stands for its surface where the error of its own group is small enough
// on screen and the error of its parent group is not. Both are measured on group
// bounds that contain the bounds below them, so the choice can differ across one
// mesh without a crack.
func BuildDAG(mesh Mesh, opts DAGOptions) (DAGResult, error) {
	o := opts.normalized()
	if err := checkMesh(mesh); err != nil {
		return DAGResult{}, err
	}
	if len(mesh.Indices) == 0 {
		return DAGResult{}, nil
	}
	vCount := mesh.VertexCount()
	pool := mesh
	pool.Positions = append([]float32(nil), mesh.Positions...)
	pool.Normals = append([]float32(nil), mesh.normals()...)
	pool.UVs = make([]float32, vCount*2)
	if len(mesh.UVs) >= vCount*2 {
		copy(pool.UVs, mesh.UVs[:vCount*2])
	}
	for i, uv := range pool.UVs {
		if uv-uv != 0 { // NaN or infinite; it would spoil the error of every cluster
			pool.UVs[i] = 0
		}
	}
	pool.Tangents = nil
	if len(mesh.Tangents) >= vCount*4 {
		pool.Tangents = append(pool.Tangents, mesh.Tangents[:vCount*4]...)
	}
	pool, look := splitMaterials(pool)
	point := weldPositions(pool.Positions, pool.Indices)

	base := splitMesh(pool, point, o.MeshletOptions)
	from := newOriginal(pool, point, base, look)
	nodes := make([]ClusterNode, 0, len(base)*2)
	frontier := make([]uint32, 0, len(base))
	for _, m := range base {
		id := uint32(len(nodes))
		m.ID = id
		nodes = append(nodes, ClusterNode{
			ID:           id,
			GroupID:      -1,
			ChildGroupID: -1,
			Meshlet:      m,
			LODBounds:    m.Bounds,
			ParentBounds: m.Bounds,
			ParentError:  math.MaxFloat32,
		})
		frontier = append(frontier, id)
	}

	var groups []ClusterGroup
	levels := 1
	for level := 0; level < o.MaxLevels && len(frontier) > 1; level++ {
		grouped := groupClusters(nodes, frontier, point, o.GroupSize)
		shared := sharedPoints(nodes, grouped, point)
		simplified := make([]groupLevel, len(grouped))
		if err := eachGroup(len(grouped), func(i int) error {
			var err error
			simplified[i], err = simplifyGroup(pool, nodes, grouped[i], point, shared, look, from, o)
			return err
		}); err != nil {
			return DAGResult{}, err
		}

		next := make([]uint32, 0, len(frontier))
		for i, children := range grouped {
			result := simplified[i]
			if len(result.meshlets) == 0 {
				// Nothing to gain here. Another grouping may do better.
				next = append(next, children...)
				continue
			}
			groupID := int32(len(groups))
			parents := make([]uint32, 0, len(result.meshlets))
			for k, m := range result.meshlets {
				id := uint32(len(nodes))
				from.held = append(from.held, result.held[k])
				m.ID = id
				m.Level = uint32(level + 1)
				m.LODError = result.err
				m.ParentError = math.MaxFloat32
				nodes = append(nodes, ClusterNode{
					ID:           id,
					Level:        uint32(level + 1),
					GroupID:      -1,
					ChildGroupID: groupID,
					Meshlet:      m,
					ChildIDs:     append([]uint32(nil), children...),
					LODBounds:    result.bounds,
					ParentBounds: result.bounds,
					LODError:     result.err,
					ParentError:  math.MaxFloat32,
				})
				parents = append(parents, id)
			}
			for _, id := range children {
				from.held[id] = nil
				n := &nodes[id]
				n.GroupID = groupID
				n.ParentIDs = append([]uint32(nil), parents...)
				n.ParentBounds = result.bounds
				n.ParentError = result.err
				n.Meshlet.ParentError = result.err
			}
			groups = append(groups, ClusterGroup{
				ID:               groupID,
				Level:            uint32(level),
				ChildClusterIDs:  append([]uint32(nil), children...),
				ParentClusterIDs: parents,
				Error:            result.err,
				Bounds:           result.bounds,
			})
			next = append(next, parents...)
			levels = level + 2
		}
		if levels < level+2 {
			break
		}
		frontier = next
	}

	return DAGResult{
		Nodes:      nodes,
		Groups:     groups,
		LevelCount: levels,
		RootIDs:    frontier,
		Positions:  pool.Positions,
		Normals:    pool.Normals,
		UVs:        pool.UVs,
		Tangents:   pool.Tangents,
	}, nil
}

// groupLevel is what one group becomes. It has no meshlets when simplification
// did not pay.
type groupLevel struct {
	meshlets []Meshlet
	held     [][]int32 // the samples of each meshlet
	bounds   Bounds
	err      float32
}

// eachGroup runs work for every index on all processors and returns the error
// of the lowest index that failed.
func eachGroup(count int, work func(i int) error) error {
	errs := make([]error, count)
	var next atomic.Int64
	var wg sync.WaitGroup
	for range min(max(runtime.GOMAXPROCS(0), 1), count) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1)) - 1
				if i >= count {
					return
				}
				errs[i] = work(i)
			}
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// sharedPoints marks the points that more than one group uses.
func sharedPoints(nodes []ClusterNode, grouped [][]uint32, point []uint32) []bool {
	owner := make([]int32, len(point))
	shared := make([]bool, len(point))
	for i, clusters := range grouped {
		for _, id := range clusters {
			for _, v := range nodes[id].Meshlet.Vertices {
				p := point[v]
				if owner[p] == 0 {
					owner[p] = int32(i + 1)
				} else if owner[p] != int32(i+1) {
					shared[p] = true
				}
			}
		}
	}
	return shared
}

// simplifyGroup merges a group's triangles, simplifies them and cuts the result
// into clusters.
func simplifyGroup(pool Mesh, nodes []ClusterNode, clusters []uint32, point []uint32, shared []bool, look *materials, from *original, o DAGOptions) (groupLevel, error) {
	localVertex, localPoint := map[uint32]int32{}, map[uint32]int32{}
	var global []uint32
	s := &simplifier{uvUnit: look.unit}
	bounds := make([]Bounds, 0, len(clusters))
	var worst float32
	var materialOf []uint32 // each triangle
	for _, id := range clusters {
		n := &nodes[id]
		bounds = append(bounds, n.LODBounds)
		worst = max(worst, n.LODError)
		for t := 0; t < int(n.Meshlet.TriangleCount); t++ {
			var tri [3]int32
			for k := range tri {
				v := n.Meshlet.Vertices[n.Meshlet.Indices[t*3+k]]
				local, ok := localVertex[v]
				if !ok {
					local = int32(len(global))
					localVertex[v] = local
					global = append(global, v)
					p := point[v]
					at, ok := localPoint[p]
					if !ok {
						at = int32(len(s.pos))
						localPoint[p] = at
						s.pos = append(s.pos, [3]float64{float64(pool.Positions[p*3]), float64(pool.Positions[p*3+1]), float64(pool.Positions[p*3+2])})
						s.fixed = append(s.fixed, shared[p])
					}
					s.vertPoint = append(s.vertPoint, at)
					s.normal = append(s.normal, [3]float32{pool.Normals[v*3], pool.Normals[v*3+1], pool.Normals[v*3+2]})
					s.uv = append(s.uv, [2]float64{float64(pool.UVs[v*2]), float64(pool.UVs[v*2+1])})
					s.material = append(s.material, look.at(v))
				}
				tri[k] = local
			}
			s.tris = append(s.tris, tri)
			materialOf = append(materialOf, n.Meshlet.MaterialID)
		}
	}
	around := enclose(bounds)
	before := len(s.tris)
	s.run(max(1, int(float64(before)*o.SimplifyRatio)))
	// A step that keeps nearly everything costs a level and saves nothing.
	if s.live == 0 || float64(s.live) > 0.85*float64(before) {
		return groupLevel{}, nil
	}
	used := make([]int32, len(global))
	out := Mesh{MaterialID: pool.MaterialID}
	var kept []uint32
	for t, tri := range s.tris {
		if !s.alive[t] {
			continue
		}
		for _, v := range tri {
			if used[v] == 0 {
				g := global[v]
				out.Positions = append(out.Positions, pool.Positions[g*3:g*3+3]...)
				kept = append(kept, g)
				used[v] = int32(len(kept))
			}
			out.Indices = append(out.Indices, uint32(used[v]-1))
		}
		if look.several() {
			out.Materials = append(out.Materials, materialOf[t])
		}
	}
	// Points are named by their first vertex, as weldPositions does.
	first := map[uint32]uint32{}
	welded := make([]uint32, len(kept))
	for i, v := range kept {
		p := point[v]
		if _, ok := first[p]; !ok {
			first[p] = uint32(i)
		}
		welded[i] = first[p]
	}
	built := splitMesh(out, welded, o.MeshletOptions)
	for _, m := range built {
		for i, v := range m.Vertices {
			m.Vertices[i] = kept[v]
		}
	}
	// Every level is measured against the mesh itself. A parent's error has to be
	// the greater one all the same.
	far, held := from.measure(clusters, built, float64(worst))
	total := max(float32(far), math.Nextafter32(worst, math.MaxFloat32))
	return groupLevel{meshlets: built, held: held, bounds: around, err: total}, nil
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
			if p.LODBounds != n.ParentBounds {
				return fmt.Errorf("dag: node %d and parent %d measure error from different bounds", n.ID, p.ID)
			}
			if sphereReach(p.LODBounds.Center, n.LODBounds) > float64(p.LODBounds.Radius)*(1+1e-5) {
				return fmt.Errorf("dag: node %d bounds leave the bounds of parent %d", n.ID, p.ID)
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

// SelectDAGCutAt returns the cut that a camera at eye, in the space of the mesh,
// sees. A cluster is fine enough when its error is at most errorPerDistance
// times the distance to its bounds: for a perspective camera, the allowed error
// in pixels, times 2*tan(fov/2), over the height in pixels. The renderer makes
// the same choice on the GPU.
func SelectDAGCutAt(dag DAGResult, eye [3]float32, errorPerDistance float32) []uint32 {
	fine := func(err float32, b Bounds) bool {
		if err >= math.MaxFloat32 {
			return false
		}
		d := math.Max(0, sphereReach(eye, b)-2*float64(b.Radius))
		return float64(err) <= float64(errorPerDistance)*d
	}
	var cut []uint32
	for i := range dag.Nodes {
		n := &dag.Nodes[i]
		if (n.LODError == 0 || fine(n.LODError, n.LODBounds)) && !fine(n.ParentError, n.ParentBounds) {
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

// qemMatrix is the upper triangle of a symmetric quadric error matrix.
type qemMatrix [10]float64

func (q qemMatrix) eval(x, y, z float64) float64 {
	return q[0]*x*x + 2*q[1]*x*y + 2*q[2]*x*z + 2*q[3]*x +
		q[4]*y*y + 2*q[5]*y*z + 2*q[6]*y +
		q[7]*z*z + 2*q[8]*z +
		q[9]
}

func planeQEM(a, b, c, d, w float64) qemMatrix {
	return qemMatrix{
		w * a * a, w * a * b, w * a * c, w * a * d,
		w * b * b, w * b * c, w * b * d,
		w * c * c, w * c * d,
		w * d * d,
	}
}

func triCross(a, b, c [3]float64) [3]float64 {
	ux, uy, uz := b[0]-a[0], b[1]-a[1], b[2]-a[2]
	vx, vy, vz := c[0]-a[0], c[1]-a[1], c[2]-a[2]
	return [3]float64{uy*vz - uz*vy, uz*vx - ux*vz, ux*vy - uy*vx}
}

func dot3(a, b [3]float64) float64 {
	return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
}
