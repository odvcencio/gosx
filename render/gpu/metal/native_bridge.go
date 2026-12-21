// Package metal contains the platform-independent parts of the Metal bridge.
package metal

import (
	"fmt"
	"math/bits"
	"sort"

	"m31labs.dev/gosx/render/gpu"
)

// Metal pixel-format values from MTLPixelFormat. These are kept here so the
// descriptor bridge remains testable and usable without an Apple SDK.
const (
	PixelFormatInvalid        uint64 = 0
	PixelFormatR8Unorm        uint64 = 10
	PixelFormatRG8Unorm       uint64 = 30
	PixelFormatR32Uint        uint64 = 53
	PixelFormatRGBA8Unorm     uint64 = 70
	PixelFormatRGBA8UnormSRGB uint64 = 71
	PixelFormatBGRA8Unorm     uint64 = 80
	PixelFormatBGRA8UnormSRGB uint64 = 81
	PixelFormatRGB10A2Unorm   uint64 = 90
	PixelFormatRGB9E5Float    uint64 = 93
	PixelFormatRGBA16Float    uint64 = 115
	PixelFormatRGBA32Float    uint64 = 125
	PixelFormatBC1RGBA        uint64 = 130
	PixelFormatBC1RGBASRGB    uint64 = 131
	PixelFormatBC3RGBA        uint64 = 134
	PixelFormatBC3RGBASRGB    uint64 = 135
	PixelFormatBC4RUnorm      uint64 = 140
	PixelFormatBC5RGUnorm     uint64 = 142
	PixelFormatBC7RGBA        uint64 = 152
	PixelFormatBC7RGBASRGB    uint64 = 153
	PixelFormatASTC4x4        uint64 = 186
	PixelFormatASTC4x4SRGB    uint64 = 187
	PixelFormatASTC6x6        uint64 = 190
	PixelFormatASTC6x6SRGB    uint64 = 191
	PixelFormatASTC8x8        uint64 = 194
	PixelFormatASTC8x8SRGB    uint64 = 195
	PixelFormatDepth16Unorm   uint64 = 250
	PixelFormatDepth32Float   uint64 = 252
	PixelFormatDepth24Stencil uint64 = 255
)

var formatTable = [...]struct {
	gpu   gpu.TextureFormat
	metal uint64
}{
	{gpu.FormatR8Unorm, PixelFormatR8Unorm},
	{gpu.FormatRG8Unorm, PixelFormatRG8Unorm},
	{gpu.FormatR32Uint, PixelFormatR32Uint},
	{gpu.FormatRGBA8Unorm, PixelFormatRGBA8Unorm},
	{gpu.FormatRGBA8UnormSRGB, PixelFormatRGBA8UnormSRGB},
	{gpu.FormatBGRA8Unorm, PixelFormatBGRA8Unorm},
	{gpu.FormatBGRA8UnormSRGB, PixelFormatBGRA8UnormSRGB},
	{gpu.FormatRGB10A2Unorm, PixelFormatRGB10A2Unorm},
	{gpu.FormatRGB9E5Ufloat, PixelFormatRGB9E5Float},
	{gpu.FormatRGBA16Float, PixelFormatRGBA16Float},
	{gpu.FormatRGBA32Float, PixelFormatRGBA32Float},
	{gpu.FormatBC1RGBAUnorm, PixelFormatBC1RGBA},
	{gpu.FormatBC1RGBAUnormSRGB, PixelFormatBC1RGBASRGB},
	{gpu.FormatBC3RGBAUnorm, PixelFormatBC3RGBA},
	{gpu.FormatBC3RGBAUnormSRGB, PixelFormatBC3RGBASRGB},
	{gpu.FormatBC4RUnorm, PixelFormatBC4RUnorm},
	{gpu.FormatBC5RGUnorm, PixelFormatBC5RGUnorm},
	{gpu.FormatBC7RGBAUnorm, PixelFormatBC7RGBA},
	{gpu.FormatBC7RGBAUnormSRGB, PixelFormatBC7RGBASRGB},
	{gpu.FormatASTC4x4Unorm, PixelFormatASTC4x4},
	{gpu.FormatASTC4x4UnormSRGB, PixelFormatASTC4x4SRGB},
	{gpu.FormatASTC6x6Unorm, PixelFormatASTC6x6},
	{gpu.FormatASTC6x6UnormSRGB, PixelFormatASTC6x6SRGB},
	{gpu.FormatASTC8x8Unorm, PixelFormatASTC8x8},
	{gpu.FormatASTC8x8UnormSRGB, PixelFormatASTC8x8SRGB},
	{gpu.FormatDepth16Unorm, PixelFormatDepth16Unorm},
	{gpu.FormatDepth32Float, PixelFormatDepth32Float},
	{gpu.FormatDepth24PlusStencil8, PixelFormatDepth24Stencil},
}

// ToMetalPixelFormat translates the portable texture format to MTLPixelFormat.
// The bool is false for formats that have no desktop Metal equivalent.
func ToMetalPixelFormat(format gpu.TextureFormat) (uint64, bool) {
	for _, entry := range formatTable {
		if entry.gpu == format {
			return entry.metal, true
		}
	}
	return PixelFormatInvalid, false
}

// FromMetalPixelFormat translates a known MTLPixelFormat to its portable form.
func FromMetalPixelFormat(format uint64) (gpu.TextureFormat, bool) {
	for _, entry := range formatTable {
		if entry.metal == format {
			return entry.gpu, true
		}
	}
	return gpu.FormatUndefined, false
}

// Metal texture usage bits from MTLTextureUsage. Copy source/destination do not
// need Metal usage bits; blit encoding is permitted independently of this mask.
const (
	MetalTextureUsageShaderRead   uint64 = 1 << 0
	MetalTextureUsageShaderWrite  uint64 = 1 << 1
	MetalTextureUsageRenderTarget uint64 = 1 << 2
	MetalTextureUsagePixelView    uint64 = 1 << 4
)

// ToMetalTextureUsage returns Metal's usage mask. Unknown portable bits are
// rejected instead of being silently dropped.
func ToMetalTextureUsage(usage gpu.TextureUsage) (uint64, error) {
	const known = gpu.TextureUsageCopySrc | gpu.TextureUsageCopyDst | gpu.TextureUsageTextureBinding | gpu.TextureUsageStorageBinding | gpu.TextureUsageRenderAttachment
	if usage & ^known != 0 {
		return 0, fmt.Errorf("metal: unknown texture usage bits %#x", uint32(usage & ^known))
	}
	var result uint64
	if usage.Has(gpu.TextureUsageTextureBinding) {
		result |= MetalTextureUsageShaderRead
	}
	if usage.Has(gpu.TextureUsageStorageBinding) {
		result |= MetalTextureUsageShaderRead | MetalTextureUsageShaderWrite
	}
	if usage.Has(gpu.TextureUsageRenderAttachment) {
		result |= MetalTextureUsageRenderTarget
	}
	return result, nil
}

// Metal buffer usage is metadata, not MTLResourceOptions: Metal buffers may be
// used by any encoder. Keep a stable mask for descriptor validation and bridge
// serialization. CPU mapping selects shared storage in the native layer.
type MetalBufferUsage uint32

const (
	MetalBufferVertex MetalBufferUsage = 1 << iota
	MetalBufferIndex
	MetalBufferUniform
	MetalBufferStorage
	MetalBufferCopyDst
	MetalBufferCopySrc
	MetalBufferIndirect
	MetalBufferMapRead
	MetalBufferMapWrite
)

// ToMetalBufferUsage translates GPU usage bits and applies WebGPU mapping
// constraints. No unknown usage can accidentally become a broader Metal use.
func ToMetalBufferUsage(usage gpu.BufferUsage) (MetalBufferUsage, error) {
	const known = gpu.BufferUsageVertex | gpu.BufferUsageIndex | gpu.BufferUsageUniform | gpu.BufferUsageStorage | gpu.BufferUsageCopyDst | gpu.BufferUsageCopySrc | gpu.BufferUsageIndirect | gpu.BufferUsageMapRead | gpu.BufferUsageMapWrite
	if usage & ^known != 0 {
		return 0, fmt.Errorf("metal: unknown buffer usage bits %#x", uint32(usage & ^known))
	}
	if usage&gpu.BufferUsageMapRead != 0 && usage&^(gpu.BufferUsageMapRead|gpu.BufferUsageCopyDst) != 0 {
		return 0, fmt.Errorf("metal: map-read buffers may only also have copy-dst usage")
	}
	if usage&gpu.BufferUsageMapWrite != 0 && usage&^(gpu.BufferUsageMapWrite|gpu.BufferUsageCopySrc) != 0 {
		return 0, fmt.Errorf("metal: map-write buffers may only also have copy-src usage")
	}
	var result MetalBufferUsage
	pairs := []struct {
		from gpu.BufferUsage
		to   MetalBufferUsage
	}{
		{gpu.BufferUsageVertex, MetalBufferVertex}, {gpu.BufferUsageIndex, MetalBufferIndex},
		{gpu.BufferUsageUniform, MetalBufferUniform}, {gpu.BufferUsageStorage, MetalBufferStorage},
		{gpu.BufferUsageCopyDst, MetalBufferCopyDst}, {gpu.BufferUsageCopySrc, MetalBufferCopySrc},
		{gpu.BufferUsageIndirect, MetalBufferIndirect}, {gpu.BufferUsageMapRead, MetalBufferMapRead},
		{gpu.BufferUsageMapWrite, MetalBufferMapWrite},
	}
	for _, pair := range pairs {
		if usage&pair.from != 0 {
			result |= pair.to
		}
	}
	return result, nil
}

// MetalBufferDescriptor is the deterministic, SDK-independent representation
// used to build an MTLBuffer descriptor/call.
type MetalBufferDescriptor struct {
	Length int
	Usage  MetalBufferUsage
	Label  string
}

// ToMetalBufferDescriptor validates and converts a GPU buffer descriptor.
func ToMetalBufferDescriptor(desc gpu.BufferDesc) (MetalBufferDescriptor, error) {
	if desc.Size <= 0 {
		return MetalBufferDescriptor{}, fmt.Errorf("metal: %w: buffer size must be positive", gpu.ErrInvalidDesc)
	}
	usage, err := ToMetalBufferUsage(desc.Usage)
	if err != nil {
		return MetalBufferDescriptor{}, fmt.Errorf("metal: %w: %v", gpu.ErrInvalidDesc, err)
	}
	return MetalBufferDescriptor{Length: desc.Size, Usage: usage, Label: desc.Label}, nil
}

const (
	MetalTextureType2D      uint64 = 2
	MetalTextureType2DArray uint64 = 3
	MetalTextureType3D      uint64 = 7
)

// MetalTextureDescriptor is the deterministic, SDK-independent representation
// of the relevant MTLTextureDescriptor properties.
type MetalTextureDescriptor struct {
	Width, Height, DepthOrArrayLayers int
	MipLevels, SampleCount            int
	TextureType                       uint64
	PixelFormat                       uint64
	Usage                             uint64
	Label                             string
}

// ToMetalTextureDescriptor validates and converts a texture descriptor. All
// zero-valued defaults are normalized so equivalent input descriptors produce
// byte-for-byte equivalent values.
func ToMetalTextureDescriptor(desc gpu.TextureDesc) (MetalTextureDescriptor, error) {
	invalid := func(reason string) (MetalTextureDescriptor, error) {
		return MetalTextureDescriptor{}, fmt.Errorf("metal: %w: %s", gpu.ErrInvalidDesc, reason)
	}
	if desc.Width <= 0 || desc.Height <= 0 {
		return invalid("texture dimensions must be positive")
	}
	pixelFormat, ok := ToMetalPixelFormat(desc.Format)
	if !ok {
		return invalid(fmt.Sprintf("unsupported texture format %d", desc.Format))
	}
	usage, err := ToMetalTextureUsage(desc.Usage)
	if err != nil {
		return invalid(err.Error())
	}
	depth := desc.DepthOrArrayLayers
	if depth == 0 {
		depth = 1
	}
	if depth < 1 {
		return invalid("depth or array layer count must be positive")
	}
	mips := desc.MipLevelCount
	if mips == 0 {
		mips = 1
	}
	if mips < 1 || mips > bits.Len(uint(max(desc.Width, desc.Height, depth))) {
		return invalid("mip level count is outside the texture dimensions")
	}
	samples := desc.SampleCount
	if samples == 0 {
		samples = 1
	}
	if samples != 1 && samples != 2 && samples != 4 && samples != 8 {
		return invalid("sample count must be 1, 2, 4, or 8")
	}
	textureType := MetalTextureType2D
	switch desc.Dimension {
	case gpu.TextureDimensionUndefined, gpu.TextureDimension2D:
		if depth > 1 {
			textureType = MetalTextureType2DArray
		}
	case gpu.TextureDimension3D:
		textureType = MetalTextureType3D
	default:
		return invalid(fmt.Sprintf("unknown texture dimension %d", desc.Dimension))
	}
	if samples > 1 && (textureType != MetalTextureType2D || mips != 1) {
		return invalid("multisampled textures must be 2D and have one mip level")
	}
	return MetalTextureDescriptor{
		Width: desc.Width, Height: desc.Height, DepthOrArrayLayers: depth,
		MipLevels: mips, SampleCount: samples, TextureType: textureType,
		PixelFormat: pixelFormat, Usage: usage, Label: desc.Label,
	}, nil
}

// SelenaShaderStage identifies shader stages visible to a binding. Values are
// flags so one WGSL binding may be visible to multiple Metal stages.
type SelenaShaderStage uint8

const (
	SelenaStageVertex SelenaShaderStage = 1 << iota
	SelenaStageFragment
	SelenaStageCompute
)

// SelenaBindingKind identifies the Metal resource namespace used by a WGSL
// binding. Metal buffer, texture, and sampler indices are independent spaces.
type SelenaBindingKind uint8

const (
	SelenaBindingBuffer SelenaBindingKind = iota + 1
	SelenaBindingTexture
	SelenaBindingSampler
)

// SelenaBinding describes one WGSL-style group/binding slot and its visibility.
type SelenaBinding struct {
	Group      uint32
	Binding    uint32
	Kind       SelenaBindingKind
	Visibility SelenaShaderStage
}

// SelenaBindingSlot is the source key for a SelenaBinding.
type SelenaBindingSlot struct {
	Group   uint32
	Binding uint32
}

// SelenaMetalBinding is the Metal resource index assigned to a source slot.
type SelenaMetalBinding struct {
	Kind       SelenaBindingKind
	Index      uint32
	Visibility SelenaShaderStage
}

// SelenaMetalSlotMap holds deterministic, dense Metal indices keyed by source
// WGSL slots. Indices are allocated independently per resource kind, in sorted
// (group, binding) order, and are shared by all visible stages.
type SelenaMetalSlotMap struct {
	Slots        map[SelenaBindingSlot]SelenaMetalBinding
	BufferCount  uint32
	TextureCount uint32
	SamplerCount uint32
}

const (
	SelenaMetalMaxBufferSlots  = 31
	SelenaMetalMaxTextureSlots = 128
	SelenaMetalMaxSamplerSlots = 16
)

// MapSelenaBindingsToMetal assigns stable Metal buffer/texture/sampler indices
// to WGSL-style Selena bindings. Duplicate source slots, invalid kinds or stage
// visibility, and layouts exceeding Metal's per-resource index limits are
// rejected. The input is not modified.
func MapSelenaBindingsToMetal(bindings []SelenaBinding) (SelenaMetalSlotMap, error) {
	ordered := append([]SelenaBinding(nil), bindings...)
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].Group != ordered[j].Group {
			return ordered[i].Group < ordered[j].Group
		}
		return ordered[i].Binding < ordered[j].Binding
	})

	const allStages = SelenaStageVertex | SelenaStageFragment | SelenaStageCompute
	seen := make(map[SelenaBindingSlot]struct{}, len(ordered))
	result := SelenaMetalSlotMap{Slots: make(map[SelenaBindingSlot]SelenaMetalBinding, len(ordered))}
	for _, binding := range ordered {
		slot := SelenaBindingSlot{Group: binding.Group, Binding: binding.Binding}
		if _, exists := seen[slot]; exists {
			return SelenaMetalSlotMap{}, fmt.Errorf("metal: duplicate Selena binding slot (%d, %d)", slot.Group, slot.Binding)
		}
		seen[slot] = struct{}{}
		if binding.Visibility == 0 || binding.Visibility&^allStages != 0 {
			return SelenaMetalSlotMap{}, fmt.Errorf("metal: invalid Selena stage visibility %#x for slot (%d, %d)", binding.Visibility, slot.Group, slot.Binding)
		}

		var index uint32
		switch binding.Kind {
		case SelenaBindingBuffer:
			index = result.BufferCount
			result.BufferCount++
		case SelenaBindingTexture:
			index = result.TextureCount
			result.TextureCount++
		case SelenaBindingSampler:
			index = result.SamplerCount
			result.SamplerCount++
		default:
			return SelenaMetalSlotMap{}, fmt.Errorf("metal: unknown Selena binding kind %d for slot (%d, %d)", binding.Kind, slot.Group, slot.Binding)
		}
		result.Slots[slot] = SelenaMetalBinding{Kind: binding.Kind, Index: index, Visibility: binding.Visibility}
	}
	if result.BufferCount > SelenaMetalMaxBufferSlots {
		return SelenaMetalSlotMap{}, fmt.Errorf("metal: Selena layout uses %d buffer slots; maximum is %d", result.BufferCount, SelenaMetalMaxBufferSlots)
	}
	if result.TextureCount > SelenaMetalMaxTextureSlots {
		return SelenaMetalSlotMap{}, fmt.Errorf("metal: Selena layout uses %d texture slots; maximum is %d", result.TextureCount, SelenaMetalMaxTextureSlots)
	}
	if result.SamplerCount > SelenaMetalMaxSamplerSlots {
		return SelenaMetalSlotMap{}, fmt.Errorf("metal: Selena layout uses %d sampler slots; maximum is %d", result.SamplerCount, SelenaMetalMaxSamplerSlots)
	}
	return result, nil
}

// MetalFeature is a symbolic capability from a measured native device query.
type MetalFeature string

const (
	FeatureShaderF16        MetalFeature = "shader-f16"
	FeatureTextureBC        MetalFeature = "texture-compression-bc"
	FeatureTextureASTC      MetalFeature = "texture-compression-astc"
	FeatureDepthClipControl MetalFeature = "depth-clip-control"
)

// TranslateMetalFeatures returns canonical, sorted capability names.
func TranslateMetalFeatures(features []MetalFeature) []string {
	seen := make(map[string]struct{}, len(features))
	result := make([]string, 0, len(features))
	for _, feature := range features {
		name := string(feature)
		switch feature {
		case FeatureShaderF16, FeatureTextureBC, FeatureTextureASTC, FeatureDepthClipControl:
		default:
			continue
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		result = append(result, name)
	}
	// The small fixed set is sorted without importing a platform-specific helper.
	for i := 1; i < len(result); i++ {
		for j := i; j > 0 && result[j] < result[j-1]; j-- {
			result[j], result[j-1] = result[j-1], result[j]
		}
	}
	return result
}

// CommandKind identifies one validated operation in a Metal command stream.
type CommandKind uint8

const (
	CommandBeginRenderPass CommandKind = iota + 1
	CommandEndRenderPass
	CommandBeginComputePass
	CommandEndComputePass
	CommandSetRenderPipeline
	CommandSetComputePipeline
	CommandSetBindGroup
	CommandDraw
	CommandDrawIndexed
	CommandDispatch
	CommandCopy
)

// Command is the portable structural form of an encoded GPU command. Integer
// fields carry the corresponding group/count/dimension values; resource handles
// are deliberately absent so the validator remains pure and deterministic.
type Command struct {
	Kind       CommandKind
	A, B, C, D int
}

// ValidateCommandStream rejects malformed nesting, invalid command ordering,
// negative group indices, and non-positive work counts before native encoding.
func ValidateCommandStream(commands []Command) error {
	const (
		noPass = iota
		renderPass
		computePass
	)
	pass := noPass
	for i, command := range commands {
		fail := func(reason string) error { return fmt.Errorf("metal: invalid command %d: %s", i, reason) }
		switch command.Kind {
		case CommandBeginRenderPass:
			if pass != noPass {
				return fail("passes cannot be nested")
			}
			pass = renderPass
		case CommandEndRenderPass:
			if pass != renderPass {
				return fail("render-pass end without matching begin")
			}
			pass = noPass
		case CommandBeginComputePass:
			if pass != noPass {
				return fail("passes cannot be nested")
			}
			pass = computePass
		case CommandEndComputePass:
			if pass != computePass {
				return fail("compute-pass end without matching begin")
			}
			pass = noPass
		case CommandSetRenderPipeline:
			if pass != renderPass {
				return fail("render pipeline outside render pass")
			}
		case CommandSetComputePipeline:
			if pass != computePass {
				return fail("compute pipeline outside compute pass")
			}
		case CommandSetBindGroup:
			if pass == noPass {
				return fail("bind group outside a pass")
			}
			if command.A < 0 {
				return fail("negative bind group index")
			}
		case CommandDraw:
			if pass != renderPass {
				return fail("draw outside render pass")
			}
			if command.A <= 0 || command.B <= 0 {
				return fail("draw vertex and instance counts must be positive")
			}
		case CommandDrawIndexed:
			if pass != renderPass {
				return fail("indexed draw outside render pass")
			}
			if command.A <= 0 || command.B <= 0 {
				return fail("draw index and instance counts must be positive")
			}
		case CommandDispatch:
			if pass != computePass {
				return fail("dispatch outside compute pass")
			}
			if command.A <= 0 || command.B <= 0 || command.C <= 0 {
				return fail("dispatch dimensions must be positive")
			}
		case CommandCopy:
			if pass != noPass {
				return fail("copy command inside a pass")
			}
			if command.A <= 0 || command.B <= 0 {
				return fail("copy dimensions must be positive")
			}
		default:
			return fail(fmt.Sprintf("unknown command kind %d", command.Kind))
		}
	}
	if pass != noPass {
		return fmt.Errorf("metal: invalid command stream: pass was not ended")
	}
	return nil
}

// CapabilitySnapshot contains measured results collected by a platform layer.
type CapabilitySnapshot struct {
	AdapterName  string
	Limits       map[string]uint64
	Features     []MetalFeature
	PixelFormats []uint64
}

// CapabilitiesFromSnapshot turns measured Metal values into the package's
// portable report. Unknown pixel formats are omitted, never assumed supported.
func CapabilitiesFromSnapshot(snapshot CapabilitySnapshot) (Capabilities, error) {
	if snapshot.AdapterName == "" {
		return Capabilities{}, fmt.Errorf("metal: measured adapter name is empty")
	}
	formats := make([]string, 0, len(snapshot.PixelFormats))
	seen := make(map[gpu.TextureFormat]bool, len(snapshot.PixelFormats))
	for _, value := range snapshot.PixelFormats {
		format, ok := FromMetalPixelFormat(value)
		if !ok || seen[format] {
			continue
		}
		seen[format] = true
		name := textureFormatName(format)
		if name != "" {
			formats = append(formats, name)
		}
	}
	if len(formats) == 0 {
		return Capabilities{}, fmt.Errorf("metal: no recognized supported pixel formats were measured")
	}
	preferred := ""
	for _, candidate := range []gpu.TextureFormat{gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB, gpu.FormatRGBA8Unorm} {
		if seen[candidate] {
			preferred = textureFormatName(candidate)
			break
		}
	}
	sort.Strings(formats)
	if preferred == "" {
		preferred = formats[0]
	}
	return Capabilities{
		OS: "darwin", GraphicsBackend: "metal", AdapterName: snapshot.AdapterName,
		PreferredSurfaceFormat: preferred, Limits: cloneMap(snapshot.Limits),
		Features: TranslateMetalFeatures(snapshot.Features), Formats: formats,
	}, nil
}

// The explicit interface helps catch additions to gpu.Device at compile time.
var _ gpu.TextureFormatSupporter = (*Device)(nil)
