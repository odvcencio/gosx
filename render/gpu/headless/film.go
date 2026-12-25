package headless

import (
	"math"

	"m31labs.dev/gosx/det"
)

// filmSpectrum mirrors the function of that name in litWGSL.
func filmSpectrum(pathNm float64, shift [3]float64) [3]float64 {
	phase := float64(2 * math.Pi * pathNm * 1e-9)
	square := float64(phase * phase)
	bump := func(height, center, width, shift float64) float64 {
		return float64(height * math.Sqrt(float64(2*math.Pi*width)) *
			det.Cos(float64(center*phase)+shift) * det.Exp(-float64(width*square)) / 1.0685e-7)
	}
	x := bump(5.4856e-13, 1.6810e+06, 4.3278e+09, shift[0]) + bump(9.7470e-14, 2.2399e+06, 4.5282e+09, shift[0])
	x = float64(x * 0.95047)
	y := bump(4.4201e-13, 1.7953e+06, 9.3046e+09, shift[1])
	z := float64(bump(5.2481e-13, 2.2084e+06, 6.6121e+09, shift[2]) * 1.08883)
	return [3]float64{
		float64(x*3.2404542) - float64(y*1.5371385) - float64(z*0.4985314),
		float64(y*1.8760108) - float64(x*0.9692660) + float64(z*0.0415560),
		float64(x*0.0556434) - float64(y*0.2040259) + float64(z*1.0572252),
	}
}

// filmReflectance mirrors the function of that name in litWGSL.
func (m *materialState) filmReflectance(f0 [3]float32, NdotV, thickness float32) [3]float32 {
	outside, ior, facing := float64(mix(1, 1.5, clamp01f(m.clearcoat))), float64(m.film[0]), float64(NdotV)
	bend := outside / ior
	inside := 1 - float64(bend*bend*max(1-float64(facing*facing), 0))
	if !(inside > 0) {
		return [3]float32{1, 1, 1}
	}
	inside = math.Sqrt(inside)
	fifth := func(x float64) float64 { return float64(x * x * x * x * x) }
	r0 := (ior - outside) / (ior + outside)
	r0 = float64(r0 * r0)
	top := r0 + float64((1-r0)*fifth(min(max(1-facing, 0), 1)))
	through := 1 - top
	var both, below, shift, twice [3]float64
	for i, f := range f0 {
		s := math.Sqrt(min(max(float64(f), 0), 0.9999))
		base := (1 + s) / (1 - s)
		r1 := (base - ior) / (base + ior)
		r1 = float64(r1 * r1)
		bottom := r1 + float64((1-r1)*fifth(1-inside))
		if !(ior < outside) {
			shift[i] = math.Pi
		}
		if base < ior {
			shift[i] += math.Pi
		}
		twice[i] = 2 * shift[i]
		both[i] = min(max(float64(top*bottom), 1e-5), 0.9999)
		below[i] = float64(through*through*bottom) / (1 - both[i])
	}
	path := float64(2 * ior * float64(thickness) * inside)
	first, second := filmSpectrum(path, shift), filmSpectrum(2*path, twice)
	var out [3]float32
	for i := range out {
		echo := float64((below[i] - through) * math.Sqrt(both[i]))
		sum := top + below[i] + float64(2*echo*(first[i]+float64(math.Sqrt(both[i])*second[i])))
		out[i] = float32(min(max(sum, 0), 1))
	}
	return out
}
