package scene

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestDeformableBoneCapsuleLoweringDeepCopyAndJSONParity(t *testing.T) {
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
				// No BonePins and no UsePhysicsColliders: bone capsules
				// must still lower through.
				BoneCapsules: []DeformableBoneCapsule{
					// Zero joint/components must be preserved, not treated
					// as unset; coincident endpoints act as a sphere.
					{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0, 0}, Radius: 0},
					{Joint: 3, A: [3]float64{0.25, -1.5, 2}, B: [3]float64{0, 1, 0}, Radius: 0.5},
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
	wantCapsules := []DeformableBoneCapsule{
		{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0, 0}, Radius: 0},
		{Joint: 3, A: [3]float64{0.25, -1.5, 2}, B: [3]float64{0, 1, 0}, Radius: 0.5},
	}
	// Order is preserved.
	if !reflect.DeepEqual(got.BoneCapsules, wantCapsules) {
		t.Fatalf("BoneCapsules = %#v, want %#v", got.BoneCapsules, wantCapsules)
	}

	// Authored -> IR deep copy, including endpoints.
	props.Deformables[0].BoneCapsules[1].A[0] = 99
	props.Deformables[0].BoneCapsules[1].B[1] = 99
	props.Deformables[0].BoneCapsules[1].Joint = 42
	props.Deformables[0].BoneCapsules[1].Radius = 42
	if !reflect.DeepEqual(ir.Deformables[0].BoneCapsules, wantCapsules) {
		t.Fatalf("IR BoneCapsules aliased authored slice: %#v, want %#v", ir.Deformables[0].BoneCapsules, wantCapsules)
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

	// Zero values survive JSON (no omitempty dropping them).
	for _, frag := range []string{`"joint":0`, `"a":[0,0,0]`, `"b":[0,0,0]`, `"radius":0`, `"boneCapsules"`} {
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
		t.Fatal(err)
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

	// IR -> legacy deep copy, including endpoints.
	legacyCapsules, ok := legacy["deformables"].([]map[string]any)[0]["boneCapsules"].([]DeformableBoneCapsule)
	if !ok {
		t.Fatalf("legacy boneCapsules type = %T, want []DeformableBoneCapsule", legacy["deformables"].([]map[string]any)[0]["boneCapsules"])
	}
	legacyCapsules[1].A[1] = 99
	legacyCapsules[1].Joint = 42
	legacyCapsules[1].Radius = 42
	if !reflect.DeepEqual(ir.Deformables[0].BoneCapsules, wantCapsules) {
		t.Fatalf("IR BoneCapsules aliased legacy slice: %#v, want %#v", ir.Deformables[0].BoneCapsules, wantCapsules)
	}
}

func TestDeformableBoneCapsuleOmittedWhenUnset(t *testing.T) {
	// No BoneCapsules: field omitted from direct JSON and legacy props,
	// and existing behaviour is unchanged.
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
	if len(ir.Deformables[0].BoneCapsules) != 0 {
		t.Fatalf("BoneCapsules = %#v, want empty", ir.Deformables[0].BoneCapsules)
	}
	if !reflect.DeepEqual(ir.Deformables[0].PinnedVertices, []int{2, 3}) {
		t.Fatalf("PinnedVertices = %v, want [2 3]", ir.Deformables[0].PinnedVertices)
	}

	directJSON, err := json.Marshal(ir.Deformables)
	if err != nil {
		t.Fatalf("Marshal direct deformables: %v", err)
	}
	if strings.Contains(string(directJSON), "boneCapsules") {
		t.Fatalf("direct JSON must omit boneCapsules when unset: %s", directJSON)
	}
	legacyEntry := ir.legacyProps()["deformables"].([]map[string]any)[0]
	if _, ok := legacyEntry["boneCapsules"]; ok {
		t.Fatalf("legacy props must omit boneCapsules when unset: %#v", legacyEntry)
	}
	if got := legacyEntry["pinnedVertices"]; !reflect.DeepEqual(got, []int{2, 3}) {
		t.Fatalf("legacy pinnedVertices = %#v, want [2 3]", got)
	}
}
