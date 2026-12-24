package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

// The choice reads the document the server assembles, so it has to be checked
// through the server: a page with links gets the loader, a page with a control
// the runtime owns gets the runtime.
func TestServedPageGetsTheLoaderOnlyWhenNothingNeedsTheRuntime(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		body   gosx.Node
		loader bool
	}{
		"links":      {gosx.El("a", gosx.Attrs(gosx.Attr("href", "/next"), gosx.Attr("data-gosx-link", "true")), gosx.Text("next")), true},
		"disclosure": {gosx.El("div", gosx.Attrs(gosx.Attr("data-gosx-disclosure", "true")), gosx.Text("menu")), false},
	} {
		app := New()
		app.SetRuntimeRoot(root)
		app.EnableNavigation()
		app.Page("GET /page", func(*Context) gosx.Node { return test.body })
		response := httptest.NewRecorder()
		app.Build().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/page", nil))
		if got := strings.Contains(response.Body.String(), runtimehost.NavigationLoaderAsset.Path); got != test.loader {
			t.Errorf("%s: loader = %v, want %v\n%s", name, got, test.loader, response.Body.String())
		}
	}
}
