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
	"crypto/rand"
	"encoding/hex"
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
	// Retention is how long latched messages and state outlive the last node
	// of their hub. Default 24 h; negative keeps them until you delete them.
	Retention time.Duration
}

// Backplane is a Redis implementation of hub.Backplane.
type Backplane struct {
	client    goredis.UniversalClient
	prefix    string
	retention time.Duration // 0 keeps stored values
}

const (
	defaultRetention = 24 * time.Hour
	// Redis drops a subscriber whose pending output passes a limit (32 MB, or
	// 8 MB for 60 s, by default), so payloads above inlineLimit are stored
	// under a key and only its name is published.
	inlineLimit = 256 << 10
	blobTTL     = 2 * time.Minute
)

// message is what travels on a channel.
type message struct {
	hub.Envelope
	Ref string `json:"ref,omitempty"` // the key suffix of a stored payload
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
	retention := opts.Retention
	if retention == 0 {
		retention = defaultRetention
	}
	return &Backplane{client: client, prefix: prefix, retention: max(retention, 0)}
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
	if len(payload) > inlineLimit {
		var id [16]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		ref := "blob:" + hex.EncodeToString(id[:])
		if err := b.client.Set(ctx, b.key(channel, ref), payload, blobTTL).Err(); err != nil {
			return err
		}
		head := message{Envelope: env, Ref: ref}
		head.Data, head.Members = nil, nil
		if payload, err = json.Marshal(head); err != nil {
			return err
		}
	}
	return b.client.Publish(ctx, b.key(channel, "events"), payload).Err()
}

type subscription struct {
	client goredis.UniversalClient
	key    string
	fetch  func(ctx context.Context, ref string) ([]byte, error)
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
	s.fetch = func(ctx context.Context, ref string) ([]byte, error) {
		ctx, stop := context.WithTimeout(ctx, idlePing)
		defer stop()
		return b.client.Get(ctx, b.key(channel, ref)).Bytes()
	}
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
			s.deliver(ctx, sink, []byte(m.Payload))
		}
	}
}

// deliver hands one channel message to the sink, fetching a stored payload if
// this node wants it. A payload that cannot be read is skipped: the gap in the
// sequence makes the hub reload.
func (s *subscription) deliver(ctx context.Context, sink hub.Sink, payload []byte) {
	var m message
	if json.Unmarshal(payload, &m) != nil {
		return
	}
	if m.Ref != "" {
		if w, ok := sink.(interface{ Wants(hub.Envelope) bool }); !ok || w.Wants(m.Envelope) {
			stored, err := s.fetch(ctx, m.Ref)
			if err != nil {
				return
			}
			env, err := decodeEnvelope(stored)
			if err != nil {
				return
			}
			m.Envelope = env
		}
	}
	sink.Deliver(m.Envelope)
}

// Versions compare as strings, because Lua numbers cannot hold a nanosecond
// stamp exactly.
var putScript = goredis.NewScript(`
local old = redis.call("HGET", KEYS[2], ARGV[1])
local newer = not old or old < ARGV[2] or redis.call("HEXISTS", KEYS[1], ARGV[1]) == 0
if newer then
  redis.call("HSET", KEYS[2], ARGV[1], ARGV[2])
  redis.call("HSET", KEYS[1], ARGV[1], ARGV[3])
end
for _, key in ipairs(KEYS) do
  if tonumber(ARGV[4]) > 0 then redis.call("PEXPIRE", key, ARGV[4]) else redis.call("PERSIST", key) end
end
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
	return putScript.Run(ctx, b.client, []string{b.key(channel, "values"), b.key(channel, "versions")}, field, version, payload, b.retention.Milliseconds()).Err()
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
	if b.retention > 0 {
		// A live node keeps its hub's values.
		keep := max(b.retention, 2*ttl)
		pipe.PExpire(ctx, b.key(channel, "values"), keep)
		pipe.PExpire(ctx, b.key(channel, "versions"), keep)
	}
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
