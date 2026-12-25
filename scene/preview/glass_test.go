package preview

import (
	"image/color"
	"testing"

	"m31labs.dev/gosx/scene"
)

// glassView looks at a pane of glass, or at none, in front of a wall that is red on
// the left and blue on the right.
func glassView(t *testing.T, scale float64, materials ...scene.StandardMaterial) *Result {
	t.Helper()
	nodes := []scene.Node{
		scene.Mesh{ID: "red", Geometry: scene.BoxGeometry{Width: 4, Height: 4, Depth: 0.1}, Position: scene.Vec3(-2, 0, -2), Material: scene.FlatMaterial{Color: "#ff0000"}},
		scene.Mesh{ID: "blue", Geometry: scene.BoxGeometry{Width: 4, Height: 4, Depth: 0.1}, Position: scene.Vec3(2, 0, -2), Material: scene.FlatMaterial{Color: "#0000ff"}},
	}
	for i, material := range materials {
		nodes = append(nodes, scene.Mesh{ID: "glass" + string(rune('a'+i)), Geometry: scene.SphereGeometry{Radius: 0.8 / scale, Segments: 48},
			Position: scene.Vec3(0, 0, float64(i)*0.1), Scale: scene.Vec3(scale, scale, scale), Material: material})
	}
	result, err := Render(scene.Props{
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
		Environment:        scene.Environment{ToneMapping: "none", AmbientIntensity: 0.01},
		Graph:              scene.NewGraph(nodes...),
	}, Options{Width: 100, Height: 100, Background: "#000000"})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Bundle.Diagnostics) != 0 {
		t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
	}
	return result
}

func glassOf(edit func(*scene.StandardMaterial)) scene.StandardMaterial {
	m := scene.StandardMaterial{Color: "#ffffff", Transmission: 1, Roughness: 0.01}
	if edit != nil {
		edit(&m)
	}
	return m
}

func isRed(c color.RGBA) bool  { return c.R > 150 && c.B < 80 }
func isBlue(c color.RGBA) bool { return c.B > 150 && c.R < 80 }

// TestGlassFollowsItsFields looks through a ball of glass at a wall of two colors.
func TestGlassFollowsItsFields(t *testing.T) {
	look := func(x int, scale float64, edit func(*scene.StandardMaterial)) color.RGBA {
		t.Helper()
		return glassView(t, scale, glassOf(edit)).Image.RGBAAt(x, 50)
	}
	thick := func(m *scene.StandardMaterial) { m.Thickness = 4 }

	// A thin ball shows what is straight behind it, a thick one bends the ray across
	// the border of the two colors.
	if left, right := look(35, 1, nil), look(65, 1, nil); !isRed(left) || !isBlue(right) {
		t.Errorf("thin glass shows %v on the left and %v on the right, want red and blue", left, right)
	}
	if left, right := look(35, 1, thick), look(65, 1, thick); !isBlue(left) || !isRed(right) {
		t.Errorf("thick glass shows %v on the left and %v on the right, want blue and red", left, right)
	}
	// The thickness grows with the scale of the mesh.
	thin := func(m *scene.StandardMaterial) { m.Thickness = 0.4 }
	if one, ten := look(35, 1, thin), look(35, 10, thin); !isRed(one) || !isBlue(ten) {
		t.Errorf("glass 0.4 thick shows %v, and %v when it is scaled by ten; want red and blue", one, ten)
	}
	if weak := look(35, 1, func(m *scene.StandardMaterial) { thick(m); m.IOR = scene.Float(1) }); !isRed(weak) {
		t.Errorf("an IOR of 1 bends the ray: %v", weak)
	}

	// Rough glass mixes the two colors near their border.
	if c := look(47, 1, func(m *scene.StandardMaterial) { m.Roughness = 0.7 }); c.R < 60 || c.B < 60 {
		t.Errorf("rough glass shows %v at the border, want both colors", c)
	}

	// Light loses color on its way, and the more so the shorter the distance is.
	clear := look(35, 1, func(m *scene.StandardMaterial) { m.Thickness = 0.1 })
	tint := func(distance float64) color.RGBA {
		return look(35, 1, func(m *scene.StandardMaterial) {
			m.Thickness, m.AttenuationColor, m.AttenuationDistance = 0.1, &[3]float64{0.5, 1, 1}, distance
		})
	}
	if far, near := tint(0.2), tint(0.05); far.R > clear.R-15 || near.R > far.R-40 {
		t.Errorf("clear glass shows %v, colored glass %v, and %v at a shorter distance", clear, far, near)
	}

	// Dispersion bends red less than blue, so the border of the colors gets a fringe.
	fringe := func(dispersion float64) (n int) {
		picture := glassView(t, 1, glassOf(func(m *scene.StandardMaterial) { m.Thickness, m.Dispersion = 2.4, dispersion })).Image
		for x := 15; x < 85; x++ {
			if c := picture.RGBAAt(x, 50); (c.R > 120) == (c.B > 120) {
				n++
			}
		}
		return n
	}
	if none, wide := fringe(0), fringe(10); wide < none+3 {
		t.Errorf("the fringe is %d pixels wide without dispersion and %d with it", none, wide)
	}

	// Metal lets no light through.
	if c := look(35, 1, func(m *scene.StandardMaterial) { m.Metalness = 1; m.Color = "#000000" }); c.R > 40 {
		t.Errorf("metal shows the wall behind it: %v", c)
	}
}

// TestGlassShowsNoOtherGlass pins two rules of the browser: glass shows only the
// opaque scene, and it hides what is behind it unless it has an opacity.
func TestGlassShowsNoOtherGlass(t *testing.T) {
	green := glassOf(func(m *scene.StandardMaterial) {
		m.Thickness, m.AttenuationColor, m.AttenuationDistance = 0.1, &[3]float64{0, 1, 0}, 0.01
	})
	if c := glassView(t, 1, green).Image.RGBAAt(35, 50); c.R > 40 {
		t.Fatalf("the glass behind lets red through: %v", c)
	}
	if c := glassView(t, 1, green, glassOf(nil)).Image.RGBAAt(35, 50); !isRed(c) {
		t.Errorf("clear glass in front of green glass shows %v, want the red wall", c)
	}
	if c := glassView(t, 1, glassOf(func(m *scene.StandardMaterial) { m.Opacity = scene.Float(0.5); m.Color = "#000000"; m.Thickness = 4 })).Image.RGBAAt(35, 50); c.R < 60 || c.B < 60 {
		t.Errorf("half of a glass over red shows %v, want red and the bent blue", c)
	}
}
