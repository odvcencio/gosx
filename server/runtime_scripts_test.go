package server

import (
	"bytes"
	"encoding/base64"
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
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/game/audio/worklet"
	"m31labs.dev/gosx/island/program"
)

// workletProcessor returns the audio processor that is built into the binary.
func workletProcessor(t *testing.T) []byte {
	t.Helper()
	_, encoded, _ := strings.Cut(worklet.DataURL(), ";base64,")
	source, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(source) == 0 {
		t.Fatalf("the built-in audio processor: %d bytes, %v", len(source), err)
	}
	return source
}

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
		runtimehost.RuntimeAsset{Name: "wasm-processor", Source: workletProcessor(t)})
	manifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{Scripts: map[string]buildmanifest.HashedAsset{}}}
	for _, asset := range assets {
		file := asset.Name + "." + buildmanifest.ContentHash(asset.Source) + ".js"
		for _, variant := range []struct {
			suffix string
			body   []byte
		}{
			{suffix: "", body: asset.Source},
			{suffix: ".gz", body: asset.Gzip},
			{suffix: ".br", body: asset.Brotli},
		} {
			if len(variant.body) != 0 {
				if err := os.WriteFile(filepath.Join(dir, file+variant.suffix), variant.body, 0o644); err != nil {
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

// A page served without a runtime build loads no script, but its HTML still
// declares what the page needs: the hydration manifest and the document
// contract with the engine and feature chunk paths. Tests and tools that read
// the HTML depend on that, so a missing build must drop only executable tags.
func TestNoRuntimeBuildKeepsManifestAndDocumentContract(t *testing.T) {
	app := New()
	app.SetRuntimeRoot(t.TempDir())
	app.EnableNavigation()
	app.Page("GET /", func(ctx *Context) gosx.Node {
		if err := ctx.Runtime().RequireFeature("engine-bridge"); err != nil {
			t.Error(err)
		}
		return ctx.Engine(engine.Config{
			Name:     "UnbuiltFixture",
			Kind:     engine.KindSurface,
			Runtime:  engine.RuntimeGoWASM,
			WASMPath: "/engines/fixture.wasm",
		}, gosx.El("span", gosx.Text("fallback")))
	})
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })

	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	body := w.Body.String()
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d", w.Code)
	}
	for _, want := range []string{
		`<script id="gosx-manifest" type="application/json"`,
		`"component":"UnbuiltFixture"`,
		`"bootstrapFeatureEngineBridgePath":"/gosx/bootstrap-feature-engine-bridge.js"`,
		`"bootstrapFeatureEnginesPath":"/gosx/bootstrap-feature-engines.js"`,
		`"bootstrapMode":"none"`,
		`"enhancement":{"bootstrap":false,"runtime":false,"navigation":false}`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("unbuilt page lacks %s\n%s", want, body)
		}
	}
	for _, banned := range []string{"<script defer", "data-gosx-script=", `data-gosx-navigation="true"`, "rel=\"preload\"", "data-gosx-bootstrap-mode"} {
		if strings.Contains(body, banned) {
			t.Errorf("unbuilt page emitted %s\n%s", banned, body)
		}
	}
	if !strings.Contains(logs.String(), "no runtime build") {
		t.Errorf("missing-build log absent: %q", logs.String())
	}
}

func TestNoRuntimeBuildPrefetchesOnlyDeclaredAppPrograms(t *testing.T) {
	const ref = "/assets/Counter.0123456789abcdef.gxi?revision=1&channel=prod"
	const hint = `<link rel="prefetch" href="/assets/Counter.0123456789abcdef.gxi?revision=1&amp;channel=prod">`
	app := New()
	app.SetRuntimeRoot(t.TempDir())
	app.Page("GET /", func(ctx *Context) gosx.Node {
		runtime := ctx.Runtime()
		runtime.EnableIslandProgramPreload()
		runtime.SetProgramDir("/gosx/islands")
		runtime.SetProgramAsset("Unused", "/assets/Unused.0123456789abcdef.gxi", "bin", "")
		counter := &program.Program{Name: "Counter"}
		return gosx.Fragment(
			runtime.IslandWithProgramAsset(counter, nil, ref, "bin", ""),
			runtime.IslandWithProgramAsset(counter, nil, ref, "bin", ""),
			runtime.Island(&program.Program{Name: "Inferred"}, nil),
			runtime.IslandWithProgramAsset(&program.Program{Name: "Remote"}, nil, "//example.com/Remote.gxi", "bin", ""),
			runtime.IslandWithProgramAsset(&program.Program{Name: "WrongType"}, nil, "/assets/Missing.js", "bin", ""),
		)
	})

	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	body := w.Body.String()
	if w.Code != http.StatusOK || strings.Count(body, hint) != 1 || strings.Count(body, `rel="prefetch"`) != 1 {
		t.Fatalf("expected one escaped app program prefetch, status=%d\n%s", w.Code, body)
	}
	if !strings.Contains(body, `<script id="gosx-manifest" type="application/json"`) ||
		!strings.Contains(body, `"programRef":"/gosx/islands/Inferred.json"`) {
		t.Fatalf("missing inert manifest or inferred program reference\n%s", body)
	}
	for _, banned := range []string{`rel="preload"`, `<script defer`, `data-gosx-script=`} {
		if strings.Contains(body, banned) {
			t.Errorf("unbuilt page emitted %s\n%s", banned, body)
		}
	}
}

func TestRuntimeScriptsDevWithoutScriptsFallsBackToDist(t *testing.T) {
	app := newRuntimeTestApp(t)
	// Move the complete fixture build under dist/, as `gosx build` lays it out.
	dist := filepath.Join(app.runtimeRoot, "dist")
	if err := os.MkdirAll(dist, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(app.runtimeRoot, "assets"), filepath.Join(dist, "assets")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(app.runtimeRoot, "build.json"), filepath.Join(dist, "build.json")); err != nil {
		t.Fatal(err)
	}
	// Older dev manifest: valid, carries runtime.wasm, but no scripts.
	devDir := filepath.Join(app.runtimeRoot, "build")
	if err := os.MkdirAll(devDir, 0o755); err != nil {
		t.Fatal(err)
	}
	wasmBody := []byte("wasm")
	devManifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		WASM: buildmanifest.HashedAsset{File: "runtime.wasm", Hash: buildmanifest.ContentHash(wasmBody), Integrity: buildmanifest.ContentIntegrity(wasmBody), Size: int64(len(wasmBody))},
	}}
	devData, err := json.Marshal(devManifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(devDir, buildmanifest.DevRuntimeManifestFile), devData, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_DEV", "1")
	handler := app.Build()
	for _, asset := range []runtimehost.RuntimeAsset{runtimehost.ManagedNavigationAsset, runtimehost.HostCompatibilityAsset} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", asset.Path, nil))
		if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), asset.Source) {
			t.Fatalf("%s: status=%d, want exact dist bytes", asset.Path, w.Code)
		}
	}
}

func TestRuntimeScriptsDevWithScriptsRetainsPriority(t *testing.T) {
	app := newRuntimeTestApp(t)
	devBody := []byte("// dev runtime scripts priority\n")
	file := "navigation-managed." + buildmanifest.ContentHash(devBody) + ".js"
	devDir := filepath.Join(app.runtimeRoot, "build")
	if err := os.MkdirAll(devDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(devDir, file), devBody, 0o644); err != nil {
		t.Fatal(err)
	}
	devManifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Scripts: map[string]buildmanifest.HashedAsset{
			"navigation-managed": {File: file, Hash: buildmanifest.ContentHash(devBody), Integrity: buildmanifest.ContentIntegrity(devBody), Size: int64(len(devBody))},
		},
		WASM: buildmanifest.HashedAsset{File: "runtime.wasm"},
	}}
	devData, err := json.Marshal(devManifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(devDir, buildmanifest.DevRuntimeManifestFile), devData, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOSX_DEV", "1")
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest("GET", runtimehost.ManagedNavigationAsset.Path, nil))
	if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), devBody) {
		t.Fatalf("dev priority: status=%d, want dev bytes", w.Code)
	}
}

func TestNoRuntimeBuildEmitsDevDiagnosticComment(t *testing.T) {
	app := New()
	app.SetRuntimeRoot(t.TempDir())
	app.Page("GET /", func(ctx *Context) gosx.Node {
		return ctx.Runtime().Island(&program.Program{Name: "Counter"}, nil)
	})
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })

	t.Setenv("GOSX_DEV", "1")
	t.Setenv("GOSX_ENV", "")
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	body := w.Body.String()
	for _, want := range []string{
		"<!-- gosx: no runtime build under " + app.runtimeRoot,
		"gosx build-runtime build",
		"SetRuntimeRoot",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("dev unbuilt page missing %q\n%s", want, body)
		}
	}

	t.Setenv("GOSX_ENV", "production")
	wProd := httptest.NewRecorder()
	app.Build().ServeHTTP(wProd, httptest.NewRequest("GET", "/", nil))
	if strings.Contains(wProd.Body.String(), "<!-- gosx: no runtime build under") {
		t.Fatalf("production page must not emit dev diagnostic comment: %s", wProd.Body.String())
	}
}
