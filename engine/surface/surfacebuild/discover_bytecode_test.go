//go:build !js || !wasm

// Confirm Discover correctly detects (and rejects) the obsolete
// `//gosx:engine surface=wasm` escape-hatch annotation after the
// buildsurface deletion.

package surfacebuild

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"m31labs.dev/gosx/engine/surface"
	"m31labs.dev/gosx/ir"
)

func TestHasWASMEscapeHatchDetectsCanonicalForm(t *testing.T) {
	src := []byte(`// header
//gosx:engine surface=wasm
//gosx:caps canvas
`)
	if !hasWASMEscapeHatch(src) {
		t.Errorf("expected escape-hatch annotation to be detected")
	}
}

func TestHasWASMEscapeHatchDetectsSpaceForm(t *testing.T) {
	src := []byte(`//gosx:engine surface wasm`)
	if !hasWASMEscapeHatch(src) {
		t.Errorf("expected space-separated escape-hatch annotation to be detected")
	}
}

func TestHasWASMEscapeHatchIgnoresPlainEngineAnnotation(t *testing.T) {
	src := []byte(`//gosx:engine surface
//gosx:caps canvas
func Foo() {}
`)
	if hasWASMEscapeHatch(src) {
		t.Errorf("plain //gosx:engine surface should NOT trigger escape-hatch detection")
	}
}

func TestHasWASMEscapeHatchIgnoresMissingAnnotation(t *testing.T) {
	src := []byte(`// header only
func Foo() {}
`)
	if hasWASMEscapeHatch(src) {
		t.Errorf("absence of annotation should NOT trigger escape-hatch detection")
	}
}

func TestDiscoverComponentBytecodeTwiceIsIdempotent(t *testing.T) {
	cacheDir := t.TempDir()
	sp := &ir.SurfaceProgram{
		Name: "DiscoverTwice",
		SourceFiles: []ir.SurfaceSourceFile{
			{Path: "demo.go", Content: []byte("package handlers\n\nfunc F() int { return 42 }\n")},
		},
	}
	manifest := &surfaceManifest{Version: manifestSchemaVersion}
	discoverComponentBytecode(sp, "demo.gsx", cacheDir, manifest)
	discoverComponentBytecode(sp, "demo.gsx", cacheDir, manifest)

	if len(manifest.Surfaces) != 2 {
		t.Fatalf("manifest surfaces = %d, want 2 entries from two discoveries", len(manifest.Surfaces))
	}
	url := manifest.Surfaces[0].BytecodeURL
	done := make(chan struct{})
	go func() {
		defer close(done)
		req := httptest.NewRequest(http.MethodGet, url, nil)
		rec := httptest.NewRecorder()
		surface.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("fetch %s = %d, want 200", url, rec.Code)
		}
		if rec.Body.Len() == 0 {
			t.Errorf("fetch %s returned an empty body", url)
		}
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("fetch after repeated discovery blocked (handler lock leaked?)")
	}
}
