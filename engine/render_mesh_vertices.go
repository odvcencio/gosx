package engine

import "math"

// RenderMeshVertices holds the triangles of a RenderInstancedMesh that has no
// built-in shape. Without Indices, every three vertices form a triangle.
//
// Treat a value as immutable once a bundle carries it. To change the geometry,
// publish a new value: renderers compare the pointer before they look at the
// data.
type RenderMeshVertices struct {
	// Positions holds x, y and z per vertex.
	Positions []float64 `json:"positions"`
	// Normals holds x, y and z per vertex. Without them the mesh has flat shading.
	Normals []float64 `json:"normals,omitempty"`
	// UVs holds u and v per vertex.
	UVs []float64 `json:"uvs,omitempty"`
	// Colors holds linear red, green, blue and opacity per vertex. They multiply
	// the color and the opacity of the material. Colors that do not cover every
	// vertex count as missing.
	Colors []float64 `json:"colors,omitempty"`
	// Indices lists three vertices per triangle. The joint data of a skinned
	// mesh counts drawn vertices, so a skinned mesh leaves Indices empty.
	Indices []uint32 `json:"indices,omitempty"`
}

// Valid reports whether the data makes at least one whole triangle, with finite
// positions and every index in range. A renderer draws nothing for other data.
func (v *RenderMeshVertices) Valid() bool {
	count := len(v.Positions) / 3
	if count < 3 || len(v.Indices)%3 != 0 {
		return false
	}
	for _, p := range v.Positions {
		if math.IsNaN(p) || math.Abs(p) > math.MaxFloat32 {
			return false
		}
	}
	for _, index := range v.Indices {
		if uint64(index) >= uint64(count) {
			return false
		}
	}
	return true
}
