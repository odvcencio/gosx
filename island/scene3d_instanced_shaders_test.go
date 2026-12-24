package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func TestScene3DInstancedShadersChunkIsContentGated(t *testing.T) {
	const chunk = "bootstrap-feature-scene3d-instanced-shaders"
	for name, tc := range map[string]struct {
		props string
		want  bool
	}{
		"plain instances":  {`{"scene":{"instancedMeshes":[{"id":"a","count":1}]}}`, false},
		"shader on a mesh": {`{"scene":{"objects":[{"id":"a","customVertex":"void f(){}"}]}}`, false},
		"shader hook":      {`{"scene":{"instancedMeshes":[{"id":"a","count":1,"customVertex":"void f(){}"}]}}`, true},
		"selena":           {`{"scene":{"instancedMeshes":[{"id":"a","count":1,"shaderBackend":"selena","shaderLayout":{}}]}}`, true},
	} {
		r := NewRenderer("page")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: []byte(tc.props)}, gosx.Text(""))
		page := gosx.RenderHTML(r.BootstrapScript())
		if got := strings.Contains(page, `data-gosx-scene3d-instanced-shaders-url="`); got != tc.want {
			t.Errorf("%s: chunk URL listed = %v, want %v\n%s", name, got, tc.want, page)
		}
		hints := gosx.RenderHTML(r.PreloadHints())
		if got := strings.Contains(hints, chunk); got != tc.want {
			t.Errorf("%s: chunk preload = %v, want %v\n%s", name, got, tc.want, hints)
		}
	}
}
