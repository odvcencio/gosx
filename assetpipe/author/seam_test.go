package author

import (
	"math"
	"testing"
)

// A seamed stack runs u from 0 to 1 once round, its v by profile length, and
// the seam's two columns get one normal, so the shading has no crease.
func TestSeamStack(t *testing.T) {
	m := &Mesh{}
	rings := []Ring{{Vec3{0, 0, 0}, .2, .1}, {Vec3{0, .1, 0}, .2, .1}, {Vec3{0, .4, 0}, .2, .1}}
	m.SeamStack("drum", 0, 0, rings, 12)
	if len(m.P) != 3*13 {
		t.Fatalf("%d vertices, want 39", len(m.P))
	}
	if m.UV[0][0] != 0 || m.UV[12][0] != 1 || m.P[0] != m.P[12] {
		t.Fatalf("seam column: u %v and %v, positions %v and %v", m.UV[0][0], m.UV[12][0], m.P[0], m.P[12])
	}
	if v := m.UV[13][1]; math.Abs(v-.25) > 1e-9 {
		t.Fatalf("second ring v = %v, want 0.25 (0.1 of 0.4 along the profile)", v)
	}
	n := weldNormals(Normals(m.P, m.Tri), m.seamGroups())
	for k := 0; k < 3; k++ {
		a, b := n[k*13], n[k*13+12]
		if a.Sub(b).Len() > 1e-12 {
			t.Fatalf("ring %d: seam normals differ: %v and %v", k, a, b)
		}
	}
	// Mid ring, the seam is at +Z: its normal points there.
	if n[13][2] < .99 {
		t.Fatalf("seam normal %v does not face +Z", n[13])
	}
}

// Two pieces lofted ring on ring are one surface for shading when they name
// one Surface: the ring they share gets one normal on both, and each keeps
// its own UVs. Without it each piece's normal there leans its own way.
func TestSurfaceJoinsShells(t *testing.T) {
	build := func(surface string) (*Mesh, Shell, Shell) {
		m := &Mesh{}
		// A drum whose top ring is the bottom ring of a cone above it.
		low := m.SeamStack("low", 0, 0, []Ring{{Vec3{0, 0, 0}, .2, .2}, {Vec3{0, .2, 0}, .2, .2}}, 12)
		high := m.SeamStack("high", 0, 1, []Ring{{Vec3{0, .2, 0}, .2, .2}, {Vec3{0, .4, 0}, .1, .1}}, 12)
		m.Shells[0].Surface, m.Shells[1].Surface = surface, surface
		return m, low, high
	}
	for _, joined := range []bool{false, true} {
		surface := ""
		if joined {
			surface = "garment"
		}
		m, low, high := build(surface)
		n := weldNormals(Normals(m.P, m.Tri), m.seamGroups())
		for j := 0; j < 13; j++ {
			a, b := low.First+13+j, high.First+j
			if m.P[a] != m.P[b] {
				t.Fatalf("column %d: the shared ring is not at one place", j)
			}
			same := n[a].Sub(n[b]).Len() < 1e-12
			if same != joined {
				t.Fatalf("surface %q, column %d: normals %v and %v (one normal: %v)", surface, j, n[a], n[b], same)
			}
			if m.UV[a] == m.UV[b] && j > 0 {
				t.Fatalf("column %d: the pieces' UVs were merged", j)
			}
		}
	}
}

// Two coincident vertices fronting opposed faces weld to one (mean) normal
// by default; marking both with KeepSplit keeps each one's own normal.
func TestKeepSplitOpposedFaces(t *testing.T) {
	build := func(split bool) *Mesh {
		m := &Mesh{}
		m.Begin("pair", 0, 1, 6)
		m.Vertex(Vec3{0, 0, 0}, 0, 0, 0, 0) // 0: front face
		m.Vertex(Vec3{1, 0, 0}, 0, 0, 1, 0) // 1
		m.Vertex(Vec3{0, 1, 0}, 0, 0, 0, 1) // 2
		m.Vertex(Vec3{0, 0, 0}, 0, 0, 0, 0) // 3: coincident back face
		m.Vertex(Vec3{0, 2, 0}, 0, 0, 0, 1) // 4
		m.Vertex(Vec3{2, 0, 0}, 0, 0, 1, 0) // 5
		m.Tri = append(m.Tri, [3]int{0, 1, 2}, [3]int{3, 4, 5})
		m.End()
		if split {
			m.KeepSplit(0)
			m.KeepSplit(3)
		}
		return m
	}
	// Default: the opposed unit normals cancel under welding, so both
	// coincident vertices share one (zero) normal and no group is split.
	m := build(false)
	if m.keepSplit != nil {
		t.Fatalf("unused KeepSplit allocated a map: %v", m.keepSplit)
	}
	n := weldNormals(Normals(m.P, m.Tri), m.seamGroups())
	if n[0] != n[3] {
		t.Fatalf("default welding: coincident normals %v and %v differ", n[0], n[3])
	}
	// Split: each keeps the normal of its own faces, front +Z and back -Z.
	m = build(true)
	n = weldNormals(Normals(m.P, m.Tri), m.seamGroups())
	if n[0].Sub(Vec3{0, 0, 1}).Len() > 1e-12 || n[3].Sub(Vec3{0, 0, -1}).Len() > 1e-12 {
		t.Fatalf("KeepSplit normals %v and %v, want +Z and -Z", n[0], n[3])
	}
	// Out-of-range indices are programmer errors.
	for _, i := range []int{-1, len(m.P)} {
		func() {
			defer func() {
				if recover() == nil {
					t.Fatalf("KeepSplit(%d) did not panic", i)
				}
			}()
			m.KeepSplit(i)
		}()
	}
}

// On a named Surface, marking one of three coincident vertices splits only
// that one: the other two still weld with each other. Group order follows
// first occurrence in shell/vertex order and is stable across calls.
func TestKeepSplitSelectiveSurfaceAndOrdering(t *testing.T) {
	build := func(splitMid bool) *Mesh {
		m := &Mesh{}
		// Shell a: A(0), B(1); shell b: B(2), A(3); shell c: A(4).
		pts := []Vec3{{0, 0, 0}, {1, 0, 0}, {1, 0, 0}, {0, 0, 0}, {0, 0, 0}}
		for s, vs := range [][]int{{0, 1}, {2, 3}, {4}} {
			m.Begin("piece", 0, 1, len(vs))
			for _, i := range vs {
				m.Vertex(pts[i], 0, s, 0, 0)
			}
			m.End()
			m.Shells[len(m.Shells)-1].Surface = "garment"
		}
		if splitMid {
			m.KeepSplit(3)
		}
		return m
	}
	wantGroups := func(splitMid bool) [][]int {
		if splitMid {
			return [][]int{{0, 4}, {1, 2}}
		}
		return [][]int{{0, 3, 4}, {1, 2}}
	}
	for _, splitMid := range []bool{false, true} {
		m := build(splitMid)
		want := wantGroups(splitMid)
		for call := 0; call < 2; call++ {
			got := m.seamGroups()
			if len(got) != len(want) {
				t.Fatalf("splitMid=%v call=%d: groups %v, want %v", splitMid, call, got, want)
			}
			for k := range want {
				if len(got[k]) != len(want[k]) {
					t.Fatalf("splitMid=%v call=%d: groups %v, want %v", splitMid, call, got, want)
				}
				for j := range want[k] {
					if got[k][j] != want[k][j] {
						t.Fatalf("splitMid=%v call=%d: groups %v, want %v", splitMid, call, got, want)
					}
				}
			}
		}
	}
}
