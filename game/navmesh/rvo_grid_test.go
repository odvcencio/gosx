package navmesh

import (
	"math/rand"
	"slices"
	"testing"
)

func TestObstacleGridSupercover(t *testing.T) {
	walls := [][2]Vec3{
		{{X: -9, Z: -6}, {X: 13, Z: 16}},
		{{X: -9, Z: 8}, {X: 13, Z: -14}},
		{{X: -3, Z: -5}, {X: -3, Z: 6.5}},
		{{X: -1.1, Z: -3}, {X: 7, Z: -3}},
		{{X: 0, Z: 0}, {X: 0, Z: 0}},
		{{X: -0.1, Z: -1.2}, {X: -1, Z: -3}},
	}
	rng := rand.New(rand.NewSource(841))
	for range 80 {
		coord := func() float64 { return rng.Float64()*80 - 40 }
		walls = append(walls, [2]Vec3{{X: coord(), Z: coord()}, {X: coord(), Z: coord()}})
	}
	c := NewCrowd(CrowdConfig{CellSize: 1})
	for range 2 {
		c.SetObstacleSegments(walls)
		for id, wall := range walls {
			for k := 0; k <= 256; k++ {
				f := float64(k) / 256
				a, b := wall[0], wall[1]
				p := vec2{x: a.X*(1-f) + b.X*f, z: a.Z*(1-f) + b.Z*f}
				if !slices.Contains(c.obstacleSegmentsNear(p, 0), id) {
					t.Fatalf("wall %d %+v omitted at %+v", id, wall, p)
				}
			}
			walls[id] = [2]Vec3{wall[1], wall[0]}
		}
		for b, h := range c.obstacleHeads {
			last := len(walls)
			for ; h >= 0; h = c.obstacleCells[h].next {
				id := c.obstacleCells[h].segment
				if id >= last {
					t.Fatalf("bucket %d contains duplicate or unordered wall %d", b, id)
				}
				last = id
			}
		}
	}
}

func TestObstacleGridCornerAndLongWalls(t *testing.T) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	c.SetObstacleSegments([][2]Vec3{{{X: 0.1, Z: 0.1}, {X: 10.1, Z: 10.1}}})
	for _, p := range []vec2{{x: 0.99, z: 1.01}, {x: 1.01, z: 0.99}} {
		if !slices.Contains(c.obstacleSegmentsNear(p, 0), 0) {
			t.Fatalf("missed corner cell at %+v", p)
		}
	}
	if got := len(c.obstacleCells); got > 31 {
		t.Fatalf("indexed %d cells for 10 corner crossings", got)
	}
	c.SetObstacleSegments([][2]Vec3{{{X: -1e9, Z: 1e9}, {X: 1e9, Z: -1e9}}})
	if got := len(c.obstacleCells); got != len(c.obstacleHeads) {
		t.Fatalf("long segment filled %d buckets, want %d", got, len(c.obstacleHeads))
	}
	if !slices.Contains(c.obstacleSegmentsNear(vec2{}, 0), 0) {
		t.Fatal("missed very long segment")
	}
}

func BenchmarkObstacleGridDiagonals(b *testing.B) {
	c := NewCrowd(CrowdConfig{CellSize: 1})
	segs := make([][2]Vec3, 64)
	for i := range segs {
		segs[i] = [2]Vec3{{X: 0.1, Z: float64(i) + 0.1}, {X: 64.4, Z: float64(i) + 48.3}}
	}
	c.SetObstacleSegments(segs)
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		c.SetObstacleSegments(segs)
	}
}
