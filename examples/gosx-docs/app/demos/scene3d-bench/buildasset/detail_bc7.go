package main

import (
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
	result, err := texture.BuildMipStream(mips, texture.MipStreamOptions{
		Codec:    "bc7-rgba-unorm",
		Quality:  texture.BlockQualityBest,
		SplitMip: detailPreviewMip,
	})
	if err != nil {
		return fmt.Errorf("encode BC7 detail mip stream: %w", err)
	}
	if err := writeDetailAsset(output, detailRefinementName, result.Refinement); err != nil {
		return err
	}
	if err := writeDetailAsset(output, detailPreviewName, result.Preview); err != nil {
		return err
	}
	fmt.Printf("BC7 detail: %d preview bytes, %d refinement bytes, %d mips\n", len(result.Preview), len(result.Refinement), result.MipCount)
	return nil
}
