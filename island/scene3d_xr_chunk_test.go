package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func TestScene3DXRChunkIsAdvertisedOnlyForXRScenes(t *testing.T) {
	for _, tc := range []struct {
		props string
		want  bool
	}{
		{`{"width":320}`, false},
		{`{"width":320,"xr":{"mode":"immersive-vr"}}`, true},
	} {
		r := NewRenderer("xr")
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: []byte(tc.props)}, gosx.Text(""))
		var b strings.Builder
		r.writeScene3DChunkURLs(&b)
		if got := strings.Contains(b.String(), "data-gosx-scene3d-xr-url="); got != tc.want {
			t.Errorf("props %s: XR chunk advertised = %v, want %v (%s)", tc.props, got, tc.want, b.String())
		}
	}
}
