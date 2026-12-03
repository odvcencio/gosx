//gosx:deterministic

// Package navmesh implements a deterministic 3D navigation polygon mesh,
// binary codec, A* corridor search, and 3D string-pulling funnel pathfinder
// with runtime agent radius and vertical clearance checks.
package navmesh

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
)

const (
	binaryMagic   = "GSNM"
	binaryVersion = uint32(1)
	navEpsilon    = 1e-7
)

// Vec3 is a 3D point or vector in Y-up world space.
type Vec3 struct {
	X float64
	Y float64
	Z float64
}

func (v Vec3) Add(o Vec3) Vec3 { return Vec3{X: v.X + o.X, Y: v.Y + o.Y, Z: v.Z + o.Z} }
func (v Vec3) Sub(o Vec3) Vec3 { return Vec3{X: v.X - o.X, Y: v.Y - o.Y, Z: v.Z - o.Z} }
func (v Vec3) Mul(s float64) Vec3 {
	return Vec3{X: float64(v.X * s), Y: float64(v.Y * s), Z: float64(v.Z * s)}
}

func (v Vec3) Dot(o Vec3) float64 {
	return float64(v.X*o.X) + float64(v.Y*o.Y) + float64(v.Z*o.Z)
}

func (v Vec3) Len2() float64 { return v.Dot(v) }
func (v Vec3) Len() float64  { return math.Sqrt(v.Len2()) }

func (v Vec3) Distance(o Vec3) float64 { return v.Sub(o).Len() }

func (v Vec3) DistanceXZ(o Vec3) float64 {
	dx := v.X - o.X
	dz := v.Z - o.Z
	return math.Sqrt(float64(dx*dx) + float64(dz*dz))
}

func LerpVec3(a, b Vec3, t float64) Vec3 {
	return Vec3{
		X: a.X + float64((b.X-a.X)*t),
		Y: a.Y + float64((b.Y-a.Y)*t),
		Z: a.Z + float64((b.Z-a.Z)*t),
	}
}

// Poly is one convex navigation polygon in a NavMesh.
type Poly struct {
	Verts              []int32
	Neighbors          []int32 // parallel to Verts; -1 means solid boundary edge
	Area               uint8
	Flags              uint16
	Center             Vec3
	BoundsMin          Vec3
	BoundsMax          Vec3
	MinClearanceHeight float64 // minimum headroom in meters above this polygon (0 = unknown/open)
}

// NavMesh is a deterministic 3D convex polygon navigation mesh.
type NavMesh struct {
	Version       uint32
	CellSize      float64
	CellHeight    float64
	AgentRadius   float64
	AgentHeight   float64
	AgentMaxClimb float64
	BoundsMin     Vec3
	BoundsMax     Vec3
	Verts         []Vec3
	Polys         []Poly
}

// QueryFilter controls traversable polygons and runtime agent clearance checks.
type QueryFilter struct {
	IncludeFlags uint16
	ExcludeFlags uint16
	AreaCost     [64]float64
	AgentRadius  float64 // runtime agent radius (if > NavMesh.AgentRadius, checks extra portal clearance)
	AgentHeight  float64 // runtime agent height (rejects polygons with lower MinClearanceHeight)
}

// DefaultFilter returns a permissive filter with unit area costs.
func DefaultFilter() QueryFilter {
	f := QueryFilter{IncludeFlags: 0xFFFF}
	for i := range f.AreaCost {
		f.AreaCost[i] = 1.0
	}
	return f
}

func (f QueryFilter) allows(p *Poly) bool {
	if p == nil || p.Area == 0 || len(p.Verts) < 3 {
		return false
	}
	if f.IncludeFlags != 0 && (p.Flags&f.IncludeFlags) == 0 {
		return false
	}
	if (p.Flags & f.ExcludeFlags) != 0 {
		return false
	}
	if f.AgentHeight > 0 && p.MinClearanceHeight > 0 && p.MinClearanceHeight+1e-4 < f.AgentHeight {
		return false
	}
	return true
}

func (f QueryFilter) costFor(area uint8) float64 {
	if int(area) < len(f.AreaCost) {
		c := f.AreaCost[area]
		if c > 0 {
			return c
		}
	}
	return 1.0
}

// PathResult holds the solved 3D polygon corridor and string-pulled waypoints.
type PathResult struct {
	Waypoints []Vec3
	Polys     []int
	TotalCost float64
	Partial   bool
}

// RecomputeBoundsAndAdjacency recomputes polygon bounds, centers, and shared-edge
// neighbor links deterministically from Verts and Poly.Verts.
func (m *NavMesh) RecomputeBoundsAndAdjacency() {
	if m == nil {
		return
	}
	for pi := range m.Polys {
		p := &m.Polys[pi]
		if len(p.Verts) == 0 {
			continue
		}
		if len(p.Neighbors) != len(p.Verts) {
			p.Neighbors = make([]int32, len(p.Verts))
		}
		for i := range p.Neighbors {
			p.Neighbors[i] = -1
		}
		v0 := m.Verts[p.Verts[0]]
		bmin, bmax := v0, v0
		sum := Vec3{}
		for _, vi := range p.Verts {
			v := m.Verts[vi]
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
		p.Center = sum.Mul(1.0 / float64(len(p.Verts)))
	}

	// Deterministic edge matching in polygon/edge order.
	for i := 0; i < len(m.Polys); i++ {
		pi := &m.Polys[i]
		ni := len(pi.Verts)
		for ei := 0; ei < ni; ei++ {
			if pi.Neighbors[ei] >= 0 {
				continue
			}
			a := pi.Verts[ei]
			b := pi.Verts[(ei+1)%ni]
			for j := i + 1; j < len(m.Polys); j++ {
				pj := &m.Polys[j]
				nj := len(pj.Verts)
				matched := false
				for ej := 0; ej < nj; ej++ {
					ja := pj.Verts[ej]
					jb := pj.Verts[(ej+1)%nj]
					if (ja == b && jb == a) || (ja == a && jb == b) {
						pi.Neighbors[ei] = int32(j)
						pj.Neighbors[ej] = int32(i)
						matched = true
						break
					}
				}
				if matched {
					break
				}
			}
		}
	}
}

// Digest returns a deterministic 64-bit FNV-1a hash of the serialized NavMesh.
func (m *NavMesh) Digest() uint64 {
	b, err := m.MarshalBinary()
	if err != nil {
		return 0
	}
	h := fnv.New64a()
	_, _ = h.Write(b)
	return h.Sum64()
}

// MarshalBinary encodes the NavMesh into deterministic little-endian bytes.
func (m *NavMesh) MarshalBinary() ([]byte, error) {
	if m == nil {
		return nil, errors.New("navmesh: nil NavMesh")
	}
	buf := make([]byte, 0, 256+len(m.Verts)*24+len(m.Polys)*64)
	buf = append(buf, binaryMagic...)
	ver := m.Version
	if ver == 0 {
		ver = binaryVersion
	}
	buf = binary.LittleEndian.AppendUint32(buf, ver)
	buf = appendF64LE(buf, m.CellSize)
	buf = appendF64LE(buf, m.CellHeight)
	buf = appendF64LE(buf, m.AgentRadius)
	buf = appendF64LE(buf, m.AgentHeight)
	buf = appendF64LE(buf, m.AgentMaxClimb)
	buf = appendVec3LE(buf, m.BoundsMin)
	buf = appendVec3LE(buf, m.BoundsMax)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(m.Verts)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(m.Polys)))
	for _, v := range m.Verts {
		buf = appendVec3LE(buf, v)
	}
	for i := range m.Polys {
		p := &m.Polys[i]
		buf = binary.LittleEndian.AppendUint32(buf, uint32(len(p.Verts)))
		buf = append(buf, p.Area)
		buf = binary.LittleEndian.AppendUint16(buf, p.Flags)
		buf = appendVec3LE(buf, p.Center)
		buf = appendVec3LE(buf, p.BoundsMin)
		buf = appendVec3LE(buf, p.BoundsMax)
		buf = appendF64LE(buf, p.MinClearanceHeight)
		for k := range p.Verts {
			buf = binary.LittleEndian.AppendUint32(buf, uint32(p.Verts[k]))
			nb := int32(-1)
			if k < len(p.Neighbors) {
				nb = p.Neighbors[k]
			}
			buf = binary.LittleEndian.AppendUint32(buf, uint32(nb))
		}
	}
	return buf, nil
}

// UnmarshalBinary decodes a NavMesh serialized by MarshalBinary.
func UnmarshalBinary(data []byte) (*NavMesh, error) {
	if len(data) < 104 || string(data[:4]) != binaryMagic {
		return nil, errors.New("navmesh: invalid binary header")
	}
	ver := binary.LittleEndian.Uint32(data[4:8])
	if ver != binaryVersion {
		return nil, fmt.Errorf("navmesh: unsupported version %d", ver)
	}
	off := 8
	readU16 := func() (uint16, error) {
		if off+2 > len(data) {
			return 0, errors.New("navmesh: truncated data")
		}
		v := binary.LittleEndian.Uint16(data[off : off+2])
		off += 2
		return v, nil
	}
	readU32 := func() (uint32, error) {
		if off+4 > len(data) {
			return 0, errors.New("navmesh: truncated data")
		}
		v := binary.LittleEndian.Uint32(data[off : off+4])
		off += 4
		return v, nil
	}
	readF64 := func() (float64, error) {
		if off+8 > len(data) {
			return 0, errors.New("navmesh: truncated data")
		}
		v := math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		return v, nil
	}
	readVec := func() (Vec3, error) {
		x, err := readF64()
		if err != nil {
			return Vec3{}, err
		}
		y, err := readF64()
		if err != nil {
			return Vec3{}, err
		}
		z, err := readF64()
		if err != nil {
			return Vec3{}, err
		}
		return Vec3{X: x, Y: y, Z: z}, nil
	}

	m := &NavMesh{Version: ver}
	var err error
	if m.CellSize, err = readF64(); err != nil {
		return nil, err
	}
	if m.CellHeight, err = readF64(); err != nil {
		return nil, err
	}
	if m.AgentRadius, err = readF64(); err != nil {
		return nil, err
	}
	if m.AgentHeight, err = readF64(); err != nil {
		return nil, err
	}
	if m.AgentMaxClimb, err = readF64(); err != nil {
		return nil, err
	}
	if m.BoundsMin, err = readVec(); err != nil {
		return nil, err
	}
	if m.BoundsMax, err = readVec(); err != nil {
		return nil, err
	}
	nVerts, err := readU32()
	if err != nil {
		return nil, err
	}
	nPolys, err := readU32()
	if err != nil {
		return nil, err
	}
	m.Verts = make([]Vec3, nVerts)
	for i := range m.Verts {
		if m.Verts[i], err = readVec(); err != nil {
			return nil, err
		}
	}
	m.Polys = make([]Poly, nPolys)
	for i := range m.Polys {
		nv, err := readU32()
		if err != nil {
			return nil, err
		}
		if off >= len(data) {
			return nil, errors.New("navmesh: truncated poly")
		}
		area := data[off]
		off++
		flags, err := readU16()
		if err != nil {
			return nil, err
		}
		center, err := readVec()
		if err != nil {
			return nil, err
		}
		bmin, err := readVec()
		if err != nil {
			return nil, err
		}
		bmax, err := readVec()
		if err != nil {
			return nil, err
		}
		clearH, err := readF64()
		if err != nil {
			return nil, err
		}
		verts := make([]int32, nv)
		nbs := make([]int32, nv)
		for k := uint32(0); k < nv; k++ {
			vIdx, err := readU32()
			if err != nil {
				return nil, err
			}
			nbIdx, err := readU32()
			if err != nil {
				return nil, err
			}
			verts[k] = int32(vIdx)
			nbs[k] = int32(nbIdx)
		}
		m.Polys[i] = Poly{
			Verts:              verts,
			Neighbors:          nbs,
			Area:               area,
			Flags:              flags,
			Center:             center,
			BoundsMin:          bmin,
			BoundsMax:          bmax,
			MinClearanceHeight: clearH,
		}
	}
	if off != len(data) {
		return nil, fmt.Errorf("navmesh: %d unexpected trailing bytes", len(data)-off)
	}
	return m, nil
}

// PointInPolyXZ reports whether (p.X, p.Z) lies inside polyIdx and returns the
// interpolated Y surface height on the polygon.
func (m *NavMesh) PointInPolyXZ(p Vec3, polyIdx int) (float64, bool) {
	if m == nil || polyIdx < 0 || polyIdx >= len(m.Polys) {
		return 0, false
	}
	poly := &m.Polys[polyIdx]
	n := len(poly.Verts)
	if n < 3 {
		return 0, false
	}
	v0 := m.Verts[poly.Verts[0]]
	for i := 1; i+1 < n; i++ {
		v1 := m.Verts[poly.Verts[i]]
		v2 := m.Verts[poly.Verts[i+1]]
		if u, v, w, ok := barycentricXZ(p, v0, v1, v2); ok {
			y := float64(u*v0.Y) + float64(v*v1.Y) + float64(w*v2.Y)
			return y, true
		}
	}
	return 0, false
}

// ClosestPointOnPoly returns the closest 3D point on polyIdx to pos and whether
// pos projected inside the polygon in XZ.
func (m *NavMesh) ClosestPointOnPoly(pos Vec3, polyIdx int) (Vec3, bool) {
	if m == nil || polyIdx < 0 || polyIdx >= len(m.Polys) {
		return Vec3{}, false
	}
	if y, inside := m.PointInPolyXZ(pos, polyIdx); inside {
		return Vec3{X: pos.X, Y: y, Z: pos.Z}, true
	}
	poly := &m.Polys[polyIdx]
	n := len(poly.Verts)
	best := poly.Center
	bestDist2 := math.Inf(1)
	for i := 0; i < n; i++ {
		a := m.Verts[poly.Verts[i]]
		b := m.Verts[poly.Verts[(i+1)%n]]
		cp := closestPointOnSegment3D(pos, a, b)
		d2 := cp.Sub(pos).Len2()
		if d2 < bestDist2 {
			bestDist2 = d2
			best = cp
		}
	}
	return best, false
}

// FindNearestPoly locates the closest passable polygon within halfExtents of
// pos (breaking distance ties by lowest polygon index).
func (m *NavMesh) FindNearestPoly(pos, halfExtents Vec3, filter QueryFilter) (int, Vec3, bool) {
	if m == nil || len(m.Polys) == 0 {
		return -1, Vec3{}, false
	}
	qmin := pos.Sub(halfExtents)
	qmax := pos.Add(halfExtents)
	bestIdx := -1
	bestPt := Vec3{}
	bestDist2 := math.Inf(1)
	useBounds := halfExtents.X > 0 || halfExtents.Y > 0 || halfExtents.Z > 0

	for i := range m.Polys {
		p := &m.Polys[i]
		if !filter.allows(p) {
			continue
		}
		if useBounds {
			if p.BoundsMax.X < qmin.X || p.BoundsMin.X > qmax.X ||
				p.BoundsMax.Y < qmin.Y || p.BoundsMin.Y > qmax.Y ||
				p.BoundsMax.Z < qmin.Z || p.BoundsMin.Z > qmax.Z {
				continue
			}
		}
		cp, inside := m.ClosestPointOnPoly(pos, i)
		dx := cp.X - pos.X
		dy := cp.Y - pos.Y
		dz := cp.Z - pos.Z
		d2 := float64(dx*dx) + float64(dy*dy) + float64(dz*dz)
		// Slight preference for vertical projection directly inside polygon over lateral edge.
		if inside {
			d2 = float64(d2 * 0.9999)
		}
		if d2 < bestDist2 {
			bestDist2 = d2
			bestIdx = i
			bestPt = cp
		}
	}
	return bestIdx, bestPt, bestIdx >= 0
}

// ClampPoint snaps pos onto the nearest passable polygon within searchExtents.
func (m *NavMesh) ClampPoint(pos, searchExtents Vec3, filter QueryFilter) (Vec3, int, bool) {
	idx, pt, ok := m.FindNearestPoly(pos, searchExtents, filter)
	return pt, idx, ok
}

// FindPath runs deterministic A* over the 3D polygon graph followed by the
// 3D string-pulling funnel algorithm, respecting filter.AgentRadius and
// filter.AgentHeight clearance.
func (m *NavMesh) FindPath(start, end Vec3, filter QueryFilter) (PathResult, bool) {
	if m == nil || len(m.Polys) == 0 {
		return PathResult{}, false
	}
	searchExt := Vec3{X: 4, Y: 6, Z: 4}
	startPoly, startPt, okS := m.FindNearestPoly(start, searchExt, filter)
	if !okS {
		startPoly, startPt, okS = m.FindNearestPoly(start, Vec3{}, filter)
	}
	endPoly, endPt, okE := m.FindNearestPoly(end, searchExt, filter)
	if !okE {
		endPoly, endPt, okE = m.FindNearestPoly(end, Vec3{}, filter)
	}
	if !okS || !okE {
		return PathResult{}, false
	}

	if startPoly == endPoly {
		return PathResult{
			Waypoints: []Vec3{startPt, endPt},
			Polys:     []int{startPoly},
			TotalCost: startPt.Distance(endPt),
		}, true
	}

	extraRadius := 0.0
	if filter.AgentRadius > m.AgentRadius {
		extraRadius = filter.AgentRadius - m.AgentRadius
	}

	corridor, totalCost, reached := m.astarCorridor(startPoly, endPoly, startPt, endPt, extraRadius, filter)
	if len(corridor) == 0 {
		return PathResult{}, false
	}
	finalEnd := endPt
	if !reached {
		lastPoly := corridor[len(corridor)-1]
		finalEnd, _ = m.ClosestPointOnPoly(endPt, lastPoly)
	}

	waypoints := m.stringPull3D(corridor, startPt, finalEnd, extraRadius)
	return PathResult{
		Waypoints: waypoints,
		Polys:     corridor,
		TotalCost: totalCost,
		Partial:   !reached,
	}, true
}

type astarNode struct {
	poly   int
	parent int
	entry  Vec3
	g      float64
	f      float64
	h      float64
}

type astarHeap struct {
	items []int
	nodes []astarNode
}

func (h *astarHeap) less(i, j int) bool {
	a := &h.nodes[h.items[i]]
	b := &h.nodes[h.items[j]]
	if a.f < b.f-navEpsilon {
		return true
	}
	if a.f > b.f+navEpsilon {
		return false
	}
	if a.h < b.h-navEpsilon {
		return true
	}
	if a.h > b.h+navEpsilon {
		return false
	}
	return a.poly < b.poly
}

func (h *astarHeap) push(idx int) {
	h.items = append(h.items, idx)
	i := len(h.items) - 1
	for i > 0 {
		p := (i - 1) / 2
		if !h.less(i, p) {
			break
		}
		h.items[i], h.items[p] = h.items[p], h.items[i]
		i = p
	}
}

func (h *astarHeap) pop() int {
	top := h.items[0]
	last := len(h.items) - 1
	h.items[0] = h.items[last]
	h.items = h.items[:last]
	i := 0
	for {
		l := 2*i + 1
		r := l + 1
		smallest := i
		if l < len(h.items) && h.less(l, smallest) {
			smallest = l
		}
		if r < len(h.items) && h.less(r, smallest) {
			smallest = r
		}
		if smallest == i {
			break
		}
		h.items[i], h.items[smallest] = h.items[smallest], h.items[i]
		i = smallest
	}
	return top
}

func (m *NavMesh) astarCorridor(startPoly, endPoly int, startPt, endPt Vec3, extraRadius float64, filter QueryFilter) ([]int, float64, bool) {
	nPolys := len(m.Polys)
	nodes := make([]astarNode, nPolys)
	inOpen := make([]bool, nPolys)
	closed := make([]bool, nPolys)
	seen := make([]bool, nPolys)

	for i := range nodes {
		nodes[i] = astarNode{poly: i, parent: -1, g: math.Inf(1), f: math.Inf(1)}
	}
	h0 := startPt.Distance(endPt)
	nodes[startPoly] = astarNode{
		poly:   startPoly,
		parent: -1,
		entry:  startPt,
		g:      0,
		h:      h0,
		f:      h0,
	}
	seen[startPoly] = true
	inOpen[startPoly] = true

	heap := astarHeap{items: make([]int, 0, 32), nodes: nodes}
	heap.push(startPoly)

	bestPartialPoly := startPoly
	bestPartialH := h0
	reached := false

	for len(heap.items) > 0 {
		curIdx := heap.pop()
		inOpen[curIdx] = false
		if closed[curIdx] {
			continue
		}
		closed[curIdx] = true

		if curIdx == endPoly {
			reached = true
			break
		}

		curNode := nodes[curIdx]
		if curNode.h < bestPartialH-navEpsilon || (math.Abs(curNode.h-bestPartialH) <= navEpsilon && curIdx < bestPartialPoly) {
			bestPartialH = curNode.h
			bestPartialPoly = curIdx
		}

		curPoly := &m.Polys[curIdx]
		nv := len(curPoly.Verts)
		for ei := 0; ei < nv && ei < len(curPoly.Neighbors); ei++ {
			nbIdx := int(curPoly.Neighbors[ei])
			if nbIdx < 0 || nbIdx >= nPolys || closed[nbIdx] {
				continue
			}
			nbPoly := &m.Polys[nbIdx]
			if !filter.allows(nbPoly) {
				continue
			}

			va := m.Verts[curPoly.Verts[ei]]
			vb := m.Verts[curPoly.Verts[(ei+1)%nv]]
			portalWidth := va.DistanceXZ(vb)
			if extraRadius > 0 && portalWidth <= float64(2*extraRadius)+1e-4 {
				continue
			}

			portalMid := va.Add(vb).Mul(0.5)
			edgeLen := curNode.entry.Distance(portalMid)
			stepCost := float64(edgeLen * filter.costFor(nbPoly.Area))
			candG := curNode.g + stepCost
			candH := portalMid.Distance(endPt)
			candF := candG + candH

			if !seen[nbIdx] || candG < nodes[nbIdx].g-navEpsilon {
				nodes[nbIdx] = astarNode{
					poly:   nbIdx,
					parent: curIdx,
					entry:  portalMid,
					g:      candG,
					h:      candH,
					f:      candF,
				}
				seen[nbIdx] = true
				heap.push(nbIdx)
				inOpen[nbIdx] = true
			}
		}
	}

	target := bestPartialPoly
	if reached {
		target = endPoly
	}
	var rev []int
	for c := target; c >= 0; c = nodes[c].parent {
		rev = append(rev, c)
	}
	corridor := make([]int, len(rev))
	for i := range rev {
		corridor[i] = rev[len(rev)-1-i]
	}
	return corridor, nodes[target].g, reached
}

type funnelPortal struct {
	left  Vec3
	right Vec3
}

func (m *NavMesh) stringPull3D(corridor []int, startPt, endPt Vec3, extraRadius float64) []Vec3 {
	if len(corridor) <= 1 {
		return []Vec3{startPt, endPt}
	}

	portals := make([]funnelPortal, 0, len(corridor)+1)
	portals = append(portals, funnelPortal{left: startPt, right: startPt})

	for i := 0; i+1 < len(corridor); i++ {
		pa := &m.Polys[corridor[i]]
		pb := &m.Polys[corridor[i+1]]
		va, vb, ok := findSharedEdge(m, pa, corridor[i+1])
		if !ok {
			mid := pa.Center.Add(pb.Center).Mul(0.5)
			portals = append(portals, funnelPortal{left: mid, right: mid})
			continue
		}
		if extraRadius > 0 {
			va, vb = shrinkPortal(va, vb, extraRadius)
		}
		// Order (left, right) consistently using triArea2D(pa.Center, pb.Center, p).
		// Left is positive triArea2D, right is negative triArea2D.
		if triArea2DXZ(pa.Center, pb.Center, va) < 0 {
			va, vb = vb, va
		}
		portals = append(portals, funnelPortal{left: va, right: vb})
	}
	portals = append(portals, funnelPortal{left: endPt, right: endPt})

	waypoints := make([]Vec3, 0, len(portals))
	waypoints = append(waypoints, startPt)

	apex := startPt
	portalLeft := startPt
	portalRight := startPt
	apexIdx, leftIdx, rightIdx := 0, 0, 0

	for i := 1; i < len(portals); i++ {
		left := portals[i].left
		right := portals[i].right

		// Update right boundary: right is inside/left of current portalRight when area >= 0.
		if triArea2DXZ(apex, portalRight, right) >= -navEpsilon {
			if eqXZ(apex, portalRight) || triArea2DXZ(apex, portalLeft, right) <= navEpsilon {
				portalRight = right
				rightIdx = i
			} else {
				// Right crossed over left: emit portalLeft as new apex.
				if waypoints[len(waypoints)-1].Distance(portalLeft) > 1e-5 {
					waypoints = append(waypoints, portalLeft)
				}
				apex = portalLeft
				apexIdx = leftIdx
				portalLeft = apex
				portalRight = apex
				leftIdx = apexIdx
				rightIdx = apexIdx
				i = apexIdx
				continue
			}
		}

		// Update left boundary: left is inside/right of current portalLeft when area <= 0.
		if triArea2DXZ(apex, portalLeft, left) <= navEpsilon {
			if eqXZ(apex, portalLeft) || triArea2DXZ(apex, portalRight, left) >= -navEpsilon {
				portalLeft = left
				leftIdx = i
			} else {
				// Left crossed over right: emit portalRight as new apex.
				if waypoints[len(waypoints)-1].Distance(portalRight) > 1e-5 {
					waypoints = append(waypoints, portalRight)
				}
				apex = portalRight
				apexIdx = rightIdx
				portalLeft = apex
				portalRight = apex
				leftIdx = apexIdx
				rightIdx = apexIdx
				i = apexIdx
				continue
			}
		}
	}

	if waypoints[len(waypoints)-1].Distance(endPt) > 1e-5 {
		waypoints = append(waypoints, endPt)
	}
	return waypoints
}

// Raycast walks along the navmesh surface from start toward end, returning the
// boundary hit position, normalized fraction hitT in [0, 1], hit polygon, and
// whether a navmesh boundary was hit before reaching end.
func (m *NavMesh) Raycast(start, end Vec3, filter QueryFilter) (hitPos Vec3, hitT float64, hitPoly int, hit bool) {
	if m == nil || len(m.Polys) == 0 {
		return start, 0, -1, false
	}
	curPoly, curPt, ok := m.FindNearestPoly(start, Vec3{X: 2, Y: 4, Z: 2}, filter)
	if !ok {
		return start, 0, -1, true
	}

	tMin := 0.0
	prevPoly := -1
	for step := 0; step < len(m.Polys)+8; step++ {
		p := &m.Polys[curPoly]
		nv := len(p.Verts)
		bestExitT := 2.0
		bestEdge := -1
		for ei := 0; ei < nv; ei++ {
			va := m.Verts[p.Verts[ei]]
			vb := m.Verts[p.Verts[(ei+1)%nv]]
			tRay, _, okSeg := intersectRaySegXZ(curPt, end, va, vb)
			if !okSeg || tRay < tMin-1e-6 || tRay > 1+1e-6 {
				continue
			}
			// Outward-facing exit edge: end lies on the opposite side of va->vb from poly center.
			cSide := triArea2DXZ(va, vb, p.Center)
			eSide := triArea2DXZ(va, vb, end)
			if float64(cSide*eSide) <= 0 {
				if tRay < bestExitT {
					bestExitT = tRay
					bestEdge = ei
				}
			}
		}
		if bestEdge < 0 || bestExitT > 1.0 {
			return end, 1.0, curPoly, false
		}
		nb := int(p.Neighbors[bestEdge])
		if nb < 0 || nb == prevPoly || !filter.allows(&m.Polys[nb]) {
			hp := LerpVec3(curPt, end, bestExitT)
			if y, okY := m.PointInPolyXZ(hp, curPoly); okY {
				hp.Y = y
			}
			return hp, bestExitT, curPoly, true
		}
		prevPoly = curPoly
		curPoly = nb
		tMin = bestExitT
	}
	return end, 1.0, curPoly, false
}

func findSharedEdge(m *NavMesh, pa *Poly, nbIdx int) (Vec3, Vec3, bool) {
	nv := len(pa.Verts)
	for ei := 0; ei < nv && ei < len(pa.Neighbors); ei++ {
		if int(pa.Neighbors[ei]) == nbIdx {
			return m.Verts[pa.Verts[ei]], m.Verts[pa.Verts[(ei+1)%nv]], true
		}
	}
	return Vec3{}, Vec3{}, false
}

func shrinkPortal(a, b Vec3, radius float64) (Vec3, Vec3) {
	d := b.Sub(a)
	l := d.Len()
	if l <= 1e-6 {
		return a, b
	}
	if float64(2*radius) >= l {
		mid := a.Add(b).Mul(0.5)
		return mid, mid
	}
	u := d.Mul(radius / l)
	return a.Add(u), b.Sub(u)
}

func triArea2DXZ(a, b, c Vec3) float64 {
	return float64((b.X-a.X)*(c.Z-a.Z)) - float64((b.Z-a.Z)*(c.X-a.X))
}

func eqXZ(a, b Vec3) bool {
	dx := a.X - b.X
	dz := a.Z - b.Z
	return float64(dx*dx)+float64(dz*dz) <= 1e-12
}

func barycentricXZ(p, a, b, c Vec3) (u, v, w float64, ok bool) {
	denom := triArea2DXZ(a, b, c)
	if math.Abs(denom) <= 1e-12 {
		return 0, 0, 0, false
	}
	inv := 1.0 / denom
	s := float64(triArea2DXZ(p, b, c) * inv)
	t := float64(triArea2DXZ(a, p, c) * inv)
	r := 1 - s - t
	const tol = -1e-5
	if s >= tol && t >= tol && r >= tol {
		return s, t, r, true
	}
	return 0, 0, 0, false
}

func closestPointOnSegment3D(p, a, b Vec3) Vec3 {
	ab := b.Sub(a)
	den := ab.Len2()
	if den <= 1e-12 {
		return a
	}
	t := p.Sub(a).Dot(ab) / den
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	return a.Add(ab.Mul(t))
}

func intersectRaySegXZ(p0, p1, q0, q1 Vec3) (t, u float64, ok bool) {
	rX, rZ := p1.X-p0.X, p1.Z-p0.Z
	sX, sZ := q1.X-q0.X, q1.Z-q0.Z
	denom := float64(rX*sZ) - float64(rZ*sX)
	if math.Abs(denom) <= 1e-12 {
		return 0, 0, false
	}
	qpX, qpZ := q0.X-p0.X, q0.Z-p0.Z
	t = (float64(qpX*sZ) - float64(qpZ*sX)) / denom
	u = (float64(qpX*rZ) - float64(qpZ*rX)) / denom
	if u >= -1e-6 && u <= 1+1e-6 {
		return t, u, true
	}
	return 0, 0, false
}

func appendF64LE(dst []byte, v float64) []byte {
	return binary.LittleEndian.AppendUint64(dst, math.Float64bits(v))
}

func appendVec3LE(dst []byte, v Vec3) []byte {
	dst = appendF64LE(dst, v.X)
	dst = appendF64LE(dst, v.Y)
	return appendF64LE(dst, v.Z)
}
