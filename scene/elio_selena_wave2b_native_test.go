//go:build !js || !wasm

package scene

import "testing"

func TestSelenaSurfaceRejectsMalformedElioRef(t *testing.T) {
	src := surfaceRockSource(t)
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": ElioResourceRef("wave", "height"), "roughness": 0.4},
	}); err != nil {
		t.Fatalf("valid gosx:elio: ref rejected: %v", err)
	}
	if _, _, err := CompileSelenaMaterial(src, SelenaMaterialOptions{
		Uniforms: map[string]any{"albedo": "gosx:elio:broken", "roughness": 0.4},
	}); err == nil {
		t.Fatal("malformed gosx:elio: ref should be rejected on surface material")
	}
}
