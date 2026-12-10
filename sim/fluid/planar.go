package fluid

import "math"

type planarScratch struct {
	dye       []float32
	dyeBounds [][2]float32
	curl      []float32
	force     [][2]float32
}

func planarFootprint(size [3]int, x, y float32) (base, dx, dy int, tx, ty float32) {
	x = max(0, min(float32(size[0]-1), x))
	y = max(0, min(float32(size[1]-1), y))
	i, j := int(x), int(y)
	return j*size[0] + i, min(1, size[0]-1-i), min(1, size[1]-1-j) * size[0], x - float32(i), y - float32(j)
}

func samplePlanar(data []float32, base, dx, dy int, tx, ty float32) float32 {
	near := (1-tx)*data[base] + tx*data[base+dx]
	far := (1-tx)*data[base+dy] + tx*data[base+dy+dx]
	return (1-ty)*near + ty*far
}

func sampleXY(f faceGrid, x, y float32) float32 {
	base, dx, dy, tx, ty := planarFootprint(f.size, x, y)
	return samplePlanar(f.now, base, dx, dy, tx, ty)
}

func (g *Grid) tracePlanar(p [3]float32, scale float64) [3]float32 {
	u, v := g.velocity[0], g.velocity[1]
	x, y := p[0], p[1]
	width, height := float64(g.size[0]), float64(g.size[1])
	mx := float32(max(0, min(width, float64(x)-.5*scale*float64(sampleXY(u, x, y-.5)))))
	my := float32(max(0, min(height, float64(y)-.5*scale*float64(sampleXY(v, x-.5, y)))))
	ex := float32(max(0, min(width, float64(x)-scale*float64(sampleXY(u, mx, my-.5)))))
	ey := float32(max(0, min(height, float64(y)-scale*float64(sampleXY(v, mx-.5, my)))))
	return g.clipTrace(p, [3]float32{ex, ey, p[2]})
}

func (g *Grid) advectPlanarDye(scale float64, decay float32) {
	s := &g.planar
	if s.dye == nil {
		s.dye = make([]float32, len(g.density))
		s.dyeBounds = make([][2]float32, len(g.density))
	}
	for i := range g.density {
		if g.solid[i] {
			g.nextDye[i] = 0
			continue
		}
		x, y := i%g.size[0], i/g.size[0]
		center := [3]float32{float32(x) + .5, float32(y) + .5, .5}
		p := g.tracePlanar(center, scale)
		at, dx, dy, tx, ty := planarFootprint(g.size, p[0]-.5, p[1]-.5)
		g.nextDye[i] = samplePlanar(g.density, at, dx, dy, tx, ty)

		// A correction uses the same donor stencil as the forward step.
		// Stay first order where the stencil straddles a solid boundary.
		if g.solid[at] || g.solid[at+dx] || g.solid[at+dy] || g.solid[at+dy+dx] {
			s.dyeBounds[i] = [2]float32{g.nextDye[i], g.nextDye[i]}
			continue
		}
		a, b, c, d := g.density[at], g.density[at+dx], g.density[at+dy], g.density[at+dy+dx]
		s.dyeBounds[i] = [2]float32{min(a, b, c, d), max(a, b, c, d)}
	}

	for i, forward := range g.nextDye {
		if g.solid[i] {
			s.dye[i] = 0
			continue
		}
		low, high := s.dyeBounds[i][0], s.dyeBounds[i][1]
		if low == high {
			s.dye[i] = decay * forward
			continue
		}
		x, y := i%g.size[0], i/g.size[0]
		center := [3]float32{float32(x) + .5, float32(y) + .5, .5}
		p := g.tracePlanar(center, -scale)
		at, dx, dy, tx, ty := planarFootprint(g.size, p[0]-.5, p[1]-.5)
		reverse := samplePlanar(g.nextDye, at, dx, dy, tx, ty)
		s.dye[i] = decay * max(low, min(high, forward+.5*(g.density[i]-reverse)))
	}
	g.density, s.dye = s.dye, g.density
}

func (g *Grid) computeVorticityForces(strength float32) {
	s := &g.planar
	if s.curl == nil {
		s.curl = make([]float32, len(g.density))
		s.force = make([][2]float32, len(g.density))
	}
	clear(s.curl)
	clear(s.force)
	w, h := g.size[0], g.size[1]
	u, v := g.velocity[0].now, g.velocity[1].now
	invSpacing := .25 / g.cellWidth
	for y := 1; y < h-1; y++ {
		row := y * w
		uRow := y * (w + 1)
		for x := 1; x < w-1; x++ {
			i, j := row+x, uRow+x
			if g.solid[i] {
				continue
			}
			dvdx := v[i+1] + v[i+w+1] - v[i-1] - v[i+w-1]
			dudy := u[j+w+1] + u[j+w+2] - u[j-w-1] - u[j-w]
			s.curl[i] = (dvdx - dudy) * invSpacing
		}
	}
	for y := 1; y < h-1; y++ {
		for x := 1; x < w-1; x++ {
			i := y*w + x
			curl := s.curl[i]
			if curl == 0 {
				continue
			}
			dx := abs32(s.curl[i+1]) - abs32(s.curl[i-1])
			dy := abs32(s.curl[i+w]) - abs32(s.curl[i-w])
			length := float32(math.Hypot(float64(dx), float64(dy)))
			if length > 1e-6 {
				magnitude := strength * g.cellWidth * curl / length
				s.force[i] = [2]float32{dy * magnitude, -dx * magnitude}
			}
		}
	}
}

func abs32(value float32) float32 { return max(value, -value) }
