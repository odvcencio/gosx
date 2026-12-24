package native

import (
	"context"
	"fmt"
	"slices"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

type buffer struct {
	native *wgpu.Buffer
	desc   gpu.BufferDesc
}

func (d *Device) CreateBuffer(desc gpu.BufferDesc) (gpu.Buffer, error) {
	if desc.Size <= 0 {
		return nil, fmt.Errorf("buffer size %d: %w", desc.Size, gpu.ErrInvalidDesc)
	}
	native, err := d.device.CreateBuffer(&wgpu.BufferDescriptor{
		Label: desc.Label, Size: uint64(desc.Size), Usage: bufferUsage(desc.Usage),
	})
	if err != nil {
		return nil, err
	}
	return &buffer{native: native, desc: desc}, nil
}

func (b *buffer) Size() int { return b.desc.Size }

func (b *buffer) Usage() gpu.BufferUsage { return b.desc.Usage }

func (b *buffer) Destroy() {
	if b.native != nil {
		b.native.Release()
		b.native = nil
	}
}

func (b *buffer) ReadAsync(size int) ([]byte, error) {
	if size < 0 || size > b.desc.Size {
		return nil, fmt.Errorf("read %d bytes from %d-byte buffer: %w", size, b.desc.Size, gpu.ErrInvalidDesc)
	}
	if size == 0 {
		return []byte{}, nil
	}
	if err := b.native.Map(context.Background(), wgpu.MapModeRead, 0, uint64(size)); err != nil {
		return nil, err
	}
	defer b.native.Unmap()
	mapped, err := b.native.MappedRange(0, uint64(size))
	if err != nil {
		return nil, err
	}
	defer mapped.Release()
	return slices.Clone(mapped.Bytes()), nil
}

type texture struct {
	owner  *Device
	native *wgpu.Texture
	desc   gpu.TextureDesc
	views  map[gpu.TextureViewDesc]*wgpu.TextureView

	depthLayers map[int]*depthLayer
}

func (d *Device) SupportsTextureFormat(format gpu.TextureFormat) bool {
	// Open requests baseline device features. Optional BC,
	// ETC2, and ASTC formats must go through the existing fallback path.
	switch format {
	case gpu.FormatBC1RGBAUnorm, gpu.FormatBC1RGBAUnormSRGB,
		gpu.FormatBC3RGBAUnorm, gpu.FormatBC3RGBAUnormSRGB,
		gpu.FormatBC4RUnorm, gpu.FormatBC5RGUnorm,
		gpu.FormatBC7RGBAUnorm, gpu.FormatBC7RGBAUnormSRGB,
		gpu.FormatETC2RGB8Unorm, gpu.FormatETC2RGB8UnormSRGB,
		gpu.FormatETC2RGBA8Unorm, gpu.FormatETC2RGBA8UnormSRGB,
		gpu.FormatASTC4x4Unorm, gpu.FormatASTC4x4UnormSRGB,
		gpu.FormatASTC6x6Unorm, gpu.FormatASTC6x6UnormSRGB:
		return false
	default:
		return textureFormat(format) != gputypes.TextureFormatUndefined
	}
}

func (d *Device) CreateTexture(desc gpu.TextureDesc) (gpu.Texture, error) {
	if desc.Width <= 0 || desc.Height <= 0 || desc.DepthOrArrayLayers < 0 ||
		desc.SampleCount < 0 || desc.MipLevelCount < 0 {
		return nil, fmt.Errorf("texture %q dimensions, samples or levels: %w", desc.Label, gpu.ErrInvalidDesc)
	}
	if !d.SupportsTextureFormat(desc.Format) {
		return nil, fmt.Errorf("texture %q format %d: %w", desc.Label, desc.Format, gpu.ErrUnsupported)
	}
	dimension := gputypes.TextureDimension2D
	if desc.Dimension == gpu.TextureDimension3D {
		dimension = gputypes.TextureDimension3D
	}
	usage := textureUsage(desc.Usage)
	if d.needsDepthLayers(desc) {
		usage |= gputypes.TextureUsageCopyDst
	}
	native, err := d.device.CreateTexture(&wgpu.TextureDescriptor{
		Label: desc.Label, Size: extent(desc.Width, desc.Height, max(1, desc.DepthOrArrayLayers)),
		Dimension: dimension, Format: textureFormat(desc.Format), Usage: usage,
		SampleCount: uint32(max(1, desc.SampleCount)), MipLevelCount: uint32(max(1, desc.MipLevelCount)),
	})
	if err != nil {
		return nil, fmt.Errorf("texture %q: %w", desc.Label, err)
	}
	return &texture{owner: d, native: native, desc: desc}, nil
}

func (t *texture) Format() gpu.TextureFormat { return t.desc.Format }

func (t *texture) Width() int { return t.desc.Width }

func (t *texture) Height() int { return t.desc.Height }

func (t *texture) CreateView() gpu.TextureView { return t.CreateViewDesc(gpu.TextureViewDesc{}) }

func (t *texture) CreateLayerView(layer int) gpu.TextureView {
	if t.desc.DepthOrArrayLayers <= 1 {
		return t.CreateView()
	}
	if t.owner.needsDepthLayers(t.desc) {
		return t.depthLayerView(layer)
	}
	return t.CreateViewDesc(gpu.TextureViewDesc{
		Dimension: gpu.TextureViewDimension2D, BaseArrayLayer: layer, ArrayLayerCount: 1,
	})
}

func (t *texture) CreateViewDesc(desc gpu.TextureViewDesc) gpu.TextureView {
	if view := t.views[desc]; view != nil {
		return view
	}
	view, err := t.owner.device.CreateTextureView(t.native, &wgpu.TextureViewDescriptor{
		Label: desc.Label, Format: textureFormat(desc.Format), Dimension: viewDimensions[desc.Dimension],
		BaseMipLevel: uint32(desc.BaseMipLevel), MipLevelCount: uint32(desc.MipLevelCount),
		BaseArrayLayer: uint32(desc.BaseArrayLayer), ArrayLayerCount: uint32(desc.ArrayLayerCount),
	})
	if err != nil {
		t.owner.record(fmt.Errorf("view of %q: %w", t.desc.Label, err))
		return nil
	}
	if t.views == nil {
		t.views = make(map[gpu.TextureViewDesc]*wgpu.TextureView)
	}
	t.views[desc] = view
	return view
}

func (t *texture) Destroy() {
	t.destroyDepthLayers()
	for _, view := range t.views {
		view.Release()
	}
	t.views = nil
	if t.native != nil {
		t.native.Release()
		t.native = nil
	}
}

type sampler struct{ native *wgpu.Sampler }

func (s *sampler) Destroy() {
	if s.native != nil {
		s.native.Release()
		s.native = nil
	}
}

func (d *Device) CreateSampler(desc gpu.SamplerDesc) (gpu.Sampler, error) {
	nativeDesc := wgpu.SamplerDescriptor{
		Label: desc.Label, AddressModeU: addressModes[desc.AddressU], AddressModeV: addressModes[desc.AddressV],
		AddressModeW: addressModes[desc.AddressW], MagFilter: filterModes[desc.MagFilter],
		MinFilter: filterModes[desc.MinFilter], MipmapFilter: filterModes[desc.MipmapFilter],
		Anisotropy: uint16(desc.MaxAnisotropy),
	}
	if desc.Compare != gpu.CompareAlways {
		nativeDesc.Compare = compareFunctions[desc.Compare]
	}
	// GoGPU's Direct3D 12 backend does not select the anisotropic filter up to
	// v0.35.15, so textures stay softer there.
	native, err := d.device.CreateSampler(&nativeDesc)
	if err != nil {
		return nil, err
	}
	return &sampler{native: native}, nil
}

func extent(width, height, depth int) wgpu.Extent3D {
	return wgpu.Extent3D{Width: uint32(width), Height: uint32(height), DepthOrArrayLayers: uint32(depth)}
}
