package meshlet

import (
	"cmp"
	"math"
	"slices"
)

// A stretched texture shows a shift less than its size on the surface says.
// This limits the stretch that counts, as a multiple of the mesh's average.
const maxSlideStretch = 4

// slideQuadric is an area-weighted sum of squared distances on the surface
// between where a vertex puts its texture point and where the triangles around
// it had that point.
type slideQuadric struct {
	at     quadric    // the triangles' mappings from position to UV, squared
	u, v   [4]float64 // the mappings
	scale  float64    // squared length of a unit of UV
	weight float64
}

func (q *slideQuadric) add(b *slideQuadric) {
	q.at.add(b.at)
	for i := range q.u {
		q.u[i] += b.u[i]
		q.v[i] += b.v[i]
	}
	q.scale += b.scale
	q.weight += b.weight
}

// addMapping adds a triangle of an area whose UV at p is dot(gu, p) + du and
// dot(gv, p) + dv. unit is the squared length on it of a unit of UV.
func (q *slideQuadric) addMapping(gu, gv [3]float64, du, dv, unit, area float64) {
	w := unit * area
	q.at.addPlane(gu[0], gu[1], gu[2], du, w)
	q.at.addPlane(gv[0], gv[1], gv[2], dv, w)
	for i := range 3 {
		q.u[i] += w * gu[i]
		q.v[i] += w * gv[i]
	}
	q.u[3] += w * du
	q.v[3] += w * dv
	q.scale += w
	q.weight += area
}

// distance is how far the texture slides, in the units of the mesh, if the
// vertex moves to p and takes the UV there.
func (q *slideQuadric) distance(p [3]float64, uv [2]float64) float64 {
	if q.weight <= 0 {
		return 0
	}
	at := func(m [4]float64) float64 { return m[0]*p[0] + m[1]*p[1] + m[2]*p[2] + m[3] }
	sum := qemMatrix(q.at.q).eval(p[0], p[1], p[2]) - 2*(uv[0]*at(q.u)+uv[1]*at(q.v)) + q.scale*(uv[0]*uv[0]+uv[1]*uv[1])
	return math.Sqrt(math.Max(0, sum) / q.weight)
}

// uvUnits gives for each material the length of a unit of UV on it, or 0 if it
// has no texture coordinates. of is the material of each vertex. Half of the
// surface has a longer one, so a few triangles with odd UVs don't matter. If
// every triangle has one color of a palette, it is the size of the surface over
// that of the palette.
func uvUnits(mesh Mesh, of []int32, count int) []float64 {
	type share struct{ unit, surface float64 }
	type sum struct {
		textured      []share
		surface, half float64
		used          bool
		lo, hi        [2]float32
	}
	sums := make([]sum, count)
	for t := 0; t+2 < len(mesh.Indices); t += 3 {
		m := &sums[of[mesh.Indices[t]]]
		var p [3][3]float64
		var uv [3][2]float64
		for k := range 3 {
			v := mesh.Indices[t+k]
			p[k] = [3]float64{float64(mesh.Positions[v*3]), float64(mesh.Positions[v*3+1]), float64(mesh.Positions[v*3+2])}
			uv[k] = [2]float64{float64(mesh.UVs[v*2]), float64(mesh.UVs[v*2+1])}
		}
		n := triCross(p[0], p[1], p[2])
		area, texture := math.Sqrt(dot3(n, n)), math.Abs(uvCross(uv))
		m.surface += area
		if area > 0 && texture > 0 {
			m.textured = append(m.textured, share{math.Sqrt(area / texture), area})
			m.half += area / 2
		}
	}
	for _, v := range mesh.Indices { // the others are not on the surface
		m, uv := &sums[of[v]], [2]float32(mesh.UVs[v*2:])
		if !m.used {
			m.used, m.lo, m.hi = true, uv, uv
		}
		for k, x := range uv {
			m.lo[k], m.hi[k] = min(m.lo[k], x), max(m.hi[k], x)
		}
	}
	units := make([]float64, count)
	for i := range sums {
		m := &sums[i]
		if palette := math.Hypot(float64(m.hi[0]-m.lo[0]), float64(m.hi[1]-m.lo[1])); palette > 0 {
			units[i] = math.Sqrt(m.surface) / palette
		}
		slices.SortFunc(m.textured, func(a, b share) int { return cmp.Compare(a.unit, b.unit) })
		for _, t := range m.textured {
			if m.half -= t.surface; m.half <= 0 {
				units[i] = t.unit
				break
			}
		}
	}
	return units
}

func uvCross(uv [3][2]float64) float64 {
	return (uv[1][0]-uv[0][0])*(uv[2][1]-uv[0][1]) - (uv[2][0]-uv[0][0])*(uv[1][1]-uv[0][1])
}

// prepareSlides gives every vertex the mappings of the triangles around it. The
// two sides of a texture seam have vertices, and so mappings, of their own.
func (s *simplifier) prepareSlides() {
	if slices.Max(s.uvUnit) <= 0 {
		return
	}
	s.slides = make([]slideQuadric, len(s.vertPoint))
	for t, tri := range s.tris {
		if !s.alive[t] {
			continue
		}
		unit := s.uvUnit[s.material[tri[0]]]
		widest := maxSlideStretch * maxSlideStretch * unit * unit
		points := s.triPoints(int32(t))
		p := [3][3]float64{s.pos[points[0]], s.pos[points[1]], s.pos[points[2]]}
		uv := [3][2]float64{s.uv[tri[0]], s.uv[tri[1]], s.uv[tri[2]]}
		n := triCross(p[0], p[1], p[2])
		square := dot3(n, n)
		if square <= 0 {
			continue
		}
		// The directions in which one corner's weight grows and the other's stays.
		tip := [3]float64{p[0][0] + n[0], p[0][1] + n[1], p[0][2] + n[2]}
		b, c := triCross(p[0], p[2], tip), triCross(p[0], tip, p[1])
		var gradient [2][3]float64
		var offset [2]float64
		for i := range 2 {
			db, dc := (uv[1][i]-uv[0][i])/square, (uv[2][i]-uv[0][i])/square
			gradient[i] = [3]float64{db*b[0] + dc*c[0], db*b[1] + dc*c[1], db*b[2] + dc*c[2]}
			offset[i] = uv[0][i] - dot3(gradient[i], p[0])
		}
		area := math.Sqrt(square)
		unit = widest
		if texture := math.Abs(uvCross(uv)); texture*widest > area {
			unit = area / texture
		}
		for _, v := range tri {
			s.slides[v].addMapping(gradient[0], gradient[1], offset[0], offset[1], unit, area*0.5)
		}
	}
}

// slide is how far the texture moves if from's vertices become those at to, as
// wedges pairs them.
func (s *simplifier) slide(to int32, wedges [][2]int32) float64 {
	var worst float64
	if s.slides == nil {
		return worst
	}
	for _, w := range wedges {
		worst = math.Max(worst, s.slides[w[0]].distance(s.pos[to], s.uv[w[1]]))
	}
	return worst
}
