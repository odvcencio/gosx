package scene

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func TestCycloramaFloorBuildsSmoothShadowReceivingSweep(t *testing.T) {
	mesh := CycloramaFloor(CycloramaOptions{})
	if mesh.ID != cycloramaNodeID {
		t.Fatalf("mesh ID = %q, want %q", mesh.ID, cycloramaNodeID)
	}
	geometry, ok := mesh.Geometry.(BufferGeometry)
	if !ok {
		t.Fatalf("geometry type = %T, want BufferGeometry", mesh.Geometry)
	}
	if len(geometry.Positions) == 0 || len(geometry.Positions)%3 != 0 {
		t.Fatalf("invalid position stream length %d", len(geometry.Positions))
	}
	if len(geometry.Normals) != len(geometry.Positions) || len(geometry.UVs) != len(geometry.Positions)/3*2 {
		t.Fatalf("inconsistent vertex streams: positions=%d normals=%d uvs=%d", len(geometry.Positions), len(geometry.Normals), len(geometry.UVs))
	}
	if len(geometry.Indices) == 0 || len(geometry.Indices)%3 != 0 {
		t.Fatalf("invalid triangle index length %d", len(geometry.Indices))
	}
	for _, index := range geometry.Indices {
		if index < 0 || index >= len(geometry.Positions)/3 {
			t.Fatalf("index %d outside vertex stream", index)
		}
	}
	for _, value := range append(append([]float64(nil), geometry.Positions...), geometry.Normals...) {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			t.Fatalf("non-finite geometry value %v", value)
		}
	}

	material, ok := mesh.Material.(CustomMaterial)
	if !ok {
		t.Fatalf("material type = %T, want CustomMaterial", mesh.Material)
	}
	if material.Color != "#f4f1eb" || material.Roughness != 0.92 {
		t.Errorf("default finish = color %q roughness %v", material.Color, material.Roughness)
	}
	if !mesh.ReceiveShadow || mesh.CastShadow {
		t.Errorf("shadow flags = receive %v cast %v, want receive-only", mesh.ReceiveShadow, mesh.CastShadow)
	}
	if got := material.Uniforms; got["shadowStrength"] != 0.28 || got["fadeStart"] != 0.62 || got["fadeEnd"] != 1.0 {
		t.Errorf("default radial fade/shadow uniforms = %#v", got)
	}
	if len(geometry.Indices) < 24*32*6 {
		t.Errorf("expected a sufficiently smooth sweep; got %d indices", len(geometry.Indices))
	}
}

func TestCycloramaOptionsConfigureGeometryAndMaterial(t *testing.T) {
	opts := CycloramaOptions{
		Radius: 3, Height: 5, CurveSegments: 8, BackgroundColor: "#d7e2f0",
		ShadowStrength: 0.7, FadeStart: 0.4, FadeEnd: 0.9, Roughness: 0.65,
	}
	mesh := CycloramaFloor(opts)
	geometry := mesh.Geometry.(BufferGeometry)
	material := mesh.Material.(CustomMaterial)
	if material.Color != opts.BackgroundColor || material.Roughness != opts.Roughness {
		t.Errorf("explicit material options lost: %+v", material.StandardMaterial)
	}
	if material.Uniforms["shadowStrength"] != opts.ShadowStrength || material.Uniforms["fadeStart"] != opts.FadeStart || material.Uniforms["fadeEnd"] != opts.FadeEnd {
		t.Errorf("explicit fade/shadow options lost: %#v", material.Uniforms)
	}
	if len(geometry.Indices) < (8+8)*32*6 {
		t.Errorf("curve segments did not contribute to the sweep: %d indices", len(geometry.Indices))
	}
}

func TestCycloramaOptionNormalizationIsSafeAndDeterministic(t *testing.T) {
	got := CycloramaFloor(CycloramaOptions{
		Radius: math.NaN(), Height: math.Inf(1), CurveSegments: 1,
		ShadowStrength: 2, FadeStart: 0.8, FadeEnd: 0.2, Roughness: -1,
	})
	geometry := got.Geometry.(BufferGeometry)
	material := got.Material.(CustomMaterial)
	if material.Color == "" || material.Roughness <= 0 || material.Roughness > 1 {
		t.Errorf("invalid normalized finish: %+v", material.StandardMaterial)
	}
	if len(geometry.Indices) == 0 {
		t.Fatal("invalid options produced an empty geometry")
	}
	for _, value := range geometry.Positions {
		if !cycloramaFinite(value) {
			t.Fatalf("invalid options produced non-finite position %v", value)
		}
	}
	if material.Uniforms["shadowStrength"] != 1.0 || material.Uniforms["fadeStart"] != 0.62 || material.Uniforms["fadeEnd"] != 1.0 {
		t.Errorf("invalid uniforms were not normalized: %#v", material.Uniforms)
	}
}

func TestApplyStudioCycloramaReplacesOnlyReservedNode(t *testing.T) {
	user := Mesh{ID: "hero", Geometry: BoxGeometry{Width: 2, Height: 3, Depth: 4}}
	reserved := Mesh{ID: cycloramaNodeID, Geometry: CubeGeometry{Size: 1}}
	props := Props{Graph: NewGraph(user, reserved, Points{ID: "dust"}), Background: "#13202d"}
	opts := CycloramaOptions{Radius: 3, Height: 4, CurveSegments: 10, BackgroundColor: "#fff"}
	ApplyStudioCyclorama(&props, opts)
	if len(props.Graph.Nodes) != 3 {
		t.Fatalf("node count after replacement = %d, want 3", len(props.Graph.Nodes))
	}
	if !reflect.DeepEqual(props.Graph.Nodes[0], user) || props.Graph.Nodes[1].(Points).ID != "dust" {
		t.Fatalf("unrelated graph nodes changed: %#v", props.Graph.Nodes)
	}
	if props.Background != "#13202d" {
		t.Fatalf("non-graph props changed: background %q", props.Background)
	}
	mesh, ok := props.Graph.Nodes[2].(Mesh)
	if !ok || mesh.ID != cycloramaNodeID {
		t.Fatalf("reserved node = %#v", props.Graph.Nodes[2])
	}
	first, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	ApplyStudioCyclorama(&props, opts)
	second, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatalf("repeated application is not deterministic:\nfirst:  %s\nsecond: %s", first, second)
	}
	cycloramas := 0
	for _, node := range props.Graph.Nodes {
		if candidate, ok := node.(Mesh); ok && candidate.ID == cycloramaNodeID {
			cycloramas++
		}
	}
	if cycloramas != 1 {
		t.Errorf("found %d reserved cyclorama nodes, want exactly one", cycloramas)
	}
}

func TestCycloramaSceneIRRoundTripAndOptInWireCost(t *testing.T) {
	unused := Props{}
	unusedWire, err := json.Marshal(unused.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(unusedWire, []byte(cycloramaNodeID)) {
		t.Fatalf("unused scene contains cyclorama wire data: %s", unusedWire)
	}

	props := Props{Graph: NewGraph(Mesh{ID: "subject", Geometry: SphereGeometry{Radius: 1}})}
	ApplyStudioCyclorama(&props, CycloramaOptions{Radius: 2, Height: 3, CurveSegments: 6})
	wire, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatalf("unmarshal SceneIR: %v", err)
	}
	roundTrip, err := json.Marshal(decoded)
	if err != nil {
		t.Fatalf("marshal decoded SceneIR: %v", err)
	}
	if !bytes.Equal(wire, roundTrip) {
		t.Fatalf("SceneIR round-trip changed cyclorama wire:\nfirst:  %s\nsecond: %s", wire, roundTrip)
	}
	if !bytes.Contains(roundTrip, []byte(cycloramaNodeID)) {
		t.Fatalf("round-tripped SceneIR lost cyclorama node: %s", roundTrip)
	}
}

func TestApplyStudioCycloramaHandlesNilAndPointerReservedNode(t *testing.T) {
	ApplyStudioCyclorama(nil, CycloramaOptions{})
	user := Mesh{ID: "keep"}
	reserved := &Mesh{ID: cycloramaNodeID}
	props := Props{Graph: NewGraph(user, reserved)}
	ApplyStudioCyclorama(&props, CycloramaOptions{})
	if len(props.Graph.Nodes) != 2 || !reflect.DeepEqual(props.Graph.Nodes[0], user) {
		t.Fatalf("pointer reserved node was not replaced cleanly: %#v", props.Graph.Nodes)
	}
	if props.Graph.Nodes[1].(Mesh).ID != cycloramaNodeID {
		t.Fatalf("replacement node = %#v", props.Graph.Nodes[1])
	}
}
