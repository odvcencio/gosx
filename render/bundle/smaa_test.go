//go:build !js || !wasm

package bundle

import (
	"encoding/binary"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// slantedEdge shows a flat box that is turned a little, so that its edges are long
// stairs, on a background of another color.
func slantedEdge(effects ...engine.RenderPostEffect) engine.RenderBundle {
	box := lookBox("a", 0, 1.6, 0)
	for i, v := range mat4RotateZ(0.09) {
		box.Transforms[i] = float64(v) * 1.6
	}
	box.Transforms[15] = 1
	return engine.RenderBundle{
		Background: "#204060", Camera: engine.RenderCamera{Z: 4, FOV: 1, Near: 0.1, Far: 50},
		Materials:       []engine.RenderMaterial{{Kind: "flat", Color: "#f0f0e0"}},
		InstancedMeshes: []engine.RenderInstancedMesh{box}, PostEffects: effects,
	}
}

// TestSMAASmoothsLongStairsBetterThanFXAA compares the light of both pictures with
// that of a picture drawn eight times larger. SMAA mixes light, so the average is one
// of light too.
func TestSMAASmoothsLongStairsBetterThanFXAA(t *testing.T) {
	const size, by = 96, 8
	light := func(v uint8) float64 { return math.Pow(float64(v)/255, 2.2) }
	large := newTemporalRig(t, size*by, Config{}).frame(slantedEdge())
	apartFromLarge := func(effects ...engine.RenderPostEffect) float64 {
		picture, sum := newTemporalRig(t, size, Config{}).frame(slantedEdge(effects...)), 0.0
		for y := range size {
			for x := range size {
				want := 0.0
				for i := range by * by {
					want += light(large.RGBAAt(x*by+i%by, y*by+i/by).G) / (by * by)
				}
				d := light(picture.RGBAAt(x, y).G) - want
				sum += d * d
			}
		}
		return 255 * math.Sqrt(sum/(size*size))
	}
	fxaa, smaa := apartFromLarge(), apartFromLarge(engine.RenderPostEffect{Kind: "smaa"})
	t.Logf("apart from the large picture: FXAA %.2f, SMAA %.2f", fxaa, smaa)
	if smaa > fxaa*0.8 {
		t.Errorf("SMAA is %.2f from the large picture, FXAA %.2f", smaa, fxaa)
	}
}

func TestSMAASettingsHaveTheDefaultsOfTheBrowser(t *testing.T) {
	read := func(effect engine.RenderPostEffect) (out [3]float32) {
		data := smaaSettings(effect)
		for i := range out {
			out[i] = math.Float32frombits(binary.LittleEndian.Uint32(data[i*4:]))
		}
		return out
	}
	for name, tc := range map[string]struct {
		effect engine.RenderPostEffect
		want   [3]float32
	}{
		"unset":     {want: [3]float32{0.05, 32, 0.25}},
		"negative":  {engine.RenderPostEffect{Threshold: -1, Params: map[string]float64{"maxSearchSteps": -3, "cornerRounding": -1}}, [3]float32{0.05, 32, 0.25}},
		"authored":  {engine.RenderPostEffect{Threshold: 0.1, Params: map[string]float64{"maxSearchSteps": 8, "cornerRounding": 0.5}}, [3]float32{0.1, 8, 0.5}},
		"too small": {engine.RenderPostEffect{Threshold: 0.001, Params: map[string]float64{"maxSearchSteps": 1}}, [3]float32{0.02, 4, 0.25}},
		"too large": {engine.RenderPostEffect{Threshold: 9, Params: map[string]float64{"maxSearchSteps": 99, "cornerRounding": 7}}, [3]float32{0.5, 32, 1}},
	} {
		if got := read(tc.effect); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
	// A surface that encodes the picture itself receives light.
	for format, light := range map[gpu.TextureFormat]bool{gpu.FormatBGRA8Unorm: false, gpu.FormatBGRA8UnormSRGB: true, gpu.FormatRGB10A2Unorm: true} {
		if got := strings.Contains(smaaSource(format), "LIGHT : bool = true"); got != light {
			t.Errorf("surface format %v: the picture holds light: %t, want %t", format, got, light)
		}
	}
}

func TestSMAAHoldsNothingWhenNoFrameAsks(t *testing.T) {
	rig := newTemporalRig(t, 32, Config{})
	plain := rig.frame(slantedEdge())
	if rig.renderer.smaaLayer != (smaaLayer{}) {
		t.Fatal("a frame without SMAA made resources for it")
	}
	smooth := rig.frame(slantedEdge(engine.RenderPostEffect{Kind: "smaa"}))
	if apart(plain, smooth) == 0 {
		t.Error("SMAA changed nothing")
	}
	if got := rig.frame(slantedEdge()); apart(plain, got) != 0 || rig.renderer.smaaLayer != (smaaLayer{}) {
		t.Error("the frame after SMAA differs, or keeps its resources")
	}
	// SMAA takes the place of FXAA, also when the scene lists both.
	both := rig.frame(slantedEdge(engine.RenderPostEffect{Kind: "fxaa"}, engine.RenderPostEffect{Kind: "smaa"}))
	if apart(both, smooth) != 0 {
		t.Error("SMAA next to FXAA differs from SMAA alone")
	}
}
