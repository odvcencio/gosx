package bridge

import (
	"encoding/json"

	rootengine "m31labs.dev/gosx/engine"
)

// MarshalEngineRenderBundle serializes a render bundle for the page.
//
// The JSON of engine.RenderBundle leaves out every 0. But the page skips an object
// without a first vertex, and moves a camera without a z to 6. So the frame types below
// write these fields also when they are 0.
func MarshalEngineRenderBundle(bundle rootengine.RenderBundle) (string, error) {
	frame := frameBundle{
		RenderBundle: bundle,
		Camera:       frameCamera{bundle.Camera, bundle.Camera.Z},
		Objects:      frameObjects(bundle.Objects),
		MeshObjects:  frameObjects(bundle.MeshObjects),
	}
	for _, s := range bundle.Surfaces {
		frame.Surfaces = append(frame.Surfaces, frameSurface{s, s.MaterialIndex, s.VertexCount, frameBounds(s.Bounds)})
	}
	data, err := json.Marshal(frame)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// A field of the outer struct takes the place of the embedded one with the same name.
type frameBundle struct {
	rootengine.RenderBundle
	Camera      frameCamera    `json:"camera"`
	Objects     []frameObject  `json:"objects,omitempty"`
	MeshObjects []frameObject  `json:"meshObjects,omitempty"`
	Surfaces    []frameSurface `json:"surfaces,omitempty"`
}

type frameCamera struct {
	rootengine.RenderCamera
	Z float64 `json:"z"`
}

type frameObject struct {
	rootengine.RenderObject
	MaterialIndex int         `json:"materialIndex"`
	VertexOffset  int         `json:"vertexOffset"`
	VertexCount   int         `json:"vertexCount"`
	Bounds        frameBounds `json:"bounds"`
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

func frameObjects(objects []rootengine.RenderObject) []frameObject {
	out := make([]frameObject, len(objects))
	for i, o := range objects {
		out[i] = frameObject{o, o.MaterialIndex, o.VertexOffset, o.VertexCount, frameBounds(o.Bounds)}
	}
	return out
}
