package scene

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/engine"
)

func TestCommandRingOpsRoundTrip(t *testing.T) {
	ring, err := NewCommandRing(8)
	if err != nil {
		t.Fatalf("NewCommandRing: %v", err)
	}

	mat4 := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		10.5, -2.25, 3.5, 1,
	}
	if !ring.WriteTransformMat4(101, mat4) {
		t.Fatal("WriteTransformMat4 failed")
	}
	if !ring.WriteTransformTRS(102, [3]float32{1, 2, 3}, [3]float32{0.1, 0.2, 0.3}, [3]float32{2, 2, 2}) {
		t.Fatal("WriteTransformTRS failed")
	}
	if !ring.WriteVisibilityMask(103, true, 0x04, 0xFF) {
		t.Fatal("WriteVisibilityMask failed")
	}
	if !ring.WriteVisibility(104, false, CommandRingFlagVisible|0x08) {
		t.Fatal("WriteVisibility failed")
	}
	if !ring.WriteScalar(105, 7, 0.75) {
		t.Fatal("WriteScalar failed")
	}
	if !ring.WriteScalars(106, 3, []float32{1, 0.5, 0.25, 0.9}) {
		t.Fatal("WriteScalars failed")
	}

	if ring.Len() != 6 {
		t.Fatalf("Len = %d, want 6", ring.Len())
	}

	var recs []CommandRingRecord
	drained := ring.Drain(func(rec *CommandRingRecord) bool {
		recs = append(recs, *rec)
		return true
	})
	if drained != 6 || ring.Len() != 0 {
		t.Fatalf("drained=%d len=%d", drained, ring.Len())
	}

	if recs[0].Op != CommandRingOpTransform || recs[0].EntityID != 101 || recs[0].Flags != CommandRingTransformMat4 || recs[0].Values != mat4 {
		t.Fatalf("rec[0] mismatch: %+v", recs[0])
	}
	if recs[1].Op != CommandRingOpTransform || recs[1].EntityID != 102 || recs[1].Flags != CommandRingTransformTRS || recs[1].Count != 9 {
		t.Fatalf("rec[1] mismatch: %+v", recs[1])
	}
	if recs[1].Values[0] != 1 || recs[1].Values[3] != 0.1 || recs[1].Values[8] != 2 {
		t.Fatalf("rec[1] TRS values mismatch: %v", recs[1].Values[:9])
	}
	if recs[2].Op != CommandRingOpVisibility || recs[2].EntityID != 103 || recs[2].Flags != (0x04|CommandRingFlagVisible) || recs[2].Count != 0xFF {
		t.Fatalf("rec[2] mismatch: %+v", recs[2])
	}
	if recs[3].Op != CommandRingOpVisibility || recs[3].EntityID != 104 || recs[3].Flags != 0x08 {
		t.Fatalf("rec[3] mismatch: %+v", recs[3])
	}
	if recs[4].Op != CommandRingOpScalar || recs[4].EntityID != 105 || recs[4].Flags != 7 || recs[4].Count != 1 || recs[4].Values[0] != 0.75 {
		t.Fatalf("rec[4] mismatch: %+v", recs[4])
	}
	if recs[5].Op != CommandRingOpScalar || recs[5].EntityID != 106 || recs[5].Flags != 3 || recs[5].Count != 4 || recs[5].Values[3] != 0.9 {
		t.Fatalf("rec[5] mismatch: %+v", recs[5])
	}

	// Verify Mat3, WriteRecord, PeekRecord, and early-stop Drain.
	mat3 := [9]float32{1, 0, 0, 0, 2, 0, 0, 0, 3}
	if !ring.WriteTransformMat3(201, mat3) {
		t.Fatal("WriteTransformMat3 failed")
	}
	if !ring.WriteRecord(&CommandRingRecord{Op: CommandRingOpScalar, EntityID: 202, Flags: 5, Count: 2, Values: [16]float32{4.5, 6.5}}) {
		t.Fatal("WriteRecord failed")
	}
	var peeked CommandRingRecord
	if !ring.PeekRecord(&peeked) || peeked.EntityID != 201 || peeked.Flags != CommandRingTransformMat3 || peeked.Values[4] != 2 {
		t.Fatalf("PeekRecord mismatch: %+v", peeked)
	}
	if ring.Len() != 2 {
		t.Fatalf("PeekRecord must not advance tail, len=%d", ring.Len())
	}
	var count int
	ring.Drain(func(rec *CommandRingRecord) bool {
		count++
		return false // stop after inspecting first without consuming it
	})
	if count != 1 || ring.Len() != 2 {
		t.Fatalf("early-stop Drain consumed unexpectedly: count=%d len=%d", count, ring.Len())
	}
}

func TestCommandRingValidationAndDeterminism(t *testing.T) {
	a, err := NewCommandRing(4)
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewCommandRing(4)
	if err != nil {
		t.Fatal(err)
	}

	nan := float32(math.NaN())
	inf := float32(math.Inf(1))
	if a.WriteScalar(1, 0, nan) || a.WriteScalar(1, 0, inf) {
		t.Fatal("expected non-finite scalar to be rejected")
	}
	var badMat [16]float32
	badMat[12] = nan
	if a.WriteTransformMat4(1, badMat) {
		t.Fatal("expected non-finite mat4 to be rejected")
	}
	if a.Dropped() != 0 {
		t.Fatalf("validation rejection must not increment dropped: %d", a.Dropped())
	}

	// Wrap around and verify deterministic bytes (zeroed unused payload words).
	for _, r := range []*CommandRing{a, b} {
		var m [16]float32
		for i := range m {
			m[i] = float32(i + 1)
		}
		r.WriteTransformMat4(1, m)
		r.WriteTransformMat4(2, m)
		var sink CommandRingRecord
		r.ReadRecord(&sink)
		r.ReadRecord(&sink)
		// Overwrite wrapped slots with smaller TRS/visibility records.
		r.WriteVisibility(3, true, 0)
		r.WriteScalar(4, 2, 1.5)
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatal("expected deterministic byte layout across equivalent command rings")
	}

	// Verify wire offsets directly for JS Uint32Array / Float32Array parity.
	raw := a.Bytes()
	if binary.LittleEndian.Uint32(raw[0:4]) != engine.RingMagic {
		t.Fatalf("bad magic word: 0x%x", binary.LittleEndian.Uint32(raw[0:4]))
	}
	if binary.LittleEndian.Uint32(raw[12:16]) != CommandRingRecordWords {
		t.Fatalf("bad stride word: %d", binary.LittleEndian.Uint32(raw[12:16]))
	}
	// Record at slot 2 starts at byte 64 + 2*80 = 224.
	slot2 := raw[224 : 224+CommandRingRecordBytes]
	if binary.LittleEndian.Uint32(slot2[0:4]) != uint32(CommandRingOpVisibility) || binary.LittleEndian.Uint32(slot2[4:8]) != 3 {
		t.Fatalf("unexpected slot 2 record header")
	}
}

func TestCommandRingZeroAlloc(t *testing.T) {
	ring, err := NewCommandRing(16)
	if err != nil {
		t.Fatal(err)
	}
	var mat [16]float32
	mat[0], mat[5], mat[10], mat[15] = 1, 1, 1, 1
	var dst CommandRingRecord
	allocs := testing.AllocsPerRun(1000, func() {
		if !ring.WriteTransformMat4(7, mat) {
			t.Fatal("write failed")
		}
		if !ring.ReadRecord(&dst) {
			t.Fatal("read failed")
		}
		if !ring.WriteVisibility(7, true, 1) {
			t.Fatal("visibility write failed")
		}
		if n := ring.Drain(func(r *CommandRingRecord) bool { return r.EntityID == 7 }); n != 1 {
			t.Fatalf("drain = %d, want 1", n)
		}
	})
	if allocs != 0 {
		t.Fatalf("AllocsPerRun = %v, want 0", allocs)
	}
}

func BenchmarkCommandRing10kEntities(b *testing.B) {
	const entityCount = 10000
	ring, err := NewCommandRing(entityCount)
	if err != nil {
		b.Fatal(err)
	}
	mat := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		1, 2, 3, 1,
	}
	var rec CommandRingRecord

	b.Run("TransformMat4WriteAndDrain", func(b *testing.B) {
		b.ReportAllocs()
		b.ReportMetric(float64(entityCount), "entities/op")
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			for id := uint32(1); id <= entityCount; id++ {
				mat[12] = float32(id) * 0.25
				if !ring.WriteTransformMat4(id, mat) {
					b.Fatal("ring full")
				}
			}
			for j := 0; j < entityCount; j++ {
				if !ring.ReadRecord(&rec) {
					b.Fatal("ring empty")
				}
			}
		}
	})

	b.Run("Mixed10kWriteAndDrain", func(b *testing.B) {
		b.ReportAllocs()
		b.ReportMetric(float64(entityCount), "entities/op")
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			for id := uint32(1); id <= entityCount; id++ {
				switch id % 3 {
				case 0:
					if !ring.WriteTransformTRS(id, [3]float32{float32(id), 1, 2}, [3]float32{0, 0.5, 0}, [3]float32{1, 1, 1}) {
						b.Fatal("ring full")
					}
				case 1:
					if !ring.WriteVisibility(id, (id&1) == 0, 1) {
						b.Fatal("ring full")
					}
				default:
					if !ring.WriteScalar(id, 2, float32(id)*0.01) {
						b.Fatal("ring full")
					}
				}
			}
			n := ring.Drain(func(r *CommandRingRecord) bool {
				return r.EntityID > 0
			})
			if n != entityCount {
				b.Fatalf("drained %d, want %d", n, entityCount)
			}
		}
	})
}
