package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

var weightedPanes = []engine.RenderMaterial{
	{Kind: "flat", Color: "#ff0000", Opacity: 0.5}, {Kind: "flat", Color: "#00ff00", Opacity: 0.5},
	{Kind: "flat", Color: "#0000ff"}, {Kind: "flat", Color: "#ff0000", BlendMode: "additive"},
}

// weightedFrame draws the same scene without and with the effect.
func weightedFrame(t *testing.T, params map[string]float64, meshes ...engine.RenderInstancedMesh) (sorted, weighted [3]uint8) {
	t.Helper()
	env := engine.RenderEnvironment{ToneMapping: "none"}
	return lookFrame(t, env, nil, weightedPanes, meshes...),
		lookFrame(t, env, []engine.RenderPostEffect{{Kind: "wboit", Params: params}}, weightedPanes, meshes...)
}

func TestOneWeightedPaneLooksLikeASortedOne(t *testing.T) {
	wall := lookBox("wall", 2, 2, -3)
	sorted, weighted := weightedFrame(t, nil, wall, lookBox("pane", 0, 1, 0))
	if sorted[0] < 100 || !near(sorted, weighted, 2) {
		t.Errorf("one pane draws %v sorted and %v weighted, want the same", sorted, weighted)
	}
	if _, clear := weightedFrame(t, map[string]float64{"opacity": 0}, wall, lookBox("pane", 0, 1, 0)); clear != [3]uint8{0, 0, 255} {
		t.Errorf("opacity 0 draws %v, want the wall alone", clear)
	}
	if sorted, weighted := weightedFrame(t, nil, wall, lookBox("glow", 3, 1, 0)); sorted != weighted {
		t.Errorf("an additive mesh draws %v sorted and %v weighted, want the same", sorted, weighted)
	}
}

// TestWeightedPanesDoNotDependOnTheirOrder uses panes so close to each other that the
// weights hardly differ. Sorting still shows the nearer one twice as strongly.
func TestWeightedPanesDoNotDependOnTheirOrder(t *testing.T) {
	wall := lookBox("wall", 2, 2, -3)
	sorted, first := weightedFrame(t, nil, wall, lookBox("a", 0, 1, 0), lookBox("b", 1, 1, -0.01))
	_, second := weightedFrame(t, nil, wall, lookBox("a", 0, 1, -0.01), lookBox("b", 1, 1, 0))
	if int(sorted[0]) < int(sorted[1])+30 {
		t.Fatalf("sorted, red before green draws %v, want much more red", sorted)
	}
	if !near(first, second, 2) || !near([3]uint8{first[0], first[0], first[2]}, first, 2) {
		t.Errorf("red and green draw %v and in the other order %v, want both alike in both", first, second)
	}
	// A larger scale and exponent bring the depth back in.
	if _, deep := weightedFrame(t, map[string]float64{"weightPower": 8, "depthScale": 20}, wall, lookBox("a", 0, 1, 1), lookBox("b", 1, 1, -1)); int(deep[0]) < int(deep[1])+30 {
		t.Errorf("with strong weights the near red pane draws %v, want much more red than green", deep)
	}
}

func TestWeightedMeshesStayBehindSolidOnesAndInPicks(t *testing.T) {
	_, hidden := weightedFrame(t, nil, lookBox("wall", 2, 1, 2), lookBox("pane", 0, 1, 0))
	if hidden != [3]uint8{0, 0, 255} {
		t.Errorf("a pane behind a wall draws %v, want the wall", hidden)
	}
	const size = 16
	device, surface := headless.New(size, size)
	r, err := New(Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	picked := make(chan PickResult, 1)
	r.QueuePickResultWithError(size/2, size/2, func(result PickResult, err error) {
		if err != nil {
			t.Error(err)
		}
		picked <- result
	})
	if err := r.Frame(engine.RenderBundle{
		Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
		PostEffects: []engine.RenderPostEffect{{Kind: "wboit"}}, Materials: weightedPanes,
		InstancedMeshes: []engine.RenderInstancedMesh{lookBox("near", 0, 1, 1), lookBox("far", 1, 1, -1), lookBox("wall", 2, 2, -3)},
	}, size, size, 0); err != nil {
		t.Fatal(err)
	}
	if got := <-picked; got.ObjectID != "near" {
		t.Errorf("picked %+v, want the near pane", got)
	}
}

// TestWeightedPassesOnlyExistWhenNeeded also guards the WebGPU rule that a bind group
// fits only the pipeline whose automatic layout made it.
func TestWeightedPassesOnlyExistWhenNeeded(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(material, size int, env engine.RenderEnvironment, effects ...engine.RenderPostEffect) {
		t.Helper()
		if err := r.Frame(engine.RenderBundle{Environment: env, Materials: weightedPanes, PostEffects: effects,
			InstancedMeshes: []engine.RenderInstancedMesh{lookBox("a", material, 1, 0)}}, size, size, 0); err != nil {
			t.Fatal(err)
		}
	}
	effect := engine.RenderPostEffect{Kind: "wboit"}
	frame(0, 64, engine.RenderEnvironment{})
	frame(2, 64, engine.RenderEnvironment{}, effect)
	if r.weighted.rigid != nil || r.weightedTargets[0] != nil {
		t.Error("a frame without the effect or without a see-through mesh built the weighted passes")
	}
	frame(0, 64, engine.RenderEnvironment{}, effect)
	first, targets := r.weighted.rigidScene, r.weightedTargets
	if first == nil || first == r.blended.rigidScene || targets[0] == nil {
		t.Fatal("the weighted pass has no bind group or target of its own")
	}
	frame(0, 32, engine.RenderEnvironment{EnvMap: "studio"}, effect)
	if r.weighted.rigidScene == first {
		t.Error("the weighted pipeline keeps the old environment map")
	}
	if r.weightedTargets == targets {
		t.Error("the targets keep the old size")
	}
	frame(0, 32, engine.RenderEnvironment{})
	if r.weightedTargets[0] != nil {
		t.Error("the targets outlive the effect")
	}
}
