package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/internal/assetmeasure"
	"m31labs.dev/gosx/internal/bundlepolicy"
	"m31labs.dev/gosx/runtimetest"
)

func TestRunExportWritesStaticBundleForStarterApp(t *testing.T) {
	// The test checks exported pages, the manifest and the navigation asset, not runtime bytes.
	useFakePrebuiltRuntime(t)
	dir := filepath.Join(t.TempDir(), "export-app")
	if err := RunInit(dir, "example.com/export-app", ""); err != nil {
		t.Fatal(err)
	}
	addLocalGoSXReplace(t, dir)
	mustWriteFile(t, filepath.Join(dir, "app", "route.config.json"), `{"prerender":true}`)
	tidyModule(t, dir)

	if err := RunExport(dir); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		"dist/go.mod",
		"dist/static/index.html",
		"dist/static/stack/index.html",
		"dist/static/404.html",
		"dist/static/styles.css",
		"dist/export.json",
	} {
		if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
			t.Fatalf("expected export artifact %s: %v", rel, err)
		}
	}
	asset := filepath.Join(dir, "dist", "static", filepath.FromSlash(strings.TrimPrefix(runtimehost.ManagedNavigationAsset.Path, "/")))
	if got := readFile(t, asset); got != string(runtimetest.ReadFile(t, "navigation-managed.js")) {
		t.Fatal("exported navigation runtime differs from the embedded runtime")
	}
	for _, suffix := range []string{".gz", ".br"} {
		if _, err := os.Stat(asset + suffix); err != nil {
			t.Fatalf("missing navigation sidecar %s: %v", suffix, err)
		}
	}

	indexHTML := readFile(t, filepath.Join(dir, "dist", "static", "index.html"))
	for _, snippet := range []string{
		"<title>My GoSX App</title>",
		"GoSX Starter",
		`href="styles.` + contentHash([]byte(stylesTemplate())) + `.css"`,
	} {
		if !strings.Contains(indexHTML, snippet) {
			t.Fatalf("expected %q in exported index.html", snippet)
		}
	}
	stackHTML := readFile(t, filepath.Join(dir, "dist", "static", "stack", "index.html"))
	if !strings.Contains(stackHTML, `href="../styles.`+contentHash([]byte(stylesTemplate()))+`.css"`) {
		t.Fatalf("expected relative stylesheet url in nested export page, got %q", stackHTML)
	}

	notFoundHTML := readFile(t, filepath.Join(dir, "dist", "static", "404.html"))
	if !strings.Contains(notFoundHTML, "Page not found") {
		t.Fatalf("expected exported 404 page, got %q", notFoundHTML)
	}

	var manifest exportManifest
	if err := json.Unmarshal([]byte(readFile(t, filepath.Join(dir, "dist", "export.json"))), &manifest); err != nil {
		t.Fatalf("decode export manifest: %v", err)
	}
	if len(manifest.Pages) != 2 || manifest.Pages[0] != "/" || manifest.Pages[1] != "/stack" {
		t.Fatalf("unexpected export pages: %#v", manifest.Pages)
	}
	if len(manifest.Routes) != 2 {
		t.Fatalf("expected route metadata in export manifest, got %#v", manifest.Routes)
	}
	if manifest.Routes[0].Path != "/" || manifest.Routes[0].File != "index.html" {
		t.Fatalf("unexpected root export route %#v", manifest.Routes[0])
	}
	// Navigation exports its standalone asset without bootstrap or WASM.
	if !manifest.Routes[0].Capabilities.Navigation {
		t.Fatalf("expected exported starter route to report navigation, got %#v", manifest.Routes[0].Capabilities)
	}
	if manifest.Routes[0].Capabilities.Bootstrap || manifest.Routes[0].Capabilities.WASM {
		t.Fatalf("expected exported starter route to stay zero-runtime aside from navigation, got %#v", manifest.Routes[0].Capabilities)
	}
}

func TestRunExportStrictGateRunsBeforeAssetOrDistWrites(t *testing.T) {
	dir := newInvalidStrictStarter(t, "export-strict-gate")
	err := RunExport(dir)
	if err == nil || !strings.Contains(err.Error(), "cannot use 42") {
		t.Fatalf("RunExport error = %v", err)
	}
	for _, output := range []string{"build", "dist"} {
		if _, statErr := os.Stat(filepath.Join(dir, output)); !os.IsNotExist(statErr) {
			t.Fatalf("strict gate wrote %s before failing: %v", output, statErr)
		}
	}
}

func TestRunExportRejectsAmbiguousImportedIslandNamesBeforeAssetOrDistWrites(t *testing.T) {
	dir, _, _ := newAmbiguousIslandProject(t, true)

	err := RunExport(dir)
	if err == nil || !strings.Contains(err.Error(), "ambiguous island program \"Counter\"") {
		t.Fatalf("RunExport error = %v, want ambiguous island rejection", err)
	}
	for _, output := range []string{"build", "dist", "modules/modules.go"} {
		if _, statErr := os.Stat(filepath.Join(dir, filepath.FromSlash(output))); !os.IsNotExist(statErr) {
			t.Fatalf("ambiguous island gate wrote %s before failing: %v", output, statErr)
		}
	}
}

func TestCopyExportRuntimeCopiesOnlyReferencedAssets(t *testing.T) {
	buildDir := t.TempDir()
	outputDir := t.TempDir()

	for rel, contents := range map[string]string{
		"gosx-runtime.wasm":                      "wasm",
		"gosx-runtime-islands.wasm":              "wasm-islands",
		"wasm_exec.js":                           "wasm-exec",
		"standard-go-wasm_exec.js":               "standard-go-wasm-exec",
		"bootstrap.js":                           "bootstrap",
		"bootstrap-lite.js":                      "bootstrap-lite",
		"bootstrap-runtime.js":                   "bootstrap-runtime",
		"bootstrap-runtime.js.gz":                "bootstrap-runtime-gzip",
		"bootstrap-runtime.js.br":                "bootstrap-runtime-br",
		"bootstrap-feature-islands.js":           "bootstrap-feature-islands",
		"bootstrap-feature-engines.js":           "bootstrap-feature-engines",
		"bootstrap-feature-hubs.js":              "bootstrap-feature-hubs",
		"bootstrap-feature-controllers.js":       "bootstrap-feature-controllers",
		"bootstrap-feature-textlayout.js":        "bootstrap-feature-textlayout",
		"bootstrap-feature-scene3d.js":           "bootstrap-feature-scene3d",
		"bootstrap-feature-scene3d-command.js":   "bootstrap-feature-scene3d-command",
		"bootstrap-feature-scene3d-hydrate.js":   "bootstrap-feature-scene3d-hydrate",
		"bootstrap-feature-scene3d-webgpu.js":    "bootstrap-feature-scene3d-webgpu",
		"bootstrap-feature-scene3d-webgl.js":     "bootstrap-feature-scene3d-webgl",
		"bootstrap-feature-scene3d-gltf.js":      "bootstrap-feature-scene3d-gltf",
		"bootstrap-feature-scene3d-animation.js": "bootstrap-feature-scene3d-animation",
		"patch.js":                               "patch",
		"hls.min.js":                             "hls",
		"islands/Counter.gxi":                    "counter",
		"css/counter.css":                        "counter-css",
	} {
		mustWriteFile(t, filepath.Join(buildDir, rel), contents)
	}

	manifest := exportManifest{AssetRefs: []string{
		"/gosx/bootstrap-runtime.js",
		"/gosx/standard-go-wasm_exec.js",
		"/gosx/bootstrap-feature-engines.js",
		"/gosx/bootstrap-feature-textlayout.js",
		"/gosx/bootstrap-feature-scene3d-command.js",
		"/gosx/bootstrap-feature-scene3d-hydrate.js",
		"/gosx/hls.min.js",
		"/gosx/islands/Counter.gxi",
		"/gosx/css/counter.css",
	}}
	if err := copyExportRuntime(buildDir, outputDir, manifest); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		"gosx/bootstrap-runtime.js",
		"gosx/standard-go-wasm_exec.js",
		"gosx/bootstrap-runtime.js.gz",
		"gosx/bootstrap-runtime.js.br",
		"gosx/bootstrap-feature-engines.js",
		"gosx/bootstrap-feature-textlayout.js",
		"gosx/bootstrap-feature-scene3d-command.js",
		"gosx/bootstrap-feature-scene3d-hydrate.js",
		"gosx/hls.min.js",
		"gosx/islands/Counter.gxi",
		"gosx/css/counter.css",
	} {
		if _, err := os.Stat(filepath.Join(outputDir, rel)); err != nil {
			t.Fatalf("expected copied export runtime file %s: %v", rel, err)
		}
	}
	for _, rel := range []string{
		"gosx/runtime.wasm",
		"gosx/runtime-islands.wasm",
		"gosx/wasm_exec.js",
		"gosx/bootstrap.js",
		"gosx/bootstrap-lite.js",
		"gosx/bootstrap-feature-islands.js",
		"gosx/bootstrap-feature-hubs.js",
		"gosx/bootstrap-feature-controllers.js",
		"gosx/bootstrap-feature-scene3d.js",
		"gosx/bootstrap-feature-scene3d-webgl.js",
		"gosx/patch.js",
	} {
		if _, err := os.Stat(filepath.Join(outputDir, rel)); !os.IsNotExist(err) {
			t.Fatalf("did not expect unreferenced runtime file %s: %v", rel, err)
		}
	}
}

func TestRewriteStaticExportHTMLRewritesRootAssetsAndImageOptimizerURLs(t *testing.T) {
	input := `<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.css"><meta property="og:image" content="/_gosx/image?src=%2Fcover.png&w=640"></head><body><a href="/docs/getting-started">Docs</a><img src="/_gosx/image?src=%2Fpaper-card.png&w=960"><img srcset="/_gosx/image?src=%2Fpaper-card.png&w=320 320w, /_gosx/image?src=%2Fpaper-card.png&w=640 640w"></body></html>`
	output, err := rewriteStaticExportHTML("/docs/routing", input)
	if err != nil {
		t.Fatal(err)
	}
	for _, snippet := range []string{
		`href="../../styles.css"`,
		`content="../../cover.png"`,
		`href="../getting-started"`,
		`src="../../paper-card.png"`,
		`srcset="../../paper-card.png 320w, ../../paper-card.png 640w"`,
	} {
		if !strings.Contains(output, snippet) {
			t.Fatalf("expected %q in rewritten html %q", snippet, output)
		}
	}
}

func TestExportHTMLCapabilitiesReadRuntimeManifestAndEnhancements(t *testing.T) {
	input := `<!DOCTYPE html><html><head>
<script data-gosx-navigation="true"></script>
<script defer data-gosx-script="wasm-exec" src="/gosx/wasm_exec.js"></script>
<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="full" src="/gosx/bootstrap-runtime.js"></script>
<script defer data-gosx-script="feature-scene3d" src="/gosx/bootstrap-feature-scene3d.js"></script>
<script id="gosx-manifest" type="application/json">{
  "version": "0.1.0",
  "islands": [{"id":"gosx-island-0","component":"Counter","bundleId":"main","props":{}}],
  "engines": [
    {"id":"gosx-engine-0","component":"GoSXScene3D","kind":"surface","programRef":"","props":{}},
    {"id":"gosx-engine-1","component":"GoSXVideo","kind":"video","programRef":"","props":{}}
  ],
  "hubs": [{"id":"hub-0","name":"docs","path":"/hub"}],
  "bundles": {},
  "runtime": {"path": "/gosx/runtime.wasm"}
}</script>
</head><body>
<div data-gosx-motion data-gosx-enhance="motion"></div>
<div data-gosx-engine="GoSXVideo" data-gosx-engine-kind="video"></div>
</body></html>`

	caps, err := routeCapabilitiesFromHTML(input)
	if err != nil {
		t.Fatal(err)
	}
	if !caps.Navigation || !caps.Bootstrap || caps.BootstrapMode != "full" || !caps.WASM {
		t.Fatalf("unexpected runtime capabilities: %#v", caps)
	}
	if caps.Islands != 1 || caps.Engines != 2 || caps.Hubs != 1 {
		t.Fatalf("unexpected manifest counts: %#v", caps)
	}
	if !caps.Scene3D || !caps.Video || !caps.Motion {
		t.Fatalf("expected scene/video/motion capabilities: %#v", caps)
	}
}

func TestExportStaticCapabilitiesStayZeroCost(t *testing.T) {
	caps, err := routeCapabilitiesFromHTML(`<!DOCTYPE html><html><body><main>Static</main></body></html>`)
	if err != nil {
		t.Fatal(err)
	}
	if caps.Navigation || caps.Bootstrap || caps.WASM || caps.Islands != 0 || caps.Engines != 0 || caps.Hubs != 0 || caps.Scene3D || caps.Video || caps.Motion {
		t.Fatalf("expected zero-cost static capabilities, got %#v", caps)
	}
}

func TestExportRuntimeAssetRefsCollectAttrsAndContracts(t *testing.T) {
	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, `<!DOCTYPE html><html><head>
<script src="/gosx/assets/runtime/bootstrap-runtime.1234.js?v=1234"></script>
<script id="gosx-document" type="application/json">{"assets":{"bootstrapFeatureEnginesPath":"/gosx/assets/runtime/bootstrap-feature-engines.5678.js"}}</script>
<script id="gosx-manifest" type="application/json">{"runtime":{"path":"/gosx/assets/runtime/runtime.abcd.wasm"}}</script>
<script src="/analytics.js"></script>
</head></html>`)

	got := sortedExportRuntimeAssetRefs(refs)
	want := []string{
		"/gosx/assets/runtime/bootstrap-feature-engines.5678.js",
		"/gosx/assets/runtime/bootstrap-runtime.1234.js",
		"/gosx/assets/runtime/runtime.abcd.wasm",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("runtime refs = %#v, want %#v", got, want)
	}
}

func TestStaticExportPagesSkipsPrerenderDisabledScopes(t *testing.T) {
	root := t.TempDir()
	appDir := filepath.Join(root, "app")
	if err := os.MkdirAll(filepath.Join(appDir, "admin"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "page.gsx"), []byte(`package main

func Page() Node { return <main>Home</main> }
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "admin", "page.gsx"), []byte(`package main

func Page() Node { return <main>Admin</main> }
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "admin", "route.config.json"), []byte(`{"prerender": false}`), 0644); err != nil {
		t.Fatal(err)
	}

	pages, err := staticExportPages(appDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(pages) != 1 || pages[0] != "/" {
		t.Fatalf("unexpected export pages: %#v", pages)
	}
}

func TestStaticExportRoutesCarryISRMetadataFromRouteConfig(t *testing.T) {
	root := t.TempDir()
	appDir := filepath.Join(root, "app")
	if err := os.MkdirAll(filepath.Join(appDir, "docs"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "page.gsx"), []byte(`package main

func Page() Node { return <main>Home</main> }
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "docs", "page.gsx"), []byte(`package main

func Page() Node { return <main>Docs</main> }
`), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "docs", "route.config.json"), []byte(`{
  "cache": {
    "public": true,
    "maxAge": "45s",
    "staleWhileRevalidate": "5m"
  },
  "cacheTags": ["docs-pages", "marketing"]
}`), 0644); err != nil {
		t.Fatal(err)
	}

	routes, err := staticExportRoutes(appDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(routes) != 2 {
		t.Fatalf("expected 2 export routes, got %#v", routes)
	}

	var docs exportRoute
	for _, route := range routes {
		if route.Path == "/docs" {
			docs = route
		}
	}
	if docs.Path != "/docs" {
		t.Fatalf("docs route missing from %#v", routes)
	}
	if docs.File != filepath.Join("docs", "index.html") {
		t.Fatalf("unexpected docs export file %q", docs.File)
	}
	if docs.RevalidateSeconds != 45 {
		t.Fatalf("expected ISR revalidate metadata, got %#v", docs)
	}
	if len(docs.Tags) != 2 || docs.Tags[0] != "docs-pages" || docs.Tags[1] != "marketing" {
		t.Fatalf("unexpected docs cache tags %#v", docs.Tags)
	}
}

func addLocalGoSXReplace(t *testing.T, dir string) {
	t.Helper()
	goModPath := filepath.Join(dir, "go.mod")
	goMod := readFile(t, goModPath)
	repoRoot := testRepoRoot(t)
	replaceLine := "\nreplace m31labs.dev/gosx => " + repoRoot + "\n"
	if strings.Contains(goMod, replaceLine) {
		return
	}
	if err := os.WriteFile(goModPath, []byte(goMod+replaceLine), 0644); err != nil {
		t.Fatalf("write %s: %v", goModPath, err)
	}
}

func testRepoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve repo root caller")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

func tidyModule(t *testing.T, dir string) {
	t.Helper()
	cmd := exec.Command("go", "mod", "tidy")
	cmd.Dir = dir
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("go mod tidy: %v", err)
	}
}

func TestExportComputeCapabilitiesRetainRuntime(t *testing.T) {
	input := "<script id=\"gosx-manifest\" type=\"application/json\">{\"computeIslands\":[{}],\"controllers\":[{}],\"runtime\":{\"path\":\"core.wasm\"}}</script>"
	caps, err := routeCapabilitiesFromHTML(input)
	if err != nil {
		t.Fatal(err)
	}
	if caps.ComputeIslands != 1 || caps.Controllers != 1 || caps.Engines != 0 || !caps.WASM || caps.Runtime != "shared" {
		t.Fatal("export dropped compute requirements", caps)
	}
}

func TestExportCapabilitiesRejectMalformedManifest(t *testing.T) {
	if _, err := routeCapabilitiesFromHTML("<script id=gosx-manifest type=application/json>{</script>"); err == nil {
		t.Fatal("invalid manifest became a static export")
	}
}

func TestStaticExportStagesManagedHostAndVideo(t *testing.T) {
	root := t.TempDir()
	refMap := map[string]struct{}{}
	hostAssets := runtimehost.ManagedRuntimeAssets()
	for _, asset := range hostAssets {
		refMap[asset.Path] = struct{}{}
	}
	const videoName = "bootstrap-feature-video.1234567890abcdef.js"
	const videoRef = "/gosx/assets/runtime/" + videoName
	refMap[videoRef] = struct{}{}
	refs := sortedExportRuntimeAssetRefs(refMap)
	dist := filepath.Join(root, "dist")
	videoSource := filepath.Join(dist, "assets", "runtime", videoName)
	mustWriteFile(t, videoSource, "/* video player */")
	for _, suffix := range []string{".gz", ".br"} {
		mustWriteFile(t, videoSource+suffix, "video "+suffix)
	}
	contentDir := filepath.Join(root, "static", "demo")
	var fetched []string
	if err := stageEmbeddedRuntimeAssets(contentDir, refs, func(ref string) (string, error) {
		fetched = append(fetched, ref)
		asset, _ := runtimehost.LookupRuntimeAsset(ref)
		return string(runtimetest.ReadFile(t, asset.Name+".js")), nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(fetched) != len(hostAssets) {
		t.Fatalf("embedded reads = %d, want %d", len(fetched), len(hostAssets))
	}
	manifest := &BuildManifest{}
	manifest.Runtime.Features = map[string]HashedAsset{"video": {File: videoName}}
	if err := stageManifestCompatibilityRuntime(dist, manifest, contentDir, refs); err != nil {
		t.Fatal(err)
	}
	if err := writeTextSidecars(contentDir, bundlepolicy.Config{}); err != nil {
		t.Fatal(err)
	}
	for _, asset := range hostAssets {
		dst, _ := exportRuntimeOutputPath(contentDir, asset.Path)
		if got := readFile(t, dst); got != string(runtimetest.ReadFile(t, asset.Name+".js")) {
			t.Errorf("%s differs from the served asset", asset.Name)
		}
		for _, variant := range []struct{ suffix, encoding string }{{".br", "br"}, {".gz", "gzip"}} {
			compressed := []byte(readFile(t, dst+variant.suffix))
			if err := assetmeasure.VerifySidecar(runtimetest.ReadFile(t, asset.Name+".js"), compressed, variant.encoding); err != nil {
				t.Errorf("%s%s: %v", asset.Name, variant.suffix, err)
			}
		}
	}
	videoDst, _ := exportRuntimeOutputPath(contentDir, videoRef)
	for _, suffix := range []string{"", ".gz", ".br"} {
		if got, want := readFile(t, videoDst+suffix), readFile(t, videoSource+suffix); got != want {
			t.Errorf("video%s differs from the staged asset", suffix)
		}
	}
}

// A page that references mesh data by verticesURL (scene.Props.GeometryAssets)
// gets each referenced file in its static bundle; other unknown /gosx/ paths
// are still not fetched.
func TestStaticExportStagesReferencedGeometry(t *testing.T) {
	root := t.TempDir()
	refMap := map[string]struct{}{}
	addExportRuntimeAssetRefs(refMap, `<script>{"scene":{"instancedMeshes":[{"id":"gun","verticesURL":"/gosx/geometry/abc123.json"}]}}</script><a href="/gosx/unknown.js">`)
	refs := sortedExportRuntimeAssetRefs(refMap)
	var fetched []string
	if err := stageEmbeddedRuntimeAssets(root, refs, func(ref string) (string, error) {
		fetched = append(fetched, ref)
		return `{"count":0}`, nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(fetched) != 1 || fetched[0] != "/gosx/geometry/abc123.json" {
		t.Fatalf("fetched %v, want only the geometry file", fetched)
	}
	if got := readFile(t, filepath.Join(root, "gosx", "geometry", "abc123.json")); got != `{"count":0}` {
		t.Fatalf("staged geometry = %q", got)
	}
}

func TestRewriteStaticExportSrcsetKeepsDataURLIntact(t *testing.T) {
	got := rewriteStaticExportSrcset("/docs/page", "data:image/png;base64,AAAA 1x, /large.png 2x")
	if !strings.Contains(got, "data:image/png;base64,AAAA 1x") {
		t.Fatalf("data URL candidate corrupted: %q", got)
	}
	if !strings.Contains(got, "../large.png 2x") && !strings.Contains(got, "large.png 2x") {
		t.Fatalf("second candidate not rewritten relative: %q", got)
	}
	if strings.Contains(got, "base64, AAAA") {
		t.Fatalf("space inserted inside data URL: %q", got)
	}
}

func TestRunExportRejectsCoincidentZipAndSingleFilePaths(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "project")
	if err := os.MkdirAll(project, 0755); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(root, "release.bin")
	mustWriteFile(t, dst, "keep")
	err := RunExportWithOptions(project, ExportOptions{Zip: dst, SingleFile: dst})
	if err == nil || !strings.Contains(err.Error(), "name the same file") {
		t.Fatalf("coincident artifacts error = %v, want same-file rejection before build", err)
	}
	if got := readFile(t, dst); got != "keep" {
		t.Fatalf("coincident artifacts overwrote %s with %q", dst, got)
	}
	real := filepath.Join(root, "real.bin")
	mustWriteFile(t, real, "keep")
	alias := filepath.Join(root, "alias.bin")
	if err := os.Link(real, alias); err != nil {
		t.Skipf("hard link unavailable: %v", err)
	}
	if err := checkExportArtifactsDistinct(real, alias); err == nil {
		t.Fatal("two paths naming the same existing file were accepted")
	}
}

func TestCheckExportArtifactNotInOutRejectsSymlinkEntryInsideOut(t *testing.T) {
	root := t.TempDir()
	out := filepath.Join(root, "out")
	if err := os.MkdirAll(out, 0755); err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(out, "index.html"), "index")
	external := filepath.Join(root, "external.zip")
	mustWriteFile(t, external, "external")
	link := filepath.Join(out, "release.zip")
	if err := os.Symlink(external, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := checkExportArtifactNotInOut(link, out, "--zip"); err == nil {
		t.Fatal("symlink entry inside --out pointing outside was accepted")
	}
	if _, err := os.Lstat(link); err != nil {
		t.Fatalf("symlink entry changed during validation: %v", err)
	}
	if got := readFile(t, external); got != "external" {
		t.Fatalf("symlink target changed during validation: %q", got)
	}
}

func TestRewriteStaticExportSrcsetTreatsFormFeedAsWhitespace(t *testing.T) {
	got := rewriteStaticExportSrcset("/docs/page", "/small.png\f1x, /large.png 2x")
	if !strings.Contains(got, "../small.png 1x") {
		t.Fatalf("form-feed candidate not rewritten relative with descriptor: %q", got)
	}
	if !strings.Contains(got, "../large.png 2x") {
		t.Fatalf("second candidate not rewritten relative with descriptor: %q", got)
	}
}
