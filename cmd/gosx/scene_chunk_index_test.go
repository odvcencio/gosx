package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
)

func TestStaticExportWritesTheSceneChunkIndexAndItsChunks(t *testing.T) {
	dist, out := t.TempDir(), t.TempDir()
	const chunk = "bootstrap-feature-scene3d-vsm.v1.js"
	mustWriteFile(t, filepath.Join(dist, "assets", "runtime", "bootstrap-feature-scene3d.b1.js"), "base")
	mustWriteFile(t, filepath.Join(dist, "assets", "runtime", chunk), "vsm chunk")
	manifest := &BuildManifest{}
	manifest.Runtime.BootstrapFeatureScene3D = HashedAsset{File: "bootstrap-feature-scene3d.b1.js", Hash: "b1"}
	manifest.Runtime.Features = map[string]HashedAsset{"scene3d-vsm": {File: chunk, Hash: "v1"}}

	r := island.NewRenderer("main")
	r.ApplyBuildManifest(manifest, "/gosx/assets")
	r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{}`)}, gosx.Text(""))
	refs := map[string]struct{}{}
	addExportRuntimeAssetRefs(refs, gosx.RenderHTML(r.BootstrapScript()))
	if err := stageManifestCompatibilityRuntime(dist, manifest, out, sortedExportRuntimeAssetRefs(refs)); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(out, "gosx", "assets", "runtime", chunk)); err != nil || string(got) != "vsm chunk" {
		t.Fatalf("export did not copy a chunk only the index names: %q, %v", got, err)
	}
	found, _ := filepath.Glob(filepath.Join(out, "gosx", "assets", "runtime", "scene3d-chunks.*.json"))
	if len(found) != 1 {
		t.Fatalf("exported indexes = %v", found)
	}
	// A static host has only these files: the chunk the index names resolves.
	data, err := os.ReadFile(found[0])
	if err != nil {
		t.Fatal(err)
	}
	var entries map[string][2]string
	if err := json.Unmarshal(data, &entries); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(filepath.Dir(found[0]), entries["vsm"][0])); err != nil || string(got) != "vsm chunk" {
		t.Fatalf("the index entry %q does not resolve in the export: %q, %v", entries["vsm"][0], got, err)
	}
}
