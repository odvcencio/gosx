//go:build !js

package boardgpu

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/textlayout"
)

// TestBoardTextGlyphQuadsBatchLabelsAndPreserveSelenaAttributeOrder verifies
// label batches use six position/UV vertices per glyph and report the label
// ranges a renderer needs to replace only their DOM overlays.
func TestBoardTextGlyphQuadsBatchLabelsAndPreserveSelenaAttributeOrder(t *testing.T) {
	var batch BoardTextGeometry
	batch = AppendBoardTextGlyphQuads(batch, "score", []BoardTextGlyphQuad{
		{X: 2, Y: 3, Width: 4, Height: 5, U0: .1, V0: .2, U1: .3, V1: .4},
	})
	batch = AppendBoardTextGlyphQuads(batch, "name", []BoardTextGlyphQuad{
		{X: -1, Y: -2, Width: 2, Height: 3, U0: .5, V0: .6, U1: .7, V1: .8},
		{X: 1, Y: -2, Width: 2, Height: 3, U0: .7, V0: .6, U1: .9, V1: .8},
	})
	if len(batch.Positions) != 54 || len(batch.UVs) != 36 {
		t.Fatalf("batch stream lengths = %d positions, %d UVs; want 54 and 36", len(batch.Positions), len(batch.UVs))
	}
	if got, want := batch.Positions[:18], []float64{2, 3, 0, 6, 3, 0, 6, 8, 0, 2, 3, 0, 6, 8, 0, 2, 8, 0}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first glyph positions = %v, want %v", got, want)
	}
	if got, want := batch.UVs[:12], []float64{.1, .4, .3, .4, .3, .2, .1, .4, .3, .2, .1, .2}; !reflect.DeepEqual(got, want) {
		t.Fatalf("first glyph UVs = %v, want %v", got, want)
	}
	wantRanges := []BoardTextLabelRange{
		{LabelID: "score", FirstVertex: 0, VertexCount: 6},
		{LabelID: "name", FirstVertex: 6, VertexCount: 12},
	}
	if !reflect.DeepEqual(batch.Labels, wantRanges) {
		t.Fatalf("label ranges = %+v, want %+v", batch.Labels, wantRanges)
	}
}

// TestBoardTextGlyphQuadsEmptyLabelDoesNotClaimDOMReplacement ensures a label
// with no drawable glyphs remains available to the existing overlay path.
func TestBoardTextGlyphQuadsEmptyLabelDoesNotClaimDOMReplacement(t *testing.T) {
	batch := AppendBoardTextGlyphQuads(BoardTextGeometry{}, "empty", nil)
	if len(batch.Positions) != 0 || len(batch.UVs) != 0 || len(batch.Labels) != 0 {
		t.Fatalf("empty label changed geometry: %+v", batch)
	}
}

// TestBoardTextSelenaSourceEmbedded guards the embed: an empty source means the
// //go:embed failed.
func TestBoardTextSelenaSourceEmbedded(t *testing.T) {
	if strings.TrimSpace(BoardTextSelenaSource) == "" {
		t.Fatal("BoardTextSelenaSource is empty (embed failed)")
	}
	if !strings.Contains(BoardTextSelenaSource, "material BoardText") {
		t.Errorf("BoardTextSelenaSource missing the BoardText material declaration")
	}
}

// TestBoardTextStaticMaterialMatchesSelenaCompile pins the static browser-runtime
// glyph shader payload to the Selena compiler output, so editing board_text.sel
// without regenerating the static WGSL/layout fails CI (mirrors BoardFill).
func TestBoardTextStaticMaterialMatchesSelenaCompile(t *testing.T) {
	material, _, err := scene.CompileSelenaMaterial(
		[]byte(BoardTextSelenaSource),
		scene.SelenaMaterialOptions{Material: "BoardText"},
	)
	if err != nil {
		t.Fatalf("CompileSelenaMaterial(BoardText): %v", err)
	}
	if material.VertexWGSL != boardTextStaticMaterial.VertexWGSL {
		t.Fatalf("static vertex WGSL drifted from Selena output\n--- got (Selena) ---\n%s\n--- want (static) ---\n%s", material.VertexWGSL, boardTextStaticMaterial.VertexWGSL)
	}
	if material.FragmentWGSL != boardTextStaticMaterial.FragmentWGSL {
		t.Fatalf("static fragment WGSL drifted from Selena output")
	}
	got, err := json.Marshal(boardTextStaticMaterial.ShaderLayout)
	if err != nil {
		t.Fatalf("marshal static shader layout: %v", err)
	}
	want, err := json.Marshal(material.ShaderLayout)
	if err != nil {
		t.Fatalf("marshal compiled shader layout: %v", err)
	}
	if string(got) != string(want) {
		t.Fatalf("static shader layout drifted from Selena output\ngot:  %s\nwant: %s", got, want)
	}
}

// TestBoardTextCompiledReturnsStatic verifies the accessor returns the pinned
// material (the glyph pass / bundle attach reads it through this seam).
func TestBoardTextCompiledReturnsStatic(t *testing.T) {
	m, err := boardTextCompiled()
	if err != nil {
		t.Fatalf("boardTextCompiled: %v", err)
	}
	if m.ShaderBackend != "selena" || strings.TrimSpace(m.FragmentWGSL) == "" {
		t.Fatalf("boardTextCompiled returned an empty/non-selena material: %+v", m)
	}
}

type boardTextTestShaper struct {
	results map[string]textlayout.ShapedText
	errors  map[string]error
}

func (s boardTextTestShaper) Shape(font, text string) (textlayout.ShapedText, error) {
	if err := s.errors[text]; err != nil {
		return textlayout.ShapedText{}, err
	}
	shaped, ok := s.results[text]
	if !ok {
		return textlayout.ShapedText{}, errors.New("unexpected text")
	}
	return shaped, nil
}

func TestAppendShapedBoardTextUsesAtlasAndClusterLayout(t *testing.T) {
	atlas := textlayout.NewGlyphAtlas(16, 8, 1)
	shaped := textlayout.ShapedText{
		Font: "fallback",
		Runs: []textlayout.ShapedRun{{
			Font: "test-font", Direction: textlayout.DirectionLeftToRight, AdvanceX: 5,
			Glyphs: []textlayout.ShapedGlyph{
				{ID: 65, AdvanceX: 2, Cluster: textlayout.ClusterOffset{ByteStart: 0, ByteEnd: 3, RuneStart: 0, RuneEnd: 2}},
				{ID: 769, OffsetX: -2, OffsetY: 1, Cluster: textlayout.ClusterOffset{ByteStart: 0, ByteEnd: 3, RuneStart: 0, RuneEnd: 2}},
				{ID: 66, AdvanceX: 3, Cluster: textlayout.ClusterOffset{ByteStart: 3, ByteEnd: 4, RuneStart: 2, RuneEnd: 3}},
			},
		}},
	}
	metrics := func(font string, glyph textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		if font != "test-font" {
			t.Errorf("metrics font = %q, want test-font", font)
		}
		return BoardTextGlyphMetrics{BitmapWidth: 2, BitmapHeight: 3, Width: 1.5, Height: 2}, nil
	}
	batch, err := AppendShapedBoardText(BoardTextGeometry{}, "composed", shaped, atlas, metrics)
	if err != nil {
		t.Fatalf("AppendShapedBoardText: %v", err)
	}
	if len(batch.Positions) != 54 || len(batch.UVs) != 36 || atlas.Len() != 3 {
		t.Fatalf("geometry lengths or atlas size: positions=%d UVs=%d atlas=%d", len(batch.Positions), len(batch.UVs), atlas.Len())
	}
	wantOrigins := [][2]float64{{0, 0}, {0, 1}, {2, 0}}
	for i, want := range wantOrigins {
		got := [2]float64{batch.Positions[i*18], batch.Positions[i*18+1]}
		if got != want {
			t.Errorf("glyph %d origin = %v, want %v", i, got, want)
		}
	}
	for i, id := range []textlayout.GlyphID{65, 769, 66} {
		rect, ok := atlas.Lookup(textlayout.GlyphKey{Font: "test-font", GlyphID: id})
		if !ok {
			t.Fatalf("glyph %d missing from atlas", id)
		}
		gotUV := batch.UVs[i*12 : i*12+2]
		if !reflect.DeepEqual(gotUV, []float64{rect.U0, rect.V1}) {
			t.Errorf("glyph %d first UV = %v, want atlas-backed %v", id, gotUV, []float64{rect.U0, rect.V1})
		}
	}
	if !reflect.DeepEqual(batch.Labels, []BoardTextLabelRange{{LabelID: "composed", FirstVertex: 0, VertexCount: 18}}) {
		t.Fatalf("label ranges = %+v", batch.Labels)
	}
}

func TestBuildShapedBoardTextGeometryPreservesLabelOrder(t *testing.T) {
	shaper := boardTextTestShaper{results: map[string]textlayout.ShapedText{
		"first":  {Font: "font", Runs: []textlayout.ShapedRun{{Direction: textlayout.DirectionLeftToRight, AdvanceX: 2, Glyphs: []textlayout.ShapedGlyph{{ID: 1, AdvanceX: 2}}}}},
		"second": {Font: "font", Runs: []textlayout.ShapedRun{{Direction: textlayout.DirectionLeftToRight, AdvanceX: 1, Glyphs: []textlayout.ShapedGlyph{{ID: 2, AdvanceX: 1}}}}},
	}}
	atlas := textlayout.NewGlyphAtlas(8, 4, 0)
	labels := []BoardTextLabel{{LabelID: "a", Font: "font", Text: "first"}, {LabelID: "b", Font: "font", Text: "second"}}
	batch, err := BuildShapedBoardTextGeometry(labels, shaper, atlas, func(string, textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		return BoardTextGlyphMetrics{BitmapWidth: 1, BitmapHeight: 1, Width: 1, Height: 1}, nil
	})
	if err != nil {
		t.Fatalf("BuildShapedBoardTextGeometry: %v", err)
	}
	want := []BoardTextLabelRange{{LabelID: "a", FirstVertex: 0, VertexCount: 6}, {LabelID: "b", FirstVertex: 6, VertexCount: 6}}
	if !reflect.DeepEqual(batch.Labels, want) {
		t.Fatalf("label ranges = %+v, want %+v", batch.Labels, want)
	}
	if batch.Positions[0] != 0 || batch.Positions[18] != 0 || atlas.Len() != 2 {
		t.Fatalf("labels did not start at independent origins or atlas entries missing: positions=%v atlas=%d", batch.Positions, atlas.Len())
	}
}

func TestShapedBoardTextAtlasOverflowRollsBackAndCanRecover(t *testing.T) {
	atlas := textlayout.NewGlyphAtlas(7, 4, 0)
	shaped := textlayout.ShapedText{Font: "font", Runs: []textlayout.ShapedRun{{
		Direction: textlayout.DirectionLeftToRight, AdvanceX: 7,
		Glyphs: []textlayout.ShapedGlyph{{ID: 1, AdvanceX: 4}, {ID: 2, AdvanceX: 3}},
	}}}
	metrics := func(_ string, glyph textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		width := 4
		if glyph.ID == 2 {
			width = 5
		}
		return BoardTextGlyphMetrics{BitmapWidth: width, BitmapHeight: 4, Width: float64(width), Height: 4}, nil
	}
	original := AppendBoardTextGlyphQuads(BoardTextGeometry{}, "existing", []BoardTextGlyphQuad{{Width: 1, Height: 1}})
	got, err := AppendShapedBoardText(original, "overflow", shaped, atlas, metrics)
	if !errors.Is(err, textlayout.ErrAtlasFull) {
		t.Fatalf("overflow error = %v, want ErrAtlasFull", err)
	}
	if !reflect.DeepEqual(got, original) {
		t.Fatalf("failed append changed geometry: got %+v want %+v", got, original)
	}
	if atlas.Len() != 0 || atlas.OverflowCount() != 1 {
		t.Fatalf("failed append atlas state: len=%d overflows=%d, want 0 and 1", atlas.Len(), atlas.OverflowCount())
	}

	atlas.Reset()
	metrics = func(_ string, glyph textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		width := 4
		if glyph.ID == 2 {
			width = 3
		}
		return BoardTextGlyphMetrics{BitmapWidth: width, BitmapHeight: 4, Width: float64(width), Height: 4}, nil
	}
	got, err = AppendShapedBoardText(original, "recovered", shaped, atlas, metrics)
	if err != nil {
		t.Fatalf("AppendShapedBoardText after reset: %v", err)
	}
	if atlas.Len() != 2 || atlas.OverflowCount() != 0 || len(got.Labels) != 2 {
		t.Fatalf("recovered state: atlas=%d overflows=%d labels=%+v", atlas.Len(), atlas.OverflowCount(), got.Labels)
	}
}

func TestBuildShapedBoardTextGeometryFailureIsAtomic(t *testing.T) {
	shapeErr := errors.New("shape failed")
	shaper := boardTextTestShaper{
		results: map[string]textlayout.ShapedText{
			"ok": {Font: "font", Runs: []textlayout.ShapedRun{{Glyphs: []textlayout.ShapedGlyph{{ID: 1}}}}},
		},
		errors: map[string]error{"bad": shapeErr},
	}
	atlas := textlayout.NewGlyphAtlas(8, 8, 0)
	geometry, err := BuildShapedBoardTextGeometry([]BoardTextLabel{{LabelID: "first", Font: "font", Text: "ok"}, {LabelID: "second", Font: "font", Text: "bad"}}, shaper, atlas, func(string, textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		return BoardTextGlyphMetrics{BitmapWidth: 2, BitmapHeight: 2, Width: 2, Height: 2}, nil
	})
	if !errors.Is(err, shapeErr) {
		t.Fatalf("build error = %v, want wrapped shape error", err)
	}
	if !reflect.DeepEqual(geometry, BoardTextGeometry{}) || atlas.Len() != 0 {
		t.Fatalf("failed build left geometry or atlas entries: %+v, atlas=%d", geometry, atlas.Len())
	}
}

func TestAppendShapedBoardTextEmptyAndNoInkGlyphs(t *testing.T) {
	atlas := textlayout.NewGlyphAtlas(8, 8, 0)
	unchanged := AppendBoardTextGlyphQuads(BoardTextGeometry{}, "kept", []BoardTextGlyphQuad{{Width: 1, Height: 1}})
	got, err := AppendShapedBoardText(unchanged, "empty", textlayout.ShapedText{}, atlas, nil)
	if err != nil || !reflect.DeepEqual(got, unchanged) {
		t.Fatalf("empty shaped text = %+v, %v; want unchanged geometry", got, err)
	}
	spaced := textlayout.ShapedText{Runs: []textlayout.ShapedRun{{Direction: textlayout.DirectionLeftToRight, Glyphs: []textlayout.ShapedGlyph{{ID: 32, AdvanceX: 4}}}}}
	got, err = AppendShapedBoardText(got, "space", spaced, atlas, func(string, textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error) {
		return BoardTextGlyphMetrics{}, nil
	})
	if err != nil || !reflect.DeepEqual(got, unchanged) || atlas.Len() != 0 {
		t.Fatalf("no-ink glyph changed geometry or atlas: %+v err=%v atlas=%d", got, err, atlas.Len())
	}
}
