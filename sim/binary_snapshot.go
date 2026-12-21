package sim

import (
	"encoding/binary"
	"errors"
)

// Binary snapshot frame layout (all integers big endian). Every frame starts
// with the 0x00 application prefix that hub.BroadcastBinarySnapshot requires.
//
//	keyframe: 00 'K' epoch(8) frame(8) state...
//	delta:    00 'D' epoch(8) frame(8) prefixLen(4) suffixLen(4) middle...
//
// A delta rebuilds the state as keyframeState[:prefixLen] + middle +
// keyframeState[len-suffixLen:]. It depends only on its keyframe, never on an
// earlier delta, as the hub snapshot lane requires.
const (
	binaryKeyframe      = 'K'
	binaryDelta         = 'D'
	binarySparseDelta   = 'S'
	binaryHeaderLen     = 2 + 8 + 8
	binarySparseVersion = 1
)

func binaryHeader(kind byte, epoch, frame uint64, extra int) []byte {
	buf := make([]byte, binaryHeaderLen, binaryHeaderLen+extra)
	buf[1] = kind
	binary.BigEndian.PutUint64(buf[2:], epoch)
	binary.BigEndian.PutUint64(buf[10:], frame)
	return buf
}

func encodeBinaryKeyframe(epoch, frame uint64, state []byte) []byte {
	return append(binaryHeader(binaryKeyframe, epoch, frame, len(state)), state...)
}

// encodeBinaryDelta returns nil when a delta would not be smaller than the
// full state, so the caller starts a new keyframe instead.
func encodeBinaryDelta(epoch, frame uint64, base, state []byte) []byte {
	p := 0
	for p < len(base) && p < len(state) && base[p] == state[p] {
		p++
	}
	s := 0
	for s < len(base)-p && s < len(state)-p && base[len(base)-1-s] == state[len(state)-1-s] {
		s++
	}
	middle := state[p : len(state)-s]
	if 8+len(middle) >= len(state) {
		return nil
	}
	buf := binaryHeader(binaryDelta, epoch, frame, 8+len(middle))
	buf = binary.BigEndian.AppendUint32(buf, uint32(p))
	buf = binary.BigEndian.AppendUint32(buf, uint32(s))
	return append(buf, middle...)
}

// encodeBinarySparseDelta returns a versioned delta containing only contiguous
// runs of bytes that differ from the keyframe. It is opt-in; callers that need
// the legacy prefix/suffix format should continue to use encodeBinaryDelta.
// Like the legacy encoder, it returns nil unless the delta is smaller than the
// complete state.
func encodeBinarySparseDelta(epoch, frame uint64, base, state []byte) []byte {
	if uint64(len(state)) > uint64(^uint32(0)) {
		return nil
	}

	const sparseHeaderLen = binaryHeaderLen + 1 + 4 + 4
	buf := binaryHeader(binarySparseDelta, epoch, frame, 9)
	buf = append(buf, binarySparseVersion)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(state)))
	runCountOffset := len(buf)
	buf = binary.BigEndian.AppendUint32(buf, 0)
	var runs uint32
	for i := 0; i < len(state); {
		if i < len(base) && state[i] == base[i] {
			i++
			continue
		}
		start := i
		for i < len(state) && (i >= len(base) || state[i] != base[i]) {
			i++
		}
		length := i - start
		if uint64(start) > uint64(^uint32(0)) || uint64(length) > uint64(^uint32(0)) || runs == ^uint32(0) {
			return nil
		}
		buf = binary.BigEndian.AppendUint32(buf, uint32(start))
		buf = binary.BigEndian.AppendUint32(buf, uint32(length))
		buf = append(buf, state[start:i]...)
		runs++
	}
	binary.BigEndian.PutUint32(buf[runCountOffset:], runs)
	if len(buf)-binaryHeaderLen >= len(state) || len(buf) < sparseHeaderLen {
		return nil
	}
	return buf
}

// ErrBinarySnapshot reports a malformed or mismatched binary snapshot frame.
var ErrBinarySnapshot = errors.New("sim: invalid binary snapshot frame")

// DecodeBinarySnapshot decodes a frame produced by NewBinarySnapshotBroadcaster.
// For a keyframe, pass baseline as nil. For a delta, pass the keyframe frame it
// was encoded against. It returns the epoch, the simulation frame and the state.
func DecodeBinarySnapshot(frame, baseline []byte) (epoch, simFrame uint64, state []byte, err error) {
	if len(frame) < binaryHeaderLen || frame[0] != 0 {
		return 0, 0, nil, ErrBinarySnapshot
	}
	epoch = binary.BigEndian.Uint64(frame[2:])
	simFrame = binary.BigEndian.Uint64(frame[10:])
	switch frame[1] {
	case binaryKeyframe:
		return epoch, simFrame, append([]byte(nil), frame[binaryHeaderLen:]...), nil
	case binarySparseDelta:
		if len(frame) < binaryHeaderLen+9 || frame[binaryHeaderLen] != binarySparseVersion ||
			len(baseline) < binaryHeaderLen || baseline[0] != 0 || baseline[1] != binaryKeyframe ||
			binary.BigEndian.Uint64(baseline[2:]) != epoch {
			return 0, 0, nil, ErrBinarySnapshot
		}
		stateLen := binary.BigEndian.Uint32(frame[binaryHeaderLen+1:])
		runCount := binary.BigEndian.Uint32(frame[binaryHeaderLen+5:])
		payload := frame[binaryHeaderLen+9:]
		if uint64(runCount)*8 > uint64(len(payload)) {
			return 0, 0, nil, ErrBinarySnapshot
		}
		base := baseline[binaryHeaderLen:]
		if uint64(stateLen) > uint64(len(base))+uint64(len(payload)) || uint64(stateLen) > uint64(^uint(0)>>1) {
			return 0, 0, nil, ErrBinarySnapshot
		}
		out := make([]byte, int(stateLen))
		copy(out, base)
		pos := 0
		var previousEnd uint64
		for range runCount {
			if pos+8 > len(payload) {
				return 0, 0, nil, ErrBinarySnapshot
			}
			offset := binary.BigEndian.Uint32(payload[pos:])
			length := binary.BigEndian.Uint32(payload[pos+4:])
			pos += 8
			end := uint64(offset) + uint64(length)
			if length == 0 || uint64(offset) < previousEnd || end > uint64(stateLen) ||
				uint64(length) > uint64(len(payload)-pos) {
				return 0, 0, nil, ErrBinarySnapshot
			}
			copy(out[int(offset):int(end)], payload[pos:pos+int(length)])
			pos += int(length)
			previousEnd = end
		}
		if pos != len(payload) {
			return 0, 0, nil, ErrBinarySnapshot
		}
		return epoch, simFrame, out, nil
	case binaryDelta:
		if len(frame) < binaryHeaderLen+8 || len(baseline) < binaryHeaderLen || baseline[0] != 0 || baseline[1] != binaryKeyframe ||
			binary.BigEndian.Uint64(baseline[2:]) != epoch {
			return 0, 0, nil, ErrBinarySnapshot
		}
		base := baseline[binaryHeaderLen:]
		prefixLen := uint64(binary.BigEndian.Uint32(frame[binaryHeaderLen:]))
		suffixLen := uint64(binary.BigEndian.Uint32(frame[binaryHeaderLen+4:]))
		baseLen := uint64(len(base))
		if prefixLen > baseLen || suffixLen > baseLen-prefixLen {
			return 0, 0, nil, ErrBinarySnapshot
		}
		p, s := int(prefixLen), int(suffixLen)
		out := append([]byte(nil), base[:p]...)
		out = append(out, frame[binaryHeaderLen+8:]...)
		out = append(out, base[len(base)-s:]...)
		return epoch, simFrame, out, nil
	}
	return 0, 0, nil, ErrBinarySnapshot
}
