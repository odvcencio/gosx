// Palette snap ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package palette

import "math"

// SnapThresholds returns the 16 integer dither thresholds that Snap compares
// against the LUT partner byte b (round(t*510), t in 0..0.5). It is the table
// the GPU grade uploads, so CPU and GPU output match byte for byte.
//
// Entry k is for Bayer matrix entry k (0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9,
// 15, 7, 13, 5, the pixelcore grade-shader matrix, indexed by
// ((y+originY)&3)*4+((x+originX)&3)). With thr_k = (k+0.5)/16 and dither width
// w, T[k] = floor(255 - 510*w*(0.5-thr_k)), clamped to -1..255. A pixel takes
// the partner colour when b > T[k]. Equivalent to the float rule
// p = max(0, 0.5-(0.5-t)/w), partner when p > thr_k, with t = b/510. For
// w <= 0 or NaN every entry is 255, so the partner is never chosen.
func SnapThresholds(width float64) [16]int16 {
	var out [16]int16
	for k := range out {
		out[k] = 255
		if width > 0 {
			thr := (float64(k) + 0.5) / 16
			v := math.Floor(255 - 510*width*(0.5-thr))
			out[k] = int16(math.Max(-1, math.Min(255, v)))
		}
	}
	return out
}

// Snap replaces RGB in the first w*h tightly packed RGBA pixels in dst;
// alpha is preserved. It allocates nothing. Invalid dimensions, short buffers,
// and nil/zero LUTs panic. Build the LUT once, outside the frame loop.
//
// originX/Y are the world coordinates of dst's top-left pixel. The 4x4 Bayer
// pattern moves with the art: the matrix index is ((y+originY)&3)*4+
// ((x+originX)&3), and the pattern repeats every 4 pixels. Strength is the
// dither transition width: <=0 (or NaN) disables dither; 1 covers the full
// gradient.
//
// The rule is integer-only and shared with the GPU grade (owner decision Q8).
// Each pixel reads its LUT cell (nearest, partner, b, 255) and outputs
// palette[b > T[k] ? partner : nearest], where T is SnapThresholds(strength)
// and k is the Bayer matrix entry. Exact palette RGB values pass through,
// even when several palette colours share one LUT cell.
func Snap(dst []byte, w, h int, lut *LUT, originX, originY int, strength float64) {
	if lut == nil || lut.size < 2 || w < 0 || h < 0 || (h > 0 && w > len(dst)/4/h) {
		panic("palette: invalid Snap buffer or LUT")
	}
	if w == 0 || h == 0 {
		return
	}
	thresholds := SnapThresholds(strength)
	data, colors, channel, n := lut.data, lut.colors, &lut.channel, lut.size
	for y := 0; y < h; y++ {
		row := ((y + originY) & 3) * 4
		pixels := dst[y*w*4 : (y+1)*w*4]
		for x := 0; x < w; x++ {
			i := x * 4
			r, g, b := pixels[i], pixels[i+1], pixels[i+2]
			k := (channel[r] + n*(channel[g]+n*channel[b])) * 4
			idx := data[k]
			if int16(data[k+2]) > thresholds[bayer4[row+((x+originX)&3)]] {
				idx = data[k+1]
			}
			c := colors[idx]
			if lut.collisions != nil {
				if exact := lut.collisions[k]; exact != nil {
					rgb := uint32(r)<<16 | uint32(g)<<8 | uint32(b)
					if original, ok := exact[rgb]; ok {
						c = original
					}
				}
			}
			pixels[i], pixels[i+1], pixels[i+2] = byte(c>>16), byte(c>>8), byte(c)
		}
	}
}
