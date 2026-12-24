//go:build !js || !wasm

package bundle

import (
	"errors"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

// motionScene has a camera that shows five units over the width of the frame.
func motionScene(meshes ...engine.RenderInstancedMesh) engine.RenderBundle {
	b := temporalScene(true)
	b.Camera.Mode = "orthographic"
	b.Camera.Left, b.Camera.Right, b.Camera.Top, b.Camera.Bottom = -2.5, 2.5, 2.5, -2.5
	b.InstancedMeshes = meshes
	return b
}

func placed(mesh engine.RenderInstancedMesh, at ...[3]float64) engine.RenderInstancedMesh {
	mesh.InstanceCount, mesh.Transforms = len(at), nil
	for _, p := range at {
		mesh.Transforms = append(mesh.Transforms, trs(p[0], p[1], p[2], 0, 0)...)
	}
	return mesh
}

func quadAt(x float64) *engine.RenderMeshVertices {
	return &engine.RenderMeshVertices{Positions: []float64{x - 0.5, -0.5, 0, x + 0.5, -0.5, 0, x + 0.5, 0.5, 0, x - 0.5, -0.5, 0, x + 0.5, 0.5, 0, x - 0.5, 0.5, 0}}
}

// vector reads the motion target, without the shift of the frame.
func (g *temporalRig) vector(x, y int) [4]float64 {
	g.t.Helper()
	target, ok := g.renderer.motionTargets[0].(*headless.Texture)
	if !ok {
		return [4]float64{}
	}
	value, ok := target.SampleTexelFloat32(0, 0, x, y)
	if !ok {
		g.t.Fatal("cannot read the motion target")
	}
	jitter := g.renderer.temporalJitter
	return [4]float64{float64(value[0] + jitter[0]), float64(value[1] + jitter[1]), float64(value[2]), float64(value[3])}
}

func TestMotionVectorsPointBack(t *testing.T) {
	cube := engine.RenderInstancedMesh{ID: "cube", Kind: "cube", Size: 1}
	quad := func(x float64) engine.RenderInstancedMesh {
		mesh := placed(engine.RenderInstancedMesh{ID: "quad"}, [3]float64{})
		mesh.Vertices = quadAt(x)
		return mesh
	}
	skinned := placed(engine.RenderInstancedMesh{ID: "arm", Kind: "cube", Size: 1, SkinID: "rig"}, [3]float64{})
	bone := func(x float32) []float32 { return []float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1} }
	seeThrough := 0.5
	glass := engine.RenderInstancedMesh{ID: "glass", Kind: "cube", Size: 1, MaterialIndex: 1}
	for name, tc := range map[string]struct {
		from, to      engine.RenderInstancedMesh
		bones         [2][]float32
		track         bool
		still         bool       // no vector at all
		way           [2]float64 // of the pixel in the middle, in parts of the frame
		now, distance float64
	}{
		"a mesh to the right":        {from: placed(cube, [3]float64{}), to: placed(cube, [3]float64{0.25, 0, 0}), way: [2]float64{-0.05, 0}, now: 4.5, distance: 4.5},
		"a mesh up and nearer":       {from: placed(cube, [3]float64{}), to: placed(cube, [3]float64{0, 0.25, 0.5}), way: [2]float64{0, 0.05}, now: 4, distance: 4.5},
		"a posed mesh":               {from: quad(0), to: quad(-0.25), way: [2]float64{0.05, 0}, now: 5, distance: 5},
		"a skeleton":                 {from: skinned, to: skinned, bones: [2][]float32{bone(0), bone(0.25)}, way: [2]float64{-0.05, 0}, now: 4.5, distance: 4.5},
		"instances with tracking":    {from: placed(cube, [3]float64{2, 2, 0}, [3]float64{}), to: placed(cube, [3]float64{2, 2, 0}, [3]float64{0.25, 0, 0}), track: true, way: [2]float64{-0.05, 0}, now: 4.5, distance: 4.5},
		"a new instance":             {from: placed(cube, [3]float64{2, 2, 0}), to: placed(cube, [3]float64{2.1, 2, 0}, [3]float64{}), track: true, now: 4.5, distance: 4.5},
		"a see-through mesh":         {from: placed(glass, [3]float64{}), to: placed(glass, [3]float64{0.25, 0, 0}), distance: -1},
		"instances without tracking": {from: placed(cube, [3]float64{2, 2, 0}, [3]float64{}), to: placed(cube, [3]float64{2, 2, 0}, [3]float64{0.25, 0, 0}), still: true},
		"a mesh at rest":             {from: placed(cube, [3]float64{}), to: placed(cube, [3]float64{}), still: true},
		"another mesh":               {from: placed(cube, [3]float64{}), to: placed(engine.RenderInstancedMesh{ID: "other", Kind: "cube", Size: 1}, [3]float64{0.25, 0, 0}), still: true},
	} {
		t.Run(name, func(t *testing.T) {
			rig := newTemporalRig(t, 40, Config{})
			palette, err := rig.renderer.CreateBonePalette(1)
			if err != nil {
				t.Fatal(err)
			}
			if err := rig.renderer.RegisterBonePalette("rig", palette); err != nil {
				t.Fatal(err)
			}
			for i, mesh := range []engine.RenderInstancedMesh{tc.from, tc.to} {
				if tc.bones[i] != nil {
					if err := rig.renderer.UploadBonePalette(palette, tc.bones[i]); err != nil {
						t.Fatal(err)
					}
				}
				b := motionScene(mesh)
				b.Materials = append(b.Materials, engine.RenderMaterial{Kind: "flat", Color: "#4080ff", Opacity: seeThrough, BlendMode: "alpha", RenderPass: "alpha"})
				if tc.track {
					b.PostEffects[0].Params = map[string]float64{"trackInstances": 1}
				}
				rig.frame(b)
			}
			if tc.still {
				if rig.renderer.motionTargets[0] != nil {
					t.Error("a scene without movers builds the motion pass")
				}
				return
			}
			got := rig.vector(20, 20)
			if tc.distance < 0 {
				if got[3] != -1 {
					t.Errorf("reads %v, want the mark of a see-through mesh", got)
				}
				return
			}
			if want := [4]float64{tc.way[0], tc.way[1], tc.now, tc.distance}; !closeVectors(got, want) {
				t.Errorf("reads %v, want %v", got, want)
			}
			if corner := rig.vector(0, 39); corner[2] != 0 || corner[3] != 0 {
				t.Errorf("the background has the vector %v", corner)
			}
		})
	}
}

func closeVectors(a, b [4]float64) bool {
	for i := range a {
		if math.Abs(a[i]-b[i]) > 0.0005*max(1, math.Abs(b[i])) {
			return false
		}
	}
	return true
}

// TestMotionVectorsKeepTheHistoryOfAMover moves two boxes and compares the last
// frame with a picture of 64 samples per pixel, with and without tracking.
func TestMotionVectorsKeepTheHistoryOfAMover(t *testing.T) {
	run := func(track bool) (moving, want float64) {
		b := temporalScene(true)
		if track {
			b.PostEffects[0].Params = map[string]float64{"trackInstances": 1}
		}
		rig := newTemporalRig(t, 64, Config{})
		var picture = rig.frame(b)
		for i := range 20 {
			x := -1.2 + 0.11*float64(i)
			b.InstancedMeshes[0].InstanceCount = 2
			b.InstancedMeshes[0].Transforms = append(trs(x, 0.9, 0, 0.35, 0.2), trs(-x, -0.9, 0, 0.2, 0.3)...)
			picture = rig.frame(b)
		}
		still := b
		still.PostEffects = nil
		truth := supersampled(t, still, 64)
		return apart(picture, truth), apart(newTemporalRig(t, 64, Config{}).frame(still), truth)
	}
	tracked, fxaa := run(true)
	untracked, _ := run(false)
	t.Logf("from 64 samples: tracked %.2f, untracked %.2f, FXAA %.2f", tracked, untracked, fxaa)
	if tracked > 0.8*untracked || tracked > 0.8*fxaa {
		t.Errorf("movers are %.2f from 64 samples with vectors, %.2f without, and %.2f with FXAA", tracked, untracked, fxaa)
	}
}

// TestMotionVectorsSmoothAFastMover moves one box over a plain background, at up
// to eight pixels per frame.
func TestMotionVectorsSmoothAFastMover(t *testing.T) {
	for _, pixels := range []float64{1, 3.3, 8} {
		b := temporalScene(true)
		rig := newTemporalRig(t, 96, Config{})
		const unit = 5.46 / 96 // of the scene in a pixel
		var picture = rig.frame(b)
		for i := range 9 {
			b.InstancedMeshes[0].Transforms = trs((float64(i)-7.7)*pixels*unit, 0.17, 0, 0.35, 0.2)
			picture = rig.frame(b)
		}
		still := b
		still.PostEffects = nil
		truth := supersampled(t, still, 96)
		got, fxaa := apart(picture, truth), apart(newTemporalRig(t, 96, Config{}).frame(still), truth)
		t.Logf("%g pixels per frame: %.2f from 64 samples, FXAA %.2f", pixels, got, fxaa)
		if got > fxaa {
			t.Errorf("%g pixels per frame: the box is %.2f from 64 samples, FXAA %.2f", pixels, got, fxaa)
		}
	}
}

// lostSurface is a device whose window has nothing to draw on for a while.
type lostSurface struct {
	*headless.Device
	lost bool
}

func (d *lostSurface) AcquireSurfaceView(surface gpu.Surface) (gpu.TextureView, error) {
	if d.lost {
		return nil, errors.New("no surface")
	}
	return d.Device.AcquireSurfaceView(surface)
}

// TestFailedFrameLeavesNoGhost moves a box while the window has no surface. The
// next picture must not mix in the box from where the last picture had it.
func TestFailedFrameLeavesNoGhost(t *testing.T) {
	b := temporalScene(true)
	at := func(x float64) engine.RenderBundle {
		b.InstancedMeshes[0].Transforms = trs(x, 0.17, 0, 0.35, 0.2)
		return b
	}
	rig := newTemporalRig(t, 96, Config{})
	device := &lostSurface{Device: rig.device}
	rig.renderer.device = device
	for i := range 4 {
		rig.frame(at(-0.4 + 0.01*float64(i)))
	}
	device.lost = true
	if err := rig.renderer.Frame(at(0.3), 96, 96, rig.time); err == nil {
		t.Fatal("a frame without a surface succeeded")
	}
	device.lost = false
	got := rig.frame(at(0.31))
	want := newTemporalRig(t, 96, Config{}).frame(at(0.31))
	if d := apart(got, want); d > 0.01 {
		t.Errorf("the frame after a failed one is %.2f from a first frame", d)
	}
	rig.frame(at(0.32))
	if !rig.renderer.temporalReady || len(rig.renderer.motionMovers) != 1 {
		t.Error("the history did not come back")
	}
}

// TestMotionGroupsFollowTheirPipeline switches the effect off and on again. The
// pass is then built anew, and a group made for the old pipeline doesn't fit it.
func TestMotionGroupsFollowTheirPipeline(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	palette, err := r.CreateBonePalette(1)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.RegisterBonePalette("rig", palette); err != nil {
		t.Fatal(err)
	}
	b := motionScene(placed(engine.RenderInstancedMesh{ID: "arm", Kind: "cube", Size: 1, SkinID: "rig"}, [3]float64{}))
	taa := b.PostEffects
	for i, effects := range [][]engine.RenderPostEffect{taa, taa, nil, taa, taa} {
		if err := r.UploadBonePalette(palette, []float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, float32(i) * 0.1, 0, 0, 1}); err != nil {
			t.Fatal(err)
		}
		b.PostEffects = effects
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
	}
	passes, groups := 0, 0
	for _, pipeline := range d.pipelines {
		if pipeline.desc.Label == "bundle.motion.skinned" {
			passes++
		}
	}
	for _, group := range d.bindGroups {
		if group.desc.Label == "bundle.motion.bones.bg" {
			groups++
		}
	}
	if passes != 2 || groups != passes {
		t.Errorf("%d motion pipelines and %d groups of bones, want 2 and 2", passes, groups)
	}
}

func benchFrameNullTemporal(b *testing.B, moving bool) {
	r, err := New(Config{Device: newNullDevice(), Surface: fakeSurface{}})
	if err != nil {
		b.Fatal(err)
	}
	defer r.Destroy()
	bundle := benchFrameBundle(20, 500)
	bundle.PostEffects = []engine.RenderPostEffect{{Kind: "taa", Params: map[string]float64{"trackInstances": 1}}}
	frame := func(i int) {
		if moving {
			for m := range bundle.InstancedMeshes {
				bundle.InstancedMeshes[m].Transforms[12] = float64(i % 7)
			}
		}
		if err := r.Frame(bundle, 64, 64, float64(i)*0.016); err != nil {
			b.Fatal(err)
		}
	}
	for i := range 4 {
		frame(i)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := range b.N {
		frame(i + 4)
	}
}

func BenchmarkFrameNullTemporal20Mesh500Instance(b *testing.B) { benchFrameNullTemporal(b, false) }

func BenchmarkFrameNullTemporalMoving20Mesh500Instance(b *testing.B) { benchFrameNullTemporal(b, true) }
