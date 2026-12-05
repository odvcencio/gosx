package scene

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestInstancedMeshBufferGeometryLowersAndMarshals(t *testing.T) {
	props := Props{Graph: NewGraph(InstancedMesh{
		ID:    "footballs",
		Count: 2,
		Geometry: BufferGeometry{
			Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0},
			Normals:   []float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1},
			UVs:       []float64{0, 0, 1, 0, 0, 1, 1, 1},
			Indices:   []int{0, 1, 2, 0, 2, 3},
			Immutable: true,
			Revision:  3,
		},
		Material: StandardMaterial{Color: "#8b4513"},
		Positions: []Vector3{
			{X: 0, Y: 1, Z: 0},
			{X: 5, Y: 2, Z: -3},
		},
		Colors: []string{"#8b4513", "#ffffff"},
	})}
	ir := props.SceneIR()
	if len(ir.InstancedMeshes) != 1 {
		t.Fatalf("expected 1 instanced mesh, got %d", len(ir.InstancedMeshes))
	}
	im := ir.InstancedMeshes[0]
	if im.Kind != "gltf-mesh" {
		t.Fatalf("expected kind gltf-mesh, got %q", im.Kind)
	}
	if im.Vertices == nil {
		t.Fatalf("expected inline Vertices on InstancedMeshIR, got nil")
	}
	if im.Vertices.Count != 4 || len(im.Vertices.Positions) != 12 {
		t.Fatalf("unexpected vertex count/positions: %d / %d", im.Vertices.Count, len(im.Vertices.Positions))
	}
	if !slices.Equal(im.Vertices.Indices, []uint32{0, 1, 2, 0, 2, 3}) {
		t.Fatalf("unexpected indices: %v", im.Vertices.Indices)
	}
	if !im.Vertices.Immutable || im.Vertices.Revision == nil || *im.Vertices.Revision != 3 {
		t.Fatalf("expected immutable revision 3 preserved, got %+v", im.Vertices)
	}

	directBytes, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("direct marshal failed: %v", err)
	}
	if !strings.Contains(string(directBytes), `"vertices"`) || !strings.Contains(string(directBytes), `"indices":[0,1,2,0,2,3]`) {
		t.Fatalf("serialized SceneIR missing instanced vertices/indices: %s", directBytes)
	}
	legacyBytes, err := json.Marshal(ir.legacyProps())
	if err != nil {
		t.Fatalf("legacy marshal failed: %v", err)
	}
	var direct, legacy any
	if err := json.Unmarshal(directBytes, &direct); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(legacyBytes, &legacy); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(direct, legacy) {
		t.Fatalf("direct vs legacy mismatch:\ndirect: %s\nlegacy: %s", directBytes, legacyBytes)
	}

	var roundTrip SceneIR
	if err := json.Unmarshal(directBytes, &roundTrip); err != nil {
		t.Fatalf("unmarshal SceneIR: %v", err)
	}
	if len(roundTrip.InstancedMeshes) != 1 || roundTrip.InstancedMeshes[0].Vertices == nil ||
		!slices.Equal(roundTrip.InstancedMeshes[0].Vertices.Indices, []uint32{0, 1, 2, 0, 2, 3}) {
		t.Fatalf("round-trip lost instanced vertices: %+v", roundTrip.InstancedMeshes)
	}
}
