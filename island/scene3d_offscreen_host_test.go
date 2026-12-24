package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

// The mount awaits the offscreen host before it can give the canvas away, so a
// scene that asks for a worker is hinted and every other scene is not.
func TestOffscreenHostIsPreloadedOnlyForWorkerScenes(t *testing.T) {
	for props, want := range map[string]bool{
		`{}`:                                 false,
		`{"offscreenWorker":true}`:           true,
		`{"scene":{"offscreenWorker":true}}`: true,
	} {
		r := NewRenderer("main")
		r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
		r.bootstrapFeatureScene3dPath = "/gosx/scene.js"
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(props)}, gosx.Text(""))
		hints := gosx.RenderHTML(r.PreloadHints())
		if got := strings.Contains(hints, `bootstrap-feature-scene3d-offscreen-host.js"`); got != want {
			t.Errorf("preload for %s = %v, want %v", props, got, want)
		}
	}
}
