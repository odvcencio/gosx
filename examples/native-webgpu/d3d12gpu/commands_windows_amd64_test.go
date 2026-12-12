package d3d12gpu

import (
	"errors"
	"math"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

// TestWriteTextureLevelLayerRejectsOverflowingUpload pins the checked
// validation in WriteTextureLevelLayer: a two-row 1-pixel RGBA upload with
// bytesPerRow at MaxInt and only the first row present must record
// gpu.ErrInvalidDesc without panicking or touching the native queue. The
// texture and device are hand-built with nil native handles because the
// rejection must happen before any native call.
func TestWriteTextureLevelLayerRejectsOverflowingUpload(t *testing.T) {
	device := &Device{}
	q := queue{owner: device}
	tex := &texture{owner: device, desc: gpu.TextureDesc{
		Label: "overflow", Width: 1, Height: 2, DepthOrArrayLayers: 1,
		Format: gpu.FormatRGBA8Unorm,
	}}
	q.WriteTextureLevelLayer(tex, 0, 0, make([]byte, 4), math.MaxInt, 2, 1, 2)
	if err := device.Err(); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("device error = %v, want gpu.ErrInvalidDesc", err)
	}
	if len(q.textureUpload) != 0 {
		t.Fatalf("staging buffer was allocated for a rejected upload: %d bytes", len(q.textureUpload))
	}
}
