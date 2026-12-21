package sim

import "testing"

func BenchmarkSnapshotRingSlimPush(b *testing.B) {
	const capacity = 64
	data := make([]byte, 256)
	ring := newSnapshotRing(capacity)
	for i := range capacity {
		ring.Push(uint64(i), data)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ring.Push(uint64(capacity+i), data)
	}
}

func TestSnapshotRingPushReusesStorageWithoutAliasing(t *testing.T) {
	ring := newSnapshotRing(2)
	input := []byte{1, 2, 3}
	ring.Push(1, input)
	input[0] = 9
	stored, ok := ring.Get(1)
	if !ok || stored[0] != 1 {
		t.Fatalf("Push retained input alias: got %v, found %v", stored, ok)
	}
	stored[1] = 9
	storedAgain, ok := ring.Get(1)
	if !ok || storedAgain[1] != 2 {
		t.Fatalf("Get returned stored backing memory: got %v, found %v", storedAgain, ok)
	}

	ring.Push(2, []byte{4, 5, 6})
	backing := &ring.entries[0].data[0]
	ring.Push(3, input)
	input[0] = 7
	got, ok := ring.Get(3)
	if !ok || got[0] != 9 {
		t.Fatalf("reused slot aliases input: got %v, found %v", got, ok)
	}

	allocs := testing.AllocsPerRun(100, func() { ring.Push(4, input) })
	if allocs != 0 {
		t.Fatalf("steady-state Push allocations = %v, want 0", allocs)
	}
	if got := &ring.entries[0].data[0]; got != backing {
		t.Fatal("overwritten slot did not reuse its backing array")
	}
}
