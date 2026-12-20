package netplay

import (
	"bytes"
	"errors"
	"io"
	"testing"
	"time"
)

func newBoundedRig(t *testing.T, o rigOpts, history RelayHistoryOptions) *rig {
	t.Helper()
	r := &rig{t: t}
	r.script = randomInputs(o.links[0].Seed+77, 6000)
	rc := RelayConfig[pad]{Identity: o.id, NewGame: func() Game[pad] { return newFightGame() }, Codec: padCodec{}}
	for i := 0; i < 2; i++ {
		r.nets[i] = NewLossyNet(o.links[i])
		r.g[i] = newFightGame()
		r.g[i].faultFrames = o.faults[i]
		r.sums[i] = map[int64]uint64{}
		idx := i
		s, err := NewSession(Config[pad]{
			Game: r.g[idx], Codec: padCodec{}, Transport: r.nets[idx].Endpoint(0), LocalPlayer: idx,
			InputDelay: o.delay[idx], Relay: true, Identity: o.id,
			OnChecksum: func(f int64, c uint64) { r.sums[idx][f] = c },
		})
		if err != nil {
			t.Fatal(err)
		}
		r.s[idx] = s
		rc.Peers[idx] = r.nets[idx].Endpoint(1)
	}
	if o.relay != nil {
		o.relay(&rc)
	}
	rel, err := NewRelayWithHistory(rc, history)
	if err != nil {
		t.Fatal(err)
	}
	r.relay = rel
	return r
}

func TestRelayHistoryDifferentialMatchesBaselineAcrossWraps(t *testing.T) {
	var id [32]byte
	id[0], id[31] = 0x17, 0x71
	nc := NetConfig{Seed: 31, Delay: [2]time.Duration{25 * time.Millisecond, 25 * time.Millisecond}}
	opts := rigOpts{links: [2]NetConfig{nc, nc}, id: id}

	base := newRig(t, opts)
	base.run(6 * time.Second)
	want := base.relay.Replay()

	arch, err := NewMemoryReplayArchive(2 * 1024 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	bounded := newBoundedRig(t, opts, RelayHistoryOptions{
		HotFrames:       0, // auto-select minimum safe window
		MaxArchiveBytes: 2 * 1024 * 1024,
		Archive:         arch,
	})
	bounded.run(6 * time.Second)
	got := bounded.relay.Replay()

	if got.Frames < 200 {
		t.Fatalf("expected multiple ring wraps, got only %d frames", got.Frames)
	}
	if got.Frames != want.Frames || !bytes.Equal(got.Inputs, want.Inputs) {
		t.Fatalf("bounded replay diverged from baseline: frames %d vs %d, inputs len %d vs %d",
			got.Frames, want.Frames, len(got.Inputs), len(want.Inputs))
	}
	if !bytes.Equal(got.Marshal(), want.Marshal()) {
		t.Fatal("bounded v1 replay bytes differ from baseline")
	}
	if err := VerifyReplay(got, id, func() Game[pad] { return newFightGame() }, padCodec{}); err != nil {
		t.Fatalf("VerifyReplay failed: %v", err)
	}
}

func TestRelayHistoryDesyncRepairAndLateSpectator(t *testing.T) {
	var id [32]byte
	id[1] = 0x42
	nc := NetConfig{Seed: 99, Delay: [2]time.Duration{15 * time.Millisecond, 15 * time.Millisecond}}
	arch, err := NewMemoryReplayArchive(2 * 1024 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	opts := rigOpts{
		links:  [2]NetConfig{nc, nc},
		faults: [2][]int32{{180}, nil},
		id:     id,
	}
	r := newBoundedRig(t, opts, RelayHistoryOptions{
		HotFrames:       0,
		MaxArchiveBytes: 2 * 1024 * 1024,
		Archive:         arch,
	})
	r.run(5 * time.Second)
	if r.relay.Replay().Frames < 200 {
		t.Fatalf("match too short after desync repair: %d frames", r.relay.Replay().Frames)
	}
	if err := VerifyReplay(r.relay.Replay(), id, func() Game[pad] { return newFightGame() }, padCodec{}); err != nil {
		t.Fatalf("repaired bounded replay failed verification: %v", err)
	}
}

type failingArchive struct {
	failWriteAt int64
	failRead    bool
}

func (f *failingArchive) ReadAt(p []byte, off int64) (int, error) {
	if f.failRead {
		return 0, io.ErrUnexpectedEOF
	}
	return 0, io.EOF
}

func (f *failingArchive) WriteAt(p []byte, off int64) (int, error) {
	if off >= f.failWriteAt {
		return 0, io.ErrShortWrite
	}
	return len(p), nil
}

func TestMemoryReplayArchiveBoundsAndShortIO(t *testing.T) {
	if _, err := NewMemoryReplayArchive(-1); err == nil {
		t.Fatal("expected error for negative archive size")
	}
	arch, err := NewMemoryReplayArchive(8)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := arch.WriteAt([]byte("12345678"), 0); err != nil || n != 8 {
		t.Fatalf("WriteAt = %d, %v", n, err)
	}
	if _, err := arch.WriteAt([]byte("x"), 8); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("expected ErrShortWrite at capacity, got %v", err)
	}
	if _, err := arch.WriteAt([]byte("12"), 7); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("expected ErrShortWrite on partial overflow, got %v", err)
	}
	buf := make([]byte, 4)
	if n, err := arch.ReadAt(buf, 6); !errors.Is(err, io.EOF) || n != 2 {
		t.Fatalf("ReadAt = %d, %v; want 2, io.EOF", n, err)
	}
	if _, err := arch.ReadAt(buf, -1); err == nil {
		t.Fatal("expected error for negative ReadAt offset")
	}

	var id [32]byte
	rc := RelayConfig[pad]{Identity: id, NewGame: func() Game[pad] { return newFightGame() }, Codec: padCodec{}}
	if _, err := NewRelayWithHistory(rc, RelayHistoryOptions{HotFrames: 16, MaxArchiveBytes: 1024}); err == nil {
		t.Fatal("expected error when Archive is nil")
	}
	if _, err := NewRelayWithHistory(rc, RelayHistoryOptions{HotFrames: 1, MaxArchiveBytes: 1024, Archive: arch}); err == nil {
		t.Fatal("expected error when HotFrames does not cover relay window")
	}
}
