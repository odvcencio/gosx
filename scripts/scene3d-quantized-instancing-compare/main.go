// Command scene3d-quantized-instancing-compare scores a candidate render
// against a reference render of the same frames: PSNR over RGB, the changed
// pixel counts scene/imagediff reports, and temporal edge shimmer.
//
//	go run ./scripts/scene3d-quantized-instancing-compare -ref DIR -cand DIR
//
// Each directory holds frame-<k>.ppm files (P6, 8-bit) from
// scripts/scene3d-quantized-instancing-bench.mts. Shimmer follows
// docs/scene3d-image-quality.md: the RMS change, between adjacent frames, of
// the candidate's luma error against the reference, taken on reference edge
// pixels, in 8-bit display luma levels. The reference's own frame-to-frame
// change cancels because the error is candidate minus reference.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"m31labs.dev/gosx/scene/imagediff"
)

type frameScore struct {
	Frame           int     `json:"frame"`
	PSNR            float64 `json:"psnrDB"`
	ChangedExact    int     `json:"changedPixelsTolerance0"`
	ChangedTol2     int     `json:"changedPixelsTolerance2"`
	MaxChannelDelta int     `json:"maxChannelDelta"`
	MeanDelta       float64 `json:"meanChannelDelta"`
}

type report struct {
	Frames        []frameScore `json:"frames"`
	MinPSNR       float64      `json:"minPSNRdB"`
	ShimmerLevels float64      `json:"edgeShimmerLumaLevels"`
	ShimmerPairs  int          `json:"shimmerPairs"`
	EdgePixels    int          `json:"edgePixelsPerPair"`
}

func main() {
	refDir := flag.String("ref", "", "reference frames")
	candDir := flag.String("cand", "", "candidate frames")
	flag.Parse()
	if *refDir == "" || *candDir == "" {
		fmt.Fprintln(os.Stderr, "usage: -ref DIR -cand DIR")
		os.Exit(2)
	}
	ids := frameIDs(*refDir)
	if len(ids) < 2 {
		fmt.Fprintln(os.Stderr, "need at least two frames in", *refDir)
		os.Exit(1)
	}
	rep := report{MinPSNR: math.Inf(1)}
	refs := map[int]*image.RGBA{}
	cands := map[int]*image.RGBA{}
	for _, k := range ids {
		ref, err := readPPM(filepath.Join(*refDir, fmt.Sprintf("frame-%d.ppm", k)))
		must(err)
		cand, err := readPPM(filepath.Join(*candDir, fmt.Sprintf("frame-%d.ppm", k)))
		must(err)
		refs[k], cands[k] = ref, cand
		exact, err := imagediff.Compare(ref, cand, imagediff.Options{})
		must(err)
		tol2, err := imagediff.Compare(ref, cand, imagediff.Options{Tolerance: 2})
		must(err)
		score := frameScore{Frame: k, PSNR: psnr(ref, cand), ChangedExact: exact.ChangedPixels, ChangedTol2: tol2.ChangedPixels,
			MaxChannelDelta: exact.MaxChannelDelta, MeanDelta: exact.MeanChannelDelta}
		rep.Frames = append(rep.Frames, score)
		rep.MinPSNR = math.Min(rep.MinPSNR, score.PSNR)
	}
	var sum float64
	var count int
	for i := 0; i+1 < len(ids); i++ {
		a, b := ids[i], ids[i+1]
		s, n := shimmer(refs[a], refs[b], cands[a], cands[b])
		sum += s * s * float64(n)
		count += n
		rep.EdgePixels = n
		rep.ShimmerPairs++
	}
	if count > 0 {
		rep.ShimmerLevels = math.Sqrt(sum / float64(count))
	}
	out, _ := json.MarshalIndent(rep, "", "  ")
	fmt.Println(string(out))
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func frameIDs(dir string) []int {
	entries, err := os.ReadDir(dir)
	must(err)
	var ids []int
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, "frame-") && strings.HasSuffix(name, ".ppm") {
			if k, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(name, "frame-"), ".ppm")); err == nil {
				ids = append(ids, k)
			}
		}
	}
	sort.Ints(ids)
	return ids
}

func readPPM(path string) (*image.RGBA, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	var magic string
	var w, h, max int
	if _, err := fmt.Fscan(r, &magic, &w, &h, &max); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if magic != "P6" || max != 255 {
		return nil, fmt.Errorf("%s: unsupported PPM header %s %d", path, magic, max)
	}
	if _, err := r.ReadByte(); err != nil { // the single whitespace after the header
		return nil, err
	}
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	row := make([]byte, w*3)
	for y := 0; y < h; y++ {
		if _, err := ioReadFull(r, row); err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{R: row[x*3], G: row[x*3+1], B: row[x*3+2], A: 255})
		}
	}
	return img, nil
}

func ioReadFull(r *bufio.Reader, buf []byte) (int, error) {
	n := 0
	for n < len(buf) {
		m, err := r.Read(buf[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

func psnr(a, b *image.RGBA) float64 {
	var sq float64
	for i := 0; i < len(a.Pix); i += 4 {
		for c := 0; c < 3; c++ {
			d := float64(a.Pix[i+c]) - float64(b.Pix[i+c])
			sq += d * d
		}
	}
	n := float64(len(a.Pix) / 4 * 3)
	if sq == 0 {
		return math.Inf(1)
	}
	return 10 * math.Log10(255*255/(sq/n))
}

func luma(p []uint8) float64 {
	return 0.2126*float64(p[0]) + 0.7152*float64(p[1]) + 0.0722*float64(p[2])
}

// shimmer returns the RMS, over reference edge pixels of the first frame, of
// the change in luma error between frames a and b, in 8-bit levels.
func shimmer(refA, refB, candA, candB *image.RGBA) (float64, int) {
	w, h := refA.Bounds().Dx(), refA.Bounds().Dy()
	var sq float64
	var n int
	for y := 1; y < h-1; y++ {
		for x := 1; x < w-1; x++ {
			i := y*refA.Stride + x*4
			l := luma(refA.Pix[i:])
			gx := luma(refA.Pix[i+4:]) - luma(refA.Pix[i-4:])
			gy := luma(refA.Pix[i+refA.Stride:]) - luma(refA.Pix[i-refA.Stride:])
			if math.Hypot(gx, gy) < 16 {
				continue
			}
			ea := luma(candA.Pix[i:]) - l
			eb := luma(candB.Pix[i:]) - luma(refB.Pix[i:])
			d := eb - ea
			sq += d * d
			n++
		}
	}
	if n == 0 {
		return 0, 0
	}
	return math.Sqrt(sq / float64(n)), n
}
