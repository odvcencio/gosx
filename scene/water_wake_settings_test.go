package scene

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func TestWaterWakesSettingsReachTheBrowser(t *testing.T) {
	cfg := &WaterWakesConfig{
		Enabled: true,
		WaterWakeConfig: WaterWakeConfig{
			Resolution: 128, WorldSize: 40, WaveSpeed: 4, Damping: 0.5, FoamDecay: 2, BoundaryDamping: 0.1, MaxEmitters: 4,
			Caustics: WaterCaustics{Depth: 3, IORRed: 1.3, IORGreen: 1.33, IORBlue: 1.35, Absorption: [3]float64{0.1, 0.2, 0.3}, Intensity: 2, MaxIntensity: 8},
		},
		Emitters: []WaterWakeEmitter{
			{NodeID: "boat", Strength: 0.5, Width: 2, Foam: 0.25},
			{X: 1, Z: -2, DirectionX: 1, Speed: 3},
		},
	}
	raw, err := json.Marshal(Props{Environment: Environment{WaterWakes: cfg}}.SceneIR().Environment)
	if err != nil {
		t.Fatal(err)
	}
	var env map[string]any
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{}
	if err := json.Unmarshal([]byte(`{"enabled":true,"resolution":128,"worldSize":40,"waveSpeed":4,"damping":0.5,"foamDecay":2,"boundaryDamping":0.1,"maxEmitters":4,
		"caustics":{"depth":3,"iorRed":1.3,"iorGreen":1.33,"iorBlue":1.35,"absorption":[0.1,0.2,0.3],"intensity":2,"maxIntensity":8},
		"emitters":[{"nodeId":"boat","strength":0.5,"width":2,"foam":0.25},{"x":1,"z":-2,"directionX":1,"speed":3}]}`), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(env["waterWakes"], want) {
		t.Fatalf("waterWakes = %v\nwant %v", env["waterWakes"], want)
	}
	parsed := ParseLazyFeatures([]byte(`{"environment":` + string(raw) + `}`))
	if !reflect.DeepEqual(parsed.WaterWakes, cfg) {
		t.Fatalf("parsed = %+v, want %+v", parsed.WaterWakes, cfg)
	}
}

func TestWaterWakesPlainEnabledSendsNoOverrides(t *testing.T) {
	cfg := WaterWakesConfig{Enabled: true}
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != `{"enabled":true}` {
		t.Fatalf("plain config = %s; the browser supplies the defaults", raw)
	}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("zero settings mean defaults: %v", err)
	}
}

func TestWaterWakesValidate(t *testing.T) {
	for name, cfg := range map[string]WaterWakesConfig{
		"bad setting":   {WaterWakeConfig: WaterWakeConfig{Damping: -1}},
		"no direction":  {Emitters: []WaterWakeEmitter{{Speed: 2}}},
		"bad position":  {Emitters: []WaterWakeEmitter{{NodeID: "a", X: math.NaN()}}},
		"negative size": {Emitters: []WaterWakeEmitter{{NodeID: "a", Width: -1}}},
		"too many":      {WaterWakeConfig: WaterWakeConfig{MaxEmitters: 1}, Emitters: []WaterWakeEmitter{{NodeID: "a"}, {NodeID: "b"}}},
	} {
		if cfg.Validate() == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
