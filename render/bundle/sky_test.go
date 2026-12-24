package bundle

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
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
	env := engine.RenderEnvironment{Sky: &engine.RenderSky{Mode: "gradient", TopColor: "#2040ff", HorizonColor: "#e0c080", BottomColor: "#103010"}}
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
		env.Sky = &sky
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
		img := drawSkyFrame(t, engine.RenderBundle{Environment: engine.RenderEnvironment{IBL: baked, Sky: &sky}}, Config{SRGBColors: true})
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
	env := engine.RenderEnvironment{EnvMap: "studio", Sky: &engine.RenderSky{Mode: "environment"}}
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
			Environment:     engine.RenderEnvironment{ToneMapping: "linear", Sky: sky},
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
