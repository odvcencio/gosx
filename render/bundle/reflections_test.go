//go:build !js || !wasm

package bundle

import (
	"image"
	"reflect"
	"testing"

	"m31labs.dev/gosx/engine"
)

// reflectionScene is a red box above a polished or rough metal floor.
func reflectionScene(roughness float64, effects ...engine.RenderPostEffect) engine.RenderBundle {
	box, floor := lookBox("box", 0, 1, 0), lookBox("floor", 1, 1, 0)
	box.Transforms = []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.7, 0, 1}
	floor.Transforms = []float64{20, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 14, 0, 0, -0.1, 0, 1}
	return engine.RenderBundle{
		Background: "#000000", Camera: engine.RenderCamera{Y: 0.8, Z: 5, FOV: 0.8, Near: 0.1, Far: 50},
		Environment: engine.RenderEnvironment{ToneMapping: "none"},
		Materials: []engine.RenderMaterial{
			{Kind: "flat", Color: "#ff2020"},
			{Kind: "standard", Color: "#ffffff", Roughness: roughness, Metalness: 1},
		},
		InstancedMeshes: []engine.RenderInstancedMesh{box, floor},
		PostEffects:     effects,
	}
}

func ssrEffect(params map[string]float64) engine.RenderPostEffect {
	return engine.RenderPostEffect{Kind: "ssr", Params: params}
}

// redOnFloor adds up how much more red than green the floor before the box shows.
func redOnFloor(picture *image.RGBA) int {
	size, sum := picture.Bounds().Dx(), 0
	for y := size * 3 / 4; y < size*7/8; y++ {
		for x := size * 7 / 16; x < size*9/16; x++ {
			c := picture.RGBAAt(x, y)
			sum += int(c.R) - int(c.G)
		}
	}
	return sum
}

func TestReflectionsShowTheBoxOnAPolishedFloor(t *testing.T) {
	const size = 64
	red := func(b engine.RenderBundle) int { return redOnFloor(newTemporalRig(t, size, Config{}).frame(b)) }
	strong := map[string]float64{"intensity": 1, "maxDistance": 12}
	plain := red(reflectionScene(0.1))
	polished := red(reflectionScene(0.1, ssrEffect(strong)))
	if polished < plain+2000 {
		t.Errorf("a polished floor shows %d of red with the effect and %d without", polished, plain)
	}
	for roughness, limit := range map[float64]float64{0.9: 0.65, 0.5: 0.3} {
		effect := ssrEffect(map[string]float64{"intensity": 1, "maxDistance": 12, "roughnessLimit": limit})
		without, with := red(reflectionScene(roughness)), red(reflectionScene(roughness, effect))
		if with != without {
			t.Errorf("a floor of roughness %g shows %d of red with a limit of %g, want %d as without the effect", roughness, with, limit, without)
		}
	}
	if weak := red(reflectionScene(0.1, ssrEffect(map[string]float64{"intensity": 0.3, "maxDistance": 12}))); weak <= plain || weak >= polished {
		t.Errorf("a third of the intensity shows %d of red, want between %d and %d", weak, plain, polished)
	}
}

// TestReflectionsRunAtTheirPlace checks that an effect that is listed before TAA
// also runs before it, so that the history smooths its noise.
func TestReflectionsRunAtTheirPlace(t *testing.T) {
	ssr, taa := ssrEffect(nil), engine.RenderPostEffect{Kind: "taa"}
	for name, test := range map[string]struct {
		effects []engine.RenderPostEffect
		before  int
	}{
		"before": {[]engine.RenderPostEffect{ssr, taa}, 1},
		"after":  {[]engine.RenderPostEffect{taa, ssr}, 0},
		"alone":  {[]engine.RenderPostEffect{ssr}, 1},
	} {
		if got := effectsBeforeTemporal(test.effects, resolveNativePostFXEffects(&engine.RenderBundle{PostEffects: test.effects})); got != test.before {
			t.Errorf("%s: %d effects run before TAA, want %d", name, got, test.before)
		}
	}
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	for _, effects := range [][]engine.RenderPostEffect{{ssr, taa}, {taa, ssr}} {
		if err := r.Frame(reflectionScene(0.1, effects...), 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		at := map[string]int{}
		for i, pass := range d.encoders[len(d.encoders)-1].passes {
			at[pass.desc.Label] = i + 1
		}
		resolve, temporal := at["bundle.postfx.reflections"], at["bundle.postfx.temporal"]
		if resolve == 0 || temporal == 0 || (resolve < temporal) != (effects[0].Kind == "ssr") {
			t.Errorf("%s first: reflections are pass %d and TAA is pass %d", effects[0].Kind, resolve, temporal)
		}
	}
}

// TestReflectionResourcesFollowTheEffect switches the effect on and off, at rest
// and at another size.
func TestReflectionResourcesFollowTheEffect(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	on, off := reflectionScene(0.1, ssrEffect(nil)), reflectionScene(0.1)
	frame := func(b engine.RenderBundle, size int) {
		t.Helper()
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame(off, 32)
	if r.reflectionUniform != nil || r.normals.targets[0] != nil {
		t.Error("a frame without the effect builds its resources")
	}
	frame(on, 32)
	frame(on, 32)
	textures, groups := len(d.textures), len(d.bindGroups)
	frame(on, 32)
	if len(d.textures) != textures || len(d.bindGroups) != groups {
		t.Errorf("a frame at rest makes %d textures and %d bind groups", len(d.textures)-textures, len(d.bindGroups)-groups)
	}
	frame(on, 48)
	if r.reflectionSize != [2]int{48, 48} || r.normals.size != [2]int{48, 48} {
		t.Errorf("after a resize the targets are %v and %v", r.reflectionSize, r.normals.size)
	}
	frame(off, 48)
	if r.reflectionUniform != nil || r.reflectionHits != nil || r.normals.targets[0] != nil || !reflect.ValueOf(r.reflectionGroups).IsZero() {
		t.Error("the effect leaves resources behind")
	}
	frame(on, 48)
	if r.reflectionHits == nil {
		t.Error("the effect does not come back")
	}
}

// TestNormalsPassReadsTheTexturesOfThisFrame replaces the environment map
// between two frames. A pass that still binds the old one loses its whole frame
// on a real device.
func TestNormalsPassReadsTheTexturesOfThisFrame(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	scene := reflectionScene(0.1, ssrEffect(nil))
	scene.Environment.EnvMap = "studio"
	for i := range 3 {
		if err := r.RegisterRGBATexture("studio", make([]byte, 2*1*4), 2, 1); err != nil {
			t.Fatal(err)
		}
		if err := r.Frame(scene, 32, 32, float64(i)); err != nil {
			t.Fatal(err)
		}
		if r.normals.mirrors != r.litBindGrp {
			t.Errorf("frame %d draws the normals with the scene bind group of the frame before", i)
		}
	}
}
