package palette

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"sort"
	"strings"
	"testing"
)

// An intentionally plain greyscale ramp keeps the fixture independent of any
// game's palette and admits neighbours under the default distance limit.
var goldenColors = []uint32{
	0x000000, 0x111111, 0x222222, 0x333333, 0x444444, 0x555555, 0x666666, 0x777777,
	0x888888, 0x999999, 0xaaaaaa, 0xbbbbbb, 0xcccccc, 0xdddddd, 0xeeeeee, 0xffffff,
}

func mustLUT(t testing.TB, colors []uint32, opts *Options) *LUT {
	t.Helper()
	lut, err := BuildLUT(colors, opts)
	if err != nil {
		t.Fatal(err)
	}
	return lut
}

func TestColorConversions(t *testing.T) {
	for _, v := range []float64{0, 0.003, 0.04045, 0.25, 0.5, 1} {
		if got := LinearToSRGB(SRGBToLinear(v)); math.Abs(got-v) > 3e-8 {
			t.Fatalf("sRGB round trip %g: %g", v, got)
		}
	}
	// Published Oklab matrices: linear red, green, blue and white.
	for _, tc := range []struct {
		rgb  uint32
		want [3]float64
	}{
		{0xff0000, [3]float64{0.62795536, 0.22486306, 0.12584630}},
		{0x00ff00, [3]float64{0.86643961, -0.23388757, 0.17949848}},
		{0x0000ff, [3]float64{0.45201372, -0.03245698, -0.31152815}},
		{0xffffff, [3]float64{1, 0, 0}},
	} {
		l, a, b := RGBToOklab(tc.rgb)
		for i, v := range []float64{l, a, b} {
			if math.Abs(v-tc.want[i]) > 1e-7 {
				t.Fatalf("%06x channel %d: %g", tc.rgb, i, v)
			}
		}
		if got := OklabToRGB(l, a, b); got != tc.rgb {
			t.Fatalf("RGB round trip: %06x != %06x", got, tc.rgb)
		}
	}
	for c := uint32(0); c < 0x1000000; c += 997 {
		l, a, b := RGBToOklab(c)
		if got := OklabToRGB(l, a, b); got != c {
			t.Fatalf("RGB round trip: %06x != %06x", got, c)
		}
	}
}

func TestExactPaletteColors(t *testing.T) {
	// Include several colours in the same 64^3 cell: the volume must match
	// pinning semantics, while Snap preserves every original exact RGB value.
	colors := append(append([]uint32(nil), goldenColors...), 0x111112, 0x111113, 0x000001)
	lut := mustLUT(t, colors, nil)
	for _, strength := range []float64{-1, 0, 0.06, 1, 2} {
		pixels := make([]byte, len(colors)*64*4)
		for i := 0; i < len(pixels); i += 4 {
			c := colors[(i/4)%len(colors)]
			pixels[i], pixels[i+1], pixels[i+2], pixels[i+3] = byte(c>>16), byte(c>>8), byte(c), byte(i/4)
		}
		want := append([]byte(nil), pixels...)
		Snap(pixels, len(colors)*8, 8, lut, -9, 13, strength)
		if !bytes.Equal(pixels, want) {
			t.Fatalf("exact RGB/alpha changed at strength %g", strength)
		}
	}
}

// oracleCell deliberately uses a full palette scan and tests all segments,
// without BuildLUT's L bounds, precomputed segments or private colour helpers.
// It also applies pinning in palette order to this one cell.
func oracleCell(colors []uint32, o Options, r, g, b int) [4]byte {
	labs := make([][3]float64, len(colors))
	for i, c := range colors {
		labs[i][0], labs[i][1], labs[i][2] = RGBToOklab(c)
	}
	l, a, blue := LinearToOklab(SRGBToLinear((float64(r)+0.5)/float64(o.Size)), SRGBToLinear((float64(g)+0.5)/float64(o.Size)), SRGBToLinear((float64(b)+0.5)/float64(o.Size)))
	q := [3]float64{l, a, blue}
	dist := func(p [3]float64) float64 { return (p[0]-l)*(p[0]-l) + (p[1]-a)*(p[1]-a) + (p[2]-blue)*(p[2]-blue) }
	i1, best := 0, math.Inf(1)
	for i, p := range labs {
		if d := dist(p); d < best {
			i1, best = i, d
		}
	}
	i2, t2 := i1, 0.0
	for j, p := range labs {
		v := [3]float64{p[0] - labs[i1][0], p[1] - labs[i1][1], p[2] - labs[i1][2]}
		weighted := v[0]*v[0] + o.ChromaWeight*o.ChromaWeight*(v[1]*v[1]+v[2]*v[2])
		if j == i1 || weighted <= 1e-10 || weighted > o.MaxDitherDist*o.MaxDitherDist {
			continue
		}
		tt := ((q[0]-labs[i1][0])*v[0] + (q[1]-labs[i1][1])*v[1] + (q[2]-labs[i1][2])*v[2]) / (v[0]*v[0] + v[1]*v[1] + v[2]*v[2])
		tt = math.Max(0, math.Min(0.5, tt))
		projected := [3]float64{labs[i1][0] + tt*v[0], labs[i1][1] + tt*v[1], labs[i1][2] + tt*v[2]}
		if d := dist(projected); d < best-1e-9 {
			best, i2, t2 = d, j, tt
		}
	}
	if t2 < o.DeadZone {
		t2 = 0
	}
	e := [4]byte{byte(i1), byte(i2), byte(math.Floor(t2*510 + 0.5)), 255}
	for i, c := range colors {
		cell := func(v uint32) int { return min(o.Size-1, int(v)*o.Size/255) }
		cr, cg, cb := cell(c>>16), cell(c>>8&255), cell(c&255)
		if abs(r-cr) <= 1 && abs(g-cg) <= 1 && abs(b-cb) <= 1 && e[0] == byte(i) {
			e[2] = 0
		}
		if r == cr && g == cg && b == cb {
			e[0], e[1], e[2] = byte(i), byte(i), 0
		}
	}
	return e
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

func TestLUTBruteForce12000Colors(t *testing.T) {
	colors := []uint32{0x0c1020, 0x1e293b, 0x3f526b, 0x657b92, 0xa1b1c0, 0xe8eef4, 0x291820, 0x59323c, 0x98544f, 0xd08863, 0xf3c38d, 0x234438, 0x4c7456, 0x92aa71, 0xc8d8a1, 0x68618c}
	o := DefaultOptions()
	lut := mustLUT(t, colors, &o)
	partners := 0
	// Odd multiplicative stride samples 12,000 distinct cells of the volume.
	for i := 0; i < 12000; i++ {
		k := (i * 7919) % (o.Size * o.Size * o.Size)
		r, g, b := k%o.Size, k/o.Size%o.Size, k/(o.Size*o.Size)
		want := oracleCell(colors, o, r, g, b)
		got := [4]byte{lut.data[k*4], lut.data[k*4+1], lut.data[k*4+2], lut.data[k*4+3]}
		if got != want {
			t.Fatalf("cell (%d,%d,%d): nearest/partner/t/alpha %v != brute force %v", r, g, b, got, want)
		}
		if got[2] > 0 {
			partners++
		}
	}
	if partners == 0 {
		t.Fatal("sample did not exercise partners")
	}
	t.Logf("12000 cell centres match brute-force Oklab nearest, partner and t; %d dither cells", partners)
}

func TestLUTOptionsAndPinning(t *testing.T) {
	colors := []uint32{0x000000, 0x111111, 0x333333, 0x777777, 0xffffff, 0x111112}
	for _, tc := range []struct {
		name               string
		maxD, weight, dead float64
	}{
		{"defaults", 0.25, 4, 0.08}, {"no-partners", 0, 4, 0.08}, {"no-dead-zone", 0.25, 4, 0}, {"wide-chromatic", 2, 0, 0.3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := Options{Size: 16, MaxDitherDist: tc.maxD, ChromaWeight: tc.weight, DeadZone: tc.dead}
			lut := mustLUT(t, colors, &o)
			for k := 0; k < 16*16*16; k++ {
				r, g, b := k%16, k/16%16, k/256
				want := oracleCell(colors, o, r, g, b)
				nearest, partner, tt := lut.Cell(r, g, b)
				if got := [4]byte{nearest, partner, tt, 255}; got != want {
					t.Fatalf("cell %d: %v != %v", k, got, want)
				}
			}
		})
	}
	// All 256 entries, including duplicate colours, are legal.
	colors = make([]uint32, 256)
	for i := range colors {
		colors[i] = uint32(i) * 0x010101
	}
	lut := mustLUT(t, colors, &Options{Size: 2})
	if lut.Size() != 2 || lut.Count() != 256 {
		t.Fatal("LUT dimensions")
	}
	buf := make([]byte, 256*4)
	for i, c := range colors {
		buf[i*4], buf[i*4+1], buf[i*4+2], buf[i*4+3] = byte(c>>16), byte(c>>8), byte(c), 255
	}
	want := append([]byte(nil), buf...)
	Snap(buf, 256, 1, lut, 0, 0, 1)
	if !bytes.Equal(buf, want) {
		t.Fatal("256 colliding exact palette entries changed")
	}
	for _, opts := range []Options{{Size: 1}, {Size: 257}, {Size: 8, DeadZone: 0.6}, {Size: 8, ChromaWeight: -1}, {Size: 8, MaxDitherDist: math.NaN()}} {
		if _, err := BuildLUT(colors, &opts); err == nil {
			t.Fatalf("accepted invalid options %+v", opts)
		}
	}
	for _, colors := range [][]uint32{nil, make([]uint32, 257), {0x1000000}} {
		if _, err := BuildLUT(colors, nil); err == nil {
			t.Fatal("accepted invalid palette")
		}
	}
}

func TestSnapAnchoredBayer4(t *testing.T) {
	lut := mustLUT(t, goldenColors, nil)
	var rgb uint32
	var entry [4]byte
	for c := uint32(0); c <= 255; c++ {
		k := (lut.channel[c] + lut.size*(lut.channel[c]+lut.size*lut.channel[c])) * 4
		if lut.data[k+2] > 60 && lut.data[k+2] < 240 {
			rgb = c * 0x010101
			copy(entry[:], lut.data[k:k+4])
			break
		}
	}
	if rgb == 0 {
		t.Fatal("missing dither fixture")
	}
	input := make([]byte, 8*8*4) // 8x8 pixels; the Bayer period is 4
	for i := 0; i < len(input); i += 4 {
		input[i], input[i+1], input[i+2], input[i+3] = byte(rgb>>16), byte(rgb>>8), byte(rgb), byte(i/4)
	}
	snap := func(x, y int, strength float64) []byte {
		p := append([]byte(nil), input...)
		Snap(p, 8, 8, lut, x, y, strength)
		return p
	}
	a := snap(-3, 11, 1)
	if !bytes.Equal(a, snap(1, 11, 1)) || !bytes.Equal(a, snap(-3, 15, 1)) {
		t.Fatal("4px Bayer period changed")
	}
	if bytes.Equal(a, snap(-2, 11, 1)) {
		t.Fatal("1px origin shift had no effect")
	}
	for _, strength := range []float64{0, 0.06, 0.5, 1, 2} {
		out := snap(-3, 11, strength)
		for y := 0; y < 8; y++ {
			for x := 0; x < 8; x++ {
				i, idx := (y*8+x)*4, entry[0]
				tbl := SnapThresholds(strength)
				if int16(entry[2]) > tbl[bayer4[((y+11)&3)*4+((x-3)&3)]] {
					idx = entry[1]
				}
				got := uint32(out[i])<<16 | uint32(out[i+1])<<8 | uint32(out[i+2])
				if got != goldenColors[idx] || out[i+3] != input[i+3] {
					t.Fatalf("strength=%g pixel=(%d,%d) RGB/alpha mismatch", strength, x, y)
				}
			}
		}
	}
	if !bytes.Equal(snap(0, 0, 0), snap(0, 0, math.NaN())) {
		t.Fatal("NaN strength must disable dither")
	}
}

func TestBakeDither(t *testing.T) {
	for _, kind := range []DitherKind{Bayer4, Bayer8, IGN} {
		thresholds := make(map[float64]bool)
		for y := -8; y < 8; y++ {
			for x := -8; x < 8; x++ {
				thr := DitherThreshold(x, y, kind)
				if thr <= 0 || thr >= 1 {
					t.Fatalf("threshold %g outside (0,1)", thr)
				}
				thresholds[thr] = true
				o := DitherOptions{At: 0.5, Width: 0.2, Kind: kind}
				for _, tt := range []float64{0, 0.39, 0.4, 0.45, 0.5, 0.55, 0.6, 1} {
					want := uint32(1)
					if (tt-0.5)/0.2+0.5 > thr {
						want = 2
					}
					if got := DitherPick(x, y, tt, 1, 2, &o); got != want {
						t.Fatalf("pick %g at %d,%d: %d != %d", tt, x, y, got, want)
					}
				}
				for _, v := range []float64{-1.8, -0.5, 0, 0.2, 0.45, 0.5, 0.55, 2.8} {
					base := int(math.Floor(v))
					want := base
					if (v-float64(base)-0.5)/0.2+0.5 > thr {
						want++
					}
					if got := DitherStep(x, y, v, &o); got != want {
						t.Fatalf("step %g: %d != %d", v, got, want)
					}
				}
			}
		}
		if kind == Bayer4 && len(thresholds) != 16 || kind == Bayer8 && len(thresholds) != 64 {
			t.Fatal("wrong Bayer ranks")
		}
	}
	// Pin the reference matrix orientation and strict threshold comparison.
	if DitherThreshold(1, 0, Bayer4) != 8.5/16 || DitherThreshold(4, 0, Bayer8) != 2.5/64 {
		t.Fatal("matrix orientation")
	}
	if DitherPick(0, 0, 0.5, 1, 2, &DitherOptions{At: 0.5}) != 2 || DitherStep(0, 0, -0.5, &DitherOptions{}) != 0 {
		t.Fatal("hard edge rounding")
	}
	if DitherPick(0, 0, 0, 1, 2, nil) != 1 || DitherStep(0, 0, 2, nil) != 2 {
		t.Fatal("defaults")
	}
}

func gradient(w, h int) []byte {
	p := make([]byte, w*h*4)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := (y*w + x) * 4
			p[i], p[i+1], p[i+2], p[i+3] = byte(x*255/(w-1)), byte(y*255/(h-1)), byte((x+y)*255/(w+h-2)), 255
		}
	}
	return p
}

func TestSnapGolden(t *testing.T) {
	// The expected digest was recorded after all 57,600 output pixels passed
	// the scalar oracle below and the PNG was visually inspected. To inspect
	// again, set PALETTE_GOLDEN_PNG to an output path when running this test.
	const w, h = 320, 180
	lut := mustLUT(t, goldenColors, nil)
	pixels := gradient(w, h)
	input := append([]byte(nil), pixels...)
	Snap(pixels, w, h, lut, 13, -7, 1)
	// Inspect every output against a separate brute-force cell oracle and an
	// independently written 4x4 Bayer matrix and integer threshold rule. The digest alone is not proof.
	cells := make(map[int][4]byte)
	counts := make(map[uint32]int)
	b4 := [16]int{0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5}
	thresholds := golden4Thresholds(1)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := (y*w + x) * 4
			r, g, b := min(63, int(input[i])*64/255), min(63, int(input[i+1])*64/255), min(63, int(input[i+2])*64/255)
			k := r + 64*(g+64*b)
			e, ok := cells[k]
			if !ok {
				e = oracleCell(goldenColors, DefaultOptions(), r, g, b)
				cells[k] = e
			}
			wx, wy := (x+13)&3, (y-7)&3
			idx := e[0]
			if int(e[2]) > thresholds[b4[wy*4+wx]] {
				idx = e[1]
			}
			want := goldenColors[idx]
			// Exact colours must survive even when the centre is quantized.
			rgb := uint32(input[i])<<16 | uint32(input[i+1])<<8 | uint32(input[i+2])
			for _, c := range goldenColors {
				if rgb == c {
					want = c
					break
				}
			}
			got := uint32(pixels[i])<<16 | uint32(pixels[i+1])<<8 | uint32(pixels[i+2])
			if got != want || pixels[i+3] != 255 {
				t.Fatalf("golden oracle pixel %d,%d: %06x != %06x", x, y, got, want)
			}
			counts[got]++
		}
	}
	if len(counts) != 16 || pixels[0] != 0 || pixels[len(pixels)-4] != 255 {
		t.Fatal("gradient endpoints/palette occupancy")
	}
	if path := os.Getenv("PALETTE_GOLDEN_PNG"); path != "" {
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		err = png.Encode(f, &image.RGBA{Pix: pixels, Stride: w * 4, Rect: image.Rect(0, 0, w, h)})
		closeErr := f.Close()
		if err != nil {
			t.Fatal(err)
		}
		if closeErr != nil {
			t.Fatal(closeErr)
		}
	}
	want, err := os.ReadFile("testdata/gradient.sha256")
	if err != nil {
		t.Fatal(err)
	}
	got := fmt.Sprintf("%x", sha256.Sum256(pixels))
	keys := make([]uint32, 0, len(counts))
	for c := range counts {
		keys = append(keys, c)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	occupancy := make([]int, len(keys))
	for i, c := range keys {
		occupancy[i] = counts[c]
	}
	t.Logf("golden SHA-256 %s; 57600 pixels checked; 16 palette counts %v", got, occupancy)
	if got != strings.TrimSpace(string(want)) {
		t.Fatalf("golden SHA-256: got %s, want %s", got, strings.TrimSpace(string(want)))
	}
}

func TestSnapBufferValidation(t *testing.T) {
	lut := mustLUT(t, []uint32{0}, nil)
	for _, run := range []func(){
		func() { Snap(nil, 1, 1, lut, 0, 0, 0) }, func() { Snap(nil, -1, 1, lut, 0, 0, 0) },
		func() { Snap(nil, 1, 1, nil, 0, 0, 0) }, func() { Snap(nil, 0, 0, &LUT{}, 0, 0, 0) },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Error("expected panic")
				}
			}()
			run()
		}()
	}
	Snap(nil, 0, 0, lut, 0, 0, 1)
	Snap(nil, 0, int(^uint(0)>>1), lut, 0, 0, 1)
	tail := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	Snap(tail, 1, 1, lut, 0, 0, 0)
	if !bytes.Equal(tail, []byte{0, 0, 0, 4, 5, 6, 7, 8}) {
		t.Fatal("alpha/tail overwritten")
	}
}

func BenchmarkSnap320x180(b *testing.B) {
	lut := mustLUT(b, goldenColors, nil)
	input := gradient(320, 180)
	pixels := make([]byte, len(input))
	b.ReportAllocs()
	b.SetBytes(int64(len(pixels)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		// Include restoring the gradient, so later iterations do real dither
		// work rather than measuring already-snapped palette colours.
		copy(pixels, input)
		Snap(pixels, 320, 180, lut, 13, -7, 1)
	}
}

// golden4Thresholds is an independent copy of the integer rule, written from
// the contract text rather than from SnapThresholds.
func golden4Thresholds(w float64) [16]int {
	var t [16]int
	for k := range t {
		t[k] = 255
		if w > 0 {
			v := int(math.Floor(255 - 510*w*(0.5-(float64(k)+0.5)/16)))
			t[k] = min(255, max(-1, v))
		}
	}
	return t
}

func TestSnapThresholdsMatchFloatRule(t *testing.T) {
	ties := 0
	for _, w := range []float64{0, 0.03, 0.25, 0.5, 1, 1.5, 4, -1, math.NaN()} {
		tbl := SnapThresholds(w)
		for k := 0; k < 16; k++ {
			if tbl[k] < -1 || tbl[k] > 255 {
				t.Fatalf("w=%g k=%d: T=%d out of range", w, k, tbl[k])
			}
			thr := (float64(k) + 0.5) / 16
			x := 255 - 510*w*(0.5-thr)
			for b := 0; b <= 255; b++ {
				p := 0.0
				if w > 0 {
					p = math.Max(0, 0.5-(0.5-float64(b)/510)/w)
				}
				want, got := p > thr, b > int(tbl[k])
				if want == got {
					continue
				}
				// A disagreement is allowed only at an exact float tie:
				// b/510 sits on the boundary, so rounding picks the side.
				if w > 0 && math.Abs(x-float64(b)) < 1e-9 {
					ties++
					continue
				}
				t.Fatalf("w=%g k=%d b=%d: float rule %v, integer rule %v", w, k, b, want, got)
			}
		}
	}
	t.Logf("float-tie disagreements: %d", ties)
}
