package encoding

import (
	"math"
	"testing"
)

func TestULEB128RoundTrip(t *testing.T) {
	values := []uint64{0, 1, 63, 127, 128, 255, 256, 16384, 1<<20 + 7, 1<<63 - 1}
	for _, value := range values {
		encoded := AppendULEB128(nil, value)
		decoded, n, err := ReadULEB128(encoded)
		if err != nil {
			t.Fatalf("read %d: %v", value, err)
		}
		if decoded != value {
			t.Fatalf("round trip mismatch for %d: got %d", value, decoded)
		}
		if n != len(encoded) {
			t.Fatalf("expected %d bytes consumed for %d, got %d", len(encoded), value, n)
		}
	}
}

func TestULEB128MaxUint64AndOverflow(t *testing.T) {
	encoded := AppendULEB128(nil, math.MaxUint64)
	decoded, n, err := ReadULEB128(encoded)
	if err != nil {
		t.Fatalf("read MaxUint64: %v", err)
	}
	if decoded != math.MaxUint64 || n != len(encoded) {
		t.Fatalf("MaxUint64 round trip: got %d (%d bytes), want %d (%d bytes)", decoded, n, uint64(math.MaxUint64), len(encoded))
	}

	// 2^64 needs a tenth byte with payload 2, which does not fit uint64.
	// Nine 0xff bytes sum to 2^63-1 in the low bits; a final payload of 2 sets bit 64.
	overflow := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02}
	if _, _, err := ReadULEB128(overflow); err == nil {
		t.Fatalf("expected overflow error for 2^64 encoding")
	}
	continued := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x81, 0x00}
	if _, _, err := ReadULEB128(continued); err == nil {
		t.Fatalf("expected overflow error for continued tenth byte")
	}
}
