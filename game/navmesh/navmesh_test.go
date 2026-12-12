package navmesh_test

import (
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/game/navmesh"
)

func buildCorridorAndClearanceMesh() *navmesh.NavMesh {
	// L-shaped corridor + parallel narrow/low shortcut vs wide/tall detour.
	// Polys:
	//   0: Start room [0..4] x [0..4] at Y=0
	//   1: Narrow doorway [4..6] x [1.5..2.5] (width = 1.0m) -> connects 0 to 2
	//   2: Goal room [6..10] x [0..4] at Y=0
	//   3: Wide upper ramp [0..4] x [4..8] sloping Y=0 -> Y=1.0
	//   4: Upper bridge [4..6] x [4..8] at Y=1.0 (MinClearanceHeight = 1.3m)
	//   5: Wide descent [6..10] x [4..8] sloping Y=1.0 -> Y=0
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.2,
		AgentHeight: 1.0,
		Verts: []navmesh.Vec3{
			{0, 0, 0},   // 0
			{4, 0, 0},   // 1
			{4, 0, 1.5}, // 2
			{4, 0, 2.5}, // 3
			{4, 0, 4},   // 4
			{0, 0, 4},   // 5
			{6, 0, 1.5}, // 6
			{6, 0, 2.5}, // 7
			{6, 0, 0},   // 8
			{10, 0, 0},  // 9
			{10, 0, 4},  // 10
			{6, 0, 4},   // 11
			{0, 1, 8},   // 12
			{4, 1, 8},   // 13
			{6, 1, 8},   // 14
			{10, 0, 8},  // 15
			{4, 1, 4},   // 16 (bridge start at y=1? keep continuous y=0 at z=4)
		},
	}
	// Make continuous Y on z=4..8 ramp: z=4 at y=0, z=8 at y=1, except poly 4 bridge top at z=8 y=1.
	m.Verts[16] = navmesh.Vec3{X: 6, Y: 1, Z: 8}
	m.Verts = []navmesh.Vec3{
		{0, 0, 0},   // 0
		{4, 0, 0},   // 1
		{4, 0, 1.5}, // 2
		{4, 0, 2.5}, // 3
		{4, 0, 4},   // 4
		{0, 0, 4},   // 5
		{6, 0, 1.5}, // 6
		{6, 0, 2.5}, // 7
		{6, 0, 0},   // 8
		{10, 0, 0},  // 9
		{10, 0, 4},  // 10
		{6, 0, 4},   // 11
		{0, 1, 8},   // 12
		{4, 1, 8},   // 13
		{6, 1, 8},   // 14
		{10, 0, 8},  // 15
	}
	m.Polys = []navmesh.Poly{
		// 0: start room (split edge on x=4 so doorway shares exact edge 2-3, and z=4 edge 4-5)
		{Verts: []int32{0, 1, 2, 3, 4, 5}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		// 1: narrow doorway (width 1.0m)
		{Verts: []int32{2, 6, 7, 3}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		// 2: goal room
		{Verts: []int32{8, 9, 10, 11, 7, 6}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		// 3: wide upper-left ramp (shares 5-4 with poly 0)
		{Verts: []int32{5, 4, 13, 12}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		// 4: wide bridge (low ceiling clearance = 1.4m, shares 4-13 with poly 3 and 11-14 with poly 5)
		{Verts: []int32{4, 11, 14, 13}, Area: 1, Flags: 1, MinClearanceHeight: 1.4},
		// 5: wide descent (shares 11-10 with poly 2)
		{Verts: []int32{11, 10, 15, 14}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
	}
	m.RecomputeBoundsAndAdjacency()
	return m
}

func TestNavMeshAStarFunnelAndClearance(t *testing.T) {
	m := buildCorridorAndClearanceMesh()

	// Binary round-trip check.
	bin, err := m.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	m2, err := navmesh.UnmarshalBinary(bin)
	if err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}
	if m2.Digest() != m.Digest() {
		t.Fatalf("binary round-trip digest mismatch")
	}

	start := navmesh.Vec3{X: 1, Y: 0, Z: 2}
	end := navmesh.Vec3{X: 9, Y: 0, Z: 2}

	// 1. Small agent (radius 0.25, height 1.2) takes the direct narrow doorway shortcut (polys 0 -> 1 -> 2).
	fSmall := navmesh.DefaultFilter()
	fSmall.AgentRadius = 0.25
	fSmall.AgentHeight = 1.2
	resSmall, ok := m2.FindPath(start, end, fSmall)
	if !ok || resSmall.Partial {
		t.Fatalf("expected complete path for small agent, got ok=%v partial=%v", ok, resSmall.Partial)
	}
	if len(resSmall.Polys) != 3 || resSmall.Polys[1] != 1 {
		t.Fatalf("small agent should use narrow shortcut poly 1, got corridor %v", resSmall.Polys)
	}
	// String-pulling funnel should yield a straight line [start, end] (2 waypoints).
	if len(resSmall.Waypoints) != 2 {
		t.Fatalf("funnel did not pull straight line through doorway: waypoints=%v", resSmall.Waypoints)
	}

	// 2. Wide agent (radius 0.75 -> extraRadius=0.55 -> 2*extraRadius=1.1m > 1.0m doorway)
	// with low height (1.2m) takes the wide bridge detour (polys 0 -> 3 -> 4 -> 5 -> 2)!
	fWide := navmesh.DefaultFilter()
	fWide.AgentRadius = 0.75
	fWide.AgentHeight = 1.2
	resWide, ok := m2.FindPath(start, end, fWide)
	if !ok || resWide.Partial {
		t.Fatalf("expected complete detour path for wide agent, got ok=%v", ok)
	}
	if len(resWide.Polys) != 5 || resWide.Polys[2] != 4 {
		t.Fatalf("wide agent should detour over bridge poly 4, got corridor %v", resWide.Polys)
	}
	// Verify 3D waypoints climb up to Y > 0 on the bridge and back down to Y=0.
	maxY := 0.0
	for _, wp := range resWide.Waypoints {
		if wp.Y > maxY {
			maxY = wp.Y
		}
	}
	if maxY <= 0.1 {
		t.Fatalf("expected 3D waypoints to climb bridge ramp, maxY=%v", maxY)
	}

	// 3. Tall wide agent (radius 0.75, height 1.8 > bridge clearance 1.4) cannot fit either path -> partial path!
	fTallWide := navmesh.DefaultFilter()
	fTallWide.AgentRadius = 0.75
	fTallWide.AgentHeight = 1.8
	resBlocked, ok := m2.FindPath(start, end, fTallWide)
	if !ok || !resBlocked.Partial {
		t.Fatalf("expected partial/blocked path for tall wide agent, got ok=%v partial=%v polys=%v", ok, resBlocked.Partial, resBlocked.Polys)
	}
}

func TestNavMeshFunnelPullsTautCornerAndRaycast(t *testing.T) {
	// L-corner around (4, 0, 4).
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.2,
		Verts: []navmesh.Vec3{
			{0, 0, 0},
			{4, 0, 0},
			{4, 0, 4},
			{0, 0, 4},
			{8, 0, 4},
			{8, 0, 8},
			{0, 0, 8},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1},
			{Verts: []int32{3, 2, 4, 5, 6}, Area: 1, Flags: 1},
		},
	}
	m.RecomputeBoundsAndAdjacency()

	f := navmesh.DefaultFilter()
	res, ok := m.FindPath(navmesh.Vec3{X: 3.5, Z: 0.5}, navmesh.Vec3{X: 7.5, Z: 4.5}, f)
	if !ok || res.Partial {
		t.Fatalf("FindPath L-corner failed: ok=%v", ok)
	}
	if len(res.Waypoints) != 3 {
		t.Fatalf("expected 3 taut waypoints [start, corner(4,0,4), end], got %v", res.Waypoints)
	}
	if math.Abs(res.Waypoints[1].X-4) > 1e-6 || math.Abs(res.Waypoints[1].Z-4) > 1e-6 {
		t.Fatalf("funnel apex = %+v, want (4, 0, 4)", res.Waypoints[1])
	}

	// Raycast inside poly 0 -> hits outer wall at x=4, z=2.
	hp, ht, _, hit := m.Raycast(navmesh.Vec3{X: 1, Z: 2}, navmesh.Vec3{X: 6, Z: 2}, f)
	if !hit {
		t.Fatalf("expected raycast to hit wall at x=4")
	}
	if math.Abs(hp.X-4) > 1e-4 || math.Abs(ht-0.6) > 1e-4 {
		t.Fatalf("raycast hit = %+v (t=%v), want x=4 t=0.6", hp, ht)
	}
}

func TestBVHFindNearestPolyEquivalenceAndTieBreak(t *testing.T) {
	// Build a 12x12 grid plus two coincident polygons (indices 144 and 145)
	// to verify both BVH accuracy vs linear scan and exact lowest-index tie-breaking.
	m := &navmesh.NavMesh{Version: 1, AgentRadius: 0.25, AgentHeight: 1.8}
	const cols, rows = 12, 12
	const cell = 2.0
	for r := 0; r <= rows; r++ {
		for c := 0; c <= cols; c++ {
			m.Verts = append(m.Verts, navmesh.Vec3{X: float64(c) * cell, Y: 0, Z: float64(r) * cell})
		}
	}
	stride := cols + 1
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			v0 := int32(r*stride + c)
			m.Polys = append(m.Polys, navmesh.Poly{
				Verts: []int32{v0, v0 + 1, v0 + 1 + int32(stride), v0 + int32(stride)},
				Area:  1, Flags: 1, MinClearanceHeight: 3.0,
			})
		}
	}
	// Add two identical isolated polygons at [30..32] x [30..32] to test tie-break by lowest index.
	baseV := int32(len(m.Verts))
	m.Verts = append(m.Verts,
		navmesh.Vec3{X: 30, Y: 0, Z: 30},
		navmesh.Vec3{X: 32, Y: 0, Z: 30},
		navmesh.Vec3{X: 32, Y: 0, Z: 32},
		navmesh.Vec3{X: 30, Y: 0, Z: 32},
	)
	m.Polys = append(m.Polys,
		navmesh.Poly{Verts: []int32{baseV, baseV + 1, baseV + 2, baseV + 3}, Area: 1, Flags: 1},
		navmesh.Poly{Verts: []int32{baseV, baseV + 1, baseV + 2, baseV + 3}, Area: 1, Flags: 1},
	)
	m.RecomputeBoundsAndAdjacency()

	f := navmesh.DefaultFilter()
	queries := []struct {
		pos navmesh.Vec3
		ext navmesh.Vec3
	}{
		{navmesh.Vec3{X: 1.3, Y: 0.2, Z: 5.7}, navmesh.Vec3{X: 2, Y: 2, Z: 2}},
		{navmesh.Vec3{X: 23.9, Y: 0, Z: 23.9}, navmesh.Vec3{X: 3, Y: 2, Z: 3}},
		{navmesh.Vec3{X: -3.0, Y: 0, Z: 10.0}, navmesh.Vec3{X: 4, Y: 2, Z: 4}},
		{navmesh.Vec3{X: -3.0, Y: 0, Z: 10.0}, navmesh.Vec3{X: 1, Y: 1, Z: 1}}, // out of range
		{navmesh.Vec3{X: 15.0, Y: 1.5, Z: 15.0}, navmesh.Vec3{}},               // unbounded
		{navmesh.Vec3{X: 31.0, Y: 0, Z: 31.0}, navmesh.Vec3{X: 2, Y: 2, Z: 2}},
	}

	for qi, q := range queries {
		gotIdx, gotPt, gotOK := m.FindNearestPoly(q.pos, q.ext, f)

		// Exhaustive linear reference check.
		qmin, qmax := q.pos.Sub(q.ext), q.pos.Add(q.ext)
		useBounds := q.ext.X > 0 || q.ext.Y > 0 || q.ext.Z > 0
		wantIdx := -1
		wantPt := navmesh.Vec3{}
		wantDist2 := math.Inf(1)
		for i := range m.Polys {
			p := &m.Polys[i]
			if useBounds && (p.BoundsMax.X < qmin.X || p.BoundsMin.X > qmax.X ||
				p.BoundsMax.Y < qmin.Y || p.BoundsMin.Y > qmax.Y ||
				p.BoundsMax.Z < qmin.Z || p.BoundsMin.Z > qmax.Z) {
				continue
			}
			cp, inside := m.ClosestPointOnPoly(q.pos, i)
			d := cp.Sub(q.pos)
			d2 := d.Len2()
			if inside {
				d2 *= 0.9999
			}
			if d2 < wantDist2 {
				wantDist2 = d2
				wantIdx = i
				wantPt = cp
			}
		}
		if gotOK != (wantIdx >= 0) || gotIdx != wantIdx || gotPt.Distance(wantPt) > 1e-9 {
			t.Fatalf("query %d (%+v, ext=%+v): BVH=(%d, %+v, %v), linear=(%d, %+v, %v)",
				qi, q.pos, q.ext, gotIdx, gotPt, gotOK, wantIdx, wantPt, wantIdx >= 0)
		}
	}

	// Tie-break must pick index 144 (lowest) over 145.
	tieIdx, _, ok := m.FindNearestPoly(navmesh.Vec3{X: 31, Y: 0, Z: 31}, navmesh.Vec3{X: 2, Y: 2, Z: 2}, f)
	if !ok || tieIdx != len(m.Polys)-2 {
		t.Fatalf("tie-break expected lowest poly index %d, got %d (ok=%v)", len(m.Polys)-2, tieIdx, ok)
	}

	// Lazy BVH build without explicit RecomputeBoundsAndAdjacency.
	lazy := &navmesh.NavMesh{
		Verts: []navmesh.Vec3{{0, 0, 0}, {4, 0, 0}, {4, 0, 4}, {0, 0, 4}},
		Polys: []navmesh.Poly{{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1}},
	}
	idx, pt, ok := lazy.FindNearestPoly(navmesh.Vec3{X: 2, Y: 0, Z: 2}, navmesh.Vec3{X: 1, Y: 1, Z: 1}, f)
	if !ok || idx != 0 || pt.Distance(navmesh.Vec3{X: 2, Y: 0, Z: 2}) > 1e-6 {
		t.Fatalf("lazy BVH failed: idx=%d pt=%+v ok=%v", idx, pt, ok)
	}
}

func TestOffMeshLinkOneWayBidirectionalFilterAndBinary(t *testing.T) {
	// Two disconnected platforms separated by an open chasm:
	//   Poly 0: [0..4] x [0..4] at Y=0
	//   Poly 1: [7..11] x [0..4] at Y=2
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.3,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{0, 0, 0}, {4, 0, 0}, {4, 0, 4}, {0, 0, 4},
			{7, 2, 0}, {11, 2, 0}, {11, 2, 4}, {7, 2, 4},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
			{Verts: []int32{4, 5, 6, 7}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		},
	}
	m.RecomputeBoundsAndAdjacency()

	// 1. Add a one-way jump link from (3.5, 0, 2) to (7.5, 2, 2).
	jumpIdx := m.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:          navmesh.OffMeshJump,
		Start:         navmesh.Vec3{X: 3.5, Y: 0, Z: 2.0},
		End:           navmesh.Vec3{X: 7.5, Y: 2, Z: 2.0},
		Cost:          4.5,
		Bidirectional: false,
		Area:          2,
		Flags:         4,
	})
	if jumpIdx != 0 {
		t.Fatalf("expected link index 0, got %d", jumpIdx)
	}
	if m.OffMeshLinks[0].StartPoly != 0 || m.OffMeshLinks[0].EndPoly != 1 {
		t.Fatalf("expected link bound 0->1, got %d->%d", m.OffMeshLinks[0].StartPoly, m.OffMeshLinks[0].EndPoly)
	}

	f := navmesh.DefaultFilter()
	start := navmesh.Vec3{X: 0.5, Y: 0, Z: 1.0}
	end := navmesh.Vec3{X: 10.5, Y: 2, Z: 3.0}

	fwd, ok := m.FindPath(start, end, f)
	if !ok || fwd.Partial {
		t.Fatalf("forward path across one-way OffMeshLink failed: ok=%v partial=%v", ok, fwd.Partial)
	}
	if len(fwd.Links) != 1 || fwd.Links[0].Kind != navmesh.OffMeshJump || fwd.Links[0].LinkIndex != 0 {
		t.Fatalf("expected 1 OffMeshJump step in PathResult.Links, got %+v", fwd.Links)
	}
	lp := fwd.Links[0]
	if fwd.Waypoints[lp.WaypointIndex].Distance(lp.From) > 1e-5 ||
		fwd.Waypoints[lp.WaypointIndex+1].Distance(lp.To) > 1e-5 {
		t.Fatalf("PathResult.Links waypoint index mismatch: link=%+v wps=%+v", lp, fwd.Waypoints)
	}

	// Reverse path must NOT cross the one-way link.
	rev, ok := m.FindPath(end, start, f)
	if !ok || !rev.Partial || len(rev.Links) != 0 {
		t.Fatalf("reverse path should be partial without using one-way link, got ok=%v partial=%v links=%+v", ok, rev.Partial, rev.Links)
	}

	// Filter exclusion must block the link.
	fNoJump := navmesh.DefaultFilter()
	fNoJump.ExcludeFlags = 4
	blocked, ok := m.FindPath(start, end, fNoJump)
	if !ok || !blocked.Partial || len(blocked.Links) != 0 {
		t.Fatalf("excluded OffMeshLink should block path, got ok=%v partial=%v links=%+v", ok, blocked.Partial, blocked.Links)
	}

	// 2. Add a bidirectional ladder link and verify binary v2 round-trip.
	m.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:          navmesh.OffMeshLadder,
		Start:         navmesh.Vec3{X: 3.5, Y: 0, Z: 3.5},
		End:           navmesh.Vec3{X: 7.5, Y: 2, Z: 3.5},
		Cost:          6.0,
		Bidirectional: true,
		Area:          3,
		Flags:         8,
	})
	bin, err := m.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary: %v", err)
	}
	decoded, err := navmesh.UnmarshalBinary(bin)
	if err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}
	if decoded.Digest() != m.Digest() || len(decoded.OffMeshLinks) != 2 {
		t.Fatalf("binary round-trip mismatch: digest %x!=%x links=%d", decoded.Digest(), m.Digest(), len(decoded.OffMeshLinks))
	}

	revBi, ok := decoded.FindPath(end, start, f)
	if !ok || revBi.Partial || len(revBi.Links) != 1 || revBi.Links[0].Kind != navmesh.OffMeshLadder {
		t.Fatalf("reverse path over bidirectional ladder failed: ok=%v partial=%v links=%+v", ok, revBi.Partial, revBi.Links)
	}
}

func BenchmarkFindNearestPolyBVH(b *testing.B) {
	m := buildGridNavMesh(100, 100, 2.0) // 10,000 polygons
	f := navmesh.DefaultFilter()
	ext := navmesh.Vec3{X: 4, Y: 4, Z: 4}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		px := float64((i*37)%198) + 1.0
		pz := float64((i*73)%198) + 1.0
		if _, _, ok := m.FindNearestPoly(navmesh.Vec3{X: px, Y: 0, Z: pz}, ext, f); !ok {
			b.Fatal("expected hit")
		}
	}
}

func BenchmarkRecomputeBoundsAndAdjacency(b *testing.B) {
	m := buildGridNavMesh(50, 50, 2.0) // 2,500 polygons
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m.RecomputeBoundsAndAdjacency()
	}
}

func TestAStarAdmissibleHeuristicFindsOptimalShortcutPortal(t *testing.T) {
	// Start at X=0 -> choice between:
	//   - Direct polygon path to X=20 along a long detour via X=-100..20 or high-cost edge (cost 30)
	//   - Portal shortcut located slightly backwards at X=1 -> X=19 (link cost 1.0, total cost ~3.0)
	// With inadmissible Euclidean heuristic, A* stays on direct expensive route instead of detouring to portal.
	m := &navmesh.NavMesh{
		CellSize:    0.5,
		CellHeight:  0.2,
		AgentRadius: 0.3,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			// Poly 0: [0..4] x [0..4]
			{X: 0, Z: 0}, {X: 0, Z: 4}, {X: 4, Z: 4}, {X: 4, Z: 0},
			// Poly 1: [4..16] x [0..4] expensive bridge (Area 2, cost 10x -> 120)
			{X: 16, Z: 4}, {X: 16, Z: 0},
			// Poly 2: [16..22] x [0..4] goal island
			{X: 22, Z: 4}, {X: 22, Z: 0},
			// Poly 3: [-6..0] x [0..4] slightly behind start, holds portal entrance at X=-2!
			{X: -6, Z: 0}, {X: -6, Z: 4},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1},
			{Verts: []int32{3, 2, 4, 5}, Area: 2, Flags: 1},
			{Verts: []int32{5, 4, 6, 7}, Area: 1, Flags: 1},
			{Verts: []int32{8, 9, 1, 0}, Area: 1, Flags: 1},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	m.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:  navmesh.OffMeshPortal,
		Start: navmesh.Vec3{X: -2, Y: 0, Z: 2},
		End:   navmesh.Vec3{X: 18, Y: 0, Z: 2},
		Cost:  1.0,
		Area:  1,
		Flags: 1,
	})

	f := navmesh.DefaultFilter()
	f.AreaCost[2] = 10.0
	res, ok := m.FindPath(navmesh.Vec3{X: 2, Y: 0, Z: 2}, navmesh.Vec3{X: 20, Y: 0, Z: 2}, f)
	if !ok || res.Partial {
		t.Fatalf("FindPath failed: ok=%v partial=%v", ok, res.Partial)
	}
	if len(res.Links) != 1 {
		t.Fatalf("expected optimal path to backtrack to shortcut OffMeshPortal, got polys=%v links=%+v cost=%.2f", res.Polys, res.Links, res.TotalCost)
	}
	if res.TotalCost > 15.0 {
		t.Fatalf("expected shortcut total cost <= 15, got %.2f", res.TotalCost)
	}
}

// A start point that stands off the mesh edge snaps to the nearest polygon. When that polygon is a
// scrap cut off from the rest of the mesh, FindPath must use the next polygon that reaches the goal
// instead of returning a partial path.
func TestFindPathStartSnapSkipsDisconnectedScrap(t *testing.T) {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.2,
		AgentHeight: 1.0,
		Verts: []navmesh.Vec3{
			// Main floor [0..10] x [0..4] as two polygons.
			{0, 0, 0}, {5, 0, 0}, {5, 0, 4}, {0, 0, 4}, {10, 0, 0}, {10, 0, 4},
			// Scrap [2..3] x [4.5..5.5], not touching the main floor.
			{2, 0, 4.5}, {3, 0, 4.5}, {3, 0, 5.5}, {2, 0, 5.5},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1},
			{Verts: []int32{1, 4, 5, 2}, Area: 1, Flags: 1},
			{Verts: []int32{6, 7, 8, 9}, Area: 1, Flags: 1},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	start := navmesh.Vec3{X: 2.5, Y: 0, Z: 4.3} // 0.3 m past the main floor, 0.2 m from the scrap's edge
	goal := navmesh.Vec3{X: 9, Y: 0, Z: 2}
	// The nearest polygon to start is the main floor (distance 0.3) or the scrap (0.2).
	idx, _, _ := m.FindNearestPoly(start, navmesh.Vec3{X: 4, Y: 6, Z: 4}, navmesh.DefaultFilter())
	if idx != 2 {
		t.Fatalf("setup: nearest polygon = %d, want the scrap (2)", idx)
	}
	res, found := m.FindPath(start, goal, navmesh.DefaultFilter())
	if !found || res.Partial {
		t.Fatalf("FindPath found=%v partial=%v, want a full path", found, res.Partial)
	}
	last := res.Waypoints[len(res.Waypoints)-1]
	if math.Abs(last.X-goal.X) > 1e-6 || math.Abs(last.Z-goal.Z) > 1e-6 {
		t.Fatalf("path ends at %+v, want %+v", last, goal)
	}
	// A reachable polygon across a gap cannot replace a valid start.
	if r, ok := m.FindPath(navmesh.Vec3{X: 2.5, Z: 5}, goal, navmesh.DefaultFilter()); !ok || !r.Partial || r.Polys[0] != 2 {
		t.Fatalf("disconnected start moved off island: %+v", r)
	}
	// The same island remains reachable.
	m2 := *m
	res2, found2 := m2.FindPath(navmesh.Vec3{X: 2.5, Y: 0, Z: 5}, navmesh.Vec3{X: 2.5, Y: 0, Z: 5.4}, navmesh.DefaultFilter())
	if !found2 || res2.Partial {
		t.Fatalf("same-scrap path found=%v partial=%v", found2, res2.Partial)
	}
}

// The funnel must pick the corner of the portal that the straight line misses. This is a gallery
// from a shipped map: a convex room (A) borders a long thin triangle (B) along the edge
// (4.36,-13.80)-(14.08,-14.16). The line between the two polygon centers runs past that edge,
// which used to flip left and right and put the path corner at the far end of the edge.
func TestFindPathFunnelCornerWithThinNeighbour(t *testing.T) {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.2,
		AgentHeight: 1.0,
		Verts: []navmesh.Vec3{
			{14.08, 0, -14.16}, {14.08, 0, -10.92}, {9.04, 0, -10.92}, {4.36, 0, -11.28}, {4.36, 0, -13.80}, // A
			{-10.76, 0, -14.16}, // B tip
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3, 4}, Area: 1, Flags: 1},
			{Verts: []int32{5, 0, 4}, Area: 1, Flags: 1},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	start := navmesh.Vec3{X: 8.1, Y: 0, Z: -13.0}
	goal := navmesh.Vec3{X: -2, Y: 0, Z: -14.1}
	res, found := m.FindPath(start, goal, navmesh.DefaultFilter())
	if !found || res.Partial {
		t.Fatalf("found=%v partial=%v", found, res.Partial)
	}
	for _, w := range res.Waypoints[1 : len(res.Waypoints)-1] {
		if w.X > 4.5 {
			t.Fatalf("path has a corner at the far end of the portal: %+v", res.Waypoints)
		}
	}
}

func twoSquareMesh() *navmesh.NavMesh {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.3,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{0, 0, 0}, {4, 0, 0}, {4, 0, 4}, {0, 0, 4},
			{7, 2, 0}, {11, 2, 0}, {11, 2, 4}, {7, 2, 4},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
			{Verts: []int32{4, 5, 6, 7}, Area: 1, Flags: 1, MinClearanceHeight: 3.0},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	return m
}

func TestUnmarshalRejectsCountsBeyondRemainingBytes(t *testing.T) {
	bin, err := twoSquareMesh().MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	// Header plus the two count fields only: no vertex bytes follow.
	head := append([]byte(nil), bin[:104]...)
	binary.LittleEndian.PutUint32(head[96:100], ^uint32(0))
	if _, err := navmesh.UnmarshalBinary(head); err == nil {
		t.Fatal("huge vertex count accepted")
	}
	binary.LittleEndian.PutUint32(head[96:100], 8)
	binary.LittleEndian.PutUint32(head[100:104], ^uint32(0))
	if _, err := navmesh.UnmarshalBinary(head); err == nil {
		t.Fatal("huge poly count accepted")
	}
	// Poly header complete (87 bytes) but no vertex records for a huge nv.
	polyOff := 104 + 8*24
	trunc := append([]byte(nil), bin[:polyOff+87]...)
	binary.LittleEndian.PutUint32(trunc[polyOff:polyOff+4], ^uint32(0))
	if _, err := navmesh.UnmarshalBinary(trunc); err == nil {
		t.Fatal("huge per-poly vertex count accepted")
	}
}

func TestUnmarshalRejectsOutOfRangeReferences(t *testing.T) {
	bin, err := twoSquareMesh().MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := navmesh.UnmarshalBinary(bin); err != nil {
		t.Fatalf("valid mesh rejected: %v", err)
	}
	polyOff := 104 + 8*24
	entryOff := polyOff + 87 // first (vertex, neighbor) pair of poly 0

	badVert := append([]byte(nil), bin...)
	binary.LittleEndian.PutUint32(badVert[entryOff:entryOff+4], 9999)
	if _, err := navmesh.UnmarshalBinary(badVert); err == nil {
		t.Fatal("out-of-range vertex reference accepted")
	}

	badNb := append([]byte(nil), bin...)
	binary.LittleEndian.PutUint32(badNb[entryOff+4:entryOff+8], 9999)
	if _, err := navmesh.UnmarshalBinary(badNb); err == nil {
		t.Fatal("out-of-range neighbor reference accepted")
	}
}

func TestUnmarshalRejectsHugeLinkCount(t *testing.T) {
	m := twoSquareMesh()
	m.AddOffMeshLink(navmesh.OffMeshLink{
		Kind: navmesh.OffMeshJump, Start: navmesh.Vec3{X: 2, Y: 0, Z: 2}, End: navmesh.Vec3{X: 9, Y: 2, Z: 2},
		Bidirectional: true, Area: 1, Flags: 1,
	})
	bin, err := m.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	countOff := len(bin) - 4 - 81 // one link record follows the count
	trunc := append([]byte(nil), bin[:countOff+4]...)
	binary.LittleEndian.PutUint32(trunc[countOff:countOff+4], ^uint32(0))
	if _, err := navmesh.UnmarshalBinary(trunc); err == nil {
		t.Fatal("huge link count accepted")
	}
}

func TestBinaryRoundTripRestoresSnappedLinkEndpoints(t *testing.T) {
	m := twoSquareMesh()
	m.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:          navmesh.OffMeshJump,
		Start:         navmesh.Vec3{X: 2, Y: 0.5, Z: 2},
		End:           navmesh.Vec3{X: 9, Y: 2.5, Z: 2},
		Bidirectional: true, Area: 1, Flags: 1,
	})
	f := navmesh.DefaultFilter()
	start := navmesh.Vec3{X: 1, Y: 0, Z: 2}
	end := navmesh.Vec3{X: 10, Y: 2, Z: 2}
	before, ok := m.FindPath(start, end, f)
	if !ok || len(before.Links) != 1 {
		t.Fatalf("path before round-trip: ok=%v links=%+v", ok, before.Links)
	}
	bin, err := m.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := navmesh.UnmarshalBinary(bin)
	if err != nil {
		t.Fatal(err)
	}
	after, ok := decoded.FindPath(start, end, f)
	if !ok || len(after.Links) != 1 {
		t.Fatalf("path after round-trip: ok=%v links=%+v", ok, after.Links)
	}
	if after.Links[0].From != before.Links[0].From || after.Links[0].To != before.Links[0].To {
		t.Fatalf("link endpoints changed across round-trip: before %+v -> %+v, after %+v -> %+v",
			before.Links[0].From, before.Links[0].To, after.Links[0].From, after.Links[0].To)
	}
	if after.Links[0].From.Y != 0 || after.Links[0].To.Y != 2 {
		t.Fatalf("link endpoints not snapped to floors: %+v -> %+v", after.Links[0].From, after.Links[0].To)
	}
}

func TestFindPathChargesFinalLegAndAreaRates(t *testing.T) {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.3,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{0, 0, 0}, {1, 0, 0}, {2, 0, 0},
			{0, 0, 1}, {1, 0, 1}, {2, 0, 1},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 4, 3}, Area: 1, Flags: 1, MinClearanceHeight: 3},
			{Verts: []int32{1, 2, 5, 4}, Area: 2, Flags: 1, MinClearanceHeight: 3},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	centerL := navmesh.Vec3{X: 0.5, Y: 0, Z: 0.5}
	centerR := navmesh.Vec3{X: 1.5, Y: 0, Z: 0.5}

	f := navmesh.DefaultFilter()
	res, ok := m.FindPath(centerL, centerR, f)
	if !ok || res.Partial {
		t.Fatalf("adjacent path: ok=%v partial=%v", ok, res.Partial)
	}
	if math.Abs(res.TotalCost-1) > 1e-9 {
		t.Fatalf("unit-cost center-to-center TotalCost = %v, want 1", res.TotalCost)
	}

	f.AreaCost[2] = 3
	res, ok = m.FindPath(centerL, centerR, f)
	if !ok {
		t.Fatal("weighted adjacent path failed")
	}
	if math.Abs(res.TotalCost-2) > 1e-9 {
		t.Fatalf("weighted TotalCost = %v, want 2 (0.5 at rate 1 + 0.5 at rate 3)", res.TotalCost)
	}

	f2 := navmesh.DefaultFilter()
	f2.AreaCost[2] = 2
	res, ok = m.FindPath(navmesh.Vec3{X: 1.25, Y: 0, Z: 0.5}, navmesh.Vec3{X: 1.75, Y: 0, Z: 0.5}, f2)
	if !ok {
		t.Fatal("same-poly path failed")
	}
	if math.Abs(res.TotalCost-1) > 1e-9 {
		t.Fatalf("same-poly weighted TotalCost = %v, want 1 (0.5 at rate 2)", res.TotalCost)
	}
}

func rampTMesh(midY float64) *navmesh.NavMesh {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.25,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{0, 0, 0}, {2, 0, 0}, {2, 2, 4}, {0, 2, 4}, // west ramp, long east edge
			{4, 0, 0}, {4, midY, 2}, {4, 2, 4}, // east outer corners + midpoint level
			{2, midY, 2}, // shared midpoint on the sloping edge line
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1, MinClearanceHeight: 5},
			{Verts: []int32{1, 4, 5, 7}, Area: 1, Flags: 1, MinClearanceHeight: 5},
			{Verts: []int32{7, 5, 6, 2}, Area: 1, Flags: 1, MinClearanceHeight: 5},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	return m
}

func TestDynamicRebuildSplitsRampTJunction(t *testing.T) {
	f := navmesh.DefaultFilter()
	start := navmesh.Vec3{X: 1, Y: 1, Z: 2}
	goal := navmesh.Vec3{X: 3, Y: 1, Z: 2}

	connected := navmesh.NewDynamicNavMesh(rampTMesh(1)).Mesh()
	res, ok := connected.FindPath(start, goal, f)
	if !ok || res.Partial {
		t.Fatalf("ramp T-junction at interpolated height should connect: ok=%v partial=%v polys=%v", ok, res.Partial, res.Polys)
	}

	broken := navmesh.NewDynamicNavMesh(rampTMesh(3)).Mesh()
	// Goal on the raised east surface, so the nearest poly is unambiguously east.
	res, ok = broken.FindPath(start, navmesh.Vec3{X: 3, Y: 3, Z: 2}, f)
	if !ok || !res.Partial {
		t.Fatalf("midpoint moved off the edge should stay disconnected: ok=%v partial=%v", ok, res.Partial)
	}
}

func TestCrowdHeightOnlyFilterSurvivesNewCrowd(t *testing.T) {
	m := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.3,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{0, 0, 0}, {4, 0, 0}, {4, 0, 4}, {0, 0, 4},
			{0, 3, 0}, {4, 3, 0}, {4, 3, 4}, {0, 3, 4},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1, MinClearanceHeight: 1},
			{Verts: []int32{4, 5, 6, 7}, Area: 1, Flags: 1, MinClearanceHeight: 3},
		},
	}
	m.RecomputeBoundsAndAdjacency()
	crowd := navmesh.NewCrowd(navmesh.CrowdConfig{
		Mesh:   m,
		Filter: navmesh.QueryFilter{AgentHeight: 2},
	})
	id := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 2, Y: 1.2, Z: 2},
		PreferredVelocity: navmesh.Vec3{X: 0.5},
		Radius:            0.4,
		MaxSpeed:          1,
		NeighborDist:      4,
	})
	crowd.Step(0.1)
	ag, ok := crowd.Agent(id)
	if !ok {
		t.Fatal("agent missing")
	}
	if ag.Position.Y < 2.5 {
		t.Fatalf("agent clamped to low-clearance floor: Y=%v, want upper floor", ag.Position.Y)
	}
}
