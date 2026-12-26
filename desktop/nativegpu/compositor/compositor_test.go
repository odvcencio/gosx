package compositor

import (
	"errors"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

const proofPNGPath = "/home/draco/.gemini/antigravity/brain/e69d51c5-ff40-4310-a4bf-4b97bbaa9508/gpu-compositor-proof.png"

func makeSampleArtwork(w, h int) []byte {
	pix := make([]byte, w*h*4)
	for y := 0; y < h; y++ {
		fy := float32(y) / float32(h-1)
		for x := 0; x < w; x++ {
			fx := float32(x) / float32(w-1)
			cx, cy := fx-0.5, fy-0.5
			dist := float32(math.Hypot(float64(cx), float64(cy)))
			wave := float32(0.5 + 0.5*math.Sin(float64(fx*10.0+fy*6.0)))
			r := clamp01f(0.15 + 0.85*fx*0.9 + 0.15*wave)
			g := clamp01f(0.25 + 0.65*(1.0-dist*1.4) + 0.12*(1.0-fy))
			b := clamp01f(0.55 + 0.45*fy + 0.2*(1.0-fx))

			// Crisp subtle grid lines to verify bilinear sampling and sharp corners.
			if (x/16+y/16)%2 == 0 {
				r = clamp01f(r * 0.92)
				g = clamp01f(g * 0.92)
				b = clamp01f(b * 0.95)
			}
			// Glowing orb accent
			if dist < 0.24 {
				t := clamp01f(1.0 - dist/0.24)
				t = t * t
				r = r*(1-t) + 1.0*t
				g = g*(1-t) + 0.88*t
				b = b*(1-t) + 0.42*t
			}

			i := (y*w + x) * 4
			pix[i+0] = uint8(r*255 + 0.5)
			pix[i+1] = uint8(g*255 + 0.5)
			pix[i+2] = uint8(b*255 + 0.5)
			pix[i+3] = 255
		}
	}
	return pix
}

func buildShowcaseFrame(w, h int) displaylist.Frame {
	b := displaylist.NewBuilder(w, h, 1, displaylist.Hex("#0b1120"))

	// Full-bleed subtle dark-slate vertical gradient backdrop
	b.FillRect(
		displaylist.Rect{X: 0, Y: 0, W: float32(w), H: float32(h)},
		displaylist.Radii{},
		displaylist.Color{},
		0, displaylist.Color{},
		displaylist.Gradient{
			Enabled:  true,
			AngleDeg: 180,
			From:     displaylist.Hex("#0f172a"),
			To:       displaylist.Hex("#090d16"),
		},
	)

	// Top header bar
	b.BoxShadow(
		displaylist.Rect{X: 20, Y: 18, W: 760, H: 58},
		displaylist.UniformRadius(14),
		displaylist.RGBA(0, 0, 0, 150),
		0, 8, 22, 0,
	)
	b.FillRect(
		displaylist.Rect{X: 20, Y: 18, W: 760, H: 58},
		displaylist.UniformRadius(14),
		displaylist.Hex("#1e293b"),
		1, displaylist.Hex("#334155"),
		displaylist.Gradient{
			Enabled:  true,
			AngleDeg: 90,
			From:     displaylist.Hex("#1e293b"),
			To:       displaylist.Hex("#172554"),
		},
	)
	// Accent pill badge
	b.FillRect(
		displaylist.Rect{X: 38, Y: 32, W: 112, H: 30},
		displaylist.UniformRadius(15),
		displaylist.Color{},
		0, displaylist.Color{},
		displaylist.Gradient{
			Enabled:  true,
			AngleDeg: 90,
			From:     displaylist.Hex("#38bdf8"),
			To:       displaylist.Hex("#6366f1"),
		},
	)
	b.DrawText(
		displaylist.Rect{X: 54, Y: 40, W: 90, H: 20},
		"VULKAN 2D",
		"sans-serif", 13, 700, false, false, false,
		displaylist.Hex("#0f172a"),
	)
	b.DrawText(
		displaylist.Rect{X: 164, Y: 32, W: 440, H: 26},
		"GoSX Native GPU Compositor",
		"sans-serif", 22, 700, false, false, false,
		displaylist.Hex("#f8fafc"),
	)
	b.DrawText(
		displaylist.Rect{X: 560, Y: 39, W: 200, H: 20},
		"SDF • Blit • Glyph Atlas",
		"monospace", 12, 400, false, false, false,
		displaylist.Hex("#94a3b8"),
	)

	// Left Main Card: Typography showcase (Regular, Bold, Italic, Mono, Serif, Decorations)
	cardL := displaylist.Rect{X: 20, Y: 98, W: 410, H: 238}
	b.BoxShadow(cardL, displaylist.UniformRadius(16), displaylist.RGBA(0, 0, 0, 165), 0, 12, 26, -2)
	b.FillRect(cardL, displaylist.UniformRadius(16), displaylist.Hex("#111827"), 1.5, displaylist.Hex("#334155"), displaylist.Gradient{})
	// Subtle gradient top bar inside card
	b.FillRect(
		displaylist.Rect{X: 21, Y: 99, W: 408, H: 4},
		displaylist.Radii{TL: 15, TR: 15, BR: 0, BL: 0},
		displaylist.Color{}, 0, displaylist.Color{},
		displaylist.Gradient{Enabled: true, AngleDeg: 90, From: displaylist.Hex("#22d3ee"), To: displaylist.Hex("#818cf8")},
	)
	b.DrawText(displaylist.Rect{X: 40, Y: 118, W: 360, H: 22}, "TYPOGRAPHY & GLYPH ATLAS", "sans-serif", 11, 700, false, false, false, displaylist.Hex("#38bdf8"))
	b.DrawText(displaylist.Rect{X: 40, Y: 142, W: 370, H: 22}, "Regular Sans: The quick brown fox 0123456789", "sans-serif", 14, 400, false, false, false, displaylist.Hex("#e2e8f0"))
	b.DrawText(displaylist.Rect{X: 40, Y: 170, W: 370, H: 22}, "Bold Sans: Crisp TrueType rasterization!", "sans-serif", 15, 700, false, false, false, displaylist.Hex("#f8fafc"))
	b.DrawText(displaylist.Rect{X: 40, Y: 200, W: 370, H: 22}, "Italic Sans: Kerning, AA & atlas caching", "sans-serif", 14, 400, true, false, false, displaylist.Hex("#cbd5e1"))
	b.DrawText(displaylist.Rect{X: 40, Y: 228, W: 370, H: 22}, "Mono: fn draw(sdf: vec4<f32>) -> u32", "monospace", 13, 400, false, false, false, displaylist.Hex("#34d399"))
	b.DrawText(displaylist.Rect{X: 40, Y: 256, W: 370, H: 24}, "Serif: Fine typography on real GPU", "serif", 16, 400, false, false, false, displaylist.Hex("#fcd34d"))
	b.DrawText(displaylist.Rect{X: 40, Y: 290, W: 190, H: 20}, "Underline link text", "sans-serif", 13, 400, false, true, false, displaylist.Hex("#60a5fa"))
	b.DrawText(displaylist.Rect{X: 215, Y: 290, W: 190, H: 20}, "Strikethrough old price", "sans-serif", 13, 400, false, false, true, displaylist.Hex("#fb7185"))

	// Right Card: Rounded Image Blit + Gradient Pill
	cardR := displaylist.Rect{X: 452, Y: 98, W: 328, H: 238}
	b.BoxShadow(cardR, displaylist.UniformRadius(16), displaylist.RGBA(0, 0, 0, 165), 0, 12, 26, -2)
	b.FillRect(cardR, displaylist.UniformRadius(16), displaylist.Hex("#111827"), 1.5, displaylist.Hex("#334155"), displaylist.Gradient{})
	b.DrawText(displaylist.Rect{X: 472, Y: 118, W: 280, H: 20}, "ROUNDED IMAGE BLIT & OPACITY", "sans-serif", 11, 700, false, false, false, displaylist.Hex("#a78bfa"))

	art := makeSampleArtwork(192, 128)
	b.DrawImage(
		displaylist.Rect{X: 472, Y: 144, W: 192, H: 128},
		displaylist.Radii{TL: 20, TR: 8, BR: 20, BL: 8},
		"showcase-orb", 192, 128, art, 1.0,
	)
	// Translucent second image blit showing alpha compositing
	b.DrawImage(
		displaylist.Rect{X: 678, Y: 144, W: 82, H: 128},
		displaylist.UniformRadius(14),
		"showcase-orb", 192, 128, art, 0.55,
	)
	b.DrawText(displaylist.Rect{X: 472, Y: 282, W: 192, H: 18}, "opacity: 1.0 (asym radii)", "monospace", 11, 400, false, false, false, displaylist.Hex("#94a3b8"))
	b.DrawText(displaylist.Rect{X: 678, Y: 282, W: 86, H: 18}, "alpha: 0.55", "monospace", 11, 400, false, false, false, displaylist.Hex("#94a3b8"))

	// Bottom Gradient Bar inside Right Card
	b.FillRect(
		displaylist.Rect{X: 472, Y: 304, W: 288, H: 18},
		displaylist.UniformRadius(9),
		displaylist.Color{}, 0, displaylist.Color{},
		displaylist.Gradient{Enabled: true, AngleDeg: 90, From: displaylist.Hex("#06b6d4"), To: displaylist.Hex("#ec4899")},
	)

	// Bottom Left Card: Rounded Clip Region Test
	cardBL := displaylist.Rect{X: 20, Y: 356, W: 368, H: 124}
	b.BoxShadow(cardBL, displaylist.UniformRadius(16), displaylist.RGBA(0, 0, 0, 155), 0, 10, 22, -2)
	b.FillRect(cardBL, displaylist.UniformRadius(16), displaylist.Hex("#111827"), 1.5, displaylist.Hex("#334155"), displaylist.Gradient{})
	b.DrawText(displaylist.Rect{X: 38, Y: 372, W: 320, H: 18}, "ROUNDED CLIP TEST", "sans-serif", 11, 700, false, false, false, displaylist.Hex("#34d399"))

	clipBox := displaylist.Rect{X: 38, Y: 396, W: 332, H: 66}
	// Outer border visual cue showing exact clip boundary
	b.FillRect(clipBox, displaylist.UniformRadius(18), displaylist.Hex("#0f172a"), 1, displaylist.Hex("#475569"), displaylist.Gradient{})
	b.PushClip(clipBox, displaylist.UniformRadius(18))
	// Oversized glowing gradient rect that MUST be clipped strictly inside clipBox on all 4 rounded corners
	b.FillRect(
		displaylist.Rect{X: 10, Y: 380, W: 390, H: 110},
		displaylist.Radii{},
		displaylist.Color{}, 0, displaylist.Color{},
		displaylist.Gradient{Enabled: true, AngleDeg: 135, From: displaylist.Hex("#f97316"), To: displaylist.Hex("#facc15")},
	)
	b.DrawText(displaylist.Rect{X: 54, Y: 420, W: 340, H: 24}, "Clipped cleanly inside rounded box", "sans-serif", 15, 700, false, false, false, displaylist.Hex("#0b1120"))
	b.PopClip()

	// Bottom Right Card: SDF Lines, Soft Shadow Swatches & Per-Corner Radii
	cardBR := displaylist.Rect{X: 408, Y: 356, W: 372, H: 124}
	b.BoxShadow(cardBR, displaylist.UniformRadius(16), displaylist.RGBA(0, 0, 0, 155), 0, 10, 22, -2)
	b.FillRect(cardBR, displaylist.UniformRadius(16), displaylist.Hex("#111827"), 1.5, displaylist.Hex("#334155"), displaylist.Gradient{})
	b.DrawText(displaylist.Rect{X: 428, Y: 372, W: 330, H: 18}, "SDF LINES, SHADOWS & BORDERS", "sans-serif", 11, 700, false, false, false, displaylist.Hex("#fb923c"))

	// Elevated swatch boxes
	b.BoxShadow(displaylist.Rect{X: 430, Y: 400, W: 58, H: 58}, displaylist.UniformRadius(12), displaylist.RGBA(56, 189, 248, 130), 0, 6, 14, 0)
	b.FillRect(displaylist.Rect{X: 430, Y: 400, W: 58, H: 58}, displaylist.UniformRadius(12), displaylist.Hex("#0ea5e9"), 2, displaylist.Hex("#bae6fd"), displaylist.Gradient{})

	b.BoxShadow(displaylist.Rect{X: 506, Y: 400, W: 58, H: 58}, displaylist.Radii{TL: 26, TR: 4, BR: 26, BL: 4}, displaylist.RGBA(168, 85, 247, 130), 0, 6, 14, 0)
	b.FillRect(displaylist.Rect{X: 506, Y: 400, W: 58, H: 58}, displaylist.Radii{TL: 26, TR: 4, BR: 26, BL: 4}, displaylist.Color{}, 2, displaylist.Hex("#e9d5ff"),
		displaylist.Gradient{Enabled: true, AngleDeg: 45, From: displaylist.Hex("#9333ea"), To: displaylist.Hex("#ec4899")})

	// Anti-aliased diagonal/horizontal/vertical lines
	b.DrawLine(588, 404, 754, 454, 3.0, displaylist.Hex("#38bdf8"))
	b.DrawLine(588, 454, 754, 404, 2.5, displaylist.Hex("#f43f5e"))
	b.DrawLine(588, 429, 754, 429, 1.5, displaylist.Hex("#a3e635"))
	b.DrawLine(671, 400, 671, 458, 1.5, displaylist.Hex("#fbbf24"))

	return b.Frame()
}

func colorDist(a, b [4]uint8) int {
	dr := int(a[0]) - int(b[0])
	dg := int(a[1]) - int(b[1])
	db := int(a[2]) - int(b[2])
	da := int(a[3]) - int(b[3])
	if dr < 0 {
		dr = -dr
	}
	if dg < 0 {
		dg = -dg
	}
	if db < 0 {
		db = -db
	}
	if da < 0 {
		da = -da
	}
	m := dr
	if dg > m {
		m = dg
	}
	if db > m {
		m = db
	}
	if da > m {
		m = da
	}
	return m
}

func pixelAt(img *image.RGBA, x, y int) [4]uint8 {
	i := img.PixOffset(x, y)
	return [4]uint8{img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3]}
}

func countNonBgPixels(img *image.RGBA, x0, y0, x1, y1 int, bg [4]uint8, threshold int) int {
	n := 0
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			if colorDist(pixelAt(img, x, y), bg) > threshold {
				n++
			}
		}
	}
	return n
}

func TestMeasureText(t *testing.T) {
	tm := NewTextMeasurer()
	wReg, hReg := tm.MeasureText("Hello GoSX", "sans-serif", 16, 400)
	wBold, hBold := tm.MeasureText("Hello GoSX", "sans-serif", 16, 700)
	wMono, _ := tm.MeasureText("Hello GoSX", "monospace", 16, 400)
	wSerif, _ := tm.MeasureText("Hello GoSX", "serif", 16, 400)
	wEmpty, _ := MeasureText("", "sans-serif", 16, 400)

	if wReg <= 0 || hReg <= 0 {
		t.Fatalf("expected positive sans metrics, got (%v, %v)", wReg, hReg)
	}
	if wBold <= 0 || hBold <= 0 {
		t.Fatalf("expected positive bold metrics, got (%v, %v)", wBold, hBold)
	}
	if wMono <= 0 || wSerif <= 0 {
		t.Fatalf("expected positive mono/serif metrics, got mono=%v serif=%v", wMono, wSerif)
	}
	if wEmpty != 0 {
		t.Fatalf("expected zero width for empty string, got %v", wEmpty)
	}
	// Check kern values sanity (DejaVuSans-Bold)
	fc := defaultFontCache()
	vBold := makeVariant("sans-serif", 700, false)
	t.Logf("Kern 15px bold: L->Y=%.2f P->A=%.2f T->r=%.2f A->V=%.2f",
		fc.kernPx(vBold, 15, 'L', 'Y'),
		fc.kernPx(vBold, 15, 'P', 'A'),
		fc.kernPx(vBold, 15, 'T', 'r'),
		fc.kernPx(vBold, 15, 'A', 'V'),
	)
	t.Logf("Text metrics (16px): sans=%.1fx%.1f bold=%.1fx%.1f mono=%.1f serif=%.1f", wReg, hReg, wBold, hBold, wMono, wSerif)
}

func shouldSkipWithoutGPU(err error) bool {
	if os.Getenv("GOSX_REQUIRE_GPU") == "1" || err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "no hardware adapter available") || strings.Contains(msg, "no GPU adapter available")
}

func skipWithoutGPU(t *testing.T, err error) {
	t.Helper()
	if shouldSkipWithoutGPU(err) {
		t.Skipf("no hardware GPU adapter available (set GOSX_REQUIRE_GPU=1 to require): %v", err)
	}
	t.Fatalf("NewWGPU failed: %v", err)
}

func TestCompositorShadersAvoidReservedFilterField(t *testing.T) {
	for name, src := range map[string]string{
		"sdfWGSL":   sdfWGSL,
		"imageWGSL": imageWGSL,
		"textWGSL":  textWGSL,
	} {
		if strings.Contains(src, " filter:") || strings.Contains(src, "in.filter") || strings.Contains(src, "out.filter") {
			t.Fatalf("%s uses WGSL reserved word \"filter\" as a struct field", name)
		}
		if !strings.Contains(src, "css_filter: vec4<f32>") {
			t.Fatalf("%s missing renamed css_filter field", name)
		}
	}
}

func TestShouldSkipWithoutGPU(t *testing.T) {
	t.Setenv("GOSX_REQUIRE_GPU", "")
	if !shouldSkipWithoutGPU(errors.New("nativegpu: no hardware adapter available")) {
		t.Fatal("expected skip for no hardware adapter available")
	}
	if !shouldSkipWithoutGPU(errors.New("nativegpu: no GPU adapter available")) {
		t.Fatal("expected skip for no GPU adapter available")
	}
	if shouldSkipWithoutGPU(errors.New("nativegpu: shader compile failed")) {
		t.Fatal("must not skip unrelated error")
	}
	t.Setenv("GOSX_REQUIRE_GPU", "1")
	if shouldSkipWithoutGPU(errors.New("nativegpu: no GPU adapter available")) {
		t.Fatal("must not skip when GOSX_REQUIRE_GPU=1")
	}
}

func TestWGPUAndSoftwareParityAndProof(t *testing.T) {
	const W, H = 800, 500
	frame := buildShowcaseFrame(W, H)

	gpu, err := NewWGPU(Config{Width: W, Height: H, Scale: 1})
	if err != nil {
		skipWithoutGPU(t, err)
	}
	defer func() { _ = gpu.Close() }()

	info := gpu.BackendInfo()
	t.Logf("WGPU BackendInfo: %s", info)
	if !strings.Contains(info, "wgpu") || strings.Contains(strings.ToLower(info), "software") {
		t.Fatalf("expected real hardware/Vulkan wgpu backend, got %q", info)
	}

	sw := NewSoftware(Config{Width: W, Height: H, Scale: 1})
	defer func() { _ = sw.Close() }()

	gpuImg, err := gpu.RenderToImage(frame)
	if err != nil {
		t.Fatalf("gpu.RenderToImage: %v", err)
	}
	swImg, err := sw.RenderToImage(frame)
	if err != nil {
		t.Fatalf("sw.RenderToImage: %v", err)
	}

	if gpuImg.Bounds() != image.Rect(0, 0, W, H) {
		t.Fatalf("unexpected GPU image bounds: %v", gpuImg.Bounds())
	}

	// Write visual proof PNG to artifact directory.
	if err := os.MkdirAll(filepath.Dir(proofPNGPath), 0o755); err != nil {
		t.Fatalf("mkdir proof dir: %v", err)
	}
	f, err := os.Create(proofPNGPath)
	if err != nil {
		t.Fatalf("create proof png: %v", err)
	}
	if err := png.Encode(f, gpuImg); err != nil {
		_ = f.Close()
		t.Fatalf("encode proof png: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close proof png: %v", err)
	}
	t.Logf("Wrote visual proof PNG: %s", proofPNGPath)

	// Verify key features are genuinely rendered by GPU:
	// 1. Gradient bar inside Right Card changes color from left (cyan) to right (pink).
	gradL := pixelAt(gpuImg, 480, 313)
	gradR := pixelAt(gpuImg, 752, 313)
	if colorDist(gradL, gradR) < 100 {
		t.Fatalf("gradient did not vary left->right: L=%v R=%v", gradL, gradR)
	}

	// 2. Shadow exists below the cyan swatch (y=462 is outside the rect 400..458, inside shadow).
	cardBg := pixelAt(gpuImg, 420, 468)
	shadowPx := pixelAt(gpuImg, 459, 463)
	if colorDist(shadowPx, cardBg) < 15 {
		t.Fatalf("expected soft shadow pixel to differ from card bg: shadow=%v bg=%v", shadowPx, cardBg)
	}

	// 3. Rounded image blit region contains non-card artwork pixels.
	cardDark := [4]uint8{0x11, 0x18, 0x27, 255}
	imgLit := countNonBgPixels(gpuImg, 485, 155, 650, 260, cardDark, 25)
	if imgLit < 5000 {
		t.Fatalf("expected rounded image blit pixels, got only %d lit pixels", imgLit)
	}

	// 4. Rounded clip region strictly blocks oversized orange rect outside clipBox (x=10..35, y=410..440).
	backdrop := pixelAt(gpuImg, 6, 420)
	outsideClip := pixelAt(gpuImg, 25, 420) // inside cardBL border/padding, outside clipBox (x>=38)
	if outsideClip[0] > 100 && outsideClip[0] > outsideClip[2]+60 {
		t.Fatalf("clip leak detected outside clip box! outsideClip=%v backdrop=%v", outsideClip, backdrop)
	}
	insideClip := pixelAt(gpuImg, 90, 408)
	if insideClip[0] < 160 {
		t.Fatalf("expected orange gradient inside clip box, got %v", insideClip)
	}

	// 5. Diagonal AA line drawn through (671, 429) intersection.
	linePx := pixelAt(gpuImg, 671, 429)
	if colorDist(linePx, cardDark) < 80 {
		t.Fatalf("expected AA line pixel at intersection, got %v", linePx)
	}

	// 6. TrueType text regions contain crisp bright glyph pixels.
	textRegions := []struct {
		name           string
		x0, y0, x1, y1 int
	}{
		{"regular sans", 40, 142, 390, 162},
		{"bold sans", 40, 170, 390, 190},
		{"mono", 40, 228, 390, 248},
		{"serif", 40, 256, 390, 278},
		{"header title", 164, 32, 540, 58},
	}
	for _, tr := range textRegions {
		lit := countNonBgPixels(gpuImg, tr.x0, tr.y0, tr.x1, tr.y1, cardDark, 60)
		if lit < 150 {
			t.Fatalf("text region %q has too few lit pixels (%d)", tr.name, lit)
		}
		t.Logf("Text region %q: %d lit pixels", tr.name, lit)
	}

	// 7. Compare GPU vs Software compositor images!
	var sumDiff float64
	var maxDiff int
	var mismatchAbove24 int
	totalPx := W * H
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			gp := pixelAt(gpuImg, x, y)
			sp := pixelAt(swImg, x, y)
			d := colorDist(gp, sp)
			sumDiff += float64(d)
			if d > maxDiff {
				maxDiff = d
			}
			if d > 24 {
				mismatchAbove24++
			}
		}
	}
	meanDiff := sumDiff / float64(totalPx)
	mismatchPct := float64(mismatchAbove24) * 100.0 / float64(totalPx)
	t.Logf("GPU vs Software parity: meanMaxChDiff=%.2f maxDiff=%d pixels>24=%.2f%%", meanDiff, maxDiff, mismatchPct)
	if meanDiff >= 1.0 {
		t.Fatalf("GPU and Software compositors diverged too much: meanDiff=%.2f (want < 1.0)", meanDiff)
	}
	if wc, ok := gpu.(*WGPUCompositor); ok {
		t.Logf("Showcase instanced stats: drawCalls=%d sdfInst=%d imgInst=%d txtInst=%d uploadBytes=%d",
			wc.lastStats.drawCalls, wc.lastStats.sdfInstances, wc.lastStats.imageInstances, wc.lastStats.textInstances, wc.lastStats.uploadBytes)
	}

	// 8. Exercise headless Present & Resize.
	if err := gpu.Present(frame); err != nil {
		t.Fatalf("gpu.Present (headless): %v", err)
	}
	if err := gpu.Resize(640, 400); err != nil {
		t.Fatalf("gpu.Resize: %v", err)
	}
	resized, err := gpu.RenderToImage(buildShowcaseFrame(640, 400))
	if err != nil {
		t.Fatalf("gpu.RenderToImage after Resize: %v", err)
	}
	if resized.Bounds() != image.Rect(0, 0, 640, 400) {
		t.Fatalf("expected 640x400 after resize, got %v", resized.Bounds())
	}
}

func TestNewAndPreferSoftware(t *testing.T) {
	sw, err := New(Config{Width: 160, Height: 120, PreferSoftware: true})
	if err != nil {
		t.Fatalf("New(PreferSoftware): %v", err)
	}
	defer func() { _ = sw.Close() }()
	if !strings.Contains(sw.BackendInfo(), "Software") {
		t.Fatalf("expected Software backend, got %q", sw.BackendInfo())
	}

	// Focused primitive test on software + odd width (256-byte row alignment stress on GPU).
	b := displaylist.NewBuilder(257, 131, 1, displaylist.Hex("#101828"))
	b.BoxShadow(displaylist.Rect{X: 20, Y: 20, W: 120, H: 60}, displaylist.UniformRadius(10), displaylist.RGBA(0, 0, 0, 140), 0, 4, 12, 0)
	b.FillRect(displaylist.Rect{X: 20, Y: 20, W: 120, H: 60}, displaylist.UniformRadius(10), displaylist.Hex("#2563eb"), 2, displaylist.Hex("#93c5fd"), displaylist.Gradient{})
	b.DrawText(displaylist.Rect{X: 34, Y: 40, W: 90, H: 20}, "257x131", "monospace", 14, 700, false, true, false, displaylist.Hex("#ffffff"))
	frame := b.Frame()

	swImg, err := sw.RenderToImage(frame)
	if err != nil {
		t.Fatalf("sw odd-size render: %v", err)
	}
	if swImg.Bounds() != image.Rect(0, 0, 257, 131) {
		t.Fatalf("unexpected bounds: %v", swImg.Bounds())
	}

	def, err := New(Config{Width: 257, Height: 131})
	if err != nil {
		t.Fatalf("New default: %v", err)
	}
	defer func() { _ = def.Close() }()
	defImg, err := def.RenderToImage(frame)
	if err != nil {
		t.Fatalf("def odd-size render: %v", err)
	}
	if defImg.Bounds() != image.Rect(0, 0, 257, 131) {
		t.Fatalf("unexpected def bounds: %v", defImg.Bounds())
	}
	t.Logf("Default New() backend: %s (odd-size 257x131 center=%v sw=%v)", def.BackendInfo(), pixelAt(defImg, 80, 50), pixelAt(swImg, 80, 50))
}

func TestWGPUInstancingStress(t *testing.T) {
	const W, H = 1280, 720
	b := displaylist.NewBuilder(W, H, 1, displaylist.Hex("#090d16"))

	// 500 consecutive SDF shapes (rects, gradients, borders, shadows) -> 1 instanced draw call!
	for i := 0; i < 500; i++ {
		col := i % 25
		row := i / 25
		x := float32(16 + col*50)
		y := float32(16 + row*34)
		hueR := uint8((i * 19) % 255)
		hueG := uint8((80 + i*31) % 255)
		hueB := uint8((160 + i*13) % 255)
		b.FillRect(
			displaylist.Rect{X: x, Y: y, W: 44, H: 28},
			displaylist.UniformRadius(float32(2+i%8)),
			displaylist.RGBA(hueR, hueG, hueB, 220),
			1, displaylist.RGBA(255, 255, 255, 60),
			displaylist.Gradient{
				Enabled:  i%3 == 0,
				AngleDeg: float32((i * 37) % 360),
				From:     displaylist.RGBA(hueR, hueG, hueB, 230),
				To:       displaylist.RGBA(hueB, hueR, hueG, 230),
			},
		)
	}

	// 500 consecutive text runs -> 1 instanced draw call!
	for i := 0; i < 500; i++ {
		col := i % 25
		row := i / 25
		x := float32(20 + col*50)
		y := float32(24 + row*34)
		b.DrawText(
			displaylist.Rect{X: x, Y: y, W: 40, H: 14},
			fmt.Sprintf("R%03d", i),
			"monospace", 10, 700, false, false, false,
			displaylist.Hex("#f8fafc"),
		)
	}

	frame := b.Frame()
	comp, err := NewWGPU(Config{Width: W, Height: H, Scale: 1})
	if err != nil {
		skipWithoutGPU(t, err)
	}
	defer func() { _ = comp.Close() }()
	wc := comp.(*WGPUCompositor)

	// Warmup (rasterizes glyphs into atlas and allocates GPU instance buffers once).
	if _, err := wc.RenderToImage(frame); err != nil {
		t.Fatalf("warmup RenderToImage: %v", err)
	}
	if wc.lastStats.drawCalls != 2 {
		t.Fatalf("expected exactly 2 instanced draw calls for 500 rects + 500 text runs, got %d", wc.lastStats.drawCalls)
	}
	if wc.lastStats.sdfInstances != 500 {
		t.Fatalf("expected 500 SDF instances, got %d", wc.lastStats.sdfInstances)
	}
	if wc.lastStats.textInstances != 2000 { // 500 * len("R000")
		t.Fatalf("expected 2000 glyph instances, got %d", wc.lastStats.textInstances)
	}

	// Time Present (GPU frame submit without CPU readback stall).
	const iters = 20
	start := time.Now()
	for i := 0; i < iters; i++ {
		if err := wc.Present(frame); err != nil {
			t.Fatalf("Present[%d]: %v", i, err)
		}
	}
	presentMS := float64(time.Since(start).Microseconds()) / (1000.0 * iters)

	// Time full RenderToImage (GPU render + CPU 256-byte row-aligned readback).
	start = time.Now()
	var img *image.RGBA
	for i := 0; i < 5; i++ {
		img, err = wc.RenderToImage(frame)
		if err != nil {
			t.Fatalf("RenderToImage[%d]: %v", i, err)
		}
	}
	readbackMS := float64(time.Since(start).Microseconds()) / (1000.0 * 5)

	lit := countNonBgPixels(img, 0, 0, W, H, [4]uint8{0x09, 0x0d, 0x16, 255}, 15)
	if lit < 300000 {
		t.Fatalf("expected stress frame to fill screen, got only %d lit pixels", lit)
	}
	t.Logf("Stress 500 rects + 500 text runs (2000 glyphs) on %s: drawCalls=%d sdfInst=%d txtInst=%d upload=%dB present=%.2f ms/frame readback=%.2f ms/frame lit=%dpx",
		wc.BackendInfo(), wc.lastStats.drawCalls, wc.lastStats.sdfInstances, wc.lastStats.textInstances, wc.lastStats.uploadBytes, presentMS, readbackMS, lit)

	// Verify clip change splits batches properly.
	cb := displaylist.NewBuilder(256, 256, 1, displaylist.Hex("#000000"))
	cb.FillRect(displaylist.Rect{X: 10, Y: 10, W: 50, H: 50}, displaylist.Radii{}, displaylist.Hex("#ff0000"), 0, displaylist.Color{}, displaylist.Gradient{})
	cb.PushClip(displaylist.Rect{X: 0, Y: 0, W: 128, H: 128}, displaylist.Radii{})
	cb.FillRect(displaylist.Rect{X: 20, Y: 20, W: 50, H: 50}, displaylist.Radii{}, displaylist.Hex("#00ff00"), 0, displaylist.Color{}, displaylist.Gradient{})
	cb.PopClip()
	cb.FillRect(displaylist.Rect{X: 30, Y: 30, W: 50, H: 50}, displaylist.Radii{}, displaylist.Hex("#0000ff"), 0, displaylist.Color{}, displaylist.Gradient{})
	if _, err := wc.RenderToImage(cb.Frame()); err != nil {
		t.Fatalf("clip split render: %v", err)
	}
	if wc.lastStats.drawCalls != 3 {
		t.Fatalf("expected clip change to split into 3 batches, got %d", wc.lastStats.drawCalls)
	}
}
