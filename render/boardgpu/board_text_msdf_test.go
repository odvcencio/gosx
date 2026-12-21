//go:build !js

package boardgpu

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

func TestBoardTextMSDFSelenaCompilesToWGSL(t *testing.T) {
	if strings.TrimSpace(BoardTextMSDFSelenaSource) == "" {
		t.Fatal("BoardTextMSDFSelenaSource is empty")
	}
	compiled, layout, err := scene.CompileSelenaMaterial([]byte(BoardTextMSDFSelenaSource), scene.SelenaMaterialOptions{Material: "BoardTextMSDF"})
	if err != nil {
		t.Fatalf("CompileSelenaMaterial(BoardTextMSDF): %v", err)
	}
	if layout.Material != "BoardTextMSDF" {
		t.Errorf("material layout name = %q", layout.Material)
	}
	if strings.TrimSpace(compiled.VertexWGSL) == "" || strings.TrimSpace(compiled.FragmentWGSL) == "" {
		t.Fatalf("Selena emitted empty WGSL: vertex=%q fragment=%q", compiled.VertexWGSL, compiled.FragmentWGSL)
	}
	if compiled.VertexWGSL != boardTextMSDFWGSL || compiled.FragmentWGSL != boardTextMSDFWGSL {
		t.Fatalf("precompiled BoardTextMSDF WGSL drifted from Selena output\n--- Selena vertex ---\n%s\n--- Selena fragment ---\n%s\n--- static ---\n%s", compiled.VertexWGSL, compiled.FragmentWGSL, boardTextMSDFWGSL)
	}
	wgsl := strings.ToLower(compiled.FragmentWGSL)
	for _, needle := range []string{"min(", "max(", "clamp("} {
		if !strings.Contains(wgsl, needle) {
			t.Errorf("fragment WGSL lacks %q MSDF reconstruction/coverage operation:\n%s", needle, compiled.FragmentWGSL)
		}
	}
	if !strings.Contains(wgsl, "fwidth") && !strings.Contains(wgsl, "dpdx") && !strings.Contains(wgsl, "dpdy") {
		t.Errorf("fragment WGSL lacks screen-space derivative AA:\n%s", compiled.FragmentWGSL)
	}
}

func TestCompileBoardTextMSDFReturnsOptInSelenaMaterial(t *testing.T) {
	material, err := CompileBoardTextMSDF()
	if err != nil {
		t.Fatalf("CompileBoardTextMSDF: %v", err)
	}
	if strings.TrimSpace(material.VertexWGSL) == "" || material.VertexWGSL != material.FragmentWGSL || !strings.Contains(material.FragmentWGSL, "fwidth") {
		t.Fatalf("unexpected precompiled material WGSL: %+v", material)
	}
	if material.ShaderBackend != "selena" || material.ShaderLayout == nil {
		t.Fatalf("unexpected precompiled material layout: %+v", material)
	}
}
