package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// A program that changes the sway of a mesh, and nothing else, sees the change.
func TestSwayChangesWithoutNewTransforms(t *testing.T) {
	draw := func(r *Renderer, d *headless.Device, sway float64) []byte {
		t.Helper()
		b := engine.RenderBundle{
			Camera:      engine.RenderCamera{Z: 5, FOV: 0.9, Near: 0.1, Far: 50},
			Environment: engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 1, World: &engine.RenderWorld{Wind: &engine.RenderWind{DirectionX: 1, Speed: 10}}},
			Materials:   []engine.RenderMaterial{{Color: "#ffffff"}},
			InstancedMeshes: []engine.RenderInstancedMesh{{ID: "reed", Kind: "box", Width: 0.2, Height: 2, Depth: 0.2, InstanceCount: 1,
				Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}, Wind: &engine.RenderInstancedWind{Sway: sway, Height: 1}}},
		}
		if err := r.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
		return append([]byte(nil), d.Framebuffer().Pix...)
	}
	start := func() (*Renderer, *headless.Device) {
		device, surface := headless.New(64, 64)
		r, err := New(Config{Device: device, Surface: surface})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(r.Destroy)
		return r, device
	}
	kept, device := start()
	still := draw(kept, device, 0)
	bent := draw(kept, device, 1)
	fresh, freshDevice := start()
	if string(bent) == string(still) || string(bent) != string(draw(fresh, freshDevice, 1)) {
		t.Error("the renderer keeps the old sway")
	}
	if string(draw(kept, device, 0)) != string(still) {
		t.Error("the mesh stays bent")
	}
}

func TestWindReachCoversEveryBend(t *testing.T) {
	wind := &engine.RenderWind{DirectionX: 0.6, DirectionZ: -0.8, Speed: 12, Gust: 0.7}
	mesh := &engine.RenderInstancedWind{Sway: 0.9, Height: 3}
	// The strongest gust and flutter, for a vertex at the full height.
	bend := 0.9 * 12 * 0.1 * 1.7 * 3
	if got, want := float64(windReach(wind, mesh)), math.Hypot(bend, 0.3*bend); math.Abs(got-want) > 1e-5 {
		t.Errorf("the reach is %g, want %g", got, want)
	}
	if windReach(nil, mesh) != 0 || windReach(wind, nil) != 0 || windReach(wind, &engine.RenderInstancedWind{Height: 3}) != 0 {
		t.Error("a mesh that stands still has a reach")
	}
}

func TestWindLane(t *testing.T) {
	for want, wind := range map[uint32]*engine.RenderInstancedWind{
		0:          nil,
		0x40003800: {Sway: 0.5, Height: 2},
		0x14193c00: {Sway: 1}, // a height of zero is a millimetre
		0x7bff3c00: {Sway: 1, Height: math.Inf(1)},
	} {
		if got := windLane(wind); got != want {
			t.Errorf("%+v packs to %#x, want %#x", wind, got, want)
		}
	}
	if windLane(&engine.RenderInstancedWind{Sway: math.NaN()}) != 0 {
		t.Error("a sway that is no number moves the mesh")
	}
	// Without wind, windOffset divides by the distance between the gusts.
	if windUniform(nil, 3)[1][1] != 1 || windUniform(&engine.RenderWind{}, 3)[1][1] != 1 {
		t.Error("the gusts have no distance")
	}
}
