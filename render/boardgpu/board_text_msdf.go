package boardgpu

import (
	_ "embed"
	"m31labs.dev/gosx/scene"
)

// BoardTextMSDFSelenaSource is the opt-in MSDF glyph material. It is separate
// from BoardTextSelenaSource so existing coverage-atlas rendering remains
// byte-for-byte unchanged.
//
//go:embed board_text_msdf.sel
var BoardTextMSDFSelenaSource string

// BoardTextMSDFMaterial contains the Selena-generated WGSL and binding layout
// for clients that explicitly choose distance-field text rendering.
type BoardTextMSDFMaterial struct {
	VertexWGSL    string
	FragmentWGSL  string
	ShaderBackend string
	ShaderLayout  map[string]any
}

// CompileBoardTextMSDF compiles the opt-in material from its embedded Selena
// source. The ordinary BoardText material and its pinned static WGSL are not
// affected.
func CompileBoardTextMSDF() (BoardTextMSDFMaterial, error) {
	compiled, _, err := scene.CompileSelenaMaterial([]byte(BoardTextMSDFSelenaSource), scene.SelenaMaterialOptions{Material: "BoardTextMSDF"})
	if err != nil {
		return BoardTextMSDFMaterial{}, err
	}
	return BoardTextMSDFMaterial{VertexWGSL: compiled.VertexWGSL, FragmentWGSL: compiled.FragmentWGSL, ShaderBackend: "selena", ShaderLayout: compiled.ShaderLayout}, nil
}
