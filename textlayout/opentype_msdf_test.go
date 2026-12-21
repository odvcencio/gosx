package textlayout

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestOpenTypeShaperKerningLigaturesFallbackAndRTL(t *testing.T) {
	primaryBytes := testOpenTypeFont(map[rune]uint16{'a': 1, 'b': 2, 'c': 3, 'א': 4, 'ב': 5}, 12, [][3]uint16{{1, 3, 0xff9c}}, []uint16{1, 2, 9}, nil)
	fallbackBytes := testOpenTypeFont(map[rune]uint16{'λ': 1}, 4, nil, nil, nil)
	primary, err := NewOpenTypeFont("primary", primaryBytes)
	if err != nil {
		t.Fatal(err)
	}
	fallback, err := NewOpenTypeFont("fallback", fallbackBytes)
	if err != nil {
		t.Fatal(err)
	}
	shaper := NewOpenTypeShaper(primary, fallback)
	if got := primary.kern[glyphPair{left: 1, right: 3}]; got != -100 {
		t.Fatalf("parsed kern pair = %d, want -100 (table=%v)", got, primary.kern)
	}

	shaped, err := shaper.Shape("primary", "ab")
	if err != nil {
		t.Fatal(err)
	}
	if len(shaped.Runs) != 1 || len(shaped.Runs[0].Glyphs) != 1 {
		t.Fatalf("ligature shaping = %#v", shaped.Runs)
	}
	lig := shaped.Runs[0].Glyphs[0]
	if lig.ID != 9 || lig.Cluster != (ClusterOffset{ByteStart: 0, ByteEnd: 2, RuneStart: 0, RuneEnd: 2}) {
		t.Errorf("ligature = %+v", lig)
	}

	shaped, err = shaper.Shape("primary", "ac")
	if err != nil {
		t.Fatal(err)
	}
	if len(shaped.Runs) != 1 || len(shaped.Runs[0].Glyphs) != 2 {
		t.Fatalf("kern shaping = %#v", shaped.Runs)
	}
	if math.Abs(shaped.Runs[0].Glyphs[1].KerningX-(-0.1)) > 1e-9 {
		t.Errorf("kern = %v, want -0.1", shaped.Runs[0].Glyphs[1].KerningX)
	}

	shaped, err = shaper.Shape("primary", "aλ")
	if err != nil {
		t.Fatal(err)
	}
	if len(shaped.Runs) != 2 || shaped.Runs[1].Font != "fallback" || shaped.Runs[1].Glyphs[0].ID != 1 {
		t.Fatalf("fallback shaping = %#v", shaped.Runs)
	}

	shaped, err = shaper.Shape("primary", "aאב")
	if err != nil {
		t.Fatal(err)
	}
	if len(shaped.Runs) != 2 || shaped.Runs[1].Direction != DirectionRightToLeft {
		t.Fatalf("bidi runs = %#v", shaped.Runs)
	}
	got := []GlyphID{shaped.Runs[1].Glyphs[0].ID, shaped.Runs[1].Glyphs[1].ID}
	if got[0] != 5 || got[1] != 4 {
		t.Errorf("RTL visual glyph order = %v, want [5 4]", got)
	}
}

func TestOpenTypeShaperReadsGPOSPairKerning(t *testing.T) {
	data := testOpenTypeFont(map[rune]uint16{'a': 1, 'c': 2}, 4, nil, nil, testGPOSPairKerning(1, 2, -100))
	font, err := NewOpenTypeFont("gpos", data)
	if err != nil {
		t.Fatal(err)
	}
	shaped, err := NewOpenTypeShaper(font).Shape("gpos", "ac")
	if err != nil {
		t.Fatal(err)
	}
	if len(shaped.Runs) != 1 || len(shaped.Runs[0].Glyphs) != 2 {
		t.Fatalf("shaped result = %+v", shaped)
	}
	if got := shaped.Runs[0].Glyphs[1].KerningX; math.Abs(got+0.1) > 1e-9 {
		t.Errorf("GPOS kerning = %v, want -0.1", got)
	}
}

func TestOpenTypeParserRejectsTruncatedFont(t *testing.T) {
	if _, err := ParseOpenTypeFont([]byte{0, 1, 0, 0}); err == nil {
		t.Fatal("expected truncated SFNT error")
	}
}

func TestSDFAndMSDFRasterizationAndMedian(t *testing.T) {
	square := GlyphOutline{Contours: []Contour{{{1, 1}, {7, 1}, {7, 7}, {1, 7}}}}
	sdf, err := RasterizeSDF(square, 8, 8, 4)
	if err != nil {
		t.Fatal(err)
	}
	msdf, err := RasterizeMSDF(square, 8, 8, 4)
	if err != nil {
		t.Fatal(err)
	}
	if sdf.Channels != 1 || msdf.Channels != 3 || len(msdf.Pixels) != 8*8*3 {
		t.Fatalf("bitmap shapes: sdf=%+v msdf=%+v", sdf, msdf)
	}
	if sdf.Pixels[3*8+3] <= 128 || sdf.Pixels[0] >= 128 {
		t.Errorf("SDF sign incorrect: inside=%d outside=%d", sdf.Pixels[3*8+3], sdf.Pixels[0])
	}
	idx := (3*8 + 3) * 3
	if Median3Bytes(msdf.Pixels[idx], msdf.Pixels[idx+1], msdf.Pixels[idx+2]) <= 128 {
		t.Errorf("MSDF median is not inside: %v", msdf.Pixels[idx:idx+3])
	}
	if Median3(0.9, 0.1, 0.5) != 0.5 || DecodeMSDF(0.2, 0.8, 0.6) != 0.6 {
		t.Fatal("median-of-three reconstruction is incorrect")
	}
	if d := SignedDistance(0.75, 4); math.Abs(d-2) > 1e-9 {
		t.Errorf("decoded distance=%v, want 2", d)
	}
	if _, err := RasterizeSDF(square, 8, 8, 0); err != ErrInvalidPixelRange {
		t.Errorf("invalid pixel range error=%v", err)
	}
}

// testOpenTypeFont emits a tiny cmap/hmtx/kern/GSUB SFNT, keeping the tests
// independent of platform-installed font files.
func testOpenTypeFont(mapping map[rune]uint16, glyphs int, kerns [][3]uint16, liga []uint16, gpos []byte) []byte {
	tables := map[string][]byte{}
	head := make([]byte, 54)
	binary.BigEndian.PutUint16(head[18:20], 1000)
	tables["head"] = head
	hhea := make([]byte, 36)
	binary.BigEndian.PutUint16(hhea[34:36], uint16(glyphs))
	tables["hhea"] = hhea
	maxp := make([]byte, 6)
	binary.BigEndian.PutUint16(maxp[4:6], uint16(glyphs))
	tables["maxp"] = maxp
	hmtx := make([]byte, glyphs*4)
	for i := 0; i < glyphs; i++ {
		binary.BigEndian.PutUint16(hmtx[i*4:], 600)
	}
	tables["hmtx"] = hmtx
	tables["cmap"] = testCmap12(mapping)
	if len(kerns) > 0 {
		b := make([]byte, 14+len(kerns)*6)
		binary.BigEndian.PutUint16(b[2:4], uint16(len(b)))
		binary.BigEndian.PutUint16(b[6:8], uint16(len(kerns)))
		p := 14
		for _, k := range kerns {
			binary.BigEndian.PutUint16(b[p:p+2], k[0])
			binary.BigEndian.PutUint16(b[p+2:p+4], k[1])
			binary.BigEndian.PutUint16(b[p+4:p+6], k[2])
			p += 6
		}
		table := make([]byte, 4+len(b))
		binary.BigEndian.PutUint16(table[2:4], 1)
		copy(table[4:], b)
		tables["kern"] = table
	}
	if len(liga) == 3 {
		tables["GSUB"] = testGSUBLigature(liga[0], liga[1], liga[2])
	}
	if len(gpos) > 0 {
		tables["GPOS"] = gpos
	}
	return testSFNT(tables)
}
func testCmap12(mapping map[rune]uint16) []byte {
	keys := make([]rune, 0, len(mapping))
	for r := range mapping {
		keys = append(keys, r)
	}
	sortRunes(keys)
	fmtLen := 16 + len(keys)*12
	sub := make([]byte, fmtLen)
	binary.BigEndian.PutUint16(sub, 12)
	binary.BigEndian.PutUint32(sub[4:8], uint32(fmtLen))
	binary.BigEndian.PutUint32(sub[12:16], uint32(len(keys)))
	p := 16
	for _, r := range keys {
		binary.BigEndian.PutUint32(sub[p:p+4], uint32(r))
		binary.BigEndian.PutUint32(sub[p+4:p+8], uint32(r))
		binary.BigEndian.PutUint32(sub[p+8:p+12], uint32(mapping[r]))
		p += 12
	}
	b := make([]byte, 12+len(sub))
	binary.BigEndian.PutUint16(b[2:4], 1)
	binary.BigEndian.PutUint16(b[4:6], 3)
	binary.BigEndian.PutUint16(b[6:8], 10)
	binary.BigEndian.PutUint32(b[8:12], 12)
	copy(b[12:], sub)
	return b
}
func sortRunes(r []rune) {
	for i := 1; i < len(r); i++ {
		for j := i; j > 0 && r[j] < r[j-1]; j-- {
			r[j], r[j-1] = r[j-1], r[j]
		}
	}
}
func testGSUBLigature(first, second, result uint16) []byte {
	sub := make([]byte, 24)
	binary.BigEndian.PutUint16(sub, 1)
	binary.BigEndian.PutUint16(sub[2:4], 18)
	binary.BigEndian.PutUint16(sub[4:6], 1)
	binary.BigEndian.PutUint16(sub[6:8], 8)
	binary.BigEndian.PutUint16(sub[8:10], 1)
	binary.BigEndian.PutUint16(sub[10:12], 4)
	binary.BigEndian.PutUint16(sub[12:14], result)
	binary.BigEndian.PutUint16(sub[14:16], 2)
	binary.BigEndian.PutUint16(sub[16:18], second)
	binary.BigEndian.PutUint16(sub[18:20], 1)
	binary.BigEndian.PutUint16(sub[20:22], 1)
	binary.BigEndian.PutUint16(sub[22:24], first)
	lookup := make([]byte, 8+len(sub))
	binary.BigEndian.PutUint16(lookup, 4)
	binary.BigEndian.PutUint16(lookup[4:6], 1)
	binary.BigEndian.PutUint16(lookup[6:8], 8)
	copy(lookup[8:], sub)
	feature := make([]byte, 14)
	binary.BigEndian.PutUint16(feature, 1)
	copy(feature[2:6], []byte("liga"))
	binary.BigEndian.PutUint16(feature[6:8], 8)
	binary.BigEndian.PutUint16(feature[10:12], 1)
	binary.BigEndian.PutUint16(feature[12:14], 0)
	lookupList := make([]byte, 4+len(lookup))
	binary.BigEndian.PutUint16(lookupList, 1)
	binary.BigEndian.PutUint16(lookupList[2:4], 4)
	copy(lookupList[4:], lookup)
	out := make([]byte, 10+len(feature)+len(lookupList))
	binary.BigEndian.PutUint32(out, 0x00010000)
	binary.BigEndian.PutUint16(out[6:8], 10)
	binary.BigEndian.PutUint16(out[8:10], uint16(10+len(feature)))
	copy(out[10:], feature)
	copy(out[10+len(feature):], lookupList)
	return out
}
func testGPOSPairKerning(first, second uint16, amount int16) []byte {
	sub := make([]byte, 24)
	binary.BigEndian.PutUint16(sub[0:2], 1)
	binary.BigEndian.PutUint16(sub[2:4], 18)
	binary.BigEndian.PutUint16(sub[4:6], 4) // ValueFormat1: xAdvance.
	binary.BigEndian.PutUint16(sub[8:10], 1)
	binary.BigEndian.PutUint16(sub[10:12], 12)
	binary.BigEndian.PutUint16(sub[12:14], 1)
	binary.BigEndian.PutUint16(sub[14:16], second)
	binary.BigEndian.PutUint16(sub[16:18], uint16(amount))
	binary.BigEndian.PutUint16(sub[18:20], 1)
	binary.BigEndian.PutUint16(sub[20:22], 1)
	binary.BigEndian.PutUint16(sub[22:24], first)
	lookup := make([]byte, 8+len(sub))
	binary.BigEndian.PutUint16(lookup, 2)
	binary.BigEndian.PutUint16(lookup[4:6], 1)
	binary.BigEndian.PutUint16(lookup[6:8], 8)
	copy(lookup[8:], sub)
	feature := make([]byte, 14)
	binary.BigEndian.PutUint16(feature, 1)
	copy(feature[2:6], []byte("kern"))
	binary.BigEndian.PutUint16(feature[6:8], 8)
	binary.BigEndian.PutUint16(feature[10:12], 1)
	lookupList := make([]byte, 4+len(lookup))
	binary.BigEndian.PutUint16(lookupList, 1)
	binary.BigEndian.PutUint16(lookupList[2:4], 4)
	copy(lookupList[4:], lookup)
	out := make([]byte, 10+len(feature)+len(lookupList))
	binary.BigEndian.PutUint32(out, 0x00010000)
	binary.BigEndian.PutUint16(out[6:8], 10)
	binary.BigEndian.PutUint16(out[8:10], uint16(10+len(feature)))
	copy(out[10:], feature)
	copy(out[10+len(feature):], lookupList)
	return out
}

func testSFNT(tables map[string][]byte) []byte {
	tags := make([]string, 0, len(tables))
	for tag := range tables {
		tags = append(tags, tag)
	}
	for i := 1; i < len(tags); i++ {
		for j := i; j > 0 && tags[j] < tags[j-1]; j-- {
			tags[j], tags[j-1] = tags[j-1], tags[j]
		}
	}
	out := make([]byte, 12+16*len(tags))
	binary.BigEndian.PutUint32(out, 0x00010000)
	binary.BigEndian.PutUint16(out[4:6], uint16(len(tags)))
	cursor := len(out)
	for i, tag := range tags {
		for cursor%4 != 0 {
			out = append(out, 0)
			cursor++
		}
		data := tables[tag]
		p := 12 + i*16
		copy(out[p:p+4], tag)
		binary.BigEndian.PutUint32(out[p+8:p+12], uint32(cursor))
		binary.BigEndian.PutUint32(out[p+12:p+16], uint32(len(data)))
		out = append(out, data...)
		cursor += len(data)
	}
	return out
}

var _ = binary.LittleEndian
