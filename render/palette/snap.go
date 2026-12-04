// Palette snap ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package palette

import "math"

// Snap replaces RGB in the first w*h tightly packed RGBA pixels in dst;
// alpha is preserved. It allocates nothing. Invalid dimensions, short buffers,
// and nil/zero LUTs panic. Build the LUT once, outside the frame loop.
//
// originX/Y are the world coordinates of dst's top-left pixel. The 8x8 Bayer
// pattern moves with the art: Snap uses (x+originX,y+originY). Strength is the
// transition width: <=0 (or NaN) disables dither; 1 covers the full gradient.
// A partner is picked when threshold < max(0,0.5-(0.5-t)/strength), with t
// decoded from the LUT byte as tByte/510. Exact palette RGB values pass through,
// even when several palette colours share one LUT cell.
func Snap(dst []byte, w, h int, lut *LUT, originX, originY int, strength float64) {
	if lut == nil || lut.size < 2 || w < 0 || h < 0 || (h > 0 && w > len(dst)/4/h) {
		panic("palette: invalid Snap buffer or LUT")
	}
	if w == 0 || h == 0 {
		return
	}
	// Only 256 possible coverage values; resolve strength once per call.
	// Each cutoff is p, the coverage compared with the Bayer threshold.
	var cutoffs [256]float64
	if strength > 0 {
		for i := range cutoffs {
			cutoffs[i] = math.Max(0, 0.5-(0.5-float64(i)/510)/strength)
		}
	}
	data, colors, channel, n := lut.data, lut.colors, &lut.channel, lut.size
	for y := 0; y < h; y++ {
		row := ((y + originY) & 7) * 8
		pixels := dst[y*w*4 : (y+1)*w*4]
		for x := 0; x < w; x++ {
			i := x * 4
			r, g, b := pixels[i], pixels[i+1], pixels[i+2]
			k := (channel[r] + n*(channel[g]+n*channel[b])) * 4
			idx := data[k]
			if cutoffs[data[k+2]] > bayer8[row+((x+originX)&7)] {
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
