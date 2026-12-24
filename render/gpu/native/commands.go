package native

import (
	"fmt"

	"github.com/gogpu/gputypes"
	"github.com/gogpu/wgpu"
	"m31labs.dev/gosx/render/gpu"
)

type queue struct {
	owner         *Device
	native        *wgpu.Queue
	commands      []*wgpu.CommandBuffer
	textureUpload []byte
}

func (q *queue) WriteBuffer(buf gpu.Buffer, offset int, data []byte) {
	q.owner.record(q.native.WriteBuffer(buf.(*buffer).native, uint64(offset), data))
}

func (q *queue) WriteTexture(dst gpu.Texture, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevel(dst, 0, data, bytesPerRow, width, height)
}

func (q *queue) WriteTextureLevel(dst gpu.Texture, mipLevel int, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevelLayer(dst, mipLevel, 0, data, bytesPerRow, height, width, height)
}

func (q *queue) WriteTextureLevelLayer(dst gpu.Texture, level, layer int, data []byte, bytesPerRow, rowsPerImage, width, height int) {
	tex := dst.(*texture)
	blockSize, formatOK := textureFormat(tex.Format()).BlockCopySizeAspect(gputypes.TextureAspectAll)
	// Validate the extent against the destination mip and compute the
	// staging layout with checked arithmetic before slicing any buffer:
	// an overflowing descriptor records ErrInvalidDesc here instead of
	// panicking in the row-copy loop below.
	rowBytes, pitch, stagingSize, ok := checkedTextureUploadLayout(
		int(blockSize), tex.desc.Width, tex.desc.Height, max(1, tex.desc.DepthOrArrayLayers),
		level, layer, bytesPerRow, rowsPerImage, width, height, len(data))
	if !formatOK || !ok {
		q.owner.record(fmt.Errorf("texture upload for %q: %w", tex.desc.Label, gpu.ErrInvalidDesc))
		return
	}
	if cap(q.textureUpload) < stagingSize {
		q.textureUpload = make([]byte, stagingSize)
	}
	q.textureUpload = q.textureUpload[:stagingSize]
	for row := range height {
		start := row * bytesPerRow
		copy(q.textureUpload[row*pitch:], data[start:start+rowBytes])
	}
	size := extent(width, height, 1)
	q.owner.record(q.native.WriteTexture(&wgpu.ImageCopyTexture{
		Texture: tex.native, Origin: wgpu.Origin3D{Z: uint32(layer)}, MipLevel: uint32(level),
	}, q.textureUpload, &wgpu.ImageDataLayout{BytesPerRow: uint32(pitch), RowsPerImage: uint32(height)}, &size))
}

func (q *queue) Submit(commands ...gpu.CommandBuffer) {
	for _, command := range commands {
		if native, ok := command.(*wgpu.CommandBuffer); ok && native != nil {
			q.commands = append(q.commands, native)
		}
	}
	if len(q.commands) == 0 {
		return
	}
	err := q.owner.Err()
	if err == nil {
		_, err = q.native.Submit(q.commands...)
		q.owner.record(err)
	}
	if err != nil {
		for _, command := range q.commands {
			command.Release()
		}
	}
	clear(q.commands)
	q.commands = q.commands[:0]
}

type commandEncoder struct {
	owner  *Device
	native *wgpu.CommandEncoder
}

func (d *Device) CreateCommandEncoder() gpu.CommandEncoder {
	native, err := d.device.CreateCommandEncoder(nil)
	d.record(err)
	return &commandEncoder{owner: d, native: native}
}

func (e *commandEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	pass := &renderPass{owner: e.owner}
	if e.native == nil || e.owner.Err() != nil {
		return pass
	}
	native := wgpu.RenderPassDescriptor{
		Label: desc.Label, ColorAttachments: make([]wgpu.RenderPassColorAttachment, len(desc.ColorAttachments)),
	}
	for i, ca := range desc.ColorAttachments {
		view, _ := ca.View.(*wgpu.TextureView)
		native.ColorAttachments[i] = wgpu.RenderPassColorAttachment{
			View: view, LoadOp: loadOps[ca.LoadOp], StoreOp: storeOps[ca.StoreOp],
			ClearValue: gputypes.Color{R: ca.ClearValue.R, G: ca.ClearValue.G, B: ca.ClearValue.B, A: ca.ClearValue.A},
		}
	}
	if ds := desc.DepthStencilAttachment; ds != nil {
		view, _ := ds.View.(*wgpu.TextureView)
		native.DepthStencilAttachment = &wgpu.RenderPassDepthStencilAttachment{
			View: view, DepthLoadOp: loadOps[ds.DepthLoadOp], DepthStoreOp: storeOps[ds.DepthStoreOp],
			DepthClearValue: float32(ds.DepthClearValue),
		}
	}
	var filled *wgpu.TextureView
	if e.owner.fillsDepth {
		filled = clearedDepthOnly(desc)
	}
	if filled != nil {
		native.DepthStencilAttachment.DepthClearValue = fillOver(native.DepthStencilAttachment.DepthClearValue)
	}
	var err error
	pass.native, err = e.native.BeginRenderPass(&native)
	if err != nil {
		e.owner.record(fmt.Errorf("render pass %q: %w", desc.Label, err))
		return pass
	}
	if filled != nil {
		e.owner.record(e.owner.fillDepth(pass.native, filled, float32(desc.DepthStencilAttachment.DepthClearValue)))
	}
	return pass
}

func (e *commandEncoder) BeginComputePass() gpu.ComputePassEncoder {
	pass := &computePass{owner: e.owner}
	if e.native == nil || e.owner.Err() != nil {
		return pass
	}
	var err error
	pass.native, err = e.native.BeginComputePass(nil)
	e.owner.record(err)
	return pass
}

func (e *commandEncoder) CopyTextureToBuffer(src gpu.TextureCopyInfo, dst gpu.BufferCopyInfo, width, height, depth int) {
	if e.native == nil || e.owner.Err() != nil {
		return
	}
	texture := src.Texture.(*texture).native
	e.native.CopyTextureToBuffer(texture, dst.Buffer.(*buffer).native, []wgpu.BufferTextureCopy{{
		BufferLayout: wgpu.ImageDataLayout{Offset: uint64(dst.Offset), BytesPerRow: uint32(dst.BytesPerRow), RowsPerImage: uint32(dst.RowsPerImage)},
		TextureBase: wgpu.ImageCopyTexture{Texture: texture, MipLevel: uint32(src.MipLevel),
			Origin: wgpu.Origin3D{X: uint32(src.Origin[0]), Y: uint32(src.Origin[1]), Z: uint32(src.Origin[2])}},
		Size: extent(width, height, depth),
	}})
}

func (e *commandEncoder) Finish() gpu.CommandBuffer {
	if e.native == nil {
		return nil
	}
	if e.owner.Err() != nil {
		e.native.DiscardEncoding()
		return nil
	}
	command, err := e.native.Finish()
	e.owner.record(err)
	return command
}

type renderPass struct {
	owner  *Device
	native *wgpu.RenderPassEncoder
}

func (p *renderPass) SetPipeline(pipeline gpu.RenderPipeline) {
	if p.native != nil {
		p.native.SetPipeline(pipeline.(*renderPipeline).native)
	}
}

func (p *renderPass) SetBindGroup(group int, binding gpu.BindGroup) {
	if p.native != nil {
		p.native.SetBindGroup(uint32(group), binding.(*bindGroup).native, nil)
	}
}

func (p *renderPass) SetVertexBuffer(slot int, buf gpu.Buffer) {
	if p.native != nil {
		p.native.SetVertexBuffer(uint32(slot), buf.(*buffer).native, 0)
	}
}

func (p *renderPass) SetIndexBuffer(buf gpu.Buffer, format gpu.IndexFormat) {
	if p.native != nil {
		p.native.SetIndexBuffer(buf.(*buffer).native, indexFormats[format], 0)
	}
}

func (p *renderPass) Draw(vertices, instances, firstVertex, firstInstance int) {
	if p.native != nil {
		p.native.Draw(gputypes.DrawArgs{VertexCount: uint32(vertices), InstanceCount: uint32(instances),
			FirstVertex: uint32(firstVertex), FirstInstance: uint32(firstInstance)})
	}
}

func (p *renderPass) DrawIndexed(indices, instances, firstIndex, baseVertex, firstInstance int) {
	if p.native != nil {
		p.native.DrawIndexed(gputypes.DrawIndexedArgs{IndexCount: uint32(indices), InstanceCount: uint32(instances),
			FirstIndex: uint32(firstIndex), BaseVertex: int32(baseVertex), FirstInstance: uint32(firstInstance)})
	}
}

func (p *renderPass) DrawIndirect(buf gpu.Buffer, offset int) {
	if p.native != nil {
		p.native.DrawIndirect(buf.(*buffer).native, uint64(offset))
	}
}

func (p *renderPass) End() {
	if p.native != nil {
		p.owner.record(p.native.End())
	}
}

type computePass struct {
	owner  *Device
	native *wgpu.ComputePassEncoder
}

func (p *computePass) SetPipeline(pipeline gpu.ComputePipeline) {
	if p.native != nil {
		p.native.SetPipeline(pipeline.(*computePipeline).native)
	}
}

func (p *computePass) SetBindGroup(group int, binding gpu.BindGroup) {
	if p.native != nil {
		p.native.SetBindGroup(uint32(group), binding.(*bindGroup).native, nil)
	}
}

func (p *computePass) DispatchWorkgroups(x, y, z int) {
	if p.native != nil {
		p.native.Dispatch(uint32(x), uint32(y), uint32(z))
	}
}

func (p *computePass) DispatchWorkgroupsIndirect(buf gpu.Buffer, offset int) {
	if p.native != nil {
		p.native.DispatchIndirect(buf.(*buffer).native, uint64(offset))
	}
}

func (p *computePass) End() {
	if p.native != nil {
		p.owner.record(p.native.End())
	}
}
