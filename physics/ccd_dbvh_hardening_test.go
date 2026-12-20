package physics

import (
	"math"
	"testing"
)

func dbvhHardeningBox(x float64) AABB {
	return AABB{
		Min: Vec3{X: x - 0.5, Y: -0.5, Z: -0.5},
		Max: Vec3{X: x + 0.5, Y: 0.5, Z: 0.5},
	}
}

func TestDBVHFatRefitAndStableLeafHandles(t *testing.T) {
	var tree dbvh
	tree.init(32)
	leaves := make([]int32, 12)
	for i := range leaves {
		leaves[i] = tree.insert(nil, int32(i), dbvhHardeningBox(float64(i*3)), 0.25)
	}

	leaf := leaves[0]
	insideFat := dbvhHardeningBox(0.1)
	if tree.move(leaf, insideFat, 0.25) {
		t.Fatal("move inside the fat AABB unexpectedly changed topology")
	}
	if tree.nodes[leaf].tightAABB != insideFat {
		t.Fatalf("tight AABB was not refit in place: got %+v want %+v", tree.nodes[leaf].tightAABB, insideFat)
	}

	moved := dbvhHardeningBox(30)
	if !tree.move(leaf, moved, 0.25) {
		t.Fatal("move outside the fat AABB did not reinsert the leaf")
	}
	if tree.nodes[leaf].tightAABB != moved || tree.nodes[leaf].slot != 0 {
		t.Fatalf("move changed the stable leaf handle: %+v", tree.nodes[leaf])
	}
	if !aabbContains(tree.nodes[tree.root].aabb, tree.nodes[leaf].aabb) {
		t.Fatal("refitted root does not enclose the moved fat AABB")
	}
	if tree.height() <= 0 || tree.surfaceAreaRatio() <= 0 {
		t.Fatalf("invalid tree diagnostics: height=%d area ratio=%v", tree.height(), tree.surfaceAreaRatio())
	}

	oldLocationFound := false
	tree.queryAABB(dbvhHardeningBox(0), func(node *dbvhNode) bool {
		oldLocationFound = oldLocationFound || node.slot == 0
		return true
	})
	if oldLocationFound {
		t.Fatal("tight-AABB query returned the leaf at its old location")
	}

	tree.rebuild()
	for i, id := range leaves {
		if tree.nodes[id].height != 0 || tree.nodes[id].slot != int32(i) {
			t.Fatalf("rebuild invalidated leaf %d handle %d: %+v", i, id, tree.nodes[id])
		}
	}
	movedFound := false
	tree.queryAABB(moved, func(node *dbvhNode) bool {
		movedFound = movedFound || node.slot == 0
		return true
	})
	if !movedFound {
		t.Fatal("rebuilt tree lost the moved leaf")
	}
}

func TestDBVHDeterministicSAHRebuildThreshold(t *testing.T) {
	var tree dbvh
	tree.init(32)
	for i := 0; i < 12; i++ {
		tree.insert(nil, int32(i), dbvhHardeningBox(0), 0)
	}
	if ratio := tree.surfaceAreaRatio(); ratio <= dbvhRebuildSurfaceAreaRatio {
		t.Fatalf("overlapping tree quality ratio = %v, want above rebuild threshold %v", ratio, dbvhRebuildSurfaceAreaRatio)
	}

	tree.movesSinceRebuild = tree.count - 1
	tree.maybeRebuild()
	if tree.rebuildCount != 0 {
		t.Fatal("tree rebuilt before its deterministic movement threshold")
	}
	tree.movesSinceRebuild++
	tree.maybeRebuild()
	if tree.rebuildCount != 1 {
		t.Fatalf("rebuild count = %d, want 1 at the threshold", tree.rebuildCount)
	}
	if tree.height() > 4 {
		t.Fatalf("SAH rebuild produced an unbalanced tree of height %d", tree.height())
	}

	root := tree.root
	tree.movesSinceRebuild = tree.count
	tree.maybeRebuild()
	if tree.rebuildCount != 2 || tree.root != root {
		t.Fatalf("repeat rebuild was not deterministic: count=%d root=%d want root=%d", tree.rebuildCount, tree.root, root)
	}
}

func TestConservativeAdvancementSubstepsFastCapsuleSweep(t *testing.T) {
	capsule := NewCollider(ColliderConfig{Shape: ShapeCapsule, Offset: Vec3{X: -10}, Radius: 0.25, Height: 2})
	target := NewCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})
	motionA := SweptTransform{
		Rotation:   IdentityQuat(),
		LinearVel:  Vec3{X: 2000},
		AngularVel: Vec3{Z: 0.01},
	}
	motionB := SweptTransform{Rotation: IdentityQuat()}

	hit, ok := ConservativeAdvancementTOI(capsule, target, motionA, motionB, 0.01)
	if !ok || !hit.Hit {
		t.Fatalf("sub-stepped conservative advancement missed a fast capsule: ok=%v hit=%+v", ok, hit)
	}
	if hit.TOI < 0 || hit.TOI > 1 || math.Abs(hit.TOI-0.475) > 2e-3 {
		t.Fatalf("capsule TOI = %v, want clamped near 0.475", hit.TOI)
	}
}

func TestDynamicCCDPassLimitStopsAtSafeTOIDeterministically(t *testing.T) {
	run := func() (Vec3, Vec3, int) {
		world := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1})
		left := world.AddBody(BodyConfig{Mass: 1e9, Position: Vec3{X: -1}, Restitution: 1})
		left.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
		right := world.AddBody(BodyConfig{Mass: 1e9, Position: Vec3{X: 1}, Restitution: 1})
		right.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
		bullet := world.AddBody(BodyConfig{Mass: 1, Velocity: Vec3{X: 1000}, Restitution: 1})
		bullet.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.1})

		resolved := world.ResolveDynamicCCD(1)
		if resolved == 0 {
			t.Fatal("expected at least one high-speed impact")
		}
		if math.Abs(bullet.Position.X) > 0.6 {
			t.Fatalf("impact budget exhaustion advanced the bullet through the corridor: x=%v", bullet.Position.X)
		}
		return bullet.Position, bullet.Velocity, resolved
	}

	posA, velA, hitsA := run()
	posB, velB, hitsB := run()
	if posA != posB || velA != velB || hitsA != hitsB {
		t.Fatalf("multi-body CCD was nondeterministic: (%+v, %+v, %d) != (%+v, %+v, %d)", posA, velA, hitsA, posB, velB, hitsB)
	}
}

var dbvhHardeningBenchmarkSink int

func BenchmarkDBVHAABBQuery(b *testing.B) {
	var tree dbvh
	tree.init(2048)
	for i := 0; i < 1024; i++ {
		tree.insert(nil, int32(i), dbvhHardeningBox(float64(i*2)), dbvhFatMargin)
	}
	query := dbvhHardeningBox(1024)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hits := 0
		tree.queryAABB(query, func(*dbvhNode) bool {
			hits++
			return true
		})
		dbvhHardeningBenchmarkSink = hits
	}
}

func BenchmarkConservativeAdvancementCapsule(b *testing.B) {
	capsule := NewCollider(ColliderConfig{Shape: ShapeCapsule, Offset: Vec3{X: -10}, Radius: 0.25, Height: 2})
	target := NewCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.25})
	motionA := SweptTransform{Rotation: IdentityQuat(), LinearVel: Vec3{X: 2000}, AngularVel: Vec3{Z: 0.01}}
	motionB := SweptTransform{Rotation: IdentityQuat()}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ok := ConservativeAdvancementTOI(capsule, target, motionA, motionB, 0.01); !ok {
			b.Fatal("expected capsule TOI")
		}
	}
}
