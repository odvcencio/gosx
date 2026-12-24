//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// postWall is a lit wall with a ball in front, without any post effect.
func postWall(change func(*scene.Props)) scene.Props {
	p := scene.Props{
		Background:  "#305070",
		MSAASamples: 1,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.5},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.8}},
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 5, Height: 3, Depth: 0.1}, Material: scene.StandardMaterial{Color: "#b0a090", Roughness: 1}},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.7, Segments: 32}, Position: scene.Vector3{Z: 1}, Material: scene.StandardMaterial{Color: "#c04020", Roughness: 0.7}},
		),
	}
	if change != nil {
		change(&p)
	}
	return p
}

// keepsBrightness wants the wall, the ball and the background as bright as before.
func keepsBrightness(without, with image.Image) error {
	for _, spot := range []struct {
		name string
		rect image.Rectangle
	}{
		{"wall", image.Rect(80, 80, 110, 160)},
		{"ball", image.Rect(150, 110, 170, 130)},
		{"background", image.Rect(4, 4, 40, 30)},
	} {
		if a, b := meanLight(without, spot.rect), meanLight(with, spot.rect); b < a-4 || b > a+4 {
			return fmt.Errorf("the %s has light %.0f without the effect and %.0f with it", spot.name, a, b)
		}
	}
	return nil
}

// TestScene3DPostEffectsKeepBrightness adds one effect at a time, set so that it
// changes nothing by itself, to a scene without a Tonemap.
func TestScene3DPostEffectsKeepBrightness(t *testing.T) {
	var cases []settingCase
	for _, c := range []struct {
		name   string
		effect scene.PostEffect
	}{
		{"color-grade", scene.ColorGrade{}},
		{"bloom", scene.Bloom{Strength: scene.Zero}},
		{"vignette", scene.Vignette{Intensity: scene.Zero}},
		{"fxaa", scene.FXAA{}},
		{"smaa", scene.SMAA{}},
		{"taa", scene.TAA{}},
		{"wboit", scene.WBOIT{}},
	} {
		cases = append(cases, settingCase{name: c.name, without: postWall(nil), check: keepsBrightness,
			with: postWall(func(p *scene.Props) { p.PostFX = scene.PostFX{Effects: []scene.PostEffect{c.effect}} })})
	}
	cases = append(cases, settingCase{name: "exposure-of-the-environment", check: keepsBrightness,
		without: postWall(func(p *scene.Props) { p.Environment.Exposure = 0.5 }),
		with: postWall(func(p *scene.Props) {
			p.Environment.Exposure = 0.5
			p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.ColorGrade{}}}
		})})
	white := func(p *scene.Props) { p.Background = "#ffffff" }
	cases = append(cases, settingCase{name: "vignette-on-white", without: postWall(white),
		with: postWall(func(p *scene.Props) {
			white(p)
			p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Vignette{Intensity: 0.6}}}
		}),
		check: func(without, with image.Image) error {
			corner := image.Rect(4, 4, 40, 30)
			if a, b := meanLight(without, corner), meanLight(with, corner); b > a-10 {
				return fmt.Errorf("the white corner has light %.0f without the vignette and %.0f with it", a, b)
			}
			return nil
		}})
	cases = append(cases, settingCase{name: "bloom-on-white", without: postWall(white), check: keepsBrightness,
		with: postWall(func(p *scene.Props) {
			white(p)
			p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Bloom{Strength: scene.Zero}}}
		})})
	runSettingCases(t, cases)
}

// tiltedWall is a dark square, turned a little, so that its edges cross pixels.
func tiltedWall(background string, effects ...scene.PostEffect) scene.Props {
	return postWall(func(p *scene.Props) {
		p.Background, p.MSAASamples, p.PostFX = background, 4, scene.PostFX{Effects: effects}
		p.Graph = scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.8}},
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 2.5, Height: 2.5, Depth: 0.1}, Rotation: scene.Euler{Z: 0.2},
				Material: scene.StandardMaterial{Color: "#604030", Roughness: 1}})
	})
}

// softEdgePixels counts the pixels along the wall's left edge that are neither
// as bright as the wall nor as the background.
func softEdgePixels(img image.Image) int {
	wall, back := meanLight(img, image.Rect(150, 110, 170, 130)), meanLight(img, image.Rect(4, 4, 40, 30))
	low, high, count := min(wall, back), max(wall, back), 0
	for y := 60; y < 180; y++ {
		for x := 60; x < 130; x++ {
			if light := meanLight(img, image.Rect(x, y, x+1, y+1)); light > low+(high-low)*0.15 && light < high-(high-low)*0.15 {
				count++
			}
		}
	}
	return count
}

// TestScene3DPostEffectsKeepEdges checks that an effect leaves the antialiased
// edges of an object as smooth as they are without it, also on a white background.
func TestScene3DPostEffectsKeepEdges(t *testing.T) {
	var cases []settingCase
	for name, background := range map[string]string{"white": "#ffffff", "blue": "#305070"} {
		for effectName, effect := range map[string]scene.PostEffect{"vignette": scene.Vignette{Intensity: 0.1}, "bloom": scene.Bloom{Strength: scene.Zero}} {
			cases = append(cases, settingCase{name: effectName + "-on-" + name, without: tiltedWall(background), with: tiltedWall(background, effect),
				check: func(without, with image.Image) error {
					if a, b := softEdgePixels(without), softEdgePixels(with); a < 40 || b < a/2 {
						return fmt.Errorf("the edge has %d in-between pixels without the effect and %d with it", a, b)
					}
					return nil
				}})
		}
	}
	runSettingCases(t, cases)
}

// bloomLamp is a small square on black that shines with the given light. The bloom around it shows the shape of the blur.
func bloomLamp(light float64, radius float32) scene.Props {
	p := scene.Props{
		Background:  "#000000",
		MSAASamples: 1,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Graph: scene.NewGraph(scene.Mesh{ID: "lamp", Geometry: scene.BoxGeometry{Width: 0.4, Height: 0.4, Depth: 0.1},
			Material: scene.StandardMaterial{Color: "#000000", Emissive: light, EmissiveColor: &[3]float64{1, 1, 1}}}),
	}
	if radius != 0 {
		p.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Bloom{Threshold: 0.5, Strength: 1, Radius: radius}, scene.Tonemap{Mode: scene.TonemapReinhard}}}
	}
	return p
}

// bloomReach is how many pixels the glow reaches right of the picture's middle
// before it is darker than 16 of 255. The glow must get darker all the way.
func bloomReach(img image.Image) (int, error) {
	last := 256.0
	for x := settingWidth / 2; x < settingWidth; x++ {
		light := meanLight(img, image.Rect(x, 119, x+1, 121))
		if light > last+3 {
			return 0, fmt.Errorf("the glow has a gap: light %.0f at %d pixels from the middle and %.0f right after it", last, x-settingWidth/2-1, light)
		}
		if light < 16 {
			return x - settingWidth/2, nil
		}
		last = light
	}
	return 0, fmt.Errorf("the glow covers the whole picture")
}

// TestScene3DBloomRadiusPixels checks that the blur of Bloom has no gaps, grows
// with Radius and looks the same on both backends.
func TestScene3DBloomRadiusPixels(t *testing.T) {
	reach := map[string]map[float32]int{}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			reach[backend] = map[float32]int{}
			for _, radius := range []float32{5, 12, 24, 40} {
				studio.mount(t, bloomLamp(6, radius))
				img, err := studio.settled(t, false, func(img image.Image) error {
					n, err := bloomReach(img)
					reach[backend][radius] = n
					return err
				})
				studio.keep(t, fmt.Sprintf("bloom-radius-%g", radius), img)
				if err != nil {
					t.Errorf("Radius %g: %v", radius, err)
				}
			}
			t.Logf("reach by radius: %v", reach[backend])
			if r := reach[backend]; r[12] < r[5]+4 || r[24] < r[12]+8 || r[40] < r[24]+8 {
				t.Errorf("the glow reaches %v pixels by radius, want it to grow with each", r)
			}
		})
	}
	for radius, gl := range reach["webgl"] {
		if gpu := reach["webgpu"][radius]; gl < gpu-3 || gl > gpu+3 {
			t.Errorf("Radius %g reaches %d pixels with WebGL2 and %d with WebGPU", radius, gl, gpu)
		}
	}
}

// TestScene3DBloomThresholdPixels checks that a highlight glows little when it is
// just above the Threshold, that the glow grows with its light, and that both
// backends draw the same glow.
func TestScene3DBloomThresholdPixels(t *testing.T) {
	lights := []float64{0.4, 0.6, 1, 2, 6} // the Threshold is 0.5
	glow := map[string][]float64{}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			for _, light := range lights {
				studio.mount(t, bloomLamp(light, 12))
				img, err := studio.settled(t, false, func(img image.Image) error {
					if square := meanLight(img, image.Rect(155, 115, 165, 125)); square < 50 {
						return fmt.Errorf("the square has light %.0f, want it to be there", square)
					}
					return nil
				})
				studio.keep(t, fmt.Sprintf("bloom-light-%g", light), img)
				if err != nil {
					t.Fatalf("light %g: %v", light, err)
				}
				glow[backend] = append(glow[backend], meanLight(img, image.Rect(172, 115, 176, 125)))
			}
			t.Logf("glow next to the square by its light %v: %.1f", lights, glow[backend])
			if g := glow[backend]; g[0] > 1 || g[1] > 35 || g[2] < g[1]+20 || g[3] < g[2]+20 || g[4] < g[3]+20 {
				t.Errorf("the glow is %.1f by light %v, want none below the Threshold, at most 35 just above it, and more with each light", g, lights)
			}
		})
	}
	if len(glow["webgl"]) != len(lights) || len(glow["webgpu"]) != len(lights) {
		return // one of them has failed above, or did not run
	}
	for i, light := range lights {
		if gl, gpu := glow["webgl"][i], glow["webgpu"][i]; math.Abs(gl-gpu) > 3 {
			t.Errorf("light %g glows with %.1f on WebGL2 and %.1f on WebGPU", light, gl, gpu)
		}
	}
}
