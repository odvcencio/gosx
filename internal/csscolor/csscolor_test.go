package csscolor

import (
	"math"
	"strings"
	"testing"

	"golang.org/x/image/colornames"
)

// The expected values are what a 2D canvas in Chromium 141 answers for the text.
func TestParse(t *testing.T) {
	for text, want := range map[string][4]float64{
		"red": {255, 0, 0, 1}, " Tomato ": {255, 99, 71, 1}, "rebeccapurple": {102, 51, 153, 1}, "transparent": {},
		"#abc": {170, 187, 204, 1}, "#ABCD": {170, 187, 204, 0.867}, "#11223380": {17, 34, 51, 0.5},
		"hsl(120 100% 40%)": {0, 204, 0, 1}, "hsla(200, 50%, 30%, 0.5)": {38, 89, 115, 0.5},
		"hsl(0.5turn 80% 60% / 25%)": {71, 235, 235, 0.25}, "hsl(-60deg 100% 50%)": {255, 0, 255, 1},
		"hsl(200grad 60% 50%)": {51, 204, 204, 1}, "hsl(3.14159rad 60% 50%)": {51, 204, 204, 1}, "hsl(120 40 40)": {61, 143, 61, 1},
		"hwb(90 20% 30%)": {115, 179, 51, 1}, "hwb(90 80% 60%)": {146, 146, 146, 1},
		"rgb(10 20 30 / 50%)": {10, 20, 30, 0.5}, "rgb(10%, 20%, 30%)": {26, 51, 77, 1}, "rgb(300, -5, 0)": {255, 0, 0, 1},
		"rgb(none 20 30)": {0, 20, 30, 1}, "RGB(1,2,3)": {1, 2, 3, 1}, "rgb(1,2,3": {1, 2, 3, 1},
	} {
		got, ok := Parse(text)
		for c := range got {
			scale := 255.0
			if c == 3 {
				scale = 1
			}
			if off := math.Abs(got[c]*scale - want[c]); !ok || c < 3 && off > 1e-9 || c == 3 && off > 0.002 {
				t.Errorf("%q is %v, %v; want %v", text, got, ok, want)
				break
			}
		}
	}
	for _, text := range []string{"", "nope", "#", "#12", "#12345", "#ggg", "rgb(1,2)", "rgb(a,b,c)", "rgb(1,2,3)x", "rgb(NaN,1,1)", "rgb(1,2,inf)", "hsl(50% 10% 10%)", "cmyk(1,2,3)", "oklch(0.7 0.1 50)", "color(srgb 1 0 0)", "e", "redred", "ff0000", "light red"} {
		if got, ok := Parse(text); ok || got != ([4]float64{}) {
			t.Errorf("%q is %v, %v; want nothing", text, got, ok)
		}
	}
}

func TestParseKnowsEveryName(t *testing.T) {
	for name, want := range colornames.Map {
		got, ok := Parse(strings.ToUpper(name))
		if !ok || got != ([4]float64{float64(want.R) / 255, float64(want.G) / 255, float64(want.B) / 255, 1}) {
			t.Errorf("%s is %v, %v; want %v", name, got, ok, want)
		}
	}
	if count := strings.Count(names, "#"); count != len(colornames.Map)+1 { // and rebeccapurple
		t.Errorf("%d names, want %d", count, len(colornames.Map)+1)
	}
}

func TestParseAllocatesNothingForHexAndNames(t *testing.T) {
	if allocs := testing.AllocsPerRun(100, func() { Parse("#a1b2c3"); Parse("cornflowerblue") }); allocs != 0 {
		t.Errorf("%v allocations, want 0", allocs)
	}
}

func FuzzParse(f *testing.F) {
	f.Add("hsl(0.5turn 80% 60% / 25%)")
	f.Add("redred")
	f.Fuzz(func(t *testing.T, text string) {
		got, ok := Parse(text)
		for _, channel := range got {
			if !(channel >= 0 && channel <= 1) || !ok && channel != 0 {
				t.Errorf("%q is %v, %v", text, got, ok)
			}
		}
	})
}
