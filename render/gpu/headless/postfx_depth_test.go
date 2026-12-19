package headless

import (
	"encoding/binary"
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/render/gpu"
)

func depthEffectProbe(t *testing.T, params [4]float32) (*BindGroup, postTarget) {
	t.Helper()
	d, _ := New(5, 5)
	makeTarget := func(f gpu.TextureFormat) *Texture {
		tex, err := d.CreateTexture(gpu.TextureDesc{Width: 5, Height: 5, Format: f})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(tex.Destroy)
		return tex.(*Texture)
	}
	src, depth := makeTarget(gpu.FormatRGBA8Unorm), makeTarget(gpu.FormatDepth32Float)
	for y := 0; y < 5; y++ {
		for x := 0; x < 5; x++ {
			writeDepth(depth, 0, x, y, 0.5)
		}
	}
	writeDepth(depth, 0, 2, 2, 1)
	writeTextureRGBA(src, 0, 2, 2, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	uniform, err := d.CreateBuffer(gpu.BufferDesc{Size: 16, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(uniform.Destroy)
	var bytes [16]byte
	for i, v := range params {
		binary.LittleEndian.PutUint32(bytes[4*i:], math.Float32bits(v))
	}
	d.Queue().WriteBuffer(uniform, 0, bytes[:])
	bg := &BindGroup{desc: gpu.BindGroupDesc{Entries: []gpu.BindGroupEntry{
		{Binding: 0, TextureView: src.CreateView()},
		{Binding: 2, TextureView: depth.CreateView()},
		{Binding: 3, Buffer: uniform, Size: 16},
	}}}
	return bg, postTarget{w: 5, h: 5}
}

func TestDepthEffectsSampleTheNativeBindings(t *testing.T) {
	for _, tc := range []struct {
		name, kind string
		params     [4]float32
		want       float32
	}{
		{"eight occluders", "ssao", [4]float32{1, 0.5, 0}, 0.5},
		{"visibility floor", "ssao", [4]float32{1, 2, 0}, 0.15},
		{"equal bias", "ssao", [4]float32{1, 1, 0.5}, 1},
		{"focused", "dof", [4]float32{1, 2, 1}, 1},
		{"one texel", "dof", [4]float32{0, 1, 1}, 0.22},
		{"half texel", "dof", [4]float32{0.5, 1, 1}, 0.22 + 4*0.14*0.5 + 2*0.11*0.25},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bg, target := depthEffectProbe(t, tc.params)
			shade := postFragmentFor("bundle.postfx."+tc.kind, bg, target)
			if shade == nil {
				t.Fatal("no fragment")
			}
			for ch, v := range shade([2]float32{.5, .5}) {
				if absf(v-tc.want) > 1e-5 {
					t.Fatalf("channel %d = %v, want %v", ch, v, tc.want)
				}
			}
			bg.desc.Entries = bg.desc.Entries[:1]
			if postFragmentFor("bundle.postfx."+tc.kind, bg, target) != nil {
				t.Fatal("missing depth must preserve input")
			}
		})
	}
}

func TestFXAADirectionalFilter(t *testing.T) {
	bg, target := depthEffectProbe(t, [4]float32{})
	shade := postFragmentFor("bundle.fxaa311", bg, target)
	uv := [2]float32{.5, .5}
	if v := shade(uv)[1]; v != 1 {
		t.Fatalf("zero direction changed center to %g", v)
	}
	// One lit diagonal sample gives the normalized direction (32/33,32/33).
	writeTextureRGBA(postBindTexture(bg, 0), 0, 1, 3, color.RGBA{G: 255, A: 255})
	const want = 0.5 * ((1-16.0/99)*(1-16.0/99) + (1-16.0/33)*(1-16.0/33))
	if v := shade(uv)[1]; absf(v-want) > 1e-5 {
		t.Fatalf("filtered green = %g, want %g", v, want)
	}
}
