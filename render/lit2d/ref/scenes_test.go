package ref_test

import (
	"image"
	"image/color"
	"testing"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/lit2d/ref"
	"m31labs.dev/gosx/render/palette"
)

// ---- art built from primitives -------------------------------------------

type texel struct {
	r, g, b, occ uint8
	z, emis      uint8
	nx, ny       uint8
	mat, ao      uint8
}

func newBuf(w, h int, withMat bool) *lit2d.Buffer {
	b := &lit2d.Buffer{W: w, H: h, Albedo: make([]byte, w*h*4), Aux: make([]byte, w*h*4)}
	for i := 0; i < w*h; i++ {
		b.Aux[i*4+2], b.Aux[i*4+3] = lit2d.NormalZero, lit2d.NormalZero
	}
	if withMat {
		b.Mat = make([]byte, w*h*2)
	}
	return b
}

func put(b *lit2d.Buffer, x, y int, t texel) {
	if x < 0 || y < 0 || x >= b.W || y >= b.H {
		return
	}
	i := y*b.W + x
	b.Albedo[i*4], b.Albedo[i*4+1], b.Albedo[i*4+2], b.Albedo[i*4+3] = t.r, t.g, t.b, t.occ
	b.Aux[i*4], b.Aux[i*4+1], b.Aux[i*4+2], b.Aux[i*4+3] = t.z, t.emis, t.nx, t.ny
	if b.Mat != nil {
		b.Mat[i*2], b.Mat[i*2+1] = t.mat, t.ao
	}
}

func fillRect(b *lit2d.Buffer, x, y, w, h int, t texel) {
	for yy := y; yy < y+h; yy++ {
		for xx := x; xx < x+w; xx++ {
			put(b, xx, yy, t)
		}
	}
}

func fillDisc(b *lit2d.Buffer, cx, cy, r int, t texel) {
	for yy := cy - r; yy <= cy+r; yy++ {
		for xx := cx - r; xx <= cx+r; xx++ {
			if (xx-cx)*(xx-cx)+(yy-cy)*(yy-cy) <= r*r {
				put(b, xx, yy, t)
			}
		}
	}
}

func tx(r, g, b, z uint8) texel { return texel{r: r, g: g, b: b, z: z, nx: 128, ny: 128} }

// testColors is a 16 colour palette used by every scene.
var testColors = []uint32{
	0x0b0c1a, 0x1d2b53, 0x3b2a6e, 0x7e2553, 0x008751, 0xab5236, 0x5f574f, 0xc2c3c7,
	0xfff1e8, 0xff004d, 0xffa300, 0xffec27, 0x00e436, 0x29adff, 0x83769c, 0xff77a8,
}

var cachedLUT *palette.LUT

func testLUT(tb testing.TB) *palette.LUT {
	tb.Helper()
	if cachedLUT == nil {
		l, err := palette.BuildLUT(testColors, nil)
		if err != nil {
			tb.Fatal(err)
		}
		cachedLUT = l
	}
	return cachedLUT
}

func colorsRGBA() []color.RGBA {
	out := make([]color.RGBA, len(testColors))
	for i, c := range testColors {
		out[i] = color.RGBA{R: uint8(c >> 16), G: uint8(c >> 8), B: uint8(c), A: 255}
	}
	return out
}

// ---- scenes ----------------------------------------------------------------

// scene is a built oracle plus a recipe for frames at any camera.
type scene struct {
	name  string
	o     *ref.Oracle
	build func(f *lit2d.Frame, cam lit2d.Camera)
	cam   lit2d.Camera
	f     *lit2d.Frame
}

// frame returns the scene's frame at cam, reusing one Frame (like a game does).
func (s *scene) frame(cam lit2d.Camera) *lit2d.Frame {
	if s.f == nil {
		s.f = lit2d.NewFrame(512, 16, 0)
	}
	s.f.Reset(cam, 0)
	s.build(s.f, cam)
	return s.f
}

func (s *scene) render(tb testing.TB, cam lit2d.Camera) *ref.Targets {
	tb.Helper()
	if _, err := s.o.Submit(s.frame(cam)); err != nil {
		tb.Fatalf("%s: Submit: %v", s.name, err)
	}
	return s.o.Targets()
}

func newOracle(tb testing.TB, w, h int, sky lit2d.SkyEnv) *ref.Oracle {
	tb.Helper()
	o, err := ref.New(lit2d.Config{Width: w, Height: h})
	if err != nil {
		tb.Fatal(err)
	}
	env := lit2d.DefaultEnv(w, h)
	env.Sky = sky
	if err := o.SetEnv(&env); err != nil {
		tb.Fatal(err)
	}
	o.SetSnap(testLUT(tb).GPUSnap(0.03))
	return o
}

func glowSky() lit2d.SkyEnv {
	return lit2d.SkyEnv{Top: [3]float64{0.02, 0.05, 0.2}, Bottom: [3]float64{0.4, 0.3, 0.5}, Gain: 1,
		Glow: lit2d.SkyGlow{Enabled: true, X: 0.5, Y: 0.7, Radius: 0.5, Color: [3]float64{0.6, 0.4, 0.2}}}
}

// parallaxScene is three layers (far, mid, play plane) plus two sprites over a
// glowing sky. The scene is 1.5 screens wide.
func parallaxScene(tb testing.TB) *scene {
	const vw, vh, travel = 96, 64, 48
	o := newOracle(tb, vw, vh, glowSky())
	zFar, zMid, zWall := lit2d.DepthByte(0.92), lit2d.DepthByte(0.8), lit2d.DepthByte(0.56)
	far := newBuf(vw+travel/4, vh, false)
	for x := 0; x < far.W; x++ {
		h := 14 + (x*7)%19
		fillRect(far, x, vh-h, 1, h, tx(0x1d, 0x2b, 0x53, zFar))
	}
	mid := newBuf(vw+travel/2, vh, false)
	for _, c := range [][3]int{{14, 50, 12}, {44, 46, 16}, {82, 52, 11}} {
		t := tx(0x3b, 0x2a, 0x6e, zMid)
		fillDisc(mid, c[0], c[1], c[2], t)
	}
	fillRect(mid, 40, 30, 3, 8, texel{r: 255, g: 163, b: 0, z: zMid, emis: 200, nx: 128, ny: 128})
	world := newBuf(vw+travel, vh, true)
	fillRect(world, 0, 52, world.W, 12, texel{r: 0, g: 135, b: 81, occ: 255, z: zWall, nx: 128, ny: 128, mat: 2, ao: 40})
	for i := 0; i < 5; i++ {
		fillRect(world, 10+i*27, 40-i*3, 14, 3, texel{r: 171, g: 82, b: 54, occ: 255, z: zWall - 6, nx: 128, ny: 96, mat: 1, ao: 10})
	}
	if err := o.SetLayers([]lit2d.Layer{
		{Pix: far, Z: 0.92, Parallax: [2]float64{0.25, 0.25}},
		{Pix: mid, Z: 0.8, Parallax: [2]float64{0.5, 0.5}},
		{Pix: world, Z: 0.56, Parallax: [2]float64{1, 1}},
	}); err != nil {
		tb.Fatal(err)
	}
	atlas := newBuf(8, 8, true)
	fillDisc(atlas, 3, 3, 3, texel{r: 255, g: 236, b: 39, occ: 0, z: 255, emis: 255, nx: 128, ny: 128, mat: 3, ao: 0})
	if err := o.SetAtlas(1, atlas); err != nil {
		tb.Fatal(err)
	}
	s := &scene{name: "parallax", o: o, cam: lit2d.Camera{X: 40.25, Y: 0, Zoom: 1}}
	s.build = func(f *lit2d.Frame, cam lit2d.Camera) {
		w := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Z: 0.56, Parallax: [2]float64{1, 1}})
		m := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.8, Parallax: [2]float64{0.5, 0.5}})
		fr := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.92, Parallax: [2]float64{0.25, 0.25}})
		f.SkyClass = fr
		f.Layer(lit2d.LayerState{ID: 0, Class: fr})
		f.Layer(lit2d.LayerState{ID: 1, Class: m})
		f.Layer(lit2d.LayerState{ID: 2, Class: w})
		f.Sprite(lit2d.Sprite{Atlas: 1, Src: image.Rect(0, 0, 7, 7), X: 70, Y: 30, Z: zWall - 20})
		f.Sprite(lit2d.Sprite{Atlas: 1, Src: image.Rect(0, 0, 7, 7), X: 100, Y: 44, Z: zWall + 5, Tint: color.RGBA{R: 255, G: 90, B: 90, A: 255}})
	}
	return s
}

// splitmix is a tiny deterministic generator for test scene layout.
type splitmix uint64

func (s *splitmix) next() uint64 {
	*s += 0x9e3779b97f4a7c15
	z := uint64(*s)
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}
func (s *splitmix) n(m int) int { return int(s.next() % uint64(m)) }

// spriteAtlas is four 16 x 16 tiles in one 64 x 16 atlas: an asymmetric arrow
// with normals, an emissive disc, a checker with holes and material stripes.
func spriteAtlas() *lit2d.Buffer {
	a := newBuf(64, 16, true)
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			// tile 0: four colour quadrants, a 2 px mark in one corner, normal tilts right/down
			q := uint8(0)
			if x >= 8 {
				q++
			}
			if y >= 8 {
				q += 2
			}
			t := texel{r: 60 + q*60, g: 200 - q*50, b: 40 + uint8(x)*8, occ: 255, z: 128, emis: 0, nx: uint8(128 + x*7), ny: uint8(128 + y*7), mat: 1, ao: uint8(x * 10)}
			if x < 3 && y < 3 {
				t = texel{r: 255, g: 255, b: 255, occ: 255, z: 128, emis: 255, nx: 128, ny: 128}
			}
			put(a, x, y, t)
			// tile 1: emissive disc
			if (x-8)*(x-8)+(y-8)*(y-8) <= 49 {
				put(a, 16+x, y, texel{r: 255, g: uint8(100 + y*8), b: 30, z: 128, emis: uint8(80 + x*10), nx: 128, ny: 128, mat: 2})
			}
			// tile 2: checker with holes
			if (x/2+y/2)%2 == 0 && !(x > 10 && y > 10) {
				put(a, 32+x, y, texel{r: 30, g: uint8(x * 15), b: uint8(y * 15), occ: 176, z: 128, nx: 100, ny: 150, mat: 4, ao: 5})
			}
			// tile 3: vertical stripes, material id in the art
			if x%4 != 3 {
				put(a, 48+x, y, texel{r: 200, g: 200, b: uint8(60 + x*10), z: 128, nx: 128, ny: 128, mat: uint8(5 + x%3), ao: uint8(y * 12)})
			}
		}
	}
	return a
}

// spriteScene is about 220 overlapping sprites, mixing every flip, tint,
// emission, occluder and material setting, over a layer and a sky.
func spriteScene(tb testing.TB) *scene {
	const vw, vh = 128, 96
	o := newOracle(tb, vw, vh, lit2d.SkyEnv{Top: [3]float64{0.1, 0.1, 0.3}, Bottom: [3]float64{0.5, 0.2, 0.2}, Gain: 1})
	back := newBuf(vw+8, vh, true)
	for y := 0; y < vh; y++ {
		if y%9 < 5 {
			fillRect(back, 0, y, back.W, 1, texel{r: uint8(40 + y), g: 70, b: 90, occ: 255, z: lit2d.DepthByte(0.56), nx: 128, ny: 128, mat: 1, ao: uint8(y)})
		}
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: back, Z: 0.56, Parallax: [2]float64{1, 1}}}); err != nil {
		tb.Fatal(err)
	}
	if err := o.SetAtlas(7, spriteAtlas()); err != nil {
		tb.Fatal(err)
	}
	s := &scene{name: "sprites", o: o, cam: lit2d.Camera{X: 5.5, Y: 2.25, Zoom: 1}}
	s.build = func(f *lit2d.Frame, cam lit2d.Camera) {
		w := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Z: 0.56, Parallax: [2]float64{1, 1}})
		f.SkyClass = w
		f.Layer(lit2d.LayerState{ID: 0, Class: w})
		rnd := splitmix(12345)
		for i := 0; i < 220; i++ {
			tile := rnd.n(4)
			sw, sh := 16, 16
			if rnd.n(3) == 0 {
				sw, sh = 5+rnd.n(10), 5+rnd.n(10)
			}
			sp := lit2d.Sprite{
				Atlas: 7, Src: image.Rect(tile*16+rnd.n(16-sw+1), 0, 0, 0),
				X: int32(rnd.n(vw+30)) - 15, Y: int32(rnd.n(vh+30)) - 15,
				Z: uint8(1 + rnd.n(254)), Flip: lit2d.Flip(rnd.n(16)),
			}
			sp.Src.Max = image.Pt(sp.Src.Min.X+sw, sh)
			if sp.Src.Max.X > (tile+1)*16 {
				sp.Src.Max.X = (tile + 1) * 16
			}
			if rnd.n(3) == 0 {
				sp.Tint = color.RGBA{R: uint8(rnd.n(256)), G: uint8(rnd.n(256)), B: uint8(rnd.n(256)), A: 255}
			}
			sp.Emission = [3]uint8{255, 128, 0}[rnd.n(3)]
			if rnd.n(5) == 0 {
				sp.EmitsGI = uint8(1 + rnd.n(14))
			}
			sp.Occluder = [4]uint8{0, 0, lit2d.OccCast, 255}[rnd.n(4)]
			if rnd.n(4) == 0 {
				sp.Material = uint8(1 + rnd.n(31))
			}
			f.Sprite(sp)
		}
	}
	return s
}

// classesScene uses every scroll kind: the play plane, parallax classes (a near
// one above 1, a class offset, unequal axes) and a screen-fixed class that
// holds the sky and a border layer. Layer art is placed by class offset, by
// LayerState.Origin and by Layer.Origin.
func classesScene(tb testing.TB) *scene {
	const vw, vh = 80, 56
	o := newOracle(tb, vw, vh, glowSky())
	zNear, zMid, zAsym, zFar := lit2d.DepthByte(0.14), lit2d.DepthByte(0.68), lit2d.DepthByte(0.8), lit2d.DepthByte(0.92)
	mk := func(w, h int, f func(b *lit2d.Buffer)) *lit2d.Buffer { b := newBuf(w, h, false); f(b); return b }
	grid := func(z uint8, c1, c2 uint8) func(b *lit2d.Buffer) {
		return func(b *lit2d.Buffer) {
			for y := 0; y < b.H; y += 8 {
				for x := 0; x < b.W; x += 8 {
					if (x/8+y/8)%3 == 0 {
						fillRect(b, x, y, 5, 5, tx(c1, c2, uint8(x), z))
					}
				}
			}
		}
	}
	world := mk(vw+48, vh+24, func(b *lit2d.Buffer) {
		fillRect(b, 0, 40, b.W, 40, tx(0, 135, 81, lit2d.DepthByte(0.56)))
		for x := 4; x < b.W; x += 16 {
			put(b, x, 39, tx(255, 255, 255, lit2d.DepthByte(0.56)))
		}
	})
	near := mk(vw+60, vh+30, grid(zNear, 255, 163))
	mid := mk(vw+24+4, vh+12+4, grid(zMid, 94, 87))
	asym := mk(vw+12+4, vh+24+4, grid(zAsym, 59, 42))
	far := mk(vw+24+4, vh+18+4, grid(zFar, 29, 43))
	border := mk(vw, vh, func(b *lit2d.Buffer) {
		fillRect(b, 0, 0, b.W, 2, tx(255, 241, 232, 255))
		fillRect(b, 0, b.H-2, b.W, 2, tx(255, 241, 232, 255))
		fillRect(b, 0, 0, 2, b.H, tx(255, 241, 232, 255))
		fillRect(b, b.W-2, 0, 2, b.H, tx(255, 241, 232, 255))
	})
	if err := o.SetLayers([]lit2d.Layer{
		{Pix: far, Z: 0.92, Parallax: [2]float64{0.5, 0.75}},
		{Pix: asym, Z: 0.8, Parallax: [2]float64{0.25, 1}},
		{Pix: mid, Z: 0.68, Parallax: [2]float64{0.5, 0.5}},
		{Pix: world, Z: 0.56, Parallax: [2]float64{1, 1}, Origin: image.Pt(-8, 0)},
		{Pix: near, Z: 0.14, Parallax: [2]float64{1.25, 1.25}},
		{Pix: border, Z: 1, Parallax: [2]float64{0, 0}},
	}); err != nil {
		tb.Fatal(err)
	}
	s := &scene{name: "classes", o: o, cam: lit2d.Camera{X: 37.75, Y: 11.375, Zoom: 1}}
	s.build = func(f *lit2d.Frame, cam lit2d.Camera) {
		w := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Z: 0.56, Parallax: [2]float64{1, 1}})
		n := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.14, Parallax: [2]float64{1.25, 1.25}})
		m := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.68, Parallax: [2]float64{0.5, 0.5}})
		as := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.8, Parallax: [2]float64{0.25, 1}, Offset: [2]int32{3, -2}})
		fr := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.92, Parallax: [2]float64{0.5, 0.75}})
		sc := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollScreen, Z: 1})
		f.SkyClass = sc
		f.Layer(lit2d.LayerState{ID: 0, Class: fr})
		f.Layer(lit2d.LayerState{ID: 1, Class: as, Origin: [2]int32{3, -2}})
		f.Layer(lit2d.LayerState{ID: 2, Class: m})
		f.Layer(lit2d.LayerState{ID: 3, Class: w})
		f.Layer(lit2d.LayerState{ID: 4, Class: n})
		f.Layer(lit2d.LayerState{ID: 5, Class: sc})
	}
	return s
}

func allScenes(tb testing.TB) []*scene {
	return []*scene{parallaxScene(tb), spriteScene(tb), classesScene(tb)}
}
