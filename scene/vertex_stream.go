package scene

import (
	"encoding/json"
	"math"
)

// vertexStream is one vertex attribute stream (positions, normals, UVs or
// tangents) as it goes on the wire. The browser uploads every stream as a
// Float32Array, so the stream is written at float32 precision: each value as
// the shortest decimal that reads back to the same float32, which is what
// encoding/json writes for a float32. Writing the float64 digits doubled the
// size of a scene's page and none of them reached the GPU.
//
// A value outside float32's range is written at float64 precision rather than
// as an infinity, and NaN or an infinity fails to encode as it always has.
type vertexStream []float64

func narrowVertexStream(s []float64) any {
	if len(s) == 0 {
		return nil
	}
	narrow := make([]float32, len(s))
	for i, v := range s {
		f := float32(v)
		if math.IsInf(float64(f), 0) && !math.IsInf(v, 0) {
			return []float64(s)
		}
		narrow[i] = f
	}
	return narrow
}

func (s vertexStream) MarshalJSON() ([]byte, error) {
	if len(s) == 0 {
		return json.Marshal([]float64(s))
	}
	return json.Marshal(narrowVertexStream(s))
}

// MarshalJSON narrows only the encoded streams. Converting directly avoids
// encoding and validating each stream twice; the public slices keep their
// []float64 types for Go callers, including those using reflection.
func (v MeshVertices) MarshalJSON() ([]byte, error) {
	type fields MeshVertices
	return json.Marshal(struct {
		Positions any `json:"positions,omitempty"`
		Normals   any `json:"normals,omitempty"`
		UVs       any `json:"uvs,omitempty"`
		Tangents  any `json:"tangents,omitempty"`
		*fields
	}{narrowVertexStream(v.Positions), narrowVertexStream(v.Normals), narrowVertexStream(v.UVs), narrowVertexStream(v.Tangents), (*fields)(&v)})
}
