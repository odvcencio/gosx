package headless

import (
	"image"
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/internal/litmaps"
)

func TestReliefIntersectionsAndOccluders(t *testing.T) {
	tex := &Texture{width: 1, height: 1, layers: 1, mipLevels: 1, data: []byte{0, 0, 0, 255}, format: gpu.FormatRGBA8Unorm}
	p := litProgram{}
	p.material.heightMap = textureBinding{tex: tex}
	p.material.mapFlags = litmaps.Height
	p.material.parallaxScale = .06
	p.lighting.cameraPos = [3]float32{1, 0, 1}
	base := fragment{normal: [3]float32{0, 0, 1}, frame: tangentFrame{tangent: [3]float32{1, 0, 0}, valid: true}, uv: [2]float32{.5, .5}}
	f := base
	p.displace(&f)
	if math.Abs(float64(f.uv[0])-.44) > .0001 || math.Abs(float64(f.reliefDepth)-1) > .0001 || f.uv[1] != .5 {
		t.Fatalf("recessed surface: uv=%v, depth=%g", f.uv, f.reliefDepth)
	}
	if v := p.material.reliefShadow(f, [3]float32{.6, 0, .8}); v != 1 {
		t.Fatalf("flat recess darkened: %g", v)
	}
	tex.data[0] = 255
	if v := p.material.reliefShadow(f, [3]float32{.6, 0, .8}); v != 0 {
		t.Fatalf("ridge did not block the ray: %g", v)
	}
	f = base
	p.displace(&f)
	if f.uv != base.uv || f.reliefDepth != 0 {
		t.Fatal("crest moved")
	}
	p.material.mapFlags = litmaps.ORM
	p.material.roughMap = p.material.heightMap
	tex.data[3] = 0
	f = base
	p.displace(&f)
	if math.Abs(float64(f.uv[0])-.44) > .0001 {
		t.Fatalf("ORM height did not use alpha: %v", f.uv)
	}
	f = base
	f.frame.valid = false
	p.displace(&f)
	if f.uv != base.uv || f.reliefDepth != 0 {
		t.Fatal("degenerate UVs moved")
	}
}

func TestPackedReliefAndTintReachPixels(t *testing.T) {
	base := engine.RenderMaterial{Kind: "standard", Color: "#9badb5", Roughness: .82, Metalness: .72}
	render := func(m engine.RenderMaterial) *image.RGBA { return renderMaterialFrameAt(t, litSphereScene(m), 80) }
	flat := render(base)
	packed := base
	packed.ORMMap = solidTextureURL(t, color.RGBA{R: 255, G: 100, B: 42, A: 255})
	combined := render(packed)
	split := base
	split.RoughnessMap, split.MetalnessMap = packed.ORMMap, packed.ORMMap
	if delta, count := frameDelta(combined, render(split)); delta > 1 {
		t.Fatalf("packed vs split ORM delta %d over %d pixels", delta, count)
	}
	if delta, count := frameDelta(combined, flat); delta < 8 || count < 32 {
		t.Fatalf("missing ORM response: delta %d over %d pixels", delta, count)
	}

	checker := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			c := color.RGBA{R: 245, G: 80, B: 42, A: 255}
			if (x/2+y/2)%2 == 0 {
				c = color.RGBA{R: 32, G: 192, B: 242, A: 255}
			}
			checker.SetRGBA(x, y, c)
		}
	}
	raised := base
	raised.Texture = pngDataURL(t, checker)
	raised.HeightMap = solidTextureURL(t, color.RGBA{A: 255})
	off := render(raised)
	raised.ParallaxScale = .055
	if delta, count := frameDelta(render(raised), off); delta < 12 || count < 64 {
		t.Fatalf("height did not displace sampled colour: delta %d over %d pixels", delta, count)
	}
	raised.HeightMap = solidTextureURL(t, color.RGBA{R: 255, A: 255})
	if delta, _ := frameDelta(render(raised), off); delta > 1 {
		t.Fatalf("zero-depth surface shifted by %d", delta)
	}
	dielectric := base
	dielectric.Metalness = 0
	dielectric.Roughness = .33
	neutral := render(dielectric)
	dielectric.SpecularColorMap = solidTextureURL(t, color.RGBA{R: 255, G: 24, B: 48, A: 255})
	tinted := render(dielectric)
	if delta, count := frameDelta(tinted, neutral); delta < 3 || count < 12 {
		t.Fatalf("lost specular tint: delta %d over %d pixels", delta, count)
	}
	dielectric.SpecularIntensityMap = solidTextureURL(t, color.RGBA{A: 0})
	if delta, count := frameDelta(render(dielectric), tinted); delta < 3 || count < 12 {
		t.Fatalf("lost intensity: delta %d over %d pixels", delta, count)
	}
}
