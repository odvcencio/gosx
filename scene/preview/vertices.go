package preview

import (
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// modelColors names the attribute that carries the vertex colors of a model from
// its reader to meshVertices. The space keeps it apart from every authored name.
const modelColors = "model colors"

// meshVertices lowers inline mesh data, or returns nil for data that the browser
// runtime rejects too. The result shares its slices with v.
func meshVertices(v *scene.MeshVertices) *engine.RenderMeshVertices {
	if v == nil {
		return nil
	}
	count := len(v.Positions) / 3
	if v.Count > 0 { // JSON may leave the count out
		count = min(count, v.Count)
	}
	out := &engine.RenderMeshVertices{Positions: v.Positions[:count*3], Indices: v.Indices}
	if !out.Valid() {
		return nil
	}
	if len(v.Normals) >= count*3 {
		out.Normals = v.Normals[:count*3]
	}
	if len(v.UVs) >= count*2 {
		out.UVs = v.UVs[:count*2]
	}
	if colors := v.Attributes[modelColors].Data; len(colors) >= count*4 {
		out.Colors = colors[:count*4]
	}
	return out
}

// objectVertices is meshVertices for a single object. The browser runtime lights
// a vertex of an object without normals as if it faced up. It gives instances
// without normals flat shading, as the renderer does.
func objectVertices(v *scene.MeshVertices) *engine.RenderMeshVertices {
	out := meshVertices(v)
	if out != nil && out.Normals == nil {
		out.Normals = make([]float64, len(out.Positions))
		for i := 1; i < len(out.Normals); i += 3 {
			out.Normals[i] = 1
		}
	}
	return out
}

// meshDiagnostic reports a mesh that has neither usable vertices nor a shape.
func meshDiagnostic(vertices *engine.RenderMeshVertices, kind, id, verticesURL string) (engine.RenderDiagnostic, bool) {
	if vertices != nil {
		return engine.RenderDiagnostic{}, false
	}
	if verticesURL != "" && !CanRasterizeKind(kind) {
		return unsupported("geometry", id, "native preview does not load the vertices of this mesh from "+verticesURL+", so it draws no pixels"), true
	}
	return geometryDiagnostic(kind, id)
}
