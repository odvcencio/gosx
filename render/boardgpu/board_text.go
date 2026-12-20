package boardgpu

import _ "embed"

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
