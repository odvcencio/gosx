package metal

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func nativePipelineSource(t *testing.T, name string) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller could not locate the test file")
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(file), name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return string(data)
}

func TestNativeDarwinPipelineIsZeroCgoAndDesktopOnly(t *testing.T) {
	pipeline := nativePipelineSource(t, "native_darwin_pipeline.go")
	binding := nativePipelineSource(t, "bind_darwin.go")
	native := nativePipelineSource(t, "native_darwin.go")
	for name, source := range map[string]string{"pipeline": pipeline, "binding": binding, "native host": native} {
		if strings.Contains(source, `import "C"`) || strings.Contains(source, "#cgo LDFLAGS") {
			t.Errorf("%s source introduces a cgo import or linker flag", name)
		}
		if _, err := parser.ParseFile(token.NewFileSet(), name, source, parser.AllErrors); err != nil {
			t.Errorf("%s Go source does not parse: %v", name, err)
		}
	}
	buildTag := "//go:build darwin && !ios && (amd64 || arm64)"
	if !strings.HasPrefix(pipeline, buildTag) || !strings.HasPrefix(native, buildTag) || !strings.HasPrefix(binding, buildTag) {
		t.Fatal("native Metal implementation must be limited to desktop Darwin amd64/arm64")
	}
	for _, token := range []string{"metalSend0", "metalSend1", "metalSend2", "metalSend3", "metalSend4", "metalInvoke", "metalSelector", "metalRetain", "metalRelease", "metalOpenLibrary"} {
		if !strings.Contains(pipeline, token) {
			t.Errorf("native pipeline does not use the dynamic Objective-C bridge (%s)", token)
		}
	}
}

func TestMetalTexturePixelFormatBridgeContracts(t *testing.T) {
	formats := []struct {
		portable gpu.TextureFormat
		metal    uint64
	}{
		{gpu.FormatR8Unorm, PixelFormatR8Unorm},
		{gpu.FormatRG8Unorm, PixelFormatRG8Unorm},
		{gpu.FormatRGBA8Unorm, PixelFormatRGBA8Unorm},
		{gpu.FormatRGBA8UnormSRGB, PixelFormatRGBA8UnormSRGB},
		{gpu.FormatBGRA8Unorm, PixelFormatBGRA8Unorm},
		{gpu.FormatBGRA8UnormSRGB, PixelFormatBGRA8UnormSRGB},
		{gpu.FormatRGBA16Float, PixelFormatRGBA16Float},
		{gpu.FormatRGBA32Float, PixelFormatRGBA32Float},
		{gpu.FormatRGB9E5Ufloat, PixelFormatRGB9E5Float},
		{gpu.FormatRGB10A2Unorm, PixelFormatRGB10A2Unorm},
		{gpu.FormatR32Uint, PixelFormatR32Uint},
		{gpu.FormatDepth16Unorm, PixelFormatDepth16Unorm},
		{gpu.FormatDepth32Float, PixelFormatDepth32Float},
		{gpu.FormatDepth24PlusStencil8, PixelFormatDepth24Stencil},
	}
	for _, test := range formats {
		got, ok := ToMetalPixelFormat(test.portable)
		if !ok || got != test.metal {
			t.Errorf("ToMetalPixelFormat(%v) = (%d, %v), want (%d, true)", test.portable, got, ok, test.metal)
		}
		back, ok := FromMetalPixelFormat(test.metal)
		if !ok || back != test.portable {
			t.Errorf("FromMetalPixelFormat(%d) = (%v, %v), want (%v, true)", test.metal, back, ok, test.portable)
		}
	}
	if _, ok := ToMetalPixelFormat(gpu.FormatUndefined); ok {
		t.Fatal("undefined texture format unexpectedly maps to Metal")
	}
}

func TestMetalNativePipelineDescriptorMappingsRemainExplicit(t *testing.T) {
	source := strings.Join(strings.Fields(nativePipelineSource(t, "native_darwin_pipeline.go")), " ")
	for _, contract := range []string{
		"case gpu.FilterNearest: return 0, true",
		"case gpu.FilterLinear: return 1, true",
		"case gpu.AddressClampToEdge: return 0, true",
		"case gpu.AddressMirrorRepeat: return 1, true",
		"case gpu.AddressRepeat: return 2, true",
		"case gpu.BlendSrcAlpha: return 4, true",
		"case gpu.BlendOneMinusSrcAlpha: return 5, true",
		"case gpu.BlendDstAlpha: return 8, true",
		"case gpu.TopologyTriangleList: return 3, true",
		"case gpu.TopologyTriangleStrip: return 4, true",
		"case gpu.TopologyPointList: return 1, true",
		"case gpu.TopologyLineList, gpu.TopologyLineStrip: return 2, true",
		"case gpu.CompareAlways: return 7, true",
		"case gpu.VertexFormatFloat32: return 29, true",
		"case gpu.VertexFormatUint8x4Unorm: return 9, true",
		"metalApplyBindGroup(p.encoder, group, []string{\"Vertex\", \"Fragment\"})",
		"metalApplyBindGroup(p.encoder, group, []string{\"Compute\"})",
		"newFunctionWithName:",
		"renderCommandEncoderWithDescriptor:",
		"computeCommandEncoder",
		"dispatchThreadgroups:threadsPerThreadgroup:",
		"presentDrawable:",
	} {
		if !strings.Contains(source, contract) {
			t.Errorf("native pipeline mapping contract missing %q", contract)
		}
	}
	native := nativePipelineSource(t, "native_darwin.go")
	if !strings.Contains(native, "newLibraryWithSource:options:error:") {
		t.Fatal("shader module compilation must use the runtime Metal library API")
	}
}

func TestMetalTextureDescriptorNormalizesPortableDefaults(t *testing.T) {
	converted, err := ToMetalTextureDescriptor(gpu.TextureDesc{Width: 64, Height: 32, Format: gpu.FormatRGBA8Unorm})
	if err != nil {
		t.Fatal(err)
	}
	if converted.Width != 64 || converted.Height != 32 || converted.DepthOrArrayLayers != 1 || converted.MipLevels != 1 || converted.SampleCount != 1 || converted.PixelFormat != PixelFormatRGBA8Unorm {
		t.Fatalf("unexpected normalized descriptor: %+v", converted)
	}
}
