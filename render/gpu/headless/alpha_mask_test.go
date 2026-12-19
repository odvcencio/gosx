package headless

import (
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func TestShadowMaskPreservesHolesBeforeDepthWrite(t *testing.T) {
	d, _ := New(16, 16)
	depth, err := d.CreateTexture(gpu.TextureDesc{Width: 16, Height: 16, Format: gpu.FormatDepth32Float, Usage: gpu.TextureUsageRenderAttachment})
	if err != nil {
		t.Fatal(err)
	}
	pipeline, err := d.CreateRenderPipeline(gpu.RenderPipelineDesc{Label: "bundle.shadow.mask", DepthStencil: &gpu.DepthStencilState{Format: gpu.FormatDepth32Float, DepthWriteEnabled: true, DepthCompare: gpu.CompareLess}})
	if err != nil {
		t.Fatal(err)
	}
	tex, err := d.CreateTexture(gpu.TextureDesc{Width: 2, Height: 1, Format: gpu.FormatRGBA8UnormSRGB, Usage: gpu.TextureUsageTextureBinding})
	if err != nil {
		t.Fatal(err)
	}
	copy(tex.(*Texture).data, []byte{255, 255, 255, 0, 255, 255, 255, 255})
	positions := &Buffer{data: float32Bytes([]float32{-1, -1, 0.25, 1, -1, 0.25, 1, 1, 0.25, -1, -1, 0.25, 1, 1, 0.25, -1, 1, 0.25})}
	uvs := &Buffer{data: float32Bytes([]float32{0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1})}
	for _, tc := range []struct {
		opacity, cutoff float32
		left, right     bool
	}{
		{1, 0.5, false, true}, {0.25, 0.5, false, false}, {1, 0, true, true},
	} {
		params := make([]float32, 32)
		params[3], params[17] = tc.opacity, tc.cutoff
		bg := &BindGroup{desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
			{Binding: 0, Buffer: &Buffer{data: float32Bytes(params)}, Size: 128},
			{Binding: 1, TextureView: tex.CreateView()},
		}}}
		enc := d.CreateCommandEncoder()
		pass := enc.BeginRenderPass(gpu.RenderPassDesc{DepthStencilAttachment: &gpu.RenderPassDepthStencilAttachment{View: depth.CreateView(), DepthLoadOp: gpu.LoadOpClear, DepthStoreOp: gpu.StoreOpStore, DepthClearValue: 1}})
		pass.SetPipeline(pipeline)
		pass.SetVertexBuffer(0, positions)
		pass.SetVertexBuffer(2, uvs)
		pass.SetBindGroup(1, bg)
		pass.Draw(6, 1, 0, 0)
		pass.End()
		d.Queue().Submit(enc.Finish())
		left := readDepth(depth.(*Texture), -1, 4, 8) < 1
		right := readDepth(depth.(*Texture), -1, 12, 8) < 1
		if left != tc.left || right != tc.right {
			t.Fatalf("opacity %g, cutoff %g: depth on left=%t right=%t, want %t %t", tc.opacity, tc.cutoff, left, right, tc.left, tc.right)
		}
	}
}
