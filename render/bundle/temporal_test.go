//go:build !js || !wasm

package bundle

import (
	"image"
	"math"
	"reflect"
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

// temporalScene is a turned box of one color before a dark background. Its edges
// cross the pixels at shallow angles.
func temporalScene(taa bool) engine.RenderBundle {
	box := lookBox("box", 0, 1.2, 0)
	box.Transforms = trs(0.31, 0.17, 0, 0.35, 0.2)
	b := engine.RenderBundle{
		Background: "#101010", Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Environment: engine.RenderEnvironment{ToneMapping: "none"},
		Materials:   []engine.RenderMaterial{{Kind: "flat", Color: "#e0e0e0"}}, InstancedMeshes: []engine.RenderInstancedMesh{box},
	}
	if taa {
		b.PostEffects = []engine.RenderPostEffect{{Kind: "taa"}}
	}
	return b
}

// trs turns around Z, then around Y, and moves.
func trs(x, y, z, aroundZ, aroundY float64) []float64 {
	sz, cz := math.Sincos(aroundZ)
	sy, cy := math.Sincos(aroundY)
	return []float64{cy * cz, sz, -sy * cz, 0, -cy * sz, cz, sy * sz, 0, sy, 0, cy, 0, x, y, z, 1}
}

type temporalRig struct {
	t        *testing.T
	device   *headless.Device
	renderer *Renderer
	size     int
	time     float64
}

func newTemporalRig(t *testing.T, size int, config Config) *temporalRig {
	t.Helper()
	device, surface := headless.New(size, size)
	config.Device, config.Surface = device, surface
	renderer, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(renderer.Destroy)
	return &temporalRig{t: t, device: device, renderer: renderer, size: size}
}

func (g *temporalRig) frame(b engine.RenderBundle) *image.RGBA {
	g.t.Helper()
	g.time += 0.016
	if err := g.renderer.Frame(b, g.size, g.size, g.time); err != nil {
		g.t.Fatal(err)
	}
	picture := *g.device.Framebuffer()
	picture.Pix = slices.Clone(picture.Pix)
	return &picture
}

// apart is the root of the mean square difference of green.
func apart(a, b *image.RGBA) float64 {
	sum := 0.0
	for i := 1; i < len(a.Pix); i += 4 {
		d := float64(a.Pix[i]) - float64(b.Pix[i])
		sum += d * d
	}
	return math.Sqrt(sum / float64(len(a.Pix)/4))
}

// supersampled draws the scene eight times larger and averages it down.
func supersampled(t *testing.T, b engine.RenderBundle, size int) *image.RGBA {
	const by = 8
	large := newTemporalRig(t, size*by, Config{}).frame(b)
	out := image.NewRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		for x := range size {
			var sum [4]int
			for i := range by * by {
				at := large.PixOffset(x*by+i%by, y*by+i/by)
				for c := range sum {
					sum[c] += int(large.Pix[at+c])
				}
			}
			for c := range sum {
				out.Pix[out.PixOffset(x, y)+c] = uint8(sum[c] / (by * by))
			}
		}
	}
	return out
}

// TestTemporalFramesApproachManySamples compares a scene at rest with a picture of
// 64 samples per pixel. The first frame has no history and is that of FXAA.
func TestTemporalFramesApproachManySamples(t *testing.T) {
	want := supersampled(t, temporalScene(false), 48)
	fxaa := newTemporalRig(t, 48, Config{}).frame(temporalScene(false))
	rig := newTemporalRig(t, 48, Config{})
	first := rig.frame(temporalScene(true))
	if !slices.Equal(first.Pix, fxaa.Pix) {
		t.Errorf("the first frame differs from FXAA by %.2f", apart(first, fxaa))
	}
	var last *image.RGBA
	for range 24 {
		last = rig.frame(temporalScene(true))
	}
	if smooth, plain := apart(last, want), apart(fxaa, want); smooth > plain/2 {
		t.Errorf("after 24 frames the picture is %.2f from 64 samples, FXAA %.2f; want at most half", smooth, plain)
	}
}

// TestTemporalHistoryFollowsTheCamera pans past the box, then past nothing. The
// picture must stay close to that of a camera at rest in the same place.
func TestTemporalHistoryFollowsTheCamera(t *testing.T) {
	for _, mode := range []string{"", "orthographic"} {
		b := temporalScene(true)
		b.Camera.Mode = mode
		b.Camera.Left, b.Camera.Right, b.Camera.Top, b.Camera.Bottom = -2.5, 2.5, 2.5, -2.5
		rig := newTemporalRig(t, 64, Config{})
		var moving *image.RGBA
		for range 20 {
			b.Camera.X += 0.03
			b.Camera.RotationY += 0.002
			moving = rig.frame(b)
		}
		if !rig.renderer.temporalReady {
			t.Errorf("mode %q: a slow camera drops the history", mode)
		}
		want := supersampled(t, func() engine.RenderBundle { c := b; c.PostEffects = nil; return c }(), 64)
		b.PostEffects = nil
		plain := newTemporalRig(t, 64, Config{}).frame(b)
		if got, limit := apart(moving, want), apart(plain, want); got > limit {
			t.Errorf("mode %q: behind a moving camera the picture is %.2f from 64 samples, FXAA %.2f", mode, got, limit)
		}
	}
}

// TestTemporalHistoryLeavesNoTrail moves the box away. Its old place must show the
// background in the very next frame.
func TestTemporalHistoryLeavesNoTrail(t *testing.T) {
	rig := newTemporalRig(t, 48, Config{})
	b := temporalScene(true)
	for range 12 {
		rig.frame(b)
	}
	b.InstancedMeshes = []engine.RenderInstancedMesh{lookBox("box", 0, 1.2, 0)}
	b.InstancedMeshes[0].Transforms = trs(40, 0, 0, 0, 0)
	picture := rig.frame(b)
	for i := 1; i < len(picture.Pix); i += 4 {
		if picture.Pix[i] > 20 {
			t.Fatalf("pixel %d still shows %d of the box that left", i/4, picture.Pix[i])
		}
	}
}

func TestTemporalHistoryResets(t *testing.T) {
	steady := temporalScene(true)
	change := func(edit func(*engine.RenderBundle)) engine.RenderBundle {
		b := temporalScene(true)
		edit(&b)
		return b
	}
	for name, tc := range map[string]struct {
		next  engine.RenderBundle
		pause float64
		keeps bool
	}{
		"at rest":                 {steady, 0, true},
		"at rest after a pause":   {steady, 9, true},
		"a step":                  {change(func(b *engine.RenderBundle) { b.Camera.X = 0.1 }), 0, true},
		"a step after a pause":    {change(func(b *engine.RenderBundle) { b.Camera.X = 0.1 }), 9, false},
		"a jump":                  {change(func(b *engine.RenderBundle) { b.Camera.X = 2.1 }), 0, false},
		"a turn of 70 degrees":    {change(func(b *engine.RenderBundle) { b.Camera.RotationY = 1.22 }), 0, false},
		"another lens":            {change(func(b *engine.RenderBundle) { b.Camera.FOV = 0.9 }), 0, false},
		"a frame without effects": {temporalScene(false), 0, false},
	} {
		rig := newTemporalRig(t, 16, Config{})
		rig.frame(steady)
		rig.frame(steady)
		rig.time += tc.pause
		rig.frame(tc.next)
		if got := rig.renderer.temporalReady; got != tc.keeps {
			t.Errorf("%s: history kept = %t, want %t", name, got, tc.keeps)
		}
	}
}

// TestTemporalResourcesFollowTheEffect also checks that a frame without the effect
// builds nothing, and that a frame at rest allocates no new objects.
func TestTemporalResourcesFollowTheEffect(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(b engine.RenderBundle, size int) {
		t.Helper()
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame(temporalScene(false), 32)
	if r.temporalPipeline != nil || r.temporalHistory[0] != nil {
		t.Error("a frame without the effect builds its resources")
	}
	for range 3 {
		frame(temporalScene(true), 32)
	}
	textures, groups := len(d.textures), len(d.bindGroups)
	frame(temporalScene(true), 32)
	if len(d.textures) != textures || len(d.bindGroups) != groups {
		t.Errorf("a frame at rest makes %d textures and %d bind groups", len(d.textures)-textures, len(d.bindGroups)-groups)
	}
	frame(temporalScene(true), 48)
	if r.temporalReady {
		t.Error("the history survives another size")
	}
	frame(temporalScene(false), 48)
	if !reflect.ValueOf(r.temporalLayer).IsZero() {
		t.Errorf("the effect leaves %+v behind", r.temporalLayer)
	}
}

// TestTemporalNeedsFloatTargets runs FXAA and says so where the scene has no float
// target to keep a history in.
func TestTemporalNeedsFloatTargets(t *testing.T) {
	rig := newTemporalRig(t, 16, Config{HDRMemoryBudgetBytes: 1})
	if rig.renderer.hdrFormat == gpu.FormatRGBA16Float {
		t.Fatal("the budget leaves a float target")
	}
	rig.frame(temporalScene(true))
	rig.frame(temporalScene(true))
	if rig.renderer.temporalActive {
		t.Error("the effect runs without a float target")
	}
	if notes := rig.renderer.Stats().Unsupported; len(notes) != 1 || notes[0].Target != "taa" {
		t.Errorf("reports %+v, want one about taa", notes)
	}
}
