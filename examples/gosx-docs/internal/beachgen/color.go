package beachgen

import (
	"math"

	"m31labs.dev/gosx/det"
)

func srgbLinear(value float64) float64 {
	if value <= .04045 {
		return value / 12.92
	}
	x := (value + .055) / 1.055
	// Preserve the amd64 math.Pow result used by the baked materials. Its
	// Exp uses the fused SLEEF kernel, while arm64 uses a different kernel.
	f, e := math.Frexp(x)
	_, fraction := math.Modf(2.4)
	return math.Ldexp(bakedColorExp(fraction*det.Log(x))*float64(f*f), 2*e)
}

// bakedColorExp adapts the SLEEF kernel in Go's math/exp_amd64.s (Copyright
// 2010 The Go Authors, BSD-3-Clause), for the small negative arguments from
// srgbLinear. Explicit FMA fixes its rounding on all architectures; all other
// products have separate rounding.
func bakedColorExp(x float64) float64 {
	const log2e = 1.4426950408889634073599246810018920
	const ln2u = 0.69314718055966295651160180568695068359375
	const ln2l = 0.28235290563031577122588448175013436025525412068e-12
	n := math.RoundToEven(x * log2e)
	r := math.FMA(-n, ln2u, x)
	r = math.FMA(-n, ln2l, r) * .0625
	p := math.FMA(r, 2.4801587301587301587e-5, 1.9841269841269841270e-4)
	p = math.FMA(r, p, 1.3888888888888888889e-3)
	p = math.FMA(r, p, 8.3333333333333333333e-3)
	p = math.FMA(r, p, 4.1666666666666666667e-2)
	p = math.FMA(r, p, 1.6666666666666666667e-1)
	p = math.FMA(r, p, .5)
	p = math.FMA(r, p, 1)
	r *= p
	r = float64(r * (2 + r))
	r = float64(r * (2 + r))
	r = float64(r * (2 + r))
	r = math.FMA(r, 2+r, 1)
	return math.Ldexp(r, int(n))
}
