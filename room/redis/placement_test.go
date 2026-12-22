package redis

// Two room servers share one directory, in memory and in Redis.

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/room"
	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/wire"
	"m31labs.dev/gosx/sim"
)

type stillSim struct{}

func (stillSim) Tick(map[string]sim.Input) {}
func (stillSim) Snapshot() []byte          { return []byte{1} }
func (stillSim) Restore([]byte)            {}
func (stillSim) State() []byte             { return []byte{1} }

func eachDirectory(t *testing.T, fn func(*testing.T, func() room.RoomDirectory)) {
	t.Run("memory", func(t *testing.T) {
		shared := room.NewInMemoryOwnershipStore()
		fn(t, func() room.RoomDirectory { return shared })
	})
	t.Run("redis", func(t *testing.T) {
		server := testRedis(t)
		prefix := server.prefix("gosx:test")
		fn(t, func() room.RoomDirectory {
			c := goredis.NewClient(&goredis.Options{Addr: server.addr})
			t.Cleanup(func() { _ = c.Close() })
			return NewOwnershipStore(c, Options{Prefix: prefix})
		})
	})
}

type node struct {
	srv  *room.Server
	url  string
	http *httptest.Server
}

func startNode(t *testing.T, store room.OwnershipStore) node {
	t.Helper()
	var srv *room.Server
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { srv.ServeHTTP(w, r) }))
	srv, err := room.NewServer(room.Config{
		Modes: []mode.Mode{{Name: "m", Seats: 4, TickRate: 20, InputSize: 1, LobbyWait: time.Hour,
			NewSim: func(uint64) sim.Simulation { return stillSim{} }}},
		OwnershipStore: store, NodeURL: h.URL, NodeSecret: "shared", RequireOrigin: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
		h.Close()
	})
	return node{srv: srv, url: h.URL, http: h}
}

// join connects to n and returns the welcome, or the close code.
func join(t *testing.T, n node, req room.JoinRequest) (wire.Welcome, int) {
	t.Helper()
	url := "ws" + strings.TrimPrefix(n.url, "http") + "/ws?" + req.Query().Encode()
	conn, _, err := websocket.DefaultDialer.Dial(url, http.Header{"Origin": {n.url}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		var closed *websocket.CloseError
		if errors.As(err, &closed) {
			return wire.Welcome{}, closed.Code
		}
		if err != nil {
			t.Fatal(err)
		}
		if kind, ok := wire.KindOf(data); ok && kind == wire.KindWelcome {
			var w wire.Welcome
			if err := w.Decode(data); err != nil {
				t.Fatal(err)
			}
			return w, 0
		}
	}
}

func humans(n node, code string) int {
	r, ok := n.srv.Room(code)
	if !ok {
		return -1
	}
	return r.Info().Humans
}

func TestRoomsAreFoundAcrossNodes(t *testing.T) {
	eachDirectory(t, func(t *testing.T, directory func() room.RoomDirectory) {
		a, b := startNode(t, directory()), startNode(t, directory())
		first, code := join(t, a, room.JoinRequest{})
		if code != 0 {
			t.Fatalf("create refused: %d", code)
		}

		loc, ok := b.srv.Locate(first.Code)
		if !ok || loc.Local || loc.NodeURL != a.url {
			t.Fatalf("Locate = %+v, %v", loc, ok)
		}
		res, err := http.Get(b.url + "/rooms")
		if err != nil {
			t.Fatal(err)
		}
		lobby, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if !strings.Contains(string(lobby), first.Code) {
			t.Fatalf("lobby of b = %s", lobby)
		}

		quick, code := join(t, b, room.JoinRequest{})
		if code != 0 || quick.Code != first.Code {
			t.Fatalf("quick match on b: room %q, close %d; want %s", quick.Code, code, first.Code)
		}
		byCode, code := join(t, b, room.JoinRequest{Code: first.Code})
		if code != 0 || byCode.Code != first.Code || byCode.Seat == quick.Seat {
			t.Fatalf("join by code on b: %+v, close %d", byCode, code)
		}
		if got := humans(a, first.Code); got != 3 {
			t.Fatalf("humans on a = %d", got)
		}
		resumed, code := join(t, b, room.JoinRequest{Resume: quick.Token})
		if code != 0 || resumed.Seat != quick.Seat || resumed.Code != first.Code {
			t.Fatalf("resume through b: %+v, close %d", resumed, code)
		}
		if len(b.srv.Rooms(false)) != 0 {
			t.Fatal("b created a room")
		}

		var remote *room.RemoteRoomError
		_, err = b.srv.ConnectLocal(room.JoinRequest{Code: first.Code})
		if !errors.As(err, &remote) || !errors.Is(err, room.ErrNotFound) || remote.Location.NodeURL != a.url {
			t.Fatalf("ConnectLocal = %v", err)
		}
		if _, code := join(t, b, room.JoinRequest{Code: "ZZZZZ"}); code != wire.CloseNotFound {
			t.Fatalf("unknown code closed with %d", code)
		}
	})
}

func TestUnreachableOwnerDoesNotBlockQuickMatch(t *testing.T) {
	eachDirectory(t, func(t *testing.T, directory func() room.RoomDirectory) {
		a, b := startNode(t, directory()), startNode(t, directory())
		first, _ := join(t, a, room.JoinRequest{})
		a.http.Listener.Close() // a's rooms stay listed, but it cannot be reached
		next, code := join(t, b, room.JoinRequest{})
		if code != 0 || next.Code == first.Code {
			t.Fatalf("quick match with a dead owner: %+v, close %d", next, code)
		}
		if _, code := join(t, b, room.JoinRequest{Code: first.Code}); code != wire.CloseNotFound {
			t.Fatalf("code join with a dead owner closed with %d", code)
		}
	})
}

func TestRedisOwnershipStore(t *testing.T) {
	server := testRedis(t)
	c := goredis.NewClient(&goredis.Options{Addr: server.addr, MaxRetries: -1})
	defer c.Close()
	store := NewOwnershipStore(c, Options{Prefix: server.prefix("gosx")})
	now := time.Now()
	first, ok := store.Acquire("ABCDE", "a", now, time.Second)
	if !ok || first.Epoch != 1 {
		t.Fatalf("first = %+v %v", first, ok)
	}
	if _, ok := store.Acquire("ABCDE", "b", now, time.Second); ok {
		t.Fatal("overlapping lease granted")
	}
	if owner, ok, err := store.Owner("ABCDE", now); err != nil || !ok || owner.OwnerID != "a" || owner.Epoch != 1 {
		t.Fatalf("owner = %+v %v", owner, ok)
	}
	server.advance(2 * time.Second)
	// The holder's clock moves with the server's: a lease is restored only
	// while its holder still counts it as live.
	if _, ok := store.Renew(first, now.Add(2*time.Second), time.Second); ok {
		t.Fatal("expired lease renewed")
	}
	second, ok := store.Acquire("ABCDE", "b", now, time.Second)
	if !ok || second.Epoch != 2 {
		t.Fatalf("successor = %+v %v", second, ok)
	}
	if store.Release(first) {
		t.Fatal("stale owner released the successor")
	}
	if _, ok := store.Renew(second, now, time.Second); !ok {
		t.Fatal("live lease not renewed")
	}
	server.needMini(t, "shuts the server down").Close()
	if held, ok := store.Renew(second, now, time.Second); !ok || !held.ExpiresAt.Equal(second.ExpiresAt) {
		t.Fatalf("renew during an outage = %+v %v", held, ok)
	}
	if store.Release(second) {
		t.Fatal("release succeeded without Redis")
	}
}

// A Redis that restarts without its data forgets every lease. The holder of an
// unexpired lease takes it back, unless another node got there first.
func TestLeaseSurvivesLostData(t *testing.T) {
	server := testRedis(t)
	c := goredis.NewClient(&goredis.Options{Addr: server.addr})
	defer c.Close()
	store := NewOwnershipStore(c, Options{Prefix: server.prefix("gosx")})
	lose := func(code string) {
		if err := c.Del(context.Background(), store.key(code, "owner"), store.key(code, "epoch")).Err(); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()

	held, _ := store.Acquire("AAAAA", "a", now, time.Minute)
	lose("AAAAA")
	if _, ok := store.Renew(held, now, time.Minute); !ok {
		t.Fatal("lease lost with the data was not restored")
	}
	if owner, ok, err := store.Owner("AAAAA", now); err != nil || !ok || owner.OwnerID != "a" || owner.Epoch != held.Epoch {
		t.Fatalf("restored owner = %+v %v", owner, ok)
	}
	if _, ok := store.Acquire("AAAAA", "b", now, time.Minute); ok {
		t.Fatal("restored lease does not exclude others")
	}

	taken, _ := store.Acquire("BBBBB", "a", now, time.Minute)
	lose("BBBBB")
	if _, ok := store.Acquire("BBBBB", "b", now, time.Minute); !ok {
		t.Fatal("acquire after loss refused")
	}
	if _, ok := store.Renew(taken, now, time.Minute); ok {
		t.Fatal("renewed over another node")
	}

	released, _ := store.Acquire("CCCCC", "a", now, time.Minute)
	store.Release(released)
	if _, ok := store.Renew(released, now, time.Minute); ok {
		t.Fatal("renewed a released lease")
	}

	expired, _ := store.Acquire("DDDDD", "a", now, time.Minute)
	lose("DDDDD")
	if _, ok := store.Renew(expired, now.Add(2*time.Minute), time.Minute); ok {
		t.Fatal("restored an expired lease")
	}
}
