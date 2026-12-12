package field

import "testing"

func TestQuantizeDecompressRoundTrip(t *testing.T) {
	f := FromFunc([3]int{16, 16, 16}, 1,
		AABB{Min: [3]float32{0, 0, 0}, Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{x} },
	)
	q := f.Quantize(QuantizeOptions{BitWidth: 8})
	if q.BitWidth != 8 {
		t.Errorf("bitwidth = %d, want 8", q.BitWidth)
	}
	if q.Resolution != f.Resolution {
		t.Errorf("resolution mismatch: %v vs %v", q.Resolution, f.Resolution)
	}
	if len(q.Mins) != 1 || len(q.Maxs) != 1 {
		t.Errorf("mins/maxs len: %d/%d, want 1/1", len(q.Mins), len(q.Maxs))
	}
	round := q.Decompress()
	if round.Resolution != f.Resolution {
		t.Fatalf("round-trip resolution mismatch")
	}
	for i := range round.Data {
		diff := round.Data[i] - f.Data[i]
		if diff < -0.01 || diff > 0.01 {
			t.Errorf("data[%d] err = %f", i, diff)
			break
		}
	}
}

func TestQuantizeWireSize(t *testing.T) {
	f := New([3]int{32, 32, 32}, 3, AABB{Max: [3]float32{1, 1, 1}})
	q := f.Quantize(QuantizeOptions{BitWidth: 6})
	want := 32 * 32 * 32 * 3 * 6 / 8
	if got := len(q.Packed); got != want {
		t.Errorf("packed size = %d, want %d", got, want)
	}
}

func TestDeltaEncodingRoundTrip(t *testing.T) {
	prev := FromFunc([3]int{8, 8, 8}, 1,
		AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{x} },
	)
	curr := FromFunc([3]int{8, 8, 8}, 1,
		AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{x + 0.01*y} },
	)
	q := curr.Quantize(QuantizeOptions{BitWidth: 8, DeltaAgainst: prev})
	if !q.IsDelta {
		t.Fatal("expected IsDelta == true")
	}
	round := ApplyDelta(prev, q)
	for i := range round.Data {
		diff := round.Data[i] - curr.Data[i]
		if diff < -0.01 || diff > 0.01 {
			t.Errorf("data[%d] err = %f", i, diff)
			break
		}
	}
}

func TestQuantizeAndDeltaValidationReturnsErrorsInsteadOfPanics(t *testing.T) {
	f := New([3]int{2, 2, 2}, 1, AABB{Max: [3]float32{1, 1, 1}})
	other := New([3]int{3, 2, 2}, 1, AABB{Max: [3]float32{1, 1, 1}})

	if got, err := f.QuantizeChecked(QuantizeOptions{BitWidth: 3}); err == nil || got != nil {
		t.Fatalf("QuantizeChecked invalid bit width = %#v, %v; want nil error", got, err)
	}
	if got, err := f.QuantizeChecked(QuantizeOptions{BitWidth: 8, DeltaAgainst: other}); err == nil || got != nil {
		t.Fatalf("QuantizeChecked shape mismatch = %#v, %v; want nil error", got, err)
	}
	if got := f.Quantize(QuantizeOptions{BitWidth: 3}); got != nil {
		t.Fatalf("Quantize invalid wrapper = %#v, want nil", got)
	}

	q := f.Quantize(QuantizeOptions{BitWidth: 8})
	if got, err := ApplyDeltaChecked(f, q); err == nil || got != nil {
		t.Fatalf("ApplyDeltaChecked non-delta = %#v, %v; want nil error", got, err)
	}
	if got, err := (&Quantized{Resolution: [3]int{1, 1, 1}, Components: 1, BitWidth: 8}).DecompressChecked(); err == nil || got != nil {
		t.Fatalf("DecompressChecked short payload = %#v, %v; want nil error", got, err)
	}
}

func TestWireSizeWithPreview(t *testing.T) {
	f := New([3]int{16, 16, 16}, 1, AABB{Max: [3]float32{1, 1, 1}})
	q := f.Quantize(QuantizeOptions{BitWidth: 8, PreviewBits: 4})
	if len(q.Preview) == 0 {
		t.Fatalf("expected non-empty preview, got %d bytes", len(q.Preview))
	}
	if q.PreviewBits != 4 {
		t.Errorf("PreviewBits = %d, want 4", q.PreviewBits)
	}
	want := len(q.Packed) + len(q.Preview)
	if got := q.WireSize(); got != want {
		t.Errorf("WireSize() = %d, want %d (Packed=%d + Preview=%d)",
			got, want, len(q.Packed), len(q.Preview))
	}
}

func appendULEBForTest(dst []byte, v uint64) []byte {
	for v >= 0x80 {
		dst = append(dst, byte(v)|0x80)
		v >>= 7
	}
	return append(dst, byte(v))
}

func TestDecompressCheckedRejectsOverflowingShape(t *testing.T) {
	q := &Quantized{
		Resolution: [3]int{1 << 21, 1 << 21, 1 << 21},
		Components: 1,
		BitWidth:   8,
		Mins:       []float32{0},
		Maxs:       []float32{1},
	}
	if got, err := q.DecompressChecked(); err == nil || got != nil {
		t.Fatalf("overflowing shape decompress = %#v, %v; want error before allocation", got, err)
	}

	// Same shape through the binary decoder.
	var wire []byte
	wire = append(wire, 0x01)
	for axis := 0; axis < 3; axis++ {
		wire = appendULEBForTest(wire, 1<<21)
	}
	wire = append(wire, 1)                   // components
	wire = append(wire, make([]byte, 24)...) // bounds
	wire = append(wire, 8, 0)                // bit width, flags
	wire = append(wire, make([]byte, 8)...)  // mins, maxs
	wire = appendULEBForTest(wire, 0)        // packed length
	if got, err := DecodeQuantized(wire); err == nil || got != nil {
		t.Fatalf("overflowing shape decode = %#v, %v; want error before allocation", got, err)
	}
}

func TestQuantizeCheckedWithExtraBackingData(t *testing.T) {
	f := &Field{Resolution: [3]int{1, 1, 1}, Components: 3, Data: []float32{1, 2, 3, 999}}
	q, err := f.QuantizeChecked(QuantizeOptions{BitWidth: 8})
	if err != nil {
		t.Fatalf("full quantize with extra backing: %v", err)
	}
	if len(q.Mins) != 3 {
		t.Fatalf("mins length = %d, want 3", len(q.Mins))
	}
	base := &Field{Resolution: [3]int{1, 1, 1}, Components: 3, Data: []float32{0, 0, 0}}
	q2, err := f.QuantizeChecked(QuantizeOptions{BitWidth: 8, DeltaAgainst: base})
	if err != nil {
		t.Fatalf("delta quantize with extra backing: %v", err)
	}
	out, err := ApplyDeltaChecked(base, q2)
	if err != nil {
		t.Fatalf("apply delta: %v", err)
	}
	for c := 0; c < 3; c++ {
		if out.Data[c] != f.Data[c] {
			t.Fatalf("delta component %d = %v, want %v", c, out.Data[c], f.Data[c])
		}
	}
}

func TestQuantizeRoundTripExtremeRanges(t *testing.T) {
	// Narrow span below the old 1e-12 floor must keep its maximum bin.
	f := &Field{Resolution: [3]int{2, 1, 1}, Components: 1, Data: []float32{0, 1e-14}}
	q := f.Quantize(QuantizeOptions{BitWidth: 8})
	got := q.Decompress()
	if got.Data[1] < 0.9e-14 || got.Data[1] > 1.1e-14 {
		t.Fatalf("narrow span max reconstructed as %v, want ~1e-14", got.Data[1])
	}
	if got.Data[0] != 0 {
		t.Fatalf("narrow span min reconstructed as %v, want 0", got.Data[0])
	}

	// Full float32 span overflows float32 subtraction; reconstruction of
	// both endpoints must stay finite.
	big := &Field{Resolution: [3]int{2, 1, 1}, Components: 1, Data: []float32{-3.4028235e38, 3.4028235e38}}
	q = big.Quantize(QuantizeOptions{BitWidth: 8})
	got = q.Decompress()
	for i, v := range got.Data {
		if v != v || float64(v) > 3.5e38 || float64(v) < -3.5e38 {
			t.Fatalf("extreme span data[%d] = %v, want finite endpoint", i, v)
		}
	}
	if got.Data[0] != big.Data[0] {
		t.Fatalf("extreme span min = %v, want %v", got.Data[0], big.Data[0])
	}
	if got.Data[1] < 0.99e38*3.4 {
		t.Fatalf("extreme span max = %v, want near %v", got.Data[1], big.Data[1])
	}
}
