package sync_test

import (
	"errors"
	"testing"

	"m31labs.dev/gosx/crdt"
	crdtsync "m31labs.dev/gosx/crdt/sync"
)

func TestCursorExpiredBoundary(t *testing.T) {
	for _, test := range []struct {
		cursor, min uint64
		want        bool
	}{
		{cursor: 0, min: 0, want: false},
		{cursor: 3, min: 3, want: false},
		{cursor: 2, min: 3, want: true},
		{cursor: 9, min: 3, want: false},
	} {
		if got := crdtsync.CursorExpired(test.cursor, test.min); got != test.want {
			t.Errorf("CursorExpired(%d, %d) = %t, want %t", test.cursor, test.min, got, test.want)
		}
	}
}

func TestSnapshotRepairForExpiredCursor(t *testing.T) {
	doc := crdt.NewDoc()
	for i := 0; i < 3; i++ {
		if err := doc.Put(crdt.Root, crdt.Prop("value"), crdt.StringValue(string(rune('a'+i)))); err != nil {
			t.Fatal(err)
		}
		if _, err := doc.Save(); err != nil {
			t.Fatal(err)
		}
	}
	if removed := doc.CompactHistory(1); removed != 2 {
		t.Fatalf("CompactHistory removed %d, want 2", removed)
	}
	min, current := doc.HistoryCursor()
	if min != 2 || current != 3 {
		t.Fatalf("HistoryCursor = (%d, %d), want (2, 3)", min, current)
	}

	if err := doc.CheckHistoryCursor(1); !errors.Is(err, crdt.ErrCursorExpired) {
		t.Fatalf("CheckHistoryCursor(stale) = %v, want ErrCursorExpired", err)
	}
	if err := doc.CheckHistoryCursor(min); err != nil {
		t.Fatalf("CheckHistoryCursor(min retained) = %v, want nil", err)
	}

	if checkpoint, repair, err := doc.SnapshotRepair(min); err != nil || repair || checkpoint != nil {
		t.Fatalf("SnapshotRepair(valid) = (%d bytes, %t, %v), want (nil, false, nil)", len(checkpoint), repair, err)
	}
	checkpoint, repair, err := doc.SnapshotRepair(1)
	if err != nil {
		t.Fatal(err)
	}
	if !repair || len(checkpoint) == 0 {
		t.Fatalf("SnapshotRepair(stale) = (%d bytes, %t), want checkpoint and repair", len(checkpoint), repair)
	}
	repaired, err := crdt.Load(checkpoint)
	if err != nil {
		t.Fatalf("Load repair checkpoint: %v", err)
	}
	value, _, ok := repaired.Lookup(crdt.Root, crdt.Prop("value"))
	if !ok || value.Str != "c" {
		t.Fatalf("repaired value = (%q, %t), want c", value.Str, ok)
	}
}
