// Package ratelimit provides bounded admission shared by HTTP and realtime
// handlers. Callers choose keys and policy; clocks are injectable for replay.
package ratelimit

import (
	"sync"
	"sync/atomic"
	"time"
)

const (
	keyedShardCount       = 64
	expiryScanPerShard    = 16
)

type window struct {
	expires time.Time
	count   int
}

type keyedShard struct {
	mu      sync.Mutex
	entries map[string]window
}

// Keyed is a bounded fixed-window limiter whose independent shards minimize
// contention. Capacity is enforced across all shards with an atomic admission
// count; expiry work is split into bounded scans protected by one shard lock at
// a time.
type Keyed struct {
	shards    [keyedShardCount]keyedShard
	entriesMu sync.Mutex
	entries   map[string]window // aggregate view; mutation is brief and never used for admission
	capacity  int64
	active    atomic.Int64
	now       func() time.Time
}

// NewKeyed bounds the number of live keys. When full it rejects new keys;
// active limits are never evicted to admit an attacker-controlled identity.
func NewKeyed(capacity int, now func() time.Time) *Keyed {
	if now == nil {
		now = time.Now
	}
	l := &Keyed{capacity: int64(max(0, capacity)), now: now, entries: make(map[string]window)}
	for i := range l.shards {
		l.shards[i].entries = make(map[string]window)
	}
	return l
}

// Allow consumes one request from a fixed window. Rejections do not extend it.
// Calls are concurrent-safe. A key should have one consistent limit/window.
func (l *Keyed) Allow(key string, limit int, duration time.Duration) bool {
	if limit <= 0 || duration <= 0 || l.capacity <= 0 {
		return false
	}
	now := l.now()
	shard := &l.shards[keyedHash(key)%keyedShardCount]
	shard.mu.Lock()
	rate, exists := shard.entries[key]
	if exists && now.Before(rate.expires) {
		if rate.count >= limit {
			shard.mu.Unlock()
			return false
		}
		rate.count++
		shard.entries[key] = rate
		shard.mu.Unlock()
		return true
	}
	if exists {
		delete(shard.entries, key)
		l.noteDelete(key)
		l.active.Add(-1)
	}
	shard.mu.Unlock()

	if l.active.Load() >= l.capacity {
		l.expireSome(now)
	}

	shard.mu.Lock()
	defer shard.mu.Unlock()
	rate, exists = shard.entries[key]
	if exists && !now.Before(rate.expires) {
		delete(shard.entries, key)
		l.noteDelete(key)
		l.active.Add(-1)
		exists = false
	}
	if !exists {
		if !l.reserve() {
			return false
		}
		rate = window{expires: now.Add(duration)}
	}
	rate.count++
	shard.entries[key] = rate
	l.noteInsert(key, rate)
	return true
}

// expireSome inspects at most expiryScanPerShard entries in each shard. No
// lock spans shards or an unbounded map traversal, so work remains bounded even
// when an attacker fills the limiter with expired identities.
func (l *Keyed) expireSome(now time.Time) {
	for i := range l.shards {
		shard := &l.shards[i]
		shard.mu.Lock()
		seen := 0
		for key, rate := range shard.entries {
			seen++
			if !now.Before(rate.expires) {
				delete(shard.entries, key)
				l.noteDelete(key)
				l.active.Add(-1)
			}
			if seen >= expiryScanPerShard {
				break
			}
		}
		shard.mu.Unlock()
	}
}

func (l *Keyed) reserve() bool {
	for {
		active := l.active.Load()
		if active >= l.capacity {
			return false
		}
		if l.active.CompareAndSwap(active, active+1) {
			return true
		}
	}
}

func (l *Keyed) noteInsert(key string, rate window) {
	l.entriesMu.Lock()
	l.entries[key] = rate
	l.entriesMu.Unlock()
}

func (l *Keyed) noteDelete(key string) {
	l.entriesMu.Lock()
	delete(l.entries, key)
	l.entriesMu.Unlock()
}

func keyedHash(key string) uint64 {
	const offset64 = uint64(14695981039346656037)
	const prime64 = uint64(1099511628211)
	hash := offset64
	for i := 0; i < len(key); i++ {
		hash ^= uint64(key[i])
		hash *= prime64
	}
	return hash
}
