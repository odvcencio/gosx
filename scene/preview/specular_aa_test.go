package preview

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestSpecularAAWidensHighlightsOfCurvedMeshes counts the lit pixels of a small polished ball.
func TestSpecularAAWidensHighlightsOfCurvedMeshes(t *testing.T) {
	look := func(instanced bool, aa *scene.GeometricSpecularAA) (lit, brightest int) {
		t.Helper()
		ball := scene.SphereGeometry{Radius: 0.5, Segments: 32}
		material := scene.StandardMaterial{Color: "#c0c0c0", Metalness: 1, Roughness: 0.15, SpecularAA: aa}
		var node scene.Node = scene.Mesh{ID: "ball", Geometry: ball, Material: material}
		if instanced {
			node = scene.InstancedMesh{ID: "balls", Count: 1, Geometry: ball, Material: material, Positions: []scene.Vector3{{}}}
		}
		plain := material
		plain.SpecularAA = nil
		first := scene.Mesh{ID: "outside", Geometry: ball, Material: plain, Position: scene.Vec3(9, 0, 0)}
		result, err := Render(scene.Props{
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
			Environment:        scene.Environment{ToneMapping: "none"},
			Graph:              scene.NewGraph(first, node, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.2, Direction: scene.Vec3(-0.3, -0.3, -1)}),
		}, Options{Width: 40, Height: 40, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
		}
		for i := 0; i < len(result.Image.Pix); i += 4 {
			value := int(result.Image.Pix[i])
			brightest = max(brightest, value)
			if value > 40 {
				lit++
			}
		}
		return lit, brightest
	}
	for _, instanced := range []bool{false, true} {
		sharp, peak := look(instanced, nil)
		wide, filtered := look(instanced, &scene.GeometricSpecularAA{Variance: 0.5, Threshold: 0.3})
		if wide < sharp+sharp/2 || filtered > peak {
			t.Errorf("instanced %v: the highlight covers %d pixels up to %d, filtered %d up to %d", instanced, sharp, peak, wide, filtered)
		}
		if held, _ := look(instanced, &scene.GeometricSpecularAA{Variance: 0.5, Threshold: 0.0005}); held >= wide {
			t.Errorf("instanced %v: a low threshold gives %d pixels, a high one %d", instanced, held, wide)
		}
		if off, same := look(instanced, &scene.GeometricSpecularAA{Variance: 0.5}); off != sharp || same != peak {
			t.Errorf("instanced %v: without a threshold the highlight still changes", instanced)
		}
	}
}
