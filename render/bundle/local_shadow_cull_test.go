package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
)

// localShadowDraws counts the draws into the local shadow maps of one frame.
func localShadowDraws(t *testing.T, b engine.RenderBundle) (maps, draws int) {
	t.Helper()
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	if err := r.Frame(b, 64, 64, 0); err != nil {
		t.Fatal(err)
	}
	for _, encoder := range d.encoders {
		for _, pass := range encoder.passes {
			if pass.desc.Label == "bundle.shadow.local" {
				maps++
				draws += len(pass.draws)
			}
		}
	}
	return maps, draws
}

// TestLocalShadowMapsSkipCastersTheyCannotSee puts one box in front of each of
// the six maps of a point light.
func TestLocalShadowMapsSkipCastersTheyCannotSee(t *testing.T) {
	b := engine.RenderBundle{
		Camera:    engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50},
		Materials: []engine.RenderMaterial{{Color: "#ffffff"}},
		Lights:    []engine.RenderLight{{Kind: "point", Intensity: 1, CastShadow: true}},
	}
	for _, at := range [][3]float64{{3, 0, 0}, {-3, 0, 0}, {0, 3, 0}, {0, -3, 0}, {0, 0, 3}, {0, 0, -3}} {
		b.InstancedMeshes = append(b.InstancedMeshes, engine.RenderInstancedMesh{Kind: "cube", Size: 0.5, InstanceCount: 1, CastShadow: true,
			Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, at[0], at[1], at[2], 1}})
	}
	for _, tc := range []struct {
		name  string
		draws int
		set   func()
	}{
		{"one box in each map", 6, func() {}},
		{"out of range", 0, func() { b.Lights[0].Range = 2 }},
		{"a box on the edge of two maps", 7, func() {
			b.Lights[0].Range = 0
			b.InstancedMeshes[0].Transforms[13] = 3
		}},
		{"instances in all maps", 12, func() {
			all := b.InstancedMeshes[0]
			all.Transforms = nil
			for _, mesh := range b.InstancedMeshes[1:] {
				all.Transforms = append(all.Transforms, mesh.Transforms...)
			}
			all.InstanceCount = 5
			b.InstancedMeshes[0].Transforms[13] = 0
			b.InstancedMeshes = append(b.InstancedMeshes, all)
		}},
	} {
		tc.set()
		if maps, draws := localShadowDraws(t, b); maps != 6 || draws != tc.draws {
			t.Errorf("%s: %d draws into %d maps, want %d into 6", tc.name, draws, maps, tc.draws)
		}
	}
}

// TestSceneIsMeasuredOnlyForLocalShadows keeps the walk over all instances out
// of frames whose lights need no map of their own.
func TestSceneIsMeasuredOnlyForLocalShadows(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := engine.RenderBundle{
		Camera:    engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50},
		Materials: []engine.RenderMaterial{{Color: "#ffffff"}},
		Lights:    []engine.RenderLight{{Kind: "directional", DirectionY: -1, Intensity: 1, CastShadow: true}, {Kind: "point", Intensity: 1}},
		InstancedMeshes: []engine.RenderInstancedMesh{{Kind: "cube", Size: 1, InstanceCount: 1, CastShadow: true,
			Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}}},
	}
	for _, cast := range []bool{false, true} {
		b.Lights[1].CastShadow = cast
		if err := r.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
		if measured := len(r.local.meshes) > 0; measured != cast {
			t.Errorf("point light with CastShadow %v: scene measured = %v", cast, measured)
		}
	}
}

// TestLocalShadowMapsKeepSkinnedCasters draws a mesh that lies out of the range
// of the light by its own transform. Joints can carry it anywhere, so only the
// one without a skin may be skipped.
func TestLocalShadowMapsKeepSkinnedCasters(t *testing.T) {
	b := engine.RenderBundle{
		Camera:    engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 50},
		Materials: []engine.RenderMaterial{{Color: "#ffffff"}},
		Lights:    []engine.RenderLight{{Kind: "point", Intensity: 1, Range: 2, CastShadow: true}},
		InstancedMeshes: []engine.RenderInstancedMesh{{ID: "dancer", Kind: "cube", Size: 0.5, InstanceCount: 1, CastShadow: true,
			Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 9, 0, 0, 1}}},
	}
	if _, draws := localShadowDraws(t, b); draws != 0 {
		t.Errorf("a mesh out of range draws %d times, want 0", draws)
	}
	b.InstancedMeshes[0].SkinID = "body"
	if maps, draws := localShadowDraws(t, b); maps != 6 || draws != 6 {
		t.Errorf("a skinned mesh draws %d times into %d maps, want 6 into 6", draws, maps)
	}
}
