package headless

import (
	"encoding/binary"
	"m31labs.dev/gosx/render/gpu"
	"testing"
)

func TestIndexedDrawDepth(t *testing.T) {
	for _, format := range []gpu.IndexFormat{gpu.IndexFormatUint16, gpu.IndexFormatUint32} {
		d, _ := New(16, 16)
		depth, err := d.CreateTexture(gpu.TextureDesc{Width: 16, Height: 16, Format: gpu.FormatDepth32Float, Usage: gpu.TextureUsageRenderAttachment})
		if err != nil {
			t.Fatal(err)
		}
		pipeline, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{Label: "bundle.shadow", DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLess}})
		if err != nil {
			t.Fatal(err)
		}
		positions := &Buffer{data: float32Bytes([]float32{-0.9, -0.9, 0.25, 0.9, -0.9, 0.25, 0, 0.9, 0.25})}
		indices := &Buffer{}
		for _, i := range []uint32{99, 1, 2, 3} {
			if format == gpu.IndexFormatUint16 {
				indices.data = binary.LittleEndian.AppendUint16(indices.data, uint16(i))
			} else {
				indices.data = binary.LittleEndian.AppendUint32(indices.data, i)
			}
		}
		enc := d.CreateCommandEncoder()
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{View: depth.CreateView(), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}})
		pass.SetPipeline(pipeline)
		pass.SetVertexBuffer(0, positions)
		pass.DrawIndexed(3, 1, 1, -1, 0)
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 2, -1, 0)
		pass.DrawIndexed(3, 1, 0, -1, 0)
		pass.DrawIndexed(3, 1, int(^uint(0)>>1), -1, 0)
		if got := readDepth(depth.(*Texture), -1, 8, 8); got != 1 {
			t.Fatalf("invalid index altered depth %v", got)
		}
		pass.DrawIndexed(3, 1, 1, -1, 0)
		pass.End()
		d.Queue().Submit(enc.Finish())
		if got := readDepth(depth.(*Texture), -1, 8, 8); got >= 1 {
			t.Fatalf("index format %d produced no sample, depth %v", format, got)
		}
	}
}

func TestIndexedDrawRejectsInvalidRangesAndHonorsBaseVertex(t *testing.T) {
	for _, format := range []gpu.IndexFormat{gpu.IndexFormatUint16, gpu.IndexFormatUint32} {
		d, _ := New(16, 16)
		depth, err := d.CreateTexture(gpu.TextureDesc{Width: 16, Height: 16, Format: gpu.FormatDepth32Float, Usage: gpu.TextureUsageRenderAttachment})
		if err != nil {
			t.Fatal(err)
		}
		pipeline, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{Label: "bundle.shadow", DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLess}})
		if err != nil {
			t.Fatal(err)
		}
		positions := &Buffer{data: float32Bytes([]float32{
			0, 0, 0.25, 0, 0, 0.25, 0, 0, 0.25,
			-0.9, -0.9, 0.25, 0.9, -0.9, 0.25, 0, 0.9, 0.25,
		})}
		indices := &Buffer{}
		appendIndices := func(values ...uint32) {
			indices.data = nil
			for _, value := range values {
				if format == gpu.IndexFormatUint16 {
					indices.data = binary.LittleEndian.AppendUint16(indices.data, uint16(value))
				} else {
					indices.data = binary.LittleEndian.AppendUint32(indices.data, value)
				}
			}
		}
		enc := d.CreateCommandEncoder()
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{View: depth.CreateView(), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}})
		pass.SetPipeline(pipeline)
		pass.SetVertexBuffer(0, positions)
		appendIndices()
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 0, 0, 0) // empty index buffer
		appendIndices(0, 0, 0)
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 0, 0, 0) // degenerate triangle
		appendIndices(0, 1, 2)
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 1, 0, 0)  // firstIndex beyond the buffer
		pass.DrawIndexed(3, 1, 0, -1, 0) // baseVertex resolves index zero out of bounds
		indices.data = append(indices.data, 0xff)
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 0, 0, 0) // misaligned index storage
		pass.SetIndexBuffer(&Buffer{}, format)
		pass.DrawIndexed(3, 1, 0, 0, 0)
		pass.SetIndexBuffer(indices, gpu.IndexFormat(99))
		pass.DrawIndexed(3, 1, 0, 0, 0)
		if got := readDepth(depth.(*Texture), -1, 8, 8); got != 1 {
			t.Fatalf("index format %d invalid draw changed depth: %v", format, got)
		}

		// firstIndex selects the final three elements, and baseVertex moves
		// them from the degenerate vertices to the visible triangle.
		appendIndices(0, 0, 0, 0, 1, 2)
		pass.SetIndexBuffer(indices, format)
		pass.DrawIndexed(3, 1, 3, 3, 0)
		pass.End()
		d.Queue().Submit(enc.Finish())
		if got := readDepth(depth.(*Texture), -1, 8, 8); got >= 1 {
			t.Fatalf("index format %d did not apply baseVertex, depth %v", format, got)
		}
	}
}

func TestTextureSharesRGBA8MipStorage(t *testing.T) {
	d, _ := New(1, 1)
	for _, fmt := range []gpu.TextureFormat{gpu.FormatRGBA8Unorm, gpu.FormatRGBA8UnormSRGB} {
		texture, err := d.CreateTexture(gpu.TextureDesc{Width: 4, Height: 4, MipLevelCount: 3, DepthOrArrayLayers: 2, Format: fmt})
		if err != nil {
			t.Fatal(err)
		}
		tex := texture.(*Texture)
		for level, pixels := range tex.mipRGBA {
			data := tex.mipData[level]
			if &pixels[0] != &data[0] || len(pixels)*2 != len(data) || cap(pixels) != len(pixels) {
				t.Errorf("level %d does not share exactly layer zero", level)
			}
		}
	}
	for _, bad := range []gpu.TextureDesc{{Width: -1, Height: 4}, {Width: 4, Height: 4, MipLevelCount: 1 << 28}, {Width: int(^uint(0) >> 1), Height: 8}, {Width: 100, Height: 100, DepthOrArrayLayers: int(^uint(0) >> 1)}} {
		bad.Format = gpu.FormatRGBA8Unorm
		if _, err := d.CreateTexture(bad); err == nil {
			t.Errorf("accepted invalid texture %#v", bad)
		}
	}
}
