package metal

import (
	"errors"
	"reflect"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func TestTextureFormatRoundTrip(t *testing.T) {
	formats := []gpu.TextureFormat{
		gpu.FormatR8Unorm, gpu.FormatRG8Unorm, gpu.FormatR32Uint,
		gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB, gpu.FormatBGRA8Unorm,
		gpu.FormatBGRA8UnormSRGB, gpu.FormatRGB10A2Unorm, gpu.FormatRGB9E5Ufloat,
		gpu.FormatRGBA16Float, gpu.FormatRGBA32Float, gpu.FormatBC1RGBAUnorm,
		gpu.FormatBC1RGBAUnormSRGB, gpu.FormatBC3RGBAUnorm, gpu.FormatBC3RGBAUnormSRGB,
		gpu.FormatBC4RUnorm, gpu.FormatBC5RGUnorm, gpu.FormatBC7RGBAUnorm,
		gpu.FormatBC7RGBAUnormSRGB, gpu.FormatASTC4x4Unorm, gpu.FormatASTC4x4UnormSRGB,
		gpu.FormatASTC6x6Unorm, gpu.FormatASTC6x6UnormSRGB, gpu.FormatASTC8x8Unorm,
		gpu.FormatASTC8x8UnormSRGB, gpu.FormatDepth16Unorm, gpu.FormatDepth32Float,
		gpu.FormatDepth24PlusStencil8,
	}
	seenMetal := map[uint64]bool{}
	for _, format := range formats {
		metalFormat, ok := ToMetalPixelFormat(format)
		if !ok {
			t.Fatalf("ToMetalPixelFormat(%v) not mapped", format)
		}
		if seenMetal[metalFormat] {
			t.Fatalf("duplicate Metal pixel format %d", metalFormat)
		}
		seenMetal[metalFormat] = true
		got, ok := FromMetalPixelFormat(metalFormat)
		if !ok || got != format {
			t.Fatalf("round-trip format %v = %v, %v", format, got, ok)
		}
	}
	if _, ok := ToMetalPixelFormat(gpu.FormatDepth24Plus); ok {
		t.Fatal("abstract depth24plus unexpectedly has a concrete Metal format")
	}
	if _, ok := FromMetalPixelFormat(0xffff); ok {
		t.Fatal("unknown Metal format was accepted")
	}
}

func TestUsageTranslation(t *testing.T) {
	textureUsage := gpu.TextureUsageCopySrc | gpu.TextureUsageCopyDst | gpu.TextureUsageTextureBinding | gpu.TextureUsageStorageBinding | gpu.TextureUsageRenderAttachment
	gotTextureUsage, err := ToMetalTextureUsage(textureUsage)
	if err != nil {
		t.Fatal(err)
	}
	wantTextureUsage := MetalTextureUsageShaderRead | MetalTextureUsageShaderWrite | MetalTextureUsageRenderTarget
	if gotTextureUsage != wantTextureUsage {
		t.Fatalf("ToMetalTextureUsage = %#x, want %#x", gotTextureUsage, wantTextureUsage)
	}
	if got, err := ToMetalTextureUsage(gpu.TextureUsageCopyDst); err != nil || got != 0 {
		t.Fatalf("copy-only texture usage = %#x, %v", got, err)
	}
	if _, err := ToMetalTextureUsage(gpu.TextureUsage(1 << 10)); err == nil {
		t.Fatal("unknown texture usage accepted")
	}

	allBufferUsage := gpu.BufferUsageVertex | gpu.BufferUsageIndex | gpu.BufferUsageUniform | gpu.BufferUsageStorage | gpu.BufferUsageCopyDst | gpu.BufferUsageCopySrc | gpu.BufferUsageIndirect
	gotBufferUsage, err := ToMetalBufferUsage(allBufferUsage)
	if err != nil {
		t.Fatal(err)
	}
	wantBufferUsage := MetalBufferVertex | MetalBufferIndex | MetalBufferUniform | MetalBufferStorage | MetalBufferCopyDst | MetalBufferCopySrc | MetalBufferIndirect
	if gotBufferUsage != wantBufferUsage {
		t.Fatalf("ToMetalBufferUsage = %#x, want %#x", gotBufferUsage, wantBufferUsage)
	}
	for _, usage := range []gpu.BufferUsage{
		gpu.BufferUsageMapRead | gpu.BufferUsageVertex,
		gpu.BufferUsageMapWrite | gpu.BufferUsageUniform,
		gpu.BufferUsage(1 << 20),
	} {
		if _, err := ToMetalBufferUsage(usage); err == nil {
			t.Errorf("invalid buffer usage %#x accepted", usage)
		}
	}
	if _, err := ToMetalBufferUsage(gpu.BufferUsageMapRead | gpu.BufferUsageCopyDst); err != nil {
		t.Fatalf("valid map-read usage rejected: %v", err)
	}
}

func TestDescriptorConversionsNormalizeDefaults(t *testing.T) {
	bufferDesc := gpu.BufferDesc{Size: 64, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "vertices"}
	wantBuffer := MetalBufferDescriptor{Length: 64, Usage: MetalBufferVertex | MetalBufferCopyDst, Label: "vertices"}
	buffer, err := ToMetalBufferDescriptor(bufferDesc)
	if err != nil || !reflect.DeepEqual(buffer, wantBuffer) {
		t.Fatalf("ToMetalBufferDescriptor = %+v, %v; want %+v", buffer, err, wantBuffer)
	}
	if _, err := ToMetalBufferDescriptor(gpu.BufferDesc{}); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("invalid buffer error = %v", err)
	}

	textureDesc := gpu.TextureDesc{Width: 8, Height: 4, Format: gpu.FormatBGRA8Unorm, Usage: gpu.TextureUsageTextureBinding}
	texture, err := ToMetalTextureDescriptor(textureDesc)
	if err != nil {
		t.Fatal(err)
	}
	wantTexture := MetalTextureDescriptor{
		Width: 8, Height: 4, DepthOrArrayLayers: 1, MipLevels: 1, SampleCount: 1,
		TextureType: MetalTextureType2D, PixelFormat: PixelFormatBGRA8Unorm,
		Usage: MetalTextureUsageShaderRead,
	}
	if !reflect.DeepEqual(texture, wantTexture) {
		t.Fatalf("ToMetalTextureDescriptor = %+v, want %+v", texture, wantTexture)
	}

	array, err := ToMetalTextureDescriptor(gpu.TextureDesc{
		Width: 8, Height: 8, DepthOrArrayLayers: 3, Dimension: gpu.TextureDimension2D,
		MipLevelCount: 4, SampleCount: 1, Format: gpu.FormatRGBA16Float,
	})
	if err != nil || array.TextureType != MetalTextureType2DArray || array.DepthOrArrayLayers != 3 || array.MipLevels != 4 {
		t.Fatalf("array descriptor = %+v, %v", array, err)
	}
	volume, err := ToMetalTextureDescriptor(gpu.TextureDesc{
		Width: 4, Height: 4, DepthOrArrayLayers: 4, Dimension: gpu.TextureDimension3D,
		Format: gpu.FormatRGBA8Unorm, SampleCount: 1,
	})
	if err != nil || volume.TextureType != MetalTextureType3D {
		t.Fatalf("3D descriptor = %+v, %v", volume, err)
	}
	for _, invalid := range []gpu.TextureDesc{
		{Width: 0, Height: 1, Format: gpu.FormatRGBA8Unorm},
		{Width: 1, Height: 1, Format: gpu.FormatUndefined},
		{Width: 4, Height: 4, Format: gpu.FormatRGBA8Unorm, MipLevelCount: 4},
		{Width: 4, Height: 4, Format: gpu.FormatRGBA8Unorm, SampleCount: 3},
		{Width: 4, Height: 4, Format: gpu.FormatRGBA8Unorm, SampleCount: 4, MipLevelCount: 2},
		{Width: 4, Height: 4, Format: gpu.FormatRGBA8Unorm, Dimension: gpu.TextureDimension(99)},
	} {
		if _, err := ToMetalTextureDescriptor(invalid); !errors.Is(err, gpu.ErrInvalidDesc) {
			t.Errorf("invalid texture descriptor %+v error = %v", invalid, err)
		}
	}
}

func TestTranslateFeaturesAndMeasuredCapabilities(t *testing.T) {
	features := TranslateMetalFeatures([]MetalFeature{FeatureTextureBC, FeatureShaderF16, FeatureTextureBC, "unknown"})
	if want := []string{string(FeatureShaderF16), string(FeatureTextureBC)}; !reflect.DeepEqual(features, want) {
		t.Fatalf("TranslateMetalFeatures = %v, want %v", features, want)
	}
	measured, err := CapabilitiesFromSnapshot(CapabilitySnapshot{
		AdapterName: "Apple GPU", Limits: map[string]uint64{"maxTextureDimension2D": 16384},
		Features:     []MetalFeature{FeatureShaderF16},
		PixelFormats: []uint64{PixelFormatRGBA16Float, PixelFormatBGRA8Unorm, PixelFormatBGRA8Unorm},
	})
	if err != nil {
		t.Fatal(err)
	}
	if measured.OS != "darwin" || measured.GraphicsBackend != "metal" || measured.PreferredSurfaceFormat != "bgra8unorm" {
		t.Fatalf("capability identity/preferred format = %+v", measured)
	}
	if want := []string{"bgra8unorm", "rgba16float"}; !reflect.DeepEqual(measured.Formats, want) {
		t.Fatalf("measured formats = %v, want %v", measured.Formats, want)
	}
	if measured.Limits["maxTextureDimension2D"] != 16384 {
		t.Fatalf("measured limit missing: %v", measured.Limits)
	}
	if _, err := CapabilitiesFromSnapshot(CapabilitySnapshot{AdapterName: "GPU", PixelFormats: []uint64{0xffff}}); err == nil {
		t.Fatal("snapshot with no measured supported formats succeeded")
	}
}

func TestValidateCommandStream(t *testing.T) {
	valid := []Command{
		{Kind: CommandBeginRenderPass},
		{Kind: CommandSetRenderPipeline},
		{Kind: CommandSetBindGroup, A: 0},
		{Kind: CommandDraw, A: 3, B: 1},
		{Kind: CommandDrawIndexed, A: 6, B: 1},
		{Kind: CommandEndRenderPass},
		{Kind: CommandCopy, A: 16, B: 4},
		{Kind: CommandBeginComputePass},
		{Kind: CommandSetComputePipeline},
		{Kind: CommandDispatch, A: 2, B: 3, C: 1},
		{Kind: CommandEndComputePass},
	}
	if err := ValidateCommandStream(valid); err != nil {
		t.Fatalf("valid stream rejected: %v", err)
	}
	for _, invalid := range [][]Command{
		{{Kind: CommandEndRenderPass}},
		{{Kind: CommandBeginRenderPass}, {Kind: CommandBeginComputePass}},
		{{Kind: CommandBeginRenderPass}, {Kind: CommandEndComputePass}},
		{{Kind: CommandDraw, A: 3, B: 1}},
		{{Kind: CommandBeginRenderPass}, {Kind: CommandDispatch, A: 1, B: 1, C: 1}, {Kind: CommandEndRenderPass}},
		{{Kind: CommandBeginComputePass}, {Kind: CommandDispatch, A: 1, B: 0, C: 1}, {Kind: CommandEndComputePass}},
		{{Kind: CommandSetBindGroup, A: -1}},
		{{Kind: CommandCopy, A: 1, B: 1}, {Kind: CommandBeginRenderPass}},
		{{Kind: CommandBeginRenderPass}},
		{{Kind: CommandKind(255)}},
	} {
		if err := ValidateCommandStream(invalid); err == nil {
			t.Errorf("invalid stream accepted: %+v", invalid)
		}
	}
}
