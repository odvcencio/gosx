package det

import (
	"math"
	"testing"
)

// mathLog2NearOne is math.Log2 for 0.5 <= x < 2 as Go 1.28 and later compute it.
func mathLog2NearOne(x float64) float64 { return math.Log1p(x-1) * (1 / math.Ln2) }

// mathLog2Cancels reports whether this toolchain's math.Log2 loses digits near
// 1, as it does before Go 1.28.
var mathLog2Cancels = math.Log2(1+0x1p-30) != mathLog2NearOne(1+0x1p-30)

// stdLog2 is math.Log2 without the digits that it loses near 1 before Go 1.28.
func stdLog2(x float64) float64 {
	if mathLog2Cancels && x > 0.5 && x < 2 {
		return mathLog2NearOne(x)
	}
	return math.Log2(x)
}

// TestLog2NearOne checks arguments whose logarithm is close to zero. There the
// error must stay small against the result, not only against 1. The error of
// log1p, below 1 ulp, grows by 1/Ln2 before the last rounding, so the limit is
// 2 ulp.
func TestLog2NearOne(t *testing.T) {
	check := func(x float64) {
		t.Helper()
		if d := ulpDiff(Log2(x), refLog2(x)); d > 2 {
			t.Errorf("Log2(%v) = %v, want %v (%.1f ulp off)", x, Log2(x), refLog2(x), d)
		}
	}
	for k := 1; k <= 52; k++ {
		check(1 + math.Ldexp(1, -k))
		check(1 - math.Ldexp(1, -k-1))
	}
	check(math.Nextafter(0.5, 1))
	check(math.Nextafter(1, 0))
	check(math.Nextafter(2, 0))
	check(1.4024807106494037) // 2 ulp off, also in Go 1.28 on amd64
	r := rng(0xA0761D6478BD642F)
	for i := 0; i < 1000; i++ {
		check(1 + float64(r.in(-0.5, 1)*math.Ldexp(1, -i%50)))
	}
	if got := Log2(1); got != 0 || math.Signbit(got) {
		t.Errorf("Log2(1) = %v, want 0", got)
	}
}

// TestLog1pMatchesMath demands the same bits as math.Log1p, which has no
// assembly on the platforms GoSX targets.
func TestLog1pMatchesMath(t *testing.T) {
	skipIfFused(t)
	check := func(x float64) {
		t.Helper()
		if got, want := log1p(x), math.Log1p(x); math.Float64bits(got) != math.Float64bits(want) {
			t.Errorf("log1p(%v) = %v, math gives %v", x, got, want)
		}
	}
	for _, x := range []float64{0, -0.5, math.Nextafter(1, 0), math.Sqrt2 - 1, math.Sqrt2/2 - 1, 0x1p-29, -0x1p-29, 0x1p-54, -0x1p-54, 5e-324} {
		check(x)
		if x > -0.5 {
			check(math.Nextafter(x, -1))
		}
		check(math.Nextafter(x, 0))
	}
	r := rng(0xE7037ED1A0B428DB)
	for i := 0; i < 200000; i++ {
		check(float64(r.in(-0.5, 1) * math.Ldexp(1, -i%60)))
	}
}
