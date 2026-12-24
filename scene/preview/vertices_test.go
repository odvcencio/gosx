package preview

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/scene"
)

func TestMissingNormalsFollowTheBrowserRuntime(t *testing.T) {
	v := &scene.MeshVertices{Count: 3, Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, 0}}
	frame := BundleIR(scene.SceneIR{
		Objects:         []scene.ObjectIR{{ID: "one", Kind: "gltf-mesh", Vertices: v}},
		InstancedMeshes: []scene.InstancedMeshIR{{ID: "many", Kind: "gltf-mesh", Vertices: v, Transforms: trsMatrix(0, 0, 0, 0, 0, 0, 1, 1, 1)}},
	}, Options{})
	if got := frame.InstancedMeshes[0].Vertices.Normals; !slices.Equal(got, []float64{0, 1, 0, 0, 1, 0, 0, 1, 0}) {
		t.Errorf("object normals = %v, want up", got)
	}
	if got := frame.InstancedMeshes[1].Vertices.Normals; got != nil {
		t.Errorf("instance normals = %v, want none, for flat shading", got)
	}
}

// TestVertexCountTrimsTheStreams keeps the vertices past Count out of the mesh.
func TestVertexCountTrimsTheStreams(t *testing.T) {
	v := &scene.MeshVertices{Count: 3, Positions: make([]float64, 12), Normals: make([]float64, 12), UVs: make([]float64, 8)}
	if got := meshVertices(v); len(got.Positions) != 9 || len(got.Normals) != 9 || len(got.UVs) != 6 {
		t.Errorf("streams = %+v, want three vertices", got)
	}
	v.Indices = []uint32{0, 1, 3}
	if got := meshVertices(v); got != nil {
		t.Errorf("an index past Count gives %+v, want nothing", got)
	}
	v.Indices, v.Count = nil, -1
	if got := meshVertices(v); got == nil {
		t.Error("a negative count hides the mesh")
	}
}
