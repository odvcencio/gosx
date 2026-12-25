package scene

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestVisBufferMaterialsTravelAsThoseOfObjectsDo(t *testing.T) {
	half := 0.5
	materials := []Material{
		StandardMaterial{Color: "#c08050", Roughness: 0.8, Metalness: 0.25, Texture: "/color.png", NormalMap: "/normal.png", NormalScale: &half, Emissive: 0.5, EmissiveColor: &[3]float64{1, 0.5, 0}},
		nil,
		&StandardMaterial{ORMMap: "/orm.png"},
		(*StandardMaterial)(nil),
		FlatMaterial{Color: "#203040"},
	}
	named := VisBufferMaterials(materials)
	first, err := json.Marshal(&VisBufferConfig{Enabled: true, DAGURL: "/city.gsd", Materials: &named})
	if err != nil {
		t.Fatal(err)
	}
	var sent struct{ Materials []map[string]any }
	if err := json.Unmarshal(first, &sent); err != nil {
		t.Fatal(err)
	}
	if len(sent.Materials) != len(materials) {
		t.Fatalf("sent %s", first)
	}
	for i, material := range materials {
		if material == nil || material == Material((*StandardMaterial)(nil)) {
			if got := sent.Materials[i]; got == nil || len(got) != 0 {
				t.Errorf("material %d is sent as %v, want an empty object", i, got)
			}
			continue
		}
		raw, err := json.Marshal(NewGraph(Mesh{ID: "box", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: material}).SceneIR())
		if err != nil {
			t.Fatal(err)
		}
		var ir struct{ Objects []map[string]any }
		if err := json.Unmarshal(raw, &ir); err != nil {
			t.Fatal(err)
		}
		for name, value := range sent.Materials[i] {
			if got := ir.Objects[0][name]; !reflect.DeepEqual(got, value) {
				t.Errorf("material %d has %s = %v, and an object with it %v", i, name, value, got)
			}
		}
	}

	var back VisBufferConfig
	if err := json.Unmarshal(first, &back); err != nil {
		t.Fatal(err)
	}
	second, err := json.Marshal(back)
	if err != nil {
		t.Fatal(err)
	}
	if string(second) != string(first) {
		t.Errorf("read back\n%s\nwant\n%s", second, first)
	}
}

// A shader has no effect on the mesh. An error for it would cost the page its
// whole scene.
func TestVisBufferMaterialsGoWithoutTheirShaders(t *testing.T) {
	plain := StandardMaterial{Color: "#c08050", Roughness: 0.8}
	custom := CustomMaterial{StandardMaterial: plain, FragmentWGSL: "fn main() {}", Uniforms: map[string]any{"glow": 1}}
	raw, err := json.Marshal(VisBufferMaterials{plain, custom, &custom, (*CustomMaterial)(nil)})
	if err != nil {
		t.Fatal(err)
	}
	var sent []map[string]any
	if err := json.Unmarshal(raw, &sent); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 4 || sent[0]["color"] != "#c08050" || !reflect.DeepEqual(sent[1], sent[0]) || !reflect.DeepEqual(sent[2], sent[0]) || len(sent[3]) != 0 {
		t.Errorf("sent %s", raw)
	}
}

func TestVisBufferMaterialsChangeLive(t *testing.T) {
	with := func(color string) Props {
		return Props{VisBuffer: &VisBufferConfig{Enabled: true, DAGURL: "/city.gsd", Materials: &VisBufferMaterials{StandardMaterial{Color: color}}}}
	}
	if commands := DiffPropsCommands(with("#c08050"), with("#c08050")); len(commands) != 0 {
		t.Errorf("equal materials gave %+v", commands)
	}
	commands := DiffPropsCommands(with("#c08050"), with("#203040"))
	raw, err := json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	if len(commands) != 1 || commands[0].Kind != CommandSetEnvironment || !strings.Contains(string(raw), "#203040") {
		t.Errorf("a new color gave %s", raw)
	}
}
