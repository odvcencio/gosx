package scene

import (
	"math"
	"reflect"
	"testing"
)

func TestDefaultFlagshipPipelineConfig(t *testing.T) {
	cfg := DefaultFlagshipPipelineConfig()
	if cfg.IBLPreset != string(StageShowroom) {
		t.Fatalf("IBLPreset = %q, want %q", cfg.IBLPreset, StageShowroom)
	}
	if cfg.AgXLook != FlagshipLookDefault {
		t.Fatalf("AgXLook = %q, want %q", cfg.AgXLook, FlagshipLookDefault)
	}
	if !cfg.EnableVSM || !cfg.EnableGTAO || !cfg.EnableSSR || !cfg.EnablePlanarMirror || !cfg.EnableRadianceCascades || !cfg.EnableSelenaPost || !cfg.EnableCyclorama {
		t.Fatalf("expected all flagship features enabled by default: %+v", cfg)
	}
	if cfg.EDRHeadroom <= 0 || cfg.GlareStrength <= 0 || cfg.Exposure <= 0 {
		t.Fatalf("expected positive default HDR/glare/exposure values: %+v", cfg)
	}
}

func TestWithFlagshipPipelineOptionsAndClamping(t *testing.T) {
	var nilBuilder *Builder
	if nilBuilder.WithFlagshipPipeline() != nil {
		t.Fatal("nil builder must return nil")
	}

	b := New().WithFlagshipPipeline(
		nil,
		WithFlagshipAgXLook(FlagshipLookPunchy),
		WithFlagshipVSM(false),
		WithFlagshipPlanarMirror(false),
		WithFlagshipEDR(2.5),
		WithFlagshipIBLPreset("dramatic-rim"),
		WithFlagshipGlare(-1, 5, math.NaN()),
		WithFlagshipCyclorama(false),
		WithFlagshipRadianceCascades(false),
		WithFlagshipSelenaPost(false),
	)
	props := b.Props()
	if props.Environment.ToneMapping != "agx" || props.Environment.LightModel != "physical" {
		t.Fatalf("unexpected environment lighting/tonemap: %+v", props.Environment)
	}
	if props.Environment.StudioIBL == nil || props.Environment.StudioIBL.Preset != "dramatic-rim" {
		t.Fatalf("unexpected StudioIBL: %+v", props.Environment.StudioIBL)
	}
	if props.Environment.VSM != nil || props.Environment.PlanarReflector != nil || props.Environment.RadianceCascades != nil || props.Environment.SelenaPostChain != nil {
		t.Fatalf("disabled flagship features should be nil: %+v", props.Environment)
	}
	if props.Environment.Optics == nil || !props.Environment.Optics.Enabled {
		t.Fatalf("expected Optics enabled for positive EDR headroom: %+v", props.Environment.Optics)
	}
	for _, n := range props.Graph.Nodes {
		if m, ok := n.(Mesh); ok && (m.ID == cycloramaNodeID || m.ID == "__gosx_flagship_mirror_floor") {
			t.Fatalf("unexpected disabled node %q present in graph", m.ID)
		}
	}
	foundBloom := false
	foundPunchyGrade := false
	for _, fx := range props.PostFX.Effects {
		if bl, ok := fx.(Bloom); ok {
			foundBloom = true
			if bl.Strength != 0 {
				t.Fatalf("negative glare should clamp to 0, got %v", bl.Strength)
			}
		}
		if g, ok := fx.(ColorGrade); ok {
			foundPunchyGrade = g.Contrast > 1 && g.Saturation > 1
		}
	}
	if !foundBloom || !foundPunchyGrade {
		t.Fatalf("expected clamped Bloom and punchy ColorGrade, got %+v", props.PostFX.Effects)
	}
}

func TestWithFlagshipPipelineLookGradesAndClampedEDR(t *testing.T) {
	b := New().WithFlagshipPipeline(
		WithFlagshipAgXLook(FlagshipLookNoir),
		WithFlagshipEDR(-2),
		WithFlagshipCyclorama(true, "   "),
	)
	props := b.Props()
	if props.Environment.Optics != nil {
		t.Fatalf("clamped EDR 0 should disable Optics, got %+v", props.Environment.Optics)
	}
	foundNoir := false
	for _, fx := range props.PostFX.Effects {
		if g, ok := fx.(ColorGrade); ok && g.Saturation < 0.5 && g.Contrast > 1 {
			foundNoir = true
		}
	}
	if !foundNoir {
		t.Fatalf("expected noir ColorGrade, got %+v", props.PostFX.Effects)
	}

	fg := normalizeFlagshipPipelineConfig(FlagshipPipelineConfig{
		AgXLook:        FlagshipAgXLook("unknown"),
		EDRHeadroom:    math.Inf(1),
		GlareStrength:  99,
		Exposure:       -5,
		CycloramaColor: "",
	})
	if fg.AgXLook != FlagshipLookDefault || fg.EDRHeadroom != 1.5 || fg.GlareStrength != 2 || fg.Exposure != 0 || fg.CycloramaColor != "#E6E4DF" {
		t.Fatalf("unexpected normalized config: %+v", fg)
	}
}

func TestNewFlagshipShowroomDeterministicAndComplete(t *testing.T) {
	s1 := NewFlagshipShowroom(WithFlagshipAgXLook(FlagshipLookGolden)).Props()
	s2 := NewFlagshipShowroom(WithFlagshipAgXLook(FlagshipLookGolden)).Props()
	if !reflect.DeepEqual(s1, s2) {
		t.Fatal("NewFlagshipShowroom must produce deterministic props")
	}
	if len(s1.Graph.Nodes) < 8 {
		t.Fatalf("expected cyclorama, mirror floor, and 6 hero meshes, got %d nodes", len(s1.Graph.Nodes))
	}
	if len(s1.Environment.AreaLights) == 0 {
		t.Fatal("expected LTC studio softbox area lights")
	}
	ids := map[string]bool{}
	for _, n := range s1.Graph.Nodes {
		if m, ok := n.(Mesh); ok {
			ids[m.ID] = true
			if m.ID == "__gosx_stage_ground" {
				t.Fatal("stage ground should be replaced by cyclorama")
			}
		}
	}
	for _, want := range []string{cycloramaNodeID, "__gosx_flagship_mirror_floor", "hero-chrome", "hero-titanium", "hero-car-paint", "hero-pearl", "hero-crystal", "hero-glass"} {
		if !ids[want] {
			t.Fatalf("missing expected flagship mesh %q", want)
		}
	}
}

// The glare settings reach the optics pipeline, which then carries the glare in
// place of bloom. The headroom for bright displays is the preset's own.
func TestFlagshipGlareSettings(t *testing.T) {
	props := New().WithFlagshipPipeline(WithFlagshipGlare(0.4, 0.5, 1)).Props()
	want := OpticsConfig{Enabled: true, ToneMapping: "agx", Glare: true, GlareStrength: 0.4, ChromaticGlare: 0.5, AnamorphicGlare: 4, EDRHeadroom: 1.5}
	if got := props.Environment.Optics; got == nil || *got != want {
		t.Errorf("optics = %+v, want %+v", got, want)
	}
	blooms := func(props Props) (n int) {
		for _, effect := range props.PostFX.Effects {
			if _, ok := effect.(Bloom); ok {
				n++
			}
		}
		return n
	}
	if n := blooms(props); n != 0 {
		t.Errorf("%d bloom effects beside the lens glare, want 0", n)
	}
	if n := blooms(New().WithFlagshipPipeline(WithFlagshipEDR(0)).Props()); n != 1 {
		t.Errorf("%d bloom effects without optics, want 1", n)
	}
}
