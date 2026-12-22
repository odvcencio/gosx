//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// brightens wants at least count pixels that gain more than by of 255 in the
// sum of their channels, and no more than a tenth as many that lose it.
func brightens(count, by int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		up, down := gains(without, with, by)
		if up < count || down > up/10 {
			return fmt.Errorf("%d pixels brighten and %d darken by more than %d, want at least %d brighter", up, down, by, count)
		}
		return nil
	}
}

func darkens(count, by int) func(without, with image.Image) error {
	return func(without, with image.Image) error { return brightens(count, by)(with, without) }
}

func gains(without, with image.Image, by int) (up, down int) {
	b := without.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			a, z := pixel8(without, x, y), pixel8(with, x, y)
			d := int(z[0]) + int(z[1]) + int(z[2]) - int(a[0]) - int(a[1]) - int(a[2])
			if d > by {
				up++
			} else if d < -by {
				down++
			}
		}
	}
	return up, down
}

// reddens wants the light it adds to be red.
func reddens(count int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		red := 0
		b := without.Bounds()
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				a, z := pixel8(without, x, y), pixel8(with, x, y)
				if int(z[0])-int(a[0]) > 20 && int(z[1])-int(a[1]) < 8 && int(z[2])-int(a[2]) < 8 {
					red++
				}
			}
		}
		if red < count {
			return fmt.Errorf("%d pixels gain red light only, want at least %d", red, count)
		}
		return nil
	}
}

// within checks only the part of the pictures inside r.
func within(r image.Rectangle, check func(without, with image.Image) error) func(without, with image.Image) error {
	type cropper interface {
		SubImage(image.Rectangle) image.Image
	}
	return func(without, with image.Image) error {
		return check(without.(cropper).SubImage(r), with.(cropper).SubImage(r))
	}
}

func samePicture(without, with image.Image) error {
	if n := differingPixels(without, with, 6); n > 100 {
		return fmt.Errorf("%d pixels change, want the same picture", n)
	}
	return nil
}

func TestScene3DLightSettings(t *testing.T) {
	// A ball over a floor, seen from above, under a dim sun.
	room := func(env scene.Environment, ball scene.Material, nodes ...scene.Node) scene.Props {
		env.AmbientColor, env.AmbientIntensity = "#ffffff", 0.1
		if ball == nil {
			ball = scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.6}
		}
		return scene.Props{
			Background:  "#101820",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 2, Z: 5}, Rotation: scene.Euler{X: -0.35}, FOV: 50, Near: 0.1, Far: 60},
			Environment: env,
			Graph: scene.NewGraph(append([]scene.Node{
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.15, Direction: scene.Vector3{X: -0.3, Y: -0.8, Z: -0.5}},
				scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 12, Height: 0.1, Depth: 12}, ReceiveShadow: true, Material: scene.StandardMaterial{Color: "#a0a0a0", Roughness: 0.7}, Position: scene.Vector3{Y: -1.05}},
				scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.6, Segments: 32}, CastShadow: true, Material: ball},
			}, nodes...)...),
		}
	}
	lit := func(nodes ...scene.Node) scene.Props { return room(scene.Environment{}, nil, nodes...) }
	area := func(change func(*scene.AreaLight)) scene.AreaLight {
		light := scene.AreaLight{Position: scene.Vector3{Y: 2}, Width: 1.5, Height: 1.5, Intensity: 3}
		if change != nil {
			change(&light)
		}
		return light
	}
	areas := func(ball scene.Material, lights ...scene.AreaLight) scene.Props {
		return room(scene.Environment{AreaLights: lights}, ball)
	}
	tube := func(change func(*scene.AreaLight)) scene.AreaLight {
		return area(func(l *scene.AreaLight) {
			l.Shape, l.Width, l.Height, l.Radius, l.Intensity = scene.AreaLightShapeTube, 2.5, 0, 0.05, 8
			l.Position = scene.Vector3{X: -1.8, Y: 0.6}
			if change != nil {
				change(l)
			}
		})
	}
	point := func(change func(*scene.PointLight)) scene.Props {
		light := scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: 5, Position: scene.Vector3{X: 1.5, Y: 1}}
		change(&light)
		return lit(light)
	}
	spot := func(change func(*scene.SpotLight)) scene.Props {
		light := scene.SpotLight{ID: "cone", Color: "#ffffff", Intensity: 5, Position: scene.Vector3{X: 1.5, Y: 2}, Direction: scene.Vector3{Y: -1}, Penumbra: 0.3}
		change(&light)
		return lit(light)
	}
	panel := func(change func(*scene.RectAreaLight)) scene.Props {
		light := scene.RectAreaLight{ID: "panel", Color: "#ffffff", Intensity: 4, Position: scene.Vector3{Y: 2}, Direction: scene.Vector3{Y: -1}, Width: 1.5, Height: 1.5}
		if change != nil {
			change(&light)
		}
		return lit(light)
	}
	strands := func() []scene.HairStrand {
		var out []scene.HairStrand
		for i := range 40 {
			x := -1.9 + 0.045*float64(i)
			out = append(out, scene.HairStrand{Points: []scene.Vector3{{X: x, Y: 1.4, Z: 0.5}, {X: x - 0.1, Y: 0.7, Z: 0.7}, {X: x, Y: 0, Z: 0.8}}, Widths: []float64{0.025, 0.02, 0.008}})
		}
		return out
	}
	// Terrain alone under the ball: a floor mesh would feed the light pass itself.
	terrain := func(lights ...scene.AreaLight) scene.Props {
		p := lit()
		p.Environment.AreaLights = lights
		p.Environment.Terrain = &scene.Terrain{
			Heightmap: scene.GenerateHeightmap(scene.TerrainNoise{Seed: 1, Columns: 65, Rows: 65}),
			Position:  scene.Vector3{Y: -0.95}, Width: 40, HeightScale: 0.01,
			Layers: []scene.TerrainLayer{{Color: "#909090", Roughness: 0.9}},
		}
		p.Graph = scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.15, Direction: scene.Vector3{X: -0.3, Y: -0.8, Z: -0.5}},
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.6, Segments: 32}, Material: scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.6}},
		)
		return p
	}
	metal := scene.StandardMaterial{Color: "#e0e0e0", Metalness: 1, Roughness: 0.3}
	waxy := scene.StandardMaterial{Color: "#c08070", Roughness: 0.12, Subsurface: 1}
	hairSSS := func(config scene.HairSSSConfig, ball scene.Material, lights ...scene.AreaLight) scene.Props {
		config.Enabled = true
		return room(scene.Environment{HairSSS: &config, AreaLights: lights}, ball)
	}
	// A sharp highlight shows the scattering.
	wax := func(config scene.HairSSSConfig) scene.Props {
		config.Enabled, config.ScatterRadius, config.SampleCount = true, 12, 15
		return room(scene.Environment{HairSSS: &config}, waxy,
			scene.DirectionalLight{ID: "key", Color: "#ffffff", Intensity: 4, Direction: scene.Vector3{X: -0.5, Y: -0.4, Z: -0.75}})
	}

	runSettingCases(t, []settingCase{
		// Point and spot lights.
		{name: "point-range-zero-is-no-limit", check: brightens(2000, 20),
			without: point(func(l *scene.PointLight) { l.Position, l.Decay, l.Range = scene.Vector3{Y: 7}, 0.8, 2 }),
			with:    point(func(l *scene.PointLight) { l.Position, l.Decay = scene.Vector3{Y: 7}, 0.8 })},
		{name: "point-decay-with-range", check: brightens(2000, 20),
			without: point(func(l *scene.PointLight) { l.Range = 30 }),
			with:    point(func(l *scene.PointLight) { l.Range, l.Decay = 30, 0.5 })},
		{name: "spot-decay-with-range", check: brightens(500, 20),
			without: spot(func(l *scene.SpotLight) { l.Range = 30 }),
			with:    spot(func(l *scene.SpotLight) { l.Range, l.Decay = 30, 0.5 })},
		// Rect-area lights.
		{name: "rect-range", check: darkens(1000, 20), without: panel(nil), with: panel(func(l *scene.RectAreaLight) { l.Range = 3.5 })},
		{name: "rect-decay", check: brightens(1000, 15), without: panel(nil), with: panel(func(l *scene.RectAreaLight) { l.Decay = scene.Zero })},
		{name: "rect-is-lit-once", check: samePicture, without: panel(nil), with: func() scene.Props {
			p := panel(nil)
			p.Environment.HairSSS = &scene.HairSSSConfig{Enabled: true}
			return p
		}()},
		// Area lights.
		{name: "area-light", check: brightens(3000, 20), without: areas(nil), with: areas(nil, area(nil))},
		{name: "area-disk-two-sided", check: brightens(1000, 15), without: areas(nil),
			with: areas(nil, area(func(l *scene.AreaLight) {
				l.Shape, l.Radius, l.Direction, l.TwoSided = scene.AreaLightShapeDisk, 0.8, scene.Vector3{Y: 1}, true
			}))},
		{name: "area-colour", check: reddens(2000), without: areas(nil), with: areas(nil, area(func(l *scene.AreaLight) { l.Color = "#f00" }))},
		{name: "area-tube-radius", check: brightens(1000, 15), without: areas(nil, tube(nil)), with: areas(nil, tube(func(l *scene.AreaLight) { l.Radius = 0.4 }))},
		{name: "area-tube-tangent", check: changesPixels(200, 8),
			without: areas(nil, tube(func(l *scene.AreaLight) { l.Tangent = scene.Vector3{Z: 1} })),
			with:    areas(nil, tube(func(l *scene.AreaLight) { l.Tangent = scene.Vector3{Y: 1} }))},
		{name: "area-shadow", check: darkens(300, 25), without: areas(nil, area(nil)), with: areas(nil, area(func(l *scene.AreaLight) { l.CastShadow = true }))},
		{name: "area-on-metal", check: within(image.Rect(141, 108, 179, 146), brightens(300, 300)), without: areas(metal), with: areas(metal, area(func(l *scene.AreaLight) {
			l.Position, l.Direction, l.Width, l.Height = scene.Vector3{Y: 1.2, Z: 2}, scene.Vector3{Y: -0.5, Z: -0.9}, 3, 3
		}))},
		{name: "area-on-terrain", check: brightens(3000, 20), without: terrain(), with: terrain(area(nil))},
		// HairSSS.
		{name: "hair-strands", check: changesPixels(500, 20), without: hairSSS(scene.HairSSSConfig{}, nil),
			with: hairSSS(scene.HairSSSConfig{Strands: strands(), HairMaterial: &scene.HairMaterial{Melanin: 0.2, SpecularScale: 3}}, nil)},
		{name: "ltc-area-lights-off", check: darkens(3000, 20), without: hairSSS(scene.HairSSSConfig{LTCAreaLights: true}, nil, area(nil)),
			with: hairSSS(scene.HairSSSConfig{HairMarschner: true}, nil, area(nil))},
		{name: "subsurface-off", backends: []string{"webgpu"}, check: changesPixels(15, 3),
			without: wax(scene.HairSSSConfig{Subsurface: true}),
			with:    wax(scene.HairSSSConfig{LTCAreaLights: true})},
	})
}
