package runtimebundle

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCacheEntryDigestIncludesOrderModeAndInputs(t *testing.T) {
	base := chunk("x.js", "a.ts", "b.ts")
	hashes := map[string]string{"client/js/a.ts": "a1", "client/js/b.ts": "b1"}
	key := entryInputDigest("compiler", base, 0, false, hashes)
	script := base
	script.standalone = true
	for _, other := range []string{
		entryInputDigest("next", base, 0, false, hashes),
		entryInputDigest("compiler", base, 0, true, hashes),
		entryInputDigest("compiler", base, 1, false, hashes),
		entryInputDigest("compiler", chunk("y.js", "a.ts", "b.ts"), 0, false, hashes),
		entryInputDigest("compiler", chunk("x.js", "b.ts", "a.ts"), 0, false, hashes),
		entryInputDigest("compiler", script, 0, false, hashes),
	} {
		if other == key {
			t.Fatal("different entry inputs shared a cache key")
		}
	}
	hashes["client/js/b.ts"] = "b2"
	if entryInputDigest("compiler", base, 0, false, hashes) == key {
		t.Fatal("source change did not invalidate entry")
	}
}

func TestIncrementalCacheMatchesCleanBuild(t *testing.T) {
	t.Setenv("GOSX_BUNDLE_DEBUG", "1")
	root, cache := t.TempDir(), t.TempDir()
	f := &fixture{dir: filepath.Join(root, "client/js"), t: t}
	if err := os.MkdirAll(f.path("bootstrap-src"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, LockPath)), 0755); err != nil {
		t.Fatal(err)
	}
	a := f.writeSource("a.ts", "window.foo = "+fmt.Sprintf("%q", strings.Repeat("abc", 8192))+";")
	b := f.writeSource("b.ts", "window.bar = 1;")
	useOutputs(t, chunk("a.js", a), chunk("b.js", b))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, LockPath), []byte("{}"), 0644); err != nil {
		t.Fatal(err)
	}
	build := func(cache string) CachedRuntime {
		result, err := CompileCached(root, cache)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	cold := build(cache)
	prev := previousRuntimeBuild(filepath.Join(cache, "javascript"))
	item, ok := prev.lookup("a.js", prev.inputs["a.js"], "target.js")
	if !ok || len(item.sidecars) != 2 || item.m == "" || item.sidecars[0].path != "target.js.gz" {
		t.Fatal("entry did not preserve both encodings, map and destination")
	}
	f.overwrite(b, "window.bar = 2;")
	changed := build(cache)
	if changed.Hit || changed.Root == cold.Root {
		t.Fatal("partial update incorrectly returned full hit")
	}
	fresh := build(t.TempDir())
	read := func(dir, path string) []byte {
		b, err := os.ReadFile(filepath.Join(dir, path))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	if !bytes.Equal(read(changed.Root, "complete.json"), read(fresh.Root, "complete.json")) {
		t.Fatal("incremental build differs from clean build")
	}
	next := previousRuntimeBuild(filepath.Join(cache, "javascript"))
	if next.inputs["a.js"] != prev.inputs["a.js"] || next.inputs["b.js"] == prev.inputs["b.js"] {
		t.Fatal("unchanged entry not isolated")
	}
	if err := os.WriteFile(filepath.Join(changed.Root, "client/js/a.js.br"), []byte("bad"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, ok := next.lookup("a.js", next.inputs["a.js"], "target.js"); ok {
		t.Fatal("accepted corrupt representation")
	}
	if _, ok := next.lookup("b.js", next.inputs["b.js"], "target.js"); !ok {
		t.Fatal("unrelated output cannot be reused")
	}
	fixed := build(cache)
	if fixed.Hit || !bytes.Equal(read(fixed.Root, "client/js/a.js.br"), read(fresh.Root, "client/js/a.js.br")) {
		t.Fatal("damaged entry not repaired")
	}
	if err := os.WriteFile(filepath.Join(cache, "javascript", "latest"), []byte(strings.Repeat("../.", 32)), 0644); err != nil {
		t.Fatal(err)
	}
	if bad := previousRuntimeBuild(filepath.Join(cache, "javascript")); bad.root != "" {
		t.Fatal("invalid previous key followed")
	}
}
