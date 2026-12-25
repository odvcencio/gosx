//go:build !js || !wasm

package bundle

import (
	"image"
	"math"
	"reflect"
	"testing"

	"m31labs.dev/gosx/engine"
)

// cornerScene is a gray box on a gray floor, lit by nothing but ambient light.
func cornerScene(effects ...engine.RenderPostEffect) engine.RenderBundle {
	b := reflectionScene(1, effects...)
	b.InstancedMeshes[0].Transforms[13] = 0.5
	b.Materials = []engine.RenderMaterial{{Kind: "standard", Color: "#606060", Roughness: 1}, {Kind: "standard", Color: "#606060", Roughness: 1}}
	b.Environment = engine.RenderEnvironment{ToneMapping: "none", AmbientColor: "#ffffff", AmbientIntensity: 0.4}
	b.Lights = []engine.RenderLight{{Kind: "ambient", Color: "#ffffff", Intensity: 0.0001}} // no default lamp
	return b
}

func gtaoEffect(params map[string]float64) engine.RenderPostEffect {
	return engine.RenderPostEffect{Kind: "gtao", Params: params}
}

// floorAt is the light on the floor in front of the box, right at it and far away.
func floorAt(picture *image.RGBA) (near, far int) {
	size := picture.Bounds().Dx()
	low := size
	for y := size - 1; y >= 0; y-- { // the box starts where the floor in front of it is darkest
		if c := int(picture.RGBAAt(size/2, y).G); y > size*9/16 && y < size*3/4 {
			low = min(low, c)
			if near == 0 || c < near {
				near = c
			}
		}
	}
	return near, int(picture.RGBAAt(size/2, size-2).G)
}

func TestOcclusionDarkensTheCornerAtABox(t *testing.T) {
	const size = 64
	look := func(frames int, b engine.RenderBundle) *image.RGBA {
		rig := newTemporalRig(t, size, Config{})
		picture := rig.frame(b)
		for range frames - 1 {
			picture = rig.frame(b)
		}
		return picture
	}
	strong := map[string]float64{"radius": 3, "intensity": 2}
	near, far := floorAt(look(1, cornerScene()))
	nearDim, farDim := floorAt(look(1, cornerScene(gtaoEffect(strong))))
	t.Logf("floor at the box %d to %d, open floor %d to %d", near, nearDim, far, farDim)
	if nearDim > near-20 {
		t.Errorf("the floor at the box goes from %d to %d, want it clearly darker", near, nearDim)
	}
	if farDim < far-3 {
		t.Errorf("the open floor goes from %d to %d, want no change", far, farDim)
	}
	if held, _ := floorAt(look(6, cornerScene(gtaoEffect(strong)))); held > near-20 {
		t.Errorf("after six frames the floor at the box is %d, and %d without the effect", held, near)
	}
	// Without a strength, or a share of the ambient light, only rounding is left.
	for _, off := range []string{"intensity", "indirectStrength"} {
		params := map[string]float64{"radius": 3, "intensity": 2, off: 0}
		if got, _ := floorAt(look(1, cornerScene(gtaoEffect(params)))); got < near-2 {
			t.Errorf("with %s 0 the floor at the box goes from %d to %d", off, near, got)
		}
	}
}

// TestOcclusionSparesDirectLight compares a floor under ambient light with one that
// a lamp lights far above it.
func TestOcclusionSparesDirectLight(t *testing.T) {
	loss := func(ambient float64, lights ...engine.RenderLight) float64 {
		b := cornerScene()
		b.Environment.AmbientIntensity, b.Lights = ambient, append(b.Lights, lights...)
		before, _ := floorAt(newTemporalRig(t, 64, Config{}).frame(b))
		b.PostEffects = []engine.RenderPostEffect{gtaoEffect(map[string]float64{"radius": 3, "intensity": 2})}
		b.Environment.EnvIntensity = 0.0001 // no more ambient light than the scene has
		after, _ := floorAt(newTemporalRig(t, 64, Config{}).frame(b))
		return 1 - float64(after)/float64(before)
	}
	lamp := engine.RenderLight{Kind: "directional", Color: "#ffffff", Intensity: 2, DirectionY: -1, DirectionZ: -0.3}
	lit, ambient := loss(0.05, lamp), loss(0.4)
	if ambient < 0.1 || lit > ambient/2 {
		t.Errorf("the corner loses %.3f of its light under a lamp and %.3f in ambient light", lit, ambient)
	}
}

// TestOcclusionInAnOrthographicPicture looks down on the scene along parallel lines.
// Its history has to find the same place again, or the noise would stay.
func TestOcclusionInAnOrthographicPicture(t *testing.T) {
	view := func(effects ...engine.RenderPostEffect) engine.RenderBundle {
		b := cornerScene(effects...)
		b.Camera = engine.RenderCamera{Mode: "orthographic", Left: -2, Right: 2, Bottom: -2, Top: 2, Y: 4, Z: 4, RotationX: math.Pi / 4, Near: 0.1, Far: 50}
		return b
	}
	strong := gtaoEffect(map[string]float64{"radius": 3, "intensity": 2, "bilateralBlur": 0})
	plain := newTemporalRig(t, 64, Config{}).frame(view())
	rig := newTemporalRig(t, 64, Config{})
	first, second := rig.frame(view(strong)), rig.frame(view(strong))
	for range 20 {
		first, second = second, rig.frame(view(strong))
	}
	fresh := newTemporalRig(t, 64, Config{}).frame(view(strong))
	t.Logf("noise against one frame %.2f, between two late frames %.2f", apart(fresh, second), apart(first, second))
	if steady := apart(first, second); steady > 0.6*apart(fresh, second) {
		t.Errorf("two frames in a row differ by %.2f and a single one by %.2f: the history does not hold", steady, apart(fresh, second))
	}
	darker := 0
	for i := 1; i < len(plain.Pix); i += 4 {
		if plain.Pix[i] > second.Pix[i]+15 {
			darker++
		}
	}
	corner, before := second.RGBAAt(4, 60), plain.RGBAAt(4, 60)
	if darker < 20 || darker > 1200 || corner.G+3 < before.G {
		t.Errorf("%d pixels darken, and the open floor goes from %d to %d", darker, before.G, corner.G)
	}
}

func TestOcclusionResourcesFollowTheEffect(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(size int, effects ...engine.RenderPostEffect) {
		t.Helper()
		if err := r.Frame(cornerScene(effects...), size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	gtao, ssr := gtaoEffect(nil), ssrEffect(nil)
	frame(32)
	if r.occlusionUniform != nil || r.normals.targets[0] != nil {
		t.Error("a frame without the effect builds its resources")
	}
	for range 3 {
		frame(32, gtao)
	}
	textures, groups := len(d.textures), len(d.bindGroups)
	frame(32, gtao)
	frame(32, gtao)
	if len(d.textures) != textures || len(d.bindGroups) != groups {
		t.Errorf("frames at rest make %d textures and %d bind groups", len(d.textures)-textures, len(d.bindGroups)-groups)
	}
	// Reflections read the same normals, whichever effect goes first.
	frame(32, ssr, gtao)
	if len(d.textures) <= textures || r.normals.targets[0] == nil || r.occlusionNormals != r.reflectionNormals {
		t.Error("the two effects do not share the normals")
	}
	frame(32, ssr)
	if r.occlusionUniform != nil || r.normals.targets[0] == nil {
		t.Error("without GTAO its resources stay, or reflections lose the normals")
	}
	frame(32, gtao)
	frame(48, gtao)
	if r.occlusionSize != [2]int{48, 48} || r.occlusionFrames != 1 {
		t.Errorf("after a resize the targets are %v with %d frames of history", r.occlusionSize, r.occlusionFrames)
	}
	frame(48)
	if !reflect.ValueOf(r.occlusionLayer).IsZero() {
		t.Error("the effect leaves resources behind")
	}
}

// TestSSAOIsTheSameEffect compares the two names, whose settings and defaults are
// the same. A scene that lists both runs the first and hears about the second.
func TestSSAOIsTheSameEffect(t *testing.T) {
	for _, params := range []map[string]float64{nil, {"radius": 3, "intensity": 2, "slices": 5, "steps": 3, "falloff": 2, "bilateralBlur": 0.4, "indirectStrength": 0.7}} {
		ground, plain := gtaoEffect(params), gtaoEffect(params)
		plain.Kind = "ssao"
		a, b := newTemporalRig(t, 64, Config{}).frame(cornerScene(ground)), newTemporalRig(t, 64, Config{}).frame(cornerScene(plain))
		if !reflect.DeepEqual(a.Pix, b.Pix) {
			t.Errorf("GTAO and SSAO differ with %v", params)
		}
		if notes := PostEffectDiagnostics(cornerScene(ground, plain)); len(notes) != 1 {
			t.Errorf("a scene with both effects gets %+v, want one note", notes)
		}
	}
}
