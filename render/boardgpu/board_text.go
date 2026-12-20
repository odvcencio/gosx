package boardgpu

import (
	_ "embed"
	"fmt"
	"math"

	"m31labs.dev/gosx/textlayout"
)

// BoardTextSelenaSource is the Selena (.sel) source for the canvas board's label
// glyph material. Like BoardFill it stays embedded so host-side tests can compile
// it and prove the static browser-runtime shader payload below has not drifted.
//
//go:embed board_text.sel
var BoardTextSelenaSource string

type boardTextMaterial struct {
	VertexWGSL    string
	FragmentWGSL  string
	ShaderBackend string
	ShaderLayout  map[string]any
}

func boardTextCompiled() (boardTextMaterial, error) {
	return boardTextStaticMaterial, nil
}

// BoardTextGlyphQuad is the already-laid-out coverage-atlas rectangle for one
// glyph. X/Y are its lower-left world-space corner; U0/V0 and U1/V1 describe
// the atlas rectangle from top-left to bottom-right. Layout and rasterization
// remain the caller's responsibility, so browser text metrics stay identical
// to the board's existing label renderer.
type BoardTextGlyphQuad struct {
	X, Y, Width, Height float64
	U0, V0, U1, V1      float64
}

// BoardTextLabelRange identifies the vertices emitted for one label. A renderer
// can upload these into shared buffers and issue per-label draws (including the
// label's textColor uniform), while omitting those labels from its DOM overlay.
type BoardTextLabelRange struct {
	LabelID     string
	FirstVertex int
	VertexCount int
}

// BoardTextGeometry is the interleavable input for one batched BoardText draw.
// Positions are xyz triples, UVs are uv pairs, and Labels maps glyph ranges
// back to the labels they replace.
type BoardTextGeometry struct {
	Positions []float64
	UVs       []float64
	Labels    []BoardTextLabelRange
}

// AppendBoardTextGlyphQuads appends one label's laid-out glyphs to shared
// triangle-list buffers. Each glyph adds six xyz vertices and six uv pairs using
// BoardText's position/uv attribute contract (locations 0/1). World +Y is up,
// while V0 is the atlas top, so the UVs are flipped vertically across the quad.
// The returned label range lets a renderer skip that label's DOM overlay; draws
// can be grouped by textColor or split by label to set BoardText's uniform.
// An empty glyph slice emits no range and leaves the batch unchanged.
func AppendBoardTextGlyphQuads(dst BoardTextGeometry, labelID string, glyphs []BoardTextGlyphQuad) BoardTextGeometry {
	firstVertex := len(dst.Positions) / 3
	for _, glyph := range glyphs {
		x0, y0 := glyph.X, glyph.Y
		x1, y1 := x0+glyph.Width, y0+glyph.Height
		dst.Positions = append(dst.Positions,
			x0, y0, 0, x1, y0, 0, x1, y1, 0,
			x0, y0, 0, x1, y1, 0, x0, y1, 0,
		)
		dst.UVs = append(dst.UVs,
			glyph.U0, glyph.V1, glyph.U1, glyph.V1, glyph.U1, glyph.V0,
			glyph.U0, glyph.V1, glyph.U1, glyph.V0, glyph.U0, glyph.V0,
		)
	}
	if count := len(dst.Positions)/3 - firstVertex; count > 0 {
		dst.Labels = append(dst.Labels, BoardTextLabelRange{
			LabelID: labelID, FirstVertex: firstVertex, VertexCount: count,
		})
	}
	return dst
}

// BoardTextGlyphMetrics describes a glyph's bitmap allocation and its world-space
// quad. Bitmap dimensions are in atlas pixels; Width and Height are in board
// units. A glyph with both bitmap dimensions set to zero has no visible ink but
// still participates in shaping advances (for example, a space).
type BoardTextGlyphMetrics struct {
	BitmapWidth, BitmapHeight int
	Width, Height             float64
	BearingX, BearingY        float64
}

// BoardTextGlyphMetricsFunc returns the raster bounds for one shaped glyph.
// It does not rasterize or upload pixels; it provides the dimensions needed to
// reserve atlas space and to build the corresponding board-space quad.
type BoardTextGlyphMetricsFunc func(font string, glyph textlayout.ShapedGlyph) (BoardTextGlyphMetrics, error)

// BoardTextLabel is the source text for one shaped label batch.
type BoardTextLabel struct {
	LabelID string
	Font    string
	Text    string
}

// AppendShapedBoardText appends a shaped label to a shared GPU batch, packing
// each visible glyph into atlas and placing glyph quads in shaped glyph order.
// Cluster offsets remain attached to the shaping result; advances, kerning and
// offsets are applied sequentially, making placement deterministic without
// reordering clusters. If metrics or packing fail, dst is unchanged and atlas
// allocations made by this call are evicted before returning the wrapped error.
func AppendShapedBoardText(dst BoardTextGeometry, labelID string, shaped textlayout.ShapedText, atlas *textlayout.GlyphAtlas, glyphMetrics BoardTextGlyphMetricsFunc) (BoardTextGeometry, error) {
	added := make([]textlayout.GlyphKey, 0)
	result, err := appendShapedBoardText(dst, labelID, shaped, atlas, glyphMetrics, &added)
	if err != nil {
		rollbackBoardTextAtlas(atlas, added)
		return dst, err
	}
	return result, nil
}

// BuildShapedBoardTextGeometry shapes and appends labels in input order. The
// operation is all-or-nothing for returned geometry and newly packed atlas
// entries: on any shaping, metrics, or capacity error it returns empty geometry
// and evicts entries reserved by this build. Overflow remains observable through
// GlyphAtlas.OverflowCount until the caller resets the atlas.
func BuildShapedBoardTextGeometry(labels []BoardTextLabel, shaper textlayout.Shaper, atlas *textlayout.GlyphAtlas, glyphMetrics BoardTextGlyphMetricsFunc) (BoardTextGeometry, error) {
	if len(labels) == 0 {
		return BoardTextGeometry{}, nil
	}
	if shaper == nil {
		return BoardTextGeometry{}, fmt.Errorf("board text: nil shaper")
	}
	added := make([]textlayout.GlyphKey, 0)
	var geometry BoardTextGeometry
	for _, label := range labels {
		shaped, err := shaper.Shape(label.Font, label.Text)
		if err != nil {
			rollbackBoardTextAtlas(atlas, added)
			return BoardTextGeometry{}, fmt.Errorf("board text label %q: shape: %w", label.LabelID, err)
		}
		geometry, err = appendShapedBoardText(geometry, label.LabelID, shaped, atlas, glyphMetrics, &added)
		if err != nil {
			rollbackBoardTextAtlas(atlas, added)
			return BoardTextGeometry{}, err
		}
	}
	return geometry, nil
}

func appendShapedBoardText(dst BoardTextGeometry, labelID string, shaped textlayout.ShapedText, atlas *textlayout.GlyphAtlas, glyphMetrics BoardTextGlyphMetricsFunc, added *[]textlayout.GlyphKey) (BoardTextGeometry, error) {
	visibleOrAdvanceGlyph := false
	for _, run := range shaped.Runs {
		if len(run.Glyphs) != 0 {
			visibleOrAdvanceGlyph = true
			break
		}
	}
	if !visibleOrAdvanceGlyph {
		return dst, nil
	}
	if glyphMetrics == nil {
		return dst, fmt.Errorf("board text label %q: nil glyph metrics", labelID)
	}
	quads := make([]BoardTextGlyphQuad, 0)
	penX, penY := 0.0, 0.0
	for _, run := range shaped.Runs {
		font := run.Font
		if font == "" {
			font = shaped.Font
		}
		runAdvanceX, runAdvanceY := boardTextRunAdvance(run)
		runX, runY := penX, penY
		if run.Direction == textlayout.DirectionRightToLeft {
			runX += runAdvanceX
		}
		for _, glyph := range run.Glyphs {
			metrics, err := glyphMetrics(font, glyph)
			if err != nil {
				return dst, fmt.Errorf("board text label %q glyph %d metrics: %w", labelID, glyph.ID, err)
			}
			if metrics.BitmapWidth < 0 || metrics.BitmapHeight < 0 || (metrics.BitmapWidth == 0) != (metrics.BitmapHeight == 0) {
				return dst, fmt.Errorf("board text label %q glyph %d: invalid bitmap dimensions %dx%d", labelID, glyph.ID, metrics.BitmapWidth, metrics.BitmapHeight)
			}
			if metrics.BitmapWidth > 0 && (!boardTextFinite(metrics.Width) || !boardTextFinite(metrics.Height) || !boardTextFinite(metrics.BearingX) || !boardTextFinite(metrics.BearingY) || metrics.Width <= 0 || metrics.Height <= 0) {
				return dst, fmt.Errorf("board text label %q glyph %d: invalid world-space glyph metrics", labelID, glyph.ID)
			}

			key := textlayout.GlyphKey{Font: font, GlyphID: glyph.ID}
			if metrics.BitmapWidth > 0 {
				rect, exists := atlas.Lookup(key)
				if !exists {
					var packErr error
					rect, packErr = atlas.Pack(key, metrics.BitmapWidth, metrics.BitmapHeight)
					if packErr != nil {
						return dst, fmt.Errorf("board text label %q glyph %d atlas pack: %w", labelID, glyph.ID, packErr)
					}
					*added = append(*added, key)
				} else if rect.Width != metrics.BitmapWidth || rect.Height != metrics.BitmapHeight {
					// Pack supplies the canonical dimension-mismatch error without
					// changing the existing placement.
					if _, packErr := atlas.Pack(key, metrics.BitmapWidth, metrics.BitmapHeight); packErr != nil {
						return dst, fmt.Errorf("board text label %q glyph %d atlas pack: %w", labelID, glyph.ID, packErr)
					}
				}
				// Refresh the lookup after packing so the UVs are always sourced
				// from the atlas's current placement.
				rect, _ = atlas.Lookup(key)
				x, y := runX, runY
				if run.Direction == textlayout.DirectionRightToLeft {
					runX -= glyph.AdvanceX
					x = runX + glyph.KerningX + glyph.OffsetX + metrics.BearingX
				} else if run.Direction == textlayout.DirectionTopToBottom {
					y = runY - glyph.AdvanceY + glyph.KerningY + glyph.OffsetY + metrics.BearingY
					runY -= glyph.AdvanceY + glyph.KerningY
				} else {
					x = runX + glyph.KerningX + glyph.OffsetX + metrics.BearingX
					y = runY + glyph.KerningY + glyph.OffsetY + metrics.BearingY
					runX += glyph.AdvanceX + glyph.KerningX
				}
				quads = append(quads, BoardTextGlyphQuad{
					X: x, Y: y, Width: metrics.Width, Height: metrics.Height,
					U0: rect.U0, V0: rect.V0, U1: rect.U1, V1: rect.V1,
				})
			} else if run.Direction == textlayout.DirectionRightToLeft {
				runX -= glyph.AdvanceX
			} else if run.Direction == textlayout.DirectionTopToBottom {
				runY -= glyph.AdvanceY + glyph.KerningY
			} else {
				runX += glyph.AdvanceX + glyph.KerningX
			}
		}
		penX += runAdvanceX
		if run.Direction == textlayout.DirectionTopToBottom {
			penY -= runAdvanceY
		} else {
			penY += runAdvanceY
		}
	}
	return AppendBoardTextGlyphQuads(dst, labelID, quads), nil
}

func boardTextRunAdvance(run textlayout.ShapedRun) (float64, float64) {
	x, y := run.AdvanceX, run.AdvanceY
	if x == 0 {
		for _, glyph := range run.Glyphs {
			x += glyph.AdvanceX + glyph.KerningX
		}
	}
	if y == 0 {
		for _, glyph := range run.Glyphs {
			y += glyph.AdvanceY + glyph.KerningY
		}
	}
	return x, y
}

func boardTextFinite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func rollbackBoardTextAtlas(atlas *textlayout.GlyphAtlas, added []textlayout.GlyphKey) {
	for i := len(added) - 1; i >= 0; i-- {
		atlas.Evict(added[i])
	}
}

var boardTextStaticMaterial = boardTextMaterial{
	VertexWGSL:    boardTextWGSL,
	FragmentWGSL:  boardTextWGSL,
	ShaderBackend: "selena",
	ShaderLayout:  boardTextShaderLayout,
}

// boardTextWGSL is the Selena-emitted WGSL for the BoardText material: a textured
// quad whose fragment samples the glyph-atlas coverage (alpha) and returns the
// per-label textColor with that coverage as alpha for standard alpha blending.
// Vertex inputs are position (location 0) + uv (location 1); the atlas texture and
// its sampler bind at group(0) binding 1/2, matching the Selena texture layout.
const boardTextWGSL = `struct Uniforms {
  mvp : mat4x4<f32>,
  normalMatrix : mat3x3<f32>,
  textColor : vec3<f32>,
};
@group(0) @binding(0) var<uniform> u : Uniforms;

@group(0) @binding(1) var atlas : texture_2d<f32>;
@group(0) @binding(2) var atlasSampler : sampler;

struct VertexInput {
  @location(0) position : vec3<f32>,
  @location(1) uv : vec2<f32>,
};

struct VertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) vUv : vec2<f32>,
};

@vertex
fn vertexMain(in : VertexInput) -> VertexOutput {
  var out : VertexOutput;
  out.vUv = in.uv;
  out.position = (u.mvp * vec4<f32>(in.position, 1.0));
  return out;
}

@fragment
fn fragmentMain(in : VertexOutput) -> @location(0) vec4<f32> {
  let coverage = textureSample(atlas, atlasSampler, in.vUv).a;
  return vec4<f32>(u.textColor.r, u.textColor.g, u.textColor.b, coverage);
}
`

var boardTextShaderLayout = map[string]any{
	"schemaVersion":   "selena.descriptor.v1",
	"languageVersion": "selena.lang.v1",
	"material":        "BoardText",
	"kind":            "mesh",
	"entryPoints": map[string]any{
		"vertex":   "vertexMain",
		"fragment": "fragmentMain",
	},
	"attributes": []any{
		map[string]any{
			"name":     "position",
			"type":     "vec3",
			"location": float64(0),
		},
		map[string]any{
			"name":     "uv",
			"type":     "vec2",
			"location": float64(1),
		},
	},
	"uniformBlock": map[string]any{
		"size": float64(128),
		"fields": []any{
			map[string]any{
				"name":   "mvp",
				"type":   "mat4",
				"offset": float64(0),
				"size":   float64(64),
			},
			map[string]any{
				"name":   "normalMatrix",
				"type":   "mat3",
				"offset": float64(64),
				"size":   float64(48),
			},
			map[string]any{
				"name":   "textColor",
				"type":   "vec3",
				"offset": float64(112),
				"size":   float64(12),
			},
		},
		"defaults": []any{
			map[string]any{
				"name":   "textColor",
				"type":   "vec3",
				"values": []any{float64(0.902), float64(0.929), float64(0.953)},
			},
		},
	},
	"textures": []any{
		map[string]any{
			"name":      "atlas",
			"dimension": "2d",
			"wgsl": map[string]any{
				"group":          float64(0),
				"textureBinding": float64(1),
				"samplerBinding": float64(2),
			},
			"gl": map[string]any{
				"uniform": "atlas",
				"unit":    float64(0),
			},
			"metal": map[string]any{
				"texture": float64(0),
				"sampler": float64(0),
			},
		},
	},
	"wgsl": map[string]any{
		"group":   float64(0),
		"binding": float64(0),
	},
	"metal": map[string]any{
		"buffer": float64(0),
	},
}
