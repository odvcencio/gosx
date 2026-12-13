//go:build !js || !wasm

package storage

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// holdBackend blocks one chosen Set or Get until released.
type holdBackend struct {
	*MemoryBackend
	mu      sync.Mutex
	holdSet string // Set of this key blocks
	holdGet string // Get of this key blocks after it read its value
	entered chan struct{}
	release chan struct{}
}

func newHoldBackend() *holdBackend {
	return &holdBackend{MemoryBackend: NewMemoryBackend(), entered: make(chan struct{}, 4), release: make(chan struct{})}
}

func (h *holdBackend) arm(setKey, getKey string) {
	h.mu.Lock()
	h.holdSet, h.holdGet = setKey, getKey
	h.mu.Unlock()
}

func (h *holdBackend) Set(key, value string) error {
	h.mu.Lock()
	hold := h.holdSet == key
	h.mu.Unlock()
	if hold {
		h.entered <- struct{}{}
		<-h.release
	}
	return h.MemoryBackend.Set(key, value)
}

func (h *holdBackend) Get(key string) (string, bool) {
	v, ok := h.MemoryBackend.Get(key)
	h.mu.Lock()
	hold := h.holdGet == key
	if hold {
		h.holdGet = ""
	}
	h.mu.Unlock()
	if hold {
		h.entered <- struct{}{}
		<-h.release
	}
	return v, ok
}

func TestRefreshKeepsWriteQueuedBehindIt(t *testing.T) {
	ctx := context.Background()
	fb := newHoldBackend()
	s, err := OpenIndexedDB(ctx, "refresh-queued", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	// Hold the writer on one write so a refresh queues behind it.
	fb.arm("block", "")
	if err := s.Set("block", "x"); err != nil {
		t.Fatal(err)
	}
	<-fb.entered
	done := make(chan error, 1)
	go func() { done <- s.Refresh(ctx) }()
	for len(s.opCh) < 1 {
		time.Sleep(time.Millisecond)
	}
	// This write changes the cache now and its commit queues after the refresh.
	if err := s.Set("k", "new"); err != nil {
		t.Fatal(err)
	}
	close(fb.release)
	if err := <-done; err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if err := s.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	durable, _ := fb.MemoryBackend.Get("k")
	if got, _ := s.Get("k"); got != "new" || durable != "new" {
		t.Fatalf("after Flush Get(k) = %q, backend = %q, want both \"new\"", got, durable)
	}
}

func fallbackOnlyStore(fb Backend) *IndexedDBStore {
	s := newIndexedDBStore("fallback-only", IndexedDBOptions{Fallback: fb})
	s.unavail, s.hydrated = true, true
	close(s.readyCh)
	close(s.loopDone)
	return s
}

func TestFallbackRefreshKeepsConditionalAndDurableWrites(t *testing.T) {
	ctx := context.Background()
	for name, write := range map[string]func(s *IndexedDBStore) error{
		"SwapIfMatch": func(s *IndexedDBStore) error { _, _, err := s.SwapIfMatch(ctx, "k", "v1", true, "v2"); return err },
		"SetDurable":  func(s *IndexedDBStore) error { return s.SetDurable(ctx, "k", "v2") },
	} {
		fb := newHoldBackend()
		_ = fb.MemoryBackend.Set("k", "v1")
		s := fallbackOnlyStore(fb)
		fb.arm("", "k")
		done := make(chan error, 1)
		go func() { done <- s.Refresh(ctx) }()
		<-fb.entered // the snapshot has read the old value
		if err := write(s); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		close(fb.release)
		if err := <-done; err != nil {
			t.Fatalf("%s: Refresh: %v", name, err)
		}
		if got, _ := s.Get("k"); got != "v2" {
			t.Fatalf("%s: Get(k) = %q after the refresh, want the completed write v2", name, got)
		}
	}
}

func TestConcurrentFallbackRefreshesDoNotLoseWrites(t *testing.T) {
	ctx := context.Background()
	fb := newHoldBackend()
	_ = fb.MemoryBackend.Set("k", "v1")
	s := fallbackOnlyStore(fb)
	fb.arm("", "k")
	first := make(chan error, 1)
	go func() { first <- s.Refresh(ctx) }()
	<-fb.entered
	second := make(chan error, 1)
	go func() { second <- s.Refresh(ctx) }()
	if _, _, err := s.SwapIfMatch(ctx, "k", "v1", true, "v2"); err != nil {
		t.Fatal(err)
	}
	close(fb.release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get("k"); got != "v2" {
		t.Fatalf("Get(k) = %q, want v2", got)
	}
}

// failFirstSet rejects exactly its first Set.
type failFirstSet struct {
	*MemoryBackend
	mu    sync.Mutex
	calls int
}

func (f *failFirstSet) Set(key, value string) error {
	f.mu.Lock()
	f.calls++
	first := f.calls == 1
	f.mu.Unlock()
	if first {
		return errors.New("transient write failure")
	}
	return f.MemoryBackend.Set(key, value)
}

func TestNativeStartupWriteRetriedAfterRejectionStaysInCache(t *testing.T) {
	ctx := context.Background()
	fb := &failFirstSet{MemoryBackend: NewMemoryBackend()}
	s := newIndexedDBStore("startup-retry", IndexedDBOptions{Fallback: fb})
	// Two writes of one key before the store hydrates; the backend rejects the first.
	if err := s.Set("k", "v"); err != nil {
		t.Fatal(err)
	}
	if err := s.Set("k", "v"); err != nil {
		t.Fatal(err)
	}
	go s.start()
	defer s.Close()
	if err := s.AwaitReady(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Flush(ctx); err == nil {
		t.Fatal("Flush hid the rejected write")
	}
	durable, _ := fb.MemoryBackend.Get("k")
	if got, _ := s.Get("k"); got != "v" || durable != "v" {
		t.Fatalf("Get(k) = %q, backend = %q, want both \"v\"", got, durable)
	}
}

type holdCASBackend struct {
	*holdBackend
}

func (h holdCASBackend) SwapIfMatch(ctx context.Context, key, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	v, exists, err := h.MemoryBackend.SwapIfMatch(ctx, key, expectVal, expectExists, newVal)
	h.entered <- struct{}{}
	<-h.release
	return v, exists, err
}

func TestBackendResultKeepsNewerQueuedWrite(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	for _, tt := range []struct {
		name         string
		holdRead     bool
		holdWrite    bool
		deleteQueued bool
		run          func(*IndexedDBStore) idbOpResult
		want         idbOpResult
	}{
		{
			name:     "read fresh before set",
			holdRead: true,
			run: func(s *IndexedDBStore) idbOpResult {
				v, exists, err := s.ReadFresh(ctx, "k")
				return idbOpResult{value: v, exists: exists, err: err}
			},
			want: idbOpResult{value: "old", exists: true},
		},
		{
			name:         "durable set before delete",
			holdWrite:    true,
			deleteQueued: true,
			run: func(s *IndexedDBStore) idbOpResult {
				err := s.SetDurable(ctx, "k", "committed")
				return idbOpResult{err: err}
			},
		},
		{
			name:         "successful swap before delete",
			deleteQueued: true,
			run: func(s *IndexedDBStore) idbOpResult {
				v, exists, err := s.SwapIfMatch(ctx, "k", "old", true, "committed")
				return idbOpResult{value: v, exists: exists, err: err}
			},
			want: idbOpResult{value: "committed", exists: true},
		},
		{
			name: "conflicting swap before set",
			run: func(s *IndexedDBStore) idbOpResult {
				v, exists, err := s.SwapIfMatch(ctx, "k", "stale", true, "committed")
				return idbOpResult{value: v, exists: exists, err: err}
			},
			want: idbOpResult{value: "old", exists: true, err: ErrConflict},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fb := newHoldBackend()
			_ = fb.MemoryBackend.Set("k", "old")
			s, err := OpenIndexedDB(ctx, "read-while-write-queued", IndexedDBOptions{Fallback: holdCASBackend{fb}})
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			var release sync.Once
			unblock := func() { release.Do(func() { close(fb.release) }) }
			defer unblock()

			if tt.holdRead {
				fb.arm("", "k")
			} else if tt.holdWrite {
				fb.arm("k", "")
			}
			result := make(chan idbOpResult, 1)
			go func() { result <- tt.run(s) }()
			select {
			case <-fb.entered:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}

			if tt.deleteQueued {
				err = s.Delete("k")
			} else {
				err = s.Set("k", "queued")
			}
			if err != nil {
				t.Fatal(err)
			}

			unblock()
			got := <-result
			if got.value != tt.want.value || got.exists != tt.want.exists || !errors.Is(got.err, tt.want.err) {
				t.Fatalf("operation result = %+v, want %+v", got, tt.want)
			}
			if err := s.Flush(ctx); err != nil {
				t.Fatal(err)
			}
			value, exists := s.Get("k")
			durable, durableExists := fb.MemoryBackend.Get("k")
			if value != durable || exists != durableExists || exists == tt.deleteQueued || (exists && value != "queued") {
				t.Errorf("after Flush: cache = (%q, %v), backend = (%q, %v), queued delete = %v", value, exists, durable, durableExists, tt.deleteQueued)
			}
		})
	}
}

type rejectingFallbackWrites struct {
	*MemoryBackend
	reject error
}

func (b *rejectingFallbackWrites) Set(key, value string) error {
	if b.reject != nil {
		return b.reject
	}
	return b.MemoryBackend.Set(key, value)
}

func (b *rejectingFallbackWrites) Delete(key string) error {
	if b.reject != nil {
		return b.reject
	}
	return b.MemoryBackend.Delete(key)
}

func TestFallbackWriteFailureKeepsDurableValue(t *testing.T) {
	for _, tt := range []struct {
		name    string
		key     string
		persist bool
		write   func(*IndexedDBStore, string) error
	}{
		{
			name:    "set existing key",
			key:     "save",
			persist: true,
			write:   func(s *IndexedDBStore, key string) error { return s.Set(key, "uncommitted") },
		},
		{
			name:  "set new key",
			key:   "new",
			write: func(s *IndexedDBStore, key string) error { return s.Set(key, "uncommitted") },
		},
		{
			name:    "delete existing key",
			key:     "save",
			persist: true,
			write:   (*IndexedDBStore).Delete,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fb := &rejectingFallbackWrites{MemoryBackend: NewMemoryBackend()}
			s := fallbackOnlyStore(fb)
			defer s.Close()
			if tt.persist {
				if err := s.Set(tt.key, "old"); err != nil {
					t.Fatal(err)
				}
				if got, ok := s.Get(tt.key); !ok || got != "old" {
					t.Fatalf("Get after Set = (%q, %v), want old", got, ok)
				}
				_ = fb.MemoryBackend.Set(tt.key, "other writer")
			}

			fb.reject = errors.New("fallback write failed")
			if err := tt.write(s, tt.key); !errors.Is(err, fb.reject) {
				t.Fatalf("write = %v, want %v", err, fb.reject)
			}
			s.mu.RLock()
			cached, exists := s.cache[tt.key]
			s.mu.RUnlock()
			if exists != tt.persist || (exists && cached != "other writer") {
				t.Fatalf("cache after rejected write = (%q, %v), want current durable state", cached, exists)
			}

			fb.reject = nil
			if err := s.Delete(tt.key); err != nil {
				t.Fatal(err)
			}
			if got, ok := s.Get(tt.key); ok {
				t.Fatalf("Get after Delete found %q", got)
			}
		})
	}
}

func TestConcurrentSetsKeepCacheAndBackendInOrder(t *testing.T) {
	ctx := context.Background()
	fb := NewMemoryBackend()
	s, err := OpenIndexedDB(ctx, "order-race", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 25; i++ {
				_ = s.Set("k", fmt.Sprintf("g%d-i%d", g, i))
			}
		}(g)
	}
	wg.Wait()
	if err := s.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	cached, _ := s.Get("k")
	durable, ok := fb.Get("k")
	if !ok {
		t.Fatal("backend has no value after Flush")
	}
	if cached != durable {
		t.Fatalf("cache %q and backend %q disagree after Flush", cached, durable)
	}
}

func TestSetRacingCloseNeverAcknowledgesLostWrite(t *testing.T) {
	ctx := context.Background()
	fb := NewMemoryBackend()
	s, err := OpenIndexedDB(ctx, "close-race", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	const n = 64
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = s.Set(fmt.Sprintf("k%d", i), fmt.Sprintf("v%d", i))
		}(i)
	}
	closeErr := s.Close()
	_ = closeErr
	wg.Wait()
	for i, err := range errs {
		if err == nil {
			v, ok := fb.Get(fmt.Sprintf("k%d", i))
			if !ok || v != fmt.Sprintf("v%d", i) {
				t.Fatalf("Set k%d returned nil but backend holds %q (ok=%v)", i, v, ok)
			}
		} else if !errors.Is(err, errIndexedDBClosed) {
			t.Fatalf("Set k%d error = %v, want closed error", i, err)
		}
	}
}

func TestEnqueueHonorsContextDeadlines(t *testing.T) {
	ctx := context.Background()
	fb := newHoldBackend()
	s, err := OpenIndexedDB(ctx, "enqueue-ctx", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	fb.arm("block", "")
	if err := s.Set("block", "x"); err != nil {
		t.Fatal(err)
	}
	<-fb.entered // writer is stalled inside the backend
	for i := 0; i < cap(s.opCh); i++ {
		if err := s.Set(fmt.Sprintf("fill%d", i), "v"); err != nil {
			t.Fatal(err)
		}
	}
	blocked := make(chan error, 1)
	go func() { blocked <- s.Set("overflow", "v") }()
	for len(s.opCh) < cap(s.opCh) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // let the extra Set reach its enqueue wait

	flushCtx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	flushDone := make(chan error, 1)
	go func() { flushDone <- s.Flush(flushCtx) }()
	select {
	case err := <-flushDone:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Flush err = %v, want DeadlineExceeded", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Flush did not honor its context deadline")
	}

	readCtx, cancel2 := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel2()
	readDone := make(chan error, 1)
	go func() {
		_, _, err := s.ReadFresh(readCtx, "fill0")
		readDone <- err
	}()
	select {
	case err := <-readDone:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ReadFresh err = %v, want DeadlineExceeded", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ReadFresh did not honor its context deadline")
	}

	close(fb.release)
	if err := <-blocked; err != nil {
		t.Fatalf("queued Set after release: %v", err)
	}
	if err := s.Flush(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestFallbackDurableWritesAfterCloseFail(t *testing.T) {
	ctx := context.Background()
	fb := NewMemoryBackend()
	_ = fb.Set("k", "v1")
	s := fallbackOnlyStore(fb)
	if err := s.SetDurable(ctx, "k", "v2"); err != nil {
		t.Fatalf("SetDurable before close: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.SetDurable(ctx, "k", "v3"); !errors.Is(err, errIndexedDBClosed) {
		t.Fatalf("SetDurable after close err = %v, want closed", err)
	}
	if v, _ := fb.Get("k"); v != "v2" {
		t.Fatalf("fallback changed after close: %q, want v2", v)
	}
	if _, _, err := s.SwapIfMatch(ctx, "k", "v2", true, "v4"); !errors.Is(err, errIndexedDBClosed) {
		t.Fatalf("SwapIfMatch after close err = %v, want closed", err)
	}
	if v, _ := fb.Get("k"); v != "v2" {
		t.Fatalf("fallback changed by swap after close: %q, want v2", v)
	}
}
