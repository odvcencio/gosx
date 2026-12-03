package lsp

import (
	"strings"
	"testing"
)

const testElioComputeSource = `struct Tile {
  width: u32;
  seed: u32;
}

@group(0) @binding(0) uniform tile: Tile;
@group(0) @binding(1) storage read_write heights: []f32;

@workgroup(8, 8) kernel bakeRelief(gid: global_invocation_id) {
  let w = tile.width;
  heights[gid.x] = f32(w);
}
`

const testSelenaMaterialSource = `material Glow {
    context {
        time : float
    }
    param tint : color = rgb(1.0, 0.5, 0.2)
    param gain : float = 1.0

    surface(geo) -> color {
        let n = normalize(geo.worldNormal)
        return tint * gain * (0.5 + 0.5 * sin(time) + max(n.y, 0.0))
    }
}
`

func hasCompletionLabel(items []CompletionItem, label string) bool {
	for _, it := range items {
		if it.Label == label {
			return true
		}
	}
	return false
}

func hasDiagMessage(diags []Diagnostic, substr string) bool {
	for _, d := range diags {
		if strings.Contains(d.Message, substr) {
			return true
		}
	}
	return false
}

func TestElioCompletionsHoverAndSemanticDiagnostics(t *testing.T) {
	// Clean file has zero diagnostics.
	if diags := AnalyzeCrossLanguage("compute/terrain.elio", []byte(testElioComputeSource)); len(diags) != 0 {
		t.Fatalf("expected clean .elio diagnostics, got %+v", diags)
	}

	// Dot completion on `tile.` offers struct fields.
	dotSrc := testElioComputeSource + "\nfn helper() { let x = tile. }\n"
	dotPos := testPositionIn(dotSrc, "tile. }", 5)
	dotItems := CompleteCrossLanguage("compute/terrain.elio", []byte(dotSrc), dotPos)
	if !hasCompletionLabel(dotItems, "width") || !hasCompletionLabel(dotItems, "seed") {
		t.Fatalf("expected Tile struct field completions, got %+v", dotItems)
	}

	// Attribute completion on `@`.
	atSrc := "@\n"
	atItems := CompleteCrossLanguage("compute/terrain.elio", []byte(atSrc), Position{Line: 0, Character: 1})
	if !hasCompletionLabel(atItems, "@group(0)") || !hasCompletionLabel(atItems, "@workgroup(8, 8)") {
		t.Fatalf("expected Elio @attribute completions, got %+v", atItems)
	}

	// Hover on binding, field, and kernel.
	bindPos := testPositionIn(testElioComputeSource, "heights[gid.x]", 2)
	bindHover := HoverCrossLanguage("compute/terrain.elio", []byte(testElioComputeSource), bindPos)
	if bindHover == nil || !strings.Contains(bindHover.Contents.Value, "@group(0) @binding(1)") {
		t.Fatalf("expected binding hover doc, got %+v", bindHover)
	}
	fieldPos := testPositionIn(testElioComputeSource, "tile.width", 6)
	fieldHover := HoverCrossLanguage("compute/terrain.elio", []byte(testElioComputeSource), fieldPos)
	if fieldHover == nil || !strings.Contains(fieldHover.Contents.Value, "Tile.width : u32") {
		t.Fatalf("expected struct field hover doc, got %+v", fieldHover)
	}

	// Semantic diagnostics: duplicate binding, oversized workgroup, unknown type, missing gid.
	brokenElio := `struct Tile {
  bad: unknownType;
}
@group(0) @binding(0) uniform tile: Tile;
@group(0) @binding(0) storage read_write dupSlot: []f32;
@workgroup(32, 32) kernel tooBig() {
}
`
	diags := AnalyzeCrossLanguage("compute/broken.elio", []byte(brokenElio))
	for _, want := range []string{"[ELIO1001]", "[ELIO1002]", "[ELIO1004]", "[ELIO1005]"} {
		if !hasDiagMessage(diags, want) {
			t.Fatalf("expected diagnostic %s in %+v", want, diags)
		}
	}
}

func TestSelenaSurfaceCompletionsHoverAndDiagnostics(t *testing.T) {
	if diags := AnalyzeCrossLanguage("shaders/glow.sel", []byte(testSelenaMaterialSource)); len(diags) != 0 {
		t.Fatalf("expected clean .sel diagnostics, got %+v", diags)
	}

	// geo. dot completion inside surface(geo).
	selDot := strings.Replace(testSelenaMaterialSource, "geo.worldNormal", "geo.world", 1)
	dotPos := testPositionIn(selDot, "geo.world)", 9)
	items := CompleteCrossLanguage("shaders/glow.sel", []byte(selDot), dotPos)
	if !hasCompletionLabel(items, "worldNormal") || !hasCompletionLabel(items, "worldPos") {
		t.Fatalf("expected geo.* surface completions, got %+v", items)
	}

	// Hover on surface keyword & worldNormal.
	surfPos := testPositionIn(testSelenaMaterialSource, "surface(geo)", 2)
	surfHover := HoverCrossLanguage("shaders/glow.sel", []byte(testSelenaMaterialSource), surfPos)
	if surfHover == nil || !strings.Contains(surfHover.Contents.Value, "surface") {
		t.Fatalf("expected surface hover doc, got %+v", surfHover)
	}

	// Semantic diagnostics: duplicate param + unknown extends base + missing return.
	badSel := `material BadChild extends MissingBase {
    param gain : float = 1.0
    param gain : float = 2.0
    surface(geo) -> color {
        let x = 1.0
    }
}
`
	diags := AnalyzeCrossLanguage("shaders/bad.sel", []byte(badSel))
	for _, want := range []string{"[SEL3001]", "[SEL3002]", "[SEL3003]"} {
		if !hasDiagMessage(diags, want) {
			t.Fatalf("expected diagnostic %s in %+v", want, diags)
		}
	}
}

func TestCrossLanguageGSXAndGoSelenaElioAndScene3D(t *testing.T) {
	ws := []CrossLanguageDoc{
		{Path: "shaders/glow.sel", Source: []byte(testSelenaMaterialSource)},
		{Path: "compute/terrain.elio", Source: []byte(testElioComputeSource)},
	}

	gsxSrc := `package app

import "m31labs.dev/gosx/scene"

// @scene3d(preferWebGPU=true, adaptiveQuality=true)
func ScenePage() Node {
	return <Scene3D id="main" preferWebGPU>
		<Mesh id="hero" material="Glow" shaderBackend="selena" roughness={0.4} customUniforms={map[string]any{"gain": 1.2}} />
		<ComputeGraph id="terrain" src="compute/terrain.elio" />
	</Scene3D>
}
`
	if diags := AnalyzeCrossLanguage("app/scene.gsx", []byte(gsxSrc), ws...); len(diags) != 0 {
		t.Fatalf("expected clean cross-language .gsx diagnostics, got %+v", diags)
	}

	// Cross-language completion in .gsx for Selena material, uniforms, Elio bindings, and @scene3d properties.
	matLine := `package app
func F() Node {
	return <Mesh material="
`
	matItems := CompleteCrossLanguage("app/scene.gsx", []byte(matLine), Position{Line: 2, Character: len("\treturn <Mesh material=\"")}, ws...)
	if !hasCompletionLabel(matItems, "Glow") {
		t.Fatalf("expected Selena material completion Glow, got %+v", matItems)
	}

	uniLine := `package app
var u = scene.Mesh{Material: "Glow", CustomUniforms: map[string]any{"
`
	uniItems := CompleteCrossLanguage("app/scene.go", []byte(uniLine), Position{Line: 1, Character: len(strings.Split(uniLine, "\n")[1])}, ws...)
	if !hasCompletionLabel(uniItems, "gain") || !hasCompletionLabel(uniItems, "tint") {
		t.Fatalf("expected Selena uniform completions in .go, got %+v", uniItems)
	}

	elioLine := `package app
var tex = "gosx:elio:
`
	elioItems := CompleteCrossLanguage("app/scene.go", []byte(elioLine), Position{Line: 1, Character: len(strings.Split(elioLine, "\n")[1])}, ws...)
	if !hasCompletionLabel(elioItems, "gosx:elio:graph:heights") || !hasCompletionLabel(elioItems, "bakeRelief") {
		t.Fatalf("expected Elio resource ref and kernel completions, got %+v", elioItems)
	}

	scene3DLine := `package app
// @scene3d(prefer
`
	s3dItems := CompleteCrossLanguage("app/scene.go", []byte(scene3DLine), Position{Line: 1, Character: len("// @scene3d(prefer")}, ws...)
	if !hasCompletionLabel(s3dItems, "preferWebGPU") {
		t.Fatalf("expected @scene3d property completion preferWebGPU, got %+v", s3dItems)
	}

	// Cross-language hover in .gsx/.go on Selena material, uniform, Elio kernel, and @scene3d property.
	matHoverPos := testPositionIn(gsxSrc, `material="Glow"`, 11)
	matHover := HoverCrossLanguage("app/scene.gsx", []byte(gsxSrc), matHoverPos, ws...)
	if matHover == nil || !strings.Contains(matHover.Contents.Value, "material Glow") {
		t.Fatalf("expected cross-language Selena material hover, got %+v", matHover)
	}

	uniHoverPos := testPositionIn(gsxSrc, `"gain": 1.2`, 2)
	uniHover := HoverCrossLanguage("app/scene.gsx", []byte(gsxSrc), uniHoverPos, ws...)
	if uniHover == nil || !strings.Contains(uniHover.Contents.Value, "Glow.gain : float") {
		t.Fatalf("expected cross-language Selena uniform hover, got %+v", uniHover)
	}

	propHoverPos := testPositionIn(gsxSrc, "preferWebGPU=true", 2)
	propHover := HoverCrossLanguage("app/scene.gsx", []byte(gsxSrc), propHoverPos, ws...)
	if propHover == nil || !strings.Contains(propHover.Contents.Value, "WebGPU") {
		t.Fatalf("expected @scene3d property hover, got %+v", propHover)
	}

	// Cross-language diagnostics in .go/.gsx.
	badGo := `package app

import "m31labs.dev/gosx/scene"

// @scene3d(bogusOption=1, roughness=1.8)
func BadScene() scene.Mesh {
	_ = "gosx:elio:broken"
	_ = "gosx:elio:terrain:missingExport"
	return scene.Mesh{
		ShaderBackend:  "selena",
		Material:       "Glow",
		Roughness:      1.4,
		CustomUniforms: map[string]any{"nonExistentUniform": 1.0},
	}
}
`
	goDiags := AnalyzeCrossLanguage("app/bad_scene.go", []byte(badGo), ws...)
	for _, want := range []string{"[SCENE3D1001]", "[SCENE3D1002]", "[ELIO2001]", "[ELIO2002]", "[SEL3005]"} {
		if !hasDiagMessage(goDiags, want) {
			t.Fatalf("expected diagnostic %s in %+v", want, goDiags)
		}
	}
}
