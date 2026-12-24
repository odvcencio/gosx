package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
	"m31labs.dev/gosx/render/gpu/headless"
)

// overlaid returns mesh as an overlay.
func overlaid(mesh engine.RenderInstancedMesh, mode string, order int) engine.RenderInstancedMesh {
	mesh.Overlay, mesh.OverlayOrder = mode, order
	return mesh
}

var overlayColors = []engine.RenderMaterial{
	{Kind: "flat", Color: "#ff0000"}, {Kind: "flat", Color: "#00ff00"},
	{Kind: "flat", Color: "#0000ff"}, {Kind: "flat", Color: "#ff0000", Opacity: 0.5},
}

func overlayPixel(t *testing.T, effects []engine.RenderPostEffect, meshes ...engine.RenderInstancedMesh) [3]uint8 {
	t.Helper()
	return lookFrame(t, engine.RenderEnvironment{ToneMapping: "none"}, effects, overlayColors, meshes...)
}

func TestOverlayMeshesShowThroughNearerOnes(t *testing.T) {
	red, green, blue := [3]uint8{255, 0, 0}, [3]uint8{0, 255, 0}, [3]uint8{0, 0, 255}
	wall := lookBox("wall", 2, 2, 0) // Its front lies at depth 1, that of a box at z lies at z+0.5.
	weighted := []engine.RenderPostEffect{{Kind: "wboit"}}
	pane := lookBox("pane", 3, 1, 2)
	for _, test := range []struct {
		name    string
		effects []engine.RenderPostEffect
		meshes  []engine.RenderInstancedMesh
		want    [3]uint8
	}{
		{"a mesh without a mode stays hidden", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, -2), "", 5), wall}, blue},
		{"an unknown mode does nothing", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, -2), "sideways", 0), wall}, blue},
		{"always wins against any distance", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, -2), "always", 0), wall}, red},
		// The bias is 2,000 steps of 2^-24 over a depth range of 9.9, or 0.0012.
		{"bias wins just behind a surface", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, 0.4995), "bias", 0), wall}, red},
		{"bias loses far behind a surface", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, 0.49), "bias", 0), wall}, blue},
		// Both draw over the wall, and neither writes the depth that would sort them.
		{"the higher order draws last", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, -2), "always", 2), overlaid(lookBox("b", 1, 1, 0), "always", 1), wall}, red},
		{"equal orders keep the authored one", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, 0), "always", 1), overlaid(lookBox("b", 1, 1, -2), "always", 1), wall}, green},
		{"the modes mix by order", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 0, 1, 1), "bias", 2), overlaid(lookBox("b", 1, 1, -2), "always", 1), overlaid(lookBox("c", 1, 1, -2), "bias", 3), wall}, red},
		{"an overlay draws after a see-through mesh", nil, []engine.RenderInstancedMesh{overlaid(lookBox("a", 1, 1, -2), "always", 0), pane, wall}, green},
		{"and after a weighted one", weighted, []engine.RenderInstancedMesh{overlaid(lookBox("a", 1, 1, -2), "always", 0), pane, wall}, green},
	} {
		if got := overlayPixel(t, test.effects, test.meshes...); got != test.want {
			t.Errorf("%s: the frame shows %v, want %v", test.name, got, test.want)
		}
	}
	plain := overlayPixel(t, nil, pane, lookBox("wall", 2, 2, 0))
	for _, effects := range [][]engine.RenderPostEffect{nil, weighted} {
		if got := overlayPixel(t, effects, overlaid(lookBox("pane", 3, 1, -2), "always", 0), wall); got != plain || got[0] < 90 || got[2] < 90 {
			t.Errorf("a see-through overlay draws %v, want the blend %v of a pane in front", got, plain)
		}
	}
}

func TestPickReturnsTheOverlay(t *testing.T) {
	const size = 16
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	for _, effects := range [][]engine.RenderPostEffect{nil, {{Kind: "wboit"}}} {
		picked := make(chan PickResult, 1)
		r.QueuePickResultWithError(size/2, size/2, func(result PickResult, err error) {
			if err != nil {
				t.Error(err)
			}
			picked <- result
		})
		if err := r.Frame(engine.RenderBundle{
			Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
			PostEffects: effects, Materials: overlayColors,
			InstancedMeshes: []engine.RenderInstancedMesh{overlaid(lookBox("handle", 0, 1, -2), "always", 0), lookBox("pane", 3, 1, 1), lookBox("wall", 2, 2, 0)},
		}, size, size, 0); err != nil {
			t.Fatal(err)
		}
		if got := <-picked; got.ObjectID != "handle" {
			t.Errorf("picked %+v, want the overlay", got)
		}
	}
}

// TestOverlayPipelines checks when the pipelines are built and how they test depth.
func TestOverlayPipelines(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(env engine.RenderEnvironment, meshes ...engine.RenderInstancedMesh) {
		t.Helper()
		if err := r.Frame(engine.RenderBundle{Environment: env, Materials: overlayColors, InstancedMeshes: meshes}, 16, 16, 0); err != nil {
			t.Fatal(err)
		}
	}
	frame(engine.RenderEnvironment{}, lookBox("a", 0, 1, 0))
	if r.overlays[0].rigid != nil || r.overlays[1].rigid != nil {
		t.Error("a frame without overlays built their pipelines")
	}
	skinned := overlaid(engine.RenderInstancedMesh{ID: "skin", Kind: "plane", Size: 1, InstanceCount: 1, SkinID: "skin",
		JointIndices: make([]uint32, 24), Weights: make([]float64, 24), BindPose: make([]float64, 96), Transforms: identityTransform()}, "always", 0)
	frame(engine.RenderEnvironment{}, overlaid(lookBox("a", 0, 1, 0), "always", 0), skinned)
	if r.overlays[0].rigid == nil || r.overlays[1].rigid != nil {
		t.Error("a frame with one mode must build the pipelines of that mode alone")
	}
	frame(engine.RenderEnvironment{}, overlaid(lookBox("a", 3, 1, 0), "bias", 0))
	for i, want := range [...]gpu.DepthStencilState{
		{Format: r.depthFormat, DepthCompare: gpu.CompareAlways},
		{Format: r.depthFormat, DepthCompare: gpu.CompareLessEqual, DepthBias: -2000, DepthBiasSlopeScale: -2},
	} {
		if got := *r.overlays[i].rigid.(*fakePipeline).desc.DepthStencil; got != want {
			t.Errorf("mode %d tests depth with %+v, want %+v", i+1, got, want)
		}
	}
}
