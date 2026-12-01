package texture

// This file is the only place in package texture that imports
// assetpipe/texture/etc2.

import (
	"fmt"

	"m31labs.dev/gosx/assetpipe/texture/etc2"
	"m31labs.dev/gosx/render/bundle/ktx2"
)

func init() {
	RegisterBlockCodec(BlockCodec{
		ID:          "etc2-rgb8unorm-srgb",
		Format:      "etc2-rgb8unorm-srgb",
		VkFormat:    ktx2.VkFormatETC2R8G8B8SRGBBlock,
		ColorSpace:  SRGB,
		BlockWidth:  4,
		BlockHeight: 4,
		BlockBytes:  8,
		Roles:       []Role{RoleBaseColor, RoleEmissive},
		NeedsAlpha:  false,
		Encode: func(level *Image, quality BlockQuality) ([]byte, error) {
			return etc2.Encode(etc2Source(level), etc2.Options{
				Format:  etc2.FormatRGB8,
				Space:   etc2.SRGB,
				Quality: etc2Quality(quality),
				Workers: -1,
			})
		},
	})
	RegisterBlockCodec(BlockCodec{
		ID:          "etc2-rgb8unorm",
		Format:      "etc2-rgb8unorm",
		VkFormat:    ktx2.VkFormatETC2R8G8B8UnormBlock,
		ColorSpace:  Linear,
		BlockWidth:  4,
		BlockHeight: 4,
		BlockBytes:  8,
		Roles:       []Role{RolePacked},
		NeedsAlpha:  false,
		Encode: func(level *Image, quality BlockQuality) ([]byte, error) {
			return etc2.Encode(etc2Source(level), etc2.Options{
				Format:  etc2.FormatRGB8,
				Space:   etc2.Linear,
				Quality: etc2Quality(quality),
				Workers: -1,
			})
		},
	})
	RegisterBlockCodec(BlockCodec{
		ID:          "etc2-rgba8unorm-srgb",
		Format:      "etc2-rgba8unorm-srgb",
		VkFormat:    ktx2.VkFormatETC2R8G8B8A8SRGBBlock,
		ColorSpace:  SRGB,
		BlockWidth:  4,
		BlockHeight: 4,
		BlockBytes:  16,
		Roles:       []Role{RoleBaseColor, RoleEmissive},
		NeedsAlpha:  true,
		Encode: func(level *Image, quality BlockQuality) ([]byte, error) {
			return etc2.Encode(etc2Source(level), etc2.Options{
				Format:  etc2.FormatRGBA8,
				Space:   etc2.SRGB,
				Quality: etc2Quality(quality),
				Workers: -1,
			})
		},
	})
	RegisterBlockCodec(BlockCodec{
		ID:          "etc2-rgba8unorm",
		Format:      "etc2-rgba8unorm",
		VkFormat:    ktx2.VkFormatETC2R8G8B8A8UnormBlock,
		ColorSpace:  Linear,
		BlockWidth:  4,
		BlockHeight: 4,
		BlockBytes:  16,
		Roles:       []Role{RolePacked},
		NeedsAlpha:  true,
		Encode: func(level *Image, quality BlockQuality) ([]byte, error) {
			return etc2.Encode(etc2Source(level), etc2.Options{
				Format:  etc2.FormatRGBA8,
				Space:   etc2.Linear,
				Quality: etc2Quality(quality),
				Workers: -1,
			})
		},
	})
}

func etc2Source(level *Image) etc2.Source {
	if level == nil {
		return etc2.Source{}
	}
	return etc2.Source{Width: level.Width, Height: level.Height, Pix: level.Pix}
}

func etc2Quality(q BlockQuality) etc2.Quality {
	switch q {
	case BlockQualityFast:
		return etc2.QualityFast
	case BlockQualityBest:
		return etc2.QualityBest
	}
	return etc2.QualityBalanced
}

// ETC2MipChainBytes reports the GPU bytes of one mip chain through package etc2.
func ETC2MipChainBytes(id string, width, height int) (int, error) {
	switch id {
	case "etc2-rgb8unorm", "etc2-rgb8unorm-srgb":
		return etc2.MipChainBytes(etc2.FormatRGB8, width, height), nil
	case "etc2-rgba8unorm", "etc2-rgba8unorm-srgb":
		return etc2.MipChainBytes(etc2.FormatRGBA8, width, height), nil
	}
	return 0, fmt.Errorf("%w: %q is not an etc2 codec", ErrShape, id)
}

func decodeETC2Stored(id string, payload []byte, width, height int) ([]byte, error) {
	switch id {
	case "etc2-rgb8unorm", "etc2-rgb8unorm-srgb":
		return etc2.DecodeStoredCodes(payload, width, height, etc2.FormatRGB8)
	case "etc2-rgba8unorm", "etc2-rgba8unorm-srgb":
		return etc2.DecodeStoredCodes(payload, width, height, etc2.FormatRGBA8)
	}
	return nil, fmt.Errorf("%w: %q is not an etc2 codec", ErrShape, id)
}
