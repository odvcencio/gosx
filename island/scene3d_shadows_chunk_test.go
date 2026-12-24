package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func TestScene3DShadowsChunkIsContentGated(t *testing.T) {
	for name, tc := range map[string]struct {
		props string
		want  bool
	}{
		"sun":         {`{"scene":{"lights":[{"kind":"directional","castShadow":true}],"objects":[{"id":"box"}]}}`, false},
		"point light": {`{"scene":{"lights":[{"kind":"point","castShadow":true}]}}`, true},
		"terrain":     {`{"scene":{"lights":[{"kind":"spot","castShadow":true}],"environment":{"terrain":{"size":10}}}}`, true},
		"fog":         {`{"scene":{"environment":{"volumetricFog":{"density":0.1}}}}`, true},
	} {
		r := NewRenderer("page")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: []byte(tc.props)}, gosx.Text(""))
		page := gosx.RenderHTML(r.BootstrapScript())
		// A command may give a light a shadow later; the chunk index covers that.
		if got := strings.Contains(page, `data-gosx-scene3d-shadows-url="`); got != tc.want || !strings.Contains(page, sceneChunkIndexAttr) {
			t.Errorf("%s: shadows URL listed = %v, want %v\n%s", name, got, tc.want, page)
		}
		gates, _, err := r.perfSceneStartupGates()
		if err != nil || gates["shadows"] != tc.want {
			t.Errorf("%s: counted at startup = %v (err %v), want %v", name, gates["shadows"], err, tc.want)
		}
	}
}
