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
	d.fillsDepth = losesDepthClear(d.AdapterInfo())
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

// clearedDepth reads one layer of a shadow map after write. It returns the
// result of a comparison that must pass, and the stored depth, as 0 to 255.
func clearedDepth(t *testing.T, device *Device, write func(encoder gpu.CommandEncoder, layer gpu.TextureView)) (lit, depth uint32) {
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
	write(encoder, texture.CreateLayerView(1))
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
// in it must then be lit. Apple's virtual GPU gets this wrong; see depth_fill.go.
func TestClearedShadowMapIsLit(t *testing.T) {
	device := windowlessDevice(t, 8, 8)
	clearTo := func(value float64) func(gpu.CommandEncoder, gpu.TextureView) {
		return func(encoder gpu.CommandEncoder, layer gpu.TextureView) {
			encoder.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
				View: layer, DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: value,
			}}).End()
		}
	}
	lit, depth := clearedDepth(t, device, clearTo(1))
	if lit == 255 && depth == 255 {
		return
	}
	t.Errorf("%s: a shadow map cleared to 1 reads as lit %d, depth %d, want 255 for both", device.AdapterInfo().Name, lit, depth)

	// Say which ways of writing the layer do work on this GPU.
	device.fillsDepth = false
	thenFill := func(clear float64, fill float32) func(gpu.CommandEncoder, gpu.TextureView) {
		return func(encoder gpu.CommandEncoder, layer gpu.TextureView) {
			pass := encoder.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
				View: layer, DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: clear,
			}})
			if err := device.fillDepth(pass.(*renderPass).native, layer.(*wgpu.TextureView), fill); err != nil {
				t.Error(err)
			}
			pass.End()
		}
	}
	for _, way := range []struct {
		name  string
		write func(gpu.CommandEncoder, gpu.TextureView)
	}{
		{"clear to 1", clearTo(1)},
		{"clear to 0.9999", clearTo(0.9999)},
		{"clear to 0.5", clearTo(0.5)},
		{"clear to 1, draw 1", thenFill(1, 1)},
		{"clear to 0, draw 1", thenFill(0, 1)},
		{"clear to 0.5, draw 1", thenFill(0.5, 1)},
		{"clear to 1, draw 0.9999", thenFill(1, 0.9999)},
		{"clear to 0, draw 0.9999", thenFill(0, 0.9999)},
	} {
		lit, depth := clearedDepth(t, device, way.write)
		t.Logf("%s: lit %d, depth %d", way.name, lit, depth)
	}
	if err := device.Err(); err != nil {
		t.Error(err)
	}
}
