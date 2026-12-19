package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
)

func TestISRPrecompressedHitThroughApp(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "static"), 0755); err != nil {
		t.Fatal(err)
	}
	writeISRManifest(t, root, isrManifest{Routes: []isrRoute{{Path: "/", File: "index.html", RevalidateSeconds: 60}}})
	app := New()
	app.SetRuntimeRoot(root)
	app.EnableISR()
	app.Page("GET /", func(*Context) gosx.Node { return gosx.El("main", gosx.Text(strings.Repeat("content ", 300))) })
	handler := app.Build()
	for i, mode := range []string{"MISS", "HIT"} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("Accept-Encoding", "br")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != http.StatusOK || w.Header().Get("X-GoSX-ISR") != mode || w.Header().Get("Content-Encoding") != "br" {
			t.Fatalf("request %d: status=%d headers=%v", i, w.Code, w.Header())
		}
		artifact, ok := app.isr.artifact("/")
		if !ok {
			t.Fatal("missing artifact")
		}
		app.isr.variantsMu.RLock()
		variant := app.isr.variants[artifact.variantKey()].br
		app.isr.variantsMu.RUnlock()
		if len(variant) == 0 || !bytes.Equal(w.Body.Bytes(), variant) {
			t.Fatal("did not serve cached Brotli bytes")
		}
	}
}

func TestISRPrecompressedVariants(t *testing.T) {
	root := t.TempDir()
	store := NewInMemoryISRStore()
	cfg := &isrConfig{}
	artifact := isrArtifact{staticDir: root, bundleRoot: root, store: store, page: isrRoute{Path: "/", File: "index.html"}}
	body := bytes.Repeat([]byte("<p>public ISR content</p>"), 100)
	info, err := cfg.regenerate(artifact, nil, nil, func(w http.ResponseWriter, r *http.Request, _ bool) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(body)
	})
	if err != nil {
		t.Fatal(err)
	}
	artifact.modTime = info.ModTime
	variants := cfg.variants[artifact.variantKey()]
	if len(variants.br) == 0 || len(variants.gzip) == 0 {
		t.Fatal("variants not generated")
	}
	handler := CompressionMiddleware()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"page"`)
		w.Header().Add("Vary", "Origin")
		cfg.serve(w, r, artifact, "HIT", true)
	}))
	for _, tc := range []struct {
		name, accept, cookie, method, rangeHeader, etag, encoding string
		status                                                    int
		expected                                                  []byte
	}{
		{"br", "gzip, br", "", "GET", "", `W/"page"`, "br", 200, variants.br},
		{"gzip", "br;q=0, gzip", "", "GET", "", `W/"page"`, "gzip", 200, variants.gzip},
		{"cookie", "br", "preference=dark", "GET", "", `W/"page"`, "br", 200, variants.br},
		{"identity", "identity", "", "GET", "", `"page"`, "", 200, body},
		{"head", "br", "", "HEAD", "", `"page"`, "", 200, nil},
		{"range", "br", "", "GET", "bytes=0-9", `"page"`, "", 206, body[:10]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, "/", nil)
			r.Header.Set("Accept-Encoding", tc.accept)
			r.Header.Set("Cookie", tc.cookie)
			r.Header.Set("Range", tc.rangeHeader)
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.status || w.Header().Get("Content-Encoding") != tc.encoding || w.Header().Get("ETag") != tc.etag || !bytes.Equal(w.Body.Bytes(), tc.expected) {
				t.Fatalf("status=%d headers=%v body len=%d", w.Code, w.Header(), w.Body.Len())
			}
			vary := strings.Join(w.Header().Values("Vary"), ",")
			if !strings.Contains(vary, "Origin") || !strings.Contains(vary, "Accept-Encoding") {
				t.Fatalf("Vary = %s", vary)
			}
			if tc.encoding != "" {
				if w.Header().Get("Content-Length") != strconv.Itoa(len(tc.expected)) {
					t.Fatalf("encoded length: %v", w.Header())
				}
				if !bytes.Equal(decodeCompressedResponse(t, tc.encoding, w.Body.Bytes()), body) {
					t.Fatal("decoded body differs")
				}
			}
		})
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept-Encoding", "br")
	r.Header.Set("If-None-Match", `"page"`)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != `W/"page"` || w.Header().Get("Content-Encoding") != "" {
		t.Fatalf("conditional response: %d %v", w.Code, w.Header())
	}
}

func TestISRPrecompressionEligibilityAndReplacement(t *testing.T) {
	body := bytes.Repeat([]byte("<p>content</p>"), 100)
	for _, tc := range []struct {
		name    string
		body    []byte
		headers http.Header
	}{
		{"small", []byte("small"), http.Header{}},
		{"binary", body, http.Header{"Content-Type": {"image/png"}}},
		{"encoded", body, http.Header{"Content-Encoding": {"gzip"}}},
		{"cookie", body, http.Header{"Set-Cookie": {"session=value"}}},
		{"nonce", append(bytes.Clone(body), []byte(`<script nonce="abc">`)...), http.Header{}},
		{"nonce policy", body, http.Header{"Content-Security-Policy": {"script-src 'nonce-abc'"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if v := precompressISR(tc.body, tc.headers); v.body != nil {
				t.Fatal("ineligible response was cached")
			}
		})
	}
	root := t.TempDir()
	cfg := &isrConfig{}
	art := isrArtifact{staticDir: root, bundleRoot: root, store: NewInMemoryISRStore(), page: isrRoute{Path: "/", File: "index.html"}}
	render := func(data []byte) ISRArtifactInfo {
		info, err := cfg.regenerate(art, nil, nil, func(w http.ResponseWriter, _ *http.Request, _ bool) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write(data)
		})
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	first := render(body)
	old := art
	old.modTime, old.body = first.ModTime, bytes.Clone(body)
	secondBody := bytes.Repeat([]byte("<p>replacement</p>"), 100)
	second := render(secondBody)
	if second.ModTime.Equal(first.ModTime) {
		t.Fatal("expected a new modification time")
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept-Encoding", "br")
	cfg.serve(w, r, old, "STALE", true)
	if w.Header().Get("Content-Encoding") != "" || !bytes.Equal(w.Body.Bytes(), body) {
		t.Fatal("stale snapshot used the replacement encoding")
	}
	render([]byte("small"))
	if _, ok := cfg.variants[art.variantKey()]; ok {
		t.Fatal("ineligible replacement retained variants")
	}
}
