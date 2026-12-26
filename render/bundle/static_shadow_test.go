package bundle

import (
	"errors"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// A static shadow caster draws into its own layer, and only when it changes.

func countStaticShadowPasses(enc *fakeEncoder) int {
	count := 0
	for _, pass := range enc.passes {
		if pass.desc.Label == "bundle.shadow.static" {
			count++
		}
	}
	return count
}

func staticShadowBundle(lightX float64, x float64, static bool) engine.RenderBundle {
	transform := identityTransform()
	transform[12] = x
	return engine.RenderBundle{
		Camera:    engine.RenderCamera{Z: 6, FOV: 1, Near: 0.1, Far: 100},
		Materials: []engine.RenderMaterial{{Kind: "standard", Color: "#ffffff"}},
		Lights: []engine.RenderLight{{
			Kind: "directional", Intensity: 1, CastShadow: true,
			DirectionX: lightX, DirectionY: -1, DirectionZ: 0,
		}},
		InstancedMeshes: []engine.RenderInstancedMesh{{
			ID: "bowl", Kind: "cube", MaterialIndex: 0, InstanceCount: 1,
			Transforms: transform, CastShadow: true, StaticShadow: static,
		}},
	}
}

// TestStaticShadowLayerDrawsOnlyWhenItChanges pins the cache. A PASS PROVES: the
// static layer is drawn on the first frame, skipped on identical frames, and
// drawn again when the light direction or a static caster's transform changes.
// It does not prove the pixels; TestStaticShadowShadowsGeometryTheCascadesMiss in
// render/gpu/headless does.
func TestStaticShadowLayerDrawsOnlyWhenItChanges(t *testing.T) {
	device := newFakeDevice()
	renderer, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer renderer.Destroy()
	frame := func(b engine.RenderBundle) (static, cascades int) {
		before := len(device.encoders)
		if err := renderer.Frame(b, 320, 180, 0); err != nil {
			t.Fatalf("Frame: %v", err)
		}
		enc := device.encoders[before]
		return countStaticShadowPasses(enc), countShadowPasses(enc)
	}

	if static, _ := frame(staticShadowBundle(0.3, 0, true)); static != 1 {
		t.Fatalf("first frame drew %d static passes, want 1", static)
	}
	for i := 0; i < 3; i++ {
		if static, _ := frame(staticShadowBundle(0.3, 0, true)); static != 0 {
			t.Fatalf("identical frame %d drew %d static passes, want 0", i+2, static)
		}
	}
	if static, _ := frame(staticShadowBundle(0.5, 0, true)); static != 1 {
		t.Fatalf("a new light direction drew %d static passes, want 1", static)
	}
	if static, _ := frame(staticShadowBundle(0.5, 4, true)); static != 1 {
		t.Fatalf("a moved static caster drew %d static passes, want 1", static)
	}
	if static, _ := frame(staticShadowBundle(0.5, 4, true)); static != 0 {
		t.Fatalf("the frame after that drew %d static passes, want 0", static)
	}
	if got := renderer.staticShadowPassCount; got != 3 {
		t.Fatalf("staticShadowPassCount = %d, want 3", got)
	}
}

// TestStaticShadowCasterLeavesTheCascades pins that a static caster is drawn
// once, in its layer: the cascades have nothing to cast, so they clear. A mesh
// without the flag keeps drawing into the cascades and records no static pass.
func TestStaticShadowCasterLeavesTheCascades(t *testing.T) {
	device := newFakeDevice()
	renderer, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer renderer.Destroy()
	if err := renderer.Frame(staticShadowBundle(0.3, 0, false), 320, 180, 0); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	enc := device.encoders[0]
	if got := countStaticShadowPasses(enc); got != 0 {
		t.Fatalf("an unflagged caster drew %d static passes, want 0", got)
	}
	if !renderer.frameCastsShadow(new(staticShadowBundle(0.3, 0, false))) {
		t.Fatal("an unflagged caster no longer reaches the cascades")
	}
	if err := renderer.Frame(staticShadowBundle(0.3, 0, true), 320, 180, 0); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	if renderer.frameCastsShadow(new(staticShadowBundle(0.3, 0, true))) {
		t.Fatal("a static caster still reaches the cascades while the static layer is active")
	}
}

// TestStaticShadowLightMatrixCoversTheBox: the corners of the static box land
// inside the map.
func TestStaticShadowLightMatrixCoversTheBox(t *testing.T) {
	lo, hi := [3]float32{-40, 10, -5}, [3]float32{40, 30, 5}
	dir := [3]float32{0.6, -0.8, 0}
	m := staticShadowLightMatrix(dir, lo, hi)
	for _, x := range []float32{lo[0], hi[0]} {
		for _, y := range []float32{lo[1], hi[1]} {
			for _, z := range []float32{lo[2], hi[2]} {
				p := transformPoint(m, [3]float32{x, y, z})
				for axis := 0; axis < 3; axis++ {
					if math.Abs(float64(p[axis])) > 1.0001 {
						t.Errorf("corner %v lands outside the map on axis %d: %v", [3]float32{x, y, z}, axis, p)
					}
				}
			}
		}
	}
}

type unavailableSurfaceDevice struct {
	*fakeDevice
	unavailable bool
}

func (d *unavailableSurfaceDevice) AcquireSurfaceView(surface gpu.Surface) (gpu.TextureView, error) {
	if d.unavailable {
		return nil, errors.New("surface unavailable")
	}
	return d.fakeDevice.AcquireSurfaceView(surface)
}

func TestStaticShadowRetriesAfterSurfaceAcquireFailure(t *testing.T) {
	device := &unavailableSurfaceDevice{fakeDevice: newFakeDevice()}
	renderer, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	if err := renderer.Frame(staticShadowBundle(0.3, 0, false), 320, 180, 0); err != nil {
		t.Fatal(err)
	}

	b := staticShadowBundle(0.3, 0, true)
	device.unavailable = true
	if err := renderer.Frame(b, 320, 180, 1); err == nil {
		t.Fatal("expected surface acquisition to fail")
	}
	if renderer.staticShadowPassCount != 0 {
		t.Fatal("the aborted shadow pass was counted as submitted")
	}
	device.unavailable = false
	if err := renderer.Frame(b, 320, 180, 2); err != nil {
		t.Fatal(err)
	}
	retry := device.encoders[len(device.encoders)-1]
	if got := countStaticShadowPasses(retry); got != 1 {
		t.Fatalf("retry recorded %d static passes, want 1", got)
	}
	if got := countShadowPasses(retry); got != cascadeCount {
		t.Fatalf("retry cleared %d cascades, want %d", got, cascadeCount)
	}
}

func TestStaticShadowMaskUsesDedicatedPipelineAndInvalidates(t *testing.T) {
	device := newFakeDevice()
	renderer, err := New(Config{Device: device, Surface: fakeSurface{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer renderer.Destroy()
	scene := staticShadowBundle(0.3, 0, true)
	for _, tc := range []struct {
		cutoff       float64
		draw, masked bool
	}{
		{0, true, false}, {0, false, false}, {.4, true, true}, {.4, false, false}, {.7, true, true}, {0, true, false},
	} {
		scene.Materials[0].AlphaCutoff = tc.cutoff
		start := len(device.encoders)
		if err := renderer.Frame(scene, 320, 180, 0); err != nil {
			t.Fatal(err)
		}
		enc := device.encoders[start]
		drew := countStaticShadowPasses(enc) > 0
		masked := false
		for _, pass := range enc.passes {
			if pass.desc.Label != "bundle.shadow.static" {
				continue
			}
			for _, label := range pass.pipelineLabels {
				if label == "bundle.shadow.mask" {
					masked = true
				}
			}
		}
		if drew != tc.draw || masked != tc.masked {
			t.Fatalf("cutoff %g drew=%v masked=%v, want %v %v", tc.cutoff, drew, masked, tc.draw, tc.masked)
		}
	}
}
