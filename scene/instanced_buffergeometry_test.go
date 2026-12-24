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

// Settings of a batch or a shape that have to arrive in the lowered record.
func TestInstancedAndShapeSettingsArrive(t *testing.T) {
	one := []Vector3{{}, {X: 1}}
	lines := LinesGeometry{Points: one, Segments: [][2]int{{0, 1}}}
	shader := CustomMaterial{
		ShaderBackend: "selena", ShaderLayout: map[string]any{"kind": "mesh"}, ShaderSource: "src",
		VertexGLSL: "vg", FragmentGLSL: "fg", VertexWGSL: "vw", FragmentWGSL: "fw",
		SpecularFragmentGLSL: "sg", SpecularFragmentWGSL: "sw", Uniforms: map[string]any{"gain": 2.0},
		ShaderSourceFiles: map[string]string{"a": "b"},
	}
	record := func(im InstancedMesh) func() map[string]any {
		return func() map[string]any { return im.SpreadProps() }
	}
	cylinder := func(g CylinderGeometry) func() map[string]any {
		return func() map[string]any { return Mesh{Geometry: g}.SpreadProps() }
	}
	cases := []struct {
		name string
		got  func() map[string]any
		want map[string]any // nil value means the key is absent
	}{
		{"a zero top radius makes a cone", cylinder(CylinderGeometry{RadiusBottom: 1}), map[string]any{"radiusTop": Zero, "radiusBottom": 1.0}},
		{"a zero bottom radius", cylinder(CylinderGeometry{RadiusTop: 1}), map[string]any{"radiusTop": 1.0, "radiusBottom": Zero}},
		{"no radius keeps the defaults", cylinder(CylinderGeometry{Height: 2}), map[string]any{"radiusTop": nil, "radiusBottom": nil}},
		{"an instanced cone", record(InstancedMesh{Count: 1, Geometry: CylinderGeometry{RadiusBottom: 1}}), map[string]any{"radiusTop": Zero}},
		{"instanced lines", record(InstancedMesh{Count: 1, Geometry: LinesGeometry{Points: one, Segments: [][2]int{{0, 1}}, Width: 3}}),
			map[string]any{"kind": "lines", "lineWidth": 3.0, "points": one, "lineSegments": [][2]int{{0, 1}}}},
		{"instanced line material", record(InstancedMesh{Count: 1, Geometry: lines, Material: LineDashedMaterial{Width: 2, DashSize: 6, GapSize: 4}}),
			map[string]any{"lineDash": true, "lineWidth": 2.0, "dashSize": 6.0, "gapSize": 4.0}},
		{"a zero count takes the positions", record(InstancedMesh{Geometry: BoxGeometry{}, Positions: one}), map[string]any{"count": 2}},
		{"a zero point count takes the positions", func() map[string]any {
			points := Props{Graph: NewGraph(Points{Positions: one})}.SceneIR().Points
			return map[string]any{"count": points[0].Count}
		}, map[string]any{"count": 2}},
		{"an instanced shader survives SpreadProps", record(InstancedMesh{Count: 1, Geometry: BoxGeometry{}, Material: shader}), map[string]any{
			"customVertex": "vg", "customFragment": "fg", "customVertexWGSL": "vw", "customFragmentWGSL": "fw",
			"specularFragmentGLSL": "sg", "specularFragmentWGSL": "sw", "shaderBackend": "selena", "shaderSource": "src",
			"shaderLayout": map[string]any{"kind": "mesh"}, "customUniforms": map[string]any{"gain": 2.0},
			"shaderSourceFiles": map[string]string{"a": "b"},
		}},
		{"an instanced shader survives compression", func() map[string]any {
			return CompressInstancedTransforms(InstancedMesh{Count: 4, Geometry: BoxGeometry{}, Material: shader, Positions: []Vector3{{}, {X: 1}, {Y: 1}, {Z: 1}}}, 12)
		}, map[string]any{"customVertexWGSL": "vw", "shaderBackend": "selena"}},
		{"mesh extras survive SpreadProps", func() map[string]any {
			return ObjectIR{ID: "a", Kind: "box", VerticesURL: "/v", Interactive: true, Label: "crate", InteractiveOrder: 2,
				RimColor: &[3]float64{1, 1, 1}, RimPower: 3, RimStrength: 1}.legacyProps()
		}, map[string]any{"verticesURL": "/v", "interactive": true, "label": "crate", "interactiveOrder": 2, "rimColor": []float64{1, 1, 1}, "rimPower": 3.0, "rimStrength": 1.0}},
		{"instanced vertices URL", func() map[string]any { return InstancedMeshIR{VerticesURL: "/v"}.legacyProps() }, map[string]any{"verticesURL": "/v"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.got()
			for key, want := range tc.want {
				if have, ok := got[key]; want == nil && ok {
					t.Errorf("%s = %#v, want no key", key, have)
				} else if want != nil && !reflect.DeepEqual(have, want) {
					t.Errorf("%s = %#v, want %#v", key, have, want)
				}
			}
		})
	}
}
