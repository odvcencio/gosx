package bundle

import (
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// TestSpritesEncodeForTheSurface checks the two flags of spritesWGSL. A plain
// surface takes the bytes of the image as they are.
func TestSpritesEncodeForTheSurface(t *testing.T) {
	for _, tc := range []struct {
		format     gpu.TextureFormat
		srgb       bool
		decode, pq float32
	}{
		{gpu.FormatBGRA8Unorm, true, 0, 0},
		{gpu.FormatBGRA8UnormSRGB, true, 1, 0},
		{gpu.FormatRGB10A2Unorm, true, 1, 1},
		{gpu.FormatBGRA8Unorm, false, 0, 0},
	} {
		device := newFakeDevice()
		device.format = tc.format
		r, err := New(Config{Device: device, Surface: fakeSurface{}, SRGBColors: tc.srgb})
		if err != nil {
			t.Fatal(err)
		}
		defer r.Destroy()
		if err := r.RegisterRGBATexture("/flag", []byte{255, 0, 0, 255}, 1, 1); err != nil {
			t.Fatal(err)
		}
		if err := r.Frame(engine.RenderBundle{Sprites: []engine.RenderSprite{{Src: "/flag", Width: 8, Height: 8}}}, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		at := func(i int) float32 { return math.Float32frombits(binary.LittleEndian.Uint32(r.spriteScratch[32+i*4:])) }
		if at(0) != 1 || at(1) != tc.decode || at(2) != tc.pq {
			t.Errorf("%v: opacity %v, decode %v, PQ %v", tc.format, at(0), at(1), at(2))
		}
	}
}

func TestRegisteringASpriteImageAgainReplacesIt(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := engine.RenderBundle{Sprites: []engine.RenderSprite{{Src: "/flag", Width: 8, Height: 8}}}
	frame := func() (width float64) {
		t.Helper()
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		if len(r.spriteDraws) == 0 {
			return 0
		}
		return r.spriteDraws[0].image.width
	}
	if got := frame(); got != 0 || len(r.Stats().Unsupported) != 1 {
		t.Errorf("a missing image has width %v and %d notes", got, len(r.Stats().Unsupported))
	}
	for _, width := range []int{1, 2} {
		if err := r.RegisterRGBATexture("/flag", make([]byte, width*4), width, 1); err != nil {
			t.Fatal(err)
		}
		if got := frame(); got != float64(width) || len(r.Stats().Unsupported) != 0 {
			t.Errorf("width %v, want %d; notes %+v", got, width, r.Stats().Unsupported)
		}
	}
}
