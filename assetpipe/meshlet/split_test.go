package meshlet

import (
	"math/rand/v2"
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

// A meshlet has room for 21 triangles that share no vertices.
func TestSplitMeshCountsVerticesAtSeams(t *testing.T) {
	m, _ := bumpySphere(32, 1)
	alone := Mesh{}
	for i, v := range m.Indices {
		alone.Positions = append(alone.Positions, m.Positions[v*3:v*3+3]...)
		alone.Indices = append(alone.Indices, uint32(i))
	}
	pieces := splitMesh(alone, weldPositions(alone.Positions, alone.Indices), Options{}.normalized())
	if fill := alone.TriangleCount() / len(pieces); fill < 16 {
		t.Errorf("%d triangles a meshlet", fill)
	}
}

func TestSortKeysSorts(t *testing.T) {
	r := rand.New(rand.NewPCG(5, 6))
	for _, size := range []int{0, 1, 63, 64, 65, 5000} {
		for _, spread := range []float32{0, 1e-3, 1, 1e9} {
			keys := make([]uint64, size)
			for i := range keys {
				// Few values, so that many are equal, and some below zero.
				at := [3]float32{float32(r.IntN(200)-100) * spread, 0, 0}
				keys[i] = uint64(alongBits(at, [3]float32{1, 0, 0}))<<32 | uint64(i)
			}
			want := slices.Sorted(slices.Values(keys))
			if got := sortKeys(keys, make([]uint64, size)); !slices.Equal(got, want) {
				t.Fatalf("%d keys with a spread of %g are out of order", size, spread)
			}
		}
	}
	along := [3]float32{1, 0, 0}
	for _, pair := range [][2]float32{{-2, -1}, {-1, 0}, {0, 1}, {1, 2}, {-3e38, 3e38}} {
		if alongBits([3]float32{pair[0]}, along) >= alongBits([3]float32{pair[1]}, along) {
			t.Errorf("%g doesn't come before %g", pair[0], pair[1])
		}
	}
}
