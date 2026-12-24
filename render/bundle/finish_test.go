//go:build !js || !wasm

package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

// TestSharpenRaisesContrastWithoutRinging sharpens a soft slope between two grays.
// The slope gets steeper, and flat parts stay as they are.
func TestSharpenRaisesContrastWithoutRinging(t *testing.T) {
	const size = 64
	soft := engine.RenderPostEffect{Kind: "dof", Params: map[string]float64{"focusDistance": 0.5, "aperture": 5, "maxBlur": 6}}
	draw := func(effects ...engine.RenderPostEffect) (steepest, flat int) {
		b := temporalScene(false)
		b.Background, b.Materials[0].Color = "#404040", "#c0c0c0"
		b.PostEffects = append([]engine.RenderPostEffect{soft}, effects...)
		picture := newTemporalRig(t, size, Config{}).frame(b)
		for y := range size {
			for x := range size {
				v := int(picture.RGBAAt(x, y).G)
				if v == int(picture.RGBAAt(1, 1).G) {
					flat++
				}
				if x > 0 {
					next := int(picture.RGBAAt(x-1, y).G)
					steepest = max(steepest, v-next, next-v)
				}
			}
		}
		return steepest, flat
	}
	before, flat := draw()
	half, _ := draw(engine.RenderPostEffect{Kind: "sharpen"})
	full, stillFlat := draw(engine.RenderPostEffect{Kind: "sharpen", Params: map[string]float64{"strength": 1, "clamp": 0.01}})
	none, _ := draw(engine.RenderPostEffect{Kind: "sharpen", Params: map[string]float64{"strength": 0}})
	if !(before < half && half < full) || none != before {
		t.Errorf("the steepest step is %d, with strength 0 %d, by default %d, with strength 1 %d; want the last two larger, in this order", before, none, half, full)
	}
	if stillFlat < flat*9/10 {
		t.Errorf("%d pixels have the color of the background, sharpened %d", flat, stillFlat)
	}
}

// TestGrainIsNoiseOfTheAskedSize measures the grain on a flat picture.
func TestGrainIsNoiseOfTheAskedSize(t *testing.T) {
	const size = 32
	spread := func(background string, effects ...engine.RenderPostEffect) (mean, deviation float64) {
		picture := newTemporalRig(t, size, Config{}).frame(engine.RenderBundle{Background: background, PostEffects: effects})
		sum, square := 0.0, 0.0
		for i := 1; i < len(picture.Pix); i += 4 {
			v := float64(picture.Pix[i])
			sum, square = sum+v, square+v*v
		}
		mean = sum / (size * size)
		return mean, math.Sqrt(square/(size*size) - mean*mean)
	}
	grain := func(intensity float64) engine.RenderPostEffect {
		return engine.RenderPostEffect{Kind: "grain", Intensity: intensity}
	}
	flat, still := spread("#808080")
	mean, strong := spread("#808080", grain(0.1))
	if still != 0 || math.Abs(mean-flat) > 1 {
		t.Errorf("the plain picture spreads by %.2f, and grain moves its mean from %.2f to %.2f", still, flat, mean)
	}
	_, capped := spread("#808080", grain(5))
	_, usual := spread("#808080", grain(0))
	_, dark := spread("#101010", grain(0.1))
	if capped != strong || !(usual > 0.3 && usual < strong/2) || dark > 0.75*strong {
		t.Errorf("grain spreads by %.2f, above the limit %.2f, by default %.2f, on a dark picture %.2f", strong, capped, usual, dark)
	}
}

// TestEdgesAreSmoothedBeforeGrain counts the FXAA passes. The scene decides the order
// when it lists FXAA itself.
func TestEdgesAreSmoothedBeforeGrain(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	for _, tc := range []struct {
		kinds []string
		early bool
	}{
		{[]string{"grain"}, true},
		{[]string{"toneMapping", "sharpen"}, true},
		{[]string{"toneMapping", "fxaa", "sharpen", "grain"}, true},
		{[]string{"toneMapping", "sharpen", "fxaa"}, false},
		{[]string{"sharpen", "toneMapping"}, false},
		{[]string{"toneMapping", "smaa", "grain"}, false},
		{[]string{"taa", "toneMapping", "grain"}, false},
		{[]string{"toneMapping", "vignette"}, false},
	} {
		b := temporalScene(false)
		b.PostEffects = effectList(tc.kinds...)
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		if got := r.earlyEdges.pipeline != nil; got != tc.early {
			t.Errorf("%v: FXAA runs in front of them: %v, want %v", tc.kinds, got, tc.early)
		}
	}
}

func TestFinishHoldsNothingAfterwards(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(kinds ...string) {
		t.Helper()
		b := temporalScene(false)
		b.PostEffects = effectList(kinds...)
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame("toneMapping", "sharpen", "grain")
	groups, writes := len(d.bindGroups), len(d.queue.writes)
	frame("toneMapping", "sharpen", "grain")
	if len(d.bindGroups) != groups {
		t.Errorf("a frame at rest makes %d bind groups", len(d.bindGroups)-groups)
	}
	for _, write := range d.queue.writes[writes:] {
		if write.buffer == r.finish[0].uniform || write.buffer == r.finish[1].uniform {
			t.Error("a frame at rest writes the numbers of the effects again")
		}
	}
	uniform := r.finish[0].uniform.(*fakeBuffer)
	frame("grain")
	if !uniform.destroyed || r.finish[0] != (finishPass{}) || r.finish[1].pipeline == nil {
		t.Error("sharpen is gone and holds resources, or grain lost its own")
	}
	frame()
	if r.finishLayer != (finishLayer{}) {
		t.Error("the effects are gone and still hold resources")
	}
}
