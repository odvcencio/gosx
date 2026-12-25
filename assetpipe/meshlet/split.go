package meshlet

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"sync"
)

// splitMesh cuts a mesh into meshlets by halving it again and again where the
// cut crosses the fewest points. The pieces come out compact, so their bounds
// are small and hidden ones are easy to cull, and none is a scrap left behind
// by its neighbours. point maps a vertex to the first one at its position:
// halves that only meet at a texture seam are still neighbours. A meshlet has
// one material, so each material is cut on its own.
func splitMesh(mesh Mesh, point []uint32, opts Options) []Meshlet {
	s := &splitter{mesh: mesh, point: point, opts: opts}
	count := mesh.TriangleCount()
	s.center = make([][3]float32, count)
	tris := make([]int32, count)
	for t := range tris {
		tris[t] = int32(t)
		for _, v := range mesh.Indices[t*3 : t*3+3] {
			for k := range 3 {
				s.center[t][k] += mesh.Positions[int(v)*3+k] / 3
			}
		}
	}
	out := make([]Meshlet, 0, count/opts.MaxTriangles+1)
	if len(mesh.Materials) > 0 {
		slices.SortStableFunc(tris, func(a, b int32) int { return cmp.Compare(mesh.Materials[a], mesh.Materials[b]) })
	}
	for from, to := 0, 0; from < count; from = to {
		for to < count && mesh.material(int(tris[to])) == mesh.material(int(tris[from])) {
			to++
		}
		out = append(out, s.split(tris[from:to])...)
	}
	var vertices, triangles uint32
	for i := range out {
		out[i].ID, out[i].VertexOffset, out[i].IndexOffset = uint32(i), vertices, triangles*3
		vertices += out[i].VertexCount
		triangles += out[i].TriangleCount
	}
	return out
}

func checkMesh(mesh Mesh) error {
	if len(mesh.Positions)%3 != 0 {
		return fmt.Errorf("meshlet: positions length %d is not a multiple of 3", len(mesh.Positions))
	}
	if len(mesh.Indices)%3 != 0 {
		return fmt.Errorf("meshlet: indices length %d is not a multiple of 3", len(mesh.Indices))
	}
	for i, v := range mesh.Indices {
		if int(v) >= mesh.VertexCount() {
			return fmt.Errorf("meshlet: index[%d]=%d out of range [0,%d)", i, v, mesh.VertexCount())
		}
	}
	if len(mesh.Materials) > 0 && len(mesh.Materials) != mesh.TriangleCount() {
		return fmt.Errorf("meshlet: %d materials for %d triangles", len(mesh.Materials), mesh.TriangleCount())
	}
	return nil
}

type splitter struct {
	mesh   Mesh
	point  []uint32
	opts   Options
	center [][3]float32
}

const (
	// Above this many triangles any straight cut across the longest side will
	// do. Below it every direction is tried.
	splitFast = 1 << 12
	// From this many, the two halves are split at the same time.
	splitParallel = 1 << 13
	// Vertices a meshlet has to itself when its rim is shared: a square patch of
	// 64 vertices has 49.
	splitOwnVertices = 46.0 / 64
	// How many points longer a cut may be to save a meshlet.
	splitPiece = 24
)

func (s *splitter) split(tris []int32) []Meshlet {
	if len(tris) == 0 {
		return nil
	}
	if len(tris) <= s.opts.MaxTriangles {
		if m, ok := s.meshlet(tris); ok {
			return []Meshlet{m}
		}
	}
	at := s.cut(tris)
	left, right := tris[:at], tris[at:]
	if len(tris) < splitParallel {
		return append(s.split(left), s.split(right)...)
	}
	var a, b []Meshlet
	var wait sync.WaitGroup
	wait.Go(func() { a = s.split(left) })
	b = s.split(right)
	wait.Wait()
	return append(a, b...)
}

// cut reorders tris and says where to split them.
func (s *splitter) cut(tris []int32) int {
	lo := [3]float32{math.MaxFloat32, math.MaxFloat32, math.MaxFloat32}
	hi := [3]float32{-math.MaxFloat32, -math.MaxFloat32, -math.MaxFloat32}
	for _, t := range tris {
		for k, x := range s.center[t] {
			lo[k], hi[k] = min(lo[k], x), max(hi[k], x)
		}
	}
	if len(tris) > splitFast {
		axis := 0
		for k := 1; k < 3; k++ {
			if hi[k]-lo[k] > hi[axis]-lo[axis] {
				axis = k
			}
		}
		var dir [3]float32
		dir[axis] = 1
		sortAlong(tris, s.center, dir)
		return len(tris) / 2
	}

	diagonal := float32(math.Sqrt(0.5))
	center := make([][3]float32, len(tris))
	order, best := make([]int32, len(tris)), make([]int32, len(tris))
	for i, t := range tris {
		center[i] = s.center[t]
	}
	at, cost := len(tris)/2, math.Inf(1)
	points, vertices := newSpans(tris, s, s.point), newSpans(tris, s, nil)
	seams := len(points.first) != len(vertices.first)
	if !seams {
		vertices = points
	}
	keys := make([]uint64, 2*len(tris))
	for _, dir := range [][3]float32{
		{1, 0, 0}, {0, 1, 0}, {0, 0, 1},
		{diagonal, diagonal, 0}, {diagonal, -diagonal, 0}, {diagonal, 0, diagonal},
		{diagonal, 0, -diagonal}, {0, diagonal, diagonal}, {0, diagonal, -diagonal},
	} {
		for i, c := range center {
			keys[i] = uint64(alongBits(c, dir))<<32 | uint64(i)
		}
		for i, k := range sortKeys(keys[:len(tris)], keys[len(tris):]) {
			order[i] = int32(uint32(k))
		}
		points.scan(order)
		if seams {
			vertices.scan(order)
		}
		found := false
		for i := max(1, len(order)/3); i <= min(len(order)-1, len(order)*2/3); i++ {
			// A meshlet more is worth a longer cut.
			c := float64(points.left[i]+points.right[i]) +
				splitPiece*(s.pieces(i, vertices.left[i])+s.pieces(len(order)-i, vertices.right[i]))
			if c < cost {
				at, cost, found = i, c, true
			}
		}
		if found {
			copy(best, order)
		}
	}
	for i, from := range best {
		best[i] = tris[from]
	}
	copy(tris, best)
	return at
}

// pieces estimates how many meshlets that many triangles and vertices take.
func (s *splitter) pieces(triangles int, vertices int32) float64 {
	need := math.Ceil(float64(triangles) / float64(s.opts.MaxTriangles))
	if int(vertices) > s.opts.MaxVertices {
		need = max(need, 2, float64(vertices)/(float64(s.opts.MaxVertices)*splitOwnVertices))
	}
	return need
}

func sortAlong(tris []int32, center [][3]float32, dir [3]float32) {
	keys := make([]uint64, len(tris))
	for i, t := range tris {
		c := center[t]
		keys[i] = uint64(alongBits(c, dir))<<32 | uint64(uint32(t))
	}
	slices.Sort(keys)
	for i, k := range keys {
		tris[i] = int32(uint32(k))
	}
}

// alongBits is how far c is in a direction, in bits that sort as the number does.
func alongBits(c, dir [3]float32) uint32 {
	at := math.Float32bits(c[0]*dir[0] + c[1]*dir[1] + c[2]*dir[2])
	return at ^ (uint32(int32(at)>>31) | 1<<31)
}

// sortKeys sorts keys whose lower halves already rise. It moves them back and
// forth between keys and spare, and returns the one that they end up in.
func sortKeys(keys, spare []uint64) []uint64 {
	if len(keys) < 64 {
		slices.Sort(keys)
		return keys
	}
	var count [4][256]int32
	for _, k := range keys {
		count[0][k>>32&255]++
		count[1][k>>40&255]++
		count[2][k>>48&255]++
		count[3][k>>56]++
	}
	for digit := range count {
		at, shift := &count[digit], 32+8*digit
		if int(at[keys[0]>>shift&255]) == len(keys) {
			continue
		}
		var sum int32
		for i, n := range at {
			at[i] = sum
			sum += n
		}
		for _, k := range keys {
			d := k >> shift & 255
			spare[at[d]] = k
			at[d]++
		}
		keys, spare = spare, keys
	}
	return keys
}

// spans counts, for every place to cut a row of triangles, the vertices to its
// left and to its right. Some are on both sides.
type spans struct {
	corner      []int32 // the vertex at each corner of each triangle
	first, last []int32
	left, right []int32
}

// newSpans looks at tris. name gives vertices that count as one the same name.
func newSpans(tris []int32, s *splitter, name []uint32) *spans {
	p := &spans{corner: make([]int32, 0, len(tris)*3), left: make([]int32, len(tris)+1), right: make([]int32, len(tris)+1)}
	local := make(map[uint32]int32, len(tris))
	for _, t := range tris {
		for _, v := range s.mesh.Indices[t*3 : t*3+3] {
			if name != nil {
				v = name[v]
			}
			at, ok := local[v]
			if !ok {
				at = int32(len(local))
				local[v] = at
			}
			p.corner = append(p.corner, at)
		}
	}
	p.first, p.last = make([]int32, len(local)), make([]int32, len(local))
	return p
}

// scan takes a row of positions in the triangles that newSpans looked at.
func (p *spans) scan(order []int32) {
	for i := range p.first {
		p.first[i] = -1
	}
	for i, t := range order {
		for _, at := range p.corner[t*3 : t*3+3] {
			if p.first[at] < 0 {
				p.first[at] = int32(i)
			}
			p.last[at] = int32(i)
		}
	}
	clear(p.left)
	clear(p.right)
	for i := range p.first {
		p.left[p.first[i]+1]++
		p.right[p.last[i]]++
	}
	for i := range order {
		p.left[i+1] += p.left[i]
	}
	for i := len(order) - 1; i >= 0; i-- {
		p.right[i] += p.right[i+1]
	}
}

// meshlet makes one meshlet of tris if they fit.
func (s *splitter) meshlet(tris []int32) (Meshlet, bool) {
	slices.Sort(tris)
	vertices := make([]uint32, 0, s.opts.MaxVertices)
	indices := make([]uint8, 0, len(tris)*3)
	for _, t := range tris {
		for _, v := range s.mesh.Indices[t*3 : t*3+3] {
			at := slices.Index(vertices, v)
			if at < 0 {
				if len(vertices) == s.opts.MaxVertices {
					return Meshlet{}, false
				}
				at = len(vertices)
				vertices = append(vertices, v)
			}
			indices = append(indices, uint8(at))
		}
	}
	bounds := computeMeshletBounds(s.mesh.Positions, vertices)
	return Meshlet{
		Vertices: vertices, VertexCount: uint32(len(vertices)),
		Indices: indices, TriangleCount: uint32(len(tris)),
		Bounds: bounds, Cone: computeMeshletCone(s.mesh.Positions, vertices, indices, bounds.Center),
		MaterialID: s.mesh.material(int(tris[0])), ParentError: math.MaxFloat32,
	}, true
}
