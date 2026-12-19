package crdt

import (
	"fmt"
	"sync"
	"testing"

	crdtsync "m31labs.dev/gosx/crdt/sync"
)

func appendSyncValue(t testing.TB, d *Doc, i int) [32]byte {
	t.Helper()
	if err := d.Put(Root, "k", StringValue(fmt.Sprint(i))); err != nil {
		t.Fatal(err)
	}
	hash, err := d.Commit("change")
	if err != nil {
		t.Fatal(err)
	}
	return [32]byte(hash)
}

func TestDeltaCursorHandlesReplayBloomReplacementAndPeerReuse(t *testing.T) {
	doc, peer := NewDoc(), crdtsync.NewState()
	first := appendSyncValue(t, doc, 0)
	read := func(d *Doc, s *crdtsync.State, want int) {
		t.Helper()
		buf, ok := d.GenerateSyncMessage(s)
		if !ok {
			t.Fatal("message missing")
		}
		msg, err := crdtsync.DecodeMessage(buf)
		if err != nil || len(msg.Changes) != want {
			t.Fatalf("got %d changes, want %d: %v", len(msg.Changes), want, err)
		}
	}
	read(doc, peer, 1)
	if _, ok := doc.GenerateSyncMessage(peer); ok {
		t.Fatal("idle peer received another message")
	}
	appendSyncValue(t, doc, 1)
	read(doc, peer, 1)
	read(doc, crdtsync.NewState(), 2)
	peer.MarkPeerNeed(first)
	read(doc, peer, 1)
	next := appendSyncValue(t, doc, 2)
	peer.MarkPeerBloom(crdtsync.NewBloomFilterForHashes([][32]byte{next}))
	read(doc, peer, 0)
	peer.MarkPeerBloom(nil)
	read(doc, peer, 1)
	other := NewDoc()
	appendSyncValue(t, other, 42)
	read(other, peer, 1)
	doc.changeChunks = nil
	appendSyncValue(t, doc, 3)
	read(doc, peer, 1)
}

func TestCompactHistoryPreservesStateAndReplaysForStaleCursor(t *testing.T) {
	doc, peer := NewDoc(), crdtsync.NewState()
	appendSyncValue(t, doc, 0)
	if _, ok, minCursor, cursor := doc.GenerateSyncMessageWithCursor(peer); !ok || minCursor != 0 || cursor != 1 {
		t.Fatalf("initial cursor range = [%d,%d), message=%v; want [0,1), true", minCursor, cursor, ok)
	}
	for i := 1; i < 5; i++ {
		appendSyncValue(t, doc, i)
	}

	if removed := doc.CompactHistory(2); removed != 3 {
		t.Fatalf("removed %d entries, want 3", removed)
	}
	minCursor, cursor := doc.HistoryCursor()
	if minCursor != 3 || cursor != 5 {
		t.Fatalf("history cursor range = [%d,%d), want [3,5)", minCursor, cursor)
	}
	if removed := doc.CompactHistory(2); removed != 0 {
		t.Fatalf("second compaction removed %d entries, want 0", removed)
	}

	// An old peer at cursor 1 is behind the compaction floor. A fresh state
	// is the hub's fallback path and must receive the full retained history.
	if minCursor == 0 || 1 >= minCursor {
		t.Fatalf("expected cursor 1 to predate floor %d", minCursor)
	}
	full, ok, fullMin, fullCursor := doc.GenerateSyncMessageWithCursor(crdtsync.NewState())
	if !ok || fullMin != minCursor || fullCursor != cursor {
		t.Fatalf("full message cursor range = [%d,%d), message=%v; want [%d,%d), true", fullMin, fullCursor, ok, minCursor, cursor)
	}
	decoded, err := crdtsync.DecodeMessage(full)
	if err != nil || len(decoded.Changes) != 2 {
		t.Fatalf("full message has %d changes, want 2: %v", len(decoded.Changes), err)
	}
	value, _, exists := doc.Lookup(Root, "k")
	if !exists || value.Str != "4" {
		t.Fatalf("compaction changed document value: got %q present=%v", value.Str, exists)
	}
}

func TestCompactHistoryConcurrentSyncAndAppend(t *testing.T) {
	doc := NewDoc()
	state := crdtsync.NewState()
	const writes = 80
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < writes; i++ {
			if err := doc.Put(Root, "k", StringValue(fmt.Sprint(i))); err != nil {
				t.Errorf("put %d: %v", i, err)
				return
			}
			if _, err := doc.Commit("change"); err != nil {
				t.Errorf("commit %d: %v", i, err)
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < writes; i++ {
			doc.CompactHistory(8)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < writes*2; i++ {
			if message, ok, _, _ := doc.GenerateSyncMessageWithCursor(state); ok {
				if _, err := crdtsync.DecodeMessage(message); err != nil {
					t.Errorf("decode generated message: %v", err)
					return
				}
			}
			doc.HistoryCursor()
		}
	}()
	wg.Wait()
	if _, err := doc.Commit("flush"); err != nil {
		t.Fatal(err)
	}
	doc.CompactHistory(8)
	if minCursor, cursor := doc.HistoryCursor(); cursor-minCursor > 8 {
		t.Fatalf("retained %d history entries, want at most 8", cursor-minCursor)
	}
	value, _, exists := doc.Lookup(Root, "k")
	if !exists || value.Str != fmt.Sprint(writes-1) {
		t.Fatalf("concurrent compaction changed document value: got %q present=%v", value.Str, exists)
	}
}

func BenchmarkIdlePeerFanout(b *testing.B) {
	for _, size := range []int{64, 1024, 4096} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			d := NewDoc()
			for i := 0; i < size; i++ {
				appendSyncValue(b, d, i)
			}
			peers := make([]*crdtsync.State, 8)
			for i := range peers {
				peers[i] = crdtsync.NewState()
				d.GenerateSyncMessage(peers[i])
			}
			b.ReportAllocs()
			for b.Loop() {
				for _, s := range peers {
					if _, ok := d.GenerateSyncMessage(s); ok {
						b.Fatal("idle peer received another message")
					}
				}
			}
		})
	}
}

func TestIdleDeltaDoesNotAllocate(t *testing.T) {
	d := NewDoc()
	appendSyncValue(t, d, 1)
	s := crdtsync.NewState()
	if _, ok := d.GenerateSyncMessage(s); !ok {
		t.Fatal("missing initial message")
	}
	allocs := testing.AllocsPerRun(100, func() {
		if _, ok := d.GenerateSyncMessage(s); ok {
			t.Fatal("unexpected idle message")
		}
	})
	if allocs != 0 {
		t.Fatalf("idle delta allocated %v times", allocs)
	}
}
