//go:build !js || !wasm

package bundle

import (
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

func unitBox(id string) engine.RenderInstancedMesh {
	return engine.RenderInstancedMesh{
		ID: id, Kind: "box", Width: 1, Height: 1, Depth: 1, InstanceCount: 1,
		Transforms: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1},
	}
}

// unsupportedCases sets one unsupported feature at a time. The key is the end of
// the diagnostic code.
var unsupportedCases = map[string]struct {
	target string
	bundle engine.RenderBundle
}{
	"light-shadow": {"a", engine.RenderBundle{Lights: append(
		slices.Repeat([]engine.RenderLight{{Kind: "point", CastShadow: true}}, 10), engine.RenderLight{ID: "a", Kind: "point", CastShadow: true})}},
	"points":              {"a", engine.RenderBundle{Points: []engine.RenderPoints{{ID: "a", Count: 2, Positions: []float64{0, 0, 0}}}}},
	"point-shader":        {"a", engine.RenderBundle{Points: []engine.RenderPoints{{ID: "a", Count: 1, Positions: []float64{0, 0, 0}, CustomFragmentWGSL: "x"}}}},
	"geometry":            {"a", engine.RenderBundle{InstancedMeshes: []engine.RenderInstancedMesh{{ID: "a", Kind: "gltf-mesh"}}}},
	"mesh-stream":         {"a", engine.RenderBundle{MeshObjects: []engine.RenderObject{{ID: "a", VertexCount: 3}}}},
	"instance-attributes": {"a", engine.RenderBundle{InstancedMeshes: []engine.RenderInstancedMesh{{ID: "a", Kind: "box", Attributes: map[string][]float64{"heat": {1}}}}}},
	"animation": {"a", engine.RenderBundle{Animations: []engine.RenderAnimation{{
		Channels: []engine.RenderAnimationChannel{{TargetID: "a", Property: "weights"}}}}}},
	"screen-lines":       {"", engine.RenderBundle{Lines: []engine.RenderLine{{}}}},
	"html":               {"a", engine.RenderBundle{HTML: []engine.RenderHTML{{ID: "a"}}}},
	"material-kind":      {"a", engine.RenderBundle{Materials: []engine.RenderMaterial{{Key: "a", Kind: "line-dashed"}}}},
	"unlit-tone-mapping": {"a", engine.RenderBundle{Environment: engine.RenderEnvironment{ToneMapping: "agx"}, Materials: []engine.RenderMaterial{{Key: "a", Unlit: true}}}},
	"particle-kernel":    {"a", engine.RenderBundle{ComputeParticles: []engine.RenderComputeParticles{{ID: "a", ComputeWGSL: "x"}}}},
	"particle-emitter":   {"a", engine.RenderBundle{ComputeParticles: []engine.RenderComputeParticles{{ID: "a", Emitter: engine.RenderParticleEmitter{Kind: "spiral"}}}}},
	"particle-blend":     {"a", engine.RenderBundle{ComputeParticles: []engine.RenderComputeParticles{{ID: "a", Material: engine.RenderParticleMaterial{BlendMode: "alpha"}}}}},
	"particle-fog":       {"a", engine.RenderBundle{Environment: engine.RenderEnvironment{FogDensity: 0.1}, ComputeParticles: []engine.RenderComputeParticles{{ID: "a"}}}},
	"particle-force":     {"a", engine.RenderBundle{ComputeParticles: []engine.RenderComputeParticles{{ID: "a", Forces: []engine.RenderParticleForce{{Kind: "tide"}}}}}},
}

func TestUnsupportedDiagnosticsNamesEachFeature(t *testing.T) {
	for feature, tc := range unsupportedCases {
		notes := UnsupportedDiagnostics(tc.bundle)
		if len(notes) != 1 || notes[0].Code != "scene.native.unsupported_"+feature || notes[0].Target != tc.target || notes[0].Message == "" {
			t.Errorf("%s: diagnostics = %+v, want one that names %q", feature, notes, tc.target)
		}
	}
	plain := engine.RenderBundle{
		Environment:      engine.RenderEnvironment{FogColor: "#ffffff"},
		Lights:           []engine.RenderLight{{Kind: "directional", DirectionY: -1, CastShadow: true}, {Kind: "point", CastShadow: true}, {Kind: "spot", CastShadow: true}, {Kind: "rect-area", Width: 1, Height: 1}},
		Materials:        []engine.RenderMaterial{{Kind: "standard", BlendMode: "alpha"}, {Unlit: true}, {Kind: "glow"}, {BlendMode: "additive"}},
		InstancedMeshes:  []engine.RenderInstancedMesh{unitBox("box")},
		ComputeParticles: []engine.RenderComputeParticles{{Emitter: engine.RenderParticleEmitter{Kind: "point"}, Forces: []engine.RenderParticleForce{{Kind: "gravity"}}}},
		Sprites:          []engine.RenderSprite{{ID: "flag", Src: "/flag.png"}},
		Points:           []engine.RenderPoints{{Count: 1, Positions: []float64{0, 0, 0}}},
		Animations:       []engine.RenderAnimation{{Channels: []engine.RenderAnimationChannel{{Property: "position"}}}},
	}
	if notes := UnsupportedDiagnostics(plain); len(notes) != 0 {
		t.Errorf("a bundle with drawn features only reports %+v", notes)
	}
}

// TestEveryRenderBundleFieldIsDrawnOrReported fails when RenderBundle or its
// RenderWorld gains a field. Draw the field or report it in appendUnsupportedDiagnostics, then list
// it here.
func TestEveryRenderBundleFieldIsDrawnOrReported(t *testing.T) {
	listed := strings.Fields(
		// Drawn, with the parts that are not drawn reported.
		"Background Camera Lights Environment Materials Objects InstancedMeshes Points Labels Sprites ComputeParticles Surfaces Passes " +
			"WorldPositions WorldColors WorldNormals WorldUVs Animations PostEffects " +
			// Reported when present.
			"Lines HTML MeshObjects " +
			// Vertex data of Lines, MeshObjects and Objects.
			"Positions Colors VertexCount WorldVertexCount WorldTangents WorldMeshPositions WorldMeshNormals " +
			"WorldMeshUVs WorldMeshColors WorldMeshVertexCount " +
			// Not part of the picture.
			"ObjectCount PostFXMaxPixels Diagnostics ShaderLib")
	world := strings.Fields("ClusteredLighting IBL Probes Sky Ocean Terrain Subsurface Wind")
	for kind, listed := range map[reflect.Type][]string{
		reflect.TypeFor[engine.RenderBundle](): listed,
		reflect.TypeFor[engine.RenderWorld]():  world,
	} {
		for i := range kind.NumField() {
			if !slices.Contains(listed, kind.Field(i).Name) {
				t.Errorf("%s.%s is neither drawn nor reported", kind.Name(), kind.Field(i).Name)
			}
		}
		if len(listed) != kind.NumField() {
			t.Errorf("the list has %d names and %s has %d fields", len(listed), kind.Name(), kind.NumField())
		}
	}
}

func TestStatsReportUnsupportedFeaturesOfTheLastFrame(t *testing.T) {
	r, err := New(Config{Device: newFakeDevice(), Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	b := engine.RenderBundle{
		InstancedMeshes: []engine.RenderInstancedMesh{unitBox("box")},
		Materials:       []engine.RenderMaterial{{Kind: "standard", Color: "#ffffff", Opacity: 1, Texture: "/missing/wood.png"}},
		HTML:            []engine.RenderHTML{{ID: "flag"}},
	}
	frame := func(b engine.RenderBundle) []string {
		t.Helper()
		if err := r.Frame(b, 32, 32, 0); err != nil {
			t.Fatal(err)
		}
		var codes []string
		for _, d := range r.Stats().Unsupported {
			codes = append(codes, d.Code+" "+d.Target)
		}
		return codes
	}
	want := []string{"scene.native.unsupported_html flag", "scene.native.texture_placeholder /missing/wood.png"}
	for range 2 { // The texture cache must not hide the placeholder later.
		if got := frame(b); !slices.Equal(got, want) {
			t.Fatalf("unsupported = %q, want %q", got, want)
		}
	}
	r.Stats().Unsupported[0].Code = "changed"
	if r.Stats().Unsupported[0].Code == "changed" {
		t.Error("Stats shares its slice with the renderer")
	}
	if err := r.RegisterRGBATexture("/missing/wood.png", []byte{255, 0, 0, 255}, 1, 1); err != nil {
		t.Fatal(err)
	}
	b.HTML = nil
	if got := frame(b); len(got) != 0 {
		t.Errorf("unsupported = %q after the host supplied the texture, want none", got)
	}
}

// TestEveryPostEffectKindRunsOrIsReported walks every effect of the scene
// package. An effect without a native pass used to vanish with no message.
func TestEveryPostEffectKindRunsOrIsReported(t *testing.T) {
	runs := []string{scene.PostEffectKindTonemap, scene.PostEffectKindBloom, scene.PostEffectKindVignette,
		scene.PostEffectKindColorGrade, scene.PostEffectKindSSAO, scene.PostEffectKindDOF, scene.PostEffectKindFXAA,
		scene.PostEffectKindTAA, scene.PostEffectKindSSR, scene.PostEffectKindGTAO, scene.PostEffectKindDecals, scene.PostEffectKindContactShadows, scene.PostEffectKindSMAA, scene.PostEffectKindGodRays, scene.PostEffectKindWBOIT, scene.PostEffectKindMotionBlur, scene.PostEffectKindSharpen, scene.PostEffectKindGrain}
	missing := []string{"notAnEffect", ""}
	for _, kind := range runs {
		if notes := PostEffectDiagnostics(engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: kind}}}); len(notes) != 0 {
			t.Errorf("%s runs and is reported: %+v", kind, notes)
		}
	}
	for _, kind := range missing {
		b := engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: kind}}}
		if len(resolveNativePostFXEffects(&b)) != 0 {
			t.Errorf("%s now has a native pass; move it to the first list", kind)
		}
		notes := PostEffectDiagnostics(b)
		if len(notes) != 1 || notes[0].Code != "scene.native.post_effect_unsupported" || notes[0].Target != kind {
			t.Errorf("%s: diagnostics = %+v, want one post_effect_unsupported", kind, notes)
		}
	}
	source, err := os.ReadFile("../../scene/postfx_ir.go")
	if err != nil {
		t.Fatal(err)
	}
	kinds := regexp.MustCompile(`(?m)^\tPostEffectKind\w+\s*= "(\w+)"`).FindAllStringSubmatch(string(source), -1)
	if len(kinds) < 19 {
		t.Fatalf("found %d post effect kinds in the scene package, want at least 19", len(kinds))
	}
	for _, match := range kinds {
		kind := match[1]
		if kind != scene.PostEffectKindCustomPost && !slices.Contains(runs, kind) && !slices.Contains(missing, kind) {
			t.Errorf("post effect %s is in neither list", kind)
		}
	}
}

func TestRepeatedPostEffectIsReported(t *testing.T) {
	twice := func(kind string) []engine.RenderPostEffect {
		return []engine.RenderPostEffect{{Kind: kind, FragmentWGSL: "x"}, {Kind: kind, FragmentWGSL: "x"}}
	}
	for _, kind := range []string{"ssao", "dof", "ssr", "gtao", "decals", "contactShadows", "godRays", "smaa", "wboit", "motionBlur", "sharpen", "grain", "vignette", "colorGrade", "bloom", "toneMapping"} {
		notes := PostEffectDiagnostics(engine.RenderBundle{PostEffects: twice(kind)})
		if len(notes) != 1 || notes[0].Code != "scene.native.post_effect_repeated" {
			t.Errorf("two %s effects: diagnostics = %+v, want one post_effect_repeated", kind, notes)
		}
	}
	for _, note := range PostEffectDiagnostics(engine.RenderBundle{PostEffects: twice("customPost")}) {
		if note.Code == "scene.native.post_effect_repeated" {
			t.Error("custom passes may repeat, and one is reported as repeated")
		}
	}
	// A specular bloom is skipped, so the bloom after it still runs.
	notes := PostEffectDiagnostics(engine.RenderBundle{PostEffects: []engine.RenderPostEffect{{Kind: "bloom", Source: "specular"}, {Kind: "bloom"}}})
	if len(notes) != 1 || notes[0].Code != "scene.native.specular_bloom_unsupported" {
		t.Errorf("specular bloom before bloom: diagnostics = %+v", notes)
	}
}
