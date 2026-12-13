package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPostEffectInterfaceImplementations(t *testing.T) {
	// Compile-time assertion that all effect types satisfy PostEffect.
	var _ PostEffect = Tonemap{}
	var _ PostEffect = Bloom{}
	var _ PostEffect = Vignette{}
	var _ PostEffect = ColorGrade{}
	var _ PostEffect = SSAO{}
	var _ PostEffect = DOF{}
	var _ PostEffect = CustomPost{}
	var _ PostEffect = FXAA{}
}

func TestPostFXZeroValueIsEmpty(t *testing.T) {
	var pfx PostFX
	if len(pfx.Effects) != 0 {
		t.Errorf("zero PostFX should have empty Effects, got %d", len(pfx.Effects))
	}
}

func TestTonemapDefaultMode(t *testing.T) {
	tm := Tonemap{}
	if tm.Mode != TonemapACES {
		t.Errorf("Tonemap zero value Mode = %v, want TonemapACES (0)", tm.Mode)
	}
}

func TestTonemapIRLegacyProps(t *testing.T) {
	ir := TonemapIR{Mode: "aces", Exposure: 1.5}
	got := ir.legacyProps()
	if got["kind"] != "toneMapping" {
		t.Errorf(`kind = %v, want "toneMapping"`, got["kind"])
	}
	if got["exposure"] != 1.5 {
		t.Errorf("exposure = %v, want 1.5", got["exposure"])
	}
}

func TestBloomIRLegacyProps(t *testing.T) {
	ir := BloomIR{Threshold: 0.7, Strength: 0.6, Radius: 12}
	got := ir.legacyProps()
	if got["kind"] != "bloom" {
		t.Errorf(`kind = %v, want "bloom"`, got["kind"])
	}
	if got["threshold"] != 0.7 {
		t.Errorf("threshold = %v, want 0.7", got["threshold"])
	}
	if got["intensity"] != 0.6 {
		t.Errorf("intensity (Strength) = %v, want 0.6", got["intensity"])
	}
	if got["radius"] != 12.0 {
		t.Errorf("radius = %v, want 12", got["radius"])
	}
}

func TestVignetteIRLegacyProps(t *testing.T) {
	ir := VignetteIR{Intensity: 0.8}
	got := ir.legacyProps()
	if got["kind"] != "vignette" {
		t.Errorf(`kind = %v, want "vignette"`, got["kind"])
	}
	if got["intensity"] != 0.8 {
		t.Errorf("intensity = %v, want 0.8", got["intensity"])
	}
}

func TestColorGradeIRLegacyProps(t *testing.T) {
	ir := ColorGradeIR{Exposure: 1.1, Contrast: 1.2, Saturation: 0.9}
	got := ir.legacyProps()
	if got["kind"] != "colorGrade" {
		t.Errorf(`kind = %v, want "colorGrade"`, got["kind"])
	}
	if got["exposure"] != 1.1 {
		t.Errorf("exposure = %v, want 1.1", got["exposure"])
	}
	if got["contrast"] != 1.2 {
		t.Errorf("contrast = %v, want 1.2", got["contrast"])
	}
	if got["saturation"] != 0.9 {
		t.Errorf("saturation = %v, want 0.9", got["saturation"])
	}
}

func TestSSAOIRLegacyProps(t *testing.T) {
	ir := SSAOIR{Radius: 6, Intensity: 0.7, Bias: 0.03}
	got := ir.legacyProps()
	if got["kind"] != "ssao" {
		t.Fatalf("expected ssao kind, got %#v", got["kind"])
	}
	if got["radius"] != 6.0 {
		t.Fatalf("expected radius 6, got %#v", got["radius"])
	}
	if got["intensity"] != 0.7 {
		t.Fatalf("expected intensity 0.7, got %#v", got["intensity"])
	}
	if got["bias"] != 0.03 {
		t.Fatalf("expected bias 0.03, got %#v", got["bias"])
	}
}

func TestDOFIRLegacyProps(t *testing.T) {
	ir := DOFIR{FocusDistance: 7, Aperture: 0.05, MaxBlur: 6}
	got := ir.legacyProps()
	if got["kind"] != "dof" {
		t.Fatalf("expected dof kind, got %#v", got["kind"])
	}
	if got["focusDistance"] != 7.0 {
		t.Fatalf("expected focusDistance 7, got %#v", got["focusDistance"])
	}
	if got["aperture"] != 0.05 {
		t.Fatalf("expected aperture 0.05, got %#v", got["aperture"])
	}
	if got["maxBlur"] != 6.0 {
		t.Fatalf("expected maxBlur 6, got %#v", got["maxBlur"])
	}
}

func TestFXAAIRLegacyProps(t *testing.T) {
	ir := FXAAIR{}
	got := ir.legacyProps()
	if got["kind"] != "fxaa" {
		t.Errorf(`kind = %v, want "fxaa"`, got["kind"])
	}
	if len(got) != 1 {
		t.Errorf("FXAAIR legacyProps should carry only kind, got %v", got)
	}
}

func TestFXAAIRMarshalJSON(t *testing.T) {
	b, err := json.Marshal(FXAAIR{})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got["kind"] != "fxaa" {
		t.Errorf("kind = %v, want fxaa", got["kind"])
	}
}

func TestFXAAPassesThroughSceneIRAtChainEnd(t *testing.T) {
	pfx := PostFX{Effects: []PostEffect{
		Bloom{Threshold: 0.7},
		Tonemap{Mode: TonemapACES},
		FXAA{},
	}}
	irs := pfx.sceneIR()
	if len(irs) != 3 {
		t.Fatalf("got %d IRs, want 3", len(irs))
	}
	if _, ok := irs[0].(BloomIR); !ok {
		t.Errorf("irs[0] = %T, want BloomIR", irs[0])
	}
	if _, ok := irs[1].(TonemapIR); !ok {
		t.Errorf("irs[1] = %T, want TonemapIR", irs[1])
	}
	if _, ok := irs[2].(FXAAIR); !ok {
		t.Errorf("irs[2] = %T, want FXAAIR (chain end)", irs[2])
	}
}

func TestGameplayPostFXShape(t *testing.T) {
	pfx := GameplayPostFX()
	if pfx.MaxPixels != PostFXMaxPixels720p {
		t.Errorf("MaxPixels = %d, want PostFXMaxPixels720p (cheap gameplay budget)", pfx.MaxPixels)
	}
	if len(pfx.Effects) != 3 {
		t.Fatalf("got %d effects, want 3 (bloom, tonemap, fxaa)", len(pfx.Effects))
	}
	bloom, ok := pfx.Effects[0].(Bloom)
	if !ok {
		t.Fatalf("Effects[0] = %T, want Bloom", pfx.Effects[0])
	}
	if bloom.Scale != 0.5 {
		t.Errorf("Bloom.Scale = %v, want 0.5 (half-res bloom)", bloom.Scale)
	}
	if bloom.Threshold < 0.85 {
		t.Errorf("Bloom.Threshold = %v, want a conservative (>=0.85) threshold so only emissives bloom", bloom.Threshold)
	}
	tonemap, ok := pfx.Effects[1].(Tonemap)
	if !ok {
		t.Fatalf("Effects[1] = %T, want Tonemap", pfx.Effects[1])
	}
	if tonemap.Mode != TonemapACES {
		t.Errorf("Tonemap.Mode = %v, want TonemapACES", tonemap.Mode)
	}
	if _, ok := pfx.Effects[2].(FXAA); !ok {
		t.Errorf("Effects[2] = %T, want FXAA (must be chain end)", pfx.Effects[2])
	}
	// No SSAO/DOF/ColorGrade/Vignette — those are cinematic-only per the doc.
	for _, e := range pfx.Effects {
		switch e.(type) {
		case SSAO, DOF, ColorGrade, Vignette:
			t.Errorf("GameplayPostFX should not include %T (cinematic-only effect)", e)
		}
	}
}

func TestPostFXSceneIR(t *testing.T) {
	pfx := PostFX{Effects: []PostEffect{
		Bloom{Threshold: 0.7, Strength: 0.6, Radius: 12},
		DOF{FocusDistance: 7, Aperture: 0.05, MaxBlur: 6},
		Tonemap{Mode: TonemapACES, Exposure: 1.1},
	}}
	irs := pfx.sceneIR()
	if len(irs) != 3 {
		t.Fatalf("got %d IRs, want 3", len(irs))
	}
	if _, ok := irs[0].(BloomIR); !ok {
		t.Errorf("irs[0] = %T, want BloomIR", irs[0])
	}
	if _, ok := irs[1].(DOFIR); !ok {
		t.Errorf("irs[1] = %T, want DOFIR", irs[1])
	}
	if _, ok := irs[2].(TonemapIR); !ok {
		t.Errorf("irs[2] = %T, want TonemapIR", irs[2])
	}
}

func TestCustomPostIRLowering(t *testing.T) {
	mat := &CustomMaterial{
		ShaderBackend: "selena",
		ShaderLayout:  map[string]any{"kind": "post"},
		FragmentWGSL:  "// frag wgsl\nfn fragmentMain() {}",
		VertexWGSL:    "// vert wgsl\nfn vertexMain() {}",
		FragmentGLSL:  "// frag glsl",
		VertexGLSL:    "// vert glsl",
		Uniforms:      map[string]any{"strength": float32(0.5)},
	}
	pfx := PostFX{Effects: []PostEffect{
		Bloom{Threshold: 0.7},
		CustomPost{
			Name:     "GravLens",
			Material: mat,
			Stage:    CustomPostBeforeTonemap,
		},
		Tonemap{},
	}}
	irs := pfx.sceneIR()
	if len(irs) != 3 {
		t.Fatalf("got %d IRs, want 3 (bloom, customPost, tonemap)", len(irs))
	}
	cp, ok := irs[1].(CustomPostIR)
	if !ok {
		t.Fatalf("irs[1] = %T, want CustomPostIR", irs[1])
	}
	if cp.Name != "GravLens" {
		t.Errorf("Name = %q, want GravLens", cp.Name)
	}
	if cp.Stage != "beforeTonemap" {
		t.Errorf("Stage = %q, want beforeTonemap", cp.Stage)
	}
	if cp.ShaderBackend != "selena" {
		t.Errorf("ShaderBackend = %q, want selena", cp.ShaderBackend)
	}
	if !strings.Contains(cp.FragmentWGSL, "fragmentMain") {
		t.Errorf("FragmentWGSL missing fragmentMain")
	}
	if got := cp.Uniforms["strength"]; got != float32(0.5) {
		t.Errorf("strength uniform = %v, want float32(0.5)", got)
	}
	// legacyProps must carry kind "customPost"
	props := cp.legacyProps()
	if props["kind"] != "customPost" {
		t.Errorf("legacyProps kind = %v, want customPost", props["kind"])
	}
}

func TestCustomPostIRMarshalJSON(t *testing.T) {
	ir := CustomPostIR{
		Name:          "Lens",
		Stage:         "beforeTonemap",
		FragmentWGSL:  "fn fragmentMain() {}",
		ShaderBackend: "selena",
	}
	b, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got["kind"] != "customPost" {
		t.Errorf("kind = %v, want customPost", got["kind"])
	}
	if got["name"] != "Lens" {
		t.Errorf("name = %v, want Lens", got["name"])
	}
}

func TestCustomPostDOMRegionsIRLowering(t *testing.T) {
	mat := &CustomMaterial{FragmentWGSL: "fn fragmentMain() {}"}
	pfx := PostFX{Effects: []PostEffect{CustomPost{
		Name:     "Glass",
		Material: mat,
		DOMRegions: CustomPostDOMRegions{
			Selector: " .glass-card ",
			Max:      32,
			Uniforms: DOMRegionUniforms{
				Count:  "uRegionCount",
				Aspect: "bad uniform",
				Rect:   "uRegion%dRect",
				Meta:   "uRegionMeta",
			},
			Bounds: CustomPostDOMRegionBounds{
				Mode:      CustomPostDOMRegionBoundsUnion,
				PaddingPx: 96,
			},
		},
	}}}
	irs := pfx.sceneIR()
	if len(irs) != 1 {
		t.Fatalf("got %d IRs, want 1", len(irs))
	}
	cp, ok := irs[0].(CustomPostIR)
	if !ok {
		t.Fatalf("irs[0] = %T, want CustomPostIR", irs[0])
	}
	if cp.DOMRegions == nil {
		t.Fatal("DOMRegions = nil")
	}
	if cp.DOMRegions.Selector != ".glass-card" {
		t.Errorf("Selector = %q, want .glass-card", cp.DOMRegions.Selector)
	}
	if cp.DOMRegions.Max != 16 {
		t.Errorf("Max = %d, want hard cap 16", cp.DOMRegions.Max)
	}
	if cp.DOMRegions.Uniforms.Count != "uRegionCount" {
		t.Errorf("Count uniform = %q", cp.DOMRegions.Uniforms.Count)
	}
	if cp.DOMRegions.Uniforms.Aspect != "regionAspect" {
		t.Errorf("Aspect uniform = %q, want fallback", cp.DOMRegions.Uniforms.Aspect)
	}
	if cp.DOMRegions.Uniforms.Rect != "uRegion%dRect" {
		t.Errorf("Rect uniform = %q", cp.DOMRegions.Uniforms.Rect)
	}
	if cp.DOMRegions.Uniforms.Meta != "region%dMeta" {
		t.Errorf("Meta uniform = %q, want fallback", cp.DOMRegions.Uniforms.Meta)
	}
	if cp.DOMRegions.Bounds == nil {
		t.Fatal("Bounds = nil")
	}
	if cp.DOMRegions.Bounds.Mode != "union" {
		t.Errorf("Bounds.Mode = %q, want union", cp.DOMRegions.Bounds.Mode)
	}
	if cp.DOMRegions.Bounds.PaddingPx != 96 {
		t.Errorf("Bounds.PaddingPx = %v, want 96", cp.DOMRegions.Bounds.PaddingPx)
	}
}

func TestCustomPostDOMRegionsJSONDefaults(t *testing.T) {
	mat := &CustomMaterial{FragmentWGSL: "fn fragmentMain() {}"}
	pfx := PostFX{Effects: []PostEffect{CustomPost{
		Name:     "Glass",
		Material: mat,
		DOMRegions: CustomPostDOMRegions{
			Selector: "[data-glass]",
		},
	}}}
	cp := pfx.sceneIR()[0].(CustomPostIR)
	b, err := json.Marshal(cp)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	rawDOM, ok := got["domRegions"].(map[string]any)
	if !ok {
		t.Fatalf("domRegions = %T", got["domRegions"])
	}
	if rawDOM["selector"] != "[data-glass]" {
		t.Errorf("selector = %v", rawDOM["selector"])
	}
	if rawDOM["max"] != float64(8) {
		t.Errorf("max = %v, want 8", rawDOM["max"])
	}
	if _, ok := rawDOM["bounds"]; ok {
		t.Fatalf("bounds present for zero-value bounds: %#v", rawDOM["bounds"])
	}
	rawUniforms, ok := rawDOM["uniforms"].(map[string]any)
	if !ok {
		t.Fatalf("uniforms = %T", rawDOM["uniforms"])
	}
	if rawUniforms["rect"] != "region%dRect" || rawUniforms["meta"] != "region%dMeta" {
		t.Errorf("uniforms = %#v", rawUniforms)
	}
}

func TestCustomPostDOMRegionBoundsClamp(t *testing.T) {
	mat := &CustomMaterial{FragmentWGSL: "fn fragmentMain() {}"}
	pfx := PostFX{Effects: []PostEffect{CustomPost{
		Name:     "Glass",
		Material: mat,
		DOMRegions: CustomPostDOMRegions{
			Selector: "[data-glass]",
			Bounds: CustomPostDOMRegionBounds{
				Mode:      CustomPostDOMRegionBoundsUnion,
				PaddingPx: 4096,
			},
		},
	}}}
	cp := pfx.sceneIR()[0].(CustomPostIR)
	if cp.DOMRegions == nil || cp.DOMRegions.Bounds == nil {
		t.Fatal("Bounds = nil")
	}
	if cp.DOMRegions.Bounds.PaddingPx != 2048 {
		t.Errorf("PaddingPx = %v, want 2048", cp.DOMRegions.Bounds.PaddingPx)
	}
}

func TestCustomPostDOMRegionsEmptySelectorSkipped(t *testing.T) {
	mat := &CustomMaterial{FragmentWGSL: "fn fragmentMain() {}"}
	pfx := PostFX{Effects: []PostEffect{CustomPost{
		Name:       "Glass",
		Material:   mat,
		DOMRegions: CustomPostDOMRegions{Selector: "   "},
	}}}
	cp := pfx.sceneIR()[0].(CustomPostIR)
	if cp.DOMRegions != nil {
		t.Fatalf("DOMRegions = %#v, want nil", cp.DOMRegions)
	}
}

func TestCustomPostNilMaterialIsSkipped(t *testing.T) {
	pfx := PostFX{Effects: []PostEffect{
		CustomPost{Name: "NilMat", Material: nil},
		Tonemap{},
	}}
	irs := pfx.sceneIR()
	if len(irs) != 1 {
		t.Fatalf("got %d IRs, want 1 (nil material should be skipped)", len(irs))
	}
	if _, ok := irs[0].(TonemapIR); !ok {
		t.Errorf("irs[0] = %T, want TonemapIR", irs[0])
	}
}

func TestCustomPostStageDefaultsToBeforeTonemap(t *testing.T) {
	mat := &CustomMaterial{FragmentWGSL: "fn fragmentMain() {}"}
	pfx := PostFX{Effects: []PostEffect{CustomPost{Name: "X", Material: mat}}}
	irs := pfx.sceneIR()
	if len(irs) != 1 {
		t.Fatalf("got %d IRs, want 1", len(irs))
	}
	cp, ok := irs[0].(CustomPostIR)
	if !ok {
		t.Fatalf("irs[0] = %T, want CustomPostIR", irs[0])
	}
	if cp.Stage != "beforeTonemap" {
		t.Errorf("Stage = %q, want beforeTonemap (default)", cp.Stage)
	}
}

func TestPropsPostFXRoundTrip(t *testing.T) {
	p := Props{
		PostFX: PostFX{Effects: []PostEffect{
			Bloom{Threshold: 0.7, Strength: 0.6, Radius: 12},
			Tonemap{Mode: TonemapACES, Exposure: 1.1},
		}},
	}
	ir := p.SceneIR()
	if len(ir.PostEffects) != 2 {
		t.Fatalf("ir.PostEffects len = %d, want 2", len(ir.PostEffects))
	}

	bundle := ir.legacyProps()
	rawList, ok := bundle["postEffects"].([]map[string]any)
	if !ok {
		t.Fatalf("bundle.postEffects type = %T, want []map[string]any", bundle["postEffects"])
	}
	if len(rawList) != 2 {
		t.Fatalf("postEffects len = %d, want 2", len(rawList))
	}
	if rawList[0]["kind"] != "bloom" {
		t.Errorf(`postEffects[0].kind = %v, want "bloom"`, rawList[0]["kind"])
	}
	if rawList[1]["kind"] != "toneMapping" {
		t.Errorf(`postEffects[1].kind = %v, want "toneMapping"`, rawList[1]["kind"])
	}
}

func TestPropsNoPostFXEmitsNothing(t *testing.T) {
	p := Props{} // no PostFX
	ir := p.SceneIR()
	if len(ir.PostEffects) != 0 {
		t.Errorf("empty PostFX should produce empty PostEffects, got %d", len(ir.PostEffects))
	}
	bundle := ir.legacyProps()
	if bundle == nil {
		return // empty scene, no bundle, also fine
	}
	if _, exists := bundle["postEffects"]; exists {
		t.Errorf("empty PostFX should not emit postEffects key in bundle")
	}
}

func TestEnvironmentTonemapMigrationSynthesizesEffect(t *testing.T) {
	// A scene that uses the legacy Environment.ToneMapping path with NO
	// explicit PostFX.Effects should get a synthesized Tonemap effect at
	// compile time so the post-processor takes over from the inline shader.
	p := Props{
		Environment: Environment{
			ToneMapping: "aces",
			Exposure:    1.2,
		},
	}
	ir := p.SceneIR()
	if len(ir.PostEffects) != 1 {
		t.Fatalf("expected 1 synthesized PostEffect, got %d", len(ir.PostEffects))
	}
	tm, ok := ir.PostEffects[0].(TonemapIR)
	if !ok {
		t.Fatalf("synthesized effect type = %T, want TonemapIR", ir.PostEffects[0])
	}
	if tm.Mode != "aces" {
		t.Errorf("synthesized Mode = %q, want aces", tm.Mode)
	}
	if tm.Exposure != 1.2 {
		t.Errorf("synthesized Exposure = %v, want 1.2", tm.Exposure)
	}
}

func TestEnvironmentTonemapMigrationRespectsExplicitTonemap(t *testing.T) {
	// If the user already declared a Tonemap effect, don't synthesize a
	// second one — the explicit declaration wins.
	p := Props{
		Environment: Environment{
			ToneMapping: "aces",
			Exposure:    1.2,
		},
		PostFX: PostFX{Effects: []PostEffect{
			Tonemap{Mode: TonemapACES, Exposure: 0.7}, // user override
		}},
	}
	ir := p.SceneIR()
	if len(ir.PostEffects) != 1 {
		t.Fatalf("expected 1 PostEffect, got %d", len(ir.PostEffects))
	}
	tm := ir.PostEffects[0].(TonemapIR)
	// Float32 → float64 widens with precision drift; compare with tolerance.
	if diff := tm.Exposure - 0.7; diff < -1e-6 || diff > 1e-6 {
		t.Errorf("explicit Tonemap should have won, Exposure = %v want ~0.7", tm.Exposure)
	}
}

func TestEnvironmentTonemapMigrationNoOpWhenEmpty(t *testing.T) {
	// No legacy field set, no explicit PostFX → no PostEffects.
	p := Props{}
	ir := p.SceneIR()
	if len(ir.PostEffects) != 0 {
		t.Errorf("expected 0 PostEffects, got %d", len(ir.PostEffects))
	}
}

func TestPostFXMaxPixelsConstants(t *testing.T) {
	// Assertions use hardcoded pixel counts so this test would catch an
	// accidental edit to the constant expressions themselves.
	if PostFXMaxPixels540p != 518400 {
		t.Errorf("PostFXMaxPixels540p = %d, want 518400", PostFXMaxPixels540p)
	}
	if PostFXMaxPixels720p != 921600 {
		t.Errorf("PostFXMaxPixels720p = %d, want 921600", PostFXMaxPixels720p)
	}
	if PostFXMaxPixels1080p != 2073600 {
		t.Errorf("PostFXMaxPixels1080p = %d, want 2073600", PostFXMaxPixels1080p)
	}
	if PostFXMaxPixels1440p != 3686400 {
		t.Errorf("PostFXMaxPixels1440p = %d, want 3686400", PostFXMaxPixels1440p)
	}
	if PostFXMaxPixels4K != 8294400 {
		t.Errorf("PostFXMaxPixels4K = %d, want 8294400", PostFXMaxPixels4K)
	}
	if PostFXMaxPixelsUnbounded != 1073741824 {
		t.Errorf("PostFXMaxPixelsUnbounded = %d, want 1073741824 (1<<30)", PostFXMaxPixelsUnbounded)
	}
}

func TestPostFXResolveMaxPixels(t *testing.T) {
	tests := []struct {
		name string
		in   int
		want int
	}{
		{"zero maps to 1080p default", 0, PostFXMaxPixels1080p},
		{"negative maps to 1080p default", -1, PostFXMaxPixels1080p},
		{"large negative maps to 1080p default", -999_999, PostFXMaxPixels1080p},
		{"positive passes through", PostFXMaxPixels720p, PostFXMaxPixels720p},
		{"unbounded passes through", PostFXMaxPixelsUnbounded, PostFXMaxPixelsUnbounded},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := PostFX{MaxPixels: tc.in}.resolveMaxPixels()
			if got != tc.want {
				t.Errorf("resolveMaxPixels(%d) = %d, want %d", tc.in, got, tc.want)
			}
		})
	}
}

func TestBloomScaleIRRoundTrip(t *testing.T) {
	ir := BloomIR{Threshold: 0.5, Strength: 0.6, Radius: 4.0, Scale: 0.25}
	props := ir.legacyProps()
	got, ok := props["scale"]
	if !ok {
		t.Fatalf("expected scale key in IR, got %v", props)
	}
	if got != 0.25 {
		t.Errorf("scale = %v, want 0.25", got)
	}
}

func TestBloomScaleClampingDropsOutOfRange(t *testing.T) {
	tests := []struct {
		name  string
		scale float64
	}{
		{"zero dropped", 0},
		{"negative dropped", -0.5},
		{"greater than one dropped", 1.5},
		{"large dropped", 100},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ir := BloomIR{Threshold: 0.5, Strength: 0.6, Radius: 4.0, Scale: tc.scale}
			props := ir.legacyProps()
			if _, ok := props["scale"]; ok {
				t.Errorf("expected scale to be absent for Scale=%v, got props=%v", tc.scale, props)
			}
		})
	}
}

func TestBloomScalePassesThroughSceneIR(t *testing.T) {
	pfx := PostFX{
		Effects: []PostEffect{
			Bloom{Threshold: 0.5, Strength: 0.6, Radius: 4.0, Scale: 0.3},
		},
	}
	effects := pfx.sceneIR()
	if len(effects) != 1 {
		t.Fatalf("expected 1 effect, got %d", len(effects))
	}
	bloom, ok := effects[0].(BloomIR)
	if !ok {
		t.Fatalf("expected BloomIR, got %T", effects[0])
	}
	// Float32 → float64 widens with precision drift; compare with tolerance.
	if diff := bloom.Scale - 0.3; diff < -1e-6 || diff > 1e-6 {
		t.Errorf("bloom.Scale = %v, want ~0.3", bloom.Scale)
	}
}

func TestPostFXMaxPixelsIRExplicit(t *testing.T) {
	props := Props{
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixels720p,
			Effects: []PostEffect{
				Bloom{Threshold: 0.7},
			},
		},
	}
	ir := props.SceneIR()
	if ir.PostFXMaxPixels != PostFXMaxPixels720p {
		t.Errorf("PostFXMaxPixels = %d, want %d", ir.PostFXMaxPixels, PostFXMaxPixels720p)
	}
	bag := ir.legacyProps()
	got, ok := bag["postFXMaxPixels"]
	if !ok {
		t.Fatalf("expected postFXMaxPixels in legacy props, got %v", bag)
	}
	if got != PostFXMaxPixels720p {
		t.Errorf("legacy postFXMaxPixels = %v, want %d", got, PostFXMaxPixels720p)
	}
}

func TestPropsDeferPostFXRoundTrip(t *testing.T) {
	props := Props{
		DeferPostFX:        Bool(true),
		DeferPostFXDelayMS: 900,
		PostFX: PostFX{
			Effects: []PostEffect{
				Bloom{Threshold: 0.7},
			},
		},
	}
	legacy := props.LegacyProps()
	if legacy["deferPostFX"] != true {
		t.Fatalf("deferPostFX = %v, want true", legacy["deferPostFX"])
	}
	if legacy["deferPostFXDelayMS"] != 900 {
		t.Fatalf("deferPostFXDelayMS = %v, want 900", legacy["deferPostFXDelayMS"])
	}
}

func TestPropsAdaptiveQualityRoundTrip(t *testing.T) {
	props := Props{
		MaxDevicePixelRatio:   1.5,
		MinDevicePixelRatio:   1.0,
		AdaptiveQuality:       Bool(true),
		AdaptiveTargetFrameMS: 17.5,
		AdaptiveWarmupFrames:  18,
		AdaptivePostFX:        Bool(true),
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixels720p,
			Effects: []PostEffect{
				Bloom{Threshold: 0.8, Strength: 0.4},
			},
		},
	}

	legacy := props.LegacyProps()
	if legacy["maxDevicePixelRatio"] != 1.5 {
		t.Fatalf("maxDevicePixelRatio = %v, want 1.5", legacy["maxDevicePixelRatio"])
	}
	if legacy["minDevicePixelRatio"] != 1.0 {
		t.Fatalf("minDevicePixelRatio = %v, want 1.0", legacy["minDevicePixelRatio"])
	}
	if legacy["adaptiveQuality"] != true {
		t.Fatalf("adaptiveQuality = %v, want true", legacy["adaptiveQuality"])
	}
	if legacy["adaptiveTargetFrameMS"] != 17.5 {
		t.Fatalf("adaptiveTargetFrameMS = %v, want 17.5", legacy["adaptiveTargetFrameMS"])
	}
	if legacy["adaptiveWarmupFrames"] != 18 {
		t.Fatalf("adaptiveWarmupFrames = %v, want 18", legacy["adaptiveWarmupFrames"])
	}
	if legacy["adaptivePostFX"] != true {
		t.Fatalf("adaptivePostFX = %v, want true", legacy["adaptivePostFX"])
	}
}

func TestPostFXMaxPixelsIRDefault(t *testing.T) {
	props := Props{
		PostFX: PostFX{
			Effects: []PostEffect{Bloom{Threshold: 0.7}},
		},
	}
	ir := props.SceneIR()
	if ir.PostFXMaxPixels != PostFXMaxPixels1080p {
		t.Errorf("default PostFXMaxPixels = %d, want %d (1080p)", ir.PostFXMaxPixels, PostFXMaxPixels1080p)
	}
	bag := ir.legacyProps()
	got, ok := bag["postFXMaxPixels"]
	if !ok {
		t.Fatalf("expected postFXMaxPixels in legacy props (default), got %v", bag)
	}
	if got != PostFXMaxPixels1080p {
		t.Errorf("legacy default = %v, want %d", got, PostFXMaxPixels1080p)
	}
}

func TestPostFXMaxPixelsIRUnbounded(t *testing.T) {
	props := Props{
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixelsUnbounded,
			Effects:   []PostEffect{Bloom{Threshold: 0.7}},
		},
	}
	ir := props.SceneIR()
	if ir.PostFXMaxPixels != PostFXMaxPixelsUnbounded {
		t.Errorf("unbounded PostFXMaxPixels = %d, want %d", ir.PostFXMaxPixels, PostFXMaxPixelsUnbounded)
	}
}

func TestPostFXMaxPixelsNotEmittedWhenNoEffects(t *testing.T) {
	props := Props{
		// Environment explicitly zero so migrateEnvironmentTonemap does NOT
		// synthesize a legacy tonemap — otherwise this test would accidentally
		// fall through the legacy-migration path and the effects slice would
		// become non-empty.
		Environment: Environment{},
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixels720p,
			// no Effects
		},
	}
	ir := props.SceneIR()
	bag := ir.legacyProps()
	if _, ok := bag["postFXMaxPixels"]; ok {
		t.Errorf("postFXMaxPixels should not be emitted when no effects, got %v", bag)
	}
	if _, ok := bag["postEffects"]; ok {
		t.Errorf("postEffects should not be emitted when empty, got %v", bag)
	}
}

func TestPostFXMaxPixelsEmittedWithLegacyTonemapMigration(t *testing.T) {
	// A scene with a legacy Environment.ToneMapping but NO explicit
	// PostFX.Effects should still get the cap emitted, because
	// migrateEnvironmentTonemap synthesizes a tonemap effect, making
	// len(ir.PostEffects) > 0 and triggering emission.
	props := Props{
		Environment: Environment{ToneMapping: "aces"},
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixels720p,
		},
	}
	ir := props.SceneIR()
	// The synthesis IS the precondition this test exists to check, so its absence
	// must fail. Skipping on it made the test disappear in exactly the case worth
	// catching: a migration that stopped running would take the emission check
	// below with it, and the suite would still report green.
	if len(ir.PostEffects) == 0 {
		t.Fatalf("migrateEnvironmentTonemap synthesized no effect from Environment.ToneMapping=%q, "+
			"so ir.PostEffects is empty. The whole legacy path rests on that synthesis: without it "+
			"a scene authored against the old Environment field silently loses both its tone mapping "+
			"and its resolution cap.", props.Environment.ToneMapping)
	}
	bag := ir.legacyProps()
	got, ok := bag["postFXMaxPixels"]
	if !ok {
		t.Fatalf("expected postFXMaxPixels in legacy props (legacy tonemap path), got %v", bag)
	}
	if got != PostFXMaxPixels720p {
		t.Errorf("legacy path postFXMaxPixels = %v, want %d", got, PostFXMaxPixels720p)
	}
}

func TestCompressorSkipsPostFXFields(t *testing.T) {
	// Regression: the scene compressor walks Points, InstancedMeshes, and
	// Animations — it must not touch PostFX IR fields. This test builds a
	// scene with compression enabled and verifies PostFXMaxPixels round-trips
	// unchanged through Props.SceneIR().
	props := Props{
		PostFX: PostFX{
			MaxPixels: PostFXMaxPixels720p,
			Effects:   []PostEffect{Bloom{Threshold: 0.7}},
		},
		Compression: &Compression{BitWidth: 8},
	}
	ir := props.SceneIR()
	if ir.PostFXMaxPixels != PostFXMaxPixels720p {
		t.Errorf("PostFXMaxPixels altered by compressor: got %d, want %d",
			ir.PostFXMaxPixels, PostFXMaxPixels720p)
	}
	bag := ir.legacyProps()
	if got := bag["postFXMaxPixels"]; got != PostFXMaxPixels720p {
		t.Errorf("legacy props postFXMaxPixels after compression = %v, want %d",
			got, PostFXMaxPixels720p)
	}
}

func TestBloomModeIR(t *testing.T) {
	for _, mode := range []string{"", "mip", "unknown"} {
		t.Run(mode, func(t *testing.T) {
			irs := (PostFX{Effects: []PostEffect{Bloom{Mode: mode}}}).sceneIR()
			ir := irs[0].(BloomIR)
			data, err := json.Marshal(ir)
			if err != nil {
				t.Fatal(err)
			}
			var props map[string]any
			if err := json.Unmarshal(data, &props); err != nil {
				t.Fatal(err)
			}
			if mode == "mip" {
				if props["mode"] != "mip" || ir.legacyProps()["mode"] != "mip" {
					t.Fatalf("missing mip mode: %s", data)
				}
			} else if _, ok := props["mode"]; ok {
				t.Fatalf("unexpected mode: %s", data)
			}
			var roundTrip BloomIR
			if err := json.Unmarshal(data, &roundTrip); err != nil {
				t.Fatal(err)
			}
			want := ""
			if mode == "mip" {
				want = mode
			}
			if ir.Mode != want {
				t.Fatalf("lowered mode = %q, want %q", ir.Mode, want)
			}
			if _, ok := ir.legacyProps()["mode"]; ok != (mode == "mip") {
				t.Fatalf("legacy props retained unsupported mode %q", mode)
			}
			if roundTrip.Mode != want {
				t.Fatalf("mode = %q, want %q", roundTrip.Mode, want)
			}
			if mode != "mip" {
				legacy, _ := json.Marshal(BloomIR{})
				if string(data) != string(legacy) {
					t.Fatalf("legacy wire changed: %s", data)
				}
			}
		})
	}
	var ir BloomIR
	if err := json.Unmarshal([]byte(`{"kind":"bloom","mode":"unknown"}`), &ir); err != nil {
		t.Fatal(err)
	}
	if ir.Mode != "" {
		t.Fatalf("unknown mode retained: %q", ir.Mode)
	}
}

// GOSX-02: thin field lines under oblique minification average down to a
// subpixel luma step. ThinLineSMAA must keep such a line inside the edge
// pass (threshold 0.05, the former classic 0.1 default lowered) and must
// not truncate the along-edge walk at the former 16 steps on long
// receding lines.
func TestThinLineSMAAKeepsSubpixelThinLinesInEdgePass(t *testing.T) {
	ir := ThinLineSMAA().lower()
	if ir.Threshold != float64(float32(0.05)) {
		t.Fatalf("ThinLineSMAA threshold = %v, want 0.05 (subpixel thin-line coverage)", ir.Threshold)
	}
	if ir.MaxSearchSteps != 32 {
		t.Fatalf("ThinLineSMAA max search steps = %v, want 32 (documented cap)", ir.MaxSearchSteps)
	}
	if ir.CornerRounding != 0.25 {
		t.Fatalf("ThinLineSMAA corner rounding = %v, want 0.25 (unchanged; sharp yard numerals)", ir.CornerRounding)
	}
	// Coverage model for the acceptance repro: a white painted line over turf
	// spans roughly 0.55 luma. At 12% pixel coverage (a line well under one
	// pixel wide in the middle distance) the averaged step is ~0.066: below
	// the former classic 0.1 threshold (dropout/shimmer as coverage oscillates
	// across a pan) and above the 0.05 default (line stays detected).
	const lineContrast = 0.55
	stepAt := func(coverage float64) float64 { return coverage * lineContrast }
	if stepAt(0.12) >= 0.1 {
		t.Fatalf("test premise broken: 12%% coverage step %v should miss the former classic 0.1 threshold", stepAt(0.12))
	}
	if stepAt(0.12) < ir.Threshold {
		t.Fatalf("12%%-coverage thin line step %v would still miss preset threshold %v", stepAt(0.12), ir.Threshold)
	}
	// High-contrast text/numeral edges sit far above both thresholds, so the
	// preset does not change which text edges are detected.
	if stepAt(1.0) < 2*ir.Threshold {
		t.Fatalf("full-coverage text edge step %v unexpectedly near threshold %v", stepAt(1.0), ir.Threshold)
	}
	// The zero value now takes the same thin-line defaults (0.05 / 32), so a
	// bare SMAA{} cannot drop oblique field lines either.
	if classic := (SMAA{}).lower(); classic.Threshold != 0.05 || classic.MaxSearchSteps != 32 {
		t.Fatalf("SMAA zero-value defaults changed: %+v, want threshold 0.05 / steps 32", classic)
	}
}

func TestThinLineSMAAEmittedExplicitlyInLegacyProps(t *testing.T) {
	// Go lowering always emits every field, so the runtime never falls back
	// to its own built-in defaults on the Go path.
	ir := ThinLineSMAA().lower()
	props := ir.legacyProps()
	if props["kind"] != PostEffectKindSMAA {
		t.Fatalf("kind = %v, want %q", props["kind"], PostEffectKindSMAA)
	}
	if props["threshold"] != float64(float32(0.05)) || props["maxSearchSteps"] != 32 || props["cornerRounding"] != 0.25 {
		t.Fatalf("legacy props = %v, want threshold 0.05 / maxSearchSteps 32 / cornerRounding 0.25", props)
	}
	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["threshold"] != float64(float32(0.05)) || decoded["maxSearchSteps"] != float64(32) {
		t.Fatalf("marshaled SMAA IR = %s, want preset threshold/steps present", raw)
	}
}

func TestSMAAExplicitValuesStillClampToDocumentedRanges(t *testing.T) {
	cases := []struct {
		name string
		in   SMAA
		want SMAAIR
	}{
		{"explicit passthrough", SMAA{Threshold: 0.0625, MaxSearchSteps: 24, CornerRounding: 0.5}, SMAAIR{Threshold: 0.0625, MaxSearchSteps: 24, CornerRounding: 0.5}},
		{"below-range clamps up", SMAA{Threshold: 0.001, MaxSearchSteps: 1}, SMAAIR{Threshold: float64(float32(0.02)), MaxSearchSteps: 4, CornerRounding: 0.25}},
		{"above-range clamps down", SMAA{Threshold: 0.9, MaxSearchSteps: 99, CornerRounding: 3}, SMAAIR{Threshold: float64(float32(0.5)), MaxSearchSteps: 32, CornerRounding: 1}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.in.lower(); got != tc.want {
				t.Fatalf("lower() = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// GOSX-02 (specular-AA half): under oblique minification the geometric normal
// is interpolated across a stretched footprint. SelenaSpecularAASource must
// normalize before taking derivatives (so interpolated-length drift does not
// pollute the Toksvig variance kernel) and must return the clamped authored
// roughness on the zero-kernel path (never the raw, possibly out-of-range
// perceptualRoughness).
func TestSelenaSpecularAANormalizesBeforeDerivatives(t *testing.T) {
	src := SelenaSpecularAASource
	norm := strings.Index(src, "normalize(normalWorld)")
	dx := strings.Index(src, "dpdx(")
	dy := strings.Index(src, "dpdy(")
	if norm < 0 || dx < 0 || dy < 0 {
		t.Fatalf("specular AA source missing normalize/dpdx/dpdy:\n%s", src)
	}
	if !(norm < dx && norm < dy) {
		t.Fatalf("normal must be normalized before derivatives are taken:\n%s", src)
	}
	if !strings.Contains(src, "dpdx(n)") || !strings.Contains(src, "dpdy(n)") {
		t.Fatalf("derivatives must be taken of the normalized normal n:\n%s", src)
	}
}

func TestSelenaSpecularAAZeroKernelReturnsClampedRoughness(t *testing.T) {
	src := SelenaSpecularAASource
	if strings.Contains(src, ": perceptualRoughness") {
		t.Fatalf("zero-kernel path returns raw perceptualRoughness (unclamped):\n%s", src)
	}
	if !strings.Contains(src, ": r") {
		t.Fatalf("zero-kernel path must return clamped r:\n%s", src)
	}
	if !strings.Contains(src, "clamp(perceptualRoughness, 0.0, 1.0)") {
		t.Fatalf("authored roughness must be clamped once into r:\n%s", src)
	}
	if !strings.Contains(src, "min(r * r * r * r + kernel, 1.0)") {
		t.Fatalf("filtered roughness must stay bounded by perceptual fourth power + kernel:\n%s", src)
	}
}
