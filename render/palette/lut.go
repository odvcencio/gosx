// Palette LUT logic ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package palette

import (
	"fmt"
	"math"
	"sort"
)

// Options controls LUT construction. Pass nil to BuildLUT for DefaultOptions.
// Start with DefaultOptions when overriding only some fields; zero distances,
// weights and dead zones are meaningful and are used literally.
type Options struct {
	// Size is the volume's side length, 2..256; zero uses 64. Cells sample
	// sRGB channel centres (i+0.5)/Size, rather than linear-light centres.
	Size int
	// MaxDitherDist limits partner distance in Oklab, with a and b multiplied
	// by ChromaWeight. Default 0.25; zero disables partners.
	MaxDitherDist float64
	// ChromaWeight penalizes hue changes when admitting partners (default 4).
	// Nearest search and segment projection still use unweighted Oklab.
	ChromaWeight float64
	// DeadZone sets t to zero when t < DeadZone (default 0.08, range 0..0.5).
	// Pinning additionally suppresses dither around exact palette colours.
	DeadZone float64
}

// DefaultOptions matches pixelcore's buildPaletteLUT defaults.
func DefaultOptions() Options {
	return Options{Size: 64, MaxDitherDist: 0.25, ChromaWeight: 4, DeadZone: 0.08}
}

// LUT is an immutable palette lookup volume. Its fields are private so concurrent
// Snap calls on different buffers can safely share it. The zero value is invalid.
type LUT struct {
	size    int
	data    []byte
	colors  []uint32
	channel [256]int
	// Exact colours sharing a cell need a byte-exact override: a single pinned
	// cell cannot otherwise preserve both. This does not change the LUT data.
	collisions map[int]map[uint32]uint32
}

// Size returns the LUT side length.
func (l *LUT) Size() int { return l.size }

// Count returns the number of palette entries.
func (l *LUT) Count() int { return len(l.colors) }

// Cell returns (nearest index, partner index, round(t*510)) for volume
// coordinates in [0,Size()). The packed volume uses r + Size*(g + Size*b).
// The fourth byte is always 255. Pinning may override the centre's nearest:
// each palette colour pins its own cell, with the last entry winning a collision.
func (l *LUT) Cell(r, g, b int) (nearest, partner, t uint8) {
	if r < 0 || g < 0 || b < 0 || r >= l.size || g >= l.size || b >= l.size {
		panic("palette: cell outside LUT")
	}
	k := (r + l.size*(g+l.size*b)) * 4
	return l.data[k], l.data[k+1], l.data[k+2]
}

type labColor struct{ l, a, b float64 }

func labOf(c uint32) labColor {
	l, a, b := RGBToOklab(c)
	return labColor{l, a, b}
}

func distance(a, b labColor) float64 {
	x, y, z := a.l-b.l, a.a-b.a, a.b-b.b
	return x*x + y*y + z*z
}

// BuildLUT builds an N³ RGBA8 table from 1..256 0xRRGGBB colours. The nearest
// entry minimizes unweighted Oklab distance to each sRGB cell centre. Search
// visits entries outward from the target's L position, upward then downward,
// matching pixelcore's tie order (stable palette order for equal L).
//
// The partner's segment from nearest to partner must improve squared distance
// by more than 1e-9. Project onto each admissible segment, clamp t to [0,0.5],
// and keep strict improvements in palette order. Partners whose weighted squared
// distance is <=1e-10 or >MaxDitherDist² are excluded. Apply DeadZone, then store
// round(t*510). Finally pin exact palette cells and clear t in neighbouring
// cells whose nearest is that palette entry, as pixelcore does.
func BuildLUT(colors []uint32, opts *Options) (*LUT, error) {
	o := DefaultOptions()
	if opts != nil {
		o = *opts
	}
	if o.Size == 0 {
		o.Size = 64
	}
	finite := func(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
	if len(colors) < 1 || len(colors) > 256 {
		return nil, fmt.Errorf("palette: need 1..256 colours, got %d", len(colors))
	}
	if o.Size < 2 || o.Size > 256 || !finite(o.MaxDitherDist) || o.MaxDitherDist < 0 ||
		!finite(o.ChromaWeight) || o.ChromaWeight < 0 || !finite(o.DeadZone) || o.DeadZone < 0 || o.DeadZone > 0.5 {
		return nil, fmt.Errorf("palette: invalid LUT options: %+v", o)
	}
	n := o.Size
	lut := &LUT{size: n, data: make([]byte, n*n*n*4), colors: append([]uint32(nil), colors...)}
	pl := make([]labColor, len(colors))
	order := make([]int, len(colors))
	for i, c := range colors {
		if c > 0xffffff {
			return nil, fmt.Errorf("palette: colour %d is not 0xRRGGBB", i)
		}
		pl[i], order[i] = labOf(c), i
	}
	sort.SliceStable(order, func(i, j int) bool { return pl[order[i]].l < pl[order[j]].l })
	type segment struct {
		index   int
		e       labColor
		length2 float64
	}
	segments := make([][]segment, len(colors))
	for i, p := range pl {
		for j, q := range pl {
			x, y, z := p.l-q.l, (p.a-q.a)*o.ChromaWeight, (p.b-q.b)*o.ChromaWeight
			d := x*x + y*y + z*z
			if i != j && d > 1e-10 && d <= o.MaxDitherDist*o.MaxDitherDist {
				segments[i] = append(segments[i], segment{j, labColor{q.l - p.l, q.a - p.a, q.b - p.b}, distance(p, q)})
			}
		}
	}
	lin := make([]float64, n)
	for i := range lin {
		lin[i] = SRGBToLinear((float64(i) + 0.5) / float64(n))
	}
	for b := 0; b < n; b++ {
		for g := 0; g < n; g++ {
			for r := 0; r < n; r++ {
				l, a, blue := LinearToOklab(lin[r], lin[g], lin[b])
				q := labColor{l, a, blue}
				up := sort.Search(len(order), func(i int) bool { return pl[order[i]].l >= l })
				dn, i1, d1 := up-1, 0, math.Inf(1)
				for up < len(order) || dn >= 0 {
					if up < len(order) {
						p := pl[order[up]]
						dl := p.l - l
						if dl*dl < d1 {
							if d := distance(p, q); d < d1 {
								d1, i1 = d, order[up]
							}
							up++
						} else {
							up = len(order)
						}
					}
					if dn >= 0 {
						p := pl[order[dn]]
						dl := p.l - l
						if dl*dl < d1 {
							if d := distance(p, q); d < d1 {
								d1, i1 = d, order[dn]
							}
							dn--
						} else {
							dn = -1
						}
					}
				}
				i2, t2, best := i1, 0.0, d1
				p := pl[i1]
				for _, s := range segments[i1] {
					dot := (l-p.l)*s.e.l + (a-p.a)*s.e.a + (blue-p.b)*s.e.b
					if dot <= 0 {
						continue
					}
					t := math.Min(0.5, dot/s.length2)
					v := labColor{p.l + s.e.l*t, p.a + s.e.a*t, p.b + s.e.b*t}
					if d := distance(v, q); d < best-1e-9 {
						best, i2, t2 = d, s.index, t
					}
				}
				if t2 < o.DeadZone {
					t2 = 0
				}
				k := (r + n*(g+n*b)) * 4
				lut.data[k], lut.data[k+1], lut.data[k+2], lut.data[k+3] = byte(i1), byte(i2), byte(math.Floor(t2*510+0.5)), 255
			}
		}
	}
	for i := range lut.channel {
		lut.channel[i] = min(n-1, i*n/255)
	}
	pinned := make(map[int]uint32, len(colors))
	for i, c := range colors {
		r, g, b := lut.channel[c>>16], lut.channel[c>>8&255], lut.channel[c&255]
		for z := max(0, b-1); z <= min(n-1, b+1); z++ {
			for y := max(0, g-1); y <= min(n-1, g+1); y++ {
				for x := max(0, r-1); x <= min(n-1, r+1); x++ {
					k := (x + n*(y+n*z)) * 4
					if lut.data[k] == byte(i) {
						lut.data[k+2] = 0
					}
				}
			}
		}
		k := (r + n*(g+n*b)) * 4
		lut.data[k], lut.data[k+1], lut.data[k+2] = byte(i), byte(i), 0
		if prev, ok := pinned[k]; ok && prev != c {
			if lut.collisions == nil {
				lut.collisions = make(map[int]map[uint32]uint32)
			}
			if lut.collisions[k] == nil {
				lut.collisions[k] = map[uint32]uint32{prev: prev}
			}
			lut.collisions[k][c] = c
		}
		pinned[k] = c
	}
	return lut, nil
}
