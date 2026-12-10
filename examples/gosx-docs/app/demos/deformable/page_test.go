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
