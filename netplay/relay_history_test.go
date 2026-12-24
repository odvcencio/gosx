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

// runWithArchive relays three seconds of a match over a perfect link, with room
// for the given number of frames in the archive.
func runWithArchive(t *testing.T, archive ReplayArchive, frames int64) *Relay[pad] {
	t.Helper()
	r := newBoundedRig(t, rigOpts{links: [2]NetConfig{{Seed: 7}, {Seed: 7}}}, RelayHistoryOptions{
		MaxArchiveBytes: frames * archiveFrameBytes,
		Archive:         archive,
	})
	r.run(3 * time.Second)
	return r.relay
}

// archiveFrameBytes is what the archive holds per frame: each player's input,
// both inputs together, and room for a checksum.
var archiveFrameBytes = int64(4*padCodec{}.Size() + 12)

func TestRelayHistoryReportsFailedWrite(t *testing.T) {
	const frames = 1000
	input := int64(padCodec{}.Size())
	for _, tc := range []struct {
		name string
		at   int64
	}{
		{"input", 0},
		{"confirmed pair", (2*frames + 2*50) * input},
		{"checksum", 4 * frames * input},
	} {
		t.Run(tc.name, func(t *testing.T) {
			relay := runWithArchive(t, &failingArchive{failWriteAt: tc.at}, frames)
			if err := relay.HistoryError(); !errors.Is(err, io.ErrShortWrite) {
				t.Fatalf("HistoryError = %v, want io.ErrShortWrite", err)
			}
			if rp := relay.Replay(); rp != nil {
				t.Errorf("Replay returned %d frames from a broken archive", rp.Frames)
			}
			var out bytes.Buffer
			if err := relay.WriteReplay(&out); !errors.Is(err, io.ErrShortWrite) || out.Len() != 0 {
				t.Errorf("WriteReplay = %v after %d bytes, want io.ErrShortWrite and none", err, out.Len())
			}
		})
	}
}

func TestRelayHistoryReportsFailedRead(t *testing.T) {
	export := map[string]func(*Relay[pad]) error{
		"Replay": func(r *Relay[pad]) error {
			if rp := r.Replay(); rp != nil {
				t.Errorf("Replay returned %d frames from a broken archive", rp.Frames)
			}
			return r.HistoryError()
		},
		"WriteReplay": func(r *Relay[pad]) error { return r.WriteReplay(io.Discard) },
	}
	for name, run := range export {
		t.Run(name, func(t *testing.T) {
			relay := runWithArchive(t, &failingArchive{failWriteAt: 1 << 40, failRead: true}, 1000)
			// The match itself plays from the hot window.
			if err := relay.HistoryError(); err != nil || relay.SimFrame() < 100 {
				t.Fatalf("before the export: HistoryError = %v at frame %d", err, relay.SimFrame())
			}
			if err := run(relay); !errors.Is(err, io.ErrUnexpectedEOF) {
				t.Fatalf("export = %v, want io.ErrUnexpectedEOF", err)
			}
			if err := relay.HistoryError(); !errors.Is(err, io.ErrUnexpectedEOF) {
				t.Fatalf("HistoryError = %v, want io.ErrUnexpectedEOF", err)
			}
		})
	}
}

func TestRelayHistoryReportsFullArchive(t *testing.T) {
	const frames = 300
	arch, err := NewMemoryReplayArchive(frames * archiveFrameBytes)
	if err != nil {
		t.Fatal(err)
	}
	slow := NetConfig{Seed: 7, Delay: [2]time.Duration{60 * time.Millisecond, 60 * time.Millisecond}}
	r := newBoundedRig(t, rigOpts{links: [2]NetConfig{{Seed: 7}, slow}}, RelayHistoryOptions{
		MaxArchiveBytes: frames * archiveFrameBytes,
		Archive:         arch,
	})
	r.specNet = NewLossyNet(NetConfig{Seed: 5})
	r.spec = NewSpectator(SpectatorConfig[pad]{Game: newFightGame(), Codec: padCodec{}, Transport: r.specNet.Endpoint(0)})
	r.relay.AddSpectator(r.specNet.Endpoint(1))
	r.run(15 * time.Second)

	if n := r.relay.Report().ConfirmedFrames; n != frames {
		t.Fatalf("%d confirmed frames, want the %d that fit", n, frames)
	}
	if r.relay.HistoryError() == nil {
		t.Error("the relay stopped at the end of its archive and HistoryError is nil")
	}
	// The match up to there was recorded without an error, so nobody loses it.
	rp := r.relay.Replay()
	if rp == nil || rp.Frames != frames {
		t.Fatalf("Replay = %+v, want %d frames", rp, frames)
	}
	if err := VerifyReplay(rp, [32]byte{}, func() Game[pad] { return newFightGame() }, padCodec{}); err != nil {
		t.Errorf("VerifyReplay: %v", err)
	}
	var out bytes.Buffer
	if err := r.relay.WriteReplay(&out); err != nil || !bytes.Equal(out.Bytes(), rp.Marshal()) {
		t.Errorf("WriteReplay = %v with %d bytes, want the %d bytes of Replay", err, out.Len(), len(rp.Marshal()))
	}
	if n := r.spec.Frame(); n != frames {
		t.Errorf("the spectator stopped at frame %d, want %d", n, frames)
	}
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
	link := NewLossyNet(NetConfig{})
	rc := RelayConfig[pad]{Identity: id, NewGame: func() Game[pad] { return newFightGame() }, Codec: padCodec{}, Peers: [2]Transport{link.Endpoint(0), link.Endpoint(1)}}
	if _, err := NewRelayWithHistory(rc, RelayHistoryOptions{MaxArchiveBytes: 1024, Archive: arch}); err != nil {
		t.Fatalf("a valid configuration is refused: %v", err)
	}
	if _, err := NewRelayWithHistory(rc, RelayHistoryOptions{HotFrames: 16, MaxArchiveBytes: 1024}); err == nil {
		t.Fatal("expected error when Archive is nil")
	}
	if _, err := NewRelayWithHistory(rc, RelayHistoryOptions{HotFrames: 1, MaxArchiveBytes: 1024, Archive: arch}); err == nil {
		t.Fatal("expected error when HotFrames does not cover relay window")
	}
}
