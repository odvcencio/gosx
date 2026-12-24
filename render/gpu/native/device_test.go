package native

import (
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

func TestOpenRejectsAWindowThatDoesNotFitTheBackend(t *testing.T) {
	for name, test := range map[string]struct {
		target  SurfaceTarget
		options Options
	}{
		"no window":                    {SurfaceTarget{}, Options{}},
		"zero HWND":                    {Win32Target(1, 0), Options{Backend: BackendD3D12}},
		"zero display":                 {XlibTarget(0, 1), Options{Backend: BackendVulkan}},
		"zero layer":                   {MetalLayerTarget(0), Options{Backend: BackendMetal}},
		"headless on a system backend": {HeadlessTarget(), Options{Backend: BackendVulkan}},
		"window on the CPU backend":    {XlibTarget(1, 1), Options{Backend: BackendSoftware}},
		"unknown backend":              {XlibTarget(1, 1), Options{Backend: 99}},
	} {
		t.Run(name, func(t *testing.T) {
			device, err := Open(test.target, test.options)
			if device != nil || !errors.Is(err, gpu.ErrInvalidDesc) {
				t.Fatalf("Open = %v, %v; want ErrInvalidDesc", device, err)
			}
		})
	}
}

func TestDefaultBackendFollowsTheSystem(t *testing.T) {
	for goos, want := range map[string]Backend{"windows": BackendD3D12, "linux": BackendVulkan, "darwin": BackendMetal} {
		if got, err := defaultBackend(goos); err != nil || got != want {
			t.Errorf("%s: %v, %v; want %v", goos, got, err, want)
		}
	}
	if _, err := defaultBackend("plan9"); !errors.Is(err, gpu.ErrUnsupported) {
		t.Errorf("plan9: error %v, want ErrUnsupported", err)
	}
}

// TestDrawAndCapture draws a red triangle over a blue clear with a uniform and
// a depth buffer, and reads it back.
func TestDrawAndCapture(t *testing.T) {
	const source = `
@group(0) @binding(0) var<uniform> tint : vec4f;
// The top left half of the picture.
@vertex fn vs(@builtin(vertex_index) i : u32) -> @builtin(position) vec4f {
	return vec4f(select(-1.0, 1.0, i == 2u), select(1.0, -1.0, i == 1u), 0.5, 1.0);
}
@fragment fn fs() -> @location(0) vec4f { return tint; }
`
	const width, height = 20, 12
	device := softwareDevice(t, width, height)
	module, err := device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: source, Label: "triangle"})
	if err != nil {
		t.Fatal(err)
	}
	defer module.Destroy()
	pipeline, err := device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label: "triangle", AutoLayout: true,
		Vertex: gpu.VertexStageDesc{Module: module, EntryPoint: "vs"},
		Fragment: gpu.FragmentStageDesc{Module: module, EntryPoint: "fs", Targets: []gpu.ColorTargetState{{
			Format: device.PreferredSurfaceFormat(), WriteMask: gpu.ColorWriteAll,
		}}},
		DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLess},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pipeline.Destroy()
	tint := floatBuffer(t, device, gpu.BufferUsageUniform, 1, 0, 0, 1)
	bindings, err := device.CreateBindGroup(gpu.BindGroupDesc{
		Layout: pipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{{Binding: 0, Buffer: tint, Size: 16}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.Destroy()
	depth, err := device.CreateTexture(gpu.TextureDesc{
		Width: width, Height: height, Format: gpu.FormatDepth32Float, Usage: gpu.TextureUsageRenderAttachment,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer depth.Destroy()

	device.CaptureNextFrame()
	view, err := device.AcquireSurfaceView(device.Surface())
	if err != nil {
		t.Fatal(err)
	}
	encoder := device.CreateCommandEncoder()
	pass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View: view, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore, ClearValue: gpu.Color{B: 1, A: 1},
		}},
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View: depth.CreateView(), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1,
		},
	})
	pass.SetPipeline(pipeline)
	pass.SetBindGroup(0, bindings)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	device.Queue().Submit(encoder.Finish())
	picture, err := device.Capture()
	if err != nil {
		t.Fatal(err)
	}
	if err := device.Present(); err != nil {
		t.Fatal(err)
	}
	if picture.Bounds() != image.Rect(0, 0, width, height) {
		t.Fatalf("captured %v, want %dx%d", picture.Bounds(), width, height)
	}
	for _, sample := range []struct {
		x, y int
		want color.NRGBA
	}{
		{2, 2, color.NRGBA{R: 255, A: 255}},
		{width - 3, height - 3, color.NRGBA{B: 255, A: 255}},
	} {
		if got := picture.At(sample.x, sample.y); got != sample.want {
			t.Errorf("pixel %d,%d = %v, want %v", sample.x, sample.y, got, sample.want)
		}
	}
	if err := device.Present(); !errors.Is(err, gpu.ErrInvalidDesc) {
		t.Errorf("Present with no new frame = %v, want ErrInvalidDesc", err)
	}
}

func floatBuffer(t *testing.T, device *Device, usage gpu.BufferUsage, values ...float32) gpu.Buffer {
	t.Helper()
	var data []byte
	for _, value := range values {
		data = binary.LittleEndian.AppendUint32(data, math.Float32bits(value))
	}
	buffer, err := device.CreateBuffer(gpu.BufferDesc{Size: len(data), Usage: usage | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(buffer.Destroy)
	device.Queue().WriteBuffer(buffer, 0, data)
	return buffer
}

// TestBundleRunsOnTheDevice builds every pipeline of the production renderer
// and draws two frames, the second straight to the window surface. The CPU
// backend does not draw the renderer's culled meshes, so this checks only the
// background; the native-scene-parity workflow compares whole pictures on
// Vulkan, Metal and Direct3D 12.
func TestBundleRunsOnTheDevice(t *testing.T) {
	const width, height = 48, 32
	device := softwareDevice(t, width, height)
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: device.Surface(), SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	defer renderer.Destroy()
	frame := preview.Bundle(scene.Props{
		Width: width, Height: height, Background: "#103080",
		Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 45, Near: 0.1, Far: 20},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1},
				Material: scene.StandardMaterial{Color: "#ff2000", Roughness: 0.8}},
			scene.DirectionalLight{Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{Z: -1}},
		),
	}, preview.Options{})
	device.CaptureNextFrame()
	for range 2 {
		if err := renderer.Frame(frame, width, height, 0); err != nil {
			t.Fatal(err)
		}
		if device.captureTarget != nil {
			picture, err := device.Capture()
			if err != nil {
				t.Fatal(err)
			}
			if r, g, b, _ := picture.At(1, 1).RGBA(); r >= g || g >= b {
				t.Errorf("corner = %04x %04x %04x, want the blue background", r, g, b)
			}
		}
		if err := device.Present(); err != nil {
			t.Fatal(err)
		}
	}
}
