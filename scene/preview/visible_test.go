package preview_test

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// TestOneLevelOfDetailDraws moves the camera away from groups with three levels and
// lists what the renderer gets.
func TestOneLevelOfDetailDraws(t *testing.T) {
	ball := scene.SphereGeometry{Radius: 0.5}
	level := func(name string) scene.Node {
		return scene.Group{Children: []scene.Node{
			scene.Mesh{ID: "mesh-" + name, Geometry: ball, Material: scene.StandardMaterial{}},
			scene.InstancedMesh{ID: "copies-" + name, Count: 1, Geometry: ball, Material: scene.StandardMaterial{}, Positions: []scene.Vector3{{X: 2}}},
			scene.Points{ID: "points-" + name, Count: 1, Positions: []scene.Vector3{{}}},
			scene.Label{ID: "label-" + name, Text: name},
			scene.PointLight{ID: "light-" + name, Intensity: 1},
			scene.ComputeParticles{ID: "particles-" + name, Count: 1},
		}}
	}
	graph := scene.NewGraph(
		scene.Mesh{ID: "always", Geometry: ball, Material: scene.StandardMaterial{}},
		// The levels stand 10 units off the origin and are listed out of order.
		scene.LODGroup{ID: "tree", Position: scene.Vec3(0, 0, -10), Levels: []scene.LODLevel{
			{Distance: 30, Node: level("far")}, {Distance: 5, Node: level("near")}, {Distance: 20, Node: level("middle")}}},
	)
	for z, want := range map[float64]string{-8: "near", 0: "near", 9.9: "near", 10: "middle", 19.9: "middle", 20: "far", 500: "far"} {
		frame := preview.Bundle(scene.Props{Graph: graph, Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, z), Far: 1000}}, preview.Options{Width: 32, Height: 32})
		var got []string
		for _, m := range frame.InstancedMeshes {
			got = append(got, m.ID)
		}
		for _, p := range frame.Points {
			got = append(got, p.ID)
		}
		for _, l := range frame.Labels {
			got = append(got, l.ID)
		}
		for _, l := range frame.Lights {
			got = append(got, l.ID)
		}
		for _, p := range frame.ComputeParticles {
			got = append(got, p.ID)
		}
		if wanted := []string{"always", "mesh-" + want, "copies-" + want, "points-" + want, "label-" + want, "light-" + want, "particles-" + want}; !slices.Equal(got, wanted) {
			t.Errorf("at %g the frame holds %q, want %q", z, got, wanted)
		}
		for _, d := range frame.Diagnostics {
			if d.Code == "scene.preview.unsupported_compute-particles" {
				continue // Every preview with particles says that they start out empty.
			}
			t.Errorf("at %g: %s: %s", z, d.Code, d.Message)
		}
	}
}

// TestHiddenMeshesAndModelsDrawNothing also wants no file loaded for them.
func TestHiddenMeshesAndModelsDrawNothing(t *testing.T) {
	off, on := false, true
	box := scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}
	frame := preview.Bundle(scene.Props{Graph: scene.NewGraph(
		scene.Mesh{ID: "hidden", Geometry: box, Material: scene.StandardMaterial{}, Visible: &off},
		scene.Mesh{ID: "shown", Geometry: box, Material: scene.StandardMaterial{}, Visible: &on},
		scene.Model{ID: "ghost", Src: "/missing.glb", Visible: &off},
		scene.InstancedGLBMesh{ID: "ghosts", Src: "/missing.glb", Visible: &off, Instances: []scene.MeshInstance{{}}},
	)}, preview.Options{Width: 32, Height: 32})
	if len(frame.InstancedMeshes) != 1 || frame.InstancedMeshes[0].ID != "shown" {
		t.Errorf("the frame holds %d meshes, want only the shown one", len(frame.InstancedMeshes))
	}
	for _, d := range frame.Diagnostics {
		t.Errorf("%s: %s", d.Code, d.Message)
	}
}
