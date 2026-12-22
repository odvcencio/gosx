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
		page := expandChunkFiles(b.String())
		if got := strings.Contains(page, "data-gosx-scene3d-xr-url="); got != tc.want {
			t.Errorf("props %s: XR chunk advertised = %v, want %v (%s)", tc.props, got, tc.want, page)
		}
		// The session chunk's URL goes with it, but nothing preloads it: a
		// visitor without a headset must not download it.
		if got := strings.Contains(page, "data-gosx-scene3d-xr-session-url="); got != tc.want {
			t.Errorf("props %s: XR session chunk advertised = %v, want %v (%s)", tc.props, got, tc.want, page)
		}
		head := gosx.RenderHTML(r.PreloadHints())
		if strings.Contains(head, "xr-session") {
			t.Errorf("props %s: the XR session chunk is preloaded: %s", tc.props, head)
		}
	}
}
