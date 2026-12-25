package preview

import (
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

func coatedBall(t *testing.T, sun float64, sky string, edit func(*scene.StandardMaterial)) *image.RGBA {
	t.Helper()
	material := scene.StandardMaterial{Color: "#000000", Roughness: 1}
	edit(&material)
	result, err := Render(scene.Props{
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
		Environment:        scene.Environment{ToneMapping: "none", AmbientColor: sky, AmbientIntensity: 1},
		Graph: scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 64}, Material: material},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: sun, Direction: scene.Vec3(-1, 0, -1)}),
	}, Options{Width: 100, Height: 100, Background: "#000000"})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Bundle.Diagnostics) != 0 {
		t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
	}
	return result.Image
}

// TestClearcoatHighlightFollowsTheLight puts a light at the right of a black, rough ball.
func TestClearcoatHighlightFollowsTheLight(t *testing.T) {
	// width counts the columns with half the brightness or more.
	look := func(roughness float64) (x, brightest, middle, width int) {
		picture := coatedBall(t, 1, "#000000", func(m *scene.StandardMaterial) { m.Clearcoat, m.ClearcoatRoughness = 1, roughness })
		for column := range 100 {
			value := int(picture.RGBAAt(column, 50).R)
			if value > brightest {
				x, brightest = column, value
			}
		}
		for column := range 100 {
			if int(picture.RGBAAt(column, 50).R) >= brightest/2 {
				width++
			}
		}
		return x, brightest, int(picture.RGBAAt(50, 50).R), width
	}
	// The normal halfway between the camera and the light is 22.5 degrees off.
	x, brightest, middle, narrow := look(0.2)
	if x < 62 || x > 69 || brightest < 200 || middle > 60 {
		t.Errorf("the highlight is at column %d with %d, the middle has %d; want it near column 65", x, brightest, middle)
	}
	if _, _, _, wide := look(0.5); wide < narrow+narrow/2 {
		t.Errorf("a rougher coat spreads over %d columns, a polished one over %d", wide, narrow)
	}
}

func TestClearcoatMirrorsItsSurroundingsAndDimsTheBase(t *testing.T) {
	plain := coatedBall(t, 0, "#808080", func(m *scene.StandardMaterial) {})
	coated := coatedBall(t, 0, "#808080", func(m *scene.StandardMaterial) { m.Clearcoat = 1 })
	if middle, edge := coated.RGBAAt(50, 50).R, coated.RGBAAt(12, 50).R; plain.RGBAAt(12, 50).R != 0 || middle < 3 || edge < middle+20 {
		t.Errorf("a black ball without a coat shows %d at the edge; coated it shows %d in the middle and %d at the edge", plain.RGBAAt(12, 50).R, middle, edge)
	}
	white := func(m *scene.StandardMaterial) { m.Color = "#ffffff" }
	coatedWhite := func(m *scene.StandardMaterial) { m.Color, m.Clearcoat = "#ffffff", 1 }
	bare, covered := coatedBall(t, 0, "#808080", white).RGBAAt(12, 50).R, coatedBall(t, 0, "#808080", coatedWhite).RGBAAt(12, 50).R
	if int(covered) > int(bare)+1 {
		t.Errorf("a coated white ball gives back %d of an even light, more than the %d of a bare one", covered, bare)
	}
}
