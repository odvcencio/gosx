//go:build !js || !wasm

package bundle

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

// contactScene is a box on a floor, under a light that comes from the right at 45
// degrees, so the box darkens the floor on its left.
func contactScene(effects ...engine.RenderPostEffect) engine.RenderBundle {
	b := cornerScene(effects...)
	b.Lights = []engine.RenderLight{{Kind: "directional", Color: "#ffffff", Intensity: 0.6, DirectionX: -1, DirectionY: -1}}
	return b
}

func contactEffect(params map[string]float64) engine.RenderPostEffect {
	return engine.RenderPostEffect{Kind: "contactShadows", Params: params}
}

// besideBox adds up the floor on the left and on the right of the box.
func besideBox(picture *image.RGBA) (left, right int) {
	size := picture.Bounds().Dx()
	for y := size * 5 / 8; y < size*11/16; y++ {
		for x := size / 4; x < size*3/8; x++ {
			left += int(picture.RGBAAt(x, y).G)
			right += int(picture.RGBAAt(size-1-x, y).G)
		}
	}
	return left, right
}

func TestContactShadowsFallAwayFromTheLight(t *testing.T) {
	const size = 64
	look := func(b engine.RenderBundle) (int, int) { return besideBox(newTemporalRig(t, size, Config{}).frame(b)) }
	strong := map[string]float64{"distance": 2, "thickness": 1, "intensity": 1}
	left, right := look(contactScene())
	for name, tc := range map[string]struct {
		change      func(*engine.RenderBundle)
		left, right bool // darker
	}{
		"the scene's light": {func(*engine.RenderBundle) {}, true, false},
		"asked direction":   {func(b *engine.RenderBundle) { b.PostEffects[0].Direction = &engine.RenderDirection{X: 3, Y: -3} }, false, true},
		"zero direction":    {func(b *engine.RenderBundle) { b.PostEffects[0].Direction = &engine.RenderDirection{} }, true, false},
		"no intensity": {func(b *engine.RenderBundle) {
			b.PostEffects[0] = contactEffect(map[string]float64{"distance": 2, "thickness": 1, "intensity": 0})
		}, false, false},
		"too thin": {func(b *engine.RenderBundle) {
			b.PostEffects[0] = contactEffect(map[string]float64{"distance": 2, "thickness": 0.001, "intensity": 1})
		}, false, false},
		"behind another effect": {func(b *engine.RenderBundle) {
			b.PostEffects = append([]engine.RenderPostEffect{{Kind: "colorGrade"}}, b.PostEffects...)
		}, true, false},
	} {
		b := contactScene(contactEffect(strong))
		tc.change(&b)
		gotLeft, gotRight := look(b)
		if (left-gotLeft > left/20) != tc.left || (right-gotRight > right/20) != tc.right {
			t.Errorf("%s: left %d to %d, right %d to %d; want darker left %v, right %v", name, left, gotLeft, right, gotRight, tc.left, tc.right)
		}
	}
}

func TestContactLight(t *testing.T) {
	lights := []engine.RenderLight{{Kind: "point"}, {Kind: "directional", DirectionY: -2}, {Kind: "directional", DirectionX: 1}}
	for name, tc := range map[string]struct {
		lights []engine.RenderLight
		asked  *engine.RenderDirection
		want   [3]float64
	}{
		"first directional":   {lights, nil, [3]float64{0, 1, 0}},
		"asked":               {lights, &engine.RenderDirection{Z: -5}, [3]float64{0, 0, 1}},
		"a light without one": {[]engine.RenderLight{{Kind: "directional"}}, nil, [3]float64{0, 1, 0}},
		"not a number":        {lights, &engine.RenderDirection{X: math.NaN()}, [3]float64{0, 1, 0}},
	} {
		got := contactLight(tc.lights, tc.asked)
		for i := range got {
			if math.Abs(got[i]-tc.want[i]) > 1e-12 {
				t.Errorf("%s: %v, want %v", name, got, tc.want)
				break
			}
		}
	}
}

// TestContactShadowsHoldNothingAfterwards counts what the effect leaves on the
// device, and what a frame at rest writes and builds.
func TestContactShadowsHoldNothingAfterwards(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(b engine.RenderBundle) {
		t.Helper()
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
	}
	on, off := contactScene(contactEffect(nil)), contactScene()
	frame(on)
	frame(on)
	groups := len(d.bindGroups)
	frame(on)
	if len(d.bindGroups) != groups {
		t.Errorf("a frame at rest builds %d bind groups", len(d.bindGroups)-groups)
	}
	uniform, group := r.contactUniform.(*fakeBuffer), r.contactGroups[0].(*fakeBindGroup)
	frame(off)
	if !uniform.destroyed || !group.destroyed || r.contactLayer != (contactLayer{}) {
		t.Error("the effect is gone and still holds resources")
	}
}

// TestContactShadowsReachTheWall looks at a floor in front of a brown wall, with the
// light behind it. The last row of the floor has the wall as its nearer neighbor from
// some heights. With the direction of the wall that row stays as light as without the
// effect.
func TestContactShadowsReachTheWall(t *testing.T) {
	const size = 160
	slab := func(id string, material int, sx, sy, sz, y float64) engine.RenderInstancedMesh {
		return engine.RenderInstancedMesh{ID: id, Kind: "cube", Size: 1, MaterialIndex: material, InstanceCount: 1,
			Transforms: []float64{sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, y, 0, 1}}
	}
	rig := newTemporalRig(t, size, Config{})
	for _, height := range []float64{0.8, 1, 1.2, 1.4, 1.6, 2} {
		look := func(effects ...engine.RenderPostEffect) *image.RGBA {
			return rig.frame(engine.RenderBundle{
				Camera:          engine.RenderCamera{Y: height, Z: 5, RotationX: 0.16 * height, FOV: 0.87, Near: 0.1, Far: 50},
				Environment:     engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.6},
				Lights:          []engine.RenderLight{{Kind: "directional", Color: "#ffffff", Intensity: 1, DirectionY: -1, DirectionZ: 0.4}},
				Materials:       []engine.RenderMaterial{{Color: "#808080", Roughness: 0.9}, {Color: "#c08040", Roughness: 0.9}},
				InstancedMeshes: []engine.RenderInstancedMesh{slab("floor", 0, 20, 0.2, 14, -0.1), slab("wall", 1, 20, 1.2, 0.2, 0.6)},
				PostEffects:     effects,
			})
		}
		without := look()
		with := look(contactEffect(map[string]float64{"distance": 1.5, "thickness": 0.8, "intensity": 0.9}))
		first := size - 1
		for first > 0 && without.RGBAAt(size/2, first).R < without.RGBAAt(size/2, first).B+20 {
			first--
		}
		first++ // the floor row below the wall
		lost := func(y int) int { return int(without.RGBAAt(size/2, y).G) - int(with.RGBAAt(size/2, y).G) }
		if below := lost(first + 1); below < 10 || lost(first) < below/2 {
			t.Errorf("camera at %g: row %d at the wall loses %d, the next one %d; want at least half of 10 or more", height, first, lost(first), below)
		}
	}
}
