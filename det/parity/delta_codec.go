package parity

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
)

// DeltaCodec controls how snapshots are stored in a DeltaTrace. A keyframe is
// stored every KeyframeInterval snapshots. When ChecksumInterval is positive,
// SHA-256 checksums are stored every ChecksumInterval snapshots and on the
// final snapshot. A zero checksum interval disables checksums.
type DeltaCodec struct {
	KeyframeInterval int
	ChecksumInterval int
}

// NewDeltaCodec returns a codec configured with the supplied intervals.
func NewDeltaCodec(keyframeInterval, checksumInterval int) DeltaCodec {
	return DeltaCodec{
		KeyframeInterval: keyframeInterval,
		ChecksumInterval: checksumInterval,
	}
}

// DeltaFrame stores either a complete keyframe or a run-length-encoded XOR
// delta from the previous state. Data and state lengths are in bytes.
type DeltaFrame struct {
	Keyframe    bool
	StateLen    int
	NilState    bool
	Data        []byte
	Checksum    Hash
	HasChecksum bool
}

// DeltaTrace is an ordered series of opaque state snapshots encoded as
// keyframes and deltas. Frames is exposed so traces can be persisted or
// inspected; Decode, Seek, and Replay validate all checksums they encounter.
type DeltaTrace struct {
	KeyframeInterval int
	Frames           []DeltaFrame
}

// Encode stores snapshots using this codec. The input and output do not share
// mutable snapshot storage. KeyframeInterval must be positive and
// ChecksumInterval must not be negative.
func (c DeltaCodec) Encode(snapshots [][]byte) (DeltaTrace, error) {
	if c.KeyframeInterval <= 0 {
		return DeltaTrace{}, fmt.Errorf("parity: keyframe interval must be positive, got %d", c.KeyframeInterval)
	}
	if c.ChecksumInterval < 0 {
		return DeltaTrace{}, fmt.Errorf("parity: checksum interval must not be negative, got %d", c.ChecksumInterval)
	}

	trace := DeltaTrace{
		KeyframeInterval: c.KeyframeInterval,
		Frames:           make([]DeltaFrame, len(snapshots)),
	}
	var previous []byte
	for i, snapshot := range snapshots {
		frame := DeltaFrame{
			Keyframe: i%c.KeyframeInterval == 0,
			StateLen: len(snapshot),
			NilState: snapshot == nil,
		}
		if frame.Keyframe {
			frame.Data = cloneState(snapshot)
		} else {
			xor := make([]byte, len(snapshot))
			for j, value := range snapshot {
				if j < len(previous) {
					xor[j] = value ^ previous[j]
				} else {
					xor[j] = value
				}
			}
			frame.Data = encodeXORRuns(xor)
		}
		if c.ChecksumInterval > 0 && (i%c.ChecksumInterval == 0 || i == len(snapshots)-1) {
			frame.Checksum = Hash(sha256.Sum256(snapshot))
			frame.HasChecksum = true
		}
		trace.Frames[i] = frame
		previous = snapshot
	}
	return trace, nil
}

// Len returns the number of snapshots in the trace.
func (t DeltaTrace) Len() int { return len(t.Frames) }

// Decode reconstructs every state snapshot in order.
func (t DeltaTrace) Decode() ([][]byte, error) {
	return t.Replay(0, len(t.Frames))
}

// Seek reconstructs the snapshot at step, starting at its nearest preceding
// keyframe. Step is zero-based.
func (t DeltaTrace) Seek(step int) ([]byte, error) {
	if step < 0 || step >= len(t.Frames) {
		return nil, fmt.Errorf("parity: delta step %d out of range [0,%d)", step, len(t.Frames))
	}
	states, err := t.Replay(step, step+1)
	if err != nil {
		return nil, err
	}
	return states[0], nil
}

// Replay reconstructs snapshots in the half-open range [start, end). It seeks
// to the nearest keyframe at or before start and checks checksums along the
// replay path. An empty range is valid.
func (t DeltaTrace) Replay(start, end int) ([][]byte, error) {
	if start < 0 || end < start || end > len(t.Frames) {
		return nil, fmt.Errorf("parity: invalid delta replay range [%d,%d) for %d frames", start, end, len(t.Frames))
	}
	if start == end {
		return [][]byte{}, nil
	}

	keyframe := start
	for keyframe >= 0 && !t.Frames[keyframe].Keyframe {
		keyframe--
	}
	if keyframe < 0 {
		return nil, fmt.Errorf("parity: no keyframe precedes delta step %d", start)
	}

	state, err := decodeKeyframe(t.Frames[keyframe], keyframe)
	if err != nil {
		return nil, err
	}
	states := make([][]byte, 0, end-start)
	if keyframe >= start {
		states = append(states, cloneState(state))
	}
	for i := keyframe + 1; i < end; i++ {
		frame := t.Frames[i]
		if frame.Keyframe {
			state, err = decodeKeyframe(frame, i)
		} else {
			state, err = decodeDelta(frame, state, i)
		}
		if err != nil {
			return nil, err
		}
		if i >= start {
			states = append(states, cloneState(state))
		}
	}
	return states, nil
}

func decodeKeyframe(frame DeltaFrame, index int) ([]byte, error) {
	if frame.StateLen < 0 || len(frame.Data) != frame.StateLen {
		return nil, fmt.Errorf("parity: invalid keyframe at step %d: data length %d, state length %d", index, len(frame.Data), frame.StateLen)
	}
	if frame.NilState && frame.StateLen != 0 {
		return nil, fmt.Errorf("parity: invalid nil keyframe at step %d with length %d", index, frame.StateLen)
	}
	state := cloneState(frame.Data)
	if frame.NilState {
		state = nil
	} else if state == nil {
		state = []byte{}
	}
	if err := checkStateChecksum(frame, state, index); err != nil {
		return nil, err
	}
	return state, nil
}

func decodeDelta(frame DeltaFrame, previous []byte, index int) ([]byte, error) {
	if frame.StateLen < 0 {
		return nil, fmt.Errorf("parity: invalid negative state length at step %d", index)
	}
	if frame.NilState && frame.StateLen != 0 {
		return nil, fmt.Errorf("parity: invalid nil delta at step %d with length %d", index, frame.StateLen)
	}
	xor, err := decodeXORRuns(frame.Data, frame.StateLen)
	if err != nil {
		return nil, fmt.Errorf("parity: invalid delta at step %d: %w", index, err)
	}
	state := make([]byte, frame.StateLen)
	for i, value := range xor {
		if i < len(previous) {
			state[i] = value ^ previous[i]
		} else {
			state[i] = value
		}
	}
	if frame.NilState {
		state = nil
	}
	if err := checkStateChecksum(frame, state, index); err != nil {
		return nil, err
	}
	return state, nil
}

func checkStateChecksum(frame DeltaFrame, state []byte, index int) error {
	if frame.HasChecksum && frame.Checksum != Hash(sha256.Sum256(state)) {
		return fmt.Errorf("parity: checksum mismatch at delta step %d", index)
	}
	return nil
}

func cloneState(state []byte) []byte {
	if state == nil {
		return nil
	}
	return append([]byte{}, state...)
}

// encodeXORRuns emits deterministic zero-run/literal-run records. Each record
// is a one-byte tag followed by a little-endian uint32 length; literal records
// then contain that many bytes. Runs are split if their length exceeds uint32.
func encodeXORRuns(data []byte) []byte {
	out := make([]byte, 0, len(data))
	for pos := 0; pos < len(data); {
		zero := data[pos] == 0
		end := pos + 1
		for end < len(data) && (data[end] == 0) == zero {
			end++
		}
		for pos < end {
			runLen := end - pos
			if uint64(runLen) > uint64(^uint32(0)) {
				runLen = int(^uint32(0))
			}
			if zero {
				out = appendRunHeader(out, 0, uint32(runLen))
			} else {
				out = appendRunHeader(out, 1, uint32(runLen))
				out = append(out, data[pos:pos+runLen]...)
			}
			pos += runLen
		}
	}
	return out
}

func appendRunHeader(dst []byte, tag byte, length uint32) []byte {
	dst = append(dst, tag, 0, 0, 0, 0)
	binary.LittleEndian.PutUint32(dst[len(dst)-4:], length)
	return dst
}

func decodeXORRuns(encoded []byte, outputLen int) ([]byte, error) {
	if outputLen < 0 {
		return nil, fmt.Errorf("negative output length %d", outputLen)
	}
	out := make([]byte, outputLen)
	inputPos, outputPos := 0, 0
	for inputPos < len(encoded) {
		if len(encoded)-inputPos < 5 {
			return nil, fmt.Errorf("truncated run header")
		}
		tag := encoded[inputPos]
		runLen := uint64(binary.LittleEndian.Uint32(encoded[inputPos+1 : inputPos+5]))
		inputPos += 5
		if runLen == 0 {
			return nil, fmt.Errorf("zero-length run")
		}
		if tag != 0 && tag != 1 {
			return nil, fmt.Errorf("unknown run tag %d", tag)
		}
		if runLen > uint64(outputLen-outputPos) {
			return nil, fmt.Errorf("run exceeds output length")
		}
		count := int(runLen)
		if tag == 1 {
			if count > len(encoded)-inputPos {
				return nil, fmt.Errorf("truncated literal run")
			}
			copy(out[outputPos:outputPos+count], encoded[inputPos:inputPos+count])
			inputPos += count
		}
		outputPos += count
	}
	if outputPos != outputLen {
		return nil, fmt.Errorf("decoded %d bytes, want %d", outputPos, outputLen)
	}
	return out, nil
}

// FirstDivergence reconstructs and compares two traces, returning the first
// differing snapshot as a parity Divergence. Corrupt traces are reported as an
// error rather than being mistaken for a state divergence.
func FirstDivergence(want, got DeltaTrace) (*Divergence, error) {
	wantStates, err := want.Decode()
	if err != nil {
		return nil, fmt.Errorf("parity: decode wanted trace: %w", err)
	}
	gotStates, err := got.Decode()
	if err != nil {
		return nil, fmt.Errorf("parity: decode got trace: %w", err)
	}
	wantLen, gotLen := len(wantStates), len(gotStates)
	for i := 0; i < min(wantLen, gotLen); i++ {
		if equalState(wantStates[i], gotStates[i]) {
			continue
		}
		return &Divergence{
			Step:    i,
			Want:    Hash(sha256.Sum256(wantStates[i])),
			Got:     Hash(sha256.Sum256(gotStates[i])),
			WantLen: wantLen,
			GotLen:  gotLen,
		}, nil
	}
	if wantLen != gotLen {
		return &Divergence{Step: min(wantLen, gotLen), WantLen: wantLen, GotLen: gotLen}, nil
	}
	return nil, nil
}

func equalState(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i, value := range a {
		if value != b[i] {
			return false
		}
	}
	return true
}
