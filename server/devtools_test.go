package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx/runtimetest"
)

func TestAppServesDevtoolsInspector(t *testing.T) {
	app := newRuntimeTestApp(t)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, DevtoolsInspectorPath, nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("expected JS content type, got %q", got)
	}

	body := w.Body.String()
	if body != string(runtimetest.ReadFile(t, "devtools_inspector.js")) {
		t.Fatal("served inspector differs from built runtime")
	}
	// Inspector is read-only: it reflects the Scene3D debug registry the
	// runtime bundle already exposes. Pin the accessors it depends on.
	for _, want := range []string{
		"__gosx_scene3d_debug",
		"__gosx_scene3d_telemetry",
		"__gosx_scene3d_cull_telemetry",
		"__gosxScene3DWebGPUStats",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("inspector asset missing %q", want)
		}
	}
}

func TestDevtoolsInspectorRequiresRuntimeRoot(t *testing.T) {
	app := New()
	app.SetRuntimeRoot(t.TempDir())
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, DevtoolsInspectorPath, nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusNotFound {
		t.Fatalf("expected 404 without runtime build, got %d", w.Code)
	}
}

func TestDevtoolsInspectorScriptTag(t *testing.T) {
	tag := DevtoolsInspectorScriptTag()
	if !strings.Contains(tag, DevtoolsInspectorPath) || !strings.Contains(tag, "defer") {
		t.Fatalf("unexpected script tag %q", tag)
	}
}
