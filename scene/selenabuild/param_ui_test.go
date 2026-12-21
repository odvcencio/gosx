package selenabuild

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSelenaParamUIParseControlsAndPresets(t *testing.T) {
	source := []byte(`material Ember {
    // @group("Surface") @label("Glow")
    param glow : float = 0.4 // @range(0, 1) @step(0.05) @preset("Warm", glow=0.8, tint="#ff6633")
    param tint : color = rgb(0.2, 0.4, 0.6) // @color @preset("Warm", tint="#ff6633")
}
`)
	got, err := ParseParamUI(source)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Controls) != 2 {
		t.Fatalf("controls = %+v", got.Controls)
	}
	glow := got.Controls[0]
	if glow.Material != "Ember" || glow.Name != "glow" || glow.Label != "Glow" || glow.Group != "Surface" || glow.Min != 0 || glow.Max != 1 || glow.Step != .05 || glow.Default != .4 {
		t.Fatalf("glow = %+v", glow)
	}
	if !got.Controls[1].Color || got.Controls[1].Default != "#336699" {
		t.Fatalf("tint = %+v", got.Controls[1])
	}
	if len(got.Presets) != 1 || got.Presets[0].Material != "Ember" || got.Presets[0].Values["glow"] != .8 || got.Presets[0].Values["tint"] != "#ff6633" {
		t.Fatalf("presets = %+v", got.Presets)
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Controls []map[string]any `json:"controls"`
	}
	if err := json.Unmarshal(encoded, &wire); err != nil || wire.Controls[0]["min"] != float64(0) {
		t.Fatalf("zero range minimum missing from JSON: %s (err %v)", encoded, err)
	}
}

func TestSelenaParamUIParseMultipleMaterialsAndInvalidAnnotations(t *testing.T) {
	got, err := ParseParamUI([]byte(`material One {
 param a : float = 1 // @range(-1, 1)
}
material Two {
 param b : float = 2 // @step(0.25) @preset("B", b=2)
}`))
	if err != nil || len(got.Controls) != 2 || len(got.Presets) != 1 || got.Presets[0].Material != "Two" {
		t.Fatalf("schema = %+v, err = %v", got, err)
	}
	if _, err := ParseParamUI([]byte(`material Broken {
 param value : float = 0 // @range(2, 1)
}`)); err == nil {
		t.Fatal("expected invalid range to fail")
	}
}

func TestSelenaParamUIPresetFormattingIsStable(t *testing.T) {
	values := map[string]any{"zeta": true, "tint": "#336699", "roughness": .25}
	selena := FormatPresetAsSelena("My Material", values)
	if !strings.Contains(selena, "material My_MaterialPreset") || strings.Index(selena, "param roughness") > strings.Index(selena, "param tint") || !strings.Contains(selena, "rgb(") {
		t.Fatalf("Selena preset = %q", selena)
	}
	goCode := FormatPresetAsGo("My Material", values)
	if strings.Index(goCode, `"roughness"`) > strings.Index(goCode, `"tint"`) || !strings.Contains(goCode, `"#336699"`) {
		t.Fatalf("Go preset = %q", goCode)
	}
}
