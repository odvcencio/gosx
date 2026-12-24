package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func marshalDoubleSided(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestDoubleSidedMeshStandardMaterial(t *testing.T) {
	m := Mesh{ID: "m", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: StandardMaterial{Color: "#fff", DoubleSided: Bool(true)}}
	if got := marshalDoubleSided(t, m.SpreadProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("standard mesh SpreadProps missing doubleSided: %s", got)
	}
	// SceneIR / legacy wire path.
	props := Props{Graph: NewGraph(m)}
	if got := marshalDoubleSided(t, props.SceneIR()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("standard mesh SceneIR missing doubleSided: %s", got)
	}
	if got := marshalDoubleSided(t, props.LegacyProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("standard mesh LegacyProps missing doubleSided: %s", got)
	}
}

// The presets draw their front only, as every surface does, unless asked.
func TestDoubleSidedPresetMaterials(t *testing.T) {
	for _, asked := range []*bool{nil, Bool(true), Bool(false)} {
		style := MaterialStyle{Color: "#fff", DoubleSided: asked}
		for _, material := range []Material{FlatMaterial(style), GhostMaterial(style), GlassMaterial(style), GlowMaterial(style), MatteMaterial(style)} {
			mesh := Mesh{ID: "m", Geometry: SphereGeometry{Radius: 1}, Material: material}
			batch := InstancedMesh{ID: "im", Count: 1, Geometry: SphereGeometry{Radius: 1}, Material: material, Positions: []Vector3{{}}}
			for name, wire := range map[string]any{
				"mesh props": mesh.SpreadProps(), "mesh": Props{Graph: NewGraph(mesh)}.SceneIR(), "mesh legacy": Props{Graph: NewGraph(mesh)}.LegacyProps(),
				"batch props": batch.SpreadProps(), "batch": Props{Graph: NewGraph(batch)}.SceneIR(), "batch legacy": Props{Graph: NewGraph(batch)}.LegacyProps(),
			} {
				want := asked != nil && *asked
				if got := strings.Contains(marshalDoubleSided(t, wire), `"doubleSided":true`); got != want {
					t.Errorf("%T, %s: asked for %v, sent %v", material, name, want, got)
				}
			}
		}
	}
}

func TestDoubleSidedMeshCustomMaterial(t *testing.T) {
	m := Mesh{ID: "m", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: CustomMaterial{StandardMaterial: StandardMaterial{Color: "#fff", DoubleSided: Bool(true)}}}
	if got := marshalDoubleSided(t, m.SpreadProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("custom mesh SpreadProps missing doubleSided: %s", got)
	}
	props := Props{Graph: NewGraph(m)}
	if got := marshalDoubleSided(t, props.LegacyProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("custom mesh LegacyProps missing doubleSided: %s", got)
	}
}

func TestDoubleSidedSharedMaterials(t *testing.T) {
	ir := IR{Materials: []IRMaterial{{Kind: "standard", Color: "#fff", DoubleSided: Bool(true)}}}
	if got := marshalDoubleSided(t, ir); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("shared IRMaterial json missing doubleSided: %s", got)
	}
	if got := marshalDoubleSided(t, SetMaterialsCommand([]IRMaterial{{Kind: "standard", Color: "#fff", DoubleSided: Bool(true)}})); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("shared IRMaterial SetMaterialsCommand missing doubleSided: %s", got)
	}
}

func TestDoubleSidedInstancedMesh(t *testing.T) {
	im := InstancedMesh{ID: "im", Count: 1, Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: StandardMaterial{Color: "#fff", DoubleSided: Bool(true)}, Positions: []Vector3{Vec3(0, 0, 0)}}
	if got := marshalDoubleSided(t, im.SpreadProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("instanced SpreadProps missing doubleSided: %s", got)
	}
	props := Props{Graph: NewGraph(im)}
	if got := marshalDoubleSided(t, props.LegacyProps()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("instanced LegacyProps missing doubleSided: %s", got)
	}
	if got := marshalDoubleSided(t, props.SceneIR()); !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("instanced SceneIR missing doubleSided: %s", got)
	}
}

func TestDoubleSidedLowerScene3D(t *testing.T) {
	ir := LowerScene3D(Scene3DProps{
		Materials: []IRMaterial{{Kind: "standard", DoubleSided: Bool(true)}},
		Nodes: []IRNode{
			LowerMesh(MeshElementProps{ID: "m", Kind: "box", DoubleSided: Bool(true)}),
			LowerInstancedMesh(InstancedMeshElementProps{ID: "im", Kind: "box", DoubleSided: Bool(true)}),
		},
	})
	got := marshalDoubleSided(t, ir)
	if !strings.Contains(got, `"doubleSided":true`) {
		t.Fatalf("LowerScene3D missing doubleSided: %s", got)
	}
	// Nil omitted on all wire forms.
	for name, v := range map[string]any{
		"IRMaterial":      IRMaterial{Kind: "standard"},
		"ObjectIR":        ObjectIR{ID: "o", Kind: "box"},
		"InstancedIR":     InstancedMeshIR{ID: "i", Kind: "box"},
		"MeshSpread":      Mesh{ID: "m", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: StandardMaterial{Color: "#fff"}}.SpreadProps(),
		"SetMaterialsNil": SetMaterialsCommand([]IRMaterial{{Kind: "standard"}}),
		"LowerNil":        LowerScene3D(Scene3DProps{Materials: []IRMaterial{{Kind: "standard"}}, Nodes: []IRNode{LowerMesh(MeshElementProps{ID: "m"})}}),
	} {
		if s := marshalDoubleSided(t, v); strings.Contains(s, "doubleSided") {
			t.Fatalf("%s nil DoubleSided should be omitted: %s", name, s)
		}
	}
}
