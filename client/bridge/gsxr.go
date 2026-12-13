package bridge

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"

	"m31labs.dev/gosx/client/vm"
	rootengine "m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island/program"
)

const (
	// GSXRMagic identifies a GoSX zero-JSON binary SharedSignal ring or frame ("GSXR" LE).
	GSXRMagic uint32 = rootengine.RingMagic

	// GSXRRingVersion is the version for fixed-stride GSXR v1 shared-memory rings.
	GSXRRingVersion uint32 = rootengine.RingVersion

	// GSXRFrameVersion is the version for variable-length GSXR v2 batch frames
	// sent over Hub WebSockets, postMessage, or worker boundaries.
	GSXRFrameVersion uint32 = 2

	// GSXRFrameHeaderBytes is the 24-byte little-endian header of a GSXR v2 frame.
	GSXRFrameHeaderBytes = 24

	// GSXRSignalRingRecordWords is the default 32-bit word stride per ring slot
	// (4 header words + 16 payload words = 80 bytes, matching engine/scene CommandRing).
	GSXRSignalRingRecordWords uint32 = 20
	// GSXRSignalRingRecordBytes is the default byte stride per ring slot (80 bytes).
	GSXRSignalRingRecordBytes = GSXRSignalRingRecordWords * 4
	// GSXRMaxVecFloats is the maximum float32 elements in a single default ring slot.
	GSXRMaxVecFloats = 16
	// GSXRMaxInlineStringBytes is the maximum UTF-8 bytes in a single default ring slot.
	GSXRMaxInlineStringBytes = GSXRMaxVecFloats * 4

	// Target delivery flags carried by GSXR ring records and v2 frame entries.
	GSXRTargetDOM uint8 = 1 << 0
	GSXRTargetGPU uint8 = 1 << 1
	GSXRTargetAll uint8 = GSXRTargetDOM | GSXRTargetGPU

	// Frame-level flags for GSXR v2 packets.
	GSXRFrameFlagChangedOnly uint32 = 1 << 0

	gsxrMaxDepth        = 128
	gsxrMaxFrameEntries = 1 << 20
)

// GSXRKind identifies the binary value encoding tag in GSXR v2 frames.
type GSXRKind uint8

const (
	GSXRKindNull       GSXRKind = 0
	GSXRKindFalse      GSXRKind = 1
	GSXRKindTrue       GSXRKind = 2
	GSXRKindInt64      GSXRKind = 3
	GSXRKindFloat32    GSXRKind = 4
	GSXRKindFloat64    GSXRKind = 5
	GSXRKindString     GSXRKind = 6
	GSXRKindFloat32Vec GSXRKind = 7
	GSXRKindArray      GSXRKind = 8
	GSXRKindMap        GSXRKind = 9
)

// GSXRRingOp identifies the operation code stored in word 0 of a GSXR v1 ring slot.
type GSXRRingOp uint32

const (
	GSXROpSetBool    GSXRRingOp = 10
	GSXROpSetInt64   GSXRRingOp = 11
	GSXROpSetFloat32 GSXRRingOp = 12
	GSXROpSetFloat64 GSXRRingOp = 13
	GSXROpSetVec32   GSXRRingOp = 14
	GSXROpSetString  GSXRRingOp = 15
	GSXROpSetNull    GSXRRingOp = 16
)

var (
	errGSXRBadHeader      = errors.New("gsxr: invalid header")
	errGSXRTruncated      = errors.New("gsxr: truncated payload")
	errGSXRInvalidValue   = errors.New("gsxr: invalid binary value")
	errGSXRDepthExceeded  = errors.New("gsxr: value nesting depth exceeded")
	errGSXRBadRingStride  = errors.New("gsxr: ring record stride too small")
	errGSXRUnknownSignal  = errors.New("gsxr: signal id has no registered name")
	errGSXRSignalConflict = errors.New("gsxr: conflicting signal table registration")
)

// SignalTable maps string signal names (e.g. "$hud.score", "$gpu.camera") to
// compact uint32 IDs for zero-allocation GSXR v1 ring frames and compact v2 packets.
type SignalTable struct {
	mu     sync.RWMutex
	byName map[string]uint32
	byID   map[uint32]string
	nextID uint32
}

// NewSignalTable creates an empty SignalTable with sequential IDs starting at 1.
func NewSignalTable() *SignalTable {
	return &SignalTable{
		byName: make(map[string]uint32),
		byID:   make(map[uint32]string),
		nextID: 1,
	}
}

// Register returns the numeric ID for name, assigning a new ID if unregistered.
// Blank signal names return 0.
func (t *SignalTable) Register(name string) uint32 {
	if t == nil || blankSignalName(name) {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if id, ok := t.byName[name]; ok {
		return id
	}
	for t.nextID == 0 || t.byID[t.nextID] != "" {
		t.nextID++
	}
	id := t.nextID
	t.nextID++
	t.byName[name] = id
	t.byID[id] = name
	return id
}

// RegisterID binds an explicit non-zero uint32 ID to name.
func (t *SignalTable) RegisterID(id uint32, name string) error {
	if t == nil {
		return errors.New("gsxr: signal table is nil")
	}
	if id == 0 {
		return errors.New("gsxr: signal id must be non-zero")
	}
	if blankSignalName(name) {
		return errors.New("shared signal name required")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if existingName, ok := t.byID[id]; ok && existingName != name {
		return fmt.Errorf("%w: id %d already bound to %q", errGSXRSignalConflict, id, existingName)
	}
	if existingID, ok := t.byName[name]; ok && existingID != id {
		return fmt.Errorf("%w: %q already bound to id %d", errGSXRSignalConflict, name, existingID)
	}
	t.byName[name] = id
	t.byID[id] = name
	if id >= t.nextID {
		t.nextID = id + 1
	}
	return nil
}

// ID looks up the numeric ID registered for name.
func (t *SignalTable) ID(name string) (uint32, bool) {
	if t == nil {
		return 0, false
	}
	t.mu.RLock()
	id, ok := t.byName[name]
	t.mu.RUnlock()
	return id, ok
}

// Name looks up the signal name registered for id.
func (t *SignalTable) Name(id uint32) (string, bool) {
	if t == nil || id == 0 {
		return "", false
	}
	t.mu.RLock()
	name, ok := t.byID[id]
	t.mu.RUnlock()
	return name, ok
}

// GSXREntry represents one signal update inside a GSXR v2 frame.
// When Float32Vec is non-nil, it encodes directly as GSXRKindFloat32Vec with
// zero intermediate vm.Value boxing.
type GSXREntry struct {
	SignalID   uint32
	Name       string
	Targets    uint8
	Value      vm.Value
	Float32Vec []float32
}

// GSXRFrame is a decoded GSXR v2 variable-length signal batch packet.
type GSXRFrame struct {
	Sequence uint32
	Flags    uint32
	Entries  []GSXREntry
}

// EncodeGSXRFrame encodes a GSXR v2 binary frame containing entries.
func EncodeGSXRFrame(seq, flags uint32, entries []GSXREntry) ([]byte, error) {
	return AppendGSXRFrame(nil, seq, flags, entries)
}

// AppendGSXRFrame appends a GSXR v2 binary frame to dst and returns the grown slice.
func AppendGSXRFrame(dst []byte, seq, flags uint32, entries []GSXREntry) ([]byte, error) {
	start := len(dst)
	dst = append(dst, make([]byte, GSXRFrameHeaderBytes)...)

	for i := range entries {
		e := &entries[i]
		nameBytes := len(e.Name)
		if nameBytes > math.MaxUint16 {
			return nil, fmt.Errorf("gsxr: signal name too long (%d bytes)", nameBytes)
		}
		if e.SignalID == 0 && blankSignalName(e.Name) {
			return nil, errors.New("shared signal name required")
		}
		targets := e.Targets
		if targets == 0 {
			targets = GSXRTargetAll
		}

		var hdr [8]byte
		binary.LittleEndian.PutUint32(hdr[0:4], e.SignalID)
		binary.LittleEndian.PutUint16(hdr[4:6], uint16(nameBytes))
		hdr[6] = targets
		hdr[7] = 0
		dst = append(dst, hdr[:]...)
		if nameBytes > 0 {
			dst = append(dst, e.Name...)
		}

		var err error
		if e.Float32Vec != nil {
			dst, err = AppendFloat32VecBinary(dst, e.Float32Vec)
		} else {
			dst, err = AppendValueBinary(dst, e.Value)
		}
		if err != nil {
			return nil, err
		}
	}

	payloadBytes := len(dst) - start - GSXRFrameHeaderBytes
	if payloadBytes < 0 || uint64(payloadBytes) > math.MaxUint32 {
		return nil, errors.New("gsxr: frame payload too large")
	}

	hdr := dst[start : start+GSXRFrameHeaderBytes]
	binary.LittleEndian.PutUint32(hdr[0:4], GSXRMagic)
	binary.LittleEndian.PutUint32(hdr[4:8], GSXRFrameVersion)
	binary.LittleEndian.PutUint32(hdr[8:12], seq)
	binary.LittleEndian.PutUint32(hdr[12:16], flags)
	binary.LittleEndian.PutUint32(hdr[16:20], uint32(len(entries)))
	binary.LittleEndian.PutUint32(hdr[20:24], uint32(payloadBytes))
	return dst, nil
}

// DecodeGSXRFrame decodes a GSXR v2 binary frame. If table is non-nil, entries
// without an inline Name resolve their Name from SignalID via table.
func DecodeGSXRFrame(src []byte, table *SignalTable) (GSXRFrame, error) {
	if len(src) < GSXRFrameHeaderBytes {
		return GSXRFrame{}, errGSXRTruncated
	}
	magic := binary.LittleEndian.Uint32(src[0:4])
	version := binary.LittleEndian.Uint32(src[4:8])
	if magic != GSXRMagic || version != GSXRFrameVersion {
		return GSXRFrame{}, fmt.Errorf("%w: magic=0x%08x version=%d", errGSXRBadHeader, magic, version)
	}
	seq := binary.LittleEndian.Uint32(src[8:12])
	flags := binary.LittleEndian.Uint32(src[12:16])
	count := binary.LittleEndian.Uint32(src[16:20])
	payloadBytes := binary.LittleEndian.Uint32(src[20:24])

	if uint64(GSXRFrameHeaderBytes)+uint64(payloadBytes) != uint64(len(src)) {
		return GSXRFrame{}, errGSXRTruncated
	}
	if count > gsxrMaxFrameEntries || uint64(count)*9 > uint64(payloadBytes) {
		return GSXRFrame{}, errGSXRBadHeader
	}

	entries := make([]GSXREntry, int(count))
	pos := GSXRFrameHeaderBytes
	for i := 0; i < int(count); i++ {
		if pos+8 > len(src) {
			return GSXRFrame{}, errGSXRTruncated
		}
		sigID := binary.LittleEndian.Uint32(src[pos : pos+4])
		nameLen := int(binary.LittleEndian.Uint16(src[pos+4 : pos+6]))
		targets := src[pos+6]
		pos += 8

		if pos+nameLen > len(src) {
			return GSXRFrame{}, errGSXRTruncated
		}
		name := ""
		if nameLen > 0 {
			name = string(src[pos : pos+nameLen])
			pos += nameLen
		} else if sigID != 0 && table != nil {
			if resolved, ok := table.Name(sigID); ok {
				name = resolved
			}
		}

		val, vec, readLen, err := decodeValueOrVecBinary(src[pos:], 0)
		if err != nil {
			return GSXRFrame{}, err
		}
		pos += readLen

		entries[i] = GSXREntry{
			SignalID:   sigID,
			Name:       name,
			Targets:    targets,
			Value:      val,
			Float32Vec: vec,
		}
	}
	if pos != len(src) {
		return GSXRFrame{}, errGSXRInvalidValue
	}
	return GSXRFrame{
		Sequence: seq,
		Flags:    flags,
		Entries:  entries,
	}, nil
}

// AppendFloat32VecBinary appends a GSXRKindFloat32Vec value to dst.
func AppendFloat32VecBinary(dst []byte, vec []float32) ([]byte, error) {
	if len(vec) > math.MaxUint16 {
		return nil, fmt.Errorf("%w: float32 vec too long (%d)", errGSXRInvalidValue, len(vec))
	}
	dst = append(dst, byte(GSXRKindFloat32Vec))
	var lenBuf [2]byte
	binary.LittleEndian.PutUint16(lenBuf[:], uint16(len(vec)))
	dst = append(dst, lenBuf[:]...)
	var fbuf [4]byte
	for _, f := range vec {
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
			return nil, fmt.Errorf("%w: non-finite float32", errGSXRInvalidValue)
		}
		binary.LittleEndian.PutUint32(fbuf[:], math.Float32bits(f))
		dst = append(dst, fbuf[:]...)
	}
	return dst, nil
}

// AppendValueBinary encodes a vm.Value into GSXR zero-JSON binary representation.
func AppendValueBinary(dst []byte, v vm.Value) ([]byte, error) {
	return appendValueBinaryDepth(dst, v, 0)
}

func appendValueBinaryDepth(dst []byte, v vm.Value, depth int) ([]byte, error) {
	if depth > gsxrMaxDepth {
		return nil, errGSXRDepthExceeded
	}
	if v.IsList() {
		items := v.List()
		dst = append(dst, byte(GSXRKindArray))
		var lenBuf [4]byte
		binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(items)))
		dst = append(dst, lenBuf[:]...)
		for i := range items {
			var err error
			dst, err = appendValueBinaryDepth(dst, items[i], depth+1)
			if err != nil {
				return nil, err
			}
		}
		return dst, nil
	}
	if v.IsMap() {
		fields := v.Map()
		dst = append(dst, byte(GSXRKindMap))
		var lenBuf [4]byte
		binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(fields)))
		dst = append(dst, lenBuf[:]...)
		if len(fields) == 0 {
			return dst, nil
		}
		keys := make([]string, 0, len(fields))
		for k := range fields {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(k)))
			dst = append(dst, lenBuf[:]...)
			dst = append(dst, k...)
			var err error
			dst, err = appendValueBinaryDepth(dst, fields[k], depth+1)
			if err != nil {
				return nil, err
			}
		}
		return dst, nil
	}

	switch v.Type {
	case program.TypeString:
		s := v.Text()
		dst = append(dst, byte(GSXRKindString))
		var lenBuf [4]byte
		binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(s)))
		dst = append(dst, lenBuf[:]...)
		dst = append(dst, s...)
		return dst, nil
	case program.TypeBool:
		if v.Truth() {
			return append(dst, byte(GSXRKindTrue)), nil
		}
		return append(dst, byte(GSXRKindFalse)), nil
	case program.TypeInt:
		dst = append(dst, byte(GSXRKindInt64))
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], uint64(v.Int64()))
		return append(dst, buf[:]...), nil
	case program.TypeFloat:
		f := v.Number()
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, fmt.Errorf("%w: non-finite float64", errGSXRInvalidValue)
		}
		dst = append(dst, byte(GSXRKindFloat64))
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], math.Float64bits(f))
		return append(dst, buf[:]...), nil
	default:
		return append(dst, byte(GSXRKindNull)), nil
	}
}

// DecodeValueBinary decodes one binary value from src and returns (value, bytesRead, err).
func DecodeValueBinary(src []byte) (vm.Value, int, error) {
	val, _, readLen, err := decodeValueOrVecBinary(src, 0)
	return val, readLen, err
}

func decodeValueOrVecBinary(src []byte, depth int) (vm.Value, []float32, int, error) {
	if depth > gsxrMaxDepth {
		return vm.Value{}, nil, 0, errGSXRDepthExceeded
	}
	if len(src) < 1 {
		return vm.Value{}, nil, 0, errGSXRTruncated
	}
	kind := GSXRKind(src[0])
	pos := 1
	switch kind {
	case GSXRKindNull:
		return vm.ZeroValue(program.TypeAny), nil, pos, nil
	case GSXRKindFalse:
		return vm.BoolVal(false), nil, pos, nil
	case GSXRKindTrue:
		return vm.BoolVal(true), nil, pos, nil
	case GSXRKindInt64:
		if pos+8 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		n := int64(binary.LittleEndian.Uint64(src[pos : pos+8]))
		return vm.Int64Val(n), nil, pos + 8, nil
	case GSXRKindFloat32:
		if pos+4 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		f := math.Float32frombits(binary.LittleEndian.Uint32(src[pos : pos+4]))
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
			return vm.Value{}, nil, 0, errGSXRInvalidValue
		}
		return vm.FloatVal(float64(f)), nil, pos + 4, nil
	case GSXRKindFloat64:
		if pos+8 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		f := math.Float64frombits(binary.LittleEndian.Uint64(src[pos : pos+8]))
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return vm.Value{}, nil, 0, errGSXRInvalidValue
		}
		return vm.FloatVal(f), nil, pos + 8, nil
	case GSXRKindString:
		if pos+4 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		n := int(binary.LittleEndian.Uint32(src[pos : pos+4]))
		pos += 4
		if n < 0 || pos+n > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		s := string(src[pos : pos+n])
		return vm.StringVal(s), nil, pos + n, nil
	case GSXRKindFloat32Vec:
		if pos+2 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		count := int(binary.LittleEndian.Uint16(src[pos : pos+2]))
		pos += 2
		if pos+count*4 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		vec := make([]float32, count)
		items := make([]vm.Value, count)
		for i := 0; i < count; i++ {
			f := math.Float32frombits(binary.LittleEndian.Uint32(src[pos : pos+4]))
			if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
				return vm.Value{}, nil, 0, errGSXRInvalidValue
			}
			vec[i] = f
			items[i] = vm.FloatVal(float64(f))
			pos += 4
		}
		return vm.ArrayVal(items), vec, pos, nil
	case GSXRKindArray:
		if pos+4 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		count := binary.LittleEndian.Uint32(src[pos : pos+4])
		pos += 4
		if uint64(count) > uint64(len(src)-pos) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		items := make([]vm.Value, int(count))
		for i := 0; i < int(count); i++ {
			elem, _, readLen, err := decodeValueOrVecBinary(src[pos:], depth+1)
			if err != nil {
				return vm.Value{}, nil, 0, err
			}
			items[i] = elem
			pos += readLen
		}
		return vm.ArrayVal(items), nil, pos, nil
	case GSXRKindMap:
		if pos+4 > len(src) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		count := binary.LittleEndian.Uint32(src[pos : pos+4])
		pos += 4
		if uint64(count)*5 > uint64(len(src)-pos) {
			return vm.Value{}, nil, 0, errGSXRTruncated
		}
		fields := make(map[string]vm.Value, int(count))
		for i := 0; i < int(count); i++ {
			if pos+4 > len(src) {
				return vm.Value{}, nil, 0, errGSXRTruncated
			}
			kLen := int(binary.LittleEndian.Uint32(src[pos : pos+4]))
			pos += 4
			if kLen < 0 || pos+kLen > len(src) {
				return vm.Value{}, nil, 0, errGSXRTruncated
			}
			k := string(src[pos : pos+kLen])
			pos += kLen
			val, _, readLen, err := decodeValueOrVecBinary(src[pos:], depth+1)
			if err != nil {
				return vm.Value{}, nil, 0, err
			}
			fields[k] = val
			pos += readLen
		}
		return vm.ObjectVal(fields), nil, pos, nil
	default:
		return vm.Value{}, nil, 0, fmt.Errorf("%w: unknown tag %d", errGSXRInvalidValue, kind)
	}
}

// SignalRingRecord holds one decoded slot from a GSXR v1 shared-memory ring.
type SignalRingRecord struct {
	Op       GSXRRingOp
	SignalID uint32
	Targets  uint8
	Count    uint8
	BatchSeq uint16
	Revision uint32
	Bool     bool
	Int64    int64
	Float32  float32
	Float64  float64
	Floats   [GSXRMaxVecFloats]float32
	Text     string
}

// ToValue converts the decoded ring record into a vm.Value.
func (r *SignalRingRecord) ToValue() vm.Value {
	if r == nil {
		return vm.ZeroValue(program.TypeAny)
	}
	switch r.Op {
	case GSXROpSetBool:
		return vm.BoolVal(r.Bool)
	case GSXROpSetInt64:
		return vm.Int64Val(r.Int64)
	case GSXROpSetFloat32:
		return vm.FloatVal(float64(r.Float32))
	case GSXROpSetFloat64:
		return vm.FloatVal(r.Float64)
	case GSXROpSetVec32:
		n := int(r.Count)
		if n > GSXRMaxVecFloats {
			n = GSXRMaxVecFloats
		}
		items := make([]vm.Value, n)
		for i := 0; i < n; i++ {
			items[i] = vm.FloatVal(float64(r.Floats[i]))
		}
		return vm.ArrayVal(items)
	case GSXROpSetString:
		return vm.StringVal(r.Text)
	default:
		return vm.ZeroValue(program.TypeAny)
	}
}

// SignalRing provides a zero-allocation, zero-JSON SPSC GSXR v1 binary ring
// buffer for high-frequency SharedSignal updates across Go/Hub/WASM/GPU.
type SignalRing struct {
	ring     *rootengine.Ring
	table    *SignalTable
	revision uint32
	scratch  map[string]vm.Value
}

// NewSignalRing allocates a GSXR v1 SharedSignal ring with capacityRecords slots.
func NewSignalRing(capacityRecords uint32, table *SignalTable) (*SignalRing, error) {
	ring, err := rootengine.NewRing(capacityRecords, GSXRSignalRingRecordWords)
	if err != nil {
		return nil, err
	}
	return &SignalRing{ring: ring, table: table}, nil
}

// InitSignalRing initializes caller-owned buf as a GSXR v1 SharedSignal ring.
func InitSignalRing(buf []byte, capacityRecords uint32, table *SignalTable) (*SignalRing, error) {
	ring, err := rootengine.InitRing(buf, capacityRecords, GSXRSignalRingRecordWords)
	if err != nil {
		return nil, err
	}
	return &SignalRing{ring: ring, table: table}, nil
}

// OpenSignalRing attaches to an existing GSXR v1 SharedSignal ring buffer.
func OpenSignalRing(buf []byte, table *SignalTable) (*SignalRing, error) {
	ring, err := rootengine.OpenRing(buf)
	if err != nil {
		return nil, err
	}
	if ring.RecordWords() < 8 {
		return nil, fmt.Errorf("%w: got %d words, want >= 8", errGSXRBadRingStride, ring.RecordWords())
	}
	return &SignalRing{ring: ring, table: table}, nil
}

// Ring returns the underlying engine.Ring.
func (s *SignalRing) Ring() *rootengine.Ring {
	if s == nil {
		return nil
	}
	return s.ring
}

// Bytes returns the backing 4-byte-aligned byte slice.
func (s *SignalRing) Bytes() []byte {
	if s == nil || s.ring == nil {
		return nil
	}
	return s.ring.Bytes()
}

// Table returns the SignalTable bound to this ring.
func (s *SignalRing) Table() *SignalTable {
	if s == nil {
		return nil
	}
	return s.table
}

func normalizeTargets(targets uint8) uint8 {
	if targets == 0 {
		return GSXRTargetAll
	}
	return targets
}

func (s *SignalRing) writeHeader(slot []byte, op GSXRRingOp, signalID uint32, targets, count uint8, batchSeq uint16) {
	s.revision++
	meta := uint32(normalizeTargets(targets)) | (uint32(count) << 8) | (uint32(batchSeq) << 16)
	binary.LittleEndian.PutUint32(slot[0:4], uint32(op))
	binary.LittleEndian.PutUint32(slot[4:8], signalID)
	binary.LittleEndian.PutUint32(slot[8:12], meta)
	binary.LittleEndian.PutUint32(slot[12:16], s.revision)
}

// PushBool writes a boolean signal update into the ring with zero allocations.
func (s *SignalRing) PushBool(signalID uint32, v bool, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetBool, signalID, targets, 1, 0)
	clear(slot[16:])
	if v {
		binary.LittleEndian.PutUint32(slot[16:20], 1)
	}
	s.ring.CommitWrite()
	return true
}

// PushInt64 writes an int64 signal update into the ring with zero allocations.
func (s *SignalRing) PushInt64(signalID uint32, v int64, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetInt64, signalID, targets, 1, 0)
	clear(slot[16:])
	binary.LittleEndian.PutUint64(slot[16:24], uint64(v))
	s.ring.CommitWrite()
	return true
}

// PushFloat32 writes a float32 signal update into the ring with zero allocations.
func (s *SignalRing) PushFloat32(signalID uint32, v float32, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 || math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetFloat32, signalID, targets, 1, 0)
	clear(slot[16:])
	binary.LittleEndian.PutUint32(slot[16:20], math.Float32bits(v))
	s.ring.CommitWrite()
	return true
}

// PushFloat64 writes a float64 signal update into the ring with zero allocations.
func (s *SignalRing) PushFloat64(signalID uint32, v float64, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetFloat64, signalID, targets, 1, 0)
	clear(slot[16:])
	binary.LittleEndian.PutUint64(slot[16:24], math.Float64bits(v))
	s.ring.CommitWrite()
	return true
}

// PushVec32 writes up to max payload float32 values into the ring with zero allocations.
func (s *SignalRing) PushVec32(signalID uint32, vec []float32, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 {
		return false
	}
	maxFloats := int(s.ring.RecordWords() - 4)
	if len(vec) == 0 || len(vec) > maxFloats || len(vec) > GSXRMaxVecFloats {
		return false
	}
	for _, f := range vec {
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
			return false
		}
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetVec32, signalID, targets, uint8(len(vec)), 0)
	for i, f := range vec {
		binary.LittleEndian.PutUint32(slot[16+i*4:20+i*4], math.Float32bits(f))
	}
	if end := 16 + len(vec)*4; end < len(slot) {
		clear(slot[end:])
	}
	s.ring.CommitWrite()
	return true
}

// PushString writes an inline UTF-8 string up to slot payload capacity.
func (s *SignalRing) PushString(signalID uint32, text string, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 {
		return false
	}
	maxBytes := int(s.ring.RecordBytes() - 16)
	if len(text) > maxBytes || len(text) > 255 {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetString, signalID, targets, uint8(len(text)), 0)
	copy(slot[16:], text)
	if end := 16 + len(text); end < len(slot) {
		clear(slot[end:])
	}
	s.ring.CommitWrite()
	return true
}

// PushNull writes a null/zero signal update into the ring.
func (s *SignalRing) PushNull(signalID uint32, targets uint8) bool {
	if s == nil || s.ring == nil || signalID == 0 {
		return false
	}
	slot, ok := s.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	s.writeHeader(slot, GSXROpSetNull, signalID, targets, 0, 0)
	clear(slot[16:])
	s.ring.CommitWrite()
	return true
}

// PushValue attempts a zero-JSON write of v into the ring. Returns false when
// v is a nested map/array or string exceeding slot inline payload capacity.
func (s *SignalRing) PushValue(signalID uint32, v vm.Value, targets uint8) bool {
	if v.IsMap() {
		return false
	}
	if v.IsList() {
		items := v.List()
		maxFloats := int(s.ring.RecordWords() - 4)
		if len(items) == 0 || len(items) > maxFloats || len(items) > 255 {
			return false
		}
		var tmp [GSXRMaxVecFloats]float32
		if len(items) > len(tmp) {
			return false
		}
		for i := range items {
			if items[i].Type != program.TypeFloat && items[i].Type != program.TypeInt {
				return false
			}
			tmp[i] = float32(items[i].Number())
		}
		return s.PushVec32(signalID, tmp[:len(items)], targets)
	}
	switch v.Type {
	case program.TypeBool:
		return s.PushBool(signalID, v.Truth(), targets)
	case program.TypeInt:
		return s.PushInt64(signalID, v.Int64(), targets)
	case program.TypeFloat:
		return s.PushFloat64(signalID, v.Number(), targets)
	case program.TypeString:
		return s.PushString(signalID, v.Text(), targets)
	default:
		return s.PushNull(signalID, targets)
	}
}

func decodeSignalRingSlot(slot []byte, dst *SignalRingRecord) {
	op := GSXRRingOp(binary.LittleEndian.Uint32(slot[0:4]))
	sigID := binary.LittleEndian.Uint32(slot[4:8])
	meta := binary.LittleEndian.Uint32(slot[8:12])
	rev := binary.LittleEndian.Uint32(slot[12:16])

	dst.Op = op
	dst.SignalID = sigID
	dst.Targets = uint8(meta & 0xFF)
	dst.Count = uint8((meta >> 8) & 0xFF)
	dst.BatchSeq = uint16((meta >> 16) & 0xFFFF)
	dst.Revision = rev
	dst.Bool = false
	dst.Int64 = 0
	dst.Float32 = 0
	dst.Float64 = 0
	dst.Text = ""

	switch op {
	case GSXROpSetBool:
		dst.Bool = binary.LittleEndian.Uint32(slot[16:20]) != 0
	case GSXROpSetInt64:
		dst.Int64 = int64(binary.LittleEndian.Uint64(slot[16:24]))
	case GSXROpSetFloat32:
		dst.Float32 = math.Float32frombits(binary.LittleEndian.Uint32(slot[16:20]))
	case GSXROpSetFloat64:
		dst.Float64 = math.Float64frombits(binary.LittleEndian.Uint64(slot[16:24]))
	case GSXROpSetVec32:
		n := int(dst.Count)
		maxSlots := (len(slot) - 16) / 4
		if n > maxSlots {
			n = maxSlots
		}
		if n > GSXRMaxVecFloats {
			n = GSXRMaxVecFloats
		}
		dst.Count = uint8(n)
		for i := 0; i < n; i++ {
			dst.Floats[i] = math.Float32frombits(binary.LittleEndian.Uint32(slot[16+i*4 : 20+i*4]))
		}
	case GSXROpSetString:
		n := int(dst.Count)
		maxBytes := len(slot) - 16
		if n > maxBytes {
			n = maxBytes
		}
		dst.Count = uint8(n)
		dst.Text = string(slot[16 : 16+n])
	}
}

// Pop reads and consumes the oldest record into dst.
func (s *SignalRing) Pop(dst *SignalRingRecord) bool {
	if s == nil || s.ring == nil || dst == nil {
		return false
	}
	slot, ok := s.ring.PeekReadSlot()
	if !ok {
		return false
	}
	decodeSignalRingSlot(slot, dst)
	s.ring.CommitRead()
	return true
}

// Drain consumes unread records in FIFO order until empty or fn returns false.
func (s *SignalRing) Drain(fn func(*SignalRingRecord) bool) uint32 {
	if s == nil || s.ring == nil || fn == nil {
		return 0
	}
	var rec SignalRingRecord
	var count uint32
	for {
		slot, ok := s.ring.PeekReadSlot()
		if !ok {
			break
		}
		decodeSignalRingSlot(slot, &rec)
		s.ring.CommitRead()
		count++
		if !fn(&rec) {
			break
		}
	}
	return count
}

// DrainToBridge drains all queued GSXR v1 ring updates into b.store in one
// atomic batch using s.table, with zero JSON allocations.
func (s *SignalRing) DrainToBridge(b *Bridge) (uint32, error) {
	if s == nil || s.ring == nil || b == nil {
		return 0, nil
	}
	if s.table == nil {
		return 0, errors.New("gsxr: signal table required to drain ring into bridge")
	}
	if s.ring.IsEmpty() {
		return 0, nil
	}
	if s.scratch == nil {
		s.scratch = make(map[string]vm.Value)
	} else {
		clear(s.scratch)
	}
	var count uint32
	var rec SignalRingRecord
	for offset := uint32(0); ; offset++ {
		slot, ok := s.ring.PeekReadSlotAt(offset)
		if !ok {
			break
		}
		decodeSignalRingSlot(slot, &rec)
		name, ok := s.table.Name(rec.SignalID)
		if !ok {
			// Preserve the queue: nothing is consumed or applied until
			// every pending record validates.
			return 0, fmt.Errorf("%w: %d", errGSXRUnknownSignal, rec.SignalID)
		}
		s.scratch[name] = rec.ToValue()
		count++
	}
	if count > 0 {
		s.ring.AdvanceTail(count)
	}
	if len(s.scratch) > 0 {
		defer b.beginBatchNotify()()
		b.store.SetBatch(s.scratch)
	}
	return count, nil
}

// ApplyGSXRFrame decodes a GSXR v2 binary frame and applies all signal updates
// into b.store with zero JSON parsing.
func (b *Bridge) ApplyGSXRFrame(frameBytes []byte, table *SignalTable) error {
	if b == nil {
		return errors.New("bridge is nil")
	}
	frame, err := DecodeGSXRFrame(frameBytes, table)
	if err != nil {
		return err
	}
	if len(frame.Entries) == 0 {
		return nil
	}
	values := make(map[string]vm.Value, len(frame.Entries))
	for i := range frame.Entries {
		e := &frame.Entries[i]
		name := strings.TrimSpace(e.Name)
		if name == "" && e.SignalID != 0 && table != nil {
			if resolved, ok := table.Name(e.SignalID); ok {
				name = resolved
			}
		}
		if blankSignalName(name) {
			if e.SignalID != 0 {
				return fmt.Errorf("%w: %d", errGSXRUnknownSignal, e.SignalID)
			}
			return errors.New("shared signal name required")
		}
		// Collect the last value per signal first: an earlier staged
		// change must not survive a later entry restoring the original.
		values[name] = e.Value
	}
	if frame.Flags&GSXRFrameFlagChangedOnly != 0 {
		for name, value := range values {
			if cur, ok := b.store.Get(name); ok && vm.EqualJSON(cur, value) {
				delete(values, name)
			}
		}
	}
	if len(values) == 0 {
		return nil
	}
	defer b.beginBatchNotify()()
	b.store.SetBatch(values)
	return nil
}

// EncodeSharedSignalsGSXR encodes the named shared signals from b.store into a
// zero-JSON GSXR v2 binary frame.
func (b *Bridge) EncodeSharedSignalsGSXR(seq uint32, names []string, table *SignalTable, targets uint8) ([]byte, error) {
	if b == nil {
		return nil, errors.New("bridge is nil")
	}
	entries := make([]GSXREntry, 0, len(names))
	for _, name := range names {
		if blankSignalName(name) {
			return nil, errors.New("shared signal name required")
		}
		val, ok := b.store.Get(name)
		if !ok {
			val = vm.ZeroValue(program.TypeAny)
		}
		var sigID uint32
		if table != nil {
			sigID = table.Register(name)
		}
		entries = append(entries, GSXREntry{
			SignalID: sigID,
			Name:     name,
			Targets:  normalizeTargets(targets),
			Value:    val,
		})
	}
	return EncodeGSXRFrame(seq, 0, entries)
}

// WriteSharedSignalsToRing pushes the named shared signals from b.store into ring
// using the fixed-stride GSXR v1 ring protocol. Signals that exceed inline ring
// limits or fail when the ring is full are returned in overflow so callers can
// ship them in a GSXR v2 frame.
func (b *Bridge) WriteSharedSignalsToRing(ring *SignalRing, names []string, targets uint8) (written uint32, overflow []GSXREntry) {
	if b == nil || ring == nil || ring.table == nil {
		return 0, nil
	}
	t := normalizeTargets(targets)
	for _, name := range names {
		if blankSignalName(name) {
			continue
		}
		val, ok := b.store.Get(name)
		if !ok {
			val = vm.ZeroValue(program.TypeAny)
		}
		sigID := ring.table.Register(name)
		if ring.PushValue(sigID, val, t) {
			written++
		} else {
			overflow = append(overflow, GSXREntry{
				SignalID: sigID,
				Name:     name,
				Targets:  t,
				Value:    val,
			})
		}
	}
	return written, overflow
}
