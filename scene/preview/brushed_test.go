package preview

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestAnisotropyStretchesTheHighlight measures the highlight in the middle of a
// metal ball that is lit from the camera.
func TestAnisotropyStretchesTheHighlight(t *testing.T) {
	look := func(strength, turn float64) (width, height int) {
		result, err := Render(scene.Props{
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50},
			Environment:        scene.Environment{ToneMapping: "none"},
			Graph: scene.NewGraph(scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 64},
				Material: scene.StandardMaterial{Color: "#ffffff", Metalness: 1, Roughness: 0.4, Anisotropy: strength, AnisotropyRotation: turn}},
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.5, Direction: scene.Vec3(0, 0, -1)}),
		}, Options{Width: 100, Height: 100, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("the scene is reported: %+v", result.Bundle.Diagnostics)
		}
		peak := int(result.Image.RGBAAt(50, 50).R)
		for i := range 100 {
			if int(result.Image.RGBAAt(i, 50).R) > peak/2 {
				width++
			}
			if int(result.Image.RGBAAt(50, i).R) > peak/2 {
				height++
			}
		}
		return width, height
	}
	if width, height := look(0, 1); width < height-2 || width > height+2 {
		t.Errorf("a plain highlight is %d by %d", width, height)
	}
	for _, c := range []struct {
		strength, turn float64
		upright        bool
	}{{0.7, 0, false}, {-0.7, 0, true}, {0.7, math.Pi / 2, true}, {-0.7, math.Pi / 2, false}} {
		long, short := look(c.strength, c.turn)
		if c.upright {
			long, short = short, long
		}
		if long < 2*short {
			t.Errorf("strength %g turned by %.2f: the highlight is %d long and %d wide", c.strength, c.turn, long, short)
		}
	}
}
