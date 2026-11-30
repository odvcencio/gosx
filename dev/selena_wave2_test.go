package dev

import (
	"strings"
	"testing"
)

func TestSelenaSwapScriptPreservesSurfaceTexturesAndDetectsAllConsumers(t *testing.T) {
	page := "<html><head></head><body></body></html>"
	out := (&Server{SelenaChange: func([]string) ([]SelenaUpdate, error) { return nil, nil }}).injectDevScripts(page)
	for _, want := range []string{
		"cloneLayoutPreservingSurface",
		"mergeUniformDefaults",
		"state.materials",
		"state.models",
		"state.instancedMeshes",
		"state.instancedGLBMeshes",
		"state.computeParticles",
		"renderShaderLayout",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("selenaSwapScript missing %q", want)
		}
	}
}
