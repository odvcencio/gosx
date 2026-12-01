package css

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestScene3DV2UniformBindingsAndMediaHoverScroll(t *testing.T) {
	source := `
.hero:hover {
  scene-cam-z: 3.5;
  scene-exposure: 1.45;
}
@scene3d {
  Scene3D.hero {
    camera-z: 6.0;
    camera-fov: 55;
    environment-exposure: 1.1;
    sun-color: #ffaa44;
    shader-uniform-pulse: 0.75;
    --scene-uniform-tint: #336699;
    --scene-scroll: scroll(0 1);
  }
  Scene3D.hero:hover {
    camera-z: 4.2;
    shader-uniform-glow: 1.5;
  }
  @media (prefers-color-scheme: dark) {
    Scene3D.hero {
      environment-ambient-intensity: 0.15;
      sun-intensity: 2.2;
    }
  }
}
`
	cssText, sheet, bindings := ExtractScene3DUniformBindings(source)
	if strings.Contains(cssText, "@scene3d") {
		t.Fatalf("expected @scene3d stripped from browser CSS, got %q", cssText)
	}
	if !strings.Contains(cssText, "--scene-cam-z: 3.5;") || !strings.Contains(cssText, "--scene-exposure: 1.45;") {
		t.Fatalf("expected v2 properties mirrored to custom properties, got %q", cssText)
	}
	if len(sheet.Rules) != 3 {
		t.Fatalf("expected 3 rules, got %d", len(sheet.Rules))
	}
	if sheet.Rules[2].Media != "(prefers-color-scheme: dark)" {
		t.Fatalf("expected @media condition preserved on rule, got %q", sheet.Rules[2].Media)
	}
	if sheet.Rules[1].BaseSelector != "Scene3D.hero" || len(sheet.Rules[1].States) != 1 || sheet.Rules[1].States[0] != "hover" {
		t.Fatalf("expected hover state extracted from selector, got %+v", sheet.Rules[1])
	}

	byKey := map[string]Scene3DUniformBinding{}
	for _, b := range bindings {
		byKey[b.Selector+"|"+b.Media+"|"+b.Property] = b
	}

	cam := byKey["Scene3D.hero||camera-z"]
	if cam.Target != Scene3DUniformCamera || cam.Uniform != "z" || !cam.HasNumeric || math.Abs(cam.Numeric-6.0) > 1e-9 {
		t.Fatalf("unexpected camera-z binding: %+v", cam)
	}

	hoverCam := byKey["Scene3D.hero:hover||camera-z"]
	if !hoverCam.Hover || hoverCam.BaseSelector != "Scene3D.hero" || math.Abs(hoverCam.Numeric-4.2) > 1e-9 {
		t.Fatalf("unexpected hover camera binding: %+v", hoverCam)
	}

	sunColor := byKey["Scene3D.hero||sun-color"]
	if sunColor.Target != Scene3DUniformLighting || sunColor.Uniform != "sunColor" || len(sunColor.Vector) != 3 {
		t.Fatalf("unexpected sun-color binding: %+v", sunColor)
	}

	pulse := byKey["Scene3D.hero||shader-uniform-pulse"]
	if pulse.Target != Scene3DUniformShader || pulse.Uniform != "pulse" || pulse.CSSVar != "--scene-uniform-pulse" || math.Abs(pulse.Numeric-0.75) > 1e-9 {
		t.Fatalf("unexpected custom shader uniform binding: %+v", pulse)
	}

	scrollBinding := byKey["Scene3D.hero||--scene-scroll"]
	if !scrollBinding.Scroll || scrollBinding.Target != Scene3DUniformShader || scrollBinding.Uniform != "scroll" {
		t.Fatalf("unexpected scroll binding: %+v", scrollBinding)
	}

	darkSun := byKey["Scene3D.hero|(prefers-color-scheme: dark)|sun-intensity"]
	if darkSun.Media != "(prefers-color-scheme: dark)" || darkSun.Target != Scene3DUniformLighting || math.Abs(darkSun.Numeric-2.2) > 1e-9 {
		t.Fatalf("unexpected dark media sun-intensity binding: %+v", darkSun)
	}

	raw, err := sheet.MarshalBindingsJSON()
	if err != nil {
		t.Fatalf("MarshalBindingsJSON: %v", err)
	}
	var decoded []Scene3DUniformBinding
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal bindings JSON: %v", err)
	}
	if len(decoded) != len(bindings) {
		t.Fatalf("expected %d serialized bindings, got %d", len(bindings), len(decoded))
	}
}
