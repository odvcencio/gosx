package preview_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// TestUnsetLightFieldsTakeTheBrowserDefaults holds the numbers of
// normalizeSceneLight in client/js/bootstrap-src/10-runtime-scene-core.ts.
func TestUnsetLightFieldsTakeTheBrowserDefaults(t *testing.T) {
	const color = "#f3fbff"
	for _, tc := range []struct {
		light scene.LightIR
		want  engine.RenderLight
	}{
		{scene.LightIR{Kind: "ambient"}, engine.RenderLight{Kind: "ambient", Color: color, Intensity: 0.28}},
		{scene.LightIR{Kind: " Sun "}, engine.RenderLight{Kind: "directional", Color: color, Intensity: 1, DirectionX: 0.35, DirectionY: -1, DirectionZ: -0.4}},
		{scene.LightIR{Kind: "directional", DirectionZ: -1}, engine.RenderLight{Kind: "directional", Color: color, Intensity: 1, DirectionZ: -1}},
		{scene.LightIR{Kind: "point", X: 2}, engine.RenderLight{Kind: "point", Color: color, Intensity: 1.1, X: 2}},
		{scene.LightIR{Kind: "spotlight"}, engine.RenderLight{Kind: "spot", Color: color, Intensity: 1, DirectionY: -1, Angle: math.Pi / 6}},
		{scene.LightIR{Kind: "hemi"}, engine.RenderLight{Kind: "hemisphere", Color: color, Intensity: 1}},
		{scene.LightIR{Kind: "probe"}, engine.RenderLight{Kind: "light-probe", Color: color, Intensity: 0.25}},
		{scene.LightIR{Kind: "point", Color: "#102030", Intensity: 3}, engine.RenderLight{Kind: "point", Color: "#102030", Intensity: 3}},
		{scene.LightIR{Kind: "point", Intensity: scene.Zero}, engine.RenderLight{Kind: "point", Color: color, Intensity: scene.Zero}},
		{scene.LightIR{Kind: "point", Intensity: -2}, engine.RenderLight{Kind: "point", Color: color, Intensity: scene.Zero}},
	} {
		frame := preview.BundleIR(scene.SceneIR{Lights: []scene.LightIR{tc.light}}, preview.Options{})
		if len(frame.Lights) != 1 || frame.Lights[0] != tc.want {
			t.Errorf("%+v:\ngot  %+v\nwant %+v", tc.light, frame.Lights, tc.want)
		}
	}
}

func TestUnknownLightKindIsReported(t *testing.T) {
	lights := []scene.LightIR{{ID: "odd", Kind: "laser"}, {ID: "lamp", Kind: "point"}}
	frame := preview.BundleIR(scene.SceneIR{Lights: lights}, preview.Options{})
	if len(frame.Lights) != 1 || frame.Lights[0].ID != "lamp" {
		t.Errorf("lights are %+v, want only the lamp", frame.Lights)
	}
	reported := false
	for _, d := range frame.Diagnostics {
		reported = reported || d.Code == "scene.preview.unsupported_light" && d.Target == "odd"
	}
	if !reported || lights[1].Color != "" {
		t.Errorf("the unknown light has no diagnostic, or the scene of the caller changed: %+v", frame.Diagnostics)
	}
}
