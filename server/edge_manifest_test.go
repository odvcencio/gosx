package server

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestEdgeManifestWorkerAndWASI(t *testing.T) {
	app := New()
	app.UseEdge(func(next http.Handler) http.Handler { return next }, EdgeMiddlewareOptions{Name: "geo"})
	app.UseEdge(func(next http.Handler) http.Handler { return next }, EdgeMiddlewareOptions{Name: "custom", Runtime: "other"})

	for _, adapter := range []string{EdgeAdapterWorker, EdgeAdapterWASI} {
		manifest := app.EdgeManifest(adapter)
		if manifest.Version != 1 || manifest.Adapter != adapter || len(manifest.Middleware) != 2 {
			t.Fatalf("unexpected %s manifest: %+v", adapter, manifest)
		}
		if !manifest.Middleware[0].Supported || manifest.Middleware[1].Supported || manifest.Middleware[1].Reason == "" {
			t.Fatalf("unexpected compatibility entries: %+v", manifest.Middleware)
		}
		if _, err := json.Marshal(manifest); err != nil {
			t.Fatalf("manifest was not JSON serializable: %v", err)
		}
	}
}

func TestEdgeManifestPreservesRegistrationOrderAndAdapterRejection(t *testing.T) {
	app := New()
	app.UseEdge(func(next http.Handler) http.Handler { return next }, EdgeMiddlewareOptions{Name: "second", Runtime: "native"})
	manifest := app.EdgeManifest(" native ")
	if manifest.Adapter != "native" || len(manifest.Middleware) != 1 {
		t.Fatalf("manifest = %+v", manifest)
	}
	entry := manifest.Middleware[0]
	if entry.Name != "second" || entry.Order != 0 || entry.Supported || entry.Reason == "" {
		t.Fatalf("unexpected entry: %+v", entry)
	}
}
