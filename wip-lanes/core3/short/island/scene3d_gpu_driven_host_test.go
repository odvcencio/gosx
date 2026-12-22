package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func TestScene3DGPUDrivenHostChunkIsContentGated(t *testing.T) {
	const chunk = "bootstrap-feature-scene3d-gpu-driven-host"
	for name, tc := range map[string]struct {
		props string
		want  bool
	}{
		"particles":   {`{"scene":{"computeParticles":[{"id":"dust","count":8}]}}`, false},
		"instances":   {`{"scene":{"instancedMeshes":[{"id":"a","count":1}]}}`, false},
		"prop":        {`{"scene":{"gpuDriven":{"shadowCulling":true}}}`, true},
		"environment": {`{"scene":{"environment":{"gpuDriven":{"enabled":true}}}}`, true},
	} {
		r := NewRenderer("page")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: []byte(tc.props)}, gosx.Text(""))
		page := expandChunkFiles(gosx.RenderHTML(r.BootstrapScript()))
		// A command may turn the setting on later; the chunk index covers that.
		if got := strings.Contains(page, `data-gosx-scene3d-gpu-driven-host-url="`); got != tc.want || !strings.Contains(page, sceneChunkIndexAttr) {
			t.Errorf("%s: host URL listed = %v, want %v\n%s", name, got, tc.want, page)
		}
		hints := gosx.RenderHTML(r.PreloadHints())
		if got := strings.Contains(hints, chunk); got != tc.want {
			t.Errorf("%s: host preload = %v, want %v\n%s", name, got, tc.want, hints)
		}
	}
}
