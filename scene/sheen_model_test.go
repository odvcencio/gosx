package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSheenModelReachesTheWireAndEveryLoweredForm(t *testing.T) {
	material := StandardMaterial{Color: "#7a1f2b", Roughness: 0.8, Sheen: 0.6, SheenModel: SheenModelCharlie}
	ir := NewGraph(
		Mesh{ID: "cloth", Geometry: SphereGeometry{}, Material: material},
		Model{ID: "figure", Src: "/figure.glb", Material: material},
	).SceneIR()
	for _, object := range []ObjectIR{ir.Objects[0], ir.Models[0].ObjectIR} {
		if object.SheenModel != SheenModelCharlie {
			t.Fatalf("the sheen model was lost on lowering: %+v", object)
		}
		if got := materialFromObjectIR(object).SheenModel; got != SheenModelCharlie {
			t.Fatalf("the canonical material lost the sheen model: %q", got)
		}
	}
	wire, err := ir.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wire), `"sheenModel":"charlie"`) {
		t.Fatalf("the wire does not carry the sheen model: %s", wire)
	}
	var decoded SceneIR
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Objects[0].SheenModel != SheenModelCharlie {
		t.Fatal("the sheen model did not survive a decode")
	}
}

func TestSheenModelAbsentLeavesTheWireUnchanged(t *testing.T) {
	ir := NewGraph(Mesh{ID: "cloth", Geometry: SphereGeometry{}, Material: StandardMaterial{Sheen: 0.6}}).SceneIR()
	wire, err := ir.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(wire), "sheenModel") {
		t.Fatalf("a material that sets no model must not write the key: %s", wire)
	}
}

func TestSheenModelUnknownValueFailsByName(t *testing.T) {
	for _, bad := range []string{"velvet", "Charlie ", "CHARLIE"} {
		ir := IR{Version: IRVersion, Materials: []IRMaterial{{Kind: "standard", Sheen: 0.5, SheenModel: bad}}}
		err := ir.Validate()
		if err == nil || !strings.Contains(err.Error(), "materials[0].sheenModel") || !strings.Contains(err.Error(), bad) {
			t.Fatalf("sheen model %q: want an error naming the field and the value, got %v", bad, err)
		}
	}
	ok := IR{Version: IRVersion, Materials: []IRMaterial{{SheenModel: ""}, {SheenModel: SheenModelCharlie}}}
	if err := ok.Validate(); err != nil {
		t.Fatalf("the empty model and %q are valid: %v", SheenModelCharlie, err)
	}
	variant := IR{Version: IRVersion, Materials: []IRMaterial{{Variants: map[string]IRMaterialVariant{"full": {SheenModel: "velvet"}}}}}
	if err := variant.Validate(); err == nil || !strings.Contains(err.Error(), `variants["full"].sheenModel`) {
		t.Fatalf("a variant's sheen model is checked too: %v", err)
	}
}

func TestSheenModelReplacementCarriesItExplicitly(t *testing.T) {
	// A replacement command that clears the model must say so; an omitted
	// key would leave the old model on the mesh.
	raw, err := json.Marshal(instancedMeshReplacements([]InstancedMeshIR{{ID: "crowd"}})[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"sheenModel":""`) {
		t.Fatalf("replacement leaves the sheen model implicit: %s", raw)
	}
}
