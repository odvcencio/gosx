package gltfedit

import (
	"encoding/binary"
	"encoding/json"
	"fmt"

	"m31labs.dev/gosx/assetpipe/meshopt"
)

// MeshoptExtension names the buffer view compression that DecodeCompressedViews reads.
const MeshoptExtension = "EXT_meshopt_compression"

// BufferViewBytes returns the bytes of one buffer view, for example an embedded
// image. The slice aliases the document.
func (d *Document) BufferViewBytes(index int) ([]byte, error) {
	_, data, err := d.viewBytes(index)
	return data, err
}

// DecodeCompressedViews decompresses the buffer views that use
// EXT_meshopt_compression, so the accessors over them can be read. It is for
// readers: WriteGLB and WriteGLTF still write the compressed bytes.
func (d *Document) DecodeCompressedViews() error {
	total := int64(0)
	for i, view := range d.BufferViews {
		if len(view.Extensions) == 0 {
			continue
		}
		var extensions map[string]json.RawMessage
		if err := json.Unmarshal(view.Extensions, &extensions); err != nil {
			return fmt.Errorf("%w: bufferView %d extensions: %v", ErrFormat, i, err)
		}
		raw, ok := extensions[MeshoptExtension]
		if !ok {
			continue
		}
		var packed struct {
			BufferView
			Count  int    `json:"count"`
			Mode   string `json:"mode"`
			Filter string `json:"filter"`
		}
		if err := json.Unmarshal(raw, &packed); err != nil {
			return fmt.Errorf("%w: bufferView %d compression: %v", ErrFormat, i, err)
		}
		if packed.Filter != "" && packed.Filter != "NONE" {
			return fmt.Errorf("%w: bufferView %d uses the meshopt filter %s", ErrUnsupported, i, packed.Filter)
		}
		if packed.Count < 0 || packed.ByteStride <= 0 || int64(packed.Count) > MaxDocumentBytes/int64(packed.ByteStride) {
			return fmt.Errorf("%w: bufferView %d declares %d elements of %d bytes", ErrFormat, i, packed.Count, packed.ByteStride)
		}
		total += int64(packed.Count) * int64(packed.ByteStride)
		if total > MaxDocumentBytes {
			return fmt.Errorf("%w: the decompressed buffer views exceed %d bytes", ErrUnsupported, MaxDocumentBytes)
		}
		source, err := d.sliceBuffer(packed.BufferView, i)
		if err != nil {
			return err
		}
		data, err := decodeMeshopt(source, packed.Mode, packed.Count, packed.ByteStride)
		if err != nil {
			return fmt.Errorf("gltfedit: bufferView %d: %w", i, err)
		}
		if d.decoded == nil {
			d.decoded = make(map[int][]byte)
		}
		d.decoded[i] = data
	}
	return nil
}

func decodeMeshopt(source []byte, mode string, count, stride int) ([]byte, error) {
	switch mode {
	case "ATTRIBUTES":
		return meshopt.DecodeVertexBuffer(source, count, stride)
	case "TRIANGLES":
		if stride != 2 && stride != 4 {
			return nil, fmt.Errorf("%w: index stride %d", ErrFormat, stride)
		}
		indices, err := meshopt.DecodeIndexBuffer(source, count)
		if err != nil {
			return nil, err
		}
		out := make([]byte, count*stride)
		for i, index := range indices {
			if stride == 2 {
				binary.LittleEndian.PutUint16(out[i*2:], uint16(index))
			} else {
				binary.LittleEndian.PutUint32(out[i*4:], index)
			}
		}
		return out, nil
	}
	return nil, fmt.Errorf("%w: meshopt mode %q", ErrUnsupported, mode)
}
