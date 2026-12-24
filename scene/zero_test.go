package scene

import (
	"encoding/json"
	"testing"
)

func TestZeroReachesTheBrowserWhereAPlainZeroKeepsTheDefault(t *testing.T) {
	intensity := func(value float64) float64 {
		data, err := json.Marshal(VignetteIR{Intensity: value})
		if err != nil {
			t.Fatal(err)
		}
		var sent struct{ Intensity float64 }
		if err := json.Unmarshal(data, &sent); err != nil {
			t.Fatal(err)
		}
		return sent.Intensity
	}
	if got := intensity(0); got != 1 {
		t.Errorf("Intensity 0 is sent as %v, want the default 1", got)
	}
	if got := intensity(Zero); got != Zero {
		t.Errorf("Intensity Zero is sent as %v, want %v", got, Zero)
	}
}

func TestZeroSurvivesOmitemptyAndSinglePrecision(t *testing.T) {
	data, err := json.Marshal(struct {
		Speed float64 `json:"speed,omitempty"`
	}{Zero})
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"speed":1e-30}` {
		t.Errorf("encoded as %s", data)
	}
	// GPU uniforms are float32. A value that rounded to 0 there would still be
	// right; a value that did not reach the uniform would not.
	if float32(Zero) == 0 || 1+float32(Zero) != 1 {
		t.Errorf("float32(Zero) = %v must be above 0 and vanish next to 1", float32(Zero))
	}
}
