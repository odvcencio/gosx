package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/island"
)

func TestDashboardServesEmbeddedPageHeadScripts(t *testing.T) {
	renderer := island.NewRenderer("dashboard")
	renderer.SetRuntime("/gosx/runtime.wasm", "", 0)
	CounterPage(0, renderer)
	head := gosx.RenderHTML(renderer.PageHead())
	for _, asset := range []runtimehost.RuntimeAsset{runtimehost.HostCompatibilityAsset, runtimehost.ManagedPatchAsset} {
		if !strings.Contains(head, asset.Path) {
			t.Fatalf("PageHead missing %s: %s", asset.Name, head)
		}
	}
	for _, asset := range runtimehost.ManagedRuntimeAssets() {
		w := httptest.NewRecorder()
		serveEmbeddedRuntime(w, httptest.NewRequest(http.MethodGet, asset.Path, nil))
		if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), asset.Source) {
			t.Fatalf("%s returned status %d with %d bytes", asset.Path, w.Code, w.Body.Len())
		}
	}
}
