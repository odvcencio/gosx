package bundle

import (
	"image/color"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

// TestPointFormulasMatchTheBrowser compares the pixel size and the styles with
// the text of the browser's WebGPU shader.
func TestPointFormulasMatchTheBrowser(t *testing.T) {
	clean := strings.NewReplacer("\",\n", "", "vec2<f32>", "vec2f", "vec3<f32>", "vec3f", "vec4<f32>", "vec4f",
		"frame.viewportHeight", "points.viewport.y", "\t", "", "\n", "", " ", "", `"`, "").Replace
	native, browser := clean(pointsWGSL), clean(readJSWebGPURenderer(t))
	for _, part := range []struct{ name, from, to string }{
		{"pixel size", "varpixelSize:f32;", "points.params.w);}"},
		{"styles", "fnpointsShade(in:PointsInput)->vec4f{", "returnvec4f(color,alpha);}"},
	} {
		want := between(t, browser, part.from, part.to)
		if !strings.Contains(native, part.from+want) {
			t.Errorf("%s: the native shader lacks\n%s", part.name, want)
		}
	}
	const fog = "exp(-points.params.z*points.params.z*dist*dist)"
	if !strings.Contains(native, fog) || !strings.Contains(browser, fog) {
		t.Error("the fog of a point differs")
	}
}

type pointShot struct {
	points     []engine.RenderPoints
	background string
	env        engine.RenderEnvironment
	meshes     []engine.RenderInstancedMesh
	camera     *engine.RenderCamera
}

const pointShotSize = 32

// drawPointShot renders 32 by 32 pixels. The camera is five units away and has
// a tangent of one, so a point at the origin sits on the corner of four pixels.
func drawPointShot(t *testing.T, shot pointShot) func(x, y int) color.RGBA {
	t.Helper()
	device, surface := headless.New(pointShotSize, pointShotSize)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := engine.RenderBundle{Background: "#000000", Environment: shot.env, Points: shot.points, InstancedMeshes: shot.meshes,
		Materials: []engine.RenderMaterial{{Kind: "flat", Color: "#0000ff", Opacity: 1}},
		Camera:    engine.RenderCamera{Z: 5, FOV: 90, Near: 0.1, Far: 100}}
	if shot.background != "" {
		b.Background = shot.background
	}
	if shot.camera != nil {
		b.Camera = *shot.camera
	}
	if err := r.Frame(b, pointShotSize, pointShotSize, 0); err != nil {
		t.Fatal(err)
	}
	return device.Framebuffer().RGBAAt
}

// reddish counts the pixels of the middle row whose red is above the limit.
func reddish(at func(x, y int) color.RGBA, limit uint8) int {
	n := 0
	for x := range pointShotSize {
		if at(x, pointShotSize/2).R > limit {
			n++
		}
	}
	return n
}

func redPoint() engine.RenderPoints {
	return engine.RenderPoints{ID: "dot", Count: 1, Positions: []float64{0, 0, 0}, Color: "#ff0000", Size: 8, Opacity: 1}
}

func TestPointSizes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*engine.RenderPoints)
		want   int
	}{
		{"pixels", func(p *engine.RenderPoints) {}, 8},
		{"own size", func(p *engine.RenderPoints) { p.Sizes = []float64{4} }, 4},
		// Half a pixel to the side lies the middle of a pixel.
		{"at least one", func(p *engine.RenderPoints) { p.Size, p.Positions = 0.1, []float64{5.0 / 32, -5.0 / 32, 0} }, 1},
		{"smallest", func(p *engine.RenderPoints) { p.MinPixelSize = 12 }, 12},
		{"largest", func(p *engine.RenderPoints) { p.MaxPixelSize = 6 }, 6},
		// 5 units * half the height of 16 pixels / distance 5.
		{"by distance", func(p *engine.RenderPoints) { p.Size, p.Attenuation = 5, true }, 16},
		{"by distance, nearer", func(p *engine.RenderPoints) { p.Size, p.Attenuation, p.Positions = 1, true, []float64{0, 0, 3} }, 8},
		{"behind the camera", func(p *engine.RenderPoints) { p.Positions = []float64{0, 0, 9} }, 0},
		{"too few positions", func(p *engine.RenderPoints) { p.Count = 2 }, 0},
	} {
		p := redPoint()
		tc.change(&p)
		limit := uint8(200)
		if tc.want == 1 {
			limit = 60 // FXAA softens a lone pixel.
		}
		if got := reddish(drawPointShot(t, pointShot{points: []engine.RenderPoints{p}}), limit); got != tc.want {
			t.Errorf("%s: %d pixels wide, want %d", tc.name, got, tc.want)
		}
	}
}

func TestPointColorsAndBlending(t *testing.T) {
	near := func(got color.RGBA, r, g, b int) bool {
		return max(got.R, uint8(r))-min(got.R, uint8(r)) <= 2 && max(got.G, uint8(g))-min(got.G, uint8(g)) <= 2 && max(got.B, uint8(b))-min(got.B, uint8(b)) <= 2
	}
	middle := func(shot pointShot) color.RGBA { return drawPointShot(t, shot)(16, 16) }
	one := func(change func(*engine.RenderPoints)) []engine.RenderPoints {
		p := redPoint()
		change(&p)
		return []engine.RenderPoints{p}
	}
	for _, tc := range []struct {
		name    string
		shot    pointShot
		r, g, b int
	}{
		{"plain", pointShot{points: one(func(p *engine.RenderPoints) {})}, 255, 0, 0},
		{"own color", pointShot{points: one(func(p *engine.RenderPoints) { p.Colors = []float64{0, 0.5, 1, 1} })}, 0, 128, 255},
		{"see-through", pointShot{background: "#0000ff", points: one(func(p *engine.RenderPoints) { p.Opacity = 0.5 })}, 128, 0, 128},
		{"opaque keeps its color", pointShot{background: "#0000ff", points: one(func(p *engine.RenderPoints) { p.Opacity, p.BlendMode = 0.5, "opaque" })}, 255, 0, 0},
		{"additive", pointShot{background: "#0000ff", points: one(func(p *engine.RenderPoints) { p.Opacity, p.BlendMode = 0.5, "additive" })}, 128, 0, 255},
		// exp(-(0.2*5)^2) of the red is left.
		{"fog", pointShot{env: engine.RenderEnvironment{FogColor: "#00ff00", FogDensity: 0.2}, points: one(func(p *engine.RenderPoints) {})}, 94, 161, 0},
	} {
		if got := middle(tc.shot); !near(got, tc.r, tc.g, tc.b) {
			t.Errorf("%s: %v, want %d %d %d", tc.name, got, tc.r, tc.g, tc.b)
		}
	}
}

// TestPointStyles tells the soft styles from the square one: a glow fades from
// its center and leaves the corners free.
func TestPointStyles(t *testing.T) {
	shoot := func(style string) func(x, y int) color.RGBA {
		p := redPoint()
		p.Size, p.Style, p.BlendMode = 20, style, "alpha"
		return drawPointShot(t, pointShot{points: []engine.RenderPoints{p}})
	}
	square, glow, focus := shoot(""), shoot("glow"), shoot("focus")
	if square(7, 7).R != 255 || square(16, 16).R != 255 {
		t.Errorf("a square is not filled: corner %v, middle %v", square(7, 7), square(16, 16))
	}
	if glow(7, 7).R != 0 || glow(16, 16).R < 230 || glow(21, 16).R < 40 || glow(21, 16).R > 200 {
		t.Errorf("a glow does not fade out: corner %v, side %v, middle %v", glow(7, 7), glow(21, 16), glow(16, 16))
	}
	// The core of a focus point turns 0.4 of the way to white.
	if got := focus(16, 16); got.R != 255 || got.G < 98 || got.G > 106 || focus(7, 7).R >= focus(24, 16).R {
		t.Errorf("focus: middle %v, corner %v, streak %v", got, focus(7, 7), focus(24, 16))
	}
}

func TestPointsAndDepth(t *testing.T) {
	wall := engine.RenderInstancedMesh{ID: "wall", Kind: "cube", Size: 1, InstanceCount: 1, Transforms: scaledTransform(1, 0, 0, 0)}
	behind := redPoint()
	behind.Positions = []float64{0, 0, -2}
	if got := drawPointShot(t, pointShot{points: []engine.RenderPoints{behind}, meshes: []engine.RenderInstancedMesh{wall}})(16, 16); got.R != 0 || got.B < 200 {
		t.Errorf("a point behind a mesh shows: %v", got)
	}
	// The nearer cloud comes first. It hides the later one unless DepthWrite is off.
	front, off := redPoint(), false
	front.Positions = []float64{0, 0, 1}
	back := redPoint()
	back.Color = "#00ff00"
	if got := drawPointShot(t, pointShot{points: []engine.RenderPoints{front, back}})(16, 16); got.R != 255 || got.G != 0 {
		t.Errorf("a point does not hide what lies behind it: %v", got)
	}
	front.DepthWrite = &off
	if got := drawPointShot(t, pointShot{points: []engine.RenderPoints{front, back}})(16, 16); got.G != 255 {
		t.Errorf("DepthWrite false still hides: %v", got)
	}
}

// TestPointBuffersAreReused draws the same clouds twice, then fewer, then none.
func TestPointBuffersAreReused(t *testing.T) {
	device := newFakeDevice()
	r, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(points ...engine.RenderPoints) {
		t.Helper()
		if err := r.Frame(engine.RenderBundle{Points: points}, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
	}
	glow := redPoint()
	glow.BlendMode = "additive"
	frame(redPoint(), glow)
	vertices, uniforms := r.pointBuffer, []gpu.Buffer{r.pointClouds[0].uniform, r.pointClouds[1].uniform}
	if len(r.pointPipelines) != 2 || r.pointClouds[1].first != 1 {
		t.Fatalf("%d pipelines, second cloud starts at %d", len(r.pointPipelines), r.pointClouds[1].first)
	}
	frame(redPoint(), glow)
	if r.pointBuffer != vertices || r.pointClouds[0].uniform != uniforms[0] || len(r.pointPipelines) != 2 {
		t.Error("the second frame made new buffers or pipelines")
	}
	frame(glow)
	if len(r.pointClouds) != 1 || !uniforms[1].(*fakeBuffer).destroyed {
		t.Error("the buffer of a removed cloud is still there")
	}
	frame()
	if r.pointBuffer != nil || !vertices.(*fakeBuffer).destroyed || !uniforms[0].(*fakeBuffer).destroyed {
		t.Error("a frame without points keeps the buffers")
	}
}
