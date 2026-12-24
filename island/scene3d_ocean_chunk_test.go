package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

// The ocean of each renderer ships in a file of its own. A page lists both for
// a scene that declares an ocean, and preloads one only when the scene can run
// on one renderer alone.
func TestScene3DOceanChunksAreContentGated(t *testing.T) {
	const ocean = `"scene":{"environment":{"ocean":{}}}`
	for name, tc := range map[string]struct {
		props, preload string
		listed         bool
	}{
		"no ocean":           {`{"scene":{"environment":{"terrain":{"size":10}},"objects":[{"id":"box"}]}}`, "", false},
		"ocean turned off":   {`{"scene":{"environment":{"ocean":null}}}`, "", false},
		"ocean, any backend": {`{` + ocean + `}`, "", true},
		"ocean, only WebGL":  {`{"forceWebGL":true,` + ocean + `}`, "webgl", true},
		"ocean, only WebGPU": {`{"backendCaps":{"capable":["webgpu"]},` + ocean + `}`, "webgpu", true},
		"spectral ocean":     {`{"scene":{"environment":{"ocean":{"spectrum":{"windSpeed":9}}}}}`, "", true},
	} {
		r := NewRenderer("page")
		r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
		r.bootstrapFeatureScene3dPath = "/gosx/scene.js"
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: []byte(tc.props)}, gosx.Text(""))
		page, hints := gosx.RenderHTML(r.BootstrapScript()), gosx.RenderHTML(r.PreloadHints())
		gates, _, err := r.perfSceneStartupGates()
		if err != nil {
			t.Fatal(err)
		}
		for _, backend := range []string{"webgl", "webgpu"} {
			if got := strings.Contains(page, `data-gosx-scene3d-`+backend+`-ocean-url="`); got != tc.listed || !strings.Contains(page, sceneChunkIndexAttr) {
				t.Errorf("%s: %s file listed = %v, want %v\n%s", name, backend, got, tc.listed, page)
			}
			if got := gates[backend+"-ocean"]; got != tc.listed {
				t.Errorf("%s: %s file counted at startup = %v, want %v", name, backend, got, tc.listed)
			}
			if got := strings.Contains(hints, `bootstrap-feature-scene3d-`+backend+`-ocean.js"`); got != (tc.preload == backend) {
				t.Errorf("%s: %s file preloaded = %v, want %v\n%s", name, backend, got, tc.preload == backend, hints)
			}
		}
	}
}
