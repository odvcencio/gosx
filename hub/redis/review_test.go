package redis

// Regression tests for faults found in review.

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"weak"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/hub/presence"
)

func TestPanicOnAnotherNodeIsContained(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		var docs []*crdt.Doc
		var panics atomic.Int64
		setup := func(h *hub.Hub) {
			h.RegisterFilter("first", func(c *hub.Client, _ json.RawMessage) bool {
				name, _ := c.Metadata("name")
				return name[0] == 'a' // panics on an empty name
			})
			doc := crdt.NewDoc()
			if len(docs) == 1 {
				doc.OnChange(func([]crdt.Patch) { panics.Add(1); panic("bad value") })
			}
			docs = append(docs, doc)
			h.SyncDoc("board", doc)
		}
		a, b := startNode(t, f, setup), startNode(t, f, setup)
		ca := dial(t, a, "ann")
		cb := dial(t, b, "")
		if err := a.hub.BroadcastFilter("x", 1, "first", nil); err != nil {
			t.Fatal(err)
		}
		put(t, docs[0], "k", "k")
		eventually(t, "the hook on b", func() bool { return panics.Load() > 0 })
		a.hub.Broadcast("after", 1)
		ca.expect(t, "after")
		cb.expect(t, "after")
	})
}

// gateway forwards TCP and can silence the connections that are open now,
// leaving them open, as a failed host or a NAT timeout does.
type gateway struct {
	listener net.Listener
	mu       sync.Mutex
	silent   []*atomic.Bool
}

func newGateway(t *testing.T, target string) *gateway {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	g := &gateway{listener: l}
	var conns []net.Conn
	t.Cleanup(func() {
		_ = l.Close()
		g.mu.Lock()
		defer g.mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	})
	go func() {
		for {
			in, err := l.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", target)
			if err != nil {
				_ = in.Close()
				continue
			}
			silent := &atomic.Bool{}
			g.mu.Lock()
			g.silent = append(g.silent, silent)
			conns = append(conns, in, out)
			g.mu.Unlock()
			pipe := func(dst io.Writer, src io.Reader) {
				buf := make([]byte, 32<<10)
				for {
					n, err := src.Read(buf)
					if n > 0 && !silent.Load() {
						if _, werr := dst.Write(buf[:n]); werr != nil {
							return
						}
					}
					if err != nil {
						return
					}
				}
			}
			go pipe(out, in)
			go pipe(in, out)
		}
	}()
	return g
}

func (g *gateway) silenceOpen() {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, s := range g.silent {
		s.Store(true)
	}
}

func redisBackplane(t *testing.T, addr, prefix string) *Backplane {
	t.Helper()
	c := goredis.NewClient(&goredis.Options{Addr: addr})
	t.Cleanup(func() { _ = c.Close() })
	return New(c, Options{Prefix: prefix})
}

func TestSilentSubscriptionIsReplaced(t *testing.T) {
	server := testRedis(t)
	prefix := server.prefix("gosx:silent")
	g := newGateway(t, server.addr)
	start := func(addr string) *node {
		h := hub.New("shared")
		if err := h.UseBackplane(redisBackplane(t, addr, prefix), hub.BackplaneOptions{Timeout: 500 * time.Millisecond}); err != nil {
			t.Fatal(err)
		}
		return serve(t, h)
	}
	a, b := start(server.addr), start(g.listener.Addr().String())
	cb := dial(t, b, "b")
	a.hub.Broadcast("before", 1)
	cb.expect(t, "before")
	g.silenceOpen()
	got := make(chan struct{})
	go func() {
		for m := range cb.text {
			if m.Event == "tick" {
				close(got)
				return
			}
		}
	}()
	deadline := time.After(20 * time.Second)
	for {
		a.hub.Broadcast("tick", 1)
		select {
		case <-got:
			return
		case <-deadline:
			t.Fatalf("b still receives nothing; degraded=%v", b.hub.BackplaneStatus().Degraded)
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func TestPublishHonoursTheDeadline(t *testing.T) {
	server := testRedis(t)
	g := newGateway(t, server.addr)
	b := redisBackplane(t, g.listener.Addr().String(), server.prefix("gosx:deadline"))
	if err := b.Publish(context.Background(), "h", hub.Envelope{Node: "n"}); err != nil {
		t.Fatal(err)
	}
	g.silenceOpen()
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_ = b.Publish(ctx, "h", hub.Envelope{Node: "n"})
	if d := time.Since(start); d > 1500*time.Millisecond {
		t.Fatalf("publish took %v with a 300ms deadline", d)
	}
}

// meter records the largest envelope published.
type meter struct {
	hub.Backplane
	largest *atomic.Int64
}

func (m meter) Publish(ctx context.Context, c string, e hub.Envelope) error {
	for {
		old := m.largest.Load()
		if int64(len(e.Data)) <= old || m.largest.CompareAndSwap(old, int64(len(e.Data))) {
			break
		}
	}
	return m.Backplane.Publish(ctx, c, e)
}

func TestLargeDocumentCrossesInBoundedEnvelopes(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		largest := &atomic.Int64{}
		var docs []*crdt.Doc
		setup := func(h *hub.Hub) {
			docs = append(docs, crdt.NewDoc())
			h.SyncDoc("board", docs[len(docs)-1])
		}
		backplane := f.backplane
		f.backplane = func() hub.Backplane { return meter{backplane(), largest} }
		startNode(t, f, setup)
		value := strings.Repeat("v", 200<<10)
		write := func(key string) {
			if err := docs[0].Put(crdt.Root, crdt.Prop(key), crdt.StringValue(value)); err != nil {
				t.Fatal(err)
			}
			if _, err := docs[0].Commit(key); err != nil {
				t.Fatal(err)
			}
		}
		for i := range 20 {
			write("early" + string(rune('a'+i)))
		}
		startNode(t, f, setup) // joins empty
		has := func(key string) bool { _, _, ok := docs[1].Lookup(crdt.Root, crdt.Prop(key)); return ok }
		// The race detector makes encoding this much history slow.
		wait := func(what string, keys ...string) {
			t.Helper()
			for begin := time.Now(); ; time.Sleep(50 * time.Millisecond) {
				var missing []string
				for _, key := range keys {
					if !has(key) {
						missing = append(missing, key)
					}
				}
				if len(missing) == 0 {
					return
				}
				if time.Since(begin) > time.Minute {
					t.Fatalf("%s: b lacks %v", what, missing)
				}
			}
		}
		wait("history", "earlya", "earlyt")
		for i := range 8 {
			if err := docs[0].Put(crdt.Root, crdt.Prop("burst"+string(rune('a'+i))), crdt.StringValue(value)); err != nil {
				t.Fatal(err)
			}
			if _, err := docs[0].Commit("burst"); err != nil {
				t.Fatal(err)
			}
		}
		wait("new changes", "burstd", "bursth")
		// 1 MiB of changes, base64 inside the sync message, plus its headers.
		if got := largest.Load(); got > 1600<<10 {
			t.Fatalf("largest envelope carries %d bytes", got)
		}
	})
}

type presencePayload struct {
	Revision      int `json:"revision"`
	Connected     int `json:"connected"`
	Collaborators []struct {
		Name string `json:"name"`
	} `json:"collaborators"`
}

// follow collects the presence and revision payloads a client receives.
func follow(c *client) func() []presencePayload {
	var mu sync.Mutex
	var all []presencePayload
	go func() {
		for m := range c.text {
			var p presencePayload
			if (m.Event == "presence" || m.Event == "board") && json.Unmarshal(m.Data, &p) == nil {
				mu.Lock()
				all = append(all, p)
				mu.Unlock()
			}
		}
	}()
	return func() []presencePayload {
		mu.Lock()
		defer mu.Unlock()
		return append([]presencePayload(nil), all...)
	}
}

func TestTrackerListsAndRevisionStayCurrent(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		for round := range 8 {
			var trackers []*presence.Tracker
			setup := func(h *hub.Hub) {
				trackers = append(trackers, presence.New(h, presence.Config{InitialRevision: 3}))
			}
			a, b := startNode(t, f, setup), startNode(t, f, setup)
			var clients [2]*client
			var wg sync.WaitGroup
			for i, n := range []*node{a, b} {
				wg.Add(1)
				go func() { defer wg.Done(); clients[i] = dial(t, n, []string{"Ann", "Bob"}[i]) }()
			}
			wg.Wait()
			seen := []func() []presencePayload{follow(clients[0]), follow(clients[1])}
			time.Sleep(100 * time.Millisecond)
			trackers[0].PublishRevision(5+round, "Ann", "")
			late := dial(t, b, "Cat")
			seen = append(seen, follow(late))
			time.Sleep(200 * time.Millisecond)
			for i, get := range seen {
				all := get()
				if len(all) == 0 {
					t.Fatalf("round %d client %d: no payload", round, i)
				}
				if last := all[len(all)-1]; last.Connected != 3 {
					t.Fatalf("round %d client %d: last list has %d", round, i, last.Connected)
				}
				high := 0
				for _, p := range all {
					if p.Revision < high {
						t.Fatalf("round %d client %d: revision went from %d to %d", round, i, high, p.Revision)
					}
					high = p.Revision
				}
				if i < 2 && high != 5+round {
					t.Fatalf("round %d client %d: revision %d", round, i, high)
				}
			}
			for _, n := range []*node{a, b} {
				_ = n.hub.Close(context.Background())
			}
		}
	})
}

func TestTrackerAddsNoIdentityWithoutABackplane(t *testing.T) {
	h := hub.New("solo")
	tracker := presence.New(h, presence.Config{})
	n := serve(t, h)
	dial(t, n, "Ann")
	eventually(t, "peer", func() bool { return len(tracker.ActivePeers()) == 1 })
	for _, info := range h.Presence().List() {
		if len(info.Meta) != 0 {
			t.Fatalf("Presence().List() carries %v", info.Meta)
		}
	}
}

// slow delays every publish.
type slow struct {
	hub.Backplane
	delay time.Duration
}

func (s slow) Publish(ctx context.Context, c string, e hub.Envelope) error {
	time.Sleep(s.delay)
	return s.Backplane.Publish(ctx, c, e)
}

func TestSlowLinkKeepsPresence(t *testing.T) {
	shared := hub.NewMemoryBackplane()
	a := hub.New("shared")
	if err := a.UseBackplane(slow{shared, 5 * time.Millisecond}, hub.BackplaneOptions{PresenceTTL: 600 * time.Millisecond}); err != nil {
		t.Fatal(err)
	}
	na := serve(t, a)
	dial(t, na, "a")
	b := startNode(t, fixture{backplane: func() hub.Backplane { return shared }}, nil)
	eventually(t, "presence", func() bool { return b.hub.Presence().Count() == 1 })
	for range 500 { // 2.5 s of sending
		a.Broadcast("tick", 1)
	}
	for start := time.Now(); time.Since(start) < 2*time.Second; time.Sleep(10 * time.Millisecond) {
		if b.hub.Presence().Count() != 1 {
			t.Fatalf("a's client dropped from b after %v", time.Since(start))
		}
	}
}

// hung answers nothing until the context ends.
type hung struct {
	hub.Backplane
	on *atomic.Bool
}

func (h hung) wait(ctx context.Context) error {
	if h.on.Load() {
		<-ctx.Done()
		return ctx.Err()
	}
	return nil
}
func (h hung) Publish(ctx context.Context, c string, e hub.Envelope) error {
	if err := h.wait(ctx); err != nil {
		return err
	}
	return h.Backplane.Publish(ctx, c, e)
}
func (h hung) PutPresence(ctx context.Context, c, n string, m []hub.ClientInfo, ttl time.Duration) error {
	if err := h.wait(ctx); err != nil {
		return err
	}
	return h.Backplane.PutPresence(ctx, c, n, m, ttl)
}
func (h hung) DeletePresence(ctx context.Context, c, n string) error {
	if err := h.wait(ctx); err != nil {
		return err
	}
	return h.Backplane.DeletePresence(ctx, c, n)
}

func TestCloseIsBoundedWhenTheBackplaneHangs(t *testing.T) {
	on := &atomic.Bool{}
	h := hub.New("shared")
	docs := make([]*crdt.Doc, 8)
	for i := range docs {
		docs[i] = crdt.NewDoc()
		h.SyncDoc(string(rune('a'+i)), docs[i])
	}
	if err := h.UseBackplane(hung{hub.NewMemoryBackplane(), on}, hub.BackplaneOptions{PresenceTTL: 300 * time.Millisecond, Timeout: 300 * time.Millisecond}); err != nil {
		t.Fatal(err)
	}
	on.Store(true)
	for i, d := range docs {
		put(t, d, "k", "k")
		h.Broadcast("tick", i)
	}
	time.Sleep(200 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	start := time.Now()
	if err := h.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 1200*time.Millisecond {
		t.Fatalf("Close took %v with a 300ms Timeout", d)
	}
}

// readOnly refuses writes but delivers publishes, as a full Redis does.
type readOnly struct {
	hub.Backplane
	on      *atomic.Bool
	reloads *atomic.Int64
}

var errFull = io.ErrShortWrite

func (r readOnly) Put(ctx context.Context, c string, e hub.Entry) error {
	if r.on.Load() {
		return errFull
	}
	return r.Backplane.Put(ctx, c, e)
}
func (r readOnly) PutPresence(ctx context.Context, c, n string, m []hub.ClientInfo, ttl time.Duration) error {
	if r.on.Load() {
		return errFull
	}
	return r.Backplane.PutPresence(ctx, c, n, m, ttl)
}
func (r readOnly) Entries(ctx context.Context, c string) ([]hub.Entry, error) {
	r.reloads.Add(1)
	return r.Backplane.Entries(ctx, c)
}

func TestRefusedWritesKeepBroadcasts(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		on, reloads, otherReloads := &atomic.Bool{}, &atomic.Int64{}, &atomic.Int64{}
		a := hub.New("shared")
		a.Latch("status")
		if err := a.UseBackplane(readOnly{f.backplane(), on, reloads}, hub.BackplaneOptions{PresenceTTL: 3 * time.Second}); err != nil {
			t.Fatal(err)
		}
		serve(t, a)
		b := hub.New("shared")
		if err := b.UseBackplane(readOnly{f.backplane(), &atomic.Bool{}, otherReloads}, hub.BackplaneOptions{PresenceTTL: 3 * time.Second}); err != nil {
			t.Fatal(err)
		}
		cb := dial(t, serve(t, b), "b")
		a.Broadcast("warm", 1)
		cb.expect(t, "warm")
		reloads.Store(0)
		otherReloads.Store(0)

		on.Store(true)
		a.SetState("k", "v")
		a.Broadcast("status", "latched")
		for i := range 100 {
			a.Broadcast("n", i)
			time.Sleep(2 * time.Millisecond)
		}
		a.Broadcast("done", 1)
		got := cb.drain(t, "done")
		if len(got) != 102 {
			t.Fatalf("b received %d of 102", len(got))
		}
		eventually(t, "state while the store refuses writes", func() bool { v, _ := b.GetState("k"); return v == "v" })
		if reloads.Load() > 2 || otherReloads.Load() > 2 {
			t.Fatalf("store reloads: a %d, b %d", reloads.Load(), otherReloads.Load())
		}
	})
}

func TestUnsyncedDocumentIsReleased(t *testing.T) {
	h := hub.New("shared")
	if err := h.UseBackplane(hub.NewMemoryBackplane(), hub.BackplaneOptions{PresenceTTL: 150 * time.Millisecond}); err != nil {
		t.Fatal(err)
	}
	serve(t, h)
	var freed []weak.Pointer[crdt.Doc]
	for i := range 20 {
		doc := crdt.NewDoc()
		name := "board" + string(rune('a'+i))
		h.SyncDoc(name, doc)
		put(t, doc, "k", "k")
		time.Sleep(10 * time.Millisecond)
		h.UnsyncDoc(name)
		freed = append(freed, weak.Make(doc))
	}
	eventually(t, "documents to be collected", func() bool {
		runtime.GC()
		for _, p := range freed {
			if p.Value() != nil {
				return false
			}
		}
		return true
	})
}

// stale holds one presence read until release closes.
type stale struct {
	hub.Backplane
	armed         *atomic.Bool
	read, release chan struct{}
}

func (s stale) Presence(ctx context.Context, c string) ([]hub.NodePresence, error) {
	out, err := s.Backplane.Presence(ctx, c)
	if s.armed.CompareAndSwap(true, false) {
		close(s.read)
		<-s.release
	}
	return out, err
}

func TestReloadDoesNotReviveADepartedNode(t *testing.T) {
	shared := hub.NewMemoryBackplane()
	a := startNode(t, fixture{backplane: func() hub.Backplane { return shared }}, nil)
	dial(t, a, "a")
	eventually(t, "stored presence", func() bool {
		nodes, _ := shared.Presence(context.Background(), "shared")
		return len(nodes) == 1 && len(nodes[0].Members) == 1
	})
	s := stale{shared, &atomic.Bool{}, make(chan struct{}), make(chan struct{})}
	s.armed.Store(true)
	b := hub.New("shared")
	started := make(chan error, 1)
	go func() { started <- b.UseBackplane(s, hub.BackplaneOptions{PresenceTTL: time.Minute}) }()
	<-s.read
	if err := a.hub.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // b handles a's leave
	close(s.release)
	if err := <-started; err != nil {
		t.Fatal(err)
	}
	defer b.Close(context.Background())
	if got := b.Presence().Count(); got != 0 {
		t.Fatalf("b lists %d clients of the departed node", got)
	}
}

func TestHubNamesWithBracesStaySeparate(t *testing.T) {
	server := testRedis(t)
	prefix := server.prefix("gosx:braces")
	start := func(name string) *hub.Hub {
		h := hub.New(name)
		h.Latch("status")
		if err := h.UseBackplane(redisBackplane(t, server.addr, prefix), hub.BackplaneOptions{}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = h.Close(context.Background()) })
		return h
	}
	a := start("doc:plans{2027}")
	a.Broadcast("status", "secret")
	a.SetState("k", "secret")
	b := redisBackplane(t, server.addr, prefix)
	eventually(t, "a's writes", func() bool {
		entries, err := b.Entries(context.Background(), "doc:plans{2027}")
		return err == nil && len(entries) == 2
	})
	if entries, err := b.Entries(context.Background(), "doc:plans(2027)"); err != nil || len(entries) != 0 {
		t.Fatalf("the other hub reads %d entries, %v", len(entries), err)
	}
}

func TestOversizedChangeStaysOnItsNode(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		largest := &atomic.Int64{}
		var docs []*crdt.Doc
		setup := func(h *hub.Hub) {
			docs = append(docs, crdt.NewDoc(), crdt.NewDoc())
			h.SyncDoc("big", docs[len(docs)-2])
			h.SyncDoc("small", docs[len(docs)-1])
		}
		backplane := f.backplane
		f.backplane = func() hub.Backplane { return meter{backplane(), largest} }
		a, _ := startNode(t, f, setup), startNode(t, f, setup)
		put(t, docs[0], "huge", strings.Repeat("v", 9<<20))
		put(t, docs[1], "k", "k")
		eventually(t, "the other document", func() bool { _, _, ok := docs[3].Lookup(crdt.Root, "k"); return ok })
		eventually(t, "the refusal to be counted", func() bool { return a.hub.BackplaneStatus().Dropped > 0 })
		if got := largest.Load(); got > 1600<<10 {
			t.Fatalf("published %d bytes", got)
		}
	})
}
