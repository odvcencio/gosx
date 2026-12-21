package scene

import (
	"bytes"
	"encoding/json"
	"math"
	"testing"
)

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

func TestPresentationBuilderDefaultsHeroShotAndTurntable(t *testing.T) {
	defaults := New().Build()
	encoded, err := json.Marshal(defaults)
	if err != nil {
		t.Fatalf("marshal default non-stage props: %v", err)
	}
	if len(defaults.Environment.AreaLights) != 0 || bytes.Contains(encoded, []byte("areaLights")) {
		t.Fatalf("default non-stage scene acquired area-light wire overhead: %s", encoded)
	}

	target, radius := Vec3(1.25, -.5, 2), 1.8
	builder := New().HeroShot(target, radius)
	props := builder.Build()
	phi := (1 + math.Sqrt(5)) / 2
	wantDistance := radius * phi / math.Sin(38*math.Pi/360)
	dx, dy, dz := props.Camera.Position.X-target.X, props.Camera.Position.Y-target.Y, props.Camera.Position.Z-target.Z
	distance := math.Sqrt(dx*dx + dy*dy + dz*dz)
	if math.Abs(distance-wantDistance) > 1e-12 || props.Camera.FOV != 38 {
		t.Fatalf("HeroShot framing mismatch: distance=%g want=%g FOV=%g", distance, wantDistance, props.Camera.FOV)
	}
	wantPitch := math.Atan(1 / phi)
	if math.Abs(math.Atan2(dy, math.Hypot(dx, dz))-wantPitch) > 1e-12 || math.Abs(dx-dz) > 1e-12 {
		t.Fatalf("HeroShot is not a golden-ratio three-quarter view: position=%#v", props.Camera.Position)
	}
	if props.ControlTarget != target || props.Camera.Orbit == nil || props.Camera.Orbit.Target != target || props.Camera.Orbit.MinDistance <= 0 || props.Camera.Orbit.MaxDistance <= distance || props.Camera.Orbit.PitchLimit <= 0 {
		t.Fatalf("HeroShot did not clamp orbit around its target: %#v", props.Camera.Orbit)
	}
	repeat := New().HeroShot(target, radius).Build()
	if repeat.Camera.Position != props.Camera.Position || repeat.Camera.FOV != props.Camera.FOV || repeat.ControlTarget != props.ControlTarget || repeat.Camera.Orbit == nil ||
		repeat.Camera.Orbit.Target != props.Camera.Orbit.Target || repeat.Camera.Orbit.MinDistance != props.Camera.Orbit.MinDistance ||
		repeat.Camera.Orbit.MaxDistance != props.Camera.Orbit.MaxDistance || repeat.Camera.Orbit.PitchLimit != props.Camera.Orbit.PitchLimit {
		t.Fatalf("HeroShot output is not deterministic: %#v vs %#v", props.Camera, repeat.Camera)
	}

	turntable := New().EnableTurntable(1.4).Build()
	if turntable.AutoRotate == nil || !*turntable.AutoRotate || turntable.ControlRotateSpeed != 1.4 || turntable.Controls != ControlOrbit || turntable.Camera.Orbit == nil {
		t.Fatalf("turntable did not configure orbit auto-rotation: %#v", turntable)
	}
	fallback := New().EnableTurntable(math.NaN()).Build()
	if fallback.ControlRotateSpeed != .72 {
		t.Fatalf("turntable did not use a finite speed fallback: %g", fallback.ControlRotateSpeed)
	}
}

func TestPresentationBuilderShowroomSoftboxesPostAndIRRoundTrip(t *testing.T) {
	props := New().
		Add(Mesh{ID: "showroom-hero", Geometry: SphereGeometry{Radius: 1, Segments: 16}, Material: GoldMaterial()}).
		Showroom().
		WithStudioSoftboxes().
		WithCinematicPost(PostFXPresetWarmFilm).
		Build()
	if len(props.Environment.AreaLights) != 2 || props.Environment.AreaLights[0].Shape != AreaLightShapeRect || props.Environment.AreaLights[1].Shape != AreaLightShapeTube {
		t.Fatalf("showroom lost its LTC softboxes: %#v", props.Environment.AreaLights)
	}
	if len(props.PostFX.Effects) < len(PostFXEffects(PostFXPresetWarmFilm))+2 {
		t.Fatalf("cinematic post did not preserve stage effects: %#v", props.PostFX.Effects)
	}
	custom := AreaLight{ID: "custom", Shape: AreaLightShapeDisk, Radius: 1.25, Color: "#ffffff", Intensity: 2}
	withOverride := New().Props()
	withOverride.Environment.AreaLights = []AreaLight{custom}
	// Use Props as the builder boundary to confirm the helper preserves overrides.
	b := New()
	b.props = withOverride
	if got := b.WithStudioSoftboxes().Build(); len(got.Environment.AreaLights) != 1 || got.Environment.AreaLights[0] != custom {
		t.Fatalf("WithStudioSoftboxes replaced the user's light: %#v", got.Environment.AreaLights)
	}

	first, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatalf("marshal SceneIR: %v", err)
	}
	var roundTrip SceneIR
	if err := json.Unmarshal(first, &roundTrip); err != nil {
		t.Fatalf("unmarshal SceneIR: %v", err)
	}
	second, err := json.Marshal(roundTrip)
	if err != nil || !bytes.Equal(first, second) {
		t.Fatalf("SceneIR round-trip changed the presentation scene: err=%v\n%s\n%s", err, first, second)
	}

	firstShowroom, _ := json.Marshal(New().Showroom().Build().SceneIR())
	secondShowroom, _ := json.Marshal(New().Showroom().Build().SceneIR())
	if !bytes.Equal(firstShowroom, secondShowroom) {
		t.Fatalf("Showroom StageIR is not deterministic: %s != %s", firstShowroom, secondShowroom)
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
