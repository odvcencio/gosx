package engine

import (
	"bytes"
	"encoding/binary"
	"runtime"
	"testing"
)

func TestRingHeaderAndLayout(t *testing.T) {
	ring, err := NewRing(5, 8)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	if RingHeaderBytes != 64 || RingHeaderBytes%4 != 0 {
		t.Fatalf("unexpected header alignment: %d", RingHeaderBytes)
	}
	wantLen := 64 + 5*8*4
	if len(ring.Bytes()) != wantLen {
		t.Fatalf("Bytes len = %d, want %d", len(ring.Bytes()), wantLen)
	}
	if got := string(ring.Bytes()[0:4]); got != "GSXR" {
		t.Fatalf("magic bytes = %q, want GSXR", got)
	}
	ring.SetFlags(0xCAFE)
	hdr := ring.Header()
	if hdr.Magic != RingMagic || hdr.Version != RingVersion || hdr.CapacityRecords != 5 || hdr.RecordWords != 8 || hdr.Flags != 0xCAFE {
		t.Fatalf("unexpected header: %+v", hdr)
	}
}

func TestRingWrapAroundAndDrop(t *testing.T) {
	ring, err := NewRing(3, 4)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	if !ring.IsEmpty() || ring.IsFull() || ring.Free() != 3 {
		t.Fatalf("unexpected initial state: empty=%v full=%v free=%d", ring.IsEmpty(), ring.IsFull(), ring.Free())
	}

	for i := uint32(1); i <= 3; i++ {
		if !ring.PushWords([]uint32{i, i * 10, i * 100}) {
			t.Fatalf("PushWords(%d) failed", i)
		}
	}
	if !ring.IsFull() || ring.Len() != 3 || ring.Free() != 0 {
		t.Fatalf("expected full ring: len=%d free=%d", ring.Len(), ring.Free())
	}
	if ring.PushWords([]uint32{99}) {
		t.Fatal("expected push to full ring to return false")
	}
	if ring.Dropped() != 1 {
		t.Fatalf("Dropped = %d, want 1", ring.Dropped())
	}

	var out [4]uint32
	for i := uint32(1); i <= 2; i++ {
		if !ring.PopWords(out[:]) {
			t.Fatalf("PopWords(%d) failed", i)
		}
		if out[0] != i || out[1] != i*10 || out[2] != i*100 || out[3] != 0 {
			t.Fatalf("PopWords(%d) = %v", i, out)
		}
	}

	// Drain remaining element (3) before running wrap cycles.
	if !ring.PopWords(out[:]) || out[0] != 3 {
		t.Fatalf("expected remaining element 3, got %v", out)
	}

	// Push across multiple wrap cycles with odd capacity (3).
	for cycle := uint32(10); cycle < 25; cycle++ {
		if !ring.PushWords([]uint32{cycle, cycle + 1, cycle + 2, cycle + 3}) {
			t.Fatalf("PushWords cycle %d failed", cycle)
		}
		if !ring.PopWords(out[:]) {
			t.Fatalf("PopWords cycle %d failed", cycle)
		}
		if out[0] != cycle || out[3] != cycle+3 {
			t.Fatalf("cycle %d got %v", cycle, out)
		}
	}

	if !ring.IsEmpty() || ring.PopWords(out[:]) {
		t.Fatal("expected empty ring after drain")
	}
}

func TestRingBytesAndOpenValidation(t *testing.T) {
	ring, err := NewRing(4, 4)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	src := make([]byte, 16)
	binary.LittleEndian.PutUint32(src[0:], 42)
	binary.LittleEndian.PutUint32(src[12:], 99)
	if !ring.PushBytes(src) {
		t.Fatal("PushBytes failed")
	}

	reopened, err := OpenRing(ring.Bytes())
	if err != nil {
		t.Fatalf("OpenRing: %v", err)
	}
	if reopened.Len() != 1 {
		t.Fatalf("reopened Len = %d, want 1", reopened.Len())
	}
	dst := make([]byte, 16)
	if !reopened.PopBytes(dst) || !bytes.Equal(dst, src) {
		t.Fatalf("PopBytes mismatch: got %v, want %v", dst, src)
	}
	if !ring.IsEmpty() {
		t.Fatal("expected shared backing buffer tail to advance")
	}

	bad := append([]byte(nil), ring.Bytes()...)
	bad[0] = 'X'
	if _, err := OpenRing(bad); err == nil {
		t.Fatal("expected bad magic error")
	}
	if _, err := NewRing(0, 4); err == nil {
		t.Fatal("expected zero capacity error")
	}
	if _, err := OpenRing(make([]byte, 63)); err == nil {
		t.Fatal("expected short buffer error")
	}
}

func TestRingZeroAlloc(t *testing.T) {
	ring, err := NewRing(64, 8)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	in := []uint32{1, 2, 3, 4, 5, 6, 7, 8}
	out := make([]uint32, 8)
	allocs := testing.AllocsPerRun(1000, func() {
		if !ring.PushWords(in) {
			t.Fatal("PushWords failed")
		}
		if !ring.PopWords(out) {
			t.Fatal("PopWords failed")
		}
	})
	if allocs != 0 {
		t.Fatalf("AllocsPerRun = %v, want 0", allocs)
	}
}

func BenchmarkRing10k(b *testing.B) {
	ring, err := NewRing(10000, 20)
	if err != nil {
		b.Fatal(err)
	}
	in := [20]uint32{1, 42, 0, 16, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}
	out := make([]uint32, 20)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for e := uint32(0); e < 10000; e++ {
			in[1] = e
			if !ring.PushWords(in[:]) {
				b.Fatal("push failed")
			}
		}
		for e := 0; e < 10000; e++ {
			if !ring.PopWords(out) {
				b.Fatal("pop failed")
			}
		}
	}
}

// A producer goroutine and a consumer goroutine share one ring. Run under
// -race this fails if Head or Tail is read or written without sync/atomic,
// because the slot bytes are only ordered by those two words.
func TestRingConcurrentProducerConsumer(t *testing.T) {
	const records = 20000
	ring, err := NewRing(8, 4)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	// Start deliberately full so at least one failed publication is
	// observable even if the producer and consumer otherwise stay in sync.
	for i := uint32(1); i <= ring.Capacity(); i++ {
		if !ring.PushWords([]uint32{i, ^i, i * 3, 7}) {
			t.Fatal("initial fill failed")
		}
	}
	if ring.PushWords([]uint32{0}) {
		t.Fatal("full ring accepted an extra record")
	}
	rejected := uint32(1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := ring.Capacity() + 1; i <= records; {
			if ring.PushWords([]uint32{i, ^i, i * 3, 7}) {
				i++
			} else {
				rejected++
				runtime.Gosched()
			}
		}
	}()
	dst := make([]uint32, 4)
	var lastDropped uint32
	for want := uint32(1); want <= records; {
		// Live counters are independent samples. Check exact totals only
		// after the last consumer and producer operations have completed.
		now := ring.Dropped()
		if now < lastDropped || ring.Len() > ring.Capacity() || ring.Free() > ring.Capacity() {
			t.Errorf("invalid live counters at record %d", want)
		}
		lastDropped = now
		if !ring.PopWords(dst) {
			runtime.Gosched()
			continue
		}
		if dst[0] != want || dst[1] != ^want || dst[2] != want*3 || dst[3] != 7 {
			t.Fatalf("record %d read as %v: torn or reordered", want, dst)
		}
		want++
	}
	<-done
	if got := ring.Dropped(); got != rejected {
		t.Errorf("dropped %d, producer rejected %d", got, rejected)
	}
	if !ring.IsEmpty() || ring.Free() != ring.Capacity() || ring.Head() != ring.Tail() {
		t.Fatalf("ring not empty after drain: len=%d", ring.Len())
	}
}

func TestRingRejectsUnalignedBacking(t *testing.T) {
	size, err := RingByteSize(2, 4)
	if err != nil {
		t.Fatal(err)
	}
	backing := make([]byte, size+8)
	// Find an offset in [1,3] that is not 4-byte aligned.
	off := 0
	for o := 1; o < 4; o++ {
		if !ringBufAligned(backing[o:]) {
			off = o
			break
		}
	}
	if off == 0 {
		t.Skip("allocator returned no unaligned offset")
	}
	if _, err := InitRing(backing[off:off+size], 2, 4); err == nil {
		t.Fatal("InitRing accepted an unaligned buffer")
	}
}

// TestRingByteSwappedConcurrentProducerConsumer exercises the
// big-endian (byte-swapped) cursor path on any host by flipping the
// native-order flag: concurrent producer/consumer must still deliver
// ordered payloads race-free, and header words must land in the
// little-endian wire format.
func TestRingByteSwappedConcurrentProducerConsumer(t *testing.T) {
	restore := nativeLittleEndian
	nativeLittleEndian = false
	defer func() { nativeLittleEndian = restore }()

	const records = 5000
	ring, err := NewRing(8, 4)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	// Header words written at init are little-endian on the wire.
	if got := binary.LittleEndian.Uint32(ring.buf[RingWordMagic*4:]); got != RingMagic {
		t.Fatalf("wire magic = %#x, want %#x", got, RingMagic)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := uint32(1); i <= records; {
			if ring.PushWords([]uint32{i, ^i, i * 3, 7}) {
				i++
			}
		}
	}()
	dst := make([]uint32, 4)
	for want := uint32(1); want <= records; {
		if !ring.PopWords(dst) {
			continue
		}
		if dst[0] != want || dst[1] != ^want || dst[2] != want*3 || dst[3] != 7 {
			t.Fatalf("record %d read as %v: torn or reordered", want, dst)
		}
		want++
	}
	<-done
	if !ring.IsEmpty() {
		t.Fatalf("ring not empty after drain: len=%d", ring.Len())
	}
	// Both cursors wrap to the same value after a full drain cycle.
	if h := ring.Header(); h.Head != h.Tail {
		t.Fatalf("head = %d, tail = %d after drain", h.Head, h.Tail)
	}
}
