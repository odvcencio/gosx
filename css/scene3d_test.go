package css

import (
	"strings"
	"testing"
)

func TestExtractScene3DStylesStripsBrowserCSSAndParsesRules(t *testing.T) {
	source := `
.scene { color: white; }
@scene3d {
  Scene3D.hero {
    scene-background: #101820;
    environment-ambient-intensity: 0.33 !important;
  }
  @media (min-width: 800px) {
    Mesh.primary, Points.stars {
      material-color: #8de1ff;
      spin-y: 0.04;
    }
  }
}
.caption { color: gray; }
`
	cssText, sheet := ExtractScene3DStyles(source)
	if strings.Contains(cssText, "@scene3d") || strings.Contains(cssText, "scene-background") {
		t.Fatalf("expected @scene3d block stripped from browser CSS, got %q", cssText)
	}
	if !strings.Contains(cssText, ".scene") || !strings.Contains(cssText, ".caption") {
		t.Fatalf("expected normal CSS preserved, got %q", cssText)
	}
	if got := len(sheet.Rules); got != 2 {
		t.Fatalf("expected 2 Scene3D rules, got %d: %#v", got, sheet.Rules)
	}
	if sheet.Rules[0].Selector != "Scene3D.hero" {
		t.Fatalf("unexpected first selector %#v", sheet.Rules[0].Selector)
	}
	if sheet.Rules[0].Declarations[1].Value != "0.33" {
		t.Fatalf("expected !important stripped from declaration, got %#v", sheet.Rules[0].Declarations[1])
	}
	if sheet.Rules[1].Selector != "Mesh.primary, Points.stars" {
		t.Fatalf("unexpected nested selector %#v", sheet.Rules[1].Selector)
	}
}

func TestExtractScene3DStylesMirrorsSceneFilterForBrowserCSS(t *testing.T) {
	source := `
.galaxy-scene {
  scene-filter: bloom(threshold 0.8 intensity 1.1) vignette(intensity 0.5);
}
.not-a-property-scene-filter { color: white; }
`
	cssText, sheet := ExtractScene3DStyles(source)
	if len(sheet.Rules) != 0 {
		t.Fatalf("expected no @scene3d rules, got %#v", sheet.Rules)
	}
	if strings.Contains(cssText, "\n  scene-filter:") {
		t.Fatalf("expected scene-filter declaration mirrored away, got %q", cssText)
	}
	if !strings.Contains(cssText, "--scene-filter: bloom(threshold 0.8 intensity 1.1)") {
		t.Fatalf("expected --scene-filter custom property in %q", cssText)
	}
	if !strings.Contains(cssText, ".not-a-property-scene-filter") {
		t.Fatalf("expected selector text preserved in %q", cssText)
	}
}

func TestExtractScene3DStylesMirrorsSceneLightingAndCameraProperties(t *testing.T) {
	properties := []string{
		"scene-cam-target-x", "scene-cam-target-y", "scene-cam-target-z",
		"scene-sky-color", "scene-sky-intensity",
		"scene-ground-color", "scene-ground-intensity",
		"scene-sun-dir", "scene-light-color", "scene-light-intensity",
	}
	var source strings.Builder
	for i, property := range properties {
		source.WriteString(".scene { ")
		source.WriteString(property)
		source.WriteString(": ")
		source.WriteString(strings.TrimSpace(strings.Repeat("1 ", i+1)))
		source.WriteString("; }\n")
	}
	cssText, _ := ExtractScene3DStyles(source.String())
	for _, property := range properties {
		if strings.Contains(cssText, " "+property+":") {
			t.Errorf("native property %q was not mirrored: %q", property, cssText)
		}
		if !strings.Contains(cssText, "--"+property+":") {
			t.Errorf("expected mirrored custom property --%s in %q", property, cssText)
		}
	}
}

func TestScene3DCommentsAreDeclarationTrivia(t *testing.T) {
	plain := ".a { scene-cam-x: 2; }\n@scene3d { Scene3D.hero { camera-x: 2; } }"
	commented := ".a { /* note */ scene-cam-x: 2; }\n@scene3d { Scene3D.hero { /* note */ camera-x: 2; } }"
	for name, source := range map[string]string{"plain": plain, "commented": commented} {
		cssText, sheet := ExtractScene3DStyles(source)
		if !strings.Contains(cssText, "--scene-cam-x: 2") {
			t.Errorf("%s: native property not mirrored: %q", name, cssText)
		}
		if len(sheet.Rules) != 1 || len(sheet.Rules[0].Declarations) != 1 {
			t.Fatalf("%s: rules = %#v", name, sheet.Rules)
		}
		if decl := sheet.Rules[0].Declarations[0]; decl.Name != "camera-x" || decl.Value != "2" {
			t.Errorf("%s: declaration = %#v, want camera-x: 2", name, decl)
		}
		bindings := sheet.UniformBindings()
		if len(bindings) != 1 || bindings[0].Target != Scene3DUniformCamera || bindings[0].Uniform != "x" || bindings[0].Numeric != 2 {
			t.Errorf("%s: bindings = %#v", name, bindings)
		}
	}
}
