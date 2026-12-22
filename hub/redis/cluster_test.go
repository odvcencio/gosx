package redis

// Two or more hubs share one backplane, in memory and in Redis.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/hub/presence"
)

const testTTL = 600 * time.Millisecond

type fixture struct {
	backplane func() hub.Backplane // one per node
	advance   func(time.Duration)  // moves backplane expiry clocks
}

func eachBackplane(t *testing.T, fn func(t *testing.T, f fixture)) {
	t.Run("memory", func(t *testing.T) {
		shared := hub.NewMemoryBackplane()
		fn(t, fixture{backplane: func() hub.Backplane { return shared }, advance: func(time.Duration) {}})
	})
	t.Run("redis", func(t *testing.T) {
		server := testRedis(t)
		prefix := server.prefix("gosx:test")
		fn(t, fixture{backplane: func() hub.Backplane {
			client := goredis.NewClient(&goredis.Options{Addr: server.addr, MaxRetries: -1})
			t.Cleanup(func() { _ = client.Close() })
			return New(client, Options{Prefix: prefix})
		}, advance: server.advance})
	})
}

// link cuts one node off its backplane and reconnects it.
type link struct {
	hub.Backplane
	down, killed atomic.Bool

	mu   sync.Mutex
	sink hub.Sink
}

func (l *link) err() error {
	if l.down.Load() || l.killed.Load() {
		return hub.ErrBackplaneUnavailable
	}
	return nil
}

func (l *link) setDown(down bool) {
	l.down.Store(down)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sink.Status(!down, l.err())
}

func (l *link) Publish(ctx context.Context, c string, e hub.Envelope) error {
	if err := l.err(); err != nil {
		return err
	}
	return l.Backplane.Publish(ctx, c, e)
}
func (l *link) Put(ctx context.Context, c string, e hub.Entry) error {
	if err := l.err(); err != nil {
		return err
	}
	return l.Backplane.Put(ctx, c, e)
}
func (l *link) Entries(ctx context.Context, c string) ([]hub.Entry, error) {
	if err := l.err(); err != nil {
		return nil, err
	}
	return l.Backplane.Entries(ctx, c)
}
func (l *link) PutPresence(ctx context.Context, c, n string, m []hub.ClientInfo, ttl time.Duration) error {
	if err := l.err(); err != nil {
		return err
	}
	return l.Backplane.PutPresence(ctx, c, n, m, ttl)
}
func (l *link) DeletePresence(ctx context.Context, c, n string) error {
	if err := l.err(); err != nil {
		return err
	}
	return l.Backplane.DeletePresence(ctx, c, n)
}
func (l *link) Presence(ctx context.Context, c string) ([]hub.NodePresence, error) {
	if err := l.err(); err != nil {
		return nil, err
	}
	return l.Backplane.Presence(ctx, c)
}
func (l *link) Subscribe(ctx context.Context, c string, sink hub.Sink) (hub.Subscription, error) {
	l.mu.Lock()
	l.sink = sink
	l.mu.Unlock()
	return l.Backplane.Subscribe(ctx, c, gate{l, sink})
}

type gate struct {
	l    *link
	sink hub.Sink
}

func (g gate) Deliver(e hub.Envelope) {
	if g.l.err() == nil {
		g.sink.Deliver(e)
	}
}
func (g gate) Status(up bool, err error) { g.sink.Status(up, err) }

type node struct {
	hub  *hub.Hub
	link *link
	url  string
}

func startNode(t *testing.T, f fixture, setup func(*hub.Hub)) *node {
	t.Helper()
	h := hub.New("shared")
	if setup != nil {
		setup(h)
	}
	l := &link{Backplane: f.backplane()}
	if err := h.UseBackplane(l, hub.BackplaneOptions{PresenceTTL: testTTL, Timeout: time.Second}); err != nil {
		t.Fatal(err)
	}
	n := serve(t, h)
	n.link = l
	return n
}

// serve mounts h and closes it with the test.
func serve(t *testing.T, h *hub.Hub) *node {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTPWithMetadata(w, r, hub.ConnectionMetadata{"name": r.URL.Query().Get("name")})
	}))
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := h.Close(ctx); err != nil {
			t.Errorf("close: %v", err)
		}
		server.Close()
	})
	return &node{hub: h, url: "ws" + strings.TrimPrefix(server.URL, "http")}
}

type client struct {
	conn *websocket.Conn
	id   string
	text chan hub.Message
	bin  chan []byte
}

func dial(t *testing.T, n *node, name string) *client {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(n.url+"/?name="+name, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	c := &client{conn: conn, text: make(chan hub.Message, 256), bin: make(chan []byte, 256)}
	go func() {
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if kind == websocket.BinaryMessage {
				c.bin <- data
				continue
			}
			var m hub.Message
			if json.Unmarshal(data, &m) == nil {
				c.text <- m
			}
		}
	}()
	var welcome struct{ ClientID string }
	_ = json.Unmarshal(c.expect(t, "__welcome").Data, &welcome)
	c.id = welcome.ClientID
	return c
}

// expect returns the next message with event, skipping others.
func (c *client) expect(t *testing.T, event string) hub.Message {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case m := <-c.text:
			if m.Event == event {
				return m
			}
		case <-deadline:
			t.Fatalf("no %q message", event)
		}
	}
}

// drain returns the event names that arrive up to and including until.
func (c *client) drain(t *testing.T, until string) []string {
	t.Helper()
	var events []string
	deadline := time.After(5 * time.Second)
	for {
		select {
		case m := <-c.text:
			events = append(events, m.Event+":"+string(m.Data))
			if m.Event == until {
				return events
			}
		case <-deadline:
			t.Fatalf("no %q message; got %v", until, events)
		}
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func TestBroadcastCrossesNodesOnce(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a, b := startNode(t, f, nil), startNode(t, f, nil)
		ca, cb := dial(t, a, "a"), dial(t, b, "b")
		a.hub.Broadcast("chat", "hello")
		a.hub.Broadcast("done", nil)
		for _, c := range []*client{ca, cb} {
			if got := c.drain(t, "done"); len(got) != 2 || got[0] != `chat:"hello"` {
				t.Fatalf("messages = %v", got)
			}
		}
		if n := a.hub.BroadcastBinary([]byte{0, 7}); n != 1 {
			t.Fatalf("local binary recipients = %d", n)
		}
		select {
		case frame := <-cb.bin:
			if len(frame) != 2 || frame[1] != 7 {
				t.Fatalf("binary = %v", frame)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no binary frame on the other node")
		}
		a.hub.Send(cb.id, "direct", 1)
		cb.expect(t, "direct")
	})
}

func TestLateJoinGetsLatchAndStateOnAnyNode(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		latch := func(h *hub.Hub) { h.Latch("status"); h.SetState("round", 0) }
		a := startNode(t, f, latch)
		a.hub.Broadcast("status", "first")
		a.hub.Broadcast("status", "second")
		a.hub.SetState("round", 3)
		eventually(t, "store", func() bool {
			entries, err := a.link.Entries(context.Background(), "shared")
			return err == nil && len(entries) == 2 && strings.Contains(string(entries[0].Value)+string(entries[1].Value), "second")
		})
		eventually(t, "stored round", func() bool {
			entries, _ := a.link.Entries(context.Background(), "shared")
			for _, e := range entries {
				if e.Kind == hub.EntryState && string(e.Value) == "3" {
					return true
				}
			}
			return false
		})

		// A node that starts later, and whose setup code resets the value.
		b := startNode(t, f, latch)
		if got := string(dial(t, b, "late").expect(t, "status").Data); got != `"second"` {
			t.Fatalf("latched = %s", got)
		}
		var round int
		if !b.hub.GetStateInto("round", &round) || round != 3 {
			t.Fatalf("round = %d", round)
		}
		b.hub.SetState("round", 4)
		eventually(t, "state on a", func() bool {
			var got int
			return a.hub.GetStateInto("round", &got) && got == 4
		})
	})
}

func TestPresenceMergesNodesAndExpiresDeadOnes(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a, b := startNode(t, f, nil), startNode(t, f, nil)
		dial(t, a, "a")
		cb := dial(t, b, "b")
		both := func(n *node) func() bool {
			return func() bool { return n.hub.Presence().Count() == 2 && len(n.hub.Presence().List()) == 2 }
		}
		eventually(t, "a sees both", both(a))
		eventually(t, "b sees both", both(b))
		if a.hub.ClientCount() != 1 {
			t.Fatalf("ClientCount must stay local: %d", a.hub.ClientCount())
		}
		c := startNode(t, f, nil)
		eventually(t, "new node sees both", both(c))

		cb.conn.Close()
		eventually(t, "leave", func() bool { return a.hub.Presence().Count() == 1 })
		dial(t, b, "b2")
		eventually(t, "rejoin", both(a))

		var changes atomic.Int64
		a.hub.OnPresenceChange(func() { changes.Add(1) })
		b.link.killed.Store(true) // no leave message, no lease renewal
		eventually(t, "lease expiry", func() bool { return a.hub.Presence().Count() == 1 && changes.Load() > 0 })
		f.advance(2 * testTTL)
		d := startNode(t, f, nil)
		// Fast-forwarding also expired a's lease until a renews it.
		eventually(t, "new node sees only the live client", func() bool {
			list := d.hub.Presence().List()
			return len(list) == 1 && list[0].Node == a.hub.NodeID()
		})
	})
}

func TestPresenceTrackerListsPeersOfOtherNodes(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		var trackers []*presence.Tracker
		setup := func(h *hub.Hub) { trackers = append(trackers, presence.New(h, presence.Config{})) }
		a, b := startNode(t, f, setup), startNode(t, f, setup)
		ca := dial(t, a, "Alice")
		dial(t, b, "Bob")
		eventually(t, "names on a", func() bool { return len(trackers[0].ActivePeers()) == 2 })
		eventually(t, "names on b", func() bool { return len(trackers[1].ActivePeers()) == 2 })
		for {
			if strings.Contains(string(ca.expect(t, "presence").Data), "Bob") {
				break
			}
		}
	})
}

func put(t *testing.T, d *crdt.Doc, key, value string) {
	t.Helper()
	if err := d.Put(crdt.Root, crdt.Prop(key), crdt.StringValue(value)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Commit(key); err != nil {
		t.Fatal(err)
	}
}

func has(docs []*crdt.Doc, keys ...string) func() bool {
	return func() bool {
		for _, d := range docs {
			for _, k := range keys {
				if v, _, ok := d.Lookup(crdt.Root, crdt.Prop(k)); !ok || v.Str != k {
					return false
				}
			}
		}
		return true
	}
}

func TestCRDTConvergesAfterDroppedConnection(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		var docs []*crdt.Doc
		setup := func(h *hub.Hub) {
			docs = append(docs, crdt.NewDoc())
			h.SyncDoc("board", docs[len(docs)-1])
		}
		first := startNode(t, f, setup)
		put(t, docs[0], "early", "early")
		b, _ := startNode(t, f, setup), startNode(t, f, setup)
		eventually(t, "late node history", has(docs, "early"))
		put(t, docs[1], "live", "live")
		eventually(t, "live relay", has(docs, "early", "live"))

		watcher := dial(t, first, "w")
		b.link.setDown(true)
		if !b.hub.BackplaneStatus().Degraded {
			t.Fatal("b is not degraded")
		}
		put(t, docs[0], "missed", "missed")
		put(t, docs[1], "offline", "offline")
		put(t, docs[1], "offline2", "offline2")
		eventually(t, "c keeps receiving a", has(docs[2:], "missed"))
		if has(docs[1:2], "missed")() || has(docs[:1], "offline")() {
			t.Fatal("changes crossed a dropped connection")
		}
		for len(watcher.bin) > 0 {
			<-watcher.bin
		}
		b.link.setDown(false)
		eventually(t, "convergence", has(docs, "early", "live", "missed", "offline", "offline2"))
		select {
		case <-watcher.bin: // the repaired changes reach local clients
		case <-time.After(5 * time.Second):
			t.Fatal("no sync frame for the local client")
		}
		eventually(t, "recovered", func() bool { return !b.hub.BackplaneStatus().Degraded })
	})
}

func TestNamedFiltersRunOnEveryNode(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		setup := func(h *hub.Hub) {
			h.RegisterFilter("named", func(c *hub.Client, args json.RawMessage) bool {
				var want string
				_ = json.Unmarshal(args, &want)
				name, _ := c.Metadata("name")
				return name == want
			})
		}
		a, b := startNode(t, f, setup), startNode(t, f, setup)
		ann, bob := dial(t, a, "ann"), dial(t, b, "bob")
		if err := a.hub.BroadcastFilter("secret", 1, "named", "bob"); err != nil {
			t.Fatal(err)
		}
		a.hub.BroadcastWhere("local", 1, func(*hub.Client) bool { return true })
		a.hub.Broadcast("done", nil)
		if got := bob.drain(t, "done"); len(got) != 2 || got[0] != "secret:1" {
			t.Fatalf("bob got %v", got)
		}
		if got := ann.drain(t, "done"); len(got) != 2 || got[0] != "local:1" {
			t.Fatalf("ann got %v", got)
		}
		if err := a.hub.BroadcastFilter("secret", 1, "nope", nil); err == nil {
			t.Fatal("unknown filter accepted")
		}
	})
}

type watcher struct {
	hub.NoopObserver
	mu     sync.Mutex
	states []bool
}

func (w *watcher) BackplaneChanged(_ *hub.Hub, s hub.BackplaneStatus) {
	w.mu.Lock()
	w.states = append(w.states, s.Degraded)
	w.mu.Unlock()
}

func TestOutageKeepsLocalDeliveryAndRepairs(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		observed := &watcher{}
		a := startNode(t, f, func(h *hub.Hub) {
			h.Latch("status")
			if _, err := h.UseObserver(observed); err != nil {
				t.Fatal(err)
			}
		})
		b := startNode(t, f, nil)
		ca, cb := dial(t, a, "a"), dial(t, b, "b")
		a.link.setDown(true)
		a.hub.Broadcast("status", "during")
		a.hub.SetState("k", "v")
		if got := string(ca.expect(t, "status").Data); got != `"during"` {
			t.Fatalf("local latched = %s", got)
		}
		a.link.setDown(false)
		if got := string(cb.expect(t, "status").Data); got != `"during"` {
			t.Fatalf("repaired latched = %s", got)
		}
		eventually(t, "state", func() bool { v, _ := b.hub.GetState("k"); return v == "v" })
		eventually(t, "observer", func() bool {
			observed.mu.Lock()
			defer observed.mu.Unlock()
			n := len(observed.states)
			return n >= 2 && observed.states[0] && !observed.states[n-1]
		})
	})
}

// stalled blocks every publish until release closes.
type stalled struct {
	hub.Backplane
	release chan struct{}
}

func (s stalled) Publish(ctx context.Context, _ string, _ hub.Envelope) error {
	select {
	case <-s.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestBroadcastNeverWaitsForTheBackplane(t *testing.T) {
	h := hub.New("stalled")
	release := make(chan struct{})
	if err := h.UseBackplane(stalled{hub.NewMemoryBackplane(), release}, hub.BackplaneOptions{Timeout: 5 * time.Second}); !errors.Is(err, nil) {
		t.Fatal(err)
	}
	start := time.Now()
	for range 5000 {
		h.Broadcast("tick", 1)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("broadcasts waited %v", elapsed)
	}
	if h.BackplaneStatus().Dropped == 0 {
		t.Fatal("overflow was not counted")
	}
	close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := h.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestRedisRestartRecovers(t *testing.T) {
	mini := testRedis(t).needMini(t, "closes and restarts the server; see failure_test.go for a real one")
	f := fixture{backplane: func() hub.Backplane {
		c := goredis.NewClient(&goredis.Options{Addr: mini.Addr(), MaxRetries: -1})
		t.Cleanup(func() { _ = c.Close() })
		return New(c, Options{})
	}}
	a, b := startNode(t, f, nil), startNode(t, f, nil)
	ca, cb := dial(t, a, "a"), dial(t, b, "b")
	mini.Close()
	eventually(t, "degraded", func() bool { return a.hub.BackplaneStatus().Degraded && b.hub.BackplaneStatus().Degraded })
	a.hub.Broadcast("local", 1)
	ca.expect(t, "local")
	if err := mini.Restart(); err != nil {
		t.Fatal(err)
	}
	eventually(t, "recovered", func() bool { return !a.hub.BackplaneStatus().Degraded && !b.hub.BackplaneStatus().Degraded })
	a.hub.Broadcast("again", 2)
	cb.expect(t, "again")
}

// twice publishes every envelope two times.
type twice struct{ hub.Backplane }

func (b twice) Publish(ctx context.Context, c string, e hub.Envelope) error {
	if err := b.Backplane.Publish(ctx, c, e); err != nil {
		return err
	}
	return b.Backplane.Publish(ctx, c, e)
}

// held delays the first publish after arm, so broadcasts queue up behind it.
type held struct {
	hub.Backplane
	armed atomic.Bool
}

func (b *held) Publish(ctx context.Context, c string, e hub.Envelope) error {
	if b.armed.CompareAndSwap(true, false) {
		time.Sleep(50 * time.Millisecond)
	}
	return b.Backplane.Publish(ctx, c, e)
}

func TestQueuedBroadcastsSurviveLaterPresenceAndDuplicates(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		slow := &held{Backplane: twice{f.backplane()}}
		a := hub.New("shared")
		if err := a.UseBackplane(slow, hub.BackplaneOptions{PresenceTTL: time.Minute}); err != nil {
			t.Fatal(err)
		}
		defer a.Close(context.Background())
		b := startNode(t, f, nil)
		cb := dial(t, b, "b")
		server := httptest.NewServer(a)
		defer server.Close()
		ca := dial(t, &node{url: "ws" + strings.TrimPrefix(server.URL, "http")}, "a")
		time.Sleep(50 * time.Millisecond) // the join's presence is published

		slow.armed.Store(true)
		a.Broadcast("n", 0)
		time.Sleep(10 * time.Millisecond) // the sender is now held on it
		for i := 1; i < 20; i++ {
			a.Broadcast("n", i)
		}
		a.SetPresenceMeta(ca.id, map[string]string{"x": "y"})
		a.SetState("k", 1)
		a.Broadcast("done", nil)
		if got := cb.drain(t, "done"); len(got) != 21 {
			t.Fatalf("received %d of 21: %v", len(got), got)
		}
	})
}
