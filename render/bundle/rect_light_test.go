package bundle

import (
	"bytes"
	"encoding/base64"
	"math"
	"os"
	"regexp"
	"testing"

	"m31labs.dev/gosx/engine"
)

func TestRectLightTableIsTheBrowsers(t *testing.T) {
	source, err := os.ReadFile("../../client/runtime/scene3d/hair-sss-wgpu.ts")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`LTC_LUT_64X64_B64 = "([^"]+)"`).FindSubmatch(source)
	if match == nil {
		t.Fatal("hair-sss-wgpu.ts holds no LTC_LUT_64X64_B64")
	}
	want, err := base64.StdEncoding.DecodeString(string(match[1]))
	if err != nil {
		t.Fatal(err)
	}
	if len(want) != rectLTCEntries*12 || !bytes.Equal(rectLTC, want) {
		t.Errorf("rect_light_ltc.bin holds %d bytes that differ from the %d of the browser", len(rectLTC), len(want))
	}
}

// TestRectLightEdges follows sceneWebGPURectAreaBasis.
func TestRectLightEdges(t *testing.T) {
	for _, tc := range []struct {
		light         engine.RenderLight
		width, height [3]float32
	}{
		{engine.RenderLight{}, [3]float32{0.5, 0, 0}, [3]float32{0, 0, -0.5}},
		{engine.RenderLight{DirectionZ: -3, Width: 4, Height: 2}, [3]float32{0, 2, 0}, [3]float32{-1, 0, 0}},
		{engine.RenderLight{DirectionX: 1, Width: 4, Height: -2}, [3]float32{0, 2, 0}, [3]float32{}},
		{engine.RenderLight{DirectionZ: -1, Tangent: [3]float64{2, 0, 5}, Width: 4, Height: 2}, [3]float32{2, 0, 0}, [3]float32{0, 1, 0}},
		{engine.RenderLight{DirectionZ: -1, Tangent: [3]float64{0, 0, 5}, Width: 4, Height: 2}, [3]float32{0, 2, 0}, [3]float32{-1, 0, 0}},
		{engine.RenderLight{Kind: "tube-area", DirectionZ: -1, Tangent: [3]float64{0, 0, 5}, Width: 4, Height: 0.3}, [3]float32{0, 0, 2}, [3]float32{0.3, 0, 0}},
	} {
		width, height := rectLightEdges(tc.light)
		for i := range width {
			if math.Abs(float64(width[i]-tc.width[i])) > 1e-6 || math.Abs(float64(height[i]-tc.height[i])) > 1e-6 {
				t.Errorf("%+v: edges %v and %v, want %v and %v", tc.light, width, height, tc.width, tc.height)
				break
			}
		}
	}
}

// TestRectTableLoadsWithTheFirstRectLight also checks that it stays.
func TestRectTableLoadsWithTheFirstRectLight(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(kinds ...string) {
		t.Helper()
		var b engine.RenderBundle
		for _, kind := range kinds {
			b.Lights = append(b.Lights, engine.RenderLight{Kind: kind})
		}
		if err := r.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame("point")
	if r.rectTableSize != rectLTCEntrySize {
		t.Errorf("without a rectangular light the table has %d bytes", r.rectTableSize)
	}
	frame("point", "Rect-Area")
	full := r.rectTableBuf
	if r.rectTableSize != rectLTCEntries*rectLTCEntrySize {
		t.Errorf("with a rectangular light the table has %d bytes", r.rectTableSize)
	}
	if bound := r.litBindGrp.(*fakeBindGroup).desc.Entries[9].Buffer; bound != full {
		t.Error("the lit bind group holds another table")
	}
	frame("point")
	if r.rectTableBuf != full {
		t.Error("the table was dropped")
	}
}

// An unknown kind lights as a point, so each name of the rectangle must be known.
func TestRectLightNames(t *testing.T) {
	for _, kind := range []string{"rect-area", "RectArea", " area "} {
		if got := lightKindCode(kind); got != lightKindRectArea {
			t.Errorf("%q has the code %v, want %v", kind, got, lightKindRectArea)
		}
	}
}
