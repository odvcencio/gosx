package scene

import "testing"

func TestW40StageBuilderAllStagePresetsLowerToValidPhysicalIR(t *testing.T) {
	presets := []StagePreset{
		StageStudio, StageSunset, StageDawn, StageMidnight,
		StageCyberNeon, StageGallery, StageOceanHorizon, StageProductShot,
		StageShowroom, StageDramaticRim, StageGoldenHour,
	}
	for _, preset := range presets {
		t.Run(string(preset), func(t *testing.T) {
			props := Props{Graph: NewGraph(Mesh{ID: "authored", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}})}
			ApplyStagePreset(&props, preset)
			if props.Environment.LightModel != "physical" || props.Environment.ToneMapping != "agx" {
				t.Fatalf("stage did not select physical AgX lighting: %#v", props.Environment)
			}
			if props.Environment.Exposure <= 0 || props.Environment.Sky == nil {
				t.Fatalf("stage has no calibrated exposure or sky: %#v", props.Environment)
			}
			// The browser's table of studio lights has its own name for one stage.
			light := map[StagePreset]string{StageProductShot: "product-softbox"}[preset]
			if light == "" {
				light = string(preset)
			}
			if got := props.Environment.StudioIBL; got == nil || got.Preset != light {
				t.Fatalf("studio light = %#v, want %q", got, light)
			}
			if props.Background == "" || props.Controls != ControlOrbit || props.Camera.Orbit == nil {
				t.Fatalf("stage did not set its backdrop and orbit camera: %#v", props)
			}
			if props.Responsive == nil || !*props.Responsive || props.ControlZoom == nil || !*props.ControlZoom {
				t.Fatal("stage did not enable responsive, damped controls")
			}
			if len(props.PostFX.Effects) == 0 {
				t.Fatal("stage did not install subtle post effects")
			}
			if len(props.Graph.Nodes) < 6 {
				t.Fatalf("stage is missing light and ground nodes: %d", len(props.Graph.Nodes))
			}
			ir := props.CanonicalIR()
			if err := ir.Validate(); err != nil {
				t.Fatalf("preset %q lowered to invalid IR: %v", preset, err)
			}
			if ir.Environment.LightModel != "physical" || ir.Environment.ToneMapping != "agx" || ir.Environment.Sky == nil {
				t.Fatalf("IR lost stage environment: %#v", ir.Environment)
			}
			if len(ir.Lights) < 4 {
				t.Fatalf("expected key, fill, rim, and hemisphere lights, got %d", len(ir.Lights))
			}
		})
	}
}

func TestW40StageBuilderPresetApplicationIsIdempotent(t *testing.T) {
	props := Props{Graph: NewGraph(Mesh{ID: "authored", Geometry: BoxGeometry{}})}
	ApplyStagePreset(&props, StageStudio)
	ApplyStagePreset(&props, StageSunset)
	if got, want := len(props.Graph.Nodes), 7; got != want {
		t.Fatalf("reapplying stage accumulated nodes: got %d, want %d", got, want)
	}
	if props.Background != StageSunset.Config().Background {
		t.Fatalf("second stage was not applied: %q", props.Background)
	}
	ir := props.CanonicalIR()
	if err := ir.Validate(); err != nil {
		t.Fatalf("reapplied preset lowered to invalid IR: %v", err)
	}
}

func TestW40StageBuilderPostFXPresetsAreUsable(t *testing.T) {
	presets := []PostFXPreset{
		PostFXPresetCinematic,
		PostFXPresetCrispProduct,
		PostFXPresetDreamyBloom,
		PostFXPresetNoir,
		PostFXPresetRetroCRT,
		PostFXPresetWarmFilm,
		PostFXPresetProductStudio,
	}
	for _, preset := range presets {
		t.Run(string(preset), func(t *testing.T) {
			effects := PostFXEffects(preset)
			if len(effects) == 0 {
				t.Fatalf("preset %q returned no effects", preset)
			}
			props := New().Stage(StageProductShot).PostFX(preset).Build()
			if len(props.PostFX.Effects) != len(effects) {
				t.Fatalf("builder lost effects for %q", preset)
			}
			ir := props.CanonicalIR()
			if err := ir.Validate(); err != nil {
				t.Fatalf("postfx preset %q scene lowered to invalid IR: %v", preset, err)
			}
			if len(props.SceneIR().PostEffects) == 0 {
				t.Fatalf("postfx preset %q did not lower to scene effects", preset)
			}
		})
	}
	if got := PostFXEffects(PostFXPreset("unknown")); got != nil {
		t.Fatalf("unknown preset should have no effects, got %#v", got)
	}
}

func TestW40StageBuilderConfigReturnsPresetRecipes(t *testing.T) {
	for _, preset := range []StagePreset{StageStudio, StageSunset, StageDawn, StageMidnight, StageCyberNeon, StageGallery, StageOceanHorizon, StageProductShot, StageShowroom, StageDramaticRim, StageGoldenHour} {
		config := preset.Config()
		if config.Background == "" || config.Exposure <= 0 || config.GroundColor == "" || config.GroundSize <= 0 {
			t.Errorf("preset %q has incomplete config: %#v", preset, config)
		}
	}
}

func TestW40StageBuilderLTCSoftboxesRespectCustomAreaLights(t *testing.T) {
	for _, preset := range []StagePreset{StageStudio, StageProductShot, StageShowroom} {
		props := Props{}
		ApplyStagePreset(&props, preset)
		if len(props.Environment.AreaLights) != 2 {
			t.Fatalf("preset %q did not install the softbox and rim tube: %#v", preset, props.Environment.AreaLights)
		}
		if props.Environment.AreaLights[0].Shape != AreaLightShapeRect || props.Environment.AreaLights[1].Shape != AreaLightShapeTube {
			t.Fatalf("preset %q installed the wrong LTC light shapes: %#v", preset, props.Environment.AreaLights)
		}
		if props.Environment.AreaLights[0].Intensity <= 0 || props.Environment.AreaLights[0].Width <= 0 || props.Environment.AreaLights[0].Height <= 0 || props.Environment.AreaLights[1].Intensity <= 0 || props.Environment.AreaLights[1].Width <= 0 {
			t.Fatalf("preset %q has uncalibrated area-light dimensions or power: %#v", preset, props.Environment.AreaLights)
		}
	}
	for _, preset := range []StagePreset{StageSunset, StageDramaticRim, StageGoldenHour} {
		props := Props{}
		ApplyStagePreset(&props, preset)
		if len(props.Environment.AreaLights) != 0 {
			t.Fatalf("preset %q unexpectedly added studio LTC lights", preset)
		}
	}
	custom := AreaLight{ID: "user-softbox", Shape: AreaLightShapeDisk, Radius: 2, Color: "#abcdef", Intensity: 7}
	props := Props{Environment: Environment{AreaLights: []AreaLight{custom}}}
	ApplyStagePreset(&props, StageShowroom)
	if len(props.Environment.AreaLights) != 1 || props.Environment.AreaLights[0] != custom {
		t.Fatalf("stage replaced the user's area-light override: %#v", props.Environment.AreaLights)
	}
}
