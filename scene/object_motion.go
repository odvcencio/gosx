package scene

import (
	"fmt"
	"slices"

	"m31labs.dev/gosx/internal/sceneaffine"
)

// meshTransform is where a mesh that moves is in its parent at a time, without its
// scale. It returns false when the time takes the mesh out of range.
func meshTransform(mesh *Mesh, seconds float64) (worldTransform, bool) {
	position, angles, ok := sceneaffine.Motion{
		Spin:       [3]float64{mesh.Spin.X, mesh.Spin.Y, mesh.Spin.Z},
		Shift:      [3]float64{mesh.Drift.X, mesh.Drift.Y, mesh.Drift.Z},
		DriftSpeed: mesh.DriftSpeed, DriftPhase: mesh.DriftPhase,
	}.At([3]float64{mesh.Position.X, mesh.Position.Y, mesh.Position.Z}, [3]float64{mesh.Rotation.X, mesh.Rotation.Y, mesh.Rotation.Z}, seconds)
	return localTransform(Vec3(position[0], position[1], position[2]), Rotate(angles[0], angles[1], angles[2])), ok
}

// spriteTransform is where a floating sprite is in its parent at a time.
func spriteTransform(sprite *Sprite, seconds float64) (worldTransform, bool) {
	if sprite.Shift == (Vector3{}) {
		return localTransform(sprite.Position, Euler{}), true
	}
	position, _, ok := sceneaffine.Motion{
		Shift:      [3]float64{sprite.Shift.X, sprite.Shift.Y, sprite.Shift.Z},
		DriftSpeed: sprite.DriftSpeed, DriftPhase: sprite.DriftPhase,
	}.At([3]float64{sprite.Position.X, sprite.Position.Y, sprite.Position.Z}, [3]float64{}, seconds)
	return localTransform(Vec3(position[0], position[1], position[2]), Euler{}), ok
}

// placement is where a lowered object is in its parent at a time.
func (o *ObjectIR) placement(seconds float64) (Vector3, Euler, bool) {
	position, angles, ok := sceneaffine.Motion{
		Spin:       [3]float64{o.SpinX, o.SpinY, o.SpinZ},
		Shift:      [3]float64{o.ShiftX, o.ShiftY, o.ShiftZ},
		DriftSpeed: o.DriftSpeed, DriftPhase: o.DriftPhase,
	}.At([3]float64{o.X, o.Y, o.Z}, [3]float64{o.RotationX, o.RotationY, o.RotationZ}, seconds)
	return Vec3(position[0], position[1], position[2]), Rotate(angles[0], angles[1], angles[2]), ok
}

// placed returns the model's object with the scale that the model keeps itself.
func (m *ModelIR) placed() *ObjectIR {
	object := m.ObjectIR
	object.ScaleX, object.ScaleY, object.ScaleZ = m.ScaleX, m.ScaleY, m.ScaleZ
	return &object
}

// groupsAt returns the groups of a scene. One that follows a mesh is where that
// mesh is at the time, so the children of a mesh that moves go with it.
func (ir SceneIR) groupsAt(seconds float64) ([]GroupIR, error) {
	groups := ir.Groups
	var objects map[string]*ObjectIR
	for i := range ir.Groups {
		id := ir.Groups[i].Follow
		if id == "" {
			continue
		}
		if objects == nil {
			groups = slices.Clone(groups)
			objects = make(map[string]*ObjectIR, len(ir.Objects))
			for j := range ir.Objects {
				objects[ir.Objects[j].ID] = &ir.Objects[j] // The browser knows the last one by a shared ID.
			}
		}
		object, group := objects[id], &groups[i]
		if object == nil {
			continue
		}
		position, angles, ok := object.placement(seconds)
		if !ok {
			return nil, fmt.Errorf("scene object %q has an invalid spin or drift", id)
		}
		group.X, group.Y, group.Z = position.X, position.Y, position.Z
		group.RotationX, group.RotationY, group.RotationZ = angles.X, angles.Y, angles.Z
		group.SpinX, group.SpinY, group.SpinZ = 0, 0, 0
		group.ParentMatrix = object.ParentMatrix // The object has its place under static parents already.
	}
	return groups, nil
}
