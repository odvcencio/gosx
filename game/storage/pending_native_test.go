//go:build !js || !wasm

package storage

import (
	"context"
	"errors"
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
