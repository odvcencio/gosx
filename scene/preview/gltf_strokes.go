package preview

import (
	"encoding/json"
	"fmt"
	"iter"
	"slices"
	"strconv"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/scene"
)

// pointSizeNames lists the attributes that may hold the size of a point.
var pointSizeNames = []string{"_POINT_SIZE", "_POINTSIZE", "_SIZE", "POINT_SIZE", "POINTSIZE", "SIZE", "PSIZE"}

// The keys that the extras of a node, mesh or primitive may set on its lines and
// on its points. The look of lines comes from their material alone.
var (
	lineExtras  = []string{"x", "y", "z", "rotationX", "rotationY", "rotationZ", "spinX", "spinY", "spinZ"}
	pointExtras = append([]string{"color", "style", "size", "opacity", "blendMode", "depthWrite", "attenuation", "minPixelSize", "maxPixelSize"}, lineExtras...)
)

// channel is the middle of the name of a part.
func (p *gltfPart) channel() string {
	switch {
	case p.cloud != nil:
		return "-points-"
	case p.lines != nil:
		return "-lines-"
	}
	return "-prim-"
}

// offset is how far the extras of a file move its points or lines.
func (p *gltfPart) offset() (out [3]float64) {
	switch {
	case p.cloud != nil:
		return [3]float64{p.cloud.X, p.cloud.Y, p.cloud.Z}
	case p.lines != nil:
		return [3]float64{p.lines.X, p.lines.Y, p.lines.Z}
	}
	return out
}

// corners returns the vertices of a part, or the points of a cloud or of lines.
func (p *gltfPart) corners() iter.Seq[[3]float64] {
	return func(yield func([3]float64) bool) {
		if p.lines != nil {
			for _, v := range p.lines.Points {
				if !yield([3]float64{v.X, v.Y, v.Z}) {
					return
				}
			}
			return
		}
		positions := []float64(nil)
		if p.cloud != nil {
			positions = p.cloud.Positions
		} else {
			positions = p.vertices.Positions
		}
		for i := 0; i+2 < len(positions); i += 3 {
			if !yield([3]float64(positions[i:])) {
				return
			}
		}
	}
}

// strokes reads a primitive of points (mode 0), lines (1), a line loop (2) or a
// line strip (3).
func (r *gltfReader) strokes(nodeIndex, meshIndex, position, mode int, primitive gltfedit.Primitive) (part gltfPart, ok bool, err error) {
	positions, err := r.stream(position, 3)
	if err != nil {
		return part, false, err
	}
	count := len(positions) / 3
	order := make([]uint32, count)
	for i := range order {
		order[i] = uint32(i)
	}
	if primitive.Indices != nil {
		if order, err = r.doc.ReadIndices(*primitive.Indices); err != nil {
			return part, false, err
		}
		for _, i := range order {
			if int64(i) >= int64(count) {
				return part, false, fmt.Errorf("%w: index %d is past the last vertex", gltfedit.ErrFormat, i)
			}
		}
	}
	// The browser refuses a file with such a count.
	if len(order) == 0 || mode == 1 && len(order)%2 != 0 || mode > 1 && len(order) < 2 {
		return part, false, fmt.Errorf("%w: %d corners do not fit primitive mode %d", gltfedit.ErrFormat, len(order), mode)
	}
	part.material, _ = r.material(primitive.Material)
	extras := mergedExtras(r.doc.Nodes[nodeIndex].Extras, r.doc.Meshes[meshIndex].Extras, primitive.Extras)
	if mode != 0 {
		part.lines = &scene.ObjectIR{Points: make([]scene.Vector3, count), LineSegments: lineSegments(mode, order)}
		extras.set(part.lines, lineExtras)
		for i := range part.lines.Points {
			part.lines.Points[i] = scene.Vec3(positions[i*3], positions[i*3+1], positions[i*3+2])
		}
		return part, true, nil
	}
	material := &part.material
	depthWrite := material.BlendMode != "alpha"
	cloud := &scene.PointsIR{Count: len(order), Positions: gather(positions, order, 3), Color: material.Color, Size: 1,
		Opacity: *material.Opacity, BlendMode: material.BlendMode, DepthWrite: &depthWrite}
	if cloud.Colors, err = r.pointColors(primitive, order, count); err != nil {
		return part, false, err
	}
	if cloud.Sizes, err = r.pointSizes(primitive, order, count); err != nil {
		return part, false, err
	}
	extras.set(cloud, pointExtras)
	part.cloud = cloud
	return part, true, nil
}

// lineSegments pairs the corners of lines, a loop or a strip.
func lineSegments(mode int, order []uint32) [][2]int {
	step, segments := 1, make([][2]int, 0, len(order))
	if mode == 1 {
		step = 2
	}
	for i := 0; i+1 < len(order); i += step {
		segments = append(segments, [2]int{int(order[i]), int(order[i+1])})
	}
	if mode == 2 && len(order) > 2 {
		segments = append(segments, [2]int{int(order[len(order)-1]), int(order[0])})
	}
	return segments
}

func gather(values []float64, order []uint32, width int) []float64 {
	out := make([]float64, 0, len(order)*width)
	for _, i := range order {
		out = append(out, values[int(i)*width:(int(i)+1)*width]...)
	}
	return out
}

func (r *gltfReader) pointColors(primitive gltfedit.Primitive, order []uint32, count int) ([]string, error) {
	accessor, ok := primitive.Attributes["COLOR_0"]
	if !ok {
		return nil, nil
	}
	values, width, err := r.doc.ReadAccessor(accessor)
	if err != nil {
		return nil, err
	}
	if width != 3 && width != 4 || len(values) != count*width {
		return nil, fmt.Errorf("%w: COLOR_0 does not hold one color per point", gltfedit.ErrFormat)
	}
	out := make([]string, len(order))
	for i, vertex := range order {
		color := [4]int{255, 255, 255, 255}
		for c, value := range values[int(vertex)*width : (int(vertex)+1)*width] {
			color[c] = unitByte(value)
		}
		out[i] = fmt.Sprintf("#%02x%02x%02x%02x", color[0], color[1], color[2], color[3])
	}
	return out, nil
}

// pointSizes reads one size per point. pointSizeScale in the extras returns sizes
// that the file packs into whole numbers to their unit.
func (r *gltfReader) pointSizes(primitive gltfedit.Primitive, order []uint32, count int) ([]float64, error) {
	for _, name := range pointSizeNames {
		accessor, ok := primitive.Attributes[name]
		if !ok {
			continue
		}
		values, width, err := r.doc.ReadAccessor(accessor)
		if err != nil {
			return nil, err
		}
		if len(values) != count*width {
			return nil, fmt.Errorf("%w: %s does not hold one size per point", gltfedit.ErrFormat, name)
		}
		var packed struct {
			Scale float64 `json:"pointSizeScale"`
		}
		mergedExtras(primitive.Extras).set(&packed, []string{"pointSizeScale"})
		if packed.Scale <= 0 {
			packed.Scale = 1
		}
		out := make([]float64, len(order))
		for i, vertex := range order {
			if size := values[int(vertex)*width]; size > 0 { // NaN counts as zero.
				out[i] = float64(size * packed.Scale)
			}
		}
		return out, nil
	}
	return nil, nil
}

// gltfExtras holds the extras that a file sets for the scene.
type gltfExtras map[string]json.RawMessage

// mergedExtras joins extras objects. A later one wins, and inside one the groups
// "gosx" and "scene3d" win over the keys beside them.
func mergedExtras(sources ...json.RawMessage) gltfExtras {
	out := gltfExtras{}
	for _, source := range sources {
		var top gltfExtras
		if json.Unmarshal(source, &top) != nil {
			continue
		}
		for _, group := range []json.RawMessage{source, top["gosx"], top["scene3d"], top["scene3D"]} {
			var keys gltfExtras
			if json.Unmarshal(group, &keys) == nil {
				//gosx:allow map-range each key sets its own entry
				for key, value := range keys {
					out[key] = value
				}
			}
		}
	}
	return out
}

// set writes the listed keys into the fields of target with that JSON name. A value
// of another type changes nothing.
func (e gltfExtras) set(target any, keys []string) {
	for _, key := range keys {
		if value, ok := e[key]; ok {
			_ = json.Unmarshal([]byte(`{"`+key+`":`+string(value)+`}`), target)
		}
	}
}

// appendStrokes adds the points or lines of a file. As in the browser, the node
// moves the points themselves, and the model is their parent. The material of a
// model changes its lines, and not its points.
func appendStrokes(ir *scene.SceneIR, template scene.ObjectIR, prefix string, placement []float64, part gltfPart) {
	for m := 0; m+15 < len(part.matrices); m += 16 {
		id := prefix + "/" + part.name
		if part.instanced {
			id += "-inst-" + strconv.Itoa(m/16)
		}
		var positions []float64
		for local := range part.corners() {
			p := transformPoint(part.matrices[m:m+16], local)
			positions = append(positions, p[:]...)
		}
		if part.lines != nil {
			object := template
			object.ID, object.Kind, object.ParentMatrix = id, "lines", placement
			for i := 0; i < len(positions); i += 3 {
				object.Points = append(object.Points, scene.Vec3(positions[i], positions[i+1], positions[i+2]))
			}
			lines := *part.lines
			lines.Points = nil
			fillUnset(&object, &lines)
			fillUnset(&object, fileMaterial(&template, part.material))
			ir.Objects = append(ir.Objects, object)
			continue
		}
		cloud := *part.cloud
		cloud.ID, cloud.ParentNode, cloud.ParentMatrix, cloud.Positions = id, template.ParentNode, placement, positions
		ir.Points = append(ir.Points, cloud)
	}
}

// appendBatchStrokes adds the points and lines of a file once per instance, and
// takes them out of the parts of asset. What is left has triangles.
func appendBatchStrokes(ir *scene.SceneIR, batch *scene.InstancedGLBMeshIR, pose int, instances []scene.MeshInstanceIR, asset *gltfAsset) {
	template := scene.ObjectIR{}
	fillUnset(&template, batch)
	asset.parts = slices.DeleteFunc(asset.parts, func(part gltfPart) bool {
		if part.vertices != nil {
			return false
		}
		for i := range instances {
			appendStrokes(ir, template, posePrefix(batch, pose)+"/"+strconv.Itoa(i), instancePlacement(&instances[i]), part)
		}
		return true
	})
}
