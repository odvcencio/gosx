package bundle

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
)

func glassScene(transmission float64) engine.RenderBundle {
	return engine.RenderBundle{
		Camera:          engine.RenderCamera{Z: 5, Near: 0.1, Far: 100},
		Materials:       []engine.RenderMaterial{{Color: "#ffffff", Transmission: transmission, Opacity: 1}},
		InstancedMeshes: []engine.RenderInstancedMesh{{ID: "pane", Kind: "box", InstanceCount: 1, Transforms: identityTransform()}},
	}
}

// TestGlassKeepsACopyOfTheSceneOnlyWhenItIsThere counts the passes and textures.
func TestGlassKeepsACopyOfTheSceneOnlyWhenItIsThere(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	copies := func() (alive []*fakeTexture) {
		for _, texture := range d.textures {
			if texture.desc.Label == "bundle.glass" && !texture.destroyed {
				alive = append(alive, texture)
			}
		}
		return alive
	}
	frame := func(transmission float64, width, height int) (passes []string) {
		t.Helper()
		if err := r.Frame(glassScene(transmission), width, height, 0); err != nil {
			t.Fatal(err)
		}
		for _, pass := range d.encoders[len(d.encoders)-1].passes {
			passes = append(passes, pass.desc.Label)
		}
		return passes
	}
	if passes := frame(0, 64, 48); len(copies()) != 0 || slices.Contains(passes, "bundle.main.glass") {
		t.Errorf("a scene without glass has %d copies and the passes %v", len(copies()), passes)
	}
	groups := func() *fakeBindGroup { return r.litBindGrp.(*fakeBindGroup) }
	passes := frame(1, 64, 48)
	alive := copies()
	if len(alive) != 1 || alive[0].desc.Width != 64 || alive[0].desc.MipLevelCount != 7 {
		t.Fatalf("glass has the copies %+v, want one of 64 by 48 with 7 levels", alive)
	}
	levels := 0
	for _, label := range passes {
		if label == "bundle.glass.level" {
			levels++
		}
	}
	if levels != 7 || slices.Index(passes, "bundle.main.glass") < slices.Index(passes, "bundle.glass.level") {
		t.Errorf("the passes are %v, want 7 levels and then the glass", passes)
	}
	if groups().desc.Entries[12].TextureView != r.glassView {
		t.Error("the lit shaders don't read the copy")
	}

	// The copy follows the size of the picture, and so do the shaders.
	frame(1, 128, 48)
	if alive := copies(); len(alive) != 1 || alive[0].desc.Width != 128 {
		t.Errorf("after a change of size the copies are %+v, want one that is 128 wide", alive)
	}
	if groups().desc.Entries[12].TextureView != r.glassView {
		t.Error("after a change of size the lit shaders read the old copy")
	}
	if passes := frame(0, 128, 48); slices.Contains(passes, "bundle.glass.level") {
		t.Errorf("without glass the frame still copies the scene: %v", passes)
	}
}
