package scene

import (
	"maps"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/internal/scenehierarchy"
	"m31labs.dev/gosx/motion"
)

// GroupIR retains a transform boundary for an animated subtree. Descendants
// address it by ParentNode and keep their transforms in its local coordinates.
// Groups without spin remain flattened unless an animated ancestor needs the
// boundary. ParentMatrix holds any statically lowered prefix between boundaries.
type GroupIR = scenehierarchy.Group

func groupLegacyProps(group GroupIR) map[string]any {
	record := map[string]any{"id": group.ID}
	setString(record, "parentNode", group.ParentNode)
	setString(record, "follow", group.Follow)
	for _, field := range []struct {
		name  string
		value float64
	}{
		{"x", group.X}, {"y", group.Y}, {"z", group.Z},
		{"rotationX", group.RotationX}, {"rotationY", group.RotationY}, {"rotationZ", group.RotationZ},
		{"spinX", group.SpinX}, {"spinY", group.SpinY}, {"spinZ", group.SpinZ},
		{"scaleX", group.ScaleX}, {"scaleY", group.ScaleY}, {"scaleZ", group.ScaleZ},
	} {
		setNumeric(record, field.name, field.value)
	}
	if len(group.Rest) > 0 {
		record["rest"] = append([]float64(nil), group.Rest...)
	}
	if len(group.ParentMatrix) > 0 {
		record["parentMatrix"] = append([]float64(nil), group.ParentMatrix...)
	}
	return record
}

func spinningTransform(position Vector3, rotation Euler, scale Vector3, spin Euler, seconds float64) worldTransform {
	if spin == (Euler{}) || seconds == 0 {
		return localScaledTransform(position, rotation, scale)
	}
	q := motion.QuatFromEuler(float64(spin.X*seconds), float64(spin.Y*seconds), float64(spin.Z*seconds))
	local := worldTransform{Position: position, Rotation: (quaternion{X: q.X, Y: q.Y, Z: q.Z, W: q.W}).mul(quaternionFromEuler(rotation)).normalized()}
	if !isUnitSceneScale(scale) {
		local.HasMatrix = true
		local.Matrix = affineFromTRS(position, local.Rotation, scale)
	}
	return local
}

func (l *graphLowerer) lowerRetainedGroup(group Group, parent worldTransform) {
	id := strings.TrimSpace(group.ID)
	if id == "" {
		l.nextGroupID++
		id = "scene-group-" + intString(l.nextGroupID)
	}
	named := id
	for l.retained[id] {
		l.nextGroupID++
		id = "scene-group-" + intString(l.nextGroupID)
	}
	if id != named {
		logOnce("gosx: several groups in a scene have the ID %q. Clips and other targets reach the first one only. Give each group its own ID", named)
	}
	if l.retained == nil {
		l.retained = map[string]bool{}
	}
	l.retained[id] = true
	record := GroupIR{
		ID: id, ParentNode: parent.ParentNode,
		X: group.Position.X, Y: group.Position.Y, Z: group.Position.Z,
		RotationX: group.Rotation.X, RotationY: group.Rotation.Y, RotationZ: group.Rotation.Z,
		SpinX: group.Spin.X, SpinY: group.Spin.Y, SpinZ: group.Spin.Z,
		ScaleX: group.Scale.X, ScaleY: group.Scale.Y, ScaleZ: group.Scale.Z,
	}
	if parent.HasMatrix || parent.Position != (Vector3{}) || parent.Rotation != (quaternion{W: 1}) {
		record.ParentMatrix = affineSlice(worldAffine(parent))
	}
	l.groups = append(l.groups, record)
	if group.Spin != (Euler{}) {
		l.spinTracks = append(l.spinTracks, spinMotionTrack(group.Spin, id))
	}
	childParent := identityTransform()
	childParent.ParentNode = id
	l.anchors[id] = childParent
	for _, child := range group.Children {
		l.lowerGroupChild(child, childParent)
	}
}

func (l *graphLowerer) lowerGroupChild(node Node, parent worldTransform) {
	starts := [7]int{len(l.objects), len(l.models), len(l.points), len(l.instancedMeshes), len(l.instancedGLBMeshes), len(l.computeParticles), len(l.lights)}
	l.lowerNode(node, parent)
	// A nested retained group has already bound its own records. Fill only
	// unbound descendants, including helper-generated geometry and mesh children.
	for index := starts[0]; index < len(l.objects); index++ {
		if l.objects[index].ParentNode == "" {
			l.objects[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[1]; index < len(l.models); index++ {
		if l.models[index].ParentNode == "" {
			l.models[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[2]; index < len(l.points); index++ {
		if l.points[index].ParentNode == "" {
			l.points[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[3]; index < len(l.instancedMeshes); index++ {
		if l.instancedMeshes[index].ParentNode == "" {
			l.instancedMeshes[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[4]; index < len(l.instancedGLBMeshes); index++ {
		if l.instancedGLBMeshes[index].ParentNode == "" {
			l.instancedGLBMeshes[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[5]; index < len(l.computeParticles); index++ {
		if l.computeParticles[index].ParentNode == "" {
			l.computeParticles[index].ParentNode = parent.ParentNode
		}
	}
	for index := starts[6]; index < len(l.lights); index++ {
		if l.lights[index].ParentNode == "" {
			l.lights[index].ParentNode = parent.ParentNode
		}
	}
}

// followChildren puts the children of a mesh that can move behind a boundary
// that moves with it. They are lowered where they stand; the boundary's matrix
// is how far the mesh is from where it was authored, without its scale.
func (l *graphLowerer) followChildren(mesh Mesh, id string, parent, world worldTransform) {
	if _, shared := l.followed[id]; shared {
		for _, child := range mesh.Children {
			l.lowerNode(child, world)
		}
		return // settleSharedIDs reports it
	}
	group := GroupIR{
		ID: "scene-follow-" + id, Follow: id, ParentNode: parent.ParentNode,
		X: mesh.Position.X, Y: mesh.Position.Y, Z: mesh.Position.Z,
		RotationX: mesh.Rotation.X, RotationY: mesh.Rotation.Y, RotationZ: mesh.Rotation.Z,
		SpinX: mesh.Spin.X, SpinY: mesh.Spin.Y, SpinZ: mesh.Spin.Z,
	}
	if parent.HasMatrix || parent.Position != (Vector3{}) || parent.Rotation != (quaternion{W: 1}) {
		group.ParentMatrix = affineSlice(worldAffine(parent))
	}
	if rest, ok := inverseAffine(worldAffine(world)); ok {
		group.Rest = affineSlice(rest)
	}
	if l.followed == nil {
		l.followed = map[string]followBoundary{}
	}
	l.followed[id] = followBoundary{group: len(l.groups), object: len(l.objects) - 1}
	l.groups = append(l.groups, group)
	world.ParentNode = group.ID
	for _, child := range mesh.Children {
		l.lowerGroupChild(child, world)
	}
}

// settleSharedIDs keeps children where they were authored when several meshes
// have the ID of their parent. The browser knows the last mesh for an ID, so a
// boundary made for an earlier one would carry its children to another mesh.
func (l *graphLowerer) settleSharedIDs() {
	if len(l.followed) == 0 {
		return
	}
	last := map[string]int{}
	for i, object := range l.objects {
		last[object.ID] = i
	}
	for _, id := range slices.Sorted(maps.Keys(l.followed)) {
		at := l.followed[id]
		if last[id] == at.object {
			continue
		}
		l.groups[at.group] = GroupIR{ID: l.groups[at.group].ID, ParentNode: l.groups[at.group].ParentNode}
		logOnce("gosx: several meshes in a scene have the ID %q. The browser draws the last one, and their children do not move with it. Give each mesh its own ID", id)
	}
}

// followBoundary is where the lowered scene holds the boundary that follows a
// mesh, and that mesh.
type followBoundary struct{ group, object int }

// GroupWorldMatrices evaluates retained parent transforms at scene-clock time:
// authored base orientation, then the angular-velocity quaternion, then parents.
// Mesh.Spin adds to the angles instead. A group that follows a mesh turns with
// its Spin here, but its Drift is left out; SceneIR.ParentWorldMatrices has both.
// Empty hierarchies perform no allocation.
func GroupWorldMatrices(groups []GroupIR, seconds float64) (map[string][16]float64, error) {
	return scenehierarchy.WorldMatrices(groups, seconds)
}

func validSpinTime(spin Euler, seconds float64) bool {
	if spin == (Euler{}) {
		return true
	}
	for _, angle := range []float64{float64(spin.X * seconds), float64(spin.Y * seconds), float64(spin.Z * seconds)} {
		if math.IsNaN(angle) || math.IsInf(angle, 0) {
			return false
		}
	}
	return true
}
