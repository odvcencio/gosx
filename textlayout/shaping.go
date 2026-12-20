package textlayout

import (
	"fmt"
	"unicode/utf8"

	"github.com/rivo/uniseg"
)

// GlyphID identifies a glyph in a font. DefaultShaper uses the Unicode code
// point as a deterministic fallback ID; font-backed shapers may use font IDs.
type GlyphID uint32

// TextDirection is the writing direction of a shaped run.
type TextDirection string

const (
	DirectionLeftToRight TextDirection = "ltr"
	DirectionRightToLeft TextDirection = "rtl"
	DirectionTopToBottom TextDirection = "ttb"
)

// ClusterOffset maps a glyph back to the byte and rune range in the input text.
type ClusterOffset struct {
	ByteStart int `json:"byteStart"`
	ByteEnd   int `json:"byteEnd"`
	RuneStart int `json:"runeStart"`
	RuneEnd   int `json:"runeEnd"`
}

// ShapedGlyph contains positioning data for one glyph. Kerning is kept
// separate from advance so renderers can preserve the original font metrics.
type ShapedGlyph struct {
	ID       GlyphID       `json:"id"`
	AdvanceX float64       `json:"advanceX"`
	AdvanceY float64       `json:"advanceY"`
	KerningX float64       `json:"kerningX,omitempty"`
	KerningY float64       `json:"kerningY,omitempty"`
	OffsetX  float64       `json:"offsetX,omitempty"`
	OffsetY  float64       `json:"offsetY,omitempty"`
	Cluster  ClusterOffset `json:"cluster"`
}

// ShapedRun is a contiguous run with a common font and text direction.
type ShapedRun struct {
	Font      string        `json:"font,omitempty"`
	Direction TextDirection `json:"direction"`
	Text      string        `json:"text"`
	Cluster   ClusterOffset `json:"cluster"`
	Glyphs    []ShapedGlyph `json:"glyphs"`
	AdvanceX  float64       `json:"advanceX"`
	AdvanceY  float64       `json:"advanceY"`
}

// ShapedText is the result of shaping a string into one or more font runs.
type ShapedText struct {
	Text     string      `json:"text"`
	Font     string      `json:"font,omitempty"`
	Runs     []ShapedRun `json:"runs"`
	AdvanceX float64     `json:"advanceX"`
	AdvanceY float64     `json:"advanceY"`
}

// Shaper converts text into positioned glyph runs. Cluster offsets are byte
// and rune offsets into the text passed to Shape.
type Shaper interface {
	Shape(font, text string) (ShapedText, error)
}

// DefaultShaper is a deterministic fallback shaper. It uses the supplied
// measurer (ApproximateMeasurer when nil) for cluster advances, maps runes to
// glyph IDs, and leaves kerning and offsets at zero. It is suitable for
// planning and tests, not a replacement for a font engine's ligature shaping.
type DefaultShaper struct {
	Measurer BatchMeasurer
}

// NewDefaultShaper returns a fallback shaper using measurer, or approximate
// metrics when measurer is nil.
func NewDefaultShaper(measurer BatchMeasurer) DefaultShaper {
	return DefaultShaper{Measurer: measurer}
}

// Shape deterministically creates one left-to-right run, retaining grapheme
// cluster offsets while assigning each code point a fallback glyph ID.
// Shape deterministically creates one left-to-right run, retaining grapheme
// cluster offsets while assigning each code point a fallback glyph ID. The
// grapheme's measured advance is attached to its first glyph.
func (s DefaultShaper) Shape(font, text string) (ShapedText, error) {
	result := ShapedText{Text: text, Font: font, Runs: make([]ShapedRun, 0, 1)}
	if text == "" {
		return result, nil
	}

	type grapheme struct {
		text      string
		byteStart int
		byteEnd   int
		runeStart int
		runeEnd   int
	}
	clusters := make([]grapheme, 0, utf8.RuneCountInString(text))
	byteOffset, runeOffset := 0, 0
	iterator := uniseg.NewGraphemes(text)
	for iterator.Next() {
		part := iterator.Str()
		runeCount := utf8.RuneCountInString(part)
		clusters = append(clusters, grapheme{
			text: part, byteStart: byteOffset, byteEnd: byteOffset + len(part),
			runeStart: runeOffset, runeEnd: runeOffset + runeCount,
		})
		byteOffset += len(part)
		runeOffset += runeCount
	}

	texts := make([]string, len(clusters))
	for i, cluster := range clusters {
		texts[i] = cluster.text
	}
	measurer := s.Measurer
	if measurer == nil {
		measurer = ApproximateMeasurer{}
	}
	advances, err := measurer.MeasureBatch(font, texts)
	if err != nil {
		return ShapedText{}, err
	}
	if len(advances) != len(clusters) {
		return ShapedText{}, fmt.Errorf("textlayout: shaper measurer returned %d advances for %d clusters", len(advances), len(clusters))
	}

	run := ShapedRun{
		Font: font, Direction: DirectionLeftToRight, Text: text,
		Cluster: ClusterOffset{ByteStart: 0, ByteEnd: len(text), RuneStart: 0, RuneEnd: utf8.RuneCountInString(text)},
		Glyphs:  make([]ShapedGlyph, 0, utf8.RuneCountInString(text)),
	}
	for i, cluster := range clusters {
		clusterOffset := ClusterOffset{
			ByteStart: cluster.byteStart, ByteEnd: cluster.byteEnd,
			RuneStart: cluster.runeStart, RuneEnd: cluster.runeEnd,
		}
		firstGlyph := true
		for _, r := range cluster.text {
			glyph := ShapedGlyph{ID: GlyphID(r), Cluster: clusterOffset}
			if firstGlyph {
				glyph.AdvanceX = advances[i]
				firstGlyph = false
			}
			run.Glyphs = append(run.Glyphs, glyph)
		}
		run.AdvanceX += advances[i]
	}
	result.Runs = append(result.Runs, run)
	result.AdvanceX = run.AdvanceX
	result.AdvanceY = run.AdvanceY
	return result, nil
}

// MeasureShaped shapes the normalized source once, assigning glyph advances to
// prepared grapheme tokens by cluster offsets. This preserves kerning and
// ligature advances across token boundaries. Existing Measure remains
// unchanged for callers that do not opt into shaping.
func MeasureShaped(prepared Prepared, shaper Shaper, font string) (Measured, error) {
	if shaper == nil {
		return Measured{}, fmt.Errorf("textlayout: nil shaper")
	}
	measured, err := Measure(prepared, shapedBatchMeasurer{shaper: shaper}, font)
	if err != nil {
		return Measured{}, err
	}
	shaped, err := shaper.Shape(font, prepared.Source)
	if err != nil {
		return Measured{}, err
	}
	for i := range measured.Tokens {
		measured.Tokens[i].Width = 0
	}
	for _, run := range shaped.Runs {
		for _, glyph := range run.Glyphs {
			width := glyph.AdvanceX + glyph.KerningX
			if width == 0 {
				continue
			}
			for i, token := range measured.Tokens {
				if token.Kind == TokenNewline || token.Kind == TokenTab || token.Kind == TokenSoftHyphen || token.Kind == TokenBreak {
					continue
				}
				if glyph.Cluster.ByteStart < token.ByteEnd && glyph.Cluster.ByteEnd > token.ByteStart {
					measured.Tokens[i].Width += width
					break
				}
			}
		}
	}
	measured.Shaping = &shaped
	return measured, nil
}

// MeasureWithShaper is an alias for MeasureShaped.
func MeasureWithShaper(prepared Prepared, shaper Shaper, font string) (Measured, error) {
	return MeasureShaped(prepared, shaper, font)
}

type shapedBatchMeasurer struct {
	shaper Shaper
}

func (m shapedBatchMeasurer) MeasureBatch(font string, texts []string) ([]float64, error) {
	widths := make([]float64, len(texts))
	for i, text := range texts {
		shaped, err := m.shaper.Shape(font, text)
		if err != nil {
			return nil, err
		}
		widths[i] = shapedAdvance(shaped)
	}
	return widths, nil
}

// shapedAdvance returns a shaped string's horizontal advance, including
// per-glyph kerning, for shapers that populate runs but not the summary field.
func shapedAdvance(shaped ShapedText) float64 {
	if shaped.AdvanceX != 0 {
		return shaped.AdvanceX
	}
	var advance float64
	for _, run := range shaped.Runs {
		if run.AdvanceX != 0 {
			advance += run.AdvanceX
			continue
		}
		for _, glyph := range run.Glyphs {
			advance += glyph.AdvanceX + glyph.KerningX
		}
	}
	return advance
}

// ShapingFor returns a copy of the optional full-text shaping metadata.
func (m Measured) ShapingFor() (ShapedText, bool) {
	if m.Shaping == nil {
		return ShapedText{}, false
	}
	return *m.Shaping, true
}

var _ Shaper = DefaultShaper{}
