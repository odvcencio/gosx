//go:build darwin && !ios && (amd64 || arm64)

package metal

import (
	"errors"
	"reflect"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func TestMetalShaderSource(t *testing.T) {
	got, err := metalShaderSource("\n  #include <metal_stdlib>\nusing namespace metal;\n ")
	if err != nil {
		t.Fatalf("metalShaderSource returned error: %v", err)
	}
	want := "#include <metal_stdlib>\nusing namespace metal;"
	if got != want {
		t.Fatalf("metalShaderSource() = %q, want %q", got, want)
	}
	if _, err := metalShaderSource(" \n "); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("empty shader source error = %v, want ErrInvalidDesc", err)
	}
}

func TestFeaturesForMetalFamilies(t *testing.T) {
	got := featuresForMetalFamilies(map[uint64]bool{
		metalFamilyApple7: true,
		metalFamilyMac2:   true,
	})
	want := []string{string(FeatureShaderF16), string(FeatureTextureASTC), string(FeatureTextureBC)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("featuresForMetalFamilies() = %v, want %v", got, want)
	}
	if got := featuresForMetalFamilies(nil); len(got) != 0 {
		t.Fatalf("featuresForMetalFamilies(nil) = %v, want empty", got)
	}
}

func TestUninitializedNativeDeviceContract(t *testing.T) {
	var device *nativeDevice
	if device.Queue() != nil {
		t.Fatal("uninitialized native device returned a queue")
	}
	if device.PreferredSurfaceFormat() != gpu.FormatBGRA8Unorm {
		t.Fatal("native preferred surface format changed")
	}
	if _, err := device.CreateBuffer(gpu.BufferDesc{Size: 4}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("CreateBuffer error = %v, want ErrUnavailable", err)
	}
	if _, err := device.CreateTexture(gpu.TextureDesc{}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("CreateTexture error = %v, want ErrUnavailable", err)
	}
	device.Destroy()
}

func TestNativeBufferRangeContract(t *testing.T) {
	buffer := &nativeBuffer{size: 4, usage: gpu.BufferUsageMapRead}
	if _, err := buffer.ReadAsync(-1); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("negative read error = %v, want ErrInvalidDesc", err)
	}
	if _, err := buffer.ReadAsync(5); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("oversized read error = %v, want ErrInvalidDesc", err)
	}
	if _, err := (&nativeBuffer{size: 4}).ReadAsync(1); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Fatalf("read without map-read error = %v, want ErrInvalidDesc", err)
	}
}
