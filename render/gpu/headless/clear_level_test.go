package headless

import (
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

// TestClearingALevelKeepsTheOthers draws into one mip level of a texture.
func TestClearingALevelKeepsTheOthers(t *testing.T) {
	d, _ := New(4, 4)
	texture, err := d.CreateTexture(gpu.TextureDesc{Width: 4, Height: 4, MipLevelCount: 2, Format: gpu.FormatRGBA8Unorm})
	if err != nil {
		t.Fatal(err)
	}
	enc := d.CreateCommandEncoder()
	for level, red := range []float64{1, 0} {
		enc.BeginRenderPass(gpu.RenderPassDesc{ColorAttachments: []gpu.RenderPassColorAttachment{{
			View:   texture.CreateViewDesc(gpu.TextureViewDesc{BaseMipLevel: level, MipLevelCount: 1}),
			LoadOp: gpu.LoadOpClear, ClearValue: gpu.Color{R: red, G: 1, A: 1},
		}}}).End()
	}
	own := texture.(*Texture)
	if large, small := own.levelData(0), own.levelData(1); large[0] != 255 || small[0] != 0 || small[1] != 255 {
		t.Errorf("the levels start with %v and %v, want 255 and 0 255", large[:4], small[:4])
	}
}
