// Package meshlettest builds deterministic meshes for tests and GPU gates of
// the meshlet pipeline. It holds no game content.
package meshlettest

import (
	"math"

	"m31labs.dev/gosx/assetpipe/meshlet"
)

// DisplacedCubeSphere returns a welded, counter-clockwise (seen from outside)
// cube sphere with n*n quads per face, so 12*n*n triangles, radius about 1,
// displaced by a few low-frequency sine terms. It has no normals: callers that
// need them take them from the DAG or compute them.
//
// The result is a pure function of n; positions come from float64 math.
func DisplacedCubeSphere(n int) meshlet.Mesh {
	type face struct{ axis, sign, u, v int }
	// u x v points along sign*axis, so triangles wind counter-clockwise from outside.
	faces := []face{{0, 1, 1, 2}, {0, -1, 2, 1}, {1, 1, 2, 0}, {1, -1, 0, 2}, {2, 1, 0, 1}, {2, -1, 1, 0}}
	side := n + 1
	ids := map[int]uint32{}
	var pos []float32
	vertex := func(c [3]int) uint32 {
		key := (c[0]*side+c[1])*side + c[2]
		if id, ok := ids[key]; ok {
			return id
		}
		id := uint32(len(pos) / 3)
		ids[key] = id
		var p [3]float64
		for a := 0; a < 3; a++ {
			p[a] = 2*float64(c[a])/float64(n) - 1
		}
		x2, y2, z2 := p[0]*p[0], p[1]*p[1], p[2]*p[2]
		s := [3]float64{
			p[0] * math.Sqrt(1-y2/2-z2/2+y2*z2/3),
			p[1] * math.Sqrt(1-z2/2-x2/2+z2*x2/3),
			p[2] * math.Sqrt(1-x2/2-y2/2+x2*y2/3),
		}
		r := 1 + 0.045*math.Sin(5*s[0]+1.3)*math.Cos(4*s[1]) + 0.03*math.Sin(9*s[2]+2*s[0]) + 0.012*math.Sin(23*s[1]+17*s[2])
		pos = append(pos, float32(s[0]*r), float32(s[1]*r), float32(s[2]*r))
		return id
	}
	var idx []uint32
	for _, f := range faces {
		at := func(i, j int) uint32 {
			var c [3]int
			c[f.axis] = n
			if f.sign < 0 {
				c[f.axis] = 0
			}
			c[f.u], c[f.v] = i, j
			return vertex(c)
		}
		for j := 0; j < n; j++ {
			for i := 0; i < n; i++ {
				a, b, c, d := at(i, j), at(i+1, j), at(i+1, j+1), at(i, j+1)
				idx = append(idx, a, b, c, a, c, d)
			}
		}
	}
	return meshlet.Mesh{Positions: pos, Indices: idx}
}
