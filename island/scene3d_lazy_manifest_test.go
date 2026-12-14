package island

import (
	"encoding/json"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/internal/scenechunks"
)

func TestSceneLazyManifestUsesContentGatesAndRegistry(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "1")
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface,
		Props: json.RawMessage(`{"scene":{"computeParticles":[{"id":"p"}],"environment":{"terrain":{"enabled":true}}}}`)}, gosx.Text(""))
	raw, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	var manifest hydrate.Manifest
	if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"compute", "terrain"} {
		spec, _ := scenechunks.Lookup(key)
		if manifest.LazyChunks[spec.FeatureName] == "" {
			t.Errorf("missing required %s: %v", key, manifest.LazyChunks)
		}
	}
	for _, key := range []string{"decompress", "vessel", "crowd", "webgpu-water", "webgpu-crowd", "control-forms", "dom-regions"} {
		spec, _ := scenechunks.Lookup(key)
		if manifest.LazyChunks[spec.FeatureName] != "" {
			t.Errorf("unused %s: %v", key, manifest.LazyChunks)
		}
	}
	for name := range manifest.LazyChunks {
		if _, ok := scenechunks.Lookup(name); !ok {
			t.Errorf("unregistered chunk %q", name)
		}
	}
	r.SetBasePath("/game")
	prefixed, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	var mounted hydrate.Manifest
	if err := json.Unmarshal([]byte(prefixed), &mounted); err != nil {
		t.Fatal(err)
	}
	for name, value := range manifest.LazyChunks {
		if mounted.LazyChunks[name] != "/game"+value {
			t.Errorf("%s URL %q, want %q", name, mounted.LazyChunks[name], "/game"+value)
		}
	}
	if len(r.Manifest().LazyChunks) != 0 {
		t.Fatal("render mutated shared manifest")
	}
}

func TestNonScenePageHasNoSceneLazyManifest(t *testing.T) {
	r := NewRenderer("main")
	if chunks := r.clientManifest().LazyChunks; len(chunks) != 0 {
		t.Fatal(chunks)
	}
}

// Only `gosx build` reads lazyChunks, so a page served at request time must
// not carry it: the browser never reads it.
func TestSceneLazyManifestOmittedOutsideStaticExport(t *testing.T) {
	t.Setenv("GOSX_STATIC_EXPORT", "")
	r := NewRenderer("main")
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface,
		Props: json.RawMessage(`{"scene":{"computeParticles":[{"id":"p"}],"environment":{"terrain":{"enabled":true}}}}`)}, gosx.Text(""))
	raw, err := r.ManifestJSON()
	if err != nil {
		t.Fatal(err)
	}
	var manifest hydrate.Manifest
	if err := json.Unmarshal([]byte(raw), &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.LazyChunks) != 0 {
		t.Fatalf("request-time manifest carries build-only lazyChunks: %v", manifest.LazyChunks)
	}
}
