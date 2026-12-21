package navmesh

// Clone returns a deep copy of m suitable for immutable snapshot publication
// across goroutines.
func (m *NavMesh) Clone() *NavMesh {
	if m == nil {
		return nil
	}
	clone := *m
	clone.Verts = append([]Vec3(nil), m.Verts...)
	clone.Polys = make([]Poly, len(m.Polys))
	for i := range m.Polys {
		clone.Polys[i] = m.Polys[i]
		clone.Polys[i].Verts = append([]int32(nil), m.Polys[i].Verts...)
		clone.Polys[i].Neighbors = append([]int32(nil), m.Polys[i].Neighbors...)
	}
	clone.OffMeshLinks = append([]OffMeshLink(nil), m.OffMeshLinks...)
	clone.bvhNodes = append([]bvhNode(nil), m.bvhNodes...)
	clone.bvhPolys = append([]int32(nil), m.bvhPolys...)
	return &clone
}
