package scene

import (
	"testing"
)

func TestShadowAtlasAllocatorNonOverlappingMultiLight(t *testing.T) {
	alloc := NewShadowAtlasAllocator(2048)
	requests := []ShadowAtlasRequest{
		{LightIndex: 0, Kind: "directional", Priority: 100, RequestedSize: 1024, Cascades: 4},
		{LightIndex: 1, Kind: "spot", Priority: 80, RequestedSize: 512, Cascades: 1},
		{LightIndex: 2, Kind: "spot", Priority: 70, RequestedSize: 512, Cascades: 1},
		{LightIndex: 3, Kind: "point", Priority: 60, RequestedSize: 256, PointMode: ShadowAtlasPointCube6},
		{LightIndex: 4, Kind: "point", Priority: 50, RequestedSize: 256, PointMode: ShadowAtlasPointParaboloid},
	}
	plan := alloc.Plan(requests, 0)
	if plan.AtlasSize != 2048 {
		t.Fatalf("AtlasSize = %d, want 2048", plan.AtlasSize)
	}
	if plan.AllocatedLights != 5 || plan.DroppedLights != 0 {
		t.Fatalf("allocated=%d dropped=%d, want 5 allocated and 0 dropped", plan.AllocatedLights, plan.DroppedLights)
	}
	// Expect 4 + 1 + 1 + 6 + 2 = 14 tiles.
	if len(plan.Tiles) != 14 {
		t.Fatalf("len(Tiles) = %d, want 14", len(plan.Tiles))
	}
	// Verify zero overlap and valid bounds/UVs for every tile pair.
	for i := range plan.Tiles {
		a := plan.Tiles[i]
		if a.X < 0 || a.Y < 0 || a.X+a.Size > plan.AtlasSize || a.Y+a.Size > plan.AtlasSize {
			t.Fatalf("tile %d out of atlas bounds: %#v", i, a)
		}
		if a.UVRect[2] <= 0 || a.UVRect[3] <= 0 {
			t.Fatalf("tile %d invalid UVRect: %#v", i, a.UVRect)
		}
		for j := i + 1; j < len(plan.Tiles); j++ {
			b := plan.Tiles[j]
			overlapX := a.X < b.X+b.Size && a.X+a.Size > b.X
			overlapY := a.Y < b.Y+b.Size && a.Y+a.Size > b.Y
			if overlapX && overlapY {
				t.Fatalf("tiles %d (%#v) and %d (%#v) overlap", i, a, j, b)
			}
		}
	}
	if plan.Utilization <= 0 || plan.Utilization > 1.0 {
		t.Fatalf("unexpected utilization: %v", plan.Utilization)
	}
}

func TestShadowAtlasBuildRequestsFromLights(t *testing.T) {
	lights := []LightIR{
		{ID: "sun", Kind: "directional", Intensity: 3, CastShadow: true, ShadowCascades: 3, ShadowSize: 1024},
		{ID: "nearSpot", Kind: "spot", X: 2, Y: 3, Z: 0, Range: 20, Intensity: 5, CastShadow: true, ShadowSize: 512},
		{ID: "farPoint", Kind: "point", X: 10, Y: 3, Z: 0, Range: 20, Intensity: 4, CastShadow: true, ShadowSize: 256},
		{ID: "noShadow", Kind: "spot", X: 1, Y: 1, Z: 1, CastShadow: false},
	}
	reqs := BuildShadowAtlasRequests(lights, Vec3(0, 0, 0))
	if len(reqs) != 3 {
		t.Fatalf("len(reqs) = %d, want 3", len(reqs))
	}
	plan := NewShadowAtlasAllocator(2048).Plan(reqs, 0)
	if plan.AllocatedLights != 3 {
		t.Fatalf("AllocatedLights = %d, want 3", plan.AllocatedLights)
	}
	// 3 directional cascades + 1 spot + 6 point cube faces = 10 tiles.
	if len(plan.Tiles) != 10 {
		t.Fatalf("len(plan.Tiles) = %d, want 10", len(plan.Tiles))
	}
	// Directional cascades should come first.
	if plan.Tiles[0].Kind != "directional" || plan.Tiles[0].LightIndex != 0 {
		t.Fatalf("expected directional light first, got %#v", plan.Tiles[0])
	}
}

func TestShadowAtlasPlanHonoursPixelBudgetAtMinimumTile(t *testing.T) {
	alloc := NewShadowAtlasAllocator(512)
	plan := alloc.Plan([]ShadowAtlasRequest{
		{LightIndex: 7, Kind: "spot", Priority: 20, RequestedSize: 128},
		{LightIndex: 3, Kind: "spot", Priority: 10, RequestedSize: 128},
	}, 16384)
	if plan.AllocatedLights != 1 || plan.DroppedLights != 1 {
		t.Fatalf("allocated=%d dropped=%d, want 1/1 (plan %+v)", plan.AllocatedLights, plan.DroppedLights, plan)
	}
	if len(plan.Tiles) != 1 || plan.Tiles[0].LightIndex != 7 {
		t.Fatalf("tiles = %#v, want only higher-priority light 7", plan.Tiles)
	}
}
