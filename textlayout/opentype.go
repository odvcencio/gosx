package textlayout

// This file contains a deliberately small, dependency-free OpenType reader and
// shaper. It implements the parts needed by canvas text (Unicode cmap, hmtx,
// legacy kern, GPOS pair positioning and GSUB ligatures); unsupported layout
// features are ignored rather than changing the deterministic fallback shaper.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
	"unicode"
	"unicode/utf8"
)

var ErrInvalidOpenTypeFont = errors.New("textlayout: invalid OpenType font")

type openTypeUnit struct {
	r              rune
	start, end, ri int
	dir            TextDirection
	face           *OpenTypeFont
	gid            uint16
}

type sfntTable struct{ offset, length uint32 }
type glyphPair struct{ left, right uint16 }
type fontLigature struct {
	components []uint16
	glyph      uint16
}

// OpenTypeFont is an immutable parsed TrueType/OpenType face. Font glyph IDs
// are exposed through ShapedGlyph.ID; advances and kerning are normalized to
// em units so a caller can scale them to its desired text size.
type OpenTypeFont struct {
	Name       string
	UnitsPerEm uint16
	glyphCount uint16
	advances   []uint16
	cmap       map[rune]uint16
	kern       map[glyphPair]int16
	ligatures  map[uint16][]fontLigature
}

// ParseOpenTypeFont parses a single-face SFNT font from memory. TrueType
// outlines are not needed for shaping; rasterization can be performed by
// extracting contours separately or supplied by the caller.
func ParseOpenTypeFont(data []byte) (*OpenTypeFont, error) {
	if len(data) < 12 {
		return nil, fmt.Errorf("%w: truncated SFNT header", ErrInvalidOpenTypeFont)
	}
	if string(data[:4]) == "ttcf" {
		return nil, fmt.Errorf("%w: TTC collections are not supported", ErrInvalidOpenTypeFont)
	}
	n := int(binary.BigEndian.Uint16(data[4:6]))
	if n == 0 || n > (len(data)-12)/16 {
		return nil, fmt.Errorf("%w: invalid table directory", ErrInvalidOpenTypeFont)
	}
	tables := make(map[string]sfntTable, n)
	for i := 0; i < n; i++ {
		p := 12 + i*16
		tag := string(data[p : p+4])
		off := binary.BigEndian.Uint32(data[p+8 : p+12])
		size := binary.BigEndian.Uint32(data[p+12 : p+16])
		if uint64(off)+uint64(size) > uint64(len(data)) {
			return nil, fmt.Errorf("%w: table %q outside file", ErrInvalidOpenTypeFont, tag)
		}
		tables[tag] = sfntTable{off, size}
	}
	table := func(tag string) []byte {
		t, ok := tables[tag]
		if !ok {
			return nil
		}
		return data[t.offset : t.offset+t.length]
	}
	head, hhea, maxp, hmtx, cmapData := table("head"), table("hhea"), table("maxp"), table("hmtx"), table("cmap")
	if len(head) < 54 || len(hhea) < 36 || len(maxp) < 6 || len(hmtx) < 4 || len(cmapData) < 4 {
		return nil, fmt.Errorf("%w: missing required TrueType tables", ErrInvalidOpenTypeFont)
	}
	font := &OpenTypeFont{Name: "OpenType", UnitsPerEm: binary.BigEndian.Uint16(head[18:20]), glyphCount: binary.BigEndian.Uint16(maxp[4:6]), cmap: make(map[rune]uint16), kern: make(map[glyphPair]int16), ligatures: make(map[uint16][]fontLigature)}
	if font.UnitsPerEm == 0 || font.glyphCount == 0 {
		return nil, fmt.Errorf("%w: zero units-per-em or glyph count", ErrInvalidOpenTypeFont)
	}
	nMetrics := int(binary.BigEndian.Uint16(hhea[34:36]))
	if nMetrics < 1 || nMetrics > int(font.glyphCount) || len(hmtx) < nMetrics*4+(int(font.glyphCount)-nMetrics)*2 {
		return nil, fmt.Errorf("%w: invalid hmtx metrics", ErrInvalidOpenTypeFont)
	}
	font.advances = make([]uint16, font.glyphCount)
	var last uint16
	for i := 0; i < int(font.glyphCount); i++ {
		if i < nMetrics {
			last = binary.BigEndian.Uint16(hmtx[i*4 : i*4+2])
		}
		font.advances[i] = last
	}
	if err := font.parseCmap(cmapData); err != nil {
		return nil, err
	}
	font.parseKern(table("kern"))
	font.parseGPOS(table("GPOS"))
	font.parseGSUB(table("GSUB"))
	return font, nil
}

// NewOpenTypeFont parses data and associates it with the supplied fallback name.
func NewOpenTypeFont(name string, data []byte) (*OpenTypeFont, error) {
	f, err := ParseOpenTypeFont(data)
	if err == nil && name != "" {
		f.Name = name
	}
	return f, err
}

// LoadOpenTypeFont is the named-font counterpart to ParseOpenTypeFont.
func LoadOpenTypeFont(name string, data []byte) (*OpenTypeFont, error) {
	return NewOpenTypeFont(name, data)
}

func (f *OpenTypeFont) glyph(r rune) uint16 {
	if f == nil {
		return 0
	}
	return f.cmap[r]
}
func (f *OpenTypeFont) advance(g uint16) float64 {
	if f == nil || int(g) >= len(f.advances) || f.UnitsPerEm == 0 {
		return 0
	}
	return float64(f.advances[g]) / float64(f.UnitsPerEm)
}

func (f *OpenTypeFont) parseCmap(data []byte) error {
	count := int(binary.BigEndian.Uint16(data[2:4]))
	if count > (len(data)-4)/8 {
		return fmt.Errorf("%w: invalid cmap directory", ErrInvalidOpenTypeFont)
	}
	type candidate struct {
		off    uint32
		format uint16
		score  int
	}
	cs := make([]candidate, 0, count)
	for i := 0; i < count; i++ {
		p := 4 + i*8
		platform := binary.BigEndian.Uint16(data[p : p+2])
		enc := binary.BigEndian.Uint16(data[p+2 : p+4])
		off := binary.BigEndian.Uint32(data[p+4 : p+8])
		if uint64(off)+2 > uint64(len(data)) {
			continue
		}
		format := binary.BigEndian.Uint16(data[off : off+2])
		score := 0
		if platform == 0 {
			score += 20
		}
		if platform == 3 && (enc == 1 || enc == 10) {
			score += 10
		}
		if format == 12 {
			score += 5
		} else if format == 4 {
			score += 3
		} else {
			continue
		}
		cs = append(cs, candidate{off, format, score})
	}
	sort.SliceStable(cs, func(i, j int) bool { return cs[i].score > cs[j].score })
	for _, c := range cs {
		var err error
		if c.format == 12 {
			err = f.parseCmap12(data[c.off:])
		} else {
			err = f.parseCmap4(data[c.off:])
		}
		if err == nil {
			return nil
		}
	}
	return fmt.Errorf("%w: no supported Unicode cmap", ErrInvalidOpenTypeFont)
}
func (f *OpenTypeFont) parseCmap12(b []byte) error {
	if len(b) < 16 {
		return ErrInvalidOpenTypeFont
	}
	length := binary.BigEndian.Uint32(b[4:8])
	groups := binary.BigEndian.Uint32(b[12:16])
	if length > uint32(len(b)) || groups > (length-16)/12 {
		return ErrInvalidOpenTypeFont
	}
	for i := uint32(0); i < groups; i++ {
		p := 16 + int(i)*12
		start, end, gid := binary.BigEndian.Uint32(b[p:p+4]), binary.BigEndian.Uint32(b[p+4:p+8]), binary.BigEndian.Uint32(b[p+8:p+12])
		if end < start || end > 0x10ffff {
			return ErrInvalidOpenTypeFont
		}
		for cp := start; cp <= end; cp++ {
			id := gid + (cp - start)
			if id < uint32(f.glyphCount) {
				f.cmap[rune(cp)] = uint16(id)
			}
			if cp == end {
				break
			}
		}
	}
	return nil
}
func (f *OpenTypeFont) parseCmap4(b []byte) error {
	if len(b) < 16 {
		return ErrInvalidOpenTypeFont
	}
	length := int(binary.BigEndian.Uint16(b[2:4]))
	if length > len(b) || length < 16 {
		return ErrInvalidOpenTypeFont
	}
	segCount := int(binary.BigEndian.Uint16(b[6:8]) / 2)
	if segCount == 0 || 16+segCount*8 > length {
		return ErrInvalidOpenTypeFont
	}
	endOff := 14
	startOff := endOff + segCount*2 + 2
	deltaOff := startOff + segCount*2
	rangeOff := deltaOff + segCount*2
	for i := 0; i < segCount; i++ {
		end := binary.BigEndian.Uint16(b[endOff+i*2 : endOff+i*2+2])
		start := binary.BigEndian.Uint16(b[startOff+i*2 : startOff+i*2+2])
		delta := int16(binary.BigEndian.Uint16(b[deltaOff+i*2 : deltaOff+i*2+2]))
		roPos := rangeOff + i*2
		ro := int(binary.BigEndian.Uint16(b[roPos : roPos+2]))
		if end < start {
			return ErrInvalidOpenTypeFont
		}
		for cp := uint32(start); cp <= uint32(end) && cp != 0xffff; cp++ {
			var gid uint16
			if ro == 0 {
				gid = uint16(uint32(cp) + uint32(int32(delta)))
			} else {
				addr := roPos + ro + int(cp-uint32(start))*2
				if addr+2 > length {
					return ErrInvalidOpenTypeFont
				}
				gid = binary.BigEndian.Uint16(b[addr : addr+2])
				if gid != 0 {
					gid = uint16(uint32(gid) + uint32(int32(delta)))
				}
			}
			if gid < uint16(f.glyphCount) && gid != 0 {
				f.cmap[rune(cp)] = gid
			}
		}
	}
	return nil
}
func (f *OpenTypeFont) parseKern(data []byte) {
	if len(data) < 4 {
		return
	}
	tables := int(binary.BigEndian.Uint16(data[2:4]))
	off := 4
	for i := 0; i < tables && off+6 <= len(data); i++ {
		length := int(binary.BigEndian.Uint16(data[off+2 : off+4]))
		if length < 6 || off+length > len(data) {
			return
		}
		coverage := binary.BigEndian.Uint16(data[off+4 : off+6])
		format := coverage >> 8
		if format == 0 && off+length >= off+14 {
			n := int(binary.BigEndian.Uint16(data[off+6 : off+8]))
			p := off + 14
			if p+n*6 <= off+length {
				for j := 0; j < n; j++ {
					q := p + j*6
					pair := glyphPair{binary.BigEndian.Uint16(data[q : q+2]), binary.BigEndian.Uint16(data[q+2 : q+4])}
					f.kern[pair] = int16(binary.BigEndian.Uint16(data[q+4 : q+6]))
				}
			}
		}
		off += length
	}
}

func (f *OpenTypeFont) parseGPOS(data []byte) {
	if len(data) < 10 {
		return
	}
	lookupOff := int(binary.BigEndian.Uint16(data[8:10]))
	if lookupOff+2 > len(data) {
		return
	}
	lookupCount := int(binary.BigEndian.Uint16(data[lookupOff : lookupOff+2]))
	if lookupCount > (len(data)-lookupOff-2)/2 {
		return
	}
	// Parse all pair-position lookups. Feature selection in GPOS is intentionally
	// permissive: pair adjustment tables conventionally contain only kerning.
	for i := 0; i < lookupCount; i++ {
		lo := lookupOff + int(binary.BigEndian.Uint16(data[lookupOff+2+i*2:lookupOff+4+i*2]))
		if lo+6 > len(data) {
			continue
		}
		typ := binary.BigEndian.Uint16(data[lo : lo+2])
		n := int(binary.BigEndian.Uint16(data[lo+4 : lo+6]))
		if n > (len(data)-lo-6)/2 {
			continue
		}
		for j := 0; j < n; j++ {
			so := lo + int(binary.BigEndian.Uint16(data[lo+6+j*2:lo+8+j*2]))
			if typ == 2 {
				f.parsePairPos(data, so)
			} else if typ == 9 && so+8 <= len(data) {
				extType := binary.BigEndian.Uint16(data[so+2 : so+4])
				extOff := binary.BigEndian.Uint32(data[so+4 : so+8])
				if extType == 2 && uint64(so)+uint64(extOff) < uint64(len(data)) {
					f.parsePairPos(data, so+int(extOff))
				}
			}
		}
	}
}
func (f *OpenTypeFont) parsePairPos(b []byte, off int) {
	if off+10 > len(b) {
		return
	}
	format := binary.BigEndian.Uint16(b[off : off+2])
	covOff := int(binary.BigEndian.Uint16(b[off+2 : off+4]))
	vf1 := binary.BigEndian.Uint16(b[off+4 : off+6])
	vf2 := binary.BigEndian.Uint16(b[off+6 : off+8])
	if vf1&4 == 0 {
		return
	}
	cov := readCoverage(b, off+covOff)
	size1, size2 := valueRecordSize(vf1), valueRecordSize(vf2)
	if format == 1 {
		n := int(binary.BigEndian.Uint16(b[off+8 : off+10]))
		if n > (len(b)-off-10)/2 {
			return
		}
		for i := 0; i < n && i < len(cov); i++ {
			pairOff := off + int(binary.BigEndian.Uint16(b[off+10+i*2:off+12+i*2]))
			if pairOff+2 > len(b) {
				continue
			}
			count := int(binary.BigEndian.Uint16(b[pairOff : pairOff+2]))
			p := pairOff + 2
			recordSize := 2 + size1 + size2
			if recordSize <= 0 || count > (len(b)-p)/recordSize {
				continue
			}
			for j := 0; j < count; j++ {
				q := p + j*recordSize
				second := binary.BigEndian.Uint16(b[q : q+2])
				amount := readXAdvance(b[q+2:q+2+size1], vf1)
				if amount != 0 {
					f.kern[glyphPair{cov[i], second}] = amount
				}
			}
		}
	}
}
func valueRecordSize(format uint16) int {
	n := 0
	for bit := uint(0); bit < 16; bit++ {
		if format&(1<<bit) != 0 {
			if bit < 4 {
				n += 2
			} else {
				n += 2
			}
		}
	}
	return n
}
func readXAdvance(b []byte, format uint16) int16 {
	p := 0
	for bit := uint(0); bit < 4; bit++ {
		if format&(1<<bit) != 0 {
			if bit == 2 && p+2 <= len(b) {
				return int16(binary.BigEndian.Uint16(b[p : p+2]))
			}
			p += 2
		}
	}
	return 0
}
func readCoverage(b []byte, off int) []uint16 {
	if off < 0 || off+4 > len(b) {
		return nil
	}
	format := binary.BigEndian.Uint16(b[off : off+2])
	n := int(binary.BigEndian.Uint16(b[off+2 : off+4]))
	out := []uint16{}
	if format == 1 {
		if n > (len(b)-off-4)/2 {
			return nil
		}
		for i := 0; i < n; i++ {
			out = append(out, binary.BigEndian.Uint16(b[off+4+i*2:off+6+i*2]))
		}
	} else if format == 2 {
		if n > (len(b)-off-4)/6 {
			return nil
		}
		for i := 0; i < n; i++ {
			p := off + 4 + i*6
			a, z := binary.BigEndian.Uint16(b[p:p+2]), binary.BigEndian.Uint16(b[p+2:p+4])
			for g := uint32(a); g <= uint32(z); g++ {
				out = append(out, uint16(g))
			}
		}
	}
	return out
}

func (f *OpenTypeFont) parseGSUB(data []byte) {
	if len(data) < 10 {
		return
	}
	lookupOff := int(binary.BigEndian.Uint16(data[8:10]))
	featureOff := int(binary.BigEndian.Uint16(data[6:8]))
	if lookupOff+2 > len(data) || featureOff+2 > len(data) {
		return
	}
	lookupCount := int(binary.BigEndian.Uint16(data[lookupOff : lookupOff+2]))
	if lookupCount > (len(data)-lookupOff-2)/2 {
		return
	}
	used := map[uint16]bool{}
	fc := int(binary.BigEndian.Uint16(data[featureOff : featureOff+2]))
	featureListPresent := fc > 0 && fc <= (len(data)-featureOff-2)/6
	if featureListPresent {
		for i := 0; i < fc; i++ {
			p := featureOff + 2 + i*6
			tag := string(data[p : p+4])
			if tag != "liga" && tag != "rlig" && tag != "clig" {
				continue
			}
			fo := featureOff + int(binary.BigEndian.Uint16(data[p+4:p+6]))
			if fo+4 > len(data) {
				continue
			}
			n := int(binary.BigEndian.Uint16(data[fo+2 : fo+4]))
			if n > (len(data)-fo-4)/2 {
				continue
			}
			for j := 0; j < n; j++ {
				used[binary.BigEndian.Uint16(data[fo+4+j*2:fo+6+j*2])] = true
			}
		}
	}
	// Some compact fonts omit the FeatureList altogether; in that case inspect
	// all lookups. A real list without liga/rlig/clig must not enable dlig.
	if !featureListPresent && len(used) == 0 {
		for i := 0; i < lookupCount; i++ {
			used[uint16(i)] = true
		}
	}
	indices := make([]int, 0, len(used))
	for i := range used {
		if int(i) < lookupCount {
			indices = append(indices, int(i))
		}
	}
	sort.Ints(indices)
	for _, i := range indices {
		lo := lookupOff + int(binary.BigEndian.Uint16(data[lookupOff+2+i*2:lookupOff+4+i*2]))
		if lo+6 > len(data) {
			continue
		}
		typ := binary.BigEndian.Uint16(data[lo : lo+2])
		n := int(binary.BigEndian.Uint16(data[lo+4 : lo+6]))
		if n > (len(data)-lo-6)/2 {
			continue
		}
		for j := 0; j < n; j++ {
			so := lo + int(binary.BigEndian.Uint16(data[lo+6+j*2:lo+8+j*2]))
			if typ == 4 {
				f.parseLigatureSubtable(data, so)
			} else if typ == 7 && so+8 <= len(data) {
				et := binary.BigEndian.Uint16(data[so+2 : so+4])
				eo := binary.BigEndian.Uint32(data[so+4 : so+8])
				if et == 4 && uint64(so)+uint64(eo) < uint64(len(data)) {
					f.parseLigatureSubtable(data, so+int(eo))
				}
			}
		}
	}
	for first := range f.ligatures {
		sort.SliceStable(f.ligatures[first], func(i, j int) bool {
			return len(f.ligatures[first][i].components) > len(f.ligatures[first][j].components)
		})
	}
}
func (f *OpenTypeFont) parseLigatureSubtable(b []byte, off int) {
	if off+6 > len(b) || binary.BigEndian.Uint16(b[off:off+2]) != 1 {
		return
	}
	covOff := int(binary.BigEndian.Uint16(b[off+2 : off+4]))
	sets := int(binary.BigEndian.Uint16(b[off+4 : off+6]))
	if sets > (len(b)-off-6)/2 {
		return
	}
	coverage := readCoverage(b, off+covOff)
	if len(coverage) < sets {
		return
	}
	for i := 0; i < sets; i++ {
		set := off + int(binary.BigEndian.Uint16(b[off+6+i*2:off+8+i*2]))
		if set+2 > len(b) {
			continue
		}
		n := int(binary.BigEndian.Uint16(b[set : set+2]))
		if n > (len(b)-set-2)/2 {
			continue
		}
		first := coverage[i]
		for j := 0; j < n; j++ {
			lig := set + int(binary.BigEndian.Uint16(b[set+2+j*2:set+4+j*2]))
			if lig+4 > len(b) {
				continue
			}
			gid := binary.BigEndian.Uint16(b[lig : lig+2])
			count := int(binary.BigEndian.Uint16(b[lig+2 : lig+4]))
			if count < 2 || count > (len(b)-lig-4)/2 {
				continue
			}
			parts := []uint16{first}
			for k := 1; k < count; k++ {
				parts = append(parts, binary.BigEndian.Uint16(b[lig+2+k*2:lig+4+k*2]))
			}
			f.ligatures[first] = append(f.ligatures[first], fontLigature{parts, gid})
		}
	}
}

// OpenTypeShaper shapes using an ordered fallback chain. The requested font is
// tried first by name, followed by every other registered face in insertion
// order. Bidi handling covers strong LTR/RTL runs and neutral inheritance; it
// preserves source clusters even when visual glyph order is reversed.
type OpenTypeShaper struct{ Fonts []*OpenTypeFont }

func NewOpenTypeShaper(fonts ...*OpenTypeFont) *OpenTypeShaper {
	s := &OpenTypeShaper{}
	for _, f := range fonts {
		if f != nil {
			s.Fonts = append(s.Fonts, f)
		}
	}
	return s
}
func (s *OpenTypeShaper) AddFont(font *OpenTypeFont) {
	if s != nil && font != nil {
		s.Fonts = append(s.Fonts, font)
	}
}
func (s *OpenTypeShaper) Shape(font, text string) (ShapedText, error) {
	result := ShapedText{Text: text, Font: font, Runs: make([]ShapedRun, 0)}
	if s == nil {
		return result, fmt.Errorf("textlayout: nil OpenType shaper")
	}
	if text == "" {
		return result, nil
	}
	if len(s.Fonts) == 0 {
		return result, fmt.Errorf("textlayout: OpenType shaper has no fonts")
	}
	if !utf8.ValidString(text) {
		return result, fmt.Errorf("textlayout: invalid UTF-8 input")
	}
	units := make([]openTypeUnit, 0, utf8.RuneCountInString(text))
	runeIndex := 0
	ordered := s.orderedFonts(font)
	for byteIndex, r := range text {
		end := byteIndex + utf8.RuneLen(r)
		var face *OpenTypeFont
		var gid uint16
		for _, candidate := range ordered {
			g := candidate.glyph(r)
			if g != 0 {
				face, gid = candidate, g
				break
			}
		}
		if face == nil {
			face = ordered[0]
			gid = face.glyph(r)
		}
		units = append(units, openTypeUnit{r: r, start: byteIndex, end: end, ri: runeIndex, face: face, gid: gid})
		runeIndex++
	}
	base := DirectionLeftToRight
	for i := range units {
		if d := bidiStrong(units[i].r); d != "" {
			base = d
			break
		}
	}
	prev := base
	for i := range units {
		if d := bidiStrong(units[i].r); d != "" {
			prev = d
		}
		units[i].dir = prev
	}
	// Resolve weak punctuation/whitespace to the surrounding strong run where
	// possible, preventing spaces from needlessly splitting a fallback face.
	for i := 1; i+1 < len(units); i++ {
		if bidiStrong(units[i].r) == "" && units[i-1].dir == units[i+1].dir {
			units[i].dir = units[i-1].dir
		}
	}
	type runUnits struct {
		units []openTypeUnit
		dir   TextDirection
		face  *OpenTypeFont
	}
	runs := []runUnits{}
	for _, u := range units {
		if len(runs) == 0 || runs[len(runs)-1].dir != u.dir || runs[len(runs)-1].face != u.face {
			runs = append(runs, runUnits{dir: u.dir, face: u.face})
		}
		runs[len(runs)-1].units = append(runs[len(runs)-1].units, u)
	}
	if base == DirectionRightToLeft {
		for i, j := 0, len(runs)-1; i < j; i, j = i+1, j-1 {
			runs[i], runs[j] = runs[j], runs[i]
		}
	}
	for _, ru := range runs {
		glyphs := shapeFontRun(ru.face, ru.units, ru.dir)
		run := ShapedRun{Font: ru.face.Name, Direction: ru.dir, Text: text[ru.units[0].start:ru.units[len(ru.units)-1].end], Cluster: ClusterOffset{ByteStart: ru.units[0].start, ByteEnd: ru.units[len(ru.units)-1].end, RuneStart: ru.units[0].ri, RuneEnd: ru.units[len(ru.units)-1].ri + 1}, Glyphs: glyphs}
		for _, g := range glyphs {
			run.AdvanceX += g.AdvanceX + g.KerningX
			run.AdvanceY += g.AdvanceY + g.KerningY
		}
		result.AdvanceX += run.AdvanceX
		result.AdvanceY += run.AdvanceY
		result.Runs = append(result.Runs, run)
	}
	return result, nil
}
func (s *OpenTypeShaper) orderedFonts(request string) []*OpenTypeFont {
	out := make([]*OpenTypeFont, 0, len(s.Fonts))
	for _, f := range s.Fonts {
		if f.Name == request {
			out = append(out, f)
		}
	}
	for _, f := range s.Fonts {
		if f.Name != request {
			out = append(out, f)
		}
	}
	return out
}
func bidiStrong(r rune) TextDirection {
	if (r >= 0x0590 && r <= 0x08ff) || (r >= 0xfb1d && r <= 0xfdff) || (r >= 0xfe70 && r <= 0xfeff) || (r >= 0x1e800 && r <= 0x1eeff) || unicode.In(r, unicode.Hebrew, unicode.Arabic) {
		return DirectionRightToLeft
	}
	if unicode.IsLetter(r) || unicode.IsDigit(r) {
		return DirectionLeftToRight
	}
	return ""
}
func shapeFontRun(f *OpenTypeFont, us []openTypeUnit, dir TextDirection) []ShapedGlyph {
	glyphs := make([]ShapedGlyph, 0, len(us))
	for _, u := range us {
		glyphs = append(glyphs, ShapedGlyph{ID: GlyphID(u.gid), AdvanceX: f.advance(u.gid), Cluster: ClusterOffset{ByteStart: u.start, ByteEnd: u.end, RuneStart: u.ri, RuneEnd: u.ri + 1}})
	}
	glyphs = f.ApplyOpenTypeLigatures(glyphs)
	for i := 1; i < len(glyphs); i++ {
		pair := glyphPair{uint16(glyphs[i-1].ID), uint16(glyphs[i].ID)}
		glyphs[i].KerningX = float64(f.kern[pair]) / float64(f.UnitsPerEm)
	}
	if dir == DirectionRightToLeft {
		for i, j := 0, len(glyphs)-1; i < j; i, j = i+1, j-1 {
			glyphs[i], glyphs[j] = glyphs[j], glyphs[i]
		}
	}
	return glyphs
}

// ApplyOpenTypeLigatures replaces glyph sequences with the longest matching
// GSUB ligature, merging their source cluster. It is exported for low-level
// callers that already have glyph IDs.
func (f *OpenTypeFont) ApplyOpenTypeLigatures(glyphs []ShapedGlyph) []ShapedGlyph {
	if f == nil || len(glyphs) < 2 {
		return append([]ShapedGlyph(nil), glyphs...)
	}
	out := make([]ShapedGlyph, 0, len(glyphs))
	for i := 0; i < len(glyphs); {
		var found *fontLigature
		for j := range f.ligatures[uint16(glyphs[i].ID)] {
			l := &f.ligatures[uint16(glyphs[i].ID)][j]
			if i+len(l.components) > len(glyphs) {
				continue
			}
			ok := true
			for k := range l.components {
				if uint16(glyphs[i+k].ID) != l.components[k] {
					ok = false
					break
				}
			}
			if ok {
				found = l
				break
			}
		}
		if found == nil {
			out = append(out, glyphs[i])
			i++
			continue
		}
		g := glyphs[i]
		g.ID = GlyphID(found.glyph)
		g.AdvanceX = f.advance(found.glyph)
		g.AdvanceY = 0
		g.Cluster.ByteEnd = glyphs[i+len(found.components)-1].Cluster.ByteEnd
		g.Cluster.RuneEnd = glyphs[i+len(found.components)-1].Cluster.RuneEnd
		out = append(out, g)
		i += len(found.components)
	}
	return out
}
