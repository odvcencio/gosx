package crdt

import (
	"fmt"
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
