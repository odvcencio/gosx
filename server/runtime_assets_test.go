package server

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
	"m31labs.dev/gosx/buildmanifest"
)

func TestRuntimeMountPrecedence(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "build"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build", "gosx-runtime.wasm"), []byte("runtime"), 0644); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, mount, path, method, body string
		status                          int
	}{
		{"exact", "/gosx/islands/Counter.json", "/gosx/islands/Counter.json", "GET", "mounted", 200},
		{"prefix", "/gosx/islands/", "/gosx/islands/Counter.json", "GET", "mounted", 200},
		{"post", "/gosx/islands/", "/gosx/islands/Counter.json", "POST", "mounted", 200},
		{"action", "/gosx/", "/gosx/action/save", "POST", "Method Not Allowed\n", 405},
		{"root", "/", "/gosx/runtime.wasm", "GET", "runtime", 200},
		{"override", "/gosx/", "/gosx/runtime.wasm", "GET", "mounted", 200},
		{"no fallback", "/gosx/", "/gosx/missing", "GET", "missing", 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app := New()
			app.SetRuntimeRoot(root)
			app.Mount(tc.mount, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.status == 404 {
					w.WriteHeader(404)
					_, _ = w.Write([]byte("missing"))
					return
				}
				_, _ = w.Write([]byte("mounted"))
			}))
			rec := httptest.NewRecorder()
			app.Build().ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != tc.status || rec.Body.String() != tc.body {
				t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
			}
		})
	}

}

func TestAppPreservesIslandProgramMediaTypeForCompressedSidecars(t *testing.T) {
	root := t.TempDir()
	assetsDir := filepath.Join(root, "assets", "islands")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	rawPath := filepath.Join(assetsDir, "Counter.abcd.gxi")
	body := []byte{0, 'G', 'X', 'I', 1, 2, 3, 4}
	if err := os.WriteFile(rawPath, body, 0644); err != nil {
		t.Fatal(err)
	}
	if err := writeTestGzip(rawPath+".gz", body); err != nil {
		t.Fatal(err)
	}
	if err := writeTestBrotli(rawPath+".br", body); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), []byte(`{"runtime":{},"islands":[],"css":[]}`), 0644); err != nil {
		t.Fatal(err)
	}

	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()
	for _, tc := range []struct {
		name            string
		acceptEncoding  string
		wantEncoding    string
		wantContentType string
		decode          func(io.Reader) ([]byte, error)
	}{
		{name: "identity", wantContentType: "application/octet-stream", decode: io.ReadAll},
		{name: "gzip", acceptEncoding: "gzip", wantEncoding: "gzip", wantContentType: "application/octet-stream", decode: func(r io.Reader) ([]byte, error) {
			reader, err := gzip.NewReader(r)
			if err != nil {
				return nil, err
			}
			defer reader.Close()
			return io.ReadAll(reader)
		}},
		{name: "brotli", acceptEncoding: "br", wantEncoding: "br", wantContentType: "application/octet-stream", decode: func(r io.Reader) ([]byte, error) {
			return io.ReadAll(brotli.NewReader(r))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/gosx/assets/islands/Counter.abcd.gxi", nil)
			if tc.acceptEncoding != "" {
				req.Header.Set("Accept-Encoding", tc.acceptEncoding)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", w.Code)
			}
			if got := w.Header().Get("Content-Type"); got != tc.wantContentType {
				t.Fatalf("Content-Type = %q, want %q", got, tc.wantContentType)
			}
			if got := w.Header().Get("Content-Encoding"); got != tc.wantEncoding {
				t.Fatalf("Content-Encoding = %q, want %q", got, tc.wantEncoding)
			}
			decoded, err := tc.decode(w.Body)
			if err != nil {
				t.Fatalf("decode %s response: %v", tc.name, err)
			}
			if string(decoded) != string(body) {
				t.Fatalf("decoded body = %x, want %x", decoded, body)
			}
		})
	}
}

func TestRuntimeManifestDirectAssetPathUsesDistAssetsForAppRoot(t *testing.T) {
	root := t.TempDir()
	assetPath := filepath.Join(root, "dist", "assets", "runtime", "bootstrap-feature-scene3d-webgpu.hash.js")
	if err := os.MkdirAll(filepath.Dir(assetPath), 0755); err != nil {
		t.Fatalf("mkdir asset dir: %v", err)
	}
	if err := os.WriteFile(assetPath, []byte("webgpu"), 0644); err != nil {
		t.Fatalf("write asset: %v", err)
	}

	got, ok := runtimeManifestDirectAssetPath(root, "assets/runtime/bootstrap-feature-scene3d-webgpu.hash.js")
	if !ok {
		t.Fatal("expected dist runtime asset to resolve")
	}
	if got != assetPath {
		t.Fatalf("asset path = %q, want %q", got, assetPath)
	}
}

func TestDevVersionedRuntimeAssetsPreferStagedFilesOverOldDist(t *testing.T) {
	t.Setenv("GOSX_DEV", "1")
	root := t.TempDir()
	buildDir := filepath.Join(root, "build")
	assetsDir := filepath.Join(root, "dist", "assets", "runtime")
	for _, dir := range []string{buildDir, assetsDir} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"bootstrap-runtime.js", "bootstrap-feature-engines.js", "gosx-runtime.wasm"} {
		if err := os.WriteFile(filepath.Join(buildDir, name), []byte("current "+name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"old-runtime.js", "old-engines.js", "old-runtime.wasm"} {
		if err := os.WriteFile(filepath.Join(assetsDir, name), []byte("stale "+name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	manifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		BootstrapRuntime:        buildmanifest.HashedAsset{File: "old-runtime.js"},
		BootstrapFeatureEngines: buildmanifest.HashedAsset{File: "old-engines.js"},
		WASM:                    buildmanifest.HashedAsset{File: "old-runtime.wasm"},
	}}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dist", "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}
	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()
	for _, tc := range []struct{ url, body string }{
		{"/gosx/bootstrap-runtime.js?v=current", "current bootstrap-runtime.js"},
		{"/gosx/bootstrap-feature-engines.js?v=current", "current bootstrap-feature-engines.js"},
		{"/gosx/runtime.wasm?v=current", "current gosx-runtime.wasm"},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tc.url, nil))
		if w.Code != http.StatusOK || w.Body.String() != tc.body {
			t.Errorf("%s: status=%d body=%q, want 200 and %q", tc.url, w.Code, w.Body.String(), tc.body)
		}
		if got := w.Header().Get("Cache-Control"); !strings.Contains(got, "no-store") {
			t.Errorf("%s: cache control %q must not cache a dev asset", tc.url, got)
		}
	}
}

func TestRuntimeManifestDirectAssetPathRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	if got, ok := runtimeManifestDirectAssetPath(root, "assets/../secret.js"); ok || got != "" {
		t.Fatalf("traversal path resolved to %q", got)
	}
}

// TestAppServesBootstrapFeatureTextlayoutChunk proves the lazily-fetched
// text-layout feature chunk resolves through the build manifest, matches the
// controllers chunk's content type, and negotiates brotli/gzip sidecars the
// same way every other feature chunk does.
func TestAppServesBootstrapFeatureTextlayoutChunk(t *testing.T) {
	root := t.TempDir()
	assetsDir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	rawPath := filepath.Join(assetsDir, "bootstrap-feature-textlayout.7777.js")
	body := []byte("window.__gosx_text_layout_engine = {};")
	if err := os.WriteFile(rawPath, body, 0644); err != nil {
		t.Fatal(err)
	}
	if err := writeTestGzip(rawPath+".gz", body); err != nil {
		t.Fatal(err)
	}
	if err := writeTestBrotli(rawPath+".br", body); err != nil {
		t.Fatal(err)
	}
	manifest := buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			BootstrapFeatureTextlayout: buildmanifest.HashedAsset{
				File: "bootstrap-feature-textlayout.7777.js",
				Hash: "7777",
				Size: int64(len(body)),
			},
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}

	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-textlayout.js?v=7777", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("expected JS content type, got %q", got)
	}
	if w.Body.Len() == 0 {
		t.Fatal("expected non-empty body")
	}

	// The client falls back to the literal, unversioned path when it has no
	// hash to append. That path must also resolve, not 404.
	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-textlayout.js", nil)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for unversioned literal path, got %d", w.Code)
	}
	if got := w.Body.String(); got != string(body) {
		t.Fatalf("unexpected unversioned body %q", got)
	}

	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-textlayout.js?v=7777", nil)
	req.Header.Set("Accept-Encoding", "gzip, br")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for brotli negotiation, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Encoding"); got != "br" {
		t.Fatalf("expected brotli content encoding, got %q", got)
	}
	decoded, err := io.ReadAll(brotli.NewReader(w.Body))
	if err != nil {
		t.Fatalf("read brotli body: %v", err)
	}
	if string(decoded) != string(body) {
		t.Fatalf("unexpected brotli body %q", decoded)
	}

	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-textlayout.js?v=7777", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for gzip negotiation, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("expected gzip content encoding, got %q", got)
	}
}

// TestAppServesBootstrapFeatureScene3DWebGLChunk proves the lazily-fetched
// WebGL PBR renderer chunk resolves through the build manifest and
// negotiates brotli/gzip sidecars the same way its WebGPU sibling does.
// Without this plumbing, ensureWebGLFeatureLoaded gets a 404 and every
// WebGL Scene3D page silently downgrades to the legacy vertex-color
// renderer instead of PBR.
func TestAppServesBootstrapFeatureScene3DWebGLChunk(t *testing.T) {
	root := t.TempDir()
	assetsDir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	rawPath := filepath.Join(assetsDir, "bootstrap-feature-scene3d-webgl.8888.js")
	body := []byte("window.__gosx_scene3d_webgl_pbr = {};")
	if err := os.WriteFile(rawPath, body, 0644); err != nil {
		t.Fatal(err)
	}
	if err := writeTestGzip(rawPath+".gz", body); err != nil {
		t.Fatal(err)
	}
	if err := writeTestBrotli(rawPath+".br", body); err != nil {
		t.Fatal(err)
	}
	manifest := buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			BootstrapFeatureScene3DWebGL: buildmanifest.HashedAsset{
				File: "bootstrap-feature-scene3d-webgl.8888.js",
				Hash: "8888",
				Size: int64(len(body)),
			},
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}

	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-webgl.js?v=8888", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("expected JS content type, got %q", got)
	}
	if w.Body.Len() == 0 {
		t.Fatal("expected non-empty body")
	}

	// ensureWebGLFeatureLoaded falls back to the literal, unversioned path
	// when it has no content hash to append. That path must also resolve.
	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-webgl.js", nil)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for unversioned literal path, got %d", w.Code)
	}
	if got := w.Body.String(); got != string(body) {
		t.Fatalf("unexpected unversioned body %q", got)
	}

	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-webgl.js?v=8888", nil)
	req.Header.Set("Accept-Encoding", "gzip, br")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for brotli negotiation, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Encoding"); got != "br" {
		t.Fatalf("expected brotli content encoding, got %q", got)
	}
	decoded, err := io.ReadAll(brotli.NewReader(w.Body))
	if err != nil {
		t.Fatalf("read brotli body: %v", err)
	}
	if string(decoded) != string(body) {
		t.Fatalf("unexpected brotli body %q", decoded)
	}

	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-webgl.js?v=8888", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for gzip negotiation, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("expected gzip content encoding, got %q", got)
	}
}

// TestAppServesBootstrapFeatureScene3DInstanceStreamChunk is a regression
// test: bootstrap-feature-scene3d-instance-stream.js (the opt-in binary
// instance-transform chunk, see client/runtime/scene3d/instance-stream.ts)
// used to be absent from every stage of the build/serve pipeline, so a page
// that called window.__gosx_scene3d_instance_stream_bridge, or the
// build.json manifest entry a matching client fetch relies on, 404ed. This
// pins the same manifest-driven path cmd/gosx/build.go now writes into
// build.json actually resolves to a servable file.
func TestAppServesBootstrapFeatureScene3DInstanceStreamChunk(t *testing.T) {
	root := t.TempDir()
	assetsDir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	rawPath := filepath.Join(assetsDir, "bootstrap-feature-scene3d-instance-stream.9999.js")
	body := []byte("window.__gosx_scene3d_instance_stream_bridge = {};")
	if err := os.WriteFile(rawPath, body, 0644); err != nil {
		t.Fatal(err)
	}
	manifest := buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			BootstrapFeatureScene3DInstanceStream: buildmanifest.HashedAsset{
				File: "bootstrap-feature-scene3d-instance-stream.9999.js",
				Hash: "9999",
				Size: int64(len(body)),
			},
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}

	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()

	req := httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-instance-stream.js?v=9999", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	if got := w.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("expected JS content type, got %q", got)
	}
	if got := w.Body.String(); got != string(body) {
		t.Fatalf("unexpected body %q", got)
	}

	// serveRuntimeAsset also tries runtimeCompatBuiltPath (the
	// manifest-driven production lookup) unconditionally, not just when a
	// ?v= query string is present; confirm the unversioned literal path
	// resolves through that path too instead of 404ing.
	req = httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-scene3d-instance-stream.js", nil)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code == http.StatusNotFound {
		t.Fatalf("expected the unversioned literal path to resolve, got 404")
	}
}

// TestAppServesBootstrapFeatureScene3DInstanceStreamChunkCacheControlMatchesCommandChunk
// is a regression test for the caching half of the instance-stream chunk's
// wiring: before island/island.go advertised a versioned URL for this chunk
// (SetBootstrapFeatureScene3DInstanceStreamPath, the versionCompatRuntimePath
// switch, and the data-gosx-scene3d-instance-stream-url attribute), a page
// could only reach the chunk through a hand-written, UNVERSIONED <script>
// tag. serveRuntimeAsset still resolves that plain path through
// runtimeCompatSourcePath's dev-source fallback with a "no-cache,
// no-store, must-revalidate" header when a dev source tree is present (the
// gosx repo's own example apps; see the client/js fallback in
// runtimeCompatSourcePath) -- so serving it was never the missing piece.
// What was missing was any URL that carried a content hash at all: with no
// ?v= query, a request could never reach the "public, max-age=31536000,
// immutable" branch a real production deploy relies on to cache the chunk
// forever. This test pins that the instance-stream chunk now gets exactly
// the same plain-vs-versioned Cache-Control split the already-shipped
// command chunk gets, from the same server code path.
func TestAppServesBootstrapFeatureScene3DInstanceStreamChunkCacheControlMatchesCommandChunk(t *testing.T) {
	root := t.TempDir()

	// A dev source tree, the same shape runtimeCompatSourcePath's "bootstrap"
	// prefix fallback reads (root/client/js/<name>). This is what lets a
	// PLAIN (no ?v=) request resolve as "under active development, do not
	// cache" instead of falling through to the unconditional
	// runtimeCompatBuiltPath branch, which cannot tell a stale plain URL
	// from a fresh one and would cache either for a year.
	clientJSDir := filepath.Join(root, "client", "js")
	if err := os.MkdirAll(clientJSDir, 0755); err != nil {
		t.Fatal(err)
	}
	commandDevBody := []byte("window.__gosx_scene3d_command_bridge = { dev: true };")
	if err := os.WriteFile(filepath.Join(clientJSDir, "bootstrap-feature-scene3d-command.js"), commandDevBody, 0644); err != nil {
		t.Fatal(err)
	}
	instanceStreamDevBody := []byte("window.__gosx_scene3d_instance_stream_apply = function() {};")
	if err := os.WriteFile(filepath.Join(clientJSDir, "bootstrap-feature-scene3d-instance-stream.js"), instanceStreamDevBody, 0644); err != nil {
		t.Fatal(err)
	}

	assetsDir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	commandBuiltBody := []byte("window.__gosx_scene3d_command_bridge = { built: true };")
	if err := os.WriteFile(filepath.Join(assetsDir, "bootstrap-feature-scene3d-command.7777.js"), commandBuiltBody, 0644); err != nil {
		t.Fatal(err)
	}
	instanceStreamBuiltBody := []byte("window.__gosx_scene3d_instance_stream_apply = function() { return true; };")
	if err := os.WriteFile(filepath.Join(assetsDir, "bootstrap-feature-scene3d-instance-stream.8888.js"), instanceStreamBuiltBody, 0644); err != nil {
		t.Fatal(err)
	}

	manifest := buildmanifest.Manifest{
		Runtime: buildmanifest.RuntimeAssets{
			BootstrapFeatureScene3DCommand: buildmanifest.HashedAsset{
				File: "bootstrap-feature-scene3d-command.7777.js",
				Hash: "7777",
				Size: int64(len(commandBuiltBody)),
			},
			BootstrapFeatureScene3DInstanceStream: buildmanifest.HashedAsset{
				File: "bootstrap-feature-scene3d-instance-stream.8888.js",
				Hash: "8888",
				Size: int64(len(instanceStreamBuiltBody)),
			},
		},
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}

	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()

	fetch := func(target string) (int, string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, target, nil)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w.Code, w.Header().Get("Cache-Control")
	}

	commandVersionedCode, commandVersionedCache := fetch("/gosx/bootstrap-feature-scene3d-command.js?v=7777")
	commandPlainCode, commandPlainCache := fetch("/gosx/bootstrap-feature-scene3d-command.js")
	instanceStreamVersionedCode, instanceStreamVersionedCache := fetch("/gosx/bootstrap-feature-scene3d-instance-stream.js?v=8888")
	instanceStreamPlainCode, instanceStreamPlainCache := fetch("/gosx/bootstrap-feature-scene3d-instance-stream.js")

	for _, c := range []struct {
		name string
		code int
	}{
		{"command versioned", commandVersionedCode},
		{"command plain", commandPlainCode},
		{"instance-stream versioned", instanceStreamVersionedCode},
		{"instance-stream plain", instanceStreamPlainCode},
	} {
		if c.code != http.StatusOK {
			t.Fatalf("%s: expected 200, got %d", c.name, c.code)
		}
	}

	const immutable = "public, max-age=31536000, immutable"
	const devCache = "no-cache, no-store, must-revalidate"

	if commandVersionedCache != immutable {
		t.Fatalf("command chunk ?v= Cache-Control = %q, want %q (test setup assumption broken)", commandVersionedCache, immutable)
	}
	if commandPlainCache != devCache {
		t.Fatalf("command chunk plain Cache-Control = %q, want %q (test setup assumption broken)", commandPlainCache, devCache)
	}

	if instanceStreamVersionedCache != commandVersionedCache {
		t.Fatalf("instance-stream chunk ?v= Cache-Control = %q, want to match command chunk's %q", instanceStreamVersionedCache, commandVersionedCache)
	}
	if instanceStreamPlainCache != commandPlainCache {
		t.Fatalf("instance-stream chunk plain Cache-Control = %q, want to match command chunk's %q -- a plain request must not be cached as immutable", instanceStreamPlainCache, commandPlainCache)
	}
	if instanceStreamVersionedCache == instanceStreamPlainCache {
		t.Fatalf("instance-stream chunk: versioned and plain requests both got %q; a ?v= request must be immutable and a plain request must not", instanceStreamVersionedCache)
	}
}

// TestAppServesManifestFeatureChunk pins the generic lookup: a chunk named in
// build.json runtime.features is served at /gosx/bootstrap-feature-<name>.js
// without a dedicated switch case.
func TestAppServesManifestFeatureChunk(t *testing.T) {
	root := t.TempDir()
	assetsDir := filepath.Join(root, "assets", "runtime")
	if err := os.MkdirAll(assetsDir, 0755); err != nil {
		t.Fatal(err)
	}
	body := []byte("window.__gosx_register_bootstrap_feature('engine-bridge', function(){});")
	if err := os.WriteFile(filepath.Join(assetsDir, "bootstrap-feature-engine-bridge.abcd.js"), body, 0644); err != nil {
		t.Fatal(err)
	}
	manifest := buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		Features: map[string]buildmanifest.HashedAsset{
			"engine-bridge": {File: "bootstrap-feature-engine-bridge.abcd.js", Hash: "abcd", Size: int64(len(body))},
		},
	}}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build.json"), data, 0644); err != nil {
		t.Fatal(err)
	}
	app := New()
	app.SetRuntimeRoot(root)
	handler := app.Build()
	for _, target := range []string{"/gosx/bootstrap-feature-engine-bridge.js", "/gosx/bootstrap-feature-engine-bridge.js?v=abcd"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, target, nil))
		if w.Code != http.StatusOK || w.Body.String() != string(body) {
			t.Fatalf("GET %s = %d %q", target, w.Code, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/gosx/bootstrap-feature-painter.js", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("unlisted feature chunk = %d, want 404", w.Code)
	}
}

func TestServeRuntimeFileSkipsStaleCompressedSidecar(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "patch.js")
	if err := os.WriteFile(src, []byte("new-source"), 0644); err != nil {
		t.Fatal(err)
	}
	gz := src + ".gz"
	if err := os.WriteFile(gz, []byte("old-gzip-bytes"), 0644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(gz, old, old); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/gosx/patch.js", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	w := httptest.NewRecorder()
	serveRuntimeFileWithCompression(w, req, src, true)
	if got := w.Header().Get("Content-Encoding"); got != "" {
		t.Fatalf("expected identity for stale sidecar, got Content-Encoding %q body %q", got, w.Body.String())
	}
	if got := w.Body.String(); got != "new-source" {
		t.Fatalf("expected source body, got %q", got)
	}
}

func TestServeRuntimeFileSkipsSidecarWithEqualTimestamp(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "patch.js")
	if err := os.WriteFile(src, []byte("new-source"), 0644); err != nil {
		t.Fatal(err)
	}
	gz := src + ".gz"
	if err := writeTestGzip(gz, []byte("old-source")); err != nil {
		t.Fatal(err)
	}
	stamp := time.Unix(1700000000, 0)
	if err := os.Chtimes(src, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(gz, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if freshSidecar(src, gz, stamp) {
		t.Fatal("sidecar with timestamp equal to source treated as fresh")
	}
	for _, encoding := range []string{"", "gzip"} {
		req := httptest.NewRequest(http.MethodGet, "/gosx/patch.js", nil)
		if encoding != "" {
			req.Header.Set("Accept-Encoding", encoding)
		}
		w := httptest.NewRecorder()
		serveRuntimeFileWithCompression(w, req, src, true)
		if got := w.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("encoding %q: expected identity for equal-timestamp sidecar, got Content-Encoding %q", encoding, got)
		}
		if got := w.Body.String(); got != "new-source" {
			t.Fatalf("encoding %q: expected new source body, got %q", encoding, got)
		}
	}
	if err := writeTestGzip(gz, []byte("new-source")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(gz, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if !freshSidecar(src, gz, stamp) {
		t.Fatal("sidecar with equal timestamp but matching content treated as stale")
	}
}
