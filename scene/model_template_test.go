package scene

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func templatedModels(n int) []ModelIR {
	layout := map[string]any{"uniforms": []any{map[string]any{"name": "tint", "type": "vec4", "offset": float64(0)}}, "pad": strings.Repeat("x", 600)}
	var out []ModelIR
	for i := 0; i < n; i++ {
		m := ModelIR{Src: "./a.glb"}
		m.ID = string(rune('a' + i))
		m.ShaderLayout = layout
		m.CustomUniforms = map[string]any{"tint": []any{1.0, 0.5, 0.25, 1.0}}
		m.Attachments = []AttachmentIR{{Name: "helmet", Src: "./gear.glb", Joint: "head", Hidden: true}}
		out = append(out, m)
	}
	return out
}

func TestModelTemplatesRoundTripAndShrink(t *testing.T) {
	ir := SceneIR{Models: templatedModels(20)}
	wire, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	if got := bytes.Count(wire, []byte(`"helmet"`)); got != 1 {
		t.Fatalf("attachment written %d times, want once: %s", got, wire)
	}
	if !bytes.Contains(wire, []byte(`"modelTemplates"`)) || !bytes.Contains(wire, []byte(`"template":"mt:`)) {
		t.Fatalf("no template on the wire: %s", wire)
	}
	var back SceneIR
	if err := json.Unmarshal(wire, &back); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(back.Models, ir.Models) || back.ModelTemplates != nil {
		t.Fatalf("round trip changed the models")
	}
	back.Models[0].Attachments[0].Hidden = false
	if !back.Models[1].Attachments[0].Hidden {
		t.Fatal("two models share one attachment slice")
	}
}

func TestModelTemplatesLeaveCallerAndSmallScenesAlone(t *testing.T) {
	models := templatedModels(3)
	ir := SceneIR{Models: models}
	if _, err := json.Marshal(ir); err != nil {
		t.Fatal(err)
	}
	if models[0].Template != "" || models[0].ShaderLayout == nil || len(models[0].Attachments) == 0 {
		t.Fatal("marshal edited the caller's models")
	}
	one, _ := json.Marshal(SceneIR{Models: templatedModels(1)})
	if bytes.Contains(one, []byte("modelTemplates")) {
		t.Fatal("a single model was hoisted")
	}
	small := SceneIR{Models: []ModelIR{{Src: "a", Attachments: []AttachmentIR{{Name: "x", Src: "y", Joint: "z"}}}, {Src: "b", Attachments: []AttachmentIR{{Name: "x", Src: "y", Joint: "z"}}}}}
	raw, _ := json.Marshal(small)
	if bytes.Contains(raw, []byte("modelTemplates")) {
		t.Fatal("a template under the threshold was hoisted")
	}
}
