package bundle

import (
	"bytes"
	"cmp"
	"image"
	"math"
	"os"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/skymodel"
	"m31labs.dev/gosx/render/gpu/headless"
)

// drawSkyFrame draws an empty scene that is 40 by 40 pixels. Its camera sees 45
// degrees to each side.
func drawSkyFrame(t *testing.T, b engine.RenderBundle, config Config) *image.RGBA {
	t.Helper()
	const size = 40
	device, surface := headless.New(size, size)
	config.Device, config.Surface = device, surface
	r, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b.Background = "#ff00ff"
	b.Camera.FOV = math.Pi / 2
	if err := r.Frame(b, size, size, 0); err != nil {
		t.Fatal(err)
	}
	return device.Framebuffer()
}

func skyPixel(img *image.RGBA, x, y int) [3]uint8 {
	c := img.RGBAAt(x, y)
	return [3]uint8{c.R, c.G, c.B}
}

func TestGradientSkyFollowsTheHeight(t *testing.T) {
	env := engine.RenderEnvironment{World: &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "gradient", TopColor: "#2040ff", HorizonColor: "#e0c080", BottomColor: "#103010"}}}
	at := func(img *image.RGBA, row int, pole, horizon [3]float64) {
		t.Helper()
		// The ray of a pixel row, in the column beside the middle.
		up, side := 1-(float64(row)+0.5)/20, 0.5/20
		height := math.Abs(up) / math.Sqrt(1+up*up+side*side)
		var want [3]uint8
		for i := range want {
			low, high := linearizeSRGB(horizon[i]/255), linearizeSRGB(pole[i]/255)
			want[i] = linearToSRGBByte(float32(low + (high-low)*height))
		}
		if got := skyPixel(img, 20, row); !colorsNear(got, want, 2) {
			t.Errorf("row %d: %v, want %v", row, got, want)
		}
	}
	top, horizon, bottom := [3]float64{0x20, 0x40, 0xff}, [3]float64{0xe0, 0xc0, 0x80}, [3]float64{0x10, 0x30, 0x10}
	// Both ways of working with colors show the authored ones.
	for _, config := range []Config{{SRGBColors: true}, {}} {
		img := drawSkyFrame(t, engine.RenderBundle{Environment: env}, config)
		at(img, 2, top, horizon)
		at(img, 12, top, horizon)
		at(img, 28, bottom, horizon)
		at(img, 37, bottom, horizon)
	}

	// An orthographic camera looks along one ray, so it sees one color.
	flat := drawSkyFrame(t, engine.RenderBundle{Environment: env, Camera: engine.RenderCamera{Mode: "orthographic", Left: -1, Right: 1, Bottom: -1, Top: 1}}, Config{SRGBColors: true})
	for _, row := range []int{0, 39} {
		if got := skyPixel(flat, 20, row); !colorsNear(got, [3]uint8{0xe0, 0xc0, 0x80}, 1) {
			t.Errorf("orthographic row %d: %v, want the horizon", row, got)
		}
	}
}

// TestEnvironmentSkyShowsThePicture turns the camera and the environment. The
// picture is the one that TestEnvironmentImageIsReflected uses.
func TestEnvironmentSkyShowsThePicture(t *testing.T) {
	sky := engine.RenderSky{Mode: "environment", HorizonColor: "#406080"}
	center := func(env engine.RenderEnvironment, turn float64) [3]uint8 {
		t.Helper()
		env.World = &engine.RenderWorld{Sky: &sky}
		img := drawSkyFrame(t, engine.RenderBundle{Environment: env, Camera: engine.RenderCamera{RotationY: turn}}, Config{SRGBColors: true})
		return skyPixel(img, 20, 20)
	}
	url := pngPanorama(t)
	mirror := engine.RenderMaterial{Kind: "standard", Color: "#ffffff", Metalness: 1, Roughness: 0.001}
	for _, turn := range []float64{0, math.Pi / 2, math.Pi, -math.Pi / 2} {
		// The mirror faces +Z. A camera that looks back sees the same part.
		env := engine.RenderEnvironment{EnvMap: url, EnvRotation: turn, ToneMapping: "linear"}
		if got, want := center(env, math.Pi), drawWall(t, env, mirror, nil); !colorsNear(got, want, 6) {
			t.Errorf("environment turned by %g: the sky shows %v and the mirror %v", turn, got, want)
		}
	}
	if center(engine.RenderEnvironment{EnvMap: url}, 0) == center(engine.RenderEnvironment{EnvMap: url}, math.Pi/2) {
		t.Error("the sky does not follow the camera")
	}

	horizon := [3]uint8{0x40, 0x60, 0x80}
	if got := center(engine.RenderEnvironment{}, 0); !colorsNear(got, horizon, 1) {
		t.Errorf("without a picture: %v, want the horizon %v", got, horizon)
	}
	if got := center(engine.RenderEnvironment{EnvMap: "/env/none.png"}, 0); !colorsNear(got, horizon, 1) {
		t.Errorf("with a missing picture: %v, want the horizon %v", got, horizon)
	}
}

// TestEnvironmentSkyBlurPicksTheMipLevel also covers the cube of baked light.
func TestEnvironmentSkyBlurPicksTheMipLevel(t *testing.T) {
	red, green, blue := ibl.Vec3{X: 1}, ibl.Vec3{Y: 1}, ibl.Vec3{Z: 0.5}
	baked := engine.RenderIBL{Radiance: flatCube(t, red, green, blue), Irradiance: flatCube(t, red), BRDFLUT: brdfTable(t)}
	for _, tc := range []struct {
		blur, intensity float64
		want            [3]uint8
	}{{0, 0, [3]uint8{255, 0, 0}}, {0.5, 1, [3]uint8{0, 255, 0}}, {1, 2, [3]uint8{0, 0, 255}}, {7, 1, [3]uint8{0, 0, 188}}} {
		sky := engine.RenderSky{Mode: "environment", Blur: tc.blur, Intensity: tc.intensity}
		img := drawSkyFrame(t, engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{IBL: baked, Sky: &sky}}}, Config{SRGBColors: true})
		if got := skyPixel(img, 10, 10); !colorsNear(got, tc.want, 1) {
			t.Errorf("blur %g at intensity %g: %v, want %v", tc.blur, tc.intensity, got, tc.want)
		}
	}
}

// TestEnvironmentSkyFollowsANewTexture registers a cube again under its key, which
// destroys the first one.
func TestEnvironmentSkyFollowsANewTexture(t *testing.T) {
	const size = 8
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	env := engine.RenderEnvironment{EnvMap: "studio", World: &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "environment"}}}
	for _, tc := range []struct {
		light ibl.Vec3
		want  [3]uint8
	}{{ibl.Vec3{X: 1}, [3]uint8{255, 0, 0}}, {ibl.Vec3{Y: 1}, [3]uint8{0, 255, 0}}} {
		cube := ibl.NewCube(1)
		for face := range 6 {
			cube.Set(face, 0, 0, tc.light)
		}
		data, err := ibl.EncodeCubeKTX2(ibl.Chain{cube}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := r.RegisterKTX2Texture("studio", data); err != nil {
			t.Fatal(err)
		}
		if err := r.Frame(engine.RenderBundle{Environment: env}, size, size, 0); err != nil {
			t.Fatal(err)
		}
		if got := skyPixel(device.Framebuffer(), 4, 4); !colorsNear(got, tc.want, 1) {
			t.Errorf("%v, want %v", got, tc.want)
		}
	}
}

// TestSkyStaysBehindTheScene also covers the frame after a sky is taken away.
func TestSkyStaysBehindTheScene(t *testing.T) {
	const size = 40
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(sky *engine.RenderSky, effects ...engine.RenderPostEffect) *image.RGBA {
		t.Helper()
		if err := r.Frame(engine.RenderBundle{
			Background: "#ff00ff", Camera: engine.RenderCamera{Z: 5, FOV: 1}, PostEffects: effects,
			Environment:     engine.RenderEnvironment{ToneMapping: "linear", World: &engine.RenderWorld{Sky: sky}},
			Materials:       []engine.RenderMaterial{{Kind: "flat", Color: "#ffffff", Unlit: true}},
			InstancedMeshes: []engine.RenderInstancedMesh{{ID: "box", Kind: "cube", Size: 1, InstanceCount: 1, Transforms: scaledTransform(1, 0, 0, 0)}},
		}, size, size, 0); err != nil {
			t.Fatal(err)
		}
		return device.Framebuffer()
	}
	green := &engine.RenderSky{Mode: "gradient", HorizonColor: "#00ff00"}
	img := frame(green)
	if got := skyPixel(img, 20, 20); got != [3]uint8{255, 255, 255} {
		t.Errorf("the box is %v, want white", got)
	}
	if got := skyPixel(img, 2, 2); got != [3]uint8{0, 255, 0} {
		t.Errorf("beside the box: %v, want the green sky", got)
	}
	if got := skyPixel(frame(green, engine.RenderPostEffect{Kind: "toneMapping", Mode: "linear"}), 20, 2); !colorsNear(got, [3]uint8{0, 255, 0}, 2) {
		t.Errorf("with a post effect: %v, want the green sky", got)
	}
	if got := skyPixel(frame(nil), 2, 2); got != [3]uint8{255, 0, 255} {
		t.Errorf("without the sky: %v, want the background", got)
	}
}

// TestPhysicalSkyShaderIsTheBrowsers fills in the template of the browser and
// compares the text.
func TestPhysicalSkyShaderIsTheBrowsers(t *testing.T) {
	const path = "../../client/js/bootstrap-src/16c-scene-shared-pbr.ts"
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	_, source, found := strings.Cut(string(data), "function sceneSkyPhysicalShaderSource(kind) {")
	_, template, opened := strings.Cut(source, "return `")
	template, _, closed := strings.Cut(template, "`;")
	if !found || !opened || !closed {
		t.Fatalf("%s holds no template for the physical sky", path)
	}
	text := regexp.MustCompile(`\$\{w \? "([^"]*)" : "[^"]*"\}`).ReplaceAllString(template, "$1")
	text = strings.NewReplacer("${f}", "let ", "${v}", "let ", "${p}", "let ", "${r}", "var ", "${u}", "var ", "${t}", "vec3f").Replace(text)
	if text != physicalSkyWGSL[:len(physicalSkyWGSL)-1] {
		t.Errorf("physicalSkyWGSL is not the shader of the browser, which is:\n%s", text)
	}
}

// TestPhysicalSkyParametersMatchTheBrowser holds the numbers of
// scene3d-sky-physical.test.ts.
func TestPhysicalSkyParametersMatchTheBrowser(t *testing.T) {
	bearing, height := 20*math.Pi/180, 8*math.Pi/180
	var got [16]float32
	putPhysicalSky(got[:], &engine.RenderSky{Turbidity: 6, Rayleigh: 1.5, MieCoefficient: 0.004, MieDirectionalG: 0.85, SunDiskRadius: 0.6,
		SunDirection: [3]float64{7 * math.Sin(bearing) * math.Cos(height), 7 * math.Sin(height), -7 * math.Cos(bearing) * math.Cos(height)},
		HorizonTint:  "#ff8c68", HorizonTintStrength: 0.4, ZenithDarken: 0.2})
	want := [16]float64{8.706814e-06, 2.034437e-05, 4.539885e-05, 1.130223e+02, 3.833071e-06, 5.790884e-06, 8.497473e-06, 1,
		math.Sin(bearing) * math.Cos(height), math.Sin(height), -math.Cos(bearing) * math.Cos(height), 9.999452e-01, 0.85, 0xff8c68, 0.4, 0.2}
	for i := range want {
		if math.Abs(float64(got[i])-want[i]) > 1e-6*math.Abs(want[i]) {
			t.Errorf("value %d is %g, want %g", i, got[i], want[i])
		}
	}

	putPhysicalSky(got[:], &engine.RenderSky{HorizonTintStrength: 1})
	if got[9] != float32(math.Sin(6*math.Pi/180)) || got[10] >= 0 || got[14] != 0 {
		t.Errorf("the default sun is %v, or a tint without a color counts: %v", got[8:11], got[14])
	}
}

func TestPhysicalSkyShowsTheModel(t *testing.T) {
	for name, sky := range map[string]engine.RenderSky{
		"default": {}, "noon": {SunDirection: [3]float64{0.1, 1, -0.3}, Intensity: 0.5},
		"tinted": {SunDirection: [3]float64{0.3, 0.2, -0.9}, HorizonTint: "#ff8c68", HorizonTintStrength: 0.4, ZenithDarken: 0.2, SunDiskRadius: -1},
	} {
		sky.Mode = "physical"
		img := drawSkyFrame(t, engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Sky: &sky}}}, Config{SRGBColors: true})
		sun := sky.SunDirection
		if sun == ([3]float64{}) {
			sun = [3]float64{0, math.Sin(6 * math.Pi / 180), -math.Cos(6 * math.Pi / 180)}
		}
		length := math.Hypot(math.Hypot(sun[0], sun[1]), sun[2])
		params := skymodel.Params{Sun: [3]float64{sun[0] / length, sun[1] / length, sun[2] / length}, SunDiskRadius: sky.SunDiskRadius, ZenithDarken: sky.ZenithDarken}
		if sky.HorizonTint != "" {
			params.Tint, params.TintStrength = [3]int{0xff, 0x8c, 0x68}, sky.HorizonTintStrength
		}
		terms := skymodel.New(params)
		for _, at := range [][2]int{{3, 1}, {20, 10}, {30, 19}, {12, 30}} {
			x, y := (float64(at[0])+0.5)/20-1, 1-(float64(at[1])+0.5)/20
			norm := math.Sqrt(x*x + y*y + 1)
			light := terms.Radiance([3]float64{x / norm, y / norm, -1 / norm})
			var want [3]uint8
			for i, v := range light {
				want[i] = linearToSRGBByte(float32(math.Min(1, v*cmp.Or(sky.Intensity, 1))))
			}
			if got := skyPixel(img, at[0], at[1]); !colorsNear(got, want, 1) {
				t.Errorf("%s at %v: %v, want %v", name, at, got, want)
			}
		}
	}
}

func TestNightSkyShaderIsTheBrowsers(t *testing.T) {
	if want := jsShaderSource(t, readJSWebGPURenderer(t), "WGSL_SCENE_SKY_NIGHT"); strings.TrimSpace(want) != strings.TrimSpace(nightSkyWGSL) {
		t.Errorf("nightSkyWGSL is not the shader of the browser, which is:\n%s", want)
	}
}

// TestNightSkyParametersMatchTheBrowser follows scene3d-sky-night.test.ts.
func TestNightSkyParametersMatchTheBrowser(t *testing.T) {
	night, noon := [3]float64{0.3, -0.35, -0.9}, [3]float64{0, 0.8, -0.6}
	moon := [3]float64{0, 3, -4}
	for name, tc := range map[string]struct {
		sun  [3]float64
		sky  engine.RenderSkyNight
		want [12]float64
	}{
		"full moon": {night, engine.RenderSkyNight{MoonDirection: moon, MoonPhase: 0.5, StarSeed: 9973 + 9},
			[12]float64{0, 0.6, -0.8, math.Cos(0.9 * math.Pi / 180), 1, 0.5, 9, 1, 0, -1, 1, 1}},
		"last quarter": {night, engine.RenderSkyNight{MoonDirection: moon, MoonPhase: -0.25, MoonRadius: 2, MoonIntensity: 2, StarBrightness: 3, StarDensity: 0.2},
			[12]float64{0, 0.6, -0.8, math.Cos(2 * math.Pi / 180), 3, 0.2, 0, 1, -1, 0, 2, 2 * math.Pow(0.5, 1.5)}},
		"by day": {noon, engine.RenderSkyNight{MoonDirection: moon, MoonPhase: 0.5},
			[12]float64{0, 0.6, -0.8, math.Cos(0.9 * math.Pi / 180), 0, 0.5, 0, 0, 0, -1, 0.3, 0}},
		"hidden": {night, engine.RenderSkyNight{MoonDirection: moon, MoonPhase: 0.5, MoonRadius: -1, StarDensity: -1},
			[12]float64{0, 0.6, -0.8, 2, 0, -1, 0, 1, 0, -1, 0, 0}},
		"moon has set": {night, engine.RenderSkyNight{MoonDirection: [3]float64{0, -0.6, -0.8}, MoonPhase: 0.5},
			[12]float64{0, -0.6, -0.8, math.Cos(0.9 * math.Pi / 180), 1, 0.5, 0, 1, 0, -1, 0, 0}},
		"own moon": {night, engine.RenderSkyNight{MoonPhase: 0.5},
			[12]float64{-math.Cos(40*math.Pi/180) / math.Sqrt(10), math.Sin(40 * math.Pi / 180), 3 * math.Cos(40*math.Pi/180) / math.Sqrt(10), math.Cos(0.9 * math.Pi / 180), 1, 0.5, 0, 1, 0, -1, 1, 1}},
	} {
		var got [12]float32
		putNightSky(got[:], tc.sky, tc.sun, 1)
		for i, want := range tc.want {
			if math.Abs(float64(got[i])-want) > 1e-6 {
				t.Errorf("%s: value %d is %g, want %g", name, i, got[i], want)
			}
		}
	}
}

func TestNightSkyShowsStarsAndMoon(t *testing.T) {
	draw := func(sunHeight float64, night *engine.RenderSkyNight) *image.RGBA {
		t.Helper()
		sky := &engine.RenderSky{Mode: "physical", SunDirection: [3]float64{0.3, sunHeight, 0.9}, Night: night}
		return drawSkyFrame(t, engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Sky: sky}}}, Config{SRGBColors: true})
	}
	same := func(a, b *image.RGBA) bool { return bytes.Equal(a.Pix, b.Pix) }
	bright := func(img *image.RGBA) (count int) {
		for y := range 18 {
			for x := range 40 {
				if skyPixel(img, x, y)[1] > 60 {
					count++
				}
			}
		}
		return count
	}
	// The moon stands in pixel 26, 14, which looks along (6.5, 5.5, -20).
	moon := engine.RenderSkyNight{MoonDirection: [3]float64{6.5, 5.5, -20}, MoonRadius: 5, MoonPhase: 0.5, StarDensity: -1}
	img := draw(-1, &moon)
	if disk, far := skyPixel(img, 26, 14), skyPixel(img, 6, 4); disk[1] < 200 || far[1] > 60 {
		t.Errorf("the full moon is %v, and the sky away from it %v", disk, far)
	}
	quarter := moon
	quarter.MoonPhase = 0.25
	img = draw(-1, &quarter)
	if left, right := skyPixel(img, 25, 14), skyPixel(img, 27, 14); right[1] < 200 || left[1] > 100 {
		t.Errorf("the first quarter is %v on the left and %v on the right, want only the right half lit", left, right)
	}

	stars := engine.RenderSkyNight{StarDensity: 1, StarBrightness: 4, MoonRadius: -1}
	img = draw(-1, &stars)
	if n := bright(img); n < 10 {
		t.Errorf("%d bright pixels in a sky full of stars", n)
	}
	if !same(img, draw(-1, &stars)) {
		t.Error("the same seed gives another sky")
	}
	reseeded := stars
	reseeded.StarSeed = 7
	if same(img, draw(-1, &reseeded)) {
		t.Error("the seed changes nothing")
	}
	if n := bright(draw(-1, &engine.RenderSkyNight{StarDensity: -1, MoonRadius: -1})); n != 0 {
		t.Errorf("%d bright pixels without stars and moon", n)
	}
	if !same(draw(1, &stars), draw(1, nil)) {
		t.Error("stars show by day")
	}
}
