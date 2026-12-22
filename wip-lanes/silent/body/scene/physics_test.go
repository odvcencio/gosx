package scene

import (
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/physics"
)

func TestPropsPhysicsIRIsOmittedWhenUnused(t *testing.T) {
	props := Props{
		Graph: NewGraph(
			Mesh{ID: "inert", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}},
		),
	}
	ir := props.CanonicalIR()
	if ir.Physics != nil {
		t.Fatalf("expected no physics IR, got %+v", ir.Physics)
	}
}

func TestPropsPhysicsIRCapturesConfigAndBody(t *testing.T) {
	props := Props{
		Physics: PhysicsWorld{
			Gravity:          Vector3{Y: -9.81},
			FixedTimestep:    1.0 / 120.0,
			SolverIterations: 10,
			BroadphaseCell:   3,
			Colliders: []Collider3D{
				{Shape: "plane", Normal: Vector3{Y: 1}},
			},
		},
		Graph: NewGraph(
			Mesh{
				ID:       "crate",
				Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1},
				Position: Vector3{Y: 5},
				RigidBody: &RigidBody3D{
					Mass:        1,
					Restitution: 0.2,
					Friction:    0.6,
					Colliders: []Collider3D{
						{Shape: "box", Width: 1, Height: 1, Depth: 1},
					},
				},
			},
		),
	}

	ir := props.CanonicalIR()
	if ir.Physics == nil {
		t.Fatal("expected physics IR")
	}
	p := ir.Physics
	if p.FixedTimestep != 1.0/120.0 {
		t.Fatalf("fixedTimestep = %v", p.FixedTimestep)
	}
	if p.SolverIterations != 10 {
		t.Fatalf("solverIterations = %d", p.SolverIterations)
	}
	if p.Gravity.Y != -9.81 {
		t.Fatalf("gravity.Y = %v", p.Gravity.Y)
	}
	if len(p.Bodies) != 1 {
		t.Fatalf("expected 1 body, got %d", len(p.Bodies))
	}
	body := p.Bodies[0]
	if body.ID != "crate" || body.Mass != 1 || body.Friction != 0.6 {
		t.Fatalf("body fields wrong: %+v", body)
	}
	if body.Position.Y != 5 {
		t.Fatalf("body.Position.Y = %v", body.Position.Y)
	}
	if len(body.Colliders) != 1 || body.Colliders[0].Shape != "box" {
		t.Fatalf("body colliders wrong: %+v", body.Colliders)
	}
	if len(p.Static) != 1 || p.Static[0].Shape != "plane" {
		t.Fatalf("static colliders wrong: %+v", p.Static)
	}
}

func TestIRPhysicsSpecBuildsRunnableWorld(t *testing.T) {
	props := Props{
		Physics: PhysicsWorld{
			Gravity:          Vector3{Y: -10},
			FixedTimestep:    1.0 / 60.0,
			SolverIterations: 8,
			Colliders: []Collider3D{
				{Shape: "plane", Normal: Vector3{Y: 1}},
			},
		},
		Graph: NewGraph(
			Mesh{
				ID:       "cube",
				Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1},
				Position: Vector3{Y: 3},
				RigidBody: &RigidBody3D{
					Mass: 1,
					Colliders: []Collider3D{
						{Shape: "box", Width: 1, Height: 1, Depth: 1},
					},
				},
			},
		),
	}

	ir := props.CanonicalIR()
	spec := ir.PhysicsSpec()
	if len(spec.Bodies) != 1 {
		t.Fatalf("spec bodies = %d", len(spec.Bodies))
	}
	if len(spec.Static) != 1 {
		t.Fatalf("spec static = %d", len(spec.Static))
	}
	if spec.Config.Gravity.Y != -10 {
		t.Fatalf("spec gravity.Y = %v", spec.Config.Gravity.Y)
	}

	world := physics.BuildWorld(spec)
	if world == nil {
		t.Fatal("BuildWorld returned nil")
	}
	if len(world.Bodies()) != 1 {
		t.Fatalf("world has %d bodies", len(world.Bodies()))
	}
	if len(world.Colliders()) < 2 {
		t.Fatalf("world should have body+static colliders, got %d", len(world.Colliders()))
	}

	// Step the world for 2 seconds; the cube should settle near y=0.5.
	for i := 0; i < 240; i++ {
		world.Step(1.0 / 60.0)
	}
	body := world.Bodies()[0]
	if body.ID != "cube" {
		t.Fatalf("expected body ID 'cube', got %q", body.ID)
	}
	if body.Position.Y < 0.4 || body.Position.Y > 0.65 {
		t.Fatalf("body did not settle near y=0.5 (got %v)", body.Position.Y)
	}
	if math.Abs(body.Velocity.Y) > 0.3 {
		t.Fatalf("body still moving: velocity=%+v", body.Velocity)
	}
}

func TestIRPhysicsSpecCarriesDistanceConstraint(t *testing.T) {
	props := Props{
		Physics: PhysicsWorld{
			Constraints: []Constraint3D{
				{
					Kind:     "distance",
					BodyA:    "anchor",
					BodyB:    "bob",
					AttachA:  Vector3{Y: 0.25},
					AttachB:  Vector3{Y: -0.25},
					Distance: 2,
					Softness: 0.1,
				},
			},
		},
		Graph: NewGraph(
			Mesh{
				ID:       "anchor",
				Geometry: SphereGeometry{Radius: 0.25},
				RigidBody: &RigidBody3D{
					Static: true,
				},
			},
			Mesh{
				ID:       "bob",
				Geometry: SphereGeometry{Radius: 0.25},
				Position: Vector3{X: 2},
				RigidBody: &RigidBody3D{
					Mass: 1,
				},
			},
		),
	}

	ir := props.CanonicalIR()
	if ir.Physics == nil {
		t.Fatal("expected physics IR")
	}
	if got := len(ir.Physics.Constraints); got != 1 {
		t.Fatalf("IR constraints = %d", got)
	}
	if ir.Physics.Constraints[0].BodyA != "anchor" || ir.Physics.Constraints[0].BodyB != "bob" {
		t.Fatalf("IR constraint bodies wrong: %+v", ir.Physics.Constraints[0])
	}

	spec := ir.PhysicsSpec()
	if got := len(spec.Constraints); got != 1 {
		t.Fatalf("spec constraints = %d", got)
	}
	constraint := spec.Constraints[0]
	if constraint.BodyAID != "anchor" || constraint.BodyBID != "bob" {
		t.Fatalf("spec constraint bodies wrong: %+v", constraint)
	}
	if constraint.AttachA.Y != 0.25 || constraint.AttachB.Y != -0.25 {
		t.Fatalf("spec attach points wrong: %+v", constraint)
	}
	if constraint.Distance != 2 || constraint.Softness != 0.1 {
		t.Fatalf("spec constraint values wrong: %+v", constraint)
	}

	world := physics.BuildWorld(spec)
	constraints := world.Constraints()
	if got := len(constraints); got != 1 {
		t.Fatalf("world constraints = %d", got)
	}
	rod, ok := constraints[0].(*physics.DistanceConstraint)
	if !ok {
		t.Fatalf("world constraint type = %T", constraints[0])
	}
	if rod.BodyA.ID != "anchor" || rod.BodyB.ID != "bob" {
		t.Fatalf("world constraint bodies wrong: A=%q B=%q", rod.BodyA.ID, rod.BodyB.ID)
	}
}

func TestIRPhysicsTopicFallsBackToDefault(t *testing.T) {
	ir := IR{Physics: &IRPhysics{}}
	if got := ir.PhysicsTopic(""); got != "scene3d:physics" {
		t.Fatalf("default topic wrong: %q", got)
	}
	if got := ir.PhysicsTopic("room-42"); got != "scene3d:physics:room-42" {
		t.Fatalf("scoped topic wrong: %q", got)
	}
	ir.Physics.Topic = "custom.feed"
	if got := ir.PhysicsTopic("ignored"); got != "custom.feed" {
		t.Fatalf("custom topic wrong: %q", got)
	}
	var empty IR
	if got := empty.PhysicsTopic("room-42"); got != "" {
		t.Fatalf("no-physics topic should be empty, got %q", got)
	}
}

func TestSyncWorldAndRagdollTransformsAndPoseFrame(t *testing.T) {
	w := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 10})
	w.AddCollider(physics.ColliderConfig{Shape: physics.ShapePlane, Normal: physics.Vec3{Y: 1}})
	crate := w.AddBody(physics.BodyConfig{
		ID:       "crate",
		Mass:     1,
		Position: physics.Vec3{X: 2, Y: 3, Z: -1},
		Rotation: physics.QuatFromAxisAngle(physics.Vec3{Y: 1}, 0.5),
	})
	crate.AddCollider(physics.ColliderConfig{Shape: physics.ShapeBox, Width: 1, Height: 1, Depth: 1})

	rag, err := physics.NewActiveRagdoll(w, physics.HumanoidRagdollSpec(physics.Vec3{Y: 2.0}))
	if err != nil {
		t.Fatalf("NewActiveRagdoll: %v", err)
	}
	_ = rag.SetTargetRotationByName("torso", physics.QuatFromAxisAngle(physics.Vec3{Z: 1}, 0.35))
	for i := 0; i < 15; i++ {
		rag.Step()
	}

	// World rigid body sync -> CommandSetTransform + PoseFrame.
	cmds := SyncWorldTransformCommands(w, map[string]Vector3{"crate": {X: 2, Y: 2, Z: 2}})
	foundCrate := false
	for _, cmd := range cmds {
		if cmd.ObjectID == "crate" && cmd.Kind == CommandSetTransform {
			patch, ok := cmd.Data.(TransformPatch)
			if !ok {
				t.Fatalf("unexpected command data %T", cmd.Data)
			}
			if math.Abs(patch.X-crate.Position.X) > 1e-9 || math.Abs(patch.Y-crate.Position.Y) > 1e-9 || patch.ScaleX != 2 {
				t.Fatalf("crate TransformPatch mismatch: %+v vs pos %+v", patch, crate.Position)
			}
			foundCrate = true
		}
	}
	if !foundCrate {
		t.Fatal("missing CommandSetTransform for crate")
	}

	worldFrame := PoseFrame{Batches: []PoseBatch{{
		ID:        "props",
		Instances: []MeshInstanceIR{{ID: "crate"}},
	}}}
	if n := SyncWorldPoseFrame(w, &worldFrame); n != 1 {
		t.Fatalf("SyncWorldPoseFrame updated %d, want 1", n)
	}
	if math.Abs(worldFrame.Batches[0].Instances[0].Y-crate.Position.Y) > 1e-9 {
		t.Fatalf("PoseFrame crate Y = %v, want %v", worldFrame.Batches[0].Instances[0].Y, crate.Position.Y)
	}

	// Ragdoll joint transforms (world + parent-relative local).
	joints := RagdollJointTransforms(rag)
	if len(joints) != len(rag.Bones) {
		t.Fatalf("RagdollJointTransforms len = %d, want %d", len(joints), len(rag.Bones))
	}
	if joints[0].ParentIndex != -1 || joints[1].BoneName != "torso" {
		t.Fatalf("unexpected ragdoll joint metadata: %+v", joints[:2])
	}
	// Verify local position reconstructs child world position from parent world pose.
	pelvis := rag.Bones[0]
	torso := rag.Bones[1]
	localVec := physics.Vec3{X: joints[1].LocalPosition.X, Y: joints[1].LocalPosition.Y, Z: joints[1].LocalPosition.Z}
	reconstructed := pelvis.Position.Add(pelvis.Rotation.Rotate(localVec))
	if !reconstructed.Near(torso.Position, 1e-6) {
		t.Fatalf("reconstructed torso pos %+v != %+v", reconstructed, torso.Position)
	}

	// Ragdoll PoseFrame + wire EncodePoseFrame round-trip.
	var ragFrame PoseFrame
	if err := SyncRagdollPoseFrame(rag, "hero-ragdoll", "hero/", &ragFrame); err != nil {
		t.Fatalf("SyncRagdollPoseFrame: %v", err)
	}
	if len(ragFrame.Batches) != 1 || len(ragFrame.Batches[0].Instances) != len(rag.Bones) {
		t.Fatalf("unexpected ragdoll PoseFrame: %+v", ragFrame)
	}
	if ragFrame.Batches[0].Instances[0].ID != "hero/pelvis" {
		t.Fatalf("unexpected bone ID %q", ragFrame.Batches[0].Instances[0].ID)
	}
	encoded, err := EncodePoseFrame(ragFrame)
	if err != nil || len(encoded) == 0 {
		t.Fatalf("EncodePoseFrame failed: %v", err)
	}

	// Stateful PhysicsSceneBridge skips unchanged poses and emits changed ones.
	bridge := NewPhysicsSceneBridge()
	if first := bridge.SyncWorld(w, nil); len(first) == 0 {
		t.Fatal("expected initial PhysicsSceneBridge.SyncWorld commands")
	}
	if second := bridge.SyncWorld(w, nil); len(second) != 0 {
		t.Fatalf("expected 0 commands when world has not stepped, got %d", len(second))
	}
	if rCmds, err := bridge.SyncRagdoll(rag, "hero-ragdoll", "hero/", nil, &ragFrame); err != nil || len(rCmds) != len(rag.Bones) {
		t.Fatalf("expected %d initial ragdoll commands with prefix, got %d err=%v", len(rag.Bones), len(rCmds), err)
	}
	if rCmds, err := bridge.SyncRagdoll(rag, "hero-ragdoll", "hero/", nil, &ragFrame); err != nil || len(rCmds) != 0 {
		t.Fatalf("expected 0 ragdoll diff commands when unstepped, got %d err=%v", len(rCmds), err)
	}
	rag.Step()
	if rCmds, err := bridge.SyncRagdoll(rag, "hero-ragdoll", "hero/", nil, &ragFrame); err != nil || len(rCmds) == 0 {
		t.Fatalf("expected ragdoll diff commands after step, got %d err=%v", len(rCmds), err)
	}

	// Custom mounted batch order must be preserved even on fresh PoseFrame construction,
	// and membership mismatches must fail loudly instead of silently reordering.
	reversed := make([]string, 0, len(rag.BoneNames))
	for i := len(rag.BoneNames) - 1; i >= 0; i-- {
		reversed = append(reversed, "hero/"+rag.BoneNames[i])
	}
	bridge.SetMountedBatchOrder("hero-ragdoll", reversed)
	var fresh PoseFrame
	if _, err := bridge.SyncRagdoll(rag, "hero-ragdoll", "hero/", nil, &fresh); err != nil {
		t.Fatalf("SyncRagdoll with mounted order failed: %v", err)
	}
	if len(fresh.Batches) != 1 || len(fresh.Batches[0].Instances) != len(reversed) {
		t.Fatalf("unexpected fresh batch count/instances: %+v", fresh.Batches)
	}
	for i, wantID := range reversed {
		if fresh.Batches[0].Instances[i].ID != wantID {
			t.Fatalf("instance[%d].ID = %q, want %q", i, fresh.Batches[0].Instances[i].ID, wantID)
		}
	}
	if err := SyncRagdollPoseFrameWithOrder(rag, "hero-ragdoll", "hero/", []string{"hero/missing-bone"}, &PoseFrame{}); err == nil {
		t.Fatal("expected error when mounted batch order references missing bone")
	}
}

func patchScaleX(t *testing.T, cmds []Command, id string) float64 {
	t.Helper()
	for _, cmd := range cmds {
		if cmd.ObjectID == id && cmd.Kind == CommandSetTransform {
			patch, ok := cmd.Data.(TransformPatch)
			if !ok {
				t.Fatalf("unexpected command data %T", cmd.Data)
			}
			return patch.ScaleX
		}
	}
	t.Fatalf("missing command for %q in %+v", id, cmds)
	return 0
}

func TestPhysicsSceneBridgeSyncWorldScaleOnlyChange(t *testing.T) {
	// Fresh world and bridge: no state leaks from other tests.
	w := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 10})
	crate := w.AddBody(physics.BodyConfig{ID: "crate", Mass: 1, Position: physics.Vec3{X: 2, Y: 3, Z: -1}, Rotation: physics.QuatFromAxisAngle(physics.Vec3{Y: 1}, 0.5)})
	crate.AddCollider(physics.ColliderConfig{Shape: physics.ShapeBox, Width: 1, Height: 1, Depth: 1})
	bridge := NewPhysicsSceneBridge()

	uniform := func(s float64) map[string]Vector3 { return map[string]Vector3{"crate": {X: s, Y: s, Z: s}} }

	if cmds := bridge.SyncWorld(w, nil); len(cmds) != 1 || patchScaleX(t, cmds, "crate") != 1 {
		t.Fatalf("initial sync: len=%d, want 1 command at identity scale", len(cmds))
	}
	// Repeat suppression, including zero-value scale (resolves to identity).
	if cmds := bridge.SyncWorld(w, nil); len(cmds) != 0 {
		t.Fatalf("repeat sync emitted %d commands, want 0", len(cmds))
	}
	if cmds := bridge.SyncWorld(w, map[string]Vector3{"crate": {}}); len(cmds) != 0 {
		t.Fatalf("zero-value scale emitted %d commands, want 0 (identity)", len(cmds))
	}
	// Scale-only change emits exactly the crate, then suppresses repeats.
	if cmds := bridge.SyncWorld(w, uniform(2)); len(cmds) != 1 || patchScaleX(t, cmds, "crate") != 2 {
		t.Fatalf("scale-only sync: len=%d, want 1 command at scale 2", len(cmds))
	}
	if cmds := bridge.SyncWorld(w, uniform(2)); len(cmds) != 0 {
		t.Fatalf("repeat scale sync emitted %d commands, want 0", len(cmds))
	}
	// Removing the scale entry resets to identity exactly once.
	if cmds := bridge.SyncWorld(w, map[string]Vector3{}); len(cmds) != 1 || patchScaleX(t, cmds, "crate") != 1 {
		t.Fatalf("scale-removal sync: len=%d, want 1 command at identity scale", len(cmds))
	}
	if cmds := bridge.SyncWorld(w, nil); len(cmds) != 0 {
		t.Fatalf("repeat after scale removal emitted %d commands, want 0", len(cmds))
	}
	// Reset clears cached poses so the next sync re-emits.
	bridge.Reset()
	if cmds := bridge.SyncWorld(w, nil); len(cmds) != 1 {
		t.Fatalf("sync after Reset emitted %d commands, want 1", len(cmds))
	}
}

func TestPhysicsSceneBridgeSyncRagdollScaleFallbackAndOverride(t *testing.T) {
	// Fresh world, ragdoll and bridge: no state leaks from other tests.
	w := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 10})
	w.AddCollider(physics.ColliderConfig{Shape: physics.ShapePlane, Normal: physics.Vec3{Y: 1}})
	rag, err := physics.NewActiveRagdoll(w, physics.HumanoidRagdollSpec(physics.Vec3{Y: 2.0}))
	if err != nil {
		t.Fatalf("NewActiveRagdoll: %v", err)
	}
	for i := 0; i < 15; i++ {
		rag.Step()
	}
	bridge := NewPhysicsSceneBridge()
	boneName := rag.BoneNames[0]
	prefixedID := "hero/" + boneName
	uniform := func(s float64) Vector3 { return Vector3{X: s, Y: s, Z: s} }

	var frame PoseFrame
	sync := func(scales map[string]Vector3) []Command {
		t.Helper()
		cmds, err := bridge.SyncRagdoll(rag, "hero-ragdoll", "hero/", scales, &frame)
		if err != nil {
			t.Fatalf("SyncRagdoll: %v", err)
		}
		return cmds
	}

	if cmds := sync(nil); len(cmds) != len(rag.Bones) || patchScaleX(t, cmds, prefixedID) != 1 {
		t.Fatalf("initial sync: len=%d, want %d at identity scale", len(cmds), len(rag.Bones))
	}
	if cmds := sync(nil); len(cmds) != 0 {
		t.Fatalf("repeat sync emitted %d commands, want 0", len(cmds))
	}
	// Bone-name fallback: scale-only change for the first bone only.
	if cmds := sync(map[string]Vector3{boneName: uniform(2)}); len(cmds) != 1 || patchScaleX(t, cmds, prefixedID) != 2 {
		t.Fatalf("bone-name fallback sync: len=%d, want 1 command at scale 2", len(cmds))
	}
	if cmds := sync(map[string]Vector3{boneName: uniform(2)}); len(cmds) != 0 {
		t.Fatalf("repeat fallback sync emitted %d commands, want 0", len(cmds))
	}
	// Prefixed ID takes precedence: same effective scale (2) suppresses,
	// even though the bone-name entry differs.
	if cmds := sync(map[string]Vector3{prefixedID: uniform(2), boneName: uniform(3)}); len(cmds) != 0 {
		t.Fatalf("prefixed-precedence sync emitted %d commands, want 0", len(cmds))
	}
	// Changing the prefixed scale emits; changing only the bone-name
	// entry afterwards is overridden and suppressed.
	if cmds := sync(map[string]Vector3{prefixedID: uniform(3), boneName: uniform(3)}); len(cmds) != 1 || patchScaleX(t, cmds, prefixedID) != 3 {
		t.Fatalf("prefixed override sync: len=%d, want 1 command at scale 3", len(cmds))
	}
	if cmds := sync(map[string]Vector3{prefixedID: uniform(3), boneName: uniform(4)}); len(cmds) != 0 {
		t.Fatalf("bone-name change under prefixed scale emitted %d commands, want 0", len(cmds))
	}
	// Removing all scales resets the bone to identity exactly once.
	if cmds := sync(nil); len(cmds) != 1 || patchScaleX(t, cmds, prefixedID) != 1 {
		t.Fatalf("scale-removal sync: len=%d, want 1 command at identity scale", len(cmds))
	}
	if cmds := sync(map[string]Vector3{boneName: {}}); len(cmds) != 0 {
		t.Fatalf("zero-value fallback scale emitted %d commands, want 0 (identity)", len(cmds))
	}
}

// Every mesh that carries a body gets one, at the pose it is drawn with.
func TestPhysicsSpecFindsBodiesAnywhereInTheGraph(t *testing.T) {
	body := &RigidBody3D{Mass: 1}
	mesh := func(id string, at Vector3) Mesh {
		return Mesh{ID: id, Geometry: CubeGeometry{Size: 1}, Position: at, RigidBody: body}
	}
	pointer := mesh("pointer", Vector3{X: 1})
	spec := Props{Graph: NewGraph(
		&pointer,
		&Group{Position: Vector3{Y: 2}, Rotation: Euler{Y: math.Pi / 2}, Children: []Node{mesh("grouped", Vector3{X: 1})}},
		LODGroup{Position: Vector3{Z: 3}, Levels: []LODLevel{{Distance: 10, Node: mesh("far", Vector3{})}, {Node: mesh("near", Vector3{})}}},
		Mesh{ID: "parent", Geometry: CubeGeometry{Size: 1}, Position: Vector3{X: 5}, Children: []Node{mesh("child", Vector3{Y: 1})}},
	)}.CanonicalIR().PhysicsSpec()

	got := map[string]physics.Vec3{}
	for _, b := range spec.Bodies {
		got[b.Body.ID] = b.Body.Position
	}
	want := map[string]physics.Vec3{"pointer": {X: 1}, "grouped": {Y: 2, Z: -1}, "near": {Z: 3}, "child": {X: 5, Y: 1}}
	if len(got) != len(want) {
		t.Fatalf("bodies = %v, want %v", got, want)
	}
	for id, at := range want {
		if got[id].Sub(at).Len() > 1e-9 {
			t.Errorf("body %q at %+v, want %+v", id, got[id], at)
		}
	}
}

// What the world cannot build is reported, not dropped in silence.
func TestPhysicsSpecReportsWhatTheWorldLeavesOut(t *testing.T) {
	two := NewGraph(
		Mesh{ID: "a", Geometry: CubeGeometry{Size: 1}, RigidBody: &RigidBody3D{Mass: 1}},
		Mesh{ID: "b", Geometry: CubeGeometry{Size: 1}, RigidBody: &RigidBody3D{Mass: 1}},
	)
	for want, world := range map[string]PhysicsWorld{
		`no body A "z"`:    {Constraints: []Constraint3D{{BodyA: "z", BodyB: "b"}}},
		`no body B "z"`:    {Constraints: []Constraint3D{{BodyA: "a", BodyB: "z"}}},
		`unknown kind "x"`: {Constraints: []Constraint3D{{BodyA: "a", BodyB: "b", Kind: "x"}}},
		`needs vertex`:     {Colliders: []Collider3D{{Shape: "mesh"}}},
	} {
		_, err := physics.BuildWorldChecked(Props{Graph: two, Physics: world}.CanonicalIR().PhysicsSpec())
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("error = %v, want one that says %s", err, want)
		}
	}
}

// The commands move a mesh and leave its scale alone; a fixed body stays.
func TestPhysicsPoseCommandsMoveEveryBodyThatCanMove(t *testing.T) {
	world := physics.NewWorld(physics.WorldConfig{Topic: "arena:physics"})
	world.AddBody(physics.BodyConfig{ID: "floor"})
	world.AddBody(physics.BodyConfig{ID: "ball", Mass: 1, Position: physics.Vec3{Y: 2}})
	commands := PhysicsPoseCommands(world)
	if len(commands) != 1 || commands[0].ObjectID != "ball" || commands[0].Kind != CommandSetTransform {
		t.Fatalf("commands = %+v", commands)
	}
	data := commands[0].Data.(map[string]float64)
	if _, scaled := data["scaleX"]; scaled || data["y"] != 2 {
		t.Fatalf("data = %v", data)
	}
	if world.Topic() != "arena:physics" {
		t.Fatalf("topic = %q", world.Topic())
	}
}
