// Colour conversions ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

// Package palette snaps sRGB framebuffers to a caller-supplied palette, with
// ordered dither anchored to world pixels. Build a LUT once and reuse it.
package palette

import "math"

// SRGBToLinear decodes an sRGB channel in [0,1] to linear light.
func SRGBToLinear(c float64) float64 {
	if c <= 0.04045 {
		return c / 12.92
	}
	return math.Pow((c+0.055)/1.055, 2.4)
}

// LinearToSRGB encodes a linear-light channel as sRGB, without gamut clipping.
func LinearToSRGB(c float64) float64 {
	if c <= 0.0031308 {
		return c * 12.92
	}
	return 1.055*math.Pow(c, 1/2.4) - 0.055
}

// LinearToOklab converts linear RGB to Oklab (L, a, b).
func LinearToOklab(r, g, b float64) (float64, float64, float64) {
	l := math.Cbrt(0.4122214708*r + 0.5363325363*g + 0.0514459929*b)
	m := math.Cbrt(0.2119034982*r + 0.6806995451*g + 0.1073969566*b)
	s := math.Cbrt(0.0883024619*r + 0.2817188376*g + 0.6299787005*b)
	return 0.2104542553*l + 0.7936177850*m - 0.0040720468*s,
		1.9779984951*l - 2.4285922050*m + 0.4505937099*s,
		0.0259040371*l + 0.7827717662*m - 0.8086757660*s
}

// OklabToLinear converts Oklab to linear RGB, without gamut clipping.
func OklabToLinear(l, a, b float64) (float64, float64, float64) {
	x := l + 0.3963377774*a + 0.2158037573*b
	y := l - 0.1055613458*a - 0.0638541728*b
	z := l - 0.0894841775*a - 1.2914855480*b
	x, y, z = x*x*x, y*y*y, z*z*z
	return 4.0767416621*x - 3.3077115913*y + 0.2309699292*z,
		-1.2684380046*x + 2.6097574011*y - 0.3413193965*z,
		-0.0041960863*x - 0.7034186147*y + 1.7076147010*z
}

// RGBToOklab converts 0xRRGGBB to Oklab.
func RGBToOklab(rgb uint32) (float64, float64, float64) {
	return LinearToOklab(SRGBToLinear(float64(rgb>>16&255)/255),
		SRGBToLinear(float64(rgb>>8&255)/255), SRGBToLinear(float64(rgb&255)/255))
}

// OklabToRGB converts Oklab to 0xRRGGBB, gamut-clipped per channel.
func OklabToRGB(l, a, b float64) uint32 {
	r, g, blue := OklabToLinear(l, a, b)
	enc := func(c float64) uint32 {
		return uint32(math.Max(0, math.Min(255, math.Floor(LinearToSRGB(c)*255+0.5))))
	}
	return enc(r)<<16 | enc(g)<<8 | enc(blue)
}
