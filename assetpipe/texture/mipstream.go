package texture

import (
	"crypto/sha256"
	"fmt"
	"maps"
)

// MipStreamOptions configures splitting a mip chain into a disjoint coarse
// preview KTX2 container and a fine refinement KTX2 container tied together
// by a shared GoSXMipChain SHA-256 hash.
type MipStreamOptions struct {
	Codec         string            // block codec name (default "bc7-rgba-unorm", or "bc7-rgba-unorm-srgb" for SRGB KTX2 inputs)
	Quality       BlockQuality      // encoder effort (default BlockQualityBalanced)
	SplitMip      int               // first mip index included in Preview (default 2, clamped to 1..len(mips)-1)
	Supercompress bool              // compress KTX2 payloads with zlib scheme 3
	KeyValues     map[string]string // extra container metadata; GoSXMipChain and default KTXorientation are applied
}

// MipStreamResult holds the encoded preview and refinement KTX2 containers
// along with metadata needed by callers and manifests.
type MipStreamResult struct {
	Preview       []byte
	Refinement    []byte
	ChainHash     string
	Codec         string
	SplitMip      int
	MipCount      int
	PreviewWidth  int
	PreviewHeight int
	FullWidth     int
	FullHeight    int
}

// BuildMipStream block-encodes a mip chain and splits it into two disjoint KTX2
// containers: Preview (coarse mips [SplitMip:]) and Refinement (fine mips [:SplitMip]).
func BuildMipStream(mips []*Image, opts MipStreamOptions) (MipStreamResult, error) {
	if len(mips) < 2 {
		return MipStreamResult{}, fmt.Errorf("%w: mip streaming requires at least 2 mip levels, got %d", ErrShape, len(mips))
	}
	for i, mip := range mips {
		if mip == nil || mip.Width <= 0 || mip.Height <= 0 {
			return MipStreamResult{}, fmt.Errorf("%w: mip level %d is empty", ErrShape, i)
		}
	}
	codecName := opts.Codec
	if codecName == "" {
		codecName = "bc7-rgba-unorm"
	}
	codec, ok := BlockCodecFor(codecName)
	if !ok {
		return MipStreamResult{}, fmt.Errorf("texture: block codec %q is unavailable", codecName)
	}
	bw, bh := codec.BlockWidth, codec.BlockHeight
	if bw <= 0 {
		bw = 4
	}
	if bh <= 0 {
		bh = 4
	}
	if mips[0].Width < bw || mips[0].Height < bh || mips[0].Width%bw != 0 || mips[0].Height%bh != 0 {
		return MipStreamResult{}, fmt.Errorf("%w: level 0 %dx%d must be a multiple of %dx%d blocks for mip streaming",
			ErrShape, mips[0].Width, mips[0].Height, bw, bh)
	}
	quality := opts.Quality
	if quality == 0 {
		quality = BlockQualityBalanced
	}
	split := opts.SplitMip
	if split <= 0 {
		split = 2
	}
	if split >= len(mips) {
		split = len(mips) - 1
	}
	for split >= 1 && (mips[split].Width < bw || mips[split].Height < bh || mips[split].Width%bw != 0 || mips[split].Height%bh != 0) {
		split--
	}
	if split < 1 {
		return MipStreamResult{}, fmt.Errorf("%w: no block-aligned preview mip level available (level 0 is %dx%d)",
			ErrShape, mips[0].Width, mips[0].Height)
	}

	blocks := make([][]byte, len(mips))
	chain := sha256.New()
	for i, mip := range mips {
		encoded, err := codec.Encode(mip, quality)
		if err != nil {
			return MipStreamResult{}, fmt.Errorf("encode %s mip %d: %w", codecName, i, err)
		}
		blocks[i] = encoded
		_, _ = chain.Write(encoded)
	}
	chainHash := fmt.Sprintf("%x", chain.Sum(nil))

	kv := make(map[string]string, len(opts.KeyValues)+2)
	maps.Copy(kv, opts.KeyValues)
	if _, ok := kv["KTXorientation"]; !ok {
		kv["KTXorientation"] = "rd"
	}
	kv["GoSXMipChain"] = chainHash

	blockOpts := BlockEncodeOptions{
		Supercompress: opts.Supercompress,
		KeyValues:     kv,
	}
	preview, err := EncodeBlockKTX2(codec, mips[split:], blocks[split:], blockOpts)
	if err != nil {
		return MipStreamResult{}, fmt.Errorf("encode mip stream preview: %w", err)
	}
	refinement, err := EncodeBlockKTX2(codec, mips[:split], blocks[:split], blockOpts)
	if err != nil {
		return MipStreamResult{}, fmt.Errorf("encode mip stream refinement: %w", err)
	}

	return MipStreamResult{
		Preview:       preview,
		Refinement:    refinement,
		ChainHash:     chainHash,
		Codec:         codecName,
		SplitMip:      split,
		MipCount:      len(mips),
		PreviewWidth:  mips[split].Width,
		PreviewHeight: mips[split].Height,
		FullWidth:     mips[0].Width,
		FullHeight:    mips[0].Height,
	}, nil
}

// BuildMipStreamFromKTX2 decodes an uncompressed KTX2 mip chain and splits it
// into a disjoint block-compressed preview + refinement KTX2 pair.
func BuildMipStreamFromKTX2(raw []byte, opts MipStreamOptions) (MipStreamResult, error) {
	mips, space, _, err := DecodeKTX2(raw)
	if err != nil {
		return MipStreamResult{}, err
	}
	if opts.Codec == "" {
		if space == SRGB {
			opts.Codec = "bc7-rgba-unorm-srgb"
		} else {
			opts.Codec = "bc7-rgba-unorm"
		}
	}
	return BuildMipStream(mips, opts)
}
