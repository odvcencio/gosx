package main

import (
	"bytes"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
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

func TestDashboardServesRendererEmittedScripts(t *testing.T) {
	renderer := island.NewRenderer("dashboard")
	renderer.SetBundle("dashboard", "/gosx/runtime.wasm")
	renderer.SetRuntime("/gosx/runtime.wasm", "", 0)
	renderer.SetProgramDir("/gosx/islands")
	renderer.SetProgramFormat("json")
	CounterPage(0, renderer)
	html := gosx.RenderHTML(renderer.PageHead()) + gosx.RenderHTML(renderer.PreloadHints())

	urlRE := regexp.MustCompile(`(?:src|href)="([^"]+\.js)"`)
	seen := map[string]bool{}
	var urls []string
	for _, match := range urlRE.FindAllStringSubmatch(html, -1) {
		if path := match[1]; strings.HasPrefix(path, "/gosx/") && !seen[path] {
			seen[path] = true
			urls = append(urls, path)
		}
	}
	for _, want := range []string{"/gosx/bootstrap-runtime.js", "/gosx/bootstrap-feature-islands.js"} {
		if !seen[want] {
			t.Fatalf("renderer no longer emits %s; update the script test: %s", want, html)
		}
	}

	runtimeDir := t.TempDir()
	for _, path := range urls {
		if strings.Contains(path, "/assets/runtime/") {
			continue // served from the embedded assets, covered below
		}
		if err := os.WriteFile(filepath.Join(runtimeDir, filepath.Base(path)), []byte("// "+filepath.Base(path)+"\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	registerRuntimeAssets(mux, runtimeDir)
	for _, path := range urls {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: status %d, body %q", path, w.Code, w.Body.String())
		}
		if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
			t.Errorf("GET %s: Content-Type %q is not JavaScript", path, ct)
		}
		if !strings.Contains(path, "/assets/runtime/") && w.Body.String() != "// "+filepath.Base(path)+"\n" {
			t.Errorf("GET %s: body %q, want the runtimeDir file", path, w.Body.String())
		}
	}
}

func TestCounterPageAtIntLimits(t *testing.T) {
	maxHTML := gosx.RenderHTML(CounterPage(math.MaxInt, island.NewRenderer("test")))
	if !strings.Contains(maxHTML, fmt.Sprintf(`href="/counter?count=%d"`, math.MaxInt-1)) {
		t.Errorf("at MaxInt the decrement link is missing:\n%s", maxHTML)
	}
	if strings.Contains(maxHTML, fmt.Sprintf(`href="/counter?count=%d"`, math.MinInt)) {
		t.Errorf("at MaxInt the increment link wraps to MinInt:\n%s", maxHTML)
	}
	minHTML := gosx.RenderHTML(CounterPage(math.MinInt, island.NewRenderer("test")))
	if !strings.Contains(minHTML, fmt.Sprintf(`href="/counter?count=%d"`, math.MinInt+1)) {
		t.Errorf("at MinInt the increment link is missing:\n%s", minHTML)
	}
	if strings.Contains(minHTML, fmt.Sprintf(`href="/counter?count=%d"`, math.MaxInt)) {
		t.Errorf("at MinInt the decrement link wraps to MaxInt:\n%s", minHTML)
	}
	midHTML := gosx.RenderHTML(CounterPage(3, island.NewRenderer("test")))
	for _, want := range []string{`href="/counter?count=2"`, `href="/counter?count=4"`} {
		if !strings.Contains(midHTML, want) {
			t.Errorf("at 3 the fallback lacks %s:\n%s", want, midHTML)
		}
	}
}
