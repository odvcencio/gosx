package compositor

import (
	"math"
	"os"
	"sync"
	"testing"

	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

func findTestTTF(t *testing.T, candidates ...string) []byte {
	t.Helper()
	for _, p := range candidates {
		data, err := os.ReadFile(p)
		if err == nil && len(data) > 0 {
			return data
		}
	}
	t.Skipf("no test font found in candidates: %v", candidates)
	return nil
}

func TestRegisterFontValidationAndLookup(t *testing.T) {
	if err := RegisterFont("", 400, false, []byte{1, 2, 3}); err == nil {
		t.Fatal("expected error for empty family name")
	}
	if err := RegisterFont("BadFont", 400, false, nil); err == nil {
		t.Fatal("expected error for empty font bytes")
	}
	if err := RegisterFont("BadFont", 400, false, []byte("not a valid ttf or otf")); err == nil {
		t.Fatal("expected error for corrupt font bytes")
	}
	if HasRegisteredFont("BadFont") {
		t.Fatal("failed RegisterFont must not mark family as registered")
	}

	const fam = "GoSX-NeverRegistered-Check"
	if HasRegisteredFont(fam) {
		t.Fatalf("expected HasRegisteredFont(%q) = false", fam)
	}
}

func TestRegisterFontMeasureAndRenderParity(t *testing.T) {
	monoBold := findTestTTF(t,
		"/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
	)
	serifReg := findTestTTF(t,
		"/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf",
	)

	// Make a mutable copy to prove RegisterFont defensively copies input bytes.
	mutable := append([]byte(nil), monoBold...)

	const customFam = "GoSX Custom WebFont"
	if err := RegisterFont(` "`+customFam+`" `, 700, false, mutable); err != nil {
		t.Fatalf("RegisterFont failed: %v", err)
	}
	// Mutate caller slice immediately after registration.
	clear(mutable)

	if !HasRegisteredFont("gosx custom webfont") {
		t.Fatal("expected case-insensitive HasRegisteredFont to return true")
	}
	if !HasRegisteredFont(`'GoSX Custom WebFont'`) {
		t.Fatal("expected quoted HasRegisteredFont to return true")
	}

	const sample = "iiiiiiiiiiWWWWW"
	wCustom, hCustom := MeasureText(sample, customFam, 20, 700)
	wMono, hMono := MeasureText(sample, "monospace", 20, 700)
	wSans, _ := MeasureText(sample, "sans-serif", 20, 400)
	if wCustom <= 0 || hCustom <= 0 {
		t.Fatalf("invalid custom font metrics: %.2fx%.2f", wCustom, hCustom)
	}
	if math.Abs(float64(wCustom-wMono)) > 0.5 || math.Abs(float64(hCustom-hMono)) > 0.5 {
		t.Fatalf("expected custom mono font metrics (%.2fx%.2f) to match monospace bold (%.2fx%.2f)", wCustom, hCustom, wMono, hMono)
	}
	if math.Abs(float64(wCustom-wSans)) < 5.0 {
		t.Fatalf("expected custom mono font width (%.2f) to differ clearly from sans-serif (%.2f)", wCustom, wSans)
	}

	// Render with both WGPU (real Vulkan) and Software compositor.
	b := displaylist.NewBuilder(360, 96, 1, displaylist.Hex("#0f172a"))
	b.DrawText(displaylist.Rect{X: 16, Y: 18, W: 320, H: 28}, "Custom @font-face", customFam, 20, 700, false, false, false, displaylist.Hex("#38bdf8"))
	b.DrawText(displaylist.Rect{X: 16, Y: 52, W: 320, H: 24}, "Synthetic Italic", `"`+customFam+`", sans-serif`, 16, 700, true, false, false, displaylist.Hex("#f8fafc"))
	frame := b.Frame()

	sw := NewSoftware(Config{Width: 360, Height: 96, Scale: 1})
	defer func() { _ = sw.Close() }()
	swImg, err := sw.RenderToImage(frame)
	if err != nil {
		t.Fatalf("sw.RenderToImage: %v", err)
	}
	bg := [4]uint8{0x0f, 0x17, 0x2a, 255}
	if lit := countNonBgPixels(swImg, 12, 12, 340, 84, bg, 30); lit < 200 {
		t.Fatalf("expected software custom font glyphs, got only %d lit pixels", lit)
	}

	gpu, err := NewWGPU(Config{Width: 360, Height: 96, Scale: 1})
	if err != nil {
		t.Skipf("WGPU unavailable: %v", err)
	}
	defer func() { _ = gpu.Close() }()
	gpuImg, err := gpu.RenderToImage(frame)
	if err != nil {
		t.Fatalf("gpu.RenderToImage: %v", err)
	}
	var sumDiff float64
	for y := 0; y < 96; y++ {
		for x := 0; x < 360; x++ {
			sumDiff += float64(colorDist(pixelAt(gpuImg, x, y), pixelAt(swImg, x, y)))
		}
	}
	meanDiff := sumDiff / float64(360*96)
	t.Logf("Custom @font-face GPU vs Software parity on %s: meanDiff=%.3f", gpu.BackendInfo(), meanDiff)
	if meanDiff >= 1.0 {
		t.Fatalf("custom @font-face GPU vs SW mismatch: meanDiff=%.3f", meanDiff)
	}

	// Verify re-registration replaces the face cleanly.
	if err := RegisterFont(customFam, 700, false, serifReg); err != nil {
		t.Fatalf("re-RegisterFont failed: %v", err)
	}
	wReplaced, _ := MeasureText(sample, customFam, 20, 700)
	if math.Abs(float64(wReplaced-wCustom)) < 5.0 {
		t.Fatalf("expected re-registered serif width (%.2f) to differ from previous mono width (%.2f)", wReplaced, wCustom)
	}
}

func TestRegisterFontConcurrency(t *testing.T) {
	data := findTestTTF(t,
		"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
	)
	const fam = "GoSX Concurrent Font"
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 10; j++ {
				if err := RegisterFont(fam, 400+id*100, j%2 == 0, data); err != nil {
					t.Errorf("RegisterFont error: %v", err)
				}
				_ = HasRegisteredFont(fam)
				_, _ = MeasureText("Race check 123", fam, 14, 400+id*100)
			}
		}(i)
	}
	wg.Wait()
	if !HasRegisteredFont(fam) {
		t.Fatal("expected concurrent font family to be registered")
	}
}
