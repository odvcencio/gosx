package preview_test

import (
	"image"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

// brightRoom shows a wall, a shiny ball and a pane of glass under a sun of any strength.
func brightRoom(sun float64, effects ...scene.PostEffect) scene.Props {
	return scene.Props{
		Background: "#305070",
		Camera:     scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 6), FOV: 50, Near: 0.1, Far: 30},
		PostFX:     scene.PostFX{Effects: append(effects, scene.Tonemap{})},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: sun, Direction: scene.Vec3(-0.3, -0.4, -0.8)},
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 2.6, Height: 3, Depth: 0.1}, Position: scene.Vec3(-1.3, 0, 0), Material: scene.StandardMaterial{Color: "#b0a090", Roughness: 1}},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vec3(1.2, 0, 1), Material: scene.StandardMaterial{Color: "#c04020", Roughness: 0.2}},
			scene.Mesh{ID: "glass", Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.5, Depth: 0.05}, Position: scene.Vec3(1.2, -1.2, 1), Material: scene.StandardMaterial{Color: "#80c0ff", Roughness: 0.5, Opacity: scene.Float(0.5), BlendMode: scene.BlendAlpha}},
		),
	}
}

// TestVeryBrightLightIsWhite covers the half floats that a scene is drawn into. They
// end at 65,504, and more used to become infinite, which effects turn into black. The
// weights of WBOIT reach 3,000, so its glass broke in much weaker light.
func TestVeryBrightLightIsWhite(t *testing.T) {
	const sun = 1e6
	gt := brightRoom(sun)
	gt.PostFX.Effects = []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapGT}}
	for name, props := range map[string]scene.Props{
		"tone curve": brightRoom(sun), "tone curve GT": gt,
		"bloom": brightRoom(sun, scene.Bloom{Threshold: 0.8, Strength: 1}), "specular bloom": brightRoom(sun, scene.Bloom{Source: scene.BloomSourceSpecular}),
		"WBOIT": brightRoom(sun, scene.WBOIT{}), "WBOIT under a lamp": brightRoom(1000, scene.WBOIT{}),
		"TAA": brightRoom(sun, scene.TAA{}), "depth of field": brightRoom(sun, scene.DOF{}), "reflections": brightRoom(sun, scene.SSR{}),
		"motion blur": brightRoom(sun, scene.MotionBlur{}), "SMAA": brightRoom(sun, scene.SMAA{}), "SSAO": brightRoom(sun, scene.SSAO{}), "GTAO": brightRoom(sun, scene.GTAO{}),
		"god rays": brightRoom(sun, scene.GodRays{}), "contact shadows": brightRoom(sun, scene.ContactShadows{}), "sharpen": brightRoom(sun, scene.Sharpen{}),
		"color grade": brightRoom(sun, scene.ColorGrade{Exposure: 100}),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			result, err := preview.Render(props, preview.Options{Width: 320, Height: 240, DisableShadows: true})
			if err != nil {
				t.Fatal(err)
			}
			for _, d := range result.Bundle.Diagnostics {
				if strings.Contains(d.Code, "unsupported") {
					t.Log(d.Message)
				}
			}
			for part, area := range map[string]image.Rectangle{"wall": image.Rect(70, 70, 140, 170), "ball": image.Rect(214, 100, 226, 112), "glass": image.Rect(205, 170, 235, 180)} {
				darkest := uint8(255)
				for y := area.Min.Y; y < area.Max.Y; y++ {
					for x := area.Min.X; x < area.Max.X; x++ {
						c := result.Image.RGBAAt(x, y)
						darkest = min(darkest, c.R, c.G, c.B)
					}
				}
				if darkest < 230 {
					t.Errorf("the %s holds a color as dark as %d, want white", part, darkest)
				}
			}
		})
	}
}

func meanDifference(a, b *image.RGBA) float64 {
	sum := 0
	for i := range a.Pix {
		sum += max(int(a.Pix[i])-int(b.Pix[i]), int(b.Pix[i])-int(a.Pix[i]))
	}
	return float64(sum) / float64(len(a.Pix)*3/4)
}

// TestBrightPanesKeepTheirColors turns the sun up and the exposure down by the same
// factor, which must not change the picture of see-through panes under WBOIT.
func TestBrightPanesKeepTheirColors(t *testing.T) {
	draw := func(factor float64) *image.RGBA {
		props := brightRoom(factor, scene.WBOIT{})
		props.Background = "#000000"
		props.PostFX.Effects = []scene.PostEffect{scene.WBOIT{}, scene.Tonemap{Exposure: float32(1 / factor)}}
		for i, color := range []string{"#ff8040", "#4080ff", "#40ff80"} {
			props.Graph.Nodes = append(props.Graph.Nodes, scene.Mesh{
				ID: "pane-" + color, Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.6, Depth: 0.01}, Position: scene.Vec3(-1.2, 0, 1+0.02*float64(i)),
				Material: scene.StandardMaterial{Color: color, Roughness: 1, Opacity: scene.Float(0.4), BlendMode: scene.BlendAlpha},
			})
		}
		result, err := preview.Render(props, preview.Options{Width: 160, Height: 120, DisableShadows: true})
		if err != nil {
			t.Fatal(err)
		}
		return result.Image
	}
	want := draw(1)
	for _, factor := range []float64{300, 3000, 10000} {
		if got := meanDifference(want, draw(factor)); got > 1 {
			t.Errorf("%g times the light at 1/%g of the exposure changes the picture by %.2f of 255 on average, want at most 1", factor, factor, got)
		}
	}
}
