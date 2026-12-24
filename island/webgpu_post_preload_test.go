package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

// A head preload is fetched by every browser, so the WebGPU post chain may be
// hinted only for a scene that cannot run on WebGL2. A scene that allows both
// fetches it from the mount, after the browser is known to have WebGPU.
func TestWebGPUPostChainIsPreloadedOnlyForWebGPUOnlyScenes(t *testing.T) {
	const effects = `"postEffects":[{"kind":"bloom"}]`
	for props, want := range map[string]bool{
		`{"scene":{` + effects + `}}`:                                      false,
		`{"preferWebGL":false,"scene":{` + effects + `}}`:                  true,
		`{"backendCaps":{"capable":["webgpu"]},"scene":{` + effects + `}}`: true,
		`{"forceWebGL":true,"scene":{` + effects + `}}`:                    false,
	} {
		r := NewRenderer("main")
		r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
		r.bootstrapFeatureScene3dPath = "/gosx/scene.js"
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(props)}, gosx.Text(""))
		hints := gosx.RenderHTML(r.PreloadHints())
		if got := strings.Contains(hints, `bootstrap-feature-scene3d-webgpu-post.js"`); got != want {
			t.Errorf("preload for %s = %v, want %v", props, got, want)
		}
	}
}
