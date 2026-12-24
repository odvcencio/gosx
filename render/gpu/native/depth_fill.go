package native

import (
	"fmt"
	"slices"
	"strings"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

// Apple's virtual GPU, which macOS virtual machines have, loses the clear of a
// depth texture that a shader reads later: texels near no drawn triangle read
// as 0 instead of the clear value, so a shadow map puts everything in shadow.
// Drawing the same value over the layer does not help. The device clears such a
// layer to another value and then draws the wanted one, as fillOver explains.
func losesDepthClear(info gputypes.AdapterInfo) bool {
	return info.Backend == gputypes.BackendMetal && strings.Contains(info.Name, "Paravirtual")
}

// fillOver returns the value to clear a layer to before value is drawn over it.
// It is far from value, so that no area is left holding the clear value.
func fillOver(value float32) float32 {
	if value > 0.5 {
		return 0
	}
	return 1
}

type depthFillKey struct {
	format gputypes.TextureFormat
	value  float32
}

// fillDepth draws value over the depth layer of a pass that has just begun and
// has no color attachment.
func (d *Device) fillDepth(pass *wgpu.RenderPassEncoder, view *wgpu.TextureView, value float32) error {
	key := depthFillKey{view.Texture().Format(), value}
	pipeline := d.depthFills[key]
	if pipeline == nil {
		var err error
		if pipeline, err = d.buildDepthFill(key); err != nil {
			return fmt.Errorf("depth fill: %w", err)
		}
		if d.depthFills == nil {
			d.depthFills = make(map[depthFillKey]*wgpu.RenderPipeline)
		}
		d.depthFills[key] = pipeline
	}
	pass.SetPipeline(pipeline)
	pass.Draw(gputypes.DrawArgs{VertexCount: 3, InstanceCount: 1})
	return nil
}

func (d *Device) buildDepthFill(key depthFillKey) (*wgpu.RenderPipeline, error) {
	module, err := d.device.CreateShaderModule(&wgpu.ShaderModuleDescriptor{
		Label: "depth fill",
		WGSL: fmt.Sprintf(`
@vertex fn vs(@builtin(vertex_index) index : u32) -> @builtin(position) vec4f {
	return vec4f(f32(index & 1u) * 4.0 - 1.0, f32(index >> 1u) * 4.0 - 1.0, f32(%g), 1.0);
}
`, key.value),
	})
	if err != nil {
		return nil, err
	}
	defer module.Release()
	layout, err := d.device.CreatePipelineLayout(&wgpu.PipelineLayoutDescriptor{Label: "depth fill"})
	if err != nil {
		return nil, err
	}
	defer layout.Release()
	return d.device.CreateRenderPipeline(&wgpu.RenderPipelineDescriptor{
		Label: "depth fill", Layout: layout,
		Vertex: wgpu.VertexState{Module: module, EntryPoint: "vs"},
		Primitive: gputypes.PrimitiveState{
			Topology: gputypes.PrimitiveTopologyTriangleList,
			CullMode: gputypes.CullModeNone, FrontFace: gputypes.FrontFaceCCW,
		},
		DepthStencil: &wgpu.DepthStencilState{
			Format: key.format, DepthWriteEnabled: true, DepthCompare: gputypes.CompareFunctionAlways,
		},
	})
}

// clearedDepthOnly returns the view that fillDepth must cover, or nil.
func clearedDepthOnly(desc gpu.RenderPassDesc) *wgpu.TextureView {
	depth := desc.DepthStencilAttachment
	if depth == nil || depth.DepthLoadOp != gpu.LoadOpClear || depth.DepthStoreOp != gpu.StoreOpStore ||
		slices.ContainsFunc(desc.ColorAttachments, func(color gpu.RenderPassColorAttachment) bool { return color.View != nil }) {
		return nil
	}
	view, _ := depth.View.(*wgpu.TextureView)
	return view
}
