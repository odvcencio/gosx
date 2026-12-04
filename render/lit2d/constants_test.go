// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Changes: pin the port's constants against the source, without running it.

package lit2d

import (
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestConstants(t *testing.T) {
	for _, tt := range []struct {
		name      string
		got, want float64
	}{
		{"QualityAuto", float64(QualityAuto), 0},                    // GoSX design 4.2; no pixelcore numeric equivalent.
		{"QualityHigh", float64(QualityHigh), 1},                    // GoSX design 4.2; pixelcore governor.js:39 uses string tiers.
		{"QualityMed", float64(QualityMed), 2},                      // GoSX design 4.2; pixelcore governor.js:39 uses string tiers.
		{"QualityLow", float64(QualityLow), 3},                      // GoSX design 4.2; pixelcore governor.js:39 uses string tiers.
		{"QualityFlat", float64(QualityFlat), 4},                    // GoSX design 4.2; new tier, no pixelcore equivalent.
		{"FlipX", float64(FlipX), 1},                                // GoSX design 4.2; new sprite API, no pixelcore equivalent.
		{"FlipY", float64(FlipY), 2},                                // GoSX design 4.2; new sprite API, no pixelcore equivalent.
		{"Rotate90", float64(Rotate90), 4},                          // GoSX design 4.2; new sprite API, no pixelcore equivalent.
		{"Rotate180", float64(Rotate180), 8},                        // GoSX design 4.2; new sprite API, no pixelcore equivalent.
		{"Padding", Padding, 1},                                     // pixelcore renderer.js:85.
		{"DefaultGuardPx", DefaultGuardPx, 48},                      // pixelcore renderer.js:92.
		{"MaxLights", MaxLights, 256},                               // pixelcore passes/extract.js:26.
		{"PointBudget", PointBudget, 12},                            // pixelcore passes/composite.js:28.
		{"MaxCasters", MaxCasters, 64},                              // pixelcore references/framework.md:958.
		{"MaxAreas", MaxAreas, 8},                                   // pixelcore shaders/composite.glsl.js:178.
		{"OccCast", float64(OccCast), 176},                          // pixelcore pixelbuf.js:29.
		{"EmissionSteps", float64(EmissionSteps), 14},               // pixelcore batch.js:82.
		{"NormalZero", float64(NormalZero), 128},                    // pixelcore pixelbuf.js:56-57.
		{"SkySnapZ", SkySnapZ, 0.97},                                // pixelcore depth.js:66.
		{"MaxScrollClasses", MaxScrollClasses, 8},                   // pixelcore passes/gbuffer.js:43.
		{"ScrollSubpixels", ScrollSubpixels, 4096},                  // pixelcore passes/gbuffer.js:473.
		{"ScrollWorld", float64(ScrollWorld), 0},                    // pixelcore passes/gbuffer.js:116,132.
		{"ScrollParallax", float64(ScrollParallax), 1},              // pixelcore passes/gbuffer.js:116,139.
		{"ScrollScreen", float64(ScrollScreen), 2},                  // pixelcore passes/gbuffer.js:116,142.
		{"MaxMaterials", MaxMaterials, 32},                          // pixelcore material.js:30.
		{"MaterialStride", MaterialStride, 8},                       // pixelcore material.js:32.
		{"MaterialSteps", MaterialSteps, 16},                        // pixelcore material.js:39.
		{"MaterialReceiveScale", MaterialReceiveScale, 255.0 / 112}, // pixelcore material.js:34.
		{"LightPlain", float64(LightPlain), 0},                      // pixelcore renderer.js:1843.
		{"LightPoint", float64(LightPoint), 1},                      // pixelcore renderer.js:1843.
		{"LightSpark", float64(LightSpark), 2},                      // pixelcore renderer.js:1843.
		{"LightGlow", float64(LightGlow), 3},                        // pixelcore renderer.js:1843.
	} {
		t.Run(tt.name, func(t *testing.T) {
			if tt.got != tt.want {
				t.Fatalf("got %v, want %v", tt.got, tt.want)
			}
		})
	}
}

type pin struct {
	path string
	want any
}

// checkPins requires every field to be pinned, including zero and nil fields.
// A pin may cover a whole array or slice; a new unpinned default fails the test.
func checkPins(t *testing.T, value any, pins []pin) {
	t.Helper()
	root := reflect.ValueOf(value)
	covered := make(map[string]bool)
	for _, p := range pins {
		if covered[p.path] {
			t.Fatalf("duplicate pin %s", p.path)
		}
		covered[p.path] = true
		v := root
		for _, part := range strings.Split(p.path, ".") {
			v = v.FieldByName(part)
			if !v.IsValid() {
				t.Fatalf("unknown default %s", p.path)
			}
		}
		if p.want == nil && (v.Kind() == reflect.Pointer || v.Kind() == reflect.Slice) && v.IsNil() {
			continue
		}
		if !reflect.DeepEqual(v.Interface(), p.want) {
			t.Errorf("%s = %#v, want %#v", p.path, v.Interface(), p.want)
		}
	}
	var walk func(reflect.Value, string)
	walk = func(v reflect.Value, path string) {
		if covered[path] {
			return
		}
		if v.Kind() != reflect.Struct {
			t.Errorf("default %s is not pinned", path)
			return
		}
		for i := 0; i < v.NumField(); i++ {
			next := v.Type().Field(i).Name
			if path != "" {
				next = path + "." + next
			}
			walk(v.Field(i), next)
		}
	}
	walk(root, "")
}

func TestDefaultDepth(t *testing.T) {
	checkPins(t, DefaultDepth(), []pin{
		{"Near", 0.06},                   // pixelcore depth.js:41.
		{"Fore", 0.14},                   // pixelcore depth.js:42.
		{"Front", 0.30},                  // pixelcore depth.js:43.
		{"Hero", 0.36},                   // pixelcore depth.js:44.
		{"Actor", 0.38},                  // pixelcore depth.js:45.
		{"Surface", 0.42},                // pixelcore depth.js:46.
		{"Prop", 0.46},                   // pixelcore depth.js:47.
		{"Wall", 0.56},                   // pixelcore depth.js:48.
		{"BG1", 0.68},                    // pixelcore depth.js:49.
		{"BG2", 0.80},                    // pixelcore depth.js:50.
		{"BG3", 0.92},                    // pixelcore depth.js:51.
		{"Sky", 1.0},                     // pixelcore depth.js:52.
		{"PlayMin", 0.25},                // pixelcore depth.js:132 (FRONT - .05).
		{"PlayMax", 0.56},                // pixelcore depth.js:132 (WALL).
		{"Behind", 0.5800000000000001},   // pixelcore depth.js:133 (WALL + .02), binary64.
		{"FrameZ", 0.18},                 // pixelcore depth.js:133.
		{"FullFG", 0.27999999999999997},  // pixelcore depth.js:133 (FRONT - .02), binary64.
		{"BGStart", 0.6200000000000001},  // pixelcore depth.js:114.
		{"BGSplit1", 0.74},               // pixelcore depth.js:115.
		{"BGSplit2", 0.8600000000000001}, // pixelcore depth.js:116.
		{"SkyZ", 0.97},                   // pixelcore depth.js:134.
		{"AirZ", 0.5},                    // pixelcore depth.js:134.
		{"Far", 0.92},                    // pixelcore depth.js:112.
		{"Tol", 0.045},                   // pixelcore depth.js:134.
		{"ActorByteMin", 91.0},           // pixelcore depth.js:136,152.
		{"ActorByteMax", 98.0},           // pixelcore depth.js:136,153.
		{"HeroByteMax", 93.5},            // pixelcore depth.js:136,154.
		{"Bands", []DepthBand{
			{"NEAR", 0.06, 1.25}, // pixelcore depth.js:41.
			{"FORE", 0.14, 1.10}, // pixelcore depth.js:42.
			{"FRONT", 0.30, 1},   // pixelcore depth.js:43,102.
			{"HERO", 0.36, 1},    // pixelcore depth.js:44,102.
			{"ACTOR", 0.38, 1},   // pixelcore depth.js:45,102.
			{"SURFACE", 0.42, 1}, // pixelcore depth.js:46,102.
			{"PROP", 0.46, 1},    // pixelcore depth.js:47,102.
			{"WALL", 0.56, 1},    // pixelcore depth.js:48,102.
			{"BG1", 0.68, 0.75},  // pixelcore depth.js:49.
			{"BG2", 0.80, 0.50},  // pixelcore depth.js:50.
			{"BG3", 0.92, 0.25},  // pixelcore depth.js:51.
			{"SKY", 1, 0.05},     // pixelcore depth.js:52.
		}},
	})
}

func TestDepthConversions(t *testing.T) {
	for b := 1; b <= 255; b++ {
		if got := DepthByte(ByteDepth(uint8(b))); got != uint8(b) {
			t.Fatalf("byte %d round trip = %d", b, got)
		}
	}
	for _, tt := range []struct {
		z    float64
		want uint8
	}{
		{-1, 1}, {0, 1}, {0.5, 128}, {0.97, 247}, {1, 255}, {2, 255},
		{math.Inf(-1), 1}, {math.Inf(1), 255}, {math.NaN(), 1},
	} {
		if got := DepthByte(tt.z); got != tt.want {
			t.Errorf("DepthByte(%v) = %v, want %v", tt.z, got, tt.want)
		}
	}
	if ByteDepth(0) != 0 {
		t.Fatal("empty byte must decode to 0")
	}
	d := DefaultDepth()
	for _, b := range d.Bands {
		if got := d.ParallaxOf(b.Z); got != b.Parallax {
			t.Errorf("%s parallax = %v, want %v", b.Name, got, b.Parallax)
		}
	}
	for i := 0; i+1 < len(d.Bands); i++ {
		b, n := d.Bands[i], d.Bands[i+1]
		if b.Parallax == n.Parallax {
			continue
		}
		mid := (b.Z + n.Z) / 2
		if d.ParallaxOf(math.Nextafter(mid, math.Inf(-1))) != b.Parallax || d.ParallaxOf(mid) != n.Parallax {
			t.Errorf("wrong parallax transition at %v", mid)
		}
	}
}

func TestDefaultMaterials(t *testing.T) {
	want := MaterialTable{0: {Receive: 1}} // pixelcore material.js:36-37: all zero except table[0].
	if got := DefaultMaterials(); got != want {
		t.Fatalf("materials = %#v, want %#v", got, want)
	}
}

func TestDefaultsAreIndependent(t *testing.T) {
	d := DefaultDepth()
	d.Bands[0].Parallax = 99
	if DefaultDepth().Bands[0].Parallax != 1.25 {
		t.Fatal("shared default bands")
	}
	m := DefaultMaterials()
	m[0].Receive = 99
	if DefaultMaterials()[0].Receive != 1 {
		t.Fatal("shared default materials")
	}
}
