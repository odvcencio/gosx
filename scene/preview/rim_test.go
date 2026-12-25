package preview

import (
	"image/color"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestRimLightFollowsItsFields looks at the middle and at the edge of a dark ball.
func TestRimLightFollowsItsFields(t *testing.T) {
	look := func(edit func(*scene.StandardMaterial)) (middle, edge color.RGBA) {
		t.Helper()
		material := scene.StandardMaterial{Color: "#000000", Roughness: 1}
		edit(&material)
		result, err := Render(scene.Props{
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
			Environment:        scene.Environment{ToneMapping: "none", AmbientIntensity: 1},
			Graph:              scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 48}, Material: material}),
		}, Options{Width: 100, Height: 100, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
		}
		return result.Image.RGBAAt(50, 50), result.Image.RGBAAt(87, 50)
	}
	_, dark := look(func(m *scene.StandardMaterial) { m.RimColor, m.RimPower = &[3]float64{1, 1, 1}, 2 })
	middle, white := look(func(m *scene.StandardMaterial) { m.RimStrength = 0.5 })
	if dark.R > 60 || middle.R > 60 || white.R < dark.R+60 || white.R != white.G || white.G != white.B {
		t.Errorf("the edge is %v without a strength; with one it is %v and the middle %v", dark, white, middle)
	}
	if _, two := look(func(m *scene.StandardMaterial) { m.RimStrength, m.RimPower = 0.5, 2 }); two != white {
		t.Errorf("a power of 2 gives %v, none gives %v", two, white)
	}
	if _, narrow := look(func(m *scene.StandardMaterial) { m.RimStrength, m.RimPower = 0.5, 8 }); narrow.R > white.R-30 {
		t.Errorf("a power of 8 gives %v, want less than %v", narrow, white)
	}
	if _, blue := look(func(m *scene.StandardMaterial) { m.RimStrength, m.RimColor = 0.5, &[3]float64{0, 0, 1} }); blue.R > dark.R+3 || blue.B < white.B-3 {
		t.Errorf("a blue rim gives %v, want the blue of %v alone", blue, white)
	}
}
