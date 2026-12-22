package island

import (
	"encoding/json"
	"path"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/scenechunks"
)

func chunkIndexPage(t *testing.T, base, props string) string {
	t.Helper()
	r := NewRenderer("main")
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
		BootstrapFeatureScene3D: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"},
		Features: map[string]buildmanifest.HashedAsset{
			"scene3d-controls": {File: "bootstrap-feature-scene3d-controls.c1.js", Hash: "c1"},
			"scene3d-vsm":      {File: "bootstrap-feature-scene3d-vsm.v1.js", Hash: "v1"},
		},
	}}
	if err := r.ApplyBuildManifest(manifest, base); err != nil {
		t.Fatal(err)
	}
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(props)}, gosx.Text(""))
	return gosx.RenderHTML(r.BootstrapScript())
}

var chunkIndexName = regexp.MustCompile(`data-gosx-scene3d-chunks-url="[^"]*/(scene3d-chunks\.[^"/]+\.json)"`)

func sceneChunkIndexData(t *testing.T, r *Renderer) []byte {
	t.Helper()
	url, _ := r.sceneChunkIndex()
	data, ok := SceneChunkIndexFile(path.Base(url))
	if !ok {
		t.Fatalf("no index at %s", url)
	}
	return data
}

// A chunk added to the registry must be findable: listed on the page or in the
// index every scene page names.
func TestEverySceneChunkIsFindable(t *testing.T) {
	r := NewRenderer("main")
	data := sceneChunkIndexData(t, r)
	page := chunkIndexPage(t, "/gosx/assets", `{}`)
	var entries map[string][2]string
	if err := json.Unmarshal(data, &entries); err != nil {
		t.Fatal(err)
	}
	for _, spec := range scenechunks.All() {
		if !strings.HasPrefix(spec.FeatureName, "scene3d-") {
			continue
		}
		if entries[spec.Key][0] == "" && !strings.Contains(page, spec.DataAttr+`="`) {
			t.Errorf("chunk %q is neither listed on the page nor in the chunk index: a scene that switches it on later cannot load it", spec.Key)
		}
	}
}

func TestSceneChunkIndexIsBuiltOncePerBuild(t *testing.T) {
	r := NewRenderer("main")
	url, _ := r.sceneChunkIndex()
	builds := sceneChunkIndexBuilds.Load()
	if again, _ := NewRenderer("main").sceneChunkIndex(); again != url || sceneChunkIndexBuilds.Load() != builds {
		t.Fatalf("a second render built the index again: %s, %d builds", again, sceneChunkIndexBuilds.Load()-builds)
	}
	if allocs := testing.AllocsPerRun(100, func() { r.sceneChunkIndex() }); allocs != 0 {
		t.Fatalf("a cached index costs %v allocations, want 0", allocs)
	}
}

func BenchmarkScenePageChunkIndex(b *testing.B) {
	r := NewRenderer("main")
	b.ReportAllocs()
	for b.Loop() {
		r.sceneChunkIndex()
	}
}

func TestScenePageListsUsedChunksAndOneIndex(t *testing.T) {
	page := chunkIndexPage(t, "/gosx/assets", `{}`)
	found := chunkIndexName.FindStringSubmatch(page)
	if found == nil || strings.Contains(page, sceneChunkIndexIntegrityAttr) {
		t.Fatalf("page does not name a chunk index: %s", page)
	}
	for _, unused := range []string{"scene3d-vsm-url", "scene3d-controls-url", "scene3d-input-url", "scene3d-overlay-dom-url", "scene3d-webgpu-post-url"} {
		if strings.Contains(page, unused) {
			t.Errorf("page lists %s, which its scene does not use", unused)
		}
	}
	data, ok := SceneChunkIndexFile(found[1])
	if !ok {
		t.Fatalf("the index %s cannot be served", found[1])
	}
	var entries map[string][2]string
	if err := json.Unmarshal(data, &entries); err != nil {
		t.Fatal(err)
	}
	if got := entries["vsm"][0]; got != "bootstrap-feature-scene3d-vsm.v1.js" {
		t.Errorf("vsm entry = %q, want a name relative to the index", got)
	}
}

func TestSceneChunkIndexFromAnotherHostCarriesIntegrity(t *testing.T) {
	page := chunkIndexPage(t, "https://cdn.example/assets", `{}`)
	if !strings.Contains(page, sceneChunkIndexIntegrityAttr+`="sha256-`) {
		t.Fatalf("page does not check an index from another host: %s", page)
	}
}

func TestScenePageListsAChunkItNeedsAtStartup(t *testing.T) {
	page := chunkIndexPage(t, "/gosx/assets", `{"controls":"orbit"}`)
	if !strings.Contains(page, `data-gosx-scene3d-controls-url="/gosx/assets/runtime/bootstrap-feature-scene3d-controls.c1.js"`) {
		t.Fatalf("page lacks the controls chunk its scene needs: %s", page)
	}
}

func TestSceneChunkIndexIsTheSameUnderEveryBasePath(t *testing.T) {
	a := chunkIndexName.FindStringSubmatch(chunkIndexPage(t, "/gosx/assets", `{}`))
	b := chunkIndexName.FindStringSubmatch(chunkIndexPage(t, "/play/gosx/assets", `{}`))
	if a == nil || b == nil || a[1] != b[1] {
		t.Fatalf("index names differ: %v %v", a, b)
	}
}

func TestBuildSceneChunkIndexNamesThePageFileAndItsChunks(t *testing.T) {
	manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{Features: map[string]buildmanifest.HashedAsset{
		"scene3d-vsm": {File: "bootstrap-feature-scene3d-vsm.v1.js", Hash: "v1"},
	}}}
	name, data, files, err := BuildSceneChunkIndex(manifest)
	if err != nil || !strings.HasPrefix(name, sceneChunkIndexPrefix) || len(data) == 0 {
		t.Fatal(name, err)
	}
	if !strings.Contains(strings.Join(files, " "), "/gosx/assets/runtime/bootstrap-feature-scene3d-vsm.v1.js") {
		t.Fatalf("files = %v", files)
	}
}

// Without the index, the browser takes a chunk under its source name: see
// sceneChunkAddress in client/runtime/scene3d/script-loader.ts.
func TestSceneChunksHaveTheirSourceNamesWithoutABuild(t *testing.T) {
	var entries map[string][2]string
	if err := json.Unmarshal(sceneChunkIndexData(t, NewRenderer("main")), &entries); err != nil {
		t.Fatal(err)
	}
	for key, entry := range entries {
		if want := "bootstrap-feature-scene3d-" + key + ".js"; entry[0] != want {
			t.Errorf("chunk %q is served as %q, want %q", key, entry[0], want)
		}
	}
}
