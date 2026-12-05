package ref_test

import (
	"image"
	"image/color"
	"math"
	"testing"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/lit2d/ref"
)

// plainOracle is a 8x6 view oracle with a black sky and no palette.
func plainOracle(t *testing.T) *ref.Oracle {
	t.Helper()
	o, err := ref.New(lit2d.Config{Width: 8, Height: 6})
	if err != nil {
		t.Fatal(err)
	}
	env := lit2d.DefaultEnv(8, 6)
	env.Sky = lit2d.SkyEnv{}
	if err := o.SetEnv(&env); err != nil {
		t.Fatal(err)
	}
	return o
}

func worldFrame(f *lit2d.Frame, cam lit2d.Camera, layers ...lit2d.LayerState) {
	f.Reset(cam, 0)
	w := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Parallax: [2]float64{1, 1}})
	f.SkyClass = w
	for _, l := range layers {
		l.Class = w
		f.Layer(l)
	}
}

type pix struct {
	albedo, aux [4]uint8
	mat         [2]uint8
	depth       uint8
}

func at(tg *ref.Targets, x, y int) pix {
	i := y*tg.BW + x
	var p pix
	copy(p.albedo[:], tg.Albedo[i*4:i*4+4])
	copy(p.aux[:], tg.Aux[i*4:i*4+4])
	copy(p.mat[:], tg.Mat[i*2:i*2+2])
	p.depth = tg.Depth[i]
	return p
}

func TestClearAndSky(t *testing.T) {
	o := plainOracle(t)
	f := lit2d.NewFrame(0, 0, 0)
	worldFrame(f, lit2d.Camera{Zoom: 1})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	tg := o.Targets()
	if tg.BW != 10 || tg.BH != 8 {
		t.Fatalf("buffer %dx%d, want 10x8 (view + 1 px pad each side)", tg.BW, tg.BH)
	}
	for y := 0; y < tg.BH; y++ {
		for x := 0; x < tg.BW; x++ {
			want := pix{aux: [4]uint8{255, 0, 128, 128}, depth: 255}
			if got := at(tg, x, y); got != want {
				t.Fatalf("(%d,%d) = %+v, want %+v", x, y, got, want)
			}
		}
	}
}

func TestLayerPlacementClipAndDiscard(t *testing.T) {
	o := plainOracle(t)
	art := newBuf(4, 3, true)
	for y := 0; y < 3; y++ {
		for x := 0; x < 4; x++ {
			if (x+y)%2 == 0 { // checker: odd texels stay empty (depth byte 0)
				put(art, x, y, texel{r: uint8(10 + x), g: uint8(20 + y), b: 30, occ: 7, z: uint8(100 + x), emis: 5, nx: 130, ny: 126, mat: uint8(1 + x), ao: uint8(9 + y)})
			}
		}
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: art, Origin: image.Pt(2, 1)}}); err != nil {
		t.Fatal(err)
	}
	f := lit2d.NewFrame(0, 0, 0)
	// camera (3.9, 0.2): scroll = floor(cam) - 1 = (2, -1). Origin = (2,1)+(1,0).
	// texel = buffer + scroll - origin => buffer = texel - scroll + origin = texel + (1, 2)... checked below.
	worldFrame(f, lit2d.Camera{X: 3.9, Y: 0.2, Zoom: 1}, lit2d.LayerState{ID: 0, Origin: [2]int32{1, 0}})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	tg := o.Targets()
	ox, oy := 2+1-2, 1+0-(-1) // buffer position of texel (0,0): origin - scroll
	for y := 0; y < tg.BH; y++ {
		for x := 0; x < tg.BW; x++ {
			got := at(tg, x, y)
			lx, ly := x-ox, y-oy
			if lx >= 0 && ly >= 0 && lx < 4 && ly < 3 && (lx+ly)%2 == 0 {
				want := pix{albedo: [4]uint8{uint8(10 + lx), uint8(20 + ly), 30, 7}, aux: [4]uint8{uint8(100 + lx), 5, 130, 126}, mat: [2]uint8{uint8(1 + lx), uint8(9 + ly)}, depth: uint8(100 + lx)}
				if got != want {
					t.Fatalf("(%d,%d) texel (%d,%d): got %+v want %+v", x, y, lx, ly, got, want)
				}
			} else if got.depth != 255 {
				t.Fatalf("(%d,%d) outside art or empty texel was written: %+v", x, y, got)
			}
		}
	}
	// A layer without material bytes writes gMat 0,0 over what was there.
	noMat := newBuf(2, 2, false)
	fillRect(noMat, 0, 0, 2, 2, tx(1, 2, 3, 50))
	if err := o.SetLayers([]lit2d.Layer{{Pix: art}, {Pix: noMat}}); err != nil {
		t.Fatal(err)
	}
	worldFrame(f, lit2d.Camera{Zoom: 1}, lit2d.LayerState{ID: 0}, lit2d.LayerState{ID: 1})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	if p := at(o.Targets(), 1, 1); p.mat != [2]uint8{0, 0} || p.depth != 50 {
		t.Fatalf("material-less layer: %+v", p)
	}
}

func TestDepthTest(t *testing.T) {
	o := plainOracle(t)
	mk := func(z uint8, r uint8) *lit2d.Buffer {
		b := newBuf(1, 1, false)
		put(b, 0, 0, tx(r, 0, 0, z))
		return b
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: mk(100, 1)}, {Pix: mk(100, 2)}, {Pix: mk(101, 3)}, {Pix: mk(99, 4)}, {Pix: mk(255, 5)}}); err != nil {
		t.Fatal(err)
	}
	f := lit2d.NewFrame(0, 0, 0)
	tests := []struct {
		order []uint32
		want  uint8
	}{
		{[]uint32{0, 1}, 2},    // equal depth: later draw wins (LEQUAL)
		{[]uint32{1, 0}, 1},    //
		{[]uint32{0, 2}, 1},    // deeper layer drawn later loses
		{[]uint32{2, 0}, 1},    // nearer layer drawn later wins
		{[]uint32{0, 3, 2}, 4}, // nearest wins whatever the order
		{[]uint32{4}, 5},       // sky-depth layer pixel replaces the sky (255 <= 255)
	}
	for _, tt := range tests {
		var ls []lit2d.LayerState
		for _, id := range tt.order {
			ls = append(ls, lit2d.LayerState{ID: id})
		}
		// Layer art is 1x1; place texel (0,0) on buffer pixel (1,1) with scroll -1.
		worldFrame(f, lit2d.Camera{Zoom: 1}, ls...)
		if _, err := o.Submit(f); err != nil {
			t.Fatal(err)
		}
		if got := at(o.Targets(), 1, 1).albedo[0]; got != tt.want {
			t.Errorf("order %v: got %d want %d", tt.order, got, tt.want)
		}
	}
}

// refTransform is an independent model of the sprite transform: build the
// destination image by mirroring, then turning one quarter at a time.
func refTransform(src [][]int, f lit2d.Flip) [][]int {
	img := src
	if f&lit2d.FlipX != 0 {
		out := make([][]int, len(img))
		for y := range img {
			out[y] = make([]int, len(img[y]))
			for x := range img[y] {
				out[y][len(img[y])-1-x] = img[y][x]
			}
		}
		img = out
	}
	if f&lit2d.FlipY != 0 {
		out := make([][]int, len(img))
		for y := range img {
			out[len(img)-1-y] = img[y]
		}
		img = out
	}
	q := 0
	if f&lit2d.Rotate90 != 0 {
		q++
	}
	if f&lit2d.Rotate180 != 0 {
		q += 2
	}
	for ; q%4 > 0; q-- {
		h, w := len(img), len(img[0])
		out := make([][]int, w)
		for y := range out {
			out[y] = make([]int, h)
		}
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				out[x][h-1-y] = img[y][x] // clockwise
			}
		}
		img = out
		if q%4 == 1 {
			break
		}
	}
	return img
}

func TestSpriteTransforms(t *testing.T) {
	const sw, sh = 3, 2
	for flip := lit2d.Flip(0); flip < 16; flip++ {
		o := plainOracle(t)
		atlas := newBuf(5, 4, true)
		src := make([][]int, sh)
		for y := 0; y < sh; y++ {
			src[y] = make([]int, sw)
			for x := 0; x < sw; x++ {
				id := 1 + y*sw + x
				src[y][x] = id
				// Atlas rectangle starts at (1,1). Albedo r = id; normal encodes its position.
				put(atlas, 1+x, 1+y, texel{r: uint8(id), z: 9, nx: uint8(128 + 20*(x-1)), ny: uint8(128 + 30*y - 15)})
			}
		}
		if err := o.SetAtlas(1, atlas); err != nil {
			t.Fatal(err)
		}
		f := lit2d.NewFrame(1, 0, 0)
		worldFrame(f, lit2d.Camera{Zoom: 1})
		f.Sprite(lit2d.Sprite{Atlas: 1, Src: image.Rect(1, 1, 1+sw, 1+sh), X: 2, Y: 1, Z: 50, Flip: flip, Emission: 255})
		if _, err := o.Submit(f); err != nil {
			t.Fatal(err)
		}
		want := refTransform(src, flip)
		dw, dh := ref.SpriteSize(sw, sh, flip)
		if len(want) != dh || len(want[0]) != dw {
			t.Fatalf("flip %d: refTransform %dx%d, SpriteSize %dx%d", flip, len(want[0]), len(want), dw, dh)
		}
		tg := o.Targets()
		for y := 0; y < tg.BH; y++ {
			for x := 0; x < tg.BW; x++ {
				p := at(tg, x, y)
				lx, ly := x-3, y-2 // buffer = world - floor(cam) + 1
				if lx >= 0 && ly >= 0 && lx < dw && ly < dh {
					if int(p.albedo[0]) != want[ly][lx] || p.depth != 50 || p.aux[0] != 50 {
						t.Fatalf("flip %d (%d,%d): albedo %d depth %d, want id %d at depth 50", flip, lx, ly, p.albedo[0], p.depth, want[ly][lx])
					}
				} else if p.depth != 255 {
					t.Fatalf("flip %d (%d,%d): drew outside the %dx%d sprite", flip, lx, ly, dw, dh)
				}
			}
		}
	}
}

func TestSpriteNormalsFollowTransform(t *testing.T) {
	// A texel whose normal points right (x = 128+64) must point right when
	// unflipped, left when mirrored in X, down after one clockwise turn, and
	// up after three. Rotate180 and FlipX|FlipY are the same turn.
	atlas := newBuf(1, 1, false)
	put(atlas, 0, 0, texel{z: 9, nx: 192, ny: 128})
	tests := []struct {
		flip   lit2d.Flip
		nx, ny uint8
	}{
		{0, 192, 128},
		{lit2d.FlipX, 64, 128},
		{lit2d.FlipY, 192, 128},
		{lit2d.Rotate90, 128, 192},
		{lit2d.Rotate180, 64, 128},
		{lit2d.Rotate90 | lit2d.Rotate180, 128, 64},
		{lit2d.FlipX | lit2d.FlipY, 64, 128},
	}
	for _, tt := range tests {
		o := plainOracle(t)
		if err := o.SetAtlas(1, atlas); err != nil {
			t.Fatal(err)
		}
		f := lit2d.NewFrame(1, 0, 0)
		worldFrame(f, lit2d.Camera{Zoom: 1})
		f.Sprite(lit2d.Sprite{Atlas: 1, Src: image.Rect(0, 0, 1, 1), X: 0, Y: 0, Z: 10, Flip: tt.flip, Emission: 255})
		if _, err := o.Submit(f); err != nil {
			t.Fatal(err)
		}
		if p := at(o.Targets(), 1, 1); p.aux[2] != tt.nx || p.aux[3] != tt.ny {
			t.Errorf("flip %d: normal (%d,%d), want (%d,%d)", tt.flip, p.aux[2], p.aux[3], tt.nx, tt.ny)
		}
	}
}

func TestSpriteFields(t *testing.T) {
	atlas := newBuf(2, 1, true)
	put(atlas, 0, 0, texel{r: 200, g: 100, b: 50, occ: 33, z: 7, emis: 200, nx: 128, ny: 128, mat: 9, ao: 60})
	put(atlas, 1, 0, texel{r: 10, z: 0}) // empty
	tests := []struct {
		name  string
		s     lit2d.Sprite
		want  pix
		blank bool
	}{
		{"plain keeps atlas bytes", lit2d.Sprite{Emission: 255},
			pix{albedo: [4]uint8{200, 100, 50, 33}, aux: [4]uint8{40, 200, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false},
		{"zero emission switches glow off", lit2d.Sprite{},
			pix{albedo: [4]uint8{200, 100, 50, 33}, aux: [4]uint8{40, 0, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false},
		{"emission scales", lit2d.Sprite{Emission: 128},
			pix{albedo: [4]uint8{200, 100, 50, 33}, aux: [4]uint8{40, 100, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false}, // (200*128+127)/255 = 100
		{"tint multiplies, alpha ignored", lit2d.Sprite{Emission: 255, Tint: color.RGBA{R: 255, G: 128, B: 0, A: 1}},
			pix{albedo: [4]uint8{200, 50, 0, 33}, aux: [4]uint8{40, 200, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false},
		{"explicit occluder", lit2d.Sprite{Emission: 255, Occluder: lit2d.OccCast},
			pix{albedo: [4]uint8{200, 100, 50, 176}, aux: [4]uint8{40, 200, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false},
		{"emitsGI beats occluder", lit2d.Sprite{Emission: 255, Occluder: 255, EmitsGI: 14},
			pix{albedo: [4]uint8{200, 100, 50, 15}, aux: [4]uint8{40, 200, 128, 128}, mat: [2]uint8{9, 60}, depth: 40}, false},
		{"sprite material wins", lit2d.Sprite{Emission: 255, Material: 31},
			pix{albedo: [4]uint8{200, 100, 50, 33}, aux: [4]uint8{40, 200, 128, 128}, mat: [2]uint8{31, 60}, depth: 40}, false},
	}
	for _, tt := range tests {
		o := plainOracle(t)
		if err := o.SetAtlas(1, atlas); err != nil {
			t.Fatal(err)
		}
		f := lit2d.NewFrame(1, 0, 0)
		worldFrame(f, lit2d.Camera{Zoom: 1})
		tt.s.Atlas, tt.s.Src, tt.s.Z = 1, image.Rect(0, 0, 2, 1), 40
		f.Sprite(tt.s)
		if _, err := o.Submit(f); err != nil {
			t.Fatal(err)
		}
		if got := at(o.Targets(), 1, 1); got != tt.want {
			t.Errorf("%s: got %+v want %+v", tt.name, got, tt.want)
		}
		if got := at(o.Targets(), 2, 1); got.depth != 255 {
			t.Errorf("%s: an atlas texel with depth byte 0 was drawn: %+v", tt.name, got)
		}
	}
}

func TestSpriteAtlasBoundsAndCamera(t *testing.T) {
	o := plainOracle(t)
	atlas := newBuf(2, 2, false)
	fillRect(atlas, 0, 0, 2, 2, tx(9, 9, 9, 1))
	if err := o.SetAtlas(3, atlas); err != nil {
		t.Fatal(err)
	}
	f := lit2d.NewFrame(2, 0, 0)
	// Camera 100.9 floors to 100: world x 100 is buffer px 1. The Src rectangle
	// hangs one texel past the atlas edge; that texel is skipped.
	worldFrame(f, lit2d.Camera{X: 100.9, Y: -0.1, Zoom: 1})
	f.Sprite(lit2d.Sprite{Atlas: 3, Src: image.Rect(1, 1, 3, 3), X: 100, Y: -1, Z: 5})
	f.Sprite(lit2d.Sprite{Atlas: 3, Src: image.Rect(0, 0, 2, 2), X: math.MaxInt32, Y: math.MinInt32, Z: 5})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	tg := o.Targets()
	// floor(-0.1) = -1, so world y -1 is buffer row 1 + (-1 - -1) = 1.
	for y := 0; y < tg.BH; y++ {
		for x := 0; x < tg.BW; x++ {
			want := uint8(255)
			if x == 1 && y == 1 {
				want = 5
			}
			if d := at(tg, x, y).depth; d != want {
				t.Fatalf("(%d,%d): depth %d, want %d", x, y, d, want)
			}
		}
	}
}

func TestSinkErrors(t *testing.T) {
	o := plainOracle(t)
	f := lit2d.NewFrame(1, 0, 0)
	worldFrame(f, lit2d.Camera{Zoom: 1})
	f.Sprite(lit2d.Sprite{Atlas: 99, Src: image.Rect(0, 0, 1, 1), Z: 5})
	if _, err := o.Submit(f); err != ref.ErrAtlas {
		t.Errorf("unknown atlas: %v", err)
	}
	worldFrame(f, lit2d.Camera{Zoom: 1}, lit2d.LayerState{ID: 4})
	if _, err := o.Submit(f); err != ref.ErrLayers {
		t.Errorf("unknown layer: %v", err)
	}
	if err := o.SetAtlas(1, &lit2d.Buffer{W: 2, H: 2, Albedo: make([]byte, 3)}); err == nil {
		t.Error("short atlas accepted")
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: nil}}); err == nil {
		t.Error("nil layer art accepted")
	}
	if err := o.UpdateLayerRect(5, image.Rect(0, 0, 1, 1)); err == nil {
		t.Error("unknown layer rect accepted")
	}
	env := lit2d.DefaultEnv(8, 6)
	env.Sky.Top[1] = math.NaN()
	if err := o.SetEnv(&env); err == nil {
		t.Error("NaN sky accepted")
	}
	if err := o.SetPalette(lit2d.Palette{Colors: []color.RGBA{{}}, LUT: make([]byte, 10)}); err == nil {
		t.Error("bad LUT accepted")
	}
	for _, c := range []lit2d.Config{{}, {Width: 9000, Height: 4}, {Width: 4, Height: -1}} {
		if _, err := ref.New(c); err == nil {
			t.Errorf("config %+v accepted", c)
		}
	}
}

func TestUpdateLayerRect(t *testing.T) {
	o := plainOracle(t)
	art := newBuf(4, 4, false)
	fillRect(art, 0, 0, 4, 4, tx(10, 0, 0, 80))
	if err := o.SetLayers([]lit2d.Layer{{Pix: art}}); err != nil {
		t.Fatal(err)
	}
	fillRect(art, 0, 0, 4, 4, tx(20, 0, 0, 80)) // CPU art changes; the oracle copy does not yet
	f := lit2d.NewFrame(0, 0, 0)
	worldFrame(f, lit2d.Camera{Zoom: 1}, lit2d.LayerState{ID: 0})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	if got := at(o.Targets(), 1, 1).albedo[0]; got != 10 {
		t.Fatalf("before upload: %d, want the old art 10", got)
	}
	if err := o.UpdateLayerRect(0, image.Rect(1, 0, 3, 2)); err != nil {
		t.Fatal(err)
	}
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		x, y int
		want uint8
	}{{1, 1, 10}, {2, 1, 20}, {3, 2, 20}, {4, 1, 10}, {2, 3, 10}} {
		if got := at(o.Targets(), c.x, c.y).albedo[0]; got != c.want {
			t.Errorf("after rect upload (%d,%d): %d want %d", c.x, c.y, got, c.want)
		}
	}
	// A dirty rectangle in the frame does the same for the rest.
	worldFrame(f, lit2d.Camera{Zoom: 1}, lit2d.LayerState{ID: 0, Dirty: image.Rect(0, 0, 4, 4)})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	if got := at(o.Targets(), 4, 4).albedo[0]; got != 20 {
		t.Errorf("frame dirty rect: %d want 20", got)
	}
}
