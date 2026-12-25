package bundle

import (
	"fmt"
	"strings"

	"m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/render/gpu"
)

// LoadKTX2Texture parses data as a KTX2 container, creates a matching GPU
// texture, and uploads every provided mip level. Returns the texture +
// default view, ready to bind into a material group.
func (r *Renderer) LoadKTX2Texture(data []byte) (*textureResources, error) {
	img, err := ktx2.Parse(data)
	if err != nil {
		return nil, fmt.Errorf("bundle.LoadKTX2Texture: parse: %w", err)
	}
	gpuFormat := ktx2FormatToGPU(img.Format)
	if gpuFormat == gpu.FormatUndefined {
		switch img.Format {
		case ktx2.VkFormatR16Sfloat, ktx2.VkFormatR32Sfloat, ktx2.VkFormatR32G32Sfloat, ktx2.VkFormatR32G32B32A32Sfloat:
			return nil, fmt.Errorf("bundle.LoadKTX2Texture: unsupported floating-point precision VkFormat %d (supported float formats: RGBA16F, RG16F)", img.Format)
		}
		return nil, fmt.Errorf("bundle.LoadKTX2Texture: unmapped VkFormat %d", img.Format)
	}
	if err := checkKTX2(img); err != nil {
		return nil, err
	}

	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width:              img.Width,
		Height:             img.Height,
		DepthOrArrayLayers: ktx2DepthOrArrayLayers(img),
		Dimension:          ktx2TextureDimension(img),
		Format:             gpuFormat,
		Usage:              gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst,
		MipLevelCount:      max(1, len(img.Levels)),
		Label:              "bundle.ktx2",
	})
	if err != nil {
		return nil, fmt.Errorf("bundle.LoadKTX2Texture: create texture: %w", err)
	}

	for level, mip := range img.Levels {
		rowPitch := mip.RowPitch(img.Format)
		rowsPerImage := mip.BlockRows(img.Format)
		if rowPitch <= 0 || rowsPerImage <= 0 {
			tex.Destroy()
			return nil, fmt.Errorf("bundle.LoadKTX2Texture: unsupported upload layout for VkFormat %d", img.Format)
		}
		sliceBytes := rowPitch * rowsPerImage
		slices := max(1, mip.Depth) * max(1, mip.Layers) * max(1, mip.Faces)
		if len(mip.Bytes) < sliceBytes*slices {
			tex.Destroy()
			return nil, fmt.Errorf("bundle.LoadKTX2Texture: level %d has %d bytes, need at least %d",
				level, len(mip.Bytes), sliceBytes*slices)
		}
		for slice := 0; slice < slices; slice++ {
			off := slice * sliceBytes
			if img.Format == ktx2.VkFormatR16G16Sfloat {
				expanded := expandRG16FSliceToRGBA16F(mip.Bytes[off:off+sliceBytes], mip.Width, mip.Height, rowPitch)
				r.device.Queue().WriteTextureLevelLayer(
					tex,
					level,
					slice,
					expanded,
					mip.Width*8,
					mip.Height,
					mip.Width,
					mip.Height,
				)
			} else {
				r.device.Queue().WriteTextureLevelLayer(
					tex,
					level,
					slice,
					mip.Bytes[off:off+sliceBytes],
					rowPitch,
					rowsPerImage,
					mip.Width,
					mip.Height,
				)
			}
		}
	}

	viewDesc := ktx2TextureViewDesc(img, gpuFormat)
	return &textureResources{tex: tex, view: tex.CreateViewDesc(viewDesc), viewDimension: viewDesc.Dimension, format: gpuFormat, mipLevelCount: max(1, len(img.Levels))}, nil
}

// RegisterKTX2Texture loads a KTX2 payload and caches it under key for later
// material or environment-map lookup. Cubemap KTX2 assets can then be selected
// by RenderEnvironment.EnvMap.
func (r *Renderer) RegisterKTX2Texture(key string, data []byte) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return fmt.Errorf("bundle.RegisterKTX2Texture: key is required")
	}
	res, err := r.LoadKTX2Texture(data)
	if err != nil {
		return err
	}
	r.evictTextureCacheEntries(key)
	r.textureCache[key] = res
	r.invalidateMaterialCacheForTexture(key)
	return nil
}

// KTX2UploadFormat reports the GPU format this loader uploads one KTX2
// VkFormat as. The second value is false when the loader cannot upload it.
//
// The function exists so a producer can prove it emits nothing this loader
// rejects. The asset pipeline used to emit r8unorm containers that the loader
// refused, and nothing noticed, because the two lists lived in two packages
// with no test across them. TestEveryEmittedFormatUploads in
// assetpipe/texture now closes that gap.
func KTX2UploadFormat(vkFormat int) (gpu.TextureFormat, bool) {
	format := ktx2FormatToGPU(vkFormat)
	return format, format != gpu.FormatUndefined
}

// ktx2FormatToGPU maps parsed KTX2 VkFormat values to gpu.TextureFormat.
// Unknown formats return FormatUndefined so the loader fails with a clear
// error rather than creating a texture in the wrong format.
func ktx2FormatToGPU(vk int) gpu.TextureFormat {
	switch vk {
	case ktx2.VkFormatR8G8B8A8Unorm:
		return gpu.FormatRGBA8Unorm
	case ktx2.VkFormatR8G8B8A8SRGB:
		return gpu.FormatRGBA8UnormSRGB
	case ktx2.VkFormatB8G8R8A8Unorm:
		return gpu.FormatBGRA8Unorm
	case ktx2.VkFormatB8G8R8A8SRGB:
		return gpu.FormatBGRA8UnormSRGB
	// The texture pipeline has emitted r8unorm and rg8unorm containers since it
	// learned to prune a constant alpha channel. This loader could not upload
	// them, so the native renderer failed on a file the build produced.
	// TestEveryPipelineFormatUploads now covers the whole emitted set.
	case ktx2.VkFormatR8Unorm:
		return gpu.FormatR8Unorm
	case ktx2.VkFormatR8G8Unorm:
		return gpu.FormatRG8Unorm
	// BC1 without alpha and BC1 with one alpha bit share one WebGPU format.
	// An opaque BC1 payload decodes the same either way, because the encoder
	// never emits the transparent index.
	case ktx2.VkFormatBC1RGBUnormBlock, ktx2.VkFormatBC1RGBAUnormBlock:
		return gpu.FormatBC1RGBAUnorm
	case ktx2.VkFormatBC1RGBSRGBBlock, ktx2.VkFormatBC1RGBASRGBBlock:
		return gpu.FormatBC1RGBAUnormSRGB
	case ktx2.VkFormatBC3UnormBlock:
		return gpu.FormatBC3RGBAUnorm
	case ktx2.VkFormatBC3SRGBBlock:
		return gpu.FormatBC3RGBAUnormSRGB
	case ktx2.VkFormatBC4UnormBlock:
		return gpu.FormatBC4RUnorm
	case ktx2.VkFormatBC5UnormBlock:
		return gpu.FormatBC5RGUnorm
	case ktx2.VkFormatBC7UnormBlock:
		return gpu.FormatBC7RGBAUnorm
	case ktx2.VkFormatBC7SRGBBlock:
		return gpu.FormatBC7RGBAUnormSRGB
	case ktx2.VkFormatASTC4x4UnormBlock:
		return gpu.FormatASTC4x4Unorm
	case ktx2.VkFormatASTC4x4SRGBBlock:
		return gpu.FormatASTC4x4UnormSRGB
	case ktx2.VkFormatASTC6x6UnormBlock:
		return gpu.FormatASTC6x6Unorm
	case ktx2.VkFormatASTC6x6SRGBBlock:
		return gpu.FormatASTC6x6UnormSRGB
	case ktx2.VkFormatASTC8x8UnormBlock:
		return gpu.FormatASTC8x8Unorm
	case ktx2.VkFormatASTC8x8SRGBBlock:
		return gpu.FormatASTC8x8UnormSRGB
	case ktx2.VkFormatETC2R8G8B8UnormBlock:
		return gpu.FormatETC2RGB8Unorm
	case ktx2.VkFormatETC2R8G8B8SRGBBlock:
		return gpu.FormatETC2RGB8UnormSRGB
	case ktx2.VkFormatETC2R8G8B8A8UnormBlock:
		return gpu.FormatETC2RGBA8Unorm
	case ktx2.VkFormatETC2R8G8B8A8SRGBBlock:
		return gpu.FormatETC2RGBA8UnormSRGB
	case ktx2.VkFormatR16G16B16A16Sfloat, ktx2.VkFormatR16G16Sfloat:
		return gpu.FormatRGBA16Float
	}
	return gpu.FormatUndefined
}

func ktx2TextureDimension(img *ktx2.Image) gpu.TextureDimension {
	if img != nil && img.Depth > 1 {
		return gpu.TextureDimension3D
	}
	return gpu.TextureDimension2D
}

// checkKTX2 compares the sizes that the file declares with the data it holds.
func checkKTX2(img *ktx2.Image) error {
	if img.Width <= 0 || img.Height <= 0 || len(img.Levels) == 0 {
		return fmt.Errorf("bundle.LoadKTX2Texture: invalid texture geometry %dx%d with %d levels", img.Width, img.Height, len(img.Levels))
	}
	if img.Faces != 1 && img.Faces != 6 {
		return fmt.Errorf("bundle.LoadKTX2Texture: invalid face count %d, want 1 or 6", img.Faces)
	}
	if img.Faces == 6 {
		if img.Width != img.Height {
			return fmt.Errorf("bundle.LoadKTX2Texture: cubemap faces must be square, got %dx%d", img.Width, img.Height)
		}
		if img.Depth > 1 {
			return fmt.Errorf("bundle.LoadKTX2Texture: 3D cubemaps are not supported, depth %d", img.Depth)
		}
	}
	maxMips := ktx2MaxMipLevels(img.Width, img.Height, max(1, img.Depth))
	if len(img.Levels) > maxMips {
		return fmt.Errorf("bundle.LoadKTX2Texture: %d mip levels exceed maximum %d for %dx%dx%d", len(img.Levels), maxMips, img.Width, img.Height, max(1, img.Depth))
	}
	// Preflight every level before allocating GPU storage: a container
	// declaring a large image with a short payload must fail here, not
	// after CreateTexture has allocated backing storage from the
	// declared dimensions. Size products use uint64 with overflow
	// checks so a hostile header cannot wrap them.
	for level, mip := range img.Levels {
		wantW, wantH := ktx2MipExtent(img.Width, level), ktx2MipExtent(img.Height, level)
		if mip.Width != wantW || mip.Height != wantH {
			return fmt.Errorf("bundle.LoadKTX2Texture: mip level %d dimensions %dx%d do not match expected %dx%d", level, mip.Width, mip.Height, wantW, wantH)
		}
		rowPitch := mip.RowPitch(img.Format)
		rowsPerImage := mip.BlockRows(img.Format)
		if rowPitch <= 0 || rowsPerImage <= 0 {
			return fmt.Errorf("bundle.LoadKTX2Texture: unsupported upload layout for VkFormat %d", img.Format)
		}
		sliceBytes, ok := checkedMul64(uint64(rowPitch), uint64(rowsPerImage))
		if !ok {
			return fmt.Errorf("bundle.LoadKTX2Texture: level %d size overflow", level)
		}
		need, ok2 := checkedMul64(sliceBytes, checkedMul3(uint64(max(1, mip.Depth)), uint64(max(1, mip.Layers)), uint64(max(1, mip.Faces))))
		if !ok2 || need > uint64(len(mip.Bytes)) {
			return fmt.Errorf("bundle.LoadKTX2Texture: level %d has %d bytes, need at least %d",
				level, len(mip.Bytes), need)
		}
	}
	return nil
}

func ktx2DepthOrArrayLayers(img *ktx2.Image) int {
	if img == nil {
		return 1
	}
	if img.Depth > 1 {
		return img.Depth
	}
	return max(1, img.Layers) * max(1, img.Faces)
}

func ktx2TextureViewDesc(img *ktx2.Image, format gpu.TextureFormat) gpu.TextureViewDesc {
	if img == nil {
		return gpu.TextureViewDesc{Format: format}
	}
	desc := gpu.TextureViewDesc{
		Format:        format,
		MipLevelCount: max(1, len(img.Levels)),
	}
	switch {
	case img.Depth > 1:
		desc.Dimension = gpu.TextureViewDimension3D
	case img.Faces == 6 && img.Layers > 1:
		desc.Dimension = gpu.TextureViewDimensionCubeArray
		desc.ArrayLayerCount = img.Faces * img.Layers
	case img.Faces == 6:
		desc.Dimension = gpu.TextureViewDimensionCube
		desc.ArrayLayerCount = img.Faces
	case img.Layers > 1:
		desc.Dimension = gpu.TextureViewDimension2DArray
		desc.ArrayLayerCount = img.Layers
	}
	return desc
}

func checkedMul64(a, b uint64) (uint64, bool) {
	if a != 0 && b > ^uint64(0)/a {
		return 0, false
	}
	return a * b, true
}

func checkedMul3(a, b, c uint64) uint64 {
	ab, ok := checkedMul64(a, b)
	if !ok {
		return ^uint64(0)
	}
	abc, ok := checkedMul64(ab, c)
	if !ok {
		return ^uint64(0)
	}
	return abc
}

// expandRG16FSliceToRGBA16F expands one RG16F slice (R+G, 4 bytes per texel)
// to RGBA16F (8 bytes per texel), writing B=0.0 and A=1.0 in binary16.
func expandRG16FSliceToRGBA16F(src []byte, width, height, rowPitch int) []byte {
	if width <= 0 || height <= 0 {
		return nil
	}
	dst := make([]byte, width*height*8)
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			srcOff := y*rowPitch + x*4
			dstOff := (y*width + x) * 8
			copy(dst[dstOff:dstOff+4], src[srcOff:srcOff+4])
			dst[dstOff+4] = 0x00
			dst[dstOff+5] = 0x00
			dst[dstOff+6] = 0x00
			dst[dstOff+7] = 0x3c
		}
	}
	return dst
}

func ktx2MipExtent(size, level int) int {
	extent := size
	for i := 0; i < level && extent > 1; i++ {
		extent >>= 1
	}
	if extent < 1 {
		return 1
	}
	return extent
}

func ktx2MaxMipLevels(width, height, depth int) int {
	maxDim := max(width, max(height, depth))
	if maxDim < 1 {
		return 1
	}
	count := 1
	for maxDim > 1 {
		maxDim >>= 1
		count++
	}
	return count
}
