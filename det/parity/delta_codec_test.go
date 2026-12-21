package parity

import (
	"bytes"
	"strings"
	"testing"
)

func TestDeltaCodecRoundTripAndNilStates(t *testing.T) {
	snapshots := [][]byte{
		[]byte("first state"),
		[]byte("first state!"),
		nil,
		[]byte{},
		[]byte("a much longer state"),
		[]byte("short"),
	}
	codec := NewDeltaCodec(3, 2)
	trace, err := codec.Encode(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	got, err := trace.Decode()
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(snapshots) {
		t.Fatalf("got %d snapshots, want %d", len(got), len(snapshots))
	}
	for i := range snapshots {
		if !bytes.Equal(got[i], snapshots[i]) || (got[i] == nil) != (snapshots[i] == nil) {
			t.Errorf("snapshot %d = %v (nil %t), want %v (nil %t)", i, got[i], got[i] == nil, snapshots[i], snapshots[i] == nil)
		}
	}
	for i, frame := range trace.Frames {
		wantKeyframe := i%codec.KeyframeInterval == 0
		if frame.Keyframe != wantKeyframe {
			t.Errorf("frame %d keyframe = %t, want %t", i, frame.Keyframe, wantKeyframe)
		}
		if frame.HasChecksum != (i%codec.ChecksumInterval == 0 || i == len(snapshots)-1) {
			t.Errorf("frame %d checksum flag = %t", i, frame.HasChecksum)
		}
	}
}

func TestDeltaCodecCompressionRatio(t *testing.T) {
	const stateSize = 4096
	snapshots := make([][]byte, 20)
	state := make([]byte, stateSize)
	for i := range state {
		state[i] = byte(i * 31)
	}
	for i := range snapshots {
		snapshots[i] = append([]byte(nil), state...)
		snapshots[i][i*101%stateSize] ^= byte(i + 1)
		state = snapshots[i]
	}
	trace, err := NewDeltaCodec(100, 4).Encode(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	encodedBytes := 0
	for _, frame := range trace.Frames {
		encodedBytes += len(frame.Data)
	}
	rawBytes := len(snapshots) * stateSize
	if encodedBytes*10 >= rawBytes {
		t.Fatalf("encoded %d bytes for %d raw bytes; want less than 10%%", encodedBytes, rawBytes)
	}
}

func TestDeltaTraceSeekAndReplay(t *testing.T) {
	snapshots := make([][]byte, 12)
	for i := range snapshots {
		snapshots[i] = []byte{byte(i), byte(i * 3), byte(255 - i)}
	}
	trace, err := NewDeltaCodec(4, 2).Encode(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	for i := range snapshots {
		got, err := trace.Seek(i)
		if err != nil {
			t.Fatalf("Seek(%d): %v", i, err)
		}
		if !bytes.Equal(got, snapshots[i]) {
			t.Errorf("Seek(%d) = %v, want %v", i, got, snapshots[i])
		}
	}
	replayed, err := trace.Replay(5, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(replayed) != 5 {
		t.Fatalf("Replay returned %d snapshots, want 5", len(replayed))
	}
	for i, state := range replayed {
		if !bytes.Equal(state, snapshots[i+5]) {
			t.Errorf("Replay snapshot %d = %v, want %v", i, state, snapshots[i+5])
		}
	}
	if _, err := trace.Seek(-1); err == nil {
		t.Fatal("Seek(-1) succeeded")
	}
	if _, err := trace.Replay(8, 13); err == nil {
		t.Fatal("out-of-range Replay succeeded")
	}
}

func TestDeltaTraceDetectsCorruption(t *testing.T) {
	snapshots := [][]byte{[]byte("base state"), []byte("base statE"), []byte("next state")}
	trace, err := NewDeltaCodec(10, 1).Encode(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	trace.Frames[1].Data[len(trace.Frames[1].Data)-1] ^= 1
	if _, err := trace.Decode(); err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("Decode error = %v, want checksum mismatch", err)
	}

	malformed := DeltaTrace{Frames: []DeltaFrame{
		{Keyframe: true, StateLen: 1, Data: []byte{1}},
		{StateLen: 1, Data: []byte{2, 0, 0}},
	}}
	if _, err := malformed.Decode(); err == nil {
		t.Fatal("Decode accepted a truncated delta run")
	}
}

func TestFirstDivergence(t *testing.T) {
	wantStates := [][]byte{[]byte("zero"), []byte("one"), []byte("two")}
	gotStates := [][]byte{[]byte("zero"), []byte("changed"), []byte("two")}
	want, err := NewDeltaCodec(2, 1).Encode(wantStates)
	if err != nil {
		t.Fatal(err)
	}
	got, err := NewDeltaCodec(2, 1).Encode(gotStates)
	if err != nil {
		t.Fatal(err)
	}
	divergence, err := FirstDivergence(want, got)
	if err != nil {
		t.Fatal(err)
	}
	if divergence == nil || divergence.Step != 1 || divergence.WantLen != 3 || divergence.GotLen != 3 {
		t.Fatalf("FirstDivergence = %#v, want first mismatch at step 1", divergence)
	}

	short, err := NewDeltaCodec(2, 1).Encode(wantStates[:2])
	if err != nil {
		t.Fatal(err)
	}
	divergence, err = FirstDivergence(want, short)
	if err != nil {
		t.Fatal(err)
	}
	if divergence == nil || divergence.Step != 2 || divergence.WantLen != 3 || divergence.GotLen != 2 {
		t.Fatalf("length FirstDivergence = %#v", divergence)
	}
	if same, err := FirstDivergence(want, want); err != nil || same != nil {
		t.Fatalf("identical traces: divergence = %#v, error = %v", same, err)
	}
}

func TestDeltaCodecRejectsInvalidIntervalsAndTraceCorruption(t *testing.T) {
	if _, err := (DeltaCodec{}).Encode(nil); err == nil {
		t.Fatal("Encode accepted a zero keyframe interval")
	}
	if _, err := NewDeltaCodec(1, -1).Encode(nil); err == nil {
		t.Fatal("Encode accepted a negative checksum interval")
	}
	trace, err := NewDeltaCodec(2, 1).Encode([][]byte{[]byte("a"), []byte("b")})
	if err != nil {
		t.Fatal(err)
	}
	trace.Frames[0].Checksum[0] ^= 1
	if _, err := FirstDivergence(trace, trace); err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("FirstDivergence error = %v, want checksum mismatch", err)
	}
}
