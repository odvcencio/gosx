package action

import (
	"context"
	"errors"
	"sync"
	"testing"

	"m31labs.dev/gosx/query"
)

type recordingInvalidator struct {
	mu   sync.Mutex
	tags []string
}

func (r *recordingInvalidator) RevalidateTag(tag string) uint64 {
	r.mu.Lock()
	r.tags = append(r.tags, tag)
	n := len(r.tags)
	r.mu.Unlock()
	return uint64(n)
}

func (r *recordingInvalidator) recorded() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.tags...)
}

func TestOptimisticRunnerRollsBackActionError(t *testing.T) {
	cache := query.NewQueryCache[string, string]()
	cache.Set("user:1", "before", "old-tag")
	runner := NewOptimisticRunner(cache)
	wantErr := errors.New("write failed")
	err := runner.Run(context.Background(), "user:1", "pending", []string{"new-tag"}, func(context.Context) error {
		if got, _, ok := cache.Get("user:1"); !ok || got != "pending" {
			t.Fatalf("action did not observe optimistic value: %q, %t", got, ok)
		}
		return wantErr
	})
	if !errors.Is(err, wantErr) {
		t.Fatalf("Run error = %v, want %v", err, wantErr)
	}
	if got, _, ok := cache.Get("user:1"); !ok || got != "before" {
		t.Fatalf("rollback value = %q, %t", got, ok)
	}
	cache.InvalidateTags("old-tag")
	if _, _, ok := cache.Get("user:1"); ok {
		t.Fatal("rollback did not restore the original tag index")
	}
}

func TestOptimisticRunnerCommitsTagsAfterSuccess(t *testing.T) {
	cache := query.NewQueryCache[string, string]()
	invalidator := &recordingInvalidator{}
	runner := NewOptimisticRunner(cache, invalidator)
	if err := runner.Run(context.Background(), "query", "optimistic", []string{"users", " users "}, func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := cache.Get("query"); ok {
		t.Fatal("committed tag did not invalidate matching cache entry")
	}
	got := invalidator.recorded()
	if len(got) != 1 || got[0] != "users" {
		t.Fatalf("invalidator tags = %v", got)
	}
}

func TestOptimisticRunnerDetectsConcurrentStaleRevision(t *testing.T) {
	cache := query.NewQueryCache[string, int]()
	cache.Set("counter", 0)
	runner := NewOptimisticRunner(cache)
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- runner.Run(context.Background(), "counter", 1, []string{"counter"}, func(context.Context) error {
			close(started)
			<-release
			return nil
		})
	}()
	<-started
	cache.Set("counter", 2, "external")
	close(release)
	if err := <-done; !errors.Is(err, ErrStaleOptimisticRevision) {
		t.Fatalf("Run error = %v, want stale revision", err)
	}
	if got, _, ok := cache.Get("counter"); !ok || got != 2 {
		t.Fatalf("concurrent value was overwritten: %d, %t", got, ok)
	}
}

func TestRunTypedOptimisticReturnsActionValue(t *testing.T) {
	cache := query.NewQueryCache[string, int]()
	runner := NewOptimisticRunner(cache)
	got, err := RunTypedOptimistic(runner, context.Background(), "n", 2, nil, func(context.Context) (string, error) {
		return "done", nil
	})
	if err != nil || got != "done" {
		t.Fatalf("RunTypedOptimistic = %q, %v", got, err)
	}
	if got, _, ok := cache.Get("n"); !ok || got != 2 {
		t.Fatalf("cache entry = %d, %t", got, ok)
	}
}
