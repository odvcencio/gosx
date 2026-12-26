package bundle

import (
	"bytes"
	"encoding/json"
	"image"
	"math"
	"os"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/scene3drenderersource"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
)

func TestOceanShaderIsTheBrowsers(t *testing.T) {
	if want := jsShaderSource(t, scene3drenderersource.ReadLeaf(t, "webgpu-ocean"), "WGSL_SCENE_OCEAN"); want != oceanBrowserWGSL {
		t.Errorf("oceanBrowserWGSL is not the shader of the browser, which is:\n%s", want)
	}
}

func TestOceanWavesAreTheSharedOnes(t *testing.T) {
	data, err := os.ReadFile("../../scene/ocean_waves.json")
	if err != nil {
		t.Fatal(err)
	}
	var shared struct{ Ratio, Angle, Weight [6]float64 }
	if err := json.Unmarshal(data, &shared); err != nil {
		t.Fatal(err)
	}
	if shared.Ratio != oceanWaveRatio || shared.Angle != oceanWaveAngle || shared.Weight != oceanWaveWeight {
		t.Errorf("scene/ocean_waves.json has %v", shared)
	}
}

// TestOceanParametersMatchTheBrowser compares with testdata/ocean_uniform.json, which
// holds what sceneOceanUniformData returns in the browser for the same oceans and skies
// in high quality, 12 seconds after the start and seen from 1, 2, 3.
func TestOceanParametersMatchTheBrowser(t *testing.T) {
	data, err := os.ReadFile("testdata/ocean_uniform.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name  string
		Ocean engine.RenderOcean
		Sky   *struct {
			Mode, TopColor, HorizonColor, BottomColor string
			Intensity                                 float64
			SunDirection                              scene.Vector3
			Clouds                                    *engine.RenderSkyClouds
			Night                                     *struct {
				MoonPhase, MoonRadius, MoonIntensity float64
				MoonDirection                        scene.Vector3
			}
		}
		Values []float64
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) != 5 {
		t.Fatalf("%d cases", len(cases))
	}
	array := func(v scene.Vector3) [3]float64 { return [3]float64{v.X, v.Y, v.Z} }
	for _, tc := range cases {
		b := engine.RenderBundle{Camera: engine.RenderCamera{X: 1, Y: 2, Z: 3}}
		b.Environment.Ocean = &tc.Ocean
		if s := tc.Sky; s != nil {
			sky := &engine.RenderSky{Mode: s.Mode, TopColor: s.TopColor, HorizonColor: s.HorizonColor, BottomColor: s.BottomColor,
				Intensity: s.Intensity, SunDirection: array(s.SunDirection), Clouds: s.Clouds}
			if n := s.Night; n != nil {
				sky.Night = &engine.RenderSkyNight{MoonPhase: n.MoonPhase, MoonRadius: n.MoonRadius, MoonIntensity: n.MoonIntensity, MoonDirection: array(n.MoonDirection)}
			}
			b.Environment.Sky = sky
		}
		var got [4 * oceanVectors]float32
		(&Renderer{srgbColors: true}).putOcean(got[:], b, [4]float32{}, 320, 240, 12)
		for i, want := range tc.Values {
			switch i / 4 {
			case 5, 21, 22, 27: // no seabed, and the camera of the sky, which the ocean doesn't read
				continue
			}
			if v := float64(got[i]); math.Abs(v-want) > 2e-5*math.Max(1, math.Abs(want)) {
				t.Errorf("%s: value %d of vector %d is %g, want %g", tc.Name, i%4, i/4, v, want)
			}
		}
	}
}

// TestOceanMovesWithTheQuery puts a small red box just above and just below the height of
// OceanQuery, which boats and buoys take, and looks down on it.
func TestOceanMovesWithTheQuery(t *testing.T) {
	query := scene.NewOceanQuery(scene.Ocean{WaveHeight: 2, WaveLength: 30, WindDirection: 20}, "high", nil)
	const size = 41
	shows := func(x, y, z, seconds float64) bool {
		b := engine.RenderBundle{
			Environment: engine.RenderEnvironment{Ocean: &engine.RenderOcean{WaveHeight: 2, WaveLength: 30, WindDirection: 20}},
			Camera:      engine.RenderCamera{X: x, Y: 30, Z: z, RotationX: math.Pi / 2, FOV: 0.02, Near: 0.1, Far: 5000},
			Materials:   []engine.RenderMaterial{{Kind: "flat", Color: "#ff0000"}},
			InstancedMeshes: []engine.RenderInstancedMesh{{ID: "box", Kind: "box", Width: 0.1, Height: 0.001, Depth: 0.1, InstanceCount: 1,
				Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1}}},
		}
		c := skyPixel(drawOceanScene(t, b, size, seconds), size/2, size/2)
		return c[0] > 200 && c[1] < 60
	}
	highest, lowest := -10.0, 10.0
	for i, seconds := range []float64{0, 1.3, 2.6, 3.9, 5.2} {
		x, z := float64(7*i), float64(-3*i)
		height := query.Sample(x, z, seconds).Position.Y
		if !shows(x, height+0.06, z, seconds) || shows(x, height-0.06, z, seconds) {
			t.Errorf("after %g s the sea at %g, %g isn't %g high", seconds, x, z, height)
		}
		highest, lowest = max(highest, height), min(lowest, height)
	}
	if highest-lowest < 0.5 {
		t.Errorf("the sea moves from %g to %g only", lowest, highest)
	}
}

// TestOceanReflectsTheLight checks what the uniform alone doesn't show: the sea has the
// glint of the sun and mirrors the sky.
func TestOceanReflectsTheLight(t *testing.T) {
	const size = 64
	draw := func(o *engine.RenderOcean, sky *engine.RenderSky) *image.RGBA {
		b := engine.RenderBundle{Environment: engine.RenderEnvironment{Ocean: o, Sky: sky}}
		b.Camera = engine.RenderCamera{Y: 3, Z: 5, RotationX: 0.4, FOV: 1, Near: 0.1, Far: 5000}
		return drawOceanScene(t, b, size, 2)
	}
	mean := func(img *image.RGBA) (sum [3]float64) {
		for y := size / 2; y < size; y++ {
			for x := range size {
				for i, v := range skyPixel(img, x, y) {
					sum[i] += float64(v) / (size * size / 2)
				}
			}
		}
		return sum
	}
	gradient := func(color string) *engine.RenderSky {
		return &engine.RenderSky{Mode: "gradient", TopColor: color, HorizonColor: color, BottomColor: color}
	}
	if red, blue := mean(draw(&engine.RenderOcean{}, gradient("#ff0000"))), mean(draw(&engine.RenderOcean{}, gradient("#0000ff"))); red[0] < red[2]+20 || blue[2] < blue[0]+20 {
		t.Errorf("under a red sky the sea is %.0f, under a blue one %.0f", red, blue)
	}
	toward := mean(draw(&engine.RenderOcean{}, &engine.RenderSky{Mode: "physical", SunDirection: [3]float64{0, 0.3, -1}}))
	behind := mean(draw(&engine.RenderOcean{}, &engine.RenderSky{Mode: "physical", SunDirection: [3]float64{0, 0.3, 1}}))
	if toward[0] <= behind[0]+5 {
		t.Errorf("the sea is %.0f toward the sun and %.0f away from it", toward, behind)
	}
	if img := draw(nil, gradient("#ff0000")); !bytes.Equal(img.Pix, drawOceanScene(t, engine.RenderBundle{Environment: engine.RenderEnvironment{Sky: gradient("#ff0000")},
		Camera: engine.RenderCamera{Y: 3, Z: 5, RotationX: 0.4, FOV: 1, Near: 0.1, Far: 5000}}, size, 9).Pix) {
		t.Error("a scene without an ocean moves")
	}
}

func drawOceanScene(t *testing.T, b engine.RenderBundle, size int, seconds float64) *image.RGBA {
	t.Helper()
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	if err := r.Frame(b, size, size, seconds); err != nil {
		t.Fatal(err)
	}
	return device.Framebuffer()
}
