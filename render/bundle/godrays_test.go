//go:build !js || !wasm

package bundle

import (
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

// sunBehindBar looks at the sun, which stands behind a bar.
func sunBehindBar(effects ...engine.RenderPostEffect) engine.RenderBundle {
	bar := lookBox("bar", 0, 1, 0)
	bar.Transforms[0], bar.Transforms[5] = 0.5, 3
	return engine.RenderBundle{
		Background: "#101010", Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50},
		Materials:       []engine.RenderMaterial{{Kind: "flat", Color: "#000000"}},
		Lights:          []engine.RenderLight{{Kind: "directional", Color: "#ff8000", Intensity: 1, DirectionZ: 1}},
		InstancedMeshes: []engine.RenderInstancedMesh{bar}, PostEffects: effects,
	}
}

func TestGodRaysShineAroundWhatHidesTheSun(t *testing.T) {
	const size = 64
	rig := newTemporalRig(t, size, Config{})
	curve := engine.RenderPostEffect{Kind: "toneMapping", Mode: "none"}
	plain := rig.frame(sunBehindBar(curve))
	if rig.renderer.rayUniform != nil {
		t.Fatal("a frame without god rays made resources for them")
	}
	rays := rig.frame(sunBehindBar(curve, engine.RenderPostEffect{Kind: "godRays", Intensity: 1}))
	more := func(x, y int) (red, blue int) {
		a, b := rays.RGBAAt(x, y), plain.RGBAAt(x, y)
		return int(a.R) - int(b.R), int(a.B) - int(b.B)
	}
	beside, blue := more(size/2+7, size/2)
	if beside < 20 || blue > 1 {
		t.Errorf("beside the bar the rays add %d red and %d blue, want the orange of the light", beside, blue)
	}
	if behind, _ := more(size/2, size/2); behind >= beside {
		t.Errorf("in front of the hidden sun the rays add %d, beside it %d", behind, beside)
	}
	if corner, _ := more(1, 1); corner > beside/4 {
		t.Errorf("far from the sun the rays add %d, near it %d", corner, beside)
	}
	if again := rig.frame(sunBehindBar(curve)); apart(again, plain) != 0 || rig.renderer.rayUniform != nil {
		t.Error("the frame after the rays differs, or keeps their resources")
	}
}

// TestGodRaysNeedASun lists the scenes in which the effect does nothing.
func TestGodRaysNeedASun(t *testing.T) {
	rays := engine.RenderPostEffect{Kind: "godRays", Intensity: 1}
	for name, change := range map[string]func(*engine.RenderBundle){
		"no light":    func(b *engine.RenderBundle) { b.Lights = nil },
		"behind":      func(b *engine.RenderBundle) { b.Lights[0].DirectionZ = -1 },
		"no strength": func(b *engine.RenderBundle) { b.PostEffects[0].Intensity = -1 },
		"a set sun": func(b *engine.RenderBundle) {
			b.Environment.World = &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "physical", SunDirection: [3]float64{0, -0.2, -1}}}
		},
		"no direction": func(b *engine.RenderBundle) { b.Lights[0].DirectionZ = 0 },
		"only a lamp":  func(b *engine.RenderBundle) { b.Lights[0].Kind = "point" },
		"a dark scene": func(b *engine.RenderBundle) { b.Lights[0].Color = "#000000" },
	} {
		with := sunBehindBar(rays, engine.RenderPostEffect{Kind: "toneMapping", Mode: "none"})
		change(&with)
		without := with
		without.PostEffects = with.PostEffects[1:]
		if got := apart(newTemporalRig(t, 32, Config{}).frame(with), newTemporalRig(t, 32, Config{}).frame(without)); got != 0 {
			t.Errorf("%s: the rays change the picture by %.2f", name, got)
		}
	}
}

func TestGodRaysRunFirst(t *testing.T) {
	b := sunBehindBar(engine.RenderPostEffect{Kind: "vignette"}, engine.RenderPostEffect{Kind: "godRays"}, engine.RenderPostEffect{Kind: "bloom"})
	var r Renderer
	if got := r.raysFirst(&b); len(got) != 3 || got[0].Kind != "godRays" || got[1].Kind != "vignette" || got[2].Kind != "bloom" {
		t.Errorf("order = %+v", got)
	}
	if b.PostEffects[0].Kind != "vignette" {
		t.Error("the list of the caller changed")
	}
	b.Lights = nil
	if got := r.raysFirst(&b); len(got) != 2 {
		t.Errorf("without a sun the list is %+v", got)
	}
}

// TestSunOfThePhysicalSky holds the numbers that sceneOceanUniformData gives for the
// default sky.
func TestSunOfThePhysicalSky(t *testing.T) {
	toward, light, ok := raySun(&engine.RenderBundle{Environment: engine.RenderEnvironment{World: &engine.RenderWorld{Sky: &engine.RenderSky{Mode: "physical", Intensity: 2}}}})
	if !ok || math.Abs(toward[1]-math.Sin(6*math.Pi/180)) > 1e-9 {
		t.Fatalf("toward the sun: %v, %t", toward, ok)
	}
	want := [3]float64{0.8542961169574637, 0.25775177245229947, 0.020226052264980116}
	for i := range want {
		if math.Abs(light[i]-want[i]) > 1e-5*want[i] {
			t.Errorf("light = %v, want %v", light, want)
			break
		}
	}
}
