package storage

import (
	"context"
	"sort"
	"strings"
	"sync"
)

// MemoryBackend is an in-memory Backend. It never fails, and is safe for
// concurrent use. It is the default backend on every platform except
// GOOS=js/GOARCH=wasm, and is also useful directly in tests or for a native
// (non-browser) game client that wants Store's API without persistence.
type MemoryBackend struct {
	mu     sync.RWMutex
	values map[string]string
}

// NewMemoryBackend creates an empty in-memory Backend.
func NewMemoryBackend() *MemoryBackend {
	return &MemoryBackend{values: make(map[string]string)}
}

func (b *MemoryBackend) Get(key string) (string, bool) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	v, ok := b.values[key]
	return v, ok
}

func (b *MemoryBackend) Set(key, value string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.values[key] = value
	return nil
}

func (b *MemoryBackend) Delete(key string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.values, key)
	return nil
}

// SwapIfMatch implements CASBackend: the comparison and the write happen under
// one lock.
func (b *MemoryBackend) SwapIfMatch(_ context.Context, key, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, exists := b.values[key]
	if exists != expectExists || (expectExists && cur != expectVal) {
		return cur, exists, ErrConflict
	}
	b.values[key] = newVal
	return newVal, true, nil
}

// DeleteIfMatch implements ConditionalDeleter under one lock.
func (b *MemoryBackend) DeleteIfMatch(_ context.Context, key, expectVal string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, exists := b.values[key]
	if !exists || cur != expectVal {
		return ErrConflict
	}
	delete(b.values, key)
	return nil
}

// Keys returns sorted keys matching prefix when total entries do not exceed limit.
func (b *MemoryBackend) Keys(prefix string, limit int) ([]string, error) {
	if limit <= 0 {
		return nil, ErrKeyLimit
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	if len(b.values) > limit {
		return nil, ErrKeyLimit
	}
	var out []string
	for k := range b.values {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out, nil
}
