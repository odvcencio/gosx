package bundle

import (
	"bytes"
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

func TestCloudShaderIsTheBrowsers(t *testing.T) {
	if want := jsShaderSource(t, readJSWebGPURenderer(t), "SCENE_CLOUD_LIBRARY_WGSL"); want != cloudLibraryWGSL {
		t.Errorf("cloudLibraryWGSL is not the shader of the browser, which is:\n%s", want)
	}
}

// TestCloudParametersMatchTheBrowser holds what sceneCloudUniformData returns for the
// same skies, 12 seconds after the start and seen from 1, 2, 3.
func TestCloudParametersMatchTheBrowser(t *testing.T) {
	moon := [3]float64{0.1, 0.5, -1}
	for name, tc := range map[string]struct {
		sky                             engine.RenderSky
		settings, drift, ambient, light [4]float64
	}{
		"day": {engine.RenderSky{SunDirection: [3]float64{0.4, 0.6, -0.7}, Intensity: 2, Clouds: &engine.RenderSkyClouds{Coverage: 0.5}},
			[4]float64{0.5, 1500, 3000, 0.85}, [4]float64{0, 8, 12, 5}, [4]float64{2.162474, 2.876599, 3.464707}, [4]float64{7.310106, 5.829608, 3.604903}},
		"dusk, out of range": {engine.RenderSky{SunDirection: [3]float64{0.2, -0.1, -0.9}, Clouds: &engine.RenderSkyClouds{Coverage: 2, Altitude: 50, Scale: 90000, Speed: 200, Direction: 30, Opacity: 0.6},
			Night: &engine.RenderSkyNight{MoonPhase: 0.4, MoonDirection: moon}},
			[4]float64{1, 100, 20000, 0.6}, [4]float64{50, 86.60254, 12, 5}, [4]float64{0.07515914, 0.07000025, 0.07360956}, [4]float64{0.04538474, 0.05709693, 0.07320119}},
		"night": {engine.RenderSky{SunDirection: [3]float64{0.3, -0.5, -0.9}, Clouds: &engine.RenderSkyClouds{Coverage: 0.4},
			Night: &engine.RenderSkyNight{MoonPhase: 0.5, MoonIntensity: 2, MoonDirection: moon}},
			[4]float64{0.4, 1500, 3000, 0.85}, [4]float64{0, 8, 12, 5}, [4]float64{0.07661989, 0.08852709, 0.126016}, [4]float64{0.8361201, 1.051893, 1.348581}},
		"hidden moon": {engine.RenderSky{SunDirection: [3]float64{0.3, -0.1, -0.9}, Clouds: &engine.RenderSkyClouds{Coverage: 0.4},
			Night: &engine.RenderSkyNight{MoonPhase: 0.5, MoonRadius: -1}},
			[4]float64{0.4, 1500, 3000, 0.85}, [4]float64{0, 8, 12, 5}, [4]float64{0.07255575, 0.06566532, 0.06529049}, [4]float64{}},
	} {
		var got [20]float32
		putClouds(got[:], &tc.sky, engine.RenderCamera{X: 1, Y: 2, Z: 3}, 12)
		for i, want := range [5][4]float64{tc.settings, tc.drift, tc.ambient, tc.light, {1, 2, 3}} {
			for j := range want {
				if v := float64(got[4*i+j]); math.Abs(v-want[j]) > 1e-5*math.Max(1, math.Abs(want[j])) {
					t.Errorf("%s: value %d of group %d is %g, want %g", name, j, i, v, want[j])
				}
			}
		}
	}
}

func TestCloudsCoverAndDrift(t *testing.T) {
	const size = 40
	draw := func(clouds *engine.RenderSkyClouds, night *engine.RenderSkyNight, sunHeight, seconds float64) *image.RGBA {
		t.Helper()
		device, surface := headless.New(size, size)
		r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
		if err != nil {
			t.Fatal(err)
		}
		defer r.Destroy()
		b := engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "physical", SunDirection: [3]float64{0, sunHeight, 0.6}, Clouds: clouds, Night: night}}}}
		b.Camera.FOV = math.Pi / 2
		if err := r.Frame(b, size, size, seconds); err != nil {
			t.Fatal(err)
		}
		return device.Framebuffer()
	}
	brightest := func(img *image.RGBA) (most uint8) {
		for y := range size / 2 {
			for x := range size {
				most = max(most, skyPixel(img, x, y)[1])
			}
		}
		return most
	}
	clear, cover := draw(nil, nil, 1, 0), engine.RenderSkyClouds{Coverage: 1, Scale: 1000}
	if img := draw(&engine.RenderSkyClouds{}, nil, 1, 0); !bytes.Equal(img.Pix, clear.Pix) {
		t.Error("clouds without coverage change the picture")
	}
	overcast := draw(&cover, nil, 1, 0)
	grey := func(img *image.RGBA) int {
		c := skyPixel(img, 20, 2)
		return int(c[2]) - int(c[0])
	}
	if grey(overcast) >= grey(clear) {
		t.Errorf("a covered sky is as blue as a clear one: %v and %v", skyPixel(overcast, 20, 2), skyPixel(clear, 20, 2))
	}
	for y := size/2 + 2; y < size; y++ {
		if a, b := skyPixel(overcast, 20, y), skyPixel(clear, 20, y); a != b {
			t.Errorf("row %d below the horizon goes from %v to %v", y, b, a)
		}
	}
	broken := engine.RenderSkyClouds{Coverage: 0.5, Scale: 1000, Speed: 50}
	if bytes.Equal(draw(&broken, nil, 1, 0).Pix, draw(&broken, nil, 1, 10).Pix) {
		t.Error("the clouds stand still")
	}
	stars := &engine.RenderSkyNight{StarDensity: 1, StarBrightness: 0.3, MoonRadius: -1}
	if bare, covered := brightest(draw(nil, stars, -1, 0)), brightest(draw(&cover, stars, -1, 0)); covered >= bare/2 {
		t.Errorf("the brightest star is %d behind a full cover and %d without", covered, bare)
	}
}
