//go:build js && wasm

package jsgpu

import (
	"syscall/js"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

// TestWrapDeviceRetainsCompressionFeatures proves a wrapped device keeps
// the compression features it was created with: WrapDevice used to
// initialize an empty feature map, so BC textures were rejected with
// ErrUnsupported even on a device that had the feature enabled.
func TestWrapDeviceRetainsCompressionFeatures(t *testing.T) {
	defer func() {
		if r := recover(); r != nil {
			t.Skipf("no usable JS navigator/global in this harness: %v", r)
		}
	}()

	features := js.Global().Get("Set").New(js.ValueOf("texture-compression-bc"))
	withBC := js.Global().Get("Object").New()
	withBC.Set("features", features)
	withBC.Set("queue", js.Global().Get("Object").New())

	dev, err := WrapDevice(withBC)
	if err != nil {
		t.Fatalf("WrapDevice: %v", err)
	}
	if !dev.SupportsTextureFormat(gpu.FormatBC7RGBAUnorm) {
		t.Error("wrapped device with texture-compression-bc must support BC7")
	}
	if dev.SupportsTextureFormat(gpu.FormatASTC4x4Unorm) {
		t.Error("wrapped device without texture-compression-astc must not support ASTC")
	}

	withoutBC := js.Global().Get("Object").New()
	withoutBC.Set("features", js.Global().Get("Set").New())
	withoutBC.Set("queue", js.Global().Get("Object").New())
	dev2, err := WrapDevice(withoutBC)
	if err != nil {
		t.Fatalf("WrapDevice without features: %v", err)
	}
	if dev2.SupportsTextureFormat(gpu.FormatBC7RGBAUnorm) {
		t.Error("wrapped device without compression features must not support BC7")
	}
	// Narrow unorm formats need no optional feature and are always reported.
	if !dev2.SupportsTextureFormat(gpu.FormatR8Unorm) || !dev2.SupportsTextureFormat(gpu.FormatRG8Unorm) {
		t.Error("R8/RG8 formats must be reported supported")
	}
}
