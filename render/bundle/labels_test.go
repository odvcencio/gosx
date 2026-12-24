//go:build !js || !wasm

package bundle

import (
	"encoding/binary"
	"slices"
	"strings"
	"testing"

	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/gomono"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/vector"

	"m31labs.dev/gosx/engine"
)

func TestCSSFonts(t *testing.T) {
	for value, want := range map[string]cssFont{
		`600 13px "IBM Plex Sans", 'Segoe UI', sans-serif`: {13, 600, false, []string{"ibm plex sans", "segoe ui", "sans-serif"}},
		`italic bold 1.5rem/2 Georgia`:                     {24, 700, true, []string{"georgia"}},
		`12pt monospace`:                                   {16, 400, false, []string{"monospace"}},
		`-9223372036854775407 13px monospace`:              {13, 400, false, []string{"monospace"}},
	} {
		got, ok := parseCSSFont(value)
		if !ok || got.size != want.size || got.weight != want.weight || got.italic != want.italic || !slices.Equal(got.families, want.families) {
			t.Errorf("%s = %+v, %v", value, got, ok)
		}
	}
	for _, value := range []string{"", "bold", "Georgia", "13px", "0px Georgia", "NaNpx Georgia", "99999px Georgia"} {
		if got, ok := parseCSSFont(value); ok {
			t.Errorf("%q = %+v", value, got)
		}
	}
}

func TestCSSColors(t *testing.T) {
	for value, want := range map[string][4]float64{
		"#f00":                      {1, 0, 0, 1},
		"#0f08":                     {0, 1, 0, 136.0 / 255},
		"#336699":                   {0.2, 0.4, 0.6, 1},
		"#33669900":                 {0.2, 0.4, 0.6, 0},
		" RGBA(51, 102, 153, 0.25)": {0.2, 0.4, 0.6, 0.25},
		"rgb(20% 40% 60% / 50%)":    {0.2, 0.4, 0.6, 0.5},
		"rgb(300, -5, 0)":           {1, 0, 0, 1},
		"Tomato":                    {1, 99.0 / 255, 71.0 / 255, 1},
		"transparent":               {},
	} {
		if got, ok := parseCSSColorAlpha(value); !ok || got != want {
			t.Errorf("%s = %v, %v, want %v", value, got, ok, want)
		}
	}
	for _, value := range []string{"", "#12", "#gggggg", "rgb(1, 2)", "rgb(1, 2, 3", "rgb(NaN, 0, 0)", "var(--ink)"} {
		if got, ok := parseCSSColorAlpha(value); ok {
			t.Errorf("%q = %v", value, got)
		}
	}
}

func labelRenderer(t *testing.T, fonts ...Font) *Renderer {
	t.Helper()
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}, Fonts: fonts})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Destroy)
	return r
}

func labelFrame(t *testing.T, r *Renderer, labels ...engine.RenderLabel) {
	t.Helper()
	if err := r.Frame(engine.RenderBundle{Labels: labels}, 320, 240, 0); err != nil {
		t.Fatal(err)
	}
}

func TestLabelImagesAreKeptWhileInUse(t *testing.T) {
	r := labelRenderer(t)
	a, b := engine.RenderLabel{Text: "A"}, engine.RenderLabel{Text: "B", Position: engine.RenderPoint{X: 200}}
	labelFrame(t, r, a, b)
	first := r.spriteDraws[0].image
	a.Position.X = 50
	labelFrame(t, r, a)
	if len(r.spriteDraws) != 1 || r.spriteDraws[0].image != first {
		t.Error("a label that moved was drawn again")
	}
	labelFrame(t, r, a)
	if len(r.labelImages) != 1 {
		t.Errorf("%d images are kept for one label", len(r.labelImages))
	}
	labelFrame(t, r)
	labelFrame(t, r)
	if len(r.labelImages) != 0 {
		t.Errorf("%d images are kept for no label", len(r.labelImages))
	}
}

// TestLabelsThatOverlap keeps the one with more priority, then the nearer one.
func TestLabelsThatOverlap(t *testing.T) {
	r := labelRenderer(t)
	for _, tc := range []struct {
		name          string
		first, second engine.RenderLabel
		want          int
	}{
		{"avoid", engine.RenderLabel{}, engine.RenderLabel{}, 1},
		{"allow", engine.RenderLabel{Depth: 1}, engine.RenderLabel{Depth: 2, Collision: "allow"}, 2},
		{"the first gives way to nothing", engine.RenderLabel{Depth: 1, Collision: "allow"}, engine.RenderLabel{Depth: 2}, 1},
		{"apart", engine.RenderLabel{}, engine.RenderLabel{OffsetX: 100}, 2},
	} {
		tc.first.Text, tc.second.Text = "one", "two"
		labelFrame(t, r, tc.first, tc.second)
		if len(r.spriteDraws) != tc.want {
			t.Errorf("%s: %d labels, want %d", tc.name, len(r.spriteDraws), tc.want)
		}
	}
	far, near, vip := engine.RenderLabel{Text: "far", Depth: 5}, engine.RenderLabel{Text: "near", Depth: 1}, engine.RenderLabel{Text: "very important", Depth: 9, Priority: 1}
	width := func(l engine.RenderLabel) float64 {
		labelFrame(t, r, l)
		return r.spriteDraws[0].image.width
	}
	nearWidth, vipWidth := width(near), width(vip)
	labelFrame(t, r, far, near)
	if r.spriteDraws[0].image.width != nearWidth {
		t.Error("the nearer label gave way")
	}
	labelFrame(t, r, far, near, vip)
	if len(r.spriteDraws) != 1 || r.spriteDraws[0].image.width != vipWidth {
		t.Error("the label with more priority gave way")
	}
}

func TestLabelProblemsAreReportedWhileTheyLast(t *testing.T) {
	r := labelRenderer(t)
	for name, label := range map[string]engine.RenderLabel{
		"characters": {ID: "a", Text: "漢字"},
		"size":       {ID: "a", Text: strings.Repeat("wide ", 2000), MaxWidth: 9000},
	} {
		labelFrame(t, r, label)
		if notes := r.Stats().Unsupported; len(notes) != 1 || notes[0].Target != "a" {
			t.Errorf("%s: %+v", name, notes)
		}
		labelFrame(t, r)
		labelFrame(t, r)
		if notes := r.Stats().Unsupported; len(notes) != 0 {
			t.Errorf("%s: still reported: %+v", name, notes)
		}
	}
	labelFrame(t, r, engine.RenderLabel{Text: "e\u200d\ufe0f\tq \xff"})
	if notes := r.Stats().Unsupported; len(notes) > 1 {
		t.Errorf("invisible characters are reported: %+v", notes)
	}
}

func TestLabelFontsArePickedByFamilyWeightAndStyle(t *testing.T) {
	r := labelRenderer(t, Font{Family: "Brand", Data: goregular.TTF}, Font{Family: "Brand", Weight: 700, Data: gobold.TTF},
		Font{Family: "Brand", Italic: true, Data: gomono.TTF})
	if err := r.ensureLabelFonts(); err != nil {
		t.Fatal(err)
	}
	for value, want := range map[string]int{
		`13px brand`:             0,
		`600 13px "Brand"`:       1,
		`italic 13px Brand`:      2,
		`13px Other, Brand`:      0,
		`13px Other, sans-serif`: 3,
		`600 13px Other`:         4,
		`13px monospace`:         5,
	} {
		font, _ := parseCSSFont(value)
		if got := r.labelFace(font); got != want {
			t.Errorf("%s picks %d, want %d", value, got, want)
		}
	}
	if _, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}, Fonts: []Font{{Family: "Bad", Data: []byte("wOF2")}}}); err == nil || !strings.Contains(err.Error(), "Bad") {
		t.Errorf("a broken font gives %v", err)
	}
}

// TestDamagedGlyphsDoNotCrash changes the outlines in a font that otherwise
// parses, among them the nested parts of accented letters.
func TestDamagedGlyphsDoNotCrash(t *testing.T) {
	sound, err := newGlyphFont("0", goregular.TTF)
	if err != nil {
		t.Fatal(err)
	}
	draw := func(f *glyphFont) {
		for id := range 200 {
			path, budget := vector.NewRasterizer(20, 20), glyphBudget
			f.draw(path, id, glyphMatrix{xx: 0.01, yy: -0.01, dy: 15}, &budget)
		}
	}
	draw(sound)
	for seed := range 40 {
		broken := *sound
		broken.glyf, broken.loca = slices.Clone(sound.glyf), slices.Clone(sound.loca)
		for i := seed; i < len(broken.glyf); i += 7 + seed {
			broken.glyf[i] = byte(i * (seed + 1))
		}
		if seed%2 == 1 {
			for i := seed; i < len(broken.loca); i += 31 {
				broken.loca[i] ^= 0x5a
			}
		}
		draw(&broken)
	}
	// A glyph that names itself as its own part, twice.
	self := []byte{0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x22, 0, 0, 0, 0, 0, 0x02, 0, 0, 0, 0}
	loop := glyphFont{glyf: self, loca: binary.BigEndian.AppendUint16([]byte{0, 0}, uint16(len(self)/2))}
	budget := glyphBudget
	loop.draw(vector.NewRasterizer(4, 4), 0, glyphMatrix{xx: 1, yy: 1}, &budget)
	if budget >= 0 {
		t.Errorf("the budget was not used up: %d", budget)
	}
}
