package compositor

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sort"
)

const (
	woffMagic               uint32 = 0x774F4646 // "wOFF"
	woffHeaderSize                 = 44
	woffTableEntrySize             = 20
	sfntHeaderSize                 = 12
	sfntTableRecordSize            = 16
	maxWOFFDecompressedSize uint64 = 16 << 20 // 16 MiB cap against malformed/zip-bomb inputs
)

type woffTableDirEntry struct {
	tag          uint32
	offset       uint32
	compLength   uint32
	origLength   uint32
	origChecksum uint32
	data         []byte
}

func isWOFF1(data []byte) bool {
	return len(data) >= 4 && binary.BigEndian.Uint32(data[:4]) == woffMagic
}

// DecodeWOFF1 decodes a WOFF 1.0 web font ("wOFF", magic 0x774F4646) into a
// standard SFNT (.ttf/.otf) byte slice using only the Go standard library.
// Strict bounds checks and a 16 MiB decompressed size cap protect against
// malformed or zip-bomb inputs.
func DecodeWOFF1(data []byte) ([]byte, error) {
	if len(data) < woffHeaderSize {
		return nil, fmt.Errorf("nativegpu: WOFF1 header too short (%d bytes)", len(data))
	}
	sig := binary.BigEndian.Uint32(data[0:4])
	if sig != woffMagic {
		return nil, fmt.Errorf("nativegpu: invalid WOFF1 magic 0x%08x", sig)
	}

	flavor := binary.BigEndian.Uint32(data[4:8])
	length := binary.BigEndian.Uint32(data[8:12])
	numTables := binary.BigEndian.Uint16(data[12:14])
	reserved := binary.BigEndian.Uint16(data[14:16])
	totalSfntSize := binary.BigEndian.Uint32(data[16:20])
	// majorVersion := binary.BigEndian.Uint16(data[20:22])
	// minorVersion := binary.BigEndian.Uint16(data[22:24])
	metaOffset := binary.BigEndian.Uint32(data[24:28])
	metaLength := binary.BigEndian.Uint32(data[28:32])
	// metaOrigLength := binary.BigEndian.Uint32(data[32:36])
	privOffset := binary.BigEndian.Uint32(data[36:40])
	privLength := binary.BigEndian.Uint32(data[40:44])

	dataLen := uint64(len(data))
	if uint64(length) != dataLen {
		return nil, fmt.Errorf("nativegpu: WOFF1 declared length %d != buffer length %d", length, len(data))
	}
	if numTables == 0 {
		return nil, errors.New("nativegpu: WOFF1 font has zero tables")
	}
	if reserved != 0 {
		return nil, fmt.Errorf("nativegpu: WOFF1 reserved field must be 0, got %d", reserved)
	}
	if uint64(totalSfntSize) > maxWOFFDecompressedSize {
		return nil, fmt.Errorf("nativegpu: WOFF1 totalSfntSize %d exceeds %d-byte limit", totalSfntSize, maxWOFFDecompressedSize)
	}
	if metaLength > 0 && (uint64(metaOffset)+uint64(metaLength) > dataLen || uint64(metaOffset) < woffHeaderSize) {
		return nil, errors.New("nativegpu: WOFF1 metadata block out of bounds")
	}
	if privLength > 0 && (uint64(privOffset)+uint64(privLength) > dataLen || uint64(privOffset) < woffHeaderSize) {
		return nil, errors.New("nativegpu: WOFF1 private block out of bounds")
	}

	dirEnd := uint64(woffHeaderSize) + uint64(numTables)*uint64(woffTableEntrySize)
	if dirEnd > dataLen {
		return nil, errors.New("nativegpu: WOFF1 table directory extends beyond file end")
	}

	entries := make([]woffTableDirEntry, numTables)
	seenTags := make(map[uint32]struct{}, numTables)
	totalSFNT := uint64(sfntHeaderSize) + uint64(numTables)*uint64(sfntTableRecordSize)
	if totalSFNT > maxWOFFDecompressedSize {
		return nil, fmt.Errorf("nativegpu: WOFF1 SFNT header exceeds %d-byte limit", maxWOFFDecompressedSize)
	}

	for i := 0; i < int(numTables); i++ {
		base := woffHeaderSize + i*woffTableEntrySize
		e := woffTableDirEntry{
			tag:          binary.BigEndian.Uint32(data[base : base+4]),
			offset:       binary.BigEndian.Uint32(data[base+4 : base+8]),
			compLength:   binary.BigEndian.Uint32(data[base+8 : base+12]),
			origLength:   binary.BigEndian.Uint32(data[base+12 : base+16]),
			origChecksum: binary.BigEndian.Uint32(data[base+16 : base+20]),
		}
		if _, dup := seenTags[e.tag]; dup {
			return nil, fmt.Errorf("nativegpu: WOFF1 duplicate table tag 0x%08x", e.tag)
		}
		seenTags[e.tag] = struct{}{}

		if uint64(e.offset) < dirEnd {
			return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x offset %d overlaps directory", e.tag, e.offset)
		}
		if uint64(e.offset)+uint64(e.compLength) > dataLen {
			return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x extends beyond file end", e.tag)
		}
		if e.compLength > e.origLength {
			return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x compLength %d > origLength %d", e.tag, e.compLength, e.origLength)
		}
		if uint64(e.origLength) > maxWOFFDecompressedSize {
			return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x origLength %d exceeds limit", e.tag, e.origLength)
		}

		padded := (uint64(e.origLength) + 3) &^ 3
		if padded > maxWOFFDecompressedSize-totalSFNT {
			return nil, fmt.Errorf("nativegpu: WOFF1 decompressed font exceeds %d-byte limit", maxWOFFDecompressedSize)
		}
		totalSFNT += padded

		raw := data[e.offset : e.offset+e.compLength]
		if e.compLength < e.origLength {
			zr, err := zlib.NewReader(bytes.NewReader(raw))
			if err != nil {
				return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x zlib open: %w", e.tag, err)
			}
			// Read at most origLength+1 bytes to detect zip bombs that lie about origLength.
			out, rerr := io.ReadAll(io.LimitReader(zr, int64(e.origLength)+1))
			cerr := zr.Close()
			if rerr != nil {
				return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x zlib read: %w", e.tag, rerr)
			}
			if cerr != nil {
				return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x zlib close: %w", e.tag, cerr)
			}
			if uint64(len(out)) != uint64(e.origLength) {
				return nil, fmt.Errorf("nativegpu: WOFF1 table 0x%08x decompressed size %d != origLength %d", e.tag, len(out), e.origLength)
			}
			e.data = out
		} else {
			e.data = raw
		}

		entries[i] = e
	}

	if totalSfntSize != 0 && uint64(totalSfntSize) != totalSFNT {
		return nil, fmt.Errorf("nativegpu: WOFF1 totalSfntSize %d != computed SFNT size %d", totalSfntSize, totalSFNT)
	}

	// SFNT table records must be sorted in ascending tag order.
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].tag < entries[j].tag
	})

	out := make([]byte, totalSFNT)
	maxPow2 := 1
	entrySelector := 0
	for maxPow2*2 <= int(numTables) {
		maxPow2 *= 2
		entrySelector++
	}
	searchRange := uint16(maxPow2 * 16)
	rangeShift := uint16(int(numTables)*16 - int(searchRange))

	binary.BigEndian.PutUint32(out[0:4], flavor)
	binary.BigEndian.PutUint16(out[4:6], numTables)
	binary.BigEndian.PutUint16(out[6:8], searchRange)
	binary.BigEndian.PutUint16(out[8:10], uint16(entrySelector))
	binary.BigEndian.PutUint16(out[10:12], rangeShift)

	dataOffset := sfntHeaderSize + int(numTables)*sfntTableRecordSize
	for i, e := range entries {
		rec := sfntHeaderSize + i*sfntTableRecordSize
		binary.BigEndian.PutUint32(out[rec:rec+4], e.tag)
		binary.BigEndian.PutUint32(out[rec+4:rec+8], e.origChecksum)
		binary.BigEndian.PutUint32(out[rec+8:rec+12], uint32(dataOffset))
		binary.BigEndian.PutUint32(out[rec+12:rec+16], e.origLength)

		copy(out[dataOffset:], e.data)
		padded := (len(e.data) + 3) &^ 3
		dataOffset += padded
	}

	return out, nil
}
