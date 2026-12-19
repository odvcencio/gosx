package runtimebundle

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestCompileCachedCompilesOnceUnderConcurrentColdStarts(t *testing.T) {
	// Test contention on the file lock with a real cold, multi-output build.
	// runtimetest.TestRootBuildLayoutAndRepresentations checks the full
	// inventory. Recompressing all of it under -race obscures lock failures.
	root := t.TempDir()
	f := &fixture{dir: filepath.Join(root, "client/js"), t: t}
	if err := os.MkdirAll(f.path("bootstrap-src"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, LockPath)), 0755); err != nil {
		t.Fatal(err)
	}
	a := f.writeSource("first.ts", "window.foo = "+strconv.Quote(strings.Repeat("hello", 8192))+";")
	b := f.writeSource("second.ts", "window.bar = 2;")
	useOutputs(t, chunk("first.js", a), chunk("second.js", b))
	if err := os.WriteFile(f.path(chunksManifestRel), []byte(chunksManifestJSON()), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, LockPath), []byte("{}"), 0644); err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	before := cacheCompiles.Load()
	const callers = 4
	results := make([]CachedRuntime, callers)
	errs := make([]error, callers)
	var wg, ready sync.WaitGroup
	ready.Add(callers)
	gate := make(chan struct{})
	for i := range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ready.Done()
			<-gate
			results[i], errs[i] = CompileCached(root, cache)
		}()
	}
	ready.Wait()
	close(gate)
	wg.Wait()
	cold := 0
	for i := range callers {
		if errs[i] != nil {
			t.Fatalf("caller %d: %v", i, errs[i])
		}
		if !results[i].Hit {
			cold++
		}
		if !validRuntimeCache(results[i].Root, filepath.Base(results[i].Root), results[i].LockDigest) {
			t.Fatalf("caller %d received a partial build", i)
		}
		if results[i].Root != results[0].Root {
			t.Fatalf("caller %d root %q, want %q", i, results[i].Root, results[0].Root)
		}
	}
	if cold != 1 {
		t.Fatalf("got %d cold callers, want one", cold)
	}
	if compiled := cacheCompiles.Load() - before; compiled != 1 {
		t.Fatalf("%d of %d concurrent callers compiled the runtime; want 1", compiled, callers)
	}
}
