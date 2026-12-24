package preview

import (
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/geom"
)

// selectedGlow is what a selected mesh without an outline adds to its Emissive.
const selectedGlow = 0.08

// selectionOutline returns the stroke on the edges of a selected mesh that sets
// OutlineColor or OutlineWidth. ok is false for any other.
func selectionOutline(object *scene.ObjectIR) (style lineStyle, ok bool) {
	color := strings.TrimSpace(object.OutlineColor)
	if !object.Selected || color == "" && object.OutlineWidth <= 0 {
		return style, false
	}
	if color == "" {
		color = "#facc15"
	}
	r, g, b, a := parseColor(color)
	style.color, style.width = &[4]float64{r, g, b, a}, 3
	if object.OutlineWidth > 0 {
		style.width = math.Max(2, object.OutlineWidth)
	}
	return style, true
}

// appendOutline draws every edge of every triangle, as the browser runtime does. A
// see-through mesh keeps an outline of full strength, so the stroke has a material
// of its own.
func appendOutline(frame *engine.RenderBundle, indexes map[string]int, object *scene.ObjectIR, vertices *engine.RenderMeshVertices, style lineStyle, material engine.RenderMaterial) {
	if vertices == nil {
		mesh := geom.Build(shapeOf(object), geom.AttrNormals)
		if mesh == nil {
			return // meshDiagnostic reports the kind.
		}
		vertices = &engine.RenderMeshVertices{Positions: mesh.Positions, Normals: mesh.Normals}
		for _, index := range mesh.Indices {
			vertices.Indices = append(vertices.Indices, uint32(index))
		}
	}
	opacity := style.color[3]
	// The stroke draws after the mesh, in the same pass.
	blend := material.BlendMode
	if blend == "" && material.Opacity < 1 {
		blend = "alpha"
	}
	stroke := newMaterial(engine.RenderMaterial{BlendMode: blend, RenderPass: material.RenderPass}, &opacity, nil, scene.AlphaCutoff{})
	style.color = &[4]float64{style.color[0], style.color[1], style.color[2], 1}
	appendPath(frame, object.ID, object.Kind, uniqueEdges(vertexWire(vertices)), objectMatrix(*object), stroke.Color, ensureMaterial(frame, indexes, stroke), style)
}
