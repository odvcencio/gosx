package native

import (
	"fmt"
	"runtime"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

// drawDepthLayersApart avoids a Metal fault on Intel Macs, seen on GitHub's
// virtual one: after drawing into the layers of a depth texture array, a shader
// that reads the array gets zeros or another layer's depth. It happens without
// GoGPU too. An array that is only filled by copies reads right. So
// CreateLayerView returns a view of a separate texture there, and each render
// pass that stores depth in one copies it into the array.
//
// It is a variable so that tests can run this path on every system.
var drawDepthLayersApart = runtime.GOOS == "darwin" && runtime.GOARCH == "amd64"

// depthLayer is the texture that stands in for one layer of a depth array.
type depthLayer struct {
	array  *texture
	layer  uint32
	native *wgpu.Texture
	view   *wgpu.TextureView
}

func (d *Device) needsDepthLayers(desc gpu.TextureDesc) bool {
	const drawnAndRead = gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding
	return drawDepthLayersApart && textureFormat(desc.Format) == gputypes.TextureFormatDepth32Float &&
		desc.Dimension != gpu.TextureDimension3D && desc.DepthOrArrayLayers > 1 &&
		desc.SampleCount <= 1 && desc.MipLevelCount <= 1 && desc.Usage&drawnAndRead == drawnAndRead
}

func (t *texture) depthLayerView(layer int) gpu.TextureView {
	if made := t.depthLayers[layer]; made != nil {
		return made.view
	}
	if layer < 0 || layer >= t.desc.DepthOrArrayLayers {
		t.owner.record(fmt.Errorf("layer %d of %q: %w", layer, t.desc.Label, gpu.ErrInvalidDesc))
		return nil
	}
	native, err := t.owner.device.CreateTexture(&wgpu.TextureDescriptor{
		Label: fmt.Sprintf("%s layer %d", t.desc.Label, layer), Size: extent(t.desc.Width, t.desc.Height, 1),
		Dimension: gputypes.TextureDimension2D, Format: textureFormat(t.desc.Format),
		Usage:       textureUsage(t.desc.Usage) | gputypes.TextureUsageCopySrc,
		SampleCount: 1, MipLevelCount: 1,
	})
	if err != nil {
		t.owner.record(fmt.Errorf("layer %d of %q: %w", layer, t.desc.Label, err))
		return nil
	}
	view, err := t.owner.device.CreateTextureView(native, nil)
	if err != nil {
		native.Release()
		t.owner.record(fmt.Errorf("view of layer %d of %q: %w", layer, t.desc.Label, err))
		return nil
	}
	made := &depthLayer{array: t, layer: uint32(layer), native: native, view: view}
	if t.depthLayers == nil {
		t.depthLayers = make(map[int]*depthLayer)
	}
	t.depthLayers[layer] = made
	if t.owner.depthLayers == nil {
		t.owner.depthLayers = make(map[*wgpu.TextureView]*depthLayer)
	}
	t.owner.depthLayers[view] = made
	return view
}

func (t *texture) destroyDepthLayers() {
	for _, made := range t.depthLayers {
		delete(t.owner.depthLayers, made.view)
		made.view.Release()
		made.native.Release()
	}
	t.depthLayers = nil
}

// copyInto records the copy that brings the array up to date.
func (l *depthLayer) copyInto(encoder *wgpu.CommandEncoder) {
	if l.array.native == nil {
		return
	}
	encoder.CopyTextureToTexture(l.native, l.array.native, []wgpu.TextureCopy{{
		Source:      wgpu.ImageCopyTexture{Texture: l.native},
		Destination: wgpu.ImageCopyTexture{Texture: l.array.native, Origin: wgpu.Origin3D{Z: l.layer}},
		Size:        extent(l.array.desc.Width, l.array.desc.Height, 1),
	}})
}
