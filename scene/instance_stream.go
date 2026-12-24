package scene

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

// InstanceStreamEvent is the name a mounted Scene3D surface's lazy-loaded
// instance-stream bridge dispatches a decoded frame through. It is a
// SEPARATE, opt-in channel from MountCommandsEvent: MountCommandBatch still
// declares geometry and materials. InstanceStreamFrame updates a retained
// primitive batch's transforms, colors and active count without resending
// geometry. Skinned GLB batches use PoseFrame instead.
const InstanceStreamEvent = "gosx:scene3d:instance-stream"

// InstanceStreamKind selects the per-instance record layout an
// InstanceStreamFrame carries. The numeric values are wire-stable: they are
// read directly off the byte stream by the browser runtime.
type InstanceStreamKind uint8

const (
	// InstanceStreamTransform carries one column-major 4x4 matrix per
	// instance (16 float32s), matching the flattened layout
	// IRInstancedMesh.Transforms already uses on the JSON path. This is the
	// kind a rigid InstancedMesh batch (Scene3D's box/sphere/capsule/etc.
	// primitives) streams every frame.
	InstanceStreamTransform InstanceStreamKind = iota
	// InstanceStreamTransformColor carries a 4x4 matrix plus an RGBA color
	// (20 finite float32s) per instance. Colors are normalized RGBA, matching
	// the runtime's numeric color path (for #808080 use 128/255 per RGB channel).
	// Count, transforms and colors replace the batch's active instances
	// atomically. Count may grow, shrink or become zero; geometry, material,
	// parent and per-instance attributes stay as declared. Re-declare the
	// batch when those fields change. Stable instance indices are positional.
	InstanceStreamTransformColor
	// InstanceStreamSkinnedPose carries a 4x4 matrix plus a clip index and a
	// clip time (18 float32s) per instance, for an InstancedGLBMesh batch
	// whose instances play independent animation clips. The wire layout is
	// defined for completeness, but there is intentionally no JS apply
	// target: PoseFrame (pose_frame.go) already owns skinned-pose streaming
	// for a retained InstancedGLBMesh batch, including clip/time/loop state
	// and the retained model-instance pose tracker's membership bookkeeping.
	// A caller streaming skinned poses uses PoseFrame, not this kind.
	InstanceStreamSkinnedPose
	// InstanceStreamQuantizedTRS carries a quantized translate/rotate/scale
	// record plus an RGBA color (20 bytes, 5 words) per instance, for massive
	// instancing where the wire and GPU upload size matter. Positions are
	// 16-bit fixed point inside a stream-level cell (origin and per-axis step
	// in the frame), rotations are smallest-three quaternions (10 bits per
	// component), scales are float16 and colors are RGBA8. The record is
	// built by InstanceStreamFrame.SetQuantizedTRS and read back by
	// InstanceStreamFrame.QuantizedTRS; see instance_stream_quant.go. Count
	// semantics match InstanceStreamTransformColor (replace, may be zero).
	InstanceStreamQuantizedTRS
)

// String names the kind for diagnostics.
func (k InstanceStreamKind) String() string {
	switch k {
	case InstanceStreamTransform:
		return "transform"
	case InstanceStreamTransformColor:
		return "transform-color"
	case InstanceStreamSkinnedPose:
		return "skinned-pose"
	case InstanceStreamQuantizedTRS:
		return "quantized-trs"
	default:
		return fmt.Sprintf("instance-stream-kind(%d)", uint8(k))
	}
}

// Stride reports the 32-bit word count of one instance's record for the kind
// (float32s for the matrix kinds, packed words for InstanceStreamQuantizedTRS),
// or 0 for an unrecognized kind.
func (k InstanceStreamKind) Stride() int {
	switch k {
	case InstanceStreamTransform:
		return 16
	case InstanceStreamTransformColor:
		return 20
	case InstanceStreamSkinnedPose:
		return 18
	case InstanceStreamQuantizedTRS:
		return quantizedTRSWords
	default:
		return 0
	}
}

const (
	instanceStreamMagic       = "GSXI"
	instanceStreamVersion     = 1
	instanceStreamHeaderBytes = 24 // magic(4) + version(1) + kind(1) + reserved(2) + revision(8) + count(4) + idLen(2) + reserved(2)
)

// InstanceStreamFrame is one binary per-frame update for a single already
// registered primitive InstancedMesh batch, addressed
// by the batch's existing scene-node ID. It exists to give a Go/WASM game
// loop a typed, allocation-light alternative to re-marshaling a whole
// MountCommandBatch (JSON) every frame when only instance poses moved: see
// spec.m31labs-gosx.scene-binary-transport.
//
// Data is stride*Count float32s, one instance's record after another, laid
// out exactly as Kind.Stride documents. A transform is always the first 16
// floats of a record: a column-major 4x4 matrix, matching
// IRInstancedMesh.Transforms and mat4FromTRS's existing layout, so a browser
// runtime that already reads that layout on the JSON path reads this layout
// unchanged.
type InstanceStreamFrame struct {
	// BatchID is the mounted InstancedMeshIR.ID. A frame cannot create a
	// batch or change its geometry/material. A zero-count frame keeps the
	// declaration available for re-growth; removing the declaration retires it.
	BatchID string
	// Revision must be positive and strictly increase per BatchID, mirroring
	// MountCommandBatch.Revision. The browser runtime drops stale/replayed
	// frames. A new full declaration starts a new stream lifetime.
	Revision uint64
	Kind     InstanceStreamKind
	// Count is the instance count this frame carries. It must equal
	// len(Data) / Kind.Stride(). Transform-only frames require the mounted
	// count; TransformColor frames replace it, including zero.
	Count int
	// Data is Count*Kind.Stride() float32s. See the type doc for layout. It
	// must be empty for InstanceStreamQuantizedTRS.
	Data []float32
	// Cell and Packed carry InstanceStreamQuantizedTRS frames: Cell is the
	// stream-level position lattice and Packed holds Count*5 words (see
	// SetQuantizedTRS). Both must be zero for the other kinds.
	Cell   InstanceCell
	Packed []uint32
}

// InstanceTransformColor is one local column-major matrix and normalized RGBA.
// Color multiplies the batch material; use [4]float32{1, 1, 1, 1} for no tint.
type InstanceTransformColor struct {
	Transform [16]float32
	Color     [4]float32
}

// SetTransformColors packs a typed snapshot into reusable frame storage and
// sets Kind and Count. BatchID and Revision remain caller-owned. Input may be
// reused immediately; Data is retained until this frame is repacked.
func (f *InstanceStreamFrame) SetTransformColors(instances []InstanceTransformColor) {
	f.Kind = InstanceStreamTransformColor
	f.Count = len(instances)
	f.Cell, f.Packed = InstanceCell{}, f.Packed[:0]
	needed := len(instances) * 20
	if cap(f.Data) < needed {
		f.Data = make([]float32, needed)
	} else {
		f.Data = f.Data[:needed]
	}
	for i := range instances {
		copy(f.Data[i*20:], instances[i].Transform[:])
		copy(f.Data[i*20+16:], instances[i].Color[:])
	}
}

// Encode validates f and serializes it to the wire format
// client/runtime/scene3d/instance-stream.ts decodes:
//
//	offset  size  field
//	0       4     magic "GSXI"
//	4       1     version (1)
//	5       1     kind
//	6       2     reserved (0)
//	8       8     revision, uint64 LE
//	16      4     count, uint32 LE
//	20      2     idLen, uint16 LE (BatchID byte length, unpadded)
//	22      2     reserved (0)
//	24      idLen BatchID bytes (UTF-8)
//	...     pad   zero bytes up to the next 4-byte boundary
//	pad     N     Count*Kind.Stride() float32s, little-endian
//
// InstanceStreamQuantizedTRS frames put a 24-byte cell before the payload
// (origin x, y, z then step x, y, z, each a float32 LE) and carry Count*5
// little-endian uint32 words instead of float32s.
//
// The id is padded so the float32 payload always starts 4-byte aligned,
// which lets the browser runtime view it as a Float32Array with zero copy.
func (f InstanceStreamFrame) Encode() ([]byte, error) {
	return f.EncodeInto(nil)
}

// EncodeInto writes the wire frame into reusable storage. The returned bytes
// alias dst when its capacity is sufficient and remain valid until the caller
// reuses that storage. It makes no allocation after the buffer reaches the
// largest frame size. Encode retains its independently owned-buffer contract.
func (f InstanceStreamFrame) EncodeInto(dst []byte) ([]byte, error) {
	if f.Revision == 0 {
		return nil, errors.New("scene: instance stream revision must be positive")
	}
	if f.BatchID == "" {
		return nil, errors.New("scene: instance stream batch id must not be empty")
	}
	if len(f.BatchID) > 0xFFFF {
		return nil, fmt.Errorf("scene: instance stream batch id too long: %d bytes", len(f.BatchID))
	}
	stride := f.Kind.Stride()
	if stride == 0 {
		return nil, fmt.Errorf("scene: unknown instance stream kind %d", uint8(f.Kind))
	}
	if f.Count < 0 {
		return nil, fmt.Errorf("scene: instance stream count must not be negative: %d", f.Count)
	}
	idLen := len(f.BatchID)
	idPadded := align4(idLen)
	payloadOffset := instanceStreamHeaderBytes + idPadded
	if uint64(f.Count) > uint64((int(^uint(0)>>1)-payloadOffset)/(stride*4)) || uint64(f.Count) > math.MaxUint32 {
		return nil, errors.New("scene: instance stream count exceeds the wire or host limit")
	}
	quantized := f.Kind == InstanceStreamQuantizedTRS
	if quantized {
		if len(f.Data) != 0 {
			return nil, errors.New("scene: quantized instance stream carries Packed words, not Data")
		}
		if len(f.Packed) != f.Count*stride {
			return nil, fmt.Errorf("scene: instance stream packed length %d does not match count %d * stride %d", len(f.Packed), f.Count, stride)
		}
		if err := f.Cell.validate(); err != nil {
			return nil, err
		}
	} else {
		if len(f.Packed) != 0 || f.Cell != (InstanceCell{}) {
			return nil, errors.New("scene: instance stream cell and packed words belong to the quantized kind")
		}
		if len(f.Data) != f.Count*stride {
			return nil, fmt.Errorf("scene: instance stream data length %d does not match count %d * stride %d", len(f.Data), f.Count, stride)
		}
	}
	if f.Kind == InstanceStreamTransformColor {
		for _, v := range f.Data {
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return nil, errors.New("scene: instance stream transform/color must be finite")
			}
		}
	}

	payloadBytes := len(f.Data) * 4
	if quantized {
		payloadOffset += instanceCellBytes
		payloadBytes = len(f.Packed) * 4
	}
	total := payloadOffset + payloadBytes

	var buf []byte
	if cap(dst) >= total {
		buf = dst[:total]
		clear(buf[:payloadOffset])
	} else {
		buf = make([]byte, total)
	}
	copy(buf[0:4], instanceStreamMagic)
	buf[4] = instanceStreamVersion
	buf[5] = byte(f.Kind)
	// buf[6:8] reserved, already zero.
	binary.LittleEndian.PutUint64(buf[8:16], f.Revision)
	binary.LittleEndian.PutUint32(buf[16:20], uint32(f.Count))
	binary.LittleEndian.PutUint16(buf[20:22], uint16(idLen))
	// buf[22:24] reserved, already zero.
	copy(buf[24:24+idLen], f.BatchID)
	// buf[24+idLen : instanceStreamHeaderBytes+idPadded] is the zero pad.

	if quantized {
		cellAt := payloadOffset - instanceCellBytes
		for axis := 0; axis < 3; axis++ {
			binary.LittleEndian.PutUint32(buf[cellAt+axis*4:], math.Float32bits(f.Cell.Origin[axis]))
			binary.LittleEndian.PutUint32(buf[cellAt+12+axis*4:], math.Float32bits(f.Cell.Step[axis]))
		}
		for i, v := range f.Packed {
			binary.LittleEndian.PutUint32(buf[payloadOffset+i*4:payloadOffset+i*4+4], v)
		}
		return buf, nil
	}
	for i, v := range f.Data {
		binary.LittleEndian.PutUint32(buf[payloadOffset+i*4:payloadOffset+i*4+4], math.Float32bits(v))
	}
	return buf, nil
}

// DecodeInstanceStreamFrame parses the wire format Encode writes. It exists
// for round-trip testing and for a native (non-browser) consumer of the same
// wire format, such as a headless render/bundle test oracle; the browser
// runtime has its own JS decoder in instance-stream.ts.
func DecodeInstanceStreamFrame(b []byte) (InstanceStreamFrame, error) {
	if len(b) < instanceStreamHeaderBytes {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame too short: %d bytes", len(b))
	}
	if string(b[0:4]) != instanceStreamMagic {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame has bad magic %q", b[0:4])
	}
	if b[4] != instanceStreamVersion {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame has unsupported version %d", b[4])
	}
	kind := InstanceStreamKind(b[5])
	stride := kind.Stride()
	if stride == 0 {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame has unknown kind %d", b[5])
	}
	revision := binary.LittleEndian.Uint64(b[8:16])
	if revision == 0 {
		return InstanceStreamFrame{}, errors.New("scene: instance stream revision must be positive")
	}
	count := binary.LittleEndian.Uint32(b[16:20])
	idLen := int(binary.LittleEndian.Uint16(b[20:22]))
	idEnd := instanceStreamHeaderBytes + idLen
	if idEnd > len(b) {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame id length %d overruns %d-byte frame", idLen, len(b))
	}
	id := string(b[instanceStreamHeaderBytes:idEnd])
	payloadOffset := instanceStreamHeaderBytes + align4(idLen)
	// Compare in uint64 so a huge wire count cannot wrap host int on 32-bit.
	if kind == InstanceStreamQuantizedTRS {
		wantBytes := uint64(payloadOffset) + instanceCellBytes + uint64(count)*uint64(stride)*4
		if wantBytes != uint64(len(b)) {
			return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame length %d does not match header (want %d)", len(b), wantBytes)
		}
		var cell InstanceCell
		for axis := 0; axis < 3; axis++ {
			cell.Origin[axis] = math.Float32frombits(binary.LittleEndian.Uint32(b[payloadOffset+axis*4:]))
			cell.Step[axis] = math.Float32frombits(binary.LittleEndian.Uint32(b[payloadOffset+12+axis*4:]))
		}
		if err := cell.validate(); err != nil {
			return InstanceStreamFrame{}, err
		}
		packed := make([]uint32, int(count)*stride)
		for i := range packed {
			packed[i] = binary.LittleEndian.Uint32(b[payloadOffset+instanceCellBytes+i*4:])
		}
		return InstanceStreamFrame{BatchID: id, Revision: revision, Kind: kind, Count: int(count), Cell: cell, Packed: packed}, nil
	}
	wantBytes64 := uint64(payloadOffset) + uint64(count)*uint64(stride)*4
	if wantBytes64 != uint64(len(b)) {
		return InstanceStreamFrame{}, fmt.Errorf("scene: instance stream frame length %d does not match header (want %d)", len(b), wantBytes64)
	}
	wantFloats := int(count) * stride
	data := make([]float32, wantFloats)
	for i := range data {
		off := payloadOffset + i*4
		data[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[off : off+4]))
	}
	return InstanceStreamFrame{
		BatchID:  id,
		Revision: revision,
		Kind:     kind,
		Count:    int(count),
		Data:     data,
	}, nil
}

func align4(n int) int {
	if rem := n % 4; rem != 0 {
		return n + (4 - rem)
	}
	return n
}
