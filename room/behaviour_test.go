package room

// Regression tests from the review of the documented contract: store failures,
// and servers that do not share a store.

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/wire"
	"m31labs.dev/gosx/sim"
)

// failing is a shared directory whose calls can be made to fail.
type failing struct {
	*InMemoryOwnershipStore
	acquire, owner, listing atomic.Bool
}

var errStore = errors.New("store unreachable")

func (f *failing) Acquire(code, owner string, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	if f.acquire.Load() {
		return OwnershipLease{}, false
	}
	return f.InMemoryOwnershipStore.Acquire(code, owner, now, ttl)
}

func (f *failing) Owner(code string, now time.Time) (OwnershipLease, bool, error) {
	if f.owner.Load() {
		return OwnershipLease{}, false, errStore
	}
	return f.InMemoryOwnershipStore.Owner(code, now)
}

func (f *failing) Listing(code string) (Listing, bool, error) {
	if f.listing.Load() {
		return Listing{}, false, errStore
	}
	return f.InMemoryOwnershipStore.Listing(code)
}

type logs struct {
	mu    sync.Mutex
	lines []string
}

func (l *logs) Logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, format)
}

func (l *logs) has(part string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, line := range l.lines {
		if strings.Contains(line, part) {
			return true
		}
	}
	return false
}

func TestStoreFailureAsksTheClientToRetry(t *testing.T) {
	store := &failing{InMemoryOwnershipStore: NewInMemoryOwnershipStore()}
	log := &logs{}
	a := routedNode(t, store, nil)
	b := routedNode(t, store, func(c *Config) { c.Logf = log.Logf })
	first, _, _ := enter(t, a, JoinRequest{Private: true}, nil)

	store.listing.Store(true)
	for name, req := range map[string]JoinRequest{"by code": {Code: first.Code}, "by token": {Resume: first.Token}} {
		if got, code, _ := enter(t, b, req, nil); code != 1013 {
			t.Errorf("%s while the store fails: close %d, room %q; want 1013", name, code, got.Code)
		}
	}
	if !log.has("room:") {
		t.Error("nothing was logged for the failed lookup")
	}
	store.listing.Store(false)
	store.owner.Store(true)
	for name, req := range map[string]JoinRequest{"by code": {Code: first.Code}, "by token": {Resume: first.Token}} {
		if got, code, _ := enter(t, b, req, nil); code != 1013 {
			t.Errorf("%s while the lease cannot be read: close %d, room %q; want 1013", name, code, got.Code)
		}
	}
	store.owner.Store(false)

	log.mu.Lock()
	log.lines = nil
	log.mu.Unlock()
	store.acquire.Store(true)
	if _, code, _ := enter(t, b, JoinRequest{Private: true}, nil); code != 1013 {
		t.Errorf("creating while the store fails: close %d, want 1013", code)
	}
	if !log.has("room:") {
		t.Error("nothing was logged for the refused room")
	}
	if !wire.Retryable(1013) {
		t.Error("1013 is not retryable")
	}
}

// custom is a store of the application's own, as written against v0.69.2.
type custom struct {
	inner *InMemoryOwnershipStore
	renew atomic.Int64
}

func (c *custom) Acquire(code, owner string, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	l, ok := c.inner.Acquire(code, owner, now, ttl)
	l.ExpiresAt = time.Time{} // nothing required it
	return l, ok
}

func (c *custom) Renew(l OwnershipLease, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	c.renew.Add(1)
	return l, true
}

func (c *custom) Release(l OwnershipLease) bool { return c.inner.Release(l) }

func TestServerWithoutASharedStoreBehavesAsBefore(t *testing.T) {
	store := &custom{inner: NewInMemoryOwnershipStore()}
	for name, ownership := range map[string]OwnershipStore{"own store": store, "default": nil} {
		s, err := NewServer(Config{
			Modes: []mode.Mode{{Name: "m", Seats: 2, TickRate: 20, InputSize: 1, LobbyWait: time.Hour,
				NewSim: func(uint64) sim.Simulation { return newSumSim(2) }}},
			OwnershipStore: ownership, Manual: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close(context.Background())
		conn, err := s.ConnectLocal(JoinRequest{})
		if err != nil {
			t.Fatal(err)
		}
		r := conn.room
		if ownership == nil {
			if s.directory != nil {
				t.Error("the default store is used to route between servers")
			}
			if token := tokenOf(r); strings.Contains(token, ".") {
				t.Errorf("resume token %q is not the single-server form", token)
			}
			continue
		}
		before := store.renew.Load()
		for i := range 5 {
			r.AdvanceTo(time.Duration(i+1) * 50 * time.Millisecond)
		}
		if r.Info().Code == "" || isDone(r) {
			t.Fatalf("%s: the room closed while advancing", name)
		}
		if got := store.renew.Load() - before; got != 5 {
			t.Errorf("%s: %d renewals for 5 advances", name, got)
		}
	}
}

func isDone(r *Room) bool {
	select {
	case <-r.Done():
		return true
	default:
		return false
	}
}

func tokenOf(r *Room) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.seats {
		if s.token != "" {
			return s.token
		}
	}
	return ""
}

// renewStore answers lease renewals its own way. It is not the in-memory store,
// so the server renews in the background.
type renewStore struct {
	*InMemoryOwnershipStore
	renew func(OwnershipLease) (OwnershipLease, bool)
}

func (s renewStore) Renew(l OwnershipLease, _ time.Time, _ time.Duration) (OwnershipLease, bool) {
	return s.renew(l)
}

// openRoomWithLease opens a room on a node whose renewals go to renew.
func openRoomWithLease(t *testing.T, ttl time.Duration, renew func(OwnershipLease) (OwnershipLease, bool)) *Room {
	t.Helper()
	n := routedNode(t, renewStore{NewInMemoryOwnershipStore(), renew}, func(c *Config) { c.OwnershipLeaseTTL = ttl })
	welcome, code, _ := enter(t, n, JoinRequest{Private: true}, nil)
	if code != 0 {
		t.Fatalf("join closed with %d", code)
	}
	r, ok := n.srv.Room(welcome.Code)
	if !ok {
		t.Fatal("no room")
	}
	return r
}

// The lease is long, so only the refused renewal can end the room this early.
func TestRefusedRenewalEndsTheRoomBeforeTheLeaseExpires(t *testing.T) {
	r := openRoomWithLease(t, 9*time.Second, func(OwnershipLease) (OwnershipLease, bool) {
		return OwnershipLease{}, false
	})
	select {
	case <-r.Done():
	case <-time.After(6 * time.Second):
		t.Error("the room outlived a refused renewal")
	}
}

// Renew never returns, so only the lease's own expiry can end the room.
func TestExpiredLeaseEndsTheRoomWhileRenewalHangs(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	r := openRoomWithLease(t, time.Second, func(OwnershipLease) (OwnershipLease, bool) {
		<-release
		return OwnershipLease{}, false
	})
	select {
	case <-r.Done():
	case <-time.After(4 * time.Second):
		t.Error("the room outlived its lease")
	}
}
