//go:build !js && !wasm

package scene

import (
	"bytes"
	"compress/zlib"
	"encoding/json"
	"errors"
	"io"
)

var diffBinaryMagic = []byte{'G', 'S', 'D', 1}

const maxDiffBinarySize = 64 << 20

// MarshalBinary returns an optional compact, versioned representation of a
// scene delta. It compresses the same JSON representation used by the wire;
// JSON marshaling of Diff and Command is unchanged.
func (d Diff) MarshalBinary() ([]byte, error) {
	payload, err := json.Marshal(d)
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	out.Write(diffBinaryMagic)
	writer := zlib.NewWriter(&out)
	if _, err := writer.Write(payload); err != nil {
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// UnmarshalBinary decodes the versioned compressed representation returned by
// MarshalBinary. The decompressed size is bounded to reject oversized inputs.
func (d *Diff) UnmarshalBinary(data []byte) error {
	if d == nil {
		return errors.New("scene: UnmarshalBinary on nil Diff")
	}
	if len(data) < len(diffBinaryMagic) || !bytes.Equal(data[:len(diffBinaryMagic)], diffBinaryMagic) {
		return errors.New("scene: invalid diff binary header")
	}
	reader, err := zlib.NewReader(bytes.NewReader(data[len(diffBinaryMagic):]))
	if err != nil {
		return err
	}
	payload, readErr := io.ReadAll(io.LimitReader(reader, maxDiffBinarySize+1))
	closeErr := reader.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	if len(payload) > maxDiffBinarySize {
		return errors.New("scene: diff binary payload exceeds size limit")
	}
	return json.Unmarshal(payload, d)
}
