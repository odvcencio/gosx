package replay_test

import (
	"testing"

	"m31labs.dev/gosx/game/replay"
	"m31labs.dev/gosx/room/mode"
	"m31labs.dev/gosx/sim/simcore"
)

func TestRecorderDoesNotEvictBelowMaxBytes(t *testing.T) {
	// Measure one full interval's closed-segment bytes on the first eviction check.
	g := newGame()
	probe := replay.NewRecorder(g, replay.Config{Interval: 4, MaxBytes: 1 << 20})
	in := map[string]simcore.Input{mode.PlayerID(0): {Data: []byte{1, 2, 3, 4}}}
	for i := 0; i < 5; i++ {
		probe.Tick(in)
	}
	oneSegBytes := probe.Bytes()
	if oneSegBytes <= 0 {
		t.Fatalf("unexpected segment byte count %d", oneSegBytes)
	}

	// Set MaxBytes above a single closed segment's byte size, below 2*oneSegBytes.
	// Before the double-counting fix in closeCurrent(), closing the first segment
	// left len(closed)==1 (spared), while closing a tiny second segment would see
	// total+cur > MaxBytes falsely; use 3 segments total where 2 closed <= MaxBytes
	// to verify total <= MaxBytes is never falsely evicted.
	g2 := newGame()
	maxBytes := oneSegBytes*2 + 256
	rec := replay.NewRecorder(g2, replay.Config{Interval: 4, MaxBytes: maxBytes})
	for i := 0; i < 9; i++ { // closes 2 segments (ticks 0..3 and 4..7), total closed < maxBytes < total+cur if double-counted
		rec.Tick(in)
	}
	if rec.Dropped() != 0 {
		t.Fatalf("Dropped() = %d, want 0 while closed bytes %d <= MaxBytes %d", rec.Dropped(), rec.Bytes(), maxBytes)
	}
}
