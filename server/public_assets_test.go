package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/session"
)

func TestPublicAssetURLAndImmutableServing(t *testing.T) {
	t.Setenv("GOSX_ENV", "production")
	root := t.TempDir()
	public := filepath.Join(root, "public")
	if err := os.MkdirAll(public, 0755); err != nil {
		t.Fatal(err)
	}
	body := []byte("body{color:green}")
	hashed := "styles." + buildmanifest.ContentHash(body) + ".css"
	for _, name := range []string{"styles.css", hashed, "unknown.0123456789abcdef.css"} {
		if err := os.WriteFile(filepath.Join(public, name), body, 0644); err != nil {
			t.Fatal(err)
		}
	}
	app := New()
	app.SetRuntimeRoot(root)
	app.SetPublicDir(public)
	manager := session.MustNew("public-stylesheet-test-secret", session.Options{})
	app.Use(manager.Middleware)
	app.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = session.Current(r).String("viewer")
			next.ServeHTTP(w, r)
		})
	})
	if got := app.PublicAssetURL("/styles.css"); got != "/styles.css" {
		t.Fatalf("unbuilt URL = %q", got)
	}
	writeManifest(t, root, buildmanifest.Manifest{PublicAssets: map[string]buildmanifest.HashedAsset{
		"/styles.css": {File: hashed, Hash: buildmanifest.ContentHash(body)},
	}})
	if got := app.PublicAssetURL("styles.css"); got != "/"+hashed {
		t.Fatalf("built URL = %q, want /%s", got, hashed)
	}
	for _, external := range []string{"https://cdn.test/styles.css", "//cdn.test/styles.css"} {
		if got := app.PublicAssetURL(external); got != external {
			t.Fatalf("external URL changed: %q", got)
		}
	}
	handler := app.Build()
	for _, tc := range []struct{ url, cache string }{
		{"/" + hashed, "public, max-age=31536000, immutable"},
		{"/styles.css", "public, max-age=0, must-revalidate"},
		{"/unknown.0123456789abcdef.css", "public, max-age=0, must-revalidate"},
	} {
		for _, method := range []string{"GET", "HEAD"} {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(method, tc.url, nil))
			if w.Code != 200 || w.Header().Get("Cache-Control") != tc.cache {
				t.Fatalf("%s %s: status=%d headers=%v", method, tc.url, w.Code, w.Header())
			}
			if method == "GET" && w.Body.String() != string(body) {
				t.Fatal("stylesheet contents changed")
			}
		}
	}
}
