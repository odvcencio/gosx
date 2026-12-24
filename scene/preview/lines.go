package preview

import (
	"math"
	"strconv"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/geom"
)

// lineStyle is what LinesGeometry and the line materials say about a stroke.
type lineStyle struct {
	width, dash, gap float64
	dashed           bool
	// color replaces the lit color of the material.
	color *[4]float64
}

// linePath is a set of segments in the space of its object, with a normal at
// each end.
type linePath struct{ segments, normals []geom.Segment }

// appendPath adds segments to the world line stream. Lines hold a finished color
// per vertex, lit as in the browser runtime.
func appendPath(frame *engine.RenderBundle, id, kind string, path linePath, matrix []float64, color string, materialIndex int, style lineStyle) {
	material := frame.Materials[materialIndex]
	material.Color = color
	first := len(frame.WorldPositions) / 3
	for i, segment := range path.segments {
		for end, local := range segment {
			world := transformVec(matrix, local, 1)
			var shade [4]float64
			if style.color != nil {
				shade = *style.color
			} else {
				shade = wireColor(material, frame.Lights, frame.Environment, world, normalMatrixApply(matrix, path.normals[i][end]))
			}
			frame.WorldPositions = append(frame.WorldPositions, world[:]...)
			frame.WorldColors = append(frame.WorldColors, shade[:]...)
		}
	}
	frame.WorldVertexCount = len(frame.WorldPositions) / 3
	frame.Objects = append(frame.Objects, engine.RenderObject{
		ID: id, Kind: kind, MaterialIndex: materialIndex, VertexOffset: first, VertexCount: len(path.segments) * 2,
		LineWidth: style.width, LineDash: style.dashed, DashSize: style.dash, GapSize: style.gap,
	})
}

// lineMaterial drops the names of the line materials, which say nothing that the
// stroke of a line does not.
func lineMaterial(material engine.RenderMaterial) engine.RenderMaterial {
	switch strings.ToLower(strings.TrimSpace(material.Kind)) {
	case "line-basic", "line-dashed":
		material.Kind = ""
	}
	return material
}

func isLines(kind string) bool { return strings.EqualFold(strings.TrimSpace(kind), "lines") }

// linesPath reads LinesGeometry by the rules of sceneLineSegments in the browser
// runtime: pairs that name no point are left out, and points without a usable
// pair join in order. The size is what the normals are measured against; a zero
// means the extent of the points.
func linesPath(points []scene.Vector3, pairs [][2]int, size [3]float64) linePath {
	var out linePath
	if len(points) == 0 {
		return out
	}
	at := make([][3]float64, len(points))
	low, high := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}, [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for i, p := range points {
		at[i] = [3]float64{p.X, p.Y, p.Z}
		for axis, v := range at[i] {
			low[axis], high[axis] = min(low[axis], v), max(high[axis], v)
		}
	}
	var half [3]float64
	for axis := range half {
		if half[axis] = size[axis] / 2; size[axis] == 0 {
			half[axis] = max(0.0001, high[axis]-low[axis]) / 2
		}
	}
	add := func(from, to int) {
		out.segments = append(out.segments, geom.Segment{at[from], at[to]})
		out.normals = append(out.normals, geom.Segment{boxNormal(half, at[from]), boxNormal(half, at[to])})
	}
	for _, pair := range pairs {
		if from, to := pair[0], pair[1]; from != to && min(from, to) >= 0 && max(from, to) < len(points) {
			add(from, to)
		}
	}
	if len(out.segments) == 0 {
		for i := 1; i < len(points); i++ {
			add(i-1, i)
		}
	}
	return out
}

// uniqueEdges leaves one of the two copies of an edge that two triangles share.
func uniqueEdges(path linePath) linePath {
	var out linePath
	seen := map[geom.Segment]bool{}
	for i, s := range path.segments {
		if seen[s] || seen[geom.Segment{s[1], s[0]}] {
			continue
		}
		seen[s] = true
		out.segments, out.normals = append(out.segments, s), append(out.normals, path.normals[i])
	}
	return out
}

// noLines reports a line record that has nothing to draw.
func noLines(path linePath, id string) []engine.RenderDiagnostic {
	if len(path.segments) > 0 {
		return nil
	}
	return []engine.RenderDiagnostic{unsupported("geometry", id, "this line list has fewer than two points, so it draws nothing")}
}

// appendInstancedLines draws the instances of a line or wireframe batch. The
// browser runtime has no instanced draw for them either: every instance joins
// the world lines.
func appendInstancedLines(frame *engine.RenderBundle, mesh scene.InstancedMeshIR, vertices *engine.RenderMeshVertices, transforms []float64, count, materialIndex int) {
	var path linePath
	switch {
	case isLines(mesh.Kind):
		// A batch does not measure its points; its sides default to 1.2.
		path = linesPath(mesh.Points, mesh.LineSegments, [3]float64{orDefault(mesh.Width, 1.2), orDefault(mesh.Height, 1.2), orDefault(mesh.Depth, 1.2)})
		frame.Diagnostics = append(frame.Diagnostics, noLines(path, mesh.ID)...)
	case vertices != nil:
		path = uniqueEdges(vertexWire(vertices))
	default:
		path = shapeWire(geom.Params{
			Kind: mesh.Kind, Size: mesh.Size, Width: mesh.Width, Height: mesh.Height, Depth: mesh.Depth,
			Radius: mesh.Radius, RadiusTop: mesh.RadiusTop, RadiusBottom: mesh.RadiusBottom, Tube: mesh.Tube,
			Segments: mesh.Segments, RadialSegments: mesh.RadialSegments, TubularSegments: mesh.TubularSegments,
		})
	}
	style := lineStyle{width: mesh.LineWidth, dash: mesh.DashSize, gap: mesh.GapSize, dashed: boolValue(mesh.LineDash)}
	for i := range count {
		color := frame.Materials[materialIndex].Color
		if i < len(mesh.Colors) && mesh.Colors[i] != "" {
			color = mesh.Colors[i]
		}
		appendPath(frame, mesh.ID+":"+strconv.Itoa(i), "lines", path, transforms[i*16:i*16+16], color, materialIndex, style)
	}
}

func orDefault(value, unset float64) float64 {
	if value == 0 {
		return unset
	}
	return value
}
