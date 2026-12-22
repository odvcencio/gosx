package scene

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
)

func init() {
	const (
		gtaoIntensity float32 = 0.85
		gtaoBias      float32 = 0.02
	)
	postEffectRoundTripCases["GTAO"] = postEffectRoundTripCase{
		effect: GTAO{
			Radius:           6.0,
			Intensity:        gtaoIntensity,
			Bias:             gtaoBias,
			Slices:           4,
			Steps:            8,
			Falloff:          2.5,
			IndirectStrength: 0.75,
			BilateralBlur:    1.25,
		},
		wantIR: GTAOIR{
			Radius:           6.0,
			Intensity:        float64(gtaoIntensity),
			Bias:             float64(gtaoBias),
			Slices:           4,
			Steps:            8,
			Falloff:          2.5,
			IndirectStrength: 0.75,
			BilateralBlur:    1.25,
		},
	}
	postEffectRoundTripCases["SSR"] = postEffectRoundTripCase{
		effect: SSR{
			MaxDistance:    32,
			Thickness:      0.5,
			RoughnessLimit: 0.5,
			Intensity:      1.25,
			MaxSteps:       48,
			BinarySteps:    8,
			EdgeFade:       0.25,
		},
		wantIR: SSRIR{
			MaxDistance:    32,
			Thickness:      0.5,
			RoughnessLimit: 0.5,
			Intensity:      1.25,
			MaxSteps:       48,
			BinarySteps:    8,
			EdgeFade:       0.25,
		},
	}
	postEffectRoundTripCases["Sharpen"] = postEffectRoundTripCase{
		effect: Sharpen{Strength: 0.75, Clamp: 0.5},
		wantIR: SharpenIR{Strength: 0.75, Clamp: 0.5},
	}
	postEffectRoundTripCases["WBOIT"] = postEffectRoundTripCase{
		effect: WBOIT{WeightPower: 4.0, DepthScale: 2.0, Opacity: 0.75},
		wantIR: WBOITIR{WeightPower: 4.0, DepthScale: 2.0, Opacity: 0.75},
	}
}

func TestWaveBPostEffectsDefaultsAndClamping(t *testing.T) {
	nan := float32(math.NaN())
	inf := float32(math.Inf(1))

	ir := (PostFX{Effects: []PostEffect{
		GTAO{},
		SSR{},
		Sharpen{},
		WBOIT{},
		SSAO{Radius: 5, Intensity: 0.75, Bias: 0.03125, Slices: 4, Steps: 8, Falloff: 1.5, IndirectStrength: 0.875, BilateralBlur: 1.25},
	}}).sceneIR()
	if len(ir) != 5 {
		t.Fatalf("len(sceneIR) = %d, want 5", len(ir))
	}
	if g := ir[0].(GTAOIR); g.Slices != 3 || g.Steps != 6 || g.Radius != 4 {
		t.Errorf("GTAO defaults mismatch: %#v", g)
	}
	if s := ir[1].(SSRIR); s.MaxDistance != 24 || s.MaxSteps != 32 || s.BinarySteps != 6 {
		t.Errorf("SSR defaults mismatch: %#v", s)
	}
	if sh := ir[2].(SharpenIR); sh.Strength != 0.5 || sh.Clamp != 0.25 {
		t.Errorf("Sharpen defaults mismatch: %#v", sh)
	}
	if w := ir[3].(WBOITIR); w.WeightPower != 3.0 || w.DepthScale != 1.0 || w.Opacity != 1.0 {
		t.Errorf("WBOIT defaults mismatch: %#v", w)
	}
	ssao := ir[4].(SSAOIR)
	if ssao.Slices != 4 || ssao.Steps != 8 || ssao.Falloff != 1.5 || ssao.IndirectStrength != 0.875 || ssao.BilateralBlur != 1.25 {
		t.Errorf("SSAO GTAO extensions mismatch: %#v", ssao)
	}

	// Verify NaN/Inf clamping produces finite valid JSON.
	clamped := (PostFX{Effects: []PostEffect{
		GTAO{Radius: nan, Intensity: inf, Slices: 99, Steps: 99, Falloff: nan},
		SSR{MaxDistance: inf, Thickness: nan, MaxSteps: 999, BinarySteps: 999, EdgeFade: inf},
		Sharpen{Strength: nan, Clamp: inf},
		WBOIT{WeightPower: inf, DepthScale: nan, Opacity: inf},
	}}).sceneIR()
	raw, err := json.Marshal(Props{PostFX: PostFX{Effects: []PostEffect{
		GTAO{Radius: nan, Intensity: inf, Slices: 99, Steps: 99, Falloff: nan},
		SSR{MaxDistance: inf, Thickness: nan, MaxSteps: 999, BinarySteps: 999, EdgeFade: inf},
		Sharpen{Strength: nan, Clamp: inf},
		WBOIT{WeightPower: inf, DepthScale: nan, Opacity: inf},
	}}}.SceneIR())
	if err != nil {
		t.Fatalf("marshal clamped SceneIR: %v", err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal clamped SceneIR: %v", err)
	}
	if !reflect.DeepEqual(decoded.PostEffects, clamped) {
		t.Errorf("round-trip mismatch:\n got %#v\nwant %#v", decoded.PostEffects, clamped)
	}
}

// Zero asks for none where a field's range starts at 0, and a setting the
// scene cannot lower is an error.
func TestPostEffectZeroAndDropped(t *testing.T) {
	ir := PostFX{Effects: []PostEffect{
		GTAO{Intensity: Zero, IndirectStrength: Zero, BilateralBlur: Zero},
		SSR{Intensity: Zero, EdgeFade: Zero},
		WBOIT{Opacity: Zero},
		Vignette{Intensity: Zero},
		ColorGrade{Saturation: Zero, Contrast: Zero},
		Bloom{Threshold: Zero, Strength: Zero},
	}}.sceneIR()
	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var effects []map[string]any
	if err := json.Unmarshal(raw, &effects); err != nil {
		t.Fatal(err)
	}
	for i, keys := range [][]string{
		{"intensity", "indirectStrength", "bilateralBlur"},
		{"intensity", "edgeFade"},
		{"opacity"},
		{"intensity"},
		{"saturation", "contrast"},
		{"threshold", "intensity"},
	} {
		for _, key := range keys {
			if got, ok := effects[i][key].(float64); !ok || got < 0 || got > 1e-9 {
				t.Errorf("%v %s = %v, want the value that asks for 0", effects[i]["kind"], key, effects[i][key])
			}
		}
	}
	bare := Props{PostFX: PostFX{Effects: []PostEffect{CustomPost{Name: "glow"}}}}
	if _, err := bare.CheckedSpreadProps(); err == nil || !strings.Contains(err.Error(), `CustomPost "glow"`) {
		t.Errorf("a CustomPost without a Material: err = %v, want one that names it", err)
	}
}
