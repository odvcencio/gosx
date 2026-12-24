//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// The path tracer and global illumination must see the scene the rasterizer
// draws. Each case draws a scene without and with the traced feature and
// compares the two pictures where the surfaces face the camera. A picture that
// only agrees would also pass with no tracer at all, so every path traced scene
// has a witness: a dark card over a green glowing ledge, which only traced
// light can turn green.
func TestScene3DTracedSettings(t *testing.T) {
	stage := func(env scene.Environment, nodes ...scene.Node) scene.Props {
		nodes = append(nodes,
			scene.Mesh{ID: "witness-card", Geometry: scene.BoxGeometry{Width: 0.7, Height: 0.5, Depth: 0.05},
				Material: scene.StandardMaterial{Color: "#404040", Roughness: 0.9}, Position: scene.Vector3{X: 2.6, Y: -1.8}},
			scene.Mesh{ID: "witness-ledge", Geometry: scene.BoxGeometry{Width: 0.7, Height: 0.06, Depth: 0.6},
				Material: scene.StandardMaterial{Color: "#00ff00", Roughness: 0.9, Emissive: 6}, Position: scene.Vector3{X: 2.6, Y: -2.08, Z: 0.3}})
		return scene.Props{
			Background:  "#203040",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 5}, FOV: 50, Near: 0.1, Far: 50},
			Environment: env,
			Graph:       scene.NewGraph(nodes...),
		}
	}
	traced := func(p scene.Props) scene.Props {
		p.PathTracer = &scene.PathTracerConfig{Enabled: true, MaxFrames: 48, SamplesPerPixel: 4,
			ReSTIRDI: true, ReSTIRGI: true, SVGF: true}
		return p
	}
	rough := 0.5
	dim := scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15}
	matte := func(color string) scene.StandardMaterial {
		return scene.StandardMaterial{Color: color, Roughness: 0.9}
	}
	wall := scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 7, Height: 5, Depth: 0.2},
		Material: matte("#c0c0c0"), Position: scene.Vector3{Z: -1}}
	ball := func(id, color string, x float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.SphereGeometry{Radius: 0.6, Segments: 32},
			Material: matte(color), Position: scene.Vector3{X: x}}
	}
	sun := scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: -0.3, Y: -0.4, Z: -0.8}}

	lights := stage(dim, wall,
		scene.DirectionalLight{ID: "red", Color: "#ff0000", Intensity: 1, Direction: scene.Vector3{X: -0.2, Y: -0.3, Z: -1}},
		scene.PointLight{ID: "green", Color: "#00ff00", Intensity: 3, Position: scene.Vector3{X: 1.5, Y: 0.5, Z: 0.5}})
	hemisphere := stage(scene.Environment{},
		ball("ball", "#d0d0d0", 0),
		scene.HemisphereLight{ID: "hemi", SkyColor: "#2050ff", GroundColor: "#ff3010", Intensity: 1},
		scene.AmbientLight{ID: "amb", Color: "#106010", Intensity: 0.5})
	materials := stage(dim, ball("red", "#f00", -1.5), ball("green", "rgb(0,200,0)", 0), ball("blue", "#3333ff", 1.5), sun)
	instanced := stage(dim, sun, ball("mark", "#808080", -1.8), scene.InstancedMesh{
		ID: "crates", Count: 2, Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: matte("#ffffff"),
		Positions: []scene.Vector3{{}, {X: 1.6}}, Colors: []string{"#ffb020", "#20b0ff"},
	})
	rect := stage(dim, wall, scene.RectAreaLight{ID: "panel", Color: "#ff8000", Intensity: 4,
		Position: scene.Vector3{Y: 0.5, Z: 0}, Direction: scene.Vector3{Z: -1}, Width: 2, Height: 0.6})
	areaEnv := dim
	areaEnv.AreaLights = []scene.AreaLight{{ID: "panel", Shape: scene.AreaLightShapeRect, Color: "#ff0000", Intensity: 4,
		Position: scene.Vector3{Y: 0.5, Z: 0}, Normal: scene.Vector3{Z: -1}, Width: 2, Height: 0.8}}
	area := stage(areaEnv, wall)
	spot := stage(dim, wall, scene.SpotLight{ID: "spot", Color: "#ffc040", Intensity: 6, Position: scene.Vector3{Z: 1},
		Direction: scene.Vector3{Z: -1}, Angle: 0.55, Penumbra: 0.6, Range: 8, Decay: 2})
	// A light with a range follows its own decay, not a fixed one.
	ranged := stage(dim, wall, scene.PointLight{ID: "steep", Color: "#ff8040", Intensity: 5, Position: scene.Vector3{X: -1.2, Z: 1}, Range: 9, Decay: 3},
		scene.PointLight{ID: "flat", Color: "#40c0ff", Intensity: 0.7, Position: scene.Vector3{X: 1.4, Z: 1.4}, Range: 6, Decay: 1})
	// A panel fades with the distance from its centre when its decay is not 2.
	fading := stage(dim, wall, scene.RectAreaLight{ID: "panel", Color: "#40ff80", Intensity: 5, Range: 6, Decay: 3,
		Position: scene.Vector3{Y: 0.5, Z: 0.6}, Direction: scene.Vector3{Z: -1}, Width: 2, Height: 0.6})
	// A disk's radius wins over its size, and a tube takes its height as radius.
	shapesEnv := dim
	shapesEnv.AreaLights = []scene.AreaLight{
		{ID: "disk", Shape: scene.AreaLightShapeDisk, Color: "#ff4040", Intensity: 4, Radius: 0.5, Width: 3, Height: 3,
			Position: scene.Vector3{X: -1.5, Y: 0.4}, Normal: scene.Vector3{Z: -1}},
		{ID: "tube", Shape: scene.AreaLightShapeTube, Color: "#4060ff", Intensity: 4, Width: 1.6, Height: 0.08,
			Position: scene.Vector3{X: 1.4, Y: 0.4, Z: -0.2}, Normal: scene.Vector3{Z: -1}}}
	shapes := stage(shapesEnv, wall)
	// Probe light comes from every direction; red from the right, blue from above.
	harmonic := stage(scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.05, EnvIntensity: 1, IBL: scene.EnvironmentIBL{
		SphericalHarmonics: [][3]float64{{1.8, 1.8, 1.8}, {0, 0, 1}, {}, {1, 0, 0}, {}, {}, {0, -0.3, 0}, {}, {0, 0.3, 0}}}}, ball("ball", "#c0c0c0", 0))
	baked := stage(dim, sun, ball("mark", "#808080", -1.5), scene.Mesh{ID: "chosen",
		Geometry: scene.BoxGeometry{Width: 1.2, Height: 1.2, Depth: 1.2}, Material: matte("#e040e0"),
		Position: scene.Vector3{X: 1.2}, Selected: true, OutlineColor: "#ffffff", OutlineWidth: 2})
	sky := stage(scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4,
		Sky: &scene.Sky{Mode: "physical", SunDirection: scene.SunDirectionFromAngles(30, 20)}},
		ball("ball", "#c0c0c0", 0), sun)

	// The green plate stands on the floor, where the wall sees it. The ledge of the
	// stage lies under the floor, so its light only leaks through.
	bounce := stage(dim,
		scene.Mesh{ID: "plate", Geometry: scene.BoxGeometry{Width: 0.7, Height: 0.06, Depth: 0.6}, Material: scene.StandardMaterial{Color: "#00ff00", Roughness: 0.9, Emissive: 6}, Position: scene.Vector3{X: 1, Y: -1.07, Z: 0.6}},
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 6, Height: 0.2, Depth: 3}, Material: matte("#e0e0e0"), Position: scene.Vector3{Y: -1.2}},
		scene.Mesh{ID: "back", Geometry: scene.BoxGeometry{Width: 6, Height: 3, Depth: 0.2}, Material: matte("#e0e0e0"), Position: scene.Vector3{Y: 0.2, Z: -1.5}},
		scene.DirectionalLight{ID: "sun", Color: "#ff0000", Intensity: 3, Direction: scene.Vector3{Y: -0.7, Z: -0.7}})
	// Red light only, so a bounce that carries the scene's own colour adds no blue.
	bounce.Environment.AmbientColor = "#ff0000"
	gi := bounce
	gi.GI = &scene.GIConfig{Enabled: true, IndirectStrength: 3}

	brushed := stage(dim, scene.Mesh{ID: "plate", Geometry: scene.BoxGeometry{Width: 7, Height: 5, Depth: 0.2}, Position: scene.Vector3{Z: -1},
		Material: scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.4, Metalness: 1, Anisotropy: 0.9}},
		scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: 6, Position: scene.Vector3{Z: 1}})

	// Sheen scales the sheen colour: the weak ball must stay nearly dark.
	velvet := func(id string, x, sheen float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.SphereGeometry{Radius: 0.9, Segments: 48}, Position: scene.Vector3{X: x},
			Material: scene.StandardMaterial{Color: "#101010", Roughness: 0.9, Sheen: sheen, SheenColor: &[3]float64{1, 0, 0}, SheenRoughness: &rough}}
	}
	sheen := stage(dim, velvet("weak", -1.1, 0.15), velvet("full", 1.1, 1),
		scene.DirectionalLight{ID: "side", Color: "#ffffff", Intensity: 3, Direction: scene.Vector3{Y: -1, Z: -0.2}})

	webgpu := []string{"webgpu"}
	at := func(x, y int) image.Rectangle { return image.Rect(x-6, y-6, x+6, y+6) }
	like := func(name string, raster scene.Props, spots ...image.Rectangle) settingCase {
		// Samples keep arriving for as long as software rendering needs, so the
		// first picture that agrees with the rasterizer's counts.
		same := sameColours(24, spots...)
		check := func(without, with image.Image) error {
			before, after := meanColour(without, at(294, 214)), meanColour(with, at(294, 214))
			if after[1]-before[1] < 25 {
				return fmt.Errorf("the witness goes from %v to %v: no traced light reaches it, so the tracer has not drawn", before, after)
			}
			return same(without, with)
		}
		return settingCase{name: name, backends: webgpu, without: raster, with: traced(raster), check: check, moving: true}
	}
	runSettingCases(t, []settingCase{
		like("light-colours", lights, at(70, 120), at(160, 60), at(240, 90)),
		like("hemisphere-and-ambient", hemisphere, at(160, 100), at(160, 140)),
		like("material-colours", materials, at(88, 120), at(160, 120), at(232, 120)),
		like("instanced-meshes", instanced, at(160, 120), at(235, 120)),
		like("rect-area-light", rect, at(160, 90), at(40, 210)),
		like("environment-area-light", area, at(160, 90), at(40, 210)),
		like("decay-with-a-range", ranged, at(100, 120), at(70, 60), at(230, 120), at(160, 200)),
		like("rect-area-light-decay", fading, at(160, 90), at(60, 60), at(160, 190)),
		like("disk-and-tube", shapes, at(88, 100), at(40, 200), at(228, 70), at(200, 200)),
		like("environment-harmonics", harmonic, at(160, 95), at(135, 120), at(185, 120), at(160, 145)),
		like("spot-cone", spot, at(160, 120), at(190, 120), at(270, 120)),
		like("anisotropy", brushed, at(160, 60), at(160, 180), at(80, 120), at(240, 120), at(160, 120)),
		like("world-baked-mesh", baked, at(215, 120)),
		like("sheen-strength", sheen, at(103, 85), at(217, 85)),
		like("physical-sky", sky, at(30, 30), at(290, 40), at(160, 120)),
		{name: "gi-bounces-the-light-colour", backends: webgpu, without: bounce, with: gi, check: func(without, with image.Image) error {
			if err := addsRed(at(160, 175), at(100, 185), at(160, 110))(without, with); err != nil {
				return err
			}
			if green := meanColour(with, at(200, 150))[1]; green < 10 {
				return fmt.Errorf("the wall has %d of green, so the ledge's light has not reached it", green)
			}
			// Red light that arrives as green would spread evenly instead.
			if near, far := meanColour(with, at(200, 150))[1], meanColour(with, at(56, 150))[1]; near*10 < far*18 {
				return fmt.Errorf("the wall has %d of green near the plate and %d far from it, want 1.8 times as much near it", near, far)
			}
			return addsSmoothly(image.Rect(45, 60, 275, 158))(without, with)
		}, moving: true},
	})
}

// sameColours wants each spot to have the same mean colour in both pictures,
// within tolerance of 255 per channel.
func sameColours(tolerance int, spots ...image.Rectangle) func(a, b image.Image) error {
	return func(a, b image.Image) error {
		var wrong string
		for _, spot := range spots {
			want, got := meanColour(a, spot), meanColour(b, spot)
			for i := range want {
				if d := want[i] - got[i]; d > tolerance || d < -tolerance {
					wrong += fmt.Sprintf("at %v the rasterizer draws %v and the tracer %v; ", spot.Min, want, got)
					break
				}
			}
		}
		if wrong != "" {
			return fmt.Errorf("%s", wrong)
		}
		return nil
	}
}

// addsRed wants the feature to add light at each spot, and only the red of the
// one light in the scene.
func addsRed(spots ...image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		total := 0
		for _, spot := range spots {
			before, after := meanColour(without, spot), meanColour(with, spot)
			red, blue := after[0]-before[0], after[2]-before[2]
			if blue > 4 || red < -4 {
				return fmt.Errorf("at %v the colour goes from %v to %v, want only red added", spot.Min, before, after)
			}
			total += red
		}
		if total < 6 {
			return fmt.Errorf("bounced light adds %d of red over the spots, want at least 6", total)
		}
		return nil
	}
}

// addsSmoothly wants the light that the feature adds to a flat wall to have no
// edges: neighbours that differ by more than 8 of 255 draw the probe grid.
func addsSmoothly(wall image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		added := func(x, y int) [3]int {
			r0, g0, b0, _ := without.At(x, y).RGBA()
			r1, g1, b1, _ := with.At(x, y).RGBA()
			return [3]int{int(r1>>8) - int(r0>>8), int(g1>>8) - int(g0>>8), int(b1>>8) - int(b0>>8)}
		}
		for y := wall.Min.Y; y < wall.Max.Y; y++ {
			for x := wall.Min.X; x < wall.Max.X; x++ {
				here := added(x, y)
				for _, next := range [][3]int{added(x+1, y), added(x, y+1)} {
					for i := range here {
						if step := next[i] - here[i]; step > 8 || step < -8 {
							return fmt.Errorf("the added light jumps from %v to %v at (%d,%d)", here, next, x, y)
						}
					}
				}
			}
		}
		return nil
	}
}

func meanColour(img image.Image, spot image.Rectangle) [3]int {
	var sum [3]int
	n := 0
	for y := spot.Min.Y; y < spot.Max.Y; y++ {
		for x := spot.Min.X; x < spot.Max.X; x++ {
			r, g, b, _ := img.At(x, y).RGBA()
			sum[0], sum[1], sum[2] = sum[0]+int(r>>8), sum[1]+int(g>>8), sum[2]+int(b>>8)
			n++
		}
	}
	return [3]int{sum[0] / n, sum[1] / n, sum[2] / n}
}
