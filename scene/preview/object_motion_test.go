package preview_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// transformsAt returns the first matrix of each mesh and line of a scene at a time.
func transformsAt(t *testing.T, seconds float64, nodes ...scene.Node) map[string][]float64 {
	t.Helper()
	frame := preview.Bundle(scene.Props{Graph: scene.NewGraph(nodes...)}, preview.Options{Time: seconds})
	for _, d := range frame.Diagnostics {
		if d.Severity == "error" || d.Code == "scene.native.unsupported_object-field" {
			t.Errorf("%s: %s", d.Code, d.Message)
		}
	}
	out := map[string][]float64{}
	for _, mesh := range frame.InstancedMeshes {
		out[mesh.ID] = mesh.Transforms[:16]
	}
	return out
}

func transformed(m []float64, x, y, z float64) []float64 {
	out := make([]float64, 3)
	for i := range out {
		out[i] = m[i]*x + m[4+i]*y + m[8+i]*z + m[12+i]
	}
	return out
}

// TestMovingMeshes pins the pose of spinning and floating meshes at a time to the
// numbers of the browser.
func TestMovingMeshes(t *testing.T) {
	box := scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}
	const quarter = math.Pi / 2
	// The angles add up before they turn the mesh: X by a quarter, then Z by a half.
	spun := transformsAt(t, 2, scene.Mesh{ID: "m", Geometry: box, Position: scene.Vec3(1, 2, 3), Rotation: scene.Rotate(quarter/2, 0, quarter), Spin: scene.Rotate(quarter/4, 0, quarter/2)})["m"]
	assertFloatSliceNear(t, transformed(spun, 1, 0, 0), []float64{0, 2, 3}, 1e-12)
	assertFloatSliceNear(t, transformed(spun, 0, 1, 0), []float64{1, 2, 4}, 1e-12)
	assertFloatSliceNear(t, transformed(spun, 0, 0, 1), []float64{1, 3, 3}, 1e-12)

	floating := scene.Mesh{ID: "m", Geometry: box, Position: scene.Vec3(1, 2, 3), Drift: scene.Vec3(0.5, 0.25, 2), DriftSpeed: 0.7, DriftPhase: 0.3}
	for _, seconds := range []float64{0, 1.5} {
		angle := 0.3 + 0.7*seconds
		want := []float64{1 + 0.5*math.Cos(angle), 2 + 0.25*math.Sin(0.82*angle+0.35*0.3), 3 + 2*math.Sin(angle)}
		assertFloatSliceNear(t, transformsAt(t, seconds, floating)["m"][12:15], want, 1e-12)
	}
}

// TestWhatHangsOnAMovingMeshMovesWithIt covers children, whose place the scene
// document gives in the world, and instances with a named parent.
func TestWhatHangsOnAMovingMeshMovesWithIt(t *testing.T) {
	box := scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}
	parent := scene.Mesh{ID: "parent", Geometry: box, Position: scene.Vec3(1, 2, 3), Rotation: scene.Rotate(0.4, 0.2, -0.3),
		Spin: scene.Rotate(0.5, 0.3, 0.9), Drift: scene.Vec3(0.5, 0.25, 2), DriftSpeed: 0.7, DriftPhase: 0.3}
	parent.Children = []scene.Node{scene.Mesh{ID: "child", Geometry: box, Position: scene.Vec3(2, 0, 1)}}
	group := scene.Group{ID: "group", Position: scene.Vec3(0, 1, 0), Spin: scene.Rotate(0, 1, 0), Children: []scene.Node{parent}}
	batch := scene.InstancedMesh{ID: "batch", ParentNode: "parent", Geometry: box, Count: 1, Positions: []scene.Vector3{scene.Vec3(2, 0, 1)}}
	for _, seconds := range []float64{0, 1.5} {
		all := transformsAt(t, seconds, group, batch)
		if len(all) != 3 {
			t.Fatalf("got %d meshes, want 3", len(all))
		}
		want := transformed(all["parent"], 2, 0, 1)
		assertFloatSliceNear(t, all["child"][12:15], want, 1e-9)
		assertFloatSliceNear(t, all["batch"][12:15], want, 1e-9)
	}
}
