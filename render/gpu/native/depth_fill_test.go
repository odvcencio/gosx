package native

import (
	"testing"

	"github.com/gogpu/gputypes"
	"m31labs.dev/gosx/render/gpu"
)

func TestDepthFillIsForTheVirtualMacGPU(t *testing.T) {
	for _, test := range []struct {
		info gputypes.AdapterInfo
		want bool
	}{
		{gputypes.AdapterInfo{Name: "Apple Paravirtual device", Backend: gputypes.BackendMetal}, true},
		{gputypes.AdapterInfo{Name: "Apple M4", Backend: gputypes.BackendMetal}, false},
		{gputypes.AdapterInfo{Name: "Apple Paravirtual device", Backend: gputypes.BackendVulkan}, false},
	} {
		if got := losesDepthClear(test.info); got != test.want {
			t.Errorf("losesDepthClear(%q, %v) = %v, want %v", test.info.Name, test.info.Backend, got, test.want)
		}
	}
}

// The fill must leave the clear value in the layer, whole and unchanged.
func TestDepthFillKeepsTheClearValue(t *testing.T) {
	const width, height = 8, 6
	device := softwareDevice(t, width, height)
	device.fillsDepth = true
	depth, err := device.CreateTexture(gpu.TextureDesc{
		Width: width, Height: height, Format: gpu.FormatDepth32Float,
		Usage: gpu.TextureUsageRenderAttachment | gpu.TextureUsageTextureBinding,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer depth.Destroy()
	module, err := device.CreateShaderModule(gpu.ShaderDesc{Label: "show depth", SourceWGSL: `
@group(0) @binding(0) var source : texture_depth_2d;
@vertex fn vs(@builtin(vertex_index) i : u32) -> @builtin(position) vec4f {
	return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) position : vec4f) -> @location(0) vec4f {
	return vec4f(textureLoad(source, vec2i(position.xy), 0), 0.0, 0.0, 1.0);
}
`})
	if err != nil {
		t.Fatal(err)
	}
	defer module.Destroy()
	pipeline, err := device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label: "show depth", AutoLayout: true,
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
		Layout: pipeline.GetBindGroupLayout(0), Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: depth.CreateView()}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer bindings.Destroy()

	device.CaptureNextFrame()
	view, err := device.AcquireSurfaceView(device.Surface())
	if err != nil {
		t.Fatal(err)
	}
	encoder := device.CreateCommandEncoder()
	encoder.BeginRenderPass(gpu.RenderPassDesc{
		DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{
			View: depth.CreateView(), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 0.4,
		},
	}).End()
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
	if err := device.Present(); err != nil {
		t.Fatal(err)
	}
	if len(device.depthFills) != 1 {
		t.Errorf("%d depth fill pipelines, want 1", len(device.depthFills))
	}
	for y := range height {
		for x := range width {
			if red, _, _, _ := picture.At(x, y).RGBA(); red>>8 != 102 {
				t.Fatalf("depth at %d,%d shows as %d, want 102", x, y, red>>8)
			}
		}
	}
}
