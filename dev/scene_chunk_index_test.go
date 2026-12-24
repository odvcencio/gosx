package dev

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/server"
)

// gosx dev answers /gosx/assets/ from the build folder; the chunk index is not a
// file there, so the request must reach the app.
func TestDevServesTheSceneChunkIndex(t *testing.T) {
	r := island.NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface}, gosx.Text(""))
	page := gosx.RenderHTML(r.BootstrapScript())
	_, rest, found := strings.Cut(page, `data-gosx-scene3d-chunks-url="`)
	url, _, _ := strings.Cut(rest, `"`)
	if !found {
		t.Fatalf("page names no chunk index: %s", page)
	}
	app := httptest.NewServer(server.New().Build())
	defer app.Close()
	proxy := &Server{Dir: t.TempDir(), BuildDir: t.TempDir()}
	proxy.SetProxyTarget(app.URL)
	for _, path := range []string{url, "/gosx/assets/runtime/" + url[strings.LastIndexByte(url, '/')+1:]} {
		w := httptest.NewRecorder()
		proxy.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"controls":[`) {
			t.Fatalf("%s: %d %.200s", path, w.Code, w.Body.String())
		}
	}
}
