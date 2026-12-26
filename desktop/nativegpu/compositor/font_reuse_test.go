package compositor

import (
	"sync"
	"testing"

	"golang.org/x/image/font/gofont/gomono"
	"golang.org/x/image/font/gofont/goregular"
)

func TestFontRegistrationReuse(t *testing.T) {
	c := newFontCache()
	register := func(data []byte) {
		t.Helper()
		if err := c.registerFont("Example", 400, false, data); err != nil {
			t.Fatal(err)
		}
	}
	register(goregular.TTF)
	original := c.resolveVariant("Example", 400, false)
	w, _ := c.MeasureText("iiii", "Example", 18, 400)
	italic := c.resolveVariant("Example", 400, true)
	c.mu.Lock()
	c.faceLocked(italic, 20)
	c.mu.Unlock()
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if err := c.registerFont(" 'EXAMPLE' ", 0, false, append([]byte(nil), goregular.TTF...)); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if got := c.resolveVariant("Example", 400, false); got != original {
		t.Errorf("identical bytes changed glyph atlas key from %v to %v", original, got)
	}
	if err := c.registerFont("Example", 400, false, []byte("invalid")); err == nil {
		t.Fatal("accepted invalid font")
	}
	if got, _ := c.MeasureText("iiii", "Example", 18, 400); got != w {
		t.Fatal("failed update changed metrics")
	}
	if err := c.registerFont("Example", 700, false, goregular.TTF); err != nil {
		t.Fatal(err)
	}
	bold := c.resolveVariant("Example", 700, false)
	c.MeasureText("iiii", "Example", 18, 700)
	register(gomono.TTF)
	if got, _ := c.MeasureText("iiii", "Example", 18, 400); got == w {
		t.Fatal("replacement did not change metrics")
	}
	if got := c.resolveVariant("Example", 700, false); got != bold {
		t.Fatal("replacement invalidated bold variant")
	}
	if len(c.fonts) != 2 || len(c.faces) != 2 || len(c.metrics) != 2 {
		t.Errorf("after replacement retained %d fonts, %d faces and %d metrics, want 2 each", len(c.fonts), len(c.faces), len(c.metrics))
	}
}

func BenchmarkRegisterSameFont(b *testing.B) {
	c := newFontCache()
	if err := c.registerFont("Example", 400, false, goregular.TTF); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(goregular.TTF)))
	for b.Loop() {
		if err := c.registerFont("Example", 400, false, goregular.TTF); err != nil {
			b.Fatal(err)
		}
	}
}

func TestStyledTextUsesRegisteredFace(t *testing.T) {
	const family = "Styled Measurement Test"
	defer UnregisterFont(family)
	if err := RegisterFont(family, 400, false, goregular.TTF); err != nil {
		t.Fatal(err)
	}
	if err := RegisterFont(family, 400, true, gomono.TTF); err != nil {
		t.Fatal(err)
	}
	const sample = "iiii"
	regular, _ := MeasureStyledText(sample, family, 19, 400, false)
	italic, _ := MeasureStyledText(sample, family, 19, 400, true)
	if italic <= regular {
		t.Fatalf("italic mono advance %g, regular advance %g", italic, regular)
	}
	fc := defaultFontCache()
	v := fc.resolveVariant(family, 400, true)
	atlas := newGlyphAtlas(256)
	var pen float32
	var prev rune
	for _, r := range sample {
		e, _, ok := atlas.getOrRasterize(fc, v, 19, r)
		if !ok {
			t.Fatal("missing glyph")
		}
		pen += fc.kernPx(v, 19, prev, r) + e.advance
		prev = r
	}
	if pen != italic {
		t.Fatalf("measured %g, atlas advance %g", italic, pen)
	}
	UnregisterFont(" 'STYLED MEASUREMENT TEST' ")
	if HasRegisteredFont(family) {
		t.Fatal("family still registered after release")
	}
}
