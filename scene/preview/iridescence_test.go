package preview

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestIridescentFilmColorsTheHighlight looks at a gray metal ball under a film,
// lit from the camera. The colors come from the formula of the browser.
func TestIridescentFilmColorsTheHighlight(t *testing.T) {
	look := func(edit func(*scene.StandardMaterial)) [3]int {
		material := scene.StandardMaterial{Color: "#808080", Metalness: 1, Roughness: 0.6}
		edit(&material)
		result, err := Render(scene.Props{
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
			Environment:        scene.Environment{ToneMapping: "none"},
			Graph: scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 32}, Material: material},
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vec3(0, 0, -1)}),
		}, Options{Width: 60, Height: 60, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
		}
		c := result.Image.RGBAAt(30, 30)
		return [3]int{int(c.R), int(c.G), int(c.B)}
	}
	film := func(ior, thickness float64) func(*scene.StandardMaterial) {
		return func(m *scene.StandardMaterial) {
			m.Iridescence, m.IridescenceIOR, m.IridescenceThicknessMax = 1, scene.Float(ior), scene.Float(thickness)
		}
	}
	plain, usual := look(func(*scene.StandardMaterial) {}), look(func(m *scene.StandardMaterial) { m.Iridescence = 1 })
	if plain[0] != plain[2] {
		t.Errorf("gray metal without a film is %v", plain)
	}
	if usual != look(film(1.3, 400)) {
		t.Errorf("the default film is not 400 nm with an index of 1.3: %v", usual)
	}
	for _, c := range []struct {
		ior, thickness float64
		want           [3]int
	}{
		{1.3, 400, [3]int{62, 95, 70}}, {1.3, 250, [3]int{104, 83, 55}}, {2, 150, [3]int{102, 91, 32}},
		{1.3, 550, [3]int{57, 68, 85}}, {2, 0, plain}, {1.3, 1e300, [3]int{76, 76, 76}},
	} {
		got := look(film(c.ior, c.thickness))
		for i := range got {
			if got[i] < c.want[i]-2 || got[i] > c.want[i]+2 {
				t.Errorf("index %g, %g nm: %v, want %v", c.ior, c.thickness, got, c.want)
				break
			}
		}
	}
}
