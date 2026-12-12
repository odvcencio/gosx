package physics

import (
	"runtime"
	"testing"
)

// A kinematic body that moves every step (a character, a platform) lives in
// the static grid and changes cells as it goes. Once it has visited its cells,
// a rebuild must not allocate: the grid once recorded every refilled static
// cell in a list it never read or trimmed, which grew without bound.
func TestStaticGridDoesNotGrowWithMovingKinematicBodies(t *testing.T) {
	w := NewWorld(WorldConfig{FixedTimestep: 1.0 / 60, BroadPhaseCell: 1})
	mover := w.AddBody(BodyConfig{IsKinematic: true})
	mover.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.4, Height: 1})
	w.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 20, Height: 1, Depth: 20, Offset: Vec3{Y: -1}})
	step := 0
	tour := func() {
		// Shuttle across eight cells and back.
		x := float64(step%16) - 4
		if step%16 >= 8 {
			x = float64(16-step%16) - 4
		}
		mover.Position = Vec3{X: x}
		w.broadphase.Rebuild(w.colliders)
		step++
	}
	for i := 0; i < 64; i++ {
		tour()
	}
	// Count bytes, not allocations: a list that grows by appending
	// allocates rarely but without end. TotalAlloc counts the whole
	// process, so runtime work under CI load can add a few KB to one
	// window; unbounded growth shows in every window, so keep the least.
	least := ^uint64(0)
	for window := 0; window < 3; window++ {
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		for i := 0; i < 20000; i++ {
			tour()
		}
		runtime.ReadMemStats(&after)
		least = min(least, after.TotalAlloc-before.TotalAlloc)
	}
	if least > 4096 {
		t.Fatalf("20000 rebuilds with a shuttling kinematic body allocated %d bytes in the quietest of 3 windows", least)
	}
}

func TestMovingKinematicColliderDoesNotRetainEmptyStaticBuckets(t *testing.T) {
	w := NewWorld(WorldConfig{FixedTimestep: 1.0 / 60, BroadPhaseCell: 1})
	mover := w.AddBody(BodyConfig{IsKinematic: true})
	mover.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
	for i := 0; i < 2000; i++ {
		mover.Position = Vec3{X: float64(i) * 4}
		w.broadphase.Rebuild(w.colliders)
	}
	if got := len(w.broadphase.staticCells); got > 64 {
		t.Fatalf("static buckets retained = %d after touring 2000 disjoint cells, want bounded by current footprint", got)
	}
}
