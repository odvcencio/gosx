package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"

	"m31labs.dev/gosx/assetpipe/texture"
)

const (
	detailPreviewName    = "stone-detail-v1-bc7-preview.ktx2"
	detailRefinementName = "stone-detail-v1-bc7-refinement.ktx2"
	detailPreviewMip     = 2
)

// compressTerrainDetail encodes the authored mip samples as linear BC7.
// Each file contains a disjoint part of the same mip chain.
func compressTerrainDetail(output string) error {
	raw, err := os.ReadFile(filepath.Join(output, detailName))
	if err != nil {
		return err
	}
	mips, space, channels, err := texture.DecodeKTX2(raw)
	if err != nil {
		return err
	}
	if space != texture.Linear || channels != 4 || len(mips) != texture.MipLevelCount(detailWidth, detailWidth) ||
		mips[0].Width != detailWidth || mips[0].Height != detailWidth {
		return fmt.Errorf("%s needs a full %dx%d linear RGBA mip chain", detailName, detailWidth, detailWidth)
	}
	codec, ok := texture.BlockCodecFor("bc7-rgba-unorm")
	if !ok {
		return fmt.Errorf("linear BC7 codec is unavailable")
	}
	blocks := make([][]byte, len(mips))
	chain := sha256.New()
	for i, mip := range mips {
		blocks[i], err = codec.Encode(mip, texture.BlockQualityBest)
		if err != nil {
			return fmt.Errorf("encode BC7 detail mip %d: %w", i, err)
		}
		_, _ = chain.Write(blocks[i])
	}
	options := texture.BlockEncodeOptions{KeyValues: map[string]string{
		"GoSXMipChain":   fmt.Sprintf("%x", chain.Sum(nil)),
		"KTXorientation": "rd",
	}}
	preview, err := texture.EncodeBlockKTX2(codec, mips[detailPreviewMip:], blocks[detailPreviewMip:], options)
	if err != nil {
		return err
	}
	refinement, err := texture.EncodeBlockKTX2(codec, mips[:detailPreviewMip], blocks[:detailPreviewMip], options)
	if err != nil {
		return err
	}
	if err := writeDetailAsset(output, detailRefinementName, refinement); err != nil {
		return err
	}
	if err := writeDetailAsset(output, detailPreviewName, preview); err != nil {
		return err
	}
	fmt.Printf("BC7 detail: %d preview bytes, %d refinement bytes, %d mips\n", len(preview), len(refinement), len(mips))
	return nil
}
