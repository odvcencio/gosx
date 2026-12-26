//go:build !js || !wasm

package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

func effectList(kinds ...string) []engine.RenderPostEffect {
	effects := make([]engine.RenderPostEffect, len(kinds))
	for i, kind := range kinds {
		effects[i] = engine.RenderPostEffect{Kind: kind}
		if kind == "customPost" {
			effects[i].FragmentWGSL = customPostTestWGSL
		}
	}
	return effects
}

// TestToneCurveStandsWhereTheBrowserPutsIt lists the cases of the browser's rule.
func TestToneCurveStandsWhereTheBrowserPutsIt(t *testing.T) {
	for name, tc := range map[string]struct {
		effects    []string
		background string
		mode       string
		empty      bool
		want       tonePlan
	}{
		"no effect":                  {want: tonePlan{}},
		"screen effects":             {effects: []string{"vignette", "colorGrade"}, want: tonePlan{}},
		"only TAA":                   {effects: []string{"taa"}, want: tonePlan{}},
		"an effect that is skipped":  {effects: []string{"unknown"}, want: tonePlan{}},
		"contact shadows":            {effects: []string{"contactShadows", "vignette"}, want: tonePlan{light: true, authored: true, at: 1, early: true}},
		"bloom":                      {effects: []string{"bloom"}, want: tonePlan{light: true, authored: true, at: 1}},
		"bloom, then the screen":     {effects: []string{"bloom", "vignette", "fxaa"}, want: tonePlan{light: true, authored: true, at: 1, early: true}},
		"vignette before bloom":      {effects: []string{"vignette", "bloom"}, want: tonePlan{light: true, authored: true, at: 2}},
		"bloom near white":           {effects: []string{"bloom"}, background: "#f0f0f0", want: tonePlan{}},
		"decals near white":          {effects: []string{"decals", "vignette"}, background: "#f0f0f0", want: tonePlan{light: true, authored: true, at: 1, early: true}},
		"bloom without a mesh":       {effects: []string{"bloom"}, empty: true, want: tonePlan{}},
		"a listed curve last":        {effects: []string{"bloom", "toneMapping"}, want: tonePlan{light: true, at: 1}},
		"a listed curve first":       {effects: []string{"toneMapping", "ssr", "bloom"}, want: tonePlan{light: true, early: true, bloomBehind: true}},
		"a curve before TAA":         {effects: []string{"toneMapping", "taa", "vignette"}, want: tonePlan{light: true, at: 2, early: true}},
		"a curve, TAA, nothing else": {effects: []string{"toneMapping", "taa"}, want: tonePlan{light: true, at: 2}},
		"an effect between them":     {effects: []string{"toneMapping", "ssao", "taa"}, want: tonePlan{light: true, early: true}},
		"a shader of the scene":      {effects: []string{"customPost", "vignette"}, want: tonePlan{light: true, at: 2}},
		"a curve no material holds":  {effects: []string{"vignette"}, mode: "agx", want: tonePlan{light: true, whole: true, early: true}},
	} {
		b := engine.RenderBundle{Background: tc.background, PostEffects: effectList(tc.effects...), Environment: engine.RenderEnvironment{ToneMapping: tc.mode}}
		for i := range b.PostEffects {
			if b.PostEffects[i].Kind == "decals" {
				b.PostEffects[i].Records = make([]float32, decalRecordStride)
			}
		}
		if !tc.empty {
			b.InstancedMeshes = []engine.RenderInstancedMesh{lookBox("a", 0, 1, 0)}
		}
		if got := planTone(&b, false); got != tc.want {
			t.Errorf("%s: %+v, want %+v", name, got, tc.want)
		}
	}
	if got := planTone(&engine.RenderBundle{}, true); got != (tonePlan{light: true}) {
		t.Errorf("a pass that needs light: %+v", got)
	}
}

// TestBackgroundStaysAsAuthored covers every curve that has an inverse, with a glow
// that adds nothing. A listed curve takes the background along, as in the browser.
func TestBackgroundStaysAsAuthored(t *testing.T) {
	bloom := engine.RenderPostEffect{Kind: "bloom", Threshold: 1000, Intensity: 1}
	for _, mode := range []string{"", "none", "aces", "reinhard", "filmic"} {
		for _, srgb := range []bool{false, true} {
			b := engine.RenderBundle{Background: "#6080c0", Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50},
				Environment: engine.RenderEnvironment{ToneMapping: mode, Exposure: 1.4}, InstancedMeshes: []engine.RenderInstancedMesh{lookBox("a", 0, 0.1, 0)},
				PostEffects: []engine.RenderPostEffect{bloom, {Kind: "vignette", Intensity: 0.001}}}
			picture := newTemporalRig(t, 16, Config{SRGBColors: srgb}).frame(b)
			c := picture.RGBAAt(2, 2)
			if !near([3]uint8{c.R, c.G, c.B}, [3]uint8{0x60, 0x80, 0xc0}, 1) {
				t.Errorf("mode %q, sRGB %t: the background shows as %v, want #6080c0", mode, srgb, c)
			}
		}
	}
}

func TestLightOfScreenColorUndoesTheCurve(t *testing.T) {
	aces := func(x float64) float64 { return x * (2.51*x + 0.03) / (x*(2.43*x+0.59) + 0.14) }
	for _, value := range []float64{0, 0.001, 0.2, 0.5, 0.9, 1} {
		light := lightOfScreenColor(value, toneMapConfig{mode: "aces", exposure: 2})
		if got := aces(light * 2); math.Abs(got-value) > 1e-9 {
			t.Errorf("the light of %v shows as %v", value, got)
		}
	}
	if light := lightOfScreenColor(1, toneMapConfig{mode: "reinhard", exposure: 1}); light > 65504 || math.IsNaN(light) {
		t.Errorf("reinhard has no light for white, and gives %v", light)
	}
}

// TestEffectsBehindTheCurveWorkOnTheScreen grades a flat picture. Behind the curve
// a contrast of 2 moves the color of the screen away from the middle.
func TestEffectsBehindTheCurveWorkOnTheScreen(t *testing.T) {
	grade := engine.RenderPostEffect{Kind: "colorGrade", Params: map[string]float64{"contrast": 2}}
	curve := engine.RenderPostEffect{Kind: "toneMapping", Mode: "reinhard"}
	show := func(effects ...engine.RenderPostEffect) uint8 {
		return newTemporalRig(t, 8, Config{}).frame(engine.RenderBundle{Background: "#999999", PostEffects: effects}).RGBAAt(4, 4).G
	}
	// Reinhard shows 0.6 as 0.375. A contrast of 2 then gives 0.25, and before the
	// curve it gives 0.7, which shows as 0.412.
	if got := show(curve, grade); got != 64 {
		t.Errorf("behind the curve the grade shows %d, want 64", got)
	}
	if got := show(grade, curve); got != 105 {
		t.Errorf("in front of the curve the grade shows %d, want 105", got)
	}
}

func TestToneCurvePassFollowsTheEffects(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(size int, kinds ...string) (passes []string) {
		t.Helper()
		b := reflectionScene(0.1, effectList(kinds...)...)
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
		for _, pass := range d.encoders[len(d.encoders)-1].passes {
			switch pass.desc.Label {
			case "bundle.bloom.bright", "bundle.postfx.toneCurve", "bundle.postfx.vignette", "bundle.present.compose":
				passes = append(passes, pass.desc.Label[len("bundle."):])
			}
		}
		return passes
	}
	check := func(got []string, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("passes %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("passes %v, want %v", got, want)
			}
		}
	}
	check(frame(32, "bloom", "toneMapping"), "bloom.bright", "present.compose")
	if r.tonePipeline != nil {
		t.Error("the present pass applies the curve, and still another pass is built")
	}
	chain := []string{"bloom", "toneMapping", "vignette"}
	want := []string{"bloom.bright", "postfx.toneCurve", "postfx.vignette", "present.compose"}
	check(frame(32, chain...), want...)
	groups, writes := len(d.bindGroups), len(d.queue.writes)
	check(frame(32, chain...), want...)
	if len(d.bindGroups) != groups {
		t.Errorf("a frame at rest makes %d bind groups", len(d.bindGroups)-groups)
	}
	for _, write := range d.queue.writes[writes:] {
		if write.buffer == r.toneUniform || write.buffer == r.bloom.presentUniform {
			t.Error("a frame at rest writes the numbers of the curve again")
		}
	}
	check(frame(48, chain...), want...)
	check(frame(48, "toneMapping", "vignette", "bloom"), "postfx.toneCurve", "postfx.vignette", "bloom.bright", "present.compose")
	check(frame(48), "present.compose")
	if r.toneLayer != (toneLayer{}) {
		t.Errorf("the pass leaves %+v behind", r.toneLayer)
	}
}
