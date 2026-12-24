//go:build !js || !wasm

package bundle

import (
	"image"
	"math"
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
)

func blurEffect(params map[string]float64) engine.RenderPostEffect {
	return engine.RenderPostEffect{Kind: "motionBlur", Params: params}
}

// shutter averages pictures of the scene at the places that the blur covers, from
// one step times the strength behind to as much ahead.
func shutter(t *testing.T, at func(offset float64) engine.RenderBundle, size int, strength float64) *image.RGBA {
	const samples = 16
	rig := newTemporalRig(t, size, Config{})
	sum := make([]int, size*size*4)
	for i := range samples {
		picture := rig.frame(at(strength * ((float64(i)+0.5)/samples*2 - 1)))
		for k, v := range picture.Pix {
			sum[k] += int(v)
		}
	}
	out := image.NewRGBA(image.Rect(0, 0, size, size))
	for k := range out.Pix {
		out.Pix[k] = uint8(sum[k] / samples)
	}
	return out
}

// TestMotionBlurIsCloseToAnOpenShutter compares the effect with an average of many
// sharp pictures along the way, for a camera, a mesh, and both next to TAA.
func TestMotionBlurIsCloseToAnOpenShutter(t *testing.T) {
	const size, strength, step = 96, 0.5, 0.35
	for name, tc := range map[string]struct {
		move    func(b *engine.RenderBundle, offset float64)
		effects []engine.RenderPostEffect
	}{
		"camera": {func(b *engine.RenderBundle, offset float64) { b.Camera.X += offset * step }, nil},
		"orthographic camera": {func(b *engine.RenderBundle, offset float64) {
			b.Camera.Mode = "orthographic"
			b.Camera.Left, b.Camera.Right, b.Camera.Top, b.Camera.Bottom = -2.5, 2.5, 2.5, -2.5
			b.Camera.X += offset * step
		}, nil},
		"mesh": {func(b *engine.RenderBundle, offset float64) {
			b.InstancedMeshes[0].Transforms = trs(0.31+offset*step, 0.17, 0, 0.35, 0.2)
		}, nil},
		"mesh with TAA": {func(b *engine.RenderBundle, offset float64) {
			b.InstancedMeshes[0].Transforms = trs(0.31+offset*step, 0.17, 0, 0.35, 0.2)
		}, []engine.RenderPostEffect{{Kind: "taa"}}},
	} {
		at := func(offset float64) engine.RenderBundle {
			b := temporalScene(false)
			tc.move(&b, offset)
			return b
		}
		want := shutter(t, at, size, strength)
		draw := func(effects ...engine.RenderPostEffect) (picture *image.RGBA) {
			rig := newTemporalRig(t, size, Config{})
			for i := range 3 {
				b := at(float64(i - 2))
				b.PostEffects = effects
				picture = rig.frame(b)
			}
			return picture
		}
		sharp := apart(draw(tc.effects...), want)
		blurred := apart(draw(append([]engine.RenderPostEffect{blurEffect(map[string]float64{"strength": strength, "maxBlur": 128, "samples": 16, "tileSize": 24})}, tc.effects...)...), want)
		t.Logf("%s: sharp %.2f, blurred %.2f", name, sharp, blurred)
		if blurred > 0.8*sharp {
			t.Errorf("%s: the blurred picture is %.2f from an open shutter, the sharp one %.2f; want at most 0.8 of it", name, blurred, sharp)
		}
	}
}

// TestMotionBlurLeavesStillThingsSharp lists the frames that must not blur.
func TestMotionBlurLeavesStillThingsSharp(t *testing.T) {
	const size = 64
	for name, tc := range map[string]struct {
		move   func(from, to *engine.RenderBundle)
		params map[string]float64
		pause  float64
		blurs  bool
	}{
		"a slow pan":     {move: func(from, _ *engine.RenderBundle) { from.Camera.X = 0.5 }, blurs: true},
		"nothing moves":  {move: func(_, _ *engine.RenderBundle) {}},
		"a cut":          {move: func(from, _ *engine.RenderBundle) { from.Camera.X = 11 }},
		"a pause":        {move: func(from, _ *engine.RenderBundle) { from.Camera.X = 0.5 }, pause: 0.3},
		"barely a move":  {move: func(from, _ *engine.RenderBundle) { from.Camera.X = 0.5 }, params: map[string]float64{"strength": 0.01}},
		"a moved camera": {move: func(from, to *engine.RenderBundle) { from.Camera.X, to.Camera.X = 0.7, 1 }, blurs: true},
	} {
		from, to := temporalScene(false), temporalScene(false)
		tc.move(&from, &to)
		sharp := newTemporalRig(t, size, Config{}).frame(to)
		from.PostEffects = []engine.RenderPostEffect{blurEffect(tc.params)}
		to.PostEffects = from.PostEffects
		rig := newTemporalRig(t, size, Config{})
		first := rig.frame(from)
		from.PostEffects = nil
		if !slices.Equal(first.Pix, newTemporalRig(t, size, Config{}).frame(from).Pix) {
			t.Errorf("%s: the first frame is not sharp", name)
		}
		rig.time += tc.pause
		if got := !slices.Equal(rig.frame(to).Pix, sharp.Pix); got != tc.blurs {
			t.Errorf("%s: blurs %t, want %t", name, got, tc.blurs)
		}
	}
}

// TestMotionBlurKeepsWhatTheCameraFollows pans with a box before a wall. The wall
// smears, and the box keeps its edge.
func TestMotionBlurKeepsWhatTheCameraFollows(t *testing.T) {
	const size = 96
	at := func(x float64, effects ...engine.RenderPostEffect) engine.RenderBundle {
		b := temporalScene(false)
		b.Camera.X = x
		b.Materials = append(b.Materials, engine.RenderMaterial{Kind: "flat", Color: "#3060ff"})
		b.InstancedMeshes[0].Transforms = trs(x, 0, 0, 0, 0)
		for i := range 9 {
			bar := lookBox("bar", 1, 0.6, 0)
			bar.Transforms = trs(float64(i)*1.4-5.6, 0, -4, 0, 0)
			b.InstancedMeshes = append(b.InstancedMeshes, bar)
		}
		b.PostEffects = effects
		return b
	}
	sharp := newTemporalRig(t, size, Config{}).frame(at(0.4))
	rig := newTemporalRig(t, size, Config{})
	rig.frame(at(0, blurEffect(nil)))
	got := rig.frame(at(0.4, blurEffect(nil)))
	box, wall := 0.0, 0.0
	for x := range size {
		difference := math.Abs(float64(got.RGBAAt(x, size/2).B) - float64(sharp.RGBAAt(x, size/2).B))
		if red := sharp.RGBAAt(x, size/2).R; red > 200 {
			box = max(box, difference)
		} else {
			wall = max(wall, difference)
		}
	}
	if box > 8 || wall < 40 {
		t.Errorf("the box changes by up to %.0f and the wall by up to %.0f; want at most 8 and at least 40", box, wall)
	}
}

func TestMotionBlurSettings(t *testing.T) {
	for name, tc := range map[string]struct {
		params map[string]float64
		height int
		want   [4]float32 // strength, longest blur, tile, samples
	}{
		"unset":      {nil, 1080, [4]float32{0.5, 24, 24, 10}},
		"a low tier": {map[string]float64{"samples": 6, "tileSize": 32}, 1080, [4]float32{0.5, 32, 32, 6}},
		"smaller":    {map[string]float64{"strength": 1, "maxBlur": 16}, 540, [4]float32{1, 8, 24, 10}},
		"very small": {map[string]float64{"maxBlur": 16}, 60, [4]float32{0.5, 4, 24, 10}},
		"negative":   {map[string]float64{"strength": -1, "maxBlur": -1, "samples": -1, "tileSize": -1}, 1080, [4]float32{0.5, 24, 24, 10}},
		"too large":  {map[string]float64{"strength": 9, "maxBlur": 1e9, "samples": 1e9, "tileSize": 1e9}, 1080, [4]float32{1, 64, 64, 64}},
		"tiny":       {map[string]float64{"samples": 0.1, "tileSize": 0.1}, 1080, [4]float32{0.5, 4, 4, 1}},
	} {
		if got := motionBlurSettings(blurEffect(tc.params), tc.height); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}

// TestMotionBlurHoldsNothingAfterwards switches the effect and TAA on and off.
func TestMotionBlurHoldsNothingAfterwards(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	x, seconds := 0.0, 0.0
	frame := func(kinds ...string) {
		t.Helper()
		x, seconds = x+0.1, seconds+0.016
		b := temporalScene(false)
		b.InstancedMeshes[0].Transforms = trs(x, 0, 0, 0, 0)
		for _, kind := range kinds {
			b.PostEffects = append(b.PostEffects, engine.RenderPostEffect{Kind: kind})
		}
		if err := r.Frame(b, 64, 64, seconds); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		frame("motionBlur")
	}
	if len(r.motionMovers) != 1 || r.temporalPipeline != nil || r.temporalHistory[0] != nil {
		t.Errorf("motion blur alone finds %d movers, and TAA holds resources: %t", len(r.motionMovers), r.temporalPipeline != nil)
	}
	groups := len(d.bindGroups)
	frame("motionBlur")
	if len(d.bindGroups) != groups {
		t.Errorf("a later frame builds %d bind groups", len(d.bindGroups)-groups)
	}
	uniform := r.blurUniform.(*fakeBuffer)
	frame("motionBlur", "taa")
	if r.temporalReady {
		t.Error("the first frame of TAA uses a history that was never drawn")
	}
	frame("motionBlur", "taa")
	if !r.temporalReady || !r.blurReady {
		t.Error("the second frame of both does not know the last one")
	}
	frame("motionBlur")
	if r.temporalPipeline != nil {
		t.Error("TAA is gone and still holds resources")
	}
	frame("motionBlur")
	if !r.temporalReady || !r.blurReady {
		t.Error("motion blur does not go on after TAA")
	}
	frame()
	if !uniform.destroyed || r.motionBlurLayer != (motionBlurLayer{}) || r.motionRecords != nil || r.temporalFollows {
		t.Error("the effect is gone and still holds resources")
	}
}
