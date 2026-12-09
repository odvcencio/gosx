//go:build !js || !wasm

package storage

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
)

// plainBackend hides every optional interface of the backend it wraps.
type plainBackend struct{ Backend }

// readHook runs a function after each Get returns its value, to model another
// tab writing in the window after the value was read.
type readHook struct {
	*MemoryBackend
	after func(key string)
}

func (r *readHook) Get(key string) (string, bool) {
	v, ok := r.MemoryBackend.Get(key)
	if r.after != nil {
		r.after(key)
	}
	return v, ok
}

func TestMigrateKeepsSourceValueChangedAfterCopy(t *testing.T) {
	ctx := context.Background()
	src := &readHook{MemoryBackend: NewMemoryBackend()}
	_ = src.MemoryBackend.Set("k", "A")
	src.after = func(key string) { _ = src.MemoryBackend.Set(key, "B") }
	dst, err := OpenIndexedDB(ctx, "mig-src-changed")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()

	_, err = dst.Migrate(ctx, src, []string{"k"}, true)
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("Migrate err = %v, want ErrConflict for the changed source", err)
	}
	if v, ok := src.MemoryBackend.Get("k"); !ok || v != "B" {
		t.Fatalf("source = (%q, %v), want the newer value B kept", v, ok)
	}
}

func TestMigrateKeepsDestinationValueWrittenAfterAbsenceCheck(t *testing.T) {
	ctx := context.Background()
	dst, err := OpenIndexedDB(ctx, "mig-dst-written")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	src := &readHook{MemoryBackend: NewMemoryBackend()}
	_ = src.MemoryBackend.Set("k", "old")
	src.after = func(key string) { _ = dst.Set(key, "newer") }

	n, err := dst.Migrate(ctx, src, []string{"k"}, true)
	if err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if n != 0 {
		t.Fatalf("migrated %d keys, want 0 because the destination was written first", n)
	}
	if v, _ := dst.Get("k"); v != "newer" {
		t.Fatalf("destination = %q, want the value written during migration", v)
	}
	if v, ok := src.MemoryBackend.Get("k"); !ok || v != "old" {
		t.Fatalf("source = (%q, %v), want it kept because nothing moved", v, ok)
	}
}

func TestMigrateNeverDeletesFromSourceWithoutConditionalDelete(t *testing.T) {
	ctx := context.Background()
	mem := NewMemoryBackend()
	_ = mem.Set("k", "v")
	dst, err := OpenIndexedDB(ctx, "mig-plain-src")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	n, err := dst.Migrate(ctx, plainBackend{mem}, []string{"k"}, true)
	if err != nil || n != 1 {
		t.Fatalf("Migrate = (%d, %v), want (1, nil)", n, err)
	}
	if v, ok := mem.Get("k"); !ok || v != "v" {
		t.Fatalf("source = (%q, %v), want it retained", v, ok)
	}
}

func TestNamespacedSwapRefusesBackendWithoutAtomicCompare(t *testing.T) {
	mem := NewMemoryBackend()
	n := New("p", plainBackend{mem})
	_, _, err := n.SwapIfMatch(context.Background(), "k", "", false, "v")
	if !errors.Is(err, ErrAtomicUnsupported) {
		t.Fatalf("SwapIfMatch err = %v, want ErrAtomicUnsupported", err)
	}
	if _, ok := mem.Get("p.k"); ok {
		t.Fatal("refused swap still wrote")
	}
}

func TestIndexedDBSwapRefusesNonAtomicFallback(t *testing.T) {
	ctx := context.Background()
	s, err := OpenIndexedDB(ctx, "swap-plain-fb", IndexedDBOptions{Fallback: plainBackend{NewMemoryBackend()}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, _, err := s.SwapIfMatch(ctx, "k", "", false, "v"); !errors.Is(err, ErrAtomicUnsupported) {
		t.Fatalf("SwapIfMatch err = %v, want ErrAtomicUnsupported", err)
	}
}

func TestMemoryBackendSwapIfMatchHasOneWinner(t *testing.T) {
	b := NewMemoryBackend()
	var wg sync.WaitGroup
	var mu sync.Mutex
	wins := 0
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, _, err := b.SwapIfMatch(context.Background(), "k", "", false, "v"); err == nil {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if wins != 1 {
		t.Fatalf("%d winners, want 1", wins)
	}
}

// bufferedBackend accepts writes into a buffer and fails when flushed.
type bufferedBackend struct {
	*MemoryBackend
	flushErr error
}

func (b *bufferedBackend) Flush(context.Context) error { return b.flushErr }

func TestSetDurableAwaitsBufferedFallbackFlush(t *testing.T) {
	ctx := context.Background()
	flushErr := errors.New("flush failed")
	fb := &bufferedBackend{MemoryBackend: NewMemoryBackend(), flushErr: flushErr}
	s, err := OpenIndexedDB(ctx, "durable-buffered", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.SetDurable(ctx, "k", "v"); !errors.Is(err, flushErr) {
		t.Fatalf("SetDurable = %v, want the fallback's flush error", err)
	}
}

// gatedBackend blocks Keys until released, so a test can write during a refresh.
type gatedBackend struct {
	*MemoryBackend
	entered chan struct{}
	release chan struct{}
	armed   atomic.Bool
}

func (g *gatedBackend) Keys(prefix string, limit int) ([]string, error) {
	if g.armed.Load() {
		g.entered <- struct{}{}
		<-g.release
	}
	return g.MemoryBackend.Keys(prefix, limit)
}

func TestRefreshKeepsWritesMadeWhileItReads(t *testing.T) {
	ctx := context.Background()
	fb := &gatedBackend{MemoryBackend: NewMemoryBackend(), entered: make(chan struct{}, 1), release: make(chan struct{})}
	_ = fb.MemoryBackend.Set("k", "old")
	_ = fb.MemoryBackend.Set("gone", "x")
	s, err := OpenIndexedDB(ctx, "refresh-race", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	fb.armed.Store(true)
	done := make(chan error, 1)
	go func() { done <- s.Refresh(ctx) }()
	<-fb.entered
	if err := s.Set("k", "new"); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("gone"); err != nil {
		t.Fatal(err)
	}
	close(fb.release)
	if err := <-done; err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if err := s.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	if v, _ := s.Get("k"); v != "new" {
		t.Fatalf("Get(k) = %q after Flush, want the write made during refresh", v)
	}
	if _, ok := s.Get("gone"); ok {
		t.Fatal("delete made during refresh was undone by the snapshot")
	}
	fresh, _, _ := s.ReadFresh(ctx, "k")
	if fresh != "new" {
		t.Fatalf("ReadFresh(k) = %q", fresh)
	}
}

func TestCloseReportsFailedPendingWrite(t *testing.T) {
	ctx := context.Background()
	quota := errors.New("QuotaExceededError")
	fb := &failingWriteBackend{m: map[string]string{}, failKeys: map[string]error{"big": quota}}
	s, err := OpenIndexedDB(ctx, "close-err", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Set("big", "x"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); !errors.Is(err, quota) {
		t.Fatalf("Close = %v, want the failed write's error", err)
	}
}
