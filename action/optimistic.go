package action

import (
	"context"
	"errors"

	"m31labs.dev/gosx/query"
)

// ErrStaleOptimisticRevision means another cache mutation replaced or removed
// the optimistic value before the action could commit.
var ErrStaleOptimisticRevision = errors.New("action: stale optimistic cache revision")

// OptimisticRunner applies a provisional typed cache value, runs an action,
// then invalidates committed tags or conditionally rolls the provisional value
// back. The cache's per-entry revisions prevent a failed action from
// overwriting a concurrent update.
type OptimisticRunner[K comparable, V any] struct {
	cache       *query.QueryCache[K, V]
	invalidator TagInvalidator
}

// NewOptimisticRunner creates a runner over cache. An optional tag invalidator
// is notified after the cache invalidation commits successfully.
func NewOptimisticRunner[K comparable, V any](cache *query.QueryCache[K, V], invalidators ...TagInvalidator) *OptimisticRunner[K, V] {
	runner := &OptimisticRunner[K, V]{cache: cache}
	if len(invalidators) > 0 {
		runner.invalidator = invalidators[0]
	}
	return runner
}

// Cache returns the cache coordinated by this runner.
func (r *OptimisticRunner[K, V]) Cache() *query.QueryCache[K, V] {
	if r == nil {
		return nil
	}
	return r.cache
}

// Run executes action after writing optimistic. If action fails, the previous
// cache state is restored only if optimistic is still the current revision. On
// success, tag invalidation is committed atomically against that same revision;
// stale actions return [ErrStaleOptimisticRevision] and do not invalidate tags.
func (r *OptimisticRunner[K, V]) Run(ctx context.Context, key K, optimistic V, tags []string, action func(context.Context) error) error {
	if r == nil || r.cache == nil {
		return errors.New("action: optimistic runner has no query cache")
	}
	if action == nil {
		return errors.New("action: optimistic action is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	previous, existed := r.cache.GetEntry(key)
	optimisticRevision := r.cache.Set(key, optimistic, tags...)
	if err := action(ctx); err != nil {
		r.cache.RestoreIfRevision(key, optimisticRevision, previous, existed)
		return err
	}
	committed, _ := r.cache.InvalidateTagsIfRevision(key, optimisticRevision, tags...)
	if !committed {
		return ErrStaleOptimisticRevision
	}
	if r.invalidator != nil {
		for _, tag := range compactActionTags(tags) {
			r.invalidator.RevalidateTag(tag)
		}
	}
	return nil
}

// RunTypedOptimistic adapts a typed action-like callback that returns a value
// while retaining the same optimistic cache and commit semantics.
func RunTypedOptimistic[K comparable, V any, Out any](runner *OptimisticRunner[K, V], ctx context.Context, key K, optimistic V, tags []string, action func(context.Context) (Out, error)) (Out, error) {
	var out Out
	if action == nil {
		return out, errors.New("action: optimistic action is nil")
	}
	err := runner.Run(ctx, key, optimistic, tags, func(ctx context.Context) error {
		var err error
		out, err = action(ctx)
		return err
	})
	return out, err
}
