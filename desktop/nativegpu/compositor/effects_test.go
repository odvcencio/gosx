package compositor

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

func renderBoth(t *testing.T, frame displaylist.Frame, w, h int, scale float32) (sw, gpu *image.RGBA) {
	t.Helper()
	swComp := NewSoftware(Config{Width: w, Height: h, Scale: scale})
	defer func() { _ = swComp.Close() }()
	var err error
	sw, err = swComp.RenderToImage(frame)
	if err != nil {
		t.Fatalf("software render failed: %v", err)
	}
	gpuComp, gerr := NewWGPU(Config{Width: w, Height: h, Scale: scale})
	if gerr != nil {
		t.Skipf("no hardware GPU available: %v", gerr)
	}
	defer func() { _ = gpuComp.Close() }()
	gpu, err = gpuComp.RenderToImage(frame)
	if err != nil {
		t.Fatalf("wgpu render failed (%s): %v", gpuComp.BackendInfo(), err)
	}
	t.Logf("rendered on %s", gpuComp.BackendInfo())
	return sw, gpu
}

func meanAbsDiff(a, b *image.RGBA) float64 {
	if a.Bounds() != b.Bounds() {
		return 255
	}
	var sum float64
	w, h := a.Bounds().Dx(), a.Bounds().Dy()
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			ca := a.RGBAAt(x, y)
			cb := b.RGBAAt(x, y)
			sum += math.Abs(float64(ca.R) - float64(cb.R))
			sum += math.Abs(float64(ca.G) - float64(cb.G))
			sum += math.Abs(float64(ca.B) - float64(cb.B))
		}
	}
	return sum / float64(w*h*3)
}

func TestBackdropBlurSoftwareAndGPU(t *testing.T) {
	const w, h = 160, 120
	b := displaylist.NewBuilder(w, h, 1, displaylist.Hex("#000000"))
	// Sharp vertical split: left half pure red, right half pure blue.
	b.FillRect(displaylist.Rect{X: 0, Y: 0, W: 80, H: h}, displaylist.Radii{}, displaylist.RGBA(255, 0, 0, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.FillRect(displaylist.Rect{X: 80, Y: 0, W: 80, H: h}, displaylist.Radii{}, displaylist.RGBA(0, 0, 255, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	// Frosted-glass rounded card centered over the split.
	b.FillRectWithBackdrop(
		displaylist.Rect{X: 30, Y: 25, W: 100, H: 70},
		displaylist.UniformRadius(18),
		displaylist.RGBA(255, 255, 255, 36),
		1, displaylist.RGBA(255, 255, 255, 100),
		displaylist.Gradient{},
		14,
	)

	sw, gpu := renderBoth(t, b.Frame(), w, h, 1)

	for name, img := range map[string]*image.RGBA{"sw": sw, "gpu": gpu} {
		leftOut := img.RGBAAt(10, 60)
		rightOut := img.RGBAAt(150, 60)
		if leftOut.R < 240 || leftOut.B > 15 {
			t.Fatalf("%s: expected sharp red outside left, got %+v", name, leftOut)
		}
		if rightOut.B < 240 || rightOut.R > 15 {
			t.Fatalf("%s: expected sharp blue outside right, got %+v", name, rightOut)
		}
		// Right across the split (x=78..81, y=60) inside the frosted card, both R and B must be blended.
		midL := img.RGBAAt(77, 60)
		midR := img.RGBAAt(82, 60)
		if midL.B < 60 || midL.R < 80 {
			t.Fatalf("%s: expected frosted blur mixing blue into left side of split, got %+v", name, midL)
		}
		if midR.R < 60 || midR.B < 80 {
			t.Fatalf("%s: expected frosted blur mixing red into right side of split, got %+v", name, midR)
		}
		// Corner outside rounded radius (32,27) must remain sharp red.
		corner := img.RGBAAt(32, 27)
		if corner.R < 240 || corner.B > 15 {
			t.Fatalf("%s: rounded corner leaked blur outside mask: %+v", name, corner)
		}
	}

	diff := meanAbsDiff(sw, gpu)
	if diff > 3.5 {
		t.Fatalf("SW vs GPU backdrop blur diff too high: %.2f", diff)
	}
	t.Logf("BackdropBlur SW/GPU meanAbsDiff=%.3f", diff)
}

func TestInsetShadowSoftwareAndGPU(t *testing.T) {
	const w, h = 140, 100
	b := displaylist.NewBuilder(w, h, 1, displaylist.RGBA(240, 240, 240, 255))
	card := displaylist.Rect{X: 20, Y: 20, W: 100, H: 60}
	b.FillRect(card, displaylist.UniformRadius(10), displaylist.RGBA(255, 255, 255, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.InsetBoxShadow(card, displaylist.UniformRadius(10), displaylist.RGBA(0, 0, 0, 210), 4, 4, 12, 2)

	sw, gpu := renderBoth(t, b.Frame(), w, h, 1)

	for name, img := range map[string]*image.RGBA{"sw": sw, "gpu": gpu} {
		outside := img.RGBAAt(10, 50)
		if outside.R < 235 || outside.G < 235 || outside.B < 235 {
			t.Fatalf("%s: inset shadow leaked outside card: %+v", name, outside)
		}
		edge := img.RGBAAt(23, 50)
		center := img.RGBAAt(70, 50)
		if int(edge.R) >= int(center.R)-40 {
			t.Fatalf("%s: expected darkened inner edge vs center (edge=%+v center=%+v)", name, edge, center)
		}
		if center.R < 220 {
			t.Fatalf("%s: expected bright card center, got %+v", name, center)
		}
	}

	diff := meanAbsDiff(sw, gpu)
	if diff > 2.5 {
		t.Fatalf("SW vs GPU inset shadow diff too high: %.2f", diff)
	}
	t.Logf("InsetShadow SW/GPU meanAbsDiff=%.3f", diff)
}

func TestFiltersSoftwareAndGPU(t *testing.T) {
	const w, h = 180, 120
	b := displaylist.NewBuilder(w, h, 1, displaylist.RGBA(0, 0, 0, 255))

	// 1. Default brightness (0 means 1.0) on pure red.
	b.FillRect(displaylist.Rect{X: 10, Y: 10, W: 30, H: 30}, displaylist.Radii{}, displaylist.RGBA(200, 0, 0, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.SetLastCommandFilter(0, 0, 0)

	// 2. Brightness 0.5 halves red.
	b.FillRect(displaylist.Rect{X: 50, Y: 10, W: 30, H: 30}, displaylist.Radii{}, displaylist.RGBA(200, 0, 0, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.SetLastCommandFilter(0, 0.5, 0)

	// 3. Grayscale 1.0 turns pure red into neutral luminance (~54).
	b.FillRect(displaylist.Rect{X: 90, Y: 10, W: 30, H: 30}, displaylist.Radii{}, displaylist.RGBA(255, 0, 0, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.SetLastCommandFilter(0, 1.0, 1.0)

	// 4. FilterBlur softens a crisp white rect edge.
	b.FillRect(displaylist.Rect{X: 135, Y: 10, W: 30, H: 30}, displaylist.Radii{}, displaylist.RGBA(255, 255, 255, 255), 0, displaylist.Color{}, displaylist.Gradient{})
	b.SetLastCommandFilter(10, 1.0, 0)

	// 5. Image with brightness + grayscale + blur.
	imgData := make([]byte, 16*16*4)
	for i := 0; i < 16*16; i++ {
		imgData[i*4+0] = 255
		imgData[i*4+1] = 0
		imgData[i*4+2] = 0
		imgData[i*4+3] = 255
	}
	b.DrawImage(displaylist.Rect{X: 10, Y: 60, W: 40, H: 40}, displaylist.Radii{}, "red-filter-test", 16, 16, imgData, 1)
	b.SetLastCommandFilter(4, 0.5, 1.0)

	sw, gpu := renderBoth(t, b.Frame(), w, h, 1)

	for name, img := range map[string]*image.RGBA{"sw": sw, "gpu": gpu} {
		def := img.RGBAAt(25, 25)
		if def.R < 195 || def.R > 205 || def.G > 5 {
			t.Fatalf("%s: brightness=0 should default to 1.0, got %+v", name, def)
		}
		half := img.RGBAAt(65, 25)
		if half.R < 92 || half.R > 108 {
			t.Fatalf("%s: brightness=0.5 expected ~100 R, got %+v", name, half)
		}
		gray := img.RGBAAt(105, 25)
		if math.Abs(float64(gray.R)-float64(gray.G)) > 2 || math.Abs(float64(gray.R)-float64(gray.B)) > 2 || gray.R < 45 || gray.R > 65 {
			t.Fatalf("%s: grayscale=1.0 expected neutral ~54, got %+v", name, gray)
		}
		// Blurred rect edge (just outside x=135 -> x=133, y=25) should have partial white bleed.
		bleed := img.RGBAAt(133, 25)
		if bleed.R < 30 || bleed.R > 230 {
			t.Fatalf("%s: expected blurred edge bleed at (133,25), got %+v", name, bleed)
		}
		// Filtered image center: red 255 * 0.5 = 127.5, grayscale lum ~= 27.
		imPx := img.RGBAAt(30, 80)
		if math.Abs(float64(imPx.R)-float64(imPx.G)) > 2 || imPx.R < 20 || imPx.R > 36 {
			t.Fatalf("%s: filtered image expected neutral ~27, got %+v", name, imPx)
		}
	}

	diff := meanAbsDiff(sw, gpu)
	if diff > 4.0 {
		t.Fatalf("SW vs GPU filters diff too high: %.2f", diff)
	}
	t.Logf("Filters SW/GPU meanAbsDiff=%.3f", diff)
}

func TestHiDPIFractionalScaling(t *testing.T) {
	for _, scale := range []float32{1.25, 1.5, 2.0} {
		const w, h = 181, 91 // odd dimensions to catch rounding/clipping bugs
		b := displaylist.NewBuilder(w, h, scale, displaylist.Hex("#0f172a"))
		b.FillRect(displaylist.Rect{X: 0, Y: 0, W: w, H: h}, displaylist.Radii{}, displaylist.Hex("#1e293b"), 2, displaylist.Hex("#38bdf8"), displaylist.Gradient{})
		b.DrawText(displaylist.Rect{X: 12, Y: 28, W: 150, H: 30}, "HiDPI Crisp!", "sans-serif", 16, 700, false, false, false, displaylist.Hex("#f8fafc"))

		sw, gpu := renderBoth(t, b.Frame(), w, h, scale)
		wantW := int(math.Round(float64(w) * float64(scale)))
		wantH := int(math.Round(float64(h) * float64(scale)))
		if sw.Bounds().Dx() != wantW || sw.Bounds().Dy() != wantH {
			t.Fatalf("scale=%.2f SW size %v != %dx%d", scale, sw.Bounds().Size(), wantW, wantH)
		}
		if gpu.Bounds().Dx() != wantW || gpu.Bounds().Dy() != wantH {
			t.Fatalf("scale=%.2f GPU size %v != %dx%d", scale, gpu.Bounds().Size(), wantW, wantH)
		}
		// Rightmost fully-covered border pixel (wantW-2 covers odd fractional round-up cleanly)
		// must show the cyan border, not clipped off.
		for name, img := range map[string]*image.RGBA{"sw": sw, "gpu": gpu} {
			rb := img.RGBAAt(wantW-2, wantH/2)
			if rb.B < 180 || rb.G < 140 {
				t.Fatalf("scale=%.2f %s right border clipped: %+v", scale, name, rb)
			}
			// Must contain bright glyph pixels.
			bright := 0
			for y := 0; y < wantH; y++ {
				for x := 0; x < wantW; x++ {
					c := img.RGBAAt(x, y)
					if c.R > 200 && c.G > 200 && c.B > 200 {
						bright++
					}
				}
			}
			if bright < 40 {
				t.Fatalf("scale=%.2f %s expected crisp glyphs (>=40 bright pixels), got %d", scale, name, bright)
			}
		}
		diff := meanAbsDiff(sw, gpu)
		if diff > 4.0 {
			t.Fatalf("scale=%.2f SW vs GPU diff too high: %.2f", scale, diff)
		}
		t.Logf("scale=%.2f size=%dx%d meanAbsDiff=%.3f", scale, wantW, wantH, diff)
	}
}
