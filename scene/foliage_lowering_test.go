package scene

import (
	"encoding/json"
	"math"
	"testing"
)

func foliageWireMap(t *testing.T, config *FoliageConfig) map[string]any {
	t.Helper()
	raw, err := json.Marshal(Props{Environment: Environment{Foliage: config}})
	if err != nil {
		t.Fatal(err)
	}
	var props struct {
		Scene struct {
			Environment struct {
				Foliage map[string]any `json:"foliage"`
			} `json:"environment"`
		} `json:"scene"`
	}
	if err := json.Unmarshal(raw, &props); err != nil {
		t.Fatal(err)
	}
	return props.Scene.Environment.Foliage
}

func TestFoliageFieldLowersWithLinearColours(t *testing.T) {
	field := NewFoliageField(
		WithFoliageColors("#808080", "fff"),
		WithFoliageWind(0, 2),
		WithFoliageDensity(0),
		WithFoliageTrampleNodes("player"),
	)
	field.BladeCount = 1234
	wire := foliageWireMap(t, &FoliageConfig{Enabled: true, Field: &field})
	for key, want := range map[string]any{
		"enabled": true, "bladeCount": 1234.0, "fieldSize": 100.0, "bladeHeight": 0.8,
		"bladeWidth": 0.06, "windStrength": 0.0, "windSpeed": 2.0, "density": 0.0,
		"trampleRadius": 1.5, "trampleEnabled": true, "lodDistance": 100.0,
		"subsurfaceStrength": 0.5,
	} {
		if wire[key] != want {
			t.Errorf("%s = %v, want %v", key, wire[key], want)
		}
	}
	base, _ := wire["baseColor"].([]any)
	if len(base) != 3 || math.Abs(base[0].(float64)-0.21586) > 1e-4 {
		t.Errorf("baseColor = %v, want linear 0.21586", wire["baseColor"])
	}
	if tip, _ := wire["tipColor"].([]any); len(tip) != 3 || tip[1] != 1.0 {
		t.Errorf("tipColor = %v, want white", wire["tipColor"])
	}
	if nodes, _ := wire["trampleNodes"].([]any); len(nodes) != 1 || nodes[0] != "player" {
		t.Errorf("trampleNodes = %v", wire["trampleNodes"])
	}

	raw, err := json.Marshal(FoliageConfig{Enabled: true, Field: &field})
	if err != nil {
		t.Fatal(err)
	}
	var decoded FoliageConfig
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Field == nil || decoded.Field.BladeCount != 1234 || decoded.Field.BaseColor != "#808080" {
		t.Errorf("decoded = %+v", decoded.Field)
	}
	if !ParseLazyFeatures([]byte(`{"foliage":` + string(raw) + `}`)).Flags.Foliage {
		t.Error("a full foliage field was not detected")
	}
}

func TestPlainFoliageSendsOnlyEnabled(t *testing.T) {
	wire := foliageWireMap(t, &FoliageConfig{Enabled: true})
	if len(wire) != 1 || wire["enabled"] != true {
		t.Fatalf("foliage = %v", wire)
	}
}

func TestInvalidFoliageFieldFallsBackToDefaults(t *testing.T) {
	field := NewFoliageField()
	field.BladeHeight = math.NaN()
	wire := foliageWireMap(t, &FoliageConfig{Enabled: true, Field: &field})
	if len(wire) != 1 || wire["enabled"] != true {
		t.Fatalf("foliage = %v", wire)
	}
}

func TestFoliageFollowCameraWireRoundTrip(t *testing.T) {
	off := NewFoliageField()
	offWire := foliageWireMap(t, &FoliageConfig{Enabled: true, Field: &off})
	if _, present := offWire["followCamera"]; present {
		t.Fatalf("followCamera should be omitted when false, got %v", offWire["followCamera"])
	}

	on := NewFoliageField(WithFoliageFollowCamera())
	onWire := foliageWireMap(t, &FoliageConfig{Enabled: true, Field: &on})
	if onWire["followCamera"] != true {
		t.Fatalf("followCamera = %v, want true", onWire["followCamera"])
	}

	raw, err := json.Marshal(FoliageConfig{Enabled: true, Field: &on})
	if err != nil {
		t.Fatal(err)
	}
	var decoded FoliageConfig
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Field == nil || !decoded.Field.FollowCamera {
		t.Fatalf("decoded FollowCamera = %+v, want true", decoded.Field)
	}
}
