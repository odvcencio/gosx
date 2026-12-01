package physics

import (
	"bytes"
	"encoding/json"
	"math"
	"math/rand"
	"testing"
)

// --- Task 1: DBVH broadphase & accelerated queries --------------------------

func assertDBVHValid(t *testing.T, tree *dbvh) {
	t.Helper()
	if tree.count == 0 {
		if tree.root != dbvhNull {
			t.Fatalf("empty tree has non-null root %d", tree.root)
		}
		return
	}
	if tree.root == dbvhNull {
		t.Fatalf("non-empty tree (count=%d) has null root", tree.count)
	}
	var check func(id, parent int32) (int32, int)
	check = func(id, parent int32) (int32, int) {
		n := tree.nodes[id]
		if n.parent != parent {
			t.Fatalf("node %d parent = %d, want %d", id, n.parent, parent)
		}
		if n.isLeaf() {
			if n.height != 0 {
				t.Fatalf("leaf %d height = %d, want 0", id, n.height)
			}
			if !aabbContains(n.aabb, n.tightAABB) {
				t.Fatalf("leaf %d fat AABB does not contain tight AABB", id)
			}
			return 0, 1
		}
		hL, cL := check(n.left, id)
		hR, cR := check(n.right, id)
		if hL-hR > 1 || hR-hL > 1 {
			t.Fatalf("node %d unbalanced: hL=%d hR=%d", id, hL, hR)
		}
		wantH := 1 + maxInt32(hL, hR)
		if n.height != wantH {
			t.Fatalf("node %d height = %d, want %d", id, n.height, wantH)
		}
		wantAABB := tree.nodes[n.left].aabb.Union(tree.nodes[n.right].aabb)
		if n.aabb != wantAABB {
			t.Fatalf("node %d AABB mismatch: got %+v want %+v", id, n.aabb, wantAABB)
		}
		return wantH, cL + cR
	}
	_, leaves := check(tree.root, dbvhNull)
	if int32(leaves) != tree.count {
		t.Fatalf("visited %d leaves, tree.count = %d", leaves, tree.count)
	}
}

func TestDBVHInvariantsMoveAndQuery(t *testing.T) {
	rng := rand.New(rand.NewSource(101))
	var tree dbvh
	tree.init(8)

	const count = 150
	leaves := make([]int32, count)
	boxes := make([]AABB, count)
	colliders := make([]*Collider, count)

	for i := 0; i < count; i++ {
		c := NewCollider(ColliderConfig{Shape: ShapeSphere, Radius: 0.5})
		c.index = i + 1
		colliders[i] = c
		center := Vec3{
			X: (rng.Float64() - 0.5) * 100,
			Y: (rng.Float64() - 0.5) * 100,
			Z: (rng.Float64() - 0.5) * 100,
		}
		half := Vec3{X: 0.5 + rng.Float64()*3, Y: 0.5 + rng.Float64()*3, Z: 0.5 + rng.Float64()*3}
		boxes[i] = AABBFromCenterHalfExtents(center, half)
		leaves[i] = tree.insert(c, int32(i), boxes[i], dbvhFatMargin)
	}
	assertDBVHValid(t, &tree)

	// Move half the leaves incrementally and verify invariants.
	for i := 0; i < count; i += 2 {
		delta := Vec3{
			X: (rng.Float64() - 0.5) * 20,
			Y: (rng.Float64() - 0.5) * 20,
			Z: (rng.Float64() - 0.5) * 20,
		}
		boxes[i] = AABB{Min: boxes[i].Min.Add(delta), Max: boxes[i].Max.Add(delta)}
		tree.move(leaves[i], boxes[i], dbvhFatMargin)
	}
	assertDBVHValid(t, &tree)

	// Remove a third of the leaves and verify queryAABB matches brute-force.
	removed := make([]bool, count)
	for i := 0; i < count; i += 3 {
		tree.remove(leaves[i])
		removed[i] = true
	}
	assertDBVHValid(t, &tree)

	for trial := 0; trial < 30; trial++ {
		qCenter := Vec3{
			X: (rng.Float64() - 0.5) * 110,
			Y: (rng.Float64() - 0.5) * 110,
			Z: (rng.Float64() - 0.5) * 110,
		}
		qBox := AABBFromCenterHalfExtents(qCenter, Vec3{X: 8, Y: 8, Z: 8})
		got := make(map[int]bool)
		tree.queryAABB(qBox, func(node *dbvhNode) bool {
			got[node.collider.index] = true
			return true
		})
		for i := 0; i < count; i++ {
			if removed[i] {
				if got[colliders[i].index] {
					t.Fatalf("removed collider %d appeared in query", colliders[i].index)
				}
				continue
			}
			want := boxes[i].Overlaps(qBox)
			if got[colliders[i].index] != want {
				t.Fatalf("trial %d collider %d: got %v, want %v", trial, colliders[i].index, got[colliders[i].index], want)
			}
		}
	}
}

func TestSpatialHashLargeCollidersUseDBVHNotStaticInfinite(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60, BroadPhaseCell: 2})
	// Add 200 static boxes > 256 m wide across a large world.
	largeBoxes := make([]*Collider, 200)
	for i := 0; i < 200; i++ {
		largeBoxes[i] = w.AddCollider(ColliderConfig{
			Shape:  ShapeBox,
			Width:  300,
			Height: 2,
			Depth:  300,
			Offset: Vec3{X: float64(i) * 400, Y: -1, Z: 0},
		})
	}
	// One dynamic ball overlapping largeBoxes[50].
	ball := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 50 * 400, Y: 0.5}})
	ballCol := ball.AddCollider(ColliderConfig{Shape: ShapeSphere, Radius: 1})

	pairs := w.CandidatePairs()
	if len(w.broadphase.staticInfinite) != 0 {
		t.Fatalf("finite >256m colliders leaked into staticInfinite: len=%d", len(w.broadphase.staticInfinite))
	}
	if w.broadphase.staticTree.count != 200 {
		t.Fatalf("staticTree.count = %d, want 200", w.broadphase.staticTree.count)
	}
	if len(pairs) != 1 || !((pairs[0].A == largeBoxes[50] && pairs[0].B == ballCol) || (pairs[0].B == largeBoxes[50] && pairs[0].A == ballCol)) {
		t.Fatalf("unexpected candidate pairs: %+v", pairs)
	}

	gotStatic := w.broadphase.QueryStaticAABB(AABBFromCenterHalfExtents(Vec3{X: 50 * 400}, Vec3{X: 5, Y: 5, Z: 5}), nil)
	if len(gotStatic) != 1 || gotStatic[0] != largeBoxes[50] {
		t.Fatalf("QueryStaticAABB = %+v, want [%v]", gotStatic, largeBoxes[50])
	}
}

func TestWorldQueriesMatchBruteForceAcrossStaticAndMovable(t *testing.T) {
	rng := rand.New(rand.NewSource(77))
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60})
	w.AddCollider(ColliderConfig{Shape: ShapePlane, Normal: Vec3{Y: 1}, Distance: -10})
	for i := 0; i < 120; i++ {
		w.AddCollider(ColliderConfig{
			Shape:  ShapeBox,
			Width:  1 + rng.Float64()*4,
			Height: 1 + rng.Float64()*4,
			Depth:  1 + rng.Float64()*4,
			Offset: Vec3{X: (rng.Float64() - 0.5) * 80, Y: rng.Float64() * 10, Z: (rng.Float64() - 0.5) * 80},
		})
	}
	var movables []*RigidBody
	for i := 0; i < 60; i++ {
		b := w.AddBody(BodyConfig{
			Mass:        1,
			IsKinematic: i%3 == 0,
			Position:    Vec3{X: (rng.Float64() - 0.5) * 80, Y: rng.Float64() * 10, Z: (rng.Float64() - 0.5) * 80},
		})
		b.AddCollider(ColliderConfig{
			Shape:     ShapeSphere,
			Radius:    0.4 + rng.Float64()*0.8,
			IsTrigger: i%5 == 0,
		})
		movables = append(movables, b)
	}
	w.StepFixed()

	// Mutate movable body positions directly between steps.
	for _, b := range movables {
		b.Position = b.Position.Add(Vec3{X: (rng.Float64() - 0.5) * 6, Z: (rng.Float64() - 0.5) * 6})
	}

	filter := QueryFilter{IncludeTriggers: true}
	for trial := 0; trial < 40; trial++ {
		origin := Vec3{X: (rng.Float64() - 0.5) * 60, Y: 5 + rng.Float64()*10, Z: (rng.Float64() - 0.5) * 60}
		dir := Vec3{X: rng.Float64() - 0.5, Y: -0.5 - rng.Float64(), Z: rng.Float64() - 0.5}.Normalize()
		maxDist := 0.0
		if trial%2 == 0 {
			maxDist = 40
		}
		ray := Ray{Origin: origin, Direction: dir}

		gotHit, gotOK := w.RaycastFiltered(ray, maxDist, filter)
		// Brute-force reference over all colliders in index order.
		wantLimit := raycastMaxDistance(maxDist)
		var wantHit RaycastHit
		wantOK := false
		for _, c := range w.colliders {
			if !filter.accepts(c) {
				continue
			}
			h, ok := c.Raycast(ray, wantLimit)
			if !ok {
				continue
			}
			if !wantOK || h.Distance < wantHit.Distance-epsilon {
				wantHit = h
				wantOK = true
			}
		}
		if gotOK != wantOK {
			t.Fatalf("raycast trial %d: gotOK=%v wantOK=%v", trial, gotOK, wantOK)
		}
		if gotOK && (gotHit.Collider != wantHit.Collider || math.Abs(gotHit.Distance-wantHit.Distance) > 1e-9) {
			t.Fatalf("raycast trial %d: got (%d, %v), want (%d, %v)",
				trial, colliderIndex(gotHit.Collider), gotHit.Distance, colliderIndex(wantHit.Collider), wantHit.Distance)
		}

		// ShapeCast check
		shape := SphereShape(0.45)
		gotCast, gotCastOK := w.ShapeCast(shape, origin, IdentityQuat(), dir, 25, filter)
		var wantCast ShapeCastHit
		wantCastOK := false
		var cq castQuery
		prepareCast(&cq, shape, origin, IdentityQuat(), dir, 25)
		var tris []int
		var contacts []ContactManifold
		var probe Collider
		cq.tris, cq.contacts, cq.probe = &tris, &contacts, &probe
		castLimit := 1.0
		for _, c := range w.colliders {
			if !filter.accepts(c) {
				continue
			}
			h, ok := castCollider(c, &cq, castLimit)
			if !ok {
				continue
			}
			if !wantCastOK || h.Distance < wantCast.Distance-epsilon {
				wantCast = h
				wantCastOK = true
				castLimit = h.Fraction
			}
		}
		if gotCastOK != wantCastOK {
			t.Fatalf("shapecast trial %d: gotOK=%v wantOK=%v", trial, gotCastOK, wantCastOK)
		}
		if gotCastOK && (gotCast.Collider != wantCast.Collider || math.Abs(gotCast.Distance-wantCast.Distance) > 1e-9) {
			t.Fatalf("shapecast trial %d: got (%d, %v), want (%d, %v)",
				trial, colliderIndex(gotCast.Collider), gotCast.Distance, colliderIndex(wantCast.Collider), wantCast.Distance)
		}

		// Overlap check
		gotOverlap := w.OverlapSphere(origin, 4, filter, nil)
		var wantOverlap []*Collider
		var oq overlapQuery
		prepareOverlap(&oq, SphereShape(4), origin, IdentityQuat())
		oq.tris, oq.contacts, oq.probe = &tris, &contacts, &probe
		for _, c := range w.colliders {
			if filter.accepts(c) && overlapCollider(c, &oq) {
				wantOverlap = append(wantOverlap, c)
			}
		}
		if len(gotOverlap) != len(wantOverlap) {
			t.Fatalf("overlap trial %d: len=%d want %d", trial, len(gotOverlap), len(wantOverlap))
		}
		for i := range gotOverlap {
			if gotOverlap[i] != wantOverlap[i] {
				t.Fatalf("overlap trial %d[%d]: got %d want %d", trial, i, gotOverlap[i].index, wantOverlap[i].index)
			}
		}
	}
}

// --- Task 2: Extended CCD ---------------------------------------------------

func makeBoxMeshWall(center Vec3, w, h, d float64) ColliderConfig {
	hx, hy, hz := w*0.5, h*0.5, d*0.5
	verts := []Vec3{
		{X: -hx, Y: -hy, Z: -hz}, {X: hx, Y: -hy, Z: -hz},
		{X: hx, Y: hy, Z: -hz}, {X: -hx, Y: hy, Z: -hz},
		{X: -hx, Y: -hy, Z: hz}, {X: hx, Y: -hy, Z: hz},
		{X: hx, Y: hy, Z: hz}, {X: -hx, Y: hy, Z: hz},
	}
	indices := []int{
		0, 1, 2, 0, 2, 3,
		5, 4, 7, 5, 7, 6,
		4, 0, 3, 4, 3, 7,
		1, 5, 6, 1, 6, 2,
		3, 2, 6, 3, 6, 7,
		4, 5, 1, 4, 1, 0,
	}
	return ColliderConfig{Shape: ShapeTriangleMesh, Offset: center, Vertices: verts, Indices: indices}
}

func makeHullCubeConfig(half float64) ColliderConfig {
	verts := []Vec3{
		{X: -half, Y: -half, Z: -half}, {X: half, Y: -half, Z: -half},
		{X: half, Y: half, Z: -half}, {X: -half, Y: half, Z: -half},
		{X: -half, Y: -half, Z: half}, {X: half, Y: -half, Z: half},
		{X: half, Y: half, Z: half}, {X: -half, Y: half, Z: half},
	}
	return ColliderConfig{Shape: ShapeConvexHull, Vertices: verts}
}

func TestCCDExtendedTargetsAndMovers(t *testing.T) {
	moverConfigs := []struct {
		name string
		cfg  ColliderConfig
	}{
		{"sphere", ColliderConfig{Shape: ShapeSphere, Radius: 0.2}},
		{"box", ColliderConfig{Shape: ShapeBox, Width: 0.4, Height: 0.4, Depth: 0.4}},
		{"hull", makeHullCubeConfig(0.2)},
	}

	targetConfigs := []struct {
		name      string
		kinematic bool
		cfg       ColliderConfig
	}{
		{"mesh", false, makeBoxMeshWall(Vec3{X: 0, Y: 0, Z: 0}, 20, 20, 0.2)},
		{"kinematic_mesh", true, makeBoxMeshWall(Vec3{X: 0, Y: 0, Z: 0}, 20, 20, 0.2)},
		{"hull", false, makeHullCubeConfig(0.5)},
		{"capsule", false, ColliderConfig{Shape: ShapeCapsule, Radius: 0.5, Height: 2}},
		{"cylinder", false, ColliderConfig{Shape: ShapeCylinder, Radius: 0.5, Height: 2}},
		{"cone", false, ColliderConfig{Shape: ShapeCone, Radius: 1.0, Height: 6}},
	}

	for _, mc := range moverConfigs {
		for _, tc := range targetConfigs {
			t.Run(mc.name+"_vs_"+tc.name, func(t *testing.T) {
				w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60, SolverIterations: 8})
				if tc.kinematic {
					kb := w.AddBody(BodyConfig{IsKinematic: true})
					kb.AddCollider(tc.cfg)
				} else {
					w.AddCollider(tc.cfg)
				}
				proj := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Z: -5}, Velocity: Vec3{Z: 600}})
				proj.AddCollider(mc.cfg)

				for step := 0; step < 5; step++ {
					w.StepFixed()
					if step == 0 && proj.Position.Z > 0 {
						t.Fatalf("%s tunneled through %s on first step to z=%v", mc.name, tc.name, proj.Position.Z)
					}
				}
				if tc.name != "cone" && proj.Position.Z > 0 {
					t.Fatalf("%s tunneled through %s to z=%v", mc.name, tc.name, proj.Position.Z)
				}
			})
		}
	}
}

func TestCCDBoxAndHullAgainstTerrainHeightfield(t *testing.T) {
	const cols, rows = 33, 33
	heights := make([]float64, cols*rows)
	for i := range heights {
		heights[i] = 0
	}
	for _, mover := range []struct {
		name string
		cfg  ColliderConfig
	}{
		{"thin_box", ColliderConfig{Shape: ShapeBox, Width: 0.4, Height: 0.06, Depth: 0.4}},
		{"hull", makeHullCubeConfig(0.2)},
	} {
		t.Run(mover.name, func(t *testing.T) {
			w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60, SolverIterations: 8})
			w.AddCollider(ColliderConfig{
				Shape: ShapeHeightfield, Width: 80, Depth: 80, Columns: cols, Rows: rows, Heights: heights,
			})
			// Fast diagonal dive across many heightfield cells.
			b := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: -20, Y: 5, Z: -20}, Velocity: Vec3{X: 300, Y: -600, Z: 300}})
			b.AddCollider(mover.cfg)
			for i := 0; i < 4; i++ {
				w.StepFixed()
			}
			if b.Position.Y < 0 {
				t.Fatalf("%s tunneled through heightfield to y=%v", mover.name, b.Position.Y)
			}
		})
	}
}

func TestCCDBoxRestingOnMeshSlidesFreely(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 60, SolverIterations: 10})
	w.AddCollider(makeBoxMeshWall(Vec3{Y: -0.5}, 40, 1, 40))
	box := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{Y: 0.52}, Velocity: Vec3{X: 25}})
	box.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	for i := 0; i < 30; i++ {
		w.StepFixed()
	}
	if box.Position.X < 10 {
		t.Fatalf("resting box froze on mesh floor: x=%v", box.Position.X)
	}
	if box.Position.Y < 0.45 {
		t.Fatalf("box sank through mesh floor: y=%v", box.Position.Y)
	}
}

// --- Task 3: Joint Position Projection & Ragdoll Joints ---------------------

func TestJointSolvePositionCorrectsSeparationDirectly(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{}, FixedTimestep: 1.0 / 60})
	anchor := w.AddBody(BodyConfig{Mass: 0})

	// 1. DistanceConstraint
	dBody := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 5}})
	dc := &DistanceConstraint{BodyA: anchor, BodyB: dBody, TargetDistance: 2}
	for i := 0; i < 20; i++ {
		dc.SolvePosition()
	}
	if math.Abs(dBody.Position.Len()-2) > 0.02 {
		t.Fatalf("DistanceConstraint.SolvePosition failed: dist=%v want 2", dBody.Position.Len())
	}

	// 2. PointConstraint
	pBody := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 1.5, Y: 1}})
	pc := &PointConstraint{BodyA: anchor, BodyB: pBody}
	for i := 0; i < 20; i++ {
		pc.SolvePosition()
	}
	if pBody.Position.Len() > 0.02 {
		t.Fatalf("PointConstraint.SolvePosition failed: pos=%+v", pBody.Position)
	}

	// 3. HingeConstraint (anchor + axis alignment + limit)
	hBody := w.AddBody(BodyConfig{
		Mass:     1,
		Position: Vec3{X: 1.2, Y: 0.8},
		Rotation: QuatFromAxisAngle(Vec3{X: 1}, 0.8),
	})
	hBody.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
	hc := &HingeConstraint{
		BodyA: anchor, BodyB: hBody,
		AxisA: Vec3{Y: 1}, AxisB: Vec3{Y: 1},
		LimitEnabled: true, LowerLimit: -0.3, UpperLimit: 0.3,
	}
	for i := 0; i < 30; i++ {
		hc.SolvePosition()
	}
	if hBody.Position.Len() > 0.03 {
		t.Fatalf("HingeConstraint.SolvePosition anchor drift=%v", hBody.Position.Len())
	}
	axisB := hBody.Rotation.Rotate(Vec3{Y: 1})
	if axisB.Dot(Vec3{Y: 1}) < 0.99 {
		t.Fatalf("HingeConstraint.SolvePosition failed to align hinge axes: dot=%v", axisB.Dot(Vec3{Y: 1}))
	}

	// 4. FixedConstraint
	fBody := w.AddBody(BodyConfig{
		Mass:     1,
		Position: Vec3{X: 2, Y: -1},
		Rotation: QuatFromAxisAngle(Vec3{Z: 1}, 1.0),
	})
	fBody.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
	fc := &FixedConstraint{
		BodyA: anchor, BodyB: fBody,
		RelativeRotation: IdentityQuat(),
	}
	for i := 0; i < 30; i++ {
		fc.SolvePosition()
	}
	if fBody.Position.Len() > 0.03 {
		t.Fatalf("FixedConstraint.SolvePosition anchor drift=%v", fBody.Position.Len())
	}
	if angleBetweenQuats(fBody.Rotation, IdentityQuat()) > 0.05 {
		t.Fatalf("FixedConstraint.SolvePosition failed to align rotation: angle=%v", angleBetweenQuats(fBody.Rotation, IdentityQuat()))
	}
}

func TestPrismaticConstraintSliderLimitsAndMotor(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 120, SolverIterations: 16})
	rail := w.AddBody(BodyConfig{Mass: 0})
	carriage := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0}})
	carriage.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.5, Height: 0.5, Depth: 0.5})

	slider := &PrismaticConstraint{
		BodyA: rail, BodyB: carriage,
		AxisA:         Vec3{X: 1},
		MotorEnabled:  true,
		MotorSpeed:    2.0,
		MaxMotorForce: 50,
		LimitEnabled:  true,
		LowerLimit:    -1.0,
		UpperLimit:    1.5,
	}
	w.AddConstraint(slider)

	for i := 0; i < 240; i++ {
		w.StepFixed()
	}
	// Motor drives it to UpperLimit = 1.5 and holds it there against gravity.
	if math.Abs(slider.Translation()-1.5) > 0.03 {
		t.Fatalf("slider translation = %v, want 1.5", slider.Translation())
	}
	if math.Abs(carriage.Position.Y) > 0.03 || math.Abs(carriage.Position.Z) > 0.03 {
		t.Fatalf("slider drifted off axis: pos=%+v", carriage.Position)
	}
	if angleBetweenQuats(carriage.Rotation, IdentityQuat()) > 0.03 {
		t.Fatalf("slider rotated despite lock: rot=%+v", carriage.Rotation)
	}
}

func TestConeTwistConstraintLimitsAndRagdollChain(t *testing.T) {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -10}, FixedTimestep: 1.0 / 120, SolverIterations: 20})
	torso := w.AddBody(BodyConfig{Mass: 0, Position: Vec3{Y: 5}})
	upperArm := w.AddBody(BodyConfig{Mass: 1, Position: Vec3{X: 0.5, Y: 5}, AngularDamping: 0.3})
	upperArm.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.15, Height: 0.7})
	foreArm := w.AddBody(BodyConfig{Mass: 0.8, Position: Vec3{X: 1.4, Y: 5}, AngularDamping: 0.3})
	foreArm.AddCollider(ColliderConfig{Shape: ShapeCapsule, Radius: 0.12, Height: 0.6})

	shoulder := &ConeTwistConstraint{
		BodyA: torso, BodyB: upperArm,
		AttachA: Vec3{}, AttachB: Vec3{X: -0.5},
		AxisA: Vec3{X: 1}, AxisB: Vec3{X: 1},
		SwingLimitEnabled: true,
		SwingLimit1:       0.7,
		SwingLimit2:       0.4,
		TwistLimitEnabled: true,
		TwistLimit:        0.5,
	}
	elbow := &HingeConstraint{
		BodyA: upperArm, BodyB: foreArm,
		AttachA: Vec3{X: 0.45}, AttachB: Vec3{X: -0.45},
		AxisA: Vec3{Z: 1}, AxisB: Vec3{Z: 1},
		LimitEnabled: true, LowerLimit: -1.4, UpperLimit: 0.1,
	}
	w.AddConstraint(shoulder)
	w.AddConstraint(elbow)

	for i := 0; i < 480; i++ {
		if i < 60 {
			upperArm.ApplyTorque(Vec3{X: 6})
		}
		w.StepFixed()
	}
	if swing := shoulder.SwingAngle(); swing > 0.82 {
		t.Fatalf("shoulder swing exceeded cone limit: %v rad", swing)
	}
	if twist := math.Abs(shoulder.TwistAngle()); twist > 0.65 {
		t.Fatalf("shoulder twist exceeded twist limit: %v rad", twist)
	}
	if upperArm.Position.Distance(Vec3{}) > 0.6 {
		// AttachB is -0.5, so center distance from torso(0,5,0) should be 0.5
		if dist := upperArm.Position.Distance(torso.Position); math.Abs(dist-0.5) > 0.03 {
			t.Fatalf("shoulder separated: dist=%v want 0.5", dist)
		}
	}
}

func TestBuildWorldSupportsPrismaticAndConeTwist(t *testing.T) {
	w := BuildWorld(WorldSpec{
		Config: WorldConfig{FixedTimestep: 1.0 / 60},
		Bodies: []BodySpec{
			{Body: BodyConfig{ID: "a", Mass: 0}},
			{Body: BodyConfig{ID: "b", Mass: 1, Position: Vec3{X: 1}}},
		},
		Constraints: []ConstraintSpec{
			{Kind: "prismatic", BodyAID: "a", BodyBID: "b", AxisA: Vec3{X: 1}, MotorEnabled: true, MotorSpeed: 1, MaxMotorForce: 20, LimitEnabled: true, LowerLimit: -1, UpperLimit: 2},
			{Kind: "conetwist", BodyAID: "a", BodyBID: "b", SwingLimit1: 0.5, SwingLimit2: 0.3, TwistLimit: 0.4},
		},
	})
	cs := w.Constraints()
	if len(cs) != 2 {
		t.Fatalf("got %d constraints, want 2", len(cs))
	}
	p, ok := cs[0].(*PrismaticConstraint)
	if !ok || p.MaxMotorForce != 20 || p.UpperLimit != 2 {
		t.Fatalf("unexpected prismatic constraint: %#v", cs[0])
	}
	ct, ok := cs[1].(*ConeTwistConstraint)
	if !ok || ct.SwingLimit1 != 0.5 || ct.SwingLimit2 != 0.3 || ct.TwistLimit != 0.4 {
		t.Fatalf("unexpected conetwist constraint: %#v", cs[1])
	}
	w.RemoveBody(w.Bodies()[1])
	if len(w.Constraints()) != 0 {
		t.Fatalf("RemoveBody did not drop prismatic/conetwist constraints")
	}
}

// --- Task 4: Zero-Alloc Binary Snapshot Codec -------------------------------

func buildBinarySnapshotTestWorld() *World {
	w := NewWorld(WorldConfig{Gravity: Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60, SolverIterations: 10})
	w.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 30, Height: 1, Depth: 30, Offset: Vec3{Y: -0.5}})
	w.AddCollider(ColliderConfig{Shape: ShapeBox, IsTrigger: true, Width: 4, Height: 4, Depth: 4, Offset: Vec3{Y: 1}})

	b1 := w.AddBody(BodyConfig{ID: "stack-0", Mass: 1, Friction: 0.6, CanSleep: true, Position: Vec3{X: 0, Y: 0.52, Z: 0}})
	b1.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})
	b2 := w.AddBody(BodyConfig{ID: "stack-1", Mass: 1, Friction: 0.6, CanSleep: true, Position: Vec3{X: 0.05, Y: 1.54, Z: 0}})
	b2.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 1, Height: 1, Depth: 1})

	b3 := w.AddBody(BodyConfig{ID: "j-3", Mass: 1, Position: Vec3{X: 3, Y: 4}})
	b3.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.6, Height: 0.6, Depth: 0.6})
	b4 := w.AddBody(BodyConfig{ID: "j-4", Mass: 1, Position: Vec3{X: 4.5, Y: 4}})
	b4.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.6, Height: 0.6, Depth: 0.6})
	b5 := w.AddBody(BodyConfig{ID: "j-5", Mass: 1, Position: Vec3{X: 6, Y: 4}})
	b5.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.6, Height: 0.6, Depth: 0.6})
	b6 := w.AddBody(BodyConfig{ID: "j-6", Mass: 1, Position: Vec3{X: 7, Y: 4}})
	b6.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 0.6, Height: 0.6, Depth: 0.6})

	w.AddConstraint(&DistanceConstraint{BodyA: b3, BodyB: b4, TargetDistance: 1.5})
	w.AddConstraint(&PointConstraint{BodyA: b4, BodyB: b5, AttachA: Vec3{X: 0.75}, AttachB: Vec3{X: -0.75}})
	w.AddConstraint(&HingeConstraint{BodyA: b3, BodyB: b5, AttachA: Vec3{X: 1.5}, AttachB: Vec3{X: -1.5}, AxisA: Vec3{Z: 1}, AxisB: Vec3{Z: 1}, MotorEnabled: true, MotorSpeed: 1.0, LimitEnabled: true, LowerLimit: -0.8, UpperLimit: 0.8})
	w.AddConstraint(&FixedConstraint{BodyA: b5, BodyB: b6, AttachA: Vec3{X: 0.5}, AttachB: Vec3{X: -0.5}})
	w.AddConstraint(&PrismaticConstraint{BodyA: b3, BodyB: b4, AxisA: Vec3{X: 1}, LimitEnabled: true, LowerLimit: 0.5, UpperLimit: 2.5})
	w.AddConstraint(&ConeTwistConstraint{BodyA: b4, BodyB: b6, AttachA: Vec3{X: 1.25}, AttachB: Vec3{X: -1.25}, AxisA: Vec3{X: 1}, AxisB: Vec3{X: 1}, SwingLimit1: 0.6, TwistLimit: 0.4})

	ch := w.AddCharacter(CharacterConfig{ID: "hero", Position: Vec3{X: -2, Y: 1.5}})
	ch.SetHeight(1.1)
	return w
}

func TestBinarySnapshotRoundTripBitExact(t *testing.T) {
	w := buildBinarySnapshotTestWorld()
	var checkpoint []byte
	for i := 0; i < 240; i++ {
		if i == 120 {
			w.bodies[1].ApplyForce(Vec3{X: 0.25, Y: 0.1})
			var err error
			checkpoint, err = w.MarshalBinary()
			if err != nil {
				t.Fatalf("MarshalBinary: %v", err)
			}
			if len(checkpoint) != w.BinarySize() {
				t.Fatalf("MarshalBinary len=%d, BinarySize=%d", len(checkpoint), w.BinarySize())
			}
		}
		w.characters[0].Step(1.0/60, CharacterInput{Move: Vec3{X: 1.5}})
		w.StepFixed()
	}
	wantBin, err := w.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary end: %v", err)
	}
	wantJSON, _ := json.Marshal(w.StateSnapshot())

	// Perturb future steps then roll back in-place using UnmarshalBinary.
	w.bodies[0].ApplyForce(Vec3{X: 400, Y: 600, Z: -200})
	for i := 0; i < 30; i++ {
		w.StepFixed()
	}
	if err := w.UnmarshalBinary(checkpoint); err != nil {
		t.Fatalf("UnmarshalBinary: %v", err)
	}
	for i := 120; i < 240; i++ {
		w.characters[0].Step(1.0/60, CharacterInput{Move: Vec3{X: 1.5}})
		w.StepFixed()
	}
	gotBin, err := w.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary after restore: %v", err)
	}
	gotJSON, _ := json.Marshal(w.StateSnapshot())
	if !bytes.Equal(gotBin, wantBin) {
		t.Fatalf("binary snapshot after restore drifted (got %d bytes, want %d)", len(gotBin), len(wantBin))
	}
	if !bytes.Equal(gotJSON, wantJSON) {
		t.Fatalf("JSON state after binary restore drifted:\n got %s\nwant %s", gotJSON, wantJSON)
	}
}

func TestBinarySnapshotZeroAllocsAndValidation(t *testing.T) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.characters[0].Step(1.0/60, CharacterInput{Move: Vec3{X: 1}})
		w.StepFixed()
	}

	buf := make([]byte, 0, w.BinarySize()+64)
	var err error
	buf, err = w.AppendBinary(buf[:0])
	if err != nil {
		t.Fatalf("AppendBinary: %v", err)
	}

	appendAllocs := testing.AllocsPerRun(20, func() {
		var err error
		buf, err = w.AppendBinary(buf[:0])
		if err != nil {
			t.Fatal(err)
		}
	})
	if appendAllocs != 0 {
		t.Fatalf("AppendBinary allocs = %v, want 0", appendAllocs)
	}

	unmarshalAllocs := testing.AllocsPerRun(20, func() {
		if err := w.UnmarshalBinary(buf); err != nil {
			t.Fatal(err)
		}
	})
	if unmarshalAllocs != 0 {
		t.Fatalf("UnmarshalBinary allocs = %v, want 0", unmarshalAllocs)
	}

	// Corrupt / truncated / trailing error checks.
	if err := w.UnmarshalBinary(buf[:10]); err == nil {
		t.Fatal("expected error for truncated payload")
	}
	badMagic := append([]byte(nil), buf...)
	badMagic[0] = 'X'
	if err := w.UnmarshalBinary(badMagic); err == nil {
		t.Fatal("expected error for bad magic")
	}
	badVer := append([]byte(nil), buf...)
	badVer[4] = 99
	if err := w.UnmarshalBinary(badVer); err == nil {
		t.Fatal("expected error for bad version")
	}
	trailing := append(append([]byte(nil), buf...), 0x01)
	if err := w.UnmarshalBinary(trailing); err == nil {
		t.Fatal("expected error for trailing bytes")
	}
}

func BenchmarkSnapshotJSON(b *testing.B) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		data := w.Snapshot()
		if len(data) == 0 {
			b.Fatal("empty snapshot")
		}
	}
}

func BenchmarkRestoreJSON(b *testing.B) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	data := w.Snapshot()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w.Restore(data)
	}
}

func BenchmarkMarshalBinary(b *testing.B) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		data, err := w.MarshalBinary()
		if err != nil || len(data) == 0 {
			b.Fatalf("MarshalBinary: %v", err)
		}
	}
}

func BenchmarkAppendBinary(b *testing.B) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	buf := make([]byte, 0, w.BinarySize()+64)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var err error
		buf, err = w.AppendBinary(buf[:0])
		if err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkUnmarshalBinary(b *testing.B) {
	w := buildBinarySnapshotTestWorld()
	for i := 0; i < 60; i++ {
		w.StepFixed()
	}
	data, err := w.MarshalBinary()
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := w.UnmarshalBinary(data); err != nil {
			b.Fatal(err)
		}
	}
}

// --- Task 5: Character SetHeight (Crouch / Uncrouch) ------------------------

func TestCharacterSetHeightCrouchAndHeadroomCheck(t *testing.T) {
	w := characterFloorWorld()
	// Low tunnel ceiling from x=2..8 with bottom face at y=1.4m.
	w.AddCollider(ColliderConfig{Shape: ShapeBox, Width: 6, Height: 0.5, Depth: 6, Offset: Vec3{X: 5, Y: 1.65}})
	c := w.AddCharacter(CharacterConfig{ID: "player", Position: Vec3{X: 0, Y: 1.2}})
	settle(t, w, c)

	standFoot := c.FootPosition()
	if math.Abs(c.TotalHeight()-1.8) > 1e-9 {
		t.Fatalf("initial TotalHeight = %v, want 1.8", c.TotalHeight())
	}

	// Crouch to 1.0 m: succeeds and keeps foot anchored.
	if !c.SetHeight(1.0) {
		t.Fatal("crouching to 1.0 m should succeed")
	}
	if math.Abs(c.TotalHeight()-1.0) > 1e-9 {
		t.Fatalf("crouched TotalHeight = %v, want 1.0", c.TotalHeight())
	}
	if !c.FootPosition().Near(standFoot, 1e-9) {
		t.Fatalf("crouch moved foot from %+v to %+v", standFoot, c.FootPosition())
	}
	if math.Abs(c.Collider().Height-(1.0-2*c.Radius())) > 1e-9 {
		t.Fatalf("collider height = %v, want %v", c.Collider().Height, 1.0-2*c.Radius())
	}

	// Walk under the 1.4 m ceiling while crouched.
	walk(w, c, 90, CharacterInput{Move: Vec3{X: 3}})
	if c.Position().X < 3 || c.Position().X > 7 {
		t.Fatalf("expected character under tunnel ceiling, x=%v", c.Position().X)
	}

	// Attempting to uncrouch to 1.8 m under the 1.4 m ceiling must be blocked.
	posBefore := c.Position()
	if c.SetHeight(1.8) {
		t.Fatal("SetHeight(1.8) must fail under 1.4 m ceiling")
	}
	if math.Abs(c.TotalHeight()-1.0) > 1e-9 || c.Position() != posBefore {
		t.Fatalf("failed SetHeight mutated character: height=%v pos=%+v", c.TotalHeight(), c.Position())
	}

	// Walk out past the tunnel into open space, then uncrouch.
	walk(w, c, 120, CharacterInput{Move: Vec3{X: 3}})
	if c.Position().X < 8.5 {
		t.Fatalf("expected character past tunnel, x=%v", c.Position().X)
	}
	footOut := c.FootPosition()
	if !c.SetHeight(1.8) {
		t.Fatal("SetHeight(1.8) in open air should succeed")
	}
	if math.Abs(c.TotalHeight()-1.8) > 1e-9 {
		t.Fatalf("uncrouched TotalHeight = %v, want 1.8", c.TotalHeight())
	}
	if !c.FootPosition().Near(footOut, 1e-9) {
		t.Fatalf("uncrouch moved foot from %+v to %+v", footOut, c.FootPosition())
	}

	// Clamping below 2*Radius -> sphere (2*Radius).
	if !c.SetHeight(0.1) {
		t.Fatal("SetHeight(0.1) should clamp to 2*Radius and succeed")
	}
	if math.Abs(c.TotalHeight()-2*c.Radius()) > 1e-9 {
		t.Fatalf("clamped TotalHeight = %v, want %v", c.TotalHeight(), 2*c.Radius())
	}
}
