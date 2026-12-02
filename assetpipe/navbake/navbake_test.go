package navbake_test

import (
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/assetpipe/navbake"
	"m31labs.dev/gosx/game/navmesh"
)

func appendQuad(verts [][3]float64, tris [][3]int32, a, b, c, d [3]float64) ([][3]float64, [][3]int32) {
	base := int32(len(verts))
	verts = append(verts, a, b, c, d)
	tris = append(tris, [3]int32{base, base + 1, base + 2}, [3]int32{base, base + 2, base + 3})
	return verts, tris
}

func appendBoxObstacle(verts [][3]float64, tris [][3]int32, minX, minY, minZ, maxX, maxY, maxZ float64) ([][3]float64, [][3]int32) {
	verts, tris = appendQuad(verts, tris,
		[3]float64{minX, maxY, minZ},
		[3]float64{minX, maxY, maxZ},
		[3]float64{maxX, maxY, maxZ},
		[3]float64{maxX, maxY, minZ},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{minX, minY, minZ}, [3]float64{maxX, minY, minZ}, [3]float64{maxX, maxY, minZ}, [3]float64{minX, maxY, minZ},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{maxX, minY, maxZ}, [3]float64{minX, minY, maxZ}, [3]float64{minX, maxY, maxZ}, [3]float64{maxX, maxY, maxZ},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{minX, minY, maxZ}, [3]float64{minX, minY, minZ}, [3]float64{minX, maxY, minZ}, [3]float64{minX, maxY, maxZ},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{maxX, minY, minZ}, [3]float64{maxX, minY, maxZ}, [3]float64{maxX, maxY, maxZ}, [3]float64{maxX, maxY, minZ},
	)
	return verts, tris
}

func TestNavBakeFloorWithPillarHoleRampAndLowCeiling(t *testing.T) {
	var verts [][3]float64
	var tris [][3]int32

	// Main floor 16m x 16m at Y=0.
	verts, tris = appendQuad(verts, tris,
		[3]float64{0, 0, 0},
		[3]float64{0, 0, 16},
		[3]float64{16, 0, 16},
		[3]float64{16, 0, 0},
	)

	// Central solid pillar [5..8] x [0..3] x [5..8] creating a hole in the navmesh.
	verts, tris = appendBoxObstacle(verts, tris, 5, 0, 5, 8, 3, 8)

	// Low ceiling slab [0..16] x [1.0..1.2] x [0..2] (only 1.0m headroom < 1.8m AgentHeight!).
	verts, tris = appendBoxObstacle(verts, tris, 0, 1.0, 0, 16, 1.2, 2.0)

	// Walkable ramp along X=[11..15], Z=[5..11] climbing from Y=0 to Y=1.5m.
	verts, tris = appendQuad(verts, tris,
		[3]float64{11, 0, 5},
		[3]float64{11, 1.5, 11},
		[3]float64{15, 1.5, 11},
		[3]float64{15, 0, 5},
	)

	cfg := navbake.BakeConfig{
		Vertices:         verts,
		Triangles:        tris,
		CellSize:         0.25,
		CellHeight:       0.1,
		AgentHeight:      1.8,
		AgentRadius:      0.4,
		AgentMaxClimb:    0.4,
		AgentMaxSlopeDeg: 45,
		MaxVertsPerPoly:  6,
	}

	m1, bin1, err := navbake.BakeBinary(cfg)
	if err != nil {
		t.Fatalf("BakeBinary: %v", err)
	}
	m2, _, err := navbake.BakeBinary(cfg)
	if err != nil {
		t.Fatalf("BakeBinary 2: %v", err)
	}
	if m1.Digest() != m2.Digest() {
		t.Fatalf("non-deterministic navbake: %x != %x", m1.Digest(), m2.Digest())
	}
	if len(m1.Polys) == 0 {
		t.Fatalf("expected non-empty baked navmesh")
	}

	decoded, err := navmesh.UnmarshalBinary(bin1)
	if err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}

	// Low ceiling area (z < 2) must NOT contain walkable polygons near Y=0.
	f := navmesh.DefaultFilter()
	if idx, pt, ok := decoded.FindNearestPoly(navmesh.Vec3{X: 2, Y: 0, Z: 1.0}, navmesh.Vec3{X: 0.4, Y: 0.5, Z: 0.4}, f); ok {
		t.Fatalf("low ceiling region at (2,0,1.0) should be unwalkable, but matched poly %d at %+v", idx, pt)
	}

	// Pathfinding from left of pillar (2.5, 0, 6.5) to top of ramp (13, 1.3, 10) -> must route around pillar and climb the 3D ramp!
	res, ok := decoded.FindPath(navmesh.Vec3{X: 2.5, Y: 0, Z: 6.5}, navmesh.Vec3{X: 13.0, Y: 1.3, Z: 10.0}, f)
	if !ok || res.Partial {
		t.Fatalf("expected complete path around pillar and up ramp, got ok=%v partial=%v polys=%v", ok, res.Partial, res.Polys)
	}
	// Verify no waypoint enters the pillar interior [5.1..7.9] x [5.1..7.9].
	for _, wp := range res.Waypoints {
		if wp.X > 5.1 && wp.X < 7.9 && wp.Z > 5.1 && wp.Z < 7.9 && wp.Y < 2.5 {
			t.Fatalf("path waypoint cut through pillar obstacle: %+v", wp)
		}
	}
	lastWP := res.Waypoints[len(res.Waypoints)-1]
	if lastWP.Y < 1.0 {
		t.Fatalf("expected final waypoint up on ramp (Y >= 1.0), got %+v", lastWP)
	}

	// Verify BakeFile + SHA-256 stamp skip.
	outPath := filepath.Join(t.TempDir(), "level.gsnm")
	r1, err := navbake.BakeFile(outPath, cfg)
	if err != nil || r1.Skipped {
		t.Fatalf("BakeFile 1 failed: res=%+v err=%v", r1, err)
	}
	r2, err := navbake.BakeFile(outPath, cfg)
	if err != nil || !r2.Skipped || r2.Digest != r1.Digest {
		t.Fatalf("BakeFile 2 did not skip cleanly: res=%+v err=%v", r2, err)
	}
}

func TestNavBakeTiledStitchingAndDeterminism(t *testing.T) {
	var verts [][3]float64
	var tris [][3]int32

	// 24m x 24m floor at Y=0 spanning multiple 16-cell (4m) tiles.
	verts, tris = appendQuad(verts, tris,
		[3]float64{0, 0, 0},
		[3]float64{0, 0, 24},
		[3]float64{24, 0, 24},
		[3]float64{24, 0, 0},
	)
	// Pillar crossing tile boundaries [10..14] x [10..14].
	verts, tris = appendBoxObstacle(verts, tris, 10, 0, 10, 14, 3, 14)
	// Ramp along X=[17..21], Z=[6..16] rising to Y=1.8m.
	verts, tris = appendQuad(verts, tris,
		[3]float64{17, 0, 6},
		[3]float64{17, 1.8, 16},
		[3]float64{21, 1.8, 16},
		[3]float64{21, 0, 6},
	)

	cfg := navbake.BakeConfig{
		Vertices:         verts,
		Triangles:        tris,
		CellSize:         0.25,
		CellHeight:       0.1,
		AgentHeight:      1.8,
		AgentRadius:      0.4,
		AgentMaxClimb:    0.4,
		AgentMaxSlopeDeg: 45,
		MaxVertsPerPoly:  6,
		TileSize:         16,
	}

	m1, err := navbake.BakeTiled(cfg)
	if err != nil {
		t.Fatalf("BakeTiled: %v", err)
	}
	m2, err := navbake.Bake(cfg)
	if err != nil {
		t.Fatalf("Bake(TileSize>0): %v", err)
	}
	if m1.Digest() != m2.Digest() {
		t.Fatalf("BakeTiled vs Bake(TileSize) digest mismatch: %x != %x", m1.Digest(), m2.Digest())
	}
	if len(m1.Polys) == 0 {
		t.Fatal("expected non-empty tiled navmesh")
	}

	// Cross-tile path from (2, 0, 12) around pillar to ramp top (19, 1.6, 15).
	f := navmesh.DefaultFilter()
	res, ok := m1.FindPath(navmesh.Vec3{X: 2, Y: 0, Z: 12}, navmesh.Vec3{X: 19, Y: 1.6, Z: 15}, f)
	if !ok || res.Partial {
		t.Fatalf("expected complete cross-tile path around pillar and up ramp, got ok=%v partial=%v polys=%v", ok, res.Partial, res.Polys)
	}
	for _, wp := range res.Waypoints {
		if wp.X > 10.1 && wp.X < 13.9 && wp.Z > 10.1 && wp.Z < 13.9 && wp.Y < 2.5 {
			t.Fatalf("cross-tile path cut through pillar: %+v", wp)
		}
	}
	if last := res.Waypoints[len(res.Waypoints)-1]; last.Y < 1.2 {
		t.Fatalf("expected final waypoint up on ramp, got %+v", last)
	}
}

func buildBenchScene(size float64) navbake.BakeConfig {
	var verts [][3]float64
	var tris [][3]int32
	verts, tris = appendQuad(verts, tris,
		[3]float64{0, 0, 0},
		[3]float64{0, 0, size},
		[3]float64{size, 0, size},
		[3]float64{size, 0, 0},
	)
	for x := 6.0; x < size-4.0; x += 8.0 {
		for z := 6.0; z < size-4.0; z += 8.0 {
			verts, tris = appendBoxObstacle(verts, tris, x, 0, z, x+2.0, 2.5, z+2.0)
		}
	}
	return navbake.BakeConfig{
		Vertices:         verts,
		Triangles:        tris,
		CellSize:         0.25,
		CellHeight:       0.1,
		AgentHeight:      1.8,
		AgentRadius:      0.4,
		AgentMaxClimb:    0.4,
		AgentMaxSlopeDeg: 45,
		MaxVertsPerPoly:  6,
	}
}

func BenchmarkNavBakeSingle(b *testing.B) {
	cfg := buildBenchScene(32.0)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := navbake.Bake(cfg); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkNavBakeTiled(b *testing.B) {
	cfg := buildBenchScene(32.0)
	cfg.TileSize = 32
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := navbake.BakeTiled(cfg); err != nil {
			b.Fatal(err)
		}
	}
}

func TestBakeTiledPreservesBorderSliverAcrossTileSeam(t *testing.T) {
	// Anchor bounds at (0,0,0)..(16,0,16) using two corner platforms, and place an
	// isolated 1.5m x 2.0m walkable platform centered on tile boundary X=8.0 (X=[7.25..8.75], Z=[7..9]).
	// Each tile's half has fewer cells than MinRegionArea (18), while the padded combined region survives!
	var verts [][3]float64
	var tris [][3]int32
	verts, tris = appendQuad(verts, tris,
		[3]float64{0, 0, 0},
		[3]float64{0, 0, 2},
		[3]float64{2, 0, 2},
		[3]float64{2, 0, 0},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{14, 0, 14},
		[3]float64{14, 0, 16},
		[3]float64{16, 0, 16},
		[3]float64{16, 0, 14},
	)
	verts, tris = appendQuad(verts, tris,
		[3]float64{7.25, 0, 7},
		[3]float64{7.25, 0, 9},
		[3]float64{8.75, 0, 9},
		[3]float64{8.75, 0, 7},
	)
	m, err := navbake.BakeTiled(navbake.BakeConfig{
		Vertices:         verts,
		Triangles:        tris,
		CellSize:         0.25,
		CellHeight:       0.1,
		AgentHeight:      1.8,
		AgentRadius:      0.2,
		AgentMaxClimb:    0.4,
		AgentMaxSlopeDeg: 45,
		MinRegionArea:    18, // cells: whole eroded platform (~24 cells) >= 18, each side alone (~12 cells) < 18!
		MaxVertsPerPoly:  6,
		TileSize:         32, // 32 * 0.25 = 8.0m -> split directly down X=8.0
	})
	if err != nil {
		t.Fatalf("BakeTiled: %v", err)
	}
	f := navmesh.DefaultFilter()
	res, ok := m.FindPath(navmesh.Vec3{X: 7.75, Y: 0, Z: 8}, navmesh.Vec3{X: 8.25, Y: 0, Z: 8}, f)
	if !ok || res.Partial {
		t.Fatalf("expected path across seam sliver platform, got ok=%v partial=%v polys=%v", ok, res.Partial, res.Polys)
	}
	if len(res.Polys) < 2 {
		t.Fatalf("expected path across X=8 tile seam to traverse >=2 tile polygons, got %v", res.Polys)
	}
}
