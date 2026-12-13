package scene

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestDeformableBonePinLoweringDeepCopyAndJSONParity(t *testing.T) {
	props := Props{
		Graph: NewGraph(
			Mesh{ID: "hero-cape", Geometry: BoxGeometry{Width: 1, Height: 2, Depth: 0.05}},
		),
		Deformables: []Deformable{
			{
				ID:             "cape-sim",
				TargetObjectID: "hero-cape",
				Kind:           DeformableCloth,
				SkinnedBodyID:  "hero-rig",
				PinnedVertices: []int{0, 1},
				BonePins: []DeformableBonePin{
					// Zero indices must be preserved, not treated as unset.
					{Vertex: 0, Joint: 0, Bind: [3]float64{0, 0, 0}},
					{Vertex: 7, Joint: 3, Bind: [3]float64{0.25, -1.5, 2}},
				},
				Enabled: Bool(true),
			},
		},
	}

	ir := props.SceneIR()
	if len(ir.Deformables) != 1 {
		t.Fatalf("len(ir.Deformables) = %d, want 1", len(ir.Deformables))
	}
	got := ir.Deformables[0]
	wantPins := []DeformableBonePin{
		{Vertex: 0, Joint: 0, Bind: [3]float64{0, 0, 0}},
		{Vertex: 7, Joint: 3, Bind: [3]float64{0.25, -1.5, 2}},
	}
	if !reflect.DeepEqual(got.BonePins, wantPins) {
		t.Fatalf("BonePins = %#v, want %#v", got.BonePins, wantPins)
	}
	// Mixed pins: static pins coexist with bone pins.
	if !reflect.DeepEqual(got.PinnedVertices, []int{0, 1}) {
		t.Fatalf("PinnedVertices = %v, want [0 1]", got.PinnedVertices)
	}

	// Authored -> IR deep copy, including the Bind point.
	props.Deformables[0].BonePins[1].Bind[0] = 99
	props.Deformables[0].BonePins[1].Vertex = 42
	props.Deformables[0].PinnedVertices[0] = 42
	if !reflect.DeepEqual(ir.Deformables[0].BonePins, wantPins) {
		t.Fatalf("IR BonePins aliased authored slice: %#v, want %#v", ir.Deformables[0].BonePins, wantPins)
	}
	if ir.Deformables[0].PinnedVertices[0] != 0 {
		t.Fatalf("IR PinnedVertices aliased authored slice: %v", ir.Deformables[0].PinnedVertices)
	}

	// JSON round-trip via SceneIR.
	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("Marshal SceneIR: %v", err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("Unmarshal SceneIR: %v", err)
	}
	if !reflect.DeepEqual(decoded.Deformables, ir.Deformables) {
		t.Fatalf("round-trip mismatch:\n got: %#v\nwant: %#v", decoded.Deformables, ir.Deformables)
	}

	// Zero indices survive JSON (no omitempty dropping them).
	for _, frag := range []string{`"vertex":0`, `"joint":0`, `"bind":[0,0,0]`} {
		if !strings.Contains(string(raw), frag) {
			t.Fatalf("SceneIR JSON missing %s: %s", frag, raw)
		}
	}

	// LegacyProps JSON parity.
	directJSON, err := json.Marshal(ir.Deformables)
	if err != nil {
		t.Fatalf("Marshal direct deformables: %v", err)
	}
	legacy := ir.legacyProps()
	legacyJSON, err := json.Marshal(legacy["deformables"])
	if err != nil {
		t.Fatalf("Marshal legacy deformables: %v", err)
	}
	var directAny, legacyAny any
	if err := json.Unmarshal(directJSON, &directAny); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(legacyJSON, &legacyAny); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(directAny, legacyAny) {
		t.Fatalf("legacyProps deformables mismatch:\n direct: %s\n legacy: %s", directJSON, legacyJSON)
	}

	// IR -> legacy deep copy, including the Bind point.
	legacyPins, ok := legacy["deformables"].([]map[string]any)[0]["bonePins"].([]DeformableBonePin)
	if !ok {
		t.Fatalf("legacy bonePins type = %T, want []DeformableBonePin", legacy["deformables"].([]map[string]any)[0]["bonePins"])
	}
	legacyPins[1].Bind[1] = 99
	legacyPins[1].Joint = 42
	if !reflect.DeepEqual(ir.Deformables[0].BonePins, wantPins) {
		t.Fatalf("IR BonePins aliased legacy slice: %#v, want %#v", ir.Deformables[0].BonePins, wantPins)
	}
}

func TestDeformableBonePinOmittedWhenUnset(t *testing.T) {
	// No BonePins: field omitted from direct JSON and legacy props, and
	// PinnedVertices behaviour is unchanged.
	props := Props{
		Graph: NewGraph(Mesh{ID: "hero-cape", Geometry: BoxGeometry{Width: 1, Height: 2, Depth: 0.05}}),
		Deformables: []Deformable{
			{
				ID:             "cape-sim",
				TargetObjectID: "hero-cape",
				PinnedVertices: []int{2, 3},
			},
		},
	}
	ir := props.SceneIR()
	if len(ir.Deformables[0].BonePins) != 0 {
		t.Fatalf("BonePins = %#v, want empty", ir.Deformables[0].BonePins)
	}
	if !reflect.DeepEqual(ir.Deformables[0].PinnedVertices, []int{2, 3}) {
		t.Fatalf("PinnedVertices = %v, want [2 3]", ir.Deformables[0].PinnedVertices)
	}

	directJSON, err := json.Marshal(ir.Deformables)
	if err != nil {
		t.Fatalf("Marshal direct deformables: %v", err)
	}
	if strings.Contains(string(directJSON), "bonePins") {
		t.Fatalf("direct JSON must omit bonePins when unset: %s", directJSON)
	}
	legacyEntry := ir.legacyProps()["deformables"].([]map[string]any)[0]
	if _, ok := legacyEntry["bonePins"]; ok {
		t.Fatalf("legacy props must omit bonePins when unset: %#v", legacyEntry)
	}
	if got := legacyEntry["pinnedVertices"]; !reflect.DeepEqual(got, []int{2, 3}) {
		t.Fatalf("legacy pinnedVertices = %#v, want [2 3]", got)
	}
}
