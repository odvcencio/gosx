package preview

import (
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestAreaLightsTakeTheSizesOfTheBrowser follows packAreaLights in
// client/runtime/scene3d/hair-sss-wgpu.ts.
func TestAreaLightsTakeTheSizesOfTheBrowser(t *testing.T) {
	for _, tc := range []struct {
		name          string
		light         scene.AreaLight
		kind          string
		width, height float64
		facing        [3]float64
		tangent       [3]float64
	}{
		{"defaults", scene.AreaLight{}, "rect-area", 0.5, 0.5, [3]float64{0, -1, 0}, [3]float64{1, 0, 0}},
		{"rect", scene.AreaLight{Shape: "Rect", Width: 2, Height: 0.001, Direction: scene.Vec3(0, 0, 1)}, "rect-area", 2, 0.02, [3]float64{0, 0, 1}, [3]float64{1, 0, 0}},
		{"normal before direction", scene.AreaLight{Radius: 1, Direction: scene.Vec3(0, 0, 1), Normal: scene.Vec3(0, 1, 0)}, "rect-area", 2, 2, [3]float64{0, 1, 0}, [3]float64{1, 0, 0}},
		{"disk", scene.AreaLight{Shape: scene.AreaLightShapeDisk, Radius: 1, Width: 9}, "rect-area", math.Sqrt(math.Pi), math.Sqrt(math.Pi), [3]float64{0, -1, 0}, [3]float64{1, 0, 0}},
		{"tube", scene.AreaLight{Shape: scene.AreaLightShapeTube, Width: 3, Height: 0.4, Radius: 0.1}, "tube-area", 3, 0.1, [3]float64{0, -1, 0}, [3]float64{1, 0, 0}},
		{"tube with a height", scene.AreaLight{Shape: scene.AreaLightShapeTube, Height: 0.4, Direction: scene.Vec3(-2, 0, 0)}, "tube-area", 0.5, 0.4, [3]float64{-2, 0, 0}, [3]float64{0, 0, 1}},
	} {
		lights, notes := areaLights(scene.EnvironmentIR{AreaLights: []scene.AreaLight{tc.light}})
		if len(lights) != 1 || len(notes) != 0 {
			t.Errorf("%s: %d lights and %d notes", tc.name, len(lights), len(notes))
			continue
		}
		got := lights[0]
		if got.Kind != tc.kind || math.Abs(got.Width-tc.width) > 1e-6 || math.Abs(got.Height-tc.height) > 1e-6 ||
			[3]float64{got.DirectionX, got.DirectionY, got.DirectionZ} != tc.facing || got.Tangent != tc.tangent || got.Intensity != 1 {
			t.Errorf("%s: %+v", tc.name, got)
		}
	}
}

func TestAreaLightsOfAnUnknownShapeAreReported(t *testing.T) {
	lights, notes := areaLights(scene.EnvironmentIR{AreaLights: []scene.AreaLight{{ID: "star", Shape: "star"}, {Intensity: -1}}})
	if len(lights) != 1 || len(notes) != 1 || !strings.Contains(notes[0].Code, "area-light-shape") || notes[0].Target != "star" {
		t.Errorf("lights %v, notes %v", lights, notes)
	}
}

// TestHairConfigTurnsAreaLightsOff follows scene.HairSSSConfig: with no effect
// named all run, and with one named only that one runs.
func TestHairConfigTurnsAreaLightsOff(t *testing.T) {
	for _, tc := range []struct {
		config scene.HairSSSConfig
		want   int
	}{{scene.HairSSSConfig{Enabled: true}, 1}, {scene.HairSSSConfig{Subsurface: true}, 0}, {scene.HairSSSConfig{Subsurface: true, LTCAreaLights: true}, 1}} {
		lights, _ := areaLights(scene.EnvironmentIR{HairSSS: &tc.config, AreaLights: []scene.AreaLight{{}}})
		if len(lights) != tc.want {
			t.Errorf("%+v: %d lights, want %d", tc.config, len(lights), tc.want)
		}
	}
}

// TestAreaLightFieldsShade changes one field at a time and expects another picture.
func TestAreaLightFieldsShade(t *testing.T) {
	ir := probeScene()
	ir.Lights = []scene.LightIR{{ID: "dim", Kind: "ambient", Color: "#ffffff", Intensity: 0.05}}
	last := renderProbe(t, ir)
	ir.Environment.AreaLights = []scene.AreaLight{{Position: scene.Vec3(-3, 0.5, 1), Direction: scene.Vec3(-1, 0, 0), Width: 1, Height: 2, Intensity: 4}}
	light := &ir.Environment.AreaLights[0]
	if lit := renderProbe(t, ir); string(lit.Image.Pix) != string(last.Image.Pix) {
		t.Error("a light that faces away lights the scene")
	}
	for _, step := range []struct {
		name string
		set  func()
	}{
		{"TwoSided", func() { light.TwoSided = true }},
		{"Color", func() { light.Color = "#ff4020" }},
		{"Tangent", func() { light.Tangent = scene.Vec3(0, 1, 1) }},
		{"CastShadow", func() { light.TwoSided, light.CastShadow, light.Direction = false, true, scene.Vec3(1, -0.1, -0.2) }},
		{"disk", func() { light.Shape, light.Radius = scene.AreaLightShapeDisk, 0.8 }},
		{"tube", func() { light.Shape = scene.AreaLightShapeTube }},
	} {
		step.set()
		next := renderProbe(t, ir)
		if string(next.Image.Pix) == string(last.Image.Pix) {
			t.Errorf("%s changes no pixel", step.name)
		}
		for _, d := range next.Bundle.Diagnostics {
			t.Errorf("%s is reported: %s", step.name, d.Message)
		}
		last = next
	}
}

func TestAreaLightColorsAreLinear(t *testing.T) {
	half := math.Pow(128.0/255, 2.2)
	for _, tc := range []struct {
		css, hex string
		strength float64
		ok       bool
	}{
		{"", "#ffffff", 1, true},
		{"#fff", "#ffffff", 1, true},
		{"#808080", "#ffffff", half, true},
		{"rgb(255, 128, 0)", "#ff3800", 1, true},
		{"#000000", "#000000", 1, true},
		{"tomato", "#ff200f", 1, true},
		{"tomatoes", "#ffffff", 1, false},
		{"#12345", "#ffffff", 1, false},
	} {
		hex, strength, ok := linearColor(tc.css)
		if hex != tc.hex || math.Abs(strength-tc.strength) > 1e-9 || ok != tc.ok {
			t.Errorf("%q: %s times %g, %v; want %s times %g, %v", tc.css, hex, strength, ok, tc.hex, tc.strength, tc.ok)
		}
	}
}
