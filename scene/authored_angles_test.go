package scene_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestAuthoredAnglesReachTheScene: spins, clips and commands work on the angles,
// so the scene keeps the authored ones when no parent turns the node.
func TestAuthoredAnglesReachTheScene(t *testing.T) {
	turned := scene.Rotate(0.2, 2, -0.3)
	ir := scene.NewGraph(scene.Group{Position: scene.Vec3(1, 0, 0), Children: []scene.Node{
		scene.Mesh{ID: "still", Geometry: scene.BoxGeometry{Width: 1}, Rotation: turned},
		scene.Mesh{ID: "spinning", Geometry: scene.BoxGeometry{Width: 1}, Rotation: turned, Spin: scene.Rotate(0, 1, 0)},
		scene.Model{ID: "model", Src: "/m.glb", Rotation: turned},
		scene.Points{ID: "points", Positions: []scene.Vector3{{}}, Rotation: turned},
	}}).SceneIR()
	points := ir.Points[0]
	for _, o := range []scene.ObjectIR{ir.Objects[0], ir.Objects[1], ir.Models[0].ObjectIR,
		{ID: points.ID, X: points.X, RotationX: points.RotationX, RotationY: points.RotationY, RotationZ: points.RotationZ}} {
		if got := scene.Rotate(o.RotationX, o.RotationY, o.RotationZ); got != turned || o.X != 1 {
			t.Errorf("%s: angles %v at x %v, want %v at 1", o.ID, got, o.X, turned)
		}
	}
}

// TestMovingMeshStaysInTheFrameOfATurnedParent: the browser adds a spin to the
// angles and a drift to the position, so both have to be those in the parent.
func TestMovingMeshStaysInTheFrameOfATurnedParent(t *testing.T) {
	at, angles, quarter := scene.Vec3(1, 2, 3), scene.Rotate(0.3, 2, 0.7), scene.Rotate(math.Pi/2, 0, 0)
	box := scene.BoxGeometry{Width: 1}
	for name, mesh := range map[string]scene.Mesh{
		"spin":  {ID: "m", Geometry: box, Position: at, Rotation: angles, Spin: scene.Rotate(0, 1, 0)},
		"drift": {ID: "m", Geometry: box, Position: at, Rotation: angles, Drift: scene.Vec3(2, 0, 0)},
	} {
		for parent, node := range map[string]scene.Node{
			"group": scene.Group{Position: scene.Vec3(0, 7, 0), Rotation: quarter, Children: []scene.Node{mesh}},
			"mesh":  scene.Mesh{Geometry: box, Position: scene.Vec3(0, 7, 0), Rotation: quarter, Children: []scene.Node{mesh}},
		} {
			ir := scene.NewGraph(node).SceneIR()
			o := ir.Objects[len(ir.Objects)-1]
			if scene.Vec3(o.X, o.Y, o.Z) != at || scene.Rotate(o.RotationX, o.RotationY, o.RotationZ) != angles || len(o.ParentMatrix) != 16 {
				t.Fatalf("%s in a turned %s: %+v", name, parent, o)
			}
			// A quarter turn around X takes y to z and z to -y.
			m := o.ParentMatrix
			for i, want := range []float64{1, 7 - 3, 2} {
				if got := m[i]*o.X + m[4+i]*o.Y + m[8+i]*o.Z + m[12+i]; math.Abs(got-want) > 1e-12 {
					t.Errorf("%s in a turned %s: axis %d is at %v, want %v", name, parent, i, got, want)
				}
			}
		}
	}
}
