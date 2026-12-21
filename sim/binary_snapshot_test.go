package sim

import (
	"encoding/binary"
	"testing"
)

// Sparse frames remain part of the decoder contract even though the repository
// has no caller of the former sparse encoder.
func TestDecodeBinarySparseSnapshot(t *testing.T) {
	baseline := encodeBinaryKeyframe(7, 1, []byte("abcdefghijkl"))
	frame := binaryHeader(binarySparseDelta, 7, 2, 9+2*9)
	frame = append(frame, binarySparseVersion)
	frame = binary.BigEndian.AppendUint32(frame, 12)
	frame = binary.BigEndian.AppendUint32(frame, 2)
	frame = binary.BigEndian.AppendUint32(frame, 1)
	frame = binary.BigEndian.AppendUint32(frame, 2)
	frame = append(frame, 'X', 'Y')
	frame = binary.BigEndian.AppendUint32(frame, 9)
	frame = binary.BigEndian.AppendUint32(frame, 1)
	frame = append(frame, 'Z')

	epoch, simFrame, state, err := DecodeBinarySnapshot(frame, baseline)
	if err != nil {
		t.Fatal(err)
	}
	if epoch != 7 || simFrame != 2 || string(state) != "aXYdefghiZkl" {
		t.Fatalf("decoded sparse frame = epoch %d frame %d state %q", epoch, simFrame, state)
	}

	malformed := append([]byte(nil), frame...)
	binary.BigEndian.PutUint32(malformed[binaryHeaderLen+1+4:], 99)
	if _, _, _, err := DecodeBinarySnapshot(malformed, baseline); err == nil {
		t.Fatal("decoder accepted a malformed sparse run count")
	}
}
