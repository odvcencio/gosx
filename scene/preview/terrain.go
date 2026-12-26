package preview

import (
	"encoding/base64"
	"errors"
	"os"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// renderTerrain lowers the ground. A ground whose heights cannot be read is reported and
// left out.
func renderTerrain(t *scene.TerrainIR, files *textureResolver) (*engine.RenderTerrain, []engine.RenderDiagnostic) {
	if t == nil {
		return nil, nil
	}
	if len(t.Tiles) > 0 {
		return nil, []engine.RenderDiagnostic{{Severity: "warning", Code: "scene.preview.terrain_tiles_unsupported", Backend: "headless", Target: t.ID,
			Message: "the native renderer draws a terrain with one Heightmap and not yet one with Tiles, so this terrain is not drawn"}}
	}
	heights, err := terrainHeights(t, files)
	if err != nil {
		return nil, []engine.RenderDiagnostic{{Severity: "error", Code: "scene.preview.terrain_unreadable", Backend: "headless", Target: t.ID,
			Message: "the heights of the terrain could not be read, so it is not drawn: " + err.Error()}}
	}
	out := &engine.RenderTerrain{Columns: t.Columns, Rows: t.Rows, Heights: heights, MinX: t.MinX, MinZ: t.MinZ, BaseY: t.BaseY,
		SizeX: t.SizeX, SizeZ: t.SizeZ, HeightScale: t.HeightScale, Levels: t.Levels, Spacing: t.Spacing, LODErrors: t.LODErrors,
		PixelError: t.PixelError, TriplanarSlope: t.TriplanarSlope, CastShadow: t.CastShadow, ReceiveShadow: t.ReceiveShadow}
	for _, layer := range t.Layers {
		drawn := engine.RenderTerrainLayer(layer)
		drawn.Albedo, drawn.Normal = files.resolve(layer.Albedo), files.resolve(layer.Normal)
		out.Layers = append(out.Layers, drawn)
	}
	var notes []engine.RenderDiagnostic
	if s := t.Splat; s != nil {
		if data, err := base64.StdEncoding.DecodeString(s.Data); err == nil && s.Columns > 0 && s.Rows > 0 && len(data) == 4*s.Columns*s.Rows {
			out.Splat = &engine.RenderTerrainSplat{Columns: s.Columns, Rows: s.Rows, Data: data}
		} else {
			notes = append(notes, engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.terrain_splat_invalid", Backend: "headless", Target: t.ID,
				Message: "the splat map of the terrain does not hold four bytes for each of its texels, so the layers show without it"})
		}
	}
	return out, notes
}

func terrainHeights(t *scene.TerrainIR, files *textureResolver) ([]byte, error) {
	if t.Heights != "" || t.Src == "" {
		return base64.StdEncoding.DecodeString(t.Heights)
	}
	if strings.HasPrefix(strings.ToLower(t.Src), "data:") {
		head, data, _ := strings.Cut(t.Src, ",")
		if !strings.HasSuffix(strings.ToLower(head), ";base64") {
			return nil, errors.New("the data URL is not base64")
		}
		return base64.StdEncoding.DecodeString(data)
	}
	name, err := files.file(t.Src)
	if err != nil {
		return nil, err
	}
	return os.ReadFile(name)
}

// withOwnHeights returns the records of props. A page loads the heights of a terrain with
// a Src from there, but the props hold them already.
func withOwnHeights(props scene.Props) scene.SceneIR {
	ir := props.SceneIR()
	if t := props.Environment.Terrain; t != nil && t.Src != "" && ir.Environment.Terrain != nil {
		inline := *t
		inline.Src = ""
		ir.Environment.Terrain = inline.SceneIR()
	}
	return ir
}
