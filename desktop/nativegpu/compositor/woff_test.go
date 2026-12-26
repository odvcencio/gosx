package compositor

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"math"
	"testing"

	"golang.org/x/image/font/opentype"
	"m31labs.dev/gosx/desktop/nativegpu/displaylist"
)

// encodeTestWOFF1 builds a spec-compliant WOFF 1.0 buffer from an SFNT (.ttf/.otf) font.
func encodeTestWOFF1(t *testing.T, sfnt []byte) []byte {
	t.Helper()
	if len(sfnt) < sfntHeaderSize {
		t.Fatalf("SFNT too short: %d", len(sfnt))
	}
	flavor := binary.BigEndian.Uint32(sfnt[0:4])
	numTables := binary.BigEndian.Uint16(sfnt[4:6])
	if len(sfnt) < sfntHeaderSize+int(numTables)*sfntTableRecordSize {
		t.Fatalf("SFNT directory truncated")
	}

	type rawTable struct {
		tag      uint32
		checksum uint32
		orig     []byte
		stored   []byte
	}
	tables := make([]rawTable, numTables)
	totalSfntSize := uint32(sfntHeaderSize + int(numTables)*sfntTableRecordSize)

	for i := 0; i < int(numTables); i++ {
		rec := sfntHeaderSize + i*sfntTableRecordSize
		tag := binary.BigEndian.Uint32(sfnt[rec : rec+4])
		csum := binary.BigEndian.Uint32(sfnt[rec+4 : rec+8])
		off := binary.BigEndian.Uint32(sfnt[rec+8 : rec+12])
		origLen := binary.BigEndian.Uint32(sfnt[rec+12 : rec+16])
		orig := sfnt[off : off+origLen]

		var zbuf bytes.Buffer
		zw := zlib.NewWriter(&zbuf)
		if _, err := zw.Write(orig); err != nil {
			t.Fatal(err)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		stored := orig
		if zbuf.Len() < len(orig) {
			stored = zbuf.Bytes()
		}
		tables[i] = rawTable{tag: tag, checksum: csum, orig: orig, stored: stored}
		totalSfntSize += (origLen + 3) &^ 3
	}

	dataOff := uint32(woffHeaderSize + int(numTables)*woffTableEntrySize)
	offsets := make([]uint32, numTables)
	cur := dataOff
	for i, tbl := range tables {
		offsets[i] = cur
		cur += uint32((len(tbl.stored) + 3) &^ 3)
	}

	out := make([]byte, cur)
	binary.BigEndian.PutUint32(out[0:4], woffMagic)
	binary.BigEndian.PutUint32(out[4:8], flavor)
	binary.BigEndian.PutUint32(out[8:12], cur)
	binary.BigEndian.PutUint16(out[12:14], numTables)
	binary.BigEndian.PutUint16(out[14:16], 0) // reserved
	binary.BigEndian.PutUint32(out[16:20], totalSfntSize)
	binary.BigEndian.PutUint16(out[20:22], 1)
	binary.BigEndian.PutUint16(out[22:24], 0)

	for i, tbl := range tables {
		base := woffHeaderSize + i*woffTableEntrySize
		binary.BigEndian.PutUint32(out[base:base+4], tbl.tag)
		binary.BigEndian.PutUint32(out[base+4:base+8], offsets[i])
		binary.BigEndian.PutUint32(out[base+8:base+12], uint32(len(tbl.stored)))
		binary.BigEndian.PutUint32(out[base+12:base+16], uint32(len(tbl.orig)))
		binary.BigEndian.PutUint32(out[base+16:base+20], tbl.checksum)
		copy(out[offsets[i]:], tbl.stored)
	}
	return out
}

func TestDecodeWOFF1RoundTripAndRegisterFont(t *testing.T) {
	ttf := findTestTTF(t,
		"/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
		"/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
	)
	woff := encodeTestWOFF1(t, ttf)
	if len(woff) >= len(ttf) {
		t.Fatalf("expected WOFF1 (%d bytes) to compress smaller than TTF (%d bytes)", len(woff), len(ttf))
	}

	decoded, err := DecodeWOFF1(woff)
	if err != nil {
		t.Fatalf("DecodeWOFF1 failed: %v", err)
	}
	if _, err := opentype.Parse(decoded); err != nil {
		t.Fatalf("opentype.Parse(decoded WOFF1) failed: %v", err)
	}

	// Register raw .woff bytes directly via RegisterFont.
	const fam = "GoSX WOFF1 WebFont"
	if err := RegisterFont(fam, 700, false, woff); err != nil {
		t.Fatalf("RegisterFont with WOFF1 failed: %v", err)
	}
	if !HasRegisteredFont(fam) {
		t.Fatalf("expected HasRegisteredFont(%q) = true", fam)
	}

	const sample = "iiiiiiiiiiWWWWW"
	wWoff, hWoff := MeasureText(sample, fam, 20, 700)
	wMono, hMono := MeasureText(sample, "monospace", 20, 700)
	if math.Abs(float64(wWoff-wMono)) > 0.5 || math.Abs(float64(hWoff-hMono)) > 0.5 {
		t.Fatalf("WOFF1 metrics (%.2fx%.2f) differ from monospace bold (%.2fx%.2f)", wWoff, hWoff, wMono, hMono)
	}

	b := displaylist.NewBuilder(300, 64, 1, displaylist.Hex("#0f172a"))
	b.DrawText(displaylist.Rect{X: 12, Y: 18, W: 276, H: 28}, "WOFF 1.0 Loaded", fam, 18, 700, false, false, false, displaylist.Hex("#38bdf8"))
	frame := b.Frame()

	sw := NewSoftware(Config{Width: 300, Height: 64, Scale: 1})
	defer func() { _ = sw.Close() }()
	img, err := sw.RenderToImage(frame)
	if err != nil {
		t.Fatalf("sw.RenderToImage: %v", err)
	}
	bg := [4]uint8{0x0f, 0x17, 0x2a, 255}
	if lit := countNonBgPixels(img, 8, 8, 288, 56, bg, 30); lit < 120 {
		t.Fatalf("expected lit pixels from WOFF1 font, got %d", lit)
	}
}

func makeRawWOFF1Header(numTables uint16, reserved uint16, totalSfntSize uint32, bodyLen int) []byte {
	total := woffHeaderSize + int(numTables)*woffTableEntrySize + bodyLen
	buf := make([]byte, total)
	binary.BigEndian.PutUint32(buf[0:4], woffMagic)
	binary.BigEndian.PutUint32(buf[4:8], 0x00010000)
	binary.BigEndian.PutUint32(buf[8:12], uint32(total))
	binary.BigEndian.PutUint16(buf[12:14], numTables)
	binary.BigEndian.PutUint16(buf[14:16], reserved)
	binary.BigEndian.PutUint32(buf[16:20], totalSfntSize)
	return buf
}

func TestDecodeWOFF1MalformedAndZipBomb(t *testing.T) {
	// 1) Empty / too short / wrong magic
	if _, err := DecodeWOFF1(nil); err == nil {
		t.Error("expected error for nil WOFF1")
	}
	if _, err := DecodeWOFF1([]byte("wOFFshort")); err == nil {
		t.Error("expected error for short WOFF1")
	}
	badMagic := make([]byte, woffHeaderSize)
	binary.BigEndian.PutUint32(badMagic[0:4], 0xDEADBEEF)
	if _, err := DecodeWOFF1(badMagic); err == nil {
		t.Error("expected error for bad magic")
	}

	// 2) Zero tables & non-zero reserved
	if _, err := DecodeWOFF1(makeRawWOFF1Header(0, 0, 12, 0)); err == nil {
		t.Error("expected error for numTables=0")
	}
	if _, err := DecodeWOFF1(makeRawWOFF1Header(1, 1, 32, 0)); err == nil {
		t.Error("expected error for non-zero reserved field")
	}

	// 3) Declared length mismatch
	mismatch := makeRawWOFF1Header(1, 0, 32, 4)
	binary.BigEndian.PutUint32(mismatch[8:12], uint32(len(mismatch)+10))
	if _, err := DecodeWOFF1(mismatch); err == nil {
		t.Error("expected error for declared length mismatch")
	}

	// 4) Table offset overlapping directory
	overlap := makeRawWOFF1Header(1, 0, 32, 4)
	binary.BigEndian.PutUint32(overlap[woffHeaderSize:woffHeaderSize+4], 0x68656164)
	binary.BigEndian.PutUint32(overlap[woffHeaderSize+4:woffHeaderSize+8], 10) // < dirEnd
	binary.BigEndian.PutUint32(overlap[woffHeaderSize+8:woffHeaderSize+12], 4)
	binary.BigEndian.PutUint32(overlap[woffHeaderSize+12:woffHeaderSize+16], 4)
	if _, err := DecodeWOFF1(overlap); err == nil {
		t.Error("expected error for overlapping table offset")
	}

	// 5) compLength > origLength
	badLen := makeRawWOFF1Header(1, 0, 32, 8)
	binary.BigEndian.PutUint32(badLen[woffHeaderSize:woffHeaderSize+4], 0x68656164)
	binary.BigEndian.PutUint32(badLen[woffHeaderSize+4:woffHeaderSize+8], woffHeaderSize+woffTableEntrySize)
	binary.BigEndian.PutUint32(badLen[woffHeaderSize+8:woffHeaderSize+12], 8)
	binary.BigEndian.PutUint32(badLen[woffHeaderSize+12:woffHeaderSize+16], 4)
	if _, err := DecodeWOFF1(badLen); err == nil {
		t.Error("expected error for compLength > origLength")
	}

	// 6) Duplicate table tag
	dupTag := makeRawWOFF1Header(2, 0, 52, 8)
	for i := 0; i < 2; i++ {
		b := woffHeaderSize + i*woffTableEntrySize
		binary.BigEndian.PutUint32(dupTag[b:b+4], 0x68656164)
		binary.BigEndian.PutUint32(dupTag[b+4:b+8], uint32(woffHeaderSize+2*woffTableEntrySize+i*4))
		binary.BigEndian.PutUint32(dupTag[b+8:b+12], 4)
		binary.BigEndian.PutUint32(dupTag[b+12:b+16], 4)
	}
	if _, err := DecodeWOFF1(dupTag); err == nil {
		t.Error("expected error for duplicate table tag")
	}

	// 7) Corrupt zlib stream
	corrupt := makeRawWOFF1Header(1, 0, 128, 8)
	binary.BigEndian.PutUint32(corrupt[woffHeaderSize:woffHeaderSize+4], 0x68656164)
	binary.BigEndian.PutUint32(corrupt[woffHeaderSize+4:woffHeaderSize+8], woffHeaderSize+woffTableEntrySize)
	binary.BigEndian.PutUint32(corrupt[woffHeaderSize+8:woffHeaderSize+12], 8)
	binary.BigEndian.PutUint32(corrupt[woffHeaderSize+12:woffHeaderSize+16], 100)
	copy(corrupt[woffHeaderSize+woffTableEntrySize:], []byte{0x78, 0x9C, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00})
	if _, err := DecodeWOFF1(corrupt); err == nil {
		t.Error("expected error for corrupt zlib payload")
	}

	// 8) Exceeds 16 MiB cap (single table)
	tooBig := makeRawWOFF1Header(1, 0, uint32(maxWOFFDecompressedSize+100), 8)
	binary.BigEndian.PutUint32(tooBig[woffHeaderSize:woffHeaderSize+4], 0x68656164)
	binary.BigEndian.PutUint32(tooBig[woffHeaderSize+4:woffHeaderSize+8], woffHeaderSize+woffTableEntrySize)
	binary.BigEndian.PutUint32(tooBig[woffHeaderSize+8:woffHeaderSize+12], 8)
	binary.BigEndian.PutUint32(tooBig[woffHeaderSize+12:woffHeaderSize+16], uint32(maxWOFFDecompressedSize+1))
	if _, err := DecodeWOFF1(tooBig); err == nil {
		t.Error("expected error for WOFF1 exceeding 16 MiB cap")
	}

	// 9) Zip bomb: valid zlib expanding to 2 MiB while claiming origLength=4096
	var zb bytes.Buffer
	zw := zlib.NewWriter(&zb)
	_, _ = zw.Write(make([]byte, 2<<20))
	_ = zw.Close()
	bomb := makeRawWOFF1Header(1, 0, 12+16+4096, zb.Len())
	binary.BigEndian.PutUint32(bomb[woffHeaderSize:woffHeaderSize+4], 0x68656164)
	binary.BigEndian.PutUint32(bomb[woffHeaderSize+4:woffHeaderSize+8], woffHeaderSize+woffTableEntrySize)
	binary.BigEndian.PutUint32(bomb[woffHeaderSize+8:woffHeaderSize+12], uint32(zb.Len()))
	binary.BigEndian.PutUint32(bomb[woffHeaderSize+12:woffHeaderSize+16], 4096)
	copy(bomb[woffHeaderSize+woffTableEntrySize:], zb.Bytes())
	if _, err := DecodeWOFF1(bomb); err == nil {
		t.Error("expected error for WOFF1 zip bomb exceeding origLength")
	}
	if err := RegisterFont("EvilBomb", 400, false, bomb); err == nil {
		t.Error("expected RegisterFont to reject malformed WOFF1 zip bomb")
	}
	if HasRegisteredFont("EvilBomb") {
		t.Error("rejected WOFF1 must not mark font family as registered")
	}
}
