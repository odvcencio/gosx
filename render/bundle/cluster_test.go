package bundle

import (
	"encoding/binary"
	"math"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
)

func clusterScene(lights int) engine.RenderBundle {
	b := engine.RenderBundle{
		Camera:      engine.RenderCamera{Z: 6, FOV: 0.9, Near: 0.1, Far: 50},
		Environment: engine.RenderEnvironment{World: &engine.RenderWorld{ClusteredLighting: true}},
		Materials:   []engine.RenderMaterial{{Color: "#ffffff"}},
		InstancedMeshes: []engine.RenderInstancedMesh{{ID: "box", Kind: "box", Width: 1, Height: 1, Depth: 1, InstanceCount: 1,
			Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}}},
	}
	for i := range lights {
		b.Lights = append(b.Lights, engine.RenderLight{Kind: "point", Color: "#ffffff", Intensity: 1, Range: 2, X: float64(i % 7), Z: 1})
	}
	return b
}

// clusterFrame draws a frame and returns the dispatches that build the lists, and
// whether the lit shader reads them.
func clusterFrame(t *testing.T, r *Renderer, d *fakeDevice, b engine.RenderBundle, width, height int) (built []fakeDispatch, used bool) {
	t.Helper()
	d.queue.writes = nil
	encoders := len(d.encoders)
	if err := r.Frame(b, width, height, 0); err != nil {
		t.Fatal(err)
	}
	for _, encoder := range d.encoders[encoders:] {
		for _, pass := range encoder.computePasses {
			if label := pass.label; strings.HasPrefix(label, "bundle.clusters.") {
				built = append(built, pass.dispatches...)
			}
		}
	}
	for _, write := range d.queue.writes {
		if write.buffer == r.sceneUniformBuf {
			used = slices.ContainsFunc(write.data[992:1008], func(b byte) bool { return b != 0 })
		}
	}
	return built, used
}

func TestLightListsFollowTheirInputs(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: &fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	// 1920 by 1080 pixels in cells of 120: 16 columns, 9 rows and 24 slices.
	full := []fakeDispatch{{1, 1, 1}, {16 * 9 * 24 / 32, 1, 1}}
	b := clusterScene(20)
	expect := func(name string, want []fakeDispatch) {
		t.Helper()
		if got, used := clusterFrame(t, r, d, b, 1920, 1080); !slices.Equal(got, want) || !used {
			t.Errorf("%s: dispatches %v, want %v; the shader reads the lists: %t", name, got, want, used)
		}
	}
	expect("the first frame", full)
	expect("the same frame", nil)
	b.Camera.X = 1
	expect("a camera that moved", full)
	b.Camera.FOV = 1
	expect("another lens", full)
	b.Lights[3].X = 9
	expect("a light that moved", full)
	b.Lights = append(b.Lights, b.Lights[:50-20]...)
	b.Lights = append(b.Lights, b.Lights[:20]...)
	expect("more lights than the buffer held", []fakeDispatch{{2, 1, 1}, full[1]})
	expect("the same lights again", nil)

	b.Environment.World.ClusteredLighting = false
	b.Lights[3].X = 8
	if built, used := clusterFrame(t, r, d, b, 1920, 1080); len(built) != 0 || used {
		t.Errorf("without the setting the frame builds %v, and reads the lists: %t", built, used)
	}
	b.Environment.World.ClusteredLighting = true
	expect("a light that moved while the setting was off", []fakeDispatch{{2, 1, 1}, full[1]})

	// The lists of a frame that never reached the device are not there.
	b.Camera.X = 2
	b.Environment.EnvMap = "/env/studio.hdr"
	d.failBindLabel = "bundle.lit.bindgroup"
	failed := r.Frame(b, 1920, 1080, 0)
	d.failBindLabel, b.Environment.EnvMap = "", ""
	if failed == nil {
		t.Fatal("the frame was meant to fail")
	}
	expect("a frame after a failed one", []fakeDispatch{{2, 1, 1}, full[1]})
}

func TestLightListsAreForScenesTheyHelp(t *testing.T) {
	for name, c := range map[string]struct {
		lights int
		edit   func(*engine.RenderBundle)
		used   bool
	}{
		"few lights":                  {15, nil, false},
		"enough lights":               {16, nil, true},
		"as many as a list can name":  {256, nil, true},
		"more than the shader reads":  {300, nil, true}, // it draws the first 256
		"orthographic":                {20, func(b *engine.RenderBundle) { b.Camera.Mode, b.Camera.Near = "orthographic", 1 }, true},
		"a near plane behind the eye": {20, func(b *engine.RenderBundle) { b.Camera.Mode, b.Camera.Near = "orthographic", -5 }, false},
		"no depth":                    {20, func(b *engine.RenderBundle) { b.Camera.Near, b.Camera.Far = 5, 5 }, false},
	} {
		t.Run(name, func(t *testing.T) {
			d := newFakeDevice()
			r, err := New(Config{Device: d, Surface: &fakeSurface{}})
			if err != nil {
				t.Fatal(err)
			}
			defer r.Destroy()
			b := clusterScene(c.lights)
			if c.edit != nil {
				c.edit(&b)
			}
			if built, used := clusterFrame(t, r, d, b, 320, 200); used != c.used || (len(built) != 0) != c.used {
				t.Errorf("the frame builds %v and reads the lists: %t, want %t", built, used, c.used)
			}
		})
	}
}

// The slices grow with the distance in perspective and are equal without it.
func TestLightListInputs(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: &fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := clusterScene(200)
	b.Camera.Near, b.Camera.Far = 1, 4096
	for _, mode := range []string{"", "orthographic"} {
		b.Camera.Mode = mode
		clusterFrame(t, r, d, b, 1000, 500)
		var params, header []byte
		for _, write := range d.queue.writes {
			switch write.buffer {
			case r.clusters.params:
				params = write.data
			case r.clusters.lists:
				header = write.data
			}
		}
		word := func(data []byte, i int) uint32 { return binary.LittleEndian.Uint32(data[i*4:]) }
		var got []uint32
		for i := 4; i < 12; i++ {
			got = append(got, word(params, i))
		}
		flat := uint32(len(mode) / 12)
		if want := []uint32{1000, 500, 63, 16, 8, flat, 16 * 8 * 24, 64}; !slices.Equal(got, want) {
			t.Errorf("%q: the kernel gets %v, want %v", mode, got, want)
		}
		if got := []uint32{word(header, 0), word(header, 1), word(header, 2), word(header, 3), word(header, 4), word(header, 7)}; !slices.Equal(got, []uint32{16, 8, 63, flat, 24, 64}) {
			t.Errorf("%q: the shader gets %v", mode, got)
		}
		for slice, want := range map[int]float64{0: 1, 2: 2, 12: 64, 24: 4096} {
			if mode != "" {
				want = 1 + float64(slice)*4095/24
			}
			if got := float64(math.Float32frombits(word(params, 12+slice))); math.Abs(got-want) > 1e-3*want {
				t.Errorf("%q: slice %d starts at %g, want %g", mode, slice, got, want)
			}
		}
	}
}
