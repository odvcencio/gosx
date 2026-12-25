package meshlet

import (
	"fmt"
	"math"
	"slices"
)

// Join makes one mesh of several, such as the parts of a model that have a
// material each. Where two of them meet, BuildDAG then keeps them together at
// every level of detail. Meshes that lack an attribute which another one has get
// smooth normals, texture coordinates of zero, and tangents of zero, which the
// renderer takes for none.
func Join(meshes ...Mesh) (Mesh, error) {
	var out Mesh
	textured, tangents := false, false
	for i, m := range meshes {
		if err := checkMesh(m); err != nil {
			return Mesh{}, fmt.Errorf("mesh %d: %w", i, err)
		}
		if uint64(out.VertexCount())+uint64(m.VertexCount()) > math.MaxUint32 {
			return Mesh{}, fmt.Errorf("meshlet: the meshes have too many vertices for one")
		}
		n := m.VertexCount()
		textured = textured || n > 0 && len(m.UVs) >= n*2
		tangents = tangents || n > 0 && len(m.Tangents) >= n*4
		first := uint32(out.VertexCount())
		out.Positions = append(out.Positions, m.Positions...)
		out.Normals = append(out.Normals, m.normals()...)
		out.UVs = appendVectors(out.UVs, m.UVs, n*2)
		out.Tangents = appendVectors(out.Tangents, m.Tangents, n*4)
		for _, v := range m.Indices {
			out.Indices = append(out.Indices, first+v)
		}
		for t := range m.TriangleCount() {
			out.Materials = append(out.Materials, m.material(t))
		}
	}
	if !textured {
		out.UVs = nil
	}
	if !tangents {
		out.Tangents = nil
	}
	return out, nil
}

// appendVectors appends count numbers, which are zero if from has fewer.
func appendVectors(to, from []float32, count int) []float32 {
	if len(from) >= count {
		return append(to, from[:count]...)
	}
	return append(to, make([]float32, count)...)
}

// normals are the mesh's own, or smooth ones if it has none.
func (m Mesh) normals() []float32 {
	n := m.VertexCount()
	if len(m.Normals) < n*3 {
		return computeSmoothNormals(m.Positions, m.Indices, n)
	}
	return m.Normals[:n*3]
}

func (m Mesh) material(triangle int) uint32 {
	if len(m.Materials) == 0 {
		return m.MaterialID
	}
	return m.Materials[triangle]
}

// materials says which material each vertex has.
type materials struct {
	of   []int32   // the number of each vertex's material, from 0
	unit []float64 // the length of a unit of UV on each material; 0 without a texture
}

// several reports whether the mesh has more than one.
func (m *materials) several() bool { return m != nil && len(m.unit) > 1 }

// at is the number of the material of a vertex.
func (m *materials) at(v uint32) int32 {
	if !m.several() {
		return 0
	}
	return m.of[v]
}

// textured reports whether any of them has a texture.
func (m *materials) textured() bool { return slices.Max(m.unit) > 0 }

// splitMaterials gives every vertex between two materials a twin, so that each
// vertex has one material. The simplifier then keeps the border between them as
// it keeps the seam of a texture.
func splitMaterials(mesh Mesh) (Mesh, *materials) {
	found := slices.Clone(mesh.Materials)
	slices.Sort(found)
	found = slices.Compact(found)
	if len(found) < 2 {
		if len(found) == 1 {
			mesh.MaterialID, mesh.Materials = found[0], nil
		}
		one := &materials{of: make([]int32, mesh.VertexCount())}
		one.unit = uvUnits(mesh, one.of, 1)
		return mesh, one
	}
	number := make(map[uint32]int32, len(found))
	for i, id := range found {
		number[id] = int32(i)
	}
	type twin struct {
		vertex   uint32
		material int32
	}
	twins := map[twin]uint32{}
	of := make([]int32, mesh.VertexCount())
	for v := range of {
		of[v] = -1
	}
	mesh.Indices = slices.Clone(mesh.Indices)
	for i, v := range mesh.Indices {
		material := number[mesh.Materials[i/3]]
		if of[v] < 0 {
			of[v] = material
		}
		if of[v] == material {
			continue
		}
		at, ok := twins[twin{v, material}]
		if !ok {
			at = uint32(len(of))
			twins[twin{v, material}] = at
			of = append(of, material)
			mesh.Positions = append(mesh.Positions, mesh.Positions[v*3:v*3+3]...)
			mesh.Normals = append(mesh.Normals, mesh.Normals[v*3:v*3+3]...)
			mesh.UVs = append(mesh.UVs, mesh.UVs[v*2:v*2+2]...)
			if mesh.Tangents != nil {
				mesh.Tangents = append(mesh.Tangents, mesh.Tangents[v*4:v*4+4]...)
			}
		}
		mesh.Indices[i] = at
	}
	for v := range of {
		of[v] = max(of[v], 0) // no triangle has it
	}
	return mesh, &materials{of: of, unit: uvUnits(mesh, of, len(found))}
}
