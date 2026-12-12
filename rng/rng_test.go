// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package rng

import (
	"math"
	"testing"
)

func TestSplitMixAndOrderedHashes(t *testing.T) {
	for _, tt := range []struct {
		seed uint64
		want [3]uint64
	}{
		{0, [3]uint64{0xe220a8397b1dcdaf, 0x6e789e6aa1b965f4, 0x06c45d188009454f}},
		{42, [3]uint64{0xbdd732262feb6e95, 0x28efe333b266f103, 0x47526757130f9f52}},
		{^uint64(0), [3]uint64{0xe4d971771b652c20, 0xe99ff867dbf682c9, 0x382ff84cb27281e9}},
	} {
		r := New(tt.seed)
		for i, want := range tt.want {
			if got := r.Uint64(); got != want {
				t.Fatalf("seed %d draw %d: %x != %x", tt.seed, i, got, want)
			}
		}
	}
	for _, tt := range []struct{ seed, a, b, c, want uint64 }{
		{0, 0, 0, 0, 0xd88f039b2e7aff5f}, {42, 1, 2, 3, 0xa67479a471125262},
		{42, 2, 1, 3, 0xf10aadaffcc20a8b}, {^uint64(0), ^uint64(0), 7, 9, 0xbc3130130507063d},
	} {
		if got := Hash3(tt.seed, tt.a, tt.b, tt.c); got != tt.want {
			t.Fatalf("hash %+v = %x", tt, got)
		}
	}
	for x := uint64(0); x < 32; x++ {
		for y := x + 1; y < 32; y++ {
			if Hash2(7, x, y) == Hash2(7, y, x) {
				t.Fatalf("symmetric hash at %d,%d", x, y)
			}
		}
	}
	if Hash1(3, 9) != Hash3(3, 9, 0, 0) {
		t.Fatal("one-key hash")
	}
}

func TestForkDrawsAndBounds(t *testing.T) {
	p, control := New(42), New(42)
	a, b, other := p.Fork(7), p.Fork(7), p.Fork(8)
	if a.Uint64() != b.Uint64() || a.Uint64() == other.Uint64() {
		t.Fatal("fork streams")
	}
	if p.Uint64() != control.Uint64() {
		t.Fatal("fork advanced parent")
	}
	for range 1000 {
		if f := p.Float64(); f < 0 || f >= 1 {
			t.Fatal(f)
		}
		if f := p.Range(-4, 9); f < -4 || f >= 9 {
			t.Fatal(f)
		}
		if i := p.Int(-7, 2); i < -7 || i > 2 {
			t.Fatal(i)
		}
		p.Int(math.MinInt64, math.MaxInt64)
		p.Int(math.MinInt64, 0) // exercises rejection for a range larger than 2^63
	}
	if p.Int(5, 5) != 5 || Unit(^uint64(0)) >= 1 {
		t.Fatal("endpoints")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("inverted range accepted")
		}
	}()
	p.Int(1, -1)
}

// Values were calculated from pixelcore's interpolation, octave and 3x3
// cellular formulas, substituting the required ordered SplitMix64 hashes.
func TestPixelcoreNoiseFormulas(t *testing.T) {
	for _, tt := range []struct {
		x, y                   float64
		seed                   uint64
		value, fbm, f1, f2, id float64
	}{
		{0, 0, 0, .8459322217808952, .5988052158112601, .8782885697851891, 1.001349657037547, .47373421278910344},
		{.25, .75, 42, .30568239655680324, .5285550783895576, .6171975980305748, 1.0606575968360914, .34107180127537784},
		{-2.5, 3.125, 7, .4507344531888162, .5225708237789722, .40174362829343363, .9735033528327254, .5232747925073858},
	} {
		cell := Worley(tt.x, tt.y, tt.seed)
		got := []float64{ValueNoise(tt.x, tt.y, tt.seed), FBM(tt.x, tt.y, 4, tt.seed, 2, .5), cell.F1, cell.F2, cell.ID}
		want := []float64{tt.value, tt.fbm, tt.f1, tt.f2, tt.id}
		for i := range got {
			if math.Abs(got[i]-want[i]) > 1e-14 {
				t.Fatalf("sample %+v field %d: %.17g != %.17g", tt, i, got[i], want[i])
			}
		}
	}
	if FBM(1, 2, 0, 0, 2, .5) != 0 || Noise1(.7, 1) != ValueNoise(.7, .5, 1) {
		t.Fatal("empty octaves/1D")
	}
}

func TestPixelcorePeriodicFormulas(t *testing.T) {
	for _, tt := range []struct{ t, period, n, phase, want float64 }{
		{1, 4, 1, 0, .25}, {-1, 4, 1, 0, .75}, {1, 4, 2.6, .1, .85},
		{1, 4, -.5, 0, 0}, {3, 0, 7, 1.25, .25}, {7, 4, 0, .3, .3},
	} {
		if got := Cycle(tt.t, tt.period, tt.n, tt.phase); math.Abs(got-tt.want) > 1e-15 {
			t.Fatalf("cycle %+v: %g", tt, got)
		}
		if tt.period > 0 && math.Abs(Cycle(tt.t+tt.period, tt.period, tt.n, tt.phase)-tt.want) > 1e-15 {
			t.Fatal("loop seam")
		}
	}
	if math.Abs(Wave(1, 4, 1, 0)-1) > 1e-15 || Pulse(1, 4, 1, 0, .25) != 0 || Pulse(0, 4, 1, 0, .25) != 1 {
		t.Fatal("wave/pulse")
	}
	for _, tt := range []struct{ p, period, want float64 }{{1.6, 6, 1.5}, {9, 6, 6}, {-2, 6, -2}, {2, 0, 2}} {
		if got := SnapPeriod(tt.p, tt.period); got != tt.want {
			t.Fatal(tt, got)
		}
	}
}

func TestRandSkipMatchesDraws(t *testing.T) {
	a := New(99)
	a.Skip(1000)
	b := New(99)
	for i := 0; i < 1000; i++ {
		b.Uint64()
	}
	if a.Uint64() != b.Uint64() {
		t.Fatal("Skip(1000) stream diverged from 1000 draws")
	}
}
