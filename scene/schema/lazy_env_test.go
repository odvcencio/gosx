package schema

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEnvironmentSchemaAllowsAll14LazyKeys(t *testing.T) {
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
			t.Errorf("environment schema missing Lazy property %q", k)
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
		t.Fatalf("expected valid document with all 14 Lazy keys, got: %+v", report.Diagnostics)
	}
}

// An area light that the browser cannot draw as asked is reported.
func TestEnvironmentAreaLightWarnings(t *testing.T) {
	for _, tc := range []struct{ name, lights, code string }{
		{"a known shape", `[{"shape": "tube"}]`, ""},
		{"an unknown shape", `[{"id": "panel", "shape": "hexagon"}]`, "scene.area_light.unknown_shape"},
		{"more lights than are drawn", "[" + strings.Repeat("{},", 32) + "{}]", "scene.area_light.limit"},
	} {
		report := ValidateJSON([]byte(`{"schema": "gosx.scene3d.ir.v1", "environment": {"areaLights": `+tc.lights+`}}`), Options{})
		var got []string
		for _, d := range report.Diagnostics {
			if strings.HasPrefix(d.Code, "scene.area_light.") {
				got = append(got, d.Code)
			}
		}
		if strings.Join(got, ",") != tc.code || !report.Valid {
			t.Errorf("%s: diagnostics %v, valid %v; want %q and a valid document", tc.name, got, report.Valid, tc.code)
		}
	}
}
