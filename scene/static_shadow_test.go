package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

// StaticShadow moves a mesh's shadow into the static shadow layer. The field is opt-in, so a scene that never sets it
// must serialize exactly as before, and flipping it must reach the client as a change.

func TestMeshStaticShadowLowersToObjectAndCanonicalRecords(t *testing.T) {
	for _, set := range []bool{false, true} {
		props := Props{Graph: NewGraph(Mesh{ID: "bowl", Geometry: BoxGeometry{Width: 4, Height: 4, Depth: 4}, CastShadow: true, StaticShadow: set})}
		objects := props.SceneIR().Objects
		if len(objects) != 1 {
			t.Fatalf("lowered %d objects, want 1", len(objects))
		}
		if objects[0].StaticShadow != set {
			t.Fatalf("set=%v: ObjectIR.StaticShadow = %v", set, objects[0].StaticShadow)
		}
		for label, value := range map[string]any{"SceneIR object": objects[0], "legacy props": props.LegacyProps()["scene"], "canonical IR": props.CanonicalIR()} {
			encoded, err := json.Marshal(value)
			if err != nil {
				t.Fatal(err)
			}
			if has := strings.Contains(string(encoded), `"staticShadow":true`); has != set {
				t.Fatalf("set=%v: %s has staticShadow=%v: %s", set, label, has, encoded)
			}
		}
		for _, node := range props.CanonicalIR().Nodes {
			if node.ID == "bowl" && node.Mesh.StaticShadow != set {
				t.Fatalf("set=%v: canonical mesh StaticShadow = %v", set, node.Mesh.StaticShadow)
			}
		}
	}
}

func TestStaticShadowChangeIsNotProvenEqual(t *testing.T) {
	object := func(static bool) SceneIR {
		return SceneIR{Objects: []ObjectIR{{ID: "bowl", Kind: "box", Width: 4, Height: 4, Depth: 4, CastShadow: true, StaticShadow: static}}}
	}
	if d := DiffScene(object(false), object(false), DiffOptions{}); len(d.Commands) != 0 {
		t.Fatalf("identical scenes produced %d commands", len(d.Commands))
	}
	if d := DiffScene(object(false), object(true), DiffOptions{}); len(d.Commands) == 0 {
		t.Fatal("turning StaticShadow on produced no command, so the client would keep the cascade shadow")
	}
}
