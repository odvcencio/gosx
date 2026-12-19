package netplay

import (
	"bytes"
	"testing"
	"time"
)

func TestRelayWriteReplayMatchesMarshalByteForByte(t *testing.T) {
	var id [32]byte
	id[0], id[31] = 0xaa, 0x55
	nc := NetConfig{Seed: 31, Delay: [2]time.Duration{20 * time.Millisecond, 20 * time.Millisecond}}
	opts := rigOpts{links: [2]NetConfig{nc, nc}, id: id}

	// Baseline (unbounded) relay.
	base := newRig(t, opts)
	base.run(4 * time.Second)
	want := base.relay.Replay().Marshal()
	var baseStream bytes.Buffer
	if err := base.relay.WriteReplay(&baseStream); err != nil {
		t.Fatalf("baseline WriteReplay: %v", err)
	}
	if !bytes.Equal(baseStream.Bytes(), want) {
		t.Fatalf("baseline WriteReplay bytes differ from Marshal: len %d vs %d", baseStream.Len(), len(want))
	}

	// Bounded archive relay.
	arch, err := NewMemoryReplayArchive(2 * 1024 * 1024)
	if err != nil {
		t.Fatal(err)
	}
	bounded := newBoundedRig(t, opts, RelayHistoryOptions{
		HotFrames:       0,
		MaxArchiveBytes: 2 * 1024 * 1024,
		Archive:         arch,
	})
	bounded.run(4 * time.Second)
	var boundedStream bytes.Buffer
	if err := bounded.relay.WriteReplay(&boundedStream); err != nil {
		t.Fatalf("bounded WriteReplay: %v", err)
	}
	if !bytes.Equal(boundedStream.Bytes(), want) {
		t.Fatalf("bounded WriteReplay bytes differ from baseline Marshal: len %d vs %d", boundedStream.Len(), len(want))
	}

	rp, err := UnmarshalReplay(boundedStream.Bytes())
	if err != nil {
		t.Fatalf("UnmarshalReplay: %v", err)
	}
	if err := VerifyReplay(rp, id, func() Game[pad] { return newFightGame() }, padCodec{}); err != nil {
		t.Fatalf("VerifyReplay on streamed replay: %v", err)
	}
}

func TestUnmarshalReplayRejectsTruncatedAndMalformedLengths(t *testing.T) {
	if _, err := UnmarshalReplay(nil); err == nil {
		t.Fatal("expected error for empty replay")
	}
	rp, _ := recordReplay(t)
	raw := rp.Marshal()
	if _, err := UnmarshalReplay(raw[:len(raw)-1]); err == nil {
		t.Fatal("expected error for truncated replay")
	}
	if _, err := UnmarshalReplay(raw[:20]); err == nil {
		t.Fatal("expected error for truncated header")
	}
}
