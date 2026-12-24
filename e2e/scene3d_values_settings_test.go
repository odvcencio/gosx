//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestScene3DValueSettings checks that authored numbers, zeros included, reach
// the picture, and that unset ones keep their documented defaults.
func TestScene3DValueSettings(t *testing.T) {
	webgpu := []string{"webgpu"}
	zero := scene.Zero

	// A ball on a floor, one sun.
	ball := func(change ...func(*scene.Props, *scene.StandardMaterial, *scene.DirectionalLight)) scene.Props {
		material := scene.StandardMaterial{Color: "#d0b090", Roughness: 0.5}
		sun := scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.5, Y: -0.7, Z: -0.5}}
		p := scene.Props{
			Background:  "#101820",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 0.6, Z: 5}, FOV: 45, Near: 0.1, Far: 50},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15},
		}
		for _, f := range change {
			f(&p, &material, &sun)
		}
		p.Graph = scene.NewGraph(sun,
			scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 48}, Material: material, CastShadow: true},
			scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 6, Height: 0.1, Depth: 6}, Position: scene.Vector3{Y: -1.1},
				Material: scene.StandardMaterial{Color: "#808890", Roughness: 0.9}, ReceiveShadow: true})
		return p
	}
	type change = func(*scene.Props, *scene.StandardMaterial, *scene.DirectionalLight)
	environment := func(set func(*scene.Environment)) change {
		return func(p *scene.Props, _ *scene.StandardMaterial, _ *scene.DirectionalLight) { set(&p.Environment) }
	}
	sunlight := func(set func(*scene.DirectionalLight)) change {
		return func(_ *scene.Props, _ *scene.StandardMaterial, l *scene.DirectionalLight) { set(l) }
	}
	surface := func(set func(*scene.StandardMaterial)) change {
		return func(_ *scene.Props, m *scene.StandardMaterial, _ *scene.DirectionalLight) { set(m) }
	}
	props := func(set func(*scene.Props)) change {
		return func(p *scene.Props, _ *scene.StandardMaterial, _ *scene.DirectionalLight) { set(p) }
	}
	dim := sunlight(func(l *scene.DirectionalLight) { l.Intensity = 0.4 })

	// One lamp far enough away that its old cap of 6 left the ball nearly dark.
	lamp := func(intensity float64) scene.Props {
		p := ball(sunlight(func(l *scene.DirectionalLight) { l.Intensity = zero }))
		p.Graph.Nodes = append(p.Graph.Nodes, scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: intensity,
			Position: scene.Vector3{X: 2, Y: 3, Z: 3}, Range: 20, Decay: 2})
		return p
	}
	shadows := func(size int, bias float64) scene.Props {
		return ball(sunlight(func(l *scene.DirectionalLight) { l.CastShadow, l.ShadowSize, l.ShadowBias = true, size, bias }))
	}

	// A spot or point light over the ball, the sun off.
	lit := func(lamp scene.Node, atlas bool) scene.Props {
		p := ball(sunlight(func(l *scene.DirectionalLight) { l.Intensity = zero }))
		p.Shadows.Atlas = atlas
		p.Graph.Nodes = append(p.Graph.Nodes, lamp)
		return p
	}
	spot := func(cast bool) scene.Props {
		return lit(scene.SpotLight{ID: "spot", Color: "#ffffff", Intensity: 60, Position: scene.Vector3{X: 2.5, Y: 3, Z: 1},
			Direction: scene.Vector3{X: -2.5, Y: -3.5, Z: -1}, Angle: 0.7, Range: 14, CastShadow: cast}, false)
	}
	point := func(cast bool) scene.Props {
		return lit(scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: 60, Position: scene.Vector3{X: 2.5, Y: 3, Z: 1},
			Range: 14, CastShadow: cast}, true)
	}

	// From straight above, a camera whose Z is 0 must not be moved to 6.
	above := func(z float64) scene.Props {
		p := ball()
		p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 7, Z: z}, Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 45, Near: 0.1, Far: 50}
		return p
	}

	solid := func(material scene.Material) scene.Props {
		return scene.Props{
			Background: "#101820",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 5}, FOV: 45, Near: 0.1, Far: 50},
			Graph: scene.NewGraph(
				scene.Mesh{ID: "box", Geometry: scene.CubeGeometry{Size: 1.6}, Position: scene.Vector3{X: -1}, Rotation: scene.Euler{X: 0.4, Y: 0.6}, Material: material},
				scene.Mesh{ID: "line", Geometry: scene.LinesGeometry{Points: []scene.Vector3{{X: 0.4, Y: -1}, {X: 1.2, Y: 1}, {X: 2, Y: -1}}, Segments: [][2]int{{0, 1}, {1, 2}}}, Material: scene.FlatMaterial{Color: "#40ff80"}},
			),
		}
	}

	lamplit := func(material scene.Material) scene.Props {
		p := solid(material)
		p.Environment = scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.25}
		return p
	}

	floorSeenFromAbove := func(shadow *scene.ContactShadowOptions) scene.Props {
		p := scene.Props{
			Background:         "#101820",
			OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vector3{Y: 5, Z: zero}, Rotation: scene.Euler{X: -math.Pi / 2}, Near: 0.1, Far: 20},
			Environment:        scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		}
		nodes := []scene.Node{scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 7, Height: 0.1, Depth: 5}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 1}}}
		if shadow != nil {
			nodes = append(nodes, scene.ContactShadow(*shadow))
		}
		p.Graph = scene.NewGraph(nodes...)
		return p
	}

	// A fountain that only its forces and end values shape.
	fountain := func(lifetime float64, material scene.ParticleMaterial, forces ...scene.ParticleForce) scene.Props {
		material.Color = "#ffffff"
		return scene.Props{
			Background: "#000000",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 45, Near: 0.1, Far: 50},
			Graph: scene.NewGraph(scene.ComputeParticles{ID: "spray", Count: 120, Material: material, Forces: forces,
				Emitter: scene.ParticleEmitter{Kind: "sphere", Radius: 1.2, Rate: 120 / lifetime, Lifetime: lifetime}}),
		}
	}

	water := func(light scene.Vector3) scene.Props {
		return scene.Props{
			Background: "#101820",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.2, Z: 2.4}, Rotation: scene.Euler{X: -0.75}, FOV: 50, Near: 0.1, Far: 30},
			Graph:      scene.NewGraph(scene.WaterSystem{ID: "pool", Resolution: 128, PoolWidth: 1, PoolHeight: 1, PoolLength: 1, SeedDrops: -1, LightDirection: light}),
		}
	}

	var picture bytes.Buffer
	yellow := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	for i := range 64 {
		yellow.Set(i%8, i/8, color.NRGBA{R: 255, G: 230, A: 255})
	}
	if err := png.Encode(&picture, yellow); err != nil {
		t.Fatal(err)
	}
	square := "data:image/png;base64," + base64.StdEncoding.EncodeToString(picture.Bytes())
	overlays := func(nodes ...scene.Node) scene.Props {
		p := solid(scene.FlatMaterial{Color: "#303840"})
		// Something for the canvas to draw, behind the overlays.
		p.Graph = scene.NewGraph(append(nodes, scene.Mesh{ID: "back", Geometry: scene.CubeGeometry{Size: 0.4}, Position: scene.Vector3{Z: -3}, Material: scene.FlatMaterial{Color: "#303840"}})...)
		return p
	}
	boxes := func(anchor, spriteOpacity, htmlOpacity float64) scene.Props {
		return overlays(
			scene.Sprite{ID: "sprite", Src: square, Width: 0.8, Height: 0.8, AnchorX: anchor, AnchorY: anchor, Opacity: spriteOpacity},
			scene.HTML{ID: "html", Markup: `<div style="width:48px;height:30px;background:#00ff00"></div>`, Position: scene.Vector3{X: 1.5}, Width: 0.8, Height: 0.5, AnchorX: anchor, AnchorY: anchor, Opacity: htmlOpacity},
		)
	}
	label := func(anchor float64) scene.Props {
		return overlays(scene.Label{ID: "label", Text: "LABEL", Position: scene.Vector3{X: -1.5}, Background: "#ff00ff", Color: "#ff00ff", AnchorX: anchor, AnchorY: anchor, OffsetY: anchor})
	}

	// A floor under an area light, on WebGPU.
	panel := func(position scene.Vector3, intensity float64) scene.Props {
		yes := true
		p := ball(sunlight(func(l *scene.DirectionalLight) { l.Intensity = zero }))
		p.PreferWebGPU = &yes
		p.HairSSS = &scene.HairSSSConfig{Enabled: true, LTCAreaLights: true}
		p.AreaLights = []scene.AreaLight{{ID: "panel", Position: position, Direction: scene.Vector3{Y: -1}, Intensity: intensity, Width: 2, Height: 2, Color: "#ffd9b3"}}
		p.Environment.HairSSS, p.Environment.AreaLights = p.HairSSS, p.AreaLights
		// The ball stands aside, clear of a panel at the origin.
		for i, node := range p.Graph.Nodes {
			if mesh, ok := node.(scene.Mesh); ok && mesh.ID == "ball" {
				mesh.Position.X = -2
				p.Graph.Nodes[i] = mesh
			}
		}
		return p
	}

	fog := func(config scene.VolumetricFogConfig) scene.Props {
		// The floor of the fog lies far below, so its thinning with height shows.
		config.Enabled, config.BaseDensity, config.BaseHeight = true, 0.12, -20
		return ball(environment(func(e *scene.Environment) { e.VolumetricFog = &config }))
	}

	day := func(set ...func(*scene.Environment)) scene.Props {
		p := ball(environment(func(e *scene.Environment) {
			for _, f := range set {
				f(e)
			}
		}))
		p.DayCycle = &scene.DayCycle{InitialHour: 12, SunLightID: "sun", DurationSeconds: 86400}
		return p
	}

	physical := func(e *scene.Environment) { e.Sky = &scene.Sky{Mode: "physical"} }

	// Red from +X, blue from above: constant and first band only.
	harmonics := [][3]float64{{1.2, 1.2, 1.2}, {0, 0, 1.6}, {0, 0, 0}, {1.6, 0, 0}, {}, {}, {}, {}, {}}

	runSettingCases(t, []settingCase{
		{name: "light-above-6", without: lamp(6), with: lamp(60), check: brighterBy(8)},
		{name: "light-zero", without: ball(sunlight(func(l *scene.DirectionalLight) { l.Intensity = 0 })), with: ball(sunlight(func(l *scene.DirectionalLight) { l.Intensity = zero })), check: darkerBy(8)},
		{name: "shadow-defaults", without: shadows(256, 0.005), with: shadows(0, 0), check: samePicture},
		{name: "spot-shadow-unset", without: spot(false), with: spot(true), check: castsShadow},
		{name: "point-shadow-unset", without: point(false), with: point(true), check: castsShadow},
		// A flat material shows its authored colour, whatever lights the scene.
		{name: "flat-material-unlit", without: lamplit(scene.MatteMaterial{Color: "#e08040"}), with: lamplit(scene.FlatMaterial{Color: "#e08040"}), check: authoredColour},
		{name: "environment-above-4", without: ball(dim, environment(func(e *scene.Environment) { e.AmbientColor, e.AmbientIntensity = "#404040", 4 })),
			with: ball(dim, environment(func(e *scene.Environment) { e.AmbientColor, e.AmbientIntensity = "#404040", 9 })), check: brighterBy(8)},
		{name: "mirror-roughness", without: ball(surface(func(m *scene.StandardMaterial) { m.Roughness, m.Metalness = 0, 1 })),
			with: ball(surface(func(m *scene.StandardMaterial) { m.Roughness, m.Metalness = zero, 1 }))},
		{name: "camera-z-zero", without: above(zero), with: above(0), check: samePicture},
		{name: "orthographic-empty", without: ball(props(func(p *scene.Props) { p.Camera = scene.PerspectiveCamera{} })),
			with: ball(props(func(p *scene.Props) {
				p.Camera, p.OrthographicCamera = scene.PerspectiveCamera{}, &scene.OrthographicCamera{}
			}))},
		{name: "pointer-effects", without: ball(), with: ball(props(func(p *scene.Props) { p.PostFX.Effects = []scene.PostEffect{&scene.Vignette{Intensity: 1}} })), check: darkerBy(2)},
		{name: "surface-presets-solid", without: solid(scene.FlatMaterial{Color: "#e08040", Wireframe: scene.Bool(true)}), with: solid(scene.FlatMaterial{Color: "#e08040"}), check: changesPixels(3000, 40)},
		{name: "contact-shadow-unset", without: floorSeenFromAbove(nil), with: floorSeenFromAbove(&scene.ContactShadowOptions{Width: 4, Depth: 4}), check: softShadow},
		{name: "particles-gravity", without: fountain(2, scene.ParticleMaterial{Size: 0.08}), with: fountain(2, scene.ParticleMaterial{Size: 0.08}, scene.ParticleForce{Kind: "gravity", Strength: 1.5}), moving: true, check: falls},
		// A short life mixes all ages by the first picture.
		{name: "particles-end-unset", without: fountain(0.15, scene.ParticleMaterial{Size: 9, SizeEnd: 1}), with: fountain(0.15, scene.ParticleMaterial{Size: 9}), moving: true, check: moreLit},
		{name: "particles-end-zero", without: fountain(0.15, scene.ParticleMaterial{Size: 9}), with: fountain(0.15, scene.ParticleMaterial{Size: 9, SizeEnd: zero, OpacityEnd: zero}), moving: true, check: lessLit},
		{name: "overlay-anchor-zero", without: boxes(0, 0, 0), with: boxes(zero, 0, 0), check: movesRightAndDown("sprite", "html")},
		{name: "overlay-opacity-zero", without: boxes(0, 0, 0), with: boxes(0, zero, zero), check: hidden("sprite", "html")},
		// The label is one DOM element on both backends. In software rendering a
		// WebGPU page with a Label does not draw at all, so it is checked here on
		// WebGL2 only.
		{name: "label-anchor-zero", backends: []string{"webgl"}, without: label(0), with: label(zero), check: movesRightAndDown("label")},
		{name: "area-light-origin", backends: webgpu, without: panel(scene.Vector3{Y: 2}, 4), with: panel(scene.Vector3{}, 4)},
		{name: "area-light-zero", backends: webgpu, without: panel(scene.Vector3{Y: 2}, 0), with: panel(scene.Vector3{Y: 2}, zero), check: darkerBy(3)},
		{name: "fog-even-height", backends: webgpu, without: fog(scene.VolumetricFogConfig{}), with: fog(scene.VolumetricFogConfig{HeightFalloff: zero})},
		{name: "fog-scatters-evenly", backends: webgpu, without: fog(scene.VolumetricFogConfig{}), with: fog(scene.VolumetricFogConfig{Anisotropy: zero})},
		{name: "day-cycle-without-sky", without: ball(), with: day()},
		// A physical sky: there the day also drives the fog colour.
		{name: "day-cycle-keeps-authored", without: day(physical), with: day(physical, func(e *scene.Environment) { e.FogColor, e.FogDensity = "#ff2000", 0.12 }), check: redder},
		{name: "environment-harmonics", without: ball(dim), with: ball(dim, environment(func(e *scene.Environment) { e.IBL.SphericalHarmonics = harmonics })), check: redRightBlueTop},
		// All zero, they add no light and must not take the ambient light away.
		{name: "environment-harmonics-zero", without: ball(dim), with: ball(dim, environment(func(e *scene.Environment) { e.IBL.SphericalHarmonics = make([][3]float64, 9) })), check: samePicture},
		// The studio's page does not carry the WebGL2 water chunk. The water case
		// is last: in software rendering the scene after it can lose WebGPU.
		{name: "water-light-above", backends: webgpu, without: water(scene.Vector3{X: zero, Y: 1, Z: zero}), with: water(scene.Vector3{Y: 1}), check: samePicture},
	})
}

// meanOf averages a value over the picture.
func meanOf(img image.Image, value func(p [3]int) float64) float64 {
	b := img.Bounds()
	sum := 0.0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			sum += value(pixel8(img, x, y))
		}
	}
	return sum / float64(b.Dx()*b.Dy())
}

func brightness(p [3]int) float64 { return float64(p[0]+p[1]+p[2]) / 3 }

func brighterBy(by float64) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		if a, b := meanOf(without, brightness), meanOf(with, brightness); b < a+by {
			return fmt.Errorf("mean brightness %.1f to %.1f, want %.0f more", a, b, by)
		}
		return nil
	}
}

func darkerBy(by float64) func(without, with image.Image) error {
	return func(without, with image.Image) error { return brighterBy(by)(with, without) }
}

// softShadow wants a dark centre that fades out before the plane's edge.
func softShadow(without, with image.Image) error {
	b := with.Bounds()
	cx, cy := b.Dx()/2, b.Dy()/2
	// The view is 6 units tall, so the 4 unit plane ends 2/6 of it from the centre.
	drop := func(dy int) float64 {
		return brightness(pixel8(without, cx, cy+dy)) - brightness(pixel8(with, cx, cy+dy))
	}
	edge := b.Dy()/3 - 3
	if centre, rim := drop(0), drop(edge); centre < 20 || rim > 6 {
		return fmt.Errorf("the floor darkens by %.0f at the centre and %.0f near the plane's edge, want a soft shadow", centre, rim)
	}
	return nil
}

// centre returns the mean position and the number of the pixels that match.
func centreOf(img image.Image, match func(p [3]int) bool) (x, y float64, n int) {
	b := img.Bounds()
	for py := b.Min.Y; py < b.Max.Y; py++ {
		for px := b.Min.X; px < b.Max.X; px++ {
			if match(pixel8(img, px, py)) {
				x, y, n = x+float64(px), y+float64(py), n+1
			}
		}
	}
	if n > 0 {
		x, y = x/float64(n), y/float64(n)
	}
	return x, y, n
}

func litPixel(p [3]int) bool { return p[0]+p[1]+p[2] > 90 }

func falls(without, with image.Image) error {
	_, a, n := centreOf(without, litPixel)
	_, b, m := centreOf(with, litPixel)
	if n == 0 || m == 0 || b < a+15 {
		return fmt.Errorf("the particles' mean height moves from row %.0f to %.0f (%d, %d pixels), want them lower", a, b, n, m)
	}
	return nil
}

func moreLit(without, with image.Image) error { return lessLit(with, without) }

func lessLit(without, with image.Image) error {
	_, _, n := centreOf(without, litPixel)
	_, _, m := centreOf(with, litPixel)
	if m == 0 || m > n*8/10 {
		return fmt.Errorf("lit pixels go from %d to %d, want clearly fewer", n, m)
	}
	return nil
}

var overlayColors = map[string]func(p [3]int) bool{
	"label":  func(p [3]int) bool { return p[0] > 200 && p[1] < 80 && p[2] > 200 },
	"sprite": func(p [3]int) bool { return p[0] > 200 && p[1] > 180 && p[2] < 80 },
	"html":   func(p [3]int) bool { return p[0] < 80 && p[1] > 200 && p[2] < 80 },
}

// An anchor of 0 puts the top left corner on the point.
func movesRightAndDown(names ...string) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for _, name := range names {
			x0, y0, n := centreOf(without, overlayColors[name])
			x1, y1, m := centreOf(with, overlayColors[name])
			if n == 0 || m == 0 || x1 < x0+5 || y1 < y0+5 {
				return fmt.Errorf("the %s is at %.0f,%.0f (%d pixels) and then %.0f,%.0f (%d), want it right and down", name, x0, y0, n, x1, y1, m)
			}
		}
		return nil
	}
}

func hidden(names ...string) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for _, name := range names {
			_, _, n := centreOf(without, overlayColors[name])
			_, _, m := centreOf(with, overlayColors[name])
			if n == 0 || m > 0 {
				return fmt.Errorf("the %s covers %d then %d pixels, want it gone", name, n, m)
			}
		}
		return nil
	}
}

func redder(without, with image.Image) error {
	warmth := func(p [3]int) float64 { return float64(p[0] - p[2]) }
	if a, b := meanOf(without, warmth), meanOf(with, warmth); b < a+10 {
		return fmt.Errorf("red over blue goes from %.1f to %.1f, want the authored red fog", a, b)
	}
	return nil
}

// redRightBlueTop looks at the ball, which the raised camera sees 35 pixels
// below the middle.
func redRightBlueTop(without, with image.Image) error {
	b := with.Bounds()
	cx, cy := b.Dx()/2, b.Dy()/2+35
	gain := func(x, y, channel int) int { return pixel8(with, x, y)[channel] - pixel8(without, x, y)[channel] }
	right, left := gain(cx+35, cy, 0), gain(cx-35, cy, 0)
	top, bottom := gain(cx, cy-35, 2), gain(cx, cy+35, 2)
	if right < left+15 || top < bottom+15 {
		return fmt.Errorf("red rises by %d right and %d left, blue by %d on top and %d below; want red from the right and blue from above", right, left, top, bottom)
	}
	return nil
}

// castsShadow wants one patch of the floor darker, solid up to the ball, and
// nothing else changed: stripes of self-shadowing would darken most of it, and
// too large a bias leaves only a crescent.
func castsShadow(without, with image.Image) error {
	b := with.Bounds()
	darker := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if brightness(pixel8(without, x, y))-brightness(pixel8(with, x, y)) > 8 {
				darker++
			}
		}
	}
	if darker < 500 || darker > 12000 {
		return fmt.Errorf("%d pixels are darker with CastShadow, want one shadow of 500 to 12000", darker)
	}
	if drop := brightness(pixel8(without, 110, 225)) - brightness(pixel8(with, 110, 225)); drop < 30 {
		return fmt.Errorf("the floor behind the ball darkens by %.0f, want it in the shadow", drop)
	}
	return nil
}

// authoredColour looks at the middle of the left box, which must show #e08040.
func authoredColour(_, with image.Image) error {
	got := pixel8(with, 102, 120)
	for i, want := range [3]int{0xe0, 0x80, 0x40} {
		if got[i] < want-4 || got[i] > want+4 {
			return fmt.Errorf("the flat box is %v, want the authored 224 128 64", got)
		}
	}
	return nil
}
