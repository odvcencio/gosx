package physics

import "testing"

func BenchmarkSpatialHashSlimRebuildStatic1000(b *testing.B) {
	colliders := make([]*Collider, 1000)
	for i := range colliders {
		colliders[i] = NewCollider(ColliderConfig{
			Shape: ShapeBox, Offset: Vec3{X: float64(i * 4)},
			Width: 1, Height: 1, Depth: 1,
		})
	}

	hash := NewSpatialHash(2)
	for range 3 {
		hash.Rebuild(colliders)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hash.Rebuild(colliders)
	}
}

func TestSpatialHashStaticMutationInvalidatesCachedEntry(t *testing.T) {
	collider := NewCollider(ColliderConfig{Shape: ShapeBox, Width: 2, Height: 2, Depth: 2})
	hash := NewSpatialHash(2)
	hash.Rebuild([]*Collider{collider})
	slot := hash.staticSlot[collider]
	before := hash.staticEntries[slot]

	collider.Offset.X = 10
	hash.Rebuild([]*Collider{collider})
	after := hash.staticEntries[slot]
	if after.staticState == before.staticState {
		t.Fatal("static mutation was not reflected in cached source state")
	}
	if after.aabb != collider.AABB().Expand(hash.skin) {
		t.Fatalf("cached AABB = %+v, want %+v", after.aabb, collider.AABB().Expand(hash.skin))
	}
	if hash.staticSlot[collider] != slot {
		t.Fatalf("mutation changed stable slot from %d to %d", slot, hash.staticSlot[collider])
	}

	oldBox := AABB{Min: Vec3{X: -2, Y: -2, Z: -2}, Max: Vec3{X: 2, Y: 2, Z: 2}}
	newBox := AABB{Min: Vec3{X: 8, Y: -2, Z: -2}, Max: Vec3{X: 12, Y: 2, Z: 2}}
	if got := hash.QueryStaticAABB(oldBox, nil); len(got) != 0 {
		t.Fatal("mutated static collider remained in its old cells")
	}
	if got := hash.QueryStaticAABB(newBox, nil); len(got) != 1 || got[0] != collider {
		t.Fatalf("query at updated bounds returned %v, want the mutated collider", got)
	}
}

func TestSpatialHashStaticReorderFallsBackAndRefreshesExpectedSlots(t *testing.T) {
	colliders := []*Collider{
		NewCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: -8}, Width: 1, Height: 1, Depth: 1}),
		NewCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1}),
		NewCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: 8}, Width: 1, Height: 1, Depth: 1}),
	}
	hash := NewSpatialHash(2)
	hash.Rebuild(colliders)
	stableSlots := make(map[*Collider]int32, len(colliders))
	for _, collider := range colliders {
		stableSlots[collider] = hash.staticSlot[collider]
	}

	reordered := []*Collider{colliders[1], colliders[0], colliders[2]}
	hash.Rebuild(reordered)
	for i, collider := range reordered {
		if hash.staticOrder[i].collider != collider {
			t.Fatalf("expected-slot cache[%d] = %p, want %p", i, hash.staticOrder[i].collider, collider)
		}
		if hash.staticSlot[collider] != stableSlots[collider] {
			t.Fatalf("reorder changed slot for %p", collider)
		}
	}

	// A second identical build exercises the refreshed O(1) expected-slot path.
	hash.Rebuild(reordered)
	for i, collider := range reordered {
		if slot := hash.staticOrder[i].slot; slot != stableSlots[collider] || hash.staticEntries[slot].collider != collider {
			t.Fatalf("expected-slot cache[%d] = (%p, %d), want (%p, %d)", i, hash.staticEntries[slot].collider, slot, collider, stableSlots[collider])
		}
	}

	inserted := NewCollider(ColliderConfig{Shape: ShapeBox, Offset: Vec3{X: 20}, Width: 1, Height: 1, Depth: 1})
	withInsert := []*Collider{colliders[1], inserted, colliders[0], colliders[2]}
	hash.Rebuild(withInsert)
	for i, collider := range withInsert {
		if hash.staticOrder[i].collider != collider || hash.staticEntries[hash.staticOrder[i].slot].collider != collider {
			t.Fatalf("insert fallback left expected-slot cache[%d] stale", i)
		}
	}

	hash.Rebuild(reordered)
	if _, ok := hash.staticSlot[inserted]; ok {
		t.Fatal("removed static collider retained its slot")
	}
	for i, collider := range reordered {
		if hash.staticOrder[i].collider != collider || hash.staticEntries[hash.staticOrder[i].slot].collider != collider {
			t.Fatalf("remove fallback left expected-slot cache[%d] stale", i)
		}
	}
}
