package scene

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"

	"m31labs.dev/gosx/engine"
)

// CommandRingOp identifies the operation carried by a fixed-stride command
// ring record. Numeric values are wire-stable and read directly by JS.
type CommandRingOp uint32

const (
	// CommandRingOpTransform updates an entity's transform (mat4, TRS, or mat3).
	CommandRingOpTransform CommandRingOp = 1
	// CommandRingOpVisibility updates an entity's visibility and flags.
	CommandRingOpVisibility CommandRingOp = 2
	// CommandRingOpScalar updates one or more float32 values in a material or
	// scalar slot on an entity.
	CommandRingOpScalar CommandRingOp = 3
)

const (
	// CommandRingRecordWords is the fixed 32-bit word stride per command record
	// (4 header words + 16 float32 payload words = 80 bytes).
	CommandRingRecordWords = 20
	// CommandRingRecordBytes is the byte stride of each command record (80 bytes).
	CommandRingRecordBytes = CommandRingRecordWords * 4
	// CommandRingMaxScalars is the maximum number of float32 values a single
	// CommandRingOpScalar record can carry.
	CommandRingMaxScalars = 16

	// Record word offsets relative to the start of a record slot.
	commandRingWordOp       = 0
	commandRingWordEntityID = 1
	commandRingWordArg0     = 2
	commandRingWordArg1     = 3
	commandRingWordPayload  = 4

	// Transform payload modes stored in Arg0 (Flags) for CommandRingOpTransform.
	CommandRingTransformMat4 uint32 = 0
	CommandRingTransformTRS  uint32 = 1
	CommandRingTransformMat3 uint32 = 2

	// CommandRingFlagVisible is bit 0 of Flags for CommandRingOpVisibility.
	CommandRingFlagVisible uint32 = 1 << 0
)

var (
	errCommandRingBadStride = errors.New("scene: command ring record stride mismatch")
)

// CommandRingRecord is a decoded fixed-stride command ring entry.
// Arg0/Flags holds transform mode, visibility flags, or scalar slot index.
// Arg1/Count holds transform subflags, visibility layer mask, or scalar count.
type CommandRingRecord struct {
	Op       CommandRingOp
	EntityID uint32
	Flags    uint32
	Count    uint32
	Values   [CommandRingMaxScalars]float32
}

// CommandRing encodes and decodes zero-allocation scene entity updates over an
// engine.Ring binary ring buffer.
type CommandRing struct {
	ring    *engine.Ring
	scratch CommandRingRecord
}

// NewCommandRing allocates a command ring sized for capacityRecords entries.
func NewCommandRing(capacityRecords uint32) (*CommandRing, error) {
	ring, err := engine.NewRing(capacityRecords, CommandRingRecordWords)
	if err != nil {
		return nil, err
	}
	return &CommandRing{ring: ring}, nil
}

// InitCommandRing initializes caller-owned buf as a command ring with
// capacityRecords entries.
func InitCommandRing(buf []byte, capacityRecords uint32) (*CommandRing, error) {
	ring, err := engine.InitRing(buf, capacityRecords, CommandRingRecordWords)
	if err != nil {
		return nil, err
	}
	return &CommandRing{ring: ring}, nil
}

// OpenCommandRing attaches to an existing command ring buffer after validating
// its header and record stride.
func OpenCommandRing(buf []byte) (*CommandRing, error) {
	ring, err := engine.OpenRing(buf)
	if err != nil {
		return nil, err
	}
	if ring.RecordWords() != CommandRingRecordWords {
		return nil, fmt.Errorf("%w: got %d words, want %d", errCommandRingBadStride, ring.RecordWords(), CommandRingRecordWords)
	}
	return &CommandRing{ring: ring}, nil
}

// Ring returns the underlying generic binary ring buffer.
func (c *CommandRing) Ring() *engine.Ring {
	if c == nil {
		return nil
	}
	return c.ring
}

// Bytes returns the underlying 4-byte-aligned backing byte slice.
func (c *CommandRing) Bytes() []byte {
	if c == nil || c.ring == nil {
		return nil
	}
	return c.ring.Bytes()
}

// Header returns a snapshot of the binary ring header.
func (c *CommandRing) Header() engine.RingHeader {
	if c == nil || c.ring == nil {
		return engine.RingHeader{}
	}
	return c.ring.Header()
}

// Cap returns the capacity in records.
func (c *CommandRing) Cap() uint32 {
	if c == nil || c.ring == nil {
		return 0
	}
	return c.ring.Capacity()
}

// Len returns the number of unread command records.
func (c *CommandRing) Len() uint32 {
	if c == nil || c.ring == nil {
		return 0
	}
	return c.ring.Len()
}

// Free returns the number of writable command record slots remaining.
func (c *CommandRing) Free() uint32 {
	if c == nil || c.ring == nil {
		return 0
	}
	return c.ring.Free()
}

// Dropped returns the number of commands dropped because the ring was full.
func (c *CommandRing) Dropped() uint32 {
	if c == nil || c.ring == nil {
		return 0
	}
	return c.ring.Dropped()
}

// Reset clears Head, Tail, and Dropped back to zero.
func (c *CommandRing) Reset() {
	if c != nil && c.ring != nil {
		c.ring.Reset()
	}
}

// WriteTransformMat4 appends a column-major 4x4 float32 transform for entityID.
// Returns false if the ring is full or any matrix entry is non-finite.
func (c *CommandRing) WriteTransformMat4(entityID uint32, mat4 [16]float32) bool {
	if c == nil || c.ring == nil || !allFinite32(mat4[:]) {
		return false
	}
	return c.writeFloats(CommandRingOpTransform, entityID, CommandRingTransformMat4, 16, mat4[:])
}

// WriteTransformTRS appends position, rotation (Euler radians), and scale for
// entityID in 9 float32 values [px,py,pz, rx,ry,rz, sx,sy,sz].
func (c *CommandRing) WriteTransformTRS(entityID uint32, pos, rot, scale [3]float32) bool {
	if c == nil || c.ring == nil || !allFinite32(pos[:]) || !allFinite32(rot[:]) || !allFinite32(scale[:]) {
		return false
	}
	slot, ok := c.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	_ = slot[CommandRingRecordBytes-1]
	writeRecordHeader(slot, CommandRingOpTransform, entityID, CommandRingTransformTRS, 9)
	writeFloat32At(slot, commandRingWordPayload+0, pos[0])
	writeFloat32At(slot, commandRingWordPayload+1, pos[1])
	writeFloat32At(slot, commandRingWordPayload+2, pos[2])
	writeFloat32At(slot, commandRingWordPayload+3, rot[0])
	writeFloat32At(slot, commandRingWordPayload+4, rot[1])
	writeFloat32At(slot, commandRingWordPayload+5, rot[2])
	writeFloat32At(slot, commandRingWordPayload+6, scale[0])
	writeFloat32At(slot, commandRingWordPayload+7, scale[1])
	writeFloat32At(slot, commandRingWordPayload+8, scale[2])
	clear(slot[(commandRingWordPayload+9)*4:])
	c.ring.CommitWrite()
	return true
}

// WriteTransformMat3 appends a column-major 3x3 float32 matrix for entityID.
func (c *CommandRing) WriteTransformMat3(entityID uint32, mat3 [9]float32) bool {
	if c == nil || c.ring == nil || !allFinite32(mat3[:]) {
		return false
	}
	return c.writeFloats(CommandRingOpTransform, entityID, CommandRingTransformMat3, 9, mat3[:])
}

// WriteVisibility appends a visibility/flags command for entityID. Bit 0 of the
// written flags word is set iff visible is true, merged with flags.
func (c *CommandRing) WriteVisibility(entityID uint32, visible bool, flags uint32) bool {
	return c.WriteVisibilityMask(entityID, visible, flags, 0)
}

// WriteVisibilityMask appends a visibility/flags command with an auxiliary
// layer mask for entityID.
func (c *CommandRing) WriteVisibilityMask(entityID uint32, visible bool, flags, layerMask uint32) bool {
	if c == nil || c.ring == nil {
		return false
	}
	if visible {
		flags |= CommandRingFlagVisible
	} else {
		flags &^= CommandRingFlagVisible
	}
	slot, ok := c.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	_ = slot[CommandRingRecordBytes-1]
	writeRecordHeader(slot, CommandRingOpVisibility, entityID, flags, layerMask)
	clear(slot[commandRingWordPayload*4:])
	c.ring.CommitWrite()
	return true
}

// WriteScalar appends a single float32 scalar update for entityID and slot.
func (c *CommandRing) WriteScalar(entityID, scalarSlot uint32, value float32) bool {
	if c == nil || c.ring == nil || !isFinite32(value) {
		return false
	}
	slot, ok := c.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	_ = slot[CommandRingRecordBytes-1]
	writeRecordHeader(slot, CommandRingOpScalar, entityID, scalarSlot, 1)
	writeFloat32At(slot, commandRingWordPayload, value)
	clear(slot[(commandRingWordPayload+1)*4:])
	c.ring.CommitWrite()
	return true
}

// WriteScalars appends 1..16 float32 scalar values for entityID and scalarSlot.
func (c *CommandRing) WriteScalars(entityID, scalarSlot uint32, values []float32) bool {
	if c == nil || c.ring == nil || len(values) == 0 || len(values) > CommandRingMaxScalars || !allFinite32(values) {
		return false
	}
	return c.writeFloats(CommandRingOpScalar, entityID, scalarSlot, uint32(len(values)), values)
}

// WriteRecord appends a generic CommandRingRecord. Returns false if the ring is
// full or the record carries an unknown op or non-finite values.
func (c *CommandRing) WriteRecord(rec *CommandRingRecord) bool {
	if c == nil || c.ring == nil || rec == nil {
		return false
	}
	count := rec.Count
	var payloadLen int
	switch rec.Op {
	case CommandRingOpTransform:
		switch rec.Flags {
		case CommandRingTransformMat4:
			payloadLen = 16
		case CommandRingTransformTRS, CommandRingTransformMat3:
			payloadLen = 9
		default:
			return false
		}
		if count == 0 {
			count = uint32(payloadLen)
		}
	case CommandRingOpVisibility:
		payloadLen = 0
	case CommandRingOpScalar:
		if count == 0 || count > CommandRingMaxScalars {
			return false
		}
		payloadLen = int(count)
	default:
		return false
	}
	if payloadLen > 0 && !allFinite32(rec.Values[:payloadLen]) {
		return false
	}
	return c.writeFloats(rec.Op, rec.EntityID, rec.Flags, count, rec.Values[:payloadLen])
}

// ReadRecord pops the oldest unread command record into dst with zero
// allocations. Returns false if the ring is empty.
func (c *CommandRing) ReadRecord(dst *CommandRingRecord) bool {
	if c == nil || c.ring == nil || dst == nil {
		return false
	}
	slot, ok := c.ring.PeekReadSlot()
	if !ok {
		return false
	}
	decodeRecordSlot(slot, dst)
	c.ring.CommitRead()
	return true
}

// PeekRecord reads the oldest unread command record into dst without advancing
// Tail. Returns false if the ring is empty.
func (c *CommandRing) PeekRecord(dst *CommandRingRecord) bool {
	if c == nil || c.ring == nil || dst == nil {
		return false
	}
	slot, ok := c.ring.PeekReadSlot()
	if !ok {
		return false
	}
	decodeRecordSlot(slot, dst)
	return true
}

// Drain iterates over all unread records in FIFO order, passing a reused
// record buffer to fn. Stops early if fn returns false and advances Tail only
// for records accepted by fn (when fn returns true).
func (c *CommandRing) Drain(fn func(rec *CommandRingRecord) bool) uint32 {
	if c == nil || c.ring == nil || fn == nil {
		return 0
	}
	var count uint32
	for {
		slot, ok := c.ring.PeekReadSlot()
		if !ok {
			break
		}
		decodeRecordSlot(slot, &c.scratch)
		if !fn(&c.scratch) {
			break
		}
		c.ring.CommitRead()
		count++
	}
	return count
}

func (c *CommandRing) writeFloats(op CommandRingOp, entityID, arg0, arg1 uint32, vals []float32) bool {
	slot, ok := c.ring.AcquireWriteSlot()
	if !ok {
		return false
	}
	_ = slot[CommandRingRecordBytes-1]
	writeRecordHeader(slot, op, entityID, arg0, arg1)
	for i, v := range vals {
		writeFloat32At(slot, commandRingWordPayload+i, v)
	}
	usedBytes := (commandRingWordPayload + len(vals)) * 4
	if usedBytes < CommandRingRecordBytes {
		clear(slot[usedBytes:])
	}
	c.ring.CommitWrite()
	return true
}

func writeRecordHeader(slot []byte, op CommandRingOp, entityID, arg0, arg1 uint32) {
	binary.LittleEndian.PutUint32(slot[commandRingWordOp*4:], uint32(op))
	binary.LittleEndian.PutUint32(slot[commandRingWordEntityID*4:], entityID)
	binary.LittleEndian.PutUint32(slot[commandRingWordArg0*4:], arg0)
	binary.LittleEndian.PutUint32(slot[commandRingWordArg1*4:], arg1)
}

func writeFloat32At(slot []byte, wordIdx int, v float32) {
	binary.LittleEndian.PutUint32(slot[wordIdx*4:], math.Float32bits(v))
}

func decodeRecordSlot(slot []byte, dst *CommandRingRecord) {
	_ = slot[CommandRingRecordBytes-1]
	dst.Op = CommandRingOp(binary.LittleEndian.Uint32(slot[commandRingWordOp*4:]))
	dst.EntityID = binary.LittleEndian.Uint32(slot[commandRingWordEntityID*4:])
	dst.Flags = binary.LittleEndian.Uint32(slot[commandRingWordArg0*4:])
	dst.Count = binary.LittleEndian.Uint32(slot[commandRingWordArg1*4:])
	for i := 0; i < CommandRingMaxScalars; i++ {
		dst.Values[i] = math.Float32frombits(binary.LittleEndian.Uint32(slot[(commandRingWordPayload+i)*4:]))
	}
}

func isFinite32(v float32) bool {
	return (math.Float32bits(v) & 0x7F800000) != 0x7F800000
}

func allFinite32(vals []float32) bool {
	for _, v := range vals {
		if !isFinite32(v) {
			return false
		}
	}
	return true
}
