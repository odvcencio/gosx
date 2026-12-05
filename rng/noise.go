// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package rng

import "m31labs.dev/gosx/det"

func smooth(t float64) float64                { return float64(float64(t*t) * (3 - 2*t)) }
func lattice(seed uint64, x, y int64) float64 { return Unit(Hash2(seed, uint64(x), uint64(y))) }

// ValueNoise returns smooth bilinear lattice noise in [0, 1). Coordinates must
// be finite with floors representable as int64, leaving room for neighbours.
func ValueNoise(x, y float64, seed uint64) float64 {
	xi, yi := det.Floor(x), det.Floor(y)
	u, v := smooth(x-xi), smooth(y-yi)
	ix, iy := int64(xi), int64(yi)
	a, b := lattice(seed, ix, iy), lattice(seed, ix+1, iy)
	c, d := lattice(seed, ix, iy+1), lattice(seed, ix+1, iy+1)
	return a + float64((b-a)*u) + float64((c-a)*v) + float64((a-b-c+d)*u*v)
}

// Noise1 returns a smooth one-dimensional signal in [0, 1).
func Noise1(t float64, seed uint64) float64 { return ValueNoise(t, .5, seed) }

// FBM combines octaves of value noise, normalized by amplitude. Pixelcore's
// usual lacunarity and gain are 2 and .5. No octaves returns zero.
func FBM(x, y float64, octaves int, seed uint64, lacunarity, gain float64) float64 {
	amp, freq, sum, norm := .5, 1.0, 0.0, 0.0
	for i := 0; i < octaves; i++ {
		sum += float64(amp * ValueNoise(float64(x*freq), float64(y*freq), seed+uint64(i)*131))
		norm += amp
		amp = float64(amp * gain)
		freq = float64(freq * lacunarity)
	}
	if norm == 0 {
		return 0
	}
	return sum / norm
}

// Cell contains the nearest and second-nearest feature distances and the
// nearest cell's stable identifier in [0, 1).
type Cell struct{ F1, F2, ID float64 }

// Worley returns cellular noise in cell units. As in pixelcore it searches a
// 3x3 neighbourhood (an approximation to the global nearest two features).
func Worley(x, y float64, seed uint64) Cell {
	xi, yi := int64(det.Floor(x)), int64(det.Floor(y))
	out := Cell{F1: det.Inf(1), F2: det.Inf(1)}
	for j := int64(-1); j <= 1; j++ {
		for i := int64(-1); i <= 1; i++ {
			cx, cy := xi+i, yi+j
			px, py := float64(cx)+lattice(seed, cx, cy), float64(cy)+lattice(seed+7919, cx, cy)
			dx, dy := px-x, py-y
			d := det.Sqrt(float64(dx*dx) + float64(dy*dy))
			if d < out.F1 {
				out.F2, out.F1, out.ID = out.F1, d, lattice(seed+104729, cx, cy)
			} else if d < out.F2 {
				out.F2 = d
			}
		}
	}
	return out
}
