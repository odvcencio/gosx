package route

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	gosxcss "m31labs.dev/gosx/css"
	"m31labs.dev/gosx/server"
)

const fileCSSMinifyFixture = `/*! licensekeep Acme */
:root {
  --gap: calc(100% - 10px);
  --accent: #fff;
}
.card , .card  >  .title {
  width: calc(1.5rem + 2px);
  background: url( "/img/a b.png" ) no-repeat , url(/img/b.png);
  content: "keep  double  spaces";
  font-family: "A  B", sans-serif;
}
@media (min-width: 600px) and (max-width: 900px) {
  .card { margin: calc(10px + 5%) ; color: var(--accent); }
}
`

func fileCSSMinifyFixtureFile(t *testing.T, css string) (string, cssFile) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "page.css")
	if err := os.WriteFile(path, []byte(css), 0o644); err != nil {
		t.Fatal(err)
	}
	file, ok := statCSSFileFresh(path)
	if !ok {
		t.Fatalf("stat failed for %s", path)
	}
	return path, file
}

func renderFileCSSNode(t *testing.T, file cssFile, layer server.CSSLayer, assets *fileCSSAssets) string {
	t.Helper()
	node, ok := fileCSSNode(t.TempDir(), file, layer, 0, assets)
	if !ok || node.IsZero() {
		t.Fatal("expected CSS node")
	}
	return gosx.RenderHTML(node)
}

func TestFileCSSMinifyProdPreservesSemantics(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "1")
	_, file := fileCSSMinifyFixtureFile(t, fileCSSMinifyFixture)
	html := renderFileCSSNode(t, file, server.CSSLayerPage, nil)

	if strings.Contains(html, "</style</style") {
		t.Fatalf("unexpected nested style close: %s", html)
	}
	if strings.Count(strings.ToLower(html), "</style") != 1 {
		t.Errorf("minified HTML must contain exactly the closing style tag: %s", html)
	}
	for _, want := range []string{
		"/*! licensekeep Acme */",
		"--gap: calc(100% - 10px)",
		"--accent: #fff",
		"width:calc(1.5rem + 2px)",
		`url(/img/a\ b.png)`,
		"url(/img/b.png)",
		`"keep  double  spaces"`,
		`"A  B"`,
		"@media(min-width:600px)and (max-width:900px)",
		"margin:calc(10px + 5%)",
		"color:var(--accent)",
	} {
		if !strings.Contains(html, want) {
			t.Errorf("minified CSS missing %q in %s", want, html)
		}
	}
	// Scoping survives minification (scope id is present in selectors).
	scope := fileCSSScopeID(file.path)
	if scope == "" || !strings.Contains(html, scope) {
		t.Errorf("scoped selector missing scope %q in %s", scope, html)
	}
}

func TestFileCSSDevUnchanged(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "0")
	_, file := fileCSSMinifyFixtureFile(t, fileCSSMinifyFixture)
	html := renderFileCSSNode(t, file, server.CSSLayerPage, nil)
	if !strings.Contains(html, "--gap: calc(100% - 10px)") || !strings.Contains(html, "\n") {
		t.Errorf("dev CSS should be unminified: %s", html)
	}
	if strings.Contains(html, "width:calc(1.5rem + 2px)") {
		t.Errorf("dev CSS unexpectedly minified: %s", html)
	}
}

func TestFileCSSMinifyModeIsolation(t *testing.T) {
	_, file := fileCSSMinifyFixtureFile(t, fileCSSMinifyFixture)

	t.Setenv("GOSX_STATIC_EXPORT", "0")
	devKey := fileCSSCacheKey(file.path, server.CSSLayerPage, 0)
	devHTML := renderFileCSSNode(t, file, server.CSSLayerPage, nil)

	t.Setenv("GOSX_STATIC_EXPORT", "1")
	prodKey := fileCSSCacheKey(file.path, server.CSSLayerPage, 0)
	prodHTML := renderFileCSSNode(t, file, server.CSSLayerPage, nil)

	if devKey == prodKey {
		t.Fatalf("cache keys must differ by mode: %q", devKey)
	}
	if devHTML == prodHTML {
		t.Fatalf("prod and dev nodes must differ:\n%s", prodHTML)
	}
	if !strings.Contains(prodHTML, "width:calc(1.5rem + 2px)") {
		t.Errorf("prod not minified: %s", prodHTML)
	}
	if strings.Contains(devHTML, "width:calc(1.5rem + 2px)") {
		t.Errorf("dev not preserved: %s", devHTML)
	}
	// Switching back returns the cached dev node unchanged.
	t.Setenv("GOSX_STATIC_EXPORT", "0")
	if got := renderFileCSSNode(t, file, server.CSSLayerPage, nil); got != devHTML {
		t.Errorf("dev cache not isolated:\n%s\nwant:\n%s", got, devHTML)
	}
}

func TestFileCSSMinifyExternalUnchanged(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "1")
	path, file := fileCSSMinifyFixtureFile(t, fileCSSMinifyFixture)
	assets := newFileCSSAssets("/css/")
	html := renderFileCSSNode(t, file, server.CSSLayerPage, assets)

	// Expected external payload is the original (extracted+scoped) text.
	original, _ := gosxcss.ExtractScene3DStyles(fileCSSMinifyFixture)
	original = gosxcss.ScopeCSS(original, fileCSSScopeID(path))
	wantKey := fmt.Sprintf("styles.%x.css", sha256.Sum256([]byte(original)))
	if !strings.Contains(html, wantKey) {
		t.Errorf("external href must hash original CSS %s, got %s", wantKey, html)
	}
	asset := assets.data[wantKey]
	if asset == nil {
		t.Fatalf("external asset for original CSS not registered: %s", html)
	}
	if string(asset.raw) != original {
		t.Errorf("external CSS changed:\n%s\nwant:\n%s", asset.raw, original)
	}
	if !strings.Contains(string(asset.raw), "calc(100% - 10px)") || !strings.Contains(string(asset.raw), "\n") {
		t.Errorf("external CSS should remain unminified: %s", asset.raw)
	}
	// Cache entry text (used for integrity/href on hits) is also original.
	cached, ok := fileCSSNodeCache.Load(fileCSSCacheKey(path, server.CSSLayerPage, 0))
	if !ok {
		t.Fatal("expected cache entry")
	}
	if entry, _ := cached.(cssNodeEntry); entry.text != original {
		t.Errorf("entry.text changed:\n%s\nwant:\n%s", entry.text, original)
	}
}

func TestMinifyFileCSSFallbacks(t *testing.T) {
	// Invalid CSS: esbuild errors -> original returned.
	bad := ".a { color: ; ;;; title: calc(100% - }"
	if got := minifyFileCSS(bad); got != bad {
		t.Errorf("invalid CSS should fall back unchanged, got %q", got)
	}
	// A string that would introduce </style must never be introduced by
	// minification when absent originally; minified output keeps safe text.
	safe := minifyFileCSS(".a { content: \"x\"; }")
	if strings.Contains(strings.ToLower(safe), "</style") {
		t.Errorf("minified CSS introduced </style: %s", safe)
	}
	if !strings.Contains(safe, `content:"x"`) {
		t.Errorf("unexpected minified output: %s", safe)
	}
	// License comments are preserved inline, not dropped.
	licensed := minifyFileCSS("/*! licensekeep-internal */\n.a { color: red; }")
	if !strings.Contains(licensed, "licensekeep-internal") {
		t.Errorf("license comment lost: %s", licensed)
	}
}
