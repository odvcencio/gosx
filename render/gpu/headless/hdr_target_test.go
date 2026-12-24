package headless

import (
	"math"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

// TestFloatTargetKeepsBrightColors checks that a half-float color target stores
// and blends values above one, and that an 8-bit target still clamps them.
func TestFloatTargetKeepsBrightColors(t *testing.T) {
	d, _ := New(4, 4)
	defer d.Destroy()
	additive := &gpu.BlendState{
		Color: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd},
		Alpha: gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOne, Operation: gpu.BlendOpAdd},
	}
	for _, tc := range []struct {
		name   string
		format gpu.TextureFormat
		want   [4]float32
	}{
		{"float", gpu.FormatRGBA16Float, [4]float32{4.5, 0.75, 0, 1}},
		{"bytes", gpu.FormatRGBA8Unorm, [4]float32{1, 192.0 / 255, 0, 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := d.CreateTexture(gpu.TextureDesc{
				Width: 2, Height: 2, Format: tc.format, Usage: gpu.TextureUsageRenderAttachment,
			})
			if err != nil {
				t.Fatal(err)
			}
			tex := raw.(*Texture)
			target := rasterTarget{tex: tex, texLayer: -1, width: 2, height: 2}
			writeRasterColor(target, 1, 1, [4]float32{3, 0.5, 0, 0.5})
			target.blend = additive
			writeRasterColor(target, 1, 1, [4]float32{1.5, 0.25, 0, 0.5})

			got := readRasterColor(target, tc.format == gpu.FormatRGBA16Float, 1, 1)
			for i := range got {
				if math.Abs(float64(got[i]-tc.want[i])) > 1.0/255 {
					t.Fatalf("texel = %v, want %v", got, tc.want)
				}
			}
			if c := readTextureRGBA(tex, -1, 1, 1); c.R != 255 {
				t.Fatalf("8-bit view of a bright red = %d, want 255", c.R)
			}
		})
	}
}

// TestFloat32ToHalfCarriesIntoTheExponent covers values whose mantissa rounds
// up to the next power of two.
func TestFloat32ToHalfCarriesIntoTheExponent(t *testing.T) {
	for _, tc := range []struct {
		in   float32
		want uint16
	}{
		{0.99999, 0x3c00}, {1, 0x3c00}, {3.99999, 0x4400}, {0.5, 0x3800}, {-1.99999, 0xc000},
	} {
		if got := float32ToHalf(tc.in); got != tc.want {
			t.Errorf("float32ToHalf(%v) = %#04x, want %#04x", tc.in, got, tc.want)
		}
	}
}
