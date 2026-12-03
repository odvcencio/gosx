package navmesh_test

import (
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
