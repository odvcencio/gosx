package runtimebundle

import (
	"path/filepath"
	"sync"
	"testing"
)

func TestCompileCachedCompilesOnceUnderConcurrentColdStarts(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the runtime")
	}
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	before := cacheCompiles.Load()
	const callers = 4
	results := make([]CachedRuntime, callers)
	errs := make([]error, callers)
	var wg sync.WaitGroup
	for i := range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = CompileCached(root, cache)
		}()
	}
	wg.Wait()
	for i := range callers {
		if errs[i] != nil {
			t.Fatalf("caller %d: %v", i, errs[i])
		}
		if results[i].Root != results[0].Root {
			t.Fatalf("caller %d root %q, want %q", i, results[i].Root, results[0].Root)
		}
	}
	if compiled := cacheCompiles.Load() - before; compiled != 1 {
		t.Fatalf("%d of %d concurrent callers compiled the runtime; want 1", compiled, callers)
	}
}
