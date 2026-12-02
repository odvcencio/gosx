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
	DirtyBasePolys  int
	RebuiltPolys    int
	TotalCarves     int
	ActiveObstacles int
}

type basePolyState struct {
	poly        Poly
	verts       []Vec3
	carvedVerts [][]Vec3
	activeIDs   []int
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

// DynamicNavMesh wraps an immutable base NavMesh and incrementally carves only
// the regions/polygons affected by runtime box or cylinder obstacles.
type DynamicNavMesh struct {
	base       *NavMesh
	active     *NavMesh
	baseStates []basePolyState
	obstacles  []obstacleEntry
	nextID     uint64
	stats      CarveStats
}

// NewDynamicNavMesh constructs an incremental carving navmesh around base.
func NewDynamicNavMesh(base *NavMesh) *DynamicNavMesh {
	d := &DynamicNavMesh{nextID: 1}
	if base == nil {
		d.base = &NavMesh{}
		d.active = &NavMesh{}
		return d
	}
	d.base = cloneNavMesh(base)
	if len(d.base.Polys) > 0 {
		d.base.RecomputeBoundsAndAdjacency()
	}
	d.baseStates = make([]basePolyState, len(d.base.Polys))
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
	}
	dirty := make([]bool, len(d.baseStates))
	for i := range dirty {
		dirty[i] = true
	}
	d.rebuildDirty(dirty)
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
	dirty := d.markOverlapping(entry.bmin, entry.bmax, nil)
	d.rebuildDirty(dirty)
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
	dirty := d.markOverlapping(oldMin, oldMax, nil)
	dirty = d.markOverlapping(entry.bmin, entry.bmax, dirty)
	d.rebuildDirty(dirty)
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
	dirty := d.markOverlapping(oldMin, oldMax, nil)
	d.rebuildDirty(dirty)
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
		p := &d.active.Polys[i]
		if !filter.allows(p) {
			continue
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
			segs = append(segs, [2]Vec3{a, b})
		}
	}
	return segs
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

func (d *DynamicNavMesh) markOverlapping(bmin, bmax Vec3, dirty []bool) []bool {
	if dirty == nil {
		dirty = make([]bool, len(d.baseStates))
	}
	agentH := 0.0
	if d.base != nil {
		agentH = d.base.AgentHeight
	}
	for i := range d.baseStates {
		bs := &d.baseStates[i]
		if bs.poly.BoundsMax.X < bmin.X || bs.poly.BoundsMin.X > bmax.X ||
			bs.poly.BoundsMax.Z < bmin.Z || bs.poly.BoundsMin.Z > bmax.Z {
			continue
		}
		if bmax.Y < bs.minY || bmin.Y > bs.maxY+agentH {
			continue
		}
		dirty[i] = true
	}
	return dirty
}

func (d *DynamicNavMesh) rebuildDirty(dirty []bool) {
	dirtyCount := 0
	rebuiltCount := 0
	for _, flag := range dirty {
		if flag {
			dirtyCount++
		}
	}
	if dirtyCount == 0 {
		d.stats.DirtyBasePolys = 0
		d.stats.RebuiltPolys = 0
		d.stats.ActiveObstacles = len(d.obstacles)
		return
	}

	// Preserve carved polygons for unaffected base polygons, and re-carve only dirty ones.
	type polyRecord struct {
		baseIdx int
		verts   []Vec3
		proto   Poly
	}
	var records []polyRecord
	for bi := range d.baseStates {
		bs := &d.baseStates[bi]
		if !dirty[bi] && d.active != nil && len(bs.carvedVerts) > 0 {
			for _, vs := range bs.carvedVerts {
				records = append(records, polyRecord{baseIdx: bi, verts: append([]Vec3(nil), vs...), proto: bs.poly})
			}
			continue
		}

		carved := d.carveBasePoly(bs)
		bs.carvedVerts = make([][]Vec3, len(carved))
		for ci, vs := range carved {
			bs.carvedVerts[ci] = append([]Vec3(nil), vs...)
		}
		rebuiltCount += len(carved)
		for _, vs := range carved {
			records = append(records, polyRecord{baseIdx: bi, verts: vs, proto: bs.poly})
		}
	}

	// Build vertex table deterministically and split T-junction edges on adjacent
	// polygons so shared portal edges match vertex-for-vertex for A* & funnel.
	mesh := &NavMesh{
		Version:       d.base.Version,
		CellSize:      d.base.CellSize,
		CellHeight:    d.base.CellHeight,
		AgentRadius:   d.base.AgentRadius,
		AgentHeight:   d.base.AgentHeight,
		AgentMaxClimb: d.base.AgentMaxClimb,
		BoundsMin:     d.base.BoundsMin,
		BoundsMax:     d.base.BoundsMax,
	}
	vertIdx := make(map[quantizedVert]int32, len(records)*4)
	internVert := func(v Vec3) int32 {
		q := quantizeVert(v)
		if idx, ok := vertIdx[q]; ok {
			return idx
		}
		idx := int32(len(mesh.Verts))
		vertIdx[q] = idx
		mesh.Verts = append(mesh.Verts, v)
		return idx
	}

	for bi := range d.baseStates {
		d.baseStates[bi].activeIDs = d.baseStates[bi].activeIDs[:0]
	}

	for ri := range records {
		rec := &records[ri]
		if len(rec.verts) < 3 {
			continue
		}
		vids := make([]int32, len(rec.verts))
		for k, v := range rec.verts {
			vids[k] = internVert(v)
		}
		p := Poly{
			Verts:              vids,
			Area:               rec.proto.Area,
			Flags:              rec.proto.Flags,
			MinClearanceHeight: rec.proto.MinClearanceHeight,
		}
		activeIdx := len(mesh.Polys)
		mesh.Polys = append(mesh.Polys, p)
		d.baseStates[rec.baseIdx].activeIDs = append(d.baseStates[rec.baseIdx].activeIDs, activeIdx)
	}

	mesh.RecomputeBoundsAndAdjacency()
	splitTJunctionsAndRelink(mesh)

	d.active = mesh
	d.stats.DirtyBasePolys = dirtyCount
	d.stats.RebuiltPolys = rebuiltCount
	d.stats.TotalCarves++
	d.stats.ActiveObstacles = len(d.obstacles)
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

type quantizedVert struct {
	x, y, z int64
}

func quantizeVert(v Vec3) quantizedVert {
	return quantizedVert{
		x: int64(math.Round(float64(v.X * 1e5))),
		y: int64(math.Round(float64(v.Y * 1e5))),
		z: int64(math.Round(float64(v.Z * 1e5))),
	}
}

// splitTJunctionsAndRelink inserts boundary vertices lying strictly inside
// another polygon's boundary edge so T-junctions become proper shared portals.
func splitTJunctionsAndRelink(m *NavMesh) {
	if m == nil || len(m.Polys) == 0 {
		return
	}
	type insertion struct {
		t    float64
		vIdx int32
	}
	changed := false
	for pi := range m.Polys {
		p := &m.Polys[pi]
		nv := len(p.Verts)
		var nextVerts []int32
		for ei := 0; ei < nv; ei++ {
			vaIdx := p.Verts[ei]
			vbIdx := p.Verts[(ei+1)%nv]
			nextVerts = append(nextVerts, vaIdx)
			if ei < len(p.Neighbors) && p.Neighbors[ei] >= 0 {
				continue
			}
			va := m.Verts[vaIdx]
			vb := m.Verts[vbIdx]
			edge := vb.Sub(va)
			edgeLen2 := float64(edge.X*edge.X) + float64(edge.Z*edge.Z)
			if edgeLen2 <= 1e-10 {
				continue
			}
			var ins []insertion
			for vi, v := range m.Verts {
				if int32(vi) == vaIdx || int32(vi) == vbIdx {
					continue
				}
				if math.Abs(v.Y-va.Y) > 0.25 && math.Abs(v.Y-vb.Y) > 0.25 {
					continue
				}
				dx := v.X - va.X
				dz := v.Z - va.Z
				t := (float64(dx*edge.X) + float64(dz*edge.Z)) / edgeLen2
				if t <= 1e-5 || t >= 1-1e-5 {
					continue
				}
				projX := va.X + float64(t*edge.X)
				projZ := va.Z + float64(t*edge.Z)
				dist2 := float64((v.X-projX)*(v.X-projX)) + float64((v.Z-projZ)*(v.Z-projZ))
				if dist2 <= 1e-8 {
					ins = append(ins, insertion{t: t, vIdx: int32(vi)})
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
		if len(nextVerts) != len(p.Verts) {
			p.Verts = nextVerts
		}
	}
	if changed {
		m.RecomputeBoundsAndAdjacency()
	}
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
	return &out
}
