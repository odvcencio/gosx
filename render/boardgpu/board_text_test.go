package boardgpu

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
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
