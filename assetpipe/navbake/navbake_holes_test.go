package navbake_test

import (
	"fmt"
	"math"
	"math/rand"
	"testing"

	"m31labs.dev/gosx/assetpipe/navbake"
	"m31labs.dev/gosx/game/navmesh"
)

type box struct{ minX, maxX, minZ, maxZ, height float64 }

const testAgentRadius = 0.59

func bakeBoxes(t *testing.T, floorMin, floorMax float64, boxes []box) *navmesh.NavMesh {
	t.Helper()
	var verts [][3]float64
	var tris [][3]int32
	verts, tris = appendQuad(verts, tris,
		[3]float64{floorMin, 0, floorMin}, [3]float64{floorMin, 0, floorMax},
		[3]float64{floorMax, 0, floorMax}, [3]float64{floorMax, 0, floorMin})
	for _, b := range boxes {
		verts, tris = appendBoxObstacle(verts, tris, b.minX, 0, b.minZ, b.maxX, b.height, b.maxZ)
	}
	nm, err := navbake.Bake(navbake.BakeConfig{
		Vertices: verts, Triangles: tris,
		CellSize: 0.36, CellHeight: 0.12,
		AgentHeight: 1.8, AgentRadius: testAgentRadius, AgentMaxClimb: 0.48,
		AgentMaxSlopeDeg: 45, MaxVertsPerPoly: 6, MinRegionArea: 4,
	})
	if err != nil {
		t.Fatal(err)
	}
	return nm
}

// groundPolyContains reports a ground-level (Y < 1) polygon containing (x, z).
func groundPolyContains(nm *navmesh.NavMesh, x, z float64) (int, bool) {
	for pi := range nm.Polys {
		if nm.Polys[pi].Center.Y > 1 {
			continue
		}
		if _, in := nm.PointInPolyXZ(navmesh.Vec3{X: x, Y: nm.Polys[pi].Center.Y, Z: z}, pi); in {
			return pi, true
		}
	}
	return -1, false
}

// requireObstaclesUncovered samples every box footprint, shrunk by the agent radius, and requires
// that no ground-level polygon covers a sample: a body standing there would be inside the box.
//
// A closed box is rasterised as surfaces only, so its interior can bake a small island at floor
// level, fully enclosed by the box walls. An island is not connected to the walkable floor and no
// path reaches it, so it is allowed; a covering polygon in the floor's connected component is not.
func requireObstaclesUncovered(t *testing.T, nm *navmesh.NavMesh, boxes []box) {
	t.Helper()
	comp := components(nm)
	ref, ok := groundPolyContains(nm, nm.BoundsMin.X+1.2, nm.BoundsMin.Z+1.2) // open floor corner outside every obstacle
	if !ok {
		t.Fatal("no polygon at the floor corner")
	}
	covers := func(x, z float64) (int, bool) {
		for pi := range nm.Polys {
			if nm.Polys[pi].Center.Y > 1 || comp[pi] != comp[ref] {
				continue
			}
			if _, in := nm.PointInPolyXZ(navmesh.Vec3{X: x, Y: nm.Polys[pi].Center.Y, Z: z}, pi); in {
				return pi, true
			}
		}
		return -1, false
	}
	for bi, b := range boxes {
		for x := b.minX + testAgentRadius; x <= b.maxX-testAgentRadius+1e-9; x += 0.2 {
			for z := b.minZ + testAgentRadius; z <= b.maxZ-testAgentRadius+1e-9; z += 0.2 {
				if pi, in := covers(x, z); in {
					t.Fatalf("box %d %+v: polygon %d covers the footprint at (%.2f, %.2f)", bi, b, pi, x, z)
				}
			}
		}
		// A box thinner than twice the radius has no shrunk footprint; test its centre.
		cx, cz := (b.minX+b.maxX)/2, (b.minZ+b.maxZ)/2
		if pi, in := covers(cx, cz); in {
			t.Fatalf("box %d %+v: polygon %d covers the centre (%.2f, %.2f)", bi, b, pi, cx, cz)
		}
	}
}

func TestNavBakeTwoObstaclesLeaveNoPolygonOverEither(t *testing.T) {
	boxes := []box{
		{-3, 3, -0.4, 0.4, 4}, // wall
		{14, 16, 14, 16, 4},   // second box
	}
	nm := bakeBoxes(t, -30, 30, boxes)
	requireObstaclesUncovered(t, nm, boxes)
}

func TestNavBakeRandomLayoutsLeaveNoPolygonOverObstacles(t *testing.T) {
	for seed := int64(1); seed <= 40; seed++ {
		rng := rand.New(rand.NewSource(seed))
		n := 2 + rng.Intn(5)
		var boxes []box
		for len(boxes) < n {
			cx, cz := -22+rng.Float64()*44, -22+rng.Float64()*44
			hx, hz := 0.4+rng.Float64()*3, 0.4+rng.Float64()*3
			b := box{cx - hx, cx + hx, cz - hz, cz + hz, 4}
			ok := true
			for _, o := range boxes { // keep obstacles 3 m apart so each is its own hole
				if b.minX-3 < o.maxX && b.maxX+3 > o.minX && b.minZ-3 < o.maxZ && b.maxZ+3 > o.minZ {
					ok = false
				}
			}
			if ok {
				boxes = append(boxes, b)
			}
		}
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			requireObstaclesUncovered(t, bakeBoxes(t, -30, 30, boxes), boxes)
		})
	}
}

func components(nm *navmesh.NavMesh) []int {
	comp := make([]int, len(nm.Polys))
	for i := range comp {
		comp[i] = -1
	}
	n := 0
	for i := range nm.Polys {
		if comp[i] >= 0 {
			continue
		}
		stack := []int{i}
		comp[i] = n
		for len(stack) > 0 {
			c := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			for _, nb := range nm.Polys[c].Neighbors {
				if nb >= 0 && comp[nb] < 0 {
					comp[nb] = n
					stack = append(stack, int(nb))
				}
			}
		}
		n++
	}
	return comp
}

// Two rooms joined by a 3.2 m doorway in a 0.8 m thick wall (a typical interior door), with seeded
// random furniture in both rooms. Each box is a hole in the floor region.
func TestNavBakeDoorwayJoinsTwoRooms(t *testing.T) {
	for seed := int64(0); seed <= 30; seed++ {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			// Wall at x in [-0.4, 0.4], gap z in [-1.6, 1.6]; floor 40 x 40.
			boxes := []box{
				{-0.4, 0.4, -20, -1.6, 5},
				{-0.4, 0.4, 1.6, 20, 5},
			}
			if seed > 0 { // seed 0 is the empty-rooms case
				rng := rand.New(rand.NewSource(seed))
				for len(boxes) < 2+2+rng.Intn(4) {
					cx, cz := -17+rng.Float64()*34, -17+rng.Float64()*34
					hx, hz := 0.5+rng.Float64()*1.5, 0.5+rng.Float64()*1.5
					b := box{cx - hx, cx + hx, cz - hz, cz + hz, 1.2}
					ok := math.Abs(cx) > 4 && !(math.Abs(cz) < 5 && math.Abs(cx) < 8) // keep the doorway clear
					for _, o := range boxes[2:] {
						if b.minX-3 < o.maxX && b.maxX+3 > o.minX && b.minZ-3 < o.maxZ && b.maxZ+3 > o.minZ {
							ok = false
						}
					}
					if ok {
						boxes = append(boxes, b)
					}
				}
			}
			nm := bakeBoxes(t, -20, 20, boxes)
			comp := components(nm)
			west, okW := groundPolyContains(nm, -18.5, 0)
			east, okE := groundPolyContains(nm, 18.5, 0)
			if !okW || !okE {
				t.Fatalf("no polygon in a room: west=%v east=%v", okW, okE)
			}
			if comp[west] != comp[east] {
				t.Fatalf("rooms are separate components (%d vs %d) although the doorway is 3.2 m wide", comp[west], comp[east])
			}
			res, found := nm.FindPath(navmesh.Vec3{X: -18.5, Y: 0, Z: 0}, navmesh.Vec3{X: 18.5, Y: 0, Z: 0}, navmesh.DefaultFilter())
			if !found || res.Partial {
				t.Fatalf("FindPath found=%v partial=%v, want a full path", found, res.Partial)
			}
			crossed := false
			for i := 0; i+1 < len(res.Waypoints); i++ {
				a, b := res.Waypoints[i], res.Waypoints[i+1]
				if (a.X < 0) != (b.X < 0) {
					z := a.Z + (b.Z-a.Z)*(0-a.X)/(b.X-a.X)
					if math.Abs(z) > 1.6-0.3 { // inside the gap with room for a 0.3 m body margin
						t.Fatalf("path crosses the wall line at z=%.2f, outside the gap", z)
					}
					crossed = true
				}
			}
			if !crossed {
				t.Fatalf("path never crosses the wall line: %+v", res.Waypoints)
			}
			requireObstaclesUncovered(t, nm, boxes)
		})
	}
}
