package texture

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"fmt"
	"sort"
	"strings"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

// EncodeOptions controls the KTX2 container the writer produces.
type EncodeOptions struct {
	// ColorSpace decides the transfer function of the colour channels and
	// therefore the sRGB or unorm VkFormat.
	ColorSpace ColorSpace
	// Channels selects how many samples each texel stores, from 1 to 4.
	Channels int
	// Supercompress writes zlib payloads, KTX2 scheme 3.
	//
	// Turn this on for a texture. The PNG or JPEG source was already
	// entropy coded, so a plain KTX2 payload is larger on the wire than the
	// file it replaces. Zlib brings the wire size back and does not change
	// the GPU upload size either way.
	Supercompress bool
	// KeyValues adds container metadata. The writer always adds KTXwriter.
	KeyValues map[string]string
}

// VkFormatFor returns the VkFormat the writer uses for a channel count and a
// colour space.
//
// The sRGB transfer function only applies to a colour texture. A one or two
// channel texture holds data, so it always takes an unorm format. That rule
// matters: an sRGB one-channel format exists in Vulkan, but no WebGPU or WebGL2
// texture format matches it, so emitting it would produce a file no browser can
// upload.
func VkFormatFor(channels int, space ColorSpace) (int, string, error) {
	switch channels {
	case 1:
		return ktx2.VkFormatR8Unorm, "r8unorm", nil
	case 2:
		return ktx2.VkFormatR8G8Unorm, "rg8unorm", nil
	case 3:
		if space == SRGB {
			return ktx2.VkFormatR8G8B8SRGB, "rgb8unorm-srgb", nil
		}
		return ktx2.VkFormatR8G8B8Unorm, "rgb8unorm", nil
	case 4:
		if space == SRGB {
			return ktx2.VkFormatR8G8B8A8SRGB, "rgba8unorm-srgb", nil
		}
		return ktx2.VkFormatR8G8B8A8Unorm, "rgba8unorm", nil
	}
	return 0, "", fmt.Errorf("%w: %d channels, want 1 to 4", ErrShape, channels)
}

// EncodeKTX2 writes a mip chain as one KTX2 container.
//
// levels must start at the base level and halve each edge, which MipChain
// guarantees. The writer stores the smallest mip first inside the file, as the
// KTX2 specification requires, and keeps level zero first in the level index.
func EncodeKTX2(levels []*Image, opts EncodeOptions) ([]byte, string, error) {
	if len(levels) == 0 || levels[0] == nil {
		return nil, "", fmt.Errorf("%w: no levels", ErrShape)
	}
	channels := opts.Channels
	if channels == 0 {
		channels = 4
	}
	format, formatName, err := VkFormatFor(channels, opts.ColorSpace)
	if err != nil {
		return nil, "", err
	}
	img := &ktx2.Image{
		Format: format,
		Width:  levels[0].Width,
		Height: levels[0].Height,
		Faces:  1,
		Levels: make([]ktx2.Level, len(levels)),
	}
	for i, level := range levels {
		payload, err := EncodeBytes(level, opts.ColorSpace, channels)
		if err != nil {
			return nil, "", fmt.Errorf("level %d: %w", i, err)
		}
		img.Levels[i] = ktx2.Level{
			Width:  level.Width,
			Height: level.Height,
			Depth:  1,
			Layers: 1,
			Faces:  1,
			Bytes:  payload,
		}
	}
	scheme := ktx2.SupercompressionNone
	if opts.Supercompress {
		scheme = ktx2.SupercompressionZlib
	}
	data, err := ktx2.Encode(img, ktx2.EncodeOptions{
		Writer:           "GoSX assetpipe texture",
		KeyValues:        opts.KeyValues,
		Supercompression: scheme,
		ZlibLevel:        6,
	})
	if err != nil {
		return nil, "", err
	}
	return data, formatName, nil
}

// BlockEncodeOptions controls the container of a block-compressed variant.
type BlockEncodeOptions struct {
	// Supercompress writes zlib payloads, KTX2 scheme 3.
	//
	// Turn it on. Supercompression changes wire bytes only: the driver always
	// receives inflated blocks, so the GPU cost is the same either way.
	Supercompress bool
	// KeyValues adds container metadata. The writer always adds KTXwriter.
	KeyValues map[string]string
}

// EncodeBlockKTX2 writes a block-compressed mip chain as one KTX2 container.
//
// levels carries the geometry of each mip level and payloads carries the block
// bytes of the same level, in the same order. The two must have the same length,
// and each payload must be a whole number of blocks for its level, which the
// writer checks before it builds the container.
//
// The container writer refuses a level-0 size that is not a whole number of
// texel blocks, because WebGPU createTexture refuses the same thing.
func EncodeBlockKTX2(codec BlockCodec, levels []*Image, payloads [][]byte, opts BlockEncodeOptions) ([]byte, error) {
	if len(levels) == 0 || levels[0] == nil {
		return nil, fmt.Errorf("%w: no levels", ErrShape)
	}
	if len(payloads) != len(levels) {
		return nil, fmt.Errorf("%w: %d payloads for %d levels", ErrShape, len(payloads), len(levels))
	}
	if codec.VkFormat == 0 {
		return nil, fmt.Errorf("%w: block codec %q has no VkFormat", ErrShape, codec.ID)
	}
	// The codec's colour space and its VkFormat must name the same transfer
	// function. A mismatch makes the sampler invert a curve the encoder never
	// applied, which looks plausible and is wrong on every texel.
	if err := checkBlockTransferPairing(codec); err != nil {
		return nil, err
	}

	img := &ktx2.Image{
		Format: codec.VkFormat,
		Width:  levels[0].Width,
		Height: levels[0].Height,
		Faces:  1,
		Levels: make([]ktx2.Level, len(levels)),
	}
	for i, level := range levels {
		want := BlockChainLevelBytes(codec, level.Width, level.Height)
		if len(payloads[i]) != want {
			return nil, fmt.Errorf("%w: level %d is %dx%d and holds %d bytes, want %d",
				ErrShape, i, level.Width, level.Height, len(payloads[i]), want)
		}
		img.Levels[i] = ktx2.Level{
			Width:  level.Width,
			Height: level.Height,
			Depth:  1,
			Layers: 1,
			Faces:  1,
			Bytes:  payloads[i],
		}
	}
	scheme := ktx2.SupercompressionNone
	if opts.Supercompress {
		scheme = ktx2.SupercompressionZlib
	}
	if isETC2VkFormat(codec.VkFormat) {
		return encodeETC2KTX2(img, codec, ktx2.EncodeOptions{
			Writer:           "GoSX assetpipe texture",
			KeyValues:        opts.KeyValues,
			Supercompression: scheme,
			ZlibLevel:        6,
		})
	}
	return ktx2.Encode(img, ktx2.EncodeOptions{
		Writer:           "GoSX assetpipe texture",
		KeyValues:        opts.KeyValues,
		Supercompression: scheme,
		ZlibLevel:        6,
	})
}

func isETC2VkFormat(vkFormat int) bool {
	switch vkFormat {
	case ktx2.VkFormatETC2R8G8B8UnormBlock,
		ktx2.VkFormatETC2R8G8B8SRGBBlock,
		ktx2.VkFormatETC2R8G8B8A8UnormBlock,
		ktx2.VkFormatETC2R8G8B8A8SRGBBlock:
		return true
	}
	return false
}

func encodeETC2KTX2(img *ktx2.Image, codec BlockCodec, opts ktx2.EncodeOptions) ([]byte, error) {
	width := img.Width
	height := img.Height
	if width%codec.BlockWidth != 0 || height%codec.BlockHeight != 0 {
		return nil, fmt.Errorf("%w: vkFormat %d is %dx%d blocks and level 0 is %dx%d",
			ktx2.ErrEncodeBlockAlignment, img.Format, codec.BlockWidth, codec.BlockHeight, width, height)
	}
	payloads := make([][]byte, len(img.Levels))
	for i, level := range img.Levels {
		if opts.Supercompression == ktx2.SupercompressionZlib {
			var buf bytes.Buffer
			zw, err := zlib.NewWriterLevel(&buf, opts.ZlibLevel)
			if err != nil {
				return nil, err
			}
			if _, err := zw.Write(level.Bytes); err != nil {
				return nil, err
			}
			if err := zw.Close(); err != nil {
				return nil, err
			}
			payloads[i] = buf.Bytes()
		} else {
			payloads[i] = level.Bytes
		}
	}

	dfd := buildETC2Descriptor(codec)
	kvd := buildETC2KeyValues(opts)

	levelCount := len(img.Levels)
	dfdOffset := 80 + levelCount*24
	kvdOffset := dfdOffset + len(dfd)
	dataStart := kvdOffset + len(kvd)

	align := 1
	if opts.Supercompression == ktx2.SupercompressionNone {
		align = lcmInt(codec.BlockBytes, 4)
	}
	type slot struct{ offset, length int }
	slots := make([]slot, levelCount)
	cursor := dataStart
	for i := levelCount - 1; i >= 0; i-- {
		if rem := cursor % align; rem != 0 {
			cursor += align - rem
		}
		slots[i] = slot{offset: cursor, length: len(payloads[i])}
		cursor += len(payloads[i])
	}

	out := make([]byte, cursor)
	copy(out, []byte{0xAB, 'K', 'T', 'X', ' ', '2', '0', 0xBB, 0x0D, 0x0A, 0x1A, 0x0A})
	h := out[12:80]
	binary.LittleEndian.PutUint32(h[0:], uint32(img.Format))
	binary.LittleEndian.PutUint32(h[4:], 1) // typeSize
	binary.LittleEndian.PutUint32(h[8:], uint32(width))
	binary.LittleEndian.PutUint32(h[12:], uint32(height))
	binary.LittleEndian.PutUint32(h[16:], 0) // 2D
	binary.LittleEndian.PutUint32(h[20:], 0) // layerCount
	binary.LittleEndian.PutUint32(h[24:], 1) // faceCount
	binary.LittleEndian.PutUint32(h[28:], uint32(levelCount))
	binary.LittleEndian.PutUint32(h[32:], uint32(opts.Supercompression))
	binary.LittleEndian.PutUint32(h[36:], uint32(dfdOffset))
	binary.LittleEndian.PutUint32(h[40:], uint32(len(dfd)))
	binary.LittleEndian.PutUint32(h[44:], uint32(kvdOffset))
	binary.LittleEndian.PutUint32(h[48:], uint32(len(kvd)))
	for i := 0; i < levelCount; i++ {
		off := 80 + i*24
		binary.LittleEndian.PutUint64(out[off+0:], uint64(slots[i].offset))
		binary.LittleEndian.PutUint64(out[off+8:], uint64(slots[i].length))
		binary.LittleEndian.PutUint64(out[off+16:], uint64(len(img.Levels[i].Bytes)))
	}
	copy(out[dfdOffset:], dfd)
	copy(out[kvdOffset:], kvd)
	for i := 0; i < levelCount; i++ {
		copy(out[slots[i].offset:], payloads[i])
	}
	return out, nil
}

func buildETC2Descriptor(codec BlockCodec) []byte {
	const (
		dfModelETC2      = 161
		dfPrimariesBT709 = 1
		dfTransferLinear = 1
		dfTransferSRGB   = 2
		dfSampleLinear   = 0x10
		dfChannelColor   = 2
		dfChannelAlpha   = 15
	)
	type sample struct {
		channel, bitOffset, bitLen, qualifier int
	}
	var samples []sample
	if codec.NeedsAlpha {
		alphaQual := 0
		if codec.ColorSpace == SRGB {
			alphaQual = dfSampleLinear
		}
		samples = []sample{
			{channel: dfChannelAlpha, bitOffset: 0, bitLen: 64, qualifier: alphaQual},
			{channel: dfChannelColor, bitOffset: 64, bitLen: 64, qualifier: 0},
		}
	} else {
		samples = []sample{
			{channel: dfChannelColor, bitOffset: 0, bitLen: 64, qualifier: 0},
		}
	}
	transfer := dfTransferLinear
	if codec.ColorSpace == SRGB {
		transfer = dfTransferSRGB
	}
	blockSize := 24 + 16*len(samples)
	out := make([]byte, 4+blockSize)
	put := func(off int, v uint32) { binary.LittleEndian.PutUint32(out[off:], v) }
	put(0, uint32(len(out)))
	put(4, 0)
	put(8, 2|uint32(blockSize)<<16)
	put(12, uint32(dfModelETC2)|uint32(dfPrimariesBT709)<<8|uint32(transfer)<<16)
	put(16, uint32(codec.BlockWidth-1)|uint32(codec.BlockHeight-1)<<8)
	put(20, uint32(codec.BlockBytes))
	put(24, 0)
	for i, s := range samples {
		off := 28 + i*16
		put(off+0, uint32(s.bitOffset)|uint32(s.bitLen-1)<<16|uint32(s.channel|s.qualifier)<<24)
		put(off+4, 0)
		put(off+8, 0)
		put(off+12, 0xFFFFFFFF)
	}
	return out
}

func buildETC2KeyValues(opts ktx2.EncodeOptions) []byte {
	writer := strings.TrimSpace(opts.Writer)
	if writer == "" {
		writer = "GoSX assetpipe texture"
	}
	pairs := map[string]string{"KTXwriter": writer}
	for k, v := range opts.KeyValues {
		k = strings.TrimSpace(k)
		if k == "" || strings.ContainsRune(k, 0) {
			continue
		}
		pairs[k] = v
	}
	keys := make([]string, 0, len(pairs))
	for k := range pairs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var buf bytes.Buffer
	for _, k := range keys {
		v := pairs[k]
		entry := make([]byte, 0, len(k)+len(v)+2)
		entry = append(entry, k...)
		entry = append(entry, 0)
		entry = append(entry, v...)
		entry = append(entry, 0)
		var head [4]byte
		binary.LittleEndian.PutUint32(head[:], uint32(len(entry)))
		buf.Write(head[:])
		buf.Write(entry)
		for buf.Len()%4 != 0 {
			buf.WriteByte(0)
		}
	}
	return buf.Bytes()
}

func lcmInt(a, b int) int {
	if a <= 0 || b <= 0 {
		return 1
	}
	x, y := a, b
	for y != 0 {
		x, y = y, x%y
	}
	return a / x * b
}

// blockSRGBFormats lists every block VkFormat whose sampler applies the sRGB
// transfer function. Anything else is linear.
//
// The list is short on purpose, so a reader can check it against the Vulkan
// enumeration by eye. BC4 and BC5 have no sRGB form at all.
var blockSRGBFormats = map[int]bool{
	ktx2.VkFormatBC1RGBSRGBBlock:       true,
	ktx2.VkFormatBC1RGBASRGBBlock:      true,
	ktx2.VkFormatBC3SRGBBlock:          true,
	ktx2.VkFormatBC7SRGBBlock:          true,
	ktx2.VkFormatETC2R8G8B8SRGBBlock:   true,
	ktx2.VkFormatETC2R8G8B8A8SRGBBlock: true,
	ktx2.VkFormatASTC4x4SRGBBlock:      true,
}

// checkBlockTransferPairing refuses a codec whose colour space and VkFormat
// disagree about the transfer function.
func checkBlockTransferPairing(codec BlockCodec) error {
	wantSRGB := codec.ColorSpace == SRGB
	gotSRGB := blockSRGBFormats[codec.VkFormat]
	if wantSRGB != gotSRGB {
		return fmt.Errorf("%w: codec %q encodes %s but vkFormat %d samples %s",
			ErrShape, codec.ID, codec.ColorSpace, codec.VkFormat, transferName(gotSRGB))
	}
	return nil
}

func transferName(srgb bool) string {
	if srgb {
		return "srgb"
	}
	return "linear"
}

// DecodeKTX2 reads an uncompressed KTX2 texture back into linear images. The
// texture tests use it to check what the writer produced.
func DecodeKTX2(data []byte) ([]*Image, ColorSpace, int, error) {
	img, err := ktx2.Parse(data)
	if err != nil {
		return nil, Linear, 0, err
	}
	// Only the 8-bit unorm/sRGB formats this package writes decode here.
	// BytesPerPixel alone would mistake a half-float RG pair for four
	// byte channels.
	var channels int
	space := Linear
	switch img.Format {
	case ktx2.VkFormatR8Unorm, ktx2.VkFormatR8SRGB:
		channels = 1
	case ktx2.VkFormatR8G8Unorm, ktx2.VkFormatR8G8SRGB:
		channels = 2
	case ktx2.VkFormatR8G8B8Unorm:
		channels = 3
	case ktx2.VkFormatR8G8B8SRGB:
		channels, space = 3, SRGB
	case ktx2.VkFormatR8G8B8A8Unorm:
		channels = 4
	case ktx2.VkFormatR8G8B8A8SRGB:
		channels, space = 4, SRGB
	default:
		return nil, Linear, 0, fmt.Errorf("texture: vkFormat %d is not an 8-bit unorm format", img.Format)
	}
	out := make([]*Image, len(img.Levels))
	for i, level := range img.Levels {
		decoded := NewImage(level.Width, level.Height)
		want := level.Width * level.Height * channels
		if len(level.Bytes) < want {
			return nil, space, channels, fmt.Errorf("texture: level %d holds %d bytes, want %d", i, len(level.Bytes), want)
		}
		for pixel := 0; pixel < level.Width*level.Height; pixel++ {
			src := pixel * channels
			dst := pixel * 4
			decoded.Pix[dst+3] = 1
			for c := 0; c < channels; c++ {
				code := level.Bytes[src+c]
				if space == SRGB && c < 3 {
					decoded.Pix[dst+c] = srgbDecodeLUT[code]
					continue
				}
				decoded.Pix[dst+c] = float32(code) / 255
			}
		}
		out[i] = decoded
	}
	return out, space, channels, nil
}
