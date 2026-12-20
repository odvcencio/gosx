package encoding

import (
	"bytes"
	"crypto/sha256"
	"runtime"
	"testing"
)

func TestStreamingHashesMatchLegacyInput(t *testing.T) {
	for _, size := range []int{0, 1, 127, 128, 255, 16383, 16384} {
		body := make([]byte, size)
		for i := range body {
			body[i] = byte(i*31 + size)
		}

		length := AppendULEB128(nil, uint64(len(body)))
		for _, chunkType := range []byte{DocumentChunkType, ChangeChunkType, CompressedChangeChunkType} {
			input := append([]byte{chunkType}, append(append([]byte(nil), length...), body...)...)
			want := sha256.Sum256(input)
			if got := chunkHash(chunkType, length, body); got != want {
				t.Errorf("chunkHash(type=%d, size=%d) = %x, want %x", chunkType, size, got, want)
			}
		}

		changeInput := append([]byte{ChangeChunkType}, append(append([]byte(nil), length...), body...)...)
		if got, want := ChangeHash(body), sha256.Sum256(changeInput); got != want {
			t.Errorf("ChangeHash(size=%d) = %x, want %x", size, got, want)
		}

		for _, test := range []struct {
			name      string
			chunkType byte
			encode    func([]byte) []byte
			decode    func([]byte) ([]byte, error)
		}{
			{name: "document", chunkType: DocumentChunkType, encode: EncodeDocument, decode: DecodeDocument},
			{name: "change", chunkType: ChangeChunkType, encode: EncodeChange, decode: DecodeChange},
		} {
			length := AppendULEB128(nil, uint64(len(body)))
			checksumInput := append([]byte{test.chunkType}, append(append([]byte(nil), length...), body...)...)
			checksum := sha256.Sum256(checksumInput)
			want := make([]byte, 0, len(magicBytes)+1+len(length)+4+len(body))
			want = append(want, magicBytes...)
			want = append(want, test.chunkType)
			want = append(want, length...)
			want = append(want, checksum[:4]...)
			want = append(want, body...)

			got := test.encode(body)
			if !bytes.Equal(got, want) {
				t.Errorf("%s encoded chunk differs from legacy checksum (size=%d)", test.name, size)
			}
			decoded, err := test.decode(want)
			if err != nil {
				t.Errorf("%s decode of legacy chunk (size=%d): %v", test.name, size, err)
			} else if !bytes.Equal(decoded, body) {
				t.Errorf("%s decoded body differs (size=%d)", test.name, size)
			}
		}
	}
}

var changeHashAllocationSink [32]byte

func TestChangeHashAvoidsPayloadSizedAllocation(t *testing.T) {
	body := make([]byte, 8<<20)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	changeHashAllocationSink = ChangeHash(body)
	runtime.ReadMemStats(&after)
	runtime.KeepAlive(body)

	allocated := after.TotalAlloc - before.TotalAlloc
	if allocated >= uint64(len(body)) {
		t.Fatalf("ChangeHash allocated %d bytes for a %d-byte body", allocated, len(body))
	}
}
