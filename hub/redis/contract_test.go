package redis

// One test per documented behaviour that no other test held in place.

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/hub"
)

type jsonRaw = json.RawMessage

func newClient(t *testing.T, addr string) *goredis.Client {
	c := goredis.NewClient(&goredis.Options{Addr: addr, MaxRetries: -1})
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func within(d time.Duration, ok func() bool) bool {
	for deadline := time.Now().Add(d); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return true
		}
	}
	return ok()
}

// hubOn joins a hub to b with a long presence lease, so no heartbeat helps.
func hubOn(t *testing.T, b hub.Backplane, setup func(*hub.Hub)) *node {
	t.Helper()
	h := hub.New("shared")
	if setup != nil {
		setup(h)
	}
	if err := h.UseBackplane(b, hub.BackplaneOptions{PresenceTTL: time.Hour}); err != nil {
		t.Fatal(err)
	}
	return serve(t, h)
}

func TestBehaveDefaultsReachOtherNodes(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		hubOn(t, f.backplane(), func(h *hub.Hub) {
			h.Latch("status")
			h.Broadcast("status", "ready")
			h.SetState("k", "v")
		})
		b := hubOn(t, f.backplane(), nil)
		if !within(2*time.Second, func() bool { v, _ := b.hub.GetState("k"); return v == "v" }) {
			t.Error("state set before UseBackplane never reached the other node")
		}
	})
}

func TestBehaveCloseRemovesPresenceAtOnce(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a, b := hubOn(t, f.backplane(), nil), hubOn(t, f.backplane(), nil)
		dial(t, a, "Alice")
		if !within(2*time.Second, func() bool { return b.hub.Presence().Count() == 1 }) {
			t.Fatal("Alice never appeared")
		}
		closed := a.hub.NodeID()
		_ = a.hub.Close(context.Background())
		if !within(2*time.Second, func() bool { return b.hub.Presence().Count() == 0 }) {
			t.Error("Alice is still listed 2 s after her node closed")
		}
		// The client leaving already empties the list. The entry itself must go
		// too, or every closed node stays stored until its lease ends.
		entries, err := f.backplane().Presence(context.Background(), "shared")
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Node == closed {
				t.Errorf("the closed node still has a presence entry: %+v", e)
			}
		}
	})
}

func TestBehaveUnknownFilterReachesNobody(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a := hubOn(t, f.backplane(), func(h *hub.Hub) {
			h.RegisterFilter("staff", func(*hub.Client, jsonRaw) bool { return false })
		})
		b := hubOn(t, f.backplane(), nil) // an older build without the filter
		cb := dial(t, b, "Bob")
		if err := a.hub.BroadcastFilter("secret", "s", "staff", nil); err != nil {
			t.Fatal(err)
		}
		a.hub.Broadcast("done", nil)
		for _, m := range cb.drain(t, "done") {
			if strings.HasPrefix(m, "secret") {
				t.Error("a client got a broadcast whose filter its node does not know")
			}
		}
	})
}

func TestBehaveOlderPutDoesNotReplace(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		b, ctx := f.backplane(), context.Background()
		put := func(stamp uint64, v string) {
			if err := b.Put(ctx, "c", hub.Entry{Kind: hub.EntryState, Key: "k", Value: []byte(v), Version: hub.Version{Stamp: stamp, Node: "n"}}); err != nil {
				t.Fatal(err)
			}
		}
		put(20, `"new"`)
		put(10, `"old"`)
		if e, err := b.Entries(ctx, "c"); err != nil || len(e) != 1 || string(e[0].Value) != `"new"` {
			t.Errorf("stored %v, %v", e, err)
		}
	})
}

func TestBehaveDroppedCountsFailedPublishes(t *testing.T) {
	shared := hub.NewMemoryBackplane()
	a := hubOn(t, shared, nil)
	shared.SetAvailable(false)
	for range 10 {
		a.hub.Broadcast("n", nil)
	}
	if !within(2*time.Second, func() bool { return a.hub.BackplaneStatus().Dropped >= 10 }) {
		t.Errorf("Dropped = %d after 10 lost broadcasts", a.hub.BackplaneStatus().Dropped)
	}
	shared.SetAvailable(true)
}

func TestBehaveStoreLossIsRewritten(t *testing.T) {
	server := testRedis(t)
	mini := server.needMini(t, "wipes the server")
	f := fixture{backplane: func() hub.Backplane { return New(newClient(t, server.addr), Options{Prefix: "p"}) }}
	h := hub.New("shared")
	h.SetState("k", "v")
	if err := h.UseBackplane(f.backplane(), hub.BackplaneOptions{PresenceTTL: testTTL}); err != nil {
		t.Fatal(err)
	}
	serve(t, h)
	stored := func() bool { e, _ := f.backplane().Entries(context.Background(), "shared"); return len(e) == 1 }
	if !within(2*time.Second, stored) {
		t.Fatal("never stored")
	}
	mini.Close() // a restart without persistence
	time.Sleep(300 * time.Millisecond)
	mini.FlushAll()
	if err := mini.Restart(); err != nil {
		t.Fatal(err)
	}
	if !within(5*time.Second, stored) {
		t.Error("the state never returned to the store")
	}
}

// loseOne loses the first envelope of one kind between nodes.
type loseOne struct {
	hub.Backplane
	kind hub.EnvelopeKind
	lost *bool
}

func (l loseOne) Publish(ctx context.Context, c string, e hub.Envelope) error {
	if e.Kind == l.kind && !*l.lost {
		*l.lost = true
		return nil
	}
	return l.Backplane.Publish(ctx, c, e)
}

func TestBehaveLostEnvelopeIsRepaired(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		lost := false
		b := hubOn(t, f.backplane(), nil)
		a := hubOn(t, loseOne{f.backplane(), hub.EnvelopeState, &lost}, nil)
		a.hub.SetState("k", "v")
		time.Sleep(50 * time.Millisecond)
		a.hub.Broadcast("next", nil) // shows the gap
		if !within(2*time.Second, func() bool { v, _ := b.hub.GetState("k"); return v == "v" }) {
			t.Error("a state change lost in transit was never repaired")
		}
	})
}

func TestBehaveSlowClockStillWinsLater(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a, b := hubOn(t, f.backplane(), nil), hubOn(t, f.backplane(), nil)
		ahead := uint64(time.Now().Add(time.Hour).UnixNano()) // a node whose clock runs fast
		env := hub.Envelope{Node: "fast", Seq: 1, Kind: hub.EnvelopeState, Key: "k", Data: []byte(`"first"`),
			Version: hub.Version{Stamp: ahead, Node: "fast"}}
		if err := f.backplane().Publish(context.Background(), "shared", env); err != nil {
			t.Fatal(err)
		}
		if !within(2*time.Second, func() bool {
			va, _ := a.hub.GetState("k")
			vb, _ := b.hub.GetState("k")
			return va == "first" && vb == "first"
		}) {
			t.Fatal("the first write never arrived")
		}
		b.hub.SetState("k", "second")
		if !within(2*time.Second, func() bool { v, _ := a.hub.GetState("k"); return v == "second" }) {
			v, _ := a.hub.GetState("k")
			t.Errorf("a later write lost to an earlier one: %v", v)
		}
	})
}

func TestBehaveMetaReachesOtherNodesBeforeTheHeartbeat(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		a, b := hubOn(t, f.backplane(), nil), hubOn(t, f.backplane(), nil)
		c := dial(t, a, "Alice")
		time.Sleep(100 * time.Millisecond)
		a.hub.SetPresenceMeta(c.id, map[string]string{"avatar": "a.png"})
		if !within(2*time.Second, func() bool {
			l := b.hub.Presence().List()
			return len(l) == 1 && strings.HasSuffix(l[0].Meta["avatar"], ".png")
		}) {
			t.Error("the metadata did not arrive within 2 s")
		}
	})
}
