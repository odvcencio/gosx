//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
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

// glows wants light around the bar in the middle and the corner unchanged.
func glows(without, with image.Image) error {
	corner := image.Rect(4, 4, 40, 40)
	if d := lumaOf(with, corner) - lumaOf(without, corner); d > 3 || d < -3 {
		return fmt.Errorf("the empty corner changes by %.1f, want the same background", d)
	}
	return brightens(image.Rect(166, 90, 172, 150), 6)(without, with)
}

// streaks wants one unbroken band of light from the bar outwards, not copies of
// the bar with dark gaps between them.
func streaks(without, with image.Image) error {
	ground := lumaOf(without, image.Rect(4, 4, 40, 40))
	for x := 166; x < 200; x++ {
		if d := lumaOf(with, image.Rect(x, 100, x+1, 140)) - ground; d < 6 {
			return fmt.Errorf("column %d is only %.1f brighter than the background, want an unbroken streak", x, d)
		}
	}
	return nil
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
	// The same bar in a scene that lists no post effects, so only the glare
	// makes the renderer draw through a post chain.
	bare := func(optics scene.OpticsConfig) scene.Props {
		p := lamp(optics)
		// Either of these would add a tone mapping pass of its own.
		p.PostFX, p.Environment.ToneMapping = scene.PostFX{}, ""
		return p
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
	// A glossy ball with particles inside it, out of sight, under specular bloom.
	// Particles with their own shaders draw one green triangle in the lower left.
	const (
		sparkVertex   = "@vertex fn vertexMain(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f { var c = array<vec2f, 3>(vec2f(-0.9, -0.9), vec2f(-0.6, -0.9), vec2f(-0.75, -0.6)); return vec4f(c[v % 3u], 0.0, 1.0); }"
		sparkFragment = "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(0.1, 0.8, 0.2, 1.0); }"
	)
	sparks := func(material *scene.CustomMaterial, sprite scene.ParticleMaterial, effects ...scene.PostEffect) scene.Props {
		return scene.Props{
			Background: "#101418",
			Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
			PostFX:     scene.PostFX{Effects: effects},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 8, Direction: scene.Vector3{Z: -1}},
				scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 48}, Material: flat("#202020", 0.25, 1)},
				scene.ComputeParticles{ID: "sparks", Count: 4, Emitter: scene.ParticleEmitter{Kind: "point", Lifetime: 2},
					Material: sprite, RenderMaterial: material},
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
		{name: "glare-no-postfx", without: bare(scene.OpticsConfig{}), with: bare(scene.OpticsConfig{Glare: true, GlareStrength: 1.5}), check: glows},
		{name: "glare-streak", without: lamp(scene.OpticsConfig{Glare: true, GlareStrength: 1.5}),
			with: lamp(scene.OpticsConfig{Glare: true, GlareStrength: 1.5, AnamorphicGlare: 8}), check: streaks},
		{name: "gt-default-contrast", without: tonemap(scene.Tonemap{Mode: scene.TonemapGT, Contrast: 1}), with: tonemap(scene.Tonemap{Mode: scene.TonemapGT}), check: samePicture},
		// An environment with any setting drops the default light, so both name one.
		{name: "gt-environment", without: steps("#101820", ambient, scene.Tonemap{Mode: scene.TonemapGT, Contrast: 1}),
			with: steps("#101820", scene.Environment{AmbientColor: ambient.AmbientColor, AmbientIntensity: ambient.AmbientIntensity, ToneMapping: "gt"}), check: samePicture},
		{name: "grade-to-grey", without: room(scene.ColorGrade{}), with: room(scene.ColorGrade{Saturation: scene.Zero}), check: changesPixels(500, 8)},
		{name: "taa-with-lines", without: grid(scene.FXAA{}), with: grid(scene.TAA{}), check: changesPixels(100, 4), moving: true},
	}
	// Every way particles can be drawn: their own shaders, the built-in sprite
	// (also in place of shaders that are incomplete or do not compile), and soft
	// sprites, which have a pass of their own.
	plain := scene.ParticleMaterial{Color: "#ffffff", Size: 0.1}
	for name, c := range map[string]struct {
		material *scene.CustomMaterial
		sprite   scene.ParticleMaterial
	}{
		"own-shaders":   {&scene.CustomMaterial{VertexWGSL: sparkVertex, FragmentWGSL: sparkFragment}, plain},
		"fragment-only": {&scene.CustomMaterial{FragmentWGSL: sparkFragment}, plain},
		"broken-shader": {&scene.CustomMaterial{VertexWGSL: sparkVertex, FragmentWGSL: "@fragment fn fragmentMain() -> nothing"}, plain},
		"built-in":      {nil, plain},
		"soft":          {nil, scene.ParticleMaterial{Color: "#ffffff", Size: 0.1, BlendMode: scene.BlendAlpha, SoftDistance: 0.5}},
	} {
		cases = append(cases, settingCase{name: "specular-bloom-particles-" + name, backends: []string{"webgpu"},
			without: sparks(c.material, c.sprite, scene.Tonemap{}),
			with:    sparks(c.material, c.sprite, scene.Bloom{Source: scene.BloomSourceSpecular, Threshold: 0.3, Strength: 3, Radius: 8}, scene.Tonemap{}),
			check:   brightens(beside, 3)})
	}
	// A constrained device, such as the software renderer, draws no god rays.
	if gpuRunnerAvailable() {
		cases = append(cases, settingCase{name: "godrays-no-sky", without: backlit(), with: backlit(scene.GodRays{Intensity: 1.5}), check: brightens(sun, 8)})
	}
	runSettingCases(t, cases)
}

// TestScene3DPostSettingsLive switches effects on with a command, in a served
// page whose scene did not declare them and so does not list their chunk.
func TestScene3DPostSettingsLive(t *testing.T) {
	yes, no, half := true, false, 0.5
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.6, Z: 4}, Rotation: scene.Euler{X: -0.35}, FOV: 50, Near: 0.1, Far: 30}
	box := func(id string, size [3]float64, at scene.Vector3, turn float64, m scene.Material) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: size[0], Height: size[1], Depth: size[2]}, Position: at, Rotation: scene.Euler{Y: turn}, Material: m}
	}
	props := func(env scene.Environment, effects []scene.PostEffect, nodes ...scene.Node) scene.Props {
		return scene.Props{Width: settingWidth, Height: settingHeight, Background: "#203048", Camera: camera, Environment: env,
			PostFX: scene.PostFX{Effects: effects}, Graph: scene.NewGraph(nodes...),
			ForceWebGL: &yes, RequireWebGL: &yes, AutoRotate: &no, AdaptiveQuality: &no}
	}
	pane := func(id, color string, turn float64) scene.Mesh {
		return box(id, [3]float64{2.4, 1.4, 0.04}, scene.Vector3{Y: 0.8}, turn,
			scene.StandardMaterial{Color: color, Roughness: 1, Emissive: 0.6, Opacity: &half, BlendMode: scene.BlendAlpha})
	}
	panes := func(effects ...scene.PostEffect) scene.Props {
		return props(scene.Environment{}, append(effects, scene.Tonemap{}), pane("red", "#ff2020", 0.7), pane("green", "#20ff20", -0.7), pane("blue", "#2040ff", 0.05))
	}
	mirror := func(effects ...scene.PostEffect) scene.Props {
		return props(scene.Environment{}, append(effects, scene.Tonemap{}),
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: -0.3, Y: -0.7, Z: -0.6}},
			box("floor", [3]float64{8, 0.2, 8}, scene.Vector3{Y: -0.1}, 0, scene.StandardMaterial{Color: "#404040", Roughness: 0.08, Metalness: 0.9}),
			box("red", [3]float64{0.9, 1.4, 0.3}, scene.Vector3{X: -0.6, Y: 0.7, Z: -0.5}, 0, scene.StandardMaterial{Color: "#ff3020", Emissive: 1, Roughness: 1}))
	}
	lamp := func(env scene.Environment) scene.Props {
		return props(env, nil, box("lamp", [3]float64{0.08, 0.9, 0.08}, scene.Vector3{Y: 0.2}, 0,
			scene.StandardMaterial{Color: "#ff9040", Emissive: 12, Roughness: 1}))
	}
	glare := scene.Environment{Optics: &scene.OpticsConfig{Enabled: true, Glare: true, GlareStrength: 1.5}}
	below := image.Rect(106, 124, 146, 140) // the floor right under the red box
	cases := []struct {
		name          string
		without, with scene.Props
		command       func(scene.SceneIR) scene.Command
		check         func(without, with image.Image) error
	}{
		{"wboit", panes(), panes(scene.WBOIT{}), func(ir scene.SceneIR) scene.Command { return scene.SetPostEffectsCommand(ir.PostEffects, 0) }, changesPixels(2000, 8)},
		{"ssr", mirror(), mirror(scene.SSR{Thickness: 0.5, Intensity: 2}), func(ir scene.SceneIR) scene.Command { return scene.SetPostEffectsCommand(ir.PostEffects, 0) }, brightens(below, 8)},
		{"glare", lamp(scene.Environment{}), lamp(glare), func(ir scene.SceneIR) scene.Command { return scene.SetEnvironmentCommand(ir.Environment) },
			brightens(image.Rect(166, 90, 172, 130), 6)},
	}

	app := server.New()
	app.SetRuntimeRoot(runtimetest.Root(t))
	t.Cleanup(island.ResetManifestRoot)
	for _, c := range cases {
		app.Page("/"+c.name, func(ctx *server.Context) gosx.Node {
			config := c.without.EngineConfig()
			config.MountID = "scene"
			return ctx.Engine(config, gosx.Text(""))
		})
	}
	handler := app.Build()
	var mu sync.Mutex
	var requests []string
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, r.URL.Path)
		mu.Unlock()
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(web.Close)
	url := web.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	fetched := func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.ContainsFunc(requests, func(path string) bool { return strings.Contains(path, "screen-fx") })
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			mu.Lock()
			requests = nil
			mu.Unlock()
			studio := &settingStudio{backend: "webgl", browser: renderUpgradeBrowser(t, "webgl", settingWidth, settingHeight, ""), patience: 20 * time.Second}
			studio.browser.navigate(t, url+"/"+c.name)
			studio.browser.eval(t, `(async () => { for (;;) { const m = document.getElementById("scene");
				if (m && m.getAttribute("data-gosx-scene3d-command-ready") === "true") return true;
				await new Promise((r) => setTimeout(r, 100)); } })()`, nil)
			without, err := studio.settled(t, false, func(image.Image) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			if fetched() {
				t.Fatal("the scene fetched the chunk before any setting asked for it")
			}
			commands, err := json.Marshal([]scene.Command{c.command(c.with.SceneIR())})
			if err != nil {
				t.Fatal(err)
			}
			studio.browser.eval(t, fmt.Sprintf(`(async () => { await window.__gosx.scene3d.dispatchCommands(document.getElementById("scene"), %s); return true; })()`, commands), nil)
			with, err := studio.settled(t, false, func(with image.Image) error { return c.check(without, with) })
			studio.keep(t, "live-"+c.name+"-without", without)
			studio.keep(t, "live-"+c.name+"-with", with)
			if err != nil {
				t.Errorf("%v; console: %v", err, studio.browser.Console())
			}
			if errs := studio.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}
