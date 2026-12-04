// Dither logic ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package palette

import "math"

// DitherKind selects a deterministic, position-anchored threshold.
type DitherKind uint8

const (
	Bayer4 DitherKind = iota // 4x4 ordered (the bake-time default).
	Bayer8                   // 8x8 ordered (bake-time only; Snap uses the 4x4 matrix).
	IGN                      // Jimenez interleaved gradient noise.
)

var bayer4 = [16]uint8{0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5}
var bayer8 = func() (out [64]float64) {
	m2 := [4]uint8{0, 2, 3, 1}
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			out[y*8+x] = (float64(4*bayer4[(y&3)*4+(x&3)]+m2[(y>>2)*2+(x>>2)]) + 0.5) / 64
		}
	}
	return
}()

// DitherThreshold returns the pixelcore threshold at (x,y), including negative
// coordinates. An unrecognized kind uses Bayer4.
func DitherThreshold(x, y int, kind DitherKind) float64 {
	switch kind {
	case IGN:
		v := 52.9829189 * math.Mod(0.06711056*float64(x)+0.00583715*float64(y), 1)
		return (math.Floor((v-math.Floor(v))*255) + 0.5) / 256
	case Bayer8:
		return bayer8[(y&7)*8+(x&7)]
	default:
		return (float64(bayer4[(y&3)*4+(x&3)]) + 0.5) / 16
	}
}

// DitherOptions controls bake-time transitions. Nil uses At=0.5, Width=0.2
// for DitherPick or Width=0.3 for DitherStep, and Kind=Bayer4. Non-nil fields
// are literal: Width<=0 is a hard edge; DitherStep ignores At.
type DitherOptions struct {
	At    float64 // Centre of DitherPick's transition, in t units.
	Width float64 // Full transition width, in t units or ramp steps.
	Kind  DitherKind
}

// DitherPick chooses a or b across a transition band centred on At.
// Below the band it returns a, above it b; inside, it returns b when
// (t-At)/Width+0.5 is strictly greater than the threshold at (x,y).
func DitherPick(x, y int, t float64, a, b uint32, opts *DitherOptions) uint32 {
	o := DitherOptions{At: 0.5, Width: 0.2}
	if opts != nil {
		o = *opts
	}
	if o.Width <= 0 {
		if t < o.At {
			return a
		}
		return b
	}
	u := (t-o.At)/o.Width + 0.5
	if u <= 0 {
		return a
	}
	if u >= 1 || u > DitherThreshold(x, y, o.Kind) {
		return b
	}
	return a
}

// DitherStep rounds a value in ramp steps, dithering only within Width of
// each midpoint. It does not clamp to a ramp length; clamp at the call site.
func DitherStep(x, y int, v float64, opts *DitherOptions) int {
	o := DitherOptions{Width: 0.3}
	if opts != nil {
		o = *opts
	}
	i := math.Floor(v)
	f := v - i
	if o.Width <= 0 {
		if f < 0.5 {
			return int(i)
		}
		return int(i) + 1
	}
	u := (f-0.5)/o.Width + 0.5
	if u <= 0 {
		return int(i)
	}
	if u >= 1 || u > DitherThreshold(x, y, o.Kind) {
		return int(i) + 1
	}
	return int(i)
}
