//gosx:deterministic

// Portions Copyright 2009 The Go Authors. All rights reserved.
// Use of this source code is governed by a BSD-style license, see LICENSE-GO.
//
// The original C code and the constants below are from FreeBSD's
// /usr/src/lib/msun/src/s_log1p.c and came with this notice:
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunPro, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================
//
// This file is the portable Go algorithm of package math with an explicit
// float64 conversion on every product that feeds an addition or subtraction.

package det

// log1p returns the natural logarithm of 1 plus x for -0.5 <= x < 1, the range
// that [Log2] needs. It stays accurate near zero, where Log(1+x) has already
// lost the low digits of x. The branches of package math for other arguments
// are left out.
func log1p(x float64) float64 {
	const (
		Sqrt2M1     = 4.142135623730950488017e-01  // Sqrt(2)-1 = 0x3fda827999fcef34
		Sqrt2HalfM1 = -2.928932188134524755992e-01 // Sqrt(2)/2-1 = 0xbfd2bec333018866
		Small       = 1.0 / (1 << 29)              // 2**-29 = 0x3e20000000000000
		Tiny        = 1.0 / (1 << 54)              // 2**-54
		Ln2Hi       = 6.93147180369123816490e-01   // 3fe62e42fee00000
		Ln2Lo       = 1.90821492927058770002e-10   // 3dea39ef35793c76
		Lp1         = 6.666666666666735130e-01     // 3FE5555555555593
		Lp2         = 3.999999999940941908e-01     // 3FD999999997FA04
		Lp3         = 2.857142874366239149e-01     // 3FD2492494229359
		Lp4         = 2.222219843214978396e-01     // 3FCC71C51D8E78AF
		Lp5         = 1.818357216161805012e-01     // 3FC7466496CB03DE
		Lp6         = 1.531383769920937332e-01     // 3FC39A09D078C69F
		Lp7         = 1.479819860511658591e-01     // 3FC2F112DF3E5244
	)

	absx := Abs(x)
	if absx < Small { // |x| < 2**-29
		if absx < Tiny { // |x| < 2**-54
			return x
		}
		return x - float64(float64(x*x)*0.5)
	}

	// Write 1+x as 2**k * (1+f) with Sqrt(2)/2 < 1+f < Sqrt(2).
	f := x
	k := 0
	iu := uint64(1) // the mantissa bits of 1+f; 0 means that f is tiny
	var c float64   // what rounding 1+x lost
	if x <= Sqrt2HalfM1 || x >= Sqrt2M1 {
		u := 1.0 + x
		iu = Float64bits(u)
		k = int(iu>>52) - 1023
		if k > 0 {
			c = 1.0 - (u - x)
		} else {
			c = x - (u - 1.0)
		}
		c /= u
		iu &= 0x000fffffffffffff
		if iu < 0x0006a09e667f3bcd { // mantissa of Sqrt(2)
			u = Float64frombits(iu | 0x3ff0000000000000) // normalize u
		} else {
			k++
			u = Float64frombits(iu | 0x3fe0000000000000) // normalize u/2
			iu = (0x0010000000000000 - iu) >> 2
		}
		f = u - 1.0
	}

	kf := float64(k)
	hfsq := float64(float64(0.5*f) * f)
	if iu == 0 { // |f| < 2**-20
		if f == 0 {
			return float64(kf*Ln2Hi) + (c + float64(kf*Ln2Lo))
		}
		R := float64(hfsq * (1.0 - float64(0.66666666666666666*f))) // avoid division
		return float64(kf*Ln2Hi) - ((R - (float64(kf*Ln2Lo) + c)) - f)
	}
	s := f / (2.0 + f)
	z := float64(s * s)
	R := float64(z*Lp7) + Lp6
	R = float64(z*R) + Lp5
	R = float64(z*R) + Lp4
	R = float64(z*R) + Lp3
	R = float64(z*R) + Lp2
	R = float64(z*R) + Lp1
	R = float64(z * R)
	if k == 0 {
		return f - (hfsq - float64(s*(hfsq+R)))
	}
	return float64(kf*Ln2Hi) - ((hfsq - (float64(s*(hfsq+R)) + (float64(kf*Ln2Lo) + c))) - f)
}
