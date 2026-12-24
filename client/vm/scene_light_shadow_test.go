//go:build !js || !wasm || !(gosx_runtime_core || gosx_tiny_islands_only || gosx_runtime_collab)

package vm

import "testing"

// The native renderer draws a shadow only for a light with CastShadow, so the
// property must reach the render bundle.
func TestSceneLightKeepsCastShadow(t *testing.T) {
	for _, cast := range []bool{true, false} {
		light, ok := normalizeSceneLightMap(map[string]any{"kind": "directional", "castShadow": cast}, "key", sceneLight{})
		if !ok {
			t.Fatal("the light was refused")
		}
		if got := renderSceneLights([]sceneLight{light})[0].CastShadow; got != cast {
			t.Errorf("castShadow=%v reached the bundle as %v", cast, got)
		}
	}
}
