// Snap adapters for the oracle. The integer rule is design Appendix A; the
// Bayer matrix is pixelcore shaders/common.glsl.js:42-43.

package ref

import (
	"errors"
	"image/color"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/palette"
)

// Snapper applies the palette's integer snap rule to one colour. k is the
// Bayer index (y&3)*4 + (x&3) with the class anchor already added.
// *palette.GPUSnap implements it.
type Snapper interface {
	Pixel(r, g, b uint8, k int) (uint8, uint8, uint8)
}

// bayer4 is the 4x4 Bayer matrix of the grade shader, indexed by (y&3)*4+(x&3).
var bayer4 = [16]uint8{0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5}

// ErrPalette reports a palette the oracle cannot read.
var ErrPalette = errors.New("lit2d/ref: invalid palette")

// rawSnap applies the rule to raw LUT bytes from lit2d.Palette. It has no
// exact-colour overrides; use SetSnap with a palette.GPUSnap for those.
type rawSnap struct {
	n      int
	cells  [256]int
	lut    []byte // N^3 cells of 4 bytes, index r + N*(g + N*b)
	colors []color.RGBA
	thr    [16]int16
}

func newRawSnap(p lit2d.Palette, dither float64) (*rawSnap, error) {
	if len(p.Colors) < 1 || len(p.Colors) > 256 || len(p.LUT) == 0 || len(p.LUT)%4 != 0 {
		return nil, ErrPalette
	}
	n := 0
	for n*n*n*4 < len(p.LUT) {
		n++
	}
	if n < 2 || n > 256 || n*n*n*4 != len(p.LUT) {
		return nil, ErrPalette
	}
	for i := 0; i < len(p.LUT); i += 4 {
		if int(p.LUT[i]) >= len(p.Colors) || int(p.LUT[i+1]) >= len(p.Colors) {
			return nil, ErrPalette
		}
	}
	s := &rawSnap{n: n, lut: append([]byte(nil), p.LUT...), colors: append([]color.RGBA(nil), p.Colors...)}
	for v := range s.cells {
		s.cells[v] = min(n-1, v*n/255)
	}
	s.setDither(dither)
	return s, nil
}

func (s *rawSnap) setDither(w float64) { s.thr = palette.SnapThresholds(w) }

func (s *rawSnap) Pixel(r, g, b uint8, k int) (uint8, uint8, uint8) {
	i := (s.cells[r] + s.n*(s.cells[g]+s.n*s.cells[b])) * 4
	idx := s.lut[i]
	if int16(s.lut[i+2]) > s.thr[bayer4[k&15]] {
		idx = s.lut[i+1]
	}
	c := s.colors[idx]
	return c.R, c.G, c.B
}
