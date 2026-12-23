//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/scene"
)

// lumaOf is the mean brightness of a rectangle of a picture, 0 to 255.
func lumaOf(img image.Image, r image.Rectangle) float64 {
	sum := 0.0
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			p := pixel8(img, x, y)
			sum += 0.2126*float64(p[0]) + 0.7152*float64(p[1]) + 0.0722*float64(p[2])
		}
	}
	return sum / float64(r.Dx()*r.Dy())
}

// occludes wants contact areas clearly darker while open floor keeps its light.
func occludes(without, with image.Image) error {
	darker := 0
	for y := 0; y < settingHeight; y++ {
		for x := 0; x < settingWidth; x++ {
			r := image.Rect(x, y, x+1, y+1)
			if lumaOf(without, r)-lumaOf(with, r) > 6 {
				darker++
			}
		}
	}
	open := image.Rect(10, 212, 70, 232)
	if d := lumaOf(without, open) - lumaOf(with, open); darker < 600 || d > 5 || d < -5 {
		return fmt.Errorf("%d pixels darken by more than 6 and open floor changes by %.1f; want at least 600 and at most 5", darker, d)
	}
	return nil
}

// brightens wants a rectangle brighter by at least by with the setting.
func brightens(r image.Rectangle, by float64) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		if d := lumaOf(with, r) - lumaOf(without, r); d < by {
			return fmt.Errorf("the area %v gets brighter by %.1f, want at least %.0f", r, d, by)
		}
		return nil
	}
}

func samePicture(without, with image.Image) error {
	if n := differingPixels(without, with, 3); n > 40 {
		return fmt.Errorf("%d pixels differ, want the same picture", n)
	}
	return nil
}

// TestScene3DPostSettings shows that post effect settings change the picture.
func TestScene3DPostSettings(t *testing.T) {
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.6, Z: 4}, Rotation: scene.Euler{X: -0.35}, FOV: 50, Near: 0.1, Far: 30}
	flat := func(color string, roughness, metalness float64) scene.StandardMaterial {
		return scene.StandardMaterial{Color: color, Roughness: roughness, Metalness: metalness}
	}
	box := func(id string, size [3]float64, at scene.Vector3, m scene.Material) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: size[0], Height: size[1], Depth: size[2]}, Position: at, Material: m}
	}
	// A floor, a back wall and two blocks: creases and contact areas to occlude,
	// lit mostly by ambient light, which is what occlusion dims.
	room := func(effects ...scene.PostEffect) scene.Props {
		return scene.Props{
			Background:  "#203048",
			Camera:      camera,
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
			// A post chain draws in linear light, so both pictures need the tone curve.
			PostFX: scene.PostFX{Effects: append(effects[:len(effects):len(effects)], scene.Tonemap{})},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.3, Direction: scene.Vector3{X: -0.3, Y: -0.7, Z: -0.6}},
				box("floor", [3]float64{8, 0.2, 6}, scene.Vector3{Y: -0.1}, flat("#c8c8c8", 0.9, 0)),
				box("wall", [3]float64{8, 3, 0.2}, scene.Vector3{Y: 1.5, Z: -1.2}, flat("#c8c8c8", 0.9, 0)),
				box("left", [3]float64{0.8, 0.8, 0.8}, scene.Vector3{X: -0.7, Y: 0.4, Z: -0.6}, flat("#c89060", 0.9, 0)),
				box("right", [3]float64{0.7, 1.3, 0.7}, scene.Vector3{X: 0.6, Y: 0.65, Z: -0.4}, flat("#6090c8", 0.9, 0)),
			),
		}
	}
	// A polished floor with a red block and a green ball standing on it.
	mirror := func(effects ...scene.PostEffect) scene.Props {
		p := room(effects...)
		p.Graph = scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: -0.3, Y: -0.7, Z: -0.6}},
			box("floor", [3]float64{8, 0.2, 8}, scene.Vector3{Y: -0.1}, flat("#404040", 0.08, 0.9)),
			box("red", [3]float64{0.9, 1.4, 0.3}, scene.Vector3{X: -0.6, Y: 0.7, Z: -0.5}, scene.StandardMaterial{Color: "#ff3020", Emissive: 1, Roughness: 1}),
			scene.Mesh{ID: "green", Geometry: scene.SphereGeometry{Radius: 0.45, Segments: 32}, Position: scene.Vector3{X: 0.7, Y: 0.45, Z: -0.2}, Material: scene.StandardMaterial{Color: "#20ff40", Emissive: 1, Roughness: 1}},
		)
		return p
	}
	// Three see-through panes that cross each other, so no draw order is right.
	panes := func(effects ...scene.PostEffect) scene.Props {
		pane := func(id, color string, turn float64) scene.Mesh {
			opacity := 0.5
			m := scene.StandardMaterial{Color: color, Roughness: 1, Emissive: 0.6, Opacity: &opacity, BlendMode: scene.BlendAlpha}
			mesh := box(id, [3]float64{2.4, 1.4, 0.04}, scene.Vector3{Y: 0.8}, m)
			mesh.Rotation = scene.Euler{Y: turn}
			return mesh
		}
		p := room(effects...)
		p.Graph = scene.NewGraph(
			box("floor", [3]float64{8, 0.2, 6}, scene.Vector3{Y: -0.1}, flat("#808080", 0.9, 0)),
			box("post", [3]float64{0.3, 1.8, 0.3}, scene.Vector3{X: -1.5, Y: 0.9}, flat("#ffffff", 0.9, 0)),
			pane("red", "#ff2020", 0.7), pane("green", "#20ff20", -0.7), pane("blue", "#2040ff", 0.05),
		)
		return p
	}
	// The light shines toward the camera from behind a pillar and there is no sky.
	backlit := func(effects ...scene.PostEffect) scene.Props {
		return scene.Props{
			Background: "#0c1018",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
			PostFX:     scene.PostFX{Effects: effects},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffd090", Intensity: 3, Direction: scene.Vector3{Y: -0.2, Z: 1}},
				box("pillar", [3]float64{0.3, 2.2, 0.3}, scene.Vector3{Y: 0.2}, flat("#808080", 0.9, 0)),
			),
		}
	}
	// A thin, very bright bar on a dark ground.
	lamp := func(optics scene.OpticsConfig) scene.Props {
		optics.Enabled, optics.ToneMapping = true, "agx"
		return scene.Props{
			Background:  "#080808",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
			Environment: scene.Environment{Optics: &optics, ToneMapping: "agx"},
			PostFX:      scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapAgX}}},
			Graph: scene.NewGraph(box("lamp", [3]float64{0.08, 0.9, 0.08}, scene.Vector3{},
				scene.StandardMaterial{Color: "#ff9040", Emissive: 12, Roughness: 1})),
		}
	}
	// A row of grey steps under even light, to read a tone curve from.
	steps := func(background string, env scene.Environment, effects ...scene.PostEffect) scene.Props {
		nodes := []scene.Node{}
		for i, grey := range []string{"#181818", "#404040", "#707070", "#a0a0a0", "#d0d0d0", "#ffffff"} {
			nodes = append(nodes, box("step"+grey, [3]float64{0.5, 1.6, 0.1}, scene.Vector3{X: float64(i)*0.55 - 1.38}, scene.StandardMaterial{Color: grey, Emissive: 1, Roughness: 1}))
		}
		return scene.Props{Background: background, Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
			Environment: env, PostFX: scene.PostFX{Effects: effects}, Graph: scene.NewGraph(nodes...)}
	}
	tonemap := func(effects ...scene.PostEffect) scene.Props {
		return steps("#101820", scene.Environment{}, effects...)
	}
	// Lines and a block, the content that used to switch temporal smoothing off.
	grid := func(effects ...scene.PostEffect) scene.Props {
		p := room(effects...)
		points := []scene.Vector3{}
		segments := [][2]int{}
		for i := 0; i <= 12; i++ {
			x := float64(i)*0.3 - 1.8
			points = append(points, scene.Vector3{X: x, Y: 0.02, Z: -1}, scene.Vector3{X: x * 0.5, Y: 1.4, Z: 0.3})
			segments = append(segments, [2]int{2 * i, 2*i + 1})
		}
		p.Graph = scene.NewGraph(
			scene.Mesh{ID: "lines", Geometry: scene.LinesGeometry{Points: points, Segments: segments}, Material: scene.FlatMaterial{Color: "#ffffff"}},
			box("block", [3]float64{0.8, 0.8, 0.8}, scene.Vector3{Y: 0.4, Z: -0.6}, scene.StandardMaterial{Color: "#d08040", Emissive: 0.5}),
		)
		return p
	}
	// A glossy ball and a particle system with its own shaders, which draw one
	// green triangle in the lower left corner.
	sparks := func(effects ...scene.PostEffect) scene.Props {
		material := &scene.CustomMaterial{
			VertexWGSL:   "@vertex fn vertexMain(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f { var c = array<vec2f, 3>(vec2f(-0.9, -0.9), vec2f(-0.6, -0.9), vec2f(-0.75, -0.6)); return vec4f(c[v % 3u], 0.0, 1.0); }",
			FragmentWGSL: "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(0.1, 0.8, 0.2, 1.0); }",
		}
		return scene.Props{
			Background: "#101418",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
			PostFX:     scene.PostFX{Effects: effects},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 8, Direction: scene.Vector3{Z: -1}},
				scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 48}, Material: flat("#202020", 0.25, 1)},
				scene.ComputeParticles{ID: "sparks", Count: 4, Emitter: scene.ParticleEmitter{Kind: "point", Lifetime: 2},
					Material: scene.ParticleMaterial{Color: "#ffffff", Size: 0.1}, RenderMaterial: material},
			),
		}
	}

	ambient := scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.2}
	sun := image.Rect(120, 96, 150, 126)
	below := image.Rect(106, 124, 146, 140)  // the floor right under the red box
	beside := image.Rect(174, 112, 190, 128) // the black of the ball, right of its highlight
	cases := []settingCase{
		{name: "gtao", without: room(), with: room(scene.GTAO{Radius: 24, Intensity: 1.6}), check: occludes, moving: true},
		{name: "ssao", without: room(), with: room(scene.SSAO{Radius: 24, Intensity: 1.6}), check: occludes, moving: true},
		{name: "ssao-indirect-strength", without: room(scene.SSAO{Radius: 24, Intensity: 1.6, IndirectStrength: 0.15}),
			with: room(scene.SSAO{Radius: 24, Intensity: 1.6}), check: changesPixels(600, 6), moving: true},
		{name: "ssao-slices-steps", without: room(scene.SSAO{Radius: 24, Intensity: 1.6, Slices: 1, Steps: 2, BilateralBlur: scene.Zero}),
			with: room(scene.SSAO{Radius: 24, Intensity: 1.6, Slices: 8, Steps: 12}), check: changesPixels(300, 4), moving: true},
		{name: "ssr", without: mirror(), with: mirror(scene.SSR{Thickness: 0.5, Intensity: 2}), check: brightens(below, 8)},
		{name: "wboit", without: panes(), with: panes(scene.WBOIT{}), check: changesPixels(2000, 8)},
		{name: "wboit-opacity", without: panes(scene.WBOIT{}), with: panes(scene.WBOIT{Opacity: 0.3}), check: changesPixels(2000, 8)},
		{name: "glare", without: lamp(scene.OpticsConfig{}), with: lamp(scene.OpticsConfig{Glare: true, GlareStrength: 1.5, AnamorphicGlare: 1}), check: changesPixels(200, 6)},
		{name: "glare-anamorphic", without: lamp(scene.OpticsConfig{Glare: true, GlareStrength: 1.5}),
			with: lamp(scene.OpticsConfig{Glare: true, GlareStrength: 1.5, AnamorphicGlare: 8, ChromaticGlare: 1}), check: changesPixels(200, 6)},
		{name: "gt-default-contrast", without: tonemap(scene.Tonemap{Mode: scene.TonemapGT, Contrast: 1}), with: tonemap(scene.Tonemap{Mode: scene.TonemapGT}), check: samePicture},
		// An environment with any setting drops the default light, so both name one.
		{name: "gt-environment", without: steps("#101820", ambient, scene.Tonemap{Mode: scene.TonemapGT, Contrast: 1}),
			with: steps("#101820", scene.Environment{AmbientColor: ambient.AmbientColor, AmbientIntensity: ambient.AmbientIntensity, ToneMapping: "gt"}), check: samePicture},
		{name: "grade-to-grey", without: room(scene.ColorGrade{}), with: room(scene.ColorGrade{Saturation: scene.Zero}), check: changesPixels(500, 8)},
		{name: "taa-with-lines", without: grid(scene.FXAA{}), with: grid(scene.TAA{}), check: changesPixels(100, 4), moving: true},
		{name: "specular-bloom-with-particles", backends: []string{"webgpu"}, without: sparks(scene.Tonemap{}),
			with: sparks(scene.Bloom{Source: scene.BloomSourceSpecular, Threshold: 0.3, Strength: 3, Radius: 8}, scene.Tonemap{}), check: brightens(beside, 3)},
	}
	// A constrained device, such as the software renderer, draws no god rays.
	if gpuRunnerAvailable() {
		cases = append(cases, settingCase{name: "godrays-no-sky", without: backlit(), with: backlit(scene.GodRays{Intensity: 1.5}), check: brightens(sun, 8)})
	}
	runSettingCases(t, cases)
}
