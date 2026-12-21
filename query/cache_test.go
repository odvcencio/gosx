package query

import (
	"encoding/json"
	"sync"
	"testing"
)

func TestQueryCacheTagsRevisionsAndSnapshotRestore(t *testing.T) {
	cache := NewQueryCache[string, int]()
	r1 := cache.Set("profile", 1, " user ", "profile")
	r2 := cache.Set("settings", 2, "settings")
	if r2 <= r1 {
		t.Fatalf("revisions did not increase: %d then %d", r1, r2)
	}
	if got, rev, ok := cache.Get("profile"); !ok || got != 1 || rev != r1 {
		t.Fatalf("Get(profile) = %d, %d, %t", got, rev, ok)
	}
	before := cache.Revision()
	after := cache.InvalidateTags("profile")
	if after <= before {
		t.Fatalf("invalidation revision %d did not advance past %d", after, before)
	}
	if _, _, ok := cache.Get("profile"); ok {
		t.Fatal("profile entry survived matching tag invalidation")
	}
	if got, _, ok := cache.Get("settings"); !ok || got != 2 {
		t.Fatalf("unrelated settings entry was invalidated: %d, %t", got, ok)
	}

	snapshot := cache.Snapshot()
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	var decoded QueryCacheSnapshot[string, int]
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	copyCache := NewQueryCache[string, int]()
	if err := copyCache.Restore(decoded); err != nil {
		t.Fatal(err)
	}
	if got, _, ok := copyCache.Get("settings"); !ok || got != 2 {
		t.Fatalf("restored settings = %d, %t", got, ok)
	}
	if copyCache.Revision() <= snapshot.Revision {
		t.Fatalf("restore revision %d did not advance beyond snapshot revision %d", copyCache.Revision(), snapshot.Revision)
	}
	if err := copyCache.Restore(QueryCacheSnapshot[string, int]{Version: CacheSnapshotVersion + 1}); err == nil {
		t.Fatal("expected unsupported snapshot version error")
	}
}

func TestQueryCacheRestoreIfRevisionIsConditional(t *testing.T) {
	cache := NewQueryCache[string, string]()
	cache.Set("k", "old", "old-tag")
	previous, _ := cache.GetEntry("k")
	optimistic := cache.Set("k", "pending", "pending-tag")
	cache.Set("k", "concurrent", "concurrent-tag")
	if cache.RestoreIfRevision("k", optimistic, previous, true) {
		t.Fatal("stale rollback overwrote concurrent update")
	}
	if got, _, ok := cache.Get("k"); !ok || got != "concurrent" {
		t.Fatalf("current value = %q, %t", got, ok)
	}
	if _, _, ok := cache.Get("missing"); ok {
		t.Fatal("unexpected missing cache entry")
	}
}

func TestQueryCacheConcurrentAccessAndInvalidation(t *testing.T) {
	cache := NewQueryCache[int, int]()
	const workers = 8
	const iterations = 250
	var wg sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		worker := worker
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				key := worker*iterations + i
				cache.Set(key, i, "shared", "worker")
				cache.Get(key)
				if i%17 == 0 {
					cache.Snapshot()
				}
				if i%23 == 0 {
					cache.InvalidateTags("worker")
				}
			}
		}()
	}
	wg.Wait()
	cache.Set(-1, 99, "final")
	if got, _, ok := cache.Get(-1); !ok || got != 99 {
		t.Fatalf("final entry = %d, %t", got, ok)
	}
}
