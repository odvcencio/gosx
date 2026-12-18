package bundle

import (
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

func reliefLane(b []byte, offset int) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(b[offset : offset+4]))
}

func TestMaterialReliefFlagsStrengthAndScale(t *testing.T) {
	zero := 0.0
	cases := []struct {
		name            string
		mat             engine.RenderMaterial
		flags           uint32
		scale, strength float32
	}{
		{"orm", engine.RenderMaterial{ORMMap: "orm", RoughnessMap: "other-r", MetalnessMap: "other-m", ParallaxScale: 0.4}, 1, 0.15, 1},
		{"ao", engine.RenderMaterial{OcclusionMap: "ao"}, 2, 0, 1},
		{"height", engine.RenderMaterial{HeightMap: "height", ParallaxScale: 0.1}, 4, 0.1, 0},
		{"spec intensity", engine.RenderMaterial{SpecularIntensityMap: "si"}, 8, 0, 0},
		{"spec color", engine.RenderMaterial{SpecularColorMap: "sc"}, 16, 0, 0},
		{"shared specular", engine.RenderMaterial{SpecularIntensityMap: "same", SpecularColorMap: "same"}, 48, 0, 0},
		{"height orm ao zero", engine.RenderMaterial{ORMMap: "orm", HeightMap: "height", ParallaxScale: 2, OcclusionStrength: &zero}, 5, 0.15, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fp := materialFromRender(tc.mat)
			b := materialUniformBytes(fp)
			if got := reliefLane(b, 72); got != float32(tc.flags) {
				t.Fatalf("flags at 72 = %v, want %v", got, tc.flags)
			}
			if got := reliefLane(b, 76); got != tc.scale {
				t.Fatalf("parallax scale at 76 = %v, want %v", got, tc.scale)
			}
			if got := reliefLane(b, 104); got != tc.strength {
				t.Fatalf("AO strength at 104 = %v, want %v", got, tc.strength)
			}
		})
	}
	if fp := materialFromRender(engine.RenderMaterial{OcclusionMap: "ao", OcclusionStrength: &zero}); reliefLane(materialUniformBytes(fp), 104) != 0 {
		t.Fatal("explicit zero AO strength was replaced")
	}
}

func TestMaterialReliefORMOverridesIndividualMaps(t *testing.T) {
	base := engine.RenderMaterial{ORMMap: "packed", RoughnessMap: "r1", MetalnessMap: "m1"}
	want := materialFromRender(base)
	for _, changes := range []engine.RenderMaterial{
		{ORMMap: "packed", RoughnessMap: "r2", MetalnessMap: "m1"},
		{ORMMap: "packed", RoughnessMap: "r1", MetalnessMap: "m2", OcclusionMap: "ao"},
	} {
		got := materialFromRender(changes)
		if got != want {
			t.Fatalf("individual maps changed packed ORM fingerprint: got %+v want %+v", got, want)
		}
	}
	b := materialUniformBytes(want)
	if reliefLane(b, 56) != 1 || reliefLane(b, 60) != 0 {
		t.Fatalf("ORM rough/metal texture lanes = %v/%v, want 1/0", reliefLane(b, 56), reliefLane(b, 60))
	}
}

func TestMaterialReliefCacheIdentity(t *testing.T) {
	base := engine.RenderMaterial{Color: "#ffffff", HeightMap: "height", ParallaxScale: 0.05, SpecularColorMap: "spec", SpecularColor: reliefTint(1, 1, 1)}
	original := materialFromRender(base)
	variants := []engine.RenderMaterial{
		{Color: "#ffffff", HeightMap: "height", ParallaxScale: 0.06, SpecularColorMap: "spec", SpecularColor: reliefTint(1, 1, 1)},
		{Color: "#ffffff", HeightMap: "height2", ParallaxScale: 0.05, SpecularColorMap: "spec", SpecularColor: reliefTint(1, 1, 1)},
		{Color: "#ffffff", HeightMap: "height", ParallaxScale: 0.05, SpecularColorMap: "spec", SpecularColor: reliefTint(0.5, 1, 1)},
	}
	for i, mat := range variants {
		if materialFromRender(mat) == original {
			t.Errorf("variant %d shares cache identity", i)
		}
	}
	if original == defaultVertexColorMaterial() {
		t.Fatal("mapped material shares default fingerprint")
	}
}

func reliefTint(r, g, b float64) *[3]float64 { c := [3]float64{r, g, b}; return &c }

func TestMaterialReliefSpecularColorMapLanes(t *testing.T) {
	fp := materialFromRender(engine.RenderMaterial{Color: "#ffffff", IOR: reliefFloat(1.5), SpecularIntensity: reliefFloat(0.5), SpecularColor: reliefTint(50, 0.5, 0), SpecularColorMap: "color-map"})
	b := materialUniformBytes(fp)
	// The map lane retains unclamped IOR F0 multiplied by the HDR authored tint.
	want := [3]float32{2, 0.02, 0}
	for i, v := range want {
		if got := reliefLane(b, 32+i*4); got != v {
			t.Fatalf("color-map F0 lane %d = %v, want %v", i, got, v)
		}
	}
	// Reference specular lane keeps the scalar intensity in F90.
	if got := reliefLane(b, 124); got != 0.5 {
		t.Fatalf("reference F90 at 124 = %v, want 0.5", got)
	}
}

func reliefFloat(v float64) *float64 { return &v }
