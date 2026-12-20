//gosx:deterministic

package navmesh

import (
	"math"
	"sort"

	"m31labs.dev/gosx/det"
)

// ObstacleKind selects the shape of a dynamic runtime navmesh obstacle.
type ObstacleKind uint8

const (
	ObstacleBox ObstacleKind = iota
	ObstacleCylinder
)

// Obstacle describes a runtime box or cylinder obstacle carved out of a
// DynamicNavMesh.
type Obstacle struct {
	ID          uint64
	Kind        ObstacleKind
	Center      Vec3
	HalfExtents Vec3    // Box half-extents (X, Y, Z)
	Yaw         float64 // Box Y-axis rotation in radians
	Radius      float64 // Cylinder XZ radius
	Height      float64 // Cylinder full height along Y
	Margin      float64 // Extra expansion in XZ (<= 0 uses NavMesh.AgentRadius)
	Segments    int     // Cylinder polygon sides (<= 0 defaults to 8)
}

// CarveStats reports incremental carving work done on the latest update.
type CarveStats struct {
	DirtyBasePolys   int
	RebuiltPolys     int
	TotalCarves      int
	ActiveObstacles  int
	DirtyRegionCount int
}

// DirtyRegion describes an axis-aligned world-space region whose obstacle
// boundaries changed on a DynamicNavMesh.
type DirtyRegion struct {
	Min Vec3
	Max Vec3
}

type dirtyHistoryEntry struct {
	rev         uint64
	regions     []DirtyRegion
	activePolys []int
}

const (
	maxDirtyRegions = 64
	maxDirtyHistory = 128
)

type basePolyState struct {
	poly        Poly
	verts       []Vec3
	carvedVerts [][]Vec3
	activeIDs   []int
	touching    []int
	minY, maxY  float64
	normal      Vec3
	planeD      float64
	hasPlane    bool
}

type obstacleEntry struct {
	obs       Obstacle
	footprint []Vec3
	bmin      Vec3
	bmax      Vec3
}

type activeEdgeSlot struct {
	poly int32
	edge int32
}

type activeEdgePair struct {
	a activeEdgeSlot
	b activeEdgeSlot
}

type xzCellKey struct {
	x int32
	z int32
}

// DynamicNavMesh wraps an immutable base NavMesh and incrementally carves only
// the regions/polygons affected by runtime box or cylinder obstacles, updating
// only affected base polygon tiles/slices in-place on the active NavMesh.
type DynamicNavMesh struct {
	base       *NavMesh
	active     *NavMesh
	baseStates []basePolyState
	obstacles  []obstacleEntry
	nextID     uint64
	stats      CarveStats

	// In-place active mesh bookkeeping (zero full-mesh cloning on updates).
	vertIdx       map[quantizedVert]int32
	vertRefs      []int32
	freeVertSlots []int32
	freePolySlots []int
	edgePairs     map[edgeKey]activeEdgePair
	affectedStamp []int
	affectedGen   int
	gridCellSize  float64
	vertGridHead  map[xzCellKey]int32
	vertGridNext  []int32
	vertGridCell  []xzCellKey
	vertStamp     []int
	vertStampGen  int

	// Dirty-region and active-polygon revision tracking for incremental consumers.
	obsRev             uint64
	historyStartRev    uint64
	dirtyRegions       []DirtyRegion
	dirtyHistory       []dirtyHistoryEntry
	recordingDirtyPoly bool
	dirtyPolyStamp     []int
	dirtyPolyGen       int
	dirtyPolyList      []int
}

// NewDynamicNavMesh constructs an incremental carving navmesh around base.
func NewDynamicNavMesh(base *NavMesh) *DynamicNavMesh {
	d := &DynamicNavMesh{
		nextID:       1,
		vertIdx:      make(map[quantizedVert]int32),
		edgePairs:    make(map[edgeKey]activeEdgePair),
		vertGridHead: make(map[xzCellKey]int32),
		gridCellSize: 4.0,
	}
	if base == nil {
		d.base = &NavMesh{}
		d.active = &NavMesh{}
		return d
	}
	d.base = cloneNavMesh(base)
	if len(d.base.Polys) > 0 {
		d.base.RecomputeBoundsAndAdjacency()
	}
	d.active = &NavMesh{
		Version:       d.base.Version,
		CellSize:      d.base.CellSize,
		CellHeight:    d.base.CellHeight,
		AgentRadius:   d.base.AgentRadius,
		AgentHeight:   d.base.AgentHeight,
		AgentMaxClimb: d.base.AgentMaxClimb,
		BoundsMin:     d.base.BoundsMin,
		BoundsMax:     d.base.BoundsMax,
		OffMeshLinks:  append([]OffMeshLink(nil), d.base.OffMeshLinks...),
	}
	for i := range d.active.OffMeshLinks {
		d.active.OffMeshLinks[i].Bound = false
	}

	d.baseStates = make([]basePolyState, len(d.base.Polys))
	d.affectedStamp = make([]int, len(d.base.Polys))
	sumSpan := 0.0
	spanCount := 0
	for i := range d.base.Polys {
		p := d.base.Polys[i]
		vs := make([]Vec3, len(p.Verts))
		for k, vi := range p.Verts {
			vs[k] = d.base.Verts[vi]
		}
		n, pd, ok := fitPolyPlane(vs)
		d.baseStates[i] = basePolyState{
			poly:     p,
			verts:    vs,
			minY:     p.BoundsMin.Y,
			maxY:     p.BoundsMax.Y,
			normal:   n,
			planeD:   pd,
			hasPlane: ok,
		}
		if len(vs) >= 3 {
			sumSpan += math.Max(p.BoundsMax.X-p.BoundsMin.X, p.BoundsMax.Z-p.BoundsMin.Z)
			spanCount++
		}
	}
	if spanCount > 0 {
		avg := sumSpan / float64(spanCount)
		if avg < 1.0 {
			avg = 1.0
		} else if avg > 8.0 {
			avg = 8.0
		}
		d.gridCellSize = avg
	}

	// Precompute touching 1-ring base polygons in O(P log P) via base BVH.
	if len(d.base.bvhNodes) > 0 {
		for i := range d.baseStates {
			bs := &d.baseStates[i]
			qmin := Vec3{X: bs.poly.BoundsMin.X - 1e-2, Y: bs.minY - 0.3, Z: bs.poly.BoundsMin.Z - 1e-2}
			qmax := Vec3{X: bs.poly.BoundsMax.X + 1e-2, Y: bs.maxY + 0.3, Z: bs.poly.BoundsMax.Z + 1e-2}
			bs.touching = d.queryBaseBVH(qmin, qmax, i)
		}
	}

	allDirty := make([]int, len(d.baseStates))
	for i := range allDirty {
		allDirty[i] = i
	}
	d.rebuildDirtyIDs(allDirty)
	d.obsRev = 1
	d.historyStartRev = 1
	d.dirtyRegions = nil
	d.dirtyHistory = nil
	d.stats.DirtyRegionCount = 0
	return d
}

// Mesh returns the current carved NavMesh.
func (d *DynamicNavMesh) Mesh() *NavMesh {
	if d == nil {
		return nil
	}
	return d.active
}

// Stats returns incremental carving metrics from the most recent mutation.
func (d *DynamicNavMesh) Stats() CarveStats {
	if d == nil {
		return CarveStats{}
	}
	return d.stats
}

// Revision returns the monotonically increasing obstacle/boundary revision.
func (d *DynamicNavMesh) Revision() uint64 {
	if d == nil {
		return 0
	}
	return d.obsRev
}

// DirtyRegions returns a defensive copy of pending dirty obstacle regions
// accumulated since the last TakeDirtyRegions or ClearDirtyRegions call.
func (d *DynamicNavMesh) DirtyRegions() []DirtyRegion {
	if d == nil || len(d.dirtyRegions) == 0 {
		return nil
	}
	out := make([]DirtyRegion, len(d.dirtyRegions))
	copy(out, d.dirtyRegions)
	return out
}

// TakeDirtyRegions returns all pending dirty obstacle regions and clears the
// pending list.
func (d *DynamicNavMesh) TakeDirtyRegions() []DirtyRegion {
	if d == nil || len(d.dirtyRegions) == 0 {
		return nil
	}
	out := d.dirtyRegions
	d.dirtyRegions = nil
	d.stats.DirtyRegionCount = 0
	return out
}

// ClearDirtyRegions clears all pending dirty obstacle regions without
// changing the obstacle revision history used by incremental crowd sync.
func (d *DynamicNavMesh) ClearDirtyRegions() {
	if d == nil {
		return
	}
	d.dirtyRegions = nil
	d.stats.DirtyRegionCount = 0
}

// AddObstacle registers a runtime box or cylinder obstacle and incrementally
// updates only the affected navmesh polygons.
func (d *DynamicNavMesh) AddObstacle(obs Obstacle) uint64 {
	if d == nil {
		return 0
	}
	if obs.ID == 0 {
		obs.ID = d.nextID
		d.nextID++
	} else if obs.ID >= d.nextID {
		d.nextID = obs.ID + 1
	}
	entry := d.buildObstacleEntry(obs)
	d.obstacles = append(d.obstacles, entry)
	sort.Slice(d.obstacles, func(i, j int) bool {
		return d.obstacles[i].obs.ID < d.obstacles[j].obs.ID
	})
	dirty := d.collectOverlappingBaseIDs(entry.bmin, entry.bmax, nil)
	d.rebuildDirtyIDs(dirty, DirtyRegion{Min: entry.bmin, Max: entry.bmax})
	return obs.ID
}

// UpdateObstacle updates an existing obstacle by ID and incrementally rebuilds
// only the union of old and new affected polygons.
func (d *DynamicNavMesh) UpdateObstacle(id uint64, obs Obstacle) bool {
	if d == nil || id == 0 {
		return false
	}
	idx := -1
	for i := range d.obstacles {
		if d.obstacles[i].obs.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false
	}
	oldMin, oldMax := d.obstacles[idx].bmin, d.obstacles[idx].bmax
	obs.ID = id
	entry := d.buildObstacleEntry(obs)
	d.obstacles[idx] = entry
	dirty := d.collectOverlappingBaseIDs(oldMin, oldMax, nil)
	dirty = d.collectOverlappingBaseIDs(entry.bmin, entry.bmax, dirty)
	d.rebuildDirtyIDs(dirty,
		DirtyRegion{Min: oldMin, Max: oldMax},
		DirtyRegion{Min: entry.bmin, Max: entry.bmax},
	)
	return true
}

// RemoveObstacle removes a registered obstacle and restores/re-carves only the
// base polygons that overlapped it.
func (d *DynamicNavMesh) RemoveObstacle(id uint64) bool {
	if d == nil || id == 0 {
		return false
	}
	idx := -1
	for i := range d.obstacles {
		if d.obstacles[i].obs.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false
	}
	oldMin, oldMax := d.obstacles[idx].bmin, d.obstacles[idx].bmax
	d.obstacles = append(d.obstacles[:idx], d.obstacles[idx+1:]...)
	dirty := d.collectOverlappingBaseIDs(oldMin, oldMax, nil)
	d.rebuildDirtyIDs(dirty, DirtyRegion{Min: oldMin, Max: oldMax})
	return true
}

// BoundarySegments returns solid boundary edges of the active navmesh (e.g. for
// crowd obstacle avoidance).
func (d *DynamicNavMesh) BoundarySegments(filter QueryFilter) [][2]Vec3 {
	if d == nil || d.active == nil {
		return nil
	}
	var segs [][2]Vec3
	for i := range d.active.Polys {
		segs = d.appendPolyBoundarySegments(i, filter, segs)
	}
	return segs
}

// BoundarySegmentsInRegion returns solid boundary edges of active navmesh
// polygons overlapping region.
func (d *DynamicNavMesh) BoundarySegmentsInRegion(region DirtyRegion, filter QueryFilter) [][2]Vec3 {
	if d == nil || d.active == nil {
		return nil
	}
	const eps = 1e-4
	qmin := Vec3{X: region.Min.X - eps, Y: region.Min.Y - eps, Z: region.Min.Z - eps}
	qmax := Vec3{X: region.Max.X + eps, Y: region.Max.Y + eps, Z: region.Max.Z + eps}
	var polys []int
	if len(d.active.bvhNodes) > 0 {
		var stackBuf [64]int32
		stack := stackBuf[:1]
		stack[0] = 0
		for len(stack) > 0 {
			ni := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			node := &d.active.bvhNodes[ni]
			if !aabbOverlap(node.bmin, node.bmax, qmin, qmax) {
				continue
			}
			if node.count > 0 {
				end := node.start + node.count
				for k := node.start; k < end; k++ {
					pi := int(d.active.bvhPolys[k])
					p := &d.active.Polys[pi]
					if aabbOverlap(p.BoundsMin, p.BoundsMax, qmin, qmax) {
						polys = append(polys, pi)
					}
				}
				continue
			}
			stack = append(stack, node.left, node.right)
		}
		sort.Ints(polys)
	} else {
		for i := range d.active.Polys {
			p := &d.active.Polys[i]
			if len(p.Verts) == 0 {
				continue
			}
			if aabbOverlap(p.BoundsMin, p.BoundsMax, qmin, qmax) {
				polys = append(polys, i)
			}
		}
	}
	var segs [][2]Vec3
	for _, pi := range polys {
		segs = d.appendPolyBoundarySegments(pi, filter, segs)
	}
	return segs
}

func (d *DynamicNavMesh) appendPolyBoundarySegments(pIdx int, filter QueryFilter, dst [][2]Vec3) [][2]Vec3 {
	if pIdx < 0 || pIdx >= len(d.active.Polys) {
		return dst
	}
	p := &d.active.Polys[pIdx]
	if !filter.allows(p) {
		return dst
	}
	nv := len(p.Verts)
	for ei := 0; ei < nv; ei++ {
		nb := -1
		if ei < len(p.Neighbors) {
			nb = int(p.Neighbors[ei])
		}
		if nb >= 0 && nb < len(d.active.Polys) && filter.allows(&d.active.Polys[nb]) {
			continue
		}
		a := d.active.Verts[p.Verts[ei]]
		b := d.active.Verts[p.Verts[(ei+1)%nv]]
		dst = append(dst, [2]Vec3{a, b})
	}
	return dst
}

func mergeRegion(a, b DirtyRegion) DirtyRegion {
	return DirtyRegion{
		Min: Vec3{
			X: math.Min(a.Min.X, b.Min.X),
			Y: math.Min(a.Min.Y, b.Min.Y),
			Z: math.Min(a.Min.Z, b.Min.Z),
		},
		Max: Vec3{
			X: math.Max(a.Max.X, b.Max.X),
			Y: math.Max(a.Max.Y, b.Max.Y),
			Z: math.Max(a.Max.Z, b.Max.Z),
		},
	}
}

func (d *DynamicNavMesh) recordDirtyRegions(regions []DirtyRegion) {
	for _, r := range regions {
		merged := false
		for i := range d.dirtyRegions {
			if aabbOverlap(d.dirtyRegions[i].Min, d.dirtyRegions[i].Max, r.Min, r.Max) {
				d.dirtyRegions[i] = mergeRegion(d.dirtyRegions[i], r)
				merged = true
				break
			}
		}
		if merged {
			continue
		}
		if len(d.dirtyRegions) >= maxDirtyRegions {
			d.dirtyRegions[len(d.dirtyRegions)-1] = mergeRegion(d.dirtyRegions[len(d.dirtyRegions)-1], r)
		} else {
			d.dirtyRegions = append(d.dirtyRegions, r)
		}
	}
}

func (d *DynamicNavMesh) beginDirtyPolyTracking() {
	d.recordingDirtyPoly = true
	d.dirtyPolyList = d.dirtyPolyList[:0]
	d.dirtyPolyGen++
	if d.dirtyPolyGen == 0 {
		for i := range d.dirtyPolyStamp {
			d.dirtyPolyStamp[i] = 0
		}
		d.dirtyPolyGen = 1
	}
}

func (d *DynamicNavMesh) markDirtyActivePoly(pIdx int) {
	if !d.recordingDirtyPoly || pIdx < 0 {
		return
	}
	if pIdx >= len(d.dirtyPolyStamp) {
		grow := make([]int, pIdx+1-len(d.dirtyPolyStamp))
		d.dirtyPolyStamp = append(d.dirtyPolyStamp, grow...)
	}
	if d.dirtyPolyStamp[pIdx] == d.dirtyPolyGen {
		return
	}
	d.dirtyPolyStamp[pIdx] = d.dirtyPolyGen
	d.dirtyPolyList = append(d.dirtyPolyList, pIdx)
}

func (d *DynamicNavMesh) endDirtyPolyTracking(regions []DirtyRegion) {
	d.recordingDirtyPoly = false
	d.obsRev++
	polys := make([]int, len(d.dirtyPolyList))
	copy(polys, d.dirtyPolyList)
	sort.Ints(polys)
	regCopy := make([]DirtyRegion, len(regions))
	copy(regCopy, regions)

	d.dirtyHistory = append(d.dirtyHistory, dirtyHistoryEntry{
		rev:         d.obsRev,
		regions:     regCopy,
		activePolys: polys,
	})
	if len(d.dirtyHistory) > maxDirtyHistory {
		drop := len(d.dirtyHistory) - maxDirtyHistory
		d.dirtyHistory = append(d.dirtyHistory[:0], d.dirtyHistory[drop:]...)
		d.historyStartRev = d.dirtyHistory[0].rev - 1
	}
	d.recordDirtyRegions(regions)
}

// collectDirtyPolysSince gathers deduplicated, sorted active polygon IDs and
// dirty region count changed in revisions (sinceRev, d.obsRev]. Returns ok=false
// when the caller must fall back to a full boundary rebuild.
func (d *DynamicNavMesh) collectDirtyPolysSince(sinceRev uint64) (polys []int, regionCount int, ok bool) {
	if d == nil || sinceRev < d.historyStartRev || sinceRev > d.obsRev {
		return nil, 0, false
	}
	if sinceRev == d.obsRev {
		return nil, 0, true
	}
	d.dirtyPolyGen++
	if d.dirtyPolyGen == 0 {
		for i := range d.dirtyPolyStamp {
			d.dirtyPolyStamp[i] = 0
		}
		d.dirtyPolyGen = 1
	}
	for i := range d.dirtyHistory {
		entry := &d.dirtyHistory[i]
		if entry.rev <= sinceRev {
			continue
		}
		regionCount += len(entry.regions)
		for _, pIdx := range entry.activePolys {
			if pIdx < 0 {
				continue
			}
			if pIdx >= len(d.dirtyPolyStamp) {
				grow := make([]int, pIdx+1-len(d.dirtyPolyStamp))
				d.dirtyPolyStamp = append(d.dirtyPolyStamp, grow...)
			}
			if d.dirtyPolyStamp[pIdx] == d.dirtyPolyGen {
				continue
			}
			d.dirtyPolyStamp[pIdx] = d.dirtyPolyGen
			polys = append(polys, pIdx)
		}
	}
	sort.Ints(polys)
	return polys, regionCount, true
}

func (d *DynamicNavMesh) buildObstacleEntry(obs Obstacle) obstacleEntry {
	margin := obs.Margin
	if margin <= 0 && d.base != nil {
		margin = d.base.AgentRadius
	}
	if margin < 0 {
		margin = 0
	}
	var fp []Vec3
	var minY, maxY float64
	if obs.Kind == ObstacleCylinder {
		segs := obs.Segments
		if segs < 6 {
			segs = 8
		}
		r := math.Abs(obs.Radius) + margin
		hh := math.Abs(obs.Height) * 0.5
		if hh <= 0 {
			hh = 1.0
		}
		minY = obs.Center.Y - hh
		maxY = obs.Center.Y + hh
		fp = make([]Vec3, segs)
		// Circumscribed polygon radius ensures the full cylinder + margin is covered.
		polyR := r / det.Cos(math.Pi/float64(segs))
		for i := 0; i < segs; i++ {
			ang := (2.0 * math.Pi * float64(i)) / float64(segs)
			fp[i] = Vec3{
				X: obs.Center.X + float64(polyR*det.Cos(ang)),
				Y: obs.Center.Y,
				Z: obs.Center.Z + float64(polyR*det.Sin(ang)),
			}
		}
	} else {
		hx := math.Abs(obs.HalfExtents.X) + margin
		hy := math.Abs(obs.HalfExtents.Y)
		hz := math.Abs(obs.HalfExtents.Z) + margin
		if hy <= 0 {
			hy = 1.0
		}
		minY = obs.Center.Y - hy
		maxY = obs.Center.Y + hy
		c, s := det.Cos(obs.Yaw), det.Sin(obs.Yaw)
		local := [4][2]float64{{-hx, -hz}, {hx, -hz}, {hx, hz}, {-hx, hz}}
		fp = make([]Vec3, 4)
		for i, pt := range local {
			rx := float64(pt[0]*c) - float64(pt[1]*s)
			rz := float64(pt[0]*s) + float64(pt[1]*c)
			fp[i] = Vec3{X: obs.Center.X + rx, Y: obs.Center.Y, Z: obs.Center.Z + rz}
		}
	}
	// Ensure consistent CCW orientation in (X, Z) so outward normals are well-defined.
	if polySignedAreaXZ(fp) < 0 {
		for i, j := 0, len(fp)-1; i < j; i, j = i+1, j-1 {
			fp[i], fp[j] = fp[j], fp[i]
		}
	}
	bmin := Vec3{X: math.Inf(1), Y: minY, Z: math.Inf(1)}
	bmax := Vec3{X: math.Inf(-1), Y: maxY, Z: math.Inf(-1)}
	for _, v := range fp {
		if v.X < bmin.X {
			bmin.X = v.X
		}
		if v.Z < bmin.Z {
			bmin.Z = v.Z
		}
		if v.X > bmax.X {
			bmax.X = v.X
		}
		if v.Z > bmax.Z {
			bmax.Z = v.Z
		}
	}
	return obstacleEntry{obs: obs, footprint: fp, bmin: bmin, bmax: bmax}
}

func (d *DynamicNavMesh) queryBaseBVH(qmin, qmax Vec3, exclude int) []int {
	if d.base == nil || len(d.base.bvhNodes) == 0 {
		return nil
	}
	var out []int
	var stackBuf [64]int32
	stack := stackBuf[:1]
	stack[0] = 0
	for len(stack) > 0 {
		ni := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		node := &d.base.bvhNodes[ni]
		if !aabbOverlap(node.bmin, node.bmax, qmin, qmax) {
			continue
		}
		if node.count > 0 {
			end := node.start + node.count
			for k := node.start; k < end; k++ {
				pi := int(d.base.bvhPolys[k])
				if pi == exclude {
					continue
				}
				p := &d.base.Polys[pi]
				if aabbOverlap(p.BoundsMin, p.BoundsMax, qmin, qmax) {
					out = append(out, pi)
				}
			}
			continue
		}
		stack = append(stack, node.left, node.right)
	}
	sort.Ints(out)
	return out
}

func (d *DynamicNavMesh) collectOverlappingBaseIDs(bmin, bmax Vec3, existing []int) []int {
	if len(d.baseStates) == 0 {
		return existing
	}
	agentH := 0.0
	if d.base != nil {
		agentH = d.base.AgentHeight
	}
	qmin := Vec3{X: bmin.X, Y: bmin.Y - agentH, Z: bmin.Z}
	qmax := bmax

	var hits []int
	if d.base != nil && len(d.base.bvhNodes) > 0 {
		hits = d.queryBaseBVH(qmin, qmax, -1)
	} else {
		for i := range d.baseStates {
			bs := &d.baseStates[i]
			if bs.poly.BoundsMax.X < bmin.X || bs.poly.BoundsMin.X > bmax.X ||
				bs.poly.BoundsMax.Z < bmin.Z || bs.poly.BoundsMin.Z > bmax.Z {
				continue
			}
			if bmax.Y < bs.minY || bmin.Y > bs.maxY+agentH {
				continue
			}
			hits = append(hits, i)
		}
	}

	if len(existing) == 0 {
		return hits
	}
	// Merge sorted slices deterministically without duplicates.
	merged := make([]int, 0, len(existing)+len(hits))
	i, j := 0, 0
	for i < len(existing) && j < len(hits) {
		if existing[i] < hits[j] {
			merged = append(merged, existing[i])
			i++
		} else if hits[j] < existing[i] {
			merged = append(merged, hits[j])
			j++
		} else {
			merged = append(merged, existing[i])
			i++
			j++
		}
	}
	merged = append(merged, existing[i:]...)
	merged = append(merged, hits[j:]...)
	return merged
}

func (d *DynamicNavMesh) rebuildDirtyIDs(dirtyIDs []int, regions ...DirtyRegion) {
	dirtyCount := len(dirtyIDs)
	if dirtyCount == 0 {
		d.refreshActiveOffMeshLinks()
		d.stats.DirtyBasePolys = 0
		d.stats.RebuiltPolys = 0
		d.stats.ActiveObstacles = len(d.obstacles)
		d.stats.DirtyRegionCount = len(d.dirtyRegions)
		return
	}

	trackDirty := d.obsRev > 0
	if trackDirty {
		d.beginDirtyPolyTracking()
	}

	// Re-carve only dirty base polygons, and collect the local affected set
	// (dirty + touching 1-ring base polygons) to update in-place on d.active.
	d.affectedGen++
	if d.affectedGen == 0 {
		for i := range d.affectedStamp {
			d.affectedStamp[i] = 0
		}
		d.affectedGen = 1
	}
	gen := d.affectedGen
	affectedIDs := make([]int, 0, dirtyCount*4)
	rebuiltCount := 0

	for _, bi := range dirtyIDs {
		bs := &d.baseStates[bi]
		carved := d.carveBasePoly(bs)
		bs.carvedVerts = carved
		rebuiltCount += len(carved)
		if d.affectedStamp[bi] != gen {
			d.affectedStamp[bi] = gen
			affectedIDs = append(affectedIDs, bi)
		}
		for _, nb := range bs.touching {
			if d.affectedStamp[nb] != gen {
				d.affectedStamp[nb] = gen
				affectedIDs = append(affectedIDs, nb)
			}
		}
	}
	sort.Ints(affectedIDs)

	// 1. Retire existing active polygons owned by affectedIDs in-place.
	for _, bi := range affectedIDs {
		bs := &d.baseStates[bi]
		for _, pIdx := range bs.activeIDs {
			d.retireActivePoly(pIdx)
		}
		bs.activeIDs = bs.activeIDs[:0]
	}

	// Keep freePolySlots deterministic (pop smallest slot indices first).
	if len(d.freePolySlots) > 1 {
		sort.Slice(d.freePolySlots, func(i, j int) bool {
			return d.freePolySlots[i] > d.freePolySlots[j]
		})
	}
	if len(d.freeVertSlots) > 1 {
		sort.Slice(d.freeVertSlots, func(i, j int) bool {
			return d.freeVertSlots[i] > d.freeVertSlots[j]
		})
	}

	// 2. Insert carved polygons for affectedIDs into recycled/new slots on d.active.
	for _, bi := range affectedIDs {
		bs := &d.baseStates[bi]
		for _, vs := range bs.carvedVerts {
			if len(vs) < 3 {
				continue
			}
			vids := make([]int32, len(vs))
			for k, v := range vs {
				vids[k] = d.internActiveVert(v)
			}
			pIdx := d.allocPolySlot()
			p := &d.active.Polys[pIdx]
			p.Verts = vids
			p.Area = bs.poly.Area
			p.Flags = bs.poly.Flags
			p.MinClearanceHeight = bs.poly.MinClearanceHeight
			d.computePolyBounds(p)
			d.registerPolyEdges(pIdx)
			bs.activeIDs = append(bs.activeIDs, pIdx)
		}
	}

	// 3. Split any T-junctions locally across affectedIDs using the O(1) XZ vertex grid.
	d.splitLocalTJunctions(affectedIDs)

	// 4. Rebuild BVH & rebind OffMeshLinks on d.active.
	d.active.BuildBVH()
	d.refreshActiveOffMeshLinks()

	if trackDirty {
		d.endDirtyPolyTracking(regions)
	}

	d.stats.DirtyBasePolys = dirtyCount
	d.stats.RebuiltPolys = rebuiltCount
	d.stats.TotalCarves++
	d.stats.ActiveObstacles = len(d.obstacles)
	d.stats.DirtyRegionCount = len(d.dirtyRegions)
}

func (d *DynamicNavMesh) refreshActiveOffMeshLinks() {
	if d == nil || d.active == nil || len(d.active.OffMeshLinks) == 0 {
		return
	}
	d.active.BindOffMeshLinks()
	if len(d.obstacles) == 0 {
		return
	}
	for i := range d.active.OffMeshLinks {
		l := &d.active.OffMeshLinks[i]
		if d.pointBlockedByObstacle(l.Start) {
			l.StartPoly = -1
		}
		if d.pointBlockedByObstacle(l.End) {
			l.EndPoly = -1
		}
	}
}

func (d *DynamicNavMesh) pointBlockedByObstacle(pt Vec3) bool {
	agentH := 0.0
	if d.base != nil {
		agentH = d.base.AgentHeight
	}
	for i := range d.obstacles {
		entry := &d.obstacles[i]
		if pt.X < entry.bmin.X-1e-6 || pt.X > entry.bmax.X+1e-6 ||
			pt.Z < entry.bmin.Z-1e-6 || pt.Z > entry.bmax.Z+1e-6 {
			continue
		}
		if entry.bmax.Y < pt.Y-1e-4 || entry.bmin.Y > pt.Y+agentH+1e-4 {
			continue
		}
		if pointInConvexXZ(pt, entry.footprint) {
			return true
		}
	}
	return false
}

func pointInConvexXZ(pt Vec3, poly []Vec3) bool {
	if len(poly) < 3 {
		return false
	}
	for i := range poly {
		a := poly[i]
		b := poly[(i+1)%len(poly)]
		cross := float64((b.X-a.X)*(pt.Z-a.Z)) - float64((b.Z-a.Z)*(pt.X-a.X))
		if cross < -1e-6 {
			return false
		}
	}
	return true
}

func (d *DynamicNavMesh) allocPolySlot() int {
	if n := len(d.freePolySlots); n > 0 {
		idx := d.freePolySlots[n-1]
		d.freePolySlots = d.freePolySlots[:n-1]
		return idx
	}
	idx := len(d.active.Polys)
	d.active.Polys = append(d.active.Polys, Poly{})
	return idx
}

func (d *DynamicNavMesh) retireActivePoly(pIdx int) {
	if pIdx < 0 || pIdx >= len(d.active.Polys) {
		return
	}
	p := &d.active.Polys[pIdx]
	if len(p.Verts) == 0 {
		return
	}
	d.unregisterPolyEdges(pIdx)
	for _, vi := range p.Verts {
		d.releaseActiveVert(vi)
	}
	*p = Poly{}
	d.freePolySlots = append(d.freePolySlots, pIdx)
}

func (d *DynamicNavMesh) vertCell(v Vec3) xzCellKey {
	return xzCellKey{
		x: int32(math.Floor(v.X / d.gridCellSize)),
		z: int32(math.Floor(v.Z / d.gridCellSize)),
	}
}

func (d *DynamicNavMesh) internActiveVert(v Vec3) int32 {
	q := quantizeVert(v)
	if idx, ok := d.vertIdx[q]; ok {
		d.vertRefs[idx]++
		return idx
	}
	var idx int32
	if n := len(d.freeVertSlots); n > 0 {
		idx = d.freeVertSlots[n-1]
		d.freeVertSlots = d.freeVertSlots[:n-1]
		d.active.Verts[idx] = v
		d.vertRefs[idx] = 1
	} else {
		idx = int32(len(d.active.Verts))
		d.active.Verts = append(d.active.Verts, v)
		d.vertRefs = append(d.vertRefs, 1)
		d.vertGridNext = append(d.vertGridNext, -1)
		d.vertGridCell = append(d.vertGridCell, xzCellKey{})
		d.vertStamp = append(d.vertStamp, 0)
	}
	d.vertIdx[q] = idx
	cell := d.vertCell(v)
	d.vertGridCell[idx] = cell
	head, ok := d.vertGridHead[cell]
	if !ok {
		head = -1
	}
	d.vertGridNext[idx] = head
	d.vertGridHead[cell] = idx
	return idx
}

func (d *DynamicNavMesh) releaseActiveVert(vi int32) {
	if vi < 0 || int(vi) >= len(d.vertRefs) {
		return
	}
	d.vertRefs[vi]--
	if d.vertRefs[vi] > 0 {
		return
	}
	d.vertRefs[vi] = 0
	q := quantizeVert(d.active.Verts[vi])
	delete(d.vertIdx, q)

	cell := d.vertGridCell[vi]
	if head, ok := d.vertGridHead[cell]; ok {
		prev := int32(-1)
		cur := head
		for cur >= 0 {
			if cur == vi {
				nxt := d.vertGridNext[cur]
				if prev < 0 {
					if nxt < 0 {
						delete(d.vertGridHead, cell)
					} else {
						d.vertGridHead[cell] = nxt
					}
				} else {
					d.vertGridNext[prev] = nxt
				}
				break
			}
			prev = cur
			cur = d.vertGridNext[cur]
		}
	}
	d.vertGridNext[vi] = -1
	d.freeVertSlots = append(d.freeVertSlots, vi)
}

func (d *DynamicNavMesh) computePolyBounds(p *Poly) {
	nv := len(p.Verts)
	if nv == 0 {
		return
	}
	if len(p.Neighbors) != nv {
		p.Neighbors = make([]int32, nv)
	}
	for i := range p.Neighbors {
		p.Neighbors[i] = -1
	}
	v0 := d.active.Verts[p.Verts[0]]
	bmin, bmax := v0, v0
	sum := Vec3{}
	for _, vi := range p.Verts {
		v := d.active.Verts[vi]
		sum = sum.Add(v)
		if v.X < bmin.X {
			bmin.X = v.X
		}
		if v.Y < bmin.Y {
			bmin.Y = v.Y
		}
		if v.Z < bmin.Z {
			bmin.Z = v.Z
		}
		if v.X > bmax.X {
			bmax.X = v.X
		}
		if v.Y > bmax.Y {
			bmax.Y = v.Y
		}
		if v.Z > bmax.Z {
			bmax.Z = v.Z
		}
	}
	p.BoundsMin = bmin
	p.BoundsMax = bmax
	p.Center = sum.Mul(1.0 / float64(nv))
}

func makeUndirectedEdgeKey(a, b int32) edgeKey {
	if a > b {
		return edgeKey{a: b, b: a}
	}
	return edgeKey{a: a, b: b}
}

func (d *DynamicNavMesh) registerPolyEdges(pIdx int) {
	d.markDirtyActivePoly(pIdx)
	p := &d.active.Polys[pIdx]
	nv := len(p.Verts)
	if len(p.Neighbors) != nv {
		p.Neighbors = make([]int32, nv)
	}
	for ei := 0; ei < nv; ei++ {
		p.Neighbors[ei] = -1
		va := p.Verts[ei]
		vb := p.Verts[(ei+1)%nv]
		if va == vb {
			continue
		}
		key := makeUndirectedEdgeKey(va, vb)
		pair, exists := d.edgePairs[key]
		if !exists {
			pair = activeEdgePair{
				a: activeEdgeSlot{poly: int32(pIdx), edge: int32(ei)},
				b: activeEdgeSlot{poly: -1, edge: -1},
			}
			d.edgePairs[key] = pair
			continue
		}
		if pair.a.poly < 0 {
			pair.a = activeEdgeSlot{poly: int32(pIdx), edge: int32(ei)}
			if pair.b.poly >= 0 && int(pair.b.poly) != pIdx {
				p.Neighbors[ei] = pair.b.poly
				d.active.Polys[pair.b.poly].Neighbors[pair.b.edge] = int32(pIdx)
				d.markDirtyActivePoly(int(pair.b.poly))
			}
			d.edgePairs[key] = pair
		} else if pair.b.poly < 0 && int(pair.a.poly) != pIdx {
			pair.b = activeEdgeSlot{poly: int32(pIdx), edge: int32(ei)}
			p.Neighbors[ei] = pair.a.poly
			d.active.Polys[pair.a.poly].Neighbors[pair.a.edge] = int32(pIdx)
			d.markDirtyActivePoly(int(pair.a.poly))
			d.edgePairs[key] = pair
		}
	}
}

func (d *DynamicNavMesh) unregisterPolyEdges(pIdx int) {
	d.markDirtyActivePoly(pIdx)
	p := &d.active.Polys[pIdx]
	nv := len(p.Verts)
	for ei := 0; ei < nv; ei++ {
		va := p.Verts[ei]
		vb := p.Verts[(ei+1)%nv]
		if va == vb {
			continue
		}
		key := makeUndirectedEdgeKey(va, vb)
		pair, exists := d.edgePairs[key]
		if !exists {
			continue
		}
		if pair.a.poly == int32(pIdx) && pair.a.edge == int32(ei) {
			pair.a = activeEdgeSlot{poly: -1, edge: -1}
			if pair.b.poly >= 0 {
				d.active.Polys[pair.b.poly].Neighbors[pair.b.edge] = -1
				d.markDirtyActivePoly(int(pair.b.poly))
			}
		} else if pair.b.poly == int32(pIdx) && pair.b.edge == int32(ei) {
			pair.b = activeEdgeSlot{poly: -1, edge: -1}
			if pair.a.poly >= 0 {
				d.active.Polys[pair.a.poly].Neighbors[pair.a.edge] = -1
				d.markDirtyActivePoly(int(pair.a.poly))
			}
		}
		if pair.a.poly < 0 && pair.b.poly < 0 {
			delete(d.edgePairs, key)
		} else {
			d.edgePairs[key] = pair
		}
	}
}

func (d *DynamicNavMesh) splitLocalTJunctions(affectedIDs []int) {
	type insertion struct {
		t    float64
		vIdx int32
	}
	for _, bi := range affectedIDs {
		for _, pIdx := range d.baseStates[bi].activeIDs {
			p := &d.active.Polys[pIdx]
			nv := len(p.Verts)
			if nv < 3 {
				continue
			}
			var nextVerts []int32
			changed := false
			for ei := 0; ei < nv; ei++ {
				vaIdx := p.Verts[ei]
				vbIdx := p.Verts[(ei+1)%nv]
				nextVerts = append(nextVerts, vaIdx)
				if ei < len(p.Neighbors) && p.Neighbors[ei] >= 0 {
					continue
				}
				va := d.active.Verts[vaIdx]
				vb := d.active.Verts[vbIdx]
				edge := vb.Sub(va)
				edgeLen2 := float64(edge.X*edge.X) + float64(edge.Z*edge.Z)
				if edgeLen2 <= 1e-10 {
					continue
				}

				d.vertStampGen++
				if d.vertStampGen == 0 {
					for i := range d.vertStamp {
						d.vertStamp[i] = 0
					}
					d.vertStampGen = 1
				}
				stamp := d.vertStampGen
				d.vertStamp[vaIdx] = stamp
				d.vertStamp[vbIdx] = stamp

				var ins []insertion
				testCell := func(cx, cz int32) {
					head, ok := d.vertGridHead[xzCellKey{x: cx, z: cz}]
					if !ok {
						return
					}
					for vi := head; vi >= 0; vi = d.vertGridNext[vi] {
						if d.vertStamp[vi] == stamp {
							continue
						}
						d.vertStamp[vi] = stamp
						v := d.active.Verts[vi]
						dx := v.X - va.X
						dz := v.Z - va.Z
						t := (float64(dx*edge.X) + float64(dz*edge.Z)) / edgeLen2
						if t <= 1e-5 || t >= 1-1e-5 {
							continue
						}
						// Compare height against the edge interpolated at t,
						// not the endpoints: a vertex on a sloping edge can
						// be far from both endpoint heights.
						interpY := va.Y + float64(t*edge.Y)
						if math.Abs(v.Y-interpY) > 0.25 {
							continue
						}
						projX := va.X + float64(t*edge.X)
						projZ := va.Z + float64(t*edge.Z)
						dist2 := float64((v.X-projX)*(v.X-projX)) + float64((v.Z-projZ)*(v.Z-projZ))
						if dist2 <= 1e-8 {
							ins = append(ins, insertion{t: t, vIdx: vi})
						}
					}
				}

				minX := math.Min(va.X, vb.X) - 1e-2
				maxX := math.Max(va.X, vb.X) + 1e-2
				minZ := math.Min(va.Z, vb.Z) - 1e-2
				maxZ := math.Max(va.Z, vb.Z) + 1e-2
				gx0 := int32(math.Floor(minX / d.gridCellSize))
				gx1 := int32(math.Floor(maxX / d.gridCellSize))
				gz0 := int32(math.Floor(minZ / d.gridCellSize))
				gz1 := int32(math.Floor(maxZ / d.gridCellSize))
				if int64(gx1-gx0+1)*int64(gz1-gz0+1) <= 64 {
					for cz := gz0; cz <= gz1; cz++ {
						for cx := gx0; cx <= gx1; cx++ {
							testCell(cx, cz)
						}
					}
				} else {
					edgeLen := math.Sqrt(edgeLen2)
					steps := int(math.Ceil(edgeLen/(d.gridCellSize*0.5))) + 1
					for s := 0; s <= steps; s++ {
						t := float64(s) / float64(steps)
						px := va.X + float64(t*edge.X)
						pz := va.Z + float64(t*edge.Z)
						cx := int32(math.Floor(px / d.gridCellSize))
						cz := int32(math.Floor(pz / d.gridCellSize))
						for dz := int32(-1); dz <= 1; dz++ {
							for dx := int32(-1); dx <= 1; dx++ {
								testCell(cx+dx, cz+dz)
							}
						}
					}
				}

				if len(ins) > 0 {
					sort.Slice(ins, func(i, j int) bool {
						if ins[i].t != ins[j].t {
							return ins[i].t < ins[j].t
						}
						return ins[i].vIdx < ins[j].vIdx
					})
					for _, item := range ins {
						nextVerts = append(nextVerts, item.vIdx)
					}
					changed = true
				}
			}
			if changed {
				d.unregisterPolyEdges(pIdx)
				// Increment refcount on newly inserted vertices.
				for _, vi := range nextVerts {
					d.vertRefs[vi]++
				}
				for _, vi := range p.Verts {
					d.vertRefs[vi]--
				}
				p.Verts = nextVerts
				d.computePolyBounds(p)
				d.registerPolyEdges(pIdx)
			}
		}
	}
}

func (d *DynamicNavMesh) carveBasePoly(bs *basePolyState) [][]Vec3 {
	if len(bs.verts) < 3 {
		return nil
	}
	agentH := 0.0
	if d.base != nil {
		agentH = d.base.AgentHeight
	}
	work := [][]Vec3{append([]Vec3(nil), bs.verts...)}
	for oi := range d.obstacles {
		ob := &d.obstacles[oi]
		if bs.poly.BoundsMax.X < ob.bmin.X || bs.poly.BoundsMin.X > ob.bmax.X ||
			bs.poly.BoundsMax.Z < ob.bmin.Z || bs.poly.BoundsMin.Z > ob.bmax.Z {
			continue
		}
		if ob.bmax.Y < bs.minY || ob.bmin.Y > bs.maxY+agentH {
			continue
		}
		var next [][]Vec3
		for _, poly := range work {
			pieces := subtractConvexPolyXZ(poly, ob.footprint, bs)
			next = append(next, pieces...)
		}
		work = next
		if len(work) == 0 {
			break
		}
	}
	return work
}

// subtractConvexPolyXZ subtracts convex polygon clipPoly (CCW in XZ) from
// convex subject polygon, returning convex non-overlapping pieces covering
// subject \ clipPoly.
func subtractConvexPolyXZ(subject, clipPoly []Vec3, bs *basePolyState) [][]Vec3 {
	if len(subject) < 3 || len(clipPoly) < 3 {
		return [][]Vec3{subject}
	}
	var out [][]Vec3
	rem := subject
	nc := len(clipPoly)
	for i := 0; i < nc; i++ {
		a := clipPoly[i]
		b := clipPoly[(i+1)%nc]
		// For CCW clipPoly in (X, Z), the interior lies on the LEFT of a->b
		// (triArea2DXZ(a, b, p) > 0) and the exterior lies on the RIGHT (< 0).
		outside, inside := splitPolyByEdgeXZ(rem, a, b, bs)
		if len(outside) >= 3 && math.Abs(polySignedAreaXZ(outside)) > 1e-6 {
			out = append(out, outside)
		}
		if len(inside) < 3 || math.Abs(polySignedAreaXZ(inside)) <= 1e-6 {
			rem = nil
			break
		}
		rem = inside
	}
	if len(rem) == 0 && len(out) == 0 {
		return nil
	}
	// If subject didn't overlap clipPoly at all, out contains the pieces from
	// the outside half-spaces cleanly; check if rem was discarded (covered by clipPoly).
	return out
}

func splitPolyByEdgeXZ(poly []Vec3, a, b Vec3, bs *basePolyState) (outside, inside []Vec3) {
	n := len(poly)
	if n < 3 {
		return nil, nil
	}
	const eps = 1e-8
	for i := 0; i < n; i++ {
		cur := poly[i]
		nxt := poly[(i+1)%n]
		dCur := triArea2DXZ(a, b, cur)
		dNxt := triArea2DXZ(a, b, nxt)

		curIn := dCur >= -eps
		nxtIn := dNxt >= -eps
		curOut := dCur <= eps
		nxtOut := dNxt <= eps

		if curIn {
			inside = append(inside, cur)
		}
		if curOut {
			outside = append(outside, cur)
		}

		if (dCur > eps && dNxt < -eps) || (dCur < -eps && dNxt > eps) {
			t := dCur / (dCur - dNxt)
			if t < 0 {
				t = 0
			} else if t > 1 {
				t = 1
			}
			inter := LerpVec3(cur, nxt, t)
			inter.Y = bs.evalY(inter)
			inside = append(inside, inter)
			outside = append(outside, inter)
		}
		_ = nxtIn
		_ = nxtOut
	}
	outside = dedupPolyVertsXZ(outside)
	inside = dedupPolyVertsXZ(inside)
	return outside, inside
}

func dedupPolyVertsXZ(pts []Vec3) []Vec3 {
	if len(pts) < 2 {
		return pts
	}
	out := make([]Vec3, 0, len(pts))
	for _, p := range pts {
		if len(out) > 0 && eqXZ(out[len(out)-1], p) {
			continue
		}
		out = append(out, p)
	}
	if len(out) > 1 && eqXZ(out[0], out[len(out)-1]) {
		out = out[:len(out)-1]
	}
	return out
}

func polySignedAreaXZ(pts []Vec3) float64 {
	if len(pts) < 3 {
		return 0
	}
	sum := 0.0
	for i := 0; i < len(pts); i++ {
		a := pts[i]
		b := pts[(i+1)%len(pts)]
		sum += float64(a.X*b.Z) - float64(b.X*a.Z)
	}
	return 0.5 * sum
}

func fitPolyPlane(verts []Vec3) (Vec3, float64, bool) {
	if len(verts) < 3 {
		return Vec3{Y: 1}, 0, false
	}
	v0 := verts[0]
	for i := 1; i+1 < len(verts); i++ {
		e1 := verts[i].Sub(v0)
		e2 := verts[i+1].Sub(v0)
		n := Vec3{
			X: float64(e1.Y*e2.Z) - float64(e1.Z*e2.Y),
			Y: float64(e1.Z*e2.X) - float64(e1.X*e2.Z),
			Z: float64(e1.X*e2.Y) - float64(e1.Y*e2.X),
		}
		if math.Abs(n.Y) > 1e-7 {
			l := n.Len()
			n = n.Mul(1.0 / l)
			return n, n.Dot(v0), true
		}
	}
	return Vec3{Y: 1}, v0.Y, false
}

func (bs *basePolyState) evalY(p Vec3) float64 {
	if bs.hasPlane && math.Abs(bs.normal.Y) > 1e-7 {
		return (bs.planeD - float64(bs.normal.X*p.X) - float64(bs.normal.Z*p.Z)) / bs.normal.Y
	}
	return p.Y
}

func cloneNavMesh(m *NavMesh) *NavMesh {
	out := *m
	out.Verts = append([]Vec3(nil), m.Verts...)
	out.Polys = make([]Poly, len(m.Polys))
	for i, p := range m.Polys {
		cp := p
		cp.Verts = append([]int32(nil), p.Verts...)
		cp.Neighbors = append([]int32(nil), p.Neighbors...)
		out.Polys[i] = cp
	}
	out.OffMeshLinks = append([]OffMeshLink(nil), m.OffMeshLinks...)
	out.bvhNodes = nil
	out.bvhPolys = nil
	out.bvhPolyCount = 0
	return &out
}
