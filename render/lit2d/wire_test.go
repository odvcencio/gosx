package lit2d

import (
	"bytes"
	"image"
	"image/color"
	"math"
	"os"
	"testing"
)

func fixtureFrame() *Frame {
	f := NewFrame(2, 4, 3)
	f.Reset(Camera{X: -12.25, Y: 33.5, Zoom: 3}, 123.125)
	f.Index = 0x89abcdef
	f.Quality = QualityMed
	f.EnvRevision = 37
	f.SkyClass = 1
	f.Shake(1.25, -2.5)
	f.Class(ScrollClass{Kind: ScrollWorld, Z: 0.375, Parallax: [2]float64{1, 1}})
	f.Class(ScrollClass{Kind: ScrollParallax, Z: 0.75, Parallax: [2]float64{0.5, 0.25}, Offset: [2]int32{5, -3}})
	f.Class(ScrollClass{Kind: ScrollScreen, Z: 0.125})
	f.Sprite(Sprite{Atlas: 0x12345678, Src: image.Rect(3, 4, 8, 10), X: -22, Y: 31, Z: 96, Flip: FlipX | Rotate90, Material: 7, Emission: 201, EmitsGI: 6, Occluder: OccCast, Tint: color.RGBA{11, 22, 33, 44}})
	f.Sprite(Sprite{Atlas: math.MaxUint32, Src: image.Rect(65535, 65535, 65536, 65536), X: math.MaxInt32, Y: math.MinInt32, Z: 254, Flip: 15, Material: 31, Emission: 255, EmitsGI: 14, Occluder: 255, Tint: color.RGBA{0, 128, 255, 192}})
	for i := 0; i < 4; i++ {
		f.Light(Light{X: float64(i*10) + 0.5, Y: float64(-i*2) - 0.25, Radius: float64(32 + i), Intensity: 1.5, Color: [3]float64{0.25, 0.5, 0.75}, Aspect: 1.25, Kind: LightKind(i), GI: 0.5 * float64(i+1), Soft: i&1 != 0, Important: i&2 != 0})
	}
	f.Layer(LayerState{ID: 400, Class: 0, Origin: [2]int32{-3, 8}, Dirty: image.Rect(-2, -1, 5, 7)})
	f.Layer(LayerState{ID: 401, Class: 1})
	f.Layer(LayerState{ID: 402, Class: 2, Origin: [2]int32{4, -5}})
	f.Occluder(image.Rect(-100, 9, -90, 29))
	f.Occluder(image.Rect(10, -100, 30, -90))
	for field := EnvExposure; field <= EnvPaletteMix; field++ {
		d := EnvDelta{Field: field, Value: [4]float64{float64(field) / 4}}
		if envComponents(field) == 3 {
			d.Value[1], d.Value[2] = float64(field)/2, float64(field)
		}
		if field == EnvSunDirection {
			d.Value = [4]float64{0.25, 0.75}
		}
		f.EnvDelta(d)
	}
	f.FX(FXPrim{Kind: FXRect, X: 1.25, Y: -2.5, A: 3, B: 4, Color: color.RGBA{10, 20, 30, 40}})
	f.FX(FXPrim{Kind: FXDisc, Additive: true, X: 5, Y: 6, A: 2, Color: color.RGBA{50, 60, 70, 80}})
	f.FX(FXPrim{Kind: FXLine, X: -5, Y: -6, A: 8, B: 9, Size: 1.5, Color: color.RGBA{90, 100, 110, 120}})
	f.UI(image.Rect(2, 3, 4, 5), []byte{0, 0, 0, 0, 10, 20, 30, 40, 40, 30, 20, 50, 255, 255, 255, 255})
	return f
}

func emptyFrame() *Frame {
	f := NewFrame(0, 0, 0)
	f.Reset(Camera{Zoom: 1}, 0)
	f.Class(ScrollClass{Kind: ScrollWorld, Z: 0.375, Parallax: [2]float64{1, 1}})
	return f
}

// Set LIT2D_WRITE_FIXTURES=1 to regenerate the checked-in Go-produced fixtures.
// Ordinary test runs compare bytes without writing to the source tree.
func TestWireFixtures(t *testing.T) {
	for _, tt := range []struct {
		name  string
		frame *Frame
	}{{"frame-v1", fixtureFrame()}, {"empty-v1", emptyFrame()}} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := tt.frame.Encode()
			if err != nil {
				t.Fatal(err)
			}
			path := "testdata/" + tt.name + ".bin"
			if os.Getenv("LIT2D_WRITE_FIXTURES") == "1" {
				if err := os.WriteFile(path, got, 0644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("%s differs; regenerate Go fixture", path)
			}
		})
	}
}

func TestWireEveryField(t *testing.T) {
	f := fixtureFrame()
	b, err := f.Encode()
	if err != nil {
		t.Fatal(err)
	}
	d, err := DecodeFrame(b)
	if err != nil {
		t.Fatal(err)
	}
	want := FrameHeader{Index: 0x89abcdef, Time: 123.125, Camera: Camera{X: -12.25, Y: 33.5, Zoom: 3}, Shake: [2]float64{1.25, -2.5}, Quality: QualityMed, ClassCount: 3, SkyClass: 1, EnvRevision: 37, SpriteCount: 2, LightCount: 4, LayerCount: 3, CasterCount: 2, DeltaCount: 13, FXCount: 3, UIRect: image.Rect(2, 3, 4, 5)}
	if d.Header != want {
		t.Fatalf("header = %+v, want %+v", d.Header, want)
	}
	for i, c := range f.classes {
		want := WireClass{ClassScroll: c.At(f.camera), Kind: c.Kind, Z: c.Z}
		if d.Class(i) != want {
			t.Errorf("class %d: %+v, want %+v", i, d.Class(i), want)
		}
	}
	for i, s := range f.sprites {
		if d.Sprite(i) != s {
			t.Errorf("sprite %d: %+v, want %+v", i, d.Sprite(i), s)
		}
	}
	for i, l := range f.lights {
		if d.Light(i) != l {
			t.Errorf("light %d: %+v, want %+v", i, d.Light(i), l)
		}
	}
	for i, l := range f.layers {
		if d.Layer(i) != l {
			t.Errorf("layer %d: %+v, want %+v", i, d.Layer(i), l)
		}
	}
	for i, r := range f.casters {
		if d.Occluder(i) != r {
			t.Errorf("caster %d", i)
		}
	}
	for i, v := range f.deltas {
		if d.EnvDelta(i) != v {
			t.Errorf("delta %d", i)
		}
	}
	for i, p := range f.fx {
		if d.FX(i) != p {
			t.Errorf("effect %d", i)
		}
	}
	if !bytes.Equal(d.UI, f.ui) || &d.Sprites[0] != &b[WireHeaderSize+MaxScrollClasses*WireClassSize] {
		t.Fatal("sections did not borrow exact wire bytes")
	}
	if len(b) != 1128 {
		t.Fatalf("fixture length %d", len(b))
	}
}

func TestWireRejectsMalformed(t *testing.T) {
	b, err := fixtureFrame().Encode()
	if err != nil {
		t.Fatal(err)
	}
	// Pin independent offsets, including every section and all header domains.
	for _, tt := range []struct {
		name   string
		mutate func([]byte)
	}{
		{"magic", func(b []byte) { b[0] = 0 }}, {"version", func(b []byte) { b[4] = 2 }},
		{"header size", func(b []byte) { b[6] = 64 }}, {"length", func(b []byte) { b[8] = 0 }},
		{"tier auto", func(b []byte) { b[52] = 0 }}, {"class count", func(b []byte) { b[53] = 9 }},
		{"sky class", func(b []byte) { b[54] = 3 }}, {"header padding", func(b []byte) { b[104] = 1 }},
		{"header flags", func(b []byte) { b[55] = 1 }}, {"time nan", func(b []byte) { put64(b, 16, math.NaN()) }},
		{"camera inf", func(b []byte) { put64(b, 24, math.Inf(1)) }}, {"zoom", func(b []byte) { clear(b[40:44]) }},
		{"wasm zoom overflow", func(b []byte) { little.PutUint32(b[40:], 0x80000000) }},
		{"shake", func(b []byte) { put32(b, 44, math.Inf(1)) }},
		{"count overflow", func(b []byte) { little.PutUint32(b[60:], math.MaxUint32) }},
		{"ui rect", func(b []byte) { little.PutUint32(b[96:], math.MaxInt32) }},
		{"class padding", func(b []byte) { b[139] = 1 }}, {"class anchor", func(b []byte) { b[136] = 4 }},
		{"class remainder", func(b []byte) { put32(b, 140, 0.1) }}, {"class kind", func(b []byte) { b[138] = 3 }},
		{"class z", func(b []byte) { put32(b, 148, 2) }}, {"unused class", func(b []byte) { b[200] = 1 }},
		{"screen scroll", func(b []byte) { b[176] = 0 }},
		{"sprite depth", func(b []byte) { b[340] = 255 }}, {"sprite flip", func(b []byte) { b[341] = 16 }},
		{"sprite material", func(b []byte) { b[342] = 32 }}, {"sprite GI", func(b []byte) { b[344] = 15 }},
		{"sprite padding", func(b []byte) { b[346] = 1 }}, {"sprite empty", func(b []byte) { clear(b[332:334]) }},
		{"light nan", func(b []byte) { put32(b, 384, math.NaN()) }}, {"light kind fractional", func(b []byte) { put32(b, 416, 1.5) }},
		{"light kind wrapping", func(b []byte) { put32(b, 416, 256) }}, {"light flags", func(b []byte) { put32(b, 424, 4) }},
		{"light kind negative zero", func(b []byte) { put32(b, 416, math.Copysign(0, -1)) }},
		{"light flags negative zero", func(b []byte) { put32(b, 424, math.Copysign(0, -1)) }},
		{"light radius", func(b []byte) { put32(b, 392, 0) }}, {"light padding", func(b []byte) { b[428] = 1 }},
		{"layer class", func(b []byte) { b[580] = 3 }}, {"layer padding", func(b []byte) { b[581] = 1 }},
		{"caster negative size", func(b []byte) { little.PutUint32(b[680:], math.MaxUint32) }},
		{"delta field", func(b []byte) { b[704] = 0 }}, {"delta components", func(b []byte) { b[706] = 4 }},
		{"delta padding", func(b []byte) { b[724] = 1 }}, {"delta unused value", func(b []byte) { put32(b, 712, 1) }},
		{"fx kind", func(b []byte) { b[1016] = 3 }}, {"fx blend", func(b []byte) { b[1017] = 2 }},
		{"fx padding", func(b []byte) { b[1044] = 1 }}, {"fx size", func(b []byte) { put32(b, 1028, 0) }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			bad := bytes.Clone(b)
			tt.mutate(bad)
			if _, err := DecodeFrame(bad); err == nil {
				t.Fatal("accepted malformed frame")
			}
		})
	}
	for n := 0; n < len(b); n++ {
		if _, err := DecodeFrame(b[:n]); err == nil {
			t.Fatalf("accepted truncation at %d", n)
		}
	}
	if _, err := DecodeFrame(append(bytes.Clone(b), 0)); err == nil {
		t.Fatal("accepted trailing byte")
	}
}

func TestFrameResetAndLimits(t *testing.T) {
	f := fixtureFrame()
	if _, err := f.Encode(); err != nil {
		t.Fatal(err)
	}
	f.Reset(Camera{Zoom: 1}, 1)
	f.Class(ScrollClass{Kind: ScrollScreen})
	b, err := f.Encode()
	if err != nil {
		t.Fatal(err)
	}
	d, err := DecodeFrame(b)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) != 320 || d.Header.Quality != QualityHigh || d.Header.Time != 1 || d.Header.Index != 0 || d.Header.EnvRevision != 0 || d.Header.Shake != [2]float64{} || d.Header.UIRect != (image.Rectangle{}) {
		t.Fatalf("Reset leaked old frame: %+v", d.Header)
	}
	for i := 0; i < MaxLights+1; i++ {
		f.Light(Light{})
	}
	if _, err := f.Encode(); err != ErrCapacity {
		t.Fatalf("light overflow = %v", err)
	}
	f = emptyFrame()
	for i := 0; i < MaxCasters+1; i++ {
		f.Occluder(image.Rect(0, 0, 1, 1))
	}
	if _, err := f.Encode(); err != ErrCapacity {
		t.Fatalf("caster overflow = %v", err)
	}
	f = emptyFrame()
	for i := 0; i < MaxScrollClasses; i++ {
		f.Class(ScrollClass{Kind: ScrollScreen, Z: float64(i) / 8})
	}
	if _, err := f.Encode(); err != ErrCapacity {
		t.Fatalf("class overflow = %v", err)
	}
	f = emptyFrame()
	c := ScrollClass{Kind: ScrollWorld, Z: 0.375, Parallax: [2]float64{1, 1}}
	if f.Class(c) != 0 || len(f.classes) != 1 {
		t.Fatal("class was not reused")
	}
}

func TestFrameRejectsLossyInputs(t *testing.T) {
	for _, tt := range []struct {
		name   string
		change func(*Frame)
	}{
		{"source overflow", func(f *Frame) { f.sprites[0].Src = image.Rect(65536, 0, 65537, 1) }},
		{"float32 overflow", func(f *Frame) { f.lights[0].X = math.MaxFloat64 }},
		{"scroll overflow", func(f *Frame) { f.camera.X = math.MaxFloat64 }},
		{"ui size", func(f *Frame) { f.UI(image.Rect(0, 0, 1, 1), []byte{0}) }},
		{"negative rect", func(f *Frame) { f.casters[0] = image.Rectangle{Min: image.Pt(3, 3), Max: image.Pt(1, 1)} }},
		{"invalid environment", func(f *Frame) { f.deltas[0].Field = 0 }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := fixtureFrame()
			tt.change(f)
			if b, err := f.Encode(); err == nil || b != nil {
				t.Fatal("encoded invalid input")
			}
		})
	}
}

func TestAreaLightSamples(t *testing.T) {
	f := emptyFrame()
	a := AreaLight{Outline: []Point{{0, 0}, {10, 0}, {10, 10}, {0, 10}}, Samples: 4, Light: Light{Radius: 16, Aspect: 1, GI: 1, Soft: true, Intensity: 0.5}}
	f.AreaLight(a)
	want := []Point{{5, 0}, {10, 5}, {5, 10}, {0, 5}}
	if len(f.lights) != len(want) {
		t.Fatal(len(f.lights))
	}
	for i, p := range want {
		l := f.lights[i]
		if l.X != p.X || l.Y != p.Y || l.Intensity != 0.5 || !l.Soft {
			t.Errorf("sample %d: %+v", i, l)
		}
	}
	if _, err := f.Encode(); err != nil {
		t.Fatal(err)
	}
	a.Samples = 0
	f.Reset(Camera{Zoom: 1}, 0)
	f.AreaLight(a)
	if len(f.lights) != 8 {
		t.Fatalf("auto samples = %d", len(f.lights))
	}
	f = emptyFrame()
	for i := 0; i < 254; i++ {
		f.Light(a.Light)
	}
	a.Samples = 4
	f.AreaLight(a)
	if len(f.lights) != 254 || f.err != ErrCapacity {
		t.Fatal("area light partially expanded")
	}
}

func TestFrameWarmAllocations(t *testing.T) {
	f := fixtureFrame()
	build := func() {
		f.Reset(Camera{X: -12.25, Y: 33.5, Zoom: 3}, 123)
		f.Class(ScrollClass{Kind: ScrollScreen})
		f.Sprite(Sprite{Src: image.Rect(0, 0, 1, 1), Z: 1})
		f.Light(Light{Radius: 1, Aspect: 1})
		f.Layer(LayerState{})
		f.Occluder(image.Rect(0, 0, 1, 1))
		f.EnvDelta(EnvDelta{Field: EnvExposure, Value: [4]float64{1}})
		f.FX(FXPrim{Kind: FXDisc, A: 1})
		f.UI(image.Rect(0, 0, 1, 1), []byte{0, 0, 0, 0})
		if _, err := f.Encode(); err != nil {
			panic(err)
		}
	}
	build()
	if n := testing.AllocsPerRun(100, build); n != 0 {
		t.Fatalf("builder allocations = %v", n)
	}
	b, err := f.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(100, func() {
		if _, err := DecodeFrame(b); err != nil {
			panic(err)
		}
	}); n != 0 {
		t.Fatalf("decoder allocations = %v", n)
	}
}

func FuzzDecodeFrame(f *testing.F) {
	for _, name := range []string{"frame-v1", "empty-v1"} {
		b, err := os.ReadFile("testdata/" + name + ".bin")
		if err != nil {
			f.Fatal(err)
		}
		f.Add(b)
	}
	f.Add([]byte{})
	f.Add([]byte("L2DF"))
	f.Fuzz(func(t *testing.T, b []byte) {
		d, err := DecodeFrame(b)
		if err != nil {
			return
		}
		// A successful decode must survive all oracle accessors and lossless
		// reconstruction, including valid mutations, not just the seed fixtures.
		out := NewFrame(int(d.Header.SpriteCount), int(d.Header.LightCount), int(d.Header.FXCount))
		out.Reset(d.Header.Camera, d.Header.Time)
		out.Index = d.Header.Index
		out.Quality = d.Header.Quality
		out.EnvRevision = d.Header.EnvRevision
		out.SkyClass = d.Header.SkyClass
		out.Shake(d.Header.Shake[0], d.Header.Shake[1])
		// Classes are already calculated; preserve their validated wire section.
		for i := 0; i < int(d.Header.ClassCount); i++ {
			c := d.Class(i)
			out.classes = append(out.classes, ScrollClass{Kind: ScrollScreen, Z: c.Z})
		}
		for i := 0; i < int(d.Header.SpriteCount); i++ {
			out.Sprite(d.Sprite(i))
		}
		for i := 0; i < int(d.Header.LightCount); i++ {
			out.Light(d.Light(i))
		}
		for i := 0; i < int(d.Header.LayerCount); i++ {
			out.Layer(d.Layer(i))
		}
		for i := 0; i < int(d.Header.CasterCount); i++ {
			out.Occluder(d.Occluder(i))
		}
		for i := 0; i < int(d.Header.DeltaCount); i++ {
			out.EnvDelta(d.EnvDelta(i))
		}
		for i := 0; i < int(d.Header.FXCount); i++ {
			out.FX(d.FX(i))
		}
		if len(d.UI) > 0 {
			out.UI(d.Header.UIRect, d.UI)
		}
		got, err := out.Encode()
		if err != nil {
			t.Fatal(err)
		}
		copy(got[128:320], d.Classes)
		if !bytes.Equal(got, b) {
			t.Fatal("decoded fields did not re-encode identically")
		}
	})
}

var benchmarkWire []byte

func BenchmarkFrameBuilder(b *testing.B) {
	f := NewFrame(2000, 64, 0)
	s := Sprite{Src: image.Rect(0, 0, 16, 24), Z: 96, Emission: 255, Tint: color.RGBA{255, 255, 255, 255}}
	l := Light{Radius: 64, Color: [3]float64{1, 0.5, 0.25}, Intensity: 1, Aspect: 1, GI: 1}
	build := func() {
		f.Reset(Camera{X: 12.25, Y: 3.5, Zoom: 1}, 1)
		f.Class(ScrollClass{Kind: ScrollWorld, Z: 0.375, Parallax: [2]float64{1, 1}})
		for i := 0; i < 2000; i++ {
			s.X = int32(i)
			f.Sprite(s)
		}
		for i := 0; i < 64; i++ {
			l.X = float64(i)
			f.Light(l)
		}
		var err error
		benchmarkWire, err = f.Encode()
		if err != nil {
			b.Fatal(err)
		}
	}
	build()
	b.ReportAllocs()
	b.SetBytes(int64(len(benchmarkWire)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		build()
	}
}
