package vulkan

import (
	"math"
	"sync"

	"m31labs.dev/gosx/render/gpu"
)

// CommandType names a deterministic command record in a recorded command buffer.
type CommandType string

const (
	CommandBeginRenderPass     CommandType = "BeginRenderPass"
	CommandBeginComputePass    CommandType = "BeginComputePass"
	CommandSetPipeline         CommandType = "SetPipeline"
	CommandSetBindGroup        CommandType = "SetBindGroup"
	CommandSetVertexBuffer     CommandType = "SetVertexBuffer"
	CommandSetIndexBuffer      CommandType = "SetIndexBuffer"
	CommandDraw                CommandType = "Draw"
	CommandDrawIndexed         CommandType = "DrawIndexed"
	CommandDrawIndirect        CommandType = "DrawIndirect"
	CommandDispatch            CommandType = "Dispatch"
	CommandDispatchIndirect    CommandType = "DispatchIndirect"
	CommandCopyTextureToBuffer CommandType = "CopyTextureToBuffer"
	CommandCopyBufferToTexture CommandType = "CopyBufferToTexture"
	CommandBarrier             CommandType = "Barrier"
	CommandEnd                 CommandType = "End"
)

// AccessType is the access state recorded by the barrier tracker.
type AccessType string

const (
	AccessNone  AccessType = "none"
	AccessRead  AccessType = "read"
	AccessWrite AccessType = "write"
)

// CommandRecord is an immutable, backend-neutral representation of one Vulkan
// command or resource barrier. Args are the command's integer parameters.
type CommandRecord struct {
	Type          CommandType
	ResourceID    uint64
	Resource2ID   uint64
	ResourceIDs   []uint64
	Group         int
	Slot          int
	Args          [5]int
	IndexFormat   gpu.IndexFormat
	ColorLoadOps  []gpu.LoadOp
	ColorStoreOps []gpu.StoreOp
	ClearColors   []gpu.Color
	HasDepth      bool
	DepthLoadOp   gpu.LoadOp
	DepthStoreOp  gpu.StoreOp
	DepthClear    float64
	BeforeAccess  AccessType
	AfterAccess   AccessType
}

// CommandBuffer is the immutable result of CommandEncoder.Finish.
type CommandBuffer struct {
	device  *Device
	id      uint64
	records []CommandRecord
}

// Records returns a defensive copy of the recorded stream.
func (b *CommandBuffer) Records() []CommandRecord {
	if b == nil {
		return nil
	}
	return cloneCommandRecords(b.records)
}

// ID identifies this command buffer within its device.
func (b *CommandBuffer) ID() uint64 {
	if b == nil {
		return 0
	}
	return b.id
}

// RecordedCommands extracts records from a command buffer produced by this
// backend. The returned slice never aliases the command buffer.
func RecordedCommands(buffer gpu.CommandBuffer) ([]CommandRecord, bool) {
	b, ok := buffer.(*CommandBuffer)
	if !ok || b == nil {
		return nil, false
	}
	return b.Records(), true
}

func cloneCommandRecords(records []CommandRecord) []CommandRecord {
	out := append([]CommandRecord(nil), records...)
	for i := range out {
		out[i].ResourceIDs = append([]uint64(nil), records[i].ResourceIDs...)
		out[i].ColorLoadOps = append([]gpu.LoadOp(nil), records[i].ColorLoadOps...)
		out[i].ColorStoreOps = append([]gpu.StoreOp(nil), records[i].ColorStoreOps...)
		out[i].ClearColors = append([]gpu.Color(nil), records[i].ClearColors...)
	}
	return out
}

type passToken struct {
	kind           CommandType
	pipelineID     uint64
	hasPipeline    bool
	hasIndexBuffer bool
}

type commandEncoder struct {
	mu       sync.Mutex
	device   *Device
	finished bool
	active   *passToken
	records  []CommandRecord
	uses     map[uint64]AccessType
	result   *CommandBuffer
}

func (e *commandEncoder) appendLocked(record CommandRecord) { e.records = append(e.records, record) }

func (e *commandEncoder) useLocked(id uint64, next AccessType) {
	if id == 0 {
		return
	}
	before, seen := e.uses[id]
	if seen && before != next && (before == AccessWrite || next == AccessWrite) {
		e.appendLocked(CommandRecord{Type: CommandBarrier, ResourceID: id, BeforeAccess: before, AfterAccess: next})
	}
	e.uses[id] = next
}

func (e *commandEncoder) canStartLocked() bool {
	return !e.finished && e.active == nil && e.device.alive()
}

func (e *commandEncoder) BeginRenderPass(desc gpu.RenderPassDesc) gpu.RenderPassEncoder {
	e.mu.Lock()
	defer e.mu.Unlock()
	p := &renderPass{encoder: e}
	if !e.canStartLocked() || !validRenderPassDesc(e.device, desc) {
		return p
	}
	token := &passToken{kind: CommandBeginRenderPass}
	record := CommandRecord{Type: CommandBeginRenderPass, Args: [5]int{len(desc.ColorAttachments)}}
	for _, attachment := range desc.ColorAttachments {
		view := attachment.View.(*textureView)
		e.useLocked(view.texture.id, AccessWrite)
		record.ResourceIDs = append(record.ResourceIDs, view.id)
		record.ColorLoadOps = append(record.ColorLoadOps, attachment.LoadOp)
		record.ColorStoreOps = append(record.ColorStoreOps, attachment.StoreOp)
		record.ClearColors = append(record.ClearColors, attachment.ClearValue)
	}
	if attachment := desc.DepthStencilAttachment; attachment != nil {
		view := attachment.View.(*textureView)
		e.useLocked(view.texture.id, AccessWrite)
		record.ResourceIDs = append(record.ResourceIDs, view.id)
		record.HasDepth = true
		record.DepthLoadOp = attachment.DepthLoadOp
		record.DepthStoreOp = attachment.DepthStoreOp
		record.DepthClear = attachment.DepthClearValue
	}
	e.appendLocked(record)
	e.active = token
	p.token, p.active = token, true
	return p
}

func validRenderPassDesc(device *Device, desc gpu.RenderPassDesc) bool {
	if len(desc.ColorAttachments) == 0 && desc.DepthStencilAttachment == nil {
		return false
	}
	for _, attachment := range desc.ColorAttachments {
		view, ok := attachment.View.(*textureView)
		if !ok || view == nil || view.device != device || view.isDestroyed() || view.texture.desc.Format.HasDepth() || !view.texture.desc.Usage.Has(gpu.TextureUsageRenderAttachment) ||
			!validLoadStore(attachment.LoadOp, attachment.StoreOp) || (attachment.LoadOp == gpu.LoadOpClear && !validColor(attachment.ClearValue)) {
			return false
		}
	}
	if attachment := desc.DepthStencilAttachment; attachment != nil {
		view, ok := attachment.View.(*textureView)
		if !ok || view == nil || view.device != device || view.isDestroyed() || !view.texture.desc.Format.HasDepth() || !view.texture.desc.Usage.Has(gpu.TextureUsageRenderAttachment) ||
			!validLoadStore(attachment.DepthLoadOp, attachment.DepthStoreOp) || math.IsNaN(attachment.DepthClearValue) || math.IsInf(attachment.DepthClearValue, 0) || attachment.DepthClearValue < 0 || attachment.DepthClearValue > 1 {
			return false
		}
	}
	return true
}

func validColor(color gpu.Color) bool {
	for _, component := range []float64{color.R, color.G, color.B, color.A} {
		if math.IsNaN(component) || math.IsInf(component, 0) {
			return false
		}
	}
	return true
}

func validLoadStore(load gpu.LoadOp, store gpu.StoreOp) bool {
	return (load == gpu.LoadOpLoad || load == gpu.LoadOpClear) && (store == gpu.StoreOpStore || store == gpu.StoreOpDiscard)
}

func (e *commandEncoder) BeginComputePass() gpu.ComputePassEncoder {
	e.mu.Lock()
	defer e.mu.Unlock()
	p := &computePass{encoder: e}
	if !e.canStartLocked() {
		return p
	}
	token := &passToken{kind: CommandBeginComputePass}
	e.appendLocked(CommandRecord{Type: CommandBeginComputePass})
	e.active = token
	p.token, p.active = token, true
	return p
}

func (e *commandEncoder) CopyTextureToBuffer(src gpu.TextureCopyInfo, dst gpu.BufferCopyInfo, width, height, depth int) {
	e.copyTextureBuffer(src, dst, width, height, depth, false)
}

// CopyBufferToTexture records a buffer-to-image copy. It is an extension to
// gpu.CommandEncoder for backends that need explicit upload command buffers.
func (e *commandEncoder) CopyBufferToTexture(src gpu.BufferCopyInfo, dst gpu.TextureCopyInfo, width, height, depth int) {
	e.copyTextureBuffer(dst, src, width, height, depth, true)
}

func (e *commandEncoder) copyTextureBuffer(textureInfo gpu.TextureCopyInfo, bufferInfo gpu.BufferCopyInfo, width, height, depth int, reversed bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.canStartLocked() || width <= 0 || height <= 0 || depth <= 0 || bufferInfo.Offset < 0 || bufferInfo.BytesPerRow <= 0 || bufferInfo.RowsPerImage < height {
		return
	}
	t, ok := textureInfo.Texture.(*texture)
	b, bok := bufferInfo.Buffer.(*buffer)
	if !ok || t == nil || !bok || b == nil || t.device != e.device || b.device != e.device || t.isDestroyed() || b.isDestroyed() {
		return
	}
	if textureInfo.Origin[0] < 0 || textureInfo.Origin[1] < 0 || textureInfo.Origin[2] < 0 || textureInfo.MipLevel < 0 || textureInfo.MipLevel >= effectiveMips(t.desc) {
		return
	}
	w := maxInt(1, t.desc.Width>>textureInfo.MipLevel)
	h := maxInt(1, t.desc.Height>>textureInfo.MipLevel)
	if textureInfo.Origin[0] > w || width > w-textureInfo.Origin[0] || textureInfo.Origin[1] > h || height > h-textureInfo.Origin[1] || textureInfo.Origin[2] > t.desc.DepthOrArrayLayers || depth > t.desc.DepthOrArrayLayers-textureInfo.Origin[2] {
		return
	}
	bpp := formatBytesPerPixel(t.desc.Format)
	if bpp == 0 || width > int(^uint(0)>>1)/bpp || bufferInfo.BytesPerRow < width*bpp {
		return
	}
	need, valid := requiredBufferBytes(bufferInfo.Offset, depth, bufferInfo.RowsPerImage, height, bufferInfo.BytesPerRow, width*bpp)
	if !valid || need > b.size {
		return
	}
	if reversed {
		if !t.desc.Usage.Has(gpu.TextureUsageCopyDst) || !b.usage.Has(gpu.BufferUsageCopySrc) {
			return
		}
		e.useLocked(b.id, AccessRead)
		e.useLocked(t.id, AccessWrite)
		e.appendLocked(CommandRecord{Type: CommandCopyBufferToTexture, ResourceID: b.id, Resource2ID: t.id, Args: [5]int{width, height, depth, bufferInfo.Offset, textureInfo.MipLevel}})
	} else {
		if !t.desc.Usage.Has(gpu.TextureUsageCopySrc) || !b.usage.Has(gpu.BufferUsageCopyDst) {
			return
		}
		e.useLocked(t.id, AccessRead)
		e.useLocked(b.id, AccessWrite)
		e.appendLocked(CommandRecord{Type: CommandCopyTextureToBuffer, ResourceID: t.id, Resource2ID: b.id, Args: [5]int{width, height, depth, bufferInfo.Offset, textureInfo.MipLevel}})
	}
}

func (e *commandEncoder) Finish() gpu.CommandBuffer {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.finished {
		if e.active != nil {
			e.appendLocked(CommandRecord{Type: CommandEnd})
			e.active = nil
		}
		e.finished = true
		e.result = &CommandBuffer{device: e.device, id: e.device.resourceID(), records: append([]CommandRecord(nil), e.records...)}
	}
	return e.result
}

type renderPass struct {
	encoder *commandEncoder
	token   *passToken
	active  bool
}

func (p *renderPass) withActive(fn func(*commandEncoder, *passToken)) {
	e := p.encoder
	e.mu.Lock()
	defer e.mu.Unlock()
	if p.active && e.active == p.token && !e.finished && e.device.alive() {
		fn(e, p.token)
	}
}

func (p *renderPass) SetPipeline(pipeline gpu.RenderPipeline) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		v, ok := pipeline.(*renderPipeline)
		if !ok || v == nil || v.device != e.device || v.isDestroyed() {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandSetPipeline, ResourceID: v.id})
		token.pipelineID, token.hasPipeline = v.id, true
	})
}

func (p *renderPass) SetBindGroup(group int, bg gpu.BindGroup) {
	p.withActive(func(e *commandEncoder, _ *passToken) {
		v, ok := bg.(*bindGroup)
		if group < 0 || !ok || v == nil || v.device != e.device || !v.live() {
			return
		}
		recordBindGroupUses(e, v)
		e.appendLocked(CommandRecord{Type: CommandSetBindGroup, ResourceID: v.id, Group: group})
	})
}

func (p *renderPass) SetVertexBuffer(slot int, buf gpu.Buffer) {
	p.withActive(func(e *commandEncoder, _ *passToken) {
		v, ok := buf.(*buffer)
		if slot < 0 || !ok || v == nil || v.device != e.device || v.isDestroyed() || !v.usage.Has(gpu.BufferUsageVertex) {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandSetVertexBuffer, ResourceID: v.id, Slot: slot})
	})
}

func (p *renderPass) SetIndexBuffer(buf gpu.Buffer, format gpu.IndexFormat) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		v, ok := buf.(*buffer)
		if !ok || v == nil || v.device != e.device || v.isDestroyed() || !v.usage.Has(gpu.BufferUsageIndex) || (format != gpu.IndexFormatUint16 && format != gpu.IndexFormatUint32) {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandSetIndexBuffer, ResourceID: v.id, IndexFormat: format})
		token.hasIndexBuffer = true
	})
}

func (p *renderPass) Draw(vertexCount, instanceCount, firstVertex, firstInstance int) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		if !token.hasPipeline || vertexCount < 0 || instanceCount < 0 || firstVertex < 0 || firstInstance < 0 {
			return
		}
		e.appendLocked(CommandRecord{Type: CommandDraw, Args: [5]int{vertexCount, instanceCount, firstVertex, firstInstance}})
	})
}

func (p *renderPass) DrawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance int) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		if !token.hasPipeline || !token.hasIndexBuffer || indexCount < 0 || instanceCount < 0 || firstIndex < 0 || firstInstance < 0 {
			return
		}
		e.appendLocked(CommandRecord{Type: CommandDrawIndexed, Args: [5]int{indexCount, instanceCount, firstIndex, baseVertex, firstInstance}})
	})
}

func (p *renderPass) DrawIndirect(buf gpu.Buffer, offset int) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		v, ok := buf.(*buffer)
		if !token.hasPipeline || !ok || v == nil || v.device != e.device || v.isDestroyed() || !v.usage.Has(gpu.BufferUsageIndirect) || offset < 0 || offset%4 != 0 || v.size < 16 || offset > v.size-16 {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandDrawIndirect, ResourceID: v.id, Args: [5]int{offset}})
	})
}

func (p *renderPass) End() {
	p.withActive(func(e *commandEncoder, _ *passToken) {
		e.appendLocked(CommandRecord{Type: CommandEnd})
		e.active = nil
		p.active = false
	})
}

type computePass struct {
	encoder *commandEncoder
	token   *passToken
	active  bool
}

func (p *computePass) withActive(fn func(*commandEncoder, *passToken)) {
	e := p.encoder
	e.mu.Lock()
	defer e.mu.Unlock()
	if p.active && e.active == p.token && !e.finished && e.device.alive() {
		fn(e, p.token)
	}
}

func (p *computePass) SetPipeline(pipeline gpu.ComputePipeline) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		v, ok := pipeline.(*computePipeline)
		if !ok || v == nil || v.device != e.device || v.isDestroyed() {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandSetPipeline, ResourceID: v.id})
		token.pipelineID, token.hasPipeline = v.id, true
	})
}

func (p *computePass) SetBindGroup(group int, bg gpu.BindGroup) {
	p.withActive(func(e *commandEncoder, _ *passToken) {
		v, ok := bg.(*bindGroup)
		if group < 0 || !ok || v == nil || v.device != e.device || !v.live() {
			return
		}
		recordBindGroupUses(e, v)
		e.appendLocked(CommandRecord{Type: CommandSetBindGroup, ResourceID: v.id, Group: group})
	})
}

func (p *computePass) DispatchWorkgroups(x, y, z int) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		if !token.hasPipeline || x < 0 || y < 0 || z < 0 {
			return
		}
		e.appendLocked(CommandRecord{Type: CommandDispatch, Args: [5]int{x, y, z}})
	})
}

func (p *computePass) DispatchWorkgroupsIndirect(indirectBuffer gpu.Buffer, offset int) {
	p.withActive(func(e *commandEncoder, token *passToken) {
		v, ok := indirectBuffer.(*buffer)
		if !token.hasPipeline || !ok || v == nil || v.device != e.device || v.isDestroyed() || !v.usage.Has(gpu.BufferUsageIndirect) || offset < 0 || offset%4 != 0 || v.size < 12 || offset > v.size-12 {
			return
		}
		e.useLocked(v.id, AccessRead)
		e.appendLocked(CommandRecord{Type: CommandDispatchIndirect, ResourceID: v.id, Args: [5]int{offset}})
	})
}

func (p *computePass) End() {
	p.withActive(func(e *commandEncoder, _ *passToken) {
		e.appendLocked(CommandRecord{Type: CommandEnd})
		e.active = nil
		p.active = false
	})
}

func recordBindGroupUses(e *commandEncoder, bg *bindGroup) {
	for _, entry := range bg.entries {
		switch {
		case entry.Buffer != nil:
			v := entry.Buffer.(*buffer)
			e.useLocked(v.id, AccessRead)
		case entry.TextureView != nil:
			v := entry.TextureView.(*textureView)
			e.useLocked(v.texture.id, AccessRead)
		case entry.Sampler != nil:
			v := entry.Sampler.(*sampler)
			e.useLocked(v.id, AccessRead)
		}
	}
}

// queue serializes writes and submissions to preserve GPU queue ordering.
type queue struct {
	mu     sync.Mutex
	device *Device
}

func (q *queue) WriteBuffer(bufferArg gpu.Buffer, offset int, data []byte) {
	q.mu.Lock()
	defer q.mu.Unlock()
	b, ok := bufferArg.(*buffer)
	if !ok || b == nil || b.device != q.device || !q.device.alive() || b.isDestroyed() || offset < 0 || offset > b.size || len(data) > b.size-offset ||
		(!b.usage.Has(gpu.BufferUsageCopyDst) && !b.usage.Has(gpu.BufferUsageMapWrite)) {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.destroyed {
		copy(b.data[offset:], data)
	}
}

func (q *queue) WriteTexture(dst gpu.Texture, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevelLayer(dst, 0, 0, data, bytesPerRow, height, width, height)
}

func (q *queue) WriteTextureLevel(dst gpu.Texture, mipLevel int, data []byte, bytesPerRow, width, height int) {
	q.WriteTextureLevelLayer(dst, mipLevel, 0, data, bytesPerRow, height, width, height)
}

func (q *queue) WriteTextureLevelLayer(dst gpu.Texture, mipLevel, layer int, data []byte, bytesPerRow, rowsPerImage, width, height int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	t, ok := dst.(*texture)
	if !ok || t == nil || t.device != q.device || !q.device.alive() || t.isDestroyed() || !t.desc.Usage.Has(gpu.TextureUsageCopyDst) ||
		mipLevel < 0 || mipLevel >= effectiveMips(t.desc) || layer < 0 || layer >= t.desc.DepthOrArrayLayers || width <= 0 || height <= 0 || rowsPerImage < height {
		return
	}
	mipWidth, mipHeight := maxInt(1, t.desc.Width>>mipLevel), maxInt(1, t.desc.Height>>mipLevel)
	bpp := formatBytesPerPixel(t.desc.Format)
	if width > mipWidth || height > mipHeight || bpp == 0 || width > int(^uint(0)>>1)/maxInt(1, bpp) || bytesPerRow < width*bpp {
		return
	}
	need, valid := requiredBufferBytes(0, 1, rowsPerImage, height, bytesPerRow, width*bpp)
	if !valid || need > len(data) {
		return
	}
}

func (q *queue) Submit(buffers ...gpu.CommandBuffer) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.device.alive() {
		q.device.setLastError(gpu.ErrDeviceLost)
		return
	}
	var stream []CommandRecord
	for _, commandBuffer := range buffers {
		b, ok := commandBuffer.(*CommandBuffer)
		if !ok || b == nil || b.device != q.device {
			q.device.setLastError(invalid("command buffer is foreign or nil"))
			return
		}
		stream = append(stream, b.records...)
	}
	q.device.setLastError(q.device.driver.Submit(cloneCommandRecords(stream)))
}

func requiredBufferBytes(offset, depth, rowsPerImage, height, bytesPerRow, rowBytes int) (int, bool) {
	maxIntValue := int(^uint(0) >> 1)
	if offset < 0 || depth <= 0 || rowsPerImage < 0 || height <= 0 || bytesPerRow < 0 || rowBytes < 0 {
		return 0, false
	}
	if depth-1 > 0 && rowsPerImage > maxIntValue/(depth-1) {
		return 0, false
	}
	imageRows := (depth - 1) * rowsPerImage
	if imageRows > 0 && bytesPerRow > maxIntValue/imageRows {
		return 0, false
	}
	imageBytes := imageRows * bytesPerRow
	if height-1 > 0 && bytesPerRow > maxIntValue/(height-1) {
		return 0, false
	}
	rowOffset := (height - 1) * bytesPerRow
	if imageBytes > maxIntValue-rowOffset || imageBytes+rowOffset > maxIntValue-offset || imageBytes+rowOffset+offset > maxIntValue-rowBytes {
		return 0, false
	}
	return imageBytes + rowOffset + offset + rowBytes, true
}

func formatBytesPerPixel(format gpu.TextureFormat) int {
	switch format {
	case gpu.FormatR8Unorm:
		return 1
	case gpu.FormatRG8Unorm:
		return 2
	case gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB, gpu.FormatBGRA8Unorm, gpu.FormatBGRA8UnormSRGB, gpu.FormatRGB10A2Unorm, gpu.FormatR32Uint, gpu.FormatDepth24Plus, gpu.FormatDepth24PlusStencil8, gpu.FormatDepth32Float:
		return 4
	case gpu.FormatRGBA16Float:
		return 8
	case gpu.FormatRGBA32Float:
		return 16
	case gpu.FormatDepth16Unorm:
		return 2
	}
	return 0
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
