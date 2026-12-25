package meshlet

import (
	"container/heap"
	"math"
	"slices"
)

// weldPositions maps every vertex to the first vertex at the same position.
// Vertices split for a texture seam or a hard edge share one position class, so
// the surface stays connected where its attributes are not.
func weldPositions(positions []float32, indices []uint32) []uint32 {
	// The sine of pi comes out as 1e-16. It must not open the pole of a sphere.
	var most float32
	for _, v := range indices {
		for _, x := range positions[v*3 : v*3+3] {
			if x-x == 0 {
				most = max(most, x, -x)
			}
		}
	}
	zero := most * 1e-12
	class := make([]uint32, len(positions)/3)
	first := make(map[[3]uint32]uint32, len(class))
	for v := range class {
		var at [3]uint32
		for k, x := range positions[v*3 : v*3+3] {
			if x > zero || x < -zero || x != x {
				at[k] = math.Float32bits(x)
			}
		}
		if u, ok := first[at]; ok {
			class[v] = u
			continue
		}
		first[at] = uint32(v)
		class[v] = uint32(v)
	}
	return class
}

// quadric is an area-weighted sum of squared plane distances.
type quadric struct {
	q      [10]float64
	weight float64
}

func (a *quadric) add(b quadric) {
	for i := range a.q {
		a.q[i] += b.q[i]
	}
	a.weight += b.weight
}

func (a *quadric) addPlane(nx, ny, nz, d, w float64) {
	for i, v := range planeQEM(nx, ny, nz, d, w) {
		a.q[i] += v
	}
	a.weight += w
}

// distance is the root mean square distance from p to the quadric's planes, in
// the units of the mesh.
func (a *quadric) distance(p [3]float64) float64 {
	if a.weight <= 0 {
		return 0
	}
	return math.Sqrt(math.Max(0, qemMatrix(a.q).eval(p[0], p[1], p[2])) / a.weight)
}

type collapse struct {
	from, to int32
	stamp    uint32 // of from
	cost     float64
}

type collapseHeap []collapse

func (h collapseHeap) Len() int { return len(h) }
func (h collapseHeap) Less(i, j int) bool {
	a, b := h[i], h[j]
	if a.cost != b.cost {
		return a.cost < b.cost
	}
	if a.from != b.from {
		return a.from < b.from
	}
	return a.to < b.to
}
func (h collapseHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *collapseHeap) Push(x any)   { *h = append(*h, x.(collapse)) }
func (h *collapseHeap) Pop() any {
	old := *h
	it := old[len(old)-1]
	*h = old[:len(old)-1]
	return it
}

// simplifier removes triangles by moving a vertex onto a neighbour. It never
// makes a vertex, so every level of detail reads one vertex pool, and vertices
// that neighbouring groups share stay identical.
//
// Topology is held between position classes ("points"). Corners keep their own
// vertices, so a seam moves only along itself.
type simplifier struct {
	pos       []([3]float64)
	normal    []([3]float32) // per local vertex; nil without normals
	vertPoint []int32        // local vertex -> point
	tris      [][3]int32     // local vertices
	size      []float64      // of each triangle, see measure
	alive     []bool
	adj       [][]int32 // point -> triangles, may hold dead ones
	quadrics  []quadric
	fixed     []bool // may not move
	border    []bool // on an open edge
	gone      []bool
	stamps    []uint32
	mark      []int32
	markID    int32
	live      int
	uv        [][2]float64
	material  []int32        // per local vertex; every corner of a triangle has the same
	uvUnit    []float64      // of each material; 0 without a texture
	slides    []slideQuadric // per local vertex; nil without a texture
	pairs     [][2]int32
}

func (s *simplifier) triPoints(t int32) [3]int32 {
	tr := s.tris[t]
	return [3]int32{s.vertPoint[tr[0]], s.vertPoint[tr[1]], s.vertPoint[tr[2]]}
}

// edgeUse counts live triangles that run a to b and b to a.
func (s *simplifier) edgeUse(a, b int32) (forward, back int) {
	for _, t := range s.adj[a] {
		if !s.alive[t] {
			continue
		}
		p := s.triPoints(t)
		for k := 0; k < 3; k++ {
			switch {
			case p[k] == a && p[(k+1)%3] == b:
				forward++
			case p[k] == b && p[(k+1)%3] == a:
				back++
			}
		}
	}
	return forward, back
}

func (s *simplifier) candidate(from, to int32) (collapse, bool) {
	if s.fixed[from] || s.gone[from] || s.gone[to] || from == to {
		return collapse{}, false
	}
	q := s.quadrics[from]
	cost := q.distance(s.pos[to])
	if s.normal != nil {
		// The triangles around from get the light of to. They count double, because
		// they grow with every step.
		a, b := s.pointNormal(from), s.pointNormal(to)
		dx, dy, dz := float64(a[0]-b[0]), float64(a[1]-b[1]), float64(a[2]-b[2])
		cost = math.Hypot(cost, 2*lightWeight*s.sizeAround(from)*math.Sqrt(dx*dx+dy*dy+dz*dz))
	}
	if s.slides != nil {
		var ok bool
		if s.pairs, ok = s.wedges(from, to, s.pairs); ok {
			cost = math.Hypot(cost, s.slide(to, s.pairs))
		}
	}
	return collapse{from: from, to: to, stamp: s.stamps[from], cost: cost}, true
}

// measure sets the size that light covers on a triangle.
func (s *simplifier) measure(t int32) {
	at := s.triPoints(t)
	s.size[t] = math.Sqrt(lightSize(&[3][3]float64{s.pos[at[0]], s.pos[at[1]], s.pos[at[2]]}))
}

// sizeAround is the average size of the triangles at a point.
func (s *simplifier) sizeAround(p int32) float64 {
	var sum, count float64
	for _, t := range s.adj[p] {
		if s.alive[t] {
			sum += s.size[t]
			count++
		}
	}
	return sum / max(1, count)
}

func (s *simplifier) pointNormal(p int32) [3]float32 {
	for _, t := range s.adj[p] {
		if !s.alive[t] {
			continue
		}
		for _, v := range s.tris[t] {
			if s.vertPoint[v] == p {
				return s.normal[v]
			}
		}
	}
	return [3]float32{}
}

// wedges pairs each vertex at from with the vertex at to that it becomes: the
// one it already shares a triangle with. A vertex with none, or with two, would
// tear or smear a seam.
func (s *simplifier) wedges(from, to int32, out [][2]int32) ([][2]int32, bool) {
	out = out[:0]
	for _, t := range s.adj[from] {
		if !s.alive[t] {
			continue
		}
		a, b := int32(-1), int32(-1)
		for _, v := range s.tris[t] {
			switch s.vertPoint[v] {
			case from:
				a = v
			case to:
				b = v
			}
		}
		at := slices.IndexFunc(out, func(w [2]int32) bool { return w[0] == a })
		if at < 0 {
			out = append(out, [2]int32{a, b})
		} else if out[at][1] < 0 {
			out[at][1] = b
		} else if b >= 0 && out[at][1] != b {
			return out, false
		}
	}
	for _, w := range out {
		if w[1] < 0 {
			return out, false
		}
	}
	return out, len(out) > 0
}

// allowed reports whether the collapse keeps the surface a surface: it must not
// pinch it, flip a triangle, or pull an open edge inwards.
func (s *simplifier) allowed(from, to int32) bool {
	forward, back := s.edgeUse(from, to)
	if forward+back == 0 || forward > 1 || back > 1 {
		return false
	}
	if s.border[from] && forward+back != 1 {
		return false
	}
	// The points both ends touch must be the ones opposite the shared edge.
	s.markID++
	for _, t := range s.adj[to] {
		if !s.alive[t] {
			continue
		}
		for _, p := range s.triPoints(t) {
			s.mark[p] = s.markID
		}
	}
	shared := 0
	for _, t := range s.adj[from] {
		if !s.alive[t] {
			continue
		}
		points := s.triPoints(t)
		for _, p := range points {
			if p != from && p != to && s.mark[p] == s.markID {
				s.mark[p] = 0
				shared++
			}
		}
		if points[0] == to || points[1] == to || points[2] == to {
			continue
		}
		var before, after [3][3]float64
		for k, p := range points {
			before[k], after[k] = s.pos[p], s.pos[p]
			if p == from {
				after[k] = s.pos[to]
			}
		}
		n0, n1 := triCross(before[0], before[1], before[2]), triCross(after[0], after[1], after[2])
		if dot3(n0, n1) <= 0.2*math.Sqrt(dot3(n0, n0)*dot3(n1, n1)) {
			return false
		}
	}
	return shared == forward+back
}

func (s *simplifier) apply(from, to int32, wedges [][2]int32) {
	for _, t := range s.adj[from] {
		if !s.alive[t] {
			continue
		}
		tr := s.tris[t]
		dead := false
		for k, v := range tr {
			if s.vertPoint[v] == to {
				dead = true
			}
			for _, w := range wedges {
				if w[0] == v {
					tr[k] = w[1]
				}
			}
		}
		if dead {
			s.alive[t] = false
			s.live--
			continue
		}
		s.tris[t] = tr
		s.measure(t)
		s.adj[to] = append(s.adj[to], t)
	}
	s.gone[from] = true
	s.adj[from] = nil
	s.quadrics[to].add(s.quadrics[from])
	if s.slides != nil {
		for _, w := range wedges {
			s.slides[w[1]].add(&s.slides[w[0]])
		}
	}
	s.stamps[to]++
	kept := s.adj[to][:0]
	for _, t := range s.adj[to] {
		if s.alive[t] {
			kept = append(kept, t)
		}
	}
	s.adj[to] = kept
}

// prepare builds adjacency, open edges and quadrics.
func (s *simplifier) prepare() {
	points := len(s.pos)
	s.alive = make([]bool, len(s.tris))
	s.size = make([]float64, len(s.tris))
	s.adj = make([][]int32, points)
	s.quadrics = make([]quadric, points)
	s.border = make([]bool, points)
	s.gone = make([]bool, points)
	s.stamps = make([]uint32, points)
	s.mark = make([]int32, points)
	for t := range s.tris {
		p := s.triPoints(int32(t))
		if p[0] == p[1] || p[1] == p[2] || p[2] == p[0] {
			continue
		}
		s.alive[t] = true
		s.measure(int32(t))
		s.live++
		for _, v := range p {
			s.adj[v] = append(s.adj[v], int32(t))
		}
	}
	for t := range s.tris {
		if !s.alive[t] {
			continue
		}
		p := s.triPoints(int32(t))
		n := triCross(s.pos[p[0]], s.pos[p[1]], s.pos[p[2]])
		length := math.Sqrt(dot3(n, n))
		if length <= 0 {
			continue
		}
		n = [3]float64{n[0] / length, n[1] / length, n[2] / length}
		for _, v := range p {
			s.quadrics[v].addPlane(n[0], n[1], n[2], -dot3(n, s.pos[p[0]]), length*0.5)
		}
		for k := 0; k < 3; k++ {
			a, b := p[k], p[(k+1)%3]
			// An open edge gets a wall, so that its outline holds, and so does the
			// outline of each material and of each piece of its texture.
			if _, back := s.edgeUse(a, b); back == 0 {
				s.border[a], s.border[b] = true, true
			} else if !s.lookEnds(int32(t), a, b) {
				continue
			}
			edge := [3]float64{s.pos[b][0] - s.pos[a][0], s.pos[b][1] - s.pos[a][1], s.pos[b][2] - s.pos[a][2]}
			wall := triCross([3]float64{}, edge, n)
			wide := math.Sqrt(dot3(wall, wall))
			if wide <= 0 {
				continue
			}
			wall = [3]float64{wall[0] / wide, wall[1] / wide, wall[2] / wide}
			for _, v := range [2]int32{a, b} {
				s.quadrics[v].addPlane(wall[0], wall[1], wall[2], -dot3(wall, s.pos[a]), dot3(edge, edge))
			}
		}
	}
}

// lookEnds reports whether another material, another piece of the texture, or its
// mirror image is across the edge between two points of triangle t.
func (s *simplifier) lookEnds(t, a, b int32) bool {
	material := s.material[s.tris[t][0]]
	if len(s.uvUnit) == 1 && s.uvUnit[0] <= 0 {
		return false
	}
	across := func(t int32) (at [2][2]float64, turned, ok bool) {
		var uv [3][2]float64
		found := 0
		for k, v := range s.tris[t] {
			uv[k] = s.uv[v]
			switch s.vertPoint[v] {
			case a:
				at[0] = uv[k]
				found++
			case b:
				at[1] = uv[k]
				found++
			}
		}
		return at, uvCross(uv) < 0, found == 2
	}
	own, turned, _ := across(t)
	for _, other := range s.adj[a] {
		if at, back, ok := across(other); ok && (at != own || back != turned || s.material[s.tris[other][0]] != material) {
			return true
		}
	}
	return false
}

// run collapses edges, cheapest first, until target triangles are left or no
// collapse is allowed.
func (s *simplifier) run(target int) {
	s.prepare()
	s.prepareSlides()
	queue := &collapseHeap{}
	neighbours := func(p int32, visit func(int32)) {
		s.markID++
		own := s.markID
		s.mark[p] = own
		for _, t := range s.adj[p] {
			if !s.alive[t] {
				continue
			}
			for _, n := range s.triPoints(t) {
				if s.mark[n] != own {
					s.mark[n] = own
					visit(n)
				}
			}
		}
	}
	for p := range s.pos {
		neighbours(int32(p), func(n int32) {
			if c, ok := s.candidate(int32(p), n); ok {
				*queue = append(*queue, c)
			}
		})
	}
	heap.Init(queue)
	var pairs [][2]int32
	for s.live > target && queue.Len() > 0 {
		c := heap.Pop(queue).(collapse)
		if s.gone[c.from] || s.gone[c.to] || s.stamps[c.from] != c.stamp {
			continue
		}
		// The light counts more than it did if the triangles there have grown.
		if now, _ := s.candidate(c.from, c.to); now.cost > c.cost {
			heap.Push(queue, now)
			continue
		}
		ok := s.allowed(c.from, c.to)
		if ok {
			pairs, ok = s.wedges(c.from, c.to, pairs)
		}
		if !ok {
			continue
		}
		s.apply(c.from, c.to, pairs)
		neighbours(c.to, func(n int32) {
			if next, ok := s.candidate(c.to, n); ok {
				heap.Push(queue, next)
			}
			if next, ok := s.candidate(n, c.to); ok {
				heap.Push(queue, next)
			}
		})
	}
}
