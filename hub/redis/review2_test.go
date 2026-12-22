package redis

// Regression tests from the reviews of behaviour across servers and of the
// documented contract.

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"m31labs.dev/gosx/crdt"
	crdtsync "m31labs.dev/gosx/crdt/sync"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/hub/presence"
)

func text(d *crdt.Doc, key string) string {
	v, _, _ := d.Lookup(crdt.Root, crdt.Prop(key))
	return v.Str
}

func loaded(t *testing.T, saved []byte) *crdt.Doc {
	t.Helper()
	d, err := crdt.Load(saved)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func saved(t *testing.T, keys ...string) []byte {
	t.Helper()
	d := crdt.NewDoc()
	for _, k := range keys {
		put(t, d, k, k)
	}
	data, err := d.Save()
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// Servers that follow the guide load the same bytes. Each then edits before it
// has heard of the other's edit.
func TestServersNeverShareAnActor(t *testing.T) {
	data := saved(t, "base")
	for _, late := range []bool{false, true} { // SyncDoc before and after UseBackplane
		shared := hub.NewMemoryBackplane()
		docs := []*crdt.Doc{loaded(t, data), loaded(t, data)}
		for _, doc := range docs {
			h := hub.New("shared")
			if !late {
				h.SyncDoc("board", doc)
			}
			if err := h.UseBackplane(shared, hub.BackplaneOptions{PresenceTTL: testTTL}); err != nil {
				t.Fatal(err)
			}
			if late {
				h.SyncDoc("board", doc)
			}
			t.Cleanup(func() { _ = h.Close(context.Background()) })
		}
		shared.SetAvailable(false)
		put(t, docs[0], "owner", "from a")
		put(t, docs[1], "owner", "from b")
		put(t, docs[0], "a", "1")
		put(t, docs[1], "b", "1")
		shared.SetAvailable(true)
		eventually(t, "both documents to agree", func() bool {
			return text(docs[0], "b") == "1" && text(docs[1], "a") == "1" && text(docs[0], "owner") == text(docs[1], "owner")
		})
	}
}

// A server starts from a saved document whose Bloom filter wrongly claims the
// two edits the others have made since.
func TestBloomFalsePositivesDoNotStallSync(t *testing.T) {
	var data []byte
	var ahead *crdt.Doc
	for try := 0; ahead == nil; try++ {
		if try == 200000 {
			t.Fatal("no false positive found")
		}
		data = saved(t, "base")
		base := loaded(t, data)
		msg, _ := base.GenerateSyncMessage(crdtsync.NewState())
		m, err := crdtsync.DecodeMessage(msg)
		if err != nil {
			t.Fatal(err)
		}
		other, err := base.Fork()
		if err != nil {
			t.Fatal(err)
		}
		var hashes []crdt.ChangeHash
		for i := range 3 {
			if err := other.Put(crdt.Root, crdt.Prop(fmt.Sprint("k", i)), crdt.StringValue("v")); err != nil {
				t.Fatal(err)
			}
			h, err := other.Commit("k")
			if err != nil {
				t.Fatal(err)
			}
			hashes = append(hashes, h)
			if i < 2 && !m.Bloom.MaybeContains([32]byte(h)) {
				break
			}
		}
		if len(hashes) == 3 && !m.Bloom.MaybeContains([32]byte(hashes[2])) {
			ahead = other
		}
	}
	eachBackplane(t, func(t *testing.T, f fixture) {
		docs := []*crdt.Doc{loaded(t, data), loaded(t, data)}
		full, err := ahead.Save()
		if err != nil {
			t.Fatal(err)
		}
		docs[1] = loaded(t, full)
		for _, doc := range []*crdt.Doc{docs[1], docs[0]} {
			startNode(t, f, func(h *hub.Hub) { h.SyncDoc("board", doc) })
		}
		eventually(t, "the older server to catch up", func() bool { return text(docs[0], "k2") == "v" })
	})
}

func TestStartingDefaultNeverReplacesTheRunningValue(t *testing.T) {
	eachBackplane(t, func(t *testing.T, f fixture) {
		start := func(value string) *hub.Hub {
			h := hub.New("shared")
			h.Latch("status")
			h.Broadcast("status", value)
			h.SetState("k", value)
			if err := h.UseBackplane(f.backplane(), hub.BackplaneOptions{PresenceTTL: testTTL}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = h.Close(context.Background()) })
			return h
		}
		first := start("first")
		watcher := dial(t, serve(t, first), "w")
		for i := range 12 {
			later := start(fmt.Sprint("later", i))
			eventually(t, "the later server to adopt the value", func() bool { v, _ := later.GetState("k"); return v == "first" })
		}
		time.Sleep(100 * time.Millisecond)
		if v, _ := first.GetState("k"); v != "first" {
			t.Fatalf("the running server now reads %v", v)
		}
		first.Broadcast("done", 1)
		for _, m := range watcher.drain(t, "done") {
			if strings.Contains(m, "later") {
				t.Fatalf("a client of the running server received %s", m)
			}
		}
	})
}

func keys(t *testing.T, c *goredis.Client, pattern string) []string {
	t.Helper()
	found, err := c.Keys(context.Background(), pattern).Result()
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func TestStoredValuesExpireAfterTheHubIsGone(t *testing.T) {
	server := testRedis(t)
	prefix := server.prefix("gosx:ttl")
	c := goredis.NewClient(&goredis.Options{Addr: server.addr})
	defer c.Close()
	h := hub.New("match-1")
	h.SetState("round", 2)
	if err := h.UseBackplane(New(c, Options{Prefix: prefix}), hub.BackplaneOptions{PresenceTTL: testTTL}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the stored value", func() bool { return len(keys(t, c, prefix+":*values")) == 1 })
	if err := h.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, key := range keys(t, c, prefix+":*") {
		ttl, err := c.PTTL(context.Background(), key).Result()
		if err != nil || (strings.HasSuffix(key, "values") || strings.HasSuffix(key, "versions")) && ttl <= 0 {
			t.Errorf("%s has TTL %v", key, ttl)
		}
	}
}

func TestEvictedValueIsWrittenBack(t *testing.T) {
	server := testRedis(t)
	prefix := server.prefix("gosx:evict")
	b := redisBackplane(t, server.addr, prefix)
	ctx := context.Background()
	entry := hub.Entry{Kind: hub.EntryState, Key: "k", Value: []byte(`"v"`), Version: hub.Version{Stamp: 5, Node: "n"}}
	if err := b.Put(ctx, "h", entry); err != nil {
		t.Fatal(err)
	}
	c := goredis.NewClient(&goredis.Options{Addr: server.addr})
	defer c.Close()
	for _, key := range keys(t, c, prefix+":*values") {
		c.Del(ctx, key)
	}
	if err := b.Put(ctx, "h", entry); err != nil {
		t.Fatal(err)
	}
	if got, err := b.Entries(ctx, "h"); err != nil || len(got) != 1 {
		t.Fatalf("after the write: %d entries, %v", len(got), err)
	}
}

// Redis disconnects a subscriber whose pending output passes a limit, so large
// payloads must not travel on the channel.
func TestLargeMessagesStayOffPubSub(t *testing.T) {
	server := testRedis(t)
	prefix := server.prefix("gosx:big")
	raw := goredis.NewClient(&goredis.Options{Addr: server.addr})
	defer raw.Close()
	sub := raw.Subscribe(context.Background(), prefix+":hub:{shared}:events")
	defer sub.Close()
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}
	var largest atomic.Int64
	go func() {
		for m := range sub.Channel() {
			largest.Store(max(largest.Load(), int64(len(m.Payload))))
		}
	}()
	data := crdt.NewDoc()
	for i := range 4 {
		put(t, data, fmt.Sprint("e", i), strings.Repeat("v", 200<<10))
	}
	var docs []*crdt.Doc
	start := func(doc *crdt.Doc) *node {
		docs = append(docs, doc)
		h := hub.New("shared")
		h.SyncDoc("board", doc)
		if err := h.UseBackplane(redisBackplane(t, server.addr, prefix), hub.BackplaneOptions{PresenceTTL: testTTL}); err != nil {
			t.Fatal(err)
		}
		return serve(t, h)
	}
	a := start(data)
	b := start(crdt.NewDoc())
	cb := dial(t, b, "b")
	a.hub.Broadcast("big", strings.Repeat("x", 700<<10))
	cb.expect(t, "big")
	eventually(t, "the history", func() bool { return text(docs[1], "e3") != "" })
	time.Sleep(100 * time.Millisecond)
	if got := largest.Load(); got > 300<<10 {
		t.Fatalf("a channel message of %d bytes", got)
	}
}

func TestTrackerKeepsMetadataTheAppSet(t *testing.T) {
	var h *hub.Hub
	n := startNode(t, fixture{backplane: func() hub.Backplane { return hub.NewMemoryBackplane() }}, func(x *hub.Hub) {
		h = x
		presence.New(x, presence.Config{})
	})
	c := dial(t, n, "Ann")
	time.Sleep(50 * time.Millisecond)
	h.SetPresenceMeta(c.id, map[string]string{"avatar": "a.png"})
	data, _ := json.Marshal(map[string]string{"shot": "s2"})
	if err := c.conn.WriteJSON(hub.Message{Event: "focus", Data: data}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the focus beside the avatar", func() bool {
		l := h.Presence().List()
		return len(l) == 1 && l[0].Meta["shot"] == "s2" && l[0].Meta["avatar"] == "a.png"
	})
}
