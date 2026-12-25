package native

import (
	"fmt"
	"image"

	"m31labs.dev/gosx/render/gpu"
)

// CaptureNextFrame selects a copyable color attachment for one frame. GoGPU's
// DX12 copy encoder currently cannot read its swapchain texture wrapper, so the
// renderer draws that frame to an identical BGRA texture. Present blits it to
// the swapchain. All regular frames render directly to the swapchain.
//
// Call it before the renderer draws the frame, which then waits for all of its
// shaders. On Direct3D 12 that can take seconds when an effect has just appeared.
func (d *Device) CaptureNextFrame() {
	d.captureNext = true
}

func (d *Device) captureView() (gpu.TextureView, error) {
	if d.captureTarget == nil {
		target, err := d.CreateTexture(gpu.TextureDesc{
			Label: "capture color", Width: int(d.config.Width), Height: int(d.config.Height),
			Format: surfaceFormat,
			Usage:  gpu.TextureUsageRenderAttachment | gpu.TextureUsageCopySrc | gpu.TextureUsageTextureBinding,
		})
		if err != nil {
			return nil, err
		}
		d.captureTarget = target.(*texture)
	}
	return d.captureTarget.CreateView(), d.Err()
}

// Capture copies the reserved frame to CPU memory. Call it after rendering and
// before Present. Mapping waits for rendering and the copy to complete.
func (d *Device) Capture() (image.Image, error) {
	if err := d.Err(); err != nil {
		return nil, err
	}
	if d.captureTarget == nil {
		return nil, fmt.Errorf("call CaptureNextFrame before rendering: %w", gpu.ErrInvalidDesc)
	}
	width, height := d.captureTarget.Width(), d.captureTarget.Height()
	stride := (width*4 + 255) &^ 255
	readback, err := d.CreateBuffer(gpu.BufferDesc{
		Size: stride * height, Usage: gpu.BufferUsageCopyDst | gpu.BufferUsageMapRead, Label: "capture readback",
	})
	if err != nil {
		return nil, err
	}
	defer readback.Destroy()

	encoder := d.CreateCommandEncoder()
	encoder.CopyTextureToBuffer(gpu.TextureCopyInfo{Texture: d.captureTarget},
		gpu.BufferCopyInfo{Buffer: readback, BytesPerRow: stride, RowsPerImage: height}, width, height, 1)
	d.queue.Submit(encoder.Finish())
	if err := d.Err(); err != nil {
		return nil, err
	}
	data, err := readback.ReadAsync(stride * height)
	if err != nil {
		return nil, err
	}
	pixels := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			src, dst := y*stride+x*4, y*pixels.Stride+x*4
			pixels.Pix[dst], pixels.Pix[dst+1], pixels.Pix[dst+2], pixels.Pix[dst+3] =
				data[src+2], data[src+1], data[src], data[src+3]
		}
	}
	return pixels, nil
}

func (d *Device) releaseCaptureTarget() {
	if d.captureTarget != nil {
		d.captureTarget.Destroy()
		d.captureTarget = nil
	}
	d.captureNext = false
}

func (d *Device) blitCapture() error {
	if d.captureBlit == nil {
		if err := d.buildCaptureBlit(); err != nil {
			return err
		}
	}
	if err := d.acquireBackbuffer(); err != nil {
		return err
	}
	binding, err := d.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  d.captureBlit.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: d.captureTarget.CreateView()}},
	})
	if err != nil {
		return err
	}
	defer binding.Destroy()
	encoder := d.CreateCommandEncoder()
	pass := encoder.BeginRenderPass(gpu.RenderPassDesc{
		Label: "capture present",
		ColorAttachments: []gpu.RenderPassColorAttachment{{
			View: d.frameView, LoadOp: gpu.LoadOpClear, StoreOp: gpu.StoreOpStore,
		}},
	})
	pass.SetPipeline(d.captureBlit)
	pass.SetBindGroup(0, binding)
	pass.Draw(3, 1, 0, 0)
	pass.End()
	d.queue.Submit(encoder.Finish())
	return d.Err()
}

func (d *Device) buildCaptureBlit() error {
	const wgsl = `
@group(0) @binding(0) var source : texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) index : u32) -> @builtin(position) vec4f {
	let x = f32(index & 1u) * 4.0 - 1.0;
	let y = f32(index >> 1u) * 4.0 - 1.0;
	return vec4f(x, y, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) position : vec4f) -> @location(0) vec4f {
	return textureLoad(source, vec2i(position.xy), 0);
}
`
	module, err := d.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: wgsl, Label: "capture present"})
	if err != nil {
		return err
	}
	defer module.Destroy()
	pipeline, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Label: "capture present", AutoLayout: true,
		Vertex: gpu.VertexStageDesc{Module: module, EntryPoint: "vs"},
		Fragment: gpu.FragmentStageDesc{Module: module, EntryPoint: "fs",
			Targets: []gpu.ColorTargetState{{Format: surfaceFormat, WriteMask: gpu.ColorWriteAll}}},
	})
	if err != nil {
		return err
	}
	d.captureBlit = pipeline.(*renderPipeline)
	return nil
}
