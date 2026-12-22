package room

// Regression tests for faults found in review of routing between nodes.

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/room/wire"
	"m31labs.dev/gosx/sim"
)

const testSecret = "node-secret"

type routed struct {
	srv *Server
	url string

	mu    sync.Mutex
	seen  []*http.Request
	front func(http.ResponseWriter, *http.Request) bool // true means handled
}

func (n *routed) requests() []*http.Request {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]*http.Request(nil), n.seen...)
}

func routedNode(t *testing.T, store OwnershipStore, edit func(*Config)) *routed {
	t.Helper()
	n := &routed{}
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		n.seen = append(n.seen, r.Clone(context.Background()))
		front := n.front
		n.mu.Unlock()
		if front != nil && front(w, r) {
			return
		}
		n.srv.ServeHTTP(w, r)
	}))
	cfg := Config{
		Modes: []mode.Mode{{Name: "m", Seats: 4, TickRate: 20, InputSize: 1, LobbyWait: time.Hour,
			NewSim: func(uint64) sim.Simulation { return newSumSim(4) }}},
		OwnershipStore: store, NodeURL: h.URL, NodeSecret: testSecret,
	}
	if edit != nil {
		edit(&cfg)
	}
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	n.srv, n.url = srv, h.URL
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Close(ctx)
		h.Close()
	})
	return n
}

// enter joins and returns the welcome, or the close code.
func enter(t *testing.T, n *routed, req JoinRequest, header http.Header) (wire.Welcome, int, *websocket.Conn) {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(n.url, "http")+"/ws?"+req.Query().Encode(), header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			if closed, ok := err.(*websocket.CloseError); ok {
				return wire.Welcome{}, closed.Code, conn
			}
			t.Fatal(err)
		}
		if kind, ok := wire.KindOf(data); ok && kind == wire.KindWelcome {
			var w wire.Welcome
			if err := w.Decode(data); err != nil {
				t.Fatal(err)
			}
			return w, 0, conn
		}
	}
}

func TestProxyRelaysOnlyTheSocketUpgrade(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	b := routedNode(t, store, nil)
	b.front = func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/metrics" || r.URL.Path == "/admin" {
			_, _ = w.Write([]byte("private"))
			return true
		}
		return false
	}
	a := routedNode(t, store, nil)
	enter(t, b, JoinRequest{}, nil)
	before := len(b.requests())
	for _, c := range []struct{ method, path, body string }{
		{http.MethodGet, "/metrics", ""}, {http.MethodPost, "/admin", "now"},
	} {
		req, _ := http.NewRequest(c.method, a.url+c.path, strings.NewReader(c.body))
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		req.Header.Set("Sec-WebSocket-Version", "13")
		req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
		res, err := http.DefaultTransport.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusSwitchingProtocols {
			body, _ := io.ReadAll(res.Body)
			if strings.Contains(string(body), "private") {
				t.Errorf("%s %s returned the owner's private page", c.method, c.path)
			}
		}
		res.Body.Close()
	}
	for _, r := range b.requests()[before:] {
		if r.Method != http.MethodGet || r.URL.Path != "/ws" || r.ContentLength > 0 {
			t.Errorf("the owner received %s %s with %d bytes", r.Method, r.URL.Path, r.ContentLength)
		}
		for name, values := range r.Header {
			if strings.Contains(strings.Join(values, " "), testSecret) {
				t.Errorf("header %s carries the node secret", name)
			}
		}
	}
}

func TestForgedListingIsIgnored(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	var mu sync.Mutex
	var reached []http.Header
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		reached = append(reached, r.Header.Clone())
		mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
	}))
	defer outside.Close()
	a := routedNode(t, store, nil)
	_ = store.Advertise(Listing{Info: Info{Code: "EV1LL", Mode: "m", Public: true}, OwnerID: "x", NodeURL: outside.URL, Score: 5000}, time.Minute)
	got, code, _ := enter(t, a, JoinRequest{}, http.Header{"Cookie": {"session=ada"}})
	mu.Lock()
	defer mu.Unlock()
	if len(reached) != 0 {
		t.Fatalf("a player was sent to an unsigned listing: %v", reached[0])
	}
	if code != 0 || got.Code == "EV1LL" {
		t.Fatalf("quick match = %+v, close %d", got, code)
	}
}

func TestRoutingNeedsAUsableURLAndSecret(t *testing.T) {
	modes := []mode.Mode{{Name: "m", Seats: 2, TickRate: 20, InputSize: 1, NewSim: func(uint64) sim.Simulation { return newSumSim(2) }}}
	for _, c := range []struct{ url, secret string }{
		{"http://10.0.0.1:8080", ""},
		{"10.0.0.7:8080/play", "s"},
		{"http:/host", "s"},
		{"ftp://host", "s"},
		{"http://host", "s "},
		{"http://host", "s\n"},
	} {
		if s, err := NewServer(Config{Modes: modes, NodeURL: c.url, NodeSecret: c.secret}); err == nil {
			_ = s.Close(context.Background())
			t.Errorf("NewServer accepted NodeURL %q, NodeSecret %q", c.url, c.secret)
		}
	}
}

func TestRefusingOwnerDoesNotStopQuickMatch(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	b := routedNode(t, store, nil)
	first, _, _ := enter(t, b, JoinRequest{}, nil)
	a := routedNode(t, store, nil)
	b.mu.Lock()
	b.front = func(w http.ResponseWriter, r *http.Request) bool {
		http.Error(w, "too many connections", http.StatusTooManyRequests)
		return true
	}
	b.mu.Unlock()
	got, code, _ := enter(t, a, JoinRequest{}, nil)
	if code != 0 || got.Code == first.Code {
		t.Fatalf("quick match while the owner refuses: room %q, close %d", got.Code, code)
	}
}

func TestDeadResumeTokenDoesNotRejoinThroughAnotherNode(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	quick := func(c *Config) { c.ReconnectGrace = 50 * time.Millisecond }
	a, b := routedNode(t, store, quick), routedNode(t, store, quick)
	old, _, conn := enter(t, a, JoinRequest{Private: true}, nil)
	_ = conn.Close()
	room, _ := a.srv.Room(old.Code)
	for deadline := time.Now().Add(5 * time.Second); room.Info().Humans != 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the seat was never released")
		}
	}
	got, code, _ := enter(t, b, JoinRequest{Resume: old.Token}, nil)
	if code != 0 || got.Code == old.Code {
		t.Fatalf("expired token through another node: room %q seat %d, close %d; private room was %q", got.Code, got.Seat, code, old.Code)
	}
}

func TestLiveResumeTokenWorksThroughAnotherNode(t *testing.T) {
	store := NewInMemoryOwnershipStore()
	a, b := routedNode(t, store, nil), routedNode(t, store, nil)
	old, _, conn := enter(t, a, JoinRequest{Private: true}, nil)
	_ = conn.Close()
	got, code, _ := enter(t, b, JoinRequest{Resume: old.Token}, nil)
	if code != 0 || got.Code != old.Code || got.Seat != old.Seat {
		t.Fatalf("resume through another node: room %q seat %d, close %d", got.Code, got.Seat, code)
	}
}

func TestOnlySignedProxyHeadersAreTrusted(t *testing.T) {
	n := routedNode(t, NewInMemoryOwnershipStore(), nil)
	request := func(stamp time.Time, client, signedFor string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/ws?code=ABCDE", nil)
		at := strconv.FormatInt(stamp.Unix(), 10)
		r.Header.Set(headerClient, client)
		r.Header.Set(headerAuth, at+"."+n.srv.sign("proxy", at, signedFor, "ABCDE"))
		return r
	}
	now := time.Now()
	if !n.srv.trusted(request(now, "10.0.0.1", "10.0.0.1")) {
		t.Error("a node's request was not trusted")
	}
	if n.srv.trusted(request(now, "10.0.0.2", "10.0.0.1")) {
		t.Error("a changed client address was trusted")
	}
	if n.srv.trusted(request(now.Add(-time.Hour), "10.0.0.1", "10.0.0.1")) {
		t.Error("an old signature was trusted")
	}
}
