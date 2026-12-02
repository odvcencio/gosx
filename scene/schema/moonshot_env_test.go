package schema

import (
	"encoding/json"
	"testing"
)

func TestEnvironmentSchemaAllowsAll14MoonshotKeys(t *testing.T) {
	raw := JSONSchema()
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatalf("unmarshal schema: %v", err)
	}
	defs := root["$defs"].(map[string]any)
	env := defs["environment"].(map[string]any)
	allOf := env["allOf"].([]any)
	props := allOf[1].(map[string]any)["properties"].(map[string]any)

	keys := []string{
		"visBuffer", "vsm", "gi", "pathTracer", "taau", "hairSSS",
		"gpuBVH", "elioVFX", "elioSynth", "floatingOrigin",
		"worldStream", "pipelineIDBCache", "areaLights", "wboit",
	}
	for _, k := range keys {
		if _, ok := props[k]; !ok {
			t.Errorf("environment schema missing Moonshot property %q", k)
		}
	}

	doc := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"visBuffer": {"enabled": true},
			"vsm": {"enabled": true},
			"gi": {"enabled": true},
			"pathTracer": {"enabled": true},
			"taau": {"enabled": true, "renderScale": 0.75},
			"hairSSS": {"enabled": true},
			"gpuBVH": {"enabled": true},
			"elioVFX": {"enabled": true},
			"elioSynth": {"enabled": true},
			"floatingOrigin": {"enabled": true},
			"worldStream": {"enabled": true},
			"pipelineIDBCache": {"enabled": true},
			"areaLights": [{"kind": "rect", "intensity": 2}],
			"wboit": true
		}
	}`)
	report := ValidateJSON(doc, Options{Strict: true})
	if !report.Valid {
		t.Fatalf("expected valid document with all 14 Moonshot keys, got: %+v", report.Diagnostics)
	}
}
