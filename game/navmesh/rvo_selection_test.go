package navmesh

import (
	"math"
	"testing"
)

func TestQueryNeighborsExactOrderingAndBound(t *testing.T) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	c.AddAgent(CrowdAgent{ID: 1, Position: Vec3{}, NeighborDist: 10, MaxNeighbors: 3})
	// Distances differ below the former tolerance; exact ordering must prevail.
	c.AddAgent(CrowdAgent{ID: 9, Position: Vec3{X: 1 + 1e-13}})
	c.AddAgent(CrowdAgent{ID: 8, Position: Vec3{X: 1}})
	c.AddAgent(CrowdAgent{ID: 7, Position: Vec3{X: -1}})
	c.AddAgent(CrowdAgent{ID: 6, Position: Vec3{X: 2}})
	c.rebuildSpatialHash()
	nbs := c.queryNeighbors(0)
	if len(nbs) != 3 {
		t.Fatalf("got %d neighbors", len(nbs))
	}
	want := []int{7, 8, 9}
	for i, id := range want {
		if nbs[i].id != id {
			t.Fatalf("neighbor %d id=%d want %d", i, nbs[i].id, id)
		}
	}
}

func TestQueryNeighborsDenseMatchesExhaustive(t *testing.T) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	c.AddAgent(CrowdAgent{ID: 1000, Position: Vec3{}, NeighborDist: 20, MaxNeighbors: 11})
	for i := 1; i <= 300; i++ {
		x := float64((i*37)%101-50) / 5
		z := float64((i*71)%103-51) / 5
		c.AddAgent(CrowdAgent{ID: i, Position: Vec3{X: x, Z: z}})
	}
	c.rebuildSpatialHash()
	got := c.queryNeighbors(0)
	all := make([]agentNeighbor, 0, len(c.agents)-1)
	for i := 1; i < len(c.agents); i++ {
		d := vec2{x: c.agents[i].Position.X, z: c.agents[i].Position.Z}.len2()
		if d <= 400 {
			all = append(all, agentNeighbor{idx: i, id: c.agents[i].ID, distSq: d})
		}
	}
	less := func(a, b agentNeighbor) bool {
		if a.distSq != b.distSq {
			return a.distSq < b.distSq
		}
		if a.id != b.id {
			return a.id < b.id
		}
		return a.idx < b.idx
	}
	for i := 1; i < len(all); i++ {
		for j := i; j > 0 && less(all[j], all[j-1]); j-- {
			all[j], all[j-1] = all[j-1], all[j]
		}
	}
	if len(all) > 11 {
		all = all[:11]
	}
	if len(got) != len(all) {
		t.Fatalf("got %d want %d", len(got), len(all))
	}
	for i := range all {
		if got[i] != all[i] {
			t.Fatalf("at %d got %+v want %+v", i, got[i], all[i])
		}
	}
}

func BenchmarkQueryNeighborsDense(b *testing.B) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	c.AddAgent(CrowdAgent{ID: 1000, NeighborDist: 100, MaxNeighbors: 16})
	for i := 1; i <= 1000; i++ {
		a := float64(i) * 2 * math.Pi / 1000
		c.AddAgent(CrowdAgent{ID: i, Position: Vec3{X: 50 * math.Cos(a), Z: 50 * math.Sin(a)}})
	}
	c.rebuildSpatialHash()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.queryNeighbors(0)
	}
}

func TestQueryNeighborsTieByIDAndIndex(t *testing.T) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	c.AddAgent(CrowdAgent{ID: 10, NeighborDist: 5, MaxNeighbors: 0})
	c.AddAgent(CrowdAgent{ID: 5, Position: Vec3{X: 1}})
	c.AddAgent(CrowdAgent{ID: 5, Position: Vec3{X: -1}})
	c.rebuildSpatialHash()
	n := c.queryNeighbors(0)
	if n[0].idx != 1 || n[1].idx != 2 {
		t.Fatalf("tie order: %+v", n)
	}
}

func TestQueryNeighborsBoundedTiesByIDAndIndex(t *testing.T) {
	c := NewCrowd(CrowdConfig{CellSize: 10})
	c.AddAgent(CrowdAgent{ID: 100, NeighborDist: 2, MaxNeighbors: 3})
	c.AddAgent(CrowdAgent{ID: 5, Position: Vec3{X: 1}})
	c.AddAgent(CrowdAgent{ID: 9, Position: Vec3{X: -1}})
	c.AddAgent(CrowdAgent{ID: 5, Position: Vec3{Z: 1}})
	c.AddAgent(CrowdAgent{ID: 1, Position: Vec3{Z: -1}})
	c.rebuildSpatialHash()

	got := c.queryNeighbors(0)
	want := []agentNeighbor{
		{idx: 4, id: 1, distSq: 1},
		{idx: 1, id: 5, distSq: 1},
		{idx: 3, id: 5, distSq: 1},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d neighbors, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("neighbor %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}
