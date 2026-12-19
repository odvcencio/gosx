package hub

import (
	"m31labs.dev/gosx/crdt"
	"testing"
)

func TestSyncDocReplacementAndUnsync(t *testing.T) {
	h := New("test")
	calls := 0
	watch := func() {
		binding := h.syncDocs[h.syncDocName["doc"]]
		cancel := binding.unsubscribe
		if cancel == nil {
			t.Fatal("missing document subscription")
		}
		binding.unsubscribe = func() { calls++; cancel() }
	}
	h.SyncDoc("doc", crdt.NewDoc())
	watch()
	h.SyncDoc("doc", crdt.NewDoc())
	if calls != 1 {
		t.Fatalf("replacement released %d subscriptions", calls)
	}
	watch()
	if !h.UnsyncDoc("doc") || h.UnsyncDoc("doc") {
		t.Fatal("expected exactly one removal")
	}
	if calls != 2 {
		t.Fatalf("released %d subscriptions", calls)
	}
}
