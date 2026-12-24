package headless_test

import (
	"image/color"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu/headless"
)

// drawSprites draws sprites over a dark gray 40 by 30 picture. The image /half
// is red on its left half and see-through white on its right half, and /blue is
// blue.
func drawSprites(t *testing.T, b engine.RenderBundle) func(x, y int) color.RGBA {
	t.Helper()
	device, surface := headless.New(40, 30)
	r, err := bundle.New(bundle.Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	half := make([]byte, 0, 8*4*4)
	for range 4 {
		for x := range 8 {
			if x < 4 {
				half = append(half, 255, 0, 0, 255)
			} else {
				half = append(half, 255, 255, 255, 0)
			}
		}
	}
	if err := r.RegisterRGBATexture("/half", half, 8, 4); err != nil {
		t.Fatal(err)
	}
	if err := r.RegisterRGBATexture("/blue", []byte{0, 0, 255, 255}, 1, 1); err != nil {
		t.Fatal(err)
	}
	b.Background = "#202020"
	b.Camera = engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50}
	for range 2 { // The second frame finds everything in the caches.
		if err := r.Frame(b, 40, 30, 0); err != nil {
			t.Fatal(err)
		}
	}
	if notes := r.Stats().Unsupported; len(notes) != 0 {
		t.Errorf("notes: %+v", notes)
	}
	return device.Framebuffer().RGBAAt
}

var (
	spriteRed  = color.RGBA{255, 0, 0, 255}
	spriteBlue = color.RGBA{0, 0, 255, 255}
	spriteGray = color.RGBA{0x20, 0x20, 0x20, 255}
)

func TestSpritesFillTheirBox(t *testing.T) {
	at := engine.RenderPoint{X: 20, Y: 15}
	for name, tc := range map[string]struct {
		sprite engine.RenderSprite
		want   map[[2]int]color.RGBA
	}{
		// The box runs from 12 to 28 and from 7 to 23. The image is twice as wide
		// as high, so it takes the middle half of the height.
		"contain": {engine.RenderSprite{Width: 16, Height: 16}, map[[2]int]color.RGBA{
			{12, 11}: spriteRed, {17, 18}: spriteRed, {11, 15}: spriteGray, {14, 10}: spriteGray, {14, 19}: spriteGray, {24, 15}: spriteGray}},
		"fill": {engine.RenderSprite{Width: 16, Height: 16, Fit: "fill"}, map[[2]int]color.RGBA{
			{12, 7}: spriteRed, {17, 22}: spriteRed, {14, 6}: spriteGray, {14, 23}: spriteGray, {24, 15}: spriteGray}},
		// The left and the right quarter of the image fall outside the box.
		"cover": {engine.RenderSprite{Width: 16, Height: 16, Fit: "cover"}, map[[2]int]color.RGBA{
			{12, 7}: spriteRed, {17, 22}: spriteRed, {24, 15}: spriteGray}},
		"anchor and offset": {engine.RenderSprite{Width: 16, Height: 8, AnchorX: 1e-30, AnchorY: 1, OffsetX: 2, OffsetY: -3}, map[[2]int]color.RGBA{
			{22, 4}: spriteRed, {27, 11}: spriteRed, {21, 8}: spriteGray, {24, 12}: spriteGray, {24, 3}: spriteGray}},
		"half opacity": {engine.RenderSprite{Width: 16, Height: 8, Opacity: 0.5}, map[[2]int]color.RGBA{
			{14, 15}: {144, 16, 16, 255}, {24, 15}: spriteGray}},
	} {
		tc.sprite.Src, tc.sprite.Position = "/half", at
		pixel := drawSprites(t, engine.RenderBundle{Sprites: []engine.RenderSprite{tc.sprite}})
		for p, want := range tc.want {
			got := pixel(p[0], p[1])
			if max(got.R, want.R)-min(got.R, want.R) > 2 || max(got.G, want.G)-min(got.G, want.G) > 2 || max(got.B, want.B)-min(got.B, want.B) > 2 {
				t.Errorf("%s: pixel %v = %v, want %v", name, p, got, want)
			}
		}
	}
}

// TestSpriteEdgesKeepTheirColor stretches the border between red and see-through
// white. Straight alpha would mix white into it.
func TestSpriteEdgesKeepTheirColor(t *testing.T) {
	pixel := drawSprites(t, engine.RenderBundle{Sprites: []engine.RenderSprite{{Src: "/half", Position: engine.RenderPoint{X: 20, Y: 15}, Width: 40, Height: 20}}})
	last := pixel(16, 15)
	for x := 17; x < 24; x++ {
		c := pixel(x, 15)
		if c.G > 0x21 || c.R > last.R {
			t.Errorf("pixel %d = %v after %v, want red that fades to gray", x, c, last)
		}
		last = c
	}
}

func TestSpritesStackAndHideAsOnThePage(t *testing.T) {
	sprite := func(src string, priority, depth float64) engine.RenderSprite {
		return engine.RenderSprite{Src: src, Position: engine.RenderPoint{X: 20, Y: 15}, Width: 16, Height: 8, Fit: "fill", Priority: priority, Depth: depth}
	}
	box := func(z, x float64) engine.RenderInstancedMesh {
		return engine.RenderInstancedMesh{Kind: "cube", Size: 1, InstanceCount: 1, Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1}}
	}
	hidden := sprite("/blue", 0, 5)
	hidden.Occlude = true
	dark := []engine.RenderMaterial{{Kind: "flat", Color: "#00ff00", Opacity: 1}}
	for name, tc := range map[string]struct {
		bundle engine.RenderBundle
		want   color.RGBA
	}{
		"the nearer sprite is on top":         {engine.RenderBundle{Sprites: []engine.RenderSprite{sprite("/blue", 0, 3), sprite("/half", 0, 4)}}, spriteBlue},
		"priority comes before depth":         {engine.RenderBundle{Sprites: []engine.RenderSprite{sprite("/half", 2, 4), sprite("/blue", 0, 3)}}, spriteRed},
		"the later sprite wins a tie":         {engine.RenderBundle{Sprites: []engine.RenderSprite{sprite("/half", 0, 3), sprite("/blue", 0, 3)}}, spriteBlue},
		"a mesh in front hides":               {engine.RenderBundle{Materials: dark, InstancedMeshes: []engine.RenderInstancedMesh{box(2, 0)}, Sprites: []engine.RenderSprite{hidden}}, color.RGBA{0, 255, 0, 255}},
		"a mesh behind does not":              {engine.RenderBundle{Materials: dark, InstancedMeshes: []engine.RenderInstancedMesh{box(-2, 0)}, Sprites: []engine.RenderSprite{hidden}}, spriteBlue},
		"a mesh beside does not":              {engine.RenderBundle{Materials: dark, InstancedMeshes: []engine.RenderInstancedMesh{box(2, 1.6)}, Sprites: []engine.RenderSprite{hidden}}, spriteBlue},
		"without Occlude a sprite is on top":  {engine.RenderBundle{Materials: dark, InstancedMeshes: []engine.RenderInstancedMesh{box(2, 0)}, Sprites: []engine.RenderSprite{sprite("/blue", 0, 5)}}, spriteBlue},
		"an opacity of scene.Zero is nothing": {engine.RenderBundle{Sprites: []engine.RenderSprite{{Src: "/blue", Position: engine.RenderPoint{X: 20, Y: 15}, Width: 9, Height: 9, Opacity: 1e-30}}}, spriteGray},
	} {
		if got := drawSprites(t, tc.bundle)(14, 15); name != "a mesh in front hides" && got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
		if got := drawSprites(t, tc.bundle)(20, 15); name == "a mesh in front hides" && got.B > 40 {
			t.Errorf("%s: %v, want the mesh", name, got)
		}
	}
}
