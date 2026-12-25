//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// brightRoom has a wall on the left, a ball on the right and glass below it, all
// in the light of one sun.
func brightRoom(sun float64, effects ...scene.PostEffect) scene.Props {
	return scene.Props{
		Background: "#305070",
		Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		PostFX:     scene.PostFX{Effects: append(effects, scene.Tonemap{})},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: sun, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.8}},
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 2.6, Height: 3, Depth: 0.1}, Position: scene.Vector3{X: -1.3}, Material: scene.StandardMaterial{Color: "#b0a090", Roughness: 1}},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vector3{X: 1.2, Z: 1}, Material: scene.StandardMaterial{Color: "#c04020", Roughness: 0.2}},
			scene.Mesh{ID: "glass", Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.5, Depth: 0.05}, Position: scene.Vector3{X: 1.2, Y: -1.2, Z: 1}, Material: scene.StandardMaterial{Color: "#80c0ff", Roughness: 0.5, Opacity: scene.Float(0.5), BlendMode: scene.BlendAlpha}},
		),
	}
}

// allWhite wants every pixel of these parts to be nearly white.
func allWhite(parts map[string]image.Rectangle) func(without, with image.Image) error {
	return func(_, with image.Image) error {
		for name, part := range parts {
			for y := part.Min.Y; y < part.Max.Y; y++ {
				for x := part.Min.X; x < part.Max.X; x++ {
					if p := pixel8(with, x, y); min(p[0], p[1], p[2]) < 230 {
						return fmt.Errorf("the %s has the colour %v at %d, %d, want white", name, p, x, y)
					}
				}
			}
		}
		return nil
	}
}

// The scene is drawn into half floats, which end at 65504. Light above that used
// to become infinite, and the tone curve and other effects drew it black.
func TestScene3DVeryBrightLight(t *testing.T) {
	const sun = 1e6
	parts := map[string]image.Rectangle{"wall": image.Rect(70, 70, 140, 170), "ball": image.Rect(214, 100, 226, 112), "glass": image.Rect(205, 170, 235, 180)}
	gt := brightRoom(sun)
	gt.PostFX.Effects = []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapGT}}
	var strands []scene.HairStrand
	for i := range 60 {
		x := -1.6 + 0.02*float64(i)
		strands = append(strands, scene.HairStrand{Points: []scene.Vector3{{X: x, Y: 1.2, Z: 0.5}, {X: x - 0.1, Y: 0.3, Z: 0.7}, {X: x, Y: -0.6, Z: 0.8}}, Widths: []float64{0.05, 0.05, 0.05}})
	}
	hair := brightRoom(sun)
	hair.HairSSS = &scene.HairSSSConfig{Enabled: true, Strands: strands}
	var cases []settingCase
	for _, c := range []struct {
		name     string
		with     scene.Props
		backends []string
	}{
		{"tone-curve", brightRoom(sun), nil},
		{"tone-curve-gt", gt, nil},
		{"bloom", brightRoom(sun, scene.Bloom{Threshold: 0.8, Strength: 1}), nil},
		{"specular-bloom", brightRoom(sun, scene.Bloom{Source: scene.BloomSourceSpecular}), nil},
		// Its weights reach 3000, so glass broke in much weaker light.
		{"wboit", brightRoom(sun, scene.WBOIT{}), nil},
		{"wboit-lamp", brightRoom(1000, scene.WBOIT{}), nil},
		{"hair", hair, nil},
		{"taa", brightRoom(sun, scene.TAA{}), []string{"webgpu"}},
		{"depth-of-field", brightRoom(sun, scene.DOF{}), []string{"webgpu"}},
		{"reflections", brightRoom(sun, scene.SSR{}), []string{"webgpu"}},
	} {
		cases = append(cases, settingCase{name: c.name, backends: c.backends, without: brightRoom(1), with: c.with, check: allWhite(parts)})
	}
	runSettingCases(t, cases)
}
