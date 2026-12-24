// Package scene3dgate measures a Scene3D candidate render against a
// reference render of the same scene, camera and size, and prints the result
// as a table of gates (metric, threshold, measured, PASS or FAIL).
//
// It has no browser dependency. An e2e test captures frames and the page
// probe (see ProbeScript), then hands both to this package. The metrics are:
//
//   - pooled PSNR and mean SSIM of the candidate against the reference;
//   - interior cracks: pixels that the reference covers, away from its
//     silhouette edge, where the candidate shows the background;
//   - temporal shimmer: RMS luma change between consecutive candidate frames;
//   - frame time p50 and p95, from GPU timestamp queries when the runtime
//     exposes them, else from the CPU frame interval;
//   - the count of WebGPU validation errors the probe saw.
package scene3dgate

import (
	"errors"
	"fmt"
	"image"
	"image/color"
	"io"
	"math"
	"sort"
	"strings"
	"text/tabwriter"
)

// Options controls Compare.
type Options struct {
	// Background is the scene's clear color. Nil uses the reference's
	// top-left pixel, which is background in a scene with a clear border.
	Background color.Color
	// CoverTolerance is the largest per-channel difference (8-bit) from the
	// background at which a pixel still counts as background. Zero uses 6.
	CoverTolerance int
	// EdgeMargin is how many pixels inside the reference silhouette a pixel
	// must be before a crack there counts. It keeps anti-aliased edges out of
	// the crack count. Zero uses 2.
	EdgeMargin int
}

// ImageMetrics is the result of comparing one candidate with the reference.
type ImageMetrics struct {
	Width, Height int
	// PSNR is the peak signal-to-noise ratio in dB over all RGB samples. It is
	// +Inf when the images are identical.
	PSNR float64
	// SSIM is the mean structural similarity of luma over 8x8 windows
	// (stride 4). It is 1 when the images are identical.
	SSIM float64
	// SilhouettePixels is how many pixels the reference covers.
	SilhouettePixels int
	// InteriorPixels is how many of those lie at least EdgeMargin pixels from
	// the silhouette edge.
	InteriorPixels int
	// Cracks is how many interior pixels show background in the candidate.
	Cracks int
}

// Compare measures candidate against reference. The images must have the same
// size.
func Compare(reference, candidate image.Image, opt Options) (ImageMetrics, error) {
	if reference == nil || candidate == nil {
		return ImageMetrics{}, errors.New("scene3dgate: reference and candidate are required")
	}
	rb, cb := reference.Bounds(), candidate.Bounds()
	if rb.Dx() != cb.Dx() || rb.Dy() != cb.Dy() || rb.Empty() {
		return ImageMetrics{}, fmt.Errorf("scene3dgate: reference is %dx%d and candidate is %dx%d; they must match and be non-empty",
			rb.Dx(), rb.Dy(), cb.Dx(), cb.Dy())
	}
	w, h := rb.Dx(), rb.Dy()
	ref, cand := toRGB(reference), toRGB(candidate)

	bg := opt.Background
	if bg == nil {
		bg = reference.At(rb.Min.X, rb.Min.Y)
	}
	tol := opt.CoverTolerance
	if tol <= 0 {
		tol = 6
	}
	margin := opt.EdgeMargin
	if margin <= 0 {
		margin = 2
	}
	br, bgc, bb := to8(bg)

	out := ImageMetrics{Width: w, Height: h}

	var sq float64
	for i := range ref {
		d := float64(ref[i]) - float64(cand[i])
		sq += d * d
	}
	mse := sq / float64(len(ref))
	if mse == 0 {
		out.PSNR = math.Inf(1)
	} else {
		out.PSNR = 10 * math.Log10(255*255/mse)
	}

	covered := func(p []uint8, x, y int) bool {
		i := (y*w + x) * 3
		return absDiff(p[i], br) > tol || absDiff(p[i+1], bgc) > tol || absDiff(p[i+2], bb) > tol
	}
	refCover := make([]bool, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if covered(ref, x, y) {
				refCover[y*w+x] = true
				out.SilhouettePixels++
			}
		}
	}
	interior := erode(refCover, w, h, margin)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if !interior[y*w+x] {
				continue
			}
			out.InteriorPixels++
			if !covered(cand, x, y) {
				out.Cracks++
			}
		}
	}

	out.SSIM = ssim(luma(ref, w, h), luma(cand, w, h), w, h)
	return out, nil
}

// Shimmer returns the RMS change in luma, in 8-bit levels, between each pair
// of consecutive frames, pooled over every pixel and pair. A static scene on
// a static camera gives 0. It needs at least two frames of one size.
func Shimmer(frames []image.Image) (float64, error) {
	if len(frames) < 2 {
		return 0, errors.New("scene3dgate: shimmer needs at least two frames")
	}
	b0 := frames[0].Bounds()
	prev := luma(toRGB(frames[0]), b0.Dx(), b0.Dy())
	var sq float64
	var n int
	for _, f := range frames[1:] {
		b := f.Bounds()
		if b.Dx() != b0.Dx() || b.Dy() != b0.Dy() {
			return 0, errors.New("scene3dgate: shimmer frames differ in size")
		}
		cur := luma(toRGB(f), b.Dx(), b.Dy())
		for i := range cur {
			d := cur[i] - prev[i]
			sq += d * d
		}
		n += len(cur)
		prev = cur
	}
	return math.Sqrt(sq / float64(n)), nil
}

// Timing holds per-frame durations in milliseconds.
type Timing struct {
	// Source is "gpu-timestamp" or "cpu-frame".
	Source    string
	SamplesMS []float64
}

// Percentile returns the nearest-rank percentile (0..100) of the samples, or
// NaN when there are none.
func (t Timing) Percentile(p float64) float64 {
	if len(t.SamplesMS) == 0 {
		return math.NaN()
	}
	s := append([]float64(nil), t.SamplesMS...)
	sort.Float64s(s)
	rank := int(math.Ceil(p / 100 * float64(len(s))))
	if rank < 1 {
		rank = 1
	}
	if rank > len(s) {
		rank = len(s)
	}
	return s[rank-1]
}

// Report is everything measured for one candidate.
type Report struct {
	Image         ImageMetrics
	Shimmer       float64
	ShimmerFrames int
	Timing        Timing
	// ValidationErrors counts WebGPU validation errors and lost devices.
	ValidationErrors int
	// Devices counts WebGPU devices the probe saw. Zero means the error count
	// above proves nothing.
	Devices int
}

// Thresholds sets the gates. Crack and error limits always apply. A zero
// MinPSNR, MinSSIM, MaxShimmer, MaxP50MS or MaxP95MS leaves that gate off.
type Thresholds struct {
	MinPSNR, MinSSIM    float64
	MaxCracks           int
	MaxShimmer          float64
	MaxP50MS, MaxP95MS  float64
	MaxValidationErrors int
	// MinTimingSamples adds a gate on how many frame-time samples were taken.
	// A static scene redraws only when something changes, so it can produce
	// almost none; time an animated run of the scene.
	MinTimingSamples int
	// RequireDevice adds a gate that the probe saw at least one WebGPU device.
	RequireDevice bool
}

// Row is one line of the gate table.
type Row struct {
	Metric    string
	Op        string // ">=" or "<="
	Threshold float64
	Measured  float64
	Unit      string
	Pass      bool
}

// Table is the gate table.
type Table []Row

// Pass reports whether every row passes.
func (t Table) Pass() bool {
	for _, r := range t {
		if !r.Pass {
			return false
		}
	}
	return true
}

// Failed returns the metric names of the failing rows.
func (t Table) Failed() []string {
	var out []string
	for _, r := range t {
		if !r.Pass {
			out = append(out, r.Metric)
		}
	}
	return out
}

// Evaluate applies the thresholds to the report. A NaN measurement fails.
func Evaluate(r Report, th Thresholds) Table {
	var t Table
	min := func(metric string, threshold, measured float64, unit string) {
		t = append(t, Row{metric, ">=", threshold, measured, unit, measured >= threshold})
	}
	max := func(metric string, threshold, measured float64, unit string) {
		t = append(t, Row{metric, "<=", threshold, measured, unit, measured <= threshold})
	}
	if th.MinPSNR > 0 {
		min("psnr", th.MinPSNR, r.Image.PSNR, "dB")
	}
	if th.MinSSIM > 0 {
		min("ssim", th.MinSSIM, r.Image.SSIM, "")
	}
	max("interior_cracks", float64(th.MaxCracks), float64(r.Image.Cracks), "px")
	if th.MaxShimmer > 0 {
		max("shimmer_rms", th.MaxShimmer, r.Shimmer, "levels")
	}
	prefix := "cpu_frame"
	if r.Timing.Source == "gpu-timestamp" {
		prefix = "gpu_frame"
	}
	if th.MaxP50MS > 0 {
		max(prefix+"_p50", th.MaxP50MS, r.Timing.Percentile(50), "ms")
	}
	if th.MaxP95MS > 0 {
		max(prefix+"_p95", th.MaxP95MS, r.Timing.Percentile(95), "ms")
	}
	if th.MinTimingSamples > 0 {
		min("timing_samples", float64(th.MinTimingSamples), float64(len(r.Timing.SamplesMS)), "")
	}
	max("webgpu_validation_errors", float64(th.MaxValidationErrors), float64(r.ValidationErrors), "")
	if th.RequireDevice {
		min("webgpu_devices_observed", 1, float64(r.Devices), "")
	}
	return t
}

// Print writes the table and a one-line verdict.
func (t Table) Print(w io.Writer) {
	tw := tabwriter.NewWriter(w, 2, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "metric\tthreshold\tmeasured\tresult")
	for _, r := range t {
		verdict := "PASS"
		if !r.Pass {
			verdict = "FAIL"
		}
		unit := ""
		if r.Unit != "" {
			unit = " " + r.Unit
		}
		fmt.Fprintf(tw, "%s\t%s %s%s\t%s%s\t%s\n", r.Metric, r.Op, num(r.Threshold), unit, num(r.Measured), unit, verdict)
	}
	_ = tw.Flush()
	if t.Pass() {
		fmt.Fprintln(w, "gates: PASS")
	} else {
		fmt.Fprintf(w, "gates: FAIL (%s)\n", strings.Join(t.Failed(), ", "))
	}
}

// String renders the table.
func (t Table) String() string {
	var b strings.Builder
	t.Print(&b)
	return b.String()
}

func num(v float64) string {
	switch {
	case math.IsInf(v, 1):
		return "inf"
	case math.IsNaN(v):
		return "n/a"
	case v == math.Trunc(v) && math.Abs(v) < 1e9:
		return fmt.Sprintf("%d", int64(v))
	}
	return fmt.Sprintf("%.4g", v)
}

func to8(c color.Color) (uint8, uint8, uint8) {
	r, g, b, _ := c.RGBA()
	return uint8(r >> 8), uint8(g >> 8), uint8(b >> 8)
}

func absDiff(a, b uint8) int {
	if a > b {
		return int(a - b)
	}
	return int(b - a)
}

// toRGB flattens an image to 8-bit RGB triples, dropping alpha.
func toRGB(img image.Image) []uint8 {
	b := img.Bounds()
	out := make([]uint8, 0, b.Dx()*b.Dy()*3)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl := to8(img.At(x, y))
			out = append(out, r, g, bl)
		}
	}
	return out
}

func luma(rgb []uint8, w, h int) []float64 {
	out := make([]float64, w*h)
	for i := range out {
		out[i] = 0.2126*float64(rgb[i*3]) + 0.7152*float64(rgb[i*3+1]) + 0.0722*float64(rgb[i*3+2])
	}
	return out
}

// erode keeps the pixels whose whole (2m+1)x(2m+1) neighborhood is set. Pixels
// within m of the image border are dropped.
func erode(in []bool, w, h, m int) []bool {
	horiz := make([]bool, w*h)
	for y := 0; y < h; y++ {
		run := 0
		for x := 0; x < w; x++ {
			if in[y*w+x] {
				run++
			} else {
				run = 0
			}
			// run counts set pixels ending at x; the window [x-2m, x] centers at x-m.
			if run >= 2*m+1 {
				horiz[y*w+x-m] = true
			}
		}
	}
	out := make([]bool, w*h)
	for x := 0; x < w; x++ {
		run := 0
		for y := 0; y < h; y++ {
			if horiz[y*w+x] {
				run++
			} else {
				run = 0
			}
			if run >= 2*m+1 {
				out[(y-m)*w+x] = true
			}
		}
	}
	return out
}

func ssim(a, b []float64, w, h int) float64 {
	const win, stride = 8, 4
	const c1, c2 = (0.01 * 255) * (0.01 * 255), (0.03 * 255) * (0.03 * 255)
	if w < win || h < win {
		// Too small for a window: use one window over the whole image.
		return ssimWindow(a, b, w, 0, 0, w, h, c1, c2)
	}
	var sum float64
	var n int
	for y := 0; y+win <= h; y += stride {
		for x := 0; x+win <= w; x += stride {
			sum += ssimWindow(a, b, w, x, y, win, win, c1, c2)
			n++
		}
	}
	return sum / float64(n)
}

func ssimWindow(a, b []float64, stride, x0, y0, ww, wh int, c1, c2 float64) float64 {
	n := float64(ww * wh)
	var ma, mb float64
	for y := y0; y < y0+wh; y++ {
		for x := x0; x < x0+ww; x++ {
			ma += a[y*stride+x]
			mb += b[y*stride+x]
		}
	}
	ma /= n
	mb /= n
	var va, vb, cov float64
	for y := y0; y < y0+wh; y++ {
		for x := x0; x < x0+ww; x++ {
			da, db := a[y*stride+x]-ma, b[y*stride+x]-mb
			va += da * da
			vb += db * db
			cov += da * db
		}
	}
	if n > 1 { // a single pixel does not vary
		va /= n - 1
		vb /= n - 1
		cov /= n - 1
	}
	num := (2*ma*mb + c1) * (2*cov + c2)
	den := (ma*ma + mb*mb + c1) * (va + vb + c2)
	return num / den
}
