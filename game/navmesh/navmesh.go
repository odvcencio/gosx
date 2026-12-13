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
	"sort"
)

const (
	binaryMagic   = "GSNM"
	binaryVersion = uint32(1)
	binaryVerV2   = uint32(2)
	navEpsilon    = 1e-7
	bvhLeafSize   = 4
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

// OffMeshLinkKind identifies the traversal kind of an off-mesh connection.
type OffMeshLinkKind uint8

const (
	OffMeshJump OffMeshLinkKind = iota
	OffMeshLadder
	OffMeshPortal
)

// OffMeshLink connects two non-adjacent navmesh positions (e.g. jump, ladder,
// or portal) across gaps or vertical levels.
type OffMeshLink struct {
	ID            uint32
	Kind          OffMeshLinkKind
	Start         Vec3
	End           Vec3
	Radius        float64 // endpoint snap/binding radius (<= 0 uses default)
	Cost          float64 // traversal cost (<= 0 uses Euclidean distance * AreaCost)
	Bidirectional bool
	Area          uint8
	Flags         uint16
	StartPoly     int32 // bound polygon index at Start (-1 if unbound)
	EndPoly       int32 // bound polygon index at End (-1 if unbound)
	Bound         bool  // true once StartPoly/EndPoly have been resolved
	BoundStart    Vec3  // snapped mesh point used for pathing (Start stays immutable)
	BoundEnd      Vec3  // snapped mesh point used for pathing (End stays immutable)
	boundPts      bool
}

func (l *OffMeshLink) effectiveStart() Vec3 {
	if l != nil && l.boundPts {
		return l.BoundStart
	}
	return l.Start
}

func (l *OffMeshLink) effectiveEnd() Vec3 {
	if l != nil && l.boundPts {
		return l.BoundEnd
	}
	return l.End
}

// PathLinkStep records an OffMeshLink traversed in a solved PathResult.
type PathLinkStep struct {
	WaypointIndex int
	LinkIndex     int
	LinkID        uint32
	Kind          OffMeshLinkKind
	From          Vec3
	To            Vec3
}

type bvhNode struct {
	bmin  Vec3
	bmax  Vec3
	left  int32
	right int32
	start int32
	count int32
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
	OffMeshLinks  []OffMeshLink

	bvhNodes     []bvhNode
	bvhPolys     []int32
	bvhPolyCount int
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

func (f QueryFilter) allowsLink(l *OffMeshLink) bool {
	if l == nil || l.Area == 0 {
		return false
	}
	if f.IncludeFlags != 0 && (l.Flags&f.IncludeFlags) == 0 {
		return false
	}
	if (l.Flags & f.ExcludeFlags) != 0 {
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
	Links     []PathLinkStep
	TotalCost float64
	Partial   bool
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

type edgeKey struct {
	a, b int32
}

type edgeEntry struct {
	poly int32
	edge int32
	next int32
}

// RecomputeBoundsAndAdjacency recomputes polygon bounds, centers, and shared-edge
// neighbor links deterministically in O(V + P) using quantized edge-map hashing,
// rebuilds the polygon BVH, and binds any unbound OffMeshLinks.
func (m *NavMesh) RecomputeBoundsAndAdjacency() {
	if m == nil {
		return
	}
	totalEdges := 0
	for pi := range m.Polys {
		p := &m.Polys[pi]
		if len(p.Verts) == 0 {
			continue
		}
		totalEdges += len(p.Verts)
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

	// O(V + P) quantized edge-map hashing in deterministic polygon/edge order (no map iteration).
	canon := make([]int32, len(m.Verts))
	qToCanon := make(map[quantizedVert]int32, len(m.Verts))
	for vi, v := range m.Verts {
		q := quantizeVert(v)
		if c, ok := qToCanon[q]; ok {
			canon[vi] = c
		} else {
			qToCanon[q] = int32(vi)
			canon[vi] = int32(vi)
		}
	}

	edgeHeads := make(map[edgeKey]int32, totalEdges)
	entries := make([]edgeEntry, 0, totalEdges)
	for i := 0; i < len(m.Polys); i++ {
		pi := &m.Polys[i]
		ni := len(pi.Verts)
		if ni < 3 {
			continue
		}
		for ei := 0; ei < ni; ei++ {
			if pi.Neighbors[ei] >= 0 {
				continue
			}
			va := pi.Verts[ei]
			vb := pi.Verts[(ei+1)%ni]
			if int(va) >= len(canon) || int(vb) >= len(canon) || va < 0 || vb < 0 {
				continue
			}
			ca, cb := canon[va], canon[vb]
			if ca == cb {
				continue
			}
			if ca > cb {
				ca, cb = cb, ca
			}
			key := edgeKey{a: ca, b: cb}
			head, exists := edgeHeads[key]
			if !exists {
				head = -1
			}
			matched := false
			for cur := head; cur >= 0; cur = entries[cur].next {
				e := entries[cur]
				if int(e.poly) != i && m.Polys[e.poly].Neighbors[e.edge] < 0 {
					pi.Neighbors[ei] = e.poly
					m.Polys[e.poly].Neighbors[e.edge] = int32(i)
					matched = true
					break
				}
			}
			if !matched {
				idx := int32(len(entries))
				entries = append(entries, edgeEntry{poly: int32(i), edge: int32(ei), next: head})
				edgeHeads[key] = idx
			}
		}
	}

	m.BuildBVH()
	for i := range m.OffMeshLinks {
		l := &m.OffMeshLinks[i]
		if !l.Bound || l.StartPoly < 0 || int(l.StartPoly) >= len(m.Polys) || l.EndPoly < 0 || int(l.EndPoly) >= len(m.Polys) {
			m.bindOffMeshLink(l)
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
	buf := make([]byte, 0, 256+len(m.Verts)*24+len(m.Polys)*64+len(m.OffMeshLinks)*72)
	buf = append(buf, binaryMagic...)
	ver := m.Version
	if ver == 0 {
		ver = binaryVersion
	}
	if len(m.OffMeshLinks) > 0 && ver < binaryVerV2 {
		ver = binaryVerV2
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
	if ver >= binaryVerV2 {
		buf = binary.LittleEndian.AppendUint32(buf, uint32(len(m.OffMeshLinks)))
		for i := range m.OffMeshLinks {
			l := &m.OffMeshLinks[i]
			buf = binary.LittleEndian.AppendUint32(buf, l.ID)
			buf = append(buf, byte(l.Kind), l.Area)
			buf = binary.LittleEndian.AppendUint16(buf, l.Flags)
			var bflags byte
			if l.Bidirectional {
				bflags |= 1
			}
			if l.Bound {
				bflags |= 2
			}
			buf = append(buf, bflags)
			buf = appendVec3LE(buf, l.Start)
			buf = appendVec3LE(buf, l.End)
			buf = appendF64LE(buf, l.Radius)
			buf = appendF64LE(buf, l.Cost)
			buf = binary.LittleEndian.AppendUint32(buf, uint32(l.StartPoly))
			buf = binary.LittleEndian.AppendUint32(buf, uint32(l.EndPoly))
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
	if ver != binaryVersion && ver != binaryVerV2 {
		return nil, fmt.Errorf("navmesh: unsupported version %d", ver)
	}
	off := 8
	readU8 := func() (uint8, error) {
		if off >= len(data) {
			return 0, errors.New("navmesh: truncated data")
		}
		v := data[off]
		off++
		return v, nil
	}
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
	// Reject counts the remaining bytes cannot possibly contain before
	// allocating from them (a vertex record is 24 bytes, a poly header 87).
	remaining := func() uint64 { return uint64(len(data) - off) }
	if uint64(nVerts)*24 > remaining() || uint64(nPolys)*87 > remaining() {
		return nil, errors.New("navmesh: truncated data")
	}
	m.Verts = make([]Vec3, nVerts)
	for i := range m.Verts {
		if m.Verts[i], err = readVec(); err != nil {
			return nil, err
		}
	}
	if uint64(nPolys)*87 > remaining() {
		return nil, errors.New("navmesh: truncated data")
	}
	m.Polys = make([]Poly, nPolys)
	for i := range m.Polys {
		nv, err := readU32()
		if err != nil {
			return nil, err
		}
		area, err := readU8()
		if err != nil {
			return nil, errors.New("navmesh: truncated poly")
		}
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
		if uint64(nv)*8 > remaining() {
			return nil, errors.New("navmesh: truncated poly")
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
			if vIdx >= uint32(len(m.Verts)) {
				return nil, fmt.Errorf("navmesh: poly %d vertex %d out of range", i, vIdx)
			}
			if nbIdx != ^uint32(0) && nbIdx >= nPolys {
				return nil, fmt.Errorf("navmesh: poly %d neighbor %d out of range", i, nbIdx)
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
	if ver >= binaryVerV2 && off < len(data) {
		nLinks, err := readU32()
		if err != nil {
			return nil, err
		}
		if uint64(nLinks)*81 > remaining() {
			return nil, errors.New("navmesh: truncated data")
		}
		m.OffMeshLinks = make([]OffMeshLink, nLinks)
		for i := range m.OffMeshLinks {
			id, err := readU32()
			if err != nil {
				return nil, err
			}
			kind, err := readU8()
			if err != nil {
				return nil, err
			}
			area, err := readU8()
			if err != nil {
				return nil, err
			}
			flags, err := readU16()
			if err != nil {
				return nil, err
			}
			bflags, err := readU8()
			if err != nil {
				return nil, err
			}
			start, err := readVec()
			if err != nil {
				return nil, err
			}
			end, err := readVec()
			if err != nil {
				return nil, err
			}
			radius, err := readF64()
			if err != nil {
				return nil, err
			}
			cost, err := readF64()
			if err != nil {
				return nil, err
			}
			sp, err := readU32()
			if err != nil {
				return nil, err
			}
			ep, err := readU32()
			if err != nil {
				return nil, err
			}
			m.OffMeshLinks[i] = OffMeshLink{
				ID:            id,
				Kind:          OffMeshLinkKind(kind),
				Start:         start,
				End:           end,
				Radius:        radius,
				Cost:          cost,
				Bidirectional: (bflags & 1) != 0,
				Area:          area,
				Flags:         flags,
				StartPoly:     int32(sp),
				EndPoly:       int32(ep),
				Bound:         (bflags & 2) != 0,
			}
		}
	}
	if off != len(data) {
		return nil, fmt.Errorf("navmesh: %d unexpected trailing bytes", len(data)-off)
	}
	// The binary form stores a bound link's polygons but not its snapped
	// points; rebuild them from the stored references so pathing uses the
	// mesh surface points, as it did before serialization. Unbound or
	// unresolvable links keep boundPts unset and use their authored points.
	for i := range m.OffMeshLinks {
		l := &m.OffMeshLinks[i]
		if !l.Bound {
			continue
		}
		sp, ep := int(l.StartPoly), int(l.EndPoly)
		if sp < 0 || sp >= len(m.Polys) || ep < 0 || ep >= len(m.Polys) {
			continue
		}
		if len(m.Polys[sp].Verts) == 0 || len(m.Polys[ep].Verts) == 0 {
			continue
		}
		l.BoundStart, _ = m.ClosestPointOnPoly(l.Start, sp)
		l.BoundEnd, _ = m.ClosestPointOnPoly(l.End, ep)
		l.boundPts = true
	}
	m.BuildBVH()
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

// AddOffMeshLink appends an off-mesh link (defaulting Area=1, Flags=1 if zero),
// binds its StartPoly/EndPoly if not already bound, and returns its index.
func (m *NavMesh) AddOffMeshLink(link OffMeshLink) int {
	if m == nil {
		return -1
	}
	if link.Area == 0 {
		link.Area = 1
	}
	if link.Flags == 0 {
		link.Flags = 1
	}
	if link.ID == 0 {
		var maxID uint32
		for i := range m.OffMeshLinks {
			if m.OffMeshLinks[i].ID > maxID {
				maxID = m.OffMeshLinks[i].ID
			}
		}
		link.ID = maxID + 1
	}
	if !link.Bound {
		m.bindOffMeshLink(&link)
	}
	idx := len(m.OffMeshLinks)
	m.OffMeshLinks = append(m.OffMeshLinks, link)
	return idx
}

// BindOffMeshLinks binds every OffMeshLink's StartPoly and EndPoly to the
// nearest passable polygon on m.
func (m *NavMesh) BindOffMeshLinks() {
	if m == nil {
		return
	}
	for i := range m.OffMeshLinks {
		m.bindOffMeshLink(&m.OffMeshLinks[i])
	}
}

func (m *NavMesh) bindOffMeshLink(link *OffMeshLink) {
	if m == nil || link == nil || len(m.Polys) == 0 {
		if link != nil {
			link.StartPoly = -1
			link.EndPoly = -1
		}
		return
	}
	r := link.Radius
	if r <= 0 {
		r = float64(m.AgentRadius * 2)
		if r < 1.0 {
			r = 1.0
		}
	}
	yExt := m.AgentHeight
	if yExt < 2.0 {
		yExt = 2.0
	}
	if r > yExt {
		yExt = r
	}
	ext := Vec3{X: r, Y: yExt, Z: r}
	f := DefaultFilter()
	sp, snappedS, okS := m.FindNearestPoly(link.Start, ext, f)
	if !okS {
		sp = -1
		snappedS = link.Start
	}
	ep, snappedE, okE := m.FindNearestPoly(link.End, ext, f)
	if !okE {
		ep = -1
		snappedE = link.End
	}
	link.StartPoly = int32(sp)
	link.EndPoly = int32(ep)
	link.BoundStart = snappedS
	link.BoundEnd = snappedE
	link.boundPts = okS && okE
	link.Bound = true
}

// BuildBVH builds the deterministic polygon bounding volume hierarchy used by
// FindNearestPoly. It is called automatically by RecomputeBoundsAndAdjacency,
// UnmarshalBinary, and lazily on first FindNearestPoly if needed.
func (m *NavMesh) BuildBVH() {
	if m == nil {
		return
	}
	m.bvhPolyCount = len(m.Polys)
	m.bvhNodes = m.bvhNodes[:0]
	m.bvhPolys = m.bvhPolys[:0]
	if len(m.Polys) == 0 {
		return
	}
	for i := range m.Polys {
		p := &m.Polys[i]
		if len(p.Verts) < 3 {
			continue
		}
		// Ensure bounds exist even if caller built Polys manually without RecomputeBoundsAndAdjacency.
		if p.BoundsMin == (Vec3{}) && p.BoundsMax == (Vec3{}) && len(m.Verts) > 0 {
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
		m.bvhPolys = append(m.bvhPolys, int32(i))
	}
	if len(m.bvhPolys) == 0 {
		return
	}
	if cap(m.bvhNodes) < len(m.bvhPolys)*2 {
		m.bvhNodes = make([]bvhNode, 0, len(m.bvhPolys)*2)
	}
	m.buildBVHNode(0, len(m.bvhPolys))
}

func (m *NavMesh) buildBVHNode(lo, hi int) int32 {
	first := &m.Polys[m.bvhPolys[lo]]
	bmin, bmax := first.BoundsMin, first.BoundsMax
	cmin, cmax := first.Center, first.Center
	for k := lo + 1; k < hi; k++ {
		p := &m.Polys[m.bvhPolys[k]]
		if p.BoundsMin.X < bmin.X {
			bmin.X = p.BoundsMin.X
		}
		if p.BoundsMin.Y < bmin.Y {
			bmin.Y = p.BoundsMin.Y
		}
		if p.BoundsMin.Z < bmin.Z {
			bmin.Z = p.BoundsMin.Z
		}
		if p.BoundsMax.X > bmax.X {
			bmax.X = p.BoundsMax.X
		}
		if p.BoundsMax.Y > bmax.Y {
			bmax.Y = p.BoundsMax.Y
		}
		if p.BoundsMax.Z > bmax.Z {
			bmax.Z = p.BoundsMax.Z
		}
		if p.Center.X < cmin.X {
			cmin.X = p.Center.X
		}
		if p.Center.Y < cmin.Y {
			cmin.Y = p.Center.Y
		}
		if p.Center.Z < cmin.Z {
			cmin.Z = p.Center.Z
		}
		if p.Center.X > cmax.X {
			cmax.X = p.Center.X
		}
		if p.Center.Y > cmax.Y {
			cmax.Y = p.Center.Y
		}
		if p.Center.Z > cmax.Z {
			cmax.Z = p.Center.Z
		}
	}

	nodeIdx := int32(len(m.bvhNodes))
	m.bvhNodes = append(m.bvhNodes, bvhNode{bmin: bmin, bmax: bmax})
	if hi-lo <= bvhLeafSize {
		m.bvhNodes[nodeIdx].start = int32(lo)
		m.bvhNodes[nodeIdx].count = int32(hi - lo)
		return nodeIdx
	}

	dx := cmax.X - cmin.X
	dy := cmax.Y - cmin.Y
	dz := cmax.Z - cmin.Z
	axis := 0
	if dy > dx && dy >= dz {
		axis = 1
	} else if dz > dx && dz > dy {
		axis = 2
	}

	mid := (lo + hi) / 2
	quickSelectBVH(m.bvhPolys, lo, hi, mid, axis, m.Polys)
	left := m.buildBVHNode(lo, mid)
	right := m.buildBVHNode(mid, hi)
	m.bvhNodes[nodeIdx].left = left
	m.bvhNodes[nodeIdx].right = right
	return nodeIdx
}

func bvhPolyCoord(p *Poly, axis int) float64 {
	switch axis {
	case 0:
		return p.Center.X
	case 1:
		return p.Center.Y
	default:
		return p.Center.Z
	}
}

func bvhLess(a, b int32, axis int, polys []Poly) bool {
	ca := bvhPolyCoord(&polys[a], axis)
	cb := bvhPolyCoord(&polys[b], axis)
	if ca != cb {
		return ca < cb
	}
	return a < b
}

func quickSelectBVH(items []int32, lo, hi, target, axis int, polys []Poly) {
	for hi-lo > 1 {
		mid := lo + (hi-lo)/2
		// Median-of-3 pivot selection (deterministic).
		if bvhLess(items[mid], items[lo], axis, polys) {
			items[lo], items[mid] = items[mid], items[lo]
		}
		if bvhLess(items[hi-1], items[lo], axis, polys) {
			items[lo], items[hi-1] = items[hi-1], items[lo]
		}
		if bvhLess(items[hi-1], items[mid], axis, polys) {
			items[mid], items[hi-1] = items[hi-1], items[mid]
		}
		pivot := items[mid]
		items[mid], items[hi-1] = items[hi-1], items[mid]

		store := lo
		for i := lo; i < hi-1; i++ {
			if bvhLess(items[i], pivot, axis, polys) {
				items[store], items[i] = items[i], items[store]
				store++
			}
		}
		items[store], items[hi-1] = items[hi-1], items[store]
		if store == target {
			return
		}
		if target < store {
			hi = store
		} else {
			lo = store + 1
		}
	}
}

func aabbOverlap(aMin, aMax, bMin, bMax Vec3) bool {
	return aMax.X >= bMin.X && aMin.X <= bMax.X &&
		aMax.Y >= bMin.Y && aMin.Y <= bMax.Y &&
		aMax.Z >= bMin.Z && aMin.Z <= bMax.Z
}

func aabbDistSq(p, bmin, bmax Vec3) float64 {
	var dx, dy, dz float64
	if p.X < bmin.X {
		dx = bmin.X - p.X
	} else if p.X > bmax.X {
		dx = p.X - bmax.X
	}
	if p.Y < bmin.Y {
		dy = bmin.Y - p.Y
	} else if p.Y > bmax.Y {
		dy = p.Y - bmax.Y
	}
	if p.Z < bmin.Z {
		dz = bmin.Z - p.Z
	} else if p.Z > bmax.Z {
		dz = p.Z - bmax.Z
	}
	return float64(dx*dx) + float64(dy*dy) + float64(dz*dz)
}

func bvhPruneDist2(d2Box float64) float64 {
	if d2Box <= 1e-6 {
		return 0
	}
	d := math.Sqrt(d2Box) - 1e-3
	if d <= 0 {
		return 0
	}
	return float64(float64(d*d) * 0.999)
}

// FindNearestPoly locates the closest passable polygon within halfExtents of
// pos using the polygon BVH (breaking distance ties by lowest polygon index).
func (m *NavMesh) FindNearestPoly(pos, halfExtents Vec3, filter QueryFilter) (int, Vec3, bool) {
	if m == nil || len(m.Polys) == 0 {
		return -1, Vec3{}, false
	}
	if m.bvhPolyCount != len(m.Polys) {
		m.BuildBVH()
	}
	if len(m.bvhNodes) == 0 {
		return -1, Vec3{}, false
	}

	qmin := pos.Sub(halfExtents)
	qmax := pos.Add(halfExtents)
	bestIdx := -1
	bestPt := Vec3{}
	bestDist2 := math.Inf(1)
	useBounds := halfExtents.X > 0 || halfExtents.Y > 0 || halfExtents.Z > 0

	root := &m.bvhNodes[0]
	if useBounds && !aabbOverlap(root.bmin, root.bmax, qmin, qmax) {
		return -1, Vec3{}, false
	}

	var stackBuf [64]int32
	stack := stackBuf[:1]
	stack[0] = 0

	for len(stack) > 0 {
		ni := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		node := &m.bvhNodes[ni]

		if useBounds && !aabbOverlap(node.bmin, node.bmax, qmin, qmax) {
			continue
		}
		if !math.IsInf(bestDist2, 1) {
			if bvhPruneDist2(aabbDistSq(pos, node.bmin, node.bmax)) > bestDist2 {
				continue
			}
		}

		if node.count > 0 {
			end := node.start + node.count
			for k := node.start; k < end; k++ {
				pi := int(m.bvhPolys[k])
				p := &m.Polys[pi]
				if !filter.allows(p) {
					continue
				}
				if useBounds && !aabbOverlap(p.BoundsMin, p.BoundsMax, qmin, qmax) {
					continue
				}
				cp, inside := m.ClosestPointOnPoly(pos, pi)
				dx := cp.X - pos.X
				dy := cp.Y - pos.Y
				dz := cp.Z - pos.Z
				d2 := float64(dx*dx) + float64(dy*dy) + float64(dz*dz)
				// Slight preference for vertical projection directly inside polygon over lateral edge.
				if inside {
					d2 = float64(d2 * 0.9999)
				}
				if d2 < bestDist2 || (d2 == bestDist2 && pi < bestIdx) {
					bestDist2 = d2
					bestIdx = pi
					bestPt = cp
				}
			}
			continue
		}

		lIdx := node.left
		rIdx := node.right
		lNode := &m.bvhNodes[lIdx]
		rNode := &m.bvhNodes[rIdx]

		lOK := !useBounds || aabbOverlap(lNode.bmin, lNode.bmax, qmin, qmax)
		rOK := !useBounds || aabbOverlap(rNode.bmin, rNode.bmax, qmin, qmax)
		var lDist2, rDist2 float64
		if lOK {
			lDist2 = aabbDistSq(pos, lNode.bmin, lNode.bmax)
			if !math.IsInf(bestDist2, 1) && bvhPruneDist2(lDist2) > bestDist2 {
				lOK = false
			}
		}
		if rOK {
			rDist2 = aabbDistSq(pos, rNode.bmin, rNode.bmax)
			if !math.IsInf(bestDist2, 1) && bvhPruneDist2(rDist2) > bestDist2 {
				rOK = false
			}
		}

		if lOK && rOK {
			// Push farther child first so closer child is popped first.
			if rDist2 < lDist2 {
				stack = append(stack, lIdx, rIdx)
			} else {
				stack = append(stack, rIdx, lIdx)
			}
		} else if lOK {
			stack = append(stack, lIdx)
		} else if rOK {
			stack = append(stack, rIdx)
		}
	}
	return bestIdx, bestPt, bestIdx >= 0
}

// ClampPoint snaps pos onto the nearest passable polygon within searchExtents.
func (m *NavMesh) ClampPoint(pos, searchExtents Vec3, filter QueryFilter) (Vec3, int, bool) {
	idx, pt, ok := m.FindNearestPoly(pos, searchExtents, filter)
	return pt, idx, ok
}

// FindPath runs deterministic A* over the 3D polygon graph (including
// OffMeshLinks) followed by the 3D string-pulling funnel algorithm, respecting
// filter.AgentRadius and filter.AgentHeight clearance.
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
			TotalCost: float64(startPt.Distance(endPt) * filter.costFor(m.Polys[startPoly].Area)),
		}, true
	}

	extraRadius := 0.0
	if filter.AgentRadius > m.AgentRadius {
		extraRadius = filter.AgentRadius - m.AgentRadius
	}

	corridor, linkSteps, totalCost, reached := m.astarCorridor(startPoly, endPoly, startPt, endPt, extraRadius, filter)
	if len(corridor) == 0 {
		return PathResult{}, false
	}
	// Only retry an off-mesh start close to an edge. A valid start on a
	// separate island must stay there, even if another island reaches the goal.
	snap := 2 * max(m.AgentRadius, filter.AgentRadius)
	if !reached && snap > 0 && start.Distance(startPt) <= snap && (start.X != startPt.X || start.Z != startPt.Z) {
		// The nearest polygon to start may be a scrap cut off from the rest of the mesh (a body that
		// stands a little off the mesh edge snaps to whatever is closest, such as the walled-in floor
		// inside a solid box). Before settling for a partial path, try the other polygons near start
		// from the closest outward and keep the first that reaches the goal.
		for _, cand := range m.nearbyPolys(start, snap, filter, startPoly) {
			cCorridor, cLinks, cCost, cReached := m.astarCorridor(cand.poly, endPoly, cand.pt, endPt, extraRadius, filter)
			if cReached && len(cCorridor) > 0 {
				startPoly, startPt = cand.poly, cand.pt
				corridor, linkSteps, totalCost, reached = cCorridor, cLinks, cCost, true
				break
			}
		}
	}
	finalEnd := endPt
	if !reached {
		lastPoly := corridor[len(corridor)-1]
		finalEnd, _ = m.ClosestPointOnPoly(endPt, lastPoly)
	}

	waypoints, outLinks := m.stringPullWithLinks(corridor, linkSteps, startPt, finalEnd, extraRadius)
	return PathResult{
		Waypoints: waypoints,
		Polys:     corridor,
		Links:     outLinks,
		TotalCost: totalCost,
		Partial:   !reached,
	}, true
}

type nearbyPoly struct {
	poly int
	pt   Vec3
	d2   float64
}

// nearbyPolys lists the passable polygons whose bounds overlap the box around pos, closest first,
// leaving out skip. At most eight are returned.
func (m *NavMesh) nearbyPolys(pos Vec3, radius float64, filter QueryFilter, skip int) []nearbyPoly {
	halfExtents := Vec3{radius, radius, radius}
	qmin, qmax := pos.Sub(halfExtents), pos.Add(halfExtents)
	var out []nearbyPoly
	for pi := range m.Polys {
		p := &m.Polys[pi]
		if pi == skip || !filter.allows(p) || !aabbOverlap(p.BoundsMin, p.BoundsMax, qmin, qmax) {
			continue
		}
		cp, _ := m.ClosestPointOnPoly(pos, pi)
		if d2 := cp.Sub(pos).Len2(); d2 <= radius*radius {
			out = append(out, nearbyPoly{poly: pi, pt: cp, d2: d2})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].d2 != out[j].d2 {
			return out[i].d2 < out[j].d2
		}
		return out[i].poly < out[j].poly
	})
	if len(out) > 8 {
		out = out[:8]
	}
	return out
}

type astarNode struct {
	poly     int
	parent   int
	viaLink  int
	linkFrom Vec3
	linkTo   Vec3
	entry    Vec3
	g        float64
	f        float64
	h        float64
}

type offMeshAdj struct {
	linkIdx int
	toPoly  int
	fromPt  Vec3
	toPt    Vec3
	cost    float64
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

type astarLinkEdge struct {
	corridorIdx int // index i in corridor where step corridor[i] -> corridor[i+1] uses linkIdx
	linkIdx     int
	from        Vec3
	to          Vec3
}

func (m *NavMesh) buildOffMeshAdj(nPolys int, filter QueryFilter) [][]offMeshAdj {
	if len(m.OffMeshLinks) == 0 {
		return nil
	}
	adj := make([][]offMeshAdj, nPolys)
	rDefault := float64(m.AgentRadius * 2)
	if rDefault < 1.0 {
		rDefault = 1.0
	}
	yDefault := m.AgentHeight
	if yDefault < 2.0 {
		yDefault = 2.0
	}
	for li := range m.OffMeshLinks {
		l := &m.OffMeshLinks[li]
		if !filter.allowsLink(l) {
			continue
		}
		sp := int(l.StartPoly)
		ep := int(l.EndPoly)
		if !l.Bound && (sp == 0 && ep == 0) {
			r := l.Radius
			if r <= 0 {
				r = rDefault
			}
			yExt := yDefault
			if r > yExt {
				yExt = r
			}
			ext := Vec3{X: r, Y: yExt, Z: r}
			df := DefaultFilter()
			if p, _, ok := m.FindNearestPoly(l.Start, ext, df); ok {
				sp = p
			} else {
				sp = -1
			}
			if p, _, ok := m.FindNearestPoly(l.End, ext, df); ok {
				ep = p
			} else {
				ep = -1
			}
		}
		if sp < 0 || sp >= nPolys || ep < 0 || ep >= nPolys || sp == ep {
			continue
		}
		if !filter.allows(&m.Polys[sp]) || !filter.allows(&m.Polys[ep]) {
			continue
		}
		startPos := l.effectiveStart()
		endPos := l.effectiveEnd()
		cost := l.Cost
		if cost <= 0 {
			cost = startPos.Distance(endPos)
		}
		cost = float64(cost * filter.costFor(l.Area))
		adj[sp] = append(adj[sp], offMeshAdj{
			linkIdx: li,
			toPoly:  ep,
			fromPt:  startPos,
			toPt:    endPos,
			cost:    cost,
		})
		if l.Bidirectional {
			adj[ep] = append(adj[ep], offMeshAdj{
				linkIdx: li,
				toPoly:  sp,
				fromPt:  endPos,
				toPt:    startPos,
				cost:    cost,
			})
		}
	}
	return adj
}

type astarHeuristic struct {
	endPt       Vec3
	minAreaCost float64
	shortcuts   []offMeshAdj
	toEnd       []float64
}

func newAstarHeuristic(endPt Vec3, filter QueryFilter, offMeshAdjList [][]offMeshAdj) astarHeuristic {
	minCost := 1.0
	for _, c := range filter.AreaCost {
		if c > 0 && c < minCost {
			minCost = c
		}
	}
	h := astarHeuristic{
		endPt:       endPt,
		minAreaCost: minCost,
	}
	for _, edges := range offMeshAdjList {
		for _, edge := range edges {
			direct := float64(edge.fromPt.Distance(edge.toPt) * minCost)
			if edge.cost < direct-navEpsilon {
				h.shortcuts = append(h.shortcuts, edge)
			}
		}
	}
	if len(h.shortcuts) == 0 {
		return h
	}
	// Precompute exact minimum remaining shortcut-augmented lower bound from each
	// shortcut exit to endPt via deterministic reverse Dijkstra (O(S^2)).
	sCount := len(h.shortcuts)
	h.toEnd = make([]float64, sCount)
	done := make([]bool, sCount)
	for i := range h.shortcuts {
		h.toEnd[i] = float64(h.shortcuts[i].toPt.Distance(endPt) * minCost)
	}
	for step := 0; step < sCount; step++ {
		bestIdx := -1
		bestVal := math.Inf(1)
		for i := 0; i < sCount; i++ {
			if !done[i] && h.toEnd[i] < bestVal {
				bestVal = h.toEnd[i]
				bestIdx = i
			}
		}
		if bestIdx < 0 {
			break
		}
		done[bestIdx] = true
		chosen := h.shortcuts[bestIdx]
		chosenTotal := chosen.cost + bestVal
		for i := 0; i < sCount; i++ {
			if done[i] {
				continue
			}
			cand := float64(h.shortcuts[i].toPt.Distance(chosen.fromPt)*minCost) + chosenTotal
			if cand < h.toEnd[i] {
				h.toEnd[i] = cand
			}
		}
	}
	return h
}

func (h astarHeuristic) estimate(pt Vec3) float64 {
	best := float64(pt.Distance(h.endPt) * h.minAreaCost)
	for i, sc := range h.shortcuts {
		cand := float64(pt.Distance(sc.fromPt)*h.minAreaCost) + sc.cost + h.toEnd[i]
		if cand < best {
			best = cand
		}
	}
	return best
}

func (m *NavMesh) astarCorridor(startPoly, endPoly int, startPt, endPt Vec3, extraRadius float64, filter QueryFilter) ([]int, []astarLinkEdge, float64, bool) {
	nPolys := len(m.Polys)
	nodes := make([]astarNode, nPolys)
	inOpen := make([]bool, nPolys)
	closed := make([]bool, nPolys)
	seen := make([]bool, nPolys)

	for i := range nodes {
		nodes[i] = astarNode{poly: i, parent: -1, viaLink: -1, g: math.Inf(1), f: math.Inf(1)}
	}
	offMeshAdjList := m.buildOffMeshAdj(nPolys, filter)
	heur := newAstarHeuristic(endPt, filter, offMeshAdjList)

	h0 := heur.estimate(startPt)
	nodes[startPoly] = astarNode{
		poly:    startPoly,
		parent:  -1,
		viaLink: -1,
		entry:   startPt,
		g:       0,
		h:       h0,
		f:       h0,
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
			// The leg to the portal is travelled in the current polygon;
			// entering the destination adds its final leg in that polygon
			// and completes the cost, so it compares exactly.
			stepCost := float64(edgeLen * filter.costFor(curPoly.Area))
			candG := curNode.g + stepCost
			candH := heur.estimate(portalMid)
			if nbIdx == endPoly {
				candG += float64(portalMid.Distance(endPt) * filter.costFor(nbPoly.Area))
				candH = 0
			}
			candF := candG + candH

			if !seen[nbIdx] || candG < nodes[nbIdx].g-navEpsilon {
				nodes[nbIdx] = astarNode{
					poly:    nbIdx,
					parent:  curIdx,
					viaLink: -1,
					entry:   portalMid,
					g:       candG,
					h:       candH,
					f:       candF,
				}
				seen[nbIdx] = true
				heap.push(nbIdx)
				inOpen[nbIdx] = true
			}
		}

		if offMeshAdjList != nil {
			for _, edge := range offMeshAdjList[curIdx] {
				nbIdx := edge.toPoly
				if closed[nbIdx] {
					continue
				}
				walkCost := float64(curNode.entry.Distance(edge.fromPt) * filter.costFor(curPoly.Area))
				candG := curNode.g + walkCost + edge.cost
				candH := heur.estimate(edge.toPt)
				if nbIdx == endPoly {
					candG += float64(edge.toPt.Distance(endPt) * filter.costFor(m.Polys[nbIdx].Area))
					candH = 0
				}
				candF := candG + candH
				if !seen[nbIdx] || candG < nodes[nbIdx].g-navEpsilon {
					nodes[nbIdx] = astarNode{
						poly:     nbIdx,
						parent:   curIdx,
						viaLink:  edge.linkIdx,
						linkFrom: edge.fromPt,
						linkTo:   edge.toPt,
						entry:    edge.toPt,
						g:        candG,
						h:        candH,
						f:        candF,
					}
					seen[nbIdx] = true
					heap.push(nbIdx)
					inOpen[nbIdx] = true
				}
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
	var linkSteps []astarLinkEdge
	for i := 1; i < len(corridor); i++ {
		nd := &nodes[corridor[i]]
		if nd.viaLink >= 0 {
			linkSteps = append(linkSteps, astarLinkEdge{
				corridorIdx: i - 1,
				linkIdx:     nd.viaLink,
				from:        nd.linkFrom,
				to:          nd.linkTo,
			})
		}
	}
	total := nodes[target].g
	if !reached {
		// Partial paths end at the closest point on the last corridor
		// polygon (as FindPath computes finalEnd); charge that final leg
		// in the polygon it is travelled in.
		pt, _ := m.ClosestPointOnPoly(endPt, target)
		total += float64(nodes[target].entry.Distance(pt) * filter.costFor(m.Polys[target].Area))
	}
	return corridor, linkSteps, total, reached
}

func (m *NavMesh) stringPullWithLinks(corridor []int, linkSteps []astarLinkEdge, startPt, endPt Vec3, extraRadius float64) ([]Vec3, []PathLinkStep) {
	if len(linkSteps) == 0 {
		return m.stringPull3D(corridor, startPt, endPt, extraRadius), nil
	}
	var waypoints []Vec3
	outLinks := make([]PathLinkStep, 0, len(linkSteps))
	appendSegment := func(pts []Vec3) {
		for _, p := range pts {
			if len(waypoints) == 0 || waypoints[len(waypoints)-1].Distance(p) > 1e-5 {
				waypoints = append(waypoints, p)
			}
		}
	}

	segStart := 0
	segStartPt := startPt
	for _, ls := range linkSteps {
		subCorridor := corridor[segStart : ls.corridorIdx+1]
		subWPs := m.stringPull3D(subCorridor, segStartPt, ls.from, extraRadius)
		appendSegment(subWPs)
		if len(waypoints) == 0 {
			waypoints = append(waypoints, ls.from)
		}
		wpIdx := len(waypoints) - 1
		if waypoints[wpIdx].Distance(ls.to) > 1e-5 {
			waypoints = append(waypoints, ls.to)
		}
		l := &m.OffMeshLinks[ls.linkIdx]
		outLinks = append(outLinks, PathLinkStep{
			WaypointIndex: wpIdx,
			LinkIndex:     ls.linkIdx,
			LinkID:        l.ID,
			Kind:          l.Kind,
			From:          ls.from,
			To:            ls.to,
		})
		segStart = ls.corridorIdx + 1
		segStartPt = ls.to
	}

	tailWPs := m.stringPull3D(corridor[segStart:], segStartPt, endPt, extraRadius)
	appendSegment(tailWPs)
	return waypoints, outLinks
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
		// Order (left, right) as seen from inside pa looking at the shared edge. The direction is
		// pa.Center toward the edge midpoint, which always crosses the edge. The line between the
		// two polygon centers does not: for a long thin polygon next to a wide one it can pass
		// beside the edge, which swaps left and right and sends the funnel to the wrong corner.
		// Left is positive triArea2D, right is negative triArea2D.
		mid := Vec3{X: (va.X + vb.X) / 2, Y: (va.Y + vb.Y) / 2, Z: (va.Z + vb.Z) / 2}
		if triArea2DXZ(pa.Center, mid, va) < 0 {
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
