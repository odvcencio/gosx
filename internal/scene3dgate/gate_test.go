package scene3dgate

import (
	"image"
	"image/color"
	"math"
	"strings"
	"testing"
)

// scene draws a bright 40x40 square on a dark 64x64 field, with an optional
// hole in its middle.
func scene(hole bool) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	bg := color.RGBA{10, 10, 10, 255}
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			img.SetRGBA(x, y, bg)
			if x >= 12 && x < 52 && y >= 12 && y < 52 {
				img.SetRGBA(x, y, color.RGBA{200, uint8(100 + x), 50, 255})
			}
		}
	}
	if hole {
		for y := 28; y < 36; y++ {
			for x := 28; x < 36; x++ {
				img.SetRGBA(x, y, bg)
			}
		}
	}
	return img
}

func TestCompareIdentical(t *testing.T) {
	m, err := Compare(scene(false), scene(false), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !math.IsInf(m.PSNR, 1) || m.SSIM != 1 || m.Cracks != 0 || m.InteriorPixels == 0 {
		t.Fatalf("identical images: %+v", m)
	}
}

// A single pixel has no spread to divide by.
func TestCompareOnePixel(t *testing.T) {
	grey, white := image.NewNRGBA(image.Rect(0, 0, 1, 1)), image.NewNRGBA(image.Rect(0, 0, 1, 1))
	grey.Set(0, 0, color.Gray{Y: 40})
	white.Set(0, 0, color.White)
	same, err := Compare(grey, grey, Options{})
	if err != nil {
		t.Fatal(err)
	}
	other, err := Compare(grey, white, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if same.SSIM != 1 || !(other.SSIM > 0 && other.SSIM < 0.5) {
		t.Fatalf("SSIM of equal pixels %v, of grey and white %v", same.SSIM, other.SSIM)
	}
}

func TestCompareFindsCracks(t *testing.T) {
	m, err := Compare(scene(false), scene(true), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if m.Cracks != 64 {
		t.Fatalf("cracks = %d, want 64 (an 8x8 hole)", m.Cracks)
	}
	if math.IsInf(m.PSNR, 1) || m.SSIM >= 1 {
		t.Fatalf("broken candidate scored as identical: %+v", m)
	}
	tbl := Evaluate(Report{Image: m}, Thresholds{MaxCracks: 0})
	if tbl.Pass() || len(tbl.Failed()) != 1 || tbl.Failed()[0] != "interior_cracks" {
		t.Fatalf("crack gate should fail alone:\n%s", tbl)
	}
}

func TestEdgeMarginIgnoresSilhouetteEdge(t *testing.T) {
	cand := scene(false)
	// Erase the outermost ring of the square: an edge difference, not a crack.
	for x := 12; x < 52; x++ {
		cand.SetRGBA(x, 12, color.RGBA{10, 10, 10, 255})
	}
	m, _ := Compare(scene(false), cand, Options{})
	if m.Cracks != 0 {
		t.Fatalf("an edge row counted as %d cracks", m.Cracks)
	}
}

func TestSizeMismatch(t *testing.T) {
	if _, err := Compare(scene(false), image.NewRGBA(image.Rect(0, 0, 8, 8)), Options{}); err == nil {
		t.Fatal("expected a size error")
	}
}

func TestShimmer(t *testing.T) {
	s, err := Shimmer([]image.Image{scene(false), scene(false), scene(false)})
	if err != nil || s != 0 {
		t.Fatalf("static frames: shimmer %v, err %v", s, err)
	}
	s, _ = Shimmer([]image.Image{scene(false), scene(true), scene(false)})
	if s <= 0 {
		t.Fatalf("changing frames gave shimmer %v", s)
	}
	if _, err := Shimmer([]image.Image{scene(false)}); err == nil {
		t.Fatal("one frame should be an error")
	}
}

func TestPercentile(t *testing.T) {
	tm := Timing{SamplesMS: []float64{5, 1, 3, 2, 4, 6, 7, 8, 9, 10}}
	if p := tm.Percentile(50); p != 5 {
		t.Fatalf("p50 = %v", p)
	}
	if p := tm.Percentile(95); p != 10 {
		t.Fatalf("p95 = %v", p)
	}
	if !math.IsNaN((Timing{}).Percentile(50)) {
		t.Fatal("empty timing should be NaN")
	}
}

func TestEvaluateAndPrint(t *testing.T) {
	r := Report{
		Image:   ImageMetrics{PSNR: math.Inf(1), SSIM: 1},
		Timing:  Timing{Source: "cpu-frame", SamplesMS: []float64{16, 17, 18}},
		Devices: 1,
	}
	tbl := Evaluate(r, Thresholds{MinPSNR: 40, MinSSIM: .99, MaxP50MS: 20, MaxP95MS: 17, RequireDevice: true})
	out := tbl.String()
	for _, want := range []string{"psnr", "inf", "cpu_frame_p95", "FAIL", "gates: FAIL (cpu_frame_p95)"} {
		if !strings.Contains(out, want) {
			t.Errorf("table missing %q:\n%s", want, out)
		}
	}
	if (Evaluate(Report{Timing: Timing{}}, Thresholds{MaxP50MS: 1})).Pass() {
		t.Error("a missing timing sample must fail its gate")
	}
}

func TestProbe(t *testing.T) {
	p, err := DecodeProbe(`{"devices":1,"uncaptured":1,"scoped":2,"lost":0,"gpuFrameMS":[1,2],"cpuFrameMS":[16]}`)
	if err != nil || p.ErrorCount() != 3 || p.Timing().Source != "gpu-timestamp" {
		t.Fatalf("%+v %v", p, err)
	}
	if _, err := DecodeProbe("null"); err == nil {
		t.Fatal("null probe must error")
	}
	if !strings.Contains(ProbeScript, "uncapturederror") {
		t.Fatal("probe script not embedded")
	}
}
