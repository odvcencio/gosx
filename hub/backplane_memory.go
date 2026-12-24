package hub

import (
	"bytes"
	"context"
	"slices"
	"sync"
	"time"
)

const memoryQueue = 1024

// MemoryBackplane connects hubs in one process, for tests and for programs
// that run several hub instances of one name. A hub without any backplane
// already serves a single process and costs less.
type MemoryBackplane struct {
	mu       sync.Mutex
	down     bool
	subs     map[string][]*memorySubscription
	entries  map[string]map[entryID]Entry
	presence map[string]map[string]memoryPresence
}

type entryID struct {
	kind EntryKind
	key  string
}

type memoryPresence struct {
	members []ClientInfo
	expires time.Time
}

// NewMemoryBackplane returns an empty in-process backplane.
func NewMemoryBackplane() *MemoryBackplane {
	return &MemoryBackplane{
		subs:     make(map[string][]*memorySubscription),
		entries:  make(map[string]map[entryID]Entry),
		presence: make(map[string]map[string]memoryPresence),
	}
}

var _ Backplane = (*MemoryBackplane)(nil)

type memoryItem struct {
	env    Envelope
	status bool
	up     bool
}

type memorySubscription struct {
	owner   *MemoryBackplane
	channel string
	sink    Sink
	queue   chan memoryItem
	stop    chan struct{}
	done    chan struct{}
	once    sync.Once
}

func (s *memorySubscription) run() {
	defer close(s.done)
	for {
		select {
		case <-s.stop:
			return
		case item := <-s.queue:
			if !item.status {
				s.sink.Deliver(item.env)
			} else if item.up {
				s.sink.Status(true, nil)
			} else {
				s.sink.Status(false, ErrBackplaneUnavailable)
			}
		}
	}
}

func (s *memorySubscription) Close() error {
	s.once.Do(func() {
		b := s.owner
		b.mu.Lock()
		b.subs[s.channel] = slices.DeleteFunc(b.subs[s.channel], func(o *memorySubscription) bool { return o == s })
		b.mu.Unlock()
		close(s.stop)
		<-s.done
	})
	return nil
}

// SetAvailable simulates an outage: while unavailable every operation fails
// and published envelopes are lost. For tests.
func (b *MemoryBackplane) SetAvailable(up bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.down == !up {
		return
	}
	b.down = !up
	for _, subs := range b.subs {
		for _, s := range subs {
			select {
			case s.queue <- memoryItem{status: true, up: up}:
			default:
			}
		}
	}
}

func (b *MemoryBackplane) available(ctx context.Context) error {
	if b.down {
		return ErrBackplaneUnavailable
	}
	return ctx.Err()
}

// Publish queues env for every subscriber without waiting. A subscriber whose
// queue is full loses it and repairs itself from the sequence gap.
func (b *MemoryBackplane) Publish(ctx context.Context, channel string, env Envelope) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return err
	}
	for _, s := range b.subs[channel] {
		select {
		case s.queue <- memoryItem{env: env}:
		default:
		}
	}
	return nil
}

// Subscribe delivers the channel's messages to sink until the subscription closes.
func (b *MemoryBackplane) Subscribe(ctx context.Context, channel string, sink Sink) (Subscription, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return nil, err
	}
	s := &memorySubscription{owner: b, channel: channel, sink: sink,
		queue: make(chan memoryItem, memoryQueue), stop: make(chan struct{}), done: make(chan struct{})}
	b.subs[channel] = append(b.subs[channel], s)
	go s.run()
	return s, nil
}

// Put stores entry unless the stored version of the same key is as new or newer.
func (b *MemoryBackplane) Put(ctx context.Context, channel string, entry Entry) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return err
	}
	if b.entries[channel] == nil {
		b.entries[channel] = make(map[entryID]Entry)
	}
	id := entryID{entry.Kind, entry.Key}
	if old, ok := b.entries[channel][id]; ok && !entry.Version.Newer(old.Version) {
		return nil
	}
	entry.Value = bytes.Clone(entry.Value)
	b.entries[channel][id] = entry
	return nil
}

// Entries returns the values stored for channel, in no fixed order.
func (b *MemoryBackplane) Entries(ctx context.Context, channel string) ([]Entry, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(b.entries[channel]))
	for _, e := range b.entries[channel] {
		out = append(out, e)
	}
	return out, nil
}

// PutPresence replaces the members that node has on channel until ttl passes.
func (b *MemoryBackplane) PutPresence(ctx context.Context, channel, node string, members []ClientInfo, ttl time.Duration) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return err
	}
	if b.presence[channel] == nil {
		b.presence[channel] = make(map[string]memoryPresence)
	}
	b.presence[channel][node] = memoryPresence{members: slices.Clone(members), expires: time.Now().Add(ttl)}
	return nil
}

// DeletePresence removes the members that node has on channel.
func (b *MemoryBackplane) DeletePresence(ctx context.Context, channel, node string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return err
	}
	delete(b.presence[channel], node)
	return nil
}

// Presence returns the members of channel, node by node.
func (b *MemoryBackplane) Presence(ctx context.Context, channel string) ([]NodePresence, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.available(ctx); err != nil {
		return nil, err
	}
	var out []NodePresence
	for node, p := range b.presence[channel] {
		ttl := time.Until(p.expires)
		if ttl <= 0 {
			delete(b.presence[channel], node)
			continue
		}
		out = append(out, NodePresence{Node: node, Members: slices.Clone(p.members), TTL: ttl})
	}
	return out, nil
}
