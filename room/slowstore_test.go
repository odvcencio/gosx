package room

// A slow shared OwnershipStore must not stall joins, listings or other creates.

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/sim"
)

const slowCall = time.Second

// slowStore delays chosen calls. It is not *InMemoryOwnershipStore, so the
// server treats it as a store across the network.
type slowStore struct {
	*InMemoryOwnershipStore
	mu      sync.Mutex
	slow    map[string]int // calls of an operation still to delay; -1 is all
	entered chan string
}

func newSlowStore() *slowStore {
	return &slowStore{InMemoryOwnershipStore: NewInMemoryOwnershipStore(), slow: map[string]int{}, entered: make(chan string, 64)}
}

func (s *slowStore) delay(op string, calls int) {
	s.mu.Lock()
	s.slow[op] = calls
	s.mu.Unlock()
}

func (s *slowStore) wait(op string) {
	s.mu.Lock()
	n := s.slow[op]
	if n > 0 {
		s.slow[op] = n - 1
	}
	s.mu.Unlock()
	if n == 0 {
		return
	}
	select {
	case s.entered <- op:
	default:
	}
	time.Sleep(slowCall)
}

func (s *slowStore) Acquire(c, o string, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	s.wait("Acquire")
	return s.InMemoryOwnershipStore.Acquire(c, o, now, ttl)
}
func (s *slowStore) Renew(l OwnershipLease, now time.Time, ttl time.Duration) (OwnershipLease, bool) {
	s.wait("Renew")
	return s.InMemoryOwnershipStore.Renew(l, now, ttl)
}
func (s *slowStore) Release(l OwnershipLease) bool {
	s.wait("Release")
	return s.InMemoryOwnershipStore.Release(l)
}
func (s *slowStore) Owner(c string, now time.Time) (OwnershipLease, bool, error) {
	s.wait("Owner")
	return s.InMemoryOwnershipStore.Owner(c, now)
}
func (s *slowStore) Advertise(l Listing, ttl time.Duration) error {
	s.wait("Advertise")
	return s.InMemoryOwnershipStore.Advertise(l, ttl)
}
func (s *slowStore) Withdraw(c, o string) error {
	s.wait("Withdraw")
	return s.InMemoryOwnershipStore.Withdraw(c, o)
}
func (s *slowStore) Listings() ([]Listing, error) {
	s.wait("Listings")
	return s.InMemoryOwnershipStore.Listings()
}

func slowServer(t *testing.T, store OwnershipStore) *Server {
	t.Helper()
	s, err := NewServer(Config{
		Modes: []mode.Mode{{Name: "m", Seats: 8, TickRate: 20, InputSize: 1, LobbyWait: time.Hour,
			NewSim: func(uint64) sim.Simulation { return newSumSim(8) }}},
		OwnershipStore: store, NodeURL: "http://node.invalid", NodeSecret: "s",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
	})
	return s
}

func prompt(t *testing.T, what string, fn func()) {
	t.Helper()
	start := time.Now()
	fn()
	if d := time.Since(start); d > slowCall/2 {
		t.Errorf("%s waited %v for the store", what, d.Round(time.Millisecond))
	}
}

// unaffected checks the three things a slow store call must not delay.
func unaffected(t *testing.T, s *Server, code string) {
	t.Helper()
	prompt(t, "join by code", func() {
		if _, err := s.ConnectLocal(JoinRequest{Code: code}); err != nil {
			t.Error(err)
		}
	})
	prompt(t, "quick match", func() {
		if _, err := s.ConnectLocal(JoinRequest{}); err != nil {
			t.Error(err)
		}
	})
	prompt(t, "listing", func() {
		if len(s.Rooms(true)) == 0 {
			t.Error("no rooms listed")
		}
		w := httptest.NewRecorder()
		s.HandleLobby(w, httptest.NewRequest(http.MethodGet, "/rooms", nil))
	})
	prompt(t, "second create", func() {
		if _, err := s.Create("m", false); err != nil {
			t.Error(err)
		}
	})
}

func TestSlowStoreCallsDoNotStallOthers(t *testing.T) {
	for _, op := range []string{"Acquire", "Advertise", "Listings", "Release", "Withdraw", "Renew"} {
		t.Run(op, func(t *testing.T) {
			store := newSlowStore()
			s := slowServer(t, store)
			existing, err := s.Create("m", true)
			if err != nil {
				t.Fatal(err)
			}
			other, err := s.Create("m", false)
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			switch op {
			case "Acquire":
				store.delay(op, 1)
				go func() { defer close(done); _, _ = s.Create("m", false) }()
			case "Advertise":
				store.delay(op, -1)
				go func() { defer close(done); s.Announce() }()
			case "Listings":
				store.delay(op, -1)
				go func() {
					defer close(done)
					s.HandleLobby(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/rooms", nil))
				}()
			case "Release", "Withdraw":
				store.delay(op, -1)
				go func() { defer close(done); other.Close(1000, "bye") }()
			case "Renew":
				store.delay(op, -1)
				go func() { defer close(done); existing.RenewOwnership(time.Now()) }()
			}
			select {
			case <-store.entered:
			case <-time.After(5 * time.Second):
				t.Fatalf("%s was never called", op)
			}
			unaffected(t, s, existing.Code())
			<-done
		})
	}
}

func TestCloseDuringCreateReleasesTheLease(t *testing.T) {
	store := newSlowStore()
	s := slowServer(t, store)
	store.delay("Acquire", 1)
	result := make(chan error, 1)
	go func() { _, err := s.Create("m", true); result <- err }()
	<-store.entered
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, ErrShutdown) {
		t.Fatalf("create during close = %v", err)
	}
	store.InMemoryOwnershipStore.mu.Lock()
	defer store.InMemoryOwnershipStore.mu.Unlock()
	for code, r := range store.records {
		if r.ownerID != "" {
			t.Fatalf("lease on %s leaked", code)
		}
	}
}

func TestRacingCreatesForOneCodeMakeOneRoom(t *testing.T) {
	draws := func(codes ...string) func() string {
		return func() string {
			code := codes[0]
			codes = codes[1:]
			return code
		}
	}
	t.Run("one server", func(t *testing.T) {
		store := newSlowStore()
		s := slowServer(t, store)
		s.drawCode = draws("AAAAA", "AAAAA", "BBBBB") // drawn under s.mu
		store.delay("Acquire", 1)
		first := make(chan *Room, 1)
		go func() { r, _ := s.Create("m", false); first <- r }()
		<-store.entered
		second, err := s.Create("m", false)
		if err != nil {
			t.Fatal(err)
		}
		if a := <-first; a == nil || a.Code() != "AAAAA" || second.Code() != "BBBBB" || len(s.Rooms(false)) != 2 {
			t.Fatalf("rooms = %v, %s", a, second.Code())
		}
	})
	t.Run("two servers", func(t *testing.T) {
		store := newSlowStore()
		a, b := slowServer(t, store), slowServer(t, store)
		a.drawCode, b.drawCode = draws("AAAAA", "CCCCC"), draws("AAAAA", "BBBBB")
		store.delay("Acquire", 1)
		first := make(chan *Room, 1)
		go func() { r, _ := a.Create("m", false); first <- r }()
		<-store.entered
		won, err := b.Create("m", false)
		if err != nil {
			t.Fatal(err)
		}
		lost := <-first
		if won.Code() != "AAAAA" || lost == nil || lost.Code() != "CCCCC" {
			t.Fatalf("codes = %s, %v", won.Code(), lost)
		}
	})
}

func TestQuickMatchesShareTheRoomBeingCreated(t *testing.T) {
	store := newSlowStore()
	s := slowServer(t, store)
	store.delay("Acquire", 1)
	codes := make(chan string, 4)
	join := func() {
		c, err := s.ConnectLocal(JoinRequest{})
		if err != nil {
			t.Error(err)
			codes <- ""
			return
		}
		codes <- c.room.Code()
	}
	go join()
	<-store.entered
	for range 3 {
		go join()
	}
	first := <-codes
	for range 3 {
		if got := <-codes; got != first {
			t.Errorf("rooms %q and %q", first, got)
		}
	}
	if n := len(s.Rooms(false)); n != 1 {
		t.Errorf("%d rooms", n)
	}
}
