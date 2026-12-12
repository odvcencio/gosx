package main

import (
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestRewriteStaticExportHTMLHashesPublicStylesheets(t *testing.T) {
	assets := map[string]HashedAsset{
		"/style.css": {File: "style.1111222233334444.css"},
		"/menus.css": {File: "menus.aaaa555566667777.css"},
		"/css/a.css": {File: "css/a.9999000011112222.css"},
	}
	existing := map[string]bool{
		"/style.1111222233334444.css": true,
		"/menus.aaaa555566667777.css": true,
		// Intentionally omit /css/a.9999000011112222.css to verify fallback guard.
	}
	opts := staticRewriteOptions{
		PublicAssets: assets,
		AssetExists:  func(rel string) bool { return existing[rel] },
	}
	input := `<!doctype html><html><head>` +
		`<link rel="stylesheet" href="/style.css">` +
		`<link rel="preload" as="style" href="/menus.css?v=1">` +
		`<link rel="stylesheet" href="/css/a.css">` +
		`<link rel="stylesheet" href="https://cdn.example/ext.css">` +
		`</head><body><a href="/style.css">raw link</a></body></html>`

	rootOut, err := rewriteStaticExportHTMLWith("/", input, opts)
	if err != nil {
		t.Fatalf("rewrite root: %v", err)
	}
	for _, want := range []string{
		`href="style.1111222233334444.css"`,
		`href="menus.aaaa555566667777.css?v=1"`,
		`href="css/a.css"`,
		`href="https://cdn.example/ext.css"`,
		`<a href="style.css">raw link</a>`,
	} {
		if !strings.Contains(rootOut, want) {
			t.Fatalf("root output missing %q:\n%s", want, rootOut)
		}
	}

	nestedOut, err := rewriteStaticExportHTMLWith("/docs/guide", input, opts)
	if err != nil {
		t.Fatalf("rewrite nested: %v", err)
	}
	if !strings.Contains(nestedOut, `href="../../style.1111222233334444.css"`) {
		t.Fatalf("nested output did not relativize hashed stylesheet:\n%s", nestedOut)
	}

	prefixedOpts := staticRewriteOptions{
		Prefix:       "/games/demo",
		PublicAssets: assets,
		AssetExists:  func(rel string) bool { return existing[rel] },
	}
	prefixedIn := `<!doctype html><html><head><link rel="stylesheet" href="/games/demo/style.css"></head><body></body></html>`
	prefixedOut, err := rewriteStaticExportHTMLWith("/games/demo/", prefixedIn, prefixedOpts)
	if err != nil {
		t.Fatalf("rewrite prefixed: %v", err)
	}
	if !strings.Contains(prefixedOut, `href="style.1111222233334444.css"`) {
		t.Fatalf("prefixed output missing hashed stylesheet:\n%s", prefixedOut)
	}
}

func TestExternalizeLargeStaticManifest(t *testing.T) {
	dir := t.TempDir()

	smallPayload := `{"runtime":{"path":"gosx/assets/runtime/app.wasm"},"islands":[]}`
	smallPage := `<!doctype html><html><head><title>Small</title></head><body><script id="gosx-manifest" type="application/json">` + smallPayload + `</script></body></html>`
	kept, err := externalizeLargeStaticManifest(dir, "/", "", smallPage, staticExternalManifestThreshold)
	if err != nil {
		t.Fatalf("small manifest: %v", err)
	}
	if kept != smallPage {
		t.Fatalf("small manifest below threshold should remain inline")
	}

	largePayload := `{"runtime":{"path":"gosx/assets/runtime/app.wasm"},"engines":[{"id":"scene","props":{"blob":"` + strings.Repeat("a", 80*1024) + `"}}]}`
	largePage := `<!doctype html><html><head><title>Large</title></head><body><script id="gosx-manifest" type="application/json">` + largePayload + `</script></body></html>`
	wantHash := contentHash([]byte(largePayload))
	wantRel := "gosx/assets/manifest." + wantHash + ".json"

	out, err := externalizeLargeStaticManifest(dir, "/", "", largePage, staticExternalManifestThreshold)
	if err != nil {
		t.Fatalf("large manifest: %v", err)
	}
	if strings.Contains(out, strings.Repeat("a", 128)) {
		t.Fatalf("large manifest payload still inline in HTML")
	}
	wantTag := `<script id="gosx-manifest" type="application/json" data-gosx-manifest-src="` + wantRel + `">{}</script>`
	if !strings.Contains(out, wantTag) {
		t.Fatalf("expected externalized script tag %q, got:\n%s", wantTag, out)
	}
	wantPreload := `<link rel="preload" as="fetch" href="` + wantRel + `" crossorigin="anonymous"></head>`
	if !strings.Contains(out, wantPreload) {
		t.Fatalf("expected preload link before </head> %q, got:\n%s", wantPreload, out)
	}
	written, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(wantRel)))
	if err != nil {
		t.Fatalf("read externalized manifest: %v", err)
	}
	if string(written) != largePayload {
		t.Fatalf("externalized manifest bytes mismatch (got %d bytes, want %d)", len(written), len(largePayload))
	}

	nestedOut, err := externalizeLargeStaticManifest(dir, "/docs/guide", "", largePage, staticExternalManifestThreshold)
	if err != nil {
		t.Fatalf("nested externalize: %v", err)
	}
	if !strings.Contains(nestedOut, `data-gosx-manifest-src="../../`+wantRel+`"`) {
		t.Fatalf("expected relative manifest src for nested route, got:\n%s", nestedOut)
	}
}

func TestAuditStaticServerEndpointsScansExternalManifest(t *testing.T) {
	dir := t.TempDir()
	manifestRel := "gosx/assets/manifest.1234567890abcdef.json"
	manifestPath := filepath.Join(dir, filepath.FromSlash(manifestRel))
	if err := os.MkdirAll(filepath.Dir(manifestPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, []byte(`{"actions":{"save":"/_gosx/action/save"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	page := `<!doctype html><html><head></head><body><script id="gosx-manifest" type="application/json" data-gosx-manifest-src="` + manifestRel + `">{}</script></body></html>`
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(page), 0o644); err != nil {
		t.Fatal(err)
	}

	findings, err := auditStaticServerEndpoints(dir)
	if err != nil {
		t.Fatalf("auditStaticServerEndpoints: %v", err)
	}
	if len(findings) != 1 || !strings.Contains(findings[0], "/_gosx/action/save") {
		t.Fatalf("expected finding for /_gosx/action/save inside external manifest, got: %v", findings)
	}
}

func TestWriteSingleFileReInlinesExternalManifest(t *testing.T) {
	dir := t.TempDir()
	outPath := filepath.Join(t.TempDir(), "bundle.html")

	largePayload := `{"runtime":{"path":"gosx/assets/runtime/app.wasm"},"engines":[{"id":"scene","props":{"blob":"` + strings.Repeat("z", 70*1024) + `"}}]}`
	page := `<!doctype html><html><head><title>Game</title><link rel="stylesheet" href="style.abcdef0123456789.css"></head><body><script id="gosx-manifest" type="application/json">` + largePayload + `</script></body></html>`
	externalized, err := externalizeLargeStaticManifest(dir, "/", "", page, staticExternalManifestThreshold)
	if err != nil {
		t.Fatalf("externalize: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(externalized), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "style.abcdef0123456789.css"), []byte("body{color:white}"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := writeSingleFile(dir, outPath)
	if err != nil {
		t.Fatalf("writeSingleFile: %v", err)
	}
	if res.Files != 1 {
		t.Fatalf("expected single file to pack only style.abcdef0123456789.css (not external manifest), got %d files", res.Files)
	}

	rawHTML, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`(?s)<script id="package" type="application/octet-stream">(.*?)</script>`)
	m := re.FindSubmatch(rawHTML)
	if m == nil {
		t.Fatal("single-file HTML missing package script")
	}
	packed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(m[1])))
	if err != nil {
		t.Fatalf("decode package base64: %v", err)
	}
	gz, err := gzip.NewReader(strings.NewReader(string(packed)))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gz.Close()
	unpacked, err := io.ReadAll(gz)
	if err != nil {
		t.Fatalf("gunzip: %v", err)
	}
	var payload singleFilePayload
	if err := json.Unmarshal(unpacked, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if strings.Contains(payload.Page, "data-gosx-manifest-src") {
		t.Fatalf("single-file page should not retain data-gosx-manifest-src")
	}
	if strings.Contains(payload.Page, `rel="preload" as="fetch"`) {
		t.Fatalf("single-file page should strip external manifest preload link")
	}
	if !strings.Contains(payload.Page, largePayload) {
		t.Fatalf("single-file page did not re-inline external manifest JSON")
	}
	for name := range payload.Assets {
		if strings.HasPrefix(name, "gosx/assets/manifest.") {
			t.Fatalf("single-file assets should not duplicate externalized manifest: %s", name)
		}
	}
}
