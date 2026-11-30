package scene

import "testing"

func TestValidateElioResourceRef(t *testing.T) {
	if g, e, ok, err := ValidateElioResourceRef("https://example.com/a.png"); ok || err != nil || g != "" || e != "" {
		t.Fatalf("non-elio URL should fall through: %q %q %v %v", g, e, ok, err)
	}
	g, e, ok, err := ValidateElioResourceRef(" " + ElioResourceRef("ripple", "heightMap") + " ")
	if err != nil || !ok || g != "ripple" || e != "heightMap" {
		t.Fatalf("unexpected parse result: %q %q %v %v", g, e, ok, err)
	}
	for _, bad := range []string{"gosx:elio:", "gosx:elio:onlygraph", "gosx:elio:g:e:extra", "gosx:elio:a b:c"} {
		if _, _, isElio, err := ValidateElioResourceRef(bad); !isElio || err == nil {
			t.Fatalf("ValidateElioResourceRef(%q) should fail with isElio=true, err!=nil", bad)
		}
	}
}

func TestDecodeElioArtifactAndComputeGraphLowering(t *testing.T) {
	art, err := DecodeElioArtifact([]byte(`{"name":"wave","kernels":{"step":{"entry":"main"}},"graphs":{"webgpu/high":{"version":1}}}`))
	if err != nil {
		t.Fatalf("DecodeElioArtifact: %v", err)
	}
	if art.Version != 1 || art.Name != "wave" {
		t.Fatalf("unexpected artifact header: %+v", art)
	}
	if _, err := DecodeElioArtifact([]byte(`{"version":1,"kernels":{}}`)); err == nil {
		t.Fatal("expected error for empty kernels/graphs")
	}

	tween := 0.5
	props := Props{
		ComputeGraphs: []ComputeGraph{{
			ID:       "sim",
			Artifact: &art,
			Tier:     "high",
			Params:   map[string]any{"gain": 1.25},
			Nodes:    map[string]string{"hull": "ship"},
			Tween:    &tween,
			Enabled:  Bool(true),
		}},
	}
	ir := props.SceneIR()
	if len(ir.ComputeGraphs) != 1 || ir.ComputeGraphs[0].ID != "sim" || ir.ComputeGraphs[0].Module == nil {
		t.Fatalf("unexpected ComputeGraphs IR: %+v", ir.ComputeGraphs)
	}
	wire := ir.legacyProps()
	rawGraphs, ok := wire["computeGraphs"].([]map[string]any)
	if !ok || len(rawGraphs) != 1 || rawGraphs[0]["id"] != "sim" {
		t.Fatalf("unexpected legacyProps computeGraphs: %#v", wire["computeGraphs"])
	}
}

func TestSelenaSurfaceRejectsMalformedElioRef(t *testing.T) {
	src := surfaceRockSource(t)
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": ElioResourceRef("wave", "height"), "roughness": 0.4},
	}); err != nil {
		t.Fatalf("valid gosx:elio: ref rejected: %v", err)
	}
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": "gosx:elio:broken", "roughness": 0.4},
	}); err == nil {
		t.Fatal("malformed gosx:elio: ref should be rejected on surface material")
	}
}
