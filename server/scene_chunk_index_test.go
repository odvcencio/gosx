package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
)

func TestSceneChunkIndexIsServedImmutably(t *testing.T) {
	r := island.NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	page := gosx.RenderHTML(r.BootstrapScript())
	_, rest, found := strings.Cut(page, `data-gosx-scene3d-chunks-url="`)
	url, _, _ := strings.Cut(rest, `"`)
	if !found {
		t.Fatalf("page names no chunk index: %s", page)
	}
	w := httptest.NewRecorder()
	New().Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, url, nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") || !strings.Contains(w.Body.String(), `"controls":[`) {
		t.Fatalf("index %s: %d %s", url, w.Code, w.Header().Get("Cache-Control"))
	}
}
