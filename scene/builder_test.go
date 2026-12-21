package scene

import "testing"

func TestW40StageBuilderFluentChainSetsTypedPropsAndLowers(t *testing.T) {
	builder := New().
		Stage(StageGallery).
		Size(1280, 720).
		Background("#112233").
		CameraAt(2.5, 1.8, 4.2).
		LookAt(0.25, 0.5, -0.75).
		FOV(42).
		Controls(ControlOrbit).
		AutoRotate(true).
		Add(Mesh{ID: "hero", Geometry: BoxGeometry{Width: 1, Height: 2, Depth: 1}, Material: StandardMaterial{Color: "#f3f2ef", Roughness: 0.4}}).
		PostFX(PostFXPresetCinematic).
		PostEffects(Sharpen{Strength: 0.2}).
		PreferWebGPU()

	props := builder.Build()
	if props.Width != 1280 || props.Height != 720 || props.Background != "#112233" {
		t.Fatalf("size or background not applied: %#v", props)
	}
	if props.Camera.Position != Vec3(2.5, 1.8, 4.2) || props.Camera.FOV != 42 {
		t.Fatalf("camera settings not applied: %#v", props.Camera)
	}
	if props.Camera.Orbit == nil || props.Camera.Orbit.Target != Vec3(0.25, 0.5, -0.75) || props.ControlTarget != props.Camera.Orbit.Target {
		t.Fatalf("look-at target not applied consistently: camera=%#v target=%#v", props.Camera.Orbit, props.ControlTarget)
	}
	if props.Controls != ControlOrbit || props.AutoRotate == nil || !*props.AutoRotate {
		t.Fatalf("control settings not applied: %#v", props)
	}
	if props.PreferWebGPU == nil || !*props.PreferWebGPU {
		t.Fatal("PreferWebGPU did not opt in")
	}
	if len(props.PostFX.Effects) != 4 {
		t.Fatalf("PostFX preset and extra effect not retained: %#v", props.PostFX.Effects)
	}
	if !builderContainsMesh(props.Graph.Nodes, "hero") {
		t.Fatal("Add did not append the authored scene node")
	}

	ir := props.CanonicalIR()
	if err := ir.Validate(); err != nil {
		t.Fatalf("fluent scene lowered to invalid IR: %v", err)
	}
	if ir.Environment.LightModel != "physical" || ir.Environment.ToneMapping != "agx" {
		t.Fatalf("stage lighting did not lower to physical AgX: %#v", ir.Environment)
	}
	if props.SceneIR().Environment.LightModel != "physical" || props.SceneIR().Environment.ToneMapping != "agx" {
		t.Fatalf("legacy scene lowering lost stage lighting: %#v", props.SceneIR().Environment)
	}
}

func TestW40StageBuilderMethodsAreChainableAndBuildCopiesState(t *testing.T) {
	builder := New()
	if got := builder.Size(640, 480).AutoRotate(false).Controls("fly").Props(); got.Width != 640 || got.Height != 480 {
		t.Fatalf("chainable setters did not update properties: %#v", got)
	}
	if got := builder.Build(); got.AutoRotate == nil || *got.AutoRotate {
		t.Fatalf("false AutoRotate flag was not represented: %#v", got.AutoRotate)
	}

	first := builder.Props()
	first.Graph.Nodes = append(first.Graph.Nodes, Mesh{ID: "outside", Geometry: BoxGeometry{}})
	first.AutoRotate = Bool(true)
	second := builder.Build()
	if len(second.Graph.Nodes) != 0 {
		t.Fatalf("returned graph slice mutated builder state: %#v", second.Graph.Nodes)
	}
	if second.AutoRotate == nil || *second.AutoRotate {
		t.Fatalf("returned bool pointer mutated builder state: %#v", second.AutoRotate)
	}
}

func TestW40StageBuilderAddPostEffectsAndNoStageScene(t *testing.T) {
	props := New().
		CameraAt(0, 2, 5).
		LookAt(0, 0, 0).
		Add(Mesh{ID: "simple", Geometry: SphereGeometry{Radius: 1, Segments: 16}}).
		PostEffects(Vignette{Intensity: 0.12}).
		Build()
	if props.Camera.Position != Vec3(0, 2, 5) || props.Camera.Orbit == nil {
		t.Fatalf("camera helpers did not work without a stage: %#v", props.Camera)
	}
	if len(props.Graph.Nodes) != 1 || len(props.PostFX.Effects) != 1 {
		t.Fatalf("node or effect helper failed: graph=%#v postfx=%#v", props.Graph, props.PostFX)
	}
	ir := props.CanonicalIR()
	if err := ir.Validate(); err != nil {
		t.Fatalf("simple scene lowered to invalid IR: %v", err)
	}
}

func TestW40StageBuilderLookAtSurvivesStagePreset(t *testing.T) {
	props := New().LookAt(1, 2, 3).Stage(StageDawn).Build()
	if props.Camera.Orbit == nil || props.Camera.Orbit.Target != Vec3(1, 2, 3) || props.ControlTarget != Vec3(1, 2, 3) {
		t.Fatalf("stage preset discarded the builder's look-at target: %#v", props.Camera.Orbit)
	}
	ir := props.CanonicalIR()
	if err := ir.Validate(); err != nil {
		t.Fatalf("look-at stage lowered to invalid IR: %v", err)
	}
}

func builderContainsMesh(nodes []Node, id string) bool {
	for _, node := range nodes {
		if mesh, ok := node.(Mesh); ok && mesh.ID == id {
			return true
		}
	}
	return false
}
