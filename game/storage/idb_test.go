//go:build !js || !wasm

package storage

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestIndexedDBNativeRoundTripKeysAndMigration(t *testing.T) {
	ctx := context.Background()
	legacy := NewMemoryBackend()
	_ = legacy.Set("solmara.dynasty.v1", `{"seasons":1}`)
	_ = legacy.Set("solmara.settings", `{"muted":false}`)
	_ = legacy.Set("other.key", "ignore-me")

	store, err := OpenIndexedDB(ctx, "if2112-dynasty")
	if err != nil {
		t.Fatalf("OpenIndexedDB failed: %v", err)
	}
	defer store.Close()

	if !store.Available() {
		t.Fatal("expected native IndexedDBStore to report Available=true")
	}

	// Pre-populate one key in destination to prove Migrate preserves newer dst values.
	if err := store.Set("solmara.settings", `{"muted":true}`); err != nil {
		t.Fatalf("Set failed: %v", err)
	}

	n, err := store.MigratePrefix(ctx, legacy, "solmara.", 64, true)
	if err != nil {
		t.Fatalf("MigratePrefix failed: %v", err)
	}
	if n != 1 {
		t.Fatalf("migrated %d keys, want 1", n)
	}
	if _, ok := legacy.Get("solmara.dynasty.v1"); ok {
		t.Fatal("expected migrated source key to be deleted after Flush")
	}
	if v, ok := legacy.Get("solmara.settings"); !ok || v != `{"muted":false}` {
		t.Fatalf("expected skipped source key to remain intact, got (%q, %v)", v, ok)
	}

	got, ok := store.Get("solmara.dynasty.v1")
	if !ok || got != `{"seasons":1}` {
		t.Fatalf("Get migrated = (%q, %v)", got, ok)
	}
	gotSettings, ok := store.Get("solmara.settings")
	if !ok || gotSettings != `{"muted":true}` {
		t.Fatalf("expected existing destination key preserved, got %q", gotSettings)
	}

	// Verify >5 MB payload round-trip cleanly (dynasty multi-season world).
	big := strings.Repeat("X", 6*1024*1024)
	if err := store.Set("solmara.dynasty.big", big); err != nil {
		t.Fatalf("Set 6MB payload failed: %v", err)
	}
	if err := store.Flush(ctx); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}
	readBack, found, err := store.Read("solmara.dynasty.big")
	if err != nil || !found || len(readBack) != len(big) {
		t.Fatalf("6MB Read = (len=%d, found=%v, err=%v)", len(readBack), found, err)
	}

	keys, err := store.Keys("solmara.", 16)
	if err != nil {
		t.Fatalf("Keys failed: %v", err)
	}
	wantKeys := []string{"solmara.dynasty.big", "solmara.dynasty.v1", "solmara.settings"}
	if !reflect.DeepEqual(keys, wantKeys) {
		t.Fatalf("Keys = %v, want %v", keys, wantKeys)
	}

	if err := store.Delete("solmara.dynasty.big"); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if _, ok := store.Get("solmara.dynasty.big"); ok {
		t.Fatal("expected deleted key absent")
	}
}

type failingWriteBackend struct {
	mu       sync.Mutex
	m        map[string]string
	failKeys map[string]error
}

func (b *failingWriteBackend) Get(k string) (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	v, ok := b.m[k]
	return v, ok
}

func (b *failingWriteBackend) Set(k, v string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err, ok := b.failKeys[k]; ok {
		return err
	}
	b.m[k] = v
	return nil
}

func (b *failingWriteBackend) SwapIfMatch(_ context.Context, k, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, ok := b.m[k]
	if ok != expectExists || (expectExists && cur != expectVal) {
		return cur, ok, ErrConflict
	}
	if err, bad := b.failKeys[k]; bad {
		return cur, ok, err
	}
	b.m[k] = newVal
	return newVal, true, nil
}

func (b *failingWriteBackend) Delete(k string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.m, k)
	return nil
}

func (b *failingWriteBackend) Keys(prefix string, limit int) ([]string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []string
	for k := range b.m {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out, nil
}

func TestIndexedDBDurableConflictAndErrorRollback(t *testing.T) {
	ctx := context.Background()
	quotaErr := errors.New("QuotaExceededError")
	shared := &failingWriteBackend{
		m:        map[string]string{"slot": "v1"},
		failKeys: map[string]error{"big": quotaErr},
	}

	tabA, err := OpenIndexedDB(ctx, "tab-a", IndexedDBOptions{Fallback: shared})
	if err != nil {
		t.Fatal(err)
	}
	defer tabA.Close()

	tabB, err := OpenIndexedDB(ctx, "tab-b", IndexedDBOptions{Fallback: shared})
	if err != nil {
		t.Fatal(err)
	}
	defer tabB.Close()

	// Tab B writes v2 cleanly via SwapIfMatch.
	if _, _, err := tabB.SwapIfMatch(ctx, "slot", "v1", true, "v2"); err != nil {
		t.Fatalf("tabB SwapIfMatch failed: %v", err)
	}

	// Tab A still has stale "v1" cached, but SwapIfMatch must read durable "v2" and fail with ErrConflict.
	actual, exists, err := tabA.SwapIfMatch(ctx, "slot", "v1", true, "vA")
	if !errors.Is(err, ErrConflict) || !exists || actual != "v2" {
		t.Fatalf("tabA SwapIfMatch = (%q, %v, %v), want (v2, true, ErrConflict)", actual, exists, err)
	}
	if got, ok := tabA.Get("slot"); !ok || got != "v2" {
		t.Fatalf("expected tabA cache refreshed to v2, got (%q, %v)", got, ok)
	}

	// Async quota error followed by an unrelated small write must still surface on Flush and roll back cache.
	if err := tabA.Set("big", "too-big"); err != nil {
		t.Fatal(err)
	}
	if err := tabA.Set("small", "ok"); err != nil {
		t.Fatal(err)
	}
	if err := tabA.Flush(ctx); !errors.Is(err, quotaErr) {
		t.Fatalf("Flush after earlier quota error = %v, want quotaErr", err)
	}
	if _, ok := tabA.Get("big"); ok {
		t.Fatal("failed Set must roll back tabA cache for 'big'")
	}
	if err := tabA.SetDurable(ctx, "big", "still-too-big"); !errors.Is(err, quotaErr) {
		t.Fatalf("SetDurable = %v, want quotaErr", err)
	}
}
