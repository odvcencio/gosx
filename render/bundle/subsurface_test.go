//go:build !js || !wasm

package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

// TestSubsurfaceKernelMatchesTheBrowser compares with the numbers that
// computeSeparableSSSKernel of the browser runtime gives.
func TestSubsurfaceKernelMatchesTheBrowser(t *testing.T) {
	for samples, half := range map[int][][4]float64{
		5: {{0.01109657, 0.000009993446, 2.102862e-9, -2}, {0.03932288, 0.0009130028, 0.00006178336, -0.7071068}, {0.8991611, 0.9981540, 0.9998764, 0}},
		11: {{0.006378434, 0.000007817666, 1.894402e-9, -2}, {0.01083485, 0.00003226060, 5.879866e-7, -1.431084}, {0.01757937, 0.0001517462, 0.00001909172, -0.9295160},
			{0.02974426, 0.003350097, 0.0001200690, -0.5059644}, {0.06649002, 0.04181285, 0.01379435, -0.1788854}, {0.7379462, 0.9092904, 0.9721318, 0}},
	} {
		kernel := subsurfaceKernel(samples)
		if len(kernel) != samples {
			t.Fatalf("%d samples give %d", samples, len(kernel))
		}
		for i, want := range half {
			mirrored := want
			mirrored[3] = -want[3]
			for c := range want {
				for at, w := range map[int]float64{i: want[c], samples - 1 - i: mirrored[c]} {
					if got := float64(kernel[at][c]); math.Abs(got-w) > 1e-6*math.Abs(w)+1e-12 {
						t.Errorf("%d samples: number %d of sample %d is %g, want %g", samples, c, at, got, w)
					}
				}
			}
		}
	}
}

func TestSubsurfaceSettingsHaveDefaultsAndLimits(t *testing.T) {
	for _, tc := range []struct{ in, want engine.RenderSubsurface }{
		{engine.RenderSubsurface{}, engine.RenderSubsurface{ScatterRadius: 1.5, Samples: 11}},
		{engine.RenderSubsurface{ScatterRadius: 3, Samples: 6}, engine.RenderSubsurface{ScatterRadius: 3, Samples: 7}},
		{engine.RenderSubsurface{ScatterRadius: -1, Samples: -4}, engine.RenderSubsurface{Samples: 3}},
		{engine.RenderSubsurface{ScatterRadius: math.Inf(1), Samples: 99}, engine.RenderSubsurface{ScatterRadius: 1e6, Samples: 15}},
		{engine.RenderSubsurface{ScatterRadius: math.NaN()}, engine.RenderSubsurface{ScatterRadius: 1.5, Samples: 11}},
	} {
		if got := normalizeSubsurface(tc.in); got != tc.want {
			t.Errorf("%+v becomes %+v, want %+v", tc.in, got, tc.want)
		}
	}
}

func TestSubsurfaceResourcesFollowTheScene(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(size int, radius, strength float64) {
		t.Helper()
		b := cornerScene()
		for i := range b.InstancedMeshes {
			b.InstancedMeshes[i].MaterialIndex = 0
		}
		b.Materials = []engine.RenderMaterial{{Key: "skin", Color: "#e0b8a0", Subsurface: strength}}
		if radius > 0 {
			b.Environment.World = &engine.RenderWorld{Subsurface: &engine.RenderSubsurface{ScatterRadius: radius}}
		}
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	idle := func(what string) {
		t.Helper()
		if r.subsurfacePipeline != nil || r.subsurfaceUniforms[0] != nil || r.strengths.targets[0] != nil || r.strengths.active {
			t.Errorf("%s: the effect holds resources", what)
		}
	}
	frame(32, 0, 1)
	idle("a scene that does not ask for it")
	frame(32, 2, 0)
	idle("a scene without a material for it")
	for range 3 {
		frame(32, 2, 1)
	}
	if !r.strengths.active || r.subsurfaceGroups[0] == nil || r.subsurfaceGroups[1] == nil {
		t.Fatal("the effect does not run")
	}
	textures, groups := len(d.textures), len(d.bindGroups)
	frame(32, 2, 1)
	frame(32, 2, 1)
	if len(d.textures) != textures || len(d.bindGroups) != groups {
		t.Errorf("frames at rest make %d textures and %d bind groups", len(d.textures)-textures, len(d.bindGroups)-groups)
	}
	frame(32, 5, 1)
	if r.subsurfaceWritten.ScatterRadius != 5 {
		t.Errorf("a new radius is not written: %+v", r.subsurfaceWritten)
	}
	frame(48, 5, 1)
	if r.strengths.size != [2]int{48, 48} || r.subsurfaceReads[0][2] != r.strengths.views[0] {
		t.Errorf("after a resize the target is %v, or the effect reads the old one", r.strengths.size)
	}
	frame(48, 0, 1)
	idle("after the setting is gone")
	frame(48, 5, 1)
	if !r.strengths.active || r.subsurfaceGroups[0] == nil {
		t.Error("the effect does not come back")
	}
}
