//go:build js && wasm

package docs

import "testing"

// The Eulerian scene is built by the host-only SmokeScene (it compiles
// Selena source, which a plain js/wasm build does not link), so the gallery
// capability probe reports no scene for it in a browser build instead of
// failing to compile. The host side is covered by
// TestGalleryBackendsMatchSceneCapabilityVerdicts.
func TestScenePropsForEulerianUnavailableInWASM(t *testing.T) {
	if _, ok := scenePropsForDemo("eulerian"); ok {
		t.Fatal("eulerian scenePropsForDemo = ok in wasm build, want not ok")
	}
}
