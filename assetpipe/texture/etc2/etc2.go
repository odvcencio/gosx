// Package etc2 encodes and decodes 4x4 ETC2 RGB8 and ETC2 RGBA8 (EAC alpha)
// texture blocks in pure Go.
package etc2

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"runtime"
	"sync"
)

const (
	// Standard Khronos Vulkan VkFormat enum values verified by TestVkFormatConstantsAndOpaqueAlphaExact.
	vkFormatETC2R8G8B8UnormBlock   = 147
	vkFormatETC2R8G8B8SRGBBlock    = 148
	vkFormatETC2R8G8B8A8UnormBlock = 151
	vkFormatETC2R8G8B8A8SRGBBlock  = 152
)

// Format identifies the ETC2 block layout.
type Format int

const (
	// FormatRGB8 stores three colour channels in 8 bytes per 4x4 block.
	FormatRGB8 Format = iota
	// FormatRGBA8 stores EAC alpha (8 bytes) followed by ETC2 RGB8 (8 bytes) per 4x4 block.
	FormatRGBA8
)

// ColorSpace specifies the transfer function applied before encoding and after decoding.
type ColorSpace int

const (
	// Linear keeps linear [0, 1] values with unorm encoding.
	Linear ColorSpace = iota
	// SRGB applies the IEC 61966-2-1 sRGB transfer curve before quantization.
	SRGB
)

// VkFormat returns the Vulkan format enum paired with format and space.
func (f Format) VkFormat(space ColorSpace) int {
	if f == FormatRGBA8 {
		if space == SRGB {
			return vkFormatETC2R8G8B8A8SRGBBlock
		}
		return vkFormatETC2R8G8B8A8UnormBlock
	}
	if space == SRGB {
		return vkFormatETC2R8G8B8SRGBBlock
	}
	return vkFormatETC2R8G8B8UnormBlock
}

// BlockBytes returns the byte size of one 4x4 block (8 for RGB8, 16 for RGBA8).
func (f Format) BlockBytes() int {
	if f == FormatRGBA8 {
		return 16
	}
	return 8
}

// Quality trades encode time for block quality.
type Quality int

const (
	QualityFast Quality = iota
	QualityBalanced
	QualityBest
)

// Source holds linear-light RGBA float32 pixels in row-major order.
type Source struct {
	Width  int
	Height int
	Pix    []float32
}

// Options configures Encode.
type Options struct {
	Format  Format
	Space   ColorSpace
	Quality Quality
	// Workers controls concurrency. Negative uses runtime.GOMAXPROCS(0);
	// 0 or 1 runs single-threaded.
	Workers int
}

var (
	// ErrInvalidSource reports bad dimensions or a short pixel slice.
	ErrInvalidSource = errors.New("etc2: invalid source image")
	// ErrInvalidBlockData reports a truncated block payload on Decode.
	ErrInvalidBlockData = errors.New("etc2: invalid block payload size")
)

// EncodedSize returns the byte count of one mip level for format.
func EncodedSize(format Format, width, height int) int {
	if width < 1 || height < 1 {
		return 0
	}
	bx := (width + 3) / 4
	by := (height + 3) / 4
	return bx * by * format.BlockBytes()
}

// MipChainBytes returns the total GPU byte size of a full mip chain.
func MipChainBytes(format Format, width, height int) int {
	if width < 1 || height < 1 {
		return 0
	}
	total := 0
	for {
		total += EncodedSize(format, width, height)
		if width <= 1 && height <= 1 {
			return total
		}
		if width > 1 {
			width /= 2
		}
		if height > 1 {
			height /= 2
		}
	}
}

// OpenGL ES 3.0 / Khronos ETC2 luminance modifier tables (Table C.2).
// Index order for (MSB, LSB): 0 -> +small, 1 -> +large, 2 -> -small, 3 -> -large.
var etcModifierTable = [8][4]int{
	{2, 8, -2, -8},
	{5, 17, -5, -17},
	{9, 29, -9, -29},
	{13, 42, -13, -42},
	{18, 60, -18, -60},
	{24, 80, -24, -80},
	{33, 106, -33, -106},
	{47, 183, -47, -183},
}

// OpenGL ES 3.0 / Khronos EAC alpha modifier tables (Table C.11).
var eacModifierTable = [16][8]int{
	{-3, -6, -9, -15, 2, 5, 8, 14},
	{-3, -7, -10, -13, 2, 6, 9, 12},
	{-2, -5, -8, -13, 1, 4, 7, 12},
	{-2, -4, -6, -13, 1, 3, 5, 12},
	{-3, -6, -8, -12, 2, 5, 7, 11},
	{-3, -7, -9, -11, 2, 6, 8, 10},
	{-4, -7, -8, -11, 3, 6, 7, 10},
	{-3, -5, -8, -11, 2, 4, 7, 10},
	{-2, -6, -8, -10, 1, 5, 7, 9},
	{-2, -5, -8, -10, 1, 4, 7, 9},
	{-2, -4, -8, -10, 1, 3, 7, 9},
	{-2, -4, -5, -10, 1, 3, 4, 9},
	{-2, -3, -4, -10, 1, 2, 3, 9},
	{-1, -2, -3, -10, 0, 1, 2, 9},
	{-4, -6, -8, -9, 3, 5, 7, 8},
	{-3, -5, -7, -9, 2, 4, 6, 8},
}

var srgbEncodeLUT [4096]uint8
var srgbDecodeLUT [256]float32

func init() {
	for i := range srgbEncodeLUT {
		lin := float64(i) / float64(len(srgbEncodeLUT)-1)
		srgbEncodeLUT[i] = uint8(math.Round(linearToSRGB(lin) * 255))
	}
	for i := range srgbDecodeLUT {
		s := float64(i) / 255.0
		srgbDecodeLUT[i] = float32(srgbToLinear(s))
	}
}

func linearToSRGB(c float64) float64 {
	if c <= 0 {
		return 0
	}
	if c >= 1 {
		return 1
	}
	if c <= 0.0031308 {
		return 12.92 * c
	}
	return 1.055*math.Pow(c, 1.0/2.4) - 0.055
}

func srgbToLinear(c float64) float64 {
	if c <= 0 {
		return 0
	}
	if c >= 1 {
		return 1
	}
	if c <= 0.04045 {
		return c / 12.92
	}
	return math.Pow((c+0.055)/1.055, 2.4)
}

func quantizeChannel(v float32, space ColorSpace) uint8 {
	if v != v || v <= 0 {
		return 0
	}
	if v >= 1 {
		return 255
	}
	if space == SRGB {
		idx := int(v*float32(len(srgbEncodeLUT)-1) + 0.5)
		if idx >= len(srgbEncodeLUT) {
			idx = len(srgbEncodeLUT) - 1
		}
		return srgbEncodeLUT[idx]
	}
	return uint8(v*255 + 0.5)
}

// Encode compresses src into ETC2 RGB8 or ETC2 RGBA8 block bytes.
func Encode(src Source, opts Options) ([]byte, error) {
	if src.Width < 1 || src.Height < 1 || len(src.Pix) < src.Width*src.Height*4 {
		return nil, fmt.Errorf("%w: %dx%d with %d floats", ErrInvalidSource, src.Width, src.Height, len(src.Pix))
	}
	bx := (src.Width + 3) / 4
	by := (src.Height + 3) / 4
	blockBytes := opts.Format.BlockBytes()
	out := make([]byte, bx*by*blockBytes)

	workers := opts.Workers
	if workers < 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	if workers < 1 || by < 2 {
		workers = 1
	}
	if workers > by {
		workers = by
	}

	encodeRow := func(row int) {
		var rgba [16][4]uint8
		pyBase := row * 4
		for col := 0; col < bx; col++ {
			pxBase := col * 4
			for y := 0; y < 4; y++ {
				sy := pyBase + y
				if sy >= src.Height {
					sy = src.Height - 1
				}
				for x := 0; x < 4; x++ {
					sx := pxBase + x
					if sx >= src.Width {
						sx = src.Width - 1
					}
					off := (sy*src.Width + sx) * 4
					// Column-major texel order k = x*4 + y per ETC2 spec.
					k := x*4 + y
					rgba[k][0] = quantizeChannel(src.Pix[off+0], opts.Space)
					rgba[k][1] = quantizeChannel(src.Pix[off+1], opts.Space)
					rgba[k][2] = quantizeChannel(src.Pix[off+2], opts.Space)
					rgba[k][3] = quantizeChannel(src.Pix[off+3], Linear)
				}
			}
			dst := out[(row*bx+col)*blockBytes:]
			if opts.Format == FormatRGBA8 {
				encodeEACBlock(dst[0:8], rgba, opts.Quality)
				encodeETC2RGBBlock(dst[8:16], rgba, opts.Quality)
			} else {
				encodeETC2RGBBlock(dst[0:8], rgba, opts.Quality)
			}
		}
	}

	if workers == 1 {
		for row := 0; row < by; row++ {
			encodeRow(row)
		}
		return out, nil
	}

	var wg sync.WaitGroup
	var nextRow int
	var mu sync.Mutex
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				r := nextRow
				nextRow++
				mu.Unlock()
				if r >= by {
					return
				}
				encodeRow(r)
			}
		}()
	}
	wg.Wait()
	return out, nil
}

// Decode decodes ETC2 RGB8 or ETC2 RGBA8 block bytes into linear RGBA float32 pixels.
func Decode(data []byte, width, height int, format Format, space ColorSpace) ([]float32, error) {
	if width < 1 || height < 1 {
		return nil, fmt.Errorf("%w: %dx%d", ErrInvalidSource, width, height)
	}
	want := EncodedSize(format, width, height)
	if len(data) != want {
		return nil, fmt.Errorf("%w: got %d bytes, want %d", ErrInvalidBlockData, len(data), want)
	}
	bx := (width + 3) / 4
	by := (height + 3) / 4
	blockBytes := format.BlockBytes()
	pix := make([]float32, width*height*4)

	var blockRGBA [16][4]uint8
	for row := 0; row < by; row++ {
		for col := 0; col < bx; col++ {
			src := data[(row*bx+col)*blockBytes:]
			if format == FormatRGBA8 {
				decodeEACBlock(src[0:8], &blockRGBA)
				decodeETC2RGBBlock(src[8:16], &blockRGBA)
			} else {
				for k := range blockRGBA {
					blockRGBA[k][3] = 255
				}
				decodeETC2RGBBlock(src[0:8], &blockRGBA)
			}
			for y := 0; y < 4; y++ {
				py := row*4 + y
				if py >= height {
					continue
				}
				for x := 0; x < 4; x++ {
					px := col*4 + x
					if px >= width {
						continue
					}
					k := x*4 + y
					off := (py*width + px) * 4
					for c := 0; c < 3; c++ {
						if space == SRGB {
							pix[off+c] = srgbDecodeLUT[blockRGBA[k][c]]
						} else {
							pix[off+c] = float32(blockRGBA[k][c]) / 255.0
						}
					}
					pix[off+3] = float32(blockRGBA[k][3]) / 255.0
				}
			}
		}
	}
	return pix, nil
}

// DecodeStoredCodes returns the raw 8-bit RGBA texel codes without applying
// any sRGB-to-linear conversion. Used by tests to verify transfer functions.
func DecodeStoredCodes(data []byte, width, height int, format Format) ([]byte, error) {
	if width < 1 || height < 1 {
		return nil, fmt.Errorf("%w: %dx%d", ErrInvalidSource, width, height)
	}
	want := EncodedSize(format, width, height)
	if len(data) != want {
		return nil, fmt.Errorf("%w: got %d bytes, want %d", ErrInvalidBlockData, len(data), want)
	}
	bx := (width + 3) / 4
	by := (height + 3) / 4
	blockBytes := format.BlockBytes()
	out := make([]byte, width*height*4)
	var blockRGBA [16][4]uint8
	for row := 0; row < by; row++ {
		for col := 0; col < bx; col++ {
			src := data[(row*bx+col)*blockBytes:]
			if format == FormatRGBA8 {
				decodeEACBlock(src[0:8], &blockRGBA)
				decodeETC2RGBBlock(src[8:16], &blockRGBA)
			} else {
				for k := range blockRGBA {
					blockRGBA[k][3] = 255
				}
				decodeETC2RGBBlock(src[0:8], &blockRGBA)
			}
			for y := 0; y < 4; y++ {
				py := row*4 + y
				if py >= height {
					continue
				}
				for x := 0; x < 4; x++ {
					px := col*4 + x
					if px >= width {
						continue
					}
					k := x*4 + y
					off := (py*width + px) * 4
					copy(out[off:off+4], blockRGBA[k][:])
				}
			}
		}
	}
	return out, nil
}

// flipSubblocks lists the column-major pixel indices (k = x*4 + y) for subblock 0 and 1.
var flipSubblocks = [2][2][8]int{
	// flip == 0: vertical 2x4 split (x in 0..1 vs x in 2..3)
	{{0, 1, 2, 3, 4, 5, 6, 7}, {8, 9, 10, 11, 12, 13, 14, 15}},
	// flip == 1: horizontal 4x2 split (y in 0..1 vs y in 2..3)
	{{0, 1, 4, 5, 8, 9, 12, 13}, {2, 3, 6, 7, 10, 11, 14, 15}},
}

func encodeETC2RGBBlock(dst []byte, rgba [16][4]uint8, quality Quality) {
	bestErr := uint64(math.MaxUint64)
	var bestWord uint64

	for flip := 0; flip < 2; flip++ {
		s0 := flipSubblocks[flip][0]
		s1 := flipSubblocks[flip][1]

		r0Mean, g0Mean, b0Mean := subblockMean(rgba, s0)
		r1Mean, g1Mean, b1Mean := subblockMean(rgba, s1)

		// Try Differential mode (5-bit base + 3-bit signed delta) when deltas fit.
		r0_5 := quant5(r0Mean)
		g0_5 := quant5(g0Mean)
		b0_5 := quant5(b0Mean)
		r1_5 := quant5(r1Mean)
		g1_5 := quant5(g1Mean)
		b1_5 := quant5(b1Mean)
		dr := clampDelta3(r1_5 - r0_5)
		dg := clampDelta3(g1_5 - g0_5)
		db := clampDelta3(b1_5 - b0_5)
		// Ensure differential sums stay in [0, 31] so we stay strictly in Differential mode.
		if r0_5+dr >= 0 && r0_5+dr <= 31 && g0_5+dg >= 0 && g0_5+dg <= 31 && b0_5+db >= 0 && b0_5+db <= 31 {
			w, err := fitDiffCandidate(rgba, flip, r0_5, g0_5, b0_5, dr, dg, db)
			if err < bestErr {
				bestErr = err
				bestWord = w
			}
			if quality != QualityFast && err > 0 {
				// Refine base colours by +-1 on channels with largest delta or error.
				for _, d := range [][3]int{{-1, 0, 0}, {1, 0, 0}, {0, -1, 0}, {0, 1, 0}, {0, 0, -1}, {0, 0, 1}} {
					nr0 := clampInt(r0_5+d[0], 0, 31)
					ng0 := clampInt(g0_5+d[1], 0, 31)
					nb0 := clampInt(b0_5+d[2], 0, 31)
					ndr := clampDelta3(r1_5 - nr0)
					ndg := clampDelta3(g1_5 - ng0)
					ndb := clampDelta3(b1_5 - nb0)
					if nr0+ndr >= 0 && nr0+ndr <= 31 && ng0+ndg >= 0 && ng0+ndg <= 31 && nb0+ndb >= 0 && nb0+ndb <= 31 {
						w2, err2 := fitDiffCandidate(rgba, flip, nr0, ng0, nb0, ndr, ndg, ndb)
						if err2 < bestErr {
							bestErr = err2
							bestWord = w2
						}
					}
				}
			}
		}

		// Try Individual mode (4-bit base per subblock), always valid for arbitrary colour jumps.
		r0_4, g0_4, b0_4 := quant4(r0Mean), quant4(g0Mean), quant4(b0Mean)
		r1_4, g1_4, b1_4 := quant4(r1Mean), quant4(g1Mean), quant4(b1Mean)
		w, err := fitIndivCandidate(rgba, flip, r0_4, g0_4, b0_4, r1_4, g1_4, b1_4)
		if err < bestErr {
			bestErr = err
			bestWord = w
		}
		if quality == QualityBest && err > 0 {
			for _, d := range [][3]int{{-1, 0, 0}, {1, 0, 0}, {0, -1, 0}, {0, 1, 0}, {0, 0, -1}, {0, 0, 1}} {
				w2, err2 := fitIndivCandidate(rgba, flip,
					clampInt(r0_4+d[0], 0, 15), clampInt(g0_4+d[1], 0, 15), clampInt(b0_4+d[2], 0, 15),
					r1_4, g1_4, b1_4)
				if err2 < bestErr {
					bestErr = err2
					bestWord = w2
				}
				w3, err3 := fitIndivCandidate(rgba, flip,
					r0_4, g0_4, b0_4,
					clampInt(r1_4+d[0], 0, 15), clampInt(g1_4+d[1], 0, 15), clampInt(b1_4+d[2], 0, 15))
				if err3 < bestErr {
					bestErr = err3
					bestWord = w3
				}
			}
		}
	}

	binary.BigEndian.PutUint64(dst, bestWord)
}

func fitDiffCandidate(rgba [16][4]uint8, flip, r0, g0, b0, dr, dg, db int) (uint64, uint64) {
	c0 := [3]int{extend5to8(r0), extend5to8(g0), extend5to8(b0)}
	c1 := [3]int{extend5to8(r0 + dr), extend5to8(g0 + dg), extend5to8(b0 + db)}

	t0, idx0, err0 := bestSubblockTable(rgba, flipSubblocks[flip][0], c0)
	t1, idx1, err1 := bestSubblockTable(rgba, flipSubblocks[flip][1], c1)

	word := (uint64(r0&0x1F) << 59) | (uint64(dr&0x7) << 56) |
		(uint64(g0&0x1F) << 51) | (uint64(dg&0x7) << 48) |
		(uint64(b0&0x1F) << 43) | (uint64(db&0x7) << 40) |
		(uint64(t0&7) << 37) | (uint64(t1&7) << 34) |
		(uint64(1) << 33) | (uint64(flip&1) << 32)
	word = packPixelIndices(word, flip, idx0, idx1)
	return word, err0 + err1
}

func fitIndivCandidate(rgba [16][4]uint8, flip, r0, g0, b0, r1, g1, b1 int) (uint64, uint64) {
	c0 := [3]int{extend4to8(r0), extend4to8(g0), extend4to8(b0)}
	c1 := [3]int{extend4to8(r1), extend4to8(g1), extend4to8(b1)}

	t0, idx0, err0 := bestSubblockTable(rgba, flipSubblocks[flip][0], c0)
	t1, idx1, err1 := bestSubblockTable(rgba, flipSubblocks[flip][1], c1)

	word := (uint64(r0&0xF) << 60) | (uint64(r1&0xF) << 56) |
		(uint64(g0&0xF) << 52) | (uint64(g1&0xF) << 48) |
		(uint64(b0&0xF) << 44) | (uint64(b1&0xF) << 40) |
		(uint64(t0&7) << 37) | (uint64(t1&7) << 34) |
		(uint64(flip&1) << 32)
	word = packPixelIndices(word, flip, idx0, idx1)
	return word, err0 + err1
}

func bestSubblockTable(rgba [16][4]uint8, pixels [8]int, base [3]int) (int, [8]uint8, uint64) {
	bestTable := 0
	var bestIdx [8]uint8
	bestErr := uint64(math.MaxUint64)

	for t := 0; t < 8; t++ {
		var cand [4][3]int
		for m := 0; m < 4; m++ {
			mod := etcModifierTable[t][m]
			cand[m][0] = clamp255(base[0] + mod)
			cand[m][1] = clamp255(base[1] + mod)
			cand[m][2] = clamp255(base[2] + mod)
		}
		var total uint64
		var idx [8]uint8
		for i, k := range pixels {
			pr, pg, pb := int(rgba[k][0]), int(rgba[k][1]), int(rgba[k][2])
			minPixelErr := uint64(math.MaxUint64)
			bestM := uint8(0)
			for m := 0; m < 4; m++ {
				dr := pr - cand[m][0]
				dg := pg - cand[m][1]
				db := pb - cand[m][2]
				e := uint64(dr*dr + dg*dg + db*db)
				if e < minPixelErr {
					minPixelErr = e
					bestM = uint8(m)
				}
			}
			idx[i] = bestM
			total += minPixelErr
			if total >= bestErr {
				break
			}
		}
		if total < bestErr {
			bestErr = total
			bestTable = t
			bestIdx = idx
		}
	}
	return bestTable, bestIdx, bestErr
}

func packPixelIndices(word uint64, flip int, idx0, idx1 [8]uint8) uint64 {
	for i, k := range flipSubblocks[flip][0] {
		m := uint64(idx0[i])
		word |= (m & 1) << uint(k)
		word |= ((m >> 1) & 1) << uint(16+k)
	}
	for i, k := range flipSubblocks[flip][1] {
		m := uint64(idx1[i])
		word |= (m & 1) << uint(k)
		word |= ((m >> 1) & 1) << uint(16+k)
	}
	return word
}

func decodeETC2RGBBlock(src []byte, out *[16][4]uint8) {
	w := binary.BigEndian.Uint64(src)
	diff := (w >> 33) & 1
	flip := int((w >> 32) & 1)
	t0 := int((w >> 37) & 7)
	t1 := int((w >> 34) & 7)

	var c0, c1 [3]int
	if diff == 0 {
		c0 = [3]int{extend4to8(int((w >> 60) & 0xF)), extend4to8(int((w >> 52) & 0xF)), extend4to8(int((w >> 44) & 0xF))}
		c1 = [3]int{extend4to8(int((w >> 56) & 0xF)), extend4to8(int((w >> 48) & 0xF)), extend4to8(int((w >> 40) & 0xF))}
	} else {
		r0 := int((w >> 59) & 0x1F)
		g0 := int((w >> 51) & 0x1F)
		b0 := int((w >> 43) & 0x1F)
		dr := signExtend3(int((w >> 56) & 0x7))
		dg := signExtend3(int((w >> 48) & 0x7))
		db := signExtend3(int((w >> 40) & 0x7))
		c0 = [3]int{extend5to8(r0), extend5to8(g0), extend5to8(b0)}
		c1 = [3]int{extend5to8(clampInt(r0+dr, 0, 31)), extend5to8(clampInt(g0+dg, 0, 31)), extend5to8(clampInt(b0+db, 0, 31))}
	}

	for sub, pixels := range flipSubblocks[flip] {
		base := c0
		tbl := t0
		if sub == 1 {
			base = c1
			tbl = t1
		}
		for _, k := range pixels {
			lsb := (w >> uint(k)) & 1
			msb := (w >> uint(16+k)) & 1
			mod := etcModifierTable[tbl][(msb<<1)|lsb]
			out[k][0] = uint8(clamp255(base[0] + mod))
			out[k][1] = uint8(clamp255(base[1] + mod))
			out[k][2] = uint8(clamp255(base[2] + mod))
		}
	}
}

func encodeEACBlock(dst []byte, rgba [16][4]uint8, quality Quality) {
	minA, maxA := 255, 0
	for k := 0; k < 16; k++ {
		a := int(rgba[k][3])
		if a < minA {
			minA = a
		}
		if a > maxA {
			maxA = a
		}
	}
	if minA == maxA {
		// Exact constant alpha: multiplier=0, table 13 index 4 (modifier 0).
		dst[0] = uint8(minA)
		dst[1] = 13
		var bits uint64
		for k := 0; k < 16; k++ {
			bits = (bits << 3) | 4
		}
		write48BE(dst[2:8], bits)
		return
	}

	bestErr := uint64(math.MaxUint64)
	var bestBase, bestMult, bestTable int
	var bestIdx [16]uint8

	span := maxA - minA
	for t := 0; t < 16; t++ {
		minMod := eacModifierTable[t][3]
		maxMod := eacModifierTable[t][7]
		modSpan := maxMod - minMod
		estMult := (span + modSpan/2) / modSpan
		if estMult < 1 {
			estMult = 1
		}
		if estMult > 15 {
			estMult = 15
		}
		multLo := clampInt(estMult-1, 1, 15)
		multHi := clampInt(estMult+1, 1, 15)
		if quality == QualityBest {
			multLo, multHi = 1, 15
		}
		for mult := multLo; mult <= multHi; mult++ {
			estBase := clamp255(minA - minMod*mult)
			baseOffsets := []int{0}
			if quality != QualityFast {
				baseOffsets = []int{-4, -2, -1, 0, 1, 2, 4}
			}
			for _, bo := range baseOffsets {
				base := clamp255(estBase + bo)
				var total uint64
				var idx [16]uint8
				var vals [8]int
				for m := 0; m < 8; m++ {
					vals[m] = clamp255(base + eacModifierTable[t][m]*mult)
				}
				for k := 0; k < 16; k++ {
					a := int(rgba[k][3])
					minPE := uint64(math.MaxUint64)
					bestM := uint8(0)
					for m := 0; m < 8; m++ {
						d := a - vals[m]
						e := uint64(d * d)
						if e < minPE {
							minPE = e
							bestM = uint8(m)
						}
					}
					idx[k] = bestM
					total += minPE
					if total >= bestErr {
						break
					}
				}
				if total < bestErr {
					bestErr = total
					bestBase = base
					bestMult = mult
					bestTable = t
					bestIdx = idx
				}
			}
		}
	}

	dst[0] = uint8(bestBase)
	dst[1] = uint8((bestMult << 4) | bestTable)
	var bits uint64
	for k := 0; k < 16; k++ {
		bits = (bits << 3) | uint64(bestIdx[k]&7)
	}
	write48BE(dst[2:8], bits)
}

func decodeEACBlock(src []byte, out *[16][4]uint8) {
	base := int(src[0])
	mult := int(src[1] >> 4)
	table := int(src[1] & 0xF)
	bits := read48BE(src[2:8])
	for k := 0; k < 16; k++ {
		shift := uint((15 - k) * 3)
		idx := int((bits >> shift) & 7)
		out[k][3] = uint8(clamp255(base + eacModifierTable[table][idx]*mult))
	}
}

func write48BE(dst []byte, v uint64) {
	dst[0] = byte(v >> 40)
	dst[1] = byte(v >> 32)
	dst[2] = byte(v >> 24)
	dst[3] = byte(v >> 16)
	dst[4] = byte(v >> 8)
	dst[5] = byte(v)
}

func read48BE(src []byte) uint64 {
	return (uint64(src[0]) << 40) |
		(uint64(src[1]) << 32) |
		(uint64(src[2]) << 24) |
		(uint64(src[3]) << 16) |
		(uint64(src[4]) << 8) |
		uint64(src[5])
}

func subblockMean(rgba [16][4]uint8, pixels [8]int) (int, int, int) {
	var r, g, b int
	for _, k := range pixels {
		r += int(rgba[k][0])
		g += int(rgba[k][1])
		b += int(rgba[k][2])
	}
	return (r + 4) / 8, (g + 4) / 8, (b + 4) / 8
}

func quant5(v int) int { return (v*31 + 127) / 255 }
func quant4(v int) int { return (v*15 + 127) / 255 }

func extend5to8(v int) int { return (v << 3) | (v >> 2) }
func extend4to8(v int) int { return (v << 4) | v }

func signExtend3(v int) int {
	if v&4 != 0 {
		return v - 8
	}
	return v
}

func clampDelta3(d int) int {
	if d < -4 {
		return -4
	}
	if d > 3 {
		return 3
	}
	return d
}

func clamp255(v int) int {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return v
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
