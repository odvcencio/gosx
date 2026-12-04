package runtimebundle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scenechunks"
)

func TestSceneChunkRegistryCoversBuildOutputs(t *testing.T) {
	seen := map[string]bool{}
	for _, entry := range outputs {
		if !strings.HasPrefix(entry.name, "bootstrap-feature-scene3d-") {
			continue
		}
		spec, ok := scenechunks.Lookup(entry.name)
		if !ok {
			t.Fatalf("unregistered output %q", entry.name)
		}
		if seen[spec.Key] {
			t.Fatalf("duplicate output %q", entry.name)
		}
		seen[spec.Key] = true
		if len(entry.sources) != len(spec.Sources) {
			t.Fatalf("source count differs for %s", spec.Key)
		}
		for i, src := range entry.sources {
			if src.rel != spec.Sources[i] {
				t.Fatalf("source ordering differs for %s", spec.Key)
			}
		}
	}
	if len(seen) != len(scenechunks.All()) {
		t.Fatalf("%d chunks built, %d registered", len(seen), len(scenechunks.All()))
	}
}

func TestSceneChunkGenerationRejectsStaleInput(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "js")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := generateSceneChunks(dir, true); err == nil {
		t.Fatal("missing registry passed --check")
	}
	if err := generateSceneChunks(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := generateSceneChunks(dir, true); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, filepath.FromSlash(sceneChunksFile))
	if err := os.WriteFile(path, []byte("stale"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := generateSceneChunks(dir, true); err == nil {
		t.Fatal("stale registry passed --check")
	}
}
