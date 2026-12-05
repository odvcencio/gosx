package ref_test

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/lit2d/ref"
	"m31labs.dev/gosx/render/palette"
)

// floatSky is pixelcore's sky shader (shaders/gbuffer.glsl.js:34-47) in float64,
// for lp = layer position and the home view of common.glsl.js:161-166.
func floatSky(env lit2d.SkyEnv, vw, vh int, lpx, lpy int, par, rng [2]float64) [3]uint8 {
	hv := func(lp int, half, p, r float64) float64 {
		p = math.Max(p, 1e-3)
		hc := math.Min(r, math.Max(0, (float64(lp)-half)/p))
		return float64(lp) - hc*p
	}
	vx := hv(lpx, float64(vw)/2, par[0], rng[0]) + 0.5
	vy := hv(lpy, float64(vh)/2, par[1], rng[1]) + 0.5
	tt := math.Min(1, math.Max(0, vy/float64(vh)))
	var c [3]float64
	for i := range c {
		c[i] = env.Top[i]*(1-tt) + env.Bottom[i]*tt
	}
	g := env.Glow
	if g.Enabled {
		d := math.Hypot(vx-g.X*float64(vw), vy-g.Y*float64(vh))
		k := math.Min(1, math.Max(0, 1-d/math.Max(g.Radius*float64(vh), 1)))
		k = k * k * (3 - 2*k)
		for i := range c {
			c[i] += g.Color[i] * k
		}
	}
	var out [3]uint8
	for i := range c {
		v := math.Min(1, math.Max(0, c[i]))
		if v <= 0.0031308 {
			v *= 12.92
		} else {
			v = 1.055*math.Pow(v, 1/2.4) - 0.055
		}
		out[i] = uint8(math.Round(v * 255))
	}
	return out
}

// TestSkyMatchesFloatShader checks the integer sky against pixelcore's float
// formula: every pixel within one byte, on the sky class set three ways.
func TestSkyMatchesFloatShader(t *testing.T) {
	const vw, vh = 64, 48
	sky := glowSky()
	for _, tc := range []struct {
		name    string
		layerW  int
		par     float64
		kind    lit2d.ScrollKind
		cam     lit2d.Camera
		wantPar [2]float64
		wantRng [2]float64
	}{
		{"play plane, no layer", 0, 1, lit2d.ScrollWorld, lit2d.Camera{X: 7.5, Y: 3, Zoom: 1}, [2]float64{1, 1}, [2]float64{}},
		{"far layer 0.5, wide", vw + 20, 0.5, lit2d.ScrollParallax, lit2d.Camera{X: 25.25, Y: 0, Zoom: 1}, [2]float64{0.5, 0.5}, [2]float64{40, 0}},
		{"screen class", 0, 1, lit2d.ScrollScreen, lit2d.Camera{X: 99, Y: 44, Zoom: 1}, [2]float64{1, 1}, [2]float64{}},
	} {
		o := newOracle(t, vw, vh, sky)
		var layers []lit2d.Layer
		if tc.layerW > 0 {
			layers = append(layers, lit2d.Layer{Pix: newBuf(tc.layerW, vh, false), Z: 0.92, Parallax: [2]float64{tc.par, tc.par}})
		}
		if err := o.SetLayers(layers); err != nil {
			t.Fatal(err)
		}
		f := lit2d.NewFrame(0, 0, 0)
		f.Reset(tc.cam, 0)
		cl := f.Class(lit2d.ScrollClass{Kind: tc.kind, Z: 0.92, Parallax: [2]float64{tc.par, tc.par}})
		f.SkyClass = cl
		if tc.layerW > 0 {
			f.Layer(lit2d.LayerState{ID: 0, Class: cl})
		}
		if _, err := o.Submit(f); err != nil {
			t.Fatal(err)
		}
		cs := lit2d.ScrollClass{Kind: tc.kind, Parallax: [2]float64{tc.par, tc.par}}.At(tc.cam)
		tg := o.Targets()
		worst := 0
		for y := 0; y < tg.BH; y++ {
			for x := 0; x < tg.BW; x++ {
				want := floatSky(sky, vw, vh, x+int(cs.Scroll[0]), y+int(cs.Scroll[1]), tc.wantPar, tc.wantRng)
				for c := 0; c < 3; c++ {
					d := int(tg.Albedo[(y*tg.BW+x)*4+c]) - int(want[c])
					worst = max(worst, max(d, -d))
				}
			}
		}
		if worst > 1 {
			t.Errorf("%s: integer sky differs from the float shader by %d bytes at most, want 1", tc.name, worst)
		}
	}
}

// TestSkyTablesRule checks the table form against its own documented rule,
// so the GPU pass can be written from the doc comment alone.
func TestSkyTablesRule(t *testing.T) {
	o := newOracle(t, 40, 30, glowSky())
	f := lit2d.NewFrame(0, 0, 0)
	worldFrame(f, lit2d.Camera{X: 3, Y: 2, Zoom: 1})
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	st := o.SkyTables()
	if !st.GlowOn || st.GlowR2 != st.GlowR16*st.GlowR16 {
		t.Fatalf("glow tables: %+v", st.GlowR16)
	}
	tg := o.Targets()
	for y := 0; y < tg.BH; y++ {
		for x := 0; x < tg.BW; x++ {
			var w int32
			dx, dy := st.ColX[x]-st.GlowX, st.RowY[y]-st.GlowY
			if d2 := dx*dx + dy*dy; d2 <= st.GlowR2 {
				w = int32(st.GlowW[d2>>st.GlowShift])
			}
			for c := 0; c < 3; c++ {
				lin := min(65536, st.Base[y][c]+(st.GlowColor[c]*w+2048)>>12)
				if got, want := tg.Albedo[(y*tg.BW+x)*4+c], st.Enc[(lin+8)>>4]; got != want {
					t.Fatalf("(%d,%d,%d) = %d, rule says %d", x, y, c, got, want)
				}
			}
		}
	}
	if st.Enc[0] != 0 || st.Enc[4096] != 255 {
		t.Fatalf("encode table ends %d..%d", st.Enc[0], st.Enc[4096])
	}
}

func TestClassRule(t *testing.T) {
	o := plainOracle(t)
	f := lit2d.NewFrame(0, 0, 0)
	f.Reset(lit2d.Camera{Zoom: 1}, 0)
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.5, Parallax: [2]float64{0.5, 0.5}})  // 0: depth byte 128
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Parallax: [2]float64{1, 1}})                 // 1
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: 0.55, Parallax: [2]float64{0.4, 0.4}}) // 2: depth byte 140
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollScreen, Z: 1})                                      // 3
	f.SkyClass = 3
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	// tol = floor(0.045*255) = 11. 134 is 6 from 128 and 6 from 140: the earlier class wins a tie.
	for zb, want := range map[uint8]uint8{0: 1, 100: 1, 116: 1, 117: 0, 128: 0, 134: 0, 135: 2, 140: 2, 151: 2, 152: 1, 254: 1, 255: 3} {
		if got := o.ClassOf(zb); got != want {
			t.Errorf("depth byte %d: class %d, want %d", zb, got, want)
		}
	}
}

// TestUnlitMatchesPaletteSnap proves final = palette.Snap(albedo) pixel by pixel,
// with each pixel's own class anchor as the Snap origin, for the GPUSnap path
// and for the raw LUT path.
func TestUnlitMatchesPaletteSnap(t *testing.T) {
	lut := testLUT(t)
	var raw []byte
	n := lut.Size()
	for b := 0; b < n; b++ {
		for g := 0; g < n; g++ {
			for r := 0; r < n; r++ {
				a, p, tt := lut.Cell(r, g, b)
				raw = append(raw, a, p, tt, 255)
			}
		}
	}
	for _, s := range allScenes(t) {
		for _, mode := range []string{"gpusnap", "rawlut"} {
			if mode == "rawlut" {
				if err := s.o.SetPalette(lit2d.Palette{Colors: colorsRGBA(), LUT: raw}); err != nil {
					t.Fatal(err)
				}
			}
			tg := s.render(t, s.cam)
			bad := 0
			var wire = s.frame(s.cam)
			bytesWire, _ := wire.Encode()
			d, _ := lit2d.DecodeFrame(bytesWire)
			for y := 0; y < tg.BH; y++ {
				for x := 0; x < tg.BW; x++ {
					i := y*tg.BW + x
					c := tg.Final[i*4+3]
					if c != s.o.ClassOf(tg.Aux[i*4]) {
						t.Fatalf("%s: final.a != class of depth byte", s.name)
					}
					an := d.Class(int(c)).Anchor
					px := []byte{tg.Albedo[i*4], tg.Albedo[i*4+1], tg.Albedo[i*4+2], 77}
					palette.Snap(px, 1, 1, lut, x+int(an[0]), y+int(an[1]), 0.03)
					if px[0] != tg.Final[i*4] || px[1] != tg.Final[i*4+1] || px[2] != tg.Final[i*4+2] || px[3] != 77 {
						bad++
					}
				}
			}
			// The raw path has no exact-colour overrides; the test palette has no
			// two colours in one cell, so both paths agree with Snap everywhere.
			if bad != 0 {
				t.Errorf("%s/%s: %d pixels differ from palette.Snap", s.name, mode, bad)
			}
		}
	}
}

func TestUnlitWithoutPaletteCopiesAlbedo(t *testing.T) {
	o := plainOracle(t)
	f := lit2d.NewFrame(0, 0, 0)
	worldFrame(f, lit2d.Camera{Zoom: 1})
	o.SetSnap(nil)
	if _, err := o.Submit(f); err != nil {
		t.Fatal(err)
	}
	tg := o.Targets()
	for i := 0; i < tg.BW*tg.BH; i++ {
		if tg.Final[i*4] != tg.Albedo[i*4] || tg.Final[i*4+1] != tg.Albedo[i*4+1] || tg.Final[i*4+2] != tg.Albedo[i*4+2] {
			t.Fatal("final differs from albedo without a palette")
		}
	}
}

// TestPanGate is the unlit pan gate of the design (section 4.6): pan the
// three-layer scene in quarter-pixel steps; for each class, final read in
// layer coordinates (buffer pixel + the class scroll) must be the same in
// every frame. Classes are read from final.a.
func TestPanGate(t *testing.T) {
	for _, s := range []*scene{parallaxScene(t), classesScene(t)} {
		type key struct {
			class  uint8
			lx, ly int
		}
		seen := map[key][4]byte{}
		changed, compared := 0, 0
		start, end, step := 4.0, 28.0, 0.25
		for cx := start; cx <= end; cx += step {
			cam := lit2d.Camera{X: cx, Y: s.cam.Y, Zoom: 1}
			tg := s.render(t, cam)
			wire, err := s.frame(cam).Encode()
			if err != nil {
				t.Fatal(err)
			}
			d, _ := lit2d.DecodeFrame(wire)
			for y := 0; y < tg.BH; y++ {
				for x := 0; x < tg.BW; x++ {
					i := y*tg.BW + x
					c := tg.Final[i*4+3]
					sc := d.Class(int(c)).Scroll
					k := key{c, x + int(sc[0]), y + int(sc[1])}
					v := [4]byte{tg.Final[i*4], tg.Final[i*4+1], tg.Final[i*4+2], tg.Final[i*4+3]}
					if old, ok := seen[k]; ok {
						compared++
						if old != v {
							changed++
						}
					} else {
						seen[k] = v
					}
				}
			}
		}
		if compared == 0 {
			t.Fatalf("%s: no pixel was seen twice; the test checks nothing", s.name)
		}
		if changed != 0 {
			t.Errorf("%s: %d of %d re-seen layer pixels changed while panning", s.name, changed, compared)
		}
	}
}

func TestSubmitAllocFree(t *testing.T) {
	for _, s := range allScenes(t) {
		f := s.frame(s.cam)
		for i := 0; i < 3; i++ { // warm-up: Frame wire buffer grows once
			if _, err := s.o.Submit(f); err != nil {
				t.Fatal(err)
			}
		}
		if n := testing.AllocsPerRun(20, func() {
			if _, err := s.o.Submit(f); err != nil {
				t.Fatal(err)
			}
		}); n != 0 {
			t.Errorf("%s: Submit allocated %v times per frame after warm-up, want 0", s.name, n)
		}
	}
}

func BenchmarkSubmit(b *testing.B) {
	for _, s := range allScenes(b) {
		f := s.frame(s.cam)
		s.o.Submit(f)
		b.Run(s.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s.o.Submit(f)
			}
		})
	}
}

// FuzzSubmit feeds arbitrary sprite and camera numbers; it must never panic
// and every written depth byte must stay a valid byte of the frame's content.
func FuzzSubmit(f *testing.F) {
	f.Add(int32(0), int32(0), uint8(10), uint8(0), 0.0, 0.0, 0, 0, 3, 3)
	f.Add(int32(math32), int32(-math32), uint8(254), uint8(15), 1e9, -1e9, 1, 1, 100, 100)
	f.Add(int32(-5), int32(7), uint8(1), uint8(6), -0.5, 1e-9, -3, 2, 0, 1)
	o, err := ref.New(lit2d.Config{Width: 24, Height: 16})
	if err != nil {
		f.Fatal(err)
	}
	atlas := newBuf(8, 8, true)
	fillRect(atlas, 1, 1, 6, 6, tx(5, 6, 7, 3))
	if err := o.SetAtlas(1, atlas); err != nil {
		f.Fatal(err)
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: atlas, Origin: image.Pt(3, 3), Parallax: [2]float64{1, 1}}}); err != nil {
		f.Fatal(err)
	}
	fr := lit2d.NewFrame(4, 0, 0)
	f.Fuzz(func(t *testing.T, x, y int32, z, flip uint8, camX, camY float64, sx, sy, sw, sh int) {
		fr.Reset(lit2d.Camera{X: camX, Y: camY, Zoom: 1}, 0)
		w := fr.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Parallax: [2]float64{1, 1}})
		fr.SkyClass = w
		fr.Layer(lit2d.LayerState{ID: 0, Class: w, Origin: [2]int32{x, y}})
		fr.Sprite(lit2d.Sprite{Atlas: 1, Src: image.Rect(sx, sy, sx+sw, sy+sh), X: x, Y: y, Z: z, Flip: lit2d.Flip(flip), Emission: 255})
		if _, err := o.Submit(fr); err != nil {
			return // the wire format rejects it; rejecting is fine
		}
		tg := o.Targets()
		for i := range tg.Depth {
			if tg.Aux[i*4] != tg.Depth[i] {
				t.Fatalf("pixel %d: gAux depth %d != gDepth %d", i, tg.Aux[i*4], tg.Depth[i])
			}
		}
	})
}

const math32 = 1<<31 - 1
