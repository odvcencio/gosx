package compositor

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sort"

	"github.com/andybalholm/brotli"
)

const (
	woff2Magic  uint32 = 0x774F4632 // "wOF2"
	woff2HdrLen        = 48

	woff2TagGlyf uint32 = 0x676C7966 // "glyf"
	woff2TagLoca uint32 = 0x6C6F6361 // "loca"
	woff2TagHmtx uint32 = 0x686D7478 // "hmtx"
	woff2TagHhea uint32 = 0x68686561 // "hhea"
	woff2TagMaxp uint32 = 0x6D617870 // "maxp"
	woff2TagHead uint32 = 0x68656164 // "head"

	// TrueType composite glyph flags.
	glyfCompArg1And2Words = 0x0001
	glyfCompHaveScale     = 0x0008
	glyfCompMore          = 0x0020
	glyfCompHaveXYScale   = 0x0040
	glyfCompHaveTwoByTwo  = 0x0080
	glyfCompHaveInstr     = 0x0100

	// TrueType simple glyph flags.
	glyfFlagOnCurve       = 0x01
	glyfFlagXShort        = 0x02
	glyfFlagYShort        = 0x04
	glyfFlagXSameOrPos    = 0x10
	glyfFlagYSameOrPos    = 0x20
	glyfFlagOverlapSimple = 0x40
)

// woff2KnownTags lists the 63 known table tags from W3C WOFF2 §5.1 Table 1.
var woff2KnownTags = [63]uint32{
	0x636D6170, //  0: cmap
	0x68656164, //  1: head
	0x68686561, //  2: hhea
	0x686D7478, //  3: hmtx
	0x6D617870, //  4: maxp
	0x6E616D65, //  5: name
	0x4F532F32, //  6: OS/2
	0x706F7374, //  7: post
	0x63767420, //  8: cvt
	0x6670676D, //  9: fpgm
	0x676C7966, // 10: glyf
	0x6C6F6361, // 11: loca
	0x70726570, // 12: prep
	0x43464620, // 13: CFF
	0x564F5247, // 14: VORG
	0x45424454, // 15: EBDT
	0x45424C43, // 16: EBLC
	0x67617370, // 17: gasp
	0x68646D78, // 18: hdmx
	0x6B65726E, // 19: kern
	0x4C545348, // 20: LTSH
	0x50434C54, // 21: PCLT
	0x56444D58, // 22: VDMX
	0x76686561, // 23: vhea
	0x766D7478, // 24: vmtx
	0x42415345, // 25: BASE
	0x47444546, // 26: GDEF
	0x47504F53, // 27: GPOS
	0x47535542, // 28: GSUB
	0x45425343, // 29: EBSC
	0x4A535446, // 30: JSTF
	0x4D415448, // 31: MATH
	0x43424454, // 32: CBDT
	0x43424C43, // 33: CBLC
	0x434F4C52, // 34: COLR
	0x4350414C, // 35: CPAL
	0x53564720, // 36: SVG
	0x73626978, // 37: sbix
	0x61636E74, // 38: acnt
	0x61766172, // 39: avar
	0x62646174, // 40: bdat
	0x626C6F63, // 41: bloc
	0x62736C6E, // 42: bsln
	0x63766172, // 43: cvar
	0x66647363, // 44: fdsc
	0x66656174, // 45: feat
	0x666D7478, // 46: fmtx
	0x66766172, // 47: fvar
	0x67766172, // 48: gvar
	0x68737479, // 49: hsty
	0x6A757374, // 50: just
	0x6C636172, // 51: lcar
	0x6D6F7274, // 52: mort
	0x6D6F7278, // 53: morx
	0x6F706264, // 54: opbd
	0x70726F70, // 55: prop
	0x7472616B, // 56: trak
	0x5A617066, // 57: Zapf
	0x53696C66, // 58: Silf
	0x476C6174, // 59: Glat
	0x476C6F63, // 60: Gloc
	0x46656174, // 61: Feat
	0x53696C6C, // 62: Sill
}

type woff2TableEntry struct {
	tag           uint32
	xformVersion  uint8
	transformed   bool
	origLength    uint32
	transformLen  uint32
	srcOffset     uint64
	reconstructed []byte
}

type byteReader struct {
	buf []byte
	pos int
}

func (r *byteReader) remaining() int {
	return len(r.buf) - r.pos
}

func (r *byteReader) readU8() (uint8, error) {
	if r.pos >= len(r.buf) {
		return 0, io.ErrUnexpectedEOF
	}
	v := r.buf[r.pos]
	r.pos++
	return v, nil
}

func (r *byteReader) readU16() (uint16, error) {
	if r.remaining() < 2 {
		return 0, io.ErrUnexpectedEOF
	}
	v := binary.BigEndian.Uint16(r.buf[r.pos : r.pos+2])
	r.pos += 2
	return v, nil
}

func (r *byteReader) readI16() (int16, error) {
	v, err := r.readU16()
	return int16(v), err
}

func (r *byteReader) readU32() (uint32, error) {
	if r.remaining() < 4 {
		return 0, io.ErrUnexpectedEOF
	}
	v := binary.BigEndian.Uint32(r.buf[r.pos : r.pos+4])
	r.pos += 4
	return v, nil
}

func (r *byteReader) readBytes(n int) ([]byte, error) {
	if n < 0 || r.remaining() < n {
		return nil, io.ErrUnexpectedEOF
	}
	s := r.buf[r.pos : r.pos+n]
	r.pos += n
	return s, nil
}

// readUIntBase128 decodes a WOFF2 UIntBase128 value (§4.7.1).
func (r *byteReader) readUIntBase128() (uint32, error) {
	var accum uint32
	for i := 0; i < 5; i++ {
		b, err := r.readU8()
		if err != nil {
			return 0, err
		}
		if i == 0 && b == 0x80 {
			return 0, errors.New("nativegpu: WOFF2 UIntBase128 leading zero")
		}
		if (accum & 0xFE000000) != 0 {
			return 0, errors.New("nativegpu: WOFF2 UIntBase128 overflow")
		}
		accum = (accum << 7) | uint32(b&0x7F)
		if (b & 0x80) == 0 {
			return accum, nil
		}
	}
	return 0, errors.New("nativegpu: WOFF2 UIntBase128 exceeds 5 bytes")
}

// read255UInt16 decodes a WOFF2 255UInt16 value (§4.7.2).
func (r *byteReader) read255UInt16() (uint16, error) {
	code, err := r.readU8()
	if err != nil {
		return 0, err
	}
	switch code {
	case 253:
		return r.readU16()
	case 254:
		b, err := r.readU8()
		if err != nil {
			return 0, err
		}
		return 506 + uint16(b), nil
	case 255:
		b, err := r.readU8()
		if err != nil {
			return 0, err
		}
		return 253 + uint16(b), nil
	default:
		return uint16(code), nil
	}
}

func isWOFF2(data []byte) bool {
	return len(data) >= 4 && binary.BigEndian.Uint32(data[:4]) == woff2Magic
}

// DecodeWOFF2 decodes a WOFF2 web font ("wOF2", magic 0x774F4632) into a
// standard SFNT (.ttf/.otf) byte slice in pure Go using
// github.com/andybalholm/brotli and the standard library. Strict bounds checks
// and a 16 MiB decompressed size cap protect against malformed/zip-bomb inputs.
func DecodeWOFF2(data []byte) ([]byte, error) {
	if len(data) < woff2HdrLen {
		return nil, fmt.Errorf("nativegpu: WOFF2 header too short (%d bytes)", len(data))
	}
	sig := binary.BigEndian.Uint32(data[0:4])
	if sig != woff2Magic {
		return nil, fmt.Errorf("nativegpu: invalid WOFF2 magic 0x%08x", sig)
	}

	flavor := binary.BigEndian.Uint32(data[4:8])
	length := binary.BigEndian.Uint32(data[8:12])
	numTables := binary.BigEndian.Uint16(data[12:14])
	reserved := binary.BigEndian.Uint16(data[14:16])
	totalSfntSize := binary.BigEndian.Uint32(data[16:20])
	totalCompSize := binary.BigEndian.Uint32(data[20:24])
	// majorVersion := binary.BigEndian.Uint16(data[24:26])
	// minorVersion := binary.BigEndian.Uint16(data[26:28])
	metaOffset := binary.BigEndian.Uint32(data[28:32])
	metaLength := binary.BigEndian.Uint32(data[32:36])
	// metaOrigLength := binary.BigEndian.Uint32(data[36:40])
	privOffset := binary.BigEndian.Uint32(data[40:44])
	privLength := binary.BigEndian.Uint32(data[44:48])

	dataLen := uint64(len(data))
	if uint64(length) != dataLen {
		return nil, fmt.Errorf("nativegpu: WOFF2 declared length %d != buffer length %d", length, len(data))
	}
	if numTables == 0 {
		return nil, errors.New("nativegpu: WOFF2 font has zero tables")
	}
	if reserved != 0 {
		return nil, fmt.Errorf("nativegpu: WOFF2 reserved field must be 0, got %d", reserved)
	}
	if uint64(totalSfntSize) > maxWOFFDecompressedSize {
		return nil, fmt.Errorf("nativegpu: WOFF2 totalSfntSize %d exceeds %d-byte limit", totalSfntSize, maxWOFFDecompressedSize)
	}
	if metaLength > 0 && (uint64(metaOffset)+uint64(metaLength) > dataLen || uint64(metaOffset) < woff2HdrLen) {
		return nil, errors.New("nativegpu: WOFF2 metadata block out of bounds")
	}
	if privLength > 0 && (uint64(privOffset)+uint64(privLength) > dataLen || uint64(privOffset) < woff2HdrLen) {
		return nil, errors.New("nativegpu: WOFF2 private block out of bounds")
	}

	dr := byteReader{buf: data, pos: woff2HdrLen}
	entries := make([]woff2TableEntry, numTables)
	seen := make(map[uint32]int, numTables)
	var uncompTotal uint64

	for i := 0; i < int(numTables); i++ {
		flags, err := dr.readU8()
		if err != nil {
			return nil, fmt.Errorf("nativegpu: WOFF2 table %d flags: %w", i, err)
		}
		tagIdx := flags & 0x3F
		xform := (flags >> 6) & 0x03

		var tag uint32
		if tagIdx == 63 {
			tag, err = dr.readU32()
			if err != nil {
				return nil, fmt.Errorf("nativegpu: WOFF2 table %d custom tag: %w", i, err)
			}
		} else {
			tag = woff2KnownTags[tagIdx]
		}
		if _, dup := seen[tag]; dup {
			return nil, fmt.Errorf("nativegpu: WOFF2 duplicate table tag 0x%08x", tag)
		}

		origLen, err := dr.readUIntBase128()
		if err != nil {
			return nil, fmt.Errorf("nativegpu: WOFF2 table 0x%08x origLength: %w", tag, err)
		}

		// For glyf and loca, xform == 0 indicates transform version 0 (transformed)
		// and xform == 3 indicates the null transform. For all other tables,
		// xform == 0 indicates untransformed.
		isGlyfOrLoca := tag == woff2TagGlyf || tag == woff2TagLoca
		transformed := false
		if isGlyfOrLoca {
			transformed = xform != 3
			if xform != 0 && xform != 3 {
				return nil, fmt.Errorf("nativegpu: WOFF2 unsupported glyf/loca transform version %d", xform)
			}
		} else {
			transformed = xform != 0
			if transformed && (tag != woff2TagHmtx || xform != 1) {
				return nil, fmt.Errorf("nativegpu: WOFF2 unsupported transform version %d for table 0x%08x", xform, tag)
			}
		}

		var tlen uint32
		if transformed {
			tlen, err = dr.readUIntBase128()
			if err != nil {
				return nil, fmt.Errorf("nativegpu: WOFF2 table 0x%08x transformLength: %w", tag, err)
			}
			if tag == woff2TagLoca && tlen != 0 {
				return nil, fmt.Errorf("nativegpu: WOFF2 transformed loca must have length 0, got %d", tlen)
			}
		} else {
			tlen = origLen
		}

		if uint64(tlen) > maxWOFFDecompressedSize-uncompTotal {
			return nil, fmt.Errorf("nativegpu: WOFF2 decompressed stream exceeds %d-byte limit", maxWOFFDecompressedSize)
		}
		entries[i] = woff2TableEntry{
			tag:          tag,
			xformVersion: xform,
			transformed:  transformed,
			origLength:   origLen,
			transformLen: tlen,
			srcOffset:    uncompTotal,
		}
		seen[tag] = i
		uncompTotal += uint64(tlen)
	}

	compStart := uint64(dr.pos)
	if compStart+uint64(totalCompSize) > dataLen {
		return nil, errors.New("nativegpu: WOFF2 compressed font stream out of bounds")
	}

	// Decompress Brotli stream with strict size cap against zip bombs.
	compData := data[compStart : compStart+uint64(totalCompSize)]
	br := brotli.NewReader(bytes.NewReader(compData))
	uncomp, err := io.ReadAll(io.LimitReader(br, int64(uncompTotal)+1))
	if err != nil {
		return nil, fmt.Errorf("nativegpu: WOFF2 brotli decompress: %w", err)
	}
	if uint64(len(uncomp)) != uncompTotal {
		return nil, fmt.Errorf("nativegpu: WOFF2 decompressed size %d != expected %d", len(uncomp), uncompTotal)
	}

	// Assign raw slices from the decompressed stream.
	for i := range entries {
		e := &entries[i]
		e.reconstructed = uncomp[e.srcOffset : e.srcOffset+uint64(e.transformLen)]
	}

	// Reconstruct transformed glyf/loca tables and record per-glyph xMin for hmtx.
	var glyphXMin []int16
	glyfIdx, hasGlyf := seen[woff2TagGlyf]
	locaIdx, hasLoca := seen[woff2TagLoca]
	if hasGlyf && entries[glyfIdx].transformed {
		if !hasLoca || !entries[locaIdx].transformed {
			return nil, errors.New("nativegpu: WOFF2 transformed glyf requires transformed loca")
		}
		glyfOut, locaOut, xMins, err := reconstructWOFF2GlyfLoca(entries[glyfIdx].reconstructed)
		if err != nil {
			return nil, err
		}
		entries[glyfIdx].reconstructed = glyfOut
		entries[locaIdx].reconstructed = locaOut
		glyphXMin = xMins
	} else if hasLoca && entries[locaIdx].transformed {
		return nil, errors.New("nativegpu: WOFF2 transformed loca requires transformed glyf")
	}

	// Reconstruct transformed hmtx table.
	if hmtxIdx, hasHmtx := seen[woff2TagHmtx]; hasHmtx && entries[hmtxIdx].transformed {
		hheaIdx, hasHhea := seen[woff2TagHhea]
		maxpIdx, hasMaxp := seen[woff2TagMaxp]
		if !hasHhea || !hasMaxp {
			return nil, errors.New("nativegpu: WOFF2 transformed hmtx requires hhea and maxp tables")
		}
		if len(entries[hheaIdx].reconstructed) < 36 || len(entries[maxpIdx].reconstructed) < 6 {
			return nil, errors.New("nativegpu: WOFF2 hhea or maxp table too short for hmtx reconstruction")
		}
		numHMetrics := int(binary.BigEndian.Uint16(entries[hheaIdx].reconstructed[34:36]))
		numGlyphs := int(binary.BigEndian.Uint16(entries[maxpIdx].reconstructed[4:6]))
		if glyphXMin == nil {
			if hasGlyf && hasLoca {
				headIdx, hasHead := seen[woff2TagHead]
				if hasHead && len(entries[headIdx].reconstructed) >= 52 {
					idxFmt := binary.BigEndian.Uint16(entries[headIdx].reconstructed[50:52])
					glyphXMin, err = extractSFNTGlyphXMins(entries[glyfIdx].reconstructed, entries[locaIdx].reconstructed, numGlyphs, idxFmt)
					if err != nil {
						return nil, err
					}
				}
			}
		}
		hmtxOut, err := reconstructWOFF2Hmtx(entries[hmtxIdx].reconstructed, numGlyphs, numHMetrics, glyphXMin)
		if err != nil {
			return nil, err
		}
		entries[hmtxIdx].reconstructed = hmtxOut
	}

	// Assemble sorted SFNT binary and enforce final size cap.
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].tag < entries[j].tag
	})

	totalOut := uint64(sfntHeaderSize) + uint64(len(entries))*uint64(sfntTableRecordSize)
	for _, e := range entries {
		padded := (uint64(len(e.reconstructed)) + 3) &^ 3
		if padded > maxWOFFDecompressedSize-totalOut {
			return nil, fmt.Errorf("nativegpu: WOFF2 assembled SFNT exceeds %d-byte limit", maxWOFFDecompressedSize)
		}
		totalOut += padded
	}

	out := make([]byte, totalOut)
	maxPow2 := 1
	entrySelector := 0
	for maxPow2*2 <= len(entries) {
		maxPow2 *= 2
		entrySelector++
	}
	searchRange := uint16(maxPow2 * 16)
	rangeShift := uint16(len(entries)*16 - int(searchRange))

	binary.BigEndian.PutUint32(out[0:4], flavor)
	binary.BigEndian.PutUint16(out[4:6], uint16(len(entries)))
	binary.BigEndian.PutUint16(out[6:8], searchRange)
	binary.BigEndian.PutUint16(out[8:10], uint16(entrySelector))
	binary.BigEndian.PutUint16(out[10:12], rangeShift)

	dataOffset := sfntHeaderSize + len(entries)*sfntTableRecordSize
	headFileOffset := -1
	for i, e := range entries {
		rec := sfntHeaderSize + i*sfntTableRecordSize
		tbl := e.reconstructed
		if e.tag == woff2TagHead && len(tbl) >= 12 {
			// Clear checkSumAdjustment before computing table & whole-font checksums.
			tblCopy := make([]byte, len(tbl))
			copy(tblCopy, tbl)
			binary.BigEndian.PutUint32(tblCopy[8:12], 0)
			tbl = tblCopy
			headFileOffset = dataOffset
		}
		copy(out[dataOffset:], tbl)
		padded := (len(tbl) + 3) &^ 3
		csum := sfntChecksum(out[dataOffset : dataOffset+padded])
		binary.BigEndian.PutUint32(out[rec:rec+4], e.tag)
		binary.BigEndian.PutUint32(out[rec+4:rec+8], csum)
		binary.BigEndian.PutUint32(out[rec+8:rec+12], uint32(dataOffset))
		binary.BigEndian.PutUint32(out[rec+12:rec+16], uint32(len(tbl)))
		dataOffset += padded
	}

	if headFileOffset >= 0 {
		wholeSum := sfntChecksum(out)
		binary.BigEndian.PutUint32(out[headFileOffset+8:headFileOffset+12], 0xB1B0AFBA-wholeSum)
	}

	return out, nil
}

func sfntChecksum(padded []byte) uint32 {
	var sum uint32
	n := len(padded) &^ 3
	for i := 0; i < n; i += 4 {
		sum += binary.BigEndian.Uint32(padded[i : i+4])
	}
	if rem := len(padded) - n; rem > 0 {
		var tail [4]byte
		copy(tail[:], padded[n:])
		sum += binary.BigEndian.Uint32(tail[:])
	}
	return sum
}

func extractSFNTGlyphXMins(glyf, loca []byte, numGlyphs int, idxFmt uint16) ([]int16, error) {
	xMins := make([]int16, numGlyphs)
	needLoca := (numGlyphs + 1) * 2
	if idxFmt == 1 {
		needLoca = (numGlyphs + 1) * 4
	}
	if len(loca) < needLoca {
		return nil, errors.New("nativegpu: WOFF2 loca table too short for hmtx xMin lookup")
	}
	readOff := func(i int) int {
		if idxFmt == 1 {
			return int(binary.BigEndian.Uint32(loca[i*4 : i*4+4]))
		}
		return int(binary.BigEndian.Uint16(loca[i*2:i*2+2])) * 2
	}
	for i := 0; i < numGlyphs; i++ {
		o0 := readOff(i)
		o1 := readOff(i + 1)
		if o1 > o0 && o0 >= 0 && o0+4 <= len(glyf) && o1 <= len(glyf) {
			xMins[i] = int16(binary.BigEndian.Uint16(glyf[o0+2 : o0+4]))
		}
	}
	return xMins, nil
}

func reconstructWOFF2GlyfLoca(src []byte) (glyfOut, locaOut []byte, xMins []int16, err error) {
	if len(src) < 36 {
		return nil, nil, nil, errors.New("nativegpu: WOFF2 transformed glyf header too short")
	}
	// version := binary.BigEndian.Uint16(src[0:2])
	optionFlags := binary.BigEndian.Uint16(src[2:4])
	numGlyphs := int(binary.BigEndian.Uint16(src[4:6]))
	indexFormat := binary.BigEndian.Uint16(src[6:8])
	if indexFormat != 0 && indexFormat != 1 {
		return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 invalid glyf indexFormat %d", indexFormat)
	}

	streamSizes := [7]uint64{
		uint64(binary.BigEndian.Uint32(src[8:12])),  // nContour
		uint64(binary.BigEndian.Uint32(src[12:16])), // nPoints
		uint64(binary.BigEndian.Uint32(src[16:20])), // flag
		uint64(binary.BigEndian.Uint32(src[20:24])), // glyph
		uint64(binary.BigEndian.Uint32(src[24:28])), // composite
		uint64(binary.BigEndian.Uint32(src[28:32])), // bbox
		uint64(binary.BigEndian.Uint32(src[32:36])), // instruction
	}

	pos := uint64(36)
	var streams [7]byteReader
	for i, sz := range streamSizes {
		if sz > uint64(len(src))-pos {
			return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyf stream %d out of bounds", i)
		}
		streams[i] = byteReader{buf: src[pos : pos+sz]}
		pos += sz
	}

	var overlapBitmap []byte
	if (optionFlags & 0x0001) != 0 {
		bmLen := uint64((numGlyphs + 7) >> 3)
		if bmLen > uint64(len(src))-pos {
			return nil, nil, nil, errors.New("nativegpu: WOFF2 overlapSimpleBitmap out of bounds")
		}
		overlapBitmap = src[pos : pos+bmLen]
	}

	nContourR := &streams[0]
	nPointsR := &streams[1]
	flagR := &streams[2]
	glyphR := &streams[3]
	compR := &streams[4]
	bboxR := &streams[5]
	instrR := &streams[6]

	bboxBitmapLen := ((numGlyphs + 31) >> 5) * 4
	bboxBitmap, err := bboxR.readBytes(bboxBitmapLen)
	if err != nil {
		return nil, nil, nil, errors.New("nativegpu: WOFF2 bboxBitmap truncated")
	}

	var glyfBuf bytes.Buffer
	offsets := make([]uint32, numGlyphs+1)
	xMins = make([]int16, numGlyphs)

	for gid := 0; gid < numGlyphs; gid++ {
		if uint64(glyfBuf.Len()) > maxWOFFDecompressedSize {
			return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 reconstructed glyf exceeds %d-byte limit", maxWOFFDecompressedSize)
		}
		offsets[gid] = uint32(glyfBuf.Len())
		nContours, err := nContourR.readI16()
		if err != nil {
			return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d nContours: %w", gid, err)
		}
		hasBBox := (bboxBitmap[gid>>3] & (0x80 >> (uint(gid) & 7))) != 0

		if nContours == 0 {
			if hasBBox {
				return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 empty glyph %d has explicit bbox", gid)
			}
			continue
		}

		if nContours < 0 {
			if !hasBBox {
				return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d missing bbox", gid)
			}
			xMin, err := bboxR.readI16()
			if err != nil {
				return nil, nil, nil, err
			}
			yMin, err := bboxR.readI16()
			if err != nil {
				return nil, nil, nil, err
			}
			xMax, err := bboxR.readI16()
			if err != nil {
				return nil, nil, nil, err
			}
			yMax, err := bboxR.readI16()
			if err != nil {
				return nil, nil, nil, err
			}
			xMins[gid] = xMin

			var compBytes bytes.Buffer
			haveInstr := false
			for {
				cflags, err := compR.readU16()
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d flags: %w", gid, err)
				}
				glyphIdx, err := compR.readU16()
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d index: %w", gid, err)
				}
				_ = binary.Write(&compBytes, binary.BigEndian, cflags)
				_ = binary.Write(&compBytes, binary.BigEndian, glyphIdx)

				argBytes := 2
				if (cflags & glyfCompArg1And2Words) != 0 {
					argBytes = 4
				}
				args, err := compR.readBytes(argBytes)
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d args: %w", gid, err)
				}
				compBytes.Write(args)

				xfBytes := 0
				if (cflags & glyfCompHaveScale) != 0 {
					xfBytes = 2
				} else if (cflags & glyfCompHaveXYScale) != 0 {
					xfBytes = 4
				} else if (cflags & glyfCompHaveTwoByTwo) != 0 {
					xfBytes = 8
				}
				if xfBytes > 0 {
					xf, err := compR.readBytes(xfBytes)
					if err != nil {
						return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d transform: %w", gid, err)
					}
					compBytes.Write(xf)
				}
				if (cflags & glyfCompHaveInstr) != 0 {
					haveInstr = true
				}
				if (cflags & glyfCompMore) == 0 {
					break
				}
			}

			var instrBytes []byte
			if haveInstr {
				instrLen, err := glyphR.read255UInt16()
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d instrLen: %w", gid, err)
				}
				instrBytes, err = instrR.readBytes(int(instrLen))
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 composite glyph %d instructions: %w", gid, err)
				}
			}

			_ = binary.Write(&glyfBuf, binary.BigEndian, nContours)
			_ = binary.Write(&glyfBuf, binary.BigEndian, xMin)
			_ = binary.Write(&glyfBuf, binary.BigEndian, yMin)
			_ = binary.Write(&glyfBuf, binary.BigEndian, xMax)
			_ = binary.Write(&glyfBuf, binary.BigEndian, yMax)
			glyfBuf.Write(compBytes.Bytes())
			if haveInstr {
				_ = binary.Write(&glyfBuf, binary.BigEndian, uint16(len(instrBytes)))
				glyfBuf.Write(instrBytes)
			}
		} else {
			// Simple glyph.
			nc := int(nContours)
			endPts := make([]uint16, nc)
			totalPts := 0
			for c := 0; c < nc; c++ {
				nPts, err := nPointsR.read255UInt16()
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d nPoints: %w", gid, err)
				}
				totalPts += int(nPts)
				if totalPts <= 0 || totalPts > 65536 {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d invalid totalPoints %d", gid, totalPts)
				}
				endPts[c] = uint16(totalPts - 1)
			}

			flags := make([]uint8, totalPts)
			dxs := make([]int32, totalPts)
			dys := make([]int32, totalPts)
			var curX, curY int32
			var minX, minY, maxX, maxY int32

			for p := 0; p < totalPts; p++ {
				rawFlag, err := flagR.readU8()
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d point %d flag: %w", gid, p, err)
				}
				onCurve := (rawFlag & 0x80) == 0
				f := rawFlag & 0x7F
				dx, dy, err := decodeWOFF2TripletDelta(f, glyphR)
				if err != nil {
					return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d point %d triplet: %w", gid, p, err)
				}
				dxs[p] = dx
				dys[p] = dy
				curX += dx
				curY += dy
				if p == 0 {
					minX, maxX = curX, curX
					minY, maxY = curY, curY
				} else {
					if curX < minX {
						minX = curX
					}
					if curX > maxX {
						maxX = curX
					}
					if curY < minY {
						minY = curY
					}
					if curY > maxY {
						maxY = curY
					}
				}
				if onCurve {
					flags[p] |= glyfFlagOnCurve
				}
			}

			if len(overlapBitmap) > 0 && (overlapBitmap[gid>>3]&(0x80>>(uint(gid)&7))) != 0 {
				flags[0] |= glyfFlagOverlapSimple
			}

			instrLen, err := glyphR.read255UInt16()
			if err != nil {
				return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d instrLen: %w", gid, err)
			}
			instrBytes, err := instrR.readBytes(int(instrLen))
			if err != nil {
				return nil, nil, nil, fmt.Errorf("nativegpu: WOFF2 glyph %d instructions: %w", gid, err)
			}

			var xMin, yMin, xMax, yMax int16
			if hasBBox {
				xMin, err = bboxR.readI16()
				if err != nil {
					return nil, nil, nil, err
				}
				yMin, err = bboxR.readI16()
				if err != nil {
					return nil, nil, nil, err
				}
				xMax, err = bboxR.readI16()
				if err != nil {
					return nil, nil, nil, err
				}
				yMax, err = bboxR.readI16()
				if err != nil {
					return nil, nil, nil, err
				}
			} else {
				xMin, yMin = int16(minX), int16(minY)
				xMax, yMax = int16(maxX), int16(maxY)
			}
			xMins[gid] = xMin

			var xBuf, yBuf bytes.Buffer
			for p := 0; p < totalPts; p++ {
				dx := int16(dxs[p])
				if dx == 0 {
					flags[p] |= glyfFlagXSameOrPos
				} else if dx >= -255 && dx <= 255 {
					flags[p] |= glyfFlagXShort
					if dx > 0 {
						flags[p] |= glyfFlagXSameOrPos
						xBuf.WriteByte(byte(dx))
					} else {
						xBuf.WriteByte(byte(-dx))
					}
				} else {
					_ = binary.Write(&xBuf, binary.BigEndian, dx)
				}

				dy := int16(dys[p])
				if dy == 0 {
					flags[p] |= glyfFlagYSameOrPos
				} else if dy >= -255 && dy <= 255 {
					flags[p] |= glyfFlagYShort
					if dy > 0 {
						flags[p] |= glyfFlagYSameOrPos
						yBuf.WriteByte(byte(dy))
					} else {
						yBuf.WriteByte(byte(-dy))
					}
				} else {
					_ = binary.Write(&yBuf, binary.BigEndian, dy)
				}
			}

			_ = binary.Write(&glyfBuf, binary.BigEndian, nContours)
			_ = binary.Write(&glyfBuf, binary.BigEndian, xMin)
			_ = binary.Write(&glyfBuf, binary.BigEndian, yMin)
			_ = binary.Write(&glyfBuf, binary.BigEndian, xMax)
			_ = binary.Write(&glyfBuf, binary.BigEndian, yMax)
			for _, ep := range endPts {
				_ = binary.Write(&glyfBuf, binary.BigEndian, ep)
			}
			_ = binary.Write(&glyfBuf, binary.BigEndian, instrLen)
			glyfBuf.Write(instrBytes)
			glyfBuf.Write(flags)
			glyfBuf.Write(xBuf.Bytes())
			glyfBuf.Write(yBuf.Bytes())
		}

		// Pad each glyph to a 2-byte boundary (required for short loca format and clean alignment).
		if glyfBuf.Len()&1 != 0 {
			glyfBuf.WriteByte(0)
		}
	}
	offsets[numGlyphs] = uint32(glyfBuf.Len())

	if indexFormat == 0 {
		locaOut = make([]byte, (numGlyphs+1)*2)
		for i, off := range offsets {
			if off/2 > 0xFFFF {
				return nil, nil, nil, errors.New("nativegpu: WOFF2 short loca offset overflow")
			}
			binary.BigEndian.PutUint16(locaOut[i*2:i*2+2], uint16(off/2))
		}
	} else {
		locaOut = make([]byte, (numGlyphs+1)*4)
		for i, off := range offsets {
			binary.BigEndian.PutUint32(locaOut[i*4:i*4+4], off)
		}
	}

	return glyfBuf.Bytes(), locaOut, xMins, nil
}

func withWOFF2Sign(flag uint8, mag int32) int32 {
	if (flag & 1) != 0 {
		return mag
	}
	return -mag
}

func decodeWOFF2TripletDelta(flag uint8, r *byteReader) (dx, dy int32, err error) {
	switch {
	case flag < 10:
		b0, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		mag := int32((int(flag)&0x0E)<<7) + int32(b0)
		return 0, withWOFF2Sign(flag, mag), nil

	case flag < 20:
		b0, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		mag := int32(((int(flag)-10)&0x0E)<<7) + int32(b0)
		return withWOFF2Sign(flag, mag), 0, nil

	case flag < 84:
		b1, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b0 := int(flag - 20)
		dxMag := int32(1 + (int(b1) >> 4) + (b0 & 0x30))
		dyMag := int32(1 + (int(b1) & 0x0F) + ((b0 & 0x0C) << 2))
		return withWOFF2Sign(flag, dxMag), withWOFF2Sign(flag>>1, dyMag), nil

	case flag < 120:
		b1, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b2, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b0 := int(flag - 84)
		dxMag := int32(1 + int(b1) + ((b0 / 12) << 8))
		dyMag := int32(1 + int(b2) + (((b0 % 12) >> 2) << 8))
		return withWOFF2Sign(flag, dxMag), withWOFF2Sign(flag>>1, dyMag), nil

	case flag < 124:
		b1, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b2, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b3, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		dxMag := int32((int(b1) << 4) | (int(b2) >> 4))
		dyMag := int32(((int(b2) & 0x0F) << 8) | int(b3))
		return withWOFF2Sign(flag, dxMag), withWOFF2Sign(flag>>1, dyMag), nil

	default:
		b1, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b2, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b3, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		b4, err := r.readU8()
		if err != nil {
			return 0, 0, err
		}
		dxMag := int32((int(b1) << 8) | int(b2))
		dyMag := int32((int(b3) << 8) | int(b4))
		return withWOFF2Sign(flag, dxMag), withWOFF2Sign(flag>>1, dyMag), nil
	}
}

func reconstructWOFF2Hmtx(src []byte, numGlyphs, numHMetrics int, glyphXMin []int16) ([]byte, error) {
	if numHMetrics < 0 || numGlyphs < 0 || numHMetrics > numGlyphs {
		return nil, fmt.Errorf("nativegpu: WOFF2 invalid hmtx counts numHMetrics=%d numGlyphs=%d", numHMetrics, numGlyphs)
	}
	r := byteReader{buf: src}
	flags, err := r.readU8()
	if err != nil {
		return nil, errors.New("nativegpu: WOFF2 transformed hmtx missing flags byte")
	}
	if (flags & 0xFC) != 0 {
		return nil, fmt.Errorf("nativegpu: WOFF2 transformed hmtx reserved bits set: 0x%02x", flags)
	}
	hasPropLSB := (flags & 0x01) == 0
	hasMonoLSB := (flags & 0x02) == 0

	if (!hasPropLSB || !hasMonoLSB) && len(glyphXMin) < numGlyphs {
		return nil, errors.New("nativegpu: WOFF2 transformed hmtx omits LSBs but glyph xMin data is unavailable")
	}

	adv := make([]uint16, numHMetrics)
	for i := 0; i < numHMetrics; i++ {
		adv[i], err = r.readU16()
		if err != nil {
			return nil, fmt.Errorf("nativegpu: WOFF2 hmtx advanceWidth %d: %w", i, err)
		}
	}

	propLSB := make([]int16, numHMetrics)
	if hasPropLSB {
		for i := 0; i < numHMetrics; i++ {
			propLSB[i], err = r.readI16()
			if err != nil {
				return nil, fmt.Errorf("nativegpu: WOFF2 hmtx proportional lsb %d: %w", i, err)
			}
		}
	} else {
		copy(propLSB, glyphXMin[:numHMetrics])
	}

	monoCount := numGlyphs - numHMetrics
	monoLSB := make([]int16, monoCount)
	if hasMonoLSB {
		for i := 0; i < monoCount; i++ {
			monoLSB[i], err = r.readI16()
			if err != nil {
				return nil, fmt.Errorf("nativegpu: WOFF2 hmtx monospaced lsb %d: %w", i, err)
			}
		}
	} else {
		copy(monoLSB, glyphXMin[numHMetrics:numGlyphs])
	}

	out := make([]byte, numHMetrics*4+monoCount*2)
	off := 0
	for i := 0; i < numHMetrics; i++ {
		binary.BigEndian.PutUint16(out[off:off+2], adv[i])
		binary.BigEndian.PutUint16(out[off+2:off+4], uint16(propLSB[i]))
		off += 4
	}
	for i := 0; i < monoCount; i++ {
		binary.BigEndian.PutUint16(out[off:off+2], uint16(monoLSB[i]))
		off += 2
	}
	return out, nil
}
