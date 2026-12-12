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

func (s vertexStream) MarshalJSON() ([]byte, error) {
	if s == nil {
		return []byte("null"), nil
	}
	narrow := make([]float32, len(s))
	for i, v := range s {
		f := float32(v)
		if math.IsInf(float64(f), 0) && !math.IsInf(v, 0) {
			return json.Marshal([]float64(s))
		}
		narrow[i] = f
	}
	return json.Marshal(narrow)
}

// MarshalJSON narrows only the encoded streams. The public slices keep
// their []float64 types for Go callers, including those using reflection.
func (v MeshVertices) MarshalJSON() ([]byte, error) {
	type fields MeshVertices
	return json.Marshal(struct {
		Positions vertexStream `json:"positions,omitempty"`
		Normals   vertexStream `json:"normals,omitempty"`
		UVs       vertexStream `json:"uvs,omitempty"`
		Tangents  vertexStream `json:"tangents,omitempty"`
		*fields
	}{v.Positions, v.Normals, v.UVs, v.Tangents, (*fields)(&v)})
}
