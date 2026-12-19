package engine

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"math/bits"
	"sync/atomic"
	"unsafe"
)

const (
	// RingMagic identifies a GoSX zero-copy binary ring buffer ("GSXR" LE).
	RingMagic uint32 = 0x52585347
	// RingVersion is the wire format version of the binary ring header.
	RingVersion uint32 = 1

	// RingHeaderWords is the 4-byte word count of the cache-line-aligned header.
	RingHeaderWords = 16
	// RingHeaderBytes is the byte length of the cache-line-aligned header (64 bytes).
	RingHeaderBytes = RingHeaderWords * 4

	// Header word indices (each 4 bytes, little-endian).
	RingWordMagic       = 0
	RingWordVersion     = 1
	RingWordCapacity    = 2
	RingWordRecordWords = 3
	RingWordHead        = 4
	RingWordTail        = 5
	RingWordDropped     = 6
	RingWordFlags       = 7
)

var (
	errRingInvalidConfig = errors.New("engine: ring capacity and record words must be positive")
	errRingTooLarge      = errors.New("engine: ring buffer size exceeds addressable limit")
	errRingBufferSmall   = errors.New("engine: ring buffer is too small or unaligned")
	errRingBadHeader     = errors.New("engine: ring buffer header is invalid or corrupt")
)

// RingHeader holds a snapshot of the 64-byte binary ring buffer header.
type RingHeader struct {
	Magic           uint32
	Version         uint32
	CapacityRecords uint32
	RecordWords     uint32
	Head            uint32
	Tail            uint32
	Dropped         uint32
	Flags           uint32
}

// Ring is a fixed-stride, zero-allocation SPSC binary ring buffer backed by a
// little-endian 4-byte-aligned byte slice. Head and Tail advance in
// [0, 2*CapacityRecords) so full capacity is usable for any positive record
// count without wraparound drift.
type Ring struct {
	buf         []byte
	capacity    uint32
	cap2        uint32
	recordWords uint32
	recordBytes uint32
}

// RingByteSize returns the total byte size required for a ring buffer with
// capacityRecords slots of recordWords 32-bit words each.
func RingByteSize(capacityRecords, recordWords uint32) (int, error) {
	if capacityRecords == 0 || recordWords == 0 {
		return 0, errRingInvalidConfig
	}
	maxPayload := uint64(math.MaxInt32 - RingHeaderBytes)
	recordBytes := uint64(recordWords) * 4
	if uint64(capacityRecords) > maxPayload/recordBytes {
		return 0, errRingTooLarge
	}
	return RingHeaderBytes + int(uint64(capacityRecords)*recordBytes), nil
}

// NewRing allocates and initializes a binary ring buffer.
func NewRing(capacityRecords, recordWords uint32) (*Ring, error) {
	size, err := RingByteSize(capacityRecords, recordWords)
	if err != nil {
		return nil, err
	}
	return InitRing(make([]byte, size), capacityRecords, recordWords)
}

// InitRing initializes a caller-provided backing byte slice as a binary ring
// buffer and returns a Ring view over it.
func InitRing(buf []byte, capacityRecords, recordWords uint32) (*Ring, error) {
	r := &Ring{}
	if err := r.InitInto(buf, capacityRecords, recordWords); err != nil {
		return nil, err
	}
	return r, nil
}

// InitInto initializes buf as a binary ring buffer and attaches r to it with
// zero heap allocations.
func (r *Ring) InitInto(buf []byte, capacityRecords, recordWords uint32) error {
	size, err := RingByteSize(capacityRecords, recordWords)
	if err != nil {
		return err
	}
	if len(buf) < size || len(buf)%4 != 0 || !ringBufAligned(buf) {
		return errRingBufferSmall
	}
	target := buf[:size]
	clear(target[:RingHeaderBytes])
	binary.LittleEndian.PutUint32(target[RingWordMagic*4:], RingMagic)
	binary.LittleEndian.PutUint32(target[RingWordVersion*4:], RingVersion)
	binary.LittleEndian.PutUint32(target[RingWordCapacity*4:], capacityRecords)
	binary.LittleEndian.PutUint32(target[RingWordRecordWords*4:], recordWords)
	r.buf = target
	r.capacity = capacityRecords
	r.cap2 = capacityRecords * 2
	r.recordWords = recordWords
	r.recordBytes = recordWords * 4
	return nil
}

// OpenRing validates an existing binary ring buffer and returns a Ring view
// over buf without clearing or resetting its contents.
func OpenRing(buf []byte) (*Ring, error) {
	r := &Ring{}
	if err := r.OpenInto(buf); err != nil {
		return nil, err
	}
	return r, nil
}

// OpenInto validates buf and attaches r to it with zero heap allocations.
func (r *Ring) OpenInto(buf []byte) error {
	if len(buf) < RingHeaderBytes || len(buf)%4 != 0 || !ringBufAligned(buf) {
		return errRingBufferSmall
	}
	magic := binary.LittleEndian.Uint32(buf[RingWordMagic*4:])
	version := binary.LittleEndian.Uint32(buf[RingWordVersion*4:])
	capacity := binary.LittleEndian.Uint32(buf[RingWordCapacity*4:])
	recordWords := binary.LittleEndian.Uint32(buf[RingWordRecordWords*4:])
	if magic != RingMagic || version != RingVersion {
		return fmt.Errorf("%w: magic=0x%08x version=%d", errRingBadHeader, magic, version)
	}
	size, err := RingByteSize(capacity, recordWords)
	if err != nil {
		return fmt.Errorf("%w: %v", errRingBadHeader, err)
	}
	if len(buf) < size {
		return errRingBufferSmall
	}
	cap2 := capacity * 2
	head := binary.LittleEndian.Uint32(buf[RingWordHead*4:])
	tail := binary.LittleEndian.Uint32(buf[RingWordTail*4:])
	if head >= cap2 || tail >= cap2 || ringUsed(head, tail, cap2) > capacity {
		return fmt.Errorf("%w: head=%d tail=%d cap=%d", errRingBadHeader, head, tail, capacity)
	}
	r.buf = buf[:size]
	r.capacity = capacity
	r.cap2 = cap2
	r.recordWords = recordWords
	r.recordBytes = recordWords * 4
	return nil
}

// Bytes returns the underlying backing byte slice containing the 64-byte header
// followed by CapacityRecords fixed-stride record slots.
func (r *Ring) Bytes() []byte {
	if r == nil {
		return nil
	}
	return r.buf
}

// Capacity returns the maximum number of records the ring can hold at once.
func (r *Ring) Capacity() uint32 {
	if r == nil {
		return 0
	}
	return r.capacity
}

// RecordWords returns the number of 32-bit words in each fixed-stride record.
func (r *Ring) RecordWords() uint32 {
	if r == nil {
		return 0
	}
	return r.recordWords
}

// RecordBytes returns the byte stride of each record.
func (r *Ring) RecordBytes() uint32 {
	if r == nil {
		return 0
	}
	return r.recordBytes
}

// Header reads a snapshot of the ring buffer's binary header.
func (r *Ring) Header() RingHeader {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return RingHeader{}
	}
	_ = r.buf[RingHeaderBytes-1]
	return RingHeader{
		Magic:           r.loadWord(RingWordMagic),
		Version:         r.loadWord(RingWordVersion),
		CapacityRecords: r.loadWord(RingWordCapacity),
		RecordWords:     r.loadWord(RingWordRecordWords),
		Head:            r.loadWord(RingWordHead),
		Tail:            r.loadWord(RingWordTail),
		Dropped:         r.loadWord(RingWordDropped),
		Flags:           r.loadWord(RingWordFlags),
	}
}

// Head returns the current producer cursor.
func (r *Ring) Head() uint32 {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return 0
	}
	return r.loadWord(RingWordHead)
}

// Tail returns the current consumer cursor.
func (r *Ring) Tail() uint32 {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return 0
	}
	return r.loadWord(RingWordTail)
}

// Dropped returns the cumulative count of records dropped when the ring was full.
func (r *Ring) Dropped() uint32 {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return 0
	}
	return r.loadWord(RingWordDropped)
}

// SetFlags updates the header flags word.
func (r *Ring) SetFlags(flags uint32) {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return
	}
	r.storeWord(RingWordFlags, flags)
}

// Len returns the number of unread records currently in the ring.
// With concurrent writes or reads it samples the two cursors separately.
// Len, Free and Dropped do not form an atomic snapshot.
func (r *Ring) Len() uint32 {
	if r == nil || len(r.buf) < RingHeaderBytes || r.capacity == 0 {
		return 0
	}
	head := r.loadWord(RingWordHead)
	tail := r.loadWord(RingWordTail)
	if head >= r.cap2 || tail >= r.cap2 {
		return 0
	}
	used := ringUsed(head, tail, r.cap2)
	if used > r.capacity {
		return r.capacity
	}
	return used
}

// Free returns the number of free record slots available for writing.
func (r *Ring) Free() uint32 {
	if r == nil || r.capacity == 0 {
		return 0
	}
	used := r.Len()
	if used >= r.capacity {
		return 0
	}
	return r.capacity - used
}

// IsEmpty reports whether the ring contains zero unread records.
func (r *Ring) IsEmpty() bool {
	return r.Len() == 0
}

// IsFull reports whether the ring has no free record slots.
func (r *Ring) IsFull() bool {
	return r != nil && r.capacity > 0 && r.Len() >= r.capacity
}

// Reset clears Head, Tail, and Dropped back to zero.
func (r *Ring) Reset() {
	if r == nil || len(r.buf) < RingHeaderBytes {
		return
	}
	r.storeWord(RingWordHead, 0)
	r.storeWord(RingWordTail, 0)
	r.storeWord(RingWordDropped, 0)
}

// AcquireWriteSlot returns a direct sub-slice into the next writable record
// slot without advancing Head. If the ring is full, Dropped is incremented and
// false is returned. Call CommitWrite after populating the returned slot.
func (r *Ring) AcquireWriteSlot() ([]byte, bool) {
	if r == nil || r.capacity == 0 || len(r.buf) < RingHeaderBytes {
		return nil, false
	}
	head := r.loadWord(RingWordHead)
	tail := r.loadWord(RingWordTail)
	if head >= r.cap2 || tail >= r.cap2 {
		return nil, false
	}
	if ringUsed(head, tail, r.cap2) >= r.capacity {
		r.addWord(RingWordDropped, 1)
		return nil, false
	}
	slot := head
	if slot >= r.capacity {
		slot -= r.capacity
	}
	off := RingHeaderBytes + int(slot)*int(r.recordBytes)
	return r.buf[off : off+int(r.recordBytes)], true
}

// CommitWrite advances Head by one slot after AcquireWriteSlot succeeded.
func (r *Ring) CommitWrite() {
	if r == nil || r.capacity == 0 || len(r.buf) < RingHeaderBytes {
		return
	}
	head := r.loadWord(RingWordHead) + 1
	if head >= r.cap2 {
		head = 0
	}
	r.storeWord(RingWordHead, head)
}

// PeekReadSlot returns a direct sub-slice into the oldest unread record slot
// without advancing Tail, or false if the ring is empty.
func (r *Ring) PeekReadSlot() ([]byte, bool) {
	return r.PeekReadSlotAt(0)
}

// PeekReadSlotAt returns a direct sub-slice into the unread record slot at
// logical offset from Tail, or false if offset >= Len().
func (r *Ring) PeekReadSlotAt(offset uint32) ([]byte, bool) {
	if r == nil || r.capacity == 0 || len(r.buf) < RingHeaderBytes {
		return nil, false
	}
	head := r.loadWord(RingWordHead)
	tail := r.loadWord(RingWordTail)
	if head >= r.cap2 || tail >= r.cap2 {
		return nil, false
	}
	used := ringUsed(head, tail, r.cap2)
	if offset >= used || used > r.capacity {
		return nil, false
	}
	pos := tail + offset
	if pos >= r.cap2 {
		pos -= r.cap2
	}
	if pos >= r.capacity {
		pos -= r.capacity
	}
	off := RingHeaderBytes + int(pos)*int(r.recordBytes)
	return r.buf[off : off+int(r.recordBytes)], true
}

// CommitRead advances Tail by one slot.
func (r *Ring) CommitRead() {
	if r == nil || r.capacity == 0 || len(r.buf) < RingHeaderBytes {
		return
	}
	tail := r.loadWord(RingWordTail) + 1
	if tail >= r.cap2 {
		tail = 0
	}
	r.storeWord(RingWordTail, tail)
}

// AdvanceTail advances Tail by up to n unread records and returns the count
// actually consumed.
func (r *Ring) AdvanceTail(n uint32) uint32 {
	if r == nil || r.capacity == 0 || len(r.buf) < RingHeaderBytes {
		return 0
	}
	head := r.loadWord(RingWordHead)
	tail := r.loadWord(RingWordTail)
	if head >= r.cap2 || tail >= r.cap2 {
		return 0
	}
	used := ringUsed(head, tail, r.cap2)
	if used > r.capacity {
		used = r.capacity
	}
	if n > used {
		n = used
	}
	if n == 0 {
		return 0
	}
	next := tail + n
	if next >= r.cap2 {
		next -= r.cap2
	}
	r.storeWord(RingWordTail, next)
	return n
}

// PushWords writes up to RecordWords 32-bit words into the next record slot,
// zero-padding any trailing words in the slot. Returns false if full or if
// len(words) exceeds RecordWords.
func (r *Ring) PushWords(words []uint32) bool {
	if r == nil || uint32(len(words)) > r.recordWords {
		return false
	}
	slot, ok := r.AcquireWriteSlot()
	if !ok {
		return false
	}
	_ = slot[int(r.recordBytes)-1]
	for i, w := range words {
		binary.LittleEndian.PutUint32(slot[i*4:], w)
	}
	if len(words)*4 < len(slot) {
		clear(slot[len(words)*4:])
	}
	r.CommitWrite()
	return true
}

// PopWords reads the oldest unread record into dst (up to len(dst) words) and
// advances Tail. Returns false if the ring is empty or dst is shorter than
// RecordWords.
func (r *Ring) PopWords(dst []uint32) bool {
	if r == nil || uint32(len(dst)) < r.recordWords {
		return false
	}
	slot, ok := r.PeekReadSlot()
	if !ok {
		return false
	}
	_ = slot[int(r.recordBytes)-1]
	n := int(r.recordWords)
	_ = dst[n-1]
	for i := 0; i < n; i++ {
		dst[i] = binary.LittleEndian.Uint32(slot[i*4:])
	}
	r.CommitRead()
	return true
}

// PushBytes writes up to RecordBytes bytes into the next record slot,
// zero-padding any trailing bytes. Returns false if full or if len(record)
// exceeds RecordBytes.
func (r *Ring) PushBytes(record []byte) bool {
	if r == nil || uint32(len(record)) > r.recordBytes {
		return false
	}
	slot, ok := r.AcquireWriteSlot()
	if !ok {
		return false
	}
	copy(slot, record)
	if len(record) < len(slot) {
		clear(slot[len(record):])
	}
	r.CommitWrite()
	return true
}

// PopBytes copies the oldest unread record into dst and advances Tail. Returns
// false if empty or len(dst) < RecordBytes.
func (r *Ring) PopBytes(dst []byte) bool {
	if r == nil || uint32(len(dst)) < r.recordBytes {
		return false
	}
	slot, ok := r.PeekReadSlot()
	if !ok {
		return false
	}
	copy(dst, slot)
	r.CommitRead()
	return true
}

// The header cursors are shared between a producer and a consumer that may run
// on different goroutines, OS threads or Web Workers (the same bytes can sit in
// a SharedArrayBuffer that JavaScript reads with Atomics). Every access to a
// header word therefore goes through sync/atomic: the producer fills a slot and
// then publishes it with a release store of Head; the consumer loads Head with
// acquire semantics before it reads the slot, and releases the slot back with a
// store of Tail. On a big-endian host the same aligned atomic accesses
// are used with the value byte-swapped, because the shared format is
// little-endian; addition there is a compare-and-swap loop on the
// swapped representation.
//
// On js/wasm the Go toolchain compiles sync/atomic to plain loads and stores,
// because Go runs on one wasm thread. That is correct for Go-only use. Ordering
// against a JavaScript worker still relies on the JavaScript side using
// Atomics, as client/runtime/host/engine-worker.ts does.
var nativeLittleEndian = func() bool {
	x := uint16(1)
	return *(*byte)(unsafe.Pointer(&x)) == 1
}()

func ringBufAligned(buf []byte) bool {
	return len(buf) == 0 || uintptr(unsafe.Pointer(&buf[0]))%4 == 0
}

func (r *Ring) loadWord(word int) uint32 {
	v := atomic.LoadUint32((*uint32)(unsafe.Pointer(&r.buf[word*4])))
	if !nativeLittleEndian {
		return bits.ReverseBytes32(v)
	}
	return v
}

func (r *Ring) storeWord(word int, v uint32) {
	if !nativeLittleEndian {
		v = bits.ReverseBytes32(v)
	}
	atomic.StoreUint32((*uint32)(unsafe.Pointer(&r.buf[word*4])), v)
}

func (r *Ring) addWord(word int, delta uint32) {
	if !nativeLittleEndian {
		ptr := (*uint32)(unsafe.Pointer(&r.buf[word*4]))
		for {
			old := atomic.LoadUint32(ptr)
			next := bits.ReverseBytes32(bits.ReverseBytes32(old) + delta)
			if atomic.CompareAndSwapUint32(ptr, old, next) {
				return
			}
		}
	}
	atomic.AddUint32((*uint32)(unsafe.Pointer(&r.buf[word*4])), delta)
}

func ringUsed(head, tail, cap2 uint32) uint32 {
	if head >= tail {
		return head - tail
	}
	return cap2 - tail + head
}
