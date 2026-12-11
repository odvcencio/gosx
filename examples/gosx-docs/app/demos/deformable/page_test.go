package deformable

import (
	"net/http/httptest"
	"testing"

	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

func TestDeformableDemoSelectsServedEOSCheckpoint(t *testing.T) {
	for _, tc := range []struct {
		query string
		want  string
	}{
		{"", DefaultWeightsURL},
		{"?model=" + LiteOptimizerModel, LiteWeightsURL},
		{"?model=https://other.example/weights.mll", DefaultWeightsURL},
	} {
		req := httptest.NewRequest("GET", "/demos/deformable"+tc.query, nil)
		page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
		if err != nil {
			t.Fatal(err)
		}
		props := page.(map[string]any)["scene"].(scene.Props)
		if got := props.Deformables[0].Solver.OptimizerModel; got != tc.want {
			t.Errorf("%q: native Scene3D model = %q, want %q", tc.query, got, tc.want)
		}
	}
}

func TestDeformableChoicesKeepSelectedLookAndModel(t *testing.T) {
	req := httptest.NewRequest("GET", "/demos/deformable?material=wool&lighting=cyber-silk&model="+LiteOptimizerModel+"&k=10", nil)
	page, err := loadDeformableDemo(&route.RouteContext{Request: req}, route.FilePage{})
	if err != nil {
		t.Fatal(err)
	}
	for _, group := range []string{"presets", "models", "budgets", "surfaces", "lights"} {
		selected := 0
		for _, choice := range page.(map[string]any)[group].([]sceneChoice) {
			q := httptest.NewRequest("GET", choice.Href, nil).URL.Query()
			if choice.Current {
				selected++
			}
			for key, value := range map[string]string{"material": MaterialHeavyWool, "lighting": LightingCyberSilk, "model": LiteOptimizerModel, "k": "10"} {
				if !choice.Current && group == map[string]string{"material": "surfaces", "lighting": "lights", "model": "models", "k": "budgets"}[key] {
					continue
				}
				if q.Get(key) != value {
					t.Errorf("%s lost %s in %s", group, key, choice.Href)
				}
			}
		}
		if selected != 1 {
			t.Errorf("%s has %d active choices", group, selected)
		}
	}
}
