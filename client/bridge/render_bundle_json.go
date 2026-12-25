package bridge

import (
	"encoding/json"
	"math"
	"strconv"
	"unsafe"

	"m31labs.dev/gosx/client/vm"
	rootengine "m31labs.dev/gosx/engine"
)

// MarshalEngineRenderBundle serializes a render bundle for the page.
//
// The JSON of engine.RenderBundle leaves out every 0. But the page skips an object
// without a first vertex, and moves a camera without a z to 6. So the frame has these
// numbers also when they are 0.
//
// An engine program sends a frame for every picture, and nearly all of it is vertices and
// objects. frameWriter writes those by hand in a quarter to half the time of
// encoding/json. The tests compare the two field by field.
func MarshalEngineRenderBundle(bundle rootengine.RenderBundle) (string, error) {
	w := frameWriter{out: make([]byte, 0, frameJSONSize(&bundle))}
	w.out = append(w.out, '{')
	w.objects("objects", bundle.Objects)
	w.objects("meshObjects", bundle.MeshObjects)
	w.passes(bundle.Passes)
	bundle.Objects, bundle.MeshObjects, bundle.Passes = nil, nil, nil
	for _, field := range vertexFields(&bundle) {
		w.numbers(field.name, *field.values)
		*field.values = nil // bundle is a copy
	}
	if w.err != nil {
		return "", w.err
	}
	rest := frameRest{RenderBundle: bundle, Camera: frameCamera{bundle.Camera, bundle.Camera.Z}}
	for _, s := range bundle.Surfaces {
		rest.Surfaces = append(rest.Surfaces, frameSurface{s, s.MaterialIndex, s.VertexCount, frameBounds(s.Bounds)})
	}
	data, err := json.Marshal(rest)
	if err != nil {
		return "", err
	}
	if len(w.out) > 1 {
		w.out = append(w.out, ',')
	}
	w.out = append(w.out, data[1:]...)
	return unsafe.String(&w.out[0], len(w.out)), nil // nothing writes to out any more
}

type vertexField struct {
	name   string
	values *[]float64
}

func vertexFields(b *rootengine.RenderBundle) [11]vertexField {
	return [...]vertexField{
		{"positions", &b.Positions}, {"colors", &b.Colors},
		{"worldPositions", &b.WorldPositions}, {"worldColors", &b.WorldColors}, {"worldNormals", &b.WorldNormals}, {"worldUVs", &b.WorldUVs}, {"worldTangents", &b.WorldTangents},
		{"worldMeshPositions", &b.WorldMeshPositions}, {"worldMeshNormals", &b.WorldMeshNormals}, {"worldMeshUVs", &b.WorldMeshUVs}, {"worldMeshColors", &b.WorldMeshColors},
	}
}

// frameJSONSize is a guess, so that the text rarely has to move while it grows.
func frameJSONSize(b *rootengine.RenderBundle) int {
	numbers := 0
	for _, field := range vertexFields(b) {
		numbers += len(*field.values)
	}
	for i := range b.Passes {
		p := &b.Passes[i]
		numbers += len(p.Positions) + len(p.Colors) + len(p.Materials) + len(p.Normals) + len(p.UVs) + len(p.Tangents)
	}
	return 4096 + 16*numbers + 400*(len(b.Objects)+len(b.MeshObjects))
}

// frameRest is what encoding/json still writes. A field of the outer struct takes the
// place of the embedded one with the same name.
type frameRest struct {
	rootengine.RenderBundle
	Camera   frameCamera    `json:"camera"`
	Surfaces []frameSurface `json:"surfaces,omitempty"`
}

type frameCamera struct {
	rootengine.RenderCamera
	Z float64 `json:"z"`
}

type frameSurface struct {
	rootengine.RenderSurface
	MaterialIndex int         `json:"materialIndex"`
	VertexCount   int         `json:"vertexCount"`
	Bounds        frameBounds `json:"bounds"`
}

type frameBounds struct {
	MinX float64 `json:"minX"`
	MinY float64 `json:"minY"`
	MinZ float64 `json:"minZ"`
	MaxX float64 `json:"maxX"`
	MaxY float64 `json:"maxY"`
	MaxZ float64 `json:"maxZ"`
}

// frameWriter appends the fields of JSON objects. Except for number and count, its
// methods leave out an empty value, like omitempty.
type frameWriter struct {
	out []byte
	err error
	// known says where out has the text of numbers written lately. Triangles share their
	// corners, so most numbers come several times, and a copy is quicker.
	known [512]struct {
		bits     uint64
		from, to int
	}
}

func (w *frameWriter) name(name string) {
	if last := w.out[len(w.out)-1]; last != '{' {
		w.out = append(w.out, ',')
	}
	w.out = append(w.out, '"')
	w.out = append(w.out, name...)
	w.out = append(w.out, '"', ':')
}

func (w *frameWriter) text(name, value string) {
	if value != "" {
		w.name(name)
		w.out = vm.AppendJSONString(w.out, value)
	}
}

func (w *frameWriter) flag(name string, value bool) {
	if value {
		w.name(name)
		w.out = append(w.out, "true"...)
	}
}

func (w *frameWriter) choice(name string, value *bool) {
	if value != nil {
		w.name(name)
		w.out = strconv.AppendBool(w.out, *value)
	}
}

func (w *frameWriter) count(name string, value int) {
	w.name(name)
	w.out = strconv.AppendInt(w.out, int64(value), 10)
}

func (w *frameWriter) number(name string, value float64) {
	w.name(name)
	w.float(value)
}

func (w *frameWriter) numberIfSet(name string, value float64) {
	if value != 0 {
		w.number(name, value)
	}
}

func (w *frameWriter) float(value float64) {
	if -1e15 < value && value < 1e15 {
		if whole := int64(value); float64(whole) == value && (whole != 0 || !math.Signbit(value)) {
			w.out = strconv.AppendInt(w.out, whole, 10)
			return
		}
	}
	bits := math.Float64bits(value)
	known := &w.known[bits*0x9e3779b97f4a7c15>>55]
	if known.bits == bits && known.to > 0 {
		w.out = append(w.out, w.out[known.from:known.to]...)
		return
	}
	from := len(w.out)
	out, err := vm.AppendJSONFloat(w.out, value)
	if err != nil {
		w.err = err
		return
	}
	w.out = out
	known.bits, known.from, known.to = bits, from, len(out)
}

func (w *frameWriter) numbers(name string, values []float64) {
	if len(values) == 0 {
		return
	}
	w.name(name)
	w.out = append(w.out, '[')
	for i, value := range values {
		if i > 0 {
			w.out = append(w.out, ',')
		}
		w.float(value)
	}
	w.out = append(w.out, ']')
}

func (w *frameWriter) objects(name string, objects []rootengine.RenderObject) {
	if len(objects) == 0 {
		return
	}
	w.name(name)
	w.out = append(w.out, '[')
	for i := range objects {
		o := &objects[i]
		if i > 0 {
			w.out = append(w.out, ',')
		}
		w.out = append(w.out, '{')
		w.text("id", o.ID)
		w.text("kind", o.Kind)
		w.choice("pickable", o.Pickable)
		w.flag("castShadow", o.CastShadow)
		w.flag("staticShadow", o.StaticShadow)
		w.flag("receiveShadow", o.ReceiveShadow)
		w.choice("depthWrite", o.DepthWrite)
		w.count("materialIndex", o.MaterialIndex)
		w.text("renderPass", o.RenderPass)
		w.count("vertexOffset", o.VertexOffset)
		w.count("vertexCount", o.VertexCount)
		w.flag("static", o.Static)
		w.name("bounds")
		w.out = append(w.out, '{')
		w.number("minX", o.Bounds.MinX)
		w.number("minY", o.Bounds.MinY)
		w.number("minZ", o.Bounds.MinZ)
		w.number("maxX", o.Bounds.MaxX)
		w.number("maxY", o.Bounds.MaxY)
		w.number("maxZ", o.Bounds.MaxZ)
		w.out = append(w.out, '}')
		w.numberIfSet("depthNear", o.DepthNear)
		w.numberIfSet("depthFar", o.DepthFar)
		w.numberIfSet("depthCenter", o.DepthCenter)
		w.flag("viewCulled", o.ViewCulled)
		w.numberIfSet("lineWidth", o.LineWidth)
		w.flag("lineDash", o.LineDash)
		w.numberIfSet("dashSize", o.DashSize)
		w.numberIfSet("gapSize", o.GapSize)
		w.out = append(w.out, '}')
	}
	w.out = append(w.out, ']')
}

func (w *frameWriter) passes(passes []rootengine.RenderPassBundle) {
	if len(passes) == 0 {
		return
	}
	w.name("passes")
	w.out = append(w.out, '[')
	for i := range passes {
		p := &passes[i]
		if i > 0 {
			w.out = append(w.out, ',')
		}
		w.out = append(w.out, '{')
		w.text("name", p.Name)
		w.text("blend", p.Blend)
		w.text("depth", p.Depth)
		w.flag("static", p.Static)
		w.text("cacheKey", p.CacheKey)
		w.numbers("positions", p.Positions)
		w.numbers("colors", p.Colors)
		w.numbers("materials", p.Materials)
		if p.VertexCount != 0 {
			w.count("vertexCount", p.VertexCount)
		}
		w.numbers("normals", p.Normals)
		w.numbers("uvs", p.UVs)
		w.numbers("tangents", p.Tangents)
		w.out = append(w.out, '}')
	}
	w.out = append(w.out, ']')
}
