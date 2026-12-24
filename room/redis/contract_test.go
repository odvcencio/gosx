package redis

// One test per documented behaviour that no other test held in place.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/room"
	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/wire"
	"m31labs.dev/gosx/sim"
)

func behaveNode(t *testing.T, seats int, store room.OwnershipStore, edit func(*room.Config)) node {
	t.Helper()
	var srv *room.Server
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { srv.ServeHTTP(w, r) }))
	cfg := room.Config{
		Modes: []mode.Mode{{Name: "m", Seats: seats, TickRate: 20, InputSize: 1, LobbyWait: time.Hour,
			NewSim: func(uint64) sim.Simulation { return stillSim{} }}},
		OwnershipStore: store, NodeURL: h.URL, NodeSecret: "shared", TrustForwardedFor: true,
		Logf: func(string, ...any) {},
	}
	if edit != nil {
		edit(&cfg)
	}
	srv, err := room.NewServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Close(ctx)
		h.Close()
	})
	return node{srv: srv, url: h.URL, http: h}
}

// enter joins from one client address and describes the result.
func enter(t *testing.T, n node, from string, req room.JoinRequest) (*websocket.Conn, wire.Welcome, string) {
	t.Helper()
	conn, res, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(n.url, "http")+"/ws?"+req.Query().Encode(),
		http.Header{"X-Forwarded-For": {from}})
	if err != nil {
		if res != nil {
			return nil, wire.Welcome{}, res.Status
		}
		return nil, wire.Welcome{}, err.Error()
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		var closed *websocket.CloseError
		if errors.As(err, &closed) {
			return conn, wire.Welcome{}, fmt.Sprintf("closed %d", closed.Code)
		}
		if err != nil {
			return conn, wire.Welcome{}, err.Error()
		}
		if kind, ok := wire.KindOf(data); ok && kind == wire.KindWelcome {
			var w wire.Welcome
			if err := w.Decode(data); err != nil {
				t.Fatal(err)
			}
			return conn, w, "ok"
		}
	}
}

func lobbyOf(t *testing.T, n node) string {
	t.Helper()
	res, err := http.Get(n.url + "/rooms")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return string(b)
}

func redisStore(t *testing.T, addr string) *OwnershipStore {
	c := goredis.NewClient(&goredis.Options{Addr: addr, MaxRetries: -1})
	t.Cleanup(func() { _ = c.Close() })
	return NewOwnershipStore(c, Options{})
}

func closedWithin(r *room.Room, d time.Duration) bool {
	select {
	case <-r.Done():
		return true
	case <-time.After(d):
		return false
	}
}

func TestBehaveSharedLeaseIsRenewed(t *testing.T) {
	server := testRedis(t)
	n := behaveNode(t, 4, redisStore(t, server.addr), func(c *room.Config) { c.OwnershipLeaseTTL = 600 * time.Millisecond })
	_, w, got := enter(t, n, "10.0.0.1", room.JoinRequest{})
	if got != "ok" {
		t.Fatal(got)
	}
	r, _ := n.srv.Room(w.Code)
	if closedWithin(r, 2*time.Second) {
		t.Error("the room ended although its store was healthy")
	}
}

func TestBehaveStolenLeaseEndsTheRoom(t *testing.T) {
	server := testRedis(t)
	mini := server.needMini(t, "steals the lease")
	n := behaveNode(t, 4, redisStore(t, server.addr), func(c *room.Config) { c.OwnershipLeaseTTL = 600 * time.Millisecond })
	_, w, _ := enter(t, n, "10.0.0.1", room.JoinRequest{})
	r, _ := n.srv.Room(w.Code)
	_ = mini.Set("gosx:room:{"+w.Code+"}:owner", "99:another-node")
	if !closedWithin(r, 3*time.Second) {
		t.Error("the room still runs 3 s after another node took its lease")
	}
}

func TestBehaveUnrenewableLeaseEndsTheRoom(t *testing.T) {
	server := testRedis(t)
	mini := server.needMini(t, "stops the server")
	n := behaveNode(t, 4, redisStore(t, server.addr), func(c *room.Config) { c.OwnershipLeaseTTL = 600 * time.Millisecond })
	_, w, _ := enter(t, n, "10.0.0.1", room.JoinRequest{})
	r, _ := n.srv.Room(w.Code)
	mini.Close()
	if !closedWithin(r, 5*time.Second) {
		t.Error("the room still runs 5 s after a 600 ms lease could not be renewed")
	}
}

func TestBehaveListingStaysFresh(t *testing.T) {
	shared := room.NewInMemoryOwnershipStore()
	ttl := func(c *room.Config) { c.OwnershipLeaseTTL = 600 * time.Millisecond }
	a, b := behaveNode(t, 4, shared, ttl), behaveNode(t, 4, shared, ttl)
	_, w, _ := enter(t, a, "10.0.0.1", room.JoinRequest{})
	time.Sleep(1500 * time.Millisecond)
	if !strings.Contains(lobbyOf(t, b), w.Code) {
		t.Error("a live room left the other server's lobby")
	}
}

func TestBehavePrivateRoomsStayPrivate(t *testing.T) {
	eachDirectory(t, func(t *testing.T, directory func() room.RoomDirectory) {
		a, b := behaveNode(t, 4, directory(), nil), behaveNode(t, 4, directory(), nil)
		_, w, _ := enter(t, a, "10.0.0.1", room.JoinRequest{Private: true})
		if strings.Contains(lobbyOf(t, b), w.Code) {
			t.Error("another server's lobby lists a private room")
		}
		if _, q, _ := enter(t, b, "10.0.0.2", room.JoinRequest{}); q.Code == w.Code {
			t.Error("a quick match on another server entered a private room")
		}
	})
}

func TestBehaveOwnerCountsRealClients(t *testing.T) {
	shared := room.NewInMemoryOwnershipStore()
	a := behaveNode(t, 4, shared, func(c *room.Config) { c.ConnectsPerMinute, c.MaxSpectators = 3, 50 })
	b := behaveNode(t, 4, shared, func(c *room.Config) { c.ConnectsPerMinute = 1000 })
	r, err := a.srv.Create("m", true)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 10 {
		if _, _, got := enter(t, b, fmt.Sprintf("10.0.1.%d", i), room.JoinRequest{Code: r.Info().Code}); got != "ok" {
			t.Fatalf("player %d, from an address of their own, was refused: %s", i, got)
		}
	}
}

// Six people press Play at the same moment while one room has one free seat.
// Everybody asked for a seat, so everybody must get one.
func TestBurstQuickMatch(t *testing.T) {
	burst := func(t *testing.T, owner, entry node) {
		if _, _, got := enter(t, owner, "10.0.0.1", room.JoinRequest{}); got != "ok" {
			t.Fatal(got)
		}
		const people = 6
		results := make([]string, people)
		var wg sync.WaitGroup
		spectators := 0
		var mu sync.Mutex
		for i := range people {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, w, got := enter(t, entry, fmt.Sprintf("10.0.2.%d", i), room.JoinRequest{})
				mu.Lock()
				defer mu.Unlock()
				results[i] = fmt.Sprintf("%s %s seat %d", got, w.Code, w.Seat)
				if got == "ok" && w.Seat < 0 {
					spectators++
				}
			}()
		}
		wg.Wait()
		t.Logf("%d of %d quick matches ended as spectators: %v", spectators, people, results)
		if spectators > 0 {
			t.Fail()
		}
	}
	t.Run("one server", func(t *testing.T) {
		n := behaveNode(t, 2, nil, nil)
		burst(t, n, n)
	})
	t.Run("two servers", func(t *testing.T) {
		eachDirectory(t, func(t *testing.T, directory func() room.RoomDirectory) {
			burst(t, behaveNode(t, 2, directory(), nil), behaveNode(t, 2, directory(), nil))
		})
	})
}
