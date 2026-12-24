package headless

import (
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

// TestTrianglesShareAnEdgeWithoutOverlap draws two half-covering triangles that
// share an edge through pixel centers. Every pixel must be drawn exactly once,
// whichever way the triangles wind.
func TestTrianglesShareAnEdgeWithoutOverlap(t *testing.T) {
	const size = 8
	device, _ := New(size, size)
	defer device.Destroy()
	additive := &gpu.BlendState{
		Color: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd},
		Alpha: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd},
	}
	corner := func(x, y float32) rasterVertex {
		return rasterVertex{x: x, y: y, invW: 1, color: [4]float32{0.25, 0, 0, 0}}
	}
	a, b, c, d := corner(1.5, 1.5), corner(6.5, 1.5), corner(6.5, 6.5), corner(1.5, 6.5)
	for name, triangles := range map[string][2][3]rasterVertex{
		"one winding":    {{a, b, c}, {a, c, d}},
		"other winding":  {{a, c, b}, {a, d, c}},
		"mixed":          {{a, b, c}, {a, d, c}},
		"other diagonal": {{a, b, d}, {b, c, d}},
	} {
		t.Run(name, func(t *testing.T) {
			raw, err := device.CreateTexture(gpu.TextureDesc{
				Width: size, Height: size, Format: gpu.FormatRGBA16Float, Usage: gpu.TextureUsageRenderAttachment,
			})
			if err != nil {
				t.Fatal(err)
			}
			target := rasterTarget{tex: raw.(*Texture), texLayer: -1, width: size, height: size, blend: additive}
			for _, triangle := range triangles {
				rasterizeTriangle(target, triangle, nil)
			}
			for y := range size {
				for x := range size {
					// The square starts and ends on pixel centers. Its top and left
					// edges are in, its bottom and right edges are out.
					want := float32(0)
					if x >= 1 && x < 6 && y >= 1 && y < 6 {
						want = 0.25
					}
					if got := readRasterColor(target, true, x, y)[0]; got != want {
						t.Errorf("pixel %d,%d holds %v, want %v", x, y, got, want)
					}
				}
			}
		})
	}
}
