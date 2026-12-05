// Palette bridge for the lit2d GPU grade pass. The atlas layout and the integer
// snap rule are new to GoSX (lit2d design, Appendix A); the LUT and Bayer data
// they carry come from the pixelcore port in lut.go and snap.go.

package palette

import (
	"sort"
)

// SnapOverride is an exact-colour exception to the per-cell snap rule. Two
// palette colours that fall in one LUT cell cannot both be pinned by the cell's
// bytes, so Snap returns each of them unchanged. A GPU pass that wants byte
// equality for those colours looks the input up in this list first.
type SnapOverride struct {
	RGB   uint32 // input colour, 0xRRGGBB
	Color uint32 // output colour, 0xRRGGBB
}

// GPUSnap is the data a GPU grade pass needs to reproduce Snap exactly, and a
// scalar reference of the rule that reads only that data. Build it with
// (*LUT).GPUSnap. It is immutable after construction, so concurrent calls to
// Pixel are safe.
//
// The rule, in whole numbers only (owner decision Q8):
//
//  1. Take the graded sRGB colour rounded to 8 bits per channel.
//  2. Read the atlas texel of cell (floor(v*Size/255) per channel, capped at
//     Size-1): red = nearest index, green = partner index, blue = b.
//  3. k = Bayer[((y+originY)&3)*4 + ((x+originX)&3)].
//  4. Output PaletteRow[b > Thresholds[k] ? partner : nearest].
type GPUSnap struct {
	// Size is the LUT side length N.
	Size int
	// TilesPerRow is the number of N x N tiles in one atlas row, ceil(sqrt(N)).
	TilesPerRow int
	// Side is the atlas width and height in texels, TilesPerRow*Size.
	Side int
	// Atlas is Side x Side RGBA8 texels, row-major. Cell (r,g,b) is at
	// x = r + (b mod TilesPerRow)*Size, y = g + (b / TilesPerRow)*Size, with
	// bytes (nearest, partner, b, 255). Texels outside the tiles are zero.
	// Read it with an unfiltered load.
	Atlas []byte
	// PaletteRow is 256 x 1 RGBA8: palette colour i as (r, g, b, 255); unused
	// entries are zero.
	PaletteRow []byte
	// Cells maps each 8-bit channel value to its cell index.
	Cells [256]uint8
	// Thresholds is SnapThresholds for the strength passed to GPUSnap.
	Thresholds [16]int16
	// Bayer is the 4x4 Bayer matrix, indexed by (y&3)*4 + (x&3).
	Bayer [16]uint8
	// Overrides lists exact-colour exceptions, sorted by RGB. It is empty for
	// palettes whose colours all fall in distinct cells.
	Overrides []SnapOverride
}

// AtlasSide returns the atlas width and height for a LUT of the given side
// length, and the number of tiles per atlas row: ceil(sqrt(size)) tiles of
// size x size texels. For size 64 that is 512 texels and 8 tiles.
func AtlasSide(size int) (side, tilesPerRow int) {
	tilesPerRow = 1
	for tilesPerRow*tilesPerRow < size {
		tilesPerRow++
	}
	return tilesPerRow * size, tilesPerRow
}

// AtlasIndex returns the byte offset of cell (r,g,b) in an atlas of the given
// LUT size, or -1 if a coordinate is outside [0,size).
func AtlasIndex(size, r, g, b int) int {
	if size < 2 || r < 0 || g < 0 || b < 0 || r >= size || g >= size || b >= size {
		return -1
	}
	side, t := AtlasSide(size)
	return ((g+(b/t)*size)*side + r + (b%t)*size) * 4
}

// GPUSnap exports the LUT as an atlas and builds the integer snap table for the
// dither strength (the same value Snap takes). It copies everything, so the
// result does not alias the LUT.
func (l *LUT) GPUSnap(strength float64) *GPUSnap {
	if l == nil || l.size < 2 {
		panic("palette: invalid LUT")
	}
	n := l.size
	side, t := AtlasSide(n)
	g := &GPUSnap{
		Size: n, TilesPerRow: t, Side: side,
		Atlas:      make([]byte, side*side*4),
		PaletteRow: make([]byte, 256*4),
		Thresholds: SnapThresholds(strength),
		Bayer:      bayer4,
	}
	for b := 0; b < n; b++ {
		for y := 0; y < n; y++ {
			src := (n * (y + n*b)) * 4
			dst := AtlasIndex(n, 0, y, b)
			copy(g.Atlas[dst:dst+n*4], l.data[src:src+n*4])
		}
	}
	for i, c := range l.colors {
		g.PaletteRow[i*4], g.PaletteRow[i*4+1], g.PaletteRow[i*4+2], g.PaletteRow[i*4+3] = byte(c>>16), byte(c>>8), byte(c), 255
	}
	for i, c := range l.channel {
		g.Cells[i] = uint8(c)
	}
	for _, exact := range l.collisions {
		for in, out := range exact {
			g.Overrides = append(g.Overrides, SnapOverride{in, out})
		}
	}
	sort.Slice(g.Overrides, func(i, j int) bool { return g.Overrides[i].RGB < g.Overrides[j].RGB })
	return g
}

// Pixel applies the integer snap rule to one colour at Bayer matrix index k
// (0..15, that is (y&3)*4 + (x&3) with the world origin already added). It reads
// only the exported data, in the order a shader does, and allocates nothing.
func (g *GPUSnap) Pixel(r, gr, b uint8, k int) (uint8, uint8, uint8) {
	if len(g.Overrides) > 0 {
		rgb := uint32(r)<<16 | uint32(gr)<<8 | uint32(b)
		i := sort.Search(len(g.Overrides), func(i int) bool { return g.Overrides[i].RGB >= rgb })
		if i < len(g.Overrides) && g.Overrides[i].RGB == rgb {
			c := g.Overrides[i].Color
			return uint8(c >> 16), uint8(c >> 8), uint8(c)
		}
	}
	x := int(g.Cells[r]) + (int(g.Cells[b])%g.TilesPerRow)*g.Size
	y := int(g.Cells[gr]) + (int(g.Cells[b])/g.TilesPerRow)*g.Size
	t := (y*g.Side + x) * 4
	idx := g.Atlas[t]
	if int16(g.Atlas[t+2]) > g.Thresholds[g.Bayer[k&15]] {
		idx = g.Atlas[t+1]
	}
	p := int(idx) * 4
	return g.PaletteRow[p], g.PaletteRow[p+1], g.PaletteRow[p+2]
}
