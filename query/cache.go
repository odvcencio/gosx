package query

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
)

// CacheSnapshotVersion is the current serialized query-cache snapshot version.
const CacheSnapshotVersion = 1

var (
	ErrInvalidCacheSnapshot = errors.New("query: invalid cache snapshot")
	ErrCacheSnapshotVersion = errors.New("query: unsupported cache snapshot version")
)

// CacheEntry is a defensive copy of one cached value and its metadata.
type CacheEntry[V any] struct {
	Value    V
	Tags     []string
	Revision uint64
}

type cacheItem[V any] struct {
	value    V
	tags     []string
	revision uint64
}

// QueryCacheSnapshot is a portable representation of a typed query cache.
type QueryCacheSnapshot[K comparable, V any] struct {
	Version  int                             `json:"version"`
	Revision uint64                          `json:"revision"`
	Entries  []QueryCacheSnapshotEntry[K, V] `json:"entries"`
}

// QueryCacheSnapshotEntry stores one key/value pair and its tag metadata.
type QueryCacheSnapshotEntry[K comparable, V any] struct {
	Key      K        `json:"key"`
	Value    V        `json:"value"`
	Tags     []string `json:"tags,omitempty"`
	Revision uint64   `json:"revision"`
}

// QueryCache is a concurrency-safe, typed query result cache. Tags are indexed
// so invalidation removes only matching entries. Revisions increase on every
// successful mutation and are never reused by this cache instance.
type QueryCache[K comparable, V any] struct {
	mu       sync.RWMutex
	items    map[K]cacheItem[V]
	tagIndex map[string]map[K]struct{}
	revision uint64
}

// NewQueryCache creates an empty typed query cache.
func NewQueryCache[K comparable, V any]() *QueryCache[K, V] {
	return &QueryCache[K, V]{items: make(map[K]cacheItem[V]), tagIndex: make(map[string]map[K]struct{})}
}

func (c *QueryCache[K, V]) initLocked() {
	if c.items == nil {
		c.items = make(map[K]cacheItem[V])
	}
	if c.tagIndex == nil {
		c.tagIndex = make(map[string]map[K]struct{})
	}
}

func compactCacheTags(tags []string) []string {
	seen := make(map[string]struct{}, len(tags))
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		tag = strings.TrimSpace(tag)
		if tag == "" {
			continue
		}
		if _, ok := seen[tag]; ok {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
	}
	sort.Strings(out)
	return out
}

func (c *QueryCache[K, V]) bumpLocked() uint64 {
	c.revision++
	if c.revision == 0 { // keep zero reserved for a missing revision
		c.revision++
	}
	return c.revision
}

func (c *QueryCache[K, V]) addTagsLocked(key K, tags []string) {
	for _, tag := range tags {
		keys := c.tagIndex[tag]
		if keys == nil {
			keys = make(map[K]struct{})
			c.tagIndex[tag] = keys
		}
		keys[key] = struct{}{}
	}
}

func (c *QueryCache[K, V]) removeTagsLocked(key K, tags []string) {
	for _, tag := range tags {
		keys := c.tagIndex[tag]
		delete(keys, key)
		if len(keys) == 0 {
			delete(c.tagIndex, tag)
		}
	}
}

// Set stores value and replaces the key's tag set. It returns the new revision.
func (c *QueryCache[K, V]) Set(key K, value V, tags ...string) uint64 {
	if c == nil {
		return 0
	}
	cleanTags := compactCacheTags(tags)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.initLocked()
	if prior, ok := c.items[key]; ok {
		c.removeTagsLocked(key, prior.tags)
	}
	rev := c.bumpLocked()
	c.items[key] = cacheItem[V]{value: value, tags: cleanTags, revision: rev}
	c.addTagsLocked(key, cleanTags)
	return rev
}

// Get retrieves a value and its item revision.
func (c *QueryCache[K, V]) Get(key K) (value V, revision uint64, ok bool) {
	entry, ok := c.GetEntry(key)
	return entry.Value, entry.Revision, ok
}

// GetEntry retrieves a value, tags, and item revision. The returned tag slice
// is independent of the cache's internal index.
func (c *QueryCache[K, V]) GetEntry(key K) (entry CacheEntry[V], ok bool) {
	if c == nil {
		return entry, false
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	item, ok := c.items[key]
	if !ok {
		return entry, false
	}
	entry = CacheEntry[V]{Value: item.value, Tags: append([]string(nil), item.tags...), Revision: item.revision}
	return entry, true
}

// Revision returns the latest cache-wide mutation revision.
func (c *QueryCache[K, V]) Revision() uint64 {
	if c == nil {
		return 0
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.revision
}

// Delete removes key and returns true when an entry existed.
func (c *QueryCache[K, V]) Delete(key K) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	item, ok := c.items[key]
	if !ok {
		return false
	}
	c.removeTagsLocked(key, item.tags)
	delete(c.items, key)
	c.bumpLocked()
	return true
}

// InvalidateTags deletes entries indexed by any of tags and returns the latest
// cache revision. A non-empty invalidation advances the revision even when no
// current entry matches, so commit events remain observable.
func (c *QueryCache[K, V]) InvalidateTags(tags ...string) uint64 {
	if c == nil {
		return 0
	}
	cleanTags := compactCacheTags(tags)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.initLocked()
	return c.invalidateLocked(cleanTags)
}

func (c *QueryCache[K, V]) invalidateLocked(tags []string) uint64 {
	if len(tags) == 0 {
		return c.revision
	}
	keysToDelete := make(map[K]struct{})
	for _, tag := range tags {
		for key := range c.tagIndex[tag] {
			keysToDelete[key] = struct{}{}
		}
	}
	for key := range keysToDelete {
		if item, ok := c.items[key]; ok {
			c.removeTagsLocked(key, item.tags)
			delete(c.items, key)
		}
	}
	return c.bumpLocked()
}

// InvalidateTag deletes entries indexed by tag and returns the latest cache
// revision.
func (c *QueryCache[K, V]) InvalidateTag(tag string) uint64 {
	return c.InvalidateTags(tag)
}

// InvalidateTagsIfRevision atomically verifies key's item revision and, when it
// matches, invalidates the supplied tags. It supports committing optimistic
// mutations without a check/invalidate race.
func (c *QueryCache[K, V]) InvalidateTagsIfRevision(key K, expected uint64, tags ...string) (bool, uint64) {
	if c == nil {
		return false, 0
	}
	cleanTags := compactCacheTags(tags)
	c.mu.Lock()
	defer c.mu.Unlock()
	item, ok := c.items[key]
	if !ok || item.revision != expected {
		return false, c.revision
	}
	return true, c.invalidateLocked(cleanTags)
}

// RestoreIfRevision restores a previous entry only if key still has expected's
// revision. Restoration itself receives a fresh revision; revision numbers are
// never rolled back or reused.
func (c *QueryCache[K, V]) RestoreIfRevision(key K, expected uint64, previous CacheEntry[V], existed bool) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	current, ok := c.items[key]
	if !ok || current.revision != expected {
		return false
	}
	c.removeTagsLocked(key, current.tags)
	if !existed {
		delete(c.items, key)
		c.bumpLocked()
		return true
	}
	tags := compactCacheTags(previous.Tags)
	rev := c.bumpLocked()
	c.items[key] = cacheItem[V]{value: previous.Value, tags: tags, revision: rev}
	c.addTagsLocked(key, tags)
	return true
}

// Snapshot captures entries and tag metadata in deterministic key order when
// keys have stable JSON encodings.
func (c *QueryCache[K, V]) Snapshot() QueryCacheSnapshot[K, V] {
	snapshot := QueryCacheSnapshot[K, V]{Version: CacheSnapshotVersion}
	if c == nil {
		return snapshot
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	snapshot.Revision = c.revision
	snapshot.Entries = make([]QueryCacheSnapshotEntry[K, V], 0, len(c.items))
	for key, item := range c.items {
		snapshot.Entries = append(snapshot.Entries, QueryCacheSnapshotEntry[K, V]{
			Key: key, Value: item.value, Tags: append([]string(nil), item.tags...), Revision: item.revision,
		})
	}
	sort.Slice(snapshot.Entries, func(i, j int) bool {
		a, errA := json.Marshal(snapshot.Entries[i].Key)
		b, errB := json.Marshal(snapshot.Entries[j].Key)
		if errA != nil || errB != nil {
			return fmt.Sprint(snapshot.Entries[i].Key) < fmt.Sprint(snapshot.Entries[j].Key)
		}
		return string(a) < string(b)
	})
	return snapshot
}

// Restore atomically replaces cache contents from a snapshot. It validates the
// complete snapshot before changing state and advances this cache's revision,
// preserving monotonicity even when restoring an older snapshot.
func (c *QueryCache[K, V]) Restore(snapshot QueryCacheSnapshot[K, V]) error {
	if c == nil {
		return errors.New("query: restore into nil cache")
	}
	if snapshot.Version != CacheSnapshotVersion {
		return fmt.Errorf("%w: %d", ErrCacheSnapshotVersion, snapshot.Version)
	}
	items := make(map[K]cacheItem[V], len(snapshot.Entries))
	index := make(map[string]map[K]struct{})
	for _, entry := range snapshot.Entries {
		if _, exists := items[entry.Key]; exists {
			return fmt.Errorf("%w: duplicate key", ErrInvalidCacheSnapshot)
		}
		tags := compactCacheTags(entry.Tags)
		items[entry.Key] = cacheItem[V]{value: entry.Value, tags: tags}
		for _, tag := range tags {
			if index[tag] == nil {
				index[tag] = make(map[K]struct{})
			}
			index[tag][entry.Key] = struct{}{}
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if snapshot.Revision > c.revision {
		c.revision = snapshot.Revision
	}
	if c.revision != ^uint64(0) {
		c.revision++
	}
	for key, item := range items {
		item.revision = c.revision
		items[key] = item
	}
	c.items, c.tagIndex = items, index
	return nil
}
