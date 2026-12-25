package preview

import (
	"bytes"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestEveryCSSColorFormDraws writes the colors of one scene as names, hsl(), hwb() and
// rgb(), and expects the picture that the same colors give as hex.
func TestEveryCSSColorFormDraws(t *testing.T) {
	draw := func(color func(css, hex string) string) *Result {
		t.Helper()
		box := func(id string, x float64, paint string, wire bool) scene.ObjectIR {
			return scene.ObjectIR{ID: id, Kind: "box", X: x, Width: 0.5, Height: 0.5, Depth: 0.5, Color: paint, MaterialKind: "standard", Wireframe: &wire}
		}
		result, err := RenderIR(scene.SceneIR{
			Objects: []scene.ObjectIR{
				box("name", -0.6, color("Tomato", "#ff6347"), false),
				box("hsl", 0, color("hsl(120 100% 40%)", "#00cc00"), false),
				box("wire", 0.6, color("rebeccapurple", "#663399"), true),
			},
			Points: []scene.PointsIR{{ID: "dots", Count: 2, Positions: []float64{-0.5, 0.7, 0, 0.5, 0.7, 0},
				Colors: []string{color("gold", "#ffd700"), color("rgb(0 128 128)", "#008080")}, Size: 9}},
			Lights: []scene.LightIR{{ID: "sun", Kind: "directional", Color: color("hwb(90 20% 30%)", "#73b333"), Intensity: 1, DirectionZ: -1}},
			Environment: scene.EnvironmentIR{AmbientColor: color("skyblue", "#87ceeb"), AmbientIntensity: 0.4,
				FogColor: color("orchid", "#da70d6"), FogDensity: 0.05},
		}, Options{Width: 100, Height: 100, Background: color("midnightblue", "#191970"),
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50}})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	want := draw(func(_, hex string) string { return hex })
	if all := draw(func(css, _ string) string { return css }); !bytes.Equal(all.Image.Pix, want.Image.Pix) {
		t.Error("the picture with CSS colors differs from the one with hex colors")
	}
	// Each color must matter, or the comparison above says nothing about it.
	for _, name := range []string{"Tomato", "hsl(120 100% 40%)", "rebeccapurple", "gold", "rgb(0 128 128)", "hwb(90 20% 30%)", "skyblue", "orchid", "midnightblue"} {
		without := draw(func(css, hex string) string {
			if css == name {
				return "no color"
			}
			return hex
		})
		if bytes.Equal(without.Image.Pix, want.Image.Pix) {
			t.Errorf("%s has no effect on the picture", name)
		}
	}
}
