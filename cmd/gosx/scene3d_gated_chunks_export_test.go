package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
)

// A static export finds runtime chunks only through the URLs a page
// publishes. A terrain-and-crowd scene must publish both chunk URLs, so the
// export copies both hashed files and rewrites the attributes to relative
// URLs that still resolve when the bundle is served under a subpath.
func TestStaticExportShipsTerrainAndCrowdChunks(t *testing.T) {
	dist, out := t.TempDir(), t.TempDir()
	files := map[string]string{
		"bootstrap-feature-scene3d.b1.js":               "base",
		"bootstrap-feature-scene3d-terrain.t1.js":       "terrain chunk",
		"bootstrap-feature-scene3d-crowd.c1.js":         "crowd chunk",
		"bootstrap-feature-scene3d-webgpu-crowd.wc1.js": "webgpu crowd chunk",
	}
	for name, body := range files {
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", name), body)
	}
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{
		"scene3d-terrain":      {File: "bootstrap-feature-scene3d-terrain.t1.js", Hash: "t1"},
		"scene3d-crowd":        {File: "bootstrap-feature-scene3d-crowd.c1.js", Hash: "c1"},
		"scene3d-webgpu-crowd": {File: "bootstrap-feature-scene3d-webgpu-crowd.wc1.js", Hash: "wc1"},
	}

	r := island.NewRenderer("main")
	r.ApplyBuildManifest(manifest, "/gosx/assets")
	props := json.RawMessage(`{"scene":{"environment":{"terrain":{"width":64},"crowds":[{"id":"stand"}]}}}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	page := "<!doctype html><html><head></head><body>" + gosx.RenderHTML(r.BootstrapScript()) + "</body></html>"

	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, page)
	if err := stageManifestCompatibilityRuntime(dist, manifest, out, sortedExportRuntimeAssetRefs(refs)); err != nil {
		t.Fatal(err)
	}
	rewritten, err := rewriteStaticExportHTMLWith("/play", page, staticRewriteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, chunk := range []struct{ attr, file, body string }{
		{"data-gosx-scene3d-terrain-url", "bootstrap-feature-scene3d-terrain.t1.js", "terrain chunk"},
		{"data-gosx-scene3d-crowd-url", "bootstrap-feature-scene3d-crowd.c1.js", "crowd chunk"},
		{"data-gosx-scene3d-webgpu-crowd-url", "bootstrap-feature-scene3d-webgpu-crowd.wc1.js", "webgpu crowd chunk"},
	} {
		got, err := os.ReadFile(filepath.Join(out, "gosx", "assets", "runtime", chunk.file))
		if err != nil || string(got) != chunk.body {
			t.Fatalf("export did not copy %s: %q, %v (refs %v)", chunk.file, got, err, sortedExportRuntimeAssetRefs(refs))
		}
		if want := chunk.attr + `="../gosx/assets/runtime/` + chunk.file + `"`; !strings.Contains(rewritten, want) {
			t.Fatalf("exported page lacks the relative %s:\n%s", want, rewritten)
		}
	}
}

func TestStaticExportShipsDeformableChunk(t *testing.T) {
	dist, out := t.TempDir(), t.TempDir()
	files := map[string]string{
		"bootstrap-feature-scene3d.b1.js":            "base",
		"bootstrap-feature-scene3d-deformable.d1.js": "deformable chunk",
	}
	for name, body := range files {
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", name), body)
	}
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{
		"scene3d-deformable": {File: "bootstrap-feature-scene3d-deformable.d1.js", Hash: "d1"},
	}

	r := island.NewRenderer("main")
	r.ApplyBuildManifest(manifest, "/gosx/assets")
	props := json.RawMessage(`{"scene":{"deformables":[{"id":"cape","targetObjectId":"hero-cape"}]}}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	page := "<!doctype html><html><head></head><body>" + gosx.RenderHTML(r.BootstrapScript()) + "</body></html>"

	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, page)
	if err := stageManifestCompatibilityRuntime(dist, manifest, out, sortedExportRuntimeAssetRefs(refs)); err != nil {
		t.Fatal(err)
	}
	rewritten, err := rewriteStaticExportHTMLWith("/play", page, staticRewriteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	const wantFile = "bootstrap-feature-scene3d-deformable.d1.js"
	got, err := os.ReadFile(filepath.Join(out, "gosx", "assets", "runtime", wantFile))
	if err != nil || string(got) != "deformable chunk" {
		t.Fatalf("export did not copy %s: %q, %v (refs %v)", wantFile, got, err, sortedExportRuntimeAssetRefs(refs))
	}
	if want := `data-gosx-scene3d-deformable-url="../gosx/assets/runtime/` + wantFile + `"`; !strings.Contains(rewritten, want) {
		t.Fatalf("exported page lacks the relative %s:\n%s", want, rewritten)
	}
}

func TestStaticExportShipsClusteredLightsForDynamicToggle(t *testing.T) {
	dist, out := t.TempDir(), t.TempDir()
	files := map[string]string{
		"bootstrap-feature-scene3d.b1.js":                  "base",
		"bootstrap-feature-scene3d-clustered-lights.cl.js": "clustered lights chunk",
	}
	for name, body := range files {
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", name), body)
	}
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{
		"scene3d-clustered-lights": {File: "bootstrap-feature-scene3d-clustered-lights.cl.js", Hash: "cl"},
	}

	r := island.NewRenderer("main")
	r.ApplyBuildManifest(manifest, "/gosx/assets")
	props := json.RawMessage(`{"scene":{"environment":{"clusteredLighting":false}}}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	page := "<!doctype html><html><head></head><body>" + gosx.RenderHTML(r.BootstrapScript()) + "</body></html>"

	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, page)
	if err := stageManifestCompatibilityRuntime(dist, manifest, out, sortedExportRuntimeAssetRefs(refs)); err != nil {
		t.Fatal(err)
	}
	rewritten, err := rewriteStaticExportHTMLWith("/play", page, staticRewriteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(out, "gosx", "assets", "runtime", "bootstrap-feature-scene3d-clustered-lights.cl.js"))
	if err != nil || string(got) != "clustered lights chunk" {
		t.Fatalf("export did not copy clustered-lights chunk: %q, %v (refs %v)", got, err, sortedExportRuntimeAssetRefs(refs))
	}
	if want := `data-gosx-scene3d-clustered-lights-url="../gosx/assets/runtime/bootstrap-feature-scene3d-clustered-lights.cl.js"`; !strings.Contains(rewritten, want) {
		t.Fatalf("exported page lacks %s:\n%s", want, rewritten)
	}
}

// A default-off clustered-lighting scene still needs to advertise the lazy
// chunk URL so a later runtime toggle can load the hashed asset.
func TestStaticExportShipsClusteredLightsForDefaultEnvironment(t *testing.T) {
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{
		"scene3d-clustered-lights": {File: "bootstrap-feature-scene3d-clustered-lights.cl.js", Hash: "cl"},
	}

	r := island.NewRenderer("main")
	if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
		t.Fatal(err)
	}
	props := json.RawMessage(`{"scene":{"environment":{}},"preferWebGPU":true}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	page := gosx.RenderHTML(r.BootstrapScript())
	if strings.Contains(page, `"clusteredLighting"`) {
		t.Fatalf("default environment unexpectedly sets clusteredLighting:\n%s", page)
	}

	const chunksAttr = `data-gosx-scene3d-chunks-url="`
	start := strings.Index(page, chunksAttr)
	if start == -1 {
		t.Fatalf("page does not advertise a Scene3D chunk index:\n%s", page)
	}
	start += len(chunksAttr)
	end := strings.IndexByte(page[start:], '"')
	if end == -1 {
		t.Fatalf("page has an unterminated Scene3D chunk index URL:\n%s", page)
	}
	indexURL := page[start : start+end]
	data, ok := island.SceneChunkIndexFile(filepath.Base(indexURL))
	if !ok {
		t.Fatalf("no Scene3D chunk index at %s", indexURL)
	}
	var entries map[string][2]string
	if err := json.Unmarshal(data, &entries); err != nil {
		t.Fatal(err)
	}
	const chunk = "bootstrap-feature-scene3d-clustered-lights.cl.js"
	if got := entries["clustered-lights"][0]; got != chunk {
		t.Fatalf("clustered-lights index entry = %q, want %q", got, chunk)
	}
	if strings.Contains(page, chunk) {
		t.Fatalf("clustered-lights chunk was eagerly included in the page:\n%s", page)
	}
}

func TestStaticExportShipsWaterAndControlFormsChunks(t *testing.T) {
	dist, out := t.TempDir(), t.TempDir()
	files := map[string]string{
		"bootstrap-feature-scene3d.b1.js":                "base",
		"bootstrap-feature-scene3d-webgpu-water.w1.js":   "water chunk",
		"bootstrap-feature-scene3d-control-forms.cf1.js": "forms chunk",
	}
	for name, body := range files {
		mustWriteFile(t, filepath.Join(dist, "assets", "runtime", name), body)
	}
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{
		"scene3d-webgpu-water":  {File: "bootstrap-feature-scene3d-webgpu-water.w1.js", Hash: "w1"},
		"scene3d-control-forms": {File: "bootstrap-feature-scene3d-control-forms.cf1.js", Hash: "cf1"},
	}

	r := island.NewRenderer("main")
	r.ApplyBuildManifest(manifest, "/gosx/assets")
	props := json.RawMessage(`{"scene":{"waterSystems":[{"id":"pool"}]}}`)
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
	page := "<!doctype html><html><head></head><body>" + gosx.RenderHTML(r.BootstrapScript()) + "</body></html>"

	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, page)
	if err := stageManifestCompatibilityRuntime(dist, manifest, out, sortedExportRuntimeAssetRefs(refs)); err != nil {
		t.Fatal(err)
	}
	rewritten, err := rewriteStaticExportHTMLWith("/play", page, staticRewriteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, chunk := range []struct{ attr, file, body string }{
		{"data-gosx-scene3d-webgpu-water-url", "bootstrap-feature-scene3d-webgpu-water.w1.js", "water chunk"},
		{"data-gosx-scene3d-control-forms-url", "bootstrap-feature-scene3d-control-forms.cf1.js", "forms chunk"},
	} {
		got, err := os.ReadFile(filepath.Join(out, "gosx", "assets", "runtime", chunk.file))
		if err != nil || string(got) != chunk.body {
			t.Fatalf("export did not copy %s: %q, %v (refs %v)", chunk.file, got, err, sortedExportRuntimeAssetRefs(refs))
		}
		if want := chunk.attr + `="../gosx/assets/runtime/` + chunk.file + `"`; !strings.Contains(rewritten, want) {
			t.Fatalf("exported page lacks the relative %s:\n%s", want, rewritten)
		}
	}
}
