package bootpage

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
)

func manifest() *buildmanifest.Manifest {
	m := &buildmanifest.Manifest{GoWASM: map[string]buildmanifest.HashedAsset{
		"game": {File: "game.0123456789abcdef.wasm", Hash: "0123456789abcdef", Size: 100, Integrity: "sha256-WASM"},
	}}
	m.Runtime.StandardGoWASMExec = buildmanifest.HashedAsset{File: "standard-go-wasm_exec.1234.js", Integrity: "sha256-EXEC"}
	return m
}

func TestPreloadLinks(t *testing.T) {
	html := gosx.RenderHTML(PreloadLinks(manifest(), "/gosx/assets", "game", PreloadOptions{Integrity: true}))
	for _, want := range []string{
		`href="/gosx/assets/runtime/standard-go-wasm_exec.1234.js"`, `as="script"`, `integrity="sha256-EXEC"`,
		`href="/gosx/assets/go-wasm/game.0123456789abcdef.wasm"`, `as="fetch"`, `type="application/wasm"`, `integrity="sha256-WASM"`,
		`rel="preload"`, `crossorigin="anonymous"`,
	} {
		if !strings.Contains(html, want) {
			t.Errorf("missing %s in\n%s", want, html)
		}
	}
	plain := gosx.RenderHTML(PreloadLinks(manifest(), "/gosx/assets", "game", PreloadOptions{}))
	if strings.Contains(plain, "integrity") {
		t.Error("integrity must be opt-in")
	}
	if got := gosx.RenderHTML(PreloadLinks(manifest(), "/gosx/assets", "missing", PreloadOptions{})); strings.Contains(got, ".wasm") {
		t.Error("unknown module should emit no wasm link:", got)
	}
	if got := gosx.RenderHTML(PreloadLinks(nil, "/gosx/assets", "game", PreloadOptions{})); got != "" {
		t.Errorf("nil manifest: %q", got)
	}
}

func TestWatchdogScript(t *testing.T) {
	html := gosx.RenderHTML(Watchdog())
	if !strings.HasPrefix(html, "<script") || !strings.Contains(html, "data-boot-root") || !strings.Contains(html, "gosx-boot:") {
		t.Fatal(html[:min(len(html), 200)])
	}
	if strings.Contains(WatchdogSource(), "</script") {
		t.Fatal("script would close its own tag")
	}
	// The declarative guard attributes are named in the script source; the
	// host page supplies their values as data attributes on its root.
	for _, want := range []string{"bootRecovery", "bootReadySelector", "bootErrorSelector", "bootStatusAttr", "bootDraftSelector", "bootBusySelector", "bootBlockedSelector", "bootRetryLabel", "bootRetryConfirm", "bootFailed"} {
		if !strings.Contains(WatchdogSource(), want) {
			t.Errorf("watchdog missing declarative guard %s", want)
		}
	}
}

func TestWatchdogHandler(t *testing.T) {
	sum := sha256.Sum256([]byte(WatchdogSource()))
	digest := hex.EncodeToString(sum[:])
	wantPath := "bootpage/watchdog." + digest[:16] + ".js"
	if got := WatchdogPath(); got != wantPath {
		t.Errorf("WatchdogPath() = %q, want digest path %q", got, wantPath)
	}
	handler := WatchdogHandler()
	// Mounted under StripPrefix, only the exact digest path remains.
	mounted := http.StripPrefix("/gosx/assets", handler)

	rec := httptest.NewRecorder()
	mounted.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/gosx/assets/"+wantPath, nil))
	res := rec.Result()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: status %d", wantPath, res.StatusCode)
	}
	if string(body) != WatchdogSource() {
		t.Error("handler body must be the embedded watchdog bytes")
	}
	if ct := res.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/javascript") {
		t.Errorf("Content-Type = %q, want text/javascript", ct)
	}
	if etag := res.Header.Get("ETag"); etag != `"`+digest+`"` {
		t.Errorf("ETag = %q, want quoted digest", etag)
	}
	if cc := res.Header.Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("Cache-Control = %q, want immutable for a digest path", cc)
	}

	for _, tc := range []struct{ name, method, target string }{
		{"wrong path", http.MethodGet, "/bootpage/watchdog.js"},
		{"failed fetch path", http.MethodGet, "/bootpage/watchdog.deadbeefdeadbeef.js"},
		{"unstripped prefix", http.MethodGet, "/gosx/assets/" + wantPath},
		{"extra path segment", http.MethodGet, "/x/y/" + wantPath},
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.target, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", tc.name, rec.Code)
		}
	}
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/"+wantPath, nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST: status %d, want 405", rec.Code)
	}
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, "/"+wantPath, nil))
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Errorf("HEAD: status %d body %d bytes, want 200 with no body", rec.Code, rec.Body.Len())
	}
}

// TestWatchdogSizeBudget gates growth of the inline watchdog: every page
// using Watchdog() pays these bytes on every HTML response, so growth must
// be a deliberate decision. Budgets are the measured sizes (5389 raw,
// 2099 gzip -9 at the time of writing) plus 5%; update them in the same
// change that grows the script, with the new measurement in the commit.
func TestWatchdogSizeBudget(t *testing.T) {
	src := []byte(WatchdogSource())
	var buf bytes.Buffer
	w, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(src); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	t.Logf("watchdog inline script: %d raw, %d gzip-9", len(src), buf.Len())
	if len(src) > 5658 {
		t.Errorf("raw size %d exceeds budget 5658 (measured 5389 + 5%%)", len(src))
	}
	if buf.Len() > 2203 {
		t.Errorf("gzip size %d exceeds budget 2203 (measured 2099 + 5%%)", buf.Len())
	}
}
