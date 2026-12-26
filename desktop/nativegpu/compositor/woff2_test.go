package compositor

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"

	"github.com/andybalholm/brotli"
	"golang.org/x/image/font/opentype"
	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

func encodeUIntBase128(v uint32) []byte {
	if v == 0 {
		return []byte{0}
	}
	var rev []byte
	for v > 0 {
		rev = append(rev, byte(v&0x7F))
		v >>= 7
	}
	out := make([]byte, len(rev))
	for i := range rev {
		b := rev[len(rev)-1-i]
		if i < len(rev)-1 {
			b |= 0x80
		}
		out[i] = b
	}
	return out
}

func compressBrotli(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	bw := brotli.NewWriterLevel(&buf, brotli.DefaultCompression)
	if _, err := bw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := bw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

type woff2BuildTable struct {
	tag          uint32
	xform        uint8
	transformed  bool
	origLen      uint32
	payload      []byte
	transformLen uint32
}

func findKnownTagIndex(tag uint32) (uint8, bool) {
	for i, kt := range woff2KnownTags {
		if kt == tag {
			return uint8(i), true
		}
	}
	return 0, false
}

func buildTestWOFF2(t *testing.T, flavor uint32, tables []woff2BuildTable) []byte {
	t.Helper()
	var dir bytes.Buffer
	var stream bytes.Buffer
	totalSfnt := uint32(sfntHeaderSize + len(tables)*sfntTableRecordSize)

	for _, tbl := range tables {
		tagIdx, known := findKnownTagIndex(tbl.tag)
		if !known {
			tagIdx = 63
		}
		dir.WriteByte((tbl.xform << 6) | tagIdx)
		if !known {
			_ = binary.Write(&dir, binary.BigEndian, tbl.tag)
		}
		dir.Write(encodeUIntBase128(tbl.origLen))
		if tbl.transformed {
			dir.Write(encodeUIntBase128(tbl.transformLen))
		}
		stream.Write(tbl.payload)
		totalSfnt += (tbl.origLen + 3) &^ 3
	}

	comp := compressBrotli(t, stream.Bytes())
	pad := (4 - (len(comp) % 4)) % 4
	totalLen := woff2HdrLen + dir.Len() + len(comp) + pad

	out := make([]byte, totalLen)
	binary.BigEndian.PutUint32(out[0:4], woff2Magic)
	binary.BigEndian.PutUint32(out[4:8], flavor)
	binary.BigEndian.PutUint32(out[8:12], uint32(totalLen))
	binary.BigEndian.PutUint16(out[12:14], uint16(len(tables)))
	binary.BigEndian.PutUint16(out[14:16], 0)
	binary.BigEndian.PutUint32(out[16:20], totalSfnt)
	binary.BigEndian.PutUint32(out[20:24], uint32(len(comp)))
	binary.BigEndian.PutUint16(out[24:26], 1)
	binary.BigEndian.PutUint16(out[26:28], 0)
	copy(out[woff2HdrLen:], dir.Bytes())
	copy(out[woff2HdrLen+dir.Len():], comp)
	return out
}

func encodeTestWOFF2Untransformed(t *testing.T, sfnt []byte) []byte {
	t.Helper()
	flavor := binary.BigEndian.Uint32(sfnt[0:4])
	numTables := int(binary.BigEndian.Uint16(sfnt[4:6]))
	var tables []woff2BuildTable
	for i := 0; i < numTables; i++ {
		rec := sfntHeaderSize + i*sfntTableRecordSize
		tag := binary.BigEndian.Uint32(sfnt[rec : rec+4])
		off := binary.BigEndian.Uint32(sfnt[rec+8 : rec+12])
		origLen := binary.BigEndian.Uint32(sfnt[rec+12 : rec+16])
		raw := sfnt[off : off+origLen]
		xform := uint8(0)
		if tag == woff2TagGlyf || tag == woff2TagLoca {
			xform = 3 // null transform for glyf/loca
		}
		tables = append(tables, woff2BuildTable{
			tag:          tag,
			xform:        xform,
			transformed:  false, // xform=3 for glyf/loca is the null transform (no transformLength in directory)
			origLen:      origLen,
			transformLen: origLen,
			payload:      raw,
		})
	}
	return buildTestWOFF2(t, flavor, tables)
}

func TestDecodeWOFF2KnownTagsAndVarints(t *testing.T) {
	if len(woff2KnownTags) != 63 {
		t.Fatalf("expected 63 known table tags, got %d", len(woff2KnownTags))
	}
	if woff2KnownTags[0] != 0x636D6170 || woff2KnownTags[3] != woff2TagHmtx || woff2KnownTags[10] != woff2TagGlyf || woff2KnownTags[11] != woff2TagLoca || woff2KnownTags[44] != 0x66647363 || woff2KnownTags[62] != 0x53696C6C {
		t.Fatalf("unexpected known table tag mapping")
	}

	// Valid UIntBase128 round-trip.
	for _, v := range []uint32{0, 1, 127, 128, 16383, 16384, 0x0FFFFFFF, 0xFFFFFFFF} {
		enc := encodeUIntBase128(v)
		r := byteReader{buf: enc}
		got, err := r.readUIntBase128()
		if err != nil || got != v || r.pos != len(enc) {
			t.Fatalf("UIntBase128(%d): got=%d pos=%d/%d err=%v", v, got, r.pos, len(enc), err)
		}
	}
	// Invalid UIntBase128 cases.
	for name, bad := range map[string][]byte{
		"leading_zero": {0x80, 0x01},
		"exceeds_5":    {0x81, 0x80, 0x80, 0x80, 0x80, 0x00},
		"overflow":     {0x90, 0x80, 0x80, 0x80, 0x00},
		"truncated":    {0x81},
		"empty":        {},
	} {
		r := byteReader{buf: bad}
		if _, err := r.readUIntBase128(); err == nil {
			t.Fatalf("expected UIntBase128 error for %s", name)
		}
	}

	// Valid 255UInt16 encodings.
	cases := []struct {
		raw  []byte
		want uint16
	}{
		{[]byte{0}, 0},
		{[]byte{252}, 252},
		{[]byte{255, 0}, 253},
		{[]byte{255, 10}, 263},
		{[]byte{254, 0}, 506},
		{[]byte{254, 10}, 516},
		{[]byte{253, 0x12, 0x34}, 0x1234},
	}
	for _, tc := range cases {
		r := byteReader{buf: tc.raw}
		got, err := r.read255UInt16()
		if err != nil || got != tc.want {
			t.Fatalf("255UInt16(%x): got=%d want=%d err=%v", tc.raw, got, tc.want, err)
		}
	}
}

func TestDecodeWOFF2UntransformedAndRegisterFont(t *testing.T) {
	ttf := findTestTTF(t,
		"/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
	)
	woff2 := encodeTestWOFF2Untransformed(t, ttf)
	if len(woff2) >= len(ttf) {
		t.Fatalf("expected WOFF2 (%d bytes) smaller than TTF (%d bytes)", len(woff2), len(ttf))
	}

	decoded, err := DecodeWOFF2(woff2)
	if err != nil {
		t.Fatalf("DecodeWOFF2 failed: %v", err)
	}
	if _, err := opentype.Parse(decoded); err != nil {
		t.Fatalf("opentype.Parse(decoded WOFF2) failed: %v", err)
	}
	if got := sfntChecksum(decoded); got != 0xB1B0AFBA {
		t.Fatalf("expected valid SFNT checksum 0xB1B0AFBA, got 0x%08x", got)
	}

	const fam = "GoSX WOFF2 WebFont"
	if err := RegisterFont(fam, 700, false, woff2); err != nil {
		t.Fatalf("RegisterFont with WOFF2 failed: %v", err)
	}
	if !HasRegisteredFont(fam) {
		t.Fatalf("expected HasRegisteredFont(%q) = true", fam)
	}

	const sample = "HelloWOFF2!"
	w1, h1 := MeasureText(sample, fam, 20, 700)
	w2, h2 := MeasureText(sample, "monospace", 20, 700)
	if math.Abs(float64(w1-w2)) > 0.5 || math.Abs(float64(h1-h2)) > 0.5 {
		t.Fatalf("WOFF2 metrics (%.2fx%.2f) differ from monospace bold (%.2fx%.2f)", w1, h1, w2, h2)
	}

	// Render WOFF2 font through SoftwareCompositor to ensure rasterization works.
	b := displaylist.NewBuilder(240, 60, 1, displaylist.Hex("#ffffff"))
	b.DrawText(displaylist.Rect{X: 10, Y: 16, W: 220, H: 30}, sample, fam, 20, 700, false, false, false, displaylist.Hex("#0f172a"))
	img, err := NewSoftware(Config{Width: 240, Height: 60, Scale: 1}).RenderToImage(b.Frame())
	if err != nil {
		t.Fatal(err)
	}
	dark := 0
	for y := 0; y < 60; y++ {
		for x := 0; x < 240; x++ {
			c := img.RGBAAt(x, y)
			if c.R < 100 && c.G < 100 && c.B < 100 {
				dark++
			}
		}
	}
	if dark < 100 {
		t.Fatalf("expected rendered WOFF2 glyphs (>=100 dark pixels), got %d", dark)
	}
}

func TestDecodeWOFF2SyntheticTransformedGlyfLocaHmtx(t *testing.T) {
	// Build a minimal transformed glyf with 3 glyphs:
	// gid 0: empty glyph
	// gid 1: simple square (1 contour, 4 points) with 2-byte instruction {0xB0, 0x01}
	// gid 2: composite glyph referencing gid 1 at (dx=50, dy=0) with uniform scale + instructions
	var nContour, nPoints, flags, glyphS, compS, bboxS, instrS bytes.Buffer

	// gid 0: empty
	_ = binary.Write(&nContour, binary.BigEndian, int16(0))
	// gid 1: simple (1 contour)
	_ = binary.Write(&nContour, binary.BigEndian, int16(1))
	nPoints.WriteByte(4)
	// Point 0: (10, 0) on-curve -> flag 11 (dx=+10, dy=0, 1-byte)
	flags.WriteByte(11)
	glyphS.WriteByte(10)
	// Point 1: (10, 500) -> dx=0, dy=+500 -> flag 3 (256+244=500, +)
	flags.WriteByte(3)
	glyphS.WriteByte(244)
	// Point 2: (410, 500) -> dx=+400, dy=0 -> flag 13 (256+144=400, +)
	flags.WriteByte(13)
	glyphS.WriteByte(144)
	// Point 3: (410, 0) -> dx=0, dy=-500 -> flag 2 (256+244=500, -)
	flags.WriteByte(2)
	glyphS.WriteByte(244)
	// Instructions for gid 1 (2 bytes)
	glyphS.WriteByte(2)
	instrS.Write([]byte{0xB0, 0x01})

	// gid 2: composite (-1) referencing gid 1 with words + scale + instructions
	_ = binary.Write(&nContour, binary.BigEndian, int16(-1))
	compFlags := uint16(glyfCompArg1And2Words | glyfCompHaveScale | glyfCompHaveInstr)
	_ = binary.Write(&compS, binary.BigEndian, compFlags)
	_ = binary.Write(&compS, binary.BigEndian, uint16(1))     // glyphIndex = 1
	_ = binary.Write(&compS, binary.BigEndian, int16(50))     // dx
	_ = binary.Write(&compS, binary.BigEndian, int16(0))      // dy
	_ = binary.Write(&compS, binary.BigEndian, int16(0x4000)) // 1.0 in F2Dot14
	glyphS.WriteByte(1)
	instrS.WriteByte(0x00)

	// bboxBitmap for 3 glyphs (4 bytes): only gid 2 has explicit bbox (bit 5 = 0x20).
	bboxS.Write([]byte{0x20, 0x00, 0x00, 0x00})
	_ = binary.Write(&bboxS, binary.BigEndian, int16(60))  // xMin
	_ = binary.Write(&bboxS, binary.BigEndian, int16(0))   // yMin
	_ = binary.Write(&bboxS, binary.BigEndian, int16(460)) // xMax
	_ = binary.Write(&bboxS, binary.BigEndian, int16(500)) // yMax

	var glyfXform bytes.Buffer
	_ = binary.Write(&glyfXform, binary.BigEndian, uint16(0)) // version
	_ = binary.Write(&glyfXform, binary.BigEndian, uint16(0)) // optionFlags
	_ = binary.Write(&glyfXform, binary.BigEndian, uint16(3)) // numGlyphs
	_ = binary.Write(&glyfXform, binary.BigEndian, uint16(1)) // indexFormat = long (uint32)
	for _, s := range []*bytes.Buffer{&nContour, &nPoints, &flags, &glyphS, &compS, &bboxS, &instrS} {
		_ = binary.Write(&glyfXform, binary.BigEndian, uint32(s.Len()))
	}
	for _, s := range []*bytes.Buffer{&nContour, &nPoints, &flags, &glyphS, &compS, &bboxS, &instrS} {
		glyfXform.Write(s.Bytes())
	}

	// Transformed hmtx with both proportional and mono LSBs omitted (flags = 0x03).
	var hmtxXform bytes.Buffer
	hmtxXform.WriteByte(0x03)
	_ = binary.Write(&hmtxXform, binary.BigEndian, uint16(500)) // adv[0]
	_ = binary.Write(&hmtxXform, binary.BigEndian, uint16(520)) // adv[1]

	// Minimal head (54 bytes), hhea (36 bytes), maxp (6 bytes).
	head := make([]byte, 54)
	binary.BigEndian.PutUint32(head[0:4], 0x00010000)
	binary.BigEndian.PutUint32(head[12:16], 0x5F0F3CF5)
	binary.BigEndian.PutUint16(head[50:52], 1) // long loca

	hhea := make([]byte, 36)
	binary.BigEndian.PutUint32(hhea[0:4], 0x00010000)
	binary.BigEndian.PutUint16(hhea[34:36], 2) // numHMetrics = 2

	maxp := make([]byte, 6)
	binary.BigEndian.PutUint32(maxp[0:4], 0x00010000)
	binary.BigEndian.PutUint16(maxp[4:6], 3) // numGlyphs = 3

	woff2 := buildTestWOFF2(t, 0x00010000, []woff2BuildTable{
		{tag: woff2TagHead, xform: 0, origLen: uint32(len(head)), payload: head},
		{tag: woff2TagHhea, xform: 0, origLen: uint32(len(hhea)), payload: hhea},
		{tag: woff2TagMaxp, xform: 0, origLen: uint32(len(maxp)), payload: maxp},
		{tag: woff2TagHmtx, xform: 1, transformed: true, origLen: 10, transformLen: uint32(hmtxXform.Len()), payload: hmtxXform.Bytes()},
		{tag: woff2TagGlyf, xform: 0, transformed: true, origLen: 128, transformLen: uint32(glyfXform.Len()), payload: glyfXform.Bytes()},
		{tag: woff2TagLoca, xform: 0, transformed: true, origLen: 16, transformLen: 0, payload: nil},
	})

	sfnt, err := DecodeWOFF2(woff2)
	if err != nil {
		t.Fatalf("DecodeWOFF2 synthetic transformed failed: %v", err)
	}
	if got := sfntChecksum(sfnt); got != 0xB1B0AFBA {
		t.Fatalf("expected valid SFNT checksum 0xB1B0AFBA, got 0x%08x", got)
	}

	readTbl := func(wantTag uint32) []byte {
		n := int(binary.BigEndian.Uint16(sfnt[4:6]))
		for i := 0; i < n; i++ {
			rec := sfntHeaderSize + i*sfntTableRecordSize
			if binary.BigEndian.Uint32(sfnt[rec:rec+4]) == wantTag {
				off := binary.BigEndian.Uint32(sfnt[rec+8 : rec+12])
				ln := binary.BigEndian.Uint32(sfnt[rec+12 : rec+16])
				return sfnt[off : off+ln]
			}
		}
		t.Fatalf("missing table 0x%08x", wantTag)
		return nil
	}

	hmtx := readTbl(woff2TagHmtx)
	if len(hmtx) != 10 {
		t.Fatalf("hmtx length=%d want 10", len(hmtx))
	}
	// gid 0: adv=500, lsb=0; gid 1: adv=520, lsb=10 (computed xMin!); gid 2: mono lsb=60 (explicit xMin!).
	if got := binary.BigEndian.Uint16(hmtx[0:2]); got != 500 {
		t.Fatalf("adv[0]=%d want 500", got)
	}
	if got := int16(binary.BigEndian.Uint16(hmtx[2:4])); got != 0 {
		t.Fatalf("lsb[0]=%d want 0", got)
	}
	if got := binary.BigEndian.Uint16(hmtx[4:6]); got != 520 {
		t.Fatalf("adv[1]=%d want 520", got)
	}
	if got := int16(binary.BigEndian.Uint16(hmtx[6:8])); got != 10 {
		t.Fatalf("lsb[1]=%d want 10", got)
	}
	if got := int16(binary.BigEndian.Uint16(hmtx[8:10])); got != 60 {
		t.Fatalf("lsb[2]=%d want 60", got)
	}

	loca := readTbl(woff2TagLoca)
	glyf := readTbl(woff2TagGlyf)
	if len(loca) != 16 {
		t.Fatalf("loca length=%d want 16", len(loca))
	}
	o0 := binary.BigEndian.Uint32(loca[0:4])
	o1 := binary.BigEndian.Uint32(loca[4:8])
	o2 := binary.BigEndian.Uint32(loca[8:12])
	o3 := binary.BigEndian.Uint32(loca[12:16])
	if o0 != 0 || o1 != 0 || o2 <= o1 || o3 <= o2 || int(o3) != len(glyf) {
		t.Fatalf("unexpected loca offsets [%d, %d, %d, %d] for glyf len %d", o0, o1, o2, o3, len(glyf))
	}

	// Verify simple glyph 1 header & computed bbox (10, 0, 410, 500).
	g1 := glyf[o1:o2]
	if nc := int16(binary.BigEndian.Uint16(g1[0:2])); nc != 1 {
		t.Fatalf("gid1 nContours=%d want 1", nc)
	}
	if xMin := int16(binary.BigEndian.Uint16(g1[2:4])); xMin != 10 {
		t.Fatalf("gid1 xMin=%d want 10", xMin)
	}
	if yMin := int16(binary.BigEndian.Uint16(g1[4:6])); yMin != 0 {
		t.Fatalf("gid1 yMin=%d want 0", yMin)
	}
	if xMax := int16(binary.BigEndian.Uint16(g1[6:8])); xMax != 410 {
		t.Fatalf("gid1 xMax=%d want 410", xMax)
	}
	if yMax := int16(binary.BigEndian.Uint16(g1[8:10])); yMax != 500 {
		t.Fatalf("gid1 yMax=%d want 500", yMax)
	}
	// Verify composite glyph 2 header & explicit bbox (60, 0, 460, 500).
	g2 := glyf[o2:o3]
	if nc := int16(binary.BigEndian.Uint16(g2[0:2])); nc != -1 {
		t.Fatalf("gid2 nContours=%d want -1", nc)
	}
	if xMin := int16(binary.BigEndian.Uint16(g2[2:4])); xMin != 60 {
		t.Fatalf("gid2 xMin=%d want 60", xMin)
	}
}

func TestDecodeWOFF2MalformedAndZipBomb(t *testing.T) {
	if _, err := DecodeWOFF2(nil); err == nil {
		t.Fatal("expected error for nil data")
	}
	if _, err := DecodeWOFF2(make([]byte, 12)); err == nil {
		t.Fatal("expected error for short header")
	}
	badMagic := make([]byte, woff2HdrLen)
	binary.BigEndian.PutUint32(badMagic[0:4], 0xDEADBEEF)
	if _, err := DecodeWOFF2(badMagic); err == nil {
		t.Fatal("expected error for bad magic")
	}
	badLen := make([]byte, woff2HdrLen)
	binary.BigEndian.PutUint32(badLen[0:4], woff2Magic)
	binary.BigEndian.PutUint32(badLen[8:12], 999)
	binary.BigEndian.PutUint16(badLen[12:14], 1)
	if _, err := DecodeWOFF2(badLen); err == nil {
		t.Fatal("expected error for mismatched declared length")
	}
	badRes := make([]byte, woff2HdrLen)
	binary.BigEndian.PutUint32(badRes[0:4], woff2Magic)
	binary.BigEndian.PutUint32(badRes[8:12], woff2HdrLen)
	binary.BigEndian.PutUint16(badRes[12:14], 1)
	binary.BigEndian.PutUint16(badRes[14:16], 1)
	if _, err := DecodeWOFF2(badRes); err == nil {
		t.Fatal("expected error for nonzero reserved field")
	}
	// totalSfntSize exceeding 16 MiB cap.
	bombHdr := make([]byte, woff2HdrLen)
	binary.BigEndian.PutUint32(bombHdr[0:4], woff2Magic)
	binary.BigEndian.PutUint32(bombHdr[8:12], woff2HdrLen)
	binary.BigEndian.PutUint16(bombHdr[12:14], 1)
	binary.BigEndian.PutUint32(bombHdr[16:20], uint32(maxWOFFDecompressedSize+1))
	if _, err := DecodeWOFF2(bombHdr); err == nil {
		t.Fatal("expected error for totalSfntSize exceeding cap")
	}
	// Duplicate table tag.
	dup := buildTestWOFF2(t, 0x00010000, []woff2BuildTable{
		{tag: woff2TagHead, xform: 0, origLen: 4, payload: make([]byte, 4)},
		{tag: woff2TagHead, xform: 0, origLen: 4, payload: make([]byte, 4)},
	})
	if _, err := DecodeWOFF2(dup); err == nil {
		t.Fatal("expected error for duplicate table tag")
	}
	// Transformed loca with nonzero length.
	badLoca := buildTestWOFF2(t, 0x00010000, []woff2BuildTable{
		{tag: woff2TagLoca, xform: 0, transformed: true, origLen: 8, transformLen: 4, payload: make([]byte, 4)},
	})
	if _, err := DecodeWOFF2(badLoca); err == nil {
		t.Fatal("expected error for nonzero transformed loca length")
	}
	// Brotli zip bomb: claim origLen = 4, stream decompresses to 64 KiB.
	var dir bytes.Buffer
	dir.WriteByte(1) // head
	dir.Write(encodeUIntBase128(4))
	comp := compressBrotli(t, make([]byte, 64<<10))
	bomb := make([]byte, woff2HdrLen+dir.Len()+len(comp))
	binary.BigEndian.PutUint32(bomb[0:4], woff2Magic)
	binary.BigEndian.PutUint32(bomb[4:8], 0x00010000)
	binary.BigEndian.PutUint32(bomb[8:12], uint32(len(bomb)))
	binary.BigEndian.PutUint16(bomb[12:14], 1)
	binary.BigEndian.PutUint32(bomb[16:20], 64)
	binary.BigEndian.PutUint32(bomb[20:24], uint32(len(comp)))
	copy(bomb[woff2HdrLen:], dir.Bytes())
	copy(bomb[woff2HdrLen+dir.Len():], comp)
	if _, err := DecodeWOFF2(bomb); err == nil {
		t.Fatal("expected error for brotli zip bomb")
	}
	// RegisterFont rejects malformed WOFF2 without panicking.
	if err := RegisterFont("BadWOFF2", 400, false, bomb); err == nil {
		t.Fatal("expected RegisterFont to fail on malformed WOFF2")
	}
}
