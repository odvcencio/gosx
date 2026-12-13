package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestPatchUniformsCommandBuildsPayload(t *testing.T) {
	cmd, err := PatchUniformsCommand([]UniformPatch{
		{Target: UniformTargetObject, ID: " cube ", Uniforms: map[string]any{"glow": 1.5, "enabled": true, "label": "x", "color": []float64{1, 0, 0}}},
		{Target: UniformTargetModel, ID: "m1", Attachment: "mesh0", Uniforms: map[string]any{"tint": []any{1.0, 2}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Kind != CommandPatchUniforms || int(cmd.Kind) != 19 {
		t.Fatalf("kind=%d want 19", cmd.Kind)
	}
	raw, _ := json.Marshal(cmd.Data)
	for _, want := range []string{`"patches"`, `"target":"object"`, `"id":"cube"`, `"attachment":"mesh0"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("payload %s missing %s", raw, want)
		}
	}
	if _, err := PatchObjectUniformsCommand("a", map[string]any{"x": 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := PatchMaterialUniformsCommand("a", map[string]any{"x": 1}); err != nil {
		t.Fatal(err)
	}
}

func TestPatchUniformsCommandRejects(t *testing.T) {
	cases := []UniformPatch{
		{Target: "bogus", ID: "a", Uniforms: map[string]any{"x": 1}},
		{Target: UniformTargetObject, ID: " ", Uniforms: map[string]any{"x": 1}},
		{Target: UniformTargetObject, ID: "a", Attachment: "m", Uniforms: map[string]any{"x": 1}},
		{Target: UniformTargetModel, ID: "a", Uniforms: map[string]any{"x": 1}},
		{Target: UniformTargetObject, ID: "a"},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{" ": 1}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": nil}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": math.NaN()}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": math.Inf(1)}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": func() {}}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": map[string]any{"y": 1}}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": []float64{math.Inf(-1)}}},
		{Target: UniformTargetObject, ID: "a", Uniforms: map[string]any{"x": make(chan int)}},
	}
	for i, p := range cases {
		if _, err := PatchUniformsCommand([]UniformPatch{p}); err == nil {
			t.Errorf("case %d: no error", i)
		}
	}
	if _, err := PatchUniformsCommand(nil); err == nil {
		t.Error("empty patches: no error")
	}
}
