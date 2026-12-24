package native

import (
	"runtime"
	"testing"

	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

// windowlessDevice opens the system's GPU, which Open does only for a window.
// It can draw to textures and capture them, but not present.
func windowlessDevice(t *testing.T, width, height uint32) *Device {
	t.Helper()
	backend, err := defaultBackend(runtime.GOOS)
	if err != nil {
		t.Skip(err)
	}
	d := &Device{backend: backend}
	t.Cleanup(d.Destroy)
	if d.instance, err = wgpu.CreateInstance(&wgpu.InstanceDescriptor{Backends: backends[backend].mask}); err != nil {
		t.Skipf("no GPU driver: %v", err)
	}
	if d.adapter, err = d.instance.RequestAdapter(nil); err != nil {
		t.Skipf("no GPU: %v", err)
	}
	if d.device, err = d.adapter.RequestDevice(nil); err != nil {
		t.Fatal(err)
	}
	d.queue = queue{owner: d, native: d.device.Queue()}
	d.config.Width, d.config.Height = width, height
	return d
}

const clearedDepthWGSL = `
@group(0) @binding(0) var depths : texture_depth_2d_array;
@group(0) @binding(1) var compare : sampler_comparison;
@vertex fn vs(@builtin(vertex_index) i : u32) -> @builtin(position) vec4f {
	return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4f {
	let size = vec2i(textureDimensions(depths));
	return vec4f(
		textureSampleCompareLevel(depths, compare, vec2f(0.4, 0.6), 1, 0.25),
		textureLoad(depths, size / 2, 1, 0), 0.0, 1.0);
}
`

// clearedDepth clears one layer of a shadow map and reads it in a shader. It
// returns the result of a comparison that must pass, and the depth, as 0 to 255.
func clearedDepth(t *testing.T, device *Device, value float64) (lit, depth uint32) {
	t.Helper()
	texture, err := device.CreateTexture(gpu.TextureDesc{
		Width: 1024, Height: 1024, DepthOrArrayLayers: 4, Format: gpu.FormatDepth32Float,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer texture.Destroy()
	sampler, err := device.CreateSampler(gpu.SamplerDesc{
		MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, Compare: gpu.CompareLessEqual,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sampler.Destroy()
	module, err := device.CreateShaderModule(gpu.ShaderDesc{Label: "cleared depth", SourceWGSL: clearedDepthWGSL})
	if err != nil {
		t.Fatal(err)
	}
	defer module.Destroy()
	pipeline, err := device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label: "cleared depth", AutoLayout: true,
		Vertex: gpu.VertexStageDesc{Module: module, EntryPoint: "vs"},
		Fragment: gpu.FragmentStageDesc{Module: module, EntryPoint: "fs", Targets: []gpu.ColorTargetState{{
			Format: device.PreferredSurfaceFormat(), WriteMask: gpu.ColorWriteAll,
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pipeline.Destroy()
	bindings, err := device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: texture.CreateView()}, {Binding: 1, Sampler: sampler}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.Destroy()

	view, err := device.captureView()
	if err != nil {
		t.Fatal(err)
	}
	encoder := device.CreateCommandEncoder()
	encoder.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
		View: texture.CreateLayerView(1), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: value,
	}}).End()
	pass := encoder.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: []gpu.RenderPassColorAttachment{{
		View: view, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
	}}})
	pass.SetPipeline(pipeline)
	pass.SetBindGroup(0, bindings)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	device.Queue().Submit(encoder.Finish())
	picture, err := device.Capture()
	if err != nil {
		t.Fatal(err)
	}
	red, green, _, _ := picture.At(2, 2).RGBA()
	return red >> 8, green >> 8
}

// A scene without a shadow caster only clears its shadow map, and everything
// in it must then be lit.
func TestClearedShadowMapIsLit(t *testing.T) {
	device := windowlessDevice(t, 8, 8)
	for _, value := range []float64{1, 0.6} {
		lit, depth := clearedDepth(t, device, value)
		if want := uint32(value * 255); lit != 255 || depth != want {
			t.Errorf("%s: a shadow map cleared to %v reads as lit %d, depth %d, want 255 and %d",
				device.AdapterInfo().Name, value, lit, depth, want)
		}
	}
	if err := device.Err(); err != nil {
		t.Error(err)
	}
}

const depthLayersWGSL = `
@group(0) @binding(0) var depths : texture_depth_2d_array;
@vertex fn vs(@builtin(vertex_index) i : u32) -> @builtin(position) vec4f {
	return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4f {
	let at = vec2i(textureDimensions(depths)) / 2;
	return vec4f(textureLoad(depths, at, 0, 0), textureLoad(depths, at, 1, 0), textureLoad(depths, at, 2, 0), 1.0);
}
`

// Each cascade must read back its own depth, in later frames too. The second
// case runs the way Intel Macs draw layers on every system.
func TestShadowLayersKeepTheirDepth(t *testing.T) {
	system := drawDepthLayersApart
	t.Cleanup(func() { drawDepthLayersApart = system })
	for _, apart := range []bool{system, true} {
		drawDepthLayersApart = apart
		checkShadowLayers(t, apart)
	}
}

func checkShadowLayers(t *testing.T, apart bool) {
	t.Helper()
	device := windowlessDevice(t, 8, 8)
	texture, err := device.CreateTexture(gpu.TextureDesc{
		Width: 1024, Height: 1024, DepthOrArrayLayers: 3, Format: gpu.FormatDepth32Float,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer texture.Destroy()
	module, err := device.CreateShaderModule(gpu.ShaderDesc{Label: "depth layers", SourceWGSL: depthLayersWGSL})
	if err != nil {
		t.Fatal(err)
	}
	defer module.Destroy()
	pipeline, err := device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label: "depth layers", AutoLayout: true,
		Vertex: gpu.VertexStageDesc{Module: module, EntryPoint: "vs"},
		Fragment: gpu.FragmentStageDesc{Module: module, EntryPoint: "fs", Targets: []gpu.ColorTargetState{{
			Format: device.PreferredSurfaceFormat(), WriteMask: gpu.ColorWriteAll,
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pipeline.Destroy()
	bindings, err := device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  pipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: texture.CreateView()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.Destroy()

	for frame, want := range [][3]uint32{{51, 102, 153}, {204, 0, 255}} {
		view, err := device.captureView()
		if err != nil {
			t.Fatal(err)
		}
		encoder := device.CreateCommandEncoder()
		for layer, depth := range want {
			encoder.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
				View: texture.CreateLayerView(layer), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore,
				DepthClearValue: float64(depth) / 255,
			}}).End()
		}
		pass := encoder.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: []gpu.RenderPassColorAttachment{{
			View: view, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
		}}})
		pass.SetPipeline(pipeline)
		pass.SetBindGroup(0, bindings)
		pass.Draw(3, 1, 0, 0)
		pass.End()
		device.Queue().Submit(encoder.Finish())
		picture, err := device.Capture()
		if err != nil {
			t.Fatal(err)
		}
		red, green, blue, _ := picture.At(2, 2).RGBA()
		if got := [3]uint32{red >> 8, green >> 8, blue >> 8}; got != want {
			t.Errorf("%s, layers drawn apart %v, frame %d: layers read %v, want %v",
				device.AdapterInfo().Name, apart, frame, got, want)
		}
	}
	if err := device.Err(); err != nil {
		t.Error(err)
	}
}
