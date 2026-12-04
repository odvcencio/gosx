package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/game/audio/worklet"
)

// Existing rendering tests need a runtime root, but do not need a compiler.
// The CLI integration test separately proves compilation, staging and serving.
func newRuntimeTestApp(t *testing.T) *App {
	t.Helper()
	app := New()
	app.runtimeRoot = t.TempDir()
	dir := filepath.Join(app.runtimeRoot, "assets/runtime")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	assets := append(runtimehost.ManagedRuntimeAssets(), runtimehost.RuntimeAsset{
		Name: "navigation", Path: runtimehost.NavigationRuntimePath,
		Source: []byte(runtimehost.NavigationRuntime), Gzip: runtimehost.NavigationRuntimeGzip, Brotli: runtimehost.NavigationRuntimeBrotli,
	}, runtimehost.RuntimeAsset{Name: "devtools-inspector", Source: devtoolsInspectorJS},
		runtimehost.RuntimeAsset{Name: "youtube-audio", Source: youtubeAudioBridgeJS},
		runtimehost.RuntimeAsset{Name: "wasm-processor", Source: worklet.Source()})
	manifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{Scripts: map[string]buildmanifest.HashedAsset{}}}
	for _, asset := range assets {
		file := asset.Name + "." + buildmanifest.ContentHash(asset.Source) + ".js"
		for suffix, body := range map[string][]byte{"": asset.Source, ".gz": asset.Gzip, ".br": asset.Brotli} {
			if len(body) != 0 {
				if err := os.WriteFile(filepath.Join(dir, file+suffix), body, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		}
		manifest.Runtime.Scripts[asset.Name] = buildmanifest.HashedAsset{
			File: file, Hash: buildmanifest.ContentHash(asset.Source), Integrity: buildmanifest.ContentIntegrity(asset.Source), Size: int64(len(asset.Source)),
		}
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app.runtimeRoot, "build.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	return app
}

func TestNoRuntimeBuildOmitsScriptsAndLogsOnce(t *testing.T) {
	app := New()
	app.SetRuntimeRoot(t.TempDir())
	// Committed source-tree scripts are not a CLI runtime build.
	if err := os.MkdirAll(filepath.Join(app.runtimeRoot, "client/js"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app.runtimeRoot, "client/js/bootstrap.js"), []byte("// source oracle"), 0o644); err != nil {
		t.Fatal(err)
	}
	app.EnableNavigation()
	app.Page("GET /", func(ctx *Context) gosx.Node {
		ctx.Runtime().EnableBootstrap()
		return gosx.El("div", gosx.Attrs(gosx.Attr("data-gosx-countdown", "10")), "native fallback")
	})
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })
	for range 2 {
		handler := app.Build()
		for _, name := range []string{"bootstrap.js", "bootstrap-lite.js", "bootstrap-runtime.js"} {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest("GET", "/gosx/"+name, nil))
			if w.Code != http.StatusOK || w.Body.String() != bootstrapStub {
				t.Fatalf("%s: status=%d, expected bootstrap stub", name, w.Code)
			}
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "<script defer") || strings.Contains(w.Body.String(), "data-gosx-script=") || strings.Contains(w.Body.String(), "data-gosx-navigation=\"true\"") {
			t.Fatalf("unbuilt page emitted runtime scripts: %s", w.Body.String())
		}
		for _, target := range []string{runtimehost.NavigationRuntimePath, runtimehost.HostCompatibilityAsset.Path, DevtoolsInspectorPath, YouTubeAudioBridgePath, "/gosx/" + worklet.Path()} {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest("GET", target, nil))
			if w.Code != http.StatusNotFound {
				t.Errorf("unbuilt %s: status=%d, want 404", target, w.Code)
			}
		}
	}
	want := fmt.Sprintf("gosx: no runtime build under %s; islands, engines, Scene3D, soft navigation and runtime scripts are off. Run \"gosx dev\".", app.runtimeRoot)
	if strings.Count(logs.String(), want) != 1 || strings.Count(strings.TrimSpace(logs.String()), "\n") != 0 {
		t.Fatalf("expected exactly one missing-build log, got %q", logs.String())
	}
	t.Log("no root: three bootstrap stubs, no runtime script tags, script URLs return 404, exactly one log line")
}

func TestRuntimeScriptsUseManifestBytesAndOldHashFallback(t *testing.T) {
	app := newRuntimeTestApp(t)
	manifest, dir, ok := app.runtimeScriptsManifest(app.runtimeRoot)
	if !ok {
		t.Fatal("missing fixture manifest")
	}
	current := manifest.Runtime.Scripts["navigation-managed"]
	// Deliberately differ from the embedded copy: the server must use the root.
	const body = "// current runtime root\n"
	if err := os.WriteFile(filepath.Join(dir, current.File), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	handler := app.Build()
	for _, prefix := range []string{"/gosx/assets/runtime/navigation-managed.", "/gosx/worklet/wasm-processor."} {
		target := prefix + strings.Repeat("0", 16) + ".js"
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", target, nil))
		if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("old hash %s: status=%d cache=%q", target, w.Code, w.Header().Get("Cache-Control"))
		}
		if strings.Contains(prefix, "navigation-managed") && w.Body.String() != body {
			t.Fatalf("served embedded bytes instead of runtime root: %q", w.Body.String())
		}
		conditional := httptest.NewRequest("GET", target, nil)
		conditional.Header.Set("If-None-Match", w.Header().Get("ETag"))
		next := httptest.NewRecorder()
		handler.ServeHTTP(next, conditional)
		if next.Code != http.StatusNotModified || next.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("old hash revalidation: status=%d cache=%q", next.Code, next.Header().Get("Cache-Control"))
		}
	}
}
