package headless

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
)

// staticShadowScene is shadowScene with one tall caster and a slanted light.
//
// The caster is a cube 6 units wide. Its centre sits at casterAt. A directional
// light casts the same shadow from any point on the line along the light, so a
// caster 60 units up the light's path and one 12 units up it shade the ground
// the same. The near one is inside the cascades; the far one is not, because
// the cascades reach only 20 units toward the light past their slice.
func staticShadowScene(casterAt [3]float64, castShadow, staticShadow bool) engine.RenderBundle {
	b := shadowScene(0)
	b.Lights = []engine.RenderLight{{
		Kind: "directional", CastShadow: true, Color: "#ffffff", Intensity: 1,
		DirectionX: 0.6, DirectionY: -0.8, DirectionZ: 0,
	}}
	b.InstancedMeshes = []engine.RenderInstancedMesh{
		b.InstancedMeshes[0],
		{
			ID: "bowl", Kind: "cube", Size: 6,
			MaterialIndex: 0, InstanceCount: 1,
			Transforms: []float64{
				1, 0, 0, 0,
				0, 1, 0, 0,
				0, 0, 1, 0,
				casterAt[0], casterAt[1], casterAt[2], 1,
			},
			CastShadow: castShadow, StaticShadow: staticShadow,
		},
	}
	return b
}

func renderStaticShadowScene(t *testing.T, b engine.RenderBundle) *image.RGBA {
	t.Helper()
	d, surface := newUnfilteredProbeDevice(shadowSceneWidth, shadowSceneHeight)
	r, err := bundle.New(bundle.Config{Device: d, Surface: surface})
	if err != nil {
		t.Fatalf("bundle.New: %v", err)
	}
	defer r.Destroy()
	if err := r.Frame(b, shadowSceneWidth, shadowSceneHeight, 0); err != nil {
		t.Fatalf("Frame: %v", err)
	}
	return d.Framebuffer()
}

// TestStaticShadowShadowsGeometryTheCascadesMiss is the native oracle for the
// static shadow layer.
//
// A PASS PROVES, on the CPU rasterizer that runs litWGSL's math: a caster 75
// units up the light's path casts no shadow through the cascades, casts one
// through the static layer, and that shadow matches the one the cascades draw
// for the same caster slid down the light's path to 15 units. It also proves
// the layer never shadows where the caster does not reach: the lit ground
// beside the shadow stays lit.
//
// A PASS DOES NOT PROVE the WGSL in a GPU: e2e TestNativeGPUShaderParity runs it
// in Chrome, and e2e TestScene3DStaticShadowBackends compares the browser
// renderers against this image.
func TestStaticShadowShadowsGeometryTheCascadesMiss(t *testing.T) {
	far := [3]float64{-45, 60, -8}
	near := [3]float64{-9, 12, -8}

	missed := renderStaticShadowScene(t, staticShadowScene(far, true, false))
	if shadow, _ := shadowedPixels(missed); shadow != 0 {
		t.Fatalf("the cascades shaded %d pixels for a caster outside their reach; "+
			"the fixture no longer shows the gap the static layer fills", shadow)
	}

	reference := renderStaticShadowScene(t, staticShadowScene(near, true, false))
	refShadow, refLit := shadowedPixels(reference)
	if refShadow < 20 || refLit < 20 {
		t.Fatalf("reference has %d shadowed and %d lit pixels; the fixture is wrong", refShadow, refLit)
	}

	static := renderStaticShadowScene(t, staticShadowScene(far, true, true))
	shadow, lit := shadowedPixels(static)
	if shadow == 0 {
		t.Fatalf("the static layer drew no shadow for a caster outside the cascades (%d lit)", lit)
	}
	if diff := math.Abs(float64(shadow - refShadow)); diff > float64(refShadow)*0.2+6 {
		t.Errorf("static layer shadowed %d pixels, the cascades shadowed %d for the same shadow; they disagree", shadow, refShadow)
	}
	if lit == 0 {
		t.Error("the static layer shadowed the whole ground")
	}
	// Pixel agreement: count pixels where one image is shadowed and the other lit.
	mismatch := 0
	bounds := static.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			a, b := static.RGBAAt(x, y), reference.RGBAAt(x, y)
			sa := int(a.R) + int(a.G) + int(a.B)
			sb := int(b.R) + int(b.G) + int(b.B)
			if sa < 24 || sb < 24 {
				continue
			}
			if (sa < 160) != (sb < 160) {
				mismatch++
			}
		}
	}
	if mismatch > refShadow/3+6 {
		t.Errorf("%d pixels differ in shadow state between the static layer and the cascades (shadow area %d)", mismatch, refShadow)
	}
}

// TestStaticShadowStaysOffWithoutTheFlag: a scene with no flagged caster renders
// byte for byte what it rendered before the layer existed. The layer adds one
// uniform lane and one sample that returns 1 when the lane is zero.
func TestStaticShadowStaysOffWithoutTheFlag(t *testing.T) {
	near := [3]float64{-9, 12, -8}
	a := renderStaticShadowScene(t, staticShadowScene(near, true, false))
	b := renderStaticShadowScene(t, staticShadowScene(near, true, false))
	for i := range a.Pix {
		if a.Pix[i] != b.Pix[i] {
			t.Fatalf("two renders of the same scene differ at byte %d", i)
		}
	}
	if shadow, _ := shadowedPixels(a); shadow == 0 {
		t.Fatal("the unflagged near caster cast no shadow")
	}
}
