package bundle

import (
	"bytes"
	"fmt"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/oceanspec"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
)

func TestSwellFoamIsTheScenes(t *testing.T) {
	if foamTau != scene.OceanFoam.Tau || foamGain != scene.OceanFoam.Gain {
		t.Errorf("foam lasts %v s with a gain of %v, and scene.OceanFoam says %v and %v", foamTau, foamGain, scene.OceanFoam.Tau, scene.OceanFoam.Gain)
	}
}

// TestSwellMovesWithTheGoWaves puts a small red box just above and just below the sum of
// the waves of package oceanspec, which moves boats, and looks down on it.
func TestSwellMovesWithTheGoWaves(t *testing.T) {
	spectrum := engine.RenderOceanSpectrum{WindSpeed: 18, Fetch: 800, PeakEnhancement: 2, Spread: 4, Swell: 0.5, SwellDirection: 100, Seed: 9, TimeScale: 2, DriftX: 0.7, DriftZ: -0.4}
	params := oceanspec.Params{WindSpeed: 18, FetchKm: 800, Gamma: 2, Spread: 4, Swell: 0.5, WindDir: oceanspec.Direction(20), SwellDir: oceanspec.Direction(100), Seed: 9}
	var waves []oceanspec.Wave
	for i, c := range oceanCascades {
		waves = append(waves, oceanspec.Bins(params, oceanspec.Cascade{Size: c.tile, KMin: c.low, KMax: c.high}, i)...)
	}
	const size = 21
	highest, lowest := -10.0, 10.0
	for i, seconds := range []float64{0, 1.7, 40, 333} {
		// The widest texture has a texel every 25 m, and between them it is a little flat.
		at := oceanspec.Point{X: 25 * float64(i), Z: -50 * float64(i)}
		var water [1]oceanspec.Sample
		// The water drifts, and its clock runs twice as fast.
		oceanspec.SampleSparseInto(waves, []oceanspec.Point{at}, 2*seconds, water[:])
		x, z := at.X+0.7*seconds, at.Z-0.4*seconds
		height := water[0].Height
		shows := func(y float64) bool {
			b := engine.RenderBundle{
				// Without choppiness the water moves up and down only. Zero is the default of 0.6.
				Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &engine.RenderOcean{WindDirection: 20, Choppiness: 1e-9, Spectrum: &spectrum}}},
				Camera:      engine.RenderCamera{X: x, Y: 25, Z: z, RotationX: math.Pi / 2, FOV: 0.02, Near: 0.1, Far: 5000},
				Materials:   []engine.RenderMaterial{{Kind: "flat", Color: "#ff0000"}},
				InstancedMeshes: []engine.RenderInstancedMesh{{ID: "box", Kind: "box", Width: 0.1, Height: 0.001, Depth: 0.1, InstanceCount: 1,
					Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1}}},
			}
			c := skyPixel(drawOceanScene(t, b, size, seconds), size/2, size/2)
			return c[0] > 200 && c[1] < 60
		}
		if !shows(height+0.05) || shows(height-0.05) {
			t.Errorf("after %g s the sea at %g, %g isn't %g high", seconds, x, z, height)
		}
		highest, lowest = max(highest, height), min(lowest, height)
	}
	if highest-lowest < 1 {
		t.Errorf("the sea moves from %g to %g only", lowest, highest)
	}
}

func TestSwellClock(t *testing.T) {
	var c swellClock
	o := engine.RenderOcean{Choppiness: 0.5, Spectrum: &engine.RenderOceanSpectrum{WindSpeed: 10, Seed: 1, TimeScale: 2, DriftX: 3, TransitionSeconds: 4}}
	at := func(seconds, x float64) { c.advance(&o, x, 0, seconds) }
	check := func(what string, got, want any) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s: %v, want %v", what, got, want)
		}
	}
	at(10, 0)
	check("the first picture is of its time", []any{c.waves, c.waterX, c.step, c.changed, c.shift}, []any{20.0, 30.0, 0.0, true, [2]int{}})
	at(10.125, 0)
	check("an eighth of a second", []any{c.waves, c.step, c.changed}, []any{20.25, 0.125, false})
	at(15, 100)
	check("a long wait adds little foam", c.step, swellMaxStep)
	// The camera went 100 m and the water about 14.6 m, in cells of half a metre.
	check("the foam stays on the water", c.shift[0] >= 170 && c.shift[0] <= 171, true)
	at(14, 100)
	check("time that runs back", []any{c.waves, c.step}, []any{30.0, 0.0})

	o.Spectrum.WindSpeed = 20
	at(20, 100)
	check("a change starts slowly", []any{c.values[seaWind].now, c.changed}, []any{10.0, false})
	at(22, 100)
	check("halfway", []any{c.values[seaWind].now, c.changed}, []any{15.0, true})
	at(30, 100)
	check("in the end", []any{c.values[seaWind].now, c.changed}, []any{20.0, true})
	at(31, 100)
	check("then", c.changed, false)
	o.Choppiness = 1
	at(32, 100)
	at(33, 100)
	check("choppiness needs no new spectrum", []any{c.values[seaChoppiness].now, c.changed}, []any{0.625, false})
	o.Spectrum.Seed = 2
	at(34, 100)
	check("another seed", c.changed, true)
}

// TestSwellAcrossFrames keeps one renderer: the sea moves on, it can change to the plain
// waves and back, and foam appears where waves break and stays for a while.
func TestSwellAcrossFrames(t *testing.T) {
	const size = 48
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	storm := engine.RenderOceanSpectrum{WindSpeed: 25, Seed: 3, TimeScale: 1e-9}
	draw := func(o engine.RenderOcean, seconds float64) (pix []byte, light float64) {
		t.Helper()
		b := engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &o}},
			Camera: engine.RenderCamera{Y: 25, RotationX: math.Pi / 2, FOV: 1, Near: 0.1, Far: 5000}}
		if err := r.Frame(b, size, size, seconds); err != nil {
			t.Fatal(err)
		}
		pix = bytes.Clone(device.Framebuffer().Pix)
		for i := 0; i < len(pix); i += 4 {
			light += float64(pix[i]) / (size * size)
		}
		return pix, light
	}
	sea := engine.RenderOcean{Choppiness: 1, Foam: 1, Spectrum: &storm}
	calm, before := draw(sea, 1)
	storm.FoamThreshold = 0.8
	_, first := draw(sea, 1.1)
	_, later := draw(sea, 1.35)
	if first < before+0.5 || later < first+0.5 {
		t.Errorf("breaking waves change the light of the sea from %.2f to %.2f and then %.2f", before, first, later)
	}
	storm.FoamThreshold = 0
	if _, left := draw(sea, 1.4); left < before+0.5 {
		t.Errorf("the foam is gone at once: %.2f, and %.2f without any", left, before)
	}
	plain, _ := draw(engine.RenderOcean{Choppiness: 1, Foam: 1}, 1.5)
	if bytes.Equal(plain, calm) {
		t.Error("the spectrum looks like the plain waves")
	}
	storm.TimeScale = 1
	still, _ := draw(sea, 60)
	if moved, _ := draw(sea, 61); bytes.Equal(still, moved) {
		t.Error("the sea stands still")
	}
}

// TestSwellAfterAFrameWithoutASurface loses the first frame. Its commands were never
// submitted, so the next frame has to make the spectrum, or the sea stays flat.
func TestSwellAfterAFrameWithoutASurface(t *testing.T) {
	device := &unavailableSurfaceDevice{fakeDevice: newFakeDevice(), unavailable: true}
	r, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Ocean: &engine.RenderOcean{Spectrum: &engine.RenderOceanSpectrum{}}}},
		Camera: engine.RenderCamera{Y: 5, FOV: 1, Near: 0.1, Far: 100}}
	if err := r.Frame(b, 32, 32, 0); err == nil {
		t.Fatal("a frame without a surface succeeded")
	}
	device.unavailable = false
	for frame, want := range [...]int{swellCascades, 0} {
		if err := r.Frame(b, 32, 32, float64(frame+1)); err != nil {
			t.Fatal(err)
		}
		spectra := 0
		for _, pass := range device.encoders[len(device.encoders)-1].computePasses {
			if pass.label == "bundle.ocean.ocean_spectrum" {
				spectra++
			}
		}
		if spectra != want {
			t.Errorf("frame %d after the lost one makes %d spectra, want %d", frame+1, spectra, want)
		}
	}
}
