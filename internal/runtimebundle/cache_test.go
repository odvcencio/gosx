package runtimebundle

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRuntimeCacheReusesAndInvalidatesBuilds(t *testing.T) {
	root := t.TempDir()
	f := &fixture{dir: filepath.Join(root, "client/js"), t: t}
	if err := os.MkdirAll(f.path("bootstrap-src"), 0o755); err != nil {
		t.Fatal(err)
	}
	source := f.writeSource("runtime.ts", "window.fixtureRuntime = 1;\n")
	useOutputs(t, chunk("fixture.js", source))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, LockPath)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, LockPath), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	cacheRoot := t.TempDir()
	cold, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if cold.Hit {
		t.Fatal("cold build was a hit")
	}
	info, err := os.Stat(filepath.Join(cold.Root, "complete.json"))
	if err != nil {
		t.Fatal(err)
	}
	warm, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if !warm.Hit || warm.Root != cold.Root {
		t.Fatal("warm build did not reuse the cache")
	}
	after, err := os.Stat(filepath.Join(warm.Root, "complete.json"))
	if err != nil || !after.ModTime().Equal(info.ModTime()) {
		t.Fatal("warm cache was rewritten")
	}
	key, _, err := runtimeCacheKey(root, "builder-one")
	if err != nil {
		t.Fatal(err)
	}
	other, _, err := runtimeCacheKey(root, "builder-two")
	if err != nil || key == other {
		t.Fatal("builder version did not invalidate cache")
	}
	// A damaged artifact cannot be staged merely because a receipt exists.
	if err := os.WriteFile(filepath.Join(cold.Root, "client/js/fixture.js"), []byte("corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	repaired, err := CompileCached(root, cacheRoot)
	if err != nil || repaired.Hit {
		t.Fatalf("corruption was not rebuilt: %+v, %v", repaired, err)
	}
	f.overwrite(source, "window.fixtureRuntime = 2;\n")
	changed, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if changed.Hit || changed.Root == cold.Root {
		t.Fatal("source bytes did not invalidate cache")
	}
	// The selected module controls its inventory, even if the installed CLI
	// has never seen this additional output or source.
	extra := f.writeSource("extra.ts", "window.extraRuntime = 3;\n")
	outputs = append(outputs, chunk("extra.js", extra))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0o644); err != nil {
		t.Fatal(err)
	}
	outputs = outputs[:len(outputs)-1]
	selected, err := CompileCached(root, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if selected.Hit || selected.Root == changed.Root {
		t.Fatal("module inventory did not invalidate cache")
	}
	if _, err := os.Stat(filepath.Join(selected.Root, "client/js/extra.js")); err != nil {
		t.Fatal("selected module output missing:", err)
	}
	// An invalid source must fail without publishing a partial cache.
	f.overwrite(source, "const broken: = ;")
	if _, err := CompileCached(root, cacheRoot); err == nil {
		t.Fatal("invalid TypeScript accepted")
	}
	t.Log("cold miss, warm hit, source/version invalidation, corruption repair and failed-build isolation passed")
}
