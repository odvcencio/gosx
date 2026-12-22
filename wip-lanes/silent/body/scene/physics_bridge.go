package scene

import (
	"errors"
	"fmt"
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/physics"
)

// PhysicsSpec lowers the scene IR's physics declaration into a
// physics.WorldSpec that BuildWorld can consume. Returns an empty spec if
// the scene declares no physics.
//
// The scene IR is authoritative for configuration and bodies; this function
// is a pure translator — no physics.World is instantiated. Callers drive
// simulation lifecycle separately (typically via physics/hubrunner.NewRunner paired
// with a hub).
func (ir IR) PhysicsSpec() physics.WorldSpec {
	if ir.Physics == nil {
		return physics.WorldSpec{}
	}
	p := ir.Physics

	cfg := physics.WorldConfig{
		Gravity: physics.Vec3{
			X: p.Gravity.X,
			Y: p.Gravity.Y,
			Z: p.Gravity.Z,
		},
		FixedTimestep:    p.FixedTimestep,
		SolverIterations: p.SolverIterations,
		BroadPhaseCell:   p.BroadphaseCell,
		DisableWarmStart: p.DisableWarmStart,
	}

	cfg.Topic = strings.TrimSpace(p.Topic)
	spec := physics.WorldSpec{Config: cfg}
	var diagnostics []string

	for _, body := range p.Bodies {
		mass := body.Mass
		if body.Static {
			mass = 0
		}
		colliders, bodyDiagnostics := collidersToPhysics(body.Colliders, "body "+strings.TrimSpace(body.ID))
		diagnostics = append(diagnostics, bodyDiagnostics...)
		spec.Bodies = append(spec.Bodies, physics.BodySpec{
			Body: physics.BodyConfig{
				ID:              strings.TrimSpace(body.ID),
				Mass:            mass,
				Position:        physics.Vec3{X: body.Position.X, Y: body.Position.Y, Z: body.Position.Z},
				Rotation:        eulerToQuat(body.Rotation),
				Velocity:        physics.Vec3{X: body.Velocity.X, Y: body.Velocity.Y, Z: body.Velocity.Z},
				AngularVelocity: physics.Vec3{X: body.AngularVelocity.X, Y: body.AngularVelocity.Y, Z: body.AngularVelocity.Z},
				Restitution:     body.Restitution,
				Friction:        body.Friction,
				LinearDamping:   body.LinearDamping,
				AngularDamping:  body.AngularDamping,
			},
			Colliders: colliders,
		})
	}

	if len(p.Static) > 0 {
		static, staticDiagnostics := collidersToPhysics(p.Static, "scene static geometry")
		spec.Static = static
		diagnostics = append(diagnostics, staticDiagnostics...)
	}
	spec.Diagnostics = diagnostics
	if len(p.Constraints) > 0 {
		spec.Constraints = make([]physics.ConstraintSpec, 0, len(p.Constraints))
		for _, constraint := range p.Constraints {
			spec.Constraints = append(spec.Constraints, constraintToPhysics(constraint))
		}
	}

	return spec
}

// PhysicsTopic returns the hub topic name for physics state broadcasts,
// respecting an explicit IR override or falling back to the default
// per-mount topic derived from the program reference.
func (ir IR) PhysicsTopic(programRef string) string {
	if ir.Physics == nil {
		return ""
	}
	if topic := strings.TrimSpace(ir.Physics.Topic); topic != "" {
		return topic
	}
	trimmed := strings.TrimSpace(programRef)
	if trimmed == "" {
		return "scene3d:physics"
	}
	return "scene3d:physics:" + trimmed
}

// collidersToPhysics translates scene colliders. owner names the declaring
// body or the scene, so a diagnostic points the author at the right place.
//
// A shape the engine cannot build is reported, never dropped in silence. A
// dropped collider makes its body pass through the world, which is far harder
// to notice than an error.
func collidersToPhysics(src []IRCollider, owner string) ([]physics.ColliderConfig, []string) {
	if len(src) == 0 {
		return nil, nil
	}
	out := make([]physics.ColliderConfig, 0, len(src))
	var diagnostics []string
	for index, c := range src {
		shape, err := shapeNameToKind(c.Shape)
		if err != nil {
			diagnostics = append(diagnostics, fmt.Sprintf("%s collider %d: %v", owner, index, err))
			continue
		}
		out = append(out, physics.ColliderConfig{
			Shape:     shape,
			Offset:    physics.Vec3{X: c.Offset.X, Y: c.Offset.Y, Z: c.Offset.Z},
			Rotation:  eulerToQuat(IRVector3{X: c.Rotation.X, Y: c.Rotation.Y, Z: c.Rotation.Z}),
			IsTrigger: c.IsTrigger,
			Width:     c.Width,
			Height:    c.Height,
			Depth:     c.Depth,
			Radius:    c.Radius,
			Normal:    physics.Vec3{X: c.Normal.X, Y: c.Normal.Y, Z: c.Normal.Z},
			Distance:  c.Distance,
		})
	}
	return out, diagnostics
}

// constraintToPhysics translates one scene constraint.
//
// The engine builds four joints: "distance", "point", "hinge" and "fixed". A
// scene names the joint through Kind and gives the two attach points. An empty
// Kind means "distance", which keeps older scenes working.
//
// IRConstraint carries no axis, motor or limit fields, so a scene-declared
// hinge turns about the body local +Y axis with no motor and no limit. Build
// the hinge through physics.HingeConstraint to set an axis, a motor or limits.
func constraintToPhysics(c IRConstraint) physics.ConstraintSpec {
	kind := strings.ToLower(strings.TrimSpace(c.Kind))
	if kind == "" {
		kind = "distance"
	}
	return physics.ConstraintSpec{
		Kind:     kind,
		BodyAID:  strings.TrimSpace(c.BodyA),
		BodyBID:  strings.TrimSpace(c.BodyB),
		AttachA:  physics.Vec3{X: c.AttachA.X, Y: c.AttachA.Y, Z: c.AttachA.Z},
		AttachB:  physics.Vec3{X: c.AttachB.X, Y: c.AttachB.Y, Z: c.AttachB.Z},
		Distance: c.Distance,
		Softness: c.Softness,
	}
}

// shapeNameToKind maps a scene shape name onto a physics collider shape.
//
// "convex" and "mesh" are rejected on purpose. The physics engine supports both
// shapes, but Collider3D carries no vertex or index buffer, so a scene-declared
// hull or mesh would have no geometry and would pass through every body. Build
// such colliders through the physics API, where ColliderConfig.Vertices and
// ColliderConfig.Indices supply the geometry.
func shapeNameToKind(name string) (physics.ColliderShape, error) {
	trimmed := strings.ToLower(strings.TrimSpace(name))
	switch trimmed {
	case "box":
		return physics.ShapeBox, nil
	case "sphere":
		return physics.ShapeSphere, nil
	case "capsule":
		return physics.ShapeCapsule, nil
	case "plane":
		return physics.ShapePlane, nil
	case "cylinder":
		return physics.ShapeCylinder, nil
	case "cone":
		return physics.ShapeCone, nil
	case "convex", "convexhull":
		return 0, fmt.Errorf("shape %q needs vertex data that Collider3D cannot carry; declare the hull through physics.ColliderConfig.Vertices instead", trimmed)
	case "mesh", "trianglemesh":
		return 0, fmt.Errorf("shape %q needs vertex and index data that Collider3D cannot carry; declare the mesh through physics.ColliderConfig.Vertices and Indices instead", trimmed)
	case "":
		return 0, fmt.Errorf("collider Shape is empty; use box, sphere, capsule, plane, cylinder or cone")
	}
	return 0, fmt.Errorf("unknown collider shape %q; use box, sphere, capsule, plane, cylinder or cone", trimmed)
}

// eulerToQuat converts XYZ Euler radians to a unit quaternion using the
// ZYX intrinsic / XYZ extrinsic convention that matches the existing
// Scene3D renderer. Fine for static initial poses; runtime updates from
// the solver use quaternions directly.
func eulerToQuat(e IRVector3) physics.Quat {
	cx := det.Cos(e.X * 0.5)
	sx := det.Sin(e.X * 0.5)
	cy := det.Cos(e.Y * 0.5)
	sy := det.Sin(e.Y * 0.5)
	cz := det.Cos(e.Z * 0.5)
	sz := det.Sin(e.Z * 0.5)
	return physics.Quat{
		X: float64(sx*cy*cz) - float64(cx*sy*sz),
		Y: float64(cx*sy*cz) + float64(sx*cy*sz),
		Z: float64(cx*cy*sz) - float64(sx*sy*cz),
		W: float64(cx*cy*cz) + float64(sx*sy*sz),
	}.Normalize()
}

func physicsQuatToEuler(q physics.Quat) Euler {
	return eulerFromQuaternion(quaternion{X: q.X, Y: q.Y, Z: q.Z, W: q.W})
}

// BodyTransformPatch converts a physics.RigidBody's current world position and
// rotation into a scene TransformPatch with resolved scale.
func BodyTransformPatch(body *physics.RigidBody, scale Vector3) TransformPatch {
	if body == nil {
		s := resolvedSceneScale(scale)
		return TransformPatch{ScaleX: s.X, ScaleY: s.Y, ScaleZ: s.Z}
	}
	rot := physicsQuatToEuler(body.Rotation)
	s := resolvedSceneScale(scale)
	return TransformPatch{
		X:         body.Position.X,
		Y:         body.Position.Y,
		Z:         body.Position.Z,
		RotationX: rot.X,
		RotationY: rot.Y,
		RotationZ: rot.Z,
		ScaleX:    s.X,
		ScaleY:    s.Y,
		ScaleZ:    s.Z,
	}
}

// SyncWorldTransformCommands builds CommandSetTransform updates for every named
// rigid body in world, in deterministic body order.
func SyncWorldTransformCommands(world *physics.World, scales map[string]Vector3) []Command {
	if world == nil {
		return nil
	}
	bodies := world.Bodies()
	if len(bodies) == 0 {
		return nil
	}
	commands := make([]Command, 0, len(bodies))
	for _, body := range bodies {
		if body == nil || body.ID == "" {
			continue
		}
		var scale Vector3
		if scales != nil {
			scale = scales[body.ID]
		}
		commands = append(commands, SetTransformCommand(body.ID, BodyTransformPatch(body, scale)))
	}
	return commands
}

// PhysicsPoseCommands builds CommandSetTransform updates that move each mesh
// to its body: position and rotation of every body with an ID that can move, in
// body order. Unlike SyncWorldTransformCommands it leaves the scale of each
// mesh alone.
func PhysicsPoseCommands(world *physics.World) []Command {
	if world == nil {
		return nil
	}
	var commands []Command
	for _, body := range world.Bodies() {
		if body == nil || body.ID == "" || body.Mass <= 0 {
			continue
		}
		rot := physicsQuatToEuler(body.Rotation)
		commands = append(commands, Command{Kind: CommandSetTransform, ObjectID: body.ID, Data: map[string]float64{
			"x": body.Position.X, "y": body.Position.Y, "z": body.Position.Z,
			"rotationX": rot.X, "rotationY": rot.Y, "rotationZ": rot.Z,
		}})
	}
	return commands
}

// SyncWorldPoseFrame updates matching MeshInstanceIR entries inside frame from
// named rigid bodies in world. It returns the number of updated instances.
func SyncWorldPoseFrame(world *physics.World, frame *PoseFrame) int {
	if world == nil || frame == nil {
		return 0
	}
	bodies := world.Bodies()
	if len(bodies) == 0 {
		return 0
	}
	byID := make(map[string]*physics.RigidBody, len(bodies))
	for _, body := range bodies {
		if body != nil && body.ID != "" {
			byID[body.ID] = body
		}
	}
	updated := 0
	for bi := range frame.Batches {
		batch := &frame.Batches[bi]
		for ii := range batch.Instances {
			inst := &batch.Instances[ii]
			body, ok := byID[inst.ID]
			if !ok {
				continue
			}
			applyBodyToInstance(body, inst)
			updated++
		}
	}
	return updated
}

func applyBodyToInstance(body *physics.RigidBody, inst *MeshInstanceIR) {
	if body == nil || inst == nil {
		return
	}
	rot := physicsQuatToEuler(body.Rotation)
	inst.X = body.Position.X
	inst.Y = body.Position.Y
	inst.Z = body.Position.Z
	inst.RotationX = rot.X
	inst.RotationY = rot.Y
	inst.RotationZ = rot.Z
	resolved := resolvedSceneScale(Vector3{X: inst.ScaleX, Y: inst.ScaleY, Z: inst.ScaleZ})
	inst.ScaleX = resolved.X
	inst.ScaleY = resolved.Y
	inst.ScaleZ = resolved.Z
}

// RagdollJointTransform holds one active ragdoll bone's world-space and
// parent-relative local-space transforms converted to GoSX scene Euler angles.
type RagdollJointTransform struct {
	BoneIndex     int
	BoneName      string
	ParentIndex   int
	WorldPosition Vector3
	WorldRotation Euler
	LocalPosition Vector3
	LocalRotation Euler
}

// RagdollJointTransforms computes world and parent-relative local transforms
// for every bone in ragdoll in declaration order.
func RagdollJointTransforms(ragdoll *physics.ActiveRagdoll) []RagdollJointTransform {
	if ragdoll == nil || len(ragdoll.Bones) == 0 {
		return nil
	}
	out := make([]RagdollJointTransform, len(ragdoll.Bones))
	for i, bone := range ragdoll.Bones {
		name := ""
		if i < len(ragdoll.BoneNames) {
			name = ragdoll.BoneNames[i]
		}
		if name == "" && bone != nil {
			name = bone.ID
		}
		parentIdx := -1
		if i < len(ragdoll.Parents) {
			parentIdx = ragdoll.Parents[i]
		}
		jt := RagdollJointTransform{
			BoneIndex:   i,
			BoneName:    name,
			ParentIndex: parentIdx,
		}
		if bone == nil {
			out[i] = jt
			continue
		}
		jt.WorldPosition = Vector3{X: bone.Position.X, Y: bone.Position.Y, Z: bone.Position.Z}
		jt.WorldRotation = physicsQuatToEuler(bone.Rotation)
		if parentIdx >= 0 && parentIdx < len(ragdoll.Bones) && ragdoll.Bones[parentIdx] != nil {
			parent := ragdoll.Bones[parentIdx]
			parentInv := parent.Rotation.Conjugate()
			relPos := parentInv.Rotate(bone.Position.Sub(parent.Position))
			relRot := parentInv.Mul(bone.Rotation).Normalize()
			jt.LocalPosition = Vector3{X: relPos.X, Y: relPos.Y, Z: relPos.Z}
			jt.LocalRotation = physicsQuatToEuler(relRot)
		} else {
			jt.LocalPosition = jt.WorldPosition
			jt.LocalRotation = jt.WorldRotation
		}
		out[i] = jt
	}
	return out
}

func ragdollBoneSceneID(ragdoll *physics.ActiveRagdoll, idx int, prefix string) string {
	var name string
	if ragdoll != nil && idx >= 0 && idx < len(ragdoll.BoneNames) {
		name = ragdoll.BoneNames[idx]
	}
	if name == "" && ragdoll != nil && idx >= 0 && idx < len(ragdoll.Bones) && ragdoll.Bones[idx] != nil {
		name = ragdoll.Bones[idx].ID
	}
	if name == "" {
		name = fmt.Sprintf("bone-%d", idx)
	}
	return prefix + name
}

// SyncRagdollTransformCommands builds CommandSetTransform updates for each bone
// in ragdoll. When prefix is non-empty, object IDs are prefix + boneName.
func SyncRagdollTransformCommands(ragdoll *physics.ActiveRagdoll, prefix string, scales map[string]Vector3) []Command {
	if ragdoll == nil || len(ragdoll.Bones) == 0 {
		return nil
	}
	commands := make([]Command, 0, len(ragdoll.Bones))
	for i, bone := range ragdoll.Bones {
		if bone == nil {
			continue
		}
		id := ragdollBoneSceneID(ragdoll, i, prefix)
		var scale Vector3
		if scales != nil {
			if s, ok := scales[id]; ok {
				scale = s
			} else if i < len(ragdoll.BoneNames) {
				scale = scales[ragdoll.BoneNames[i]]
			}
		}
		commands = append(commands, SetTransformCommand(id, BodyTransformPatch(bone, scale)))
	}
	return commands
}

// SyncRagdollPoseFrame updates or appends a PoseBatch named batchID in frame
// SyncRagdollPoseFrame updates an existing PoseBatch matching batchID (or
// appends one if missing) inside frame with world-space bone transforms from
// ragdoll, preserving any pre-populated instance order on the batch.
func SyncRagdollPoseFrame(ragdoll *physics.ActiveRagdoll, batchID, prefix string, frame *PoseFrame) error {
	return SyncRagdollPoseFrameWithOrder(ragdoll, batchID, prefix, nil, frame)
}

// SyncRagdollPoseFrameWithOrder updates or creates batchID inside frame using
// mountedOrder when provided so PoseFrame instances match the mounted scene
// batch membership and order exactly. If an existing batch already holds
// instances and mountedOrder is nil, its current instance order is preserved.
func SyncRagdollPoseFrameWithOrder(ragdoll *physics.ActiveRagdoll, batchID, prefix string, mountedOrder []string, frame *PoseFrame) error {
	if ragdoll == nil {
		return errors.New("scene: nil ActiveRagdoll")
	}
	if frame == nil {
		return errors.New("scene: nil PoseFrame")
	}
	if strings.TrimSpace(batchID) == "" {
		return errors.New("scene: SyncRagdollPoseFrame requires non-empty batchID")
	}

	byID := make(map[string]*physics.RigidBody, len(ragdoll.Bones)*2)
	for i, bone := range ragdoll.Bones {
		if bone == nil {
			continue
		}
		id := ragdollBoneSceneID(ragdoll, i, prefix)
		byID[id] = bone
		if prefix != "" && i < len(ragdoll.BoneNames) && ragdoll.BoneNames[i] != "" {
			byID[ragdoll.BoneNames[i]] = bone
		}
	}

	batchIdx := -1
	for i := range frame.Batches {
		if frame.Batches[i].ID == batchID {
			batchIdx = i
			break
		}
	}
	if batchIdx < 0 {
		instances, err := buildRagdollBatchInstances(ragdoll, prefix, mountedOrder, byID)
		if err != nil {
			return err
		}
		frame.Batches = append(frame.Batches, PoseBatch{
			ID:        batchID,
			Instances: instances,
		})
		return nil
	}

	batch := &frame.Batches[batchIdx]
	if len(batch.Instances) == 0 {
		instances, err := buildRagdollBatchInstances(ragdoll, prefix, mountedOrder, byID)
		if err != nil {
			return err
		}
		batch.Instances = instances
		return nil
	}
	if len(mountedOrder) > 0 {
		if len(batch.Instances) != len(mountedOrder) {
			return fmt.Errorf("scene: ragdoll batch %q instance count %d does not match mounted order %d", batchID, len(batch.Instances), len(mountedOrder))
		}
		for i, id := range mountedOrder {
			if batch.Instances[i].ID != id {
				return fmt.Errorf("scene: ragdoll batch %q instance[%d]=%q does not match mounted order %q", batchID, i, batch.Instances[i].ID, id)
			}
		}
	}
	for ii := range batch.Instances {
		inst := &batch.Instances[ii]
		if bone, ok := byID[inst.ID]; ok {
			applyBodyToInstance(bone, inst)
		} else if len(mountedOrder) > 0 {
			return fmt.Errorf("scene: mounted ragdoll instance %q missing from ActiveRagdoll", inst.ID)
		}
	}
	return nil
}

func buildRagdollBatchInstances(ragdoll *physics.ActiveRagdoll, prefix string, mountedOrder []string, byID map[string]*physics.RigidBody) ([]MeshInstanceIR, error) {
	if len(mountedOrder) > 0 {
		instances := make([]MeshInstanceIR, 0, len(mountedOrder))
		seen := make(map[string]struct{}, len(mountedOrder))
		for _, id := range mountedOrder {
			if _, dup := seen[id]; dup {
				return nil, fmt.Errorf("scene: duplicate mounted ragdoll instance %q", id)
			}
			seen[id] = struct{}{}
			bone, ok := byID[id]
			if !ok {
				return nil, fmt.Errorf("scene: mounted ragdoll instance %q missing from ActiveRagdoll", id)
			}
			inst := MeshInstanceIR{
				ID:     id,
				ScaleX: 1,
				ScaleY: 1,
				ScaleZ: 1,
			}
			applyBodyToInstance(bone, &inst)
			instances = append(instances, inst)
		}
		return instances, nil
	}

	instances := make([]MeshInstanceIR, 0, len(ragdoll.Bones))
	for i, bone := range ragdoll.Bones {
		if bone == nil {
			continue
		}
		inst := MeshInstanceIR{
			ID:     ragdollBoneSceneID(ragdoll, i, prefix),
			ScaleX: 1,
			ScaleY: 1,
			ScaleZ: 1,
		}
		applyBodyToInstance(bone, &inst)
		instances = append(instances, inst)
	}
	return instances, nil
}

type syncedPoseKey struct {
	pos   physics.Vec3
	rot   physics.Quat
	scale Vector3
}

// PhysicsSceneBridge tracks last-synced rigid body and ragdoll bone poses so
// live simulation updates emit only changed CommandSetTransform commands while
// keeping PoseFrame batches current.
type PhysicsSceneBridge struct {
	last        map[string]syncedPoseKey
	batchOrders map[string][]string
}

// NewPhysicsSceneBridge creates a stateful physics-to-scene transform sync bridge.
func NewPhysicsSceneBridge() *PhysicsSceneBridge {
	return &PhysicsSceneBridge{
		last:        make(map[string]syncedPoseKey),
		batchOrders: make(map[string][]string),
	}
}

// SetMountedBatchOrder registers the mounted scene instance ID order for
// batchID so SyncRagdoll preserves exact PoseFrame membership and ordering even
// when constructing a fresh PoseFrame.
func (b *PhysicsSceneBridge) SetMountedBatchOrder(batchID string, instanceIDs []string) {
	if b == nil || strings.TrimSpace(batchID) == "" {
		return
	}
	if b.batchOrders == nil {
		b.batchOrders = make(map[string][]string)
	}
	if len(instanceIDs) == 0 {
		delete(b.batchOrders, batchID)
		return
	}
	copied := make([]string, len(instanceIDs))
	copy(copied, instanceIDs)
	b.batchOrders[batchID] = copied
}

// Reset clears cached poses so the next sync emits transforms for all bodies.
func (b *PhysicsSceneBridge) Reset() {
	if b != nil && b.last != nil {
		clear(b.last)
	}
}

// SyncWorld emits CommandSetTransform commands for rigid bodies whose poses
// changed since the previous sync (skipping unchanged/sleeping bodies).
func (b *PhysicsSceneBridge) SyncWorld(world *physics.World, scales map[string]Vector3) []Command {
	if b == nil || world == nil {
		return nil
	}
	if b.last == nil {
		b.last = make(map[string]syncedPoseKey)
	}
	bodies := world.Bodies()
	var cmds []Command
	for _, body := range bodies {
		if body == nil || body.ID == "" {
			continue
		}
		var scale Vector3
		if scales != nil {
			scale = scales[body.ID]
		}
		cur := syncedPoseKey{pos: body.Position, rot: body.Rotation, scale: resolvedSceneScale(scale)}
		if prev, seen := b.last[body.ID]; seen && prev == cur {
			continue
		}
		b.last[body.ID] = cur
		cmds = append(cmds, SetTransformCommand(body.ID, BodyTransformPatch(body, scale)))
	}
	return cmds
}

// SyncRagdoll emits CommandSetTransform commands for ragdoll bones whose poses
// changed since the previous sync and updates frame when non-nil.
func (b *PhysicsSceneBridge) SyncRagdoll(ragdoll *physics.ActiveRagdoll, batchID, prefix string, scales map[string]Vector3, frame *PoseFrame) ([]Command, error) {
	if b == nil || ragdoll == nil {
		return nil, nil
	}
	if b.last == nil {
		b.last = make(map[string]syncedPoseKey)
	}
	var cmds []Command
	for i, bone := range ragdoll.Bones {
		if bone == nil {
			continue
		}
		id := ragdollBoneSceneID(ragdoll, i, prefix)
		var scale Vector3
		if scales != nil {
			if s, ok := scales[id]; ok {
				scale = s
			} else if i < len(ragdoll.BoneNames) {
				scale = scales[ragdoll.BoneNames[i]]
			}
		}
		cur := syncedPoseKey{pos: bone.Position, rot: bone.Rotation, scale: resolvedSceneScale(scale)}
		if prev, seen := b.last[id]; seen && prev == cur {
			continue
		}
		b.last[id] = cur
		cmds = append(cmds, SetTransformCommand(id, BodyTransformPatch(bone, scale)))
	}
	if frame != nil && strings.TrimSpace(batchID) != "" {
		if err := SyncRagdollPoseFrameWithOrder(ragdoll, batchID, prefix, b.batchOrders[batchID], frame); err != nil {
			return cmds, err
		}
	}
	return cmds, nil
}
