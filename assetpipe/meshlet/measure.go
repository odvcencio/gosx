package meshlet

import (
	"math"
	"slices"
)

// original is the mesh as it came. Every level of detail is measured against it.
// Samples are its vertices, and then the middle of each triangle.
type original struct {
	pos     [][3]float64
	normal  [][3]float64
	uv      [][2]float64 // nil if the texture doesn't count
	area    []float64    // of the triangle around the sample; 0 at a vertex
	part    []int32      // the part of the mesh that the sample is on
	surface *surface
	around  []int32   // a triangle at each vertex
	held    [][]int32 // the samples that each cluster stands for
}

func newOriginal(mesh Mesh, point []uint32, finest []Meshlet, look *materials) *original {
	points := mesh.VertexCount()
	size := points + mesh.TriangleCount()
	o := &original{pos: make([][3]float64, points, size), normal: make([][3]float64, points, size), area: make([]float64, points, size), part: make([]int32, points, size), around: make([]int32, points), held: make([][]int32, len(finest))}
	for v := range points {
		o.pos[v] = [3]float64{float64(mesh.Positions[v*3]), float64(mesh.Positions[v*3+1]), float64(mesh.Positions[v*3+2])}
		o.normal[v] = unitVector([3]float64{float64(mesh.Normals[v*3]), float64(mesh.Normals[v*3+1]), float64(mesh.Normals[v*3+2])})
	}
	if look.textured() {
		o.uv = make([][2]float64, points, size)
		for v := range points {
			o.uv[v] = [2]float64{float64(mesh.UVs[v*2]), float64(mesh.UVs[v*2+1])}
		}
	}
	o.surface = newSurface(o.pos, o.normal, o.uv, finest, look)
	o.surface.part = findParts(o.surface, point)
	taken := make([]bool, points)
	for t, tri := range o.surface.tris {
		cluster, part := &o.held[o.surface.owner[t]], o.surface.part[t]
		for _, v := range tri {
			if !taken[v] {
				taken[v] = true
				o.part[v], o.around[v] = part, int32(t)
				*cluster = append(*cluster, int32(v))
			}
		}
		c := o.surface.corners(int32(t))
		n := triCross(c[0], c[1], c[2])
		*cluster = append(*cluster, int32(len(o.pos)))
		third := [3]float64{1. / 3, 1. / 3, 1. / 3}
		middle, uv := o.surface.at(tri, third)
		o.normal = append(o.normal, o.surface.normalAt(&tri, third))
		o.pos, o.area, o.part = append(o.pos, middle), append(o.area, math.Sqrt(dot3(n, n))/2), append(o.part, part)
		if o.uv != nil {
			o.uv = append(o.uv, uv)
		}
	}
	return o
}

// findParts numbers the parts of a surface, and returns the part of each
// triangle. Two triangles are on one part if they share an edge and look the
// same across it: they have one material, and its texture goes on without a seam
// and without a turn back.
func findParts(s *surface, point []uint32) []int32 {
	// Vertices with the same place and look are one corner, named by one of them.
	type corner struct {
		point    uint32
		material int32
		uv       [2]float64
	}
	shared := make([]bool, len(point))
	for v, p := range point {
		if int(p) != v {
			shared[p] = true
		}
	}
	corners, name := map[corner]uint32{}, make([]uint32, len(point))
	for v, p := range point {
		name[v] = uint32(v)
		if !shared[p] {
			continue
		}
		c := corner{point: p, material: s.look.at(uint32(v))}
		if s.uv != nil {
			c.uv = s.uv[v]
		}
		if first, ok := corners[c]; ok {
			name[v] = first
		} else {
			corners[c] = uint32(v)
		}
	}
	// The edges from each corner to a later one, in a row that begins at start.
	start := make([]int, len(point)+2)
	each := func(visit func(from, to uint32, t int)) {
		for t, tri := range s.tris {
			for k := range tri {
				a, b := name[tri[k]], name[tri[(k+1)%3]]
				visit(min(a, b), max(a, b), t)
			}
		}
	}
	each(func(from, _ uint32, _ int) { start[from+2]++ })
	for i := range point {
		start[i+2] += start[i+1]
	}
	edges := make([]uint64, len(s.tris)*3)
	each(func(from, to uint32, t int) {
		e := uint64(to)<<33 | uint64(t)
		if tri := s.tris[t]; s.uv != nil && uvCross([3][2]float64{s.uv[tri[0]], s.uv[tri[1]], s.uv[tri[2]]}) < 0 {
			e |= 1 << 32
		}
		edges[start[from+1]] = e
		start[from+1]++
	})
	next := make([]int32, len(s.tris))
	for t := range next {
		next[t] = int32(t)
	}
	part := func(t int32) int32 {
		for ; next[t] != t; t = next[t] {
			next[t] = next[next[t]]
		}
		return t
	}
	for i := range point {
		row := edges[start[i]:start[i+1]]
		slices.Sort(row)
		for k := 1; k < len(row); k++ {
			if row[k]>>32 == row[k-1]>>32 {
				next[part(int32(uint32(row[k])))] = part(int32(uint32(row[k-1])))
			}
		}
	}
	parts := make([]int32, len(s.tris))
	for t := range parts {
		parts[t] = part(int32(t))
	}
	return parts
}

// unitVector returns zero for a vector without a direction.
func unitVector(v [3]float64) [3]float64 {
	l := math.Sqrt(dot3(v, v))
	if !(l > 0 && l < math.Inf(1)) {
		return [3]float64{}
	}
	return [3]float64{v[0] / l, v[1] / l, v[2] / l}
}

// measure is how far the meshlets are from the part of the mesh that the
// clusters stand for, or least if they are nearer than that. It also returns the
// samples of each meshlet.
func (o *original) measure(clusters []uint32, meshlets []Meshlet, least float64) (float64, [][]int32) {
	var on []int32
	for _, id := range clusters {
		on = append(on, o.held[id]...)
	}
	near := newSurface(o.pos, o.normal, o.uv, meshlets, o.surface.look)
	first := o.nameParts(near)
	// From the mesh to the meshlets, this finds what is missing. A sample looks
	// for its own part, because a poster is gone also if the wall behind it is
	// there.
	nearest, dist := make([]int32, len(on)), make([]float64, len(on))
	var far float64
	for _, d := range inChunks(len(on), 4096, func(from, to int) (far float64) {
		var last int32
		for k, i := range on[from:to] {
			q := query{p: o.pos[i], part: -1, material: -1}
			if at, ok := first[o.part[i]]; ok {
				// At a hard edge, two triangles are as near as each other, and one
				// of them is lit in the right way.
				q.part, q.light = o.part[i], o.normal[i]
				if near.part[last] != q.part {
					last = at
				}
			}
			dist[from+k], last = near.nearest(&q, last)
			nearest[from+k] = last
			if q.part >= 0 {
				far = max(far, dist[from+k])
			}
		}
		return far
	}) {
		far = max(far, d)
	}
	far = max(least, far, o.lost(on, near, nearest, first))
	// The samples of each triangle, in a row that begins at start.
	start, row := make([]int32, len(near.tris)+2), make([]int32, len(on))
	for _, t := range nearest {
		start[t+2]++
	}
	for t := range near.tris {
		start[t+2] += start[t+1]
	}
	for k, t := range nearest {
		row[start[t+1]] = on[k]
		start[t+1]++
	}
	// The other way round, from the meshlets to the mesh, this finds holes that
	// have closed, texture that is not in its place, and light that falls across a
	// flat triangle with the normals of an edge.
	for _, d := range inChunks(len(near.tris), 32, func(from, to int) float64 {
		far := far
		for t := from; t < to; t++ {
			last := o.around[near.tris[t][0]]
			// The corners are on the mesh. A hole reaches deepest into the middle
			// of an edge, which an even number of steps meets.
			samples := row[start[t]:start[t+1]]
			steps := 2 * max(2, int(math.Sqrt(float64(len(samples)))/3))
			eachPlace(steps, func(w [3]float64) {
				q := query{part: -1, material: near.look.at(near.tris[t][0]), texture: o.uv != nil, enough: far}
				q.p, q.uv = o.surface.at(near.tris[t], w)
				if near.size[t] > 0 {
					q.light, q.size = near.normalAt(&near.tris[t], w), near.size[t]
				}
				last = o.begin(samples, &q, last)
				var d float64
				d, last = o.surface.nearest(&q, last)
				far = max(far, d)
			})
		}
		return far
	}) {
		far = max(far, d)
	}
	return far, o.share(on, nearest, dist, near, meshlets)
}

// begin is the triangle at the sample that is closest to the query's point, or
// last if that one has another material. A search that begins on the wrong
// material has nothing to compare with and looks at far too many triangles.
func (o *original) begin(samples []int32, q *query, last int32) int32 {
	least, best := math.Inf(1), int32(-1)
	for _, i := range samples {
		at := &o.pos[i]
		d := [3]float64{at[0] - q.p[0], at[1] - q.p[1], at[2] - q.p[2]}
		if away := dot3(d, d); away < least {
			least, best = away, i
		}
	}
	if best < 0 {
		return last
	}
	if t := o.triangle(best); q.material < 0 || o.surface.material(t) == q.material {
		return t
	}
	return last
}

// triangle is one of the mesh's triangles that has the sample.
func (o *original) triangle(sample int32) int32 {
	if points := int32(len(o.around)); sample >= points {
		return sample - points
	}
	return o.around[sample]
}

// nameParts gives each triangle of a level its part of the mesh, and returns the
// first triangle of each part.
func (o *original) nameParts(near *surface) map[int32]int32 {
	near.part = make([]int32, len(near.tris))
	first := map[int32]int32{}
	for t, tri := range near.tris {
		part := o.part[tri[0]]
		if o.part[tri[1]] != part || o.part[tri[2]] != part {
			q := query{part: -1, material: near.look.at(tri[0]), texture: o.uv != nil}
			q.p, q.uv = o.surface.at(tri, [3]float64{1. / 3, 1. / 3, 1. / 3})
			_, at := o.surface.nearest(&q, o.around[tri[0]])
			part = o.surface.part[at]
		}
		near.part[t] = part
		if _, ok := first[part]; !ok {
			first[part] = int32(t)
		}
	}
	return first
}

// lost is the error for the parts of the mesh that have no triangle left. A part
// that is gone is wrong by its own size, however far away the rest is. Many of
// them are wrong by the size of the area that they covered together, or a wall of
// loose bricks would go all at once.
func (o *original) lost(on []int32, near *surface, nearest []int32, first map[int32]int32) float64 {
	type box struct{ lo, hi [3]float64 }
	gone, boxes := []int(nil), map[int32]*box{}
	var area float64
	for k, i := range on {
		if _, ok := first[o.part[i]]; ok {
			continue
		}
		gone = append(gone, k)
		area += o.area[i]
		b := boxes[o.part[i]]
		if b == nil {
			b = &box{o.pos[i], o.pos[i]}
			boxes[o.part[i]] = b
		}
		for k, x := range o.pos[i] {
			b.lo[k], b.hi[k] = min(b.lo[k], x), max(b.hi[k], x)
		}
	}
	size := math.Sqrt(area)
	for _, b := range boxes {
		d := [3]float64{b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]}
		size = max(size, math.Sqrt(dot3(d, d)))
	}
	// Unless something that looks the same is closer.
	var away float64
	for _, k := range gone {
		if away >= size {
			break
		}
		// A part has the number of one of its triangles.
		q := query{p: o.pos[on[k]], part: -1, material: o.surface.material(o.part[on[k]]), enough: away}
		if o.uv != nil {
			q.uv, q.texture = o.uv[on[k]], true
		}
		d, _ := near.nearest(&q, nearest[k])
		away = max(away, d)
	}
	return min(away, size)
}

// share gives each sample to the meshlet that it is nearest to. A meshlet keeps
// its own vertices, and of the rest a dozen for each triangle, or every level
// would cost as much as the finest one. Of two neighbours, the one that is
// farther away stays.
func (o *original) share(on, nearest []int32, dist []float64, near *surface, meshlets []Meshlet) [][]int32 {
	own := map[int32]bool{}
	for _, tri := range near.tris {
		for _, v := range tri {
			own[int32(v)] = true
		}
	}
	held, rest := make([][]int32, len(meshlets)), make([][]int32, len(meshlets))
	for k, i := range on {
		m := near.owner[nearest[k]]
		if own[i] {
			held[m] = append(held[m], i)
		} else {
			rest[m] = append(rest[m], int32(k))
		}
	}
	for m, list := range rest {
		for len(list) > 12*int(meshlets[m].TriangleCount) {
			kept := list[:0]
			for at := 0; at < len(list); at += 2 {
				k := list[at]
				if at+1 < len(list) {
					other := list[at+1]
					if dist[other] > dist[k] {
						k, other = other, k
					}
					o.area[on[k]] += o.area[on[other]]
				}
				kept = append(kept, k)
			}
			list = kept
		}
		for _, k := range list {
			held[m] = append(held[m], on[k])
		}
	}
	return held
}

// inChunks does work on count things at the same time, size of them in one go.
// The chunks don't depend on the machine, so the results don't either.
func inChunks[T any](count, size int, work func(from, to int) T) []T {
	out := make([]T, (count+size-1)/size)
	_ = eachGroup(len(out), func(i int) error {
		out[i] = work(i*size, min(count, (i+1)*size))
		return nil
	})
	return out
}

// surface finds the place on some triangles of the mesh that is nearest to a
// point.
type surface struct {
	pos    [][3]float64
	normal [][3]float64
	uv     [][2]float64 // nil if the texture doesn't count
	unit   []float64    // length on each triangle that a unit of UV counts for in the search
	tris   [][3]uint32
	size   []float64    // see lightSize
	lo, hi [][3]float64 // the box of each triangle
	owner  []int32      // the meshlet of each triangle
	part   []int32      // the part of the mesh that each triangle is on
	look   *materials
	boxes  []surfaceBox
}

// surfaceBox holds count triangles from first, or, without any, two boxes: the
// next one and the one at first. splitMesh has already put triangles that are
// close to each other in a row.
type surfaceBox struct {
	lo, hi       texel
	unit         float64 // the shortest in the box; the UVs are not lengths here
	first, count int32
}

func newSurface(pos, normal [][3]float64, uv [][2]float64, meshlets []Meshlet, look *materials) *surface {
	s := &surface{pos: pos, normal: normal, uv: uv, look: look}
	for i, m := range meshlets {
		for t := range int(m.TriangleCount) {
			s.tris = append(s.tris, [3]uint32{m.Vertices[m.Indices[t*3]], m.Vertices[m.Indices[t*3+1]], m.Vertices[m.Indices[t*3+2]]})
			s.owner = append(s.owner, int32(i))
			c := s.corners(int32(len(s.tris) - 1))
			s.size = append(s.size, lightSize(&c))
			lo, hi := c[0], c[0]
			for _, p := range c[1:] {
				for k, x := range p {
					lo[k], hi[k] = min(lo[k], x), max(hi[k], x)
				}
			}
			s.lo, s.hi = append(s.lo, lo), append(s.hi, hi)
		}
	}
	if uv != nil {
		s.addTexture()
	}
	s.split(0, len(s.tris))
	return s
}

// material is the number of triangle t's material.
func (s *surface) material(t int32) int32 { return s.look.at(s.tris[t][0]) }

func (s *surface) corners(t int32) [3][3]float64 {
	tri := &s.tris[t]
	return [3][3]float64{s.pos[tri[0]], s.pos[tri[1]], s.pos[tri[2]]}
}

// at is the place on a triangle of the mesh's vertices with these weights.
func (s *surface) at(tri [3]uint32, w [3]float64) (p [3]float64, uv [2]float64) {
	for k, v := range tri {
		for i, x := range s.pos[v] {
			p[i] += w[k] * x
		}
		if s.uv != nil {
			uv[0] += w[k] * s.uv[v][0]
			uv[1] += w[k] * s.uv[v][1]
		}
	}
	return p, uv
}

// normalAt is the direction that a triangle is lit with, at the place with these
// weights. A corner without a normal has the triangle's own.
func (s *surface) normalAt(tri *[3]uint32, w [3]float64) (n [3]float64) {
	for k, v := range tri {
		at := s.normal[v]
		if at == [3]float64{} {
			at = unitVector(triCross(s.pos[tri[0]], s.pos[tri[1]], s.pos[tri[2]]))
		}
		for i, x := range at {
			n[i] += w[k] * x
		}
	}
	return unitVector(n)
}

// eachPlace visits the middle of a triangle and an even grid on it, without the
// corners.
func eachPlace(steps int, visit func(w [3]float64)) {
	visit([3]float64{1. / 3, 1. / 3, 1. / 3})
	for i := range steps + 1 {
		for j := range steps + 1 - i {
			if k := steps - i - j; max(i, j, k) < steps {
				visit([3]float64{float64(i) / float64(steps), float64(j) / float64(steps), float64(k) / float64(steps)})
			}
		}
	}
}

func (s *surface) split(from, to int) {
	at := len(s.boxes)
	s.boxes = append(s.boxes, surfaceBox{first: int32(from), count: int32(to - from)})
	if to-from > 4 {
		half := (from + to) / 2
		s.split(from, half)
		other := len(s.boxes)
		s.split(half, to)
		box, a, b := &s.boxes[at], &s.boxes[at+1], &s.boxes[other]
		box.first, box.count, box.unit = int32(other), 0, min(a.unit, b.unit)
		for k := range box.lo {
			box.lo[k], box.hi[k] = min(a.lo[k], b.lo[k]), max(a.hi[k], b.hi[k])
		}
		return
	}
	box := &s.boxes[at]
	for k := range box.lo {
		box.lo[k], box.hi[k] = math.Inf(1), math.Inf(-1)
	}
	if s.uv != nil {
		box.unit = slices.Min(s.unit[from:to])
	}
	for t := from; t < to; t++ {
		for _, v := range s.tris[t] {
			at := texel{s.pos[v][0], s.pos[v][1], s.pos[v][2]}
			if s.uv != nil {
				at[3], at[4] = s.uv[v][0], s.uv[v][1]
			}
			for k, x := range at {
				box.lo[k], box.hi[k] = min(box.lo[k], x), max(box.hi[k], x)
			}
		}
	}
}

// The nearest place is between the one where the point is and the one where its
// texture is. In the search, texture counts this much more than its length on the
// surface, which pulls the place to the second.
const texturePull = 3

func (s *surface) addTexture() {
	s.unit = make([]float64, len(s.tris))
	for t, tri := range s.tris {
		widest := maxSlideStretch * s.look.unit[s.look.at(tri[0])]
		// The longest that a unit of UV gets on the triangle, in any direction.
		c, a, b := s.corners(int32(t)), s.uv[tri[1]], s.uv[tri[2]]
		for k := range 2 {
			a[k], b[k] = a[k]-s.uv[tri[0]][k], b[k]-s.uv[tri[0]][k]
		}
		det := a[0]*b[1] - b[0]*a[1]
		var u, v [3]float64
		for k := range 3 {
			p, q := c[1][k]-c[0][k], c[2][k]-c[0][k]
			u[k], v[k] = p*b[1]-q*a[1], q*a[0]-p*b[0]
		}
		uu, vv, uv := dot3(u, u), dot3(v, v), dot3(u, v)
		long := math.Sqrt((uu + vv + math.Hypot(uu-vv, 2*uv)) / 2)
		s.unit[t] = widest * texturePull
		if long < widest*math.Abs(det) {
			s.unit[t] = long / math.Abs(det) * texturePull
		}
	}
}

// query asks for the place on a surface that is nearest to a point.
type query struct {
	p        [3]float64
	uv       [2]float64
	texture  bool       // whether the place should have this uv
	part     int32      // look only at this part of the mesh, unless it is -1
	material int32      // look only at triangles of this material, unless it is -1
	light    [3]float64 // the normal that the place should have; zero for any
	size     float64    // the square of the size that is lit with it; 0 for the triangle's own
	enough   float64    // a place that is no farther away ends the search
}

// nearest is how far the point is from its place on the surface, and the triangle
// of that place. The distance also covers how far off the texture and the light
// are there, if the query has them. It is infinite if no triangle has the
// material. The search begins at triangle last, which must be on the part, so
// points that follow each other should be neighbours.
func (s *surface) nearest(q *query, last int32) (float64, int32) {
	filter := q.material >= 0 && s.look.several()
	best, dist := math.Inf(1), math.Inf(1)
	if !filter || s.material(last) == q.material {
		best, dist = s.from2(q, last, best)
	}
	type visit struct {
		box int32
		at  float64
	}
	var stack [64]visit
	stack[0] = visit{0, s.boxes[0].from2(q)}
	for depth := 1; depth > 0 && best > q.enough*q.enough; {
		depth--
		if !(stack[depth].at < best) {
			continue
		}
		at := stack[depth].box
		box := &s.boxes[at]
		if box.count == 0 {
			near, far := visit{at + 1, s.boxes[at+1].from2(q)}, visit{box.first, s.boxes[box.first].from2(q)}
			if near.at > far.at {
				near, far = far, near
			}
			stack[depth], stack[depth+1] = far, near
			depth += 2
			continue
		}
		for t := box.first; t < box.first+box.count; t++ {
			if q.part >= 0 && s.part[t] != q.part || filter && s.material(t) != q.material {
				continue
			}
			// Rounding must not cost a triangle that is as near as the best.
			if outside2(&q.p, &s.lo[t], &s.hi[t])*(1-1e-9) >= best {
				continue
			}
			if d, real := s.from2(q, t, best); d < best {
				best, dist, last = d, real, t
			}
		}
	}
	return math.Sqrt(dist), last
}

// outside2 is the squared distance from a point to a box.
func outside2(p, lo, hi *[3]float64) float64 {
	x := max(lo[0]-p[0], p[0]-hi[0], 0)
	y := max(lo[1]-p[1], p[1]-hi[1], 0)
	z := max(lo[2]-p[2], p[2]-hi[2], 0)
	return x*x + y*y + z*z
}

// from2 is at most the squared distance in the search from the point to any
// triangle in the box.
func (b *surfaceBox) from2(q *query) float64 {
	x := max(b.lo[0]-q.p[0], q.p[0]-b.hi[0], 0)
	y := max(b.lo[1]-q.p[1], q.p[1]-b.hi[1], 0)
	z := max(b.lo[2]-q.p[2], q.p[2]-b.hi[2], 0)
	if !q.texture {
		return x*x + y*y + z*z
	}
	u := max(b.lo[3]-q.uv[0], q.uv[0]-b.hi[3], 0) * b.unit
	v := max(b.lo[4]-q.uv[1], q.uv[1]-b.hi[4], 0) * b.unit
	return x*x + y*y + z*z + u*u + v*v
}

// from2 is the squared distance in the search from the point to its place on
// triangle t, and the real one. Both may be too short if the first is best or
// more.
func (s *surface) from2(q *query, t int32, best float64) (search, real float64) {
	c, tri := s.corners(t), &s.tris[t]
	at, corners := texel{q.p[0], q.p[1], q.p[2]}, [3]texel{}
	for k, v := range tri {
		corners[k] = texel{c[k][0], c[k][1], c[k][2]}
		if q.texture {
			corners[k][3], corners[k][4] = (s.uv[v][0]-q.uv[0])*s.unit[t], (s.uv[v][1]-q.uv[1])*s.unit[t]
		}
	}
	w := nearestOnTriangle(&at, &corners)
	var d texel
	for k := range at {
		d[k] = w[0]*corners[0][k] + w[1]*corners[1][k] + w[2]*corners[2][k] - at[k]
	}
	surface, texture := d[0]*d[0]+d[1]*d[1]+d[2]*d[2], d[3]*d[3]+d[4]*d[4]
	if surface+texture < best && q.light != [3]float64{} {
		if n := s.normalAt(tri, w); n != [3]float64{} {
			n = [3]float64{n[0] - q.light[0], n[1] - q.light[1], n[2] - q.light[2]}
			size := q.size
			if size == 0 {
				size = s.size[t]
			}
			surface += lightWeight * lightWeight * dot3(n, n) * size
		}
	}
	return surface + texture, surface + texture/(texturePull*texturePull)
}

// lightWeight is how much a wrong normal counts, times the size of the triangle
// that has it, because a slight difference shows if it covers many pixels. A
// triangle that is lit from 45 degrees aside may be 2 pixels wide, and one from 5
// degrees 19 pixels. With less, highlights move on shiny copies.
const lightWeight = 0.6

// lightSize is the square of the size that light covers on a triangle, which is
// no more than twice its height. A wire is only as wide as it is.
func lightSize(c *[3][3]float64) float64 {
	n := triCross(c[0], c[1], c[2])
	area, long := dot3(n, n), 0.0
	for k := range c {
		a, b := c[k], c[(k+1)%3]
		d := [3]float64{b[0] - a[0], b[1] - a[1], b[2] - a[2]}
		long = max(long, dot3(d, d))
	}
	if long <= 0 {
		return 0
	}
	return min(math.Sqrt(area), 4*area/long)
}

// texel is a place on a surface and its point in the texture, both as lengths on
// the surface.
type texel [5]float64

func (a *texel) dot(b *texel) float64 {
	return a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3] + a[4]*b[4]
}

// nearestOnTriangle returns the weights of the corners at the place nearest to p.
func nearestOnTriangle(p *texel, c *[3]texel) [3]float64 {
	var ab, ac, ap, bp, cp texel
	for k := range p {
		ab[k], ac[k] = c[1][k]-c[0][k], c[2][k]-c[0][k]
		ap[k], bp[k], cp[k] = p[k]-c[0][k], p[k]-c[1][k], p[k]-c[2][k]
	}
	d1, d2 := ab.dot(&ap), ac.dot(&ap)
	if d1 <= 0 && d2 <= 0 {
		return [3]float64{1, 0, 0}
	}
	d3, d4 := ab.dot(&bp), ac.dot(&bp)
	if d3 >= 0 && d4 <= d3 {
		return [3]float64{0, 1, 0}
	}
	vc := d1*d4 - d3*d2
	if vc <= 0 && d1 >= 0 && d3 <= 0 && d1 > d3 {
		t := d1 / (d1 - d3)
		return [3]float64{1 - t, t, 0}
	}
	d5, d6 := ab.dot(&cp), ac.dot(&cp)
	if d6 >= 0 && d5 <= d6 {
		return [3]float64{0, 0, 1}
	}
	vb := d5*d2 - d1*d6
	if vb <= 0 && d2 >= 0 && d6 <= 0 {
		t := d2 / (d2 - d6)
		return [3]float64{1 - t, 0, t}
	}
	va := d3*d6 - d5*d4
	if va <= 0 && d4 >= d3 && d5 >= d6 {
		t := (d4 - d3) / ((d4 - d3) + (d5 - d6))
		return [3]float64{0, 1 - t, t}
	}
	sum := va + vb + vc
	return [3]float64{va / sum, vb / sum, vc / sum}
}
