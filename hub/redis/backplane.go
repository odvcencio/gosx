// Package redis connects GoSX hubs on several servers through Redis.
//
//	h := hub.New("lobby")
//	h.Latch("status")
//	err := h.UseBackplane(redis.New(client, redis.Options{Prefix: "app:prod"}), hub.BackplaneOptions{})
//
// Envelopes travel by Redis pub/sub, latched messages and shared state are kept
// in two hashes, and each node's presence is one key with an expiry. All keys of
// one hub share a Redis Cluster hash slot.
package redis

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/hub"
)

const defaultPrefix = "gosx"

// Options configures the backplane.
type Options struct {
	// Prefix namespaces every key and channel. Set it per deployment when
	// several share a Redis. Default "gosx".
	Prefix string
}

// Backplane is a Redis implementation of hub.Backplane.
type Backplane struct {
	client goredis.UniversalClient
	prefix string
}

var _ hub.Backplane = (*Backplane)(nil)

// New returns a backplane on client. The caller owns and closes the client.
//
// The hub bounds each call with a context deadline, which go-redis ignores by
// default. New turns that on for a *redis.Client, through a copy that shares
// its connections. Set ContextTimeoutEnabled yourself on other client types.
func New(client goredis.UniversalClient, opts Options) *Backplane {
	prefix := strings.Trim(strings.NewReplacer("{", "", "}", "").Replace(strings.TrimSpace(opts.Prefix)), ":")
	if prefix == "" {
		prefix = defaultPrefix
	}
	if c, ok := client.(*goredis.Client); ok && c != nil {
		bounded := c.WithTimeout(c.Options().ReadTimeout)
		bounded.Options().ContextTimeoutEnabled = true
		client = bounded
	}
	return &Backplane{client: client, prefix: prefix}
}

func (b *Backplane) key(channel, name string) string {
	// Braces would end the hash tag early. Escaping keeps names distinct.
	channel = strings.NewReplacer("%", "%25", "{", "%7B", "}", "%7D").Replace(channel)
	return b.prefix + ":hub:{" + channel + "}:" + name
}

var errNilClient = errors.New("redis client is nil")

func (b *Backplane) ready() error {
	if b == nil || b.client == nil {
		return errNilClient
	}
	return nil
}

func encodeEnvelope(env hub.Envelope) ([]byte, error) { return json.Marshal(env) }

func decodeEnvelope(payload []byte) (hub.Envelope, error) {
	var env hub.Envelope
	err := json.Unmarshal(payload, &env)
	return env, err
}

// Publish sends env to every subscriber of channel.
func (b *Backplane) Publish(ctx context.Context, channel string, env hub.Envelope) error {
	if err := b.ready(); err != nil {
		return err
	}
	payload, err := encodeEnvelope(env)
	if err != nil {
		return err
	}
	return b.client.Publish(ctx, b.key(channel, "events"), payload).Err()
}

type subscription struct {
	client goredis.UniversalClient
	key    string
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once

	mu     sync.Mutex
	pubsub *goredis.PubSub // replaced when its connection stops answering
}

func (s *subscription) current() *goredis.PubSub {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pubsub
}

func (s *subscription) Close() error {
	var err error
	s.once.Do(func() {
		s.mu.Lock()
		s.cancel()
		pubsub := s.pubsub
		s.mu.Unlock()
		err = pubsub.Close()
		<-s.done
	})
	return err
}

// Subscribe waits for Redis to confirm the subscription, then delivers until
// Close. A dropped or silent connection is reported to the sink and replaced.
func (b *Backplane) Subscribe(ctx context.Context, channel string, sink hub.Sink) (hub.Subscription, error) {
	if err := b.ready(); err != nil {
		return nil, err
	}
	key := b.key(channel, "events")
	pubsub := b.client.Subscribe(ctx, key)
	if _, err := pubsub.Receive(ctx); err != nil {
		_ = pubsub.Close()
		return nil, fmt.Errorf("redis subscribe: %w", err)
	}
	run, cancel := context.WithCancel(context.Background())
	s := &subscription{client: b.client, key: key, pubsub: pubsub, cancel: cancel, done: make(chan struct{})}
	go s.receive(run, sink)
	return s, nil
}

const (
	idlePing   = 3 * time.Second
	minBackoff = 50 * time.Millisecond
	maxBackoff = time.Second
)

// replace subscribes on a new connection and waits for Redis to confirm. A
// read timeout leaves go-redis holding the old connection, and a ping only
// writes to it, so a silent one would never be noticed.
func (s *subscription) replace(ctx context.Context) bool {
	next := s.client.Subscribe(ctx, s.key)
	s.mu.Lock()
	if ctx.Err() != nil {
		s.mu.Unlock()
		_ = next.Close()
		return false
	}
	old := s.pubsub
	s.pubsub = next // so Close interrupts the wait below
	s.mu.Unlock()
	_ = old.Close()
	message, err := next.ReceiveTimeout(ctx, idlePing)
	_, confirmed := message.(*goredis.Subscription)
	return err == nil && confirmed
}

func (s *subscription) receive(ctx context.Context, sink hub.Sink) {
	defer close(s.done)
	pinged, backoff := false, minBackoff
	var replaced time.Time
	pause := func() bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(backoff):
			backoff = min(backoff*2, maxBackoff)
			return true
		}
	}
	for ctx.Err() == nil {
		message, err := s.current().ReceiveTimeout(ctx, idlePing)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			// A quiet channel times out; a ping tells it from a dead link.
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() && !pinged {
				pinged = true
				if s.current().Ping(ctx) == nil {
					continue
				}
			}
			sink.Status(false, err)
			// A link that keeps dropping is replaced less and less often.
			if time.Since(replaced) > 10*maxBackoff {
				backoff = minBackoff
			} else if !pause() {
				return
			}
			for !s.replace(ctx) {
				if !pause() {
					return
				}
			}
			pinged, replaced = false, time.Now()
			sink.Status(true, nil)
			continue
		}
		pinged = false
		if m, ok := message.(*goredis.Message); ok {
			if env, err := decodeEnvelope([]byte(m.Payload)); err == nil {
				sink.Deliver(env)
			}
		}
	}
}

// Versions compare as strings, because Lua numbers cannot hold a nanosecond
// stamp exactly.
var putScript = goredis.NewScript(`
local old = redis.call("HGET", KEYS[2], ARGV[1])
if old and old >= ARGV[2] then return 0 end
redis.call("HSET", KEYS[2], ARGV[1], ARGV[2])
redis.call("HSET", KEYS[1], ARGV[1], ARGV[3])
return 1
`)

// Put stores entry unless a newer version is stored.
func (b *Backplane) Put(ctx context.Context, channel string, entry hub.Entry) error {
	if err := b.ready(); err != nil {
		return err
	}
	payload, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	field := fmt.Sprintf("%d:%s", entry.Kind, entry.Key)
	version := fmt.Sprintf("%020d:%s", entry.Version.Stamp, entry.Version.Node)
	return putScript.Run(ctx, b.client, []string{b.key(channel, "values"), b.key(channel, "versions")}, field, version, payload).Err()
}

// Entries returns every stored latched message and state value.
func (b *Backplane) Entries(ctx context.Context, channel string) ([]hub.Entry, error) {
	if err := b.ready(); err != nil {
		return nil, err
	}
	values, err := b.client.HGetAll(ctx, b.key(channel, "values")).Result()
	if err != nil {
		return nil, err
	}
	out := make([]hub.Entry, 0, len(values))
	for _, value := range values {
		var entry hub.Entry
		if json.Unmarshal([]byte(value), &entry) == nil {
			out = append(out, entry)
		}
	}
	return out, nil
}

// PutPresence replaces node's clients and renews its lease.
func (b *Backplane) PutPresence(ctx context.Context, channel, node string, members []hub.ClientInfo, ttl time.Duration) error {
	if err := b.ready(); err != nil {
		return err
	}
	payload, err := json.Marshal(members)
	if err != nil {
		return err
	}
	pipe := b.client.TxPipeline()
	pipe.Set(ctx, b.key(channel, "node:"+node), payload, max(ttl, time.Millisecond))
	pipe.SAdd(ctx, b.key(channel, "nodes"), node)
	_, err = pipe.Exec(ctx)
	return err
}

// DeletePresence drops node's lease at once.
func (b *Backplane) DeletePresence(ctx context.Context, channel, node string) error {
	if err := b.ready(); err != nil {
		return err
	}
	pipe := b.client.TxPipeline()
	pipe.Del(ctx, b.key(channel, "node:"+node))
	pipe.SRem(ctx, b.key(channel, "nodes"), node)
	_, err := pipe.Exec(ctx)
	return err
}

// Presence returns the nodes whose lease is live and forgets the others.
func (b *Backplane) Presence(ctx context.Context, channel string) ([]hub.NodePresence, error) {
	if err := b.ready(); err != nil {
		return nil, err
	}
	nodes, err := b.client.SMembers(ctx, b.key(channel, "nodes")).Result()
	if err != nil {
		return nil, err
	}
	out := make([]hub.NodePresence, 0, len(nodes))
	for _, node := range nodes {
		key := b.key(channel, "node:"+node)
		pipe := b.client.Pipeline()
		get := pipe.Get(ctx, key)
		ttl := pipe.PTTL(ctx, key)
		if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, goredis.Nil) {
			return nil, err
		}
		payload, err := get.Bytes()
		if errors.Is(err, goredis.Nil) {
			if err := b.client.SRem(ctx, b.key(channel, "nodes"), node).Err(); err != nil {
				return nil, err
			}
			continue
		}
		if err != nil {
			return nil, err
		}
		var members []hub.ClientInfo
		if json.Unmarshal(payload, &members) == nil && ttl.Val() > 0 {
			out = append(out, hub.NodePresence{Node: node, Members: members, TTL: ttl.Val()})
		}
	}
	return out, nil
}
