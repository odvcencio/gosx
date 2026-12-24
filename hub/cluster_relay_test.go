package hub

import (
	"fmt"
	"testing"
	"time"

	"m31labs.dev/gosx/crdt"
)

func TestCompactedHistoryIsReleasedFromRelayState(t *testing.T) {
	shared := NewMemoryBackplane()
	var docs []*crdt.Doc
	var hubs []*Hub
	for range 2 {
		h, doc := New("shared"), crdt.NewDoc()
		h.SyncDoc("board", doc)
		if err := h.UseBackplane(shared, BackplaneOptions{PresenceTTL: 300 * time.Millisecond}); err != nil {
			t.Fatal(err)
		}
		defer h.Close(t.Context())
		docs, hubs = append(docs, doc), append(hubs, h)
	}
	write := func(key string) {
		if err := docs[0].Put(crdt.Root, crdt.Prop(key), crdt.StringValue(key)); err != nil {
			t.Fatal(err)
		}
		if _, err := docs[0].Commit(key); err != nil {
			t.Fatal(err)
		}
	}
	wait := func(what string, done func() bool) {
		t.Helper()
		for end := time.Now().Add(30 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("timed out waiting for " + what)
			}
		}
	}
	arrived := func(key string) func() bool {
		return func() bool { _, _, ok := docs[1].Lookup(crdt.Root, crdt.Prop(key)); return ok }
	}
	for i := range 600 {
		write(fmt.Sprint("k", i))
	}
	wait("history", arrived("k599"))
	docs[0].CompactHistory(10)
	c := hubs[0].cluster.Load()
	wait("new relay state", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		r := c.relay["board"]
		return r != nil && r.floor >= 500
	})
	write("after")
	wait("a change made after compaction", arrived("after"))
}
