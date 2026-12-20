package navmesh_test

import (
	"math"
	"sort"
	"sync"
	"testing"

	"m31labs.dev/gosx/game/navmesh"
)

func buildGridNavMesh(cols, rows int, cellSize float64) *navmesh.NavMesh {
	m := &navmesh.NavMesh{
		Version:     1,
		CellSize:    0.5,
		CellHeight:  0.2,
		AgentRadius: 0.25,
		AgentHeight: 1.8,
	}
	for r := 0; r <= rows; r++ {
		for c := 0; c <= cols; c++ {
			m.Verts = append(m.Verts, navmesh.Vec3{
				X: float64(c) * cellSize,
				Y: 0,
				Z: float64(r) * cellSize,
			})
		}
	}
	stride := cols + 1
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			v0 := int32(r*stride + c)
			v1 := v0 + 1
			v2 := v1 + int32(stride)
			v3 := v0 + int32(stride)
			m.Polys = append(m.Polys, navmesh.Poly{
				Verts:              []int32{v0, v1, v2, v3},
				Area:               1,
				Flags:              1,
				MinClearanceHeight: 3.0,
			})
		}
	}
	m.RecomputeBoundsAndAdjacency()
	return m
}

func TestDynamicObstacleCarvingIncrementalAndPathAround(t *testing.T) {
	// 4x4 grid of 5m cells ([0..20] x [0..20]) -> 16 base polygons.
	base := buildGridNavMesh(4, 4, 5.0)
	dyn := navmesh.NewDynamicNavMesh(base)

	start := navmesh.Vec3{X: 2.5, Y: 0, Z: 10.0}
	goal := navmesh.Vec3{X: 17.5, Y: 0, Z: 10.0}
	filter := navmesh.DefaultFilter()

	// Unobstructed path goes straight across Z=10.
	before, ok := dyn.Mesh().FindPath(start, goal, filter)
	if !ok || before.Partial {
		t.Fatalf("expected unobstructed path, got ok=%v partial=%v", ok, before.Partial)
	}
	if len(before.Waypoints) != 2 {
		t.Fatalf("expected straight 2-waypoint path, got %d waypoints", len(before.Waypoints))
	}

	// Carve a box obstacle directly in the middle at (10, 0, 10) blocking Z in [7, 13].
	boxID := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 10, Y: 0.5, Z: 10},
		HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 3.0},
		Yaw:         0.2,
	})
	stats := dyn.Stats()
	if stats.DirtyBasePolys == 0 || stats.DirtyBasePolys >= len(base.Polys) {
		t.Fatalf("expected incremental carve of affected polygons only, got dirty=%d of %d", stats.DirtyBasePolys, len(base.Polys))
	}

	carvedMesh := dyn.Mesh()
	// Center of obstacle must no longer lie on any walkable polygon.
	if _, inside := carvedMesh.PointInPolyXZ(navmesh.Vec3{X: 10, Z: 10}, 0); inside {
		t.Fatal("obstacle center should not be inside poly 0")
	}
	nearest, pt, okN := carvedMesh.FindNearestPoly(navmesh.Vec3{X: 10, Z: 10}, navmesh.Vec3{X: 10, Y: 2, Z: 10}, filter)
	if !okN || nearest < 0 || pt.DistanceXZ(navmesh.Vec3{X: 10, Z: 10}) < 1.0 {
		t.Fatalf("expected nearest walkable point outside carved box, got poly=%d pt=%+v", nearest, pt)
	}

	around, ok := carvedMesh.FindPath(start, goal, filter)
	if !ok || around.Partial {
		t.Fatalf("expected detour path around carved box, got ok=%v partial=%v", ok, around.Partial)
	}
	if len(around.Waypoints) < 3 {
		t.Fatalf("expected path to bend around carved box, got %+v", around.Waypoints)
	}
	if around.TotalCost <= before.TotalCost {
		t.Fatalf("detour cost %v should exceed unobstructed cost %v", around.TotalCost, before.TotalCost)
	}

	// Add a cylinder obstacle on another cell and move it, then remove both.
	cylID := dyn.AddObstacle(navmesh.Obstacle{
		Kind:   navmesh.ObstacleCylinder,
		Center: navmesh.Vec3{X: 12, Y: 0.5, Z: 6},
		Radius: 1.4,
		Height: 2.0,
	})
	if !dyn.UpdateObstacle(cylID, navmesh.Obstacle{
		Kind:   navmesh.ObstacleCylinder,
		Center: navmesh.Vec3{X: 10, Y: 0.5, Z: 14},
		Radius: 1.4,
		Height: 2.0,
	}) {
		t.Fatal("UpdateObstacle failed")
	}
	if !dyn.RemoveObstacle(boxID) || !dyn.RemoveObstacle(cylID) {
		t.Fatal("RemoveObstacle failed")
	}
	restored, ok := dyn.Mesh().FindPath(start, goal, filter)
	if !ok || restored.Partial || len(restored.Waypoints) != 2 {
		t.Fatalf("expected straight path restored after removing obstacles, got %+v", restored)
	}
}

func TestRVOCrowdAntipodalSwapCollisionFreeAndDeterministic(t *testing.T) {
	runSim := func() []navmesh.Vec3 {
		mesh := buildGridNavMesh(4, 4, 5.0)
		crowd := navmesh.NewCrowd(navmesh.CrowdConfig{
			CellSize: 2.5,
			Mesh:     mesh,
			Filter:   navmesh.DefaultFilter(),
		})
		const numAgents = 8
		center := navmesh.Vec3{X: 10, Y: 0, Z: 10}
		ringR := 5.5
		goals := make([]navmesh.Vec3, numAgents)
		ids := make([]int, numAgents)

		for i := 0; i < numAgents; i++ {
			ang := (2.0 * math.Pi * float64(i)) / float64(numAgents)
			pos := navmesh.Vec3{
				X: center.X + ringR*math.Cos(ang),
				Y: 0,
				Z: center.Z + ringR*math.Sin(ang),
			}
			goals[i] = navmesh.Vec3{
				X: center.X - ringR*math.Cos(ang),
				Y: 0,
				Z: center.Z - ringR*math.Sin(ang),
			}
			ids[i] = crowd.AddAgent(navmesh.CrowdAgent{
				Position:        pos,
				Radius:          0.45,
				MaxSpeed:        2.5,
				NeighborDist:    5.0,
				TimeHorizon:     2.0,
				TimeHorizonObst: 1.0,
				MaxNeighbors:    8,
			})
		}

		dt := 1.0 / 30.0
		for step := 0; step < 260; step++ {
			for i, id := range ids {
				ag, _ := crowd.Agent(id)
				toGoal := goals[i].Sub(ag.Position)
				toGoal.Y = 0
				dist := toGoal.Len()
				var pref navmesh.Vec3
				if dist > 0.1 {
					spd := math.Min(ag.MaxSpeed, dist/dt)
					pref = toGoal.Mul(spd / dist)
				}
				crowd.SetPreferredVelocity(id, pref)
			}
			crowd.Step(dt)

			// Verify no pair penetrates past combined radii tolerance.
			ags := crowd.Agents()
			for i := 0; i < len(ags); i++ {
				for j := i + 1; j < len(ags); j++ {
					d := ags[i].Position.DistanceXZ(ags[j].Position)
					minSep := ags[i].Radius + ags[j].Radius - 0.12
					if d < minSep {
						t.Fatalf("step %d: agents %d & %d collided: dist=%.4f < %.4f", step, ags[i].ID, ags[j].ID, d, minSep)
					}
				}
			}
		}

		out := make([]navmesh.Vec3, numAgents)
		for i, id := range ids {
			ag, _ := crowd.Agent(id)
			out[i] = ag.Position
			if d := ag.Position.DistanceXZ(goals[i]); d > 0.5 {
				t.Fatalf("agent %d did not reach goal: dist=%.3f", id, d)
			}
		}
		return out
	}

	first := runSim()
	second := runSim()
	for i := range first {
		if first[i] != second[i] {
			t.Fatalf("non-deterministic RVO2 position at agent %d: %+v vs %+v", i, first[i], second[i])
		}
	}
}

func TestRVOCrowdAvoidsCarvedObstacleBoundary(t *testing.T) {
	base := buildGridNavMesh(2, 2, 10.0)
	dyn := navmesh.NewDynamicNavMesh(base)
	dyn.AddObstacle(navmesh.Obstacle{
		Kind:     navmesh.ObstacleCylinder,
		Center:   navmesh.Vec3{X: 10, Y: 0.5, Z: 10},
		Radius:   1.5,
		Height:   2.0,
		Margin:   0.3,
		Segments: 8,
	})

	crowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0, Filter: navmesh.DefaultFilter()})
	crowd.SyncObstaclesFromDynamicNavMesh(dyn)

	id := crowd.AddAgent(navmesh.CrowdAgent{
		Position:        navmesh.Vec3{X: 4, Y: 0, Z: 10.2},
		Radius:          0.4,
		MaxSpeed:        3.0,
		NeighborDist:    4.0,
		TimeHorizon:     1.5,
		TimeHorizonObst: 1.2,
	})

	for step := 0; step < 80; step++ {
		ag, _ := crowd.Agent(id)
		goal := navmesh.Vec3{X: 16, Y: 0, Z: 10.2}
		dir := goal.Sub(ag.Position)
		if d := dir.Len(); d > 0.05 {
			crowd.SetPreferredVelocity(id, dir.Mul(math.Min(ag.MaxSpeed, d*5)/d))
		}
		crowd.Step(1.0 / 30.0)
	}
	ag, _ := crowd.Agent(id)
	if ag.Position.DistanceXZ(navmesh.Vec3{X: 10, Z: 10}) < 1.3 {
		t.Fatalf("agent walked inside carved obstacle: pos=%+v", ag.Position)
	}
}

func TestDynamicNavMeshAndCrowdRaceSafe(t *testing.T) {
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			base := buildGridNavMesh(3, 3, 5.0)
			dyn := navmesh.NewDynamicNavMesh(base)
			dyn.AddObstacle(navmesh.Obstacle{
				Kind:        navmesh.ObstacleBox,
				Center:      navmesh.Vec3{X: 7.5 + float64(id)*0.2, Z: 7.5},
				HalfExtents: navmesh.Vec3{X: 1, Y: 1, Z: 1},
			})
			crowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 3.0})
			crowd.SyncObstaclesFromDynamicNavMesh(dyn)
			for k := 0; k < 4; k++ {
				crowd.AddAgent(navmesh.CrowdAgent{
					Position:          navmesh.Vec3{X: 2 + float64(k), Z: 2},
					PreferredVelocity: navmesh.Vec3{X: 1.5, Z: 1.5},
				})
			}
			for step := 0; step < 20; step++ {
				crowd.Step(1.0 / 30.0)
			}
		}(g)
	}
	wg.Wait()
}

func TestDynamicNavMeshTileLocalInPlaceUpdateAndSlotReuse(t *testing.T) {
	// 16x16 = 256 base polygons ([0..80] x [0..80]).
	base := buildGridNavMesh(16, 16, 5.0)
	base.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:          navmesh.OffMeshPortal,
		Start:         navmesh.Vec3{X: 2.5, Y: 0, Z: 2.5},
		End:           navmesh.Vec3{X: 77.5, Y: 0, Z: 77.5},
		Cost:          10.0,
		Bidirectional: true,
	})
	dyn := navmesh.NewDynamicNavMesh(base)
	activePtr := dyn.Mesh()
	initPolys := len(activePtr.Polys)
	initVerts := len(activePtr.Verts)

	// Add an obstacle in the center of the grid; must update active mesh in-place without cloning.
	id := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 40, Y: 0.5, Z: 40},
		HalfExtents: navmesh.Vec3{X: 2.0, Y: 1.0, Z: 2.0},
	})
	if dyn.Mesh() != activePtr {
		t.Fatal("expected in-place update on d.active without full-mesh cloning")
	}
	stats := dyn.Stats()
	if stats.DirtyBasePolys == 0 || stats.DirtyBasePolys > 9 {
		t.Fatalf("expected small local dirty region (1..9 of 256), got %d", stats.DirtyBasePolys)
	}

	// Path across the carved center must succeed (routing around obstacle, and portal still bound).
	f := navmesh.DefaultFilter()
	res, ok := dyn.Mesh().FindPath(navmesh.Vec3{X: 32, Y: 0, Z: 40}, navmesh.Vec3{X: 48, Y: 0, Z: 40}, f)
	if !ok || res.Partial {
		t.Fatalf("expected complete detour path across carved tile, got ok=%v partial=%v", ok, res.Partial)
	}
	portalRes, ok := dyn.Mesh().FindPath(navmesh.Vec3{X: 2.5, Y: 0, Z: 2.5}, navmesh.Vec3{X: 77.5, Y: 0, Z: 77.5}, f)
	if !ok || portalRes.Partial || len(portalRes.Links) != 1 {
		t.Fatalf("expected OffMeshLink preserved after in-place carve, got ok=%v partial=%v links=%+v", ok, portalRes.Partial, portalRes.Links)
	}

	if !dyn.RemoveObstacle(id) {
		t.Fatal("RemoveObstacle failed")
	}

	// Repeated add/remove cycles must recycle poly & vertex slots without unbounded growth.
	for cycle := 0; cycle < 20; cycle++ {
		oid := dyn.AddObstacle(navmesh.Obstacle{
			Kind:   navmesh.ObstacleCylinder,
			Center: navmesh.Vec3{X: 22.5 + float64(cycle%3)*0.5, Y: 0.5, Z: 22.5},
			Radius: 1.5,
			Height: 2.0,
		})
		if dyn.Mesh() != activePtr {
			t.Fatal("expected in-place active mesh pointer across cycles")
		}
		if !dyn.RemoveObstacle(oid) {
			t.Fatalf("cycle %d RemoveObstacle failed", cycle)
		}
	}
	if len(activePtr.Polys) > initPolys+32 {
		t.Fatalf("poly slots grew unexpectedly after recycling: init=%d now=%d", initPolys, len(activePtr.Polys))
	}
	if len(activePtr.Verts) > initVerts+64 {
		t.Fatalf("vert slots grew unexpectedly after recycling: init=%d now=%d", initVerts, len(activePtr.Verts))
	}
}

func TestRVO3DHeightAwareAcrossFloors(t *testing.T) {
	// 1. Two agents at Y=0 and Y=3.0 (Height=1.8 -> no vertical overlap) moving head-on in XZ
	// must NOT avoid each other across floors.
	crowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0})
	idLow := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.5,
		Height:            1.8,
		MaxSpeed:          2.5,
		NeighborDist:      6.0,
	})
	idHigh := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 6, Y: 3.0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: -2.0, Z: 0},
		Radius:            0.5,
		Height:            1.8,
		MaxSpeed:          2.5,
		NeighborDist:      6.0,
	})
	// Static obstacle segment on ground floor (Y=0) crossing X=3 must block idLow? Wait: test obstacle at X=10 so
	// we first verify agent-agent cross-floor independence, then static obstacle height awareness separately.
	dt := 1.0 / 30.0
	for step := 0; step < 90; step++ {
		crowd.Step(dt)
		aLow, _ := crowd.Agent(idLow)
		aHigh, _ := crowd.Agent(idHigh)
		if math.Abs(aLow.Position.Z) > 1e-6 || math.Abs(aHigh.Position.Z) > 1e-6 {
			t.Fatalf("step %d: cross-floor agents unexpectedly deflected in Z: low=%+v high=%+v", step, aLow.Position, aHigh.Position)
		}
	}
	aLow, _ := crowd.Agent(idLow)
	aHigh, _ := crowd.Agent(idHigh)
	if aLow.Position.X < 5.5 || aHigh.Position.X > 0.5 {
		t.Fatalf("cross-floor agents should pass unobstructed: low=%+v high=%+v", aLow.Position, aHigh.Position)
	}

	// 2. Vertically overlapping agents (Y=0 with Height=3.5 vs Y=3.0 with Height=1.8) MUST avoid each other!
	crowdOverlap := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0})
	idTall := crowdOverlap.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.5,
		Height:            3.5,
		MaxSpeed:          2.5,
		NeighborDist:      6.0,
	})
	idUpper := crowdOverlap.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 4, Y: 3.0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: -2.0, Z: 0},
		Radius:            0.5,
		Height:            1.8,
		MaxSpeed:          2.5,
		NeighborDist:      6.0,
	})
	for step := 0; step < 60; step++ {
		crowdOverlap.Step(dt)
		tAg, _ := crowdOverlap.Agent(idTall)
		uAg, _ := crowdOverlap.Agent(idUpper)
		if d := tAg.Position.DistanceXZ(uAg.Position); d < tAg.Radius+uAg.Radius-0.12 {
			t.Fatalf("step %d: overlapping 3D agents collided: dist=%.4f", step, d)
		}
	}

	// 3. Static obstacle segment on ground floor (Y=0) is avoided by ground agent (Y=0)
	// and ignored by overpass agent (Y=3.0).
	crowdObst := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0})
	crowdObst.SetObstacleSegments([][2]navmesh.Vec3{
		{{X: 3, Y: 0, Z: -2}, {X: 3, Y: 0, Z: 2}},
	})
	gID := crowdObst.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.4,
		Height:            1.8,
		MaxSpeed:          2.0,
	})
	oID := crowdObst.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 3.0, Z: 0},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.4,
		Height:            1.8,
		MaxSpeed:          2.0,
	})
	for step := 0; step < 60; step++ {
		crowdObst.Step(dt)
	}
	gAg, _ := crowdObst.Agent(gID)
	oAg, _ := crowdObst.Agent(oID)
	if gAg.Position.X >= 3.0 {
		t.Fatalf("ground agent should be stopped/deflected by ground wall at X=3, got %+v", gAg.Position)
	}
	if oAg.Position.X < 3.5 || math.Abs(oAg.Position.Z) > 1e-6 {
		t.Fatalf("overpass agent at Y=3 should ignore ground wall at Y=0, got %+v", oAg.Position)
	}
}

func BenchmarkDynamicNavMeshAddRemove(b *testing.B) {
	base := buildGridNavMesh(20, 20, 4.0) // 400 base polys
	dyn := navmesh.NewDynamicNavMesh(base)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		x := 10.0 + float64(i%10)*6.0
		z := 10.0 + float64((i/10)%10)*6.0
		id := dyn.AddObstacle(navmesh.Obstacle{
			Kind:        navmesh.ObstacleBox,
			Center:      navmesh.Vec3{X: x, Y: 0.5, Z: z},
			HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 1.5},
		})
		dyn.RemoveObstacle(id)
	}
}

func TestDynamicNavMeshObstacleBlocksAndRestoresOffMeshLink(t *testing.T) {
	base := &navmesh.NavMesh{
		CellSize:    0.5,
		CellHeight:  0.2,
		AgentRadius: 0.4,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			// Left platform [0..8] x [0..4] at Y=0
			{X: 0, Z: 0}, {X: 0, Z: 4}, {X: 8, Z: 4}, {X: 8, Z: 0},
			// Right platform [12..20] x [0..4] at Y=0 (gap across X=8..12)
			{X: 12, Z: 0}, {X: 12, Z: 4}, {X: 20, Z: 4}, {X: 20, Z: 0},
		},
		Polys: []navmesh.Poly{
			{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1},
			{Verts: []int32{4, 5, 6, 7}, Area: 1, Flags: 1},
		},
	}
	base.RecomputeBoundsAndAdjacency()
	linkIdx := base.AddOffMeshLink(navmesh.OffMeshLink{
		Kind:   navmesh.OffMeshJump,
		Start:  navmesh.Vec3{X: 7.0, Y: 0, Z: 2.0},
		End:    navmesh.Vec3{X: 13.0, Y: 0, Z: 2.0},
		Radius: 1.0,
		Cost:   6.0,
		Area:   1,
		Flags:  1,
	})
	dyn := navmesh.NewDynamicNavMesh(base)
	f := navmesh.DefaultFilter()

	res, ok := dyn.Mesh().FindPath(navmesh.Vec3{X: 2, Y: 0, Z: 2}, navmesh.Vec3{X: 18, Y: 0, Z: 2}, f)
	if !ok || res.Partial || len(res.Links) != 1 {
		t.Fatalf("expected jump link active before obstacle, ok=%v partial=%v links=%+v", ok, res.Partial, res.Links)
	}

	// Place an obstacle covering Start (within its snap radius too).
	obsID := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 7.0, Y: 0.5, Z: 2.0},
		HalfExtents: navmesh.Vec3{X: 0.9, Y: 1.0, Z: 0.9},
	})
	if dyn.Mesh().OffMeshLinks[linkIdx].StartPoly >= 0 {
		t.Fatalf("expected blocked OffMeshLink StartPoly == -1, got %d", dyn.Mesh().OffMeshLinks[linkIdx].StartPoly)
	}
	blocked, ok := dyn.Mesh().FindPath(navmesh.Vec3{X: 2, Y: 0, Z: 2}, navmesh.Vec3{X: 18, Y: 0, Z: 2}, f)
	if ok && !blocked.Partial {
		t.Fatalf("expected complete path across blocked OffMeshLink to fail, got %+v", blocked)
	}

	// Removing obstacle must restore exact original Start/End and re-enable path.
	if !dyn.RemoveObstacle(obsID) {
		t.Fatal("RemoveObstacle failed")
	}
	if dyn.Mesh().OffMeshLinks[linkIdx].Start != (navmesh.Vec3{X: 7.0, Y: 0, Z: 2.0}) {
		t.Fatalf("expected original Start preserved, got %+v", dyn.Mesh().OffMeshLinks[linkIdx].Start)
	}
	restored, ok := dyn.Mesh().FindPath(navmesh.Vec3{X: 2, Y: 0, Z: 2}, navmesh.Vec3{X: 18, Y: 0, Z: 2}, f)
	if !ok || restored.Partial || len(restored.Links) != 1 {
		t.Fatalf("expected jump link restored after obstacle removal, ok=%v partial=%v links=%+v", ok, restored.Partial, restored.Links)
	}
}

func TestRVOSlopedObstacleSegmentHeightInterpolation(t *testing.T) {
	// Sloped obstacle rises from Y=0 at Z=-10 to Y=6 at Z=10.
	// Agent near Z=8 (where interpolated wall height is Y=5.4..7.2) at ground floor Y=0
	// must NOT treat the high end as blocking ground floor!
	crowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0})
	crowd.SetObstacleSegments([][2]navmesh.Vec3{
		{{X: 3, Y: 0, Z: -10}, {X: 3, Y: 6, Z: 10}},
	})
	highEndGround := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 0, Z: 8},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.4,
		Height:            1.8,
		MaxSpeed:          2.0,
	})
	lowEndGround := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 0, Y: 0, Z: -8},
		PreferredVelocity: navmesh.Vec3{X: 2.0, Z: 0},
		Radius:            0.4,
		Height:            1.8,
		MaxSpeed:          2.0,
	})
	dt := 1.0 / 30.0
	for i := 0; i < 60; i++ {
		crowd.Step(dt)
	}
	aHighEnd, _ := crowd.Agent(highEndGround)
	aLowEnd, _ := crowd.Agent(lowEndGround)
	if aHighEnd.Position.X < 3.5 {
		t.Fatalf("agent under elevated end of sloped wall (Y~5.4) should walk under at Y=0, got %+v", aHighEnd.Position)
	}
	if aLowEnd.Position.X >= 3.0 {
		t.Fatalf("agent at low end of sloped wall (Y~0.6) should avoid wall at X=3, got %+v", aLowEnd.Position)
	}
}

func sortSegments(segs [][2]navmesh.Vec3) [][2]navmesh.Vec3 {
	out := make([][2]navmesh.Vec3, len(segs))
	copy(out, segs)
	lessVec := func(a, b navmesh.Vec3) int {
		if a.X != b.X {
			if a.X < b.X {
				return -1
			}
			return 1
		}
		if a.Y != b.Y {
			if a.Y < b.Y {
				return -1
			}
			return 1
		}
		if a.Z != b.Z {
			if a.Z < b.Z {
				return -1
			}
			return 1
		}
		return 0
	}
	sort.Slice(out, func(i, j int) bool {
		if c := lessVec(out[i][0], out[j][0]); c != 0 {
			return c < 0
		}
		return lessVec(out[i][1], out[j][1]) < 0
	})
	return out
}

func assertSegmentsEqual(t *testing.T, got, want [][2]navmesh.Vec3) {
	t.Helper()
	sg := sortSegments(got)
	sw := sortSegments(want)
	if len(sg) != len(sw) {
		t.Fatalf("segment count mismatch: got %d want %d", len(sg), len(sw))
	}
	for i := range sg {
		if sg[i] != sw[i] {
			t.Fatalf("segment[%d] mismatch:\n got: %+v\nwant: %+v", i, sg[i], sw[i])
		}
	}
}

func TestDynamicNavMeshDirtyRegionsAndBoundarySegmentsInRegion(t *testing.T) {
	base := buildGridNavMesh(16, 16, 5.0) // [0..80] x [0..80]
	dyn := navmesh.NewDynamicNavMesh(base)
	filter := navmesh.DefaultFilter()

	if rev := dyn.Revision(); rev != 1 {
		t.Fatalf("expected initial revision 1, got %d", rev)
	}
	if regs := dyn.DirtyRegions(); len(regs) != 0 {
		t.Fatalf("expected no pending dirty regions initially, got %+v", regs)
	}

	// Add two distant obstacles; they should remain separate dirty regions.
	idA := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 10, Y: 0.5, Z: 10},
		HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 1.5},
	})
	dyn.AddObstacle(navmesh.Obstacle{
		Kind:     navmesh.ObstacleCylinder,
		Center:   navmesh.Vec3{X: 70, Y: 0.5, Z: 70},
		Radius:   1.5,
		Height:   2.0,
		Segments: 8,
	})
	if dyn.Revision() != 3 {
		t.Fatalf("expected revision 3 after two adds, got %d", dyn.Revision())
	}
	regs := dyn.TakeDirtyRegions()
	if len(regs) != 2 {
		t.Fatalf("expected 2 separate dirty regions for distant obstacles, got %d: %+v", len(regs), regs)
	}
	if len(dyn.DirtyRegions()) != 0 || dyn.Stats().DirtyRegionCount != 0 {
		t.Fatalf("expected dirty regions cleared after TakeDirtyRegions")
	}

	// Local boundary query around obstacle A should be much smaller than full mesh boundaries.
	fullSegs := dyn.BoundarySegments(filter)
	localSegs := dyn.BoundarySegmentsInRegion(regs[0], filter)
	if len(localSegs) == 0 || len(localSegs) >= len(fullSegs)/2 {
		t.Fatalf("expected small local boundary segment query, got %d of %d", len(localSegs), len(fullSegs))
	}

	// Move obstacle A far away -> old and new dirty regions tracked.
	if !dyn.UpdateObstacle(idA, navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 40, Y: 0.5, Z: 40},
		HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 1.5},
	}) {
		t.Fatal("UpdateObstacle failed")
	}
	moveRegs := dyn.DirtyRegions()
	if len(moveRegs) != 2 {
		t.Fatalf("expected 2 dirty regions (old and new) after distant move, got %+v", moveRegs)
	}
	dyn.ClearDirtyRegions()
	if len(dyn.DirtyRegions()) != 0 {
		t.Fatalf("expected ClearDirtyRegions to clear pending regions")
	}
	if dyn.Revision() != 4 {
		t.Fatalf("ClearDirtyRegions must not reset revision, got %d", dyn.Revision())
	}
}

func TestCrowdIncrementalDirtyRegionObstacleSyncMatchesFullRebuild(t *testing.T) {
	base := buildGridNavMesh(16, 16, 5.0) // 256 base polys
	dyn := navmesh.NewDynamicNavMesh(base)
	filter := navmesh.DefaultFilter()

	crowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0, Filter: filter})
	crowd.SyncObstaclesFromDynamicNavMesh(dyn)
	st := crowd.SyncStats()
	if st.FullRebuilds != 1 || st.IncrementalSyncs != 0 {
		t.Fatalf("expected 1 full rebuild on initial sync, got %+v", st)
	}
	assertSegmentsEqual(t, crowd.ActiveObstacleSegments(), dyn.BoundarySegments(filter))

	// No-op sync when revision unchanged.
	crowd.SyncObstaclesFromDynamicNavMesh(dyn)
	st = crowd.SyncStats()
	if st.SkippedSyncs != 1 || st.FullRebuilds != 1 || st.IncrementalSyncs != 0 {
		t.Fatalf("expected skipped sync on unchanged revision, got %+v", st)
	}

	totalPolys := len(dyn.Mesh().Polys)
	checkIncremental := func(label string) {
		t.Helper()
		prevInc := crowd.SyncStats().IncrementalSyncs
		crowd.SyncObstaclesFromDynamicNavMesh(dyn)
		cur := crowd.SyncStats()
		if cur.FullRebuilds != 1 {
			t.Fatalf("%s: expected no additional full rebuild, got %+v", label, cur)
		}
		if cur.IncrementalSyncs != prevInc+1 {
			t.Fatalf("%s: expected IncrementalSyncs=%d, got %+v", label, prevInc+1, cur)
		}
		if cur.LastDirtyPolys == 0 || cur.LastDirtyPolys >= totalPolys/2 {
			t.Fatalf("%s: expected local dirty poly update, got %d of %d", label, cur.LastDirtyPolys, totalPolys)
		}
		want := dyn.BoundarySegments(filter)
		assertSegmentsEqual(t, crowd.ActiveObstacleSegments(), want)
		if cur.ActiveSegments != len(want) {
			t.Fatalf("%s: ActiveSegments=%d want %d", label, cur.ActiveSegments, len(want))
		}
	}

	idBox := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 40, Y: 0.5, Z: 40},
		HalfExtents: navmesh.Vec3{X: 2.0, Y: 1.0, Z: 2.0},
	})
	checkIncremental("add box")

	dyn.UpdateObstacle(idBox, navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 42.5, Y: 0.5, Z: 40},
		HalfExtents: navmesh.Vec3{X: 2.0, Y: 1.0, Z: 2.0},
		Yaw:         0.35,
	})
	checkIncremental("move & rotate box")

	idCyl := dyn.AddObstacle(navmesh.Obstacle{
		Kind:     navmesh.ObstacleCylinder,
		Center:   navmesh.Vec3{X: 15, Y: 0.5, Z: 15},
		Radius:   1.5,
		Height:   2.0,
		Segments: 8,
	})
	checkIncremental("add cylinder")

	// Multiple mutations batched before a single incremental crowd sync.
	dyn.UpdateObstacle(idCyl, navmesh.Obstacle{
		Kind:     navmesh.ObstacleCylinder,
		Center:   navmesh.Vec3{X: 18, Y: 0.5, Z: 18},
		Radius:   1.5,
		Height:   2.0,
		Segments: 8,
	})
	dyn.RemoveObstacle(idBox)
	checkIncremental("batch update+remove")

	// Verify agent actually avoids the remaining moved cylinder.
	aid := crowd.AddAgent(navmesh.CrowdAgent{
		Position:          navmesh.Vec3{X: 12, Y: 0, Z: 18.2},
		PreferredVelocity: navmesh.Vec3{X: 3.0, Z: 0},
		Radius:            0.4,
		MaxSpeed:          3.0,
		TimeHorizonObst:   1.2,
	})
	for step := 0; step < 80; step++ {
		ag, _ := crowd.Agent(aid)
		dir := navmesh.Vec3{X: 26, Y: 0, Z: 18.2}.Sub(ag.Position)
		if d := dir.Len(); d > 0.05 {
			crowd.SetPreferredVelocity(aid, dir.Mul(math.Min(ag.MaxSpeed, d*5)/d))
		}
		crowd.Step(1.0 / 30.0)
	}
	ag, _ := crowd.Agent(aid)
	if ag.Position.DistanceXZ(navmesh.Vec3{X: 18, Z: 18}) < 1.3 {
		t.Fatalf("agent walked into incrementally synced cylinder: pos=%+v", ag.Position)
	}

	dyn.RemoveObstacle(idCyl)
	checkIncremental("remove cylinder")
}

func TestCrowdIncrementalSyncMultiCrowdAndHistoryOverflow(t *testing.T) {
	base := buildGridNavMesh(10, 10, 5.0)
	dyn := navmesh.NewDynamicNavMesh(base)
	filter := navmesh.DefaultFilter()

	fast := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0, Filter: filter})
	slow := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0, Filter: filter})
	fast.SyncObstaclesFromDynamicNavMesh(dyn)
	slow.SyncObstaclesFromDynamicNavMesh(dyn)

	id := dyn.AddObstacle(navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: 25, Y: 0.5, Z: 25},
		HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 1.5},
	})
	fast.SyncObstaclesFromDynamicNavMesh(dyn)
	assertSegmentsEqual(t, fast.ActiveObstacleSegments(), dyn.BoundarySegments(filter))

	// Move more than maxDirtyHistory (128) times without syncing slow.
	for i := 0; i < 140; i++ {
		dyn.UpdateObstacle(id, navmesh.Obstacle{
			Kind:        navmesh.ObstacleBox,
			Center:      navmesh.Vec3{X: 15 + float64(i%20)*1.0, Y: 0.5, Z: 25},
			HalfExtents: navmesh.Vec3{X: 1.5, Y: 1.0, Z: 1.5},
		})
		fast.SyncObstaclesFromDynamicNavMesh(dyn)
	}
	assertSegmentsEqual(t, fast.ActiveObstacleSegments(), dyn.BoundarySegments(filter))
	if fast.SyncStats().FullRebuilds != 1 {
		t.Fatalf("expected fast crowd to stay incremental, got %+v", fast.SyncStats())
	}

	slow.SyncObstaclesFromDynamicNavMesh(dyn)
	if slow.SyncStats().FullRebuilds != 2 {
		t.Fatalf("expected slow crowd to fall back to full rebuild after history overflow, got %+v", slow.SyncStats())
	}
	assertSegmentsEqual(t, slow.ActiveObstacleSegments(), dyn.BoundarySegments(filter))
}
