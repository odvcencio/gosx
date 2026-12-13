package scene

import (
	"math"
	"strings"
	"testing"
)

func TestSetPostEffectParamsCommandBuildsStablePayload(t *testing.T) {
	command, err := SetPostEffectParamsCommand([]PostEffectPatch{
		{Kind: "dof", Params: map[string]float64{"focusDistance": 11, "aperture": 0.03}},
		{Kind: "toneMapping", Params: map[string]float64{"exposure": 1.25}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if command.Kind != CommandSetPostEffectParams {
		t.Fatalf("command kind = %d, want %d", command.Kind, CommandSetPostEffectParams)
	}
	if command.Kind != 17 {
		t.Fatalf("CommandSetPostEffectParams value = %d, want stable wire value 17", command.Kind)
	}
	payload := commandPayloadMap(t, command)
	effects, ok := payload["effects"].([]any)
	if !ok || len(effects) != 2 {
		t.Fatalf("effects payload = %#v", payload["effects"])
	}
	dof, _ := effects[0].(map[string]any)
	params, _ := dof["params"].(map[string]any)
	if dof["kind"] != "dof" || params["focusDistance"] != float64(11) || params["aperture"] != 0.03 {
		t.Fatalf("dof entry = %#v", effects[0])
	}
}

func TestSetPostEffectParamsCommandRefusesWhatItCannotPatch(t *testing.T) {
	nan, inf := math.NaN(), math.Inf(1)
	cases := []struct {
		name  string
		patch PostEffectPatch
		want  []string // every fragment the error must name
	}{
		{"unknown kind", PostEffectPatch{Kind: "smaa", Params: map[string]float64{"strength": 1}}, []string{`"smaa"`}},
		{"unknown key", PostEffectPatch{Kind: "dof", Params: map[string]float64{"bokeh": 1}}, []string{`"dof"`, `"bokeh"`}},
		{"key that changes shader text", PostEffectPatch{Kind: "toneMapping", Params: map[string]float64{"mode": 1}}, []string{`"toneMapping"`, `"mode"`}},
		{"contrast is shader text", PostEffectPatch{Kind: "toneMapping", Params: map[string]float64{"contrast": 1}}, []string{`"contrast"`}},
		{"negative aperture", PostEffectPatch{Kind: "dof", Params: map[string]float64{"aperture": -0.1}}, []string{`"dof"`, `"aperture"`}},
		{"zero aperture means the default", PostEffectPatch{Kind: "dof", Params: map[string]float64{"aperture": 0}}, []string{`"aperture"`}},
		{"zero focus means the default", PostEffectPatch{Kind: "dof", Params: map[string]float64{"focusDistance": 0}}, []string{`"focusDistance"`}},
		{"negative blur", PostEffectPatch{Kind: "dof", Params: map[string]float64{"maxBlur": -2}}, []string{`"maxBlur"`}},
		{"not a number", PostEffectPatch{Kind: "dof", Params: map[string]float64{"focusDistance": nan}}, []string{`"focusDistance"`}},
		{"infinite exposure", PostEffectPatch{Kind: "toneMapping", Params: map[string]float64{"exposure": inf}}, []string{`"exposure"`}},
		{"no kind", PostEffectPatch{Params: map[string]float64{"exposure": 1}}, []string{"kind"}},
	}
	for _, tc := range cases {
		_, err := SetPostEffectParamsCommand([]PostEffectPatch{tc.patch})
		if err == nil {
			t.Errorf("%s: no error", tc.name)
			continue
		}
		for _, fragment := range tc.want {
			if !strings.Contains(err.Error(), fragment) {
				t.Errorf("%s: error %q does not name %s", tc.name, err, fragment)
			}
		}
	}
}

// One bad patch in a batch refuses the whole batch: nothing half applies.
func TestSetPostEffectParamsCommandIsAllOrNothing(t *testing.T) {
	_, err := SetPostEffectParamsCommand([]PostEffectPatch{
		{Kind: "dof", Params: map[string]float64{"focusDistance": 9}},
		{Kind: "dof", Params: map[string]float64{"aperture": -1}},
	})
	if err == nil {
		t.Fatal("a batch with a bad patch was accepted")
	}
}

// The patchable parameters are data: each is a numeric field the renderers read
// every frame, and none changes shader text or a target's size.
func TestPatchablePostEffectParamsListIsTheDocumentedOne(t *testing.T) {
	got := PatchablePostEffectParams()
	want := map[string][]string{
		"dof":            {"aperture", "focusDistance", "maxBlur"},
		"toneMapping":    {"exposure"},
		"bloom":          {"intensity", "radius", "threshold"},
		"vignette":       {"intensity"},
		"colorGrade":     {"contrast", "exposure", "saturation"},
		"ssao":           {"bias", "intensity", "radius"},
		"sharpen":        {"clamp", "strength"},
		"contactShadows": {"bias", "distance", "intensity", "thickness"},
	}
	if len(got) != len(want) {
		t.Fatalf("patchable kinds = %v, want %v", got, want)
	}
	for kind, keys := range want {
		if strings.Join(got[kind], ",") != strings.Join(keys, ",") {
			t.Errorf("%s: patchable %v, want %v", kind, got[kind], keys)
		}
	}
}

func TestSetPostEffectParamsAllKindsPositiveAndNegative(t *testing.T) {
	valid := []PostEffectPatch{
		{Kind: "dof", Params: map[string]float64{"aperture": 0.1, "focusDistance": 5, "maxBlur": 2}},
		{Kind: "toneMapping", Params: map[string]float64{"exposure": 1.2}},
		{Kind: "bloom", Params: map[string]float64{"threshold": 0, "intensity": 0, "radius": 4}},
		{Kind: "vignette", Params: map[string]float64{"intensity": 0}},
		{Kind: "colorGrade", Params: map[string]float64{"exposure": 1, "contrast": 0, "saturation": 0}},
		{Kind: "ssao", Params: map[string]float64{"radius": 1, "intensity": 0, "bias": 0}},
		{Kind: "sharpen", Params: map[string]float64{"strength": 0, "clamp": 0.5}},
		{Kind: "contactShadows", Params: map[string]float64{"distance": 2, "thickness": 1, "bias": 0, "intensity": 0}},
	}
	for _, p := range valid {
		if _, err := SetPostEffectParamsCommand([]PostEffectPatch{p}); err != nil {
			t.Errorf("%s valid: %v", p.Kind, err)
		}
	}
	invalid := []PostEffectPatch{
		{Kind: "dof", Params: map[string]float64{"aperture": 0}},
		{Kind: "toneMapping", Params: map[string]float64{"exposure": 0}},
		{Kind: "bloom", Params: map[string]float64{"radius": 0}},
		{Kind: "bloom", Params: map[string]float64{"threshold": -1}},
		{Kind: "vignette", Params: map[string]float64{"intensity": -1}},
		{Kind: "colorGrade", Params: map[string]float64{"exposure": 0}},
		{Kind: "colorGrade", Params: map[string]float64{"contrast": -1}},
		{Kind: "ssao", Params: map[string]float64{"radius": -1}},
		{Kind: "ssao", Params: map[string]float64{"bias": -1}},
		{Kind: "sharpen", Params: map[string]float64{"clamp": 0}},
		{Kind: "sharpen", Params: map[string]float64{"strength": -1}},
		{Kind: "contactShadows", Params: map[string]float64{"distance": 0}},
		{Kind: "contactShadows", Params: map[string]float64{"intensity": -2}},
	}
	for _, p := range invalid {
		if _, err := SetPostEffectParamsCommand([]PostEffectPatch{p}); err == nil {
			t.Errorf("%s invalid %v: no error", p.Kind, p.Params)
		}
	}
}

func TestBloomStrengthNormalizesToIntensity(t *testing.T) {
	cmd, err := SetPostEffectParamsCommand([]PostEffectPatch{{Kind: "bloom", Params: map[string]float64{"strength": 0.7}}})
	if err != nil {
		t.Fatal(err)
	}
	payload := commandPayloadMap(t, cmd)
	effects := payload["effects"].([]any)
	params, _ := effects[0].(map[string]any)["params"].(map[string]any)
	if params["intensity"] != float64(0.7) {
		t.Fatalf("params=%#v want intensity 0.7", params)
	}
	if _, has := params["strength"]; has {
		t.Fatalf("params still has strength: %#v", params)
	}
	if _, err := SetPostEffectParamsCommand([]PostEffectPatch{{Kind: "bloom", Params: map[string]float64{"strength": 1, "intensity": 2}}}); err == nil {
		t.Fatal("conflicting strength/intensity accepted")
	}
	if _, err := SetPostEffectParamsCommand([]PostEffectPatch{{Kind: "bloom", Params: map[string]float64{"strength": 1, "intensity": 1}}}); err != nil {
		t.Fatal(err)
	}
}
