package meshlet

import (
	"slices"
	"testing"
)

func TestSplitMeshIsCompactAndComplete(t *testing.T) {
	m, _ := bumpySphere(64, 1)
	pieces := splitMesh(m, weldPositions(m.Positions, m.Indices), Options{}.normalized())
	var got [][3]uint32
	for i, p := range pieces {
		if p.ID != uint32(i) || p.VertexCount > MaxVertices || p.TriangleCount > MaxTriangles || int(p.VertexCount) != len(p.Vertices) {
			t.Fatalf("meshlet %d: %d vertices, %d triangles", p.ID, p.VertexCount, p.TriangleCount)
		}
		// A square patch of 100 triangles spans about a tenth of this sphere.
		if p.Bounds.Radius > 0.45 {
			t.Errorf("meshlet %d has radius %.2f", i, p.Bounds.Radius)
		}
		for k := 0; k < len(p.Indices); k += 3 {
			got = append(got, [3]uint32{p.Vertices[p.Indices[k]], p.Vertices[p.Indices[k+1]], p.Vertices[p.Indices[k+2]]})
		}
	}
	var want [][3]uint32
	for k := 0; k < len(m.Indices); k += 3 {
		want = append(want, [3]uint32(m.Indices[k:k+3]))
	}
	order := func(a, b [3]uint32) int { return slices.Compare(a[:], b[:]) }
	slices.SortFunc(got, order)
	slices.SortFunc(want, order)
	if !slices.Equal(got, want) {
		t.Fatalf("%d triangles in, %d out", len(want), len(got))
	}
	if fill := len(want) / len(pieces); fill < 70 {
		t.Errorf("%d triangles a meshlet", fill)
	}
}

func TestSplitMeshKeepsSmallLimits(t *testing.T) {
	m, _ := bumpySphere(12, 1)
	for _, o := range []Options{{MaxVertices: 3, MaxTriangles: 1}, {MaxVertices: 3}, {MaxVertices: 8, MaxTriangles: 6}} {
		total := 0
		for _, p := range splitMesh(m, weldPositions(m.Positions, m.Indices), o.normalized()) {
			if int(p.VertexCount) > o.normalized().MaxVertices || int(p.TriangleCount) > o.normalized().MaxTriangles {
				t.Fatalf("%+v: %d vertices, %d triangles", o, p.VertexCount, p.TriangleCount)
			}
			total += int(p.TriangleCount)
		}
		if total != m.TriangleCount() {
			t.Fatalf("%+v: %d of %d triangles", o, total, m.TriangleCount())
		}
	}
}
