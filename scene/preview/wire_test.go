package preview

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestWireframeOfInlineVerticesDrawsEveryEdge follows the browser runtime, which
// has no outline for a mesh without a built-in shape.
func TestWireframeOfInlineVerticesDrawsEveryEdge(t *testing.T) {
	on := true
	ir := scene.SceneIR{Objects: []scene.ObjectIR{{ID: "quad", Kind: "gltf-mesh", Wireframe: &on, Color: "#ffffff",
		Vertices: &scene.MeshVertices{Count: 4, Positions: []float64{-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0}, Indices: []uint32{0, 1, 2, 0, 2, 3}}}}}
	frame := BundleIR(ir, Options{})
	if len(frame.InstancedMeshes) != 1 || len(frame.Objects) != 1 || frame.Objects[0].VertexCount != 12 {
		t.Fatalf("meshes %d, objects %+v, want the filled mesh and one outline of six edges", len(frame.InstancedMeshes), frame.Objects)
	}
	want := []float64{-1, -1, 0, 1, -1, 0, 1, -1, 0, 1, 1, 0, 1, 1, 0, -1, -1, 0}
	for i, p := range want {
		if frame.WorldPositions[i] != p {
			t.Fatalf("first triangle = %v, want %v", frame.WorldPositions[:18], want)
		}
	}
}
