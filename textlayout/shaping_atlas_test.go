package textlayout

import (
	"errors"
	"testing"
)

func TestDefaultShaperUsesDeterministicClusters(t *testing.T) {
	shaped, err := NewDefaultShaper(MonospaceMeasurer{Advance: 2}).Shape("mono", "Aé👩‍💻")
	if err != nil {
		t.Fatalf("shape text: %v", err)
	}
	if len(shaped.Runs) != 1 || len(shaped.Runs[0].Glyphs) != 5 {
		t.Fatalf("expected one run with five codepoint glyphs, got %#v", shaped.Runs)
	}
	if shaped.AdvanceX != 10 {
		t.Fatalf("expected five rune advances (10), got %v", shaped.AdvanceX)
	}
	glyphs := shaped.Runs[0].Glyphs
	if glyphs[1].Cluster.ByteStart != 1 || glyphs[1].Cluster.ByteEnd != 3 || glyphs[1].Cluster.RuneStart != 1 || glyphs[1].Cluster.RuneEnd != 2 {
		t.Fatalf("unexpected multibyte cluster offsets: %#v", glyphs[1].Cluster)
	}
	if glyphs[2].Cluster != glyphs[3].Cluster || glyphs[3].Cluster != glyphs[4].Cluster {
		t.Fatalf("joined emoji codepoints must share one grapheme cluster: %#v", glyphs[2:])
	}
}

func TestMeasureShapedAttachesOptionalMetadata(t *testing.T) {
	prepared := Prepare("hello world", PrepareOptions{WhiteSpace: WhiteSpaceNormal})
	measured, err := MeasureShaped(prepared, NewDefaultShaper(MonospaceMeasurer{Advance: 1}), "mono")
	if err != nil {
		t.Fatalf("measure shaped text: %v", err)
	}
	if len(measured.Tokens) != 11 {
		t.Fatalf("expected one measured token per rune, got %d", len(measured.Tokens))
	}
	if measured.Tokens[0].Width != 1 || measured.Tokens[5].Width != 1 || measured.Tokens[10].Width != 1 {
		t.Fatalf("unexpected shaped token advances: %#v", measured.Tokens)
	}
	metadata, ok := measured.ShapingFor()
	if !ok || metadata.Text != prepared.Source || metadata.AdvanceX != 11 {
		t.Fatalf("unexpected shaping metadata: %#v, present=%v", metadata, ok)
	}
	plain, err := Measure(prepared, MonospaceMeasurer{Advance: 1}, "mono")
	if err != nil {
		t.Fatalf("measure plain text: %v", err)
	}
	if _, ok := plain.ShapingFor(); ok {
		t.Fatal("plain measurements should not include opt-in shaping metadata")
	}
}

func TestDefaultShaperRejectsBadAdvanceCount(t *testing.T) {
	_, err := NewDefaultShaper(badAdvanceMeasurer{}).Shape("font", "ab")
	if err == nil {
		t.Fatal("expected bad advance count to fail")
	}
}

type badAdvanceMeasurer struct{}

func (badAdvanceMeasurer) MeasureBatch(string, []string) ([]float64, error) { return []float64{1}, nil }

func TestGlyphAtlasShelfPackingPaddingUVAndIdempotence(t *testing.T) {
	atlas := NewGlyphAtlas(16, 12, 1)
	first, err := atlas.Pack(GlyphKey{Font: "mono", GlyphID: 1}, 4, 3)
	if err != nil {
		t.Fatalf("pack first glyph: %v", err)
	}
	second, err := atlas.Pack(GlyphKey{Font: "mono", GlyphID: 2}, 6, 3)
	if err != nil {
		t.Fatalf("pack second glyph: %v", err)
	}
	third, err := atlas.Pack(GlyphKey{Font: "mono", GlyphID: 3}, 4, 3)
	if err != nil {
		t.Fatalf("pack third glyph on new shelf: %v", err)
	}
	if first.X != 1 || first.Y != 1 || second.X != 7 || second.Y != 1 || third.X != 1 || third.Y != 6 {
		t.Fatalf("unexpected shelf positions: %#v %#v %#v", first, second, third)
	}
	if first.U0 != 1.0/16 || first.V0 != 1.0/12 || first.U1 != 5.0/16 || first.V1 != 4.0/12 {
		t.Fatalf("unexpected normalized UVs: %#v", first)
	}
	duplicate, err := atlas.Pack(GlyphKey{Font: "mono", GlyphID: 1}, 4, 3)
	if err != nil || duplicate != first {
		t.Fatalf("same-size pack should be idempotent: %#v, %v", duplicate, err)
	}
	if atlas.Len() != 3 {
		t.Fatalf("expected three packed glyphs, got %d", atlas.Len())
	}
	if !atlas.Evict(GlyphKey{Font: "mono", GlyphID: 2}) || atlas.Evict(GlyphKey{Font: "mono", GlyphID: 9}) {
		t.Fatal("evict should remove only a present glyph")
	}
	if atlas.Len() != 2 {
		t.Fatalf("expected two glyph entries after eviction, got %d", atlas.Len())
	}
	if found, ok := atlas.Lookup(GlyphKey{Font: "mono", GlyphID: 3}); !ok || found.Width != third.Width || found.Height != third.Height {
		t.Fatalf("lookup failed after compaction: %#v, %v", found, ok)
	}
}

func TestGlyphAtlasReportsOverflowAndResetEvicts(t *testing.T) {
	atlas := NewGlyphAtlas(8, 8, 1)
	if _, err := atlas.Pack(GlyphKey{GlyphID: 1}, 4, 4); err != nil {
		t.Fatalf("pack glyph: %v", err)
	}
	_, err := atlas.Pack(GlyphKey{GlyphID: 2}, 4, 4)
	if !errors.Is(err, ErrAtlasFull) {
		t.Fatalf("expected overflow, got %v", err)
	}
	var overflow *AtlasOverflowError
	if !errors.As(err, &overflow) || overflow.Width != 4 || overflow.Height != 4 {
		t.Fatalf("overflow details missing: %#v", overflow)
	}
	if atlas.OverflowCount() != 1 {
		t.Fatalf("expected one overflow, got %d", atlas.OverflowCount())
	}
	if !atlas.Evict(GlyphKey{GlyphID: 1}) {
		t.Fatal("expected eviction to remove packed glyph")
	}
	if _, err := atlas.Pack(GlyphKey{GlyphID: 2}, 4, 4); err != nil {
		t.Fatalf("eviction did not reclaim capacity: %v", err)
	}
	atlas.Reset()
	if atlas.Len() != 0 || atlas.OverflowCount() != 0 {
		t.Fatalf("reset did not clear atlas state: size=%d overflows=%d", atlas.Len(), atlas.OverflowCount())
	}
	if _, err := atlas.Pack(GlyphKey{GlyphID: 2}, 4, 4); err != nil {
		t.Fatalf("pack after reset: %v", err)
	}
}

func TestGlyphAtlasRejectsInvalidDimensions(t *testing.T) {
	atlas := NewGlyphAtlas(4, 4, 1)
	for _, size := range [][2]int{{0, 1}, {1, 0}, {-1, 2}} {
		if _, err := atlas.Pack(GlyphKey{GlyphID: GlyphID(size[0] + 10)}, size[0], size[1]); !errors.Is(err, ErrInvalidAtlasSize) {
			t.Fatalf("Pack(%v) error = %v, want invalid atlas size", size, err)
		}
	}
}
