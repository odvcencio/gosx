// Package redis keeps room ownership leases and listings in Redis, so several
// servers agree on which of them runs each room.
//
//	cfg.OwnershipStore = redis.NewOwnershipStore(client, redis.Options{Prefix: "app:prod"})
//	cfg.NodeURL = "http://10.0.0.7:8080/play" // how other nodes reach this one
package redis

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/room"
)

const (
	defaultPrefix  = "gosx"
	defaultTimeout = time.Second
	epochRetention = 30 * 24 * time.Hour
)

// Options configures the store.
type Options struct {
	// Prefix namespaces every key. Default "gosx".
	Prefix string
	// Timeout bounds each call. Default 1 s. A *redis.Client gets it as its
	// read and write timeout; for a cluster or ring client, also set
	// ContextTimeoutEnabled or short ReadTimeout and WriteTimeout values.
	Timeout time.Duration
}

// OwnershipStore is a Redis room.RoomDirectory. Lease expiry follows the Redis
// clock.
type OwnershipStore struct {
	client  goredis.UniversalClient
	prefix  string
	timeout time.Duration
}

var _ room.RoomDirectory = (*OwnershipStore)(nil)

// NewOwnershipStore returns a store on client. The caller owns the client.
func NewOwnershipStore(client goredis.UniversalClient, opts Options) *OwnershipStore {
	prefix := strings.Trim(strings.NewReplacer("{", "", "}", "").Replace(strings.TrimSpace(opts.Prefix)), ":")
	if prefix == "" {
		prefix = defaultPrefix
	}
	if opts.Timeout <= 0 {
		opts.Timeout = defaultTimeout
	}
	// go-redis ignores context deadlines on the socket unless asked, and its
	// default read timeout is 3 s. The clone shares the caller's pool.
	if c, ok := client.(*goredis.Client); ok {
		client = c.WithTimeout(opts.Timeout)
	}
	return &OwnershipStore{client: client, prefix: prefix, timeout: opts.Timeout}
}

// The keys of one room share a Redis Cluster hash slot.
func (s *OwnershipStore) key(code, name string) string {
	return s.prefix + ":room:{" + code + "}:" + name
}

func (s *OwnershipStore) index() string { return s.prefix + ":room:listings" }

func (s *OwnershipStore) context() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), s.timeout)
}

var acquireScript = goredis.NewScript(`
if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
local epoch = redis.call("INCR", KEYS[2])
redis.call("PEXPIRE", KEYS[2], ARGV[3])
redis.call("SET", KEYS[1], epoch .. ":" .. ARGV[1], "PX", ARGV[2])
return epoch
`)

// A missing owner key while the holder's lease has not expired means Redis lost
// data: everything, or what it wrote since a snapshot. The lease is restored
// unless the epoch key shows that someone acquired or released the room later.
// ARGV[4] is the holder's epoch while its lease lasts and empty otherwise.
var renewScript = goredis.NewScript(`
local held = redis.call("GET", KEYS[1])
if not held and ARGV[4] ~= "" and tonumber(redis.call("GET", KEYS[2]) or "0") <= tonumber(ARGV[4]) then
  redis.call("SET", KEYS[2], ARGV[4])
  redis.call("SET", KEYS[1], ARGV[1])
elseif held ~= ARGV[1] then
  return 0
end
redis.call("PEXPIRE", KEYS[1], ARGV[2])
redis.call("PEXPIRE", KEYS[2], ARGV[3])
return 1
`)

var releaseScript = goredis.NewScript(`
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("DEL", KEYS[1])
redis.call("INCR", KEYS[2])
redis.call("PEXPIRE", KEYS[2], ARGV[2])
return 1
`)

func leaseValue(l room.OwnershipLease) string {
	return strconv.FormatUint(l.Epoch, 10) + ":" + l.OwnerID
}

func valid(l room.OwnershipLease) bool { return l.RoomCode != "" && l.OwnerID != "" && l.Epoch != 0 }

// Acquire grants a new fenced epoch when no live lease exists. It refuses when
// Redis cannot be reached.
func (s *OwnershipStore) Acquire(roomCode, ownerID string, now time.Time, ttl time.Duration) (room.OwnershipLease, bool) {
	if s == nil || s.client == nil || roomCode == "" || ownerID == "" || ttl < time.Millisecond {
		return room.OwnershipLease{}, false
	}
	ctx, cancel := s.context()
	defer cancel()
	epoch, err := acquireScript.Run(ctx, s.client, []string{s.key(roomCode, "owner"), s.key(roomCode, "epoch")},
		ownerID, ttl.Milliseconds(), max(ttl, epochRetention).Milliseconds()).Int64()
	if err != nil || epoch <= 0 {
		return room.OwnershipLease{}, false
	}
	return room.OwnershipLease{RoomCode: roomCode, OwnerID: ownerID, Epoch: uint64(epoch), ExpiresAt: now.Add(ttl)}, true
}

// Renew extends the lease if it is still current. An unexpired lease that
// Redis no longer knows at all, as after a restart without persistence, is
// restored unless another node has taken the room code. When Redis cannot be
// reached it returns the lease unchanged, so the holder keeps the room only
// until the expiry it already has.
func (s *OwnershipStore) Renew(lease room.OwnershipLease, now time.Time, ttl time.Duration) (room.OwnershipLease, bool) {
	if s == nil || s.client == nil || !valid(lease) || ttl < time.Millisecond {
		return room.OwnershipLease{}, false
	}
	ctx, cancel := s.context()
	defer cancel()
	restore := ""
	if now.Before(lease.ExpiresAt) {
		restore = strconv.FormatUint(lease.Epoch, 10)
	}
	ok, err := renewScript.Run(ctx, s.client, []string{s.key(lease.RoomCode, "owner"), s.key(lease.RoomCode, "epoch")},
		leaseValue(lease), ttl.Milliseconds(), max(ttl, epochRetention).Milliseconds(), restore).Int64()
	switch {
	case err != nil:
		return lease, now.Before(lease.ExpiresAt)
	case ok != 1:
		return room.OwnershipLease{}, false
	}
	lease.ExpiresAt = now.Add(ttl)
	return lease, true
}

// Release drops only the exact current lease.
func (s *OwnershipStore) Release(lease room.OwnershipLease) bool {
	if s == nil || s.client == nil || !valid(lease) {
		return false
	}
	ctx, cancel := s.context()
	defer cancel()
	ok, err := releaseScript.Run(ctx, s.client, []string{s.key(lease.RoomCode, "owner"), s.key(lease.RoomCode, "epoch")},
		leaseValue(lease), epochRetention.Milliseconds()).Int64()
	return err == nil && ok == 1
}

// Owner returns the live lease on roomCode.
func (s *OwnershipStore) Owner(roomCode string, now time.Time) (room.OwnershipLease, bool, error) {
	if s == nil || s.client == nil || roomCode == "" {
		return room.OwnershipLease{}, false, nil
	}
	ctx, cancel := s.context()
	defer cancel()
	pipe := s.client.Pipeline()
	get := pipe.Get(ctx, s.key(roomCode, "owner"))
	ttl := pipe.PTTL(ctx, s.key(roomCode, "owner"))
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, goredis.Nil) {
		return room.OwnershipLease{}, false, err
	}
	text, owner, ok := strings.Cut(get.Val(), ":")
	epoch, err := strconv.ParseUint(text, 10, 64)
	if !ok || err != nil || ttl.Val() <= 0 {
		return room.OwnershipLease{}, false, nil
	}
	return room.OwnershipLease{RoomCode: roomCode, OwnerID: owner, Epoch: epoch, ExpiresAt: now.Add(ttl.Val())}, true, nil
}

// Advertise publishes listing until ttl passes.
func (s *OwnershipStore) Advertise(listing room.Listing, ttl time.Duration) error {
	payload, err := json.Marshal(listing)
	if err != nil {
		return err
	}
	ctx, cancel := s.context()
	defer cancel()
	pipe := s.client.Pipeline()
	pipe.Set(ctx, s.key(listing.Info.Code, "listing"), payload, max(ttl, time.Millisecond))
	pipe.SAdd(ctx, s.index(), listing.Info.Code)
	_, err = pipe.Exec(ctx)
	return err
}

// Withdraw removes ownerID's listing of roomCode.
func (s *OwnershipStore) Withdraw(roomCode, ownerID string) error {
	l, ok, err := s.Listing(roomCode)
	if err != nil || !ok || l.OwnerID != ownerID {
		return err
	}
	ctx, cancel := s.context()
	defer cancel()
	pipe := s.client.Pipeline()
	pipe.Del(ctx, s.key(roomCode, "listing"))
	pipe.SRem(ctx, s.index(), roomCode)
	_, err = pipe.Exec(ctx)
	return err
}

// Listing returns the live listing of roomCode.
func (s *OwnershipStore) Listing(roomCode string) (room.Listing, bool, error) {
	ctx, cancel := s.context()
	defer cancel()
	payload, err := s.client.Get(ctx, s.key(roomCode, "listing")).Bytes()
	if errors.Is(err, goredis.Nil) {
		return room.Listing{}, false, nil
	}
	if err != nil {
		return room.Listing{}, false, err
	}
	var l room.Listing
	if err := json.Unmarshal(payload, &l); err != nil {
		return room.Listing{}, false, err
	}
	return l, true, nil
}

// Listings returns every live listing and forgets expired ones.
func (s *OwnershipStore) Listings() ([]room.Listing, error) {
	ctx, cancel := s.context()
	defer cancel()
	codes, err := s.client.SMembers(ctx, s.index()).Result()
	if err != nil || len(codes) == 0 {
		return nil, err
	}
	pipe := s.client.Pipeline()
	gets := make([]*goredis.StringCmd, len(codes))
	for i, code := range codes {
		gets[i] = pipe.Get(ctx, s.key(code, "listing"))
	}
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, goredis.Nil) {
		return nil, err
	}
	out := make([]room.Listing, 0, len(codes))
	var gone []any
	for i, get := range gets {
		var l room.Listing
		payload, err := get.Bytes()
		if errors.Is(err, goredis.Nil) {
			gone = append(gone, codes[i])
		} else if err == nil && json.Unmarshal(payload, &l) == nil {
			out = append(out, l)
		}
	}
	if len(gone) > 0 {
		_ = s.client.SRem(ctx, s.index(), gone...).Err()
	}
	return out, nil
}
