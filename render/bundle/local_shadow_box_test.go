package bundle

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
)

// TestKeptCasterBoxesMatchFreshOnes draws a changing scene with one renderer,
// which keeps the boxes of still meshes, and each frame with a new one too.
func TestKeptCasterBoxesMatchFreshOnes(t *testing.T) {
	at := func(x float64) []float64 {
		return []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, x, 0, 1}
	}
	lamp := []engine.RenderLight{{Kind: "point", Intensity: 1, CastShadow: true}}
	frame := func(x float64, count int, size float64, lights []engine.RenderLight) engine.RenderBundle {
		return engine.RenderBundle{Camera: engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50}, Lights: lights,
			InstancedMeshes: []engine.RenderInstancedMesh{{Kind: "cube", Size: size, InstanceCount: count, CastShadow: true, Transforms: at(x)}}}
	}
	newRenderer := func() *Renderer {
		r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(r.Destroy)
		return r
	}
	kept := newRenderer()
	for i, b := range []engine.RenderBundle{
		frame(2, 2, 1, lamp), frame(2, 2, 1, lamp), frame(2, 2, 1, lamp),
		frame(6, 2, 1, lamp), frame(6, 2, 1, lamp), frame(6, 1, 1, lamp), frame(6, 1, 3, lamp), frame(6, 1, 3, lamp),
		frame(9, 1, 3, nil), frame(9, 1, 3, lamp), frame(9, 1, 3, lamp), frame(6, 1, 3, lamp),
	} {
		fresh := newRenderer()
		for _, r := range []*Renderer{kept, fresh} {
			if err := r.Frame(b, 64, 64, 0); err != nil {
				t.Fatal(err)
			}
		}
		if len(b.Lights) == 0 {
			continue
		}
		if len(fresh.local.meshes) != 1 || kept.local.meshes[0] != fresh.local.meshes[0] || !slices.Equal(kept.local.matrix, fresh.local.matrix) {
			t.Errorf("frame %d: kept box %v, fresh box %v", i, kept.local.meshes, fresh.local.meshes)
		}
	}
	if !kept.meshStates[0].cull.haveBox {
		t.Error("no box is kept")
	}
}
